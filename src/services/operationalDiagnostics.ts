export type DiagnosticCheck = {
  id: string; label: string; status: "ok" | "blocked" | "unknown" | "warning";
  message: string; recovery: string; observedAt?: string;
};
export type SafetyObservation = {
  observedAt?: string;
  mode?: string; tradingLoopsEnabled?: boolean; effectiveSafetyMode?: string;
  accountHalt?: { reason?: string; triggeredAt?: string; closeRequired?: boolean } | null;
  nativeProtectionFailure?: unknown;
  accountRisk?: { observedAt?: string | null; totalBalance?: number; lossLocked?: boolean; lossReasonCode?: string };
  dataQuality?: { ok?: boolean; lastProcessAgeMs?: number | null };
  scanner?: { isRunning?: boolean };
  tradingLoop?: {
    tradingLoopScheduled?: boolean; signalMonitorEnabled?: boolean; signalMonitorRunning?: boolean;
    signalMonitorConsumeTasksOnly?: boolean | null;
  };
  runtimeLoad?: { schedulers?: Record<string,{stopped?: boolean; lastFinishedAt?: string | null; lastError?: string | null; intervalMs?: number}> };
};

/** Observational projection only. Never used to authorize orders or clear a halt. */
export function buildOperationalDiagnostics(input: {
  observedAt?: number; consistent?: boolean;
  safety?: SafetyObservation; pendingOrders?: number; model?: { configured: boolean; retryAt: number; required: boolean; fallback?: string };
}, now = Date.now()) {
  const checks: DiagnosticCheck[] = [];
  const add = (id: string, label: string, status: DiagnosticCheck["status"], message: string, recovery: string, observedAt?: string) =>
    checks.push({ id, label, status, message, recovery, ...(observedAt ? {observedAt} : {}) });
  const s = input.safety;
  const observedAt = input.observedAt ?? now;
  const ageMs = now - observedAt;
  if (input.consistent === false || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 30000)
    add("observation", "诊断证据", "unknown", "查询期间状态变化、查询超时或运行模式与配置不一致", "等待状态稳定后刷新；不能将旧结果视为当前正常");
  if (!s) add("runtime", "运行状态", "unknown", "无法读取安全状态", "恢复状态查询后刷新；未知状态不能视为允许开仓");
  else {
    const monitors = ["account-safety","native-protection","order-recovery"].map(name=>({name,status:s.runtimeLoad?.schedulers?.[name]}));
    const stopped = monitors.filter(m=>m.status?.stopped === true || !!m.status?.lastError);
    const unverified = monitors.filter(m=>{
      const status=m.status, age=status?.lastFinishedAt ? now-Date.parse(status.lastFinishedAt) : NaN;
      return status?.stopped !== false || !Number.isFinite(status.intervalMs) || status.intervalMs! <= 0 ||
        status.lastError !== null || !Number.isFinite(age) || age < 0 || age > Math.max(30000,status.intervalMs! * 3);
    });
    add("risk_monitors", "风控与恢复调度", stopped.length ? "blocked" : unverified.length ? "unknown" : "ok",
      stopped.length ? `调度已停止或报错：${stopped.map(m=>m.name).join("、")}` : unverified.length ? `调度尚无近期完成证据：${unverified.map(m=>m.name).join("、")}` : "账户安全、原生保护和订单恢复调度近期有完成记录",
      "检查现有风控服务与执行日志；本页不会启动、停止或重置调度");
    add("trading_switch", "自动交易开关", s.tradingLoopsEnabled === true ? "ok" : s.tradingLoopsEnabled === false ? "blocked" : "unknown",
      s.tradingLoopsEnabled === true ? `自动调度已启用 · ${s.mode || "模式未知"}` : "自动调度未启用或状态未知", "在运行设置中核对自动交易开关与模式");
    const mode = s.effectiveSafetyMode;
    add("safety_mode", "账户安全状态", mode === "normal" && s.accountHalt === null && s.accountRisk?.lossLocked === false ? "ok" :
      mode === "pause_new_positions" || mode === "close_only" || !!s.accountHalt || s.accountRisk?.lossLocked === true ? "blocked" : "unknown",
      s.accountHalt?.reason || (s.accountRisk?.lossLocked ? s.accountRisk.lossReasonCode : undefined) || mode || "安全状态未知",
      "保持现有保护；按熔断原因完成对账和恢复核验，诊断页不解除熔断", s.accountHalt?.triggeredAt);
    const observedAt = s.accountRisk?.observedAt;
    const age = observedAt ? now - Date.parse(observedAt) : NaN;
    const fresh = Number.isFinite(age) && age >= 0 && age <= 30000 && Number.isFinite(s.accountRisk?.totalBalance);
    add("account_snapshot", "账户快照", fresh ? "ok" : "unknown", fresh ? "账户观察在 30 秒内" : "账户快照缺失或超过 30 秒",
      "检查交易所查询和风控协调器，等待新账户快照", observedAt || undefined);
    if (s.tradingLoopsEnabled && s.tradingLoop?.signalMonitorEnabled === true) {
      const requiredScannerConsumer = s.mode === "market_scanner";
      const ready = s.tradingLoop.signalMonitorRunning === true &&
        s.tradingLoop.signalMonitorConsumeTasksOnly === requiredScannerConsumer;
      add("signal_monitor", "信号与提醒监控", ready ? "ok" : "unknown",
        ready ? "信号监控与当前运行模式一致" : "信号监控未运行或与运行模式不一致",
        "在运行设置中核对信号触发与模式切换日志");
    }
    if (s.tradingLoopsEnabled && s.mode === "trading_loop") {
      const ready = s.tradingLoop?.tradingLoopScheduled === true && s.scanner?.isRunning === false;
      add("trade_runtime", "轮询调度", ready ? "ok" : "unknown",
        ready ? "轮询任务已安排" : "轮询任务未运行，或扫描器仍在运行",
        "在运行设置中核对模式和交易循环启动日志");
    }
    const marketAge = typeof s.dataQuality?.lastProcessAgeMs === "number" ? s.dataQuality.lastProcessAgeMs + Math.max(0, ageMs) : undefined;
    const marketFresh = s.scanner?.isRunning === true && typeof marketAge === "number" && Number.isFinite(marketAge) && marketAge >= 0 && marketAge < 120000;
    const scannerReady = marketFresh && s.dataQuality?.ok === true && s.tradingLoop?.tradingLoopScheduled !== true;
    if (s.mode !== "trading_loop") add("market_data", "扫描行情", scannerReady ? "ok" : "unknown",
      scannerReady ? "扫描行情与缓存观察正常" : "扫描未运行、行情过期、数据质量未通过或轮询仍在运行",
      "检查扫描器、REST/WS 连接与缓存时间；扫描停止不代表行情健康");
    add("native_protection", "保护异常记录", s.nativeProtectionFailure === null ? "ok" : s.nativeProtectionFailure ? "blocked" : "unknown",
      s.nativeProtectionFailure ? "存在原生保护异常记录" : "未发现已记录的保护异常（不代表逐仓实时验单通过）",
      "通过现有保护巡检和订单对账核验，不撤销保护单");
  }
  const pendingValid = Number.isSafeInteger(input.pendingOrders) && input.pendingOrders! >= 0;
  add("pending_orders", "订单恢复", !pendingValid ? "unknown" : input.pendingOrders! > 0 ? "blocked" : "ok",
    !pendingValid ? "待恢复订单状态未知" : `待恢复订单 ${input.pendingOrders} 笔`, "等待现有订单恢复流程完成；结果未知时不重复下单");
  const m = input.model;
  const modelValid = !!m && typeof m.configured === "boolean" && typeof m.required === "boolean" && Number.isSafeInteger(m.retryAt) && m.retryAt >= 0 && m.retryAt <= 8640000000000000;
  add("model", "量化模型", !modelValid ? "unknown" : m.configured && m.retryAt <= now ? "ok" : m.required && m.fallback !== "rules" ? "blocked" : "warning",
    !modelValid ? "模型状态读取失败或冷却证据无效" : !m.configured ? "模型凭证未配置" : m.retryAt > now ? `供应商冷却至 ${new Date(m.retryAt).toISOString()}` : "已配置，当前无供应商冷却；未发起付费探测",
    m?.fallback === "rules" ? "模型不可用时仍由现有规则回退与全部风控决定" : "检查模型配置和配额，等待冷却结束；成功调用不自动解除账户熔断");
  const state = s?.effectiveSafetyMode === "close_only" || s?.accountHalt?.closeRequired ? "close_only" :
    checks.some(c => c.status === "blocked") ? "blocked" : checks.some(c => c.status === "unknown") ? "unknown" :
    checks.some(c => c.status === "warning") ? "degraded" : "waiting_signal";
  const stamp = Number.isFinite(observedAt) ? observedAt : now;
  return { protocol: 1, observedAt: new Date(stamp).toISOString(), expiresAt: new Date(Math.min(stamp + 30000, now + 30000)).toISOString(),
    state, executionAuthorized: false as const, checks,
    note: "这是运行观察，不是下单授权。单笔交易仍须通过实时账户、持仓、盘口、预算、保护及提交前校验。" };
}
