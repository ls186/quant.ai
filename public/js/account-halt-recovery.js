(() => {
 const el=id=>document.getElementById(`account-halt-recover-${id}`);
 const DEFAULT_PHRASE='保留已保护持仓解除熔断';
 const FLAT_NOTE='解除前将核验本地与交易所持仓、普通挂单及条件单均为空，且无待核对委托。解除不会修复故障，自动交易可能重新开仓。';
 const PROTECTED_NOTE='解除前将实时核验本地与交易所持仓一致、每笔在持仓位均有有效交易所原生硬止损、无普通挂单及多余条件单、无待核对委托且账户风控正常。解除不会修复故障，自动交易可能重新开仓。';
 let expectedHalt=null,protectedPhrase=DEFAULT_PHRASE,viewVersion=0;
 const result=(message,tone='info')=>{el('result').textContent=message;el('result').dataset.tone=tone;};
 const stages={cleanup_stop:'旧止损单清理',sync_position:'持仓止损维护',get_positions:'交易所持仓查询',
  client_initialization:'交易所连接初始化',journal_initialization:'保护记录表初始化',journal:'保护单记录核对',protection_audit:'保护核验记录',maintenance:'原生止损维护'};
 const formatTime=value=>{
  const date=new Date(value);
  return value && Number.isFinite(date.getTime()) ? `${new Intl.DateTimeFormat(document.documentElement.lang,{
   timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
  }).format(date)}（北京时间）` : '未记录';
 };
 const previousResult=sessionStorage.getItem("account_halt_recovery_result");
 if(previousResult){result(previousResult,'success');sessionStorage.removeItem("account_halt_recovery_result");}
 const syncProtectedMode=()=>{
  const keep=el('keep-positions');
  const active=Boolean(keep && !el('protected').hidden && !el('keep-wrap').hidden && !keep.disabled && keep.checked);
  if(el('phrase-wrap'))el('phrase-wrap').hidden=!active;
  if(!active && el('phrase'))el('phrase').value='';
  if(el('note'))el('note').textContent=active?PROTECTED_NOTE:FLAT_NOTE;
  if(el('confirm'))el('confirm').textContent=active?'核验保护并带仓解除':'核验并解除';
 };
 const close=()=>{
  viewVersion++;
  el('panel').hidden=true;
  el('ack').checked=false;
  if(el('keep-positions')){el('keep-positions').checked=false;el('keep-positions').disabled=false;}
  if(el('protected'))el('protected').hidden=true;
  if(el('protected-list')){el('protected-list').replaceChildren();el('protected-list').hidden=true;}
  if(el('keep-wrap'))el('keep-wrap').hidden=false;
  if(el('phrase-wrap'))el('phrase-wrap').hidden=true;
  if(el('phrase'))el('phrase').value='';
  expectedHalt=null;
  protectedPhrase=DEFAULT_PHRASE;
  syncProtectedMode();
 };
 el('cancel').onclick=()=>{close();result('');el('btn').focus();};
 if(el('keep-positions'))el('keep-positions').onchange=syncProtectedMode;
 const renderProtectedPreview=(halt,preview,phrase)=>{
  const box=el('protected'),list=el('protected-list'),keepWrap=el('keep-wrap'),keep=el('keep-positions');
  if(!box || !list)return;
  list.replaceChildren();list.hidden=true;
  if(keep){keep.checked=false;keep.disabled=false;}
  protectedPhrase=typeof phrase==='string' && phrase.trim()?phrase.trim():DEFAULT_PHRASE;
  if(el('phrase-target'))el('phrase-target').textContent=protectedPhrase;
  if(el('phrase')){el('phrase').placeholder=`输入确认短语：${protectedPhrase}`;el('phrase').value='';}
  const positions=Array.isArray(preview?.positions)?preview.positions:[];
  if(!positions.length){box.hidden=true;syncProtectedMode();return;}
  box.hidden=false;
  for(const pos of positions.slice(0,6)){
   const item=document.createElement('li');
   const sideLabel=pos.side==='short'?'空单':'多单';
   if(pos.nativeStop?.id){
    const stopPrice=Number.isFinite(Number(pos.nativeStop.price))?String(pos.nativeStop.price):'已挂单';
    item.textContent=`${pos.symbol} · ${sideLabel} · 数量 ${pos.quantity} · 原生止损 ${stopPrice} (#${pos.nativeStop.id})`;
   }else{
    item.textContent=`${pos.symbol} · ${sideLabel} · 数量 ${pos.quantity} · 未确认原生止损`;
   }
   list.appendChild(item);
  }
  if(positions.length>6){
   const item=document.createElement('li');
   item.textContent=`另有 ${positions.length-6} 笔在持仓位，解除时将全部核验。`;
   list.appendChild(item);
  }
  list.hidden=false;
  if(halt.closeRequired){
   el('protected-state').textContent=`检测到 ${positions.length} 笔本地在持仓位；当前为仅允许平仓熔断，必须清仓后再解除，不支持带仓解除。`;
   if(keepWrap)keepWrap.hidden=true;
   if(keep)keep.disabled=true;
  }else if(preview.allLocallyProtected){
   el('protected-state').textContent=`检测到 ${positions.length} 笔本地在持仓位均已记录原生止损；勾选下方选项后可按带仓复核路径解除（不平仓）。`;
   if(keepWrap)keepWrap.hidden=false;
  }else{
   el('protected-state').textContent=`检测到 ${positions.length} 笔本地在持仓位，但存在未确认原生止损的持仓；解除时服务端将逐笔核验，未受保护将拒绝解除。`;
   if(keepWrap)keepWrap.hidden=false;
  }
  syncProtectedMode();
 };
 const renderPending=data=>{
  const list=el('pending-list');list.replaceChildren();list.hidden=true;
  if(!data?.success || !Array.isArray(data.pendingOrders)){
   el('pending-state').textContent='待核对委托状态暂不可读，请稍后刷新；解除时仍须通过服务端完整核验。';return;
  }
  const pending=data.pendingOrders;
  el('pending-state').textContent=pending.length ? `仍有 ${pending.length} 项待处理，请先完成订单恢复与账目核对。` :
   '未发现待核对委托。持仓及挂单将在解除时重新核验。';
  const actions={open:'开仓委托',close:'平仓委托',protection:'原生保护单',exit:'全平任务'};
  for(const order of pending.slice(0,5)){
   const item=document.createElement('li');
   item.textContent=`${order.symbol || '未知合约'} · ${actions[order.action] || '委托'} · ${order.status==='uncertain'?'结果待核对':order.action==='exit'?'尚未完成':'待恢复核对'}`;
   list.appendChild(item);
  }
  if(pending.length>5){const item=document.createElement('li');item.textContent=`另有 ${pending.length-5} 项，请在量化运行状态查看。`;list.appendChild(item);}
  list.hidden=!pending.length;
 };
 el('btn').onclick=async()=>{
  close();result('正在读取账户熔断状态…');el('btn').disabled=true;
  try {
   const res=await fetch('/api/ops/safety-status');const data=await res.json();
   if(!res.ok || !data.success)throw new Error(data.message || '读取失败');
   if(!data.accountHalt){result('当前没有账户熔断，无需恢复。');return;}
   expectedHalt=data.accountHalt;
   const failure=data.nativeProtectionFailure;
   el('mode').textContent=expectedHalt.closeRequired?'仅允许平仓':'暂停新增仓位';
   const reason=String(expectedHalt.reason || '未记录');
   const summary=failure?.stage==='cleanup_stop'?'触发时未能核验旧止损单终态，系统保留追踪并暂停新增风险。':
    failure?'触发时原生止损核验失败，系统已暂停新增风险。':'账户已触发风控保护，请核对故障后再恢复。';
   QuantI18n.bind(el('state'), t => failure ? t(summary) : (QuantUI.accountHaltLabel(reason,t) || t(summary)));
   el('time').textContent=formatTime(expectedHalt.triggeredAt);
   el('stage').textContent=failure?`${stages[failure.stage] || '保护核验'}${failure.contract?` · ${failure.contract}`:''}`:'未记录，请查看技术详情';
   const detail=[`熔断原因：${reason}`,`触发时间：${expectedHalt.triggeredAt}`];
   if(failure){
    detail.push(`首次故障阶段：${failure.stage}`,`首次故障时间：${formatTime(failure.failedAt)}`);
    if(failure.message && !reason.includes(failure.message))detail.push(`首次故障：${failure.message}`);
   }
   el('raw').textContent=detail.join('\n');el('details').open=false;
   el('pending-state').textContent='正在读取待核对委托…';el('pending-list').replaceChildren();el('pending-list').hidden=true;
   renderProtectedPreview(expectedHalt,data.protectedRecoveryPreview,data.protectedRecoveryPhrase);
   el('panel').hidden=false;result('');el('title').focus();
   // Display-only evidence; the recovery endpoint still performs all mandatory checks.
   const captured=viewVersion;
   fetch('/api/quant/status?view=overview').then(async response=>response.ok?response.json():null).catch(()=>null).then(status=>{
    if(viewVersion===captured)renderPending(status);
   });
  }catch(error){result(error.message,'error');}
  finally{el('btn').disabled=false;}
 };
 el('confirm').onclick=async()=>{
  if(el('confirm').disabled)return;
  if(!expectedHalt || !el('ack').checked){result('请先确认故障已处理并完成账目核对。','error');return;}
  const keep=el('keep-positions');
  const allowProtectedPositions=Boolean(keep && !el('protected').hidden && !el('keep-wrap').hidden && !keep.disabled && keep.checked);
  const phraseValue=el('phrase')?el('phrase').value.trim():'';
  if(allowProtectedPositions && phraseValue!==protectedPhrase){
   result('请输入完整的确认短语后再执行带仓解除。','error');
   el('phrase')?.focus();
   return;
  }
  const token=sessionStorage.getItem('auth_token');if(!token){result('请先登录。','error');return;}
  el('confirm').disabled=true;el('btn').disabled=true;el('cancel').disabled=true;
  result(allowProtectedPositions?'正在核验交易所实盘持仓、原生硬止损、挂单及账户风控，请稍候…':'正在核验持仓、挂单及待核对委托，请稍候…');
  try {
   const payload=allowProtectedPositions
    ? {acknowledged:true,expectedHalt,allowProtectedPositions:true,protectedPositionsPhrase:phraseValue}
    : {acknowledged:true,expectedHalt};
   const res=await fetch('/api/ops/account-halt/recover',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify(payload)});
   const data=await res.json();if(!res.ok || !data.success){
    if(data.retryable===true){result(`核验暂未完成\n${data.message}`,'error');return;}
    throw new Error(data.message || '恢复失败');
   }
   close();result(data.message,'success');
   sessionStorage.setItem("account_halt_recovery_result",data.message);
   location.reload();
  }catch(error){result(`账户熔断未解除\n${error.message}`,'error');}
  finally{el('confirm').disabled=false;el('btn').disabled=false;el('cancel').disabled=false;}
 };
})();
