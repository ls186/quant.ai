import { freezeForwardCostModel } from "../scanner/utils/forwardCostModel";
import { readRetentionConfig } from "../database/dataRetention";
/** Explicit allowlist. No secrets, paths or account resets. Calibration modes require evidence review. */
export interface AdvancedSetting {
  key: string; group: string; label: string; help: string;
  type: "number" | "boolean" | "text" | "select" | "json";
  defaultValue: string; min?: number; max?: number; integer?: boolean; options?: string[]; optionLabels?: Record<string, string>;
}
export const ADVANCED_GROUPS: Record<string, { label: string; tab: string }> = {
  quantTuning: { label: "15m 量化策略调优与被动 Maker", tab: "tab-quant-tuning" },
  midterm4h: { label: "4H 双引擎趋势直通（EMA20 GTX + Keltner）", tab: "tab-quant-tuning" },
  llmResting: { label: "中长线 LLM 被动挂单（GTX）", tab: "tab-quant-tuning" },
  execution: { label: "成交保护与开仓前自检", tab: "tab-quant-tuning" },
  calibration: { label: "扫描门控校准与影子观察", tab: "tab-gates" },
  alerts: { label: "预警生命周期与指标确认", tab: "tab-signals" },
  circuit: { label: "连续亏损熔断", tab: "tab-monitoring" },
  monitors: { label: "账户记录、对账与结构观察", tab: "tab-monitoring" },
  exitTuning: { label: "动态止盈、保本与低效退出微调", tab: "tab-dynamic-position" },
  scanner: { label: "扫描管线、数据与候选池", tab: "tab-scanner" },
  review: { label: "扫描器定时复盘", tab: "tab-scanner" },
  exchange: { label: "行情连接与工具数据", tab: "tab-exchange" },
  api: { label: "接口缓存与响应预算", tab: "tab-system-advanced" },
  jobs: { label: "后台任务与行情缓存", tab: "tab-system-advanced" },
  retention: { label: "数据保留与存储治理", tab: "tab-system-advanced" },
  scannerLab: { label: "扫描器回测与快照采集", tab: "tab-backtest-advanced" },
  backtest: { label: "回测数据与验证门槛", tab: "tab-backtest-advanced" },
  simulation: { label: "回测模拟与稳健性检验", tab: "tab-backtest-advanced" },
  backtestAi: { label: "回测 AI 与任务预算", tab: "tab-backtest-advanced" },
  quantResearch: { label: "量化规则自动研究与影子流水线", tab: "tab-backtest-advanced" },
  stock: { label: "美股代币背景分析与决策预算", tab: "tab-stock-advanced" },
};
const n = (group: string, key: string, label: string, value: number | string, min: number, max: number, help: string, integer = true): AdvancedSetting =>
  ({ group, key, label, defaultValue: String(value), min, max, help, integer, type: "number" });
const b = (group: string, key: string, label: string, value: boolean, help: string): AdvancedSetting =>
  ({ group, key, label, defaultValue: String(value), help, type: "boolean" });
const t = (group: string, key: string, label: string, value: string, help: string, options?: string[]): AdvancedSetting =>
  ({ group, key, label, defaultValue: value, help, options, type: options ? "select" : "text" });
export const ADVANCED_SETTINGS: AdvancedSetting[] = [
  { ...t("calibration", "SCANNER_GATE_SHADOW_ENABLED", "记录门控影子结果", "auto", "自动模式仅在所选交易所测试网账户开启。关闭停止采集新样本，已有待结算样本仍继续结算。", ["auto", "true", "false"]), optionLabels: {auto:"自动（仅测试网）",true:"开启",false:"关闭"} },
  n("calibration", "SCANNER_GATE_SHADOW_SAMPLE_COOLDOWN_MS", "影子采样间隔（毫秒）", 300000, 0, 86400000, "同币、同门、同方向的最短采样间隔；300000 为五分钟，0 表示不按时间抑制采样。"),
  n("calibration", "SCANNER_GATE_SHADOW_RETENTION_ROWS", "影子结果保留行数", 50000, 1000, 200000, "超过上限时清理已完成记录，待结算样本不会为满足行数上限而删除。"),
  { ...t("calibration", "SCANNER_DIRECTION_EVIDENCE_MODE", "方向证据规则", "shadow", "影子模式只记录差异。V2 按过滤器类型判定；至少七天和100条已结算样本达标后单项切换，回退选旧规则。", ["legacy", "shadow", "v2"]), optionLabels: {legacy:"旧规则",shadow:"影子对照",v2:"启用 V2"} },
  n("calibration", "SCANNER_COUNTER_TREND_PENALTY", "反向背景评分系数", 0.85, 0, 1, "V2 中背景方向相反时的评分乘数，最高等级仍为 A；不改变盘口或账户限制。", false),
  { ...t("calibration", "SCANNER_GRADE_MODE", "聚合等级规则", "shadow", "B 模式同时将桥接门槛设为 A，直开门不变；临时 S 级保护仍生效。须先满足影子证据标准，每次仅切一个规则。", ["legacy", "shadow", "b"]), optionLabels: {legacy:"旧规则",shadow:"影子对照",b:"启用 B 级"} },
  { ...t("calibration", "SCANNER_B_GRADE_ROUTE", "B 级信号去向", "paper", "仅 B 模式生效。影子账户需已开启；LLM 复核仍受执行风控限制，不直接开仓。", ["paper", "llm", "off"]), optionLabels: {paper:"影子账户",llm:"LLM 复核",off:"关闭"} },
  { ...t("quantTuning", "QUANT_REGIME_MODE", "量化震荡与收敛规则", "shadow", "影子模式记录 ATR 对照。切换须有七天、100条已结算样本及配对回测证据；每轮读取，旧规则可直接回退。", ["legacy", "shadow", "atr"]), optionLabels: {legacy:"旧规则",shadow:"影子对照",atr:"启用 ATR"} },
  n("quantTuning", "QUANT_RANGE_SEPARATION_ATR", "震荡均线间距 / ATR", 0.5, 0.001, 100, "小时均线间距除以小时 ATR14，小于此阈值判为震荡；只影响 ATR 判定。", false),
  { ...t("calibration", "SCANNER_COOLDOWN_MODE", "同币同向冷却规则", "shadow", "影子模式保持旧冷却；统一模式使用共享窗口并保留同向持仓检查。须满足配对收益标准后单项切换，旧规则可回退。", ["legacy", "shadow", "unified"]), optionLabels: {legacy:"旧规则",shadow:"影子对照",unified:"统一冷却"} },
  n("calibration", "SCANNER_SYMBOL_SIDE_COOLDOWN_MS", "统一冷却时长（毫秒）", 600000, 1000, 86400000, "同币同向冷却窗口；600000 为十分钟。评分明显上涨或等级升级可提前放行，其他风控不变。"),
  n("calibration", "SCANNER_UNIFIED_HQ_MAX_PER_MINUTE", "统一模式每分钟高质量信号上限", 3, 1, 10, "仅统一冷却模式生效，影子模式仍遵守原限流；丢弃信号记录门控事件。"),

  { group: "simulation", key: "SCANNER_FORWARD_COST_MODEL_JSON", label: "前向研究成本假设（JSON）", type: "json", defaultValue: "", help: '只用于新采集的前向研究样本，不改变实际交易收费或追溯旧样本。留空表示成本未知。必填字段示例：{"assumption":"手工假设", "notionalUsdt":100, "feeBpsPerSide":5, "slippageBpsPerSide":1, "spreadBps":2, "fundingCostBps":null, "modelCostUsdt":null}。费率单位为基点（1=0.01%），未知资金费及模型费用必须用 null，不能冒充 0。' },
  b("alerts", "ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER", "触发后清理其他类型预警", true, "某预警触发后清理同币种其他类型预警，减少重复决策。"),
  b("alerts", "ALERT_CLEAR_SIBLINGS_ON_TRIGGER", "触发后清理同类预警", true, "某预警触发后清理同币种同类的其他预警。"),
  n("alerts", "ALERT_DEFAULT_EXPIRES_MINUTES", "价格预警默认有效期（分钟）", 60, 1, 10080, "创建价格预警时未指定有效期的默认值，不修改已有预警。"),
  n("alerts", "ALERT_REWRITE_COOLDOWN_MINUTES", "预警改写冷却（分钟）", 10, 0, 1440, "限制相同预警被频繁重写；0 表示不设改写冷却。"),
  n("alerts", "ALERT_REWRITE_DELTA_RATIO", "预警改写最小价格变化（比例）", .002, 0, 1, "价格阈值变化达到该比例才值得改写；0.002 表示 0.2%。", false),
  b("alerts", "CLEAR_ALL_ALERTS_ON_START", "启动时清空普通预警", true, "重启时清除普通预警和过期提醒，保留仍有效的原扫描信号入场提醒。"),
  b("alerts", "CLEAR_EXPIRED_ALERTS_ON_START", "启动时清理过期预警", true, "启动时删除已过期预警；清空全部预警开启时，此项不再单独影响结果。"),
  b("alerts", "ENABLE_DEFAULT_COMPOSITE_ALERTS", "启用默认组合预警", false, "允许系统为默认币种创建组合预警，不代表直接执行交易。"),
  t("alerts", "DEFAULT_COMPOSITE_SYMBOLS", "默认组合预警币种", "XRP,ETH,BTC", "币种代码用英文逗号分隔，例如 XRP,ETH,BTC；仅启用默认组合预警时使用。"),
  n("alerts", "INDICATOR_COOLDOWN_SECONDS", "指标预警冷却（秒）", "", 0, 86400, "留空继承 SIGNAL_COOLDOWN_SECONDS，未配置时为 180 秒。"),
  n("alerts", "INDICATOR_DEFAULT_EXPIRES_MINUTES", "指标预警默认有效期（分钟）", 120, 1, 10080, "新建指标预警未显式指定过期时间时使用。"),
  t("alerts", "INDICATOR_DEFAULT_LOGIC", "指标组合默认逻辑", "and", "and 要求全部条件满足，or 任意条件满足即可；只影响未指定逻辑的新预警。", ["and", "or"]),
  n("alerts", "INDICATOR_MIN_CANDLES_COOLDOWN", "指标最少冷却 K 线数", 1, 0, 100, "触发后至少等待的 K 线数量；与时间冷却共同约束。"),
  n("alerts", "INDICATOR_REQUIRE_COUNT", "指标连续确认次数", 2, 1, 10, "连续满足指标条件的确认次数，用于过滤瞬时触发。"),
  ...[1, 2, 3].flatMap((level, i) => [
    n("circuit", `CIRCUIT_BREAKER_LEVEL${level}_LOSSES`, `${level} 级连续亏损次数`, [3, 5, 7][i], 1, 100, "累计连续亏损达到该次数触发对应熔断。三级次数必须严格递增。"),
    n("circuit", `CIRCUIT_BREAKER_LEVEL${level}_PAUSE_MS`, `${level} 级暂停时长（毫秒）`, [1800000, 7200000, 86400000][i], 1000, 604800000, "触发该级熔断后的暂停时间；1800000 为 30 分钟。各级暂停时长不得递减；不追溯缩短已触发的暂停。"),
  ]),
  n("circuit", "CIRCUIT_BREAKER_RESET_WINDOW_MS", "亏损计数重置窗口（毫秒）", 86400000, 60000, 2592000000, "超过此时间没有新亏损才允许重置连续亏损计数；86400000 为 24 小时。"),
  n("monitors", "ACCOUNT_RECORD_INTERVAL_MINUTES", "账户快照间隔（分钟）", 10, 1, 1440, "持久化账户权益历史的间隔，较大值减少数据库写入并降低曲线精度。"),
  b("monitors", "AUTO_RECOVER_TRANSIENT_READ_HALT", "自动恢复临时读取故障停机", true, "允许健康检查通过后恢复因临时读取失败造成的技术停机；不解除账户风控停机。"),
  b("monitors", "DISABLE_STRONG_REDUCE_EXEMPTION", "取消强趋势减仓豁免", false, "开启后取消强趋势下的减仓豁免，使相应减仓规则照常执行。"),
  n("monitors", "MAX_IDLE_HOURS_FOR_TRIAL", "试探交易空闲阈值（小时）", 2, .1, 168, "策略未指定 maxIdleHours 时的兜底空闲时长；仍须满足试探交易其他开仓检查。", false),
  b("monitors", "STRUCTURE_EXIT_OBSERVATION_ENABLED", "记录结构退出观察", true, "记录结构退出信号供分析；此开关不启用实际平仓。"),
  n("monitors", "STRUCTURE_EXIT_OBSERVATION_INTERVAL_SECONDS", "结构观察间隔（秒）", 60, 10, 3600, "结构退出观察任务的轮询间隔。"),
  b("monitors", "STRUCTURE_EXIT_OBSERVATION_REVIEW_ENABLED", "结构观察启用 AI 复核", false, "为结构退出观察增加 AI 复核，会消耗模型调用额度；不自动启用执行。"),
  n("monitors", "TRADE_RECONCILIATION_CHECK_SECONDS", "交易对账间隔（秒）", 60, 30, 3600, "定期核对订单及持仓状态；更长间隔会延迟发现状态差异。"),
  n("monitors", "STARTUP_TRADE_STATE_CHECK_RECONCILIATION_LIMIT", "全局对账检查数量上限", 20, 1, 100, "交易状态自检单次核对的最近对账记录数上限；也作为开仓前对账检查数量留空时的继承值。"),
  n("monitors", "STARTUP_TRADE_STATE_CHECK_MIN_SECONDS", "状态自检最短复用间隔（秒）", 30, 5, 3600, "两次交易状态自检之间的最短复用间隔，避免高频重复查交易所仓位与账本。"),
  n("monitors", "QUANT_PAPER_IDLE_HEARTBEAT_MS", "模拟账户空仓心跳间隔（毫秒）", 3600000, 5000, 86400000, "实盘模式下量化模拟账户空仓无变化时的最小观测落库间隔；3600000 为 1 小时，用于控制数据库体积增长。"),
  n("monitors", "RISK_FUNDING_FETCH_CONCURRENCY", "资金费率查询并发", 3, 1, 20, "风险监控查询资金费率的并发请求数，受交易所限流约束。"),
  n("monitors", "RISK_FUNDING_SYMBOL_LIMIT", "资金费率查询币种上限", 40, 1, 500, "单轮风险监控资金费率查询的币种数量上限。"),
  n("execution", "AI_LOOP_MAX_POSITIONS", "AI 循环独立最大持仓数", 1, 0, 10, "AI 交易循环自身最多同时持有的非量化逻辑仓位数（同时受全局 MAX_POSITIONS 约束；0 表示仅观察不新开仓），避免与 15m/4H 量化抢占全部槽位。"),
  n("execution", "AI_LOOP_MAX_LEVERAGE", "AI 循环独立杠杆上限", 3, 1, 20, "AI 交易循环新开仓时的最大杠杆倍数（同时不超过全局 MAX_LEVERAGE），用于与双量化引擎并行时控制小账户保证金占用。"),
  b("exitTuning", "RANGE_ADAPTIVE_EXIT_ENABLED", "震荡态中长单自适应收紧止盈", false, "当小时 ADX(14) 不高于震荡阈值时，按比例收紧中/长周期非量化持仓的分批止盈与移动止盈触发阈值，避免区间行情利润回吐；绝不放宽止损。"),
  n("exitTuning", "RANGE_ADAPTIVE_MAX_ADX", "震荡态自适应止盈 ADX 上限", 22, 5, 60, "小时 ADX(14) 不高于该值时判定为区间震荡环境并触发中长单自适应止盈收紧。"),
  n("exitTuning", "RANGE_ADAPTIVE_TRIGGER_SCALE", "震荡态止盈触发缩放系数", 0.7, 0.4, 1, "区间震荡环境下对中/长单分批止盈与移动止盈触发阈值的缩放倍数；0.7 表示收紧为原阈值的 70%，绝不大于 1。", false),
  b("exitTuning", "POST_TP1_BREAKEVEN_ENABLED", "TP1 成交后自动上移含费保本止损", false, "仅在非量化持仓首阶段分批止盈真实成交且仍有余仓后，将剩余仓位止损单向收紧至覆盖手续费的保本位；绝不在 TP1 前提前触发，也绝不放宽原止损。"),
  n("exitTuning", "POST_TP1_BREAKEVEN_BUFFER_PCT", "TP1 后保本止损手续费缓冲（%）", 0.18, 0.05, 2, "TP1 成交后剩余仓位保本止损相对入场价的正向盈利缓冲；0.18 表示 0.18%，覆盖双边吃单手续费与轻微滑点。", false),
  n("exitTuning", "PYRAMID_BREAKEVEN_BUFFER_PCT", "金字塔加仓保本止损缓冲（%）", 0.1, 0, 5, "开启金字塔加仓自动保本后，保本止损相对均价的盈利缓冲比例；0.1 表示 0.1%。", false),
  b("exitTuning", "DYNREDUCE_PROFIT_RUNNER_ENABLED", "盈利奔跑减仓阈值宽容", false, "开启后对处于浮盈中的持仓适当放宽动态减仓触发阈值，减少趋势中过早减仓。"),
  n("exitTuning", "DYNREDUCE_PROFIT_THRESHOLD_RELIEF", "盈利奔跑减仓宽容幅度", 0.15, 0, 0.5, "开启盈利奔跑宽容后，在基础减仓评分阈值上额外增加的宽容幅度；默认 0.15。", false),
  b("exitTuning", "LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED", "低效持仓退出豁免正浮盈仓位", false, "开启后只要持仓当前处于正浮盈状态，即豁免低效横盘时间退出。"),
  b("execution", "OPEN_POSITION_STATE_CHECK", "开仓前启用交易所/账本状态自检", true, "每次新开仓前核对交易所与本地持仓/挂单状态一致性，防止脏状态重复下单。"),
  b("execution", "OPEN_POSITION_STATE_SYNC", "开仓前发现状态漂移自动同步", false, "开仓前状态自检发现漂移时尝试自动触发一次持仓同步；默认关闭以保守拦截为主。"),
  b("execution", "OPEN_POSITION_STATE_CHECK_BLOCK", "状态自检发现不一致时阻断新开仓", true, "检测到本地与交易所仓位/订单状态不一致时拒绝继续开仓，避免风险敞口失控。"),
  b("execution", "OPEN_POSITION_STATE_CHECK_BLOCK_ON_ERROR", "状态自检接口报错时保守阻断", true, "开仓前状态自检查询失败时默认 fail-closed 拒绝开仓。"),
  b("execution", "FORWARD_BLOCK_AS_HARD_GATE", "前向验证阻断作为硬门槛", true, "将前向验证阻断结果用于开仓硬检查；关闭会改变开仓准入，其他风险检查仍保留。"),
  b("execution", "BINANCE_QUANT_BUDGET_IOC_ENABLED", "Binance 量化预算受限改用保护 IOC", false, "当市价保守滑点预算触发盈亏比拦截、但实时盘口仍满足阈值时，自动改用固定 0.03% 限价保护 IOC 下单；绝不放宽风控。"),
  { ...t("execution", "QUANT_ENTRY_COMPATIBILITY_MODE", "量化开仓兼容模式", "observe", "observe 仅记录预算与杠杆兼容告警；reject 严格拒绝超预算委托（启用量化超预算自动降杠杆前须设为拒绝模式）。", ["observe", "reject"]), optionLabels: { observe: "仅观察记录", reject: "严格拒绝" } },
  b("execution", "QUANT_AUTO_LOWER_LEVERAGE", "量化超预算自动降杠杆", false, "默认杠杆受交易所档位或风险预算限制时，允许按既定规则自动尝试更低杠杆而非直接放弃开仓；须同时将量化开仓兼容模式设为严格拒绝。"),
  { ...t("execution", "QUANT_CANDIDATE_EXECUTION_MODE", "量化候选执行前评估模式", "observe", "观察记录模式仅在排序阶段记录盘口与数量评估，执行前硬检查仍生效；强拦截模式在候选筛选阶段即淘汰不可执行候选。", ["observe", "enforce"]), optionLabels: { observe: "观察记录", enforce: "强拦截" } },
  { ...t("quantTuning", "QUANT_ADX_REGIME_GATE_MODE", "量化小时 ADX 状态质量闸门", "shadow", "根据小时 ADX(14) 过滤低质量伪趋势与强单边误判震荡：趋势/突破要求不低于趋势门槛，均值回归要求不高于震荡门槛。影子模式仅记录证据。", ["off", "shadow", "block"]), optionLabels: { off: "关闭", shadow: "影子对照", block: "开启拦截" } },
  n("quantTuning", "QUANT_TREND_MIN_ADX", "趋势/突破最低小时 ADX(14)", 25, 0, 60, "趋势回踩与放量突破要求的小时 ADX(14) 下限；25 过滤无方向锯齿震荡，实证可显著削减假突破回撤。", false),
  n("quantTuning", "QUANT_RANGE_MAX_ADX", "均值回归最高小时 ADX(14)", 22, 5, 60, "均值回归策略允许的最高小时 ADX(14)；避免在强单边行情中逆势抄底或摸顶。", false),
  { ...t("quantTuning", "QUANT_BTC_LEADER_FILTER_MODE", "山寨币 BTC 龙头共振守卫", "shadow", "仅作用于非 BTC 山寨币的趋势回踩与放量突破：当 BTC 处于反向小时趋势或显著反向波动时，按模式记录、减半头仓风险或直接拦截。", ["off", "shadow", "scale", "block"]), optionLabels: { off: "关闭", shadow: "影子对照", scale: "减半头仓(0.5R)", block: "直接拦截" } },
  n("quantTuning", "QUANT_BTC_LEADER_MIN_1H_RETURN_PCT", "BTC 龙头 1H 反向波动阈值（%）", 0.6, 0.05, 10, "BTC 跌破长均线且单小时反向波动达到该百分比时，触发山寨币龙头共振守卫；0.6 表示 0.6%。", false),
  { ...t("quantTuning", "QUANT_HTF_EXTREME_RISK_SCALE_MODE", "非强趋势大周期极值减半头仓", "shadow", "当小时 ADX 未达强趋势门槛、却在 72 小时区间前/后 15% 极值带顺边追单时，将单笔风险预算缩至 0.5R（严格只缩不放）。", ["off", "shadow", "scale"]), optionLabels: { off: "关闭", shadow: "影子对照", scale: "减半头仓(0.5R)" } },
  { ...t("quantTuning", "QUANT_PULLBACK_VOLUME_MODE", "趋势回踩成交量过滤方向", "min", "min 要求回踩放量（旧默认）；max 要求缩量回踩（抛压/买压衰竭，实证 25 天 10 币种显著翻正）；off 不限制回踩量比。", ["min", "max", "off"]), optionLabels: { min: "放量回踩(旧)", max: "缩量回踩(推荐)", off: "不限" } },
  n("quantTuning", "QUANT_PULLBACK_MAX_VOLUME_RATIO", "趋势回踩最大缩量比", 0.9, 0.3, 2, "仅在缩量回踩模式（max）生效：要求回踩 K 线成交量不高于 20 根均量的该倍数；0.9 表示 90%。", false),
  { ...t("quantTuning", "QUANT_RANGE_REVERSION_MODE", "震荡均值回归引擎模式", "legacy", "legacy 沿用旧均线夹角+中轴目标；rsi_extreme 启用低 ADX(<=22) 震荡态 RSI(14) 极值拐头反转 + BTC 瀑布保护，消除盲区与盈亏比不足。", ["legacy", "rsi_extreme"]), optionLabels: { legacy: "旧布林均值回归", rsi_extreme: "低ADX+RSI极值反转" } },
  n("quantTuning", "QUANT_RANGE_RSI_OVERSOLD", "震荡 RSI 超卖阈值（对称超买=100-值）", 26, 10, 40, "仅在 rsi_extreme 模式生效：26 表示前一根 15m RSI(14)<=26 拐头做多、>=74 拐头做空。", false),
  n("quantTuning", "QUANT_RANGE_RSI7_OVERSOLD", "震荡快周期 RSI(7) 超卖阈值（0=关闭）", 14, 0, 30, "仅在 rsi_extreme 模式生效：14 表示与 RSI(14) 互补，前一根 15m RSI(7)<=14 拐头做多、>=86 拐头做空（仍受低 ADX、2h 过冲与 BTC 瀑布保护）；0 表示关闭。", false),
  n("quantTuning", "QUANT_RANGE_STOP_CAP_PCT", "震荡反转价格止损上限（%）", 1.5, 0.5, 2.5, "仅在 rsi_extreme 模式生效，同时自动受超短线 -3% ROI 硬底（3%/杠杆）与单笔最大亏损预算双重约束，绝不放大金额风险。", false),
  n("quantTuning", "QUANT_RANGE_TARGET_ATR", "震荡反转目标 ATR 倍数", 2.6, 1.5, 3.5, "仅在 rsi_extreme 模式生效：配合 1.5x ATR 止损与 17bps 完整双边成本形成健康扣费盈亏比，避免主流币被 R:R 拦截。", false),
  n("quantTuning", "QUANT_RANGE_MIN_2H_RETURN_PCT", "震荡反转前2小时最小过冲幅度（%）", 1.5, 0, 10, "仅在 rsi_extreme 模式生效：要求拐头前 2 小时已出现该幅度的急跌/急拉过冲（0 表示关闭），实证 60 天三折全正，过滤低波慢阴跌。", false),
  b("quantTuning", "QUANT_RANGE_MAKER_ENTRY_ENABLED", "震荡反转被动 Maker(GTX) 挂单入场", false, "仅 Binance 正式/测试网 range_reversion 生效：以 Post-Only(GTX) 限价按设定偏离挂单入场，吃 Maker 2bps 费率并避免追价；超时自动撤单不追单。默认关闭，测试网核验后再开启。"),
  n("quantTuning", "QUANT_RANGE_MAKER_OFFSET_BPS", "震荡反转被动 Maker 偏离（基点）", 5, 1, 20, "仅开启被动 Maker(GTX) 入场时生效：做多在参考价下方、做空在参考价上方偏离该基点挂单（1 基点 = 0.01%），60 天 1 分钟微观仿真 5 bps 综合期望最优。", false),
  n("quantTuning", "QUANT_RANGE_MAKER_TTL_SECONDS", "震荡反转被动 Maker 等待超时（秒）", 180, 30, 300, "仅开启被动 Maker(GTX) 入场时生效：挂单等待成交的最长时间，超时自动撤单并按实际部分成交数量记账与挂止损；建议 120–180 秒。"),
  b("quantTuning", "QUANT_RANGE_PURE_EXIT_ENABLED", "震荡反转使用纯目标/硬止损/限时退出（免提前移动止盈截断）", false, "仅对带有冻结 QuantExitPolicy 的 multi_quant:range_reversion 持仓生效：跳过通用 scalp 早熟移动止盈与分批止盈，让仓位直达 2.6×ATR 目标、1.5×ATR 硬止损或 2h 限时退出（60 天三折回测净盈利提升 +81%）。不影响任何中长线/AI/趋势仓位。"),
  n("quantTuning", "QUANT_POST_SL_COOLDOWN_MINUTES", "量化同币同向止损后冷却（分钟，0=关闭）", 60, 0, 240, "同一币种同一方向发生亏损平仓/止损后，在冷却窗口内禁止立刻同向二次接单，避免单边急跌中连续接飞刀。60 天真实数据消融：净收益 +30.4%、PF 1.31→1.44、胜率 59.1%→60.9%。"),
  b("llmResting", "LLM_RESTING_LIMIT_ORDER_ENABLED", "开放中长线 LLM 被动限价挂单（GTX）", false, "允许 AI 在扫描器中长线（medium_term / long_term）回调场景下直接挂 Post-Only(GTX) 被动限价单，后台每 5 秒追踪成交/自动补挂原生止损，超时、结构失效或价格踏空自动撤单。"),
  b("llmResting", "PORTFOLIO_OPTIONS_MACRO_ENABLED", "组合 AI 注入 BTC/ETH 公开期权宏观波动率背景", false, "免密钥只读拉取 Binance 欧式期权公开接口（3 分钟缓存，4 秒超时容错），将 BTC/ETH 最近到期日的 ATM IV、RR25 偏度、MaxPain、PCR 及 OI 墙作为宏观波动率参考写入组合快照。"),
  n("llmResting", "LLM_RESTING_LIMIT_MAX_TTL_MINUTES", "中长线 LLM 挂单最长有效时间（分钟）", 60, 10, 240, "仅开放中长线 LLM 挂单时生效：单笔挂单允许等待的最长分钟数，默认 60 分钟，超时自动撤单避免隔夜陈旧挂单接飞刀。"),
  n("llmResting", "LLM_RESTING_LIMIT_MAX_CONCURRENT", "中长线 LLM 最大并发活动挂单数", 2, 1, 5, "仅开放中长线 LLM 挂单时生效：限制同时在交易所挂出的活动限价单总数（同币种限 1 笔，且持仓+挂单总数不超过最大持仓数），避免小资金过度占用保证金。"),
  n("llmResting", "LLM_RESTING_LIMIT_MAX_DISTANCE_PERCENT", "中长线 LLM 挂单距盘口最大偏离（%）", 2.5, 0.3, 5, "仅开放中长线 LLM 挂单时生效：限制挂单价距当前最优盘口的最大百分比距离（默认 2.5%），更远价位仍应走价格预警。", false),
  b("midterm4h", "MIDTERM_4H_TREND_ENGINE_ENABLED", "4H 双引擎趋势直通总开关（EMA20 GTX + Keltner 突破）", false, "绕开短线脉冲扫描器、零 LLM Token 消耗：共享并发池与同币互斥下协同运行 4H EMA20 被动回踩挂单 + 4H Keltner(2.2) 突破 Chandelier 追踪止盈，并接入 30D 资金费率 Z-Score 拥挤度拦截（3 年牛熊实证 CAGR 34.4% / MaxDD 9.4% / Calmar 3.65 / 6折全正）。"),
  b("midterm4h", "MIDTERM_4H_KELTNER_ENABLED", "4H Keltner 突破追踪子引擎", true, "仅总开关开启时生效：每根 4H 收盘检测首次突破 EMA20 ± 2.2×ATR（顺 EMA200、ER≥0.20、破带≤0.6×ATR 且 48h 同向累计≤10% 防末段追单、顺 BTC 4H+日线双宏观），以保护性 IOC 追势入场并启用 1.5R 保本 + Chandelier 2.8×ATR 原生移动止损（最长 14 天）。"),
  b("midterm4h", "MIDTERM_4H_EMA20_ENABLED", "4H EMA20 被动回踩子引擎（GTX）", true, "仅总开关开启时生效：EMA20/50/100/200 顺大周期排列 + ADX≥22 + ER≥0.25 + BTC 4H 同向，锚定 4H EMA20 挂 12 小时 Post-Only(GTX) 限价单（2.5×ATR 止损 / +2.0R 平半保本 / 4.0R 止盈 / 168h 限时）。"),
  t("midterm4h", "MIDTERM_4H_TREND_SYMBOLS", "4H 中长线直通引擎币种池", "ETH,SOL,BNB,XRP,DOGE,ADA,ZEC", "逗号分隔的主力流动性合约池（BTC 仅作宏观方向龙头过滤，3 年回测 7 大山寨主力全周期表现最优）。"),
  n("midterm4h", "MIDTERM_4H_TREND_MIN_ADX", "4H EMA20 最低 ADX", 22, 12, 40, "EMA20 回踩所需的最低 ADX(14) 趋势强度。", false),
  n("midterm4h", "MIDTERM_4H_TREND_MIN_ER", "4H EMA20 最低效率比", 0.25, 0.05, 0.6, "EMA20 回踩所需的最低 ER(20)，与突破阈值独立。", false),
  n("midterm4h", "MIDTERM_4H_KELTNER_MIN_ER", "4H Keltner 最低效率比", 0.2, 0.05, 0.6, "Keltner 突破所需的最低 ER(20)，与回踩阈值独立。", false),
  n("midterm4h", "MIDTERM_4H_TREND_SL_ATR_MULT", "4H 双引擎初始止损倍数（ATR）", 2.5, 1.2, 5, "两个引擎新开仓的初始止损距离，仍受最小止损距离约束。", false),
  n("midterm4h", "MIDTERM_4H_TREND_TP_R_MULTIPLE", "4H EMA20 目标止盈（R）", 4, 1.5, 6, "新回踩挂单的止盈距离，以初始风险 R 为单位。", false),
  { ...t("midterm4h", "MIDTERM_4H_POST_TP1_STOP_MODE", "4H EMA20 平半后余仓止损模式", "breakeven", "4H EMA20 GTX 触及 +2.0R 平半落袋后对余仓止损的处理方式：默认含费保本（最保守），可选收紧至 -0.5R 或保留原结构止损（365 天 7 币样本外对照 Calmar 4.62→4.93/4.94）。", ["breakeven", "half_risk", "keep_initial"]), optionLabels: { breakeven: "含费保本（+0.15%，默认保守）", half_risk: "收紧至 -0.5R（平衡回撤与呼吸空间）", keep_initial: "保留原结构止损（扛向 TP2）" } },
  n("midterm4h", "MIDTERM_4H_TREND_TTL_HOURS", "4H EMA20 挂单有效期（小时）", 12, 4, 24, "新 EMA20 GTX 挂单的最长等待时间，按整小时设置。", true),
  n("midterm4h", "MIDTERM_4H_TREND_RISK_PERCENT", "4H 中长线直通单笔风险占比（%）", 1.0, 0.2, 1.5, "按止损距计算的每笔最大止损占账户权益比例（默认 1.0%，硬顶 1.5%）。", false),
  n("midterm4h", "MIDTERM_4H_TREND_MAX_CONCURRENT", "4H 双引擎共享最大并发仓位/挂单数", 4, 1, 5, "限制双 4H 引擎共享的同时持仓与活动挂单总数（默认 4，仍受全局 MAX_POSITIONS 约束）。"),
  n("midterm4h", "MIDTERM_4H_TREND_MAX_SAME_SIDE", "4H 双引擎单向最大并发数", 2, 1, 5, "限制双 4H 引擎同一方向（全多或全空）的最大持仓与挂单总数（默认 2，730天6折实证 MaxDD 9.91%→6.14%、Calmar 3.22→4.24、6/6全正）。"),
  { ...t("midterm4h", "MIDTERM_4H_FUNDING_FILTER_MODE", "4H 资金费率拥挤度滤网模式", "z_block", "双 4H 引擎共用：在杠杆过度拥挤时拦截或缩仓顺势追单（3 年回测将最大回撤由 11.4% 降至 9.4%、Calmar 2.80→3.65，样本外 8 币净收益翻倍）。", ["z_block", "abs_block", "z_half", "off"]), optionLabels: { z_block: "30D Z-Score 硬拦截（Z>2.0 或 |FR|>0.04%，推荐）", abs_block: "绝对费率硬拦截（同向 FR>0.04%）", z_half: "Z-Score 软缩仓（Z>1.8 仓位减半）", off: "关闭资金费率滤网" } },
  n("midterm4h", "MIDTERM_4H_KELTNER_MULT", "4H Keltner 通道宽度倍数（ATR）", 2.2, 1.5, 3.5, "Keltner 突破通道半宽 = 4H ATR14 × 倍数（默认 2.2，实证 2.0–2.4 平原稳健）。", false),
  n("midterm4h", "MIDTERM_4H_KELTNER_TRAIL_ATR", "4H Keltner Chandelier 追踪止损倍数（ATR）", 2.8, 1.8, 4.5, "触及 1.2R 或 1.5R 保本后，按持仓极值回撤该倍数 4H ATR 自动单向收紧原生止损（默认 2.8）。", false),
  n("midterm4h", "MIDTERM_4H_KELTNER_MAX_EXT_ATR", "4H Keltner 突破防追高上限（ATR）", 0.6, 0.3, 3.0, "突破 K 线收盘超出通道上/下轨的最大 ATR 倍数（默认 0.6，过滤暴力插针过延追单）。", false),
  n("midterm4h", "MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT", "4H Keltner 突破前 48h 累计涨跌幅上限（%，0=关闭）", 10, 0, 50, "突破 4H 收盘相对 48 小时（12 根 4H 棒）前的同向累计涨跌幅超过该阈值时拦截（默认 10%），防止连续急跌/急涨末段在地板/天花板追单（3 年样本外 8 币 Calmar +135%）。", false),
  n("midterm4h", "MIDTERM_4H_KELTNER_RSI_EXHAUSTION", "4H Keltner 极端 RSI14 衰竭拦截阈值（0=关闭）", 25, 0, 40, "突破 4H 收盘时若空单 RSI14 < 该值或多单 RSI14 > (100-该值) 则拒绝追突破（默认 25，730天6折回测 Calmar 3.22→3.79、最差半年折回撤降64%）。", false),
  b("midterm4h", "MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED", "4H 共振方向反转中途离场（BTC+本币）", true, "仅对 4H EMA20 回踩持仓生效：每根 4H K 线收盘评估，仅当 BTC 4H EMA20/50 宏观方向反穿且持仓标的在开仓后连续 2 根 4H 收盘反破 EMA20 时主动平仓离场（过滤单币洗盘，硬止损笔数降 30%）。"),
  n("execution", "OPEN_IOC_PROTECTION_PERCENT", "IOC 开仓保护价差（%）", .1, .01, 2, "IOC 限价相对参考价的保护幅度，0.1 表示 0.1%；过小可能无法成交。", false),
  n("execution", "OKX_OPEN_IOC_PROTECTION_PERCENT", "OKX IOC 保护价差（%）", "", .01, 2, "留空继承通用 IOC 保护价差；显式设置后仅对 OKX 生效。", false),
  n("execution", "OPEN_TICKER_ORDERBOOK_MAX_DEVIATION_PERCENT", "Ticker 与盘口最大偏差（%）", 2, .01, 10, "开仓时行情价与盘口偏差超过此值则拒绝；2 表示 2%。", false),
  n("execution", "OPEN_POSITION_STATE_CHECK_RECONCILIATION_LIMIT", "开仓前对账检查数量", "", 1, 100, "留空继承 STARTUP_TRADE_STATE_CHECK_RECONCILIATION_LIMIT，未设置时为 20；限制开仓前检查的对账记录数。"),
  n("quantTuning", "QUANT_AI_LOW_CONFIDENCE_MAX_REFRESH_MINUTES", "低置信度 AI 最长刷新间隔（分钟）", 120, 1, 480, "低置信度时的刷新上限；实际值至少为当前 AI 基础刷新间隔。"),
  n("execution", "QUANT_UNAVAILABLE_INSTRUMENT_RETRY_MINUTES", "不可交易合约重试间隔（分钟）", 60, 1, 240, "合约不可用后的重试等待，避免反复请求已下架或受限合约。"),
  n("execution", "SCALP_TAKER_FEE_RATE", "短线吃单手续费率（比例）", "", 0, .01, "留空继承 PAPER_TRADING_FEE_RATE，未设置时为 0.0005；0.0005 表示 0.05%。用于成本估算，不改变交易所实际收费。", false),
  b("scanner", "SCANNER_SIGNAL_PIPELINE_ENABLED", "信号扫描过滤管线开关", false, "默认关闭。开启后运行 12 路市场信号扫描过滤、聚合与信号流推送；关闭时仅保留底层行情供给，不影响 15m 多策略量化与 4H 中长线趋势引擎，显著节省 CPU 与数据库写入。"),
  n("scanner", "TRADING_SYMBOL_UNIVERSE_LIMIT", "交易候选池数量", 50, 1, 500, "交易币种池的数量上限，旧变量 SCANNER_CANDIDATE_POOL_SIZE 只在本项未设置时作为兼容后备。"),
  n("scanner", "SCANNER_EXPLORATION_SLOTS", "候选池探索席位", 5, 0, 166, "给非主要候选币种保留的探索席位；最多使用候选池大小的三分之一。"),
  b("scanner", "SCANNER_EXCLUDE_TOKENIZED_STOCK_CONTRACTS", "扫描排除美股代币合约", true, "从普通加密币种扫描范围排除美股代币合约，由独立美股模块处理。"),
  b("scanner", "SCANNER_DEDUP_DISABLE_SAME_LEVEL_BYPASS", "禁止同等级信号绕过去重", true, "开启后同等级重复信号也必须满足去重规则，减少重复处理。"),
  b("scanner", "SCANNER_DEDUP_GRADE_UPGRADE_BYPASS", "允许等级升级绕过去重", false, "同币冷却期内若新信号等级高于上次，允许提前放行；默认关闭以防反复触发。"),
  n("scanner", "SCANNER_DEDUP_MIN_SCORE_DELTA", "去重提分放行阈值", 20, 0, 100, "同币同向冷却期内，新信号评分较上次高出不少于该分值时允许提前放行；默认 20 分。", false),
  b("scanner", "SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY", "均线排列仅作背景加分", false, "开启后均线排列过滤器仅作为趋势背景评分依据，不单独作为主结构触发信号。"),
  b("scanner", "SCANNER_LLM_RR_READ_ONLY_REVIEW", "低盈亏比信号只读 AI 复核", false, "允许盈亏比不足的扫描信号进入只读 AI 复核并记录提醒，禁止直接开仓；会增加模型调用。"),
  b("scanner", "SCANNER_FETCH_OI_IF_MISSING", "补查缺失持仓量", true, "衍生品数据缺少 OI 时允许额外请求，增加数据完整度和 API 消耗。"),
  n("scanner", "SCANNER_DERIVATIVE_ENRICH_MAX_FETCHES", "单轮衍生品补查上限", 10, 1, 200, "扫描衍生品数据补齐的请求预算。"),
  n("scanner", "SCANNER_PROCESS_TASK_TIMEOUT_MS", "扫描任务超时（毫秒）", 12000, 1000, 120000, "单个扫描处理任务的超时预算，超时任务按既有降级逻辑处理。"),
  n("scanner", "SCANNER_WS_MAX_SUBSCRIPTIONS", "扫描 WebSocket 订阅上限", 50, 1, 500, "限制扫描器行情订阅数量，超出部分遵循现有轮询策略。"),
  n("scanner", "SCANNER_WS_START_TIMEOUT_MS", "扫描 WebSocket 启动超时（毫秒）", 8000, 1000, 120000, "等待扫描行情连接就绪的最长时间，超时后使用现有降级路径。"),
  n("scanner", "SCANNER_SCALP_15M_REVERSAL_THRESHOLD_PCT", "15 分钟反转阈值（%）", .08, .01, 10, "短线风险检查识别 15 分钟价格反向变动的阈值；0.08 表示 0.08%。", false),
  n("scanner", "SCANNER_SCALP_15M_STRUCTURE_MIN_PRICE_CHANGE_PCT", "15 分钟结构最小变化（%）", .2, .001, 10, "短线结构方向判断要求的最小价格变化；0.2 表示 0.2%。", false),
  b("review", "SCANNER_LLM_REVIEW_SCHEDULE_ENABLED", "启用定时复盘", false, "定期汇总扫描信号并生成复盘；仍受自动交易总开关约束。"),
  b("review", "SCANNER_LLM_REVIEW_USE_LLM", "复盘调用 AI", true, "定时复盘时是否使用模型分析；启用会消耗模型额度。"),
  n("review", "SCANNER_LLM_REVIEW_INTERVAL_MINUTES", "复盘间隔（分钟）", 1440, 60, 10080, "定时复盘的调度间隔；1440 表示每天。"),
  n("review", "SCANNER_LLM_REVIEW_WINDOW_HOURS", "复盘回看窗口（小时）", 24, 1, 168, "每轮复盘纳入的历史信号时间范围。"),
  n("review", "SCANNER_LLM_REVIEW_LIMIT", "复盘信号数量上限", 100, 10, 500, "单轮复盘最多使用的历史信号数量。"),
  b("exchange", "BINANCE_WS_CANDLES_ENABLED", "Binance K 线 WebSocket", false, "允许订阅 Binance K 线流；仍受 Binance 总 WebSocket 开关约束。"),
  b("exchange", "OKX_USE_WEBSOCKET", "OKX WebSocket 行情", true, "关闭后使用 REST 行情；适合排查连接成功但无行情的情况。"),
  b("exchange", "OKX_WS_CANDLES_ENABLED", "OKX K 线 WebSocket", false, "允许订阅 OKX K 线流，仅在 OKX WebSocket 开启时有效。"),
  n("exchange", "OKX_CONTRACT_LIST_TTL_MS", "OKX 合约列表缓存（毫秒）", 600000, 1000, 86400000, "OKX 可交易合约列表的缓存寿命，600000 表示 10 分钟。"),
  n("exchange", "RUBIK_RATIO_LIMIT", "Rubik 比率数据默认条数", 24, 1, 100, "工具调用没有指定 limit 时使用，多空比等数据接口仍受交易所上限约束。"),
  n("exchange", "RUBIK_TAKER_LIMIT", "Rubik 主动成交默认条数", 24, 1, 100, "工具调用没有指定 limit 时使用的主动买卖成交数据条数。"),
  n("exchange", "SPREAD_ALERT_FUNDING_THRESHOLD_PCT", "价差预警资金费率阈值（%）", .05, 0, 100, "价差预警未传入自定义阈值时使用，0.05 表示 0.05%。", false),
  n("exchange", "SPREAD_ALERT_PRICE_THRESHOLD_PCT", "价差预警价格阈值（%）", .2, 0, 100, "价差预警未传入自定义阈值时使用，0.2 表示 0.2%。", false),
  n("api", "API_FRONTEND_EXCHANGE_TIMEOUT_MS", "看板交易所查询超时（毫秒）", 3500, 1000, 120000, "看板查询交易所的等待预算，不修改交易执行的超时。"),
  n("api", "API_FRONTEND_ROUTE_TIMEOUT_MS", "看板路由超时（毫秒）", 5000, 1500, 120000, "看板路由响应预算，超时按已有降级响应处理。"),
  n("api", "API_PRICE_CACHE_TTL_MS", "价格新鲜缓存（毫秒）", 5000, 1000, 3600000, "看板价格数据在此期限内直接复用，不影响开仓报价新鲜度检查。"),
  n("api", "API_PRICE_STALE_TTL_MS", "价格故障缓存保留（毫秒）", 120000, 1000, 86400000, "上游不可用时看板允许使用的旧价格最大年龄，必须不小于新鲜缓存期限。"),
  n("api", "API_RECENT_EVENT_LIMIT", "看板最近事件上限", 80, 20, 200, "看板最近事件接口最多返回的记录数量。"),
  n("api", "API_SCANNER_STATUS_CACHE_TTL_MS", "扫描状态新鲜缓存（毫秒）", 1500, 500, 3600000, "短时间复用扫描器状态，减少查询开销。"),
  n("api", "API_SCANNER_STATUS_STALE_TTL_MS", "扫描状态故障缓存（毫秒）", 30000, 500, 86400000, "扫描状态查询失败时允许使用的旧状态年龄，必须不小于新鲜缓存期限。"),
  n("api", "API_SLOW_REQUEST_WARN_MS", "慢请求告警阈值（毫秒）", 1500, 250, 120000, "路由响应超过该耗时记录慢请求告警，不主动终止请求。"),
  n("api", "CONFIG_APPLY_REFRESH_TIMEOUT_MS", "配置应用刷新超时（毫秒）", 8000, 1000, 120000, "普通运行配置应用时等待服务刷新的预算；不用于将重启配置热加载。"),
  n("jobs", "BACKGROUND_JOB_MAX_CONCURRENCY", "后台任务最大并发", 1, 1, 16, "后台作业同时执行数量；过高会增加 CPU、内存与数据库压力。"),
  n("jobs", "BACKGROUND_JOB_QUEUE_MAX", "后台任务排队上限", 20, 1, 1000, "待执行后台任务数量上限，满队列按已有逻辑拒绝新任务。"),
  n("jobs", "MARKET_CACHE_FETCH_TIMEOUT_MS", "行情缓存补查超时（毫秒）", 12000, 1000, 120000, "行情缓存未命中后等待数据获取的预算。"),
  n("jobs", "MARKET_CACHE_TTL_MS", "行情 K 线缓存寿命（毫秒）", 120000, 1000, 3600000, "共享行情 K 线缓存的有效时长；120000 表示 2 分钟。"),
  n("jobs", "MARKET_CACHE_MIN_FETCH_INTERVAL_MS", "行情补查最小间隔（毫秒）", 150, 0, 60000, "共享行情缓存发起连续交易所请求的最短间隔，用于平滑限流压力。"),
  n("jobs", "MARKET_CACHE_MAX_CONCURRENCY", "行情补查最大并发", 10, 1, 100, "共享行情缓存同时访问交易所接口的最大并发请求数。"),
  n("jobs", "MARKET_CACHE_MAX_ENTRIES", "行情缓存最大条目", 2048, 1, 100000, "限制行情缓存规模，较大值占用更多内存。"),
  n("jobs", "MARKET_INDICATOR_CACHE_MAX_ENTRIES", "指标缓存最大条目", 2048, 1, 100000, "限制技术指标计算结果缓存规模。"),
  n("jobs", "FUNDING_RATE_CACHE_TTL_MS", "资金费率缓存寿命（毫秒）", 300000, 30000, 86400000, "统一资金费率缓存的有效时长；300000 表示 5 分钟。"),
  n("jobs", "OPEN_INTEREST_CACHE_TTL_MS", "持仓量缓存寿命（毫秒）", 300000, 30000, 86400000, "统一未平仓量（OI）缓存的有效时长；300000 表示 5 分钟。"),
  n("jobs", "TRADABLE_UNIVERSE_TTL_MS", "可交易币种缓存（毫秒）", 600000, 60000, 86400000, "交易所可交易币种集合的缓存寿命。"),
  n("jobs", "TRADABLE_UNIVERSE_EMPTY_TTL_MS", "空币种集合重查间隔（毫秒）", 60000, 10000, 3600000, "上游返回空集合时的短缓存期限，避免持续密集重试。"),
  n("jobs", "NOTIFICATION_DEDUP_WINDOW_MS", "通知去重窗口（毫秒）", 1800000, 0, 86400000, "相同通知在此窗口内抑制重复发送；1800000 表示 30 分钟。"),
  b("retention", "DATA_RETENTION_ENABLED", "启用定时数据保留清理", true, "每小时按小批次清理超期过程表与评估表并执行增量空间回收；永久保留订单、成交、持仓、资金费和研究窗口账本。"),
  n("retention", "DATA_RETENTION_GATE_DAYS", "扫描过程保留天数", 14, 0, 3650, "清理过期的扫描候选、聚合和前瞻诊断。保留关联交易、风控和待结算证据。0 关闭扫描过程的时间及行数清理。"),
  n("retention", "DATA_RETENTION_SNAPSHOT_DAYS", "组合快照在线保留天数", 60, 0, 3650, "到期后压缩归档无交易关联的已结束快照。历史详情自动还原，成交与订单回执永久保留。0 关闭归档。"),
  n("retention", "DATA_RETENTION_PROCESS_DAYS", "过程类数据保留天数", 30, 1, 3650, "trading_signals、regime_signals、已处理 market_signals 及量化评估日志的默认保留天数。"),
  n("retention", "DATA_RETENTION_EVALUATION_DAYS", "评估类数据保留天数", 90, 1, 3650, "已完成的前向评估、门控影子结算结果与信号复盘的默认保留天数。"),
  n("retention", "DATA_RETENTION_BATCH_SIZE", "单批清理记录数", 500, 1, 5000, "每次短事务最多删除的行数，避免大事务阻塞实时交易写入。"),
  n("retention", "DATA_RETENTION_MAX_BATCHES", "每轮每表最大清理批数", 4, 1, 100, "每小时单表最多执行的清理批次数，用于控制单轮磁盘 IO 上限。"),
  { group: "retention", key: "DATA_RETENTION_TABLE_DAYS", label: "按表覆盖保留天数（JSON）", type: "json", defaultValue: "", help: '留空全部沿用过程/评估默认天数；0 表示跳过该表。示例：{"quant_events":7,"market_signals":14}。仅允许已登记的可清理过程表与评估表，交易审计表不可清理。' },
  n("retention", "QUANT_RESEARCH_SNAPSHOT_COMPACT_DAYS", "未通过研究快照压缩天数", 14, 1, 3650, "未通过 OOS 初筛且未关联规则版本的研究记录超过此天数后，压缩冗余逐笔明细以释放空间，保留窗口汇总与复现依据。"),
  b("retention", "SCANNER_GATE_EVENT_PERSIST_NO_PRIMARY_STRUCTURE", "落库无主结构扫描空转日志", false, "默认关闭（按 5 分钟聚合汇总落库，大幅减少扫描门控表膨胀）；仅排查主结构过滤细节时临时开启。"),
  n("retention", "RUNTIME_MONITORING_SLOW_FILTER_MS", "慢过滤器写盘阈值（毫秒）", 500, 50, 60000, "仅耗时达到此阈值或报错的过滤器事件写入 runtime-monitoring.jsonl，控制诊断日志体积。"),
  b("retention", "RUNTIME_MONITORING_VERBOSE_FILTERS", "全量记录过滤器运行日志", false, "开启后所有过滤器开始/结束事件均写入 runtime-monitoring.jsonl，仅短时排障使用，注意磁盘增长。"),
  b("retention", "EXECUTION_COST_EVIDENCE_INCLUDE_PASSIVE_QUOTES", "落库被动盘口成本采样", false, "默认仅在真实开平仓生命周期内写入盘口与合约成本证据；开启后会记录全部被动采样，显著增大日志体积。"),
  b("scannerLab", "SCANNER_LAB_CAPTURE", "采集扫描快照", true, "关闭后停止新增快照，已有快照仍可回放。不会启停扫描器。"),
  { ...t("scannerLab", "SCANNER_LAB_SOURCE", "默认回放数据", "history", "重载后在回测页读取当前参数。不修改实盘扫描参数。", ["history","capture"]), optionLabels: { history:"合约 K 线近似", capture:"实采扫描快照" } },
  t("scannerLab", "SCANNER_LAB_SYMBOLS", "默认回放币种", "BTC,ETH", "最多三个币种，用英文逗号分隔。币种数乘回看小时数不能超过 96。"),
  n("scannerLab", "SCANNER_LAB_HOURS", "默认回看小时数", 24, 1, 72, "最多 72 小时，币种数乘回看小时数不能超过 96。"),
  n("scannerLab", "SCANNER_LAB_FEE_BPS", "单边手续费（基点）", 5, 0, 100, "仅用于扫描器回放，往返扣除两次。", false),
  n("scannerLab", "SCANNER_LAB_SLIPPAGE_BPS", "单边滑点（基点）", 2, 0, 200, "仅用于扫描器回放，往返扣除两次。", false),
  t("scannerLab", "SCANNER_LAB_HORIZON", "默认评估窗口（分钟）", "60", "只切换报告的初始显示窗口，三个窗口均会计算。", ["15","60","240"]),
  b("backtest", "BACKTEST_FUNDING_HISTORY_FETCH_ENABLED", "回补历史资金费率", true, "回测数据准备时允许获取历史资金费率。"),
  n("backtest", "BACKTEST_FUNDING_INTERVAL_HOURS", "资金费率结算间隔兜底（小时）", 8, 1, 24, "缺少结算间隔信息时使用，不覆盖交易所明确提供的结算时间。", false),
  b("backtest", "INTELLIGENT_BACKTEST_BLOCK_DATA_GAPS", "数据缺口阻断验证通过", true, "数据缺口达到阈值时阻止验证通过，避免用不完整样本上线。"),
  b("backtest", "INTELLIGENT_BACKTEST_BLOCK_LOW_FUNDING_COVERAGE", "低资金费率覆盖阻断", true, "资金费率覆盖不足时阻止验证通过。"),
  b("backtest", "INTELLIGENT_BACKTEST_BLOCK_STALE_DATA", "过期数据阻断", true, "最新样本落后超过设定时长时阻止验证通过。"),
  n("backtest", "INTELLIGENT_BACKTEST_FUNDING_BACKFILL_MAX_AGE_HOURS", "资金费率回补新鲜度（小时）", 12, 1, 720, "资金费率回补检查的最大数据年龄。", false),
  n("backtest", "INTELLIGENT_BACKTEST_FUNDING_COVERAGE_WARN", "资金费率覆盖下限（比例）", .8, 0, 1, "0.8 表示 80% 的资金费率覆盖；结合低覆盖阻断开关判断。", false),
  n("backtest", "INTELLIGENT_BACKTEST_MAX_GAPS_BLOCK", "允许数据缺口数量阈值", 20, 1, 10000, "缺口数量达到阻断条件时验证失败，配合数据缺口阻断开关。"),
  n("backtest", "INTELLIGENT_BACKTEST_MAX_GAP_HOURS_BLOCK", "单个缺口时长阈值（小时）", 6, .01, 720, "最长数据缺口超过阈值时阻断验证通过。", false),
  n("backtest", "INTELLIGENT_BACKTEST_STALE_HOURS_BLOCK", "数据过期阈值（小时）", "", .01, 720, "留空按 K 线周期计算：至少 2 小时，或周期分钟数除以 30。", false),
  n("simulation", "INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT", "回测单边滑点（%）", "", 0, 10, "0.18 表示 0.18%；留空沿用 BACKTEST_SLIPPAGE_PERCENT，否则使用独立默认 0.18%。不用于实际下单。", false),
  n("simulation", "INTELLIGENT_BACKTEST_FINAL_HOLDOUT_FRACTION", "最终留出样本比例", .2, .1, .4, "0.2 表示保留最后 20% 样本用于最终独立验证。", false),
  n("simulation", "INTELLIGENT_BACKTEST_WALK_FORWARD_FOLDS", "滚动验证折数", 3, 2, 5, "滚动样本外验证分段数，更多折数增加计算量。"),
  n("simulation", "INTELLIGENT_BACKTEST_WALK_FORWARD_CANDIDATES", "滚动验证候选数量", "", 1, 10000, "留空验证全部候选；实际数量不超过本次候选总数。"),
  b("simulation", "INTELLIGENT_BACKTEST_BLOCK_MONTE_CARLO", "蒙特卡洛检验阻断", false, "开启后蒙特卡洛风险检验失败会阻止验证通过。"),
  n("simulation", "INTELLIGENT_BACKTEST_MONTE_CARLO_ITERATIONS", "蒙特卡洛迭代次数", 300, 50, 5000, "随机重采样次数；越大结果越稳定，计算时间越长。"),
  n("simulation", "INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_LOSS_PROBABILITY", "最大亏损概率（比例）", .45, 0, 1, "0.45 表示随机模拟中最多允许 45% 的亏损概率。", false),
  n("simulation", "INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_P90_DRAWDOWN_PCT", "P90 最大回撤（%）", 12, .1, 100, "模拟回撤的第 90 百分位上限；12 表示 12%。", false),
  n("simulation", "INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_P10_RETURN_PCT", "P10 最低收益（%）", -2, -100, 10000, "模拟收益的第 10 百分位下限；-2 表示 -2%。", false),
  n("simulation", "INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_TRADES", "蒙特卡洛最少交易数", "", 5, 10000, "留空由本轮最少交易数推导，默认限制在 10 到 30 笔之间。"),
  n("backtestAi", "BACKTEST_JOB_ABANDON_AFTER_MINUTES", "回测任务失联阈值（分钟）", 180, 5, 10080, "任务超过此时间未正常更新后按遗弃任务处理。"),
  t("backtestAi", "BACKTEST_LLM_MODEL", "回测分析模型", "", "留空继承主 AI 模型；需使用当前模型服务支持的模型名称。"),
  b("backtestAi", "BACKTEST_RESEARCH_ENABLED", "启用受限 AI 回测研究", false, "默认关闭；开启后仍需本轮启用 AI 分析或研究候选。诊断只读，候选仅限研究模式且禁止强制应用。"),
  n("backtestAi", "BACKTEST_RESEARCH_MAX_CANDIDATES", "研究候选预算", 3, 1, 6, "每实验最多一次候选调用；超量整批拒绝，不自动重试。"),
  n("backtestAi", "BACKTEST_RESEARCH_MAX_TOKENS", "研究输出 token 上限", 1800, 128, 4000, "每次诊断或候选调用的输出上限；费用无报价时显示未知。"),
  n("backtestAi", "BACKTEST_RESEARCH_TIMEOUT_MS", "研究调用超时（毫秒）", 12000, 10, 60000, "超时取消请求并使用规则诊断，禁止追加重试预算。"),
  b("simulation", "BACKTEST_EXECUTION_STRESS_ENABLED", "启用独立执行压力报告", false, "默认关闭；仅作研究，不替换基线收益或质量门槛。没有历史结算和合约规则时明确缺失。"),
  n("simulation", "BACKTEST_STRESS_SEED", "压力抽样种子", 20261018, 1, 2147483647, "实验入队冻结，重复计算使用相同伪随机序列。"),
  n("simulation", "BACKTEST_STRESS_ITERATIONS", "压力抽样次数", 200, 50, 1000, "同时计算逐笔和时间块重采样。"),
  n("simulation", "BACKTEST_STRESS_BLOCK_HOURS", "时间块长度（小时）", 24, 1, 168, "按 UTC 固定时段聚合含空块；选参前固定，不按留出结果调整。"),
  n("backtestAi", "INTELLIGENT_BACKTEST_PERF_WARN_MS", "回测总耗时告警（毫秒）", 60000, 1, 86400000, "回测耗时超过阈值记录性能告警，不主动停止回测。"),
  n("backtestAi", "INTELLIGENT_BACKTEST_STAGE_WARN_MS", "回测阶段耗时告警（毫秒）", 20000, 1, 86400000, "单阶段耗时超过阈值记录性能告警。"),
  b("quantResearch", "QUANT_RESEARCH_PIPELINE_ENABLED", "启用量化规则自动研究流水线", false, "定时拉取连续 K 线、执行独立样本外 OOS 研究、自动注册通过版本并启动影子对照；绝不自动启用实盘规则。"),
  n("quantResearch", "QUANT_RESEARCH_PIPELINE_INTERVAL_MINUTES", "研究流水线间隔（分钟）", 360, 30, 10080, "流水线调度与巡检周期；360 表示每 6 小时检查一次新独立留出窗口与待收敛研究/影子任务。"),
  n("quantResearch", "QUANT_RESEARCH_PIPELINE_WINDOW_BARS", "研究窗口 K 线数量", 2400, 800, 10000, "单次独立研究使用的连续已收盘 K 线根数（15m 周期 2400 根约 25 天，留出验证约 9 天）。"),
  n("quantResearch", "QUANT_RESEARCH_PIPELINE_MAX_SHADOWS", "自动影子试验并发上限", 3, 1, 5, "流水线自动启动的并发影子对照数量上限（硬上限 5，每币最多 1 个）。"),
  n("quantResearch", "QUANT_RESEARCH_PIPELINE_SYMBOL_COOLDOWN_MINUTES", "同币研究冷却（分钟）", 360, 30, 10080, "单币研究失败或刚完成后再次尝试前的最短冷却时长，避免重复消耗模型额度。"),
  t("quantResearch", "QUANT_RESEARCH_PIPELINE_SYMBOLS", "研究币种覆盖列表", "", "逗号分隔的不带 USDT 币种（如 BTC,ETH,SOL）；留空自动跟随当前多策略量化启用的币种列表。"),
  b("quantResearch", "QUANT_RESEARCH_PIPELINE_AUTO_REGISTER", "OOS 通过后自动注册版本", true, "研究通过独立样本外 OOS 初筛后自动写入不可变规则版本；关闭时仅记录研究报告，不注册版本也不启动影子对照。"),
  b("quantResearch", "QUANT_RESEARCH_PIPELINE_AUTO_START_SHADOW", "OOS 通过后自动启动影子对照", true, "研究通过独立 OOS 初筛后自动注册不可变版本并开启不下单的实时影子对照。"),
  b("quantResearch", "QUANT_RESEARCH_PIPELINE_AUTO_VERIFY_SHADOW", "影子结束后自动逐笔复核", true, "影子试验结束后自动执行逐笔、数量约束与资金费复核并发送通知，仍需人工确认是否试用。"),
  n("quantResearch", "QUANT_RESEARCH_PIPELINE_MAX_STALE_HOURS", "研究数据最大滞后（小时）", 2, 1, 48, "最新已收盘 K 线距当前时间超过该小时数时跳过本轮自动研究，避免使用陈旧行情产出候选规则。"),
  t("stock", "TOKENIZED_STOCK_CONTEXT_MODEL_NAME", "背景分析模型", "", "美股代币背景分析使用的模型；留空沿用现有模型回退逻辑。"),
  n("stock", "TOKENIZED_STOCK_CONTEXT_PROMPT_MAX_CHARS", "背景提示词最大字符数", 2400, 500, 100000, "限制背景材料注入提示词的字符数，影响模型上下文成本。"),
  n("stock", "TOKENIZED_STOCK_CONTEXT_RETENTION_DAYS", "背景分析保留天数", 14, 1, 3650, "超过保留期的历史背景分析可被清理，不影响交易审计记录。"),
  n("stock", "TOKENIZED_STOCK_CONTEXT_TIMEOUT_SECONDS", "背景分析超时（秒）", 120, 15, 1800, "背景分析模型单次调用的等待预算。"),
  n("stock", "TOKENIZED_STOCK_CONTRACT_LLM_MAX_OUTPUT_TOKENS", "合约决策最大输出 Token", 1600, 500, 8000, "美股代币合约 AI 决策单次最大输出长度。"),
  n("stock", "TOKENIZED_STOCK_CONTRACT_LLM_MAX_STEPS", "合约决策最大步骤数", 8, 1, 20, "限制一次 AI 决策的工具调用推理步骤。"),
  n("stock", "TOKENIZED_STOCK_CONTRACT_LLM_TEMPERATURE", "合约决策温度", .1, 0, 1, "合约决策模型输出随机性。", false),
  n("stock", "TOKENIZED_STOCK_CONTRACT_LLM_TIMEOUT_SECONDS", "合约决策超时（秒）", 180, 30, 600, "美股代币合约决策模型的等待预算。"),
  n("stock", "TOKENIZED_STOCK_CONTRACT_MAX_PRICE_DEVIATION_PCT", "参考股价最大偏差（比例）", .05, .001, 1, "合约价格相对参考股价的最大偏差；0.05 表示 5%，不是 0.05%。", false),
];

/** Remaining restart-only consumers require startup actions or rebuilding live WS/scanner state. */
export const ADVANCED_RESTART_REASONS: Record<string, string> = {
  CLEAR_ALL_ALERTS_ON_START: "仅进程启动时清理普通预警，有效的扫描入场提醒跨重启保留",
  CLEAR_EXPIRED_ALERTS_ON_START: "仅进程启动时执行清理；线上重载不会删除当前预警",
  ENABLE_DEFAULT_COMPOSITE_ALERTS: "启动时初始化默认预警，避免重载重复创建或覆盖现有预警",
  DEFAULT_COMPOSITE_SYMBOLS: "启动时初始化默认预警币种，不追溯修改已有预警",
  BINANCE_WS_CANDLES_ENABLED: "交易所客户端创建时绑定订阅；需重建连接和在途回调",
  OKX_USE_WEBSOCKET: "交易所客户端创建时选择连接方式；需重建连接和在途回调",
  OKX_WS_CANDLES_ENABLED: "交易所客户端创建时绑定订阅；需重建连接和在途回调",
  SCANNER_EXCLUDE_TOKENIZED_STOCK_CONTRACTS: "影响已有候选池、行情订阅和资产隔离，需完整重建扫描范围",
  SCANNER_WS_MAX_SUBSCRIPTIONS: "需重新分配现有行情订阅和轮询范围",
};
export const RELOADABLE_ADVANCED_KEYS = new Set(ADVANCED_SETTINGS.filter(s => !ADVANCED_RESTART_REASONS[s.key]).map(s => s.key));
export function advancedEffectNote(setting: AdvancedSetting): string {
  if (ADVANCED_RESTART_REASONS[setting.key]) return ADVANCED_RESTART_REASONS[setting.key];
  if (["backtest", "simulation", "backtestAi"].includes(setting.group) && setting.key !== "SCANNER_FORWARD_COST_MODEL_JSON") return "后续回测或数据任务使用新值；已开始的回测保持整轮配置一致";
  if (setting.key === "SCANNER_WS_START_TIMEOUT_MS") return "后续建立或重建扫描连接时采用新超时；现有连接不主动断开";
  if (setting.key === "SCANNER_DEDUP_DISABLE_SAME_LEVEL_BYPASS" || setting.key === "SCANNER_DEDUP_GRADE_UPGRADE_BYPASS" || setting.key === "SCANNER_DEDUP_MIN_SCORE_DELTA") return "更新现有去重器与冷却策略规则，保留已记录信号与冷却历史，不重建扫描器";
  if (setting.group === "retention") return "下一轮数据保留清理或后续诊断日志写入使用新值；正在执行的清理批次完成后切换";
  if (setting.key === "QUANT_PAPER_INITIAL_EQUITY" || setting.key === "QUANT_SHADOW_INITIAL_EQUITY") return "仅影响新初始化的模拟账户或新建影子对照试验，不追溯修改已有账本";
  if (setting.group === "review") return "更新复盘定时器和下轮参数；遵守自动交易总开关，修改间隔不会启动已停止的调度";
  if (setting.group === "quantResearch") return "更新量化规则自动研究流水线定时器与下轮参数；遵守自动交易总开关，绝不自动启用实盘规则";
  if (setting.group === "circuit") return "下次记录交易结果使用新阈值；保留亏损计数，已触发的暂停不会缩短";
  if (setting.key === "ACCOUNT_RECORD_INTERVAL_MINUTES" || setting.key === "STRUCTURE_EXIT_OBSERVATION_INTERVAL_SECONDS") return "更新现有调度间隔；在途任务完成后按新间隔运行，已停止的调度保持停止";
  if (setting.key === "BACKGROUND_JOB_MAX_CONCURRENCY") return "立即调整后续任务派发；降低并发不会中断在途任务";
  if (setting.key === "BACKGROUND_JOB_QUEUE_MAX") return "后续入队按新上限检查，已入队任务保留";
  if (setting.key.includes("CACHE_MAX_ENTRIES")) return "后续缓存访问或写入按新上限淘汰；正在获取的数据保留至完成";
  return "后续调用或下一轮检查读取新值；不强行中断正在执行的请求";
}

export function validateAdvancedValue(setting: AdvancedSetting, input: unknown): string {
  if (typeof input !== "string" && typeof input !== "number" && typeof input !== "boolean") throw new Error(`${setting.label}：值类型无效`);
  const value = String(input).trim();
  if (!value && setting.defaultValue === "") return "";
  if (setting.type === "json") {
    if (value.length > 4096) throw new Error(`${setting.label}：JSON 不得超过 4096 字符`);
    const parsed = JSON.parse(value);
    if (setting.key === "DATA_RETENTION_TABLE_DAYS") {
      readRetentionConfig({ DATA_RETENTION_TABLE_DAYS: value });
      return JSON.stringify(parsed);
    }
    const allowed = ["assumption", "notionalUsdt", "feeBpsPerSide", "slippageBpsPerSide", "spreadBps", "fundingCostBps", "modelCostUsdt"];
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).some(k => !allowed.includes(k))) throw new Error("成本假设字段无效");
    freezeForwardCostModel(parsed, 1);
    return JSON.stringify(parsed);
  }
  if (setting.type === "number") {
    const num = Number(value);
    if (!value || !Number.isFinite(num) || (setting.integer && !Number.isSafeInteger(num)) || num < setting.min! || num > setting.max!)
      throw new Error(`${setting.label}：请输入 ${setting.min} 至 ${setting.max} 的${setting.integer ? "整数" : "数值"}`);
    return String(num);
  }
  if (setting.type === "boolean" && !["true", "false"].includes(value)) throw new Error(`${setting.label}：必须为 true 或 false`);
  if (setting.options && !setting.options.includes(value)) throw new Error(`${setting.label}：选项无效`);
  if (value.length > 500 || /[\r\n\x00]/.test(value)) throw new Error(`${setting.label}：文本过长或含控制字符`);
  if (setting.key === "SCANNER_LAB_SYMBOLS") {
    const symbols = value.toUpperCase().split(/[,，]/).map(v => v.trim().replace(/_?USDT$/, ""));
    if (symbols.length > 3 || new Set(symbols).size !== symbols.length || symbols.some(v => !/^[A-Z0-9]{1,20}$/.test(v) || v.endsWith("USDT")))
      throw new Error("请输入一至三个不同的币种，用英文逗号分隔");
    return symbols.join(",");
  }
  if (setting.key === "DEFAULT_COMPOSITE_SYMBOLS" && !/^[A-Z0-9]+(?:,[A-Z0-9]+)*$/.test(value)) throw new Error("默认预警币种须使用大写币种代码及英文逗号");
  return value;
}

export function scannerLabDefaults() {
  const env = process.env;
  return {
    source: env.SCANNER_LAB_SOURCE === "capture" ? "capture" : "history",
    symbols: env.SCANNER_LAB_SYMBOLS || "BTC,ETH",
    hours: Number(env.SCANNER_LAB_HOURS ?? 24),
    fee: Number(env.SCANNER_LAB_FEE_BPS ?? 5),
    slippage: Number(env.SCANNER_LAB_SLIPPAGE_BPS ?? 2),
    horizon: Number(env.SCANNER_LAB_HORIZON ?? 60),
  };
}

export function validateAdvancedRelations(values: Record<string, string>): void {
  if (values.SCANNER_LAB_SYMBOLS?.split(/[,，]/).length * Number(values.SCANNER_LAB_HOURS) > 96)
    throw new Error("币种数乘回看小时数不能超过 96");
  for (const [fresh, stale] of [["API_PRICE_CACHE_TTL_MS", "API_PRICE_STALE_TTL_MS"], ["API_SCANNER_STATUS_CACHE_TTL_MS", "API_SCANNER_STATUS_STALE_TTL_MS"]]) {
    if (Number(values[stale]) < Number(values[fresh])) throw new Error(`${stale} 必须不小于 ${fresh}`);
  }
  const losses = [1, 2, 3].map(i => Number(values[`CIRCUIT_BREAKER_LEVEL${i}_LOSSES`]));
  const pauses = [1, 2, 3].map(i => Number(values[`CIRCUIT_BREAKER_LEVEL${i}_PAUSE_MS`]));
  if (!(losses[0] < losses[1] && losses[1] < losses[2])) throw new Error("三级熔断亏损次数必须严格递增");
  if (!(pauses[0] <= pauses[1] && pauses[1] <= pauses[2])) throw new Error("三级熔断暂停时长不得递减");
}
