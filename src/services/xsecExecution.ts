import { alignOrderPrice } from "../utils/orderUtils";
import type { CrossSectionalTarget } from "./usEquityThreeEngines";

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

export type XsecFill = XsecLeg & {quantity: number; requested: number};

function fullLeg(p: XsecFill) {
	return Number.isFinite(p.quantity) && p.quantity > 0 && Number.isFinite(p.requested) && p.requested > 0 &&
		Math.abs(p.quantity - p.requested) <= 1e-8;
}

export function completeXsec(targets: XsecLeg[], positions: XsecFill[]) {
	const longs = targets.filter(t => t.side === "long").length;
	if (!longs || longs * 2 !== targets.length || positions.length !== targets.length ||
		new Set(targets.map(t => t.symbol)).size !== targets.length) return false;
	return targets.every(t => positions.some(p => p.symbol === t.symbol && p.side === t.side && fullLeg(p)));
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

// Keep the selected leader and existing ordering within each side. Never spend
// an odd spare slot opening a new pair or add to the more exposed side.
export function xsecBatch<T extends XsecLeg>(leader: T, others: T[], occupied: XsecLeg[], slots: number) {
	let balance = xsecBalance(occupied);
	// Wait for the missing legs to fill before committing any new pair.
	if (balance) slots = Math.min(slots, Math.abs(balance));
	const remaining = [leader, ...others];
	const batch: T[] = [];
	while (batch.length < slots && remaining.length) {
		const i = balance ? remaining.findIndex(p => sign(p) * balance < 0) : 0;
		if (i < 0 || (!batch.length && i !== 0)) break;
		const next = remaining[i];
		if (!balance && (slots - batch.length < 2 || !remaining.some(p => p.side !== next.side))) break;
		batch.push(next);
		balance += sign(next);
		remaining.splice(i, 1);
	}
	return batch;
}
