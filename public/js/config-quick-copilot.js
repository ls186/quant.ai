/* 快捷设置、跨分类搜索筛选、确定性体检与 AI 配置副驾驶前端模块 */
(() => {
  'use strict';

  const root = document.getElementById('tab-config');
  if (!root) return;

  const DEFAULT_PHRASE = '确认应用配置变更';
  const EXAMPLES = {
    propose: [
      '最近行情震荡剧烈，帮我收紧 15m 过滤门槛、开启 TP1 保本和震荡收紧止盈，不动 4H 策略',
      '把系统切到偏保守的双量化配置：杠杆降到 3x、最大持仓 3、关闭 AI 抢槽',
      '允许 AI 协同运行 1 个槽位（上限 3x），并开启超预算自动降杠杆',
    ],
    diagnose: [
      '全面体检当前配置并结合近 7 天交易拦截情况给出 3 条可执行优化建议',
      '重点排查是否存在互相冲突或尚未生效的保护开关',
    ],
    locate: [
      '怎么防止震荡市假突破反复被打止损？',
      '盈利单经常回吐怎么开启保本和收紧止盈？',
      '怎么控制 AI 循环和 15m 量化抢占持仓名额？',
    ],
  };

  const els = {
    searchInput: document.getElementById('config-global-search'),
    searchClear: document.getElementById('config-global-search-clear'),
    searchMeta: document.getElementById('config-search-meta'),
    searchResults: document.getElementById('config-search-results'),
    filterChips: Array.from(document.querySelectorAll('#config-search-bar [data-cfg-filter]')),
    refreshBtn: document.getElementById('qs-refresh-btn'),
    jumpCapitalBtn: document.getElementById('qs-jump-capital-btn'),
    enginePills: document.getElementById('qs-engine-pills'),
    featuredGrid: document.getElementById('qs-featured-grid'),
    featuredStatus: document.getElementById('qs-featured-status'),
    featuredResetBtn: document.getElementById('qs-featured-reset-btn'),
    featuredPreviewBtn: document.getElementById('qs-featured-preview-btn'),
    presetsGrid: document.getElementById('qs-presets-grid'),
    healthBadge: document.getElementById('qs-health-badge'),
    healthList: document.getElementById('qs-health-list'),
    snapshotList: document.getElementById('qs-snapshot-list'),
    copilotBadge: document.getElementById('qs-copilot-model-badge'),
    copilotModes: Array.from(document.querySelectorAll('#tab-quick-setup [data-copilot-mode]')),
    copilotExamples: document.getElementById('qs-copilot-examples'),
    copilotInput: document.getElementById('qs-copilot-input'),
    copilotStatus: document.getElementById('qs-copilot-status'),
    copilotRunBtn: document.getElementById('qs-copilot-run-btn'),
    copilotOutput: document.getElementById('qs-copilot-output'),
    modal: document.getElementById('config-quick-preview-modal'),
    modalTitle: document.getElementById('qs-preview-title'),
    modalMeta: document.getElementById('qs-preview-meta'),
    modalWarnings: document.getElementById('qs-preview-warnings'),
    modalList: document.getElementById('qs-preview-list'),
    modalPhraseWrap: document.getElementById('qs-preview-phrase-wrap'),
    modalPhraseTarget: document.getElementById('qs-preview-phrase-target'),
    modalPhraseInput: document.getElementById('qs-preview-phrase-input'),
    modalError: document.getElementById('qs-preview-error'),
    modalCancel: document.getElementById('qs-preview-cancel'),
    modalConfirm: document.getElementById('qs-preview-confirm'),
  };

  let overview = null;
  let loadingOverview = false;
  let copilotMode = 'propose';
  let copilotBusy = false;
  let activeFilter = 'all';
  const featuredControls = new Map();
  let pendingModalState = null;

  const getToken = () => {
    try {
      return sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token') || '';
    } catch {
      return '';
    }
  };
  const isReadOnly = () => root.dataset.configReadonly !== '0';

  const make = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  async function apiFetch(path, options = {}) {
    const token = getToken();
    if (!token) throw new Error('请先登录后操作');
    const res = await fetch(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      throw new Error(data?.message || `请求失败 (${res.status})`);
    }
    return data;
  }

  function getTabLabel(tabId) {
    const btn = document.querySelector(`#config-categories .tab-btn[data-tab="${tabId}"]`);
    return btn ? btn.textContent.trim() : tabId;
  }

  function flashElement(target) {
    if (!target) return;
    target.classList.remove('cfg-locate-flash');
    void target.offsetWidth;
    target.classList.add('cfg-locate-flash');
    setTimeout(() => target.classList.remove('cfg-locate-flash'), 2200);
  }

  function openAndFocusConfigField(tabId, keyOrEl) {
    const tabBtn = document.querySelector(`#config-categories .tab-btn[data-tab="${tabId}"]`);
    if (tabBtn) tabBtn.click();
    requestAnimationFrame(() => {
      let target = keyOrEl instanceof HTMLElement ? keyOrEl : null;
      if (!target && typeof keyOrEl === 'string' && keyOrEl) {
        target =
          document.getElementById(`advanced-${keyOrEl}`) ||
          document.getElementById(`cfg-${keyOrEl}`) ||
          document.getElementById(keyOrEl) ||
          document.querySelector(`[data-quick-key="${keyOrEl}"]`);
      }
      if (!target) return;
      let parent = target.parentElement;
      while (parent && parent !== root) {
        if (parent.tagName === 'DETAILS') parent.open = true;
        parent = parent.parentElement;
      }
      const box = target.closest('label.cfg-item, .cs-card, .config-field-section') || target;
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashElement(box);
      if (target.focus && !target.disabled) {
        try { target.focus({ preventScroll: true }); } catch {}
      }
    });
  }

  /* ================= 1. 跨分类全局搜索与状态筛选 ================= */
  function collectSearchIndex() {
    const items = [];
    const panes = root.querySelectorAll('.tab-panes > .tab-pane');
    for (const pane of panes) {
      if (!pane.id || pane.id === 'tab-quick-setup' || pane.id === 'tab-intelligent-backtest') continue;
      const tabLabel = getTabLabel(pane.id);
      const labels = pane.querySelectorAll('label.cfg-item');
      for (const label of labels) {
        if (label.closest('[hidden]')) continue;
        const control = label.querySelector('input, select, textarea');
        const titleEl = label.querySelector('.stat-label');
        const name = (titleEl?.textContent || label.textContent || '').trim().replace(/\s+/g, ' ');
        if (!name) continue;
        const rawId = control?.id || '';
        const key = rawId.replace(/^(advanced-|cfg-|dp-)/, '');
        const help = (label.getAttribute('title') || '').trim();
        const haystack = `${name} ${key} ${help} ${tabLabel}`.toLowerCase();
        items.push({ paneId: pane.id, tabLabel, name, key, help, label, control, haystack });
      }
    }
    return items;
  }

  function renderSearchResults() {
    if (!els.searchInput || !els.searchResults) return;
    const query = els.searchInput.value.trim().toLowerCase();
    if (els.searchClear) els.searchClear.hidden = !query;
    if (!query) {
      els.searchResults.hidden = true;
      els.searchResults.replaceChildren();
      if (activeFilter === 'all' && els.searchMeta) els.searchMeta.textContent = '';
      return;
    }
    const tokens = query.split(/\s+/).filter(Boolean);
    const matches = collectSearchIndex().filter(item => tokens.every(tok => item.haystack.includes(tok)));
    els.searchResults.replaceChildren();
    if (els.searchMeta) els.searchMeta.textContent = `找到 ${matches.length} 项匹配参数`;
    if (!matches.length) {
      const empty = make('div', 'cfg-search-empty', '未找到直接匹配的参数，可切换到「快捷设置与 AI 助手 → 语义找参数」让 AI 定位。');
      els.searchResults.append(empty);
      els.searchResults.hidden = false;
      return;
    }
    for (const match of matches.slice(0, 30)) {
      const btn = make('button', 'cfg-search-hit');
      btn.type = 'button';
      const main = make('span', 'cfg-search-hit-main');
      main.append(make('span', '', match.name));
      if (match.key) {
        const k = make('span', 'cfg-search-hit-key', match.key);
        k.setAttribute('translate', 'no');
        main.append(k);
      }
      const badge = make('span', 'cfg-search-hit-tab', match.tabLabel);
      btn.append(main, badge);
      btn.addEventListener('click', () => {
        els.searchResults.hidden = true;
        openAndFocusConfigField(match.paneId, match.control || match.label);
      });
      els.searchResults.append(btn);
    }
    els.searchResults.hidden = false;
  }

  function applyStatusFilter(mode) {
    activeFilter = mode;
    for (const chip of els.filterChips) {
      chip.classList.toggle('active', chip.dataset.cfgFilter === mode);
    }
    const sections = root.querySelectorAll('details.advanced-settings-section');
    let matchedCount = 0;
    for (const sec of sections) {
      const stateText = sec.querySelector('.advanced-section-state')?.textContent || '';
      const isDirty = /未保存|unsaved/i.test(stateText);
      const isPending = /待重启|待线上重载|pending/i.test(stateText);
      if (mode === 'all') {
        sec.hidden = false;
        matchedCount++;
      } else if (mode === 'dirty') {
        sec.hidden = !isDirty;
        if (isDirty) { sec.open = true; matchedCount++; }
      } else if (mode === 'pending') {
        sec.hidden = !isPending;
        if (isPending) { sec.open = true; matchedCount++; }
      }
    }
    if (els.searchMeta) {
      if (mode === 'all') els.searchMeta.textContent = '';
      else if (mode === 'dirty') els.searchMeta.textContent = `当前有 ${matchedCount} 个高级配置组存在未保存改动`;
      else if (mode === 'pending') els.searchMeta.textContent = `当前有 ${matchedCount} 个高级配置组存在待重载或待重启项`;
    }
  }

  if (els.searchInput) {
    els.searchInput.addEventListener('input', renderSearchResults);
    els.searchInput.addEventListener('focus', () => {
      if (els.searchInput.value.trim()) renderSearchResults();
    });
  }
  if (els.searchClear) {
    els.searchClear.addEventListener('click', () => {
      if (els.searchInput) els.searchInput.value = '';
      renderSearchResults();
      els.searchInput?.focus();
    });
  }
  document.addEventListener('click', (ev) => {
    if (!els.searchResults || els.searchResults.hidden) return;
    if (!ev.target.closest('#config-search-bar')) els.searchResults.hidden = true;
  });
  for (const chip of els.filterChips) {
    chip.addEventListener('click', () => applyStatusFilter(chip.dataset.cfgFilter || 'all'));
  }

  /* ================= 2. 快捷设置首屏渲染 ================= */
  function safetyModeLabel(mode) {
    if (mode === 'pause_new_positions') return '暂停新开仓';
    if (mode === 'close_only') return '仅允许平仓';
    return '正常模式';
  }

  function renderEnginePills(data) {
    if (!els.enginePills) return;
    els.enginePills.replaceChildren();
    const eng = data.engines || {};
    const ctx = data.runtimeContext || {};
    const pills = [
      {
        label: '安全模式',
        value: safetyModeLabel(eng.safetyMode),
        tone: eng.safetyMode === 'normal' ? 'ok' : 'warn',
      },
      {
        label: '15m 量化',
        value: eng.quant15mEnabled ? `开启 (${eng.quant15mExecution})` : '已关闭',
        tone: eng.quant15mEnabled ? 'ok' : '',
      },
      {
        label: '4H 趋势',
        value: eng.midterm4hEnabled ? '运行中' : '已关闭',
        tone: eng.midterm4hEnabled ? 'ok' : '',
      },
      {
        label: 'AI 槽位上限',
        value: `${eng.aiLoopMaxPositions ?? 0}`,
        tone: '',
      },
      {
        label: '当前活跃持仓',
        value: `${ctx.activePositions ?? 0} 笔`,
        tone: '',
      },
    ];
    if (ctx.accountHaltReason) {
      pills.unshift({ label: '账户熔断', value: ctx.accountHaltReason, tone: 'error' });
    }
    for (const p of pills) {
      const node = make('span', 'qs-pill');
      if (p.tone) node.dataset.tone = p.tone;
      node.append(make('span', '', `${p.label}：`), make('strong', '', p.value));
      els.enginePills.append(node);
    }
  }

  function collectFeaturedDirtyUpdates() {
    const updates = {};
    for (const [key, item] of featuredControls.entries()) {
      const val = String(item.control.value);
      if (val !== item.saved) updates[key] = val;
    }
    return updates;
  }

  function refreshFeaturedFooter() {
    const dirty = Object.keys(collectFeaturedDirtyUpdates()).length;
    if (els.featuredResetBtn) els.featuredResetBtn.disabled = dirty === 0;
    if (els.featuredPreviewBtn) els.featuredPreviewBtn.disabled = dirty === 0;
    if (els.featuredStatus) {
      els.featuredStatus.textContent = dirty > 0
        ? `已修改 ${dirty} 项高频参数，点击右侧预览差异后确认应用`
        : '所有高频参数与当前线上生效值一致';
    }
  }

  function renderFeaturedFields(data) {
    if (!els.featuredGrid) return;
    els.featuredGrid.replaceChildren();
    featuredControls.clear();
    const values = data.values || {};
    for (const field of data.featuredFields || []) {
      const label = make('label', 'cfg-item');
      label.title = `${field.help} 配置键：${field.key}`;
      const caption = make('span', 'stat-label', field.label);
      let control;
      if (field.type === 'select' || field.type === 'boolean') {
        control = make('select', 'cyber-input');
        const opts = field.type === 'boolean' ? ['true', 'false'] : (field.options || []);
        for (const optVal of opts) {
          const opt = make('option', '', field.optionLabels?.[optVal] || (optVal === 'true' ? '开启' : optVal === 'false' ? '关闭' : optVal));
          opt.value = optVal;
          control.append(opt);
        }
      } else {
        control = make('input', 'cyber-input');
        control.type = field.type === 'number' ? 'number' : 'text';
        if (field.type === 'number') {
          if (field.min !== undefined) control.min = String(field.min);
          if (field.max !== undefined) control.max = String(field.max);
          control.step = field.integer ? '1' : 'any';
        }
      }
      control.dataset.readonlyExempt = '1';
      control.dataset.quickKey = field.key;
      const saved = String(values[field.key] ?? field.defaultValue);
      control.value = saved;
      control.addEventListener('input', refreshFeaturedFooter);
      control.addEventListener('change', refreshFeaturedFooter);
      const small = make('small', 'advanced-setting-effect', field.effect === 'restart' ? '保存后需重启生效' : '应用后立即生效');
      label.append(caption, control, small);
      els.featuredGrid.append(label);
      featuredControls.set(field.key, { control, saved, field });
    }
    refreshFeaturedFooter();
  }

  function renderPresets(data) {
    if (!els.presetsGrid) return;
    els.presetsGrid.replaceChildren();
    for (const preset of data.presets || []) {
      const card = make('div', 'qs-preset-card');
      card.dataset.tone = preset.tone || 'steady';
      const top = make('div');
      const head = make('div', 'qs-preset-head');
      head.append(make('span', 'qs-preset-name', preset.name), make('span', 'qs-badge', preset.badge));
      top.append(head, make('p', 'qs-preset-desc', preset.description));
      const foot = make('div', 'qs-preset-foot');
      const count = Object.keys(preset.updates || {}).length;
      foot.append(make('span', 'text-dim', `涵盖 ${count} 项参数`));
      const btn = make('button', 'cyber-btn', '预览差异');
      btn.type = 'button';
      btn.dataset.readonlyExempt = '1';
      btn.addEventListener('click', () => openPreviewForUpdates(preset.updates, {
        title: `场景预设预览：${preset.name}`,
        source: 'preset',
        summary: `应用场景预设：${preset.name}`,
      }));
      foot.append(btn);
      card.append(top, foot);
      els.presetsGrid.append(card);
    }
  }

  function renderHealth(data) {
    if (!els.healthList) return;
    els.healthList.replaceChildren();
    const findings = Array.isArray(data.findings) ? data.findings : [];
    const errors = findings.filter(f => f.severity === 'error').length;
    const warns = findings.filter(f => f.severity === 'warn').length;
    if (els.healthBadge) {
      els.healthBadge.textContent = errors ? `${errors} 项冲突` : warns ? `${warns} 项提醒` : '体检通过';
      els.healthBadge.dataset.tone = errors ? 'error' : warns ? 'warn' : 'ok';
    }
    if (!findings.length) {
      els.healthList.append(make('p', 'qs-empty-note', '未发现参数冲突、保护缺口或显著本金漂移。'));
      return;
    }
    for (const item of findings) {
      const box = make('div', 'qs-health-item');
      box.dataset.severity = item.severity;
      const head = make('div', 'qs-item-head');
      const sevLabel = item.severity === 'error' ? '高优先' : item.severity === 'warn' ? '建议关注' : '提示';
      const sevBadge = make('span', 'qs-badge', sevLabel);
      sevBadge.dataset.tone = item.severity === 'error' ? 'error' : item.severity === 'warn' ? 'warn' : '';
      head.append(make('span', 'qs-item-title', item.title), sevBadge);
      box.append(head, make('p', 'qs-item-detail', item.detail));
      const actions = make('div', 'qs-item-actions');
      if (item.tab && item.tab !== 'tab-quick-setup') {
        const go = make('button', 'cyber-btn', '定位参数');
        go.type = 'button';
        go.dataset.readonlyExempt = '1';
        go.addEventListener('click', () => openAndFocusConfigField(item.tab, item.targetKey || ''));
        actions.append(go);
      }
      if (item.suggestedUpdates && Object.keys(item.suggestedUpdates).length) {
        const fix = make('button', 'cyber-btn config-save-action', '一键修复草案');
        fix.type = 'button';
        fix.dataset.readonlyExempt = '1';
        fix.addEventListener('click', () => openPreviewForUpdates(item.suggestedUpdates, {
          title: `体检修复预览：${item.title}`,
          source: 'health_fix',
          summary: `配置体检修复：${item.title}`,
        }));
        actions.append(fix);
      }
      if (actions.childNodes.length) box.append(actions);
      els.healthList.append(box);
    }
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (!iso || !Number.isFinite(d.getTime())) return '—';
    return new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(d);
  }

  function renderSnapshots(data) {
    if (!els.snapshotList) return;
    els.snapshotList.replaceChildren();
    const list = Array.isArray(data.snapshots) ? data.snapshots : [];
    if (!list.length) {
      els.snapshotList.append(make('p', 'qs-empty-note', '暂无快捷配置变更记录；首次应用预设或 AI 草案后将自动保留回滚快照。'));
      return;
    }
    for (const snap of list.slice(0, 6)) {
      const box = make('div', 'qs-snapshot-item');
      const head = make('div', 'qs-item-head');
      head.append(make('span', 'qs-item-title', snap.summary), make('span', 'text-dim', formatTime(snap.createdAt)));
      box.append(head, make('p', 'qs-item-detail', `共改动 ${snap.changedCount} 项参数 · 来源：${snap.source}`));
      const actions = make('div', 'qs-item-actions');
      const btn = make('button', 'cyber-btn', '预览并回滚');
      btn.type = 'button';
      btn.dataset.readonlyExempt = '1';
      btn.addEventListener('click', () => openPreviewForUpdates(snap.previousValues, {
        title: `回滚快照预览：${snap.summary}`,
        source: 'rollback',
        snapshotId: snap.id,
        summary: `回滚快照：${snap.summary}`,
      }));
      actions.append(btn);
      box.append(actions);
      els.snapshotList.append(box);
    }
  }

  function renderCopilotHeader(data) {
    if (!els.copilotBadge) return;
    const cp = data.copilot || {};
    els.copilotBadge.textContent = cp.configured ? `当前模型：${cp.modelName}` : '未配置模型密钥';
    els.copilotBadge.dataset.tone = cp.configured ? 'ok' : 'warn';
  }

  async function loadOverview(silent = false) {
    if (loadingOverview || !getToken()) return;
    loadingOverview = true;
    try {
      const data = await apiFetch('/api/config/quick/overview');
      overview = data;
      renderEnginePills(data);
      renderFeaturedFields(data);
      renderPresets(data);
      renderHealth(data);
      renderSnapshots(data);
      renderCopilotHeader(data);
    } catch (error) {
      if (!silent && els.featuredStatus) els.featuredStatus.textContent = `加载快捷配置失败：${error.message}`;
    } finally {
      loadingOverview = false;
    }
  }

  /* ================= 3. 统一 Diff 预览与确认应用弹窗 ================= */
  function riskLabel(risk) {
    if (risk === 'tighten') return '收紧风控';
    if (risk === 'loosen') return '放宽风险';
    return '中性调优';
  }
  function effectLabel(effect) {
    if (effect === 'restart') return '需重启生效';
    if (effect === 'reload') return '在线重载生效';
    return '立即生效';
  }

  function closePreviewModal() {
    if (!els.modal) return;
    els.modal.classList.remove('active');
    els.modal.style.display = 'none';
    pendingModalState = null;
  }

  function syncModalSelectionState() {
    if (!pendingModalState || !els.modalList) return;
    const checkedKeys = new Set(
      Array.from(els.modalList.querySelectorAll('input[type="checkbox"]:checked')).map(el => el.dataset.diffKey),
    );
    const selected = pendingModalState.preview.changes.filter(c => checkedKeys.has(c.key));
    const hasLoosen = selected.some(c => c.riskDirection === 'loosen');
    if (els.modalPhraseWrap) els.modalPhraseWrap.hidden = !hasLoosen;
    if (!hasLoosen && els.modalPhraseInput) els.modalPhraseInput.value = '';
    if (els.modalConfirm) els.modalConfirm.disabled = selected.length === 0;
  }

  function showPreviewModal(preview, meta) {
    if (!els.modal || !els.modalList) return;
    pendingModalState = { preview, meta };
    if (els.modalTitle) els.modalTitle.textContent = meta.title || '配置变更差异预览';
    if (els.modalError) { els.modalError.hidden = true; els.modalError.textContent = ''; }
    if (els.modalPhraseTarget) els.modalPhraseTarget.textContent = preview.confirmPhrase || DEFAULT_PHRASE;
    if (els.modalPhraseInput) {
      els.modalPhraseInput.value = '';
      els.modalPhraseInput.placeholder = `输入确认短语：${preview.confirmPhrase || DEFAULT_PHRASE}`;
    }

    if (els.modalMeta) {
      els.modalMeta.textContent = preview.changedCount > 0
        ? `共 ${preview.changedCount} 项变更（收紧 ${preview.tightenCount} / 中性 ${preview.neutralCount} / 放宽 ${preview.loosenCount}）。取消勾选可跳过单项，应用前自动保留回滚快照。`
        : '所有参数均与当前值一致，无需变更。';
    }

    if (els.modalWarnings) {
      const warns = preview.warnings || [];
      els.modalWarnings.hidden = !warns.length;
      els.modalWarnings.textContent = warns.join('；');
    }

    els.modalList.replaceChildren();
    for (const item of preview.changes || []) {
      const row = make('label', 'qs-diff-row');
      const cb = make('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.diffKey = item.key;
      cb.dataset.readonlyExempt = '1';
      cb.addEventListener('change', syncModalSelectionState);

      const body = make('div', 'qs-diff-body');
      const top = make('div', 'qs-diff-top');
      top.append(make('span', 'qs-diff-label', item.label));
      const keySpan = make('span', 'qs-diff-key', item.key);
      keySpan.setAttribute('translate', 'no');
      const riskSpan = make('span', 'qs-risk-tag', riskLabel(item.riskDirection));
      riskSpan.dataset.risk = item.riskDirection;
      const effSpan = make('span', 'qs-effect-tag', effectLabel(item.effect));
      top.append(keySpan, riskSpan, effSpan);

      const vals = make('div', 'qs-diff-vals');
      const curSpan = make('span', '', item.currentValue);
      curSpan.setAttribute('translate', 'no');
      const arrow = make('span', 'qs-arrow', '→');
      const nextSpan = make('span', '', item.proposedValue);
      nextSpan.setAttribute('translate', 'no');
      vals.append(curSpan, arrow, nextSpan);
      body.append(top, vals);
      if (item.reason) body.append(make('div', 'qs-diff-reason', item.reason));
      row.append(cb, body);
      els.modalList.append(row);
    }

    syncModalSelectionState();
    els.modal.style.display = 'flex';
    els.modal.classList.add('active');
  }

  async function openPreviewForUpdates(updates, meta) {
    try {
      const data = await apiFetch('/api/config/quick/preview', {
        method: 'POST',
        body: JSON.stringify({ updates, reasons: meta.reasons }),
      });
      if (!data.preview?.changedCount) {
        window.monitor?.showToast?.('快捷配置', '所有参数均与当前值一致，无需变更', 'info');
        return;
      }
      showPreviewModal(data.preview, meta);
    } catch (error) {
      window.monitor?.showToast?.('快捷配置', error.message, 'error');
    }
  }

  if (els.modalCancel) els.modalCancel.addEventListener('click', closePreviewModal);
  if (els.modal) {
    els.modal.addEventListener('click', (ev) => {
      if (ev.target === els.modal) closePreviewModal();
    });
  }
  if (els.modalConfirm) {
    els.modalConfirm.addEventListener('click', async () => {
      if (!pendingModalState || !els.modalList) return;
      if (isReadOnly()) {
        if (els.modalError) {
          els.modalError.textContent = '当前配置页处于只读模式，请先点击顶部「编辑」按钮解锁后再应用变更。';
          els.modalError.hidden = false;
        }
        return;
      }
      const checkedKeys = new Set(
        Array.from(els.modalList.querySelectorAll('input[type="checkbox"]:checked')).map(el => el.dataset.diffKey),
      );
      const selected = pendingModalState.preview.changes.filter(c => checkedKeys.has(c.key));
      if (!selected.length) return;
      const needsPhrase = selected.some(c => c.riskDirection === 'loosen');
      const phrase = els.modalPhraseInput ? els.modalPhraseInput.value.trim() : '';
      const expectedPhrase = pendingModalState.preview.confirmPhrase || DEFAULT_PHRASE;
      if (needsPhrase && phrase !== expectedPhrase) {
        if (els.modalError) {
          els.modalError.textContent = `请输入完整确认短语：${expectedPhrase}`;
          els.modalError.hidden = false;
        }
        els.modalPhraseInput?.focus();
        return;
      }

      els.modalConfirm.disabled = true;
      if (els.modalError) els.modalError.hidden = true;
      try {
        const { meta } = pendingModalState;
        let resp;
        if (meta.source === 'rollback' && meta.snapshotId && selected.length === pendingModalState.preview.changes.length) {
          resp = await apiFetch('/api/config/quick/rollback', {
            method: 'POST',
            body: JSON.stringify({ snapshotId: meta.snapshotId, confirmPhrase: phrase }),
          });
        } else {
          const updates = Object.fromEntries(selected.map(c => [c.key, c.proposedValue]));
          const reasons = Object.fromEntries(selected.filter(c => c.reason).map(c => [c.key, c.reason]));
          resp = await apiFetch('/api/config/quick/apply', {
            method: 'POST',
            body: JSON.stringify({
              source: meta.source || 'quick_control',
              summary: meta.summary || '快捷配置变更',
              updates,
              reasons,
              confirmPhrase: phrase,
            }),
          });
        }
        closePreviewModal();
        window.monitor?.showToast?.('快捷配置', resp.message || '配置变更已应用', 'success');
        await loadOverview(true);
        document.getElementById('cfg-load')?.click();
      } catch (error) {
        if (els.modalError) {
          els.modalError.textContent = error.message;
          els.modalError.hidden = false;
        }
      } finally {
        els.modalConfirm.disabled = false;
      }
    });
  }

  /* ================= 4. AI 配置副驾驶交互 ================= */
  function renderCopilotExamples() {
    if (!els.copilotExamples) return;
    els.copilotExamples.replaceChildren();
    for (const ex of EXAMPLES[copilotMode] || []) {
      const chip = make('button', 'qs-example-chip', ex);
      chip.type = 'button';
      chip.dataset.readonlyExempt = '1';
      chip.addEventListener('click', () => {
        if (els.copilotInput) {
          els.copilotInput.value = ex;
          els.copilotInput.focus();
        }
      });
      els.copilotExamples.append(chip);
    }
    if (els.copilotRunBtn) {
      els.copilotRunBtn.textContent =
        copilotMode === 'diagnose' ? '运行 AI 深度体检' : copilotMode === 'locate' ? 'AI 语义定位参数' : '生成改参草案';
    }
  }

  for (const btn of els.copilotModes) {
    btn.addEventListener('click', () => {
      copilotMode = btn.dataset.copilotMode || 'propose';
      for (const b of els.copilotModes) b.classList.toggle('active', b === btn);
      renderCopilotExamples();
    });
  }
  renderCopilotExamples();

  function renderCopilotResult(res) {
    if (!els.copilotOutput) return;
    els.copilotOutput.replaceChildren();
    els.copilotOutput.hidden = false;

    const head = make('div', 'qs-item-head');
    head.append(make('span', 'qs-item-title', 'AI 分析结论'));
    const modelTag = make('span', 'qs-badge', res.model || '');
    modelTag.setAttribute('translate', 'no');
    head.append(modelTag);
    els.copilotOutput.append(head, make('p', 'qs-copilot-summary', res.summary));

    if (Array.isArray(res.rationale) && res.rationale.length) {
      const ul = make('ul', 'qs-copilot-rationale');
      for (const line of res.rationale) ul.append(make('li', '', line));
      els.copilotOutput.append(ul);
    }

    if (res.mode === 'propose' && res.preview) {
      const pv = res.preview;
      if (pv.rejectedChanges?.length) {
        const rej = make(
          'div',
          'qs-copilot-rejected',
          `已由确定性安全守门自动拦截 ${pv.rejectedChanges.length} 项不合规建议：${pv.rejectedChanges.map(r => `${r.key} (${r.reason})`).join('；')}`,
        );
        els.copilotOutput.append(rej);
      }
      if (pv.changedCount > 0) {
        const actions = make('div', 'qs-item-actions');
        const btn = make('button', 'cyber-btn config-save-action', `查看 ${pv.changedCount} 项差异并确认应用`);
        btn.type = 'button';
        btn.dataset.readonlyExempt = '1';
        btn.addEventListener('click', () => showPreviewModal(pv, {
          title: 'AI 配置副驾驶改动预览',
          source: 'copilot',
          summary: `AI 草案：${res.summary.slice(0, 60)}`,
        }));
        actions.append(btn);
        els.copilotOutput.append(actions);
      } else {
        els.copilotOutput.append(make('p', 'qs-empty-note', '本次分析未产生需要落库的新参数改动。'));
      }
    }

    if (res.mode === 'diagnose' && Array.isArray(res.advice)) {
      for (const item of res.advice) {
        const box = make('div', 'qs-advice-item');
        const rowHead = make('div', 'qs-item-head');
        rowHead.append(make('span', 'qs-item-title', item.title));
        const badge = make('span', 'qs-badge', item.severity === 'warn' ? '建议优化' : '参考');
        if (item.severity === 'warn') badge.dataset.tone = 'warn';
        rowHead.append(badge);
        box.append(rowHead, make('p', 'qs-item-detail', item.detail));
        if (item.preview && item.preview.changedCount > 0) {
          const actions = make('div', 'qs-item-actions');
          const btn = make('button', 'cyber-btn config-save-action', `预览 ${item.preview.changedCount} 项改动`);
          btn.type = 'button';
          btn.dataset.readonlyExempt = '1';
          btn.addEventListener('click', () => showPreviewModal(item.preview, {
            title: `AI 体检建议预览：${item.title}`,
            source: 'copilot',
            summary: `AI 体检建议：${item.title}`,
          }));
          actions.append(btn);
          box.append(actions);
        }
        els.copilotOutput.append(box);
      }
    }

    if (res.mode === 'locate' && Array.isArray(res.located)) {
      if (!res.located.length) {
        els.copilotOutput.append(make('p', 'qs-empty-note', '未在可调白名单中匹配到相关参数，可换一种表述再试。'));
      }
      for (const item of res.located) {
        const box = make('div', 'qs-located-item');
        const rowHead = make('div', 'qs-item-head');
        const left = make('div', 'qs-diff-top');
        left.append(make('span', 'qs-item-title', item.label));
        const keySpan = make('span', 'qs-diff-key', `${item.key} = ${item.currentValue}`);
        keySpan.setAttribute('translate', 'no');
        left.append(keySpan);
        const goBtn = make('button', 'cyber-btn', '直达该参数');
        goBtn.type = 'button';
        goBtn.dataset.readonlyExempt = '1';
        goBtn.addEventListener('click', () => openAndFocusConfigField(item.tab, item.key));
        rowHead.append(left, goBtn);
        box.append(
          rowHead,
          make('p', 'qs-item-detail', `相关性：${item.whyRelevant}`),
          make('p', 'qs-item-detail', `对在持仓位影响：${item.impactOnPositions}`),
          make('p', 'qs-item-detail', `对后续开仓影响：${item.impactOnEntries}`),
        );
        els.copilotOutput.append(box);
      }
    }
  }

  if (els.copilotRunBtn) {
    els.copilotRunBtn.addEventListener('click', async () => {
      if (copilotBusy) return;
      const prompt = els.copilotInput ? els.copilotInput.value.trim() : '';
      if ((copilotMode === 'propose' || copilotMode === 'locate') && !prompt) {
        if (els.copilotStatus) els.copilotStatus.textContent = '请先输入需求或点击上方示例胶囊。';
        els.copilotInput?.focus();
        return;
      }
      copilotBusy = true;
      els.copilotRunBtn.disabled = true;
      if (els.copilotStatus) els.copilotStatus.textContent = '正在调用当前主模型分析配置并执行安全校验，请稍候…';
      try {
        const data = await apiFetch('/api/config/copilot', {
          method: 'POST',
          body: JSON.stringify({ mode: copilotMode, prompt }),
        });
        renderCopilotResult(data.result);
        if (els.copilotStatus) els.copilotStatus.textContent = 'AI 分析完成（纯只读草案，确认后才会写入）。';
      } catch (error) {
        if (els.copilotStatus) els.copilotStatus.textContent = `AI 分析未完成：${error.message}`;
        window.monitor?.showToast?.('AI 配置副驾驶', error.message, 'error');
      } finally {
        copilotBusy = false;
        els.copilotRunBtn.disabled = false;
      }
    });
  }

  /* ================= 5. 按钮联动与自动初始化 ================= */
  if (els.refreshBtn) {
    els.refreshBtn.addEventListener('click', () => loadOverview(false));
  }
  if (els.jumpCapitalBtn) {
    els.jumpCapitalBtn.addEventListener('click', () => {
      openAndFocusConfigField('tab-account-risk', 'capital-scaling-card');
    });
  }
  if (els.featuredResetBtn) {
    els.featuredResetBtn.addEventListener('click', () => {
      for (const item of featuredControls.values()) item.control.value = item.saved;
      refreshFeaturedFooter();
    });
  }
  if (els.featuredPreviewBtn) {
    els.featuredPreviewBtn.addEventListener('click', () => {
      const updates = collectFeaturedDirtyUpdates();
      if (!Object.keys(updates).length) return;
      openPreviewForUpdates(updates, {
        title: '高频快捷调参差异预览',
        source: 'quick_control',
        summary: `高频快捷调参 (${Object.keys(updates).join(', ')})`,
      });
    });
  }

  document.querySelectorAll('[data-tab="tab-config"], [data-tab="tab-quick-setup"]').forEach(btn => {
    btn.addEventListener('click', () => {
      setTimeout(() => loadOverview(true), 60);
    });
  });
  window.addEventListener('quant:auth-changed', () => loadOverview(true));
  window.addEventListener('quant:config-updated', () => {
    if (getToken()) void loadOverview(true);
  });
  window.ConfigQuickCopilot = {
    refresh: () => (getToken() ? loadOverview(true) : Promise.resolve()),
  };
  if (getToken()) {
    setTimeout(() => loadOverview(true), 250);
  }
})();
