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

  let loading, generation = 0, expiry = 0, expiryTimer;
  let lastDiagnostics = null;
  const token = () => sessionStorage.getItem('auth_token') || '';

  async function request(path, options = {}) {
    if (!token()) throw new Error(t('请先登录'));
    const res = await fetch(`/api/ops/${path}`, {
      ...options,
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
      signal: AbortSignal.timeout(15000),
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
    if (v == null || !Number.isFinite(Number(v))) return '—';
    const n = Math.abs(Number(v)) < 1e-9 ? 0 : Number(v);
    return `${n >= 0 ? '+' : ''}${n.toFixed(4).replace(/(\.\d{2,}?)0+$/, '$1')} U`;
  }

  function channelModeLabel(mode) {
    const raw = String(mode || '').trim();
    if (!raw) return '';
    const map = {
      execute: '组合执行',
      shadow: '影子评估',
      legacy: '传统模式',
      paper: '模拟',
      testnet: '测试网',
      live: '实盘',
      dry_run: '模拟演练',
      quant_ai: '量化+AI',
      quant_only: '纯量化',
    };
    return raw.split(/(\s*[·\/,]\s*)/).map((part) => map[part.toLowerCase()] ? t(map[part.toLowerCase()]) : part).join('');
  }

  function formatStatusText(text) {
    const raw = String(text || '');
    if (!raw) return '';
    return t(raw)
      .replace(/\(reviewed\)/gi, `(${t('已核验')})`)
      .replace(/\(settled\)/gi, `(${t('已结算')})`);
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
    const elTone = d.checks.find(c => c.id === 'event_loop_health')?.status ?? ((p95 >= 250 || maxMs >= 3000) ? 'blocked' : (p95 >= 100 || maxMs >= 1000) ? 'warning' : 'ok');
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
        label: tel.elWindowSeconds ? t('近 {seconds} 秒事件循环延迟 (p95 / 峰值)', {seconds: tel.elWindowSeconds}) : t('事件循环延迟 (p95 / 峰值)'),
        value: elTone !== 'unknown' && p95 != null ? `${Number(p95).toFixed(1)} / ${Math.round(Number(maxMs || 0))} ms` : '--',
        tone: elTone,
        sub: (tel.elLifetimePeakAt && Number.isFinite(Number(tel.elLifetimeMaxMs)) ? `${t('启动后峰值')} ${Math.round(Number(tel.elLifetimeMaxMs))} ms · ${fmtShortTime(tel.elLifetimePeakAt)} · ` : '') +
          `${t('REST 错误率')} ${tel.restErrorRatePct != null ? `${tel.restErrorRatePct}%` : '--'} (${tel.restFailures ?? 0}/${(tel.restOk ?? 0) + (tel.restFailures ?? 0)})`,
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

  const raw = value => {
    const node = make('span', value, 'diag-mono');
    node.setAttribute('translate', 'no');
    return node;
  };
  const line = (parent, label, value) => {
    const item = make('span', t(label) + ' ', 'diag-subline');
    item.append(raw(value));
    parent.append(item);
  };

  function renderPerformance(parent, p) {
    if (!p || p.unavailable) return parent.append(make('span', t('数据不可用')));
    if (!p.trades) return parent.append(make('span', t('近 7d 无闭环成交'), 'diag-subline'));
    if (p.netPnlUsdt == null) {
      parent.append(make('span', t('净额待核验'), 'diag-pending'));
    } else {
      parent.append(make('span', t('账本净额') + ' ' + fmtSignedUsdt(p.netPnlUsdt), p.netPnlUsdt >= 0 ? 'diag-pos' : 'diag-neg'));
    }
    line(parent, '已核验仓位', `${p.verifiedTrades ?? '—'} / ${p.trades}`);
    if (p.netPnlUsdt == null && p.verifiedNetSubtotalUsdt != null)
      line(parent, '已核验净额小计', fmtSignedUsdt(p.verifiedNetSubtotalUsdt) + ' (n=' + p.verifiedTrades + ')');
    if (p.netBeforeFundingUsdt != null) line(parent, '资金费前净额', fmtSignedUsdt(p.netBeforeFundingUsdt));
    else if (p.beforeFundingSubtotalUsdt != null)
      line(parent, '资金费前小计', fmtSignedUsdt(p.beforeFundingSubtotalUsdt) + ' (n=' + p.beforeFundingTrades + ')');
    if (p.grossPnlUsdt != null) line(parent, '毛盈亏', fmtSignedUsdt(p.grossPnlUsdt));
    if ((p.recordedFeesUsdt ?? p.feesUsdt) != null) line(parent, '已记录手续费', fmtSignedUsdt(p.recordedFeesUsdt ?? p.feesUsdt));
    if (Number.isFinite(p.oldestUnverifiedFundingMs))
      line(parent, '资金费待核验最长时间', Math.floor(p.oldestUnverifiedFundingMs / 60000) + ' min');
    if (p.fundingUsdt != null) line(parent, '逐仓资金费', fmtSignedUsdt(p.fundingUsdt));
    for (const [code, label] of Object.entries({funding_unverified: '缺资金费凭证', fees_unverified: '缺手续费凭证', external_close_unverified: '缺外平成交凭证'})) {
      if (p.issues?.[code]) line(parent, label, p.issues[code]);
    }
    if (p.winRatePct != null) line(parent, '胜率', `${p.winRatePct}% · PF ${p.profitFactor ?? '—'}`);
  }

  const executionLabel = code => code
    ? window.QuantUI?.executionLabel?.(String(code).replace(/^blocked:/, '')) || t('其他执行原因')
    : '';
  function renderFunnel(parent, ch) {
    const f = ch.funnel24h || {};
    if (ch.strategy) {
      if (ch.filled == null) return parent.append(make('span', t('数据不可用')));
      if (ch.id === 'midterm_4h_ema20') line(parent, '挂单数', ch.placed);
      line(parent, '开仓成交', ch.filled);
      return;
    }
    if (['legacy_midterm', 'unattributed'].includes(ch.id)) return parent.append(raw('—'));
    if (f.unavailable) return parent.append(make('span', t('数据不可用')));
    const counts = [[t('评估'), f.evaluated], [t('拦截'), f.blocked]];
    if (ch.id === 'us_equity') counts.push([t('已执行周期'), f.executed]);
    if (ch.id === 'crypto_quant') counts.push([t('开仓成交'), f.executed]);
    parent.append(make('span', counts.map(([k,v]) => k + ' ' + v).join(' · '), 'diag-mono'));
    if (f.signals != null) line(parent, ch.id === 'scanner_bridge' ? '扫描通过' : ch.id === 'crypto_quant' ? '信号数' : '选中', f.signals);
    for (const [key, label] of Object.entries({placed:'挂单数', filled:'开仓成交', rejected:'未成交终止', errors:'执行错误', pending:'执行未决', expired:'时效拦截'})) {
      if (f[key] != null) line(parent, label, f[key]);
    }
    if (f.topBlockReason) line(parent, '主因', executionLabel(f.topBlockReason));
    if (!f.evaluated && ch.lastActivityAt) line(parent, '最近活跃', fmtShortTime(ch.lastActivityAt));
    const latencyLabels = {intake:'扫描收盘至快照', model:'模型响应', cycle:'快照至周期结束', signal:'信号至末次记录', submission:'收盘至提交',
      confirmation:'提交至确认结束', result:'收盘至返回', entry:'快照至开仓复核', recheck:'信号至提交复核'};
    const samples = Object.entries(f.timings || {}).filter(([key,s]) => latencyLabels[key] && s?.count);
    if (samples.length) {
      const panel = make('details');
      panel.append(make('summary', t('延迟分位') + ' · P50 / P95'));
      for (const [key,s] of samples) line(panel, latencyLabels[key], `${s.p50Ms} / ${s.p95Ms} ms (n=${s.count})`);
      parent.append(panel);
    }
    if (ch.recentSelections?.length) {
      const panel = make('details');
      panel.append(make('summary', t('选中后的执行记录')));
      for (const item of ch.recentSelections) {
        const entry = make('div', '', 'diag-selection');
        entry.append(raw([fmtShortTime(item.at), executionLabel(item.status), executionLabel(item.reason)].filter(Boolean).join(' · ')));
        if (item.stages?.length) {
          for (const step of item.stages) {
            const phase = raw(executionLabel(step.stage) + ' · ' + executionLabel(step.status) + ' · +' + step.elapsedMs + ' ms');
            phase.classList.add('diag-subline');
            entry.append(phase);
          }
        } else if (item.stage) line(entry, '末次阶段', executionLabel(item.stage));
        if (item.elapsedMs != null) line(entry, '快照耗时', item.elapsedMs + ' ms');
        if (item.signalAgeMs != null) line(entry, '信号年龄', item.signalAgeMs + ' ms');
        panel.append(entry);
      }
      parent.append(panel);
    }
  }
  function renderChannels(d) {
    const body = el('diagnostics-channels-body');
    if (!body) return;
    const opened = new Set(Array.from(body.querySelectorAll('details[open]'), n => n.dataset.panel));
    const channels = (Array.isArray(d.channels) ? d.channels : []).flatMap(ch => [
      ch, ...(ch.strategies || []).map(s => ({...s, strategy: true, mode: '4H', status: ch.status})),
    ]);
    const cLabels = checkLabels();
    body.replaceChildren(...channels.map(ch => {
      const row = make('tr', '', ch.strategy ? 'diag-strategy' : '');
      const nameTh = make('th', '');
      nameTh.scope = 'row';
      nameTh.append(
        make('span', t(ch.label)),
        make('span', channelModeLabel(ch.mode), 'diag-subline diag-mono'),
      );

      const stTd = make('td', '');
      if (ch.strategy) stTd.append(make('span', t('策略明细'), 'diag-subline'));
      else stTd.append(
        make('span', cLabels[ch.status] || ch.status, `diagnostic-badge diagnostic-${ch.status}`),
        make('span', formatStatusText(ch.statusText || ''), 'diag-subline'),
      );
      const funnelTd = make('td', '');
      renderFunnel(funnelTd, ch);
      funnelTd.querySelectorAll('details').forEach(panel => {
        panel.dataset.panel = ch.id + (panel.querySelector('.diag-selection') ? '-selections' : '-latency');
        panel.open = opened.has(panel.dataset.panel);
      });
      const perfTd = make('td', '');
      if (ch.id === 'scanner_bridge') perfTd.append(raw('—'));
      else {
        if (ch.id === 'crypto_quant' && ch.mode?.includes('paper')) perfTd.append(make('span', t('交易账本'), 'diag-subline'));
        renderPerformance(perfTd, ch.perf7d);
      }
      const posTd = make('td', `${ch.openPositions ?? '—'} / ${ch.activeResting ?? '—'}`, 'diag-mono');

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
      return { label: t('前往美股永续'), nav: { tab: 'tab-tokenized-equities' } };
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

    const blockers = d.checks.filter(c => c.status === 'blocked');
    const loopOnly = d.state === 'blocked' && blockers.length === 1 && blockers[0].id === 'event_loop_health';
    el('diagnostics-state').textContent = loopOnly ? t('近期事件循环延迟过高') : sLabels[d.state] || sLabels.unknown;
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
      const tel = d.telemetry;
      const message = check.id === 'event_loop_health' && check.status !== 'unknown' && tel?.elWindowSeconds
        ? t('近 {seconds} 秒 p95 {p95} ms · 峰值 {peak} ms · 内存 {rss} MB', {
          seconds: tel.elWindowSeconds, p95: Number(tel.elP95Ms).toFixed(1),
          peak: Math.round(tel.elMaxMs), rss: Math.round(tel.rssMb),
        })
        : check.id === 'safety_mode' ? QuantUI.accountHaltLabel(check.message, t) || check.message
        : check.id === 'event_loop_health' ? t(check.message) : check.message;
      row.append(th, status, make('td', message), recoveryCell);
      return row;
    }));
  }

  function clear() {
    generation++;
    lastDiagnostics = null;
    expiry = 0;
    unknown(t('登录后查看运行诊断'), false);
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

  el('diagnostics-refresh')?.addEventListener('click', refresh);
  el('diagnostics-export')?.addEventListener('click', () => {
    if (!lastDiagnostics || !token()) return;
    const bundle = {
      exportedAt: new Date().toISOString(),
      diagnostics: lastDiagnostics,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const a = make('a', '');
    a.href = url;
    a.download = `quant-ops-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  document.addEventListener('quant:locale', () => {
    if (lastDiagnostics) render(lastDiagnostics);
  });

  setInterval(() => {
    if (expiry && Date.now() >= expiry) unknown(t('上一份诊断已超过 30 秒，正在自动刷新…'), true);
    if (root.classList.contains('active') && !document.hidden && token()) void refresh();
  }, 15000);

  document.addEventListener('visibilitychange', () => {
    if (expiry && Date.now() >= expiry) unknown(t('上一份诊断已超过 30 秒，正在自动刷新…'), true);
    if (!document.hidden && root.classList.contains('active') && token()) void refresh();
  });

  window.operationalReview = { refresh, clear, history: () => Promise.resolve() };
})();
