/**
 * 公用交易图表内核 (QuantUI.TradingChartKit)
 * 供「持仓/交易」加密主图与「美股永续」图表统一复用：
 * 1. 现代专业暗色主题（Binance/TradingView 护眼配色 + 北京时间刻度）
 * 2. 图内左上角实时 OHLCV HUD
 * 3. TradingView 风格交互式仓位/止损/止盈/挂单胶囊线 + 越界吸附条 + 保护单去重
 * 4. 精简历史开平仓标记与明细悬浮卡
 * 5. 统一点图取价 & 预览虚线支持（加密与美股一致）
 */
(function () {
    'use strict';

    const t = (key, params) => (window.QuantI18n ? window.QuantI18n.t(key, params) : key);
    const esc = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const PALETTE = {
        bg: '#050b14',
        text: 'rgba(198, 214, 228, 0.78)',
        grid: 'rgba(125, 165, 195, 0.065)',
        border: 'rgba(125, 165, 195, 0.18)',
        crosshair: 'rgba(0, 243, 255, 0.42)',
        crosshairLabelBg: '#0b2232',
        up: '#0ecb81',
        down: '#f6465d',
        volUp: 'rgba(14, 203, 129, 0.28)',
        volDown: 'rgba(246, 70, 93, 0.28)',
        entryLong: '#38bdf8',
        entryShort: '#f59e0b',
        sl: '#f6465d',
        tp: '#0ecb81',
        order: '#f59e0b',
        orderReduce: '#22d3ee',
        previewSl: '#ff5c72',
        previewTp: '#00f3ff',
        previewLimit: '#f59e0b',
    };

    function formatBeijingAxisTime(time, tickMarkType) {
        const sec = Number(time);
        if (!Number.isFinite(sec)) return '';
        const d = new Date(sec * 1000);
        try {
            if (tickMarkType === 0 || tickMarkType === 1 || tickMarkType === 2) {
                return d.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' });
            }
            return d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
        } catch {
            return '';
        }
    }

    function formatBeijingFullTime(time) {
        const sec = Number(time);
        if (!Number.isFinite(sec)) return '';
        const d = new Date(sec * 1000);
        try {
            return d.toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
            });
        } catch {
            return '';
        }
    }

    function defaultFormatPrice(price) {
        const n = Number(price);
        if (!Number.isFinite(n)) return '--';
        const abs = Math.abs(n);
        if (abs >= 1000) return n.toFixed(2);
        if (abs >= 10) return n.toFixed(3);
        if (abs >= 1) return n.toFixed(4);
        if (abs >= 0.01) return n.toFixed(5);
        return n.toFixed(6);
    }

    function defaultFormatQty(qty) {
        const n = Number(qty);
        if (!Number.isFinite(n)) return '--';
        const abs = Math.abs(n);
        if (abs >= 100) return Number(n.toFixed(2)).toString();
        if (abs >= 1) return Number(n.toFixed(4)).toString();
        return Number(n.toFixed(6)).toString();
    }

    function formatCompactVol(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '';
        if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
        if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
        if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
        return n.toFixed(1);
    }

    function createChartOptions({ width, height, backgroundColor } = {}) {
        const LWC = window.LightweightCharts;
        return {
            width: Math.max(240, width || 520),
            height: Math.max(220, height || 360),
            layout: {
                background: { type: LWC?.ColorType?.Solid ?? 'solid', color: backgroundColor || PALETTE.bg },
                textColor: PALETTE.text,
                fontFamily: "'JetBrains Mono', ui-monospace, monospace",
                fontSize: 11,
            },
            grid: {
                vertLines: { color: PALETTE.grid },
                horzLines: { color: PALETTE.grid },
            },
            crosshair: {
                mode: LWC?.CrosshairMode?.Normal ?? 0,
                vertLine: { color: PALETTE.crosshair, labelBackgroundColor: PALETTE.crosshairLabelBg, style: 2 },
                horzLine: { color: PALETTE.crosshair, labelBackgroundColor: PALETTE.crosshairLabelBg, style: 2 },
            },
            rightPriceScale: {
                borderColor: PALETTE.border,
                scaleMargins: { top: 0.12, bottom: 0.2 },
            },
            timeScale: {
                borderColor: PALETTE.border,
                timeVisible: true,
                secondsVisible: false,
                rightOffset: 8,
                barSpacing: 8,
                tickMarkFormatter: (time, tickMarkType) => formatBeijingAxisTime(time, tickMarkType),
            },
            localization: {
                locale: document.documentElement.lang || 'zh-CN',
                timeFormatter: (time) => formatBeijingFullTime(time),
            },
            handleScroll: true,
            handleScale: true,
        };
    }

    function createCandleSeriesOptions({ formatPrice } = {}) {
        const fmt = typeof formatPrice === 'function' ? formatPrice : defaultFormatPrice;
        return {
            upColor: PALETTE.up,
            downColor: PALETTE.down,
            borderUpColor: PALETTE.up,
            borderDownColor: PALETTE.down,
            wickUpColor: PALETTE.up,
            wickDownColor: PALETTE.down,
            borderVisible: true,
            priceFormat: {
                type: 'custom',
                minMove: 0.00000001,
                formatter: (price) => fmt(price),
            },
        };
    }

    function createVolumeSeriesOptions() {
        return {
            color: PALETTE.volUp,
            priceFormat: { type: 'volume' },
            priceScaleId: 'volume',
            lastValueVisible: false,
            priceLineVisible: false,
            scaleMargins: { top: 0.83, bottom: 0 },
        };
    }

    function mapVolumeBars(candles) {
        return (candles || [])
            .filter((c) => Number.isFinite(Number(c.time)) && Number.isFinite(Number(c.volume)))
            .map((c) => ({
                time: Number(c.time),
                value: Math.max(0, Number(c.volume || 0)),
                color: Number(c.close) >= Number(c.open) ? PALETTE.volUp : PALETTE.volDown,
            }));
    }

    function isProtectiveOrderLike(order) {
        if (!order) return false;
        const typ = String(order.orderType || order.type || '').toUpperCase();
        return Boolean(order.closePosition) || typ.includes('STOP') || typ.includes('TAKE_PROFIT_MARKET');
    }

    /**
     * 挂载统一交易图表叠加控制器
     */
    function attachOverlay(options = {}) {
        const {
            chart,
            series,
            container,
            formatPrice = defaultFormatPrice,
            formatQty = defaultFormatQty,
            showOhlcHud = true,
            onManagePosition = null,
            onCancelOrder = null,
            onSelectTrade = null,
            onDirectDragProtection = null,
            onQuickOpen = null,
            timeframes = null,
            getTimeframe = null,
            getSymbol = null,
            onSelectTimeframe = null,
            onRefresh = null,
            enableIndicators = false,
            indicators = null,
            getIndicator = null,
            onSelectIndicator = null,
            getVolumeProfileEnabled = null,
            onToggleVolumeProfile = null,
        } = options;
        if (!chart || !series || !container) return null;

        const host = container.parentElement || container;
        host.classList.add('tck-host');

        const tfList = Array.isArray(timeframes)
            ? timeframes.map((v) => String(v || '').trim()).filter(Boolean)
            : [];
        const defaultIndicators = [
            { value: '', label: '指标：关' },
            { value: 'ma', label: 'MA20 均线' },
            { value: 'boll', label: '布林带 (20,2)' },
        ];
        const indicatorList = Array.isArray(indicators) && indicators.length
            ? indicators
            : (enableIndicators || typeof onSelectIndicator === 'function' ? defaultIndicators : []);

        // 创建最大化专属顶部控制条（仅最大化时显示：合约徽标 + 周期切换 + 指标切换 + 刷新 / 开仓 / 退出最大化）
        let maxTopbarEl = host.querySelector(':scope > .tck-max-topbar');
        if (!maxTopbarEl) {
            maxTopbarEl = document.createElement('div');
            maxTopbarEl.className = 'tck-max-topbar';
            maxTopbarEl.hidden = true;
            host.insertBefore(maxTopbarEl, host.firstChild);
        }
        maxTopbarEl.innerHTML = `
            <div class="tck-max-topbar-left">
                <span class="tck-max-symbol" data-tck-max-symbol="1" hidden></span>
                ${tfList.length ? `
                <div class="tck-max-tf-group" role="group" aria-label="${esc(t('K线周期'))}">
                    ${tfList.map((tf) => `<button type="button" class="tck-max-tf-btn" data-tck-tf="${esc(tf)}" aria-pressed="false">${esc(tf)}</button>`).join('')}
                </div>` : ''}
                ${indicatorList.length ? `
                <select class="tck-max-indicator-select" data-tck-indicator="1" aria-label="${esc(t('K线参考指标'))}">
                    ${indicatorList.map((opt) => `<option value="${esc(opt.value)}">${esc(t(opt.label))}</option>`).join('')}
                </select>` : ''}
            </div>
            <div class="tck-max-topbar-right">
                ${typeof onToggleVolumeProfile === 'function' ? `
                <button type="button" class="tck-tool-btn tck-vp-btn" data-tck-vp-toggle="1" aria-pressed="false" title="${esc(t('叠加成交量分布 POC / VAH / VAL 价值区参考线'))}" aria-label="${esc(t('VP 价值区'))}">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <line x1="4" y1="4" x2="4" y2="20"></line>
                        <rect x="6" y="5" width="7" height="3" rx="0.8" fill="currentColor" fill-opacity="0.35"></rect>
                        <rect x="6" y="10.5" width="13" height="3" rx="0.8" fill="currentColor"></rect>
                        <rect x="6" y="16" width="9" height="3" rx="0.8" fill="currentColor" fill-opacity="0.35"></rect>
                    </svg>
                </button>` : ''}
                ${typeof onRefresh === 'function' ? `
                <button type="button" class="tck-tool-btn tck-max-refresh-btn" data-tck-refresh="1" title="${esc(t('刷新'))}" aria-label="${esc(t('刷新'))}">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polyline points="23 4 23 10 17 10"></polyline>
                        <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                    </svg>
                </button>` : ''}
                ${typeof onQuickOpen === 'function' ? `
                <button type="button" class="tck-tool-btn is-open-trade" data-tck-quick-open="1" title="${esc(t('手动开仓 / 图上画线开单'))}">
                    <span class="tck-open-plus" aria-hidden="true">+</span>
                    <span class="tck-open-label">${esc(t('开仓'))}</span>
                </button>` : ''}
                <button type="button" class="tck-tool-btn is-active tck-max-exit-btn" data-tck-maximize="1" aria-pressed="true" title="${esc(t('退出最大化 (ESC)'))}">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polyline points="4 14 10 14 10 20"></polyline>
                        <polyline points="20 10 14 10 14 4"></polyline>
                        <line x1="14" y1="10" x2="21" y2="3"></line>
                        <line x1="3" y1="21" x2="10" y2="14"></line>
                    </svg>
                    <span class="tck-max-exit-label">${esc(t('退出最大化'))}</span>
                </button>
            </div>
        `;

        // 创建唯一叠加根层
        let root = host.querySelector(':scope > .tck-overlay-root');
        if (!root) {
            root = document.createElement('div');
            root.className = 'tck-overlay-root';
            host.appendChild(root);
        }
        root.innerHTML = `
            <div class="tck-ohlc-hud" ${showOhlcHud ? '' : 'hidden'}></div>
            <div class="tck-toolbar">
                ${typeof onToggleVolumeProfile === 'function' ? `
                <button type="button" class="tck-tool-btn tck-vp-btn" data-tck-vp-toggle="1" aria-pressed="false" title="${esc(t('叠加成交量分布 POC / VAH / VAL 价值区参考线'))}" aria-label="${esc(t('VP 价值区'))}">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <line x1="4" y1="4" x2="4" y2="20"></line>
                        <rect x="6" y="5" width="7" height="3" rx="0.8" fill="currentColor" fill-opacity="0.35"></rect>
                        <rect x="6" y="10.5" width="13" height="3" rx="0.8" fill="currentColor"></rect>
                        <rect x="6" y="16" width="9" height="3" rx="0.8" fill="currentColor" fill-opacity="0.35"></rect>
                    </svg>
                </button>` : ''}
                ${typeof onQuickOpen === 'function' ? `
                <button type="button" class="tck-tool-btn is-open-trade" data-tck-quick-open="1" title="${esc(t('手动开仓 / 图上画线开单'))}">
                    <span class="tck-open-plus" aria-hidden="true">+</span>
                    <span class="tck-open-label">${esc(t('开仓'))}</span>
                </button>` : ''}
                <button type="button" class="tck-tool-btn" data-tck-maximize="1" aria-pressed="false" title="${esc(t('最大化查看图表'))}">
                    <svg class="tck-icon-expand" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polyline points="15 3 21 3 21 9"></polyline>
                        <polyline points="9 21 3 21 3 15"></polyline>
                        <line x1="21" y1="3" x2="14" y2="10"></line>
                        <line x1="3" y1="21" x2="10" y2="14"></line>
                    </svg>
                    <svg class="tck-icon-compress" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden>
                        <polyline points="4 14 10 14 10 20"></polyline>
                        <polyline points="20 10 14 10 14 4"></polyline>
                        <line x1="14" y1="10" x2="21" y2="3"></line>
                        <line x1="3" y1="21" x2="10" y2="14"></line>
                    </svg>
                    <span class="tck-max-label" hidden>${esc(t('退出最大化'))}</span>
                </button>
            </div>
            <div class="tck-plan-zones-layer"></div>
            <div class="tck-trades-layer"></div>
            <div class="tck-lines-layer"></div>
            <div class="tck-magnet-dot" hidden></div>
            <div class="tck-drag-callout" hidden></div>
            <div class="tck-offscreen-dock is-top"></div>
            <div class="tck-offscreen-dock is-bottom"></div>
            <div class="tck-trade-popover" hidden></div>
        `;

        const hudEl = root.querySelector('.tck-ohlc-hud');
        const vpBtn = root.querySelector('[data-tck-vp-toggle="1"]');
        const quickOpenBtn = root.querySelector('[data-tck-quick-open="1"]');
        const maxBtn = root.querySelector('[data-tck-maximize="1"]');
        const planZonesLayer = root.querySelector('.tck-plan-zones-layer');
        const tradesLayer = root.querySelector('.tck-trades-layer');
        const linesLayer = root.querySelector('.tck-lines-layer');
        const magnetDotEl = root.querySelector('.tck-magnet-dot');
        const dragCalloutEl = root.querySelector('.tck-drag-callout');
        const topDock = root.querySelector('.tck-offscreen-dock.is-top');
        const bottomDock = root.querySelector('.tck-offscreen-dock.is-bottom');
        const popoverEl = root.querySelector('.tck-trade-popover');

        let candles = [];
        let hoverCandle = null;
        let position = null;
        let orders = [];
        let trades = [];
        let tradesVisible = true;
        let activeTradeId = null;
        let previewSpec = null;
        let orderPlan = null;
        let priceLines = new Map();
        let pickCallback = null;
        let pickHoverCallback = null;
        let pickOptions = { keepOpen: false, magnet: false, onDragPreview: null, onDragPreviewEnd: null };
        let domPickDownHandler = null;
        let domPickUpHandler = null;
        let domPickClickGuard = null;
        let ptrDownMeta = null;
        let suppressNextClick = false;
        let lineDragState = null;
        let rafId = 0;
        let dragging = false;
        let lastPlotHeight = 0;
        let lastHudHeight = 0;
        let maximized = false;
        let portalPlaceholder = null;
        let maxBackdrop = null;
        let metaSymbol = '';
        let metaTimeframe = '';
        let builtInIndicatorMode = '';
        let builtInIndicatorSeries = [];

        function rebuildBuiltInIndicator() {
            if (typeof onSelectIndicator === 'function' || !builtInIndicatorSeries.length) return;
            const list = candles || [];
            const data = builtInIndicatorSeries.map(() => []);
            for (let end = 19; end < list.length; end++) {
                let mean = 0;
                let sq = 0;
                for (let i = end - 19; i <= end; i++) {
                    const close = Number(list[i]?.close);
                    if (!Number.isFinite(close)) continue;
                    const d = close - mean;
                    mean += d / (i - end + 20);
                    if (builtInIndicatorSeries.length === 3) sq += d * (close - mean);
                }
                const ts = Number(list[end].time);
                if (builtInIndicatorSeries.length === 1) {
                    data[0].push({ time: ts, value: mean });
                } else {
                    const spread = 2 * Math.sqrt(Math.max(0, sq / 20));
                    data[0].push({ time: ts, value: mean });
                    data[1].push({ time: ts, value: mean + spread });
                    data[2].push({ time: ts, value: mean - spread });
                }
            }
            builtInIndicatorSeries.forEach((line, i) => {
                try { line.setData(data[i]); } catch {}
            });
        }

        function applyBuiltInIndicator(mode) {
            builtInIndicatorMode = String(mode || '');
            for (const line of builtInIndicatorSeries) {
                try { chart.removeSeries(line); } catch {}
            }
            builtInIndicatorSeries = [];
            if (typeof onSelectIndicator === 'function') return;
            const colors = builtInIndicatorMode === 'ma'
                ? ['#f2c864']
                : builtInIndicatorMode === 'boll'
                    ? ['#f2c864', '#83b9ed', '#83b9ed']
                    : [];
            builtInIndicatorSeries = colors.map((color) => chart.addLineSeries({
                color,
                lineWidth: 1,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
                priceFormat: { type: 'custom', minMove: 0.0000000001, formatter: (p) => formatPrice(p) },
            }));
            rebuildBuiltInIndicator();
        }

        function syncMaxTopbar() {
            if (!maxTopbarEl) return;
            maxTopbarEl.hidden = !maximized;
            const symText = String(metaSymbol || (typeof getSymbol === 'function' ? getSymbol() : '') || '').trim();
            const symEl = maxTopbarEl.querySelector('[data-tck-max-symbol="1"]');
            if (symEl) {
                symEl.textContent = symText;
                symEl.hidden = !symText;
            }
            const curTf = String(metaTimeframe || (typeof getTimeframe === 'function' ? getTimeframe() : '') || '').trim();
            maxTopbarEl.querySelectorAll('[data-tck-tf]').forEach((btn) => {
                const active = Boolean(curTf) && btn.dataset.tckTf === curTf;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
                if (active && maximized && typeof btn.scrollIntoView === 'function') {
                    try { btn.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch {}
                }
            });
            const indSel = maxTopbarEl.querySelector('[data-tck-indicator="1"]');
            if (indSel) {
                const curInd = String(
                    typeof getIndicator === 'function' ? getIndicator() : builtInIndicatorMode,
                );
                indSel.setAttribute('aria-label', t('K线参考指标'));
                Array.from(indSel.options).forEach((opt, idx) => {
                    const spec = indicatorList[idx];
                    if (spec) opt.textContent = t(spec.label);
                });
                indSel.value = curInd;
                indSel.classList.toggle('is-active', Boolean(curInd));
            }
            const tfGroup = maxTopbarEl.querySelector('.tck-max-tf-group');
            if (tfGroup) tfGroup.setAttribute('aria-label', t('K线周期'));
            const refreshBtn = maxTopbarEl.querySelector('[data-tck-refresh="1"]');
            if (refreshBtn) {
                refreshBtn.title = t('刷新');
                refreshBtn.setAttribute('aria-label', t('刷新'));
            }
            const topOpenBtn = maxTopbarEl.querySelector('[data-tck-quick-open="1"]');
            if (topOpenBtn) {
                topOpenBtn.title = t('手动开仓 / 图上画线开单');
                const lbl = topOpenBtn.querySelector('.tck-open-label');
                if (lbl) lbl.textContent = t('开仓');
            }
            const topExitBtn = maxTopbarEl.querySelector('[data-tck-maximize="1"]');
            if (topExitBtn) {
                topExitBtn.title = t('退出最大化 (ESC)');
                topExitBtn.setAttribute('aria-label', t('退出最大化 (ESC)'));
                const lbl = topExitBtn.querySelector('.tck-max-exit-label');
                if (lbl) lbl.textContent = t('退出最大化');
            }
        }

        function syncVpButtons() {
            const active = typeof getVolumeProfileEnabled === 'function' ? Boolean(getVolumeProfileEnabled()) : false;
            const titleText = t('叠加成交量分布 POC / VAH / VAL 价值区参考线');
            const labelText = t('VP 价值区');
            [vpBtn, maxTopbarEl.querySelector('[data-tck-vp-toggle="1"]')].forEach((btn) => {
                if (!btn) return;
                btn.classList.toggle('is-active', active);
                btn.setAttribute('aria-pressed', String(active));
                btn.title = titleText;
                btn.setAttribute('aria-label', labelText);
            });
        }

        function syncMaximizeButton() {
            if (!maxBtn) return;
            maxBtn.classList.toggle('is-active', maximized);
            maxBtn.setAttribute('aria-pressed', String(maximized));
            maxBtn.title = maximized ? t('退出最大化 (ESC)') : t('最大化查看图表');
            maxBtn.setAttribute('aria-label', maxBtn.title);
            const iconExpand = maxBtn.querySelector('.tck-icon-expand');
            const iconCompress = maxBtn.querySelector('.tck-icon-compress');
            const labelEl = maxBtn.querySelector('.tck-max-label');
            if (iconExpand) iconExpand.hidden = maximized;
            if (iconCompress) iconCompress.hidden = !maximized;
            if (labelEl) {
                labelEl.hidden = !maximized;
                labelEl.textContent = t('退出最大化');
            }
            if (quickOpenBtn) {
                quickOpenBtn.title = t('手动开仓 / 图上画线开单');
                const openLbl = quickOpenBtn.querySelector('.tck-open-label');
                if (openLbl) openLbl.textContent = t('开仓');
            }
            syncMaxTopbar();
            syncVpButtons();
        }

        function applyChartResizeNow() {
            try {
                const w = container.clientWidth;
                const h = container.clientHeight;
                if (w > 20 && h > 20) {
                    chart.applyOptions({ width: w, height: h });
                }
            } catch {}
            scheduleRender();
        }

        function setMaximized(next) {
            const want = Boolean(next);
            if (want === maximized) return;
            maximized = want;
            if (maximized) {
                if (!portalPlaceholder && host.parentNode && host.parentNode !== document.body) {
                    portalPlaceholder = document.createComment('tck-maximized-slot');
                    host.parentNode.insertBefore(portalPlaceholder, host);
                    maxBackdrop = document.createElement('div');
                    maxBackdrop.className = 'tck-max-backdrop';
                    maxBackdrop.addEventListener('click', () => setMaximized(false));
                    document.body.appendChild(maxBackdrop);
                    document.body.appendChild(host);
                }
                host.classList.add('tck-is-maximized');
                document.body.classList.add('tck-chart-maximized-open');
            } else {
                host.classList.remove('tck-is-maximized');
                document.body.classList.remove('tck-chart-maximized-open');
                if (maxBackdrop) {
                    maxBackdrop.remove();
                    maxBackdrop = null;
                }
                if (portalPlaceholder && portalPlaceholder.parentNode) {
                    portalPlaceholder.parentNode.insertBefore(host, portalPlaceholder);
                    portalPlaceholder.remove();
                    portalPlaceholder = null;
                }
            }
            syncMaximizeButton();
            requestAnimationFrame(() => {
                applyChartResizeNow();
                window.dispatchEvent(new Event('resize'));
                requestAnimationFrame(() => {
                    applyChartResizeNow();
                });
            });
        }

        const onMaxTopbarClick = (ev) => {
            const tfBtn = ev.target.closest('[data-tck-tf]');
            if (tfBtn) {
                ev.stopPropagation();
                const tf = tfBtn.dataset.tckTf;
                if (tf) {
                    metaTimeframe = tf;
                    syncMaxTopbar();
                    if (typeof onSelectTimeframe === 'function') onSelectTimeframe(tf);
                }
                return;
            }
            const vpToggle = ev.target.closest('[data-tck-vp-toggle="1"]');
            if (vpToggle && typeof onToggleVolumeProfile === 'function') {
                ev.stopPropagation();
                onToggleVolumeProfile();
                syncVpButtons();
                return;
            }
            const refreshBtn = ev.target.closest('[data-tck-refresh="1"]');
            if (refreshBtn && typeof onRefresh === 'function') {
                ev.stopPropagation();
                onRefresh();
                return;
            }
            const openBtn = ev.target.closest('[data-tck-quick-open="1"]');
            if (openBtn && typeof onQuickOpen === 'function') {
                ev.stopPropagation();
                const latestClose = candles.length ? Number(candles[candles.length - 1].close) : 0;
                onQuickOpen({ position, latestPrice: latestClose });
                return;
            }
            const maxToggle = ev.target.closest('[data-tck-maximize="1"]');
            if (maxToggle) {
                ev.stopPropagation();
                setMaximized(!maximized);
            }
        };
        maxTopbarEl.addEventListener('click', onMaxTopbarClick);
        const onMaxTopbarChange = (ev) => {
            const indSel = ev.target.closest('[data-tck-indicator="1"]');
            if (!indSel) return;
            ev.stopPropagation();
            const mode = String(indSel.value || '');
            if (typeof onSelectIndicator === 'function') {
                onSelectIndicator(mode);
            } else {
                applyBuiltInIndicator(mode);
            }
            syncMaxTopbar();
            syncVpButtons();
        };
        maxTopbarEl.addEventListener('change', onMaxTopbarChange);

        const onLocaleChange = () => {
            syncMaximizeButton();
            scheduleRender();
        };
        document.addEventListener('quant:locale', onLocaleChange);

        const onEscKeydown = (ev) => {
            if (ev.key === 'Escape' && maximized) {
                ev.preventDefault();
                setMaximized(false);
            }
        };
        window.addEventListener('keydown', onEscKeydown);
        syncMaximizeButton();

        const scheduleRender = () => {
            if (rafId) return;
            rafId = requestAnimationFrame(() => {
                rafId = 0;
                renderAllOverlays();
            });
        };

        function isChartWriteLocked() {
            return document.body.hasAttribute('data-auth-locked') || document.body.hasAttribute('data-readonly-mode');
        }

        function setChartInteractionsEnabled(enabled) {
            try {
                chart.applyOptions({
                    handleScroll: Boolean(enabled),
                    handleScale: Boolean(enabled),
                });
            } catch {}
        }

        function hideMagnetDot() {
            if (magnetDotEl) magnetDotEl.hidden = true;
        }

        function showMagnetDot(x, y, label) {
            if (!magnetDotEl) return;
            const { left, top, plotW, plotH } = getPlotMetrics();
            const clampedX = Math.max(8, Math.min(plotW - 8, Number.isFinite(x) ? x : plotW - 18));
            const clampedY = Math.max(8, Math.min(plotH - 8, y));
            magnetDotEl.style.left = `${(left + clampedX).toFixed(1)}px`;
            magnetDotEl.style.top = `${(top + clampedY).toFixed(1)}px`;
            magnetDotEl.dataset.label = label || '';
            magnetDotEl.hidden = false;
        }

        function hideDragCallout() {
            if (dragCalloutEl) dragCalloutEl.hidden = true;
        }

        function showDragCallout({ y, kind, price, snapped, isTouch }) {
            if (!dragCalloutEl) return;
            const { left, top, plotW, plotH } = getPlotMetrics();
            const latestClose = candles.length ? Number(candles[candles.length - 1].close) : 0;
            const mark = latestClose > 0
                ? latestClose
                : Number(position?.currentPrice || position?.markPrice || position?.entryPrice || 0);
            const dist = mark > 0 ? ((price - mark) / mark) * 100 : null;
            const titleMap = {
                sl: t('止损'),
                'preview-sl': t('止损'),
                tp: t('止盈'),
                'preview-tp': t('止盈'),
                'preview-limit': previewSpec?.limitLabel || t('限价'),
                'plan-entry': t('计划入场'),
                'plan-sl': t('计划止损'),
                'plan-tp': t('计划止盈'),
            };
            const snapHtml = snapped ? `<span class="tck-callout-snap">${esc(snapped.label)}</span>` : '';
            const distText = dist !== null ? ` (${dist >= 0 ? '+' : ''}${dist.toFixed(2)}%)` : '';
            dragCalloutEl.innerHTML = `
                <span class="tck-callout-kind">${esc(titleMap[kind] || t('价格'))}</span>
                <strong class="tck-callout-price">$${esc(formatPrice(price))}</strong>
                <span class="tck-callout-dist">${esc(distText)}</span>
                ${snapHtml}
            `;
            const isSlCls = kind === 'sl' || kind === 'preview-sl' || kind === 'plan-sl';
            const isTpCls = kind === 'tp' || kind === 'preview-tp' || kind === 'plan-tp';
            dragCalloutEl.className = `tck-drag-callout ${isSlCls ? 'is-sl' : (isTpCls ? 'is-tp' : 'is-limit')}`;
            dragCalloutEl.hidden = false;
            const offsetY = isTouch ? -42 : -24;
            const clampedY = Math.max(14, Math.min(plotH - 28, y + offsetY));
            dragCalloutEl.style.left = `${(left + Math.min(plotW - 18, Math.max(120, plotW * 0.5))).toFixed(1)}px`;
            dragCalloutEl.style.top = `${(top + clampedY).toFixed(1)}px`;
        }

        /**
         * 将画布内 Y 坐标解析为价格，并在磁吸开启时自动吸附附近 K 线的高低点
         */
        function resolvePriceAtPoint(y, x, magnetEnabled) {
            if (!series.coordinateToPrice) return { price: NaN, snapped: null };
            const rawPrice = series.coordinateToPrice(y);
            if (!Number.isFinite(rawPrice) || rawPrice <= 0) return { price: NaN, snapped: null };
            if (!magnetEnabled || !candles.length) {
                return { price: rawPrice, snapped: null };
            }

            const ts = chart.timeScale();
            const SNAP_RADIUS_PX = 12;
            const nearbyCandles = [];
            if (Number.isFinite(x) && x >= 0) {
                const { plotW } = getPlotMetrics();
                let bestIdx = -1;
                let bestDx = Infinity;
                for (let i = 0; i < candles.length; i++) {
                    const cx = ts.timeToCoordinate(Number(candles[i].time));
                    if (cx === null || cx < -20 || cx > plotW + 20) continue;
                    const dx = Math.abs(cx - x);
                    if (dx < bestDx) {
                        bestDx = dx;
                        bestIdx = i;
                    }
                }
                if (bestIdx >= 0 && bestDx <= 42) {
                    for (let j = Math.max(0, bestIdx - 1); j <= Math.min(candles.length - 1, bestIdx + 1); j++) {
                        nearbyCandles.push(candles[j]);
                    }
                }
            }

            // 如果用户是在最左侧按住胶囊拖动，则对当前可见窗口内所有 K 线的高低点进行磁吸
            let candidates = nearbyCandles;
            if (!candidates.length) {
                const range = ts.getVisibleLogicalRange?.();
                const from = range ? Math.max(0, Math.floor(range.from)) : Math.max(0, candles.length - 80);
                const to = range ? Math.min(candles.length - 1, Math.ceil(range.to)) : candles.length - 1;
                for (let i = from; i <= to; i++) {
                    if (candles[i]) candidates.push(candles[i]);
                }
            }

            let bestSnap = null;
            for (const c of candidates) {
                const cx = ts.timeToCoordinate(Number(c.time));
                const levels = nearbyCandles.length
                    ? [
                        { kind: 'high', label: t('吸 K线高'), price: Number(c.high), pri: 0 },
                        { kind: 'low', label: t('吸 K线低'), price: Number(c.low), pri: 0 },
                        { kind: 'close', label: t('吸 收盘'), price: Number(c.close), pri: 1 },
                        { kind: 'open', label: t('吸 开盘'), price: Number(c.open), pri: 2 },
                    ]
                    : [
                        { kind: 'high', label: t('吸 K线高'), price: Number(c.high), pri: 0 },
                        { kind: 'low', label: t('吸 K线低'), price: Number(c.low), pri: 0 },
                    ];
                for (const lv of levels) {
                    if (!Number.isFinite(lv.price) || lv.price <= 0) continue;
                    const ly = series.priceToCoordinate(lv.price);
                    if (ly === null || !Number.isFinite(ly)) continue;
                    const dy = Math.abs(ly - y);
                    if (dy > SNAP_RADIUS_PX) continue;
                    const score = dy + lv.pri * 1.5;
                    if (!bestSnap || score < bestSnap.score) {
                        bestSnap = { ...lv, y: ly, x: cx, score };
                    }
                }
            }
            if (bestSnap) {
                return {
                    price: bestSnap.price,
                    snapped: {
                        kind: bestSnap.kind,
                        label: bestSnap.label,
                        y: bestSnap.y,
                        x: bestSnap.x,
                    },
                };
            }
            return { price: rawPrice, snapped: null };
        }

        function getPlotMetrics() {
            const timeScale = chart.timeScale();
            const paneSize = typeof chart.paneSize === 'function' ? chart.paneSize() : null;
            const tsW = typeof timeScale.width === 'function' ? timeScale.width() : 0;
            const tsH = typeof timeScale.height === 'function' ? timeScale.height() : 26;
            const plotW = tsW > 0 ? tsW : (paneSize?.width > 0 ? paneSize.width : Math.max(0, container.clientWidth - 68));
            const plotH = paneSize?.height > 0 ? paneSize.height : Math.max(0, container.clientHeight - tsH);
            const left = Math.max(0, (container.offsetLeft || 0) - (root.offsetLeft || 0));
            const top = Math.max(0, (container.offsetTop || 0) - (root.offsetTop || 0));
            return { left, top, plotW, plotH };
        }

        // ---- 1. 左上角浮动 OHLCV HUD ----
        function renderHud() {
            if (!hudEl || !showOhlcHud) return;
            const c = hoverCandle || (candles.length ? candles[candles.length - 1] : null);
            if (!c) {
                hudEl.hidden = true;
                return;
            }
            hudEl.hidden = false;
            const open = Number(c.open);
            const high = Number(c.high);
            const low = Number(c.low);
            const close = Number(c.close);
            const up = close >= open;
            const cls = up ? 'is-up' : 'is-down';
            const chgPct = open > 0 ? ((close - open) / open) * 100 : 0;
            const volStr = formatCompactVol(c.volume);
            const timeStr = hoverCandle ? formatBeijingFullTime(c.time) : '';
            hudEl.innerHTML = `
                ${timeStr ? `<span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(timeStr)}</span></span>` : ''}
                <span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(t('开'))}</span><span class="tck-ohlc-v ${cls}">${esc(formatPrice(open))}</span></span>
                <span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(t('高'))}</span><span class="tck-ohlc-v ${cls}">${esc(formatPrice(high))}</span></span>
                <span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(t('低'))}</span><span class="tck-ohlc-v ${cls}">${esc(formatPrice(low))}</span></span>
                <span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(t('收'))}</span><span class="tck-ohlc-v ${cls}">${esc(formatPrice(close))}</span></span>
                <span class="tck-ohlc-item"><span class="tck-ohlc-v ${cls}">${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%</span></span>
                ${volStr ? `<span class="tck-ohlc-item"><span class="tck-ohlc-k">${esc(t('量'))}</span><span class="tck-ohlc-v">${esc(volStr)}</span></span>` : ''}
            `;
            const nextHudH = hudEl.offsetHeight || 0;
            if (nextHudH !== lastHudHeight) {
                lastHudHeight = nextHudH;
                scheduleRender();
            }
        }

        // ---- 2. 原生价格线同步（右轴仅显示干净价格，标签交给左侧交互胶囊防重影） ----
        function syncPriceLines() {
            const desired = new Map();
            const LStyle = window.LightweightCharts?.LineStyle || { Solid: 0, Dotted: 1, Dashed: 2, LargeDashed: 3 };

            if (position) {
                const isLong = String(position.side || 'long').toLowerCase() === 'long';
                const entry = Number(position.entryPrice);
                const sl = Number(position.stopLoss);
                const tp = Number(position.profitTarget ?? position.takeProfit);
                if (Number.isFinite(entry) && entry > 0) {
                    desired.set('pos:entry', {
                        price: entry,
                        color: isLong ? PALETTE.entryLong : PALETTE.entryShort,
                        lineWidth: 1,
                        lineStyle: LStyle.Solid,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(sl) && sl > 0) {
                    desired.set('pos:sl', {
                        price: sl,
                        color: PALETTE.sl,
                        lineWidth: 1,
                        lineStyle: LStyle.Dashed,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(tp) && tp > 0) {
                    desired.set('pos:tp', {
                        price: tp,
                        color: PALETTE.tp,
                        lineWidth: 1,
                        lineStyle: LStyle.Dashed,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
            }

            // 活动普通挂单线（自动过滤已被持仓止损/止盈线覆盖的保护单，彻底消除双标签重影）
            const visibleOrders = getDedupedOrders();
            for (const o of visibleOrders) {
                const rawPx = Number(o.limitPrice ?? o.price ?? o.stopPrice);
                if (!Number.isFinite(rawPx) || rawPx <= 0) continue;
                const key = `ord:${o.id || rawPx}`;
                desired.set(key, {
                    price: rawPx,
                    color: o.reduceOnly ? PALETTE.orderReduce : PALETTE.order,
                    lineWidth: 1,
                    lineStyle: LStyle.LargeDashed,
                    axisLabelVisible: true,
                    title: '',
                });
            }

            // 抽屉实时预览虚线
            if (previewSpec) {
                const pSl = Number(previewSpec.stopLoss);
                const pTp = Number(previewSpec.takeProfit);
                const pLim = Number(previewSpec.limitPrice);
                const activeTarget = previewSpec.activeTarget || null;
                if (Number.isFinite(pSl) && pSl > 0) {
                    desired.set('prev:sl', {
                        price: pSl,
                        color: PALETTE.previewSl,
                        lineWidth: activeTarget === 'sl' ? 2 : 1,
                        lineStyle: activeTarget === 'sl' ? LStyle.Dashed : LStyle.Dotted,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(pTp) && pTp > 0) {
                    desired.set('prev:tp', {
                        price: pTp,
                        color: PALETTE.previewTp,
                        lineWidth: activeTarget === 'tp' ? 2 : 1,
                        lineStyle: activeTarget === 'tp' ? LStyle.Dashed : LStyle.Dotted,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(pLim) && pLim > 0) {
                    desired.set('prev:limit', {
                        price: pLim,
                        color: PALETTE.previewLimit,
                        lineWidth: 2,
                        lineStyle: LStyle.Dashed,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
            }

            // 手动开仓三线计划（入场 / 止损 / 止盈）；方向未显式选定时不画计划线
            if (orderPlan && (String(orderPlan.side || '').toLowerCase() === 'long' || String(orderPlan.side || '').toLowerCase() === 'short')) {
                const isLong = String(orderPlan.side).toLowerCase() === 'long';
                const pEntry = Number(orderPlan.entryPrice);
                const pSl = Number(orderPlan.stopLoss);
                const pTp = Number(orderPlan.takeProfit);
                if (Number.isFinite(pEntry) && pEntry > 0) {
                    desired.set('plan:entry', {
                        price: pEntry,
                        color: isLong ? PALETTE.entryLong : PALETTE.entryShort,
                        lineWidth: 2,
                        lineStyle: orderPlan.executionType === 'limit' ? LStyle.Dashed : LStyle.Solid,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(pSl) && pSl > 0) {
                    desired.set('plan:sl', {
                        price: pSl,
                        color: PALETTE.sl,
                        lineWidth: 2,
                        lineStyle: LStyle.Dashed,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
                if (Number.isFinite(pTp) && pTp > 0) {
                    desired.set('plan:tp', {
                        price: pTp,
                        color: PALETTE.tp,
                        lineWidth: 2,
                        lineStyle: LStyle.Dashed,
                        axisLabelVisible: true,
                        title: '',
                    });
                }
            }

            // Diff 更新，避免每次全删闪烁
            for (const [key, item] of [...priceLines.entries()]) {
                if (!desired.has(key)) {
                    try { series.removePriceLine(item.line); } catch {}
                    priceLines.delete(key);
                }
            }
            for (const [key, opts] of desired.entries()) {
                const prev = priceLines.get(key);
                if (!prev) {
                    try {
                        const line = series.createPriceLine(opts);
                        priceLines.set(key, { line, opts });
                    } catch {}
                } else if (prev.opts.price !== opts.price || prev.opts.color !== opts.color || prev.opts.lineStyle !== opts.lineStyle) {
                    try {
                        prev.line.applyOptions(opts);
                        prev.opts = opts;
                    } catch {}
                }
            }
        }

        function getDedupedOrders() {
            if (!Array.isArray(orders) || !orders.length) return [];
            const posSl = Number(position?.stopLoss || 0);
            const posTp = Number(position?.profitTarget ?? position?.takeProfit ?? 0);
            return orders.filter((o) => {
                if (isProtectiveOrderLike(o)) {
                    // 已有持仓止损/止盈线展示，避免原生保护单在同一价位叠画重影
                    const px = Number(o.stopPrice || o.price || 0);
                    if (position && (posSl > 0 || posTp > 0)) return false;
                    if (!(px > 0)) return false;
                }
                return true;
            });
        }

        // ---- 3. 左侧交互式仓位/挂单胶囊 + 越界吸附条 ----
        function renderLinePills() {
            if (!linesLayer || !topDock || !bottomDock) return;
            const { left, top, plotW, plotH } = getPlotMetrics();
            if (plotW <= 20 || plotH <= 20) {
                linesLayer.innerHTML = '';
                topDock.innerHTML = '';
                bottomDock.innerHTML = '';
                return;
            }
            lastPlotHeight = plotH;
            linesLayer.style.left = `${left}px`;
            linesLayer.style.top = `${top}px`;
            linesLayer.style.width = `${plotW}px`;
            linesLayer.style.height = `${plotH}px`;

            const latestClose = candles.length ? Number(candles[candles.length - 1].close) : 0;
            const markPrice = latestClose > 0
                ? latestClose
                : Number(position?.currentPrice || position?.markPrice || position?.entryPrice || 0);
            const visiblePills = [];
            const offTop = [];
            const offBottom = [];

            const classifyItem = (item) => {
                const y = series.priceToCoordinate(item.price);
                if (y === null || !Number.isFinite(y)) {
                    if (markPrice > 0) {
                        if (item.price > markPrice) offTop.push(item);
                        else offBottom.push(item);
                    }
                    return;
                }
                if (y < 26) {
                    offTop.push(item);
                } else if (y > plotH - 18) {
                    offBottom.push(item);
                } else {
                    visiblePills.push({ ...item, y });
                }
            };

            if (position) {
                const isLong = String(position.side || 'long').toLowerCase() === 'long';
                const dir = isLong ? 1 : -1;
                const entry = Number(position.entryPrice);
                const qty = Math.abs(Number(position.quantity || 0));
                const lev = Math.max(1, Number(position.leverage || 1));
                const sl = Number(position.stopLoss);
                const tp = Number(position.profitTarget ?? position.takeProfit);
                const pnl = (latestClose > 0 && entry > 0 && qty > 0)
                    ? (latestClose - entry) * qty * dir
                    : (Number.isFinite(Number(position.unrealizedPnl))
                        ? Number(position.unrealizedPnl)
                        : (markPrice > 0 && entry > 0 ? (markPrice - entry) * qty * dir : 0));
                const margin = Number(position.openValue ?? position.marginUsdt ?? ((qty * entry) / lev));
                const roe = margin > 0 ? (pnl / margin) * 100 : 0;
                const pnlCls = pnl >= 0 ? 'is-up' : 'is-down';
                const sideLabel = isLong ? t('多') : t('空');

                if (Number.isFinite(entry) && entry > 0) {
                    classifyItem({
                        kind: 'entry',
                        priority: 1,
                        price: entry,
                        cls: isLong ? 'is-entry-long' : 'is-entry-short',
                        chipCls: 'is-entry',
                        shortText: `${sideLabel} ${lev}x $${formatPrice(entry)}`,
                        html: `
                            <span class="tck-pill-badge ${isLong ? 'is-long' : 'is-short'}">${esc(sideLabel)} ${esc(lev)}x</span>
                            <span>${esc(formatQty(qty))}</span>
                            <span class="tck-pill-pnl ${pnlCls}">${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)} (${roe >= 0 ? '+' : ''}${roe.toFixed(1)}%)</span>
                            ${typeof onManagePosition === 'function' ? `<button type="button" class="tck-pill-btn" data-tck-manage="1">${esc(t('管理'))}</button>` : ''}
                        `,
                    });
                }

                if (Number.isFinite(sl) && sl > 0) {
                    const riskUsdt = entry > 0 ? Math.abs(entry - sl) * qty : 0;
                    const slPctFromEntry = entry > 0 ? ((sl - entry) * dir / entry) * 100 : 0;
                    const isProfitLock = slPctFromEntry > 0;
                    const distFromMark = markPrice > 0 ? ((sl - markPrice) / markPrice) * 100 : 0;
                    const hasNativeSl = Boolean(position.nativeStopOrderId);
                    const amountText = isProfitLock
                        ? `+$${riskUsdt.toFixed(2)}`
                        : `-$${riskUsdt.toFixed(2)}`;
                    const canDragSl = typeof onDirectDragProtection === 'function' && !isChartWriteLocked();
                    classifyItem({
                        kind: 'sl',
                        priority: 2,
                        price: sl,
                        cls: `is-sl${canDragSl ? ' is-draggable' : ''}`,
                        chipCls: 'is-sl',
                        dragKind: canDragSl ? 'sl' : '',
                        dragTitle: canDragSl ? t('按住上下拖动调整止损价') : '',
                        shortText: `${t('止损')} $${formatPrice(sl)} (${distFromMark >= 0 ? '+' : ''}${distFromMark.toFixed(1)}%)`,
                        html: `
                            ${canDragSl ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}
                            <span class="tck-pill-badge is-sl">${esc(isProfitLock ? t('保本损') : t('止损'))}</span>
                            <span>${esc(amountText)} (${distFromMark >= 0 ? '+' : ''}${distFromMark.toFixed(1)}%)</span>
                            ${hasNativeSl ? `<span class="tck-pill-sync" title="${esc(t('已同步交易所原生止损'))}">${esc(t('原生'))}</span>` : ''}
                        `,
                    });
                }

                if (Number.isFinite(tp) && tp > 0) {
                    const gainUsdt = entry > 0 ? Math.abs(tp - entry) * qty : 0;
                    const distFromMark = markPrice > 0 ? ((tp - markPrice) / markPrice) * 100 : 0;
                    const rr = sl > 0 && Math.abs(entry - sl) > 0 ? Math.abs(tp - entry) / Math.abs(entry - sl) : 0;
                    const hasNativeTp = Boolean(position.nativeTpOrderId);
                    const canDragTp = typeof onDirectDragProtection === 'function' && !isChartWriteLocked();
                    classifyItem({
                        kind: 'tp',
                        priority: 3,
                        price: tp,
                        cls: `is-tp${canDragTp ? ' is-draggable' : ''}`,
                        chipCls: 'is-tp',
                        dragKind: canDragTp ? 'tp' : '',
                        dragTitle: canDragTp ? t('按住上下拖动调整止盈价') : '',
                        shortText: `${t('止盈')} $${formatPrice(tp)} (${distFromMark >= 0 ? '+' : ''}${distFromMark.toFixed(1)}%${rr > 0 ? ` · ${rr.toFixed(1)}R` : ''})`,
                        html: `
                            ${canDragTp ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}
                            <span class="tck-pill-badge is-tp">${esc(t('止盈'))}</span>
                            <span>+$${gainUsdt.toFixed(2)} (${distFromMark >= 0 ? '+' : ''}${distFromMark.toFixed(1)}%${rr > 0 ? ` · ${rr.toFixed(1)}R` : ''})</span>
                            ${hasNativeTp ? `<span class="tck-pill-sync" title="${esc(t('已同步交易所原生止盈'))}">${esc(t('原生'))}</span>` : ''}
                        `,
                    });
                }
            }

            // 活动普通限价单胶囊
            for (const o of getDedupedOrders()) {
                const px = Number(o.limitPrice ?? o.price ?? o.stopPrice);
                if (!Number.isFinite(px) || px <= 0) continue;
                const isSell = String(o.orderSide || o.side || '').toLowerCase() === 'sell' || String(o.side || '').toLowerCase() === 'short';
                const tag = o.reduceOnly
                    ? (isSell ? t('平多挂单') : t('平空挂单'))
                    : `GTX ${isSell ? t('卖空') : t('买多')}`;
                const oid = String(o.id || o.orderId || '');
                classifyItem({
                    kind: 'order',
                    priority: 4,
                    price: px,
                    cls: o.reduceOnly ? 'is-order-reduce' : 'is-order',
                    chipCls: 'is-entry',
                    shortText: `${tag} $${formatPrice(px)}`,
                    html: `
                        <span class="tck-pill-badge is-order">${esc(tag)}</span>
                        <span>${esc(formatQty(o.quantity))} @ ${esc(formatPrice(px))}</span>
                        ${oid && typeof onCancelOrder === 'function' ? `<button type="button" class="tck-pill-btn is-danger" data-tck-cancel-order="${esc(oid)}" title="${esc(t('撤单'))}">&times;</button>` : ''}
                    `,
                });
            }

            // 抽屉实时预览虚线胶囊（均可直接按住上下拖动精调）
            if (previewSpec) {
                const pSl = Number(previewSpec.stopLoss);
                const pTp = Number(previewSpec.takeProfit);
                const pLim = Number(previewSpec.limitPrice);
                const activeTarget = previewSpec.activeTarget || null;
                const dragAllowed = !isChartWriteLocked();
                if (Number.isFinite(pSl) && pSl > 0) {
                    const dist = markPrice > 0 ? ((pSl - markPrice) / markPrice) * 100 : null;
                    classifyItem({
                        kind: 'preview-sl',
                        priority: 0,
                        price: pSl,
                        cls: `is-preview-sl${dragAllowed ? ' is-draggable' : ''}${activeTarget === 'sl' ? ' is-active-target' : ''}`,
                        chipCls: 'is-sl',
                        dragKind: dragAllowed ? 'preview-sl' : '',
                        dragTitle: dragAllowed ? t('按住上下拖动精调止损价') : '',
                        shortText: `${t('待选止损')} $${formatPrice(pSl)}`,
                        html: `${dragAllowed ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}<span>${esc(t('待选止损'))} $${esc(formatPrice(pSl))}${dist !== null ? ` (${dist >= 0 ? '+' : ''}${dist.toFixed(1)}%)` : ''}</span>`,
                    });
                }
                if (Number.isFinite(pTp) && pTp > 0) {
                    const dist = markPrice > 0 ? ((pTp - markPrice) / markPrice) * 100 : null;
                    classifyItem({
                        kind: 'preview-tp',
                        priority: 0,
                        price: pTp,
                        cls: `is-preview-tp${dragAllowed ? ' is-draggable' : ''}${activeTarget === 'tp' ? ' is-active-target' : ''}`,
                        chipCls: 'is-tp',
                        dragKind: dragAllowed ? 'preview-tp' : '',
                        dragTitle: dragAllowed ? t('按住上下拖动精调止盈价') : '',
                        shortText: `${t('待选止盈')} $${formatPrice(pTp)}`,
                        html: `${dragAllowed ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}<span>${esc(t('待选止盈'))} $${esc(formatPrice(pTp))}${dist !== null ? ` (${dist >= 0 ? '+' : ''}${dist.toFixed(1)}%)` : ''}</span>`,
                    });
                }
                if (Number.isFinite(pLim) && pLim > 0) {
                    const lbl = previewSpec.limitLabel || t('待选限价');
                    const dist = markPrice > 0 ? ((pLim - markPrice) / markPrice) * 100 : null;
                    classifyItem({
                        kind: 'preview-limit',
                        priority: 0,
                        price: pLim,
                        cls: `is-preview-limit${dragAllowed ? ' is-draggable' : ''}${activeTarget === 'reduceLimit' || activeTarget === 'addLimit' ? ' is-active-target' : ''}`,
                        chipCls: 'is-entry',
                        dragKind: dragAllowed ? 'preview-limit' : '',
                        dragTitle: dragAllowed ? t('按住上下拖动精调限价') : '',
                        shortText: `${lbl} $${formatPrice(pLim)}`,
                        html: `${dragAllowed ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}<span>${esc(lbl)} $${esc(formatPrice(pLim))}${dist !== null ? ` (${dist >= 0 ? '+' : ''}${dist.toFixed(1)}%)` : ''}</span>`,
                    });
                }
            }

            // 手动开仓三线可视化计划胶囊（入场 / 止损 / 止盈均可独立拖线精调）；方向未显式选定时不渲染
            if (orderPlan && (String(orderPlan.side || '').toLowerCase() === 'long' || String(orderPlan.side || '').toLowerCase() === 'short')) {
                const isLong = String(orderPlan.side).toLowerCase() === 'long';
                const sideText = isLong ? t('做多') : t('做空');
                const pEntry = Number(orderPlan.entryPrice);
                const pSl = Number(orderPlan.stopLoss);
                const pTp = Number(orderPlan.takeProfit);
                const activeTarget = orderPlan.activeTarget || null;
                const dragAllowed = !isChartWriteLocked();
                const canDragEntry = dragAllowed && orderPlan.executionType === 'limit';
                if (Number.isFinite(pEntry) && pEntry > 0) {
                    const modeTag = orderPlan.executionType === 'limit' ? 'GTX' : t('市价');
                    const qtyTxt = Number(orderPlan.qty) > 0 ? ` · ${formatQty(orderPlan.qty)}` : '';
                    classifyItem({
                        kind: 'plan-entry',
                        priority: 0,
                        price: pEntry,
                        cls: `is-plan-entry ${isLong ? 'is-entry-long' : 'is-entry-short'}${canDragEntry ? ' is-draggable' : ''}${activeTarget === 'entry' ? ' is-active-target' : ''}`,
                        chipCls: 'is-entry',
                        dragKind: canDragEntry ? 'plan-entry' : '',
                        dragTitle: canDragEntry ? t('按住上下拖动调整挂单入场价') : '',
                        shortText: `${sideText} ${modeTag} $${formatPrice(pEntry)}`,
                        html: `
                            ${canDragEntry ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}
                            <span class="tck-pill-badge ${isLong ? 'is-long' : 'is-short'}">${esc(sideText)} ${esc(modeTag)}</span>
                            <span>$${esc(formatPrice(pEntry))}${esc(qtyTxt)}</span>
                        `,
                    });
                }
                if (Number.isFinite(pSl) && pSl > 0) {
                    const pct = pEntry > 0 ? ((pSl - pEntry) / pEntry) * 100 : null;
                    const riskTxt = Number(orderPlan.riskUsdt) > 0 ? `-$${Number(orderPlan.riskUsdt).toFixed(2)}` : '';
                    classifyItem({
                        kind: 'plan-sl',
                        priority: 0,
                        price: pSl,
                        cls: `is-preview-sl${dragAllowed ? ' is-draggable' : ''}${activeTarget === 'sl' ? ' is-active-target' : ''}`,
                        chipCls: 'is-sl',
                        dragKind: dragAllowed ? 'plan-sl' : '',
                        dragTitle: dragAllowed ? t('按住上下拖动调整开仓止损价') : '',
                        shortText: `${t('计划止损')} $${formatPrice(pSl)}`,
                        html: `
                            ${dragAllowed ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}
                            <span class="tck-pill-badge is-sl">${esc(t('计划止损'))}</span>
                            <span>$${esc(formatPrice(pSl))}${riskTxt ? ` · ${esc(riskTxt)}` : ''}${pct !== null ? ` (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)` : ''}</span>
                        `,
                    });
                }
                if (Number.isFinite(pTp) && pTp > 0) {
                    const pct = pEntry > 0 ? ((pTp - pEntry) / pEntry) * 100 : null;
                    const gainTxt = Number(orderPlan.profitUsdt) > 0 ? `+$${Number(orderPlan.profitUsdt).toFixed(2)}` : '';
                    const rrTxt = Number(orderPlan.rr) > 0 ? ` · ${Number(orderPlan.rr).toFixed(1)}R` : '';
                    classifyItem({
                        kind: 'plan-tp',
                        priority: 0,
                        price: pTp,
                        cls: `is-preview-tp${dragAllowed ? ' is-draggable' : ''}${activeTarget === 'tp' ? ' is-active-target' : ''}`,
                        chipCls: 'is-tp',
                        dragKind: dragAllowed ? 'plan-tp' : '',
                        dragTitle: dragAllowed ? t('按住上下拖动调整开仓止盈价') : '',
                        shortText: `${t('计划止盈')} $${formatPrice(pTp)}`,
                        html: `
                            ${dragAllowed ? '<span class="tck-pill-grip" aria-hidden="true">&#8942;&#8942;</span>' : ''}
                            <span class="tck-pill-badge is-tp">${esc(t('计划止盈'))}</span>
                            <span>$${esc(formatPrice(pTp))}${gainTxt ? ` · ${esc(gainTxt)}` : ''}${pct !== null ? ` (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%${rrTxt})` : ''}</span>
                        `,
                    });
                }
            }

            // 先渲染顶部与底部越界芯片并计算其真实占位，避免在折叠屏/窄画布下与左侧仓位胶囊横向撞车
            const toolbarEl = root.querySelector('.tck-toolbar');
            const toolbarBottom = toolbarEl ? (toolbarEl.offsetTop + toolbarEl.offsetHeight) : 32;
            const hudBottom = showOhlcHud && hudEl && !hudEl.hidden
                ? (hudEl.offsetTop + hudEl.offsetHeight + 10)
                : 16;

            topDock.innerHTML = offTop.map((item) => `
                <button type="button" class="tck-offscreen-chip ${item.chipCls}" data-tck-focus-price="1" title="${esc(t('点击重置价格轴将其纳入视野'))}">&#8593; ${esc(item.shortText)}</button>
            `).join('');
            bottomDock.innerHTML = offBottom.map((item) => `
                <button type="button" class="tck-offscreen-chip ${item.chipCls}" data-tck-focus-price="1" title="${esc(t('点击重置价格轴将其纳入视野'))}">&#8595; ${esc(item.shortText)}</button>
            `).join('');

            // 顶部越界芯片先置于右上角工具栏正下方；若水平上与左上角 HUD 交叉，自动下移至 HUD 下方
            let topDockTop = toolbarBottom + 6;
            topDock.style.top = `${topDockTop}px`;
            if (offTop.length && showOhlcHud && hudEl && !hudEl.hidden) {
                const hudRight = hudEl.offsetLeft + hudEl.offsetWidth;
                const dockLeft = topDock.offsetLeft;
                if (dockLeft < hudRight + 8) {
                    topDockTop = Math.max(topDockTop, hudEl.offsetTop + hudEl.offsetHeight + 6);
                    topDock.style.top = `${topDockTop}px`;
                }
            }
            const topDockHeight = offTop.length ? (topDock.offsetHeight || 24) : 0;
            const bottomDockHeight = offBottom.length ? (bottomDock.offsetHeight || 24) : 0;

            // 垂直防重叠错排：窄画布或越界芯片侵入左侧胶囊区时，左侧胶囊自动避让，永不遮挡「管理」按钮
            visiblePills.sort((a, b) => a.y - b.y || a.priority - b.priority);
            let minTop = Math.max(showOhlcHud ? 44 : 16, hudBottom + 6);
            if (offTop.length && topDockHeight > 0 && (plotW < 640 || topDock.offsetLeft < 290)) {
                minTop = Math.max(minTop, topDockTop + topDockHeight + 14);
            }
            let maxBottom = Math.max(minTop + 20, plotH - 34);
            if (offBottom.length && bottomDockHeight > 0 && (plotW < 640 || bottomDock.offsetLeft < 290)) {
                maxBottom = Math.max(minTop + 20, plotH - 32 - bottomDockHeight - 14);
            }
            for (let i = 0; i < visiblePills.length; i++) {
                let targetY = Math.max(minTop, Math.min(maxBottom, visiblePills[i].y));
                if (i > 0 && targetY - visiblePills[i - 1].renderY < 24) {
                    targetY = Math.min(maxBottom, visiblePills[i - 1].renderY + 24);
                }
                visiblePills[i].renderY = targetY;
            }

            linesLayer.innerHTML = visiblePills.map((item) => {
                const avoidTvLogo = item.renderY > plotH - 44 ? ';left:46px' : '';
                const dragAttr = item.dragKind
                    ? ` data-tck-drag-kind="${esc(item.dragKind)}" data-tck-drag-price="${esc(item.price)}" title="${esc(item.dragTitle || '')}"`
                    : '';
                return `<div class="tck-pill ${item.cls}" style="top:${item.renderY.toFixed(1)}px${avoidTvLogo}"${dragAttr}>${item.html}</div>`;
            }).join('');
        }

        // ---- 4. 统一精简历史开平仓标记与悬浮明细卡 ----
        function findCandleTimeForTrade(tsSec) {
            if (!candles.length || !Number.isFinite(tsSec)) return null;
            const firstT = Number(candles[0].time);
            const lastT = Number(candles[candles.length - 1].time);
            const step = candles.length > 1 ? Math.max(60, Number(candles[1].time) - firstT) : 900;
            if (tsSec < firstT - step || tsSec > lastT + step) return null;
            // 二分找到所属 K 线
            let lo = 0, hi = candles.length - 1, ans = 0;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (Number(candles[mid].time) <= tsSec) {
                    ans = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            return candles[ans];
        }

        function renderTrades() {
            if (!tradesLayer) return;
            tradesLayer.classList.toggle('is-hidden', !tradesVisible);
            if (!tradesVisible || !candles.length || !trades.length) {
                tradesLayer.innerHTML = '';
                hideTradePopover();
                return;
            }
            const { left, top, plotW, plotH } = getPlotMetrics();
            if (plotW <= 20 || plotH <= 20) return;
            tradesLayer.style.left = `${left}px`;
            tradesLayer.style.top = `${top}px`;
            tradesLayer.style.width = `${plotW}px`;
            tradesLayer.style.height = `${plotH}px`;

            const groups = new Map();
            for (const tr of trades) {
                const rawTs = tr.timestamp ?? tr.time ?? tr.createdAt;
                const ms = typeof rawTs === 'number' ? (rawTs > 1e11 ? rawTs : rawTs * 1000) : Date.parse(String(rawTs || ''));
                if (!Number.isFinite(ms)) continue;
                const candle = findCandleTimeForTrade(Math.floor(ms / 1000));
                if (!candle) continue;
                const isClose = String(tr.type || '').toLowerCase() === 'close';
                const isLong = String(tr.side || '').toLowerCase() === 'long';
                // 币安标准：开多 / 平空 = 买入(B)挂在K线下方；开空 / 平多 = 卖出(S)挂在K线上方
                const isBuy = (!isClose && isLong) || (isClose && !isLong);
                const key = `${candle.time}:${isBuy ? 'b' : 's'}`;
                if (!groups.has(key)) groups.set(key, { candle, isBuy, items: [] });
                groups.get(key).items.push({ ...tr, _ms: ms });
            }

            const timeScale = chart.timeScale();
            const frag = document.createDocumentFragment();
            for (const g of groups.values()) {
                const x = timeScale.timeToCoordinate(Number(g.candle.time));
                if (x === null || x < 8 || x > plotW - 8) continue;
                const first = g.items[0];
                const anchorPrice = g.isBuy ? Number(g.candle.low) : Number(g.candle.high);
                const rawY = series.priceToCoordinate(anchorPrice);
                if (rawY === null || !Number.isFinite(rawY)) continue;
                const offset = g.isBuy ? 12 : -12;
                const y = Math.max(16, Math.min(plotH - 12, rawY + offset));

                const cls = g.isBuy ? 'is-buy' : 'is-sell';
                const glyph = g.isBuy ? 'B' : 'S';
                const isActive = activeTradeId && g.items.some((r) => String(r.id) === String(activeTradeId));
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.setAttribute('translate', 'no');
                btn.className = `tck-trade-dot ${cls}${isActive ? ' is-active' : ''}`;
                btn.style.left = `${x.toFixed(1)}px`;
                btn.style.top = `${y.toFixed(1)}px`;
                btn.innerHTML = `<span class="tck-bs-letter">${glyph}</span>${g.items.length > 1 ? `<span class="tck-bs-count">${g.items.length}</span>` : ''}`;
                const show = () => showTradePopover(g.items, left + x, top + y, plotW, plotH);
                btn.addEventListener('mouseenter', show);
                btn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    activeTradeId = first.id;
                    show();
                    if (typeof onSelectTrade === 'function') onSelectTrade(first, g.items);
                });
                frag.appendChild(btn);
            }
            tradesLayer.replaceChildren(frag);
        }

        function showTradePopover(items, absX, absY, plotW, plotH) {
            if (!popoverEl || !items?.length) return;
            const rows = items.slice(0, 6).map((tr) => {
                const isClose = String(tr.type || '').toLowerCase() === 'close';
                const isLong = String(tr.side || '').toLowerCase() === 'long';
                const act = isClose
                    ? (isLong ? t('平多') : t('平空'))
                    : (isLong ? t('开多') : t('开空'));
                const px = formatPrice(tr.price);
                const qty = formatQty(tr.quantity);
                const pnlRaw = tr.pnl ?? tr.realizedPnl;
                const hasPnl = isClose && pnlRaw != null && Number.isFinite(Number(pnlRaw));
                const pnlNum = hasPnl ? Number(pnlRaw) : 0;
                const tagCls = isClose ? (pnlNum >= 0 ? 'is-up' : 'is-down') : (isLong ? 'is-up' : 'is-down');
                return `
                    <div class="tck-trade-pop-row">
                        <span class="tck-trade-pop-tag ${tagCls}">${esc(act)} · ${esc(qty)}</span>
                        <span>$${esc(px)}${hasPnl ? ` · <strong class="${pnlNum >= 0 ? 'tck-trade-pop-tag is-up' : 'tck-trade-pop-tag is-down'}">${pnlNum >= 0 ? '+' : '-'}$${Math.abs(pnlNum).toFixed(2)}</strong>` : ''}</span>
                    </div>
                `;
            }).join('');
            const timeStr = formatBeijingFullTime(Math.floor(items[0]._ms / 1000));
            popoverEl.innerHTML = `
                <div class="tck-trade-pop-head">
                    <span>${esc(timeStr)}</span>
                    <span>${esc(t('{count} 笔成交', { count: items.length }))}</span>
                </div>
                ${rows}
            `;
            popoverEl.hidden = false;
            const popW = Math.min(270, popoverEl.offsetWidth || 220);
            const popH = popoverEl.offsetHeight || 80;
            const posX = Math.max(10, Math.min(plotW - popW - 8, absX + 12));
            const posY = Math.max(10, Math.min(plotH - popH - 8, absY - popH / 2));
            popoverEl.style.left = `${posX}px`;
            popoverEl.style.top = `${posY}px`;
        }

        function hideTradePopover() {
            if (popoverEl) popoverEl.hidden = true;
        }

        // ---- 3b. TradingView 风格手动开仓红绿盈亏区间渲染 ----
        function renderPlanZones() {
            if (!planZonesLayer) return;
            const planSide = String(orderPlan?.side || '').toLowerCase();
            if (!orderPlan || (planSide !== 'long' && planSide !== 'short')) {
                planZonesLayer.innerHTML = '';
                return;
            }
            const { left, top, plotW, plotH } = getPlotMetrics();
            if (plotW <= 20 || plotH <= 20) {
                planZonesLayer.innerHTML = '';
                return;
            }
            planZonesLayer.style.left = `${left}px`;
            planZonesLayer.style.top = `${top}px`;
            planZonesLayer.style.width = `${plotW}px`;
            planZonesLayer.style.height = `${plotH}px`;

            const entryY = series.priceToCoordinate(Number(orderPlan.entryPrice));
            if (entryY === null || !Number.isFinite(entryY)) {
                planZonesLayer.innerHTML = '';
                return;
            }
            const clampY = (y) => Math.max(0, Math.min(plotH, y));
            const htmlParts = [];
            const pSl = Number(orderPlan.stopLoss);
            if (Number.isFinite(pSl) && pSl > 0) {
                const slY = series.priceToCoordinate(pSl);
                if (slY !== null && Number.isFinite(slY)) {
                    const y1 = clampY(Math.min(entryY, slY));
                    const y2 = clampY(Math.max(entryY, slY));
                    if (y2 - y1 >= 1) {
                        htmlParts.push(`<div class="tck-plan-zone is-loss" style="top:${y1.toFixed(1)}px;height:${(y2 - y1).toFixed(1)}px"></div>`);
                    }
                }
            }
            const pTp = Number(orderPlan.takeProfit);
            if (Number.isFinite(pTp) && pTp > 0) {
                const tpY = series.priceToCoordinate(pTp);
                if (tpY !== null && Number.isFinite(tpY)) {
                    const y1 = clampY(Math.min(entryY, tpY));
                    const y2 = clampY(Math.max(entryY, tpY));
                    if (y2 - y1 >= 1) {
                        htmlParts.push(`<div class="tck-plan-zone is-profit" style="top:${y1.toFixed(1)}px;height:${(y2 - y1).toFixed(1)}px"></div>`);
                    }
                }
            }
            planZonesLayer.innerHTML = htmlParts.join('');
        }

        function renderAllOverlays() {
            renderHud();
            renderPlanZones();
            renderLinePills();
            renderTrades();
        }

        // ---- 5. 事件委托（开仓 / 最大化 / 管理仓位 / 图内撤单 / 越界点击自动缩放） ----
        root.addEventListener('click', (ev) => {
            const vpToggle = ev.target.closest('[data-tck-vp-toggle="1"]');
            if (vpToggle && typeof onToggleVolumeProfile === 'function') {
                ev.stopPropagation();
                onToggleVolumeProfile();
                syncVpButtons();
                return;
            }
            const openBtn = ev.target.closest('[data-tck-quick-open="1"]');
            if (openBtn && typeof onQuickOpen === 'function') {
                ev.stopPropagation();
                const latestClose = candles.length ? Number(candles[candles.length - 1].close) : 0;
                onQuickOpen({ position, latestPrice: latestClose });
                return;
            }
            const maxToggle = ev.target.closest('[data-tck-maximize="1"]');
            if (maxToggle) {
                ev.stopPropagation();
                setMaximized(!maximized);
                return;
            }
            const manageBtn = ev.target.closest('[data-tck-manage="1"]');
            if (manageBtn && position && typeof onManagePosition === 'function') {
                ev.stopPropagation();
                onManagePosition(position);
                return;
            }
            const cancelBtn = ev.target.closest('[data-tck-cancel-order]');
            if (cancelBtn && typeof onCancelOrder === 'function') {
                ev.stopPropagation();
                const id = cancelBtn.dataset.tckCancelOrder;
                const ord = orders.find((o) => String(o.id || o.orderId) === String(id));
                if (ord) onCancelOrder(ord);
                return;
            }
            const focusBtn = ev.target.closest('[data-tck-focus-price="1"]');
            if (focusBtn) {
                ev.stopPropagation();
                try {
                    chart.priceScale('right').applyOptions({ autoScale: true });
                    chart.timeScale().fitContent();
                } catch {}
                scheduleRender();
            }
        });

        host.addEventListener('mouseleave', () => {
            hoverCandle = null;
            renderHud();
            hideTradePopover();
            if (!lineDragState) {
                hideMagnetDot();
                if (typeof pickHoverCallback === 'function') pickHoverCallback(null, { snapped: null });
            }
        });

        // ---- 5b. 价格线胶囊直接上下拖拽（覆盖已有 SL/TP 线直拖 & 待选预览虚线精调） ----
        function finishLineDrag(cancelled) {
            if (!lineDragState) return;
            const st = lineDragState;
            lineDragState = null;
            setChartInteractionsEnabled(true);
            document.body.classList.remove('tck-line-dragging');
            hideDragCallout();
            hideMagnetDot();
            if (!st.started) return;
            suppressNextClick = true;
            setTimeout(() => { suppressNextClick = false; }, 120);
            const phase = cancelled ? 'cancel' : 'end';
            if (st.kind.startsWith('plan-')) {
                const planKey = st.kind.slice(5);
                if (typeof orderPlan?.onDragEnd === 'function') {
                    orderPlan.onDragEnd(planKey, st.lastPrice, { cancelled, snapped: st.lastSnapped, oldPrice: st.oldPrice });
                }
                return;
            }
            const mappedKind = st.kind.startsWith('preview-') ? st.kind.slice(8) : st.kind;
            if (st.kind.startsWith('preview-') && typeof pickOptions.onDragPreviewEnd === 'function') {
                pickOptions.onDragPreviewEnd(mappedKind, st.lastPrice, {
                    cancelled,
                    snapped: st.lastSnapped,
                    oldPrice: st.oldPrice,
                });
            } else if (typeof onDirectDragProtection === 'function') {
                onDirectDragProtection({
                    kind: mappedKind,
                    phase,
                    position,
                    oldPrice: st.oldPrice,
                    price: st.lastPrice,
                    snapped: st.lastSnapped,
                    isPreview: st.kind.startsWith('preview-'),
                });
            }
        }

        const onLineDragMove = (ev) => {
            if (!lineDragState) return;
            const st = lineDragState;
            const dy = ev.clientY - st.startClientY;
            const threshold = (st.kind.startsWith('preview-') || st.kind.startsWith('plan-')) ? 2 : 4;
            if (!st.started) {
                if (Math.abs(dy) < threshold) return;
                st.started = true;
                document.body.classList.add('tck-line-dragging');
                if (!st.kind.startsWith('preview-') && !st.kind.startsWith('plan-') && typeof onDirectDragProtection === 'function') {
                    onDirectDragProtection({
                        kind: st.kind,
                        phase: 'start',
                        position,
                        oldPrice: st.oldPrice,
                        price: st.oldPrice,
                        snapped: null,
                        isPreview: false,
                    });
                }
            }
            ev.preventDefault();
            const rect = container.getBoundingClientRect();
            const { plotH } = getPlotMetrics();
            const y = Math.max(8, Math.min(Math.max(24, plotH - 8), ev.clientY - rect.top));
            const x = ev.clientX - rect.left;
            const magnetActive = Boolean(pickOptions.magnet) !== Boolean(ev.shiftKey);
            const resolved = resolvePriceAtPoint(y, x, magnetActive);
            if (!Number.isFinite(resolved.price) || resolved.price <= 0) return;

            st.lastPrice = resolved.price;
            st.lastSnapped = resolved.snapped;
            const displayY = resolved.snapped ? resolved.snapped.y : y;
            if (resolved.snapped) {
                showMagnetDot(resolved.snapped.x, resolved.snapped.y, resolved.snapped.label);
            } else {
                hideMagnetDot();
            }
            showDragCallout({
                y: displayY,
                kind: st.kind,
                price: resolved.price,
                snapped: resolved.snapped,
                isTouch: ev.pointerType === 'touch',
            });

            if (st.kind.startsWith('plan-') && orderPlan) {
                const planKey = st.kind.slice(5);
                if (planKey === 'entry') orderPlan = { ...orderPlan, entryPrice: resolved.price };
                else if (planKey === 'sl') orderPlan = { ...orderPlan, stopLoss: resolved.price };
                else if (planKey === 'tp') orderPlan = { ...orderPlan, takeProfit: resolved.price };
                syncPriceLines();
                scheduleRender();
                if (typeof orderPlan.onDragLine === 'function') {
                    orderPlan.onDragLine(planKey, resolved.price, { snapped: resolved.snapped, oldPrice: st.oldPrice });
                }
                return;
            }

            const mappedKind = st.kind.startsWith('preview-') ? st.kind.slice(8) : st.kind;
            // 即时驱动预览线重绘，保持 60fps 丝滑跟手
            const nextPreview = { ...(previewSpec || {}) };
            if (mappedKind === 'sl') nextPreview.stopLoss = resolved.price;
            else if (mappedKind === 'tp') nextPreview.takeProfit = resolved.price;
            else if (mappedKind === 'limit') nextPreview.limitPrice = resolved.price;
            previewSpec = nextPreview;
            syncPriceLines();
            scheduleRender();

            if (st.kind.startsWith('preview-') && typeof pickOptions.onDragPreview === 'function') {
                pickOptions.onDragPreview(mappedKind, resolved.price, {
                    snapped: resolved.snapped,
                    oldPrice: st.oldPrice,
                });
            } else if (typeof onDirectDragProtection === 'function') {
                onDirectDragProtection({
                    kind: mappedKind,
                    phase: 'move',
                    position,
                    oldPrice: st.oldPrice,
                    price: resolved.price,
                    snapped: resolved.snapped,
                    isPreview: st.kind.startsWith('preview-'),
                });
            }
        };

        const onLineDragUp = () => finishLineDrag(false);
        const onLineDragCancel = () => finishLineDrag(true);

        linesLayer?.addEventListener('pointerdown', (ev) => {
            if (ev.button !== undefined && ev.button !== 0 && ev.pointerType === 'mouse') return;
            if (ev.target.closest('button')) return;
            const pill = ev.target.closest('[data-tck-drag-kind]');
            if (!pill) return;
            const kind = String(pill.dataset.tckDragKind || '');
            if (!kind) return;
            if (isChartWriteLocked()) return;
            const oldPrice = Number(pill.dataset.tckDragPrice || 0);
            if (!Number.isFinite(oldPrice) || oldPrice <= 0) return;

            ev.preventDefault();
            ev.stopPropagation();
            lineDragState = {
                kind,
                oldPrice,
                lastPrice: oldPrice,
                lastSnapped: null,
                startClientY: ev.clientY,
                started: false,
            };
            setChartInteractionsEnabled(false);
        });

        window.addEventListener('pointermove', onLineDragMove, { passive: false });
        window.addEventListener('pointerup', onLineDragUp, { passive: true });
        window.addEventListener('pointercancel', onLineDragCancel, { passive: true });
        window.addEventListener('blur', onLineDragCancel);

        // 订阅图表交互与缩放
        const timeScale = chart.timeScale();
        timeScale.subscribeVisibleLogicalRangeChange?.(scheduleRender);
        timeScale.subscribeVisibleTimeRangeChange?.(scheduleRender);
        timeScale.subscribeSizeChange?.(scheduleRender);
        chart.subscribeCrosshairMove?.((param) => {
            if (typeof pickHoverCallback === 'function' && !lineDragState && param?.point && series.coordinateToPrice) {
                const magnetActive = Boolean(pickOptions.magnet) !== Boolean(param?.sourceEvent?.shiftKey);
                const resolved = resolvePriceAtPoint(param.point.y, param.point.x, magnetActive);
                if (Number.isFinite(resolved.price) && resolved.price > 0) {
                    if (resolved.snapped) {
                        showMagnetDot(resolved.snapped.x, resolved.snapped.y, resolved.snapped.label);
                    } else {
                        hideMagnetDot();
                    }
                    pickHoverCallback(resolved.price, { snapped: resolved.snapped });
                }
            }
            const bar = param?.seriesData?.get?.(series);
            if (bar && Number.isFinite(Number(bar.close))) {
                const match = candles.find((c) => Number(c.time) === Number(param.time));
                hoverCandle = match ? { ...bar, volume: match.volume, time: param.time } : { ...bar, time: param.time };
            } else {
                hoverCandle = null;
            }
            renderHud();
        });
        chart.subscribeClick?.(() => {
            hideTradePopover();
        });

        const onPtrDown = () => { dragging = true; };
        const onPtrMove = () => { if (dragging) scheduleRender(); };
        const onPtrUp = () => { if (dragging) { dragging = false; scheduleRender(); } };
        container.addEventListener('pointerdown', onPtrDown, { passive: true });
        window.addEventListener('pointermove', onPtrMove, { passive: true });
        window.addEventListener('pointerup', onPtrUp, { passive: true });

        document.addEventListener('quant:locale', () => {
            syncMaximizeButton();
            scheduleRender();
        });

        function clearDomPickHandlers() {
            if (domPickDownHandler) {
                container.removeEventListener('pointerdown', domPickDownHandler, true);
                domPickDownHandler = null;
            }
            if (domPickUpHandler) {
                container.removeEventListener('pointerup', domPickUpHandler, true);
                domPickUpHandler = null;
            }
            if (domPickClickGuard) {
                container.removeEventListener('click', domPickClickGuard, true);
                domPickClickGuard = null;
            }
            ptrDownMeta = null;
            hideMagnetDot();
        }

        function setPricePicker(onPick, onHover, optionsArg = {}) {
            pickCallback = typeof onPick === 'function' ? onPick : null;
            pickHoverCallback = typeof onHover === 'function' ? onHover : null;
            pickOptions = {
                keepOpen: Boolean(optionsArg?.keepOpen),
                magnet: Boolean(optionsArg?.magnet),
                onDragPreview: typeof optionsArg?.onDragPreview === 'function' ? optionsArg.onDragPreview : null,
                onDragPreviewEnd: typeof optionsArg?.onDragPreviewEnd === 'function' ? optionsArg.onDragPreviewEnd : null,
            };
            container.classList.toggle('tck-price-picking', Boolean(pickCallback));
            container.style.cursor = pickCallback ? 'crosshair' : '';
            clearDomPickHandlers();

            if (pickCallback) {
                let lastPickHandledAt = 0;

                const triggerPickAtEvent = (ev) => {
                    if (typeof pickCallback !== 'function' || !series.coordinateToPrice) return;
                    if (lineDragState || suppressNextClick) return;
                    const now = Date.now();
                    if (now - lastPickHandledAt < 80) return;
                    const rect = container.getBoundingClientRect();
                    const x = ev.clientX - rect.left;
                    const y = ev.clientY - rect.top;
                    const { plotW, plotH } = getPlotMetrics();
                    if (y < 0 || y > plotH || x < 0 || x > plotW) return;
                    const magnetActive = Boolean(pickOptions.magnet) !== Boolean(ev.shiftKey);
                    const resolved = resolvePriceAtPoint(y, x, magnetActive);
                    if (!Number.isFinite(resolved.price) || resolved.price <= 0) return;
                    lastPickHandledAt = now;
                    const cb = pickCallback;
                    if (!pickOptions.keepOpen) {
                        setPricePicker(null, null);
                    }
                    cb(resolved.price, { snapped: resolved.snapped, source: 'click' });
                };

                domPickDownHandler = (ev) => {
                    if (ev.button !== undefined && ev.button !== 0 && ev.pointerType === 'mouse') return;
                    if (lineDragState) return;
                    ptrDownMeta = {
                        x: ev.clientX,
                        y: ev.clientY,
                        ts: Date.now(),
                    };
                };

                domPickUpHandler = (ev) => {
                    if (!ptrDownMeta) return;
                    const meta = ptrDownMeta;
                    ptrDownMeta = null;
                    const dist = Math.hypot(ev.clientX - meta.x, ev.clientY - meta.y);
                    // 位移超过 6px 视为看图平移/缩放手势，拦截随后浏览器补发的 click，绝不误触选价
                    if (dist > 6) {
                        suppressNextClick = true;
                        setTimeout(() => { suppressNextClick = false; }, 180);
                        return;
                    }
                    triggerPickAtEvent(ev);
                };

                // 兜底合成 click（无 pointerdown/pointerup 的脚本触发场景）
                domPickClickGuard = (ev) => {
                    if (lineDragState || suppressNextClick) return;
                    if (Date.now() - lastPickHandledAt < 180) return;
                    triggerPickAtEvent(ev);
                };

                container.addEventListener('pointerdown', domPickDownHandler, true);
                container.addEventListener('pointerup', domPickUpHandler, true);
                container.addEventListener('click', domPickClickGuard, true);
            }
        }

        function setPricePickerMagnet(enabled) {
            pickOptions.magnet = Boolean(enabled);
            if (!pickOptions.magnet) hideMagnetDot();
        }

        return {
            setCandles(next) {
                candles = Array.isArray(next) ? next : [];
                hoverCandle = null;
                rebuildBuiltInIndicator();
                scheduleRender();
                window.PositionOpsDrawer?.syncLiveMetrics?.();
                window.ManualOpenDrawer?.syncLivePrice?.();
            },
            setPosition(next) {
                position = next || null;
                syncPriceLines();
                scheduleRender();
                window.PositionOpsDrawer?.syncLiveMetrics?.();
            },
            setOrders(next) {
                orders = Array.isArray(next) ? next : [];
                syncPriceLines();
                scheduleRender();
            },
            setTrades(next) {
                trades = Array.isArray(next) ? next : [];
                scheduleRender();
            },
            setTradesVisible(visible) {
                tradesVisible = Boolean(visible);
                scheduleRender();
            },
            setActiveTradeId(id) {
                activeTradeId = id || null;
                scheduleRender();
            },
            setPreviewLines(spec) {
                previewSpec = spec || null;
                syncPriceLines();
                scheduleRender();
            },
            setOrderPlan(plan) {
                orderPlan = plan || null;
                syncPriceLines();
                scheduleRender();
            },
            getLatestPrice() {
                return candles.length ? Number(candles[candles.length - 1].close) : 0;
            },
            getVisiblePriceRange() {
                if (!candles.length) return null;
                const ts = chart.timeScale();
                const range = ts.getVisibleLogicalRange?.();
                const from = range ? Math.max(0, Math.floor(range.from)) : Math.max(0, candles.length - 60);
                const to = range ? Math.min(candles.length - 1, Math.ceil(range.to)) : candles.length - 1;
                let hi = -Infinity;
                let lo = Infinity;
                for (let i = from; i <= to; i++) {
                    const c = candles[i];
                    if (!c) continue;
                    if (Number(c.high) > hi) hi = Number(c.high);
                    if (Number(c.low) < lo) lo = Number(c.low);
                }
                if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi <= lo) return null;
                return { high: hi, low: lo, span: hi - lo };
            },
            setPricePicker,
            setPricePickerMagnet,
            setChartMeta(meta = {}) {
                if (meta && Object.prototype.hasOwnProperty.call(meta, 'symbol')) {
                    metaSymbol = String(meta.symbol || '').trim();
                }
                if (meta && Object.prototype.hasOwnProperty.call(meta, 'timeframe')) {
                    metaTimeframe = String(meta.timeframe || '').trim();
                }
                syncMaxTopbar();
            },
            setMaximized,
            isMaximized: () => maximized,
            refresh: scheduleRender,
            getContainer: () => container,
            destroy() {
                finishLineDrag(true);
                setMaximized(false);
                maxTopbarEl?.removeEventListener('click', onMaxTopbarClick);
                maxTopbarEl?.removeEventListener('change', onMaxTopbarChange);
                for (const line of builtInIndicatorSeries) {
                    try { chart.removeSeries(line); } catch {}
                }
                builtInIndicatorSeries = [];
                document.removeEventListener('quant:locale', onLocaleChange);
                window.removeEventListener('keydown', onEscKeydown);
                window.removeEventListener('pointermove', onLineDragMove);
                window.removeEventListener('pointerup', onLineDragUp);
                window.removeEventListener('pointercancel', onLineDragCancel);
                window.removeEventListener('blur', onLineDragCancel);
                setPricePicker(null, null);
                container.removeEventListener('pointerdown', onPtrDown);
                window.removeEventListener('pointermove', onPtrMove);
                window.removeEventListener('pointerup', onPtrUp);
                for (const item of priceLines.values()) {
                    try { series.removePriceLine(item.line); } catch {}
                }
                priceLines.clear();
                maxTopbarEl?.remove();
                root.remove();
            },
        };
    }

    window.QuantUI = window.QuantUI || {};
    window.QuantUI.TradingChartKit = {
        PALETTE,
        createChartOptions,
        createCandleSeriesOptions,
        createVolumeSeriesOptions,
        mapVolumeBars,
        attachOverlay,
        formatBeijingAxisTime,
        formatBeijingFullTime,
    };
})();
