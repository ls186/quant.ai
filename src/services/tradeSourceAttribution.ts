import type { Client } from "@libsql/client";

export type TradeSourceCategory = "manual" | "ai" | "quant" | "external" | "unknown";

export interface TradeSourceAttribution {
	category: TradeSourceCategory;
	key: string;
	label: string;
	detail: string;
	strategyKey?: string | null;
}

export interface CryptoTradeAttributionRow {
	id?: number | string | null;
	order_id?: string | null;
	position_uid?: string | null;
	symbol?: string | null;
	side?: string | null;
	type?: string | null;
	timestamp?: string | null;
	time_horizon?: string | null;
	risk_profile?: string | null;
	order_source?: string | null;
	opened_strategy?: string | null;
}

export interface EquityTradeAttributionInput {
	type?: string | null;
	source?: string | null;
	positionSource?: string | null;
	positionId?: string | null;
	meta?: Record<string, any> | null;
	posMeta?: Record<string, any> | null;
}

interface AttributionMeta {
	category: TradeSourceCategory;
	label: string;
	fullName: string;
}

const ATTRIBUTION_CATALOG: Record<string, AttributionMeta> = {
	// 人工
	manual: { category: "manual", label: "人工", fullName: "人工手动下单" },
	manual_gtx: { category: "manual", label: "人工挂单", fullName: "人工 Post-Only 挂单" },
	manual_add: { category: "manual", label: "人工加仓", fullName: "人工手动加仓" },
	manual_close: { category: "manual", label: "人工平仓", fullName: "人工手动平仓" },
	// 外部同步
	external: { category: "external", label: "外部同步", fullName: "交易所外部手动单" },
	// AI 决策与组合
	portfolio_ai: { category: "ai", label: "组合 AI", fullName: "组合 AI 自主决策" },
	llm_resting_limit: { category: "ai", label: "AI 挂单", fullName: "AI 被动限价挂单 (GTX)" },
	ai_agent: { category: "ai", label: "AI 决策", fullName: "AI 交易代理" },
	scanner: { category: "ai", label: "信号扫描", fullName: "信号扫描引擎" },
	// 加密量化策略
	range_reversion_15m_gtx: { category: "quant", label: "15m 区间", fullName: "15m 区间回归量化策略" },
	midterm_4h_ema20_gtx: { category: "quant", label: "4H EMA20", fullName: "4H EMA20 趋势量化策略" },
	midterm_4h_keltner_trail: { category: "quant", label: "4H Keltner", fullName: "4H Keltner 突破量化策略" },
	quant_other: { category: "quant", label: "量化策略", fullName: "多策略量化引擎" },
	// 美股永续量化策略
	xsec_momentum: { category: "quant", label: "横截面动量", fullName: "美股横截面动量 (L3/S3)" },
	ibs_rsi2_daily: { category: "quant", label: "IBS+RSI2", fullName: "蓝筹恐慌回归 (IBS+RSI2)" },
	crypto_proxy_zscore: { category: "quant", label: "跨市场残差", fullName: "BTC 跨市场残差 (COIN/MSTR)" },
	us_equity_orb: { category: "quant", label: "美股 ORB", fullName: "美股 ORB 开盘突破" },
	us_equity_vwap: { category: "quant", label: "美股 VWAP", fullName: "美股 VWAP 回踩" },
	midterm_4h_trend: { category: "quant", label: "美股 4H", fullName: "美股 4H 波段趋势" },
	trend_pullback: { category: "quant", label: "美股回踩", fullName: "美股 15m 趋势回踩" },
	volatility_breakout: { category: "quant", label: "美股突破", fullName: "美股 15m 波动突破" },
	us_equity_gap: { category: "quant", label: "美股跳空", fullName: "美股跳空策略" },
	us_equity_other: { category: "quant", label: "美股量化", fullName: "美股永续量化引擎" },
	// 历史兜底（仅按档案周期推断）
	medium_term: { category: "unknown", label: "中线历史", fullName: "历史中线仓位（旧记录无来源明细）" },
	short_term: { category: "unknown", label: "短线历史", fullName: "历史短线仓位（旧记录无来源明细）" },
	scalp: { category: "unknown", label: "超短历史", fullName: "历史超短线仓位（旧记录无来源明细）" },
	long_term: { category: "unknown", label: "长线历史", fullName: "历史长线仓位（旧记录无来源明细）" },
	unknown: { category: "unknown", label: "未标记", fullName: "历史成交记录（无来源归属）" },
};

const tradesSourceColumnCache = new WeakMap<object, Promise<boolean>>();

async function hasTradesSourceColumns(db: Pick<Client, "execute">): Promise<boolean> {
	const key = db as unknown as object;
	let pending = tradesSourceColumnCache.get(key);
	if (!pending) {
		pending = (async () => {
			try {
				const info = await db.execute({ sql: "PRAGMA table_info(trades)", args: [] });
				const names = new Set((info.rows || []).map((r: any) => String(r?.name || "")));
				return names.has("order_source") && names.has("opened_strategy");
			} catch {
				return false;
			}
		})();
		tradesSourceColumnCache.set(key, pending);
	}
	return pending;
}

/**
 * 安全写入 trades 表的来源与策略归属字段；若目标库为精简测试表缺列则静默跳过，绝不阻断成交主链路。
 */
export async function stampTradeAttribution(
	db: Pick<Client, "execute">,
	params: {
		orderId?: string | null;
		positionUid?: string | null;
		type?: "open" | "close" | string;
		orderSource?: string | null;
		openedStrategy?: string | null;
		overwrite?: boolean;
	},
): Promise<void> {
	const orderSource = String(params.orderSource || "").trim() || null;
	const openedStrategy = String(params.openedStrategy || "").trim() || null;
	if (!orderSource && !openedStrategy) return;
	if (!(await hasTradesSourceColumns(db))) return;

	const orderId = String(params.orderId || "").trim();
	const positionUid = String(params.positionUid || "").trim();
	const tradeType = String(params.type || "").trim().toLowerCase();
	if (!orderId && !positionUid) return;

	const where: string[] = [];
	const whereArgs: any[] = [];
	if (orderId) {
		where.push("order_id = ?");
		whereArgs.push(orderId);
	}
	if (positionUid) {
		where.push("position_uid = ?");
		whereArgs.push(positionUid);
	}
	if (tradeType === "open" || tradeType === "close") {
		where.push("LOWER(type) = ?");
		whereArgs.push(tradeType);
	}

	const setSql = params.overwrite
		? "order_source = COALESCE(?, order_source), opened_strategy = COALESCE(?, opened_strategy)"
		: "order_source = COALESCE(order_source, ?), opened_strategy = COALESCE(opened_strategy, ?)";
	try {
		await db.execute({
			sql: `UPDATE trades SET ${setSql} WHERE ${where.join(" AND ")}`,
			args: [orderSource, openedStrategy, ...whereArgs],
		});
	} catch {
		// 忽略归属补写异常，不影响交易主流程
	}
}

/**
 * 专门用于平仓落库后的归因继承：自动检测 trades 表是否含归因列（兼容精简测试表），
 * 优先采用传入持仓的 source / openedStrategy，缺失时回查同 position_uid 的开仓 trades 行补齐。
 */
export async function stampCloseTradeAttribution(
	db: Pick<Client, "execute">,
	params: {
		orderId?: string | null;
		positionUid?: string | null;
		orderSource?: unknown;
		openedStrategy?: unknown;
	},
): Promise<void> {
	if (!(await hasTradesSourceColumns(db))) return;
	let orderSource = String(params.orderSource || "").trim() || null;
	let openedStrategy = String(params.openedStrategy || "").trim() || null;
	const uid = String(params.positionUid || "").trim();
	if ((!orderSource || !openedStrategy) && uid) {
		try {
			const openAttr = (await db.execute({
				sql: "SELECT order_source, opened_strategy FROM trades WHERE position_uid=? AND type='open' AND (order_source IS NOT NULL OR opened_strategy IS NOT NULL) ORDER BY id ASC LIMIT 1",
				args: [uid],
			})).rows[0];
			if (openAttr) {
				if (!orderSource && openAttr.order_source) orderSource = String(openAttr.order_source).trim() || null;
				if (!openedStrategy && openAttr.opened_strategy) openedStrategy = String(openAttr.opened_strategy).trim() || null;
			}
		} catch {}
	}
	if (!orderSource && !openedStrategy) return;
	await stampTradeAttribution(db, {
		orderId: params.orderId,
		positionUid: uid || null,
		type: "close",
		orderSource,
		openedStrategy,
	});
}

export function buildAttributionFromKey(key: string, detailOverride?: string, strategyKey?: string | null): TradeSourceAttribution {
	const meta = ATTRIBUTION_CATALOG[key] || ATTRIBUTION_CATALOG.unknown;
	return {
		category: meta.category,
		key: ATTRIBUTION_CATALOG[key] ? key : "unknown",
		label: meta.label,
		detail: detailOverride || meta.fullName,
		strategyKey: strategyKey ?? (ATTRIBUTION_CATALOG[key] ? key : null),
	};
}

function getFullName(key: string | null | undefined): string {
	if (!key) return "";
	return ATTRIBUTION_CATALOG[key]?.fullName || ATTRIBUTION_CATALOG[key]?.label || key;
}

function normalizeSymbol(raw: unknown): string {
	return String(raw || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "");
}

function extractEntryOrderIdFromUid(uid: string): string | null {
	const trimmed = uid.trim();
	if (!trimmed) return null;
	// 典型格式: SYMBOL-side-riskProfile-orderId（例如 DOGE-short-medium_term-1234567890）
	const parts = trimmed.split("-");
	if (parts.length < 4) return null;
	const last = parts[parts.length - 1]?.trim();
	if (!last || last.length < 4) return null;
	if (/^(legacy|manual|ext|external|open|close)$/i.test(last)) return null;
	return last;
}

function parseJsonSafe(raw: unknown): Record<string, any> | null {
	if (!raw) return null;
	if (typeof raw === "object") return raw as Record<string, any>;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function classifyStrategyToken(input: {
	openedStrategy?: string | null;
	source?: string | null;
	intentNote?: string | null;
	positionUid?: string | null;
}): string | null {
	const rawStrategy = String(input.openedStrategy || "").trim().toLowerCase();
	const rawSource = String(input.source || "").trim().toLowerCase();
	const rawUid = String(input.positionUid || "").trim().toLowerCase();
	const rawNote = String(input.intentNote || "");
	const parsedNote = parseJsonSafe(rawNote);
	const nestedStrategy = String(
		parsedNote?.midTermTrend4h?.strategy ||
		parsedNote?.multiQuant?.strategy ||
		parsedNote?.strategy ||
		parsedNote?.strategyId ||
		parsedNote?.engine ||
		"",
	)
		.trim()
		.toLowerCase();

	const combined = `${rawStrategy} ${nestedStrategy} ${rawSource}`.trim();

	// 1. 明确量化策略优先
	if (combined.includes("keltner")) return "midterm_4h_keltner_trail";
	if (combined.includes("midterm_4h_ema20") || combined.includes("ema20_gtx")) return "midterm_4h_ema20_gtx";
	if (combined.includes("range_reversion") || combined.includes("15m_gtx") || combined.includes("range_15m")) {
		return "range_reversion_15m_gtx";
	}
	if (rawStrategy.startsWith("multi_quant:") || parsedNote?.multiQuant) {
		return "range_reversion_15m_gtx";
	}
	if (combined.includes("midterm_4h_trend") || parsedNote?.midTermTrend4h) {
		return "midterm_4h_ema20_gtx";
	}

	// 2. 外部手动单（必须在人工前判断，避免 exchange_manual 被误判为系统内人工）
	if (
		rawSource === "exchange_manual" ||
		rawSource === "exchange_external_order" ||
		rawSource === "external" ||
		rawStrategy === "exchange_manual" ||
		rawUid.startsWith("ext-") ||
		rawUid.startsWith("external-")
	) {
		return "external";
	}

	// 3. 系统人工
	if (
		rawSource === "manual" ||
		rawSource === "dashboard_manual" ||
		rawStrategy === "manual" ||
		rawUid.startsWith("manual-") ||
		rawUid.startsWith("manual_") ||
		rawNote.includes("手工开仓") ||
		rawNote.includes("手工强制")
	) {
		return "manual";
	}

	// 4. AI 决策 / 组合 AI / AI 挂单 / 扫描器
	if (combined.includes("portfolio")) return "portfolio_ai";
	if (combined.includes("llm_resting") || rawStrategy === "llm_resting_limit") return "llm_resting_limit";
	if (rawSource === "scanner" || combined.includes("scanner_direct") || combined.includes("scanner_ai")) {
		return "scanner";
	}
	if (rawSource === "llm" || rawStrategy === "llm" || rawStrategy === "ai_agent") {
		return "ai_agent";
	}

	return null;
}

function classifyExitSourceLabel(exitSource: string | null | undefined): string {
	const s = String(exitSource || "").trim().toLowerCase();
	if (!s) return "";
	if (s.includes("manual")) return "人工平仓";
	if (s.includes("portfolio")) return "组合 AI 平仓";
	if (s.includes("quant_exit") || s.includes("multi_quant")) return "量化风控平仓";
	if (s.includes("midterm") || s.includes("keltner") || s.includes("reversal")) return "4H 趋势平仓";
	if (s.includes("reconcil") || s.includes("external")) return "交易所止损/止盈或外部平仓";
	if (s.includes("risk") || s.includes("stop") || s.includes("guard")) return "系统风控平仓";
	if (s.includes("llm") || s.includes("agent") || s.includes("tool")) return "AI 代理平仓";
	return "";
}

async function listExistingTables(db: Pick<Client, "execute">): Promise<Set<string>> {
	const out = new Set<string>();
	try {
		const res = await db.execute("SELECT name FROM sqlite_master WHERE type='table'");
		for (const row of (res.rows || []) as any[]) {
			if (row?.name) out.add(String(row.name));
		}
	} catch {}
	return out;
}

function inPlaceholders(count: number): string {
	return Array.from({ length: count }, () => "?").join(",");
}

/**
 * 批量解析加密合约交易记录的订单来源与策略归属（仅查本页少量记录关联表，兼顾实时新字段与历史多表回溯）。
 */
export async function resolveCryptoTradeAttributions(
	db: Pick<Client, "execute">,
	rows: CryptoTradeAttributionRow[],
): Promise<Map<string, TradeSourceAttribution>> {
	const resultMap = new Map<string, TradeSourceAttribution>();
	if (!rows.length) return resultMap;

	const tables = await listExistingTables(db);
	const hasTradeSourceCols = await hasTradesSourceColumns(db);

	const positionUids = new Set<string>();
	const orderIds = new Set<string>();
	const symbols = new Set<string>();

	for (const row of rows) {
		const uid = String(row.position_uid || "").trim();
		const oid = String(row.order_id || "").trim();
		const sym = normalizeSymbol(row.symbol);
		if (uid) {
			positionUids.add(uid);
			const entryOid = extractEntryOrderIdFromUid(uid);
			if (entryOid) orderIds.add(entryOid);
		}
		if (oid) orderIds.add(oid);
		if (sym) symbols.add(sym);
	}

	const uidList = Array.from(positionUids);
	const oidList = Array.from(orderIds);
	const symList = Array.from(symbols);

	// 各类归属证据索引
	const posMetaByUid = new Map<string, { source?: string | null; openedStrategy?: string | null; intentNote?: string | null; manualAddOrderIds: Set<string> }>();
	const siblingByUid = new Map<string, { orderSource?: string | null; openedStrategy?: string | null }>();
	const restingByOrderId = new Map<string, { owner?: string | null; intentNote?: string | null }>();
	const intentByOrderId = new Map<string, { strategy?: string | null; source?: string | null; exitSource?: string | null; action?: string | null }>();
	const intentByUid = new Map<string, { strategy?: string | null; source?: string | null }>();
	const quantFillUids = new Set<string>();
	const quantFillOrderIds = new Set<string>();
	const portfolioThesisUids = new Set<string>();
	const portfolioActionUids = new Set<string>();
	const portfolioActionOrderIds = new Set<string>();
	const midtermByOrderId = new Map<string, string>();
	const midtermByUid = new Map<string, string>();
	const scannerCycleUids = new Set<string>();
	const arbiterByUid = new Map<string, string>();
	const manualOpenUids = new Set<string>();
	const manualOpenOrderIds = new Set<string>();
	const manualCloseUids = new Set<string>();
	const manualCloseEvents: Array<{ symbol: string; side: string; tsMs: number; uid: string }> = [];

	// 1. positions（当前在仓的直接元数据）
	if (uidList.length > 0 && tables.has("positions")) {
		try {
			const res = await db.execute({
				sql: `SELECT position_uid, source, opened_strategy, intent_note
				      FROM positions WHERE position_uid IN (${inPlaceholders(uidList.length)})`,
				args: uidList,
			});
			for (const r of (res.rows || []) as any[]) {
				const uid = String(r.position_uid || "").trim();
				if (!uid) continue;
				const parsedNote = parseJsonSafe(r.intent_note);
				const manualAddOrderIds = new Set<string>();
				if (Array.isArray(parsedNote?.manualAdds)) {
					for (const add of parsedNote.manualAdds) {
						if (add?.orderId) manualAddOrderIds.add(String(add.orderId));
					}
				}
				posMetaByUid.set(uid, {
					source: r.source ? String(r.source) : null,
					openedStrategy: r.opened_strategy ? String(r.opened_strategy) : null,
					intentNote: r.intent_note ? String(r.intent_note) : null,
					manualAddOrderIds,
				});
			}
		} catch {}
	}

	// 2. 同 position_uid 的其他 trades 行（平仓行可继承开仓行持久化的 opened_strategy / order_source）
	if (uidList.length > 0 && hasTradeSourceCols && tables.has("trades")) {
		try {
			const res = await db.execute({
				sql: `SELECT position_uid, type, order_source, opened_strategy
				      FROM trades
				      WHERE position_uid IN (${inPlaceholders(uidList.length)})
				        AND (order_source IS NOT NULL OR opened_strategy IS NOT NULL)
				      ORDER BY CASE WHEN LOWER(type) = 'open' THEN 0 ELSE 1 END, id ASC`,
				args: uidList,
			});
			for (const r of (res.rows || []) as any[]) {
				const uid = String(r.position_uid || "").trim();
				if (!uid) continue;
				const prev = siblingByUid.get(uid) || {};
				const src = r.order_source ? String(r.order_source) : null;
				const strat = r.opened_strategy ? String(r.opened_strategy) : null;
				if (!prev.openedStrategy && strat) prev.openedStrategy = strat;
				// 仅在开仓行或尚未设置时继承 orderSource（避免把 manual_close 误传给 open）
				if (!prev.orderSource && src && src !== "manual_close") prev.orderSource = src;
				siblingByUid.set(uid, prev);
			}
		} catch {}
	}

	// 3. llm_resting_orders（4H EMA20 / 组合 AI GTX / LLM 被动挂单）
	if (oidList.length > 0 && tables.has("llm_resting_orders")) {
		try {
			const res = await db.execute({
				sql: `SELECT order_id, owner, intent_note
				      FROM llm_resting_orders WHERE order_id IN (${inPlaceholders(oidList.length)})`,
				args: oidList,
			});
			for (const r of (res.rows || []) as any[]) {
				const oid = String(r.order_id || "").trim();
				if (!oid) continue;
				restingByOrderId.set(oid, {
					owner: r.owner ? String(r.owner) : null,
					intentNote: r.intent_note ? String(r.intent_note) : null,
				});
			}
		} catch {}
	}

	// 4. quant_order_intents（不可变量化订单意图账本）
	if (oidList.length > 0 && tables.has("quant_order_intents")) {
		try {
			const res = await db.execute({
				sql: `SELECT order_id, action, context_json
				      FROM quant_order_intents WHERE order_id IN (${inPlaceholders(oidList.length)})`,
				args: oidList,
			});
			for (const r of (res.rows || []) as any[]) {
				const oid = String(r.order_id || "").trim();
				const ctx = parseJsonSafe(r.context_json);
				if (!oid || !ctx) continue;
				const strategy = String(
					ctx?.signal?.strategy ||
					ctx?.position?.opened_strategy ||
					ctx?.openedStrategy ||
					ctx?.strategy ||
					ctx?.engine ||
					"",
				).trim() || null;
				const source = String(ctx?.position?.source || ctx?.source || "").trim() || null;
				const exitSource = String(ctx?.exitContext?.source || "").trim() || null;
				const ctxUid = String(
					ctx?.positionUid || ctx?.position_uid || ctx?.position?.position_uid || "",
				).trim();
				intentByOrderId.set(oid, { strategy, source, exitSource, action: r.action ? String(r.action) : null });
				if (ctxUid && (strategy || source) && !intentByUid.has(ctxUid)) {
					intentByUid.set(ctxUid, { strategy, source });
				}
			}
		} catch {}
	}

	// 5. quant_exchange_fills（不可变 15m 多策略量化成交归属）
	if ((uidList.length > 0 || oidList.length > 0) && tables.has("quant_exchange_fills")) {
		try {
			const conds: string[] = [];
			const args: any[] = [];
			if (uidList.length > 0) {
				conds.push(`position_uid IN (${inPlaceholders(uidList.length)})`);
				args.push(...uidList);
			}
			if (oidList.length > 0) {
				conds.push(`order_id IN (${inPlaceholders(oidList.length)})`);
				args.push(...oidList);
			}
			const res = await db.execute({
				sql: `SELECT DISTINCT position_uid, order_id FROM quant_exchange_fills WHERE ${conds.join(" OR ")}`,
				args,
			});
			for (const r of (res.rows || []) as any[]) {
				if (r.position_uid) quantFillUids.add(String(r.position_uid).trim());
				if (r.order_id) quantFillOrderIds.add(String(r.order_id).trim());
			}
		} catch {}
	}

	// 6. ai_position_theses（组合 AI 仓位论点）
	if (uidList.length > 0 && tables.has("ai_position_theses")) {
		try {
			const res = await db.execute({
				sql: `SELECT DISTINCT uid FROM ai_position_theses WHERE uid IN (${inPlaceholders(uidList.length)})`,
				args: uidList,
			});
			for (const r of (res.rows || []) as any[]) {
				if (r.uid) portfolioThesisUids.add(String(r.uid).trim());
			}
		} catch {}
	}

	// 7. ai_portfolio_actions（组合 AI 执行回执）
	if (symList.length > 0 && tables.has("ai_portfolio_actions")) {
		try {
			const res = await db.execute({
				sql: `SELECT receipt FROM ai_portfolio_actions
				      WHERE action IN ('open','close','reduce')
				        AND receipt IS NOT NULL
				      ORDER BY updated DESC LIMIT 300`,
				args: [],
			});
			for (const r of (res.rows || []) as any[]) {
				const rec = parseJsonSafe(r.receipt);
				if (!rec) continue;
				const recUid = String(rec.uid || rec.positionUid || "").trim();
				const recOid = String(rec.orderId || rec.order_id || "").trim();
				if (recUid && positionUids.has(recUid)) portfolioActionUids.add(recUid);
				if (recOid && orderIds.has(recOid)) portfolioActionOrderIds.add(recOid);
			}
		} catch {}
	}

	// 8. midterm_trend_events（4H Keltner / 4H EMA20 趋势事件）
	if (symList.length > 0 && tables.has("midterm_trend_events")) {
		try {
			const res = await db.execute({
				sql: `SELECT status, details_json FROM midterm_trend_events
				      WHERE symbol IN (${inPlaceholders(symList.length)})
				        AND status IN ('keltner_filled','placed','reversal_exit','keltner_timeout_exit')
				      ORDER BY bar_close DESC, created_at DESC LIMIT 300`,
				args: symList,
			});
			for (const r of (res.rows || []) as any[]) {
				const st = String(r.status || "").toLowerCase();
				const stratKey = st.includes("keltner") ? "midterm_4h_keltner_trail" : "midterm_4h_ema20_gtx";
				const details = parseJsonSafe(r.details_json);
				const ord = details?.orderResult;
				const oid = String(ord?.orderId || ord?.order_id || details?.orderId || "").trim();
				const uid = String(ord?.positionUid || ord?.position_uid || details?.positionUid || "").trim();
				if (oid && !midtermByOrderId.has(oid)) midtermByOrderId.set(oid, stratKey);
				if (uid && !midtermByUid.has(uid)) midtermByUid.set(uid, stratKey);
			}
		} catch {}
	}

	// 9. position_cycle_candidates（信号扫描器关联开仓）
	if (uidList.length > 0 && tables.has("position_cycle_candidates")) {
		try {
			const res = await db.execute({
				sql: `SELECT DISTINCT linked_position_uid FROM position_cycle_candidates
				      WHERE linked_position_uid IN (${inPlaceholders(uidList.length)})`,
				args: uidList,
			});
			for (const r of (res.rows || []) as any[]) {
				if (r.linked_position_uid) scannerCycleUids.add(String(r.linked_position_uid).trim());
			}
		} catch {}
	}

	// 10. trade_action_arbitrations（动作仲裁记录中的开仓来源）
	if (uidList.length > 0 && tables.has("trade_action_arbitrations")) {
		try {
			const res = await db.execute({
				sql: `SELECT position_uid, source FROM trade_action_arbitrations
				      WHERE position_uid IN (${inPlaceholders(uidList.length)})
				        AND action_kind = 'open'
				      ORDER BY id DESC`,
				args: uidList,
			});
			for (const r of (res.rows || []) as any[]) {
				const uid = String(r.position_uid || "").trim();
				if (uid && r.source && !arbiterByUid.has(uid)) {
					arbiterByUid.set(uid, String(r.source));
				}
			}
		} catch {}
	}

	// 11. agent_decisions（回溯历史人工开仓 / 人工平仓记录）
	if (tables.has("agent_decisions")) {
		try {
			const res = await db.execute({
				sql: `SELECT timestamp, market_analysis, actions_taken
				      FROM agent_decisions
				      WHERE market_analysis LIKE '%"manual_open"%'
				         OR market_analysis LIKE '%"manual_close"%'
				      ORDER BY id DESC LIMIT 400`,
				args: [],
			});
			for (const r of (res.rows || []) as any[]) {
				const ma = parseJsonSafe(r.market_analysis);
				if (!ma) continue;
				const trig = String(ma.trigger || "").toLowerCase();
				const uid = String(ma.positionUid || ma.position_uid || "").trim();
				const oid = String(ma.orderId || ma.order_id || "").trim();
				if (trig === "manual_open") {
					if (uid) manualOpenUids.add(uid);
					if (oid) manualOpenOrderIds.add(oid);
				} else if (trig === "manual_close") {
					if (uid) manualCloseUids.add(uid);
					const sym = normalizeSymbol(ma.symbol);
					const side = String(ma.side || "").toLowerCase();
					const tsMs = Date.parse(String(r.timestamp || ""));
					if (sym && Number.isFinite(tsMs)) {
						manualCloseEvents.push({ symbol: sym, side, tsMs, uid });
					}
				}
			}
		} catch {}
	}

	// 逐行合并判定
	for (const row of rows) {
		const rowKey = String(row.id ?? `${row.order_id}:${row.type}:${row.timestamp}`);
		const uid = String(row.position_uid || "").trim();
		const oid = String(row.order_id || "").trim();
		const entryOid = uid ? extractEntryOrderIdFromUid(uid) : null;
		const tradeType = String(row.type || "").trim().toLowerCase();
		const sym = normalizeSymbol(row.symbol);
		const side = String(row.side || "").trim().toLowerCase();
		const tsMs = Date.parse(String(row.timestamp || ""));

		const posMeta = uid ? posMetaByUid.get(uid) : undefined;
		const sibling = uid ? siblingByUid.get(uid) : undefined;
		const resting = (oid ? restingByOrderId.get(oid) : undefined) || (entryOid ? restingByOrderId.get(entryOid) : undefined);
		const ownIntent = oid ? intentByOrderId.get(oid) : undefined;
		const entryIntent = (entryOid ? intentByOrderId.get(entryOid) : undefined) || (uid ? intentByUid.get(uid) : undefined);

		const rowOrderSource = String(row.order_source || "").trim().toLowerCase();
		const rowOpenedStrategy = String(row.opened_strategy || "").trim();

		// 先识别底层持仓所属策略（strategyKey）
		let baseKey: string | null = null;

		// A. 本行直接持久化的 opened_strategy / order_source
		if (rowOpenedStrategy || (rowOrderSource && rowOrderSource !== "manual_add" && rowOrderSource !== "manual_close")) {
			baseKey = classifyStrategyToken({
				openedStrategy: rowOpenedStrategy,
				source: rowOrderSource === "manual_add" || rowOrderSource === "manual_close" ? null : rowOrderSource,
				positionUid: uid,
			});
		}

		// B. 当前在仓 positions 元数据
		if (!baseKey && posMeta) {
			baseKey = classifyStrategyToken({
				openedStrategy: posMeta.openedStrategy,
				source: posMeta.source,
				intentNote: posMeta.intentNote,
				positionUid: uid,
			});
		}

		// C. 同 position_uid 兄弟成交记录
		if (!baseKey && sibling) {
			baseKey = classifyStrategyToken({
				openedStrategy: sibling.openedStrategy,
				source: sibling.orderSource,
				positionUid: uid,
			});
		}

		// D. midterm_trend_events（精准区分 4H Keltner vs 4H EMA20）
		if (!baseKey) {
			const mt = (oid && midtermByOrderId.get(oid)) || (entryOid && midtermByOrderId.get(entryOid)) || (uid && midtermByUid.get(uid));
			if (mt) baseKey = mt;
		}

		// E. llm_resting_orders（区分 组合 AI GTX / 4H EMA20 GTX / 普通 AI 挂单）
		if (!baseKey && resting) {
			const owner = String(resting.owner || "").trim().toLowerCase();
			if (owner === "portfolio") {
				baseKey = "portfolio_ai";
			} else if (owner === "midterm_4h_trend" || String(resting.intentNote || "").includes("midTermTrend4h")) {
				baseKey = "midterm_4h_ema20_gtx";
			} else {
				baseKey = "llm_resting_limit";
			}
		}

		// F. quant_order_intents（量化/多周期意图账本）
		if (!baseKey && (ownIntent || entryIntent)) {
			baseKey = classifyStrategyToken({
				openedStrategy: ownIntent?.strategy || entryIntent?.strategy,
				source: ownIntent?.source || entryIntent?.source,
				positionUid: uid,
			});
		}

		// G. quant_exchange_fills（15m 多策略量化成交）
		if (!baseKey && ((uid && quantFillUids.has(uid)) || (oid && quantFillOrderIds.has(oid)) || (entryOid && quantFillOrderIds.has(entryOid)))) {
			baseKey = "range_reversion_15m_gtx";
		}

		// H. ai_position_theses / ai_portfolio_actions（组合 AI）
		if (
			!baseKey &&
			((uid && (portfolioThesisUids.has(uid) || portfolioActionUids.has(uid))) ||
				(oid && portfolioActionOrderIds.has(oid)) ||
				(entryOid && portfolioActionOrderIds.has(entryOid)))
		) {
			baseKey = "portfolio_ai";
		}

		// I. 历史 manual_open 决策
		if (!baseKey && ((uid && manualOpenUids.has(uid)) || (oid && manualOpenOrderIds.has(oid)) || (entryOid && manualOpenOrderIds.has(entryOid)))) {
			baseKey = "manual";
		}

		// J. position_cycle_candidates / trade_action_arbitrations
		if (!baseKey && uid && scannerCycleUids.has(uid)) {
			baseKey = "scanner";
		}
		if (!baseKey && uid && arbiterByUid.has(uid)) {
			baseKey = classifyStrategyToken({ source: arbiterByUid.get(uid), positionUid: uid });
		}

		// K. 最后按 position_uid 前缀或档案周期兜底
		if (!baseKey) {
			baseKey = classifyStrategyToken({ positionUid: uid });
		}
		if (!baseKey) {
			const profile = String(row.risk_profile || row.time_horizon || "").trim().toLowerCase();
			if (profile === "medium_term" || profile === "short_term" || profile === "scalp" || profile === "long_term") {
				baseKey = profile;
			} else {
				baseKey = "unknown";
			}
		}

		// 动作级覆盖（区分人工加仓 / 人工平仓 vs 策略平仓）
		const isManualAdd =
			tradeType === "open" &&
			(rowOrderSource === "manual_add" ||
				rowOrderSource === "dashboard_manual_add" ||
				Boolean(oid && posMeta?.manualAddOrderIds.has(oid)));

		const isManualOpen =
			tradeType === "open" &&
			!isManualAdd &&
			(rowOrderSource === "manual" ||
				rowOrderSource === "dashboard_manual" ||
				Boolean(oid && manualOpenOrderIds.has(oid)) ||
				Boolean(uid && manualOpenUids.has(uid)));

		const matchedManualCloseEvent =
			tradeType === "close" &&
			Number.isFinite(tsMs) &&
			manualCloseEvents.some(
				(ev) =>
					(uid && ev.uid && ev.uid === uid && Math.abs(ev.tsMs - tsMs) <= 60_000) ||
					(ev.symbol === sym && (!ev.side || ev.side === side) && Math.abs(ev.tsMs - tsMs) <= 30_000),
			);

		const isManualClose =
			tradeType === "close" &&
			(rowOrderSource === "manual_close" ||
				rowOrderSource === "dashboard_manual_close" ||
				String(ownIntent?.exitSource || "").toLowerCase().includes("manual") ||
				matchedManualCloseEvent ||
				Boolean(uid && manualCloseUids.has(uid) && !ownIntent?.exitSource));

		if (isManualAdd) {
			const detail = baseKey && baseKey !== "manual" && baseKey !== "unknown"
				? `人工手动加仓 · 原持仓来源：${getFullName(baseKey)}`
				: "人工手动加仓";
			resultMap.set(rowKey, buildAttributionFromKey("manual_add", detail, baseKey));
			continue;
		}

		if (isManualOpen) {
			resultMap.set(rowKey, buildAttributionFromKey("manual", "人工手动开仓", "manual"));
			continue;
		}

		if (isManualClose) {
			const detail =
				baseKey && baseKey !== "manual" && baseKey !== "unknown" && !["medium_term", "short_term", "scalp", "long_term"].includes(baseKey)
					? `人工手动平仓 · 所属策略：${getFullName(baseKey)}`
					: "人工手动平仓";
			resultMap.set(rowKey, buildAttributionFromKey("manual_close", detail, baseKey));
			continue;
		}

		const exitTag = tradeType === "close" ? classifyExitSourceLabel(ownIntent?.exitSource || rowOrderSource) : "";
		const baseMeta = ATTRIBUTION_CATALOG[baseKey] || ATTRIBUTION_CATALOG.unknown;
		const detail = exitTag ? `${baseMeta.fullName} · ${exitTag}` : baseMeta.fullName;
		resultMap.set(rowKey, buildAttributionFromKey(baseKey, detail, baseKey));
	}

	return resultMap;
}

/**
 * 解析美股永续交易记录的订单来源与策略归属。
 */
export function resolveEquityTradeAttribution(input: EquityTradeAttributionInput): TradeSourceAttribution {
	const tradeType = String(input.type || "").trim().toLowerCase();
	const rawSource = String(input.source || "").trim().toLowerCase();
	const rawPosSource = String(input.positionSource || "").trim().toLowerCase();
	const rawPid = String(input.positionId || "").trim().toLowerCase();
	const meta = input.meta || {};
	const posMeta = input.posMeta || {};

	const rawStrategy = String(
		meta.strategy ||
		meta.strategyId ||
		meta.engine ||
		posMeta.strategy ||
		posMeta.strategyId ||
		posMeta.engine ||
		"",
	)
		.trim()
		.toLowerCase();

	// 识别底层美股策略
	const combinedStrat = `${rawStrategy} ${rawPosSource} ${rawSource}`;
	let strategyKey: string | null = null;
	if (combinedStrat.includes("xsec_momentum")) strategyKey = "xsec_momentum";
	else if (combinedStrat.includes("ibs_rsi2")) strategyKey = "ibs_rsi2_daily";
	else if (combinedStrat.includes("crypto_proxy_zscore")) strategyKey = "crypto_proxy_zscore";
	else if (combinedStrat.includes("orb")) strategyKey = "us_equity_orb";
	else if (combinedStrat.includes("vwap")) strategyKey = "us_equity_vwap";
	else if (combinedStrat.includes("midterm_4h")) strategyKey = "midterm_4h_trend";
	else if (combinedStrat.includes("trend_pullback")) strategyKey = "trend_pullback";
	else if (combinedStrat.includes("volatility_breakout")) strategyKey = "volatility_breakout";
	else if (combinedStrat.includes("gap")) strategyKey = "us_equity_gap";

	// 外部同步单优先判别（避免 exchange_manual 被误判为系统内人工）
	if (
		rawSource.includes("exchange_manual") ||
		rawSource.includes("exchange_external") ||
		rawSource === "external" ||
		rawPosSource.includes("exchange_manual") ||
		rawPid.startsWith("eq-ext") ||
		rawPid.startsWith("ext-")
	) {
		return buildAttributionFromKey("external", "美股交易所外部手动单", "external");
	}

	// 系统内人工操作
	if (rawSource.includes("manual_add") || rawSource.includes("dashboard_manual_add")) {
		const detail = strategyKey ? `美股人工加仓 · 所属策略：${getFullName(strategyKey)}` : "美股人工加仓";
		return buildAttributionFromKey("manual_add", detail, strategyKey || "manual");
	}
	if (tradeType === "close" && (rawSource.includes("manual_close") || rawSource.includes("dashboard_manual"))) {
		const detail = strategyKey ? `美股人工平仓 · 所属策略：${getFullName(strategyKey)}` : "美股人工平仓";
		return buildAttributionFromKey("manual_close", detail, strategyKey || "manual");
	}
	if (rawSource.includes("manual_gtx")) {
		return buildAttributionFromKey("manual_gtx", "美股人工 Post-Only (GTX) 挂单", "manual");
	}
	if (rawSource.includes("manual") || rawPosSource.includes("manual") || rawPid.includes("manual")) {
		return buildAttributionFromKey("manual", "美股工作台人工下单", "manual");
	}

	const finalKey = strategyKey || "us_equity_other";
	const metaInfo = ATTRIBUTION_CATALOG[finalKey] || ATTRIBUTION_CATALOG.us_equity_other;
	return buildAttributionFromKey(finalKey, metaInfo.fullName, finalKey);
}
