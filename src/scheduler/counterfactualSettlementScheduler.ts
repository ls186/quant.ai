/**
 * Low-frequency background scheduler that settles matured portfolio AI cycles
 * (>= 24h old) into objective counterfactual decision attribution cases.
 */

import type { Client } from "@libsql/client";
import {
	type CounterfactualCandle,
	settlePendingCounterfactualCases,
	settlePendingReviewCounterfactuals,
} from "../portfolio/counterfactualCases";
import { runPortfolioAdaptationCycle } from "../portfolio/adaptation";
import {
	distillExperienceCandidatesFromLedger,
	getExperienceModeFromDb,
} from "../portfolio/experienceProtocol";
import { initPortfolio } from "../portfolio/store";
import { quantEnvironment } from "../quant/environment";
import { createExchangeClient } from "../services/exchangeClient";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler } from "../utils/serialScheduler";

const logger = createLogger({
	name: "counterfactual-settlement",
	level: "info",
});

const HOUR_MS = 3_600_000;
const DEFAULT_INTERVAL_MS = 60 * 60_000; // 1 hour

export function createCounterfactualSettlementScheduler(
	db: Client,
	options?: {
		intervalMs?: number;
		horizonMs?: number;
		maxCycles?: number;
		now?: () => number;
		loadFutureCandles?: (
			symbol: string,
			afterMs: number,
			untilMs: number,
		) => Promise<CounterfactualCandle[]>;
	},
) {
	const intervalMs = Math.max(
		60_000,
		options?.intervalMs ?? DEFAULT_INTERVAL_MS,
	);
	const horizonMs = options?.horizonMs ?? 24 * HOUR_MS;
	const maxCycles = options?.maxCycles ?? 15;
	const nowFn = options?.now ?? Date.now;

	const defaultLoader = async (
		symbol: string,
		afterMs: number,
		untilMs: number,
	): Promise<CounterfactualCandle[]> => {
		const client = createExchangeClient();
		const contract = symbol.includes("_") ? symbol : `${symbol}_USDT`;
		// Dynamically size lookback (up to 1000 1h bars ≈ 41 days) so downtime or backlog > 72h
		// never triggers head-of-line blocking on oldest pending cycles.
		const hoursAgo = Math.ceil(Math.max(0, nowFn() - afterMs) / HOUR_MS) + 4;
		const limit = Math.min(1000, Math.max(72, hoursAgo));
		const raw = await client.getFuturesCandles(contract, "1h", limit);
		if (!Array.isArray(raw)) return [];
		const out: CounterfactualCandle[] = [];
		for (const row of raw) {
			const tRaw = Number(row?.t ?? row?.timestamp);
			const openMs = tRaw < 1e11 ? Math.round(tRaw * 1000) : Math.round(tRaw);
			const closeMs = openMs + HOUR_MS;
			const open = Number(row?.o ?? row?.open);
			const high = Number(row?.h ?? row?.high);
			const low = Number(row?.l ?? row?.low);
			const close = Number(row?.c ?? row?.close);
			if (
				![openMs, open, high, low, close].every(Number.isFinite) ||
				closeMs <= afterMs ||
				closeMs > untilMs
			) {
				continue;
			}
			out.push({ open, high, low, close, timestampMs: closeMs });
		}
		out.sort((a, b) => a.timestampMs - b.timestampMs);
		return out;
	};

	const loader = options?.loadFutureCandles ?? defaultLoader;

	return createSerialTaskScheduler({
		name: "counterfactual-settlement",
		intervalMs,
		task: async () => {
			try {
				await initPortfolio(db);
				const env = quantEnvironment().id;
				const now = nowFn();
				const summary = await settlePendingCounterfactualCases(db, {
					environment: env,
					now,
					horizonMs,
					maxCycles,
					loadFutureCandles: loader,
				});
				const reviewSummary = await settlePendingReviewCounterfactuals(db, {
					environment: env,
					now,
					horizonMs,
					maxCycles,
					loadFutureCandles: loader,
				});
				if (summary.casesSaved > 0 || reviewSummary.casesSaved > 0) {
					logger.info("组合反事实决策档案结算完成", {
						environment: env,
						entry: summary,
						review: reviewSummary,
					});
				}
				const adaptation = await runPortfolioAdaptationCycle(db, {
					environment: env,
					now,
				});
				if (adaptation.action !== "noop") {
					logger.info("组合策略自我迭代引擎状态更新", {
						environment: env,
						action: adaptation.action,
						championVersion: adaptation.state.championVersion,
						autoPromote: adaptation.state.autoPromote,
						detail: adaptation.detail,
					});
				}
				const expMode = await getExperienceModeFromDb(db).catch(() => "off" as const);
				if (expMode !== "off") {
					const distill = await distillExperienceCandidatesFromLedger(db, {
						environment: env,
						mode: expMode,
						now,
					}).catch(() => null);
					if (distill && (distill.observationsAdded > 0 || distill.promotedCount > 0 || distill.pendingApprovalCount > 0)) {
						logger.info("组合经验确定性聚类提炼完成", {
							environment: env,
							mode: expMode,
							...distill,
						});
					}
				}
			} catch (error) {
				logger.warn("组合反事实决策档案结算跳过（下轮重试）", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		},
	});
}
