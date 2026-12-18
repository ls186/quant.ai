/**
 * Low-frequency background scheduler that settles matured portfolio AI cycles
 * (>= 24h old) into objective counterfactual decision attribution cases.
 */

import type { Client } from "@libsql/client";
import {
	type CounterfactualCandle,
	settlePendingCounterfactualCases,
} from "../portfolio/counterfactualCases";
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
		const raw = await client.getFuturesCandles(contract, "1h", 72);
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
				const summary = await settlePendingCounterfactualCases(db, {
					environment: env,
					now: nowFn(),
					horizonMs,
					maxCycles,
					loadFutureCandles: loader,
				});
				if (summary.casesSaved > 0) {
					logger.info("组合反事实决策档案结算完成", {
						environment: env,
						...summary,
					});
				}
			} catch (error) {
				logger.warn("组合反事实决策档案结算跳过（下轮重试）", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		},
	});
}
