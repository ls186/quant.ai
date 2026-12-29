(() => {
    'use strict';

    const root = document.getElementById('tab-ai-logs');
    if (!root) return;

    const byId = (id) => document.getElementById(id);
    const t = (key, values) => (window.QuantI18n?.t ? window.QuantI18n.t(key, values) : key);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[c]);

    const fmtTime = (ms) => {
        const ts = typeof ms === 'number' ? ms : Date.parse(ms);
        if (!Number.isFinite(ts)) return '--';
        return new Date(ts).toLocaleString(document.documentElement.lang || 'zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
    };

    const isNarrowViewport = () => window.matchMedia('(max-width: 1179px)').matches;

    const state = {
        activeView: 'stream',
        kindFilter: 'all', // all | portfolio | legacy
        chipFilter: 'all', // all | filled | pending | issue | scanner | periodic | review | recheck
        logsState: { logs: [], total: 0, page: 1, pageSize: 20, totalPages: 1, q: '' },
        portfolioCycles: [],
        monitorData: null,
        visibleItems: [],
        selectedKey: null,
        selectedItem: null,
        pendingSelectEdge: null, // 'first' | 'last' | null (for cross-page prev/next)
        drawerOpen: false,
        detailRequestSeq: 0,
    };

    const viewMap = {
        stream: byId('ai-view-stream'),
        review: byId('ai-view-review'),
        efficiency: byId('ai-view-efficiency'),
        dispatch: byId('ai-view-dispatch'),
        equity: byId('ai-view-equity'),
    };

    const tabButtons = Array.from(root.querySelectorAll('.ai-wb-tab[data-ai-view]'));
    const kindButtons = Array.from(root.querySelectorAll('.ai-seg-btn[data-ai-kind]'));
    const chipButtons = Array.from(root.querySelectorAll('.ai-chip[data-ai-chip]'));

    const listEl = byId('decisions-list');
    const detailPane = byId('ai-detail-pane');
    const detailBackdrop = byId('ai-detail-backdrop');
    const detailTitle = byId('ai-detail-title');
    const detailSubtitle = byId('ai-detail-subtitle');
    const detailPos = byId('ai-detail-pos');
    const detailBody = byId('ai-detail-body');
    const detailPrevBtn = byId('ai-detail-prev');
    const detailNextBtn = byId('ai-detail-next');
    const detailBackBtn = byId('ai-detail-back');
    const detailCloseBtn = byId('ai-detail-close');

    // --- 1. Sub-view Switching ---
    function activateView(viewName, options = {}) {
        const next = viewMap[viewName] ? viewName : 'stream';
        state.activeView = next;
        for (const btn of tabButtons) {
            const active = btn.dataset.aiView === next;
            btn.setAttribute('aria-selected', String(active));
            btn.classList.toggle('is-active', active);
        }
        for (const [name, pane] of Object.entries(viewMap)) {
            if (!pane) continue;
            const active = name === next;
            pane.hidden = !active;
            pane.classList.toggle('active', active);
        }
        const kpiStrip = root.querySelector('.ai-wb-kpi-strip');
        if (kpiStrip) kpiStrip.hidden = next === 'equity';
        if (next !== 'stream') setDrawerOpen(false);
        if (next === 'dispatch' && !options.silent) {
            window.DecisionDispatchAuditUI?.load?.();
        }
        if (next === 'review' && !options.silent && !state.portfolioCycles.length) {
            window.PortfolioAuditBridge?.reload?.();
        }
        if (next === 'equity' && !options.silent) {
            window.UsEquityPerp?.loadAuditView?.();
        }
    }

    tabButtons.forEach((btn) => {
        btn.addEventListener('click', () => activateView(btn.dataset.aiView));
    });

    // Mode explanation toggle [?]
    const helpToggle = byId('ai-wb-help-toggle');
    const helpNote = byId('ai-wb-help-note');
    if (helpToggle && helpNote) {
        helpToggle.addEventListener('click', () => {
            const expanded = helpToggle.getAttribute('aria-expanded') === 'true';
            helpToggle.setAttribute('aria-expanded', String(!expanded));
            helpNote.hidden = expanded;
        });
    }

    // --- 2. KPI Strip Rendering & Interactions ---
    function updateKpiStrip() {
        const cycles = state.portfolioCycles || [];
        const bridge = window.PortfolioAuditBridge;
        const counts = { filled: 0, pending: 0, issue: 0, blocked: 0, inactive: 0 };
        for (const c of cycles) {
            const flags = c.audit || { [bridge?.describeCycle?.(c)?.group]: true };
            for (const key of Object.keys(counts)) if (flags[key]) counts[key]++;
        }
        const { filled, pending, issue } = counts;

        const cyclesVal = byId('ai-kpi-cycles');
        const cyclesSub = byId('ai-kpi-cycles-sub');
        if (cyclesVal) {
            cyclesVal.textContent = cycles.length
                ? t('{n} 轮 · 成交 {filled}', { n: cycles.length, filled })
                : '—';
        }
        if (cyclesSub) {
            cyclesSub.textContent = t('按开仓回执去重 · 点击筛选成交');
        }

        const attVal = byId('ai-kpi-attention');
        const attBtn = byId('ai-kpi-attention-btn');
        if (attVal) {
            attVal.textContent = cycles.length
                ? t('挂单 {open} · 异常 {issue}', { open: pending, issue })
                : '—';
        }
        if (attBtn) {
            attBtn.dataset.tone = issue > 0 ? 'warn' : pending > 0 ? 'info' : '';
            attBtn.dataset.aiKpiFilter = issue > 0 ? 'issue' : pending > 0 ? 'pending' : 'issue';
        }

        // Update chip count badges
        const attentionSub = byId('ai-kpi-attention-sub');
        if (attentionSub) attentionSub.textContent = t(pending && !issue ? '点击筛选挂单' : '点击筛选待核验与异常');
        for (const [key, val] of Object.entries(counts)) {
            const badge = root.querySelector(`[data-chip-count="${key}"]`);
            if (badge) {
                badge.textContent = val > 0 ? String(val) : '';
                badge.hidden = val === 0;
            }
        }

        // Stream tab badge shows attention count when > 0
        const streamBadge = byId('ai-tab-stream-badge');
        if (streamBadge) {
            streamBadge.textContent = String(issue);
            streamBadge.hidden = issue === 0;
            streamBadge.dataset.tone = 'warn';
        }

        // Slots KPI from latest monitor or cycle snapshot
        const slotsVal = byId('ai-kpi-slots');
        const slotsSub = byId('ai-kpi-slots-sub');
        const latestAccount = cycles[0]?.account;
        if (slotsVal) {
            if (latestAccount && Number.isFinite(latestAccount.aiSlots)) {
                slotsVal.textContent = `${latestAccount.aiHeld ?? 0} / ${latestAccount.aiSlots}`;
                if (slotsSub) {
                    const reserved = Number(latestAccount.aiReserved || 0);
                    slotsSub.textContent = reserved > 0
                        ? t('含预留名额 {n} · 权益 {eq} U', {
                            n: reserved,
                            eq: Number.isFinite(latestAccount.equity) ? latestAccount.equity.toFixed(0) : '—',
                        })
                        : t('当前 AI 仓位 / 上限');
                }
            } else if (state.monitorData && Number.isFinite(state.monitorData.held)) {
                slotsVal.textContent = `${state.monitorData.held} / ${state.monitorData.reserved ?? 0}`;
                if (slotsSub) slotsSub.textContent = t('快照持仓 / 预留');
            } else {
                slotsVal.textContent = '—';
            }
        }

        // Highlight active KPI filter state
        const cyclesBtn = byId('ai-kpi-cycles-btn');
        if (cyclesBtn) cyclesBtn.classList.toggle('is-active', state.activeView === 'stream' && state.chipFilter === 'filled');
        if (attBtn) attBtn.classList.toggle('is-active', state.activeView === 'stream' && (state.chipFilter === 'issue' || state.chipFilter === 'pending'));
    }

    for (const kpiBtn of root.querySelectorAll('[data-ai-kpi-filter]')) {
        kpiBtn.addEventListener('click', () => {
            const targetChip = kpiBtn.dataset.aiKpiFilter;
            activateView('stream');
            if (state.kindFilter === 'legacy') setKindFilter('all', { skipRender: true });
            const nextChip = state.chipFilter === targetChip ? 'all' : targetChip;
            setChipFilter(nextChip);
        });
    }

    // --- 3. Item Normalization ---
    function getPortfolioTone(group, status) {
        if (group === 'issue') return 'danger';
        if (group === 'blocked') return 'warn';
        if (group === 'inactive') return 'neutral';
        if (group === 'filled') return 'success';
        if (group === 'pending' || ['resting', 'pending', 'open'].includes(status)) return 'info';
        if (['failed', 'error'].includes(status)) return 'danger';
        if (group === 'issue' || ['cancelled', 'canceled', 'rejected', 'blocked', 'expired', 'uncertain', 'check_required', 'released'].includes(status)) return 'warn';
        return 'neutral';
    }

    function normalizeFromCycle(c) {
        const bridge = window.PortfolioAuditBridge;
        const d = bridge?.describeCycle ? bridge.describeCycle(c) : {
            head: c.status || '—',
            note: '',
            group: 'review',
            statusText: c.status || '—',
            sourceText: c.source || '',
            modeText: c.mode || '',
            timeText: fmtTime(c.asOf),
        };
        const statusKey = String(c.status || '').toLowerCase();
        const tone = getPortfolioTone(d.group, statusKey);
        const latency = Number.isFinite(c.usage?.latencyMs) ? `${Math.round(c.usage.latencyMs)} ms` : '';
        const modelText = String(c.model || '').toLowerCase() === 'deterministic' ? t('规则引擎') : (c.model || '');
        const subParts = [d.note, modelText, latency].filter(Boolean);
        let metricPill = '';
        const filledAct = c.audit?.filled && (c.actions || []).find(a => a.action === 'select');
        if (filledAct) {
            try {
                const r = typeof filledAct.receipt === 'string' ? JSON.parse(filledAct.receipt) : filledAct.receipt;
                if (Number(r?.quantity) > 0 && r?.price) {
                    metricPill = `${r.quantity} @ ${r.price}`;
                }
            } catch {}
        }
        return {
            key: `p:${c.id}`,
            kind: 'portfolio',
            cycleId: c.id,
            cycle: c,
            timestamp: c.asOf,
            timeText: d.timeText,
            sourceBadge: `${t('组合')} · ${d.sourceText}`,
            statusText: d.statusText,
            tone,
            title: d.head,
            excerpt: subParts.join(' · ') || d.modeText,
            metricPill,
            group: d.group,
            source: c.source,
            searchBlob: [
                d.head,
                d.note,
                d.statusText,
                d.sourceText,
                c.model,
                c.reason,
                ...(c.blocks || []),
                ...(c.candidates || []).map((x) => x.quote?.symbol),
                ...(c.holdings || []).map((h) => h.symbol),
                ...(c.signalBatch?.signals || []).map((s) => s.symbol),
            ].filter(Boolean).join(' ').toLowerCase(),
        };
    }

    function normalizeFromLog(log) {
        const mon = window.monitor;
        if (log.portfolio) {
            const p = log.portfolio;
            const cachedCycle = window.PortfolioAuditBridge?.getCycleById?.(p.id);
            if (cachedCycle) {
                const normalized = normalizeFromCycle(cachedCycle);
                normalized.log = log;
                return normalized;
            }
            const choice = p.symbol
                ? `${p.symbol} ${p.side === 'long' ? t('做多') : p.side === 'short' ? t('做空') : ''}`.trim()
                : p.choice === 'cash'
                    ? t('保留现金')
                    : p.choice === 'keep'
                        ? t('维持持仓')
                        : '—';
            const source = p.source || (p.triggerSymbols ? 'scanner' : Number(log.iteration) > 0 ? 'periodic' : 'review');
            const sourceLabel = source === 'scanner'
                ? `${t('扫描触发')}${p.triggerSymbols ? ' · ' + p.triggerSymbols : ''}`
                : t(source === 'periodic' ? '周期评估' : source === 'recheck' ? '重评触发' : '持仓复核');
            const statusText = window.PortfolioAuditBridge?.outcomeLabel(p) || mon?.formatPortfolioDecisionStatus?.(p.status) || p.status || '—';
            const statusKey = String(p.status || '').toLowerCase();
            const group = p.audit?.group || 'other';
            const tone = getPortfolioTone(group, statusKey);
            const modelText = String(p.model || '').toLowerCase() === 'deterministic' ? t('规则引擎') : (p.model || '');
            const latency = Number.isFinite(Number(p.latency)) && Number(p.latency) > 0 ? `${Math.round(Number(p.latency))} ms` : '';
            const reasonText = mon?.formatPortfolioDecisionReason ? mon.formatPortfolioDecisionReason(p.reason) : (p.reason || '');
            const metricPill = p.audit?.filled && Number(p.quantity) > 0 && p.price ? `${p.quantity} @ ${p.price}` : '';
            return {
                key: `p:${p.id}`,
                kind: 'portfolio',
                cycleId: p.id,
                cycle: null,
                log,
                timestamp: log.timestamp,
                timeText: fmtTime(log.timestamp),
                sourceBadge: `${t('组合')} · ${sourceLabel}`,
                statusText,
                tone,
                title: choice,
                excerpt: [reasonText, modelText, latency].filter(Boolean).join(' · ') || (p.mode === 'execute' ? t('组合执行') : t('影子模式')),
                metricPill,
                group,
                source,
            };
        }

        // Legacy main agent decision log
        const actions = mon?.parseActionList ? mon.parseActionList(log.actionsTaken) : [];
        const view = mon?.buildDecisionViewModel ? mon.buildDecisionViewModel(log, actions) : {
            tone: 'neutral',
            verdict: t('决策记录'),
            symbols: [],
            sides: [],
            actionCount: actions.length,
            actionErrors: 0,
            excerpt: String(log.decision || '').slice(0, 140),
        };
        const symbols = view.symbols?.length ? view.symbols.join(' / ') : '';
        const title = symbols ? `${view.verdict} · ${symbols}` : view.verdict;
        const statusText = view.actionErrors > 0
            ? t('动作异常 {n}', { n: view.actionErrors })
            : view.actionCount > 0
                ? t('动作 {n}', { n: view.actionCount })
                : t('仅分析');
        return {
            key: `l:${log.id ?? log.timestamp}`,
            kind: 'legacy',
            log,
            timestamp: log.timestamp,
            timeText: fmtTime(log.timestamp),
            sourceBadge: mon?.legacyRecordLabel ? mon.legacyRecordLabel(log) : t('传统 Agent'),
            statusText,
            tone: view.tone || 'neutral',
            title,
            excerpt: view.excerpt || '',
            metricPill: view.actionCount > 0 ? `${view.actionCount} ${t('工具')}` : '',
        };
    }

    // --- 4. Filtering & Master List Rendering ---
    function setKindFilter(kind, opts = {}) {
        state.kindFilter = kind;
        for (const btn of kindButtons) {
            const active = btn.dataset.aiKind === kind;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        }
        const chipsWrap = byId('ai-stream-chips');
        if (chipsWrap) {
            chipsWrap.hidden = kind === 'legacy';
        }
        if (kind === 'legacy' && state.chipFilter !== 'all') {
            state.chipFilter = 'all';
            syncChipButtons();
        }
        if (!opts.skipRender) {
            renderMasterList({ autoSelect: true });
            updateKpiStrip();
        }
    }

    function syncChipButtons() {
        for (const btn of chipButtons) {
            const active = btn.dataset.aiChip === state.chipFilter;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        }
    }

    function setChipFilter(chip, opts = {}) {
        state.chipFilter = chip;
        syncChipButtons();
        if (!opts.skipRender) {
            renderMasterList({ autoSelect: true });
            updateKpiStrip();
        }
    }

    kindButtons.forEach((btn) => {
        btn.addEventListener('click', () => setKindFilter(btn.dataset.aiKind));
    });

    chipButtons.forEach((btn) => {
        btn.addEventListener('click', () => setChipFilter(btn.dataset.aiChip));
    });

    function buildVisibleItems() {
        const q = (byId('decisions-search')?.value || state.logsState.q || '').trim().toLowerCase();
        const usePortfolioQuickMode = state.chipFilter !== 'all';

        if (usePortfolioQuickMode) {
            const normalized = (state.portfolioCycles || []).map(normalizeFromCycle);
            const filtered = normalized.filter((item) => {
                const matchChip = state.chipFilter === 'review'
                    ? item.source === 'review'
                    : item.cycle?.audit?.[state.chipFilter] === true || item.group === state.chipFilter || item.source === state.chipFilter;
                if (!matchChip) return false;
                if (q && !item.searchBlob.includes(q)) return false;
                return true;
            });
            return { items: filtered, quickMode: true };
        }

        // Unified paginated stream (/api/logs), with graceful fallback to recent portfolio cycles if logs empty & no query
        let rawLogs = state.logsState.logs || [];
        if (rawLogs.length) {
            const normalized = rawLogs.map(normalizeFromLog).filter((item) => {
                if (state.kindFilter === 'portfolio') return item.kind === 'portfolio';
                if (state.kindFilter === 'legacy') return item.kind === 'legacy';
                return true;
            });
            return { items: normalized, quickMode: false };
        }

        if (!q && state.kindFilter !== 'legacy' && state.portfolioCycles.length) {
            return { items: state.portfolioCycles.map(normalizeFromCycle), quickMode: true };
        }
        return { items: [], quickMode: false };
    }

    function renderMasterList(options = {}) {
        if (!listEl) return;
        const { items, quickMode } = buildVisibleItems();
        state.visibleItems = items;

        const scopeLabel = byId('ai-stream-scope-label');
        const paginationEl = byId('ai-stream-pagination');
        const totalEl = byId('decisions-total');
        if (quickMode) {
            if (scopeLabel) {
                scopeLabel.textContent = t('近 50 轮组合快筛');
                scopeLabel.hidden = false;
            }
            if (paginationEl) paginationEl.hidden = true;
            if (totalEl) totalEl.textContent = String(items.length);
        } else {
            if (scopeLabel) scopeLabel.hidden = true;
            if (paginationEl) paginationEl.hidden = false;
            if (totalEl) totalEl.textContent = String(state.logsState.total || items.length);
        }

        if (!items.length) {
            const emptyMsg = quickMode
                ? t('最近 50 轮中没有符合当前筛选条件的组合决策')
                : t('暂无匹配的 AI 决策记录');
            listEl.innerHTML = `<div class="decision-empty-state">${esc(emptyMsg)}</div>`;
            updateDetailNavButtons();
            state.selectedItem = null;
            state.selectedKey = null;
            state.detailRequestSeq++;
            renderDetailEmpty();
            return;
        }

        listEl.innerHTML = items.map((item) => {
            const selected = item.key === state.selectedKey;
            const excerptAttr = item.kind === 'legacy' ? ' translate="no"' : '';
            return `<article class="ai-stream-item is-${esc(item.tone)}${selected ? ' is-selected' : ''}" role="option" aria-selected="${selected}" tabindex="0" data-item-key="${esc(item.key)}">
                <div class="ai-stream-item-top">
                    <span class="ai-stream-time mono">${esc(item.timeText)}</span>
                    <span class="ai-stream-source">${esc(item.sourceBadge)}</span>
                    <span class="ai-stream-status is-${esc(item.tone)}">${esc(item.statusText)}</span>
                </div>
                <div class="ai-stream-item-mid">
                    <strong class="ai-stream-title">${esc(item.title)}</strong>
                    ${item.metricPill ? `<span class="ai-stream-metric mono">${esc(item.metricPill)}</span>` : ''}
                </div>
                ${item.excerpt ? `<p class="ai-stream-excerpt"${excerptAttr}>${esc(item.excerpt)}</p>` : ''}
            </article>`;
        }).join('');

        // Determine selection after list update
        if (state.pendingSelectEdge) {
            const target = state.pendingSelectEdge === 'last' ? items[items.length - 1] : items[0];
            state.pendingSelectEdge = null;
            if (target) {
                void selectItem(target, { openDrawer: state.drawerOpen, scrollList: true });
                return;
            }
        }

        const existingInList = items.find((i) => i.key === state.selectedKey);
        if (existingInList) {
            state.selectedItem = existingInList;
            updateDetailNavButtons();
            if (options.refreshDetail) {
                void renderDetail(existingInList);
            }
        } else if (options.autoSelect !== false && !isNarrowViewport()) {
            // Desktop: always keep first item selected so first screen shows real content immediately
            void selectItem(items[0], { openDrawer: false, scrollList: false });
        } else {
            updateDetailNavButtons();
        }
    }

    listEl?.addEventListener('click', (event) => {
        const card = event.target.closest('.ai-stream-item[data-item-key]');
        if (!card) return;
        const item = state.visibleItems.find((i) => i.key === card.dataset.itemKey);
        if (item) void selectItem(item, { openDrawer: isNarrowViewport(), scrollList: false });
    });

    listEl?.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const card = event.target.closest('.ai-stream-item[data-item-key]');
        if (!card) return;
        event.preventDefault();
        const item = state.visibleItems.find((i) => i.key === card.dataset.itemKey);
        if (item) void selectItem(item, { openDrawer: isNarrowViewport(), scrollList: false });
    });

    // --- 5. Detail Reader & Mobile Slide-over Drawer ---
    function setDrawerOpen(open) {
        state.drawerOpen = Boolean(open && isNarrowViewport());
        if (detailPane) detailPane.classList.toggle('is-drawer-open', state.drawerOpen);
        if (detailBackdrop) detailBackdrop.hidden = !state.drawerOpen;
        document.body.classList.toggle('ai-detail-drawer-lock', state.drawerOpen);
    }

    detailBackBtn?.addEventListener('click', () => setDrawerOpen(false));
    detailCloseBtn?.addEventListener('click', () => setDrawerOpen(false));
    detailBackdrop?.addEventListener('click', () => setDrawerOpen(false));
    window.addEventListener('resize', () => {
        if (!isNarrowViewport() && state.drawerOpen) setDrawerOpen(false);
    });

    function renderDetailEmpty() {
        if (detailTitle) detailTitle.textContent = t('选择左侧记录查看详情');
        if (detailSubtitle) detailSubtitle.textContent = '';
        if (detailPos) detailPos.textContent = '';
        if (detailBody) {
            detailBody.innerHTML = `<div class="ai-detail-empty">${esc(t('点击左侧任意决策记录，在此原地查看候选比较、持仓保护、执行回执与风控预算，无需跳转页面。'))}</div>`;
        }
        updateDetailNavButtons();
    }

    function updateSelectionHighlight(scrollList) {
        if (!listEl) return;
        let activeEl = null;
        for (const el of listEl.querySelectorAll('.ai-stream-item')) {
            const match = el.dataset.itemKey === state.selectedKey;
            el.classList.toggle('is-selected', match);
            el.setAttribute('aria-selected', String(match));
            if (match) activeEl = el;
        }
        if (scrollList && activeEl) {
            activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }

    function updateDetailNavButtons() {
        const idx = state.visibleItems.findIndex((i) => i.key === state.selectedKey);
        const total = state.visibleItems.length;
        const canCrossPage = state.chipFilter === 'all';
        const hasPrevPage = canCrossPage && state.logsState.page > 1;
        const hasNextPage = canCrossPage && state.logsState.page < state.logsState.totalPages;

        if (detailPos) {
            detailPos.textContent = idx >= 0 ? `${idx + 1} / ${total}` : '';
        }
        if (detailPrevBtn) {
            detailPrevBtn.disabled = idx < 0 || (idx === 0 && !hasPrevPage);
        }
        if (detailNextBtn) {
            detailNextBtn.disabled = idx < 0 || (idx === total - 1 && !hasNextPage);
        }
    }

    function stepSelection(delta) {
        const items = state.visibleItems;
        if (!items.length) return;
        const idx = items.findIndex((i) => i.key === state.selectedKey);
        if (idx < 0) {
            void selectItem(items[0], { openDrawer: state.drawerOpen, scrollList: true });
            return;
        }
        const nextIdx = idx + delta;
        if (nextIdx >= 0 && nextIdx < items.length) {
            void selectItem(items[nextIdx], { openDrawer: state.drawerOpen, scrollList: true });
            return;
        }
        // Cross-page navigation when browsing unified paginated stream
        if (state.chipFilter === 'all' && window.monitor) {
            if (nextIdx < 0 && state.logsState.page > 1) {
                state.pendingSelectEdge = 'last';
                window.monitor.decisionsPage = state.logsState.page - 1;
                void window.monitor.loadDecisionsHistory();
            } else if (nextIdx >= items.length && state.logsState.page < state.logsState.totalPages) {
                state.pendingSelectEdge = 'first';
                window.monitor.decisionsPage = state.logsState.page + 1;
                void window.monitor.loadDecisionsHistory();
            }
        }
    }

    detailPrevBtn?.addEventListener('click', () => stepSelection(-1));
    detailNextBtn?.addEventListener('click', () => stepSelection(1));

    // Keyboard navigation: Up/Down or J/K when viewing decision stream
    document.addEventListener('keydown', (event) => {
        if (!root.classList.contains('active') || state.activeView !== 'stream') return;
        if (event.key === 'Escape' && state.drawerOpen) {
            event.preventDefault();
            setDrawerOpen(false);
            return;
        }
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (['input', 'textarea', 'select', 'button'].includes(tag) && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        if (['input', 'textarea', 'select'].includes(tag)) return;
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === 'ArrowDown' || event.key === 'j') {
            event.preventDefault();
            stepSelection(1);
        } else if (event.key === 'ArrowUp' || event.key === 'k') {
            event.preventDefault();
            stepSelection(-1);
        }
    });

    async function selectItem(item, options = {}) {
        if (!item) return;
        state.selectedKey = item.key;
        state.selectedItem = item;
        updateSelectionHighlight(options.scrollList);
        updateDetailNavButtons();
        if (options.openDrawer) setDrawerOpen(true);
        await renderDetail(item);
    }

    async function renderDetail(item) {
        if (!detailBody || !item) return;
        const seq = ++state.detailRequestSeq;

        if (detailTitle) {
            detailTitle.textContent = item.kind === 'portfolio'
                ? `${t('组合决策')} · ${item.title}`
                : item.title;
        }
        if (detailSubtitle) {
            detailSubtitle.textContent = [item.timeText, item.sourceBadge, item.statusText].filter(Boolean).join(' · ');
        }
        detailBody.scrollTop = 0;

        if (item.kind === 'legacy' && item.log) {
            const mon = window.monitor;
            if (!mon?.renderDecisionPanel) return;
            const actions = mon.parseActionList(item.log.actionsTaken);
            const view = mon.buildDecisionViewModel(item.log, actions);
            detailBody.innerHTML = mon.renderDecisionPanel(item.log, actions, view, {
                eyebrow: t('历史判断'),
                variant: 'detail',
            });
            if (!detailBody._legacyActionsBound) {
                detailBody._legacyActionsBound = true;
                detailBody.addEventListener('click', (event) => {
                    const trigger = event.target?.closest?.('[data-toggle-decision-actions]');
                    if (!trigger) return;
                    const details = detailBody.querySelector?.('[data-decision-actions]');
                    if (!details) return;
                    details.open = true;
                    details.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                });
            }
            window.QuantI18n?.apply?.(detailBody);
            return;
        }

        // Portfolio cycle detail
        const bridge = window.PortfolioAuditBridge;
        let cycle = item.cycle || bridge?.getCycleById?.(item.cycleId);
        if (!cycle && item.cycleId && bridge?.fetchCycleById) {
            detailBody.innerHTML = `<div class="ai-detail-loading">${esc(t('正在读取该轮组合计划与执行回执…'))}</div>`;
            cycle = await bridge.fetchCycleById(item.cycleId);
            if (seq !== state.detailRequestSeq) return;
            if (cycle) item.cycle = cycle;
        }
        if (!cycle || !bridge?.renderCycleDetail) {
            detailBody.innerHTML = `<div class="ai-detail-empty">${esc(t('该轮组合详情暂不可用或尚未加载，请点击刷新重试。'))}</div>`;
            return;
        }
        // Update header with rich cycle description if resolved from fetch
        const rich = bridge.describeCycle(cycle);
        if (detailTitle) detailTitle.textContent = `${t('组合决策')} · ${rich.head}`;
        if (detailSubtitle) {
            detailSubtitle.textContent = [rich.timeText, rich.sourceText, rich.modeText, rich.statusText].filter(Boolean).join(' · ');
        }
        bridge.renderCycleDetail(cycle, detailBody);
        window.QuantI18n?.apply?.(detailBody);
    }

    // --- 6. Refresh & Search Controls ---
    byId('ai-stream-refresh')?.addEventListener('click', () => {
        window.monitor?.loadDecisionsHistory?.();
        window.PortfolioAuditBridge?.reload?.();
    });

    // When search input changes in quick-filter mode, re-filter immediately
    const searchInput = byId('decisions-search');
    searchInput?.addEventListener('input', () => {
        if (state.chipFilter !== 'all') {
            renderMasterList({ autoSelect: true });
        }
    });
    byId('decisions-clear')?.addEventListener('click', () => {
        if (state.chipFilter !== 'all') {
            renderMasterList({ autoSelect: true });
        }
    });

    // --- 7. External Event Integrations ---
    document.addEventListener('quant:portfolio-cycles-updated', (event) => {
        const cycles = event.detail?.cycles;
        if (Array.isArray(cycles)) {
            state.portfolioCycles = cycles;
        }
        updateKpiStrip();
        renderMasterList({ autoSelect: !state.selectedItem, refreshDetail: state.selectedItem?.kind === 'portfolio' });
    });

    document.addEventListener('quant:portfolio-monitor-updated', (event) => {
        state.monitorData = event.detail?.data || null;
        const rows = state.monitorData?.rows;
        // The monitor polls independently. Refresh all 50 details together
        // when a new cycle, receipt, or dispatch state changes the window.
        if (Array.isArray(rows) && !state.monitorData.start && (rows.length !== state.portfolioCycles.length ||
            rows.some((r,i) => {
                const c = state.portfolioCycles[i];
                return !c || c.id !== r.id || c.status !== r.status || c.reason !== r.reason ||
                    c.recheckStatus !== r.recheckStatus || c.audit?.group !== r.audit?.group ||
                    c.audit?.filled !== r.audit?.filled;
            }))) void window.PortfolioAuditBridge?.reload?.();
        updateKpiStrip();
    });

    document.addEventListener('quant:locale', () => {
        updateKpiStrip();
        renderMasterList({ autoSelect: false, refreshDetail: true });
    });

    // --- 8. Public API ---
    window.AiDecisionWorkbench = {
        activateView,
        onLogsLoaded(payload) {
            state.logsState = {
                logs: Array.isArray(payload.logs) ? payload.logs : [],
                total: Number(payload.total || 0),
                page: Number(payload.page || 1),
                pageSize: Number(payload.pageSize || 20),
                totalPages: Number(payload.totalPages || 1),
                q: payload.q || '',
            };
            renderMasterList({ autoSelect: true });
            updateKpiStrip();
        },
        activateView,
        openEquityAudit() {
            if (window.QuantUI?.AppNav?.go) {
                window.QuantUI.AppNav.go({ tab: 'tab-ai-logs' });
            } else {
                document.querySelector('.main-tab-btn[data-tab="tab-ai-logs"]')?.click();
            }
            activateView('equity');
            window.scrollTo({ top: 0, behavior: 'smooth' });
        },
        openLatestStream() {
            activateView('stream');
            if (state.chipFilter !== 'all') setChipFilter('all', { skipRender: true });
            if (state.kindFilter !== 'all') setKindFilter('all', { skipRender: true });
            renderMasterList({ autoSelect: false });
            if (state.visibleItems.length) {
                void selectItem(state.visibleItems[0], { openDrawer: isNarrowViewport(), scrollList: true });
            }
            window.scrollTo({ top: 0, behavior: 'smooth' });
        },
        async openPortfolioCycle(cycleId) {
            if (!cycleId) return;
            activateView('stream');
            // Ensure cycle is loaded
            let cycle = window.PortfolioAuditBridge?.getCycleById?.(cycleId);
            if (!cycle && window.PortfolioAuditBridge?.fetchCycleById) {
                cycle = await window.PortfolioAuditBridge.fetchCycleById(cycleId);
            }
            const targetKey = `p:${cycleId}`;
            let targetItem = state.visibleItems.find((i) => i.key === targetKey);
            if (!targetItem && (state.chipFilter !== 'all' || state.kindFilter === 'legacy')) {
                state.chipFilter = 'all';
                state.kindFilter = 'all';
                syncChipButtons();
                kindButtons.forEach((b) => {
                    const active = b.dataset.aiKind === 'all';
                    b.classList.toggle('is-active', active);
                    b.setAttribute('aria-pressed', String(active));
                });
                const chipsWrap = byId('ai-stream-chips');
                if (chipsWrap) chipsWrap.hidden = false;
                renderMasterList({ autoSelect: false });
                targetItem = state.visibleItems.find((i) => i.key === targetKey);
            }
            if (!targetItem && cycle) {
                targetItem = normalizeFromCycle(cycle);
            } else if (!targetItem) {
                targetItem = {
                    key: targetKey,
                    kind: 'portfolio',
                    cycleId,
                    cycle: null,
                    timeText: '--',
                    sourceBadge: t('组合'),
                    statusText: '',
                    tone: 'neutral',
                    title: t('组合决策'),
                    excerpt: '',
                };
            }
            await selectItem(targetItem, { openDrawer: isNarrowViewport(), scrollList: true });
            window.scrollTo({ top: 0, behavior: 'smooth' });
        },
    };
})();
