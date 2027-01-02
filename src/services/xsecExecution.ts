import { alignOrderPrice } from "../utils/orderUtils";
import type { CrossSectionalTarget } from "./usEquityThreeEngines";

// Ranking depth is independent of configurable entry capacity.
export const XSEC_RANKS_PER_SIDE = 3;

export type XsecLeg = Pick<CrossSectionalTarget, "symbol" | "side">;
export type XsecBounds = { signalRefPrice: number; stopLoss: number; takeProfit: number };
type Quote = { bid: number; ask: number; price: number };

export function insideXsecProtection(side: XsecLeg["side"], quote: Quote, stop: number, take: number) {
	const { bid, ask, price } = quote;
	const [lower, upper] = side === "long" ? [stop, take] : [take, stop];
	return [lower, upper, bid, ask, price].every(n => Number.isFinite(n) && n > 0)
		&& bid < ask && lower < Math.min(bid, price) && Math.max(ask, price) < upper;
}

// Keep the daily ranking and its invalidation bounds. Only move a still-valid setup.
export function priceXsec<T extends Pick<CrossSectionalTarget, "price" | "side" | "stopLoss" | "takeProfit">>(target: T, quote: Quote, tick: number, maxPct: number, maker: boolean) {
	const { side, price, stopLoss, takeProfit } = target;
	if (!insideXsecProtection(side, quote, stopLoss, takeProfit) || !(Number.isFinite(tick) && tick > 0 && Number.isFinite(price) && price > 0)) return null;
	const long = side === "long";
	const book = long ? quote.bid : quote.ask;
	const rawLimit = Number((book * (long ? 0.9997 : 1.0003)).toPrecision(14));
	if (rawLimit < tick) return null;
	const limit = alignOrderPrice(rawLimit, tick, long ? "down" : "up");
	const entry = maker ? limit : quote.price;
	const distance = Math.abs(limit - book) / book;
	if (maker && (!(distance * 100 <= maxPct) || (long ? limit >= quote.ask : limit <= quote.bid))) return null;
	// Remove binary subtraction residue before directional tick rounding.
	const rawStop = Number((entry + (stopLoss - price)).toPrecision(14));
	const rawTake = Number((entry + (takeProfit - price)).toPrecision(14));
	if (Math.min(rawStop, rawTake) < tick) return null;
	const stop = alignOrderPrice(rawStop, tick, long ? "down" : "up");
	const take = alignOrderPrice(rawTake, tick, long ? "up" : "down");
	if (!insideXsecProtection(side, quote, stop, take) ||
		!(long ? stop < entry && entry < take && entry > stopLoss : take < entry && entry < stop && entry < stopLoss)) return null;
	return { ...target, price: entry, suggestedLimitPrice: limit, stopLoss: stop, takeProfit: take };
}

/**
 * Re-price an xsec_momentum Post-Only (GTX) leg after a definite zero-fill cross/rejection (-5022 / expired),
 * stepping `extraTicks` (1..3) further into the passive side of a freshly read quote while preserving
 * the original xsec protection bounds, max distance cap, and strict non-crossing inequality.
 */
export function repriceXsecPassiveRetry<T extends Pick<CrossSectionalTarget, "price" | "side" | "stopLoss" | "takeProfit">>(
	target: T,
	quote: Quote,
	tick: number,
	maxPct: number,
	extraTicks = 1,
) {
	if (!Number.isInteger(extraTicks) || extraTicks < 1 || extraTicks > 3) return null;
	const repriced = priceXsec(target, quote, tick, maxPct, true);
	if (!repriced) return null;
	const long = target.side === "long";
	const rawStepped = Number((repriced.suggestedLimitPrice + (long ? -extraTicks : extraTicks) * tick).toPrecision(14));
	if (!(rawStepped >= tick)) return null;
	const steppedLimit = alignOrderPrice(rawStepped, tick, long ? "down" : "up");
	const book = long ? quote.bid : quote.ask;
	const distance = Math.abs(steppedLimit - book) / book;
	if (!(distance * 100 <= maxPct) || (long ? steppedLimit >= quote.ask : steppedLimit <= quote.bid)) return null;
	const rawStop = Number((steppedLimit + (target.stopLoss - target.price)).toPrecision(14));
	const rawTake = Number((steppedLimit + (target.takeProfit - target.price)).toPrecision(14));
	if (Math.min(rawStop, rawTake) < tick) return null;
	const stop = alignOrderPrice(rawStop, tick, long ? "down" : "up");
	const take = alignOrderPrice(rawTake, tick, long ? "up" : "down");
	if (
		!insideXsecProtection(target.side, quote, stop, take) ||
		!(long ? stop < steppedLimit && steppedLimit < take && steppedLimit > target.stopLoss : take < steppedLimit && steppedLimit < stop && steppedLimit < target.stopLoss)
	) {
		return null;
	}
	return { ...repriced, price: steppedLimit, suggestedLimitPrice: steppedLimit, stopLoss: stop, takeProfit: take };
}

export type XsecFill = XsecLeg & {quantity: number; requested: number};

function fullLeg(p: XsecFill) {
	return Number.isFinite(p.quantity) && p.quantity > 0 && Number.isFinite(p.requested) && p.requested > 0 &&
		Math.abs(p.quantity - p.requested) <= 1e-8;
}

export function balancedXsecSize(limit: number, ranked: number) {
	return Math.max(0, 2 * Math.floor(Math.min(limit, ranked) / 2));
}

export function completeXsec(targets: XsecLeg[], positions: XsecFill[], limit = targets.length) {
	const longs = targets.filter(t => t.side === "long").length;
	if (!longs || longs * 2 !== targets.length || !positions.length ||
		positions.length !== balancedXsecSize(limit, targets.length) || xsecBalance(positions) !== 0 ||
		new Set(targets.map(t => t.symbol)).size !== targets.length ||
		new Set(positions.map(p => p.symbol)).size !== positions.length) return false;
	return positions.every(p => fullLeg(p) && targets.some(t => p.symbol === t.symbol && p.side === t.side));
}

const sign = (p: XsecLeg) => p.side === "long" ? 1 : -1;
export const xsecBalance = (legs: XsecLeg[]) => legs.reduce((sum, p) => sum + sign(p), 0);

// A resting order is not a hedge. A partial fill never qualifies as a full leg.
export function xsecEntryBlock(targets: XsecLeg[], positions: XsecFill[], pending: XsecLeg[], side: XsecLeg["side"]) {
	if (pending.length) return "xsec_waiting_receipts";
	if (!positions.every(fullLeg)) return "xsec_quantity_mismatch";
	if (new Set(positions.map(p => p.symbol)).size !== positions.length ||
		positions.some(p => !targets.some(t => t.symbol === p.symbol && t.side === p.side))) return "xsec_holdings_changed";
	const balance = xsecBalance(positions);
	if (balance > 0 && side === "long") return "xsec_need_short";
	if (balance < 0 && side === "short") return "xsec_need_long";
}

// Only a new, confirmed resting first leg is cancellable. An ambiguous peer
// receipt has to be reconciled first, and a repair order is never a new pair.
export function unmatchedXsecOrder<T extends {type: string; success: boolean; state?: string; intentId?: string}>(entries: T[]) {
	const at = entries.length % 2 ? entries.length - 1 : entries.length - 2;
	const first = entries[at], peer = entries[at + 1];
	if (!first?.success || first.type !== "place_limit" || first.state !== "open" || !first.intentId) return;
	if (!peer || (peer.type === "place_limit" && !peer.success &&
		["rejected", "cancelled", "expired", "failed"].includes(peer.state ?? ""))) return first;
}

// First leg: verify both margins against the same fresh account snapshot.
// The peer and any subsequent repair must never be charged for a leg already submitted.
export function xsecPeerMargin(batch: (XsecLeg & {budget:{marginUsdt:number}})[], index: number, openingPairs: boolean) {
	if (!openingPairs || index % 2) return 0;
	const first = batch[index], peer = batch[index+1];
	if (!first || !peer || peer.side === first.side || peer.symbol === first.symbol ||
		!Number.isFinite(peer.budget.marginUsdt) || peer.budget.marginUsdt <= 0) {
		throw Error("xsec_capacity_or_pair_unavailable");
	}
	return peer.budget.marginUsdt;
}

export function matchesXsecBatch(legs: XsecLeg[], approved: string[] | undefined) {
	return legs.length > 0 && legs.length === approved?.length && legs.every((leg, i) => leg.symbol === approved[i]);
}

// Select only affordable whole pairs, or repair existing confirmed exposure.
// No substitute for the approved leader. A peer must fit the same shared budget.
export function xsecBatch<T extends XsecLeg & { budget?: { marginUsdt: number } }>(
	leader: T, others: T[], occupied: XsecLeg[], slots: number, available?: number,
): T[] {
	if (!Number.isSafeInteger(slots) || slots < 1 ||
		(available !== undefined && (!Number.isFinite(available) || available <= 0))) return [];
	const balance = xsecBalance(occupied);
	const remaining = [leader, ...others];
	if (new Set(remaining.map(leg=>leg.symbol)).size !== remaining.length) return [];
	const batch: T[] = [];
	let funds = available ?? Infinity;
	const cost = (leg: T) => {
		if (available === undefined) return 0;
		const amount = leg.budget?.marginUsdt;
		return amount && amount > 0 && Number.isFinite(amount) ? amount : Infinity;
	};
	if (balance) {
		if (balance * sign(leader) > 0 || cost(leader) > funds) return [];
		for (const leg of remaining) {
			if (batch.length >= Math.min(slots, Math.abs(balance))) break;
			if (balance * sign(leg) > 0 || cost(leg) > funds + 1e-9) continue;
			batch.push(leg);
			funds -= cost(leg);
		}
		return batch;
	}
	while (batch.length + 2 <= slots && remaining.length >= 2) {
		const first = remaining.shift()!;
		const i = remaining.findIndex(p => p.side !== first.side && cost(first) + cost(p) <= funds + 1e-9);
		if (i < 0) {
			if (!batch.length) break;
			continue;
		}
		const [peer] = remaining.splice(i, 1);
		batch.push(first, peer);
		funds -= cost(first) + cost(peer);
	}
	return batch;
}
