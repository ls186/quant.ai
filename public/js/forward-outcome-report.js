(() => {
  'use strict';
  const root = document.getElementById('scanner-strict-forward-report');
  if (!root) return;
  const status = root.querySelector('[data-forward-status]');
  const result = root.querySelector('[data-forward-result]');
  const button = root.querySelector('[data-forward-load]');
  const group = root.querySelector('[data-forward-group]');
  let report = null, requestId = 0, controller;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const number = (value, digits = 0) => typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '未知';
  const rate = value => typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '未知';
  const percent = value => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(3)}%` : '未知';
  const date = value => Number.isFinite(value) ? new Date(value).toLocaleString(document.documentElement.lang, { hour12: false }) : '未知';
  const labels = { pass: '通过', wait: '等待', block: '拒绝', long: '多', short: '空' };
  function render() {
    if (!report) return;
    const raw = report.raw, effective = report.effective;
    const rows = report.groups[group.value] || [];
    const reasons = Object.entries(raw.reasons || {}).map(([key, count]) => `<li>${escape(key)}：${number(count)}</li>`).join('');
    const costReasons = Object.entries(raw.costReasons || {}).map(([key, count]) => `<li>${escape(key)}：${number(count)}</li>`).join('');
    const costModels = (report.costModels || []).map(model => {
      const a = model.assumptions;
      return `<li>${escape(a.assumption)}（${escape(model.identity.slice(0, 12))}）：名义金额 ${number(a.notionalUsdt, 2)} USDT；单边手续费 ${number(a.feeBpsPerSide, 2)} bps；单边滑点 ${number(a.slippageBpsPerSide, 2)} bps；价差 ${number(a.spreadBps, 2)} bps；资金费成本 ${number(a.fundingCostBps, 2)} bps；模型成本 ${number(a.modelCostUsdt, 4)} USDT。</li>`;
    }).join('');
    result.innerHTML = `
      <p>候选窗口：${escape(date(report.window.from))} — ${escape(date(report.window.to))}（不含结束时刻）<br>结果读取截止：${escape(date(report.window.asOf))}</p>
      <p>新协议观察 ${number(raw.observations)} 条 · 有效窗口 ${number(effective.observations)} 个 · 排除重叠 ${number(report.overlapExcluded)} 条 · 旧协议 ${number(report.legacyRows)} 条</p>
      <p>原始观察：已结算 ${number(raw.resolved)} · 未到期 ${number(raw.notDue)} · 待结算 ${number(raw.pending)} · 未核验 ${number(raw.unverified)} · 非法证据 ${number(raw.invalid)}</p>
      <p>有效窗口到期 ${number(effective.due)} 个 · 已结算 ${number(effective.resolved)} 个 · 到期缺失率 ${rate(effective.dueMissingRate)} · 方向命中率 ${rate(effective.directionHitRate)}</p>
      <p>有效窗口平均方向收益（扣费前）：${percent(effective.meanDirectionReturnPct)} · Brier（越低越好）：${number(effective.brier, 4)} · 50% 基线：${number(effective.brierConstantHalf, 4)} · 有评分样本 ${number(effective.scoredPredictions)}</p>
      <p>登记单元保留率：${rate(report.captureRetentionRate)} · 模拟净收益：${percent(effective.simulatedNetReturnPct)} · 实盘净收益：${number(effective.actualTradeNetReturnPct, 3)}</p>
      <p>模拟净收益成本齐备样本 ${number(effective.simulatedNetSamples)} 条；成本不完整 ${number(effective.simulatedCostMissingSamples)} 条。固定名义金额情景不验证成交、盘口容量或数量精度，不能当作实盘收益。</p>
      <p>已登记尝试 ${number(report.capture?.registeredAttempts)} 次：首次保存 ${number(report.capture?.insertedAttempts)} · 重复 ${number(report.capture?.duplicateAttempts)} · 失败 ${number(report.capture?.failedAttempts)} · 未完成 ${number(report.capture?.unfinishedAttempts)}。登记单元 ${number(report.capture?.registeredUnits)} 个，仍保留 ${number(report.capture?.retainedUnits)} 个。未登记尝试：未知。</p>
      <p class="text-dim">登记启用：${escape(date(report.capture?.recordingStartedAt))}${report.capture?.windowPredatesLedger ? '；本窗口含启用前历史，不能据此核算整个窗口的采集完整率。' : ''}</p>
      ${raw.observations === 0 ? '<p>该窗口没有新协议观察记录。</p>' : ''}
      <div style="overflow-x:auto; max-width:100%;" tabindex="0" aria-label="分组统计表，可横向滚动"><table class="cyber-table"><thead><tr><th>分组</th><th>原始数</th><th>有效窗口</th><th>到期</th><th>结算</th><th>缺失率</th><th>方向命中率</th><th>扣费前收益%</th><th>模拟净收益%（样本）</th><th>MFE%（可用数）</th><th>MAE%（可用数）</th></tr></thead><tbody>${rows.map(row => {
        const m = row.effective;
        return `<tr><td>${escape(Object.hasOwn(labels, row.key) ? labels[row.key] : row.key)}</td><td>${number(row.raw.observations)}</td><td>${number(m.observations)}</td><td>${number(m.due)}</td><td>${number(m.resolved)}</td><td>${rate(m.dueMissingRate)}</td><td>${rate(m.directionHitRate)}</td><td>${number(m.meanDirectionReturnPct, 3)}</td><td>${number(m.simulatedNetReturnPct, 3)}（${number(m.simulatedNetSamples)}）</td><td>${number(m.meanMfePct, 3)}（${number(m.mfeAvailable)}）</td><td>${number(m.meanMaePct, 3)}（${number(m.maeAvailable)}）</td></tr>`;
      }).join('')}</tbody></table></div>
      ${reasons ? `<details><summary>缺失与核验原因</summary><ul>${reasons}</ul></details>` : ''}
      ${costModels || costReasons ? `<details><summary>成本假设与缺失</summary><ul>${costModels}${costReasons}</ul></details>` : ''}
      <p class="text-dim">库中最早记录：${escape(date(report.coverage?.earliestStoredAt))}；最新记录：${escape(date(report.coverage?.latestStoredAt))}。完整读取不证明历史未清理。登记单元保留率不覆盖登记失败或进程中断；重复尝试可能对应窗口外的首次观察。成本和实单归属不足时显示未知，不自动调整阈值。</p>
      <p class="text-dim">有效窗口从报告前置区间开始选取；改变窗口可能改变选择。此报告读取当前结果，不重建过去时点状态。</p>`;
    result.hidden = false;
  }
  group.addEventListener('change', render);
  button.addEventListener('click', async () => {
    const current = ++requestId;
    controller?.abort(); controller = new AbortController();
    report = null; result.innerHTML = ''; result.hidden = true;
    root.setAttribute('aria-busy', 'true'); status.textContent = '正在读取并核验报告…';
    const hours = Number(root.querySelector('[data-forward-window]').value);
    const end = Date.now();
    const params = new URLSearchParams({ from: new Date(end - hours * 3600000).toISOString(), to: new Date(end).toISOString() });
    try {
      const token = sessionStorage.getItem('auth_token');
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const response = await fetch(`/api/scanner/forward-outcome-report?${params}`, { signal: controller.signal, headers, cache: 'no-store' });
      const data = await response.json();
      if (current !== requestId) return;
      if (!response.ok || !data.success) {
        const friendly = response.status === 413 ? '窗口数据超过在线核验上限，请缩短窗口；本次未返回部分统计。'
          : data.message === 'forward_report_busy' ? '报告正在核验，请稍后重新加载。'
          : response.status === 401 || response.status === 403 ? '请登录后重新加载报告。' : `报告读取失败：${data.message || response.status}`;
        throw new Error(friendly);
      }
      if (!data.report?.completeStoredWindow || !data.report.raw || !data.report.effective || !data.report.groups || !data.report.window) throw new Error('报告数据不完整，请重试。');
      report = data.report; render(); status.textContent = '报告已加载；统计仅覆盖已保存的新协议观察。';
    } catch (error) {
      if (current !== requestId) return;
      report = null; result.innerHTML = ''; result.hidden = true;
      status.textContent = error.name === 'AbortError' ? '请求已取消。' : error.message;
    } finally { if (current === requestId) root.removeAttribute('aria-busy'); }
  });
})();
