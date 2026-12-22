import { rememberLevels } from "../utils/gradeShadow";
import { scannerUsesMainnet } from "../../services/scannerMarketSource";
import { createScannerMarketClient } from "../../services/scannerMarketClient";
import { isExchangeEndpointCoolingDown } from "../../services/exchangeRateLimiter";
import { getQuantoMultiplier, toContract } from "../../utils/contractUtils";
import { observeScannerBookRead } from "../research/scannerReplayCapture";

export interface OrderBookLevel {
	price: number;
	size: number;
}

export interface OrderBookStats {
	observedAt?: number;
	contract: string;
	depth: number;
	bidTop: number;
	askTop: number;
	mid: number;
	spreadPct: number;
	bidSize: number;
	askSize: number;
	bidNotional: number;
	askNotional: number;
	depthNotional: number;
	depthNotional5Bps: number;
	depthNotional10Bps: number;
	bidDepthNotional10Bps: number;
	askDepthNotional10Bps: number;
	quantoMultiplier: number;
	imbalance: number;
}

interface RawOrderBookLevel {
	p: number | string;
	s: number | string;
}

const obCache: Map<
	string,
	{ ts: number; jitterFactor: number; bids: OrderBookLevel[]; asks: OrderBookLevel[]; inflight?: Promise<{ bids: OrderBookLevel[]; asks: OrderBookLevel[] }> }
> = new Map();

export async function getOrderBookStats(
	symbol: string,
	depth: number,
	cacheTtlMs: number,
	observedMultiplier?: number,
): Promise<OrderBookStats> {
	return observeScannerBookRead({ symbol, depth, cacheTtlMs, observedMultiplier },
		() => loadOrderBookStats(symbol, depth, cacheTtlMs, observedMultiplier));
}

async function loadOrderBookStats(symbol: string, depth: number, cacheTtlMs: number, observedMultiplier?: number): Promise<OrderBookStats> {
	if (observedMultiplier !== undefined && (!Number.isFinite(observedMultiplier) || observedMultiplier < 0)) throw new Error("订单簿合约乘数无效");
	const client = createScannerMarketClient();
	const contract = toContract(symbol);
	const now = Date.now();
	const cacheKey = `${symbol}|${depth}`;
	let bids: OrderBookLevel[] = [];
	let asks: OrderBookLevel[] = [];

	const cached = obCache.get(cacheKey);
	// Early-refresh jitter in [0.8, 1.0] * cacheTtlMs prevents 30-symbol thundering-herd
	// refreshes without ever serving data older than cacheTtlMs.
	const effectiveTtlMs = cacheTtlMs > 0 ? cacheTtlMs * (cached?.jitterFactor ?? 1) : 0;
	if (cached && now - cached.ts < effectiveTtlMs) {
		bids = cached.bids.slice(0, depth);
		asks = cached.asks.slice(0, depth);
	} else if (cached?.inflight) {
		const fresh = await cached.inflight;
		bids = fresh.bids.slice(0, depth);
		asks = fresh.asks.slice(0, depth);
	} else {
		if (isExchangeEndpointCoolingDown("orderbook")) {
			throw new Error("订单簿接口限流冷却中，跳过昂贵盘口过滤器");
		}
		const inflight = (async () => {
			const ob = await client.getOrderBook(contract, depth);
			const nextBids = (ob.bids || [])
				.slice(0, depth)
				.map((b: RawOrderBookLevel) => ({ price: +b.p, size: +b.s }))
				.filter(
					(b: OrderBookLevel) =>
						Number.isFinite(b.price) && Number.isFinite(b.size),
				);
			const nextAsks = (ob.asks || [])
				.slice(0, depth)
				.map((a: RawOrderBookLevel) => ({ price: +a.p, size: +a.s }))
				.filter(
					(a: OrderBookLevel) =>
						Number.isFinite(a.price) && Number.isFinite(a.size),
				);
			obCache.set(cacheKey, { ts: Date.now(), jitterFactor: 0.8 + Math.random() * 0.2, bids: nextBids, asks: nextAsks });
			return { bids: nextBids, asks: nextAsks };
		})();
		obCache.set(cacheKey, { ts: cached?.ts ?? 0, jitterFactor: cached?.jitterFactor ?? 1, bids: cached?.bids || [], asks: cached?.asks || [], inflight });
		try {
			const fresh = await inflight;
			bids = fresh.bids.slice(0, depth);
			asks = fresh.asks.slice(0, depth);
		} finally {
			const entry = obCache.get(cacheKey);
			if (entry?.inflight === inflight) {
				entry.inflight = undefined;
				obCache.set(cacheKey, entry);
			}
		}
	}

	if (!bids.length || !asks.length) {
		throw new Error("订单簿数据缺失");
	}
	const observedAt = obCache.get(cacheKey)?.ts;

	const bidTop = bids[0].price;
	const askTop = asks[0].price;
	const mid = (bidTop + askTop) / 2;
	const spreadPct = mid > 0 ? ((askTop - bidTop) / mid) * 100 : 0;
	const bidSize = bids.reduce(
		(s, b) => s + (Number.isFinite(b.size) ? b.size : 0),
		0,
	);
	const askSize = asks.reduce(
		(s, a) => s + (Number.isFinite(a.size) ? a.size : 0),
		0,
	);

	// Explicit zero means unknown notional depth: retain executable quotes for exits.
	let quantoMultiplier = observedMultiplier ?? 1;
	let verified = true;
	if (observedMultiplier === undefined) {
		try {
			quantoMultiplier = scannerUsesMainnet() ? 1 : await getQuantoMultiplier(contract);
		} catch { verified = false; }
	}

	const bidNotional = bids.reduce(
		(s, b) => s + b.price * b.size * quantoMultiplier,
		0,
	);
	const askNotional = asks.reduce(
		(s, a) => s + a.price * a.size * quantoMultiplier,
		0,
	);
	const depthNotional = bidNotional + askNotional;
	const depthNotional5Bps =
		calculateDepthWithinBps(bids, mid, quantoMultiplier, 5) +
		calculateDepthWithinBps(asks, mid, quantoMultiplier, 5);
	const bidDepthNotional10Bps = calculateDepthWithinBps(bids, mid, quantoMultiplier, 10);
	const askDepthNotional10Bps = calculateDepthWithinBps(asks, mid, quantoMultiplier, 10);
	const depthNotional10Bps = bidDepthNotional10Bps + askDepthNotional10Bps;
	// 中文注释：优先使用名义深度计算盘口偏斜，跨OKX/Binance时比直接比较张数更稳定。
	const total = depthNotional > 0 ? depthNotional : bidSize + askSize;
	const imbalance =
		total > 0 ? (depthNotional > 0 ? bidNotional : bidSize) / total : 0.5;

	const stats = {
		contract,
		observedAt,
		depth,
		bidTop,
		askTop,
		mid,
		spreadPct,
		bidSize,
		askSize,
		bidNotional,
		askNotional,
		depthNotional,
		depthNotional5Bps,
		depthNotional10Bps,
		bidDepthNotional10Bps,
		askDepthNotional10Bps,
		quantoMultiplier,
		imbalance,
	};
	if (verified) rememberLevels(stats,bids,asks,quantoMultiplier);
	return stats;
}

function calculateDepthWithinBps(
	levels: OrderBookLevel[],
	mid: number,
	quantoMultiplier: number,
	bps: number,
): number {
	if (!Number.isFinite(mid) || mid <= 0) return 0;
	const maxDistancePct = bps / 100;
	return levels.reduce((sum, level) => {
		const distancePct = (Math.abs(level.price - mid) / mid) * 100;
		if (distancePct > maxDistancePct) return sum;
		return sum + level.price * level.size * quantoMultiplier;
	}, 0);
}
