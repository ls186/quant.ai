/**
 * Quant.AI 实时榜单与一键多标的 AI 组合分析工作台
 * 支持单所（Binance / OKX / Gate.io）与跨三所公开行情对比、SSE 实时刷新及只读 AI 组合研判。
 */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const t = (key, params) => (window.QuantI18n ? window.QuantI18n.t(key, params) : key);
    const esc = (v) => (window.QuantUI?.escapeHtml ? window.QuantUI.escapeHtml(v) : String(v ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

    const STORAGE_KEY = 'quant.marketBoards.state.v1';
    const MAX_BASKET = 8;

    const SINGLE_BOARDS = [
        { id: 'gainers', label: '领涨榜' },
        { id: 'losers', label: '领跌榜' },
        { id: 'volume', label: '成交额榜' },
        { id: 'funding_abs', label: '资金费率极值' },
        { id: 'funding_low', label: '负费率榜' },
        { id: 'momentum_5m', label: '5M 异动' },
        { id: 'volatility', label: '高振幅榜' },
        { id: 'spread', label: '最优价差' },
        { id: 'oi', label: 'OI 持仓榜' },
        { id: 'new_listing', label: '新币上线' },
        { id: 'us_equity', label: '美股永续' },
    ];

    const CROSS_BOARDS = [
        { id: 'cross_arb', label: '跨所费率套利' },
        { id: 'cross_spread', label: '跨所价差对比' },
    ];

    const ROLE_LABELS = {
        core_long: { text: '核心多头', tone: 'ok' },
        core_short: { text: '核心空头', tone: 'danger' },
        hedge_long: { text: '对冲多腿', tone: 'ok' },
        hedge_short: { text: '对冲空腿', tone: 'danger' },
        watch: { text: '观察等待', tone: 'warn' },
        avoid: { text: '建议回避', tone: 'danger' },
    };

    const EXEC_LABELS = {
        gtx: 'GTX 回调限价',
        ioc_protected: '保护 IOC 入场',
        wait: '等待结构确认',
        avoid: '暂不入场',
    };

    const STANCE_LABELS = {
        bullish: { text: '偏多配置', tone: 'ok' },
        bearish: { text: '偏空防守', tone: 'danger' },
        neutral: { text: '中性观望', tone: 'warn' },
        cautious: { text: '谨慎降险', tone: 'warn' },
        market_neutral: { text: '多空对冲中性', tone: 'purple' },
    };

    const MODE_LABELS = {
        rank: '横向强弱优选',
        pair: '多空强弱对冲',
        parity: '风险平价配比',
        funding: '费率拥挤避坑',
        cross_arb: '跨三所费率套利排雷',
    };

    const TAG_LABELS = {
        new_listing: { text: '新币', tone: 'purple' },
        high_funding: { text: '高费率', tone: 'warn' },
        negative_funding: { text: '负费率', tone: 'ok' },
        high_volatility: { text: '高波', tone: 'warn' },
        tight_spread: { text: '低点差', tone: 'ok' },
        held: { text: '在持', tone: 'ok' },
        us_equity: { text: '美股', tone: 'purple' },
        settlement_mismatch: { text: '周期错配', tone: 'warn' },
    };

    const VENUE_SHORT = { binance: 'BN', okx: 'OKX', gate: 'GATE' };
    const VENUE_NAME = { binance: 'Binance', okx: 'OKX', gate: 'Gate.io' };

    function loadSavedPrefs() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }

    const saved = loadSavedPrefs();
    const state = {
        initialized: false,
        active: false,
        activeExchange: 'binance',
        scope: saved.scope || 'cross',
        board: saved.board || 'cross_arb',
        query: '',
        minVol: Number(saved.minVol || 0) || 0,
        maxSpreadBps: saved.maxSpreadBps ? Number(saved.maxSpreadBps) : '',
        excludeStables: saved.excludeStables !== false,
        limit: Number(saved.limit || 30) || 30,
        sortBy: '',
        sortDir: 'desc',
        intervalSec: [0, 5, 8, 15].includes(saved.intervalSec) ? saved.intervalSec : 5,
        paused: false,
        capabilities: null,
        venueHealth: null,
        presets: [],
        snapshot: null,
        prevPrices: new Map(),
        basket: Array.isArray(saved.basket) ? saved.basket.slice(0, MAX_BASKET) : [],
        aiMode: saved.aiMode || 'rank',
        includeHoldings: true,
        includeMacro: true,
        aiBusy: false,
        aiStage: 'idle', // idle | collecting | quant | complete | error
        aiQuant: null,
        aiReport: null,
        historicalReport: false,
        aiHistory: [],
        sse: null,
        sseKey: '',
        fallbackTimer: null,
        snapshotRequest: null,
        snapshotKey: '',
        activation: 0,
        initializedScope: Boolean(saved.scope),
        analysis: null,
        historySequence: 0,
        basketClass: saved.board === 'us_equity' ? 'us_equity' : 'crypto_perp',
        liveLabel: '',
        liveState: 'idle',
    };

    function persistPrefs() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                scope: state.scope,
                board: state.board,
                minVol: state.minVol,
                maxSpreadBps: state.maxSpreadBps,
                excludeStables: state.excludeStables,
                limit: state.limit,
                intervalSec: state.intervalSec,
                basket: state.basket,
                aiMode: state.aiMode,
            }));
        } catch {}
    }

    function showToast(title, message, type = 'info') {
        window.monitor?.showToast?.(title, message, type);
    }

    function getAuthHeaders(extra = {}) {
        const headers = { ...extra };
        try {
            const base = window.monitor?.getAuthHeaders?.();
            if (base && typeof base === 'object') Object.assign(headers, base);
        } catch {}
        if (!headers.Authorization && !headers.authorization) {
            const token = window.monitor?.authToken
                || sessionStorage.getItem('auth_token')
                || localStorage.getItem('auth_token')
                || '';
            if (token) headers.Authorization = `Bearer ${token}`;
        }
        return headers;
    }

    function fmtPrice(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '--';
        if (n >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
        if (n >= 10) return n.toFixed(3);
        if (n >= 1) return n.toFixed(4);
        if (n >= 0.01) return n.toFixed(5);
        return n.toFixed(6);
    }

    function fmtUsdCompact(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '--';
        if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
        if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
        if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
        return `$${n.toFixed(0)}`;
    }

    function fmtPct(v, digits = 2) {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
        const n = Number(v);
        return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
    }

    function fmtFundingRate(r) {
        if (r === null || r === undefined || !Number.isFinite(Number(r))) return '--';
        const pct = Number(r) * 100;
        return `${pct > 0 ? '+' : ''}${pct.toFixed(4)}%`;
    }

    function sparkSvg(points, isUp) {
        if (!Array.isArray(points) || points.length < 2) {
            return `<span class="text-dim mono" style="font-size:11px;">--</span>`;
        }
        const min = Math.min(...points);
        const max = Math.max(...points);
        const span = max - min || 1;
        const pts = points.map((v, i) => {
            const x = (i / (points.length - 1)) * 60 + 2;
            const y = 19 - ((v - min) / span) * 15;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        const stroke = isUp ? '#0aff60' : '#ff2a2a';
        return `<svg class="mb-sparkline" viewBox="0 0 64 22" aria-hidden="true"><polyline fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${pts}"/></svg>`;
    }

    function buildQueryString(extra = {}) {
        const params = new URLSearchParams();
        params.set('scope', state.scope);
        params.set('board', state.board);
        if (state.query) params.set('query', state.query);
        if (state.minVol > 0) params.set('minVol', String(state.minVol));
        if (state.maxSpreadBps) params.set('maxSpreadBps', String(state.maxSpreadBps));
        params.set('excludeStables', state.excludeStables ? 'true' : 'false');
        params.set('limit', String(state.limit));
        if (state.sortBy) {
            params.set('sortBy', state.sortBy);
            params.set('sortDir', state.sortDir);
        }
        for (const [k, v] of Object.entries(extra)) {
            if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
        }
        return params.toString();
    }

    function setLiveIndicator(liveState, text) {
        state.liveLabel = text;
        state.liveState = liveState;
        const badge = $('mb-live-badge');
        const label = $('mb-live-text');
        if (badge) badge.dataset.state = liveState;
        if (label) label.textContent = t(text);
    }

    // =========================================================================
    // DATA LOADING & SSE LIVE STREAM
    // =========================================================================

    async function loadMeta(activation) {
        try {
            const resp = await fetch('/api/market-boards/meta', {
                credentials: 'same-origin',
                headers: getAuthHeaders(),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) return;
            if (activation !== state.activation || !state.active) return;
            state.activeExchange = data.activeExchange || state.activeExchange;
            state.capabilities = data.capabilities || state.capabilities;
            state.venueHealth = data.venueHealth || state.venueHealth;
            state.presets = Array.isArray(data.presets) ? data.presets : [];
            if (!state.initializedScope) {
                state.initializedScope = true;
                state.scope = state.activeExchange;
                state.board = 'gainers';
            }
            renderScopeButtons();
            renderCategoryPills();
            renderPresetsRow();
            renderHealthStrip();
        } catch (err) {
            console.warn('MarketBoards loadMeta error:', err);
        }
    }

    async function loadHistoryList() {
        try {
            const resp = await fetch('/api/market-boards/ai-reports?limit=15', {
                credentials: 'same-origin',
                headers: getAuthHeaders(),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) return;
            state.aiHistory = Array.isArray(data.reports) ? data.reports : [];
            renderHistorySelect();
        } catch {}
    }

    async function fetchSnapshotOnce() {
        if (!state.active || document.visibilityState === 'hidden') return;
        state.snapshotRequest?.abort();
        const request = new AbortController();
        const key = buildQueryString();
        state.snapshotRequest = request;
        try {
            const resp = await fetch(`/api/market-boards/snapshot?${key}`, {
                signal: request.signal,
                credentials: 'same-origin',
                headers: getAuthHeaders(),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) {
                throw new Error(data.message || `HTTP ${resp.status}`);
            }
            if (request.signal.aborted || key !== buildQueryString() || !state.active) return;
            applySnapshot(data.snapshot);
            if (!state.paused && state.intervalSec === 0) {
                setLiveIndicator('idle', '手动刷新模式');
            }
        } catch (err) {
            if (request.signal.aborted || key !== buildQueryString() || !state.active) return;
            setLiveIndicator('error', '刷新异常');
            showToast(t('实时榜单'), t(err.message || '读取实时榜单失败'), 'error');
        } finally {
            if (state.snapshotRequest === request) state.snapshotRequest = null;
        }
    }

    function stopStream() {
        state.snapshotRequest?.abort();
        state.snapshotRequest = null;
        if (state.sse) {
            try { state.sse.close(); } catch {}
            state.sse = null;
            state.sseKey = '';
        }
        if (state.fallbackTimer) {
            clearInterval(state.fallbackTimer);
            state.fallbackTimer = null;
        }
    }

    function startStream(forceRestart = false) {
        if (!state.active || document.visibilityState === 'hidden') {
            stopStream();
            return;
        }
        if (state.snapshotKey !== buildQueryString()) {
            state.snapshot = null;
            if ($('mb-table-head')) $('mb-table-head').innerHTML = '';
            if ($('mb-last-updated')) $('mb-last-updated').textContent = '--';
            if ($('mb-total-matched')) $('mb-total-matched').textContent = '--';
            renderHealthStrip();
            renderBoardTable();
        }
        if (state.paused) {
            stopStream();
            setLiveIndicator('paused', '已暂停刷新');
            return;
        }
        if (state.intervalSec <= 0) {
            stopStream();
            setLiveIndicator('idle', '手动刷新');
            void fetchSnapshotOnce();
            return;
        }

        const qs = buildQueryString({ intervalSec: state.intervalSec });
        if (!forceRestart && state.sse && state.sseKey === qs) return;

        stopStream();
        state.sseKey = qs;

        if (typeof EventSource === 'undefined') {
            void fetchSnapshotOnce();
            state.fallbackTimer = setInterval(() => {
                if (!state.snapshotRequest) void fetchSnapshotOnce();
            }, state.intervalSec * 1000);
            setLiveIndicator('live', '定时刷新中');
            return;
        }

        setLiveIndicator('connecting', '正在连接实时流…');
        const es = new EventSource(`/api/market-boards/stream?${qs}`);
        state.sse = es;

        es.addEventListener('snapshot', (ev) => {
            if (state.sse !== es || qs !== buildQueryString({ intervalSec: state.intervalSec })) return;
            try {
                const snap = JSON.parse(ev.data);
                state.snapshotRequest?.abort();
                applySnapshot(snap);
                setLiveIndicator('live', '实时推送中');
            } catch {}
        });

        es.addEventListener('error', () => {
            if (state.sse !== es) return;
            if (es.readyState === EventSource.CLOSED) {
                setLiveIndicator('error', '流已断开，重连中');
                setTimeout(() => {
                    if (state.active && !state.paused && state.sse === es) {
                        startStream(true);
                    }
                }, 4000);
            } else {
                setLiveIndicator('connecting', '重连实时流…');
            }
        });
    }

    function applySnapshot(snapshot) {
        if (!snapshot || snapshot.scope !== state.scope || snapshot.board !== state.board) return;
        if (state.snapshot && snapshot.generatedAt < state.snapshot.generatedAt) return;
        state.snapshotKey = buildQueryString();
        const flashes = new Map();
        const rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
        for (const r of rows) {
            const k = `${r.exchange}:${r.assetClass}:${r.symbol}`;
            const prev = state.prevPrices.get(k);
            if (prev !== undefined && prev !== r.price) {
                flashes.set(k, r.price > prev ? 'up' : 'down');
            }
            if (state.prevPrices.size >= 3000 && !state.prevPrices.has(k)) {
                state.prevPrices.delete(state.prevPrices.keys().next().value);
            }
            state.prevPrices.set(k, r.price);
        }
        state.snapshot = snapshot;
        state.activeExchange = snapshot.activeExchange || state.activeExchange;
        if (snapshot.capabilities) state.capabilities = snapshot.capabilities;
        if (snapshot.venueHealth) state.venueHealth = snapshot.venueHealth;

        const tsEl = $('mb-last-updated');
        if (tsEl) {
            const observed = snapshot.observedAt;
            tsEl.textContent = observed ? (window.QuantUI?.formatTime?.(observed) || new Date(observed).toLocaleTimeString()) : '--';
        }
        renderScopeButtons();
        renderCategoryPills();
        renderHealthStrip();
        renderBoardTable(flashes);
    }

    // =========================================================================
    // RENDERERS
    // =========================================================================

    function renderScopeButtons() {
        const container = $('mb-scope-group');
        if (!container) return;
        const scopes = [
            { id: 'binance', label: 'Binance' },
            { id: 'okx', label: 'OKX' },
            { id: 'gate', label: 'Gate.io' },
            { id: 'cross', label: t('跨三所对比'), isCross: true },
        ];
        container.innerHTML = scopes.map((s) => {
            const active = state.scope === s.id ? 'active' : '';
            const isMain = s.id === state.activeExchange;
            const cls = `mb-scope-btn${s.isCross ? ' is-cross' : ''} ${active}`;
            return `<button type="button" class="${cls}" data-mb-scope="${s.id}" data-readonly-exempt="1">
                <span>${esc(s.label)}</span>
                ${isMain ? `<span class="mb-active-dot">${esc(t('主所'))}</span>` : ''}
            </button>`;
        }).join('');
    }

    function scrollActiveCategoryIntoView(container) {
        if (!container || container.scrollWidth <= container.clientWidth + 2) return;
        const activePill = container.querySelector('.mb-cat-pill.active');
        if (!activePill) return;
        const target = activePill.offsetLeft - Math.max(0, (container.clientWidth - activePill.offsetWidth) / 2);
        container.scrollLeft = Math.max(0, target);
    }

    function renderCategoryPills() {
        const container = $('mb-category-row');
        if (!container) return;
        const venueCaps = state.scope !== 'cross' && state.capabilities ? state.capabilities[state.scope] : null;
        const singleHtml = SINGLE_BOARDS.map((b) => {
            const unsupportedEq = b.id === 'us_equity' && venueCaps && !venueCaps.supportsTradFiEquityPerp;
            const unsupportedOi = b.id === 'oi' && venueCaps && !venueCaps.supportsBulkOpenInterest;
            const active = state.scope !== 'cross' && state.board === b.id ? 'active' : '';
            const unCls = unsupportedEq || unsupportedOi ? ' is-unsupported' : '';
            const title = unsupportedEq
                ? t('当前交易所不支持美股永续，点击将查看降级说明或切换 Binance')
                : unsupportedOi
                    ? t('当前交易所暂不支持全量 OI 接口，建议切换 OKX / Gate.io')
                    : '';
            return `<button type="button" class="mb-cat-pill ${active}${unCls}" data-mb-board="${b.id}" data-mb-target-scope="single" data-readonly-exempt="1" title="${esc(title)}">${esc(t(b.label))}</button>`;
        }).join('');

        const crossHtml = CROSS_BOARDS.map((b) => {
            const active = state.scope === 'cross' && state.board === b.id ? 'active' : '';
            return `<button type="button" class="mb-cat-pill is-cross-pill ${active}" data-mb-board="${b.id}" data-mb-target-scope="cross" data-readonly-exempt="1">${esc(t(b.label))}</button>`;
        }).join('');

        const prevScrollLeft = container.scrollLeft;
        container.innerHTML = `${singleHtml}<span class="mb-cat-divider" aria-hidden="true"></span>${crossHtml}`;
        const activeKey = `${state.scope}:${state.board}:${document.documentElement.lang || ''}:${Math.round(container.clientWidth / 40)}`;
        if (container.dataset.scrolledKey !== activeKey) {
            container.dataset.scrolledKey = activeKey;
            scrollActiveCategoryIntoView(container);
        } else {
            container.scrollLeft = prevScrollLeft;
        }
    }

    function renderPresetsRow() {
        const row = $('mb-presets-row');
        if (!row) return;
        if (!state.presets.length) {
            row.hidden = true;
            row.innerHTML = '';
            return;
        }
        row.hidden = false;
        row.innerHTML = `<span class="text-dim" style="font-size:11.5px;">${esc(t('自定义榜'))}:</span>` +
            state.presets.map((p) => `
                <span class="mb-preset-chip" data-preset-apply="${esc(p.id)}" data-readonly-exempt="1" title="${esc(`${p.scope.toUpperCase()} · ${p.board}`)}">
                    <span translate="no">${esc(p.name)}</span>
                    <button type="button" class="mb-preset-del" data-preset-del="${esc(p.id)}" data-readonly-exempt="1" aria-label="${esc(t('删除自定义榜'))}">×</button>
                </span>
            `).join('');
    }

    function renderHealthStrip() {
        const badgesEl = $('mb-health-badges');
        const noticeEl = $('mb-degraded-notice');
        const countEl = $('mb-total-matched');
        if (badgesEl) {
            const health = state.venueHealth || {};
            const venues = state.scope === 'cross' ? ['binance', 'okx', 'gate'] : [state.scope];
            const parts = venues.map((v) => {
                const h = health[v];
                const tone = !h || h.fetchedAt === null ? 'warn' : (h.ok && !h.stale ? 'ok' : (h.coolingDown ? 'error' : 'warn'));
                const statusTxt = !h || h.fetchedAt === null
                    ? t('待同步')
                    : h.ok
                        ? (h.stale ? `${h.symbolCount} · ${t('部分指标缺失')}` : `${h.symbolCount}`)
                        : t('暂不可达');
                return `<span class="mb-meta-item" data-tone="${tone}"><span class="mb-meta-dot" aria-hidden="true"></span><span>${esc(VENUE_NAME[v] || v)} ${esc(statusTxt)}</span></span>`;
            });
            const caps = [];
            if (state.scope !== 'cross' && state.capabilities?.[state.scope]) {
                const cap = state.capabilities[state.scope];
                caps.push(t('批量费率'));
                caps.push(cap.supportsBulkOpenInterest ? t('全量 OI') : t('OI 需切所/跨所'));
                if (cap.supportsTradFiEquityPerp) caps.push(t('支持美股永续'));
            } else if (state.scope === 'cross') {
                caps.push(t('周期已归一化年化'));
                caps.push(t('公共只读 · 免多所 Key'));
            }
            const capHtml = caps.length
                ? `<span class="mb-meta-sep" aria-hidden="true">|</span><span class="mb-meta-cap">${esc(caps.join(' · '))}</span>`
                : '';
            badgesEl.innerHTML = parts.join('') + capHtml;
        }
        if (countEl && state.snapshot) {
            const shown = state.scope === 'cross' ? (state.snapshot.crossRows?.length || 0) : (state.snapshot.rows?.length || 0);
            countEl.textContent = `${shown} / ${state.snapshot.totalMatched ?? shown}`;
        }
        if (noticeEl) {
            const isDegraded = Boolean(state.snapshot?.degradedNotice);
            const msg = state.snapshot?.degradedNotice || (state.scope === 'cross'
                ? '回本估算假设平仓时两所中间价收敛，双腿总费用 12 bps，未计滑点。费率可能变化。' : '');
            if (msg) {
                noticeEl.hidden = false;
                noticeEl.dataset.tone = isDegraded ? 'warn' : 'info';
                noticeEl.textContent = t(msg);
            } else {
                noticeEl.hidden = true;
                noticeEl.textContent = '';
            }
        }
    }

    function sortArrow(field) {
        if (state.sortBy !== field) return '';
        return state.sortDir === 'asc' ? ' ▲' : ' ▼';
    }

    function renderBoardTable(flashes = new Map()) {
        const thead = $('mb-table-head');
        const tbody = $('mb-table-body');
        if (!thead || !tbody) return;

        if (!state.snapshot) {
            tbody.innerHTML = `<tr><td colspan="11" class="mb-empty-state">${esc(t(state.paused ? '已暂停，请手动刷新或恢复推送。' : '正在同步交易所实时榜单…'))}</td></tr>`;
            return;
        }

        if (state.scope === 'cross') {
            renderCrossTable(thead, tbody);
            return;
        }

        const isEquity = state.board === 'us_equity';
        thead.innerHTML = `<tr>
            <th style="width:28px;">${esc(t('选'))}</th>
            <th>#</th>
            <th>${esc(t('标的'))}</th>
            <th class="mb-sortable" data-sort="price">${esc(t('最新价'))}${sortArrow('price')}</th>
            <th>${esc(t('走势'))}</th>
            <th class="mb-sortable" data-sort="priceChange24h">${esc(t('24H 涨跌'))}${sortArrow('priceChange24h')}</th>
            <th class="mb-sortable" data-sort="priceChange5m">${esc(t('5M / 1H'))}${sortArrow('priceChange5m')}</th>
            <th class="mb-sortable" data-sort="quoteVolume24h">${esc(t('24H 成交额'))}${sortArrow('quoteVolume24h')}</th>
            <th class="mb-sortable" data-sort="fundingAnnualizedPct">${esc(t('资金费率 (年化)'))}${sortArrow('fundingAnnualizedPct')}</th>
            <th class="mb-sortable" data-sort="${state.board === 'oi' ? 'openInterestUsd' : 'spreadBps'}">${esc(state.board === 'oi' ? t('OI / 价差') : t('价差 / OI'))}${sortArrow(state.board === 'oi' ? 'openInterestUsd' : 'spreadBps')}</th>
            <th>${esc(t('快捷操作'))}</th>
        </tr>`;

        const rows = Array.isArray(state.snapshot.rows) ? state.snapshot.rows : [];
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="11" class="mb-empty-state">${esc(t('当前筛选条件下暂无符合标的，请尝试放宽成交额或价差阈值。'))}</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map((r, idx) => {
            const inBasket = state.basket.includes(r.symbol);
            const localVenue = r.exchange === state.activeExchange &&
                (r.assetClass !== 'us_equity' || window.monitor?.tokenizedStockModuleEnabled === true);
            const fk = `${r.exchange}:${r.symbol}`;
            const fl = flashes.get(fk);
            const flCls = fl === 'up' ? ' mb-flash-up' : fl === 'down' ? ' mb-flash-down' : '';
            const chgCls = r.priceChange24h >= 0 ? 'text-green' : 'text-red';
            const frCls = r.fundingRate !== null && Math.abs(r.fundingRate) >= 0.0005 ? 'warn' : (r.fundingRate !== null && r.fundingRate < 0 ? 'text-green' : 'text-dim');
            const tagsHtml = (r.tags || []).slice(0, 2).map((tag) => {
                const meta = TAG_LABELS[tag] || { text: tag, tone: '' };
                return `<span class="mb-row-tag" data-tone="${meta.tone}">${esc(t(meta.text))}</span>`;
            }).join('');
            const sectorTag = r.sectorLabel ? `<span class="mb-row-tag" data-tone="purple">${esc(t(r.sectorLabel))}</span>` : '';
            const extraCol = state.board === 'oi'
                ? `${fmtUsdCompact(r.openInterestUsd)} <span class="text-dim">/ ${r.spreadBps !== null ? `${r.spreadBps}bps` : '--'}</span>`
                : `${r.spreadBps !== null ? `${r.spreadBps}bps` : '--'} <span class="text-dim">/ ${r.openInterestUsd ? fmtUsdCompact(r.openInterestUsd) : '--'}</span>`;
            const shortMom = `${fmtPct(r.priceChange5m, 2)} <span class="text-dim">/ ${fmtPct(r.priceChange1h, 2)}</span>`;
            const intervalBadge = r.fundingRate != null && r.fundingIntervalHours && r.fundingIntervalHours !== 8
                ? `<span class="mb-row-tag" data-tone="warn">${r.fundingIntervalHours}h</span>`
                : '';

            return `<tr class="${inBasket ? 'is-selected' : ''}${flCls}">
                <td><input type="checkbox" class="mb-row-chk" data-sym="${esc(r.symbol)}" data-readonly-exempt="1" ${inBasket ? 'checked' : ''} aria-label="${esc(r.symbol)}"></td>
                <td class="mono text-dim">${idx + 1}</td>
                <td>
                    <div class="mb-sym-cell">
                        <span class="mb-sym-name" translate="no">${esc(r.symbol)}</span>
                        ${sectorTag}${tagsHtml}
                    </div>
                </td>
                <td class="mono">${fmtPrice(r.price)}</td>
                <td>${sparkSvg(r.sparkline, r.priceChange24h >= 0)}</td>
                <td class="mono ${chgCls}">${fmtPct(r.priceChange24h, 2)}</td>
                <td class="mono" style="font-size:11.5px;">${shortMom}</td>
                <td class="mono">${fmtUsdCompact(r.quoteVolume24h)}${r.quoteVolumeIsEstimate ? `<span class="text-dim" title="${esc(t('估算'))}">~</span>` : ''}</td>
                <td class="mono ${frCls}">
                    ${fmtFundingRate(r.fundingRate)}
                    ${r.fundingAnnualizedPct !== null ? `<span class="text-dim">(${fmtPct(r.fundingAnnualizedPct, 1)})</span>` : ''}
                    ${intervalBadge}
                </td>
                <td class="mono" style="font-size:11.5px;">${extraCol}</td>
                <td>
                    <div class="mb-row-actions">
                        <button type="button" class="mb-mini-btn${inBasket ? ' is-selected' : ''}" data-mb-toggle="${esc(r.symbol)}" data-readonly-exempt="1">${esc(inBasket ? t('已入篮') : t('+ 入篮'))}</button>
                        ${localVenue ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-chart="${esc(r.symbol)}" data-mb-equity="${isEquity ? '1' : '0'}" data-readonly-exempt="1" title="${esc(t('跳转查看K线'))}">${esc(t('K线'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary" data-mb-open="${esc(r.symbol)}" data-mb-equity="${isEquity ? '1' : '0'}" data-mb-side="${r.priceChange24h >= 0 ? 'long' : 'short'}" data-readonly-exempt="1" title="${esc(t('预填手动开仓抽屉'))}">${esc(t('开仓'))}</button>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    function renderCrossTable(thead, tbody) {
        thead.innerHTML = `<tr>
            <th style="width:28px;">${esc(t('选'))}</th>
            <th>#</th>
            <th>${esc(t('标的'))}</th>
            <th>${esc(t('套利腿 (多 / 空)'))}</th>
            <th>${esc(t('三所费率对比'))}</th>
            <th class="mb-sortable" data-sort="annualizedSpreadPct">${esc(t('日化 / 年化费率差'))}${sortArrow('annualizedSpreadPct')}</th>
            <th class="mb-sortable" data-sort="maxPriceSpreadBps">${esc(t('入场价差 / 双腿价差'))}${sortArrow('maxPriceSpreadBps')}</th>
            <th class="mb-sortable" data-sort="breakEvenDays">${esc(t('预估回本'))}${sortArrow('breakEvenDays')}</th>
            <th class="mb-sortable" data-sort="minLegVolume24h">${esc(t('最小腿成交额 / 流动性'))}${sortArrow('minLegVolume24h')}</th>
            <th class="mb-sortable" data-sort="arbScore">${esc(t('套利分'))}${sortArrow('arbScore')}</th>
            <th>${esc(t('操作'))}</th>
        </tr>`;

        const rows = Array.isArray(state.snapshot.crossRows) ? state.snapshot.crossRows : [];
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="11" class="mb-empty-state">${esc(t('当前筛选条件下暂无跨所套利/价差标的，请放宽条件或等待三所行情同步。'))}</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map((r, idx) => {
            const inBasket = state.basket.includes(r.symbol);
            const venueLines = ['binance', 'okx', 'gate'].map((ex) => {
                const v = r.venues?.[ex];
                if (!v) return '';
                const isL = r.longExchange === ex;
                const isS = r.shortExchange === ex;
                const mark = isL ? '<span class="text-green">L</span>' : isS ? '<span class="text-red">S</span>' : '<span class="text-dim">·</span>';
                return `<div class="mb-venue-mini-line">${mark}<span class="mb-venue-code">${VENUE_SHORT[ex]}</span><span>${fmtFundingRate(v.fundingRate)}</span><span class="text-dim">${v.fundingRate != null ? `(${v.fundingIntervalHours}h)` : ''}</span></div>`;
            }).filter(Boolean).join('');

            const entryCls = r.entryPriceSpreadBps !== null && r.entryPriceSpreadBps >= 0 ? 'text-green' : 'text-red';
            const liqTone = r.liquidityGrade === 'A' ? 'ok' : r.liquidityGrade === 'B' ? 'warn' : 'danger';
            const mismatchTag = r.settlementMismatch
                ? `<span class="mb-row-tag" data-tone="warn" title="${esc(t('两所资金费率结算周期不同，已按日化归一化，需注意时间错配风险'))}">${esc(t('周期错配'))}</span>`
                : '';

            return `<tr class="${inBasket ? 'is-selected' : ''}">
                <td><input type="checkbox" class="mb-row-chk" data-sym="${esc(r.symbol)}" data-readonly-exempt="1" ${inBasket ? 'checked' : ''} aria-label="${esc(r.symbol)}"></td>
                <td class="mono text-dim">${idx + 1}</td>
                <td>
                    <div class="mb-sym-cell">
                        <span class="mb-sym-name" translate="no">${esc(r.symbol)}</span>
                        <span class="mb-row-tag">${r.exchangesCount}${esc(t('所'))}</span>
                        ${mismatchTag}
                    </div>
                </td>
                <td class="mono" style="font-size:11.5px;">
                    <span class="text-green">${esc(t('多'))} ${VENUE_SHORT[r.longExchange]}</span>
                    <span class="text-dim"> / </span>
                    <span class="text-red">${esc(t('空'))} ${VENUE_SHORT[r.shortExchange]}</span>
                </td>
                <td><div class="mb-venue-mini-stack">${venueLines}</div></td>
                <td class="mono">
                    <span class="text-green">${fmtPct(r.dailyFundingSpreadPct, 3)}</span>
                    <div class="text-cyan" style="font-size:11px;">APR ${fmtPct(r.annualizedSpreadPct, 1)}</div>
                </td>
                <td class="mono" style="font-size:11.5px;">
                    <span class="${entryCls}">${r.entryPriceSpreadBps !== null ? `${r.entryPriceSpreadBps >= 0 ? '+' : ''}${r.entryPriceSpreadBps}bps` : '--'}</span>
                    <div class="text-dim">Δ ${r.maxPriceSpreadBps}bps (${VENUE_SHORT[r.lowestPriceExchange]}→${VENUE_SHORT[r.highestPriceExchange]})</div>
                </td>
                <td class="mono">
                    ${r.breakEvenDays !== null ? `${r.breakEvenDays}${esc(t('天'))}` : '--'}
                    <div class="text-dim" style="font-size:10.5px;">${esc(t('成本'))} ${r.estimatedRoundTripCostBps}bps</div>
                </td>
                <td class="mono">
                    ${fmtUsdCompact(r.minLegVolume24h)}
                    <span class="mb-row-tag" data-tone="${liqTone}">${r.liquidityGrade}</span>
                </td>
                <td class="mono text-cyan" style="font-weight:700;">${r.arbScore == null ? '--' : r.arbScore.toFixed(1)}</td>
                <td>
                    <div class="mb-row-actions">
                        <button type="button" class="mb-mini-btn${inBasket ? ' is-selected' : ''}" data-mb-toggle="${esc(r.symbol)}" data-readonly-exempt="1">${esc(inBasket ? t('已入篮') : t('+ 入篮'))}</button>
                        ${r.venues?.[state.activeExchange] ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-chart="${esc(r.symbol)}" data-mb-equity="0" data-readonly-exempt="1">${esc(t('K线'))}</button>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    // =========================================================================
    // BASKET & AI ANALYSIS WORKBENCH
    // =========================================================================

    function toggleSymbolInBasket(rawSym) {
        const sym = String(rawSym || '').trim().toUpperCase().replace(/-USDT-SWAP$/i, '').replace(/[-_]?USDT$/i, '');
        if (!sym || !/^[A-Z0-9]{1,20}$/.test(sym)) return;
        const idx = state.basket.indexOf(sym);
        if (idx >= 0) {
            state.basket.splice(idx, 1);
        } else {
            if (state.basket.length >= MAX_BASKET) {
                showToast(t('AI 组合分析篮'), t('单次组合分析最多支持 {max} 个标的', { max: MAX_BASKET }), 'warning');
                return;
            }
            state.basket.push(sym);
        }
        persistPrefs();
        renderBasket();
        renderBoardTable();
    }

    function setBasket(symbols, mode) {
        const uniq = Array.from(new Set(symbols.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))).slice(0, MAX_BASKET);
        state.basket = uniq;
        if (mode) state.aiMode = mode;
        persistPrefs();
        renderBasket();
        renderModeCards();
        renderBoardTable();
    }

    function renderBasket() {
        const counter = $('mb-basket-counter');
        const box = $('mb-basket-chips');
        if (counter) counter.textContent = `${state.basket.length} / ${MAX_BASKET}`;
        if (!box) return;
        if (!state.basket.length) {
            box.innerHTML = `<span class="text-dim" style="font-size:12px;">${esc(t('在左侧榜单勾选 1–8 个标的，或点击「一键选 Top3 / 强弱配对」开始组合分析。'))}</span>`;
            return;
        }
        box.innerHTML = state.basket.map((sym) => `
            <span class="mb-basket-chip" translate="no">
                <span>${esc(sym)}</span>
                <button type="button" data-mb-rm="${esc(sym)}" data-readonly-exempt="1" aria-label="${esc(t('移除'))}">×</button>
            </span>
        `).join('');
    }

    function syncBasketClass() {
        const nextClass = state.board === 'us_equity' ? 'us_equity' : 'crypto_perp';
        if (state.basketClass !== nextClass) {
            state.basketClass = nextClass;
            state.basket = [];
            state.analysis?.abort();
            state.historySequence++;
            state.aiQuant = null;
            state.aiReport = null;
            state.aiStage = 'idle';
            renderAiReport();
            state.aiMode = 'rank';
            renderBasket();
        }
        if (state.scope !== 'cross' && state.aiMode === 'cross_arb') state.aiMode = 'rank';
        renderModeCards();
    }

    function renderModeCards() {
        document.querySelectorAll('#mb-mode-grid .mb-mode-card').forEach((card) => {
            card.disabled = card.dataset.mbMode === 'cross_arb' && state.board === 'us_equity';
            card.classList.toggle('active', card.dataset.mbMode === state.aiMode);
        });
    }

    function renderHistorySelect() {
        const sel = $('mb-ai-history-select');
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = `<option value="">${esc(t('历史研报档案 ({count})', { count: state.aiHistory.length }))}</option>` +
            state.aiHistory.map((item) => {
                const label = `${item.symbols.join('/')} · ${t(MODE_LABELS[item.mode] || item.mode)} (${item.createdAt.slice(5, 16).replace('T', ' ')})`;
                return `<option value="${esc(item.id)}">${esc(label)}</option>`;
            }).join('');
        if (cur) sel.value = cur;
    }

    async function runAiPortfolioAnalysis(forceRefresh = false) {
        if (!state.basket.length) {
            showToast(t('AI 组合分析'), t('请先从左侧榜单勾选或添加至少 1 个标的'), 'warning');
            return;
        }
        if (state.aiBusy) return;
        const controller = new AbortController();
        state.analysis = controller;
        state.historySequence++;
        state.aiBusy = true;
        state.aiStage = 'collecting';
        state.aiQuant = null;
        state.aiReport = null;
        state.historicalReport = false;
        renderAiReport();
        updateRunButtonState();

        const payload = {
            assetClass: state.basketClass,
            symbols: state.basket,
            scope: state.scope,
            mode: state.aiMode,
            includeHoldings: Boolean($('mb-ai-include-holdings')?.checked),
            includeMacro: Boolean($('mb-ai-include-macro')?.checked),
            customFocus: ($('mb-ai-custom-focus')?.value || '').trim().slice(0, 200),
            forceRefresh,
        };

        try {
            const resp = await fetch('/api/market-boards/ai-analyze?stream=1', {
                signal: controller.signal,
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream',
                    'X-Quant-No-Overlay': '1',
                }),
                body: JSON.stringify(payload),
            });

            if (!resp.ok) {
                const errData = await resp.json().catch(() => ({}));
                throw new Error(errData.message || `HTTP ${resp.status}`);
            }

            const contentType = (resp.headers.get('content-type') || '').toLowerCase();
            if (!contentType.includes('text/event-stream') || !resp.body) {
                const data = await resp.json();
                controller.signal.throwIfAborted();
                if (!data.success || !data.report) throw new Error(data.message || t('AI 组合分析失败'));
                state.aiQuant = data.report.quant;
                state.aiReport = data.report;
                state.aiStage = 'complete';
                renderAiReport();
                void loadHistoryList();
                return;
            }

            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let currentEvent = 'message';

            while (true) {
                const { done, value } = await reader.read();
                controller.signal.throwIfAborted();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() || '';
                for (const rawLine of lines) {
                    const line = rawLine.trim();
                    if (!line) {
                        currentEvent = 'message';
                        continue;
                    }
                    if (line.startsWith('event:')) {
                        currentEvent = line.slice(6).trim();
                        continue;
                    }
                    if (line.startsWith('data:')) {
                        const rawJson = line.slice(5).trim();
                        if (!rawJson) continue;
                        try {
                            const msg = JSON.parse(rawJson);
                            if (currentEvent === 'quant' || msg.stage === 'quant') {
                                state.aiQuant = msg.quant;
                                state.aiStage = 'quant';
                                renderAiReport();
                            } else if (currentEvent === 'complete' || msg.stage === 'complete') {
                                state.aiReport = msg.report;
                                state.aiQuant = msg.report?.quant || state.aiQuant;
                                state.aiStage = 'complete';
                                renderAiReport();
                                void loadHistoryList();
                            } else if (currentEvent === 'error') {
                                throw new Error(msg.message || t('AI 组合分析失败'));
                            }
                        } catch (innerErr) {
                            if (currentEvent === 'error') throw innerErr;
                        }
                    }
                }
            }

            if (state.aiStage !== 'complete') {
                throw new Error(t('分析流提前结束，请重试'));
            }
        } catch (err) {
            if (controller.signal.aborted) {
                state.aiStage = 'idle';
                state.aiQuant = null;
                state.aiReport = null;
                renderAiReport();
                return;
            }
            state.aiStage = 'error';
            renderAiReport(t(err.message || 'AI 组合分析失败'));
            showToast(t('AI 组合分析'), t(err.message || 'AI 组合分析失败'), 'error');
        } finally {
            state.analysis = null;
            state.aiBusy = false;
            updateRunButtonState();
        }
    }

    function updateRunButtonState() {
        if ($('mb-ai-history-select')) $('mb-ai-history-select').disabled = state.aiBusy;
        const btn = $('mb-ai-run-btn');
        const forceBtn = $('mb-ai-force-btn');
        if (btn) {
            btn.disabled = state.aiBusy;
            btn.textContent = state.aiBusy ? t('正在执行多标的组合推演…') : t('一键 AI 组合分析（只读不下单）');
        }
        if (forceBtn) forceBtn.disabled = state.aiBusy;
    }

    function renderCorrelationHeatmap(corr) {
        if (!corr || !Array.isArray(corr.symbols) || corr.symbols.length < 2) return '';
        const syms = corr.symbols;
        const cols = syms.length + 1;
        const cells = [`<div class="mb-corr-cell is-hdr">72H</div>`];
        for (const s of syms) cells.push(`<div class="mb-corr-cell is-hdr" translate="no">${esc(s)}</div>`);
        for (let i = 0; i < syms.length; i++) {
            cells.push(`<div class="mb-corr-cell is-hdr" translate="no">${esc(syms[i])}</div>`);
            for (let j = 0; j < syms.length; j++) {
                const v = corr.matrix?.[i]?.[j];
                if (i === j) {
                    cells.push(`<div class="mb-corr-cell is-diag">1.00</div>`);
                } else if (v === null || v === undefined) {
                    cells.push(`<div class="mb-corr-cell">--</div>`);
                } else {
                    const cls = Math.abs(v) >= corr.threshold ? 'is-high' : Math.abs(v) >= 0.55 ? 'is-mid' : 'is-low';
                    cells.push(`<div class="mb-corr-cell ${cls}">${Number(v).toFixed(2)}</div>`);
                }
            }
        }
        const highCount = corr.highCorrelationPairs?.length || 0;
        const incomplete = syms.some((_, i) => syms.some((_, j) => i !== j && corr.matrix?.[i]?.[j] == null));
        const label = highCount ? t('{n} 组高相关 (|r| ≥ 0.75)', { n: highCount })
            : incomplete ? t('相关性样本不足') : t('未发现高相关组合');
        return `
            <div class="mb-section-label">
                <span>${esc(t('72H 收益率相关性热力矩阵'))}</span>
                <span class="qs-badge" data-tone="${highCount || incomplete ? 'warn' : 'ok'}">${esc(label)}</span>
            </div>
            <div class="mb-corr-wrap">
                <div class="mb-corr-grid" style="grid-template-columns: repeat(${cols}, minmax(44px, 1fr));">${cells.join('')}</div>
            </div>
        `;
    }

    function formatQuantContext(feature) {
        const parts = [feature.vpPosition, feature.flowBias].filter(Boolean).flatMap(s => s.split(' · '));
        return parts.map(part => {
            const flow = part.match(/^(.+)\(失衡 ([+-]?[\d.]+%)\)$/);
            if (flow) return t('{bias}（失衡 {value}）', { bias: t(flow[1]), value: flow[2] });
            if (part === 'CVD背离(bullish)') return t('CVD 看涨背离');
            if (part === 'CVD背离(bearish)') return t('CVD 看跌背离');
            return t(part);
        }).join(' · ') || t('等待结构化研判…');
    }

    function freshQuote(at) {
        const age = Date.now() - Number(at);
        return Number.isFinite(age) && age >= -5000 && age <= 40000;
    }

    function canPrefillReport(report, feature, allocation) {
        if (!report?.id || !feature || !allocation || state.historicalReport ||
            report.scope !== state.activeExchange || report.activeExchange !== state.activeExchange ||
            state.scope !== state.activeExchange || feature.exchange !== state.activeExchange ||
            !freshQuote(feature.observedAt) || !(allocation.suggestedWeightPct > 0) ||
            ['watch', 'avoid'].includes(allocation.role)) return false;
        // Crypto's market order is not a protected IOC. The drawer only
        // supports the latter for equities, so never substitute a market order.
        return allocation.executionStyle === 'gtx' ||
            (allocation.executionStyle === 'ioc_protected' && feature.assetClass === 'us_equity');
    }

    function renderAiReport(errorMessage) {
        const area = $('mb-ai-report-area');
        if (!area) return;

        if (state.aiStage === 'idle' && !state.aiReport && !state.aiQuant) {
            area.innerHTML = `<div class="mb-empty-state">${esc(t('选择标的与组合模式后，点击上方按钮即可生成：72H 相关性热力图 + 多周期/微结构/费率拥挤量化预计算 + 运行时 AI 模型组合研报。'))}</div>`;
            return;
        }

        const st1 = state.aiStage === 'collecting' ? 'active' : 'done';
        const st2 = state.aiStage === 'quant' ? 'active' : state.aiStage === 'complete' ? 'done' : (state.aiStage === 'error' ? 'warn' : 'idle');
        const st3 = state.aiStage === 'complete'
            ? (state.aiReport?.llmStatus === 'ok' ? 'done' : 'warn')
            : (state.aiStage === 'quant' ? 'active' : 'idle');

        let html = `
            <div class="mb-stage-strip">
                <div class="mb-stage-item" data-status="${st1}">${esc(t('1. 实时行情与K线'))}</div>
                <div class="mb-stage-item" data-status="${st2}">${esc(t('2. 相关性与量化因子'))}</div>
                <div class="mb-stage-item" data-status="${st3}">${esc(t('3. AI 组合研判'))}</div>
            </div>
        `;

        if (state.aiStage === 'error') {
            html += `<div class="mb-notice-banner">${esc(errorMessage || t('分析失败，请重试'))}</div>`;
            area.innerHTML = html;
            return;
        }

        const report = state.aiReport;
        const quant = report?.quant || state.aiQuant;

        if (report?.ai) {
            const stance = STANCE_LABELS[report.ai.stance] || { text: report.ai.stance, tone: 'warn' };
            html += `
                <div class="mb-callout">
                    <div class="mb-callout-head">
                        <span class="mb-callout-headline" translate="no">${esc(report.ai.headline)}</span>
                        <span class="qs-badge" data-tone="${stance.tone}">${esc(t(stance.text))}</span>
                    </div>
                    <div class="mb-callout-body" translate="no">${esc(report.ai.summary)}</div>
                </div>
            `;
            if (Array.isArray(report.ai.riskAlerts) && report.ai.riskAlerts.length) {
                html += `<ul class="mb-risk-list" translate="no">${report.ai.riskAlerts.map((a) => `<li>⚠ ${esc(a)}</li>`).join('')}</ul>`;
            }
        } else if (report && report.llmStatus === 'fallback_quant_only') {
            html += `<div class="mb-notice-banner">${esc(t('当前为纯量化预计算模式'))}: ${esc(t(report.llmFallbackReason || '未启用模型'))}</div>`;
        } else if (state.aiStage === 'quant') {
            html += `<div class="mb-callout"><div class="mb-callout-body">${esc(t('量化因子与 72H 相关性矩阵已就绪，正在等待运行时 AI 模型输出组合研判…'))}</div></div>`;
        } else if (state.aiStage === 'collecting') {
            html += `<div class="mb-empty-state">${esc(t('正在并行拉取三所实时行情、1H K线、最近的资金费结算记录与账户持仓…'))}</div>`;
            area.innerHTML = html;
            return;
        }

        if (quant) {
            if (quant.holdingsOverlap?.coverage === 'unavailable' || quant.holdingsOverlap?.coverage === 'partial') {
                html += `<div class="mb-notice-banner">${esc(t(quant.holdingsOverlap.coverage === 'partial'
                    ? '持仓核对不完整，最多检查 12 个持仓，部分相关性可能缺失。' : '持仓读取失败，未完成重叠检查。'))}</div>`;
            }
            // Holdings overlap warning
            if (quant.holdingsOverlap?.checked && quant.holdingsOverlap.warningCount > 0) {
                const lines = quant.holdingsOverlap.overlaps.slice(0, 4).map((o) =>
                    `${o.candidateSymbol} ↔ ${o.heldSymbol}(${o.heldSide === 'long' ? t('多') : t('空')}) r=${o.correlation72h !== null ? o.correlation72h.toFixed(2) : '--'}`
                ).join(' · ');
                html += `<div class="mb-notice-banner">${esc(t('现仓冲突体检预警'))}: <span class="mono" translate="no">${esc(lines)}</span></div>`;
            }

            // 72H correlation heatmap
            html += renderCorrelationHeatmap(quant.correlation);

            // Pair trade ideas
            if (report?.ai?.pairIdeas?.length) {
                html += `<div class="mb-section-label"><span>${esc(t('多空配对 / 套利建议'))}</span></div>`;
                html += report.ai.pairIdeas.map((p) => `
                    <div class="mb-pair-card" translate="no">
                        <div class="mono">
                            <span class="text-green">${esc(t('多'))} ${esc(p.longSymbol)}${p.longVenue ? ` (${esc(p.longVenue)})` : ''}</span>
                            <span class="text-dim"> / </span>
                            <span class="text-red">${esc(t('空'))} ${esc(p.shortSymbol)}${p.shortVenue ? ` (${esc(p.shortVenue)})` : ''}</span>
                        </div>
                        <div>${esc(p.thesis)}</div>
                        <div class="text-dim" style="font-size:11px;">${esc(t('风控提示'))}: ${esc(p.riskNote)}</div>
                    </div>
                `).join('');
            }

            // Allocations + Quant facts cards
            const aiAllocMap = new Map((report?.ai?.allocations || []).map((a) => [a.symbol.toUpperCase(), a]));
            html += `<div class="mb-section-label"><span>${esc(t('标的量化因子与配置建议'))}</span><span class="text-dim">${esc(t('仅作研究参考'))}</span></div>`;
            html += `<div class="mb-alloc-list">` + quant.features.map((f) => {
                const a = aiAllocMap.get(f.symbol.toUpperCase());
                const weight = a ? a.suggestedWeightPct : f.volatilityParityWeightPct;
                const roleMeta = a ? (ROLE_LABELS[a.role] || { text: a.role, tone: 'warn' }) : { text: '波动率平价参考', tone: '' };
                const execTxt = a ? (EXEC_LABELS[a.executionStyle] || a.executionStyle) : '';
                const suggestedSide = a && (a.role === 'core_short' || a.role === 'hedge_short') ? 'short' : 'long';
                const suggestedExecType = a?.executionStyle === 'gtx' ? 'limit' : 'market';
                const crossInfo = f.crossArbSummary
                    ? `<span>${esc(t('跨所套利'))}: ${VENUE_SHORT[f.crossArbSummary.longExchange]} ${esc(t('多'))}/${VENUE_SHORT[f.crossArbSummary.shortExchange]} ${esc(t('空'))} APR ${fmtPct(f.crossArbSummary.annualizedSpreadPct, 1)}${f.crossArbSummary.breakEvenDays !== null ? ` (${f.crossArbSummary.breakEvenDays}d)` : ''}</span>`
                    : '';

                return `<div class="mb-alloc-card">
                    <div class="mb-alloc-top">
                        <div class="mb-sym-cell">
                            <strong class="mb-sym-name" translate="no">${esc(f.symbol)}</strong>
                            <span class="mb-row-tag" data-tone="${roleMeta.tone}">${esc(t(roleMeta.text))}</span>
                            ${a?.venueHint ? `<span class="mb-row-tag" data-tone="purple" translate="no">${esc(a.venueHint)}</span>` : ''}
                        </div>
                        <span class="mono text-cyan" style="font-weight:700;">${esc(t('建议权重'))} ${Number(weight)}%</span>
                    </div>
                    <div class="mb-weight-track"><div class="mb-weight-fill" style="width:${Math.max(0, Math.min(100, Number(weight) || 0))}%;"></div></div>
                    <div class="mb-alloc-kv">
                        <span>${esc(t('现价'))} ${fmtPrice(f.price)}</span>
                        <span>24H ${fmtPct(f.priceChange24h, 2)}</span>
                        <span>RSI4H ${f.rsi4h !== null ? f.rsi4h : '--'}</span>
                        <span>${esc(t('10D分位'))} ${f.rangePos10d !== null ? `${Math.round(f.rangePos10d * 100)}%` : '--'}</span>
                        <span>ATR14H ${f.atr14hPct !== null ? `${f.atr14hPct}%` : '--'}</span>
                        <span>${esc(t('费率Z'))} ${f.fundingCrowdingZ !== null ? f.fundingCrowdingZ : '--'} ${f.fundingSamples ? esc(t('（{n} 期）', { n: f.fundingSamples })) : ''}</span>
                        ${crossInfo}
                    </div>
                    ${a ? `
                        <div class="mb-alloc-rationale" translate="no">${esc(a.rationale)}</div>
                        <div class="text-dim" style="font-size:11.5px;">${esc(t('执行方式'))}: <strong class="text-cyan">${esc(t(execTxt))}</strong> · <span translate="no">${esc(a.keyLevelNote)}</span></div>
                    ` : `
                        <div class="text-dim" style="font-size:11.5px;" translate="no">${esc(formatQuantContext(f))}</div>
                    `}
                    ${f.exchange === state.activeExchange && f.assetClass && (f.assetClass !== 'us_equity' || window.monitor?.tokenizedStockModuleEnabled === true) ? `<div class="mb-row-actions">
                        <button type="button" class="mb-mini-btn is-secondary" data-mb-chart="${esc(f.symbol)}" data-mb-equity="${f.assetClass === 'us_equity' ? '1' : '0'}" data-readonly-exempt="1">${esc(t('看 K 线'))}</button>
                        ${canPrefillReport(report, f, a) &&
                            state.snapshot?.rows?.some(row => row.symbol === f.symbol && row.assetClass === f.assetClass && row.exchange === state.activeExchange)
                            ? `<button type="button" class="mb-mini-btn" data-mb-open="${esc(f.symbol)}" data-mb-report="${esc(report.id)}" data-mb-equity="${f.assetClass === 'us_equity' ? '1' : '0'}" data-mb-side="${suggestedSide}" data-mb-exec="${suggestedExecType}" data-readonly-exempt="1">${esc(t('预填手动开仓'))}</button>` : ''}
                    </div>` : ''}
                </div>`;
            }).join('') + `</div>`;
        }

        if (report) {
            const tok = report.usage && (report.usage.inputTokens !== null || report.usage.outputTokens !== null)
                ? `${(report.usage.inputTokens || 0) + (report.usage.outputTokens || 0)} tok`
                : '--';
            html += `
                <div class="mb-report-footer">
                    <div class="text-dim">${esc(t('报告时间'))} <span class="mono" translate="no">${esc(window.QuantUI?.formatTime?.(Date.parse(report.createdAt)) || report.createdAt)}</span></div>
                    <div class="mb-report-footer-row">
                        <span class="mono" translate="no">${esc(report.model || t('纯量化'))} · ${(report.durationMs / 1000).toFixed(1)}s · ${tok}${report.cached ? ` · ${t('缓存命中')}` : ''}</span>
                        <button type="button" class="mb-mini-btn" id="mb-export-md-btn" data-readonly-exempt="1">${esc(t('导出 Markdown'))}</button>
                    </div>
                    <div>${esc(t(report.disclaimer))}</div>
                </div>
            `;
        }

        area.innerHTML = html;
        window.QuantI18n?.apply?.(area);
    }

    function exportCurrentReportMarkdown() {
        const r = state.aiReport;
        if (!r) return;
        const lines = [
            `# ${t('Quant.AI 多标的组合分析报告')}`, '',
            `- **${t('报告时间')}** ${r.createdAt}`,
            `- **${t('范围 / 模式')}** ${r.scope.toUpperCase()} / ${t(MODE_LABELS[r.mode] || r.mode)}`,
            `- **${t('分析标的')}** ${r.symbols.join(', ')}`,
            `- **${t('运行模型')}** ${r.ai ? r.model : t('纯量化')}`, '',
        ];
        if (r.ai) {
            lines.push(`## ${r.ai.headline}`, '', r.ai.summary, '');
            if (r.ai.riskAlerts.length) {
                lines.push(`## ${t('风控提示')}`, ...r.ai.riskAlerts.map(x => `- ${x}`), '');
            }
            if (r.ai.pairIdeas?.length) {
                lines.push(`## ${t('多空配对 / 套利建议')}`);
                for (const p of r.ai.pairIdeas) {
                    const long = `${t('多')} ${p.longSymbol}${p.longVenue ? ` (${p.longVenue})` : ''}`;
                    const short = `${t('空')} ${p.shortSymbol}${p.shortVenue ? ` (${p.shortVenue})` : ''}`;
                    lines.push(`- **${long} / ${short}** ${p.thesis} · ${t('风控提示')} ${p.riskNote}`);
                }
                lines.push('');
            }
            lines.push(`## ${t('标的量化因子与配置建议')}`);
            for (const a of r.ai.allocations) {
                lines.push(`- **${a.symbol}** [${t(ROLE_LABELS[a.role]?.text || a.role)} · ${t('建议权重')} ${a.suggestedWeightPct}% · ${t(EXEC_LABELS[a.executionStyle] || a.executionStyle)}] ${a.rationale} · ${a.keyLevelNote}`);
            }
            lines.push('');
        } else if (r.llmFallbackReason) {
            lines.push(`> ${t(r.llmFallbackReason)}`, '');
        }
        const columns = [t('标的'), t('现价'), '24H %', 'RSI4H', t('10D分位'), 'ATR14H%', t('费率Z'), t('波动率平价参考')];
        lines.push(`## ${t('量化快照指标')}`, `| ${columns.join(' | ')} |`, '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
        for (const f of r.quant.features) {
            lines.push(`| ${f.symbol} | ${fmtPrice(f.price)} | ${fmtPct(f.priceChange24h)} | ${f.rsi4h ?? '--'} | ${f.rangePos10d != null ? `${Math.round(f.rangePos10d * 100)}%` : '--'} | ${f.atr14hPct ?? '--'} | ${f.fundingCrowdingZ ?? '--'} | ${f.volatilityParityWeightPct}% |`);
        }
        lines.push('', `> ${t(r.disclaimer)}`);
        const filename = `quant-ai-portfolio-${r.symbols.slice(0, 4).join('-')}-${r.createdAt.slice(0, 10)}.md`;
        window.QuantUI?.downloadBlob?.(lines.join('\n'), filename, 'text/markdown;charset=utf-8');
        showToast(t('导出成功'), filename, 'success');
    }

    // =========================================================================
    // CUSTOM PRESET MODAL & NAVIGATION ACTIONS
    // =========================================================================

    function openSavePresetModal() {
        const modal = $('mb-preset-modal');
        const input = $('mb-preset-name-input');
        const summary = $('mb-preset-summary');
        if (!modal || !input) return;
        const boardLabel = [...SINGLE_BOARDS, ...CROSS_BOARDS].find((b) => b.id === state.board)?.label || state.board;
        input.value = `${state.scope === 'cross' ? t('跨三所对比') : VENUE_NAME[state.scope]} · ${t(boardLabel)}`;
        if (summary) {
            const describe = () => `${t('范围')}: ${state.scope.toUpperCase()} | ${t('榜单')}: ${t(boardLabel)} | ${t('最低成交额')}: ${state.minVol > 0 ? fmtUsdCompact(state.minVol) : t('不限')} | ${t('最大价差')}: ${state.maxSpreadBps ? `${state.maxSpreadBps}bps` : t('不限')} | Top ${state.limit}`;
            if (window.QuantI18n?.bind) window.QuantI18n.bind(summary, describe);
            else summary.textContent = describe();
        }
        modal.classList.add('show');
        setTimeout(() => input.focus(), 60);
    }

    async function submitSavePreset() {
        const input = $('mb-preset-name-input');
        const name = (input?.value || '').trim();
        if (!name) {
            showToast(t('自定义榜单'), t('请输入榜单名称'), 'warning');
            return;
        }
        try {
            const resp = await fetch('/api/market-boards/presets', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({
                    'Content-Type': 'application/json',
                    'X-Quant-No-Overlay': '1',
                }),
                body: JSON.stringify({
                    name,
                    scope: state.scope,
                    board: state.board,
                    minVolume24h: state.minVol,
                    maxSpreadBps: state.maxSpreadBps ? Number(state.maxSpreadBps) : null,
                    excludeStablecoins: state.excludeStables,
                    limit: state.limit,
                    sortBy: state.sortBy || undefined,
                    sortDir: state.sortDir,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.presets = Array.isArray(data.presets) ? data.presets : state.presets;
            renderPresetsRow();
            const modal = $('mb-preset-modal');
            if (modal) window.QuantUI?.Modal?.closeModalElement?.(modal) || modal.classList.remove('show');
            showToast(t('自定义榜单'), t('已保存自定义实时榜：{name}', { name }), 'success');
        } catch (err) {
            showToast(t('自定义榜单'), t(err.message || '保存失败'), 'error');
        }
    }

    async function removePreset(id) {
        const preset = state.presets.find(p => p.id === id);
        if (!preset || !await window.QuantUI?.Modal?.confirm({
            title: t('删除自定义榜单'), message: t('确认删除榜单「{name}」？', { name: preset.name }),
            confirmText: t('删除'), cancelText: t('取消'), tone: 'danger',
        })) return;
        try {
            const resp = await fetch(`/api/market-boards/presets/${encodeURIComponent(id)}`, {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'X-Quant-No-Overlay': '1' }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.presets = Array.isArray(data.presets) ? data.presets : [];
            renderPresetsRow();
        } catch (err) {
            showToast(t('自定义榜单'), t(err.message || '删除失败'), 'error');
        }
    }

    function openSymbolChart(symbol, isEquity) {
        if (isEquity) {
            if (window.monitor?.tokenizedStockModuleEnabled !== true) return;
            window.QuantUI?.AppNav?.go?.({ tab: 'tab-tokenized-equities', symbol: `${symbol}USDT` });
            return;
        }
        window.QuantUI?.AppNav?.go?.({ tab: 'tab-portfolio', symbol });
    }

    async function openManualDrawer(symbol, side, isEquity, executionType, reportId) {
        const validSource = () => !reportId || (state.aiReport?.id === reportId && canPrefillReport(
            state.aiReport, state.aiReport.quant.features.find(f => f.symbol === symbol),
            state.aiReport.ai?.allocations?.find(a => a.symbol === symbol),
        ));
        const row = state.snapshot?.rows?.find(item => item.exchange === state.activeExchange &&
            item.symbol === symbol && item.assetClass === (isEquity ? 'us_equity' : 'crypto_perp'));
        if (!validSource() || !row || state.scope !== state.activeExchange || (isEquity && window.monitor?.tokenizedStockModuleEnabled !== true) ||
            !freshQuote(row.observedAt) || state.snapshotKey !== buildQueryString() || !(row.price > 0)) {
            showToast(t('手动开仓'), t('请先刷新当前交易所的对应榜单。'), 'warning');
            return;
        }
        if (!window.ManualOpenDrawer?.open) {
            showToast(t('手动开仓'), t('手动开仓抽屉尚未加载'), 'warning');
            return;
        }
        // The public board may be on a different network from the active
        // account. Never prefill from a public price or a historical AI report.
        const activation = state.activation;
        const view = state.snapshotKey;
        let latestPrice;
        try {
            const response = await fetch(`/api/prices?symbols=${encodeURIComponent(symbol)}`, {
                credentials: 'same-origin', headers: getAuthHeaders(), cache: 'no-store',
            });
            const data = await response.json();
            latestPrice = Number(data.prices?.[symbol]);
            const quotedAt = data.observedAt?.[symbol] ?? Date.parse(data.timestamp);
            if (!response.ok || data.stale || data.errors?.[symbol] || !Number.isFinite(latestPrice) ||
                latestPrice <= 0 || !freshQuote(quotedAt)) {
                throw new Error('price_unavailable');
            }
        } catch {
            showToast(t('手动开仓'), t('当前交易账户的报价不可用，请稍后重试。'), 'warning');
            return;
        }
        if (!state.active || !validSource() || activation !== state.activation || view !== buildQueryString() ||
            !state.snapshot?.rows?.some(item => item.symbol === symbol && item.assetClass === row.assetClass &&
                item.exchange === state.activeExchange && freshQuote(item.observedAt))) return;
        window.ManualOpenDrawer.open({
            symbol: isEquity ? `${symbol}USDT` : symbol,
            isEquity: Boolean(isEquity),
            side: side === 'short' ? 'short' : 'long',
            executionType: executionType === 'limit' ? 'limit' : 'market',
            latestPrice,
        });
    }

    // =========================================================================
    // EVENT BINDING & LIFECYCLE
    // =========================================================================

    function syncFilterInputsFromState() {
        if ($('mb-search-input')) $('mb-search-input').value = state.query;
        if ($('mb-min-vol')) $('mb-min-vol').value = String(state.minVol);
        if ($('mb-max-spread')) $('mb-max-spread').value = String(state.maxSpreadBps || '');
        if ($('mb-limit-select')) $('mb-limit-select').value = String(state.limit);
        if ($('mb-exclude-stables')) $('mb-exclude-stables').checked = state.excludeStables;
        if ($('mb-interval-select')) $('mb-interval-select').value = String(state.intervalSec);
        const pauseBtn = $('mb-pause-btn');
        if (pauseBtn) pauseBtn.textContent = state.paused ? t('恢复实时') : t('暂停刷新');
    }

    function bindEvents() {
        const root = $('tab-boards');
        if (!root) return;

        // Scope switch
        $('mb-scope-group')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-mb-scope]');
            if (!btn) return;
            const nextScope = btn.dataset.mbScope;
            if (!nextScope || nextScope === state.scope) return;
            state.initializedScope = true;
            state.scope = nextScope;
            state.sortBy = '';
            if (state.board === 'us_equity' && !state.capabilities?.[nextScope]?.supportsTradFiEquityPerp) state.board = 'gainers';
            if (nextScope === 'cross') {
                if (state.board !== 'cross_arb' && state.board !== 'cross_spread') state.board = 'cross_arb';
                if (state.aiMode === 'rank') state.aiMode = 'cross_arb';
            } else if (state.board === 'cross_arb' || state.board === 'cross_spread') {
                state.board = 'gainers';
            }
            syncBasketClass();
            persistPrefs();
            renderScopeButtons();
            renderCategoryPills();
            startStream(true);
        });

        // Category pills
        $('mb-category-row')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-mb-board]');
            if (!btn) return;
            state.initializedScope = true;
            const board = btn.dataset.mbBoard;
            const targetScope = btn.dataset.mbTargetScope;
            if (targetScope === 'cross') {
                state.scope = 'cross';
                state.board = board;
                state.aiMode = 'cross_arb';
            } else {
                if (state.scope === 'cross') state.scope = state.activeExchange;
                state.board = board;
            }
            state.sortBy = '';
            syncBasketClass();
            persistPrefs();
            renderScopeButtons();
            renderCategoryPills();
            startStream(true);
        });

        // Custom presets row
        $('mb-presets-row')?.addEventListener('click', (e) => {
            const delBtn = e.target.closest('[data-preset-del]');
            if (delBtn) {
                e.stopPropagation();
                void window.QuantUI?.ActionGuard?.run({
                    key: 'boards-presets', button: delBtn, targetEl: delBtn.parentElement, label: t('处理中'),
                }, () => removePreset(delBtn.dataset.presetDel));
                return;
            }
            const chip = e.target.closest('[data-preset-apply]');
            if (!chip) return;
            const preset = state.presets.find((p) => p.id === chip.dataset.presetApply);
            if (!preset) return;
            state.scope = preset.scope;
            state.board = preset.board;
            state.minVol = preset.minVolume24h || 0;
            state.maxSpreadBps = preset.maxSpreadBps || '';
            state.excludeStables = preset.excludeStablecoins !== false;
            state.limit = preset.limit || 30;
            state.sortBy = preset.sortBy || '';
            state.sortDir = preset.sortDir || 'desc';
            syncBasketClass();
            persistPrefs();
            syncFilterInputsFromState();
            renderScopeButtons();
            renderCategoryPills();
            startStream(true);
        });

        // Filter inputs
        const debouncedQuery = window.QuantUI?.debounce
            ? window.QuantUI.debounce(() => startStream(true), 260)
            : () => startStream(true);

        $('mb-search-input')?.addEventListener('input', (e) => {
            state.query = e.target.value.trim();
            state.snapshotRequest?.abort();
            debouncedQuery();
        });
        $('mb-min-vol')?.addEventListener('change', (e) => {
            state.minVol = Number(e.target.value) || 0;
            persistPrefs();
            startStream(true);
        });
        $('mb-max-spread')?.addEventListener('change', (e) => {
            state.maxSpreadBps = e.target.value ? Number(e.target.value) : '';
            persistPrefs();
            startStream(true);
        });
        $('mb-limit-select')?.addEventListener('change', (e) => {
            state.limit = Number(e.target.value) || 30;
            persistPrefs();
            startStream(true);
        });
        $('mb-exclude-stables')?.addEventListener('change', (e) => {
            state.excludeStables = Boolean(e.target.checked);
            persistPrefs();
            startStream(true);
        });
        $('mb-interval-select')?.addEventListener('change', (e) => {
            state.intervalSec = Number(e.target.value);
            persistPrefs();
            startStream(true);
        });

        $('mb-pause-btn')?.addEventListener('click', () => {
            state.paused = !state.paused;
            syncFilterInputsFromState();
            startStream(true);
        });
        $('mb-refresh-btn')?.addEventListener('click', () => void fetchSnapshotOnce());
        $('mb-save-preset-btn')?.addEventListener('click', openSavePresetModal);
        $('mb-preset-save-confirm')?.addEventListener('click', event => {
            void window.QuantUI?.ActionGuard?.run({
                key: 'boards-presets', button: event.currentTarget, targetEl: $('mb-preset-modal')?.querySelector('.modal-content'),
                label: t('处理中'),
            }, submitSavePreset);
        });
        $('mb-preset-save-cancel')?.addEventListener('click', () => {
            const modal = $('mb-preset-modal');
            if (modal) window.QuantUI?.Modal?.closeModalElement?.(modal) || modal.classList.remove('show');
        });

        // Quick basket buttons
        $('mb-quick-top3')?.addEventListener('click', () => {
            const list = state.scope === 'cross'
                ? (state.snapshot?.crossRows || []).slice(0, 3).map((r) => r.symbol)
                : (state.snapshot?.rows || []).slice(0, 3).map((r) => r.symbol);
            if (!list.length) return;
            setBasket(list, state.scope === 'cross' ? 'cross_arb' : 'rank');
        });
        $('mb-quick-top5')?.addEventListener('click', () => {
            const list = state.scope === 'cross'
                ? (state.snapshot?.crossRows || []).slice(0, 5).map((r) => r.symbol)
                : (state.snapshot?.rows || []).slice(0, 5).map((r) => r.symbol);
            if (!list.length) return;
            setBasket(list, state.scope === 'cross' ? 'cross_arb' : 'parity');
        });
        $('mb-quick-pair')?.addEventListener('click', () => {
            const rows = state.scope === 'cross' ? (state.snapshot?.crossRows || []) : (state.snapshot?.rows || []);
            if (rows.length < 2) return;
            const picks = [rows[0].symbol, rows[1]?.symbol, rows[rows.length - 1]?.symbol, rows[rows.length - 2]?.symbol].filter(Boolean);
            setBasket(picks, state.scope === 'cross' ? 'cross_arb' : 'pair');
        });

        // Table delegation (sort, checkbox, toggle, chart, manual open)
        $('mb-table-head')?.addEventListener('click', (e) => {
            const th = e.target.closest('th[data-sort]');
            if (!th) return;
            const field = th.dataset.sort;
            if (state.sortBy === field) {
                state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
            } else {
                state.sortBy = field;
                state.sortDir = field === 'spreadBps' || field === 'breakEvenDays' ? 'asc' : 'desc';
            }
            startStream(true);
        });

        root.addEventListener('click', (e) => {
            const chk = e.target.closest('.mb-row-chk');
            if (chk) {
                toggleSymbolInBasket(chk.dataset.sym);
                return;
            }
            const toggleBtn = e.target.closest('[data-mb-toggle]');
            if (toggleBtn) {
                toggleSymbolInBasket(toggleBtn.dataset.mbToggle);
                return;
            }
            const rmBtn = e.target.closest('[data-mb-rm]');
            if (rmBtn) {
                toggleSymbolInBasket(rmBtn.dataset.mbRm);
                return;
            }
            const chartBtn = e.target.closest('[data-mb-chart]');
            if (chartBtn) {
                openSymbolChart(chartBtn.dataset.mbChart, chartBtn.dataset.mbEquity === '1');
                return;
            }
            const openBtn = e.target.closest('[data-mb-open]');
            if (openBtn) {
                void window.QuantUI?.ActionGuard?.run({
                    key: 'boards-open-preview', button: openBtn, targetEl: openBtn.parentElement,
                    label: t('正在核对账户报价…'),
                }, () => openManualDrawer(
                    openBtn.dataset.mbOpen,
                    openBtn.dataset.mbSide,
                    openBtn.dataset.mbEquity === '1',
                    openBtn.dataset.mbExec,
                    openBtn.dataset.mbReport,
                ));
                return;
            }
            if (e.target.closest('#mb-export-md-btn')) {
                exportCurrentReportMarkdown();
            }
        });

        // Manual basket add
        const addFromInput = () => {
            const inp = $('mb-basket-add-input');
            if (!inp) return;
            const raw = inp.value.trim();
            if (!raw) return;
            for (const piece of raw.split(/[\s,，/]+/)) {
                if (piece) toggleSymbolInBasket(piece);
            }
            inp.value = '';
        };
        $('mb-basket-add-btn')?.addEventListener('click', addFromInput);
        $('mb-basket-add-input')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                addFromInput();
            }
        });

        $('mb-basket-clear-btn')?.addEventListener('click', () => {
            setBasket([]);
        });

        // AI Mode selector
        $('mb-mode-grid')?.addEventListener('click', (e) => {
            const card = e.target.closest('.mb-mode-card');
            if (!card) return;
            state.aiMode = card.dataset.mbMode;
            persistPrefs();
            renderModeCards();
        });

        $('mb-ai-run-btn')?.addEventListener('click', () => void runAiPortfolioAnalysis(false));
        $('mb-ai-force-btn')?.addEventListener('click', () => void runAiPortfolioAnalysis(true));

        // Load saved report from history
        $('mb-ai-history-select')?.addEventListener('change', async (e) => {
            const id = e.target.value;
            const sequence = ++state.historySequence;
            if (!id || state.aiBusy) return;
            try {
                const resp = await fetch(`/api/market-boards/ai-reports/${encodeURIComponent(id)}`, {
                    credentials: 'same-origin',
                    headers: getAuthHeaders(),
                });
                const data = await resp.json().catch(() => ({}));
                if (sequence === state.historySequence && resp.ok && data.success && data.report) {
                    state.aiReport = data.report;
                    state.historicalReport = true;
                    state.aiQuant = data.report.quant;
                    state.aiStage = 'complete';
                    renderAiReport();
                }
            } catch {}
        });

        // Locale switch: re-render labels only, never trigger API requests
        document.addEventListener('quant:locale', () => {
            if (state.liveLabel) setLiveIndicator(state.liveState, state.liveLabel);
            renderScopeButtons();
            renderCategoryPills();
            renderPresetsRow();
            renderHealthStrip();
            renderBoardTable();
            renderBasket();
            renderHistorySelect();
            renderAiReport();
            syncFilterInputsFromState();
            updateRunButtonState();
        });

        const onViewportResize = window.QuantUI?.debounce
            ? window.QuantUI.debounce(() => {
                if (state.active) scrollActiveCategoryIntoView($('mb-category-row'));
            }, 120)
            : () => {
                if (state.active) scrollActiveCategoryIntoView($('mb-category-row'));
            };
        window.addEventListener('resize', onViewportResize, { passive: true });
    }

    function ensureInit() {
        if (state.initialized) return;
        state.initialized = true;
        syncFilterInputsFromState();
        renderScopeButtons();
        renderCategoryPills();
        renderModeCards();
        renderBasket();
        renderAiReport();
        bindEvents();
        window.QuantUI?.Modal?.enhanceModals?.();
    }

    async function activate() {
        ensureInit();
        state.active = true;
        const activation = ++state.activation;
        await Promise.allSettled([loadMeta(activation), loadHistoryList()]);
        if (activation === state.activation && state.active) startStream(true);
    }

    function deactivate() {
        state.active = false;
        state.activation++;
        state.historySequence++;
        state.analysis?.abort();
        stopStream();
    }

    function focusSymbol(symbol) {
        ensureInit();
        const clean = String(symbol || '').trim().toUpperCase().replace(/[-_]?USDT$/i, '');
        if (!clean) return;
        state.query = clean;
        if ($('mb-search-input')) $('mb-search-input').value = clean;
        if (!state.basket.includes(clean)) toggleSymbolInBasket(clean);
        if (state.active) startStream(true);
    }

    window.MarketBoards = {
        activate,
        deactivate,
        refresh: fetchSnapshotOnce,
        focusSymbol,
        getState: () => ({
            scope: state.scope,
            board: state.board,
            basket: [...state.basket],
            aiMode: state.aiMode,
        }),
    };
})();
