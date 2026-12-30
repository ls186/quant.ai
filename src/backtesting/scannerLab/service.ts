import { catalog, evidenceFor, patchFor, propose, researchEnabled, researchInput } from "./research";
import { researchBudget } from "../backtestResearchAssistant";
import { scannerLabDefaults } from "../../config/advancedSettings";
import { captureForwardCostModel } from "../../scanner/utils/forwardCostModel";
import { randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, rename, unlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { buildIdentity } from "../../utils/buildIdentity";
import { quantEnvironment } from "../../quant/environment";
import { loadScannerConfig } from "../../scanner/config";
import { getMarketScanner } from "../../scanner/marketScanner";
import { createDefaultFilters } from "../../scanner/filters";
import { getRuntimeString } from "../../utils/runtimeConfig";
import { archiveFiles, folder, loadFrames, missedCaptures } from "./archive";
import { fetchHistory } from "./history";
import { compare, evaluateArm } from "./compare";

const grade = z.enum(["S", "A", "B", "C"]);
const probability = z.number().min(0).max(1);
const overrides = z
	.strictObject({
		minGrade: grade,
		bridgeMinGrade: grade,
		llmTriggerMinGrade: grade,
		lowLiquidityMinGrade: grade,
		llmReviewMinForwardWinProbability: probability,
		llmReviewMinRiskReward: z.number().min(0).max(10),
		llmReviewMaxUncertainty: probability,
		forwardMinWinProbability: probability,
		forwardMinRiskReward: z.number().min(0).max(10),
		cooldownMinutes: z.number().int().min(1).max(1440),
		antiChase: z.enum(["skip", "block", "degrade"]),
	})
	.partial();
const filterChange = z.strictObject({
	id: z.string().regex(/^[a-z0-9_]+$/),
	enabled: z.boolean().optional(),
	weight: z.number().positive().max(5).optional(),
	params: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,60}$/), z.number().finite()).optional(),
});
export const requestSchema = z.strictObject({
	research: researchInput.optional(),
	source: z.enum(["history", "capture"]),
	symbols: z
		.array(z.string().regex(/^[A-Z0-9]{1,20}$/))
		.min(1)
		.max(3),
	end: z.number().int().positive(),
	hours: z.number().int().min(1).max(72),
	fee: z.number().min(0).max(100),
	slippage: z.number().min(0).max(200),
	settings: overrides,
	filters: z.array(filterChange).max(14),
	revision: z.string().length(64),
});
const runtimeDefaults = {
	SCANNER_DIRECTION_EVIDENCE_MODE: "shadow",
	SCANNER_COUNTER_TREND_PENALTY: "0.85",
	SCANNER_GRADE_MODE: "shadow",
	SCANNER_B_GRADE_ROUTE: "paper",
	SCANNER_COOLDOWN_MODE: "shadow",
	SCANNER_SYMBOL_SIDE_COOLDOWN_MS: "600000",
	SCANNER_DEDUP_MIN_SCORE_DELTA: "20",
	FORWARD_BLOCK_AS_HARD_GATE: "true",
	SCANNER_LLM_RR_READ_ONLY_REVIEW: "false",
	ANTI_CHASE_MODE: "degrade",
	PRICE_SPIKE_PERCENT: "1",
	VOLUME_SPIKE_MULTIPLIER: "2",
	ANTI_CHASE_EMA_DEVIATION_PCT: "2",
	ANTI_CHASE_CONSECUTIVE_MOVE_PCT: "3",
};
export async function settings() {
	const scanner = getMarketScanner();
	const base = await scanner.replaySettings();
	const cfg = await loadScannerConfig();
	const runtime = Object.fromEntries(
		await Promise.all(
			Object.entries(runtimeDefaults).map(async ([k, d]) => [
				k,
				await getRuntimeString(k, process.env[k] || d),
			]),
		),
	);
	const bridge = Object.fromEntries(
		Object.entries(cfg).filter(([k]) =>
			/^(portfolioControlledA|bridgeMinGrade|lowLiquidityMinGrade|llmTriggerMinGrade|llmReview.*|llmOpportunityReview.*|positionCycleLlmMin.*)$/.test(
				k,
			),
		),
	);
	const aggregator = { ...base.aggregator };
	for (const key of [
		"enableForwardEvaluation",
		"forwardHorizonMinutes",
		"forwardMinWinProbability",
		"forwardMinRiskReward",
		"forwardMaxUncertainty",
		"forwardWaitAsBlock",
		"forwardRegimeThresholds",
	] as const)
		Object.assign(aggregator, { [key]: cfg[key] });
	const guard = process.env.SCANNER_ENTRY_COST_GUARD === "true";
	const costs = guard ? captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON, 1) : undefined;
	const config = { ...base, aggregator, bridge, runtime, guard,
		entryCosts: costs?.status === "configured" ? costs.model : undefined };
	const revision = createHash("sha256").update(JSON.stringify(config)).digest("hex");
	const defs = createDefaultFilters();
	const filters = base.filters.map((f) => {
		const schema = defs.find((d) => d.config.id === f.id)?.getParamsSchema?.() || [];
		const params = schema
			.filter(
				(p) =>
					p.type === "number" &&
					Number.isFinite(f.params[p.key]) &&
					p.min !== undefined &&
					p.max !== undefined &&
					!/cache|fetchLimit|lookback|depth$|bufferLength/i.test(p.key),
			)
			.map((p) => ({
				key: p.key,
				label: p.label,
				min: p.min,
				max: p.max,
				step: p.step,
				value: f.params[p.key],
			}));
		return { id: f.id, name: f.name, weight: f.weight, enabled: f.enabled, params };
	});
	const values = {
		minGrade: aggregator.minGrade,
		antiChase: runtime.ANTI_CHASE_MODE,
		cooldownMinutes:
			(runtime.SCANNER_COOLDOWN_MODE === "unified"
				? Number(runtime.SCANNER_SYMBOL_SIDE_COOLDOWN_MS)
				: base.dedup.cooldownMs) / 60000,
		forwardMinWinProbability: cfg.forwardMinWinProbability,
		forwardMinRiskReward: cfg.forwardMinRiskReward,
		...Object.fromEntries(Object.entries(bridge).filter(([k]) => Object.hasOwn(overrides.shape, k))),
	};
	return { config, revision, filters, values };
}
type Inputs = z.infer<typeof requestSchema>;
export function variantOf(base: Awaited<ReturnType<typeof settings>>, request: Inputs) {
	const config = structuredClone(base.config);
	const defs = createDefaultFilters();
	for (const change of request.filters) {
		const f = config.filters.find((f) => f.id === change.id);
		const allowed = base.filters.find((f) => f.id === change.id);
		const def = defs.find((d) => d.config.id === change.id);
		if (!f || !allowed || !def) throw Error("invalid_filter");
		if (
			request.source === "history" &&
			["orderbook_imbalance", "depth_quality", "spread_quality", "open_interest_anomaly"].includes(f.id)
		)
			throw Error("invalid_filter");
		if (change.enabled !== undefined) f.enabled = change.enabled;
		if (change.weight !== undefined) f.weight = change.weight;
		for (const [key, v] of Object.entries(change.params || {})) {
			const p = allowed.params.find((p) => p.key === key);
			if (!p || v < p.min! || v > p.max! || (p.step === 1 && !Number.isInteger(v)))
				throw Error("invalid_filter");
			f.params[key] = v;
		}
		if (change.params && !def.validateParams(f.params)) throw Error("invalid_filter");
	}
	for (const [key, v] of Object.entries(request.settings)) {
		if (key === "cooldownMinutes") {
			config.dedup.cooldownMs = Number(v) * 60000;
			config.dedup.cooldownByGrade = {};
			config.runtime.SCANNER_SYMBOL_SIDE_COOLDOWN_MS = String(Number(v) * 60000);
		} else if (key === "antiChase") config.runtime.ANTI_CHASE_MODE = String(v);
		else if (Object.hasOwn(config.bridge, key)) config.bridge[key] = v;
		else Object.assign(config.aggregator, { [key]: v });
	}
	return config;
}

const reportName = /^\d{13}-[a-f0-9-]{36}\.json$/;
async function reports(id: string) {
	return (await readdir(folder(id)))
		.filter((n) => reportName.test(n))
		.sort()
		.reverse();
}
type Job = { environment: string; id: string; state: string; error?: string; stage:string; started:number; index?:number; total?:number };
let job: Job | undefined;
export function running() {
	return job?.state === "running";
}
export async function scannerLabStatus() {
	const id = quantEnvironment().id;
	const files = await archiveFiles(id);
	const { revision, filters, values, config } = await settings();
	return {
		revision,
		filters,
		values,
		defaults: scannerLabDefaults(),
		research: { enabled: researchEnabled(), maxCandidates: researchBudget().maxCandidates },
		unified: config.runtime.SCANNER_COOLDOWN_MODE === "unified",
		mode: config.runtime.SCANNER_GRADE_MODE,
		capture: {
			count: files.length,
			last: files.length ? Number(files[0].slice(0, 13)) : null,
			missed: missedCaptures(),
			enabled: process.env.SCANNER_LAB_CAPTURE !== "false",
		},
		job: job?.environment === id ? { id: job.id, state: job.state, error: job.error,stage:job.stage,elapsed:Date.now()-job.started,index:job.index,total:job.total } : null,
		runs: (await reports(id)).slice(0, 20),
	};
}
export async function scannerLabReport(name: string) {
	if (!reportName.test(name)) throw Error("invalid");
	return JSON.parse(await readFile(join(folder(quantEnvironment().id), name), "utf8"));
}
export async function submit(input: unknown, opts?: { onSettled?: () => void }) {
	const req = requestSchema.parse(input);
	if (req.research && !researchEnabled()) throw Error("research_disabled");
	const now = Date.now(),
		end = Math.floor(req.end / 60000) * 60000,
		from = end - req.hours * 3600000;
	if (
		end > now ||
		from < now - 365 * 86400000 ||
		new Set(req.symbols).size !== req.symbols.length ||
		new Set(req.filters.map((x) => x.id)).size !== req.filters.length ||
		req.hours * req.symbols.length > 96
	)
		throw Error("invalid");
	if (running()) throw Error("busy");
	const environment = quantEnvironment().id;
	const base = await settings();
	if (base.revision !== req.revision) throw Error("stale");
	const variant = variantOf(base, req);
	if (running()) throw Error("busy");
	const name = now + "-" + randomUUID() + ".json";
	const active: Job = {
		stage:"snapshots",started:Date.now(),
		environment,
		id: name,
		state: "running",
	};
	job = active;
	void (async () => {
		const dir = folder(environment);
		await archiveFiles(environment);
		const { frames, skipped } =
			req.source === "capture"
				? await loadFrames(environment, from, end, req.symbols)
				: { frames: null, skipped: 0 };
		if (frames && !frames.length) throw Error("no_capture");
		active.stage="market";
		const market = await fetchHistory(
			req.symbols,
			from,
			Math.min(Math.floor(now / 60000) * 60000, end + 241 * 60000),
		);
		const data = { history: market.history, warm: market.warm, frames, from, end };
		active.stage="baseline";
		const baseline = await evaluateArm({ ...data, config: base.config });
		active.stage="manual";
		const candidate = await evaluateArm({ ...data, config: variant });
		const result = compare(
			baseline,
			candidate,
			market.history,
			2 * (req.fee + req.slippage),
			from + (end - from) * 0.7,
			market.funding,
		);
		// Reuse the exact market snapshot, cost assumptions and split. Never mutate the live scanner.
		async function runStudy(options: NonNullable<Inputs["research"]>) {
			const split = from + (end - from) * 0.7;
			const evidence = evidenceFor(baseline.rows, split);
			for (const row of result.metrics.baseEarly) {
				evidence["early.n." + row.minutes] = row.n;
				if (row.net != null) evidence["early.netBps." + row.minutes] = Number(row.net.toFixed(3));
			}
			const edits = catalog(base.values, base.filters, req.source);
			active.stage="research";
			const { plans, ...audit } = await propose(name, options, evidence, edits);
			const trials = [];
			let rejected = 0;
			active.total=plans.length;
			for (const [index,ids] of plans.entries()) {
				active.stage="trial"; active.index=index+1;
				try {
					const patch = patchFor(ids, edits);
					const input = requestSchema.parse({ ...req, ...patch });
					const config = variantOf(base, input);
					const arm = await evaluateArm({ ...data, config });
					const comparison = compare(baseline, arm, market.history, 2 * (req.fee + req.slippage), split, market.funding);
					trials.push({ patch, ...comparison });
				} catch {
					rejected++;
				}
			}
			return { ...audit, split, trials, rejected };
		}
		const study = req.research
			? await runStudy(req.research).catch(() => ({ status: "fallback", trials: [] }))
			: undefined;
		active.stage="save";
		const report = {
			study,
			id: name,
			from,
			end,
			request: req,
			skipped,
			defaults: base.values,
			filters: base.filters,
			fundingMissing: req.symbols.filter((symbol) => !market.funding[symbol]),
			build: buildIdentity.sourceHash,
			baselineConfig: base.config,
			observedFrom: frames?.[0]?.at ?? from,
			observedTo: frames?.at(-1)?.at ?? end,
			mode: base.config.runtime.SCANNER_GRADE_MODE,
			versions: frames ? new Set(frames.map((f) => f.source)).size : 0,
			configurations: frames ? new Set(frames.map((f) => f.configHash)).size : 0,
			...result,
		};
		const path = join(dir, name);
		await writeFile(path + ".tmp", JSON.stringify(report), { mode: 0o600 });
		await rename(path + ".tmp", path);
		active.state = "done";
		for (const n of (await reports(environment)).slice(20)) await unlink(join(dir, n)).catch(() => {});
	})()
		.catch((e) => {
			active.state = "failed";
			active.error = ["worker", "history_gap", "no_capture", "market_unavailable", "alignment"].includes(
				e.message,
			)
				? e.message
				: "failed";
		})
		.finally(() => {
			try {
				opts?.onSettled?.();
			} catch {
				// never let release hook throw unhandled rejection
			}
		});
	return name;
}
