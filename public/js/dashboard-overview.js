(() => {
    const dashboard = document.getElementById('tab-dashboard');
    if (!dashboard) return;

    const $ = (id) => document.getElementById(id);
    const t = (key, params) => (window.QuantI18n?.t ? window.QuantI18n.t(key, params) : key);
    const esc = (v) => String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const state = {
        posTab: 'all',
        decTab: window.innerWidth > 900 ? 'all' : 'crypto',
        midterm4h: null,
        quant15mConfig: null,
        quant15mStatus: null,
        quant15mChecked: false,
        quant15mConfirmedAt: null,
        cryptoPosCount: 0,
        equityPosCount: 0,
        equityRestingCount: 0,
        midtermRestingOrders: [],
        exchangeOpenOrders: [],
        openOrdersLoaded: false,
        pollingTimer: null,
        inFlight: false,
        openOrdersInFlight: false,
    };

    function getAuthHeaders() {
        const token = sessionStorage.getItem('auth_token');
        return token ? { Authorization: `Bearer ${token}` } : {};
    }

    function openMainTab(tabId) {
        const btn = document.querySelector(`.main-tab-btn[data-tab="${tabId}"]`);
        if (btn) {
            btn.click();
            window.scrollTo(0, 0);
        }
    }

    function fmtPrice(val) {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0) return '--';
        if (n >= 1000) return n.toFixed(2);
        if (n >= 10) return n.toFixed(3);
        if (n >= 1) return n.toFixed(4);
        return n.toFixed(5);
    }

    function fmtRemainMinutes(expiresAt) {
        if (!expiresAt) return '';
        const ms = (typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt)) - Date.now();
        if (!Number.isFinite(ms) || ms <= 0) return '';
        const mins = Math.max(1, Math.round(ms / 60000));
        if (mins >= 120) return `${(mins / 60).toFixed(1)}h`;
        return `${mins}m`;
    }

    // 1. L1 Safety Banner Tone Sync
    function syncSafetyBannerTone() {
        const modeEl = $('ops-safety-mode');
        const banner = $('overview-risk-banner');
        const pill = $('overview-safety-pill');
        if (!modeEl) return;
        let tone = 'warn';
        if (modeEl.classList.contains('is-danger')) tone = 'danger';
        else if (modeEl.classList.contains('is-ok')) tone = 'ok';
        else if (modeEl.classList.contains('is-warn')) tone = 'warn';
        if (banner) banner.dataset.tone = tone;
        if (pill) pill.dataset.tone = tone;
    }

    // 2. L2 Positions & Resting Orders 4-Tab Controller
    function parseEquityCounts() {
        const raw = ($('dash-equity-counts')?.textContent || '').trim();
        const m = raw.match(/(\d+)\s*\/\s*(\d+)/);
        state.equityPosCount = m ? Number(m[1]) : 0;
        state.equityRestingCount = m ? Number(m[2]) : 0;
    }

    function parseCryptoPosCount() {
        const raw = Number(($('dash-position-count')?.textContent || '').trim());
        state.cryptoPosCount = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    }

    function collectMergedOrders() {
        const merged = [];
        const seen = new Set();
        const markSeen = (...ids) => {
            for (const raw of ids) {
                const v = String(raw || '').trim();
                if (v) seen.add(v);
            }
        };
        const hasSeen = (...ids) => ids.some((raw) => {
            const v = String(raw || '').trim();
            return v && seen.has(v);
        });
        const isProtectedOrder = (o) => window.PositionOpsDrawer?.isProtectiveOrder
            ? window.PositionOpsDrawer.isProtectiveOrder(o)
            : Boolean(o?.closePosition) || /STOP|TAKE_PROFIT_MARKET/i.test(String(o?.orderType || ''));

        for (const o of state.exchangeOpenOrders) {
            if (!o) continue;
            const sym = String(o.symbol || '').replace(/_USDT$/i, '').replace(/USDT$/i, '').toUpperCase();
            if (!sym) continue;
            markSeen(o.id, o.restingOrderId, o.clientOrderId);
            const priceNum = Number(o.price) > 0 ? Number(o.price) : Number(o.stopPrice);
            const source = String(o.source || 'exchange');
            const strategy = String(o.strategy || '');
            const owner = String(o.owner || '').toLowerCase();
            let srcLabel = o.tif ? String(o.tif).toUpperCase() : String(o.orderType || 'LIMIT').toUpperCase();
            let jumpTab = 'tab-portfolio';
            let cancelSource = 'exchange';
            let cancelId = String(o.id || '');
            if (source === 'us_equity_resting') {
                srcLabel = '美股-GTX';
                jumpTab = 'tab-tokenized-equities';
                cancelId = String(o.restingOrderId || o.id || '');
                cancelSource = o.restingOrderId ? 'us_equity_resting' : 'exchange';
            } else if (source === 'llm_resting') {
                if (strategy === 'midterm_4h_ema20_gtx') {
                    srcLabel = '4H-GTX';
                    jumpTab = 'tab-quant';
                } else if (strategy === 'portfolio_gtx' || owner === 'portfolio') {
                    srcLabel = '组合-GTX';
                    jumpTab = 'tab-portfolio';
                } else if (strategy === 'manual_gtx' || owner === 'manual') {
                    srcLabel = '手动-GTX';
                    jumpTab = 'tab-portfolio';
                } else {
                    srcLabel = '中长线-GTX';
                    jumpTab = 'tab-portfolio';
                }
                cancelId = String(o.restingOrderId || o.id || '');
                cancelSource = 'llm_resting';
            } else if (source === 'quant_maker') {
                srcLabel = '15m-GTX';
                jumpTab = 'tab-quant';
            } else if (source === 'quant') {
                srcLabel = '量化';
                jumpTab = 'tab-quant';
            }
            merged.push({
                symbol: sym,
                contract: String(o.contract || ''),
                side: String(o.side || '').toLowerCase() === 'short' ? 'short' : 'long',
                srcLabel,
                jumpTab,
                leverage: Number(o.leverage || 0),
                limitPrice: priceNum,
                notional: Number(o.notional || 0),
                stopLoss: Number(o.stopLoss || 0) > 0 ? Number(o.stopLoss) : null,
                expiresAt: o.expiresAt || null,
                cancelId,
                cancelSource,
                isProtected: isProtectedOrder(o),
            });
        }

        for (const o of state.midtermRestingOrders) {
            if (!o) continue;
            if (hasSeen(o.id, o.orderId)) continue;
            markSeen(o.id, o.orderId);
            const sym = String(o.symbol || '').replace(/_USDT$/i, '').replace(/USDT$/i, '').toUpperCase();
            if (!sym) continue;
            merged.push({
                symbol: sym,
                contract: `${sym}_USDT`,
                side: String(o.side || '').toLowerCase() === 'short' ? 'short' : 'long',
                srcLabel: '4H-GTX',
                jumpTab: 'tab-quant',
                leverage: Number(o.leverage || 1),
                limitPrice: Number(o.limitPrice || 0),
                notional: 0,
                stopLoss: Number(o.stopLoss || 0) > 0 ? Number(o.stopLoss) : null,
                expiresAt: o.expiresAt || null,
                cancelId: String(o.id || o.orderId || ''),
                cancelSource: 'llm_resting',
                isProtected: false,
            });
        }

        const eqOrders = (window.UsEquityPerp?.getState?.()?.status?.restingOrders || [])
            .filter((o) => ['open', 'preparing', 'uncertain'].includes(String(o.status || '')));
        for (const o of eqOrders) {
            if (hasSeen(o.id, o.orderId, o.exchangeOrderId)) continue;
            markSeen(o.id, o.orderId, o.exchangeOrderId);
            const sym = String(o.symbol || '').replace(/_USDT$/i, '').replace(/USDT$/i, '').toUpperCase();
            if (!sym) continue;
            const isExt = o.source === 'exchange_external_order';
            merged.push({
                symbol: sym,
                contract: String(o.contract || `${sym}_USDT`),
                side: String(o.side || '').toLowerCase() === 'short' ? 'short' : 'long',
                srcLabel: '美股-GTX',
                jumpTab: 'tab-tokenized-equities',
                leverage: Number(o.leverage || 1),
                limitPrice: Number(o.limitPrice || 0),
                notional: 0,
                stopLoss: Number(o.stopLoss || 0) > 0 ? Number(o.stopLoss) : null,
                expiresAt: o.expiresAt || null,
                cancelId: String(isExt ? (o.exchangeOrderId || o.id || o.orderId || '') : (o.id || o.orderId || '')),
                cancelSource: isExt ? 'exchange' : 'us_equity_resting',
                isProtected: false,
            });
        }

        return merged;
    }

    function updatePositionTabCounts(precomputedOrders) {
        parseCryptoPosCount();
        parseEquityCounts();
        const mergedOrders = Array.isArray(precomputedOrders) ? precomputedOrders : collectMergedOrders();
        const totalOrders = state.openOrdersLoaded
            ? mergedOrders.length
            : Math.max(mergedOrders.length, state.equityRestingCount);
        const totalAll = state.cryptoPosCount + state.equityPosCount;
        const setBadge = (id, val) => {
            const el = $(id);
            if (el) el.textContent = String(val);
        };
        setBadge('dash-tab-count-all', totalAll);
        setBadge('dash-tab-count-crypto', state.cryptoPosCount);
        setBadge('dash-tab-count-equity', state.equityPosCount);
        setBadge('dash-tab-count-orders', totalOrders);

        const pnlCap = $('overview-pnl-caption');
        if (pnlCap && totalAll > 0) {
            window.QuantI18n?.bind?.(pnlCap, '{count} 笔当前未平仓', { count: totalAll });
        } else if (pnlCap) {
            window.QuantI18n?.bind?.(pnlCap, '当前未平仓');
        }
    }

    function applyPositionTabView(precomputedOrders) {
        const active = state.posTab;
        document.querySelectorAll('#dash-pos-tabs [data-pos-tab]').forEach((btn) => {
            const isAct = btn.getAttribute('data-pos-tab') === active;
            btn.classList.toggle('active', isAct);
            btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
        });

        const cryptoSec = $('dash-sec-crypto');
        const equitySec = $('dash-sec-equity');
        const ordersSec = $('dash-resting-orders-block');
        const equityBox = $('dash-equity-summary');
        const equityEmpty = $('dash-equity-tab-empty');

        if (cryptoSec) cryptoSec.hidden = active !== 'all' && active !== 'crypto';
        if (equitySec) {
            const showEq = active === 'all' || active === 'equity';
            equitySec.hidden = !showEq;
            if (equityEmpty && equityBox) {
                equityEmpty.hidden = !(active === 'equity' && equityBox.hidden);
            }
        }
        if (ordersSec) {
            const mergedOrders = Array.isArray(precomputedOrders) ? precomputedOrders : collectMergedOrders();
            const hasOrders = mergedOrders.length > 0 || (!state.openOrdersLoaded && state.equityRestingCount > 0);
            ordersSec.hidden = active === 'orders' ? false : active === 'all' ? !hasOrders : true;
        }
    }

    function renderRestingOrders() {
        const list = $('dash-resting-orders-list');
        if (!list) return;
        const mergedOrders = collectMergedOrders();
        const isLoggedIn = Boolean(sessionStorage.getItem('auth_token'));
        const rows = [];

        for (const o of mergedOrders) {
            const sideTag = o.side === 'long' ? 'LONG' : 'SHORT';
            const sideCls = o.side === 'long' ? 'long' : 'short';
            const rem = fmtRemainMinutes(o.expiresAt);
            const metaText = o.leverage > 0
                ? `${o.leverage}x · @$${fmtPrice(o.limitPrice)}`
                : o.notional > 0
                    ? `$${o.notional.toFixed(0)} · @$${fmtPrice(o.limitPrice)}`
                    : `@$${fmtPrice(o.limitPrice)}`;
            const canCancel = isLoggedIn && !o.isProtected && Boolean(o.cancelId);
            rows.push(`
                <div class="dash-resting-row" data-jump-tab="${esc(o.jumpTab)}" role="button" tabindex="0">
                    <div class="dash-resting-main">
                        <span class="dash-resting-sym" translate="no">${esc(o.symbol)}</span>
                        <span class="tag ${sideCls}">${esc(sideTag)}</span>
                        <span class="dash-resting-src" data-i18n>${esc(o.srcLabel)}</span>
                        <span class="dash-resting-meta" translate="no">${esc(metaText)}</span>
                    </div>
                    <div class="dash-resting-right" translate="no">
                        ${o.stopLoss ? `<span class="dash-resting-sl">SL $${esc(fmtPrice(o.stopLoss))}</span>` : ''}
                        ${rem ? `<span class="dash-resting-ttl">${esc(rem)}</span>` : ''}
                        ${canCancel ? `<button type="button" class="cyber-btn btn-danger dash-resting-cancel-btn" data-dash-cancel-order-id="${esc(o.cancelId)}" data-dash-cancel-order-sym="${esc(o.symbol)}" data-dash-cancel-order-contract="${esc(o.contract)}" data-dash-cancel-order-price="${esc(fmtPrice(o.limitPrice))}" data-dash-cancel-order-source="${esc(o.cancelSource)}" data-i18n>撤单</button>` : ''}
                    </div>
                </div>
            `);
        }

        if (!rows.length) {
            list.innerHTML = `<div class="dashboard-empty dash-resting-empty" data-i18n>${esc(t('当前无活动限价挂单'))}</div>`;
        } else {
            list.innerHTML = rows.join('');
        }
        window.QuantI18n?.apply?.(list);
        updatePositionTabCounts(mergedOrders);
        applyPositionTabView(mergedOrders);
    }

    // 3. L3 Engine Matrix Sync (4H Dual, US Equity, 15m Quant)
    function render4hEngineCard(data) {
        const badge = $('ov-eng-4h-state');
        const meta = $('ov-eng-4h-meta');
        if (!badge || !meta) return;
        if (!data || data.error) {
            badge.dataset.tone = '';
            window.QuantI18n?.bind?.(badge, '待同步');
            meta.textContent = '--';
            return;
        }
        const enabled = Boolean(data.enabled);
        const posCount = Array.isArray(data.activePositions) ? data.activePositions.length : 0;
        const ordCount = Array.isArray(data.activeRestingOrders) ? data.activeRestingOrders.length : 0;
        const bias = data.btcMacro?.bias === 'long' ? '4H多' : data.btcMacro?.bias === 'short' ? '4H空' : '4H中性';
        const dBias = data.btcMacro?.dailyBias === 'long' ? '1D多' : data.btcMacro?.dailyBias === 'short' ? '1D空' : '1D中性';

        badge.dataset.tone = enabled ? 'ok' : '';
        window.QuantI18n?.bind?.(badge, enabled ? '运行中' : '已停用');
        window.QuantI18n?.bind?.(meta, (tr) => tr('{pos} 仓 · {ord} 挂单 · BTC {b4}/{b1d}', {
            pos: posCount,
            ord: ordCount,
            b4: tr(bias),
            b1d: tr(dBias),
        }));
    }

    function syncEquityEngineCard() {
        const badge = $('ov-eng-eq-state');
        const meta = $('ov-eng-eq-meta');
        const summary = $('dash-equity-summary');
        if (!badge || !meta) return;
        if (!summary || summary.hidden) {
            badge.dataset.tone = '';
            window.QuantI18n?.bind?.(badge, '未启用');
            window.QuantI18n?.bind?.(meta, '美股模块未启用或待登录');
            return;
        }
        const modePill = $('dash-equity-mode-pill');
        const sessBadge = $('dash-equity-session-badge');
        const counts = ($('dash-equity-counts')?.textContent || '0 / 0').trim();
        const bench = ($('dash-equity-bench')?.textContent || '--').trim();
        const mode = modePill?.dataset?.mode || 'dry_run';
        const sessText = (sessBadge?.textContent || '--').trim();

        badge.dataset.tone = mode === 'live' ? 'ok' : mode === 'testnet' ? 'warn' : '';
        badge.textContent = mode === 'live' ? 'LIVE' : mode === 'testnet' ? 'TESTNET' : 'DRY_RUN';
        meta.textContent = `${sessText} · ${counts} · SPY/QQQ ${bench}`;
    }

    function get15mMode(cfg) {
        if (!cfg || typeof cfg !== 'object') return null;
        if (typeof cfg.enabled === 'boolean') {
            if (!cfg.enabled) return 'off';
        } else if (cfg.mode === 'legacy') {
            return 'off';
        } else if (cfg.mode !== 'multi') {
            return null;
        }
        const mode = String(cfg.execution || cfg.executionMode || '').toLowerCase();
        return ['live', 'testnet', 'paper', 'shadow'].includes(mode) ? mode : null;
    }

    function render15mEngineCard(cfgData, statusData) {
        const badge = $('ov-eng-15m-state');
        const meta = $('ov-eng-15m-meta');
        if (!badge || !meta) return;
        const cfg = cfgData?.success !== false ? cfgData?.config : null;
        const mode = get15mMode(cfg);
        const health = statusData?.success !== false ? statusData?.health : null;
        const markets = Number(health?.markets ?? 0);

        if (!mode) {
            badge.dataset.tone = 'warn';
            window.QuantI18n?.bind?.(badge, '模式待确认');
            const confirmedAt = state.quant15mConfirmedAt;
            if (confirmedAt !== null) {
                const locale = document.documentElement.lang || 'zh-CN';
                const time = new Date(confirmedAt).toLocaleString(locale, {
                    timeZone: 'Asia/Shanghai',
                    hour12: false,
                });
                window.QuantI18n?.bind?.(
                    meta,
                    markets > 0 ? '上次确认：{time} · 扫描 {markets} 币' : '上次确认：{time}',
                    { time, markets },
                );
            } else if (markets > 0) {
                window.QuantI18n?.bind?.(meta, '扫描 {markets} 币', { markets });
            } else {
                window.QuantI18n?.bind?.(meta, '尚未确认模式');
            }
            return;
        }

        badge.dataset.tone = mode === 'live' ? 'ok' : mode === 'off' ? '' : 'warn';
        const labels = { off: '已停用', live: '实盘模式', testnet: '测试网模式', paper: '模拟模式', shadow: '影子观测' };
        window.QuantI18n?.bind?.(badge, labels[mode]);
        const strats = Array.isArray(cfg.strategies) ? cfg.strategies.length : 0;
        const modeTag = mode.toUpperCase();
        if (markets > 0) {
            window.QuantI18n?.bind?.(meta, '{mode} · 扫描 {markets} 币 · {strats} 策略', { mode: modeTag, markets, strats });
        } else {
            window.QuantI18n?.bind?.(meta, '{mode} · {strats} 个已配置策略', { mode: modeTag, strats });
        }
    }

    async function refreshOpenOrders() {
        if (state.openOrdersInFlight) return;
        state.openOrdersInFlight = true;
        try {
            const res = await fetch('/api/open-orders', { headers: getAuthHeaders() })
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null);
            if (res && Array.isArray(res.openOrders)) {
                state.exchangeOpenOrders = res.openOrders;
                state.openOrdersLoaded = true;
                renderRestingOrders();
            }
        } finally {
            state.openOrdersInFlight = false;
        }
    }

    async function refreshOverviewEngines() {
        const openOrdersPromise = refreshOpenOrders();
        if (state.inFlight) {
            await openOrdersPromise;
            return;
        }
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            await openOrdersPromise;
            return;
        }
        state.inFlight = true;
        const headers = getAuthHeaders();
        try {
            const [res4h, res15mCfg, res15mStatus] = await Promise.all([
                fetch('/api/midterm-4h/status', { headers }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                fetch('/api/quant/config', { headers }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                fetch('/api/quant/status?view=overview', { headers }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
            ]);
            if (res4h && res4h.success !== false) {
                state.midterm4h = res4h;
                state.midtermRestingOrders = Array.isArray(res4h.activeRestingOrders) ? res4h.activeRestingOrders : [];
                render4hEngineCard(res4h);
                renderRestingOrders();
            }
            state.quant15mChecked = true;
            state.quant15mConfig = res15mCfg;
            state.quant15mStatus = res15mStatus;
            if (res15mCfg?.success !== false && get15mMode(res15mCfg?.config)) {
                state.quant15mConfirmedAt = Date.now();
            }
            render15mEngineCard(res15mCfg, res15mStatus);
            await openOrdersPromise;
        } finally {
            state.inFlight = false;
        }
    }

    // 4. L3 Decision Tab Switcher (All / Crypto AI / US Equity)
    function syncDecisionTabs() {
        const eqPanel = $('dash-equity-decision-panel');
        const eqHasData = Boolean(eqPanel && !eqPanel.hidden);
        const eqBadge = $('dash-dec-eq-badge');
        if (eqBadge) {
            const eqStatus = $('dash-equity-dec-status')?.dataset?.status || '';
            eqBadge.hidden = !eqHasData;
            eqBadge.dataset.status = eqStatus;
        }

        const active = state.decTab;
        const stack = $('dash-dec-stack');
        if (stack) stack.dataset.mode = active;
        document.querySelectorAll('#dash-dec-tabs [data-dec-tab]').forEach((btn) => {
            const isAct = btn.getAttribute('data-dec-tab') === active;
            btn.classList.toggle('active', isAct);
            btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
        });

        const cryptoPane = $('dash-dec-pane-crypto');
        const equityPane = $('dash-dec-pane-equity');
        const eqEmpty = $('dash-dec-eq-empty');
        if (cryptoPane) cryptoPane.hidden = active === 'equity';
        if (equityPane) {
            // In 'all' mode, show US equity pane whenever it has live decision data (so both fit cleanly);
            // in 'equity' mode, always show pane (with empty fallback if no data yet).
            equityPane.hidden = active === 'crypto' || (active === 'all' && !eqHasData);
        }
        if (eqEmpty) eqEmpty.hidden = active !== 'equity' || eqHasData;
    }

    // 5. Auto-expand Emergency Drawer when Account Halt Recovery Panel activates
    function syncHaltDrawer() {
        const panel = $('account-halt-recover-panel');
        const details = $('ops-emergency-details');
        if (panel && details && !panel.hidden) {
            details.open = true;
        }
    }

    // Wire interactions
    $('dash-pos-tabs')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-pos-tab]');
        if (!btn) return;
        state.posTab = btn.getAttribute('data-pos-tab') || 'all';
        renderRestingOrders();
    });

    $('dash-dec-tabs')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-dec-tab]');
        if (!btn) return;
        state.decTab = btn.getAttribute('data-dec-tab') || 'crypto';
        syncDecisionTabs();
    });

    $('dash-resting-orders-list')?.addEventListener('click', (e) => {
        const cancelBtn = e.target.closest('[data-dash-cancel-order-id]');
        if (cancelBtn) {
            e.stopPropagation();
            if (window.PositionOpsDrawer) {
                window.PositionOpsDrawer.cancelOrder({
                    id: cancelBtn.dataset.dashCancelOrderId,
                    symbol: cancelBtn.dataset.dashCancelOrderSym,
                    contract: cancelBtn.dataset.dashCancelOrderContract || undefined,
                    limitPrice: cancelBtn.dataset.dashCancelOrderPrice,
                    source: cancelBtn.dataset.dashCancelOrderSource || 'llm_resting',
                });
            }
            return;
        }
        const row = e.target.closest('[data-jump-tab]');
        if (!row) return;
        openMainTab(row.getAttribute('data-jump-tab'));
    });

    $('dash-open-ai-logs')?.addEventListener('click', () => openMainTab('tab-ai-logs'));

    dashboard.querySelectorAll('.overview-engine-card[data-jump-tab]').forEach((card) => {
        card.addEventListener('click', () => openMainTab(card.getAttribute('data-jump-tab')));
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openMainTab(card.getAttribute('data-jump-tab'));
            }
        });
    });

    // Observe existing live DOM updates from main.js / us-equity-perp.js / account-halt-recovery.js
    const observe = (el, opts, fn) => {
        if (!el || typeof MutationObserver === 'undefined') return;
        const obs = new MutationObserver(fn);
        obs.observe(el, opts);
    };

    observe($('ops-safety-mode'), { attributes: true, childList: true, characterData: true, subtree: true }, syncSafetyBannerTone);
    observe($('dash-position-count'), { childList: true, characterData: true, subtree: true }, () => {
        updatePositionTabCounts();
        applyPositionTabView();
    });
    observe($('dash-equity-summary'), { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true }, () => {
        syncEquityEngineCard();
        renderRestingOrders();
    });
    observe($('dash-equity-decision-panel'), { attributes: true, attributeFilter: ['hidden'] }, syncDecisionTabs);
    observe($('dash-equity-dec-status'), { attributes: true, childList: true }, syncDecisionTabs);
    observe($('account-halt-recover-panel'), { attributes: true, attributeFilter: ['hidden'] }, syncHaltDrawer);

    // Initial sync
    syncSafetyBannerTone();
    syncEquityEngineCard();
    updatePositionTabCounts();
    applyPositionTabView();
    syncDecisionTabs();
    syncHaltDrawer();

    // Fetch engine statuses on load & periodically when dashboard is visible
    setTimeout(refreshOverviewEngines, 350);
    state.pollingTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && dashboard.classList.contains('active')) {
            refreshOverviewEngines();
        }
    }, 30000);

    window.addEventListener('quant:locale', () => {
        syncSafetyBannerTone();
        syncEquityEngineCard();
        if (state.midterm4h) render4hEngineCard(state.midterm4h);
        if (state.quant15mChecked) render15mEngineCard(state.quant15mConfig, state.quant15mStatus);
        renderRestingOrders();
    });

    window.DashboardOverview = {
        refresh: refreshOverviewEngines,
        syncOpenOrders(orders) {
            if (!Array.isArray(orders)) return;
            state.exchangeOpenOrders = orders;
            state.openOrdersLoaded = true;
            renderRestingOrders();
        },
        setPosTab(tab) {
            state.posTab = tab;
            renderRestingOrders();
        },
        setDecTab(tab) {
            state.decTab = tab;
            syncDecisionTabs();
        },
    };
})();
