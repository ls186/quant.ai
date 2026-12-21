import {profile} from "./quality";
import { quantEnvironment } from "../quant/environment";
import { scannerMarketSource } from "../services/scannerMarketSource";
import {
	peekCandidatePoolManager,
	type CandidatePoolManager,
} from "../scanner/dataAcquisition/candidatePoolManager";

export const sharedDiscovery = () =>
	process.env.MARKET_DISCOVERY_MODE === "shared";
export const acquisitionScope = () =>
	[
		quantEnvironment().id,
		scannerMarketSource(),
		"crypto_perp",
		profile(),
	].join("|");
let bound: { scope: string; pool?: CandidatePoolManager } | undefined;
export function bindDiscoveryPool(scope: string, pool?: CandidatePoolManager) {
	const registration = { scope, pool };
	bound = registration;
	return () => {
		if (bound === registration) bound = undefined;
	};
}

type Reader =
	| "funding"
	| "periodicAI"
	| "indicators"
	| "dashboard"
	| "aggregator";
export const discoveryReader = {
	read(consumer: Reader) {
		const pool = sharedDiscovery()
			? bound?.scope === acquisitionScope()
				? bound.pool
				: undefined
			: peekCandidatePoolManager();
		if (!pool) return;
		const stats = pool.getStats();
		const running = stats.isRunning && pool.isEnabled();
		const symbols = Object.freeze(pool.getCandidateSymbols());
		const captured = pool.getCandidatePool();
		return {
			consumer,
			running,
			stats,
			symbols,
			// Details have a score order distinct from insertion order.
			candidates: () => structuredClone(captured),
		};
	},
};
