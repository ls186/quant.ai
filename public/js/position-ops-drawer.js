/**
 * 统一仓位人工操作抽屉 + 高危确认弹窗 + 活动挂单改价/撤单管理
 * 覆盖：加密（4H双引擎 / 15m量化 / AI组合） + 美股永续仓位与挂单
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
        position: null,
        isEquity: false,
        activeTab: 'protection',
        busy: false,
        pickTarget: null, // 'sl' | 'tp' | 'reduceLimit' | 'addLimit'
        pickMagnet: loadMagnetPref(),
        pickDraftBackup: null, // 进入选价/直拖前的草稿快照，取消时无损恢复
        pickOriginPrice: null, // 初始原价（用于展示 原价 -> 新价）
        pickSnapped: null,
        directDragWithoutDrawer: false,
        reduceMode: 'market',
        addMode: 'market',
        addPreviewTimer: null,
        lastAddPreview: null,
        countdownTimer: null,
        liveSyncTimer: null,
        lastPolledPrice: null,
        lastPolledPnl: null,
        highRiskResolver: null,
        modifyOrder: null,
    };

    function normalizeBaseSym(raw) {
        return String(raw || '').trim().toUpperCase().replace(/[_-]?USDT$/i, '');
    }

    function genIdempotencyKey(prefix) {
        return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    function fmtQty(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '--';
        return Number(n.toFixed(8)).toString();
    }

    function fmtPrice(v, isEquity = state.isEquity) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '--';
        return n.toFixed(priceDigits(n, isEquity));
    }

    function priceDigits(v, isEquity = state.isEquity) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return isEquity ? 2 : 4;
        if (isEquity) {
            if (n >= 10) return 2;
            return 4;
        }
        if (n >= 1000) return 2;
        if (n >= 10) return 3;
        if (n >= 1) return 4;
        return 5;
    }

    function fmtBeijingTime(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '--';
        try {
            return new Date(n).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
            });
        } catch {
            return new Date(n).toISOString();
        }
    }

    function msToBeijingInputValue(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '';
        const bj = new Date(n + 8 * 3600 * 1000);
        const pad = (x) => String(x).padStart(2, '0');
        return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())}T${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
    }

    function beijingInputValueToMs(val) {
        if (!val || typeof val !== 'string') return NaN;
        const m = val.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
        if (!m) return NaN;
        return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) - 8, Number(m[5]), 0, 0);
    }

    function fmtCountdown(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '--';
        const diff = n - Date.now();
        if (diff <= 0) return t('即将到期');
        const totalMin = Math.floor(diff / 60000);
        const d = Math.floor(totalMin / 1440);
        const h = Math.floor((totalMin % 1440) / 60);
        const m = totalMin % 60;
        if (d > 0) return `${d}d ${h}h ${m}m`;
        if (h > 0) return `${h}h ${m}m`;
        return `${m}m`;
    }

    function showToast(title, msg, type = 'info') {
        if (window.monitor && typeof window.monitor.showToast === 'function') {
            window.monitor.showToast(title, msg, type);
        } else {
            console.log(`[${type}] ${title}: ${msg}`);
        }
    }

    function setStatus(text, tone = '') {
        const box = $('pos-ops-status');
        if (!box) return;
        if (!text) {
            box.hidden = true;
            box.textContent = '';
            box.className = 'pos-ops-status-msg';
            return;
        }
        box.hidden = false;
        box.textContent = text;
        box.className = `pos-ops-status-msg${tone ? ' is-' + tone : ''}`;
    }

    function isWriteLocked() {
        const loggedIn = window.monitor ? Boolean(window.monitor.isLoggedIn) : !document.body.hasAttribute('data-auth-locked');
        const readonly = document.body.hasAttribute('data-readonly-mode');
        return !loggedIn || readonly;
    }

    function getAuthHeaders(extra = {}) {
        let base = {};
        try {
            if (window.monitor && typeof window.monitor.getAuthHeaders === 'function') {
                base = { ...(window.monitor.getAuthHeaders() || {}) };
            }
        } catch {}
        if (!base.Authorization && !base.authorization) {
            let token = '';
            try {
                token = (window.monitor && window.monitor.authToken)
                    || sessionStorage.getItem('auth_token')
                    || localStorage.getItem('auth_token')
                    || '';
            } catch {}
            if (token) base.Authorization = `Bearer ${token}`;
        }
        return { ...base, ...extra };
    }

    async function runGuarded(opts, fn) {
        if (window.QuantUI?.ActionGuard?.run) {
            return window.QuantUI.ActionGuard.run(opts, fn);
        }
        const value = await fn();
        return { skipped: false, value };
    }

    async function apiFetch(url, options = {}) {
        const headers = getAuthHeaders({
            'Content-Type': 'application/json',
            ...(options.headers || {}),
        });
        const res = await fetch(url, {
            credentials: 'same-origin',
            ...options,
            headers,
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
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
            if (window.UsEquityPerp && typeof window.UsEquityPerp.refresh === 'function') {
                await window.UsEquityPerp.refresh().catch(() => {});
            }
            if (window.DashboardOverview && typeof window.DashboardOverview.refresh === 'function') {
                await window.DashboardOverview.refresh().catch(() => {});
            }
        } catch {}
    }

    // ---- 高危确认弹窗 ----
    function openHighRiskModal({ title, message, warnings = [] }) {
        return new Promise((resolve) => {
            state.highRiskResolver = resolve;
            const modal = $('pos-ops-high-risk-modal');
            if (!modal) return resolve(false);
            const titleEl = $('pos-ops-hr-title');
            const descEl = $('pos-ops-hr-desc');
            const listEl = $('pos-ops-hr-list');
            const checkEl = $('pos-ops-hr-check');
            const confirmBtn = $('pos-ops-hr-confirm');

            if (titleEl) titleEl.textContent = title || t('高危仓位操作确认');
            if (descEl) descEl.textContent = message || t('该操作将扩大风险或解除保护，请再次确认。');
            if (listEl) {
                if (Array.isArray(warnings) && warnings.length) {
                    listEl.hidden = false;
                    listEl.innerHTML = warnings.map((w) => `<li>${esc(w)}</li>`).join('');
                } else {
                    listEl.hidden = true;
                    listEl.innerHTML = '';
                }
            }
            if (checkEl) checkEl.checked = false;
            if (confirmBtn) confirmBtn.disabled = true;
            modal.classList.add('is-open');
            modal.setAttribute('aria-hidden', 'false');
        });
    }

    function closeHighRiskModal(accepted) {
        const modal = $('pos-ops-high-risk-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
        const resolver = state.highRiskResolver;
        state.highRiskResolver = null;
        if (resolver) resolver(Boolean(accepted));
    }

    // ---- K线预览虚线与点图取价联动（按当前可见图表宿主自动路由：持仓页主图 & 美股页图表均 100% 支持） ----
    function normalizeBaseSym(raw) {
        return String(raw || '').trim().toUpperCase().replace(/[_-]?USDT$/i, '');
    }

    function isElementVisible(el) {
        return Boolean(el && el.offsetParent !== null && el.clientWidth > 20 && el.clientHeight > 20);
    }

    function isWideDockedLayout() {
        return typeof window !== 'undefined' && window.innerWidth >= 1280;
    }

    function priceStepFor(refPrice) {
        const n = Math.abs(Number(refPrice || 0));
        if (!Number.isFinite(n) || n <= 0) return 0.01;
        if (n >= 10000) return 1;
        if (n >= 1000) return 0.5;
        if (n >= 100) return 0.05;
        if (n >= 10) return 0.01;
        if (n >= 1) return 0.001;
        if (n >= 0.01) return 0.0001;
        return 0.00001;
    }

    function getPickInputElement(target) {
        if (target === 'sl') return $('pos-ops-sl-input');
        if (target === 'tp') return $('pos-ops-tp-input');
        if (target === 'reduceLimit') return $('pos-ops-reduce-limit-input');
        if (target === 'addLimit') return $('pos-ops-add-limit-input');
        return null;
    }

    function getActiveChartHost() {
        const eqTabActive = $('tab-tokenized-equities')?.classList.contains('active') === true;
        const eqCanvas = $('equity-kline-canvas');
        if (eqTabActive && isElementVisible(eqCanvas) && window.UsEquityPerp && typeof window.UsEquityPerp.setPositionOpsPricePicker === 'function') {
            return {
                kind: 'equity',
                setPreviewLines: (spec) => window.UsEquityPerp.setPositionOpsPreviewLines?.(spec),
                setPricePicker: (cb, hoverCb, opts) => window.UsEquityPerp.setPositionOpsPricePicker?.(cb, hoverCb, opts),
                setPickerMagnet: (en) => window.UsEquityPerp.setPositionOpsPickerMagnet?.(en),
                chartEl: eqCanvas,
            };
        }
        return {
            kind: 'portfolio',
            setPreviewLines: (spec) => window.monitor?.setPositionOpsPreviewLines?.(spec),
            setPricePicker: (cb, hoverCb, opts) => window.monitor?.setPositionOpsPricePicker?.(cb, hoverCb, opts),
            setPickerMagnet: (en) => window.monitor?.setPositionOpsPickerMagnet?.(en),
            chartEl: $('trade-kline-chart'),
        };
    }

    function syncChartPreviewLines() {
        if ((!state.open && !state.pickTarget) || !state.position) {
            window.monitor?.setPositionOpsPreviewLines?.(null);
            window.UsEquityPerp?.setPositionOpsPreviewLines?.(null);
            return;
        }
        const p = state.position;
        const sl = Number($('pos-ops-sl-input')?.value || 0);
        const tp = Number($('pos-ops-tp-input')?.value || 0);
        const limInput = state.pickTarget === 'reduceLimit'
            ? $('pos-ops-reduce-limit-input')
            : (state.pickTarget === 'addLimit' ? $('pos-ops-add-limit-input') : null);
        const lim = Number(limInput?.value || 0);

        const slDiff = Number.isFinite(sl) && sl > 0 && (state.pickTarget === 'sl' || !p.stopLoss || Math.abs(sl - p.stopLoss) > 1e-8);
        const tpDiff = Number.isFinite(tp) && tp > 0 && (state.pickTarget === 'tp' || !p.takeProfit || Math.abs(tp - p.takeProfit) > 1e-8);
        const limActive = Number.isFinite(lim) && lim > 0 && (state.pickTarget === 'reduceLimit' || state.pickTarget === 'addLimit');

        const spec = {
            symbol: p.symbol,
            stopLoss: slDiff ? sl : null,
            takeProfit: tpDiff ? tp : null,
            limitPrice: limActive ? lim : null,
            limitLabel: state.pickTarget === 'reduceLimit' ? t('待选平仓价') : (state.pickTarget === 'addLimit' ? t('待选加仓价') : null),
            activeTarget: state.pickTarget || null,
        };
        const host = getActiveChartHost();
        if (host.kind === 'equity') {
            window.monitor?.setPositionOpsPreviewLines?.(null);
            host.setPreviewLines(spec);
        } else {
            window.UsEquityPerp?.setPositionOpsPreviewLines?.(null);
            host.setPreviewLines(spec);
        }
    }

    function setFloatingPickError(msg) {
        const el = $('pos-ops-float-pick-error');
        if (!el) return;
        if (!msg) {
            el.hidden = true;
            el.textContent = '';
            return;
        }
        el.hidden = false;
        el.textContent = msg;
    }

    function syncPickLayoutClasses() {
        const drawer = $('pos-ops-drawer');
        const backdrop = $('pos-ops-backdrop');
        const floatBar = $('pos-ops-floating-pick-bar');
        const picking = Boolean(state.pickTarget);
        const wideDocked = isWideDockedLayout();
        // PC 宽屏并排停靠时不隐藏抽屉，主内容平滑让出右侧 430px，左图右抽屉 100% 完整联动；窄屏收起抽屉露出全屏 K 线
        const shouldHideDrawer = picking && state.open && !wideDocked;
        const shouldDockPush = state.open && wideDocked;
        const prevDocked = document.body.classList.contains('pos-ops-docked-open');
        document.body.classList.toggle('pos-ops-docked-open', shouldDockPush);
        if (drawer) drawer.classList.toggle('is-picking-hidden', shouldHideDrawer);
        if (backdrop) backdrop.classList.toggle('is-picking', picking || wideDocked);
        if (floatBar) {
            floatBar.classList.toggle('is-docked-offset', picking && state.open && wideDocked);
        }
        if (prevDocked !== shouldDockPush) {
            requestAnimationFrame(() => {
                window.dispatchEvent(new Event('resize'));
                window.UsEquityPerp?.resizeChart?.();
            });
        }
    }

    function applyPickedValue(target, rawPrice, opts = {}) {
        const price = Number(rawPrice);
        if (!Number.isFinite(price) || price <= 0) return null;
        const input = getPickInputElement(target);
        const d = priceDigits(state.position?.currentPrice || price);
        const formatted = price.toFixed(d);
        if (input) input.value = formatted;
        if (target === 'sl' || target === 'tp') {
            updateProtectionMetrics();
        } else if (target === 'reduceLimit') {
            updateReducePreview();
            syncChartPreviewLines();
        } else if (target === 'addLimit') {
            scheduleAddPreview(50);
            syncChartPreviewLines();
        }
        if (opts.snapped !== undefined) {
            state.pickSnapped = opts.snapped;
        }
        setFloatingPickError('');
        renderFloatingPickBar({ syncInput: opts.syncFloatInput !== false });
        return formatted;
    }

    function renderFloatingPickBar(opts = {}) {
        const target = state.pickTarget;
        const floatBar = $('pos-ops-floating-pick-bar');
        if (!floatBar) return;
        if (!target || !state.position) {
            floatBar.hidden = true;
            return;
        }
        floatBar.hidden = false;
        const p = state.position;
        const isProtectionTarget = target === 'sl' || target === 'tp';

        const symEl = $('pos-ops-float-pick-symbol');
        if (symEl) {
            const sideTxt = p.side === 'long' ? t('多') : t('空');
            symEl.textContent = `${p.symbol} · ${sideTxt} ${p.leverage}x`;
            symEl.className = `pos-ops-fp-symbol mono ${p.side === 'long' ? 'is-long' : 'is-short'}`;
        }

        const labelEl = $('pos-ops-float-pick-label');
        const labelMap = {
            sl: t('点图或拖动虚线精调止损'),
            tp: t('点图或拖动虚线精调止盈'),
            reduceLimit: t('点图或拖动虚线精调平仓限价'),
            addLimit: t('点图或拖动虚线精调加仓限价'),
        };
        if (labelEl) labelEl.textContent = labelMap[target] || t('点图或拖动虚线精调价格');

        const snapEl = $('pos-ops-float-pick-snap');
        if (snapEl) {
            if (state.pickSnapped?.label) {
                snapEl.hidden = false;
                snapEl.textContent = state.pickSnapped.label;
            } else {
                snapEl.hidden = true;
                snapEl.textContent = '';
            }
        }

        const targetGroup = $('pos-ops-float-target-group');
        if (targetGroup) {
            targetGroup.hidden = !isProtectionTarget;
            targetGroup.querySelectorAll('[data-float-pick-target]').forEach((btn) => {
                const active = btn.dataset.floatPickTarget === target;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
            });
        }

        const magBtn = $('pos-ops-float-magnet-btn');
        if (magBtn) {
            magBtn.classList.toggle('is-active', Boolean(state.pickMagnet));
            magBtn.setAttribute('aria-pressed', String(Boolean(state.pickMagnet)));
        }

        const srcInput = getPickInputElement(target);
        const curVal = Number(srcInput?.value || 0);
        const d = priceDigits(p.currentPrice || p.entryPrice || curVal || 1);
        const floatInput = $('pos-ops-float-pick-input');
        if (floatInput && opts.syncInput !== false) {
            floatInput.value = Number.isFinite(curVal) && curVal > 0 ? curVal.toFixed(d) : '';
            floatInput.placeholder = t('点击K线或输入价格');
        }

        const hoverPriceEl = $('pos-ops-float-pick-price');
        if (hoverPriceEl && opts.hoverPrice === undefined) {
            if (Number.isFinite(curVal) && curVal > 0) {
                if (state.pickOriginPrice && Math.abs(curVal - state.pickOriginPrice) > 1e-8) {
                    hoverPriceEl.textContent = `$${state.pickOriginPrice.toFixed(d)} → $${curVal.toFixed(d)}`;
                } else {
                    hoverPriceEl.textContent = `$${curVal.toFixed(d)}`;
                }
            } else {
                hoverPriceEl.textContent = '--';
            }
        }

        const metricsEl = $('pos-ops-float-pick-metrics');
        if (metricsEl) {
            const cur = p.currentPrice || p.entryPrice;
            const dir = p.side === 'long' ? 1 : -1;
            const parts = [];
            let tone = '';
            if (Number.isFinite(curVal) && curVal > 0) {
                if (cur > 0) {
                    const distPct = ((curVal - cur) / cur) * 100;
                    parts.push(`${t('距现价')} ${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%`);
                }
                if (target === 'sl') {
                    const diffPnl = (curVal - p.entryPrice) * p.quantity * dir;
                    const isProfitLock = diffPnl > 0;
                    parts.push(isProfitLock
                        ? `${t('锁利')} +$${diffPnl.toFixed(2)}`
                        : `${t('预计风险')} -$${Math.abs(diffPnl).toFixed(2)}`);
                    const isWidening = p.stopLoss && (p.side === 'long' ? curVal < p.stopLoss - 1e-8 : curVal > p.stopLoss + 1e-8);
                    if (isWidening) {
                        parts.push(t('放宽止损'));
                        tone = 'is-warn';
                    } else if (isProfitLock) {
                        tone = 'is-up';
                    }
                } else if (target === 'tp') {
                    const estProfit = (curVal - p.entryPrice) * p.quantity * dir;
                    parts.push(`${t('目标')} ${estProfit >= 0 ? '+' : '-'}$${Math.abs(estProfit).toFixed(2)}`);
                    const sl = Number($('pos-ops-sl-input')?.value || p.stopLoss || 0);
                    if (sl > 0 && Math.abs(p.entryPrice - sl) > 0) {
                        const rr = Math.abs(curVal - p.entryPrice) / Math.abs(p.entryPrice - sl);
                        parts.push(`${rr.toFixed(2)}R`);
                    }
                    tone = estProfit >= 0 ? 'is-up' : 'is-warn';
                } else if (target === 'reduceLimit') {
                    const customQty = Number($('pos-ops-reduce-qty')?.value || 0);
                    const pct = Math.max(1, Math.min(100, Number($('pos-ops-reduce-pct')?.value || 100)));
                    const estQty = customQty > 0 ? Math.min(p.quantity, customQty) : p.quantity * (pct / 100);
                    const estPnl = (curVal - p.entryPrice) * estQty * dir;
                    parts.push(`${t('预计盈亏')} ${estPnl >= 0 ? '+' : '-'}$${Math.abs(estPnl).toFixed(2)}`);
                    tone = estPnl >= 0 ? 'is-up' : 'is-warn';
                }
            } else {
                parts.push(t('点击K线落线，或按住线上下拖动微调'));
            }
            metricsEl.textContent = parts.join(' · ');
            metricsEl.className = `pos-ops-fp-metrics${tone ? ' ' + tone : ''}`;
        }

        const saveBtn = $('pos-ops-float-pick-save');
        if (saveBtn) {
            saveBtn.hidden = !isProtectionTarget || isWriteLocked();
            saveBtn.disabled = state.busy;
        }
        const applyBtn = $('pos-ops-float-pick-apply');
        if (applyBtn) {
            if (state.directDragWithoutDrawer) {
                applyBtn.textContent = t('打开抽屉');
            } else if (!isProtectionTarget) {
                applyBtn.textContent = t('确认回填');
            } else if (isWideDockedLayout()) {
                applyBtn.textContent = t('完成选价');
            } else {
                applyBtn.textContent = t('回到抽屉');
            }
        }

        // 同步抽屉内点图取价按钮激活态
        document.querySelectorAll('[data-pos-pick-price]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.dataset.posPickPrice === target);
        });
        syncPickLayoutClasses();
    }

    function nudgePickedPrice(direction, fast = false) {
        const target = state.pickTarget;
        if (!target || !state.position) return;
        const input = getPickInputElement(target);
        const base = Number(input?.value || 0) || state.position.currentPrice || state.position.entryPrice;
        if (!Number.isFinite(base) || base <= 0) return;
        const step = priceStepFor(base) * (fast ? 10 : 1);
        const next = Math.max(step, base + direction * step);
        state.pickSnapped = null;
        applyPickedValue(target, next, { snapped: null });
    }

    function restorePickDraft() {
        const snap = state.pickDraftBackup;
        if (!snap) return;
        if ($('pos-ops-sl-input')) $('pos-ops-sl-input').value = snap.sl;
        if ($('pos-ops-tp-input')) $('pos-ops-tp-input').value = snap.tp;
        if ($('pos-ops-reduce-limit-input')) $('pos-ops-reduce-limit-input').value = snap.reduceLimit;
        if ($('pos-ops-add-limit-input')) $('pos-ops-add-limit-input').value = snap.addLimit;
        if (state.position) {
            updateProtectionMetrics();
            updateReducePreview();
            if (state.activeTab === 'add') scheduleAddPreview(40);
        }
    }

    function setPickMode(target, opts = {}) {
        const prevTarget = state.pickTarget;
        if (!target) {
            if (opts.restoreDraft) {
                restorePickDraft();
            }
            state.pickTarget = null;
            state.pickDraftBackup = null;
            state.pickOriginPrice = null;
            state.pickSnapped = null;
            setFloatingPickError('');
            const banner = $('pos-ops-pick-banner');
            const floatBar = $('pos-ops-floating-pick-bar');
            if (banner) banner.hidden = true;
            if (floatBar) floatBar.hidden = true;
            window.monitor?.setPositionOpsPricePicker?.(null, null);
            window.UsEquityPerp?.setPositionOpsPricePicker?.(null, null);
            document.querySelectorAll('[data-pos-pick-price]').forEach((btn) => btn.classList.remove('is-active'));
            if (state.directDragWithoutDrawer && !opts.keepPositionForDrawer) {
                state.directDragWithoutDrawer = false;
                state.position = null;
            }
            syncPickLayoutClasses();
            syncChartPreviewLines();
            return;
        }

        // 首次进入选价会话时拍摄草稿快照，支持同屏切 SL/TP 后一键取消无损恢复
        if (!prevTarget) {
            state.pickDraftBackup = {
                sl: $('pos-ops-sl-input')?.value ?? '',
                tp: $('pos-ops-tp-input')?.value ?? '',
                reduceLimit: $('pos-ops-reduce-limit-input')?.value ?? '',
                addLimit: $('pos-ops-add-limit-input')?.value ?? '',
            };
        }
        state.pickTarget = target;
        state.pickSnapped = null;
        if (opts.originPrice !== undefined) {
            state.pickOriginPrice = Number(opts.originPrice) > 0 ? Number(opts.originPrice) : null;
        } else {
            const p = state.position;
            const orig = target === 'sl'
                ? p?.stopLoss
                : (target === 'tp' ? p?.takeProfit : Number(getPickInputElement(target)?.value || 0));
            state.pickOriginPrice = Number(orig) > 0 ? Number(orig) : null;
        }
        setFloatingPickError('');

        const banner = $('pos-ops-pick-banner');
        const label = $('pos-ops-pick-label');
        if (banner) banner.hidden = false;
        const map = {
            sl: t('点图或拖动图上虚线精调「止损价」（可平移/缩放 K 线）'),
            tp: t('点图或拖动图上虚线精调「止盈价」（可平移/缩放 K 线）'),
            reduceLimit: t('点图或拖动图上虚线精调「限价平仓价」'),
            addLimit: t('点图或拖动图上虚线精调「限价加仓价」'),
        };
        if (label) label.textContent = map[target] || t('请在 K 线图上点击或拖动虚线精调价格');

        const host = getActiveChartHost();
        if (host.kind === 'equity') {
            window.monitor?.setPositionOpsPricePicker?.(null, null);
        } else {
            window.UsEquityPerp?.setPositionOpsPricePicker?.(null, null);
        }

        // 进入点图取价时自动对齐当前可见图表的标的，防止点到其他币种价格
        if (!opts.fromDirectDrag && state.position?.symbol) {
            const wantBase = normalizeBaseSym(state.position.symbol);
            if (host.kind === 'portfolio' && window.monitor) {
                const curBase = normalizeBaseSym(window.monitor.tradeChart?.symbol);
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
                if (wantBase && curBase !== wantBase) {
                    window.UsEquityPerp.focusSymbol?.(`${wantBase}USDT`);
                }
            }
        }

        if (!prevTarget && !opts.fromDirectDrag && !isWideDockedLayout() && host.chartEl) {
            host.chartEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        host.setPricePicker(
            (price, meta) => {
                if (!Number.isFinite(price) || price <= 0 || !state.pickTarget) return;
                applyPickedValue(state.pickTarget, price, { snapped: meta?.snapped || null });
            },
            (hoverPrice, meta) => {
                if (hoverPrice === null || hoverPrice === undefined) {
                    renderFloatingPickBar({ syncInput: false });
                    return;
                }
                const floatPrice = $('pos-ops-float-pick-price');
                if (floatPrice && Number.isFinite(hoverPrice) && hoverPrice > 0) {
                    const d = priceDigits(state.position?.currentPrice || hoverPrice);
                    const snapTag = meta?.snapped?.label ? ` · ${meta.snapped.label}` : '';
                    floatPrice.textContent = `$${hoverPrice.toFixed(d)}${snapTag}`;
                }
            },
            {
                keepOpen: true,
                magnet: state.pickMagnet,
                onDragPreview: (kind, price, meta) => {
                    const mapped = kind === 'limit'
                        ? (state.pickTarget === 'addLimit' ? 'addLimit' : 'reduceLimit')
                        : kind;
                    if ((mapped === 'sl' || mapped === 'tp') && state.pickTarget !== mapped) {
                        state.pickTarget = mapped;
                        const orig = mapped === 'sl' ? state.position?.stopLoss : state.position?.takeProfit;
                        state.pickOriginPrice = Number(orig) > 0 ? Number(orig) : null;
                    }
                    applyPickedValue(mapped, price, { snapped: meta?.snapped || null });
                },
                onDragPreviewEnd: (kind, price, meta) => {
                    if (meta?.cancelled) return;
                    const mapped = kind === 'limit'
                        ? (state.pickTarget === 'addLimit' ? 'addLimit' : 'reduceLimit')
                        : kind;
                    applyPickedValue(mapped, price, { snapped: meta?.snapped || null });
                },
            },
        );

        syncChartPreviewLines();
        renderFloatingPickBar();
        window.QuantI18n?.apply?.($('pos-ops-floating-pick-bar'));
    }

    /**
     * 方案 4：用户在 K 线图上直接按住已有 SL / TP 线（或预览线）上下拖动时的统一入口
     */
    function handleChartDirectDrag(evt) {
        if (!evt || !evt.position || isWriteLocked()) return;
        const kind = evt.kind === 'tp' ? 'tp' : (evt.kind === 'sl' ? 'sl' : null);
        if (!kind) return;

        if (evt.phase === 'start') {
            const norm = normalizePosition(evt.position);
            if (!norm || !norm.id) return;
            const sameOpen = state.open && state.position && state.position.id === norm.id;
            if (!sameOpen) {
                state.position = norm;
                state.isEquity = norm.isEquity;
                state.directDragWithoutDrawer = !state.open;
                const d = priceDigits(norm.currentPrice || norm.entryPrice);
                if ($('pos-ops-sl-input')) $('pos-ops-sl-input').value = norm.stopLoss ? norm.stopLoss.toFixed(d) : '';
                if ($('pos-ops-tp-input')) $('pos-ops-tp-input').value = norm.takeProfit ? norm.takeProfit.toFixed(d) : '';
                if ($('pos-ops-pause-auto')) $('pos-ops-pause-auto').checked = Boolean(norm.pauseAutoManage);
            }
            setPickMode(kind, { fromDirectDrag: true, originPrice: evt.oldPrice });
            return;
        }

        if (evt.phase === 'move') {
            if (!state.position) return;
            if (!state.pickTarget) {
                setPickMode(kind, { fromDirectDrag: true, originPrice: evt.oldPrice });
            } else if (state.pickTarget !== kind) {
                state.pickTarget = kind;
                state.pickOriginPrice = Number(evt.oldPrice) > 0 ? Number(evt.oldPrice) : null;
            }
            applyPickedValue(kind, evt.price, { snapped: evt.snapped || null });
            return;
        }

        if (evt.phase === 'end') {
            if (!state.position) return;
            applyPickedValue(kind, evt.price, { snapped: evt.snapped || null });
            return;
        }

        if (evt.phase === 'cancel') {
            setPickMode(null, { restoreDraft: true });
        }
    }

    // ---- 规范化不同来源的持仓对象 ----
    function normalizePosition(raw) {
        if (!raw) return null;
        const isEquity =
            raw.assetClass === 'us_equity' ||
            raw.assetClass === 'tokenized_equity_derivative' ||
            Boolean(raw.equityPositionId) ||
            Boolean(raw.positionId && !raw.positionUid && !raw.position_uid);
        const id = isEquity
            ? String(raw.equityPositionId || raw.positionId || raw.positionUid || '')
            : String(raw.positionUid || raw.position_uid || raw.positionId || '');
        const entryPrice = Number(raw.entryPrice || 0);
        const currentPrice = Number(raw.currentPrice || raw.markPrice || entryPrice || 0);
        const stopLoss = Number(raw.stopLoss || 0) > 0 ? Number(raw.stopLoss) : null;
        const takeProfit = Number(raw.profitTarget ?? raw.takeProfit ?? 0) > 0
            ? Number(raw.profitTarget ?? raw.takeProfit)
            : null;
        const marginUsdt = Number(raw.openValue ?? raw.marginUsdt ?? 0);
        const manualTo = (raw.metadata && raw.metadata.manualTimeoutOverride) || {};
        const openedAtMs = Date.parse(String(raw.openedAt || '')) || 0;
        const maxHoldHrs = Number(raw.maxHoldingHours || 0);
        let expiresAtMs = Number(raw.expiresAtMs || manualTo.expiresAtMs || 0) || null;
        if (!expiresAtMs && !raw.disableAutoTimeout && !manualTo.disableAutoTimeout && openedAtMs > 0 && maxHoldHrs > 0) {
            expiresAtMs = openedAtMs + maxHoldHrs * 3600000;
        }
        return {
            raw,
            isEquity,
            id,
            symbol: String(raw.symbol || '').toUpperCase(),
            side: String(raw.side || 'long').toLowerCase() === 'short' ? 'short' : 'long',
            quantity: Math.abs(Number(raw.quantity || 0)),
            entryPrice,
            currentPrice,
            leverage: Math.max(1, Number(raw.leverage || 1)),
            marginUsdt,
            unrealizedPnl: Number(raw.unrealizedPnl || 0),
            stopLoss,
            takeProfit,
            openedAt: raw.openedAt || '',
            openedAtMs,
            expiresAtMs,
            disableAutoTimeout: Boolean(raw.disableAutoTimeout ?? manualTo.disableAutoTimeout),
            pauseAutoManage: Boolean(raw.pauseAutoManage ?? manualTo.pauseAutoManage ?? raw.metadata?.manualProtection?.pauseAutoManage),
            allowOvernight: Boolean(raw.allowOvernight ?? manualTo.allowOvernight),
            strategy: String(raw.openedStrategy || raw.metadata?.strategy || raw.source || '--'),
            nativeStopOrderId: raw.nativeStopOrderId || null,
            exchangeStopPrice: Number(raw.exchangeStopPrice ?? raw.metadata?.exchangeStopPrice ?? 0) > 0
                ? Number(raw.exchangeStopPrice ?? raw.metadata?.exchangeStopPrice)
                : null,
            nativeTpOrderId: raw.nativeTpOrderId || raw.metadata?.nativeTpOrderId || null,
            exchangeTpPrice: Number(raw.exchangeTpPrice ?? raw.metadata?.exchangeTpPrice ?? 0) > 0
                ? Number(raw.exchangeTpPrice ?? raw.metadata?.exchangeTpPrice)
                : null,
        };
    }

    function formatStrategyLabel(raw) {
        const key = String(raw || '').trim();
        if (!key || key === '--') return t('未知策略');
        if (key.startsWith('multi_quant:')) return t('15m 多策略量化');
        const map = {
            midterm_4h_ema20_gtx: '4H 趋势回踩 (EMA20)',
            midterm_4h_keltner_trail: '4H 通道突破 (Keltner)',
            midterm_4h_trend: '4H 中长线引擎',
            midterm_4h: '4H 中长线引擎',
            portfolio: 'AI 组合决策',
            ai_portfolio: 'AI 组合决策',
            llm: 'AI 自主决策',
            llm_resting_limit: '中长线被动限价',
            llm_resting: '中长线被动限价',
            orb_30m_regular: '美股开盘突破 (ORB 30m)',
            us_equity_perp: '美股永续策略',
            us_equity_resting_gtx: '美股被动限价 (GTX)',
            us_equity: '美股永续策略',
            dashboard_manual: '手动开仓',
            dashboard_manual_add: '手动加仓',
            dashboard_manual_limit_add: '手动限价加仓',
            exchange_manual: '交易所手动（仅观测）',
            exchange_external_order: '交易所外部挂单',
            manual: '手动开仓',
            scanner: '信号扫描桥接',
            scanner_bridge: '信号扫描桥接',
        };
        if (map[key]) return t(map[key]);
        if (key.includes('keltner')) return t('4H 通道突破 (Keltner)');
        if (key.includes('ema20')) return t('4H 趋势回踩 (EMA20)');
        if (key.includes('orb_30m')) return t('美股开盘突破 (ORB 30m)');
        if (key.includes('manual')) return t('手动交易');
        return key;
    }

    function formatApiError(raw, fallback = '操作执行失败') {
        const msg = String(raw || '').trim();
        if (!msg) return t(fallback);
        const codeMap = {
            resting_authorization_changed: '挂单授权状态已变化或安全模式限制，请刷新后重试',
            resting_limit_disabled: '当前被动限价挂单通道未启用',
            position_already_open: '该标的当前已有实盘持仓',
            duplicate_symbol_resting_order: '该标的已有活动限价挂单，请先改价或撤单',
            max_concurrent_resting_orders: '活动限价挂单数量已达上限',
            max_positions_reached: '持仓与挂单总数已达上限',
            symbol_busy: '该标的正在执行其他交易操作，请稍后重试',
            account_safety_blocked: '账户当前处于保护或熔断状态，禁止新开或加仓',
            event_risk_window: '当前处于宏观事件风控窗口，暂停新增风险',
            invalid_orderbook: '暂无法获取有效盘口行情，请稍后重试',
            invalid_price: '输入价格无效，请检查后重试',
            invalid_stop_loss: '止损价方向或数值不合法',
            invalid_take_profit: '止盈价方向或数值不合法',
            resting_missing_receipt: '交易所未返回有效挂单回执，请核查挂单列表',
            owner_mismatch: '订单引擎归属冲突，拒绝提交',
        };
        if (codeMap[msg]) return t(codeMap[msg]);
        if (/^-?\d{4}\b/.test(msg) || /GTX|Post-Only|would immediately match/i.test(msg)) {
            if (/GTX|Post-Only|immediately match|-5022/i.test(msg)) {
                return t('限价价位会立即吃单成交，已被 Post-Only(GTX) 拒绝，请调整为更优挂单价');
            }
            if (/-2021|immediately trigger/i.test(msg)) {
                return t('触发价已穿过当前标记价，交易所拒绝挂单，请调整价位');
            }
        }
        return msg;
    }

    function renderDrawerHeaderAndSummary() {
        const p = state.position;
        if (!p) return;
        $('pos-ops-symbol').textContent = p.symbol;
        const sideEl = $('pos-ops-side-badge');
        if (sideEl) {
            sideEl.textContent = p.side === 'long' ? t('做多') : t('做空');
            sideEl.className = `tag ${p.side === 'long' ? 'long' : 'short'}`;
        }
        const levEl = $('pos-ops-lev-badge');
        if (levEl) levEl.textContent = `${p.leverage}x`;
        const assetEl = $('pos-ops-asset-badge');
        if (assetEl) {
            assetEl.textContent = p.isEquity ? t('美股永续') : t('加密永续');
            assetEl.className = `pos-ops-asset-badge${p.isEquity ? ' is-equity' : ''}`;
        }
        const subEl = $('pos-ops-submeta');
        if (subEl) {
            const stratLabel = formatStrategyLabel(p.strategy);
            subEl.innerHTML = `<span>${esc(stratLabel)}</span><span>${esc(t('后台自动管理'))}: <strong>${esc(p.pauseAutoManage ? t('已暂停') : t('运行中'))}</strong></span>`;
        }

        $('pos-ops-stat-entry').textContent = `$${fmtPrice(p.entryPrice)}`;
        $('pos-ops-stat-mark').textContent = `$${fmtPrice(p.currentPrice)}`;
        $('pos-ops-stat-qty').textContent = fmtQty(p.quantity);
        const pnlEl = $('pos-ops-stat-pnl');
        if (pnlEl) {
            pnlEl.textContent = `${p.unrealizedPnl >= 0 ? '+' : '-'}$${Math.abs(p.unrealizedPnl).toFixed(2)}`;
            pnlEl.style.color = p.unrealizedPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        }
    }

    function renderExchangeSyncStatus() {
        const p = state.position;
        if (!p) return;
        const slEl = $('pos-ops-ex-sl-val');
        const tpEl = $('pos-ops-ex-tp-val');
        if (slEl) {
            if (p.nativeStopOrderId && p.exchangeStopPrice) {
                const mismatch = p.stopLoss && Math.abs(p.exchangeStopPrice - p.stopLoss) / Math.max(p.stopLoss, 1e-8) > 0.001;
                slEl.textContent = `$${fmtPrice(p.exchangeStopPrice)} (#${String(p.nativeStopOrderId).slice(-6)})`;
                slEl.style.color = mismatch ? 'var(--neon-red)' : 'var(--neon-green)';
            } else if (p.nativeStopOrderId) {
                slEl.textContent = `#${String(p.nativeStopOrderId).slice(-6)}`;
                slEl.style.color = 'var(--neon-green)';
            } else {
                slEl.textContent = t('待核验');
                slEl.style.color = '#ffd68a';
            }
        }
        if (tpEl) {
            if (p.nativeTpOrderId && p.exchangeTpPrice) {
                const mismatch = p.takeProfit && Math.abs(p.exchangeTpPrice - p.takeProfit) / Math.max(p.takeProfit, 1e-8) > 0.001;
                tpEl.textContent = `$${fmtPrice(p.exchangeTpPrice)} (#${String(p.nativeTpOrderId).slice(-6)})`;
                tpEl.style.color = mismatch ? '#ffd68a' : 'var(--neon-green)';
            } else if (p.takeProfit) {
                tpEl.textContent = t('待同步');
                tpEl.style.color = '#ffd68a';
            } else {
                tpEl.textContent = t('未设止盈');
                tpEl.style.color = '#8ab2c4';
            }
        }
    }

    // ---- Tab 1: 止盈止损 ----
    function populateProtectionTab() {
        const p = state.position;
        if (!p) return;
        const d = priceDigits(p.currentPrice || p.entryPrice);
        $('pos-ops-sl-input').value = p.stopLoss ? p.stopLoss.toFixed(d) : '';
        $('pos-ops-tp-input').value = p.takeProfit ? p.takeProfit.toFixed(d) : '';
        $('pos-ops-pause-auto').checked = Boolean(p.pauseAutoManage);
        // 加密与美股图表均已接入统一 TradingChartKit，全部开放点图取价按钮
        document.querySelectorAll('[data-pos-pick-price]').forEach((btn) => {
            btn.hidden = false;
        });
        renderExchangeSyncStatus();
        updateProtectionMetrics();
    }

    function updateProtectionMetrics(opts = {}) {
        const p = state.position;
        if (!p) return;
        const sl = Number($('pos-ops-sl-input')?.value || 0);
        const tp = Number($('pos-ops-tp-input')?.value || 0);
        const cur = p.currentPrice || p.entryPrice;
        const slRiskEl = $('pos-ops-sl-risk-val');
        const slDistEl = $('pos-ops-sl-dist-val');
        const tpRREl = $('pos-ops-tp-rr-val');
        const warnEl = $('pos-ops-sl-widen-warn');

        const riskUsdt = sl > 0 ? Math.abs(p.entryPrice - sl) * p.quantity : 0;
        const slDistPct = sl > 0 && cur > 0 ? ((sl - cur) / cur) * 100 : 0;
        if (slRiskEl) slRiskEl.textContent = sl > 0 ? `$${riskUsdt.toFixed(2)}` : '--';
        if (slDistEl) slDistEl.textContent = sl > 0 ? `${slDistPct >= 0 ? '+' : ''}${slDistPct.toFixed(2)}%` : '--';

        if (tpRREl) {
            if (sl > 0 && tp > 0 && Math.abs(p.entryPrice - sl) > 0) {
                const rr = Math.abs(tp - p.entryPrice) / Math.abs(p.entryPrice - sl);
                const estProfit = Math.abs(tp - p.entryPrice) * p.quantity;
                tpRREl.textContent = `${rr.toFixed(2)}R (+$${estProfit.toFixed(2)})`;
            } else {
                tpRREl.textContent = '--';
            }
        }

        const isWidening = p.stopLoss && sl > 0 && (p.side === 'long' ? sl < p.stopLoss - 1e-8 : sl > p.stopLoss + 1e-8);
        if (warnEl) {
            warnEl.hidden = !isWidening;
            if (isWidening) {
                const oldRisk = Math.abs(p.entryPrice - p.stopLoss) * p.quantity;
                const delta = Math.max(0, riskUsdt - oldRisk);
                warnEl.textContent = t('提示：当前新止损较原止损放宽，预计最大风险将增加 +${delta} USDT，提交时将弹出高危确认。', { delta: delta.toFixed(2) });
            }
        }
        if (!opts.skipPreviewSync) syncChartPreviewLines();
    }

    function findLatestPositionRecord(p) {
        if (!p) return null;
        const targetBase = normalizeBaseSym(p.symbol);
        const list = p.isEquity
            ? (window.UsEquityPerp?.getState?.()?.status?.state?.positions || [])
            : (window.monitor?._portfolioPositions || []);
        if (!Array.isArray(list) || !list.length) return null;
        const byId = list.find((item) => {
            const itemId = p.isEquity
                ? String(item?.equityPositionId || item?.positionId || item?.positionUid || '')
                : String(item?.positionUid || item?.position_uid || item?.positionId || '');
            return itemId && itemId === p.id;
        });
        if (byId) return byId;
        return list.find((item) =>
            normalizeBaseSym(item?.symbol) === targetBase &&
            (String(item?.side || 'long').toLowerCase() === 'short' ? 'short' : 'long') === p.side
        ) || null;
    }

    function getLiveChartPriceForPosition(p) {
        if (!p) return 0;
        const targetBase = normalizeBaseSym(p.symbol);
        if (!targetBase) return 0;
        if (p.isEquity) {
            const eqState = window.UsEquityPerp?.getState?.();
            if (!eqState || normalizeBaseSym(eqState.selectedSymbol) !== targetBase) return 0;
            const px = Number(window.UsEquityPerp?.getLatestChartPrice?.() || 0);
            return Number.isFinite(px) && px > 0 ? px : 0;
        }
        const mon = window.monitor;
        if (!mon || mon.tradeChart?.loading) return 0;
        const renderedSym = normalizeBaseSym(mon._renderedChartSymbol || mon.tradeChart?.symbol);
        if (!renderedSym || renderedSym !== targetBase) return 0;
        const px = Number(mon.getLatestChartPrice?.() || 0);
        return Number.isFinite(px) && px > 0 ? px : 0;
    }

    function syncLiveMetrics(opts = {}) {
        const p = state.position;
        if (!p || (!state.open && !opts.allowClosed)) return;

        const freshRaw = findLatestPositionRecord(p);
        const fresh = freshRaw ? normalizePosition(freshRaw) : null;

        let metaChanged = false;
        let syncStatusChanged = false;
        let pauseChanged = false;

        if (fresh) {
            if (fresh.entryPrice > 0 && Math.abs(fresh.entryPrice - p.entryPrice) > 1e-12) {
                p.entryPrice = fresh.entryPrice;
                metaChanged = true;
            }
            if (fresh.quantity > 0 && Math.abs(fresh.quantity - p.quantity) > 1e-12) {
                p.quantity = fresh.quantity;
                metaChanged = true;
            }
            if (fresh.leverage > 0 && fresh.leverage !== p.leverage) {
                p.leverage = fresh.leverage;
                metaChanged = true;
            }
            if (fresh.marginUsdt > 0 && Math.abs(fresh.marginUsdt - p.marginUsdt) > 1e-8) {
                p.marginUsdt = fresh.marginUsdt;
                metaChanged = true;
            }
            if (fresh.stopLoss !== p.stopLoss) {
                p.stopLoss = fresh.stopLoss;
                metaChanged = true;
            }
            if (fresh.takeProfit !== p.takeProfit) {
                p.takeProfit = fresh.takeProfit;
                metaChanged = true;
            }
            if (fresh.pauseAutoManage !== p.pauseAutoManage) {
                p.pauseAutoManage = fresh.pauseAutoManage;
                pauseChanged = true;
            }
            if (fresh.disableAutoTimeout !== p.disableAutoTimeout || fresh.expiresAtMs !== p.expiresAtMs || fresh.allowOvernight !== p.allowOvernight) {
                p.disableAutoTimeout = fresh.disableAutoTimeout;
                p.expiresAtMs = fresh.expiresAtMs;
                p.allowOvernight = fresh.allowOvernight;
            }
            if (
                fresh.nativeStopOrderId !== p.nativeStopOrderId ||
                fresh.exchangeStopPrice !== p.exchangeStopPrice ||
                fresh.nativeTpOrderId !== p.nativeTpOrderId ||
                fresh.exchangeTpPrice !== p.exchangeTpPrice
            ) {
                p.nativeStopOrderId = fresh.nativeStopOrderId;
                p.exchangeStopPrice = fresh.exchangeStopPrice;
                p.nativeTpOrderId = fresh.nativeTpOrderId;
                p.exchangeTpPrice = fresh.exchangeTpPrice;
                syncStatusChanged = true;
            }
        }

        const chartPx = getLiveChartPriceForPosition(p);
        const freshPriceChanged = Boolean(
            fresh && fresh.currentPrice > 0 &&
            (state.lastPolledPrice === null || Math.abs(fresh.currentPrice - state.lastPolledPrice) > 1e-12)
        );
        const freshPnlChanged = Boolean(
            fresh && Number.isFinite(fresh.unrealizedPnl) &&
            (state.lastPolledPnl === null || Math.abs(fresh.unrealizedPnl - state.lastPolledPnl) > 1e-6)
        );
        if (fresh) {
            if (fresh.currentPrice > 0) state.lastPolledPrice = fresh.currentPrice;
            if (Number.isFinite(fresh.unrealizedPnl)) state.lastPolledPnl = fresh.unrealizedPnl;
        }

        const nextPrice = chartPx > 0
            ? chartPx
            : (freshPriceChanged ? fresh.currentPrice : p.currentPrice);
        const dir = p.side === 'long' ? 1 : -1;
        let nextPnl = p.unrealizedPnl;
        if (chartPx > 0 && p.entryPrice > 0 && p.quantity > 0) {
            nextPnl = (chartPx - p.entryPrice) * p.quantity * dir;
        } else if (freshPnlChanged) {
            nextPnl = fresh.unrealizedPnl;
        } else if (freshPriceChanged && nextPrice > 0 && p.entryPrice > 0 && p.quantity > 0) {
            nextPnl = (nextPrice - p.entryPrice) * p.quantity * dir;
        }

        const priceChanged = nextPrice > 0 && Math.abs(nextPrice - p.currentPrice) > 1e-12;
        const pnlChanged = Number.isFinite(nextPnl) && Math.abs(nextPnl - p.unrealizedPnl) > 1e-6;
        if (priceChanged) p.currentPrice = nextPrice;
        if (pnlChanged) p.unrealizedPnl = nextPnl;

        if (opts.silent) return;
        if (!opts.force && !priceChanged && !pnlChanged && !metaChanged && !syncStatusChanged && !pauseChanged) return;

        const entryEl = $('pos-ops-stat-entry');
        if (entryEl) entryEl.textContent = `$${fmtPrice(p.entryPrice)}`;
        const markEl = $('pos-ops-stat-mark');
        if (markEl) markEl.textContent = `$${fmtPrice(p.currentPrice)}`;
        const qtyEl = $('pos-ops-stat-qty');
        if (qtyEl) qtyEl.textContent = fmtQty(p.quantity);
        const pnlEl = $('pos-ops-stat-pnl');
        if (pnlEl) {
            pnlEl.textContent = `${p.unrealizedPnl >= 0 ? '+' : '-'}$${Math.abs(p.unrealizedPnl).toFixed(2)}`;
            pnlEl.style.color = p.unrealizedPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        }
        if (pauseChanged) {
            const subEl = $('pos-ops-submeta');
            if (subEl) {
                const stratLabel = formatStrategyLabel(p.strategy);
                subEl.innerHTML = `<span>${esc(stratLabel)}</span><span>${esc(t('后台自动管理'))}: <strong>${esc(p.pauseAutoManage ? t('已暂停') : t('运行中'))}</strong></span>`;
            }
        }
        if (syncStatusChanged) {
            renderExchangeSyncStatus();
        }
        if (priceChanged || metaChanged || opts.force) {
            updateProtectionMetrics({ skipPreviewSync: true });
            updateReducePreview();
            if (state.pickTarget) {
                renderFloatingPickBar({ syncInput: false });
            }
        }
    }

    async function submitProtection(opts = {}) {
        const p = state.position;
        if (!p || state.busy) return;
        const slVal = Number($('pos-ops-sl-input')?.value || 0);
        const tpRaw = String($('pos-ops-tp-input')?.value || '').trim();
        const tpVal = tpRaw === '' ? null : Number(tpRaw);
        const pauseAutoManage = Boolean($('pos-ops-pause-auto')?.checked);

        if (!opts.moveToBreakeven && (!(slVal > 0) || !Number.isFinite(slVal))) {
            const msg = t('请填写有效的止损价格（禁止清空止损）');
            setStatus(msg, 'error');
            setFloatingPickError(msg);
            return;
        }
        if (tpVal !== null && (!(tpVal > 0) || !Number.isFinite(tpVal))) {
            const msg = t('止盈价格无效');
            setStatus(msg, 'error');
            setFloatingPickError(msg);
            return;
        }

        const url = p.isEquity
            ? `/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/protection`
            : `/api/positions/${encodeURIComponent(p.id)}/protection`;
        const payload = {
            stopLoss: opts.moveToBreakeven ? undefined : slVal,
            takeProfit: tpVal,
            moveToBreakeven: Boolean(opts.moveToBreakeven),
            pauseAutoManage,
            confirmHighRisk: Boolean(opts.confirmHighRisk),
        };

        let highRiskChallenge = null;
        const guardTarget = opts.fromFloatingBar
            ? $('pos-ops-floating-pick-bar')
            : $('pos-ops-drawer');
        const guardBtn = opts.fromFloatingBar
            ? $('pos-ops-float-pick-save')
            : $('pos-ops-save-protection');

        await runGuarded({
            key: `pos-ops:protection:${p.id}`,
            scope: guardTarget && !guardTarget.hidden ? 'local' : 'global',
            targetEl: guardTarget,
            button: guardBtn,
            label: '正在同步交易所原生止损与止盈...',
        }, async () => {
            state.busy = true;
            setFloatingPickError('');
            renderFloatingPickBar({ syncInput: false });
            setStatus(t('正在同步交易所原生止损与保护线...'));
            try {
                const { ok, status, data } = await apiFetch(url, {
                    method: 'PATCH',
                    headers: { 'Idempotency-Key': genIdempotencyKey('prot') },
                    body: JSON.stringify(payload),
                });
                if (status === 409 && data?.requiresHighRiskConfirm) {
                    setStatus('');
                    highRiskChallenge = data;
                    return;
                }
                if (!ok || !data?.success) {
                    const errMsg = formatApiError(data?.message || data?.error, '更新保护线失败');
                    setStatus(errMsg, 'error');
                    setFloatingPickError(errMsg);
                    showToast(t('保护线更新失败'), errMsg, 'error');
                    return;
                }
                const hasWarn = Boolean(data.nativeWarning || data.nativeTpWarning);
                setStatus(data.message || t('已更新止盈止损线'), hasWarn ? 'error' : 'ok');
                showToast(t('保护线更新'), data.message || t('已更新止盈止损线'), hasWarn ? 'warning' : 'success');
                if (data.stopLoss) p.stopLoss = Number(data.stopLoss);
                if (data.takeProfit !== undefined) p.takeProfit = data.takeProfit ? Number(data.takeProfit) : null;
                if (data.nativeStopOrderId !== undefined) p.nativeStopOrderId = data.nativeStopOrderId;
                if (data.exchangeStopPrice !== undefined) p.exchangeStopPrice = data.exchangeStopPrice ? Number(data.exchangeStopPrice) : null;
                if (data.nativeTpOrderId !== undefined) p.nativeTpOrderId = data.nativeTpOrderId;
                if (data.exchangeTpPrice !== undefined) p.exchangeTpPrice = data.exchangeTpPrice ? Number(data.exchangeTpPrice) : null;
                p.pauseAutoManage = Boolean(data.pauseAutoManage);
                if ($('pos-ops-to-pause-auto')) $('pos-ops-to-pause-auto').checked = p.pauseAutoManage;
                if (state.pickTarget) {
                    setPickMode(null);
                }
                if (state.open && state.position) {
                    populateProtectionTab();
                    renderDrawerHeaderAndSummary();
                }
                await refreshAllViews();
            } finally {
                state.busy = false;
                renderFloatingPickBar({ syncInput: false });
            }
        });

        if (highRiskChallenge) {
            const confirmed = await openHighRiskModal({
                title: t('高危操作：放宽止损线'),
                message: highRiskChallenge.message,
                warnings: highRiskChallenge.warnings || [],
            });
            if (confirmed) return submitProtection({ ...opts, confirmHighRisk: true });
        }
    }

    async function verifyNativeProtection() {
        const p = state.position;
        if (!p || state.busy) return;
        const url = p.isEquity
            ? `/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/verify-protection`
            : `/api/positions/${encodeURIComponent(p.id)}/verify-protection`;
        await runGuarded({
            key: `pos-ops:verify:${p.id}`,
            scope: 'local',
            targetEl: $('pos-ops-drawer'),
            button: $('pos-ops-verify-protection'),
            label: '正在核验交易所原生止损状态...',
        }, async () => {
            state.busy = true;
            setStatus(t('正在核验交易所原生止损状态...'));
            try {
                const { ok, data } = await apiFetch(url, { method: 'POST', body: '{}' });
                if (!ok || !data?.success) {
                    setStatus(data?.message || data?.error || t('原生止损核验失败'), 'error');
                    return;
                }
                if (data.nativeStopOrderId !== undefined) p.nativeStopOrderId = data.nativeStopOrderId;
                if (data.exchangeStopPrice !== undefined) p.exchangeStopPrice = data.exchangeStopPrice ? Number(data.exchangeStopPrice) : null;
                if (data.nativeTpOrderId !== undefined) p.nativeTpOrderId = data.nativeTpOrderId;
                if (data.exchangeTpPrice !== undefined) p.exchangeTpPrice = data.exchangeTpPrice ? Number(data.exchangeTpPrice) : null;
                renderExchangeSyncStatus();
                setStatus(data.message || t('原生止损在线核验通过'), 'ok');
                showToast(t('止损核验'), data.message || t('原生止损在线核验通过'), 'success');
                await refreshAllViews();
            } finally {
                state.busy = false;
            }
        });
    }

    // ---- Tab 2: 减仓 / 平仓 ----
    function populateReduceTab() {
        const p = state.position;
        if (!p) return;
        state.reduceMode = 'market';
        syncReduceModeUi();
        $('pos-ops-reduce-pct').value = '50';
        $('pos-ops-reduce-qty').value = '';
        document.querySelectorAll('[data-reduce-pct]').forEach((b) => {
            b.classList.toggle('is-active', String(b.dataset.reducePct) === '50');
        });
        const d = priceDigits(p.currentPrice || p.entryPrice);
        const suggestedTp = p.takeProfit
            ? p.takeProfit
            : p.side === 'long' ? p.currentPrice * 1.015 : p.currentPrice * 0.985;
        $('pos-ops-reduce-limit-input').value = suggestedTp > 0 ? suggestedTp.toFixed(d) : '';
        // 美股当前暂仅支持市价/保护IOC立即减仓
        const limitSeg = document.querySelector('[data-reduce-mode="limit"]');
        if (limitSeg) limitSeg.hidden = p.isEquity;
        updateReducePreview();
    }

    function syncReduceModeUi() {
        document.querySelectorAll('[data-reduce-mode]').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.reduceMode === state.reduceMode);
        });
        const limitBox = $('pos-ops-reduce-limit-wrap');
        if (limitBox) limitBox.hidden = state.reduceMode !== 'limit';
    }

    function updateReducePreview() {
        const p = state.position;
        if (!p) return;
        const customQty = Number($('pos-ops-reduce-qty')?.value || 0);
        const pct = Math.max(1, Math.min(100, Number($('pos-ops-reduce-pct')?.value || 100)));
        const estQty = customQty > 0 ? Math.min(p.quantity, customQty) : p.quantity * (pct / 100);
        const refPx = state.reduceMode === 'limit'
            ? Number($('pos-ops-reduce-limit-input')?.value || p.currentPrice)
            : p.currentPrice;
        const dir = p.side === 'long' ? 1 : -1;
        const estPnl = (refPx - p.entryPrice) * estQty * dir;
        $('pos-ops-reduce-est-qty').textContent = `${estQty.toFixed(4).replace(/\.?0+$/, '')}`;
        const pnlEl = $('pos-ops-reduce-est-pnl');
        if (pnlEl) {
            pnlEl.textContent = `${estPnl >= 0 ? '+' : '-'}$${Math.abs(estPnl).toFixed(2)}`;
            pnlEl.style.color = estPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        }
    }

    async function submitReduce() {
        const p = state.position;
        if (!p || state.busy || p.reducePending) return;
        const customQty = Number($('pos-ops-reduce-qty')?.value || 0);
        const rawPct = customQty > 0
            ? Math.min(100, Math.max(1, Number(((customQty / Math.max(p.quantity, 1e-12)) * 100).toFixed(2))))
            : Math.max(1, Math.min(100, Number($('pos-ops-reduce-pct')?.value || 0)));
        const pct = Number.isFinite(rawPct) && rawPct > 0 ? rawPct : 0;
        const limitPrice = Number($('pos-ops-reduce-limit-input')?.value || 0);

        if (!(pct > 0)) {
            setStatus(t('请提供有效的减仓比例 (1-100%) 或数量'), 'error');
            return;
        }
        if (state.reduceMode === 'limit' && (!(limitPrice > 0) || !Number.isFinite(limitPrice))) {
            setStatus(t('请输入有效的限价平仓价格'), 'error');
            return;
        }

        await runGuarded({
            key: `pos-ops:reduce:${p.id}`,
            scope: 'global',
            button: $('pos-ops-submit-reduce'),
            label: '正在提交减仓/平仓指令...',
        }, async () => {
            state.busy = true;
            setStatus(t('正在提交减仓/平仓指令...'));
            try {
                let res;
                if (p.isEquity) {
                    res = await apiFetch(`/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/close`, {
                        method: 'POST',
                        headers: { 'Idempotency-Key': genIdempotencyKey('eq_red') },
                        body: JSON.stringify({ percent: pct }),
                    });
                } else {
                    res = await apiFetch(`/api/positions/${encodeURIComponent(p.id)}/reduce`, {
                        method: 'POST',
                        headers: { 'Idempotency-Key': genIdempotencyKey('red') },
                        body: JSON.stringify({
                            percentage: pct,
                            percent: pct,
                            quantity: customQty > 0 ? customQty : undefined,
                            executionType: state.reduceMode,
                            limitPrice: state.reduceMode === 'limit' ? limitPrice : undefined,
                        }),
                    });
                }
                const receipt=res.data?.state || res.data?.result?.state;
                if(receipt==='reconciling'){
                    p.reducePending=true;
                    const note=window.tradeReceiptLabel(receipt);
                    setStatus(note);
                    showToast(t('减仓 / 平仓'),note,'warning');
                    await refreshAllViews();
                    return;
                }
                const respMsg = window.tradeReceiptLabel(receipt,res.data?.source || res.data?.result?.source) || res.data?.message || res.data?.result?.message || res.data?.error;
                if (!res.ok || !res.data?.success) {
                    const errText = formatApiError(respMsg, '减仓执行失败');
                    setStatus(errText, 'error');
                    showToast(t('减仓失败'), errText, 'error');
                    return;
                }
                setStatus(respMsg || t('已提交减仓/平仓请求'), 'ok');
                showToast(t('减仓 / 平仓'), respMsg || t('已提交减仓/平仓请求'), 'success');
                await refreshAllViews();
                if (pct >= 100 && state.reduceMode === 'market') {
                    setTimeout(() => close(), 650);
                }
            } finally {
                state.busy = false;
            }
        });
        if(p.reducePending && state.position===p) $('pos-ops-submit-reduce').disabled=true;
    }

    // ---- Tab 3: 加仓与实时推演 ----
    function populateAddTab() {
        const p = state.position;
        if (!p) return;
        state.addMode = 'market';
        syncAddModeUi();
        const defMargin = Math.max(10, Math.round((p.marginUsdt || 20) * 0.5));
        $('pos-ops-add-margin').value = String(defMargin);
        const d = priceDigits(p.currentPrice || p.entryPrice);
        const suggestedLimit = p.side === 'long' ? p.currentPrice * 0.994 : p.currentPrice * 1.006;
        $('pos-ops-add-limit-input').value = suggestedLimit > 0 ? suggestedLimit.toFixed(d) : '';
        $('pos-ops-add-ttl').value = p.isEquity ? '60' : '240';
    }

    function syncAddModeUi() {
        document.querySelectorAll('[data-add-mode]').forEach((b) => {
            b.classList.toggle('is-active', b.dataset.addMode === state.addMode);
        });
        const box = $('pos-ops-add-limit-wrap');
        if (box) box.hidden = state.addMode !== 'limit';
    }

    function scheduleAddPreview(delay = 280) {
        clearTimeout(state.addPreviewTimer);
        state.addPreviewTimer = setTimeout(() => void runAddPreview(), delay);
    }

    async function runAddPreview() {
        const p = state.position;
        if (!p || !state.open) return;
        const marginUsdt = Number($('pos-ops-add-margin')?.value || 0);
        const limitPrice = Number($('pos-ops-add-limit-input')?.value || 0);
        const box = $('pos-ops-add-preview-box');
        if (!(marginUsdt > 0)) {
            if (box) box.innerHTML = `<div class="pos-ops-preview-k">${esc(t('输入追加保证金后自动推演合并均价与新风险'))}</div>`;
            return;
        }
        const url = p.isEquity
            ? `/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/add/preview`
            : `/api/positions/${encodeURIComponent(p.id)}/add/preview`;
        const { ok, data } = await apiFetch(url, {
            method: 'POST',
            headers: { 'X-Quant-No-Overlay': '1' },
            body: JSON.stringify({
                marginUsdt,
                executionType: state.addMode,
                limitPrice: state.addMode === 'limit' ? limitPrice : undefined,
            }),
        });
        state.lastAddPreview = data;
        if (!box) return;
        if (!ok || !data?.success || !data?.preview) {
            box.innerHTML = `<div class="pos-ops-warn-box is-danger">${esc(data?.message || data?.error || t('加仓推演失败'))}</div>`;
            return;
        }
        const pr = data.preview;
        const warns = [];
        if (!data.allowed && data.blockedReason) {
            warns.push(`<div class="pos-ops-warn-box is-danger">${esc(t('风控已拦截'))}: ${esc(t(data.blockedReason))}</div>`);
        }
        if (Array.isArray(data.warnings) && data.warnings.length) {
            warns.push(`<div class="pos-ops-warn-box">${data.warnings.map((w) => esc(w)).join('<br>')}</div>`);
        }
        box.innerHTML = `
            <div class="pos-ops-preview-grid mono">
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('追加 / 合并数量'))}</span><span class="pos-ops-preview-v">+${esc(pr.addQty)} → ${esc(pr.mergedQty)}</span></div>
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('合并新均价'))}</span><span class="pos-ops-preview-v">$${esc(fmtPrice(pr.mergedEntry))}</span></div>
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('预估强平价'))}</span><span class="pos-ops-preview-v">$${esc(fmtPrice(pr.estimatedLiqPrice))}</span></div>
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('新总保证金'))}</span><span class="pos-ops-preview-v">$${esc(Number(pr.mergedMargin || 0).toFixed(2))}</span></div>
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('按现止损新风险'))}</span><span class="pos-ops-preview-v">$${esc(Number(pr.estimatedRiskUsdt || 0).toFixed(2))}${pr.estimatedRiskPct ? ` (${esc(pr.estimatedRiskPct)}%)` : ''}</span></div>
                <div class="pos-ops-preview-item"><span class="pos-ops-preview-k">${esc(t('可用余额 / 预算'))}</span><span class="pos-ops-preview-v">$${esc(Number(pr.availableBalance ?? pr.remainingBudget ?? 0).toFixed(2))}</span></div>
            </div>
            ${warns.join('')}
        `;
    }

    async function submitAdd(opts = {}) {
        const p = state.position;
        if (!p || p.addPending || state.busy) return;
        const marginUsdt = Number($('pos-ops-add-margin')?.value || 0);
        const limitPrice = Number($('pos-ops-add-limit-input')?.value || 0);
        const ttlMinutes = Number($('pos-ops-add-ttl')?.value || 120);
        if (!(marginUsdt > 0)) {
            setStatus(t('请输入有效的追加保证金 (USDT)'), 'error');
            return;
        }
        if (state.addMode === 'limit' && (!(limitPrice > 0) || !Number.isFinite(limitPrice))) {
            setStatus(t('请输入有效的限价加仓价格'), 'error');
            return;
        }
        const url = p.isEquity
            ? `/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/add`
            : `/api/positions/${encodeURIComponent(p.id)}/add`;

        let highRiskChallenge = null;
        await runGuarded({
            key: `pos-ops:add:${p.id}`,
            scope: 'global',
            button: $('pos-ops-submit-add'),
            label: '正在执行加仓并同步保护单...',
        }, async () => {
            state.busy = true;
            setStatus(t('正在执行加仓并同步保护单...'));
            try {
                const { ok, status, data } = await apiFetch(url, {
                    method: 'POST',
                    headers: { 'Idempotency-Key': genIdempotencyKey('add') },
                    body: JSON.stringify({
                        marginUsdt,
                        executionType: state.addMode,
                        limitPrice: state.addMode === 'limit' ? limitPrice : undefined,
                        ttlMinutes: state.addMode === 'limit' ? ttlMinutes : undefined,
                        confirmHighRisk: Boolean(opts.confirmHighRisk),
                    }),
                });
                if (status === 409 && data?.requiresHighRiskConfirm) {
                    setStatus('');
                    highRiskChallenge = data;
                    return;
                }
                if (data?.state === 'reconciling') {
                    p.addPending = true;
                    const note=t('加仓待核验，请勿重复提交');
                    setStatus(note);
                    showToast(t('仓位加仓'),note,'warning');
                    await refreshAllViews();
                    return;
                }
                if (!ok || !data?.success) {
                    setStatus(data?.state === 'unfilled' ? t('订单已终结，零成交') : formatApiError(data?.message ? t(data.message) : data?.error, '加仓执行失败'), 'error');
                    return;
                }
                const added = !p.isEquity && ['filled','partially_filled'].includes(data.state);
                const message = added ? [
                    t(data.state==='filled'?'已成交':'部分成交'), data.addedQty, '@', data.fillPrice,
                    data.nativeSynced===false ? t('持仓保护待核验') : ''
                ].join(' ').trim() : data.message || t('加仓执行成功');
                setStatus(message, data.nativeSynced===false ? '' : 'ok');
                showToast(t('仓位加仓'),message,data.nativeSynced===false ? 'warning':'success');
                if (data.mergedQty) p.quantity = Number(data.mergedQty);
                if (data.mergedEntry) p.entryPrice = Number(data.mergedEntry);
                if (p.quantity > 0 && p.entryPrice > 0 && p.leverage > 0) {
                    p.marginUsdt = (p.quantity * p.entryPrice) / p.leverage;
                }
                renderDrawerHeaderAndSummary();
                updateProtectionMetrics({ skipPreviewSync: true });
                updateReducePreview();
                await refreshAllViews();
            } finally {
                state.busy = false;
            }
        });
        if (p.addPending && state.position===p) $('pos-ops-submit-add').disabled=true;
        if (highRiskChallenge) {
            const confirmed = await openHighRiskModal({
                title: t('高危操作：加仓风险确认'),
                message: highRiskChallenge.message,
                warnings: highRiskChallenge.warnings || [],
            });
            if (confirmed) return submitAdd({ ...opts, confirmHighRisk: true });
        }
    }

    // ---- Tab 4: 时限与托管 ----
    function populateTimeoutTab() {
        const p = state.position;
        if (!p) return;
        $('pos-ops-to-opened').textContent = p.openedAtMs ? fmtBeijingTime(p.openedAtMs) : '--';
        $('pos-ops-to-disable').checked = Boolean(p.disableAutoTimeout);
        $('pos-ops-to-pause-auto').checked = Boolean(p.pauseAutoManage);
        const overnightWrap = $('pos-ops-to-overnight-wrap');
        if (overnightWrap) overnightWrap.hidden = !p.isEquity;
        if ($('pos-ops-to-overnight')) $('pos-ops-to-overnight').checked = Boolean(p.allowOvernight);
        $('pos-ops-to-datetime').value = p.expiresAtMs ? msToBeijingInputValue(p.expiresAtMs) : '';
        updateTimeoutCountdown();
        clearInterval(state.countdownTimer);
        state.countdownTimer = setInterval(updateTimeoutCountdown, 15000);
    }

    function updateTimeoutCountdown() {
        const p = state.position;
        if (!p || !state.open) return;
        const expEl = $('pos-ops-to-expires');
        const cdEl = $('pos-ops-to-countdown');
        if (p.disableAutoTimeout) {
            if (expEl) expEl.textContent = t('已解除自动超时');
            if (cdEl) cdEl.textContent = t('无限期');
            return;
        }
        if (expEl) expEl.textContent = p.expiresAtMs ? fmtBeijingTime(p.expiresAtMs) : '--';
        if (cdEl) cdEl.textContent = p.expiresAtMs ? fmtCountdown(p.expiresAtMs) : '--';
    }

    async function submitTimeout(patch = {}) {
        const p = state.position;
        if (!p || state.busy) return;
        const url = p.isEquity
            ? `/api/tokenized-stock-contracts/positions/${encodeURIComponent(p.id)}/timeout`
            : `/api/positions/${encodeURIComponent(p.id)}/timeout`;
        const payload = {
            pauseAutoManage: Boolean($('pos-ops-to-pause-auto')?.checked),
            ...(p.isEquity ? { allowOvernight: Boolean($('pos-ops-to-overnight')?.checked) } : {}),
            ...patch,
        };
        let highRiskChallenge = null;
        await runGuarded({
            key: `pos-ops:timeout:${p.id}`,
            scope: 'local',
            targetEl: $('pos-ops-drawer'),
            button: $('pos-ops-to-save-custom'),
            label: '正在保存持仓时限与托管策略...',
        }, async () => {
            state.busy = true;
            setStatus(t('正在更新持仓过期时间与托管策略...'));
            try {
                const { ok, status, data } = await apiFetch(url, {
                    method: 'PATCH',
                    body: JSON.stringify(payload),
                });
                if (status === 409 && data?.requiresHighRiskConfirm) {
                    setStatus('');
                    highRiskChallenge = data;
                    return;
                }
                if (!ok || !data?.success) {
                    setStatus(formatApiError(data?.message || data?.error, '更新持仓时限失败'), 'error');
                    return;
                }
                p.expiresAtMs = data.expiresAtMs ?? null;
                p.disableAutoTimeout = Boolean(data.disableAutoTimeout);
                p.pauseAutoManage = Boolean(data.pauseAutoManage);
                if (p.isEquity && data.allowOvernight !== undefined) p.allowOvernight = Boolean(data.allowOvernight);
                $('pos-ops-pause-auto').checked = p.pauseAutoManage;
                populateTimeoutTab();
                renderDrawerHeaderAndSummary();
                setStatus(data.message || t('已更新持仓时限设置'), 'ok');
                showToast(t('持仓时限'), data.message || t('已更新持仓时限设置'), 'success');
                await refreshAllViews();
            } finally {
                state.busy = false;
            }
        });
        if (highRiskChallenge) {
            const confirmed = await openHighRiskModal({
                title: t('高危操作：修改持仓时限/隔夜限制'),
                message: highRiskChallenge.message,
            });
            if (confirmed) return submitTimeout({ ...patch, confirmHighRisk: true });
            $('pos-ops-to-disable').checked = Boolean(p.disableAutoTimeout);
            if ($('pos-ops-to-overnight')) $('pos-ops-to-overnight').checked = Boolean(p.allowOvernight);
        }
    }

    // ---- 挂单改价/延时弹窗 & 统一撤单 ----
    function isProtectiveOrder(order) {
        const typ = String(order?.orderType || order?.type || '').toUpperCase();
        return Boolean(order?.closePosition) || typ.includes('STOP') || typ.includes('TAKE_PROFIT_MARKET');
    }

    async function cancelOrder(order) {
        if (!order) return;
        if (isWriteLocked()) {
            showToast(t('只读锁定'), t('请先登录后再执行撤单操作'), 'warning');
            return;
        }
        if (isProtectiveOrder(order)) {
            showToast(t('禁止撤销保护单'), t('原生止损保护单不可直接撤销，请通过持仓「管理 → 止盈止损」安全调整。'), 'warning');
            return;
        }
        const sym = String(order.symbol || '').toUpperCase();
        const px = fmtPrice(order.price || order.limitPrice);
        const confirmMsg = t('确认撤销 {symbol} 限价挂单（@${price}）？', { symbol: sym, price: px });
        if (!window.QuantUI?.Modal?.confirm) {
            showToast(t('撤单'), t('确认窗口不可用，未发送撤单请求。请刷新后重试。'), 'error');
            return;
        }
        const okConfirm = await window.QuantUI.Modal.confirm({
                title: t('确认撤销挂单'),
                message: confirmMsg,
                detail: t('仅撤销该笔活动限价委托，不影响已有持仓及交易所原生止损保护单。'),
                confirmText: t('确认撤单'),
                cancelText: t('取消'),
                tone: 'danger',
        });
        if (!okConfirm) return;

        const isEq = order.source === 'us_equity_resting' || order.isEquity === true;
        const id = String(order.id || order.orderId || '');
        const url = isEq
            ? `/api/tokenized-stock-contracts/resting-orders/${encodeURIComponent(id)}/cancel`
            : `/api/resting-orders/${encodeURIComponent(id)}/cancel`;
        const bodyPayload = isEq
            ? { reason: 'dashboard_manual_cancel' }
            : { symbol: sym, contract: order.contract || undefined, reason: 'dashboard_manual_cancel' };
        await runGuarded({
            key: `pos-ops:cancel:${id}`,
            scope: 'global',
            label: '正在撤销交易所挂单...',
        }, async () => {
            const { ok, data } = await apiFetch(url, {
                method: 'POST',
                body: JSON.stringify(bodyPayload),
            });
            const receipt=data?.state || data?.result?.state;
            if(['reconciling','partially_filled','filled'].includes(receipt)){
                showToast(t('撤单结果'),window.tradeReceiptLabel(receipt),'warning');
                await refreshAllViews();
                return;
            }
            const msg = window.tradeReceiptLabel(receipt) || data?.message || data?.result?.message || data?.error;
            if (!ok || !data?.success) {
                showToast(t('撤单失败'), formatApiError(msg, '撤单请求失败'), 'error');
                return;
            }
            showToast(t('撤单成功'), msg || `${sym} ${t('挂单已撤销')}`, 'success');
            await refreshAllViews();
        });
    }

    async function cancelAllOrders() {
        if (isWriteLocked()) {
            showToast(t('只读锁定'), t('请先登录后再执行撤单操作'), 'warning');
            return;
        }
        const confirmAllMsg = t('确认一键撤销全部普通活动挂单？（交易所原生止损保护单将被自动保留）');
        if (!window.QuantUI?.Modal?.confirm) {
            showToast(t('撤单'), t('确认窗口不可用，未发送撤单请求。请刷新后重试。'), 'error');
            return;
        }
        const okConfirm = await window.QuantUI.Modal.confirm({
                title: t('批量撤销活动挂单'),
                message: confirmAllMsg,
                detail: t('将撤销当前账户所有普通入场限价挂单；交易所原生条件止损与止盈保护单不受影响。'),
                confirmText: t('确认全部撤单'),
                cancelText: t('取消'),
                tone: 'danger',
        });
        if (!okConfirm) return;
        await runGuarded({
            key: 'pos-ops:cancel-all',
            scope: 'global',
            button: $('portfolio-cancel-all-orders-btn'),
            label: '正在批量撤销全部普通挂单...',
        }, async () => {
            const { ok, data } = await apiFetch('/api/resting-orders/cancel-all', {
                method: 'POST',
                body: '{}',
            });
            if(Array.isArray(data?.pending)){
                const summary=[['已撤单',data.cancelledCount],['已成交',data.filled.length],['部分成交',data.partial.length],['待核验',data.pending.length],['失败',data.errors.length],['跳过保护单',data.skippedProtectedCount]];
                showToast(t('撤单结果'),summary.map(([label,n])=>t(label)+' '+n).join(' · '),data.success?'success':'warning');
                await refreshAllViews();
                return;
            }
            const msg = data?.message || data?.error;
            if (!ok || !data?.success) {
                showToast(t('批量撤单失败'), formatApiError(msg, '批量撤单失败'), 'error');
                return;
            }
            showToast(t('批量撤单完成'), msg || t('已撤销全部普通挂单'), 'success');
            await refreshAllViews();
        });
    }

    function openModifyRestingOrder(order) {
        if (!order) return;
        if (isWriteLocked()) {
            showToast(t('只读锁定'), t('请先登录后再修改挂单'), 'warning');
            return;
        }
        state.modifyOrder = order;
        const modal = $('resting-order-modify-modal');
        if (!modal) return;
        const isEq = order.source === 'us_equity_resting' || order.isEquity === true;
        const sym = String(order.symbol || '').toUpperCase();
        const px = Number(order.limitPrice ?? order.price ?? 0);
        const sl = Number(order.stopLoss ?? 0);
        const tp = Number(order.takeProfit ?? 0);
        const d = priceDigits(px || sl || 10, isEq);
        $('mod-order-title').textContent = `${t('修改挂单')} · ${sym}`;
        $('mod-order-price').value = px > 0 ? px.toFixed(d) : '';
        $('mod-order-sl').value = sl > 0 ? sl.toFixed(d) : '';
        $('mod-order-tp').value = tp > 0 ? tp.toFixed(d) : '';
        $('mod-order-extend').value = '60';
        $('mod-order-err').hidden = true;
        modal.classList.add('is-open');
        modal.setAttribute('aria-hidden', 'false');
    }

    function closeModifyRestingOrder() {
        state.modifyOrder = null;
        const modal = $('resting-order-modify-modal');
        if (modal) {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
        }
    }

    async function submitModifyRestingOrder() {
        const order = state.modifyOrder;
        if (!order) return;
        const errEl = $('mod-order-err');
        const btn = $('mod-order-confirm');
        const isEq = order.source === 'us_equity_resting' || order.isEquity === true;
        const id = String(order.id || order.orderId || '');
        const limitPrice = Number($('mod-order-price')?.value || 0);
        const stopLoss = Number($('mod-order-sl')?.value || 0);
        const tpRaw = String($('mod-order-tp')?.value || '').trim();
        const takeProfit = tpRaw === '' ? null : Number(tpRaw);
        const extendMinutes = Number($('mod-order-extend')?.value || 0);

        const url = isEq
            ? `/api/tokenized-stock-contracts/resting-orders/${encodeURIComponent(id)}`
            : `/api/resting-orders/${encodeURIComponent(id)}`;
        await runGuarded({
            key: `pos-ops:modify-order:${id}`,
            scope: 'local',
            targetEl: $('resting-order-modify-modal')?.querySelector('.pos-ops-modal-card'),
            button: btn,
            label: '正在修改限价挂单...',
        }, async () => {
            const { ok, data } = await apiFetch(url, {
                method: 'PATCH',
                body: JSON.stringify({
                    limitPrice: limitPrice > 0 ? limitPrice : undefined,
                    stopLoss: stopLoss > 0 ? stopLoss : undefined,
                    takeProfit,
                    extendMinutes: Number.isFinite(extendMinutes) && extendMinutes !== 0 ? extendMinutes : undefined,
                }),
            });
            const msg = data?.message || data?.result?.message || data?.error;
            const receipt=data?.state || data?.result?.state;
            if(['filled','partially_filled','reconciling'].includes(receipt)){
                closeModifyRestingOrder();
                showToast(t('修改挂单'),window.tradeReceiptLabel(receipt),'warning');
                await refreshAllViews();
                return;
            }
            if (!ok || !data?.success) {
                if (errEl) {
                    errEl.hidden = false;
                    errEl.textContent = formatApiError(msg, '修改挂单失败');
                }
                return;
            }
            closeModifyRestingOrder();
            showToast(t('挂单已更新'), msg || t('挂单参数已更新'), 'success');
            await refreshAllViews();
        });
    }

    // ---- 开关抽屉与 Tab 切换 ----
    function switchTab(tabName) {
        state.activeTab = tabName || 'protection';
        document.querySelectorAll('.pos-ops-tab').forEach((b) => {
            const active = b.dataset.posOpsTab === state.activeTab;
            b.classList.toggle('is-active', active);
            b.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('.pos-ops-panel').forEach((p) => {
            p.classList.toggle('is-active', p.dataset.posOpsPanel === state.activeTab);
        });
        setPickMode(null);
        setStatus('');
        if (state.activeTab === 'add') scheduleAddPreview(40);
        if (state.activeTab === 'protection') syncChartPreviewLines();
    }

    function openPosition(rawPosition, initialTab = 'protection', opts = {}) {
        const p = normalizePosition(rawPosition);
        if (!p || !p.id) {
            showToast(t('仓位管理'), t('未识别到有效的仓位标识'), 'warning');
            return;
        }
        const preserveSl = opts.preserveDraft ? ($('pos-ops-sl-input')?.value ?? '') : null;
        const preserveTp = opts.preserveDraft ? ($('pos-ops-tp-input')?.value ?? '') : null;

        state.directDragWithoutDrawer = false;
        state.position = p;
        state.isEquity = p.isEquity;
        state.open = true;
        state.lastPolledPrice = p.currentPrice > 0 ? p.currentPrice : null;
        state.lastPolledPnl = Number.isFinite(p.unrealizedPnl) ? p.unrealizedPnl : null;

        // 同步切换加密主图 K 线到该合约，便于实时查看虚线预览
        if (!p.isEquity && window.monitor) {
            const normSym = window.monitor.normalizeChartSymbol?.(p.symbol) || p.symbol;
            const curSym = window.monitor.normalizeChartSymbol?.(window.monitor.tradeChart?.symbol || $('trade-chart-symbol')?.value) || '';
            if (normSym && curSym !== normSym) {
                if (typeof window.monitor.setTradeChartSymbolValue === 'function') {
                    window.monitor.setTradeChartSymbolValue(normSym, { triggerChange: true });
                } else {
                    const input = $('trade-chart-symbol');
                    if (input) {
                        input.value = normSym;
                        input.dispatchEvent(new Event('change'));
                    }
                }
            }
        }

        // 打开瞬间即刻对齐最新图表实时价与持仓快照，避免停留在点击前的旧缓存价
        syncLiveMetrics({ force: true, silent: true });

        renderDrawerHeaderAndSummary();
        populateProtectionTab();
        if (opts.preserveDraft) {
            if (preserveSl !== null && $('pos-ops-sl-input')) $('pos-ops-sl-input').value = preserveSl;
            if (preserveTp !== null && $('pos-ops-tp-input')) $('pos-ops-tp-input').value = preserveTp;
            updateProtectionMetrics();
        }
        populateReduceTab();
        populateAddTab();
        populateTimeoutTab();
        switchTab(initialTab);

        clearInterval(state.liveSyncTimer);
        state.liveSyncTimer = setInterval(() => syncLiveMetrics(), 1000);

        const locked = isWriteLocked();
        document.querySelectorAll('#pos-ops-drawer [data-pos-write-action]').forEach((btn) => {
            btn.disabled = locked;
        });

        $('pos-ops-backdrop')?.classList.add('is-open');
        $('pos-ops-drawer')?.classList.add('is-open');
        $('pos-ops-drawer')?.setAttribute('aria-hidden', 'false');
        syncPickLayoutClasses();
        window.QuantI18n?.apply?.($('pos-ops-drawer'));
    }

    function close() {
        state.open = false;
        state.directDragWithoutDrawer = false;
        state.position = null;
        clearInterval(state.countdownTimer);
        clearInterval(state.liveSyncTimer);
        state.liveSyncTimer = null;
        clearTimeout(state.addPreviewTimer);
        setPickMode(null);
        syncChartPreviewLines();
        $('pos-ops-backdrop')?.classList.remove('is-open');
        $('pos-ops-drawer')?.classList.remove('is-open');
        $('pos-ops-drawer')?.setAttribute('aria-hidden', 'true');
    }

    function bindEvents() {
        $('pos-ops-close')?.addEventListener('click', close);
        $('pos-ops-backdrop')?.addEventListener('click', () => {
            if (!isWideDockedLayout()) close();
        });
        window.addEventListener('resize', () => {
            if (state.open || state.pickTarget) {
                syncPickLayoutClasses();
                if (state.pickTarget) renderFloatingPickBar({ syncInput: false });
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                if ($('pos-ops-high-risk-modal')?.classList.contains('is-open')) closeHighRiskModal(false);
                else if ($('resting-order-modify-modal')?.classList.contains('is-open')) closeModifyRestingOrder();
                else if (state.pickTarget) setPickMode(null, { restoreDraft: true });
                else if (state.open) close();
                return;
            }
            if (state.pickTarget && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                const tag = String(document.activeElement?.tagName || '').toUpperCase();
                const isFloatInput = document.activeElement?.id === 'pos-ops-float-pick-input';
                if (isFloatInput || (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT')) {
                    e.preventDefault();
                    nudgePickedPrice(e.key === 'ArrowUp' ? 1 : -1, Boolean(e.shiftKey));
                }
            }
        });

        document.querySelectorAll('.pos-ops-tab').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.dataset.posOpsTab));
        });

        // 止盈止损输入与快捷按钮
        $('pos-ops-sl-input')?.addEventListener('input', () => {
            updateProtectionMetrics();
            if (state.pickTarget === 'sl') renderFloatingPickBar();
        });
        $('pos-ops-tp-input')?.addEventListener('input', () => {
            updateProtectionMetrics();
            if (state.pickTarget === 'tp') renderFloatingPickBar();
        });
        $('pos-ops-btn-breakeven')?.addEventListener('click', () => {
            const p = state.position;
            if (!p) return;
            const buf = p.entryPrice * 0.0012;
            const be = p.side === 'long' ? p.entryPrice + buf : p.entryPrice - buf;
            $('pos-ops-sl-input').value = be.toFixed(priceDigits(p.entryPrice));
            updateProtectionMetrics();
        });
        document.querySelectorAll('[data-sl-pct]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const p = state.position;
                if (!p) return;
                const pct = Number(btn.dataset.slPct) / 100;
                const ref = p.currentPrice || p.entryPrice;
                const sl = p.side === 'long' ? ref * (1 - pct) : ref * (1 + pct);
                $('pos-ops-sl-input').value = sl.toFixed(priceDigits(ref));
                updateProtectionMetrics();
            });
        });
        document.querySelectorAll('[data-tp-r]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const p = state.position;
                if (!p) return;
                const sl = Number($('pos-ops-sl-input')?.value || p.stopLoss || 0);
                const rDist = sl > 0 ? Math.abs(p.entryPrice - sl) : p.entryPrice * 0.02;
                const mult = Number(btn.dataset.tpR);
                const tp = p.side === 'long' ? p.entryPrice + rDist * mult : p.entryPrice - rDist * mult;
                if (tp > 0) {
                    $('pos-ops-tp-input').value = tp.toFixed(priceDigits(p.entryPrice));
                    updateProtectionMetrics();
                }
            });
        });
        $('pos-ops-btn-clear-tp')?.addEventListener('click', () => {
            $('pos-ops-tp-input').value = '';
            updateProtectionMetrics();
        });
        document.querySelectorAll('[data-pos-pick-price]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.posPickPrice;
                if (state.pickTarget === target) {
                    setPickMode(null);
                } else {
                    setPickMode(target);
                }
            });
        });
        $('pos-ops-pick-cancel')?.addEventListener('click', () => setPickMode(null, { restoreDraft: true }));
        $('pos-ops-float-pick-cancel')?.addEventListener('click', () => setPickMode(null, { restoreDraft: true }));
        $('pos-ops-float-pick-apply')?.addEventListener('click', () => {
            const p = state.position;
            const openForDirect = state.directDragWithoutDrawer && p?.raw;
            setPickMode(null, { keepPositionForDrawer: openForDirect });
            if (openForDirect) {
                openPosition(p.raw, 'protection', { preserveDraft: true });
            }
        });
        $('pos-ops-float-pick-save')?.addEventListener('click', () => void submitProtection({ fromFloatingBar: true }));
        document.querySelectorAll('[data-float-pick-target]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.dataset.floatPickTarget;
                if (next && next !== state.pickTarget) {
                    setPickMode(next);
                }
            });
        });
        $('pos-ops-float-magnet-btn')?.addEventListener('click', () => {
            state.pickMagnet = !state.pickMagnet;
            try { localStorage.setItem(MAGNET_PREF_KEY, state.pickMagnet ? '1' : '0'); } catch {}
            getActiveChartHost().setPickerMagnet?.(state.pickMagnet);
            if (!state.pickMagnet) state.pickSnapped = null;
            renderFloatingPickBar({ syncInput: false });
        });
        $('pos-ops-float-step-down')?.addEventListener('click', (e) => nudgePickedPrice(-1, Boolean(e.shiftKey)));
        $('pos-ops-float-step-up')?.addEventListener('click', (e) => nudgePickedPrice(1, Boolean(e.shiftKey)));
        $('pos-ops-float-pick-input')?.addEventListener('input', (e) => {
            const val = Number(e.target.value);
            if (state.pickTarget && Number.isFinite(val) && val > 0) {
                applyPickedValue(state.pickTarget, val, { snapped: null, syncFloatInput: false });
            }
        });
        $('pos-ops-save-protection')?.addEventListener('click', () => void submitProtection());
        $('pos-ops-verify-protection')?.addEventListener('click', () => void verifyNativeProtection());

        // 减仓 / 平仓
        document.querySelectorAll('[data-reduce-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.reduceMode = btn.dataset.reduceMode;
                syncReduceModeUi();
                updateReducePreview();
            });
        });
        document.querySelectorAll('[data-reduce-pct]').forEach((btn) => {
            btn.addEventListener('click', () => {
                $('pos-ops-reduce-pct').value = btn.dataset.reducePct;
                $('pos-ops-reduce-qty').value = '';
                document.querySelectorAll('[data-reduce-pct]').forEach((b) => b.classList.toggle('is-active', b === btn));
                updateReducePreview();
            });
        });
        $('pos-ops-reduce-pct')?.addEventListener('input', () => {
            $('pos-ops-reduce-qty').value = '';
            const curVal = String($('pos-ops-reduce-pct')?.value || '').trim();
            document.querySelectorAll('[data-reduce-pct]').forEach((b) => {
                b.classList.toggle('is-active', String(b.dataset.reducePct) === curVal);
            });
            updateReducePreview();
        });
        $('pos-ops-reduce-qty')?.addEventListener('input', updateReducePreview);
        $('pos-ops-reduce-limit-input')?.addEventListener('input', updateReducePreview);
        $('pos-ops-submit-reduce')?.addEventListener('click', () => void submitReduce());

        // 加仓
        document.querySelectorAll('[data-add-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.addMode = btn.dataset.addMode;
                syncAddModeUi();
                scheduleAddPreview(60);
            });
        });
        document.querySelectorAll('[data-add-pct]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const p = state.position;
                if (!p) return;
                const pct = Number(btn.dataset.addPct) / 100;
                const est = Math.max(5, Number(((p.marginUsdt || 20) * pct).toFixed(2)));
                $('pos-ops-add-margin').value = String(est);
                scheduleAddPreview(50);
            });
        });
        $('pos-ops-add-margin')?.addEventListener('input', () => scheduleAddPreview());
        $('pos-ops-add-limit-input')?.addEventListener('input', () => scheduleAddPreview());
        $('pos-ops-add-refresh-preview')?.addEventListener('click', () => void runAddPreview());
        $('pos-ops-submit-add')?.addEventListener('click', () => void submitAdd());

        // 时限与托管
        document.querySelectorAll('[data-timeout-delta]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const deltaHours = Number(btn.dataset.timeoutDelta);
                if (Number.isFinite(deltaHours) && deltaHours !== 0) {
                    void submitTimeout({ deltaHours });
                }
            });
        });
        $('pos-ops-to-save-custom')?.addEventListener('click', () => {
            const disable = Boolean($('pos-ops-to-disable')?.checked);
            if (disable) {
                void submitTimeout({ disableAutoTimeout: true });
                return;
            }
            const ms = beijingInputValueToMs($('pos-ops-to-datetime')?.value || '');
            const patch = { disableAutoTimeout: false };
            if (Number.isFinite(ms) && ms > 0) patch.expiresAtMs = ms;
            void submitTimeout(patch);
        });

        // 高危确认弹窗
        $('pos-ops-hr-check')?.addEventListener('change', (e) => {
            if ($('pos-ops-hr-confirm')) $('pos-ops-hr-confirm').disabled = !e.target.checked;
        });
        $('pos-ops-hr-cancel')?.addEventListener('click', () => closeHighRiskModal(false));
        $('pos-ops-hr-confirm')?.addEventListener('click', () => closeHighRiskModal(true));

        // 挂单改价弹窗
        $('mod-order-cancel')?.addEventListener('click', closeModifyRestingOrder);
        $('mod-order-confirm')?.addEventListener('click', () => void submitModifyRestingOrder());

        // 全部撤单按钮
        $('portfolio-cancel-all-orders-btn')?.addEventListener('click', () => void cancelAllOrders());

        const syncPlaceholders = () => {
            const map = {
                'pos-ops-sl-input': '输入止损价',
                'pos-ops-tp-input': '输入止盈价（可留空）',
                'pos-ops-reduce-qty': '留空则按上方比例计算',
                'pos-ops-reduce-limit-input': '输入只减仓限价',
                'pos-ops-add-margin': '输入追加保证金 USDT',
                'pos-ops-add-limit-input': '输入限价',
            };
            for (const [id, key] of Object.entries(map)) {
                const el = $(id);
                if (el) el.placeholder = t(key);
            }
        };
        syncPlaceholders();

        // 双语切换重绘
        document.addEventListener('quant:locale', () => {
            syncPlaceholders();
            if (state.open && state.position) {
                renderDrawerHeaderAndSummary();
                updateProtectionMetrics();
                updateReducePreview();
                updateTimeoutCountdown();
                window.QuantI18n?.apply?.($('pos-ops-drawer'));
            }
            if (state.pickTarget && state.position) {
                renderFloatingPickBar({ syncInput: false });
                window.QuantI18n?.apply?.($('pos-ops-floating-pick-bar'));
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.PositionOpsDrawer = {
        openPosition,
        close,
        syncLiveMetrics,
        cancelOrder,
        cancelAllOrders,
        openModifyRestingOrder,
        handleChartDirectDrag,
        isProtectiveOrder,
        formatStrategyLabel,
        formatApiError,
    };
})();
