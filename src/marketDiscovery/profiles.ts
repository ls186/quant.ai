import {
	isDiscoveryStable,
	selectDiscoveryCandidates,
} from "../scanner/dataAcquisition/discoveryRanking";
export type Observation = {
	symbol: string;
	volume: number;
	change: number;
	bid?: number;
	ask?: number;
	timestamp: number;
	receivedAt: number;
	quoteAt?: number;
	quoteReceivedAt?: number;
	listedAt?: number;
	eligible?: boolean;
};
export type Batch = {
	id: string;
	at: number;
	rows: Observation[];
	previous?: string[];
	ranking?: Partial<
		Pick<
			Parameters<typeof selectDiscoveryCandidates>[2],
			"volumeTopN" | "gainersTopN" | "losersTopN" | "newTopN" | "newDays"
		>
	>;
};
export const arms = ["A", "B", "C"] as const;
export type Arm = (typeof arms)[number];
export function byArm<T>(fn: (arm: Arm) => T) {
	return { A: fn("A"), B: fn("B"), C: fn("C") };
}
export function profiles(
	batch: Batch,
	{ fixed, limit }: { fixed: string[]; limit: number },
) {
	const seen = new Set<string>(),
		unknown: string[] = [];
	const visible = (t: number) => Number.isFinite(t) && t > 0 && t <= batch.at;
	const candidates = batch.rows.flatMap((r) => {
		if (
			!visible(r.timestamp) ||
			batch.at - r.timestamp >= 90000 ||
			!visible(r.receivedAt) ||
			(r.listedAt && r.listedAt > batch.at)
		)
			return [];
		if (seen.has(r.symbol)) throw Error("duplicate observation " + r.symbol);
		seen.add(r.symbol);
		const bid = Number(r.bid),
			ask = Number(r.ask);
		if (
			!(
				bid > 0 &&
				ask >= bid &&
				Number.isFinite(ask) &&
				visible(r.quoteAt ?? r.timestamp) &&
				batch.at - (r.quoteAt ?? r.timestamp) < 30000 &&
				visible(r.quoteReceivedAt ?? r.receivedAt)
			)
		) {
			unknown.push(r.symbol);
			return [];
		}
		if (
			isDiscoveryStable(r.symbol) ||
			r.eligible === false ||
			!Number.isFinite(r.volume) ||
			r.volume <= 0 ||
			!Number.isFinite(r.change)
		)
			return [];
		return [
			{
				snapshot: { symbol: r.symbol },
				metrics: { volume24h: r.volume, priceChange24h: r.change },
				spread: (ask - bid) / ((ask + bid) / 2),
				symbol: r.symbol,
				listedAt: r.listedAt ?? 0,
			},
		];
	});
	const available = new Set(candidates.map((r) => r.symbol));
	const A = [...new Set(fixed)].filter((s) => available.has(s)).slice(0, limit);
	const B = selectDiscoveryCandidates(
		candidates,
		new Map(candidates.map((r) => [r.symbol, r.listedAt])),
		{
			topN: 20,
			newTopN: 20,
			newDays: 7,
			...batch.ranking,
			limit,
			now: batch.at,
			stickySymbols: new Set(batch.previous),
		},
	).map((r) => r.symbol);
	const C = candidates
		.sort(
			(a, b) =>
				a.spread - b.spread ||
				b.metrics.volume24h - a.metrics.volume24h ||
				a.symbol.localeCompare(b.symbol),
		)
		.slice(0, limit)
		.map((r) => r.symbol);
	const groups = { A, B, C };
	const diff = (from: string[], to: string[]) =>
		from.filter((s) => !to.includes(s));
	return {
		...groups,
		unknown,
		visible: seen.size,
		eligible: candidates.length,
		coverage: seen.size ? 1 - unknown.length / seen.size : null,
		common: A.filter((s) => B.includes(s) && C.includes(s)),
		only: byArm((k) =>
			diff(
				groups[k],
				arms.flatMap((j) => (j === k ? [] : groups[j])),
			),
		),
		displaced: {
			AtoB: diff(A, B),
			AtoC: diff(A, C),
			BtoC: diff(B, C),
			BtoA: diff(B, A),
			CtoA: diff(C, A),
			CtoB: diff(C, B),
		},
	};
}
