// Only linked into the offline bundle. Each arm gets its own clock, caches and event sink.
import { SymbolSideCooldown } from "../../scanner/utils/symbolSideCooldown";
const noop = () => {};
export const createLogger = () => ({ info: noop, debug: noop, error: noop, warn: noop, trace: noop });
export const createClient = () => ({ execute: async () => ({ rows: [] }) });
export const getChinaTimeISO = () => new Date(Date.now()).toISOString();
export const incMetric = noop;
export const runtimeMonitoring = { beginFilter: () => ({ pending: noop, finish: noop }) };
export const scannerEventBus = { emit: noop };
export const saveForwardEvaluation = async () => ({ status: "offline" });
export const toContract = (s: string) => s.replace(/_?USDT$/, "") + "_USDT";
export const replay = {
	runtime: {} as Record<string, string | number>,
	events: [] as any[],
	candles: (_contract: string, _tf: string, _limit: number): any[] => [],
	book: (_symbol: string, _depth: number): any => undefined,
};
export const recordScannerGateEvent = async (e: any) => {
	if (e.gateId === "aggregation_terminal" || e.stage === "pipeline") replay.events.push(e);
};
export const getRuntimeString = async (k: string, d: string) => String(replay.runtime[k] ?? d);
export const getRuntimeNumber = async (k: string, d: number) => Number(replay.runtime[k] ?? d);
export const observeScannerPolicyRead = (_k: string, v: unknown) => v;
export const withScannerReplayFilter = (_id: string, _filter: string, run: () => unknown) => run();
export const observeScannerCandleRead = async (c: string, tf: string, n: number) => replay.candles(c, tf, n);
export const scannerMarketDataCache = { getCandles: observeScannerCandleRead };
export const createScannerMarketClient = () => ({ getCandlesticks: observeScannerCandleRead });
export const getOrderBookStats = async (s: string, n: number) => replay.book(s, n);
export const cooldownCandidate = (s: any) => ({
	id: s.id,
	symbol: s.symbol,
	side: s.metadata.direction,
	score: s.score,
	grade: s.grade,
	scope: "offline",
});
let cooldown: SymbolSideCooldown;
export const liveSignalCooldown = {
	assess: (candidate: any, now: number, p: any) =>
		(cooldown ??= new SymbolSideCooldown()).assess(candidate, now, p.cooldownMs, p.minScoreDelta),
};
