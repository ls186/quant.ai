(() => {
 const el = key => document.getElementById(`multi-quant-${key}`);
 const labels = {trend_pullback:'趋势回踩',range_reversion:'均值回归',minute_scalp:'分钟剥头皮',volatility_breakout:'放量突破',all:'周期评估',ai_selector:'AI 选策略',portfolio:'组合风控',paper:'影子验证',testnet:'测试网',live:'正式盘',pending:'待确认',opened:'已开仓',evaluated:'已评估',blocked:'已拦截',error:'异常',closed:'已平仓',reduced:'已减仓',rolled_back:'成交后回滚',config_infeasible:'配置不可行',risk_config_observed:'风控参数快照'};
 const statusLabel = status => labels[status] || '其他状态';
 const symbolLabel = symbol => symbol === '*' ? '全部币种' : symbol;
 const exitLabels={stop_loss:'策略止损',risk_stop:'风险保护止损',take_profit:'策略止盈',max_holding:'持仓到期',protective_stop:'附加止损保护',trailing_stop:'移动止盈保护',partial_profit:'分批止盈',dynamic_reduce:'动态减仓',loss_reduce_recovery_exit:'减仓后回本退出',low_efficiency_exit:'低效持仓退出',post_fill_slippage_rollback:'成交后风险回滚',requested_close:'主动平仓',exchange_close:'交易所成交退出',scalp_15m_reversal:'15分钟反转退出'};
 const executionReasons = {
  quant_entry_estimate_rejected:'入场价格估算未达标',
  quant_entry_quote_stale:'入场报价已过期或无效',
  quant_entry_plan_changed:'入场计划或风控配置已变化',
  quant_entry_incompatible:'入场条件与风控规则不兼容',
  quant_signal_expired:'量化信号已过期',
  quant_signal_price_deviation:'盘口价格偏离信号价',
  scanner_execution_price_gap:'盘口价格偏离信号价',
  scanner_execution_spread:'买卖价差超过上限',
  scanner_execution_depth:'盘口深度不足',
  quant_candidate_instrument_invalid:'合约下单规则无法核验',
  quant_candidate_quantity_minimum:'预计下单数量低于最小值',
  quant_candidate_quantity_budget:'预计下单数量超出预算',
  quant_candidate_notional_minimum:'预计下单名义金额低于最小值',
  quant_validation_stop_leverage:'验证单杠杆与止损距离不匹配',
  quant_validation_ioc_quote_moved:'盘口已偏离验证单限价',
  quant_budget_ioc_quote_moved:'盘口已偏离量化保护限价',
  quant_minute_scalp_book_imbalance:'盘口挂单明显逆向',
  quant_minute_scalp_scan_slow:'分钟行情读取超时',
  quant_minute_scalp_expired:'分钟剥头皮入场窗口已过',
  quant_shadow_disabled_or_changed:'影子账户状态已变化',
  trading_instrument_unavailable:'当前交易环境合约不可用',
  trading_instrument_check_failed:'当前交易环境合约核验失败',
  native_stop_failed:'原生止损设置失败',
  quant_recovery_protection:'恢复核对时原生止损维护失败',
  'Missing or stale closed regime candles':'行情数据缺失或已过期',
 };
 function executionEventReason(raw, payload) {
  const reason = typeof raw === 'string' ? raw.trim() : '';
  const unwrapped = reason.replace(/^(?:Error|QuantEntryBlockedError):\s*/, '');
  const code = unwrapped.split(':', 1)[0];
  const assessment = payload?.portfolio?.ranking?.executionAssessment;
  const result = payload?.result;
  const resultEvidence = result?.reasonCode === code ? result.evidence : undefined;
  const evidence = resultEvidence?.reasonCode === code ? resultEvidence.evidence :
   resultEvidence ?? (assessment?.reasonCode === code ? assessment.evidence : undefined);
  let title = Object.hasOwn(exitLabels, code) ? exitLabels[code] :
   Object.hasOwn(executionReasons, code) ? executionReasons[code] :
   /^[a-z][a-z\d]*(?:_[a-z\d]+)+$/.test(unwrapped) ? '执行原因待识别' : unwrapped;
  const facts = [];
  if (code === 'quant_entry_estimate_rejected') {
   const {rewardRisk, edgeBps, limits} = evidence ?? {};
   if (Number.isFinite(rewardRisk) && Number.isFinite(limits?.minRewardRisk)) {
    if (rewardRisk < limits.minRewardRisk) title = '扣费后盈亏比不足';
    facts.push(`扣费后盈亏比 ${rewardRisk.toFixed(3)}（最低 ${limits.minRewardRisk.toFixed(2)}）`);
   }
   if (Number.isFinite(edgeBps) && Number.isFinite(limits?.minEdgeBps)) {
    facts.push(`扣费后目标空间 ${edgeBps.toFixed(2)} bps（最低 ${limits.minEdgeBps.toFixed(2)} bps）`);
   }
  }
  if (code === 'quant_entry_quote_stale' && Number.isFinite(evidence?.maxAgeMs)) {
   facts.push(`报价有效期 ${evidence.maxAgeMs / 1000} 秒`);
  }
  return {title:title || '暂无说明', facts, original:title !== reason ? reason : ''};
 }
 const modeName = mode => mode === 'multi' ? '多策略量化' : '原超短线';
 const stamp = value => value ? new Date(value).toLocaleString(document.documentElement.lang,{hour12:false}) : '尚未运行';
 const make = (tag, className, text) => {const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=String(text);return node;};
 const badge = (text,tone='') => {const node=make('span','quant-badge',text);node.dataset.tone=tone;return node;};
 const tone = status => status === 'error' || status === 'config_infeasible' ? 'error' : status === 'opened' || status === 'evaluated' ? 'ok' : 'wait';
 let current=null, currentRevision=null, eventHistory=null, eventPage=1, eventRequest=0;
 const readRevision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
 function validateStrategySelection() {
  const boxes=[...document.querySelectorAll('[data-quant-strategy]')];
  const selected=boxes.filter(box=>box.checked).map(box=>box.dataset.quantStrategy);
  const minute=selected.includes('minute_scalp'), timeframe=el('timeframe').value;
  let error='';
  if(el('mode').value==='multi') {
   if(!selected.length)error='请至少选择一项策略。';
   else if(minute&&(selected.length!==1||timeframe!=='1m'))error='分钟剥头皮需单独运行：取消其他策略，仅勾选“分钟剥头皮”，并将信号周期设为“1分钟收盘”。';
   else if(timeframe==='1m'&&!minute)error='1分钟周期仅支持分钟剥头皮；原有策略请选择5分钟或15分钟周期。';
   else if(minute&&el('selection').value==='ai')error='分钟剥头皮请选择“手动策略组合”或“规则自适应”，不支持 AI 自适应。';
  }
  const hint=el('strategy-validation');
  if(hint){hint.textContent=error||'分钟剥头皮仅支持单选、1分钟周期及手动/规则选择；原有策略可组合使用5分钟或15分钟周期。';hint.dataset.type=error?'error':'';}
  for(const input of [el('timeframe'),el('selection'),...boxes])input.setAttribute('aria-invalid',String(!!error));
  const minuteSelected = selected.includes('minute_scalp');
  const minuteSec = el('minute-universe-section');
  if (minuteSec) minuteSec.hidden = !minuteSelected;
  return error;
 }
 const minuteUniverseNote='仅在启用分钟剥头皮时生效。动态补充只从扫描器本轮已允许的市场中挑选，每15分钟重选，固定币种始终保留；合计不超过4个，正式盘只能使用固定币种。';
 const parseSymbols=text=>text.split(',').map(s=>s.trim().toUpperCase().replace(/_USDT$/,'')).filter(Boolean);
 function validateMinuteUniverse() {
  const symbols=parseSymbols(el('minuteScalpSymbols').value),dynamic=el('minuteScalpUniverse').value==='dynamic',slots=Number(el('minuteScalpDynamicSlots').value);
  el('minuteScalpDynamicSlots').disabled=!dynamic;
  let error='';
  if(!symbols.length||symbols.length>4||new Set(symbols).size!==symbols.length||symbols.some(s=>!/^[A-Z0-9]{2,20}$/.test(s)))error='固定币种须为1～4个不重复的币种代码，用英文逗号分隔，例如 BTC,ETH。';
  else if(dynamic&&el('execution').value==='live')error='正式盘只能使用固定币种；动态补充请先在影子验证或测试网观察。';
  else if(dynamic&&symbols.length+slots>4)error=`固定币种 ${symbols.length} 个加动态补充 ${slots} 个超过上限 4 个，请减少其中一项。`;
  const hint=el('minute-universe-validation');hint.textContent=error||minuteUniverseNote;hint.dataset.type=error?'error':'';
  for(const input of [el('minuteScalpSymbols'),el('minuteScalpUniverse'),el('minuteScalpDynamicSlots')])input.setAttribute('aria-invalid',String(!!error));
  return error;
 }
 function renderMinuteUniverse(p) {
  const u=p.universe;
  if(!u){el('health').append(make('p','quant-muted','分钟剥头皮币种范围：尚未扫描。'));return;}
  if(u.missingAnchors?.length)el('health').append(make('p','quant-muted',`注意：固定币种 ${u.missingAnchors.join(' / ')} 不在扫描器本轮允许的市场中，本轮未扫描。请检查币种白/黑名单、候选池或扫描数量上限。`));
  const floor=u.costFeasible===false?u.costReason:Number.isFinite(u.minAtrPctForCost)?`按当前成本与盈亏比，1m ATR 须 ≥ ${Number(u.minAtrPctForCost).toFixed(3)}% 才可能入场。`:'';
  if(u.costFeasible===false){el('health').append(make('p','quant-muted',floor));return;}
  if(u.mode!=='dynamic'){el('health').append(make('p','quant-muted',`币种范围：仅固定币种。${floor}`));return;}
  const picks=(u.dynamic||[]).map(d=>`${d.symbol}（达标 ${(d.eligibleShare*100).toFixed(0)}%，价差 ${Number(d.spreadBps).toFixed(2)} bps）`).join('、');
  el('health').append(make('p','quant-muted',`动态补充：${picks||(u.refreshedAt?'本轮无合格币种':'首次筛选进行中，暂只扫固定币种')} · ${u.refreshing?'正在重选':u.refreshedAt?`筛选于 ${stamp(u.refreshedAt)}`:'尚未完成筛选'}。${floor}`));
  if(u.error)el('health').append(make('p','quant-muted',`动态筛选失败：${u.error}；暂只扫固定币种。`));
  if(u.rejected?.length){
   const detail=make('details','quant-universe-rejected');detail.append(make('summary','',`未入选 ${u.rejected.length} 个币种及原因`));
   for(const r of u.rejected)detail.append(make('p','quant-muted',`${r.symbol}：${r.reason}`));
   el('health').append(detail);
  }
 }
 function renderLimits(data) {
  if(data.limits?.maxLeverage){el('leverage').max=String(data.limits.maxLeverage);el('leverage-hint').textContent=`账户允许最高 ${data.limits.maxLeverage}x；合约限制可能更低。单笔止损预算约束仓位；杠杆越高，保证金亏损保护对应的价格幅度越小。`;}
  if(data.environment)el('environment').textContent=`当前连接：${data.environment.exchange.toUpperCase()} · ${labels[data.environment.network]}。实际执行方式必须与连接一致；选择正式盘不会自动更换连接或账户。`;
 }
 async function request(path,options) {const r=await fetch(path,options);const data=await r.json();if(!r.ok||!data.success)throw Object.assign(new Error(data.message||'请求失败'),{status:r.status});return data;}
 function renderMode() {
  if(!current)return;
  const selected=el('mode').value, pending=selected!==current.mode;
  el('active-mode').textContent=`已生效：${modeName(current.mode)}${current.mode==='multi' ? ` · ${labels[current.execution]}` : ''}`;
  el('mode-summary').textContent=`${modeName(current.mode)}${current.mode==='multi' ? ` · ${labels[current.execution]}` : ''}${pending?' · 有待保存的模式切换':''}`;
  el('mode-hint').textContent=pending?`待切换到${modeName(selected)}，保存后生效；当前引擎仍在运行。`:'切换只影响新入场，已有持仓继续按原策略管理。';
  for(const mode of ['multi','legacy']) {
   const panel = el(`${mode}-panel`), fields = el(`${mode}-fields`), stateEl = el(`${mode}-state`);
   if (!panel || !fields || !stateEl) continue;
   const selectedPanel=selected===mode;
   panel.open=selectedPanel;
   fields.disabled=!selectedPanel||(mode==='legacy'&&(window.quantWorkspaceViews?.configLoading===true||window.quantWorkspaceViews?.configReady===false));
   stateEl.textContent=selectedPanel?(pending?'待切换 · 未保存':'当前模式参数'):'配置保留 · 当前未选择';
  }
  el('save').textContent=selected==='multi'?'保存多策略配置':'保存引擎选择';
  const isAiSelection = el('selection')?.value === 'ai';
  if (el('ai-settings')) el('ai-settings').hidden = !isAiSelection;
  if (el('ai-overview-section')) el('ai-overview-section').hidden = !isAiSelection;
  if (el('ai-feedback-panel')) el('ai-feedback-panel').hidden = !isAiSelection;
  if (el('legacy-status-panel')) el('legacy-status-panel').hidden = current.mode === 'multi';
  if (el('legacy-panel')) el('legacy-panel').hidden = selected === 'multi';
  el('records-scope').textContent=current.mode==='multi'?'当前为多策略模式。概览汇总历史运行记录，当前异常与累计事件分别统计。':'当前为原超短线模式。概览保留多策略历史记录；已有影子仓仍可能更新。';
  validateStrategySelection();
 }
 function renderEvents() {
  const rows=eventHistory?.events||[];
  el('event-count').textContent=eventHistory?`第 ${eventPage} 页 · 当前 ${rows.length} / 共 ${eventHistory.total} 条`:'尚未加载';
  el('event-prev').disabled=!eventHistory||eventPage<=1;
  el('event-next').disabled=!eventHistory||eventPage*eventHistory.pageSize>=eventHistory.total;
  el('recent').replaceChildren();
  if(!rows.length){el('recent').append(make('p','quant-empty','暂无符合条件的事件'));return;}
  for(const row of rows) {
   const line=make('article','quant-event');
   const time=make('time','',stamp(row.created_at));time.dateTime=row.created_at;
   let payload;try{payload=typeof row.payload==='string'?JSON.parse(row.payload):row.payload;}catch{}
   const reason=executionEventReason(row.reason,payload);
   const detail=make('details');detail.append(make('summary','',reason.title));
   const validation=payload?.signal?.validation==='testnet_cadence'?' · 小仓验证单':'';
   detail.append(make('div','quant-event-meta',`${labels[row.execution]||row.execution} · ${labels[row.strategy]||row.strategy}${validation} · ${stamp(row.created_at)}`));
   if(reason.facts.length)detail.append(make('div','quant-event-meta',reason.facts.join(' · ')));
   if(reason.original)detail.append(make('div','quant-event-meta',`原始原因 · ${reason.original}`));
   if(payload?.stage==='instrument_eligibility'){
    const availability={unavailable:'明确不可用',unknown:'核验失败，可用性未知'}[payload.availability]||'旧记录，未区分不可用与查询失败';
    const checked=Number.isFinite(payload.checkedAt)&&payload.checkedAt>0?stamp(payload.checkedAt):'未知';
    const retry=Number.isFinite(payload.retryAt)&&payload.retryAt>0?`最早重新核验 ${stamp(payload.retryAt)}`:payload.availability==='unknown'?'下次扫描重新核验':'重试时间未知';
    detail.append(make('div','quant-event-meta',`合约核验（历史记录）：${availability} · 本次检查 ${checked} · ${retry}。不代表当前交易资格，实际下单仍须预检。`));
   }
   if(Number.isFinite(payload?.ruleSignals))detail.append(make('div','quant-event-meta',`规则信号 ${payload.ruleSignals} · 筛选后 ${payload.signals} · ${payload.ruleReason||''}`));
   if(payload?.selector)detail.append(make('div','quant-event-meta',`选择来源：${{ai:'AI',fallback_rules:'规则回退',fallback_pause:'暂停'}[payload.selector.source]||payload.selector.source} · ${payload.selector.reason||''}`));
   if(payload?.latestChoice){const choice=payload.latestChoice;detail.append(make('div','quant-event-meta',`本次判断：${choice.strategies.map(s=>labels[s]||s).join(' / ')||'暂停'} · ${choice.direction} · 置信度 ${choice.confidence} · ${choice.reason}`));}
   for(const diagnostic of payload?.strategyDiagnostics||[]){
    detail.append(make('strong','quant-event-meta',`${labels[diagnostic.strategy]||diagnostic.strategy}${diagnostic.enabled?'':' · 未启用'}`));
    for(const check of diagnostic.checks||[])detail.append(make('div','quant-event-meta',`${check.side==='long'?'多头':'空头'}：${check.failed.length?check.failed.join('；'):'结构、方向及成本检查通过'}`));
   }
   if(payload?.selectionMarketSource)detail.append(make('div','quant-event-meta',`信号行情源：${payload.selectionMarketSource}（本次历史评估）`));
   if(payload?.features){
    const f=payload.features,fmt=(n,d=3)=>Number.isFinite(n)?n.toFixed(d):'未知';
    const ratio=Number.isFinite(f.volumeRatio)&&f.volumeRatio>0&&f.volumeRatio<0.01?f.volumeRatio.toExponential(2):fmt(f.volumeRatio,2);
    const minute=payload.config?.timeframe==='1m'||payload.strategyDiagnostics?.some(d=>d.strategy==='minute_scalp'&&d.enabled);
    detail.append(make('div','quant-event-meta',`价格 ATR ${fmt(f.atrPct)}% · 历史区间 ${fmt(f.rangePct)}% · 量比 ${ratio}${minute?'':` · 小时均线偏离 ${fmt(f.hourlySeparationPct)}%`}`));
    if(minute){
     const c=payload.config,cost=c&&[c.feeBpsPerSide,c.slippageBpsPerSide,c.maxSpreadBps].every(Number.isFinite)?2*(c.feeBpsPerSide+c.slippageBpsPerSide)+c.maxSpreadBps:null;
     const floor=f.minuteCostFeasible===0
      ?`分钟扣费无可行 ATR 区间 · 最高扣费盈亏比 ${fmt(f.minuteMaxRewardRisk,4)}（要求 ≥${fmt(c?.minRewardRisk,2)}） · 最大净空间 ${fmt(f.minuteMaxEdgeBps,2)} bps（要求 ≥${fmt(c?.minEdgeBps,2)}） · 提高波动无法解除此限制`
      :f.minuteCostFeasible===1
       ?`分钟扣费 ATR 下限 ${fmt(f.minAtrPctForCost)}%${Number.isFinite(f.atrPct)&&Number.isFinite(f.minAtrPctForCost)&&f.atrPct<f.minAtrPctForCost?' · 当前波动不足，结构成立也不能入场':''}`
       :`旧版扣费 ATR 估算 ${fmt(f.minAtrPctForCost)}%（未校验止盈/止损封顶，请查看最新评估）`;
     detail.append(make('div','quant-event-meta',`${floor}${cost===null?'':` · 估算往返成本 ${fmt(cost,1)} bps（含配置的最大价差）`} · 5m 背景：${{trend_up:'上行',trend_down:'下行',range:'震荡'}[payload.regime]||'未知'}`));
    }
   }
   if(payload?.exitContext){const source={account_protection:'账户保护',stop_loss_monitor:'止损与到期监控',trailing_stop_monitor:'移动止盈监控',partial_profit_monitor:'分批止盈监控',position_adjust_monitor:'仓位调整',exchange:'交易所',execution:'成交风险检查',tool:'主动操作'}[payload.exitContext.source]||'其他';detail.append(make('div','quant-event-meta',`退出来源：${source}`));}
   const cost=payload?.costDiagnostics, estimate=cost?.trendBreakout;
   if(cost?.version===1 && estimate && [cost.atrPct,estimate.roundTripCostBps,estimate.targetBps,estimate.requiredTargetBps,estimate.rewardRisk,estimate.minRewardRisk].every(Number.isFinite)) {
    detail.append(make('div','quant-event-meta',`成本诊断：结构通过 ${cost.structurePassed} · 成本/RR 拒绝 ${cost.costRejected} · 规则放行 ${cost.admitted}（策略选择前）`));
    detail.append(make('div','quant-event-meta',`参考价估算：往返成本 ${estimate.roundTripCostBps.toFixed(2)} bps · ATR ${cost.atrPct.toFixed(4)}% · 趋势/突破目标 ${estimate.targetBps.toFixed(2)} bps / 至少需 ${estimate.requiredTargetBps.toFixed(2)} bps · 扣费 RR ${estimate.rewardRisk.toFixed(3)} / 最低 ${estimate.minRewardRisk.toFixed(2)} · ${estimate.feasible?'成本空间达标，仍需结构与执行检查':'当前波动下成本空间不足'}；均值回归按各候选目标单独核验。`));
   }
   const costEvidence=payload?.costEvidence||estimate?.costEvidence;
   if(costEvidence||cost||payload?.features?.minuteCostFeasible!==undefined){
    const parts=costEvidence?.components;
    const budget=costEvidence?.protocol===1&&costEvidence.kind==='execution_budget'&&costEvidence.unit==='price_return_bps'&&parts&&[parts.feesRoundTripBps,parts.slippageRoundTripBps,parts.spreadBudgetBps].every(n=>Number.isFinite(n)&&n>=0);
    detail.append(make('div','quant-event-meta',budget
     ?`成本口径：配置预算 · 往返手续费 ${parts.feesRoundTripBps.toFixed(2)} / 滑点 ${parts.slippageRoundTripBps.toFixed(2)} / 价差预算 ${parts.spreadBudgetBps.toFixed(2)} bps（价格收益口径，未乘杠杆）；资金费、模型成本未计入，完整净收益未知。`
     :'成本证据来源未知（旧版或不完整记录）；不能作为实际成交费用或完整净收益依据。'));
   }
   const policy=payload?.exitPolicy;if(policy&&[policy.stopPrice,policy.targetPrice,policy.maxHoldingHours].every(Number.isFinite))detail.append(make('div','quant-event-meta',`本仓止损 ${Number(policy.stopPrice.toPrecision(8))} · 目标 ${Number(policy.targetPrice.toPrecision(8))} · 最长 ${policy.maxHoldingHours} 小时`));
   const rank=payload?.portfolio?.ranking,allocation=payload?.portfolio?.finalAllocation||payload?.portfolio?.allocation;
   if(rank)detail.append(make('div','quant-event-meta',`跨币排序 ${rank.rank}/${rank.candidates} · 扣费后盈亏比 ${Number(rank.rewardRisk).toFixed(2)}`));
   if(allocation)detail.append(make('div','quant-event-meta',`本次分配：保证金 ${Number(allocation.margin).toFixed(3)} / 名义金额 ${Number(allocation.notional).toFixed(3)} / 估算止损风险 ${Number(allocation.risk).toFixed(3)} USDT；已有风险 ${Number(allocation.usedRisk).toFixed(3)} USDT`));
   if(Number.isFinite(allocation?.riskBudget))detail.append(make('div','quant-event-meta',`批准止损上限 ${Number(allocation.riskBudget).toFixed(3)} USDT（与预计消耗分别记录）`));
   const correlation=allocation?.correlation;
   if(correlation){detail.append(make('div','quant-event-meta',`相关组合：${(correlation.members||[]).map(p=>`${p.symbol} ${p.side==='long'?'多':'空'}`).join('、')} · 已占用 ${Number(correlation.usedRisk).toFixed(3)} USDT · ${correlation.hours} 小时窗口 · 阈值 ${correlation.threshold}`));
    for(const pair of correlation.pairs||[])detail.append(make('div','quant-event-meta',`${pair.a.symbol}/${pair.b.symbol}：${pair.directional===null?'样本不足，保守合组':`方向相关性 ${Number(pair.directional).toFixed(3)}`} · ${pair.reason}`));}
   for(const r of Array.isArray(payload?.ranking)?payload.ranking:[])detail.append(make('div','quant-event-meta',`${r.rank}. ${r.symbol} · ${labels[r.strategy]||r.strategy} · ${r.side==='long'?'做多':'做空'} · 扣费后盈亏比 ${Number(r.rewardRisk).toFixed(2)}`));
   const statusBadge=badge(statusLabel(row.status),tone(row.status));if(!labels[row.status])statusBadge.title=String(row.status);
   line.append(time,make('strong','',symbolLabel(row.symbol)),make('span','quant-event-stage',labels[row.strategy]||row.strategy),statusBadge,detail);
   el('recent').append(line);
  }
 }
 async function loadEvents(reset=false) {
  if(reset)eventPage=1;
  const generation=++eventRequest;
  eventHistory=null;renderEvents();el('event-count').textContent='加载中…';
  try {
   const token=sessionStorage.getItem('auth_token');
   if(!token)throw new Error('请先登录后查看完整事件历史');
   const data=await request(`/api/quant/events?scope=${encodeURIComponent(el('event-scope').value||'execution')}&status=${encodeURIComponent(el('event-filter').value||'all')}&page=${eventPage}`,{headers:{Authorization:`Bearer ${token}`}});
   if(generation!==eventRequest)return;
   eventHistory=data;renderEvents();
  } catch(error) {if(generation===eventRequest){el('event-count').textContent='加载失败';el('recent').replaceChildren(make('p','quant-empty',error.message));}}
 }
 function renderAiFeedback(feedback) {
  const root=el('ai-feedback');if(!root)return;
  const expanded=new Set([...root.children].filter(node=>node.open&&node.dataset.feedbackGroup).map(node=>node.dataset.feedbackGroup));
  root.replaceChildren();
  if(!feedback){root.append(make('p','quant-muted','尚无可核验的决策反馈。'));return;}
  const sources={ai:'AI 选择',manual:'手动策略',rules:'规则自适应',fallback_rules:'AI 未采用时规则回退',fallback_pause:'AI 暂停',unverified_ai:'AI 归属未核验',legacy_unattributed:'旧记录未归属'};
  root.append(make('p','quant-muted',`最近 ${feedback.windowSignals}/${feedback.maximumSignals} 条信号 · 仅完整平仓计入结果 · 概率尚未校准`));
  const cohort=row=>`${row.environment||'环境未核验'} · ${row.provider||'供应商未核验'}${row.endpointHash?` · 端点 ${row.endpointHash.slice(0,12)}`:''}`;
  if(feedback.adoption){
   const a=feedback.adoption,percent=n=>n==null?'无样本':`${(n*100).toFixed(1)}%`;
   root.append(make('h4','quant-subtitle','AI 采纳与候选筛选效果'));
   root.append(make('p','quant-muted',`调用窗口 ${a.windowAttempts} 次 · 扫描窗口 ${a.windowEvaluations} 条 · 被后续选择替代 ${a.supersededEvaluations} 条 · 无效或不可归属 ${a.invalidEvaluations} 条`));
   for(const g of a.calls||[])root.append(make('p','quant-muted',`${g.model} · ${cohort(g)} · ${labels[g.execution]||g.execution} · 行情 ${g.marketSource||'未知'} · 门槛 ${g.minConfidence??'未知'} · 协议 ${g.protocol}：采纳 ${g.adopted}/${g.attempts}（${percent(g.adoptionRate)}）· 低适配 ${g.lowConfidence} · 待确认 ${g.pending} · 失败 ${g.rejected} · 未完成 ${g.unfinished}；入场成熟 ${g.readiness.ready} / 等待 ${g.readiness.waiting} / 未知 ${g.readiness.unknown} / 历史缺失 ${g.readiness.unavailable}`));
   for(const g of a.filters||[])root.append(make('p','quant-muted',`${sources[g.source]||g.source} · ${cohort(g)} · 行情 ${g.marketSource||'未知'} · 门槛 ${g.minConfidence??'未知'} · ${labels[g.execution]||g.execution} · ${g.model||'无模型归属'} · 协议 ${g.protocol??'未知'} · ${g.ruleProfile}：${g.evaluations} 次评估，规则候选 ${g.ruleSignals}，保留 ${g.retainedSignals}，过滤 ${g.filteredSignals}（${percent(g.filterRate)}）· 筛选后阻断 ${g.blockedAfterSelection||0} 次评估`));
   for(const note of a.limitations||[])root.append(make('p','quant-muted',note));
  }
  if(feedback.usage){
   root.append(make('h4','quant-subtitle','量化选择器 Token 用量'));
   root.append(make('p','quant-muted',`最近 ${feedback.usage.windowAttempts}/${feedback.usage.maximumAttempts} 次选择尝试；仅汇总供应商已返回用量。历史和失败请求可能缺失，未知不计为零；不包含主交易 Agent，也不代表费用账单。`));
   const count=metric=>metric?.tokens==null?'未知':`${Number(metric.tokens).toLocaleString(document.documentElement.lang)}（${metric.calls} 次有记录）`;
   for(const group of feedback.usage.groups||[])root.append(make('p','quant-muted',`${group.model} · ${labels[group.execution]||group.execution} · ${cohort(group)} · 协议 ${group.protocol} · 已报告 ${group.reportedCalls}/${group.attempts} 次 · 输入 ${count(group.inputTokens)} · 输出 ${count(group.outputTokens)} · 总计 ${count(group.totalTokens)} · 缓存输入 ${count(group.cachedInputTokens)} · 推理 ${count(group.reasoningTokens)}`));
  }
  const forecasts=feedback.forecasts;
  if(forecasts){
   root.append(make('h4','quant-subtitle','独立方向预测核验'));
   root.append(make('p','quant-muted',`${forecasts.target}。最近 ${forecasts.windowAttempts} 次调用，旧记录无预测目标 ${forecasts.legacy}，目标凭据无效 ${forecasts.invalidTargets}。`));
   if(!forecasts.groups?.length)root.append(make('p','quant-muted','尚无前瞻预测样本。新一轮 AI 选择会同时请求独立上涨概率，收盘后核验；历史选择置信度不会补造为预测概率。'));
   for(const group of forecasts.groups||[]){
    const item=make('details','quant-config-section');item.dataset.feedbackGroup=JSON.stringify(['forecast',group.environment,group.execution,group.provider,group.endpointHash,group.model,group.protocol,group.source]);item.open=expanded.has(item.dataset.feedbackGroup);
    item.append(make('summary','',`${group.model} · ${labels[group.execution]||group.execution} · 不重叠预测 ${group.samples} 次`));
    item.append(make('p','quant-muted',`${cohort(group)} · 协议 ${group.protocol} · 行情 ${group.source}`));
    item.append(make('p','',`调用 ${group.attempts} · 概率缺失/无效/迟到 ${group.missingProbability} · 待核验 ${group.pending} · 凭据异常 ${group.invalidEvidence} · 已核验 ${group.evaluated} · 重叠排除 ${group.overlapping}`));
    item.append(make('p','',group.brier===null?'暂无可评分样本。':`Brier 误差 ${Number(group.brier).toFixed(4)} · 固定 50% 对照 ${Number(group.constantHalfBrier).toFixed(4)}（越低越好，不能单凭此值认定校准成功）`));
    item.append(make('p','quant-muted',group.observationSufficient?'达到观察数量门槛，仍需审查分布、相关性与后续样本。':`样本不足：至少 ${forecasts.minimumSamples} 个同币不重叠窗口后再观察分布。`));
    for(const bin of group.bins||[])if(bin.samples)item.append(make('p','quant-muted',`上涨概率 ${bin.from}–${bin.to}：${bin.samples} 次 · 平均预测 ${(bin.meanProbability*100).toFixed(1)}% · 实际上涨 ${(bin.observedRate*100).toFixed(1)}%`));
    root.append(item);
   }
   for(const note of forecasts.limitations||[])root.append(make('p','quant-muted',note));
   root.append(make('h4','quant-subtitle','策略选择与交易结果'));
  }
  for(const row of feedback.attempts||[])root.append(make('p','quant-muted',`${row.model} · 协议 ${row.protocol} · ${cohort(row)} · ${{started:'调用中或中断待核验',active:'曾生效',pending:'等待切换确认',rejected:row.protocol>=6?'调用或格式失败':'旧版未采用/异常',not_adopted:'低置信度未采纳'}[row.status]||row.status} ${row.count} 次`));
  for(const group of feedback.groups||[]) {
   const item=make('details','quant-config-section');
   item.dataset.feedbackGroup=JSON.stringify([group.execution,group.source,group.environment,group.provider,group.endpointHash,group.model,group.protocol,group.strategy,group.ruleProfile,group.ruleVersionId]);
   item.open=expanded.has(item.dataset.feedbackGroup);
   item.append(make('summary','',`${labels[group.execution]||group.execution} · ${sources[group.source]||group.source} · ${labels[group.strategy]||group.strategy} · 完整平仓 ${group.closed} 笔`));
   item.append(make('p','',`${group.model||'确定性规则或未归属'}${group.protocol?` · 协议 ${group.protocol}`:''} · ${group.ruleProfile==='selective'?'更严格规则':group.ruleProfile==='standard'?'标准规则':group.ruleProfile==='registered'?'固定版本规则':'规则档位未知'}`));
   if(group.ruleVersionId)item.append(make('p','quant-muted',`规则版本 ${group.ruleVersionId.slice(4,16)}`));
   if(group.source==='ai')item.append(make('p','quant-muted',`${cohort(group)} · 有完整平仓的不同 AI 决策 ${group.closedDecisions??'未知'} 次`));
   item.append(make('p','',`信号 ${group.signals} · 拦截/异常 ${group.blocked} · 未结算 ${group.unsettled} · 盈利 ${group.wins} · 净盈亏 ${Number(group.pnl).toFixed(4)} USDT`));
   item.append(make('p','quant-muted',group.sampleSufficient?'已有观察样本，仍不构成因果对照或概率校准。':group.source==='ai'?`决策样本不足：至少 ${feedback.minimumSamples} 次不同 AI 决策有完整平仓后再观察分布；同次决策的多笔交易不重复计数。`:`样本不足：完整平仓至少 ${feedback.minimumSamples} 笔后再观察分布。`));
   if(group.source==='ai')for(const bin of group.confidenceBins||[])if(bin.samples)item.append(make('p','quant-muted',`选择置信度 ${bin.from}–${bin.to}：完整平仓 ${bin.samples}，盈利 ${bin.wins}；此分档不是预测胜率。`));
   root.append(item);
  }
  if(!feedback.groups?.length)root.append(make('p','quant-muted','暂无可关联的信号，等待新的决策及成交记录。'));
  for(const note of feedback.limitations||[])root.append(make('p','quant-muted',note));
 }
 function renderStatus(data) {
  if(data.aiFeedback!==undefined)renderAiFeedback(data.aiFeedback);
  const fundingRoot=el('position-funding');
  if(fundingRoot){
   fundingRoot.replaceChildren();
   const funding=data.funding?.positionSettlements;
   fundingRoot.append(make('p','quant-muted','显示最近核验的 30 个已平仓仓位。成交统计与 AI 反馈仍按原口径列示，不能相加。'));
   if(!funding?.supported)fundingRoot.append(make('p','quant-muted','当前账户尚无可核验的仓位资金费归属来源。'));
   else if(!funding.positions.length)fundingRoot.append(make('p','quant-muted','等待完整平仓及后台费用核验。'));
   for(const position of funding?.positions||[]){
    const item=make('div','quant-ai-item');
    if(position.status==='verified'){
     item.append(make('strong','',`${position.contract} · ${position.side==='long'?'多仓':'空仓'} · 资金费已归属`));
     item.append(make('p','',`资金费净收支 ${Number(position.fundingFee).toFixed(4)} USDT · 含资金费净盈亏 ${Number(position.netPnlAfterFunding).toFixed(4)} USDT`));
     item.append(make('p','quant-muted',`平仓 ${new Date(position.through).toLocaleString(document.documentElement.lang,{hour12:false})}`));
    }else item.append(make('p','quant-muted',`${position.contract||'仓位'} · 待核验：${position.error}`));
    item.append(make('small','quant-muted',`核验时间 ${new Date(Number(position.checkedAt)).toLocaleString(document.documentElement.lang,{hour12:false})}`));
    fundingRoot.append(item);
   }
  }
  renderLimits(data);
  const errors=(data.ai||[]).filter(row=>row.error).length;
  const opened=(data.summary||[]).filter(row=>row.status==='opened').reduce((sum,row)=>sum+Number(row.count),0);
  el('health').replaceChildren();
  for(const [label,value,note] of [
   ['最近扫描',data.health.lastScanAt?new Date(data.health.lastScanAt).toLocaleTimeString(document.documentElement.lang,{hour12:false}):'尚未运行',data.health.lastScanAt?new Date(data.health.lastScanAt).toLocaleDateString(document.documentElement.lang):'等待扫描器'],
   ['扫描币种',String(data.health.markets),'本轮覆盖'],
   ['当前 AI 异常',String(errors),errors?'将按配置重试 / 回退':'与历史累计异常分开统计'],
   ['累计开仓记录',String(opened),'含影子、测试网与正式盘记录']]) {
   const metric=make('div','quant-metric');metric.append(make('span','',label),make('strong','',value),make('small','',note));el('health').append(metric);
  }
  if(data.health.lastError)el('health').append(make('p','quant-muted',data.health.lastError));
  if(current?.strategies?.includes('minute_scalp') && data.health.minuteScalp) {
   const p=data.health.minuteScalp;
   el('health').append(make('p','quant-muted',`分钟剥头皮：${p.symbols.join(' / ') || '暂无可用币种'}；最近排队 ${p.lastQueueMs} ms，整轮 ${p.lastScanMs} ms，扫描超时 ${p.budgetExceeded} 次。信号窗口 30 秒，盘口有效期 2 秒；耗时超标时拒绝入场。`));
   renderMinuteUniverse(p);
  }
  if(el('pending')) {
   const pending=data.pendingOrders||[];el('pending').hidden=!pending.length;el('pending-list').replaceChildren();
   const stages={prepared:'提交前待核对',submitted:'等待订单回执',acknowledged:'等待成交核对',uncertain:'订单状态核对中',accounting:'成交记账恢复中',exiting:'等待继续平仓',exit_blocked:'环境不匹配'};
   for(const order of pending) {
    const line=make('article','quant-ai-row'),detail=make('div');
    detail.append(make('p','',order.lastError||'正在等待交易所返回可核验的订单和成交记录。'));
    detail.append(make('div','quant-ai-meta',`${stamp(order.createdAt)} · ${order.action==='exit'?`仓位 ${order.positionUid}`:order.orderId?`订单 ${order.orderId}`:'交易所尚未返回订单编号'}`));
    line.append(make('strong','',`${order.symbol} · ${order.action==='protection'?'保护单':order.action==='exit'?'全平请求':order.action==='close'?'平仓':'开仓'}`),badge(stages[order.status]||'待核对','wait'),detail);el('pending-list').append(line);
   }
  }
  el('summary').replaceChildren();
  for(const row of data.summary||[]) {
   const tr=make('tr');tr.append(make('td','',labels[row.strategy]||row.strategy),make('td','',labels[row.execution]||row.execution));
   const state=make('td'),stateBadge=badge(statusLabel(row.status),tone(row.status));if(!labels[row.status])stateBadge.title=String(row.status);state.append(stateBadge);tr.append(state,make('td','quant-number',row.count));el('summary').append(tr);
  }
  if(!data.summary?.length){const tr=make('tr'),td=make('td','quant-empty','暂无运行记录');td.colSpan=4;tr.append(td);el('summary').append(tr);}
  el('paper').replaceChildren();
  for(const [title,rows,format] of [
   ['影子验证',data.paper||[],r=>`${labels[r.strategy]||r.strategy} · ${r.status==='open'?'持仓':'已平仓'} ${r.count} 笔 · 已实现 ${Number(r.pnl).toFixed(2)} USDT`],
   ['交易所成交（未含资金费）',data.live||[],r=>`${labels[r.execution]||'测试网'} · ${labels[r.strategy]||r.strategy} · ${r.fills} 条成交 · 已实现 ${Number(r.realizedPnl).toFixed(2)} USDT`]]) {
   const section=make('section');section.append(make('h5','',title));if(!rows.length)section.append(make('p','quant-muted','暂无交易'));else rows.forEach(row=>section.append(make('p','',format(row))));el('paper').append(section);
  }
  if(data.funding) {
   const f=data.funding,section=make('section');section.append(make('h5','','账户资金费'));
   section.append(make('p','',f.totalsVerified===false?'账单金额尚不可核验，暂不展示为有效统计':f.through?`今日支付 ${Number(f.dailyPaid).toFixed(4)} / 收取 ${Number(f.dailyReceived).toFixed(4)} USDT`:'尚未核验交易所账单'));
   section.append(make('p','quant-muted',`核验至 ${stamp(f.through)} · ${{fresh:'已刷新',stale:'待刷新',error:'核验异常',not_initialized:'尚未启用实际执行'}[f.status]||'待核验'}`));
   section.append(make('p','quant-muted','按账户账单记账，支付额计入日亏损；尚未分摊至各策略。'));
   if(f.error)section.append(make('p','quant-muted',f.error));el('paper').append(section);
  }
  const aiRoot=el('ai');
  if(aiRoot){
   aiRoot.replaceChildren();
   for(const row of data.ai||[]) {
    const scopeValid=row.applicable===true,enabled=row.selectionEnabled===true;
    const valid=scopeValid&&enabled&&!!row.active&&!row.error&&!row.lowConfidence&&(row.validUntil||0)>Date.now();
    const choice=row.latestChoice||row.active;
    const line=make('article','quant-ai-row'),identity=make('div','quant-ai-identity');
    identity.append(make('strong','',row.symbol),badge(!enabled?(row.selectionEnabled===false?'当前未启用':'启用状态未知'):!scopeValid?'适用性未通过':row.error?'调用异常':row.lowConfidence?'未采纳':row.pending?'待确认':valid?'有效':'待更新',scopeValid&&enabled&&row.error?'error':valid&&!row.pending?'ok':'wait'));
    const strategies=make('div','quant-ai-strategies');
    strategies.append(make('div','quant-ai-meta',row.latestChoice?'本次 AI 判断':row.active?'历史选择':'尚无有效判断'));
    strategies.append(make('div','',(choice?.strategies||[]).map(s=>labels[s]||s).join(' / ')||(choice?'建议暂停新信号':'等待判断')));
    strategies.append(make('div','quant-ai-meta',`方向：${{both:'双向',long:'做多',short:'做空'}[choice?.direction]||'—'} · 策略适配置信度 ${Number.isFinite(choice?.confidence)?choice.confidence:'—'} / 门槛 ${row.minConfidence??current?.aiMinConfidence??'—'} · 切换确认 ${row.confirmations||0}/2`));
    strategies.append(make('div','quant-ai-meta',`入场成熟度（仅诊断）：${{ready:'成熟',waiting:'等待触发',unknown:'无法判断'}[choice?.entryReadiness?.status]||'历史记录未提供'}${choice?.entryReadiness?.reason?` · ${choice.entryReadiness.reason}`:''}；下单仍由实时规则与风控决定。`));
    const explanation=make('div');
    explanation.append(make('p','',row.error||choice?.reason||'尚无判断'));
    const effective=!enabled?(row.selectionEnabled===false?'当前执行未启用此 AI 选择；以下保留历史记录。':'缺少启用状态，不能确认当前采用此 AI 选择。'):valid?`当前采用：${(row.active.strategies||[]).map(s=>labels[s]||s).join(' / ')||'暂停新信号'} · ${{both:'双向',long:'做多',short:'做空'}[row.active.direction]} · ${row.active.ruleProfile==='selective'?'更严格规则':'标准规则'}`:`当前执行：${(row.fallback||current?.aiFallback)==='rules'?'规则回退，仍须满足入场与风控':'暂停新信号'}`;
    explanation.append(make('div','quant-ai-meta',effective));
    if(!scopeValid)explanation.append(make('div','quant-ai-meta',row.applicable===false?'环境、行情来源、模型或配置已变化，旧选择不适用。':'缺少适用性核验，不能确认该选择有效。'));
    if(row.notAdoptedReason)explanation.append(make('div','quant-ai-meta',row.notAdoptedReason));
    if(row.pending)explanation.append(make('div','quant-ai-meta','本次判断等待连续确认与最小保持时间，不代表已切换'));
    explanation.append(make('div','quant-ai-meta',`更新 ${stamp(row.attemptedAt)} · ${row.error?'故障重试':'下次评估'} ${stamp(row.nextAttemptAt)}`));
    line.append(identity,strategies,explanation);aiRoot.append(line);
   }
   if(!data.ai?.length)aiRoot.append(make('p','quant-empty','尚无 AI 选择记录；手动或规则模式不依赖 AI 判断'));
  }
  renderEvents();
 }
 let statusFlight,loadFlight,feedbackFlight,statusEpoch=0,lastStatusAt=0,saveBusy=false,legacySaveBusy=false;
 function freshness(state,message){
  const node=el('status-freshness');if(!node)return;
  node.dataset.state=state;
  node.textContent=`${message}${lastStatusAt?` 上次成功读取：${stamp(lastStatusAt)}。`:''}`;
 }
 function invalidateStatus(){statusEpoch++;statusFlight=null;freshness('stale','配置正在更新；已有状态仅供历史参考，不能据此判断当前风控或订单状态。');}
 function feedback(){
  if(feedbackFlight)return feedbackFlight;
  const root=el('ai-feedback');root.replaceChildren(make('p','quant-muted','正在加载决策与执行反馈…'));
  feedbackFlight=request('/api/quant/ai-feedback').then(data=>{
   if(data?.retired){root.replaceChildren(make('p','quant-muted','旧版 AI 策略选型反馈已退役，多策略量化当前采用确定性规则选型。'));return;}
   renderAiFeedback(data.feedback);
  }).catch(error=>{
   root.replaceChildren(make('p','quant-muted',`反馈加载失败：${error.message}。重新展开可重试。`));
  }).finally(()=>{feedbackFlight=null;});return feedbackFlight;
 }
 el('ai-feedback-panel')?.addEventListener('toggle',()=>{if(el('ai-feedback-panel').open)void feedback();});
 function status(afterSave=false){
  if(saveBusy&&!afterSave)return Promise.resolve();
  if(statusFlight)return statusFlight;
  const epoch=statusEpoch;
  freshness('loading','正在核验运行状态；显示内容为上次读取结果。');
  const task=request('/api/quant/status?view=overview').then(data=>{
   if(epoch!==statusEpoch)return;
   renderStatus(data);
   lastStatusAt=Date.now();freshness('fresh','以下为本次读取的状态快照；页面不自动轮询，操作前可刷新核验。');
   if(el('ai-feedback-panel')?.open)void feedback();
  }).catch(error=>{
   if(epoch!==statusEpoch)return;
   freshness('stale',`核验失败：${error.message}。旧数据不能代表当前风控或订单状态，请重试刷新。`);throw error;
  }).finally(()=>{if(statusFlight===task)statusFlight=null;});
  statusFlight=task;return task;
 }
 function load(){
  if(saveBusy){el('message').textContent='配置正在保存，请稍后刷新。';return Promise.resolve();}
  if(loadFlight)return loadFlight;
  el('save').disabled=true;
  loadFlight=loadCurrent().finally(()=>{loadFlight=null;el('save').disabled=false;});return loadFlight;
 }
 async function loadCurrent(){
  // Fetch independent reads together; a hidden feedback/events request cannot delay overview.
  const state=status().then(()=>({}),error=>({error}));
  try{const data=await request('/api/quant/config');current=data.config;currentRevision=readRevision(data.revision);
   renderLimits(data);
   for(const [key,value] of Object.entries(current))if(key!=='strategies'&&el(key))el(key).value=String(value);
   for(const box of document.querySelectorAll('[data-quant-strategy]'))box.checked=current.strategies.includes(box.dataset.quantStrategy);
   el('minuteScalpSymbols').value=(current.minuteScalpSymbols||[]).join(',');
   renderMode();validateMinuteUniverse();const result=await state;if(result.error)throw result.error;el('message').textContent='';return true;
  }catch(error){el('message').textContent=error.message;el('records-scope').textContent=`加载失败：${error.message}，可在策略配置中重试刷新。`;}
 }
 el('mode').onchange=renderMode;
 el('selection').onchange=()=>{if(el('ai-settings'))el('ai-settings').hidden=el('selection').value!=='ai';validateStrategySelection();};
 el('timeframe').onchange=validateStrategySelection;
 for(const key of ['minuteScalpSymbols','minuteScalpUniverse','minuteScalpDynamicSlots','execution'])el(key).addEventListener(key==='minuteScalpSymbols'||key==='minuteScalpDynamicSlots'?'input':'change',validateMinuteUniverse);
 for(const box of document.querySelectorAll('[data-quant-strategy]'))box.addEventListener('change',validateStrategySelection);
 for(const input of [el('timeframe'),el('selection'),...document.querySelectorAll('[data-quant-strategy]')]) {
  const descriptions=new Set((input.getAttribute('aria-describedby')||'').split(/\s+/).filter(Boolean));
  descriptions.add('multi-quant-strategy-validation');input.setAttribute('aria-describedby',[...descriptions].join(' '));
 }
 el('event-filter').onchange=()=>loadEvents(true);
 el('event-scope').onchange=()=>loadEvents(true);
 el('event-prev').onclick=()=>{if(eventPage>1){eventPage--;return loadEvents();}};
 el('event-next').onclick=()=>{if(eventHistory&&eventPage*eventHistory.pageSize<eventHistory.total){eventPage++;return loadEvents();}};
 el('refresh').onclick=async()=>{
  if(await load()) window.monitor?.showToast?.('量化配置', '配置与统计已刷新。', 'success');
 };
 el('status-refresh').onclick=async()=>{el('status-refresh').disabled=true;try{await Promise.all([status(),window.midTerm4hPanel?.refresh?.(),window.scannerManager?.updateStatus?.()]);}catch(error){el('records-scope').textContent=`刷新失败：${error.message}`;}finally{el('status-refresh').disabled=false;}};
 if (el('legacy-save')) el('legacy-save').onclick=async()=>{
  if(legacySaveBusy)return;
  if(window.quantWorkspaceViews?.configLoading){el('legacy-message').textContent='参数仍在加载，请稍后保存。';return;}
  if(window.quantWorkspaceViews?.configReady===false||window.scannerManager?.scannerAdmissionConfigLoaded!==true){el('legacy-message').textContent='参数未完整加载，请重新进入配置页加载后再保存。';return;}
  if(!window.scannerManager?.saveDirectOpenConfig){el('legacy-message').textContent='扫描器配置尚未就绪，请稍后重试。';return;}
  legacySaveBusy=true;el('legacy-save').disabled=true;el('legacy-message').textContent='正在保存原超短线参数…';
  try{const ok=await window.scannerManager.saveDirectOpenConfig({scope:'scalp'});el('legacy-message').textContent=ok?'原超短线参数已保存。交易引擎选择保持不变。':'未完成保存，请检查登录状态或错误提示。';}
  catch(error){el('legacy-message').textContent=`保存失败：${error.message}`;}
  finally{legacySaveBusy=false;el('legacy-save').disabled=window.quantWorkspaceViews?.configLoading===true||window.quantWorkspaceViews?.configReady===false||window.scannerManager?.scannerAdmissionConfigLoaded!==true;}
 };
 el('save').onclick=async()=>{
  if(loadFlight||saveBusy){el('message').textContent='配置正在读取或保存，请稍后重试。';return;}
  if(!current)return;
  const selectionError=validateStrategySelection();
  if(selectionError){el('message').textContent=`未保存：${selectionError} 输入已保留，请调整后再保存。`;return;}
  const token=sessionStorage.getItem('auth_token');if(!token){el('message').textContent='请先登录。';return;}
  if(!currentRevision){el('message').textContent='配置版本待核对，输入已保留。请刷新配置后再保存。';return;}
  const value={...current,mode:el('mode').value};
  if(value.mode==='multi'){
   const universeError=validateMinuteUniverse();
   if(universeError){el('message').textContent=`未保存：${universeError} 输入已保留，请调整后再保存。`;el('minuteScalpSymbols').focus?.();return;}
   for(const key of Object.keys(current)){
    if(key==='strategies'||key==='mode')continue;
    const input=el(key);if(!input)continue;if(!input.checkValidity()){input.reportValidity();return;}
    if(typeof current[key]==='boolean')value[key]=input.value==='true';
    else value[key]=Array.isArray(current[key])?parseSymbols(input.value):typeof current[key]==='number'?Number(input.value):input.value;
   }
   value.strategies=[...document.querySelectorAll('[data-quant-strategy]:checked')].map(box=>box.dataset.quantStrategy);
  }
  saveBusy=true;el('save').disabled=true;invalidateStatus();
  let saved=false;
  try{
   const data=await request('/api/quant/config',{method:'PATCH',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,'X-Quant-Config-Revision':currentRevision},body:JSON.stringify(value)});
   saved=true;current=data.config;currentRevision=readRevision(data.revision);renderMode();el('message').textContent='已保存，下一轮扫描生效。已有持仓继续按原策略管理。';invalidateStatus();await status(true);
  }catch(error){
   if(!saved&&error.status===409){
    currentRevision=null;
    el('message').textContent='配置已变化，输入已保留。请刷新配置并核对后再保存。';
    freshness('stale','配置版本已过期，请刷新核验当前设置。');
   }else{
    el('message').textContent=saved?`配置已保存，但状态核验失败：${error.message}。请刷新状态，无需重复保存。`:`保存未确认：${error.message}。请刷新配置核实结果。`;
    if(!saved)freshness('stale','保存结果尚未确认，旧状态不能代表当前风控或订单状态，请刷新核验。');
   }
  }
  finally{saveBusy=false;el('save').disabled=false;}
 };
 window.addEventListener?.('quant:config-updated',()=>{if(sessionStorage.getItem('auth_token'))void load();});
 window.multiQuantWorkspace = {load, loadEvents, get legacySaveBusy(){return legacySaveBusy;}, activate:async()=>{
  if(!current)return load();
  try{await status();}catch(error){el('records-scope').textContent=`刷新失败：${error.message}`;}
 }};
})();
