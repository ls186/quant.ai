import { replayRiskConfigTimeline, RISK_CONFIG_EVENT } from "./riskConfigTimeline";
import { createHash } from "node:crypto";
import { holdingCapital } from "./holdingCapital";
import { readRiskDecisionObservation, isRiskResolutionEvidence, type RiskDecisionObservation } from "./riskObservation";

/** Offline evidence only. Do not import storage, runtime config, or exchange clients here. */
export type EvidenceRow = Record<string, unknown>;
export interface HoldingEvidence {
  fills: EvidenceRow[];
  trades: EvidenceRow[];
  events: EvidenceRow[];
  orders: EvidenceRow[];
  positions: EvidenceRow[];
  exitRequests: EvidenceRow[];
  protections: EvidenceRow[];
  actions: EvidenceRow[];
  missingTables: string[];
}
export interface HoldingWindow { from: number; to: number; environment?: string; strategy?: string; strategyVersion?: string; exitCategory?: string }
export type ExitCategory = "strategy_stop" | "risk_stop" | "soft_stop" | "trailing_stop" | "partial_profit" |
  "take_profit" | "max_holding" | "rollback" | "native_protection" | "external_close" | "account_exit" |
  "manual" | "structure_exit" | "dynamic_reduce" | "unknown";
export const evidenceHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function object(value: unknown): EvidenceRow {
  if (typeof value === "string") { try { return object(JSON.parse(value)); } catch { return {}; } }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as EvidenceRow : {};
}
const text = (v: unknown): string | null => typeof v === "string" && /^[\w:./-]{1,200}$/.test(v) ? v : null;
const number = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const numeric = (v: unknown) => typeof v === "string" && v.trim() !== "" ? number(Number(v)) : number(v);
export function evidenceTime(v: unknown): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? v : null;
  // Reject host-local ambiguous timestamps; SQLite CURRENT_TIMESTAMP is explicitly UTC.
  if (typeof v !== "string") return null;
  const value = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? v.replace(" ", "T") + "Z" : v;
  if (!/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const ms = Date.parse(value); return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}
const env = (v: unknown): string | null => {
  const id = typeof v === "string" ? v : object(v).id;
  return typeof id === "string" && /^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(id) ? id : null;
};
const key = (...values: unknown[]) => JSON.stringify(values);
function indexBy<T>(rows: T[], identify: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) { const id = identify(row); const bucket = map.get(id) ?? []; bucket.push(row); map.set(id, bucket); }
  return map;
}
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-12, Math.max(Math.abs(a), Math.abs(b)) * 1e-8);

/** Exact reason aliases only: prose and generic exchange reconciliation are not inferred stops. */
export function classifyExit(reason: unknown, source?: unknown): ExitCategory {
  const aliases: Record<string, ExitCategory> = {
    risk_stop: "risk_stop", quant_risk_stop: "risk_stop", quant_stop_loss: "strategy_stop",
    protective_stop: "soft_stop", trailing_stop: "trailing_stop", partial_profit: "partial_profit",
    partial_take_profit: "partial_profit", take_profit: "take_profit", quant_take_profit: "take_profit", validation_net_profit: "take_profit",
    max_holding: "max_holding", quant_max_holding: "max_holding",
    post_fill_slippage_rollback: "rollback", native_stop: "native_protection",
    native_stop_triggered: "native_protection", native_take_profit: "take_profit", exchange_close: "external_close",
    account_stop_loss: "account_exit", account_take_profit: "account_exit", account_drawdown: "account_exit",
    account_halt: "account_exit", manual_close: "manual", scalp_15m_reversal: "structure_exit",
    dynamic_reduce: "dynamic_reduce",
  };
  if (reason === "stop_loss") return source === "quant_exit_policy" ? "strategy_stop" : "unknown";
  return typeof reason === "string" ? aliases[reason] ?? "unknown" : "unknown";
}
interface Fill {
  id: string; orderId: string; type: "open" | "close"; quantity: number; fee: number | null;
  grossPnl: number | null; at: number; price: number | null; basis: "owned_fills" | "aggregate_trades";
  side: "long" | "short" | null;
}
interface Group {
  environment: string | null; uid: string; symbol: string | null;
  fills: Fill[]; issues: Set<string>; metadata: EvidenceRow[];
}
export interface HoldingExit {
  orderId: string; at: number; lastFillAt: number; quantity: number; category: ExitCategory;
  evidence: "event" | "order_context" | "none"; reasonCode: string | null;
  intentPreparedAt: number | null; decisionAt: number | null; submittedAt: number | null;
  evaluationObservedAt: number | null;
  riskObservation: RiskDecisionObservation | null;
}

export function buildHoldingDiagnostics(input: HoldingEvidence, window: HoldingWindow) {
  if (![window.from, window.to].every(n => Number.isSafeInteger(n) && n > 0) || window.from >= window.to)
    throw new Error("持仓统计窗口无效，要求 from < to 且为毫秒时间戳");
  if (window.environment !== undefined && !env(window.environment)) throw new Error("环境标识无效");
  const groups = new Map<string, Group>();
  const problems: Record<string, number> = {};
  const problem = (code: string) => { problems[code] = (problems[code] || 0) + 1; };
  const group = (environment: string | null, uid: string, symbol: string | null) => {
    const id = key(environment, uid);
    if (!groups.has(id)) groups.set(id, { environment, uid, symbol, fills: [], issues: new Set(), metadata: [] });
    const g = groups.get(id)!;
    if (g.symbol && symbol && g.symbol !== symbol) g.issues.add("symbol_conflict");
    g.symbol ??= symbol; return g;
  };
  const events = input.events.filter(row => (evidenceTime(row.created_at) ?? Infinity) < window.to)
    .map(row => ({ row, payload: object(row.payload) }));
  const orders = input.orders.filter(row => (evidenceTime(row.created_at) ?? Infinity) < window.to)
    .map(row => ({ row, context: object(row.context_json) }));
  const eventsByPosition = indexBy(events, e => key(env(e.payload.environment), e.payload.positionUid));
  const ordersById = indexBy(orders, o => key(env(o.row.environment), o.row.symbol, o.row.order_id));
  const entryResultsByUid = indexBy(events, e => String(object(e.payload.result).positionUid));
  const journalEnvironments = indexBy(orders, o => key(o.row.symbol, o.row.order_id));
  const fillEnvironments = indexBy(input.fills, f => key(String(f.contract).replace(/_USDT$/,""),f.order_id));
  const protectionsByPosition = indexBy(input.protections, p => key(env(p.environment), p.position_uid));
  const requestsByPosition = indexBy(input.exitRequests, p => key(env(p.environment), p.position_uid));
  const actionsByUid = indexBy(input.actions, a => String(a.position_uid));
  const ownedUids = new Map<string, Set<string>>();
  const remember = (uid: string, environment: string) => {
    if (!ownedUids.has(uid)) ownedUids.set(uid, new Set());
    ownedUids.get(uid)!.add(environment);
  };
  for (const row of input.fills) {
    const environment = env(row.environment), uid = text(row.position_uid);
    if (environment && uid) remember(uid, environment);
  }
  for (const { payload } of events) {
    const environment = env(payload.environment), uid = text(payload.positionUid);
    if (environment && uid) remember(uid, environment);
  }
  for (const { row, context } of orders) {
    const environment = env(row.environment), uid = text(object(context.position).position_uid);
    if (environment && uid) remember(uid, environment);
  }
  const seen = new Map<string, string>();
  const allocations = new Map<string, Array<{ row: EvidenceRow; fill: EvidenceRow; group: Group }>>();
  const dedup = (id: string, content: unknown, g: Group) => {
    const digest = evidenceHash(content), previous = seen.get(id);
    if (previous) { if (previous !== digest) g.issues.add("conflicting_duplicate"); return false; }
    seen.set(id, digest); return true;
  };
  for (const row of input.fills) {
    const environment = env(row.environment), uid = text(row.position_uid), fill = object(row.payload);
    if (!environment || !uid) { problem("fill_identity_missing"); continue; }
    const g = group(environment, uid, text(row.contract)?.replace(/_USDT$/, "") ?? null);
    const at = evidenceTime(row.timestamp), quantity = number(fill.quantity), id = text(row.fill_id), orderId = text(row.order_id);
    if (!at || !quantity || quantity <= 0 || !(number(fill.price)! > 0) || !["long", "short", "net"].includes(String(fill.positionSide)) ||
        !["buy", "sell"].includes(String(fill.side)) || !id || !orderId || !["open", "close"].includes(String(row.type)) ||
        fill.id !== row.fill_id || fill.orderId !== row.order_id || fill.contract !== row.contract || fill.timestamp !== row.timestamp) {
      g.issues.add("invalid_fill"); continue;
    }
    if (!dedup(key("fill", environment, row.contract, id, uid), row, g)) continue;
    const allocationKey = key(environment, row.contract, id);
    const allocationRows = allocations.get(allocationKey) ?? [];
    allocationRows.push({ row, fill, group: g }); allocations.set(allocationKey, allocationRows);
    const fee = fill.feeCurrency === "USDT" ? number(fill.fee) : null;
    if (fee === null) g.issues.add("fee_missing_or_non_usdt");
    g.fills.push({ id, orderId, type: row.type as Fill["type"], quantity, at, fee,
      grossPnl: number(fill.realizedPnl), price: number(fill.price), basis: "owned_fills",
      side: fill.positionSide === "long" || fill.positionSide === "short" ? fill.positionSide :
        fill.side === "buy" ? row.type === "open" ? "long" : "short" : fill.side === "sell" ? row.type === "open" ? "short" : "long" : null });
  }
  for (const rows of allocations.values()) {
    const proof = object(rows[0].fill.allocation);
    if (rows.length === 1 && !Object.keys(proof).length) continue;
    const quantity = number(proof.originalQuantity), fee = number(proof.originalFee), pnl = number(proof.originalRealizedPnl);
    if (proof.method !== "full_pool_quantity" || quantity === null || quantity <= 0 || fee === null || pnl === null ||
      rows.some(r => evidenceHash(object(r.fill.allocation)) !== evidenceHash(proof)) ||
      !near(rows.reduce((n, r) => n + (number(r.fill.quantity) ?? NaN), 0), quantity) ||
      !near(rows.reduce((n, r) => n + (number(r.fill.fee) ?? NaN), 0), fee) ||
      !near(rows.reduce((n, r) => n + (number(r.fill.realizedPnl) ?? NaN), 0), pnl))
      for (const r of rows) r.group.issues.add("shared_fill_allocation_unverified");
  }
  // Aggregate trades are a fallback per whole lifecycle, never added to the immutable fill ledger.
  const aggregateSeen = new Map<string, string>();
  for (const row of input.trades) {
    if (row.status !== "filled") { problem("unfilled_aggregate_excluded"); continue; }
    const uid = text(row.position_uid);
    if (!uid) { problem("legacy_trade_without_position_uid"); continue; }
    const candidates = ownedUids.get(uid);
    const environment = candidates?.size === 1 ? [...candidates][0] : null;
    const g = group(environment, uid, text(row.symbol));
    if (candidates && candidates.size > 1) g.issues.add("aggregate_environment_ambiguous");
    if (g.fills.some(f => f.basis === "owned_fills")) {
      const sameOrder = g.fills.filter(f => f.type === row.type && f.orderId === row.order_id);
      const quantity = numeric(row.quantity);
      if (quantity === null || !near(sameOrder.reduce((sum, f) => sum + f.quantity, 0), quantity))
        g.issues.add("aggregate_fill_quantity_mismatch");
      continue;
    }
    const at = evidenceTime(row.timestamp), quantity = numeric(row.quantity), orderId = text(row.order_id);
    if (!at || !quantity || quantity <= 0 || !orderId || !["open", "close"].includes(String(row.type))) {
      g.issues.add("invalid_aggregate_trade"); continue;
    }
    const id = key(environment, uid, row.symbol, row.type, orderId);
    const digest = evidenceHash([at, quantity, row.price, row.fee, row.pnl]);
    if (aggregateSeen.has(id)) {
      if (aggregateSeen.get(id) !== digest) g.issues.add("conflicting_aggregate_order");
      continue;
    }
    aggregateSeen.set(id, digest);
    const fee = numeric(row.fee);
    if (fee === null) g.issues.add("fee_missing_or_non_usdt");
    g.issues.add("aggregate_only_no_fill_completeness_proof");
    if (!environment) g.issues.add("environment_unknown");
    g.fills.push({ id: String(row.id), orderId, at, quantity, fee, type: row.type as Fill["type"],
      grossPnl: null, price: numeric(row.price), basis: "aggregate_trades",
      side: row.side === "long" || row.side === "short" ? row.side : null });
  }
  // Include positions without fills as incomplete evidence, not silently absent from the report.
  for (const row of input.positions) {
    if ((evidenceTime(row.opened_at) ?? 0) >= window.to) continue;
    const uid = text(row.position_uid); if (!uid) { problem("position_identity_missing"); continue; }
    const note = object(object(row.intent_note).multiQuant);
    const candidates = ownedUids.get(uid);
    const environment = env(note.environment) ?? (candidates?.size === 1 ? [...candidates][0] : null);
    const g = group(environment, uid, text(row.symbol)); g.metadata.push(row);
  }
  const lifecycles = [...groups.values()].map(g => {
    const fills = g.fills.filter(f => f.at < window.to).sort((a, b) => a.at - b.at ||
      (a.type === b.type ? a.id.localeCompare(b.id) : a.type === "open" ? -1 : 1));
    if (!fills.length && !g.metadata.length) return null;
    const opens = fills.filter(f => f.type === "open"), closes = fills.filter(f => f.type === "close");
    const sides = new Set(fills.map(f => f.side).filter(Boolean));
    if (sides.size > 1) g.issues.add("position_side_conflict");
    const openedAt = opens[0]?.at ?? null;
    let balance = 0, closedAt: number | null = null;
    const openQuantity = opens.reduce((sum, f) => sum + f.quantity, 0);
    for (const fill of fills) {
      if (fill.type === "open") {
        if (closedAt !== null) { g.issues.add("position_uid_reused_after_flat"); closedAt = null; }
        balance += fill.quantity;
      } else {
        balance -= fill.quantity;
        if (balance < 0 && !near(balance, 0)) g.issues.add("close_exceeds_recorded_open");
        if (opens.length && near(balance, 0)) { balance = 0; closedAt = fill.at; }
      }
    }
    if (!opens.length) g.issues.add("opening_evidence_missing");
    // Current positions cannot be used to judge a historical --to snapshot.
    const latestEvidenceAt = g.fills.reduce((max, f) => Math.max(max, f.at), 0);
    const localRows = g.metadata.filter(p => numeric(p.quantity) !== null);
    if (latestEvidenceAt < window.to && g.metadata.length && localRows.some(p => !near(Math.abs(numeric(p.quantity)!), Math.abs(balance))))
      g.issues.add("current_position_quantity_differs_from_ledger");
    const validStructure = !["invalid_fill", "invalid_aggregate_trade", "conflicting_duplicate", "symbol_conflict",
      "position_uid_reused_after_flat", "close_exceeds_recorded_open", "opening_evidence_missing", "conflicting_aggregate_order",
      "position_side_conflict", "shared_fill_allocation_unverified", "aggregate_fill_quantity_mismatch"].some(i => g.issues.has(i));
    const status = !validStructure ? "incomplete" : closedAt !== null && near(balance, 0) ? "closed" : "open";
    if (closedAt !== null && closedAt < window.from) return null;
    const selectedEvents = g.environment ? eventsByPosition.get(key(g.environment, g.uid)) ?? [] : [];
    const contextFor = (orderId: string) => (g.environment ? ordersById.get(key(g.environment, g.symbol, orderId)) ?? [] : []).filter(o =>
      (object(o.context.position).position_uid === g.uid || opens.some(f => f.orderId === orderId)));
    const exitGroups = new Map<string, Fill[]>();
    for (const fill of closes) { const list = exitGroups.get(fill.orderId) ?? []; list.push(fill); exitGroups.set(fill.orderId, list); }
    const exits: HoldingExit[] = [...exitGroups].map(([orderId, own]) => {
      const ev = selectedEvents.filter(e => e.payload.orderId === orderId && ["closed", "reduced"].includes(String(e.row.status)));
      const ord = contextFor(orderId);
      const contexts = [...ev.map(e => object(e.payload.exitContext)), ...ord.map(o => object(o.context.exitContext))]
        .filter(c => typeof c.reason === "string");
      let category: ExitCategory = "unknown", reasonCode: string | null = null;
      if (new Set(contexts.map(c => key(c.reason, c.source))).size > 1) g.issues.add("exit_reason_conflict");
      else if (contexts.length) {
        const ctx = contexts[0];
        // Frozen quant stop records carry the trigger source in metadata in current implementations.
        const metadata = object(ctx.metadata);
        category = classifyExit(ctx.reason, ctx.source);
        if (ctx.reason === "stop_loss" && (metadata.triggerSource === "quant_exit_policy" ||
          (ctx.source === "stop_loss_monitor" && metadata.riskLevel === "量化冻结退出"))) category = "strategy_stop";
        reasonCode = category === "unknown" ? null : text(ctx.reason);
      }
      const prepared = ord.map(o => evidenceTime(o.row.created_at)).filter((n): n is number => n !== null);
      const recorded = contexts.filter(c => c.riskObservation !== undefined).map(c => readRiskDecisionObservation(c.riskObservation));
      if (recorded.some(o => o === null || o.position.positionUid !== g.uid)) g.issues.add("risk_observation_invalid");
      const observations = recorded.filter((o): o is RiskDecisionObservation => !!o && o.position.positionUid === g.uid);
      const uniqueDigests = new Set(observations.map(o => o.digest));
      if (uniqueDigests.size > 1) g.issues.add("risk_observation_conflict");
      const riskObservation = uniqueDigests.size === 1 && observations.length === recorded.length ? observations[0] : null;
      return { orderId, at: own[0].at, lastFillAt: own.at(-1)!.at, quantity: own.reduce((sum, f) => sum + f.quantity, 0), category, reasonCode,
        evidence: contexts.length ? ev.some(e => object(e.payload.exitContext).reason) ? "event" : "order_context" : "none",
        intentPreparedAt: prepared.length ? Math.min(...prepared) : null,
        decisionAt: null, submittedAt: null, evaluationObservedAt: riskObservation?.observedAt ?? null, riskObservation };
    });
    exits.sort((a, b) => a.lastFillAt - b.lastFillAt || a.orderId.localeCompare(b.orderId));
    const entryContexts = opens.flatMap(f => contextFor(f.orderId)).map(o => o.context);
    const openingOrderIds=[...new Set(opens.map(f=>f.orderId))];
    const capital=holdingCapital({environment:g.environment,positionUid:g.uid,symbol:g.symbol,
      side:sides.size===1?[...sides][0]:null,validStructure,opens,
      orders:openingOrderIds.flatMap(contextFor),events:entryResultsByUid.get(g.uid)??[],
      ambiguousOrderIds:new Set(openingOrderIds.filter(orderId=>new Set([
        ...(journalEnvironments.get(key(g.symbol,orderId))??[]).map(o=>env(o.row.environment)),
        ...(fillEnvironments.get(key(g.symbol,orderId))??[]).map(f=>env(f.environment))]).size!==1))});
    const entryProtectionObservations = [...new Set(opens.map(f => f.orderId))].flatMap(orderId => contextFor(orderId)
      .filter(o => isRiskResolutionEvidence(o.context.initialProtection))
      .map(o => ({ orderId, resolution: structuredClone(o.context.initialProtection) })));
    const strategyCandidates = [...entryContexts.map(c => text(object(c.signal).strategy)), ...selectedEvents.filter(e => e.row.status !== RISK_CONFIG_EVENT).map(e => text(e.row.strategy))].filter(Boolean);
    const strategy = new Set(strategyCandidates).size === 1 ? strategyCandidates[0] : null;
    const signal = object(entryContexts[0]?.signal);
    const missingFeeCount = fills.filter(f => f.fee === null).length;
    const knownFeeUsdt = fills.reduce((sum, f) => sum + (f.fee ?? 0), 0);
    const gross = closes.length && closes.every(f => f.grossPnl !== null) ? closes.reduce((sum, f) => sum + f.grossPnl!, 0) : null;
    const fees = missingFeeCount ? null : knownFeeUsdt;
    const scope = openedAt === null ? "opening_unknown" : openedAt < window.from ? "left_censored" : "within_window";
    const protections = (protectionsByPosition.get(key(g.environment, g.uid)) ?? []).filter(p =>
      (evidenceTime(p.observed_at) ?? Infinity) < window.to);
    const requests = (requestsByPosition.get(key(g.environment, g.uid)) ?? []).filter(p =>
      (evidenceTime(p.created_at) ?? Infinity) < window.to);
    const actions = (actionsByUid.get(g.uid) ?? []).filter(a => ownedUids.get(g.uid)?.size === 1 &&
      ownedUids.get(g.uid)?.has(g.environment!) && (evidenceTime(a.created_at) ?? Infinity) < window.to);
    return { environment: g.environment, positionUid: g.uid, symbol: g.symbol, strategy,
      side: sides.size === 1 ? [...sides][0] : null,
      strategyVersion: numeric(signal.version), ruleVersionId: text(object(signal.ruleVersion).versionId),
      entryProtectionObservations, capital,
      riskConfigurationHistory: replayRiskConfigTimeline(selectedEvents.map(e => e.row), g.environment, g.uid, openedAt,
        status === "closed" && closedAt !== null ? Math.min(window.to, closedAt) : window.to),
      evidenceBasis: fills.some(f => f.basis === "owned_fills") ? "owned_fills" : "aggregate_trades",
      status, scope, openedAt, firstReductionAt: closes[0]?.at ?? null, closedAt: status === "closed" ? closedAt : null,
      holdingMs: status === "closed" && openedAt !== null ? closedAt! - openedAt : null,
      openedQuantity: openQuantity, closedQuantity: closes.reduce((sum, f) => sum + f.quantity, 0), remainingQuantity: balance,
      feeUsdt: fees, knownFeeUsdt, missingFeeCount, realizedGrossPnlUsdt: gross,
      realizedNetBeforeFundingUsdt: status === "closed" && gross !== null && fees !== null ? gross - fees : null,
      fundingUsdt: null, netAfterFundingUsdt: null,
      exits, protectionObservationCount: protections.length, persistentExitRequestCount: requests.length,
      uniquelyLinkedActionCount: actions.length,
      issues: [...g.issues].sort(),
    };
  }).filter((g): g is NonNullable<typeof g> => g !== null && (!window.environment || g.environment === window.environment) &&
      (!window.strategy || g.strategy === window.strategy) &&
      (!window.strategyVersion || String(g.strategyVersion) === window.strategyVersion) &&
      (!window.exitCategory || g.exits.some(e => e.category === window.exitCategory)))
    .sort((a, b) => key(a.environment, a.positionUid).localeCompare(key(b.environment, b.positionUid)));
  const summaries = [...new Set(lifecycles.map(g => g.environment))].sort().map(environment => {
    const rows = lifecycles.filter(g => g.environment === environment);
    // A verified identity + fill ledger is needed for the headline distribution. Legacy results remain visible separately.
    const complete = rows.filter(g => g.status === "closed" && g.scope === "within_window" &&
      g.environment !== null && g.evidenceBasis === "owned_fills" && !g.issues.some(i => i !== "fee_missing_or_non_usdt"));
    const durations = complete.map(g => g.holdingMs!).sort((a, b) => a - b);
    const percentile = (q: number) => {
      if (!durations.length) return null;
      const index = (durations.length - 1) * q, lower = Math.floor(index), upper = Math.ceil(index);
      return durations[lower] + (durations[upper] - durations[lower]) * (index - lower);
    };
    const exitReasons: Record<string, number> = {};
    for (const g of complete) { const reason = g.exits.at(-1)?.category ?? "unknown"; exitReasons[reason] = (exitReasons[reason] ?? 0) + 1; }
    const closed = rows.filter(g => g.status === "closed");
    const unknown = rows.flatMap(g => g.exits).filter(e => e.category === "unknown").length;
    const exitCount = rows.reduce((sum, g) => sum + g.exits.length, 0);
    return { environment, lifecycleCount: rows.length, completeFillLifecycleCount: complete.length,
      legacyClosedCount: closed.filter(g => g.evidenceBasis === "aggregate_trades").length,
      openCount: rows.filter(g => g.status === "open").length, incompleteCount: rows.filter(g => g.status === "incomplete").length,
      leftCensoredCount: rows.filter(g => g.scope === "left_censored").length,
      p10HoldingMs: percentile(0.1), medianHoldingMs: percentile(0.5), p90HoldingMs: percentile(0.9),
      shortHoldingShares: [60000, 300000, 900000].map(thresholdMs => ({ thresholdMs,
        count: durations.filter(n => n < thresholdMs).length, denominator: durations.length,
        share: durations.length ? durations.filter(n => n < thresholdMs).length / durations.length : null })),
      finalExitReasons: exitReasons, exitOrderCount: exitCount, unknownExitOrderCount: unknown,
      unknownExitShare: exitCount ? unknown / exitCount : null,
      missingFeeLifecycleCount: rows.filter(g => g.missingFeeCount > 0).length };
  });
  return { protocol: 1, window, sourceDigest: evidenceHash(input), lifecycles, summaries, excludedEvidence: problems,
    limitations: ["离线账本诊断，不证明当前运行实例或交易所状态", "窗口为 [from,to)，未完成与跨窗口持仓不进入完整持仓时长分母",
      "聚合交易仅作旧数据参考，不与逐笔成交相加", "不推断资金费归属，净收益仅在完整费用已知时显示资金费前值",
      "委托创建时间不等于决策或提交时间；缺失时间保持 null", "通用动作审计与保护观察不证明已成交退出原因"],
    missingTables: [...input.missingTables].sort(), actionAuditRowsRead: input.actions.length };
}
