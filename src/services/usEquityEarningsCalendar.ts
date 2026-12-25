import { createClient } from "../database/runtimeClient";
import { createLogger } from "../utils/loggerUtils";
import { normalizeTokenizedStockContract } from "./tokenizedStockContractConfig";

const logger = createLogger({ name: "us-equity-earnings-calendar", level: "info" });

export interface UsEquityEarningsEvent {
	symbol: string;
	baseSymbol: string;
	reportDate: string; // YYYY-MM-DD (America/New_York)
	timing: "bmo" | "amc" | "unknown";
	source: string;
	updatedAt: string;
}

const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const initializedDbs = new WeakSet<object>();
const fetchedDatesCache = new Map<string, number>();
const FETCH_TTL_MS = 12 * 3_600_000;

async function ensureEarningsTable(db: ReturnType<typeof createClient> = defaultDb): Promise<void> {
	if (initializedDbs.has(db)) return;
	await db.execute(`
		CREATE TABLE IF NOT EXISTS us_equity_earnings_calendar (
			symbol TEXT NOT NULL,
			report_date TEXT NOT NULL,
			timing TEXT NOT NULL DEFAULT 'unknown',
			source TEXT NOT NULL DEFAULT 'manual',
			updated_at TEXT NOT NULL,
			PRIMARY KEY (symbol, report_date)
		)
	`);
	await db.execute(
		`CREATE INDEX IF NOT EXISTS idx_us_eq_earnings_date ON us_equity_earnings_calendar(report_date)`,
	);
	initializedDbs.add(db);
}

function addCalendarDays(dayKey: string, deltaDays: number): string {
	const ms = Date.parse(`${dayKey}T12:00:00Z`);
	if (!Number.isFinite(ms)) return dayKey;
	return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function normalizeTiming(raw: unknown): UsEquityEarningsEvent["timing"] {
	const text = String(raw || "").trim().toLowerCase();
	if (text.includes("before") || text === "bmo" || text.includes("pre")) return "bmo";
	if (text.includes("after") || text === "amc" || text.includes("post")) return "amc";
	return "unknown";
}

export async function upsertUsEquityEarningsEvents(
	events: Array<{
		symbol: string;
		reportDate: string;
		timing?: "bmo" | "amc" | "unknown";
		source?: string;
	}>,
	db: ReturnType<typeof createClient> = defaultDb,
): Promise<number> {
	if (!events.length) return 0;
	await ensureEarningsTable(db);
	const nowIso = new Date().toISOString();
	let count = 0;
	for (const ev of events) {
		const norm = normalizeTokenizedStockContract(ev.symbol);
		const reportDate = String(ev.reportDate || "").trim();
		if (!norm.symbol || !/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) continue;
		await db.execute({
			sql: `INSERT OR REPLACE INTO us_equity_earnings_calendar (symbol, report_date, timing, source, updated_at)
			      VALUES (?, ?, ?, ?, ?)`,
			args: [norm.symbol, reportDate, ev.timing || "unknown", ev.source || "manual", nowIso],
		});
		count++;
	}
	return count;
}

async function fetchNasdaqEarningsForDate(
	dayKey: string,
	watchlistBaseSet: Set<string>,
	fetchImpl: typeof globalThis.fetch,
): Promise<Array<{ symbol: string; reportDate: string; timing: UsEquityEarningsEvent["timing"]; source: string }>> {
	const url = `https://api.nasdaq.com/api/calendar/earnings?date=${encodeURIComponent(dayKey)}`;
	const resp = await fetchImpl(url, {
		headers: {
			"User-Agent": "Mozilla/5.0",
			Accept: "application/json, text/plain, */*",
		},
		signal: AbortSignal.timeout(6000),
	});
	if (!resp.ok) return [];
	const json = (await resp.json()) as any;
	const rows: unknown[] = Array.isArray(json?.data?.rows) ? json.data.rows : [];
	const matched: Array<{
		symbol: string;
		reportDate: string;
		timing: UsEquityEarningsEvent["timing"];
		source: string;
	}> = [];
	for (const row of rows) {
		const r = row as Record<string, unknown>;
		const ticker = String(r.symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
		if (!ticker || !watchlistBaseSet.has(ticker)) continue;
		matched.push({
			symbol: `${ticker}USDT`,
			reportDate: dayKey,
			timing: normalizeTiming(r.time),
			source: "nasdaq_calendar",
		});
	}
	return matched;
}

/**
 * 查询在指定美东交易日处于财报窗口（当日或次日公布财报）的黑名单标的。
 * 优先读取本地结构化表 `us_equity_earnings_calendar`，联网模式下按 12h TTL 自动同步 Nasdaq 公共财报日历；
 * 网络异常或离线模式下静默优雅降级，绝不阻塞交易主循环。
 */
export async function getUsEquityEarningsBlackoutSymbols(input: {
	dayKey: string;
	watchlistSymbols: string[];
	nowMs?: number;
	disableNetwork?: boolean;
	db?: ReturnType<typeof createClient>;
	fetchImpl?: typeof globalThis.fetch;
}): Promise<{ blockedSymbols: string[]; events: UsEquityEarningsEvent[] }> {
	const db = input.db ?? defaultDb;
	const nowMs = input.nowMs ?? Date.now();
	const normalized = Array.from(
		new Set(input.watchlistSymbols.map((s) => normalizeTokenizedStockContract(s).symbol).filter(Boolean)),
	);
	if (!normalized.length || !/^\d{4}-\d{2}-\d{2}$/.test(input.dayKey)) {
		return { blockedSymbols: [], events: [] };
	}

	await ensureEarningsTable(db);
	const nextDayKey = addCalendarDays(input.dayKey, 1);
	const targetDates = [input.dayKey, nextDayKey];
	const baseSet = new Set(normalized.map((s) => normalizeTokenizedStockContract(s).baseSymbol));

	const networkDisabled =
		input.disableNetwork === true ||
		process.env.NODE_ENV === "test" ||
		process.env.OFFLINE_TRADING === "true" ||
		process.env.US_EQUITY_EARNINGS_SYNC_ENABLED === "false";

	if (!networkDisabled) {
		const fetchFn = input.fetchImpl ?? globalThis.fetch;
		for (const d of targetDates) {
			const lastAt = fetchedDatesCache.get(d) ?? 0;
			if (nowMs - lastAt < FETCH_TTL_MS) continue;
			fetchedDatesCache.set(d, nowMs);
			try {
				const synced = await fetchNasdaqEarningsForDate(d, baseSet, fetchFn);
				if (synced.length > 0) {
					await upsertUsEquityEarningsEvents(synced, db);
				}
			} catch (err) {
				logger.debug(`Nasdaq 财报日历拉取失败 (${d})，降级仅用本地财报库: ${String(err)}`);
			}
		}
	}

	const placeholders = normalized.map(() => "?").join(",");
	const res = await db.execute({
		sql: `SELECT symbol, report_date, timing, source, updated_at
		      FROM us_equity_earnings_calendar
		      WHERE report_date IN (?, ?) AND symbol IN (${placeholders})
		      ORDER BY report_date ASC, symbol ASC`,
		args: [input.dayKey, nextDayKey, ...normalized],
	});

	const events: UsEquityEarningsEvent[] = res.rows.map((row) => {
		const sym = normalizeTokenizedStockContract(String(row.symbol || ""));
		return {
			symbol: sym.symbol,
			baseSymbol: sym.baseSymbol,
			reportDate: String(row.report_date || ""),
			timing: normalizeTiming(row.timing),
			source: String(row.source || "manual"),
			updatedAt: String(row.updated_at || ""),
		};
	});

	return {
		blockedSymbols: Array.from(new Set(events.map((e) => e.symbol))),
		events,
	};
}
