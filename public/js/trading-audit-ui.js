window.TradingAuditUI=(()=>{
  const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);if(cls)n.className=cls;return n;};
  const metrics=items=>{const dl=node('dl',undefined,'audit-metrics');for(const [label,value] of items){const d=node('div');d.append(node('dt',label),node('dd',value));dl.append(d);}return dl;};
  const summary=(title,state,meta)=>{const n=node('summary');n.append(node('span',title),node('span',state,'audit-badge'));if(meta)n.append(node('span',meta,'audit-meta'));return n;};
  function getAuthToken(){
    try { return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || ''; }
    catch { return ''; }
  }
  function openConfigPanel(configTabId, panelId){
    document.querySelector('.main-tab-btn[data-tab="tab-config"]')?.click();
    document.querySelector(`#config-categories .tab-btn[data-tab="${configTabId}"]`)?.click();
    const panel=document.getElementById(panelId);
    if(panel){
      if('open' in panel) panel.open=true;
      panel.scrollIntoView({block:'start'});
      panel.querySelector('summary')?.focus();
    }
  }
  function openWorkspaceTarget(target){
    if(typeof target === 'string'){
      // 兼容旧调用，按 panelId 映射到新业务归属位置
      if(target === 'entry-sizing-panel'){
        document.querySelector('.main-tab-btn[data-tab="tab-quant"]')?.click();
        document.getElementById('quant-view-events-tab')?.click();
        const sec=document.getElementById('quant-entry-sizing-audit');
        sec?.scrollIntoView({block:'start'});
        return;
      }
      if(target === 'decision-dispatch-panel'){
        document.querySelector('.main-tab-btn[data-tab="tab-ai-logs"]')?.click();
        window.AiDecisionWorkbench?.activateView?.('dispatch');
        const sec=document.getElementById('ai-dispatch-audit');
        sec?.scrollIntoView({block:'start'});
        return;
      }
      openConfigPanel('tab-monitoring', target);
      return;
    }
    if(target?.mainTab) document.querySelector(`.main-tab-btn[data-tab="${target.mainTab}"]`)?.click();
    if(target?.mainTab === 'tab-ai-logs' && target?.sectionId && window.AiDecisionWorkbench?.activateView){
      const sectionMap = {
        'ai-decision-history': 'stream',
        'portfolio-audit': 'review',
        'ai-efficiency-report': 'efficiency',
        'ai-dispatch-audit': 'dispatch',
      };
      if(sectionMap[target.sectionId]) window.AiDecisionWorkbench.activateView(sectionMap[target.sectionId]);
    }
    if(target?.subButtonId) document.getElementById(target.subButtonId)?.click();
    if(target?.configTab) document.querySelector(`#config-categories .tab-btn[data-tab="${target.configTab}"]`)?.click();
    if(target?.sectionId){
      const sec=document.getElementById(target.sectionId);
      if(sec){
        if('open' in sec) sec.open=true;
        sec.scrollIntoView({block:'start'});
      }
    }
  }
  function shortcut(target,label){
    for(const selector of ['#tab-scan .scanner-diagnostics','#quant-workspace .quant-risk-context']){
      const parent=document.querySelector(selector);if(!parent)continue;
      let links=parent.querySelector('.audit-workspace-links');
      if(!links){links=node('nav',undefined,'audit-workspace-links');links.setAttribute('aria-label','风险配置与记录');const header=parent.querySelector('.scanner-section-heading');if(header)header.after(links);else parent.append(links);}
      const b=node('button',label+' ↗');b.type='button';b.onclick=()=>openWorkspaceTarget(target);
      links.append(b);
    }
  }
  function groupToolRecords(records){
    const groups={analysis:[],trading:[],other:[]};
    const trading=new Set(['openPosition','closePosition','cancelOrder','emergencyStopLoss','openTokenizedStockContract','closeTokenizedStockContract','buyTokenizedEquityPaper','sellTokenizedEquityPaper']);
    const analysis=new Set(['getAccountBalance','getPositions','getOpenOrders','checkOrderStatus','calculateRisk','checkOpenEligibility','getMarketPrice','getTechnicalIndicators','getOHLCVBundle','getMicrostructure','getRegime','getDerivatives','getFundingRate','getOrderBook','getOpenInterest','getLongShortAccountRatio','getLongShortPositionRatio','getTakerVolume']);
    for(const record of records){
      const entries=record.status==='tool_step_completed'&&Array.isArray(record.actions)?record.actions: [record];
      for(const entry of entries){
        const key=entry.toolName?(trading.has(entry.toolName)?'trading':analysis.has(entry.toolName)?'analysis':'other')
          :['scanner_assessment','scanner_assessment_failed','advisory'].includes(entry.status)?'analysis'
          :['submitting','returned','blocked'].includes(entry.status)?'trading':'other';
        groups[key].push(entry);
      }
    }
    return groups;
  }
  return {node,metrics,summary,shortcut,openConfigPanel,openWorkspaceTarget,getAuthToken,groupToolRecords};
})();
