(() => {
  const root = document.getElementById('tab-diagnostics');
  if (!root) return;
  const el = id => document.getElementById(id);
  const make = (tag, text, className) => { const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n; };
  const states = {close_only:'仅允许减仓',blocked:'已发现开仓阻塞',unknown:'状态未知',degraded:'存在降级项 · 请检查',waiting_signal:'观察正常 · 等待信号与单笔校验'};
  const checkLabels = {ok:'观察正常',blocked:'阻塞',unknown:'未知',warning:'注意'};
  const outcomes = {stale:'快照已过期，请重新预演',blocked:'当前条件存在阻塞',unknown:'运行状态尚不可核验',degraded:'运行存在降级项，请检查',waiting_signal:'等待策略信号',requires_execution_checks:'候选仍需完整执行核验'};
  let loading, previewBusy = false, generation = 0, expiry = 0, expiryTimer, lastPreview;
  const token = () => sessionStorage.getItem('auth_token') || '';
  async function request(path, options = {}) {
    if (!token()) throw new Error('请先登录');
    const res = await fetch(`/api/ops/${path}`, {...options,cache:'no-store',
      headers:{'Content-Type':'application/json',Authorization:`Bearer ${token()}`},signal:AbortSignal.timeout(options.method ? 180000 : 15000)});
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || '读取失败，状态未知');
    return data;
  }
  function unknown(message) {
    clearTimeout(expiryTimer);
    expiry = 0;
    el('diagnostics-state').textContent = '状态未知';
    el('diagnostics-state').dataset.state = 'unknown';
    el('diagnostics-message').textContent = message;
    el('diagnostics-time').textContent = '';
    el('diagnostics-checks').replaceChildren();
  }
  function render(d) {
    const expires = Date.parse(d?.expiresAt), observed = Date.parse(d?.observedAt);
    if (!Number.isFinite(expires) || !Number.isFinite(observed) || expires <= Date.now() || observed > Date.now() + 2000 ||
      expires <= observed || expires - observed > 30000 || d.executionAuthorized !== false || !states[d.state] ||
      !Array.isArray(d.checks) || !d.checks.length || d.checks.some(c=>!c || !checkLabels[c.status]) ||
      d.state === 'waiting_signal' && d.checks.some(c=>c.status !== 'ok')) {
      unknown('诊断结果已过期或不可核验，请刷新'); return;
    }
    clearTimeout(expiryTimer); expiry = expires;
    expiryTimer = setTimeout(()=>unknown('上一份诊断已过期，正在等待刷新'),Math.max(1,expiry-Date.now()));
    el('diagnostics-state').textContent = states[d.state] || states.unknown;
    el('diagnostics-state').dataset.state = d.state;
    el('diagnostics-message').textContent = d.note;
    el('diagnostics-time').textContent = `观察时间 ${new Date(d.observedAt).toLocaleString()} · 有效至 ${new Date(expiry).toLocaleTimeString()}`;
    function resolveRecoveryShortcut(check) {
      if (!check || check.status === 'ok' || !window.QuantUI?.AppNav) return null;
      const text = `${check.label || ''} ${check.message || ''} ${check.recovery || ''}`;
      if (/熔断|安全模式|只允许平仓|暂停开新仓|回撤/.test(text)) {
        return { label: '前往风控恢复', nav: { tab: 'tab-dashboard', focus: 'ops-mode-pause' } };
      }
      if (/总开关|交易循环|自动交易/.test(text)) {
        return { label: '前往总开关配置', nav: { tab: 'tab-config', subTab: 'tab-ai-loop' } };
      }
      if (/量化|策略/.test(text)) {
        return { label: '前往量化配置', nav: { tab: 'tab-quant', subTab: 'config' } };
      }
      if (/行情|扫描|交易所|连接|密钥|API/.test(text)) {
        return { label: '前往连接配置', nav: { tab: 'tab-config', subTab: 'tab-scanner' } };
      }
      return { label: '前往配置中心', nav: { tab: 'tab-config' } };
    }
    el('diagnostics-checks').replaceChildren(...d.checks.map(check => {
      const row = make('tr','');
      const status = make('td','');
      status.append(make('span',checkLabels[check.status] || '未知',`diagnostic-badge diagnostic-${check.status}`));
      const recoveryCell = make('td',check.recovery || '');
      const shortcut = resolveRecoveryShortcut(check);
      if (shortcut) {
        const jumpBtn = make('button', shortcut.label, 'cyber-btn btn-muted diagnostic-jump-btn');
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => window.QuantUI.AppNav.go(shortcut.nav));
        recoveryCell.append(document.createTextNode(' '), jumpBtn);
      }
      row.append(make('th',check.label),status,make('td',check.message),recoveryCell);
      row.firstElementChild.scope = 'row';
      return row;
    }));
  }
  function clear() {
    generation++; lastPreview = undefined; expiry = 0;
    unknown('登录后查看运行诊断');
    el('preview-output').replaceChildren(); el('preview-history').replaceChildren();
    el('preview-message').textContent = ''; el('preview-download').disabled = true;
    el('preview-model').checked = false;
  }
  async function refresh() {
    if (loading) return loading;
    const epoch = generation, session = token();
    if (!session) { clear(); return; }
    loading = request('diagnostics').then(data => {
      if (epoch === generation && session === token()) render(data.diagnostics);
    }).catch(error => { if (epoch === generation) unknown(error.message); }).finally(()=>{loading=undefined;});
    return loading;
  }
  async function history() {
    const epoch = generation, session = token();
    try {
      const data = await request('decision-previews');
      if (epoch !== generation || session !== token()) return;
      el('preview-history').replaceChildren(...data.records.map(row=>{
        const item = make('li',''), top = make('div','','preview-history-top');
        const labels = {completed:'预演完成',stale:'快照已变化',model_failed:'模型预演失败',started:'已开始预演'};
        top.append(make('strong',row.symbol || '未知币种'),make('span',labels[row.status] || row.status,'preview-history-status'));
        item.append(top,make('p',`${row.model || '规则预演'} · ${new Date(row.updatedAt).toLocaleString()}`,'preview-history-meta'),make('span',`记录 ${row.id}`,'preview-history-id'));
        return item;
      }));
      if (!data.records.length) el('preview-history').append(make('li','暂无预演记录','preview-history-empty'));
    } catch(error) { if (epoch === generation) el('preview-history').replaceChildren(make('li',error.message)); }
  }
  function detail(title, value) {
    const node = make('details',''); node.append(make('summary',title),make('pre',typeof value === 'string' ? value : JSON.stringify(value,null,2))); return node;
  }
  async function run(event) {
    event.preventDefault();
    if (previewBusy) return;
    const symbol = el('preview-symbol').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,24}$/.test(symbol)) { el('preview-message').textContent='请输入币种，例如 BTC'; return; }
    const epoch = generation, session = token();
    previewBusy = true; el('preview-run').disabled = true; lastPreview = undefined; el('preview-download').disabled=true;
    el('preview-output').replaceChildren(); el('preview-message').textContent='正在读取行情并预演，请稍候…';
    try {
      const data = await request('decision-preview',{method:'POST',body:JSON.stringify({symbol,runModel:el('preview-model').checked})});
      if (epoch !== generation || session !== token()) return;
      const p = data.preview; lastPreview=p; el('preview-download').disabled=false;
      el('preview-message').textContent=`${p.status === 'completed' ? '预演完成' : p.status === 'stale' ? '配置或数据已变化，请重试' : '模型未通过预演'} · ${p.durationMs} ms · 记录 ${p.id}`;
      const result = el('preview-output');
      result.append(make('p',outcomes[p.outcome] || outcomes.unknown,p.outcome === 'blocked' || p.outcome === 'stale' ? 'diagnostic-blocked' : 'diagnostic-unknown'));
      result.append(make('p',p.note),make('p',`模式 ${p.snapshot.config.mode} / ${p.snapshot.config.execution} · 行情 ${p.snapshot.source} · ${p.selection}`));
      if (p.modelError) result.append(make('p',p.modelError,'diagnostic-blocked'));
      result.append(make('p',p.choice ? `模型建议：${p.choice.strategies.join('、') || '暂停'} / ${p.choice.direction} / 适配置信度 ${p.choice.confidence}` : '未获得模型建议；以下为确定性规则检查。'));
      result.append(make('p',`候选 ${p.candidates.length} 个；通过的候选仅为单笔预估，尚未获得账户组合批准。`));
      for (const c of p.candidates) result.append(detail(`${c.signal.strategy} · ${c.signal.side} · ${c.status === 'blocked' ? '已拦截' : '待完整执行核验'}`,c));
      result.append(detail('策略触发诊断',p.evaluation),detail('尚未核验的执行条件',p.unchecked),detail('调用用量（费用未知）',p.usage),
        detail('实际提示词',p.prompt),detail('冻结输入与配置',p.snapshot),detail('模型原始响应',p.responseText || '未调用或未返回正文'));
      await history();
    } catch(error) { if (epoch === generation) el('preview-message').textContent=error.message; }
    finally { previewBusy=false; el('preview-run').disabled=false; }
  }
  el('diagnostics-refresh').addEventListener('click',refresh);
  el('preview-form').addEventListener('submit',run);
  el('preview-history-refresh').addEventListener('click',history);
  el('preview-download').addEventListener('click',()=>{
    if (!lastPreview || !token()) return;
    const url=URL.createObjectURL(new Blob([JSON.stringify(lastPreview,null,2)],{type:'application/json'}));
    const a=make('a','');a.href=url;a.download=`decision-preview-${lastPreview.id}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  });
  setInterval(()=>{
    if (expiry && Date.now() >= expiry) unknown('上一份诊断已过期，正在等待刷新');
    if (root.classList.contains('active') && !document.hidden && token()) void refresh();
  },15000);
  document.addEventListener('visibilitychange',()=>{
    if (expiry && Date.now() >= expiry) unknown('上一份诊断已过期，正在等待刷新');
    if (!document.hidden && root.classList.contains('active') && token()) void refresh();
  });
  window.operationalReview={refresh,clear,history};
})();
