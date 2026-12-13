(() => {
 const buttons = [...document.querySelectorAll('[data-quant-view]')];
 if (!buttons.length) return;
 const pending=new Map();
 let configReady=false;
 function refresh() {
  const view=buttons.find(button=>button.getAttribute('aria-selected')==='true')?.dataset.quantView||'overview';
  if(pending.has(view))return pending.get(view);
  const work=view==='workbench'?()=>window.strategyWorkbench?.load?.():view==='research'?()=>Promise.all([window.quantResearch?.refresh?.(),window.quantRuleShadow?.refresh?.()]):
   view==='config'?()=>window.loadQuantScannerConfig?.():view==='events'?()=>window.multiQuantWorkspace?.loadEvents?.():
   view==='overview'&&document.getElementById('multi-quant-legacy-status-panel')?.open?()=>window.loadQuantScannerStatus?.():null;
  if(!work)return Promise.resolve();
  const legacyFields=document.getElementById('multi-quant-legacy-fields'),legacySave=document.getElementById('multi-quant-legacy-save');
  if(view==='config'){
   configReady=false;
   if(legacyFields)legacyFields.disabled=true;
   if(legacySave)legacySave.disabled=true;
  }
  const task=Promise.resolve().then(work).then(()=>{if(view==='config')configReady=true;}).catch(error=>{
   const target=document.getElementById(view==='config'?'multi-quant-legacy-message':view==='research'?'quant-research-message':view==='overview'?'scalp-quant-summary':'multi-quant-event-count');
   if(target)target.textContent=`加载失败：${error.message}，请重试。`;
  }).finally(()=>{
   pending.delete(view);
   if(view==='config'){
    if(legacyFields)legacyFields.disabled=!configReady||document.getElementById('multi-quant-mode')?.value!=='legacy';
    if(legacySave)legacySave.disabled=!configReady||window.multiQuantWorkspace?.legacySaveBusy===true;
   }
  });
  pending.set(view,task);return task;
 }
 window.quantWorkspaceViews={refresh,get configLoading(){return pending.has('config');},get configReady(){return configReady;}};
 document.getElementById('multi-quant-legacy-status-panel')?.addEventListener('toggle',()=>{
  if(document.getElementById('multi-quant-legacy-status-panel').open)void refresh();
 });
 function select(button, focus=false, { persist = true } = {}) {
  for (const item of buttons) {
   const active=item===button;
   item.setAttribute('aria-selected', String(active));
   item.tabIndex=active?0:-1;
   const pane=document.getElementById(`quant-view-${item.dataset.quantView}`);
   if(pane)pane.hidden=!active;
  }
  if(persist){
   try{localStorage.setItem('activeQuantView',button.dataset.quantView||'overview');}catch{}
   if(document.getElementById('tab-quant')?.classList.contains('active')){
    window.QuantUI?.AppNav?.writeHash?.({tab:'tab-quant',subTab:button.dataset.quantView||'overview'});
   }
  }
  if(focus)button.focus();
  void refresh();
 }
 const visibleButtons = () => buttons.filter(b => !b.hidden);
 buttons.forEach((button)=>{
  button.addEventListener('click',()=>select(button));
  button.addEventListener('keydown',event=>{
   const list=visibleButtons();
   const index=list.indexOf(button);
   if(index<0)return;
   const next={ArrowRight:(index+1)%list.length,ArrowLeft:(index+list.length-1)%list.length,Home:0,End:list.length-1}[event.key];
   if(next===undefined)return;
   event.preventDefault();select(list[next],true);
  });
 });
 try{
  const saved=localStorage.getItem('activeQuantView');
  const savedBtn=saved&&buttons.find(b=>b.dataset.quantView===saved&&!b.hidden);
  if(savedBtn&&savedBtn.getAttribute('aria-selected')!=='true'){
   for(const item of buttons){
    const active=item===savedBtn;
    item.setAttribute('aria-selected',String(active));
    item.tabIndex=active?0:-1;
    const viewEl=document.getElementById(`quant-view-${item.dataset.quantView}`);
    if(viewEl)viewEl.hidden=!active;
   }
  }
 }catch{}
 document.getElementById('quant-research-data-link')?.addEventListener('click',()=>{
  const sym=document.getElementById('quant-research-symbol')?.value?.trim()?.toUpperCase()||'';
  if(window.QuantUI?.AppNav){
   window.QuantUI.AppNav.go({tab:'tab-intelligent-backtest',symbol:sym});
  }else{
   document.querySelector('[data-tab="tab-intelligent-backtest"]')?.click();
  }
 });
})();
