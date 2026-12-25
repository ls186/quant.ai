(function () {
    'use strict';

    const root = document.getElementById('analytics-root');
    if (!root) return;

    function t(text, params) {
        return window.QuantI18n ? window.QuantI18n.t(text, params) : text;
    }

    function isEnglish() {
        return document.documentElement?.lang === 'en-US';
    }

    function fmtTrades(n) {
        return isEnglish() ? `${n} tr` : `${n}笔`;
    }

    function make(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function fmtSigned(val, suffix = '', digits = 2) {
        const n = Number(val || 0);
        if (!Number.isFinite(n)) return `0${suffix}`;
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        return `${sign}${Math.abs(n).toFixed(digits)}${suffix}`;
    }

    function fmtCompact(val) {
        const n = Number(val || 0);
        if (!Number.isFinite(n)) return '0';
        const abs = Math.abs(n);
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
        return `${sign}${abs.toFixed(abs >= 100 ? 0 : 1)}`;
    }

    const state = {
        range: '90d',
        assetClass: 'all',
        equityMode: 'all', // 'all' | 'dry_run' | 'testnet' | 'live' (used when assetClass === 'us_equity')
        includeFunding: false,
        timeMode: 'weekday', // 'weekday' | 'hour'
        loading: false,
        error: '',
        data: null,
        calendarInstance: null,
        initialized: false,
    };

    function getAuthHeaders() {
        const token = window.monitor?.authToken || localStorage.getItem('auth_token') || localStorage.getItem('authToken') || '';
        return token ? { Authorization: `Bearer ${token}` } : {};
    }

    function jumpToSymbolChart(symbol, assetClass) {
        const cleanSym = String(symbol || '').replace(/[_-]?USDT$/i, '').toUpperCase();
        if (!cleanSym) return;
        const isEq = assetClass === 'us_equity';
        if (typeof window.monitor?.openTradeSymbol === 'function') {
            window.monitor.openTradeSymbol(cleanSym, { isEquity: isEq });
            return;
        }
        if (window.QuantUI?.AppNav?.go) {
            window.QuantUI.AppNav.go({ tab: 'tab-portfolio', symbol: cleanSym });
        } else {
            document.querySelector('.main-tab-btn[data-tab="tab-portfolio"]')?.click();
        }
        setTimeout(() => {
            if (typeof window.monitor?.setTradeChartSymbolValue === 'function') {
                window.monitor.setTradeChartSymbolValue(cleanSym, { triggerChange: false });
            }
            if (typeof window.monitor?.loadTradeChart === 'function') {
                void window.monitor.loadTradeChart();
            }
            const chartEl = document.getElementById('trade-kline-chart') || document.getElementById('trade-chart-container');
            chartEl?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        }, 180);
    }

    function buildShell() {
        root.replaceChildren();
        const shell = make('div', 'anl-shell');
        shell.innerHTML = `
            <section class="anl-card">
                <div class="anl-header">
                    <div class="anl-title-group">
                        <h1 class="anl-title" id="anl-page-title"></h1>
                        <p class="anl-subtitle" id="anl-page-subtitle"></p>
                    </div>
                    <div class="anl-filters">
                        <div class="anl-seg" id="anl-range-seg" role="group">
                            <button type="button" class="anl-seg-btn" data-anl-range="month"></button>
                            <button type="button" class="anl-seg-btn" data-anl-range="30d"></button>
                            <button type="button" class="anl-seg-btn" data-anl-range="90d"></button>
                            <button type="button" class="anl-seg-btn" data-anl-range="ytd"></button>
                            <button type="button" class="anl-seg-btn" data-anl-range="all"></button>
                        </div>
                        <div class="anl-seg" id="anl-asset-seg" role="group">
                            <button type="button" class="anl-seg-btn" data-anl-asset="all"></button>
                            <button type="button" class="anl-seg-btn" data-anl-asset="crypto"></button>
                            <button type="button" class="anl-seg-btn" data-anl-asset="us_equity"></button>
                        </div>
                        <div class="anl-seg" id="anl-eq-mode-seg" role="group" hidden>
                            <button type="button" class="anl-seg-btn" data-anl-eqmode="all"></button>
                            <button type="button" class="anl-seg-btn" data-anl-eqmode="dry_run"></button>
                            <button type="button" class="anl-seg-btn" data-anl-eqmode="testnet"></button>
                            <button type="button" class="anl-seg-btn" data-anl-eqmode="live"></button>
                        </div>
                        <label class="anl-toggle-pill" id="anl-funding-pill">
                            <input type="checkbox" id="anl-funding-toggle" />
                            <span id="anl-funding-label"></span>
                        </label>
                        <button type="button" id="anl-refresh-btn" class="cyber-btn"></button>
                    </div>
                </div>
                <div id="anl-status-banner" class="anl-status-banner" hidden></div>
                <div id="anl-kpi-grid" class="anl-kpi-grid"></div>
            </section>

            <section class="anl-card">
                <div class="anl-sec-head">
                    <h2 class="anl-sec-title" id="anl-cal-title"></h2>
                    <span class="anl-sec-meta anl-mono" id="anl-cal-meta"></span>
                </div>
                <div id="anl-calendar-mount"></div>
            </section>

            <section class="anl-charts-grid">
                <div class="anl-card">
                    <div class="anl-sec-head">
                        <h2 class="anl-sec-title" id="anl-pnl-chart-title"></h2>
                        <span class="anl-sec-meta anl-mono" id="anl-pnl-chart-meta"></span>
                    </div>
                    <svg id="anl-pnl-chart-svg" class="anl-chart-svg" viewBox="0 0 640 210" preserveAspectRatio="none" role="img"></svg>
                    <div class="anl-chart-foot anl-mono" id="anl-pnl-chart-foot"></div>
                </div>
                <div class="anl-card">
                    <div class="anl-sec-head">
                        <h2 class="anl-sec-title" id="anl-dd-chart-title"></h2>
                        <span class="anl-sec-meta anl-mono" id="anl-dd-chart-meta"></span>
                    </div>
                    <svg id="anl-dd-chart-svg" class="anl-chart-svg" viewBox="0 0 640 210" preserveAspectRatio="none" role="img"></svg>
                    <div class="anl-chart-foot anl-mono" id="anl-dd-chart-foot"></div>
                </div>
            </section>

            <section class="anl-attr-grid">
                <div class="anl-card">
                    <div class="anl-sec-head">
                        <h2 class="anl-sec-title" id="anl-sym-title"></h2>
                        <span class="anl-sec-meta" id="anl-sym-meta"></span>
                    </div>
                    <div id="anl-sym-list" class="anl-bar-list"></div>
                </div>
                <div class="anl-card">
                    <div class="anl-sec-head">
                        <h2 class="anl-sec-title" id="anl-strat-title"></h2>
                        <span class="anl-sec-meta" id="anl-strat-meta"></span>
                    </div>
                    <div id="anl-strat-list" class="anl-bar-list"></div>
                </div>
                <div class="anl-card">
                    <div class="anl-sec-head">
                        <h2 class="anl-sec-title" id="anl-side-time-title"></h2>
                        <div class="anl-seg" id="anl-time-seg">
                            <button type="button" class="anl-seg-btn" data-anl-timemode="weekday"></button>
                            <button type="button" class="anl-seg-btn" data-anl-timemode="hour"></button>
                        </div>
                    </div>
                    <div id="anl-side-grid" class="anl-side-grid"></div>
                    <div id="anl-time-bars" class="anl-time-bars"></div>
                </div>
            </section>
        `;
        root.append(shell);

        // 事件绑定
        root.querySelectorAll('[data-anl-range]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-anl-range');
                if (next && next !== state.range) {
                    state.range = next;
                    syncControlLabels();
                    void refresh();
                }
            });
        });
        root.querySelectorAll('[data-anl-asset]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-anl-asset');
                if (next && next !== state.assetClass) {
                    state.assetClass = next;
                    syncControlLabels();
                    void refresh();
                }
            });
        });
        root.querySelectorAll('[data-anl-eqmode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-anl-eqmode');
                if (next && next !== state.equityMode) {
                    state.equityMode = next;
                    syncControlLabels();
                    void refresh();
                }
            });
        });
        const fundInput = document.getElementById('anl-funding-toggle');
        fundInput?.addEventListener('change', () => {
            state.includeFunding = Boolean(fundInput.checked);
            void refresh();
        });
        document.getElementById('anl-refresh-btn')?.addEventListener('click', () => void refresh());
        root.querySelectorAll('[data-anl-timemode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const mode = btn.getAttribute('data-anl-timemode');
                if (mode && mode !== state.timeMode) {
                    state.timeMode = mode;
                    syncControlLabels();
                    renderTimeDistribution();
                }
            });
        });

        syncControlLabels();
        state.initialized = true;
    }

    function syncControlLabels() {
        const setText = (id, key) => {
            const n = document.getElementById(id);
            if (n) n.textContent = t(key);
        };
        setText('anl-page-title', '数据统计与交易日历');
        setText('anl-page-subtitle', '按完整持仓生命周期聚合实盘已实现盈亏（支持加密合约与美股永续拆分，北京时间 UTC+8 切日）');
        setText('anl-funding-label', '含资金费率');
        setText('anl-refresh-btn', state.loading ? '刷新中...' : '刷新');
        setText('anl-cal-title', '可视化交易日历');
        setText('anl-pnl-chart-title', '每日盈亏与累计净盈亏');
        setText('anl-dd-chart-title', '水下回撤曲线');
        setText('anl-sym-title', '标的盈亏归因');
        setText('anl-sym-meta', '点击标的跳转K线');
        setText('anl-strat-title', '策略 / 渠道归因');
        setText('anl-side-time-title', '多空与时段表现');

        const rangeLabels = { month: '本月', '30d': '近30天', '90d': '近90天', ytd: '今年', all: '全部' };
        root.querySelectorAll('[data-anl-range]').forEach((btn) => {
            const k = btn.getAttribute('data-anl-range');
            btn.textContent = t(rangeLabels[k] || k);
            btn.classList.toggle('is-active', k === state.range);
        });

        const assetLabels = { all: '全部资产', crypto: '加密合约', us_equity: '美股永续' };
        root.querySelectorAll('[data-anl-asset]').forEach((btn) => {
            const k = btn.getAttribute('data-anl-asset');
            btn.textContent = t(assetLabels[k] || k);
            btn.classList.toggle('is-active', k === state.assetClass);
        });

        const timeLabels = { weekday: '按星期', hour: '按时段' };
        root.querySelectorAll('[data-anl-timemode]').forEach((btn) => {
            const k = btn.getAttribute('data-anl-timemode');
            btn.textContent = t(timeLabels[k] || k);
            btn.classList.toggle('is-active', k === state.timeMode);
        });

        const fundPill = document.getElementById('anl-funding-pill');
        const fundInput = document.getElementById('anl-funding-toggle');
        const eqModeSeg = document.getElementById('anl-eq-mode-seg');
        const eqOnly = state.assetClass === 'us_equity';
        if (eqModeSeg) {
            eqModeSeg.hidden = !eqOnly;
            const modeLabels = { all: '全部口径', dry_run: '模拟演练', testnet: '测试网', live: '正式实盘' };
            eqModeSeg.querySelectorAll('[data-anl-eqmode]').forEach((btn) => {
                const k = btn.getAttribute('data-anl-eqmode');
                btn.textContent = t(modeLabels[k] || k);
                btn.classList.toggle('is-active', k === state.equityMode);
            });
        }
        if (fundPill) fundPill.classList.toggle('is-disabled', eqOnly);
        if (fundInput) {
            fundInput.disabled = eqOnly;
            fundInput.checked = !eqOnly && state.includeFunding;
        }
    }

    function renderKpis() {
        const grid = document.getElementById('anl-kpi-grid');
        if (!grid) return;
        grid.replaceChildren();
        const s = state.data?.summary;
        if (!s) return;

        const addKpi = (label, val, sub, tone) => {
            const box = make('div', 'anl-kpi');
            box.append(
                make('span', 'anl-kpi-label', t(label)),
                make('strong', `anl-kpi-val anl-mono ${tone || ''}`, val),
                make('span', 'anl-kpi-sub anl-mono', sub),
            );
            grid.append(box);
        };

        const netTone = s.netPnl > 0 ? 'anl-pos' : s.netPnl < 0 ? 'anl-neg' : 'anl-muted';
        const netSub = state.data?.filters?.includeFunding
            ? `${t('平仓')} ${fmtSigned(s.tradePnl, 'U')} · ${t('资费')} ${fmtSigned(s.totalFunding, 'U')}`
            : `${t('费')} ${Number(s.totalFee || 0).toFixed(2)}U · ${t('资费')} ${fmtSigned(s.totalFunding, 'U')}`;
        addKpi('净实现盈亏', `${fmtSigned(s.netPnl, ' U')}`, netSub, netTone);

        const wrTone = s.winRatePct >= 50 ? 'anl-pos' : s.totalTrades > 0 && s.winRatePct < 40 ? 'anl-neg' : '';
        addKpi(
            '交易胜率 / 笔数',
            s.totalTrades > 0 ? `${s.winRatePct.toFixed(1)}%` : '--',
            `${s.winTrades}${t('胜')} ${s.lossTrades}${t('负')} / ${fmtTrades(s.totalTrades)} · ${t('均持')} ${s.avgHoldingHours}h`,
            wrTone,
        );

        const pfTone = s.profitFactor >= 1.3 ? 'anl-pos' : s.profitFactor > 0 && s.profitFactor < 1 ? 'anl-neg' : '';
        addKpi(
            '利润因子 PF',
            s.totalTrades > 0 ? s.profitFactor.toFixed(2) : '--',
            `${t('均盈')} +${s.avgWin.toFixed(2)} / ${t('均亏')} -${s.avgLoss.toFixed(2)} · E${fmtSigned(s.expectancy, 'U')}`,
            pfTone,
        );

        const dayTone = s.dayWinRatePct >= 50 ? 'anl-pos' : s.tradingDays > 0 && s.dayWinRatePct < 40 ? 'anl-neg' : '';
        addKpi(
            '日胜率 / 交易日',
            s.tradingDays > 0 ? `${s.dayWinRatePct.toFixed(1)}%` : '--',
            `${s.winDays}${t('盈')} ${s.lossDays}${t('亏')} / ${s.tradingDays}${t('天')}`,
            dayTone,
        );

        const bestText = s.bestDay ? `${fmtSigned(s.bestDay.pnl, 'U')}` : '--';
        const worstText = s.worstDay ? `${fmtSigned(s.worstDay.pnl, 'U')}` : '--';
        addKpi(
            '最佳 / 最差单日',
            s.bestDay ? bestText : '--',
            `${t('最差')} ${worstText} · ${t('连胜')}/${t('连亏')} ${s.maxWinStreak}/${s.maxLossStreak}`,
            s.bestDay && s.bestDay.pnl > 0 ? 'anl-pos' : '',
        );

        const ddPct = Math.abs(Number(s.maxDrawdownPct || 0));
        const ddUsdt = Math.abs(Number(s.maxDrawdownUsdt || 0));
        const ddValText = ddPct > 1e-6 ? `-${ddPct.toFixed(2)}%` : (ddUsdt > 1e-6 ? `-${ddUsdt.toFixed(2)} U` : '0.00 U');
        const ddSubUsdt = ddUsdt > 1e-6 ? `-${ddUsdt.toFixed(2)} U` : '0.00 U';
        addKpi(
            '最大回撤 / 夏普',
            ddValText,
            `${ddSubUsdt} · Sharpe ${Number(s.sharpeRatio || 0).toFixed(2)}`,
            ddPct > 15 ? 'anl-neg' : '',
        );
    }

    function renderCalendar() {
        const mountEl = document.getElementById('anl-calendar-mount');
        const metaEl = document.getElementById('anl-cal-meta');
        if (!mountEl || !window.QuantUI?.TradingCalendar || !state.data) return;

        const d = state.data;
        if (metaEl) {
            metaEl.textContent = `${d.summary.tradingDays} ${t('个活跃交易日')} · ${d.summary.totalTrades} ${t('笔平仓')}`;
        }

        const payload = {
            dailySeries: d.dailySeries || [],
            trades: d.trades || [],
            onJumpSymbol: jumpToSymbolChart,
            emptyText: t('当前筛选条件下暂无已平仓交易记录，可切换「全部」时间范围查看历史数据。'),
        };

        if (!state.calendarInstance) {
            state.calendarInstance = window.QuantUI.TradingCalendar.mount(mountEl, {
                defaultView: 'month',
                ...payload,
            });
        } else {
            state.calendarInstance.update(payload);
        }
    }

    function renderDailyAndCumChart() {
        const svg = document.getElementById('anl-pnl-chart-svg');
        const meta = document.getElementById('anl-pnl-chart-meta');
        const foot = document.getElementById('anl-pnl-chart-foot');
        if (!svg) return;
        svg.replaceChildren();
        const series = state.data?.dailySeries || [];
        const ns = 'http://www.w3.org/2000/svg';

        if (!series.length) {
            if (meta) meta.textContent = '--';
            if (foot) foot.textContent = t('暂无每日盈亏数据');
            const txt = document.createElementNS(ns, 'text');
            txt.setAttribute('x', '320');
            txt.setAttribute('y', '110');
            txt.setAttribute('text-anchor', 'middle');
            txt.setAttribute('fill', '#8b9bb4');
            txt.setAttribute('font-size', '13');
            txt.textContent = t('当前区间暂无已平仓交易');
            svg.append(txt);
            return;
        }

        const W = 640, H = 210, PAD_L = 16, PAD_R = 16, PAD_T = 18, PAD_B = 22;
        const plotW = W - PAD_L - PAD_R;
        const plotH = H - PAD_T - PAD_B;

        const allVals = [0];
        for (const p of series) {
            allVals.push(p.pnl, p.cumPnl);
        }
        const minV = Math.min(...allVals);
        const maxV = Math.max(...allVals);
        const span = Math.max(1e-6, maxV - minV);
        const toY = (v) => PAD_T + ((maxV - v) / span) * plotH;
        const zeroY = toY(0);

        // 零轴线
        const axis = document.createElementNS(ns, 'line');
        axis.setAttribute('x1', String(PAD_L));
        axis.setAttribute('x2', String(W - PAD_R));
        axis.setAttribute('y1', zeroY.toFixed(1));
        axis.setAttribute('y2', zeroY.toFixed(1));
        axis.setAttribute('stroke', 'rgba(255,255,255,0.2)');
        axis.setAttribute('stroke-dasharray', '4 3');
        svg.append(axis);

        const step = plotW / Math.max(1, series.length);
        const barW = Math.max(3, Math.min(22, step * 0.62));
        const linePts = [];

        series.forEach((p, idx) => {
            const cx = PAD_L + step * (idx + 0.5);
            const yVal = toY(p.pnl);
            const rect = document.createElementNS(ns, 'rect');
            rect.setAttribute('x', (cx - barW / 2).toFixed(1));
            rect.setAttribute('y', Math.min(zeroY, yVal).toFixed(1));
            rect.setAttribute('width', barW.toFixed(1));
            rect.setAttribute('height', Math.max(1.5, Math.abs(zeroY - yVal)).toFixed(1));
            rect.setAttribute('rx', '1.5');
            rect.setAttribute('fill', p.pnl >= 0 ? 'rgba(0,230,118,0.52)' : 'rgba(255,77,109,0.52)');
            const titleEl = document.createElementNS(ns, 'title');
            titleEl.textContent = `${p.date} · ${t('当日')} ${fmtSigned(p.pnl, ' U')} · ${t('累计')} ${fmtSigned(p.cumPnl, ' U')} (${fmtTrades(p.trades)})`;
            rect.append(titleEl);
            svg.append(rect);

            linePts.push(`${cx.toFixed(1)},${toY(p.cumPnl).toFixed(1)}`);
        });

        if (linePts.length >= 2) {
            const poly = document.createElementNS(ns, 'polyline');
            poly.setAttribute('fill', 'none');
            poly.setAttribute('stroke', '#00f3ff');
            poly.setAttribute('stroke-width', '2.2');
            poly.setAttribute('points', linePts.join(' '));
            svg.append(poly);
        } else if (linePts.length === 1) {
            const [cx, cy] = linePts[0].split(',');
            const dot = document.createElementNS(ns, 'circle');
            dot.setAttribute('cx', cx);
            dot.setAttribute('cy', cy);
            dot.setAttribute('r', '4');
            dot.setAttribute('fill', '#00f3ff');
            svg.append(dot);
        }

        const last = series[series.length - 1];
        if (meta) meta.textContent = `${t('青线：累计净盈亏')} ${fmtSigned(last.cumPnl, ' U')}`;
        if (foot) {
            foot.textContent = `${series[0].date} ~ ${last.date} · ${t('区间范围')} ${fmtSigned(minV, 'U')} ~ ${fmtSigned(maxV, 'U')}`;
        }
    }

    function renderDrawdownChart() {
        const svg = document.getElementById('anl-dd-chart-svg');
        const meta = document.getElementById('anl-dd-chart-meta');
        const foot = document.getElementById('anl-dd-chart-foot');
        if (!svg) return;
        svg.replaceChildren();
        const series = state.data?.dailySeries || [];
        const ns = 'http://www.w3.org/2000/svg';

        if (!series.length) {
            if (meta) meta.textContent = '--';
            if (foot) foot.textContent = t('暂无回撤序列');
            const txt = document.createElementNS(ns, 'text');
            txt.setAttribute('x', '320');
            txt.setAttribute('y', '110');
            txt.setAttribute('text-anchor', 'middle');
            txt.setAttribute('fill', '#8b9bb4');
            txt.setAttribute('font-size', '13');
            txt.textContent = t('当前区间暂无回撤记录');
            svg.append(txt);
            return;
        }

        const W = 640, H = 210, PAD_L = 16, PAD_R = 16, PAD_T = 18, PAD_B = 22;
        const plotW = W - PAD_L - PAD_R;
        const plotH = H - PAD_T - PAD_B;

        const dds = series.map((p) => Number(p.drawdownUsdt || 0)); // <= 0
        const minDd = Math.min(...dds, -0.01);
        const span = Math.max(1e-6, Math.abs(minDd));
        const toY = (v) => PAD_T + (Math.abs(Math.min(0, v)) / span) * plotH;

        // 0 轴顶线
        const topLine = document.createElementNS(ns, 'line');
        topLine.setAttribute('x1', String(PAD_L));
        topLine.setAttribute('x2', String(W - PAD_R));
        topLine.setAttribute('y1', String(PAD_T));
        topLine.setAttribute('y2', String(PAD_T));
        topLine.setAttribute('stroke', 'rgba(255,255,255,0.2)');
        svg.append(topLine);

        const step = series.length > 1 ? plotW / (series.length - 1) : 0;
        const pts = series.map((p, i) => {
            const x = series.length > 1 ? PAD_L + i * step : W / 2;
            return `${x.toFixed(1)},${toY(p.drawdownUsdt).toFixed(1)}`;
        });

        if (series.length >= 2) {
            const area = document.createElementNS(ns, 'polygon');
            area.setAttribute('points', `${PAD_L},${PAD_T} ${pts.join(' ')} ${W - PAD_R},${PAD_T}`);
            area.setAttribute('fill', 'rgba(255,77,109,0.22)');
            svg.append(area);

            const poly = document.createElementNS(ns, 'polyline');
            poly.setAttribute('fill', 'none');
            poly.setAttribute('stroke', '#ff4d6d');
            poly.setAttribute('stroke-width', '2');
            poly.setAttribute('points', pts.join(' '));
            svg.append(poly);
        }

        let worst = series[0];
        for (const p of series) {
            if (p.drawdownUsdt < worst.drawdownUsdt) worst = p;
        }
        const curDd = series[series.length - 1].drawdownUsdt;
        if (meta) meta.textContent = `${t('当前水下')} ${curDd.toFixed(2)} U`;
        if (foot) {
            foot.textContent = worst.drawdownUsdt < 0
                ? `${t('最大已实现回撤')} ${worst.drawdownUsdt.toFixed(2)} U (${worst.date})`
                : t('当前区间已实现曲线无回撤');
        }
    }

    function renderSymbolAttribution() {
        const list = document.getElementById('anl-sym-list');
        if (!list) return;
        list.replaceChildren();
        const rows = (state.data?.bySymbol || []).slice().sort((a, b) => Math.abs(b.netPnl) - Math.abs(a.netPnl)).slice(0, 10);
        if (!rows.length) {
            list.append(make('div', 'anl-empty-small', t('暂无标的归因数据')));
            return;
        }
        const maxAbs = Math.max(...rows.map((r) => Math.abs(r.netPnl)), 0.01);
        for (const r of rows) {
            const row = make('div', 'anl-bar-row is-clickable');
            const nameBox = make('div', 'anl-bar-name');
            const title = make('span', 'anl-bar-title anl-mono', r.symbol);
            if (r.assetClass === 'us_equity') {
                title.append(make('span', 'tcal-asset-tag', t('美股')));
            }
            nameBox.append(
                title,
                make('span', 'anl-bar-meta anl-mono', `${fmtTrades(r.trades)} · ${r.winRatePct}% · PF ${r.profitFactor}`),
            );
            const track = make('div', 'anl-bar-track');
            const fill = make('div', `anl-bar-fill ${r.netPnl >= 0 ? 'is-pos' : 'is-neg'}`);
            fill.style.width = `${Math.max(4, Math.round((Math.abs(r.netPnl) / maxAbs) * 100))}%`;
            track.append(fill);

            const val = make('div', `anl-bar-val anl-mono ${r.netPnl >= 0 ? 'anl-pos' : 'anl-neg'}`, `${fmtSigned(r.netPnl, ' U')}`);
            row.append(nameBox, track, val);
            row.addEventListener('click', () => jumpToSymbolChart(r.symbol, r.assetClass));
            list.append(row);
        }
    }

    function renderStrategyAttribution() {
        const list = document.getElementById('anl-strat-list');
        const meta = document.getElementById('anl-strat-meta');
        if (!list) return;
        list.replaceChildren();
        const rows = state.data?.byStrategy || [];
        if (meta) meta.textContent = `${rows.length} ${t('个策略渠道')}`;
        if (!rows.length) {
            list.append(make('div', 'anl-empty-small', t('暂无策略归因数据')));
            return;
        }
        const maxAbs = Math.max(...rows.map((r) => Math.abs(r.netPnl)), 0.01);
        const labelFn = window.QuantUI?.TradingCalendar?.strategyLabel || ((k) => k);
        for (const r of rows.slice(0, 10)) {
            const row = make('div', 'anl-bar-row');
            const nameBox = make('div', 'anl-bar-name');
            nameBox.append(
                make('span', 'anl-bar-title', labelFn(r.key)),
                make('span', 'anl-bar-meta anl-mono', `${fmtTrades(r.trades)} · ${r.winRatePct}% · PF ${r.profitFactor}`),
            );
            const track = make('div', 'anl-bar-track');
            const fill = make('div', `anl-bar-fill ${r.netPnl >= 0 ? 'is-pos' : 'is-neg'}`);
            fill.style.width = `${Math.max(4, Math.round((Math.abs(r.netPnl) / maxAbs) * 100))}%`;
            track.append(fill);
            const val = make('div', `anl-bar-val anl-mono ${r.netPnl >= 0 ? 'anl-pos' : 'anl-neg'}`, `${fmtSigned(r.netPnl, ' U')}`);
            row.append(nameBox, track, val);
            list.append(row);
        }
    }

    function renderSideComparison() {
        const grid = document.getElementById('anl-side-grid');
        if (!grid || !state.data?.bySide) return;
        grid.replaceChildren();
        const items = [
            { key: 'long', cls: 'is-long', label: t('做多 Long'), stat: state.data.bySide.long },
            { key: 'short', cls: 'is-short', label: t('做空 Short'), stat: state.data.bySide.short },
        ];
        for (const it of items) {
            const box = make('div', `anl-side-box ${it.cls}`);
            const head = make('div', 'anl-side-head');
            head.append(make('span', '', it.label), make('span', 'anl-muted anl-mono', fmtTrades(it.stat.trades)));
            const pnl = make('div', `anl-side-pnl anl-mono ${it.stat.netPnl >= 0 ? 'anl-pos' : 'anl-neg'}`, `${fmtSigned(it.stat.netPnl, ' U')}`);
            const meta = make('div', 'anl-side-meta anl-mono', `${t('胜率')} ${it.stat.winRatePct}% · PF ${it.stat.profitFactor}`);
            box.append(head, pnl, meta);
            grid.append(box);
        }
    }

    function renderTimeDistribution() {
        const box = document.getElementById('anl-time-bars');
        if (!box || !state.data) return;
        box.replaceChildren();

        let buckets = [];
        if (state.timeMode === 'hour') {
            box.classList.add('is-hours');
            // 聚合为 12 个 2 小时段，桌面与窄屏都能清爽显示
            const hours = state.data.byHour || [];
            for (let i = 0; i < 24; i += 2) {
                const a = hours[i] || { trades: 0, wins: 0, netPnl: 0 };
                const b = hours[i + 1] || { trades: 0, wins: 0, netPnl: 0 };
                buckets.push({
                    label: `${String(i).padStart(2, '0')}`,
                    title: `${String(i).padStart(2, '0')}:00-${String(i + 2).padStart(2, '0')}:00 CST`,
                    trades: a.trades + b.trades,
                    netPnl: a.netPnl + b.netPnl,
                });
            }
        } else {
            box.classList.remove('is-hours');
            const wdNames = [t('一'), t('二'), t('三'), t('四'), t('五'), t('六'), t('日')];
            const wds = state.data.byWeekday || [];
            for (let i = 0; i < 7; i++) {
                const w = wds[i] || { trades: 0, wins: 0, netPnl: 0 };
                buckets.push({
                    label: wdNames[i],
                    title: `${t('周')}${wdNames[i]} · ${fmtTrades(w.trades)}`,
                    trades: w.trades,
                    netPnl: w.netPnl,
                });
            }
        }

        const maxAbs = Math.max(...buckets.map((b) => Math.abs(b.netPnl)), 0.01);
        for (const b of buckets) {
            const col = make('div', 'anl-time-col');
            col.title = `${b.title} · ${fmtSigned(b.netPnl, ' U')} (${fmtTrades(b.trades)})`;
            col.append(
                make(
                    'span',
                    `anl-time-val anl-mono ${b.trades === 0 ? 'anl-muted' : b.netPnl >= 0 ? 'anl-pos' : 'anl-neg'}`,
                    b.trades > 0 ? fmtCompact(b.netPnl) : '0',
                ),
            );
            const stickWrap = make('div', 'anl-time-stick-wrap');
            const stick = make(
                'div',
                `anl-time-stick ${b.trades === 0 ? 'is-flat' : b.netPnl >= 0 ? 'is-pos' : 'is-neg'}`,
            );
            const hPct = b.trades > 0 ? Math.max(10, Math.round((Math.abs(b.netPnl) / maxAbs) * 100)) : 6;
            stick.style.height = `${hPct}%`;
            stickWrap.append(stick);
            col.append(stickWrap, make('span', 'anl-time-lbl anl-mono', b.label));
            box.append(col);
        }
    }

    function renderAll() {
        syncControlLabels();
        const banner = document.getElementById('anl-status-banner');
        if (banner) {
            banner.hidden = !state.error;
            banner.textContent = state.error;
        }
        if (!state.data) return;
        renderKpis();
        renderCalendar();
        renderDailyAndCumChart();
        renderDrawdownChart();
        renderSymbolAttribution();
        renderStrategyAttribution();
        renderSideComparison();
        renderTimeDistribution();
    }

    async function refresh() {
        if (!state.initialized) buildShell();
        state.loading = true;
        state.error = '';
        syncControlLabels();
        try {
            const params = new URLSearchParams({
                range: state.range,
                assetClass: state.assetClass,
                includeFunding: state.includeFunding ? '1' : '0',
            });
            if (state.assetClass === 'us_equity') {
                params.set('equityMode', state.equityMode || 'all');
            }
            const res = await fetch(`/api/analytics/overview?${params.toString()}`, {
                headers: getAuthHeaders(),
            });
            if (!res.ok) {
                const payload = await res.json().catch(() => ({}));
                throw new Error(payload?.message || `HTTP ${res.status}`);
            }
            state.data = await res.json();
        } catch (err) {
            state.error = `${t('加载数据统计失败：')}${err?.message || err}`;
        } finally {
            state.loading = false;
            renderAll();
        }
    }

    function activate() {
        if (!state.initialized) buildShell();
        return refresh();
    }

    document.addEventListener('quant:locale', () => {
        if (state.initialized) renderAll();
    });

    function openUsEquity(mode) {
        if (!state.initialized) buildShell();
        state.assetClass = 'us_equity';
        if (mode && ['all', 'dry_run', 'testnet', 'live'].includes(mode)) {
            state.equityMode = mode;
        }
        syncControlLabels();
        if (window.QuantUI?.AppNav?.go) {
            window.QuantUI.AppNav.go({ tab: 'tab-analytics' });
        } else {
            document.querySelector('.main-tab-btn[data-tab="tab-analytics"]')?.click();
        }
        return refresh();
    }

    window.QuantAnalytics = {
        activate,
        refresh,
        jumpToSymbolChart,
        openUsEquity,
    };
})();
