/**
 * Tab Navigation Handler
 * 处理主Tab和配置子Tab的切换逻辑
 */

(function() {
    'use strict';

    const TAB_LOADING_DELAY_MS = 180;
    const FRONTEND_ASSET_VERSION = document.documentElement?.dataset?.assetVersion || 'dev';
    const RETIRED_MAIN_TABS = new Set(['tab-paper']);
    const isRetiredTabButton = (button) => !button || button.hidden || button.dataset.retiredTab === 'true' || RETIRED_MAIN_TABS.has(button.getAttribute('data-tab'));
    const tabLoadingState = new WeakMap();
    const mainTabLoadingText = {
        'tab-dashboard': '正在刷新仪表盘数据...',
        'tab-portfolio': '正在加载持仓与交易数据...',
        'tab-boards': '正在加载实时榜单与跨所行情...',
        'tab-scan': '正在加载市场扫描数据...',
        'tab-quant': '正在加载量化工作区...',
        'tab-tokenized-equities': '正在加载美股代币合约数据...',
        'tab-paper': '正在加载影子账户数据...',
        'tab-analytics': '正在加载数据统计与交易日历...',
        'tab-intelligent-backtest': '正在加载回测工作台...',
        'tab-ai-logs': '正在加载AI决策日志...',
        'tab-diagnostics': '正在加载运行诊断...',
        'tab-config': '正在加载运行配置...'
    };
    const subTabLoadingText = {
        'tab-account-risk': '正在加载全局币种名单...',
        'tab-news-insight': '正在加载新闻洞察状态...',
        'tab-scanner': '正在加载扫描器配置...',
        'tab-symbol-filter': '正在加载币种配置...',
        'tab-filter-config': '正在加载过滤器配置...'
    };

    function findLoadingMask(pane) {
        if (!pane) return null;
        return Array.from(pane.children).find((child) => child.classList?.contains('tab-loading-mask')) || null;
    }

    function getLoadingMask(pane) {
        if (!pane) return null;
        const existing = findLoadingMask(pane);
        if (existing) return existing;
        const mask = document.createElement('div');
        mask.className = 'tab-loading-mask';
        mask.setAttribute('role', 'status');
        mask.setAttribute('aria-live', 'polite');
        mask.innerHTML = `
            <div class="tab-loading-card">
                <div class="tab-loading-spinner" aria-hidden="true"></div>
                <div class="tab-loading-text">正在加载数据...</div>
            </div>
        `;
        pane.appendChild(mask);
        return mask;
    }

    function setPaneLoading(pane, active, text) {
        if (!pane) return;
        const mask = active ? getLoadingMask(pane) : findLoadingMask(pane);
        const textEl = mask?.querySelector('.tab-loading-text');
        if (textEl && text) QuantI18n.bind(textEl, text);
        pane.classList.toggle('loading', active);
        pane.classList.toggle('tab-loading-active', active);
        if (active) {
            pane.setAttribute('aria-busy', 'true');
        } else {
            pane.removeAttribute('aria-busy');
        }
    }

    function runWithPaneLoading(pane, loader, text) {
        if (!pane || typeof loader !== 'function') return Promise.resolve();
        // 中文注释：若外层主标签页已处于加载态，跳过子标签页遮罩，杜绝父子双遮罩同时重叠。
        const parentMainPane = pane.classList.contains('tab-pane') ? pane.closest('.main-tab-pane') : null;
        if (parentMainPane && (parentMainPane.classList.contains('tab-loading-active') || (tabLoadingState.get(parentMainPane)?.pending || 0) > 0)) {
            return Promise.resolve()
                .then(loader)
                .catch((error) => {
                    console.error(error);
                });
        }
        const state = tabLoadingState.get(pane) || { pending: 0 };
        state.pending += 1;
        tabLoadingState.set(pane, state);

        const show = () => {
            if (parentMainPane && (parentMainPane.classList.contains('tab-loading-active') || (tabLoadingState.get(parentMainPane)?.pending || 0) > 0)) {
                return;
            }
            setPaneLoading(pane, true, text);
        };
        const timer = pane.classList.contains('tab-loading-active')
            ? (show(), null)
            : setTimeout(show, TAB_LOADING_DELAY_MS);

        return Promise.resolve()
            .then(loader)
            .catch((error) => {
                console.error(error);
            })
            .finally(() => {
                if (timer) clearTimeout(timer);
                state.pending = Math.max(0, state.pending - 1);
                if (state.pending === 0) {
                    setPaneLoading(pane, false, text);
                }
            });
    }

    function loadScannerManager() {
        const syncAuthToken = (scanner) => {
            const token = sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
            if (token) scanner?.setAuthToken?.(token);
            return scanner;
        };
        if (window.scannerManager) return Promise.resolve(syncAuthToken(window.scannerManager));
        if (window.__scannerScriptPromise) return window.__scannerScriptPromise;
        window.__scannerScriptPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = `/js/scanner.js?v=${encodeURIComponent(FRONTEND_ASSET_VERSION)}`;
            script.onload = () => resolve(syncAuthToken(window.scannerManager));
            script.onerror = () => reject(new Error('扫描器脚本加载失败'));
            document.body.appendChild(script);
        });
        return window.__scannerScriptPromise;
    }

    // Keep the two board-only resources off the dashboard startup path.
    const boardAssets = new Map();
    let boardActivation = 0;
    function loadBoardAsset(url, isStyle) {
        if (boardAssets.has(url)) return boardAssets.get(url);
        const task = new Promise((resolve, reject) => {
            const asset = document.createElement(isStyle ? 'link' : 'script');
            if (isStyle) {
                asset.rel = 'stylesheet';
                asset.href = url;
            } else {
                asset.src = url;
            }
            asset.onerror = () => {
                boardAssets.delete(url);
                asset.remove();
                reject(new Error('board_asset_unavailable'));
            };
            asset.onload = () => {
                if (isStyle || window.MarketBoards?.activate) resolve();
                else asset.onerror();
            };
            document.head.appendChild(asset);
        });
        boardAssets.set(url, task);
        return task;
    }

    async function loadMarketBoards() {
        const pane = document.getElementById('tab-boards');
        const current = ++boardActivation;
        const visible = () => current === boardActivation && pane?.classList.contains('active') &&
            document.visibilityState !== 'hidden';
        if (!visible()) return;
        const error = document.getElementById('mb-load-error');
        error.hidden = true;
        try {
            await Promise.all([
                loadBoardAsset(pane.dataset.boardStyle, true),
                loadBoardAsset(pane.dataset.boardScript, false),
            ]);
        } catch {
            if (visible()) error.hidden = false;
            return;
        }
        if (!visible()) return;
        pane.querySelector('.mb-shell').hidden = false;
        return window.MarketBoards.activate();
    }

    function loadConfigSubTabData(targetSubTab, { skipMask = false } = {}) {
        if (!document.getElementById('tab-config')?.classList.contains('active')) return Promise.resolve();
        const runLoader = (pane, loader, text) => {
            if (skipMask) {
                return Promise.resolve().then(loader).catch((error) => {
                    console.error(error);
                });
            }
            return runWithPaneLoading(pane, loader, text);
        };
        if (targetSubTab === 'tab-news-insight') {
            const targetPane = document.getElementById(targetSubTab);
            return runLoader(targetPane, () => window.monitor?.loadNewsInsightStatus?.({ silent: true }), subTabLoadingText[targetSubTab]);
        }
        if (targetSubTab === 'tab-arb-exec') {
            const targetPane = document.getElementById(targetSubTab);
            return runLoader(targetPane, () => window.ArbExecPanel?.refresh?.(), '正在加载隔离套利执行状态…');
        }
        const scannerTabs = new Set(['tab-account-risk', 'tab-scanner', 'tab-symbol-filter', 'tab-filter-config']);
        if (!scannerTabs.has(targetSubTab)) return Promise.resolve();
        const targetPane = document.getElementById(targetSubTab);
        return runLoader(targetPane, () => loadScannerManager().then((scanner) => {
            if (!scanner) return;
            if (targetSubTab === 'tab-account-risk') return scanner.ensureSymbolFilterLoaded?.();
            if (targetSubTab === 'tab-scanner') return Promise.all([scanner.ensureScannerConfigLoaded?.(), scanner.ensureSymbolFilterLoaded?.()]);
            if (targetSubTab === 'tab-symbol-filter') return scanner.ensureSymbolFilterLoaded?.();
            if (targetSubTab === 'tab-filter-config') return scanner.ensureFilterConfigLoaded?.();
        }), subTabLoadingText[targetSubTab] || '正在加载配置数据...');
    }

    let scannerPipelineEnabledState = false;
    let scannerPipelineBound = false;

    function renderScannerPipelineBanner(enabled) {
        scannerPipelineEnabledState = Boolean(enabled);
        const badge = document.getElementById('scanner-pipeline-badge');
        const btn = document.getElementById('scanner-pipeline-toggle-btn');
        if (badge) {
            badge.textContent = scannerPipelineEnabledState ? '运行中' : '已关闭（默认）';
            badge.dataset.tone = scannerPipelineEnabledState ? 'ok' : 'warn';
        }
        if (btn) {
            btn.disabled = document.documentElement.dataset.configLocked === '1';
            btn.textContent = scannerPipelineEnabledState ? '关闭信号扫描' : '开启信号扫描';
        }
    }

    async function refreshScannerPipelineStatus() {
        const badge = document.getElementById('scanner-pipeline-badge');
        const btn = document.getElementById('scanner-pipeline-toggle-btn');
        if (!badge || !btn) return;
        if (!scannerPipelineBound) {
            scannerPipelineBound = true;
            btn.addEventListener('click', async () => {
                const token = sessionStorage.getItem('auth_token');
                if (!token) {
                    window.monitor?.showToast?.('信号扫描', '请先登录后切换扫描管线开关', 'error');
                    return;
                }
                const next = !scannerPipelineEnabledState;
                btn.disabled = true;
                try {
                    const resp = await fetch('/api/scanner/signal-pipeline', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                        body: JSON.stringify({ enabled: next }),
                    });
                    const data = await resp.json().catch(() => ({}));
                    if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
                    renderScannerPipelineBanner(data.enabled);
                    window.monitor?.showToast?.('信号扫描', data.message || (data.enabled ? '已开启' : '已关闭'), 'success');
                } catch (err) {
                    btn.disabled = document.documentElement.dataset.configLocked === '1';
                    window.monitor?.showToast?.('信号扫描', `切换失败：${err.message}`, 'error');
                }
            });
        }
        try {
            const token = sessionStorage.getItem('auth_token');
            const resp = await fetch('/api/scanner/status', {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data?.status) {
                renderScannerPipelineBanner(Boolean(data.status.signalPipelineEnabled));
            } else {
                renderScannerPipelineBanner(false);
            }
        } catch {
            renderScannerPipelineBanner(false);
        }
    }

    let operationModeState = { mode: 'market_scanner', tradingLoopsEnabled: true, parallelQuota: null };
    let operationModeBound = false;

    function renderOperationModeBanners(state) {
        if (state) operationModeState = { ...operationModeState, ...state };
        const { mode, tradingLoopsEnabled, parallelQuota } = operationModeState;
        const isAiLoop = mode === 'trading_loop';
        const noteText = t => [
            t('扫描交易与 AI 循环共用一个主模式。组合 AI 可按周期、扫描事件或混合触发。15m 和 4H 量化各自启用，共享账户风控。组合 AI 只能查看量化仓位。'),
            parallelQuota && t('AI 上限 {slots} 仓、{leverage} 倍，全局上限 {max} 仓。', {
                slots: parallelQuota.aiMaxPositions, leverage: parallelQuota.aiMaxLeverage,
                max: parallelQuota.globalMaxPositions
            })
        ].filter(Boolean).join(' ');

        document.querySelectorAll('[data-opmode-banner]').forEach((banner) => {
            const badge = banner.querySelector('[data-opmode-badge]');
            const note = banner.querySelector('[data-opmode-note]');
            if (badge) {
                if (!tradingLoopsEnabled) {
                    badge.textContent = isAiLoop ? 'AI 循环（总开关已停）' : '信号扫描（总开关已停）';
                    badge.dataset.tone = 'warn';
                } else {
                    badge.textContent = isAiLoop ? 'AI 交易循环运行中' : '信号扫描模式（AI 循环已停）';
                    badge.dataset.tone = 'ok';
                }
            }
            if (note) QuantI18n.bind(note, noteText);
            banner.querySelectorAll('[data-opmode-set]').forEach((btn) => {
                const target = btn.getAttribute('data-opmode-set');
                const active = target === mode;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
                btn.disabled = active || document.documentElement.dataset.configLocked === '1';
            });
        });
    }

    async function switchOperationMode(nextMode) {
        if (document.documentElement.dataset.configLocked === '1') return;
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            window.monitor?.showToast?.('运行模式', '请先登录后切换运行模式', 'error');
            return;
        }
        document.querySelectorAll('[data-opmode-set]').forEach((btn) => { btn.disabled = true; });
        try {
            const resp = await fetch('/api/system/mode', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ mode: nextMode }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            renderOperationModeBanners({
                mode: data.mode || nextMode,
                tradingLoopsEnabled: data.tradingLoopsEnabled !== false,
            });
            window.refreshOperationMode?.();
            window.monitor?.loadOpsSafetyStatus?.();
            window.scannerManager?.updateStatus?.();
            const label = (data.mode || nextMode) === 'trading_loop'
                ? QuantI18n.t('已选择 AI 交易循环，量化开关保持不变。')
                : QuantI18n.t('已选择信号扫描，量化开关保持不变。');
            window.monitor?.showToast?.('运行模式', data.message || label, 'success');
        } catch (err) {
            renderOperationModeBanners();
            window.monitor?.showToast?.('运行模式', `切换失败：${err.message}`, 'error');
        }
    }

    async function refreshOperationModeBanners() {
        const banners = document.querySelectorAll('[data-opmode-banner]');
        if (!banners.length) return;
        if (!operationModeBound) {
            operationModeBound = true;
            document.querySelectorAll('[data-opmode-set]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const target = btn.getAttribute('data-opmode-set');
                    if (target && target !== operationModeState.mode) void switchOperationMode(target);
                });
            });
        }
        try {
            const token = sessionStorage.getItem('auth_token');
            const resp = await fetch('/api/system/mode', {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data?.success) {
                renderOperationModeBanners({
                    mode: data.mode || 'market_scanner',
                    tradingLoopsEnabled: Boolean(data.tradingLoopsEnabled),
                    parallelQuota: data.parallelQuota || null,
                });
            } else {
                renderOperationModeBanners();
            }
        } catch {
            renderOperationModeBanners();
        }
    }
    window.refreshOperationModeBanners = refreshOperationModeBanners;

    function loadBacktestWorkbench() {
        const eqLab = document.getElementById('us-equity-lab');
        if (window.scannerLab?.active?.()) return window.scannerLab.open();
        if (eqLab && !eqLab.hidden) {
            window.UsEquityPerp?.syncBacktestPanel?.();
            return window.usEquityBacktestLab?.activate?.();
        }
        return window.quantLabBacktest?.activate?.();
    }

    function loadQuantWorkspace() {
        // Detail views own their loading messages; they must not hold the whole workspace overlay.
        void Promise.resolve(window.quantWorkspaceViews?.refresh?.()).catch(console.error);
        void Promise.resolve(window.midTerm4hPanel?.refresh?.()).catch(console.error);
        return window.multiQuantWorkspace?.activate?.();
    }

    // Config handlers are loaded only when that view is opened, not on every overview visit.
    window.loadQuantScannerManager = loadScannerManager;
    window.loadQuantScannerConfig = () => loadScannerManager().then(async scanner => {
        await scanner?.ensureScannerConfigLoaded?.();
        if (scanner?.scannerAdmissionConfigLoaded !== true) throw new Error('原超短线参数未完整加载，请重新进入配置页重试');
        await scanner?.updateStatus?.();
    });
    window.loadQuantScannerStatus = () => loadScannerManager().then(scanner => scanner?.updateStatus?.());

    function promoteBacktestPane() {
        const pane = document.getElementById('tab-intelligent-backtest');
        const mainContent = document.querySelector('.main-tab-content');
        if (!pane || !mainContent || pane.classList.contains('main-tab-pane')) return;

        // 中文注释：保留原有智能回测DOM和事件ID，只在初始化时提升到一级主内容区。
        pane.classList.remove('tab-pane', 'active');
        pane.classList.add('main-tab-pane');

        const panel = document.createElement('section');
        panel.className = 'hud-panel';
        while (pane.firstChild) panel.appendChild(pane.firstChild);
        pane.appendChild(panel);

        const aiLogsPane = document.getElementById('tab-ai-logs');
        mainContent.insertBefore(pane, aiLogsPane || document.getElementById('tab-config'));
    }

    function syncScannerLiveState(activeTab) {
        const shouldRun = activeTab === 'tab-scan' && document.visibilityState !== 'hidden';
        if (window.scannerManager?.setLiveActive) {
            window.scannerManager.setLiveActive(shouldRun);
        }
        const boardsLive = activeTab === 'tab-boards' && document.visibilityState !== 'hidden';
        if (!boardsLive && window.MarketBoards?.deactivate) {
            window.MarketBoards.deactivate();
        }
    }

    // =========================================
    // MAIN TAB NAVIGATION
    // =========================================

    function initMainTabs() {
        const tabButtons = document.querySelectorAll('.main-tab-btn[data-tab]');
        const tabPanes = document.querySelectorAll('.main-tab-pane');
        document.getElementById('mb-load-retry')?.addEventListener('click', () => {
            runWithPaneLoading(document.getElementById('tab-boards'), loadMarketBoards, mainTabLoadingText['tab-boards']);
        });

        const nav = document.querySelector('.main-tabs');
        const more = document.getElementById('main-nav-more');
        const secondary = document.getElementById('main-nav-secondary');
        const setMore = (open) => more?.setAttribute('aria-expanded', String(open));

        more?.addEventListener('click', () => setMore(more.getAttribute('aria-expanded') !== 'true'));
        document.addEventListener('click', (event) => {
            if (nav && !nav.contains(event.target)) setMore(false);
        });
        nav?.addEventListener('focusout', (event) => {
            if (event.relatedTarget && !nav.contains(event.relatedTarget)) setMore(false);
        });
        nav?.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || more?.getAttribute('aria-expanded') !== 'true') return;
            event.preventDefault();
            setMore(false);
            more.focus();
        });

        tabButtons.forEach(button => {
            button.addEventListener('click', (event) => {
                const targetTab = button.getAttribute('data-tab');
                if (button.style.display === 'none' || isRetiredTabButton(button)) return;
                const isSecondary = secondary?.contains(button) ?? false;
                if (isSecondary && document.activeElement === button && more?.offsetWidth) more.focus();
                setMore(false);
                more?.classList.toggle('is-current-secondary', isSecondary);
                syncScannerLiveState(targetTab);

                // Remove active class from all buttons and panes
                tabButtons.forEach(btn => {
                    btn.classList.remove('active');
                    btn.removeAttribute('aria-current');
                });
                tabPanes.forEach(pane => pane.classList.remove('active'));

                // Add active class to clicked button and corresponding pane
                button.classList.add('active');
                button.setAttribute('aria-current', 'page');
                const targetPane = document.getElementById(targetTab);
                if (targetPane) {
                    targetPane.classList.add('active');
                    if (event.isTrusted) window.scrollTo(0, 0);

                    const loadTask = () => {
                        switch(targetTab) {
                            case 'tab-dashboard':
                                return Promise.allSettled([
                                    window.refreshEquityChart?.(),
                                    window.loadStrategy?.()
                                ]);
                            case 'tab-portfolio':
                                return window.loadPortfolioTab?.();
                            case 'tab-boards':
                                return loadMarketBoards();
                            case 'tab-scan':
                                void refreshOperationModeBanners();
                                void refreshScannerPipelineStatus();
                                return loadScannerManager().then((scanner) => scanner?.loadSignalOverview?.());
                            case 'tab-quant':
                                return loadQuantWorkspace();
                            case 'tab-tokenized-equities':
                                if (window.monitor && typeof window.monitor.loadTokenizedStockContracts === 'function') {
                                    return window.monitor.loadTokenizedStockContracts({ silent: true, force: true });
                                }
                                return undefined;
                            case 'tab-ai-logs':
                                void refreshOperationModeBanners();
                                return window.loadDecisions?.();
                            case 'tab-analytics':
                                return window.QuantAnalytics?.activate?.();
                            case 'tab-intelligent-backtest':
                                return loadBacktestWorkbench();
                            case 'tab-diagnostics':
                                return window.operationalReview?.refresh();
                            case 'tab-config':
                                return Promise.allSettled([
                                    window.loadConfig?.(),
                                    loadConfigSubTabData(
                                        document.querySelector('#tab-config .tab-btn.active')?.getAttribute('data-tab'),
                                        { skipMask: true },
                                    )
                                ]);
                            default:
                                return undefined;
                        }
                    };
                    runWithPaneLoading(targetPane, loadTask, mainTabLoadingText[targetTab] || '正在加载页面数据...');
                }

                // Store active tab in localStorage & URL hash
                try {
                    localStorage.setItem('activeMainTab', targetTab);
                    if (event.isTrusted) {
                        window.QuantUI?.AppNav?.writeHash?.({ tab: targetTab });
                    }
                } catch (e) {
                    console.warn('Failed to save active tab:', e);
                }
            });
        });

        document.addEventListener('visibilitychange', () => {
            const activeTab = document.querySelector('.main-tab-btn.active')?.getAttribute('data-tab');
            syncScannerLiveState(activeTab);
            if (activeTab === 'tab-boards' && document.visibilityState !== 'hidden') {
                void loadMarketBoards();
            }
            if (activeTab === 'tab-scan' && document.visibilityState !== 'hidden') {
                loadScannerManager().then((scanner) => scanner?.loadSignalOverview?.()).catch((error) => console.error(error));
            }
        });

        // Restore last active tab
        try {
            const savedTab = localStorage.getItem('activeMainTab');
            if (savedTab) {
                const fallbackTab = ['tab-spread', 'tab-report'].includes(savedTab)
                    ? 'tab-portfolio'
                    : RETIRED_MAIN_TABS.has(savedTab)
                        ? 'tab-dashboard'
                        : savedTab;
                const savedButton = document.querySelector(`.main-tab-btn[data-tab="${fallbackTab}"]`);
                if (savedButton && !isRetiredTabButton(savedButton) && !savedButton.style.display.includes('none')) {
                    savedButton.click();
                }
            }
        } catch (e) {
            console.warn('Failed to restore active tab:', e);
        }
    }

    // =========================================
    // CONFIG SUB-TAB NAVIGATION
    // =========================================

    function initConfigTabs() {
        const subTabButtons = document.querySelectorAll('.tab-btn');
        const subTabPanes = document.querySelectorAll('.tab-pane');
        const categoryToggle = document.getElementById('config-category-toggle');
        const categories = document.getElementById('config-categories');

        categoryToggle?.addEventListener('click', () => {
            const open = categoryToggle.getAttribute('aria-expanded') === 'true';
            categoryToggle.setAttribute('aria-expanded', String(!open));
        });
        document.getElementById('tab-config')?.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || categoryToggle?.getAttribute('aria-expanded') !== 'true') return;
            categoryToggle.setAttribute('aria-expanded', 'false');
            categoryToggle.focus();
        });

        subTabButtons.forEach(button => {
            button.addEventListener('click', () => {
                const targetSubTab = button.getAttribute('data-tab');

                // Remove active class from all sub-buttons and sub-panes
                subTabButtons.forEach(btn => btn.classList.remove('active'));
                subTabPanes.forEach(pane => pane.classList.remove('active'));

                // Add active class to clicked button and corresponding pane
                button.classList.add('active');
                const targetSubPane = document.getElementById(targetSubTab);
                if (targetSubPane) {
                    targetSubPane.classList.add('active');
                }
                if (categories?.contains(button)) {
                    const label = QuantI18n.sourceText(button).trim();
                    categories.querySelector('[aria-current]')?.removeAttribute('aria-current');
                    button.setAttribute('aria-current', 'true');
                    document.getElementById('config-current-category').textContent = label;
                    document.getElementById('config-current-title').textContent = label;
                    if (categoryToggle?.getAttribute('aria-expanded') === 'true') {
                        categoryToggle.setAttribute('aria-expanded', 'false');
                        if (categoryToggle.offsetWidth && document.activeElement === button) categoryToggle.focus();
                    }
                }
                loadConfigSubTabData(targetSubTab);

                // Store active sub-tab in localStorage
                try {
                    localStorage.setItem('activeConfigTab', targetSubTab);
                } catch (e) {
                    console.warn('Failed to save active config tab:', e);
                }
            });
        });

        // Restore last active sub-tab (fallback to default when previously saved tab was retired)
        try {
            const savedSubTab = localStorage.getItem('activeConfigTab');
            if (savedSubTab) {
                const savedSubButton = document.querySelector(`.tab-btn[data-tab="${savedSubTab}"]`);
                if (savedSubButton) {
                    savedSubButton.click();
                } else {
                    localStorage.removeItem('activeConfigTab');
                }
            }
        } catch (e) {
            console.warn('Failed to restore active config tab:', e);
        }
    }

    // =========================================
    // VISIBILITY CONTROL (AFTER LOGIN)
    // =========================================

    /**
     * Show/hide tabs based on authentication status
     * @param {boolean} isAuthenticated - Whether user is authenticated
     */
    window.updateTabVisibility = function(isAuthenticated) {
        const aiLogsTab = document.getElementById('ai-logs-tab');
        const configTab = document.getElementById('config-tab');
        const diagnosticsTab = document.getElementById('diagnostics-tab');
        const analyticsTab = document.getElementById('analytics-tab');
        const backtestTab = document.getElementById('backtest-tab');
        const paperTab = document.getElementById('paper-tab');
        const quantTab = document.getElementById('quant-tab');
        const revealProtected = isAuthenticated && (
            quantTab?.style.display === 'none' ||
            analyticsTab?.style.display === 'none' ||
            backtestTab?.style.display === 'none' ||
            aiLogsTab?.style.display === 'none' ||
            configTab?.style.display === 'none' ||
            diagnosticsTab?.style.display === 'none'
        );

        // Retired tabs always stay hidden (DOM retained for legacy JS safety)
        for (const retired of [paperTab]) {
            if (retired) {
                retired.style.display = 'none';
                retired.hidden = true;
            }
        }

        if (isAuthenticated) {
            if (aiLogsTab) aiLogsTab.style.display = 'flex';
            if (configTab) configTab.style.display = 'flex';
            if (diagnosticsTab) diagnosticsTab.style.display = 'flex';
            if (analyticsTab) analyticsTab.style.display = 'flex';
            if (backtestTab) backtestTab.style.display = 'flex';
            if (quantTab) quantTab.style.display = 'flex';
            if (revealProtected) {
                try {
                    if (!window.QuantUI?.AppNav?.syncFromHash?.()) {
                        const savedTab = localStorage.getItem('activeMainTab');
                        const targetSaved = savedTab && RETIRED_MAIN_TABS.has(savedTab) ? 'tab-quant' : savedTab;
                        if (targetSaved && targetSaved !== 'tab-dashboard') {
                            const savedBtn = document.querySelector(`.main-tab-btn[data-tab="${targetSaved}"]`);
                            if (savedBtn && !isRetiredTabButton(savedBtn) && savedBtn.style.display !== 'none' && !savedBtn.classList.contains('active')) {
                                savedBtn.click();
                            }
                        }
                    }
                } catch (error) { console.warn('Failed to restore protected tab:', error); }
            }
        } else {
            if (aiLogsTab) aiLogsTab.style.display = 'none';
            if (configTab) configTab.style.display = 'none';
            if (diagnosticsTab) diagnosticsTab.style.display = 'none';
            if (analyticsTab) analyticsTab.style.display = 'none';
            if (backtestTab) backtestTab.style.display = 'none';
            window.operationalReview?.clear();
            window.strategyWorkbench?.clear();
            if (quantTab) quantTab.style.display = 'none';

            // If currently on a hidden tab, switch to dashboard
            const currentActiveTab = document.querySelector('.main-tab-btn.active');
            if (currentActiveTab && (currentActiveTab.style.display === 'none' || isRetiredTabButton(currentActiveTab))) {
                const dashboardTab = document.querySelector('[data-tab="tab-dashboard"]');
                if (dashboardTab) dashboardTab.click();
            }
        }
    };

    // =========================================
    // KEYBOARD SHORTCUTS
    // =========================================

    function initKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            // Alt + Number (1~9) to switch visible main tabs
            if (e.altKey && !e.ctrlKey && !e.shiftKey) {
                const key = parseInt(e.key, 10);
                if (key >= 1 && key <= 9) {
                    e.preventDefault();
                    const tabs = Array.from(document.querySelectorAll('.main-tab-btn[data-tab]'))
                        .filter(tab => tab.style.display !== 'none' && !isRetiredTabButton(tab));
                    if (tabs[key - 1]) {
                        tabs[key - 1].click();
                        window.scrollTo(0, 0);
                    }
                }
            }
        });
    }

    // =========================================
    // INITIALIZATION
    // =========================================

    // Wait for DOM to be ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    function init() {
        promoteBacktestPane();
        initMainTabs();
        initConfigTabs();
        initKeyboardShortcuts();

        // Initial visibility (default to not authenticated)
        window.updateTabVisibility(false);

        console.log('✓ Tab navigation initialized');
    }

})();
