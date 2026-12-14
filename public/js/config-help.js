/* Field explanations shared by all dashboard workspaces, including dynamic forms. */
(() => {
    const help = {
        'scan-symbol': '按合约代码筛选当前列表，也可输入代码的一部分。',
        'scan-min-grade': '设定列表显示的最低等级，包含所选等级；不改变后台信号准入。',
        'sw-name': '用于区分策略草稿，名称只用于识别草稿。',
        'sw-symbol': '用于本地历史回放的币种，例如 BTC；不改变实盘扫描范围。',
        'sw-selection': '设置草稿的策略选择方式，应用前需要校验。',
        'sw-timeframe': '设定草稿使用的信号周期；分钟剥头皮需要 1 分钟周期。',
        'sw-direction': '限制草稿允许的入场方向，应用前需要校验。',
        'sw-ack': '核对配置差异后方可确认应用；校验通过不代表通过收益验证。',
        'tokenized-contract-symbol': '选择 K 线与盘口共用的合约，只更新行情视图。',
        'tokenized-contract-timeframe': '选择 K 线周期；盘口继续对应当前合约。',
        'paper-engine-filter': '按扫描器或多策略量化筛选影子账本、持仓和流水；资金分开管理。',
        'preview-symbol': '填入只读预演的币种代码，例如 BTC；预演不会提交订单。',
        'scan-show-candidates': '在扫描列表显示尚未达标的候选；只影响显示，不改变信号和交易门槛。',
        'scan-auto-scroll': '有新扫描记录时自动滚动到最新记录；关闭后可停留查看历史。',
        'scan-collapse-duplicates': '合并界面中的重复扫描记录，不改变后端去重规则。',
        'multi-quant-mode': '选择新入场使用原超短线或多策略引擎；保存引擎选择后生效，已有持仓继续按原计划管理。',
        'multi-quant-execution': '影子验证只模拟；测试网和正式盘会发送订单，并分别核验交易所环境与交易权限。',
        'multi-quant-selection': '手动使用选定组合；规则模式按1小时环境选策略；AI模式还需要有效的AI结论，失败时按回退设置处理。',
        'multi-quant-timeframe': '原有策略使用5m/15m收盘线。分钟剥头皮须单独选择1m，使用5m背景确认、30秒入场窗口和2秒盘口有效期；最长持有10分钟，慢API会拒绝入场。',
        'multi-quant-direction': '限制新开仓方向；不会自动平掉已有反向仓位。',
        'multi-quant-marginUsdt': '单笔保证金预算，单位USDT；实际金额还会受风险预算、最小下单量和账户可用资金限制。',
        'multi-quant-leverage': '多策略新仓杠杆上限；仍取全局限制和合约允许值中的更严格者。',
        'multi-quant-maxPositions': '全账户同时持仓数量上限，已有其他策略仓位也会占用名额。',
        'multi-quant-maxTotalMarginUsdt': '新开仓后允许的总保证金预算，单位USDT；超限会拒绝新仓。',
        'multi-quant-maxDailyLossUsdt': '当日亏损限额，单位USDT；达到后限制新入场，不能代替已有仓位止损。',
        'multi-quant-maxTradeLossUsdt': '单笔按止损距离和估算成本计算的最大损失预算，单位USDT；实际跳空和滑点可能超出估计。',
        'multi-quant-maxPortfolioLossUsdt': '组合持仓加上候选新仓的估算止损损失预算，单位USDT。',
        'multi-quant-maxCorrelatedLossUsdt': '相关仓位共用的估算损失预算，单位USDT。按最近72个收盘小时与持仓方向判断；相关性≥0.75或样本不足时共用预算。',
        'multi-quant-maxSideNotionalUsdt': '同一方向持仓的名义金额上限，单位USDT；名义金额包含杠杆放大。',
        'multi-quant-maxStrategyLossShare': '同一策略（如趋势回踩）可占用组合止损预算的最大比例；1表示不单独限制，只能调小以分散单一策略风险。',
        'multi-quant-minEdgeBps': '扣除预估成本后目标价格空间的下限；1bps=0.01%。目标空间不代表期望收益或胜率。',
        'multi-quant-minRewardRisk': '扣除往返成本后目标收益与止损损失之比的下限；最低1.2，只能调高使入场更严格。',
        'multi-quant-maxSpreadBps': '允许的买一卖一价差上限；1bps=0.01%，越小越严格。',
        'multi-quant-minDepthUsdt': '执行要求的最小盘口名义深度，单位USDT；越大越保守。',
        'multi-quant-feeBpsPerSide': '单边预估手续费；1bps=0.01%，往返交易需要计入两侧。',
        'multi-quant-slippageBpsPerSide': '单边预估滑点；1bps=0.01%，用于成本和风险预算，不保证实际成交价格。',
        'multi-quant-minuteScalpSymbols': '分钟剥头皮每轮必扫的币种，英文逗号分隔，1～4个，如 BTC,ETH；仍须在扫描器本轮允许的市场中，否则跳过并在运行概览提示。首次保存前沿用环境变量 QUANT_MINUTE_SCALP_SYMBOLS。',
        'multi-quant-minuteScalpUniverse': '固定：只扫上方币种。动态：另从扫描器已允许的市场中，每15分钟按价差、深度、近60分钟满足扣费波动下限的时间占比挑选补充币种，逐币近期期望为负的会被剔除。动态仅限影子验证和测试网；入场条件和风险预算不变。',
        'multi-quant-minuteScalpDynamicSlots': '动态补充的币种数量上限，与固定币种合计不超过4个；没有合格币种时只扫固定币种。',
        'multi-quant-aiRefreshMinutes': '后台重新评估策略与方向的间隔，单位分钟；结论有效期为该间隔的两倍。',
        'multi-quant-aiMinHoldMinutes': 'AI选择策略后至少保持的分钟数，切换还需连续两次确认；不等同于持仓期限。',
        'multi-quant-aiMinConfidence': '接受AI选择的最低置信度，0～1；0.7表示70%，不是实测胜率。',
        'multi-quant-aiRuleSelection': '可允许AI在标准和更严格入场规则间选择；不会放宽止损、预算或持仓期限。',
        'multi-quant-aiFallback': 'AI超时、无效或结论过期时，改用规则自适应或暂停新仓；已有仓位仍受管理。',
        'scalp-quant-enabled': '启用原超短线引擎的信号处理；是否下单由执行模式和交易权限共同决定。',
        'scalp-quant-execution-mode': '影子观察只记录；纸面模拟记录模拟成交；实盘直开进入交易所执行与风控流程。',
        'scalp-quant-min-score': '进入短线量化候选的最低综合评分；提高分数会减少候选。',
        'scalp-quant-cooldown-ms': '短线量化连续入场的冷却，单位毫秒；1000毫秒=1秒。',
        'scalp-quant-max-per-minute': '每分钟量化入场频率上限，与冷却、排序和亏损暂停共同约束。',
        'scalp-quant-top-n': '排序窗口中最多保留的候选数；入选后仍需通过交易风控。',
        'scalp-quant-ranking-window-ms': '收集并比较量化候选的窗口，单位毫秒；越长等待越久。',
        'scalp-strategy-family-momentum-breakout': '允许动量突破策略族参与短线候选；仍需趋势、成交量与成本条件达标。',
        'scalp-strategy-family-lob-momentum': '允许盘口动量策略族参与候选；检查价差、深度与买卖盘方向。',
        'scalp-strategy-family-range-reversion': '允许区间回归策略族参与候选；Direct使用前需单独验证，建议先运行paper或shadow。',
        'scalp-optimization-interval-minutes': '自动生成优化复核提案的间隔，单位分钟；生成提案不等于应用。',
        'scalp-optimization-window-minutes': '复核读取最近多少分钟的表现，过短可能样本不足。',
        'scalp-optimization-review-limit': '一次复核最多读取的样本数，限制分析耗时和AI上下文。',
        'scalp-auto-direct-min-closed-trades': '自动从Paper升级到Direct所需的最少已平仓样本；还需胜率和净收益达标。',
        'scalp-auto-direct-min-win-rate': '自动Direct要求的最低胜率，0～1；0.6表示60%，仍需样本数与净收益达标。',
        'scalp-auto-direct-min-net-pnl-usdt': '自动Direct要求的扣费后净收益下限，单位USDT。',
        'scalp-risk-max-leverage': '原超短线仓位杠杆上限，同时受全局和交易所限制。',
        'scalp-risk-max-position-percent': '原超短线单笔保证金占权益的小数比例；0.04表示4%，并受全局额度限制。',
        'scalp-risk-stop-loss-pct': '原超短线价格止损的小数比例；0.006表示0.6%。影响新仓退出计划，杠杆后保证金亏损保护仍同时生效。',
        'scalp-risk-take-profit-pct': '原超短线价格止盈的小数比例；0.01表示1%，用于新仓退出计划。',
        'scalp-risk-max-consecutive-losses': '连续亏损达到该笔数后暂停短线新仓。',
        'scalp-risk-loss-pause-minutes': '连续亏损保护触发后的暂停分钟数。',
        'scalp-risk-max-daily-loss-usdt': '短线当日亏损上限，单位USDT；达到后限制后续入场。',
        'paper-enabled-input': '开启本地影子交易模拟，不发送真实交易所订单。',
        'paper-reset-balance-input': '重置影子账户时每个策略使用的本金，单位USDT；仅保存配置不会重置历史。',
        'paper-fee-rate-input': '影子成交单边手续费率；0.0005表示0.05%，用于模拟成本。',
        'paper-tick-interval-input': '影子账户行情与持仓处理间隔，单位毫秒；最少5000毫秒。',
        'cfg-NOTIFICATION_ENABLED': '控制外部通知发送；需同时配置至少一个可用通知渠道。',
        'cfg-NOTIFICATION_MIN_LEVEL': '只发送达到该等级的通知；info包含warn和error，error仅发送错误。',
        'cfg-NOTIFICATION_WEBHOOK_URL': '通知接收地址；读取不回显，留空保存保留原值。',
        'cfg-NOTIFICATION_WEBHOOK_SECRET': 'Webhook签名密钥；读取不回显，留空保留原值。',
        'cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN': 'Telegram机器人令牌；读取不回显，留空保留原值。',
        'cfg-NOTIFICATION_TELEGRAM_CHAT_ID': '接收通知及授权运维命令的Telegram聊天ID，请使用自己的授权会话。',
        'cfg-NOTIFICATION_BARK_URL': 'Bark推送地址，包含设备凭据；读取不回显，留空保留原值。',
        'decision-dispatch-enabled': '统一安排扫描、预警和周期决策；关闭时沿用原调度，独立硬止损不受影响。',
        'decision-dispatch-gapMinutes': '持仓缺少有效评估多久后尝试补漏，单位分钟；未完成或无有效结论不算评估。',
        'decision-dispatch-minIntervalMinutes': '同币种两次AI调用之间的最短分钟数，用于避免重复评估。',
        'decision-dispatch-executeGapExits': '默认只记录补漏建议；开启后仅允许符合原策略权限的中长期扫描仓减仓或全平。',
        'entry-sizing-enabled': '统一定仓按净值风险预算、止损距离与成本预留计算新仓规模；不会重算已有仓位。',
        'entry-sizing-riskPercent': '单笔可承担损失占账户净值的百分数；0.2表示0.2%，5000USDT对应10USDT预算。',
        'entry-sizing-scannerMarginCapPercent': '扫描新仓保证金占净值的百分数上限，同时取持仓周期上限中的更严格者。',
        'entry-sizing-costBps': '往返手续费与滑点的预留，1bps=0.01%；与执行路径成本估计取较大值。',
        'global-risk-profile': '仅切换风险计算参考周期；载入参考值仍需保存后才修改实际覆盖参数。',
        'global-risk-margin': '预览用保证金，单位USDT；只影响计算展示，不改变真实仓位。',
        'global-risk-cost': '预览用往返费用和滑点；1bps=0.01%，不改变真实执行成本设置。',
        'connection-SCANNER_MARKET_DATA_SOURCE': '跟随交易所或使用Binance主网公共行情；保存后需要重启，执行环境仍由交易所配置决定。',
        'connection-SCALP_DIAGNOSTICS_ENABLED': '记录超短线诊断快照，每币每分钟抽样，单日上限64MiB；保存后即时生效。',
        'connection-SCANNER_EXECUTION_MAX_PRICE_DEVIATION_BPS': '跨行情源执行时允许的价格偏差；1bps=0.01%，超限拒绝执行。',
        'connection-SCANNER_EXECUTION_MAX_SPREAD_BPS': '执行市场允许的最大买卖价差；1bps=0.01%。',
        'connection-SCANNER_EXECUTION_MIN_DEPTH_USDT': '执行市场要求的最小盘口名义深度，单位USDT。',
        'scanner-min-grade': '扫描信号输出的最低等级；S最高，C最低。',
        'scanner-bridge-min-grade': '从扫描器进入交易桥接链路的最低等级；不代表直接下单。',
        'scanner-llm-min-grade': '扫描信号触发主交易AI的最低等级；仍需满足调用限流和其他门槛。',
        'scanner-llm-max-per-minute': '扫描信号每分钟最多触发主AI的次数，限制调用成本。',
        'scanner-position-cycle-llm-min-grade': '中长期候选进入AI复核所需的最低等级。',
        'scanner-position-cycle-llm-min-score': '中长期候选进入AI复核所需的最低评分，与等级同时检查。',
        'scanner-position-cycle-llm-max-per-hour': '中长期候选每小时AI复核次数上限。',
        'scanner-llm-high-value-only': '开启后只将满足前瞻胜率、风险收益和不确定性条件的高价值候选送主AI。',
        'scanner-llm-min-forward-win': '送主AI前要求的最低预测胜率，0～1；预测结果不是已验证胜率。',
        'scanner-llm-min-rr': '送主AI前要求的最小目标收益与风险比，越大越严格。',
        'scanner-llm-max-uncertainty': '送主AI前允许的最大不确定性，0～1；越低越严格。',
        'scanner-llm-require-forward-pass': '开启后前瞻评估必须明确通过，等待或阻断结果不能送主AI。',
        'scanner-pre-llm-gate-leverage': '调用AI前预检使用的假设杠杆，不等同于最终下单杠杆。',
        'scanner-pre-llm-gate-amount': '调用AI前预检使用的假设保证金，单位USDT，不会因此直接下单。',
        'scanner-reflection-min-accuracy': '历史后验命中率的最低要求，0～1；与最少样本数共同使用。',
        'scanner-reflection-min-samples': '后验统计至少达到多少样本后才用于门槛判断。',
        'scanner-reflection-action': '后验表现不足时选择降级继续流转或阻断该候选。',
        'short-cycle-frequency-enabled': '统一限制短周期信号频率，包含冷却、每分钟上限和近期亏损暂停。',
        'short-cycle-frequency-mode': '选择短周期频控档位；同时受下面的显式参数和风险保护约束。',
        'short-cycle-scalp-cooldown-ms': '超短线信号冷却，单位毫秒；1000毫秒=1秒。',
        'short-cycle-short-term-cooldown-ms': '短线信号冷却，单位毫秒，与超短线档分开计算。',
        'short-cycle-rate-limit-per-minute': '短周期每分钟最多处理的入场次数。',
        'short-cycle-loss-window-minutes': '检查近期亏损笔数的回看窗口，单位分钟。',
        'short-cycle-max-recent-losses': '窗口内亏损达到该笔数后触发暂停。',
        'short-cycle-loss-pause-minutes': '短周期亏损暂停持续时间，单位分钟。',
        'scanner-auto-min-grade': '允许扫描端快速AI处理的最低信号等级。',
        'scanner-auto-model-name': '扫描端快速AI的模型名称；与主交易AI模型配置分开使用。',
        'scanner-auto-temperature': '快速AI采样温度，越低通常越稳定；供应商需支持该范围。',
        'scanner-auto-max-steps': '快速AI一次执行允许的最大工具调用轮数。',
        'scanner-auto-max-tokens': '快速AI单次输出Token预算，过小可能截断结果。',
        'scanner-auto-cooldown-ms': '快速执行同币种同方向的冷却，单位毫秒。',
        'scanner-auto-rate-limit': '快速AI每分钟调用上限，用于限制请求量。',
        'scanner-auto-max-positions-per-symbol': '快速执行允许同一币种同时存在的持仓数量上限。',
        'scanner-alert-limit-enabled': '限制重复预警在时间窗口内触发的次数，不关闭独立止损。',
        'scanner-alert-limit-scope': '按类型加方向、仅类型或整个币种共享预警限额。',
        'scanner-alert-limit-window': '预警限流统计窗口，单位分钟。',
        'scanner-alert-max-per-scope': '每个限流作用域在窗口内允许的触发次数。',
        'agg-conflictPenalty': 'Error级冲突的评分乘数；0～1，越小惩罚越重。',
        'agg-warningPenalty': 'Warning级冲突的评分乘数；0～1，越小惩罚越重。',
        'agg-penalizeEachError': '开启后每个Error冲突分别叠加乘数惩罚。',
        'agg-depsPenalty': '信号缺少依赖确认时的评分乘数；越小惩罚越重。',
        'agg-skipIfMissingDeps': '缺少依赖条件时直接跳过信号，而非仅降低评分。',
        'agg-enableIntensityPenalty': '启用基于冲突信号强度的额外评分惩罚。',
        'agg-intensityThresholdScore': '冲突信号达到该评分后视为强冲突，结合权重判断。',
        'agg-intensityThresholdWeight': '冲突过滤器达到该权重后参与强度判断。',
        'agg-errorIntensityPenalty': '强Error冲突使用的额外评分乘数。',
        'agg-warningIntensityPenalty': '强Warning冲突使用的额外评分乘数。',
        'agg-enableDynamicSeverity': '按冲突信号评分与权重动态调整冲突严重程度。',
        'agg-dynamicSeverityScoreThreshold': '动态严重程度判断所需的信号评分阈值。',
        'agg-dynamicSeverityWeightThreshold': '动态严重程度判断所需的过滤器权重阈值。',
        'agg-temporalWindowMs': '允许冲突信号时间差的窗口，单位毫秒。',
        'agg-temporalToleranceMode': '窗口内冲突选择降级、忽略，或关闭时序容忍直接按冲突处理。',
        'forward-eval-enabled': '对候选估计前瞻胜率、风险收益和不确定性；这些是估计值，不是实际成交结果。',
        'forward-horizon-minutes': '前瞻评估关注的未来时间窗口，单位分钟。',
        'forward-min-win-probability': '允许通过的最低预测胜率，0～1；0.6表示60%。',
        'forward-min-risk-reward': '前瞻预估目标收益与风险的最小比值。',
        'forward-max-uncertainty': '前瞻允许的最大不确定性，0～1；越小越严格。',
        'forward-wait-as-block': '将前瞻“等待确认”视为阻断，而不是继续向下游流转。',
        'forward-regime-thresholds': '用JSON为各行情状态覆盖minWinProbability、minRiskReward、maxUncertainty；未覆盖的状态使用全局阈值。',
        'sig-clean-all': '选择清空全部信号历史，执行前应先预览数量；不会因此关闭持仓。',
        'sig-clean-days': '只清理早于指定保留天数的信号记录。',
        'sig-clean-symbol': '仅清理指定交易对的信号；留空不按交易对过滤。',
        'sig-clean-grade': '仅清理指定等级的信号；全部表示不限制等级。',
        'sig-clean-dry': '只统计将删除的记录数量，不实际删除。',
        'dp-pyramid-max_layers': '允许的最大加仓层数；达到后不再继续叠加。',
        'dp-pyramid-base_add_pct': '首层加仓保证金占权益的小数比例；0.005表示0.5%，后续层按递减系数缩小。',
        'dp-pyramid-decay': '后一层相对前一层的规模乘数，0～1；越小递减越快。',
        'dp-pyramid-min_upl_pct': '允许加仓所需的最低浮盈百分数，还需趋势和间距条件满足。',
        'dp-pyramid-trend_score_threshold': '允许加仓所需的最低趋势评分。',
        'dp-pyramid-min_atr_units': '两次加仓价格间隔至少相当于多少倍ATR。',
        'dp-pyramid-max_pos_usdt_pct': '加仓后单币保证金占账户权益的小数比例上限；0.15表示15%。',
        'dp-pyramid-profit_risk_share': '允许用于承担新增风险的浮盈比例，0～1；0.3表示30%，越小加仓越保守。',
        'dp-pyramid-enable_breakeven': '加仓后尝试把止损重锚到入场价附近，保留配置的缓冲。',
        'dp-pyramid-breakeven_buffer_pct': '保本止损相对入场价格保留的百分数缓冲，不是利润保证。',
        'dp-reduce-threshold': '趋势评分低于该阈值或方向翻转时考虑主动减仓；还需满足确认次数、冷却及盈亏保护条件。',
        'dp-reduce-base_pct': '主动减仓基础比例，按当前持仓数量的百分数计算。',
        'dp-reduce-min_pct': '一次主动减仓的最小比例，单位百分数。',
        'dp-reduce-max_pct': '一次主动减仓的最大比例，单位百分数；仍受实际可平数量约束。',
        'dp-reduce-cooldown_minutes': '两次主动减仓之间的最短分钟数，避免连续小额交易。',
        'dp-reduce-min_pnl_pct': '主动减仓要求的最低盈利百分数；是否允许亏损减仓由独立开关控制。',
        'dp-reduce-allow_loss_reduce': '允许在亏损状态按主动减仓规则降低仓位；硬止损独立执行。',
        'dp-reduce-confirmation_checks': '连续多少次监测确认条件后才执行主动减仓。',
        'bt-enabled': '开启按计划重复执行回测任务；保存计划不等于立即运行。',
        'bt-use-llm': '只读结构化诊断；需同时开启高级设置的受限研究开关。开发诊断与留出解释隔离，失败降级为规则诊断，不改变指标或应用门槛。',
        'bt-generate-ai-proposals': '仅研究模式可用，需开启高级受限研究开关；单次预算、白名单参数，含 AI 候选的实验禁止应用（包括强制应用）。',
        'bt-auto-apply': '允许按后台审核规则自动应用结果；未完成验证的候选仍会被限制。',
        'bt-refresh-data': '回测开始前更新历史数据；依赖行情源可用性。',
        'bt-collect-enabled': '运行中定期增量采集历史K线，便于后续回测使用。',
        'bt-multi-timeframes': '回测允许参考的辅助周期列表，需与数据源支持的周期一致。',
        'bt-reflection-horizon': '观察信号后续表现的时间窗口，单位分钟。',
        'bt-reflection-limit': '后验统计最多读取的信号样本数。',
        'agent-token-name': '用于区分Agent令牌用途的名称，不影响权限。',
        'agent-token-scopes': '逗号分隔权限：R为读取，B为后台研究任务，T为交易；仍受部署与交易权限总开关约束。',
        'agent-token-instruments': '限制该令牌可访问或交易的币种，使用逗号分隔；按接口规则匹配。',
        'agent-token-rate': '该令牌每分钟允许的请求数量上限。',
        'agent-token-max-order': '该令牌单笔允许的名义金额上限，单位USDT。',
        'agent-token-daily': '该令牌每天允许的累计名义金额上限，单位USDT。',
        'agent-token-expires': 'Agent令牌有效天数；0表示不设置过期时间，与管理员网页登录有效期分开。',
        'agent-token-paper-only': '限制该令牌只用于Paper路径；关闭也不会绕过系统Live权限检查。',
        'preset-apply-enabled-only': '预设只更新当前已启用的过滤器，跳过未启用项。',
    };

    Object.assign(help, {
        'tokenized-contract-config-enabled': '启用美股代币合约模块；实际是否下单还取决于执行模式和Live闸门。',
        'tokenized-contract-config-watchlist': '允许分析和交易的合约列表，逗号分隔；需是当前交易所支持的合约。',
        'tokenized-contract-config-execution-mode': 'dry_run只预览；testnet使用测试环境；live需同时满足Live闸门与账户权限。',
        'tokenized-contract-config-budget': '美股代币合约模块的资金预算，单位USDT。',
        'tokenized-contract-config-max-leverage': '该模块新仓杠杆上限，仍受交易所和全局限制。',
        'tokenized-contract-config-max-symbol-margin': '单标的保证金占预算比例；0.1表示10%。',
        'tokenized-contract-config-max-total-margin': '全部持仓保证金占预算比例；0.4表示40%。',
        'tokenized-contract-config-live-enabled': '正式盘执行许可；只开启此项不会自动下单，还需live模式与风控通过。',
        'tokenized-contract-config-context-enabled': '获取标的新闻和参考信息供分析使用；不直接生成下单指令。',
        'tokenized-contract-config-context-interval': '标的上下文更新间隔，单位分钟。',
        'tokenized-contract-config-context-lookback': '标的新闻回看窗口，单位小时。',
        'tokenized-contract-config-context-max-items': '每个标的最多纳入分析的新闻条数。',
        'tokenized-contract-config-context-feed-urls': 'RSS或Atom新闻源列表，一行一个URL。',
        'symbol-filter-mode': '白名单仅扫描配置币种；黑名单排除指定币种，仍受候选池和每轮扫描上限约束。',
        'tiered-scan-enabled': '先粗筛再精扫，用候选池控制请求量。',
        'tiered-blacklist-discovery-only': '黑名单模式下开放币种发现，精扫仍受候选池和扫描上限约束。',
        'tiered-coarse-interval': '粗筛更新间隔，单位毫秒；1000毫秒=1秒。',
        'tiered-fine-interval': '候选池精扫间隔，单位毫秒。',
        'tiered-pool-size': '进入精扫候选池的最大币种数。',
        'tiered-max-scan-symbols': '每一轮精扫最多处理的币种数，限制API压力。',
        'tiered-min-volume': '粗筛要求的最少24小时成交额，单位USDT。',
        'tiered-max-spread': '粗筛允许的买卖价差比例，使用当前表单单位。',
        'account-halt-recover-keep-positions': '仅适用于非强制平仓熔断；解除时服务端将实时核验交易所实盘持仓、原生硬止损、挂单与账户风控，不会平仓。',
        'account-halt-recover-phrase': '逐字输入确认短语以防误触带仓解除；所有实盘安全核验仍由服务端强制执行。',
        'portfolio-mode': '选择 AI 交易循环使用原有 Agent、组合影子评估还是组合测试网执行（仅 Binance 测试网且需启用统一调度）。',
        'portfolio-trigger': '仅周期按交易循环间隔选仓；仅扫描事件需开启扫描页过滤管线；混合驱动兼顾周期与扫描事件。',
        'portfolio-riskPercent': '组合每笔新仓按账户风险权益计算的风险比例（%），与单笔损失上限取较严值。',
        'portfolio-costBps': '估算组合定仓时的双边手续费与滑点基点（1 基点 = 0.01%）。',
        'portfolio-maxSpreadBps': '组合允许的最大买卖盘口点差（基点），超过则跳过该候选。',
        'portfolio-tradeLoss': '组合单笔新开仓允许的最大止损金额上限（USDT）。',
        'portfolio-accountLoss': '全账户（含只读量化仓位）累计在途止损风险总上限（USDT）。',
        'portfolio-aiLoss': 'AI 自管仓位累计在途止损风险上限（USDT）。',
        'portfolio-dailyLoss': '按上海日界统计的当日已实现净损与在途风险总上限（USDT）。',
        'portfolio-groupLoss': '72 小时高相关币种连通组的累计止损风险上限（USDT）。',
        'portfolio-strategyLoss': '组合策略自身在途止损风险上限（USDT）。',
        'portfolio-grossLimit': '全账户多空合计总名义敞口上限（USDT）。',
        'portfolio-sideLimit': '全账户单一方向（全多或全空）名义敞口上限（USDT）。',
        'portfolio-symbolLimit': '单个币种的最大名义敞口上限（USDT）。',
        'portfolio-marginLimit': '组合单笔新仓允许占用的保证金上限（USDT）。',
        'portfolio-leverage': '组合策略杠杆上限（1–3 倍），同时受 AI 循环独立杠杆上限约束。',
        'portfolio-ttlSeconds': '组合快照与决策计划的有效寿命（秒），超时未提交自动作废。',
        'midterm-4h-cfg-enabled': '开启 4H 确定性趋势回踩直通引擎（零 LLM 消耗，遵守全局币种黑白名单）。',
        'midterm-4h-cfg-symbols': '4H 趋势引擎监控币种池（逗号分隔，自动受全局黑白名单过滤）。',
        'midterm-4h-cfg-risk': '4H 趋势引擎单笔按止损距离计算的风险占比（0.2%–1.5%）。',
        'midterm-4h-cfg-max': '4H 趋势引擎允许同时持仓与活动挂单的最大总数（1–5）。',
        'cs-target-capital': '用于按比例计算各项 USDT 预算上限的目标基准本金（USDT）。',
        'cs-sl-ratio': '账户最低权益止损线占目标本金的比例（%），默认 82%。',
        'cs-ml-pct': '账户累计最大亏损上限占目标本金的比例（%），默认 15%。',
        'cs-include-quant': '勾选后将按目标本金同步更新 15m 量化 7 项 USDT 预算上限。',
        'cs-include-account': '勾选后将同步更新账户最低权益止损线与累计最大亏损上限。',
        'cs-include-portfolio': '勾选后将同步更新 AI 投资组合决策 10 项固定 USDT 风险与敞口上限。',
        'account-halt-recover-ack': '仅在故障处理完成并核对成交和账目后勾选；解除仍需后端安全核验。',
        'forward-validation-merge-symbol': '合并不同交易对的后验统计，仅影响报告分组。',
        'quant-research-symbol': '选择离线规则研究标的；研究不会自动启用新规则或下单。',
        'multi-quant-event-scope': '筛选策略执行或AI选择事件，仅影响列表。',
        'multi-quant-event-filter': '按事件结果筛选历史记录，不改变策略运行状态。',
        'tokenized-symbol-input': '本次影子操作使用的代币化股票标的。',
        'tokenized-amount-input': '本次影子操作金额，单位USDT，不是真实交易所下单。',
        'tokenized-strategy-input': '选择记录影子操作的策略账户，各策略独立核算。',
        'mo-side': '本次手动订单的多空方向；提交前核对标的与已有持仓方向。',
        'mo-risk-profile': '本次新仓采用的周期档案，决定止损和持仓期限等保护。',
        'mo-leverage': '本次手动订单申请杠杆，仍受合约与全局限制。',
        'mo-amount': '本次手动开仓申请的保证金金额，单位USDT。',
        'mo-contract-amount': '按当前金额、杠杆和行情估算的合约数量；最终以实际成交为准。',
        'mo-force': '手动订单的强制提交选项；不会绕过后端账户、合约和持仓安全检查。',
    });
    const equity = {
        ENABLED: '启用代币化股票公共数据与影子账户模块。', PROVIDER: '选择代币化股票数据提供方，当前使用xStocks。',
        MODE: '选择模块模式；当前实现的影子路径不会因为选择live而自动具备实盘能力。', LIVE_ENABLED: '实盘许可闸门；不等于已实现或启用真实交易。',
        DERIVATIVES_ENABLED: '衍生品预留开关，当前版本不提供衍生品实盘执行。',
        MAX_SYMBOL_EXPOSURE_PCT: '单标的敞口占权益比例；0.1表示10%。', MAX_TOTAL_EXPOSURE_PCT: '全部标的敞口占权益比例；0.4表示40%。',
        PROOF_MAX_AGE_HOURS: '储备证明允许的最大年龄，单位小时；超龄视为证据过期。', MAX_PRICE_DEVIATION_PCT: '报价相对参考价的最大偏离比例；0.05表示5%。',
        WATCHLIST: '需要同步和跟踪的代币标的，使用逗号分隔。', SYNC_ENABLED: '定时同步公共数据，不直接下单。', SYNC_INTERVAL_MS: '公共数据同步间隔，单位毫秒。',
        REFERENCE_PROVIDER: '基础股票参考价的数据提供方。', REFERENCE_MAX_AGE_MINUTES: '参考报价最大有效时间，单位分钟；过期会影响可用性判断。',
        AUTO_PAPER_ENABLED: '允许满足条件时自动记录影子买入，不发送真实订单。', AUTO_MIN_GRADE: '自动影子买入要求的最低评级，S最高。',
        AUTO_POSITION_PCT: '自动影子买入金额占权益比例；0.1表示10%。', AUTO_MAX_ORDER_USDT: '自动影子买入的单笔金额上限，单位USDT。', AUTO_COOLDOWN_MINUTES: '同标的自动影子买入冷却，单位分钟。',
        REBALANCE_ENABLED: '生成偏离目标权重的调仓建议，不自动执行实盘交易。', REBALANCE_MODE: '调仓建议处理模式，以模块支持的模式为准。',
        REBALANCE_DRIFT_PCT: '持仓权重偏离目标的触发阈值；0.05表示5个百分点。', REBALANCE_MIN_TRADE_USDT: '忽略低于该金额的调仓建议，单位USDT。', REBALANCE_MAX_SUGGESTION_USDT: '单条调仓建议金额上限，单位USDT。',
        TARGET_WEIGHTS_JSON: '目标组合JSON数组，每项包含symbol与targetPct；0.1表示10%目标权重。',
        EXIT_SUGGESTIONS_ENABLED: '依据收益、期限和价格偏差生成退出建议。', EXIT_TAKE_PROFIT_PCT: '退出建议的止盈比例；0.15表示15%。', EXIT_STOP_LOSS_PCT: '退出建议的亏损幅度；填写正比例，0.08表示8%。',
        EXIT_MAX_HOLD_HOURS: '触发超时退出建议的持仓小时数。', EXIT_MAX_PRICE_DEVIATION_PCT: '触发退出建议的参考价偏离比例；0.08表示8%。',
    };
    for (const [key, value] of Object.entries(equity)) help[`cfg-TOKENIZED_EQUITY_${key}`] = value;
    help['cfg-XSTOCKS_API_BASE_URL'] = 'xStocks公共数据接口根地址；更改会影响数据获取。';

    function install(resolveLegacy) {
        const tooltip = document.createElement('div');
        tooltip.className = 'config-help-popover';
        tooltip.id = 'config-help-popover';
        tooltip.setAttribute('role', 'tooltip');
        tooltip.hidden = true;
        document.body.append(tooltip);
        let active = null;
        let hideTimer;
        const hide = () => { clearTimeout(hideTimer); tooltip.hidden = true; active = null; };
        const scheduleHide = () => { hideTimer = setTimeout(hide, 150); };
        const show = (label, control, text) => {
            clearTimeout(hideTimer);
            active = { label, control, text };
            // Risk previews may update their input's explanation after initial loading.
            QuantI18n.bind(tooltip, () => {
                const title = QuantI18n.sourceAttr(control, 'title');
                return title ? QuantI18n.message(title) : text();
            });
            tooltip.hidden = false;
            const rect = label.getBoundingClientRect();
            const width = tooltip.offsetWidth;
            const height = tooltip.offsetHeight;
            tooltip.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
            const top = rect.bottom + height + 14 <= window.innerHeight ? rect.bottom + 6 : rect.top - height - 6;
            tooltip.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
        };
        tooltip.addEventListener('mouseenter', () => clearTimeout(hideTimer));
        tooltip.addEventListener('mouseleave', scheduleHide);
        document.addEventListener('keydown', event => { if (event.key === 'Escape') hide(); });
        document.addEventListener('click', event => {
            if (active && !active.label.contains(event.target) && !tooltip.contains(event.target)) hide();
        }, true);
        window.addEventListener('resize', hide);
        window.addEventListener('scroll', event => {
            if (!active || tooltip.contains(event.target)) return;
            const { label, control, text } = active;
            const rect = label.getBoundingClientRect();
            if (!label.getClientRects().length || rect.bottom < 0 || rect.top > window.innerHeight) hide();
            else show(label, control, text);
        }, true);
        function enhance(root) {
            const labels = [...(root.matches?.('label, .cfg-item') ? [root] : []), ...root.querySelectorAll('label, .cfg-item')];
            for (const label of labels) {
                const control = label.querySelector('input:not([type="hidden"]), select, textarea');
                if (!control?.id || control.dataset.helpReady) continue;
                let caption = label.querySelector('.stat-label, .paper-field-label');
                if (!caption) {
                    caption = document.createElement('span');
                    caption.className = 'stat-label';
                    // Keep help next to direct label text, never below the input.
                    for (const node of [...label.childNodes]) {
                        if (node === control || node.nodeType === 1 && (node.contains(control) || node.matches('input,select,textarea,small,.cfg-hint'))) break;
                        caption.append(node);
                    }
                    label.prepend(caption);
                }
                const labelText = [...caption.childNodes].filter(n => n.nodeType === 3 || n.nodeType === 1 && !n.matches('input,select,textarea,small')).map(n => QuantI18n.sourceText(n)).join(' ').trim();
                const existing = QuantI18n.sourceAttr(control, 'title') || QuantI18n.sourceAttr(label, 'title');
                const inline = QuantI18n.sourceText(label.querySelector('.cfg-hint, small')).trim();
                let text = existing || help[control.id] || resolveLegacy(control.id, labelText) || inline;
                if (!text && /^(agent-(token|job|audit)-filter-)/.test(control.id)) text = `按“${labelText.split(/\s/)[0]}”筛选管理记录；仅影响查询结果。`;
                if (!text) continue; // Missing semantics stay visible in the coverage audit, never invent a save behavior.
                const base = text;
                const limits = [];
                if (control.type === 'number' && control.id !== 'cfg-AUTH_TOKEN_TTL_HOURS') {
                    if (control.min !== '') limits.push(`最小 ${control.min}`);
                    if (control.max !== '') limits.push(`最大 ${control.max}`);
                    if (limits.length) text += ` 输入范围：${limits.join('，')}。`;
                }
                const extra = inline && !text.includes(inline) ? inline : '';
                if (extra) text += ` ${extra}`;
                const describe = () => {
                    if (document.documentElement.lang !== 'en-US') return text;
                    const translate = QuantI18n.message;
                    const range = limits.length ? 'Input range: ' + limits.map(value => translate(value)).join(', ') + '.' : '';
                    return [translate(base), range, translate(extra)].filter(Boolean).join(' ');
                };
                control.dataset.helpReady = 'true';
                control.dataset.configHelp = text;
                // One explanation for the whole label, including disabled controls.
                label.removeAttribute('title');
                control.removeAttribute('title');
                const description = document.createElement('span');
                description.id = `${control.id}-help`;
                description.className = 'config-help-description';
                QuantI18n.bind(description, describe);
                const describedBy = control.getAttribute('aria-describedby') || '';
                control.setAttribute('aria-describedby', `${describedBy} ${description.id}`.trim());
                const trigger = document.createElement('span');
                trigger.className = 'config-help-trigger';
                trigger.textContent = '?';
                trigger.tabIndex = 0;
                trigger.setAttribute('role', 'button');
                trigger.setAttribute('aria-label', `${labelText || '配置项'}说明`);
                trigger.setAttribute('aria-describedby', description.id);
                trigger.dataset.readonlyExempt = '1';
                const toggle = event => { event.preventDefault(); event.stopPropagation(); show(label, control, describe); };
                trigger.addEventListener('click', toggle);
                trigger.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') toggle(event); });
                label.append(description);
                caption.append(trigger);
                label.addEventListener('mouseenter', () => show(label, control, describe));
                label.addEventListener('mouseleave', scheduleHide);
                label.addEventListener('focusin', () => show(label, control, describe));
                label.addEventListener('focusout', event => { if (!label.contains(event.relatedTarget)) scheduleHide(); });
            }
        }
        enhance(document);
        const observer = new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes) {
                if (node.nodeType === 1 && !node.classList.contains('config-help-description') && !node.classList.contains('config-help-trigger')) enhance(node);
            }
        });
        const scopedRoots = ['tab-config', 'tab-quant', 'tab-paper', 'tab-intelligent-backtest', 'tab-tokenized-equities']
            .map(id => document.getElementById(id))
            .filter(Boolean);
        if (scopedRoots.length > 0) {
            scopedRoots.forEach(target => observer.observe(target, { childList: true, subtree: true }));
        } else {
            observer.observe(document.body, { childList: true, subtree: true });
        }
        return { enhance, disconnect: () => { observer.disconnect(); tooltip.remove(); } };
    }
    window.ConfigHelp = { help, install };
})();
