import type { Client } from "@libsql/client";
type Key = { environment: string; barClose: number; version: string };
type View = { id: string; publishedAt: number; symbols: readonly string[] };

// Offline hypothesis only. Persistence is the share of completed bars
// aligned with the trend, measured before this view was published.
export function trendView(
	key: Key,
	id: string,
	publishedAt: number,
	rows: readonly {
		symbol: string;
		closedAt: number;
		receivedAt: number;
		turnover: number;
		persistence: number;
	}[],
	allowed: readonly string[],
	limit: number,
): View {
	const eligible = new Set(allowed);
	const ranked = rows
		.filter(
			(r) =>
				eligible.has(r.symbol) &&
				r.closedAt > 0 &&
				r.closedAt <= r.receivedAt &&
				r.receivedAt <= publishedAt &&
				publishedAt <= key.barClose &&
				Number.isFinite(r.turnover) &&
				r.turnover > 0 &&
				r.persistence >= 0 &&
				r.persistence <= 1,
		)
		.sort(
			(a, b) =>
				b.persistence - a.persistence ||
				b.turnover - a.turnover ||
				a.symbol.localeCompare(b.symbol),
		);
	return {
		id,
		publishedAt,
		symbols: [...new Set(ranked.map((r) => r.symbol))].slice(
			0,
			Number.isSafeInteger(limit) && limit > 0 ? limit : 0,
		),
	};
}
// Research and configured scans never share a namespace. An absent first
// observation is persisted as empty, so a later poll cannot fill the gap.
export async function pin4h(
	db: Client,
	key: Key,
	allowed: readonly string[],
	done: ReadonlySet<string>,
	view?: View,
) {
	return pin(db, "research", key, allowed, done, view);
}
export function pinConfigured4h(
	db: Client,
	environment: string,
	barClose: number,
	symbols: string[],
	done: ReadonlySet<string>,
) {
	return pin(
		db,
		"configured",
		{ environment, barClose, version: "midterm_4h_dual_trend-v1" },
		symbols,
		done,
		{ id: "configured", publishedAt: barClose, symbols },
	);
}
async function pin(
	db: Client,
	scope: string,
	key: Key,
	allowed: readonly string[],
	done: ReadonlySet<string>,
	view?: View,
) {
	const args = [scope, key.environment, key.barClose, key.version];
	const permitted = new Set(allowed);
	const initial =
		view?.id && view.publishedAt > 0 && view.publishedAt <= key.barClose
			? [...new Set(view.symbols)].filter((s) => permitted.has(s))
			: [];
	const where = "scope=? AND environment=? AND bar_close=? AND version=?";
	await db.execute(
		"CREATE TABLE IF NOT EXISTS midterm_4h_views(scope TEXT,environment TEXT,bar_close INTEGER,version TEXT,snapshot TEXT,symbols TEXT,PRIMARY KEY(scope,environment,bar_close,version))",
	);
	const tx = await db.transaction("write");
	try {
		await tx.execute({
			sql: "INSERT OR IGNORE INTO midterm_4h_views VALUES(?,?,?,?,?,?)",
			args: [...args, view?.id ?? "", JSON.stringify(initial)],
		});
		const row = (
			await tx.execute({
				sql: "SELECT symbols FROM midterm_4h_views WHERE " + where,
				args,
			})
		).rows[0];
		let saved: unknown;
		try {
			saved = JSON.parse(String(row?.symbols));
		} catch {
			saved = [];
		}
		const remaining =
			Array.isArray(saved) && saved.every((s) => typeof s === "string")
				? (saved.filter((s) => permitted.has(s)) as string[])
				: [];
		if (JSON.stringify(remaining) !== row?.symbols)
			await tx.execute({
				sql: "UPDATE midterm_4h_views SET symbols=? WHERE " + where,
				args: [JSON.stringify(remaining), ...args],
			});
		await tx.commit();
		return remaining.filter((s) => !done.has(s));
	} finally {
		tx.close();
	}
}
