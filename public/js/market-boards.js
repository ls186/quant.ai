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

    const SELECTION_STATUS_META = {
        unchanged: { text: '候选一致', tone: 'ok' },
        updated: { text: '报价已更新', tone: 'ok' },
        no_longer_matches: { text: '方向已反转', tone: 'danger' },
        superseded: { text: '有新候选', tone: 'warn' },
        unavailable: { text: '腿不可用', tone: 'danger' },
        selection_expired: { text: '候选快照已过期', tone: 'warn' },
        legacy_reselect_required: { text: '旧版重筛', tone: 'warn' },
    };

    const FALLBACK_CODE_LABELS = {
        quant_only_requested: '纯量化预检',
        insufficient_samples: '样本不足',
        model_not_configured: '未启用模型',
        budget_exceeded: '额度不足',
        provider_cooldown: '服务冷却中',
        quote_expired: '行情过期',
        llm_timeout: '模型超时',
        llm_unavailable: '模型不可用',
        json_parse_error: 'JSON 解析失败',
        schema_mismatch: '结构校验不符',
        evidence_mismatch: '证据白名单不符',
        legs_mismatch: '双腿方向不符',
        user_cancelled: '用户取消',
        save_failed: '存储失败',
    };

    const CURATED_TIER_META = {
        review_ready: { text: '可复核', tone: 'ok' },
        screened_only: { text: '盘口初筛', tone: 'warn' },
        excluded: { text: '已排除', tone: 'danger' },
    };

    const WATCH_STATUS_META = {
        idle: { text: '监听中', tone: 'ok' },
        dwelling: { text: '持续计时中', tone: 'warn' },
        triggered: { text: '已触发', tone: 'danger' },
        invalidated: { text: '条件失效', tone: 'danger' },
    };

    const DIAG_REASON_LABELS = {
        not_observed: '已观察、未在该批次发现',
        observed: '已观察',
        recommended: '推荐候选',
        ranking: '排序候选',
        stale_price: '行情过期',
        missing_quote: '缺少盘口报价',
        completed: '已完成评估',
        selected: '已选中',
        dispatched: '已派发',
        strategy: '策略筛选',
        deadline: '超时截止',
        failed: '执行受阻',
    };

    const DIAG_ACCESS_LABELS = {
        policy_eligible: '政策放行',
        read_only: '只读观察',
        instrument_unverified: '未核实合约',
        temporarily_unavailable: '临时受限',
        catalog_empty: '目录为空',
        catalog_unavailable: '合约目录不可用',
        blacklisted: '已列入黑名单',
        not_whitelisted: '未在白名单',
        paused: '已暂停开仓',
    };

    function translateCuratedText(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        const direct = t(s);
        if (direct !== s) return direct;
        let m;
        m = s.match(/^未来 (\d+)H (?:各腿下次预测|已知结算)净费率 ([+-]?[\d.]+) bps$/);
        if (m) {
            return t('未来 {h}H 各腿下次预测净费率 {val} bps', { h: m[1], val: m[2] });
        }
        if ((m = s.match(/^归一化日化费率差 ([+-]?[\d.]+)%$/))) {
            return t('归一化日化费率差 {val}%', { val: m[1] });
        }
        if ((m = s.match(/^盘口入场价差 ([+-]?[\d.]+) bps$/))) {
            return t('盘口入场价差 {val} bps', { val: m[1] });
        }
        if ((m = s.match(/^收敛情景净结果 ([+-]?[\d.]+) bps（含 4 笔费）$/))) {
            return t('收敛情景净结果 {val} bps（含 4 笔费）', { val: m[1] });
        }
        if ((m = s.match(/^最弱腿 24H 成交额 \$([\d.]+)M · 点差 ([\d.]+) bps$/))) {
            return t('最弱腿 24H 成交额 ${vol}M · 点差 {sp} bps', { vol: m[1], sp: m[2] });
        }
        if ((m = s.match(/^5M 异动 ([+-]?[\d.]+)%$/))) {
            return t('5M 异动 {val}%', { val: m[1] });
        }
        if ((m = s.match(/^年化资金费率 ([+-]?[\d.]+)%$/))) {
            return t('年化资金费率 {val}%', { val: m[1] });
        }
        if ((m = s.match(/^24H 涨跌 ([+-]?[\d.]+)%（占日振幅 (\d+)%）$/))) {
            return t('24H 涨跌 {val}%（占日振幅 {amp}%）', { val: m[1], amp: m[2] });
        }
        if ((m = s.match(/^24H 涨跌 ([+-]?[\d.]+)%$/))) {
            return t('24H 涨跌 {val}%', { val: m[1] });
        }
        if ((m = s.match(/^24H 成交额 \$([\d.]+)M$/))) {
            return t('24H 成交额 ${vol}M', { vol: m[1] });
        }
        if ((m = s.match(/^买一卖一点差 ([\d.]+) bps$/))) {
            return t('买一卖一点差 {sp} bps', { sp: m[1] });
        }
        m = s.match(/^第 (\d+) 次(?:已知|预测)结算覆盖（后续曾回撤）$/);
        if (m) {
            return t('第 {n} 次预测结算覆盖（后续曾回撤）', { n: m[1] });
        }
        m = s.match(/^第 (\d+) 次(?:已知|预测)结算覆盖$/);
        if (m) {
            return t('第 {n} 次预测结算覆盖', { n: m[1] });
        }
        if ((m = s.match(/^两所结算周期错配（(\d+)h \/ (\d+)h），存在单边先付垫资与费率反转风险$/))) {
            return t('两所结算周期错配（{a}h / {b}h），存在单边先付垫资与费率反转风险', { a: m[1], b: m[2] });
        }
        if ((m = s.match(/^若双腿价差未收敛即平仓，净结果预计 ([+-]?[\d.]+) bps$/))) {
            return t('若双腿价差未收敛即平仓，净结果预计 {val} bps', { val: m[1] });
        }
        return s;
    }

    /**
     * Unified symbol normalizer matching backend `normalizeBoardSymbol`.
     * Preserves verified non-ASCII native symbols (e.g. CJK perp bases) while
     * rejecting pure-punctuation, `..`, control/HTML/whitespace characters.
     */
    function normalizeSymbol(raw) {
        const cleaned = String(raw || '')
            .trim()
            .replace(/-USDT-SWAP$/i, '')
            .replace(/[-_]?USDT$/i, '')
            .trim();
        if (!cleaned) return null;
        const normalized = cleaned.replace(/[a-z]+/g, (m) => m.toUpperCase());
        if (Array.from(normalized).length > 24) return null;
        if (normalized.includes('..')) return null;
        if (!/^(?=.*[\p{L}\p{N}])[\p{L}\p{N}._-]+$/u.test(normalized)) return null;
        return normalized;
    }

    function promoteSelectionsInSession(ids) {
        const valid = (ids || []).filter((id) => typeof id === 'string' && /^sel_[a-f0-9]{10,32}$/.test(id)).slice(0, MAX_BASKET);
        if (!valid.length) return Promise.resolve();
        return fetch('/api/market-boards/selections/resolve', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
            body: JSON.stringify({ selectionIds: valid }),
        }).catch(() => {});
    }

    function hydrateBasketEntries(savedData) {
        if (Array.isArray(savedData.basketEntries) && savedData.basketEntries.length) {
            return savedData.basketEntries
                .map((item) => {
                    const symbol = normalizeSymbol(item?.symbol);
                    if (!symbol) return null;
                    return {
                        symbol,
                        candidateKey: item.candidateKey || null,
                        selectionId: item.selectionId || null,
                        scope: item.scope || null,
                        board: item.board || null,
                        longExchange: item.longExchange || null,
                        shortExchange: item.shortExchange || null,
                        legacy: !item.selectionId,
                    };
                })
                .filter(Boolean)
                .slice(0, MAX_BASKET);
        }
        if (Array.isArray(savedData.basket) && savedData.basket.length) {
            return savedData.basket
                .map((s) => normalizeSymbol(s))
                .filter(Boolean)
                .slice(0, MAX_BASKET)
                .map((symbol) => ({
                    symbol,
                    candidateKey: null,
                    selectionId: null,
                    scope: null,
                    board: null,
                    longExchange: null,
                    shortExchange: null,
                    legacy: true,
                }));
        }
        return [];
    }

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
    const initialEntries = hydrateBasketEntries(saved);
    const state = {
        initialized: false,
        active: false,
        activeExchange: 'binance',
        scope: saved.scope || 'cross',
        board: saved.board || 'cross_arb',
        viewMode: saved.viewMode === 'curated' ? 'curated' : 'raw',
        query: '',
        minVol: Number(saved.minVol || 0) || 0,
        maxSpreadBps: saved.maxSpreadBps ? Number(saved.maxSpreadBps) : '',
        excludeStables: saved.excludeStables !== false,
        limit: Number(saved.limit || 30) || 30,
        sortBy: '',
        sortDir: saved.sortDir === 'asc' ? 'asc' : 'desc',
        formulaMode: ['weighted_template', 'expression'].includes(saved.formulaMode) ? saved.formulaMode : 'field',
        weightedTemplateId: typeof saved.weightedTemplateId === 'string' ? saved.weightedTemplateId : '',
        expression: typeof saved.expression === 'string' ? saved.expression : '',
        missingPolicy: saved.missingPolicy === 'bottom' ? 'bottom' : 'exclude',
        formulaMeta: null,
        lastPresetPreview: null,
        hubDiag: null,
        streamViewId: '',
        streamEpoch: 0,
        streamSeq: 0,
        sentimentCache: new Map(),
        intervalSec: [0, 1, 5, 8, 15].includes(saved.intervalSec) ? saved.intervalSec : 5,
        paused: false,
        capabilities: null,
        venueHealth: null,
        presets: [],
        snapshot: null,
        prevPrices: new Map(),
        basketEntries: initialEntries,
        basket: initialEntries.map((e) => e.symbol),
        aiMode: saved.aiMode || 'rank',
        includeHoldings: true,
        includeMacro: true,
        aiBusy: false,
        aiStage: 'idle', // idle | collecting | quant | complete | error
        lastRunKind: 'ai', // 'ai' | 'quant'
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
        expandedRowKey: '',
        diagCache: new Map(),
        diagController: null,
        watchDrafts: new Map(),
        pendingTableRefresh: false,
        watchlist: [],
        alertEvents: [],
        manifests: [],
        activeResearchRun: null,
        researchPollTimer: null,
        paperArbBusy: false,
        paperArbMode: null, // 'preview' | 'simulate'
        paperArbPreview: null,
        paperArbRun: null,
        paperArbError: '',
    };

    function persistPrefs() {
        state.basket = state.basketEntries.map((e) => e.symbol);
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                scope: state.scope,
                board: state.board,
                viewMode: state.viewMode,
                minVol: state.minVol,
                maxSpreadBps: state.maxSpreadBps,
                excludeStables: state.excludeStables,
                limit: state.limit,
                sortDir: state.sortDir,
                formulaMode: state.formulaMode,
                weightedTemplateId: state.weightedTemplateId,
                expression: state.expression,
                missingPolicy: state.missingPolicy,
                intervalSec: state.intervalSec,
                basket: state.basket,
                basketEntries: state.basketEntries,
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
        if (state.viewMode === 'curated') params.set('viewMode', 'curated');
        if (state.query) params.set('query', state.query);
        if (state.minVol > 0) params.set('minVol', String(state.minVol));
        if (state.maxSpreadBps) params.set('maxSpreadBps', String(state.maxSpreadBps));
        params.set('excludeStables', state.excludeStables ? 'true' : 'false');
        params.set('limit', String(state.limit));
        if (state.sortBy) {
            params.set('sortBy', state.sortBy);
            params.set('sortDir', state.sortDir);
        }
        if (state.formulaMode === 'weighted_template' && state.weightedTemplateId) {
            params.set('formulaMode', 'weighted_template');
            params.set('weightedTemplateId', state.weightedTemplateId);
            params.set('sortDir', state.sortDir || 'desc');
            params.set('missingPolicy', state.missingPolicy || 'exclude');
        } else if (state.formulaMode === 'expression' && state.expression) {
            params.set('formulaMode', 'expression');
            params.set('expression', state.expression);
            params.set('sortDir', state.sortDir || 'desc');
            params.set('missingPolicy', state.missingPolicy || 'exclude');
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
            const workspaceNote = document.getElementById('mb-workspace-note');
            if (workspaceNote) workspaceNote.hidden = data.sharedDashboardWorkspace !== true;
            if (data.hub) state.hubDiag = data.hub;
            if (data.formulaMeta) state.formulaMeta = data.formulaMeta;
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

        const qs = buildQueryString({ intervalSec: state.intervalSec, diff: 1 });
        if (!forceRestart && state.sse && state.sseKey === qs) return;

        stopStream();
        state.sseKey = qs;
        state.streamViewId = '';
        state.streamEpoch = 0;
        state.streamSeq = 0;

        if (typeof EventSource === 'undefined') {
            void fetchSnapshotOnce();
            state.fallbackTimer = setInterval(() => {
                if (!state.snapshotRequest) void fetchSnapshotOnce();
            }, Math.max(1, state.intervalSec) * 1000);
            setLiveIndicator('live', '定时刷新中');
            return;
        }

        setLiveIndicator('connecting', '正在连接实时流…');
        const es = new EventSource(`/api/market-boards/stream?${qs}`);
        state.sse = es;

        const rowKeyOf = (r) => String(r?.candidateKey || `${r?.exchange || ''}:${r?.symbol || ''}:${r?.longExchange || ''}:${r?.shortExchange || ''}`);

        es.addEventListener('snapshot', (ev) => {
            if (state.sse !== es || qs !== buildQueryString({ intervalSec: state.intervalSec, diff: 1 })) return;
            try {
                const snap = JSON.parse(ev.data);
                state.snapshotRequest?.abort();
                if (snap.schema === 2) {
                    state.streamViewId = snap.viewId || '';
                    state.streamEpoch = Number(snap.epoch || 0);
                    state.streamSeq = Number(snap.seq || 0);
                    if (snap.hub) state.hubDiag = snap.hub;
                }
                applySnapshot(snap);
                setLiveIndicator('live', snap.schema === 2 ? '增量推送中' : '实时推送中');
            } catch {}
        });

        es.addEventListener('delta', (ev) => {
            if (state.sse !== es || qs !== buildQueryString({ intervalSec: state.intervalSec, diff: 1 })) return;
            try {
                const d = JSON.parse(ev.data);
                // Strictly verify viewId, epoch, and baseSeq continuity; resync full on any gap/mismatch!
                if (
                    d.schema !== 2
                    || !state.snapshot
                    || d.viewId !== state.streamViewId
                    || Number(d.epoch) !== state.streamEpoch
                    || Number(d.baseSeq) !== state.streamSeq
                ) {
                    startStream(true);
                    return;
                }
                state.streamSeq = Number(d.seq);
                if (d.hub) state.hubDiag = d.hub;
                const isCross = Boolean(d.isCross || state.snapshot.scope === 'cross');
                const currentList = isCross ? (state.snapshot.crossRows || []) : (state.snapshot.rows || []);
                const byKey = new Map();
                for (const item of currentList) byKey.set(rowKeyOf(item), item);
                for (const rm of (d.removed || [])) byKey.delete(rm);
                for (const up of (d.upserts || [])) byKey.set(rowKeyOf(up), up);
                const ordered = [];
                for (const k of (d.order || [])) {
                    const hit = byKey.get(k);
                    if (!hit) {
                        // Unknown key in order -> trigger full snapshot recovery
                        startStream(true);
                        return;
                    }
                    ordered.push(hit);
                }
                const merged = {
                    ...state.snapshot,
                    generatedAt: typeof d.asOf === 'number' && Number.isFinite(d.asOf)
                        ? Math.max(state.snapshot.generatedAt || 0, d.asOf)
                        : (state.snapshot.generatedAt || 0),
                    observedAt: d.observedAt !== undefined ? d.observedAt : state.snapshot.observedAt,
                    totalMatched: d.totalMatched ?? ordered.length,
                    rows: isCross ? [] : ordered,
                    crossRows: isCross ? ordered : [],
                    venueHealth: d.health || state.snapshot.venueHealth,
                    degradedNotice: d.degradedNotice,
                };
                applySnapshot(merged);
                setLiveIndicator('live', '增量推送中');
            } catch {
                startStream(true);
            }
        });

        // Heartbeat / degraded NEVER overwrite market field observedAt clocks (v2 Section 5.4)!
        es.addEventListener('heartbeat', (ev) => {
            if (state.sse !== es) return;
            try {
                const hb = JSON.parse(ev.data);
                if (hb.health) state.venueHealth = hb.health;
                if (hb.hub) state.hubDiag = hb.hub;
                renderHealthStrip();
                setLiveIndicator('live', '增量推送中');
            } catch {}
        });

        es.addEventListener('degraded', (ev) => {
            if (state.sse !== es) return;
            try {
                const dg = JSON.parse(ev.data);
                if (dg.health) state.venueHealth = dg.health;
                if (dg.hub) state.hubDiag = dg.hub;
                renderHealthStrip();
                setLiveIndicator('connecting', '已降级限频');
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
        if (document.activeElement?.closest?.('.mb-detail-row')) {
            state.pendingTableRefresh = true;
        } else {
            state.pendingTableRefresh = false;
            renderBoardTable(flashes);
        }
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
                    <button type="button" class="mb-preset-del" data-preset-del="${esc(p.id)}" aria-label="${esc(t('删除自定义榜'))}">×</button>
                </span>
            `).join('');
        syncWriteGating();
    }

    function isWriteConfigLocked() {
        return Boolean(
            window.monitor?.configLocked
            || document.documentElement?.dataset?.configLocked === '1'
            || document.body?.hasAttribute?.('data-readonly-mode')
        );
    }

    function syncWriteGating() {
        const locked = isWriteConfigLocked();
        const saveBtn = $('mb-save-preset-btn');
        const confirmBtn = $('mb-preset-save-confirm');
        if (saveBtn) {
            saveBtn.disabled = locked;
            saveBtn.title = locked ? t('当前为配置只读态，无法保存自定义榜') : '';
        }
        if (confirmBtn) {
            confirmBtn.disabled = locked;
            confirmBtn.title = locked ? t('当前为配置只读态，无法保存自定义榜') : '';
        }
        document.querySelectorAll('#mb-presets-row [data-preset-del]').forEach((btn) => {
            btn.disabled = locked;
            btn.title = locked ? t('当前为配置只读态，无法删除自定义榜') : '';
        });
        for (const id of ['mb-watch-eval-btn', 'mb-obs-record-btn', 'mb-manifest-register-btn', 'mb-register-report-manifest-btn']) {
            const el = $(id);
            if (el) {
                el.disabled = locked;
                el.title = locked ? t('当前为配置只读态，无法修改关注或登记研究数据') : '';
            }
        }
        const paperSimBtn = $('mb-paper-simulate-btn');
        if (paperSimBtn) {
            paperSimBtn.disabled = locked || state.paperArbBusy;
            paperSimBtn.title = locked ? t('当前为配置只读态，禁止写入纸面模拟账本（可继续只读预览）') : '';
        }
        const paperPrevBtn = $('mb-paper-preview-btn');
        if (paperPrevBtn) {
            paperPrevBtn.disabled = state.paperArbBusy;
        }
        document.querySelectorAll('#tab-boards [data-mb-watch], #tab-boards [data-mb-save-watch], #tab-boards [data-mb-watch-del], #tab-boards [data-mb-register-row-manifest], #tab-boards [data-mb-alert-review], #tab-boards [data-mb-run-forward], #tab-boards [data-mb-run-replay]').forEach((btn) => {
            btn.disabled = locked;
            btn.title = locked ? t('当前为配置只读态，无法修改关注或登记研究数据') : '';
        });
    }

    function renderViewModeToggle() {
        document.querySelectorAll('#mb-view-mode-group [data-mb-view]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.mbView === state.viewMode);
        });
    }

    function isWatchedKey(rowKey) {
        return state.watchlist.some((w) => w.candidateKey === rowKey);
    }

    function findRowByKey(rowKey) {
        if (!state.snapshot || !rowKey) return null;
        if (state.scope === 'cross') {
            return (state.snapshot.crossRows || []).find((r) => (r.candidateKey || `cross:${r.symbol}:${r.longExchange}->${r.shortExchange}:${state.board}`) === rowKey) || null;
        }
        return (state.snapshot.rows || []).find((r) => (r.candidateKey || `single:${r.exchange}:${r.assetClass}:${r.contract || r.symbol}`) === rowKey) || null;
    }

    async function loadWatchlistAndManifests(activation) {
        try {
            const [wResp, mResp] = await Promise.all([
                fetch('/api/market-boards/watchlist', { credentials: 'same-origin', headers: getAuthHeaders() }),
                fetch('/api/board-research/manifests?limit=15', { credentials: 'same-origin', headers: getAuthHeaders() }),
            ]);
            const [wData, mData] = await Promise.all([
                wResp.json().catch(() => ({})),
                mResp.json().catch(() => ({})),
            ]);
            if (activation !== undefined && (activation !== state.activation || !state.active)) return;
            if (wResp.ok && wData.success) {
                state.watchlist = Array.isArray(wData.items) ? wData.items : [];
                state.alertEvents = Array.isArray(wData.events) ? wData.events : [];
            }
            if (mResp.ok && mData.success) {
                state.manifests = Array.isArray(mData.manifests) ? mData.manifests : [];
            }
            renderRegistryPanel();
            if (state.snapshot) renderBoardTable();
        } catch {}
    }

    async function loadRowDiagnostics(rowKey, row) {
        if (!row) return;
        const cached = state.diagCache.get(rowKey);
        if (cached && cached.status !== 'loading' && Date.now() - cached.fetchedAt < 30_000) {
            return;
        }
        const isCross = state.scope === 'cross';
        const isEquity = !isCross && row.assetClass === 'us_equity';
        const activeVenue = state.activeExchange;

        // Abort any previous row's in-flight explain request (v2 Section 4.3)
        state.diagController?.abort();
        const ctrl = new AbortController();
        state.diagController = ctrl;

        const cacheDiag = (val) => {
            if (state.diagCache.size >= 50 && !state.diagCache.has(rowKey)) {
                state.diagCache.delete(state.diagCache.keys().next().value);
            }
            state.diagCache.set(rowKey, val);
        };

        // Determine if active exchange covers this candidate
        const coversSingle = !isCross && row.exchange === activeVenue;
        const coversCrossLeg = isCross && (row.longExchange === activeVenue || row.shortExchange === activeVenue);
        if (!coversSingle && !coversCrossLeg) {
            cacheDiag({
                status: 'not_covered',
                isCross,
                activeVenue,
                uncoveredVenue: isCross ? `${VENUE_NAME[row.longExchange] || row.longExchange} / ${VENUE_NAME[row.shortExchange] || row.shortExchange}` : (VENUE_NAME[row.exchange] || row.exchange),
                fetchedAt: Date.now(),
            });
            renderBoardTable();
            return;
        }

        cacheDiag({ status: 'loading', isCross, fetchedAt: Date.now() });
        renderBoardTable();

        const assetClass = isEquity ? 'tokenized_equity_derivative' : 'crypto_perp';
        const consumer = isEquity ? 'equity' : 'scanner';
        const baseQs = `assetClass=${encodeURIComponent(assetClass)}&consumer=${encodeURIComponent(consumer)}&symbol=${encodeURIComponent(row.symbol)}`;
        const uncoveredLegVenue = isCross
            ? (row.longExchange === activeVenue ? row.shortExchange : row.longExchange)
            : null;
        try {
            const [obsResp, openResp] = await Promise.all([
                fetch(`/api/market-discovery/explain?${baseQs}&action=observe`, {
                    signal: ctrl.signal, credentials: 'same-origin', headers: getAuthHeaders(),
                }),
                fetch(`/api/market-discovery/explain?${baseQs}&action=open`, {
                    signal: ctrl.signal, credentials: 'same-origin', headers: getAuthHeaders(),
                }),
            ]);
            if (ctrl.signal.aborted) return;
            if (obsResp.status === 409 || openResp.status === 409) {
                cacheDiag({ status: 'expired', isCross, fetchedAt: Date.now() });
                renderBoardTable();
                return;
            }
            if (!obsResp.ok) {
                cacheDiag({ status: 'unavailable', isCross, fetchedAt: Date.now() });
                renderBoardTable();
                return;
            }
            const obsData = await obsResp.json().catch(() => ({}));
            const openData = openResp.ok ? await openResp.json().catch(() => ({})) : null;
            if (ctrl.signal.aborted) return;
            const obsRow = Array.isArray(obsData.rows) ? obsData.rows[0] : null;
            const openRow = Array.isArray(openData?.rows) ? openData.rows[0] : null;
            cacheDiag({
                status: 'ok',
                isCross,
                activeVenue,
                uncoveredLegVenue,
                batchId: obsData.id || null,
                batchAt: obsData.at || null,
                observeReason: obsRow?.reason || 'not_observed',
                openStatus: openResp.ok ? 'ok' : 'unavailable',
                openAccess: openRow?.access || null,
                events: Array.isArray(obsRow?.events) ? obsRow.events : [],
                fetchedAt: Date.now(),
            });
            renderBoardTable();
        } catch {
            if (ctrl.signal.aborted) return;
            cacheDiag({ status: 'unavailable', isCross, fetchedAt: Date.now() });
            renderBoardTable();
        }
    }

    function renderRowDetailExpansion(row, rowKey, colspan, isCross) {
        const curated = row.curated || null;
        const tierMeta = curated?.tier ? (CURATED_TIER_META[curated.tier] || null) : null;
        const drivers = Array.isArray(curated?.topDrivers) ? curated.topDrivers.slice(0, 3) : [];
        const uncertainty = curated?.primaryUncertainty || (isCross
            ? '当前仅为盘口初筛，未验证目标金额下的逐档深度可成交性'
            : '单所榜单未包含深层订单簿验证，下单前须核对滑点与方向');

        const scenarioHtml = isCross && curated
            ? `<div class="mono text-dim" style="font-size:11px;">
                ${esc(t('收敛 / 持平 / 扩大'))}: ${curated.nextWindowConvergenceNetBps ?? '--'} / ${curated.nextWindowFlatNetBps ?? '--'} / ${curated.nextWindowWidenNetBps ?? '--'} bps
                · ${esc(t('未来8H各腿下次预测净费率'))}: ${curated.nextWindowFundingBps != null ? `${curated.nextWindowFundingBps >= 0 ? '+' : ''}${curated.nextWindowFundingBps}bps` : '--'}
                ${curated.continuationFundingBps != null ? ` · ${esc(t('假设费率延续8H'))}: ${curated.continuationFundingBps >= 0 ? '+' : ''}${esc(curated.continuationFundingBps)}bps` : ''}
                ${curated.breakEvenStatus ? ` · ${esc(translateCuratedText(curated.breakEvenStatus))}` : ''}
            </div>`
            : '';

        const altDirs = isCross && Array.isArray(curated?.alternateDirections) && curated.alternateDirections.length
            ? `<div style="margin-top:4px; display:flex; flex-direction:column; gap:4px;">
                <div class="text-dim" style="font-size:11px;">${esc(t('其余有向组合'))} (${curated.alternateDirections.length})</div>
                ${curated.alternateDirections.slice(0, 5).map((alt) => {
                    const altTier = CURATED_TIER_META[alt.tier] || { text: alt.tier, tone: '' };
                    return `<div class="mb-alt-dir-row">
                        <span class="mono" translate="no">
                            <span class="text-green">${esc(t('多'))} ${esc(VENUE_SHORT[alt.longExchange] || alt.longExchange)}</span> /
                            <span class="text-red">${esc(t('空'))} ${esc(VENUE_SHORT[alt.shortExchange] || alt.shortExchange)}</span>
                            · ${alt.entryPriceSpreadBps != null ? `${alt.entryPriceSpreadBps >= 0 ? '+' : ''}${alt.entryPriceSpreadBps}bps` : '--'}
                            · APR ${fmtPct(alt.annualizedSpreadPct, 1)}
                        </span>
                        <span style="display:inline-flex; align-items:center; gap:4px;">
                            <span class="mb-row-tag" data-tone="${altTier.tone}">${esc(t(altTier.text))}</span>
                            <button type="button" class="mb-mini-btn" data-mb-lock-alt="${esc(row.symbol)}" data-alt-key="${esc(alt.candidateKey)}" data-alt-sel="${esc(alt.selectionId || '')}" data-alt-long="${esc(alt.longExchange)}" data-alt-short="${esc(alt.shortExchange)}" data-readonly-exempt="1">${esc(t('锁此方向'))}</button>
                        </span>
                    </div>`;
                }).join('')}
            </div>`
            : '';

        // Strict evidence-bounded read-only diagnostics panel (v2 Section 4.3)
        const diag = state.diagCache.get(rowKey);
        let diagBody = `<div class="text-dim">${esc(t('正在查询系统只读诊断…'))}</div>`;
        if (diag?.status === 'not_covered') {
            const msg = t('主扫描器仅监控当前主所 {venue}', { venue: VENUE_NAME[diag.activeVenue] || diag.activeVenue });
            diagBody = `<dl class="mb-diag-kv">
                <dt>${esc(t('本批次观察状态'))}</dt><dd><span class="mb-row-tag" data-tone="warn">${esc(t('未覆盖'))}</span> ${esc(msg)}</dd>
                ${diag.isCross ? `<dt>${esc(t('跨所策略未接入'))}</dt><dd class="text-dim">${esc(t('跨所策略未接入'))}</dd>` : ''}
            </dl>`;
        } else if (diag?.status === 'expired') {
            diagBody = `<div class="text-dim"><span class="mb-row-tag" data-tone="warn">${esc(t('未覆盖'))}</span> ${esc(t('批次已过期或政策变更'))}</div>`;
        } else if (diag?.status === 'unavailable') {
            diagBody = `<div class="text-dim"><span class="mb-row-tag" data-tone="warn">${esc(t('未覆盖'))}</span> ${esc(t('诊断暂不可用'))}</div>`;
        } else if (diag?.status === 'ok') {
            const hasBatch = Boolean(diag.batchId);
            const obsTxt = hasBatch
                ? (DIAG_REASON_LABELS[diag.observeReason] || diag.observeReason)
                : '暂无观察批次';
            const openTxt = diag.openStatus === 'unavailable'
                ? '诊断暂不可用'
                : (diag.openAccess ? (DIAG_ACCESS_LABELS[diag.openAccess] || diag.openAccess) : '未覆盖');
            const batchTimeTxt = diag.batchAt
                ? ` · ${window.QuantUI?.formatTime?.(diag.batchAt) || new Date(diag.batchAt).toLocaleTimeString()}`
                : '';
            const batchMeta = hasBatch ? ` (#${esc(String(diag.batchId).slice(0, 10))}${esc(batchTimeTxt)})` : '';
            const eventsTxt = diag.events.length
                ? diag.events.slice(0, 3).map((ev) => {
                    const st = ev.status ? `:${ev.status}` : '';
                    const ex = ev.execution ? `/${ev.execution}` : '';
                    return `${ev.strategy || 'strategy'}${st}${ex}`;
                }).join(', ')
                : '--';
            const counterLegHtml = diag.isCross && diag.uncoveredLegVenue
                ? `<dt>${esc(t('对侧腿状态'))}</dt><dd><span class="mb-row-tag" data-tone="warn">${esc(t('未覆盖'))}</span> <span translate="no">${esc(VENUE_NAME[diag.uncoveredLegVenue] || diag.uncoveredLegVenue)}</span></dd>`
                : '';
            diagBody = `<dl class="mb-diag-kv">
                <dt>${esc(t('本批次观察状态'))}</dt><dd>${!hasBatch ? `<span class="mb-row-tag" data-tone="warn">${esc(t('未覆盖'))}</span> ` : ''}${esc(t(obsTxt))}${batchMeta}</dd>
                <dt>${esc(t('当前开仓政策资格'))}</dt><dd>${esc(t(openTxt))}</dd>
                <dt>${esc(t('阶段事件'))}</dt><dd translate="no">${esc(eventsTxt)}</dd>
                ${counterLegHtml}
                ${diag.isCross ? `<dt>${esc(t('跨所策略未接入'))}</dt><dd class="text-dim">${esc(t('主扫描器仅监控当前主所 {venue}', { venue: VENUE_NAME[diag.activeVenue] || diag.activeVenue }))}</dd>` : ''}
            </dl>`;
        }

        const existingWatch = state.watchlist.find((w) => w.candidateKey === rowKey);
        const freshMap = { live: { lbl: '实时', tone: 'ok' }, delayed: { lbl: '延迟', tone: 'warn' }, stale: { lbl: '过期', tone: 'danger' }, unavailable: { lbl: '不可用', tone: 'warn' } };
        const fresh = !isCross && row.freshness ? row.freshness : null;
        const freshnessHtml = fresh
            ? `<div class="mono text-dim" style="font-size:10.5px; margin-top:4px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                <span>${esc(t('字段新鲜度'))}:</span>
                <span class="mb-row-tag" data-tone="${freshMap[fresh.quote]?.tone || ''}">${esc(t(freshMap[fresh.quote]?.lbl || fresh.quote))}</span>
                ${fresh.quoteAgeMs != null ? `<span>${Math.round(fresh.quoteAgeMs / 1000)}s</span>` : ''}
            </div>`
            : '';
        const sentimentVenue = isCross ? row.longExchange : row.exchange;
        const sentimentCacheKey = `${sentimentVenue}:${row.symbol}`;
        const sentimentData = state.sentimentCache.get(sentimentCacheKey);
        const sentLabelMap = {
            globalAccountRatio: '全体账户多空比',
            topAccountRatio: '大户账户多空比',
            topPositionRatio: '大户持仓多空比',
            takerBuySellRatio: '主动买卖量比',
        };
        const sentimentHtml = sentimentData
            ? (sentimentData.loading
                ? `<div class="text-dim" style="font-size:10.5px;">${esc(t('正在查询公开情绪…'))}</div>`
                : `<div class="mono text-dim" style="font-size:10.5px; display:flex; flex-direction:column; gap:2px; margin-top:4px;">
                    ${(sentimentData.metrics || []).map((m) => {
                        const gran = m.granularity === 'currency' ? t('币种粒度') : t('合约粒度');
                        const valStr = m.status === 'ok' && m.value != null
                            ? `${m.value}`
                            : (m.status === 'budget_shed' ? t('预算降级') : t('不可用'));
                        return `<div>${esc(t(sentLabelMap[m.key] || m.key))} (${esc(gran)}): <strong>${esc(valStr)}</strong></div>`;
                    }).join('')}
                </div>`)
            : '';
        const defaultMetric = isCross
            ? (state.board === 'cross_spread' ? 'entryPriceSpreadBps' : 'annualizedSpreadPct')
            : 'priceChange24h';
        const draft = state.watchDrafts.get(rowKey);
        const curCond = draft || existingWatch?.condition || { metric: defaultMetric, operator: 'gte', threshold: isCross ? 10 : 5, hysteresis: 1, minDwellSec: 15, cooldownSec: 300 };
        const notesVal = draft ? (draft.notes ?? '') : (existingWatch?.notes || '');
        const metricOpts = isCross
            ? [['entryPriceSpreadBps', '入场价差'], ['annualizedSpreadPct', '日化 / 年化费率差']]
            : [['priceChange24h', '24H 涨跌'], ['price', '最新价'], ['spreadBps', '价差 / OI'], ['fundingAnnualizedPct', '资金费率 (年化)']];

        return `<tr class="mb-detail-row" data-detail-for="${esc(rowKey)}">
            <td colspan="${colspan}">
                <div class="mb-detail-grid">
                    <div class="mb-detail-card">
                        <h4>
                            <span>${esc(t('入选依据与不确定性'))}</span>
                            ${tierMeta ? `<span class="mb-row-tag" data-tone="${tierMeta.tone}">${esc(t(tierMeta.text))}</span>` : ''}
                        </h4>
                        ${drivers.length ? `<ul class="mb-detail-list">${drivers.map((d) => `<li>${esc(translateCuratedText(d))}</li>`).join('')}</ul>` : ''}
                        <div class="text-dim" style="font-size:11.5px;"><strong>${esc(t('主要不确定性'))}:</strong> ${esc(translateCuratedText(uncertainty))}</div>
                        ${scenarioHtml}
                        ${freshnessHtml}
                        ${sentimentHtml}
                        ${altDirs}
                    </div>
                    <div class="mb-detail-card">
                        <h4><span>${esc(t('系统只读诊断'))}</span><span class="text-dim mono" style="font-size:10.5px;">explain</span></h4>
                        ${diagBody}
                        <div style="margin-top:auto; display:flex; gap:6px; flex-wrap:wrap;">
                            <button type="button" class="mb-mini-btn is-secondary" data-mb-register-row-manifest="${esc(rowKey)}" data-row-sel="${esc(row.selectionId || '')}">${esc(t('登记此候选清单'))}</button>
                            ${sentimentVenue ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-load-sentiment="${esc(sentimentVenue)}:${esc(row.symbol)}" data-readonly-exempt="1">${esc(t('查询公开情绪'))}</button>` : ''}
                            ${state.scope === 'cross' && row.longExchange && row.shortExchange ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-fill-paper="${esc(row.symbol)}" data-paper-long="${esc(row.longExchange)}" data-paper-short="${esc(row.shortExchange)}" data-readonly-exempt="1">${esc(t('带入纸面试算'))}</button>` : ''}
                        </div>
                    </div>
                    <div class="mb-detail-card">
                        <h4><span>${esc(t('关注与阈值提醒'))}</span>${existingWatch ? `<span class="mb-row-tag" data-tone="ok">${esc(t('已关注'))}</span>` : ''}</h4>
                        <div class="mb-watch-form" data-watch-form="${esc(rowKey)}">
                            <select class="cyber-input" data-wf="metric" data-readonly-exempt="1">
                                ${metricOpts.map(([k, lbl]) => `<option value="${k}" ${curCond.metric === k ? 'selected' : ''}>${esc(t(lbl))}</option>`).join('')}
                            </select>
                            <select class="cyber-input" data-wf="operator" data-readonly-exempt="1">
                                <option value="gte" ${curCond.operator === 'gte' ? 'selected' : ''}>≥</option>
                                <option value="lte" ${curCond.operator === 'lte' ? 'selected' : ''}>≤</option>
                            </select>
                            <input type="number" step="any" class="cyber-input" data-wf="threshold" data-readonly-exempt="1" value="${esc(curCond.threshold)}" placeholder="${esc(t('阈值'))}" title="${esc(t('阈值'))}" />
                            <input type="number" step="any" min="0" class="cyber-input" data-wf="hysteresis" data-readonly-exempt="1" value="${esc(curCond.hysteresis)}" placeholder="${esc(t('退出滞后'))}" title="${esc(t('退出滞后'))}" />
                            <input type="number" min="0" max="3600" class="cyber-input" data-wf="minDwellSec" data-readonly-exempt="1" value="${esc(curCond.minDwellSec)}" placeholder="${esc(t('最短持续(秒)'))}" title="${esc(t('最短持续(秒)'))}" />
                            <input type="number" min="10" max="86400" class="cyber-input" data-wf="cooldownSec" data-readonly-exempt="1" value="${esc(curCond.cooldownSec)}" placeholder="${esc(t('冷却(秒)'))}" title="${esc(t('冷却(秒)'))}" />
                            <input type="text" maxlength="120" class="cyber-input mb-watch-full" data-wf="notes" data-readonly-exempt="1" value="${esc(notesVal)}" placeholder="${esc(t('备注'))}" />
                            <button type="button" class="mb-mini-btn mb-watch-full" data-mb-save-watch="${esc(rowKey)}">${esc(t('保存关注规则'))}</button>
                        </div>
                    </div>
                </div>
            </td>
        </tr>`;
    }

    function renderRegistryPanel() {
        const wCnt = $('mb-watch-count');
        const mCnt = $('mb-manifest-count');
        const wBox = $('mb-watchlist-box');
        const mBox = $('mb-manifests-box');
        if (wCnt) wCnt.textContent = String(state.watchlist.length);
        if (mCnt) mCnt.textContent = String(state.manifests.length);

        if (wBox) {
            if (!state.watchlist.length) {
                wBox.innerHTML = `<div class="text-dim" style="font-size:11.5px;">${esc(t('暂无关注候选'))}</div>`;
            } else {
                wBox.innerHTML = state.watchlist.map((w) => {
                    const st = WATCH_STATUS_META[w.runtime?.status || 'idle'] || WATCH_STATUS_META.idle;
                    const dirStr = w.longExchange && w.shortExchange
                        ? `${VENUE_SHORT[w.longExchange] || w.longExchange}/${VENUE_SHORT[w.shortExchange] || w.shortExchange}`
                        : (w.scope || '').toUpperCase();
                    const condStr = w.condition
                        ? `${w.condition.metric} ${w.condition.operator === 'gte' ? '≥' : '≤'} ${w.condition.threshold} (${w.condition.minDwellSec}s)`
                        : '--';
                    return `<div class="mb-reg-item">
                        <div class="mb-reg-item-head">
                            <span class="mono" translate="no"><strong>${esc(w.symbol)}</strong> · ${esc(dirStr)}</span>
                            <span style="display:inline-flex; align-items:center; gap:4px;">
                                <span class="mb-row-tag" data-tone="${st.tone}">${esc(t(st.text))}</span>
                                <button type="button" class="mb-mini-btn is-secondary" data-mb-watch-del="${esc(w.id)}" data-watch-sym="${esc(w.symbol)}">×</button>
                            </span>
                        </div>
                        <div class="mono text-dim" style="font-size:10.5px;">${esc(condStr)}${w.runtime?.invalidReason ? ` · ${esc(translateCuratedText(w.runtime.invalidReason))}` : ''}</div>
                    </div>`;
                }).join('') + (state.alertEvents.length
                    ? state.alertEvents.slice(0, 5).map((ev) => `<div class="mb-reg-item">
                        <div class="mb-reg-item-head">
                            <span class="mono" translate="no">⚡ ${esc(ev.symbol)} ${esc(ev.metric)}=${esc(ev.metricValue)}</span>
                            ${ev.status === 'reviewed'
                                ? `<span class="mb-row-tag" data-tone="ok">${esc(t('已复核'))}</span>`
                                : `<button type="button" class="mb-mini-btn" data-mb-alert-review="${esc(ev.id)}">${esc(t('标记复核'))}</button>`}
                        </div>
                    </div>`).join('')
                    : '');
            }
        }

        if (mBox) {
            if (!state.manifests.length) {
                mBox.innerHTML = `<div class="text-dim" style="font-size:11.5px;">${esc(t('暂无已登记研究清单'))}</div>`;
            } else {
                mBox.innerHTML = state.manifests.slice(0, 8).map((mf) => `
                    <div class="mb-reg-item">
                        <div class="mb-reg-item-head">
                            <span class="mono" translate="no"><strong>${esc(mf.manifestId)}</strong></span>
                            <span class="mb-row-tag" data-tone="${mf.viewMode === 'curated' ? 'ok' : 'warn'}">${esc(t(mf.viewMode === 'curated' ? '精选复核' : '原始'))}</span>
                        </div>
                        <div class="mono text-dim" style="font-size:10.5px;" translate="no">${esc((mf.candidates || []).map((c) => c.symbol).join('/'))} · ${esc(String(mf.createdAt || '').slice(5, 16).replace('T', ' '))}</div>
                        <div class="mb-row-actions">
                            <button type="button" class="mb-mini-btn" data-mb-run-forward="${esc(mf.manifestId)}">${esc(t('前向评估'))}</button>
                            <button type="button" class="mb-mini-btn is-secondary" data-mb-run-replay="${esc(mf.manifestId)}" data-replay-tier="R1">${esc(t('历史回放 R1'))}</button>
                            <button type="button" class="mb-mini-btn is-secondary" data-mb-run-replay="${esc(mf.manifestId)}" data-replay-tier="R0">${esc(t('资金费 R0'))}</button>
                            <button type="button" class="mb-mini-btn is-secondary" data-mb-handoff-lab="${esc(mf.manifestId)}" data-readonly-exempt="1">${esc(t('预填实验室'))}</button>
                        </div>
                    </div>
                `).join('');
            }
        }
        renderResearchRunResult();
        syncWriteGating();
    }

    function renderResearchRunResult() {
        const box = $('mb-research-run-result');
        if (!box) return;
        const run = state.activeResearchRun;
        if (!run) {
            box.innerHTML = '';
            return;
        }
        if (run.status === 'running') {
            box.innerHTML = `<div class="mb-reg-item">
                <div class="mb-reg-item-head">
                    <span class="mono" translate="no">${esc(run.runId)} · ${esc(t('研究任务运行中…'))}</span>
                    <button type="button" class="mb-mini-btn is-secondary" data-mb-cancel-run="${esc(run.runId)}" data-readonly-exempt="1">${esc(t('取消研究任务'))}</button>
                </div>
            </div>`;
            return;
        }
        if (run.status === 'cancelled' || run.status === 'failed') {
            box.innerHTML = `<div class="mb-reg-item">
                <div class="mb-reg-item-head">
                    <span class="mono" translate="no">${esc(run.runId)}</span>
                    <span class="mb-row-tag" data-tone="warn">${esc(t(run.status === 'cancelled' ? '研究任务已取消' : '分析失败，请重试'))}</span>
                </div>
                ${run.errorMessage ? `<div class="text-dim" style="font-size:11px;">${esc(t(run.errorMessage))}</div>` : ''}
            </div>`;
            return;
        }
        const hr = run.historicalReplay;
        if (hr) {
            const statusTone = hr.dataStatus === 'complete' ? 'ok' : 'warn';
            const statusText = hr.dataStatus === 'complete' ? '历史数据完整' : '历史数据存在缺口';
            const tot = hr.totals || {};
            const hourUTC = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '--';
            const spanUTC = (span) => `${hourUTC(span.startMs)} → ${hourUTC(span.endMs)} UTC`;
            const stress = hr.hourlyStress;
            const stressLabel = (point) => `${point.netPnlUsdt} USDT${point.liquidation ? ` · ${t('独立账户触发强平线')}` : ''}`;
            const effectiveLine = hr.effectiveWindow
                ? `<div class="mono text-dim">${esc(t('实际回放时段'))} · ${esc(spanUTC(hr.effectiveWindow))}</div>` : '';
            const stressLine = stress?.earlyExtreme && stress?.lateExtreme ? `
                <div class="text-dim">${esc(t('小时内极值顺序未知，以下为两种压力情景。'))}</div>
                <div class="mono text-dim">${esc(t('小时初出现极值（主结果）'))} · ${esc(stressLabel(stress.earlyExtreme))}</div>
                <div class="mono text-dim">${esc(t('小时末出现极值'))} · ${esc(stressLabel(stress.lateExtreme))}</div>` : '';
            const venueRows = (hr.venueMarginAccounts || []).map((v) =>
                `<div class="mono text-dim" style="font-size:10.5px;">${esc(VENUE_NAME[v.exchange] || v.exchange)}: ${esc(t('期末权益'))} ${esc(v.finalEquityUsdt)} · ${esc(t('最大回撤'))} ${esc(v.maxDrawdownPct)}%${v.liquidationTriggered ? ` · <span style="color:var(--neon-red);">${esc(t('独立账户触发强平线'))} ${v.liquidationWindowMs ? esc(spanUTC(v.liquidationWindowMs)) : ''}</span>` : ''}</div>`,
            ).join('');
            const gapLine = Array.isArray(hr.gaps) && hr.gaps.length
                ? `<div class="text-dim" style="font-size:10.5px; color:var(--neon-yellow);">${esc(t('数据缺口'))}: ${esc(hr.gaps.slice(0, 3).map((g) => translatePaperReasonCode(g)).join(' · '))}</div>`
                : '';
            const sameMsLine = tot.sameMsAmbiguousEventCount > 0
                ? `<div class="mono text-dim" style="font-size:10.5px;">${esc(t('同毫秒边界区间'))}: [${esc(tot.sameMsConservativeNetPnlUsdt)}, ${esc(tot.sameMsOptimisticNetPnlUsdt)}] USDT</div>`
                : '';
            box.innerHTML = `<div class="mb-reg-item">
                <div class="mb-reg-item-head">
                    <span style="font-weight:700; font-size:11.5px;">${esc(t('分级历史回放结果（只读禁实盘）'))} · <span class="mono" translate="no">${esc(hr.replayTier)}</span></span>
                    <span class="mb-row-tag" data-tone="${statusTone}">${esc(t(statusText))}</span>
                </div>
                <div class="text-dim" style="font-size:10.5px; line-height:1.45;">${esc(t(hr.tierDisclosure || ''))}</div>
                ${effectiveLine}
                <div class="mono text-dim" style="font-size:10.5px;">
                    ${esc(t('净资金费'))}: ${esc(tot.netFundingUsdt ?? 0)} USDT ·
                    ${esc(t('价格损益'))}: ${esc(tot.pricePnlUsdt != null ? `${tot.pricePnlUsdt} USDT` : '--')} ·
                    ${esc(t('回放净收益'))}: ${esc(tot.netTotalPnlUsdt != null ? `${tot.netTotalPnlUsdt} USDT` : '--')}
                </div>
                ${sameMsLine}
                ${stressLine}
                <div class="text-dim" style="font-size:10.5px; font-weight:600;">${esc(t('各交易所独立保证金账户（不共享池）'))}</div>
                ${venueRows || `<div class="text-dim" style="font-size:10.5px;">--</div>`}
                ${gapLine}
                <div class="text-dim" style="font-size:10px;">${esc(t('事后选择偏差提醒：回放仅用于压力与机制情景验证，不可归因于实盘前向收益。'))}</div>
            </div>`;
            return;
        }
        const r = run.result;
        if (!r) {
            box.innerHTML = '';
            return;
        }
        const verdictMap = {
            pending_verification: { text: '待验证', tone: 'warn' },
            promising_needs_holdout: { text: '需留出验证', tone: 'ok' },
            no_clear_edge: { text: '暂未见显著优势', tone: 'danger' },
        };
        const vm = verdictMap[r.verdict] || verdictMap.pending_verification;
        const sens = (r.costSensitivity || [])
            .filter((s) => [0, 12, 24].includes(s.totalFeeBps))
            .map((s) => `${s.totalFeeBps}bp:${s.positiveCount}/${s.totalEvaluated}`)
            .join(' · ');
        const covStr = r.coverageRate != null ? `${Math.round(r.coverageRate * 100)}%` : '--';
        const isUndirected = r.evaluationMode === 'undirected_volatility';
        const perfMetric = isUndirected
            ? `${esc(t('平均绝对波动'))}: ${esc(r.avgAbsMoveBps != null ? `${r.avgAbsMoveBps}bps` : '--')}`
            : `${esc(t('平均净收益'))}: ${esc(r.avgNetReturnBps != null ? `${r.avgNetReturnBps}bps` : '--')}`;
        const horizonLabel = r.primaryHorizonMin != null ? `${r.primaryHorizonMin}m` : '--';
        const allH = r.counts?.allHorizons;
        const allHNote = allH && (allH.unobserved > (r.counts?.unobserved ?? 0))
            ? ` (${esc(t('全周期未到期'))}: ${esc(allH.unobserved)})`
            : '';
        const wAudit = r.weightsAudit;
        const weightLine = wAudit && (wAudit.grossWeightPct > 0 || (wAudit.excludedItems?.length || 0) > 0)
            ? `<div class="mono text-dim" style="font-size:10.5px;">${esc(t('配置权重'))}: ${esc(wAudit.grossWeightPct)}% · ${esc(t('现金占比'))}: ${esc(wAudit.cashPct)}%${wAudit.overAllocated ? ` · ${esc(t('超配提醒'))}` : ''}</div>`
            : '';
        const disclosures = Array.isArray(r.biasDisclosures) && r.biasDisclosures.length
            ? `<div class="text-dim" style="font-size:10.5px; line-height:1.45; margin-top:2px;">${r.biasDisclosures.slice(0, 3).map((d) => `<div>• ${esc(translateResearchDisclosure(d))}</div>`).join('')}</div>`
            : '';
        box.innerHTML = `<div class="mb-reg-item">
            <div class="mb-reg-item-head">
                <span style="font-weight:700; font-size:11.5px;">${esc(t('研究任务结果（只读禁实盘应用）'))}</span>
                <span class="mb-row-tag" data-tone="${vm.tone}">${esc(t(vm.text))}</span>
            </div>
            <div class="mono text-dim" style="font-size:10.5px;">
                [${esc(horizonLabel)}] ${esc(t('已到期评估'))}: ${esc(r.counts?.evaluated ?? 0)} ·
                ${esc(t('未到期观测'))}: ${esc(r.counts?.unobserved ?? 0)}${allHNote} ·
                ${esc(t('不可成交'))}: ${esc(r.counts?.untradable ?? 0)}
            </div>
            <div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('有效覆盖率'))}: ${esc(covStr)} · ${perfMetric}
            </div>
            ${!isUndirected ? `<div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('成本敏感度 (0/12/24bps)'))}: ${esc(sens || '--')} ·
                ${esc(t('原始 vs 精选重合'))}: ${esc(r.pairedComparison?.rawCuratedOverlap ?? 0)}/${esc(r.pairedComparison?.curatedTopCount ?? 0)}
            </div>` : `<div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('原始 vs 精选重合'))}: ${esc(r.pairedComparison?.rawCuratedOverlap ?? 0)}/${esc(r.pairedComparison?.curatedTopCount ?? 0)}
            </div>`}
            ${weightLine}
            ${disclosures}
        </div>`;
    }

    function translateResearchDisclosure(raw) {
        const s = String(raw || '');
        if (!s) return '';
        const direct = t(s);
        if (direct !== s) return direct;
        let m = s.match(/^有效定向到期样本数（(\d+)）低于最低验证门槛（(\d+)），当前结论为「待验证」。$/);
        if (m) return t('有效定向到期样本数（{n}）低于最低验证门槛（{min}），当前结论为「待验证」。', { n: m[1], min: m[2] });
        m = s.match(/^组合总配置权重 ([\d.]+)% 超过 100%，需在回测与风控中显式按杠杆或现金约束审视。$/);
        if (m) return t('组合总配置权重 {w}% 超过 100%，需在回测与风控中显式按杠杆或现金约束审视。', { w: m[1] });
        m = s.match(/^清单从入选到首个可交易时刻存在 (\d+)s 等待延迟，入场基准价采用清单登记快照。$/);
        if (m) return t('清单从入选到首个可交易时刻存在 {s}s 等待延迟，入场基准价采用清单登记快照。', { s: m[1] });
        m = s.match(/^清单登记时存在缺失项：(.+)$/);
        if (m) {
            const parts = m[1].split(/;\s*/).map((part) => t(part)).join('; ');
            return t('清单登记时存在缺失项：{items}', { items: parts });
        }
        return s;
    }

    function stopResearchRunPoll() {
        if (state.researchPollTimer) {
            clearInterval(state.researchPollTimer);
            state.researchPollTimer = null;
        }
        if (state.researchAbort) {
            try { state.researchAbort.abort(); } catch {}
            state.researchAbort = null;
        }
    }

    async function runForwardEvalForManifest(manifestId) {
        if (isWriteConfigLocked()) {
            showToast(t('前向评估'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        const execTask = async () => {
            stopResearchRunPoll();
            const act = state.activation;
            const ctrl = new AbortController();
            state.researchAbort = ctrl;
            try {
                const resp = await fetch('/api/board-research/runs', {
                    method: 'POST',
                    credentials: 'same-origin',
                    signal: ctrl.signal,
                    headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                    body: JSON.stringify({
                        manifestId,
                        researchRunType: 'forward_eval',
                        horizonsMinutes: [15, 60, 240],
                    }),
                });
                const data = await resp.json().catch(() => ({}));
                if (!state.active || state.activation !== act) return;
                if (!resp.ok || !data.success || !data.run) throw new Error(data.message || `HTTP ${resp.status}`);
                state.activeResearchRun = data.run;
                renderResearchRunResult();
                showToast(t('前向评估'), t('已启动独立前向评估任务：{id}', { id: data.run.runId }), 'info');

                const runId = data.run.runId;
                let consecutiveFailures = 0;
                const pollOnce = async () => {
                    if (!state.active || state.activation !== act || state.activeResearchRun?.runId !== runId) {
                        stopResearchRunPoll();
                        return;
                    }
                    try {
                        const rResp = await fetch(`/api/board-research/runs/${encodeURIComponent(runId)}`, {
                            credentials: 'same-origin',
                            signal: ctrl.signal,
                            headers: getAuthHeaders(),
                        });
                        if (rResp.status === 401 || rResp.status === 403 || rResp.status === 404 || rResp.status >= 500) {
                            stopResearchRunPoll();
                            return;
                        }
                        const rData = await rResp.json().catch(() => ({}));
                        if (!state.active || state.activation !== act || state.activeResearchRun?.runId !== runId) {
                            stopResearchRunPoll();
                            return;
                        }
                        if (rResp.ok && rData.success && rData.run) {
                            consecutiveFailures = 0;
                            state.activeResearchRun = rData.run;
                            renderResearchRunResult();
                            if (rData.run.status !== 'running') stopResearchRunPoll();
                        } else if (++consecutiveFailures >= 2) {
                            stopResearchRunPoll();
                        }
                    } catch (err) {
                        if (err?.name === 'AbortError' || ++consecutiveFailures >= 2) {
                            stopResearchRunPoll();
                        }
                    }
                };
                void pollOnce();
                if (state.active && state.activation === act && state.activeResearchRun?.runId === runId && state.activeResearchRun.status === 'running') {
                    state.researchPollTimer = setInterval(() => void pollOnce(), 1200);
                }
            } catch (err) {
                if (err?.name === 'AbortError') return;
                showToast(t('前向评估'), t(err.message || '分析失败，请重试'), 'error');
            }
        };
        if (window.QuantUI?.ActionGuard?.run) {
            await window.QuantUI.ActionGuard.run({ key: `mb-forward-eval-${manifestId}`, overlay: false }, execTask);
        } else {
            await execTask();
        }
    }

    async function runHistoricalReplayForManifest(manifestId, tier) {
        if (isWriteConfigLocked()) {
            showToast(t('分级历史回放'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        const replayTier = ['R0', 'R1', 'R2', 'R3'].includes(tier) ? tier : 'R1';
        const execTask = async () => {
            stopResearchRunPoll();
            const act = state.activation;
            const ctrl = new AbortController();
            state.researchAbort = ctrl;
            try {
                const resp = await fetch('/api/board-research/runs', {
                    method: 'POST',
                    credentials: 'same-origin',
                    signal: ctrl.signal,
                    headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                    body: JSON.stringify({
                        manifestId,
                        researchRunType: 'historical_replay',
                        replayTier,
                        lookbackDays: 7,
                    }),
                });
                const data = await resp.json().catch(() => ({}));
                if (!state.active || state.activation !== act) return;
                if (!resp.ok || !data.success || !data.run) throw new Error(data.message || `HTTP ${resp.status}`);
                state.activeResearchRun = data.run;
                renderResearchRunResult();
                showToast(t('分级历史回放'), t('已启动独立历史回放任务：{id}', { id: data.run.runId }), 'info');

                const runId = data.run.runId;
                let consecutiveFailures = 0;
                const pollOnce = async () => {
                    if (!state.active || state.activation !== act || state.activeResearchRun?.runId !== runId) {
                        stopResearchRunPoll();
                        return;
                    }
                    try {
                        const rResp = await fetch(`/api/board-research/runs/${encodeURIComponent(runId)}`, {
                            credentials: 'same-origin',
                            signal: ctrl.signal,
                            headers: getAuthHeaders(),
                        });
                        if (rResp.status === 401 || rResp.status === 403 || rResp.status === 404 || rResp.status >= 500) {
                            stopResearchRunPoll();
                            return;
                        }
                        const rData = await rResp.json().catch(() => ({}));
                        if (!state.active || state.activation !== act || state.activeResearchRun?.runId !== runId) {
                            stopResearchRunPoll();
                            return;
                        }
                        if (rResp.ok && rData.success && rData.run) {
                            consecutiveFailures = 0;
                            state.activeResearchRun = rData.run;
                            renderResearchRunResult();
                            if (rData.run.status !== 'running') stopResearchRunPoll();
                        } else if (++consecutiveFailures >= 2) {
                            stopResearchRunPoll();
                        }
                    } catch (err) {
                        if (err?.name === 'AbortError' || ++consecutiveFailures >= 2) {
                            stopResearchRunPoll();
                        }
                    }
                };
                void pollOnce();
                if (state.active && state.activation === act && state.activeResearchRun?.runId === runId && state.activeResearchRun.status === 'running') {
                    state.researchPollTimer = setInterval(() => void pollOnce(), 1200);
                }
            } catch (err) {
                if (err?.name === 'AbortError') return;
                showToast(t('分级历史回放'), t(err.message || '分析失败，请重试'), 'error');
            }
        };
        if (window.QuantUI?.ActionGuard?.run) {
            await window.QuantUI.ActionGuard.run({ key: `mb-replay-${manifestId}-${replayTier}`, overlay: false }, execTask);
        } else {
            await execTask();
        }
    }

    function translatePaperReasonCode(code) {
        const raw = String(code || '');
        if (!raw) return '';
        // Strip leading `exchange:symbol:` or `exchange:` tag when present (e.g. `binance:BTC:kline_missing_hours:...`)
        const parts = raw.split(':');
        const normalized = parts.length >= 3 && ['binance', 'okx', 'gate'].includes(parts[0])
            ? parts.slice(2).join(':')
            : (parts.length >= 2 && ['binance', 'okx', 'gate'].includes(parts[0]) ? parts.slice(1).join(':') : raw);
        const map = {
            economic_underlying_mismatch: '经济标的资产不一致',
            leg_price_scale_mismatch: '双腿标的报价量级不一致（请核对合约乘数与报价单位）',
            long_crossed_orderbook: '多腿盘口买一卖一交叉异常',
            short_crossed_orderbook: '空腿盘口买一卖一交叉异常',
            target_notional_non_positive: '目标名义金额必须为正数',
            exact_match_excluded_by_min_utilization: '存在零残余精确解，但未达到最低利用率要求',
            search_budget_exhausted_unproven_feasible: '有界整数搜索达到预算上限，未能证明可行',
            no_integer_pair_within_residual_and_utilization_limits: '在当前残余与利用率约束下无可行整数解',
            missing_next_funding_timestamp: '缺少下次资金费结算时间戳',
            asynchronous_funding_settlement_clocks: '跨所资金费结算时钟不同步',
            long_insufficient_margin: '多腿所在交易所可用保证金不足',
            short_insufficient_margin: '空腿所在交易所可用保证金不足',
            long_insufficient_depth_within_limit: '多腿保护限价内盘口深度不足',
            short_insufficient_depth_within_limit: '空腿保护限价内盘口深度不足',
            long_risk_tier_limit_exceeded: '多腿超出风险档位上限',
            short_risk_tier_limit_exceeded: '空腿超出风险档位上限',
            long_orderbook_empty: '多腿公开盘口为空',
            short_orderbook_empty: '空腿公开盘口为空',
            long_min_exceeds_max_feasible_steps: '多腿最小下单步数超出可行上限',
            short_min_exceeds_max_feasible_steps: '空腿最小下单步数超出可行上限',
            long_non_linear_or_non_usdt: '多腿非 USDT 线性永续合约',
            short_non_linear_or_non_usdt: '空腿非 USDT 线性永续合约',
            long_invalid_contract_precision: '多腿合约精度规则无效',
            short_invalid_contract_precision: '空腿合约精度规则无效',
            long_leverage_invalid_or_exceeds_tier: '多腿杠杆超出风险档上限',
            short_leverage_invalid_or_exceeds_tier: '空腿杠杆超出风险档上限',
            long_protective_limit_non_positive: '多腿保护限价取整后非正',
            short_protective_limit_non_positive: '空腿保护限价取整后非正',
            r3_no_actual_order_bill_records: '缺少实际成交/资金账单记录',
            kline_duplicate_conflict: '小时 K 线存在重复冲突记录',
            kline_clock_reversal: '小时 K 线响应存在时钟倒退',
            kline_unaligned: '小时 K 线时间未对齐',
            kline_unconfirmed: '小时 K 线尚未收盘',
            empty_effective_window: '时段内没有完整的小时 K 线',
            funding_clock_reversal: '资金费率响应存在时钟倒退',
            no_replayable_legs_in_manifest: '清单中无可供历史回放的加密永续候选',
        };
        if (map[normalized]) return t(map[normalized]);
        if (normalized.startsWith('long_contract_not_trading:') || normalized.startsWith('short_contract_not_trading:')) {
            return t('目标合约当前非正常交易状态');
        }
        if (normalized.startsWith('estimated_depth_ladder_from_public_top_of_book:')) {
            return t('使用公开一档推演保守深度（非实时 L2 盘口）');
        }
        if (normalized.startsWith('inferred_contract_spec_not_live_metadata:')) {
            return t('合约规格由公开行情推演，非实时交易规则元数据');
        }
        if (normalized.startsWith('missing_top_of_book_fallback_to_last_price:')) {
            return t('缺少买一卖一报价，回退至最新成交价估算');
        }
        if (normalized.startsWith('missing_public_quote:')) {
            return t('公开行情缺少该标的报价');
        }
        if (normalized.startsWith('stale_public_quote:')) {
            return t('公开报价已过期');
        }
        if (normalized.includes('okx_exceeds_80d')) {
            return t('OKX 历史资金费超出 80 天核验边界');
        }
        if (normalized.includes('empty_funding_history_not_proof') || normalized.includes('empty_kline_history_not_proof')) {
            return t('历史序列为空，不能作为完整历史证明');
        }
        if (normalized.includes('research_budget_exhausted') || normalized.includes('exchange_spare_quota_exhausted') || normalized.includes('exchange_rate_limit_cooldown')) {
            return t('研究历史拉取配额已耗尽或接口限频冷却中');
        }
        if (normalized.startsWith('kline_missing_hours:') || normalized.startsWith('kline_leading_gap:') || normalized.startsWith('kline_trailing_gap:') || normalized.startsWith('kline_empty_page:')) {
            return t('小时 K 线历史存在缺失时段');
        }
        if (normalized.startsWith('funding_internal_gap:') || normalized.startsWith('funding_leading_uncovered:') || normalized.startsWith('funding_trailing_uncovered:')) {
            return t('历史资金费率存在缺失结算周期');
        }
        if (normalized.startsWith('insufficient_1h_candles:')) {
            return t('小时 K 线样本不足，无法核算价格损益');
        }
        if (normalized.startsWith('missing_r2_quote_depth_archive:')) {
            return t('缺少带时间戳的双腿盘口深度档案');
        }
        if (normalized.startsWith('us_equity_funding_replay_unsupported:')) {
            return t('美股永续暂不支持加密资金费率历史回放');
        }
        if (normalized.startsWith('missing_candidate_exchange:') || normalized.startsWith('missing_cross_leg_exchange:')) {
            return t('候选缺少明确的交易所标识');
        }
        if (normalized.startsWith('funding_fetch_error:') || normalized.startsWith('kline_fetch_error:')) {
            return t('历史数据拉取异常或受限');
        }
        return t('存在未覆盖数据缺口或约束限制');
    }

    function readPaperArbFormPayload() {
        const sym = normalizeSymbol($('mb-paper-symbol')?.value || 'BTC') || 'BTC';
        const longExchange = $('mb-paper-long-ex')?.value || 'binance';
        const shortExchange = $('mb-paper-short-ex')?.value || 'okx';
        const targetNotionalUsdt = Number($('mb-paper-notional')?.value || 1000);
        const slippageBps = Number($('mb-paper-slippage')?.value || 15);
        const maxRelativeResidualPct = Number($('mb-paper-max-rel')?.value || 1);
        const longAvailableBalanceUsdt = Number($('mb-paper-long-bal')?.value || 2000);
        const shortAvailableBalanceUsdt = Number($('mb-paper-short-bal')?.value || 2000);
        const seed = Number($('mb-paper-seed')?.value || 42);
        return {
            symbol: sym,
            longExchange,
            shortExchange,
            targetNotionalUsdt,
            slippageBps,
            maxRelativeResidualPct,
            longAvailableBalanceUsdt,
            shortAvailableBalanceUsdt,
            seed,
        };
    }

    function renderPaperArbResult() {
        const box = $('mb-paper-arb-result');
        if (!box) return;
        if (state.paperArbBusy) {
            box.innerHTML = `<div class="mb-reg-item"><span class="text-dim">${esc(t('正在执行纸面套利试算…'))}</span></div>`;
            return;
        }
        if (state.paperArbError) {
            box.innerHTML = `<div class="mb-reg-item"><span style="color:var(--neon-red);">${esc(t(state.paperArbError))}</span></div>`;
            return;
        }
        const run = state.paperArbMode === 'simulate' ? state.paperArbRun : null;
        const preview = state.paperArbMode === 'preview' ? state.paperArbPreview : null;
        const alignment = run ? run.alignment : preview?.alignment;
        if (!alignment) {
            box.innerHTML = '';
            return;
        }
        const statusMeta = {
            feasible_exact: { text: '零残余精确对齐', tone: 'ok' },
            feasible_bounded: { text: '有界整数对齐', tone: 'ok' },
            infeasible: { text: '当前约束不可行', tone: 'danger' },
            unproven_feasible: { text: '预算耗尽未证明可行', tone: 'warn' },
        }[alignment.status] || { text: '待试算', tone: 'warn' };

        const outcomeMeta = run ? ({
            HEDGED_PAPER_ACTIVE: { text: '纸面对冲生效', tone: 'ok' },
            IMBALANCED_PAPER: { text: '纸面成交失衡', tone: 'danger' },
            CANCELLED_ZERO_FILL: { text: '保护限价零成交', tone: 'warn' },
            REJECTED_INFEASIBLE: { text: '试算不可行未提交', tone: 'danger' },
        }[run.outcome] || { text: '已完成', tone: 'warn' }) : null;

        const legsHtml = alignment.longLeg && alignment.shortLeg ? `
            <div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('做多腿'))} (${esc(VENUE_NAME[alignment.longLeg.exchange] || alignment.longLeg.exchange)}):
                ${esc(alignment.longLeg.nativeQty)} ${esc(t(alignment.longLeg.nativeUnit === 'contract' ? '张' : '币'))}
                (<span translate="no">${esc(alignment.longLeg.baseQty)} ${esc(alignment.economicSymbol)}</span>) ·
                ${esc(t('保护买限价'))} ${esc(alignment.longLeg.protectiveLimitPrice)} ·
                ${esc(t('保证金占用'))} ${esc(alignment.longLeg.marginUtilizationPct)}%
            </div>
            <div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('做空腿'))} (${esc(VENUE_NAME[alignment.shortLeg.exchange] || alignment.shortLeg.exchange)}):
                ${esc(alignment.shortLeg.nativeQty)} ${esc(t(alignment.shortLeg.nativeUnit === 'contract' ? '张' : '币'))}
                (<span translate="no">${esc(alignment.shortLeg.baseQty)} ${esc(alignment.economicSymbol)}</span>) ·
                ${esc(t('保护卖底价'))} ${esc(alignment.shortLeg.protectiveLimitPrice)} ·
                ${esc(t('保守预算价'))} ${esc(alignment.shortLeg.budgetPrice)} ·
                ${esc(t('保证金占用'))} ${esc(alignment.shortLeg.marginUtilizationPct)}%
            </div>
            <div class="mono text-dim" style="font-size:10.5px;">
                ${esc(t('相对残余'))}: ${esc(alignment.worstCase?.relativeResidualPct ?? 0)}% ·
                ${esc(t('绝对残余'))}: ${esc(alignment.worstCase?.absoluteResidualUsdt ?? 0)} USDT ·
                ${esc(t('最坏单边裸露'))}: ${esc(alignment.worstCase?.worstSingleLegNakedUsdt ?? 0)} USDT
            </div>
        ` : `<div class="text-dim" style="font-size:11px; color:var(--neon-yellow);">${esc((alignment.blockingReasons || []).map((r) => translatePaperReasonCode(r)).join(' · '))}</div>`;

        const simHtml = run ? `
            <div class="mb-reg-item" style="background:rgba(0,243,255,0.06); border-color:rgba(0,243,255,0.28);">
                <div class="mb-reg-item-head">
                    <span class="mono" style="font-size:11px;" translate="no">${esc(run.runId)} · seed=${esc(run.seed)}</span>
                    <span class="mb-row-tag" data-tone="${outcomeMeta.tone}">${esc(t(outcomeMeta.text))}</span>
                </div>
                ${run.longFill && run.shortFill ? `
                <div class="mono text-dim" style="font-size:10.5px;">
                    ${esc(t('多腿成交'))}: ${esc(Math.round(run.longFill.fillRatio * 100))}% (${esc(run.longFill.latencyMs)}ms) ·
                    ${esc(t('空腿成交'))}: ${esc(Math.round(run.shortFill.fillRatio * 100))}% (${esc(run.shortFill.latencyMs)}ms)
                </div>
                <div class="mono text-dim" style="font-size:10.5px;">
                    ${esc(t('模拟手续费'))}: ${esc(run.totalFeeUsdt)} USDT ·
                    ${esc(t('成交后净失衡'))}: ${esc(run.netImbalanceUsdt)} USDT
                </div>` : ''}
            </div>
        ` : '';

        const scenarios = (run ? run.riskScenarios : preview?.riskScenarios) || [];
        const scenHtml = scenarios.length ? `
            <div class="text-dim" style="font-size:10.5px; font-weight:700; margin-top:2px;">${esc(t('四类极端风险情景说明'))}</div>
            <div class="mb-paper-scenarios">
                ${scenarios.map((sc) => `<div class="mb-paper-scenario-card" data-sev="${esc(sc.severity)}">
                    <div style="font-weight:700;">${esc(t(sc.title))}</div>
                    <div class="mono text-dim" style="font-size:10px;">${esc(t('裸露'))}: ${esc(sc.nakedExposureUsdt)} USDT · ${esc(t('应急平仓估费'))}: ${esc(sc.estimatedEmergencyExitCostUsdt)} USDT</div>
                    <div class="text-dim" style="font-size:10px; line-height:1.35;">${esc(t(sc.recommendedAction))}</div>
                </div>`).join('')}
            </div>
        ` : '';

        const gaps = (run ? run.dataGaps : preview?.dataGaps) || [];
        const gapsHtml = gaps.length
            ? `<div class="text-dim" style="font-size:10px;">${esc(t('数据披露'))}: ${esc(gaps.slice(0, 3).map((g) => translatePaperReasonCode(g)).join(' · '))}</div>`
            : '';

        box.innerHTML = `<div class="mb-reg-item">
            <div class="mb-reg-item-head">
                <span style="font-weight:700; font-size:11.5px;">${esc(t('纸面对齐结果（不可提交实盘）'))}</span>
                <span class="mb-row-tag" data-tone="${statusMeta.tone}">${esc(t(statusMeta.text))}</span>
            </div>
            ${legsHtml}
            ${simHtml}
            ${scenHtml}
            ${gapsHtml}
        </div>`;
    }

    async function runPaperArbPreview() {
        if (state.paperArbBusy) return;
        const execTask = async () => {
            const payload = readPaperArbFormPayload();
            delete payload.seed;
            state.paperArbBusy = true;
            state.paperArbError = '';
            syncWriteGating();
            renderPaperArbResult();
            try {
                const resp = await fetch('/api/arb-paper/preview', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                    body: JSON.stringify(payload),
                });
                const data = await resp.json().catch(() => ({}));
                if (!resp.ok || !data.success || !data.data) throw new Error(data.message || `HTTP ${resp.status}`);
                state.paperArbMode = 'preview';
                state.paperArbPreview = data.data;
                state.paperArbRun = null;
            } catch (err) {
                state.paperArbError = err?.message || '纸面套利试算失败';
            } finally {
                state.paperArbBusy = false;
                syncWriteGating();
                renderPaperArbResult();
            }
        };
        if (window.QuantUI?.ActionGuard?.run) {
            await window.QuantUI.ActionGuard.run({ key: 'mb-paper-arb', overlay: false }, execTask);
        } else {
            await execTask();
        }
    }

    async function runPaperArbSimulate() {
        if (state.paperArbBusy) return;
        if (isWriteConfigLocked()) {
            showToast(t('纸面跨所套利试算（无实盘权限）'), t('当前为配置只读态，禁止写入纸面模拟账本（可继续只读预览）'), 'warning');
            return;
        }
        const execTask = async () => {
            const payload = readPaperArbFormPayload();
            state.paperArbBusy = true;
            state.paperArbError = '';
            syncWriteGating();
            renderPaperArbResult();
            try {
                const resp = await fetch('/api/arb-paper/simulate', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                    body: JSON.stringify(payload),
                });
                const data = await resp.json().catch(() => ({}));
                if (!resp.ok || !data.success || !data.data) throw new Error(data.message || `HTTP ${resp.status}`);
                state.paperArbMode = 'simulate';
                state.paperArbRun = data.data;
                showToast(t('纸面模拟撮合'), `${data.data.economicSymbol} · ${data.data.runId}`, 'info');
            } catch (err) {
                state.paperArbError = err?.message || '纸面撮合模拟失败';
            } finally {
                state.paperArbBusy = false;
                syncWriteGating();
                renderPaperArbResult();
            }
        };
        if (window.QuantUI?.ActionGuard?.run) {
            await window.QuantUI.ActionGuard.run({ key: 'mb-paper-arb', overlay: false }, execTask);
        } else {
            await execTask();
        }
    }

    async function cancelResearchRun(runId) {
        try {
            const resp = await fetch(`/api/board-research/runs/${encodeURIComponent(runId)}/cancel`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'X-Quant-No-Overlay': '1' }),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.success) {
                stopResearchRunPoll();
                if (state.activeResearchRun?.runId === runId) {
                    state.activeResearchRun = { ...state.activeResearchRun, status: 'cancelled' };
                    renderResearchRunResult();
                }
                showToast(t('前向评估'), t('研究任务已取消'), 'info');
            } else if (data.message) {
                showToast(t('前向评估'), t(data.message), 'error');
            }
        } catch {}
    }

    function handoffManifestToLab(manifestId) {
        const mf = state.manifests.find((m) => m.manifestId === manifestId);
        if (!mf || !Array.isArray(mf.candidates) || !mf.candidates.length) {
            showToast(t('预填实验室'), t('该清单缺少有效正权重标的，无法预填回测池。'), 'warning');
            return;
        }
        // Strictly refuse silently substituting Binance for OKX / Gate / cross-venue pools!
        if (mf.scope !== 'binance') {
            showToast(t('预填实验室'), t('量化实验室仅支持 Binance 单所策略回测，禁止静默替换为 Binance；请点击「前向评估」执行独立研究验证。'), 'warning');
            return;
        }
        const isEquity = mf.assetClass === 'us_equity' || mf.board === 'us_equity';
        if (isEquity && window.monitor?.tokenizedStockModuleEnabled !== true) {
            showToast(t('预填实验室'), t('美股永续模块未启用，无法预填美股实验室。'), 'warning');
            return;
        }
        const activeRoles = new Set(['core_long', 'core_short', 'hedge_long', 'hedge_short']);
        const maxPool = isEquity ? 16 : 12;
        const symbols = [];
        const excludedItems = [];
        for (const c of mf.candidates) {
            if ((c.role && !activeRoles.has(c.role)) || (typeof c.weightPct === 'number' && c.weightPct <= 0)) {
                excludedItems.push({ symbol: c.symbol, reason: c.role || 'zero_weight' });
                continue;
            }
            const formatted = isEquity
                ? (String(c.symbol).toUpperCase().endsWith('USDT') ? String(c.symbol).toUpperCase() : `${String(c.symbol).toUpperCase()}USDT`)
                : String(c.symbol).toUpperCase();
            if (!isEquity && !/^[A-Z0-9._-]+$/.test(formatted)) {
                excludedItems.push({ symbol: c.symbol, reason: 'non_ascii' });
                continue;
            }
            if (symbols.includes(formatted)) continue;
            if (symbols.length >= maxPool) {
                excludedItems.push({ symbol: c.symbol, reason: 'pool_limit' });
                continue;
            }
            symbols.push(formatted);
        }
        if (!symbols.length) {
            showToast(t('预填实验室'), t('该清单缺少有效正权重标的，无法预填回测池。'), 'warning');
            return;
        }
        const targetLab = isEquity ? 'us_equity' : 'quant';
        const refId = window.QuantUI?.LabHandoff?.stage({
            manifestId: mf.manifestId,
            targetLab,
            symbols,
            excludedItems,
        });
        if (!refId) return;
        const navigated = window.QuantUI?.AppNav?.go?.({
            tab: 'tab-intelligent-backtest',
            subTab: targetLab,
        });
        if (navigated === false) {
            window.QuantUI?.LabHandoff?.clear?.(refId);
            showToast(t('预填实验室'), t('智能回测页签当前不可用，请登录后重试。'), 'warning');
        }
    }

    async function saveWatchRuleForRow(rowKey) {
        if (isWriteConfigLocked()) {
            showToast(t('关注与阈值提醒'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        const row = findRowByKey(rowKey);
        if (!row) return;
        const form = document.querySelector(`[data-watch-form="${CSS.escape(rowKey)}"]`);
        const readVal = (k) => form?.querySelector(`[data-wf="${k}"]`)?.value ?? '';
        const thresholdNum = Number(readVal('threshold'));
        const condition = Number.isFinite(thresholdNum) && readVal('threshold') !== ''
            ? {
                metric: readVal('metric') || (state.scope === 'cross' ? 'entryPriceSpreadBps' : 'priceChange24h'),
                operator: readVal('operator') === 'lte' ? 'lte' : 'gte',
                threshold: thresholdNum,
                hysteresis: Math.max(0, Number(readVal('hysteresis')) || 0),
                minDwellSec: Math.max(0, Math.floor(Number(readVal('minDwellSec')) || 0)),
                cooldownSec: Math.max(10, Math.floor(Number(readVal('cooldownSec')) || 300)),
            }
            : null;
        try {
            const resp = await fetch('/api/market-boards/watchlist', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({
                    candidateKey: rowKey,
                    symbol: row.symbol,
                    scope: state.scope,
                    board: state.board,
                    assetClass: row.assetClass || (state.board === 'us_equity' ? 'us_equity' : 'crypto_perp'),
                    longExchange: row.longExchange || null,
                    shortExchange: row.shortExchange || null,
                    condition,
                    notes: String(readVal('notes') || '').trim().slice(0, 120),
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.watchlist = Array.isArray(data.items) ? data.items : state.watchlist;
            state.watchDrafts.delete(rowKey);
            renderRegistryPanel();
            renderBoardTable();
            showToast(t('关注与阈值提醒'), `${row.symbol} ${t('已关注')}`, 'success');
        } catch (err) {
            showToast(t('关注与阈值提醒'), t(err.message || '保存失败'), 'error');
        }
    }

    async function quickToggleWatch(rowKey) {
        if (isWriteConfigLocked()) {
            showToast(t('关注与阈值提醒'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        const existing = state.watchlist.find((w) => w.candidateKey === rowKey);
        if (existing) {
            await removeWatchlistItem(existing.id, existing.symbol);
            return;
        }
        const row = findRowByKey(rowKey);
        if (!row) return;
        try {
            const resp = await fetch('/api/market-boards/watchlist', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({
                    candidateKey: rowKey,
                    symbol: row.symbol,
                    scope: state.scope,
                    board: state.board,
                    assetClass: row.assetClass || (state.board === 'us_equity' ? 'us_equity' : 'crypto_perp'),
                    longExchange: row.longExchange || null,
                    shortExchange: row.shortExchange || null,
                    condition: null,
                    notes: '',
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.watchlist = Array.isArray(data.items) ? data.items : state.watchlist;
            state.watchDrafts.delete(rowKey);
            renderRegistryPanel();
            renderBoardTable();
            showToast(t('关注与阈值提醒'), `${row.symbol} ${t('已关注')}`, 'success');
        } catch (err) {
            showToast(t('关注与阈值提醒'), t(err.message || '保存失败'), 'error');
        }
    }

    async function removeWatchlistItem(id, symbol) {
        if (isWriteConfigLocked()) {
            showToast(t('关注与阈值提醒'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        const confirmed = window.QuantUI?.Modal?.confirm
            ? await window.QuantUI.Modal.confirm({
                title: t('移除关注候选'),
                message: t('确认移除关注候选「{symbol}」？', { symbol: symbol || '' }),
                confirmText: t('删除'),
                cancelText: t('取消'),
                tone: 'danger',
            })
            : false;
        if (!confirmed) return;
        try {
            const resp = await fetch(`/api/market-boards/watchlist/${encodeURIComponent(id)}`, {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'X-Quant-No-Overlay': '1' }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.watchlist = Array.isArray(data.items) ? data.items : state.watchlist.filter((w) => w.id !== id);
            renderRegistryPanel();
            renderBoardTable();
        } catch (err) {
            showToast(t('关注与阈值提醒'), t(err.message || '删除失败'), 'error');
        }
    }

    async function evaluateWatchlistNow() {
        if (isWriteConfigLocked()) {
            showToast(t('关注与阈值提醒'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        try {
            const resp = await fetch('/api/market-boards/watchlist/evaluate', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'X-Quant-No-Overlay': '1' }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.watchlist = Array.isArray(data.items) ? data.items : state.watchlist;
            state.alertEvents = Array.isArray(data.events) ? data.events : state.alertEvents;
            renderRegistryPanel();
            for (const ev of data.newlyTriggered || []) {
                showToast(t('提醒触发：{symbol}', { symbol: ev.symbol }), `${ev.metric} = ${ev.metricValue}`, 'warning');
            }
        } catch (err) {
            showToast(t('关注与阈值提醒'), t(err.message || '评估失败'), 'error');
        }
    }

    async function markAlertReviewed(eventId) {
        if (isWriteConfigLocked()) return;
        try {
            const resp = await fetch(`/api/market-boards/watchlist/alerts/${encodeURIComponent(eventId)}/review`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({ reviewNote: 'reviewed' }),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.success) {
                state.alertEvents = Array.isArray(data.events) ? data.events : state.alertEvents;
                renderRegistryPanel();
            }
        } catch {}
    }

    async function recordCurrentObservation() {
        if (isWriteConfigLocked()) {
            showToast(t('登记当前观测'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        try {
            const resp = await fetch('/api/board-research/observations', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({
                    scope: state.scope,
                    board: state.board,
                    viewMode: state.viewMode,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            showToast(
                t('登记当前观测'),
                data.deduplicated
                    ? t('已记录去重观测快照（同时间窗已合并）')
                    : t('已登记当前榜单观测快照：{id}', { id: data.observation?.observationId || '' }),
                'success',
            );
        } catch (err) {
            showToast(t('登记当前观测'), t(err.message || '保存失败'), 'error');
        }
    }

    async function registerManifestPayload(payload) {
        if (isWriteConfigLocked()) {
            showToast(t('登记研究清单'), t('当前为配置只读态，无法修改关注或登记研究数据'), 'warning');
            return;
        }
        try {
            const resp = await fetch('/api/board-research/manifests', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify(payload),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success || !data.manifest) throw new Error(data.message || `HTTP ${resp.status}`);
            state.manifests = [data.manifest, ...state.manifests.filter((m) => m.manifestId !== data.manifest.manifestId)].slice(0, 20);
            renderRegistryPanel();
            showToast(t('登记研究清单'), t('已登记不可变研究清单：{id}', { id: data.manifest.manifestId }), 'success');
        } catch (err) {
            showToast(t('登记研究清单'), t(err.message || '保存失败'), 'error');
        }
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
                const issue = {
                    local_quota: '榜单额度已用完', spare_wait: '等待空闲额度', upstream_limit: '交易所限流中',
                    expired_quotes: '行情过期', unavailable: '暂不可达',
                }[h?.issue];
                const tone = h?.coolingDown ? 'error' : h?.ok && !h.stale && !issue ? 'ok' : 'warn';
                const statusTxt = issue ? [h.ok ? h.symbolCount : null, t(issue)].filter(v => v !== null).join(' · ')
                    : !h || h.fetchedAt === null ? t('待同步')
                    : !h.ok ? t('暂不可达')
                    : h.stale ? `${h.symbolCount} · ${t('部分指标缺失')}` : String(h.symbolCount);
                return `<span class="mb-meta-item" data-tone="${tone}"><span class="mb-meta-dot" aria-hidden="true"></span><span>${esc(VENUE_NAME[v] || v)} ${esc(statusTxt)}</span></span>`;
            });
            const caps = [];
            if (state.scope !== 'cross' && state.capabilities?.[state.scope]) {
                const cap = state.capabilities[state.scope];
                caps.push(t('批量费率'));
                if (cap.supportsBulkOpenInterest) {
                    caps.push(t('全量 OI'));
                } else if (state.scope === 'binance' && state.hubDiag?.binanceOiCoverage?.sampledCount > 0) {
                    const cov = state.hubDiag.binanceOiCoverage;
                    caps.push(t('Top50 OI 采样 {n}/{d}', { n: cov.sampledCount, d: cov.denominatorCount }));
                } else {
                    caps.push(t('OI 需切所/跨所'));
                }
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

    function captureTableFocusState() {
        const tableWrap = document.querySelector('#tab-boards .mb-table-wrap');
        const active = document.activeElement;
        const tbody = $('mb-table-body');
        let focusMeta = null;
        if (active && tbody && tbody.contains(active)) {
            const tr = active.closest('tr[data-row-key], tr[data-detail-for]');
            const rk = tr?.dataset?.rowKey || tr?.dataset?.detailFor || '';
            const attrs = ['data-mb-toggle', 'data-mb-expand', 'data-mb-watch', 'data-mb-chart', 'data-mb-load-sentiment', 'data-mb-register-row-manifest', 'data-wf'];
            let matchedAttr = null;
            for (const a of attrs) {
                if (active.hasAttribute(a)) {
                    matchedAttr = [a, active.getAttribute(a) || ''];
                    break;
                }
            }
            const isChk = active.classList?.contains('mb-row-chk');
            if (rk && (matchedAttr || isChk)) {
                focusMeta = { rk, matchedAttr, isChk };
            }
        }
        return {
            scrollLeft: tableWrap?.scrollLeft ?? 0,
            scrollTop: tableWrap?.scrollTop ?? 0,
            focusMeta,
        };
    }

    function restoreTableFocusState(savedFocus) {
        if (!savedFocus) return;
        const tableWrap = document.querySelector('#tab-boards .mb-table-wrap');
        if (tableWrap) {
            tableWrap.scrollLeft = savedFocus.scrollLeft;
            tableWrap.scrollTop = savedFocus.scrollTop;
        }
        const fm = savedFocus.focusMeta;
        if (!fm) return;
        const tbody = $('mb-table-body');
        if (!tbody) return;
        const rowSel = `tr[data-row-key="${CSS.escape(fm.rk)}"], tr[data-detail-for="${CSS.escape(fm.rk)}"]`;
        const tr = tbody.querySelector(rowSel);
        if (!tr) return;
        const target = fm.isChk
            ? tr.querySelector('.mb-row-chk')
            : fm.matchedAttr
                ? tr.querySelector(`[${fm.matchedAttr[0]}="${CSS.escape(fm.matchedAttr[1])}"]`)
                : null;
        if (target && typeof target.focus === 'function') {
            try { target.focus({ preventScroll: true }); } catch {}
        }
    }

    function renderBoardTable(flashes = new Map()) {
        const thead = $('mb-table-head');
        const tbody = $('mb-table-body');
        if (!thead || !tbody) return;
        const savedFocus = captureTableFocusState();

        if (!state.snapshot) {
            tbody.innerHTML = `<tr><td colspan="11" class="mb-empty-state">${esc(t(state.paused ? '已暂停，请手动刷新或恢复推送。' : '正在同步交易所实时榜单…'))}</td></tr>`;
            return;
        }

        if (state.scope === 'cross') {
            renderCrossTable(thead, tbody);
            restoreTableFocusState(savedFocus);
            return;
        }

        const isEquity = state.board === 'us_equity';
        const extraColSort = state.board === 'oi'
            ? 'openInterestUsd'
            : state.board === 'volatility'
                ? 'amplitude24hPct'
                : state.board === 'new_listing'
                    ? 'listedDays'
                    : 'spreadBps';
        const extraColLabel = state.board === 'oi'
            ? 'OI / 价差'
            : state.board === 'volatility'
                ? '24H 振幅 / 价差'
                : state.board === 'new_listing'
                    ? '上线天数 / 价差'
                    : '价差 / OI';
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
            <th class="mb-sortable" data-sort="${extraColSort}">${esc(t(extraColLabel))}${sortArrow(extraColSort)}</th>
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
            const fk = `${r.exchange}:${r.assetClass}:${r.symbol}`;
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
                : state.board === 'volatility'
                    ? `${r.amplitude24hPct != null ? `${Number(r.amplitude24hPct).toFixed(1)}%` : '--'} <span class="text-dim">/ ${r.spreadBps !== null ? `${r.spreadBps}bps` : '--'}</span>`
                    : state.board === 'new_listing'
                        ? `${r.listedDays != null ? `${r.listedDays}d` : '--'} <span class="text-dim">/ ${r.spreadBps !== null ? `${r.spreadBps}bps` : '--'}</span>`
                        : `${r.spreadBps !== null ? `${r.spreadBps}bps` : '--'} <span class="text-dim">/ ${r.openInterestUsd ? fmtUsdCompact(r.openInterestUsd) : '--'}</span>`;
            const shortMom = `${fmtPct(r.priceChange5m, 2)} <span class="text-dim">/ ${fmtPct(r.priceChange1h, 2)}</span>`;
            const intervalBadge = r.fundingRate != null && r.fundingIntervalHours && r.fundingIntervalHours !== 8
                ? `<span class="mb-row-tag" data-tone="warn">${r.fundingIntervalHours}h</span>`
                : '';

            const rowKey = r.candidateKey || `single:${r.exchange}:${r.assetClass}:${r.contract || r.symbol}`;
            const selId = r.selectionId || '';
            const exactSelected = state.basketEntries.some((e) => e.symbol === r.symbol && (!e.candidateKey || e.candidateKey === rowKey));
            const diffDirectionInBasket = inBasket && !exactSelected;
            const watched = isWatchedKey(rowKey);
            const expanded = state.expandedRowKey === rowKey;
            const curatedTag = r.curated?.tier && CURATED_TIER_META[r.curated.tier]
                ? `<span class="mb-row-tag" data-tone="${CURATED_TIER_META[r.curated.tier].tone}">${esc(t(CURATED_TIER_META[r.curated.tier].text))}</span>`
                : '';
            return `<tr class="${inBasket ? 'is-selected' : ''}${flCls}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}">
                <td><input type="checkbox" class="mb-row-chk" data-sym="${esc(r.symbol)}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}" data-readonly-exempt="1" ${exactSelected ? 'checked' : ''} aria-label="${esc(r.symbol)}"></td>
                <td class="mono text-dim">${idx + 1}</td>
                <td>
                    <div class="mb-sym-cell">
                        <span class="mb-sym-name" translate="no">${esc(r.symbol)}</span>
                        ${curatedTag}${sectorTag}${tagsHtml}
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
                        <button type="button" class="mb-mini-btn${exactSelected ? ' is-selected' : ''}" data-mb-toggle="${esc(r.symbol)}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}" data-readonly-exempt="1">${esc(exactSelected ? t('已入篮') : diffDirectionInBasket ? t('替换入篮') : t('+ 入篮'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary${expanded ? ' is-selected' : ''}" data-mb-expand="${esc(rowKey)}" data-readonly-exempt="1">${esc(t('详情'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary${watched ? ' is-selected' : ''}" data-mb-watch="${esc(rowKey)}" title="${esc(watched ? t('已关注') : t('关注'))}">${watched ? '★' : '☆'}</button>
                        ${localVenue ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-chart="${esc(r.symbol)}" data-mb-equity="${isEquity ? '1' : '0'}" data-readonly-exempt="1" title="${esc(t('跳转查看K线'))}">${esc(t('K线'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary" data-mb-open="${esc(r.symbol)}" data-mb-equity="${isEquity ? '1' : '0'}" data-readonly-exempt="1" title="${esc(t('预填手动开仓抽屉'))}">${esc(t('开仓'))}</button>` : ''}
                    </div>
                </td>
            </tr>${expanded ? renderRowDetailExpansion(r, rowKey, 11, false) : ''}`;
        }).join('');
        syncWriteGating();
        restoreTableFocusState(savedFocus);
    }

    function renderCrossTable(thead, tbody) {
        thead.innerHTML = `<tr>
            <th style="width:28px;">${esc(t('选'))}</th>
            <th>#</th>
            <th>${esc(t('标的'))}</th>
            <th>${esc(t('套利腿 (多 / 空)'))}</th>
            <th>${esc(t('三所费率对比'))}</th>
            <th class="mb-sortable" data-sort="annualizedSpreadPct">${esc(t('日化 / 年化费率差'))}${sortArrow('annualizedSpreadPct')}</th>
            <th class="mb-sortable" data-sort="entryPriceSpreadBps">${esc(t('入场价差'))}${sortArrow('entryPriceSpreadBps')}</th>
            <th class="mb-sortable" data-sort="maxPriceSpreadBps">${esc(t('双腿末价差'))}${sortArrow('maxPriceSpreadBps')}</th>
            <th class="mb-sortable" data-sort="breakEvenDays">${esc(t('预估回本'))}${sortArrow('breakEvenDays')}</th>
            <th class="mb-sortable" data-sort="minLegVolume24h">${esc(t('最小腿成交额 / 流动性'))}${sortArrow('minLegVolume24h')}</th>
            ${state.viewMode === 'curated' ? `<th>${esc(t('精选等级'))}</th>` : `<th class="mb-sortable" data-sort="arbScore">${esc(t('套利分'))}${sortArrow('arbScore')}</th>`}
            <th>${esc(t('操作'))}</th>
        </tr>`;

        const rows = Array.isArray(state.snapshot.crossRows) ? state.snapshot.crossRows : [];
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="12" class="mb-empty-state">${esc(t('当前筛选条件下暂无跨所套利/价差标的，请放宽条件或等待三所行情同步。'))}</td></tr>`;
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

            const rowKey = r.candidateKey || `cross:${r.symbol}:${r.longExchange}->${r.shortExchange}:${state.board}`;
            const selId = r.selectionId || '';
            const exactSelected = state.basketEntries.some((e) => e.symbol === r.symbol && (!e.candidateKey || e.candidateKey === rowKey));
            const diffDirectionInBasket = inBasket && !exactSelected;
            const watched = isWatchedKey(rowKey);
            const expanded = state.expandedRowKey === rowKey;
            const curatedTag = r.curated?.tier && CURATED_TIER_META[r.curated.tier]
                ? `<span class="mb-row-tag" data-tone="${CURATED_TIER_META[r.curated.tier].tone}">${esc(t(CURATED_TIER_META[r.curated.tier].text))}</span>`
                : '';

            return `<tr class="${inBasket ? 'is-selected' : ''}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}">
                <td><input type="checkbox" class="mb-row-chk" data-sym="${esc(r.symbol)}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}" data-readonly-exempt="1" ${exactSelected ? 'checked' : ''} aria-label="${esc(r.symbol)}"></td>
                <td class="mono text-dim">${idx + 1}</td>
                <td>
                    <div class="mb-sym-cell">
                        <span class="mb-sym-name" translate="no">${esc(r.symbol)}</span>
                        <span class="mb-row-tag">${r.exchangesCount}${esc(t('所'))}</span>
                        ${curatedTag}${mismatchTag}
                    </div>
                </td>
                <td class="mono" style="font-size:11.5px;">
                    <span class="text-green">${esc(t('多'))} ${esc(VENUE_SHORT[r.longExchange] || r.longExchange)}</span>
                    <span class="text-dim"> / </span>
                    <span class="text-red">${esc(t('空'))} ${esc(VENUE_SHORT[r.shortExchange] || r.shortExchange)}</span>
                </td>
                <td><div class="mb-venue-mini-stack">${venueLines}</div></td>
                <td class="mono">
                    <span class="text-green">${fmtPct(r.dailyFundingSpreadPct, 3)}</span>
                    <div class="text-cyan" style="font-size:11px;">APR ${fmtPct(r.annualizedSpreadPct, 1)}</div>
                </td>
                <td class="mono" style="font-size:11.5px;">
                    <span class="${entryCls}">${r.entryPriceSpreadBps !== null ? `${r.entryPriceSpreadBps >= 0 ? '+' : ''}${r.entryPriceSpreadBps}bps` : '--'}</span>
                </td>
                <td class="mono" style="font-size:11.5px;">
                    <span>Δ ${esc(r.maxPriceSpreadBps)}bps</span>
                    <div class="text-dim" style="font-size:10.5px;">${esc(VENUE_SHORT[r.lowestPriceExchange] || r.lowestPriceExchange)}→${esc(VENUE_SHORT[r.highestPriceExchange] || r.highestPriceExchange)}</div>
                </td>
                <td class="mono">
                    ${r.breakEvenDays !== null ? `${r.breakEvenDays}${esc(t('天'))}` : '--'}
                    <div class="text-dim" style="font-size:10.5px;">${esc(t('成本'))} ${r.estimatedRoundTripCostBps}bps</div>
                </td>
                <td class="mono">
                    ${fmtUsdCompact(r.minLegVolume24h)}
                    <span class="mb-row-tag" data-tone="${liqTone}">${r.liquidityGrade}</span>
                </td>
                <td class="mono text-cyan" style="font-weight:700;">${state.viewMode === 'curated' ? (r.curated?.tier ? esc(t(CURATED_TIER_META[r.curated.tier]?.text || r.curated.tier)) : '--') : (r.arbScore == null ? '--' : r.arbScore.toFixed(1))}</td>
                <td>
                    <div class="mb-row-actions">
                        <button type="button" class="mb-mini-btn${exactSelected ? ' is-selected' : ''}" data-mb-toggle="${esc(r.symbol)}" data-row-key="${esc(rowKey)}" data-selection-id="${esc(selId)}" data-readonly-exempt="1">${esc(exactSelected ? t('已入篮') : diffDirectionInBasket ? t('替换入篮') : t('+ 入篮'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary${expanded ? ' is-selected' : ''}" data-mb-expand="${esc(rowKey)}" data-readonly-exempt="1">${esc(t('详情'))}</button>
                        <button type="button" class="mb-mini-btn is-secondary${watched ? ' is-selected' : ''}" data-mb-watch="${esc(rowKey)}" title="${esc(watched ? t('已关注') : t('关注'))}">${watched ? '★' : '☆'}</button>
                        ${r.venues?.[state.activeExchange] ? `<button type="button" class="mb-mini-btn is-secondary" data-mb-chart="${esc(r.symbol)}" data-mb-equity="0" data-readonly-exempt="1">${esc(t('K线'))}</button>` : ''}
                    </div>
                </td>
            </tr>${expanded ? renderRowDetailExpansion(r, rowKey, 12, true) : ''}`;
        }).join('');
        syncWriteGating();
    }

    // =========================================================================
    // BASKET & AI ANALYSIS WORKBENCH
    // =========================================================================

    function findRowEntryForSymbol(sym, selectionId, candidateKey) {
        if (!state.snapshot) return null;
        const matches = (r) => {
            if (selectionId && r.selectionId !== selectionId) return false;
            const key = r.candidateKey || (state.scope === 'cross'
                ? `cross:${r.symbol}:${r.longExchange}->${r.shortExchange}:${state.board}`
                : `single:${r.exchange}:${r.assetClass}:${r.contract || r.symbol}`);
            return !candidateKey || candidateKey === key;
        };
        if (state.scope === 'cross') {
            const rows = state.snapshot.crossRows || [];
            // First check alternate directed combinations if selectionId or candidateKey matches an alternate
            if (selectionId || candidateKey) {
                for (const r of rows) {
                    const alts = r.curated?.alternateDirections || [];
                    if (r.symbol !== sym) continue;
                    const alt = alts.find(matches);
                    if (alt) {
                        return {
                            symbol: r.symbol,
                            candidateKey: alt.candidateKey,
                            selectionId: alt.selectionId || null,
                            scope: 'cross',
                            board: r.board || state.board,
                            longExchange: alt.longExchange,
                            shortExchange: alt.shortExchange,
                            legacy: !alt.selectionId,
                        };
                    }
                }
            }
            const row = rows.find((r) => r.symbol === sym && matches(r));
            if (!row) return null;
            return {
                symbol: row.symbol,
                candidateKey: row.candidateKey || `cross:${row.symbol}:${row.longExchange}->${row.shortExchange}:${state.board}`,
                selectionId: row.selectionId || null,
                scope: 'cross',
                board: row.board || state.board,
                longExchange: row.longExchange,
                shortExchange: row.shortExchange,
                legacy: !row.selectionId,
            };
        }
        const rows = state.snapshot.rows || [];
        const row = rows.find((r) => r.symbol === sym && matches(r));
        if (!row) return null;
        return {
            symbol: row.symbol,
            candidateKey: row.candidateKey || `single:${row.exchange}:${row.assetClass}:${row.contract || row.symbol}`,
            selectionId: row.selectionId || null,
            scope: row.exchange,
            board: state.board,
            longExchange: null,
            shortExchange: null,
            legacy: !row.selectionId,
        };
    }

    function formatEntryDesc(entry) {
        if (!entry) return '';
        if (entry.longExchange && entry.shortExchange) {
            return `${entry.symbol} (${t('多')} ${VENUE_SHORT[entry.longExchange]} / ${t('空')} ${VENUE_SHORT[entry.shortExchange]})`;
        }
        if (entry.scope) return `${entry.symbol} (${VENUE_SHORT[entry.scope] || entry.scope})`;
        return entry.symbol;
    }

    async function toggleSymbolInBasket(rawSym, opts = {}) {
        const sym = normalizeSymbol(rawSym);
        if (!sym) {
            showToast(t('AI 组合分析篮'), t('不支持该合约名称格式，请从榜单选择有效标的'), 'warning');
            return;
        }
        const matched = findRowEntryForSymbol(sym, opts.selectionId, opts.candidateKey);
        if (!opts.forceRemove && (opts.selectionId || opts.candidateKey) && !matched) {
            showToast(t('AI 组合分析篮'), t('候选行情已更新，请核对方向后重新选择。'), 'warning');
            renderBoardTable();
            return;
        }
        const nextEntry = matched || {
            symbol: sym,
            candidateKey: opts.candidateKey || null,
            selectionId: opts.selectionId || null,
            scope: state.scope,
            board: state.board,
            longExchange: opts.longExchange || null,
            shortExchange: opts.shortExchange || null,
            legacy: !opts.selectionId,
        };
        const idx = state.basketEntries.findIndex((e) => e.symbol === sym);
        if (idx >= 0) {
            const existing = state.basketEntries[idx];
            if (!opts.forceRemove && existing.candidateKey && nextEntry.candidateKey && existing.candidateKey !== nextEntry.candidateKey) {
                const confirmed = window.QuantUI?.Modal?.confirm
                    ? await window.QuantUI.Modal.confirm({
                        title: t('替换分析篮中的同标候选'),
                        message: t('分析篮已包含不同方向/交易所组合的同标候选，是否替换？'),
                        detail: `${t('当前')}: ${formatEntryDesc(existing)}\n${t('替换为')}: ${formatEntryDesc(nextEntry)}`,
                        confirmText: t('确认替换'),
                        cancelText: t('保留原候选'),
                        tone: 'warning',
                    })
                    : false;
                if (!confirmed) {
                    renderBoardTable();
                    return;
                }
                state.basketEntries[idx] = nextEntry;
                if (nextEntry.selectionId) promoteSelectionsInSession([nextEntry.selectionId]);
            } else if (opts.addOnly) {
                return;
            } else {
                state.basketEntries.splice(idx, 1);
            }
        } else {
            if (state.basketEntries.length >= MAX_BASKET) {
                showToast(t('AI 组合分析篮'), t('单次组合分析最多支持 {max} 个标的', { max: MAX_BASKET }), 'warning');
                return;
            }
            state.basketEntries.push(nextEntry);
            if (nextEntry.selectionId) promoteSelectionsInSession([nextEntry.selectionId]);
        }
        persistPrefs();
        renderBasket();
        renderBoardTable();
    }

    function setBasket(items, mode) {
        const nextEntries = [];
        const seen = new Set();
        for (const item of items || []) {
            const isObj = item && typeof item === 'object';
            const sym = normalizeSymbol(isObj ? item.symbol : item);
            if (!sym || seen.has(sym)) continue;
            seen.add(sym);
            const fromRow = isObj
                ? {
                    symbol: sym,
                    candidateKey: item.candidateKey || null,
                    selectionId: item.selectionId || null,
                    scope: item.scope || state.scope,
                    board: item.board || state.board,
                    longExchange: item.longExchange || null,
                    shortExchange: item.shortExchange || null,
                    legacy: !item.selectionId,
                }
                : (findRowEntryForSymbol(sym) || {
                    symbol: sym,
                    candidateKey: null,
                    selectionId: null,
                    scope: state.scope,
                    board: state.board,
                    longExchange: null,
                    shortExchange: null,
                    legacy: true,
                });
            nextEntries.push(fromRow);
            if (nextEntries.length >= MAX_BASKET) break;
        }
        state.basketEntries = nextEntries;
        if (mode) state.aiMode = mode;
        persistPrefs();
        const lockedIds = nextEntries.map((e) => e.selectionId).filter(Boolean);
        if (lockedIds.length) promoteSelectionsInSession(lockedIds);
        renderBasket();
        renderModeCards();
        renderBoardTable();
    }

    function renderBasket() {
        const counter = $('mb-basket-counter');
        const box = $('mb-basket-chips');
        if (counter) counter.textContent = `${state.basketEntries.length} / ${MAX_BASKET}`;
        if (!box) return;
        if (!state.basketEntries.length) {
            box.innerHTML = `<span class="text-dim" style="font-size:12px;">${esc(t('在左侧榜单勾选 1–8 个标的，或点击「一键选 Top3 / 强弱配对」开始组合分析。'))}</span>`;
            return;
        }
        box.innerHTML = state.basketEntries.map((entry) => {
            const metaTxt = entry.longExchange && entry.shortExchange
                ? `<span class="mb-chip-meta">${VENUE_SHORT[entry.longExchange]}/${VENUE_SHORT[entry.shortExchange]}</span>`
                : entry.legacy
                    ? `<span class="mb-chip-meta is-warn">${esc(t('待重选'))}</span>`
                    : '';
            return `
                <span class="mb-basket-chip" translate="no" data-row-key="${esc(entry.candidateKey || '')}" data-selection-id="${esc(entry.selectionId || '')}">
                    <span>${esc(entry.symbol)}</span>
                    ${metaTxt}
                    <button type="button" data-mb-rm="${esc(entry.symbol)}" data-readonly-exempt="1" aria-label="${esc(t('移除'))}">×</button>
                </span>
            `;
        }).join('');
    }

    function syncBasketClass() {
        const nextClass = state.board === 'us_equity' ? 'us_equity' : 'crypto_perp';
        if (state.basketClass !== nextClass) {
            state.basketClass = nextClass;
            state.basketEntries = [];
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

    function buildAnalysisRequestPayload(forceRefresh = false) {
        const selectionIds = state.basketEntries.map((e) => e.selectionId).filter(Boolean);
        const unlockedEntries = state.basketEntries.filter((e) => !e.selectionId);
        // Never silently discard locked selectionIds and downgrade a mixed basket to v1!
        if (selectionIds.length > 0 && unlockedEntries.length > 0) {
            showToast(
                t('AI 组合分析篮'),
                t('以下标的缺少榜单来源锁定，请从实时榜单重新选择或移除后再分析：{symbols}', {
                    symbols: unlockedEntries.map((e) => e.symbol).join(', '),
                }),
                'warning',
            );
            return null;
        }
        const allLocked = selectionIds.length === state.basketEntries.length && selectionIds.length > 0;
        return {
            assetClass: state.basketClass,
            symbols: state.basketEntries.map((e) => e.symbol),
            ...(allLocked ? { selectionIds, manifestVersion: 2 } : {}),
            scope: state.scope,
            mode: state.aiMode,
            includeHoldings: Boolean($('mb-ai-include-holdings')?.checked),
            includeMacro: Boolean($('mb-ai-include-macro')?.checked),
            customFocus: ($('mb-ai-custom-focus')?.value || '').trim().slice(0, 200),
            forceRefresh,
        };
    }

    async function runQuantOnlyPreview() {
        if (!state.basket.length) {
            showToast(t('纯量化预检'), t('请先从左侧榜单勾选或添加至少 1 个标的'), 'warning');
            return;
        }
        if (state.aiBusy) return;
        const payload = buildAnalysisRequestPayload(false);
        if (!payload) return;

        const controller = new AbortController();
        state.analysis = controller;
        state.historySequence++;
        state.aiBusy = true;
        state.lastRunKind = 'quant';
        state.aiStage = 'collecting';
        state.aiQuant = null;
        state.aiReport = null;
        state.historicalReport = false;
        renderAiReport();
        updateRunButtonState();

        try {
            const resp = await fetch('/api/market-boards/quant/preview', {
                signal: controller.signal,
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({
                    'Content-Type': 'application/json',
                    'X-Quant-No-Overlay': '1',
                }),
                body: JSON.stringify(payload),
            });
            const data = await resp.json().catch(() => ({}));
            controller.signal.throwIfAborted();
            if (!resp.ok || !data.success || !data.quant) {
                throw new Error(data.message || t('纯量化预计算失败'));
            }
            const quant = data.quant;
            state.aiQuant = quant;
            state.aiReport = {
                id: '',
                createdAt: new Date(quant.observedAt || Date.now()).toISOString(),
                scope: quant.scope,
                activeExchange: quant.activeExchange,
                mode: quant.mode,
                symbols: quant.symbols,
                quant,
                ai: null,
                llmStatus: 'fallback_quant_only',
                llmFallbackCode: 'quant_only_requested',
                llmFallbackStage: 'quant_only',
                llmFallbackReason: '已执行纯量化预检（未调用付费模型）。',
                model: null,
                durationMs: Number(data.durationMs || 1),
                usage: null,
                cached: false,
                disclaimer: '纯量化预计算仅供研究参考，未调用模型且绝不触发自动下单。',
            };
            state.aiStage = 'complete';
            renderAiReport();
        } catch (err) {
            if (controller.signal.aborted) {
                state.aiStage = 'idle';
                state.aiQuant = null;
                state.aiReport = null;
                renderAiReport();
                return;
            }
            state.aiStage = 'error';
            renderAiReport(t(err.message || '纯量化预计算失败'));
            showToast(t('纯量化预检'), t(err.message || '纯量化预计算失败'), 'error');
        } finally {
            state.analysis = null;
            state.aiBusy = false;
            updateRunButtonState();
        }
    }

    async function runAiPortfolioAnalysis(forceRefresh = false) {
        if (!state.basket.length) {
            showToast(t('AI 组合分析'), t('请先从左侧榜单勾选或添加至少 1 个标的'), 'warning');
            return;
        }
        if (state.aiBusy) return;
        const payload = buildAnalysisRequestPayload(forceRefresh);
        if (!payload) return;

        const controller = new AbortController();
        state.analysis = controller;
        state.historySequence++;
        state.aiBusy = true;
        state.lastRunKind = 'ai';
        state.aiStage = 'collecting';
        state.aiQuant = null;
        state.aiReport = null;
        state.historicalReport = false;
        renderAiReport();
        updateRunButtonState();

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
        const quantBtn = $('mb-quant-preview-btn');
        const btn = $('mb-ai-run-btn');
        const forceBtn = $('mb-ai-force-btn');
        if (quantBtn) quantBtn.disabled = state.aiBusy;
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
            const codeLabel = report.llmFallbackCode && FALLBACK_CODE_LABELS[report.llmFallbackCode]
                ? FALLBACK_CODE_LABELS[report.llmFallbackCode]
                : null;
            const billedTag = report.llmBilledInvalid
                ? `<span class="mb-row-tag" data-tone="danger">${esc(t('模型已计费但未通过校验'))}</span>`
                : '';
            html += `<div class="mb-notice-banner mb-fallback-head">
                ${codeLabel ? `<span class="mb-row-tag" data-tone="${report.llmFallbackCode === 'quant_only_requested' ? 'ok' : 'warn'}">${esc(t(codeLabel))}</span>` : ''}
                ${billedTag}
                <span>${esc(t('当前为纯量化预计算模式'))}: ${esc(t(report.llmFallbackReason || '未启用模型'))}</span>
            </div>`;
        } else if (state.aiStage === 'quant') {
            html += `<div class="mb-callout"><div class="mb-callout-body">${esc(t('量化因子与 72H 相关性矩阵已就绪，正在等待运行时 AI 模型输出组合研判…'))}</div></div>`;
        } else if (state.aiStage === 'collecting') {
            html += `<div class="mb-empty-state">${esc(t('正在并行拉取三所实时行情、1H K线、最近的资金费结算记录与账户持仓…'))}</div>`;
            area.innerHTML = html;
            return;
        }

        if (report?.storageFailed) {
            html += `<div class="mb-notice-banner" data-tone="warn">${esc(t('报告保存失败，当前结果未写入历史档案，暂无法用于后续复算登记。'))}</div>`;
        }

        if (quant) {
            if (quant.quantCoverage && Array.isArray(quant.quantCoverage.missingSymbols) && quant.quantCoverage.missingSymbols.length > 0) {
                const cov = quant.quantCoverage;
                const labels = { price: t('现价'), atr14hPct: 'ATR14H', pairVolatility72hPct: t('双腿波动率'),
                    fundingRate: t('资金费率'), fundingCrowdingZ: t('费率Z'), crossArbSummary: t('跨所组合') };
                const itemsText = cov.missingSymbols.map((m) => `${m.symbol}(${m.missingFields.map(k => labels[k] || k).join('/')})`).join(', ');
                const missingSet = new Set(cov.missingSymbols.map((m) => m.symbol));
                const basketHasMissing = state.basketEntries.some((entry) => missingSet.has(entry.symbol));
                const basketHasRemaining = state.basketEntries.some((entry) => !missingSet.has(entry.symbol));
                const canOneClickRecompute = !state.historicalReport && cov.complete > 0 && basketHasMissing && basketHasRemaining;
                html += `<div class="mb-notice-banner mb-coverage-banner" data-tone="warn">
                    <span>${esc(t('数据覆盖 {complete}/{total}，缺失项：{items}', { complete: cov.complete, total: cov.total, items: itemsText }))}</span>
                    ${canOneClickRecompute ? `<button type="button" class="mb-mini-btn" id="mb-remove-missing-recompute" data-readonly-exempt="1">${esc(t('移除缺项并重算'))}</button>` : ''}
                </div>`;
            }
            if (quant.features?.some(f => f.pairVolatility72hPct !== undefined)) {
                html += `<div class="mb-notice-banner">${esc(t('跨所相关性与平价权重使用双腿等名义的72小时收益差。缺少任一腿时不估算组合风险。'))}</div>`;
            }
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
                const selMeta = f.selectionStatus && f.selectionStatus !== 'unchanged' ? SELECTION_STATUS_META[f.selectionStatus] : null;
                const diff = f.selectedVsAnalyzed;
                const hasCrossDiff = diff && diff.longExchange && diff.shortExchange &&
                    (diff.selectedEntrySpreadBps != null || diff.selectedAnnualizedSpreadPct != null);
                const hasSingleDiff = diff && !diff.longExchange && diff.selectedPrice != null;
                const diffLine = hasCrossDiff
                    ? `<div class="mb-sel-diff text-dim">
                        <span>${esc(t('选中时 / 分析时'))}:</span>
                        <span class="mono" translate="no">${esc(VENUE_SHORT[diff.longExchange])}/${esc(VENUE_SHORT[diff.shortExchange])}${diff.selectedEntrySpreadBps != null ? ` · ${esc(diff.selectedEntrySpreadBps)}→${esc(diff.analyzedEntrySpreadBps ?? '--')}bps` : ''}${diff.selectedAnnualizedSpreadPct != null ? ` · APR ${esc(fmtPct(diff.selectedAnnualizedSpreadPct, 1))}→${esc(fmtPct(diff.analyzedAnnualizedSpreadPct, 1))}` : ''}</span>
                    </div>`
                    : hasSingleDiff
                        ? `<div class="mb-sel-diff text-dim">
                            <span>${esc(t('选中时 / 分析时'))}:</span>
                            <span class="mono" translate="no">${esc(fmtPrice(diff.selectedPrice))} → ${esc(fmtPrice(diff.analyzedPrice))}</span>
                        </div>`
                        : '';

                const candleSrcLine = f.candleSourceVenue && (f.candleSourceScope === 'long_leg_reference_only' || f.candleSourceScope === 'single_venue_reference')
                    ? `<div class="mb-candle-src-tag">${esc(t('K线参考'))}: <span translate="no">${esc(VENUE_NAME[f.candleSourceVenue] || f.candleSourceVenue)}</span> · ${esc(t(f.candleSourceScope === 'long_leg_reference_only' ? '仅多腿参考' : '跨所单源参考'))}</div>`
                    : '';

                return `<div class="mb-alloc-card">
                    <div class="mb-alloc-top">
                        <div class="mb-sym-cell">
                            <strong class="mb-sym-name" translate="no">${esc(f.symbol)}</strong>
                            <span class="mb-row-tag" data-tone="${roleMeta.tone}">${esc(t(roleMeta.text))}</span>
                            ${selMeta ? `<span class="mb-row-tag" data-tone="${selMeta.tone}">${esc(t(selMeta.text))}</span>` : ''}
                            ${a?.venueHint ? `<span class="mb-row-tag" data-tone="purple" translate="no">${esc(a.venueHint)}</span>` : ''}
                        </div>
                        <span class="mono text-cyan" style="font-weight:700;">${esc(t('建议权重'))} ${Number(weight)}%</span>
                    </div>
                    <div class="mb-weight-track"><div class="mb-weight-fill" style="width:${Math.max(0, Math.min(100, Number(weight) || 0))}%;"></div></div>
                    ${diffLine}
                    ${candleSrcLine}
                    <div class="mb-alloc-kv">
                        <span>${esc(t('现价'))} ${fmtPrice(f.price)}</span>
                        <span>24H ${fmtPct(f.priceChange24h, 2)}</span>
                        <span>RSI4H ${f.rsi4h !== null ? f.rsi4h : '--'}</span>
                        <span>${esc(t('10D分位'))} ${f.rangePos10d !== null ? `${Math.round(f.rangePos10d * 100)}%` : '--'}</span>
                        <span>ATR14H ${f.atr14hPct !== null ? `${f.atr14hPct}%` : '--'}</span>
                        ${f.pairVolatility72hPct != null ? `<span>${esc(t('双腿波动率'))} ${esc(f.pairVolatility72hPct)}%</span>` : ''}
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
                        <span style="display:inline-flex; gap:6px; flex-wrap:wrap;">
                            ${report.id && !report.storageFailed ? `<button type="button" class="mb-mini-btn is-secondary" id="mb-register-report-manifest-btn">${esc(t('登记研报清单'))}</button>` : ''}
                            <button type="button" class="mb-mini-btn" id="mb-export-md-btn" data-readonly-exempt="1">${esc(t('导出 Markdown'))}</button>
                        </span>
                    </div>
                    <div>${esc(t(report.disclaimer))}</div>
                </div>
            `;
        }

        area.innerHTML = html;
        window.QuantI18n?.apply?.(area);
        syncWriteGating();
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

    function syncPresetModalFormulaUI() {
        const mode = $('mb-preset-formula-mode')?.value || 'field';
        const tplWrap = $('mb-preset-template-wrap');
        const exprWrap = $('mb-preset-expr-wrap');
        const tplSel = $('mb-preset-template-select');
        const hintEl = $('mb-preset-fields-hint');
        const formulaScope = state.scope === 'cross' ? 'cross' : 'single';
        if (tplWrap) {
            tplWrap.hidden = mode !== 'weighted_template';
            tplWrap.style.display = mode === 'weighted_template' ? '' : 'none';
        }
        if (exprWrap) {
            exprWrap.hidden = mode !== 'expression';
            exprWrap.style.display = mode === 'expression' ? '' : 'none';
        }
        if (tplSel) {
            const templates = (state.formulaMeta?.templates || []).filter((it) => it.scope === formulaScope);
            const fallbackTpls = formulaScope === 'cross'
                ? [{ id: 'cross_arb_quality', label: '跨所费率差与入场价差综合' }]
                : [{ id: 'single_momentum_quality', label: '动量与流动性质量均衡' }, { id: 'single_carry_liquidity', label: '费率收益与盘口质量' }];
            const list = templates.length ? templates : fallbackTpls;
            const prev = tplSel.value;
            tplSel.innerHTML = list.map((it) => `<option value="${esc(it.id)}">${esc(t(it.label))}</option>`).join('');
            if (prev && list.some((it) => it.id === prev)) tplSel.value = prev;
        }
        if (hintEl) {
            const fields = state.formulaMeta?.fields?.[formulaScope] || (formulaScope === 'cross'
                ? ['annualizedSpreadPct', 'entryPriceSpreadBps', 'minLegVolume24h', 'estimatedRoundTripCostBps', 'breakEvenDays']
                : ['priceChange24h', 'priceChange5m', 'quoteVolume24h', 'spreadBps', 'fundingAnnualizedPct', 'basisBps', 'openInterestUsd']);
            hintEl.textContent = `${t('白名单字段')}: ${fields.join(', ')} · min/max/abs/clamp`;
        }
    }

    function openSavePresetModal() {
        if (isWriteConfigLocked()) {
            showToast(t('自定义榜单'), t('当前为配置只读态，无法保存自定义榜'), 'warning');
            return;
        }
        const modal = $('mb-preset-modal');
        const input = $('mb-preset-name-input');
        const summary = $('mb-preset-summary');
        const previewBox = $('mb-preset-preview-box');
        if (!modal || !input) return;
        const boardLabel = [...SINGLE_BOARDS, ...CROSS_BOARDS].find((b) => b.id === state.board)?.label || state.board;
        input.value = `${state.scope === 'cross' ? t('跨三所对比') : VENUE_NAME[state.scope]} · ${t(boardLabel)}`;
        if ($('mb-preset-formula-mode')) $('mb-preset-formula-mode').value = state.formulaMode || 'field';
        if ($('mb-preset-missing-policy')) $('mb-preset-missing-policy').value = state.missingPolicy || 'exclude';
        if ($('mb-preset-expression-input')) $('mb-preset-expression-input').value = state.expression || '';
        syncPresetModalFormulaUI();
        if (state.weightedTemplateId && $('mb-preset-template-select')) {
            $('mb-preset-template-select').value = state.weightedTemplateId;
        }
        state.lastPresetPreview = null;
        if (previewBox) {
            previewBox.hidden = true;
            previewBox.innerHTML = '';
        }
        if (summary) {
            const describe = () => `${t('范围')}: ${state.scope.toUpperCase()} | ${t('榜单')}: ${t(boardLabel)} | ${t('最低成交额')}: ${state.minVol > 0 ? fmtUsdCompact(state.minVol) : t('不限')} | ${t('最大价差')}: ${state.maxSpreadBps ? `${state.maxSpreadBps}bps` : t('不限')} | Top ${state.limit}`;
            if (window.QuantI18n?.bind) window.QuantI18n.bind(summary, describe);
            else summary.textContent = describe();
        }
        modal.classList.add('show');
        input.focus();
    }

    function renderPresetPreviewBox() {
        const previewBox = $('mb-preset-preview-box');
        if (!previewBox) return;
        const p = state.lastPresetPreview;
        if (!p) return;
        if (p.error) {
            previewBox.hidden = false;
            previewBox.innerHTML = `<div class="text-red" style="font-size:11.5px;">${esc(t(p.error))}</div>`;
            return;
        }
        const exclParts = Object.entries(p.excludedBreakdown || {}).map(([k, v]) => `${k}:${v}`).join(' · ');
        const covParts = Object.entries(p.fieldCoverage || {}).map(([k, v]) => `${k} ${v.coveragePct}%`).join(' · ');
        const topHtml = (p.topSamples || []).map((s) =>
            `<span class="mb-row-tag" translate="no">#${esc(s.rank)} ${esc(s.symbol)} (${s.score != null ? esc(s.score) : '--'})</span>`,
        ).join(' ');
        previewBox.hidden = false;
        previewBox.innerHTML = `
            <div class="mb-reg-item-head">
                <span style="font-weight:700; font-size:11.5px;">${esc(t('命中 {m}/{tot} 标的', { m: p.matchedCount, tot: p.totalCandidates }))}</span>
                ${p.astStats ? `<span class="mono text-dim" style="font-size:10.5px;">AST ${esc(p.astStats.nodeCount)}n/${esc(p.astStats.maxDepth)}d</span>` : ''}
            </div>
            <div class="mono text-dim" style="font-size:10.5px;">${esc(t('前五样本'))}: ${topHtml || '--'}</div>
            ${covParts ? `<div class="mono text-dim" style="font-size:10.5px;">${esc(t('字段覆盖'))}: ${esc(covParts)}</div>` : ''}
            ${exclParts ? `<div class="mono text-dim" style="font-size:10.5px;">${esc(t('排除原因'))}: ${esc(exclParts)}</div>` : ''}
        `;
    }

    async function previewPresetFormula() {
        const previewBox = $('mb-preset-preview-box');
        if (!previewBox) return;
        const formulaMode = $('mb-preset-formula-mode')?.value || 'field';
        const weightedTemplateId = $('mb-preset-template-select')?.value || '';
        const expression = ($('mb-preset-expression-input')?.value || '').trim();
        const missingPolicy = $('mb-preset-missing-policy')?.value || 'exclude';
        previewBox.hidden = false;
        previewBox.innerHTML = `<div class="text-dim" style="font-size:11.5px;">${esc(t('正在预览公式…'))}</div>`;
        try {
            const resp = await fetch('/api/market-boards/presets/preview', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({ 'Content-Type': 'application/json', 'X-Quant-No-Overlay': '1' }),
                body: JSON.stringify({
                    scope: state.scope,
                    board: state.board,
                    viewMode: state.viewMode,
                    query: state.query || undefined,
                    minVolume24h: state.minVol,
                    maxSpreadBps: state.maxSpreadBps ? Number(state.maxSpreadBps) : null,
                    excludeStablecoins: state.excludeStables,
                    limit: state.limit,
                    sortBy: state.sortBy || undefined,
                    sortDir: state.sortDir,
                    formulaMode,
                    weightedTemplateId: formulaMode === 'weighted_template' ? weightedTemplateId : undefined,
                    expression: formulaMode === 'expression' ? expression : undefined,
                    missingPolicy,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success || !data.preview) {
                throw new Error(data.message || '公式预览失败，请稍后重试');
            }
            state.lastPresetPreview = data.preview;
            renderPresetPreviewBox();
        } catch (err) {
            state.lastPresetPreview = { error: err.message || '公式预览失败，请稍后重试' };
            renderPresetPreviewBox();
        }
    }

    async function submitSavePreset() {
        if (isWriteConfigLocked()) {
            showToast(t('自定义榜单'), t('当前为配置只读态，无法保存自定义榜'), 'warning');
            return;
        }
        const input = $('mb-preset-name-input');
        const name = (input?.value || '').trim();
        if (!name) {
            showToast(t('自定义榜单'), t('请输入榜单名称'), 'warning');
            return;
        }
        const formulaMode = $('mb-preset-formula-mode')?.value || 'field';
        const weightedTemplateId = $('mb-preset-template-select')?.value || '';
        const expression = ($('mb-preset-expression-input')?.value || '').trim();
        const missingPolicy = $('mb-preset-missing-policy')?.value || 'exclude';
        const existing = state.presets.find((p) => p.name === name);
        try {
            const resp = await fetch('/api/market-boards/presets', {
                method: 'POST',
                credentials: 'same-origin',
                headers: getAuthHeaders({
                    'Content-Type': 'application/json',
                    'X-Quant-No-Overlay': '1',
                }),
                body: JSON.stringify({
                    id: existing?.id,
                    expectedRevision: existing?.revision,
                    name,
                    scope: state.scope,
                    board: state.board,
                    minVolume24h: state.minVol,
                    maxSpreadBps: state.maxSpreadBps ? Number(state.maxSpreadBps) : null,
                    excludeStablecoins: state.excludeStables,
                    limit: state.limit,
                    sortBy: state.sortBy || undefined,
                    sortDir: state.sortDir,
                    formulaMode,
                    weightedTemplateId: formulaMode === 'weighted_template' ? weightedTemplateId : undefined,
                    expression: formulaMode === 'expression' ? expression : undefined,
                    missingPolicy,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.status === 409) {
                if (Array.isArray(data.presets)) {
                    state.presets = data.presets;
                    renderPresetsRow();
                }
                throw new Error(data.message || '自定义榜已被其他会话更新，请先刷新后再保存');
            }
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            state.presets = Array.isArray(data.presets) ? data.presets : state.presets;
            state.formulaMode = formulaMode;
            state.weightedTemplateId = formulaMode === 'weighted_template' ? weightedTemplateId : '';
            state.expression = formulaMode === 'expression' ? expression : '';
            state.missingPolicy = missingPolicy;
            renderPresetsRow();
            const modal = $('mb-preset-modal');
            if (modal) window.QuantUI?.Modal?.closeModalElement?.(modal) || modal.classList.remove('show');
            showToast(t('自定义榜单'), t('已保存自定义实时榜：{name}', { name }), 'success');
            if (formulaMode !== 'field') startStream(true);
        } catch (err) {
            showToast(t('自定义榜单'), t(err.message || '保存失败'), 'error');
        }
    }

    async function loadSymbolSentiment(venue, symbol) {
        const key = `${venue}:${symbol}`;
        state.sentimentCache.set(key, { loading: true });
        renderBoardTable();
        try {
            const resp = await fetch(`/api/market-boards/sentiment?exchange=${encodeURIComponent(venue)}&symbol=${encodeURIComponent(symbol)}&period=15m`, {
                credentials: 'same-origin',
                headers: getAuthHeaders(),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.success && data.sentiment) {
                state.sentimentCache.set(key, data.sentiment);
            } else {
                state.sentimentCache.set(key, { metrics: [], degradedReason: 'unavailable' });
            }
        } catch {
            state.sentimentCache.set(key, { metrics: [], degradedReason: 'unavailable' });
        }
        renderBoardTable();
    }

    async function removePreset(id) {
        if (isWriteConfigLocked()) {
            showToast(t('自定义榜单'), t('当前为配置只读态，无法删除自定义榜'), 'warning');
            return;
        }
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
        if (state.scope === 'cross') {
            showToast(t('手动开仓'), t('跨所研究候选禁止直接跳转生成单腿交易草稿。'), 'warning');
            return;
        }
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
        const explicitSide = reportId && (side === 'long' || side === 'short') ? side : null;
        window.ManualOpenDrawer.open({
            symbol: isEquity ? `${symbol}USDT` : symbol,
            isEquity: Boolean(isEquity),
            side: explicitSide,
            requireDirectionConfirm: !explicitSide,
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
            state.expandedRowKey = '';
            state.diagCache.clear();
            state.diagController?.abort();
            if (state.board === 'us_equity' && !state.capabilities?.[nextScope]?.supportsTradFiEquityPerp) state.board = 'gainers';
            if (nextScope === 'cross') {
                if (state.board !== 'cross_arb' && state.board !== 'cross_spread') state.board = 'cross_arb';
                if (state.aiMode === 'rank') state.aiMode = 'cross_arb';
            } else if (state.board === 'cross_arb' || state.board === 'cross_spread') {
                state.board = 'gainers';
            }
            state.formulaMode = 'field';
            state.weightedTemplateId = '';
            state.expression = '';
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
            state.formulaMode = 'field';
            state.weightedTemplateId = '';
            state.expression = '';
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
            state.formulaMode = preset.formulaMode || 'field';
            state.weightedTemplateId = preset.weightedTemplateId || '';
            state.expression = preset.expression || '';
            state.missingPolicy = preset.missingPolicy || 'exclude';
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
        $('mb-preset-formula-mode')?.addEventListener('change', syncPresetModalFormulaUI);
        $('mb-preset-preview-btn')?.addEventListener('click', () => void previewPresetFormula());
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

        // View mode toggle (Raw / Curated)
        $('mb-view-mode-group')?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-mb-view]');
            if (!btn) return;
            const next = btn.dataset.mbView === 'curated' ? 'curated' : 'raw';
            if (next === state.viewMode) return;
            state.viewMode = next;
            state.sortBy = '';
            state.expandedRowKey = '';
            state.diagController?.abort();
            persistPrefs();
            renderViewModeToggle();
            startStream(true);
        });

        $('mb-watch-eval-btn')?.addEventListener('click', () => void evaluateWatchlistNow());
        $('mb-obs-record-btn')?.addEventListener('click', () => void recordCurrentObservation());
        $('mb-manifest-register-btn')?.addEventListener('click', () => {
            if (!state.basketEntries.length) {
                showToast(t('登记研究清单'), t('请先从左侧榜单勾选或添加至少 1 个标的'), 'warning');
                return;
            }
            const selectionIds = state.basketEntries.map((e) => e.selectionId).filter(Boolean);
            const unlockedEntries = state.basketEntries.filter((e) => !e.selectionId);
            if (selectionIds.length > 0 && unlockedEntries.length > 0) {
                showToast(
                    t('登记研究清单'),
                    t('以下标的缺少榜单来源锁定，请从实时榜单重新选择或移除后再分析：{symbols}', {
                        symbols: unlockedEntries.map((e) => e.symbol).join(', '),
                    }),
                    'warning',
                );
                return;
            }
            const allLocked = selectionIds.length === state.basketEntries.length && selectionIds.length > 0;
            void registerManifestPayload({
                scope: state.scope,
                board: state.board,
                viewMode: state.viewMode,
                mode: state.aiMode,
                assetClass: state.basketClass,
                ...(allLocked ? { selectionIds } : {
                    candidates: state.basketEntries.map((e) => ({
                        symbol: e.symbol,
                        candidateKey: e.candidateKey || `${state.scope}:${e.symbol}:${state.board}`,
                        longExchange: e.longExchange || null,
                        shortExchange: e.shortExchange || null,
                    })),
                }),
            });
        });

        // Persist inline watch form drafts & flush deferred SSE table redraw when form blurs
        const syncWatchFormDraft = (target) => {
            const form = target?.closest?.('[data-watch-form]');
            if (!form) return;
            const rk = form.dataset.watchForm;
            if (!rk) return;
            const read = (k) => form.querySelector(`[data-wf="${k}"]`)?.value ?? '';
            state.watchDrafts.set(rk, {
                metric: read('metric'),
                operator: read('operator'),
                threshold: read('threshold'),
                hysteresis: read('hysteresis'),
                minDwellSec: read('minDwellSec'),
                cooldownSec: read('cooldownSec'),
                notes: read('notes'),
            });
        };
        $('mb-table-body')?.addEventListener('input', (e) => syncWatchFormDraft(e.target));
        $('mb-table-body')?.addEventListener('change', (e) => syncWatchFormDraft(e.target));
        $('mb-table-body')?.addEventListener('focusout', () => {
            setTimeout(() => {
                if (state.pendingTableRefresh && !document.activeElement?.closest?.('.mb-detail-row')) {
                    state.pendingTableRefresh = false;
                    renderBoardTable();
                }
            }, 60);
        });

        // Quick basket buttons (capture exact row selectionId + candidateKey)
        const toBasketItem = (r) => ({
            symbol: r.symbol,
            candidateKey: r.candidateKey || null,
            selectionId: r.selectionId || null,
            scope: state.scope === 'cross' ? 'cross' : (r.exchange || state.scope),
            board: r.board || state.board,
            longExchange: r.longExchange || null,
            shortExchange: r.shortExchange || null,
        });
        $('mb-quick-top3')?.addEventListener('click', () => {
            const list = state.scope === 'cross'
                ? (state.snapshot?.crossRows || []).slice(0, 3).map(toBasketItem)
                : (state.snapshot?.rows || []).slice(0, 3).map(toBasketItem);
            if (!list.length) return;
            setBasket(list, state.scope === 'cross' ? 'cross_arb' : 'rank');
        });
        $('mb-quick-top5')?.addEventListener('click', () => {
            const list = state.scope === 'cross'
                ? (state.snapshot?.crossRows || []).slice(0, 5).map(toBasketItem)
                : (state.snapshot?.rows || []).slice(0, 5).map(toBasketItem);
            if (!list.length) return;
            setBasket(list, state.scope === 'cross' ? 'cross_arb' : 'parity');
        });
        $('mb-quick-pair')?.addEventListener('click', () => {
            const rows = state.scope === 'cross' ? (state.snapshot?.crossRows || []) : (state.snapshot?.rows || []);
            if (rows.length < 2) return;
            const picks = [rows[0], rows[1], rows[rows.length - 1], rows[rows.length - 2]].filter(Boolean).map(toBasketItem);
            setBasket(picks, state.scope === 'cross' ? 'cross_arb' : 'pair');
        });

        // Table delegation (sort, checkbox, toggle, chart, manual open)
        $('mb-table-head')?.addEventListener('click', (e) => {
            const th = e.target.closest('th[data-sort]');
            if (!th) return;
            const field = th.dataset.sort;
            state.formulaMode = 'field';
            state.weightedTemplateId = '';
            state.expression = '';
            if (state.sortBy === field) {
                state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
            } else {
                state.sortBy = field;
                state.sortDir = field === 'spreadBps' || field === 'breakEvenDays' || field === 'listedDays' ? 'asc' : 'desc';
            }
            persistPrefs();
            startStream(true);
        });

        root.addEventListener('click', (e) => {
            const chk = e.target.closest('.mb-row-chk');
            if (chk) {
                void toggleSymbolInBasket(chk.dataset.sym, {
                    candidateKey: chk.dataset.rowKey || null,
                    selectionId: chk.dataset.selectionId || null,
                });
                return;
            }
            const toggleBtn = e.target.closest('[data-mb-toggle]');
            if (toggleBtn) {
                void toggleSymbolInBasket(toggleBtn.dataset.mbToggle, {
                    candidateKey: toggleBtn.dataset.rowKey || null,
                    selectionId: toggleBtn.dataset.selectionId || null,
                });
                return;
            }
            const rmBtn = e.target.closest('[data-mb-rm]');
            if (rmBtn) {
                void toggleSymbolInBasket(rmBtn.dataset.mbRm, { forceRemove: true });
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
            if (e.target.closest('#mb-remove-missing-recompute')) {
                if (state.historicalReport) return;
                const missing = new Set((state.aiQuant?.quantCoverage?.missingSymbols || []).map((m) => m.symbol));
                if (missing.size) {
                    const remaining = state.basketEntries.filter((entry) => !missing.has(entry.symbol));
                    if (remaining.length && remaining.length < state.basketEntries.length) {
                        void (async () => {
                            setBasket(remaining);
                            const lockedIds = remaining.map((entry) => entry.selectionId).filter(Boolean);
                            if (lockedIds.length) await promoteSelectionsInSession(lockedIds);
                            if (state.lastRunKind === 'quant') void runQuantOnlyPreview();
                            else void runAiPortfolioAnalysis(false);
                        })();
                    }
                }
                return;
            }
            const expandBtn = e.target.closest('[data-mb-expand]');
            if (expandBtn) {
                const rk = expandBtn.dataset.mbExpand || '';
                if (state.expandedRowKey === rk) {
                    state.expandedRowKey = '';
                    state.diagController?.abort();
                    renderBoardTable();
                } else {
                    state.expandedRowKey = rk;
                    const rowObj = findRowByKey(rk);
                    renderBoardTable();
                    if (rowObj) void loadRowDiagnostics(rk, rowObj);
                }
                return;
            }
            const watchBtn = e.target.closest('[data-mb-watch]');
            if (watchBtn) {
                void quickToggleWatch(watchBtn.dataset.mbWatch || '');
                return;
            }
            const saveWatchBtn = e.target.closest('[data-mb-save-watch]');
            if (saveWatchBtn) {
                void saveWatchRuleForRow(saveWatchBtn.dataset.mbSaveWatch || '');
                return;
            }
            const delWatchBtn = e.target.closest('[data-mb-watch-del]');
            if (delWatchBtn) {
                void removeWatchlistItem(delWatchBtn.dataset.mbWatchDel || '', delWatchBtn.dataset.watchSym || '');
                return;
            }
            const reviewBtn = e.target.closest('[data-mb-alert-review]');
            if (reviewBtn) {
                void markAlertReviewed(reviewBtn.dataset.mbAlertReview || '');
                return;
            }
            const lockAltBtn = e.target.closest('[data-mb-lock-alt]');
            if (lockAltBtn) {
                void toggleSymbolInBasket(lockAltBtn.dataset.mbLockAlt || '', {
                    candidateKey: lockAltBtn.dataset.altKey || null,
                    selectionId: lockAltBtn.dataset.altSel || null,
                    longExchange: lockAltBtn.dataset.altLong || null,
                    shortExchange: lockAltBtn.dataset.altShort || null,
                    addOnly: true,
                });
                return;
            }
            const regRowBtn = e.target.closest('[data-mb-register-row-manifest]');
            if (regRowBtn) {
                const rk = regRowBtn.dataset.mbRegisterRowManifest || '';
                const sel = regRowBtn.dataset.rowSel || '';
                const rowObj = findRowByKey(rk);
                if (!rowObj) return;
                const diag = state.diagCache.get(rk);
                void registerManifestPayload({
                    scope: state.scope,
                    board: state.board,
                    viewMode: state.viewMode,
                    mode: 'board_selection',
                    assetClass: rowObj.assetClass || (state.board === 'us_equity' ? 'us_equity' : 'crypto_perp'),
                    ...(sel ? { selectionIds: [sel] } : {
                        candidates: [{
                            symbol: rowObj.symbol,
                            candidateKey: rk,
                            longExchange: rowObj.longExchange || null,
                            shortExchange: rowObj.shortExchange || null,
                        }],
                    }),
                    evidenceSummary: diag?.status === 'ok'
                        ? { discoveryBatchId: diag.batchId, discoveryReason: diag.observeReason, discoveryAccess: diag.openAccess }
                        : {},
                });
                return;
            }
            if (e.target.closest('#mb-register-report-manifest-btn')) {
                if (state.aiReport?.id && !state.aiReport.storageFailed) {
                    void registerManifestPayload({
                        scope: state.aiReport.scope,
                        board: state.board,
                        viewMode: state.viewMode,
                        mode: state.aiReport.mode,
                        assetClass: state.basketClass,
                        reportId: state.aiReport.id,
                    });
                }
                return;
            }
            const fwdBtn = e.target.closest('[data-mb-run-forward]');
            if (fwdBtn) {
                void runForwardEvalForManifest(fwdBtn.dataset.mbRunForward || '');
                return;
            }
            const replayBtn = e.target.closest('[data-mb-run-replay]');
            if (replayBtn) {
                void runHistoricalReplayForManifest(replayBtn.dataset.mbRunReplay || '', replayBtn.dataset.replayTier || 'R1');
                return;
            }
            const fillPaperBtn = e.target.closest('[data-mb-fill-paper]');
            if (fillPaperBtn) {
                const sym = fillPaperBtn.dataset.mbFillPaper || 'BTC';
                const lx = fillPaperBtn.dataset.paperLong || 'binance';
                const sx = fillPaperBtn.dataset.paperShort || 'okx';
                if ($('mb-paper-symbol')) $('mb-paper-symbol').value = sym;
                if ($('mb-paper-long-ex')) $('mb-paper-long-ex').value = lx;
                if ($('mb-paper-short-ex')) $('mb-paper-short-ex').value = sx;
                const det = $('mb-paper-arb-section');
                if (det) det.open = true;
                void runPaperArbPreview();
                return;
            }
            const handoffBtn = e.target.closest('[data-mb-handoff-lab]');
            if (handoffBtn) {
                handoffManifestToLab(handoffBtn.dataset.mbHandoffLab || '');
                return;
            }
            const sentBtn = e.target.closest('[data-mb-load-sentiment]');
            if (sentBtn) {
                const raw = String(sentBtn.dataset.mbLoadSentiment || '');
                const [venue, sym] = raw.split(':');
                if (venue && sym) void loadSymbolSentiment(venue, sym);
                return;
            }
            const cancelRunBtn = e.target.closest('[data-mb-cancel-run]');
            if (cancelRunBtn) {
                void cancelResearchRun(cancelRunBtn.dataset.mbCancelRun || '');
                return;
            }
            if (e.target.closest('#mb-export-md-btn')) {
                exportCurrentReportMarkdown();
            }
        });

        // Manual basket add (add-only semantics: never removes an already-selected symbol)
        const addFromInput = async () => {
            const inp = $('mb-basket-add-input');
            if (!inp) return;
            const raw = inp.value.trim();
            if (!raw) return;
            const seen = new Set();
            for (const piece of raw.split(/[\s,，/]+/)) {
                if (!piece) continue;
                const key = normalizeSymbol(piece);
                if (key && seen.has(key)) continue;
                if (key) seen.add(key);
                await toggleSymbolInBasket(piece, { addOnly: true });
            }
            inp.value = '';
        };
        $('mb-basket-add-btn')?.addEventListener('click', () => { void addFromInput(); });
        $('mb-basket-add-input')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                void addFromInput();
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

        $('mb-quant-preview-btn')?.addEventListener('click', () => void runQuantOnlyPreview());
        $('mb-ai-run-btn')?.addEventListener('click', () => void runAiPortfolioAnalysis(false));
        $('mb-ai-force-btn')?.addEventListener('click', () => void runAiPortfolioAnalysis(true));
        $('mb-paper-preview-btn')?.addEventListener('click', () => void runPaperArbPreview());
        $('mb-paper-simulate-btn')?.addEventListener('click', () => void runPaperArbSimulate());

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

        // Config readonly & auth state sync across tabs
        window.addEventListener('quant:config-readonly-change', () => {
            syncWriteGating();
        });
        window.addEventListener('quant:auth-changed', () => {
            syncWriteGating();
        });

        // Locale switch: re-render labels only, never trigger API requests
        document.addEventListener('quant:locale', () => {
            if (state.liveLabel) setLiveIndicator(state.liveState, state.liveLabel);
            renderScopeButtons();
            renderCategoryPills();
            renderViewModeToggle();
            renderPresetsRow();
            renderHealthStrip();
            renderBoardTable();
            renderBasket();
            renderHistorySelect();
            renderAiReport();
            renderRegistryPanel();
            renderPaperArbResult();
            if ($('mb-preset-modal')?.classList.contains('show')) {
                syncPresetModalFormulaUI();
                renderPresetPreviewBox();
            }
            syncFilterInputsFromState();
            updateRunButtonState();
            syncWriteGating();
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
        renderViewModeToggle();
        renderModeCards();
        renderBasket();
        renderAiReport();
        renderRegistryPanel();
        bindEvents();
        syncWriteGating();
        window.QuantUI?.Modal?.enhanceModals?.();
    }

    async function activate() {
        ensureInit();
        syncWriteGating();
        state.active = true;
        const activation = ++state.activation;
        await Promise.allSettled([loadMeta(activation), loadHistoryList(), loadWatchlistAndManifests(activation)]);
        if (activation === state.activation && state.active) startStream(true);
    }

    function deactivate() {
        state.active = false;
        state.activation++;
        state.historySequence++;
        state.analysis?.abort();
        state.diagController?.abort();
        stopResearchRunPoll();
        stopStream();
    }

    function focusSymbol(symbol) {
        ensureInit();
        const clean = normalizeSymbol(symbol);
        if (!clean) return;
        state.query = clean;
        if ($('mb-search-input')) $('mb-search-input').value = clean;
        if (!state.basket.includes(clean)) void toggleSymbolInBasket(clean);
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
            basketEntries: state.basketEntries.map((e) => ({ ...e })),
            aiMode: state.aiMode,
        }),
    };
})();
