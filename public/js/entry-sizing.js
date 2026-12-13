(() => {
  const el = key => document.getElementById(`entry-sizing-${key}`);
  if (!el('panel') && !el('records')) return;
  const money = value => Number.isFinite(value) ? value.toFixed(2) : '未知';
  const price = value => Number.isFinite(value) ? value.toLocaleString(document.documentElement.lang,{maximumSignificantDigits:10,useGrouping:false}) : '未知';
  const PAGE_SIZE = 20;
  let loaded = false, busy = false, visibleLimit = PAGE_SIZE;
  let allRecords = [];
  const keys = ['riskPercent', 'scannerMarginCapPercent', 'costBps'];

  function getToken() {
    return window.TradingAuditUI?.getAuthToken?.() || sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
  }

  async function request(options) {
    const token = getToken();
    if (!token) throw new Error('请先登录，再读取或保存风险定仓配置。');
    const response = await fetch('/api/entry-sizing', { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || '风险定仓请求失败');
    return data;
  }

  const routeLabel = route => route === 'midterm_4h' ? '4H 中长线' : route === 'quant' ? '15m 量化' : '扫描';
  const statusLabel = st => ({ planned: '计划挂单', submitting: '提交中', filled: '已成交', blocked: '已拦截', uncertain: '待核对' }[st] || st);

  function renderRecords() {
    const container = el('records');
    if (!container) return;
    const { node, metrics, summary } = TradingAuditUI;
    container.replaceChildren();

    const routeFilter = el('filter-route')?.value || 'all';
    const statusFilter = el('filter-status')?.value || 'all';
    const symbolQuery = (el('filter-symbol')?.value || '').trim().toUpperCase();

    const filtered = allRecords.filter(r => {
      if (r?.sizing?.version !== 1) return false;
      if (routeFilter !== 'all' && r.route !== routeFilter) return false;
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (symbolQuery && !String(r.symbol || '').toUpperCase().includes(symbolQuery)) return false;
      return true;
    });

    const countEl = el('audit-count');
    if (countEl) countEl.textContent = `共 ${filtered.length} 条`;

    const moreRow = el('load-more-row');
    const moreBtn = el('load-more');
    const moreMeta = el('load-more-meta');

    if (!filtered.length) {
      container.append(node('p', allRecords.length ? '当前筛选条件下暂无定仓记录。' : '尚无风险定仓记录。新开仓或 4H 挂单后将在此显示最终仓位与缩仓原因。', 'audit-empty'));
      if (moreRow) moreRow.hidden = true;
      return;
    }

    const slice = filtered.slice(0, visibleLimit);
    for (const record of slice) {
      const s = record.sizing, filled = record.status === 'filled', box = node('details', undefined, 'audit-record');
      box.append(summary(
        `${record.symbol} · ${routeLabel(record.route)} · ${filled ? '成交' : '计划'}保证金 ${money(s.margin)} U`,
        statusLabel(record.status),
        record.updatedAt ? new Date(record.updatedAt).toLocaleString(document.documentElement.lang) : '时间未知',
      ));
      box.append(metrics([
        [filled ? '实际成交保证金' : '最终计划保证金', `${money(s.margin)} U`],
        ['预算理论保证金', `${money(s.targetMargin)} U`],
        ['名义仓位', `${money(s.notional)} U`],
        ['含成本预计止损损失', `${money(s.estimatedLoss)} U`],
      ]));
      box.append(node('p', `净值 ${money(s.equity)} U × ${s.riskPercent}% = 风险预算 ${money(s.budgetUsdt)} U；其他风险上限约束后 ${money(s.approvedRiskUsdt)} U。`));
      box.append(node('p', `杠杆 ${s.leverage} 倍 · 参考／成交价 ${price(s.entryPrice)} · 冻结止损价 ${price(s.stopPrice)} · 成本预留 ${s.costBps} bps`, 'audit-meta'));
      if (Number.isFinite(record.advisoryMargin)) box.append(node('p', `原始建议金额 ${money(record.advisoryMargin)} U`, 'audit-meta'));
      box.append(node('h4', '仓位调整过程', 'audit-sub-heading'));
      const list = node('ol', undefined, 'audit-steps');
      for (const step of s.steps || []) {
        const li = node('li', step.reason);
        li.append(node('span', `保证金 ${money(step.beforeMargin)} → ${money(step.afterMargin)} U · 杠杆 ${step.beforeLeverage} → ${step.afterLeverage} 倍`));
        list.append(li);
      }
      box.append(list.childElementCount ? list : node('p', '未触发额外缩仓。', 'audit-meta'));
      if (record.message) box.append(node('p', record.message));
      const ids = node('details', undefined, 'audit-raw');
      ids.append(node('summary', '订单与仓位标识'));
      ids.append(node('p', `环境 ${record.execution || '未知'}`, 'audit-meta'));
      if (record.orderId) ids.append(node('p', `订单 ${record.orderId}`, 'audit-meta'));
      if (record.positionUid) ids.append(node('p', `仓位 ${record.positionUid}`, 'audit-meta'));
      ids.append(node('p', `原始价格 ${s.entryPrice} · 止损 ${s.stopPrice}`, 'audit-meta'));
      box.append(ids);
      container.append(box);
    }

    if (moreRow) {
      const remaining = filtered.length - slice.length;
      moreRow.hidden = remaining <= 0;
      if (moreMeta) moreMeta.textContent = `已显示 ${slice.length} / ${filtered.length} 条`;
      if (moreBtn) moreBtn.textContent = `加载更多（剩余 ${remaining} 条）`;
    }
  }

  const isConfigReadOnly = () => document.getElementById('tab-config')?.dataset?.configReadonly === '1';
  function lock(value) {
    busy = value;
    const ro = isConfigReadOnly();
    if (el('save')) el('save').disabled = value || !loaded || ro;
    if (el('refresh')) el('refresh').disabled = value;
    if (el('audit-refresh')) el('audit-refresh').disabled = value;
    for (const key of ['enabled', ...keys]) { if (el(key)) el(key).disabled = value || ro; }
  }

  window.addEventListener?.('quant:config-readonly-change', () => { if (!busy) lock(false); });

  function setStatuses(msg) {
    if (el('status')) el('status').textContent = msg;
    if (el('audit-status')) el('audit-status').textContent = msg;
  }

  async function load() {
    if (busy) return;
    if (!getToken()) {
      setStatuses('登录后可读取统一风险定仓配置与明细记录。');
      return;
    }
    lock(true);
    setStatuses('正在读取…');
    try {
      const data = await request();
      if (el('enabled')) el('enabled').value = String(data.config.enabled);
      for (const key of keys) { if (el(key)) el(key).value = String(data.config[key]); }
      allRecords = Array.isArray(data.records) ? data.records : [];
      visibleLimit = PAGE_SIZE;
      renderRecords();
      loaded = true;
      setStatuses(`已读取（最近 ${allRecords.length} 条定仓审计）。当前${data.config.enabled ? '启用统一风险预算' : '保持原有定仓'}。`);
    } catch (error) {
      setStatuses(error.message);
    } finally {
      lock(false);
    }
  }

  el('refresh')?.addEventListener('click', load);
  el('audit-refresh')?.addEventListener('click', load);
  el('panel')?.addEventListener('toggle', () => { if (el('panel').open && !loaded) void load(); });
  el('form')?.addEventListener('input', () => { if (loaded && el('status')) el('status').textContent = '有未保存的修改；运行中的配置尚未改变。'; });
  el('form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !loaded || !el('form').reportValidity()) return;
    lock(true);
    try {
      const config = { enabled: el('enabled').value === 'true' };
      for (const key of keys) config[key] = Number(el(key).value);
      await request({ method: 'PUT', body: JSON.stringify(config) });
      if (el('status')) el('status').textContent = '已保存，仅对新的开仓计划生效；已有仓位与退出规则保持原样。';
      window.monitor?.showToast?.('风险定仓', '统一风险定仓配置已保存生效', 'success');
    } catch (error) {
      if (el('status')) el('status').textContent = error.message;
    } finally {
      lock(false);
    }
  });

  for (const fid of ['filter-route', 'filter-status', 'filter-symbol']) {
    el(fid)?.addEventListener(fid === 'filter-symbol' ? 'input' : 'change', () => {
      visibleLimit = PAGE_SIZE;
      renderRecords();
    });
  }
  el('load-more')?.addEventListener('click', () => {
    visibleLimit += PAGE_SIZE;
    renderRecords();
  });

  // 双向快捷跳转：配置页 -> 量化事件记录定仓审计；量化页 -> 配置页定仓参数
  el('open-audit-btn')?.addEventListener('click', () => {
    TradingAuditUI.openWorkspaceTarget({ mainTab: 'tab-quant', subButtonId: 'quant-view-events-tab', sectionId: 'quant-entry-sizing-audit' });
    if (!loaded) void load();
  });
  el('open-config-btn')?.addEventListener('click', () => {
    TradingAuditUI.openConfigPanel('tab-account-risk', 'entry-sizing-panel');
    if (!loaded) void load();
  });

  // 切入量化「事件记录」视图时自动加载最新定仓审计
  document.getElementById('quant-view-events-tab')?.addEventListener('click', () => { void load(); });

  TradingAuditUI.shortcut('entry-sizing-panel', '风险定仓与缩仓记录');
  window.EntrySizingAuditUI = { load };
})();
