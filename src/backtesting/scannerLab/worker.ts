import { createDefaultFilters, FilterRegistry } from "../../scanner/filters";
import { FilterPipeline } from "../../scanner/pipeline/filterPipeline";
import { SignalAggregator } from "../../scanner/signals/signalAggregator";
import { SignalScorer } from "../../scanner/signals/signalScorer";
import { SignalDeduplicator } from "../../scanner/signals/signalDeduplicator";
import {
	passesLlmHighValueGate,
	gradeMeets,
	applyForwardGradePolicy,
	controlledAReview, reviewEligible, g1ReviewAllowed,
	isGradeBReviewRoute,
} from "../../scanner/reviewGate";
import { replay } from "./adapters";
import { evaluateLiquidityEvidence } from "../../scanner/utils/liquidityEvidence";
import { rankSignalBatch } from "../../scanner/batchRanking";
import { marketAt, historyWindow } from "./history";

const base = (s: string) => s.replace(/_?USDT$/, "");
const bookFilters = new Set([
	"orderbook_imbalance",
	"depth_quality",
	"spread_quality",
	"open_interest_anomaly",
]);
const stages = [
	"raw",
	"primary",
	"direction",
	"grade",
	"forward",
	"emit",
	"liquidity",
	"bridge",
	"review",
	"selected",
];
const bump = (obj: Record<string, number>, key: string) => {
	obj[key] = (obj[key] || 0) + 1;
};
async function main(input: any) {
	const { history, frames, config, from, end } = input;
	let now = from;
	Date.now = () => now;
	replay.runtime = config.runtime;
	process.env.SCANNER_ENTRY_COST_GUARD = String(config.guard === true);
	process.env.SCANNER_FORWARD_COST_MODEL_JSON = config.entryCosts ? JSON.stringify(config.entryCosts) : "";
	process.env.SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY = String(config.background);
	const registry = new FilterRegistry(),
		excluded: string[] = [];
	const hits: Record<string, { tested: number; matched: number }> = {};
	for (const filter of createDefaultFilters()) {
		const def = config.filters.find((f: any) => f.id === filter.config.id);
		if (!def?.enabled) continue;
		if (!frames && bookFilters.has(def.id)) {
			excluded.push(def.id);
			continue;
		}
		filter.updateConfig(def);
		hits[def.id] = { tested: 0, matched: 0 };
		registry.register(filter);
	}
	const pipeline = new FilterPipeline(registry, config.pipeline);
	const aggregator = new SignalAggregator(
		new SignalScorer(),
		new SignalDeduplicator(config.dedup),
		config.aggregator,
	);
	const cfg = config.bridge;
	const counts = Object.fromEntries(stages.map((k) => [k, 0]));
	const reasons: Record<string, number> = {},
		missing: Record<string, number> = {};
	const rows: any[] = [];
	let checked = 0,
		diverged = 0,
		batches = 0;
	async function processFrame(frame: any) {
		now = frame.at;
		replay.events = [];
		replay.candles = (symbol, tf, limit) => {
			const list = frames
				? frame.reads.find(
						(r: any) =>
							base(r.contract) === base(symbol) &&
							r.timeframe === tf &&
							r.limit === limit &&
							r.status === "returned",
					)?.rows
				: historyWindow(history[base(symbol)], now, tf, limit, input.warm?.[base(symbol) + ":" + tf]);
			if (!list?.length || list.length < limit) bump(missing, "candles_" + tf);
			return list || [];
		};
		replay.book = (symbol, depth) => {
			const row = frame.books?.find(
				(r: any) =>
					base(r.request.symbol) === base(symbol) && r.request.depth === depth && r.status === "returned",
			);
			if (!row?.stats) {
				bump(missing, "book");
				throw Error("no_book");
			}
			return row.stats;
		};
		const candidates = await pipeline.process(frame.market);
		const signals = await aggregator.generateSignals(candidates, cfg.portfolioControlledA === true && cfg.llmTriggerMinGrade === "S");
		const pending: any[] = [];
		const outcomes = new Map<string, any>();
		for (const market of frame.market) {
			const symbol = market.symbol;
			const event = (id: string) => replay.events.find((e) => e.symbol === symbol && e.gateId === id);
			const filters =
				event("candidate_evidence")?.metadata.evidence.filters ??
				(!registry.getEnabled().length || config.pipeline?.enabled === false ? {} : null);
			const trace = event("aggregation_terminal")?.metadata.aggregationEvidence.stages;
			const signal = signals.find((s) => s.symbol === symbol);
			if (!filters || (trace && Object.values(trace).some((s: any) => s.status === "error")))
				throw Error("trace_error");
			const out = {
				at: now,
				symbol: base(symbol),
				stage: "raw",
				side: signal?.direction,
				score: signal?.score,
				grade: signal?.grade,
				reason: "primary",
				matched: [] as string[],
			};
			outcomes.set(symbol, out);
			for (const [id, f] of Object.entries(filters) as [string, any][]) {
				if (f.status === "error") throw Error("filter_error");
				if (f.status === "not_evaluated") continue;
				hits[id].tested++;
				if (f.status === "pass") {
					hits[id].matched++;
					out.matched.push(id);
				}
			}
			if (frames) {
				if (hits.open_interest_anomaly && !Number.isFinite(market.open_interest)) bump(missing, "oi");
				if (hits.macd_cross && !Number.isFinite(market.macd)) bump(missing, "macd");
				if (hits.rsi_extreme && !Number.isFinite(market.rsi)) bump(missing, "rsi");
				const recorded = frame.gates.filter(
					(e: any) => e.symbol === symbol && ["candidate_evidence", "aggregation_terminal"].includes(e.gateId),
				);
				const same = (actual: any, expected: any) =>
					Object.keys(actual || {}).length === Object.keys(expected || {}).length &&
					Object.entries(actual || {}).every(([k, v]: [string, any]) => expected?.[k] === v.status);
				checked++;
				if (
					!same(filters, recorded.find((e: any) => e.gateId === "candidate_evidence")?.stages) ||
					!same(trace, recorded.find((e: any) => e.gateId === "aggregation_terminal")?.stages)
				)
					diverged++;
			}
			if (!trace) continue;
			out.stage = "primary";
			for (const [stage, step] of Object.entries(trace) as [string, any][]) {
				if (step.status === "reject") {
					out.reason = stage;
					break;
				}
				if (step.status === "pass" && stages.includes(stage)) out.stage = stage;
			}
			if (!signal) continue;
			const liquidity = evaluateLiquidityEvidence(market, signal.metadata, now);
			if (liquidity.requiresHighGrade && !gradeMeets(signal.grade, cfg.lowLiquidityMinGrade)) {
				out.reason = liquidity.status === "unknown" ? "unknown_liquidity" : "low_liquidity";
				continue;
			}
			out.stage = "liquidity";
			const metadata = signal.metadata || {};
			if (metadata.gateCalibrationGradeMode === "b" && signal.grade === "B")
				metadata.gateCalibrationBRoute = replay.runtime.SCANNER_B_GRADE_ROUTE;
			if (
				(metadata.gateCalibrationGradeMode === "b" &&
					signal.grade === "B" &&
					!isGradeBReviewRoute(signal.grade, metadata)) ||
				(!gradeMeets(signal.grade, cfg.bridgeMinGrade) && !isGradeBReviewRoute(signal.grade, metadata))
			) {
				out.reason = "bridge_grade";
				continue;
			}
			const bridge = {
				...signal,
				signalId: signal.id,
				timestamp: new Date(now).toISOString(),
				metadata,
				forwardEvaluation: metadata._forwardEvaluation,
			};
			const { effectiveGrade } = applyForwardGradePolicy(signal.grade, bridge);
			const profile = metadata.positionCycleTargetProfile ?? null;
			if (!g1ReviewAllowed(signal.grade, effectiveGrade, cfg, bridge, cfg.portfolioControlledA === true) ||
				(!reviewEligible(signal.grade, effectiveGrade, cfg, bridge, profile) &&
				!(cfg.portfolioControlledA && controlledAReview(signal.grade, effectiveGrade, cfg, bridge)))) {
				out.reason = "review_grade";
				continue;
			}
			out.stage = "bridge";
			const gate = await passesLlmHighValueGate(bridge, cfg, profile);
			if (!gate.ok || gate.readOnly) {
				out.reason = gate.readOnly ? "readonly" : "high_value";
				continue;
			}
			out.stage = "review";
			out.reason = "batch";
			pending.push({ ...out, timestamp: now, grade: effectiveGrade, original: symbol });
		}
		const selected = rankSignalBatch(pending, (e) => e, now + 500);
		if (selected.length) batches++;
		for (const item of selected)
			Object.assign(outcomes.get(item.original), { stage: "selected", reason: "selected" });
		for (const out of outcomes.values()) {
			for (const key of stages.slice(0, stages.indexOf(out.stage) + 1)) counts[key]++;
			bump(reasons, out.reason);
			rows.push(out);
		}
	}
	if (frames) {
		for (const frame of frames) await processFrame(frame);
	} else
		for (let at = from; at < end; at += 60000) {
			const market = Object.keys(history).map((symbol) =>
				marketAt(symbol, history[symbol], (at - history[symbol][0].t) / 60000, input.warm?.[symbol + ":15m"]),
			);
			await processFrame({ at, market });
		}
	return { counts, hits, reasons, excluded, missing, checked, diverged, batches, rows };
}
process.once("message", async (input) => {
	try {
		const result = await main(input);
		process.send!(result, () => process.exit(0));
	} catch (e) {
		process.stderr.write(String((e as Error).stack));
		process.exit(1);
	}
});
