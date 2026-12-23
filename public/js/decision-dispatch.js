(() => {
  const el = id => document.getElementById('decision-dispatch-' + id);
  if (!el('panel') && !el('jobs')) return;
  const time = v => v ? new Date(v).toLocaleString(document.documentElement.lang) : '尚无有效评估';
  const PAGE_SIZE = 20;
  const keys = ['enabled', 'gapMinutes', 'minIntervalMinutes', 'executeGapExits'];
  let loaded = false, busy = false, visibleLimit = PAGE_SIZE;
  let lastData = null;

  function getToken() {
    return window.TradingAuditUI?.getAuthToken?.() || sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
  }

  async function request(method = 'GET', body) {
    const token = getToken();
    if (!token) throw Error('请先登录');
    const r = await fetch('/api/decision-dispatch', {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await r.json();
    if (!r.ok || !data.success) throw Error(data.message || '请求失败');
    return data;
  }

  const isConfigReadOnly = () => document.getElementById('tab-config')?.dataset?.configReadonly === '1';
  function syncInactiveBanner() {
    const note = el('inactive-note');
    const loopToggle = document.getElementById('cfg-TRADING_LOOPS_ENABLED');
    if (!note || !loopToggle) return;
    note.hidden = Boolean(loopToggle.checked);
  }

  function lock(v) {
    busy = v;
    const ro = isConfigReadOnly();
    if (el('save')) el('save').disabled = v || !loaded || ro;
    if (el('refresh')) el('refresh').disabled = v;
    if (el('audit-refresh')) el('audit-refresh').disabled = v;
    keys.forEach(k => { if (el(k)) el(k).disabled = v || ro; });
  }

  window.addEventListener?.('quant:config-readonly-change', () => { if (!busy) lock(false); });
  document.getElementById('cfg-TRADING_LOOPS_ENABLED')?.addEventListener('change', syncInactiveBanner);

  function setStatuses(msg) {
    if (el('status')) el('status').textContent = msg;
    if (el('audit-status')) el('audit-status').textContent = msg;
  }

  function render() {
    if (!lastData) return;
    const data = lastData;
    const { node, metrics, summary } = TradingAuditUI;

    if (el('positions')) {
      el('positions').replaceChildren(node('h4', '持仓评估覆盖', 'audit-sub-heading'));
      for (const p of data.positions || []) {
        const row = node('section', undefined, 'audit-position'), head = node('header');
        head.append(node('strong', p.symbol), node('span', p.valid ? '已有有效评估' : '等待补漏', 'audit-badge'));
        row.append(head);
        row.append(metrics([
          ['最近评估', time(p.lastEvaluatedAt)],
          ['最早可补漏时间', !data.config.enabled ? '统一调度未启用' : p.nextCheckAt ? time(p.nextCheckAt) : '等待调度检查'],
        ]));
        if (p.retry?.failures || p.retry?.providerRetryAt > Date.now()) {
          row.append(node('p', `连续失败 ${p.retry.failures || 0} 次${p.retry.providerRetryAt > Date.now() ? ' · 服务冷却至 ' + time(p.retry.providerRetryAt) : ''}。实际调用仍受自动交易开关、队列与去重限制。`, 'audit-meta'));
        }
        row.append(node('p', `仓位 ${p.positionUid}`, 'audit-meta'));
        el('positions').append(row);
      }
      if (!data.positions?.length) el('positions').append(node('p', '当前无持仓，不调用补漏模型。', 'audit-empty'));
    }

    if (!el('jobs')) return;
    el('jobs').replaceChildren(node('h4', '触发、评估与执行记录', 'audit-sub-heading'));
    const statusMap = { pending: '排队', running: '评估中', completed: '完成', failed: '失败／结论不完整', expired: '排队过期', interrupted: '中断待核对', skipped: '已跳过／取消' };
    const sourceMap = { scanner: '扫描桥接', alert: '预警', periodic: '周期决策', gap: '定期补漏' };
    const actionMap = { hold: '继续持有', reduce: '减仓', close: '平仓', tighten_stop: '收紧止损', add: '浮盈加仓' };

    const statusFilter = el('filter-status')?.value || 'all';
    const symbolQuery = (el('filter-symbol')?.value || '').trim().toUpperCase();
    const allJobs = Array.isArray(data.jobs) ? data.jobs : [];
    const filtered = allJobs.filter(job => {
      if (statusFilter !== 'all' && job.status !== statusFilter) return false;
      if (symbolQuery && !String(job.symbol || '').toUpperCase().includes(symbolQuery)) return false;
      return true;
    });

    if (el('audit-count')) el('audit-count').textContent = `共 ${filtered.length} 条`;
    const dispatchBadge = document.getElementById('ai-tab-dispatch-badge');
    if (dispatchBadge) {
      const pendingPos = (data.positions || []).filter(p => !p.valid).length;
      const failedJobs = allJobs.filter(j => ['failed', 'interrupted', 'expired'].includes(j.status)).length;
      const alertCount = pendingPos + failedJobs;
      dispatchBadge.textContent = String(alertCount > 0 ? alertCount : allJobs.length);
      dispatchBadge.hidden = allJobs.length === 0 && pendingPos === 0;
      dispatchBadge.dataset.tone = alertCount > 0 ? 'warn' : 'muted';
    }

    const moreRow = el('load-more-row');
    const moreBtn = el('load-more');
    const moreMeta = el('load-more-meta');

    if (!filtered.length) {
      el('jobs').append(node('p', allJobs.length ? '当前筛选条件下暂无调度记录。' : '暂无统一调度记录。新的触发、评估与执行结果将在此显示。', 'audit-empty'));
      if (moreRow) moreRow.hidden = true;
      return;
    }

    const slice = filtered.slice(0, visibleLimit);
    for (const job of slice) {
      const box = node('details', undefined, 'audit-record');
      box.append(summary(`${job.symbol} · ${job.sources.map(s => sourceMap[s] || s).join('＋')}`, statusMap[job.status] || job.status, time(job.createdAt)));
      box.append(node('p', `合并 ${job.events.length} 个触发事件`, 'audit-meta'));
      for (const t of job.options.dispatchTriggers || []) box.append(node('p', `${sourceMap[t.source] || t.source}：${t.details}`));
      if (job.result) {
        const msg = node('p', job.result.message);
        msg.setAttribute('translate', 'no');
        box.append(msg);
      }
      if (job.modelCall) {
        const call = job.modelCall, usage = call.usage || {};
        const count = v => Number.isFinite(v) ? String(v) : '未知';
        box.append(node('h4', '模型调用诊断', 'audit-sub-heading'));
        box.append(metrics([
          ['结束原因', call.finishReason],
          ['调用耗时', Number.isFinite(call.durationMs) ? (call.durationMs / 1000).toFixed(1) + ' 秒' : '未记录完成'],
          ['输入 / 输出 token', count(usage.inputTokens) + ' / ' + count(usage.outputTokens)],
          ['总 token', count(usage.totalTokens)],
        ]));
        box.append(node('p', `模型 ${call.model} · 用量口径 ${usage.scope || 'unknown'} · 推理 token ${count(usage.reasoningTokens)} · 输出上限 ${call.maxOutputTokens} · 超时 ${call.timeoutMs / 1000} 秒${call.httpStatus ? ' · HTTP ' + call.httpStatus : ''}`, 'audit-meta'));
        box.append(node('p', `正文字符 ${count(call.textChars)} · 推理字符 ${count(call.reasoningChars)}。未知用量不代表零消耗。`, 'audit-meta'));
      }
      if (job.retry?.nextRetryAt) box.append(node('p', `本次任务记录的重试下限：${time(job.retry.nextRetryAt)} · 连续失败 ${job.retry.failures} 次。当前安排以持仓评估覆盖区为准。`, 'audit-meta'));
      for (const r of job.reviews || []) {
        const review = node('section', undefined, 'audit-position');
        const reasonNode = node('p', r.reason);
        reasonNode.setAttribute('translate', 'no');
        review.append(node('strong', `${actionMap[r.action] || r.action}${r.percentage ? ' · ' + r.percentage + '%' : ''}`), reasonNode);
        review.append(node('p', `${r.valid ? '有效评估' : '仓位已变化／身份无效，未刷新覆盖'} · ${r.positionUid}`, 'audit-meta'));
        box.append(review);
      }
      const executions = job.executions?.length ? job.executions : (Array.isArray(job.result?.executionSummary) ? job.result.executionSummary : []);
      const groups = TradingAuditUI.groupToolRecords(executions);
      for (const [key, title] of [['analysis', '分析工具记录'], ['trading', '交易执行回报'], ['other', '其他工具记录']]) {
        const entries = groups[key];
        if (!entries.length) continue;
        box.append(node('h4', title, 'audit-sub-heading'));
        const states = { advisory: '仅记录建议', blocked: '执行已拦截', submitting: '准备提交，执行结果待核对', returned: '工具已返回', tool_step_completed: '工具步骤已完成', scanner_assessment: '快速评估完成', scanner_assessment_failed: '快速评估失败' };
        for (const e of entries) {
          let label = states[e.status] || '工具记录';
          if (e.toolName) label = e.toolName + ' · ' + (e.isError || e.output?.success === false ? '工具返回失败' : e.output === undefined ? '尚无返回结果' : '已记录返回结果');
          if (e.status === 'returned' && typeof e.result?.success === 'boolean') label = e.result.success ? '工具返回成功' : '工具返回失败';
          const receipt=window.tradeReceiptLabel(e.result?.recovered ? e.result.state : e.output?.state || e.result?.state || e.status,e.result?.source);
          if(receipt)label=receipt;
          const detailText = receipt ? e.positionUid : e.reason || e.message || e.result?.message;
          const entryLine = node('p', label);
          if (detailText) {
            const detailSpan = node('span', ' · ' + detailText);
            detailSpan.setAttribute('translate', 'no');
            entryLine.append(detailSpan);
          }
          box.append(entryLine);
        }
        if (key === 'trading') box.append(node('p', '工具返回不等于成交，成交以订单及仓位核对结果为准。', 'audit-meta'));
        const raw = node('details', undefined, 'audit-raw');
        const rawPre = node('pre', JSON.stringify(entries, null, 2));
        rawPre.setAttribute('translate', 'no');
        raw.append(node('summary', '查看完整记录'), rawPre);
        box.append(raw);
      }
      if (!groups.trading.length) box.append(node('p', '没有交易执行回报；分析工具调用和评估建议不等于成交。', 'audit-meta'));
      box.append(node('p', `任务 ${job.id}`, 'audit-meta'));
      el('jobs').append(box);
    }

    if (moreRow) {
      const remaining = filtered.length - slice.length;
      moreRow.hidden = remaining <= 0;
      if (moreMeta) moreMeta.textContent = `已显示 ${slice.length} / ${filtered.length} 条`;
      if (moreBtn) moreBtn.textContent = `加载更多（剩余 ${remaining} 条）`;
    }
  }

  async function load() {
    if (busy) return;
    syncInactiveBanner();
    if (!getToken()) {
      setStatuses('登录后可读取统一 LLM 调度配置与补漏记录。');
      return;
    }
    lock(true);
    setStatuses('正在读取…');
    try {
      const data = await request();
      keys.forEach(k => { if (el(k)) el(k).value = String(data.config[k]); });
      lastData = data;
      visibleLimit = PAGE_SIZE;
      render();
      loaded = true;
      setStatuses(`已读取（最近 ${data.jobs?.length || 0} 条调度记录），修改需单独保存。`);
    } catch (e) {
      setStatuses(e.message);
    } finally {
      lock(false);
    }
  }

  el('panel')?.addEventListener('toggle', () => { syncInactiveBanner(); if (el('panel').open && !loaded) void load(); });
  el('refresh')?.addEventListener('click', load);
  el('audit-refresh')?.addEventListener('click', load);
  el('form')?.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy || !loaded || !el('form').reportValidity()) return;
    lock(true);
    try {
      const config = {
        enabled: el('enabled').value === 'true',
        executeGapExits: el('executeGapExits').value === 'true',
        gapMinutes: Number(el('gapMinutes').value),
        minIntervalMinutes: Number(el('minIntervalMinutes').value),
      };
      await request('PUT', config);
      if (el('status')) el('status').textContent = '已保存，后续调度使用新配置。';
      window.monitor?.showToast?.('LLM 调度', '统一调度与持仓补漏配置已保存生效', 'success');
    } catch (e) {
      if (el('status')) el('status').textContent = e.message;
    } finally {
      lock(false);
    }
  });

  for (const fid of ['filter-status', 'filter-symbol']) {
    el(fid)?.addEventListener(fid === 'filter-symbol' ? 'input' : 'change', () => {
      visibleLimit = PAGE_SIZE;
      render();
    });
  }
  el('load-more')?.addEventListener('click', () => {
    visibleLimit += PAGE_SIZE;
    render();
  });

  // 双向快捷跳转：配置页 -> AI 决策调度与补漏审计；AI 决策页 -> 配置页 AI 循环决策
  el('open-audit-btn')?.addEventListener('click', () => {
    TradingAuditUI.openWorkspaceTarget({ mainTab: 'tab-ai-logs', sectionId: 'ai-dispatch-audit' });
    if (!loaded) void load();
  });
  el('open-config-btn')?.addEventListener('click', () => {
    TradingAuditUI.openConfigPanel('tab-ai-loop', 'decision-dispatch-panel');
    if (!loaded) void load();
  });

  // 切入「AI 决策」主页时自动加载调度与补漏记录
  document.querySelectorAll('.main-tab-btn[data-tab="tab-ai-logs"]').forEach(btn => {
    btn.addEventListener('click', () => { if (!loaded) void load(); });
  });

  TradingAuditUI.shortcut('decision-dispatch-panel', '持仓评估与调度记录');
  window.DecisionDispatchAuditUI = { load, syncInactiveBanner };
})();
