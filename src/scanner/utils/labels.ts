import type { ScannerExecutionStage } from "../types/decision";

const EXECUTION_STAGE_LABELS: Record<ScannerExecutionStage, string> = {
	candidate: "候选",
	signal: "信号",
	forward: "前瞻",
	bridge: "桥接",
	position_cycle: "中长周期",
	direct_open: "直开",
	auto_ai: "扫描端AI",
	llm: "主LLM",
	paper: "影子",
	order: "订单",
	position: "持仓",
	outcome: "结果",
};

const GATE_STAGE_LABELS: Record<string, string> = {
	aggregator: "聚合器",
	market_scanner: "扫描器",
	scalp_quant: "短线量化",
	forward: "前瞻",
	bridge: "桥接",
	position_cycle: "中长周期",
	pre_trade: "开仓前",
	execution: "执行",
	direct_open: "直开",
	auto_ai: "扫描端AI",
	llm: "主LLM",
	paper: "影子账户",
	order: "订单",
	open_position: "开仓工具",
	emission: "信号发射",
};

const GATE_ACTION_LABELS: Record<string, string> = {
	pass: "通过",
	degrade: "降级",
	wait: "等待",
	block: "阻止",
	dedup: "去重",
	rate_limit: "限流",
};

const GATE_ID_LABELS: Record<string, string> = {
	scanner_bridge: "扫描器桥接",
	min_grade_gate: "最低等级门槛",
	signal_deduplicator: "信号去重器",
	s_grade_veto: "S级否决",
	direction_temporal_conflict: "方向时序冲突",
	scalp_quant_lane: "短线量化通道",
	reflection_gate: "后验准入",
	direct_open: "直接开仓",
	direct_open_gate: "直开门槛",
	pre_llm_open_gate: "LLM前开仓预检",
	execution_market_gate: "执行前市场复核",
	position_cycle_candidate_link: "中长周期候选关联",
	bulk_gate: "批量窗口检查",
	low_liquidity_signal_gate: "低流动性信号门槛",
};

const ROUTE_LABELS: Record<string, string> = {
	blocked: "已拦截",
	ignored: "已忽略",
	"scanner:aggregator": "聚合器",
	"scanner:executable_candidate": "Scanner执行候选",
	"scanner:direct_open_candidate": "Scanner直开候选",
	direct_open: "直接开仓",
	direct_open_failed: "直接开仓失败",
	auto_ai: "扫描端AI",
	"scanner:auto_ai": "扫描端AI",
	reflection_gate: "后验准入",
	llm: "转交LLM",
	llm_forwarded: "转交LLM",
	paper: "影子账户",
	order: "订单",
	position: "持仓",
	wait: "等待",
	pass: "透传",
	block: "阻止",
	forward_evaluated: "进入前瞻",
	forward_policy: "前瞻策略",
	scalp_quant: "短线量化",
	position_cycle: "中长周期候选",
	tokenized_auto_paper: "代币化股票自动影子",
};

const RISK_FAMILY_LABELS: Record<string, string> = {
	signal_quality: "信号质量",
	direction_conflict: "方向冲突",
	liquidity: "流动性",
	price_extension: "价格延伸",
	forward_quality: "前瞻质量",
	dedup: "去重",
	market_timing: "市场时机",
	system_guard: "系统保护",
	risk_limit: "风控限制",
	portfolio_exposure: "组合暴露",
	execution_error: "执行异常",
	short_cycle: "短周期策略",
};

const REASON_LABELS: Record<string, string> = {
	candidate_forward_evaluated: "候选进入前瞻",
	anti_chase_degrade: "追价风险降级",
	paper_open: "影子开仓",
	paper_close: "影子平仓",
	forward_risk_reward_low: "前瞻风险收益不足",
	forward_win_probability_low: "前瞻胜率未达门槛",
	forward_uncertainty_high: "前瞻不确定性超限",
	signal_created: "信号生成",
	signal_processed: "信号已处理",
	signal_emitted: "信号发出",
	high_quality_emitted: "高质量信号发出",
	high_quality_emission_blocked: "高质量信号发射受阻",
	below_aggregator_min_grade: "低于聚合器最低等级",
	below_bridge_min_grade: "低于桥接等级",
	below_llm_min_grade: "低于LLM触发等级",
	signal_deduplicated: "重复信号去重",
	aggregator_direction_temporal_conflict: "聚合器方向时序冲突",
	aggregator_s_grade_veto: "S级信号否决降级",
	aggregator_conflict_error: "聚合器方向冲突",
	rsi_extreme_oversold_short: "RSI超卖拦截做空",
	symbol_not_tradable: "币种不可交易",
	symbol_not_allowed: "币种未在允许范围",
	per_candle_cooldown: "同K线冷却中",
	circuit_breaker: "熔断保护中",
	scanner_whipsaw_guard: "震荡反复保护",
	signal_whipsaw_cooldown: "震荡反复保护",
	reflection_gate_liquidity_degrade: "后验流动性降仓",
	reflection_gate_degrade: "后验准入降级",
	reflection_gate_degrade_s: "后验准入降级S级信号",
	reflection_gate_block: "后验准入阻止",
	pre_llm_open_gate: "LLM前开仓预检失败",
	direct_open_success: "直接开仓成功",
	direct_open_failed: "直接开仓失败",
	direct_open_ranking_topn_limit: "直开TopN限制",
	direct_open_ranking_direction_limit: "直开方向限制",
	direct_open_ranking_cluster_limit: "直开板块限制",
	direct_open_ranking_not_selected: "直开组合排序未入选",
	direct_open_min_grade: "直接开仓门槛",
	direct_open_short_cycle_min_grade: "短周期直开门槛",
	direct_open_short_cycle_loss_pressure: "短周期亏损压力降频",
	direct_open_forward_block: "直接开仓前瞻阻止",
	scalp_quant_15m_structure_required: "短线15m结构不足",
	scalp_15m_reversal: "短线15m反转退出",
	scalp_paper_15m_reversal: "短线影子15m反转退出",
	original_s_effective_a_llm_review_only: "S降A但允许LLM复核",
	llm_not_high_value: "未达LLM高价值复核条件",
	llm_forwarded: "已转交LLM",
	scanner_llm_hold: "扫描复核：等待",
	scanner_llm_reject: "扫描复核：拒绝开仓",
	scanner_llm_deferred_entry: "扫描复核：已保存等待入场提醒",
	scanner_llm_open_without_tool: "扫描复核：建议开仓，未调用开仓工具",
	scanner_llm_open_reported: "扫描复核：工具报告开仓，待核对成交",
	scanner_llm_open_tool_called: "扫描复核：已调用开仓工具，结果待核验",
	scanner_llm_incomplete: "扫描复核：最终结论不完整",
	llm_rate_limited: "LLM触发频率限制",
	llm_not_started_trading_loops_disabled: "交易总开关关闭",
	llm_not_started_decision_running: "交易决策执行中",
	llm_not_started_market_data_unavailable: "行情数据不可用",
	llm_not_started_market_data_error: "行情数据异常",
	llm_not_started_account_data_invalid: "账户数据异常",
	llm_not_started_account_data_error: "账户数据获取失败",
	llm_not_started_data_integrity_failed: "决策数据完整性失败",
	llm_started_agent_error: "LLM执行失败",
	llm_started_post_llm_error: "LLM后处理失败",
	short_cycle_llm_fallback_disabled: "短周期LLM兜底关闭",
	auto_ai_rate_limited: "扫描端AI频率限制",
	auto_ai_cooldown: "扫描端AI冷却中",
	auto_ai_dry_run_llm_disabled: "扫描端AI dry-run 未启用LLM",
	auto_ai_low_confidence: "扫描端AI置信度不足",
	auto_ai_response_invalid: "扫描端AI调用或响应无效",
	auto_ai_direction_mismatch: "扫描端AI方向与预检不符",
	auto_ai_expired_or_disabled: "扫描端AI决策过期或执行关闭",
	auto_ai_execution_failed: "扫描端AI执行未确认成功",
	auto_ai_dry_run: "扫描端AI dry-run",
	auto_ai_open_success: "扫描端AI开仓成功",
	tokenized_auto_paper_success: "代币化股票自动影子买入成功",
	tokenized_auto_risk_block: "代币化股票自动影子风控阻止",
	tokenized_auto_reference_stale: "代币化股票底层参考价过期",
	tokenized_auto_cooldown: "代币化股票自动影子冷却中",
	tokenized_auto_not_watchlisted: "代币化股票不在自动watchlist",
	execution_market_gate: "执行前实时复核失败",
	execution_market_timing: "执行前时机等待",
	entry_window_wait: "等待入场窗口确认",
	recent_close_cooldown: "刚平仓冷却中",
	loss_cooldown: "亏损冷却中",
	paper_trading_simulated: "已进入影子账户模拟",
	forward_eval_block: "前瞻评估阻止",
	forward_momentum_against: "前瞻动量反向",
	forward_daily_direction_against: "前瞻日线方向反向",
	forward_fake_breakout_risk: "前瞻假突破风险",
	forward_unconfirmed_breakout: "前瞻未确认单纯突破",
	structure_unconfirmed: "入场结构缺少确认",
	forward_cost_uncovered: "预期空间不足以覆盖成本，仅观察",
  forward_cost_unverified: "交易成本无法核验，仅观察",
  forward_atr_extension: "追价距离过大或无法核验，仅观察",
	forward_indicator_unverified: "收盘指标未核验，仅观察",
	forward_low_liquidity: "前瞻低流动性",
	forward_price_extension: "前瞻追价风险",
	forward_pass: "前瞻通过",
	forward_wait: "前瞻等待",
	forward_wait_degrade: "前瞻等待降级",
	forward_wait_block: "前瞻等待阻断",
	forward_block: "前瞻阻止",
	forward_outcome_success: "前瞻命中",
	forward_outcome_miss: "前瞻未命中",
	scalp_quant_pass: "短线量化通过",
	scalp_quant_signal_emitted: "短线量化入选直开",
	scalp_quant_aggressive_direct_exploration: "短线进攻直开探索",
	scalp_quant_ranking_selected: "超短排序入选",
	scalp_quant_ranking_not_selected: "超短排序未入选",
	scalp_quant_short_backoff: "超短失败短退避",
	scalp_quant_open_committed_cooldown: "超短开仓成功冷却",
	scalp_quant_testnet_bootstrap_allowed: "测试网引导放行",
	scalp_quant_testnet_bootstrap_opened: "测试网引导开仓成功",
	scalp_quant_testnet_bootstrap_blocked_mainnet: "测试网引导禁止用于主网",
	scalp_quant_testnet_bootstrap_limit_reached: "测试网引导额度已用尽",
	scalp_quant_testnet_bootstrap_disabled: "测试网引导未启用",
	scalp_quant_score_below_min: "短线量化评分不足",
	scalp_quant_insufficient_direction_evidence: "短线方向证据不足",
	scalp_quant_direction_conflict: "短线方向冲突",
	scalp_quant_spread_too_wide: "短线价差过大",
	scalp_quant_depth_too_thin: "短线深度不足",
	scalp_quant_rsi_oversold_short: "RSI极端反向保护",
	scalp_quant_rsi_overbought_long: "RSI极端反向保护",
	scalp_quant_momentum_not_confirmed: "短线动量/突破未确认",
	scalp_quant_momentum_counter_trend_blocked: "短线逆趋势动量被阻止",
	scalp_quant_cooldown: "短线直开冷却",
	scalp_quant_open_attempt_pending: "短线直开尝试处理中",
	scanner_bridge_error: "扫描器桥接异常",
	scalp_quant_bridge_error: "短线信号桥接异常",
	scalp_quant_rate_limited: "短线量化限流",
	scalp_quant_direct_disabled: "短线Direct未启用",
	scalp_quant_direct_requires_testnet: "短线Direct主网未授权",
	scalp_quant_direct_strategy_not_allowed: "短线Direct策略族未放行",
	scalp_quant_paper_validation_disabled: "Paper 历史验证已关闭",
	scalp_quant_strict_signal_required: "需要严格量化信号",
	scalp_quant_direct_sample_not_ready: "短线Direct样本不足",
	scalp_quant_direct_win_rate_not_ready: "短线Direct胜率未达标",
	scalp_quant_direct_profit_factor_not_ready: "短线Direct利润因子未达标",
	scalp_quant_direct_net_pnl_not_ready: "短线Direct净收益未达标",
	scalp_quant_direct_paper_unfavorable: "短线Direct paper收益不达标",
	scalp_quant_direct_daily_loss_limit: "短线Direct当日亏损限制",
	scalp_quant_direct_allowed: "短线Direct门槛通过",
	scalp_quant_direct_open_success: "短线量化直开成功",
	scalp_quant_direct_open_not_taken: "短线直开未执行",
	scalp_quant_forwarded_to_llm: "短线量化转主LLM复核",
	scalp_quant_llm_open_success: "短线量化主LLM开仓成功",
	scalp_quant_auto_direct_disabled: "短线自动Direct未启用",
	scalp_quant_auto_direct_shadow_mode: "短线自动Direct等待paper",
	scalp_quant_auto_direct_sample_not_ready: "短线自动Direct样本不足",
	scalp_quant_auto_direct_ready: "短线自动Direct达标",
	scalp_quant_auto_direct_mainnet_not_allowed: "短线自动Direct主网未授权",
	scalp_quant_auto_direct_degraded: "短线自动Direct降级paper",
	scalp_quant_auto_review_unfavorable: "短线自动复核触发",
	scalp_quant_auto_direct_daily_loss: "短线自动Direct日亏损",
	scalp_quant_auto_direct_hold: "短线自动Direct保持",
	trade_state_inconsistent: "持仓状态不一致",
	trade_state_check_failed: "持仓状态检查失败",
	position_cycle_candidate_created: "中长周期候选已创建",
	position_cycle_no_structural_timeframe: "未形成中长周期结构",
	position_cycle_direction_conflict: "中长周期方向冲突",
	position_cycle_candidate_mismatch: "中长周期候选不匹配",
	position_cycle_candidate_required: "中长周期候选参数缺失",
	position_cycle_candidate_link_pending: "中长周期候选关联待修复",
	position_cycle_llm_rate_limited: "中长周期LLM频率限制",
	position_cycle_promoted_to_llm: "中长周期已转交LLM",
	position_cycle_rejected: "中长周期候选被拒绝",
	position_cycle_opened: "中长周期候选已开仓",
	position_cycle_expired: "中长周期候选已过期",
	position_cycle_closed_feedback: "中长周期闭环反馈",
	scanner_execution_open: "Scanner执行摘要",
	position_opened: "持仓建立",
	bulk_window_check: "批量窗口检查",
};

function labelFromMap(
	map: Record<string, string>,
	value: unknown,
	fallback: string,
): string {
	const key = String(value || "").trim();
	if (!key) return "-";
	return map[key] || map[key.toLowerCase()] || fallback;
}

export function scannerExecutionStageLabel(
	stage: ScannerExecutionStage,
): string {
	return EXECUTION_STAGE_LABELS[stage] || "未知阶段";
}

export function scannerGateStageLabel(stage: unknown): string {
	return labelFromMap(GATE_STAGE_LABELS, stage, "未归类阶段");
}

export function scannerGateActionLabel(action: unknown): string {
	return labelFromMap(GATE_ACTION_LABELS, action, "未归类动作");
}

export function scannerGateIdLabel(gateId: unknown): string {
	return labelFromMap(GATE_ID_LABELS, gateId, "未命名Gate");
}

export function scannerRouteLabel(route: unknown): string {
	return labelFromMap(ROUTE_LABELS, route, "未归类路由");
}

export function scannerRiskFamilyLabel(riskFamily: unknown): string {
	return labelFromMap(RISK_FAMILY_LABELS, riskFamily, "未归类风险");
}

export function scannerReasonCodeLabel(reasonCode: unknown): string {
	return labelFromMap(REASON_LABELS, reasonCode, "未归类原因");
}

export function scannerLinkModeLabel(linkMode: unknown): string {
	const key = String(linkMode || "");
	if (key === "signal_id_or_symbol_time_window") return "信号ID或币种时间窗口";
	if (key === "symbol_time_window") return "币种时间窗口";
	return key ? "未归类关联方式" : "-";
}
