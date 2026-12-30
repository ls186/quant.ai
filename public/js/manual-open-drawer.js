/**
 * 统一手动开仓抽屉 + 图上三线画单悬浮条 + 二次确认弹窗
 * 覆盖：加密永续（市价 / Post-Only GTX）+ 美股永续（保护IOC / Post-Only GTX）
 * 支持：按保证金 / 以损定仓双模式、图上红绿盈亏区三线拖拽 + K线磁吸、默认允许后台自动管理
 */
(function () {
    'use strict';

    const t = (key, params) => (window.QuantI18n ? window.QuantI18n.t(key, params) : key);
    const esc = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const $ = (id) => document.getElementById(id);

    const MAGNET_PREF_KEY = 'quant.chart.magnet';
    function loadMagnetPref() {
        try {
            const raw = localStorage.getItem(MAGNET_PREF_KEY);
            if (raw === '0' || raw === 'false') return false;
        } catch {}
        return true;
    }

    const state = {
        open: false,
        symbol: 'BTC',
        isEquity: false,
        chartHostKind: 'portfolio', // 'portfolio' | 'equity'
        side: 'long', // 'long' | 'short'
        executionType: 'market', // 'market' | 'limit'
        sizingMode: 'margin', // 'margin' | 'risk'
        latestPrice: 0,
        existingPosition: null,
        pickTarget: null, // 'entry' | 'sl' | 'tp'
        pickMagnet: loadMagnetPref(),
        pickSnapped: null,
        previewTimer: null,
        livePriceTimer: null,
        lastServerPreview: null,
        busy: false,
        confirmResolver: null,
        statusKey: '',
        statusTone: '',
    };

    function hasDirection() {
        return state.side === 'long' || state.side === 'short';
    }

    function genIdempotencyKey(prefix) {
        return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    function normalizeBaseSym(raw) {
        return String(raw || '').trim().toUpperCase().replace(/[_-]?USDT$/i, '');
    }

    function isWideDockedLayout() {
        return typeof window !== 'undefined' && window.innerWidth >= 1280;
    }

    function isWriteLocked() {
        const loggedIn = window.monitor ? Boolean(window.monitor.isLoggedIn) : !document.body.hasAttribute('data-auth-locked');
        const readonly = document.body.hasAttribute('data-readonly-mode');
        return !loggedIn || readonly;
    }

    function priceDigits(v, isEquity = state.isEquity) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return isEquity ? 2 : 4;
        if (isEquity) return n >= 10 ? 2 : 4;
        if (n >= 1000) return 2;
        if (n >= 10) return 3;
        if (n >= 1) return 4;
        return 5;
    }

    function fmtPrice(v, isEquity = state.isEquity) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '--';
        return n.toFixed(priceDigits(n, isEquity));
    }

    function priceStepFor(refPrice) {
        const n = Math.abs(Number(refPrice || 0));
        if (!Number.isFinite(n) || n <= 0) return 0.01;
        if (state.isEquity && n >= 10) return 0.05;
        if (n >= 10000) return 1;
        if (n >= 1000) return 0.5;
        if (n >= 100) return 0.05;
        if (n >= 10) return 0.01;
        if (n >= 1) return 0.001;
        if (n >= 0.01) return 0.0001;
        return 0.00001;
    }

    function showToast(title, msg, type = 'info') {
        if (window.monitor && typeof window.monitor.showToast === 'function') {
            window.monitor.showToast(title, msg, type);
        } else {
            console.log(`[${type}] ${title}: ${msg}`);
        }
    }

    function setStatus(text, tone = '', i18nKey = '') {
        state.statusKey = i18nKey || '';
        state.statusTone = tone || '';
        const el = $('mo-drawer-status');
        if (!el) return;
        if (!text) {
            el.hidden = true;
            el.textContent = '';
            el.className = 'pos-ops-status-msg';
            return;
        }
        el.hidden = false;
        el.textContent = text;
        el.className = `pos-ops-status-msg${tone ? ' is-' + tone : ''}`;
    }

    function getAuthHeaders(extra = {}) {
        let base = {};
        try {
            if (window.monitor?.getAuthHeaders) base = { ...(window.monitor.getAuthHeaders() || {}) };
        } catch {}
        if (!base.Authorization && !base.authorization) {
            try {
                const token = window.monitor?.authToken
                    || sessionStorage.getItem('auth_token')
                    || localStorage.getItem('auth_token')
                    || '';
                if (token) base.Authorization = `Bearer ${token}`;
            } catch {}
        }
        return { ...base, ...extra };
    }

    async function apiFetch(url, options = {}) {
        const headers = getAuthHeaders({
            'Content-Type': 'application/json',
            ...(options.headers || {}),
        });
        const res = await fetch(url, { credentials: 'same-origin', ...options, headers });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
    }

    function getChartHost() {
        const eqTabActive = $('tab-tokenized-equities')?.classList.contains('active') === true;
        const eqCanvas = $('equity-kline-canvas');
        const eqVis = Boolean(eqCanvas && eqCanvas.offsetParent !== null && eqCanvas.clientWidth > 20);
        if ((state.chartHostKind === 'equity' || eqTabActive) && eqVis && window.UsEquityPerp) {
            return {
                kind: 'equity',
                setOrderPlan: (plan) => window.UsEquityPerp.setManualOpenOrderPlan?.(plan),
                setPricePicker: (cb, hoverCb, opts) => window.UsEquityPerp.setPositionOpsPricePicker?.(cb, hoverCb, opts),
                setPickerMagnet: (en) => window.UsEquityPerp.setPositionOpsPickerMagnet?.(en),
                getLatestPrice: () => window.UsEquityPerp.getLatestChartPrice?.() || 0,
                getVisiblePriceRange: () => window.UsEquityPerp.getVisibleChartPriceRange?.() || null,
                chartEl: eqCanvas,
            };
        }
        return {
            kind: 'portfolio',
            setOrderPlan: (plan) => window.monitor?.setManualOpenOrderPlan?.(plan),
            setPricePicker: (cb, hoverCb, opts) => window.monitor?.setPositionOpsPricePicker?.(cb, hoverCb, opts),
            setPickerMagnet: (en) => window.monitor?.setPositionOpsPickerMagnet?.(en),
            getLatestPrice: () => window.monitor?.getLatestChartPrice?.() || 0,
            getVisiblePriceRange: () => window.monitor?.getVisibleChartPriceRange?.() || null,
            chartEl: $('trade-kline-chart'),
        };
    }

    function getCurrentMetrics() {
        const latest = Number(state.latestPrice || getChartHost().getLatestPrice() || 0);
        const limitPrice = Number($('mo-d-entry-input')?.value || 0);
        const entryPrice = state.executionType === 'limit' && limitPrice > 0 ? limitPrice : latest;
        const stopLoss = Number($('mo-d-sl-input')?.value || 0);
        const tpRaw = String($('mo-d-tp-input')?.value || '').trim();
        const takeProfit = tpRaw === '' ? null : Number(tpRaw);
        const leverage = Math.max(1, Math.min(state.isEquity ? 5 : 20, Math.floor(Number($('mo-d-leverage')?.value || 2))));
        const ttlMinutes = Math.max(10, Math.min(1440, Math.floor(Number($('mo-d-ttl')?.value || (state.isEquity ? 60 : 240)))));

        let marginUsdt = Number($('mo-d-margin-input')?.value || 0);
        const riskBudgetUsdt = Number($('mo-d-risk-input')?.value || 0);
        const stopDist = entryPrice > 0 && stopLoss > 0 ? Math.abs(entryPrice - stopLoss) : 0;

        let qty = 0;
        let notionalUsdt = 0;
        if (state.sizingMode === 'risk') {
            if (riskBudgetUsdt > 0 && stopDist > 0 && entryPrice > 0) {
                qty = riskBudgetUsdt / stopDist;
                notionalUsdt = qty * entryPrice;
                marginUsdt = notionalUsdt / leverage;
            } else {
                marginUsdt = 0;
            }
        } else {
            if (marginUsdt > 0 && entryPrice > 0) {
                notionalUsdt = marginUsdt * leverage;
                qty = notionalUsdt / entryPrice;
            }
        }

        const hasSide = state.side === 'long' || state.side === 'short';
        const dir = state.side === 'long' ? 1 : -1;
        const slValid = hasSide && stopLoss > 0 && entryPrice > 0 && (state.side === 'long' ? stopLoss < entryPrice : stopLoss > entryPrice);
        const tpValid = takeProfit === null || (hasSide && takeProfit > 0 && entryPrice > 0 && (state.side === 'long' ? takeProfit > entryPrice : takeProfit < entryPrice));
        const riskUsdt = slValid && qty > 0 ? Math.abs(entryPrice - stopLoss) * qty : 0;
        const profitUsdt = takeProfit && tpValid && qty > 0 ? Math.abs(takeProfit - entryPrice) * qty : 0;
        const rr = riskUsdt > 0 && profitUsdt > 0 ? profitUsdt / riskUsdt : 0;
        const liqDist = Math.max(0.01, (1 / leverage) * 0.9);
        const estLiqPrice = hasSide && entryPrice > 0 ? (dir > 0 ? entryPrice * (1 - liqDist) : entryPrice * (1 + liqDist)) : 0;

        return {
            latest,
            entryPrice,
            limitPrice,
            stopLoss: stopLoss > 0 ? stopLoss : null,
            takeProfit: takeProfit && takeProfit > 0 ? takeProfit : null,
            leverage,
            ttlMinutes,
            marginUsdt: Number(marginUsdt.toFixed(2)),
            riskBudgetUsdt,
            notionalUsdt: Number(notionalUsdt.toFixed(2)),
            qty: Number(qty.toFixed(4)),
            riskUsdt: Number(riskUsdt.toFixed(2)),
            profitUsdt: Number(profitUsdt.toFixed(2)),
            rr: Number(rr.toFixed(2)),
            estLiqPrice,
            slValid,
            tpValid,
        };
    }

    function syncChartOrderPlan() {
        if (!state.open || !hasDirection()) {
            window.monitor?.setManualOpenOrderPlan?.(null);
            window.UsEquityPerp?.setManualOpenOrderPlan?.(null);
            return;
        }
        const m = getCurrentMetrics();
        const host = getChartHost();
        if (!(m.entryPrice > 0)) {
            host.setOrderPlan(null);
            return;
        }
        const plan = {
            symbol: state.symbol,
            side: state.side,
            executionType: state.executionType,
            entryPrice: m.entryPrice,
            stopLoss: m.stopLoss,
            takeProfit: m.takeProfit,
            riskUsdt: m.riskUsdt,
            profitUsdt: m.profitUsdt,
            rr: m.rr,
            qty: m.qty,
            activeTarget: state.pickTarget,
            onDragLine: (kind, price, meta) => {
                applyPickedLine(kind, price, { snapped: meta?.snapped || null });
            },
            onDragEnd: (kind, price, meta) => {
                if (!meta?.cancelled) {
                    applyPickedLine(kind, price, { snapped: meta?.snapped || null });
                }
            },
        };
        if (host.kind === 'equity') {
            window.monitor?.setManualOpenOrderPlan?.(null);
            host.setOrderPlan(plan);
        } else {
            window.UsEquityPerp?.setManualOpenOrderPlan?.(null);
            host.setOrderPlan(plan);
        }
    }

    function applyPickedLine(kind, rawPrice, opts = {}) {
        const price = Number(rawPrice);
        if (!Number.isFinite(price) || price <= 0) return;
        const d = priceDigits(state.latestPrice || price);
        const formatted = price.toFixed(d);

        if (kind === 'entry') {
            if (state.executionType !== 'limit') {
                state.executionType = 'limit';
                syncModeUi();
            }
            if ($('mo-d-entry-input')) $('mo-d-entry-input').value = formatted;
        } else if (kind === 'sl') {
            if ($('mo-d-sl-input')) $('mo-d-sl-input').value = formatted;
        } else if (kind === 'tp') {
            if ($('mo-d-tp-input')) $('mo-d-tp-input').value = formatted;
        }
        if (opts.snapped !== undefined) state.pickSnapped = opts.snapped;
        if (state.pickTarget && kind !== state.pickTarget && (kind === 'entry' || kind === 'sl' || kind === 'tp')) {
            state.pickTarget = kind;
        }
        updateLocalMetrics();
        scheduleServerPreview(260);
        if (state.pickTarget) {
            renderFloatingBar({ syncInput: opts.syncFloatInput !== false });
        }
    }

    function syncLayoutClasses() {
        const drawer = $('manual-open-drawer');
        const backdrop = $('manual-open-backdrop');
        const floatBar = $('manual-open-floating-bar');
        const wideDocked = isWideDockedLayout();
        const picking = Boolean(state.pickTarget);
        const shouldHideDrawer = picking && state.open && !wideDocked;
        const shouldDockPush = state.open && wideDocked;

        const prevDocked = document.body.classList.contains('mo-docked-open');
        document.body.classList.toggle('mo-docked-open', shouldDockPush);
        if (drawer) drawer.classList.toggle('is-picking-hidden', shouldHideDrawer);
        if (backdrop) backdrop.classList.toggle('is-picking', picking || wideDocked);
        if (floatBar) floatBar.classList.toggle('is-docked-offset', picking && state.open && wideDocked);

        if (prevDocked !== shouldDockPush) {
            requestAnimationFrame(() => {
                window.dispatchEvent(new Event('resize'));
                window.UsEquityPerp?.resizeChart?.();
            });
        }
    }

    function syncModeUi() {
        document.querySelectorAll('[data-mo-side]').forEach((btn) => {
            const active = btn.dataset.moSide === state.side;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        document.querySelectorAll('[data-mo-exec]').forEach((btn) => {
            const active = btn.dataset.moExec === state.executionType;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        document.querySelectorAll('[data-mo-sizing]').forEach((btn) => {
            const active = btn.dataset.moSizing === state.sizingMode;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });

        const limitWrap = $('mo-d-limit-wrap');
        if (limitWrap) limitWrap.hidden = state.executionType !== 'limit';
        const marginWrap = $('mo-d-margin-wrap');
        const riskWrap = $('mo-d-risk-wrap');
        if (marginWrap) marginWrap.hidden = state.sizingMode !== 'margin';
        if (riskWrap) riskWrap.hidden = state.sizingMode !== 'risk';

        const submitBtn = $('mo-d-submit-btn');
        if (submitBtn) {
            const hasSide = state.side === 'long' || state.side === 'short';
            const modeTxt = state.executionType === 'limit' ? 'GTX' : (state.isEquity ? 'IOC' : t('市价'));
            if (!hasSide) {
                submitBtn.textContent = t('请先选择做多或做空方向');
                submitBtn.className = 'cyber-btn mo-submit-btn';
                submitBtn.disabled = true;
            } else {
                const sideTxt = state.side === 'long' ? t('确认做多') : t('确认做空');
                submitBtn.textContent = `${sideTxt} ${state.symbol} (${modeTxt})`;
                submitBtn.className = `cyber-btn mo-submit-btn ${state.side === 'long' ? 'is-long' : 'is-short'}`;
                submitBtn.disabled = isWriteLocked() || state.busy;
            }
        }
    }

    function updateLocalMetrics() {
        if (!state.open) return;
        const m = getCurrentMetrics();
        const setTxt = (id, val) => { const el = $(id); if (el) el.textContent = val; };
        setTxt('mo-d-stat-mark', m.latest > 0 ? `$${fmtPrice(m.latest)}` : '--');
        setTxt('mo-d-stat-entry', m.entryPrice > 0 ? `$${fmtPrice(m.entryPrice)}` : '--');
        setTxt('mo-d-preview-qty', m.qty > 0 ? String(m.qty) : '--');
        setTxt('mo-d-preview-notional', m.notionalUsdt > 0 ? `$${m.notionalUsdt.toFixed(2)}` : '--');
        setTxt('mo-d-preview-margin', m.marginUsdt > 0 ? `$${m.marginUsdt.toFixed(2)}` : '--');
        setTxt('mo-d-preview-liq', m.estLiqPrice > 0 ? `$${fmtPrice(m.estLiqPrice)}` : '--');
        setTxt('mo-d-preview-risk', m.riskUsdt > 0 ? `-$${m.riskUsdt.toFixed(2)}` : '--');
        setTxt('mo-d-preview-rr', m.rr > 0 ? `${m.rr.toFixed(2)}R (+$${m.profitUsdt.toFixed(2)})` : (m.profitUsdt > 0 ? `+$${m.profitUsdt.toFixed(2)}` : '--'));

        const warnEl = $('mo-d-local-warn');
        if (warnEl) {
            const errs = [];
            if (!hasDirection()) {
                errs.push(t('请先手动选择做多或做空方向'));
            } else {
                if (m.stopLoss && !m.slValid) {
                    errs.push(state.side === 'long' ? t('做多止损价必须低于入场价') : t('做空止损价必须高于入场价'));
                }
                if (m.takeProfit && !m.tpValid) {
                    errs.push(state.side === 'long' ? t('做多止盈价必须高于入场价') : t('做空止盈价必须低于入场价'));
                }
                if (state.sizingMode === 'risk' && m.riskBudgetUsdt > 0 && (!m.stopLoss || !m.slValid)) {
                    errs.push(t('以损定仓模式需先填写有效止损价，才能反算精准仓位'));
                }
            }
            warnEl.hidden = errs.length === 0;
            warnEl.textContent = errs.join('；');
        }

        syncChartOrderPlan();
        if (state.pickTarget) renderFloatingBar({ syncInput: false });
    }

    function syncLivePrice() {
        if (!state.open) return;
        const host = getChartHost();
        const wantBase = normalizeBaseSym(state.symbol);
        if (!wantBase) return;
        if (host.kind === 'equity') {
            const curBase = normalizeBaseSym(window.UsEquityPerp?.getState?.()?.selectedSymbol);
            if (!curBase || curBase !== wantBase) return;
        } else {
            const mon = window.monitor;
            if (!mon || mon.tradeChart?.loading) return;
            const curBase = normalizeBaseSym(mon._renderedChartSymbol || mon.tradeChart?.symbol);
            if (!curBase || curBase !== wantBase) return;
        }
        const livePx = Number(host.getLatestPrice?.() || 0);
        if (!Number.isFinite(livePx) || livePx <= 0) return;
        if (Math.abs(livePx - Number(state.latestPrice || 0)) <= 1e-12) return;
        state.latestPrice = livePx;
        updateLocalMetrics();
    }

    function scheduleServerPreview(delay = 320) {
        clearTimeout(state.previewTimer);
        state.previewTimer = setTimeout(() => void runServerPreview(), delay);
    }

    async function runServerPreview() {
        if (!state.open || isWriteLocked() || (state.side !== 'long' && state.side !== 'short')) return;
        const m = getCurrentMetrics();
        const box = $('mo-d-server-warnings');
        if (!(m.marginUsdt > 0)) {
            if (box) { box.hidden = true; box.innerHTML = ''; }
            return;
        }
        try {
            let res;
            if (state.isEquity) {
                res = await apiFetch('/api/tokenized-stock-contracts/open/preview', {
                    method: 'POST',
                    headers: { 'X-Quant-No-Overlay': '1' },
                    body: JSON.stringify({
                        symbol: state.symbol,
                        side: state.side,
                        leverage: m.leverage,
                        marginUsdt: m.marginUsdt,
                        executionType: state.executionType,
                        limitPrice: state.executionType === 'limit' ? m.entryPrice : undefined,
                        stopLoss: m.stopLoss,
                        takeProfit: m.takeProfit,
                    }),
                });
            } else {
                res = await apiFetch('/api/open-position/validate', {
                    method: 'POST',
                    headers: { 'X-Quant-No-Overlay': '1' },
                    body: JSON.stringify({
                        symbol: normalizeBaseSym(state.symbol),
                        side: state.side,
                        leverage: m.leverage,
                        amountUsdt: m.marginUsdt,
                        riskProfile: 'medium_term',
                        timeHorizon: 'medium_term',
                    }),
                });
            }
            state.lastServerPreview = res.data;
            const srvPx = Number(res.data?.preview?.refPrice || res.data?.preview?.markPrice || 0);
            if (Number.isFinite(srvPx) && srvPx > 0 && !(Number(state.latestPrice) > 0)) {
                state.latestPrice = srvPx;
                updateLocalMetrics();
            }
            if (!box) return;
            const blockers = Array.isArray(res.data?.blockers) ? res.data.blockers : [];
            const warnings = Array.isArray(res.data?.warnings) ? res.data.warnings : [];
            if (!blockers.length && !warnings.length) {
                box.hidden = true;
                box.innerHTML = '';
                return;
            }
            box.hidden = false;
            box.innerHTML = [
                ...blockers.map((b) => `<div class="pos-ops-warn-box is-danger">${esc(t('风控拦截'))}: ${esc(b)}</div>`),
                ...warnings.map((w) => `<div class="pos-ops-warn-box">${esc(w)}</div>`),
            ].join('');
        } catch {}
    }

    function applyDefaultLevelsForSide(refPrice) {
        const host = getChartHost();
        const px = Number(refPrice || state.latestPrice || host.getLatestPrice() || 0);
        if (!(px > 0)) return;
        const d = priceDigits(px);
        const vis = host.getVisiblePriceRange?.();
        let slDist = px * (state.isEquity ? 0.015 : 0.02);
        let tpDist = slDist * 2;
        const isLong = state.side === 'long';
        if (vis && vis.span > 0) {
            const roomBelow = Math.max(0, px - vis.low);
            const roomAbove = Math.max(0, vis.high - px);
            const slRoom = isLong ? roomBelow : roomAbove;
            const tpRoom = isLong ? roomAbove : roomBelow;
            const idealSl = Math.min(slDist, Math.max(px * 0.004, vis.span * 0.28));
            slDist = slRoom > px * 0.004 ? Math.min(idealSl, slRoom * 0.72) : Math.min(idealSl, vis.span * 0.22);
            const idealTp = slDist * 2;
            tpDist = tpRoom > px * 0.005 ? Math.min(idealTp, tpRoom * 0.78) : Math.min(idealTp, vis.span * 0.35);
        }
        const limitOffset = Math.min(px * 0.004, slDist * 0.35);
        const limitPx = isLong ? px - limitOffset : px + limitOffset;
        const entry = state.executionType === 'limit' ? limitPx : px;
        const sl = isLong ? entry - slDist : entry + slDist;
        const tp = isLong ? entry + tpDist : entry - tpDist;
        if ($('mo-d-entry-input') && !$('mo-d-entry-input').value) $('mo-d-entry-input').value = limitPx.toFixed(d);
        if ($('mo-d-sl-input')) $('mo-d-sl-input').value = Math.max(priceStepFor(px), sl).toFixed(d);
        if ($('mo-d-tp-input')) $('mo-d-tp-input').value = Math.max(priceStepFor(px), tp).toFixed(d);
    }

    function renderFloatingBar(opts = {}) {
        const bar = $('manual-open-floating-bar');
        if (!bar) return;
        if (!state.open || !state.pickTarget) {
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        const m = getCurrentMetrics();
        const d = priceDigits(m.entryPrice || m.latest || 1);

        const symEl = $('mo-fp-symbol');
        if (symEl) {
            const sideTxt = hasDirection() ? (state.side === 'long' ? t('做多') : t('做空')) : t('待选方向');
            symEl.textContent = `${state.symbol} · ${sideTxt} ${m.leverage}x`;
            symEl.className = `pos-ops-fp-symbol mono ${hasDirection() ? (state.side === 'long' ? 'is-long' : 'is-short') : ''}`;
        }

        const labelEl = $('mo-fp-label');
        const labelMap = {
            entry: t('点图或拖动入场线调整 GTX 挂单价'),
            sl: t('点图或拖动止损线调整开仓止损'),
            tp: t('点图或拖动止盈线调整开仓止盈'),
        };
        if (labelEl) labelEl.textContent = labelMap[state.pickTarget] || t('点图或拖动三线画单开仓');

        const snapEl = $('mo-fp-snap');
        if (snapEl) {
            if (state.pickSnapped?.label) {
                snapEl.hidden = false;
                snapEl.textContent = state.pickSnapped.label;
            } else {
                snapEl.hidden = true;
            }
        }

        bar.querySelectorAll('[data-mo-fp-target]').forEach((btn) => {
            const k = btn.dataset.moFpTarget;
            if (k === 'entry') btn.hidden = state.executionType !== 'limit';
            const active = k === state.pickTarget;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });

        const magBtn = $('mo-fp-magnet-btn');
        if (magBtn) {
            magBtn.classList.toggle('is-active', Boolean(state.pickMagnet));
            magBtn.setAttribute('aria-pressed', String(Boolean(state.pickMagnet)));
        }

        const activeVal = state.pickTarget === 'entry'
            ? m.entryPrice
            : (state.pickTarget === 'sl' ? m.stopLoss : m.takeProfit);
        const inp = $('mo-fp-input');
        if (inp && opts.syncInput !== false) {
            inp.value = activeVal > 0 ? Number(activeVal).toFixed(d) : '';
        }

        const pxEl = $('mo-fp-price');
        if (pxEl && opts.hoverPrice === undefined) {
            pxEl.textContent = activeVal > 0 ? `$${Number(activeVal).toFixed(d)}` : '--';
        }

        const metEl = $('mo-fp-metrics');
        if (metEl) {
            const parts = [];
            if (m.marginUsdt > 0) parts.push(`${t('保证金')} $${m.marginUsdt.toFixed(2)}`);
            if (m.riskUsdt > 0) parts.push(`${t('风险')} -$${m.riskUsdt.toFixed(2)}`);
            if (m.rr > 0) parts.push(`${m.rr.toFixed(2)}R`);
            metEl.textContent = parts.join(' · ') || t('点击K线落线或拖线精调');
        }

        const submitBtn = $('mo-fp-submit');
        if (submitBtn) {
            if (!hasDirection()) {
                submitBtn.textContent = t('请先选择做多或做空方向');
                submitBtn.disabled = true;
            } else {
                submitBtn.textContent = state.side === 'long' ? t('下单做多') : t('下单做空');
                submitBtn.disabled = isWriteLocked() || state.busy;
            }
        }
        const backBtn = $('mo-fp-back');
        if (backBtn) {
            backBtn.textContent = isWideDockedLayout() ? t('完成画线') : t('回到开仓单');
        }
        syncLayoutClasses();
    }

    function setPickMode(target) {
        if (!target) {
            state.pickTarget = null;
            state.pickSnapped = null;
            const bar = $('manual-open-floating-bar');
            if (bar) bar.hidden = true;
            window.monitor?.setPositionOpsPricePicker?.(null, null);
            window.UsEquityPerp?.setPositionOpsPricePicker?.(null, null);
            document.querySelectorAll('[data-mo-pick]').forEach((b) => b.classList.remove('is-active'));
            syncLayoutClasses();
            syncChartOrderPlan();
            return;
        }
        if (!hasDirection()) {
            setStatus(t('请先手动选择做多或做空方向'), 'warn', '请先手动选择做多或做空方向');
            showToast(t('手动开仓'), t('请先手动选择做多或做空方向'), 'warning');
            return;
        }
        const hostCheck = getChartHost();
        if (!hostCheck.chartEl || hostCheck.chartEl.offsetParent === null || hostCheck.chartEl.clientWidth <= 20) {
            showToast(t('手动开仓'), t('请先在持仓页看图画单'), 'info');
            return;
        }
        if (target === 'entry' && state.executionType !== 'limit') {
            state.executionType = 'limit';
            syncModeUi();
        }
        state.pickTarget = target;
        state.pickSnapped = null;

        const host = getChartHost();
        if (host.kind === 'equity') {
            window.monitor?.setPositionOpsPricePicker?.(null, null);
        } else {
            window.UsEquityPerp?.setPositionOpsPricePicker?.(null, null);
        }

        if (!isWideDockedLayout() && host.chartEl) {
            host.chartEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        host.setPricePicker(
            (price, meta) => {
                if (!Number.isFinite(price) || price <= 0 || !state.pickTarget) return;
                // 若正在选入场且当前为市价，点击价位在现价下方做多/上方做空自动转为 GTX 限价
                applyPickedLine(state.pickTarget, price, { snapped: meta?.snapped || null });
            },
            (hoverPrice, meta) => {
                if (hoverPrice === null || hoverPrice === undefined) {
                    renderFloatingBar({ syncInput: false });
                    return;
                }
                const pxEl = $('mo-fp-price');
                if (pxEl && Number.isFinite(hoverPrice) && hoverPrice > 0) {
                    const d = priceDigits(state.latestPrice || hoverPrice);
                    const tag = meta?.snapped?.label ? ` · ${meta.snapped.label}` : '';
                    pxEl.textContent = `$${hoverPrice.toFixed(d)}${tag}`;
                }
            },
            {
                keepOpen: true,
                magnet: state.pickMagnet,
            },
        );

        document.querySelectorAll('[data-mo-pick]').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.moPick === target);
        });
        syncChartOrderPlan();
        renderFloatingBar();
        window.QuantI18n?.apply?.($('manual-open-floating-bar'));
    }

    function nudgeActivePick(direction, fast = false) {
        if (!state.pickTarget) return;
        const m = getCurrentMetrics();
        const base = state.pickTarget === 'entry'
            ? m.entryPrice
            : (state.pickTarget === 'sl' ? (m.stopLoss || m.entryPrice) : (m.takeProfit || m.entryPrice));
        if (!(base > 0)) return;
        const step = priceStepFor(base) * (fast ? 10 : 1);
        applyPickedLine(state.pickTarget, Math.max(step, base + direction * step), { snapped: null });
    }

    // ---- 简明二次确认弹窗 ----
    function openConfirmModal(summary) {
        return new Promise((resolve) => {
            state.confirmResolver = resolve;
            const modal = $('manual-open-confirm-modal');
            if (!modal) return resolve(false);
            const grid = $('mo-confirm-grid');
            const warnEl = $('mo-confirm-warns');
            const titleEl = $('mo-confirm-title');
            if (titleEl) {
                titleEl.textContent = `${summary.side === 'long' ? t('确认手动做多') : t('确认手动做空')} · ${summary.symbol}`;
            }
            if (grid) {
                const modeLabel = summary.executionType === 'limit'
                    ? `${t('限价挂单 (GTX)')} · ${summary.ttlMinutes}m`
                    : (summary.isEquity ? t('保护限价 (IOC)') : t('市价立即成交'));
                const rows = [
                    [t('资产 / 方向'), `${summary.isEquity ? t('美股永续') : t('加密永续')} · ${summary.side === 'long' ? t('做多') : t('做空')} ${summary.leverage}x`],
                    [t('委托方式'), modeLabel],
                    [t('参考入场价'), `$${fmtPrice(summary.entryPrice, summary.isEquity)}`],
                    [t('止损价 (原生保护)'), `$${fmtPrice(summary.stopLoss, summary.isEquity)}`],
                    [t('止盈价'), summary.takeProfit ? `$${fmtPrice(summary.takeProfit, summary.isEquity)}` : t('未设硬止盈')],
                    [t('保证金 / 预计数量'), `$${summary.marginUsdt.toFixed(2)} USDT / ${summary.qty}`],
                    [t('最大止损风险 / 盈亏比'), `-$${summary.riskUsdt.toFixed(2)}${summary.rr > 0 ? ` · ${summary.rr.toFixed(2)}R` : ''}`],
                    [t('后台自动管理'), summary.pauseAutoManage ? t('已暂停（仅人工管理）') : t('允许后台自动管理')],
                ];
                grid.innerHTML = rows.map(([k, v]) => `
                    <div class="pos-ops-preview-item">
                        <span class="pos-ops-preview-k">${esc(k)}</span>
                        <span class="pos-ops-preview-v">${esc(v)}</span>
                    </div>
                `).join('');
            }
            if (warnEl) {
                const warns = Array.isArray(summary.warnings) ? summary.warnings : [];
                warnEl.hidden = warns.length === 0;
                warnEl.innerHTML = warns.map((w) => `<li>${esc(w)}</li>`).join('');
            }
            modal.classList.add('is-open');
            modal.setAttribute('aria-hidden', 'false');
            window.QuantI18n?.apply?.(modal);
        });
    }

    function closeConfirmModal(accepted) {
        const modal = $('manual-open-confirm-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
        const resolver = state.confirmResolver;
        state.confirmResolver = null;
        if (resolver) resolver(Boolean(accepted));
    }

    async function refreshAllViews() {
        try {
            if (window.monitor) {
                window.monitor._positionsSnapshotPromise = null;
                window.monitor._openOrdersSnapshotPromise = null;
                await Promise.allSettled([
                    window.monitor.loadPositionsData?.(),
                    window.monitor.loadOpenOrdersData?.(),
                    window.monitor.loadDashboardPositionsSummary?.(),
                ]);
            }
            if (window.UsEquityPerp?.refresh) await window.UsEquityPerp.refresh().catch(() => {});
            if (window.DashboardOverview?.refresh) await window.DashboardOverview.refresh().catch(() => {});
        } catch {}
    }

    async function submitManualOpen() {
        if (state.busy || isWriteLocked()) return;
        if (state.side !== 'long' && state.side !== 'short') {
            setStatus(t('请先手动选择做多或做空方向'), 'error');
            return;
        }
        const m = getCurrentMetrics();
        if (!(m.marginUsdt > 0)) {
            setStatus(t('请输入有效的保证金或固定止损风险金额'), 'error');
            return;
        }
        if (!(m.stopLoss > 0) || !m.slValid) {
            setStatus(t('手动开仓必须填写方向正确的止损价'), 'error');
            return;
        }
        if (m.takeProfit && !m.tpValid) {
            setStatus(t('止盈价方向与开仓方向冲突'), 'error');
            return;
        }
        if (state.executionType === 'limit' && !(m.limitPrice > 0)) {
            setStatus(t('限价挂单 (GTX) 必须填写有效挂单价'), 'error');
            return;
        }

        const pauseAutoManage = Boolean($('mo-d-pause-auto')?.checked);
        const warnings = [];
        if (Array.isArray(state.lastServerPreview?.warnings)) {
            warnings.push(...state.lastServerPreview.warnings);
        }
        if (Array.isArray(state.lastServerPreview?.blockers) && state.lastServerPreview.blockers.length) {
            warnings.push(...state.lastServerPreview.blockers.map((b) => `${t('风控提示')}: ${b}`));
        }

        const confirmed = await openConfirmModal({
            symbol: state.symbol,
            isEquity: state.isEquity,
            side: state.side,
            executionType: state.executionType,
            leverage: m.leverage,
            entryPrice: m.entryPrice,
            stopLoss: m.stopLoss,
            takeProfit: m.takeProfit,
            marginUsdt: m.marginUsdt,
            qty: m.qty,
            riskUsdt: m.riskUsdt,
            rr: m.rr,
            ttlMinutes: m.ttlMinutes,
            pauseAutoManage,
            warnings,
        });
        if (!confirmed) return;

        const guard = window.QuantUI?.ActionGuard?.run
            ? (opts, fn) => window.QuantUI.ActionGuard.run(opts, fn)
            : async (_, fn) => ({ skipped: false, value: await fn() });

        await guard({
            key: `manual-open:${state.symbol}:${state.side}`,
            scope: 'global',
            button: $('mo-d-submit-btn'),
            label: state.executionType === 'limit'
                ? '正在提交限价开仓挂单 (GTX)...'
                : '正在提交开仓并挂载交易所原生止损...',
        }, async () => {
            state.busy = true;
            syncModeUi();
            setStatus(t('正在提交手动开仓指令...'));
            try {
                let res;
                const idemKey = genIdempotencyKey('mopen');
                if (state.isEquity) {
                    res = await apiFetch('/api/tokenized-stock-contracts/open', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': idemKey },
                        body: JSON.stringify({
                            symbol: state.symbol,
                            side: state.side,
                            leverage: m.leverage,
                            marginUsdt: m.marginUsdt,
                            executionType: state.executionType,
                            limitPrice: state.executionType === 'limit' ? m.entryPrice : undefined,
                            stopLoss: m.stopLoss,
                            takeProfit: m.takeProfit,
                            ttlMinutes: state.executionType === 'limit' ? m.ttlMinutes : undefined,
                            pauseAutoManage,
                        }),
                    });
                } else if (state.executionType === 'limit') {
                    res = await apiFetch('/api/open-position/limit', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': idemKey },
                        body: JSON.stringify({
                            symbol: normalizeBaseSym(state.symbol),
                            side: state.side,
                            leverage: m.leverage,
                            marginUsdt: m.marginUsdt,
                            limitPrice: m.entryPrice,
                            stopLoss: m.stopLoss,
                            takeProfit: m.takeProfit,
                            ttlMinutes: m.ttlMinutes,
                            pauseAutoManage,
                        }),
                    });
                } else {
                    res = await apiFetch('/api/open-position', {
                        method: 'POST',
                        headers: { 'Idempotency-Key': idemKey },
                        body: JSON.stringify({
                            symbol: normalizeBaseSym(state.symbol),
                            side: state.side,
                            leverage: m.leverage,
                            amountUsdt: m.marginUsdt,
                            stopLoss: m.stopLoss,
                            takeProfit: m.takeProfit,
                            pauseAutoManage,
                            riskProfile: 'medium_term',
                            timeHorizon: 'medium_term',
                        }),
                    });
                }

                if(res.data?.state==='filled' && !res.data.success){
                    showToast(t('手动开仓'),t(res.data.message || '已成交，保护待核验'),'warning');
                    close();
                    await refreshAllViews();
                    return;
                }
                if (res.data?.state==='reconciling' || res.data?.result?.state==='reconciling') {
                    const note=window.tradeReceiptLabel('reconciling');
                    showToast(t('手动开仓'),note,'warning');
                    close();
                    await refreshAllViews();
                    return;
                }
                if (!res.ok || !res.data?.success) {
                    const errText = window.PositionOpsDrawer?.formatApiError
                        ? window.PositionOpsDrawer.formatApiError(res.data?.message || res.data?.error || res.data?.reasonCode, '手动开仓失败')
                        : (res.data?.message || res.data?.error || t('手动开仓失败'));
                    setStatus(errText, 'error');
                    showToast(t('手动开仓失败'), errText, 'error');
                    return;
                }

                const okMsg = res.data?.message || (state.executionType === 'limit' ? t('限价开仓挂单已提交') : t('手动开仓成功并已同步保护单'));
                const warning=res.data?.protection?.nativeSynced===false || res.data?.protection?.nativeWarning;
                showToast(t('手动开仓'),warning?t('已成交，保护待核验'):window.tradeReceiptLabel(res.data.state || res.data.result?.state) || okMsg,warning?'warning':'success');
                close();
                await refreshAllViews();
            } finally {
                state.busy = false;
                syncModeUi();
            }
        });
    }

    function open(opts = {}) {
        if (isWriteLocked()) {
            showToast(t('只读锁定'), t('请先登录后再执行手动开仓'), 'warning');
            return;
        }
        // 与持仓管理抽屉互斥，避免双侧栏叠压
        window.PositionOpsDrawer?.close?.();

        const rawSym = String(opts.symbol || '').trim().toUpperCase();
        const isEquity = Boolean(opts.isEquity || $('tab-tokenized-equities')?.classList.contains('active'));
        const sym = isEquity
            ? (rawSym ? (rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`) : (window.UsEquityPerp?.getState?.()?.selectedSymbol || 'NVDAUSDT'))
            : (normalizeBaseSym(rawSym || window.monitor?.tradeChart?.symbol || 'BTC') || 'BTC');

        state.open = true;
        state.isEquity = isEquity;
        state.symbol = sym;
        state.chartHostKind = opts.chartHostKind || (isEquity ? 'equity' : 'portfolio');
        state.side = opts.side === 'short'
            ? 'short'
            : opts.side === 'long'
                ? 'long'
                : (opts.requireDirectionConfirm ? null : 'long');
        state.executionType = opts.executionType === 'limit' ? 'limit' : 'market';
        state.sizingMode = 'margin';
        state.existingPosition = opts.existingPosition || null;

        // 若传入标的与当前可见图表不一致，自动切换图表对齐标的，确保三线计划立即显示
        const host = getChartHost();
        if (host.kind === 'portfolio' && window.monitor) {
            const curBase = normalizeBaseSym(window.monitor.tradeChart?.symbol);
            const wantBase = normalizeBaseSym(sym);
            if (wantBase && curBase !== wantBase) {
                if (typeof window.monitor.setTradeChartSymbolValue === 'function') {
                    window.monitor.setTradeChartSymbolValue(wantBase);
                } else {
                    const symInput = $('trade-chart-symbol');
                    if (symInput) symInput.value = wantBase;
                }
                window.monitor.tradeChart.symbol = wantBase;
                void window.monitor.loadTradeChart?.();
            }
        } else if (host.kind === 'equity' && window.UsEquityPerp) {
            const curBase = normalizeBaseSym(window.UsEquityPerp.getState?.()?.selectedSymbol);
            const wantBase = normalizeBaseSym(sym);
            if (wantBase && curBase !== wantBase) {
                window.UsEquityPerp.focusSymbol?.(`${wantBase}USDT`);
            }
        }

        state.latestPrice = Number(opts.latestPrice || host.getLatestPrice() || 0);
        state.lastServerPreview = null;

        // 头部信息
        const symEl = $('mo-d-symbol');
        if (symEl) symEl.textContent = sym;
        const badgeEl = $('mo-d-asset-badge');
        if (badgeEl) {
            badgeEl.textContent = isEquity ? t('美股永续') : t('加密永续');
            badgeEl.className = `pos-ops-asset-badge${isEquity ? ' is-equity' : ''}`;
        }

        // 同标的已有仓位提示
        const existBox = $('mo-d-existing-banner');
        if (existBox) {
            existBox.hidden = !state.existingPosition;
        }

        // 默认值
        if ($('mo-d-leverage')) $('mo-d-leverage').value = isEquity ? '2' : '2';
        if ($('mo-d-margin-input')) $('mo-d-margin-input').value = isEquity ? '25' : '20';
        if ($('mo-d-risk-input')) $('mo-d-risk-input').value = '5';
        if ($('mo-d-ttl')) $('mo-d-ttl').value = isEquity ? '60' : '240';
        if ($('mo-d-entry-input')) $('mo-d-entry-input').value = '';
        if ($('mo-d-pause-auto')) $('mo-d-pause-auto').checked = false; // 默认允许后台自动管理
        if (state.side === 'long' || state.side === 'short') {
            setStatus('');
            applyDefaultLevelsForSide(state.latestPrice);
        } else {
            if ($('mo-d-sl-input')) $('mo-d-sl-input').value = '';
            if ($('mo-d-tp-input')) $('mo-d-tp-input').value = '';
            setStatus(t('请先手动选择做多或做空方向'), 'warn', '请先手动选择做多或做空方向');
        }
        syncModeUi();
        updateLocalMetrics();
        if (state.side === 'long' || state.side === 'short') scheduleServerPreview(120);
        clearInterval(state.livePriceTimer);
        state.livePriceTimer = setInterval(() => syncLivePrice(), 1000);

        $('manual-open-backdrop')?.classList.add('is-open');
        $('manual-open-drawer')?.classList.add('is-open');
        $('manual-open-drawer')?.setAttribute('aria-hidden', 'false');
        syncLayoutClasses();
        window.QuantI18n?.apply?.($('manual-open-drawer'));

        if (opts.startPickTarget) {
            setPickMode(opts.startPickTarget);
        }
    }

    function close() {
        state.open = false;
        clearTimeout(state.previewTimer);
        clearInterval(state.livePriceTimer);
        state.livePriceTimer = null;
        setPickMode(null);
        window.monitor?.setManualOpenOrderPlan?.(null);
        window.UsEquityPerp?.setManualOpenOrderPlan?.(null);
        document.body.classList.remove('mo-docked-open');
        $('manual-open-backdrop')?.classList.remove('is-open');
        $('manual-open-drawer')?.classList.remove('is-open');
        $('manual-open-drawer')?.setAttribute('aria-hidden', 'true');
        requestAnimationFrame(() => {
            window.dispatchEvent(new Event('resize'));
            window.UsEquityPerp?.resizeChart?.();
        });
    }

    function bindEvents() {
        $('mo-d-close')?.addEventListener('click', close);
        $('manual-open-backdrop')?.addEventListener('click', () => {
            if (!isWideDockedLayout()) close();
        });
        window.addEventListener('resize', () => {
            if (state.open) {
                syncLayoutClasses();
                if (state.pickTarget) renderFloatingBar({ syncInput: false });
            }
        });
        document.addEventListener('keydown', (e) => {
            if (!state.open) return;
            if (e.key === 'Escape') {
                if ($('manual-open-confirm-modal')?.classList.contains('is-open')) closeConfirmModal(false);
                else if (state.pickTarget) setPickMode(null);
                else close();
                return;
            }
            if (state.pickTarget && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                const tag = String(document.activeElement?.tagName || '').toUpperCase();
                const isFp = document.activeElement?.id === 'mo-fp-input';
                if (isFp || (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT')) {
                    e.preventDefault();
                    nudgeActivePick(e.key === 'ArrowUp' ? 1 : -1, Boolean(e.shiftKey));
                }
            }
        });

        // 方向 / 委托方式 / 仓位计算模式切换
        document.querySelectorAll('[data-mo-side]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.dataset.moSide;
                if (next && next !== state.side) {
                    state.side = next;
                    setStatus('');
                    if ($('mo-d-entry-input')) $('mo-d-entry-input').value = '';
                    applyDefaultLevelsForSide();
                    syncModeUi();
                    updateLocalMetrics();
                    scheduleServerPreview(160);
                }
            });
        });
        document.querySelectorAll('[data-mo-exec]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.dataset.moExec;
                if (next && next !== state.executionType) {
                    state.executionType = next;
                    if (next === 'limit' && !$('mo-d-entry-input')?.value && state.latestPrice > 0 && hasDirection()) {
                        const d = priceDigits(state.latestPrice);
                        const px = state.side === 'long' ? state.latestPrice * 0.996 : state.latestPrice * 1.004;
                        $('mo-d-entry-input').value = px.toFixed(d);
                    }
                    if (next === 'market' && state.pickTarget === 'entry') {
                        setPickMode('sl');
                    }
                    syncModeUi();
                    updateLocalMetrics();
                    if (hasDirection()) scheduleServerPreview(160);
                }
            });
        });
        document.querySelectorAll('[data-mo-sizing]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.dataset.moSizing;
                if (next && next !== state.sizingMode) {
                    state.sizingMode = next;
                    syncModeUi();
                    updateLocalMetrics();
                    scheduleServerPreview(160);
                }
            });
        });

        // 快捷按钮
        document.querySelectorAll('[data-mo-lev]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if ($('mo-d-leverage')) $('mo-d-leverage').value = btn.dataset.moLev;
                updateLocalMetrics();
                scheduleServerPreview(160);
            });
        });
        document.querySelectorAll('[data-mo-margin]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if ($('mo-d-margin-input')) $('mo-d-margin-input').value = btn.dataset.moMargin;
                updateLocalMetrics();
                scheduleServerPreview(160);
            });
        });
        document.querySelectorAll('[data-mo-risk]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if ($('mo-d-risk-input')) $('mo-d-risk-input').value = btn.dataset.moRisk;
                updateLocalMetrics();
                scheduleServerPreview(160);
            });
        });
        document.querySelectorAll('[data-mo-sl-pct]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!hasDirection()) {
                    setStatus(t('请先手动选择做多或做空方向'), 'warn', '请先手动选择做多或做空方向');
                    return;
                }
                const m = getCurrentMetrics();
                if (!(m.entryPrice > 0)) return;
                const pct = Number(btn.dataset.moSlPct) / 100;
                const sl = state.side === 'long' ? m.entryPrice * (1 - pct) : m.entryPrice * (1 + pct);
                if ($('mo-d-sl-input')) $('mo-d-sl-input').value = sl.toFixed(priceDigits(m.entryPrice));
                updateLocalMetrics();
                scheduleServerPreview(160);
            });
        });
        document.querySelectorAll('[data-mo-tp-r]').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!hasDirection()) {
                    setStatus(t('请先手动选择做多或做空方向'), 'warn', '请先手动选择做多或做空方向');
                    return;
                }
                const m = getCurrentMetrics();
                if (!(m.entryPrice > 0)) return;
                const rDist = m.stopLoss && m.slValid ? Math.abs(m.entryPrice - m.stopLoss) : m.entryPrice * 0.02;
                const mult = Number(btn.dataset.moTpR);
                const tp = state.side === 'long' ? m.entryPrice + rDist * mult : m.entryPrice - rDist * mult;
                if (tp > 0 && $('mo-d-tp-input')) {
                    $('mo-d-tp-input').value = tp.toFixed(priceDigits(m.entryPrice));
                    updateLocalMetrics();
                    scheduleServerPreview(160);
                }
            });
        });
        $('mo-d-clear-tp')?.addEventListener('click', () => {
            if ($('mo-d-tp-input')) $('mo-d-tp-input').value = '';
            updateLocalMetrics();
            scheduleServerPreview(160);
        });

        // 输入联动
        ['mo-d-entry-input', 'mo-d-sl-input', 'mo-d-tp-input', 'mo-d-margin-input', 'mo-d-risk-input', 'mo-d-leverage', 'mo-d-ttl'].forEach((id) => {
            $(id)?.addEventListener('input', () => {
                updateLocalMetrics();
                scheduleServerPreview(280);
            });
        });

        // 跳转已有持仓管理
        $('mo-d-jump-manage')?.addEventListener('click', () => {
            const existing = state.existingPosition;
            close();
            if (existing) window.PositionOpsDrawer?.openPosition?.(existing, 'add');
        });

        // 图上画单点选
        document.querySelectorAll('[data-mo-pick]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const k = btn.dataset.moPick;
                setPickMode(state.pickTarget === k ? null : k);
            });
        });
        $('mo-d-chart-draw-btn')?.addEventListener('click', () => {
            setPickMode(state.executionType === 'limit' ? 'entry' : 'sl');
        });

        // 悬浮开仓条控件
        document.querySelectorAll('[data-mo-fp-target]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const k = btn.dataset.moFpTarget;
                if (k && k !== state.pickTarget) setPickMode(k);
            });
        });
        $('mo-fp-magnet-btn')?.addEventListener('click', () => {
            state.pickMagnet = !state.pickMagnet;
            try { localStorage.setItem(MAGNET_PREF_KEY, state.pickMagnet ? '1' : '0'); } catch {}
            getChartHost().setPickerMagnet?.(state.pickMagnet);
            if (!state.pickMagnet) state.pickSnapped = null;
            renderFloatingBar({ syncInput: false });
        });
        $('mo-fp-step-down')?.addEventListener('click', (e) => nudgeActivePick(-1, Boolean(e.shiftKey)));
        $('mo-fp-step-up')?.addEventListener('click', (e) => nudgeActivePick(1, Boolean(e.shiftKey)));
        $('mo-fp-input')?.addEventListener('input', (e) => {
            const val = Number(e.target.value);
            if (state.pickTarget && Number.isFinite(val) && val > 0) {
                applyPickedLine(state.pickTarget, val, { snapped: null, syncFloatInput: false });
            }
        });
        $('mo-fp-submit')?.addEventListener('click', () => void submitManualOpen());
        $('mo-fp-back')?.addEventListener('click', () => setPickMode(null));
        $('mo-fp-cancel')?.addEventListener('click', () => setPickMode(null));

        // 抽屉提交与二次确认弹窗
        $('mo-d-submit-btn')?.addEventListener('click', () => void submitManualOpen());
        $('mo-confirm-cancel')?.addEventListener('click', () => closeConfirmModal(false));
        $('mo-confirm-ok')?.addEventListener('click', () => closeConfirmModal(true));

        // 持仓页/美股页快捷手动开仓入口按钮（自动识别加密或美股合约）
        $('portfolio-manual-open-btn')?.addEventListener('click', () => {
            const sym = window.monitor?.tradeChart?.symbol || $('trade-chart-symbol')?.value || 'BTC';
            const isEq = Boolean(window.monitor?.isUsEquityTradeSymbol?.(sym));
            const cleanBase = String(sym || '').replace(/[_-]?USDT$/i, '').toUpperCase();
            open({
                symbol: isEq ? `${cleanBase}USDT` : sym,
                isEquity: isEq,
                chartHostKind: 'portfolio',
            });
        });

        const syncPlaceholders = () => {
            const map = {
                'mo-d-entry-input': '输入挂单价',
                'mo-d-sl-input': '输入止损价',
                'mo-d-tp-input': '输入止盈价（可留空）',
            };
            for (const [id, key] of Object.entries(map)) {
                const el = $(id);
                if (el) el.placeholder = t(key);
            }
        };
        syncPlaceholders();

        document.addEventListener('quant:locale', () => {
            syncPlaceholders();
            if (state.open) {
                if (state.statusKey) setStatus(t(state.statusKey), state.statusTone, state.statusKey);
                syncModeUi();
                updateLocalMetrics();
                window.QuantI18n?.apply?.($('manual-open-drawer'));
                if (state.pickTarget) {
                    renderFloatingBar({ syncInput: false });
                    window.QuantI18n?.apply?.($('manual-open-floating-bar'));
                }
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.ManualOpenDrawer = {
        open,
        close,
        syncLivePrice,
        setPickMode,
        getState: () => ({ ...state }),
    };
})();
