/**
 * Quant.AI Shared Frontend Core (P0/P1/P2 Unified Foundation)
 * Provides: escapeHtml, el, downloadBlob, apiFetch (timeout + 401 sync),
 * SyncHealth (real backend heartbeat), Overlay (ref-counted),
 * Modal (ARIA + Escape + focus trap + backdrop close + native confirm dialog),
 * AppNav (URL hash deep-linking + cross-module context navigation),
 * TableKit (sortable headers + CSV export + filter persistence).
 */
(function () {
    'use strict';

    if (window.QuantUI) return;

    // =========================================
    // 1. BASIC UTILITIES
    // =========================================
    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function el(tag, attrs = {}, children = []) {
        const node = document.createElement(tag);
        if (attrs && typeof attrs === 'object') {
            for (const [k, v] of Object.entries(attrs)) {
                if (v == null || v === false) continue;
                if (k === 'className' || k === 'class') node.className = String(v);
                else if (k === 'text') node.textContent = String(v);
                else if (k === 'dataset' && typeof v === 'object') {
                    for (const [dk, dv] of Object.entries(v)) {
                        if (dv != null) node.dataset[dk] = String(dv);
                    }
                } else if (k.startsWith('on') && typeof v === 'function') {
                    node.addEventListener(k.slice(2).toLowerCase(), v);
                } else if (v === true) {
                    node.setAttribute(k, '');
                } else {
                    node.setAttribute(k, String(v));
                }
            }
        }
        const list = Array.isArray(children) ? children : [children];
        for (const child of list) {
            if (child == null || child === false) continue;
            node.appendChild(typeof child === 'string' || typeof child === 'number'
                ? document.createTextNode(String(child))
                : child);
        }
        return node;
    }

    function downloadBlob(content, filename, mimeType = 'application/octet-stream') {
        const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
    }

    function formatTime(value) {
        if (!value) return '--';
        const d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) return String(value);
        try {
            return d.toLocaleTimeString(document.documentElement.lang, { hour12: false, timeZone: 'Asia/Shanghai' });
        } catch {
            return d.toLocaleTimeString(document.documentElement.lang, { hour12: false });
        }
    }

    // Format the public summary only. Recovery requests must keep the original reason.
    const haltMessages = {
        equity_resting_emergency_stop_unconfirmed: '美股永续紧急平仓后，止损单待核验',
        equity_resting_emergency_close_unconfirmed: '美股永续紧急平仓待核验',
        equity_emergency_close_unconfirmed: '美股永续紧急平仓待核验',
        equity_native_stop_quantity_conflict: '美股永续止损数量与持仓不一致',
        equity_breakeven_reattach_failed: '美股永续保本止损恢复失败',
        account_equity_floor_reached: '账户权益达到止损条件。',
        account_max_loss_reached: '账户累计亏损达到上限。',
        native_stop_verification_failed: '原生止损待核验',
    };
    function accountHaltLabel(reason, t) {
        const [code, symbol] = String(reason || '').split(':', 2);
        if (!Object.hasOwn(haltMessages, code)) return null;
        const label = t(haltMessages[code]);
        return code.startsWith('equity_') && symbol && /^[A-Z0-9._-]{1,32}$/.test(symbol)
            ? label + ' · ' + symbol : label;
    }

    function debounce(fn, delayMs = 280) {
        let timer = null;
        return function debounced(...args) {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                fn.apply(this, args);
            }, delayMs);
        };
    }

    // =========================================
    // 2. REAL BACKEND SYNC HEALTH HEARTBEAT
    // =========================================
    const SyncHealth = (() => {
        let lastSuccessAt = 0;
        let consecutiveErrors = 0;
        let lastErrorMessage = '';

        function render() {
            const { t } = QuantI18n;
            const hb = document.querySelector('.top-bar .system-heartbeat');
            const dot = hb?.querySelector('.status-dot');
            const textEl = document.getElementById('sync-health-label');
            const timeEl = document.getElementById('lastUpdate');
            const now = Date.now();

            let state = 'idle';
            let label = '待同步';
            if (consecutiveErrors >= 3) {
                state = 'error';
                label = '异常';
            } else if (consecutiveErrors > 0) {
                state = 'warn';
                label = '重试';
            } else if (lastSuccessAt > 0) {
                const ageSec = Math.floor((now - lastSuccessAt) / 1000);
                if (ageSec > 90) {
                    state = 'warn';
                    label = '延迟';
                } else {
                    state = 'ok';
                    label = '在线';
                }
            } else {
                label = '待同步';
            }

            if (hb) {
                hb.dataset.health = state;
                hb.title = lastSuccessAt
                    ? `${t('最近成功同步: ')}${formatTime(lastSuccessAt)}${lastErrorMessage ? ` | ${t('最近异常: ')}${lastErrorMessage}` : ''}`
                    : (lastErrorMessage ? `${t('最近异常: ')}${lastErrorMessage}` : t('等待首次后端数据同步'));
            }
            if (dot) {
                dot.dataset.health = state;
            }
            if (textEl) {
                textEl.textContent = t(label);
            }
            if (timeEl && lastSuccessAt > 0) {
                timeEl.textContent = formatTime(lastSuccessAt);
                timeEl.title = t('最近成功同步时间 ({seconds}秒前)', { seconds: Math.max(0, Math.floor((now - lastSuccessAt) / 1000)) });
            }
        }

        function recordSuccess() {
            lastSuccessAt = Date.now();
            consecutiveErrors = 0;
            lastErrorMessage = '';
            render();
        }

        function recordError(msg = '') {
            consecutiveErrors += 1;
            lastErrorMessage = String(msg || '请求失败');
            render();
        }

        function getState() {
            return { lastSuccessAt, consecutiveErrors, lastErrorMessage };
        }

        setInterval(() => {
            if (document.visibilityState !== 'hidden' && lastSuccessAt > 0) render();
        }, 5000);

        return { recordSuccess, recordError, render, getState };
    })();

    // =========================================
    // 3. UNIFIED API FETCH (AUTH + TIMEOUT + 401 SYNC)
    // =========================================
    async function apiFetch(url, options = {}) {
        const {
            timeoutMs,
            auth = true,
            trackHealth = true,
            headers: rawHeaders = {},
            signal: externalSignal,
            ...rest
        } = options;

        const method = String(rest.method || 'GET').toUpperCase();
        const effectiveTimeout = Number.isFinite(timeoutMs)
            ? timeoutMs
            : (method === 'GET' || method === 'HEAD' ? 20000 : 35000);

        const headers = new Headers(rawHeaders);
        if (auth) {
            const token = sessionStorage.getItem('auth_token');
            if (token && !headers.has('Authorization')) {
                headers.set('Authorization', `Bearer ${token}`);
            }
        }

        const controller = new AbortController();
        let timedOut = false;
        const timer = effectiveTimeout > 0
            ? setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, effectiveTimeout)
            : null;

        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }

        try {
            const res = await fetch(url, {
                cache: method === 'GET' ? 'no-store' : rest.cache,
                ...rest,
                headers,
                signal: controller.signal
            });
            if (res.status === 401 || res.status === 403) {
                const path = String(url || '');
                const isAuthEndpoint = path.includes('/api/login') || path.includes('/api/auth/');
                if (!isAuthEndpoint && auth && sessionStorage.getItem('auth_token')) {
                    window.monitor?.handleAuthFailureResponse?.(res);
                }
            } else if (trackHealth) {
                if (res.ok) SyncHealth.recordSuccess();
                else if (res.status >= 500) SyncHealth.recordError(`HTTP ${res.status}`);
            }
            return res;
        } catch (error) {
            if (timedOut) {
                if (trackHealth) SyncHealth.recordError('请求超时');
                throw new Error('请求超时，请稍后重试');
            }
            if (trackHealth && error?.name !== 'AbortError') {
                SyncHealth.recordError(error?.message || '网络异常');
            }
            throw error;
        } finally {
            if (timer) clearTimeout(timer);
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }

    // Intercept global window.fetch lightly to:
    // 1. Track backend /api/ sync health & 401 session sync
    // 2. Enforce system-wide write-operation duplicate guard & waiting overlay for all POST/PUT/PATCH/DELETE mutations
    const WRITE_OVERLAY_SKIP_RE = /(\/preview|\/arb-paper\/(preview|simulate)(?:$|\?)|\/arb\/(positions\/preview|recovery\/verify|auth\/step-up|positions\/[^/]+\/reconcile|auto\/evaluate)(?:$|\?)|\/selections\/resolve|\/watchlist\/evaluate|\/board-research\/(observations|runs(\/[^/]+\/cancel)?)(?:$|\?)|\/config\/copilot|\/validate|\/precheck|\/analyze|\/diagnose|\/diagnostic|\/backtest(\/|$)|\/quant-lab\/(run|parse-prompt|diagnose|verify)|\/scanner-lab\/run|\/parse-prompt|\/recommend|\/replay|\/simulate|\/login|\/logout|\/auth\/|\/health|\/heartbeat|\/verify-token)/i;
    const inFlightAutoWrites = new Set();
    let explicitGuardDepth = 0;

    function hasActiveCustomOverlay() {
        try {
            if (typeof Overlay !== 'undefined' && typeof Overlay.getCount === 'function' && Overlay.getCount() > 0) {
                return true;
            }
            const selectors = [
                '[data-custom-busy-overlay]',
                '.ql-busy-overlay',
                '#ql-busy-overlay',
                '#eql-busy-overlay',
                '.quant-local-busy-mask',
            ];
            const nodes = document.querySelectorAll(selectors.join(','));
            for (const node of nodes) {
                if (!node || node.hidden) continue;
                const style = window.getComputedStyle(node);
                if (style && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    return true;
                }
            }
        } catch {
            // ignore DOM inspection error
        }
        return false;
    }

    function inferWriteActionLabel(pathname, method) {
        const p = String(pathname || '').toLowerCase();
        if (p.includes('/api/arb/')) {
            if (p.includes('/auto/')) return '正在执行自动策略治理操作...';
            if (p.includes('/halt') || p.includes('/recovery')) return '正在更新隔离套利熔断状态...';
            if (p.includes('/bindings')) return '正在核验并保存隔离账户绑定...';
            if (p.includes('/reduce') || p.includes('/close')) return '正在提交隔离套利减险/平仓指令...';
            if (p.includes('/conflicts')) return '正在提交账单冲突人工复核...';
            return '正在提交隔离套利执行指令...';
        }
        if (p.includes('/open-position') || p.endsWith('/open')) return '正在提交开仓并挂载原生保护单...';
        if (p.includes('/protection')) return '正在同步交易所原生止损与止盈...';
        if (p.includes('/verify-protection')) return '正在核验交易所原生止损状态...';
        if (p.includes('/reduce') || p.includes('/close')) return '正在提交平仓/减仓指令...';
        if (p.includes('/add')) return '正在执行加仓并同步保护单...';
        if (p.includes('/timeout')) return '正在保存持仓时限与托管策略...';
        if (p.includes('/cancel') || (method === 'DELETE' && p.includes('order'))) return '正在撤销交易所挂单...';
        if (p.includes('/resting-orders') && (method === 'POST' || method === 'PATCH')) return '正在提交/修改限价挂单...';
        if (p.includes('/halt') || p.includes('/recover') || p.includes('/reset')) return '正在执行风控状态更新...';
        if (p.includes('/apply')) return '正在应用参数配置...';
        if (p.includes('/config') || p.includes('/settings') || p.includes('/strategy')) return '正在保存系统配置...';
        return '正在提交保存，请勿重复操作...';
    }

    window.tradeReceiptLabel = function(state, source) {
        if(state==='filled' && (source==='native_stop' || source==='native_take_profit')) state=source;

        const key = {native_stop:'原生止损已成交',native_take_profit:'原生止盈已成交',reconciling:'成交待核验，请勿重复提交',open:'挂单中',filled:'已成交',partially_filled:'部分成交',
            expired:'挂单到期 · 未成交',cancelled:'已撤单',unfilled:'未成交',failed:'执行失败',rejected:'已拒绝',accepted:'已受理',submitting:'提交中',prepared:'准备提交'}[state];
        return key ? window.QuantI18n?.t(key) || key : '';
    };
    if (typeof window.fetch === 'function' && !window.fetch.__quantUiWrapped) {
        const nativeFetch = window.fetch.bind(window);
        const wrappedFetch = function quantFetchProxy(input, init) {
            const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
            const isApi = url.startsWith('/api/') || url.includes('/api/');
            const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
            const isMutation = isApi && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE');

            let tradeRequest=false;
            let autoGuardKey = '';
            let autoOverlayShown = false;
            let slowTimer = null;

            if (isMutation) {
                const pathname = url.split('?')[0];
                if (method==='POST' && /^\/api\/(?:open-position(?:\/limit)?|close-position|positions\/[^/]+\/(?:reduce|add)|tokenized-stock-contracts\/(?:open|resting-orders|positions\/[^/]+\/(?:close|add)))$/.test(pathname)) {
                    tradeRequest=true;
                    const headers = new Headers(init?.headers || input?.headers);
                    let key;
                    try { key=JSON.parse(init?.body)?.idempotencyKey; } catch {}
                    if (!headers.has('Idempotency-Key')) headers.set('Idempotency-Key',key || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'));
                    init={...init,headers};
                }
                const headersObj = init?.headers;
                const noOverlayHeader = headersObj instanceof Headers
                    ? headersObj.get('X-Quant-No-Overlay')
                    : (headersObj && (headersObj['X-Quant-No-Overlay'] || headersObj['x-quant-no-overlay']));
                const skipAuto = Boolean(noOverlayHeader) || WRITE_OVERLAY_SKIP_RE.test(pathname);
                if (!skipAuto) {
                    autoGuardKey = `${method}:${pathname}`;
                    if (inFlightAutoWrites.has(autoGuardKey)) {
                        const t = (k) => (window.QuantI18n ? window.QuantI18n.t(k) : k);
                        return Promise.resolve(new Response(JSON.stringify({
                            success: false,
                            duplicateBlocked: true,
                            message: t('当前操作正在提交中，请勿重复点击'),
                        }), {
                            status: 429,
                            headers: { 'Content-Type': 'application/json; charset=utf-8' },
                        }));
                    }
                    inFlightAutoWrites.add(autoGuardKey);
                    if (explicitGuardDepth === 0 && !hasActiveCustomOverlay()) {
                        autoOverlayShown = true;
                        const label = inferWriteActionLabel(pathname, method);
                        Overlay.show(label);
                        slowTimer = setTimeout(() => {
                            if (autoOverlayShown) {
                                Overlay.updateMessage(`${label}（响应较慢，请勿重复提交）`);
                            }
                        }, 7000);
                    }
                }
            }

            const releaseAutoGuard = () => {
                if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; }
                if (autoGuardKey) {
                    inFlightAutoWrites.delete(autoGuardKey);
                    autoGuardKey = '';
                }
                if (autoOverlayShown) {
                    autoOverlayShown = false;
                    Overlay.hide();
                }
            };

            let p;
            try {
                p = nativeFetch(input, init);
            } catch (syncErr) {
                releaseAutoGuard();
                throw syncErr;
            }
            if (!isApi) return p;
            return p.then((res) => {
                releaseAutoGuard();
                if (res.ok) {
                    SyncHealth.recordSuccess();
                } else if (res.status >= 500) {
                    SyncHealth.recordError(`HTTP ${res.status}`);
                } else if ((res.status === 401 || res.status === 403) && sessionStorage.getItem('auth_token')) {
                    const isAuth = url.includes('/api/login') || url.includes('/api/auth/') || url.includes('/api/logout') || url.includes('/api/arb/auth/step-up');
                    const isOptional = url.includes('/api/scanner/review/') || url.includes('/api/agent/');
                    if (!isAuth && !isOptional && window.monitor?.isLoggedIn) {
                        // Let caller inspect response first; if session is genuinely expired and still logged in on microtask, sync state
                        const authHeader = (init?.headers && (init.headers.Authorization || init.headers.authorization || (init.headers instanceof Headers ? init.headers.get('Authorization') : ''))) || '';
                        if (authHeader) {
                            const isArbRoute = url.includes('/api/arb/');
                            if (isArbRoute && res.status === 401) {
                                // Isolated step-up auth failures on /api/arb/* return 401 with code=step_up_auth_failed; never kick out main dashboard session!
                                res.clone().json().then((body) => {
                                    const code = String(body?.code || '');
                                    if (code === 'step_up_auth_failed' || code.startsWith('ipc_')) return;
                                    if (window.monitor?.isLoggedIn) {
                                        window.monitor.clearAuthSession('会话已失效，请重新登录', 'error');
                                    }
                                }).catch(() => {});
                            } else {
                                queueMicrotask(() => {
                                    if (window.monitor?.isLoggedIn && res.status === 401) {
                                        window.monitor.clearAuthSession('会话已失效，请重新登录', 'error');
                                    }
                                });
                            }
                        }
                    }
                }
                return res;
            }, (err) => {
                releaseAutoGuard();
                if (err?.name !== 'AbortError') SyncHealth.recordError(err?.message || '网络异常');
                if(tradeRequest)return new Response(JSON.stringify({success:false,state:'reconciling'}),{status:202,headers:{'Content-Type':'application/json'}});
                throw err;
            });
        };
        wrappedFetch.__quantUiWrapped = true;
        window.fetch = wrappedFetch;
    }

    // =========================================
    // 4. REF-COUNTED GLOBAL OVERLAY & SYSTEM-WIDE ACTION GUARD
    // =========================================
    const Overlay = (() => {
        let count = 0;
        const messages = [];

        function show(text = '处理中...') {
            count += 1;
            messages.push(String(text || '处理中...'));
            const ov = document.getElementById('global-overlay');
            const tx = document.getElementById('overlay-text');
            if (tx) QuantI18n.bind(tx, messages[messages.length - 1]);
            if (ov) {
                ov.style.display = 'flex';
                ov.setAttribute('aria-busy', 'true');
            }
        }

        function updateMessage(text) {
            if (count <= 0) return;
            const msg = String(text || '处理中...');
            if (messages.length > 0) messages[messages.length - 1] = msg;
            const tx = document.getElementById('overlay-text');
            if (tx) QuantI18n.bind(tx, msg);
        }

        function hide(force = false) {
            if (force) {
                count = 0;
                messages.length = 0;
            } else {
                count = Math.max(0, count - 1);
                if (messages.length > 0) messages.pop();
            }
            const ov = document.getElementById('global-overlay');
            const tx = document.getElementById('overlay-text');
            if (count <= 0) {
                if (ov) {
                    ov.style.display = 'none';
                    ov.removeAttribute('aria-busy');
                }
            } else if (tx && messages.length > 0) {
                QuantI18n.bind(tx, messages[messages.length - 1]);
            }
        }

        return { show, updateMessage, hide, getCount: () => count, isVisible: () => count > 0 };
    })();

    /**
     * 全系统写操作统一防重提交与等待遮罩守卫（支持局部遮罩 / 全局遮罩 / 按钮锁定 / 慢响应提示）
     */
    const ActionGuard = (() => {
        const activeKeys = new Set();

        function attachLocalMask(targetEl, label) {
            if (!targetEl || !(targetEl instanceof HTMLElement)) return null;
            const pos = window.getComputedStyle(targetEl).position;
            const prevInlinePos = targetEl.style.position;
            if (!pos || pos === 'static') {
                targetEl.style.position = 'relative';
            }
            targetEl.setAttribute('aria-busy', 'true');
            targetEl.classList.add('quant-busy-host');

            const mask = document.createElement('div');
            mask.className = 'quant-local-busy-mask';
            mask.setAttribute('role', 'status');
            mask.setAttribute('aria-live', 'polite');
            const t = (k) => (window.QuantI18n ? window.QuantI18n.t(k) : k);
            mask.innerHTML = `
                <div class="quant-local-busy-card">
                    <span class="quant-local-busy-spinner" aria-hidden="true"></span>
                    <div class="quant-local-busy-copy">
                        <strong class="quant-local-busy-text">${escapeHtml(t(label || '正在处理，请稍候...'))}</strong>
                        <span class="quant-local-busy-sub" hidden></span>
                    </div>
                </div>
            `;
            targetEl.appendChild(mask);
            return {
                setSlowHint(hint) {
                    const sub = mask.querySelector('.quant-local-busy-sub');
                    if (sub) {
                        sub.textContent = t(hint);
                        sub.hidden = !hint;
                    }
                },
                destroy() {
                    mask.remove();
                    targetEl.removeAttribute('aria-busy');
                    targetEl.classList.remove('quant-busy-host');
                    if (prevInlinePos !== undefined && (!pos || pos === 'static')) {
                        targetEl.style.position = prevInlinePos;
                    }
                },
            };
        }

        async function run(options, fn) {
            const opts = typeof options === 'function' ? {} : (options || {});
            const task = typeof options === 'function' ? options : fn;
            if (typeof task !== 'function') return { skipped: true };

            const key = String(opts.key || 'default_write_action');
            if (activeKeys.has(key)) {
                return { skipped: true, duplicateBlocked: true };
            }
            activeKeys.add(key);
            explicitGuardDepth += 1;

            const useOverlay = opts.overlay !== false;
            const scope = !useOverlay ? 'none' : (opts.scope === 'global' || !opts.targetEl ? 'global' : 'local');
            const label = String(opts.label || '正在提交，请稍候...');
            const slowHint = String(opts.slowHint || '交易所/服务响应较慢，请勿重复提交或刷新页面');
            const btn = opts.button instanceof HTMLElement ? opts.button : null;
            const prevBtnDisabled = btn ? Boolean(btn.disabled) : false;

            if (btn) {
                btn.disabled = true;
                btn.dataset.actionBusy = '1';
            }

            let localMask = null;
            if (scope === 'global') {
                Overlay.show(label);
            } else if (scope === 'local') {
                localMask = attachLocalMask(opts.targetEl, label);
            }

            const slowTimer = useOverlay ? setTimeout(() => {
                if (scope === 'global') {
                    const t = (k) => (window.QuantI18n ? window.QuantI18n.t(k) : k);
                    Overlay.updateMessage(`${t(label)} (${t(slowHint)})`);
                } else if (localMask) {
                    localMask.setSlowHint(slowHint);
                }
            }, Number(opts.slowThresholdMs || 6500)) : null;

            try {
                const value = await task();
                return { skipped: false, value };
            } finally {
                if (slowTimer) clearTimeout(slowTimer);
                if (scope === 'global') {
                    Overlay.hide();
                } else if (localMask) {
                    localMask.destroy();
                }
                if (btn) {
                    btn.disabled = prevBtnDisabled;
                    delete btn.dataset.actionBusy;
                }
                explicitGuardDepth = Math.max(0, explicitGuardDepth - 1);
                activeKeys.delete(key);
            }
        }

        return {
            run,
            isBusy: (key) => (key ? activeKeys.has(String(key)) : activeKeys.size > 0 || inFlightAutoWrites.size > 0),
        };
    })();

    // =========================================
    // 5. UNIFIED MODAL ACCESSIBILITY, ESC, FOCUS TRAP & CONFIRM DIALOG
    // =========================================
    const Modal = (() => {
        const BACKDROP_CLOSABLE_IDS = new Set([
            'decision-modal',
            'scanner-perf-modal'
        ]);
        const CANCEL_BUTTON_MAP = {
            'decision-modal': '#decision-modal-close',
            'scanner-perf-modal': '#scanner-perf-close',
            'paper-action-confirm-modal': '#paper-action-confirm-cancel',
            'cb-reset-confirm-modal': '#cb-reset-cancel',
            'init-data-confirm-modal': '#init-data-cancel',
            'reset-config-confirm-modal': '#reset-config-cancel',
            'config-backup-import-modal': '#config-backup-import-cancel',
            'reset-data-confirm-modal': '#reset-data-cancel',
            'manual-order-modal': '#manual-order-cancel',
            'mode-confirm-modal': '#mode-confirm-cancel',
            'scalp-optimization-apply-confirm-modal': '#scalp-optimization-apply-confirm-cancel',
            'close-confirm-modal': '#close-confirm-cancel',
            'filter-config-modal': '#filter-config-cancel',
            'preset-preview-modal': '#preset-preview-cancel',
        };

        const focusReturnStack = new Map();
        const confirmQueue = [];
        let activeConfirm = null;

        function getFocusable(root) {
            return Array.from(root.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'))
                .filter((el) => !el.disabled && !el.hidden && el.getClientRects().length > 0);
        }

        function closeModalElement(modal) {
            if (!modal) return;
            const cancelSel = CANCEL_BUTTON_MAP[modal.id];
            const cancelBtn = cancelSel ? modal.querySelector(cancelSel) : null;
            if (cancelBtn) {
                cancelBtn.click();
            } else {
                modal.classList.remove('show');
            }
        }

        function enhanceModals() {
            const modals = document.querySelectorAll('.modal');
            modals.forEach((modal) => {
                if (!modal.getAttribute('role')) modal.setAttribute('role', 'dialog');
                if (!modal.getAttribute('aria-modal')) modal.setAttribute('aria-modal', 'true');
                if (!modal.getAttribute('aria-labelledby')) {
                    const heading = modal.querySelector('h2, h3, .panel-title');
                    if (heading) {
                        if (!heading.id) heading.id = `${modal.id || 'modal'}-heading`;
                        modal.setAttribute('aria-labelledby', heading.id);
                    }
                }
                if (!modal.dataset.quantModalBound) {
                    modal.dataset.quantModalBound = '1';
                    // Backdrop click for non-destructive info modals
                    modal.addEventListener('click', (event) => {
                        if (event.target === modal && BACKDROP_CLOSABLE_IDS.has(modal.id)) {
                            closeModalElement(modal);
                        }
                    });
                    // Focus trap inside open modal
                    modal.addEventListener('keydown', (event) => {
                        if (event.key !== 'Tab' || !modal.classList.contains('show')) return;
                        const focusables = getFocusable(modal);
                        if (focusables.length === 0) return;
                        const first = focusables[0];
                        const last = focusables[focusables.length - 1];
                        if (event.shiftKey && document.activeElement === first) {
                            event.preventDefault();
                            last.focus();
                        } else if (!event.shiftKey && document.activeElement === last) {
                            event.preventDefault();
                            first.focus();
                        }
                    });
                    // Track show/hide to manage focus enter/return automatically
                    const mo = new MutationObserver(() => {
                        const isOpen = modal.classList.contains('show');
                        if (isOpen && !focusReturnStack.has(modal)) {
                            focusReturnStack.set(modal, document.activeElement instanceof HTMLElement ? document.activeElement : null);
                            requestAnimationFrame(() => {
                                if (!modal.classList.contains('show')) return;
                                if (modal.contains(document.activeElement)) return;
                                const focusables = getFocusable(modal);
                                const target = modal.querySelector('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])') || focusables[0];
                                target?.focus?.();
                            });
                        } else if (!isOpen && focusReturnStack.has(modal)) {
                            const prev = focusReturnStack.get(modal);
                            focusReturnStack.delete(modal);
                            if (prev && prev.isConnected && prev.getClientRects().length > 0) {
                                prev.focus();
                            }
                        }
                    });
                    mo.observe(modal, { attributes: true, attributeFilter: ['class'] });
                }
            });
        }

        // Global Escape closes the topmost open custom .modal
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            // Native <dialog> handles Escape natively
            const openDialogs = document.querySelectorAll('dialog[open]');
            if (openDialogs.length > 0) return;
            const openModals = Array.from(document.querySelectorAll('.modal.show'));
            if (openModals.length === 0) return;
            const top = openModals[openModals.length - 1];
            event.preventDefault();
            closeModalElement(top);
        });

        function ensureConfirmDialog() {
            let dlg = document.getElementById('quant-ui-confirm-dialog');
            if (dlg) return dlg;
            dlg = el('dialog', { id: 'quant-ui-confirm-dialog', className: 'quant-confirm-dialog', 'aria-labelledby': 'quant-ui-confirm-title' }, [
                el('div', { className: 'quant-confirm-inner' }, [
                    el('h3', { id: 'quant-ui-confirm-title', className: 'panel-title', text: '操作确认' }),
                    el('p', { id: 'quant-ui-confirm-message', className: 'quant-confirm-message' }),
                    el('p', { id: 'quant-ui-confirm-detail', className: 'quant-confirm-detail', hidden: true }),
                    el('label', { id: 'quant-ui-confirm-field', hidden: true }, [
                        el('span', { className: 'stat-label', 'data-i18n': true, text: '逐字输入确认短语' }),
                        el('input', { type:'text', className:'cyber-input', id:'quant-ui-confirm-input',
                            autocomplete:'off', autocapitalize:'off', spellcheck:'false', translate:'no',
                            'aria-describedby':'quant-ui-confirm-message' })
                    ]),
                    el('div', { className: 'quant-confirm-actions' }, [
                        el('button', { type: 'button', id: 'quant-ui-confirm-cancel', className: 'cyber-btn btn-muted', text: '取消' }),
                        el('button', { type: 'button', id: 'quant-ui-confirm-ok', className: 'cyber-btn', text: '确认' })
                    ])
                ])
            ]);
            document.body.appendChild(dlg);

            const input = dlg.querySelector('#quant-ui-confirm-input');
            const matches = () => activeConfirm && (activeConfirm.opts.phrase === undefined ||
                (typeof activeConfirm.opts.phrase === 'string' && activeConfirm.opts.phrase.length > 0 &&
                    input.value === activeConfirm.opts.phrase));
            input.addEventListener('input', () => {
                dlg.querySelector('#quant-ui-confirm-ok').disabled = !matches();
            });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && matches()) {
                    e.preventDefault();
                    finish(true);
                }
            });
            const finish = (confirmed) => {
                if (confirmed && !matches()) return;
                input.value = '';
                const current = activeConfirm;
                activeConfirm = null;
                if (dlg.open) dlg.close();
                if (current) current.resolve(Boolean(confirmed));
                pumpConfirmQueue();
            };

            dlg.querySelector('#quant-ui-confirm-cancel').addEventListener('click', () => finish(false));
            dlg.querySelector('#quant-ui-confirm-ok').addEventListener('click', () => finish(true));
            dlg.addEventListener('cancel', (e) => {
                e.preventDefault();
                finish(false);
            });
            return dlg;
        }

        function pumpConfirmQueue() {
            if (activeConfirm || confirmQueue.length === 0) return;
            activeConfirm = confirmQueue.shift();
            const dlg = ensureConfirmDialog();
            const { title = '请确认操作', message = '', detail = '', confirmText = '确认', cancelText = '取消', tone = 'default' } = activeConfirm.opts;
            dlg.querySelector('#quant-ui-confirm-title').textContent = title;
            dlg.querySelector('#quant-ui-confirm-message').textContent = message;
            const detailEl = dlg.querySelector('#quant-ui-confirm-detail');
            detailEl.textContent = detail;
            detailEl.hidden = !detail;
            dlg.querySelector('#quant-ui-confirm-cancel').textContent = cancelText;
            const okBtn = dlg.querySelector('#quant-ui-confirm-ok');
            const typed = activeConfirm.opts.phrase !== undefined;
            const input = dlg.querySelector('#quant-ui-confirm-input');
            dlg.querySelector('#quant-ui-confirm-field').hidden = !typed;
            input.value = '';
            input.disabled = !typed;
            okBtn.disabled = typed;
            okBtn.textContent = confirmText;
            okBtn.className = `cyber-btn${tone === 'danger' ? ' btn-danger' : tone === 'warning' ? ' ops-btn-warning' : ''}`;
            if (typeof dlg.showModal === 'function') {
                dlg.showModal();
            } else {
                dlg.setAttribute('open', '');
            }
            window.QuantI18n?.apply?.(dlg);
            if (typed) input.focus();
        }

        function confirm(opts) {
            const normalized = typeof opts === 'string' ? { message: opts } : (opts || {});
            return new Promise((resolve) => {
                confirmQueue.push({ opts: normalized, resolve });
                pumpConfirmQueue();
            });
        }

        return { enhanceModals, confirm, closeModalElement };
    })();

    // =========================================
    // 6. APP NAVIGATION & URL HASH DEEP-LINKING
    // =========================================
    const AppNav = (() => {
        function parseHash() {
            const raw = String(window.location.hash || '').replace(/^#/, '');
            if (!raw || !raw.includes('=')) return {};
            const params = new URLSearchParams(raw);
            return {
                tab: params.get('tab') || '',
                subTab: params.get('sub') || '',
                symbol: params.get('symbol') || '',
                focus: params.get('focus') || ''
            };
        }

        function writeHash({ tab, subTab, symbol }) {
            try {
                const params = new URLSearchParams();
                if (tab) params.set('tab', tab);
                if (subTab) params.set('sub', subTab);
                if (symbol) params.set('symbol', symbol);
                const next = `#${params.toString()}`;
                if (window.location.hash !== next) {
                    history.replaceState(null, '', next);
                }
            } catch {}
        }

        function normalizeSymbol(sym) {
            return String(sym || '').trim().toUpperCase().replace(/[_-]?USDT$/i, '');
        }

        function go({ tab, subTab, symbol, focus, updateHash = true, onReady } = {}) {
            if (tab) {
                const btn = document.querySelector(`.main-tab-btn[data-tab="${tab}"]`);
                const btnHidden = !btn || btn.hidden || btn.style.display === 'none' || Boolean(btn.closest('[hidden]'));
                if (btnHidden) return false;
                btn.click();
            }

            if (subTab) {
                if (tab === 'tab-config') {
                    const subBtn = document.querySelector(`#tab-config .tab-btn[data-tab="${subTab}"]`);
                    subBtn?.click();
                } else if (tab === 'tab-quant') {
                    const quantBtn = document.querySelector(`#quant-workspace .quant-view-button[data-quant-view="${subTab}"]`);
                    quantBtn?.click();
                } else if (tab === 'tab-intelligent-backtest') {
                    const btnId = subTab === 'scanner'
                        ? 'lab-scan'
                        : subTab === 'us_equity'
                            ? 'lab-us-equity'
                            : 'lab-quant';
                    const btBtn = document.getElementById(btnId);
                    btBtn?.click();
                }
            }

            const cleanSym = normalizeSymbol(symbol);
            if (cleanSym) {
                if (tab === 'tab-portfolio') {
                    if (typeof window.monitor?.setTradeChartSymbolValue === 'function') {
                        window.monitor.setTradeChartSymbolValue(cleanSym, { triggerChange: true });
                    } else {
                        const symSel = document.getElementById('trade-chart-symbol');
                        if (symSel) {
                            symSel.value = cleanSym;
                            symSel.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                    }
                } else if (tab === 'tab-ai-logs') {
                    const searchInput = document.getElementById('decisions-search');
                    if (searchInput) {
                        searchInput.value = cleanSym;
                        window.monitor?.applyDecisionSearch?.();
                    }
                } else if (tab === 'tab-diagnostics') {
                    const diagSym = document.getElementById('diagnostics-symbol');
                    if (diagSym) {
                        diagSym.value = cleanSym;
                        diagSym.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                } else if (tab === 'tab-scan') {
                    const scanSym = document.getElementById('scan-symbol');
                    if (scanSym) {
                        scanSym.value = cleanSym;
                        scanSym.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                }
            }

            if (focus) {
                setTimeout(() => {
                    const target = document.getElementById(focus);
                    if (target) {
                        const details = target.closest('details');
                        if (details) details.open = true;
                        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        if (typeof target.focus === 'function') target.focus({ preventScroll: true });
                    }
                }, 120);
            }

            if (updateHash && tab) {
                writeHash({ tab, subTab, symbol: cleanSym });
            }

            if (typeof onReady === 'function') {
                setTimeout(() => {
                    try { onReady({ tab, subTab, symbol: cleanSym }); } catch {}
                }, 80);
            }
            return true;
        }

        function syncFromHash() {
            const state = parseHash();
            if (state.tab) {
                go({ ...state, updateHash: false });
                return true;
            }
            return false;
        }

        return { go, parseHash, writeHash, syncFromHash, normalizeSymbol };
    })();

    // =========================================
    // 7. UNIVERSAL TABLE ENHANCEMENTS (SORT + CSV EXPORT + FILTER PERSISTENCE)
    // =========================================
    const TableKit = (() => {
        function parseCellSortValue(text) {
            const raw = String(text || '').trim();
            if (!raw || raw === '--' || raw === '-' || raw === '—') return { type: 'empty', val: Number.NEGATIVE_INFINITY };
            // Try timestamp (YYYY-MM-DD HH:mm:ss or ISO)
            if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(raw)) {
                const ts = Date.parse(raw.replace(' ', 'T'));
                if (!Number.isNaN(ts)) return { type: 'num', val: ts };
            }
            // Try numeric (strip $, %, +, commas, x, ms, s, USDT)
            const cleaned = raw.replace(/[,$%+]/g, '').replace(/(?:USDT|USD|ms|s|x)$/i, '').trim();
            if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
                return { type: 'num', val: Number(cleaned) };
            }
            return { type: 'str', val: raw.toLowerCase() };
        }

        function sortTableByColumn(table, colIdx) {
            const tbody = table.tBodies?.[0];
            if (!tbody) return;
            const rows = Array.from(tbody.rows).filter((r) => !r.classList.contains('portfolio-empty-row') && r.cells.length > colIdx);
            if (rows.length <= 1) return;

            const headers = Array.from(table.tHead?.rows?.[0]?.cells || []);
            const targetTh = headers[colIdx];
            const currentDir = targetTh?.getAttribute('aria-sort');
            const nextDir = currentDir === 'ascending' ? 'descending' : 'ascending';

            headers.forEach((th) => th.removeAttribute('aria-sort'));
            if (targetTh) targetTh.setAttribute('aria-sort', nextDir);

            const mul = nextDir === 'ascending' ? 1 : -1;
            rows.sort((a, b) => {
                const av = parseCellSortValue(QuantI18n.sourceText(a.cells[colIdx]));
                const bv = parseCellSortValue(QuantI18n.sourceText(b.cells[colIdx]));
                if (av.type === 'empty' && bv.type === 'empty') return 0;
                if (av.type === 'empty') return 1;
                if (bv.type === 'empty') return -1;
                if (av.type === 'num' && bv.type === 'num') return (av.val - bv.val) * mul;
                return String(av.val).localeCompare(String(bv.val), 'zh-CN') * mul;
            });

            const frag = document.createDocumentFragment();
            rows.forEach((r) => frag.appendChild(r));
            tbody.appendChild(frag);
        }

        function exportTableCsv(table, filenamePrefix = 'quant-table') {
            if (!table) return;
            const lines = [];
            const headerCells = Array.from(table.tHead?.rows?.[0]?.cells || []);
            if (headerCells.length > 0) {
                lines.push(headerCells.map((th) => `"${QuantI18n.sourceText(th).replace(/[▲▼↕]/g, '').trim().replace(/"/g, '""')}"`).join(','));
            }
            const rows = Array.from(table.tBodies?.[0]?.rows || []);
            rows.forEach((row) => {
                if (row.cells.length <= 1) return;
                const cols = Array.from(row.cells).map((td) => `"${QuantI18n.sourceText(td).replace(/\s+/g, ' ').trim().replace(/"/g, '""')}"`);
                lines.push(cols.join(','));
            });
            if (lines.length <= 1) {
                window.monitor?.showToast?.('导出', '当前表格暂无可导出数据', 'error');
                return;
            }
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            downloadBlob(`\uFEFF${lines.join('\n')}`, `${filenamePrefix}-${stamp}.csv`, 'text/csv;charset=utf-8;');
            window.monitor?.showToast?.('导出成功', `已导出 ${lines.length - 1} 条记录`, 'success');
        }

        function bindSortableTables() {
            document.addEventListener('click', (event) => {
                const th = event.target.closest('thead th');
                if (!th) return;
                const table = th.closest('table');
                if (!table || table.dataset.noSort === 'true') return;
                if (QuantI18n.sourceText(th).trim() === '操作' || th.dataset.noSort === 'true') return;
                const row = th.parentElement;
                if (!row) return;
                const colIdx = Array.from(row.cells).indexOf(th);
                if (colIdx >= 0) sortTableByColumn(table, colIdx);
            });
        }

        function bindFilterPersistence(ids = []) {
            ids.forEach((id) => {
                const input = document.getElementById(id);
                if (!input || input.dataset.persistBound) return;
                input.dataset.persistBound = '1';
                const key = `quant_filter:${id}`;
                try {
                    const saved = localStorage.getItem(key);
                    if (saved !== null && saved !== '' && input.value !== saved) {
                        if (input.tagName === 'SELECT') {
                            const hasOption = Array.from(input.options).some((o) => o.value === saved);
                            if (hasOption) input.value = saved;
                        } else if (input.type === 'checkbox') {
                            input.checked = saved === '1';
                        } else {
                            input.value = saved;
                        }
                    }
                } catch {}
                const save = () => {
                    try {
                        const val = input.type === 'checkbox' ? (input.checked ? '1' : '0') : String(input.value || '');
                        localStorage.setItem(key, val);
                    } catch {}
                };
                input.addEventListener('change', save);
                if (input.tagName === 'INPUT' && input.type !== 'checkbox') {
                    input.addEventListener('input', debounce(save, 300));
                }
            });
        }

        return { sortTableByColumn, exportTableCsv, bindSortableTables, bindFilterPersistence };
    })();

    // =========================================
    // 8. K-LINE VISIBLE RANGE EXTREMA OVERLAY
    // =========================================
    const KlineExtremaOverlay = (() => {
        function defaultFormatPrice(price) {
            const n = Number(price);
            if (!Number.isFinite(n)) return '--';
            const abs = Math.abs(n);
            if (abs >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            if (abs >= 1) return n.toFixed(4).replace(/\.?0+$/, '');
            if (abs >= 0.01) return n.toFixed(5);
            return n.toFixed(7);
        }

        function attach({ chart, series, container, formatPrice } = {}) {
            if (!chart || !series || !container) return null;
            const host = container.parentElement || container;
            const hostStyle = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(host) : null;
            if (hostStyle && hostStyle.position === 'static') {
                host.style.position = 'relative';
            }

            let layer = host.querySelector(':scope > .kline-extrema-layer');
            if (!layer) {
                layer = document.createElement('div');
                layer.className = 'kline-extrema-layer';
                layer.setAttribute('aria-hidden', 'true');
                host.appendChild(layer);
            }

            const makePoint = (kind) => {
                const root = document.createElement('div');
                root.className = `kline-extrema-point kline-extrema-${kind}`;
                root.dataset.kind = kind;
                root.hidden = true;
                const dot = document.createElement('span');
                dot.className = 'kline-extrema-dot';
                const tag = document.createElement('span');
                tag.className = 'kline-extrema-tag';
                const stem = document.createElement('span');
                stem.className = 'kline-extrema-stem';
                const badge = document.createElement('span');
                badge.className = 'kline-extrema-badge';
                const kindLabel = document.createElement('span');
                kindLabel.className = 'kline-extrema-kind';
                const priceLabel = document.createElement('span');
                priceLabel.className = 'kline-extrema-price';
                badge.append(kindLabel, priceLabel);
                tag.append(stem, badge);
                root.append(dot, tag);
                layer.appendChild(root);
                return { root, dot, tag, stem, badge, kindLabel, priceLabel };
            };

            const highEl = makePoint('high');
            const lowEl = makePoint('low');

            let candles = [];
            let rafId = 0;
            let destroyed = false;
            let pointerDragging = false;
            const fmt = typeof formatPrice === 'function' ? formatPrice : defaultFormatPrice;
            const t = (key) => (window.QuantI18n && typeof window.QuantI18n.t === 'function' ? window.QuantI18n.t(key) : key);

            const hideAll = () => {
                highEl.root.hidden = true;
                lowEl.root.hidden = true;
            };

            const findVisibleExtrema = (plotWidth) => {
                if (!candles.length || plotWidth <= 0) return null;
                const timeScale = chart.timeScale();
                let startIdx = 0;
                let endIdx = candles.length - 1;
                const logical = typeof timeScale.getVisibleLogicalRange === 'function'
                    ? timeScale.getVisibleLogicalRange()
                    : null;
                if (logical && Number.isFinite(logical.from) && Number.isFinite(logical.to)) {
                    startIdx = Math.max(0, Math.floor(logical.from) - 1);
                    endIdx = Math.min(candles.length - 1, Math.ceil(logical.to) + 1);
                } else {
                    const range = typeof timeScale.getVisibleRange === 'function'
                        ? timeScale.getVisibleRange()
                        : null;
                    if (range && Number.isFinite(Number(range.from)) && Number.isFinite(Number(range.to))) {
                        const from = Number(range.from);
                        const to = Number(range.to);
                        let foundStart = -1;
                        let foundEnd = -1;
                        for (let i = 0; i < candles.length; i++) {
                            const tm = Number(candles[i].time);
                            if (tm >= from && tm <= to) {
                                if (foundStart < 0) foundStart = i;
                                foundEnd = i;
                            }
                        }
                        if (foundStart >= 0) {
                            startIdx = foundStart;
                            endIdx = foundEnd;
                        }
                    }
                }

                let highItem = null;
                let lowItem = null;
                for (let i = startIdx; i <= endIdx; i++) {
                    const bar = candles[i];
                    if (!bar) continue;
                    const tm = Number(bar.time);
                    const high = Number(bar.high);
                    const low = Number(bar.low);
                    if (!Number.isFinite(tm) || !Number.isFinite(high) || !Number.isFinite(low)) continue;
                    const x = timeScale.timeToCoordinate(tm);
                    if (x === null || !Number.isFinite(x) || x < 0 || x > plotWidth) continue;
                    if (!highItem || high >= highItem.price) {
                        highItem = { time: tm, price: high, x };
                    }
                    if (!lowItem || low <= lowItem.price) {
                        lowItem = { time: tm, price: low, x };
                    }
                }
                return (highItem || lowItem) ? { high: highItem, low: lowItem } : null;
            };

            const renderNow = () => {
                rafId = 0;
                if (destroyed) return;
                if (!candles.length || !container.clientWidth || !container.clientHeight) {
                    hideAll();
                    return;
                }
                const timeScale = chart.timeScale();
                const paneSize = typeof chart.paneSize === 'function' ? chart.paneSize() : null;
                const timeScaleWidth = typeof timeScale.width === 'function' ? timeScale.width() : 0;
                const timeScaleHeight = typeof timeScale.height === 'function' ? timeScale.height() : 26;
                const plotWidth = timeScaleWidth > 0
                    ? timeScaleWidth
                    : (paneSize?.width > 0 ? paneSize.width : Math.max(0, container.clientWidth - 64));
                const plotHeight = paneSize?.height > 0
                    ? paneSize.height
                    : Math.max(0, container.clientHeight - timeScaleHeight);

                if (plotWidth <= 20 || plotHeight <= 20) {
                    hideAll();
                    return;
                }

                layer.style.left = `${container.offsetLeft}px`;
                layer.style.top = `${container.offsetTop}px`;
                layer.style.width = `${plotWidth}px`;
                layer.style.height = `${plotHeight}px`;

                const extrema = findVisibleExtrema(plotWidth);
                if (!extrema) {
                    hideAll();
                    return;
                }

                const highY = extrema.high ? series.priceToCoordinate(extrema.high.price) : null;
                const lowY = extrema.low ? series.priceToCoordinate(extrema.low.price) : null;
                const sameSpot = Boolean(
                    extrema.high && extrema.low
                    && Math.abs(extrema.high.x - extrema.low.x) < 120
                    && highY !== null && lowY !== null
                    && Math.abs(lowY - highY) < 22
                );

                const place = (slot, item, rawY, kind, verticalNudge) => {
                    if (!item || rawY === null || !Number.isFinite(rawY) || rawY < -2 || rawY > plotHeight + 2) {
                        slot.root.hidden = true;
                        return;
                    }
                    const y = Math.max(4, Math.min(plotHeight - 4, rawY));
                    const alignLeft = item.x > plotWidth * 0.5;
                    slot.root.classList.toggle('is-left', alignLeft);
                    slot.root.classList.toggle('is-right', !alignLeft);
                    slot.root.style.left = `${item.x.toFixed(1)}px`;
                    slot.root.style.top = `${y.toFixed(1)}px`;

                    let badgeOffsetY = verticalNudge;
                    if (y + badgeOffsetY < 12) badgeOffsetY = Math.max(0, 12 - y);
                    else if (y + badgeOffsetY > plotHeight - 12) badgeOffsetY = Math.min(0, (plotHeight - 12) - y);
                    slot.tag.style.setProperty('--extrema-offset-y', `${badgeOffsetY.toFixed(1)}px`);

                    slot.kindLabel.textContent = t(kind === 'high' ? '高' : '低');
                    slot.priceLabel.textContent = fmt(item.price);
                    slot.root.dataset.price = String(item.price);
                    slot.root.dataset.time = String(item.time);
                    slot.root.hidden = false;
                };

                place(highEl, extrema.high, highY, 'high', sameSpot ? -11 : 0);
                place(lowEl, extrema.low, lowY, 'low', sameSpot ? 11 : 0);
            };

            const scheduleRender = () => {
                if (destroyed || rafId) return;
                rafId = requestAnimationFrame(renderNow);
            };

            const timeScale = chart.timeScale();
            if (typeof timeScale.subscribeVisibleLogicalRangeChange === 'function') {
                timeScale.subscribeVisibleLogicalRangeChange(scheduleRender);
            }
            if (typeof timeScale.subscribeVisibleTimeRangeChange === 'function') {
                timeScale.subscribeVisibleTimeRangeChange(scheduleRender);
            }
            if (typeof timeScale.subscribeSizeChange === 'function') {
                timeScale.subscribeSizeChange(scheduleRender);
            }

            const onPointerDown = () => { pointerDragging = true; };
            const onPointerMove = () => { if (pointerDragging) scheduleRender(); };
            const onPointerUp = () => {
                if (!pointerDragging) return;
                pointerDragging = false;
                scheduleRender();
            };
            const onDblClick = () => { scheduleRender(); };
            const onWheel = () => { scheduleRender(); };
            const onLocale = () => { scheduleRender(); };

            container.addEventListener('pointerdown', onPointerDown, { passive: true });
            window.addEventListener('pointermove', onPointerMove, { passive: true });
            window.addEventListener('pointerup', onPointerUp, { passive: true });
            container.addEventListener('dblclick', onDblClick, { passive: true });
            container.addEventListener('wheel', onWheel, { passive: true });
            document.addEventListener('quant:locale', onLocale);

            let ro = null;
            if (typeof ResizeObserver === 'function') {
                ro = new ResizeObserver(scheduleRender);
                ro.observe(container);
            }

            return {
                setCandles(nextCandles) {
                    candles = Array.isArray(nextCandles) ? nextCandles : [];
                    scheduleRender();
                },
                refresh() {
                    scheduleRender();
                },
                destroy() {
                    destroyed = true;
                    if (rafId) cancelAnimationFrame(rafId);
                    if (ro) ro.disconnect();
                    container.removeEventListener('pointerdown', onPointerDown);
                    window.removeEventListener('pointermove', onPointerMove);
                    window.removeEventListener('pointerup', onPointerUp);
                    container.removeEventListener('dblclick', onDblClick);
                    container.removeEventListener('wheel', onWheel);
                    document.removeEventListener('quant:locale', onLocale);
                    if (typeof timeScale.unsubscribeVisibleLogicalRangeChange === 'function') {
                        timeScale.unsubscribeVisibleLogicalRangeChange(scheduleRender);
                    }
                    if (typeof timeScale.unsubscribeVisibleTimeRangeChange === 'function') {
                        timeScale.unsubscribeVisibleTimeRangeChange(scheduleRender);
                    }
                    if (typeof timeScale.unsubscribeSizeChange === 'function') {
                        timeScale.unsubscribeSizeChange(scheduleRender);
                    }
                    layer.remove();
                }
            };
        }

        return { attach };
    })();

    // =========================================
    // 9. UNIFIED CONFIG / BACKTEST APPLY REFRESH
    // =========================================
    async function refreshAfterConfigApply({ source = 'backtest_apply', scopes = [] } = {}) {
        const scopeSet = new Set(Array.isArray(scopes) ? scopes : [scopes]);
        try {
            window.dispatchEvent(new CustomEvent('quant:config-updated', { detail: { source, scopes: [...scopeSet] } }));
        } catch {}
        const tasks = [];
        const push = (fn) => {
            if (typeof fn !== 'function') return;
            try {
                tasks.push(Promise.resolve().then(() => fn()));
            } catch {}
        };
        push(() => window.loadConfig?.());
        push(() => window.AdvancedSettings?.load?.());
        push(() => window.ConfigQuickCopilot?.refresh?.());
        if (scopeSet.has('quant') || scopeSet.has('midterm4h') || scopeSet.has('all')) {
            push(() => window.midTerm4hPanel?.refresh?.());
            push(() => window.multiQuantWorkspace?.load?.());
            push(() => window.quantWorkspaceViews?.refresh?.());
        }
        if (scopeSet.has('us_equity') || scopeSet.has('all')) {
            push(() => window.UsEquityPerp?.refresh?.({ syncConfigForm: true }));
        }
        if (scopeSet.has('scanner') || scopeSet.has('all')) {
            push(() => window.scannerManager?.loadFilters?.({ silent: true }));
            push(() => window.scannerManager?.loadScannerAdmissionConfig?.());
            push(() => window.scannerManager?.updateStatus?.());
        }
        await Promise.allSettled(tasks);
    }

    // =========================================
    // 10. AUTO-INIT ON DOM READY
    // =========================================
    function init() {
        Modal.enhanceModals();
        TableKit.bindSortableTables();
        TableKit.bindFilterPersistence([
            'scan-symbol',
            'trades-symbol-filter',
            'decisions-search',
            'ai-eff-window',
            'forward-report-window',
            'holding-diag-env',
            'holding-diag-strategy'
        ]);
        SyncHealth.render();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // =========================================
    // 9b. ONE-TIME IN-MEMORY LAB HANDOFF (ZERO URL/STORAGE PII OR AUTO-RUN)
    // =========================================
    const LabHandoff = (() => {
        const tickets = new Map();
        const TTL_MS = 60_000;

        const preserveUntil = new Map();
        const pendingByLab = new Map();

        function prune() {
            const now = Date.now();
            for (const [k, v] of tickets.entries()) {
                if (now >= v.expiresAt) {
                    tickets.delete(k);
                    if (pendingByLab.get(v.targetLab) === k) pendingByLab.delete(v.targetLab);
                }
            }
            for (const [lab, ts] of preserveUntil.entries()) {
                if (now >= ts) preserveUntil.delete(lab);
            }
        }

        function stage(payload) {
            prune();
            if (!payload || !Array.isArray(payload.symbols) || !payload.symbols.length) return null;
            const targetLab = payload.targetLab === 'us_equity' ? 'us_equity' : 'quant';
            const maxSymbols = targetLab === 'quant' ? 12 : 16;
            const excludedItems = Array.isArray(payload.excludedItems) ? payload.excludedItems.slice(0, 24) : [];
            const symbols = [];
            for (const raw of payload.symbols) {
                const sym = String(raw || '').trim().toUpperCase();
                if (!sym) continue;
                if (targetLab === 'quant' && !/^[A-Z0-9._-]+$/.test(sym)) {
                    excludedItems.push({ symbol: sym, reason: 'non_ascii' });
                    continue;
                }
                if (symbols.includes(sym)) continue;
                if (symbols.length >= maxSymbols) {
                    excludedItems.push({ symbol: sym, reason: 'pool_limit' });
                    continue;
                }
                symbols.push(sym);
            }
            if (!symbols.length) return null;
            const refId = `lh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            // Only keep sanitized research pool metadata (never tokens, positions, or raw LLM prose)
            tickets.set(refId, {
                refId,
                manifestId: String(payload.manifestId || '').slice(0, 48),
                targetLab,
                symbols,
                excludedItems: excludedItems.slice(0, 24),
                expiresAt: Date.now() + TTL_MS,
            });
            pendingByLab.set(targetLab, refId);
            return refId;
        }

        function clear(refId) {
            const existing = tickets.get(refId);
            if (existing && pendingByLab.get(existing.targetLab) === refId) {
                pendingByLab.delete(existing.targetLab);
            }
            tickets.delete(refId);
        }

        function hasPending(targetLab) {
            prune();
            const refId = pendingByLab.get(targetLab);
            return Boolean(refId && tickets.has(refId));
        }

        function shouldPreserveDraft(targetLab) {
            prune();
            return hasPending(targetLab) || (preserveUntil.get(targetLab) || 0) > Date.now();
        }

        function consume(refId) {
            prune();
            const ticket = tickets.get(refId) || null;
            clear(refId);
            if (!ticket || Date.now() >= ticket.expiresAt) return null;
            return ticket;
        }

        async function presentPrefillDiff(refId) {
            const ticket = consume(refId);
            if (!ticket || !ticket.symbols.length) return { applied: false, reason: 'expired_or_empty' };
            const inputId = ticket.targetLab === 'us_equity' ? 'eql-symbols' : 'ql-symbols';
            const inputEl = document.getElementById(inputId);
            if (!inputEl) return { applied: false, reason: 'target_input_missing' };

            // Shield target form from concurrent background loadHistory overwriting the draft while confirming
            preserveUntil.set(ticket.targetLab, Date.now() + 60_000);
            const tr = (k, p) => (window.QuantI18n ? window.QuantI18n.t(k, p) : k);
            const currentVal = String(inputEl.value || '').trim();
            const nextVal = ticket.symbols.join(',');
            const excludedText = ticket.excludedItems.length
                ? `\n${tr('已排除观望/回避或零权重标的')}: ${ticket.excludedItems.map((x) => x.symbol).join(', ')}`
                : '';
            const confirmed = await Modal.confirm({
                title: tr('确认预填回测标的池（仅预填不自动运行）'),
                message: tr('将研究清单 {id} 的标的池预填至当前实验室？不会自动运行回测，亦不代表 AI 权重或择时归因。', { id: ticket.manifestId || '--' }),
                detail: `${tr('当前标的池')}: ${currentVal || '--'}\n${tr('预填标的池')}: ${nextVal}${excludedText}`,
                confirmText: tr('确认预填标的池'),
                cancelText: tr('保留原草稿'),
                tone: 'warning',
            });
            if (!confirmed) {
                preserveUntil.delete(ticket.targetLab);
                return { applied: false, reason: 'cancelled' };
            }
            preserveUntil.set(ticket.targetLab, Date.now() + 60_000);
            inputEl.value = nextVal;
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
            return { applied: true, targetLab: ticket.targetLab, symbols: ticket.symbols };
        }

        function presentPendingForLab(targetLab) {
            prune();
            const refId = pendingByLab.get(targetLab);
            if (!refId || !tickets.has(refId)) return Promise.resolve({ applied: false, reason: 'none' });
            return presentPrefillDiff(refId);
        }

        return { stage, clear, hasPending, shouldPreserveDraft, consume, presentPrefillDiff, presentPendingForLab };
    })();

    window.QuantUI = {
        escapeHtml,
        accountHaltLabel,
        el,
        downloadBlob,
        formatTime,
        debounce,
        apiFetch,
        SyncHealth,
        Overlay,
        ActionGuard,
        Modal,
        AppNav,
        LabHandoff,
        TableKit,
        KlineExtremaOverlay,
        refreshAfterConfigApply
    };
})();
