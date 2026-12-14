/* 本金变动一键联动调参前端模块 */
(() => {
  const card = document.getElementById('capital-scaling-card');
  if (!card) return;

  const els = {
    badge: document.getElementById('cs-status-badge'),
    liveEquity: document.getElementById('cs-live-equity'),
    equitySource: document.getElementById('cs-equity-source'),
    impliedCapital: document.getElementById('cs-implied-capital'),
    driftSub: document.getElementById('cs-drift-sub'),
    midtermNote: document.getElementById('cs-midterm-note'),
    targetInput: document.getElementById('cs-target-capital'),
    slRatioInput: document.getElementById('cs-sl-ratio'),
    mlPctInput: document.getElementById('cs-ml-pct'),
    includeQuant: document.getElementById('cs-include-quant'),
    includeAccount: document.getElementById('cs-include-account'),
    includePortfolio: document.getElementById('cs-include-portfolio'),
    confirmCheck: document.getElementById('cs-confirm-check'),
    banner: document.getElementById('cs-banner'),
    tbody: document.getElementById('cs-diff-tbody'),
    status: document.getElementById('cs-action-status'),
    fillEquityBtn: document.getElementById('cs-fill-equity-btn'),
    refreshBtn: document.getElementById('cs-refresh-btn'),
    applyBtn: document.getElementById('cs-apply-btn'),
  };

  let latestPlan = null;
  let busy = false;
  let previewTimer = null;
  let revision = 0;
  let queuedInput = false;
  let portfolioTouched = false;
  const readOnly = () => document.getElementById('tab-config')?.dataset.configReadonly !== '0';
  const t = key => window.QuantI18n?.t(key) || key;
  const canApply = () => !readOnly() && !busy && latestPlan?.canApply &&
    latestPlan.changedCount > 0 && els.confirmCheck?.checked;

  async function readResult(res) {
    if ([401,403,405].includes(res.status)) throw new Error(t('当前会话不允许此操作，请检查登录状态和编辑权限。'));
    const data = await res.json().catch(() => null);
    if (!data || typeof data.success !== 'boolean') throw new Error(t('未收到有效响应，请刷新配置核对结果。'));
    return data;
  }

  function getAuthToken() {
    try {
      return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
    } catch {
      return '';
    }
  }

  function setStatus(text, tone = '') {
    if (!els.status) return;
    els.status.textContent = text;
    els.status.classList.toggle('is-error', tone === 'error');
    els.status.classList.toggle('is-ok', tone === 'ok');
  }

  function fmtUsdt(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '--';
    return Math.abs(n - Math.round(n)) < 1e-6 ? `${Math.round(n)}` : n.toFixed(2).replace(/\.?0+$/, '');
  }

  function sourceLabel(src) {
    if (src === 'exchange') return '交易所实时读取';
    if (src === 'coordinator') return '风控协调器实时快照';
    if (src === 'history') return '最近账户记录';
    return '暂不可用';
  }

  function updateApplyState() {
    if (!els.applyBtn) return;
    if (els.confirmCheck) {
      els.confirmCheck.disabled = readOnly() || busy || !latestPlan?.canApply || !latestPlan.changedCount;
      if (readOnly()) els.confirmCheck.checked = false;
    }
    els.applyBtn.disabled = !canApply();
    const hint = document.getElementById('cs-readonly-note');
    if (hint) hint.hidden = !readOnly();
  }

  function renderPlan(data, preserveTargetInput = false) {
    const plan = data?.plan;
    if (!plan) return;
    latestPlan = plan;

    if (els.liveEquity) els.liveEquity.textContent = plan.liveEquityUsdt > 0 ? `${plan.liveEquityUsdt.toFixed(2)} USDT` : '--';
    if (els.equitySource) els.equitySource.textContent = sourceLabel(data.equitySource);
    if (els.impliedCapital) els.impliedCapital.textContent = plan.impliedCapitalUsdt > 0 ? `${fmtUsdt(plan.impliedCapitalUsdt)} USDT` : '--';

    const driftSign = plan.driftPercent > 0 ? '+' : '';
    if (els.driftSub) {
      els.driftSub.textContent = plan.impliedCapitalUsdt > 0
        ? `相对实时权益偏离 ${driftSign}${plan.driftPercent.toFixed(1)}%`
        : '按当前 15m 单笔止损反推';
    }
    if (els.midtermNote) {
      const est4hRisk = plan.liveEquityUsdt > 0 ? (plan.liveEquityUsdt * 0.01).toFixed(2) : '--';
      els.midtermNote.textContent = `单笔 1% ≈ ${est4hRisk} U`;
    }

    card.classList.toggle('cs-needs-attention', Boolean(plan.needsAttention));
    if (els.badge) {
      els.badge.classList.remove('is-ok', 'is-warn', 'is-danger');
      if (!plan.canApply) {
        els.badge.textContent = '存在风控拦截 · 暂不可应用';
        els.badge.classList.add('is-danger');
      } else if (plan.needsAttention) {
        els.badge.textContent = `检测到本金偏离 ${driftSign}${plan.driftPercent.toFixed(1)}% · 建议联动同步`;
        els.badge.classList.add('is-warn');
      } else {
        els.badge.textContent = '已匹配当前本金档位';
        els.badge.classList.add('is-ok');
      }
    }

    if (!preserveTargetInput && els.targetInput) {
      els.targetInput.value = String(plan.targetCapitalUsdt || '');
    }

    if (els.banner) {
      const messages = [];
      let isError = false;
      if (plan.blockReason) {
        messages.push(`安全拦截：${plan.blockReason}`);
        isError = true;
      }
      if (Array.isArray(plan.warnings)) {
        for (const w of plan.warnings) messages.push(`提示：${w}`);
      }
      if (messages.length) {
        els.banner.textContent = messages.join(' ｜ ');
        els.banner.classList.toggle('is-error', isError);
        els.banner.hidden = false;
      } else {
        els.banner.hidden = true;
        els.banner.textContent = '';
      }
    }

    if (els.tbody) {
      els.tbody.textContent = '';
      for (const item of plan.changes || []) {
        const tr = document.createElement('tr');
        if (item.changed) tr.className = 'is-changed';

        const tdGroup = document.createElement('td');
        tdGroup.dataset.label = '分组';
        const tag = document.createElement('span');
        tag.className = `cs-group-tag ${item.group === 'quant' ? 'is-quant' : item.group === 'portfolio' ? 'is-portfolio' : 'is-account'}`;
        tag.textContent = item.group === 'quant' ? '15m 量化' : item.group === 'portfolio' ? '组合 AI' : '账户风控';
        tdGroup.append(tag);

        const tdName = document.createElement('td');
        tdName.dataset.label = '参数项';
        tdName.textContent = item.label;

        const tdCur = document.createElement('td');
        tdCur.dataset.label = '当前值';
        tdCur.className = 'cs-num';
        tdCur.textContent = `${fmtUsdt(item.current)} ${item.unit}`;

        const tdProp = document.createElement('td');
        tdProp.dataset.label = '联动建议值';
        tdProp.className = 'cs-num cs-proposed';
        tdProp.append(document.createTextNode(`${fmtUsdt(item.proposed)} ${item.unit}`));
        if (!item.changed) {
          const muted = document.createElement('span');
          muted.className = 'cs-unchanged';
          muted.textContent = '（不变）';
          tdProp.append(muted);
        }

        tr.append(tdGroup, tdName, tdCur, tdProp);
        els.tbody.append(tr);
      }
    }

    if (!plan.canApply) {
      setStatus(plan.blockReason || '当前方案未通过校验', 'error');
    } else if (plan.changedCount === 0) {
      setStatus(`当前参数已与 ${fmtUsdt(plan.targetCapitalUsdt)} USDT 基准完全一致，无需重复应用`, 'ok');
    } else {
      setStatus(`预览已更新：共 ${plan.changedCount} 项参数待联动更新（不改动 V0 入场阈值与 USDT 划转锚点）`);
    }
    updateApplyState();
  }

  async function loadPreview(options = {}) {
    if (busy) {
      if (options.useInput || options.refresh) queuedInput = true;
      return;
    }
    const requested = ++revision;
    latestPlan = null;
    if (els.confirmCheck) els.confirmCheck.checked = false;
    updateApplyState();
    const token = getAuthToken();
    if (!token) {
      if (els.badge) {
        els.badge.classList.remove('is-ok', 'is-warn', 'is-danger');
        els.badge.textContent = '待登录读取';
      }
      setStatus('登录后将自动读取实时权益并计算联动方案');
      return;
    }
    busy = true;
    updateApplyState();
    if (els.refreshBtn) els.refreshBtn.disabled = true;
    try {
      const params = new URLSearchParams();
      if (options.refresh) params.set('refresh', '1');
      if (options.useInput && els.targetInput && els.targetInput.value.trim() !== '') {
        params.set('targetCapitalUsdt', els.targetInput.value.trim());
      }
      if (els.includeQuant) params.set('includeQuantBudget', String(els.includeQuant.checked));
      if (els.includeAccount) params.set('includeAccountRisk', String(els.includeAccount.checked));
      if (els.includePortfolio && (portfolioTouched || options.useInput)) {
        params.set('includePortfolioBudget', String(els.includePortfolio.checked));
      }
      if (els.slRatioInput && els.slRatioInput.value.trim() !== '') {
        const pct = Number(els.slRatioInput.value);
        if (Number.isFinite(pct) && pct > 0) params.set('accountStopLossRatio', String(pct / 100));
      }
      if (els.mlPctInput && els.mlPctInput.value.trim() !== '') {
        const pct = Number(els.mlPctInput.value);
        if (Number.isFinite(pct) && pct > 0) params.set('accountMaxLossPct', String(pct / 100));
      }

      const res = await fetch(`/api/config/capital-scaling/preview?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readResult(res);
      if (requested !== revision) return;
      if (!res.ok || !data.success || !data.plan) throw new Error(data.message || '读取本金联动预览失败');
      if (els.includePortfolio && !portfolioTouched && typeof data.plan.includePortfolioBudget === 'boolean') {
        els.includePortfolio.checked = data.plan.includePortfolioBudget;
      }
      renderPlan(data, Boolean(options.useInput));
    } catch (err) {
      setStatus(`预览失败：${err.message || err}`, 'error');
    } finally {
      busy = false;
      if (els.refreshBtn) els.refreshBtn.disabled = false;
      if (queuedInput) { queuedInput = false; schedulePreview(); }
      updateApplyState();
    }
  }

  function schedulePreview() {
    revision++;
    latestPlan = null;
    updateApplyState();
    if (els.confirmCheck) els.confirmCheck.checked = false;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { void loadPreview({ useInput: true }); }, 220);
  }

  async function applyScaling() {
    if (!canApply()) return;
    const token = getAuthToken();
    if (!token) {
      setStatus('请先登录后再执行一键应用', 'error');
      window.monitor?.showToast?.('本金联动', '请先登录管理员账户', 'error');
      return;
    }
    busy = true;
    updateApplyState();
    setStatus('正在核验实时权益并同步更新 15m 量化与账户风控参数…');
    try {
      const slPct = Number(els.slRatioInput?.value || 82);
      const mlPct = Number(els.mlPctInput?.value || 15);
      const body = {
        targetCapitalUsdt: Number(els.targetInput?.value || latestPlan.targetCapitalUsdt),
        includeQuantBudget: els.includeQuant ? els.includeQuant.checked : true,
        includeAccountRisk: els.includeAccount ? els.includeAccount.checked : true,
        includePortfolioBudget: els.includePortfolio ? els.includePortfolio.checked : false,
        accountStopLossRatio: Number.isFinite(slPct) ? slPct / 100 : 0.82,
        accountMaxLossPct: Number.isFinite(mlPct) ? mlPct / 100 : 0.15,
      };
      const res = await fetch('/api/config/capital-scaling/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const data = await readResult(res);
      if (!res.ok || !data.success || !data.plan) {
        if (data?.plan) renderPlan({ plan: data.plan, equitySource: 'exchange' }, true);
        throw new Error(data.message || '一键应用失败');
      }
      if (els.confirmCheck) els.confirmCheck.checked = false;
      renderPlan({ plan: data.plan, equitySource: 'exchange' }, true);
      setStatus(data.message || '联动参数已应用生效', 'ok');
      window.monitor?.showToast?.('本金联动', data.message || '参数已一键同步生效', 'success');
      // 同步刷新配置页表单与量化页表单
      try { await window.monitor?.loadConfig?.(); } catch {}
      try { window.dispatchEvent(new CustomEvent('quant:config-updated', { detail: { revision: data.quantRevision } })); } catch {}
    } catch (err) {
      setStatus(`应用失败：${err.message || err}`, 'error');
      window.monitor?.showToast?.('本金联动', err.message || '应用失败', 'error');
    } finally {
      busy = false;
      if (els.confirmCheck) els.confirmCheck.checked = false;
      if (queuedInput) { queuedInput = false; schedulePreview(); }
      updateApplyState();
    }
  }

  window.addEventListener('quant:config-readonly-change', updateApplyState);
  updateApplyState();
  els.targetInput?.addEventListener('input', schedulePreview);
  els.slRatioInput?.addEventListener('input', schedulePreview);
  els.mlPctInput?.addEventListener('input', schedulePreview);
  els.includeQuant?.addEventListener('change', schedulePreview);
  els.includeAccount?.addEventListener('change', schedulePreview);
  els.includePortfolio?.addEventListener('change', () => { portfolioTouched = true; schedulePreview(); });
  els.confirmCheck?.addEventListener('change', updateApplyState);

  els.fillEquityBtn?.addEventListener('click', () => {
    if (latestPlan && latestPlan.liveEquityUsdt > 0 && els.targetInput) {
      els.targetInput.value = String(Math.max(20, Math.round(latestPlan.liveEquityUsdt / 5) * 5));
      if (els.confirmCheck) els.confirmCheck.checked = false;
      void loadPreview({ useInput: true, refresh: true });
    }
  });

  els.refreshBtn?.addEventListener('click', () => {
    if (els.confirmCheck) els.confirmCheck.checked = false;
    void loadPreview({ refresh: true, useInput: false });
  });

  els.applyBtn?.addEventListener('click', () => { void applyScaling(); });

  // 当切到配置页、切回账户与风控底线、完成登录解锁或页面初始化时自动拉取预览
  document.querySelectorAll('[data-tab="tab-config"], [data-tab="tab-account-risk"]').forEach((btn) => {
    btn.addEventListener('click', () => { void loadPreview({ refresh: false, useInput: false }); });
  });
  if (typeof MutationObserver !== 'undefined' && document.body) {
    const authObserver = new MutationObserver(() => {
      if (!document.body.hasAttribute('data-auth-locked') && getAuthToken() && !latestPlan) {
        void loadPreview({ refresh: false, useInput: false });
      }
    });
    authObserver.observe(document.body, { attributes: true, attributeFilter: ['data-auth-locked'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void loadPreview(); });
  } else {
    void loadPreview();
  }

  window.CapitalScaling = { refresh: () => loadPreview({ refresh: true, useInput: false }) };
})();
