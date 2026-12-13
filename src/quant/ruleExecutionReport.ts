import { randomUUID } from "node:crypto";
import type { Row } from "@libsql/client";
import { quantDb as db, initQuantStorage } from "./storage";
import { initRuleRegistry, ruleHash } from "./ruleRegistry";
import { quantEnvironment } from "./environment";
import { createPositionUid } from "../utils/positionProfiles";
import { createQuantExitPolicy } from "./exitPolicy";
import { ruleExecutionConfigHash } from "./ruleExecution";
import { inspectProtectionTimeline } from "./protectionTimeline";
import { inspectFundingEvidence } from "./fundingEvidence";
import { inspectPositionFundingEvidence } from "./positionFundingEvidence";

const parse = (value: unknown): any => JSON.parse(String(value));
const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-8);
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const limit = 10000;

/** Snapshot local exchange-reconciled evidence. This never places orders or grants trading authority. */
export async function reportRuleExecution(trialId: string) {
  await initRuleRegistry(); await initQuantStorage();
  const environment = quantEnvironment();
  const tx = await db.transaction("read");
  let trial: Row, version: any, orders: Row[], trades: Row[], fills: Row[], positions: Row[];
  let fundingPayments: Row[], fundingCheckpoint: Row | undefined, fundingVerification: Row | undefined;
  let rawFundingFills: Row[], positionFundingChecks: Row[], positionFundingProofs: Row[];
  let observedAt = Date.now(), protectionThroughRowid = 0;
  try {
    const row = (await tx.execute({ sql: "SELECT * FROM quant_rule_execution_trials WHERE id=? AND environment=?", args: [trialId, environment.id] })).rows[0];
    if (!row) throw new Error("执行验证不存在或不属于当前账户环境");
    trial = row;
    const registered = (await tx.execute({ sql: "SELECT payload FROM quant_rule_versions WHERE id=?", args: [trial.version_id] })).rows[0];
    version = parse(registered?.payload);
    if (trial.version_id !== `qrv_${ruleHash(version)}`) throw new Error("规则版本完整性校验失败");
    const read = async (sql: string, args: any[]) => {
      const rows = (await tx.execute({ sql: `${sql} LIMIT ${limit + 1}`, args })).rows;
      if (rows.length > limit) throw new Error("执行证据超过单次核验上限，不能截断后出具报告");
      return rows;
    };
    orders = await read("SELECT * FROM quant_order_intents WHERE environment=? AND symbol=? ORDER BY client_order_id", [environment.id, trial.symbol]);
    // One snapshot includes journal, immutable fill identifiers, aggregate trades and current exposure.
    trades = await read("SELECT * FROM trades WHERE symbol=? ORDER BY id", [trial.symbol]);
    fills = await read("SELECT * FROM quant_owned_fills WHERE environment=? AND contract=? ORDER BY timestamp,fill_id,position_uid", [environment.id, `${trial.symbol}_USDT`]);
    positions = await read("SELECT * FROM positions WHERE symbol=? ORDER BY position_uid", [trial.symbol]);
    rawFundingFills = await read("SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? ORDER BY contract,fill_id", [environment.id, `${trial.symbol}_USDT`]);
    positionFundingChecks = await read(`SELECT * FROM quant_position_funding_checks WHERE environment=? AND position_uid IN
      (SELECT position_uid FROM quant_exchange_fills WHERE environment=? AND contract=?) ORDER BY position_uid`,
      [environment.id, environment.id, `${trial.symbol}_USDT`]);
    positionFundingProofs = await read(`SELECT * FROM quant_position_funding_proofs WHERE id IN
      (SELECT proof_id FROM quant_position_funding_checks WHERE environment=? AND position_uid IN
        (SELECT position_uid FROM quant_exchange_fills WHERE environment=? AND contract=?)) ORDER BY id`,
      [environment.id, environment.id, `${trial.symbol}_USDT`]);
    fundingCheckpoint = (await tx.execute({ sql: "SELECT * FROM quant_funding_sync WHERE environment=?", args: [environment.id] })).rows[0];
    fundingVerification = (await tx.execute({ sql: "SELECT * FROM quant_funding_verifications WHERE environment=? ORDER BY through DESC,rowid DESC LIMIT 1", args: [environment.id] })).rows[0];
    // Include every account bill in the verification range; another symbol must not be assigned to this rule.
    if (fundingVerification) {
      const proof = parse(fundingVerification.payload);
      if (!Number.isSafeInteger(proof.from) || !Number.isSafeInteger(proof.through)) throw new Error("资金费查询凭据时间无效");
      fundingPayments = await read("SELECT * FROM quant_funding_payments WHERE environment=? AND timestamp BETWEEN ? AND ? ORDER BY bill_id", [environment.id, proof.from, proof.through]);
    } else fundingPayments = [];
    protectionThroughRowid = Number((await tx.execute("SELECT COALESCE(MAX(rowid),0) AS max_rowid FROM quant_protection_observations")).rows[0].max_rowid);
    if (!Number.isSafeInteger(protectionThroughRowid) || protectionThroughRowid < 0) throw new Error("保护巡检快照边界无效");
    // A funding sync can commit before the first SELECT establishes this read snapshot.
    observedAt = Date.now();

    await tx.commit();
  } finally { tx.close(); }

  const issues: string[] = [], missing: string[] = [], protectionMissing: string[] = [];
  const allocatedGroups = new Map<string, Row[]>();
  for (const row of fills!) if (row.allocation_method === 'full_pool_quantity') {
    const key = String(row.fill_id);
    allocatedGroups.set(key, [...(allocatedGroups.get(key) || []), row]);
  }
  for (const [id, rows] of allocatedGroups) {
    try {
      const parts = rows.map(row => parse(row.payload)), original = parts[0].allocation;
      if (rows.length < 2 || new Set(rows.map(row => row.position_uid)).size !== rows.length ||
          !finite(original.originalQuantity) || original.originalQuantity <= 0 ||
          !finite(original.originalFee) || !finite(original.originalRealizedPnl) ||
          parts.some(fill => fill.allocation.method !== 'full_pool_quantity' || !finite(fill.quantity) || fill.quantity <= 0 ||
            !finite(fill.fee) || !finite(fill.realizedPnl) ||
            !near(fill.allocation.originalQuantity, original.originalQuantity) ||
            !near(fill.allocation.originalFee, original.originalFee) ||
            !near(fill.allocation.originalRealizedPnl, original.originalRealizedPnl)) ||
          !near(parts.reduce((sum, fill) => sum + fill.quantity, 0), original.originalQuantity) ||
          !near(parts.reduce((sum, fill) => sum + fill.fee, 0), original.originalFee) ||
          !near(parts.reduce((sum, fill) => sum + fill.realizedPnl, 0), original.originalRealizedPnl))
        issues.push(`共享成交 ${id} 分配数量、费用或盈亏不守恒`);
    } catch { issues.push(`共享成交 ${id} 分配凭据损坏`); }
  }
  const protectionInputs: Array<{ positionUid: string; hash: string; rows: number }> = [];
  const contexts = new Map<string, any>();
  for (const order of orders!) {
    try { contexts.set(String(order.client_order_id), parse(order.context_json)); }
    catch { if (Date.parse(String(order.created_at)) >= Number(trial!.started_at)) issues.push(`委托 ${order.client_order_id} 上下文损坏`); }
  }
  const entries = orders!.filter(o => o.action === "open" && contexts.get(String(o.client_order_id))?.signal?.ruleVersion?.trialId === trialId);
  const outcomes: Array<{ positionUid: string; status: string; quantity: number; closedQuantity: number; fees: number; pnl: number | null; pnlBasis: string; protectionObserved: boolean; protectionParametersVerified: boolean; protection: Awaited<ReturnType<typeof inspectProtectionTimeline>> }> = [];
  const owned = new Set<string>();
  let pendingOrders = 0, unfilledOrders = 0;
  for (const entry of entries) {
    const context = contexts.get(String(entry.client_order_id)), signal = context.signal, ref = signal.ruleVersion;
    const problem = (reason: string) => issues.push(`${entry.client_order_id}: ${reason}`);
    const created = Date.parse(String(entry.created_at));
    if (entry.execution !== "testnet" || ref.versionId !== trial!.version_id || ref.revision !== 0 ||
        signal.ruleProfile !== "registered" || signal.symbol !== trial!.symbol || signal.strategy !== version.proposal.strategy ||
        !Number.isFinite(created) || created < Number(trial!.started_at) ||
        (trial!.stopped_at !== null && created > Number(trial!.stopped_at))) problem("版本、环境或委托时间归属不一致");
    if (!context.config || ruleExecutionConfigHash({ ...context.config, marginUsdt: version.config.marginUsdt, maxTradeLossUsdt: version.config.maxTradeLossUsdt }) !== ruleExecutionConfigHash(version.config) ||
        !(context.config.marginUsdt > 0 && context.config.marginUsdt <= version.config.marginUsdt) ||
        !(context.config.maxTradeLossUsdt > 0 && context.config.maxTradeLossUsdt <= version.config.maxTradeLossUsdt) ||
        context.leverage !== version.config.leverage ||
        ruleHash(context.exitRisk ?? null) !== ruleHash({ ...version.exitRisk, maxHoldingHours: Math.min(signal.maxHoldingHours, version.exitRisk.maxHoldingHours) })) problem("委托预算、实际杠杆或冻结退出风险与版本不一致");
    if (!["completed", "unfilled", "aborted"].includes(String(entry.status))) pendingOrders++;
    if (!entry.order_id) {
      if (entry.status === "completed") problem("已完成委托缺少交易所订单号");
      if (["aborted", "unfilled"].includes(String(entry.status))) unfilledOrders++;
      continue;
    }
    if (!["long", "short"].includes(signal.side)) { problem("仓位方向无效"); continue; }
    const uid = createPositionUid({ symbol: String(trial!.symbol), side: signal.side, riskProfile: "scalp", orderId: String(entry.order_id) });
    if (owned.has(uid)) { problem("多个开仓委托复用同一仓位"); continue; }
    owned.add(uid);
    const ownFills = fills!.filter(f => f.position_uid === uid), ownTrades = trades!.filter(t => t.position_uid === uid);
    if (["aborted", "unfilled"].includes(String(entry.status))) {
      unfilledOrders++;
      if (ownFills.length || ownTrades.some(t => Number(t.quantity) > 0)) problem("未成交状态与成交凭据矛盾");
      continue;
    }
    let decoded: Array<{ row: Row; fill: any }>;
    try { decoded = ownFills.map(row => ({ row, fill: parse(row.payload) })); }
    catch { problem("逐笔成交 JSON 损坏"); continue; }
    const open = decoded.filter(f => f.row.type === "open"), close = decoded.filter(f => f.row.type === "close");
    const buy = signal.side === "long" ? "buy" : "sell";
    if (!open.length || !close.length) missing.push(`${uid}: 尚未取得完整开平仓成交`);
    for (const { row, fill } of decoded) {
      if (!fill.id || !fill.orderId || fill.id !== row.fill_id || fill.orderId !== row.order_id || fill.contract !== row.contract ||
          fill.contract !== `${trial!.symbol}_USDT` || ![signal.side, "net"].includes(fill.positionSide) ||
          !["open", "close"].includes(String(row.type)) || fill.side !== (row.type === "open" ? buy : buy === "buy" ? "sell" : "buy") ||
          !finite(fill.quantity) || fill.quantity <= 0 || !finite(fill.price) || fill.price <= 0 || !finite(fill.fee) || fill.feeCurrency !== "USDT" ||
          !finite(fill.timestamp) || fill.timestamp !== row.timestamp || fill.timestamp < created - 60000 || fill.timestamp > observedAt ||
          (row.type === "open" && (row.order_id !== entry.order_id || row.pnl !== null)) ||
          (row.type === "close" && (row.pnl === null || !Number.isFinite(Number(row.pnl))))) problem("成交标识、数量、费用、时间或方向不可核验");
    }
    const quantity = open.reduce((n, f) => n + Number(f.fill.quantity), 0), closedQuantity = close.reduce((n, f) => n + Number(f.fill.quantity), 0);
    const openFee = open.reduce((n, f) => n + Number(f.fill.fee), 0);
    let expectedPolicy: unknown;
    try {
      const request = parse(entry.request_json);
      if (request.contract !== `${trial!.symbol}_USDT` || request.reduceOnly === true || !finite(request.size) ||
          Math.sign(request.size) !== (signal.side === "long" ? 1 : -1) || quantity > Math.abs(request.size) + 1e-9) problem("开仓成交超过请求数量或方向不一致");
      expectedPolicy = createQuantExitPolicy(signal, context.config, open.reduce((n, f) => n + f.fill.quantity * f.fill.price, 0) / quantity, context.leverage, context.exitRisk);
    } catch { problem("开仓请求或冻结退出参数不可重建"); }
    const orderGroups = new Map<string, typeof decoded>();
    for (const f of decoded) {
      const key = `${f.row.type}:${f.row.order_id}`;
      orderGroups.set(key, [...(orderGroups.get(key) || []), f]);
    }
    for (const [key, group] of orderGroups) {
      const matching = ownTrades.filter(t => `${t.type}:${t.order_id}` === key && t.status === "filled");
      const q = group.reduce((n, f) => n + f.fill.quantity, 0), price = group.reduce((n, f) => n + f.fill.quantity * f.fill.price, 0) / q;
      const fee = group.reduce((n, f) => n + f.fill.fee, 0) + (group[0].row.type === "close" ? openFee * q / quantity : 0);
      if (matching.length !== 1 || !near(Number(matching[0].quantity), q) || !near(Number(matching[0].price), price) ||
          !near(Number(matching[0].fee), fee) || !near(Number(matching[0].leverage), Number(context.leverage)) || matching[0].side !== signal.side ||
          (group[0].row.type === "close" && (matching[0].pnl === null || !near(Number(matching[0].pnl), group.reduce((n, f) => n + Number(f.row.pnl), 0))))) problem("订单汇总与逐笔数量、均价、费用、杠杆或盈亏不一致");
      // Realized PnL is optional on some exchanges; do not invent an independent verification when absent.
      if (group[0].row.type === "close") {
        if (group.some(f => !finite(f.fill.realizedPnl))) missing.push(`${uid}: 缺少交易所逐笔已实现盈亏`);
        else if (!near(group.reduce((n, f) => n + Number(f.row.pnl), 0), group.reduce((n, f) => n + f.fill.realizedPnl, 0) - fee)) problem("净盈亏未正确扣除双边实际费用");
      }
    }
    if (ownTrades.some(t => !orderGroups.has(`${t.type}:${t.order_id}`) || t.status !== "filled")) problem("交易汇总存在无逐笔凭据记录");
    const remaining = positions!.filter(p => p.position_uid === uid).reduce((n, p) => n + Math.abs(Number(p.quantity)), 0);
    if (closedQuantity > quantity + 1e-9 || !near(quantity - closedQuantity, remaining)) problem("成交净数量与当前仓位不一致");
    const related = orders!.filter(o => o.action === "close" && contexts.get(String(o.client_order_id))?.position?.position_uid === uid);
    pendingOrders += related.filter(o => !["completed", "unfilled", "aborted"].includes(String(o.status))).length;
    for (const order of related) {
      const matched = close.filter(f => f.row.order_id === order.order_id);
      if ((order.status === "completed" && !matched.length) || (["unfilled", "aborted"].includes(String(order.status)) && matched.length)) problem("平仓委托终态与成交凭据矛盾");
    }
    const first = Math.min(...open.map(f => Number(f.fill.timestamp))), last = Math.max(...close.map(f => Number(f.fill.timestamp)));
    if (close.some(f => Number(f.fill.timestamp) < first)) problem("平仓成交早于开仓成交");
    const protection = await inspectProtectionTimeline(db, { environment: environment.id, positionUid: uid, entryOrderId: String(entry.order_id),
      contract: `${trial!.symbol}_USDT`, side: signal.side, ruleVersion: ref, policy: expectedPolicy,
      from: first, to: remaining > 0 ? observedAt : last, observedAt }, protectionThroughRowid);
    const { protectionObserved, protectionParametersVerified } = protection;
    protectionInputs.push({ positionUid: uid, hash: protection.evidenceHash, rows: protection.evidenceRows });
    for (const issue of protection.issues) problem(issue);
    protectionMissing.push(...protection.missing.map(message => `${uid}: ${message}`));
    if (!protectionObserved) missing.push(`${uid}: 缺少持仓期间已查询生效且不松于冻结止损的原生保护记录`);
    else if (!protectionParametersVerified) missing.push(`${uid}: 旧保护观察未核验交易所触发参数，需要新的完整参数观察`);
    outcomes.push({ positionUid: uid, status: near(quantity, closedQuantity) && quantity > 0 && remaining === 0 ? "closed" : "open",
      pnlBasis: ownFills.some(f=>f.allocation_method==='full_pool_quantity') ? 'proportional_exchange_pool' : 'exchange_fills',
      quantity, closedQuantity, fees: openFee + close.reduce((n, f) => n + Number(f.fill.fee), 0),
      pnl: close.length ? close.reduce((n, f) => n + Number(f.row.pnl), 0) : null, protectionObserved, protectionParametersVerified, protection });
  }
  if (!entries.length) missing.push("尚无本试验的实际委托记录");
  if (pendingOrders) missing.push(`仍有 ${pendingOrders} 笔待核对委托`);
  if (!outcomes.some(p => p.status === "closed")) missing.push("尚无完整平仓样本");
  if (outcomes.some(p => p.status !== "closed")) missing.push("仍有未完成生命周期的仓位");
  const ledgerStatus = issues.length ? "inconsistent" : missing.length ? "incomplete" : "ledger_consistent";
  missing.push(...protectionMissing);
  const fundingFills = fills!.filter(f => owned.has(String(f.position_uid)));
  const funding = inspectFundingEvidence({ environment: environment.id, contract: `${trial!.symbol}_USDT`,
    from: fundingFills.length ? Math.min(...fundingFills.map(f => Number(f.timestamp))) : Number(trial!.started_at),
    to: outcomes.some(p => p.status !== "closed") ? observedAt : fundingFills.length ? Math.max(...fundingFills.map(f => Number(f.timestamp))) : observedAt,
    observedAt, checkpoint: fundingCheckpoint, verification: fundingVerification, payments: fundingPayments! });
  issues.push(...funding.issues); missing.push(...funding.missing);
  const positionCosts = outcomes.map(outcome => {
    const checkpoint = positionFundingChecks!.find(row => row.position_uid === outcome.positionUid);
    const proof = positionFundingProofs!.find(row => row.id === checkpoint?.proof_id);
    const evidence = inspectPositionFundingEvidence({ environment: environment.id, positionUid: outcome.positionUid, observedAt,
      checkpoint, proof, fills: rawFundingFills!.filter(row => row.position_uid === outcome.positionUid),
      positions: positions!.filter(row => row.position_uid === outcome.positionUid) });
    if (evidence.verified && (outcome.status !== "closed" || outcome.pnlBasis !== "exchange_fills" ||
        !near(evidence.result!.netPnlBeforeFunding, Number(outcome.pnl)) || !near(evidence.result!.tradingFee, outcome.fees))) {
      evidence.verified = false;
      evidence.issues.push("仓位资金费凭据与规则执行报告的退出状态、费用或成交净盈亏不一致");
    }
    issues.push(...evidence.issues.map(message => `${outcome.positionUid}: ${message}`));
    missing.push(...evidence.missing.map(message => `${outcome.positionUid}: ${message}`));
    return { positionUid: outcome.positionUid, ...evidence };
  });
  const costsComplete = outcomes.length > 0 && pendingOrders === 0 && issues.length === 0 &&
    outcomes.every(outcome => outcome.status === "closed") && positionCosts.every(cost => cost.verified);
  if (!costsComplete) missing.push("仓位资金费归属或执行账本尚未完整核验，完整成本净盈亏暂不可计算");
  const positionFunding = { complete: costsComplete, verifiedPositions: positionCosts.filter(cost => cost.verified).length,
    netFundingUsdt: costsComplete ? positionCosts.reduce((sum, cost) => sum + cost.result!.fundingFee, 0) : null, positions: positionCosts };
  const netPnlAfterFunding = costsComplete ? positionCosts.reduce((sum, cost) => sum + cost.result!.netPnlAfterFunding, 0) : null;
  const report = {
    protocol: 6, protectionThroughRowid, trialId, versionId: String(trial!.version_id), environment: environment.id, observedAt,
    trialRevision: Number(trial!.revision), trialStatus: String(trial!.status),
    inputHash: ruleHash({ trial: trial!, version, orders: orders!, trades: trades!, fills: fills!, positions: positions!, protectionInputs,
      fundingCheckpoint: fundingCheckpoint ?? null, fundingVerification: fundingVerification ?? null, fundingPayments: fundingPayments!,
      rawFundingFills: rawFundingFills!, positionFundingChecks: positionFundingChecks!, positionFundingProofs: positionFundingProofs! }),
    status: issues.length ? "inconsistent" : missing.length ? "incomplete" : "ledger_consistent",
    eligibleForLive: false, entries: entries.length, pendingOrders, unfilledOrders, closedPositions: outcomes.filter(p => p.status === "closed").length,
    fees: outcomes.reduce((n, p) => n + p.fees, 0), realizedPnl: outcomes.reduce((n, p) => n + (p.pnl ?? 0), 0),
    ledgerStatus, funding, positionFunding, netPnlAfterFunding, outcomes, issues: [...new Set(issues)], missing: [...new Set(missing)],
    limitations: ["本报告核验当前账户本地已对账证据；没有重新查询交易所，不能单凭本地记录证明真实测试网验收",
      "共享全平成交按全平前各逻辑仓数量分配费用和交易所盈亏，outcomes.pnlBasis 标明该口径；分配记录不是交易所分别执行的策略订单",
      "巡检覆盖核验每次完整参数、失败、30秒最大缺口和15秒单次耗时；定时查询不能证明观察间隔内持续生效，也不能替代真实止损触发、执行延迟及滑点验收",
      "成交盈亏含开平仓实际费用；账户及同合约资金费仅按查询窗口列示。仓位成本另按已归属的交易所仓位费用凭据核对，不能按账单入账时间分配。未完整核验时含资金费净盈亏为空；成本核验不是正式盘晋升授权"],
  };
  const id = randomUUID();
  await db.execute({ sql: "INSERT INTO quant_rule_execution_reports(id,trial_id,payload,created_at) VALUES(?,?,?,?)", args: [id, trialId, JSON.stringify(report), observedAt] });
  return { report: { id, ...report } };
}
