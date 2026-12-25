import fs from "node:fs";
import path from "node:path";
import { alignOrderPrice } from "../utils/orderUtils";
import {
	computeEmaLatest,
	computeWilderAtr,
	computeWilderRsiSeries as computeSharedWilderRsiSeries,
} from "../utils/indicators";
import {
	getUsEquitySector,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getUsEquityEasternDayKey,
} from "./tokenizedStockContractSession";
import type { NormalizedEquityCandle, UsEquityQuantSignal } from "./usEquityQuantEngine";

/** 经 5 年牛熊 + 2026 Binance 实盘周期双重实证的核心蓝筹 8 股（IBS+RSI2 专用池） */
export const US_EQUITY_IBS_CORE_BASES = new Set([
	"SPY",
	"QQQ",
	"NVDA",
	"MSFT",
	"AAPL",
	"GOOGL",
	"META",
	"AMZN",
]);

/** 经 2026 实盘永续验证通过的纯 BTC 代理美股（剔除高噪音 HOOD 与结构性溢价压缩 MSTR，仅保留 COIN） */
export const US_EQUITY_CRYPTO_PROXY_BASES = new Set(["COIN"]);

/** 跨市场 1H 残差引擎止损后最短冷却时长（分钟），避免单边脱锚连续接刀 */
export const US_EQUITY_CROSS_PROXY_MIN_COOLDOWN_MINUTES = 360;

/**
 * 三引擎统一定仓计算（回测与实盘 100% 同源）：
 * - xsec_momentum：按多空对称目标总敞口（1%风险档对应总敞口 1.2x，即单侧 0.6x）按逆波动率权重分配，
 *   避免日线 3.5 ATR 宽止损把 6 只对称腿压成极小蚂蚁仓；
 * - ibs_rsi2_daily：蓝筹高胜率低回撤波段，在单笔硬止损风险可控前提下给予 35% 名义目标配比；
 * - crypto_proxy_zscore：1H 窄止损高频引擎施加 0.55x 风险降权并封顶 25% 名义敞口，防止单腿绑架组合波动。
 */
export function resolveThreeEngineTargetNotional(input: {
	strategy: "xsec_momentum" | "ibs_rsi2_daily" | "crypto_proxy_zscore";
	baseCapital: number;
	riskPercent: number;
	stopPct: number;
	sizeMultiplier: number;
	maxSymbolNotional: number;
	sideCount?: number;
}): number {
	const riskScale = Math.max(0.4, Math.min(2.0, input.riskPercent / 1.0));
	const stopPct = Math.max(0.002, input.stopPct);
	if (input.strategy === "xsec_momentum") {
		const sideCount = Math.max(1, Math.min(4, input.sideCount ?? 3));
		const singleSideNotional = input.baseCapital * 0.6 * riskScale;
		const perLegTarget = (singleSideNotional / sideCount) * Math.max(0.6, Math.min(1.5, input.sizeMultiplier));
		// 硬风险兜底：单笔最坏日线硬止损不超过 3.5% 账户净值
		const maxRiskNotional = (input.baseCapital * (input.riskPercent / 100) * 3.5) / stopPct;
		return Math.min(perLegTarget, maxRiskNotional, input.maxSymbolNotional);
	}
	if (input.strategy === "ibs_rsi2_daily") {
		const targetNotional = input.baseCapital * 0.35 * riskScale * Math.max(0.5, Math.min(1.5, input.sizeMultiplier));
		const maxRiskNotional = (input.baseCapital * (input.riskPercent / 100) * 1.8) / stopPct;
		return Math.min(targetNotional, maxRiskNotional, input.maxSymbolNotional);
	}
	// crypto_proxy_zscore: 1H 窄止损降权 0.55x 并封顶 25% 账户名义
	const reducedRiskUsd = input.baseCapital * (input.riskPercent / 100) * 0.55 * Math.max(0.5, Math.min(1.2, input.sizeMultiplier));
	const riskNotional = reducedRiskUsd / stopPct;
	const capNotional = input.baseCapital * 0.25 * riskScale;
	return Math.min(riskNotional, capNotional, input.maxSymbolNotional);
}

/** 方案 B 三引擎标准 14 股观察池 */
export const US_EQUITY_THREE_ENGINE_WATCHLIST = [
	"SPYUSDT",
	"QQQUSDT",
	"NVDAUSDT",
	"TSLAUSDT",
	"MSFTUSDT",
	"AAPLUSDT",
	"GOOGLUSDT",
	"METAUSDT",
	"AMZNUSDT",
	"AMDUSDT",
	"PLTRUSDT",
	"MSTRUSDT",
	"COINUSDT",
	"HOODUSDT",
] as const;

export interface RthDailyBar {
	dayKey: string; // YYYY-MM-DD (America/New_York)
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number;
	lastTs: number;
	barsCount: number;
}

export interface ExternalDailySmaPoint {
	close: number;
	sma200: number;
}

export type ExternalUsEquitySma200Map = Record<string, Record<string, ExternalDailySmaPoint>>;

interface ExternalSmaCacheFile {
	updatedAt: number;
	symbols: Record<string, { fetchedAt: number; days: Record<string, ExternalDailySmaPoint> }>;
}

const SMA200_CACHE_PATH = path.resolve(process.cwd(), ".voltagent", "us-equity-sma200-cache.json");
const SMA200_TTL_MS = 12 * 3_600_000;
let memorySmaCache: ExternalSmaCacheFile | null = null;

function readSmaCacheFile(): ExternalSmaCacheFile {
	if (memorySmaCache) return memorySmaCache;
	try {
		if (fs.existsSync(SMA200_CACHE_PATH)) {
			const parsed = JSON.parse(fs.readFileSync(SMA200_CACHE_PATH, "utf8")) as ExternalSmaCacheFile;
			if (parsed && typeof parsed === "object" && parsed.symbols) {
				memorySmaCache = parsed;
				return parsed;
			}
		}
	} catch {}
	memorySmaCache = { updatedAt: 0, symbols: {} };
	return memorySmaCache;
}

function writeSmaCacheFile(cache: ExternalSmaCacheFile): void {
	memorySmaCache = cache;
	try {
		const dir = path.dirname(SMA200_CACHE_PATH);
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(SMA200_CACHE_PATH, JSON.stringify(cache));
	} catch {}
}

async function fetchStooqDailyCloses(
	base: string,
	fetchFn: typeof globalThis.fetch,
): Promise<Array<{ day: string; close: number }>> {
	const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(base.toLowerCase())}.us&i=d`;
	const resp = await fetchFn(url, {
		headers: { "User-Agent": "Mozilla/5.0" },
		signal: AbortSignal.timeout(8000),
	});
	if (!resp.ok) return [];
	const text = await resp.text();
	const lines = text.trim().split(/\r?\n/);
	if (lines.length < 201) return [];
	const rows: Array<{ day: string; close: number }> = [];
	for (let i = 1; i < lines.length; i++) {
		const cols = lines[i].split(",");
		if (cols.length < 5) continue;
		const day = cols[0].trim();
		const close = Number(cols[4]);
		if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(close) && close > 0) {
			rows.push({ day, close });
		}
	}
	return rows.slice(-520);
}

/**
 * 从 Yahoo Finance 拉取标的美股 2 年日线并计算逐日真实 SMA200（用于解决新上市美股永续缺乏 200 日线的问题）；
 * 若 Yahoo 限流/异常则自动回退 Stooq 日线 CSV。12 小时磁盘+内存缓存，网络异常时优雅回退旧缓存，绝不阻塞主循环。
 */
export async function loadExternalUsEquitySma200Map(
	symbols: string[],
	options: {
		nowMs?: number;
		disableNetwork?: boolean;
		forceRefresh?: boolean;
		skipDiskCache?: boolean;
		fetchImpl?: typeof globalThis.fetch;
	} = {},
): Promise<ExternalUsEquitySma200Map> {
	const nowMs = options.nowMs ?? Date.now();
	const cache = options.skipDiskCache ? { updatedAt: 0, symbols: {} } : readSmaCacheFile();
	const bases = Array.from(
		new Set(
			symbols
				.map((s) => normalizeTokenizedStockContract(s).baseSymbol)
				.filter((b) => b && US_EQUITY_IBS_CORE_BASES.has(b)),
		),
	);
	const out: ExternalUsEquitySma200Map = {};
	const toFetch: string[] = [];

	for (const base of bases) {
		const entry = cache.symbols[base];
		if (entry && entry.days && Object.keys(entry.days).length > 0) {
			out[base] = entry.days;
		}
		if (
			!options.disableNetwork &&
			(options.forceRefresh || !entry || nowMs - entry.fetchedAt > SMA200_TTL_MS)
		) {
			toFetch.push(base);
		}
	}

	if (toFetch.length > 0) {
		const fetchFn = options.fetchImpl ?? globalThis.fetch;
		let dirty = false;
		await Promise.allSettled(
			toFetch.map(async (base) => {
				try {
					let rows: Array<{ day: string; close: number }> = [];
					try {
						const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(base)}?range=2y&interval=1d`;
						const resp = await fetchFn(url, {
							headers: { "User-Agent": "Mozilla/5.0" },
							signal: AbortSignal.timeout(8000),
						});
						if (resp.ok) {
							const json = (await resp.json()) as any;
							const result = json?.chart?.result?.[0];
							const tsList: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
							const closesRaw: unknown[] = result?.indicators?.quote?.[0]?.close || [];
							const adjRaw: unknown[] = result?.indicators?.adjclose?.[0]?.adjclose || [];
							for (let i = 0; i < tsList.length; i++) {
								const rawC = Number(closesRaw[i]);
								const adjC = Number(adjRaw[i]);
								const c = Number.isFinite(adjC) && adjC > 0 ? adjC : rawC;
								if (Number.isFinite(c) && c > 0) {
									rows.push({
										day: getUsEquityEasternDayKey(new Date(tsList[i] * 1000)),
										close: c,
									});
								}
							}
						}
					} catch {}
					if (rows.length < 200) {
						rows = await fetchStooqDailyCloses(base, fetchFn).catch(() => []);
					}
					if (rows.length < 200) return;
					const days: Record<string, ExternalDailySmaPoint> = {};
					let rollingSum = 0;
					for (let i = 0; i < rows.length; i++) {
						rollingSum += rows[i].close;
						if (i >= 200) rollingSum -= rows[i - 200].close;
						if (i >= 199) {
							days[rows[i].day] = {
								close: Number(rows[i].close.toFixed(4)),
								sma200: Number((rollingSum / 200).toFixed(4)),
							};
						}
					}
					cache.symbols[base] = { fetchedAt: nowMs, days };
					out[base] = days;
					dirty = true;
				} catch {}
			}),
		);
		if (dirty && !options.skipDiskCache) {
			cache.updatedAt = nowMs;
			writeSmaCacheFile(cache);
		}
	}

	return out;
}

export function lookupExternalSma200(
	map: ExternalUsEquitySma200Map | undefined,
	baseSymbol: string,
	dayKey: string,
	excludeCurrentDay = false,
): ExternalDailySmaPoint | null {
	if (!map) return null;
	const byDay = map[baseSymbol];
	if (!byDay) return null;
	// 盘中评估（15:15–15:59 ET 尚未产生 16:00 ET 官方收盘）及历史回测必须严格排除当日收盘，防止前视偏差
	if (!excludeCurrentDay && byDay[dayKey]) return byDay[dayKey];
	// 向前最多回溯 5 个自然日（覆盖美东盘中当天尚未收盘或刚过节假日）
	const baseMs = Date.parse(`${dayKey}T12:00:00Z`);
	if (!Number.isFinite(baseMs)) return null;
	for (let offset = 1; offset <= 5; offset++) {
		const prevKey = new Date(baseMs - offset * 86_400_000).toISOString().slice(0, 10);
		if (byDay[prevKey]) return byDay[prevKey];
	}
	return null;
}

/**
 * 将 15m 或 1h 美股永续 K 线按美东常规盘（09:30–16:00 ET，周一~周五）合成为干净 RTH 日线，
 * 彻底消除盘后与周末无量空转 K 线对日线指标的扭曲。
 */
export function buildRthDailyBarsFromCandles(
	candles: NormalizedEquityCandle[],
	minBarsPerDay = 3,
): RthDailyBar[] {
	const byDay = new Map<string, RthDailyBar>();
	for (const c of candles) {
		if (!(c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0)) continue;
		const sess = classifyTokenizedStockSession(new Date(c.t));
		if (sess.dayOfWeek < 1 || sess.dayOfWeek > 5) continue;
		// 1h 棒在 09:00 ET 开盘的棒包含 09:30-10:00 交易；常规盘 15m 棒在 09:30..15:45 ET
		if (sess.minutesOfDay < 9 * 60 || sess.minutesOfDay >= 16 * 60) continue;
		const dayKey = getUsEquityEasternDayKey(new Date(c.t));
		const cur = byDay.get(dayKey);
		if (!cur) {
			byDay.set(dayKey, {
				dayKey,
				open: c.o,
				high: c.h,
				low: c.l,
				close: c.c,
				volume: c.v,
				lastTs: c.t,
				barsCount: 1,
			});
		} else {
			cur.high = Math.max(cur.high, c.h);
			cur.low = Math.min(cur.low, c.l);
			cur.close = c.c;
			cur.volume += c.v;
			cur.lastTs = Math.max(cur.lastTs, c.t);
			cur.barsCount += 1;
		}
	}
	return Array.from(byDay.values())
		.filter((d) => d.barsCount >= minBarsPerDay)
		.sort((a, b) => a.dayKey.localeCompare(b.dayKey));
}

export function computeWilderRsiSeries(closes: number[], period = 2): Array<number | null> {
	return computeSharedWilderRsiSeries(closes, period);
}

export function computeDailyAtr14(bars: RthDailyBar[]): number | null {
	return computeWilderAtr(bars.map((b) => ({ h: b.high, l: b.low, c: b.close })), 14);
}

export function isUsEquityClosingWindow(session: TokenizedStockSessionInfo): boolean {
	if (session.dayOfWeek < 1 || session.dayOfWeek > 5) return false;
	// 美东常规盘最后 45 分钟 (15:15–16:00 ET) 适合尾盘 GTX 挂单执行
	return session.minutesOfDay >= 15 * 60 + 15 && session.minutesOfDay < 16 * 60;
}

// =========================================================================
// 引擎 1：蓝筹恐慌均值回归（IBS + RSI(2) + 外部真实 SMA200 过滤）
// =========================================================================
export interface IbsRsi2EvaluationResult {
	signal: UsEquityQuantSignal | null;
	reason: string;
	metrics?: {
		dayKey: string;
		ibs: number;
		rsi2: number;
		dailyAtr: number;
		sma200: number | null;
	};
}

export function evaluateIbsRsi2DailySignal(input: {
	symbol: string;
	rthDailyBars: RthDailyBar[];
	session: TokenizedStockSessionInfo;
	tickSize?: number;
	externalSma200Map?: ExternalUsEquitySma200Map;
	ibsMax?: number;
	rsiMax?: number;
	stopAtrMult?: number;
	bypassClosingWindow?: boolean;
	excludeCurrentDaySma200?: boolean;
}): IbsRsi2EvaluationResult {
	const ref = normalizeTokenizedStockContract(input.symbol);
	const base = ref.baseSymbol;
	const sector = getUsEquitySector(ref.symbol);
	if (!US_EQUITY_IBS_CORE_BASES.has(base)) {
		return { signal: null, reason: `${base} 不在 IBS 核心蓝筹 8 股池内，跳过` };
	}
	if (!input.bypassClosingWindow && !isUsEquityClosingWindow(input.session)) {
		return { signal: null, reason: "非美东尾盘入场窗（仅 15:15–16:00 ET 评估 IBS 均值回归）" };
	}
	const bars = input.rthDailyBars;
	if (bars.length < 16) {
		return { signal: null, reason: `RTH 合成日线不足 16 根 (${bars.length})` };
	}
	const last = bars[bars.length - 1];
	const closes = bars.map((b) => b.close);
	const rsiSeries = computeWilderRsiSeries(closes, 2);
	const rsi2 = rsiSeries[rsiSeries.length - 1];
	const dailyAtr = computeDailyAtr14(bars);
	if (rsi2 === null || dailyAtr === null || dailyAtr <= 0) {
		return { signal: null, reason: "IBS/RSI(2)/日ATR14 样本不足" };
	}

	const range = last.high - last.low;
	const ibs = range > 1e-9 ? (last.close - last.low) / range : 0.5;
	const ibsMax = input.ibsMax ?? 0.20;
	const rsiMax = input.rsiMax ?? 15;

	// 大势护栏：优先使用外部真实 200 日线；盘中 16:00 ET 前或回测模式严格取 T-1 交易日防前视偏差；离线缺失时要求至少 50 日 EMA 为正
	const excludeCurrentDay = input.excludeCurrentDaySma200 ?? (input.session.minutesOfDay < 16 * 60);
	const extPoint = lookupExternalSma200(input.externalSma200Map, base, last.dayKey, excludeCurrentDay);
	let trendOk = false;
	let trendLabel = "";
	if (extPoint && extPoint.sma200 > 0) {
		trendOk = last.close > extPoint.sma200 || extPoint.close > extPoint.sma200;
		trendLabel = `SMA200=${extPoint.sma200.toFixed(2)}`;
	} else {
		const ema50 = computeEmaLatest(closes, 50);
		if (ema50 !== null) {
			trendOk = last.close > ema50;
			trendLabel = `EMA50=${ema50.toFixed(2)}`;
		} else {
			return { signal: null, reason: `缺少外部 SMA200 且本地日线不足 50 根，拒绝接飞刀` };
		}
	}

	if (!trendOk) {
		return {
			signal: null,
			reason: `低于大势均线 (${trendLabel})，禁止恐慌抄底`,
			metrics: { dayKey: last.dayKey, ibs, rsi2, dailyAtr, sma200: extPoint?.sma200 ?? null },
		};
	}
	if (ibs > ibsMax || rsi2 > rsiMax) {
		return {
			signal: null,
			reason: `未达恐慌超卖门槛 (IBS=${ibs.toFixed(2)}>${ibsMax} 或 RSI2=${rsi2.toFixed(1)}>${rsiMax})`,
			metrics: { dayKey: last.dayKey, ibs, rsi2, dailyAtr, sma200: extPoint?.sma200 ?? null },
		};
	}

	const tick = input.tickSize && input.tickSize > 0 ? input.tickSize : 0.01;
	const stopMult = Math.max(1.5, Math.min(4.0, input.stopAtrMult ?? 2.5));
	const entry = last.close;
	const stopDist = Math.max(dailyAtr * stopMult, entry * 0.015);
	const stopLoss = alignOrderPrice(entry - stopDist, tick, "down");
	const takeProfit = alignOrderPrice(entry + stopDist * 1.1, tick, "up");
	const suggestedLimitPrice = alignOrderPrice(entry * (1 - 0.0003), tick, "down");
	const score = Math.min(95, Math.round(76 + (1 - ibs) * 10 + (15 - Math.min(15, rsi2)) * 0.6));

	const edgeBps = entry > 0 ? Math.round((Math.abs(takeProfit - entry) / entry) * 10_000) : 0;

	return {
		signal: {
			symbol: ref.symbol,
			strategy: "ibs_rsi2_daily",
			side: "long",
			entry: Number(entry.toFixed(4)),
			stopLoss,
			takeProfit,
			rewardRisk: 1.1,
			edgeBps,
			score,
			regime: "pullback",
			reason: `蓝筹恐慌均值回归：IBS=${ibs.toFixed(2)}<=0.20 且 RSI(2)=${rsi2.toFixed(1)}<=15，站稳${trendLabel}，尾盘 GTX 接多（破前高或5日退出）`,
			sector,
			suggestedLimitPrice,
			limitStopLoss: stopLoss,
			limitTakeProfit: takeProfit,
			preferMarketExecution: false,
			intradayOnly: false,
		},
		reason: "IBS+RSI(2) 恐慌均值回归触发",
		metrics: { dayKey: last.dayKey, ibs, rsi2, dailyAtr, sma200: extPoint?.sma200 ?? null },
	};
}

export function evaluateIbsRsi2Exit(input: {
	rthDailyBars: RthDailyBar[];
	entryDayKey: string;
	holdingHours: number;
	maxHoldTradingDays?: number;
}): { shouldExit: boolean; reason?: "ibs_prev_high" | "ibs_max_hold"; detail?: string } {
	const bars = input.rthDailyBars;
	if (bars.length < 2) return { shouldExit: false };
	const last = bars[bars.length - 1];
	const prev = bars[bars.length - 2];
	if (last.dayKey <= input.entryDayKey) return { shouldExit: false };

	const tradingDaysHeld = bars.filter((b) => b.dayKey > input.entryDayKey).length;
	if (last.close > prev.high) {
		return {
			shouldExit: true,
			reason: "ibs_prev_high",
			detail: `IBS 收盘(${last.close.toFixed(2)})站上前一日高点(${prev.high.toFixed(2)})，均值回归止盈`,
		};
	}
	const maxDays = input.maxHoldTradingDays ?? 5;
	if (tradingDaysHeld >= maxDays || input.holdingHours >= maxDays * 24 + 48) {
		return {
			shouldExit: true,
			reason: "ibs_max_hold",
			detail: `IBS 已持有 ${tradingDaysHeld} 个交易日达到上限(${maxDays}日)，按时退出`,
		};
	}
	return { shouldExit: false };
}

// =========================================================================
// 引擎 2：横截面波动率调整动量 L3/S3（市场中性多强空弱 + 逆波动率定仓）
// =========================================================================
export interface CrossSectionalTarget {
	symbol: string;
	baseSymbol: string;
	side: "long" | "short";
	rank: number;
	score: number;
	returnPct: number;
	dailyVol: number;
	invVolWeight: number; // 同侧归一化权重，和为 1.0
	price: number;
	dailyAtr: number;
	stopLoss: number;
	takeProfit: number;
	suggestedLimitPrice: number;
}

export interface CrossSectionalMomentumPlan {
	dayKey: string;
	eligibleCount: number;
	longTargets: CrossSectionalTarget[];
	shortTargets: CrossSectionalTarget[];
	rankings: Array<{ symbol: string; baseSymbol: string; score: number; returnPct: number; dailyVol: number }>;
}

export function computeCrossSectionalMomentumPlan(input: {
	rthDailyBySymbol: Record<string, RthDailyBar[]>;
	tickBySymbol?: Record<string, number>;
	lookbackDays?: number;
	topK?: number;
	stopAtrMult?: number;
}): CrossSectionalMomentumPlan | null {
	const lookback = Math.max(10, Math.min(30, input.lookbackDays ?? 20));
	const topK = Math.max(1, Math.min(4, input.topK ?? 3));
	const stopMult = Math.max(2.0, Math.min(5.0, input.stopAtrMult ?? 3.5));

	const scored: Array<{
		symbol: string;
		baseSymbol: string;
		dayKey: string;
		score: number;
		returnPct: number;
		dailyVol: number;
		price: number;
		dailyAtr: number;
	}> = [];

	for (const [rawSym, bars] of Object.entries(input.rthDailyBySymbol)) {
		if (!Array.isArray(bars) || bars.length < lookback + 2) continue;
		const last = bars[bars.length - 1];
		const baseBar = bars[bars.length - 1 - lookback];
		if (!(baseBar.close > 0 && last.close > 0)) continue;
		const ret = (last.close - baseBar.close) / baseBar.close;
		const rets: number[] = [];
		for (let i = bars.length - lookback; i < bars.length; i++) {
			if (bars[i - 1].close > 0) {
				rets.push((bars[i].close - bars[i - 1].close) / bars[i - 1].close);
			}
		}
		if (rets.length < 10) continue;
		const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
		const variance = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length;
		const dailyVol = Math.max(0.005, Math.sqrt(variance));
		const dailyAtr = computeDailyAtr14(bars) ?? last.close * dailyVol * 1.4;
		const ref = normalizeTokenizedStockContract(rawSym);
		scored.push({
			symbol: ref.symbol,
			baseSymbol: ref.baseSymbol,
			dayKey: last.dayKey,
			score: ret / dailyVol,
			returnPct: ret * 100,
			dailyVol,
			price: last.close,
			dailyAtr,
		});
	}

	if (scored.length < topK * 2 + 2) return null;
	scored.sort((a, b) => b.score - a.score);
	const dayKey = scored[0].dayKey;

	const buildSide = (items: typeof scored, side: "long" | "short"): CrossSectionalTarget[] => {
		const invVols = items.map((x) => 1 / x.dailyVol);
		const sumInv = invVols.reduce((s, v) => s + v, 0) || 1;
		return items.map((x, idx) => {
			const tick = input.tickBySymbol?.[x.symbol] ?? 0.01;
			const stopDist = Math.max(x.dailyAtr * stopMult, x.price * 0.025);
			const sl = alignOrderPrice(side === "long" ? x.price - stopDist : x.price + stopDist, tick, side === "long" ? "down" : "up");
			const tp = alignOrderPrice(side === "long" ? x.price + stopDist * 2.0 : x.price - stopDist * 2.0, tick, side === "long" ? "up" : "down");
			const limitP = alignOrderPrice(side === "long" ? x.price * (1 - 0.0003) : x.price * (1 + 0.0003), tick, side === "long" ? "down" : "up");
			return {
				symbol: x.symbol,
				baseSymbol: x.baseSymbol,
				side,
				rank: idx + 1,
				score: Number(x.score.toFixed(3)),
				returnPct: Number(x.returnPct.toFixed(2)),
				dailyVol: Number(x.dailyVol.toFixed(5)),
				invVolWeight: Number((invVols[idx] / sumInv).toFixed(4)),
				price: Number(x.price.toFixed(4)),
				dailyAtr: Number(x.dailyAtr.toFixed(4)),
				stopLoss: sl,
				takeProfit: tp,
				suggestedLimitPrice: limitP,
			};
		});
	};

	const longTargets = buildSide(scored.slice(0, topK), "long");
	const shortTargets = buildSide(scored.slice(-topK).reverse(), "short");

	return {
		dayKey,
		eligibleCount: scored.length,
		longTargets,
		shortTargets,
		rankings: scored.map((x) => ({
			symbol: x.symbol,
			baseSymbol: x.baseSymbol,
			score: Number(x.score.toFixed(3)),
			returnPct: Number(x.returnPct.toFixed(2)),
			dailyVol: Number(x.dailyVol.toFixed(5)),
		})),
	};
}

export function buildCrossSectionalQuantSignal(target: CrossSectionalTarget, lookbackDays = 20): UsEquityQuantSignal {
	const sector = getUsEquitySector(target.symbol);
	const edgeBps = target.price > 0 ? Math.round((Math.abs(target.takeProfit - target.price) / target.price) * 10_000) : 0;
	return {
		symbol: target.symbol,
		strategy: "xsec_momentum",
		side: target.side,
		entry: target.price,
		stopLoss: target.stopLoss,
		takeProfit: target.takeProfit,
		rewardRisk: 2.0,
		edgeBps,
		score: Math.min(96, Math.round(78 + Math.min(18, Math.abs(target.score) * 2.2))),
		regime: "trend",
		reason: `横截面动量 ${target.side === "long" ? "Top" : "Bottom"}#${target.rank}（${lookbackDays}D 风险调整分 ${target.score >= 0 ? "+" : ""}${target.score}，涨幅 ${target.returnPct >= 0 ? "+" : ""}${target.returnPct}%，逆波权重 ${(target.invVolWeight * 100).toFixed(0)}%）`,
		sector,
		suggestedLimitPrice: target.suggestedLimitPrice,
		limitStopLoss: target.stopLoss,
		limitTakeProfit: target.takeProfit,
		preferMarketExecution: false,
		intradayOnly: false,
	};
}

// =========================================================================
// 引擎 3：加密-美股跨市场残差 Z-Score 回归（BTC 锚定 → COIN / MSTR 168h 因果 OLS）
// =========================================================================
export interface CryptoProxyZScoreStats {
	zScore: number;
	beta: number;
	residualStd: number;
	alignedHours: number;
	stockPrice: number;
	btcPrice: number;
}

export function computeCausalBtcResidualZScore(
	stockCandles1h: NormalizedEquityCandle[],
	btcCandles1h: NormalizedEquityCandle[],
	winHours = 168,
): CryptoProxyZScoreStats | null {
	const btcMap = new Map<number, number>();
	for (const b of btcCandles1h) {
		if (b.c > 0) {
			const hourKey = Math.floor(b.t / 3_600_000) * 3_600_000;
			btcMap.set(hourKey, b.c);
		}
	}
	const aligned: Array<{ t: number; s: number; b: number }> = [];
	for (const s of stockCandles1h) {
		if (!(s.c > 0)) continue;
		const hourKey = Math.floor(s.t / 3_600_000) * 3_600_000;
		const bc = btcMap.get(hourKey);
		if (bc && bc > 0) aligned.push({ t: hourKey, s: s.c, b: bc });
	}
	if (aligned.length < winHours + 1) return null;

	const slice = aligned.slice(-(winHours + 1));
	const xs = slice.map((p) => Math.log(p.b));
	const ys = slice.map((p) => Math.log(p.s));

	// 严格因果：仅用前 winHours 根（不含当前最后一根）拟合 OLS 与残差分布
	let mx = 0;
	let my = 0;
	for (let i = 0; i < winHours; i++) {
		mx += xs[i];
		my += ys[i];
	}
	mx /= winHours;
	my /= winHours;

	let cov = 0;
	let vx = 0;
	for (let i = 0; i < winHours; i++) {
		const dx = xs[i] - mx;
		cov += dx * (ys[i] - my);
		vx += dx * dx;
	}
	if (vx < 1e-12) return null;
	const beta = cov / vx;
	const alpha = my - beta * mx;

	const residuals: number[] = [];
	let mr = 0;
	for (let i = 0; i < winHours; i++) {
		const r = ys[i] - (alpha + beta * xs[i]);
		residuals.push(r);
		mr += r;
	}
	mr /= winHours;
	const sd = Math.sqrt(residuals.reduce((acc, r) => acc + (r - mr) ** 2, 0) / winHours);
	if (!Number.isFinite(sd) || sd < 1e-9) return null;

	const curRes = ys[winHours] - (alpha + beta * xs[winHours]);
	const zScore = (curRes - mr) / sd;
	const last = slice[winHours];
	return {
		zScore: Number(zScore.toFixed(3)),
		beta: Number(beta.toFixed(3)),
		residualStd: Number(sd.toFixed(5)),
		alignedHours: aligned.length,
		stockPrice: last.s,
		btcPrice: last.b,
	};
}

function computeHourlyAtr14(bars: NormalizedEquityCandle[]): number | null {
	if (bars.length < 15) return null;
	const trs: number[] = [];
	for (let i = 1; i < bars.length; i++) {
		const pc = bars[i - 1].c;
		trs.push(Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc)));
	}
	const tail = trs.slice(-14);
	const avg = tail.reduce((s, v) => s + v, 0) / tail.length;
	return Number.isFinite(avg) && avg > 0 ? avg : null;
}

export function evaluateCryptoProxyZScoreSignal(input: {
	symbol: string;
	stockCandles1h: NormalizedEquityCandle[];
	btcCandles1h: NormalizedEquityCandle[];
	tickSize?: number;
	winHours?: number;
	entryZ?: number;
	stopZ?: number;
	minBeta?: number;
	maxBeta?: number;
}): { signal: UsEquityQuantSignal | null; stats: CryptoProxyZScoreStats | null; reason: string } {
	const ref = normalizeTokenizedStockContract(input.symbol);
	const base = ref.baseSymbol;
	const sector = getUsEquitySector(ref.symbol);
	if (!US_EQUITY_CRYPTO_PROXY_BASES.has(base)) {
		return { signal: null, stats: null, reason: `${base} 不在 BTC 代理回归白名单（仅 COIN）` };
	}
	const winHours = input.winHours ?? 168;
	const entryZ = input.entryZ ?? 2.4;
	const stopZ = input.stopZ ?? 4.0;
	const minBeta = input.minBeta ?? 0.5;
	const maxBeta = input.maxBeta ?? 3.5;

	const stats = computeCausalBtcResidualZScore(input.stockCandles1h, input.btcCandles1h, winHours);
	if (!stats) {
		return { signal: null, stats: null, reason: `对齐 BTC 1H K 线不足 ${winHours + 1} 根` };
	}
	if (stats.beta < minBeta || stats.beta > maxBeta) {
		return { signal: null, stats, reason: `对 BTC 滚动 Beta=${stats.beta} 超出有效区间 [${minBeta}, ${maxBeta}]` };
	}
	const absZ = Math.abs(stats.zScore);
	if (absZ < entryZ) {
		return { signal: null, stats, reason: `相对 BTC 残差 |Z|=${absZ.toFixed(2)} < ${entryZ}（未显著偏离）` };
	}
	if (absZ >= stopZ - 0.4) {
		return { signal: null, stats, reason: `相对 BTC 残差 |Z|=${absZ.toFixed(2)} 过度极端（防财报/发债结构脱钩拦截）` };
	}

	const side: "long" | "short" = stats.zScore > 0 ? "short" : "long";
	const tick = input.tickSize && input.tickSize > 0 ? input.tickSize : 0.01;
	const atr1h = computeHourlyAtr14(input.stockCandles1h) ?? stats.stockPrice * 0.012;
	const stopDist = Math.max(atr1h * 2.8, stats.stockPrice * 0.022);
	const stopLoss = alignOrderPrice(side === "long" ? stats.stockPrice - stopDist : stats.stockPrice + stopDist, tick, side === "long" ? "down" : "up");
	const takeProfit = alignOrderPrice(side === "long" ? stats.stockPrice + stopDist * 1.1 : stats.stockPrice - stopDist * 1.1, tick, side === "long" ? "up" : "down");
	const suggestedLimitPrice = alignOrderPrice(
		side === "long" ? stats.stockPrice * (1 - 0.0004) : stats.stockPrice * (1 + 0.0004),
		tick,
		side === "long" ? "down" : "up",
	);
	const score = Math.min(94, Math.round(74 + (absZ - entryZ) * 14));

	const edgeBps = stats.stockPrice > 0 ? Math.round((Math.abs(takeProfit - stats.stockPrice) / stats.stockPrice) * 10_000) : 0;

	return {
		signal: {
			symbol: ref.symbol,
			strategy: "crypto_proxy_zscore",
			side,
			entry: Number(stats.stockPrice.toFixed(4)),
			stopLoss,
			takeProfit,
			rewardRisk: 1.1,
			edgeBps,
			score,
			regime: "mean_reversion",
			reason: `跨市场 BTC 锚定残差回归：${base} 对 BTC(${winHours}h β=${stats.beta}) Z=${stats.zScore >= 0 ? "+" : ""}${stats.zScore}，${side === "short" ? "相对高估做空" : "相对低估做多"}（回归|Z|<=0.3止盈）`,
			sector,
			suggestedLimitPrice,
			limitStopLoss: stopLoss,
			limitTakeProfit: takeProfit,
			preferMarketExecution: false,
			intradayOnly: false,
		},
		stats,
		reason: "BTC 跨市场残差 Z-Score 触发",
	};
}

export function evaluateCryptoProxyZScoreExit(input: {
	side: "long" | "short";
	stats: CryptoProxyZScoreStats | null;
	holdingHours: number;
	exitZ?: number;
	stopZ?: number;
	maxHoldHours?: number;
}): { shouldExit: boolean; reason?: "zscore_reverted" | "zscore_stop" | "zscore_timeout"; detail?: string } {
	const exitZ = input.exitZ ?? 0.3;
	const stopZ = input.stopZ ?? 4.0;
	const maxHold = input.maxHoldHours ?? 96;

	if (input.holdingHours >= maxHold) {
		return {
			shouldExit: true,
			reason: "zscore_timeout",
			detail: `跨市场残差持仓满 ${input.holdingHours.toFixed(1)}h (>=${maxHold}h)，按时退出`,
		};
	}
	if (!input.stats) return { shouldExit: false };
	const z = input.stats.zScore;
	if ((input.side === "short" && z <= exitZ) || (input.side === "long" && z >= -exitZ)) {
		return {
			shouldExit: true,
			reason: "zscore_reverted",
			detail: `相对 BTC 残差回归至 Z=${z.toFixed(2)}（目标 |Z|<=${exitZ}），均值回归止盈`,
		};
	}
	if ((input.side === "short" && z >= stopZ) || (input.side === "long" && z <= -stopZ)) {
		return {
			shouldExit: true,
			reason: "zscore_stop",
			detail: `相对 BTC 残差扩大至 Z=${z.toFixed(2)}（阈值 ${stopZ}），结构脱钩止损`,
		};
	}
	return { shouldExit: false };
}
