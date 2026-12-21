import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import {
	evaluateResearchStrategies,
	DEFAULT_QUANT_CONFIG,
} from "../src/quant/strategies";
import { QUANT_RULE_PROFILES } from "../src/quant/rules";
import { profiles, arms, type Batch } from "../src/marketDiscovery/profiles";
import type {
	Execution,
	Experiment,
} from "../src/backtesting/scannerLab/discoveryCompare";

type Call = {
	at: number;
	ms: number;
	path: string;
	status: number;
	params: Record<string, string>;
};
type Trial = Batch & {
	execution: Execution & { exitMs: number; rules: unknown; config: unknown };
};
// Reconstruct from successful wire responses, including the original contract and interval.
// Never substitute later candles, synthetic prices, or partial evidence.
export function verifyRaw(dir: string, b: Trial, c: Experiment, calls: Call[]) {
	const x = b.execution;
	const config = {
		...DEFAULT_QUANT_CONFIG,
		mode: "multi" as const,
		maxPositions: c.slots,
	};
	if (
		!isDeepStrictEqual(x.config, config) ||
		!isDeepStrictEqual(x.rules, QUANT_RULE_PROFILES.standard) ||
		x.exitMs !== 60000 ||
		x.reserved !== 0 ||
		x.otherNet !== 0 ||
		!isDeepStrictEqual(x.overhead, { A: 0, B: 0, C: 0 })
	)
		throw Error("research_parameters");
	const p = profiles(b, c);
	let i = 0;
	const consume = (path: string, params: Record<string, string>) => {
		for (let n = 0; n < 3; n++) {
			const row = calls[i++];
			if (
				!row ||
				row.path !== path ||
				!isDeepStrictEqual(row.params, params) ||
				!Number.isSafeInteger(row.at) ||
				row.at < b.at ||
				!Number.isSafeInteger(row.ms) ||
				row.ms < 0
			)
				throw Error("invalid_request_sequence");
			if (row.status === 0) continue;
			if (row.status !== 200) throw Error("unexpected_http");
			const raw = JSON.parse(
				gunzipSync(readFileSync(join(dir, "raw-" + i + ".json.gz")), {
					maxOutputLength: 16 * 1024 * 1024,
				}).toString(),
			);
			return { raw, at: row.at + row.ms };
		}
		throw Error("retry_limit");
	};
	const depth = (contract: string) => {
		const { raw, at } = consume("order_book", { contract, limit: "5" });
		const ask = raw.asks.find((level: any) => Number(level.s) > 0);
		const bid = raw.bids.find((level: any) => Number(level.s) > 0);
		const age = at - Number(raw.current) * 1000;
		const mid = (Number(ask?.p) + Number(bid?.p)) / 2;
		if (
			!Number.isFinite(mid) ||
			!(Number(ask?.p) >= Number(bid?.p) && Number(bid?.p) > 0) ||
			!Number.isFinite(age) ||
			age < -1000 ||
			age > 30000
		)
			throw Error("invalid_depth");
		return { at, ask, bid, mid };
	};
	const used = new Set<string>();
	const exits = [];
	let contracts: any[] | undefined;
	for (const symbol of new Set(arms.flatMap((k) => p[k]))) {
		if (
			!arms.some((k) => {
				let ms = 0;
				for (const s of p[k]) {
					if (s === symbol) return ms <= c.budgetMs;
					if (used.has(s)) ms += x.reads[s].ms;
				}
				return false;
			})
		)
			continue;
		used.add(symbol);
		const read = x.reads[symbol];
		const start = calls[i]?.at;
		const contract = symbol + "_USDT";
		const bars = consume("candlesticks", {
			contract,
			interval: "15m",
			limit: "120",
		}).raw;
		const hourly = consume("candlesticks", {
			contract,
			interval: "1h",
			limit: "60",
		}).raw;
		const quote = depth(contract);
		if (
			!read?.depth ||
			!Number.isFinite(read.ms) ||
			read.ms < quote.at - start ||
			read.ms > quote.at - start + 1500
		)
			throw Error("read_time_mismatch");
		const { signals } = evaluateResearchStrategies(
			symbol,
			bars,
			hourly,
			config,
			b.at,
			QUANT_RULE_PROFILES.standard,
		);
		const signal = signals.sort((a, b) => b.edgeBps - a.edgeBps)[0];
		if (!signal) {
			if (read.signal !== null) throw Error("invented_signal");
			continue;
		}
		if (!read.signal || quote.at > signal.expiresAt)
			throw Error("signal_mismatch");
		contracts ??= consume("contracts", {}).raw as any[];
		const instrument = contracts.find((row) => row.name === contract);
		const level = signal.side === "long" ? quote.ask : quote.bid;
		const unit = Number(instrument?.quanto_multiplier) * Number(level.p);
		const size = Math.min(Math.floor(c.notional / unit), Number(level.s));
		if (
			!(
				unit > 0 &&
				Number(instrument?.order_size_min) > 0 &&
				Number.isFinite(size)
			)
		)
			throw Error("invalid_contract");
		const fill =
			size >= Number(instrument.order_size_min)
				? (size * unit) / c.notional
				: 0;
		if (read.signal.priority !== signal.edgeBps || read.signal.fill !== fill)
			throw Error("invalid_fill");
		exits.push({ contract, quote, saved: read.signal, side: signal.side });
	}
	for (const { contract, quote, saved, side } of exits) {
		const exit = depth(contract);
		const expected =
			(exit.mid / quote.mid - 1) * 10000 * (side === "long" ? 1 : -1);
		const lag = exit.at - quote.at - x.exitMs;
		if (
			lag < -100 ||
			lag > 15100 ||
			saved.exitAt < exit.at ||
			saved.exitAt - exit.at > 100 ||
			saved.grossBps !== expected
		)
			throw Error("invalid_exit");
	}
	if (i !== calls.length || used.size !== Object.keys(x.reads).length)
		throw Error("extra_reads");
	return { symbols: used.size, signals: exits.length };
}

// Failed windows are excluded from account replay. Surface signals that preceded
// the first contract lookup so the missingness is visible alongside the ledger.
export function partialLookup(dir: string, slot: number, slots: number) {
	const read = (key: string) =>
		JSON.parse(readFileSync(join(dir, key + ".json"), "utf8"));
	const calls: Call[] = read("requests");
	const pos = calls.findIndex((c) => c.path === "contracts");
	if (pos < 3) return null;
	const [fast, slow, depth] = calls.slice(pos - 3, pos);
	const contract = fast.params.contract;
	if (
		fast.path !== "candlesticks" ||
		slow.path !== "candlesticks" ||
		fast.params.interval !== "15m" ||
		slow.params.interval !== "1h" ||
		depth.path !== "order_book" ||
		!contract.endsWith("_USDT") ||
		[fast, slow, depth].some(
			(c) => c.status !== 200 || c.params.contract !== contract,
		)
	)
		return null;
	const sample = read("sample"),
		w = read("window");
	const symbol = contract.slice(0, -5);
	const groups = arms.filter((k) => sample[k].includes(symbol));
	if (
		!groups.length ||
		w.from !== slot ||
		sample.at < slot ||
		sample.at >= slot + 90000 ||
		w.until !== sample.at + 1 ||
		!isDeepStrictEqual(w.config, {
			...DEFAULT_QUANT_CONFIG,
			mode: "multi",
			maxPositions: slots,
		}) ||
		!isDeepStrictEqual(w.rules, QUANT_RULE_PROFILES.standard)
	)
		return null;
	const raw = (i: number) =>
		JSON.parse(
			gunzipSync(readFileSync(join(dir, "raw-" + i + ".json.gz")), {
				maxOutputLength: 1024 * 1024,
			}).toString(),
		);
	const signal = evaluateResearchStrategies(
		symbol,
		raw(pos - 2),
		raw(pos - 1),
		w.config,
		sample.at,
		w.rules,
	).signals.sort((a, b) => b.edgeBps - a.edgeBps)[0];
	if (!signal) return null;
	return {
		slot,
		symbol,
		groups,
		strategy: signal.strategy,
		side: signal.side,
		lookupMs: calls[pos].ms,
		accountEligible: false,
	};
}
