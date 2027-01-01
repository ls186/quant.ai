// 中文注释：主脚本从 index.html 的内联 <script> 拆分，依赖 Chart.js 与 Marked
class TradingMonitor {
    constructor() {
        document.addEventListener('quant:locale', ({ detail: locale }) => {
            const charts = [this.paperTradesChartInstance, this.tokenizedTrendChartInstance,
                this.equityChart, this.tradeChartInstance, this.tokenizedStockContracts?.chartInstance];
            for (const chart of charts) chart?.applyOptions({ localization: { locale } });
            if (this.tradeCandleSeries) this.updateChartPosition();
            if (typeof this.syncPositionOrderControl === 'function') this.syncPositionOrderControl();
            if (typeof this.renderTradeChartSymbolOptions === 'function') this.renderTradeChartSymbolOptions({ force: true });
            if (this.latestDecisionLog) this.renderLatestLog(this.latestDecisionLog);
            document.querySelectorAll('.decision-history-card[data-index]').forEach(card => {
                const index = Number(card.dataset.index), log = this.decisionsCache?.[index];
                if (!log) return;
                if (!log.portfolio) {
                    const label = card.querySelector('.decision-history-iteration');
                    if (label) label.textContent = this.legacyRecordLabel(log);
                    return;
                }
                const template = document.createElement('template');
                template.innerHTML = this.renderPortfolioDecision(log, index);
                card.replaceChildren(...template.content.firstElementChild.childNodes);
                window.QuantI18n.apply(card);
            });
        });
        this.cryptoPrices = new Map();
        this.accountData = null;
        this.equityChart = null;
        this.equityChartContainer = null;
        this.equityAreaSeries = null;
        this.equityChartTooltip = null;
        this.equityHistory = [];
        this.equityRange = '24h';
        this.showWalletBalanceCurve = false;
        this._walletSeriesPoints = [];
        this._portfolioAssetFilter = 'all';
        this.tradeSymbolCatalog = {
            mode: 'whitelist',
            whitelist: [],
            blacklist: [],
            discovered: [],
            equities: [],
            equitySet: new Set(),
            equityPrices: {},
            equityChanges: {},
            searchQuery: '',
            loaded: false,
            lastSignature: '',
        };
        this._trackedTickerMeta = { symbols: [], prices: {}, changes24h: {}, roles: {} };
        this.password = null; 
        this.isLoggedIn = false;
        // 中文注释：前端登录失败计数，用于UI提示（后端将真正封禁IP）
        this._loginFailCount = 0;
        // 中文注释：配置表单编辑模式标记，默认只读
        this.isConfigEditable = false;
        // 中文注释：按配置分区记录未保存状态，避免顶部全局保存造成作用域误解。
        this.configSaveScopes = new Map();
        this.configTemplates = [];
        this.pendingConfigBackup = null;
        // 中文注释：登录成功后的回调（用于恢复等待登录的操作）
        this._onAuthSuccess = null;
        this.tradesPage = 1;
        this.tradesPageSize = 20;
        this.tradesTotal = 0;
        this.tradesFilters = { symbol: '', start: '', end: '' };
        this.paperTradesPage = 1;
        this.paperTradesPageSize = 10;
        this.paperTradesChartPageSize = 100;
        this.paperTradesView = 'chart';
        this.paperTradesTotal = 0;
        this.paperTradesChartContainer = null;
        this.paperTradesChartInstance = null;
        this.paperTradesCurveSeries = null;
        this.paperTradesChartResizeObserver = null;
        this._paperTradesChartInitialized = false;
        this.paperTradesPendingReload = false;
        this.paperConfig = { feeRate: 0.0005, tickIntervalMs: 30000 };
        this.paperStatusTimer = null;
        this.paperStatusLoading = false;
        this.paperTradesLoading = false;
        this._paperActionResolver = null;
        this.tokenizedEquities = {
            instruments: [],
            quotes: new Map(),
            proofs: new Map(),
            references: new Map(),
            health: [],
            autoPolicy: null,
            autoStates: [],
            rebalancePolicy: null,
            rebalancePlan: null,
            exitPlan: null,
            performance: null,
            watchlist: [],
            state: null,
            config: null,
            selectedSymbol: 'AAPLx',
            trend: null,
            loading: false,
            remoteLoading: false
        };
        this.tokenizedStockContracts = {
            status: null,
            config: null,
            contextStatus: null,
            contextConfig: null,
            statusSnapshotAt: null,
            selectedSymbol: 'SPAXUSDT',
            timeframe: '5m',
            candles: [],
            orderbook: null,
            loading: false,
            marketLoading: false,
            chartContainer: null,
            chartInstance: null,
            candleSeries: null,
            volumeSeries: null,
            resizeObserver: null
        };
        this.tradeChart = {
            symbol: 'BTC',
            timeframe: '15m',
            candles: [],
            trades: [],
            activeTradeId: null,
            loading: false
        };
        // 中文注释：交易记录K线图首次加载时，优先使用最新交易记录的交易对；无记录时再回退BTC
        this._tradeChartDefaultResolved = false;
        this.tradeChartCanvas = null;
        this.tradeChartCtx = null;
        this.tradeChartContainer = null;
        this.tradeChartInstance = null;
        this.tradeCandleSeries = null;
        this.tradeVolumeSeries = null;
        this.tradeMarkerLayer = null;
        this.tradeMarkerTooltip = null;
        this._tradeTooltipHideTimer = null;
        this._tradeTooltipHovering = false;
        this._tradeChartResizeTimer = null;
        this._tradeChartRetryTimer = null;
        this._tradeChartResizeObserver = null;
        this._tradeChartInitialized = false;
        this.tokenizedTrendChartContainer = null;
        this.tokenizedTrendChartInstance = null;
        this.tokenizedTrendAreaSeries = null;
        this.tokenizedTrendReferenceSeries = null;
        this._tokenizedTrendInitialized = false;
        this._tokenizedTrendResizeTimer = null;
        this._tokenizedTrendResizeObserver = null;
        this._portfolioLoad = null;
        this._isPageVisible = document.visibilityState !== 'hidden';
        this.decisionsPage = 1;
        this.decisionsPageSize = 20;
        this.decisionFilters = { q: '' };
        this._closingSymbols = new Set();
        this._recentlyClosedSymbols = new Set();
        this._pendingCloseSymbol = null;
        this._positionMetaByKey = new Map();
        this.filterNameMap = new Map();
        this._requestInflight = new Map();
        this._requestCache = new Map();
        this._apiBackoffUntil = 0;
        this._apiBackoffFailures = 0;
        this._apiBackoffFirstFailureAt = 0;
        this._apiLastToastAt = 0;
        this._apiToastMinFailures = 4;
        this._apiToastMinFailureMs = 20000;
        this._apiToastIntervalMs = 180000;
        this._pollingErrorLogAt = new Map();
        this._loopTimers = [];
        this._requestQueue = [];
        this._requestQueueActive = 0;
        this._requestQueueMax = 4;
        this._requestQueueScheduled = false;
        this.init();
    }

    // 中文注释：安全计算收益率（ROE），避免除以0导致 Infinity/NaN；优先使用 openValue，缺失时回退到名义价值/杠杆
    safeRoe(pos) {
        const pnl = Number(pos?.unrealizedPnl) || 0;
        let base = Number(pos?.openValue) || 0; // 优先使用后端提供的开仓保证金
        if (!(base > 0)) {
            const qty = Math.abs(Number(pos?.quantity) || 0);
            const entry = Math.abs(Number(pos?.entryPrice) || 0);
            const lev = Number(pos?.leverage) || 0;
            const notional = qty * entry; // 名义价值 = 数量 × 开仓价（USDT 线性合约）
            if (notional > 0) {
                base = lev > 0 ? (notional / lev) : notional; // 若有杠杆，回退为保证金估算，否则用名义价值
            }
        }
        if (!(base > 0)) return "--"; // 仍无法确定分母时，返回占位
        const val = (pnl / base) * 100;
        if (!Number.isFinite(val)) return "--";
        return val.toFixed(2);
    }

    // 中文注释：持仓表第一行展示真实数量，避免小仓位被保证金取整误显示为 0。
    formatPositionQuantity(value) {
        const quantity = Math.abs(Number(value) || 0);
        if (!(quantity > 0)) return "0";
        if (quantity >= 1000) {
            return quantity.toLocaleString('en-US', { maximumFractionDigits: 2 });
        }
        if (quantity >= 1) {
            return quantity.toFixed(4).replace(/\.?0+$/, '');
        }
        const fixed = quantity.toFixed(8).replace(/\.?0+$/, '');
        return fixed === "0" ? quantity.toPrecision(4) : fixed;
    }

    isUsEquityPosition(pos) {
        return pos?.assetClass === 'us_equity' || pos?.source === 'us_equity' || pos?.riskProfile === 'us_equity';
    }

    // 中文注释：把后端逻辑仓位档案转成前端可读标签，避免多周期仓位只显示同一个币种。
    formatPositionProfile(pos) {
        if (this.isUsEquityPosition(pos)) {
            return '美股永续';
        }
        const horizonMap = {
            long_term: '长线',
            medium_term: '中线',
            short_term: '短线',
            scalp: '超短线'
        };
        const riskMap = {
            long_term: '长线风控',
            medium_term: '中线风控',
            short_term: '短线风控',
            scalp: '高频风控'
        };
        const horizonKey = String(pos?.timeHorizon || pos?.time_horizon || 'medium_term');
        const riskKey = String(pos?.riskProfile || pos?.risk_profile || horizonKey || 'medium_term');
        const horizon = horizonMap[horizonKey] || horizonKey.replace(/_/g, ' ');
        const risk = riskMap[riskKey] || riskKey.replace(/_/g, ' ');
        return horizon === risk ? horizon : `${horizon} / ${risk}`;
    }

    // 中文注释：首页仓位面板空间较窄，使用短标签避免档案信息压住盈亏。
    formatPositionProfileCompact(pos) {
        const full = this.formatPositionProfile(pos);
        const compactMap = {
            '长线 / 长线风控': '长线',
            '中线 / 中线风控': '中线',
            '短线 / 短线风控': '短线',
            '超短线 / 高频风控': '超短/高频'
        };
        return compactMap[full] || full.replace(/风控/g, '').replace(/\s+\/\s+/g, '/');
    }

    // 中文注释：持仓表合约列使用单字档案标识，悬停查看完整档案。
    formatPositionProfileBadge(pos) {
        if (this.isUsEquityPosition(pos)) {
            return { text: '美股', className: 'equity' };
        }
        const horizonKey = String(pos?.timeHorizon || pos?.time_horizon || 'medium_term');
        const textMap = {
            long_term: '长',
            medium_term: '中',
            short_term: '短',
            scalp: '超'
        };
        const classMap = {
            long_term: 'long-term',
            medium_term: 'medium-term',
            short_term: 'short-term',
            scalp: 'scalp'
        };
        return {
            text: textMap[horizonKey] || this.formatPositionProfileCompact(pos).slice(0, 1) || '档',
            className: classMap[horizonKey] || 'custom'
        };
    }

    shortPositionUid(pos) {
        const uid = String(pos?.positionUid || pos?.position_uid || '');
        if (!uid) return '';
        return uid.length > 14 ? `${uid.slice(0, 6)}…${uid.slice(-5)}` : uid;
    }

    // 中文注释：持仓/交易页顶部摘要统一写入，避免各加载函数重复处理颜色与悬浮完整值。
    setPortfolioSummaryValue(id, text, tone = 'neutral') {
        const el = document.getElementById(id);
        if (!el) return;
        const value = String(text ?? '--');
        el.textContent = value;
        el.title = value;
        const toneColor = {
            positive: 'var(--neon-green)',
            negative: 'var(--neon-red)',
            ok: 'var(--neon-green)',
            danger: 'var(--neon-red)',
            warn: 'var(--neon-yellow)',
            muted: 'var(--text-dim)',
            neutral: 'var(--text-main)'
        }[tone];
        el.style.color = toneColor || 'var(--text-main)';
    }

    updatePortfolioPositionSummary(positions) {
        const list = Array.isArray(positions) ? positions : [];
        const margin = list.reduce((sum, pos) => sum + (Number(pos.openValue) || 0), 0);
        const pnl = list.reduce((sum, pos) => sum + (Number(pos.unrealizedPnl) || 0), 0);
        const roe = margin > 0 ? (pnl / margin) * 100 : null;
        const pnlTone = pnl > 0 ? 'positive' : pnl < 0 ? 'negative' : 'neutral';
        const roeTone = roe === null ? 'muted' : roe > 0 ? 'positive' : roe < 0 ? 'negative' : 'neutral';

        this.setPortfolioSummaryValue('portfolio-summary-positions', String(list.length));
        this.setPortfolioSummaryValue('portfolio-summary-margin', `$${margin.toFixed(2)}`);
        this.setPortfolioSummaryValue('portfolio-summary-pnl', `${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}`, pnlTone);
        this.setPortfolioSummaryValue('portfolio-summary-roe', roe === null ? '--' : `${roe >= 0 ? '+' : ''}${roe.toFixed(2)}%`, roeTone);
    }

    updateTradePager(page, total, pageSize) {
        const totalPages = Math.max(1, Math.ceil((Number(total) || 0) / Math.max(1, Number(pageSize) || 1)));
        const currentPage = Math.min(Math.max(1, Number(page) || 1), totalPages);
        const text = `${currentPage} / ${totalPages}`;
        this.setTxt('trade-page-inline', text);
        const prevBtn = document.getElementById('trades-prev');
        const nextBtn = document.getElementById('trades-next');
        if (prevBtn) prevBtn.disabled = currentPage <= 1;
        if (nextBtn) nextBtn.disabled = currentPage >= totalPages;
    }

    async fetchJsonOnce(key, url, options = {}) {
        const {
            timeoutMs = 8000,
            cacheMs = 0,
            fetchOptions = {},
            allowDuringBackoff = false,
            priority = 'normal'
        } = options;
        const now = Date.now();
        const cached = this._requestCache.get(key);
        if (cached && cacheMs > 0 && now - cached.ts < cacheMs) return cached.data;
        if (!allowDuringBackoff && this._apiBackoffUntil > now) {
            if (cached) return cached.data;
            const err = new Error(`后端暂时不可用，暂停自动刷新 ${Math.ceil((this._apiBackoffUntil - now) / 1000)} 秒`);
            err.silent = true;
            err.transient = true;
            throw err;
        }
        const inflight = this._requestInflight.get(key);
        if (inflight) return inflight;

        const fetchTask = () => {
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timer = controller
                ? setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
                : null;
            return fetch(url, {
                ...fetchOptions,
                signal: controller?.signal || fetchOptions.signal
            }).finally(() => {
                if (timer) clearTimeout(timer);
            });
        };
        const task = this.enqueueRequest(fetchTask, { priority, allowDuringBackoff })
            .then(async (res) => {
                if (this.handleAuthFailureResponse?.(res)) {
                    const err = new Error(`认证失败 ${res.status}: ${url}`);
                    err.status = res.status;
                    throw err;
                }
                if (!res.ok) {
                    const err = new Error(`请求失败 ${res.status}: ${url}`);
                    err.status = res.status;
                    throw err;
                }
                const data = await res.json();
                this.recordApiRequestSuccess();
                if (cacheMs > 0) this._requestCache.set(key, { ts: Date.now(), data });
                return data;
            })
            .catch((error) => {
                this.recordApiRequestFailure(error, url);
                throw error;
            })
            .finally(() => {
                this._requestInflight.delete(key);
            });
        this._requestInflight.set(key, task);
        return task;
    }

    enqueueRequest(task, options = {}) {
        const priority = options.priority === 'high' ? 'high' : 'normal';
        const allowDuringBackoff = options.allowDuringBackoff === true;
        if (allowDuringBackoff || priority === 'high') return task();
        return new Promise((resolve, reject) => {
            this._requestQueue.push({ task, resolve, reject, priority });
            this.drainRequestQueue();
        });
    }

    drainRequestQueue() {
        if (this._requestQueueScheduled) return;
        this._requestQueueScheduled = true;
        setTimeout(() => {
            this._requestQueueScheduled = false;
            while (this._requestQueueActive < this._requestQueueMax && this._requestQueue.length > 0) {
                const nextIndex = this._requestQueue.findIndex((item) => item.priority === 'high');
                const index = nextIndex >= 0 ? nextIndex : 0;
                const item = this._requestQueue.splice(index, 1)[0];
                this._requestQueueActive += 1;
                Promise.resolve()
                    .then(() => item.task())
                    .then(item.resolve, item.reject)
                    .finally(() => {
                        this._requestQueueActive = Math.max(0, this._requestQueueActive - 1);
                        this.drainRequestQueue();
                    });
            }
        }, 25);
    }

    isTransientApiError(error) {
        const status = Number(error?.status || 0);
        const name = String(error?.name || '');
        const message = String(error?.message || '');
        return status >= 500 || name === 'AbortError' || /Failed to fetch|NetworkError|ERR_CONNECTION_RESET|502|503|504/i.test(message);
    }

    recordApiRequestSuccess() {
        this._apiBackoffFailures = 0;
        this._apiBackoffFirstFailureAt = 0;
        this._apiBackoffUntil = 0;
    }

    recordApiRequestFailure(error, url = '') {
        if (!this.isTransientApiError(error)) return;
        const now = Date.now();
        this._apiBackoffFailures = Math.min(6, this._apiBackoffFailures + 1);
        if (!this._apiBackoffFirstFailureAt || this._apiBackoffFailures === 1) {
            this._apiBackoffFirstFailureAt = now;
        }
        const backoffMs = Math.min(60000, 8000 * this._apiBackoffFailures);
        this._apiBackoffUntil = Math.max(this._apiBackoffUntil, now + backoffMs);
        error.transient = true;
        const failureDurationMs = now - this._apiBackoffFirstFailureAt;
        const shouldToast =
            this._apiBackoffFailures >= this._apiToastMinFailures &&
            failureDurationMs >= this._apiToastMinFailureMs &&
            now - this._apiLastToastAt > this._apiToastIntervalMs;
        if (shouldToast) {
            this._apiLastToastAt = now;
            const pauseSeconds = Math.max(1, Math.ceil((this._apiBackoffUntil - now) / 1000));
            this.showToast?.('API', `后端连续 ${this._apiBackoffFailures} 次不可用，已临时降低刷新频率（约 ${pauseSeconds} 秒）`, 'error');
        }
        this.logPollingError(`API 请求失败: ${url}`, error);
    }

    logPollingError(label, error) {
        if (error?.silent) return;
        const now = Date.now();
        const key = String(label || 'polling');
        const last = this._pollingErrorLogAt.get(key) || 0;
        if (now - last < 60000) return;
        this._pollingErrorLogAt.set(key, now);
        console.warn(label, error);
    }

    addLoopTimer(callback, intervalMs) {
        const id = setInterval(callback, intervalMs);
        this._loopTimers.push(id);
        return id;
    }

    async loadFeatureFlags() {
        try {
            const response = await fetch('/api/features', { cache: 'no-store' });
            if (!response.ok) return;
            const features = await response.json();
            this.tokenizedStockModuleEnabled = features.tokenizedStockModule === true;
            if (features.configReadOnly === true) {
                this.configLocked = true;
                document.documentElement.dataset.configLocked = '1';
                document.querySelectorAll('[data-opmode-set], #scanner-start-btn, #scanner-stop-btn, #scanner-pipeline-toggle-btn, #init-data-btn, #config-backup-import-btn, #reset-config-btn, #reset-data-btn').forEach(button => { button.disabled = true; });
                this.isConfigEditable = false;
                this.setConfigReadOnly(true);
                const edit = document.getElementById('cfg-edit');
                if (edit) edit.disabled = true;
            }
            const tab = document.getElementById('tokenized-equities-tab');
            if (tab) tab.style.display = this.tokenizedStockModuleEnabled ? '' : 'none';
            const aiEqTab = document.getElementById('ai-tab-equity');
            if (aiEqTab) aiEqTab.style.display = this.tokenizedStockModuleEnabled ? '' : 'none';
            if (this.isLoggedIn && this.tokenizedStockModuleEnabled && !this.tradeSymbolCatalog?.equitiesLoaded) {
                void this.loadTradeSymbolCatalog(true).then(() => {
                    const curSym = this.normalizeChartSymbol(this.tradeChart?.symbol || '');
                    if (curSym && this.isUsEquityTradeSymbol(curSym) && (!this.tradeChart?.candles?.length || this._renderedChartSymbol !== curSym)) {
                        void this.loadTradeChart();
                    }
                });
            }
        } catch (error) {
            console.warn('模块开关加载失败，保持默认隐藏', error);
        }
    }

    async init() {
        this.initLoginListeners();
        await this.checkLoginStatus();
        void this.loadFeatureFlags();
        this.initListeners();
        this.initConfigTooltips();
        this.initConfigDependencyGroups();
        this.initConfigSaveScopes();
        this.setupTicker(); // 中文注释：确保在动画启动前完成内容重复
        await this.loadInitialDashboard();
        this.isConfigEditable = false;
        this.setConfigReadOnly(true);
        const ticker = document.getElementById('ticker');
        ticker?.classList.add('scrolling');
        this.startLoop();
    }

    async loadInitialDashboard() {
        if (!this.isLoggedIn) return;
        this._dashboardReadsDeferred = this.isActiveTab('tab-scan') || this.isActiveTab('tab-quant');
        if (!this._dashboardReadsDeferred && !this.equityChart) void this.initChart();
        await Promise.allSettled([
            this.isActiveTab('tab-portfolio') ? this.loadPortfolioTab() : undefined,
            this._dashboardReadsDeferred ? undefined : this.loadDashboardOverview(),
            this.loadAccountData(),
            this.loadTickerPrices(),
            this.loadOperationMode(),
            this.loadCircuitBreakerStatus(),
            this.loadOpsSafetyStatus(),
            this.loadTradeSymbolCatalog(true)
        ]);
    }

    async loadDashboardOverview() {
        this._dashboardReadsDeferred = false;
        await Promise.allSettled([
            this.loadLogsData(),
            this.loadStats(),
            this.loadStrategyData(),
            this.loadDashboardPositionsSummary(),
            window.DashboardOverview?.refresh?.()
        ]);
    }

    startLoop() {
        if (this._loopTimers.length > 0) return;
        this.addLoopTimer(() => this.updateTime(), 1000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-dashboard') || this.isActiveTab('tab-portfolio') || this.isActiveTab('tab-quant') || this.isActiveTab('tab-scan')) {
                this.loadAccountData();
            }
        }, 5000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-portfolio')) {
                this.loadPositionsData();
                this.loadOpenOrdersData();
            }
        }, 5000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-dashboard') || this.isActiveTab('tab-scan') || this.isActiveTab('tab-portfolio')) {
                this.loadTickerPrices();
            }
        }, 15000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-dashboard') || this.isActiveTab('tab-diagnostics') || this.isActiveTab('tab-portfolio')) {
                this.loadCircuitBreakerStatus();
            }
        }, 10000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-dashboard') || this.isActiveTab('tab-diagnostics') || this.isActiveTab('tab-portfolio') || this.isActiveTab('tab-scan')) {
                this.loadOpsSafetyStatus();
            }
        }, 10000);
        this.addLoopTimer(() => {
            if (!this._isPageVisible || !this.isLoggedIn) return;
            if (this.isActiveTab('tab-portfolio')) {
                if (!this.tradeChart.loading && !this._renderedChartSymbol) this.loadTradeChart();
                this.loadTradesPage(this.tradesPage);
                this.loadTradeReconciliations();
                this.loadStartupTradeStateCheck();
            }
            if (this.isActiveTab('tab-dashboard')) {
                this.loadLogsData();
                this.updateChart();
                this.loadStats();
                this.loadDashboardPositionsSummary();
            }
            if (this.isActiveTab('tab-tokenized-equities')) {
                this.loadTokenizedStockContracts({ silent: true });
            }
        }, 30000);
        this.addLoopTimer(() => this.checkTokenExpiry(), 30000);
        this.installChartFeedLifecycle();
        this.syncExchangeStream();
    }

    installChartFeedLifecycle() {
        document.addEventListener('visibilitychange', () => this.handleVisibilityChange());
        const pane = document.getElementById('tab-portfolio');
        if (pane) new MutationObserver(() => this.syncChartFeed()).observe(pane, {attributes:true, attributeFilter:['class']});
        window.addEventListener('pagehide', () => { this.stopChartFeed(); this.stopExchangeStream(); });
        window.addEventListener('pageshow', () => { this.syncChartFeed(); this.syncExchangeStream(); });
    }

    stopExchangeStream() {
        clearTimeout(this._exchangeSyncDebounce);
        this._exchangeSyncDebounce = null;
        this._exchangeSyncFeed?.close();
        this._exchangeSyncFeed = null;
    }

    syncExchangeStream() {
        if (!this.isLoggedIn || document.visibilityState === 'hidden' || !window.EventSource) {
            this.stopExchangeStream();
            return;
        }
        if (this._exchangeSyncFeed) return;
        const feed = this._exchangeSyncFeed = new EventSource('/api/exchange-sync/stream');
        feed.onmessage = (event) => {
            if (feed !== this._exchangeSyncFeed) return;
            let payload = null;
            try { payload = JSON.parse(event.data); } catch {}
            if (!payload || payload.type !== 'exchange_sync') return;
            clearTimeout(this._exchangeSyncDebounce);
            this._exchangeSyncDebounce = setTimeout(() => {
                if (!this.isLoggedIn) return;
                this._positionsSnapshotPromise = null;
                this._openOrdersSnapshotPromise = null;
                void this.loadPositionsData();
                void this.loadOpenOrdersData();
                if (this.isActiveTab('tab-dashboard')) {
                    void this.loadDashboardPositionsSummary();
                    window.DashboardOverview?.refresh?.();
                }
                if (payload.hasEquity || this.isActiveTab('tab-tokenized-equities')) {
                    window.UsEquityPerp?.refresh?.({ silent: true });
                }
                if (this.isActiveTab('tab-portfolio')) {
                    void this.loadTradesPage(this.tradesPage);
                    if (!this.tradeChart.loading) {
                        const hitActiveSym = Array.isArray(payload.symbols) && payload.symbols.some(
                            (s) => this.normalizeChartSymbol(s) === this.tradeChart.symbol
                        );
                        if (hitActiveSym) {
                            void this.loadTradeChart();
                        }
                    }
                }
            }, 350);
        };
        feed.onerror = () => {
            // EventSource 原生自动重连，无需手动轮询风暴
        };
    }

    isActiveTab(tabId) {
        return document.getElementById(tabId)?.classList.contains('active') === true;
    }

    ensureTradeChartInitialized() {
        if (this._tradeChartInitialized) return;
        this.initTradeChart();
        this._tradeChartInitialized = true;
    }

    ensureTokenizedTrendChartInitialized() {
        if (this._tokenizedTrendInitialized) return;
        this.initTokenizedTrendChart();
        this._tokenizedTrendInitialized = true;
    }

    ensurePaperTradesChartInitialized() {
        if (this._paperTradesChartInitialized) return;
        this.initPaperTradesChart();
        this._paperTradesChartInitialized = true;
    }

    initPaperTradesChart() {
        this.paperTradesChartContainer = document.getElementById('paper-trades-chart');
        if (!this.paperTradesChartContainer) return;
        if (!window.LightweightCharts) {
            this.togglePaperTradesChartEmpty(true, '图表组件加载失败');
            return;
        }
        this.paperTradesChartInstance = LightweightCharts.createChart(this.paperTradesChartContainer, {
            width: this.paperTradesChartContainer.clientWidth,
            height: this.paperTradesChartContainer.clientHeight,
            layout: {
                background: { type: LightweightCharts.ColorType.Solid, color: '#03070d' },
                textColor: '#9fb6c9',
                fontFamily: "'JetBrains Mono', 'Noto Sans SC', sans-serif"
            },
            grid: {
                vertLines: { color: 'rgba(0, 243, 255, 0.08)' },
                horzLines: { color: 'rgba(0, 243, 255, 0.08)' }
            },
            rightPriceScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                scaleMargins: { top: 0.18, bottom: 0.16 }
            },
            timeScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                timeVisible: true,
                secondsVisible: false,
                tickMarkFormatter: (time, tickMarkType) => this.formatTradeChartAxisTime(time, tickMarkType)
            },
            localization: {
                locale: document.documentElement.lang,
                timeFormatter: (time) => this.formatTradeChartCrosshairTime(time),
                priceFormatter: (price) => this.formatPaperSignedMoney(price)
            },
            crosshair: {
                mode: LightweightCharts.CrosshairMode.Normal
            },
            handleScroll: true,
            handleScale: true
        });
        this.paperTradesCurveSeries = this.paperTradesChartInstance.addAreaSeries({
            lineColor: '#00f3ff',
            topColor: 'rgba(0, 243, 255, 0.28)',
            bottomColor: 'rgba(0, 243, 255, 0.02)',
            lineWidth: 2,
            priceLineVisible: true,
            lastValueVisible: true,
            priceFormat: {
                type: 'custom',
                minMove: 0.01,
                formatter: (price) => this.formatPaperSignedMoney(price)
            }
        });
        if (window.ResizeObserver) {
            this.paperTradesChartResizeObserver = new ResizeObserver(() => this.resizePaperTradesChart());
            this.paperTradesChartResizeObserver.observe(this.paperTradesChartContainer);
        }
        window.addEventListener('resize', () => this.resizePaperTradesChart());
    }

    resizePaperTradesChart() {
        if (!this.paperTradesChartInstance || !this.paperTradesChartContainer) return;
        const width = this.paperTradesChartContainer.clientWidth;
        const height = this.paperTradesChartContainer.clientHeight;
        if (width <= 0 || height <= 0) return;
        this.paperTradesChartInstance.applyOptions({ width, height });
    }

    initTokenizedTrendChart() {
        this.tokenizedTrendChartContainer = document.getElementById('tokenized-trend-chart');
        if (!this.tokenizedTrendChartContainer) return;
        if (!window.LightweightCharts) {
            this.toggleTokenizedTrendEmpty(true, '趋势图库加载失败');
            return;
        }
        this.tokenizedTrendChartInstance = LightweightCharts.createChart(this.tokenizedTrendChartContainer, {
            width: this.tokenizedTrendChartContainer.clientWidth,
            height: this.tokenizedTrendChartContainer.clientHeight,
            layout: {
                background: { type: LightweightCharts.ColorType.Solid, color: '#03070d' },
                textColor: 'rgba(217, 226, 236, 0.72)',
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 11
            },
            grid: {
                vertLines: { color: 'rgba(0, 243, 255, 0.05)' },
                horzLines: { color: 'rgba(0, 243, 255, 0.08)' }
            },
            crosshair: {
                mode: LightweightCharts.CrosshairMode.Normal,
                vertLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#001f26' },
                horzLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#001f26' }
            },
            rightPriceScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                scaleMargins: { top: 0.14, bottom: 0.18 }
            },
            timeScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                timeVisible: true,
                secondsVisible: false,
                rightOffset: 8,
                barSpacing: 9,
                tickMarkFormatter: (time, tickMarkType) => this.formatTradeChartAxisTime(time, tickMarkType)
            },
            localization: {
                locale: document.documentElement.lang,
                timeFormatter: (time) => this.formatTradeChartCrosshairTime(time)
            },
            handleScroll: true,
            handleScale: true
        });
        this.tokenizedTrendAreaSeries = this.tokenizedTrendChartInstance.addAreaSeries({
            lineColor: '#00f3ff',
            topColor: 'rgba(0, 243, 255, 0.28)',
            bottomColor: 'rgba(0, 243, 255, 0.02)',
            lineWidth: 2,
            priceFormat: {
                type: 'custom',
                minMove: 0.0001,
                formatter: (price) => this.formatChartPrice(price)
            }
        });
        this.tokenizedTrendReferenceSeries = this.tokenizedTrendChartInstance.addLineSeries({
            color: 'rgba(255, 204, 0, 0.85)',
            lineWidth: 1,
            lineStyle: LightweightCharts.LineStyle.Dashed,
            priceLineVisible: false,
            lastValueVisible: true,
            priceFormat: {
                type: 'custom',
                minMove: 0.0001,
                formatter: (price) => this.formatChartPrice(price)
            }
        });
        if (window.ResizeObserver) {
            this._tokenizedTrendResizeObserver = new ResizeObserver(() => this.scheduleTokenizedTrendRender());
            this._tokenizedTrendResizeObserver.observe(this.tokenizedTrendChartContainer);
        }
        window.addEventListener('resize', () => this.scheduleTokenizedTrendRender());
    }

    scheduleTokenizedTrendRender(delay = 120) {
        clearTimeout(this._tokenizedTrendResizeTimer);
        this._tokenizedTrendResizeTimer = setTimeout(() => this.renderTokenizedTrendChart(), delay);
    }

    loadPortfolioTab() {
        if (!this.isLoggedIn) return Promise.resolve();
        if (this._portfolioLoad) return this._portfolioLoad;
        this.ensureTradeChartInitialized();
        this._portfolioLoad = Promise.all([
            this.loadPositionsData().then(() => this.loadTradesPage(this.tradesPage || 1)),
            this.loadOpenOrdersData(),
            this.loadTradeReconciliations(),
            this.loadStartupTradeStateCheck()
        ]).then(() => this.refreshTradeChartWhenVisible())
          .finally(() => { this._portfolioLoad = null; });
        return this._portfolioLoad;
    }

    handleVisibilityChange() {
        this._isPageVisible = document.visibilityState !== 'hidden';
        this.syncChartFeed();
        this.syncExchangeStream();
        if (!this._isPageVisible) {
            this.clearPaperStatusRefresh();
            return;
        }
        this.refreshVisibleData();
    }

    refreshVisibleData() {
        if (!this.isLoggedIn) return;
        this.loadAccountData();
        this.loadTickerPrices();
        this.loadCircuitBreakerStatus();
        if (this.isActiveTab('tab-dashboard')) {
            this.loadLogsData();
            this.loadStats();
            this.updateChart();
            this.loadDashboardPositionsSummary();
        }
        this.loadOpsSafetyStatus();
        if (this.isActiveTab('tab-portfolio')) {
            this.loadPortfolioTab();
        }
        if (this.isActiveTab('tab-tokenized-equities')) {
            this.loadTokenizedStockContracts();
        }
    }

    updateTime() {
        window.QuantUI?.SyncHealth?.render();
    }

    // --- CHARTING ---
    async initChart() {
        if (this._equityChartInitPromise) return this._equityChartInitPromise;
        this._equityChartInitPromise = (async () => {
            this.equityChartContainer = document.getElementById('equityChart');
            this.equityChartTooltip = document.getElementById('equity-chart-tooltip');
            if (!this.equityChartContainer) return;
            if (!window.LightweightCharts) {
                if (this.equityChartTooltip) {
                    this.equityChartTooltip.style.display = 'block';
                    this.equityChartTooltip.textContent = '图表组件加载失败';
                }
                return;
            }
            if (this.equityChartResizeObserver) {
                try { this.equityChartResizeObserver.disconnect(); } catch {}
                this.equityChartResizeObserver = null;
            }
            if (this.equityChart) {
                try { this.equityChart.remove(); } catch {}
                this.equityChart = null;
            }
            // 清空容器内任何残留的旧 canvas/wrapper，防止折叠屏或并发初始化产生双图重叠溢出
            this.equityChartContainer.replaceChildren();
            const hostRect = (this.equityChartContainer.parentElement || this.equityChartContainer).getBoundingClientRect();
            const initWidth = Math.max(240, Math.floor(hostRect.width || this.equityChartContainer.clientWidth || 320));
            const initHeight = Math.max(180, Math.floor(hostRect.height || this.equityChartContainer.clientHeight || 260));
            this.equityChart = LightweightCharts.createChart(this.equityChartContainer, {
                width: initWidth,
                height: initHeight,
                layout: {
                    background: { type: LightweightCharts.ColorType.Solid, color: '#03070d' },
                    textColor: 'rgba(217, 226, 236, 0.72)',
                    fontFamily: "'JetBrains Mono', monospace",
                    fontSize: 11
                },
                grid: {
                    vertLines: { color: 'rgba(0, 243, 255, 0.05)' },
                    horzLines: { color: 'rgba(0, 243, 255, 0.08)' }
                },
                crosshair: {
                    mode: LightweightCharts.CrosshairMode.Normal,
                    vertLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#001f26' },
                    horzLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#001f26' }
                },
                rightPriceScale: {
                    borderColor: 'rgba(0, 243, 255, 0.18)',
                    scaleMargins: { top: 0.12, bottom: 0.18 }
                },
                timeScale: {
                    borderColor: 'rgba(0, 243, 255, 0.18)',
                    timeVisible: true,
                    secondsVisible: false,
                    rightOffset: 1,
                    barSpacing: 10,
                    minBarSpacing: 0.1,
                    lockVisibleTimeRangeOnResize: true,
                    tickMarkFormatter: (time, tickMarkType) => this.formatTradeChartAxisTime(time, tickMarkType)
                },
                localization: {
                    locale: document.documentElement.lang,
                    timeFormatter: (time) => this.formatTradeChartCrosshairTime(time)
                },
                handleScroll: true,
                handleScale: true
            });
            this.equityAreaSeries = this.equityChart.addAreaSeries({
                lineColor: '#00f3ff',
                topColor: 'rgba(0, 243, 255, 0.35)',
                bottomColor: 'rgba(0, 243, 255, 0.02)',
                lineWidth: 2,
                priceLineVisible: true,
                lastValueVisible: true
            });
            this.walletBalanceSeries = this.equityChart.addLineSeries({
                color: getComputedStyle(this.equityChartContainer).getPropertyValue('--neon-yellow').trim() || '#ffce56',
                lineWidth: 2,
                priceLineVisible: false,
                visible: Boolean(this.showWalletBalanceCurve),
                lastValueVisible: Boolean(this.showWalletBalanceCurve)
            });
            const walletToggle = document.getElementById('wallet-chart-label');
            if (walletToggle && !walletToggle.dataset.boundWalletToggle) {
                walletToggle.dataset.boundWalletToggle = '1';
                walletToggle.addEventListener('click', () => this.toggleWalletBalanceCurve());
            }
            this.syncWalletBalanceSeries();
            this.equityChart.subscribeCrosshairMove((param) => this.handleEquityChartHover(param));
            if (window.ResizeObserver) {
                this.equityChartResizeObserver = new window.ResizeObserver(() => this.resizeEquityChart());
                this.equityChartResizeObserver.observe(this.equityChartContainer.parentElement || this.equityChartContainer);
            }
            if (!this._equityWindowResizeBound) {
                this._equityWindowResizeBound = true;
                window.addEventListener('resize', () => this.resizeEquityChart());
            }
            return this.updateChart();
        })().finally(() => {
            this._equityChartInitPromise = null;
        });
        return this._equityChartInitPromise;
    }

    resizeEquityChart() {
        if (!this.equityChart || !this.equityChartContainer) return;
        const host = this.equityChartContainer.parentElement || this.equityChartContainer;
        const rect = host.getBoundingClientRect();
        const width = Math.floor(rect.width || this.equityChartContainer.clientWidth || 0);
        const height = Math.floor(rect.height || this.equityChartContainer.clientHeight || 0);
        if (width < 80 || height < 80) return;
        this.equityChart.applyOptions({ width, height });
        this.equityChart.resize(width, height);
        this.fitEquityChartWhenVisible();
    }

    fitEquityChartWhenVisible() {
        if (!this._equityFitPending || !this.equityChart ||
            (this.equityChartContainer && !this.equityChartContainer.clientWidth)) return;
        this.equityChart.timeScale().fitContent();
        this._equityFitPending = false;
    }

    syncWalletBalanceSeries() {
        const show = Boolean(this.showWalletBalanceCurve);
        const walletLegend = document.getElementById('wallet-chart-label');
        if (walletLegend) {
            walletLegend.classList.toggle('is-inactive', !show);
            walletLegend.setAttribute('aria-pressed', show ? 'true' : 'false');
        }
        if (!this.walletBalanceSeries) return;
        const points = show ? (this._walletSeriesPoints || []) : [];
        this.walletBalanceSeries.applyOptions({
            visible: show,
            lastValueVisible: show,
            pointMarkersVisible: show && points.filter(row => row.value !== undefined).length === 1
        });
        this.walletBalanceSeries.setData(points);
    }

    toggleWalletBalanceCurve() {
        this.showWalletBalanceCurve = !this.showWalletBalanceCurve;
        this.syncWalletBalanceSeries();
        if (this.equityChartTooltip) this.equityChartTooltip.style.display = 'none';
        if (this.equityChart && this.equityHistory.length) {
            this.equityChart.timeScale().fitContent();
        }
    }

    async updateChart() {
        if (!this.isLoggedIn) return;
        const range = this.equityRange;
        const requestId = this._equityChartRequestId = (this._equityChartRequestId || 0) + 1;
        const status = document.getElementById('equity-chart-status');
        const current = () => this.isLoggedIn && requestId === this._equityChartRequestId && range === this.equityRange;
        if (status) status.textContent = '正在加载…';
        try {
            const data = await this.fetchJsonOnce(
                `history:range:${range}`,
                `/api/history?range=${encodeURIComponent(range)}`,
                { timeoutMs: 10000, cacheMs: 30000 }
            );
            if (!current()) return;
            if (!Array.isArray(data.history)) throw new Error('账户历史响应无效');
            this.equityChartCurrency = data.equityCurrency === 'USD' ? 'USD' : 'USDT';
            QuantI18n.bind(document.getElementById('equity-chart-label'), this.equityChartCurrency === 'USD' ? '折算权益（USD）' : '账户权益（USDT）');
            this.equityHistory = this.normalizeEquityHistory(data.history);
            const hasWallet = this.equityHistory.some(row => row.walletBalanceUsdt !== null);
            const walletLegend = document.getElementById('wallet-chart-label');
            if (walletLegend) walletLegend.hidden = !hasWallet && data.walletHistorySupported !== true;
            if (this.equityChartTooltip) this.equityChartTooltip.style.display = 'none';
            const formatDate = (row) => new Date(row.timestamp).toLocaleString(document.documentElement.lang, { timeZone: 'Asia/Shanghai', hour12: false });
            const walletStatus = data.walletHistorySupported && !hasWallet ? ' · 暂无钱包余额历史' : '';
            if (status) status.textContent = this.equityHistory.length
                ? `实际记录 ${formatDate(this.equityHistory[0])} — ${formatDate(this.equityHistory.at(-1))} · 北京时间 · 保留峰谷${walletStatus}`
                : '所选时间范围内暂无记录';
            if (!this.equityAreaSeries) return;
            this.resizeEquityChart();
            const points = this.equityHistory.map((d) => ({
                time: d.time,
                value: d.totalValue
            }));
            this.equityAreaSeries.setData(points);
            const wallet = this.equityHistory.map(({ time, walletBalanceUsdt }) =>
                walletBalanceUsdt === null ? { time } : { time, value: walletBalanceUsdt });
            this._walletSeriesPoints = hasWallet ? wallet : [];
            this.syncWalletBalanceSeries();
            if (this._equityRenderedRange !== range || !points.length) this._equityFitPending = points.length > 0;
            this._equityRenderedRange = points.length ? range : undefined;
            this.fitEquityChartWhenVisible();
        } catch (e) {
            if (!current()) return;
            if (status) status.textContent = '加载失败，当前曲线未更新';
            console.error('Chart error', e);
        }
    }

    normalizeEquityHistory(history) {
        const byTime = new Map();
        for (const item of history || []) {
            const time = Math.floor(new Date(item.timestamp).getTime() / 1000);
            if (!Number.isFinite(time)) continue;
            byTime.set(time, {
                time,
                timestamp: item.timestamp,
                totalValue: Number(item.totalValue) || 0,
                walletBalanceUsdt: typeof item.walletBalanceUsdt === 'number' && Number.isFinite(item.walletBalanceUsdt)
                    ? item.walletBalanceUsdt : null,
                unrealizedPnl: Number(item.unrealizedPnl) || 0,
                returnPercent: Number(item.returnPercent) || 0
            });
        }
        return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    }

    handleEquityChartHover(param) {
        if (!this.equityChartTooltip || !this.equityChartContainer) return;
        if (!param?.time || !param?.point) {
            this.equityChartTooltip.style.display = 'none';
            return;
        }
        const row = this.equityHistory.find((item) => Number(item.time) === Number(param.time));
        if (!row) {
            this.equityChartTooltip.style.display = 'none';
            return;
        }
        const pnlColor = row.unrealizedPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        const returnColor = row.returnPercent >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        const currency = this.equityChartCurrency === 'USD' ? 'USD' : 'USDT';
        const returnRow = currency === 'USD' ? '' : `<div class="equity-chart-tooltip-row"><span>收益率</span><strong style="color:${returnColor}">${row.returnPercent >= 0 ? '+' : ''}${row.returnPercent.toFixed(2)}%</strong></div>`;
        const walletRow = this.showWalletBalanceCurve && row.walletBalanceUsdt !== null ? `<div class="equity-chart-tooltip-row"><span>USDT 钱包余额</span><strong>${row.walletBalanceUsdt.toFixed(2)} USDT</strong></div>` : '';
        this.equityChartTooltip.innerHTML = `
            <div class="equity-chart-tooltip-title">${this.formatTradeChartCrosshairTime(row.time)}</div>
            <div class="equity-chart-tooltip-row"><span>${currency === 'USD' ? '折算权益' : '账户权益'}</span><strong>${row.totalValue.toFixed(2)} ${currency}</strong></div>
            ${walletRow}
            <div class="equity-chart-tooltip-row"><span>未实现盈亏</span><strong style="color:${pnlColor}">${row.unrealizedPnl >= 0 ? '+' : ''}${row.unrealizedPnl.toFixed(2)} ${currency}</strong></div>
            ${returnRow}
        `;
        this.equityChartTooltip.style.display = 'block';
        const wrap = this.equityChartContainer.getBoundingClientRect();
        const tooltipW = this.equityChartTooltip.offsetWidth || 220;
        const tooltipH = this.equityChartTooltip.offsetHeight || 120;
        const left = Math.max(8, Math.min(wrap.width - tooltipW - 8, param.point.x + 14));
        const top = Math.max(8, Math.min(wrap.height - tooltipH - 8, param.point.y - tooltipH - 12));
        this.equityChartTooltip.style.left = `${left}px`;
        this.equityChartTooltip.style.top = `${top}px`;
    }

    initTradeChart() {
        this.tradeChartContainer = document.getElementById('trade-kline-chart');
        this.tradeMarkerLayer = document.getElementById('trade-marker-layer');
        this.tradeMarkerTooltip = document.getElementById('trade-marker-tooltip');
        this.tradeMarkerTooltip?.addEventListener('mouseenter', () => {
            this._tradeTooltipHovering = true;
            clearTimeout(this._tradeTooltipHideTimer);
        });
        this.tradeMarkerTooltip?.addEventListener('mouseleave', () => {
            this._tradeTooltipHovering = false;
            this.scheduleTradeTooltipHide();
        });
        if (!this.tradeChartContainer) return;
        if (!window.LightweightCharts) {
            this.toggleTradeChartEmpty(true, 'K线图库加载失败');
            return;
        }
        const kit = window.QuantUI?.TradingChartKit;
        const chartOptions = kit
            ? kit.createChartOptions({
                width: this.tradeChartContainer.clientWidth,
                height: this.tradeChartContainer.clientHeight
            })
            : {
                width: this.tradeChartContainer.clientWidth,
                height: this.tradeChartContainer.clientHeight,
                layout: {
                    background: { type: LightweightCharts.ColorType.Solid, color: '#050b14' },
                    textColor: 'rgba(198, 214, 228, 0.78)',
                    fontFamily: "'JetBrains Mono', monospace",
                    fontSize: 11
                },
                grid: {
                    vertLines: { color: 'rgba(125, 165, 195, 0.065)' },
                    horzLines: { color: 'rgba(125, 165, 195, 0.065)' }
                },
                crosshair: {
                    mode: LightweightCharts.CrosshairMode.Normal,
                    vertLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#0b2232' },
                    horzLine: { color: 'rgba(0, 243, 255, 0.42)', labelBackgroundColor: '#0b2232' }
                },
                rightPriceScale: {
                    borderColor: 'rgba(125, 165, 195, 0.18)',
                    scaleMargins: { top: 0.12, bottom: 0.2 }
                },
                timeScale: {
                    borderColor: 'rgba(125, 165, 195, 0.18)',
                    timeVisible: true,
                    secondsVisible: false,
                    rightOffset: 8,
                    barSpacing: 8,
                    tickMarkFormatter: (time, tickMarkType) => this.formatTradeChartAxisTime(time, tickMarkType)
                },
                localization: {
                    locale: document.documentElement.lang,
                    timeFormatter: (time) => this.formatTradeChartCrosshairTime(time)
                },
                handleScroll: true,
                handleScale: true
            };
        this.tradeChartInstance = LightweightCharts.createChart(this.tradeChartContainer, chartOptions);
        this.tradeCandleSeries = this.tradeChartInstance.addCandlestickSeries(
            kit
                ? kit.createCandleSeriesOptions({ formatPrice: (price) => this.formatChartPrice(price) })
                : {
                    upColor: '#0ecb81',
                    downColor: '#f6465d',
                    borderUpColor: '#0ecb81',
                    borderDownColor: '#f6465d',
                    wickUpColor: '#0ecb81',
                    wickDownColor: '#f6465d',
                    priceFormat: {
                        type: 'custom',
                        minMove: 0.0000000001,
                        formatter: (price) => this.formatChartPrice(price)
                    }
                }
        );
        this.tradeVolumeSeries = this.tradeChartInstance.addHistogramSeries(
            kit
                ? kit.createVolumeSeriesOptions()
                : {
                    color: 'rgba(14, 203, 129, 0.28)',
                    priceFormat: { type: 'volume' },
                    priceScaleId: 'volume',
                    lastValueVisible: false,
                    priceLineVisible: false,
                    scaleMargins: { top: 0.83, bottom: 0 }
                }
        );
        this.tradeChartInstance.priceScale('volume').applyOptions({
            scaleMargins: { top: 0.83, bottom: 0 },
            borderVisible: false
        });
        this.tradeChartInstance.subscribeClick((param) => this.handleTradeChartClick(param));
        this.tradeChartInstance.timeScale().subscribeVisibleTimeRangeChange(() => this.renderTradeOverlay());
        this.tradeChartInstance.subscribeCrosshairMove((param) => this.handleTradeChartHover(param));
        try { this._vpOverlayEnabled = localStorage.getItem('quant.tradeChart.vpEnabled') === 'true'; } catch { this._vpOverlayEnabled = false; }
        this._tradeChartKit = kit?.attachOverlay({
            chart: this.tradeChartInstance,
            series: this.tradeCandleSeries,
            container: this.tradeChartContainer,
            formatPrice: (price) => this.formatChartPrice(price),
            formatQty: (qty) => this.formatPositionQuantity(qty),
            onManagePosition: (pos) => window.PositionOpsDrawer?.openPosition?.(pos, 'protection'),
            onCancelOrder: (ord) => window.PositionOpsDrawer?.cancelOrder?.(ord),
            onDirectDragProtection: (evt) => window.PositionOpsDrawer?.handleChartDirectDrag?.(evt),
            getVolumeProfileEnabled: () => Boolean(this._vpOverlayEnabled),
            onToggleVolumeProfile: () => {
                this._vpOverlayEnabled = !this._vpOverlayEnabled;
                try { localStorage.setItem('quant.tradeChart.vpEnabled', String(this._vpOverlayEnabled)); } catch {}
                this.updateTradeVolumeProfileOverlay(this.tradeChart?.candles || []);
            },
            onQuickOpen: (ctx) => {
                const sym = this.tradeChart?.symbol || document.getElementById('trade-chart-symbol')?.value || 'BTC';
                const isEq = this.isUsEquityTradeSymbol(sym);
                window.ManualOpenDrawer?.open?.({
                    symbol: isEq ? `${this.normalizeChartSymbol(sym)}USDT` : sym,
                    isEquity: isEq,
                    latestPrice: ctx?.latestPrice || 0,
                    existingPosition: ctx?.position || null,
                    chartHostKind: 'portfolio',
                });
            },
            timeframes: ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d'],
            getTimeframe: () => this.tradeChart?.timeframe || document.getElementById('trade-chart-timeframe')?.value || '15m',
            getSymbol: () => this.tradeChart?.symbol || document.getElementById('trade-chart-symbol')?.value || 'BTC',
            onSelectTimeframe: (tf) => {
                const tfSelect = document.getElementById('trade-chart-timeframe');
                if (tfSelect && tf) {
                    tfSelect.value = tf;
                    tfSelect.dispatchEvent(new Event('change', { bubbles: true }));
                } else if (tf) {
                    this.tradeChart.timeframe = tf;
                    void this.loadTradeChart();
                }
            },
            onRefresh: () => void this.loadTradeChart(),
            enableIndicators: true,
            getIndicator: () => this.tradeChart?.indicator || '',
            onSelectIndicator: (mode) => this.selectChartIndicator(mode),
            onSelectTrade: (tr) => {
                if (!tr) return;
                this.tradeChart.activeTradeId = tr.id;
                this.highlightTradeRow(tr.id);
            }
        }) || null;
        this._tradeExtremaOverlay = window.QuantUI?.KlineExtremaOverlay?.attach({
            chart: this.tradeChartInstance,
            series: this.tradeCandleSeries,
            container: this.tradeChartContainer,
            formatPrice: (price) => this.formatChartPrice(price)
        }) || null;
        if (window.ResizeObserver) {
            this._tradeChartResizeObserver = new ResizeObserver(() => this.scheduleTradeChartRender());
            this._tradeChartResizeObserver.observe(this.tradeChartContainer);
        }
        window.addEventListener('resize', () => {
            this.scheduleTradeChartRender();
        });
    }

    scheduleTradeChartRender(delay = 120) {
        clearTimeout(this._tradeChartResizeTimer);
        this._tradeChartResizeTimer = setTimeout(() => this.refreshTradeChartWhenVisible(), delay);
    }

    refreshTradeChartWhenVisible() {
        const chart = this.tradeChartInstance;
        const container = this.tradeChartContainer;
        if (!chart || !container?.clientWidth || !container.clientHeight) return;
        if (this._chartRenderPending) {
            const options = this._chartRenderPending;
            this._chartRenderPending = null;
            this.renderTradeChart(options);
            return;
        }
        const range = chart.timeScale().getVisibleRange();
        chart.resize(container.clientWidth, container.clientHeight);
        if (range) chart.timeScale().setVisibleRange(range);
        this.renderTradeOverlay();
        this._tradeChartKit?.refresh();
        this._tradeExtremaOverlay?.refresh();
    }

    isUsEquityTradeSymbol(rawSym) {
        const base = this.normalizeChartSymbol(rawSym || '');
        if (!base) return false;
        if (this.tradeSymbolCatalog?.equitySet?.has?.(base)) return true;
        if (Array.isArray(this._portfolioPositions)) {
            const matchPos = this._portfolioPositions.find(
                (p) => this.normalizeChartSymbol(p.symbol) === base &&
                    this.isUsEquityPosition(p),
            );
            if (matchPos) return true;
        }
        if (Array.isArray(this._portfolioOpenOrders)) {
            const matchOrd = this._portfolioOpenOrders.find(
                (o) => this.normalizeChartSymbol(o.symbol) === base && o.source === 'us_equity_resting',
            );
            if (matchOrd) return true;
        }
        return false;
    }

    setPortfolioAssetFilter(mode) {
        const next = mode === 'crypto' || mode === 'us_equity' ? mode : 'all';
        this._portfolioAssetFilter = next;
        document.querySelectorAll('#portfolio-asset-filter [data-portfolio-asset]').forEach((btn) => {
            const active = btn.dataset.portfolioAsset === next;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        });
        if (next === 'us_equity' && this.tokenizedStockModuleEnabled && !this.tradeSymbolCatalog?.equitiesLoaded) {
            void this.loadTradeSymbolCatalog(true);
        }
        this.renderTradeChartSymbolOptions({ force: true });
        void this.loadPositionsData();
        void this.loadOpenOrdersData();
    }

    openTradeSymbol(rawSym, { isEquity = false, filterAsset = null } = {}) {
        const base = this.normalizeChartSymbol(rawSym || 'BTC');
        if (isEquity && base) {
            if (!this.tradeSymbolCatalog.equitySet) this.tradeSymbolCatalog.equitySet = new Set();
            this.tradeSymbolCatalog.equitySet.add(base);
            if (!this.tradeSymbolCatalog.equities.includes(base)) {
                this.tradeSymbolCatalog.equities.push(base);
            }
            if (!this.tradeSymbolCatalog.equitiesLoaded) {
                void this.loadTradeSymbolCatalog(true);
            }
        }
        if (filterAsset) this.setPortfolioAssetFilter(filterAsset);
        if (window.QuantUI?.AppNav?.go) {
            window.QuantUI.AppNav.go({ tab: 'tab-portfolio', symbol: base });
        } else {
            document.querySelector('.main-tab-btn[data-tab="tab-portfolio"]')?.click();
        }
        setTimeout(() => {
            this.setTradeChartSymbolValue(base, { triggerChange: false });
            this.ensureTradeChartInitialized();
            void this.loadTradeChart();
            document.querySelector('.portfolio-trades-section')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        }, 120);
    }

    async loadTradeSymbolCatalog(force = false) {
        if (!this.isLoggedIn) return this.tradeSymbolCatalog;
        const needEquities = Boolean(this.tokenizedStockModuleEnabled) && !this.tradeSymbolCatalog.equitiesLoaded;
        if (this.tradeSymbolCatalog.loaded && !force && !needEquities) return this.tradeSymbolCatalog;
        try {
            if (force) this._requestCache?.delete?.('trade-symbol-filter');
            const [data, eqCatalog] = await Promise.all([
                this.fetchJsonOnce('trade-symbol-filter', '/api/scanner/symbol-filter', {
                    timeoutMs: 8000,
                    cacheMs: 30000,
                }),
                this.tokenizedStockModuleEnabled
                    ? fetch('/api/tokenized-stock-contracts/catalog', {
                        headers: this.getAuthHeaders ? this.getAuthHeaders() : {},
                    }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
                    : Promise.resolve(null),
            ]);
            const cfg = data?.config || {};
            const normList = (arr) => Array.from(new Set(
                (Array.isArray(arr) ? arr : [])
                    .map((s) => this.normalizeChartSymbol(s))
                    .filter((s) => /^[A-Z0-9]{2,16}$/.test(s)),
            ));
            this.tradeSymbolCatalog.mode = String(cfg.mode || 'whitelist');
            this.tradeSymbolCatalog.whitelist = normList(cfg.whitelist);
            this.tradeSymbolCatalog.blacklist = normList(cfg.blacklist);
            this.tradeSymbolCatalog.discovered = normList(cfg.discoveredSymbols);
            if (eqCatalog?.success && Array.isArray(eqCatalog.items)) {
                const eqBases = [];
                const eqSet = new Set();
                const eqPrices = {};
                const eqChanges = {};
                for (const item of eqCatalog.items) {
                    const b = this.normalizeChartSymbol(item.baseSymbol || item.symbol);
                    if (!b || eqSet.has(b)) continue;
                    eqSet.add(b);
                    eqBases.push(b);
                    if (Number.isFinite(Number(item.lastPrice)) && Number(item.lastPrice) > 0) eqPrices[b] = Number(item.lastPrice);
                    if (Number.isFinite(Number(item.changePercent24h))) eqChanges[b] = Number(item.changePercent24h);
                }
                this.tradeSymbolCatalog.equities = eqBases;
                this.tradeSymbolCatalog.equitySet = eqSet;
                this.tradeSymbolCatalog.equityPrices = eqPrices;
                this.tradeSymbolCatalog.equityChanges = eqChanges;
                this.tradeSymbolCatalog.equitiesLoaded = eqBases.length > 0;
            }
            this.tradeSymbolCatalog.loaded = true;
            this.renderTradeChartSymbolOptions({ force: true });
        } catch (err) {
            console.warn('Load trade symbol catalog failed', err);
            this.renderTradeChartSymbolOptions();
        }
        return this.tradeSymbolCatalog;
    }

    renderTradeChartSymbolOptions({ force = false } = {}) {
        const select = document.getElementById('trade-chart-symbol');
        if (!select) return;
        // 避免用户正展开原生下拉列表时重绘导致弹窗收起
        if (!force && document.activeElement === select) return;

        const t = (key) => (window.QuantI18n && typeof window.QuantI18n.t === 'function' ? window.QuantI18n.t(key) : key);
        const searchEl = document.getElementById('trade-chart-symbol-search');
        if (searchEl) searchEl.placeholder = t('搜索合约');
        const cat = this.tradeSymbolCatalog || {};
        const tracked = this._trackedTickerMeta || {};
        const query = String(cat.searchQuery || '').trim().toUpperCase();
        const currentSym = this.normalizeChartSymbol(this.tradeChart?.symbol || select.value || 'BTC');

        const posSet = new Set(
            (Array.isArray(this._portfolioPositions) ? this._portfolioPositions : [])
                .map((p) => this.normalizeChartSymbol(p.symbol))
                .filter(Boolean),
        );
        const orderSet = new Set(
            (Array.isArray(this._portfolioOpenOrders) ? this._portfolioOpenOrders : [])
                .map((o) => this.normalizeChartSymbol(o.symbol))
                .filter(Boolean),
        );
        const trackedRoles = tracked.roles || {};
        const fallbackWhitelist = (tracked.symbols || []).filter((s) => trackedRoles[s] === 'whitelist');
        const defaultMajorWhitelist = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'ZEC'];
        const whitelistArr = cat.whitelist?.length
            ? cat.whitelist
            : (fallbackWhitelist.length ? fallbackWhitelist : defaultMajorWhitelist);
        const whitelistSet = new Set(whitelistArr);
        const blacklistSet = new Set(cat.blacklist || []);

        const priorityList = [];
        const seen = new Set();
        const pushUnique = (target, raw) => {
            const sym = this.normalizeChartSymbol(raw);
            if (!sym || seen.has(sym)) return;
            seen.add(sym);
            target.push(sym);
        };

        // 1. 当前持仓 -> 2. 当前活动挂单 -> 3. 白名单（优先组）
        posSet.forEach((s) => pushUnique(priorityList, s));
        orderSet.forEach((s) => pushUnique(priorityList, s));
        whitelistArr.forEach((s) => {
            if (!blacklistSet.has(s)) pushUnique(priorityList, s);
        });
        if (!query && currentSym && !seen.has(currentSym)) {
            pushUnique(priorityList, currentSym);
        }

        // 4. 其他可交易合约（排除黑名单，按字母排序）
        const otherPool = [];
        const discoveredAll = [
            ...(Array.isArray(cat.discovered) ? cat.discovered : []),
            ...(Array.isArray(tracked.symbols) ? tracked.symbols : []),
        ];
        discoveredAll.forEach((raw) => {
            const sym = this.normalizeChartSymbol(raw);
            if (!sym || seen.has(sym) || blacklistSet.has(sym)) return;
            seen.add(sym);
            otherPool.push(sym);
        });
        otherPool.sort((a, b) => a.localeCompare(b));

        const matchesQuery = (sym) => {
            if (!query) return true;
            return sym.includes(query) || `${sym}USDT`.includes(query);
        };
        const filteredPriority = priorityList.filter(matchesQuery);
        const filteredOther = otherPool.filter(matchesQuery);
        const eqPool = Array.isArray(cat.equities)
            ? cat.equities.filter((s) => !seen.has(s) && matchesQuery(s))
            : [];

        let customCandidate = '';
        if (query) {
            const cleanQuery = this.normalizeChartSymbol(query);
            if (
                /^[A-Z0-9]{2,15}$/.test(cleanQuery) &&
                !filteredPriority.includes(cleanQuery) &&
                !filteredOther.includes(cleanQuery) &&
                !eqPool.includes(cleanQuery)
            ) {
                customCandidate = cleanQuery;
            }
        }

        const prices = { ...(tracked.prices || {}), ...(cat.equityPrices || {}) };
        const changes = { ...(tracked.changes24h || {}), ...(cat.equityChanges || {}) };
        const formatOptionLabel = (sym, isCustom = false) => {
            const tags = [];
            if (cat.equitySet?.has?.(sym)) tags.push(t('[美股]'));
            if (posSet.has(sym)) tags.push(t('[持]'));
            else if (orderSet.has(sym)) tags.push(t('[挂]'));
            const star = whitelistSet.has(sym) ? '★ ' : '';
            const pxNum = Number(prices[sym]);
            const pxText = Number.isFinite(pxNum) && pxNum > 0 ? ` $${this.formatChartPrice(pxNum)}` : '';
            const chgNum = changes[sym];
            const chgText = typeof chgNum === 'number' && Number.isFinite(chgNum)
                ? ` (${chgNum >= 0 ? '+' : ''}${chgNum.toFixed(2)}%)`
                : '';
            const customSuffix = isCustom ? ` (${t('自定义搜索')})` : '';
            const prefix = tags.length ? `${tags.join('')} ` : '';
            return `${star}${prefix}${sym}${pxText}${chgText}${customSuffix}`;
        };

        const activeVal = (filteredPriority.includes(currentSym) || filteredOther.includes(currentSym) || eqPool.includes(currentSym))
            ? currentSym
            : (filteredPriority[0] || eqPool[0] || filteredOther[0] || customCandidate || currentSym || 'BTC');

        const optHtml = (sym, isCustom = false) =>
            `<option value="${this.escapeHtml(sym)}"${sym === activeVal ? ' selected' : ''}>${this.escapeHtml(formatOptionLabel(sym, isCustom))}</option>`;

        const groups = [];
        const preferEquityFirst = this._portfolioAssetFilter === 'us_equity';
        const eqGroupHtml = eqPool.length
            ? `<optgroup label="${this.escapeHtml(t('美股永续 (Binance TradFi)'))}">${eqPool.map((s) => optHtml(s)).join('')}</optgroup>`
            : '';
        if (preferEquityFirst && eqGroupHtml) groups.push(eqGroupHtml);
        if (filteredPriority.length) {
            groups.push(`<optgroup label="${this.escapeHtml(t('★ 白名单与当前持仓'))}">${filteredPriority.map((s) => optHtml(s)).join('')}</optgroup>`);
        }
        if (!preferEquityFirst && eqGroupHtml) groups.push(eqGroupHtml);
        if (filteredOther.length) {
            groups.push(`<optgroup label="${this.escapeHtml(t('其他可交易合约'))}">${filteredOther.map((s) => optHtml(s)).join('')}</optgroup>`);
        }
        if (customCandidate) {
            groups.push(`<optgroup label="${this.escapeHtml(t('直接查看合约'))}">${optHtml(customCandidate, true)}</optgroup>`);
        }
        if (!groups.length) {
            groups.push(optHtml(currentSym || 'BTC'));
        }

        const html = groups.join('');
        const signature = `${activeVal}|${html}`;
        if (!force && cat.lastSignature === signature && select.value === activeVal) return;
        cat.lastSignature = signature;
        select.innerHTML = html;
        select.value = activeVal;
    }

    setTradeChartSymbolValue(rawSym, { triggerChange = false, clearSearch = true } = {}) {
        const sym = this.normalizeChartSymbol(rawSym || 'BTC');
        const select = document.getElementById('trade-chart-symbol');
        if (clearSearch && this.tradeSymbolCatalog) {
            this.tradeSymbolCatalog.searchQuery = '';
            const searchEl = document.getElementById('trade-chart-symbol-search');
            if (searchEl) searchEl.value = '';
        }
        if (!select) return sym;
        const prevTarget = this.tradeChart.symbol;
        this.tradeChart.symbol = sym;
        this.renderTradeChartSymbolOptions({ force: true });
        if (!Array.from(select.options).some((o) => o.value === sym)) {
            const opt = document.createElement('option');
            opt.value = sym;
            opt.textContent = sym;
            select.appendChild(opt);
        }
        select.value = sym;
        if (!triggerChange) this.tradeChart.symbol = prevTarget || sym;
        if (triggerChange) {
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return sym;
    }

    async loadTradeChart() {
        if (!this.tradeChartContainer) return;
        if (!this.tradeSymbolCatalog?.loaded || (this.tokenizedStockModuleEnabled && !this.tradeSymbolCatalog?.equitiesLoaded)) void this.loadTradeSymbolCatalog();
        const symbolInput = document.getElementById('trade-chart-symbol');
        const timeframeInput = document.getElementById('trade-chart-timeframe');
        const request = this._chartRequest = (this._chartRequest || 0) + 1;
        this._tradeChartDefaultResolved = true;
        const previousSymbol = this.normalizeChartSymbol(this.tradeChart.symbol || 'BTC');
        const previousTimeframe = this.tradeChart.timeframe || '15m';
        const symbol = this.normalizeChartSymbol(symbolInput?.value || this.tradeChart.symbol || 'BTC');
        const timeframe = timeframeInput?.value || this.tradeChart.timeframe || '15m';
        const chartContextChanged = (this._renderedChartSymbol ?? previousSymbol) !== symbol ||
            (this._renderedChartTimeframe ?? previousTimeframe) !== timeframe;
        this.tradeChart.symbol = symbol;
        this.tradeChart.timeframe = timeframe;
        this.setTradeChartSymbolValue(symbol, { clearSearch: false });
        this._tradeChartKit?.setChartMeta?.({ symbol, timeframe });

        this.stopChartFeed();
        this.tradeChart.loading = true;
        this.hideTradeTooltip();
        const loadingMetaWrap = document.getElementById('trade-chart-meta')?.closest?.('.trade-tools-status');
        if (loadingMetaWrap) loadingMetaWrap.hidden = false;
        this.setTxt('trade-chart-meta', `${symbol} ${timeframe} 加载中`);
        this.toggleTradeChartEmpty(true, '加载K线中...');
        const isEqSymbol = this.isUsEquityTradeSymbol(symbol);
        const eqStrip = document.getElementById('portfolio-equity-strip');
        if (eqStrip) {
            eqStrip.hidden = true;
            if (!isEqSymbol) eqStrip.innerHTML = '';
        }
        try {
            if (isEqSymbol) {
                const eqPair = `${symbol}USDT`;
                const authHeaders = this.getAuthHeaders ? this.getAuthHeaders() : {};
                const [kRes, obRes] = await Promise.all([
                    fetch(`/api/tokenized-stock-contracts/candles?symbol=${encodeURIComponent(eqPair)}&interval=${encodeURIComponent(timeframe)}&limit=240`, { headers: authHeaders }),
                    fetch(`/api/tokenized-stock-contracts/orderbook?symbol=${encodeURIComponent(eqPair)}&limit=10`, { headers: authHeaders }).catch(() => null),
                ]);
                const kData = await kRes.json();
                const obData = obRes ? await obRes.json().catch(() => null) : null;
                if (request !== this._chartRequest) return;
                if (!kRes.ok || !Array.isArray(kData.candles)) throw new Error('美股行情响应无效');
                const normCandles = kData.candles
                    .map((c) => {
                        const rawT = Number(c.t ?? c.time ?? c.timestamp ?? 0);
                        const sec = rawT > 1e12 ? Math.floor(rawT / 1000) : Math.floor(rawT);
                        return {
                            time: sec,
                            open: Number(c.o ?? c.open),
                            high: Number(c.h ?? c.high),
                            low: Number(c.l ?? c.low),
                            close: Number(c.c ?? c.close),
                            volume: Number(c.v ?? c.volume ?? 0),
                        };
                    })
                    .filter((c) => Number.isFinite(c.time) && c.time > 0 && Number.isFinite(c.close))
                    .sort((a, b) => a.time - b.time);
                this._previousChartMode = null;
                this._chartInterrupted = false;
                this._renderedChartSymbol = symbol;
                this._renderedChartTimeframe = timeframe;
                this.tradeChart.candles = normCandles;
                this.tradeChart.trades = [];
                this.tradeChart.loading = false;
                if (eqStrip && obData?.success) {
                    const obSum = obData.summary || {};
                    const rawSpread = obSum.spreadBps ?? obData.spreadBps;
                    const rawDepth = obSum.depthUsdt ?? ((Number.isFinite(Number(obSum.bidDepthUsdt)) && Number.isFinite(Number(obSum.askDepthUsdt)))
                        ? Number(obSum.bidDepthUsdt) + Number(obSum.askDepthUsdt)
                        : obData.depthUsdt);
                    const spread = rawSpread != null && Number.isFinite(Number(rawSpread)) ? `${Number(rawSpread).toFixed(1)} bps` : '--';
                    const idxPx = obData.indexPrice != null && Number.isFinite(Number(obData.indexPrice)) ? `$${this.formatChartPrice(Number(obData.indexPrice))}` : '--';
                    const dev = obData.indexDeviationBps != null && Number.isFinite(Number(obData.indexDeviationBps)) ? `${Number(obData.indexDeviationBps).toFixed(1)} bps` : '--';
                    const depth = rawDepth != null && Number.isFinite(Number(rawDepth)) && Number(rawDepth) > 0 ? `$${Math.round(Number(rawDepth)).toLocaleString()}` : '--';
                    const fr = obData.fundingRate != null && Number.isFinite(Number(obData.fundingRate)) ? `${(Number(obData.fundingRate) * 100).toFixed(4)}%` : '--';
                    const tFn = (k) => (window.QuantI18n?.t ? window.QuantI18n.t(k) : k);
                    eqStrip.innerHTML = `<span class="position-profile-mini equity">${this.escapeHtml(tFn('美股永续'))}</span>
                        <span>${this.escapeHtml(tFn('指数价'))} <strong translate="no">${this.escapeHtml(idxPx)}</strong></span>
                        <span>${this.escapeHtml(tFn('标指偏离'))} <strong translate="no">${this.escapeHtml(dev)}</strong></span>
                        <span>${this.escapeHtml(tFn('买卖价差'))} <strong translate="no">${this.escapeHtml(spread)}</strong></span>
                        <span>${this.escapeHtml(tFn('盘口深度'))} <strong translate="no">${this.escapeHtml(depth)}</strong></span>
                        <span>${this.escapeHtml(tFn('资金费率'))} <strong translate="no">${this.escapeHtml(fr)}</strong></span>`;
                    eqStrip.hidden = false;
                }
                const lastClose = normCandles.length ? normCandles[normCandles.length - 1].close : (obData?.lastPrice || obData?.markPrice || 0);
                if (lastClose > 0) {
                    if (this.tradeSymbolCatalog?.equityPrices && typeof this.tradeSymbolCatalog.equityPrices === 'object') {
                        this.tradeSymbolCatalog.equityPrices[symbol] = lastClose;
                    }
                    window.ManualOpenDrawer?.syncLivePrice?.();
                }
                this.updateChartPosition();
                this.updateCandleReadout();
                this.toggleTradeChartEmpty(normCandles.length === 0, normCandles.length ? '' : '暂无K线数据');
                this.renderTradeChart({ resetPriceScale: chartContextChanged });
                this.setTxt('trade-chart-live-status', window.QuantI18n?.t ? window.QuantI18n.t('美股快照') : '美股快照');
                return;
            }
            const [candleRes, tradeRes] = await Promise.all([
                fetch(`/api/market/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=500`),
                fetch(`/api/trades?page=1&pageSize=300&symbol=${encodeURIComponent(symbol)}`)
            ]);
            const candleData = await candleRes.json();
            const tradeData = await tradeRes.json();
            if (request !== this._chartRequest) return;
            if (candleRes.ok === false || tradeRes.ok === false || !Array.isArray(candleData.candles) || !Array.isArray(tradeData.trades)) throw new Error('行情响应无效');
            this._previousChartMode = null;
            this._chartInterrupted = false;
            this._renderedChartSymbol = symbol;
            this._renderedChartTimeframe = timeframe;
            this.tradeChart.candles = candleData.candles;
            this.tradeChart.trades = tradeData.trades || [];
            this.tradeChart.loading = false;
            if (chartContextChanged && !this.hasActiveTradeInLoadedChart()) {
                this.tradeChart.activeTradeId = null;
                this.clearTradeRowHighlight();
            }
            this.updateChartPosition();
            this.updateCandleReadout();
            this.toggleTradeChartEmpty(this.tradeChart.candles.length === 0, this.tradeChart.candles.length ? '' : '暂无K线数据');
            if (this.tradeChart.activeTradeId) this.highlightTradeRow(this.tradeChart.activeTradeId);
            this.renderTradeChart({ resetPriceScale: chartContextChanged });
            this.syncChartFeed();
        } catch (e) {
            if (request !== this._chartRequest) return;
            console.error('Trade chart error', e);
            this.tradeChart.loading = false;
            this.tradeChart.candles = [];
            this.tradeChart.trades = [];
            this._renderedChartSymbol = null;
            this.updateChartPosition();
            this.toggleTradeChartEmpty(true, 'K线加载失败');
            const errMetaWrap = document.getElementById('trade-chart-meta')?.closest?.('.trade-tools-status');
            if (errMetaWrap) errMetaWrap.hidden = false;
            this.setTxt('trade-chart-meta', `${symbol} ${timeframe} · 加载失败`);
            this.renderTradeChart({ resetPriceScale: chartContextChanged });
        }
    }

    stopChartFeed() {
        if (this._chartFeed) this._chartInterrupted = true;
        this._chartFeed?.close();
        this._chartFeed = null;
        this._chartRepair?.abort();
        this._chartRepair = null;
        clearTimeout(this._chartHeartbeat);
        this.setTxt('trade-chart-live-status', '');
    }

    syncChartFeed() {
        if (!this.isLoggedIn || document.visibilityState === 'hidden' || !this.isActiveTab('tab-portfolio')) {
            this.stopChartFeed();
            return;
        }
        if (this._chartFeed || this.tradeChart.loading || !this._renderedChartSymbol || !window.EventSource) return;
        const query = new URLSearchParams({symbol:this.tradeChart.symbol, timeframe:this.tradeChart.timeframe});
        const feed = this._chartFeed = new EventSource('/api/market/candles/live?' + query);
        this._nextChartRepair = 0;
        let connecting = true;
        const delayed = () => {
            connecting = false;
            if (feed === this._chartFeed) this.setTxt('trade-chart-live-status', '延迟');
        };
        this.setTxt('trade-chart-live-status', '连接中');
        this._chartHeartbeat = setTimeout(delayed, 12000);
        feed.onerror = () => { if (feed === this._chartFeed) this._chartInterrupted = true; delayed(); };
        feed.onmessage = event => {
            if (feed !== this._chartFeed) return;
            const frame = JSON.parse(event.data);
            // The server sends empty delayed heartbeats while awaiting its first market update.
            if (connecting && frame.mode === 'delayed' && !frame.bars.length) return;
            connecting = false;
            clearTimeout(this._chartHeartbeat);
            this._chartHeartbeat = setTimeout(delayed, 12000);
            this.setTxt('trade-chart-live-status', frame.mode === 'live' ? '' : frame.mode === 'snapshot' ? '快照' : '延迟');
            if (frame.mode !== 'live' && this._previousChartMode === 'live') this._chartInterrupted = true;
            this._previousChartMode = frame.mode;
            if (frame.bars.length && this._chartInterrupted) {
                this._chartInterrupted = false;
                this.repairChartHistory(feed,query);
            }
            let updated = false;
            for (const bar of frame.bars) {
                const candles = this.tradeChart.candles;
                const last = candles.at(-1);
                if (last && bar.time < last.time) continue;
                if (!last || bar.time - last.time > this.getChartTimeframeSeconds()) {
                    this.setTxt('trade-chart-live-status', '补齐中');
                    this.repairChartHistory(feed, query);
                    break;
                }
                if (bar.time === last.time) candles[candles.length - 1] = bar;
                else candles.push(bar);
                this.tradeCandleSeries.update(bar);
                this.tradeVolumeSeries.update(this.chartVolumeBar(bar));
                if (this._indicatorLines?.length) {
                    const point = this.chartIndicatorValues(candles, candles.length - 1);
                    if (point) this._indicatorLines.forEach((line, i) => line.update({time:bar.time, value:point[i]}));
                }
                updated = true;
                if (candles.length >= 1000) {
                    candles.splice(0, candles.length - 500);
                    this.renderTradeChart();
                }
            }
            if (updated) {
                if (!document.getElementById('trade-chart-meta')?.classList.contains('candle-detail')) this.updateCandleReadout();
                this._tradeChartKit?.setCandles(this.tradeChart.candles);
                this._tradeExtremaOverlay?.setCandles(this.tradeChart.candles);
                requestAnimationFrame(() => { if (feed === this._chartFeed) this.positionTradeMarkers(); });
            }
        };
    }

    async repairChartHistory(feed, query) {
        if (this._chartRepair || Date.now() < this._nextChartRepair) return;
        this._nextChartRepair = Date.now() + 15000;
        const controller = this._chartRepair = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12000);
        try {
            const response = await fetch('/api/market/candles?' + query + '&limit=500', {signal:controller.signal});
            if (!response.ok) return;
            const {candles} = await response.json();
            if (feed !== this._chartFeed || !candles?.length) return;
            // Keep newer live bars while repairing missing or provisional closed bars.
            const latest = candles.at(-1).time;
            const tail = this.tradeChart.candles.filter(bar => bar.time >= latest);
            if (tail.length && tail[0].time - latest > this.getChartTimeframeSeconds()) return;
            this.tradeChart.candles = tail[0]?.time === latest ? candles.slice(0,-1).concat(tail) : candles.concat(tail);
            this.toggleTradeChartEmpty(false);
            this.renderTradeChart();
        } catch {
            if (feed === this._chartFeed) this.setTxt('trade-chart-live-status','延迟');
        } finally {
            clearTimeout(timeout);
            if (controller === this._chartRepair) this._chartRepair = null;
        }
    }

    selectChartIndicator(nextMode) {
        if (!this.tradeChartInstance) return;
        for (const line of this._indicatorLines || []) this.tradeChartInstance.removeSeries(line);
        const mode = nextMode !== undefined
            ? String(nextMode || '')
            : String(document.getElementById('trade-chart-indicator')?.value || this.tradeChart?.indicator || '');
        if (this.tradeChart) this.tradeChart.indicator = mode;
        const colors = mode === 'ma' ? ['#f2c864'] : mode === 'boll' ? ['#f2c864','#83b9ed','#83b9ed'] : [];
        this._indicatorLines = colors.map(color => this.tradeChartInstance.addLineSeries({
            color, lineWidth:1, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false,
            priceFormat:{type:'custom', minMove:0.0000000001, formatter:price => this.formatChartPrice(price)}
        }));
        this.rebuildChartIndicator(this.tradeChart.candles);
    }

    chartIndicatorValues(candles, end) {
        if (end < 19) return null;
        let mean = 0, squaredDeviations = 0;
        for (let i = end - 19; i <= end; i++) {
            const close = Number(candles[i].close);
            const delta = close - mean;
            mean += delta / (i - end + 20);
            if (this._indicatorLines.length === 3) squaredDeviations += delta * (close - mean);
        }
        if (this._indicatorLines.length === 1) return [mean];
        const spread = 2 * Math.sqrt(Math.max(0, squaredDeviations / 20));
        return [mean, mean + spread, mean - spread];
    }

    rebuildChartIndicator(candles) {
        if (!this._indicatorLines?.length) return;
        const data = this._indicatorLines.map(() => []);
        for (let i = 19; i < candles.length; i++) {
            this.chartIndicatorValues(candles, i).forEach((value, j) => data[j].push({time:candles[i].time, value}));
        }
        this._indicatorLines.forEach((line, i) => line.setData(data[i]));
    }

    chartVolumeBar(candle) {
        return {time:Number(candle.time), value:Number(candle.volume) || 0,
            color:Number(candle.close) >= Number(candle.open) ? 'rgba(14, 203, 129, 0.28)' : 'rgba(246, 70, 93, 0.28)'};
    }

    renderTradeChart(options = {}) {
        if (!this.tradeChartInstance || !this.tradeCandleSeries || !this.tradeChartContainer) return;
        const resetPriceScale = options.resetPriceScale === true;
        const width = this.tradeChartContainer.clientWidth;
        const height = this.tradeChartContainer.clientHeight;
        if (width <= 0 || height <= 0) {
            this._chartRenderPending = options;
            return;
        }
        this._chartRenderPending = null;
        const range = !resetPriceScale && this.tradeChartInstance.timeScale().getVisibleRange();
        this.tradeChartInstance.applyOptions({
            width,
            height
        });
        const candles = this.tradeChart.candles || [];
        this.rebuildChartIndicator(candles);
        if (!candles.length) {
            this.tradeCandleSeries.setData([]);
            this.tradeVolumeSeries?.setData([]);
            this._tradeChartKit?.setCandles([]);
            this._tradeExtremaOverlay?.setCandles([]);
            if (resetPriceScale) this.resetTradeChartPriceScale();
            this.renderTradeOverlay();
            return;
        }
        const candleData = candles.map((candle) => ({
            time: Number(candle.time),
            open: Number(candle.open),
            high: Number(candle.high),
            low: Number(candle.low),
            close: Number(candle.close)
        }));
        const volumeData = candles.map(candle => this.chartVolumeBar(candle));
        this.applyTradeChartPriceFormat(candles);
        this.tradeCandleSeries.setData(candleData);
        this.tradeVolumeSeries?.setData(volumeData);
        this.tradeCandleSeries.setMarkers([]);
        if (resetPriceScale) this.resetTradeChartPriceScale();
        if (range) this.tradeChartInstance.timeScale().setVisibleRange(range);
        else if (this.tradeChart.activeTradeId) this.focusTradeOnChart(this.tradeChart.activeTradeId);
        else this.showLatestCandles();
        this._tradeChartKit?.setCandles(candles);
        this._tradeExtremaOverlay?.setCandles(candleData);
        this.updateTradeVolumeProfileOverlay(candles);
        this.renderTradeOverlay();
    }

    computeChartVolumeProfile(candles) {
        if (!Array.isArray(candles) || candles.length < 10) return null;
        const bars = [];
        for (const row of candles.slice(-300)) {
            const h = Number(row.high);
            const l = Number(row.low);
            const v = Number(row.volume);
            if (Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(v) && l > 0 && h >= l && v > 0) {
                bars.push({ h, l, v });
            }
        }
        if (bars.length < 10) return null;
        let lo = Number.POSITIVE_INFINITY;
        let hi = Number.NEGATIVE_INFINITY;
        for (const b of bars) {
            if (b.l < lo) lo = b.l;
            if (b.h > hi) hi = b.h;
        }
        const refPrice = Number(candles[candles.length - 1]?.close) || ((hi + lo) / 2);
        const target = Math.max(refPrice * 0.00025, 1e-9);
        const exp = Math.floor(Math.log10(target));
        const mant = target / (10 ** exp);
        const step = mant < 1.5 ? 1 : mant < 3.5 ? 2 : mant < 7.5 ? 5 : 10;
        const baseBin = step * (10 ** exp);
        const rawBins = Math.max(1, Math.ceil((hi - lo) / baseBin));
        const binSize = baseBin * Math.max(1, Math.ceil(rawBins / 120));
        const binOf = (p) => Math.floor(p / binSize + 1e-9);
        const startIdx = binOf(lo);
        const endIdx = binOf(hi);
        const count = endIdx - startIdx + 1;
        if (count <= 0 || count > 2000) return null;
        const vols = new Array(count).fill(0);
        for (const b of bars) {
            const a = binOf(b.l);
            const c = binOf(b.h);
            const span = b.h - b.l;
            if (a === c || span <= 1e-12) {
                vols[a - startIdx] += b.v;
            } else {
                for (let i = a; i <= c; i++) {
                    const segLo = Math.max(b.l, i * binSize);
                    const segHi = Math.min(b.h, (i + 1) * binSize);
                    if (segHi > segLo) vols[i - startIdx] += b.v * ((segHi - segLo) / span);
                }
            }
        }
        const total = vols.reduce((acc, x) => acc + x, 0);
        if (!(total > 0)) return null;
        let pocIdx = 0;
        for (let i = 1; i < count; i++) if (vols[i] > vols[pocIdx]) pocIdx = i;
        let loIdx = pocIdx;
        let hiIdx = pocIdx;
        let acc = vols[pocIdx];
        while (acc < total * 0.7) {
            const up = hiIdx + 1 < count ? vols[hiIdx + 1] : -1;
            const dn = loIdx - 1 >= 0 ? vols[loIdx - 1] : -1;
            if (up < 0 && dn < 0) break;
            if (up >= dn) { hiIdx++; acc += up; } else { loIdx--; acc += dn; }
        }
        return {
            poc: (startIdx + pocIdx + 0.5) * binSize,
            val: (startIdx + loIdx) * binSize,
            vah: (startIdx + hiIdx + 1) * binSize,
        };
    }

    updateTradeVolumeProfileOverlay(candles) {
        if (!this.tradeCandleSeries) return;
        const lines = this._vpPriceLines ??= new Map();
        const clearAll = () => {
            for (const item of lines.values()) {
                try { this.tradeCandleSeries.removePriceLine(item.line); } catch {}
            }
            lines.clear();
        };
        if (!this._vpOverlayEnabled) {
            clearAll();
            return;
        }
        const vp = this.computeChartVolumeProfile(candles);
        if (!vp) {
            clearAll();
            return;
        }
        const specs = [
            ['poc', 'VP POC', vp.poc, '#f5c542', 2, 0],
            ['vah', 'VP VAH', vp.vah, 'rgba(99, 217, 156, 0.75)', 1, 2],
            ['val', 'VP VAL', vp.val, 'rgba(136, 186, 200, 0.75)', 1, 2],
        ];
        for (const [key, title, price, color, lineWidth, lineStyle] of specs) {
            const prev = lines.get(key);
            if (!Number.isFinite(price) || price <= 0) {
                if (prev) { try { this.tradeCandleSeries.removePriceLine(prev.line); } catch {} lines.delete(key); }
                continue;
            }
            if (!prev) {
                const line = this.tradeCandleSeries.createPriceLine({ price, title, color, lineWidth, lineStyle });
                lines.set(key, { line, price });
            } else if (prev.price !== price) {
                prev.line.applyOptions({ price, title, color, lineWidth, lineStyle });
                prev.price = price;
            }
        }
    }

    showLatestCandles() {
        const candles = this.tradeChart.candles;
        if (!candles.length) return;
        const count = Math.max(30, Math.min(120, Math.floor(this.tradeChartContainer.clientWidth / 8)));
        const scale = this.tradeChartInstance.timeScale();
        if (candles.length <= count) scale.fitContent();
        else scale.setVisibleRange({ from: Number(candles[candles.length - count].time), to: Number(candles.at(-1).time) });
    }

    updateChartPosition() {
        const panel = document.getElementById('position-list');
        if (!panel) return;
        const positions = this._portfolioPositions;
        panel.closest('section').classList.toggle('no-positions', positions?.length === 0);
        const matches = positions?.filter(pos => this.normalizeChartSymbol(pos.symbol) === this.tradeChart.symbol) || [];
        const position = matches.find(pos => this.posKey(pos.symbol, pos.side, pos.positionUid || pos.position_uid) === this._selectedPositionKey) || matches[0];
        this._selectedPositionKey = position ? this.posKey(position.symbol, position.side, position.positionUid || position.position_uid) : '';
        const assetFilter = this._portfolioAssetFilter || 'all';
        const filteredList = assetFilter === 'all'
            ? (positions || [])
            : (positions || []).filter((pos) => {
                const isEq = this.isUsEquityPosition(pos);
                return assetFilter === 'us_equity' ? isEq : !isEq;
            });
        const selection = t => position ? [
            position.symbol, t(String(position.side).toLowerCase() === 'long' ? '多' : '空'),
            Number(position.unrealizedPnl || 0).toFixed(2)
        ].filter(Boolean).join(' · ') : assetFilter !== 'all' ? t('{asset} {shown} / 总 {total}', {
            asset: t(assetFilter === 'us_equity' ? '美股' : '加密'),
            shown: filteredList.length,
            total: positions?.length || 0,
        }) : positions?.length === 0 ? t('暂无活动持仓') :
            positions?.length ? t('持仓数 {count}', {count:positions.length}) : '';
        QuantI18n.bind(document.getElementById('position-selection'), selection);
        for (const row of panel.querySelectorAll('[data-pos-key]')) row.classList.toggle('is-selected', row.dataset.posKey === this._selectedPositionKey);
        if (!this.tradeCandleSeries) return;
        const active = this._renderedChartSymbol === this.tradeChart.symbol ? position : null;
        if (this._tradeChartKit) {
            if (this._positionLines?.size) {
                for (const prev of this._positionLines.values()) {
                    try { this.tradeCandleSeries.removePriceLine(prev.line); } catch {}
                }
                this._positionLines.clear();
            }
            this._tradeChartKit.setPosition(active || null);
            this.updateChartOpenOrders();
            return;
        }
        const lines = this._positionLines ??= new Map();
        const pnl = active?.unrealizedPnl;
        const { t } = QuantI18n;
        const side = t(String(active?.side).toLowerCase() === 'long' ? '多' : '空');
        const entry = pnl != null && Number.isFinite(Number(pnl))
            ? side + ' · ' + (Number(pnl) >= 0 ? '+' : '') + Number(pnl).toFixed(2) + ' USDT' : t('入场');
        for (const [key, title, rawPrice, color] of [
            ['entry', entry, active?.entryPrice, '#88bac8'],
            ['stop', t('止损'), active?.stopLoss, '#ff7373'],
            ['target', t('止盈'), active?.profitTarget, '#63d99c']
        ]) {
            const previous = lines.get(key);
            const price = Number(rawPrice);
            if (!Number.isFinite(price) || price <= 0) {
                if (previous) this.tradeCandleSeries.removePriceLine(previous.line);
                lines.delete(key);
            } else if (!previous) {
                const line = this.tradeCandleSeries.createPriceLine({price,title,color,lineWidth:1,lineStyle:2});
                lines.set(key,{line,price,title});
            } else if (previous.price !== price || previous.title !== title) {
                previous.line.applyOptions({price,title});
                Object.assign(previous,{price,title});
            }
        }
        this.updateChartOpenOrders();
    }

    formatOpenOrderActionLabel(order) {
        const side = String(order?.side || '').toLowerCase();
        const orderSide = String(order?.orderSide || '').toLowerCase();
        if (order?.reduceOnly) return side === 'short' ? '平空' : '平多';
        if (orderSide === 'sell' || side === 'short') return '卖出开空';
        return '买入开多';
    }

    formatOpenOrderChartTitle(order) {
        const prefix = order?.reduceOnly
            ? (String(order?.side || '').toLowerCase() === 'short' ? '平空挂单' : '平多挂单')
            : (String(order?.orderSide || '').toLowerCase() === 'sell' ? '卖单' : '买单');
        const tag = order?.tif ? String(order.tif).toUpperCase() : (order?.orderType ? String(order.orderType).toUpperCase() : '限价');
        const qty = this.formatPositionQuantity(order?.quantity);
        const filled = Number(order?.filledQuantity || 0);
        const qtyPart = filled > 1e-10 ? `${this.formatPositionQuantity(filled)}/${qty}` : qty;
        return `${QuantI18n.t(prefix)} ${QuantI18n.t(tag)} · ${qtyPart}`;
    }

    updateChartOpenOrders() {
        const listEl = document.getElementById('open-orders-list');
        if (listEl) {
            for (const row of listEl.querySelectorAll('[data-open-order-symbol]')) {
                row.classList.toggle('is-selected', this.normalizeChartSymbol(row.dataset.openOrderSymbol) === this.tradeChart.symbol);
            }
        }
        if (!this.tradeCandleSeries) return;
        const orders = this._renderedChartSymbol === this.tradeChart.symbol && Array.isArray(this._portfolioOpenOrders)
            ? this._portfolioOpenOrders.filter(o => this.normalizeChartSymbol(o.symbol) === this.tradeChart.symbol)
            : [];
        if (this._tradeChartKit) {
            if (this._openOrderLines?.size) {
                for (const item of this._openOrderLines.values()) {
                    try { this.tradeCandleSeries.removePriceLine(item.line); } catch {}
                }
                this._openOrderLines.clear();
            }
            this._tradeChartKit.setOrders(orders);
            return;
        }
        const lines = this._openOrderLines ??= new Map();
        const activeIds = new Set();
        for (const order of orders) {
            const rawPrice = Number(order.price) > 0 ? Number(order.price) : Number(order.stopPrice);
            if (!Number.isFinite(rawPrice) || rawPrice <= 0) continue;
            const key = String(order.id || `${order.symbol}:${order.orderSide}:${rawPrice}`);
            activeIds.add(key);
            const title = this.formatOpenOrderChartTitle(order);
            const color = order.reduceOnly ? '#63d99c' : (String(order.orderSide).toLowerCase() === 'sell' ? '#ffbe55' : '#00f3ff');
            const previous = lines.get(key);
            if (!previous) {
                const line = this.tradeCandleSeries.createPriceLine({
                    price: rawPrice,
                    title,
                    color,
                    lineWidth: 1,
                    lineStyle: 3,
                });
                lines.set(key, { line, price: rawPrice, title, color });
            } else if (previous.price !== rawPrice || previous.title !== title || previous.color !== color) {
                previous.line.applyOptions({ price: rawPrice, title, color });
                Object.assign(previous, { price: rawPrice, title, color });
            }
        }
        for (const [key, item] of [...lines.entries()]) {
            if (!activeIds.has(key)) {
                try { this.tradeCandleSeries.removePriceLine(item.line); } catch {}
                lines.delete(key);
            }
        }
    }

    updateCandleReadout(candle) {
        const meta = document.getElementById('trade-chart-meta');
        const statusWrap = meta?.closest?.('.trade-tools-status');
        // 已挂载统一 TradingChartKit（图内左上角自带实时 OHLCV HUD），避免画布外重复渲染 OHLCV 造成截断重叠
        if (this._tradeChartKit) {
            meta?.classList?.remove('candle-detail');
            if (this.tradeChart.loading) {
                if (statusWrap) statusWrap.hidden = false;
                return;
            }
            if (this.tradeChart.candles.length > 0) {
                this.setTxt('trade-chart-meta', '');
                if (statusWrap) statusWrap.hidden = true;
            } else if (statusWrap) {
                statusWrap.hidden = false;
            }
            return;
        }
        const latest = this.tradeChart.candles.at(-1);
        const value = candle
            ? [new Date(Number(candle.time) * 1000).toLocaleString(document.documentElement.lang, {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'}), ...['open','high','low','close'].map((key, i) => QuantI18n.t(['开','高','低','收'][i]) + ' ' + this.formatChartPrice(candle[key]))].join('  ')
            : latest ? this.formatChartPrice(latest.close) : '';
        meta?.classList?.toggle('candle-detail', Boolean(candle));
        this.setTxt('trade-chart-meta', value);
    }

    renderTradeOverlay() {
        if (!this.tradeChartInstance || !this.tradeCandleSeries) return;
        if (this._tradeChartKit) {
            if (this.tradeMarkerLayer) this.tradeMarkerLayer.innerHTML = '';
            this._chartMarkers = [];
            this.hideTradeTooltip();
            this._tradeChartKit.setActiveTradeId(this.tradeChart.activeTradeId);
            this._tradeChartKit.setTrades(this.getVisibleChartTrades());
            return;
        }
        if (!this.tradeMarkerLayer) return;
        this.tradeMarkerLayer.innerHTML = '';
        this._chartMarkers = [];
        const candles = this.tradeChart.candles || [];
        if (!candles.length) {
            this.hideTradeTooltip();
            return;
        }
        const markers = this.getVisibleChartTrades()
            .map((trade) => this.buildDomTradeMarker(trade, candles))
            .filter(Boolean)
            .sort((a, b) => a.time - b.time);
        const byTime = new Map();
        for (const item of markers) {
            if (!byTime.has(item.time)) byTime.set(item.time, []);
            byTime.get(item.time).push(item);
        }
        for (const group of byTime.values()) {
            const marker = group.find(item => item.active) || group[0];
            const x = this.tradeChartInstance.timeScale().timeToCoordinate(marker.time);
            if (x === null || x < 0 || x > this.tradeChartInstance.timeScale().width()) continue;
            const el = document.createElement('button');
            el.type = 'button';
            el.className = `trade-marker ${marker.className}${marker.active ? ' trade-active' : ''}`;
            this._chartMarkers.push({el,marker});
            el.dataset.tradeId = String(marker.trade.id);
            el.innerHTML = `
                <span class="trade-marker-line"></span>
                ${marker.position === 'right' ? '<span class="trade-marker-dot"></span>' : ''}
                <span class="trade-marker-label">${group.length > 1 ? group.length + ' 笔' : this.escapeHtml(marker.label)}</span>
                ${marker.position === 'left' ? '<span class="trade-marker-dot"></span>' : ''}
            `;
            el.addEventListener('click', () => {
                this.tradeChart.activeTradeId = marker.trade.id;
                this.highlightTradeRow(marker.trade.id);
                const x = el.offsetLeft, y = el.offsetTop;
                this.renderTradeOverlay();
                this.showTradeTooltip(group.map(item => item.trade), x, y);
            });
            this.tradeMarkerLayer.appendChild(el);
        }
        this.positionTradeMarkers();
    }

    positionTradeMarkers() {
        const plotted = [];
        for (const {el,marker} of this._chartMarkers || []) {
            const x = this.tradeChartInstance.timeScale().timeToCoordinate(marker.time);
            const y = this.tradeCandleSeries.priceToCoordinate(marker.price);
            el.hidden = x === null || y === null || y < 0 || y > this.tradeChartContainer.clientHeight;
            if (el.hidden) continue;
            const point = this.resolveTradeMarkerPosition(x,y,marker,plotted);
            plotted.push(point);
            el.style.left = point.x + 'px';
            el.style.top = point.y + 'px';
        }
    }

    renderTradeExtremaMarkers(candles, plotted) {
        const markers = this.buildTradeExtremaMarkers(candles);
        for (const marker of markers) {
            const x = this.tradeChartInstance.timeScale().timeToCoordinate(marker.time);
            const y = this.tradeCandleSeries.priceToCoordinate(marker.price);
            if (x === null || y === null || x < -40 || y < -40) continue;
            const adjusted = this.resolveExtremeMarkerPosition(x, y, marker, plotted);
            plotted.push(adjusted);
            const el = document.createElement('div');
            el.className = `trade-extreme-marker trade-extreme-${marker.kind}`;
            el.style.left = `${adjusted.x}px`;
            el.style.top = `${adjusted.y}px`;
            el.innerHTML = `
                <span class="trade-extreme-line"></span>
                <span class="trade-extreme-dot"></span>
                <span class="trade-extreme-label">${this.escapeHtml(marker.label)} ${this.formatChartPrice(marker.price)}</span>
            `;
            this.tradeMarkerLayer.appendChild(el);
        }
    }

    buildTradeExtremaMarkers(candles) {
        const visibleCandles = this.getVisibleTradeChartCandles(candles);
        if (!visibleCandles.length) return [];
        let highCandle = null;
        let lowCandle = null;
        for (const candle of visibleCandles) {
            const high = Number(candle.high);
            const low = Number(candle.low);
            if (Number.isFinite(high) && (!highCandle || high > Number(highCandle.high))) highCandle = candle;
            if (Number.isFinite(low) && (!lowCandle || low < Number(lowCandle.low))) lowCandle = candle;
        }
        const out = [];
        if (highCandle) {
            out.push({
                kind: 'high',
                time: Number(highCandle.time),
                price: Number(highCandle.high),
                label: '最高价',
                sideBias: 1,
                verticalBias: -1
            });
        }
        if (lowCandle) {
            out.push({
                kind: 'low',
                time: Number(lowCandle.time),
                price: Number(lowCandle.low),
                label: '最低价',
                sideBias: 1,
                verticalBias: 1
            });
        }
        return out;
    }

    getVisibleTradeChartCandles(candles) {
        const range = this.tradeChartInstance?.timeScale?.().getVisibleRange?.();
        if (!range?.from || !range?.to) return candles;
        const from = Number(range.from);
        const to = Number(range.to);
        if (!Number.isFinite(from) || !Number.isFinite(to)) return candles;
        const visible = candles.filter((candle) => {
            const time = Number(candle.time);
            return Number.isFinite(time) && time >= from && time <= to;
        });
        return visible.length ? visible : candles;
    }

    resolveExtremeMarkerPosition(x, y, marker, plotted) {
        let outX = x + marker.sideBias * 66;
        let outY = y + marker.verticalBias * 18;
        let round = 0;
        while (plotted.some((p) => Math.abs(p.x - outX) < 138 && Math.abs(p.y - outY) < 24) && round < 8) {
            outY = y + marker.verticalBias * (18 + (round + 1) * 22);
            round++;
        }
        const wrap = this.tradeMarkerLayer?.getBoundingClientRect();
        if (wrap) {
            outX = Math.max(86, Math.min(wrap.width - 86, outX));
            outY = Math.max(18, Math.min(wrap.height - 24, outY));
        }
        return { x: outX, y: outY };
    }

    buildDomTradeMarker(trade, candles) {
        const index = this.findNearestCandleIndex(candles, trade.timestamp);
        if (index < 0) return null;
        const price = Number(trade.price);
        if (!Number.isFinite(price) || price <= 0) return null;
        const isOpen = trade.type === 'open';
        const isLong = trade.side === 'long';
        const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
        const profit = Number.isFinite(pnl) && pnl >= 0;
        let className = 'trade-close-neutral';
        if (isOpen) className = isLong ? 'trade-open-long' : 'trade-open-short';
        else if (Number.isFinite(pnl)) className = profit ? 'trade-profit' : 'trade-loss';
        return {
            trade,
            index,
            time: Number(candles[index].time),
            price,
            label: this.getDomTradeMarkerLabel(trade),
            className,
            position: isOpen ? 'right' : 'left',
            active: String(trade.id) === String(this.tradeChart.activeTradeId),
            sideBias: isOpen ? 1 : -1
        };
    }

    getDomTradeMarkerLabel(trade) {
        const isOpen = trade.type === 'open';
        if (isOpen) return trade.side === 'long' ? '开多' : '开空';
        const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
        if (!Number.isFinite(pnl)) return '平仓';
        return `${pnl >= 0 ? '止盈/平' : '止损/平'} ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`;
    }

    resolveTradeMarkerPosition(x, y, marker, plotted) {
        let outX = x + marker.sideBias * 44;
        let outY = y;
        let round = 0;
        while (plotted.some((p) => Math.abs(p.x - outX) < 118 && Math.abs(p.y - outY) < 20) && round < 8) {
            const dir = round % 2 === 0 ? -1 : 1;
            outY = y + dir * Math.ceil((round + 1) / 2) * 24;
            round++;
        }
        const wrap = this.tradeMarkerLayer?.getBoundingClientRect();
        if (wrap) {
            outX = Math.max(72, Math.min(wrap.width - 72, outX));
            outY = Math.max(18, Math.min(wrap.height - 24, outY));
        }
        return { x: outX, y: outY };
    }

    handleTradeChartHover(param) {
        if (typeof this._posOpsPriceHover === 'function' && param?.point && this.tradeCandleSeries?.coordinateToPrice) {
            const p = this.tradeCandleSeries.coordinateToPrice(param.point.y);
            if (Number.isFinite(p) && p > 0) this._posOpsPriceHover(p);
        }
        if (this.tradeChart.loading || !this.tradeChart.candles.length) return;
        this.updateCandleReadout(param?.seriesData?.get(this.tradeCandleSeries));
    }

    findTradesNearPoint(pointX, pointY, time) {
        const candles = this.tradeChart.candles || [];
        if (!candles.length) return [];
        const out = [];
        for (const trade of this.getVisibleChartTrades()) {
            const marker = this.buildDomTradeMarker(trade, candles);
            if (!marker || Math.abs(marker.time - time) > this.getChartTimeframeSeconds() * 3) continue;
            const x = this.tradeChartInstance.timeScale().timeToCoordinate(marker.time);
            const y = this.tradeCandleSeries.priceToCoordinate(marker.price);
            if (x === null || y === null) continue;
            const distance = Math.hypot(pointX - x, pointY - y);
            if (distance <= 46) out.push({ trade, x, y, distance, time: marker.time });
        }
        return out
            .sort((a, b) => a.distance - b.distance)
            .slice(0, 8);
    }

    findTradesNearMarker(baseMarker) {
        const candles = this.tradeChart.candles || [];
        if (!candles.length) return [];
        return this.getVisibleChartTrades()
            .map((trade) => {
                const marker = this.buildDomTradeMarker(trade, candles);
                if (!marker) return null;
                const sameCandle = marker.time === baseMarker.time;
                const samePriceBand = Math.abs(marker.price - baseMarker.price) / Math.max(baseMarker.price, 1) < 0.003;
                if (!sameCandle && !samePriceBand) return null;
                return { trade, time: marker.time, price: marker.price };
            })
            .filter(Boolean)
            .sort((a, b) => new Date(a.trade.timestamp).getTime() - new Date(b.trade.timestamp).getTime())
            .slice(0, 12);
    }

    showTradeTooltip(trades, x, y) {
        if (!this.tradeMarkerTooltip || !this.tradeMarkerLayer) return;
        clearTimeout(this._tradeTooltipHideTimer);
        const list = Array.isArray(trades) ? trades : [trades];
        const title = list.length > 1 ? `同一位置 ${list.length} 笔交易` : `${this.escapeHtml(list[0]?.symbol || '')} · ${this.escapeHtml(String(list[0]?.type || '').toUpperCase())}`;
        this.tradeMarkerTooltip.innerHTML = `
            <div class="trade-marker-tooltip-title">${title}</div>
            ${list.map((trade) => this.renderTradeTooltipCard(trade)).join('')}
        `;
        const wrap = this.tradeMarkerLayer.getBoundingClientRect();
        this.tradeMarkerTooltip.style.display = 'block';
        const tooltipW = this.tradeMarkerTooltip.offsetWidth || 230;
        const tooltipH = this.tradeMarkerTooltip.offsetHeight || 160;
        const left = Math.max(8, Math.min(wrap.width - tooltipW - 8, x + 14));
        const top = Math.max(8, Math.min(wrap.height - tooltipH - 8, y - tooltipH - 12));
        this.tradeMarkerTooltip.style.left = `${left}px`;
        this.tradeMarkerTooltip.style.top = `${top}px`;
    }

    formatTradeSourceBadge(trade) {
        const rawCat = String(trade?.sourceCategory || 'unknown').trim().toLowerCase();
        const cat = ['manual', 'ai', 'quant', 'external', 'unknown'].includes(rawCat) ? rawCat : 'unknown';
        const rawLabel = String(trade?.sourceLabel || '未标记').trim() || '未标记';
        const rawDetail = String(trade?.sourceDetail || rawLabel).trim() || rawLabel;
        const t = window.QuantI18n?.t ? (s) => window.QuantI18n.t(s) : (s) => s;
        const label = t(rawLabel);
        const detail = t(rawDetail);
        return `<span class="trade-source-badge is-${cat}" title="${this.escapeHtml(detail)}">${this.escapeHtml(label)}</span>`;
    }

    renderTradeTooltipCard(trade) {
        const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
        const pnlText = Number.isFinite(pnl) ? `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}` : '-';
        const pnlColor = Number.isFinite(pnl) ? (pnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)') : 'var(--text-main)';
        const sourceRow = trade.sourceLabel
            ? `<div class="trade-marker-tooltip-row"><span>来源</span><strong>${this.formatTradeSourceBadge(trade)}</strong></div>`
            : '';
        return `
            <div class="trade-marker-tooltip-card">
                <div class="trade-marker-tooltip-card-title">
                    <span>${this.escapeHtml(trade.symbol)} · ${this.escapeHtml(String(trade.type || '').toUpperCase())}</span>
                    <span style="color:${pnlColor}">${pnlText}</span>
                </div>
                <div class="trade-marker-tooltip-row"><span>时间</span><strong>${new Date(trade.timestamp).toLocaleString(document.documentElement.lang)}</strong></div>
                ${sourceRow}
                <div class="trade-marker-tooltip-row"><span>方向</span><strong>${this.escapeHtml(String(trade.side || '').toUpperCase())}</strong></div>
                <div class="trade-marker-tooltip-row"><span>价格</span><strong>${this.formatChartPrice(trade.price)}</strong></div>
                <div class="trade-marker-tooltip-row"><span>数量</span><strong>${Number(trade.quantity || 0)}</strong></div>
                <div class="trade-marker-tooltip-row"><span>手续费</span><strong>${Number(trade.fee || 0).toFixed(4)}</strong></div>
            </div>
        `;
    }

    hideTradeTooltip() {
        if (this.tradeMarkerTooltip) this.tradeMarkerTooltip.style.display = 'none';
    }

    scheduleTradeTooltipHide() {
        clearTimeout(this._tradeTooltipHideTimer);
        this._tradeTooltipHideTimer = setTimeout(() => {
            if (!this._tradeTooltipHovering) this.hideTradeTooltip();
        }, 180);
    }

    getChartTimeframeSeconds() {
        const value = String(this.tradeChart.timeframe || '15m');
        const match = /^(\d+)([mhd])$/i.exec(value);
        if (!match) return 15 * 60;
        const amount = Number(match[1]);
        const unit = match[2].toLowerCase();
        if (unit === 'm') return amount * 60;
        if (unit === 'h') return amount * 60 * 60;
        return amount * 24 * 60 * 60;
    }

    buildTradeChartMarkers(candles) {
        return this.getVisibleChartTrades()
            .map((trade) => {
                const index = this.findNearestCandleIndex(candles, trade.timestamp);
                if (index < 0) return null;
                const isOpen = trade.type === 'open';
                const isLong = trade.side === 'long';
                const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
                const active = String(trade.id) === String(this.tradeChart.activeTradeId);
                return {
                    time: Number(candles[index].time),
                    position: isOpen
                        ? (isLong ? 'belowBar' : 'aboveBar')
                        : (pnl >= 0 ? 'aboveBar' : 'belowBar'),
                    color: active ? '#ffffff' : (isOpen ? (isLong ? '#ff4d4d' : '#0aff60') : (pnl >= 0 ? '#0aff60' : '#ffcc00')),
                    shape: isOpen
                        ? (isLong ? 'arrowUp' : 'arrowDown')
                        : 'circle',
                    text: this.getTradeMarkerText(trade, active)
                };
            })
            .filter(Boolean)
            .sort((a, b) => a.time - b.time);
    }

    getTradeMarkerText(trade, active = false) {
        const isOpen = trade.type === 'open';
        const { t } = QuantI18n;
        if (isOpen) return t(active ? (trade.side === 'long' ? '选中 开多' : '选中 开空') : (trade.side === 'long' ? '开多' : '开空'));
        const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
        if (!Number.isFinite(pnl)) return t(active ? '选中 平仓' : '平仓');
        const label = t(pnl >= 0 ? '止盈/平' : '止损/平');
        return `${active ? t('选中') + ' ' : ''}${label} ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`;
    }

    focusTradeOnChart(tradeId) {
        if (!this.tradeChartInstance || !this.tradeChart.candles.length) return;
        const trade = (this.tradeChart.trades || []).find((item) => String(item.id) === String(tradeId));
        const index = trade ? this.findNearestCandleIndex(this.tradeChart.candles, trade.timestamp) : -1;
        if (index < 0) {
            this.showToast('成交定位', '当前图表范围内无此成交', 'info');
            return;
        }
        const radius = Math.max(15, Math.min(60, Math.floor(this.tradeChartContainer.clientWidth / 16)));
        const from = Math.max(0, index - radius);
        const to = Math.min(this.tradeChart.candles.length - 1, index + radius);
        this.tradeChartInstance.timeScale().setVisibleRange({
            from: Number(this.tradeChart.candles[from].time),
            to: Number(this.tradeChart.candles[to].time)
        });
    }

    drawTradeChartBackground(ctx, width, height) {
        ctx.fillStyle = '#03070d';
        ctx.fillRect(0, 0, width, height);
        ctx.strokeStyle = 'rgba(0, 243, 255, 0.12)';
        ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
    }

    drawTradeChartGrid(ctx, width, height, padding, minPrice, maxPrice, yFor) {
        this.drawTradeChartBackground(ctx, width, height);
        ctx.font = "11px 'JetBrains Mono', monospace";
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        for (let i = 0; i <= 4; i++) {
            const price = minPrice + ((maxPrice - minPrice) * i) / 4;
            const y = yFor(price);
            ctx.strokeStyle = 'rgba(0, 243, 255, 0.08)';
            ctx.beginPath();
            ctx.moveTo(padding.left, y);
            ctx.lineTo(width - padding.right, y);
            ctx.stroke();
            ctx.fillStyle = 'rgba(217, 226, 236, 0.72)';
            ctx.fillText(this.formatChartPrice(price), 8, y);
        }
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
        ctx.strokeRect(padding.left, padding.top, width - padding.left - padding.right, height - padding.top - padding.bottom);
    }

    drawTradeChartTimeAxis(ctx, candles, width, height, padding, xForIndex) {
        ctx.font = "10px 'JetBrains Mono', monospace";
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = 'rgba(217, 226, 236, 0.62)';
        const ticks = Math.min(5, candles.length);
        for (let i = 0; i < ticks; i++) {
            const index = Math.floor((candles.length - 1) * (i / Math.max(1, ticks - 1)));
            const candle = candles[index];
            const x = xForIndex(index);
            const label = new Date(Number(candle.time) * 1000).toLocaleString(document.documentElement.lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
            ctx.fillText(label, Math.min(width - 56, Math.max(padding.left + 34, x)), height - padding.bottom + 9);
        }
    }

    drawTradeMarkers(ctx, candles, xForIndex, yFor) {
        const markers = this.getVisibleChartTrades()
            .map((trade) => ({ trade, index: this.findNearestCandleIndex(candles, trade.timestamp) }))
            .filter((item) => item.index >= 0);
        for (const item of markers) {
            const trade = item.trade;
            const x = xForIndex(item.index);
            const y = yFor(Number(trade.price));
            const isOpen = trade.type === 'open';
            const isLong = trade.side === 'long';
            const pnl = trade.pnl === null || trade.pnl === undefined ? NaN : Number(trade.pnl);
            const active = String(trade.id) === String(this.tradeChart.activeTradeId);
            const color = isOpen ? (isLong ? '#ff4d4d' : '#0aff60') : (pnl >= 0 ? '#0aff60' : '#ffcc00');
            const closeText = Number.isFinite(pnl)
                ? `${QuantI18n.t(pnl >= 0 ? '止盈/平' : '止损/平')} ${pnl >= 0 ? '+' : ''}${pnl.toFixed(1)}`
                : QuantI18n.t('平仓');
            const text = isOpen ? QuantI18n.t(isLong ? '开多' : '开空') : closeText;

            ctx.save();
            ctx.fillStyle = color;
            ctx.strokeStyle = active ? '#ffffff' : color;
            ctx.lineWidth = active ? 2 : 1;
            if (isOpen) {
                this.drawTriangleMarker(ctx, x, y, isLong ? 'up' : 'down', active ? 8 : 6);
            } else {
                ctx.beginPath();
                ctx.arc(x, y, active ? 6 : 4.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
            }
            ctx.font = active ? "bold 11px 'JetBrains Mono', monospace" : "10px 'JetBrains Mono', monospace";
            ctx.textAlign = 'center';
            ctx.textBaseline = isOpen && !isLong ? 'bottom' : 'top';
            ctx.fillStyle = active ? '#ffffff' : color;
            ctx.fillText(text, x, y + (isOpen && !isLong ? -10 : 10));
            ctx.restore();
        }
    }

    drawTriangleMarker(ctx, x, y, direction, size) {
        ctx.beginPath();
        if (direction === 'up') {
            ctx.moveTo(x, y - size);
            ctx.lineTo(x - size, y + size);
            ctx.lineTo(x + size, y + size);
        } else {
            ctx.moveTo(x, y + size);
            ctx.lineTo(x - size, y - size);
            ctx.lineTo(x + size, y - size);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
    }

    handleTradeChartClick(param) {
        if (typeof this._posOpsPricePicker === 'function' && param?.point && this.tradeCandleSeries?.coordinateToPrice) {
            const picked = this.tradeCandleSeries.coordinateToPrice(param.point.y);
            if (Number.isFinite(picked) && picked > 0) {
                const cb = this._posOpsPricePicker;
                this._posOpsPricePicker = null;
                this._posOpsPriceHover = null;
                cb(picked);
                return;
            }
        }
        this.hideTradeTooltip();
        this.handleTradeChartHover(param);
    }

    setPositionOpsPricePicker(callback, hoverCallback, options) {
        if (this._tradeChartKit) {
            this._posOpsPricePicker = null;
            this._posOpsPriceHover = null;
            this._tradeChartKit.setPricePicker(callback, hoverCallback, options);
            return;
        }
        this._posOpsPricePicker = typeof callback === 'function' ? callback : null;
        this._posOpsPriceHover = typeof hoverCallback === 'function' ? hoverCallback : null;
        if (this.tradeChartContainer) {
            this.tradeChartContainer.style.cursor = this._posOpsPricePicker ? 'crosshair' : '';
            this.tradeChartContainer.classList.toggle('is-price-picking', Boolean(this._posOpsPricePicker));
            if (this._posOpsDomPickHandler) {
                this.tradeChartContainer.removeEventListener('click', this._posOpsDomPickHandler, true);
                this._posOpsDomPickHandler = null;
            }
            if (this._posOpsPricePicker) {
                this._posOpsDomPickHandler = (ev) => {
                    if (typeof this._posOpsPricePicker !== 'function' || !this.tradeCandleSeries?.coordinateToPrice) return;
                    const rect = this.tradeChartContainer.getBoundingClientRect();
                    const y = ev.clientY - rect.top;
                    if (y < 0 || y > rect.height) return;
                    const picked = this.tradeCandleSeries.coordinateToPrice(y);
                    if (Number.isFinite(picked) && picked > 0) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        const cb = this._posOpsPricePicker;
                        if (!options?.keepOpen) {
                            this._posOpsPricePicker = null;
                            this._posOpsPriceHover = null;
                        }
                        cb(picked, { snapped: null, source: 'click' });
                    }
                };
                this.tradeChartContainer.addEventListener('click', this._posOpsDomPickHandler, true);
            }
        }
    }

    setPositionOpsPickerMagnet(enabled) {
        this._tradeChartKit?.setPricePickerMagnet?.(Boolean(enabled));
    }

    setManualOpenOrderPlan(plan) {
        if (!this._tradeChartKit) return;
        if (!plan || this.normalizeChartSymbol(plan.symbol) !== this.tradeChart.symbol) {
            this._tradeChartKit.setOrderPlan(null);
            return;
        }
        this._tradeChartKit.setOrderPlan(plan);
    }

    getLatestChartPrice() {
        return this._tradeChartKit?.getLatestPrice?.() || 0;
    }

    getVisibleChartPriceRange() {
        return this._tradeChartKit?.getVisiblePriceRange?.() || null;
    }

    setPositionOpsPreviewLines(spec) {
        if (this._tradeChartKit) {
            if (!spec || this.normalizeChartSymbol(spec.symbol) !== this.tradeChart.symbol) {
                this._tradeChartKit.setPreviewLines(null);
            } else {
                this._tradeChartKit.setPreviewLines({
                    stopLoss: spec.stopLoss,
                    takeProfit: spec.takeProfit,
                    limitPrice: spec.limitPrice,
                    limitLabel: spec.limitLabel,
                    activeTarget: spec.activeTarget,
                });
            }
            return;
        }
        if (!this.tradeCandleSeries) return;
        const lines = this._posOpsPreviewLines ??= new Map();
        const clearAll = () => {
            for (const item of lines.values()) {
                try { this.tradeCandleSeries.removePriceLine(item.line); } catch {}
            }
            lines.clear();
        };
        if (!spec || this.normalizeChartSymbol(spec.symbol) !== this.tradeChart.symbol) {
            clearAll();
            return;
        }
        const { t } = QuantI18n;
        for (const [key, title, rawPrice, color] of [
            ['preview-sl', t('预览止损'), spec.stopLoss, '#ff5c72'],
            ['preview-tp', t('预览止盈'), spec.takeProfit, '#00f3ff'],
        ]) {
            const prev = lines.get(key);
            const price = Number(rawPrice);
            if (!Number.isFinite(price) || price <= 0) {
                if (prev) try { this.tradeCandleSeries.removePriceLine(prev.line); } catch {}
                lines.delete(key);
            } else if (!prev) {
                const line = this.tradeCandleSeries.createPriceLine({ price, title, color, lineWidth: 2, lineStyle: 1 });
                lines.set(key, { line, price, title });
            } else if (prev.price !== price || prev.title !== title) {
                prev.line.applyOptions({ price, title });
                Object.assign(prev, { price, title });
            }
        }
    }

    getVisibleChartTrades() {
        const symbol = this.normalizeChartSymbol(this.tradeChart.symbol);
        return (this.tradeChart.trades || []).filter((trade) => this.normalizeChartSymbol(trade.symbol) === symbol);
    }

    hasActiveTradeInLoadedChart() {
        if (!this.tradeChart.activeTradeId) return false;
        const activeId = String(this.tradeChart.activeTradeId);
        return this.getVisibleChartTrades().some((trade) => String(trade.id) === activeId);
    }

    resetTradeChartPriceScale() {
        try {
            this.tradeChartInstance?.priceScale?.('right')?.applyOptions?.({
                autoScale: true,
                scaleMargins: { top: 0.12, bottom: 0.2 }
            });
        } catch (error) {
            console.warn('重置交易记录K线价格轴失败:', error);
        }
    }

    findNearestCandleIndex(candles, timestamp) {
        const target = Math.floor(new Date(timestamp).getTime() / 1000);
        if (!Number.isFinite(target)) return -1;
        const interval = this.getChartTimeframeSeconds();
        return candles.findIndex(candle => target >= Number(candle.time) && target < Number(candle.time) + interval);
    }

    normalizeChartSymbol(symbol) {
        return String(symbol || 'BTC').toUpperCase().replace(/[_-]?USDT$/i, '').replace(/[^A-Z0-9]/g, '') || 'BTC';
    }

    formatChartPrice(price) {
        const n = Number(price);
        if (!Number.isFinite(n)) return '--';
        return n.toFixed(this.getChartPricePrecision(n));
    }

    getChartPricePrecision(price) {
        const abs = Math.abs(Number(price));
        if (!Number.isFinite(abs) || abs === 0) return 2;
        if (abs >= 1000) return 2;
        if (abs >= 100) return 3;
        if (abs >= 1) return 4;
        if (abs >= 0.1) return 5;
        if (abs >= 0.01) return 6;
        if (abs >= 0.001) return 7;
        if (abs >= 0.0001) return 8;
        if (abs >= 0.00001) return 9;
        return 10;
    }

    applyTradeChartPriceFormat(candles) {
        if (!this.tradeCandleSeries) return;
        const prices = (candles || [])
            .flatMap((candle) => [Number(candle.high), Number(candle.low), Number(candle.close)])
            .filter((value) => Number.isFinite(value) && value > 0);
        const basePrice = prices.length ? Math.min(...prices) : 1;
        const precision = this.getChartPricePrecision(basePrice);
        this.tradeCandleSeries.applyOptions({
            priceFormat: {
                type: 'custom',
                minMove: 10 ** -precision,
                formatter: (price) => this.formatChartPrice(price)
            }
        });
    }

    formatTradeChartAxisTime(time, tickMarkType) {
        const date = this.toTradeChartDate(time);
        if (!date) return '';
        const mm = String(date.getMonth() + 1).padStart(2, '0');
        const dd = String(date.getDate()).padStart(2, '0');
        const hh = String(date.getHours()).padStart(2, '0');
        const min = String(date.getMinutes()).padStart(2, '0');
        // 中文注释：Lightweight Charts 的枚举值不同版本可能是数字或字符串，这里兼容处理，避免再次出现“5月 '26”混排。
        const type = String(tickMarkType || '').toLowerCase();
        if (type.includes('year') || type === '0') return `${date.getFullYear()}`;
        if (type.includes('month') || type.includes('day') || type === '1' || type === '2') return `${mm}/${dd}`;
        return `${hh}:${min}`;
    }

    formatTradeChartCrosshairTime(time) {
        const date = this.toTradeChartDate(time);
        if (!date) return '';
        const yyyy = date.getFullYear();
        const mm = String(date.getMonth() + 1).padStart(2, '0');
        const dd = String(date.getDate()).padStart(2, '0');
        const hh = String(date.getHours()).padStart(2, '0');
        const min = String(date.getMinutes()).padStart(2, '0');
        return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
    }

    toTradeChartDate(time) {
        if (typeof time === 'number') return new Date(time * 1000);
        if (typeof time === 'string') return new Date(time);
        if (time && typeof time === 'object' && 'year' in time) {
            return new Date(Number(time.year), Number(time.month || 1) - 1, Number(time.day || 1));
        }
        return null;
    }

    toggleTradeChartEmpty(show, text) {
        const el = document.getElementById('trade-chart-empty');
        if (!el) return;
        el.style.display = show ? 'flex' : 'none';
        if (text) el.textContent = text;
    }

    highlightTradeRow(tradeId) {
        document.querySelectorAll('#trades-body tr').forEach((row) => {
            const active = String(row.getAttribute('data-trade-id')) === String(tradeId);
            row.classList.toggle('trade-row-active', active);

        });
    }

    clearTradeRowHighlight() {
        document.querySelectorAll('#trades-body tr.trade-row-active').forEach((row) => {
            row.classList.remove('trade-row-active');
        });
    }

    // --- CORE DATA ---
    parseFiniteNumber(value) {
        if (value === null || value === undefined) return null;
        if (typeof value === 'string' && value.trim() === '') return null;
        const num = Number(value);
        return Number.isFinite(num) ? num : null;
    }

    async loadAccountData() {
        try {
            const data = await this.fetchJsonOnce('account', '/api/account', { timeoutMs: 8000, cacheMs: 1200 });
            if (!data || data.error) throw new Error('账户快照无效');
            const toFinite = (value) => this.parseFiniteNumber(value);
            const summary = data.assetSummary || {};
            const balance = data.dashboardBalance || null;
            const totalBalance = toFinite(data.totalBalance);
            const isUplMissing = data.uplMissing === true
                || data.unrealisedPnl === undefined
                || data.unrealisedPnl === null
                || (typeof data.unrealisedPnl === 'string' && data.unrealisedPnl.trim() === '');
            const unrealisedPnl = isUplMissing ? null : toFinite(data.unrealisedPnl);
            const availableBalance = toFinite(data.availableBalance ?? balance?.availableBalanceUsdt);
            const walletBalanceUsdt = toFinite(balance?.walletBalanceUsdt ?? data.walletBalanceUsdt);
            const positionMargin = toFinite(summary.positionMargin ?? data.positionMargin);
            const summaryEquity = toFinite(summary.equity);
            const computedEquity = summaryEquity !== null
                ? summaryEquity
                : (totalBalance !== null
                    ? (unrealisedPnl !== null ? totalBalance + unrealisedPnl : (isUplMissing ? totalBalance : null))
                    : null);
            const isExplicitlyUnknown = data.equityStatus === 'unknown' || data.equityVerified === false;
            const equityCurrency = isExplicitlyUnknown
                ? null
                : (balance ? (balance.equityCurrency || null) : (computedEquity !== null ? 'USDT' : null));
            const equityVerified = !isExplicitlyUnknown && computedEquity !== null && Boolean(equityCurrency);
            const equity = equityVerified ? computedEquity : null;

            const walletMetric = document.getElementById('account-wallet-metric');
            if (walletMetric) walletMetric.hidden = !balance && walletBalanceUsdt === null;
            const walletValue = document.getElementById('account-wallet-usdt');
            if (walletValue) {
                walletValue.textContent = walletBalanceUsdt !== null ? walletBalanceUsdt.toFixed(2) : '--';
                walletValue.title = walletBalanceUsdt !== null ? `${walletBalanceUsdt} USDT` : '';
            }
            QuantI18n.bind(document.getElementById('account-equity-label'), equityCurrency === 'USD' ? '折算权益' : '账户权益');
            this.setTxt('account-equity-unit', equityVerified && equityCurrency ? equityCurrency : '--');
            this.setTxt('account-value', equityVerified && equity !== null ? `$${equity.toFixed(2)}` : '--');
            this.setTxt('available-balance', availableBalance !== null ? `$${availableBalance.toFixed(2)}` : '--');
            const upnlEl = document.getElementById('unrealised-pnl');
            if (upnlEl) {
                if (unrealisedPnl !== null) {
                    upnlEl.textContent = (unrealisedPnl >= 0 ? '+' : '') + `$${unrealisedPnl.toFixed(2)}`;
                    upnlEl.style.color = unrealisedPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
                    upnlEl.style.textShadow = unrealisedPnl >= 0 ? 'var(--text-glow)' : 'none';
                } else {
                    upnlEl.textContent = '--';
                    upnlEl.style.color = '';
                    upnlEl.style.textShadow = 'none';
                }
            }
            const initial = toFinite(data.initialBalance);
            const returnPercent = toFinite(data.returnPercent);
            const hasExplicitNullReturn = data.returnPercent === null || data.initialBalanceSource === 'none';
            let pct = null;
            if (equityVerified && equity !== null && !hasExplicitNullReturn) {
                if (returnPercent !== null) {
                    pct = returnPercent;
                } else if (data.returnPercent === undefined && initial !== null && initial > 0) {
                    pct = ((equity - initial) / initial) * 100;
                }
            }
            if (pct !== null && Math.abs(pct) < 1e-12) pct = 0;
            const changeEl = document.getElementById('value-change');
            if (changeEl) {
                if (pct !== null && Number.isFinite(pct)) {
                    changeEl.innerHTML = `<span style="color:${pct >= 0 ? 'var(--neon-green)' : 'var(--neon-red)'}">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</span>`;
                } else {
                    changeEl.textContent = '--';
                }
            }
            const rawMarginUsage = toFinite(summary.marginUsagePercent);
            const displayMarginUsed = equityVerified ? positionMargin : null;
            const marginUsage = equityVerified && equity !== null
                ? (rawMarginUsage !== null
                    ? rawMarginUsage
                    : (positionMargin !== null ? (equity > 0 ? (positionMargin / equity) * 100 : 0) : null))
                : null;
            const allocationKnown = equityVerified && availableBalance !== null && positionMargin !== null;
            const allocationBase = allocationKnown ? Math.max(0, availableBalance + positionMargin) : null;
            const marginRatio = allocationKnown ? (allocationBase > 0 ? (positionMargin / allocationBase) * 100 : 0) : null;
            const cashRatio = allocationKnown ? (allocationBase > 0 ? Math.max(0, 100 - marginRatio) : 0) : null;
            this.setTxt('asset-margin-used', displayMarginUsed !== null ? `$${displayMarginUsed.toFixed(2)}` : '--');
            this.setTxt('asset-margin-usage', marginUsage !== null ? `资金使用率 ${marginUsage.toFixed(1)}%` : '--');
            this.setTxt('asset-cash-ratio', cashRatio !== null ? `${cashRatio.toFixed(0)}%` : '--');
            this.setTxt('asset-margin-ratio', marginRatio !== null ? `${marginRatio.toFixed(0)}%` : '--');
            const cashFill = document.getElementById('asset-cash-fill');
            const marginFill = document.getElementById('asset-margin-fill');
            if (cashFill) cashFill.style.width = cashRatio !== null ? `${Math.max(0, Math.min(100, cashRatio))}%` : '0%';
            if (marginFill) marginFill.style.width = marginRatio !== null ? `${Math.max(0, Math.min(100, marginRatio))}%` : '0%';
            this.setAssetChange('asset-change-24h', equityVerified ? summary.dayChange : null);
            this.setAssetChange('asset-change-7d', equityVerified ? summary.weekChange : null);
            const isHistoryFallback = data.source === 'history' || (Boolean(data.stale) && data.source !== 'unavailable');
            const changeCaption = document.getElementById('asset-change-24h-caption');
            if (changeCaption) {
                const change = summary.dayChange;
                const reasons = { insufficient_history: '历史不足 24 小时', reference_gap: '24 小时前记录缺失', invalid_reference: '历史基准无效', invalid_account: '账户数据无效' };
                const caption = equityVerified && change?.available
                    ? (equityCurrency === 'USD' ? 'USD 折算权益差' : '滚动权益差 · 非平仓盈亏')
                    : (reasons[change?.reason] || (!equityVerified ? '账户数据无效' : '暂无可用对比数据'));
                QuantI18n.bind(changeCaption, t => t(caption) + (isHistoryFallback ? t(' · 历史快照') : ''));
            }
            const rawDrawdown = summary.nativeDrawdown ? summary.nativeDrawdown.percent : summary.drawdownPercent;
            const drawdownPercent = equityVerified ? toFinite(rawDrawdown) : null;
            const drawdownEl = document.getElementById('asset-drawdown');
            if (drawdownEl) {
                drawdownEl.textContent = drawdownPercent !== null ? `${drawdownPercent.toFixed(2)}%` : '--';
                drawdownEl.style.color = drawdownPercent === null
                    ? 'var(--text-main)'
                    : drawdownPercent >= 10 ? 'var(--neon-red)' : drawdownPercent >= 5 ? 'var(--neon-yellow)' : 'var(--text-main)';
            }
            QuantI18n.bind(document.getElementById('asset-drawdown-caption'), summary.nativeDrawdown ? '相对 USDT 风控峰值' : '相对历史峰值');
            const riskMeter = document.getElementById('asset-risk-meter');
            if (riskMeter) {
                const riskPos = equityVerified ? toFinite(summary.riskPositionPercent) : null;
                riskMeter.style.setProperty('--risk-pos', riskPos !== null ? `${Math.max(0, Math.min(100, riskPos)).toFixed(1)}%` : '0%');
            }
            const stopLoss = toFinite(summary.accountStopLossUsdt);
            const takeProfit = toFinite(summary.accountTakeProfitUsdt);
            const distanceToStop = equityVerified ? toFinite(summary.distanceToStopLoss) : null;
            this.setTxt('asset-risk-stop', `止损 ${stopLoss !== null && stopLoss > 0 ? stopLoss.toFixed(0) : '--'}`);
            this.setTxt('asset-risk-current', `当前 ${equityVerified && equity !== null ? equity.toFixed(0) : '--'}`);
            this.setTxt('asset-risk-take', `止盈 ${takeProfit !== null && takeProfit > 0 ? takeProfit.toFixed(0) : '--'}`);
            const riskDistanceEl = document.getElementById('asset-risk-distance');
            if (riskDistanceEl) {
                riskDistanceEl.textContent = distanceToStop !== null ? `距止损 ${distanceToStop.toFixed(2)}` : '--';
                riskDistanceEl.style.color = distanceToStop === null
                    ? ''
                    : distanceToStop <= 0
                        ? 'var(--neon-red)'
                        : distanceToStop <= Math.max(100, (equity ?? 0) * 0.05)
                            ? 'var(--neon-yellow)'
                            : 'var(--neon-green)';
            }
            const statusText = isHistoryFallback
                ? '正在展示历史账户快照，实时数据待核验。'
                : (!equityVerified ? '账户数据无效' : '');
            QuantI18n.bind(document.getElementById('dashboard-account-status'), statusText);
        } catch {
            QuantI18n.bind(document.getElementById('dashboard-account-status'), '账户数据读取失败；已有数据可能过期。');
        }
    }

    async loadStrategyData() {
        try {
            const data = await this.fetchJsonOnce('strategy', '/api/strategy', { timeoutMs: 8000, cacheMs: 10000 });
            QuantI18n.bind(document.getElementById('strategy-badge'), t => t(data.strategyName || 'AI-HYBRID'));
            this.setTxt('strategy-info-inline', `${data.intervalMinutes}m | ${data.leverageRange}x | PROT:${data.enableCodeLevelProtection?'HARD':'SOFT'}`);
        } catch (e) {
            const inlineEl = document.getElementById('strategy-info-inline');
            if (inlineEl && inlineEl.textContent === 'LOADING...') {
                inlineEl.textContent = '策略摘要读取失败，等待下次同步';
            }
        }
    }

    async loadOpsSafetyStatus() {
        try {
            const data = await this.fetchJsonOnce('ops-safety-status', '/api/ops/safety-status', { timeoutMs: 8000, cacheMs: 1200 });
            this._overviewSafety = data.success ? data : null;
            this.renderOverviewRisk();
            if (!data.success) return;
            const loopRunning = Boolean(data.tradingLoop?.tradingLoopScheduled);
            this.setOpsText('ops-loop-status', loopRunning ? '运行中' : '未调度', loopRunning ? 'ok' : 'warn');
            if (typeof data.tradingLoopsEnabled === 'boolean') this.tradingLoopsEnabled = data.tradingLoopsEnabled;
            this.renderTradingRuntime();
            const keys = data.apiKeys || {};
            const okCount = ['openai', 'gate', 'okx', 'binance'].filter(k => !!keys[k]).length;
            const keyTone = okCount >= 4 ? 'ok' : okCount > 0 ? 'warn' : 'danger';
            this.setOpsText('ops-api-key-status', `${okCount}/4 已配置`, keyTone);
            const accountRisk = data.accountRisk || {};
			const maxLossEnabled = Number(accountRisk.maxLossUsdt || 0) > 0;
            const halt = data.accountHalt;
            const lockText = halt
                ? t => t('账户已熔断 · {reason}（{time}）', {
                    reason: QuantUI.accountHaltLabel(halt.reason, t) || t(halt.reason || '请核对恢复条件'),
                    time: halt.triggeredAt || t('时间未知'),
                })
                : accountRisk.riskBasisUnavailable ? 'USDT 风控数据待核验，暂停开新仓'
                : accountRisk.blockNewByDrawdown ? `账户回撤 ${Number(accountRisk.drawdownPercent).toFixed(2)}%，暂停开新仓`
                : accountRisk.lossLocked
				? accountRisk.lossReasonCode === 'account_max_loss_reached'
					? `累计亏损已触发 ${Number(accountRisk.cumulativeLoss || 0).toFixed(2)} USDT`
					: `最低权益已触发 ≤ ${Number(accountRisk.stopLossUsdt || 0).toFixed(2)}`
				: maxLossEnabled
					? `累计亏损余量 ${Number(accountRisk.remainingLossCapacity || 0).toFixed(2)} USDT`
					: `距最低权益 ${Number(accountRisk.distanceToStopLoss || 0).toFixed(2)} USDT`;
            const lockTone = halt || accountRisk.lossLocked || accountRisk.blockNewByDrawdown || accountRisk.riskBasisUnavailable
                ? 'danger' : 'ok';
            const formatLock = typeof lockText === 'function' ? lockText : t => t(lockText);
            this.setOpsText('ops-loss-lock-status', formatLock(QuantI18n.t), lockTone);
            QuantI18n.bind(document.getElementById('ops-loss-lock-status'), formatLock);
            const dq = data.dataQuality || {};
            const ageText = dq.lastProcessAgeMs === null || dq.lastProcessAgeMs === undefined ? '--' : `${Math.round(Number(dq.lastProcessAgeMs) / 1000)}s`;
            this.setOpsText('ops-data-quality', dq.ok ? `正常 · ${ageText}` : `异常 · ${ageText}`, dq.ok ? 'ok' : 'danger');
            const rest = dq.rest || {};
            const restOk = Number(rest.ok || 0);
            const restFailures = Number(rest.failures || 0);
            const restTone = restFailures <= 0
                ? 'ok'
                : restFailures <= Math.max(3, restOk)
                    ? 'warn'
                    : 'danger';
            this.setOpsText('ops-rest-status', `OK ${restOk} · FAIL ${restFailures}`, restTone);
            const cache = dq.cache || {};
            const tickers = cache.tickers || {};
            const candles = cache.candles || {};
            const tickerFresh = Number(tickers.fresh || 0);
            const tickerTotal = Number(tickers.total || 0);
            const candleFresh = Number(candles.fresh || 0);
            const candleTotal = Number(candles.total || 0);
            const marketCacheTone = this.resolveOpsCacheTone([
                { fresh: tickerFresh, total: tickerTotal },
                { fresh: candleFresh, total: candleTotal }
            ]);
            this.setOpsText('ops-cache-status', `T ${tickerFresh}/${tickerTotal} · K ${candleFresh}/${candleTotal}`, marketCacheTone);
            const derivative = dq.derivativeCache || {};
            const funding = derivative.fundingRate || {};
            const oi = derivative.openInterest || {};
            const fundingFresh = Number(funding.fresh || 0);
            const fundingTotal = Number(funding.total || 0);
            const oiFresh = Number(oi.fresh || 0);
            const oiTotal = Number(oi.total || 0);
            const derivativeTone = this.resolveOpsCacheTone([
                { fresh: fundingFresh, total: fundingTotal },
                { fresh: oiFresh, total: oiTotal }
            ]);
            this.setOpsText('ops-derivative-cache-status', `FR ${fundingFresh}/${fundingTotal} · OI ${oiFresh}/${oiTotal}`, derivativeTone);
            const agentGate = data.agentTradingGate || {};
            const tTokenCount = Number(agentGate.activeTTokenCount || 0);
            const paperGateText = agentGate.paperOrdersEnabled ? `端点可用 · T令牌 ${tTokenCount}` : '已关闭';
            const paperGateTone = agentGate.paperOrdersEnabled ? (tTokenCount > 0 ? 'ok' : 'warn') : 'warn';
            this.setOpsText('ops-agent-paper-gate', paperGateText, paperGateTone);
            const blockedGates = Array.isArray(agentGate.gates)
                ? agentGate.gates.filter(g => !g.passed).map(g => this.formatAgentGateBlocker(g)).slice(0, 2)
                : [];
            const liveGateText = agentGate.liveAllowed
                ? '允许'
                : `关闭 · ${blockedGates.length > 0 ? blockedGates.join(' / ') : '无实盘通道'}`;
            this.setOpsText('ops-agent-live-gate', liveGateText, agentGate.liveAllowed ? 'warn' : 'ok');
        } catch (e) {
            this._overviewSafety = null;
            this.renderOverviewRisk();
            if (e?.transient || e?.silent) return;
            this.logPollingError('加载运维安全状态失败', e);
        }
    }

    renderOverviewRisk() {
        const safety = this._overviewSafety;
        const circuit = this._overviewCircuit;
        const mode = safety?.effectiveSafetyMode || safety?.safetyMode;
        const accountRisk = safety?.accountRisk;
        const dataQuality = safety?.dataQuality;
        let label = '待确认';
        let tone = 'warn';
        let reason = '安全模式或熔断状态待核验，请查看运行诊断。';
        if (safety?.accountHalt) {
            label = '账户已熔断';
            tone = 'danger';
            const restriction = mode === 'close_only' ? '只允许平仓' : '暂停开新仓';
            const cause = safety.accountHalt.reason || '请核对恢复条件';
            reason = t => [t(restriction), QuantUI.accountHaltLabel(cause, t) || t(cause)].join(' · ');
        } else if (accountRisk?.riskBasisUnavailable || accountRisk?.blockNewByDrawdown) {
            label = '暂停开新仓';
            tone = 'danger';
            reason = accountRisk.riskBasisUnavailable
                ? 'USDT 风控数据待核验。' : t => t('账户回撤 {percent}%，已达禁开线。', { percent: Number(accountRisk.drawdownPercent).toFixed(2) });
        } else if (accountRisk?.lossLocked) {
            label = '账户亏损锁定';
            tone = 'danger';
            reason = accountRisk.lossReasonCode === 'account_max_loss_reached'
                ? '账户累计亏损达到上限。' : '账户权益达到止损条件。';
        } else if (mode === 'close_only') {
            label = '只允许平仓';
            tone = 'danger';
            reason = '安全模式已设为仅平仓。';
        } else if (circuit?.isPaused === true) {
            label = '熔断暂停开仓';
            tone = 'danger';
            reason = '交易熔断保护已触发，请查看风险详情。';
        } else if (mode === 'pause_new_positions') {
            label = '暂停开新仓';
            reason = '当前安全模式限制新建仓位。';
        } else if (mode === 'normal' && circuit?.isPaused === false) {
            label = '安全模式正常';
            tone = dataQuality?.ok === true ? 'ok' : 'warn';
            reason = '开仓仍需通过策略和单笔风控检查。';
        }
        const age = dataQuality?.lastProcessAgeMs;
        this.setOpsText('ops-safety-mode', label, tone);
        QuantI18n.bind(document.getElementById('ops-safety-mode'), label);
        QuantI18n.bind(document.getElementById('overview-risk-reason'), t => {
            const message = typeof reason === 'function' ? reason(t) : t(reason);
            if (dataQuality?.ok !== false) return message;
            return message + (Number.isFinite(age) && age >= 0
                ? t(' · 扫描数据 {seconds} 秒未更新', { seconds: Math.round(age / 1000) })
                : t(' · 数据质量异常'));
        });
        const observed = accountRisk?.observedAt ? new Date(accountRisk.observedAt) : null;
        QuantI18n.bind(document.getElementById('overview-risk-time'), t => observed && Number.isFinite(observed.getTime())
            ? t('账户快照 {time}', { time: observed.toLocaleString(document.documentElement.lang, { timeZone: 'Asia/Shanghai', hour12: false }) })
            : t('账户快照时间未知'));
    }

    async runRiskDrill() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const scenario = document.getElementById('ops-risk-drill-scenario')?.value || 'account_drawdown';
        const resultEl = document.getElementById('ops-risk-drill-result');
        this.showOverlay('执行风控演练...');
        try {
            const res = await fetch('/api/ops/risk-drill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ scenario })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) { this.showToast('ERROR', data.message || '演练失败', 'error'); return; }
            if (resultEl) resultEl.innerHTML = this.formatRiskDrillResult(data.scenario, data.result || {});
            this.showToast('OPS', '风控演练完成', 'success');
        } catch (e) {
            this.showToast('NETWORK ERROR', '风控演练失败', 'error');
        } finally { this.hideOverlay(); }
    }

    formatRiskDrillResult(scenario, result) {
        const scenarioMap = {
            account_drawdown: '账户回撤',
            order_failure: '订单失败',
            exchange_disconnect: '交易所断连',
            price_crash: '价格闪崩',
            websocket_no_data: 'WS无数据'
        };
        const actionMap = {
            force_close_all: '触发全仓强平',
            block_new_positions: '禁止新开仓',
            warn: '仅预警',
            reject_and_log: '拒绝并记录',
            keep_risk_monitors_alive_and_surface_error: '保持风控监控并上报异常',
            position_level_stop_loss_or_extreme_stop: '触发持仓止损或极端止损',
            fallback_to_rest: '降级到REST行情'
        };
        const rows = Object.entries(result).map(([key, value]) => {
            const display = typeof value === 'object' ? JSON.stringify(value) : String(value);
            return `<div><span class="text-dim">${this.escapeHtml(key)}</span>: ${this.escapeHtml(actionMap[display] || display)}</div>`;
        }).join('');
        return `<div><strong>${this.escapeHtml(scenarioMap[scenario] || scenario)}</strong></div>${rows}`;
    }

    async setOpsSafetyMode(safetyMode, { skipConfirm = false } = {}) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        if (!skipConfirm) {
            if (!window.QuantUI?.Modal?.confirm) return;
            const modeMeta = {
                normal: { title: '确认恢复正常交易模式', msg: '恢复正常模式后，系统将重新允许自动开新仓。请确认当前风控与持仓状态正常。', tone: 'warning', btn: '确认恢复正常' },
                pause_new_positions: { title: '确认暂停开新仓', msg: '暂停开新仓后，系统将停止建立新仓位，但继续监控并管理现有持仓。', tone: 'warning', btn: '确认暂停开新仓' },
                close_only: { title: '确认切换为仅平仓模式', msg: '仅平仓模式将禁止所有开仓动作，仅允许减仓与平仓操作。', tone: 'danger', btn: '确认仅平仓' }
            }[safetyMode];
            if (modeMeta) {
                const ok = await window.QuantUI.Modal.confirm({
                    title: modeMeta.title,
                    message: modeMeta.msg,
                    confirmText: modeMeta.btn,
                    tone: modeMeta.tone
                });
                if (!ok) return;
            }
        }
        this.showOverlay('更新安全模式...');
        try {
            const fetcher = window.QuantUI?.apiFetch || fetch;
            const res = await fetcher('/api/ops/safety-mode', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ safetyMode })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                await this.loadOpsSafetyStatus();
                this.showToast('OPS', '安全模式已更新', 'success');
            } else {
                this.showToast('ERROR', data.message || '更新失败', 'error');
            }
        } catch (e) {
            this.showToast('NETWORK ERROR', e?.message || '更新安全模式失败', 'error');
        } finally { this.hideOverlay(); }
    }

    // 中文注释：加载熔断保护状态
    async loadCircuitBreakerStatus() {
        try {
            const data = await this.fetchJsonOnce('circuit-breaker-status', '/api/circuit-breaker/status', { timeoutMs: 8000, cacheMs: 1200 });
            this._overviewCircuit = data.success ? data : null;
            this.renderOverviewRisk();
            if (!data.success) return;

            // 更新连续亏损次数
            this.setTxt('cb-consecutive-losses', data.consecutiveLosses);

            // 更新胜率
            this.setTxt('cb-win-rate', `${data.winRate.toFixed(1)}%`);

            // 更新暂停状态和徽章
            const statusBadge = document.getElementById('cb-status-badge');
            const pauseStatus = document.getElementById('cb-pause-status');
            const resetBtn = document.getElementById('cb-reset-btn');

            if (data.isPaused) {
                const remainingMinutes = Math.ceil(data.remainingMs / 60000);
                pauseStatus.textContent = `暂停中 (${remainingMinutes}分钟)`;
                statusBadge.textContent = '熔断中';
                statusBadge.style.background = 'var(--neon-red)';
                statusBadge.style.color = '#fff';
                if (this.isLoggedIn) resetBtn.style.display = 'block';
            } else if (data.consecutiveLosses >= 2) {
                pauseStatus.textContent = '警告';
                statusBadge.textContent = '警告';
                statusBadge.style.background = 'var(--neon-yellow)';
                statusBadge.style.color = '#000';
                resetBtn.style.display = 'none';
            } else {
                pauseStatus.textContent = '正常';
                statusBadge.textContent = '正常';
                statusBadge.style.background = 'var(--neon-green)';
                statusBadge.style.color = '#000';
                resetBtn.style.display = 'none';
            }
        } catch (e) {
            this._overviewCircuit = null;
            this.renderOverviewRisk();
            if (e?.transient || e?.silent) return;
            this.logPollingError('加载熔断状态失败', e);
        }
    }

    async loadPositionsSnapshot() {
        return this.fetchJsonOnce('positions', '/api/positions', { timeoutMs: 8000, cacheMs: 1500 });
    }

    async loadOpenOrdersSnapshot() {
        return this.fetchJsonOnce('open-orders', '/api/open-orders', { timeoutMs: 8000, cacheMs: 1500 });
    }

    async loadOpenOrdersData() {
        const listEl = document.getElementById('open-orders-list');
        if (!listEl) return;
        const countEl = document.getElementById('portfolio-open-orders-count');
        try {
            const data = await this.loadOpenOrdersSnapshot();
            if (!Array.isArray(data.openOrders)) throw new Error('挂单响应无效');
            const ordersAll = data.openOrders;
            this._portfolioOpenOrders = ordersAll;
            window.DashboardOverview?.syncOpenOrders?.(ordersAll);
            this.renderTradeChartSymbolOptions();
            const assetFilter = this._portfolioAssetFilter || 'all';
            const orders = assetFilter === 'all'
                ? ordersAll
                : ordersAll.filter((o) => {
                    const isEq = o.source === 'us_equity_resting' || o.assetClass === 'us_equity';
                    return assetFilter === 'us_equity' ? isEq : !isEq;
                });
            if (countEl) {
                countEl.textContent = String(orders.length);
                countEl.classList.toggle('has-orders', orders.length > 0);
            }
            this.setTxt('portfolio-open-orders-status', data.stale ? '交易所暂不可达，显示上次快照' : '');
            if (!this._tradeChartDefaultResolved && orders.length > 0 && Array.isArray(this._portfolioPositions) && this._portfolioPositions.length === 0) {
                const symbol = this.normalizeChartSymbol(orders[0].symbol);
                if (symbol) {
                    this.setTradeChartSymbolValue(symbol);
                    this.tradesFilters.symbol = symbol;
                    const filterInput = document.getElementById('trades-symbol');
                    if (filterInput) filterInput.value = symbol;
                    this.ensureTradeChartInitialized();
                    this.loadTradeChart();
                }
            }
            if (orders.length === 0) {
                const cancelAllBtn = document.getElementById('portfolio-cancel-all-orders-btn');
                if (cancelAllBtn) cancelAllBtn.hidden = true;
                const emptyMarkup = '<div class="portfolio-open-orders-empty">暂无活动挂单</div>';
                if (listEl._openOrdersMarkup !== emptyMarkup) {
                    listEl.innerHTML = emptyMarkup;
                    listEl._openOrdersMarkup = emptyMarkup;
                }
                this.updateChartOpenOrders();
                return;
            }
            const isProtected = (o) => window.PositionOpsDrawer?.isProtectiveOrder
                ? window.PositionOpsDrawer.isProtectiveOrder(o)
                : Boolean(o?.closePosition) || /STOP|TAKE_PROFIT_MARKET/i.test(String(o?.orderType || ''));
            const cancellableCount = orders.filter((o) => !isProtected(o)).length;
            const cancelAllBtn = document.getElementById('portfolio-cancel-all-orders-btn');
            if (cancelAllBtn) cancelAllBtn.hidden = !this.isLoggedIn || cancellableCount === 0;
            const nextMarkup = orders.map((order) => {
                const sym = this.normalizeChartSymbol(order.symbol);
                const actionLabel = this.formatOpenOrderActionLabel(order);
                const isSell = String(order.orderSide).toLowerCase() === 'sell';
                const rowClass = `portfolio-open-order-row${order.reduceOnly ? ' is-reduce' : isSell ? ' is-sell' : ''}${sym === this.tradeChart.symbol ? ' is-selected' : ''}`;
                const sideBadgeClass = `portfolio-open-order-badge ${isSell ? 'is-sell' : 'is-buy'}`;
                const tifText = order.tif ? String(order.tif).toUpperCase() : String(order.orderType || 'LIMIT').toUpperCase();
                const sourceText = order.source === 'us_equity_resting'
                    ? '美股GTX'
                    : order.source === 'llm_resting'
                        ? (order.strategy === 'portfolio_gtx' || order.owner === 'portfolio'
                            ? '组合'
                            : order.strategy === 'manual_gtx' || order.owner === 'manual'
                                ? '手动'
                                : '中长线')
                        : order.source === 'quant_maker'
                            ? '量化Maker'
                            : order.source === 'quant'
                                ? '量化'
                                : '';
                const priceNum = Number(order.price) > 0 ? Number(order.price) : Number(order.stopPrice);
                const priceText = priceNum > 0 ? this.formatChartPrice(priceNum) : '--';
                const qtyText = this.formatPositionQuantity(order.quantity);
                const filledText = this.formatPositionQuantity(order.filledQuantity || 0);
                const notionalText = Number(order.notional) > 0 ? ` · $${Number(order.notional).toFixed(2)}` : '';
                const remMs = order.expiresAt ? Date.parse(order.expiresAt) - Date.now() : NaN;
                const ttlBadge = Number.isFinite(remMs) && remMs > 0 ? ` · 剩${Math.max(1, Math.ceil(remMs / 60000))}m` : '';
                const timeText = order.createdAt
                    ? new Date(order.createdAt).toLocaleTimeString(document.documentElement.lang, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ttlBadge
                    : '--';
                const protectedOrder = isProtected(order);
                const canModify = !protectedOrder && (order.source === 'llm_resting' || order.source === 'us_equity_resting');
                const actionRowHtml = protectedOrder
                    ? `<div class="portfolio-open-order-actions"><span class="portfolio-order-protect-tag" data-i18n>保护单 · 禁止直撤</span></div>`
                    : (this.isLoggedIn
                        ? `<div class="portfolio-open-order-actions">
                            ${canModify ? `<button type="button" class="cyber-btn btn-muted portfolio-open-order-mini-btn" data-order-modify="${this.escapeHtml(order.id)}" data-i18n>改价/延时</button>` : ''}
                            <button type="button" class="cyber-btn btn-danger portfolio-open-order-mini-btn" data-order-cancel="${this.escapeHtml(order.id)}" data-i18n>撤单</button>
                           </div>`
                        : '');
                return `
                    <div class="${rowClass}" role="button" tabindex="0" data-open-order-id="${this.escapeHtml(order.id)}" data-open-order-symbol="${this.escapeHtml(sym)}" title="点击切换到 ${this.escapeHtml(sym)} K线并查看挂单价位线">
                        <div class="portfolio-open-order-head">
                            <div class="portfolio-open-order-ident">
                                <span class="portfolio-open-order-symbol">${this.escapeHtml(sym)}</span>
                                <span class="${sideBadgeClass}">${this.escapeHtml(actionLabel)}</span>
                                <span class="portfolio-open-order-badge${tifText === 'GTX' || sourceText ? ' is-maker' : ''}">${this.escapeHtml(sourceText ? `${sourceText}·${tifText}` : tifText)}</span>
                            </div>
                            <span class="portfolio-open-order-time">${this.escapeHtml(timeText)}</span>
                        </div>
                        <div class="portfolio-open-order-metrics">
                            <div class="portfolio-open-order-metric">
                                <span class="stat-label">挂单价</span>
                                <span class="stat-val">${this.escapeHtml(priceText)}</span>
                            </div>
                            <div class="portfolio-open-order-metric">
                                <span class="stat-label">已成 / 总量</span>
                                <span class="stat-val">${this.escapeHtml(`${filledText} / ${qtyText}${notionalText}`)}</span>
                            </div>
                        </div>
                        ${actionRowHtml}
                    </div>
                `;
            }).join('');
            if (listEl._openOrdersMarkup !== nextMarkup) {
                listEl.innerHTML = nextMarkup;
                QuantI18n.apply(listEl);
                listEl._openOrdersMarkup = nextMarkup;
            }
            this.updateChartOpenOrders();
        } catch (e) {
            this.setTxt('portfolio-open-orders-status', '挂单刷新失败');
        }
    }

    resetDashboardPositions(message) {
        this.dashboardPositions = null;
        for (const id of ['dash-position-count', 'dash-position-margin', 'dash-position-pnl',
            'dash-tab-count-all', 'dash-tab-count-crypto', 'dash-tab-count-equity']) this.setTxt(id, '--');
        document.getElementById('dash-position-pnl')?.style.removeProperty('color');
        QuantI18n.bind(document.getElementById('overview-pnl-caption'), '当前未平仓');
        const stale = document.getElementById('dash-positions-stale');
        if (stale) stale.hidden = true;
        const list = document.getElementById('dash-position-list');
        if (list) {
            const empty = document.createElement('div');
            empty.className = 'dashboard-empty';
            QuantI18n.bind(empty, message);
            list._dashPosMarkup = null;
            list.replaceChildren(empty);
        }
        window.UsEquityPerp?.syncDashboardCounts?.();
    }

    async loadDashboardPositionsSummary() {
        const stale = document.getElementById('dash-positions-stale');
        const data = await this.loadPositionsSnapshot().catch(() => null);
        if (!this.isLoggedIn) return;
        // 暂时取不到交易所快照时，接口也会返回空数组，不能据此清空持仓。
        if (data?.stale || !Array.isArray(data?.positions)) {
            if (!this.dashboardPositions) this.resetDashboardPositions('仓位摘要加载失败');
            else if (stale) {
                QuantI18n.bind(stale, '仓位摘要刷新失败，以下为上次成功快照。');
                stale.hidden = false;
            }
            return;
        }
        // 统一持仓已含美股。按逻辑仓位分组，同标的的不同仓位不能按代码合并。
        const all = data.positions.filter(pos => !this._recentlyClosedSymbols.has(this.posKey(pos.symbol, pos.side, pos.positionUid || pos.position_uid)));
        const groups = { all, crypto: [], equity: [] };
        for (const pos of all) groups[this.isUsEquityPosition(pos) ? 'equity' : 'crypto'].push(pos);
        this.dashboardPositions = groups;
        for (const [tab, rows] of Object.entries(groups)) this.setTxt('dash-tab-count-' + tab, String(rows.length));
        QuantI18n.bind(document.getElementById('overview-pnl-caption'),
            all.length ? '{count} 笔当前未平仓' : '当前未平仓', { count: all.length });
        if (stale) stale.hidden = true;
        this.renderDashboardPositionsSummary();
        window.UsEquityPerp?.syncDashboardCounts?.();
    }

    renderDashboardPositionsSummary() {
        const tab = window.DashboardOverview?.posTab || 'all';
        const positions = this.dashboardPositions?.[tab];
        if (!positions) return;
        const listEl = document.getElementById('dash-position-list');
        const totalMargin = positions.reduce((sum, pos) => sum + (Number(pos.openValue) || 0), 0);
        const totalPnl = positions.reduce((sum, pos) => sum + (Number(pos.unrealizedPnl) || 0), 0);

        this.setTxt('dash-position-count', String(positions.length));
        this.setTxt('dash-position-margin', `$${totalMargin.toFixed(2)}`);
        const pnlEl = document.getElementById('dash-position-pnl');
        if (pnlEl) {
            pnlEl.textContent = `${totalPnl >= 0 ? '+' : '-'}$${Math.abs(totalPnl).toFixed(2)}`;
            pnlEl.style.color = totalPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        }

        if (!listEl) return;
        if (positions.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'dashboard-empty';
            QuantI18n.bind(empty, '暂无活动仓位');
            listEl.replaceChildren(empty);
            listEl._dashPosMarkup = null;
            return;
        }

        const topPositions = [...positions]
            .sort((a, b) => Math.abs(Number(b.unrealizedPnl) || 0) - Math.abs(Number(a.unrealizedPnl) || 0))
            .slice(0, 3);
        const remainCount = Math.max(0, positions.length - topPositions.length);
        const rowsHtml = topPositions.map((pos) => {
            const pnl = Number(pos.unrealizedPnl) || 0;
            const pnlColor = pnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
            const side = String(pos.side || '').toLowerCase();
            const sideText = side === 'long' ? 'LONG' : side === 'short' ? 'SHORT' : side.toUpperCase();
            const profileTitle = this.formatPositionProfile(pos);
            const profileBadge = this.formatPositionProfileBadge(pos);
            return `
                <div class="dashboard-position-row" data-dash-symbol="${this.escapeHtml(pos.symbol || '')}">
                    <div class="dashboard-position-symbol" title="${this.escapeHtml(profileTitle)}">
                        <span class="portfolio-symbol-line dashboard-position-symbol-line">
                            <span class="dashboard-position-symbol-name">${this.escapeHtml(pos.symbol || '--')}</span>
                            <span class="position-profile-mini ${this.escapeHtml(profileBadge.className)}" aria-label="${this.escapeHtml(profileTitle)}">${this.escapeHtml(profileBadge.text)}</span>
                        </span>
                    </div>
                    <div class="dashboard-position-meta">
                        <span class="dashboard-position-tags">
                            <span class="tag ${side === 'long' ? 'long' : 'short'}">${this.escapeHtml(sideText || '--')}</span>
                        </span>
                        <span class="dashboard-position-notional">${Number(pos.leverage || 0)}x · $${Number(pos.openValue || 0).toFixed(0)}</span>
                    </div>
                    <div class="dashboard-position-pnl" style="color:${pnlColor}">${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}</div>
                </div>
            `;
        }).join('');
        const moreHtml = remainCount > 0
            ? `<div class="dashboard-position-more"><button type="button" class="cyber-btn btn-muted dashboard-position-more-btn" data-open-portfolio-all="1"></button></div>`
            : '';
        const nextMarkup = rowsHtml + moreHtml;
        if (listEl._dashPosMarkup !== nextMarkup) {
            listEl.innerHTML = nextMarkup;
            listEl._dashPosMarkup = nextMarkup;
        }
        if (remainCount > 0) {
            QuantI18n.bind(listEl.querySelector('[data-open-portfolio-all]'), '还有 {count} 个活动持仓 · 点击查看全部与管理', { count: remainCount });
        }
    }

    syncPositionOrderControl() {
        const select = document.getElementById('position-order');
        const control = document.getElementById('position-order-control');
        const badge = document.getElementById('position-order-badge');
        if (!select || !control) return;
        const val = String(select.value || '');
        const t = window.QuantI18n?.t ? (s, p) => window.QuantI18n.t(s, p) : (s) => s;
        const shortMap = {
            symbol: t('合约'),
            pnl: t('盈亏'),
            roe: t('收益'),
        };
        const fullMap = {
            '': t('默认排序'),
            symbol: t('合约排序'),
            pnl: t('盈亏优先'),
            roe: t('收益率优先'),
        };
        control.classList.toggle('is-sorted', Boolean(val));
        if (badge) badge.textContent = shortMap[val] || '';
        const fullLabel = fullMap[val] || t('默认排序');
        control.title = t('持仓排序：{label}', { label: fullLabel });
    }

    async loadPositionsData() {
        const tbody = document.getElementById('positions-body');
        if (!tbody) return;
        try {
            const data = await this.loadPositionsSnapshot();
            if (!Array.isArray(data.positions)) throw new Error('持仓响应无效');
            const allActive = data.positions.filter(pos => !this._recentlyClosedSymbols.has(this.posKey(pos.symbol, pos.side, pos.positionUid || pos.position_uid)));
            const assetFilter = this._portfolioAssetFilter || 'all';
            const filtered = assetFilter === 'all'
                ? allActive
                : allActive.filter((pos) => {
                    const isEq = this.isUsEquityPosition(pos);
                    return assetFilter === 'us_equity' ? isEq : !isEq;
                });
            const riskStates = {queued:'等待退出', closing:'退出中', reconciling:'成交待核对', blocked:'退出需核对'};
            const alerts = filtered.filter(pos => riskStates[pos.exitProgress?.state]);
            QuantI18n.bind(document.getElementById('portfolio-positions-status'), t => alerts.map(pos => pos.symbol + ' ' + t(riskStates[pos.exitProgress.state])).join(' · '));
            this.updatePortfolioPositionSummary(allActive);
            this._portfolioPositions = allActive;
            this.renderTradeChartSymbolOptions();
            if (!this._tradeChartDefaultResolved && filtered.length) {
                const symbol = this.normalizeChartSymbol(filtered[0].symbol);
                this.setTradeChartSymbolValue(symbol);
                this.tradesFilters.symbol = symbol;
                document.getElementById('trades-symbol').value = symbol;
                this.ensureTradeChartInitialized();
                this.loadTradeChart();
            }
            this._positionMetaByKey.clear();
            if (filtered.length === 0) {
                this.updateChartPosition();
                const isEqEmpty = assetFilter === 'us_equity';
                const emptyMarkup = isEqEmpty
                    ? `<tr class="portfolio-empty-row"><td colspan="6"><div class="portfolio-empty-state"><div class="portfolio-empty-copy"><strong data-i18n>当前无美股持仓</strong></div><button type="button" class="cyber-btn" data-jump-equity="1" data-i18n>前往美股永续</button></div></td></tr>`
                    : `<tr class="portfolio-empty-row"><td colspan="6"><div class="portfolio-empty-state"><div class="portfolio-empty-copy"><strong data-i18n>暂无活动持仓</strong></div><button type="button" class="cyber-btn" data-jump-quant="1" data-i18n>前往量化交易</button></div></td></tr>`;
                if (tbody._posMarkup !== emptyMarkup) {
                    tbody.innerHTML = emptyMarkup;
                    QuantI18n.apply(tbody);
                    tbody._posMarkup = emptyMarkup;
                }
                return;
            }
            const sort = document.getElementById('position-order')?.value;
            if (sort === 'symbol') filtered.sort((a,b) => String(a.symbol).localeCompare(String(b.symbol)));
            if (sort === 'pnl') filtered.sort((a,b) => Number(b.unrealizedPnl) - Number(a.unrealizedPnl));
            if (sort === 'roe') filtered.sort((a,b) => Number(this.safeRoe(b)) - Number(this.safeRoe(a)));
            const nextMarkup = filtered.map(pos => {
                const pnl = Number(pos.unrealizedPnl) || 0;
                const roe = this.safeRoe(pos); // 中文注释：使用安全计算避免 -Infinity%
                const side = String(pos.side || '').toLowerCase();
                const isLong = side === 'long';
                const pnlColor = pnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
                const exitLabel = riskStates[pos.exitProgress?.state];
                const rawSymbol = String(pos.symbol || '');
                const rawSide = String(pos.side || '');
                const rawUid = String(pos.positionUid || pos.position_uid || '');
                const btn = exitLabel
                    ? `<span class="tag portfolio-closing-tag" data-i18n data-i18n-attrs title="${this.escapeHtml(pos.exitProgress.message || '')}">${this.escapeHtml(exitLabel)}</span>`
                    : this.isLoggedIn
                    ? (this._closingSymbols.has(this.posKey(rawSymbol, rawSide, rawUid))
                        ? `<span class="tag portfolio-closing-tag" data-i18n>处理中</span>`
                        : `<button type="button" class="cyber-btn btn-danger portfolio-close-btn" data-i18n data-i18n-attrs title="平仓" data-close-position="1" data-close-symbol="${this.escapeHtml(rawSymbol)}" data-close-side="${this.escapeHtml(rawSide)}" data-close-uid="${this.escapeHtml(rawUid)}">平仓</button>`)
                    : `<span style="color:#444;" data-i18n>锁定</span>`;
                const symbol = this.escapeHtml(rawSymbol || '--');
                const sideText = this.escapeHtml(isLong ? '多' : side === 'short' ? '空' : side.toUpperCase() || '--');
                const leverage = Number(pos.leverage) || 0;
                const entryPrice = Number(pos.entryPrice) || 0;
                const currentPrice = Number(pos.currentPrice) || 0;
                const quantityText = this.formatPositionQuantity(pos.quantity);
                const profileText = this.formatPositionProfile(pos);
                const profileBadge = this.formatPositionProfileBadge(pos);
                const uidText = this.shortPositionUid(pos);
                const strategyLabel = pos.openedStrategy
                    ? (window.PositionOpsDrawer?.formatStrategyLabel ? window.PositionOpsDrawer.formatStrategyLabel(pos.openedStrategy) : pos.openedStrategy)
                    : '';
                const profileTitle = [
                    profileText,
                    strategyLabel ? `策略：${strategyLabel}` : '',
                    uidText ? `逻辑ID：${rawUid}` : ''
                ].filter(Boolean).join(' / ');
                const positionKey = this.posKey(rawSymbol, rawSide, rawUid);
                this._positionMetaByKey.set(positionKey, {
                    profileText,
                    profileTitle,
                    positionUid: rawUid,
                    shortUid: uidText,
                    exitProgress: pos.exitProgress,
                    assetClass: pos.assetClass || null,
                    equityPositionId: pos.equityPositionId || null
                });
                const manageBtn = this.isLoggedIn && !exitLabel
                    ? `<button type="button" class="cyber-btn portfolio-link-btn portfolio-manage-btn" data-manage-position="1" data-manage-key="${this.escapeHtml(positionKey)}" data-i18n data-i18n-attrs title="调整止盈止损、加减仓与过期时间">管理</button>`
                    : '';
                const jumpChartBtn = `<button type="button" class="cyber-btn btn-muted portfolio-link-btn" data-jump-kline="${this.escapeHtml(rawSymbol)}" data-i18n data-i18n-attrs title="定位该币种 K 线">K线</button>`;
                const jumpAiBtn = this.isLoggedIn ? `<button type="button" class="cyber-btn btn-muted portfolio-link-btn" data-jump-ai="${this.escapeHtml(rawSymbol)}" data-i18n data-i18n-attrs title="查看该币种 AI 决策">决策</button>` : '';
                const isExternalObs = Boolean(pos.isExternalObserveOnly || pos.source === 'exchange_manual');
                const extObsBadge = isExternalObs
                    ? `<span class="position-profile-mini" style="background:rgba(245,158,11,0.18);color:#fde19e;border:1px solid rgba(245,158,11,0.45);" data-i18n data-i18n-attrs title="交易所外部手动开仓，后台仅观测不自动干预">仅观测</span>`
                    : '';
                return `
                    <tr data-pos-symbol="${this.escapeHtml(rawSymbol)}" data-pos-key="${this.escapeHtml(positionKey)}">
                        <td class="text-cyan portfolio-symbol-cell" data-i18n-attrs data-label="合约" data-priority="primary">
                            <span class="portfolio-symbol-stack" title="${this.escapeHtml(profileTitle)}">
                                <span class="portfolio-symbol-line">
                                    <span class="portfolio-symbol-name">${symbol}</span>
                                    <span class="position-profile-mini ${this.escapeHtml(profileBadge.className)}" aria-label="${this.escapeHtml(profileTitle)}">${this.escapeHtml(profileBadge.text)}</span>
                                    ${extObsBadge}
                                </span>
                                ${uidText ? `<span class="position-uid-mini">${this.escapeHtml(uidText)}</span>` : ''}
                            </span>
                        </td>
                        <td class="portfolio-side-leverage-cell" data-i18n-attrs data-label="方向/杠杆">
                            <span class="tag ${isLong?'long':'short'}" data-i18n>${sideText}</span>
                            <span class="portfolio-cell-sub mono">${leverage}x</span>
                        </td>
                        <td class="portfolio-dual-cell mono" data-i18n-attrs data-label="入场/现价">
                            <span class="portfolio-cell-main">${entryPrice.toFixed(4)}</span>
                            <span class="portfolio-cell-sub"><span data-i18n>现</span> ${currentPrice.toFixed(4)}</span>
                        </td>
                        <td class="portfolio-dual-cell mono" data-i18n-attrs data-label="数量/盈亏">
                            <span class="portfolio-cell-main">${this.escapeHtml(quantityText)}</span>
                            <span class="portfolio-cell-sub" style="color:${pnlColor}">${pnl>0?'+':''}${pnl.toFixed(2)}</span>
                        </td>
                        <td class="mono portfolio-roe-cell" data-i18n-attrs data-label="收益率" style="color:${pnlColor}"><span class="portfolio-cell-value">${this.escapeHtml(roe)}%</span></td>
                        <td class="portfolio-action-cell" data-i18n-attrs data-label="操作"><span class="portfolio-action-group">${manageBtn}${btn}${jumpChartBtn}${jumpAiBtn}</span></td>
                    </tr>
                `;
            }).join('');
            if (tbody._posMarkup !== nextMarkup) {
                tbody.innerHTML = nextMarkup;
                QuantI18n.apply(tbody);
                tbody._posMarkup = nextMarkup;
            }
            this.updateChartPosition();
        } catch (e) {
            this._portfolioPositions = undefined;
            this.updateChartPosition();
            QuantI18n.bind(document.getElementById('portfolio-positions-status'), '当前持仓读取失败，已显示的记录可能过期。');
            if (!tbody.querySelector('[data-pos-key]')) tbody.replaceChildren();
        }
    }

    async loadTradesPage(page) {
        this.ensureTradeChartInitialized();
        const request = this._ledgerRequest = (this._ledgerRequest || 0) + 1;
        try {
            const query = this.tradesFilters.symbol ? `&symbol=${encodeURIComponent(this.tradesFilters.symbol)}` : '';
            const res = await fetch(`/api/trades?page=${page}&pageSize=${this.tradesPageSize}${query}`);
            const data = await res.json();
            if (request !== this._ledgerRequest) return;
            if (res.ok === false || !Array.isArray(data.trades)) throw new Error('交易记录读取失败');
            this.tradesPage = data.page || page;
            this.tradesTotal = Number(data.total || 0);
            this.setTxt('tradesCount', `(${this.tradesTotal})`);
            this.updateTradePager(this.tradesPage, this.tradesTotal, this.tradesPageSize);
            const tbody = document.getElementById('trades-body');
            const trades = Array.isArray(data.trades) ? data.trades : [];
            if (!this._tradeChartDefaultResolved && page === 1 && !this.tradesFilters.symbol) {
                const defaultSymbol = trades.length
                    ? this.normalizeChartSymbol(trades[0].symbol)
                    : 'BTC';
                this.setTradeChartSymbolValue(defaultSymbol);
                if (trades.length) {
                    this.tradesFilters.symbol = defaultSymbol;
                    document.getElementById('trades-symbol').value = defaultSymbol;
                }
                this._tradeChartDefaultResolved = true;
                this.loadTradeChart();
                if (trades.length) return this.loadTradesPage(1);
            }
            if (page === 1 && !this.tradeChart.loading && this._renderedChartSymbol) {
                const latest = trades.filter(t => this.normalizeChartSymbol(t.symbol) === this.tradeChart.symbol);
                const byId = new Map(this.tradeChart.trades.map(t => [String(t.id),t]));
                if (latest.some(t => JSON.stringify(byId.get(String(t.id))) !== JSON.stringify(t))) {
                    for (const trade of latest) byId.set(String(trade.id),trade);
                    this.tradeChart.trades = Array.from(byId.values()).sort((a,b) =>
                        new Date(b.timestamp) - new Date(a.timestamp)).slice(0,300);
                    this.renderTradeOverlay();
                }
            }
            if(!trades.length) { tbody.innerHTML = '<tr class="portfolio-empty-row"><td colspan="9">暂无交易记录</td></tr>'; return; }
            tbody.innerHTML = trades.map(t => {
                const type = String(t.type || '').toLowerCase();
                const side = String(t.side || '').toLowerCase();
                const pnl = Number(t.pnl) || 0;
                const price = Number(t.price) || 0;
                const fee = Number(t.fee) || 0;
                const isWin = pnl >= 0;
                const pnlClass = isWin ? 'text-green' : 'text-red';
                const pnlTxt = type === 'close' ? `<span class="${pnlClass} mono">${pnl>0?'+':''}${pnl.toFixed(2)}</span>` : '-';
                const eqBadge = t.assetClass === 'us_equity'
                    ? ' <span class="position-profile-mini equity" style="margin-left:4px;">美股</span>'
                    : '';
                const sourceBadge = this.formatTradeSourceBadge(t);
                return `
                    <tr data-trade-id="${this.escapeHtml(t.id)}" data-trade-symbol="${this.escapeHtml(t.symbol)}">
                        <td class="mono" data-label="时间" data-priority="primary" style="font-size:0.75rem;">${new Date(t.timestamp).toLocaleString(document.documentElement.lang, {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'})}<button type="button" class="cyber-btn trade-detail-toggle" aria-label="成交明细" aria-expanded="${String(t.id) === this._expandedTradeId}"></button></td>
                        <td class="trade-symbol-cell" data-label="合约" style="color:#fff;"><span class="trade-symbol-inline">${this.escapeHtml(t.symbol || '-')}${eqBadge}</span></td>
                        <td class="trade-source-cell" data-label="来源">${sourceBadge}</td>
                        <td data-label="类型" style="font-size:0.75rem; color:${type==='open'?'var(--neon-blue)':'var(--neon-yellow)'}">${this.escapeHtml(type.toUpperCase() || '-')}</td>
                        <td data-label="方向"><span style="color:${side==='long'?'var(--neon-red)':'var(--neon-green)'}">${this.escapeHtml(side.toUpperCase() || '-')}</span></td>
                        <td class="mono" data-label="价格">${this.formatChartPrice(price)}</td>
                        <td class="hide-mobile mono" data-label="数量">${this.escapeHtml(t.quantity ?? '-')}</td>
                        <td class="hide-mobile mono text-dim" data-label="手续费">${fee.toFixed(3)}</td>
                        <td data-label="盈亏">${pnlTxt}</td>
                    </tr>
                `;
            }).join('');
            tbody.querySelectorAll('tr[data-trade-id]').forEach((row) => {
                row.tabIndex = 0;
                row.classList.toggle('show-detail', row.dataset.tradeId === this._expandedTradeId);
                row.addEventListener('keydown', event => {
                    if (event.target === row && event.key === 'Enter') row.click();
                });
                row.querySelector('.trade-detail-toggle')?.addEventListener('click', event => {
                    event.stopPropagation();
                    const open = row.classList.toggle('show-detail');
                    this._expandedTradeId = open ? row.dataset.tradeId : null;
                    event.currentTarget.setAttribute('aria-expanded', String(open));
                    for (const other of tbody.querySelectorAll('tr.show-detail')) {
                        if (other === row) continue;
                        other.classList.remove('show-detail');
                        other.querySelector('.trade-detail-toggle').setAttribute('aria-expanded', 'false');
                    }
                });
                row.addEventListener('click', async () => {
                    const tradeId = row.getAttribute('data-trade-id');
                    const symbol = this.normalizeChartSymbol(row.getAttribute('data-trade-symbol'));
                    this.tradeChart.activeTradeId = tradeId;
                    const chartSymbol = document.getElementById('trade-chart-symbol');
                    if (chartSymbol && this.normalizeChartSymbol(chartSymbol.value) !== symbol) {
                        this.setTradeChartSymbolValue(symbol);
                        await this.loadTradeChart();
                        if (this.tradeChart.symbol !== symbol || this.tradeChart.loading) return;
                    }
                    this.tradeChart.activeTradeId = tradeId;
                    this.highlightTradeRow(tradeId);
                    this.focusTradeOnChart(tradeId);
                    this.renderTradeOverlay();
                    document.querySelector('.portfolio-trades-section')?.scrollIntoView({block:'nearest'});
                });
            });
            if (this.tradeChart.activeTradeId) this.highlightTradeRow(this.tradeChart.activeTradeId);
        } catch (e) {
            if (request !== this._ledgerRequest) return;
            document.getElementById('trades-body').innerHTML = '<tr class="portfolio-empty-row"><td colspan="9">交易记录读取失败</td></tr>';
            if (!this._tradeChartDefaultResolved && page === 1 && !this.tradesFilters.symbol) {
                this.setTradeChartSymbolValue('BTC');
                this.tradeChart.symbol = 'BTC';
                this._tradeChartDefaultResolved = true;
                this.loadTradeChart();
            }
        }
    }

    async loadTradeReconciliations() {
        const tbody = document.getElementById('reconciliation-body');
        if (!tbody) return;
        try {
            const res = await fetch('/api/trade-reconciliations?consistent=false&pageSize=20');
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error('对账记录读取失败');

            const summary = data.summary || {};
            const total = Number(summary.total || 0);
            const inconsistent = Number(summary.inconsistent || 0);
            const hasRecords = total > 0;
            this.setTxt('reconciliation-total', String(total));
            this.setTxt('reconciliation-consistent', String(summary.consistent || 0));
            this.setTxt('reconciliation-inconsistent', String(inconsistent));
            const summaryLabel = inconsistent > 0 ? `异常 ${inconsistent} 笔` : hasRecords ? '一致' : '暂无记录';
            this.setPortfolioSummaryValue('portfolio-summary-reconciliation', summaryLabel, inconsistent > 0 ? 'danger' : hasRecords ? 'ok' : 'muted');

            const badge = document.getElementById('reconciliation-status-badge');
            if (badge) {
                badge.textContent = inconsistent > 0 ? '发现异常' : summaryLabel;
                badge.classList.toggle('reconciliation-ok', inconsistent === 0 && hasRecords);
                badge.classList.toggle('reconciliation-alert', inconsistent > 0);
            }

            const records = data.records || [];
            if (!records.length) {
                tbody.innerHTML = hasRecords
                    ? '<tr class="portfolio-empty-row"><td colspan="8">暂无对账异常</td></tr>'
                    : '<tr class="portfolio-empty-row"><td colspan="8">暂无对账记录</td></tr>';
                return;
            }

            tbody.innerHTML = records.map((row) => {
                const orderId = this.escapeHtml(row.orderId || '-');
                const exchangePos = `${this.escapeHtml(row.exchangePositionStatus || '-')} / ${Number(row.exchangePositionSize || 0)}`;
                const localPos = `${this.escapeHtml(row.localPositionStatus || '-')} / ${Number(row.localPositionSize || 0)}`;
                const trigger = row.details?.trigger ? ` · ${this.escapeHtml(row.details.trigger)}` : '';
                return `
                    <tr>
                        <td class="mono" data-label="时间" data-priority="primary" style="font-size:0.75rem;">${new Date(row.createdAt).toLocaleString(document.documentElement.lang, {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'})}</td>
                        <td class="text-cyan" data-label="合约">${this.escapeHtml(row.symbol || '-')}</td>
                        <td class="mono" data-label="订单" title="${orderId}">${orderId}</td>
                        <td data-label="类型">${this.escapeHtml(row.type || '-')}${trigger}</td>
                        <td data-label="交易所订单">${this.escapeHtml(row.exchangeOrderStatus || '-')}</td>
                        <td class="mono" data-label="交易所仓位">${exchangePos}</td>
                        <td class="mono" data-label="本地仓位">${localPos}</td>
                        <td data-label="状态"><span class="tag reconciliation-alert">异常</span></td>
                    </tr>
                `;
            }).join('');
        } catch (e) {
            this.setPortfolioSummaryValue('portfolio-summary-reconciliation', '读取失败', 'danger');
            const badge = document.getElementById('reconciliation-status-badge');
            if (badge) {
                badge.textContent = '读取失败';
                badge.classList.remove('reconciliation-ok');
                badge.classList.add('reconciliation-alert');
            }
            tbody.innerHTML = '<tr class="portfolio-empty-row"><td colspan="8" style="color:var(--neon-red);">对账记录加载失败</td></tr>';
        }
    }

    async loadStartupTradeStateCheck(refresh = false) {
        const statusEl = document.getElementById('startup-check-status');
        const detailEl = document.getElementById('startup-check-details');
        if (!statusEl || !detailEl) return;
        try {
            const res = await fetch(`/api/trade-state-check${refresh ? '?refresh=true' : ''}`);
            const data = await res.json();
            if (!data.success || !data.result) {
                statusEl.textContent = '未检查';
                statusEl.style.color = 'var(--text-dim)';
                detailEl.textContent = '暂无启动自检结果';
                this.setPortfolioSummaryValue('portfolio-summary-check', '未检查', 'muted');
                return;
            }

            const result = data.result;
            const issues = Array.isArray(result.issues) ? result.issues : [];
            statusEl.textContent = result.ok ? '通过' : `${issues.length}项异常`;
            statusEl.style.color = result.ok ? 'var(--neon-green)' : 'var(--neon-red)';

            const checkedAt = result.checkedAt ? new Date(result.checkedAt).toLocaleString(document.documentElement.lang, {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'}) : '--';
            if (result.ok) {
                detailEl.textContent = `最近检查 ${checkedAt}，交易所持仓 ${result.exchangeOpenPositions || 0}，本地持仓 ${result.localOpenPositions || 0}`;
                this.setPortfolioSummaryValue('portfolio-summary-check', checkedAt, 'ok');
                return;
            }

            const firstIssue = issues[0];
            const issueText = firstIssue ? `${firstIssue.symbol || '-'} ${firstIssue.message || firstIssue.type}` : '存在未明细异常';
            detailEl.textContent = `最近检查 ${checkedAt}，${issueText}`;
            this.setPortfolioSummaryValue('portfolio-summary-check', `${checkedAt} · ${issues.length}项异常`, 'danger');
        } catch (e) {
            statusEl.textContent = '读取失败';
            statusEl.style.color = 'var(--neon-red)';
            detailEl.textContent = '启动自检状态读取失败';
            this.setPortfolioSummaryValue('portfolio-summary-check', '读取失败', 'danger');
        }
    }

    legacyRecordLabel(log) {
        return Number(log.iteration) > 0 ? window.QuantI18n.t('传统 AI 决策') + ' #' + log.iteration
            : window.QuantI18n.t('旧版决策与审计');
    }

    renderLatestLog(log) {
        const time = new Date(log.timestamp).toLocaleTimeString(document.documentElement.lang);
        this.setTxt('decision-meta-simple', log.portfolio ? time : this.legacyRecordLabel(log) + ' // ' + time);
        const content = document.getElementById('decision-content');
        if (!content) return;
        let markup;
        if (log.portfolio) markup = this.renderPortfolioDecision(log);
        else {
            const actions = this.parseActionList(log.actionsTaken);
            markup = this.renderDecisionPanel(log, actions, this.buildDecisionViewModel(log, actions));
        }
        if (content._decisionMarkup !== markup) {
            content.innerHTML = markup;
            content._decisionMarkup = markup;
            window.QuantI18n.apply(content);
        }
    }

    async loadLogsData() {
        try {
            const token = this.isLoggedIn ? sessionStorage.getItem('auth_token') : null;
            const scope = token ? 'member-' + (this._decisionSession || 0) : 'guest';
            const data = await this.fetchJsonOnce('logs-latest-' + scope, '/api/logs?limit=1', {
                timeoutMs: 10000,
                cacheMs: 5000,
                fetchOptions: token ? {headers: {Authorization: 'Bearer ' + token}} : {}
            });
            if (token !== (this.isLoggedIn ? sessionStorage.getItem('auth_token') : null)) return;
            if(data.logs && data.logs.length > 0) {
                const log = data.logs[0];
                this.latestDecisionLog = log;
                this.renderLatestLog(log);
            } else {
                const content = document.getElementById('decision-content');
                this.latestDecisionLog = null;
                this.setTxt('decision-meta-simple', '—');
                if (content) {
                    content.innerHTML = '<div class="decision-empty-state">暂无新的决策内容。</div>';
                    content._decisionMarkup = null;
                }
            }
        } catch (e) {
            const content = document.getElementById('decision-content');
            if (content && !content._decisionMarkup) {
                content.innerHTML = '<div class="decision-empty-state">最新决策读取失败，将在下次轮询重试。</div>';
            }
        }
    }

    parseActionList(actionsTaken) {
        if (!actionsTaken) return [];
        try {
            const actions = typeof actionsTaken === 'string' ? JSON.parse(actionsTaken) : actionsTaken;
            if (Array.isArray(actions)) return actions;
            const plain = this.asPlainObject(actions);
            return plain.action || plain.toolName ? [actions] : [];
        } catch {
            return [];
        }
    }

    normalizeDecisionSymbol(symbol) {
        const normalized = String(symbol || '').toUpperCase().replace(/[_-]?USDT$/i, '').replace(/[^A-Z0-9]/g, '');
        return normalized && normalized !== 'USDT' ? normalized : '';
    }

    collectDecisionEntryTrades(log) {
        return this.collectDecisionPriceRefs(log, []);
    }

    collectDecisionPriceRefs(log, actions = []) {
        const refs = [];
        const seen = new Set();
        const addRef = (item) => {
            const symbol = this.normalizeDecisionSymbol(item.symbol);
            const price = Number(item.price);
            const side = this.normalizeDecisionSide(item.side);
            const priceKind = item.priceKind || '关联价';
            if (!symbol && !(Number.isFinite(price) && price > 0)) return;
            const key = `${symbol || '-'}|${side || '-'}|${priceKind}|${Number.isFinite(price) && price > 0 ? price.toFixed(8) : '-'}`;
            if (seen.has(key)) return;
            seen.add(key);
            refs.push({
                symbol,
                side,
                price: Number.isFinite(price) && price > 0 ? price : null,
                priceKind,
                source: item.source || '',
                grade: item.grade || '',
                score: Number(item.score),
                signalLabel: item.signalLabel || '',
            });
        };

        const signal = this.asPlainObject(log?.signalContext);
        const symbol = this.normalizeDecisionSymbol(signal.symbol);
        const price = Number(signal.triggerPrice);
        addRef({
            symbol,
            side: String(signal.direction || '').toLowerCase(),
            price: Number.isFinite(price) && price > 0 ? price : null,
            priceKind: '触发价',
            source: signal.triggerPriceSource || '',
            grade: signal.grade || '',
            score: Number(signal.score),
            signalLabel: signal.reason || signal.source || '',
        });

        for (const action of actions || []) {
            const input = this.asPlainObject(action?.input);
            const output = this.asPlainObject(this.unwrapActionOutput(action?.output));
            const actionText = [
                action?.toolName,
                action?.action,
                action?.type,
                action?.reason,
                input.reason,
                input.action,
                output.reason,
                output.action,
                output.message,
                output.decision,
            ].filter(Boolean).join(' ');
            const actionSymbol = this.firstDecisionSymbol([
                action?.symbol,
                input.symbol,
                input.contract,
                output.symbol,
                output.contract,
                this.extractDecisionSymbolFromText(actionText),
            ]);
            const actionSide = this.normalizeDecisionSide(action?.side || input.side || input.direction || output.side || output.direction || actionText);
            const actionPrice = this.findDecisionNumber([action, input, output], [
                'triggerPrice',
                'executionPrice',
                'executedPrice',
                'filledPrice',
                'fillPrice',
                'averagePrice',
                'avgPrice',
                'closePrice',
                'exitPrice',
                'currentPrice',
                'current_price',
                'lastPrice',
                'last',
                'markPrice',
                'price',
            ]);
            addRef({
                symbol: actionSymbol,
                side: actionSide,
                price: actionPrice,
                priceKind: this.inferDecisionPriceKind(actionText),
                source: action?.toolName || '',
                signalLabel: this.inferDecisionSignalLabel(actionText),
            });
        }

        for (const item of this.collectDecisionTextPriceRefs(log?.decision || '')) {
            addRef(item);
        }
        for (const item of this.collectDecisionTextSignalRefs(log?.decision || '')) {
            addRef(item);
        }
        return refs.slice(0, 4);
    }

    normalizeDecisionSide(value) {
        const text = String(value || '').toLowerCase();
        if (/\blong\b|\bup\b|做多|多头|开多|向上|上涨/.test(text)) return 'long';
        if (/\bshort\b|\bdown\b|做空|空头|开空|向下|下跌/.test(text)) return 'short';
        if (/\bbuy\b|买入|增配/.test(text)) return 'buy';
        if (/\bsell\b|卖出|减仓|平仓/.test(text)) return 'sell';
        return '';
    }

    firstDecisionSymbol(values) {
        for (const value of values) {
            const symbol = this.normalizeDecisionSymbol(value);
            if (symbol) return symbol;
        }
        return '';
    }

    findDecisionNumber(values, keys, depth = 0) {
        if (depth > 3) return null;
        for (const value of values || []) {
            if (value === null || value === undefined) continue;
            if (Array.isArray(value)) {
                const nested = this.findDecisionNumber(value, keys, depth + 1);
                if (nested !== null) return nested;
                continue;
            }
            if (typeof value !== 'object') continue;
            for (const key of keys) {
                if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
                const n = Number(value[key]);
                if (Number.isFinite(n) && n > 0) return n;
            }
            const nestedValues = Object.values(value).filter((item) => item && typeof item === 'object');
            const nested = this.findDecisionNumber(nestedValues, keys, depth + 1);
            if (nested !== null) return nested;
        }
        return null;
    }

    extractDecisionSymbolFromText(text) {
        const ignoreSymbols = new Set(['USDT', 'SYSTEM', 'IDLE', 'RSI', 'LLM', 'AI', 'LONG', 'SHORT', 'TRUE', 'FALSE']);
        const matches = String(text || '').match(/\b[A-Z0-9]{2,12}(?:_USDT)?\b/g) || [];
        for (const item of matches) {
            const symbol = this.normalizeDecisionSymbol(item);
            if (symbol && !ignoreSymbols.has(symbol)) return symbol;
        }
        return '';
    }

    inferDecisionPriceKind(text) {
        const lower = String(text || '').toLowerCase();
        if (/减仓|partial_close|\breduce\b/.test(lower)) return '减仓价';
        if (/平仓|closeposition|close_position|force_close|close_long|close_short|stop_loss|take_profit|止损|止盈/.test(lower)) return '平仓价';
        if (/openposition|open_position|enter_long|enter_short|开仓|入场|买入/.test(lower)) return '入场价';
        if (/signal|trigger|触发|扫描/.test(lower)) return '触发价';
        return '关联价';
    }

    inferDecisionSignalLabel(text) {
        const raw = String(text || '');
        const bracket = raw.match(/【([^】]{1,18})】/);
        if (bracket?.[1] && !/复盘|思考|分析|总结|观察/.test(bracket[1])) return bracket[1].trim();
        const lower = raw.toLowerCase();
        if (/减仓|partial_close|\breduce\b/.test(lower)) return '主动减仓';
        if (/平仓|closeposition|close_position|force_close|close_long|close_short/.test(lower)) return '平仓处理';
        if (/signal|trigger|触发|扫描/.test(lower)) return '信号触发';
        if (/openposition|open_position|enter_long|enter_short|开仓/.test(lower)) return '开仓信号';
        return '';
    }

    collectDecisionTextPriceRefs(decisionText) {
        const refs = [];
        const chunks = String(decisionText || '')
            .split(/[\n。；;]/)
            .map((item) => item.trim())
            .filter(Boolean);
        const pricePattern = /(?:触发价|执行价|平仓价|减仓价|入场价|当前价|价格|价|price)\s*[：:=]\s*\$?([0-9]+(?:\.[0-9]+)?)/i;
        const scorePattern = /(?:趋势分数|评分|score)\s*[：:=]\s*([0-9]+(?:\.[0-9]+)?)/i;
        for (const chunk of chunks) {
            const priceMatch = chunk.match(pricePattern);
            if (!priceMatch) continue;
            const symbol = this.extractDecisionSymbolFromText(chunk);
            const price = Number(priceMatch[1]);
            const scoreMatch = chunk.match(scorePattern);
            refs.push({
                symbol,
                side: this.normalizeDecisionSide(chunk),
                price,
                priceKind: this.inferDecisionPriceKind(chunk),
                source: 'decision_text',
                score: scoreMatch ? Number(scoreMatch[1]) : NaN,
                signalLabel: this.inferDecisionSignalLabel(chunk),
            });
        }
        return refs;
    }

    collectDecisionTextSignalRefs(decisionText) {
        const refs = [];
        const chunks = String(decisionText || '')
            .split(/[\n。；;]/)
            .map((item) => item.trim())
            .filter(Boolean);
        for (const chunk of chunks) {
            if (!/信号触发|扫描|trigger|signal/i.test(chunk)) continue;
            const symbol = this.extractDecisionSymbolFromText(chunk);
            if (!symbol) continue;
            refs.push({
                symbol,
                side: this.normalizeDecisionSide(chunk),
                price: null,
                priceKind: '触发价',
                source: 'decision_text',
                signalLabel: this.inferDecisionSignalLabel(chunk) || '信号触发',
            });
        }
        return refs;
    }

    formatDecisionEntryText(entry) {
        const sideMap = { long: '多', short: '空', buy: '多', sell: '空' };
        const sideText = sideMap[String(entry?.side || '').toLowerCase()] || '';
        const price = Number(entry?.price);
        const priceText = Number.isFinite(price) && price > 0 ? `${entry.priceKind || '入场价'} ${this.formatChartPrice(price)}` : '';
        return [entry?.symbol, sideText, priceText].filter(Boolean).join(' ');
    }

    // 中文注释：决策页使用短中文标签，避免英文来源码撑宽卡片。
    formatDecisionSignalLabel(label) {
        const text = String(label || '').trim();
        if (!text) return '';
        const labelMap = {
            full_position_reconciliation: '持仓复核',
            trade_reconciliation_auto_repair: '成交复核',
            scanner_signal: '扫描信号',
            scanner_direct_open: '扫描直开',
            'scanner:direct_open_candidate': '扫描直开',
            'scanner:scalp_quant_signal': '短线量化',
            scanner_scalp_quant_signal: '短线量化',
            scanner_scalp_quant: '短线量化',
            signal_bridge: '信号桥',
            signal_trigger: '信号触发',
            decision_text: '决策文本'
        };
        return labelMap[text] || text.replace(/_/g, ' ');
    }

    formatDecisionSignalText(view) {
        const entry = view?.entryTrades?.[0] || {};
        const grade = String(entry.grade || '').toUpperCase();
        const score = Number(entry.score);
        return [
            entry.signalLabel ? this.formatDecisionSignalLabel(entry.signalLabel) : '',
            grade ? `${grade}级` : '',
            Number.isFinite(score) ? `${score.toFixed(1)}分` : ''
        ].filter(Boolean).join(' / ') || '--';
    }

    formatDecisionPriceMetric(view, options = {}) {
        const entries = Array.isArray(view?.entryTrades) ? view.entryTrades : [];
        const pricedEntries = entries.filter((entry) => {
            const price = Number(entry.price);
            return Number.isFinite(price) && price > 0;
        });
        const hasExecutionPrice = pricedEntries.some((entry) => entry.priceKind && entry.priceKind !== '触发价');
        const parts = pricedEntries
            .map((entry) => [entry.symbol, entry.priceKind, this.formatChartPrice(Number(entry.price))].filter(Boolean).join(' '))
            .filter(Boolean);
        return {
            label: hasExecutionPrice ? '触发/执行价' : '触发价',
            text: parts.length ? parts.join(' / ') : '--',
            html: this.renderDecisionPriceMetricHtml(pricedEntries, options),
        };
    }

    renderDecisionPriceMetricHtml(entries, options = {}) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return '<span class="decision-muted-value">--</span>';
        }
        const maxItems = Number.isFinite(Number(options.maxItems)) ? Number(options.maxItems) : 4;
        const visible = entries.slice(0, Math.max(1, maxItems));
        const hiddenCount = Math.max(0, entries.length - visible.length);
        const rows = visible.map((entry) => {
            const symbol = this.escapeHtml(entry.symbol || '--');
            const kind = this.escapeHtml(entry.priceKind || '价格');
            const price = this.escapeHtml(this.formatChartPrice(Number(entry.price)));
            return `
                <span class="decision-price-item">
                    <span class="decision-price-symbol">${symbol}</span>
                    <span class="decision-price-detail">
                        <span class="decision-price-kind">${kind}</span>
                        <span class="decision-price-amount">${price}</span>
                    </span>
                </span>
            `;
        }).join('');
        const more = hiddenCount > 0 ? `<span class="decision-price-more">+${hiddenCount} 条</span>` : '';
        return `<span class="decision-price-stack">${rows}${more}</span>`;
    }

    buildDecisionViewModel(log, actions) {
        const rawDecision = this.getDecisionDisplayText(log?.decision);
        const rawText = `${rawDecision}\n${JSON.stringify(actions || [])}`;
        const lowerText = rawText.toLowerCase();
        const hasError = actions.some((action) => action?.isError) || Number(log?.actionErrors || 0) > 0;
        const actionNames = actions.map((action) => {
            const output = this.asPlainObject(this.unwrapActionOutput(action?.output));
            return [
                action?.toolName,
                action?.action,
                action?.type,
                action?.reason,
                output.action,
                output.decision
            ].filter(Boolean).join(' ').toLowerCase();
        });
        // 中文注释：判定主动作时优先使用工具调用，避免“止盈/止损规则”误判成真实平仓。
        const hasOpenAction = actionNames.some((name) => /openposition|scannersignaldirectopen|open_position|enter_long|enter_short|\badd\b/.test(name));
        const hasCloseAction = actionNames.some((name) => /closeposition|emergencystoploss|close_position|force_close|partial_close|close_long|close_short|\breduce\b/.test(name));
        const hasRiskConfigAction = actionNames.some((name) => /autosetdynamicriskrules|setstoplossrules|setpartialtakeprofitrules|settrailingstoprules|createpricealerttask|createindicatoralerttask/.test(name));
        const blockedByTool = actions.some((action) => {
            const name = String(action?.toolName || '').toLowerCase();
            const output = this.asPlainObject(this.unwrapActionOutput(action?.output));
            return name === 'checkopeneligibility' && output.allowed === false;
        });
        const isFundingAlert =
            String(log?.signalContext?.trigger || '').toLowerCase() === 'funding_rate_alert' ||
            /资金费率复盘提醒|funding_rate_alert|funding_rate_critical/.test(lowerText) ||
            actionNames.some((name) => /funding_rate_critical|ai_review_requested/.test(name));
        let verdict = '观望';
        let tone = 'neutral';
        if (isFundingAlert) {
            verdict = '资金费率提醒';
            tone = 'warn';
        } else if (hasError) {
            verdict = '工具异常';
            tone = 'danger';
        } else if (hasOpenAction) {
            verdict = /加仓|已有.*持仓|原有.*新增|动态加仓|pyramid/.test(lowerText) ? '加仓执行' : '开仓执行';
            tone = 'success';
        } else if (hasCloseAction) {
            verdict = /减仓|partial_close|\breduce\b/.test(lowerText) ? '减仓处理' : '平仓处理';
            tone = 'danger';
        } else if (blockedByTool || /拒绝开仓|禁止开仓|不允许开仓|blocker|blocked|pre_llm_open_gate|风控未通过/.test(lowerText)) {
            verdict = '拒绝开仓';
            tone = 'warn';
        } else if (hasRiskConfigAction) {
            verdict = '风控配置';
            tone = 'info';
        } else if (/openposition|开仓|做多|做空|scannerautoaidecision|directopen/.test(lowerText)) {
            verdict = /加仓|已有.*持仓|原有.*新增|动态加仓/.test(lowerText) ? '加仓计划' : '开仓计划';
            tone = 'success';
        } else if (/signal|扫描|scanner/.test(lowerText)) {
            verdict = '信号复核';
            tone = 'info';
        }

        const symbolSet = new Set();
        const sideSet = new Set();
        const entryTrades = this.collectDecisionPriceRefs(log, actions);
        for (const entry of entryTrades) {
            if (entry.symbol) symbolSet.add(entry.symbol);
            if (entry.side) sideSet.add(entry.side);
        }
        for (const action of actions) {
            const input = this.asPlainObject(action?.input);
            const output = this.asPlainObject(this.unwrapActionOutput(action?.output));
            [action?.symbol, input.symbol, input.contract, output.symbol, output.contract].forEach((value) => {
                const symbol = String(value || '').replace('_USDT', '').toUpperCase();
                if (/^(?=.*[A-Z])[A-Z0-9]{2,12}$/.test(symbol)) symbolSet.add(symbol);
            });
            [action?.side, input.side, output.side, output.direction].forEach((value) => {
                const side = String(value || '').toLowerCase();
                if (['long', 'short', 'buy', 'sell'].includes(side)) sideSet.add(side);
            });
        }
        if (symbolSet.size === 0) {
            const textSymbols = rawDecision.match(/\b[A-Z0-9]{2,12}(?:_USDT)?\b/g) || [];
            const ignoreSymbols = new Set(['USDT', 'SYSTEM', 'IDLE', 'RSI', 'LLM', 'AI', 'PROT', 'HARD', 'SOFT', 'LONG', 'SHORT']);
            for (const item of textSymbols) {
                const symbol = item.replace('_USDT', '').toUpperCase();
                if (!ignoreSymbols.has(symbol) && /[A-Z]/.test(symbol)) symbolSet.add(symbol);
            }
        }
        const excerpt = this.buildDecisionExcerpt(rawDecision);
        return {
            verdict,
            tone,
            excerpt,
            symbols: Array.from(symbolSet).slice(0, 4),
            sides: Array.from(sideSet).slice(0, 2),
            entryTrades,
            actionCount: actions.length,
            actionErrors: actions.filter((action) => action?.isError).length,
        };
    }

    buildDecisionExcerpt(decision) {
        const text = this.getDecisionDisplayText(decision)
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/[#>*_`[\]()]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!text) return '暂无新的 AI 决策内容。';
        return text.length > 280 ? `${text.slice(0, 280)}...` : text;
    }

    renderDecisionPanel(log, actions, view, options = {}) {
        const actionToneClass = view.actionErrors > 0 ? 'danger' : view.actionCount > 0 ? 'success' : 'neutral';
        const symbols = view.symbols.length ? view.symbols.join(' / ') : '--';
        const sides = view.sides.length ? view.sides.map((side) => side.toUpperCase()).join(' / ') : '--';
        const entrySummary = view.entryTrades?.length ? view.entryTrades.map((entry) => this.formatDecisionEntryText(entry)).filter(Boolean).join(' / ') : '';
        const isDetail = options.variant === 'detail';
        const priceMetric = this.formatDecisionPriceMetric(view, { maxItems: isDetail ? 4 : 4 });
        const signalText = this.formatDecisionSignalText(view);
        const fullDecision = this.formatDecisionAuditNotices(log) + this.renderMarkdown(this.getDecisionDisplayText(log.decision));
        const actionsHtml = this.formatActionsTaken(actions, isDetail ? { showTitle: false } : {});
        const eyebrow = options.eyebrow || '最新判断';
        if (isDetail) {
            return this.renderDecisionDetailPanel({
                log,
                view,
                actionToneClass,
                symbols,
                sides,
                entrySummary,
                priceMetric,
                signalText,
                fullDecision,
                actionsHtml,
                eyebrow,
            });
        }
        return this.renderDecisionHomePanel({
            log,
            view,
            actionToneClass,
            symbols,
            sides,
            entrySummary,
            priceMetric,
            signalText,
            fullDecision,
            actionsHtml,
            eyebrow,
        });
    }

    renderDecisionHomePanel({ log, view, actionToneClass, symbols, sides }) {
        return `
            <div class="decision-home-summary">
                <div class="decision-home-heading">
                    <strong class="decision-verdict is-${view.tone}">${this.escapeHtml(view.verdict)}</strong>
                    <span class="decision-home-result is-${actionToneClass}">${view.actionCount} 个动作${view.actionErrors ? ` · ${view.actionErrors} 个失败` : ''}</span>
                </div>
                <div class="decision-home-context">
                    <span>标的 <strong>${this.escapeHtml(symbols)}</strong></span>
                    <span>方向 <strong>${this.escapeHtml(sides)}</strong></span>
                </div>
                ${this.formatDecisionAuditNotices(log)}
                <p class="decision-home-excerpt" translate="no">${this.escapeHtml(view.excerpt || '暂无决策摘要')}</p>
                <div class="decision-home-footer">
                    <span>完整分析与执行记录</span>
                    <button type="button" class="cyber-btn" data-open-latest-decision aria-haspopup="dialog">查看详情</button>
                </div>
            </div>
        `;
    }

    renderDecisionDetailPanel({
        log,
        view,
        actionToneClass,
        symbols,
        sides,
        priceMetric,
        signalText,
        fullDecision,
        actionsHtml,
        eyebrow,
    }) {
        const time = new Date(log.timestamp);
        const fullTimeText = Number.isFinite(time.getTime()) ? time.toLocaleString() : '--';
        const facts = [
            ['标的', symbols, 'is-mono'],
            ['方向', sides, 'is-mono'],
            signalText !== '--' ? ['信号', signalText, ''] : null,
        ].filter(Boolean).map(([label, value, cls]) => `
            <div class="decision-detail-fact">
                <dt>${label}</dt>
                <dd class="${cls}">${this.escapeHtml(value)}</dd>
            </div>
        `).join('');
        const actionCountText = `${view.actionCount} 步${view.actionErrors ? ` · ${view.actionErrors} 失败` : ''}`;
        const hasActions = view.actionCount > 0;
        const hasPrice = priceMetric.text !== '--';
        return `
            <div class="decision-dashboard is-detail">
                <header class="decision-detail-hero is-${view.tone}">
                    <div class="decision-detail-hero-top">
                        <span>${this.escapeHtml(eyebrow)} · ${this.escapeHtml(fullTimeText)}</span>
                        <span class="decision-history-iteration">${this.escapeHtml(this.legacyRecordLabel(log))}</span>
                    </div>
                    <div class="decision-detail-hero-main">
                        <strong class="decision-verdict decision-detail-verdict is-${view.tone}">${this.escapeHtml(view.verdict)}</strong>
                        <dl class="decision-detail-facts">
                            ${facts}
                            <div class="decision-detail-fact">
                                <dt>工具动作</dt>
                                <dd class="is-${actionToneClass}">
                                    ${hasActions
                                        ? `<button type="button" class="decision-actions-jump is-${actionToneClass}" data-toggle-decision-actions aria-label="展开或收起执行动作">${this.escapeHtml(actionCountText)} <span class="decision-actions-jump-hint">查看</span></button>`
                                        : this.escapeHtml(actionCountText)}
                                </dd>
                            </div>
                        </dl>
                    </div>
                    ${hasPrice ? `
                        <div class="decision-detail-prices">
                            <span class="decision-detail-prices-label">${this.escapeHtml(priceMetric.label)}</span>
                            ${priceMetric.html}
                        </div>
                    ` : ''}
                </header>

                <div class="decision-detail-layout">
                    <section class="decision-detail-reading" aria-label="完整决策">
                        <div class="decision-detail-section-head">
                            <h4>完整决策</h4>
                            ${hasActions
                                ? `<button type="button" class="decision-actions-inline-btn is-${actionToneClass}" data-toggle-decision-actions>执行步骤 (${this.escapeHtml(actionCountText)}) ▾</button>`
                                : ''}
                        </div>
                        <div class="decision-markdown decision-detail-markdown">${fullDecision}</div>
                    </section>
                    <details class="decision-detail-actions" data-decision-actions aria-label="执行动作">
                        <summary class="decision-detail-actions-summary">
                            <span class="decision-detail-actions-title">
                                <span class="decision-detail-actions-heading">执行动作</span>
                                <span class="decision-detail-actions-count is-${actionToneClass}">${this.escapeHtml(actionCountText)}</span>
                            </span>
                            <span class="decision-detail-actions-toggle">
                                <span class="when-closed">展开步骤</span>
                                <span class="when-open">收起步骤</span>
                                <span class="decision-detail-actions-chevron" aria-hidden="true">▸</span>
                            </span>
                        </summary>
                        <div class="decision-detail-actions-body">
                            ${actionsHtml || '<div class="action-empty">暂无工具动作</div>'}
                        </div>
                    </details>
                </div>
            </div>
        `;
    }

    applyDecisionSearch() {
        const input = document.getElementById('decisions-search');
        this.decisionFilters.q = input ? input.value.trim() : '';
        this.decisionsPage = 1;
        this.loadDecisionsHistory();
    }

    async loadDecisionsHistory() {
        const container = document.getElementById('decisions-list');
        if (!container) return;
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            container.innerHTML = '<div class="decision-empty-state">请登录后查看 AI 决策记录</div>';
            return;
        }
        const q = this.decisionFilters?.q || '';
        const params = new URLSearchParams({
            page: String(this.decisionsPage),
            pageSize: String(this.decisionsPageSize)
        });
        if (q) params.set('q', q);
        try {
            container.innerHTML = '<div class="decision-empty-state">正在加载 AI 决策记录</div>';
            const res = await fetch(`/api/logs?${params.toString()}`, { headers: { 'Authorization': `Bearer ${token}` } });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!res.ok || !Array.isArray(data.logs)) throw new Error('AI 决策记录响应无效');
            const total = Number(data.total || 0);
            const pageSize = Number(data.pageSize || this.decisionsPageSize || 10);
            const totalPages = Math.max(1, Math.ceil(total / pageSize));
            this.decisionsPage = Math.min(Number(data.page || this.decisionsPage), totalPages);
            this.decisionsCache = data.logs; // 中文注释：缓存用于弹窗或右栏详情显示完整内容
            this.updateDecisionHistoryMeta(total, totalPages, pageSize);
            if (window.AiDecisionWorkbench?.onLogsLoaded) {
                window.AiDecisionWorkbench.onLogsLoaded({
                    logs: data.logs,
                    total,
                    page: this.decisionsPage,
                    pageSize,
                    totalPages,
                    q,
                });
                return;
            }
            if (data.logs.length === 0) {
                container.innerHTML = '<div class="decision-empty-state">暂无匹配的 AI 决策记录</div>';
                return;
            }
            container.innerHTML = data.logs.map((log, i) => this.renderDecisionHistoryCard(log, i)).join('');
            container.querySelectorAll('.decision-history-card').forEach((card) => {
                card.addEventListener('click', () => this.openDecisionByIndex(Number(card.getAttribute('data-index'))));
                card.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        this.openDecisionByIndex(Number(card.getAttribute('data-index')));
                    }
                });
            });
        } catch {
            container.innerHTML = '<div class="decision-empty-state is-error">AI 决策记录加载失败</div>';
        }
    }

    updateDecisionHistoryMeta(total, totalPages, pageSize) {
        this.setTxt('decisions-total', String(total));
        this.setTxt('decisions-page-size', String(pageSize));
        this.setTxt('decisions-page-info', `${this.decisionsPage} / ${totalPages}`);
        this.setTxt('decisions-last-refresh', new Date().toLocaleTimeString());
        const prev = document.getElementById('decisions-prev');
        const next = document.getElementById('decisions-next');
        if (prev) prev.disabled = this.decisionsPage <= 1;
        if (next) next.disabled = this.decisionsPage >= totalPages;
    }

    formatPortfolioDecisionStatus(status) {
        const key = String(status || '').trim().toLowerCase();
        const map = {
            reviewed: '已复核',
            settled: '已成交',
            filled: '已成交',
            partially_filled: '部分成交',
            cancelled: '已撤单',
            canceled: '已撤单',
            rejected: '已拦截',
            blocked: '已阻断',
            expired: '已过期',
            pending: '挂单中',
            open: '挂单中',
            resting: '挂单中',
            waiting: '等待重评',
            wait: '等待重评',
            shadow: '影子观察',
            failed: '执行异常',
            error: '执行异常',
            abstained: '保持观望',
            hold: '保持观望',
            released: '已释放',
            uncertain: '待核验',
            check_required: '待核验',
        };
        const t = (k) => (window.QuantI18n?.t ? window.QuantI18n.t(k) : k);
        return map[key] ? t(map[key]) : (status || '—');
    }

    formatPortfolioDecisionReason(reason) {
        if (!reason) return '';
        const raw = String(reason).trim();
        const key = raw.toLowerCase();
        const t = (k) => (window.QuantI18n?.t ? window.QuantI18n.t(k) : k);
        const exact = {
            protected: '已设原生止损保护',
            unprotected: '未检测到保护单',
            no_action: '本轮无调仓动作',
            hold: '维持现有持仓',
            keep: '维持现有持仓',
            cash: '暂无高把握机会，保留现金',
            abstained: '保持观望',
            cancelled: '委托已撤销',
            canceled: '委托已撤销',
            expired: '挂单超时过期',
            rejected: '未通过风控准入',
            blocked: '触发风控拦截',
            filled: '委托已成交',
            settled: '委托已结算',
            resting: '已提交限价挂单',
            reviewed: '已完成复核',
            session_closed: '当前时段休市',
            pre_weekend_guard: '周五尾盘防跳空',
            deterministic: '规则引擎',
        };
        const mapped = window.PortfolioAuditBridge?.label(key);
        if (mapped && mapped !== key) return mapped;
        if (exact[key]) return t(exact[key]);
        return raw.replace(/\b(session_closed|pre_weekend_guard|protected|unprotected|deterministic|cancelled|canceled|rejected|settled|reviewed|expired)\b/gi, (m) => {
            const hit = exact[m.toLowerCase()];
            return hit ? t(hit) : m;
        });
    }

    renderPortfolioDecision(log, index) {
        const p = log.portfolio, t = key => window.QuantI18n.t(key);
        const esc = v => this.escapeHtml(String(v ?? '—'));
        const choice = p.symbol ? p.symbol + ' ' + (p.side==='long'?t('做多'):p.side==='short'?t('做空'):'')
            : p.choice==='cash'?t('保留现金'):p.choice==='keep'?t('维持持仓'):'—';
        const ms = n => Number.isFinite(Number(n)) && Number(n) > 0 ? Math.round(Number(n))+' ms' : '';
        const metric = (key,value) => '<div><span>'+esc(t(key))+'</span><strong>'+esc(value)+'</strong></div>';
        const source = p.source || (p.triggerSymbols ? 'scanner' : Number(log.iteration)>0 ? 'periodic' : 'review');
        const trigger = source==='scanner' ? t('扫描触发')+' · '+(p.triggerSymbols || '—') : t(source==='periodic'?'周期触发':source==='recheck'?'重评触发':'只读复核');
        const state = p.mode === 'execute' ? t('组合执行') : t('影子模式');
        const statusText = window.PortfolioAuditBridge?.outcomeLabel(p) || this.formatPortfolioDecisionStatus(p.status);
        const statusKey = String(p.status || '').toLowerCase();
        const tone = p.audit?.issue ? 'is-danger' : p.audit?.blocked ? 'is-warn' : ['settled', 'filled', 'partially_filled'].includes(statusKey)
            ? 'is-success'
            : ['failed', 'error'].includes(statusKey)
                ? 'is-danger'
                : ['cancelled', 'canceled', 'rejected', 'blocked', 'expired'].includes(statusKey)
                    ? 'is-warn'
                    : 'is-neutral';
        const modelText = String(p.model || '').toLowerCase() === 'deterministic' ? t('规则引擎') : (p.model || '');
        const reasonText = this.formatPortfolioDecisionReason(p.reason);
        const timeText = new Date(log.timestamp).toLocaleString(document.documentElement.lang);
        const metaParts = [timeText, modelText, ms(p.latency), reasonText].filter(Boolean);

        // Older summaries predate audit flags. Preserve their settled trade
        // metrics without overriding a current negative audit or KPI counts.
        const showFill = p.audit == null
            ? p.mode === 'execute' && ['settled','filled','partially_filled'].includes(statusKey) &&
                Number(p.quantity) > 0 && Number(p.price) > 0 && !p.reason
            : p.audit.filled === true;
        const metricItems = [];
        if (showFill && Number(p.quantity) > 0 && p.price != null) metricItems.push(metric('成交量 / 均价', `${p.quantity} / ${p.price}`));
        if (p.stop !== undefined && p.stop !== null && p.stop !== '' && p.stop !== '—' && Number(p.stop) !== 0) {
            metricItems.push(metric('止损价', p.stop));
        }
        if (showFill && p.gap != null && Number.isFinite(Number(p.gap)) && Number(p.gap) >= 0) metricItems.push(metric('保护空窗', `${Math.round(Number(p.gap))} ms`));
        if (showFill && p.fee != null && Number.isFinite(Number(p.fee))) metricItems.push(metric('开仓手续费 (USDT)', p.fee));
        if (showFill && p.localNet != null && Number.isFinite(Number(p.localNet))) metricItems.push(metric('本地已实现净额 (USDT)', Number(p.localNet).toFixed(6)));

        const detail = index === undefined;
        const compact = !detail && metricItems.length === 0;
        const rightHtml = metricItems.length > 0
            ? `<div class="decision-history-metrics">${metricItems.join('')}</div>`
            : detail
                ? ''
                : `<div class="decision-compact-tail"><span class="decision-compact-hint">${esc(statusText)}</span><span class="decision-compact-arrow">${esc(t('详情'))} ›</span></div>`;

        return `<article class="decision-history-card ${tone}${compact ? ' is-compact' : ''}" ${detail ? '' : 'data-index="'+index+'" tabindex="0" role="button"'}>
            <div class="decision-history-main">
                <div class="decision-title-row"><strong class="decision-verdict">${esc(t('组合决策'))} · ${esc(choice)}</strong>
                <span class="decision-chip">${esc(trigger)}</span>
                <span class="decision-chip">${esc(state)} · ${esc(statusText)}</span></div>
                <p class="decision-history-excerpt">${metaParts.map(part => esc(part)).join(' · ')}</p>
            </div>
            ${rightHtml}
            ${detail ? '<button type="button" class="cyber-btn" data-open-latest-decision>'+esc(t('查看组合详情'))+'</button>' : ''}
        </article>`;
    }

    renderDecisionHistoryCard(log, index) {
        if (log.portfolio) return this.renderPortfolioDecision(log, index);
        const actions = this.parseActionList(log.actionsTaken);
        const view = this.buildDecisionViewModel(log, actions);
        const actionToneClass = view.actionErrors > 0 ? 'danger' : view.actionCount > 0 ? 'success' : 'neutral';
        const symbols = view.symbols.length ? view.symbols.join(' / ') : '--';
        const sides = view.sides.length ? view.sides.map((side) => side.toUpperCase()).join(' / ') : '--';
        const entrySummary = view.entryTrades?.length ? view.entryTrades.map((entry) => this.formatDecisionEntryText(entry)).filter(Boolean).join(' / ') : '';
        const priceMetric = this.formatDecisionPriceMetric(view, { maxItems: 3 });
        const signalText = this.formatDecisionSignalText(view);
        const time = new Date(log.timestamp);
        const timeText = Number.isFinite(time.getTime()) ? time.toLocaleString() : '--';
        return `
            <article class="decision-history-card is-${view.tone}" data-index="${index}" tabindex="0">
                <div class="decision-history-main">
                    <div class="decision-history-top">
                        <span class="decision-history-time">${this.escapeHtml(timeText)}</span>
                        <span class="decision-history-iteration">${this.escapeHtml(this.legacyRecordLabel(log))}</span>
                    </div>
                    <div class="decision-history-title-row">
                        <strong class="decision-verdict is-${view.tone}">${this.escapeHtml(view.verdict)}</strong>
                        <div class="decision-chip-row compact">
                            <span class="decision-chip">标的 ${this.escapeHtml(symbols)}</span>
                            <span class="decision-chip">方向 ${this.escapeHtml(sides)}</span>
                            ${entrySummary ? `<span class="decision-chip is-success">触发 ${this.escapeHtml(entrySummary)}</span>` : ''}
                            <span class="decision-chip is-${actionToneClass}">动作 ${view.actionCount}${view.actionErrors ? ` / 失败 ${view.actionErrors}` : ''}</span>
                        </div>
                    </div>
                    <p class="decision-history-excerpt" translate="no">${this.escapeHtml(view.excerpt)}</p>
                </div>
                <div class="decision-history-metrics">
                    <div><span>${this.escapeHtml(priceMetric.label)}</span><strong class="decision-metric-value">${priceMetric.html}</strong></div>
                    <div><span>信号</span><strong class="decision-metric-value decision-signal-value">${this.escapeHtml(signalText)}</strong></div>
                    <div><span>工具</span><strong>${view.actionCount}</strong></div>
                </div>
            </article>
        `;
    }

    async loadStats() {
        try {
            const data = await this.fetchJsonOnce('stats', '/api/stats', { timeoutMs: 8000, cacheMs: 5000 });
            if(!data.error) {
                // 中文注释：基础指标
                this.setTxt('stat-winRate', data.winRate ? data.winRate.toFixed(1)+'%' : '-');
                this.setTxt('stat-profitFactor', Number.isFinite(data.profitFactor) ? data.profitFactor.toFixed(2) : '-');
                const totalPnlEl = document.getElementById('stat-totalPnl');
                if (totalPnlEl) {
                    if (Number.isFinite(data.totalPnl)) {
                        const totalPnl = Number(data.totalPnl);
                        totalPnlEl.textContent = `${totalPnl >= 0 ? '+' : '-'}$${Math.abs(totalPnl).toFixed(2)}`;
                        totalPnlEl.style.color = totalPnl >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
                    } else {
                        totalPnlEl.textContent = '-';
                        totalPnlEl.style.color = '';
                    }
                }
                // 中文注释：扩展交易分析指标
                this.setTxt('stat-totalTrades', Number.isFinite(data.totalTrades) ? String(data.totalTrades) : '-');
                this.setTxt('stat-winTrades', Number.isFinite(data.winTrades) ? String(data.winTrades) : '-');
                this.setTxt('stat-lossTrades', Number.isFinite(data.lossTrades) ? String(data.lossTrades) : '-');
                this.setTxt('stat-sharpeRatio', Number.isFinite(data.sharpeRatio) ? data.sharpeRatio.toFixed(2) : '-');
            }
        } catch(e) {}
    }

    async loadTickerPrices() {
        try {
            const data = await this.fetchJsonOnce('ticker-prices', '/api/prices?tracked=true', { timeoutMs: 8000, cacheMs: 3000 });
            const track = document.getElementById('ticker');
            if (!track || !Array.isArray(data.symbols)) return;
            const symbols = [...new Set(data.symbols)].filter(sym => typeof sym === 'string' && /^[A-Z0-9]+$/.test(sym));
            this._trackedTickerMeta = {
                symbols,
                prices: data.prices || {},
                changes24h: data.changes24h || {},
                roles: data.roles || {},
            };
            this.renderTradeChartSymbolOptions();
            const key = symbols.join(',');
            if (track.dataset.symbols !== key) {
                track.classList.remove('scrolling');
                track.dataset.symbols = key;
                track.removeAttribute('data-duped');
                track.innerHTML = symbols.length ? symbols.map(sym => `<div class="ticker-item">${sym} <small class="text-dim" data-ticker-role="${sym}"></small> <span class="text-cyan" data-symbol="${sym}">等待行情</span> <small class="text-dim" data-ticker-change="${sym}">24h —</small></div>`).join('') : '<div class="ticker-item">暂无跟踪币种</div>';
                if (symbols.length) { this.setupTicker(); track.classList.add('scrolling'); }
            }
            track.querySelectorAll('[data-symbol]').forEach(el => {
                const sym = el.dataset.symbol;
                const price = Number(data.prices?.[sym]);
                el.textContent = Number.isFinite(price) && price > 0 ? `$${price.toLocaleString('en-US', { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: price < 1 ? 8 : 2 })}` : '等待行情';
                el.title = data.observedAt?.[sym] ? `行情更新时间：${new Date(data.observedAt[sym]).toLocaleTimeString()}` : '尚无有效缓存报价';
            });
            track.querySelectorAll('[data-ticker-role]').forEach(el => {
                const role = data.roles?.[el.dataset.tickerRole];
                el.textContent = role === 'position' ? '[持]' : role === 'candidate' ? '[候]' : role === 'whitelist' ? '[白]' : '[跟]';
                el.className = role === 'position' ? 'text-cyan' : 'text-dim';
            });
            track.querySelectorAll('[data-ticker-change]').forEach(el => {
                const change = data.changes24h?.[el.dataset.tickerChange];
                const valid = typeof change === 'number' && Number.isFinite(change);
                el.textContent = valid ? `24h ${change > 0 ? '+' : ''}${change.toFixed(2)}%` : '24h —';
                el.className = valid && change > 0 ? 'text-green' : valid && change < 0 ? 'text-red' : 'text-dim';
                el.title = valid ? '24 小时价格涨跌幅' : '暂无有效的 24 小时涨跌幅';
            });
            if (data.source === 'tracking_cache_refreshing' && !this._tickerWarmupRetryTimer) {
                this._tickerWarmupRetryTimer = setTimeout(() => {
                    this._tickerWarmupRetryTimer = null;
                    this._requestCache?.delete?.('ticker-prices');
                    void this.loadTickerPrices();
                }, 1500);
            }
        } catch(e) {
            document.getElementById('ticker')?.querySelectorAll('[data-symbol]').forEach(el => { el.textContent = '行情暂不可用'; });
            document.getElementById('ticker')?.querySelectorAll('[data-ticker-change]').forEach(el => { el.textContent = '24h —'; el.className = 'text-dim'; });
        }
    }

    // --- AUTH & ACTIONS ---
    setLoginBusy(mode, title = '', subtitle = '') {
        if (this._loginBusyTimer) {
            clearInterval(this._loginBusyTimer);
            this._loginBusyTimer = null;
        }
        const modal = document.getElementById('login-modal');
        const banner = document.getElementById('login-busy-banner');
        const titleEl = document.getElementById('login-busy-title');
        const subEl = document.getElementById('login-busy-sub');
        const confirmBtn = document.getElementById('btn-confirm');
        const pwdInput = document.getElementById('password-input');
        if (!mode) {
            if (modal) delete modal.dataset.authBusy;
            if (banner) banner.hidden = true;
            if (pwdInput) pwdInput.disabled = false;
            if (confirmBtn && !this._passwordLoginPending) {
                confirmBtn.disabled = false;
                QuantI18n.bind(confirmBtn, '登录');
            }
            return;
        }
        const startedAt = Date.now();
        const baseSub = subtitle || '请稍候…';
        if (modal) modal.dataset.authBusy = mode;
        if (banner) banner.hidden = false;
        if (titleEl && title) QuantI18n.bind(titleEl, title);
        if (subEl) QuantI18n.bind(subEl, baseSub);
        if (pwdInput) pwdInput.disabled = true;
        if (confirmBtn) {
            confirmBtn.disabled = true;
            QuantI18n.bind(confirmBtn, mode === 'google' ? 'Google 验证中…' : '会话恢复中…');
        }
        this._loginBusyTimer = setInterval(() => {
            if (!modal || !modal.dataset.authBusy || !subEl) {
                if (this._loginBusyTimer) { clearInterval(this._loginBusyTimer); this._loginBusyTimer = null; }
                return;
            }
            const sec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
            const suffix = sec >= 4 && mode === 'google'
                ? '（已等待 {sec} 秒，正在等待 Google 接口响应）'
                : '（已等待 {sec} 秒）';
            QuantI18n.bind(subEl, t => t(baseSub) + t(suffix, { sec }));
        }, 1000);
    }

    restorePersistedAuthSession() {
        try {
            if (sessionStorage.getItem('auth_token')) return;
            const savedToken = localStorage.getItem('auth_token');
            const savedExp = localStorage.getItem('auth_token_exp');
            if (!savedToken) return;
            const expMs = this.parseExpiryMs(savedExp);
            if (expMs && Date.now() >= expMs) {
                localStorage.removeItem('auth_token');
                localStorage.removeItem('auth_token_exp');
                return;
            }
            sessionStorage.setItem('auth_token', savedToken);
            if (savedExp) sessionStorage.setItem('auth_token_exp', savedExp);
        } catch {}
    }

    async checkLoginStatus() {
        const googleNotice = await this.finishGoogleAuth();
        this.restorePersistedAuthSession();
        const token = sessionStorage.getItem('auth_token');
        const expStr = sessionStorage.getItem('auth_token_exp');
        // 中文注释：统一解析过期时间，兼容数字时间戳与ISO字符串
        const expMs = this.parseExpiryMs(expStr);
        if(token && (!expMs || Date.now() < expMs)) {
            if (googleNotice?.freshlyIssued) {
                // Google 授权刚签发新会话，跳过多余的 /api/session 二次往返，直接进入仪表盘
                this.isLoggedIn = true;
                this.setLoginBusy(null);
                this.updateUIForAuth();
            } else {
                if (!this.isLoggedIn) {
                    this.setLoginBusy('session', '正在恢复登录会话…', '正在校验本地会话有效性，即将进入仪表盘');
                }
                try {
                    const response = await fetch('/api/session?renew=1', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${token}`, 'X-Session-Renew': '1' },
                        signal: AbortSignal.timeout(10000)
                    });
                    if (response.status === 401 || response.status === 403) {
                        this.setLoginBusy(null);
                        this.clearAuthSession('登录会话已过期，请重新登录', 'error');
                        return;
                    }
                    if (response.ok) {
                        if (response.status === 200) {
                            const renewed = await response.json().catch(() => null);
                            if (renewed?.token) this.storeAuthSession(renewed);
                        }
                        this.isLoggedIn = true;
                        this.setLoginBusy(null);
                        this.updateUIForAuth();
                    } else {
                        // 临时 5xx 不销毁有效本地会话，避免手机网络波动或发版重启误登出
                        this.isLoggedIn = true;
                        this.setLoginBusy(null);
                        this.updateUIForAuth();
                    }
                } catch {
                    // 网络临时波动/超时不清除未过期的本地持久化会话
                    this.isLoggedIn = true;
                    this.setLoginBusy(null);
                    this.updateUIForAuth();
                }
            }
        } else if (token && expMs && Date.now() >= expMs) {
            // 中文注释：令牌已过期，清理本地会话并回到未登录状态。
            this.setLoginBusy(null);
            this.clearAuthSession('令牌已过期，请重新登录', 'error');
        } else {
            this.isLoggedIn = false;
            this.setLoginBusy(null);
            this.updateUIForAuth();
        }
        if (googleNotice && (!token || this.isLoggedIn)) this.showGoogleAuthStatus(googleNotice.message, googleNotice.type);
    }

    clearAuthSession(message = '会话已失效，请重新登录', type = 'error') {
        sessionStorage.removeItem('auth_token');
        sessionStorage.removeItem('auth_token_exp');
        sessionStorage.removeItem('close_position_password');
        try {
            localStorage.removeItem('auth_token');
            localStorage.removeItem('auth_token_exp');
        } catch {}
        this.isLoggedIn = false;
        this.stopChartFeed();
        this.stopExchangeStream();
        this._onAuthSuccess = null;
        this._loginFailCount = 0;
        this.isConfigEditable = false;
        this._requestCache.clear();
        this.resetDashboardPositions('正在读取持仓…');
        this._decisionSession = (this._decisionSession || 0) + 1;
        this.latestDecisionLog = null;
        this.decisionsCache = [];
        const latest = document.getElementById('decision-content');
        if (latest) { latest.replaceChildren(); latest._decisionMarkup = null; }
        this.setTxt('decision-meta-simple', '—');
        this.clearPaperStatusRefresh();
        sessionStorage.removeItem('google_auth_state');
        this.setLoginStatus(type === 'error' ? message : '', type === 'error');
        this.updateUIForAuth();
        if (type === 'success') this.showToast(QuantI18n.t('注销成功'), QuantI18n.t(message), 'success');
    }

    handleAuthFailureResponse(res, message = '会话已失效，请重新登录') {
        if (res && (res.status === 401 || res.status === 403)) {
            this.clearAuthSession(message, 'error');
            return true;
        }
        return false;
    }

    updateUIForAuth() {
        const btn = document.getElementById('login-btn');
        document.getElementById('dashboard-workspace').hidden = !this.isLoggedIn;
        document.getElementById('dashboard-sign-in').hidden = this.isLoggedIn;
        document.body.toggleAttribute('data-auth-locked', !this.isLoggedIn);
        const accountMenu = document.getElementById('account-menu');
        if (accountMenu && typeof accountMenu.hidePopover === 'function') {
            if (!this.isLoggedIn && accountMenu.matches(':popover-open')) accountMenu.hidePopover();
            accountMenu.toggleAttribute('popover', this.isLoggedIn);
            document.getElementById('account-menu-button').hidden = !this.isLoggedIn;
        }
        if (this.isLoggedIn) {
            document.getElementById('login-modal')?.close();
        } else {
            this.openLoginDialog();
        }
        this.renderGoogleAuthControls();
        void this.loadGoogleAuthStatus();
        // 中文注释：兼容旧版HTML结构（使用insights-container）
        const protectedArea = document.getElementById('insights-container');

        if(this.isLoggedIn) {
            QuantI18n.bind(btn, '退出');
            btn.style.borderColor = 'var(--neon-red)';
            btn.style.color = 'var(--neon-red)';

            // 中文注释：兼容旧版HTML（如果存在insights-container）
            if (protectedArea) protectedArea.style.display = 'block';

            // 中文注释：兼容新版Tab结构（如果window.updateTabVisibility存在）
            if (typeof window.updateTabVisibility === 'function') {
                window.updateTabVisibility(true);
            }

            // 设置 Scanner 管理器的认证令牌
            const authToken = sessionStorage.getItem('auth_token');
            if (authToken && window.scannerManager) {
                window.scannerManager.setAuthToken(authToken);
            }

            if (this.isActiveTab('tab-ai-logs')) this.loadDecisionsHistory();
            if (this.isActiveTab('tab-config')) {
                // 中文注释：仅在当前位于配置页时自动拉取运行配置，避免登录瞬间引发 20+ 请求风暴与误弹全局遮罩
                this.loadRuntimeConfig({ silent: true });
                this.loadDynamicPositionConfig({ silent: true });
                this.loadNewsInsightStatus({ silent: true });
            }
            // 中文注释：登录后默认只读，点击“编辑”后可修改配置
            this.isConfigEditable = false;
            this.setConfigReadOnly(true);
            const editBtn = document.getElementById('cfg-edit');
            if (editBtn) { editBtn.textContent = '编辑'; editBtn.style.borderColor = '#888'; editBtn.style.color = '#888'; }
        } else {
            QuantI18n.bind(btn, '登录');
            btn.style.borderColor = 'var(--neon-cyan)';
            btn.style.color = 'var(--neon-cyan)';

            // 中文注释：兼容旧版HTML（如果存在insights-container）
            if (protectedArea) protectedArea.style.display = 'none';

            // 中文注释：兼容新版Tab结构（如果window.updateTabVisibility存在）
            if (typeof window.updateTabVisibility === 'function') {
                window.updateTabVisibility(false);
            }

            // 清除 Scanner 管理器的认证令牌
            if (window.scannerManager) {
                window.scannerManager.setAuthToken(null);
            }

            // 中文注释：登出时重置编辑状态
            this.isConfigEditable = false;
            this.setConfigReadOnly(true);
            try {
                this.closeScannerPerfModal();
                const hint = document.getElementById('perf-hint');
                const wrap = document.getElementById('perf-table-wrap');
                const actions = document.getElementById('perf-actions');
                if (hint) hint.style.display = 'block';
                if (wrap) wrap.style.display = 'none';
                if (actions) actions.style.display = 'none';
            } catch {}
        }
        if (this.isLoggedIn) {
            if (this.isActiveTab('tab-portfolio')) this.loadPositionsData();
            if (this.isActiveTab('tab-dashboard')) this.loadDashboardPositionsSummary();
        }
    }

    async toggleLogin() {
        if(this.isLoggedIn) {
            const button = document.getElementById('login-btn');
            if (button.disabled) return;
            button.disabled = true;
            try {
                const response = await fetch('/api/logout', { method: 'POST' });
                if (!response.ok) throw new Error('注销请求失败');
                this.clearAuthSession('会话已成功注销。', 'success');
            } catch {
                this.showToast(QuantI18n.t('注销失败'), QuantI18n.t('请重试注销。'), 'error');
            } finally {
                button.disabled = false;
            }
        } else {
            this.openLoginDialog();
        }
    }

    initLoginListeners() {
        const modal = document.getElementById('login-modal');
        document.getElementById('login-btn').onclick = () => this.toggleLogin();
        document.getElementById('login-form').onsubmit = (event) => {
            event.preventDefault();
            void this.submitLogin();
        };
        document.getElementById('google-login-btn').onclick = () => this.startGoogleAuth('login');
        document.getElementById('google-bind-btn').onclick = () => this.startGoogleAuth('bind');
        modal.addEventListener('cancel', (event) => event.preventDefault());
        window.addEventListener('pageshow', (event) => {
            if (!event.persisted || !this._googleAuthPending) return;
            this._googleAuthPending = false;
            sessionStorage.removeItem('google_auth_state');
            this.setLoginBusy(null);
            this.renderGoogleAuthControls();
            this.showGoogleAuthStatus('');
        });
    }

    openLoginDialog() {
        const modal = document.getElementById('login-modal');
        this.renderGoogleAuthControls();
        if (!modal.open) modal.showModal();
    }

    setLoginStatus(message, error = false, suffix = '', values) {
        const status = document.getElementById('login-status');
        QuantI18n.bind(status, t => t(message) + t(suffix, values));
        status.toggleAttribute('data-error', error);
    }

    storeAuthSession(data) {
        sessionStorage.setItem('auth_token', data.token);
        if (data.expiresAt) sessionStorage.setItem('auth_token_exp', data.expiresAt);
        else sessionStorage.removeItem('auth_token_exp');
        sessionStorage.removeItem('close_position_password');
        try {
            localStorage.setItem('auth_token', data.token);
            if (data.expiresAt) localStorage.setItem('auth_token_exp', data.expiresAt);
            else localStorage.removeItem('auth_token_exp');
        } catch {}
    }

    async loadGoogleAuthStatus() {
        const token = sessionStorage.getItem('auth_token');
        try {
            const response = await fetch('/api/auth/google/status', {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
                signal: AbortSignal.timeout(8000),
            });
            if (!response.ok) return;
            const status = await response.json();
            if (token !== sessionStorage.getItem('auth_token')) return;
            this._googleAuth = status;
            if (token && status.authenticated === false) {
                this.clearAuthSession();
                return;
            }
            this.renderGoogleAuthControls();
        } catch {
            // Password login is available independently of Google status.
        }
    }

    renderGoogleAuthControls() {
        const status = this._googleAuth;
        const login = document.getElementById('google-login-btn');
        const bind = document.getElementById('google-bind-btn');
        document.getElementById('google-login-options').hidden = this.isLoggedIn || !status?.enabled;
        login.disabled = !status?.bound || Boolean(this._passwordLoginPending || this._googleAuthPending);
        QuantI18n.bind(document.getElementById('google-login-hint'), status?.bound ? '' : '首次使用，请先用管理密码登录并绑定 Google 账号。');
        bind.hidden = !this.isLoggedIn || !status?.canBind;
        bind.disabled = Boolean(this._googleAuthPending);
        QuantI18n.bind(bind, this._googleAuthPending ? '正在验证 Google…' : '绑定 Google');
        document.getElementById('google-bound-label').hidden = !this.isLoggedIn || !status?.bound;
    }

    showGoogleAuthStatus(message, type = 'success') {
        if (!this.isLoggedIn) {
            this.setLoginStatus(message, type === 'error');
            return;
        }
        if (message) this.showToast(QuantI18n.t('Google 授权'), QuantI18n.t(message), type);
    }

    async googleAuthRequest(action, body) {
        const token = sessionStorage.getItem('auth_token');
        const response = await fetch(`/api/auth/google/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Google 验证暂不可用');
        return data;
    }

    async startGoogleAuth(mode) {
        if (this._googleAuthPending || this._passwordLoginPending) return;
        const session = sessionStorage.getItem('auth_token');
        this._googleAuthPending = true;
        this.renderGoogleAuthControls();
        if (!this.isLoggedIn) {
            this.setLoginBusy('google', '正在前往 Google 授权页面…', '正在生成安全授权会话，即将跳转');
            this.setLoginStatus('正在打开 Google 授权页面…');
        }
        try {
            const data = await this.googleAuthRequest('start', { mode });
            if (session !== sessionStorage.getItem('auth_token')) {
                this._googleAuthPending = false;
                this.setLoginBusy(null);
                this.renderGoogleAuthControls();
                return;
            }
            const url = new URL(data.url);
            if (url.origin !== 'https://accounts.google.com' || typeof data.state !== 'string') throw new Error('Google 授权地址无效');
            sessionStorage.setItem('google_auth_state', data.state);
            location.assign(url.href);
        } catch (error) {
            this._googleAuthPending = false;
            this.setLoginBusy(null);
            this.renderGoogleAuthControls();
            this.showGoogleAuthStatus(error instanceof Error ? error.message : '无法打开 Google 授权页面，请重试', 'error');
            void this.loadGoogleAuthStatus();
        }
    }

    async finishGoogleAuth() {
        const url = new URL(location.href);
        const result = url.searchParams.get('google_auth');
        if (!result) return;
        url.searchParams.delete('google_auth');
        history.replaceState(history.state, '', url);
        const state = sessionStorage.getItem('google_auth_state');
        sessionStorage.removeItem('google_auth_state');
        if (result === 'cancelled') {
            this.setLoginBusy(null);
            return { message: '已取消 Google 授权，可重新发起。', type: 'info' };
        }
        if (result !== 'complete' || !state) {
            this.setLoginBusy(null);
            return { message: 'Google 验证已失效，请重新发起。', type: 'error' };
        }
        this._googleAuthPending = true;
        this.setLoginBusy('google', '正在完成 Google 快捷登录…', '正在向 Google 核验授权并签发会话');
        this.setLoginStatus('');
        let succeeded = false;
        try {
            const data = await this.googleAuthRequest('complete', { state });
            if (data.token) {
                this.storeAuthSession(data);
                succeeded = true;
                return { message: '已使用 Google 登录。', freshlyIssued: true };
            }
            succeeded = true;
            return { message: 'Google 账号已绑定。下次可直接使用 Google 登录。' };
        } catch (error) {
            return { message: error instanceof Error ? error.message : 'Google 验证暂不可用，请重试', type: 'error' };
        } finally {
            this._googleAuthPending = false;
            if (!succeeded) {
                this.setLoginBusy(null);
            }
        }
    }

    async submitLogin() {
        const input = document.getElementById('password-input');
        const val = input.value.trim();
        if (!val || this._passwordLoginPending || this._googleAuthPending) return;
        const confirm = document.getElementById('btn-confirm');
        this._passwordLoginPending = true;
        confirm.disabled = true;
        QuantI18n.bind(confirm, '验证中…');
        this.setLoginStatus('');
        this.renderGoogleAuthControls();
        try {
            const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: val }), signal: AbortSignal.timeout(12000) });
            const data = await res.json();
            if(data && data.success && data.token) {
                this.storeAuthSession(data);
                this._loginFailCount = 0;
                this.isLoggedIn = true;
                input.value = '';
                this.updateUIForAuth();
                void this.loadInitialDashboard();
                this.showToast(QuantI18n.t('登录成功'), QuantI18n.t('权限级别：管理员'), 'success');
                // 中文注释：如有等待登录的操作，调用回调后清除
                if (typeof this._onAuthSuccess === 'function') {
                    try { this._onAuthSuccess(); } finally { this._onAuthSuccess = null; }
                }
            } else {
                const msg = data?.message || '密码错误';
                this._loginFailCount = (this._loginFailCount || 0) + 1;
                if (String(msg).includes('黑名单')) {
                    this.setLoginStatus(msg, true);
                } else {
                    const left = Math.max(0, 5 - this._loginFailCount);
                    this.setLoginStatus(msg, true, left > 0 ? '（再失败 {left} 次将被封禁 IP）' : '', { left });
                }
            }
        } catch {
            this.setLoginStatus('认证服务暂不可用，请重试。', true);
        } finally {
            this._passwordLoginPending = false;
            confirm.disabled = false;
            QuantI18n.bind(confirm, '登录');
            this.renderGoogleAuthControls();
        }
    }

    openCircuitBreakerResetConfirm() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const modal = document.getElementById('cb-reset-confirm-modal');
        if (modal) modal.classList.add('show');
        setTimeout(() => document.getElementById('cb-reset-cancel')?.focus(), 0);
    }

    closeCircuitBreakerResetConfirm() {
        const modal = document.getElementById('cb-reset-confirm-modal');
        if (modal) modal.classList.remove('show');
    }

    // 中文注释：登录后确认重置熔断状态
    async resetCircuitBreaker() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        this.closeCircuitBreakerResetConfirm();
        this.showOverlay('正在重置熔断状态...');
        try {
            const res = await fetch('/api/circuit-breaker/reset', {
                method: 'POST',
                headers: { Authorization: `Bearer ${sessionStorage.getItem('auth_token') || ''}` }
            });
            if (this.handleAuthFailureResponse(res)) {
                this.hideOverlay();
                return;
            }
            const result = await res.json();
            this.hideOverlay();

            if (result.success) {
                this.showToast('成功', '熔断状态已重置', 'success');
                this.loadCircuitBreakerStatus(); // 立即刷新显示
            } else {
                this.showToast('错误', result.message || '重置失败', 'error');
            }
        } catch (e) {
            this.hideOverlay();
            this.showToast('错误', '网络请求失败', 'error');
            console.error('Reset circuit breaker error:', e);
        }
    }

    openInitializeDataConfirm() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const phrase = document.getElementById('init-data-phrase');
        if (phrase) phrase.value = '';
        const modal = document.getElementById('init-data-confirm-modal');
        if (modal) modal.classList.add('show');
        setTimeout(() => phrase?.focus(), 0);
    }

    closeInitializeDataConfirm() {
        const modal = document.getElementById('init-data-confirm-modal');
        if (modal) modal.classList.remove('show');
    }

    async executeInitializeData() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const confirmationPhrase = document.getElementById('init-data-phrase')?.value || '';
        if (confirmationPhrase.trim() !== '初始化数据') {
            this.showToast('验证失败', '请输入确认短语：初始化数据', 'error');
            return;
        }

        this.closeInitializeDataConfirm();
        this.showOverlay('正在初始化数据...');
        try {
            const res = await fetch('/api/database/initialize', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ confirmationPhrase })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                const stopped = Array.isArray(data.stoppedServices) && data.stoppedServices.length
                    ? `已自动停止：${data.stoppedServices.join('、')}`
                    : '没有检测到正在运行的循环';
                this.showToast('初始化完成', `${data.message || '数据初始化完成'}。${stopped}`, 'success');
                await Promise.allSettled([
                    this.loadAccountData(),
                    this.loadPositionsData(),
                    this.loadTradesPage(this.tradesPage),
                    this.loadLogsData(),
                    this.loadStats(),
                    this.updateChart()
                ]);
            } else {
                this.showToast('初始化失败', data.message || '数据初始化失败', 'error');
            }
        } catch (e) {
            this.showToast('网络错误', '初始化请求失败', 'error');
        } finally {
            this.hideOverlay();
        }
    }

    openResetDataConfirm() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const phrase = document.getElementById('reset-data-phrase');
        if (phrase) phrase.value = '';
        const modal = document.getElementById('reset-data-confirm-modal');
        if (modal) modal.classList.add('show');
        setTimeout(() => phrase?.focus(), 0);
    }

    closeResetDataConfirm() {
        const modal = document.getElementById('reset-data-confirm-modal');
        if (modal) modal.classList.remove('show');
    }

    openResetConfigConfirm() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const phrase = document.getElementById('reset-config-phrase');
        if (phrase) phrase.value = '';
        const modal = document.getElementById('reset-config-confirm-modal');
        if (modal) modal.classList.add('show');
        setTimeout(() => phrase?.focus(), 0);
    }

    closeResetConfigConfirm() {
        const modal = document.getElementById('reset-config-confirm-modal');
        if (modal) modal.classList.remove('show');
    }

    async executeResetConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const confirmationPhrase = document.getElementById('reset-config-phrase')?.value || '';
        if (confirmationPhrase.trim() !== '恢复默认参数') {
            this.showToast('验证失败', '请输入确认短语：恢复默认参数', 'error');
            return;
        }

        this.closeResetConfigConfirm();
        this.showOverlay('正在恢复系统默认参数...');
        try {
            const res = await fetch('/api/config/reset-defaults', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ confirmationPhrase })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                this.showToast('恢复完成', `${data.message || '系统默认参数已恢复'}，共更新 ${data.updatedCount || 0} 项`, 'success');
                await Promise.allSettled([
                    this.loadRuntimeConfig({ silent: true }),
                    this.loadDynamicPositionConfig({ silent: true })
                ]);
            } else {
                this.showToast('恢复失败', data.message || '恢复默认参数失败', 'error');
            }
        } catch (e) {
            this.showToast('网络错误', '恢复默认参数请求失败', 'error');
        } finally {
            this.hideOverlay();
        }
    }

    downloadJsonFile(filename, data) {
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async exportConfigBackup() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        this.showOverlay('正在导出配置备份...');
        try {
            const res = await fetch('/api/config/backup/export', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success || !data.backup) throw new Error(data.message || '导出配置备份失败');
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            this.downloadJsonFile(`quant-config-backup-${stamp}.json`, data.backup);
            const counts = data.backup.counts || {};
            const extraParts = [];
            if (counts.portfolio) extraParts.push('组合 AI');
            if (counts.quant) extraParts.push('多策略量化');
            const extraText = extraParts.length ? `及 ${extraParts.join('、')} 配置` : '';
            this.showToast('备份已导出', `已导出 v${data.backup.version || 3} 备份：${Number(counts.runtime || 0)} 项运行参数、${Number(counts.startup || 0)} 项启动配置、${Number(counts.account || 0)} 项账户风控${extraText}（不含密钥）`, 'success');
        } catch (e) {
            this.showToast('导出失败', e?.message || '导出配置备份失败', 'error');
        } finally {
            this.hideOverlay();
        }
    }

    openConfigBackupFilePicker() {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const input = document.getElementById('config-backup-file');
        if (input) input.click();
    }

    async handleConfigBackupFileSelect(event) {
        const file = event?.target?.files?.[0];
        if (event?.target) event.target.value = '';
        if (!file) return;
        try {
            const text = await file.text();
            const backup = JSON.parse(text);
            this.openConfigBackupImportConfirm(backup, file.name || 'config-backup.json');
        } catch (e) {
            this.showToast('导入失败', '无法读取配置备份 JSON 文件', 'error');
        }
    }

    async openConfigBackupImportConfirm(backup, fileName = '') {
        if (!this.isLoggedIn) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        this.pendingConfigBackup = backup;
        this.renderConfigBackupImportPreview(backup, fileName, null, '正在计算与当前配置的真实差异…');
        const phrase = document.getElementById('config-backup-import-phrase');
        if (phrase) phrase.value = '';
        const modal = document.getElementById('config-backup-import-modal');
        if (modal) modal.classList.add('show');
        setTimeout(() => phrase?.focus(), 0);

        const token = sessionStorage.getItem('auth_token');
        if (!token) return;
        try {
            const res = await fetch('/api/config/backup/preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ backup }),
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) {
                this.renderConfigBackupImportPreview(backup, fileName, null, `校验未通过：${data.message || '备份格式无效'}`);
                return;
            }
            this.renderConfigBackupImportPreview(backup, fileName, data.preview || null, null);
        } catch (e) {
            this.renderConfigBackupImportPreview(backup, fileName, null, `差异预览加载失败：${e?.message || '网络错误'}`);
        }
    }

    closeConfigBackupImportConfirm() {
        const modal = document.getElementById('config-backup-import-modal');
        if (modal) modal.classList.remove('show');
    }

    renderConfigBackupImportPreview(backup, fileName = '', diffPreview = null, statusNote = null) {
        const preview = document.getElementById('config-backup-import-preview');
        if (!preview) return;
        const runtimeCount = backup?.runtimeConfig && typeof backup.runtimeConfig === 'object'
            ? Object.keys(backup.runtimeConfig).length
            : 0;
        const accountCount = backup?.accountConfig && typeof backup.accountConfig === 'object'
            ? Object.keys(backup.accountConfig).length
            : 0;
        const startupCount = backup?.startupConfig && typeof backup.startupConfig === 'object'
            ? Object.keys(backup.startupConfig).length
            : 0;
        const lines = [
            `文件：${fileName || '--'}`,
            `格式：${backup?.format || '--'} v${backup?.version || '--'}`,
            `导出时间：${backup?.exportedAt || '--'}`,
            `包含段：运行参数 ${runtimeCount} 项 | 启动配置 ${startupCount} 项 | 账户风控 ${accountCount} 项${backup?.portfolioConfig ? ' | 组合 AI' : ''}${backup?.quantConfig ? ' | 多策略量化' : ''}`,
        ];
        if (statusNote) {
            lines.push('', statusNote);
        } else if (diffPreview) {
            const c = diffPreview.counts || {};
            lines.push(
                '',
                `真实差异汇总：共 ${Number(diffPreview.changedCount || 0)} 项将发生变化` +
                `（运行 ${Number(c.changedRuntime || 0)}、启动 ${Number(c.changedStartup || 0)}、账户 ${Number(c.changedAccount || 0)}` +
                `${c.changedPortfolioFields ? `、组合 AI ${c.changedPortfolioFields} 字段` : ''}` +
                `${c.changedQuantFields ? `、多策略量化 ${c.changedQuantFields} 字段` : ''}）`,
                `启动项生效方式：可自动热重载 ${Number(diffPreview.autoReloadableStartupCount || 0)} 项，需重启生效 ${Number(diffPreview.restartRequiredStartupCount || 0)} 项`,
            );
            if (Array.isArray(diffPreview.downgradedKeys) && diffPreview.downgradedKeys.length) {
                lines.push(`安全降级项（禁止备份绕过实盘双闸门）：${diffPreview.downgradedKeys.join(', ')}`);
            }
            if (Array.isArray(diffPreview.skippedKeys) && diffPreview.skippedKeys.length) {
                lines.push(`将安全跳过（已退役/未知/密钥）${diffPreview.skippedKeys.length} 项：${diffPreview.skippedKeys.slice(0, 12).join(', ')}${diffPreview.skippedKeys.length > 12 ? '…' : ''}`);
            }
            if (Array.isArray(diffPreview.sampleChanges) && diffPreview.sampleChanges.length) {
                lines.push('', '变更明细预览：');
                for (const item of diffPreview.sampleChanges.slice(0, 16)) {
                    const tag = item.section === 'startup' ? (item.reloadable ? '[热重载]' : '[需重启]') : `[${item.section}]`;
                    lines.push(`  ${tag} ${item.key}: ${item.before} -> ${item.after}`);
                }
                if (diffPreview.changedCount > 16) {
                    lines.push(`  … 其余 ${diffPreview.changedCount - 16} 项变更将在确认后一并写入`);
                }
            } else {
                lines.push('', '当前系统配置与该备份完全一致，无差异项。');
            }
        }
        preview.textContent = lines.join('\n');
    }

    async importConfigBackup() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const backup = this.pendingConfigBackup;
        const confirmationPhrase = document.getElementById('config-backup-import-phrase')?.value || '';
        if (!backup || confirmationPhrase.trim() !== '导入配置备份') {
            this.showToast('验证失败', '请选择备份文件，并输入确认短语：导入配置备份', 'error');
            return;
        }

        this.closeConfigBackupImportConfirm();
        this.showOverlay('正在导入配置备份...');
        try {
            const res = await fetch('/api/config/backup/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ backup, confirmationPhrase })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                const skipped = Array.isArray(data.skippedKeys) && data.skippedKeys.length
                    ? `；已跳过 ${data.skippedKeys.length} 项`
                    : '';
                const reloaded = Number(data.reloadedStartupCount || 0) > 0
                    ? `；热重载启动项 ${data.reloadedStartupCount} 项`
                    : '';
                const stopped = Array.isArray(data.stoppedServices) && data.stoppedServices.length
                    ? `；已停止 ${data.stoppedServices.length} 个服务`
                    : '';
                this.showToast('导入完成', `${data.message || '配置备份已导入'}，共更新 ${data.updatedCount || 0} 项${reloaded}${skipped}${stopped}`, 'success');
                this.pendingConfigBackup = null;
                await Promise.allSettled([
                    this.loadRuntimeConfig({ silent: true }),
                    this.loadDynamicPositionConfig({ silent: true }),
                    this.loadNewsInsightStatus({ silent: true }),
                    this.loadOperationMode(),
                    window.scannerManager?.loadScannerAdmissionConfig?.(),
                    window.scannerManager?.updateStatus?.(),
                    window.AdvancedSettings?.load?.(),
                    window.ConfigQuickCopilot?.refresh?.(),
                ]);
                window.dispatchEvent(new CustomEvent('quant:config-updated', { detail: { source: 'backup_import' } }));
            } else {
                this.showToast('导入失败', data.message || '导入配置备份失败', 'error');
            }
        } catch (e) {
            this.showToast('网络错误', e?.message || '导入配置备份请求失败', 'error');
        } finally {
            this.hideOverlay();
        }
    }

    async executeResetData() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            this.showToast('ERROR', '请先登录', 'error');
            return;
        }
        const confirmationPhrase = document.getElementById('reset-data-phrase')?.value || '';
        if (confirmationPhrase.trim() !== '清空并重置数据') {
            this.showToast('验证失败', '请输入确认短语：清空并重置数据', 'error');
            return;
        }

        this.closeResetDataConfirm();
        this.showOverlay('正在清空并重置数据...');
        try {
            const res = await fetch('/api/database/reset', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ confirmationPhrase })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                const stopped = Array.isArray(data.stoppedServices) && data.stoppedServices.length
                    ? `已自动停止：${data.stoppedServices.join('、')}`
                    : '没有检测到正在运行的循环';
                const runtimeState = Number(data.clearedRuntimeState || 0) > 0
                    ? `，清理运行态缓存 ${data.clearedRuntimeState} 项`
                    : '';
                this.showToast('重置完成', `${data.message || '数据已重置'}。${stopped}${runtimeState}`, 'success');
                this.tradesPage = 1;
                this.decisionsPage = 1;
                await Promise.allSettled([
                    this.loadAccountData(),
                    this.loadPositionsData(),
                    this.loadTradesPage(1),
                    this.loadDecisionsHistory(),
                    this.loadLogsData(),
                    this.loadStats(),
                    this.updateChart()
                ]);
            } else {
                this.showToast('重置失败', data.message || '数据重置失败', 'error');
            }
        } catch (e) {
            this.showToast('网络错误', '重置请求失败', 'error');
        } finally {
            this.hideOverlay();
        }
    }

    async closePosition(symbol, side, positionUid) {
        const { t } = QuantI18n;
        if(!this.isLoggedIn) { this.showToast('ERROR', t('请先登录'), 'error'); return; }
        const key = this.posKey(symbol, side, positionUid);
        const meta = this._positionMetaByKey.get(key) || {};
        if (this._closingSymbols.has(key)) { this.showToast('INFO', t('正在平仓，请稍候'), 'success'); return; }
        this._closingSymbols.add(key);
        // 立即刷新持仓行，显示 CLOSING...
        try { this.loadPositionsData(); } catch {}
        this._pendingCloseSymbol = {
            symbol,
            side,
            positionUid,
            profileText: meta.profileText || '',
            positionTitle: meta.profileTitle || '',
            assetClass: meta.assetClass || null,
            equityPositionId: meta.equityPositionId || null
        };
        // 中文注释：填充弹窗信息
        const symEl = document.getElementById('close-symbol');
        if (symEl) symEl.textContent = symbol;
        const profileEl = document.getElementById('close-profile');
        if (profileEl) {
            profileEl.textContent = meta.profileText || '--';
            profileEl.title = meta.profileTitle || meta.profileText || '';
        }
        const uidEl = document.getElementById('close-position-uid');
        if (uidEl) {
            uidEl.textContent = meta.positionUid || positionUid || '--';
            uidEl.title = meta.positionUid || positionUid || '';
        }
        const priceEl = document.getElementById('close-price');
        try {
            const res = await fetch(`/api/symbol/info?symbol=${encodeURIComponent(symbol)}`);
            const data = await res.json();
            if (data?.success && priceEl) priceEl.textContent = `$${Number(data.lastPrice || 0).toFixed(2)}`;
        } catch {}
        const txt = document.getElementById('close-confirm-text');
        QuantI18n.bind(txt, t => t(meta.profileText
            ? '确认：是否终止 {symbol}（{profile}） 的持仓？'
            : '确认：是否终止 {symbol} 的持仓？', { symbol, profile: t(meta.profileText || '') }));
        const modal = document.getElementById('close-confirm-modal');
        if (modal) modal.classList.add('show');
    }

    async executeClosePosition() {
        const { t } = QuantI18n;
        const info = this._pendingCloseSymbol;
        if(!info || (!info.symbol && !info.positionUid)) return;
        const symbol = info.symbol;
        const side = info.side;
        const positionUid = info.positionUid;
        this.showOverlay('正在平仓...');
        try {
            const token = sessionStorage.getItem('auth_token');
            if (!token) {
                this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                this.clearAuthSession('会话已失效，请重新登录', 'error');
                return;
            }
            const isUsEquity = info.assetClass === 'us_equity' && Boolean(info.equityPositionId);
            const res = isUsEquity
                ? await fetch(`/api/tokenized-stock-contracts/positions/${encodeURIComponent(info.equityPositionId)}/close`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`},
                    body: JSON.stringify({ percent: 100 })
                })
                : await fetch('/api/close-position', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`},
                    body: JSON.stringify({ symbol, side, positionUid })
                });
            if (this.handleAuthFailureResponse(res, '令牌已过期，请重新登录')) {
                this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                return;
            }
            const result = await res.json();
            if(result.state==='reconciling' || result.result?.state==='reconciling'){
                this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                this.showToast(t('退出进度'),window.tradeReceiptLabel('reconciling'),'warning');
                await this.loadPositionsData();
                return;
            }
            if(result.success) {
                const closed = isUsEquity
                    ? (result.result?.position?.status === 'CLOSED')
                    : (result.state === 'closed' && result.data?.positionStatus === 'closed');
                this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                const okMsg = isUsEquity ? (result.result?.message || '美股永续持仓已平仓') : (result.message || '请查看剩余仓位');
                this.showToast(t(closed ? '持仓已关闭' : '退出进度'), t(okMsg), closed ? 'success' : 'info');
                if (closed) {
                    this.removePositionRow(symbol, side, positionUid);
                    this._recentlyClosedSymbols.add(this.posKey(symbol, side, positionUid));
                    setTimeout(() => { try { this._recentlyClosedSymbols.delete(this.posKey(symbol, side, positionUid)); this.loadPositionsData(); } catch {} }, 15000);
                }
                if (isUsEquity) {
                    try { window.UsEquityPerp?.refresh?.(); } catch {}
                }
                // Partial fills and queued exits retain their row; persisted status survives reloads.
                try {
                    await this._requestInflight.get('positions')?.catch(() => {});
                    this._requestCache.delete('positions');
                    await this.loadPositionsData();
                } catch {}
                this.loadAccountData();
            } else {
                const msg = String(result?.message || '执行失败');
                if (Array.isArray(result?.activeSymbols)) {
                    const list = result.activeSymbols.join(', ');
                    this.showToast(t('提示'), t('当前有效持仓: {list}', { list: list || t('无') }), 'error');
                    try { this.loadPositionsData(); } catch {}
                }
                if (msg.includes('令牌已过期') || msg.toLowerCase().includes('token')) {
                    this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                    this.clearAuthSession('令牌已过期，请重新登录', 'error');
                } else {
                    this.showToast(t('错误'), t(msg), 'error');
                    // 回滚关闭状态
                    this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
                    try { this.loadPositionsData(); } catch {}
                }
            }
        } catch(e) {
            this._closingSymbols.delete(this.posKey(symbol, side, positionUid));
            this.showToast(t('结果待核对'), t('未收到确认，请刷新持仓核对退出状态'), 'info');
            try { this.loadPositionsData(); } catch {}
        }
        finally { this.hideOverlay(); this._pendingCloseSymbol = null; }
    }

    removePositionRow(symbol, side, positionUid) {
        try {
            const key = this.posKey(symbol, side, positionUid);
            const row = document.querySelector(`tr[data-pos-key="${key}"]`) || (!positionUid && !side ? document.querySelector(`tr[data-pos-symbol="${symbol}"]`) : null);
            if (row && row.parentElement) row.parentElement.removeChild(row);
        } catch {}
    }

    // --- UTILS ---
    setTxt(id, val) { const el = document.getElementById(id); if(el) el.textContent = val; }
    // 中文注释：资产卡片中的区间变化统一显示金额与百分比，并根据正负着色。
    setAssetChange(id, change) {
        const el = document.getElementById(id);
        if (!el) return;
        el.title = '';
        if (!change || change.available === false || change.usdt == null || change.percent == null || !Number.isFinite(Number(change.usdt)) || !Number.isFinite(Number(change.percent))) {
            el.textContent = '--';
            el.style.color = '';
            return;
        }
        const usdt = Number(change.usdt || 0);
        const percent = Number(change.percent || 0);
        const amount = `${usdt >= 0 ? '+' : '-'}$${Math.abs(usdt).toFixed(2)}`;
        const separator = document.createElement('span');
        separator.className = 'asset-change-separator';
        separator.setAttribute('aria-hidden', 'true');
        separator.textContent = ' · ';
        const percentage = document.createElement('span');
        percentage.className = 'asset-change-percent';
        percentage.textContent = `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`;
        el.replaceChildren(amount, separator, percentage);
        el.style.color = usdt >= 0 ? 'var(--neon-green)' : 'var(--neon-red)';
        const formatTime = value => new Date(value).toLocaleString(document.documentElement.lang, { timeZone: 'Asia/Shanghai', hour12: false });
        if (change.referenceAt && change.observedAt) {
            const refEq = this.parseFiniteNumber(change.referenceEquity);
            const refText = refEq !== null ? `${refEq.toFixed(2)} USDT` : '--';
            el.title = `权益差：账户权益减去历史权益，含浮盈亏、手续费、资金费和资金转入转出。随滚动窗口变化，不等于平仓收益。\n基准：${formatTime(change.referenceAt)}（北京时间） / ${refText}\n账户快照：${formatTime(change.observedAt)}（北京时间）`;
        }
    }
    // 中文注释：运维面板状态值统一设置文案、悬浮完整值与健康态颜色。
    setOpsText(id, val, tone) {
        const el = document.getElementById(id);
        if (!el) return;
        const text = String(val ?? '--');
        if (el.textContent !== text) el.textContent = text;
        el.title = text;
        el.classList.remove('is-ok', 'is-warn', 'is-danger');
        if (['ok', 'warn', 'danger'].includes(tone)) el.classList.add(`is-${tone}`);
    }
    resolveOpsCacheTone(parts) {
        const total = parts.reduce((sum, part) => sum + Number(part.total || 0), 0);
        const allFresh = parts.every((part) => Number(part.fresh || 0) >= Number(part.total || 0));
        const anyFresh = parts.some((part) => Number(part.fresh || 0) > 0);
        if (total <= 0) return 'warn';
        if (allFresh) return 'ok';
        return anyFresh ? 'warn' : 'danger';
    }
    formatAgentGateBlocker(gate) {
        const key = String(gate?.key || '');
        const map = {
            token_t_scope: '缺少T令牌',
            token_non_paper: '缺少实盘令牌',
            server_live_enabled: 'live开关关闭',
            deployment_local: '非local部署',
            live_endpoint: '实盘端点关闭'
        };
        return map[key] || `未通过：${String(gate?.label || key || '--')}`;
    }
    parsePositionReviewsProtocol(raw) {
        const trimmed = String(raw || '').trim();
        if (!trimmed) return null;
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            if (trimmed.startsWith('[') && !trimmed.endsWith(']')) {
                try { parsed = JSON.parse(trimmed + ']'); } catch { return null; }
            } else {
                return null;
            }
        }
        if (!Array.isArray(parsed)) return null;
        const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
        for (const item of parsed) {
            if (!item || !nonempty(item.positionUid)
                || !['hold', 'reduce', 'close'].includes(item.action)
                || typeof item.reason !== 'string') {
                return null;
            }
        }
        return parsed;
    }
    stripTrailingPositionReviewsBlock(text) {
        const source = String(text || '');
        const matches = [...source.matchAll(/```position-reviews\s*([\s\S]*?)```/g)];
        if (matches.length !== 1) return { text: source, matched: false, reviews: null };
        const match = matches[0];
        if (source.slice(match.index + match[0].length).trim()) {
            return { text: source, matched: false, reviews: null };
        }
        return {
            text: source.slice(0, match.index).trim(),
            matched: true,
            reviews: this.parsePositionReviewsProtocol(match[1]),
        };
    }
    formatPositionReviewsFallback(reviews) {
        if (!Array.isArray(reviews) || !reviews.length) return '无待评估持仓';
        const actionNames = { hold: '继续持有', reduce: '减仓', close: '平仓' };
        return reviews.map((item) => {
            const pct = item.action === 'reduce' && Number(item.percentage) > 0 ? ` ${Number(item.percentage)}%` : '';
            const reason = String(item.reason || '').trim();
            return `持仓复核 · ${item.positionUid}：${actionNames[item.action] || item.action}${pct}${reason ? `。${reason}` : ''}`;
        }).join('\n\n');
    }
    getDecisionDisplayText(decision) {
        const text = String(decision || 'SYSTEM_IDLE');
        // 只处理唯一、末尾且有效的审计协议块，保留原始日志和普通 JSON 内容。
        const matches = [...text.matchAll(/```trading-decision\s*([\s\S]*?)```/g)];
        if (matches.length !== 1) {
            const stripped = this.stripTrailingPositionReviewsBlock(text);
            if (!stripped.matched) return text;
            if (stripped.text) return stripped.text;
            if (stripped.reviews) return this.formatPositionReviewsFallback(stripped.reviews);
            return text;
        }
        const match = matches[0];
        if (text.slice(match.index + match[0].length).trim()) return text;
        let data;
        try { data = JSON.parse(match[1]); } catch { return text; }
        const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
        if (!data || ![1, 2].includes(data.version) || !['hold', 'open', 'reject'].includes(data.newPositionDecision)
            || !nonempty(data.reason) || !nonempty(data.executionSummary) || !nonempty(data.waitCondition)
            || !Array.isArray(data.positions)) return text;
        const symbols = new Set();
        for (const position of data.positions) {
            if (!position || !nonempty(position.symbol) || !nonempty(position.reason)
                || !['hold', 'reduce', 'close'].includes(position.action)) return text;
            if (data.version === 2 && (!(position.positionUid === null || nonempty(position.positionUid))
                || !['long', 'short'].includes(position.side))) return text;
            const key = data.version === 1 ? position.symbol : JSON.stringify([position.positionUid, position.symbol, position.side]);
            if (symbols.has(key)) return text;
            symbols.add(key);
        }
        const rawNarrative = text.slice(0, match.index).trim();
        const strippedReviews = this.stripTrailingPositionReviewsBlock(rawNarrative);
        const narrative = strippedReviews.matched ? strippedReviews.text : rawNarrative;
        if (narrative) return data.version === 2 && data.executionSummary.startsWith('工具审计：')
            ? narrative + '\n\n' + data.executionSummary : narrative;
        // 仅有协议块的历史记录仍展示可读结论；执行状态以实际结果字段为准。
        const entryNames = { hold: '观望', open: '开仓意向', reject: '拒绝开仓' };
        const positionNames = { hold: '继续持有', reduce: '减仓意向', close: '平仓意向' };
        return [
            `新仓判断：${entryNames[data.newPositionDecision]}`,
            `判断依据：${data.reason}`,
            ...data.positions.map((position) => `持仓 ${position.symbol}${data.version === 2 ? ` ${position.side} ${position.positionUid ?? ""}` : ""}：${positionNames[position.action]}。${position.reason}`),
            `实际执行结果：${data.executionSummary}`,
            `下次复核条件：${data.waitCondition}`,
        ].join('\n\n');
    }
    formatDecisionAuditNotices(log) {
        const incomplete = log.decisionCompletion?.complete === false
            ? `<p role="status" class="text-danger">最终结论不完整：${this.escapeHtml(log.decisionCompletion.reasonCode || 'unknown')}。工具执行结果单独保留。</p>` : '';
        const postFailure = log.postProcessing?.status === 'failed'
            ? '<p role="status" class="text-danger">决策已保存，但后处理失败。请核对账户与持仓状态；原结论和工具记录保留，不因此重复下单。</p>' : '';
        return incomplete + postFailure;
    }
    escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        }[ch]));
    }
    renderMarkdown(value) {
        const text = String(value || 'SYSTEM_IDLE');
        const markdown = window.marked;
        if (!markdown || typeof markdown.parse !== 'function') {
            return `<p>${this.escapeHtml(text)}</p>`;
        }
        return this.sanitizeHtml(markdown.parse(text, { breaks: true }));
    }
    sanitizeHtml(html) {
        const template = document.createElement('template');
        template.innerHTML = String(html || '');
        const blockedTags = new Set([
            'script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base',
            'form', 'input', 'button', 'textarea', 'select', 'option',
            'svg', 'math', 'img', 'picture', 'video', 'audio', 'source'
        ]);
        const allowedAttrs = new Set(['href', 'title']);
        const safeUrl = (value) => {
            const url = String(value || '').trim();
            return /^(https?:|mailto:|#|\/(?!\/))/i.test(url);
        };
        template.content.querySelectorAll('*').forEach((el) => {
            const tag = el.tagName.toLowerCase();
            if (blockedTags.has(tag)) {
                el.remove();
                return;
            }
            Array.from(el.attributes).forEach((attr) => {
                const name = attr.name.toLowerCase();
                const value = attr.value || '';
                if (name.startsWith('on') || name === 'style' || !allowedAttrs.has(name)) {
                    el.removeAttribute(attr.name);
                    return;
                }
                if (name === 'href' && !safeUrl(value)) {
                    el.removeAttribute(attr.name);
                }
            });
            if (tag === 'a') {
                el.setAttribute('rel', 'noopener noreferrer');
                el.setAttribute('target', '_blank');
            }
        });
        return template.innerHTML;
    }
    showToast(title, msg, type) {
        const container = document.getElementById(document.getElementById('login-modal')?.open
            ? 'login-toast-container' : 'toast-container');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        const wrap = document.createElement('div');
        const titleEl = document.createElement('div');
        titleEl.style.fontWeight = 'bold';
        titleEl.style.color = 'var(--neon-cyan)';
        titleEl.textContent = String(title ?? '');
        const msgEl = document.createElement('div');
        msgEl.style.fontSize = '0.8rem';
        msgEl.textContent = String(msg ?? '');
        wrap.appendChild(titleEl);
        wrap.appendChild(msgEl);
        toast.appendChild(wrap);
        container.appendChild(toast);
        setTimeout(() => toast.remove(), 4000);
    }
    // 中文注释：全局遮罩显示/隐藏（带引用计数，防止并发请求提前关闭遮罩）
    showOverlay(text = '处理中...') {
        if (window.QuantUI?.Overlay) {
            window.QuantUI.Overlay.show(text);
            return;
        }
        const ov = document.getElementById('global-overlay');
        const tx = document.getElementById('overlay-text');
        if (tx) tx.textContent = text;
        if (ov) ov.style.display = 'flex';
    }
    hideOverlay() {
        if (window.QuantUI?.Overlay) {
            window.QuantUI.Overlay.hide();
            return;
        }
        const ov = document.getElementById('global-overlay');
        if (ov) ov.style.display = 'none';
    }
    getConfigHelpText(controlId, labelText = '') {
        const helpMap = {
            'cfg-TRADING_STRATEGY': '选择交易代理使用的策略模板，会影响杠杆、仓位、止损和提示词风格。',
            'cfg-TRADING_INTERVAL_MINUTES': 'AI主循环运行间隔，越短越敏感，也会增加API和交易频率。',
            'cfg-AI_MODEL_NAME': '主交易Agent使用的OpenAI兼容模型名，新的交易循环会读取最新配置。',
            'cfg-OPENAI_BASE_URL': 'OpenAI兼容接口Base URL，新的交易循环会读取最新配置。',
            'cfg-OPENAI_API_KEY': '填写后会覆盖当前进程和运行时配置；读取配置时不会回显已有Key，留空保存不会清除旧Key。',
            'cfg-EXCHANGE': '交易所身份切换会重置交易所客户端；交易或扫描运行中不能切换。',
            'cfg-GATE_USE_TESTNET': 'Gate.io 测试网开关；切换前需要停止交易循环和扫描器。',
            'cfg-OKX_USE_TESTNET': 'OKX 测试网开关；切换前需要停止交易循环和扫描器。',
            'cfg-BINANCE_USE_TESTNET': 'Binance USDT-M 测试网开关；切换前需要停止交易循环和扫描器。',
            'cfg-BINANCE_USE_WEBSOCKET': 'Binance行情是否优先使用WebSocket，异常时仍可回落到REST。',
            'cfg-BINANCE_WS_URL': '仅诊断时覆盖Binance WebSocket端点，留空使用系统默认。',
            'cfg-OKX_WS_URL': '仅诊断时覆盖OKX WebSocket端点，留空使用系统默认。',
            'cfg-GATE_API_KEY': 'Gate.io API Key，读取时不会回显，留空保存不会清除旧值。',
            'cfg-GATE_API_SECRET': 'Gate.io API Secret，读取时不会回显，留空保存不会清除旧值。',
            'cfg-OKX_API_KEY': 'OKX API Key，读取时不会回显，留空保存不会清除旧值。',
            'cfg-OKX_API_SECRET': 'OKX API Secret，读取时不会回显，留空保存不会清除旧值。',
            'cfg-OKX_API_PASSPHRASE': 'OKX Passphrase，读取时不会回显，留空保存不会清除旧值。',
            'cfg-BINANCE_API_KEY': 'Binance API Key，读取时不会回显，留空保存不会清除旧值。',
            'cfg-BINANCE_API_SECRET': 'Binance API Secret，读取时不会回显，留空保存不会清除旧值。',
            'cfg-ACCOUNT_STOP_LOSS_USDT': '账户净值下限，不是亏损金额。账户净值低于该USDT数值时会清仓并停止交易循环。',
			'cfg-ACCOUNT_MAX_LOSS_USDT': '相对首个有效账户历史权益允许的最大累计亏损，0 表示关闭。触发后复用账户级清仓与停止路径。',
            'cfg-TRADING_LOOPS_ENABLED': '总开关。关闭后停止AI循环、信号监控和市场扫描循环，风控监控仍保留。',
            'cfg-AUTO_RECOVER_RECONCILED_HALT': '默认开启。订单对账、账户风险及持仓止损保护核验通过后，自动解除技术性熔断；不解除账户止损、强制回撤等风险熔断。关闭后仍继续订单核对。',
            'cfg-ACCOUNT_TAKE_PROFIT_USDT': '账户级止盈目标，达到后可触发保护性收敛。',
            'cfg-ACCOUNT_DRAWDOWN_WARNING_PERCENT': '账户从历史峰值回撤达到该比例时提示风险。',
            'cfg-ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT': '账户从历史峰值回撤达到该比例后，执行层拒绝新开仓。',
            'cfg-ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT': '账户从历史峰值回撤达到该比例后，账户级风险协调器可强制收敛持仓。',
            'cfg-MAX_POSITIONS': '允许同时持有的最大仓位数量。',
            'cfg-MAX_LEVERAGE': '全局最大杠杆上限，执行层会用它限制所有开仓。',
            'cfg-MAX_HOLDING_HOURS': '单个仓位允许持有的最长时间，超时后系统会考虑强制退出。',
            'cfg-EXTREME_STOP_LOSS_PERCENT': '最后防线级止损，达到该亏损比例会强制平仓。',
            'cfg-RECENT_CLOSE_COOLDOWN_MINUTES': '刚平仓后同币种重新开仓的冷却时间，防止来回打脸。',
            'cfg-POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT': '同币种同方向已有仓位时，新仓保证金不能超过已有相关仓位总保证金的该比例。',
            'cfg-POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT': '同币种反向对冲仓的保证金上限，用于允许小仓防守但避免反向加码。',
            'cfg-POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT': '短周期反向中长周期仓位时使用的更严格保证金上限。',
            'cfg-POSITION_CYCLE_MIN_MARGIN_USDT': '多周期仓位关系校验的最小建议保证金，防止比例上限过低导致无法下单。',
            'cfg-POSITION_CYCLE_REQUIRE_HEDGE_INTENT': '开启后，反向仓必须在AI决策中说明hedge、对冲或保护意图。',
            'cfg-POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT': '从短周期转为更长周期时，对原来源仓建议先减仓的比例。',
            'cfg-ENABLE_SIGNAL_TRIGGER': '启用后系统会根据数据规则自动生成信号。',
            'cfg-SIGNAL_CHECK_INTERVAL_SECONDS': '信号检测频率，数值越小越频繁。',
            'cfg-SIGNAL_COOLDOWN_SECONDS': '同类信号触发后的冷却时间。',
            'cfg-POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS': '持仓突破类信号重写或刷新冷却。',
            'cfg-AI_MAX_OUTPUT_TOKENS': '单次LLM决策允许输出的最大Token数，过低可能截断决策。',
            'cfg-AI_MAX_STEPS': '单次LLM决策最多允许的工具调用轮数，过高会增加执行时间和连环动作风险。',
            'cfg-AI_TEMPERATURE': 'LLM采样温度，越低越稳定，越高越发散。',
            'cfg-AI_TOOL_AUDIT_MAX_CHARS': '每个工具调用输入/输出写入审计日志的最大字符数。',
            'cfg-AI_DECISION_TIMEOUT_SECONDS': '单轮LLM决策最长等待时间，超时会中断并写入失败审计。',
            'cfg-LLM_HISTORY_DECISIONS_LIMIT': '每次提示词注入最近几条历史决策；设为0可禁用。',
            'cfg-LLM_HISTORY_DECISION_MAX_CHARS': '每条历史决策注入提示词前的最大字符数。',
            'cfg-LLM_HISTORY_INCLUDE_TOOL_SUMMARY': '历史决策中是否附带工具调用摘要，帮助模型理解上轮实际动作。',
            'cfg-LLM_SUB_AGENT_CONTEXT_MODE': '子Agent接收市场上下文的方式：compact为压缩摘要，full为完整JSON，off为不传。',
            'cfg-LLM_SUB_AGENT_CONTEXT_MAX_CHARS': 'compact模式下传给子Agent的市场上下文最大字符数。',
            'cfg-NEWS_INSIGHT_ENABLED': '启用后会按配置频率与宏观事件日历拉取新闻并生成快照。',
            'cfg-NEWS_INSIGHT_FEED_URLS': 'RSS/Atom 新闻源列表，一行一个URL。',
            'cfg-NEWS_INSIGHT_INTERVAL_MINUTES': '常规低频新闻刷新间隔（默认360分钟）。有已知宏观事件时会在事件前后自动加密刷新。',
            'cfg-NEWS_INSIGHT_PRE_EVENT_MINUTES': '在宏观事件发布前多少分钟自动预热刷新一次新闻；设为 0 表示不预热。',
            'cfg-NEWS_INSIGHT_POST_EVENT_OFFSETS': '在宏观事件发布后第几分钟追赶刷新新闻（英文逗号分隔，如 3,10,25,45）；拿到相关报道后自动跳过剩余追赶。',
            'cfg-NEWS_INSIGHT_PROMPT_ENABLED': '启用后会将新鲜的新闻摘要与48小时内的宏观事件日程注入主交易提示词。',
            'cfg-NEWS_INSIGHT_PROMPT_INCLUDE_SCORES': '是否在提示词中显示新闻 LLM 的方向、置信度和影响评分；默认关闭以防锚定偏差。',
            'cfg-NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES': '新闻快照进入提示词的最大有效时长（分钟），与常规刷新间隔解耦。',
            'cfg-NEWS_INSIGHT_LOOKBACK_HOURS': '每次新闻分析回看的时间窗口。',
            'cfg-NEWS_INSIGHT_MAX_ITEMS': '单次最多纳入LLM摘要的新闻条数。',
            'cfg-NEWS_INSIGHT_PROMPT_MAX_CHARS': '摘要快照的最大字符数。影子评估按结构化事件读取。',
            'cfg-NEWS_INSIGHT_MODEL_NAME': '新闻摘要使用的模型名，留空复用主交易模型。',
            'cfg-NEWS_INSIGHT_TIMEOUT_SECONDS': '单次新闻拉取与摘要允许的超时时间。',
            'cfg-NEWS_INSIGHT_RETENTION_DAYS': '新闻洞察快照和条目的本地保留天数。',
            'cfg-MACRO_CALENDAR_ENABLED': '启用宏观事件日历（FOMC / CPI / 非农 / PCE / GDP），驱动事件风控窗口、新闻加密刷新与提示词日程。',
            'cfg-EVENT_RISK_MODE': '事件窗口风控模式：shadow 仅记录影子评估；enforce 在窗口内拒绝新开仓和加仓；off 关闭风控仅保留提示词预告。',
            'cfg-EVENT_RISK_WINDOWS': '事件风控窗口，格式为 类型:事件前分钟:事件后分钟（逗号分隔）。未列出的类型（如 gdp）只进提示词不拦截。',
            'cfg-MACRO_CALENDAR_FED_ENABLED': '从美联储官方 FOMC 日程页与当月日历 JSON 同步 FOMC 会议时间。',
            'cfg-MACRO_CALENDAR_BEA_ENABLED': '从美国经济分析局官方 ICS 同步 PCE 与 GDP 发布时间。',
            'cfg-MACRO_CALENDAR_FOREX_FACTORY_ENABLED': '从 Forex Factory 本周 JSON 交叉核对本周事件精确时间并读取市场预期值/前值（非官方，限流保护）。',
            'cfg-FRED_API_KEY': '圣路易斯联储 FRED 免费 32 位 API Key，用于同步未来 CPI 和非农发布日期；留空保存不会清除已有 Key。',
            'cfg-MACRO_CALENDAR_MANUAL_EVENTS': '手动维护事件（美东时间，优先级最高）。一行一条：cpi 2027-01-13 08:30 新增或改期；-cpi 2027-01-13 取消；# 开头为注释。',
            'cfg-SIGNAL_MIN_CYCLES_COOLDOWN': '信号触发后至少等待多少个交易周期再重复触发。',
            'cfg-PRICE_SPIKE_PERCENT': '价格异动百分比阈值，用于识别短时突破或异常波动。',
            'cfg-VOLUME_SPIKE_MULTIPLIER': '成交量放大倍数阈值，用于确认放量信号。',
            'cfg-SIGNAL_PRICE_VOLUME_TIMEFRAME': '价格和成交量规则使用的K线周期。',
            'cfg-MACD_CROSS_ENABLED': '启用MACD交叉信号规则。',
            'cfg-MACD_MIN_ABS': 'MACD绝对值过滤阈值，过滤过弱的交叉。',
            'cfg-SIGNAL_MACD_TIMEFRAME': 'MACD规则使用的K线周期。',
            'cfg-ENABLE_REGIME_GATE': '启用市场状态门槛，避免在不适合的行情中开仓。',
            'cfg-REGIME_SCORE_THRESHOLD': '市场状态评分门槛，低于该值会更倾向拒绝开仓。',
            'cfg-TELEGRAM_COMMANDS_ENABLED': '启用后，可通过配置的 Telegram Chat ID 发送基础运维命令。',
            'cfg-TELEGRAM_COMMANDS_POLL_INTERVAL_MS': 'Telegram 命令轮询间隔，数值越小响应越快。',
            'cfg-OPEN_MAX_SPREAD': '允许开仓的最大价差，价差过大说明成交成本较高。',
            'cfg-EXECUTION_MARKET_GATE_ENABLED': '启用执行前实时市场复核；关闭后不再用实时量比、ADX和RSI硬拦截。',
            'cfg-EXECUTION_CHOP_ADX_BLOCK_BELOW': '当市场为chop且ADX低于该值时拒绝趋势开仓。',
            'cfg-EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO': '执行前要求的实时量比下限；测试网会自动封顶为0.2。',
            'cfg-EXECUTION_SHORT_RSI7_FLOOR': '做空时RSI7低于该值视为接近超卖并拒绝。',
            'cfg-EXECUTION_LONG_RSI7_CEILING': '做多时RSI7高于该值视为接近超买并拒绝。',
            'cfg-EXECUTION_MARKET_GATE_RETRY_MINUTES': '执行复核拒绝后的建议冷却时间。',
            'cfg-OPEN_LIQUIDITY_DEPTH_MULTIPLIER': '普通LLM开仓要求的订单簿深度倍数，越大越保守。',
            'cfg-SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER': '扫描器直开时要求的订单簿深度倍数。',
            'cfg-SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW': '扫描器直开是否仍使用入场窗口过滤。',
            'cfg-SCANNER_DECISION_SYMBOL_SCOPE_ENABLED': '启用后，单币触发决策只能开该币种，防止模型开错标的。',
            'cfg-SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED': '关闭时短周期信号只走直开或扫描端AI，不再兜底转主LLM。',
            'cfg-SCANNER_LOW_LIQUIDITY_MIN_GRADE': '低流动性品种进入后续信号链路的最低等级，默认S；短线进攻可设为A。',
            'cfg-SCANNER_GATE_EVENT_RETENTION_ROWS': '扫描 gate 事件表最多保留的行数，超过后按时间清理旧记录。',
            'cfg-SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS': '兼容信号归因表最多保留的行数，超过后按时间清理旧记录。',
            'cfg-MARKET_GATE_PROFILE_MODE': 'auto会按交易所、测试网和币种层级调整扫描与执行阈值；off使用原始全局阈值。',
            'cfg-TESTNET_GATE_RELAXED': '测试网环境下放宽成交量、深度和实时量比证据，但不跳过账户与持仓风控。',
            'cfg-TESTNET_DEPTH_MULTIPLIER_CAP': '测试网订单簿深度倍数封顶值。',
            'cfg-TESTNET_REALTIME_VOLUME_RATIO_CAP': '测试网执行前实时量比阈值封顶值。',
            'cfg-SCANNER_TIERED_MIN_VOLUME_BY_TIER': '按 major/medium/small 设置粗筛24h成交量门槛的JSON。',
            'cfg-SCANNER_TIERED_MAX_SPREAD_BY_TIER': '按 major/medium/small 设置粗筛价差门槛的JSON。',
            'cfg-SCANNER_TESTNET_TIERED_MIN_VOLUME': '测试网粗筛成交量门槛上限，默认0表示不因测试网成交量缺失过滤。',
            'cfg-SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT': '测试网粗筛最大价差。',
            'cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT': '小币种扫描直开仓位上限，会与全局直开上限取更保守值。',
            'cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE': '小币种扫描直开杠杆上限，会与全局直开上限取更保守值。',
            'cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT': '中等币种扫描直开仓位上限，会与全局直开上限取更保守值。',
            'cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE': '中等币种扫描直开杠杆上限，会与全局直开上限取更保守值。',
            'cfg-OPEN_SLIPPAGE_WARN_PERCENT': '开仓滑点预警阈值，超过后会记录或拦截。',
            'cfg-OPEN_SLIPPAGE_ROLLBACK_PERCENT': '开仓滑点回滚阈值，设为0表示使用预警阈值。',
            'cfg-ENABLE_IDLE_TRIAL_OVERRIDE': '空仓过久时允许小仓位试错，避免长期无交易。',
            'cfg-IDLE_TRIAL_MAX_SPREAD': '空仓试错允许的最大价差。',
            'cfg-IDLE_TRIAL_IMBALANCE_TOLERANCE': '空仓试错允许的盘口不平衡容忍度。',
            'cfg-IDLE_TRIAL_DIRECTIONAL_BIAS': '空仓试错要求的方向性偏差。',
            'cfg-PROBE_IN_CHOP_ENABLED': '横盘行情中是否允许小仓位探测。',
            'cfg-PROBE_IN_CHOP_SCORE_MIN': '横盘试探要求的最低信号评分。',
            'cfg-PROBE_IN_CHOP_VOL_RATIO_MIN': '横盘试探要求的最低量能比。',
            'cfg-PROBE_IN_CHOP_CAP_PERCENT': '横盘试探的仓位上限。',
            'cfg-PROBE_IN_CHOP_MAX_LEVERAGE': '横盘试探的杠杆上限。',
            'cfg-CHOP_HIGH_SCORE_ENABLED': '横盘但高分信号是否允许放行。',
            'cfg-CHOP_HIGH_SCORE_MIN': '横盘高分放行的最低评分。',
            'cfg-CHOP_HIGH_SCORE_CAP_PERCENT': '横盘高分放行的仓位上限。',
            'cfg-CHOP_HIGH_SCORE_MAX_LEVERAGE': '横盘高分放行的杠杆上限。',
            'cfg-GLOBAL_RISK_OVERRIDE_ENABLED': '启用后，下方全局止损、移动止盈和分批止盈会覆盖策略默认值。',
            'cfg-GLOBAL_STOP_LOSS_LOW': '受“全局风控覆盖”控制；关闭时不会覆盖策略默认止损。',
            'cfg-GLOBAL_STOP_LOSS_MID': '受“全局风控覆盖”控制；关闭时不会覆盖策略默认止损。',
            'cfg-GLOBAL_STOP_LOSS_HIGH': '受“全局风控覆盖”控制；关闭时不会覆盖策略默认止损。',
            'cfg-GLOBAL_TRAILING_STOP_L1_TRIGGER': '受“全局风控覆盖”控制；0表示该移动止盈组不覆盖策略默认。',
            'cfg-GLOBAL_TRAILING_STOP_L1_STOP_AT': '受“全局风控覆盖”控制；全局移动止盈第1级保护盈利比例。',
            'cfg-GLOBAL_TRAILING_STOP_L2_TRIGGER': '受“全局风控覆盖”控制；0表示该移动止盈组不覆盖策略默认。',
            'cfg-GLOBAL_TRAILING_STOP_L2_STOP_AT': '受“全局风控覆盖”控制；全局移动止盈第2级保护盈利比例。',
            'cfg-GLOBAL_TRAILING_STOP_L3_TRIGGER': '受“全局风控覆盖”控制；0表示该移动止盈组不覆盖策略默认。',
            'cfg-GLOBAL_TRAILING_STOP_L3_STOP_AT': '受“全局风控覆盖”控制；全局移动止盈第3级保护盈利比例。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S1_TRIGGER': '受“全局风控覆盖”控制；0表示该分批止盈组不覆盖策略默认。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT': '受“全局风控覆盖”控制；全局分批止盈第1阶段平仓比例。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S2_TRIGGER': '受“全局风控覆盖”控制；0表示该分批止盈组不覆盖策略默认。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT': '受“全局风控覆盖”控制；全局分批止盈第2阶段平仓比例。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S3_TRIGGER': '受“全局风控覆盖”控制；0表示该分批止盈组不覆盖策略默认。',
            'cfg-GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT': '受“全局风控覆盖”控制；全局分批止盈第3阶段平仓比例。',
            'cfg-AI_RISK_TOOL_GUARD_ENABLED': '限制AI通过风控工具把止损或止盈保护改得过松。',
            'cfg-AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT': 'AI设置止损时，相对策略默认最多允许放宽多少个百分点。',
            'cfg-AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT': 'AI设置移动止盈保护线时，最多允许降低多少个百分点。',
            'cfg-AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT': 'AI设置分批止盈时，每阶段最低平仓比例。',
            'cfg-TRAILING_CONFIRMATION_CHECKS': '移动止盈触发前需要连续确认的次数。',
            'cfg-STOPLOSS_CONFIRMATION_WINDOW_MS': '从首次触发起计时，须在窗口内连续确认；价格恢复立即清零。仅用于软止损，不延迟硬止损和账户风控。',
            'cfg-STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE': '中期盈利保护的 ATR 倍数；价格 ATR 乘倍数后与最小价格缓冲取较大值，再乘杠杆换算收益率。',
            'cfg-STOPLOSS_LONG_PROFIT_ATR_MULTIPLE': '长期盈利保护的 ATR 倍数；较高 ATR 可扩大缓冲，最终仍受普通止损和硬止损约束。',
            'cfg-STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT': '价格百分比，不是杠杆后 ROI。默认 1.5%，2 倍杠杆对应 3% 收益率缓冲；低 ATR 或 ATR 缺失时使用此下限。',
            'cfg-STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT': '价格百分比，不是杠杆后 ROI。默认 2%，2 倍杠杆对应 4% 收益率缓冲；低 ATR 或 ATR 缺失时使用此下限。',
            'cfg-STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS': '仅限制中期盈利保护启用时间，默认 3600 秒（1 小时）；0 表示无时间等待。普通止损、硬止损和账户风控不受影响。',
            'cfg-STOPLOSS_LONG_PROFIT_MIN_AGE_MS': '仅限制长期盈利保护启用时间，默认 14400 秒（4 小时）；0 表示无时间等待。仍需满足峰值收益启用门槛。',
            'cfg-STOPLOSS_CONFIRMATION_CHECKS': '止损触发前需要连续确认的次数。',
            'cfg-STOPLOSS_STATUS_LOG_EVERY': '每隔多少轮止损监控输出一次状态日志。',
            'cfg-PARTIAL_PROFIT_CONFIRMATION_CHECKS': '分批止盈触发前需要连续确认的次数。',
            'cfg-TRAILING_PEAK_HOLD_MS': '峰值盈利保持窗口，用于减少移动止盈误触发。',
            'cfg-MIN_PROFIT_FLOOR_PERCENT': '杠杆后收益率门槛。中长期还需峰值达到两倍实际缓冲并满足最小持仓时间，才启用盈利保护。',
            'cfg-STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT': '短线盈利保护的收益率底线；中长期同时使用 ATR 与周期最小价格缓冲，不会直接固定为此收益率。',
            'cfg-MIN_HOLD_MS_PARTIAL': '分批止盈的最小持仓时间。',
            'cfg-MIN_HOLD_MS_TRAILING': '移动止盈的最小持仓时间。',
            'cfg-MIN_HOLD_MS_STOPLOSS': '普通止损的最小持仓时间，极端止损不应依赖它。',
            'cfg-MIN_HOLD_MS_PYRAMID_ADD': '动态加仓前必须等待的最小持仓时间。',
            'cfg-MIN_HOLD_MS_DYNAMIC_REDUCE': '主动减仓前必须等待的最小持仓时间。',
            'cfg-TIME_DECAY_ENABLED': '启用后亏损仓位持有越久，止损会逐渐收紧。',
            'cfg-TIME_DECAY_PER_HOUR': '每小时收紧止损的比例。',
            'cfg-TIME_DECAY_MAX': '时间衰减最多收紧到的比例上限。',
            'cfg-TIME_DECAY_DISABLE_ON_PROFIT': '盈利仓位是否禁用时间衰减。',
            'cfg-FUNDING_RATE_MONITOR_ENABLED': '启用资金费率监控，避免资金费率持续侵蚀收益。',
            'cfg-FUNDING_RATE_WARNING_PERCENT': '资金费率预警阈值。',
            'cfg-FUNDING_RATE_CRITICAL_PERCENT': '资金费率严重阈值，可能触发AI复审或退出。',
            'cfg-FUNDING_RATE_TRIGGER_AI_REVIEW': '资金费率异常时是否触发AI复审。',
            'direct-open-enabled': '启用后高质量扫描信号可以绕过LLM直接开仓。',
            'scanner-llm-opportunity-review-enabled': '启用后，S级高分信号即使前瞻评估未pass，也会先交给LLM复核，避免错过机会。',
            'scanner-llm-opportunity-score-min': '触发S级机会复核的最低扫描评分。',
            'direct-open-min-grade': '允许直接开仓的最低信号等级。',
            'direct-open-require-direction': '开启后没有明确long/short方向的信号不会直开。',
            'direct-open-use-entry-window': '开启后会检查当前价格是否仍在信号入场窗口内。',
            'direct-open-max-leverage': '扫描直开的杠杆上限。',
            'direct-open-max-position-percent': '扫描直开单笔仓位占账户净值的总上限。',
            'direct-open-cooldown-ms': '同币种同方向直接开仓冷却时间。',
            'direct-open-rate-limit-per-minute': '每分钟允许触发的直接开仓次数上限。',
            'direct-open-ranking-enabled': '开启后先收集一个短窗口内的直开候选，再按质量排序放行Top N。',
            'direct-open-ranking-window-ms': '直开候选排序窗口，窗口结束后才执行入选信号。',
            'direct-open-top-n': '每个排序窗口最多允许多少个信号进入直接开仓。',
            'direct-open-max-per-direction': '每个排序窗口同方向最多放行数量，0表示不限制。',
            'direct-open-max-per-cluster': '每个排序窗口同板块最多放行数量，0表示不限制。',
            'short-cycle-llm-fallback-enabled': '关闭时短周期信号只走直开或扫描端AI，不再兜底转主LLM。',
            'scanner-auto-enabled': '启用后扫描信号会先由轻量AI做快速分诊，高置信才尝试小仓执行。',
            'scanner-auto-dry-run': '开启后只记录扫描端AI决策，不真实下单。',
            'scanner-auto-forward-to-trading': '开启后扫描端AI处理后仍会继续转交主交易LLM复核。',
            'scanner-auto-confidence': '扫描端AI允许真实执行的最低置信度。',
            'scanner-rest-enabled': '启用REST方式拉取扫描市场数据。',
            'scanner-ws-enabled': '启用WebSocket方式接收扫描市场数据。',
            'scanner-rest-interval': 'REST市场扫描请求间隔。',
            'scanner-process-interval': '扫描器处理候选信号的间隔。',
            'scanner-signal-cooldown': '扫描器同类信号冷却时间。',
            'cache-funding-ttl': '资金费率缓存有效期，降低交易所API压力。',
            'cache-oi-ttl': '未平仓量缓存有效期，降低交易所API压力。',
            'price-spike-percent': '反追涨/杀跌使用的价格异动阈值。',
            'volume-spike-multiplier': '反追涨/杀跌使用的成交量放大倍数。',
            'anti-chase-ema-deviation-pct': '价格偏离EMA超过该比例时，视为追价风险升高。',
            'anti-chase-consecutive-move-pct': '连续同向运动超过该比例时，触发反追价保护。',
            'anti-chase-mode': '反追价命中后的处理方式：降级、阻断或仅监控。',
            'tiered-scan-enabled': '启用分层扫描，先粗筛再精扫以减少API压力。',
            'tiered-coarse-interval': '粗筛扫描间隔。',
            'tiered-fine-interval': '精细扫描间隔。',
            'tiered-pool-size': '进入精扫候选池的最大币种数量。',
            'tiered-min-volume': '进入扫描池的最低成交额门槛。',
            'filter-preset-select': '选择一组过滤器参数预设，应用前可先预览差异。',
        };
        if (helpMap[controlId]) return helpMap[controlId];
        if (controlId?.startsWith('agg-')) return `${labelText || '聚合器参数'}：影响扫描信号评分、冲突惩罚或时序容忍。`;
        if (controlId?.startsWith('forward-')) return `${labelText || '前瞻评估参数'}：用于信号发出前评估胜率、风险收益比和不确定性。`;
        if (controlId === 'dp-pyramid-breakeven_buffer_pct') return `${labelText || '保本缓冲'}：加仓后重锚止损到入场价附近时保留的价格缓冲，数值越大越不容易被小反弹扫出。`;
        if (controlId?.startsWith('dp-pyramid-')) return `${labelText || '动态加仓参数'}：控制趋势延续时的金字塔加仓条件和规模。`;
        if (controlId?.startsWith('dp-reduce-')) return `${labelText || '主动减仓参数'}：控制趋势恶化时的主动减仓条件、比例和收益保护。`;
        if (controlId?.startsWith('dp-low-eff-')) return `${labelText || '低效持仓退出参数'}：控制长时间未展开仓位的退出条件。`;
        if (controlId?.startsWith('dp-exit-review-')) return `${labelText || '中长周期退出复核'}：控制中长期软风控退出是否先经过只读 LLM 复核。`;
        if (controlId?.startsWith('dp-arbiter-')) return `${labelText || '交易动作仲裁参数'}：控制风控周期内动作冲突的影子审计和强制执行预留。`;
        if (controlId?.startsWith('sig-clean-')) return `${labelText || '信号清理参数'}：限制信号历史清理范围，执行前建议先预览。`;
        return null;
    }
    initConfigTooltips() {
        this.configHelp = window.ConfigHelp?.install((id, text) => this.getConfigHelpText(id, text));
    }
    setupTicker() {
        const track = document.getElementById('ticker');
        const wrap = document.querySelector('.ticker-wrap');
        if (!track || !wrap) return;
        if (track.getAttribute('data-duped') === '1') return;
        const baseHTML = track.innerHTML;
        // Hidden/zero-width layouts must not trap initialization in an endless loop.
        for (let copies = 0; copies < 12 && track.scrollWidth < wrap.clientWidth; copies++) { track.innerHTML += baseHTML; }
        const unitHTML = track.innerHTML;
        track.innerHTML = unitHTML + unitHTML;
        track.setAttribute('data-duped', '1');
    }
    initListeners() {
        document.querySelectorAll('.equity-range-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.equity-range-btn').forEach((item) => item.classList.remove('active'));
                btn.classList.add('active');
                this.equityRange = btn.getAttribute('data-range') || '24h';
                this.updateChart();
            });
        });
        document.getElementById('overview-risk-link')?.addEventListener('click', () => {
            if (!this.isLoggedIn) {
                this.toggleLogin();
                return;
            }
            document.getElementById('diagnostics-tab')?.click();
            document.getElementById('diagnostics-title')?.focus();
            window.scrollTo(0, 0);
        });
        document.getElementById('dashboard-open-portfolio')?.addEventListener('click', () => {
            document.querySelector('.main-tab-btn[data-tab="tab-portfolio"]')?.click();
            document.getElementById('portfolio-title')?.focus();
            window.scrollTo(0, 0);
        });
        document.getElementById('trades-all')?.addEventListener('click', () => {
            document.getElementById('trades-symbol').value = '';
            this.tradesFilters.symbol = '';
            this.loadTradesPage(1);
        });
        document.getElementById('trades-search').onclick = () => {
            this.tradesFilters.symbol = document.getElementById('trades-symbol').value.toUpperCase();
            if (this.tradesFilters.symbol) {
                this.setTradeChartSymbolValue(this.tradesFilters.symbol);
                this.loadTradeChart();
            }
            this.loadTradesPage(1);
        };
        document.getElementById('trades-symbol')?.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') document.getElementById('trades-search')?.click();
        });
        document.getElementById('trades-prev').onclick = () => { if(this.tradesPage > 1) this.loadTradesPage(this.tradesPage - 1); };
        document.getElementById('trades-next').onclick = () => { this.loadTradesPage(this.tradesPage + 1); };
        document.getElementById('trade-chart-refresh')?.addEventListener('click', () => this.loadTradeChart());
        document.getElementById('trade-chart-timeframe')?.addEventListener('change', () => this.loadTradeChart());
        const chartInput = document.getElementById('trade-chart-symbol');
        const chartSearch = document.getElementById('trade-chart-symbol-search');
        const selectSymbol = () => {
            if (!chartInput) return;
            const symbol = this.normalizeChartSymbol(chartInput.value);
            if (!symbol) return;
            const filterEl = document.getElementById('trades-symbol');
            if (filterEl) filterEl.value = symbol;
            this.tradesFilters.symbol = symbol;
            this.loadTradeChart();
            this.loadTradesPage(1);
        };
        chartInput?.addEventListener('change', selectSymbol);
        chartSearch?.addEventListener('input', (event) => {
            this.tradeSymbolCatalog.searchQuery = String(event.target.value || '').trim();
            this.renderTradeChartSymbolOptions({ force: true });
        });
        chartSearch?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                if (!chartInput) return;
                const picked = chartInput.value;
                if (picked) {
                    selectSymbol();
                    chartSearch.blur();
                }
            } else if (event.key === 'Escape' && chartSearch.value) {
                event.preventDefault();
                chartSearch.value = '';
                this.tradeSymbolCatalog.searchQuery = '';
                this.renderTradeChartSymbolOptions({ force: true });
            }
        });
        void this.loadTradeSymbolCatalog();
        document.getElementById('trade-chart-latest')?.addEventListener('click', () => this.showLatestCandles());
        document.getElementById('portfolio-show-reconciliation')?.addEventListener('click', event => {
            const panel = document.getElementById('portfolio-reconciliation');
            panel.hidden = !panel.hidden;
            event.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
            if (!panel.hidden) panel.focus();
        });
        document.getElementById('position-order')?.addEventListener('change', () => {
            this.syncPositionOrderControl();
            this.loadPositionsData();
        });
        document.getElementById('portfolio-asset-filter')?.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-portfolio-asset]');
            if (btn) this.setPortfolioAssetFilter(btn.dataset.portfolioAsset || 'all');
        });
        this.syncPositionOrderControl();
        document.getElementById('position-switch')?.addEventListener('click', event => {
            const expanded = event.currentTarget.getAttribute('aria-expanded') === 'true';
            event.currentTarget.setAttribute('aria-expanded', String(!expanded));
        });
        document.getElementById('reconciliation-refresh')?.addEventListener('click', () => {
            this.loadTradeReconciliations();
            this.loadStartupTradeStateCheck(true);
        });
        document.getElementById('decisions-prev').onclick = () => { if(this.decisionsPage > 1) { this.decisionsPage--; this.loadDecisionsHistory(); } };
        document.getElementById('decisions-next').onclick = () => { this.decisionsPage++; this.loadDecisionsHistory(); };
        document.getElementById('decisions-search-btn')?.addEventListener('click', () => this.applyDecisionSearch());
        document.getElementById('decisions-clear')?.addEventListener('click', () => {
            const input = document.getElementById('decisions-search');
            if (input) input.value = '';
            this.applyDecisionSearch();
        });
        document.getElementById('decisions-search')?.addEventListener('input', (event) => {
            clearTimeout(this._decisionSearchTimer);
            this._decisionSearchTimer = setTimeout(() => {
                this.decisionFilters.q = event.target.value.trim();
                this.decisionsPage = 1;
                this.loadDecisionsHistory();
            }, 350);
        });
        document.getElementById('decisions-search')?.addEventListener('keypress', (event) => {
            if (event.key === 'Enter') this.applyDecisionSearch();
        });
        document.getElementById('decision-content')?.addEventListener('click', (event) => {
            if (event.target.closest('[data-open-latest-decision]')) {
                this.openDecisionLog(this.latestDecisionLog, '最新判断');
            }
        });
        document.getElementById('decision-modal-close').onclick = () => this.closeDecisionModal();
        document.getElementById('decision-modal')?.addEventListener('keydown', (event) => {
            if (event.key !== 'Tab') return;
            const controls = Array.from(event.currentTarget.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex="0"]'))
                .filter(element => !element.disabled && element.getClientRects().length);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            this.closeDecisionModal();
            this.closeConfigBackupImportConfirm();
        });

        // 配置面板事件绑定（需登录态）
        document.getElementById('cfg-load').onclick = () => { this.loadRuntimeConfig(); this.loadDynamicPositionConfig(); };
        document.getElementById('news-insight-refresh')?.addEventListener('click', () => this.runNewsInsightNow());
        document.getElementById('news-calendar-sync')?.addEventListener('click', () => this.syncMacroCalendarNow());
        document.getElementById('init-data-btn')?.addEventListener('click', () => this.openInitializeDataConfirm());
        document.getElementById('config-goto-quick-presets-btn')?.addEventListener('click', () => {
            const quickTabBtn = document.querySelector('#config-categories .tab-btn[data-tab="tab-quick-setup"]');
            if (quickTabBtn) quickTabBtn.click();
            const presets = document.getElementById('qs-presets-grid');
            if (presets) setTimeout(() => presets.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
        });
        document.getElementById('config-backup-export-btn')?.addEventListener('click', () => this.exportConfigBackup());
        document.getElementById('config-backup-import-btn')?.addEventListener('click', () => this.openConfigBackupFilePicker());
        document.getElementById('config-backup-file')?.addEventListener('change', (event) => this.handleConfigBackupFileSelect(event));
        document.getElementById('reset-config-btn')?.addEventListener('click', () => this.openResetConfigConfirm());
        document.getElementById('reset-data-btn')?.addEventListener('click', () => this.openResetDataConfirm());
        const configMaintenanceMenu = document.querySelector('.config-maintenance-menu');
        if (configMaintenanceMenu) {
            // 中文注释：维护菜单是压缩配置页顶部空间的入口，执行动作或点到外部后自动收起。
            configMaintenanceMenu.querySelectorAll('button').forEach((btn) => {
                btn.addEventListener('click', () => { configMaintenanceMenu.open = false; });
            });
            document.addEventListener('click', (event) => {
                if (!configMaintenanceMenu.open || configMaintenanceMenu.contains(event.target)) return;
                configMaintenanceMenu.open = false;
            });
        }

        // 中文注释：动态仓位配置（需登录态）
        const initCancel = document.getElementById('init-data-cancel');
        const initConfirm = document.getElementById('init-data-confirm');
        if (initCancel) initCancel.onclick = () => this.closeInitializeDataConfirm();
        if (initConfirm) initConfirm.onclick = () => this.executeInitializeData();
        const resetCancel = document.getElementById('reset-data-cancel');
        const resetConfirm = document.getElementById('reset-data-confirm');
        if (resetCancel) resetCancel.onclick = () => this.closeResetDataConfirm();
        if (resetConfirm) resetConfirm.onclick = () => this.executeResetData();
        const resetConfigCancel = document.getElementById('reset-config-cancel');
        const resetConfigConfirm = document.getElementById('reset-config-confirm');
        if (resetConfigCancel) resetConfigCancel.onclick = () => this.closeResetConfigConfirm();
        if (resetConfigConfirm) resetConfigConfirm.onclick = () => this.executeResetConfig();
        const configBackupImportCancel = document.getElementById('config-backup-import-cancel');
        const configBackupImportConfirm = document.getElementById('config-backup-import-confirm');
        if (configBackupImportCancel) configBackupImportCancel.onclick = () => this.closeConfigBackupImportConfirm();
        if (configBackupImportConfirm) configBackupImportConfirm.onclick = () => this.importConfigBackup();

        // 中文注释：熔断重置按钮
        document.getElementById('cb-reset-btn').onclick = () => this.openCircuitBreakerResetConfirm();
        const cbResetCancel = document.getElementById('cb-reset-cancel');
        const cbResetConfirm = document.getElementById('cb-reset-confirm');
        if (cbResetCancel) cbResetCancel.onclick = () => this.closeCircuitBreakerResetConfirm();
        if (cbResetConfirm) cbResetConfirm.onclick = () => this.resetCircuitBreaker();

        // 中文注释：编辑按钮逻辑（登录后可在编辑和只读之间切换）
        const editBtn = document.getElementById('cfg-edit');
        if (editBtn) {
            editBtn.onclick = () => {
                if (this.configLocked) return;
                if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
                if (this.isConfigEditable) {
                    this.isConfigEditable = false;
                    this.setConfigReadOnly(true);
                    editBtn.textContent = '编辑';
                    editBtn.style.borderColor = '#888';
                    editBtn.style.color = '#888';
                    this.showToast('CONFIG', '已退出编辑模式', 'success');
                    return;
                }
                this.isConfigEditable = true;
                this.setConfigReadOnly(false);
                editBtn.textContent = '只读';
                editBtn.style.borderColor = 'var(--neon-cyan)';
                editBtn.style.color = 'var(--neon-cyan)';
                this.showToast('CONFIG', '已进入编辑模式', 'success');
            };
        }

        // 持仓表格事件委托（管理抽屉 + 平仓 + K线定位 + AI决策联动），消除内联 onclick XSS 风险
        document.getElementById('positions-body')?.addEventListener('click', (event) => {
            const manageBtn = event.target.closest('[data-manage-position="1"]');
            if (manageBtn) {
                const key = manageBtn.dataset.manageKey || manageBtn.closest('tr')?.dataset?.posKey || '';
                const target = (this._portfolioPositions || []).find((p) => this.posKey(p.symbol, p.side, p.positionUid || p.position_uid) === key);
                if (target && window.PositionOpsDrawer) {
                    window.PositionOpsDrawer.openPosition(target, 'protection');
                }
                return;
            }
            const closeBtn = event.target.closest('[data-close-position="1"]');
            if (closeBtn) {
                this.closePosition(closeBtn.dataset.closeSymbol || '', closeBtn.dataset.closeSide || '', closeBtn.dataset.closeUid || '');
                return;
            }
            const row = event.target.closest('[data-pos-key]');
            const klineBtn = event.target.closest('[data-jump-kline]') ||
                (!event.target.closest('button') && row?.querySelector('[data-jump-kline]'));
            if (klineBtn) {
                const sym = klineBtn.dataset.jumpKline || '';
                this._selectedPositionKey = klineBtn.closest('tr').dataset.posKey;
                document.getElementById('position-switch')?.setAttribute('aria-expanded','false');
                this.setTradeChartSymbolValue(sym, { triggerChange: true });
                document.querySelector('.portfolio-trades-section').scrollIntoView({block:'nearest'});
                return;
            }
            const aiBtn = event.target.closest('[data-jump-ai]');
            if (aiBtn) {
                const sym = aiBtn.dataset.jumpAi || '';
                if (this.isUsEquityTradeSymbol(sym) && window.AiDecisionWorkbench?.openEquityAudit) {
                    window.AiDecisionWorkbench.openEquityAudit();
                    return;
                }
                window.QuantUI?.AppNav?.go({ tab: 'tab-ai-logs', symbol: sym });
                return;
            }
            if (event.target.closest('[data-jump-equity="1"]')) {
                window.QuantUI?.AppNav?.go({ tab: 'tab-tokenized-equities' });
                return;
            }
            if (event.target.closest('[data-jump-quant="1"], [data-jump-scan="1"]')) {
                window.QuantUI?.AppNav?.go({ tab: 'tab-quant' });
            }
        });
        // 活动挂单列表事件委托：点击或键盘回车切换对应合约K线并高亮挂单价位线
        const handleOpenOrderJump = (row) => {
            const sym = row?.dataset?.openOrderSymbol || '';
            if (!sym) return;
            this.setTradeChartSymbolValue(sym, { triggerChange: true });
            document.querySelector('.portfolio-trades-section')?.scrollIntoView({ block: 'nearest' });
        };
        const orderForAction = (button, id) => {
            const symbol = button.closest('[data-open-order-symbol]')?.dataset.openOrderSymbol;
            if (!symbol || !id) return null;
            const matches = (this._portfolioOpenOrders || []).filter(o =>
                String(o.id) === id && this.normalizeChartSymbol(o.symbol) === symbol);
            if (matches.length !== 1) return null;
            const order = matches[0];
            // Use the local primary key when available, even if another contract has the same exchange ID.
            return order.restingOrderId ? { ...order, id: order.restingOrderId } : order;
        };
        document.getElementById('open-orders-list')?.addEventListener('click', (event) => {
            const modBtn = event.target.closest('[data-order-modify]');
            if (modBtn) {
                event.stopPropagation();
                const ord = orderForAction(modBtn, modBtn.dataset.orderModify);
                if (ord && window.PositionOpsDrawer) window.PositionOpsDrawer.openModifyRestingOrder(ord);
                return;
            }
            const cancelBtn = event.target.closest('[data-order-cancel]');
            if (cancelBtn) {
                event.stopPropagation();
                const ord = orderForAction(cancelBtn, cancelBtn.dataset.orderCancel);
                if (ord && window.PositionOpsDrawer) window.PositionOpsDrawer.cancelOrder(ord);
                return;
            }
            handleOpenOrderJump(event.target.closest('[data-open-order-symbol]'));
        });
        document.getElementById('open-orders-list')?.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const row = event.target.closest('[data-open-order-symbol]');
            if (!row) return;
            event.preventDefault();
            handleOpenOrderJump(row);
        });
        // K线快捷周期胶囊、标记显示开关与交易记录导出 CSV
        const tfSelect = document.getElementById('trade-chart-timeframe');
        const syncTfPills = (val) => {
            const extraLabel = tfSelect?.closest('label')?.querySelector('span');
            if (extraLabel) extraLabel.textContent = ['5m','15m','1h','4h'].includes(val) ? '更多 ▾' : val + ' ▾';
            document.querySelectorAll('[data-trade-tf]').forEach((btn) => {
                btn.classList.toggle('is-active', btn.dataset.tradeTf === val);
                btn.setAttribute('aria-pressed', String(btn.dataset.tradeTf === val));
            });
        };
        document.querySelectorAll('[data-trade-tf]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const tf = btn.dataset.tradeTf;
                if (!tf || !tfSelect) return;
                tfSelect.value = tf;
                syncTfPills(tf);
                tfSelect.dispatchEvent(new Event('change', { bubbles: true }));
            });
        });
        if (tfSelect) syncTfPills(tfSelect.value);
        tfSelect?.addEventListener('change', () => syncTfPills(tfSelect.value));
        const markerToggle = document.getElementById('trade-marker-toggle');
        markerToggle?.addEventListener('click', () => {
            const layer = document.getElementById('trade-marker-layer');
            if (!layer) return;
            const hidden = layer.classList.toggle('is-hidden');
            this._tradeChartKit?.setTradesVisible(!hidden);
            markerToggle.setAttribute('aria-pressed', String(!hidden));
            markerToggle.classList.toggle('is-off', hidden);
            markerToggle.title = hidden ? '显示成交标记' : '隐藏成交标记';
            this.hideTradeTooltip();
        });
        document.getElementById('trades-export-csv')?.addEventListener('click', () => {
            const table = document.querySelector('#tab-portfolio .portfolio-trades-table');
            window.QuantUI?.TableKit?.exportTableCsv?.(table, 'quant-trades');
        });
        document.getElementById('dash-position-list')?.addEventListener('click', (event) => {
            if (event.target.closest('[data-open-portfolio-all="1"]')) {
                window.QuantUI?.AppNav?.go({ tab: 'tab-portfolio' });
                return;
            }
            const row = event.target.closest('[data-dash-symbol]');
            if (row && row.dataset.dashSymbol) {
                window.QuantUI?.AppNav?.go({ tab: 'tab-portfolio', symbol: row.dataset.dashSymbol });
            }
        });
        // 配置子 Tab 切换已由 tabs.js 统一接管，此处不再重复绑定避免双触发

        document.getElementById('portfolio-open-analytics')?.addEventListener('click', () => {
            if (window.QuantUI?.AppNav?.go) window.QuantUI.AppNav.go({ tab: 'tab-analytics' });
            else document.getElementById('analytics-tab')?.click();
        });
        document.getElementById('scanner-perf-open')?.addEventListener('click', () => this.openScannerPerfModal());
        document.getElementById('scanner-perf-close')?.addEventListener('click', () => this.closeScannerPerfModal());
        document.getElementById('scanner-review-run')?.addEventListener('click', () => this.runScannerLlmReview());
        document.getElementById('scanner-review-refresh')?.addEventListener('click', () => this.loadScannerReviewSuggestions());
        document.getElementById('scanner-review-body')?.addEventListener('click', (event) => this.handleScannerReviewAction(event));
        document.getElementById('tokenized-refresh')?.addEventListener('click', () => this.loadTokenizedStockContracts({ force: true }));
        document.getElementById('tokenized-contract-refresh')?.addEventListener('click', () => this.loadTokenizedStockContracts({ force: true }));
        document.getElementById('tokenized-contract-market-reload')?.addEventListener('click', async () => {
            const id = 'tokenized-contract-market-reload';
            this.setPaperButtonLoading(id, true, '刷新中');
            try {
                await this.loadTokenizedContractMarketPanels({ silent: false, force: true });
            } finally {
                this.setPaperButtonLoading(id, false);
            }
        });
        document.getElementById('tokenized-contract-decision-run')?.addEventListener('click', () => this.runTokenizedStockContractDecisionNow());
        document.getElementById('tokenized-contract-positions-body')?.addEventListener('click', (event) => {
            const button = event.target.closest('[data-tokenized-contract-close]');
            if (button) this.closeTokenizedStockContractPosition(button.dataset.tokenizedContractClose);
        });
        document.getElementById('tokenized-contract-symbol')?.addEventListener('change', (event) => {
            this.tokenizedStockContracts.selectedSymbol = event.target.value || 'SPAXUSDT';
            this.loadTokenizedContractMarketPanels({ force: true });
        });
        document.getElementById('tokenized-contract-timeframe')?.addEventListener('change', (event) => {
            this.tokenizedStockContracts.timeframe = event.target.value || '5m';
            this.loadTokenizedContractCandles({ force: true });
        });
        document.querySelectorAll('[data-tokenized-contract-tab-target]').forEach((button) => {
            button.addEventListener('click', () => this.setTokenizedContractTab(button.dataset.tokenizedContractTabTarget || 'dashboard'));
        });
        document.getElementById('tokenized-contract-config-save')?.addEventListener('click', () => this.saveTokenizedContractConfig());
        document.getElementById('tokenized-contract-context-run')?.addEventListener('click', () => this.runTokenizedContractContextNow());
        document.getElementById('tokenized-contract-underlying-map-generate')?.addEventListener('click', () => this.renderTokenizedContractUnderlyingMapRows({ forceDefaults: true }));
        document.getElementById('tokenized-contract-underlying-map-rows')?.addEventListener('input', () => this.syncTokenizedContractUnderlyingMapHidden());
        ['change', 'blur'].forEach((eventName) => {
            document.getElementById('tokenized-contract-config-watchlist')?.addEventListener(eventName, () => this.renderTokenizedContractUnderlyingMapRows());
        });
        document.getElementById('tokenized-check-risk')?.addEventListener('click', () => this.checkTokenizedEquityRisk());
        document.getElementById('tokenized-buy-paper')?.addEventListener('click', () => this.buyTokenizedEquityPaperFromForm());
        document.getElementById('tokenized-trend-refresh')?.addEventListener('click', () => this.loadTokenizedTrend(this.getTokenizedSelectedSymbol()));
        document.getElementById('tokenized-symbol-input')?.addEventListener('keypress', (event) => {
            if (event.key === 'Enter') this.selectTokenizedSymbol(event.target.value);
        });
        document.getElementById('tokenized-symbol-input')?.addEventListener('change', (event) => this.selectTokenizedSymbol(event.target.value));
        document.getElementById('tokenized-assets-body')?.addEventListener('click', (event) => this.handleTokenizedAssetAction(event));
        document.getElementById('tokenized-positions-body')?.addEventListener('click', (event) => this.handleTokenizedPositionAction(event));
        document.getElementById('tokenized-rebalance-body')?.addEventListener('click', (event) => this.handleTokenizedSuggestionAction(event));
        document.getElementById('tokenized-exit-body')?.addEventListener('click', (event) => this.handleTokenizedSuggestionAction(event));
        document.getElementById('paper-refresh')?.addEventListener('click', () => this.refreshPaperTrading());
        document.getElementById('paper-save')?.addEventListener('click', () => this.savePaperTradingConfig());
        document.getElementById('paper-close-all')?.addEventListener('click', () => this.closeAllPaperTradingPositions());
        document.getElementById('paper-reset')?.addEventListener('click', () => this.resetPaperTrading());
        ['paper-reset-balance-input', 'paper-fee-rate-input', 'paper-tick-interval-input'].forEach((id) => {
            document.getElementById(id)?.addEventListener('input', (event) => {
                event.currentTarget.dataset.touched = '1';
            });
        });
        document.getElementById('paper-enabled-input')?.addEventListener('change', (event) => {
            event.currentTarget.dataset.touched = '1';
        });
        document.querySelectorAll('[data-paper-trades-view]').forEach((button) => {
            button.addEventListener('click', () => this.setPaperTradesView(button.dataset.paperTradesView));
        });
        document.getElementById('paper-engine-filter')?.addEventListener('change', () => {
            this.paperTradesPage = 1;
            this.loadPaperTradingStatus({ force: true, withTrades: true });
        });
        document.getElementById('paper-trades-prev')?.addEventListener('click', () => {
            if (this.paperTradesPage <= 1) return;
            this.paperTradesPage -= 1;
            this.loadPaperTradingTrades();
        });
        document.getElementById('paper-trades-next')?.addEventListener('click', () => {
            const maxPage = Math.max(1, Math.ceil((this.paperTradesTotal || 0) / this.paperTradesPageSize));
            if (this.paperTradesPage >= maxPage) return;
            this.paperTradesPage += 1;
            this.loadPaperTradingTrades();
        });
        document.getElementById('paper-action-confirm-cancel')?.addEventListener('click', () => this.resolvePaperActionConfirm(false));
        document.getElementById('paper-action-confirm-ok')?.addEventListener('click', () => this.resolvePaperActionConfirm(true));
        document.getElementById('notification-test-btn')?.addEventListener('click', () => this.testNotification());
        document.getElementById('llm-config-test-btn')?.addEventListener('click', () => this.testLLMConfig());
        document.getElementById('telegram-chat-id-guide-btn')?.addEventListener('click', () => this.loadTelegramChatIdGuide());

        this.bindOperationModeControls();
        document.getElementById('ops-mode-normal')?.addEventListener('click', () => this.setOpsSafetyMode('normal'));
        document.getElementById('ops-mode-pause')?.addEventListener('click', () => this.setOpsSafetyMode('pause_new_positions'));
        document.getElementById('ops-mode-close-only')?.addEventListener('click', () => this.setOpsSafetyMode('close_only'));
        document.getElementById('ops-risk-drill-run')?.addEventListener('click', () => this.runRiskDrill());

        // 中文注释：平仓确认弹窗事件绑定
        const ccCancel = document.getElementById('close-confirm-cancel');
        const ccConfirm = document.getElementById('close-confirm-confirm');
        if (ccCancel) ccCancel.onclick = () => {
            // 中文注释：取消平仓时回滚状态（按符号+方向），移除 CLOSING 标签并刷新
            const info = this._pendingCloseSymbol;
            document.getElementById('close-confirm-modal').classList.remove('show');
            if (info && this._closingSymbols) {
                const key = this.posKey(info.symbol, info.side, info.positionUid);
                if (this._closingSymbols.has(key)) this._closingSymbols.delete(key);
            }
            this._pendingCloseSymbol = null;
            try { this.loadPositionsData(); } catch {}
        };
        if (ccConfirm) ccConfirm.onclick = async () => {
            document.getElementById('close-confirm-modal').classList.remove('show');
            await this.executeClosePosition();
        };
    }
    async loadPaperTradingTick() {
        try {
            const token = sessionStorage.getItem('auth_token');
            if (!token) return;
            const symbols = Array.from(this.cryptoPrices.keys()).join(',') || 'BTC,ETH,SOL,BNB,XRP,DOGE';
            const priceRes = await fetch(`/api/prices?symbols=${encodeURIComponent(symbols)}`);
            const priceData = await priceRes.json();
            await fetch('/api/paper-trading/tick', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ prices: priceData.prices || {} })
            });
            await this.loadPaperTradingStatus();
        } catch (e) {}
    }

    openScannerPerfModal() {
        if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const modal = document.getElementById('scanner-perf-modal');
        if (modal) modal.classList.add('show');
        this.loadScannerPerf();
    }

    closeScannerPerfModal() {
        const modal = document.getElementById('scanner-perf-modal');
        if (modal) modal.classList.remove('show');
    }

    clearPaperStatusRefresh() {
        if (this.paperStatusTimer) {
            clearTimeout(this.paperStatusTimer);
            this.paperStatusTimer = null;
        }
    }

    schedulePaperStatusRefresh() {
        this.clearPaperStatusRefresh();
        if (!this._isPageVisible || !this.isActiveTab('tab-paper')) return;
        const configured = Number(this.paperConfig?.tickIntervalMs || 30000);
        const interval = Math.max(15000, Math.min(30000, Number.isFinite(configured) ? configured : 30000));
        this.paperStatusTimer = setTimeout(() => {
            if (!this._isPageVisible || !this.isActiveTab('tab-paper')) {
                this.clearPaperStatusRefresh();
                return;
            }
            this.loadPaperTradingStatus({ silent: true, withTrades: true });
        }, interval);
    }

    async refreshPaperTrading() {
        await this.loadPaperTradingStatus({ withTrades: true, force: true });
    }

    shouldUpdatePaperInput(input) {
        return input && !input.dataset.touched && document.activeElement !== input;
    }

    clearPaperInputTouched() {
        ['paper-enabled-input', 'paper-reset-balance-input', 'paper-fee-rate-input', 'paper-tick-interval-input'].forEach((id) => {
            const input = document.getElementById(id);
            if (input) delete input.dataset.touched;
        });
    }

    setPaperButtonLoading(id, loading, loadingText = '处理中...') {
        const btn = document.getElementById(id);
        if (!btn) return;
        if (!btn.dataset.defaultText) btn.dataset.defaultText = QuantI18n.sourceText(btn) || '';
        btn.disabled = !!loading;
        btn.textContent = loading ? loadingText : btn.dataset.defaultText;
    }

    formatPaperMoney(value, suffix = ' USDT') {
        const num = Number(value || 0);
        return `${Number.isFinite(num) ? num.toFixed(2) : '0.00'}${suffix}`;
    }

    formatPaperSignedMoney(value) {
        const num = Number(value || 0);
        const safe = Number.isFinite(num) ? num : 0;
        return `${safe >= 0 ? '+' : ''}${safe.toFixed(2)} USDT`;
    }

    normalizeTokenizedSymbol(value) {
        const cleaned = String(value || '').trim().replace(/[/_-]?USD[T]?$/i, '').replace(/[^a-zA-Z0-9]/g, '');
        if (!cleaned) return '';
        return `${cleaned.replace(/x$/i, '').toUpperCase()}x`;
    }

    formatTokenizedQuantity(value) {
        const num = Number(value || 0);
        if (!Number.isFinite(num) || num <= 0) return '--';
        if (num >= 1) return num.toFixed(4);
        return num.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    }

    formatTokenizedPct(value) {
        const num = Number(value || 0);
        if (!Number.isFinite(num)) return '--';
        return `${(num * 100).toFixed(1)}%`;
    }

    getTokenizedSelectedSymbol() {
        const inputSymbol = document.getElementById('tokenized-symbol-input')?.value || this.tokenizedEquities.selectedSymbol || 'AAPLx';
        return this.normalizeTokenizedSymbol(inputSymbol) || 'AAPLx';
    }

    setTokenizedSelectedSymbol(symbol) {
        const normalized = this.normalizeTokenizedSymbol(symbol || 'AAPLx') || 'AAPLx';
        this.tokenizedEquities.selectedSymbol = normalized;
        const input = document.getElementById('tokenized-symbol-input');
        if (input) input.value = normalized;
        this.setTxt('tokenized-trend-symbol', normalized);
        return normalized;
    }

    async loadTokenizedTrend(symbol, options = {}) {
        const { silent = false } = options;
        const selected = this.setTokenizedSelectedSymbol(symbol || this.getTokenizedSelectedSymbol());
        this.ensureTokenizedTrendChartInitialized();
        this.setTxt('tokenized-selected-change', '加载中');
        this.toggleTokenizedTrendEmpty(true, '加载趋势中...');
        try {
            const res = await fetch(`/api/tokenized-equities/trend?symbol=${encodeURIComponent(selected)}&hours=168&limit=500`);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '趋势加载失败');
            this.tokenizedEquities.trend = data;
            this.renderTokenizedSelectedSummary(selected);
            this.renderTokenizedTrendChart();
        } catch (error) {
            this.tokenizedEquities.trend = { symbol: selected, points: [], referencePoints: [] };
            this.renderTokenizedSelectedSummary(selected);
            this.renderTokenizedTrendChart();
            if (!silent) this.showToast('TOKENIZED', error.message || '趋势加载失败', 'error');
        }
    }

    renderTokenizedSelectedSummary(symbol = this.getTokenizedSelectedSymbol()) {
        const selected = this.normalizeTokenizedSymbol(symbol) || 'AAPLx';
        const instrument = (this.tokenizedEquities.instruments || []).find((item) => item.symbol === selected);
        const quote = this.tokenizedEquities.quotes.get(selected);
        const proof = this.tokenizedEquities.proofs.get(selected);
        const health = (this.tokenizedEquities.health || []).find((item) => item.symbol === selected);
        const reference = this.tokenizedEquities.references.get(selected) || health?.reference;
        const multiplier = Number(quote?.multiplier || instrument?.multiplier || 1) || 1;
        const price = Number(quote?.price || 0) * multiplier;
        const referencePrice = Number(reference?.price || 0);
        const trend = this.tokenizedEquities.trend?.symbol === selected ? this.tokenizedEquities.trend : null;
        const points = Array.isArray(trend?.points) ? trend.points : [];
        const firstPoint = points.find((item) => Number(item.price) > 0);
        const lastPoint = [...points].reverse().find((item) => Number(item.price) > 0);
        const changePct = firstPoint && lastPoint && Number(firstPoint.price) > 0
            ? (Number(lastPoint.price) - Number(firstPoint.price)) / Number(firstPoint.price)
            : NaN;
        const deviation = Number.isFinite(Number(health?.priceDeviationPct))
            ? Number(health.priceDeviationPct)
            : (price > 0 && referencePrice > 0 ? (price - referencePrice) / referencePrice : NaN);
        const reserveRatio = Number(proof?.reserveRatio || 0);
        const reserveText = proof?.status
            ? `${proof.status}${reserveRatio > 0 ? ` ${reserveRatio.toFixed(3)}x` : ''}`
            : '--';
        this.setTxt('tokenized-trend-symbol', selected);
        this.setTxt('tokenized-selected-underlying', instrument?.underlyingSymbol || selected.replace(/x$/i, ''));
        this.setTxt('tokenized-selected-price', price > 0 ? `$${price.toFixed(2)}` : '--');
        this.setTxt('tokenized-selected-reference', referencePrice > 0 ? `$${referencePrice.toFixed(2)}` : '--');
        this.setTokenizedToneText('tokenized-selected-deviation', Number.isFinite(deviation) ? `${deviation >= 0 ? '+' : ''}${(deviation * 100).toFixed(2)}%` : '--', Number.isFinite(deviation) ? (Math.abs(deviation) <= 0.05 ? 'positive' : 'negative') : undefined);
        this.setTxt('tokenized-selected-reserve', reserveText);
        this.setTokenizedToneText('tokenized-selected-change', Number.isFinite(changePct) ? `${changePct >= 0 ? '+' : ''}${(changePct * 100).toFixed(2)}%` : '--', Number.isFinite(changePct) ? (changePct >= 0 ? 'positive' : 'negative') : undefined);
    }

    setTokenizedToneText(id, text, tone) {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = text;
        el.classList.remove('paper-num-positive', 'paper-num-negative');
        if (tone === 'positive') el.classList.add('paper-num-positive');
        if (tone === 'negative') el.classList.add('paper-num-negative');
    }

    normalizeTokenizedTrendSeriesData(points, valueKey = 'price') {
        const byTime = new Map();
        (Array.isArray(points) ? points : []).forEach((point) => {
            const time = Math.floor(Number(point?.time));
            const value = Number(point?.[valueKey]);
            if (!Number.isSafeInteger(time) || time <= 0) return;
            if (!Number.isFinite(value) || value <= 0) return;
            byTime.set(time, { time, value });
        });
        return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    }

    renderTokenizedTrendChart() {
        if (!this.tokenizedTrendChartInstance || !this.tokenizedTrendAreaSeries || !this.tokenizedTrendChartContainer) return;
        const width = this.tokenizedTrendChartContainer.clientWidth;
        const height = this.tokenizedTrendChartContainer.clientHeight;
        if (width <= 0 || height <= 0) {
            this.scheduleTokenizedTrendRender(160);
            return;
        }
        this.tokenizedTrendChartInstance.applyOptions({ width, height });
        const selected = this.tokenizedEquities.selectedSymbol || 'AAPLx';
        const trend = this.tokenizedEquities.trend?.symbol === selected ? this.tokenizedEquities.trend : null;
        const priceData = this.normalizeTokenizedTrendSeriesData(trend?.points, 'price');
        const referenceData = this.normalizeTokenizedTrendSeriesData(trend?.referencePoints, 'price');
        const prices = [...priceData, ...referenceData].map((point) => point.value);
        const basePrice = prices.length ? Math.min(...prices) : 1;
        const precision = this.getChartPricePrecision(basePrice);
        const priceFormat = {
            type: 'custom',
            minMove: 10 ** -precision,
            formatter: (price) => this.formatChartPrice(price)
        };
        try {
            this.tokenizedTrendAreaSeries.applyOptions({ priceFormat });
            this.tokenizedTrendReferenceSeries?.applyOptions({ priceFormat });
            this.tokenizedTrendAreaSeries.setData(priceData);
            this.tokenizedTrendReferenceSeries?.setData(referenceData);
        } catch (error) {
            console.warn('代币化股票趋势图数据被跳过', error);
            this.tokenizedTrendAreaSeries.setData([]);
            this.tokenizedTrendReferenceSeries?.setData([]);
            this.toggleTokenizedTrendEmpty(true, '趋势数据异常，已跳过绘制');
            return;
        }
        if (!priceData.length) {
            this.toggleTokenizedTrendEmpty(true, '暂无缓存趋势数据');
            return;
        }
        this.toggleTokenizedTrendEmpty(false);
        this.tokenizedTrendChartInstance.timeScale().fitContent();
    }

    toggleTokenizedTrendEmpty(show, text = '') {
        const empty = document.getElementById('tokenized-trend-empty');
        if (!empty) return;
        if (text) empty.textContent = text;
        empty.classList.toggle('is-hidden', !show);
    }

    selectTokenizedSymbol(symbol, options = {}) {
        const selected = this.setTokenizedSelectedSymbol(symbol);
        this.renderTokenizedSelectedSummary(selected);
        if (options.checkRisk) this.checkTokenizedEquityRisk();
        else this.loadTokenizedTrend(selected, { silent: true });
    }

    async loadTokenizedEquities(options = {}) {
        const { silent = true, force = false } = options || {};
        return this.loadTokenizedStockContracts({ silent, force });
    }

    async loadLegacyTokenizedEquities(options = {}) {
        const { silent = false, force = false, deferRemote = false } = options;
        void this.loadTokenizedStockContracts({ silent: true });
        if (this.tokenizedEquities.loading && !force) return;
        this.tokenizedEquities.loading = true;
        if (!silent) this.setPaperButtonLoading('tokenized-refresh', true, '刷新中');
        try {
            const [instrumentsRes, statusRes, policyRes, watchlistRes, rebalancePolicyRes, autoStateRes, performanceRes] = await Promise.all([
                fetch(`/api/tokenized-equities/instruments?refresh=${force && !deferRemote ? '1' : '0'}`),
                fetch('/api/tokenized-equities/paper/status?page=1&pageSize=20'),
                fetch('/api/tokenized-equities/auto-policy'),
                fetch('/api/tokenized-equities/watchlist'),
                fetch('/api/tokenized-equities/rebalance-policy'),
                fetch('/api/tokenized-equities/auto-state'),
                fetch('/api/tokenized-equities/performance')
            ]);
            const instrumentsData = await instrumentsRes.json();
            const statusData = await statusRes.json();
            const policyData = await policyRes.json();
            const watchlistData = await watchlistRes.json();
            const rebalancePolicyData = await rebalancePolicyRes.json();
            const autoStateData = await autoStateRes.json();
            const performanceData = await performanceRes.json();
            if (!instrumentsData.success && !statusData.success) {
                throw new Error(instrumentsData.error || statusData.error || '代币化股票数据加载失败');
            }
            const instruments = Array.isArray(instrumentsData.instruments) ? instrumentsData.instruments : this.tokenizedEquities.instruments;
            this.tokenizedEquities.instruments = instruments || [];
            if (statusData.success) {
                this.tokenizedEquities.state = statusData.state || null;
                this.tokenizedEquities.config = statusData.config || null;
            }
            if (policyData.success) this.tokenizedEquities.autoPolicy = policyData.policy || null;
            if (watchlistData.success) this.tokenizedEquities.watchlist = Array.isArray(watchlistData.watchlist) ? watchlistData.watchlist : [];
            if (rebalancePolicyData.success) this.tokenizedEquities.rebalancePolicy = rebalancePolicyData.policy || null;
            if (autoStateData.success) this.tokenizedEquities.autoStates = Array.isArray(autoStateData.states) ? autoStateData.states : [];
            if (performanceData.success) this.tokenizedEquities.performance = performanceData.performance || null;
            this.tokenizedEquities.selectedSymbol = this.getTokenizedSelectedSymbol();
            this.renderTokenizedEquities();
            const refreshText = `${new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false })}`;
            if (deferRemote) {
                this.setTxt('tokenized-last-refresh', `打开 ${refreshText} · 后台刷新中`);
                void this.loadTokenizedEquityRemotePanels({ force: false, silent: true });
            } else {
                await this.loadTokenizedEquityRemotePanels({
                    force,
                    silent,
                    refreshInstruments: !(this.tokenizedEquities.instruments || []).length
                });
            }
        } catch (error) {
            if (!silent) this.showToast('TOKENIZED', error.message || '代币化股票加载失败', 'error');
            this.renderTokenizedEquities();
        } finally {
            this.tokenizedEquities.loading = false;
            if (!silent) this.setPaperButtonLoading('tokenized-refresh', false);
        }
    }

    async loadTokenizedEquityRemotePanels(options = {}) {
        const { force = false, silent = true, refreshInstruments = undefined } = options;
        if (this.tokenizedEquities.remoteLoading && !force) return;
        this.tokenizedEquities.remoteLoading = true;
        try {
            const shouldRefreshInstruments = refreshInstruments ?? (force || !(this.tokenizedEquities.instruments || []).length);
            const [healthRes, rebalancePreviewRes, exitPreviewRes, instrumentsRes] = await Promise.all([
                fetch(`/api/tokenized-equities/health?refresh=${force ? '1' : '0'}`),
                fetch(`/api/tokenized-equities/rebalance-preview?refresh=${force ? '1' : '0'}`),
                fetch(`/api/tokenized-equities/exit-preview?refresh=${force ? '1' : '0'}`),
                shouldRefreshInstruments
                    ? fetch('/api/tokenized-equities/instruments?refresh=1')
                    : Promise.resolve(null)
            ]);
            const healthData = await healthRes.json();
            const rebalancePreviewData = await rebalancePreviewRes.json();
            const exitPreviewData = await exitPreviewRes.json();
            const instrumentsData = instrumentsRes ? await instrumentsRes.json() : null;
            if (instrumentsData?.success && Array.isArray(instrumentsData.instruments)) {
                this.tokenizedEquities.instruments = instrumentsData.instruments;
            }
            if (healthData.success) {
                this.tokenizedEquities.health = Array.isArray(healthData.health) ? healthData.health : [];
                this.tokenizedEquities.health.forEach((item) => {
                    if (!item?.symbol) return;
                    if (item.quote) this.tokenizedEquities.quotes.set(item.symbol, item.quote);
                    if (item.proof) this.tokenizedEquities.proofs.set(item.symbol, item.proof);
                    if (item.reference) this.tokenizedEquities.references.set(item.symbol, item.reference);
                });
            }
            if (rebalancePreviewData.success) this.tokenizedEquities.rebalancePlan = rebalancePreviewData.plan || null;
            if (exitPreviewData.success) this.tokenizedEquities.exitPlan = exitPreviewData.plan || null;
            this.tokenizedEquities.selectedSymbol = this.getTokenizedSelectedSymbol();
            await this.loadTokenizedQuotesPreview();
            this.renderTokenizedEquities();
            await this.loadTokenizedTrend(this.tokenizedEquities.selectedSymbol, { silent: true });
            this.setTxt('tokenized-last-refresh', `刷新 ${new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false })}`);
        } catch (error) {
            if (!silent) this.showToast('TOKENIZED', error.message || '代币化股票加载失败', 'error');
            this.renderTokenizedEquities();
        } finally {
            this.tokenizedEquities.remoteLoading = false;
        }
    }

    async loadTokenizedQuotesPreview() {
        const instruments = this.tokenizedEquities.instruments || [];
        const positions = this.tokenizedEquities.state?.positions || [];
        const selected = this.normalizeTokenizedSymbol(document.getElementById('tokenized-symbol-input')?.value || 'AAPLx');
        const symbols = Array.from(new Set([
            selected,
            ...positions.map((position) => position.symbol),
            ...instruments.slice(0, 10).map((instrument) => instrument.symbol)
        ].filter(Boolean))).slice(0, 12);
        const results = await Promise.allSettled(symbols.map(async (symbol) => {
            const res = await fetch(`/api/tokenized-equities/quote?symbol=${encodeURIComponent(symbol)}`);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'quote failed');
            return { symbol, quote: data.quote, proof: data.proof };
        }));
        results.forEach((result) => {
            if (result.status !== 'fulfilled') return;
            this.tokenizedEquities.quotes.set(result.value.symbol, result.value.quote);
            if (result.value.proof) this.tokenizedEquities.proofs.set(result.value.symbol, result.value.proof);
        });
    }

    renderTokenizedEquities() {
        const instruments = this.tokenizedEquities.instruments || [];
        const state = this.tokenizedEquities.state || {};
        const config = this.tokenizedEquities.config || {};
        const health = this.tokenizedEquities.health || [];
        const autoPolicy = this.tokenizedEquities.autoPolicy || {};
        const healthyCount = health.filter((item) => item.allowedForAutoPaper).length;
        this.setTxt('tokenized-instrument-count', String(instruments.length || 0));
        this.setTxt('tokenized-assets-count', String(instruments.length || 0));
        this.setTxt('tokenized-position-count', String((state.positions || []).length));
        this.setTxt('tokenized-paper-positions-count', String((state.positions || []).length));
        this.setTxt('tokenized-trades-count', String((state.trades || []).length));
        this.setTxt('tokenized-exposure', this.formatPaperMoney(state.tokenizedExposureUsdt || 0));
        this.setTxt('tokenized-exposure-pct', this.formatTokenizedPct(state.tokenizedExposurePct || 0));
        this.setTxt('tokenized-mode-badge', String(config.mode || 'paper'));
        this.setTxt('tokenized-health-count', `${healthyCount}/${health.length || 0}`);
        this.setTxt('tokenized-auto-health', health.length ? `${healthyCount} 可用` : '--');
        this.setTxt('tokenized-auto-status', autoPolicy.enabled ? 'ON' : 'OFF');
        this.setTxt('tokenized-watchlist-count', String((this.tokenizedEquities.watchlist || autoPolicy.watchlist || []).length || 0));
        const enabled = String(config.enabled || 'false') === 'true';
        const live = String(config.liveEnabled || 'false') === 'true';
        this.setTxt('tokenized-risk-text', enabled
            ? `已启用 · 单标的≤${this.formatTokenizedPct(config.maxSymbolExposurePct || 0.1)} · 总敞口≤${this.formatTokenizedPct(config.maxTotalExposurePct || 0.4)} · 自动影子${autoPolicy.enabled ? 'ON' : 'OFF'}${live ? ' · live 开关异常' : ''}`
            : '未启用：TOKENIZED_EQUITY_ENABLED=false，禁止新增影子仓位');
        const riskStrip = document.getElementById('tokenized-risk-strip');
        riskStrip?.classList.toggle('is-disabled', !enabled || live);
        this.renderTokenizedSelectedSummary(this.getTokenizedSelectedSymbol());
        this.renderTokenizedAutoStates(this.tokenizedEquities.autoStates || []);
        this.renderTokenizedAssets(instruments);
        this.renderTokenizedPositions(state.positions || []);
        this.renderTokenizedRebalance(this.tokenizedEquities.rebalancePlan);
        this.renderTokenizedExitSuggestions(this.tokenizedEquities.exitPlan);
        this.renderTokenizedPerformance(this.tokenizedEquities.performance);
        this.renderTokenizedTrades(state.trades || []);
    }

    renderTokenizedAutoStates(states) {
        const body = document.getElementById('tokenized-auto-state-body');
        if (!body) return;
        const rows = Array.isArray(states) ? states : [];
        this.setTxt('tokenized-auto-state-count', String(rows.length));
        if (rows.length === 0) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="6">暂无自动状态</td></tr>';
            return;
        }
        const actionLabel = {
            buy_success: '买入成功',
            cooldown: '冷却中',
            risk_block: '风控阻断',
            grade_block: '等级不足',
            direction_block: '方向阻断',
            not_watchlisted: '未列入',
            disabled: '未启用',
            amount_block: '金额阻断',
            buy_failed: '买入失败',
            never_checked: '未检查'
        };
        body.innerHTML = rows.map((item) => {
            const action = item.lastAction || 'unknown';
            const tone = action === 'buy_success' ? 'paper-num-positive' : action === 'never_checked' ? 'text-dim' : 'paper-num-negative';
            const cooldown = item.cooldownUntil ? new Date(item.cooldownUntil).toLocaleString() : '--';
            const lastBuy = item.lastBuyAt ? new Date(item.lastBuyAt).toLocaleString() : '--';
            const updated = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '--';
            return `
                <tr>
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(item.symbol || '--')}</td>
                    <td data-label="动作" class="${tone}">${this.escapeHtml(actionLabel[action] || action)}</td>
                    <td data-label="原因">${this.escapeHtml(item.lastReason || '--')}</td>
                    <td data-label="冷却到">${this.escapeHtml(cooldown)}</td>
                    <td data-label="最近买入">${this.escapeHtml(lastBuy)}</td>
                    <td data-label="更新时间">${this.escapeHtml(updated)}</td>
                </tr>
            `;
        }).join('');
    }

    renderTokenizedRebalance(plan) {
        const body = document.getElementById('tokenized-rebalance-body');
        if (!body) return;
        const suggestions = Array.isArray(plan?.suggestions) ? plan.suggestions : [];
        this.setTxt('tokenized-rebalance-count', String(suggestions.length));
        const reasons = Array.isArray(plan?.reasons) ? plan.reasons.filter(Boolean) : [];
        const statusText = plan
            ? `${plan.enabled ? 'ON' : 'OFF'} · ${plan.mode || 'suggest_only'}${reasons.length ? ` · ${reasons[0]}` : ''}`
            : '--';
        this.setTxt('tokenized-rebalance-status', statusText);
        if (suggestions.length === 0) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="9">暂无调仓建议</td></tr>';
            return;
        }
        const actionLabel = { buy: '建议增配', sell: '建议减仓', hold: '保持' };
        const statusLabel = { ok: '可参考', blocked: '已阻断', hold: '保持' };
        body.innerHTML = suggestions.map((item) => {
            const status = item.status || 'hold';
            const action = item.action || 'hold';
            const tone = status === 'blocked'
                ? 'paper-num-negative'
                : action === 'buy'
                    ? 'paper-num-positive'
                    : action === 'sell'
                        ? 'paper-num-negative'
                        : 'text-dim';
            const drift = Number(item.driftPct || 0);
            const reasonText = (Array.isArray(item.reasons) && item.reasons.length)
                ? item.reasons.join('；')
                : (status === 'ok' ? '仅建议，不执行' : '');
            const canApply = status === 'ok' && (action === 'buy' || action === 'sell') && Number(item.notionalUsdt || 0) > 0;
            const applyButton = canApply
                ? `<button class="cyber-btn tokenized-mini-btn" data-tokenized-suggestion-action="apply" data-source="rebalance" data-symbol="${this.escapeHtml(item.symbol || '')}" data-action="${this.escapeHtml(action)}" data-amount="${Number(item.notionalUsdt || 0)}" data-quantity="${Number(item.quantityEstimate || 0)}">确认影子执行</button>`
                : '--';
            return `
                <tr title="${this.escapeHtml(reasonText)}">
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(item.symbol || '--')}</td>
                    <td data-label="当前">${this.formatTokenizedPct(item.currentPct || 0)}</td>
                    <td data-label="目标">${this.formatTokenizedPct(item.targetPct || 0)}</td>
                    <td data-label="偏离" class="${tone}">${drift >= 0 ? '+' : ''}${this.formatTokenizedPct(drift)}</td>
                    <td data-label="建议" class="${tone}">${this.escapeHtml(actionLabel[action] || action)}</td>
                    <td data-label="金额">${this.formatPaperMoney(item.notionalUsdt || 0)}</td>
                    <td data-label="数量">${this.formatTokenizedQuantity(item.quantityEstimate)}</td>
                    <td data-label="状态" class="${tone}">${this.escapeHtml(statusLabel[status] || status)}${reasonText ? ` · ${this.escapeHtml(reasonText)}` : ''}</td>
                    <td data-label="操作">${applyButton}</td>
                </tr>
            `;
        }).join('');
    }

    renderTokenizedExitSuggestions(plan) {
        const body = document.getElementById('tokenized-exit-body');
        if (!body) return;
        const suggestions = Array.isArray(plan?.suggestions) ? plan.suggestions : [];
        this.setTxt('tokenized-exit-count', String(suggestions.length));
        const reasons = Array.isArray(plan?.reasons) ? plan.reasons.filter(Boolean) : [];
        this.setTxt('tokenized-exit-status', plan ? `${plan.enabled ? 'ON' : 'OFF'}${reasons.length ? ` · ${reasons[0]}` : ''}` : '--');
        if (suggestions.length === 0) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="9">暂无退出建议</td></tr>';
            return;
        }
        const actionLabel = { sell: '建议减仓', hold: '保持' };
        const statusLabel = { ok: '可参考', blocked: '已阻断', hold: '保持' };
        body.innerHTML = suggestions.map((item) => {
            const action = item.action || 'hold';
            const status = item.status || 'hold';
            const tone = status === 'blocked' ? 'paper-num-negative' : action === 'sell' ? 'paper-num-negative' : 'text-dim';
            const reasonText = Array.isArray(item.reasons) ? item.reasons.join('；') : '';
            const canApply = status === 'ok' && action === 'sell' && Number(item.notionalUsdt || 0) > 0;
            const applyButton = canApply
                ? `<button class="cyber-btn tokenized-mini-btn" data-tokenized-suggestion-action="apply" data-source="exit" data-symbol="${this.escapeHtml(item.symbol || '')}" data-action="sell" data-amount="${Number(item.notionalUsdt || 0)}" data-quantity="${Number(item.quantityEstimate || 0)}">确认影子执行</button>`
                : '--';
            return `
                <tr title="${this.escapeHtml(reasonText)}">
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(item.symbol || '--')}</td>
                    <td data-label="占比">${this.formatTokenizedPct(item.currentPct || 0)}</td>
                    <td data-label="浮盈亏" class="${Number(item.unrealizedPnlPct || 0) >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${this.formatTokenizedPct(item.unrealizedPnlPct || 0)}</td>
                    <td data-label="持仓">${Number.isFinite(Number(item.holdHours)) ? `${Number(item.holdHours).toFixed(1)}h` : '--'}</td>
                    <td data-label="建议" class="${tone}">${this.escapeHtml(actionLabel[action] || action)}</td>
                    <td data-label="金额">${this.formatPaperMoney(item.notionalUsdt || 0)}</td>
                    <td data-label="数量">${this.formatTokenizedQuantity(item.quantityEstimate)}</td>
                    <td data-label="状态" class="${tone}">${this.escapeHtml(statusLabel[status] || status)}${reasonText ? ` · ${this.escapeHtml(reasonText)}` : ''}</td>
                    <td data-label="操作">${applyButton}</td>
                </tr>
            `;
        }).join('');
    }

    renderTokenizedPerformance(performance) {
        const body = document.getElementById('tokenized-performance-body');
        if (!body) return;
        const items = Array.isArray(performance?.items) ? performance.items : [];
        this.setTxt('tokenized-performance-count', String(items.length));
        if (items.length === 0) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="9">暂无复盘数据</td></tr>';
            return;
        }
        body.innerHTML = items.map((item) => {
            const realized = Number(item.realizedPnl || 0);
            const unrealized = Number(item.unrealizedPnl || 0);
            return `
                <tr>
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(item.symbol || '--')}</td>
                    <td data-label="来源">${this.escapeHtml(this.labelPaperSource(item.source || '--'))}</td>
                    <td data-label="策略">${this.escapeHtml(item.strategy || '--')}</td>
                    <td data-label="开/平">${Number(item.openCount || 0)} / ${Number(item.closeCount || 0)}</td>
                    <td data-label="胜率">${this.formatTokenizedPct(item.winRate || 0)}</td>
                    <td data-label="已实现" class="${realized >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${realized >= 0 ? '+' : ''}${realized.toFixed(2)}</td>
                    <td data-label="未实现" class="${unrealized >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${unrealized >= 0 ? '+' : ''}${unrealized.toFixed(2)}</td>
                    <td data-label="费用">${this.formatPaperMoney(item.fees || 0)}</td>
                    <td data-label="均持仓">${Number.isFinite(Number(item.averageHoldingHours)) ? `${Number(item.averageHoldingHours).toFixed(1)}h` : '--'}</td>
                </tr>
            `;
        }).join('');
    }

    formatTokenizedContractInterval(ms) {
        const minutes = Math.round((Number(ms) || 0) / 60000);
        if (minutes <= 0) return '--';
        if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`;
        return `${minutes} 分钟`;
    }

    formatTokenizedContractTime(value) {
        if (!value) return '--';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '--';
        return date.toLocaleString(document.documentElement.lang, { hour12: false });
    }

    labelTokenizedContractSide(side) {
        return String(side || '').toLowerCase() === 'short' ? '做空' : '做多';
    }

    labelTokenizedContractAction(type) {
        return String(type || '').toLowerCase() === 'close' ? '平仓' : '开仓';
    }

    normalizeTokenizedContractSymbol(value) {
        const cleaned = String(value || '').trim().toUpperCase().replace(/[-_]?USDT$/i, '').replace(/[^A-Z0-9]/g, '');
        return cleaned ? `${cleaned}USDT` : '';
    }

    getTokenizedContractSelectedSymbol() {
        const fromInput = document.getElementById('tokenized-contract-symbol')?.value;
        return this.normalizeTokenizedContractSymbol(fromInput || this.tokenizedStockContracts.selectedSymbol || 'SPAXUSDT') || 'SPAXUSDT';
    }

    getTokenizedContractWatchlistSymbolsFromConfig() {
        const fromConfig = document.getElementById('tokenized-contract-config-watchlist')?.value
            || this.tokenizedStockContracts.config?.watchlist
            || this.tokenizedStockContracts.status?.settings?.watchlist
            || '';
        const symbols = String(fromConfig)
            .split(/[\s,，;；]+/)
            .map((item) => this.normalizeTokenizedContractSymbol(item))
            .filter(Boolean);
        return Array.from(new Set(symbols));
    }

    parseTokenizedContractUnderlyingMap(raw) {
        if (!raw || String(raw).trim() === '') return {};
        try {
            const parsed = JSON.parse(String(raw));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }

    getDefaultTokenizedUnderlyingMapping(symbol) {
        const normalized = this.normalizeTokenizedContractSymbol(symbol);
        const presets = {
            AAPLUSDT: { ticker: 'AAPL', name: 'Apple', keywords: ['AAPL', 'Apple'] },
            APPLXUSDT: { ticker: 'AAPL', name: 'Apple', keywords: ['AAPL', 'Apple'] },
            MSFTUSDT: { ticker: 'MSFT', name: 'Microsoft', keywords: ['MSFT', 'Microsoft'] },
            NVDAUSDT: { ticker: 'NVDA', name: 'NVIDIA', keywords: ['NVDA', 'NVIDIA'] },
            NVDXUSDT: { ticker: 'NVDA', name: 'NVIDIA', keywords: ['NVDA', 'NVIDIA'] },
            SPAXUSDT: { ticker: 'SPX', name: 'S&P 500', keywords: ['SPX', 'SPY', 'S&P 500'] },
            SPCXUSDT: { ticker: 'SPX', name: 'S&P 500', keywords: ['SPX', 'SPY', 'S&P 500'] },
            TSLXUSDT: { ticker: 'TSLA', name: 'Tesla', keywords: ['TSLA', 'Tesla'] },
            TSLAUSDT: { ticker: 'TSLA', name: 'Tesla', keywords: ['TSLA', 'Tesla'] },
            MSTRXUSDT: { ticker: 'MSTR', name: 'MicroStrategy', keywords: ['MSTR', 'MicroStrategy'] },
            QQQXUSDT: { ticker: 'QQQ', name: 'Invesco QQQ', keywords: ['QQQ', 'Nasdaq 100', 'Invesco QQQ'] }
        };
        if (presets[normalized]) return presets[normalized];
        const base = normalized.replace(/USDT$/, '');
        const ticker = base.endsWith('X') && base.length > 1 ? base.slice(0, -1) : base;
        return {
            ticker,
            name: ticker,
            keywords: Array.from(new Set([ticker, base].filter(Boolean)))
        };
    }

    renderTokenizedContractUnderlyingMapRows(options = {}) {
        const container = document.getElementById('tokenized-contract-underlying-map-rows');
        const hidden = document.getElementById('tokenized-contract-config-underlying-map');
        if (!container) return;
        const symbols = this.getTokenizedContractWatchlistSymbolsFromConfig();
        const renderedMapRaw = !options.forceDefaults && container.querySelector('.tokenized-underlying-map-row')
            ? this.syncTokenizedContractUnderlyingMapHidden()
            : '';
        const currentMap = options.forceDefaults
            ? {}
            : this.parseTokenizedContractUnderlyingMap(renderedMapRaw || hidden?.value || this.tokenizedStockContracts.contextConfig?.underlyingMapRaw || '{}');
        if (!symbols.length) {
            container.innerHTML = '<div class="tokenized-underlying-empty">先填写 Watchlist，再生成底层映射。</div>';
            if (hidden) hidden.value = '{}';
            return;
        }
        container.innerHTML = symbols.map((symbol) => {
            const existing = currentMap[symbol] || currentMap[symbol.replace(/USDT$/, '')] || {};
            const defaults = this.getDefaultTokenizedUnderlyingMapping(symbol);
            const ticker = String(existing.ticker || defaults.ticker || '').toUpperCase();
            const name = String(existing.name || defaults.name || ticker);
            const keywords = Array.isArray(existing.keywords) && existing.keywords.length
                ? existing.keywords.join(', ')
                : (defaults.keywords || [ticker, name]).join(', ');
            return `
                <div class="tokenized-underlying-map-row" data-tokenized-underlying-symbol="${this.escapeHtml(symbol)}">
                    <div class="tokenized-underlying-contract">${this.escapeHtml(symbol)}</div>
                    <label class="paper-field">
                        <span class="paper-field-label">Ticker</span>
                        <input type="text" class="cyber-input" data-tokenized-underlying-field="ticker" value="${this.escapeHtml(ticker)}" />
                    </label>
                    <label class="paper-field">
                        <span class="paper-field-label">名称</span>
                        <input type="text" class="cyber-input" data-tokenized-underlying-field="name" value="${this.escapeHtml(name)}" />
                    </label>
                    <label class="paper-field tokenized-underlying-keywords">
                        <span class="paper-field-label">关键词</span>
                        <input type="text" class="cyber-input" data-tokenized-underlying-field="keywords" value="${this.escapeHtml(keywords)}" />
                    </label>
                </div>
            `;
        }).join('');
        this.syncTokenizedContractUnderlyingMapHidden();
    }

    syncTokenizedContractUnderlyingMapHidden() {
        const hidden = document.getElementById('tokenized-contract-config-underlying-map');
        const value = this.buildTokenizedContractUnderlyingMapFromUi();
        if (hidden) hidden.value = value;
        return value;
    }

    buildTokenizedContractUnderlyingMapFromUi() {
        const rows = Array.from(document.querySelectorAll('.tokenized-underlying-map-row'));
        const map = {};
        rows.forEach((row) => {
            const symbol = this.normalizeTokenizedContractSymbol(row.dataset.tokenizedUnderlyingSymbol || '');
            if (!symbol) return;
            const ticker = String(row.querySelector('[data-tokenized-underlying-field="ticker"]')?.value || '').trim().toUpperCase();
            const name = String(row.querySelector('[data-tokenized-underlying-field="name"]')?.value || '').trim() || ticker;
            const rawKeywords = String(row.querySelector('[data-tokenized-underlying-field="keywords"]')?.value || '');
            const keywords = Array.from(new Set(rawKeywords
                .split(/[,，\n]+/)
                .map((item) => item.trim())
                .filter(Boolean)));
            if (!ticker) return;
            map[symbol] = {
                ticker,
                name,
                keywords: Array.from(new Set([ticker, name, ...keywords].filter(Boolean)))
            };
        });
        return JSON.stringify(map, null, 2);
    }

    formatTokenizedContractPrice(value) {
        const num = Number(value || 0);
        if (!Number.isFinite(num) || num <= 0) return '--';
        if (num >= 100) return num.toFixed(2);
        if (num >= 1) return num.toFixed(4);
        return num.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    }

    formatTokenizedContractChartTime(value) {
        const num = Number(value || 0);
        if (!Number.isFinite(num) || num <= 0) return 0;
        if (num > 10_000_000_000) return Math.floor(num / 1000);
        return Math.floor(num);
    }

    setTokenizedContractTab(tab) {
        const next = ['dashboard', 'ledger', 'context', 'config'].includes(tab) ? tab : 'dashboard';
        document.querySelectorAll('[data-tokenized-contract-tab-target]').forEach((button) => {
            const active = button.dataset.tokenizedContractTabTarget === next;
            button.classList.toggle('is-active', active);
            if (active) button.setAttribute('aria-current', 'true');
            else button.removeAttribute('aria-current');
        });
        document.querySelectorAll('[data-tokenized-contract-tab]').forEach((panel) => {
            panel.hidden = panel.dataset.tokenizedContractTab !== next;
        });
        if (next === 'dashboard') {
            setTimeout(() => this.resizeTokenizedContractChart(), 40);
        }
        if (next === 'context') {
            this.loadTokenizedContractContextStatus({ silent: true });
        }
        if (next === 'config') {
            this.renderTokenizedContractUnderlyingMapRows();
        }
    }

    readTokenizedStockContractStatusCache() {
        try {
            const cacheKey = 'tokenized_stock_contract_status_cache';
            const parsed = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
            const savedAt = Number(parsed?.savedAt || 0);
            const maxAgeMs = 5 * 60 * 1000;
            if (!parsed?.data?.success || !savedAt || Date.now() - savedAt > maxAgeMs) {
                sessionStorage.removeItem(cacheKey);
                return null;
            }
            return parsed;
        } catch {
            return null;
        }
    }

    writeTokenizedStockContractStatusCache(data) {
        const savedAt = Date.now();
        try {
            sessionStorage.setItem(
                'tokenized_stock_contract_status_cache',
                JSON.stringify({ savedAt, data })
            );
        } catch {
            // 缓存写入失败不影响实时状态展示。
        }
        return savedAt;
    }

    async loadTokenizedStockContracts(options = {}) {
        if (!this.tokenizedStockModuleEnabled) return;
        if (window.UsEquityPerp && typeof window.UsEquityPerp.load === 'function') {
            return window.UsEquityPerp.load(options);
        }
        const { silent = false, force = false } = options;
        if (this.tokenizedStockContracts.loading) return;
        this.tokenizedStockContracts.loading = true;
        if (!silent) this.setPaperButtonLoading('tokenized-contract-refresh', true, '刷新中');
        if (!this.tokenizedStockContracts.status) {
            const cached = this.readTokenizedStockContractStatusCache();
            if (cached?.data) {
                this.tokenizedStockContracts.status = cached.data;
                this.tokenizedStockContracts.contextStatus = cached.data.context || null;
                this.tokenizedStockContracts.statusSnapshotAt = cached.savedAt;
                this.renderTokenizedStockContracts(cached.data);
                this.setTxt(
                    'tokenized-contract-last-refresh',
                    `正在刷新，显示 ${new Date(cached.savedAt).toLocaleTimeString(document.documentElement.lang, { hour12: false })} 快照`
                );
            }
        }
        try {
            const res = await fetch('/api/tokenized-stock-contracts/status');
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '美股代币合约状态加载失败');
            const statusData = data.context
                ? data
                : {
                    ...data,
                    context: this.tokenizedStockContracts.contextStatus
                        || this.tokenizedStockContracts.status?.context
                };
            this.tokenizedStockContracts.status = statusData;
            this.tokenizedStockContracts.contextStatus = statusData.context || this.tokenizedStockContracts.contextStatus;
            this.tokenizedStockContracts.statusSnapshotAt = this.writeTokenizedStockContractStatusCache(statusData);
            this.renderTokenizedStockContracts(statusData);
            void this.loadTokenizedContractConfig({ silent: true });
            void this.loadTokenizedContractMarketPanels({ silent: true, force });
            this.setTxt('tokenized-contract-last-refresh', `刷新 ${new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false })}`);
        } catch (error) {
            // 刷新失败时保留最后一次成功快照，避免短暂网络抖动把整个页面清空。
            if (this.tokenizedStockContracts.status) {
                this.renderTokenizedStockContracts(this.tokenizedStockContracts.status);
                this.setTxt(
                    'tokenized-contract-last-refresh',
                    `刷新失败，保留 ${new Date(this.tokenizedStockContracts.statusSnapshotAt || Date.now()).toLocaleTimeString(document.documentElement.lang, { hour12: false })} 快照`
                );
            } else {
                this.renderTokenizedStockContracts(null);
                this.setTxt('tokenized-contract-last-refresh', '总览读取失败，请刷新重试。');
            }
            if (!silent) this.showToast('TOKENIZED', error.message || '美股代币合约状态加载失败', 'error');
        } finally {
            this.tokenizedStockContracts.loading = false;
            if (!silent) this.setPaperButtonLoading('tokenized-contract-refresh', false);
        }
    }

    async loadTokenizedContractMarketPanels(options = {}) {
        const now = Date.now();
        const ttlMs = 30000;
        if (!options.force && this.tokenizedStockContracts.marketLoadedAt && now - this.tokenizedStockContracts.marketLoadedAt < ttlMs) {
            return;
        }
        await Promise.all([
            this.loadTokenizedContractCandles(options),
            this.loadTokenizedContractOrderBook(options)
        ]);
        this.tokenizedStockContracts.marketLoadedAt = Date.now();
    }

    async loadTokenizedContractCandles(options = {}) {
        const { silent = true } = options;
        const symbol = this.getTokenizedContractSelectedSymbol();
        const timeframe = document.getElementById('tokenized-contract-timeframe')?.value || this.tokenizedStockContracts.timeframe || '5m';
        this.tokenizedStockContracts.selectedSymbol = symbol;
        this.tokenizedStockContracts.timeframe = timeframe;
        this.toggleTokenizedContractChartEmpty(true, '加载 K 线中...');
        try {
            const res = await fetch(`/api/tokenized-stock-contracts/candles?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(timeframe)}&limit=240`);
            const data = await res.json();
            if (symbol !== this.getTokenizedContractSelectedSymbol() || timeframe !== this.tokenizedStockContracts.timeframe) return;
            if (!data.success) throw new Error(data.error || data.message || 'K 线加载失败');
            this.tokenizedStockContracts.candles = Array.isArray(data.candles) ? data.candles : [];
            this.renderTokenizedContractChart();
            const latest = this.tokenizedStockContracts.candles[this.tokenizedStockContracts.candles.length - 1];
            if (latest) this.setTxt('tokenized-contract-last-price', this.formatTokenizedContractPrice(latest.close));
        } catch (error) {
            // 已有 K 线时继续展示旧数据；只有首次加载失败才显示空状态。
            if (!this.tokenizedStockContracts.candles.length) {
                this.renderTokenizedContractChart();
            }
            if (!silent) this.showToast('TOKENIZED', error.message || 'K 线加载失败', 'error');
        }
    }

    async loadTokenizedContractOrderBook(options = {}) {
        const { silent = true } = options;
        const symbol = this.getTokenizedContractSelectedSymbol();
        try {
            const res = await fetch(`/api/tokenized-stock-contracts/orderbook?symbol=${encodeURIComponent(symbol)}&limit=10`);
            const data = await res.json();
            if (symbol !== this.getTokenizedContractSelectedSymbol()) return;
            if (!data.success) throw new Error(data.error || data.message || '盘口加载失败');
            this.tokenizedStockContracts.orderbook = data;
            this.renderTokenizedContractOrderBook(data);
        } catch (error) {
            // 保留最后一次成功盘口，避免一次请求失败后所有盘口指标变成空白。
            if (!this.tokenizedStockContracts.orderbook) {
                this.renderTokenizedContractOrderBook(null);
            }
            if (!silent) this.showToast('TOKENIZED', error.message || '盘口加载失败', 'error');
        }
    }

    async loadTokenizedContractContextStatus(options = {}) {
        const { silent = true } = options;
        try {
            const res = await fetch('/api/tokenized-stock-contracts/context/status');
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '标的上下文加载失败');
            this.tokenizedStockContracts.contextStatus = data;
            this.tokenizedStockContracts.contextConfig = data.config || null;
            this.renderTokenizedContractContext(data);
        } catch (error) {
            // 上下文接口短暂失败时保留最近快照。
            if (!this.tokenizedStockContracts.contextStatus) {
                this.renderTokenizedContractContext(null);
            }
            if (!silent) this.showToast('TOKENIZED', error.message || '标的上下文加载失败', 'error');
        }
    }

    async runTokenizedStockContractDecisionNow() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.setPaperButtonLoading('tokenized-contract-decision-run', true, '运行中');
        try {
            const res = await fetch('/api/tokenized-stock-contracts/decision/run', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.result?.message || 'LLM 决策运行失败');
            await this.loadTokenizedStockContracts({ silent: true, force: true });
            this.showToast('TOKENIZED', 'LLM 决策已完成', 'success');
        } catch (error) {
            this.showToast('TOKENIZED', error.message || 'LLM 决策运行失败', 'error');
        } finally {
            this.setPaperButtonLoading('tokenized-contract-decision-run', false);
        }
    }

    async closeTokenizedStockContractPosition(positionId) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        if (!positionId) return;
        const confirmed = await window.QuantUI?.Modal?.confirm?.({
                title: '确认平仓美股代币合约',
                message: '确认全平该美股代币合约持仓？该操作将立即提交平仓且不可撤销。',
                confirmText: '确认全平',
                tone: 'danger'
            });
        if (!confirmed) return;
        try {
            const res = await fetch(`/api/tokenized-stock-contracts/positions/${encodeURIComponent(positionId)}/close`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ percent: 100, idempotencyKey: `dashboard-close-${positionId}-${Date.now()}` })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.result?.message || '平仓失败');
            await this.loadTokenizedStockContracts({ silent: true, force: true });
            this.showToast('TOKENIZED', data.result?.message || '平仓成功', 'success');
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '平仓失败', 'error');
        }
    }

    async runTokenizedContractContextNow() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.setPaperButtonLoading('tokenized-contract-context-run', true, '刷新中');
        try {
            const res = await fetch('/api/tokenized-stock-contracts/context/run', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || data.result?.error || '标的上下文刷新失败');
            await this.loadTokenizedContractContextStatus({ silent: true });
            await this.loadTokenizedStockContracts({ silent: true, force: true });
            this.showToast('TOKENIZED', '标的上下文已刷新', 'success');
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '标的上下文刷新失败', 'error');
        } finally {
            this.setPaperButtonLoading('tokenized-contract-context-run', false);
        }
    }

    async loadTokenizedContractConfig(options = {}) {
        const { silent = true } = options;
        try {
            const res = await fetch('/api/tokenized-stock-contracts/config');
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '配置加载失败');
            this.tokenizedStockContracts.config = data.config || null;
            this.tokenizedStockContracts.contextConfig = data.context || null;
            this.renderTokenizedContractConfig(data.config || {}, data.context || {});
        } catch (error) {
            if (!silent) this.showToast('TOKENIZED', error.message || '配置加载失败', 'error');
        }
    }

    async saveTokenizedContractConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const underlyingMap = this.buildTokenizedContractUnderlyingMapFromUi();
        const underlyingMapField = document.getElementById('tokenized-contract-config-underlying-map');
        if (underlyingMapField) underlyingMapField.value = underlyingMap;
        const config = {
            enabled: !!document.getElementById('tokenized-contract-config-enabled')?.checked,
            executionMode: document.getElementById('tokenized-contract-config-execution-mode')?.value || 'dry_run',
            budgetUsdt: Number(document.getElementById('tokenized-contract-config-budget')?.value || 0),
            maxLeverage: Number(document.getElementById('tokenized-contract-config-max-leverage')?.value || 1),
            maxSymbolMarginPct: Number(document.getElementById('tokenized-contract-config-max-symbol-margin')?.value || 0),
            maxTotalMarginPct: Number(document.getElementById('tokenized-contract-config-max-total-margin')?.value || 0),
            liveEnabled: !!document.getElementById('tokenized-contract-config-live-enabled')?.checked,
            context: {
                enabled: !!document.getElementById('tokenized-contract-config-context-enabled')?.checked,
                contextFeedUrls: document.getElementById('tokenized-contract-config-context-feed-urls')?.value || '',
                contextIntervalMinutes: Number(document.getElementById('tokenized-contract-config-context-interval')?.value || 60),
                contextLookbackHours: Number(document.getElementById('tokenized-contract-config-context-lookback')?.value || 72),
                contextMaxItemsPerSymbol: Number(document.getElementById('tokenized-contract-config-context-max-items')?.value || 12),
                underlyingMap
            }
        };
        this.setPaperButtonLoading('tokenized-contract-config-save', true, '保存中');
        try {
            const res = await fetch('/api/tokenized-stock-contracts/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(config)
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '配置保存失败');
            this.tokenizedStockContracts.config = data.config || null;
            this.tokenizedStockContracts.contextConfig = data.context || null;
            this.renderTokenizedContractConfig(data.config || {}, data.context || {});
            await this.loadTokenizedStockContracts({ silent: true, force: true });
            this.showToast('TOKENIZED', '美股代币合约配置已保存', 'success');
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '配置保存失败', 'error');
        } finally {
            this.setPaperButtonLoading('tokenized-contract-config-save', false);
        }
    }

    formatTokenizedContractLastResult(lastResult) {
        if (!lastResult) return '--';
        const status = lastResult.status || '--';
        const message = lastResult.message || lastResult.reasonCode || '--';
        if (lastResult.reasonCode === 'no_tradable_contracts') {
            return `${status} · ${message}。含义：watchlist 未通过交易所合约列表校验，常见原因是 testnet/mainnet 不一致、合约名拼写不匹配，或交易所当前未开放这些美股代币合约。`;
        }
        return `${status} · ${message}`;
    }

    combineTokenizedContractToolEvents(toolEvents) {
        const actions = [];
        const pendingByTool = new Map();
        for (const rawEvent of Array.isArray(toolEvents) ? toolEvents : []) {
            const event = this.asPlainObject(rawEvent);
            const toolName = String(event.toolName || 'unknown');
            if (event.status === 'called' || event.input !== undefined) {
                const actionIndex = actions.push({
                    toolName,
                    input: this.parseMaybeJson(event.input)
                }) - 1;
                const pending = pendingByTool.get(toolName) || [];
                pending.push(actionIndex);
                pendingByTool.set(toolName, pending);
                continue;
            }
            const pending = pendingByTool.get(toolName) || [];
            const actionIndex = pending.shift();
            if (actionIndex !== undefined) {
                actions[actionIndex].output = this.parseMaybeJson(event.output);
            } else {
                actions.push({
                    toolName,
                    output: this.parseMaybeJson(event.output)
                });
            }
        }
        return actions;
    }

    renderTokenizedContractToolEvents(toolEvents) {
        const actions = this.combineTokenizedContractToolEvents(toolEvents);
        return actions.length
            ? this.formatActionsTaken(actions, {
                showTitle: false,
                className: 'tokenized-contract-tool-summary'
            })
            : '';
    }

    renderTokenizedContractLastResult(lastResult) {
        const el = document.getElementById('tokenized-contract-last-result');
        if (!el) return;
        if (!lastResult) {
            el.textContent = '--';
            return;
        }
        const statusLine = this.formatTokenizedContractLastResult(lastResult);
        const timeText = lastResult.createdAt ? this.formatTokenizedContractTime(lastResult.createdAt) : '--';
        const responseText = String(lastResult.responseText || '').trim();
        const toolEvents = Array.isArray(lastResult.toolEvents) ? lastResult.toolEvents : [];
        const toolEventsHtml = this.renderTokenizedContractToolEvents(toolEvents);
        el.innerHTML = `
            <div class="tokenized-contract-result-status">${this.escapeHtml(statusLine)}</div>
            <div class="tokenized-contract-result-time">${this.escapeHtml(timeText)}</div>
            ${responseText ? `<div class="tokenized-contract-result-title">LLM 决策</div><div class="tokenized-contract-result-md">${this.renderMarkdown(responseText)}</div>` : ''}
            ${toolEventsHtml ? `<div class="tokenized-contract-result-title">工具执行</div>${toolEventsHtml}` : ''}
        `;
    }

    renderTokenizedContractResultHistory(history) {
        const el = document.getElementById('tokenized-contract-result-history');
        if (!el) return;
        const rows = Array.isArray(history) ? history.filter(Boolean) : [];
        if (!rows.length) {
            el.innerHTML = '<div class="tokenized-contract-history-empty">暂无 LLM 历史结果</div>';
            el._historySig = '';
            return;
        }
        const sig = rows.map((item) => `${item.createdAt || ''}|${item.status || ''}|${item.reasonCode || ''}`).join('||');
        if (el._historySig === sig) return;
        el._historySig = sig;
        el.innerHTML = rows.map((item, index) => {
            const statusLine = this.formatTokenizedContractLastResult(item);
            const timeText = item.createdAt ? this.formatTokenizedContractTime(item.createdAt) : '--';
            const responseText = String(item.responseText || '').trim();
            const fallbackText = String(item.message || item.reasonCode || '--').trim();
            const toolEventsHtml = this.renderTokenizedContractToolEvents(item.toolEvents);
            return `
                <details class="tokenized-contract-history-item" ${index === 0 ? 'open' : ''}>
                    <summary>
                        <span class="tokenized-contract-history-time">${this.escapeHtml(timeText)}</span>
                        <strong>${this.escapeHtml(statusLine)}</strong>
                    </summary>
                    <div class="tokenized-contract-result-md">
                        ${responseText ? this.renderMarkdown(responseText) : this.escapeHtml(fallbackText)}
                    </div>
                    ${toolEventsHtml ? `<div class="tokenized-contract-result-title">工具执行</div>${toolEventsHtml}` : ''}
                </details>
            `;
        }).join('');
    }

    renderTokenizedStockContracts(data = this.tokenizedStockContracts.status) {
        const settings = data?.settings || {};
        const session = data?.session || {};
        const sessionRisk = data?.sessionRisk || {};
        const scheduler = data?.scheduler || {};
        const state = data?.state || {};
        const watchlist = Array.isArray(settings.watchlist) ? settings.watchlist : [];
        const positions = Array.isArray(state.positions) ? state.positions : [];
        const trades = Array.isArray(state.trades) ? state.trades : [];
        const enabledText = data ? (settings.enabled ? '启用' : '关闭') : '--';
        this.renderTokenizedContractRisk(data ? settings : null);
        this.setTxt('tokenized-contract-enabled', enabledText);
        this.setTxt('tokenized-contract-mode', settings.executionMode || '--');
        this.setTxt('tokenized-contract-session', session.label || session.session || '--');
        this.setTxt('tokenized-contract-llm-interval', sessionRisk.llmIntervalMinutes ? `${sessionRisk.llmIntervalMinutes} 分钟` : '--');
        this.setTxt('tokenized-contract-budget', Number(settings.budgetUsdt) > 0 ? this.formatPaperMoney(settings.budgetUsdt) : '--');
        this.setTxt('tokenized-contract-leverage', settings.maxLeverage ? `${settings.maxLeverage}x` : '--');
        this.setTxt('tokenized-contract-watchlist', String(watchlist.length || 0));
        this.setTxt('tokenized-contract-watchlist-detail', watchlist.map((item) => item.symbol || item.contract).filter(Boolean).slice(0, 4).join(', ') || '--');
        this.setTxt('tokenized-contract-position-count', String(positions.length));
        this.setTxt('tokenized-contract-trade-count', String(trades.length));
        const schedulerText = scheduler.running ? '运行中' : scheduler.started ? '已启动' : '未启动';
        this.setTxt('tokenized-contract-scheduler', data ? schedulerText : '--');
        this.setTxt('tokenized-contract-next-run', scheduler.nextRunAt ? `下次 ${this.formatTokenizedContractTime(scheduler.nextRunAt)}` : `间隔 ${this.formatTokenizedContractInterval(scheduler.currentIntervalMs)}`);
        const lastResult = scheduler.lastResult;
        this.renderTokenizedContractLastResult(lastResult);
        this.renderTokenizedContractResultHistory(
            Array.isArray(scheduler.resultHistory)
                ? scheduler.resultHistory
                : (lastResult ? [lastResult] : []),
        );
        const enabledKpi = document.getElementById('tokenized-contract-enabled')?.closest('.paper-kpi');
        enabledKpi?.classList.toggle('is-enabled', !!settings.enabled);
        enabledKpi?.classList.toggle('is-disabled', data ? !settings.enabled : false);
        this.renderTokenizedContractSelector(watchlist);
        this.renderTokenizedContractContext(data?.context || this.tokenizedStockContracts.contextStatus);
        this.renderTokenizedStockContractPositions(positions);
        this.renderTokenizedStockContractTrades(trades);
    }

    renderTokenizedContractRisk(settings) {
        const risk = document.getElementById('tokenized-contract-risk');
        if (!risk) return;
        const mode = settings?.executionMode;
        const labels = { dry_run: '模拟执行', testnet: '测试网执行', live: '正式盘模式' };
        const label = Object.hasOwn(labels, mode) ? labels[mode] : '执行模式待确认';
        let note = '以最新总览、执行环境与交易风控为准。';
        let tone = 'warning';
        if (mode === 'dry_run') {
            note = '按模拟模式评估合约，不提交交易所订单。';
            tone = 'neutral';
        } else if (mode === 'testnet') {
            note = '订单仅以测试网执行为目标，实际提交须通过环境与开仓风控校验。';
        } else if (mode === 'live') {
            note = settings.liveEnabled === true
                ? 'Live 闸门开启；允许的决策可能提交正式盘订单，仍须通过环境与开仓风控校验。'
                : settings.liveEnabled === false ? 'Live 闸门关闭，不能通过正式盘开仓校验。' : 'Live 闸门状态待确认。';
            tone = settings.liveEnabled === true ? 'danger' : 'warning';
        }
        risk.dataset.tone = tone;
        this.setTxt('tokenized-contract-risk-mode', label);
        this.setTxt('tokenized-contract-risk-note', note);
    }

    renderTokenizedContractSelector(watchlist) {
        const select = document.getElementById('tokenized-contract-symbol');
        if (!select) return;
        const symbols = (watchlist || []).map((item) => item.symbol || item.contract).filter(Boolean);
        const nextSymbols = symbols.length ? symbols : ['SPAXUSDT'];
        const current = this.normalizeTokenizedContractSymbol(select.value || this.tokenizedStockContracts.selectedSymbol) || nextSymbols[0];
        select.innerHTML = nextSymbols.map((symbol) => `<option value="${this.escapeHtml(symbol)}">${this.escapeHtml(symbol)}</option>`).join('');
        const selected = nextSymbols.includes(current) ? current : nextSymbols[0];
        select.value = selected;
        this.tokenizedStockContracts.selectedSymbol = selected;
    }

    renderTokenizedContractContext(contextStatus = this.tokenizedStockContracts.contextStatus) {
        const body = document.getElementById('tokenized-contract-context-body');
        if (!body) return;
        const latestBySymbol = contextStatus?.latestBySymbol || {};
        const rows = Object.values(latestBySymbol).filter(Boolean);
        if (!rows.length) {
            const config = contextStatus?.config || this.tokenizedStockContracts.contextConfig || {};
            const reason = config.feedUrls?.length === 0 ? '未配置新闻源；仍可通过长周期 K 线生成降级上下文。' : '暂无上下文快照。';
            body.innerHTML = `<div class="tokenized-context-empty">${this.escapeHtml(reason)}</div>`;
            return;
        }
        const selected = this.getTokenizedContractSelectedSymbol();
        rows.sort((a, b) => {
            const as = a.contractSymbol === selected ? -1 : 0;
            const bs = b.contractSymbol === selected ? -1 : 0;
            return as - bs || String(a.contractSymbol || '').localeCompare(String(b.contractSymbol || ''));
        });
        body.innerHTML = rows.map((snapshot) => {
            const sourceCount = Array.isArray(snapshot.sourceItems) ? snapshot.sourceItems.length : 0;
            const risks = Array.isArray(snapshot.risks) ? snapshot.risks.slice(0, 3) : [];
            const events = Array.isArray(snapshot.keyEvents) ? snapshot.keyEvents.slice(0, 3) : [];
            const timeframes = snapshot.timeframes || {};
            const timeframeText = ['1d', '4h', '1h']
                .map((tf) => {
                    const item = timeframes[tf] || {};
                    const change = Number(item.changePct);
                    const changeText = Number.isFinite(change) ? `${change >= 0 ? '+' : ''}${change.toFixed(2)}%` : '--';
                    return `${tf} ${item.direction || 'unknown'} ${changeText}`;
                })
                .join(' · ');
            return `
                <div class="tokenized-context-card">
                    <div class="tokenized-context-head">
                        <div>
                            <div class="tokenized-context-title">${this.escapeHtml(snapshot.contractSymbol || '--')} / ${this.escapeHtml(snapshot.underlyingTicker || '--')}</div>
                            <div class="tokenized-context-meta">${this.escapeHtml(snapshot.mappingQuality || '--')} · ${this.escapeHtml(snapshot.session || '--')} · ${snapshot.completedAt ? this.formatTokenizedContractTime(snapshot.completedAt) : '--'}</div>
                        </div>
                        <div class="tokenized-context-badges">
                            <span class="tokenized-context-badge">${this.escapeHtml(snapshot.overallBias || 'unknown')}</span>
                            <span class="tokenized-context-badge">risk ${this.escapeHtml(snapshot.eventRiskLevel || 'unknown')}</span>
                        </div>
                    </div>
                    <div class="tokenized-context-meta">趋势 ${this.escapeHtml(snapshot.trendDirection || 'unknown')} · 新闻 ${this.escapeHtml(snapshot.newsDirection || 'unknown')} · 置信度 ${Number(snapshot.confidence || 0).toFixed(2)} · 新闻 ${sourceCount}</div>
                    <div class="tokenized-context-meta">${this.escapeHtml(timeframeText)}</div>
                    <div class="tokenized-context-list">${this.escapeHtml(events.length ? events.join('；') : '暂无关键事件')}</div>
                    <div class="tokenized-context-list">${this.escapeHtml(risks.length ? risks.join('；') : '暂无额外风险')}</div>
                </div>
            `;
        }).join('');
    }

    renderTokenizedContractConfig(config, context = this.tokenizedStockContracts.contextConfig || {}) {
        const setValue = (id, value) => {
            const el = document.getElementById(id);
            if (el && document.activeElement !== el) el.value = value ?? '';
        };
        const setChecked = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.checked = !!value;
        };
        setChecked('tokenized-contract-config-enabled', config.enabled);
        setValue('tokenized-contract-config-watchlist', config.watchlist || '');
        setValue('tokenized-contract-config-execution-mode', config.executionMode || 'dry_run');
        setValue('tokenized-contract-config-budget', config.budgetUsdt ?? 0);
        setValue('tokenized-contract-config-max-leverage', config.maxLeverage ?? 1);
        setValue('tokenized-contract-config-max-symbol-margin', config.maxSymbolMarginPct ?? 0);
        setValue('tokenized-contract-config-max-total-margin', config.maxTotalMarginPct ?? 0);
        setChecked('tokenized-contract-config-live-enabled', config.liveEnabled);
        setChecked('tokenized-contract-config-context-enabled', context.enabled ?? true);
        setValue('tokenized-contract-config-context-interval', context.intervalMinutes ?? 60);
        setValue('tokenized-contract-config-context-lookback', context.lookbackHours ?? 72);
        setValue('tokenized-contract-config-context-max-items', context.maxItemsPerSymbol ?? 12);
        setValue('tokenized-contract-config-context-feed-urls', Array.isArray(context.feedUrls) ? context.feedUrls.join('\n') : '');
        setValue('tokenized-contract-config-underlying-map', context.underlyingMapRaw || '{}');
        this.renderTokenizedContractUnderlyingMapRows();
    }

    renderTokenizedContractOrderBook(data) {
        const summary = data?.summary || {};
        this.setTxt('tokenized-contract-bid', this.formatTokenizedContractPrice(summary.bestBid));
        this.setTxt('tokenized-contract-ask', this.formatTokenizedContractPrice(summary.bestAsk));
        this.setTxt('tokenized-contract-spread', Number.isFinite(Number(summary.spreadBps)) ? `${Number(summary.spreadBps).toFixed(1)} bps` : '--');
        this.setTxt('tokenized-contract-depth', Number(summary.depthUsdt) > 0 ? this.formatPaperMoney(summary.depthUsdt) : '--');
        this.setTxt('tokenized-contract-market-refresh', data ? new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false }) : '--');
        if (summary.mid) this.setTxt('tokenized-contract-last-price', this.formatTokenizedContractPrice(summary.mid));
    }

    ensureTokenizedContractChart() {
        if (this.tokenizedStockContracts.chartInstance) return;
        const container = document.getElementById('tokenized-contract-kline-chart');
        this.tokenizedStockContracts.chartContainer = container;
        if (!container || !window.LightweightCharts) {
            this.toggleTokenizedContractChartEmpty(true, 'K 线组件加载失败');
            return;
        }
        const chart = LightweightCharts.createChart(container, {
            width: container.clientWidth,
            height: container.clientHeight,
            layout: {
                background: { type: LightweightCharts.ColorType.Solid, color: '#03070d' },
                textColor: 'rgba(217, 226, 236, 0.72)',
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 11
            },
            grid: {
                vertLines: { color: 'rgba(0, 243, 255, 0.05)' },
                horzLines: { color: 'rgba(0, 243, 255, 0.08)' }
            },
            rightPriceScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                scaleMargins: { top: 0.1, bottom: 0.22 }
            },
            timeScale: {
                borderColor: 'rgba(0, 243, 255, 0.18)',
                timeVisible: true,
                secondsVisible: false,
                rightOffset: 8,
                barSpacing: 9,
                tickMarkFormatter: (time, tickMarkType) => this.formatTradeChartAxisTime(time, tickMarkType)
            },
            localization: {
                locale: document.documentElement.lang,
                timeFormatter: (time) => this.formatTradeChartCrosshairTime(time)
            },
            crosshair: {
                mode: LightweightCharts.CrosshairMode.Normal
            },
            handleScroll: true,
            handleScale: true
        });
        this.tokenizedStockContracts.chartInstance = chart;
        this.tokenizedStockContracts.candleSeries = chart.addCandlestickSeries({
            upColor: '#0aff60',
            downColor: '#ff2a2a',
            borderUpColor: '#0aff60',
            borderDownColor: '#ff2a2a',
            wickUpColor: '#0aff60',
            wickDownColor: '#ff2a2a',
            priceFormat: {
                type: 'custom',
                minMove: 0.0001,
                formatter: (price) => this.formatTokenizedContractPrice(price)
            }
        });
        this.tokenizedStockContracts.extremaOverlay = window.QuantUI?.KlineExtremaOverlay?.attach({
            chart,
            series: this.tokenizedStockContracts.candleSeries,
            container,
            formatPrice: (price) => this.formatTokenizedContractPrice(price)
        }) || null;
        if (window.ResizeObserver) {
            this.tokenizedStockContracts.resizeObserver = new ResizeObserver(() => this.resizeTokenizedContractChart());
            this.tokenizedStockContracts.resizeObserver.observe(container);
        }
        window.addEventListener('resize', () => this.resizeTokenizedContractChart());
    }

    resizeTokenizedContractChart() {
        const chart = this.tokenizedStockContracts.chartInstance;
        const container = this.tokenizedStockContracts.chartContainer;
        if (!chart || !container) return;
        const width = container.clientWidth;
        const height = container.clientHeight;
        if (width <= 0 || height <= 0) return;
        chart.applyOptions({ width, height });
        this.tokenizedStockContracts.extremaOverlay?.refresh();
    }

    toggleTokenizedContractChartEmpty(show, text = '等待 K 线数据') {
        const empty = document.getElementById('tokenized-contract-chart-empty');
        if (!empty) return;
        empty.textContent = text;
        empty.classList.toggle('is-hidden', !show);
    }

    renderTokenizedContractChart() {
        this.ensureTokenizedContractChart();
        const series = this.tokenizedStockContracts.candleSeries;
        if (!series) return;
        const rows = (this.tokenizedStockContracts.candles || [])
            .map((point) => ({
                time: this.formatTokenizedContractChartTime(point.time || point.t || point.timestamp),
                open: Number(point.open ?? point.o),
                high: Number(point.high ?? point.h),
                low: Number(point.low ?? point.l),
                close: Number(point.close ?? point.c)
            }))
            .filter((point) => point.time > 0 && point.open > 0 && point.high > 0 && point.low > 0 && point.close > 0)
            .sort((a, b) => a.time - b.time);
        if (!rows.length) {
            series.setData([]);
            this.tokenizedStockContracts.extremaOverlay?.setCandles([]);
            this.toggleTokenizedContractChartEmpty(true, '暂无 K 线数据');
            return;
        }
        series.setData(rows);
        this.toggleTokenizedContractChartEmpty(false);
        this.resizeTokenizedContractChart();
        this.tokenizedStockContracts.chartInstance?.timeScale?.().fitContent?.();
        this.tokenizedStockContracts.extremaOverlay?.setCandles(rows);
    }

    renderTokenizedStockContractPositions(positions) {
        const body = document.getElementById('tokenized-contract-positions-body');
        if (!body) return;
        if (!positions.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="9">暂无美股代币合约持仓</td></tr>';
            return;
        }
        body.innerHTML = positions.map((position) => {
            const pnl = Number(position.unrealizedPnl || 0);
            const pnlClass = pnl >= 0 ? 'paper-num-positive' : 'paper-num-negative';
            return `
                <tr>
                    <td data-label="合约" data-priority="primary" class="text-cyan">${this.escapeHtml(position.symbol || position.contract || '--')}</td>
                    <td data-label="方向">${this.escapeHtml(this.labelTokenizedContractSide(position.side))}</td>
                    <td data-label="杠杆">${Number(position.leverage || 0).toFixed(0)}x</td>
                    <td data-label="保证金">${this.formatPaperMoney(position.marginUsdt || 0)}</td>
                    <td data-label="名义价值">${this.formatPaperMoney(position.notionalUsdt || 0)}</td>
                    <td data-label="开仓价">${Number(position.entryPrice || 0) > 0 ? Number(position.entryPrice || 0).toFixed(4) : '--'}</td>
                    <td data-label="浮盈亏" class="${pnlClass}">${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</td>
                    <td data-label="来源">${this.escapeHtml(position.source || '--')}</td>
                    <td data-label="操作"><button class="cyber-btn tokenized-mini-btn btn-danger" data-tokenized-contract-close="${this.escapeHtml(position.positionId || '')}">全平</button></td>
                </tr>
            `;
        }).join('');
    }

    renderTokenizedStockContractTrades(trades) {
        const body = document.getElementById('tokenized-contract-trades-body');
        if (!body) return;
        if (!trades.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="7">暂无合约流水</td></tr>';
            return;
        }
        body.innerHTML = trades.slice(0, 20).map((trade) => `
            <tr>
                <td data-label="时间">${this.escapeHtml(this.formatTokenizedContractTime(trade.timestamp))}</td>
                <td data-label="合约" data-priority="primary" class="text-cyan">${this.escapeHtml(trade.symbol || trade.contract || '--')}</td>
                <td data-label="动作">${this.escapeHtml(this.labelTokenizedContractAction(trade.type))}</td>
                <td data-label="方向">${this.escapeHtml(this.labelTokenizedContractSide(trade.side))}</td>
                <td data-label="价格">${Number(trade.price || 0) > 0 ? Number(trade.price || 0).toFixed(4) : '--'}</td>
                <td data-label="保证金">${this.formatPaperMoney(trade.marginUsdt || 0)}</td>
                <td data-label="来源">${this.escapeHtml(trade.source || '--')}</td>
            </tr>
        `).join('');
    }

    renderTokenizedAssets(instruments) {
        const body = document.getElementById('tokenized-assets-body');
        if (!body) return;
        const rows = (instruments || []).slice(0, 80);
        if (rows.length === 0) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">暂无资产缓存</td></tr>';
            return;
        }
        body.innerHTML = rows.map((instrument) => {
            const symbol = instrument.symbol || '';
            const quote = this.tokenizedEquities.quotes.get(symbol);
            const proof = this.tokenizedEquities.proofs.get(symbol);
            const reference = this.tokenizedEquities.references.get(symbol);
            const health = (this.tokenizedEquities.health || []).find((item) => item.symbol === symbol);
            const reserveStatus = proof?.status || '待查询';
            const reserveRatio = Number(proof?.reserveRatio || 0);
            const reserveText = reserveRatio > 0 ? `${reserveStatus} ${reserveRatio.toFixed(3)}x` : reserveStatus;
            const price = Number(quote?.price || 0);
            const multiplier = Number(quote?.multiplier || instrument.multiplier || 1);
            const comparable = price > 0 ? price * multiplier : 0;
            const referencePrice = Number(reference?.price || 0);
            const deviation = Number(health?.priceDeviationPct);
            const deviationText = Number.isFinite(deviation)
                ? `${deviation >= 0 ? '' : '-'}${(Math.abs(deviation) * 100).toFixed(2)}%`
                : '--';
            const deviationClass = Number.isFinite(deviation) && deviation > 0.05 ? 'paper-num-negative' : 'paper-num-positive';
            return `
                <tr>
                    <td data-label="Symbol" data-priority="primary" class="text-cyan">${this.escapeHtml(symbol)}</td>
                    <td data-label="底层">${this.escapeHtml(instrument.underlyingSymbol || symbol.replace(/x$/i, ''))}</td>
                    <td data-label="价格">${comparable > 0 ? `$${comparable.toFixed(2)}` : '--'}</td>
                    <td data-label="参考价">${referencePrice > 0 ? `$${referencePrice.toFixed(2)}` : '--'}</td>
                    <td data-label="偏离" class="${deviationClass}">${deviationText}</td>
                    <td data-label="Multiplier">${Number.isFinite(multiplier) ? multiplier.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') : '--'}</td>
                    <td data-label="储备">${this.escapeHtml(reserveText)}</td>
                    <td data-label="操作"><button class="cyber-btn tokenized-mini-btn" data-tokenized-action="select" data-symbol="${this.escapeHtml(symbol)}">选择</button></td>
                </tr>
            `;
        }).join('');
        const firstProof = rows.map((item) => this.tokenizedEquities.proofs.get(item.symbol)).find(Boolean);
        this.setTxt('tokenized-reserve-status', firstProof?.status || '--');
        this.setTxt('tokenized-reserve-symbol', firstProof?.symbol || '--');
    }

    renderTokenizedPositions(positions) {
        const body = document.getElementById('tokenized-positions-body');
        if (!body) return;
        if (!positions.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="6">暂无代币化股票持仓</td></tr>';
            return;
        }
        body.innerHTML = positions.map((position) => {
            const pnl = Number(position.unrealizedPnl || 0);
            const pnlPct = Number(position.unrealizedPnlPct || 0);
            const tone = pnl >= 0 ? 'paper-num-positive' : 'paper-num-negative';
            return `
                <tr>
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(position.symbol || '--')}</td>
                    <td data-label="策略">${this.escapeHtml(position.strategy || '--')}</td>
                    <td data-label="数量">${this.formatTokenizedQuantity(position.quantity)}</td>
                    <td data-label="成本/现价">$${Number(position.entryPrice || 0).toFixed(2)} / $${Number(position.currentPrice || 0).toFixed(2)}</td>
                    <td data-label="浮盈亏" class="${tone}">${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${(pnlPct * 100).toFixed(2)}%)</td>
                    <td data-label="操作"><button class="cyber-btn tokenized-mini-btn btn-danger" data-tokenized-action="sell" data-symbol="${this.escapeHtml(position.symbol || '')}" data-strategy="${this.escapeHtml(position.strategy || '')}">全卖</button></td>
                </tr>
            `;
        }).join('');
    }

    renderTokenizedTrades(trades) {
        const body = document.getElementById('tokenized-trades-body');
        if (!body) return;
        if (!trades.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="7">暂无流水</td></tr>';
            return;
        }
        body.innerHTML = trades.map((trade) => {
            const pnl = trade.pnl === undefined || trade.pnl === null ? '--' : `${Number(trade.pnl) >= 0 ? '+' : ''}${Number(trade.pnl || 0).toFixed(2)}`;
            return `
                <tr>
                    <td data-label="时间">${this.escapeHtml(new Date(trade.timestamp).toLocaleString())}</td>
                    <td data-label="标的" data-priority="primary" class="text-cyan">${this.escapeHtml(trade.symbol || '--')}</td>
                    <td data-label="动作">${this.escapeHtml(trade.type === 'close' ? '卖出' : '买入')}</td>
                    <td data-label="价格">$${Number(trade.price || 0).toFixed(2)}</td>
                    <td data-label="数量">${this.formatTokenizedQuantity(trade.quantity)}</td>
                    <td data-label="金额">${this.formatPaperMoney(trade.amountUsdt || 0)}</td>
                    <td data-label="盈亏">${this.escapeHtml(pnl)}</td>
                </tr>
            `;
        }).join('');
    }

    async checkTokenizedEquityRisk() {
        const symbol = this.normalizeTokenizedSymbol(document.getElementById('tokenized-symbol-input')?.value || '');
        const amountUsdt = Number(document.getElementById('tokenized-amount-input')?.value || 0);
        if (!symbol || !(amountUsdt > 0)) {
            this.showToast('TOKENIZED', '请输入有效标的和金额', 'error');
            return;
        }
        this.setTokenizedSelectedSymbol(symbol);
        this.loadTokenizedTrend(symbol, { silent: true });
        this.setPaperButtonLoading('tokenized-check-risk', true, '检查中');
        try {
            const res = await fetch(`/api/tokenized-equities/risk?symbol=${encodeURIComponent(symbol)}&amountUsdt=${encodeURIComponent(amountUsdt)}`);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || data.message || '风险检查失败');
            const risk = data.risk || {};
            this.tokenizedEquities.quotes.set(symbol, risk.quote);
            if (risk.proof) this.tokenizedEquities.proofs.set(symbol, risk.proof);
            if (risk.reference) this.tokenizedEquities.references.set(symbol, risk.reference);
            this.renderTokenizedEquities();
            const message = risk.allowed ? '风险检查通过' : (risk.reasons || []).join('；') || '风险检查未通过';
            this.showToast('TOKENIZED', message, risk.allowed ? 'success' : 'error');
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '风险检查失败', 'error');
        } finally {
            this.setPaperButtonLoading('tokenized-check-risk', false);
        }
    }

    async buyTokenizedEquityPaperFromForm() {
        if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const token = sessionStorage.getItem('auth_token') || '';
        const symbol = this.normalizeTokenizedSymbol(document.getElementById('tokenized-symbol-input')?.value || '');
        const amountUsdt = Number(document.getElementById('tokenized-amount-input')?.value || 0);
        const strategy = document.getElementById('tokenized-strategy-input')?.value || 'balanced';
        if (!symbol || !(amountUsdt > 0)) {
            this.showToast('TOKENIZED', '请输入有效标的和金额', 'error');
            return;
        }
        this.setTokenizedSelectedSymbol(symbol);
        this.setPaperButtonLoading('tokenized-buy-paper', true, '买入中');
        try {
            const res = await fetch('/api/tokenized-equities/paper/buy', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ symbol, amountUsdt, strategy })
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.message || data.error || '影子买入失败');
            this.showToast('TOKENIZED', `${symbol} 影子买入完成`, 'success');
            await this.loadTokenizedEquities({ force: true });
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '影子买入失败', 'error');
        } finally {
            this.setPaperButtonLoading('tokenized-buy-paper', false);
        }
    }

    async sellTokenizedEquityPaper(symbol, strategy, percent = 100) {
        if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const token = sessionStorage.getItem('auth_token') || '';
        try {
            const res = await fetch('/api/tokenized-equities/paper/sell', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ symbol, strategy, percent })
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.message || data.error || '影子卖出失败');
            this.showToast('TOKENIZED', `${symbol} 影子卖出完成`, 'success');
            await this.loadTokenizedEquities({ force: true });
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '影子卖出失败', 'error');
        }
    }

    handleTokenizedAssetAction(event) {
        const button = event.target?.closest?.('[data-tokenized-action]');
        if (!button) return;
        const symbol = button.dataset.symbol || '';
        if (button.dataset.tokenizedAction === 'select') {
            this.selectTokenizedSymbol(symbol, { checkRisk: true });
        }
    }

    handleTokenizedPositionAction(event) {
        const button = event.target?.closest?.('[data-tokenized-action]');
        if (!button) return;
        if (button.dataset.tokenizedAction === 'sell') {
            this.sellTokenizedEquityPaper(button.dataset.symbol || '', button.dataset.strategy || undefined, 100);
        }
    }

    async handleTokenizedSuggestionAction(event) {
        const button = event.target?.closest?.('[data-tokenized-suggestion-action]');
        if (!button || button.dataset.tokenizedSuggestionAction !== 'apply') return;
        if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const confirmText = 'PAPER_ONLY';
        if (!await window.QuantUI?.Modal?.confirm?.({
            message: QuantI18n.message('输入 PAPER_ONLY 确认影子执行'), phrase: confirmText, tone: 'warning'
        })) {
            this.showToast('TOKENIZED', '已取消影子执行', 'error');
            return;
        }
        const token = sessionStorage.getItem('auth_token') || '';
        const payload = {
            source: button.dataset.source || 'rebalance',
            symbol: button.dataset.symbol || '',
            action: button.dataset.action || '',
            amountUsdt: Number(button.dataset.amount || 0) || undefined,
            quantity: Number(button.dataset.quantity || 0) || undefined,
            confirmText
        };
        button.disabled = true;
        const originalText = QuantI18n.sourceText(button);
        button.textContent = '执行中';
        try {
            const res = await fetch('/api/tokenized-equities/paper/apply-suggestion', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.message || data.error || '影子建议执行失败');
            this.showToast('TOKENIZED', `${payload.symbol} 影子建议执行完成`, 'success');
            await this.loadTokenizedEquities({ force: true });
        } catch (error) {
            this.showToast('TOKENIZED', error.message || '影子建议执行失败', 'error');
        } finally {
            button.disabled = false;
            button.textContent = originalText || '确认影子执行';
        }
    }

    labelPaperSource(key) {
        const raw = String(key || '').trim();
        const map = {
            quant: '多策略量化',
            direct_open: '直接开仓',
            direct_open_failed: '直接开仓失败',
            auto_ai: '扫描端 AI',
            'scanner:auto_ai': '扫描端 AI',
            llm: '主 LLM 审查',
            llm_forwarded: '主 LLM 转交',
            agent_api: 'Agent API',
            'scanner:high_quality_signal': '历史 Scanner 信号',
            'scanner:executable_candidate': 'Scanner 执行候选',
            signal_trigger: '信号触发',
            exchange_ticker: '交易所行情',
            frontend_tick: '前端刷新',
            paper_take_profit: '影子止盈',
            paper_stop_loss: '影子止损',
            manual_paper_close_all: '手动全部平仓',
            tokenized_auto_paper: '代币化股票自动影子',
            scanner_tokenized_equity_auto: '代币化股票自动影子',
            tokenized_rebalance_manual: '调仓建议人工确认',
            tokenized_exit_manual: '退出建议人工确认',
            dashboard_tokenized_equity: '代币化股票手动影子',
            legacy: '旧状态导入',
            unknown: '未知来源'
        };
        if (!raw) return '-';
        if (map[raw]) return map[raw];
        if (raw.startsWith('scanner:')) return `Scanner ${raw.replace(/^scanner:/, '').replace(/_/g, ' ')}`;
        return raw.replace(/_/g, ' ');
    }

    formatPaperSourceTrail(...keys) {
        const rawKeys = keys.filter(Boolean).map((key) => String(key));
        const labels = rawKeys.map((key) => this.labelPaperSource(key));
        return {
            text: Array.from(new Set(labels)).join(' / ') || '-',
            title: rawKeys.join(' / ') || '-'
        };
    }

    renderPaperSourceBreakdown(state) {
        const list = document.getElementById('paper-source-list');
        if (!list) return;
        const fallbackItems = Object.entries(state.sourceBreakdown || {}).map(([key, count]) => ({
            key,
            label: this.labelPaperSource(key),
            count
        }));
        const items = (state.sourceBreakdownItems || fallbackItems)
            .map((item) => ({ ...item, count: Number(item.count || 0) }))
            .filter((item) => item.count > 0);
        list.innerHTML = items.length ? items.map((item) => `
            <div class="paper-source-item" title="${this.escapeHtml(item.key)}">
                <span class="paper-source-label">${this.escapeHtml(item.label || this.labelPaperSource(item.key))}</span>
                <strong class="paper-source-count">${Number(item.count || 0)}</strong>
            </div>
        `).join('') : '<div class="paper-source-empty">暂无入场来源</div>';
    }

    renderPaperStrategies(strategies) {
        const body = document.getElementById('paper-strategies-body');
        this.setTxt('paper-strategies-count', String(strategies.length));
        if (!body) return;
        if (!strategies.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="11">暂无策略</td></tr>';
            return;
        }
        body.innerHTML = strategies.map((item) => {
            const initial = Number(item.initialBalance || 0);
            const equity = Number(item.equity ?? item.balance ?? 0);
            const realized = Number(item.realizedPnl ?? (Number(item.balance || 0) - initial));
            const unrealized = Number(item.unrealizedPnl || 0);
            const roi = initial > 0 ? ((equity - initial) / initial) * 100 : 0;
            return `
                <tr>
                    <td data-label="策略" data-priority="primary" class="text-cyan">${this.escapeHtml(item.label || item.name)}</td>
                    <td data-label="余额">${item.balance == null ? '待更新' : this.formatPaperMoney(item.balance, '')}</td>
                    <td data-label="权益">${item.equity == null ? '待更新' : this.formatPaperMoney(equity, '')}</td>
                    <td data-label="收益" class="${realized >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${realized >= 0 ? '+' : ''}${realized.toFixed(2)}</td>
                    <td data-label="ROI" class="${item.equity == null || item.initialBalance == null ? '' : roi >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${item.equity == null || item.initialBalance == null ? '待更新' : `${roi >= 0 ? '+' : ''}${roi.toFixed(2)}%`}</td>
                    <td data-label="浮盈亏" class="${item.unrealizedPnl == null ? '' : unrealized >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${item.unrealizedPnl == null ? '待更新' : `${unrealized >= 0 ? '+' : ''}${unrealized.toFixed(2)}`}</td>
                    <td data-label="可用">${item.availableBalance == null ? '待更新' : this.formatPaperMoney(item.availableBalance, '')}</td>
                    <td data-label="仓位">${item.engine === 'quant' ? '量化预算' : `${(Number(item.positionSizePct || 0) * 100).toFixed(1)}%`}</td>
                    <td data-label="止盈/止损">${item.engine === 'quant' ? '量化退出规则' : `${(Number(item.takeProfitPct || 0) * 100).toFixed(1)}% / ${(Number(item.stopLossPct || 0) * 100).toFixed(1)}%`}</td>
                    <td data-label="门槛">${this.escapeHtml(item.engine === 'quant' ? '量化入场风控' : item.minGrade || '-')}</td>
                    <td data-label="交易数">${Number(item.trades || 0)}</td>
                </tr>
            `;
        }).join('');
    }

    renderPaperPositions(positions) {
        const body = document.getElementById('paper-positions-body');
        this.setTxt('paper-positions-count', String(positions.length));
        if (!body) return;
        if (!positions.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="7">暂无持仓</td></tr>';
            return;
        }
        body.innerHTML = positions.map((position) => {
            const pnl = Number(position.unrealizedPnl || 0);
            const pnlPct = Number(position.unrealizedPnlPct || 0) * 100;
            const source = this.formatPaperSourceTrail(position.route, position.source);
            return `
                <tr>
                    <td data-label="币种" data-priority="primary" class="text-cyan">${this.escapeHtml(position.symbol)}</td>
                    <td data-label="方向">${this.escapeHtml(position.side === 'short' ? '做空' : '做多')}</td>
                    <td data-label="策略">${this.escapeHtml(position.strategy || '-')}</td>
                    <td data-label="入场/当前">${Number(position.entryPrice || 0).toFixed(4)} / ${position.valuationMissing ? '待更新' : Number(position.currentPrice || position.entryPrice || 0).toFixed(4)}</td>
                    <td data-label="保证金/杠杆">${Number(position.marginUsed || position.amountUsdt || 0).toFixed(2)} / ${Number(position.leverage || 1).toFixed(1)}x</td>
                    <td data-label="浮盈亏" class="${position.valuationMissing ? '' : pnl >= 0 ? 'paper-num-positive' : 'paper-num-negative'}">${position.valuationMissing ? '待更新（估值缺失或过期）' : `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)`}</td>
                    <td data-label="来源" title="${this.escapeHtml(source.title)}">${this.escapeHtml(source.text)}</td>
                </tr>
            `;
        }).join('');
    }

    updatePaperPager(total, pageSize) {
        const totalPages = Math.max(1, Math.ceil((Number(total) || 0) / Math.max(1, Number(pageSize) || 1)));
        if (this.paperTradesPage > totalPages) this.paperTradesPage = totalPages;
        this.setTxt('paper-trades-count', String(Number(total) || 0));
        this.setTxt('paper-trades-page-info', `${this.paperTradesPage} / ${totalPages}`);
        const pager = document.getElementById('paper-trades-pager');
        if (pager) pager.hidden = this.paperTradesView !== 'table';
        const prevBtn = document.getElementById('paper-trades-prev');
        const nextBtn = document.getElementById('paper-trades-next');
        if (prevBtn) prevBtn.disabled = this.paperTradesPage <= 1 || this.paperTradesLoading;
        if (nextBtn) nextBtn.disabled = this.paperTradesPage >= totalPages || this.paperTradesLoading;
        return totalPages;
    }

    updatePaperTradesViewPanels() {
        const isChart = this.paperTradesView === 'chart';
        document.querySelectorAll('[data-paper-trades-view]').forEach((button) => {
            const active = button.dataset.paperTradesView === this.paperTradesView;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        const chartPanel = document.getElementById('paper-trades-chart-panel');
        const tablePanel = document.getElementById('paper-trades-table-panel');
        if (chartPanel) chartPanel.hidden = !isChart;
        if (tablePanel) tablePanel.hidden = isChart;
        const pager = document.getElementById('paper-trades-pager');
        if (pager) pager.hidden = isChart;
        if (isChart) {
            this.ensurePaperTradesChartInitialized();
            setTimeout(() => this.resizePaperTradesChart(), 80);
        }
    }

    setPaperTradesView(view) {
        const nextView = view === 'table' ? 'table' : 'chart';
        if (this.paperTradesView === nextView) {
            this.updatePaperTradesViewPanels();
            return;
        }
        this.paperTradesView = nextView;
        if (nextView === 'table') this.paperTradesPage = Math.max(1, this.paperTradesPage || 1);
        this.updatePaperTradesViewPanels();
        this.loadPaperTradingTrades({ silent: true });
    }

    getPaperTradeNetChange(trade) {
        if (trade?.cashChange != null && Number.isFinite(Number(trade.cashChange))) return Number(trade.cashChange);
        const pnl = Number(trade?.pnl);
        if (Number.isFinite(pnl)) return pnl;
        const fee = Number(trade?.fee);
        return Number.isFinite(fee) ? -fee : 0;
    }

    buildPaperTradesCurvePoints(trades) {
        const sorted = [...(trades || [])]
            .filter((trade) => trade?.timestamp)
            .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
        const points = [];
        let cumulative = 0;
        for (const trade of sorted) {
            const time = Math.floor(new Date(trade.timestamp).getTime() / 1000);
            if (!Number.isFinite(time)) continue;
            cumulative += this.getPaperTradeNetChange(trade);
            const last = points[points.length - 1];
            if (last && last.time === time) {
                last.value = Number(cumulative.toFixed(4));
            } else {
                points.push({ time, value: Number(cumulative.toFixed(4)) });
            }
        }
        return points;
    }

    togglePaperTradesChartEmpty(show, text = '暂无模拟交易') {
        const panel = document.getElementById('paper-trades-chart-panel');
        const empty = document.getElementById('paper-trades-chart-empty');
        panel?.classList.toggle('is-empty', !!show);
        if (empty) empty.textContent = text;
    }

    renderPaperTradesChart(trades) {
        this.ensurePaperTradesChartInitialized();
        if (!this.paperTradesCurveSeries || !this.paperTradesChartInstance) return;
        const points = this.buildPaperTradesCurvePoints(trades);
        this.paperTradesCurveSeries.setData(points);
        this.togglePaperTradesChartEmpty(points.length === 0, points.length ? '' : '暂无模拟交易');
        if (points.length > 0) {
            const latest = points[points.length - 1]?.value || 0;
            this.setTxt('paper-trades-chart-meta', `近 ${trades.length} 笔累计现金净变动 ${latest >= 0 ? '+' : ''}${latest.toFixed(2)} USDT`);
            this.resizePaperTradesChart();
            this.paperTradesChartInstance.timeScale().fitContent();
        } else {
            this.setTxt('paper-trades-chart-meta', '近 100 笔累计现金净变动');
        }
    }

    renderPaperTrades(trades) {
        const body = document.getElementById('paper-trades-body');
        if (!body) return;
        if (!trades.length) {
            body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">暂无模拟交易</td></tr>';
            return;
        }
        body.innerHTML = trades.map((trade) => {
            const source = this.formatPaperSourceTrail(trade.route || trade.source, trade.engine === 'quant' ? trade.source : null, trade.priceSource);
            const feeLabel = trade.type === 'open' ? '开仓费' : trade.engine === 'quant' ? '双边费' : '平仓费';
            const fee = trade.fee !== undefined ? `${feeLabel} ${Number(trade.fee || 0).toFixed(2)}` : '-';
            const pnlLabel = trade.type === 'funding' ? '资金费收支' : trade.feeComplete === false ? '盈亏（费用不完整）' : '净盈亏';
            const pnl = trade.pnl !== undefined ? `${pnlLabel} ${Number(trade.pnl || 0) >= 0 ? '+' : ''}${Number(trade.pnl || 0).toFixed(2)}` : '-';
            return `
                <tr>
                    <td data-label="时间">${this.escapeHtml(new Date(trade.timestamp).toLocaleString())}</td>
                    <td data-label="币种" data-priority="primary" class="text-cyan">${this.escapeHtml(trade.symbol)}</td>
                    <td data-label="方向">${this.escapeHtml(trade.side === 'short' ? '做空' : '做多')}</td>
                    <td data-label="类型">${this.escapeHtml(trade.type === 'funding' ? '资金费' : trade.type === 'close' ? '平仓 / 减仓' : '开仓')}</td>
                    <td data-label="价格">${trade.price == null ? '--' : Number(trade.price).toFixed(4)}</td>
                    <td data-label="金额">${trade.amountUsdt == null ? '--' : Number(trade.amountUsdt).toFixed(2)}</td>
                    <td data-label="费用/盈亏">${this.escapeHtml(`${fee} / ${pnl}`)}</td>
                    <td data-label="来源" title="${this.escapeHtml([trade.strategy, source.title].filter(Boolean).join(' / '))}">${this.escapeHtml([trade.strategy, source.text].filter(Boolean).join(' / ') || '-')}</td>
                </tr>
            `;
        }).join('');
    }

    async loadPaperTradingStatus(options = {}) {
        // 旧版 /api/paper-trading/* 已下线，保留静默空实现避免缓存/旧调用触发报错弹窗
        this.clearPaperStatusRefresh();
        return { success: true, retired: true };
    }
    async _legacyLoadPaperTradingStatusUnused(options = {}) {
        const { silent = false, withTrades = this.isActiveTab('tab-paper'), force = false } = options;
        if (this.paperStatusLoading && !force) return;
        this.paperStatusLoading = true;
        this.clearPaperStatusRefresh();
        if (!silent) this.setPaperButtonLoading('paper-refresh', true, '刷新中');
        try {
            const query = new URLSearchParams({ includeTrades: '0', engine: document.getElementById('paper-engine-filter')?.value || 'all' });
            const res = await fetch(`/api/paper-trading/status?${query.toString()}`);
            const data = await res.json();
            if (query.get('engine') !== (document.getElementById('paper-engine-filter')?.value || 'all')) return;
            if (!data.success) {
                window.QuantShadow?.render({status:'error',reason:data.message || data.error || '影子账户加载失败，请刷新重试。'});
                this.setTxt('paper-view-status', '统一总览加载失败；当前显示的是上次数据，请刷新重试。');
                if (!silent) this.showToast('ERROR', data.message || data.error || '影子账户加载失败', 'error');
                return;
            }
            window.QuantShadow?.render(data.quant);
            const state = data.state || {};
            this.setTxt('paper-view-status', state.viewError || (state.valuationMissing ? '部分量化持仓缺少有效估值；组合权益待更新，余额及已结算收益仍按账本展示。' : '已合并所选来源。各来源资金独立，不可跨账户调配。'));
            const balance = Number(state.balance || 0);
            const equity = Number(state.equity ?? balance ?? 0);
            const available = Number(state.availableBalance ?? balance ?? 0);
            const initial = Number(state.initialBalance || balance || 0);
            const pnl = equity - initial;
            const performance = state.performance || {};
            const netPnl = Number(performance.netPnl || 0);
            const closeTrades = Number(performance.closeTrades || 0);
            const feeCompletenessRate = Number(performance.feeCompletenessRate || 0);
            const reconciliation = performance.reconciliation || {};
            this.paperConfig = {
                feeRate: Number(data.config?.feeRate ?? this.paperConfig.feeRate ?? 0.0005),
                tickIntervalMs: Number(data.config?.tickIntervalMs ?? this.paperConfig.tickIntervalMs ?? 30000)
            };
            const standalone = state.engine !== 'scanner' && data.quant?.mode === 'standalone' && data.quant?.status !== 'inactive';
            this.setTxt('paper-enabled', standalone ? '独立影子验证' : state.enabled ? '启用' : '关闭');
            this.setTxt('paper-balance', state.balance == null ? '待更新' : this.formatPaperMoney(balance));
            this.setTxt('paper-equity', state.equity == null ? '待更新' : this.formatPaperMoney(equity));
            this.setTxt('paper-available', state.availableBalance == null ? '待更新' : this.formatPaperMoney(available));
            this.setTxt('paper-pnl', state.equity == null || state.initialBalance == null ? '待更新' : this.formatPaperSignedMoney(pnl));
            this.setTxt('paper-net-pnl', performance.netPnl == null ? '待更新' : this.formatPaperSignedMoney(netPnl));
            this.setTxt(
                'paper-fee-completeness',
                closeTrades > 0 ? `${(feeCompletenessRate * 100).toFixed(1)}%` : '--'
            );
            this.setTxt(
                'paper-reconciliation',
                reconciliation.available
                    ? `差额 ${this.formatPaperSignedMoney(Number(reconciliation.difference || 0))}`
                    : '有未平仓或历史费用不完整'
            );
            this.setTxt('paper-positions', String((state.positions || []).length));
            this.setTxt('paper-closed-loop-scope', state.closedLoopScope || '最终执行候选');
            this.setTxt('paper-current-equity-readonly', state.equity == null ? '待更新' : this.formatPaperMoney(equity));
            this.setTxt('paper-last-refresh', `刷新 ${new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false })}`);
            const statusKpi = document.getElementById('paper-enabled')?.closest('.paper-kpi');
            statusKpi?.classList.toggle('is-enabled', !!state.enabled || standalone);
            statusKpi?.classList.toggle('is-disabled', !state.enabled && !standalone);
            const pnlKpi = document.getElementById('paper-pnl')?.closest('.paper-kpi');
            pnlKpi?.classList.toggle('is-positive', state.equity != null && state.initialBalance != null && pnl >= 0);
            pnlKpi?.classList.toggle('is-negative', state.equity != null && state.initialBalance != null && pnl < 0);
            const netPnlKpi = document.getElementById('paper-net-pnl')?.closest('.paper-kpi');
            netPnlKpi?.classList.toggle('is-positive', performance.netPnl != null && netPnl >= 0);
            netPnlKpi?.classList.toggle('is-negative', performance.netPnl != null && netPnl < 0);
            const enabledInput = document.getElementById('paper-enabled-input');
            const resetBalanceInput = document.getElementById('paper-reset-balance-input');
            const feeRateInput = document.getElementById('paper-fee-rate-input');
            const tickIntervalInput = document.getElementById('paper-tick-interval-input');
            if (this.shouldUpdatePaperInput(enabledInput)) enabledInput.checked = !!state.enabled;
            if (this.shouldUpdatePaperInput(resetBalanceInput)) {
                resetBalanceInput.value = String(state.scannerInitialBalance ?? 1000);
            }
            if (this.shouldUpdatePaperInput(feeRateInput)) feeRateInput.value = String(this.paperConfig.feeRate);
            if (this.shouldUpdatePaperInput(tickIntervalInput)) tickIntervalInput.value = String(this.paperConfig.tickIntervalMs);
            this.renderPaperSourceBreakdown(state);
            this.renderPaperStrategies(state.strategies || []);
            this.renderPaperPositions(state.positions || []);
            this.paperTradesTotal = Number(state.tradesTotal || this.paperTradesTotal || 0);
            this.updatePaperPager(this.paperTradesTotal, this.paperTradesPageSize);
            if (withTrades) await this.loadPaperTradingTrades({ silent: true });
        } catch (e) {
            window.QuantShadow?.render({status:'error',reason:'影子账户请求失败，请检查网络后刷新。'});
            this.setTxt('paper-view-status', '统一总览请求失败；当前显示的是上次数据，请刷新重试。');
            if (!silent) this.showToast('NETWORK ERROR', '影子账户加载失败', 'error');
        } finally {
            this.paperStatusLoading = false;
            if (!silent) this.setPaperButtonLoading('paper-refresh', false);
            this.schedulePaperStatusRefresh();
        }
    }

    async loadPaperTradingTrades(options = {}) {
        const { silent = false } = options;
        if (this.paperTradesLoading) {
            this.paperTradesPendingReload = true;
            return;
        }
        this.paperTradesLoading = true;
        this.paperTradesPendingReload = false;
        this.updatePaperTradesViewPanels();
        const isChartView = this.paperTradesView === 'chart';
        const body = document.getElementById('paper-trades-body');
        if (!silent && isChartView) this.togglePaperTradesChartEmpty(true, '加载中...');
        if (!silent && !isChartView && body) body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">加载中...</td></tr>';
        this.updatePaperPager(this.paperTradesTotal, this.paperTradesPageSize);
        try {
            const query = new URLSearchParams({
                engine: document.getElementById('paper-engine-filter')?.value || 'all',
                page: String(isChartView ? 1 : this.paperTradesPage),
                pageSize: String(isChartView ? this.paperTradesChartPageSize : this.paperTradesPageSize)
            });
            const res = await fetch(`/api/paper-trading/trades?${query.toString()}`);
            const data = await res.json();
            if (query.get('engine') !== (document.getElementById('paper-engine-filter')?.value || 'all')) { this.paperTradesPendingReload = true; return; }
            if (!data.success) {
                if (isChartView) this.togglePaperTradesChartEmpty(true, '曲线加载失败');
                if (!isChartView && body) body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">流水加载失败</td></tr>';
                return;
            }
            this.paperTradesTotal = Number(data.total || 0);
            if (isChartView) {
                this.updatePaperPager(this.paperTradesTotal, this.paperTradesPageSize);
                this.renderPaperTradesChart(data.trades || []);
                return;
            }
            const responsePageSize = Number(data.pageSize || this.paperTradesPageSize);
            const totalPages = Math.max(1, Math.ceil(this.paperTradesTotal / Math.max(1, responsePageSize)));
            if (Number(data.page || this.paperTradesPage) > totalPages) {
                this.paperTradesPage = totalPages;
                const retryQuery = new URLSearchParams({
                    engine: query.get('engine'),
                    page: String(this.paperTradesPage),
                    pageSize: String(this.paperTradesPageSize)
                });
                const retryRes = await fetch(`/api/paper-trading/trades?${retryQuery.toString()}`);
                const retryData = await retryRes.json();
                if (query.get('engine') !== (document.getElementById('paper-engine-filter')?.value || 'all')) { this.paperTradesPendingReload = true; return; }
                if (!retryData.success) {
                    if (body) body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">流水加载失败</td></tr>';
                    return;
                }
                this.paperTradesTotal = Number(retryData.total || 0);
                this.updatePaperPager(this.paperTradesTotal, Number(retryData.pageSize || this.paperTradesPageSize));
                this.renderPaperTrades(retryData.trades || []);
                return;
            }
            this.updatePaperPager(this.paperTradesTotal, responsePageSize);
            this.renderPaperTrades(data.trades || []);
        } catch (e) {
            if (isChartView) this.togglePaperTradesChartEmpty(true, '曲线加载失败');
            if (!isChartView && body) body.innerHTML = '<tr class="paper-empty-row"><td colspan="8">流水加载失败</td></tr>';
        } finally {
            this.paperTradesLoading = false;
            this.updatePaperPager(this.paperTradesTotal, this.paperTradesPageSize);
            if (this.paperTradesPendingReload) {
                this.paperTradesPendingReload = false;
                this.loadPaperTradingTrades({ silent: true });
            }
        }
    }

    openPaperActionConfirm({ title, message, detail, confirmText = '确认' }) {
        if (this._paperActionResolver) {
            try { this._paperActionResolver(false); } catch {}
            this._paperActionResolver = null;
        }
        const modal = document.getElementById('paper-action-confirm-modal');
        this.setTxt('paper-action-confirm-title', title);
        this.setTxt('paper-action-confirm-message', message);
        this.setTxt('paper-action-confirm-detail', detail);
        const ok = document.getElementById('paper-action-confirm-ok');
        if (ok) ok.textContent = confirmText;
        if (modal) modal.classList.add('show');
        return new Promise((resolve) => {
            this._paperActionResolver = resolve;
        });
    }

    resolvePaperActionConfirm(confirmed) {
        const modal = document.getElementById('paper-action-confirm-modal');
        if (modal) modal.classList.remove('show');
        const resolver = this._paperActionResolver;
        this._paperActionResolver = null;
        if (resolver) resolver(Boolean(confirmed));
    }

    async savePaperTradingConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const enabled = !!document.getElementById('paper-enabled-input')?.checked;
        const feeRate = Number(document.getElementById('paper-fee-rate-input')?.value || 0.0005);
        const tickIntervalMs = Number(document.getElementById('paper-tick-interval-input')?.value || 30000);
        if (!Number.isFinite(feeRate) || feeRate < 0) { this.showToast('ERROR', '手续费率必须大于等于0', 'error'); return; }
        if (!Number.isFinite(tickIntervalMs) || tickIntervalMs < 5000) { this.showToast('ERROR', '刷新间隔不能低于5000ms', 'error'); return; }
        this.setPaperButtonLoading('paper-save', true, '保存中');
        try {
            const res = await fetch('/api/paper-trading/config', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` }, body: JSON.stringify({ enabled, feeRate, tickIntervalMs }) });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                this.clearPaperInputTouched();
                this.paperConfig = { feeRate, tickIntervalMs };
                this.showToast('PAPER', '影子账户配置已保存', 'success');
                await this.loadPaperTradingStatus({ withTrades: true, force: true });
            }
            else this.showToast('ERROR', data.message || data.error || '保存失败', 'error');
        } catch (e) { this.showToast('NETWORK ERROR', '保存失败', 'error'); }
        finally { this.setPaperButtonLoading('paper-save', false); }
    }

    async closeAllPaperTradingPositions() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const ok = await this.openPaperActionConfirm({
            title: '扫描器模拟仓位全平',
            message: '确认平掉扫描器策略账户的全部模拟持仓？',
            detail: '仅处理 balanced / strict-s / aggressive 的仓位并写入流水。多策略量化模拟仓继续按各自退出规则管理。',
            confirmText: '全部平仓'
        });
        if (!ok) return;
        this.setPaperButtonLoading('paper-close-all', true, '平仓中');
        try {
            const res = await fetch('/api/paper-trading/close-all', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` } });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) { this.paperTradesPage = 1; this.showToast('PAPER', '扫描器模拟仓位已全部平仓', 'success'); await this.loadPaperTradingStatus({ withTrades: true, force: true }); }
            else this.showToast('ERROR', data.message || data.error || '平仓失败', 'error');
        } catch (e) { this.showToast('NETWORK ERROR', '平仓失败', 'error'); }
        finally { this.setPaperButtonLoading('paper-close-all', false); }
    }

    async resetPaperTrading() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const balance = Number(document.getElementById('paper-reset-balance-input')?.value || 1000);
        if (!Number.isFinite(balance) || balance <= 0) { this.showToast('ERROR', '每策略初始本金必须大于0', 'error'); return; }
        const ok = await this.openPaperActionConfirm({
            title: '重置扫描器账户',
            message: `确认将每个影子策略重置为 ${balance.toFixed(2)} USDT？`,
            detail: '清空并重建 balanced / strict-s / aggressive 三个扫描器账户，关闭影子开关和伴随验证新入场。多策略量化账本与已有模拟仓保留。',
            confirmText: '确认重置'
        });
        if (!ok) return;
        this.setPaperButtonLoading('paper-reset', true, '重置中');
        try {
            const res = await fetch('/api/paper-trading/reset', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` }, body: JSON.stringify({ balance }) });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                this.paperTradesPage = 1;
                this.clearPaperInputTouched();
                this.showToast('PAPER', '扫描器账户已重置', 'success');
                await this.loadPaperTradingStatus({ withTrades: true, force: true });
            }
            else this.showToast('ERROR', data.message || data.error || '重置失败', 'error');
        } catch (e) { this.showToast('NETWORK ERROR', '重置失败', 'error'); }
        finally { this.setPaperButtonLoading('paper-reset', false); }
    }

    // 中文注释：加载过滤器性能统计（需登录），填充表格
    async loadScannerPerf() {
        const token = sessionStorage.getItem('auth_token');
        const hint = document.getElementById('perf-hint');
        const wrap = document.getElementById('perf-table-wrap');
        const actions = document.getElementById('perf-actions');
        const tbody = document.getElementById('perf-body');
        const last = document.getElementById('perf-last-refresh');
        const runtimeSummary = document.getElementById('perf-runtime-summary');
        const arbiterWrap = document.getElementById('arbiter-table-wrap');
        const arbiterSummary = document.getElementById('arbiter-summary');
        const reviewPanel = document.getElementById('scanner-review-panel');
        if (hint) hint.style.display = token ? 'none' : 'block';
        if (!token) {
            if (wrap) wrap.style.display = 'none';
            if (actions) actions.style.display = 'none';
            if (runtimeSummary) runtimeSummary.style.display = 'none';
            if (arbiterWrap) arbiterWrap.style.display = 'none';
            if (arbiterSummary) arbiterSummary.style.display = 'none';
            if (reviewPanel) reviewPanel.style.display = 'none';
            if (tbody) tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;">请登录后查看</td></tr>';
            return;
        }
        if (wrap) wrap.style.display = 'block';
        if (actions) actions.style.display = 'flex';
        if (reviewPanel) reviewPanel.style.display = 'block';
        try {
            await this.ensureFilterNames();
            if (tbody) tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;">加载中...</td></tr>';
            const res = await fetch('/api/scanner/perf', { headers: { 'Authorization': `Bearer ${token}` } });
            if (this.handleAuthFailureResponse(res)) return;
            const json = await res.json();
            this.renderScannerPerfRuntime(json.scanner || {});
            const stats = json.stats || {};
            const ids = Object.keys(stats).sort((a,b)=> (stats[b].runs||0) - (stats[a].runs||0));
            const rows = ids.map(id => {
                const s = stats[id];
                const name = this.filterNameMap.get(id) || id;
                const miss = Number(s.missRate || 0).toFixed(2) + '%';
                const avg = Number(s.avgDuration || 0).toFixed(2);
                const p50 = Number(s.p50 || 0).toFixed(2);
                const p90 = Number(s.p90 || 0).toFixed(2);
                const p99 = Number(s.p99 || 0).toFixed(2);
                return `<tr>
                    <td>${this.escapeHtml(name)}</td>
                    <td>${Number(s.runs || 0)}</td>
                    <td>${this.escapeHtml(miss)}</td>
                    <td>${Number(s.matched || 0)}</td>
                    <td>${this.escapeHtml(avg)}</td>
                    <td>${this.escapeHtml(p50)}</td>
                    <td>${this.escapeHtml(p90)}</td>
                    <td>${this.escapeHtml(p99)}</td>
                </tr>`;
            }).join('');
            if (tbody) tbody.innerHTML = rows || '<tr><td colspan="8" style="text-align:center;">暂无数据</td></tr>';
            await this.loadTradeActionArbiterStatus(token);
            await this.loadScannerReviewSuggestions(token);
            if (last) last.textContent = new Date().toLocaleTimeString(document.documentElement.lang, { hour12: false });
            const btn = document.getElementById('perf-refresh');
            if (btn) btn.onclick = () => this.loadScannerPerf();
        } catch (e) {
            if (tbody) tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:#f77;">加载失败</td></tr>';
        }
    }

    // 中文注释：渲染扫描器运行时摘要，便于在性能弹窗快速判断扫描压力。
    renderScannerPerfRuntime(scanner = {}) {
        const el = document.getElementById('perf-runtime-summary');
        if (!el) return;
        const processStats = scanner.scannerProcess || {};
        const aggregator = scanner.dataAggregator || scanner.aggregator || {};
        const items = [
            ['扫描符号', scanner.symbolsCount ?? scanner.symbolCount ?? '--'],
            ['最近信号', scanner.signalsCount ?? scanner.recentSignals ?? '--'],
            ['处理队列', processStats.queueSize ?? processStats.pendingSignals ?? '--'],
            ['处理间隔(ms)', processStats.intervalMs ?? processStats.processInterval ?? '--'],
            ['聚合缓存', aggregator.cacheSize ?? aggregator.dedupSize ?? '--'],
            ['聚合命中', aggregator.hitCount ?? aggregator.acceptedSignals ?? '--'],
        ];
        el.innerHTML = items.map(([label, value]) => `
            <div class="stat-row"><span class="stat-label">${this.escapeHtml(label)}</span><span class="stat-val">${this.escapeHtml(String(value ?? '--'))}</span></div>
        `).join('');
        el.style.display = 'grid';
    }

    async loadTradeActionArbiterStatus(token) {
        const wrap = document.getElementById('arbiter-table-wrap');
        const summaryEl = document.getElementById('arbiter-summary');
        const tbody = document.getElementById('arbiter-body');
        if (!wrap || !tbody) return;
        try {
            const configuredLimit = Number(document.getElementById('dp-arbiter-recent_limit')?.value || 50);
            const limit = Math.min(500, Math.max(10, Number.isFinite(configuredLimit) ? configuredLimit : 50));
            const res = await fetch(`/api/trade-action-arbiter/status?limit=${encodeURIComponent(String(limit))}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.message || '读取失败');
            const stats = data.stats || {};
            if (summaryEl) {
                summaryEl.textContent = `交易动作仲裁：${data.enabled ? '已启用' : '已关闭'}，${data.enforce ? '强制执行预留' : '影子审计'}，最近${stats.total || 0}条，冲突${stats.conflicts || 0}组，压制${stats.suppressed || 0}条`;
                summaryEl.style.display = 'block';
            }
            const rows = Array.isArray(data.recent) ? data.recent : [];
            const sourceName = (source) => ({
                stop_loss: '止损',
                stop_loss_price: '价位止损',
                max_holding: '最大持仓',
                trailing_stop: '移动止盈',
                partial_profit: '分批止盈',
                dynamic_reduce: '主动减仓',
                pyramid_add: '金字塔加仓',
                scanner_direct_open: '扫描直开',
                scanner_ai_open: '扫描AI开仓',
                llm_open: 'LLM开仓',
                loss_reduce_recovery_exit: '回本退出',
                low_efficiency_exit: '低效退出',
                account_close_all: '账户全平',
            })[source] || source || '-';
            const actionName = (kind) => ({
                force_close: '强制平仓',
                close: '平仓',
                partial_close: '部分平仓',
                reduce: '减仓',
                add: '加仓',
                open: '开仓',
            })[kind] || kind || '-';
            const decisionName = (decision) => ({
                observed: '观察',
                selected: '选中',
                suppressed: '压制',
            })[decision] || decision || '-';
            tbody.innerHTML = rows.length ? rows.map((row) => {
                const time = row.createdAt ? new Date(row.createdAt).toLocaleTimeString(document.documentElement.lang, { hour12: false }) : '-';
                return `<tr>
                    <td>${this.escapeHtml(time)}</td>
                    <td>${this.escapeHtml(row.symbol || '-')}</td>
                    <td>${this.escapeHtml(sourceName(row.source))}</td>
                    <td>${this.escapeHtml(actionName(row.actionKind))}</td>
                    <td>${this.escapeHtml(decisionName(row.decision))}</td>
                    <td>${this.escapeHtml(row.reasonCode || row.message || '-')}</td>
                </tr>`;
            }).join('') : '<tr><td colspan="6" style="text-align:center;">暂无仲裁记录</td></tr>';
            wrap.style.display = 'block';
        } catch (e) {
            if (summaryEl) {
                summaryEl.textContent = '交易动作仲裁：加载失败';
                summaryEl.style.display = 'block';
            }
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:#f77;">加载失败</td></tr>';
            wrap.style.display = 'block';
        }
    }

    // 中文注释：确保加载过滤器中文名称映射（从后端获取）。
    async loadScannerReviewSuggestions(token = sessionStorage.getItem('auth_token')) {
        const panel = document.getElementById('scanner-review-panel');
        const summaryEl = document.getElementById('scanner-review-summary');
        const tbody = document.getElementById('scanner-review-body');
        if (!panel || !tbody) return;
        if (!token) {
            panel.style.display = 'none';
            return;
        }
        panel.style.display = 'block';
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;">加载中...</td></tr>';
        try {
            const res = await fetch('/api/scanner/review/suggestions?limit=20', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.message || '读取复盘建议失败');
            this.renderScannerReviewSuggestions(data.suggestions || [], data.scheduler || {});
            if (summaryEl) {
                const scheduler = data.scheduler || {};
                const last = scheduler.lastResult;
                const scheduledText = scheduler.scheduled ? '定时已启用' : '定时未启用';
                const lastText = last?.createdAt ? `，最近${last.status || '--'} ${new Date(last.createdAt).toLocaleString(document.documentElement.lang, { hour12: false })}` : '';
                summaryEl.textContent = `${scheduledText}${scheduler.running ? '，运行中' : ''}${lastText}`;
            }
        } catch (error) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; color:#f77;">加载失败</td></tr>';
            if (summaryEl) summaryEl.textContent = error.message || '加载失败';
        }
    }

    renderScannerReviewSuggestions(rows = [], scheduler = {}) {
        const tbody = document.getElementById('scanner-review-body');
        if (!tbody) return;
        const statusLabel = {
            pending: '待审批',
            approved: '已批准',
            rejected: '已拒绝',
            applied: '已应用',
            expired: '已过期',
            failed: '失败'
        };
        const directionLabel = { tighten: '收紧', loosen: '放宽' };
        const toneClass = (status) => ({
            pending: 'text-warn',
            approved: 'text-info',
            applied: 'text-success',
            failed: 'text-danger',
            rejected: 'text-dim',
            expired: 'text-dim'
        })[status] || '';
        const actionsFor = (item) => {
            const id = this.escapeHtml(item.id || '');
            if (item.status === 'pending') {
                return `
                    <button class="cyber-btn scanner-review-mini-btn" data-scanner-review-action="approve" data-id="${id}">批准</button>
                    <button class="cyber-btn scanner-review-mini-btn danger" data-scanner-review-action="reject" data-id="${id}">拒绝</button>
                `;
            }
            if (item.status === 'approved') {
                return `<button class="cyber-btn scanner-review-mini-btn" data-scanner-review-action="apply" data-id="${id}">应用</button>`;
            }
            return '<span class="text-dim">--</span>';
        };
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;">暂无复盘建议</td></tr>';
            return;
        }
        tbody.innerHTML = rows.map((item) => {
            const evidence = item.evidenceSummary || item.reason || '--';
            return `<tr>
                <td class="${toneClass(item.status)}">${this.escapeHtml(statusLabel[item.status] || item.status || '--')}</td>
                <td class="mono">${this.escapeHtml(item.key || '--')}</td>
                <td>${this.escapeHtml(directionLabel[item.direction] || item.direction || '--')}</td>
                <td class="mono">${this.escapeHtml(item.currentValue ?? '--')}</td>
                <td class="mono">${this.escapeHtml(item.suggestedValue ?? '--')}</td>
                <td><span class="scanner-gate-text" title="${this.escapeHtml(evidence)}">${this.escapeHtml(evidence)}</span></td>
                <td>${actionsFor(item)}</td>
            </tr>`;
        }).join('');
    }

    async runScannerLlmReview() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.showOverlay('运行 Scanner LLM 后验复盘...');
        try {
            const res = await fetch('/api/scanner/review/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ windowHours: 24, limit: 100, useLlm: true })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            const result = data.result || {};
            if (!data.success) throw new Error(result.message || data.message || '复盘运行失败');
            const saved = result.review?.saved?.length ?? result.saved?.length ?? 0;
            this.showToast('SCANNER', `后验复盘完成，新增建议 ${saved} 条`, 'success');
            await this.loadScannerReviewSuggestions(token);
        } catch (error) {
            this.showToast('SCANNER', error.message || '后验复盘失败', 'error');
            await this.loadScannerReviewSuggestions(token);
        } finally {
            this.hideOverlay();
        }
    }

    async handleScannerReviewAction(event) {
        const button = event.target?.closest?.('[data-scanner-review-action]');
        if (!button) return;
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const action = button.dataset.scannerReviewAction;
        const id = button.dataset.id;
        if (!id || !action) return;
        if (action === 'apply') {
            const ok = await window.QuantUI?.Modal?.confirm?.({
                    title: '确认应用复盘参数建议',
                    message: '确认应用这条参数建议？应用前后端会检查当前参数值是否已变化。',
                    confirmText: '确认应用',
                    tone: 'warning'
                });
            if (!ok) return;
        }
        const body = action === 'reject' ? { reason: '前端人工拒绝' } : {};
        try {
            const res = await fetch(`/api/scanner/review/suggestions/${encodeURIComponent(id)}/${action}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(body)
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) throw new Error(data.message || '操作失败');
            if (action === 'apply') {
                window.scannerManager?.loadScannerAdmissionConfig?.();
                window.scannerManager?.updateStatus?.();
            }
            this.showToast('SCANNER', '复盘建议操作完成', 'success');
            await this.loadScannerReviewSuggestions(token);
        } catch (error) {
            this.showToast('SCANNER', error.message || '复盘建议操作失败', 'error');
            await this.loadScannerReviewSuggestions(token);
        }
    }

    async ensureFilterNames() {
        try {
            if (this.filterNameMap && this.filterNameMap.size > 0) return;
            const res = await fetch('/api/scanner/filters');
            const data = await res.json();
            const list = (data && data.filters) ? data.filters : [];
            const map = new Map();
            list.forEach(f => { if (f && f.id) map.set(String(f.id), String(f.name || f.id)); });
            this.filterNameMap = map;
        } catch {}
    }
    // 中文注释：令牌到期检测与提醒（距过期<5分钟时给予提醒）
    checkTokenExpiry() {
        const expStr = sessionStorage.getItem('auth_token_exp');
        if (!expStr) return;
        const expMs = this.parseExpiryMs(expStr);
        const now = Date.now();
        const remainMs = expMs - now;
        if (remainMs <= 0) {
            // 中文注释：令牌过期后统一清理会话，避免界面仍停留在已登录状态。
            if (this.isLoggedIn) {
                this.clearAuthSession('令牌已过期，请重新登录', 'error');
            } else {
                sessionStorage.removeItem('auth_token');
                sessionStorage.removeItem('auth_token_exp');
                sessionStorage.removeItem('close_position_password');
                try {
                    localStorage.removeItem('auth_token');
                    localStorage.removeItem('auth_token_exp');
                } catch {}
            }
            return;
        }
        const remainMin = remainMs / 60000;
        if (remainMin <= 5 && this.isLoggedIn) {
            const bucket = `${expMs}:${Math.ceil(remainMin)}`;
            if (this._tokenExpiryWarnedBucket !== bucket) {
                this._tokenExpiryWarnedBucket = bucket;
                this.showToast('WARNING', `令牌将在 ${Math.max(1, Math.ceil(remainMin))} 分钟内过期，请及时保存配置`, 'error');
            }
        }

        // 中文注释：模式按钮绑定已在 initListeners 中处理，这里不重复绑定
    }

    // 中文注释：生成持仓唯一键（符号+方向）
    posKey(symbol, side, positionUid) {
        return positionUid
            ? String(positionUid)
            : `${String(symbol).toUpperCase()}|${String(side||'').toLowerCase()}`;
    }

    // 中文注释：解析令牌过期时间，兼容毫秒时间戳与ISO格式
    parseExpiryMs(val) {
        try {
            if (!val) return undefined;
            const s = String(val).trim();
            if (/^\d{10,}$/.test(s)) {
                const n = Number(s);
                return Number.isFinite(n) ? n : undefined;
            }
            const ms = Date.parse(s);
            return Number.isFinite(ms) ? ms : undefined;
        } catch { return undefined; }
    }

    bindOperationModeControls() {
        // 中文注释：运行模式切换按钮事件（需登录态）
        const btnLoop = document.getElementById('mode-trading-loop');
        const btnScanner = document.getElementById('mode-market-scanner');
        if (btnLoop) {
            btnLoop.onclick = () => {
                if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
                this.showModeConfirm('trading_loop');
            };
        }
        if (btnScanner) {
            btnScanner.onclick = () => {
                if (!this.isLoggedIn) { this.showToast('ERROR', '请先登录', 'error'); return; }
                this.showModeConfirm('market_scanner');
            };
        }
        // 中文注释：模式切换确认弹窗事件绑定
        const mcCancel = document.getElementById('mode-confirm-cancel');
        const mcConfirm = document.getElementById('mode-confirm-confirm');
        if (mcCancel) mcCancel.onclick = () => this.closeModeConfirm();
        document.getElementById('mode-config-open')?.addEventListener('click', () => this.openModeConfig());
        document.getElementById('mode-confirm-modal')?.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); this.closeModeConfirm(); }
            if (event.key !== 'Tab') return;
            const buttons = [...document.querySelectorAll('#mode-confirm-modal button:not(:disabled)')];
            const first = buttons[0], last = buttons[buttons.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        });
        if (mcConfirm) mcConfirm.onclick = async () => {
            const mode = this._pendingMode;
            if (!mode) { document.getElementById('mode-confirm-modal').classList.remove('show'); return; }
            await this.applyOperationMode(mode);
        };
    }

    // --- CONFIG RUNTIME ---
    // 中文注释：读取当前系统运行模式（无需登录），并更新前端显示
    renderTradingRuntime() {
        const safety = this._overviewSafety;
        const mode = safety?.mode || this.currentMode;
        const master = this.tradingLoopsEnabled;
        const policy = this._overviewPortfolio;
        const portfolio = mode === 'trading_loop' && ['execute', 'shadow'].includes(policy?.mode);
        const eventScan = portfolio && ['event', 'hybrid'].includes(policy.trigger);
        const task = safety?.runtimeLoad?.schedulers?.['portfolio-signal-scan'];
        const sourceActive = master === true && safety?.tradingLoop?.tradingLoopScheduled &&
            task?.stopped === false && safety?.scanner?.isRunning && safety.scanner.portfolioSource &&
            safety.scannerBridge?.signalBridge?.portfolio && safety.scannerBridge.healthy;
        const banner = document.getElementById('portfolio-scan-state');
        if (banner) {
            banner.hidden = !eventScan;
            if (eventScan) {
                const status = document.getElementById('portfolio-scan-badge');
                const scheduled = sourceActive;
                status.dataset.tone = scheduled ? 'ok' : 'warn';
                QuantI18n.bind(status, !safety ? '待确认' : scheduled ? '桥接运行中 · 最近检查 {time}' : '组合扫描未调度',
                    { time: task?.lastStartedAt ? new Date(task.lastStartedAt).toLocaleTimeString() : '—' });
            }
        }
        const scan = document.getElementById('ops-scanner-status');
        if (scan && safety) {
            const isPortfolioScan = eventScan || Boolean(safety.scanner?.portfolioSource);
            QuantI18n.bind(scan.previousElementSibling, isPortfolioScan ? '组合行情扫描' : '独立扫描交易');
            const scheduled = isPortfolioScan
                ? sourceActive
                : Boolean(safety.scanner?.isRunning && !safety.scanner?.portfolioSource);
            this.setOpsText('ops-scanner-status', scheduled ? '运行中' : '停止', scheduled ? 'ok' : 'warn');
        }
        const badge = document.getElementById('wallet-mode-badge');
        if (!badge || !mode) return;
        const name = mode === 'market_scanner' ? '信号扫描' : !portfolio ? 'LLM轮询'
            : policy.mode === 'execute' ? '组合执行' : '组合影子评估';
        const effectiveTrigger = portfolio ? (policy.trigger || 'periodic') : null;
        const trigger = portfolio && ({hybrid:'混合驱动', event:'仅扫描事件', periodic:'仅周期'})[effectiveTrigger];
        const scheduled = mode === 'market_scanner'
            ? Boolean(safety?.scanner?.isRunning && !safety?.scanner?.portfolioSource)
            : safety?.tradingLoop?.tradingLoopScheduled;
        const eventNotReady = portfolio && effectiveTrigger === 'event' && safety && !sourceActive;
        const suffix = master === false ? ' · 总开关关闭' : master === undefined ? ' · 总开关状态未知'
            : scheduled === false ? ' · 主循环未调度'
            : eventNotReady ? ' · 扫描管线未就绪' : '';
        QuantI18n.bind(badge, t => t(name) + (trigger ? ' · ' + t(trigger) : '') + (suffix ? t(suffix) : ''));
        badge.classList.toggle('mode-scanner', mode === 'market_scanner');
        badge.classList.toggle('mode-loop', mode !== 'market_scanner');
    }

    async loadOperationMode() {
        try {
            const res = await fetch('/api/system/mode');
            const data = await res.json();
            if (!res.ok || !data.success || !['market_scanner', 'trading_loop'].includes(data.mode)) {
                throw new Error(data.message || '无法读取运行模式');
            }
            const mode = data.mode;
            this.currentMode = mode;
            this.tradingLoopsEnabled = typeof data.tradingLoopsEnabled === 'boolean' ? data.tradingLoopsEnabled : undefined;
            this._overviewPortfolio = null;
            this.renderTradingRuntime();
            const token = window.TradingAuditUI?.getAuthToken?.() || sessionStorage.getItem('auth_token');
            if (mode === 'trading_loop' && token) {
                fetch('/api/decision-dispatch/portfolio/monitor', {
                    cache: 'no-store', headers: { Authorization: 'Bearer ' + token }
                }).then(r => r.ok ? r.json() : null).then(status => {
                    if (!status?.success || this.currentMode !== mode) return;
                    this._overviewPortfolio = { mode: status.mode, trigger: status.trigger };
                    this.renderTradingRuntime();
                }).catch(() => {});
            }
            return data;
        } catch (e) {
            this.tradingLoopsEnabled = undefined;
            const badge = document.getElementById('wallet-mode-badge');
            QuantI18n.bind(badge, '运行模式状态未知');
            return null;
        }
    }

    setModeStatus(message, type = 'info') {
        const status = document.getElementById('mode-confirm-status');
        if (status) { status.textContent = message; status.dataset.type = type; }
    }

    closeModeConfirm() {
        if (this._modeApplying) return;
        document.getElementById('mode-confirm-modal')?.classList.remove('show');
        this._pendingMode = null;
        this._modeTrigger?.focus();
    }

    openModeConfig() {
        if (this._modeApplying) return;
        this.closeModeConfirm();
        document.getElementById('config-tab')?.click();
        document.querySelector('.tab-btn[data-tab="tab-ai-loop"]')?.click();
        document.getElementById('cfg-TRADING_LOOPS_ENABLED')?.scrollIntoView({ block: 'center' });
        document.getElementById('cfg-TRADING_LOOPS_ENABLED')?.focus();
    }

    // 中文注释：显示模式切换确认弹窗（根据目标模式渲染提示语）
    async showModeConfirm(mode) {
        if (this._modeApplying) return;
        this._modeTrigger = document.activeElement;
        this._pendingMode = mode;
        const modal = document.getElementById('mode-confirm-modal');
        const text = document.getElementById('mode-confirm-text');
        const confirm = document.getElementById('mode-confirm-confirm');
        if (confirm) { confirm.disabled = true; confirm.textContent = '确认切换'; }
        const cancel = document.getElementById('mode-confirm-cancel');
        if (cancel) cancel.textContent = '取消';
        this.setModeStatus('正在读取自动交易总开关状态…');
        if (text) text.textContent = '切换模式不会自动打开自动交易总开关。';
        if (modal) modal.classList.add('show');
        document.getElementById('mode-confirm-cancel')?.focus();
        const state = await this.loadOperationMode();
        if (this._pendingMode !== mode) return;
        if (text) {
            const name = mode === 'market_scanner' ? '信号扫描模式' : 'LLM轮询模式';
            const desc = this.tradingLoopsEnabled === true
                ? '将停止另一模式，并提交所选模式的后台启动请求；实际运行状态请查看对应页面。'
                : '本次仅保存模式，不会启动扫描器或LLM决策循环。';
            text.textContent = `目标模式：${name}。${desc}请确认是否继续。`;
        }
        this.setModeStatus(!state ? '无法确认总开关状态，请关闭后重新打开重试。'
            : this.tradingLoopsEnabled === false ? '自动交易总开关已关闭。请前往配置 → AI循环决策 → 启用自动交易循环，并保存并生效。'
            : this.tradingLoopsEnabled === true ? '自动交易总开关已开启。' : '总开关状态未知，请刷新页面后重试。',
            this.tradingLoopsEnabled === true ? 'info' : 'error');
        if (confirm) {
            confirm.disabled = !state || this.tradingLoopsEnabled === undefined;
            confirm.textContent = this.tradingLoopsEnabled === false ? '仅保存模式' : '确认切换';
        }
    }

    // 中文注释：应用系统运行模式（需要认证），后端将互斥启停对应体系
    async applyOperationMode(mode) {
        if (this._modeApplying) return;
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.setModeStatus('请先登录', 'error'); this.showToast('ERROR', '请先登录', 'error'); return; }
        this._modeApplying = true;
        const controls = ['mode-confirm-confirm', 'mode-confirm-cancel', 'mode-config-open'].map(id => document.getElementById(id));
        controls.forEach(el => { if (el) el.disabled = true; });
        this.setModeStatus('正在提交模式切换…');
        this.showOverlay('切换模式中...');
        try {
            const res = await fetch('/api/system/mode', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ mode })
            });
            if (this.handleAuthFailureResponse(res)) { this.setModeStatus('登录已失效，请重新登录后重试。', 'error'); return; }
            const data = await res.json();
            if (res.ok && data.success) {
                await this.loadOperationMode();
                window.refreshOperationModeBanners?.();
                this.loadOpsSafetyStatus?.();
                window.scannerManager?.updateStatus?.();
                const tip = data.tradingLoopsEnabled === false
                    ? `${data.message || '模式已保存，自动交易总开关已关闭，未启动循环'}。请前往配置启用自动交易循环，并保存并生效。`
                    : data.starting === true ? '模式已保存，正在后台启动；请在对应页面确认实际运行状态。'
                    : '模式已保存，尚未确认运行状态，请查看对应页面。';
                this.setModeStatus(tip, data.tradingLoopsEnabled === false ? 'error' : 'info');
                this.showToast('MODE', tip, 'info');
                this._pendingMode = null;
                if (controls[1]) controls[1].textContent = '关闭';
            } else {
                this.setModeStatus(data.message || '模式切换失败', 'error');
                this.showToast('ERROR', data.message || '模式切换失败', 'error');
            }
        } catch (e) {
            this.setModeStatus('请求失败，无法确认是否已保存模式。请刷新状态后再操作。', 'error');
            this.showToast('NETWORK ERROR', '模式切换失败', 'error');
        } finally {
            this._modeApplying = false;
            controls.forEach(el => { if (el) el.disabled = false; });
            if (controls[0] && !this._pendingMode) controls[0].disabled = true;
            this.hideOverlay();
            controls[1]?.focus();
        }
    }
    async loadRuntimeConfig({ silent = false } = {}) {
        window.AdvancedSettings?.load();
        const token = sessionStorage.getItem('auth_token');
        if (!token) { if (!silent) this.showToast('ERROR', '请先登录', 'error'); return; }
        if (!silent) this.showOverlay('加载配置...');
        const loadStatus = document.getElementById('config-load-status');
        try {
            const fetcher = window.QuantUI?.apiFetch || fetch;
            const res = await fetcher('/api/config/runtime', { headers: { 'Authorization': `Bearer ${token}` }});
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!res.ok || !data.success) throw new Error(data.message || '读取配置失败');
            const cfg = data.config || {};
            const setVal = (id, entry) => { const el = document.getElementById(id); if (el && entry) el.value = String(entry.value ?? ''); };
            const setChk = (id, entry) => { const el = document.getElementById(id); if (el && entry) el.checked = String(entry.value) === 'true'; };
            document.querySelectorAll('[data-dashboard-setting]').forEach(el => {
                const entry = cfg[el.id.replace(/^cfg-/, '')];
                if (!entry) return;
                if (el.type === 'checkbox') el.checked = String(entry.value) === 'true';
                else el.value = String(entry.value ?? '');
            });
            setChk('cfg-TRADING_LOOPS_ENABLED', cfg.TRADING_LOOPS_ENABLED || { value: 'false' });
            setChk('cfg-AUTO_RECOVER_RECONCILED_HALT', cfg.AUTO_RECOVER_RECONCILED_HALT || { value: 'true' });
            setVal('cfg-TRADING_STRATEGY', cfg.TRADING_STRATEGY);
            setVal('cfg-TRADING_INTERVAL_MINUTES', cfg.TRADING_INTERVAL_MINUTES);
            setVal('cfg-AI_MODEL_NAME', cfg.AI_MODEL_NAME);
            setVal('cfg-OPENAI_BASE_URL', cfg.OPENAI_BASE_URL);
            setVal('cfg-OPENAI_API_KEY', { value: '' });
            setVal('cfg-EXCHANGE', cfg.EXCHANGE || { value: 'gate' });
            setChk('cfg-GATE_USE_TESTNET', cfg.GATE_USE_TESTNET);
            setChk('cfg-OKX_USE_TESTNET', cfg.OKX_USE_TESTNET);
            setChk('cfg-BINANCE_USE_TESTNET', cfg.BINANCE_USE_TESTNET);
            setChk('cfg-BINANCE_USE_WEBSOCKET', cfg.BINANCE_USE_WEBSOCKET || { value: 'true' });
            setVal('cfg-BINANCE_WS_URL', cfg.BINANCE_WS_URL || { value: '' });
            setVal('cfg-OKX_WS_URL', cfg.OKX_WS_URL || { value: '' });
            setVal('cfg-GATE_API_KEY', { value: '' });
            setVal('cfg-GATE_API_SECRET', { value: '' });
            setVal('cfg-OKX_API_KEY', { value: '' });
            setVal('cfg-OKX_API_SECRET', { value: '' });
            setVal('cfg-OKX_API_PASSPHRASE', { value: '' });
            setVal('cfg-BINANCE_API_KEY', { value: '' });
            setVal('cfg-BINANCE_API_SECRET', { value: '' });
            this.setSecretPlaceholder('cfg-GATE_API_KEY', cfg.GATE_API_KEY, '留空则不覆盖当前Key');
            this.setSecretPlaceholder('cfg-GATE_API_SECRET', cfg.GATE_API_SECRET, '留空则不覆盖当前Secret');
            this.setSecretPlaceholder('cfg-OKX_API_KEY', cfg.OKX_API_KEY, '留空则不覆盖当前Key');
            this.setSecretPlaceholder('cfg-OKX_API_SECRET', cfg.OKX_API_SECRET, '留空则不覆盖当前Secret');
            this.setSecretPlaceholder('cfg-OKX_API_PASSPHRASE', cfg.OKX_API_PASSPHRASE, '留空则不覆盖当前Passphrase');
            this.setSecretPlaceholder('cfg-BINANCE_API_KEY', cfg.BINANCE_API_KEY, '留空则不覆盖当前Key');
            this.setSecretPlaceholder('cfg-BINANCE_API_SECRET', cfg.BINANCE_API_SECRET, '留空则不覆盖当前Secret');
            setChk('cfg-NOTIFICATION_ENABLED', cfg.NOTIFICATION_ENABLED);
            setVal('cfg-NOTIFICATION_MIN_LEVEL', cfg.NOTIFICATION_MIN_LEVEL || { value: 'info' });
            setVal('cfg-NOTIFICATION_WEBHOOK_URL', { value: '' });
            setVal('cfg-NOTIFICATION_WEBHOOK_SECRET', { value: '' });
            setVal('cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN', { value: '' });
            setVal('cfg-NOTIFICATION_TELEGRAM_CHAT_ID', cfg.NOTIFICATION_TELEGRAM_CHAT_ID);
            setChk('cfg-TELEGRAM_COMMANDS_ENABLED', cfg.TELEGRAM_COMMANDS_ENABLED);
            setVal('cfg-TELEGRAM_COMMANDS_POLL_INTERVAL_MS', cfg.TELEGRAM_COMMANDS_POLL_INTERVAL_MS || { value: '3000' });
            setVal('cfg-NOTIFICATION_BARK_URL', { value: '' });
            this.setSecretPlaceholder('cfg-NOTIFICATION_WEBHOOK_URL', cfg.NOTIFICATION_WEBHOOK_URL, '留空则不覆盖当前URL');
            this.setSecretPlaceholder('cfg-NOTIFICATION_WEBHOOK_SECRET', cfg.NOTIFICATION_WEBHOOK_SECRET, '可选，留空则不覆盖');
            this.setSecretPlaceholder('cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN', cfg.NOTIFICATION_TELEGRAM_BOT_TOKEN, '留空则不覆盖当前Token');
            this.setSecretPlaceholder('cfg-NOTIFICATION_BARK_URL', cfg.NOTIFICATION_BARK_URL, '留空则不覆盖当前URL');
            setVal('cfg-ACCOUNT_STOP_LOSS_USDT', cfg.ACCOUNT_STOP_LOSS_USDT);
			setVal('cfg-ACCOUNT_MAX_LOSS_USDT', cfg.ACCOUNT_MAX_LOSS_USDT);
            setVal('cfg-ACCOUNT_TAKE_PROFIT_USDT', cfg.ACCOUNT_TAKE_PROFIT_USDT);
            setVal('cfg-ACCOUNT_DRAWDOWN_WARNING_PERCENT', cfg.ACCOUNT_DRAWDOWN_WARNING_PERCENT);
            setVal('cfg-ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT', cfg.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT);
            setVal('cfg-ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT', cfg.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT);
            setVal('cfg-MAX_POSITIONS', cfg.MAX_POSITIONS);
            setVal('cfg-MAX_LEVERAGE', cfg.MAX_LEVERAGE);
            setVal('cfg-MAX_HOLDING_HOURS', cfg.MAX_HOLDING_HOURS);
            setVal('cfg-EXTREME_STOP_LOSS_PERCENT', cfg.EXTREME_STOP_LOSS_PERCENT);
            setVal('cfg-RECENT_CLOSE_COOLDOWN_MINUTES', cfg.RECENT_CLOSE_COOLDOWN_MINUTES);
            setVal('cfg-POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT', cfg.POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT);
            setVal('cfg-POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT', cfg.POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT);
            setVal('cfg-POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT', cfg.POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT);
            setVal('cfg-POSITION_CYCLE_MIN_MARGIN_USDT', cfg.POSITION_CYCLE_MIN_MARGIN_USDT);
            setChk('cfg-POSITION_CYCLE_REQUIRE_HEDGE_INTENT', cfg.POSITION_CYCLE_REQUIRE_HEDGE_INTENT || { value: 'true' });
            setVal('cfg-POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT', cfg.POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT);
            // 信号参数
            setVal('cfg-SIGNAL_CHECK_INTERVAL_SECONDS', cfg.SIGNAL_CHECK_INTERVAL_SECONDS);
            setVal('cfg-SIGNAL_COOLDOWN_SECONDS', cfg.SIGNAL_COOLDOWN_SECONDS);
            setVal('cfg-AI_MAX_OUTPUT_TOKENS', cfg.AI_MAX_OUTPUT_TOKENS);
            setVal('cfg-AI_MAX_STEPS', cfg.AI_MAX_STEPS);
            setVal('cfg-AI_TEMPERATURE', cfg.AI_TEMPERATURE);
            setVal('cfg-AI_TOOL_AUDIT_MAX_CHARS', cfg.AI_TOOL_AUDIT_MAX_CHARS);
            setVal('cfg-AI_DECISION_TIMEOUT_SECONDS', cfg.AI_DECISION_TIMEOUT_SECONDS);
            setVal('cfg-LLM_HISTORY_DECISIONS_LIMIT', cfg.LLM_HISTORY_DECISIONS_LIMIT);
            setVal('cfg-LLM_HISTORY_DECISION_MAX_CHARS', cfg.LLM_HISTORY_DECISION_MAX_CHARS);
            setChk('cfg-LLM_HISTORY_INCLUDE_TOOL_SUMMARY', cfg.LLM_HISTORY_INCLUDE_TOOL_SUMMARY);
            setVal('cfg-LLM_SUB_AGENT_CONTEXT_MODE', cfg.LLM_SUB_AGENT_CONTEXT_MODE || 'compact');
            setVal('cfg-LLM_SUB_AGENT_CONTEXT_MAX_CHARS', cfg.LLM_SUB_AGENT_CONTEXT_MAX_CHARS);
            setChk('cfg-NEWS_INSIGHT_ENABLED', cfg.NEWS_INSIGHT_ENABLED || { value: 'true' });
            setVal('cfg-NEWS_INSIGHT_FEED_URLS', cfg.NEWS_INSIGHT_FEED_URLS || { value: '' });
            setVal('cfg-NEWS_INSIGHT_INTERVAL_MINUTES', cfg.NEWS_INSIGHT_INTERVAL_MINUTES || { value: 360 });
            setVal('cfg-NEWS_INSIGHT_PRE_EVENT_MINUTES', cfg.NEWS_INSIGHT_PRE_EVENT_MINUTES || { value: 60 });
            setVal('cfg-NEWS_INSIGHT_POST_EVENT_OFFSETS', cfg.NEWS_INSIGHT_POST_EVENT_OFFSETS || { value: '3,10,25,45' });
            setChk('cfg-NEWS_INSIGHT_PROMPT_ENABLED', cfg.NEWS_INSIGHT_PROMPT_ENABLED || { value: 'true' });
            setChk('cfg-NEWS_INSIGHT_PROMPT_INCLUDE_SCORES', cfg.NEWS_INSIGHT_PROMPT_INCLUDE_SCORES || { value: 'false' });
            setVal('cfg-NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES', cfg.NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES || { value: 390 });
            setVal('cfg-NEWS_INSIGHT_LOOKBACK_HOURS', cfg.NEWS_INSIGHT_LOOKBACK_HOURS || { value: 24 });
            setVal('cfg-NEWS_INSIGHT_MAX_ITEMS', cfg.NEWS_INSIGHT_MAX_ITEMS || { value: 30 });
            setVal('cfg-NEWS_INSIGHT_PROMPT_MAX_CHARS', cfg.NEWS_INSIGHT_PROMPT_MAX_CHARS || { value: 1800 });
            setVal('cfg-NEWS_INSIGHT_MODEL_NAME', cfg.NEWS_INSIGHT_MODEL_NAME || { value: '' });
            setVal('cfg-NEWS_INSIGHT_TIMEOUT_SECONDS', cfg.NEWS_INSIGHT_TIMEOUT_SECONDS || { value: 120 });
            setVal('cfg-NEWS_INSIGHT_RETENTION_DAYS', cfg.NEWS_INSIGHT_RETENTION_DAYS || { value: 14 });
            setChk('cfg-MACRO_CALENDAR_ENABLED', cfg.MACRO_CALENDAR_ENABLED || { value: 'true' });
            setVal('cfg-EVENT_RISK_MODE', cfg.EVENT_RISK_MODE || { value: 'shadow' });
            setVal('cfg-EVENT_RISK_WINDOWS', cfg.EVENT_RISK_WINDOWS || { value: 'fomc:30:90,cpi:15:60,nfp:15:60,pce:15:60' });
            setChk('cfg-MACRO_CALENDAR_FED_ENABLED', cfg.MACRO_CALENDAR_FED_ENABLED || { value: 'true' });
            setChk('cfg-MACRO_CALENDAR_BEA_ENABLED', cfg.MACRO_CALENDAR_BEA_ENABLED || { value: 'true' });
            setChk('cfg-MACRO_CALENDAR_FOREX_FACTORY_ENABLED', cfg.MACRO_CALENDAR_FOREX_FACTORY_ENABLED || { value: 'true' });
            setVal('cfg-MACRO_CALENDAR_MANUAL_EVENTS', cfg.MACRO_CALENDAR_MANUAL_EVENTS || { value: '' });
            setVal('cfg-FRED_API_KEY', { value: '' });
            const fredInput = document.getElementById('cfg-FRED_API_KEY');
            if (fredInput) {
                fredInput.placeholder = cfg.FRED_API_KEY?.configured
                    ? '已配置（留空保存不覆盖当前 Key）'
                    : '未配置；填写 32 位免费 FRED API Key 以同步 CPI/非农';
            }
            // 入场门槛
            setChk('cfg-ENABLE_REGIME_GATE', cfg.ENABLE_REGIME_GATE);
            setVal('cfg-REGIME_SCORE_THRESHOLD', cfg.REGIME_SCORE_THRESHOLD);
            setVal('cfg-OPEN_MAX_SPREAD', cfg.OPEN_MAX_SPREAD);
            setChk('cfg-EXECUTION_MARKET_GATE_ENABLED', cfg.EXECUTION_MARKET_GATE_ENABLED);
            setVal('cfg-EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO', cfg.EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO);
            setVal('cfg-EXECUTION_SHORT_RSI7_FLOOR', cfg.EXECUTION_SHORT_RSI7_FLOOR);
            setVal('cfg-EXECUTION_LONG_RSI7_CEILING', cfg.EXECUTION_LONG_RSI7_CEILING);
            setVal('cfg-EXECUTION_MARKET_GATE_RETRY_MINUTES', cfg.EXECUTION_MARKET_GATE_RETRY_MINUTES);
            setVal('cfg-OPEN_LIQUIDITY_DEPTH_MULTIPLIER', cfg.OPEN_LIQUIDITY_DEPTH_MULTIPLIER);
            setChk('cfg-SCANNER_DECISION_SYMBOL_SCOPE_ENABLED', cfg.SCANNER_DECISION_SYMBOL_SCOPE_ENABLED);
            setVal('cfg-SCANNER_LOW_LIQUIDITY_MIN_GRADE', cfg.SCANNER_LOW_LIQUIDITY_MIN_GRADE || { value: 'S' });
            setVal('cfg-SCANNER_GATE_EVENT_RETENTION_ROWS', cfg.SCANNER_GATE_EVENT_RETENTION_ROWS || { value: 20000 });
            setVal('cfg-MARKET_GATE_PROFILE_MODE', cfg.MARKET_GATE_PROFILE_MODE || { value: 'auto' });
            setChk('cfg-TESTNET_GATE_RELAXED', cfg.TESTNET_GATE_RELAXED || { value: 'true' });
            setVal('cfg-TESTNET_DEPTH_MULTIPLIER_CAP', cfg.TESTNET_DEPTH_MULTIPLIER_CAP);
            setVal('cfg-TESTNET_REALTIME_VOLUME_RATIO_CAP', cfg.TESTNET_REALTIME_VOLUME_RATIO_CAP);
            setVal('cfg-SCANNER_TIERED_MIN_VOLUME_BY_TIER', cfg.SCANNER_TIERED_MIN_VOLUME_BY_TIER);
            setVal('cfg-SCANNER_TIERED_MAX_SPREAD_BY_TIER', cfg.SCANNER_TIERED_MAX_SPREAD_BY_TIER);
            setVal('cfg-SCANNER_TESTNET_TIERED_MIN_VOLUME', cfg.SCANNER_TESTNET_TIERED_MIN_VOLUME);
            setVal('cfg-SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT', cfg.SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT);
            setVal('cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT', cfg.SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT);
            setVal('cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE', cfg.SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE);
            setVal('cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT', cfg.MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT);
            setVal('cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE', cfg.MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE);
            setChk('cfg-ENABLE_IDLE_TRIAL_OVERRIDE', cfg.ENABLE_IDLE_TRIAL_OVERRIDE);
            setVal('cfg-IDLE_TRIAL_MAX_SPREAD', cfg.IDLE_TRIAL_MAX_SPREAD);
            setVal('cfg-IDLE_TRIAL_IMBALANCE_TOLERANCE', cfg.IDLE_TRIAL_IMBALANCE_TOLERANCE);
            setVal('cfg-IDLE_TRIAL_DIRECTIONAL_BIAS', cfg.IDLE_TRIAL_DIRECTIONAL_BIAS);
            setChk('cfg-PROBE_IN_CHOP_ENABLED', cfg.PROBE_IN_CHOP_ENABLED);
            setVal('cfg-PROBE_IN_CHOP_SCORE_MIN', cfg.PROBE_IN_CHOP_SCORE_MIN);
            setVal('cfg-PROBE_IN_CHOP_VOL_RATIO_MIN', cfg.PROBE_IN_CHOP_VOL_RATIO_MIN);
            setVal('cfg-PROBE_IN_CHOP_CAP_PERCENT', cfg.PROBE_IN_CHOP_CAP_PERCENT);
            setVal('cfg-PROBE_IN_CHOP_MAX_LEVERAGE', cfg.PROBE_IN_CHOP_MAX_LEVERAGE);
            setVal('cfg-OPEN_SLIPPAGE_WARN_PERCENT', cfg.OPEN_SLIPPAGE_WARN_PERCENT);
            setVal('cfg-OPEN_SLIPPAGE_ROLLBACK_PERCENT', cfg.OPEN_SLIPPAGE_ROLLBACK_PERCENT);
            // 中文注释：横盘高分条件放行参数
            setChk('cfg-CHOP_HIGH_SCORE_ENABLED', cfg.CHOP_HIGH_SCORE_ENABLED);
            setVal('cfg-CHOP_HIGH_SCORE_MIN', cfg.CHOP_HIGH_SCORE_MIN);
            setVal('cfg-CHOP_HIGH_SCORE_CAP_PERCENT', cfg.CHOP_HIGH_SCORE_CAP_PERCENT);
            setVal('cfg-CHOP_HIGH_SCORE_MAX_LEVERAGE', cfg.CHOP_HIGH_SCORE_MAX_LEVERAGE);
            // 监控保护参数
            setChk('cfg-GLOBAL_RISK_OVERRIDE_ENABLED', cfg.GLOBAL_RISK_OVERRIDE_ENABLED);
            this.fillGlobalRiskForm(cfg, data.globalRiskForm);
            setChk('cfg-AI_RISK_TOOL_GUARD_ENABLED', cfg.AI_RISK_TOOL_GUARD_ENABLED);
            setVal('cfg-AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT', cfg.AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT);
            setVal('cfg-AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT', cfg.AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT);
            setVal('cfg-AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT', cfg.AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT);
            setVal('cfg-TRAILING_CONFIRMATION_CHECKS', cfg.TRAILING_CONFIRMATION_CHECKS);
            setVal('cfg-STOPLOSS_CONFIRMATION_CHECKS', cfg.STOPLOSS_CONFIRMATION_CHECKS);
            setVal('cfg-STOPLOSS_CONFIRMATION_WINDOW_MS', { value: Number(cfg.STOPLOSS_CONFIRMATION_WINDOW_MS?.value ?? 60000) / 1000 });
            setVal('cfg-STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE', { value: Number(cfg.STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE?.value ?? 1.5) / 1 });
            setVal('cfg-STOPLOSS_LONG_PROFIT_ATR_MULTIPLE', { value: Number(cfg.STOPLOSS_LONG_PROFIT_ATR_MULTIPLE?.value ?? 2) / 1 });
            setVal('cfg-STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT', { value: Number(cfg.STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT?.value ?? 1.5) / 1 });
            setVal('cfg-STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT', { value: Number(cfg.STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT?.value ?? 2) / 1 });
            setVal('cfg-STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS', { value: Number(cfg.STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS?.value ?? 3600000) / 1000 });
            setVal('cfg-STOPLOSS_LONG_PROFIT_MIN_AGE_MS', { value: Number(cfg.STOPLOSS_LONG_PROFIT_MIN_AGE_MS?.value ?? 14400000) / 1000 });
            setVal('cfg-STOPLOSS_STATUS_LOG_EVERY', cfg.STOPLOSS_STATUS_LOG_EVERY);
            setVal('cfg-PARTIAL_PROFIT_CONFIRMATION_CHECKS', cfg.PARTIAL_PROFIT_CONFIRMATION_CHECKS);
            setVal('cfg-TRAILING_PEAK_HOLD_MS', cfg.TRAILING_PEAK_HOLD_MS);
            setVal('cfg-MIN_PROFIT_FLOOR_PERCENT', cfg.MIN_PROFIT_FLOOR_PERCENT);
            setVal('cfg-STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT', cfg.STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT);
            // 最小持仓时长参数（后端毫秒→前端秒，修复漏取 .value 导致 NaN 的问题）
            const readHoldSec = (entry, fallbackMs) => {
                const raw = entry && typeof entry === 'object' ? entry.value : entry;
                const num = Number(raw);
                return { value: Math.round((Number.isFinite(num) && raw !== '' && raw !== null && raw !== undefined ? num : fallbackMs) / 1000) };
            };
            setVal('cfg-MIN_HOLD_MS_PARTIAL', readHoldSec(cfg.MIN_HOLD_MS_PARTIAL, 300000));
            setVal('cfg-MIN_HOLD_MS_TRAILING', readHoldSec(cfg.MIN_HOLD_MS_TRAILING, 180000));
            setVal('cfg-MIN_HOLD_MS_STOPLOSS', readHoldSec(cfg.MIN_HOLD_MS_STOPLOSS, 30000));
            setVal('cfg-MIN_HOLD_MS_PYRAMID_ADD', readHoldSec(cfg.MIN_HOLD_MS_PYRAMID_ADD, 600000));
            setVal('cfg-MIN_HOLD_MS_DYNAMIC_REDUCE', readHoldSec(cfg.MIN_HOLD_MS_DYNAMIC_REDUCE, 300000));
            // 持仓时间衰减参数
            setChk('cfg-TIME_DECAY_ENABLED', cfg.TIME_DECAY_ENABLED);
            setVal('cfg-TIME_DECAY_PER_HOUR', cfg.TIME_DECAY_PER_HOUR);
            setVal('cfg-TIME_DECAY_MAX', cfg.TIME_DECAY_MAX);
            setChk('cfg-TIME_DECAY_DISABLE_ON_PROFIT', cfg.TIME_DECAY_DISABLE_ON_PROFIT);
            // 资金费率监控参数
            setChk('cfg-FUNDING_RATE_MONITOR_ENABLED', cfg.FUNDING_RATE_MONITOR_ENABLED);
            setVal('cfg-FUNDING_RATE_WARNING_PERCENT', cfg.FUNDING_RATE_WARNING_PERCENT);
            setVal('cfg-FUNDING_RATE_CRITICAL_PERCENT', cfg.FUNDING_RATE_CRITICAL_PERCENT);
            setChk('cfg-FUNDING_RATE_TRIGGER_AI_REVIEW', cfg.FUNDING_RATE_TRIGGER_AI_REVIEW);
            this.updateConfigDependencyGroups();
            this.markRuntimeConfigScopesClean('已加载');
            if (loadStatus) loadStatus.textContent = '';
            this.loadNewsInsightStatus({ silent: true });
            if (!silent) this.showToast('CONFIG', '配置已加载', 'success');
        } catch (e) {
            if (loadStatus) loadStatus.textContent = '配置读取失败；当前显示的参数可能不是已生效值。请刷新重试。';
            if (!silent) this.showToast('ERROR', e?.message || '读取配置失败', 'error');
        } finally { if (!silent) this.hideOverlay(); }
    }

    renderNewsInsightStatus(data = {}) {
        const setText = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(value ?? '--');
        };
        const makeBadge = (text, tone = 'dim', mono = false) => {
            const span = document.createElement('span');
            span.className = `ni-badge is-${tone}${mono ? ' ni-mono' : ''}`;
            span.textContent = String(text);
            return span;
        };
        const formatFeedLabel = (feed) => {
            const rawUrl = String(feed?.url || '').trim();
            if (rawUrl) {
                try {
                    const u = new URL(rawUrl);
                    const p = u.pathname.replace(/\/+$/, '');
                    return p && p !== '/' ? `${u.hostname}${p}` : u.hostname;
                } catch { /* fallback */ }
            }
            return String(feed?.source || '--');
        };
        const latest = data.latest || null;
        const scheduler = data.scheduler || {};
        const lastRun = data.lastRun || {};
        const localTime = value => value ? new Date(value).toLocaleString(document.documentElement.lang) : '暂无';
        const shortTime = value => value ? new Date(value).toLocaleString(document.documentElement.lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '暂无';
        const labels = { success: '正常', not_modified: '无更新', skipped: '跳过', failed: '失败' };
        const reasons = { partial_feed_failure: '部分来源失败', no_recent_items: '没有近期新闻', not_modified: '新闻源没有更新', not_modified_partial: '可用来源无更新，部分来源失败' };
        const eligibility = latest ? (data.eligible ? '快照校验通过' : '快照已过期') : '暂无快照';
        setText('news-insight-run-status', [
            '影子评估模式',
            eligibility,
            `有效官方事件 ${data.activeVerifiedEventCount ?? 0}`,
            lastRun.error ? (reasons[lastRun.error] || lastRun.error) : '',
        ].filter(Boolean).join(' · '));

        const enabledEl = document.getElementById('news-insight-enabled-status');
        if (enabledEl) {
            enabledEl.textContent = data.enabled ? '已启用' : '已关闭';
            enabledEl.className = `ni-kpi-val ${data.enabled ? 'is-ok' : ''}`;
        }
        const nextReason = scheduler.nextRunReason && scheduler.nextRunReason !== 'scheduled' ? ` (${scheduler.nextRunReason})` : '';
        setText('news-insight-scheduler-status', scheduler.running ? '正在刷新' : (scheduler.scheduled ? `下次 ${shortTime(scheduler.nextRunAt)}${nextReason}` : '未调度'));
        setText('news-insight-last-run', lastRun.status ? `${labels[lastRun.status] || lastRun.status}${lastRun.completedAt ? ` · ${shortTime(lastRun.completedAt)}` : ''}` : '--');
        setText('news-insight-source-count', latest ? `${latest.sourceCount ?? '-'} 源 / ${latest.itemCount ?? '-'} 条新闻` : '暂无快照');

        const dirEl = document.getElementById('news-insight-direction');
        if (dirEl) {
            const dirKey = String(latest?.direction || '').toLowerCase();
            const dirMap = { bullish: ['偏多', 'ok'], bearish: ['偏空', 'err'], neutral: ['中性', 'dim'], mixed: ['分化', 'warn'] };
            const [dirText, dirTone] = dirMap[dirKey] || [latest?.direction || '无方向', 'dim'];
            dirEl.textContent = dirText;
            dirEl.className = `ni-badge is-${dirTone}`;
        }
        const confEl = document.getElementById('news-insight-confidence');
        if (confEl) {
            const hasConf = Number.isFinite(Number(latest?.confidence));
            confEl.textContent = hasConf ? `置信度 ${(Number(latest.confidence) * 100).toFixed(0)}%` : '--';
            confEl.hidden = !hasConf;
        }
        setText('news-insight-snapshot-time', latest?.completedAt ? localTime(latest.completedAt) : '--');
        const summary = document.getElementById('news-insight-summary');
        if (summary) {
            if (latest?.summary) {
                summary.setAttribute('translate', 'no');
                summary.textContent = latest.summary;
            } else {
                summary.removeAttribute('translate');
                summary.textContent = '暂无新闻洞察快照';
            }
        }

        const feedList = document.getElementById('news-insight-feeds');
        if (feedList) {
            const rawFeeds = Array.isArray(data.feeds) ? data.feeds : [];
            const hostCount = new Map();
            rawFeeds.forEach(f => hostCount.set(f.source, (hostCount.get(f.source) || 0) + 1));
            const feeds = rawFeeds.map((feed, idx) => {
                const li = document.createElement('li');
                li.className = 'ni-row';
                const main = document.createElement('div');
                main.className = 'ni-row-main';
                const title = document.createElement('div');
                title.className = 'ni-row-title ni-mono';
                const baseLabel = formatFeedLabel(feed);
                title.textContent = (!feed.url && (hostCount.get(feed.source) || 0) > 1) ? `${baseLabel} #${idx + 1}` : baseLabel;
                const meta = document.createElement('div');
                meta.className = 'ni-row-meta ni-mono';
                meta.textContent = [
                    `最近成功 ${localTime(feed.lastSuccessAt)}`,
                    feed.retryAt ? `退避至 ${localTime(feed.retryAt)}` : '',
                    feed.error || '',
                ].filter(Boolean).join(' · ');
                main.append(title, meta);
                const tags = document.createElement('div');
                tags.className = 'ni-row-tags';
                const ok = feed.status === 'success' || feed.status === 'not_modified';
                tags.append(makeBadge(labels[feed.status] || feed.status || '--', ok ? 'ok' : (feed.status === 'failed' ? 'err' : 'dim')));
                li.append(main, tags);
                return li;
            });
            feedList.replaceChildren(...feeds);
            setText('news-insight-feeds-count', `${feeds.length} 项`);
            const feedDetails = document.getElementById('news-insight-feed-details');
            if (feedDetails) feedDetails.hidden = feeds.length === 0;
        }

        const eventList = document.getElementById('news-insight-events');
        if (eventList) {
            const articles = new Map((latest?.evidence || []).map(article => [article.id, article]));
            const events = (latest?.events || []).map(event => {
                const li = document.createElement('li');
                li.className = 'ni-row';
                const main = document.createElement('div');
                main.className = 'ni-row-main';
                const title = document.createElement('div');
                title.className = 'ni-row-title';
                title.textContent = String(event.fact || '--');
                const meta = document.createElement('div');
                meta.className = 'ni-row-meta';
                meta.textContent = [
                    Array.isArray(event.symbols) && event.symbols.length ? `关联 ${event.symbols.join(' / ')}` : '',
                    `到期 ${shortTime(event.expiresAt)}`,
                ].filter(Boolean).join(' · ');
                for (const id of (event.sourceIds || [])) {
                    const article = articles.get(id);
                    if (!article) continue;
                    try {
                        const url = new URL(article.url);
                        if (url.protocol !== 'https:' || url.username || url.password) continue;
                        const link = document.createElement('a');
                        link.href = url.href;
                        link.target = '_blank';
                        link.rel = 'noopener noreferrer';
                        link.textContent = article.title;
                        meta.append(document.createElement('br'), link);
                    } catch { /* 无法解析的原文地址只保留在审计记录。 */ }
                }
                main.append(title, meta);
                const tags = document.createElement('div');
                tags.className = 'ni-row-tags';
                tags.append(makeBadge(event.verification === 'official' ? '官方来源' : '待核实', event.verification === 'official' ? 'ok' : 'warn'));
                li.append(main, tags);
                return li;
            });
            eventList.replaceChildren(...events);
            setText('news-insight-events-count', `${events.length} 条`);
            const eventDetails = document.getElementById('news-insight-event-details');
            if (eventDetails) eventDetails.hidden = events.length === 0;
        }
        if (data.calendar) this.renderMacroCalendarStatus(data.calendar);
    }

    renderMacroCalendarStatus(calendar = {}) {
        const setText = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(value ?? '--');
        };
        const makeBadge = (text, tone = 'dim', mono = false) => {
            const span = document.createElement('span');
            span.className = `ni-badge is-${tone}${mono ? ' ni-mono' : ''}`;
            span.textContent = String(text);
            return span;
        };
        const localTime = value => value ? new Date(value).toLocaleString(document.documentElement.lang) : '暂无';
        const shortTime = value => value ? new Date(value).toLocaleString(document.documentElement.lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '暂无';
        const modeLabels = { off: '关闭', shadow: '影子模式', enforce: '强制模式' };
        const modeEl = document.getElementById('news-calendar-mode-status');
        if (modeEl) {
            modeEl.textContent = !calendar.enabled
                ? '日历已关闭'
                : `${modeLabels[calendar.mode] || calendar.mode} · FRED ${calendar.fredConfigured ? '已配' : '未配'}`;
            modeEl.className = `ni-kpi-val ${!calendar.enabled ? '' : (calendar.mode === 'enforce' ? 'is-warn' : 'is-ok')}`;
        }
        const upcoming = Array.isArray(calendar.upcoming) ? calendar.upcoming : [];
        const first = upcoming[0];
        const nextEl = document.getElementById('news-calendar-next-event');
        if (nextEl) {
            nextEl.textContent = first
                ? `${first.label} · ${shortTime(first.scheduledAt)}${first.inRiskWindow ? '（窗口内）' : ''}`
                : (calendar.enabled ? '45天内暂无事件' : '--');
            nextEl.className = `ni-kpi-val ni-mono${first?.inRiskWindow ? ' is-warn' : ''}`;
        }
        const warningsEl = document.getElementById('news-calendar-warnings');
        if (warningsEl) {
            const warnings = Array.isArray(calendar.warnings) ? calendar.warnings : [];
            warningsEl.textContent = warnings.length ? `日历提示：${warnings.join('；')}` : '';
            warningsEl.hidden = warnings.length === 0;
        }
        const upcomingList = document.getElementById('news-calendar-upcoming');
        const upcomingDetails = document.getElementById('news-calendar-upcoming-details');
        if (upcomingList && upcomingDetails) {
            const nodes = upcoming.map(event => {
                const li = document.createElement('li');
                li.className = 'ni-row';
                const main = document.createElement('div');
                main.className = 'ni-row-main';
                const title = document.createElement('div');
                title.className = 'ni-row-title';
                title.textContent = `${event.label}${event.sep ? '（含点阵图）' : ''}`;
                const meta = document.createElement('div');
                meta.className = 'ni-row-meta ni-mono';
                const parts = [
                    `发布 ${localTime(event.scheduledAt)}`,
                    event.windowStart && event.windowEnd ? `风控窗 ${shortTime(event.windowStart)}～${shortTime(event.windowEnd)}` : '',
                    event.forecast ? `预期 ${event.forecast}` : '',
                    event.previous ? `前值 ${event.previous}` : '',
                    event.conflict ? `时间冲突：${event.conflict}` : '',
                ].filter(Boolean);
                meta.textContent = parts.join(' · ');
                main.append(title, meta);
                const tags = document.createElement('div');
                tags.className = 'ni-row-tags';
                if (event.inRiskWindow) tags.append(makeBadge('风控窗口内', 'warn'));
                else if (event.windowStart && event.windowEnd) tags.append(makeBadge('含风控窗', 'cyan'));
                else tags.append(makeBadge('仅提示', 'dim'));
                if (!event.confirmed) tags.append(makeBadge('未确认', 'warn'));
                if (Array.isArray(event.sources) && event.sources.length) {
                    tags.append(makeBadge(event.sources.join('/'), 'dim', true));
                }
                li.append(main, tags);
                return li;
            });
            upcomingList.replaceChildren(...nodes);
            setText('news-calendar-upcoming-count', `${nodes.length} 场`);
            upcomingDetails.hidden = nodes.length === 0;
        }
        const sourceList = document.getElementById('news-calendar-sources');
        const sourceDetails = document.getElementById('news-calendar-source-details');
        if (sourceList && sourceDetails) {
            const sources = Array.isArray(calendar.sources) ? calendar.sources : [];
            const okCount = sources.filter(s => s.enabled && !s.failures).length;
            const nodes = sources.map(src => {
                const li = document.createElement('li');
                li.className = 'ni-row';
                const main = document.createElement('div');
                main.className = 'ni-row-main';
                const title = document.createElement('div');
                title.className = 'ni-row-title';
                title.textContent = src.label || src.source;
                const meta = document.createElement('div');
                meta.className = 'ni-row-meta ni-mono';
                meta.textContent = [
                    `事件 ${src.eventCount ?? 0}`,
                    `最近成功 ${localTime(src.lastSuccessAt)}`,
                    src.failures ? `连续失败 ${src.failures} 次` : '',
                    src.lastError || '',
                ].filter(Boolean).join(' · ');
                main.append(title, meta);
                const tags = document.createElement('div');
                tags.className = 'ni-row-tags';
                if (!src.enabled) tags.append(makeBadge('未启用', 'dim'));
                else if (src.failures) tags.append(makeBadge('异常', 'err'));
                else tags.append(makeBadge('正常', 'ok'));
                li.append(main, tags);
                return li;
            });
            sourceList.replaceChildren(...nodes);
            setText('news-calendar-sources-count', `${okCount}/${sources.length} 正常`);
            sourceDetails.hidden = nodes.length === 0;
        }
    }

    async loadNewsInsightStatus(options = {}) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) return;
        try {
            const res = await fetch('/api/news-insight/latest', {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) {
                document.getElementById('news-insight-run-status').textContent = data.message || '读取状态失败，页面保留上次结果';
                if (!options.silent) this.showToast('ERROR', data.message || '读取新闻洞察失败', 'error');
                return;
            }
            this.renderNewsInsightStatus(data);
        } catch (e) {
            document.getElementById('news-insight-run-status').textContent = '网络请求失败，页面保留上次结果';
            if (!options.silent) this.showToast('NETWORK ERROR', '读取新闻洞察失败', 'error');
        }
    }

    async runNewsInsightNow() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const button = document.getElementById('news-insight-refresh');
        if (!button || button.disabled) return;
        this.setPaperButtonLoading('news-insight-refresh', true, '正在刷新');
        document.getElementById('news-insight-run-status').textContent = '正在刷新新闻洞察';
        try {
            const res = await fetch('/api/news-insight/run', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.latest || data.enabled !== undefined || data.scheduler) this.renderNewsInsightStatus(data);
            if (data.success) {
                const status = data.result?.status || 'success';
                const message = status === 'success' ? '新闻洞察已刷新' : (data.result?.message || '新闻洞察未生成新快照');
                document.getElementById('news-insight-run-status').textContent = status === 'success' ? '' : message;
                this.showToast('NEWS', message, status === 'success' ? 'success' : '');
            } else {
                const message = data.message || data.result?.error || '刷新新闻洞察失败';
                document.getElementById('news-insight-run-status').textContent = message;
                this.showToast('ERROR', message, 'error');
            }
        } catch (e) {
            document.getElementById('news-insight-run-status').textContent = '网络请求失败，可以重试';
            this.showToast('NETWORK ERROR', '刷新新闻洞察失败', 'error');
        } finally { this.setPaperButtonLoading('news-insight-refresh', false); }
    }

    async syncMacroCalendarNow() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const button = document.getElementById('news-calendar-sync');
        if (!button || button.disabled) return;
        this.setPaperButtonLoading('news-calendar-sync', true, '正在同步');
        const statusEl = document.getElementById('news-insight-run-status');
        if (statusEl) statusEl.textContent = '正在同步宏观事件日历';
        try {
            const res = await fetch('/api/news-insight/calendar/sync', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.calendar) this.renderMacroCalendarStatus(data.calendar);
            if (data.scheduler) {
                const nextEl = document.getElementById('news-insight-scheduler-status');
                const localTime = value => value ? new Date(value).toLocaleString(document.documentElement.lang) : '暂无';
                if (nextEl) {
                    const reason = data.scheduler.nextRunReason && data.scheduler.nextRunReason !== 'scheduled' ? ` (${data.scheduler.nextRunReason})` : '';
                    nextEl.textContent = data.scheduler.running ? '运行中' : (data.scheduler.scheduled ? `下次 ${localTime(data.scheduler.nextRunAt)}${reason}` : '未调度');
                }
            }
            const results = Array.isArray(data.result?.results) ? data.result.results : [];
            const failed = results.filter(item => item.status === 'failed');
            const succeeded = results.filter(item => item.status === 'success');
            if (data.success) {
                const msg = `宏观日历同步完成（成功 ${succeeded.length} 个来源）`;
                if (statusEl) statusEl.textContent = msg;
                this.showToast('CALENDAR', msg, 'success');
            } else {
                const msg = data.message || `部分来源同步失败（失败 ${failed.length} / 成功 ${succeeded.length}），已保留上次数据`;
                if (statusEl) statusEl.textContent = msg;
                this.showToast('CALENDAR', msg, 'error');
            }
        } catch (e) {
            if (statusEl) statusEl.textContent = '同步宏观日历网络失败，页面保留上次结果';
            this.showToast('NETWORK ERROR', '同步宏观事件日历失败', 'error');
        } finally { this.setPaperButtonLoading('news-calendar-sync', false); }
    }

    // --- Dynamic Position Config ---
    async loadDynamicPositionConfig({ silent = false } = {}) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { if (!silent) this.showToast('ERROR', '请先登录', 'error'); return; }
        if (!silent) this.showOverlay('加载动态仓位配置...');
        try {
            const fetcher = window.QuantUI?.apiFetch || fetch;
            const res = await fetcher('/api/config/dynamic-position', { headers: { 'Authorization': `Bearer ${token}` } });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) { this.showToast('ERROR', data.message || '读取失败', 'error'); return; }
            const p = data.pyramid || {}; const r = data.dynamicReduce || {}; const low = data.lowEfficiencyExit || {}; const rev = data.positionExitReview || {}; const arb = data.tradeActionArbiter || {};
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v ?? ''); };
            const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
            const setMulti = (id, value) => {
                const el = document.getElementById(id);
                if (!el) return;
                const selected = new Set(String(value || '').split(',').map(item => item.trim()).filter(Boolean));
                Array.from(el.options || []).forEach(option => { option.selected = selected.has(option.value); });
            };
            // 金字塔加仓
            setVal('dp-pyramid-max_layers', p.max_layers);
            setVal('dp-pyramid-base_add_pct', p.base_add_qty_pct_equity);
            setVal('dp-pyramid-decay', p.decay);
            setVal('dp-pyramid-min_upl_pct', p.min_upl_pct);
            setVal('dp-pyramid-trend_score_threshold', p.trend_score_threshold);
            setVal('dp-pyramid-min_atr_units', p.min_atr_units);
            setVal('dp-pyramid-max_pos_usdt_pct', p.max_position_usdt_pct);
            setVal('dp-pyramid-profit_risk_share', p.profit_risk_share);
            setChk('dp-pyramid-enable_breakeven', p.enableBreakevenAfterAdd);
            setVal('dp-pyramid-breakeven_buffer_pct', p.breakevenBufferPct);
            // 主动减仓
            setVal('dp-reduce-threshold', r.threshold);
            setVal('dp-reduce-base_pct', r.base_reduce_pct);
            setVal('dp-reduce-min_pct', r.min_reduce);
            setVal('dp-reduce-max_pct', r.max_reduce);
            setVal('dp-reduce-cooldown_minutes', r.cooldown_minutes);
            setVal('dp-reduce-min_pnl_pct', r.min_pnl_pct);
            setChk('dp-reduce-allow_loss_reduce', r.allow_loss_reduce);
            setChk('dp-reduce-profit_runner_enabled', r.profit_runner_enabled);
            setVal('dp-reduce-profit_threshold_relief', r.profit_threshold_relief);
            setVal('dp-reduce-confirmation_checks', r.confirmation_checks);
            setVal('dp-reduce-max_accumulated_pct', r.max_accumulated_pct);
            setVal('dp-reduce-min_net_pnl_usdt', r.min_net_pnl_usdt);
            setVal('dp-reduce-fee_cover_multiplier', r.fee_cover_multiplier);
            setVal('dp-reduce-loss_min_pnl_pct', r.loss_min_pnl_pct);
            setVal('dp-reduce-loss_min_price_move_pct', r.loss_min_price_move_pct);
            setVal('dp-reduce-loss_confirm_period', r.loss_confirm_period);
            setVal('dp-reduce-loss_confirm_window', r.loss_confirm_window);
            setVal('dp-reduce-loss_min_adverse_closes', r.loss_min_adverse_closes);
            setVal('dp-reduce-loss_min_body_ratio', r.loss_min_body_ratio);
            setVal('dp-reduce-loss_confirmation_checks', r.loss_confirmation_checks);
            setVal('dp-reduce-loss_cooldown_minutes', r.loss_cooldown_minutes);
            setChk('dp-reduce-recovery_exit_enabled', r.recovery_exit_enabled);
            setVal('dp-reduce-recovery_exit_min_pnl_pct', r.recovery_exit_min_pnl_pct);
            setVal('dp-reduce-recovery_exit_min_net_pnl_usdt', r.recovery_exit_min_net_pnl_usdt);
            setVal('dp-reduce-recovery_exit_fee_cover_multiplier', r.recovery_exit_fee_cover_multiplier);
            setChk('dp-reduce-recovery_strong_trend_exempt_enabled', r.recovery_strong_trend_exempt_enabled);
            setVal('dp-reduce-recovery_strong_trend_score', r.recovery_strong_trend_score);
            setChk('dp-low-eff-enabled', low.enabled);
            setChk('dp-low-eff-profit_exempt_enabled', low.profit_exempt_enabled);
            setVal('dp-low-eff-min_minutes', low.min_minutes);
            setVal('dp-low-eff-medium_min_minutes', low.medium_min_minutes);
            setVal('dp-low-eff-long_min_minutes', low.long_min_minutes);
            setVal('dp-low-eff-max_abs_pnl_pct', low.max_abs_pnl_pct);
            setVal('dp-low-eff-min_net_pnl_usdt', low.min_net_pnl_usdt);
            setVal('dp-low-eff-fee_cover_multiplier', low.fee_cover_multiplier);
            setChk('dp-exit-review-enabled', rev.enabled !== false);
            setMulti('dp-exit-review-profiles', rev.profiles || 'medium_term,long_term');
            setMulti('dp-exit-review-sources', rev.sources || 'low_efficiency_exit,dynamic_reduce,loss_reduce_recovery_exit,partial_profit');
            setVal('dp-exit-review-timeout_ms', rev.timeout_ms ?? 20000);
            setVal('dp-exit-review-cooldown_minutes', rev.cooldown_minutes ?? 30);
            setChk('dp-arbiter-enabled', arb.enabled !== false);
            setVal('dp-arbiter-recent_limit', arb.recent_limit ?? 50);
            setVal('dp-arbiter-retention_rows', arb.retention_rows ?? 5000);
            this.markConfigScopeClean('tab-dynamic-position', '已加载');
            if (!silent) this.showToast('CONFIG', '动态仓位配置已加载', 'success');
        } catch (e) {
            if (!silent) this.showToast('NETWORK ERROR', '读取失败', 'error');
        } finally { if (!silent) this.hideOverlay(); }
    }
    collectDynamicPositionConfigFromForm() {
        const val = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };
        const chk = (id) => { const el = document.getElementById(id); return el ? !!el.checked : false; };
        const multi = (id) => {
            const el = document.getElementById(id);
            if (!el) return '';
            return Array.from(el.selectedOptions || []).map(option => option.value).filter(Boolean).join(',');
        };
        const numVal = (id, fallback) => {
            const raw = val(id);
            if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
            const num = Number(raw);
            return Number.isFinite(num) ? num : fallback;
        };
        return {
            pyramid: {
                max_layers: numVal('dp-pyramid-max_layers', 3),
                base_add_qty_pct_equity: numVal('dp-pyramid-base_add_pct', 0.005),
                decay: numVal('dp-pyramid-decay', 0.6),
                min_upl_pct: numVal('dp-pyramid-min_upl_pct', 0.3),
                trend_score_threshold: numVal('dp-pyramid-trend_score_threshold', 0.6),
                min_atr_units: numVal('dp-pyramid-min_atr_units', 1.2),
                max_position_usdt_pct: numVal('dp-pyramid-max_pos_usdt_pct', 0.15),
                profit_risk_share: numVal('dp-pyramid-profit_risk_share', 0.3),
                enableBreakevenAfterAdd: chk('dp-pyramid-enable_breakeven'),
                breakevenBufferPct: (() => {
                    const raw = val('dp-pyramid-breakeven_buffer_pct');
                    const num = Number(raw);
                    return raw === '' || !Number.isFinite(num) ? 0.1 : Math.max(0, num);
                })(),
            },
            dynamicReduce: {
                threshold: Number(val('dp-reduce-threshold') || '0') || 0.65,
                base_reduce_pct: Number(val('dp-reduce-base_pct') || '0') || 10,
                min_reduce: Number(val('dp-reduce-min_pct') || '0') || 5,
                max_reduce: Number(val('dp-reduce-max_pct') || '0') || 35,
                cooldown_minutes: Number(val('dp-reduce-cooldown_minutes') || '0') || 10,
                min_pnl_pct: Number(val('dp-reduce-min_pnl_pct') || '0') || 0.2,
                allow_loss_reduce: chk('dp-reduce-allow_loss_reduce'),
                profit_runner_enabled: chk('dp-reduce-profit_runner_enabled'),
                profit_threshold_relief: Number(val('dp-reduce-profit_threshold_relief')),
                confirmation_checks: Number(val('dp-reduce-confirmation_checks') || '0') || 2,
                max_accumulated_pct: Number(val('dp-reduce-max_accumulated_pct') || '0') || 30,
                min_net_pnl_usdt: Number(val('dp-reduce-min_net_pnl_usdt') || '0') || 1,
                fee_cover_multiplier: Number(val('dp-reduce-fee_cover_multiplier') || '0') || 3,
                loss_min_pnl_pct: Number(val('dp-reduce-loss_min_pnl_pct') || '0') || 1.2,
                loss_min_price_move_pct: Number(val('dp-reduce-loss_min_price_move_pct') || '0') || 0.12,
                loss_confirm_period: val('dp-reduce-loss_confirm_period') || '5m',
                loss_confirm_window: Number(val('dp-reduce-loss_confirm_window') || '0') || 3,
                loss_min_adverse_closes: Number(val('dp-reduce-loss_min_adverse_closes') || '0') || 2,
                loss_min_body_ratio: Number(val('dp-reduce-loss_min_body_ratio') || '0') || 0.28,
                loss_confirmation_checks: Number(val('dp-reduce-loss_confirmation_checks') || '0') || 3,
                loss_cooldown_minutes: Number(val('dp-reduce-loss_cooldown_minutes') || '0') || 15,
                recovery_exit_enabled: chk('dp-reduce-recovery_exit_enabled'),
                recovery_exit_min_pnl_pct: Number(val('dp-reduce-recovery_exit_min_pnl_pct') || '0') || 0.3,
                recovery_exit_min_net_pnl_usdt: Number(val('dp-reduce-recovery_exit_min_net_pnl_usdt') || '0') || 0.2,
                recovery_exit_fee_cover_multiplier: Number(val('dp-reduce-recovery_exit_fee_cover_multiplier') || '0') || 2,
                recovery_strong_trend_exempt_enabled: chk('dp-reduce-recovery_strong_trend_exempt_enabled'),
                recovery_strong_trend_score: Number(val('dp-reduce-recovery_strong_trend_score') || '0') || 0.75,
            },
            lowEfficiencyExit: {
                enabled: chk('dp-low-eff-enabled'),
                profit_exempt_enabled: chk('dp-low-eff-profit_exempt_enabled'),
                min_minutes: Number(val('dp-low-eff-min_minutes') || '0') || 120,
                medium_min_minutes: Number(val('dp-low-eff-medium_min_minutes') || '0') || 360,
                long_min_minutes: Number(val('dp-low-eff-long_min_minutes') || '0') || 720,
                max_abs_pnl_pct: Number(val('dp-low-eff-max_abs_pnl_pct') || '0') || 1,
                min_net_pnl_usdt: Number(val('dp-low-eff-min_net_pnl_usdt') || '0') || 0.2,
                fee_cover_multiplier: Number(val('dp-low-eff-fee_cover_multiplier') || '0') || 2,
            },
            positionExitReview: {
                enabled: chk('dp-exit-review-enabled'),
                profiles: multi('dp-exit-review-profiles') || 'medium_term,long_term',
                sources: multi('dp-exit-review-sources') || 'low_efficiency_exit,dynamic_reduce,loss_reduce_recovery_exit,partial_profit',
                timeout_ms: Number(val('dp-exit-review-timeout_ms') || '0') || 20000,
                cooldown_minutes: Number(val('dp-exit-review-cooldown_minutes') || '0') || 30,
            },
            tradeActionArbiter: {
                enabled: chk('dp-arbiter-enabled'),
                recent_limit: Number(val('dp-arbiter-recent_limit') || '0') || 50,
                retention_rows: Number(val('dp-arbiter-retention_rows') || '0') || 5000,
            }
        };
    }
    async saveDynamicPositionConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const updates = this.collectDynamicPositionConfigFromForm();
        this.showOverlay('保存动态仓位配置...');
        try {
            const res = await fetch('/api/config/dynamic-position', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` }, body: JSON.stringify(updates)
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) this.showToast('CONFIG', '动态仓位配置已保存', 'success');
            else this.showToast('ERROR', data.message || '保存失败', 'error');
        } catch (e) {
            this.showToast('NETWORK ERROR', '保存失败', 'error');
        } finally { this.hideOverlay(); }
    }
    async applyDynamicPositionConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.showOverlay('应用动态仓位配置...');
        try {
            const res = await fetch('/api/config/dynamic-position/apply', { method: 'POST', headers: { 'Authorization': `Bearer ${token}` } });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) this.showToast('CONFIG', '动态仓位配置已应用', 'success');
            else this.showToast('ERROR', data.message || '应用失败', 'error');
        } catch (e) {
            this.showToast('NETWORK ERROR', '应用失败', 'error');
        } finally { this.hideOverlay(); }
    }

    // 中文注释：设置配置表单只读/可编辑状态（禁用或启用所有输入控件）
    setConfigReadOnly(readonly) {
        if (this.configLocked) readonly = true;
        const panel = document.getElementById('tab-config');
        if (!panel) return;
        this.setTxt('config-edit-mode', this.configLocked ? '服务端只读 · 已禁用修改' : readonly ? '只读模式' : '编辑模式');
        const inputs = panel.querySelectorAll('input, select, textarea');
        inputs.forEach(el => {
            // 中文注释：带有 data-readonly-exempt="1" 的控件（例如筛选输入）不受只读开关影响
            const exempt = el.getAttribute('data-readonly-exempt') === '1';
            if (exempt) return;
            el.disabled = !!readonly;
        });
        panel.querySelectorAll('.config-save-action').forEach(btn => {
            if (btn.getAttribute('data-readonly-exempt') === '1') return;
            btn.disabled = !!readonly;
        });
        const loadBtn = document.getElementById('cfg-load');
        if (loadBtn) loadBtn.disabled = false;
        this.updateConfigDependencyGroups();
        window.AdvancedSettings?.setEditable(!readonly);
        panel.dataset.configReadonly = readonly ? '1' : '0';
        if (typeof CustomEvent === 'function') {
            window.dispatchEvent?.(new CustomEvent('quant:config-readonly-change', { detail: { readonly: !!readonly } }));
        }
    }

    setSecretPlaceholder(id, entry, fallback) {
        const el = document.getElementById(id);
        if (!el) return;
        const configured = !!entry?.configured;
        const source = entry?.source && entry.source !== 'unset' ? `（当前来源：${entry.source}）` : '';
        el.placeholder = configured ? `已配置${source}，留空则不覆盖` : fallback;
    }

    fillGlobalRiskForm(config, form) {
        this.globalRiskFormState = {};
        for (const [key, entry] of Object.entries(config)) {
            if (!/^GLOBAL_(STOP_LOSS_|TRAILING_STOP_|PARTIAL_PROFIT_)/.test(key)) continue;
            const input = document.getElementById(`cfg-${key}`);
            if (!input) continue;
            const meta = form?.fields?.[key], raw = entry.value ?? 0;
            const inherited = Number(raw) === 0 && Number.isFinite(meta?.inheritedValue);
            input.value = String(inherited ? meta.inheritedValue : raw);
            input.title = (inherited ? '档案参考值；未修改时保存仍保留按持仓周期继承。' : '已配置的全局覆盖值；开启全局覆盖后生效。') +
                (key.endsWith('_CLOSE_PCT') ? '平仓比例为累计已平仓目标。' : '收益阈值为杠杆后 ROI。');
            this.globalRiskFormState[key] = {raw, displayed: input.value, group: meta?.group || key};
        }
        const hint = document.getElementById('cfg-global-risk-default-hint');
        if (hint) hint.textContent = form
            ? `未设置的参数按${form.profiles?.find(p => p.id === form.profile)?.label || form.strategy}展示；实际继承各持仓周期档案。已设置的组按覆盖规则补全，修改某组后按显示值保存。`
            : '关闭全局覆盖时不覆盖策略默认值；0 表示继承。';
        if (typeof window !== 'undefined') window.GlobalRiskPreview?.init(form, this.globalRiskFormState);
    }

    collectGlobalRiskForm(values) {
        const entries = Object.entries(this.globalRiskFormState || {});
        const changed = new Set(entries.filter(([key, state]) => key in values && Number(values[key]) !== Number(state.displayed)).map(([,state]) => state.group));
        for (const [key,state] of entries) {
            if (key in values && !changed.has(state.group)) values[key] = Number(state.raw);
        }
        return values;
    }

    collectRuntimeConfigFromForm() {
        const val = (id) => { const el = document.getElementById(id); return el ? el.value : undefined; };
        const secretVal = (id) => String(val(id) || '').trim();
        const numberOrDefault = (id, fallback) => {
            const raw = val(id);
            if (raw === undefined || raw === '') return fallback;
            const parsed = Number(raw);
            return Number.isFinite(parsed) ? parsed : fallback;
        };
        const values = {
            TRADING_LOOPS_ENABLED: document.getElementById('cfg-TRADING_LOOPS_ENABLED')?.checked ? 'true' : 'false',
            AUTO_RECOVER_RECONCILED_HALT: document.getElementById('cfg-AUTO_RECOVER_RECONCILED_HALT')?.checked ? 'true' : 'false',
            TRADING_STRATEGY: val('cfg-TRADING_STRATEGY'),
            TRADING_INTERVAL_MINUTES: Number(val('cfg-TRADING_INTERVAL_MINUTES') || '0') || 5,
            AI_MODEL_NAME: val('cfg-AI_MODEL_NAME'),
            OPENAI_BASE_URL: val('cfg-OPENAI_BASE_URL'),
            ...(secretVal('cfg-OPENAI_API_KEY') ? { OPENAI_API_KEY: secretVal('cfg-OPENAI_API_KEY') } : {}),
            EXCHANGE: val('cfg-EXCHANGE') || 'gate',
            GATE_USE_TESTNET: document.getElementById('cfg-GATE_USE_TESTNET')?.checked ? 'true' : 'false',
            OKX_USE_TESTNET: document.getElementById('cfg-OKX_USE_TESTNET')?.checked ? 'true' : 'false',
            BINANCE_USE_TESTNET: document.getElementById('cfg-BINANCE_USE_TESTNET')?.checked ? 'true' : 'false',
            BINANCE_USE_WEBSOCKET: document.getElementById('cfg-BINANCE_USE_WEBSOCKET')?.checked ? 'true' : 'false',
            BINANCE_WS_URL: val('cfg-BINANCE_WS_URL') || '',
            OKX_WS_URL: val('cfg-OKX_WS_URL') || '',
            ...(secretVal('cfg-GATE_API_KEY') ? { GATE_API_KEY: secretVal('cfg-GATE_API_KEY') } : {}),
            ...(secretVal('cfg-GATE_API_SECRET') ? { GATE_API_SECRET: secretVal('cfg-GATE_API_SECRET') } : {}),
            ...(secretVal('cfg-OKX_API_KEY') ? { OKX_API_KEY: secretVal('cfg-OKX_API_KEY') } : {}),
            ...(secretVal('cfg-OKX_API_SECRET') ? { OKX_API_SECRET: secretVal('cfg-OKX_API_SECRET') } : {}),
            ...(secretVal('cfg-OKX_API_PASSPHRASE') ? { OKX_API_PASSPHRASE: secretVal('cfg-OKX_API_PASSPHRASE') } : {}),
            ...(secretVal('cfg-BINANCE_API_KEY') ? { BINANCE_API_KEY: secretVal('cfg-BINANCE_API_KEY') } : {}),
            ...(secretVal('cfg-BINANCE_API_SECRET') ? { BINANCE_API_SECRET: secretVal('cfg-BINANCE_API_SECRET') } : {}),
            NOTIFICATION_ENABLED: document.getElementById('cfg-NOTIFICATION_ENABLED')?.checked ? 'true' : 'false',
            NOTIFICATION_MIN_LEVEL: val('cfg-NOTIFICATION_MIN_LEVEL') || 'info',
            ...(secretVal('cfg-NOTIFICATION_WEBHOOK_URL') ? { NOTIFICATION_WEBHOOK_URL: secretVal('cfg-NOTIFICATION_WEBHOOK_URL') } : {}),
            ...(secretVal('cfg-NOTIFICATION_WEBHOOK_SECRET') ? { NOTIFICATION_WEBHOOK_SECRET: secretVal('cfg-NOTIFICATION_WEBHOOK_SECRET') } : {}),
            ...(secretVal('cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN') ? { NOTIFICATION_TELEGRAM_BOT_TOKEN: secretVal('cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN') } : {}),
            NOTIFICATION_TELEGRAM_CHAT_ID: val('cfg-NOTIFICATION_TELEGRAM_CHAT_ID'),
            TELEGRAM_COMMANDS_ENABLED: document.getElementById('cfg-TELEGRAM_COMMANDS_ENABLED')?.checked ? 'true' : 'false',
            TELEGRAM_COMMANDS_POLL_INTERVAL_MS: Number(val('cfg-TELEGRAM_COMMANDS_POLL_INTERVAL_MS') || '0') || 3000,
            ...(secretVal('cfg-NOTIFICATION_BARK_URL') ? { NOTIFICATION_BARK_URL: secretVal('cfg-NOTIFICATION_BARK_URL') } : {}),
            ACCOUNT_STOP_LOSS_USDT: numberOrDefault('cfg-ACCOUNT_STOP_LOSS_USDT', 50),
			ACCOUNT_MAX_LOSS_USDT: numberOrDefault('cfg-ACCOUNT_MAX_LOSS_USDT', 0),
            ACCOUNT_TAKE_PROFIT_USDT: numberOrDefault('cfg-ACCOUNT_TAKE_PROFIT_USDT', 10000),
            ACCOUNT_DRAWDOWN_WARNING_PERCENT: Number(val('cfg-ACCOUNT_DRAWDOWN_WARNING_PERCENT') || '0') || 10,
            ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT: Number(val('cfg-ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT') || '0') || 15,
            ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT: Number(val('cfg-ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT') || '0') || 20,
            MAX_POSITIONS: Number(val('cfg-MAX_POSITIONS') || '0') || 5,
            MAX_LEVERAGE: Number(val('cfg-MAX_LEVERAGE') || '0') || 15,
            MAX_HOLDING_HOURS: Number(val('cfg-MAX_HOLDING_HOURS') || '0') || 36,
            EXTREME_STOP_LOSS_PERCENT: Number(val('cfg-EXTREME_STOP_LOSS_PERCENT') || '0') || -30,
            RECENT_CLOSE_COOLDOWN_MINUTES: Number(val('cfg-RECENT_CLOSE_COOLDOWN_MINUTES') || '0'),
            POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT: numberOrDefault('cfg-POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT', 45),
            POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT: numberOrDefault('cfg-POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT', 12),
            POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT: numberOrDefault('cfg-POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT', 6),
            POSITION_CYCLE_MIN_MARGIN_USDT: numberOrDefault('cfg-POSITION_CYCLE_MIN_MARGIN_USDT', 10),
            POSITION_CYCLE_REQUIRE_HEDGE_INTENT: document.getElementById('cfg-POSITION_CYCLE_REQUIRE_HEDGE_INTENT')?.checked ? 'true' : 'false',
            POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT: numberOrDefault('cfg-POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT', 50),
            // 信号与 AI 调用参数
            SIGNAL_CHECK_INTERVAL_SECONDS: Number(val('cfg-SIGNAL_CHECK_INTERVAL_SECONDS') || '0') || 10,
            SIGNAL_COOLDOWN_SECONDS: Number(val('cfg-SIGNAL_COOLDOWN_SECONDS') || '0') || 60,
            AI_MAX_OUTPUT_TOKENS: Number(val('cfg-AI_MAX_OUTPUT_TOKENS') || '0') || 8192,
            AI_MAX_STEPS: Number(val('cfg-AI_MAX_STEPS') || '0') || 20,
            AI_TEMPERATURE: Number(val('cfg-AI_TEMPERATURE') || '0.4'),
            AI_TOOL_AUDIT_MAX_CHARS: Number(val('cfg-AI_TOOL_AUDIT_MAX_CHARS') || '0') || 1000,
            AI_DECISION_TIMEOUT_SECONDS: Number(val('cfg-AI_DECISION_TIMEOUT_SECONDS') || '0') || 300,
            LLM_HISTORY_DECISIONS_LIMIT: Number(val('cfg-LLM_HISTORY_DECISIONS_LIMIT') || '0'),
            LLM_HISTORY_DECISION_MAX_CHARS: Number(val('cfg-LLM_HISTORY_DECISION_MAX_CHARS') || '0') || 600,
            LLM_HISTORY_INCLUDE_TOOL_SUMMARY: document.getElementById('cfg-LLM_HISTORY_INCLUDE_TOOL_SUMMARY')?.checked ? 'true' : 'false',
            LLM_SUB_AGENT_CONTEXT_MODE: val('cfg-LLM_SUB_AGENT_CONTEXT_MODE') || 'compact',
            LLM_SUB_AGENT_CONTEXT_MAX_CHARS: Number(val('cfg-LLM_SUB_AGENT_CONTEXT_MAX_CHARS') || '0') || 5000,
            NEWS_INSIGHT_ENABLED: document.getElementById('cfg-NEWS_INSIGHT_ENABLED')?.checked ? 'true' : 'false',
            NEWS_INSIGHT_FEED_URLS: val('cfg-NEWS_INSIGHT_FEED_URLS') || '',
            NEWS_INSIGHT_INTERVAL_MINUTES: Number(val('cfg-NEWS_INSIGHT_INTERVAL_MINUTES') || '0') || 360,
            NEWS_INSIGHT_PRE_EVENT_MINUTES: val('cfg-NEWS_INSIGHT_PRE_EVENT_MINUTES') === '' ? 60 : Number(val('cfg-NEWS_INSIGHT_PRE_EVENT_MINUTES')),
            NEWS_INSIGHT_POST_EVENT_OFFSETS: val('cfg-NEWS_INSIGHT_POST_EVENT_OFFSETS') || '',
            NEWS_INSIGHT_PROMPT_ENABLED: document.getElementById('cfg-NEWS_INSIGHT_PROMPT_ENABLED')?.checked ? 'true' : 'false',
            NEWS_INSIGHT_PROMPT_INCLUDE_SCORES: document.getElementById('cfg-NEWS_INSIGHT_PROMPT_INCLUDE_SCORES')?.checked ? 'true' : 'false',
            NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES: Number(val('cfg-NEWS_INSIGHT_PROMPT_MAX_AGE_MINUTES') || '0') || 390,
            NEWS_INSIGHT_LOOKBACK_HOURS: Number(val('cfg-NEWS_INSIGHT_LOOKBACK_HOURS') || '0') || 24,
            NEWS_INSIGHT_MAX_ITEMS: Number(val('cfg-NEWS_INSIGHT_MAX_ITEMS') || '0') || 30,
            NEWS_INSIGHT_PROMPT_MAX_CHARS: Number(val('cfg-NEWS_INSIGHT_PROMPT_MAX_CHARS') || '0') || 1800,
            NEWS_INSIGHT_MODEL_NAME: val('cfg-NEWS_INSIGHT_MODEL_NAME') || '',
            NEWS_INSIGHT_TIMEOUT_SECONDS: Number(val('cfg-NEWS_INSIGHT_TIMEOUT_SECONDS') || '0') || 120,
            NEWS_INSIGHT_RETENTION_DAYS: Number(val('cfg-NEWS_INSIGHT_RETENTION_DAYS') || '0') || 14,
            MACRO_CALENDAR_ENABLED: document.getElementById('cfg-MACRO_CALENDAR_ENABLED')?.checked ? 'true' : 'false',
            EVENT_RISK_MODE: val('cfg-EVENT_RISK_MODE') || 'shadow',
            EVENT_RISK_WINDOWS: val('cfg-EVENT_RISK_WINDOWS') || '',
            MACRO_CALENDAR_FED_ENABLED: document.getElementById('cfg-MACRO_CALENDAR_FED_ENABLED')?.checked ? 'true' : 'false',
            MACRO_CALENDAR_BEA_ENABLED: document.getElementById('cfg-MACRO_CALENDAR_BEA_ENABLED')?.checked ? 'true' : 'false',
            MACRO_CALENDAR_FOREX_FACTORY_ENABLED: document.getElementById('cfg-MACRO_CALENDAR_FOREX_FACTORY_ENABLED')?.checked ? 'true' : 'false',
            MACRO_CALENDAR_MANUAL_EVENTS: val('cfg-MACRO_CALENDAR_MANUAL_EVENTS') || '',
            ...(secretVal('cfg-FRED_API_KEY') ? { FRED_API_KEY: secretVal('cfg-FRED_API_KEY') } : {}),
            // 入场门槛
            ENABLE_REGIME_GATE: document.getElementById('cfg-ENABLE_REGIME_GATE')?.checked ? 'true' : 'false',
            REGIME_SCORE_THRESHOLD: Number(val('cfg-REGIME_SCORE_THRESHOLD') || '0') || 35,
            OPEN_MAX_SPREAD: Number(val('cfg-OPEN_MAX_SPREAD') || '0') || 3,
            EXECUTION_MARKET_GATE_ENABLED: document.getElementById('cfg-EXECUTION_MARKET_GATE_ENABLED')?.checked ? 'true' : 'false',
            EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO: Number(val('cfg-EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO') || '0') || 1,
            EXECUTION_SHORT_RSI7_FLOOR: Number(val('cfg-EXECUTION_SHORT_RSI7_FLOOR') || '0') || 35,
            EXECUTION_LONG_RSI7_CEILING: Number(val('cfg-EXECUTION_LONG_RSI7_CEILING') || '0') || 65,
            EXECUTION_MARKET_GATE_RETRY_MINUTES: Number(val('cfg-EXECUTION_MARKET_GATE_RETRY_MINUTES') || '0') || 30,
            OPEN_LIQUIDITY_DEPTH_MULTIPLIER: Number(val('cfg-OPEN_LIQUIDITY_DEPTH_MULTIPLIER') || '0') || 5,
            SCANNER_DECISION_SYMBOL_SCOPE_ENABLED: document.getElementById('cfg-SCANNER_DECISION_SYMBOL_SCOPE_ENABLED')?.checked ? 'true' : 'false',
            SCANNER_LOW_LIQUIDITY_MIN_GRADE: val('cfg-SCANNER_LOW_LIQUIDITY_MIN_GRADE') || 'S',
            SCANNER_GATE_EVENT_RETENTION_ROWS: Number(val('cfg-SCANNER_GATE_EVENT_RETENTION_ROWS') || '0') || 20000,
            MARKET_GATE_PROFILE_MODE: val('cfg-MARKET_GATE_PROFILE_MODE') || 'auto',
            TESTNET_GATE_RELAXED: document.getElementById('cfg-TESTNET_GATE_RELAXED')?.checked ? 'true' : 'false',
            TESTNET_DEPTH_MULTIPLIER_CAP: Number(val('cfg-TESTNET_DEPTH_MULTIPLIER_CAP') || '0') || 1,
            TESTNET_REALTIME_VOLUME_RATIO_CAP: Number(val('cfg-TESTNET_REALTIME_VOLUME_RATIO_CAP') || '0') || 0.2,
            SCANNER_TIERED_MIN_VOLUME_BY_TIER: val('cfg-SCANNER_TIERED_MIN_VOLUME_BY_TIER') || '{"major":10000000,"medium":5000000,"small":1000000}',
            SCANNER_TIERED_MAX_SPREAD_BY_TIER: val('cfg-SCANNER_TIERED_MAX_SPREAD_BY_TIER') || '{"major":0.003,"medium":0.006,"small":0.01}',
            SCANNER_TESTNET_TIERED_MIN_VOLUME: Number(val('cfg-SCANNER_TESTNET_TIERED_MIN_VOLUME') || '0'),
            SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT: Number(val('cfg-SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT') || '0') || 0.02,
            SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT: Number(val('cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT') || '0') || 0.04,
            SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE: Number(val('cfg-SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE') || '0') || 5,
            MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT: Number(val('cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT') || '0') || 0.08,
            MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE: Number(val('cfg-MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE') || '0') || 8,
            ENABLE_IDLE_TRIAL_OVERRIDE: document.getElementById('cfg-ENABLE_IDLE_TRIAL_OVERRIDE')?.checked ? 'true' : 'false',
            IDLE_TRIAL_MAX_SPREAD: Number(val('cfg-IDLE_TRIAL_MAX_SPREAD') || '0') || 1.5,
            IDLE_TRIAL_IMBALANCE_TOLERANCE: Number(val('cfg-IDLE_TRIAL_IMBALANCE_TOLERANCE') || '0') || 0.05,
            IDLE_TRIAL_DIRECTIONAL_BIAS: Number(val('cfg-IDLE_TRIAL_DIRECTIONAL_BIAS') || '0') || 0.54,
            PROBE_IN_CHOP_ENABLED: document.getElementById('cfg-PROBE_IN_CHOP_ENABLED')?.checked ? 'true' : 'false',
            PROBE_IN_CHOP_SCORE_MIN: Number(val('cfg-PROBE_IN_CHOP_SCORE_MIN') || '0') || 85,
            PROBE_IN_CHOP_VOL_RATIO_MIN: Number(val('cfg-PROBE_IN_CHOP_VOL_RATIO_MIN') || '0') || 1.2,
            PROBE_IN_CHOP_CAP_PERCENT: Number(val('cfg-PROBE_IN_CHOP_CAP_PERCENT') || '0') || 0.07,
            PROBE_IN_CHOP_MAX_LEVERAGE: Number(val('cfg-PROBE_IN_CHOP_MAX_LEVERAGE') || '0') || 2,
            OPEN_SLIPPAGE_WARN_PERCENT: Number(val('cfg-OPEN_SLIPPAGE_WARN_PERCENT') || '0') || 2,
            OPEN_SLIPPAGE_ROLLBACK_PERCENT: Number(val('cfg-OPEN_SLIPPAGE_ROLLBACK_PERCENT') || '0') || 0,
            // 中文注释：横盘高分条件放行参数收集
            CHOP_HIGH_SCORE_ENABLED: document.getElementById('cfg-CHOP_HIGH_SCORE_ENABLED')?.checked ? 'true' : 'false',
            CHOP_HIGH_SCORE_MIN: Number(val('cfg-CHOP_HIGH_SCORE_MIN') || '0') || 75,
            CHOP_HIGH_SCORE_CAP_PERCENT: Number(val('cfg-CHOP_HIGH_SCORE_CAP_PERCENT') || '0') || 0.10,
            CHOP_HIGH_SCORE_MAX_LEVERAGE: Number(val('cfg-CHOP_HIGH_SCORE_MAX_LEVERAGE') || '0') || 5,
            // 监控保护参数
            GLOBAL_RISK_OVERRIDE_ENABLED: document.getElementById('cfg-GLOBAL_RISK_OVERRIDE_ENABLED')?.checked ? 'true' : 'false',
            GLOBAL_STOP_LOSS_LOW: Number(val('cfg-GLOBAL_STOP_LOSS_LOW') || '0'),
            GLOBAL_STOP_LOSS_MID: Number(val('cfg-GLOBAL_STOP_LOSS_MID') || '0'),
            GLOBAL_STOP_LOSS_HIGH: Number(val('cfg-GLOBAL_STOP_LOSS_HIGH') || '0'),
            GLOBAL_TRAILING_STOP_L1_TRIGGER: Number(val('cfg-GLOBAL_TRAILING_STOP_L1_TRIGGER') || '0'),
            GLOBAL_TRAILING_STOP_L1_STOP_AT: Number(val('cfg-GLOBAL_TRAILING_STOP_L1_STOP_AT') || '0'),
            GLOBAL_TRAILING_STOP_L2_TRIGGER: Number(val('cfg-GLOBAL_TRAILING_STOP_L2_TRIGGER') || '0'),
            GLOBAL_TRAILING_STOP_L2_STOP_AT: Number(val('cfg-GLOBAL_TRAILING_STOP_L2_STOP_AT') || '0'),
            GLOBAL_TRAILING_STOP_L3_TRIGGER: Number(val('cfg-GLOBAL_TRAILING_STOP_L3_TRIGGER') || '0'),
            GLOBAL_TRAILING_STOP_L3_STOP_AT: Number(val('cfg-GLOBAL_TRAILING_STOP_L3_STOP_AT') || '0'),
            GLOBAL_PARTIAL_PROFIT_S1_TRIGGER: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S1_TRIGGER') || '0'),
            GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT') || '0'),
            GLOBAL_PARTIAL_PROFIT_S2_TRIGGER: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S2_TRIGGER') || '0'),
            GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT') || '0'),
            GLOBAL_PARTIAL_PROFIT_S3_TRIGGER: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S3_TRIGGER') || '0'),
            GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT: Number(val('cfg-GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT') || '0'),
            AI_RISK_TOOL_GUARD_ENABLED: document.getElementById('cfg-AI_RISK_TOOL_GUARD_ENABLED')?.checked ? 'true' : 'false',
            AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT: Number(val('cfg-AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT') || '0') || 2,
            AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT: Number(val('cfg-AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT') || '0') || 1,
            AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT: Number(val('cfg-AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT') || '0') || 10,
            TRAILING_CONFIRMATION_CHECKS: Number(val('cfg-TRAILING_CONFIRMATION_CHECKS') || '0') || 3,
            STOPLOSS_CONFIRMATION_CHECKS: Number(val('cfg-STOPLOSS_CONFIRMATION_CHECKS') || '0') || 2,
            STOPLOSS_CONFIRMATION_WINDOW_MS: Number(val('cfg-STOPLOSS_CONFIRMATION_WINDOW_MS')) * 1000,
            STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE: Number(val('cfg-STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE')) * 1,
            STOPLOSS_LONG_PROFIT_ATR_MULTIPLE: Number(val('cfg-STOPLOSS_LONG_PROFIT_ATR_MULTIPLE')) * 1,
            STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT: Number(val('cfg-STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT')) * 1,
            STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT: Number(val('cfg-STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT')) * 1,
            STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS: Number(val('cfg-STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS')) * 1000,
            STOPLOSS_LONG_PROFIT_MIN_AGE_MS: Number(val('cfg-STOPLOSS_LONG_PROFIT_MIN_AGE_MS')) * 1000,
            STOPLOSS_STATUS_LOG_EVERY: Number(val('cfg-STOPLOSS_STATUS_LOG_EVERY') || '0') || 10,
            PARTIAL_PROFIT_CONFIRMATION_CHECKS: Number(val('cfg-PARTIAL_PROFIT_CONFIRMATION_CHECKS') || '0') || 3,
            TRAILING_PEAK_HOLD_MS: Number(val('cfg-TRAILING_PEAK_HOLD_MS') || '0') || 120000,
            MIN_PROFIT_FLOOR_PERCENT: Number(val('cfg-MIN_PROFIT_FLOOR_PERCENT') || '0') || 3,
            STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT: Number(val('cfg-STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT') || '0') || -0.8,
            // 最小持仓时长参数（前端秒→后端毫秒，允许 0 值生效）
            MIN_HOLD_MS_PARTIAL: numberOrDefault('cfg-MIN_HOLD_MS_PARTIAL', 300) * 1000,
            MIN_HOLD_MS_TRAILING: numberOrDefault('cfg-MIN_HOLD_MS_TRAILING', 180) * 1000,
            MIN_HOLD_MS_STOPLOSS: numberOrDefault('cfg-MIN_HOLD_MS_STOPLOSS', 30) * 1000,
            MIN_HOLD_MS_PYRAMID_ADD: numberOrDefault('cfg-MIN_HOLD_MS_PYRAMID_ADD', 600) * 1000,
            MIN_HOLD_MS_DYNAMIC_REDUCE: numberOrDefault('cfg-MIN_HOLD_MS_DYNAMIC_REDUCE', 300) * 1000,
            // 持仓时间衰减参数
            TIME_DECAY_ENABLED: document.getElementById('cfg-TIME_DECAY_ENABLED')?.checked ? 'true' : 'false',
            TIME_DECAY_PER_HOUR: Number(val('cfg-TIME_DECAY_PER_HOUR') || '0') || 0.02,
            TIME_DECAY_MAX: Number(val('cfg-TIME_DECAY_MAX') || '0') || 0.3,
            TIME_DECAY_DISABLE_ON_PROFIT: document.getElementById('cfg-TIME_DECAY_DISABLE_ON_PROFIT')?.checked ? 'true' : 'false',
            // 资金费率监控参数
            FUNDING_RATE_MONITOR_ENABLED: document.getElementById('cfg-FUNDING_RATE_MONITOR_ENABLED')?.checked ? 'true' : 'false',
            FUNDING_RATE_WARNING_PERCENT: Number(val('cfg-FUNDING_RATE_WARNING_PERCENT') || '0') || -0.5,
            FUNDING_RATE_CRITICAL_PERCENT: Number(val('cfg-FUNDING_RATE_CRITICAL_PERCENT') || '0') || -1.0,
            FUNDING_RATE_TRIGGER_AI_REVIEW: document.getElementById('cfg-FUNDING_RATE_TRIGGER_AI_REVIEW')?.checked ? 'true' : 'false',
        };
        document.querySelectorAll('[data-dashboard-setting]').forEach(el => {
            const key = el.id.replace(/^cfg-/, '');
            values[key] = el.type === 'checkbox' ? String(el.checked) : el.value;
        });
        return this.collectGlobalRiskForm(values);
    }

    initConfigDependencyGroups() {
        const groups = Array.from(document.querySelectorAll('.cfg-dependent-group[data-controlled-by]'));
        const controllers = new Set();
        groups.forEach(group => {
            const controllerId = group.getAttribute('data-controlled-by');
            if (!controllerId || controllers.has(controllerId)) return;
            controllers.add(controllerId);
            const controller = document.getElementById(controllerId);
            controller?.addEventListener('change', () => this.updateConfigDependencyGroups());
        });
        this.updateConfigDependencyGroups();
    }

    updateConfigDependencyGroups() {
        const groups = Array.from(document.querySelectorAll('.cfg-dependent-group[data-controlled-by]'));
        groups.forEach(group => {
            const controllerId = group.getAttribute('data-controlled-by');
            const controller = document.getElementById(controllerId);
            const enabled = !!controller?.checked;
            group.classList.toggle('is-disabled', !enabled);
            const controls = Array.from(group.querySelectorAll('input, select, textarea'));
            controls.forEach(el => {
                if (el.id === controllerId) {
                    el.disabled = !this.isConfigEditable;
                    return;
                }
                el.disabled = !this.isConfigEditable || !enabled;
            });
        });
    }

    initConfigSaveScopes() {
        document.querySelectorAll('[data-config-save-scope]').forEach((btn) => {
            const scopeId = btn.getAttribute('data-config-save-scope');
            if (!scopeId) return;
            this.configSaveScopes.set(scopeId, {
                label: this.getConfigScopeLabel(scopeId),
                dirty: false,
            });
            btn.addEventListener('click', () => this.saveRuntimeConfigForScope(scopeId, btn));
            this.bindConfigScopeDirtyTracking(scopeId);
            this.setConfigSaveStatus(scopeId, 'clean', '已加载');
        });
        document.querySelectorAll('[data-dynamic-position-save]').forEach((btn) => {
            const scopeId = btn.getAttribute('data-dynamic-position-save');
            if (!scopeId) return;
            this.configSaveScopes.set(scopeId, {
                label: this.getConfigScopeLabel(scopeId),
                dirty: false,
            });
            btn.addEventListener('click', () => this.saveAndApplyDynamicPositionConfig(scopeId, btn));
            this.bindConfigScopeDirtyTracking(scopeId);
            this.setConfigSaveStatus(scopeId, 'clean', '已加载');
        });
    }

    bindConfigScopeDirtyTracking(scopeId) {
        const scope = document.getElementById(scopeId);
        if (!scope || scope.dataset.configDirtyBound === '1') return;
        const markDirty = (event) => {
            const target = event.target;
            if (!this.isConfigEditable || !target?.matches?.('input, select, textarea') || target.closest('.advanced-settings-section')) return;
            if (scopeId === 'tab-account-risk' && !target.id.startsWith('cfg-')) {
                if (target.matches('#global-symbol-filter-panel input, #global-symbol-filter-panel select, #global-symbol-filter-panel textarea')) {
                    this.syncSymbolFilterStatus();
                }
                return;
            }
            this.markConfigScopeDirty(scopeId);
        };
        scope.addEventListener('input', markDirty, true);
        scope.addEventListener('change', markDirty, true);
        scope.dataset.configDirtyBound = '1';
    }

    getConfigScopeLabel(scopeId) {
        const labels = {
            'tab-account-risk': '账户与风控底线',
            'tab-ai-loop': 'AI循环决策',
            'tab-session': '登录与会话',
            'tab-news-insight': '新闻洞察',
            'tab-exchange': '交易所',
            'tab-notification': '外部通知',
            'tab-signals': '信号触发',
            'tab-gates': '入场门槛',
            'tab-monitoring': '监控保护',
            'tab-dynamic-position': '动态仓位',
            'tab-intelligent-backtest': '智能回测',
        };
        return labels[scopeId] || '配置';
    }

    setConfigSaveStatus(scopeId, state, text) {
        const status = document.querySelector(`[data-config-status-for="${scopeId}"]`);
        if (!status) return;
        status.classList.remove('is-dirty', 'is-saving', 'is-saved', 'is-error');
        if (state && state !== 'clean') status.classList.add(`is-${state}`);
        status.textContent = text;
    }

    syncSymbolFilterStatus(text = '已加载') {
        const scope = 'tab-account-risk';
        if (this.configSaveScopes.get(scope)?.dirty || window.scannerManager?.hasSymbolFilterChanges?.()) {
            this.setConfigSaveStatus(scope, 'dirty', '有未保存修改');
        } else {
            this.setConfigSaveStatus(scope, text === '已加载' ? 'clean' : 'saved', text);
        }
    }

    markConfigScopeDirty(scopeId) {
        const state = this.configSaveScopes.get(scopeId) || { label: this.getConfigScopeLabel(scopeId), dirty: false };
        state.dirty = true;
        this.configSaveScopes.set(scopeId, state);
        this.setConfigSaveStatus(scopeId, 'dirty', '有未保存修改');
    }

    markConfigScopeClean(scopeId, text = '已保存并生效') {
        const state = this.configSaveScopes.get(scopeId) || { label: this.getConfigScopeLabel(scopeId), dirty: false };
        state.dirty = false;
        this.configSaveScopes.set(scopeId, state);
        if (scopeId === 'tab-account-risk') return this.syncSymbolFilterStatus(text);
        this.setConfigSaveStatus(scopeId, text === '已加载' ? 'clean' : 'saved', text);
    }

    markRuntimeConfigScopesClean(text = '已加载') {
        document.querySelectorAll('[data-config-save-scope]').forEach((btn) => {
            const scopeId = btn.getAttribute('data-config-save-scope');
            if (scopeId) this.markConfigScopeClean(scopeId, text);
        });
    }

    collectRuntimeConfigForScope(scopeId) {
        const scope = document.getElementById(scopeId);
        if (!scope) return {};
        const allowedKeys = new Set(
            Array.from(scope.querySelectorAll('[id^="cfg-"]'))
                .filter((el) => !el.closest('[hidden]'))
                .map((el) => String(el.id || '').replace(/^cfg-/, ''))
                .filter(Boolean)
        );
        if (allowedKeys.size === 0) return {};
        const allUpdates = this.collectRuntimeConfigFromForm();
        return Object.fromEntries(
            Object.entries(allUpdates).filter(([key]) => allowedKeys.has(key))
        );
    }

    async readConfigResponse(res, fallbackMessage) {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
            throw new Error(data.message || data.error || fallbackMessage);
        }
        return data;
    }

    async saveRuntimeConfigForScope(scopeId, button = null, options = {}) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return false; }
        const requireEditable = options.requireEditable !== false;
        const showToast = options.showToast !== false;
        if (requireEditable && !this.isConfigEditable) { this.showToast('CONFIG', '请先进入编辑模式', 'error'); return false; }
        const label = this.getConfigScopeLabel(scopeId);
        const account = scopeId === 'tab-account-risk';
        const symbols = account && window.scannerManager?.hasSymbolFilterChanges?.();
        // 名单、联动调参、统一定仓各自持久化。单独改名单不能连带提交账户风控。
        if (account && !this.configSaveScopes.get(scopeId)?.dirty) {
            if (symbols) return window.scannerManager.saveSymbolFilter();
            this.showToast('CONFIG', '账户风控与币种名单没有待保存的修改', 'info');
            return false;
        }
        const scopeEl = document.getElementById(scopeId);
        if (scopeEl) {
            const fields = account ? '[id^="cfg-"]' : 'input, select, textarea';
            const invalidField = Array.from(scopeEl.querySelectorAll(fields))
                .find((el) => !el.disabled && el.offsetParent !== null && typeof el.checkValidity === 'function' && !el.checkValidity());
            if (invalidField) {
                invalidField.reportValidity?.();
                this.showToast('CONFIG', `${label}存在无效参数，请检查高亮字段`, 'error');
                return false;
            }
        }
        const updates = this.collectRuntimeConfigForScope(scopeId);
        if (Object.keys(updates).length === 0) {
            this.showToast('CONFIG', `${label}没有可保存字段`, 'error');
            return false;
        }
        const originalText = QuantI18n.sourceText(button);
        let saved = false;
        this.setConfigSaveStatus(scopeId, 'saving', '保存中...');
        if (button) {
            button.disabled = true;
            button.textContent = '保存中...';
        }
        this.showOverlay(`保存${label}...`);
        try {
            const fetcher = window.QuantUI?.apiFetch || fetch;
            if (symbols && !await window.scannerManager.saveSymbolFilter()) return false;
            // 先持久化落库校验，成功后再应用到运行态，防止内存生效但落库失败造成状态分裂
            const saveRes = await fetcher('/api/config/runtime', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ updates })
            });
            if (this.handleAuthFailureResponse(saveRes)) return false;
            await this.readConfigResponse(saveRes, '保存失败');
            saved = true;

            const applyRes = await fetcher('/api/config/apply', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ config: updates })
            });
            if (this.handleAuthFailureResponse(applyRes)) return false;
            await this.readConfigResponse(applyRes, '应用失败');
            void this.loadTradeSymbolCatalog(true);

            this.markConfigScopeClean(scopeId);
            if (showToast) this.showToast('CONFIG', `${label}已保存并生效`, 'success');
            if (Object.keys(updates).some((key) => key.startsWith('NEWS_INSIGHT_') || key.startsWith('MACRO_CALENDAR_') || key.startsWith('EVENT_RISK_') || key === 'FRED_API_KEY')) {
                if (updates.FRED_API_KEY) {
                    const fredEl = document.getElementById('cfg-FRED_API_KEY');
                    if (fredEl) {
                        fredEl.value = '';
                        fredEl.placeholder = '已配置（留空保存不覆盖当前 Key）';
                    }
                }
                this.loadNewsInsightStatus({ silent: true });
            }
            return true;
        } catch (e) {
            const message = e?.message || '保存失败';
            this.markConfigScopeDirty(scopeId);
            this.setConfigSaveStatus(scopeId, 'error', saved ? '已保存，应用失败' : '保存失败');
            if (showToast) this.showToast('CONFIG', `${label}${saved ? '已保存但应用失败' : '保存失败'}：${message}`, 'error');
            return false;
        } finally {
            this.hideOverlay();
            if (button) {
                button.disabled = requireEditable && !this.isConfigEditable;
                button.textContent = originalText || '保存并生效';
            }
        }
    }

    async saveAndApplyDynamicPositionConfig(scopeId = 'tab-dynamic-position', button = null) {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return false; }
        if (!this.isConfigEditable) { this.showToast('CONFIG', '请先进入编辑模式', 'error'); return false; }
        const scopeEl = document.getElementById(scopeId);
        if (scopeEl) {
            const invalidField = Array.from(scopeEl.querySelectorAll('input, select, textarea'))
                .find((el) => !el.disabled && el.offsetParent !== null && typeof el.checkValidity === 'function' && !el.checkValidity());
            if (invalidField) {
                invalidField.reportValidity?.();
                this.showToast('CONFIG', '动态仓位存在无效参数，请检查高亮字段', 'error');
                return false;
            }
        }
        const updates = this.collectDynamicPositionConfigFromForm();
        const originalText = QuantI18n.sourceText(button);
        let saved = false;
        this.setConfigSaveStatus(scopeId, 'saving', '保存中...');
        if (button) {
            button.disabled = true;
            button.textContent = '保存中...';
        }
        this.showOverlay('保存动态仓位配置...');
        try {
            const fetcher = window.QuantUI?.apiFetch || fetch;
            const saveRes = await fetcher('/api/config/dynamic-position', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(updates)
            });
            if (this.handleAuthFailureResponse(saveRes)) return false;
            await this.readConfigResponse(saveRes, '保存失败');
            saved = true;

            const applyRes = await fetcher('/api/config/dynamic-position/apply', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(applyRes)) return false;
            await this.readConfigResponse(applyRes, '应用失败');
            void this.loadTradeSymbolCatalog(true);

            this.markConfigScopeClean(scopeId);
            this.showToast('CONFIG', '动态仓位已保存并生效', 'success');
            return true;
        } catch (e) {
            const message = e?.message || '保存失败';
            this.markConfigScopeDirty(scopeId);
            this.setConfigSaveStatus(scopeId, 'error', saved ? '已保存，应用失败' : '保存失败');
            this.showToast('CONFIG', `动态仓位${saved ? '已保存但应用失败' : '保存失败'}：${message}`, 'error');
            return false;
        } finally {
            this.hideOverlay();
            if (button) {
                button.disabled = !this.isConfigEditable;
                button.textContent = originalText || '保存并生效';
            }
        }
    }

    async loadTelegramChatIdGuide() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.showOverlay('获取 Telegram Chat ID...');
        try {
            const botToken = String(document.getElementById('cfg-NOTIFICATION_TELEGRAM_BOT_TOKEN')?.value || '').trim();
            const res = await fetch('/api/telegram/chat-id-guide', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(botToken ? { botToken } : {})
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (!data.success) { this.showToast('ERROR', data.message || data.error || '获取失败', 'error'); return; }
            const chats = data.chats || [];
            if (chats.length === 0) {
                this.showToast('TG', '请先给机器人发送 /start，或在目标群里发一条消息，然后再获取', 'warning');
                return;
            }
            const picked = chats[0];
            const input = document.getElementById('cfg-NOTIFICATION_TELEGRAM_CHAT_ID');
            if (input) input.value = picked.id;
            this.showToast('TG', `已填入 ${picked.title || picked.id} 的 Chat ID`, 'success');
        } catch (e) {
            this.showToast('NETWORK ERROR', '获取 Chat ID 失败', 'error');
        } finally { this.hideOverlay(); }
    }

    async testLLMConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const button = document.getElementById('llm-config-test-btn');
        const status = document.getElementById('llm-config-test-status');
        const originalText = QuantI18n.sourceText(button);
        const setStatus = (state, text, title = '') => {
            if (!status) return;
            status.classList.remove('is-dirty', 'is-saving', 'is-saved', 'is-error');
            if (state) status.classList.add(state);
            status.textContent = text;
            status.title = title || text;
        };
        const modelName = String(document.getElementById('cfg-AI_MODEL_NAME')?.value || '').trim();
        const baseUrl = String(document.getElementById('cfg-OPENAI_BASE_URL')?.value || '').trim();
        const apiKey = String(document.getElementById('cfg-OPENAI_API_KEY')?.value || '').trim();
        const payload = { modelName, baseUrl };
        if (apiKey) payload.apiKey = apiKey;

        setStatus('is-saving', '测试中...');
        if (button) {
            button.disabled = true;
            button.textContent = '测试中...';
        }
        this.showOverlay('测试 LLM 连接...');
        try {
            const res = await fetch('/api/config/llm/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify(payload)
            });
            if (this.handleAuthFailureResponse(res)) {
                setStatus('is-error', '认证失效');
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) {
                throw new Error(data.message || data.error || '测试失败');
            }
            const latency = Number(data.latencyMs || 0);
            const preview = data.outputPreview ? `，响应：${data.outputPreview}` : '';
            setStatus('is-saved', `成功 ${latency}ms`, `${data.modelName || modelName} ${latency}ms${preview}`);
            this.showToast('LLM', `连接测试成功，耗时 ${latency}ms`, 'success');
        } catch (e) {
            const message = e?.message || '测试失败';
            setStatus('is-error', '测试失败', message);
            this.showToast('LLM ERROR', message, 'error');
        } finally {
            this.hideOverlay();
            if (button) {
                button.disabled = false;
                button.textContent = originalText || '测试连接';
            }
        }
    }

    async testNotification() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        this.showOverlay('发送测试通知...');
        try {
            const res = await fetch('/api/notifications/test', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) this.showToast('NOTIFY', '测试通知已发送', 'success');
            else this.showToast('ERROR', data.message || data.error || '测试通知失败', 'error');
        } catch (e) {
            this.showToast('NETWORK ERROR', '测试通知失败', 'error');
        } finally { this.hideOverlay(); }
    }

    async saveRuntimeConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const updates = this.collectRuntimeConfigFromForm();
        this.showOverlay('保存中...');
        try {
            const res = await fetch('/api/config/runtime', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ updates })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                this.showToast('CONFIG', '已保存到数据库', 'success');
                this.loadNewsInsightStatus({ silent: true });
            }
            else this.showToast('ERROR', data.message || '保存失败', 'error');
        } catch (e) {
            this.showToast('NETWORK ERROR', '保存失败', 'error');
        } finally { this.hideOverlay(); }
    }

    async applyRuntimeConfig() {
        const token = sessionStorage.getItem('auth_token');
        if (!token) { this.showToast('ERROR', '请先登录', 'error'); return; }
        const config = this.collectRuntimeConfigFromForm();
        this.showOverlay('应用中...');
        try {
            const res = await fetch('/api/config/apply', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ config })
            });
            if (this.handleAuthFailureResponse(res)) return;
            const data = await res.json();
            if (data.success) {
                this.showToast('CONFIG', '运行参数已应用', 'success');
                this.loadNewsInsightStatus({ silent: true });
            }
            else this.showToast('ERROR', data.message || '应用失败', 'error');
        } catch (e) {
            this.showToast('NETWORK ERROR', '应用失败', 'error');
        } finally { this.hideOverlay(); }
    }
    markdownCell(value) {
        return String(value ?? '-')
            .replace(/\r?\n/g, ' ')
            .replace(/\|/g, '/')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180) || '-';
    }

    asPlainObject(value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }

    parseMaybeJson(value) {
        if (typeof value !== 'string') return value;
        const text = value.trim();
        if (!text || !['{', '['].includes(text[0])) return value;
        try { return JSON.parse(text); } catch { return value; }
    }

    unwrapActionOutput(output) {
        const parsed = this.parseMaybeJson(output);
        const out = this.asPlainObject(parsed);
        if (out.result && typeof out.result === 'object') return out.result;
        if (out.data && typeof out.data === 'object' && !Array.isArray(out.data)) return out.data;
        return parsed;
    }

    compactKeyValues(obj, keys, labels = {}) {
        const out = this.asPlainObject(obj);
        return keys
            .map((key) => {
                const value = out[key];
                if (value === undefined || value === null) return '';
                const label = labels[key] || key;
                return `${label}=${typeof value === 'number' ? this.numText(value, Math.abs(value) < 1 ? 6 : 2) : value}`;
            })
            .filter(Boolean)
            .join('，');
    }

    numText(value, digits = 2) {
        const n = Number(value);
        return Number.isFinite(n) ? n.toFixed(digits) : '-';
    }

    formatActionName(action) {
        const name = String(action.toolName || action.action || action.type || 'unknown');
        const nameMap = {
            close_position: '平仓',
            open_position: '开仓',
            close: '平仓',
            add: '动态加仓',
            reduce: '主动减仓',
            update_stop_loss: '更新止损',
            trailing_stop: '移动止盈',
            partial_profit: '部分止盈',
            partial_close: '部分平仓',
            force_close: '强制平仓',
            ai_review_requested: '请求AI复核',
            upsert_local_position: '更新持仓',
            delete_local_position: '删除持仓',
            noop: '无需修正',
            ignore: '忽略信号',
            monitor: '继续监控',
            collect_more_data: '补充数据',
            recommend_trade: '建议交易',
            enter_long: '开多',
            enter_short: '开空',
            close_long: '平多',
            close_short: '平空'
        };
        const toolMap = {
            'agent.generateText': 'AI文本生成',
            getAccountBalance: '获取账户余额',
            getPositions: '获取持仓',
            getOpenOrders: '获取挂单',
            getMarketPrice: '获取市场价格',
            getTechnicalIndicators: '获取技术指标',
            getOHLCVBundle: '获取多周期K线',
            getOrderBook: '获取订单簿',
            getFundingRate: '获取资金费率',
            getDerivatives: '获取衍生品数据',
            getOpenInterest: '获取合约持仓量',
            getLongShortAccountRatio: '获取账户多空比',
            getLongShortPositionRatio: '获取持仓多空比',
            getTakerVolume: '获取主动买卖量',
            getMicrostructure: '获取微观结构',
            getRegime: '识别市场状态',
            calculateRisk: '计算风险',
            checkOrderStatus: '检查订单状态',
            checkOpenEligibility: '检查开仓资格',
            syncPositions: '同步持仓',
            openPosition: '开仓',
            closePosition: '平仓',
            cancelOrder: '取消订单',
            createPriceAlertTask: '创建价格预警',
            createIndicatorAlertTask: '创建指标预警',
            cancelPriceAlertTask: '取消价格预警',
            cancelIndicatorAlertTask: '取消指标预警',
            autoSetDynamicRiskRules: '自动设置动态风控',
            setStopLossRules: '设置止损规则',
            setTrailingStopRules: '设置移动止盈规则',
            setPartialTakeProfitRules: '设置部分止盈规则',
            setMonitoringConfig: '设置监控配置',
            resetRiskConfigToStrategyDefaults: '重置策略风控默认值',
            emergencyStopLoss: '紧急止损',
            scannerSignalDirectOpen: '扫描信号直开',
            applyPostOpenRiskGuard: '开仓风控保护',
            signalTrigger: '信号触发',
            scannerAutoAiDecision: '扫描端AI决策',
            getTokenizedStockContractMarket: '获取美股代币合约行情',
            getTokenizedStockContractStatus: '获取美股代币合约状态',
            checkTokenizedStockContractRisk: '检查美股代币合约风控',
            openTokenizedStockContract: '开美股代币合约仓位',
            closeTokenizedStockContract: '平美股代币合约仓位'
        };
        return nameMap[name] || toolMap[name] || name;
    }

    formatActionReason(reason) {
        const reasonMap = {
            trailing_stop: '移动止盈',
            stop_loss: '止损',
            partial_profit: '部分止盈',
            max_holding_time: '超时持仓',
            account_drawdown: '账户回撤',
            funding_rate_critical: '资金费率严重异常',
            loss_reduce_recovery_exit: '亏损减仓后修复退出',
            low_efficiency_exit: '低效率退出',
            trend_pyramid_add: '趋势金字塔加仓',
            requested_full_close: '请求全平',
            rounded_to_lot: '按最小下单单位取整',
            avoid_dust_position: '避免残留碎仓',
            no_new_position: '禁止新开仓',
            depth_insufficient: '深度不足',
            imbalance: '订单簿失衡',
            spread: '价差过大',
            large_opposite_bar: '大幅反向K线',
            checks_failed: '检查未通过',
            price_deviation_exceeded: '价格偏离超限',
            manual: '手动操作'
        };
        return reasonMap[reason] || reason || '';
    }

    summarizeActionInput(action) {
        const input = this.asPlainObject(action.input);
        const tool = String(action.toolName || '');
        if (tool === 'openPosition' && input.preflightId) {
            const out = this.asPlainObject(this.unwrapActionOutput(action.output));
            return [out.symbol, out.side, '使用本轮预检参数'].filter(Boolean).join(' ');
        }
        if (action.action || action.symbol || action.reason) {
            return [
                action.symbol ? `标的 ${action.symbol}` : '',
                action.side ? `方向 ${action.side}` : '',
                action.reason ? `原因 ${this.formatActionReason(action.reason)}` : ''
            ].filter(Boolean).join('，') || '-';
        }
        if (tool === 'agent.generateText') {
            return [
                input.model ? `模型 ${input.model}` : '',
                input.maxSteps ? `步数≤${input.maxSteps}` : '',
                input.temperature !== undefined ? `温度 ${input.temperature}` : '',
                input.promptChars ? `提示词 ${input.promptChars}字` : '',
            ].filter(Boolean).join('，') || 'LLM调用';
        }
        if ([
            'getTokenizedStockContractMarket',
            'checkTokenizedStockContractRisk',
            'openTokenizedStockContract',
            'closeTokenizedStockContract'
        ].includes(tool)) {
            return [
                input.symbol ? `标的 ${input.symbol}` : '',
                input.side ? `方向 ${input.side}` : '',
                input.leverage ? `杠杆 ${input.leverage}x` : '',
                input.marginUsdt ? `保证金 ${this.numText(input.marginUsdt, 2)} USDT` : '',
                input.confidence !== undefined ? `置信度 ${this.numText(input.confidence, 2)}` : '',
                input.positionId ? `持仓 ${input.positionId}` : '',
                input.percent ? `比例 ${this.numText(input.percent, 2)}%` : ''
            ].filter(Boolean).join('，') || '-';
        }
        if (input.symbol) return `${input.symbol}${input.side ? ` ${input.side}` : ''}`;
        if (Array.isArray(input.alerts)) {
            return input.alerts.map((alert) => `${alert.symbol} ${alert.direction === 'down' ? '跌破' : '突破'} ${alert.price}`).join('；');
        }
        if (input.contract) return String(input.contract);
        const keys = Object.keys(input).slice(0, 4);
        return keys.length ? keys.map((key) => `${key}=${Array.isArray(input[key]) ? `${input[key].length}项` : input[key]}`).join('，') : '-';
    }

    summarizeActionOutput(action) {
        const output = this.unwrapActionOutput(action.output);
        const out = this.asPlainObject(output);
        const tool = String(action.toolName || '');
        const errorText = typeof output === 'string' ? output : out.error || out.message || '';
        if (tool === 'openPosition' && typeof errorText === 'string' && errorText.includes('Invalid input for tool openPosition')) {
            const input = this.asPlainObject(action.input);
            if (input.symbol && !input.side && !input.preflightId) return '开仓参数校验失败：缺少方向 side（long 或 short），本次调用未提交订单';
            return '开仓参数校验失败，本次调用未提交订单';
        }
        if (tool === 'checkOpenEligibility' && !action.isError) {
            const legacy = out.auditTruncated && typeof out.preview === 'string' ? /^\s*\{\s*"allowed"\s*:\s*(true|false)\s*[,}]/.exec(out.preview) : null;
            const allowed = typeof out.allowed === 'boolean' ? out.allowed : legacy ? legacy[1] === 'true' : undefined;
            if (allowed !== undefined) return [allowed ? '预检通过（提交时复核）' : '预检拒绝',out.reasonCode,out.message,
                out.adjusted?.amountUsdt != null ? `核定保证金 ${out.adjusted.amountUsdt} USDT` : ''].filter(Boolean).join('，');
            if (out.auditTruncated) return '历史预检结果缺失';
        }
        if (action.isError || out.error || out.success === false) return this.markdownCell(out.message || out.error || output || '执行失败');
        if (out.auditTruncated && !Array.isArray(out.positions)) return '结果记录不完整（已截断）';
        if (typeof output === 'string' && /^[\[{]/.test(output.trim())) return '结果记录不完整或无法解析';
        if (action.action || action.reason) {
            const actionName = this.formatActionName(action);
            const reason = this.formatActionReason(action.reason);
            return `${actionName}${reason ? `已触发：${reason}` : '已记录'}`;
        }
        if (tool === 'agent.generateText') {
            return [
                out.durationMs ? `耗时 ${(Number(out.durationMs) / 1000).toFixed(1)}s` : '',
                out.steps !== undefined ? `工具轮次 ${out.steps}` : '',
                out.responseType ? `响应 ${out.responseType}` : '',
            ].filter(Boolean).join('，') || '完成';
        }
        if (tool === 'getAccountBalance') {
            return `权益 ${this.numText(out.totalBalance)}，可用 ${this.numText(out.availableBalance)}，未实现 ${this.numText(out.unrealisedPnl ?? out.unrealizedPnl)}`;
        }
        if (tool === 'getPositions') {
            const positions = Array.isArray(out.positions) ? out.positions : Array.isArray(output) ? output : null;
            if (!positions) return '持仓结果缺失或无法解析';
            const count = Math.max(positions.length, Number(out.count) || 0);
            if (positions.length === 0 && count > 0) return `共${count}个持仓，明细记录不完整`;
            if (positions.length === 0) return '无持仓';
            return positions.slice(0, 3).map((pos) => {
                const symbol = String(pos.contract || pos.symbol || '').replace('_USDT', '');
                const size = Number(pos.size || 0);
                const side = pos.side || (size > 0 ? 'long' : size < 0 ? 'short' : '-');
                const pnl = this.numText(pos.unrealisedPnl ?? pos.unrealized_pnl ?? pos.pnl);
                return `${symbol} ${side} PnL ${pnl}`;
            }).join('；') + (count > 3 ? `；另${count - 3}个` : '');
        }
        if (tool === 'getRegime') {
            const regimeMap = { trend: '趋势', chop: '震荡', volatile: '高波动' };
            return `${out.symbol || '-'} ${regimeMap[out.regime] || out.regime || '-'}，评分 ${this.numText(out.score, 1)}，ADX ${this.numText(out.adx14, 1)}，ATR% ${this.numText(Number(out.atrPct14) * 100, 2)}`;
        }
        if (tool === 'getMarketPrice') {
            return `${out.symbol || out.contract || '-'} 价格 ${this.numText(out.price ?? out.last ?? out.markPrice, 6)}`;
        }
        if (tool === 'getTechnicalIndicators') {
            return this.compactKeyValues(out, ['symbol', 'interval', 'currentPrice', 'ema20', 'ema50', 'macd', 'rsi7', 'rsi14', 'volumeRatio'], {
                currentPrice: '价格',
                volumeRatio: '量比'
            }) || '指标已返回';
        }
        if (tool === 'getOrderBook') {
            const bids = Array.isArray(out.bids) ? out.bids : [];
            const asks = Array.isArray(out.asks) ? out.asks : [];
            const bidTop = bids[0]?.price;
            const askTop = asks[0]?.price;
            return `${out.symbol || '-'} 买一 ${this.numText(bidTop, 6)} / 卖一 ${this.numText(askTop, 6)}，价差 ${this.numText(out.spread, 6)}，深度 ${bids.length}/${asks.length}`;
        }
        if (tool === 'getFundingRate') {
            return `${out.symbol || '-'} 资金费率 ${(Number(out.fundingRate || 0) * 100).toFixed(4)}%`;
        }
        if (tool === 'getDerivatives') {
            return `${out.symbol || '-'} 资金费率 ${(Number(out.fundingRate || 0) * 100).toFixed(4)}%，未平仓量 ${this.numText(out.openInterest, 2)}`;
        }
        if (tool === 'getOpenInterest') {
            return `${out.symbol || '-'} 未平仓量 ${this.numText(out.openInterest, 2)}`;
        }
        if (tool === 'getLongShortAccountRatio' || tool === 'getLongShortPositionRatio') {
            const points = Array.isArray(out.points) ? out.points : [];
            const latest = points.length ? points[points.length - 1] : null;
            const ratio = latest?.longShortRatio ?? latest?.ratio ?? latest?.value ?? latest?.[1];
            return `${out.symbol || '-'} ${out.period || ''} 多空比 ${ratio !== undefined ? this.numText(ratio, 4) : '暂无'}，样本 ${points.length}`;
        }
        if (tool === 'getTakerVolume') {
            const points = Array.isArray(out.points) ? out.points : [];
            return `${out.symbol || '-'} ${out.period || ''} 主动买卖比 ${this.numText(out.latestBuySellRatio, 4)}，样本 ${points.length}`;
        }
        if (tool === 'getOHLCVBundle') {
            const intervals = Array.isArray(out.meta?.intervalsUsed) ? out.meta.intervalsUsed.join('/') : Object.keys(out.data || {}).join('/');
            const perLimit = out.meta?.perIntervalLimitUsed;
            return `${out.symbol || '-'} 周期 ${intervals || '-'}${perLimit ? `，每周期 ${perLimit} 根` : ''}`;
        }
        if (tool === 'getMicrostructure') {
            return `${out.symbol || '-'} 不平衡 ${this.numText(out.imbalance, 3)}，价差 ${this.numText(out.spread, 6)}，深度 ${this.numText(out.depthNotional, 0)} USDT`;
        }
        if (tool === 'calculateRisk') {
            return this.compactKeyValues(out, ['totalBalance', 'availableBalance', 'unrealisedPnl', 'totalNotional', 'marginUsedPercent'], {
                totalBalance: '权益',
                availableBalance: '可用',
                unrealisedPnl: '未实现',
                totalNotional: '名义价值',
                marginUsedPercent: '保证金%'
            }) || '风险已计算';
        }
        if (tool === 'syncPositions') {
            return `${out.success === false ? '失败' : '完成'}${out.syncedCount !== undefined ? `，同步 ${out.syncedCount} 个持仓` : ''}${out.message ? `，${out.message}` : ''}`;
        }
        if (tool === 'checkOpenEligibility') {
            return `${out.allowed ? '允许开仓' : '禁止开仓'}${out.reasonCode ? `，${out.reasonCode}` : ''}${out.message ? `，${out.message}` : ''}`;
        }
        if (tool === 'scannerSignalDirectOpen') {
            return `直开判定：${out.decision || '-'}，杠杆 ${out.leverage || '-'}x，金额 ${this.numText(out.amountUsdt, 0)} USDT`;
        }
        if (tool === 'applyPostOpenRiskGuard') {
            return `${out.success === false ? '失败' : '完成'}，已应用开仓后风控保护`;
        }
        if (tool === 'signalTrigger') {
            const triggers = Array.isArray(out.triggers) ? out.triggers : [];
            return `触发 ${triggers.length} 条，下一步 ${out.nextAction || 'runTradingDecision'}`;
        }
        if (tool === 'scannerAutoAiDecision') {
            const actionName = out.action ? this.formatActionName({ action: out.action }) : '-';
            return `动作 ${actionName}，置信度 ${this.numText(out.confidence, 2)}${out.dryRun ? '，dry-run' : ''}`;
        }
        if (tool === 'getTokenizedStockContractMarket') {
            const ticker = this.asPlainObject(out.ticker);
            const orderBook = this.asPlainObject(out.orderBook);
            const bids = Array.isArray(orderBook.bids) ? orderBook.bids : [];
            const asks = Array.isArray(orderBook.asks) ? orderBook.asks : [];
            return [
                out.symbol || out.contract || '',
                `最新 ${this.numText(ticker.last ?? ticker.price, 6)}`,
                `标记 ${this.numText(ticker.markPrice, 6)}`,
                `指数 ${this.numText(ticker.indexPrice ?? ticker.index_price, 6)}`,
                `盘口 ${bids.length}/${asks.length}`,
                Array.isArray(out.candles) ? `K线 ${out.candles.length} 根` : ''
            ].filter(Boolean).join('，');
        }
        if (tool === 'getTokenizedStockContractStatus') {
            const settings = this.asPlainObject(out.settings);
            const session = this.asPlainObject(out.session);
            const state = this.asPlainObject(out.state);
            return [
                `模式 ${settings.executionMode || '-'}`,
                `时段 ${session.label || session.session || '-'}`,
                `持仓 ${Array.isArray(state.positions) ? state.positions.length : 0} 个`,
                `监控 ${Array.isArray(settings.watchlist) ? settings.watchlist.length : 0} 个`
            ].join('，');
        }
        if (tool === 'checkTokenizedStockContractRisk') {
            const reasons = Array.isArray(out.reasons) ? out.reasons : [];
            const warnings = Array.isArray(out.warnings) ? out.warnings : [];
            const market = this.asPlainObject(out.market);
            const reasonText = reasons
                .map((item) => item?.reasonCode || item?.message)
                .filter(Boolean)
                .join('、');
            const warningText = warnings
                .map((item) => item?.reasonCode || item?.message)
                .filter(Boolean)
                .join('、');
            return [
                out.allowed ? '允许开仓' : '禁止开仓',
                reasonText ? `阻断 ${reasonText}` : '',
                warningText ? `警告 ${warningText}` : '',
                Number(market.referencePrice) > 0 ? `参考价 ${this.numText(market.referencePrice, 6)}` : '',
                out.marketDataError ? `行情错误 ${out.marketDataError}` : ''
            ].filter(Boolean).join('；');
        }
        if (tool === 'openTokenizedStockContract' || tool === 'closeTokenizedStockContract') {
            const position = this.asPlainObject(out.position);
            return [
                out.success === false ? '失败' : '完成',
                out.message || '',
                position.symbol || position.contract || '',
                position.side ? `方向 ${position.side}` : '',
                Number(position.quantity) > 0 ? `数量 ${this.numText(position.quantity, 6)}` : '',
                out.dryRun ? 'dry-run' : ''
            ].filter(Boolean).join('，');
        }
        if (tool === 'openPosition' || tool === 'closePosition') {
            return `${out.success === false ? '失败' : '完成'} ${out.message || ''}`.trim();
        }
        if (tool === 'createPriceAlertTask') {
            return `${out.success === false ? '失败' : '完成'}，创建 ${out.created ?? 0} 个价格预警${Array.isArray(out.taskIds) ? `：${out.taskIds.join('，')}` : ''}`;
        }
        if (tool === 'createIndicatorAlertTask') {
            return `${out.success === false ? '失败' : '完成'}${out.taskId ? `，${out.taskId}` : ''}`;
        }
        if (tool === 'cancelPriceAlertTask' || tool === 'cancelIndicatorAlertTask') {
            return `${out.success === false ? '失败' : '完成'}${out.deleted ? `，删除 ${out.deleted}` : ''}`;
        }
        const keys = Object.keys(out).filter((key) => !['timestamp', 'metadata', 'raw', 'data'].includes(key)).slice(0, 4);
        if (keys.length) return keys.map((key) => `${key}=${typeof out[key] === 'object' ? '[对象]' : out[key]}`).join('，');
        return output === undefined ? '-' : '已返回结果';
    }

    formatActionsTaken(actionsTaken, options = {}) {
        if (!actionsTaken) return '';
        try {
            const actions = typeof actionsTaken === 'string' ? JSON.parse(actionsTaken) : actionsTaken;
            const actionList = Array.isArray(actions) ? actions : (this.asPlainObject(actions).action || this.asPlainObject(actions).toolName ? [actions] : []);
            if (actionList.length === 0) return '';
            const items = actionList.map((action) => {
                const result = this.asPlainObject(this.unwrapActionOutput(action.output));
                action = { ...action, isError: Boolean(action.isError || result.error || result.success === false) };
                const riskBlocked = result.reasonCode === 'idle_trial_liquidity_guard' || result.allowed === false
                    || (action.toolName === 'checkOpenEligibility' && result.auditTruncated && /^\s*\{\s*"allowed"\s*:\s*false\s*[,}]/.test(result.preview || ''))
                    || (result.success === false && String(result.message || '').includes('空仓试错模式未通过最低护栏'));
                const status = riskBlocked ? '风控拒绝' : action.isError ? '失败' : (action.output !== undefined || action.action ? '完成' : '已调用');
                const statusClass = action.isError || riskBlocked ? 'error' : (action.output !== undefined || action.action ? 'success' : 'pending');
                const tool = this.formatActionName(action);
                const input = this.summarizeActionInput(action);
                const output = this.summarizeActionOutput(action);
                const rawReason = action.step === undefined ? this.formatActionReason(action.reason) : '';
                const step = action.step !== undefined
                    ? `步骤 ${action.step}`
                    : (rawReason && rawReason.length <= 12 ? rawReason : '');
                const extraReason = rawReason && rawReason.length > 12 && !input.includes(rawReason) && !output.includes(rawReason)
                    ? rawReason
                    : '';
                return `
                    <div class="action-card">
                        <div class="action-main">
                            <div class="action-head">
                                <span class="action-status ${statusClass}">${this.escapeHtml(status)}</span>
                                <span class="action-tool" title="${this.escapeHtml(tool)}">${this.escapeHtml(tool)}</span>
                                ${step ? `<span class="action-step">${this.escapeHtml(step)}</span>` : ''}
                            </div>
                            ${extraReason ? `
                            <div class="action-line">
                                <span class="action-label">原因</span>
                                <span class="action-value">${this.escapeHtml(extraReason)}</span>
                            </div>` : ''}
                            <div class="action-line">
                                <span class="action-label">输入</span>
                                <span class="action-value">${this.escapeHtml(input)}</span>
                            </div>
                            <div class="action-line result">
                                <span class="action-label">结果</span>
                                <span class="action-value">${this.escapeHtml(output)}</span>
                            </div>
                        </div>
                    </div>`;
            });
            const title = options.showTitle === false ? '' : '<h4>执行动作</h4>';
            const extraClass = options.className ? ` ${this.escapeHtml(options.className)}` : '';
            return `<section class="action-summary${extraClass}">${title}<div class="action-list">${items.join('')}</div></section>`;
        } catch {
            return `<section class="action-summary"><h4>执行动作</h4><div class="action-empty">无法解析执行动作摘要</div></section>`;
        }
    }

    openDecisionByIndex(index) {
        this.openDecisionLog((this.decisionsCache || [])[index], '历史判断');
    }

    closeDecisionModal() {
        const modal = document.getElementById('decision-modal');
        if (!modal?.classList.contains('show')) return;
        modal.classList.remove('show');
        this._decisionModalTrigger?.focus();
    }

    openDecisionLog(log, eyebrow = '最新判断') {
        if (!log) return;
        if (log.portfolio?.id) {
            document.dispatchEvent(new CustomEvent('quant:portfolio-detail',{detail:log.portfolio.id}));
            return;
        }
        this._decisionModalTrigger = document.activeElement;
        const actions = this.parseActionList(log.actionsTaken);
        const view = this.buildDecisionViewModel(log, actions);
        const contentHtml = this.renderDecisionPanel(log, actions, view, { eyebrow, variant: 'detail' });
        const metaEl = document.getElementById('decision-modal-meta');
        const contentEl = document.getElementById('decision-modal-content');
        if(metaEl) metaEl.textContent = '';
        if(contentEl) {
            contentEl.innerHTML = contentHtml;
            if (typeof contentEl.scrollTop === 'number') contentEl.scrollTop = 0;
            if (typeof contentEl.addEventListener === 'function' && !contentEl._decisionActionsBound) {
                contentEl._decisionActionsBound = true;
                contentEl.addEventListener('click', (event) => {
                    const trigger = event.target?.closest?.('[data-toggle-decision-actions]');
                    if (!trigger) return;
                    const details = contentEl.querySelector?.('[data-decision-actions]');
                    if (!details) return;
                    details.open = true;
                    details.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                });
            }
        }
        document.getElementById('decision-modal').classList.add('show');
        document.getElementById('decision-modal-close')?.focus();
    }
}

// 中文注释：初始化入口
let monitor;
document.addEventListener('DOMContentLoaded', () => {
    monitor = new TradingMonitor();
    // 中文注释：暴露全局引用，供其他模块（如scanner.js）在模式切换后刷新徽标
    window.monitor = monitor;
    window.refreshOperationMode = () => { try { monitor.loadOperationMode(); } catch {} };
    // 中文注释：首页模块顺序由CSS栅格控制，窗口变化时只需要重算图表尺寸。
    const resizeHandler = () => { try { monitor.resizeEquityChart?.(); } catch {} };
    window.addEventListener('resize', resizeHandler);
    window.addEventListener('orientationchange', resizeHandler);
    resizeHandler();
});
// 暴露Tab钩子函数，供tabs.js在切换时调用刷新，并返回Promise以驱动切换遮罩。
const runMonitorTask = (task) => {
    if (!monitor || typeof task !== 'function') return Promise.resolve();
    try {
        return Promise.resolve(task()).catch((error) => {
            console.error(error);
        });
    } catch (error) {
        console.error(error);
        return Promise.resolve();
    }
};
window.loadPositions = () => runMonitorTask(() => monitor.loadPositionsData());
window.loadTrades = () => runMonitorTask(() => monitor.loadTradesPage(monitor.tradesPage || 1));
window.loadPortfolioTab = () => runMonitorTask(() => monitor.loadPortfolioTab());
window.loadConfig = () => runMonitorTask(() => Promise.allSettled([
    monitor.loadRuntimeConfig({ silent: true }),
    monitor.loadDynamicPositionConfig({ silent: true }),
    monitor.loadNewsInsightStatus({ silent: true })
]));
window.loadDecisions = () => runMonitorTask(() => monitor.loadDecisionsHistory());
// 中文注释：持仓/交易Tab从隐藏状态切回时，主动重算K线图尺寸，避免隐藏容器初始化为0宽导致空白
window.refreshTradeChart = () => runMonitorTask(() => monitor.refreshTradeChartWhenVisible?.());
// 中文注释：返回仪表盘时需要刷新一次当前策略展示
window.loadStrategy = () => runMonitorTask(() => monitor.isLoggedIn && (monitor._dashboardReadsDeferred ? monitor.loadDashboardOverview() : monitor.loadStrategyData()));
// 中文注释：供tabs.js在切换回仪表盘时主动刷新图表（重算尺寸并更新数据）
window.refreshEquityChart = () => runMonitorTask(async () => {
    if (!monitor.isLoggedIn) return;
    if (!monitor.equityChart) return monitor.initChart();
    monitor.resizeEquityChart?.();
    await monitor.updateChart();
});
