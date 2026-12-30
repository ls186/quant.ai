import {assertNoPolicyKeys} from "../../system/policyKeys";
import type { Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { identityHash } from "../experimentIdentity";
import { readBacktestApplicationRows, persistedBacktestConfigurationHash } from "../backtestApplicationProjection";
import { quantEnvironment } from "../../quant/environment";
import { loadScannerConfig, scannerConfigStatements, type ScannerRuntimeConfig } from "../../scanner/config";
import { scannerFilterConfigStatement } from "../../scanner/utils/filterPersistence";
import { scannerEventBus } from "../../scanner/utils/eventBus";
import { getMarketScanner } from "../../scanner/marketScanner";
import { refreshSymbolSideCooldownPolicy } from "../../scanner/utils/symbolSideCooldown";
import { publishPersistedOverrides } from "../../services/advancedSettingsService";
import { requestSchema, scannerLabReport, settings, variantOf, running } from "./service";

const selection = z.strictObject({ id: z.string().max(80), trial: z.number().int().min(-1).max(5) });
const confirmation = selection.extend({ token: z.string().uuid(), acknowledged: z.literal(true) });
const tickets = new Map<string, { hash: string; until: number }>();
let writing = false;
type Value = string | number | boolean;
type Change = { key: string; before: Value; after: Value };

const msKey = "SCANNER_SYMBOL_SIDE_COOLDOWN_MS";

// Reconstruct exclusively from the archived request or its validated candidate.
async function prepare(db: Client, choice: z.infer<typeof selection>) {
	if (String(choice.id || "").trim().startsWith("brr_")) {
		throw Error("research_run_apply_forbidden");
	}
	const report = await scannerLabReport(choice.id);
	const trial = choice.trial < 0 ? undefined : report.study?.trials?.[choice.trial];
	if (report.id !== choice.id || (choice.trial >= 0 && (!trial?.patch || report.study.status !== "validated")))
		throw Error("invalid");
	const req = requestSchema.parse({ ...report.request, ...trial?.patch });
	const base = await settings();
	const scanner = getMarketScanner();
	const env = quantEnvironment();
	const stale = req.revision !== base.revision || scanner.hasTemporaryGradeLimit();
	const changes: Change[] = [];
	const add = (key: string, before: Value, after: Value) => {
		if (before !== after) changes.push({ key, before, after });
	};
	const values: Record<string, Value> = base.values;
	const runtime: Record<string, unknown> = {};
	const extras: Record<string, string> = {};
	const overrides: Record<string, string> = {};
	const unified = base.config.runtime.SCANNER_COOLDOWN_MODE === "unified";
	for (const [key, v] of Object.entries(req.settings)) {
		if (v === undefined) continue;
		// An explicit flat cooldown may change S/A even if the fallback duration is unchanged.
		const flatten = key === "cooldownMinutes" && !unified &&
			Object.values(base.config.dedup.cooldownByGrade || {}).some(ms => Number(ms) !== Number(v) * 60000);
		if (v === values[key] && !flatten) continue;
		add(key, values[key], v);
		if (key === "cooldownMinutes") {
			const ms = Number(v) * 60000;
			if (!unified) {
				for (const [grade, old] of Object.entries(base.config.dedup.cooldownByGrade || {}))
					add("cooldownMinutes." + grade, Number(old) / 60000, v);
				runtime.dedupCooldownMs = ms;
				runtime.dedupCooldownByGrade = {};
			} else {
				extras["startup:" + msKey] = String(ms);
				overrides[msKey] = String(ms);
			}
		} else if (key === "antiChase") overrides.ANTI_CHASE_MODE = String(v);
		else runtime[key === "minGrade" ? "minSignalGrade" : key] = v;
	}
	const filters = [];
	const target = variantOf(base, req);
	for (const edit of req.filters) {
		const old = base.config.filters.find((f) => f.id === edit.id)!;
		const next = target.filters.find((f) => f.id === edit.id)!;
		const n = changes.length;
		for (const k of ["weight", "enabled"] as const) add(edit.id + "." + k, old[k], next[k]);
		for (const k of Object.keys(edit.params || {})) add(edit.id + "." + k, old.params[k], next.params[k]);
		if (n !== changes.length) filters.push(next);
	}
	const cfg = await loadScannerConfig();
	// A missing bridge key inherits the LLM trigger grade. Freeze the unchanged bridge when editing only the trigger.
	if (runtime.llmTriggerMinGrade && !runtime.bridgeMinGrade) runtime.bridgeMinGrade = cfg.bridgeMinGrade;
	const now = new Date().toISOString();
	for (const [key, v] of Object.entries(overrides)) extras["runtime:" + key] = v;
	const statements = [
		...scannerConfigStatements(runtime as Partial<ScannerRuntimeConfig>, now),
		...filters.map((f) => scannerFilterConfigStatement(f, now)),
		...Object.entries(extras).map(([key, v]) => ({
			sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
			args: [key, v, now],
		})),
	];
	const before = await databaseHash(db);
	const hash = identityHash({ choice, env: env.id, request: req, changes, before, revision: base.revision });
	return {
		hash,
		before,
		changes,
		stale,
		statements,
		filters,
		overrides,
		runtime,
		network: env.network,
		revision: base.revision,
	};
}
async function databaseHash(reader: Pick<Client, "execute">) {
	const rows = await readBacktestApplicationRows(reader);
	const startup = (
		await reader.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: ["startup:" + msKey] })
	).rows;
	return identityHash([persistedBacktestConfigurationHash(rows), startup]);
}
export async function previewScannerApply(db: Client, input: unknown) {
	const plan = await prepare(db, selection.parse(input));
	for (const [id, t] of tickets) if (t.until < Date.now()) tickets.delete(id);
	if (tickets.size >= 64) tickets.delete(tickets.keys().next().value!);
	const token = plan.stale || !plan.changes.length ? null : randomUUID();
	if (token) tickets.set(token, { hash: plan.hash, until: Date.now() + 300000 });
	return { token, changes: plan.changes, network: plan.network, stale: plan.stale };
}

export async function applyScannerRun(db: Client, input: unknown) {
	const { token, id, trial } = confirmation.parse(input);
	if (writing || running()) throw Error("busy");
	const ticket = tickets.get(token);
	tickets.delete(token);
	if (!ticket || ticket.until < Date.now()) throw Error("stale");
	writing = true;
	try {
		const plan = await prepare(db, { id, trial });
		assertNoPolicyKeys(plan.overrides);
		if (plan.stale || !plan.changes.length || plan.hash !== ticket.hash) throw Error("stale");
		const scanner = getMarketScanner();
		const tx = await db.transaction("write");
		try {
			if ((await databaseHash(tx)) !== plan.before || scanner.hasTemporaryGradeLimit() || running())
				throw Error("stale");
			await tx.batch(plan.statements);
			await tx.execute(
				"CREATE TABLE IF NOT EXISTS scanner_lab_applications (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, report TEXT NOT NULL, trial INTEGER NOT NULL, changes TEXT NOT NULL)",
			);
			await tx.execute({
				sql: "INSERT INTO scanner_lab_applications VALUES (?,?,?,?,?)",
				args: [token, new Date().toISOString(), id, trial, JSON.stringify(plan.changes)],
			});
			await tx.commit();
		} catch (error) {
			await tx.rollback();
			throw error;
		} finally {
			tx.close();
		}
		try {
			for (const f of plan.filters) if (!scanner.updateFilterConfig(f.id, f)) throw Error("reload");
			const { minSignalGrade, lowLiquidityMinGrade, dedupCooldownMs, forwardMinWinProbability, forwardMinRiskReward } =
				plan.runtime as Partial<ScannerRuntimeConfig>;
			if (minSignalGrade) scanner.updateConfig({ minSignalGrade });
			if (lowLiquidityMinGrade) scanner.updateConfig({ lowLiquidityMinGrade });
			if (dedupCooldownMs) scanner.updateDeduplicatorConfig({ cooldownMs: dedupCooldownMs, cooldownByGrade: {} });
			if (forwardMinWinProbability !== undefined)
				scanner.getSignalAggregator().updateConfig({ forwardMinWinProbability });
			if (forwardMinRiskReward !== undefined) scanner.getSignalAggregator().updateConfig({ forwardMinRiskReward });
			if (Object.keys(plan.overrides).length) await publishPersistedOverrides(plan.overrides);
			if (plan.overrides[msKey]) await refreshSymbolSideCooldownPolicy();
			scannerEventBus.emit("config:scanner_updated");
			const live = await settings();
			const actual: Record<string, Value> = { ...live.values };
			for (const f of live.config.filters) {
				actual[f.id + ".enabled"] = f.enabled;
				actual[f.id + ".weight"] = f.weight;
				for (const [k, v] of Object.entries(f.params)) actual[f.id + "." + k] = v as Value;
			}
			if (
				plan.changes.some((c) => actual[c.key.startsWith("cooldownMinutes.") ? "cooldownMinutes" : c.key] !== c.after)
			)
				throw Error("reload");
		} catch {
			throw Error("saved_reload_failed");
		}
		return { changes: plan.changes };
	} finally {
		writing = false;
	}
}
