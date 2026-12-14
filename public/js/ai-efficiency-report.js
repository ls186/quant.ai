(() => {
  'use strict';
  const root=document.getElementById('ai-efficiency-report');if(!root)return;
  const result=root.querySelector('[data-ai-result]'),status=root.querySelector('[data-ai-status]'),chain=root.querySelector('[data-ai-chain]');
  const setStatus=(text,state)=>{status.textContent=text;status.dataset.state=state;status.hidden=!text;};
  let report=null,sequence=0,controller,pages={usage:0,cadence:0};const size=50;
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const n=(v,d=0)=>typeof v==='number'&&Number.isFinite(v)?v.toFixed(d):'未知';
  const rate=v=>typeof v==='number'&&Number.isFinite(v)?`${(v*100).toFixed(1)}%`:'未知';
  const date=v=>typeof v==='number'&&Number.isFinite(v)?new Date(v).toLocaleString(document.documentElement.lang,{hour12:false}):'未知';
  const names={quant_selector:'量化选择器',portfolio:'组合决策',main_trading_agent:'主交易 Agent',all_steps:'全步骤',completed_steps_only:'中断前已完成步骤',reported:'供应商报告',unknown:'未知',legacy_scope_unknown:'历史口径未知'};
  const label=v=>esc(names[v]||v);
  const tokens=(value,calls)=>`${n(value?.tokens)}<small>有记录 ${n(value?.reportedCalls)} / ${n(calls)} 次${value?.overflow?'；合计溢出，未显示数值':''}</small>`;
  const identity=g=>`${esc(g.model)}<small>${label(g.environment)} · ${label(g.execution)}<br>${esc(g.provider)}<br><span title="${esc(g.endpointHash)}">端点 ${g.endpointHash==='unknown'?'未知':esc(String(g.endpointHash).slice(0,12))}</span> · 协议 ${n(g.protocol)}</small>`;
  function table(kind,rows,headers,row){
    const total=Math.max(1,Math.ceil(rows.length/size));pages[kind]=Math.min(pages[kind],total-1);
    return `<div class="ai-efficiency-scroll" data-ai-table="${kind}" tabindex="0" role="region" aria-label="${kind==='usage'?'用量分组':'调用间隔'}，可横向滚动"><table class="cyber-table"><thead><tr>${headers.map(x=>`<th scope="col">${x}</th>`).join('')}</tr></thead><tbody>${rows.slice(pages[kind]*size,(pages[kind]+1)*size).map(row).join('')}</tbody></table></div>
      <div class="ai-efficiency-controls"><button type="button" class="cyber-btn" data-ai-page="${kind}" data-step="-1" ${pages[kind]===0?'disabled':''}>上一页</button><span>${kind==='usage'?'用量':'间隔'}分组 ${rows.length} 个 · 第 ${pages[kind]+1} / ${total} 页</span><button type="button" class="cyber-btn" data-ai-page="${kind}" data-step="1" ${pages[kind]+1===total?'disabled':''}>下一页</button></div>`;
  }
  function render(){
    if(!report)return;
    const groups=report.groups.filter(g=>chain.value==='all'||g.chain===chain.value),c=report.counts;
    const missing=Object.entries({quantAttempts:'量化尝试',quantUsage:'量化用量',mainDecisions:'主 Agent 决策'}).filter(([key])=>report.coverage[key]!==true).map(([,name])=>name);
    result.innerHTML=`<p class="ai-efficiency-window">窗口：${esc(date(report.window.from))} — ${esc(date(report.window.to))}（不含结束时刻）<br>读取截止：${esc(date(report.window.asOf))}</p>
      <p>${missing.length?`来源缺失：${missing.join('、')}。空值不能解释为没有调用。`:'所需来源已读取；完整窗口不代表所有实际请求都有审计。'}</p>
      <dl class="ai-efficiency-metrics" aria-label="全链路窗口概览">
        <div><dt>量化尝试 · 全窗口</dt><dd>${n(c.quantAttempts)}</dd></div>
        <div><dt>主 Agent 调用 · 全窗口</dt><dd>${n(c.mainRecordedCalls)}</dd></div>
        <div><dt>组合调用 · 全窗口</dt><dd>${n(c.portfolioCalls)}</dd></div>
        <div><dt>主 Agent 决策记录</dt><dd>${n(c.mainDecisionRows)}</dd></div>
      </dl>
      <details class="ai-efficiency-notes"><summary>统计口径与数据完整性</summary>
      <p>无法解析的决策 ${n(c.malformedDecisionRows)} 条 · 无调用审计 ${n(c.decisionRowsWithoutCall)} 条 · 多调用决策 ${n(c.multipleCallsPerDecision)} 条</p>
      <p>上方概览显示全窗口计数，链路筛选仅影响下方用量分组和间隔表。Token 按链路和用量口径分组，括号下方为覆盖调用数；缓存与推理 token 不再加到总量。账单金额：未知。</p>
      ${groups.some(g=>g.chain==='main_trading_agent')?'<p>主交易环境来自调用前的配置快照，不代表实际订单成交环境；旧记录未保存的归属仍为未知。</p>':''}
      ${groups.some(g=>g.scope==='completed_steps_only')?'<p>“中断前已完成步骤”仅覆盖已经返回的步骤；失败或未返回请求的额外用量未知，不代表整轮总量。</p>':''}
      </details><h4>调用用量与结论完整性</h4>
      ${groups.length?table('usage',groups,['链路 / 口径','模型 / 身份','调用次数','输入 token','输出 token','总 token','缓存输入','推理 token','结论完整 / 不完整 / 未知','延迟 p50 / p95 / p99（毫秒）','选择采纳率'],g=>`<tr><td>${label(g.chain)}<small>${label(g.scope)}</small></td><td>${identity(g)}</td><td>${n(g.calls)}</td>${['inputTokens','outputTokens','totalTokens','cachedInputTokens','reasoningTokens'].map(k=>`<td>${tokens(g.tokens[k],g.calls)}</td>`).join('')}<td>${n(g.completion.complete)} / ${n(g.completion.incomplete)} / ${n(g.completion.unknown)}</td><td>${n(g.durationMs.p50)} / ${n(g.durationMs.p95)} / ${n(g.durationMs.p99)}<small>有效 ${n(g.durationMs.samples)} · 缺失 ${n(g.durationMs.missing)}</small></td><td>${rate(g.activeSelectionRate)}</td></tr>`):'<p>所选链路没有已记录的调用分组。</p>'}
      <p>正常返回不等于结论完整；选择采纳不等于成交或盈利。旧步骤用量不代表完整工具循环成本。</p>
      <h4>量化同币调用间隔</h4>
      <p>仅比较窗口内相邻尝试。身份不明 ${n(report.cadence.unknownIdentityAttempts)} 次；主 Agent 暂无可靠同币口径。</p>
      ${['portfolio','main_trading_agent'].includes(chain.value)?'<p>当前链路不提供同币间隔。</p>':report.cadence.groups.length?table('cadence',report.cadence.groups,['币种 / 模型身份','尝试数','间隔配对 / 异常时间','最短 / p50 / p95（秒）','输入哈希同 / 异 / 未知','同输入下提示词同 / 异 / 未知'],g=>`<tr><td>${esc(g.symbol)}<br>${identity(g)}</td><td>${n(g.attempts)}</td><td>${n(g.intervalMs.pairs)} / ${n(g.invalidTimeAttempts)}</td><td>${[g.intervalMs.min,g.intervalMs.p50,g.intervalMs.p95].map(v=>n(typeof v==='number'?v/1000:null,2)).join(' / ')}</td><td>${n(g.storedHashPairs.sameInput)} / ${n(g.storedHashPairs.differentInput)} / ${n(g.storedHashPairs.unknownInput)}</td><td>${n(g.storedHashPairs.sameInputAndPrompt)} / ${n(g.storedHashPairs.sameInputDifferentPrompt)} / ${n(g.storedHashPairs.sameInputUnknownPrompt)}</td></tr>`):'<p>没有可按身份分组的量化调用。</p>'}
      <p>相同哈希不证明调用浪费或响应可以复用；不同哈希不证明行情发生重要变化。没有自动缓存或阈值调整。</p>`;
    result.hidden=false;
  }
  chain.addEventListener('change',()=>{pages={usage:0,cadence:0};render();});
  document.addEventListener('quant:locale',()=>{if(report)render();});
  result.addEventListener('click',event=>{const button=event.target.closest('[data-ai-page]');if(!button||button.disabled)return;pages[button.dataset.aiPage]+=Number(button.dataset.step);render();});
  root.querySelector('[data-ai-load]').addEventListener('click',async()=>{
    const current=++sequence;controller?.abort();controller=new AbortController();const active=controller;
    report=null;result.innerHTML='';result.hidden=true;pages={usage:0,cadence:0};
    const token=sessionStorage.getItem('auth_token');if(!token){setStatus('请登录后加载效率报告。','error');root.removeAttribute('aria-busy');return;}
    setStatus('正在读取效率报告…','loading');root.setAttribute('aria-busy','true');
    const hours=Number(root.querySelector('[data-ai-window]').value);
    const params=new URLSearchParams({hours:String(hours)});
    const timeout=setTimeout(()=>active.abort(),30000);
    try{
      const response=await fetch(`/api/ai/efficiency?${params}`,{headers:{Authorization:`Bearer ${token}`},signal:active.signal});
      if(current!==sequence)return;
      if(sessionStorage.getItem('auth_token')!==token)throw new Error('登录状态已变化，请重新加载。');
      if(!response.ok)throw new Error(response.status===401||response.status===403?'登录已失效，请重新登录。':response.status===400?'时间窗口无效，请重新选择后加载。':response.status===413?'窗口超过容量上限，请缩短时间窗口。':response.status===503?'报告正在计算，请稍后手动重试。':'效率报告读取失败，请重试。');
      const data=await response.json();if(current!==sequence)return;
      if(sessionStorage.getItem('auth_token')!==token)throw new Error('登录状态已变化，请重新加载。');
      const r=data.report;
      if(!data.success||!r?.window||!r.coverage||!r.counts||!Array.isArray(r.groups)||!Array.isArray(r.cadence?.groups)
        ||r.groups.some(g=>!g?.tokens||!g.durationMs||!g.completion)||r.cadence.groups.some(g=>!g?.intervalMs||!g.storedHashPairs))throw new Error('效率报告数据不完整，请重试。');
      report=r;render();setStatus('','idle');
      window.monitor?.showToast?.('AI 效率', '效率报告已加载。', 'success');
    }catch(error){if(current===sequence){report=null;result.innerHTML='';result.hidden=true;setStatus(error.name==='AbortError'?'请求超时或已取消，请手动重试。':error.message,'error');}}
    finally{clearTimeout(timeout);if(current===sequence)root.removeAttribute('aria-busy');}
  });
})();
