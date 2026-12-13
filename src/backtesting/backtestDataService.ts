import { getBacktestEnv, withBacktestConfigSnapshot } from "./configSnapshot";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveBacktestCsvPath, assertBacktestCsvIdentity, assertNoLegacyBacktestCsv } from "./backtestPaths";
import { createClient } from "../database/runtimeClient";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import {
	type FundingRateHistoryPoint,
	createExchangeClient,
} from "../services/exchangeClient";
import { toContract } from "../utils/contractUtils";
import { createLogger } from "../utils/loggerUtils";
import { loadCandlesFromCsv, type OhlcvCandle } from "./intelligentBacktest";

const logger = createLogger({ name: "backtest-data-service", level: "info" });
const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export interface FetchBacktestDataOptions {
	symbol: string;
	timeframe: string;
	limit: number;
	savePath?: string;
	mergeExisting?: boolean;
	backupExisting?: boolean;
	minLimit?: number;
	minRequiredCandles?: number;
}

export interface FetchBacktestDataResult {
	symbol: string;
	contract: string;
	timeframe: string;
	limit: number;
	candles: OhlcvCandle[];
	savedPath: string;
	backupPath?: string;
}

export interface ClearBacktestDataResult {
	deleted: boolean;
	filePath: string;
	message: string;
}

export interface RepairBacktestDataOptions extends FetchBacktestDataOptions {
	maxBatches?: number;
}

export interface RepairBacktestDataResult extends FetchBacktestDataResult {
	beforeCandles: number;
	fetchedCandles: number;
	repairedGaps: number;
	tailFetched: boolean;
}

async function fetchAndSaveBacktestDataWithSnapshot(
	options: FetchBacktestDataOptions,
): Promise<FetchBacktestDataResult> {
	const symbol = normalizeSymbol(options.symbol || "BTC_USDT");
	const contract = toContract(symbol);
	const timeframe = normalizeTimeframe(options.timeframe || "15m");
	const savedPath = assertBacktestCsvIdentity(options.savePath || getDefaultBacktestCsvPath(symbol, timeframe), symbol, timeframe);
	assertNoLegacyBacktestCsv(savedPath);
	const minLimit = Math.max(1, Math.floor(Number(options.minLimit) || 200));
	const minRequiredCandles = Math.max(
		1,
		Math.floor(Number(options.minRequiredCandles) || 50),
	);
	const limit = Math.max(
		minLimit,
		Math.min(5000, Math.floor(Number(options.limit) || 1000)),
	);
	let fetchedCandles = await fetchRecentCandlesByLimit(
		symbol,
		timeframe,
		limit,
	);
	if (fetchedCandles.length < Math.min(limit, 1500)) {
		const rawCandles = await sharedMarketDataCache.getCandles(
			contract,
			timeframe,
			limit,
		);
		fetchedCandles = mergeCandles(fetchedCandles, normalizeCandles(rawCandles));
	}
	fetchedCandles = closedBacktestCandles(fetchedCandles, timeframe).slice(-limit);
	const candles =
		options.mergeExisting !== false
			? mergeCandles(
					fileExists(savedPath) ? closedBacktestCandles(loadCandlesFromCsvFile(savedPath), timeframe) : [],
					fetchedCandles,
				)
			: fetchedCandles;
	const enrichedCandles = await enrichCandlesWithFundingRates(candles, symbol);
	if (enrichedCandles.length < minRequiredCandles) {
		throw new Error(`交易所返回K线过少: ${candles.length}`);
	}

	let backupPath: string | undefined;
	if(options.mergeExisting===false){
		const interval=timeframeToMs(timeframe);
		for(let i=0;i<enrichedCandles.length;i++){
			if(enrichedCandles[i].timestamp%interval!==0||(i>0&&enrichedCandles[i].timestamp-enrichedCandles[i-1].timestamp!==interval))throw new Error('重新拉取的数据仍有断档或周期错误，原文件未覆盖');
		}
		if(options.backupExisting&&fileExists(savedPath)){
			backupPath=`${savedPath}.${Date.now()}.${randomUUID()}.bak`;
			fs.copyFileSync(savedPath,backupPath,fs.constants.COPYFILE_EXCL);
		}
	}
	writeCandlesToCsv(savedPath, enrichedCandles);
	logger.info(
		`已拉取并保存回测数据: ${symbol} ${timeframe} 拉取${fetchedCandles.length}根/累计${candles.length}根 -> ${savedPath}`,
	);

	return {
		symbol,
		contract,
		timeframe,
		limit,
		candles: enrichedCandles,
		savedPath,
		backupPath,
	};
}

async function collectLatestBacktestCandlesWithSnapshot(
	options: FetchBacktestDataOptions,
): Promise<FetchBacktestDataResult> {
	const symbol = normalizeSymbol(options.symbol || "BTC_USDT");
	const timeframe = normalizeTimeframe(options.timeframe || "15m");
	const savedPath = assertBacktestCsvIdentity(options.savePath || getDefaultBacktestCsvPath(symbol, timeframe), symbol, timeframe);
	assertNoLegacyBacktestCsv(savedPath);
	const existing = fileExists(savedPath)
		? closedBacktestCandles(loadCandlesFromCsvFile(savedPath), timeframe)
		: [];
	if (!existing.length) {
		return fetchAndSaveBacktestData({
			...options,
			symbol,
			timeframe,
			mergeExisting: true,
			minLimit: 5,
			minRequiredCandles: 5,
		});
	}

	const lastTs = existing[existing.length - 1]?.timestamp || 0;
	const fetchedCandles = await fetchCandlesByRange({
		symbol,
		timeframe,
		startTime: lastTs,
		endTime: Date.now(),
		limit: options.limit,
	});
	const candles = await enrichCandlesWithFundingRates(
		mergeCandles(existing, fetchedCandles),
		symbol,
	);
	writeCandlesToCsv(savedPath, candles);
	logger.info(
		`回测数据增量采集完成: ${symbol} ${timeframe} 新增${fetchedCandles.length}根/累计${candles.length}根 -> ${savedPath}`,
	);

	return {
		symbol,
		contract: toContract(symbol),
		timeframe,
		limit: Math.max(
			1,
			Math.min(5000, Math.floor(Number(options.limit) || 1000)),
		),
		candles,
		savedPath,
	};
}

async function repairBacktestCsvDataWithSnapshot(
	options: RepairBacktestDataOptions,
): Promise<RepairBacktestDataResult> {
	const symbol = normalizeSymbol(options.symbol || "BTC_USDT");
	const contract = toContract(symbol);
	const timeframe = normalizeTimeframe(options.timeframe || "15m");
	const savedPath = assertBacktestCsvIdentity(options.savePath || getDefaultBacktestCsvPath(symbol, timeframe), symbol, timeframe);
	assertNoLegacyBacktestCsv(savedPath);
	const existing = fileExists(savedPath)
		? closedBacktestCandles(loadCandlesFromCsvFile(savedPath), timeframe)
		: [];
	if (!existing.length) {
		const fetched = await fetchAndSaveBacktestData({
			...options,
			symbol,
			timeframe,
			savePath: savedPath,
			mergeExisting: true,
			minLimit: 5,
			minRequiredCandles: 5,
		});
		return {
			...fetched,
			beforeCandles: 0,
			fetchedCandles: fetched.candles.length,
			repairedGaps: 0,
			tailFetched: true,
		};
	}

	const intervalMs = timeframeToMs(timeframe);
	const gapRanges = findMissingRanges(existing, intervalMs);
	const maxBatches = Math.max(
		1,
		Math.min(100, Math.floor(Number(options.maxBatches) || 30)),
	);
	let batchesUsed = 0;
	let repairedGaps = 0;
	let fetchedAll: OhlcvCandle[] = [];

	for (const gap of gapRanges) {
		if (batchesUsed >= maxBatches) break;
		const fetched = await fetchCandlesByRange({
			symbol,
			timeframe,
			startTime: gap.startTime,
			endTime: gap.endTime,
			limit: options.limit,
			maxBatches: maxBatches - batchesUsed,
		});
		batchesUsed += Math.max(
			1,
			Math.ceil(
				fetched.length /
					Math.max(
						1,
						Math.min(1500, Math.floor(Number(options.limit) || 1000)),
					),
			),
		);
		if (fetched.length > 0) repairedGaps += 1;
		fetchedAll = fetchedAll.concat(fetched);
	}

	const lastTs = existing[existing.length - 1]?.timestamp || 0;
	let tailFetched = false;
	if (batchesUsed < maxBatches && Date.now() - lastTs > intervalMs * 1.5) {
		const fetched = await fetchCandlesByRange({
			symbol,
			timeframe,
			startTime: lastTs,
			endTime: Date.now(),
			limit: options.limit,
			maxBatches: maxBatches - batchesUsed,
		});
		tailFetched = fetched.length > 0;
		fetchedAll = fetchedAll.concat(fetched);
	}

	const candles = await enrichCandlesWithFundingRates(
		mergeCandles(existing, fetchedAll),
		symbol,
	);
	writeCandlesToCsv(savedPath, candles);
	logger.info(
		`回测数据补齐完成: ${symbol} ${timeframe} 补入${fetchedAll.length}根/累计${candles.length}根 -> ${savedPath}`,
	);

	return {
		symbol,
		contract,
		timeframe,
		limit: Math.max(
			1,
			Math.min(5000, Math.floor(Number(options.limit) || 1000)),
		),
		candles,
		savedPath,
		beforeCandles: existing.length,
		fetchedCandles: fetchedAll.length,
		repairedGaps,
		tailFetched,
	};
}

export function getDefaultBacktestCsvPath(
	symbol: string,
	timeframe: string,
): string {
	const safeSymbol = normalizeSymbol(symbol).replace(/[^A-Z0-9_]/g, "");
	const safeTimeframe = normalizeTimeframe(timeframe).replace(
		/[^a-zA-Z0-9]/g,
		"",
	);
	return path.resolve(
		"data_cache",
		"backtest",
		safeSymbol.replace("_USDT", "USDT"),
		`${safeTimeframe}.csv`,
	);
}

export function clearBacktestCsvFile(
	filePath: string,
): ClearBacktestDataResult {
	const resolved = resolveBacktestCsvPath(filePath);
	assertNoLegacyBacktestCsv(resolved);
	const cacheRoot = path.resolve("data_cache");
	if (
		!resolved
			.toLowerCase()
			.startsWith(cacheRoot.toLowerCase() + path.sep.toLowerCase())
	) {
		throw new Error("只能清除项目 data_cache 目录下的回测CSV文件");
	}
	if (path.extname(resolved).toLowerCase() !== ".csv") {
		throw new Error("只能清除 CSV 文件");
	}
	if (!fileExists(resolved)) {
		return {
			deleted: false,
			filePath: resolved,
			message: "文件不存在，无需清除",
		};
	}
	fs.unlinkSync(resolved);
	logger.warn(`已清除回测数据文件: ${resolved}`);
	return { deleted: true, filePath: resolved, message: "回测数据已清除" };
}

export function writeCandlesToCsv(
	filePath: string,
	candles: OhlcvCandle[],
): void {
	filePath = resolveBacktestCsvPath(filePath);
	assertNoLegacyBacktestCsv(filePath);
	const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
	for (let i = 0; i < sorted.length; i++) {
		if (!isValidCandle(sorted[i]) || (i > 0 && sorted[i].timestamp === sorted[i - 1].timestamp)) throw new Error(`拒绝写入无效或重复 K 线：${sorted[i].timestamp}`);
	}
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const lines = ["timestamp,open,high,low,close,volume,funding_rate"];
	for (const candle of sorted) {
		lines.push(
			[
				candle.timestamp,
				candle.open,
				candle.high,
				candle.low,
				candle.close,
				candle.volume,
				Number.isFinite(Number(candle.funding_rate)) ? candle.funding_rate : "",
			].join(","),
		);
	}
	const temporary = `${filePath}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
		fs.renameSync(temporary, filePath);
	} finally {
		if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
	}
}

export function loadCandlesFromCsvFile(filePath: string): OhlcvCandle[] {
	filePath = resolveBacktestCsvPath(filePath);
	assertNoLegacyBacktestCsv(filePath);
	if (!fileExists(filePath)) return [];
	return loadCandlesFromCsv(filePath);
}

export function mergeCandles(
	existing: OhlcvCandle[],
	incoming: OhlcvCandle[],
): OhlcvCandle[] {
	const byTs = new Map<number, OhlcvCandle>();
	for (const candle of [...existing, ...incoming]) {
		if (!isValidCandle(candle)) continue;
		const previous = byTs.get(candle.timestamp);
		if (!previous) {
			byTs.set(candle.timestamp, candle);
			continue;
		}
		const funding_rate = Number.isFinite(Number(candle.funding_rate))
			? candle.funding_rate
			: previous.funding_rate;
		byTs.set(candle.timestamp, {
			...previous,
			...candle,
			...(Number.isFinite(Number(funding_rate)) ? { funding_rate } : {}),
		});
	}
	return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
}

export interface FundingRateSnapshot {
	timestamp: number;
	fundingRate: number;
}

export function backfillCandlesWithFundingSnapshots(
	candles: OhlcvCandle[],
	snapshots: FundingRateSnapshot[],
	maxAgeMs = 12 * 60 * 60_000,
): OhlcvCandle[] {
	if (candles.length === 0 || snapshots.length === 0) return candles;
	const sortedSnapshots = snapshots
		.filter(
			(item) =>
				Number.isFinite(item.timestamp) && Number.isFinite(item.fundingRate),
		)
		.sort((a, b) => a.timestamp - b.timestamp);
	if (sortedSnapshots.length === 0) return candles;
	let cursor = 0;
	return [...candles]
		.sort((a, b) => a.timestamp - b.timestamp)
		.map((candle) => {
			if (Number.isFinite(Number(candle.funding_rate))) return candle;
			while (
				cursor + 1 < sortedSnapshots.length &&
				sortedSnapshots[cursor + 1].timestamp <= candle.timestamp
			) {
				cursor++;
			}
			const before = sortedSnapshots[cursor];
			const age = candle.timestamp - before.timestamp;
			return age >= 0 && age <= maxAgeMs
				? { ...candle, funding_rate: before.fundingRate }
				: candle;
		});
}

async function enrichCandlesWithFundingRates(
	candles: OhlcvCandle[],
	symbol: string,
): Promise<OhlcvCandle[]> {
	if (candles.length === 0) return candles;
	const missing = candles.filter(
		(candle) => !Number.isFinite(Number(candle.funding_rate)),
	).length;
	if (missing === 0) return candles;
	const first = candles[0]?.timestamp;
	const last = candles[candles.length - 1]?.timestamp;
	if (!Number.isFinite(first) || !Number.isFinite(last)) return candles;
	const maxAgeHours = Number.parseFloat(
		getBacktestEnv("INTELLIGENT_BACKTEST_FUNDING_BACKFILL_MAX_AGE_HOURS") || "12",
	);
	const maxAgeMs = Math.max(
		1,
		(Number.isFinite(maxAgeHours) ? maxAgeHours : 12) * 60 * 60_000,
	);
	const beforeFilled = candles.filter((candle) =>
		Number.isFinite(Number(candle.funding_rate)),
	).length;
	const localSnapshots = await loadFundingRateSnapshots(symbol, first, last);
	let enriched =
		localSnapshots.length > 0
			? backfillCandlesWithFundingSnapshots(candles, localSnapshots, maxAgeMs)
			: candles;
	const missingAfterLocal = enriched.filter(
		(candle) => !Number.isFinite(Number(candle.funding_rate)),
	).length;
	if (missingAfterLocal > 0) {
		const exchangeSnapshots = await loadExchangeFundingRateSnapshots(
			symbol,
			first,
			last,
		);
		if (exchangeSnapshots.length > 0) {
			enriched = backfillCandlesWithFundingSnapshots(
				enriched,
				exchangeSnapshots,
				maxAgeMs,
			);
		}
	}
	const filled =
		enriched.filter((candle) => Number.isFinite(Number(candle.funding_rate)))
			.length - beforeFilled;
	if (filled > 0)
		logger.info(
			`回测K线资金费率回填完成: ${symbol} filled=${filled} local=${localSnapshots.length}`,
		);
	return enriched;
}

export function normalizeFundingRateHistoryRows(
	rows: FundingRateHistoryPoint[],
): FundingRateSnapshot[] {
	return rows
		// Dividend-related settlements are one-off cash flows, never forward-filled as recurring rates.
		.filter(row => row.rateType !== "Special")
		.map((row) => {
			const item = row as Record<string, unknown>;
			return {
				timestamp: parseFundingTimestamp(
					item.t ?? item.time ?? item.timestamp ?? item.fundingTime,
				),
				fundingRate: Number.parseFloat(
					String(
						item.realizedRate ?? item.r ??
							item.funding_rate ??
							item.fundingRate ??
							item.rate ??
							"",
					),
				),
			};
		})
		.filter(
			(item) =>
				Number.isFinite(item.timestamp) && Number.isFinite(item.fundingRate),
		)
		.sort((a, b) => a.timestamp - b.timestamp);
}

function parseFundingTimestamp(value: unknown): number {
	const numeric = Number(value);
	if (Number.isFinite(numeric)) {
		return numeric < 10_000_000_000
			? Math.floor(numeric * 1000)
			: Math.floor(numeric);
	}
	const parsed = Date.parse(String(value || ""));
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

async function loadExchangeFundingRateSnapshots(
	symbol: string,
	startMs: number,
	endMs: number,
): Promise<FundingRateSnapshot[]> {
	if (
		(
			getBacktestEnv("BACKTEST_FUNDING_HISTORY_FETCH_ENABLED") || "true"
		).toLowerCase() === "false"
	) {
		return [];
	}
	try {
		const client = createExchangeClient();
		const rows = await client.getFundingRateHistory(toContract(symbol), {
			startTime: startMs - 24 * 60 * 60_000,
			endTime: endMs + 24 * 60 * 60_000,
			limit: 1000,
		});
		const snapshots = normalizeFundingRateHistoryRows(rows);
		if (snapshots.length > 0) {
			logger.info(
				`交易所历史资金费率补采完成: ${symbol} snapshots=${snapshots.length}`,
			);
		}
		return snapshots;
	} catch (error) {
		logger.debug(`交易所历史资金费率补采失败，跳过回填: ${String(error)}`);
		return [];
	}
}

async function loadFundingRateSnapshots(
	symbol: string,
	startMs: number,
	endMs: number,
): Promise<FundingRateSnapshot[]> {
	const variants = fundingSymbolVariants(symbol);
	const placeholders = variants.map(() => "?").join(", ");
	try {
		const res = await dbClient.execute({
			sql: `SELECT timestamp, funding_rate
			      FROM trading_signals
			      WHERE symbol IN (${placeholders})
			        AND funding_rate IS NOT NULL
			        AND timestamp >= ?
			        AND timestamp <= ?
			      ORDER BY timestamp ASC
			      LIMIT 10000`,
			args: [
				...variants,
				toChinaIso(startMs - 24 * 60 * 60_000),
				toChinaIso(endMs + 24 * 60 * 60_000),
			],
		});
		return (res.rows || [])
			.map((row) => {
				const item = row as Record<string, unknown>;
				return {
					timestamp: Date.parse(String(item.timestamp || "")),
					fundingRate: Number.parseFloat(String(item.funding_rate ?? "")),
				};
			})
			.filter(
				(item) =>
					Number.isFinite(item.timestamp) && Number.isFinite(item.fundingRate),
			);
	} catch (error) {
		logger.debug(`回测资金费率快照读取失败，跳过回填: ${String(error)}`);
		return [];
	}
}

function fundingSymbolVariants(symbol: string): string[] {
	const normalized = normalizeSymbol(symbol);
	const base = normalized.replace("_USDT", "");
	return Array.from(
		new Set(
			[base, normalized, normalized.replace("_", "-"), `${base}USDT`].filter(
				Boolean,
			),
		),
	);
}

function toChinaIso(ms: number): string {
	const shifted = new Date(ms + 8 * 60 * 60_000);
	return `${shifted.toISOString().replace(/\.\d{3}Z$/, "")}+08:00`;
}

async function fetchRecentCandlesByLimit(
	symbol: string,
	timeframe: string,
	limit: number,
): Promise<OhlcvCandle[]> {
	const intervalMs = timeframeToMs(timeframe);
	const target = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 1000)));
	const endTime = Date.now();
	const startTime = endTime - intervalMs * (target + 10);
	const candles = await fetchCandlesByRange({
		symbol,
		timeframe,
		startTime,
		endTime,
		limit: Math.min(1500, target),
		maxBatches: Math.ceil(target / 1500) + 2,
	});
	return candles.slice(-target);
}

async function fetchCandlesByRangeWithSnapshot(options: {
	symbol: string;
	timeframe: string;
	startTime: number;
	endTime: number;
	limit?: number;
	maxBatches?: number;
}, clientOverride?: Pick<Awaited<ReturnType<typeof createExchangeClient>>, "getFuturesCandles">): Promise<OhlcvCandle[]> {
	const start = Math.floor(Number(options.startTime));
	const end = Math.floor(Number(options.endTime));
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
		return [];

	const symbol = normalizeSymbol(options.symbol);
	const contract = toContract(symbol);
	const timeframe = normalizeTimeframe(options.timeframe);
	const client = clientOverride ?? await createExchangeClient();
	const intervalMs = timeframeToMs(timeframe);
	const limit = Math.max(
		1,
		Math.min(1500, Math.floor(Number(options.limit) || 1000)),
	);
	const maxBatches = Math.max(
		1,
		Math.min(100, Math.floor(Number(options.maxBatches) || 30)),
	);
	const out: OhlcvCandle[] = [];
	let cursor = start;

	for (let batch = 0; batch < maxBatches && cursor <= end; batch++) {
		const batchEnd = Math.min(end, cursor + intervalMs * limit - 1);
		const raw = await client.getFuturesCandles(contract, timeframe, limit, 2, {
			startTime: cursor,
			endTime: batchEnd,
		});
		const candles = normalizeCandles(raw).filter(
			(c) => c.timestamp >= cursor && c.timestamp <= batchEnd,
		);
		out.push(...candles);
		const newest = candles[candles.length - 1]?.timestamp;
		if (!newest || newest < cursor) break;
		cursor = Math.max(newest + intervalMs, batchEnd + 1);
	}

	return closedBacktestCandles(normalizeCandles(out), timeframe);
}

function findMissingRanges(
	candles: OhlcvCandle[],
	intervalMs: number,
): Array<{ startTime: number; endTime: number }> {
	const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
	const ranges: Array<{ startTime: number; endTime: number }> = [];
	for (let i = 1; i < sorted.length; i++) {
		const prev = sorted[i - 1];
		const current = sorted[i];
		const gap = current.timestamp - prev.timestamp;
		if (gap > intervalMs * 1.5) {
			const startTime = prev.timestamp + intervalMs;
			const endTime = current.timestamp - intervalMs;
			if (endTime >= startTime) ranges.push({ startTime, endTime });
		}
	}
	return ranges;
}

function timeframeToMs(timeframe: string): number {
	const match = /^(\d+)([mhd])$/i.exec(String(timeframe || "15m").trim());
	if (!match) throw new Error(`不支持的K线周期: ${timeframe}`);
	const value = Number.parseInt(match[1], 10);
	const unit = match[2].toLowerCase();
	if (unit === "m") return value * 60 * 1000;
	if (unit === "h") return value * 60 * 60 * 1000;
	return value * 24 * 60 * 60 * 1000;
}

export function closedBacktestCandles(candles: OhlcvCandle[], timeframe: string, now = Date.now()): OhlcvCandle[] {
	const intervalMs = timeframeToMs(timeframe);
	return candles.filter((candle) => candle.timestamp + intervalMs <= now);
}

export function normalizeCandles(rawCandles: unknown[]): OhlcvCandle[] {
	const candles = (rawCandles || [])
		.map(parseRawCandle)
		.filter((c): c is OhlcvCandle => Boolean(c))
		.sort((a, b) => a.timestamp - b.timestamp);

	const byTs = new Map<number, OhlcvCandle>();
	for (const candle of candles) {
		byTs.set(candle.timestamp, candle);
	}
	return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function parseRawCandle(candle: unknown): OhlcvCandle | null {
	if (!candle) return null;

	if (Array.isArray(candle)) {
		// 中文注释：兼容常见数组格式：[ts, open, high, low, close, volume] 或 [ts, volume, close, high, low, open]
		const nums = candle.map((v) => Number.parseFloat(String(v)));
		if (nums.length < 6) return null;
		const ts = normalizeTimestamp(nums[0]);
		// 交易所数组的第七列可能是收盘时间或成交额，不是资金费率。
		const firstFormat = {
			timestamp: ts,
			open: nums[1],
			high: nums[2],
			low: nums[3],
			close: nums[4],
			volume: nums[5],
		};
		if (isValidCandle(firstFormat)) return firstFormat;
		const gateFormat = {
			timestamp: ts,
			open: nums[5],
			high: nums[3],
			low: nums[4],
			close: nums[2],
			volume: nums[1],
		};
		return isValidCandle(gateFormat) ? gateFormat : null;
	}

	if (typeof candle !== "object") return null;
	const row = candle as Record<string, unknown>;
	const timestamp = normalizeTimestamp(
		readNumber(row, ["timestamp", "t", "time", "ts", "openTime"]),
	);
	const fundingRate = readNumber(row, [
		"funding_rate",
		"fundingRate",
		"r",
		"rate",
	]);
	const parsed = {
		timestamp,
		open: readNumber(row, ["open", "o"]),
		high: readNumber(row, ["high", "h"]),
		low: readNumber(row, ["low", "l"]),
		close: readNumber(row, ["close", "c"]),
		volume: readNumber(row, ["volume", "v", "vol", "baseVolume"]),
		...(Number.isFinite(fundingRate) ? { funding_rate: fundingRate } : {}),
	};
	return isValidCandle(parsed) ? parsed : null;
}

function readNumber(obj: Record<string, unknown>, keys: string[]): number {
	for (const key of keys) {
		if (obj[key] !== undefined && obj[key] !== null) {
			const n = Number.parseFloat(String(obj[key]));
			if (Number.isFinite(n)) return n;
		}
	}
	return Number.NaN;
}

function normalizeTimestamp(value: number): number {
	if (!Number.isFinite(value)) return Number.NaN;
	return value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
}

function isValidCandle(candle: OhlcvCandle): boolean {
	return (
		[
			candle.timestamp,
			candle.open,
			candle.high,
			candle.low,
			candle.close,
			candle.volume,
		].every((n) => Number.isFinite(n)) &&
		candle.timestamp > 0 &&
		candle.low > 0 &&
		candle.high >= Math.max(candle.open, candle.close) &&
		candle.low <= Math.min(candle.open, candle.close) &&
		candle.volume >= 0 &&
		candle.open > 0 &&
		candle.close > 0
	);
}

function normalizeSymbol(symbol: string): string {
	const upper = String(symbol || "BTC_USDT")
		.trim()
		.toUpperCase()
		.replace("-USDT", "_USDT");
	return `${upper.replace(/(?:[_-]?USDT)$/, "")}_USDT`;
}

function normalizeTimeframe(timeframe: string): string {
	const tf = String(timeframe || "15m").trim();
	const allowed = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "4h"]);
	if (!allowed.has(tf)) throw new Error(`不支持的K线周期: ${tf}`);
	return tf;
}

function fileExists(filePath: string): boolean {
	try {
		return fs.existsSync(filePath);
	} catch {
		return false;
	}
}

export function fetchAndSaveBacktestData(...args: Parameters<typeof fetchAndSaveBacktestDataWithSnapshot>): ReturnType<typeof fetchAndSaveBacktestDataWithSnapshot> {
  return withBacktestConfigSnapshot(() => fetchAndSaveBacktestDataWithSnapshot(...args));
}

export function collectLatestBacktestCandles(...args: Parameters<typeof collectLatestBacktestCandlesWithSnapshot>): ReturnType<typeof collectLatestBacktestCandlesWithSnapshot> {
  return withBacktestConfigSnapshot(() => collectLatestBacktestCandlesWithSnapshot(...args));
}

export function repairBacktestCsvData(...args: Parameters<typeof repairBacktestCsvDataWithSnapshot>): ReturnType<typeof repairBacktestCsvDataWithSnapshot> {
  return withBacktestConfigSnapshot(() => repairBacktestCsvDataWithSnapshot(...args));
}

export function fetchCandlesByRange(...args: Parameters<typeof fetchCandlesByRangeWithSnapshot>): ReturnType<typeof fetchCandlesByRangeWithSnapshot> {
  return withBacktestConfigSnapshot(() => fetchCandlesByRangeWithSnapshot(...args));
}
