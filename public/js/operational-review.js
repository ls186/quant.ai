(() => {
  const root = document.getElementById('tab-diagnostics');
  if (!root) return;
  const el = id => document.getElementById(id);
  const t = (key, values) => (window.QuantI18n?.t ? window.QuantI18n.t(key, values) : key);
  const make = (tag, text, className) => {
    const n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = String(text);
    if (className) n.className = className;
    return n;
  };

  const stateLabels = () => ({
    close_only: t('仅允许减仓'),
    blocked: t('已发现开仓阻塞'),
    unknown: t('状态未知'),
    degraded: t('存在降级项 · 请检查'),
    waiting_signal: t('观察正常 · 等待信号与单笔校验'),
  });
  const checkLabels = () => ({
    ok: t('观察正常'),
    blocked: t('阻塞'),
    unknown: t('未知'),
    warning: t('注意'),
    idle: t('待机'),
    disabled: t('已关闭'),
  });
  const outcomeLabels = () => ({
    stale: t('快照已过期，请重新预演'),
    blocked: t('当前条件存在阻塞'),
    unknown: t('运行状态尚不可核验'),
    degraded: t('运行存在降级项，请检查'),
    waiting_signal: t('等待策略信号'),
    requires_execution_checks: t('候选仍需完整执行核验'),
  });

  let loading, previewBusy = false, generation = 0, expiry = 0, expiryTimer;
  let lastDiagnostics = null, lastPreview = null, activeHistoryId = null;
  const token = () => sessionStorage.getItem('auth_token') || '';

  async function request(path, options = {}) {
    if (!token()) throw new Error(t('请先登录'));
    const res = await fetch(`/api/ops/${path}`, {
      ...options,
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
      signal: AbortSignal.timeout(options.method ? 180000 : 15000),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || t('读取失败，状态未知'));
    return data;
  }

  function fmtUptime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function fmtShortTime(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--';
    try {
      return d.toLocaleString(document.documentElement.lang || 'zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
    } catch {
      return d.toISOString().slice(5, 19);
    }
  }

  function fmtSignedUsdt(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return `${n >= 0 ? '+' : ''}${n.toFixed(2)} U`;
  }

  function setStaleBadge(visible) {
    const pill = el('diagnostics-stale-pill');
    if (pill) pill.hidden = !visible;
  }

  function unknown(message, preserveData = false) {
    clearTimeout(expiryTimer);
    expiry = 0;
    if (preserveData && lastDiagnostics) {
      setStaleBadge(true);
      el('diagnostics-message').textContent = message;
      return;
    }
    setStaleBadge(false);
    el('diagnostics-state').textContent = t('状态未知');
    el('diagnostics-state').dataset.state = 'unknown';
    el('diagnostics-message').textContent = message;
    el('diagnostics-time').textContent = '';
    el('diagnostics-checks')?.replaceChildren();
    el('diagnostics-kpi-grid')?.replaceChildren();
    el('diagnostics-channels-body')?.replaceChildren();
    el('diagnostics-protection-body')?.replaceChildren();
    el('diagnostics-incidents-list')?.replaceChildren();
    if (el('diagnostics-export')) el('diagnostics-export').disabled = true;
  }

  function renderTelemetryKpis(d) {
    const grid = el('diagnostics-kpi-grid');
    if (!grid) return;
    const tel = d.telemetry || {};
    const pos = Array.isArray(d.positionsProtection) ? d.positionsProtection : [];
    const inc = Array.isArray(d.recentIncidents) ? d.recentIncidents : [];
    const protectedCount = pos.filter(p => p.protected).length;
    const unprotectedCount = pos.length - protectedCount;
    const errIncCount = inc.filter(i => i.severity === 'error').length;

    const p95 = tel.elP95Ms;
    const maxMs = tel.elMaxMs;
    const elTone = (p95 >= 250 || maxMs >= 3000) ? 'blocked' : (p95 >= 100 || maxMs >= 1000) ? 'warning' : 'ok';
    const protTone = unprotectedCount > 0 ? 'blocked' : 'ok';
    const incTone = errIncCount > 0 ? 'warning' : 'ok';

    const cards = [
      {
        label: t('进程与构建版本'),
        value: tel.commit ? `#${tel.commit.slice(0, 7)}` : '--',
        tone: 'ok',
        sub: `${t('运行')} ${fmtUptime(tel.uptimeSeconds)} · ${t('内存')} ${tel.rssMb != null ? `${Math.round(tel.rssMb)} MB` : '--'}`,
      },
      {
        label: t('事件循环延迟 (p95 / 峰值)'),
        value: p95 != null ? `${Number(p95).toFixed(1)} / ${Math.round(Number(maxMs || 0))} ms` : '--',
        tone: elTone,
        sub: `${t('REST 错误率')} ${tel.restErrorRatePct != null ? `${tel.restErrorRatePct}%` : '--'} (${tel.restFailures ?? 0}/${(tel.restOk ?? 0) + (tel.restFailures ?? 0)})`,
      },
      {
        label: t('跨资产原生止损覆盖'),
        value: pos.length ? `${protectedCount} / ${pos.length} ${t('受保护')}` : t('0 持仓（空仓）'),
        tone: protTone,
        sub: pos.length
          ? `${t('加密')} ${pos.filter(p => p.assetClass === 'crypto').length} · ${t('美股')} ${pos.filter(p => p.assetClass === 'us_equity').length}`
          : t('加密与美股当前均无在持风险敞口'),
      },
      {
        label: t('近 48h 运维异常事件'),
        value: `${inc.length} ${t('条')}`,
        tone: incTone,
        sub: errIncCount > 0 ? `${t('严重')} ${errIncCount} · ${t('告警')} ${inc.length - errIncCount}` : t('近期无严重执行或保护故障'),
      },
    ];

    grid.replaceChildren(...cards.map(c => {
      const card = make('div', '', 'diagnostics-kpi-card');
      const val = make('div', c.value, 'diagnostics-kpi-value');
      val.dataset.tone = c.tone;
      card.append(make('span', c.label, 'diagnostics-kpi-label'), val, make('span', c.sub, 'diagnostics-kpi-sub'));
      return card;
    }));
  }

  function renderChannels(d) {
    const body = el('diagnostics-channels-body');
    if (!body) return;
    const channels = Array.isArray(d.channels) ? d.channels : [];
    const cLabels = checkLabels();
    body.replaceChildren(...channels.map(ch => {
      const row = make('tr', '');
      const nameTh = make('th', '');
      nameTh.scope = 'row';
      nameTh.append(
        make('span', t(ch.label)),
        make('span', ch.mode || '', 'diag-subline diag-mono'),
      );

      const stTd = make('td', '');
      stTd.append(
        make('span', cLabels[ch.status] || ch.status, `diagnostic-badge diagnostic-${ch.status}`),
        make('span', t(ch.statusText || ''), 'diag-subline'),
      );

      const f = ch.funnel24h || {};
      const funnelTd = make('td', '');
      const funnelMain = f.evaluated > 0
        ? `${t('评估')} ${f.evaluated} · ${t('执行')} ${f.executed} · ${t('拦截')} ${f.blocked}`
        : (ch.lastActivityAt ? `${t('最近活跃')} ${fmtShortTime(ch.lastActivityAt)}` : t('近 24h 无评估记录'));
      funnelTd.append(make('span', funnelMain, 'diag-mono'));
      if (f.topBlockReason) {
        funnelTd.append(make('span', `${t('主因')}: ${f.topBlockReason}`, 'diag-subline'));
      }

      const p = ch.perf7d || {};
      const perfTd = make('td', '');
      if (p.trades > 0) {
        const pnlSpan = make('span', fmtSignedUsdt(p.netPnlUsdt), `diag-mono ${p.netPnlUsdt >= 0 ? 'diag-pos' : 'diag-neg'}`);
        const detail = `${p.trades}${t('笔')} · ${t('胜率')} ${p.winRatePct ?? '--'}% · PF ${p.profitFactor ?? '--'}`;
        perfTd.append(pnlSpan, make('span', detail, 'diag-subline diag-mono'));
      } else {
        perfTd.append(make('span', t('近 7d 无闭环成交'), 'diag-subline'));
      }

      const posTd = make('td', `${ch.openPositions ?? 0} / ${ch.activeResting ?? 0}`, 'diag-mono');

      const actTd = make('td', '');
      if (ch.navTab && window.QuantUI?.AppNav) {
        const btn = make('button', t('查看'), 'cyber-btn btn-muted diagnostic-jump-btn');
        btn.type = 'button';
        btn.addEventListener('click', () => window.QuantUI.AppNav.go({ tab: ch.navTab, ...(ch.navSubTab ? { subTab: ch.navSubTab } : {}) }));
        actTd.append(btn);
      }

      row.append(nameTh, stTd, funnelTd, perfTd, posTd, actTd);
      return row;
    }));
  }

  function renderProtection(d) {
    const body = el('diagnostics-protection-body');
    const badge = el('diagnostics-protection-badge');
    if (!body) return;
    const rows = Array.isArray(d.positionsProtection) ? d.positionsProtection : [];
    const protOk = rows.filter(r => r.protected).length;
    if (badge) {
      badge.textContent = rows.length ? `${protOk}/${rows.length} ${t('已保护')}` : t('空仓');
    }
    body.replaceChildren(...rows.map(p => {
      const tr = make('tr', '');
      const symTh = make('th', '');
      symTh.scope = 'row';
      const assetTag = p.assetClass === 'us_equity' ? t('美股永续') : t('加密永续');
      const sideText = p.side === 'short' ? 'SHORT' : 'LONG';
      symTh.append(
        make('span', `${p.symbol} · ${sideText}`, 'diag-mono'),
        make('span', `${assetTag} · qty ${p.quantity}`, 'diag-subline'),
      );

      const stTd = make('td', '');
      stTd.append(make('span', p.protected ? t('已受保护') : t('缺失止损'), `diagnostic-badge ${p.protected ? 'diagnostic-ok' : 'diagnostic-blocked'}`));

      const pxTd = make('td', '');
      pxTd.append(
        make('span', `${t('入')} ${p.entryPrice} / SL ${p.stopLoss ?? '--'}`, 'diag-mono'),
        make('span', p.nativeStopOrderId ? `${t('原生单')} #${p.nativeStopOrderId}` : t('未记录原生止损单号'), 'diag-subline diag-mono'),
      );

      const pnlTd = make('td', '');
      const pnlEl = make('span', p.unrealizedPnl != null ? fmtSignedUsdt(p.unrealizedPnl) : '--',
        `diag-mono ${p.unrealizedPnl > 0 ? 'diag-pos' : p.unrealizedPnl < 0 ? 'diag-neg' : ''}`);
      pnlTd.append(pnlEl, make('span', p.holdingHours != null ? `${p.holdingHours}h` : '--', 'diag-subline diag-mono'));

      tr.append(symTh, stTd, pxTd, pnlTd);
      return tr;
    }));
  }

  function renderIncidents(d) {
    const list = el('diagnostics-incidents-list');
    const badge = el('diagnostics-incidents-badge');
    if (!list) return;
    const items = Array.isArray(d.recentIncidents) ? d.recentIncidents : [];
    if (badge) badge.textContent = `${items.length} ${t('条')}`;
    list.replaceChildren(...items.map(it => {
      const li = make('li', '', 'diagnostics-incident-item');
      li.dataset.severity = it.severity || 'info';
      const head = make('div', '', 'diagnostics-incident-head');
      head.append(make('span', t(it.title || ''), 'diagnostics-incident-title'), make('span', fmtShortTime(it.at), 'diagnostics-incident-time'));
      li.append(head, make('p', it.detail || '', 'diagnostics-incident-detail'));
      return li;
    }));
  }

  function resolveRecoveryShortcut(check) {
    if (!check || check.status === 'ok' || !window.QuantUI?.AppNav) return null;
    if (check.id === 'us_equity_channel') {
      return { label: t('前往美股永续'), nav: { tab: 'tab-us-equity' } };
    }
    if (check.id === 'portfolio_ai_channel') {
      return { label: t('前往 AI 决策'), nav: { tab: 'tab-portfolio' } };
    }
    const text = `${check.label || ''} ${check.message || ''} ${check.recovery || ''}`;
    if (/熔断|安全模式|只允许平仓|暂停开新仓|回撤|保护/.test(text)) {
      return { label: t('前往风控恢复'), nav: { tab: 'tab-dashboard', focus: 'ops-mode-pause' } };
    }
    if (/总开关|交易循环|自动交易/.test(text)) {
      return { label: t('前往总开关配置'), nav: { tab: 'tab-config', subTab: 'tab-ai-loop' } };
    }
    if (/量化|策略/.test(text)) {
      return { label: t('前往量化配置'), nav: { tab: 'tab-quant', subTab: 'config' } };
    }
    if (/行情|扫描|交易所|连接|密钥|API/.test(text)) {
      return { label: t('前往连接配置'), nav: { tab: 'tab-config', subTab: 'tab-scanner' } };
    }
    return { label: t('前往配置中心'), nav: { tab: 'tab-config' } };
  }

  function render(d) {
    const sLabels = stateLabels();
    const cLabels = checkLabels();
    const expires = Date.parse(d?.expiresAt), observed = Date.parse(d?.observedAt);
    if (!Number.isFinite(expires) || !Number.isFinite(observed) || expires <= Date.now() || observed > Date.now() + 2000 ||
      expires <= observed || expires - observed > 30000 || d.executionAuthorized !== false || !sLabels[d.state] ||
      !Array.isArray(d.checks) || !d.checks.length || d.checks.some(c => !c || !cLabels[c.status]) ||
      (d.state === 'waiting_signal' && d.checks.some(c => c.status !== 'ok'))) {
      unknown(t('诊断结果已过期或不可核验，请刷新'), false);
      return;
    }
    lastDiagnostics = d;
    setStaleBadge(false);
    clearTimeout(expiryTimer);
    expiry = expires;
    expiryTimer = setTimeout(() => {
      unknown(t('上一份诊断已超过 30 秒，正在自动刷新…'), true);
      if (root.classList.contains('active') && !document.hidden && token()) void refresh();
    }, Math.max(1, expiry - Date.now()));

    el('diagnostics-state').textContent = sLabels[d.state] || sLabels.unknown;
    el('diagnostics-state').dataset.state = d.state;
    el('diagnostics-message').textContent = t(d.note || '');
    el('diagnostics-time').textContent = `${t('观察时间')} ${fmtShortTime(d.observedAt)} · ${t('有效至')} ${new Date(expiry).toLocaleTimeString(document.documentElement.lang || 'zh-CN', { hour12: false })}`;
    if (el('diagnostics-export')) el('diagnostics-export').disabled = false;

    renderTelemetryKpis(d);
    renderChannels(d);
    renderProtection(d);
    renderIncidents(d);

    el('diagnostics-checks').replaceChildren(...d.checks.map(check => {
      const row = make('tr', '');
      const status = make('td', '');
      status.append(make('span', cLabels[check.status] || t('未知'), `diagnostic-badge diagnostic-${check.status}`));
      const recoveryCell = make('td', t(check.recovery || ''));
      const shortcut = resolveRecoveryShortcut(check);
      if (shortcut) {
        const jumpBtn = make('button', shortcut.label, 'cyber-btn btn-muted diagnostic-jump-btn');
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => window.QuantUI.AppNav.go(shortcut.nav));
        recoveryCell.append(document.createTextNode(' '), jumpBtn);
      }
      const th = make('th', t(check.label));
      th.scope = 'row';
      row.append(th, status, make('td', check.message), recoveryCell);
      return row;
    }));
  }

  function clear() {
    generation++;
    lastDiagnostics = null;
    lastPreview = null;
    activeHistoryId = null;
    expiry = 0;
    unknown(t('登录后查看运行诊断'), false);
    el('preview-output').replaceChildren();
    el('preview-history').replaceChildren();
    el('preview-message').textContent = '';
    el('preview-download').disabled = true;
    el('preview-model').checked = false;
  }

  async function refresh() {
    if (loading) return loading;
    const epoch = generation, session = token();
    if (!session) { clear(); return; }
    loading = request('diagnostics').then(data => {
      if (epoch === generation && session === token()) render(data.diagnostics);
    }).catch(error => {
      if (epoch === generation) unknown(error.message, Boolean(lastDiagnostics));
    }).finally(() => { loading = undefined; });
    return loading;
  }

  function detail(title, value) {
    const node = make('details', '');
    node.append(make('summary', title), make('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
    return node;
  }

  function renderPreviewResult(p, isReplay = false) {
    if (!p) return;
    lastPreview = p;
    activeHistoryId = p.id || null;
    el('preview-download').disabled = false;
    const oLabels = outcomeLabels();
    const isUsEq = p.market === 'us_equity' || p.scope === 'us_equity_preview';
    const prefix = isReplay ? `${t('历史回放')} · ` : '';
    const statusText = p.status === 'completed' ? t('预演完成') : p.status === 'stale' ? t('配置或数据已变化，请重试') : t('模型未通过预演');
    el('preview-message').textContent = `${prefix}${statusText} · ${p.durationMs ?? '--'} ms · ${t('记录')} ${p.id || '--'}`;

    const result = el('preview-output');
    result.replaceChildren();
    result.append(make('p', oLabels[p.outcome] || oLabels.unknown,
      p.outcome === 'blocked' || p.outcome === 'stale' ? 'diagnostic-blocked' : p.outcome === 'requires_execution_checks' ? 'diagnostic-ok' : 'diagnostic-unknown'));
    result.append(make('p', p.note || ''));

    const cfg = p.snapshot?.config || {};
    result.append(make('p', `${isUsEq ? t('美股永续') : t('加密多策略')} · ${t('模式')} ${cfg.mode || '--'} / ${cfg.execution || '--'} · ${t('行情')} ${p.snapshot?.source || '--'} · ${p.selection || ''}`));

    if (p.modelError) result.append(make('p', p.modelError, 'diagnostic-blocked'));
    if (!isUsEq) {
      result.append(make('p', p.choice
        ? `${t('模型建议')}：${(p.choice.strategies || []).join('、') || t('暂停')} / ${p.choice.direction} / ${t('适配置信度')} ${p.choice.confidence}`
        : t('未获得模型建议；以下为确定性规则检查。')));
    }
    const cands = Array.isArray(p.candidates) ? p.candidates : [];
    result.append(make('p', `${t('候选')} ${cands.length} ${t('个')}；${t('通过的候选仅为单笔预估，尚未获得账户组合批准。')}`));

    for (const c of cands) {
      const strat = c.signal?.strategy || '--';
      const side = c.signal?.side || '--';
      const stLabel = c.status === 'blocked' ? t('已拦截') : t('待完整执行核验');
      result.append(detail(`${strat} · ${side} · ${stLabel}`, c));
    }
    if (isUsEq && p.snapshot?.preMarketGate) {
      result.append(detail(t('路线 A 盘前环境与 AI 闸门'), p.snapshot.preMarketGate));
    }
    result.append(
      detail(t('策略触发诊断'), p.evaluation),
      detail(t('尚未核验的执行条件'), p.unchecked),
      detail(t('调用用量（费用未知）'), p.usage),
      detail(t('冻结输入与配置'), p.snapshot),
      detail(t('模型原始响应'), p.responseText || t('未调用或未返回正文')),
    );
    highlightActiveHistory();
  }

  function highlightActiveHistory() {
    el('preview-history')?.querySelectorAll('.preview-history-btn').forEach(btn => {
      btn.classList.toggle('is-active', Boolean(activeHistoryId && btn.dataset.id === activeHistoryId));
    });
  }

  async function loadPreviewRecord(id) {
    if (!id || previewBusy) return;
    const epoch = generation, session = token();
    el('preview-message').textContent = t('正在加载历史预演记录…');
    try {
      const data = await request(`decision-previews/${encodeURIComponent(id)}`);
      if (epoch !== generation || session !== token()) return;
      renderPreviewResult(data.record, true);
    } catch (error) {
      if (epoch === generation) el('preview-message').textContent = error.message;
    }
  }

  async function history() {
    const epoch = generation, session = token();
    try {
      const data = await request('decision-previews');
      if (epoch !== generation || session !== token()) return;
      const labels = {
        completed: t('预演完成'),
        stale: t('快照已变化'),
        model_failed: t('模型预演失败'),
        started: t('已开始预演'),
      };
      el('preview-history').replaceChildren(...data.records.map(row => {
        const item = make('li', '');
        const btn = make('button', '', 'preview-history-btn');
        btn.type = 'button';
        btn.dataset.id = row.id;
        btn.addEventListener('click', () => void loadPreviewRecord(row.id));
        const top = make('div', '', 'preview-history-top');
        const mktTag = row.market === 'us_equity' ? `[${t('美股')}] ` : '';
        top.append(
          make('strong', `${mktTag}${row.symbol || t('未知标的')}`),
          make('span', labels[row.status] || row.status, 'preview-history-status'),
        );
        btn.append(
          top,
          make('p', `${row.model || t('规则预演')} · ${fmtShortTime(row.updatedAt)}`, 'preview-history-meta'),
          make('span', `${t('记录')} ${row.id}`, 'preview-history-id'),
        );
        item.append(btn);
        return item;
      }));
      if (!data.records.length) el('preview-history').append(make('li', t('暂无预演记录'), 'preview-history-empty'));
      highlightActiveHistory();
    } catch (error) {
      if (epoch === generation) el('preview-history').replaceChildren(make('li', error.message));
    }
  }

  async function run(event) {
    event.preventDefault();
    if (previewBusy) return;
    const market = el('preview-market')?.value === 'us_equity' ? 'us_equity' : 'crypto';
    const symbol = el('preview-symbol').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,24}$/.test(symbol)) {
      el('preview-message').textContent = market === 'us_equity' ? t('请输入美股标的，例如 NVDAUSDT') : t('请输入币种，例如 BTC');
      return;
    }
    const epoch = generation, session = token();
    previewBusy = true;
    el('preview-run').disabled = true;
    lastPreview = null;
    el('preview-download').disabled = true;
    el('preview-output').replaceChildren();
    el('preview-message').textContent = t('正在读取行情并预演，请稍候…');
    try {
      const body = market === 'us_equity'
        ? { symbol, market: 'us_equity', runModel: false }
        : { symbol, market: 'crypto', runModel: Boolean(el('preview-model')?.checked) };
      const data = await request('decision-preview', { method: 'POST', body: JSON.stringify(body) });
      if (epoch !== generation || session !== token()) return;
      renderPreviewResult(data.preview, false);
      await history();
    } catch (error) {
      if (epoch === generation) el('preview-message').textContent = error.message;
    } finally {
      previewBusy = false;
      el('preview-run').disabled = false;
    }
  }

  function syncPreviewMarketUi() {
    const sel = el('preview-market');
    const isUsEq = sel?.value === 'us_equity';
    const wrap = el('preview-model-wrap');
    if (wrap) wrap.hidden = Boolean(isUsEq);
    const symInput = el('preview-symbol');
    if (symInput) {
      if (isUsEq && (!symInput.value || symInput.value.toUpperCase() === 'BTC')) symInput.value = 'NVDAUSDT';
      else if (!isUsEq && symInput.value.toUpperCase() === 'NVDAUSDT') symInput.value = 'BTC';
    }
    if (sel) {
      const map = {
        crypto: t('加密多策略 (Crypto)'),
        us_equity: t('美股永续 (US Equity)'),
      };
      Array.from(sel.options).forEach(opt => {
        if (map[opt.value]) opt.textContent = map[opt.value];
      });
    }
  }

  el('diagnostics-refresh')?.addEventListener('click', refresh);
  el('diagnostics-export')?.addEventListener('click', () => {
    if (!lastDiagnostics || !token()) return;
    const bundle = {
      exportedAt: new Date().toISOString(),
      diagnostics: lastDiagnostics,
      lastPreview: lastPreview || null,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const a = make('a', '');
    a.href = url;
    a.download = `quant-ops-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  el('preview-market')?.addEventListener('change', syncPreviewMarketUi);
  el('preview-form')?.addEventListener('submit', run);
  el('preview-history-refresh')?.addEventListener('click', history);
  el('preview-download')?.addEventListener('click', () => {
    if (!lastPreview || !token()) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(lastPreview, null, 2)], { type: 'application/json' }));
    const a = make('a', '');
    a.href = url;
    a.download = `decision-preview-${lastPreview.id || 'record'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  syncPreviewMarketUi();

  document.addEventListener('quant:locale', () => {
    syncPreviewMarketUi();
    if (lastDiagnostics) render(lastDiagnostics);
    if (lastPreview) renderPreviewResult(lastPreview, Boolean(activeHistoryId));
  });

  setInterval(() => {
    if (expiry && Date.now() >= expiry) unknown(t('上一份诊断已超过 30 秒，正在自动刷新…'), true);
    if (root.classList.contains('active') && !document.hidden && token()) void refresh();
  }, 15000);

  document.addEventListener('visibilitychange', () => {
    if (expiry && Date.now() >= expiry) unknown(t('上一份诊断已超过 30 秒，正在自动刷新…'), true);
    if (!document.hidden && root.classList.contains('active') && token()) void refresh();
  });

  window.operationalReview = { refresh, clear, history };
})();
