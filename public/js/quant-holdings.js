(() => {
 const root=document.getElementById('quant-holdings-root'); if(!root)return;
 const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);if(cls)n.className=cls;return n;};
 const time=v=>v?new Date(v).toLocaleString(document.documentElement.lang,{hour12:false}):'未知';
 const num=v=>typeof v==='number'&&Number.isFinite(v)?v.toLocaleString(document.documentElement.lang,{maximumFractionDigits:6}):'未知';
 const duration=v=>typeof v==='number'?`${num(v/60000)} 分钟`:'未知';
 const labels={stop_loss:'止损',trailing_stop:'移动止盈',partial_profit:'分批止盈',strategy_stop:'策略止损',risk_stop:'硬风险止损',soft_stop:'软止损',take_profit:'止盈',max_holding:'持仓到期',native_protection:'原生保护',external_close:'外部退出',account_exit:'账户退出',manual:'手工退出',rollback:'成交回滚',structure_exit:'结构退出',dynamic_reduce:'动态减仓',unknown:'未知原因'};
 const title=make('h3','持仓与退出诊断');
 const note=make('p','只读账本快照。缺失证据显示为未知；采样不能证明持续保护。时间以本机时区显示。','quant-muted');
 const form=make('form',undefined,'holding-filters');const inputs={};
 const add=(key,label,type='text')=>{const l=make('label',label);const i=make('input');i.type=type;i.id=`holding-${key}`;l.htmlFor=i.id;l.append(i);form.append(l);inputs[key]=i;return i;};
 const local=v=>new Date(v-new Date(v).getTimezoneOffset()*60000).toISOString().slice(0,16);
 add('from','开始时间','datetime-local').value=local(Date.now()-7*86400000);
 add('to','结束时间（不含）','datetime-local').value=local(Date.now());
 add('environment','环境 ID（留空按环境分组）').placeholder='binance:testnet:账户摘要';
 add('strategy','策略代码（留空全部）').placeholder='trend_pullback';
 add('version','策略版本（留空全部）');
 const reasonLabel=make('label','退出原因');const reason=make('select');reason.id='holding-reason';reasonLabel.htmlFor=reason.id;
 for(const [key,value] of [['','全部原因'],...Object.entries(labels).filter(([k])=>k!=='stop_loss')]){const o=make('option',value);o.value=key;reason.append(o);}reasonLabel.append(reason);form.append(reasonLabel);inputs.reason=reason;
 const query=make('button','查询');query.type='submit';const download=make('button','重新读取并导出 JSON');download.type='button';form.append(query,download);
 const status=make('p','选择日期后查询。');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 const summary=make('div',undefined,'holding-summary');const list=make('div');
 const pager=make('div',undefined,'holding-pager');const prev=make('button','上一页'),next=make('button','下一页'),pageText=make('span');prev.type=next.type='button';prev.disabled=next.disabled=true;pager.append(prev,pageText,next);
 root.append(title,note,form,status,summary,list,pager);
 let page=1,busy=false,loadedFilters=null;
 const pairs=(values)=>{const dl=make('dl',undefined,'holding-facts');for(const [k,v]of values){dl.append(make('dt',k),make('dd',v));}return dl;};
 function evidence(o){
  const box=make('div');if(!o){box.append(make('p','没有可核验的有效规则观察'));return box;}
  box.append(pairs([['协议',o.protocol],['观察时间',time(o.observedAt)],['仓位',o.position.positionUid||'未知'],['方向',o.position.side||'未知'],['实际杠杆',`${num(o.position.leverage)}x`],['数量',num(o.position.quantity)],['入场价',num(o.position.entryPrice)],['观察行情价',num(o.market.price)],['价格源','未独立核实'],['交易所行情时间',time(o.market.exchangeTimestamp)],['理论阈值价',num(o.effectiveThresholdPrice)],['确认语义',o.confirmationMode],['参数摘要',o.resolution?.configHash||'未知']]));
  if(o.frozenQuantPolicy)box.append(pairs([['策略止损价',num(o.frozenQuantPolicy.strategyStopPrice)],['硬 ROI 换算价',num(o.frozenQuantPolicy.hardStopPrice)],['冻结止损价',num(o.frozenQuantPolicy.stopPrice)],['最长持仓（小时）',num(o.frozenQuantPolicy.maxHoldingHours)]]));
  const states=make('details');states.append(make('summary','等待、确认与动态阈值（ROI 为保证金百分点；时间为毫秒）'));
  states.append(pairs(Object.entries(o.state).map(([k,v])=>[k,num(v)])));box.append(states);
  if(o.resolution)box.append(resolution(o.resolution));return box;
 }
 function resolution(r){const d=make('details');d.append(make('summary',`参数及最后变化层 · ${time(r.resolvedAt)}`));
  d.append(make('p','来源表示最后改变值的合并层，不证明数据库、环境变量或缓存的具体来源。','quant-muted'));
  d.append(pairs(Object.entries(r.effective).map(([k,v])=>[k,`${v===null?'未知':String(v)} · ${r.lastChangedLayer[k]||'未知'}`])));return d;}
 function render(data){summary.replaceChildren();list.replaceChildren();
  for(const s of data.report.summaries){const section=make('section',undefined,'holding-group');section.append(make('h4',s.environment||'环境未知'),pairs([
   ['完整已结束样本（统计分母）',s.completeFillLifecycleCount],['未平仓',s.openCount],['不完整持仓',s.incompleteCount],['窗口左截断',s.leftCensoredCount],['旧聚合账本样本',s.legacyClosedCount],['p10 / 中位数 / p90',`${duration(s.p10HoldingMs)} / ${duration(s.medianHoldingMs)} / ${duration(s.p90HoldingMs)}`],
   ...s.shortHoldingShares.map(x=>[`小于 ${x.thresholdMs/60000} 分钟`,`${x.count} / ${x.denominator} · ${x.share===null?'未知':num(x.share*100)+'%'}`]) ]));summary.append(section);}
  if(!data.total)list.append(make('p','该窗口与筛选条件下没有持仓记录。','quant-empty'));
  for(const p of data.report.lifecycles){const card=make('details',undefined,'holding-position');card.append(make('summary',`${p.symbol||'未知币种'} · ${p.strategy||'策略未知'} v${p.strategyVersion??'?'} · ${p.status} · ${duration(p.holdingMs)}`));
   card.append(pairs([['环境',p.environment||'未知'],['逻辑持仓',p.positionUid],['开仓',time(p.openedAt)],['首次减仓',time(p.firstReductionAt)],['完全退出',time(p.closedAt)],['剩余数量',num(p.remainingQuantity)],['手续费 USDT',num(p.feeUsdt)],['资金费 USDT',num(p.fundingUsdt)],['资金费前净收益 USDT',num(p.realizedNetBeforeFundingUsdt)],['证据问题',p.issues.join('；')||'未检出账本一致性问题（不代表完整验证）']]));
   if(p.capital){card.append(pairs([['累计开仓名义金额 USDT',num(p.capital.openingNotionalUsdt)],['累计初始保证金估算 USDT',num(p.capital.openingMarginEstimateUsdt)]]));
    for(const c of p.capital.entries){const d=make('details');d.append(make('summary',`开仓资金证据 · ${c.orderId}`),pairs([['记录成交杠杆',num(c.recordedExecutionLeverage)],['委托杠杆',num(c.requestedLeverage)],['成交名义金额 USDT',num(c.notionalUsdt)],['初始保证金估算 USDT',num(c.initialMarginEstimateUsdt)],['委托保证金上限 USDT',num(c.approvedMarginCapUsdt)],['委托亏损预算 USDT',num(c.approvedLossBudgetUsdt)],['委托凭据',c.evidence.journalId||'未知'],['执行结果凭据',c.evidence.resultEventIds.join('；')||'未知'],['证据缺口',c.issues.join('；')||'成交数量、均价及资金计算已核对']]));card.append(d);}
   }
   card.append(make('p','初始保证金按成交名义金额与记录杠杆估算，不代表交易所保证金余额；累计开仓金额不代表当前敞口。预算按委托展示，不相加。缺失历史保持未知，不使用当前配置补填。策略选择保持时间与逐仓软等待是不同约束。','quant-muted'));
   for(const initial of p.entryProtectionObservations){card.append(make('h4',`开仓初始参数 · ${initial.orderId}`),resolution(initial.resolution));}
   for(const x of p.exits){const d=make('details');d.append(make('summary',`${time(x.at)} · ${labels[x.category]||x.category} · 减少 ${num(x.quantity)}`),pairs([['订单',x.orderId],['最后成交',time(x.lastFillAt)],['监控观察',time(x.evaluationObservedAt)],['最终决策',time(x.decisionAt)],['提交时间',time(x.submittedAt)]]),evidence(x.riskObservation));card.append(d);}
   const history=make('details');history.append(make('summary','持仓期间参数采样与变化'));
   for(const m of p.riskConfigurationHistory.monitors){const d=make('details');d.append(make('summary',`${labels[m.monitor]} · ${m.samples} 份采样 · ${m.hasSamplingGap?'存在缺口':'采样间隔未超限'}`));d.append(make('p',`最大间隔 ${duration(m.maxGapMs)}；尾部 ${duration(m.tailGapMs)}。不代表连续状态已验证。`));
    for(const sample of m.timeline){const sd=make('details');sd.append(make('summary',`${time(sample.observedAt)} · ${sample.kind} · ${sample.changedFields.join(', ')||'无已确认字段变化'}`),evidence(sample.observation));d.append(sd);}history.append(d);}
   if(p.riskConfigurationHistory.issues.length)history.append(make('p',p.riskConfigurationHistory.issues.join('；')));card.append(history);list.append(card);
  }
  status.textContent=`共 ${data.total} 个持仓；统计按当前筛选范围计算。缺失表或字段 ${data.report.missingTables.length} 项。`;
  pageText.textContent=`第 ${page} 页`;prev.disabled=page<=1;next.disabled=page*data.pageSize>=data.total;
 }
 function filters(){const q=new URLSearchParams();for(const[k,v]of Object.entries(inputs)){const value=v.value.trim();if(value)q.set(k,k==='from'||k==='to'?String(new Date(value).getTime()):value);}return q.toString();}
 async function load(exporting=false){if(busy)return;const token=sessionStorage.getItem('auth_token');if(!token){status.textContent='请先登录。';return;}
  const current=filters();if(current!==loadedFilters){page=1;loadedFilters=current;}const pagerBefore=[prev.disabled,next.disabled];let success=false;busy=true;for(const i of Object.values(inputs))i.disabled=true;query.disabled=download.disabled=prev.disabled=next.disabled=true;status.textContent='正在读取账本快照…';
  try{const response=await fetch(`/api/quant/holdings?${current}&page=${page}${exporting?'&export=true':''}`,{headers:{Authorization:`Bearer ${token}`}});const data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'查询失败');
   if(exporting){const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=make('a');a.href=url;a.download='holding-diagnostics.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status.textContent=`已导出 ${data.total} 个持仓的新快照。`;}
   else render(data);success=true;
  }catch(e){summary.replaceChildren();list.replaceChildren();status.textContent=e.message||'查询失败';pageText.textContent='';}
  finally{busy=false;for(const i of Object.values(inputs))i.disabled=false;query.disabled=download.disabled=false;if(exporting&&success){prev.disabled=pagerBefore[0];next.disabled=pagerBefore[1];}}
 }
 form.addEventListener('submit',e=>{e.preventDefault();page=1;load();});download.addEventListener('click',()=>load(true));
 prev.addEventListener('click',()=>{page--;load();});next.addEventListener('click',()=>{page++;load();});
})();
