export type DiagnosticCheck = {
  id: string; label: string; status: "ok" | "blocked" | "unknown" | "warning";
  message: string; recovery: string; observedAt?: string;
};

export type OperationalTelemetry = {
  elP95Ms: number | null;
  elMaxMs: number | null;
  elWindowSeconds: number | null;
  elLifetimeMaxMs: number | null;
  elLifetimePeakAt: string | null;
  elMeanMs: number | null;
  rssMb: number | null;
  heapUsedMb: number | null;
  uptimeSeconds: number | null;
  restOk: number;
  restFailures: number;
  restErrorRatePct: number | null;
  commit: string | null;
  builtAt: string | null;
  startedAt: string | null;
};

export type OperationalPerformance = {
  trades: number;
  wins: number;
  winRatePct: number | null;
  netPnlUsdt: number | null;
  feesUsdt: number | null;
  profitFactor: number | null;
  grossPnlUsdt?: number | null;
  netBeforeFundingUsdt?: number | null;
  fundingUsdt?: number | null;
  recordedFeesUsdt?: number | null;
  verifiedTrades?: number;
  verifiedNetSubtotalUsdt?: number | null;
  beforeFundingTrades?: number;
  beforeFundingSubtotalUsdt?: number | null;
  pendingTrades?: number;
  oldestUnverifiedFundingMs?: number | null;
  issues?: Record<string, number>;
  unavailable?: boolean;
};

export type TimingSummary = { count: number; p50Ms: number; p95Ms: number; maxMs: number };
export type OperationalFunnel = {
  evaluated: number;
  executed: number;
  blocked: number;
  topBlockReason: string | null;
  signals?: number;
  placed?: number;
  filled?: number;
  pending?: number;
  rejected?: number;
  expired?: number;
  errors?: number;
  unavailable?: boolean;
  timings?: Partial<Record<"model" | "cycle" | "signal" | "submission" | "confirmation" | "result" | "entry" | "recheck" | "intake", TimingSummary>>;
};

export type OperationalChannelSummary = {
  id: string;
  label: string;
  enabled: boolean;
  mode: string;
  status: "ok" | "warning" | "blocked" | "idle" | "disabled";
  statusText: string;
  lastActivityAt: string | null;
  funnel24h: OperationalFunnel;
  perf7d: OperationalPerformance;
  strategies?: Array<{id: string; label: string; perf7d: OperationalPerformance; openPositions: number; activeResting: number; placed: number | null; filled: number | null}>;
  recentSelections?: Array<{at: string; status: string; reason: string | null; stage: string | null; elapsedMs: number | null; signalAgeMs: number | null;
    stages?: Array<{stage: string; status: string; elapsedMs: number}>;
  }>;
  openPositions: number | null;
  activeResting: number | null;
  navTab: string;
  navSubTab?: string;
};

export type OperationalPositionProtection = {
  assetClass: "crypto" | "us_equity";
  symbol: string;
  side: "long" | "short";
  quantity: number;
  entryPrice: number;
  markPrice: number | null;
  unrealizedPnl: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  nativeStopOrderId: string | null;
  protected: boolean;
  holdingHours: number | null;
  source: string;
  openedAt: string | null;
};

export type OperationalIncidentItem = {
  id: string;
  at: string;
  module: "portfolio_ai" | "us_equity" | "protection" | "midterm_4h" | "system";
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
};

export type QuantChannelObservation = {
  enabled: boolean;
  execution: string;
  timeframe: string;
  entryMode: string;
  rangeMode: string;
  allowedSymbolCount: number;
  universeWarning: boolean;
  emptyMinutes?: number | null;
  inspectionFailed?: boolean;
};

export type PortfolioChannelObservation = {
  mode: string;
  enabled: boolean;
  recentCycles: Array<{ id: string; status: string; reason: string | null; updatedAt: string }>;
  consecutiveFailures: number;
  pendingActions: number;
  pendingReservations: number;
  lastReviewedAt?: string | null;
};

export type UsEquityChannelObservation = {
  enabled: boolean;
  executionMode: string;
  decisionMode: string;
  session: string;
  enabledStrategies: string[];
  preMarketGateMode: string;
  preMarketEffectiveBias?: string | null;
  preMarketRiskScale?: number | null;
  preMarketBlockedSymbols?: string[];
  openPositions: number;
  unprotectedPositions: number;
  activeResting: number;
  recentFailedResting24h: number;
  latestCycleStatus?: string | null;
  latestCycleAt?: string | null;
  latestCycleReason?: string | null;
};

export type SafetyObservation = {
  observedAt?: string;
  mode?: string; tradingLoopsEnabled?: boolean; effectiveSafetyMode?: string;
  accountHalt?: { reason?: string; triggeredAt?: string; closeRequired?: boolean } | null;
  nativeProtectionFailure?: { contract?: string; stage?: string; failedAt?: string; message?: string } | Record<string, unknown> | null;
  accountRisk?: { observedAt?: string | null; totalBalance?: number; lossLocked?: boolean; lossReasonCode?: string; remainingLossCapacity?: number | null; drawdownPercent?: number | null };
  dataQuality?: { ok?: boolean; lastProcessAgeMs?: number | null; rest?: { ok?: number; failures?: number } };
  scanner?: { isRunning?: boolean; portfolioSource?: boolean };
  scannerBridge?: { expected?: boolean; healthy?: boolean; missingServices?: string[] };
  tradingLoop?: {
    tradingLoopScheduled?: boolean; signalMonitorEnabled?: boolean; signalMonitorRunning?: boolean;
    signalMonitorConsumeTasksOnly?: boolean | null;
  };
  runtimeLoad?: {
    process?: {
      uptimeSeconds?: number;
      memory?: { rssMb?: number; heapUsedMb?: number; heapTotalMb?: number };
      eventLoopDelay?: { windowSeconds?: number; samples?: number; lifetimeMaxMs?: number; lifetimePeakAt?: string | null; meanMs?: number; p50Ms?: number; p95Ms?: number; p99Ms?: number; maxMs?: number };
    };
    schedulers?: Record<string,{stopped?: boolean; lastFinishedAt?: string | null; lastError?: string | null; intervalMs?: number}>;
    telegram?: { configured?: boolean; enabled?: boolean; healthy?: boolean; lastError?: string | null };
  };
};

/** Observational projection only. Never used to authorize orders or clear a halt. */
export function buildOperationalDiagnostics(input: {
  observedAt?: number; consistent?: boolean;
  safety?: SafetyObservation; pendingOrders?: number; model?: { configured: boolean; retryAt: number; required: boolean; fallback?: string };
  buildInfo?: { commit?: string | null; builtAt?: string | null; startedAt?: string | null };
  portfolioChannel?: PortfolioChannelObservation;
  quantChannel?: QuantChannelObservation;
  usEquityChannel?: UsEquityChannelObservation;
  channels?: OperationalChannelSummary[];
  positionsProtection?: OperationalPositionProtection[];
  recentIncidents?: OperationalIncidentItem[];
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
    const accObservedAt = s.accountRisk?.observedAt;
    const age = accObservedAt ? now - Date.parse(accObservedAt) : NaN;
    const fresh = Number.isFinite(age) && age >= 0 && age <= 30000 && Number.isFinite(s.accountRisk?.totalBalance);
    add("account_snapshot", "账户快照", fresh ? "ok" : "unknown", fresh ? "账户观察在 30 秒内" : "账户快照缺失或超过 30 秒",
      "检查交易所查询和风控协调器，等待新账户快照", accObservedAt || undefined);
    if (s.tradingLoopsEnabled && s.tradingLoop?.signalMonitorEnabled === true) {
      const requiredScannerConsumer = s.mode === "market_scanner";
      const ready = s.tradingLoop.signalMonitorRunning === true &&
        s.tradingLoop.signalMonitorConsumeTasksOnly === requiredScannerConsumer;
      add("signal_monitor", "信号与提醒监控", ready ? "ok" : "unknown",
        ready ? "信号监控与当前运行模式一致" : "信号监控未运行或与运行模式不一致",
        "在运行设置中核对信号触发与模式切换日志");
    }
    if (s.tradingLoopsEnabled && s.mode === "trading_loop") {
      const scannerConflict = s.scanner?.isRunning === true && s.scanner?.portfolioSource !== true;
      const ready = s.tradingLoop?.tradingLoopScheduled === true && !scannerConflict;
      add("trade_runtime", "轮询调度", ready ? "ok" : "unknown",
        !ready
          ? "轮询任务未运行，或扫描器仍在运行"
          : s.scanner?.portfolioSource === true
            ? "轮询任务已安排（扫描器作为组合 AI 事件源并行在线）"
            : "轮询任务已安排",
        "在运行设置中核对模式和交易循环启动日志");
    }
    const marketAge = typeof s.dataQuality?.lastProcessAgeMs === "number" ? s.dataQuality.lastProcessAgeMs + Math.max(0, ageMs) : undefined;
    const marketFresh = s.scanner?.isRunning === true && typeof marketAge === "number" && Number.isFinite(marketAge) && marketAge >= 0 && marketAge < 120000;
    const scannerReady = marketFresh && s.dataQuality?.ok === true && s.tradingLoop?.tradingLoopScheduled !== true;
    if (s.mode !== "trading_loop") add("market_data", "扫描行情", scannerReady ? "ok" : "unknown",
      scannerReady ? "扫描行情与缓存观察正常" : "扫描未运行、行情过期、数据质量未通过或轮询仍在运行",
      "检查扫描器、REST/WS 连接与缓存时间；扫描停止不代表行情健康");
    if (s.scannerBridge?.expected) {
      const healthy = s.scannerBridge.healthy !== false;
      add("scanner_bridge", "扫描器信号桥接", healthy ? "ok" : "blocked",
        healthy ? "扫描器信号与事件桥接在线" : `扫描器桥接缺失服务：${(s.scannerBridge.missingServices || []).join("、") || "unknown"}`,
        "检查扫描器运行状态与事件桥接注册");
    }
    const npf = s.nativeProtectionFailure as { contract?: string; stage?: string; failedAt?: string } | null | undefined;
    const npfDetail = npf && typeof npf === "object"
      ? [npf.contract, npf.stage].filter(Boolean).join(" · ")
      : "";
    add("native_protection", "保护异常记录", s.nativeProtectionFailure === null ? "ok" : s.nativeProtectionFailure ? "blocked" : "unknown",
      s.nativeProtectionFailure
        ? `存在原生保护异常记录${npfDetail ? `（${npfDetail}）` : ""}`
        : "未发现已记录的保护异常（详见下方逐仓保护清单）",
      "通过现有保护巡检和订单对账核验，不撤销保护单",
      typeof npf?.failedAt === "string" ? npf.failedAt : undefined);

    // Event loop & process health check (catches main-thread freezes before native-protection aborts!)
    const proc = s.runtimeLoad?.process;
    if (proc?.eventLoopDelay) {
      const p95 = Number(proc.eventLoopDelay.p95Ms ?? 0);
      const maxMs = Number(proc.eventLoopDelay.maxMs ?? 0);
      const rss = Number(proc.memory?.rssMb ?? 0);
      const elStatus: DiagnosticCheck["status"] =
        proc.eventLoopDelay.samples === 0 ? "unknown" : p95 >= 250 || maxMs >= 3000 ? "blocked" : p95 >= 100 || maxMs >= 1000 ? "warning" : "ok";
      add(
        "event_loop_health",
        "进程与事件循环",
        elStatus,
        elStatus === "unknown" ? "等待事件循环采样" : `事件循环 p95 ${p95.toFixed(1)} ms · 峰值 ${maxMs.toFixed(0)} ms · 内存 ${rss.toFixed(0)} MB`,
        elStatus === "unknown" ? "稍后刷新诊断" : elStatus === "ok"
          ? "保持关注长耗时回测或同步任务，避免阻塞风控心跳"
          : "检测到主线程高延迟，排查是否运行同步重计算任务并核对保护心跳",
      );
    }

    // Telegram alerting check (only when configured)
    const tg = s.runtimeLoad?.telegram;
    if (tg?.configured) {
      const tgOk = tg.healthy !== false && !tg.lastError;
      add(
        "telegram_alerting",
        "告警通知通道",
        tgOk ? "ok" : "warning",
        tgOk ? "Telegram 运维告警通道在线" : `Telegram 告警异常：${tg.lastError || "连接失败"}`,
        "检查网络与 Bot 配置，不影响交易风控主链路",
      );
    }
  }

  // Portfolio AI Channel Health (catches consecutive cycle failures / stuck reservations!)
  const pf = input.portfolioChannel;
  if (pf && pf.enabled) {
    const latest = pf.recentCycles[0];
    const pfStatus: DiagnosticCheck["status"] =
      pf.pendingActions > 0 || pf.pendingReservations > 0 || pf.consecutiveFailures >= 2
        ? "blocked"
        : pf.consecutiveFailures === 1
          ? "warning"
          : "ok";
    const pfMsg =
      pf.pendingActions > 0 || pf.pendingReservations > 0
        ? `存在未结清组合预留 ${pf.pendingReservations} 笔 / 待核对动作 ${pf.pendingActions} 笔`
        : pf.consecutiveFailures >= 2
          ? `组合 AI 连续 ${pf.consecutiveFailures} 轮执行异常（最近原因：${latest?.reason || latest?.status || "unknown"}）`
          : pf.consecutiveFailures === 1
            ? `组合 AI 最近一轮未通过（${latest?.reason || latest?.status || "unknown"}）`
            : `组合 AI 运行正常 · ${pf.mode}${latest ? `（最近：${latest.status}）` : ""}`;
    add(
      "portfolio_ai_channel",
      "组合 AI 通道",
      pfStatus,
      pfMsg,
      pfStatus === "ok"
        ? "继续按周期与扫描器事件调度评估"
        : "前往 AI 决策页查看失败周期详情与风控约束，必要时核查账户预留表",
      latest?.updatedAt,
    );
  }

  // 15m Multi-Strategy Quant Universe Health (catches manage_only / empty allowlist)
  const q = input.quantChannel;
  if (q && q.enabled && q.universeWarning) {
    add(
      "crypto_quant_universe",
      "多策略量化选币池",
      "warning",
      q.inspectionFailed ? "选币池状态无法核验"
        : q.entryMode === "manage_only"
        ? `15m 多策略量化（${q.execution}）当前处于仅管理模式，无可用准入标的`
        : q.emptyMinutes != null && q.emptyMinutes >= 15
          ? `${q.execution} · 选币池连续为空至少 ${q.emptyMinutes} 分钟`
        : `15m 多策略量化（${q.execution}）准入标的池为空（0 个可用标的）`,
      q.inspectionFailed || (q.entryMode === "normal" && q.allowedSymbolCount !== 0)
        ? "检查当前环境的标的准入、行情覆盖和选币过滤条件"
        : "在策略与标的准入设置中为当前执行环境配置允许交易的标的名单，或关闭 15m 多策略模式",
    );
  }

  // US Equity Perp & Route A Pre-Market Gate Health
  const eq = input.usEquityChannel;
  if (eq && eq.enabled) {
    const eqStatus: DiagnosticCheck["status"] =
      eq.unprotectedPositions > 0
        ? "blocked"
        : eq.recentFailedResting24h >= 3 || eq.preMarketRiskScale === 0
          ? "warning"
          : "ok";
    const pmDesc =
      eq.preMarketGateMode === "off"
        ? "闸门关闭"
        : `盘前闸门 ${eq.preMarketGateMode} (${eq.preMarketEffectiveBias || "both"} · ${(eq.preMarketRiskScale ?? 1).toFixed(1)}x)`;
    const eqMsg =
      eq.unprotectedPositions > 0
        ? `存在 ${eq.unprotectedPositions}/${eq.openPositions} 笔美股持仓未确认币安原生止损`
        : eq.preMarketRiskScale === 0
          ? `美股永续在线（${eq.executionMode} · ${eq.session}），今日盘前闸门暂停新开仓`
          : `美股永续在线（${eq.executionMode} · ${eq.session} · ${pmDesc} · 在持 ${eq.openPositions} 笔 · 挂单 ${eq.activeResting} 笔）`;
    add(
      "us_equity_channel",
      "美股永续与盘前闸门",
      eqStatus,
      eqMsg,
      eqStatus === "blocked"
        ? "立即前往美股永续页核验持仓原生止损并补挂保护"
        : "可在美股永续页查看或刷新当日盘前环境与 AI 事件闸门",
      eq.latestCycleAt || undefined,
    );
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

  const restOk = Number(s?.dataQuality?.rest?.ok ?? 0);
  const restFailures = Number(s?.dataQuality?.rest?.failures ?? 0);
  const restTotal = restOk + restFailures;
  const telemetry: OperationalTelemetry = {
    elP95Ms: s?.runtimeLoad?.process?.eventLoopDelay?.p95Ms ?? null,
    elMaxMs: s?.runtimeLoad?.process?.eventLoopDelay?.maxMs ?? null,
    elWindowSeconds: s?.runtimeLoad?.process?.eventLoopDelay?.windowSeconds ?? null,
    elLifetimeMaxMs: s?.runtimeLoad?.process?.eventLoopDelay?.lifetimeMaxMs ?? null,
    elLifetimePeakAt: s?.runtimeLoad?.process?.eventLoopDelay?.lifetimePeakAt ?? null,
    elMeanMs: s?.runtimeLoad?.process?.eventLoopDelay?.meanMs ?? null,
    rssMb: s?.runtimeLoad?.process?.memory?.rssMb ?? null,
    heapUsedMb: s?.runtimeLoad?.process?.memory?.heapUsedMb ?? null,
    uptimeSeconds: s?.runtimeLoad?.process?.uptimeSeconds ?? null,
    restOk,
    restFailures,
    restErrorRatePct: restTotal > 0 ? Number(((restFailures / restTotal) * 100).toFixed(2)) : 0,
    commit: input.buildInfo?.commit ?? null,
    builtAt: input.buildInfo?.builtAt ?? null,
    startedAt: input.buildInfo?.startedAt ?? null,
  };

  return {
    protocol: 1,
    observedAt: new Date(stamp).toISOString(),
    expiresAt: new Date(Math.min(stamp + 30000, now + 30000)).toISOString(),
    state,
    executionAuthorized: false as const,
    checks,
    telemetry,
    channels: input.channels ?? [],
    positionsProtection: input.positionsProtection ?? [],
    recentIncidents: input.recentIncidents ?? [],
    note: "这是运行观察，不是下单授权。单笔交易仍须通过实时账户、持仓、盘口、预算、保护及提交前校验。",
  };
}
