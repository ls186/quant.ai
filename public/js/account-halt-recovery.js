(() => {
 const el=id=>document.getElementById(`account-halt-recover-${id}`);
 let expectedHalt=null,viewVersion=0;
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
 const close=()=>{viewVersion++;el('panel').hidden=true;el('ack').checked=false;expectedHalt=null;};
 el('cancel').onclick=()=>{close();result('');el('btn').focus();};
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
   el('state').textContent=failure?.stage==='cleanup_stop'?'触发时未能核验旧止损单终态，系统保留追踪并暂停新增风险。':
    failure?'触发时原生止损核验失败，系统已暂停新增风险。':'账户已触发风控保护，请核对故障后再恢复。';
   el('time').textContent=formatTime(expectedHalt.triggeredAt);
   el('stage').textContent=failure?`${stages[failure.stage] || '保护核验'}${failure.contract?` · ${failure.contract}`:''}`:'未记录，请查看技术详情';
   const reason=String(expectedHalt.reason || '未记录');
   const detail=[`熔断原因：${reason}`,`触发时间：${expectedHalt.triggeredAt}`];
   if(failure){
    detail.push(`首次故障阶段：${failure.stage}`,`首次故障时间：${formatTime(failure.failedAt)}`);
    if(failure.message && !reason.includes(failure.message))detail.push(`首次故障：${failure.message}`);
   }
   el('raw').textContent=detail.join('\n');el('details').open=false;
   el('pending-state').textContent='正在读取待核对委托…';el('pending-list').replaceChildren();el('pending-list').hidden=true;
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
  const token=sessionStorage.getItem('auth_token');if(!token){result('请先登录。','error');return;}
  el('confirm').disabled=true;el('btn').disabled=true;el('cancel').disabled=true;result('正在核验持仓、挂单及待核对委托，请稍候…');
  try {
   const res=await fetch('/api/ops/account-halt/recover',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({acknowledged:true,expectedHalt})});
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
