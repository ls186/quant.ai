/* 快捷设置、跨分类搜索筛选、确定性体检与 AI 配置副驾驶前端模块 */
(() => {
  'use strict';

  const root = document.getElementById('tab-config');
  if (!root) return;

  const DEFAULT_PHRASE = '确认应用配置变更';
  const EXAMPLES = {
    propose: [
      '最近行情震荡剧烈，帮我收紧 15m 过滤门槛、开启宏观事件拦截与 TP1 保本，不动 4H 策略',
      '把系统切到偏保守的双量化配置：杠杆降到 3x、最大持仓 3、关闭 AI 抢槽',
      '开启美股永续三引擎纯量化直通，单笔风险 1%、周五尾盘禁开新仓、1.5R 移动保本',
      '请复核我当前批量草案篮里的参数，检查冲突并补齐缺失的风控护栏',
    ],
    diagnose: [
      '全面体检当前配置（含 15m/4H/美股三引擎与宏观事件护栏）并结合近 7 天拦截给出可执行建议',
      '重点排查是否存在互相冲突或尚未生效的保护开关',
    ],
    locate: [
      '怎么防止震荡市假突破反复被打止损？',
      '盈利单经常回吐怎么开启保本和收紧止盈？',
      '美股永续的周末防跳空和盘前闸门在哪里调？',
    ],
  };

  const SOURCE_LABELS = {
    quick_control: '高频调参',
    preset: '场景预设',
    health_fix: '体检修复',
    copilot: 'AI 草案',
    locate: 'AI 定位',
    manual: '白名单自选',
    backup_import: '备份导入',
    rollback: '快照回滚',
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
    featuredStageBtn: document.getElementById('qs-featured-stage-btn'),
    featuredPreviewBtn: document.getElementById('qs-featured-preview-btn'),
    presetsGrid: document.getElementById('qs-presets-grid'),
    draftCard: document.getElementById('qs-draft-card'),
    draftBadge: document.getElementById('qs-draft-badge'),
    draftAddSelect: document.getElementById('qs-draft-add-select'),
    draftAddBtn: document.getElementById('qs-draft-add-btn'),
    draftList: document.getElementById('qs-draft-list'),
    draftStatus: document.getElementById('qs-draft-status'),
    draftClearBtn: document.getElementById('qs-draft-clear-btn'),
    draftAiReviewBtn: document.getElementById('qs-draft-ai-review-btn'),
    draftPreviewBtn: document.getElementById('qs-draft-preview-btn'),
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
  const allFieldsMap = new Map();
  /** @type {Map<string, { value: string, source: string, reason?: string }>} */
  const draftMap = new Map();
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
    const eventRiskLabel = eng.eventRiskMode === 'enforce' ? '拦截' : eng.eventRiskMode === 'shadow' ? '影子' : '关闭';
    const isTestnet = eng.network === 'testnet' || eng.quant15mExecution === 'testnet';
    const portfolioLabel = eng.portfolioMode === 'execute'
      ? (isTestnet ? '测试网' : '实盘')
      : eng.portfolioMode === 'shadow' ? '影子' : '传统';
    const quant15mExecLabel = eng.quant15mExecution === 'testnet' ? '测试网' : eng.quant15mExecution === 'live' ? '实盘' : eng.quant15mExecution === 'paper' ? '模拟' : (eng.quant15mExecution || '模拟');
    const eqModeLabel = eng.usEquityDecisionMode === 'quant_only' ? '纯量化' : eng.usEquityDecisionMode === 'quant_ai' ? '量化+AI' : (eng.usEquityDecisionMode || '量化+AI');
    const pills = [
      {
        label: '安全模式',
        value: safetyModeLabel(eng.safetyMode),
        tone: eng.safetyMode === 'normal' ? 'ok' : 'warn',
      },
      {
        label: '15m 量化',
        value: eng.quant15mEnabled ? `开启 (${quant15mExecLabel})` : '已关闭',
        tone: eng.quant15mEnabled ? 'ok' : '',
      },
      {
        label: '4H 趋势',
        value: eng.midterm4hEnabled ? '运行中' : '已关闭',
        tone: eng.midterm4hEnabled ? 'ok' : '',
      },
      {
        label: '美股三引擎',
        value: eng.usEquityEnabled ? `开启 (${eqModeLabel})` : '已关闭',
        tone: eng.usEquityEnabled ? 'ok' : '',
      },
      {
        label: '组合 AI / 槽位',
        value: `${portfolioLabel} · 上限 ${eng.aiLoopMaxPositions ?? 0}`,
        tone: '',
      },
      {
        label: '宏观拦截',
        value: eventRiskLabel,
        tone: eng.eventRiskMode === 'enforce' ? 'ok' : eng.eventRiskMode === 'off' ? 'warn' : '',
      },
      {
        label: '当前活跃持仓',
        value: `${ctx.activePositions ?? 0} 笔`,
        tone: '',
      },
    ];
    if (ctx.accountHaltReason) {
      pills.unshift({ label: '账户熔断', value: ctx.accountHaltReason, tone: 'error', halt: true });
    }
    for (const p of pills) {
      const node = make('span', 'qs-pill');
      if (p.tone) node.dataset.tone = p.tone;
      const value = make('strong', '', p.value);
      if (p.halt) QuantI18n.bind(value, t => QuantUI.accountHaltLabel(p.value, t) || t(p.value));
      node.append(make('span', '', `${p.label}：`), value);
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
    if (els.featuredStageBtn) els.featuredStageBtn.disabled = dirty === 0;
    if (els.featuredPreviewBtn) els.featuredPreviewBtn.disabled = dirty === 0;
    if (els.featuredStatus) {
      els.featuredStatus.textContent = dirty > 0
        ? `已修改 ${dirty} 项高频参数，可加入批量草案篮或直接预览应用`
        : '所有高频参数与当前线上生效值一致';
    }
  }

  function buildFieldControl(field, initialValue) {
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
    control.value = String(initialValue ?? field.defaultValue ?? '');
    return control;
  }

  function getDraftUpdatesRecord() {
    const out = {};
    for (const [key, entry] of draftMap.entries()) {
      out[key] = String(entry.value);
    }
    return out;
  }

  function getDraftReasonsRecord() {
    const out = {};
    for (const [key, entry] of draftMap.entries()) {
      if (entry.reason) out[key] = entry.reason;
    }
    return out;
  }

  function stageDraftUpdates(updates, { source = 'manual', reasons = {}, scrollToTray = false } = {}) {
    let added = 0;
    for (const [key, rawVal] of Object.entries(updates || {})) {
      if (!allFieldsMap.has(key)) continue;
      const val = String(rawVal ?? '');
      draftMap.set(key, {
        value: val,
        source,
        reason: reasons?.[key] || draftMap.get(key)?.reason || '',
      });
      added += 1;
    }
    renderDraftTray();
    if (added > 0) {
      window.monitor?.showToast?.('草案篮', `已合并 ${added} 项参数到批量配置草案篮（当前共 ${draftMap.size} 项）`, 'info');
      if (scrollToTray && els.draftCard) {
        els.draftCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        flashElement(els.draftCard);
      }
    }
    return added;
  }

  function populateDraftAddSelect(data) {
    if (!els.draftAddSelect) return;
    const prev = els.draftAddSelect.value;
    els.draftAddSelect.replaceChildren();
    const placeholder = make('option', '', '＋ 从白名单挑选任意参数加入批量草案篮…');
    placeholder.value = '';
    els.draftAddSelect.append(placeholder);
    const byTab = new Map();
    for (const field of data.allFields || data.featuredFields || []) {
      const tabName = getTabLabel(field.tab);
      if (!byTab.has(tabName)) byTab.set(tabName, []);
      byTab.get(tabName).push(field);
    }
    for (const [tabName, fields] of byTab.entries()) {
      const group = document.createElement('optgroup');
      group.label = tabName;
      for (const f of fields) {
        const opt = make('option', '', `${f.label} (${f.key})`);
        opt.value = f.key;
        group.append(opt);
      }
      els.draftAddSelect.append(group);
    }
    if (prev && allFieldsMap.has(prev)) els.draftAddSelect.value = prev;
  }

  function renderDraftTray() {
    if (!els.draftList) return;
    const values = overview?.values || {};
    const entries = Array.from(draftMap.entries());
    const effectiveChangedCount = entries.filter(([k, e]) => String(values[k] ?? '') !== String(e.value)).length;

    if (els.draftBadge) {
      els.draftBadge.textContent = entries.length ? `草案篮：${entries.length} 项（${effectiveChangedCount} 项有变更）` : '草案篮空';
      els.draftBadge.dataset.tone = effectiveChangedCount > 0 ? 'ok' : entries.length > 0 ? 'warn' : '';
    }
    if (els.draftClearBtn) els.draftClearBtn.disabled = entries.length === 0;
    if (els.draftAiReviewBtn) els.draftAiReviewBtn.disabled = entries.length === 0;
    if (els.draftPreviewBtn) els.draftPreviewBtn.disabled = effectiveChangedCount === 0;
    if (els.draftStatus) {
      els.draftStatus.textContent = entries.length === 0
        ? '草案篮为空；合并多项改动后支持一键交由 AI 复核或原子应用。'
        : effectiveChangedCount > 0
          ? `当前已暂存 ${entries.length} 项（其中 ${effectiveChangedCount} 项与线上值不同），可交由 AI 复核冲突或一次性预览应用。`
          : `已暂存 ${entries.length} 项，但目标值均与线上生效值一致，请调整目标值后预览应用。`;
    }

    els.draftList.replaceChildren();
    if (!entries.length) {
      els.draftList.append(
        make('p', 'qs-empty-note', '暂无待应用的批量草案项。可点击上方高频参数「加入草案篮」、场景预设「载入草案篮微调」、或让下方 AI 副驾驶生成草案合并进来。'),
      );
      return;
    }

    for (const [key, entry] of entries) {
      const field = allFieldsMap.get(key);
      if (!field) continue;
      const curVal = String(values[key] ?? field.defaultValue ?? '');
      const row = make('div', 'qs-draft-row');

      const info = make('div', 'qs-draft-row-info');
      const head = make('div', 'qs-draft-row-head');
      head.append(make('span', 'qs-diff-label', field.label));
      const keySpan = make('span', 'qs-diff-key', field.key);
      keySpan.setAttribute('translate', 'no');
      const srcTag = make('span', 'qs-source-tag', SOURCE_LABELS[entry.source] || entry.source);
      head.append(keySpan, srcTag);

      const meta = make('div', 'qs-draft-row-meta');
      const curLabel = field.optionLabels?.[curVal] ? `${curVal} (${field.optionLabels[curVal]})` : curVal;
      meta.append(
        make('span', '', `当前值：${curLabel}`),
        make('span', '', `· ${effectLabel(field.effect)}`),
      );
      if (entry.reason) meta.append(make('span', '', `· ${entry.reason}`));
      info.append(head, meta);

      const editorWrap = make('div', 'qs-draft-row-editor');
      const editor = buildFieldControl(field, entry.value);
      editor.setAttribute('aria-label', `${field.label} 目标值`);
      const onEdit = () => {
        const existing = draftMap.get(key);
        if (existing) {
          existing.value = String(editor.value);
          renderDraftStatusOnly();
        }
      };
      editor.addEventListener('input', onEdit);
      editor.addEventListener('change', onEdit);
      editorWrap.append(editor);

      const removeBtn = make('button', 'cyber-btn qs-draft-remove-btn', '移除');
      removeBtn.type = 'button';
      removeBtn.dataset.readonlyExempt = '1';
      removeBtn.addEventListener('click', () => {
        draftMap.delete(key);
        renderDraftTray();
      });

      row.append(info, editorWrap, removeBtn);
      els.draftList.append(row);
    }
  }

  function renderDraftStatusOnly() {
    const values = overview?.values || {};
    const entries = Array.from(draftMap.entries());
    const effectiveChangedCount = entries.filter(([k, e]) => String(values[k] ?? '') !== String(e.value)).length;
    if (els.draftBadge) {
      els.draftBadge.textContent = entries.length ? `草案篮：${entries.length} 项（${effectiveChangedCount} 项有变更）` : '草案篮空';
      els.draftBadge.dataset.tone = effectiveChangedCount > 0 ? 'ok' : entries.length > 0 ? 'warn' : '';
    }
    if (els.draftPreviewBtn) els.draftPreviewBtn.disabled = effectiveChangedCount === 0;
    if (els.draftStatus) {
      els.draftStatus.textContent = effectiveChangedCount > 0
        ? `当前已暂存 ${entries.length} 项（其中 ${effectiveChangedCount} 项与线上值不同），可交由 AI 复核冲突或一次性预览应用。`
        : `已暂存 ${entries.length} 项，但目标值均与线上生效值一致，请调整目标值后预览应用。`;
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
      const btnGroup = make('div', 'qs-preset-actions');
      const stageBtn = make('button', 'cyber-btn', '载入草案篮微调');
      stageBtn.type = 'button';
      stageBtn.dataset.readonlyExempt = '1';
      stageBtn.addEventListener('click', () => stageDraftUpdates(preset.updates, {
        source: 'preset',
        scrollToTray: true,
      }));
      const btn = make('button', 'cyber-btn config-save-action', '预览差异');
      btn.type = 'button';
      btn.dataset.readonlyExempt = '1';
      btn.addEventListener('click', () => openPreviewForUpdates(preset.updates, {
        title: `场景预设预览：${preset.name}`,
        source: 'preset',
        summary: `应用场景预设：${preset.name}`,
      }));
      btnGroup.append(stageBtn, btn);
      foot.append(btnGroup);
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
      const detail = make('p', 'qs-item-detail', item.detail);
      const cause = data.runtimeContext?.accountHaltReason;
      if (item.id === 'active_account_halt' && cause) {
        QuantI18n.bind(detail, t => t('{reason}。请在“账户与风控底线”或运行控制区完成核验并解除熔断后，再调整交易参数。', {
          reason: (QuantUI.accountHaltLabel(cause, t) || t(cause)).replace(/[。.]$/, ''),
        }));
      }
      box.append(head, detail);
      const actions = make('div', 'qs-item-actions');
      if (item.tab && item.tab !== 'tab-quick-setup') {
        const go = make('button', 'cyber-btn', '定位参数');
        go.type = 'button';
        go.dataset.readonlyExempt = '1';
        go.addEventListener('click', () => openAndFocusConfigField(item.tab, item.targetKey || ''));
        actions.append(go);
      }
      if (item.suggestedUpdates && Object.keys(item.suggestedUpdates).length) {
        const stage = make('button', 'cyber-btn', '加入草案篮');
        stage.type = 'button';
        stage.dataset.readonlyExempt = '1';
        stage.addEventListener('click', () => stageDraftUpdates(item.suggestedUpdates, {
          source: 'health_fix',
          scrollToTray: true,
        }));
        const fix = make('button', 'cyber-btn config-save-action', '一键修复草案');
        fix.type = 'button';
        fix.dataset.readonlyExempt = '1';
        fix.addEventListener('click', () => openPreviewForUpdates(item.suggestedUpdates, {
          title: `体检修复预览：${item.title}`,
          source: 'health_fix',
          summary: `配置体检修复：${item.title}`,
        }));
        actions.append(stage, fix);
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
      const srcLabel = SOURCE_LABELS[snap.source] || snap.source;
      box.append(head, make('p', 'qs-item-detail', `共改动 ${snap.changedCount} 项参数 · 来源：${srcLabel}`));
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
      allFieldsMap.clear();
      for (const f of data.allFields || data.featuredFields || []) allFieldsMap.set(f.key, f);
      renderEnginePills(data);
      renderFeaturedFields(data);
      renderPresets(data);
      populateDraftAddSelect(data);
      renderDraftTray();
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
        for (const item of selected) draftMap.delete(item.key);
        window.monitor?.showToast?.('快捷配置', resp.message || '配置变更已应用', 'success');
        await loadOverview(true);
        document.getElementById('cfg-load')?.click();
        window.AdvancedSettings?.load?.();
        window.dispatchEvent(new CustomEvent('quant:config-updated', { detail: { source: 'quick_config' } }));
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
        const stageBtn = make('button', 'cyber-btn', `合并 ${pv.changedCount} 项入草案篮`);
        stageBtn.type = 'button';
        stageBtn.dataset.readonlyExempt = '1';
        stageBtn.addEventListener('click', () => {
          const updates = Object.fromEntries(pv.changes.map(c => [c.key, c.proposedValue]));
          const reasons = Object.fromEntries(pv.changes.filter(c => c.reason).map(c => [c.key, c.reason]));
          stageDraftUpdates(updates, { source: 'copilot', reasons, scrollToTray: true });
        });
        const btn = make('button', 'cyber-btn config-save-action', `查看 ${pv.changedCount} 项差异并确认应用`);
        btn.type = 'button';
        btn.dataset.readonlyExempt = '1';
        btn.addEventListener('click', () => showPreviewModal(pv, {
          title: 'AI 配置副驾驶改动预览',
          source: 'copilot',
          summary: `AI 草案：${res.summary.slice(0, 60)}`,
        }));
        actions.append(stageBtn, btn);
        els.copilotOutput.append(actions);
      } else {
        els.copilotOutput.append(make('p', 'qs-empty-note', '本次分析未产生需要落库的新参数改动。'));
      }
    }

    if (res.mode === 'diagnose' && Array.isArray(res.advice)) {
      const allActionable = {};
      const allReasons = {};
      for (const item of res.advice) {
        if (item.preview?.changes?.length) {
          for (const ch of item.preview.changes) {
            allActionable[ch.key] = ch.proposedValue;
            if (ch.reason) allReasons[ch.key] = ch.reason;
          }
        }
      }
      const totalActionable = Object.keys(allActionable).length;
      if (totalActionable > 0) {
        const mergeBar = make('div', 'qs-item-actions');
        mergeBar.style.marginBottom = '8px';
        const mergeAllBtn = make('button', 'cyber-btn config-save-action', `将全部 ${totalActionable} 项建议合并入草案篮`);
        mergeAllBtn.type = 'button';
        mergeAllBtn.dataset.readonlyExempt = '1';
        mergeAllBtn.addEventListener('click', () => stageDraftUpdates(allActionable, {
          source: 'copilot',
          reasons: allReasons,
          scrollToTray: true,
        }));
        mergeBar.append(mergeAllBtn);
        els.copilotOutput.append(mergeBar);
      }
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
          const stageBtn = make('button', 'cyber-btn', '加入草案篮');
          stageBtn.type = 'button';
          stageBtn.dataset.readonlyExempt = '1';
          stageBtn.addEventListener('click', () => {
            const updates = Object.fromEntries(item.preview.changes.map(c => [c.key, c.proposedValue]));
            const reasons = Object.fromEntries(item.preview.changes.filter(c => c.reason).map(c => [c.key, c.reason]));
            stageDraftUpdates(updates, { source: 'copilot', reasons, scrollToTray: true });
          });
          const btn = make('button', 'cyber-btn config-save-action', `预览 ${item.preview.changedCount} 项改动`);
          btn.type = 'button';
          btn.dataset.readonlyExempt = '1';
          btn.addEventListener('click', () => showPreviewModal(item.preview, {
            title: `AI 体检建议预览：${item.title}`,
            source: 'copilot',
            summary: `AI 体检建议：${item.title}`,
          }));
          actions.append(stageBtn, btn);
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
        const rightBtns = make('div', 'qs-preset-actions');
        if (allFieldsMap.has(item.key)) {
          const stageBtn = make('button', 'cyber-btn', '加入草案篮调参');
          stageBtn.type = 'button';
          stageBtn.dataset.readonlyExempt = '1';
          stageBtn.addEventListener('click', () => stageDraftUpdates(
            { [item.key]: item.currentValue },
            { source: 'locate', reasons: { [item.key]: item.whyRelevant }, scrollToTray: true },
          ));
          rightBtns.append(stageBtn);
        }
        const goBtn = make('button', 'cyber-btn', '直达该参数');
        goBtn.type = 'button';
        goBtn.dataset.readonlyExempt = '1';
        goBtn.addEventListener('click', () => openAndFocusConfigField(item.tab, item.key));
        rightBtns.append(goBtn);
        rowHead.append(left, rightBtns);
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

  async function runCopilotRequest(overrideMode, overridePrompt) {
    if (copilotBusy) return;
    const modeToRun = overrideMode || copilotMode;
    if (overrideMode && overrideMode !== copilotMode) {
      copilotMode = overrideMode;
      for (const b of els.copilotModes) b.classList.toggle('active', b.dataset.copilotMode === modeToRun);
      renderCopilotExamples();
    }
    const prompt = overridePrompt !== undefined
      ? String(overridePrompt).trim()
      : (els.copilotInput ? els.copilotInput.value.trim() : '');
    const currentDraft = draftMap.size > 0 ? getDraftUpdatesRecord() : undefined;
    if ((modeToRun === 'propose' || modeToRun === 'locate') && !prompt && !currentDraft) {
      if (els.copilotStatus) els.copilotStatus.textContent = '请先输入需求或点击上方示例胶囊。';
      els.copilotInput?.focus();
      return;
    }
    copilotBusy = true;
    if (els.copilotRunBtn) els.copilotRunBtn.disabled = true;
    if (els.draftAiReviewBtn) els.draftAiReviewBtn.disabled = true;
    if (els.copilotStatus) {
      els.copilotStatus.textContent = currentDraft
        ? `正在调用主模型结合当前草案篮（${Object.keys(currentDraft).length} 项）分析并执行安全校验，请稍候…`
        : '正在调用当前主模型分析配置并执行安全校验，请稍候…';
    }
    try {
      const data = await apiFetch('/api/config/copilot', {
        method: 'POST',
        body: JSON.stringify({ mode: modeToRun, prompt, currentDraft }),
      });
      renderCopilotResult(data.result);
      if (els.copilotStatus) els.copilotStatus.textContent = 'AI 分析完成（纯只读草案，可合并入草案篮或确认应用）。';
    } catch (error) {
      if (els.copilotStatus) els.copilotStatus.textContent = `AI 分析未完成：${error.message}`;
      window.monitor?.showToast?.('AI 配置副驾驶', error.message, 'error');
    } finally {
      copilotBusy = false;
      if (els.copilotRunBtn) els.copilotRunBtn.disabled = false;
      if (els.draftAiReviewBtn) els.draftAiReviewBtn.disabled = draftMap.size === 0;
    }
  }

  if (els.copilotRunBtn) {
    els.copilotRunBtn.addEventListener('click', () => runCopilotRequest());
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
  if (els.featuredStageBtn) {
    els.featuredStageBtn.addEventListener('click', () => {
      const updates = collectFeaturedDirtyUpdates();
      if (!Object.keys(updates).length) return;
      stageDraftUpdates(updates, { source: 'quick_control', scrollToTray: true });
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
  if (els.draftAddBtn) {
    els.draftAddBtn.addEventListener('click', () => {
      const key = els.draftAddSelect?.value || '';
      if (!key || !allFieldsMap.has(key)) return;
      const field = allFieldsMap.get(key);
      const cur = String(overview?.values?.[key] ?? field.defaultValue ?? '');
      stageDraftUpdates({ [key]: cur }, { source: 'manual', scrollToTray: false });
      if (els.draftAddSelect) els.draftAddSelect.value = '';
    });
  }
  if (els.draftClearBtn) {
    els.draftClearBtn.addEventListener('click', () => {
      draftMap.clear();
      renderDraftTray();
    });
  }
  if (els.draftAiReviewBtn) {
    els.draftAiReviewBtn.addEventListener('click', () => {
      if (!draftMap.size) return;
      const reviewPrompt = '请复核我当前批量配置草案篮中的全部参数：检查是否存在跨字段冲突、遗漏的配套风控护栏或过度放宽风险，并给出合并完善后的最终建议。';
      if (els.copilotInput) els.copilotInput.value = reviewPrompt;
      els.copilotInput?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      void runCopilotRequest('propose', reviewPrompt);
    });
  }
  if (els.draftPreviewBtn) {
    els.draftPreviewBtn.addEventListener('click', () => {
      const updates = getDraftUpdatesRecord();
      if (!Object.keys(updates).length) return;
      const reasons = getDraftReasonsRecord();
      openPreviewForUpdates(updates, {
        title: `批量配置草案篮预览（${Object.keys(updates).length} 项）`,
        source: 'quick_control',
        summary: `批量草案篮应用 (${Object.keys(updates).slice(0, 4).join(', ')}${Object.keys(updates).length > 4 ? '…' : ''})`,
        reasons,
      });
    });
  }

  document.querySelectorAll('[data-tab="tab-config"], [data-tab="tab-quick-setup"]').forEach(btn => {
    btn.addEventListener('click', () => {
      setTimeout(() => loadOverview(true), 60);
    });
  });
  window.addEventListener('quant:auth-changed', () => loadOverview(true));
  window.addEventListener('quant:config-updated', (ev) => {
    if (ev?.detail?.source === 'quick_config') return;
    if (getToken()) void loadOverview(true);
  });
  window.ConfigQuickCopilot = {
    refresh: () => (getToken() ? loadOverview(true) : Promise.resolve()),
  };
  if (getToken()) {
    setTimeout(() => loadOverview(true), 250);
  }
})();
