(function () {
    'use strict';

    const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;

    function t(text, params) {
        return window.QuantI18n ? window.QuantI18n.t(text, params) : text;
    }

    function isEnglish() {
        return document.documentElement?.lang === 'en-US';
    }

    function parseTs(raw) {
        if (raw == null) return null;
        if (typeof raw === 'number') {
            if (!Number.isFinite(raw) || raw <= 0) return null;
            return raw > 1e12 ? raw : raw * 1000;
        }
        const s = String(raw).trim();
        if (!s) return null;
        if (/^\d+(\.\d+)?$/.test(s)) {
            const n = Number(s);
            if (!Number.isFinite(n) || n <= 0) return null;
            return n > 1e12 ? n : n * 1000;
        }
        const p = Date.parse(s);
        return Number.isFinite(p) ? p : null;
    }

    function toChinaParts(ms) {
        const d = new Date(ms + CHINA_OFFSET_MS);
        const year = d.getUTCFullYear();
        const month = d.getUTCMonth() + 1;
        const day = d.getUTCDate();
        const hh = String(d.getUTCHours()).padStart(2, '0');
        const mm = String(d.getUTCMinutes()).padStart(2, '0');
        const mo = String(month).padStart(2, '0');
        const da = String(day).padStart(2, '0');
        return {
            year,
            month,
            day,
            dateStr: `${year}-${mo}-${da}`,
            monthStr: `${year}-${mo}`,
            timeStr: `${hh}:${mm}`,
        };
    }

    function todayChinaStr() {
        return toChinaParts(Date.now()).dateStr;
    }

    function fmtSigned(val, digits = 2, compact = false) {
        const n = Number(val || 0);
        if (!Number.isFinite(n)) return '0';
        const abs = Math.abs(n);
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        if (compact && abs >= 1000) {
            return `${sign}${(abs / 1000).toFixed(abs >= 10000 ? 1 : 2)}k`;
        }
        const d = compact && abs >= 100 ? 1 : digits;
        return `${sign}${abs.toFixed(d)}`;
    }

    function fmtTrades(n) {
        return isEnglish() ? `${n} tr` : `${n}笔`;
    }

    function fmtDays(n) {
        return isEnglish() ? `${n}d` : `${n}天`;
    }

    function fmtWeekTitle(idx) {
        return isEnglish() ? `Week ${idx}` : `第${idx}周`;
    }

    function fmtPrice(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '--';
        if (n >= 1000) return n.toFixed(2);
        if (n >= 1) return n.toFixed(4);
        return n.toFixed(5);
    }

    function heatLevel(val, maxAbs) {
        const abs = Math.abs(Number(val || 0));
        if (abs <= 1e-9 || maxAbs <= 0) return 0;
        const ratio = abs / maxAbs;
        if (ratio >= 0.72) return 4;
        if (ratio >= 0.42) return 3;
        if (ratio >= 0.16) return 2;
        return 1;
    }

    function strategyLabel(key) {
        const map = {
            midterm_4h_keltner_trail: t('4H Keltner 突破'),
            midterm_4h_ema20_gtx: t('4H EMA20 趋势'),
            midterm_4h_dual_trend: t('4H 双引擎趋势'),
            range_reversion_15m_gtx: t('15m 区间回归'),
            portfolio_ai: t('组合 AI'),
            xsec_momentum: t('横截面动量 (L3/S3)'),
            ibs_rsi2_daily: t('蓝筹恐慌回归 (IBS+RSI2)'),
            crypto_proxy_zscore: t('BTC 跨市场残差 (COIN/MSTR)'),
            us_equity_orb: t('美股 ORB 开盘突破'),
            orb_30m_regular: t('美股 ORB 开盘突破'),
            us_equity_vwap: t('美股 VWAP 回踩'),
            midterm_4h_trend: t('美股 4H 波段'),
            trend_pullback: t('美股 15m 回踩'),
            volatility_breakout: t('美股 15m 突破'),
            us_equity_gap: t('美股跳空策略'),
            us_equity_other: t('美股策略'),
            manual: t('手动交易'),
            external: t('外部同步'),
            medium_term: t('中线策略'),
            short_term: t('短线策略'),
            scalp: t('超短线'),
            long_term: t('长线策略'),
            other: t('其他策略'),
        };
        return map[key] || String(key || '--');
    }

    function exitReasonLabel(reason) {
        const map = {
            take_profit: t('止盈平仓'),
            stop_loss: t('止损平仓'),
            breakeven_stop: t('保本止损'),
            signal_exit: t('策略主动退出'),
            max_holding: t('超时平仓'),
            weekend_guard: t('周末风控平仓'),
            intraday_eod: t('尾盘强平'),
            end_of_test: t('回测结束平仓'),
        };
        return map[reason] || String(reason || '');
    }

    function make(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function normalizeInput(input) {
        const trades = Array.isArray(input?.trades) ? input.trades : [];
        const dailySeries = Array.isArray(input?.dailySeries) ? input.dailySeries : [];

        const dayMap = new Map();
        const ensureDay = (dateStr) => {
            let d = dayMap.get(dateStr);
            if (!d) {
                d = {
                    date: dateStr,
                    pnl: 0,
                    tradePnl: 0,
                    funding: 0,
                    fee: 0,
                    tradesCount: 0,
                    wins: 0,
                    losses: 0,
                    trades: [],
                };
                dayMap.set(dateStr, d);
            }
            return d;
        };

        // 优先导入 dailySeries（用于实盘接口携带资金费率等精确日汇总）
        const hasDailySeries = dailySeries.length > 0;
        if (hasDailySeries) {
            for (const row of dailySeries) {
                if (!row?.date) continue;
                const d = ensureDay(String(row.date));
                d.pnl = Number(row.pnl || 0);
                d.tradePnl = Number(row.tradePnl ?? row.pnl ?? 0);
                d.funding = Number(row.funding || 0);
                d.fee = Number(row.fee || 0);
                d.tradesCount = Number(row.trades || 0);
                d.wins = Number(row.wins || 0);
                d.losses = Number(row.losses || 0);
            }
        }

        for (const raw of trades) {
            const exitMs = parseTs(raw.exitTime ?? raw.closedAt ?? raw.timestamp);
            let dateStr = raw.exitDate ? String(raw.exitDate) : '';
            let timeStr = '';
            if (exitMs !== null) {
                const parts = toChinaParts(exitMs);
                if (!dateStr) dateStr = parts.dateStr;
                timeStr = parts.timeStr;
            }
            if (!dateStr) continue;

            const pnl = Number(raw.pnl ?? raw.netPnlUsdt ?? raw.pnlUsdt ?? 0);
            const fee = Math.abs(Number(raw.fee ?? raw.feeUsdt ?? 0));
            const normalized = {
                symbol: String(raw.symbol || '').replace(/[_-]?USDT$/i, '').toUpperCase() || '--',
                assetClass: raw.assetClass || '',
                side: String(raw.side || 'long').toLowerCase() === 'short' ? 'short' : 'long',
                strategy: raw.strategy || raw.engine || '',
                exitReason: raw.exitReason || '',
                entryPrice: Number(raw.entryPrice || 0),
                exitPrice: Number(raw.exitPrice || 0),
                pnl: Number.isFinite(pnl) ? pnl : 0,
                fee: Number.isFinite(fee) ? fee : 0,
                rMultiple: raw.rMultiple != null && Number.isFinite(Number(raw.rMultiple)) ? Number(raw.rMultiple) : null,
                holdingHours: raw.holdingHours != null && Number.isFinite(Number(raw.holdingHours)) ? Number(raw.holdingHours) : null,
                timeStr,
                exitMs: exitMs || 0,
                closeLegs: Number(raw.closeLegs || 1),
            };

            const d = ensureDay(dateStr);
            d.trades.push(normalized);
            if (!hasDailySeries) {
                d.pnl += normalized.pnl;
                d.tradePnl += normalized.pnl;
                d.fee += normalized.fee;
                d.tradesCount += 1;
                if (normalized.pnl > 0) d.wins += 1;
                else if (normalized.pnl < 0) d.losses += 1;
            }
        }

        for (const d of dayMap.values()) {
            d.trades.sort((a, b) => b.exitMs - a.exitMs);
        }

        // 汇总月度与年度结构
        const monthMap = new Map();
        const yearsSet = new Set();
        for (const d of dayMap.values()) {
            const ym = d.date.slice(0, 7);
            const yr = Number(ym.slice(0, 4));
            const mo = Number(ym.slice(5, 7));
            yearsSet.add(yr);
            let m = monthMap.get(ym);
            if (!m) {
                m = { ym, year: yr, month: mo, pnl: 0, tradePnl: 0, funding: 0, fee: 0, trades: 0, wins: 0, losses: 0, winDays: 0, lossDays: 0, tradingDays: 0 };
                monthMap.set(ym, m);
            }
            m.pnl += d.pnl;
            m.tradePnl += d.tradePnl;
            m.funding += d.funding;
            m.fee += d.fee;
            m.trades += d.tradesCount;
            m.wins += d.wins;
            m.losses += d.losses;
            m.tradingDays += 1;
            if (d.pnl > 0) m.winDays += 1;
            else if (d.pnl < 0) m.lossDays += 1;
        }

        const months = Array.from(monthMap.keys()).sort();
        const years = Array.from(yearsSet).sort((a, b) => b - a);
        return { dayMap, monthMap, months, years };
    }

    function formatMonthTitle(ym) {
        const [y, m] = ym.split('-').map(Number);
        if (isEnglish()) {
            const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            return `${names[(m - 1) % 12] || m} ${y}`;
        }
        return `${y}年${String(m).padStart(2, '0')}月`;
    }

    function shiftMonth(ym, delta) {
        const [y, m] = ym.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    }

    function mount(container, options = {}) {
        if (!container) return null;

        let state = {
            view: options.defaultView === 'year' ? 'year' : 'month',
            currentMonth: options.initialMonth || '',
            selectedDate: null,
            emptyText: options.emptyText || '',
            onJumpSymbol: typeof options.onJumpSymbol === 'function' ? options.onJumpSymbol : null,
            showFundingHint: Boolean(options.showFundingHint),
            data: normalizeInput(options),
        };

        function ensureValidMonth() {
            if (state.currentMonth && /^\d{4}-\d{2}$/.test(state.currentMonth)) return;
            if (state.data.months.length > 0) {
                state.currentMonth = state.data.months[state.data.months.length - 1];
            } else {
                state.currentMonth = todayChinaStr().slice(0, 7);
            }
        }

        function renderDrilldown(day) {
            const box = make('div', 'tcal-drilldown');
            const head = make('div', 'tcal-drill-head');
            const title = make('div', 'tcal-drill-title');
            title.append(
                make('span', 'tcal-mono', day.date),
                make(
                    'span',
                    `tcal-mono ${day.pnl >= 0 ? 'tcal-pos' : 'tcal-neg'}`,
                    `${fmtSigned(day.pnl, 2)} U`,
                ),
                make(
                    'span',
                    'tcal-muted',
                    day.tradesCount > 0
                        ? `${fmtTrades(day.tradesCount)} · ${t('胜率')} ${Math.round((day.wins / day.tradesCount) * 100)}%`
                        : t('当日无平仓交易'),
                ),
            );
            if (Math.abs(day.funding) > 1e-6) {
                title.append(
                    make(
                        'span',
                        `tcal-mono ${day.funding >= 0 ? 'tcal-pos' : 'tcal-neg'}`,
                        `${t('资金费率')} ${fmtSigned(day.funding, 2)} U`,
                    ),
                );
            }
            const closeBtn = make('button', 'tcal-drill-close', t('收起'));
            closeBtn.type = 'button';
            closeBtn.addEventListener('click', () => {
                state.selectedDate = null;
                render();
            });
            head.append(title, closeBtn);
            box.append(head);

            if (!day.trades.length) {
                box.append(make('div', 'tcal-muted', t('该日收益仅来源于资金费率结算，无平仓成交明细。')));
                return box;
            }

            const wrap = make('div', 'tcal-table-wrap');
            const tbl = make('table', 'tcal-table');
            const thead = document.createElement('thead');
            const hr = document.createElement('tr');
            const cols = [
                { label: t('时间 (北京时间)'), num: false },
                { label: t('标的'), num: false },
                { label: t('方向'), num: false },
                { label: t('策略 / 退出'), num: false },
                { label: t('入场 → 平仓价'), num: true },
                { label: t('净盈亏'), num: true },
            ];
            if (state.onJumpSymbol) cols.push({ label: t('操作'), num: true });
            for (const c of cols) {
                hr.append(make('th', c.num ? 'is-num' : '', c.label));
            }
            thead.append(hr);
            tbl.append(thead);

            const tbody = document.createElement('tbody');
            for (const trItem of day.trades) {
                const tr = document.createElement('tr');
                tr.append(make('td', 'tcal-mono tcal-muted', trItem.timeStr || '--'));

                const symTd = make('td', 'tcal-mono');
                symTd.append(make('strong', '', trItem.symbol));
                if (trItem.assetClass === 'us_equity') {
                    symTd.append(make('span', 'tcal-asset-tag', t('美股')));
                }
                tr.append(symTd);

                const sideTd = document.createElement('td');
                sideTd.append(
                    make(
                        'span',
                        `tcal-side-badge ${trItem.side === 'short' ? 'is-short' : 'is-long'}`,
                        trItem.side === 'short' ? t('空') : t('多'),
                    ),
                );
                tr.append(sideTd);

                const detailParts = [];
                if (trItem.strategy) detailParts.push(strategyLabel(trItem.strategy));
                if (trItem.exitReason) detailParts.push(exitReasonLabel(trItem.exitReason));
                if (trItem.closeLegs > 1) detailParts.push(`${trItem.closeLegs}${t('腿合并')}`);
                tr.append(make('td', 'tcal-muted', detailParts.join(' · ') || '--'));

                const priceText =
                    trItem.entryPrice > 0 || trItem.exitPrice > 0
                        ? `${fmtPrice(trItem.entryPrice)} → ${fmtPrice(trItem.exitPrice)}`
                        : '--';
                tr.append(make('td', 'is-num tcal-mono tcal-muted', priceText));

                const pnlTd = make(
                    'td',
                    `is-num tcal-mono ${trItem.pnl >= 0 ? 'tcal-pos' : 'tcal-neg'}`,
                    `${fmtSigned(trItem.pnl, 2)} U${trItem.rMultiple !== null ? ` (${fmtSigned(trItem.rMultiple, 2)}R)` : ''}`,
                );
                tr.append(pnlTd);

                if (state.onJumpSymbol) {
                    const actTd = make('td', 'is-num');
                    const btn = make('button', 'tcal-jump-btn', t('K线'));
                    btn.type = 'button';
                    btn.addEventListener('click', () => state.onJumpSymbol(trItem.symbol, trItem.assetClass));
                    actTd.append(btn);
                    tr.append(actTd);
                }

                tbody.append(tr);
            }
            tbl.append(tbody);
            wrap.append(tbl);
            box.append(wrap);
            return box;
        }

        function renderMonthView(root) {
            ensureValidMonth();
            const ym = state.currentMonth;
            const [year, month] = ym.split('-').map(Number);
            const mStat = state.data.monthMap.get(ym) || {
                pnl: 0,
                tradePnl: 0,
                funding: 0,
                fee: 0,
                trades: 0,
                wins: 0,
                losses: 0,
                winDays: 0,
                lossDays: 0,
                tradingDays: 0,
            };

            // 月度 KPI 摘要条
            const bar = make('div', 'tcal-summary-bar');
            const addChip = (label, val, cls) => {
                const chip = make('div', 'tcal-stat-chip');
                chip.append(
                    make('span', 'tcal-stat-label', label),
                    make('span', `tcal-stat-val tcal-mono ${cls || ''}`, val),
                );
                bar.append(chip);
            };
            addChip(t('本月净盈亏'), `${fmtSigned(mStat.pnl, 2)} U`, mStat.pnl > 0 ? 'tcal-pos' : mStat.pnl < 0 ? 'tcal-neg' : 'tcal-muted');
            addChip(t('交易日'), `${mStat.tradingDays} (${mStat.winDays}${t('盈')}/${mStat.lossDays}${t('亏')})`);
            addChip(t('成交笔数'), `${mStat.trades}`);
            addChip(t('月胜率'), mStat.trades > 0 ? `${((mStat.wins / mStat.trades) * 100).toFixed(1)}%` : '--');
            if (Math.abs(mStat.funding) > 1e-6) {
                addChip(t('月资金费率'), `${fmtSigned(mStat.funding, 2)} U`, mStat.funding >= 0 ? 'tcal-pos' : 'tcal-neg');
            }
            root.append(bar);

            // 构建当月日历格子（周一为一周第一天）
            const firstDowRaw = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0=Sun..6=Sat
            const leadBlanks = firstDowRaw === 0 ? 6 : firstDowRaw - 1;
            const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
            const totalCells = Math.ceil((leadBlanks + daysInMonth) / 7) * 7;
            const todayStr = todayChinaStr();

            // 找出当月最大单日绝对盈亏用于 4 档热力归一化
            let maxAbs = 0;
            for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
                const ds = `${ym}-${String(dayNum).padStart(2, '0')}`;
                const info = state.data.dayMap.get(ds);
                if (info) maxAbs = Math.max(maxAbs, Math.abs(info.pnl));
            }

            const grid = make('div', 'tcal-grid');
            const weekdays = [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')];
            for (const wd of weekdays) {
                grid.append(make('div', 'tcal-weekday-head', wd));
            }
            grid.append(make('div', 'tcal-weekday-head is-week-col', t('周汇总')));

            const weeksCount = totalCells / 7;
            for (let w = 0; w < weeksCount; w++) {
                let weekPnl = 0;
                let weekTrades = 0;
                let weekActiveDays = 0;

                for (let col = 0; col < 7; col++) {
                    const idx = w * 7 + col;
                    const dayNum = idx - leadBlanks + 1;
                    if (dayNum < 1 || dayNum > daysInMonth) {
                        const emptyCell = make('div', 'tcal-cell is-outside');
                        grid.append(emptyCell);
                        continue;
                    }
                    const dateStr = `${ym}-${String(dayNum).padStart(2, '0')}`;
                    const info = state.data.dayMap.get(dateStr);
                    const cell = make('button', 'tcal-cell');
                    cell.type = 'button';
                    cell.dataset.date = dateStr;
                    if (dateStr === todayStr) cell.classList.add('is-today');

                    const top = make('div', 'tcal-cell-top');
                    top.append(make('span', 'tcal-day-num tcal-mono', String(dayNum)));

                    if (info) {
                        weekPnl += info.pnl;
                        weekTrades += info.tradesCount;
                        weekActiveDays += 1;

                        const lvl = heatLevel(info.pnl, maxAbs);
                        if (info.pnl > 0 && lvl > 0) cell.classList.add(`is-pos-${lvl}`);
                        else if (info.pnl < 0 && lvl > 0) cell.classList.add(`is-neg-${lvl}`);

                        cell.classList.add('is-clickable');
                        if (state.selectedDate === dateStr) cell.classList.add('is-selected');

                        if (info.tradesCount === 0 && Math.abs(info.funding) > 1e-6) {
                            top.append(make('span', 'tcal-day-tag', t('资费')));
                        } else if (info.tradesCount > 0) {
                            top.append(make('span', 'tcal-day-tag tcal-mono', fmtTrades(info.tradesCount)));
                        }
                        cell.append(top);

                        cell.append(
                            make(
                                'div',
                                `tcal-day-pnl tcal-mono ${info.pnl > 0 ? 'tcal-pos' : info.pnl < 0 ? 'tcal-neg' : 'tcal-muted'}`,
                                `${fmtSigned(info.pnl, 2, true)}`,
                            ),
                        );
                        const metaText =
                            info.tradesCount > 0
                                ? `${Math.round((info.wins / info.tradesCount) * 100)}% ${t('胜率')}`
                                : t('资金费率');
                        cell.append(make('div', 'tcal-day-meta', metaText));

                        cell.addEventListener('click', () => {
                            state.selectedDate = state.selectedDate === dateStr ? null : dateStr;
                            render();
                        });
                    } else {
                        cell.append(top);
                        cell.disabled = true;
                    }
                    grid.append(cell);
                }

                // 第 8 列：周汇总
                const wCell = make('div', 'tcal-week-cell');
                if (weekActiveDays > 0) {
                    if (weekPnl > 0) wCell.classList.add('is-pos');
                    else if (weekPnl < 0) wCell.classList.add('is-neg');
                }
                wCell.append(make('div', 'tcal-week-title', fmtWeekTitle(w + 1)));
                wCell.append(
                    make(
                        'div',
                        `tcal-week-pnl tcal-mono ${weekActiveDays === 0 ? 'tcal-muted' : weekPnl > 0 ? 'tcal-pos' : weekPnl < 0 ? 'tcal-neg' : 'tcal-muted'}`,
                        weekActiveDays > 0 ? `${fmtSigned(weekPnl, 2, true)} U` : '--',
                    ),
                );
                wCell.append(
                    make(
                        'div',
                        'tcal-week-meta',
                        weekActiveDays > 0 ? `${fmtTrades(weekTrades)} · ${fmtDays(weekActiveDays)}` : t('无交易'),
                    ),
                );
                grid.append(wCell);
            }
            root.append(grid);

            // 若当前选中日期在本月且有数据，渲染钻取明细
            if (state.selectedDate && state.selectedDate.startsWith(ym)) {
                const selectedDay = state.data.dayMap.get(state.selectedDate);
                if (selectedDay) {
                    root.append(renderDrilldown(selectedDay));
                }
            }
        }

        function renderYearMatrix(root) {
            if (!state.data.years.length) {
                root.append(make('div', 'tcal-empty', state.emptyText || t('当前筛选区间内暂无已平仓交易记录')));
                return;
            }

            // 找出最大单月绝对盈亏用于热力归一化
            let maxMonthAbs = 0;
            for (const m of state.data.monthMap.values()) {
                maxMonthAbs = Math.max(maxMonthAbs, Math.abs(m.pnl));
            }

            const wrap = make('div', 'tcal-matrix-wrap');
            const tbl = make('table', 'tcal-matrix');
            const thead = document.createElement('thead');
            const hr = document.createElement('tr');
            hr.append(make('th', 'is-year-col', t('年份')));
            const monthLabels = isEnglish()
                ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
                : ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
            for (const ml of monthLabels) hr.append(make('th', '', ml));
            hr.append(make('th', 'is-total-col', t('全年合计')));
            thead.append(hr);
            tbl.append(thead);

            const tbody = document.createElement('tbody');
            for (const yr of state.data.years) {
                const tr = document.createElement('tr');
                tr.append(make('td', 'tcal-matrix-year tcal-mono', String(yr)));
                let yearPnl = 0;
                let yearTrades = 0;
                let yearWins = 0;
                let hasAny = false;

                for (let mo = 1; mo <= 12; mo++) {
                    const ym = `${yr}-${String(mo).padStart(2, '0')}`;
                    const m = state.data.monthMap.get(ym);
                    const td = make('td', 'tcal-mcell');
                    if (m) {
                        hasAny = true;
                        yearPnl += m.pnl;
                        yearTrades += m.trades;
                        yearWins += m.wins;
                        const lvl = heatLevel(m.pnl, maxMonthAbs);
                        if (m.pnl > 0 && lvl > 0) td.classList.add(`is-pos-${lvl}`);
                        else if (m.pnl < 0 && lvl > 0) td.classList.add(`is-neg-${lvl}`);
                        td.classList.add('is-clickable');
                        td.dataset.month = ym;
                        td.title = `${formatMonthTitle(ym)} · ${fmtSigned(m.pnl, 2)} U (${fmtTrades(m.trades)})`;
                        td.append(
                            make(
                                'div',
                                `tcal-mcell-pnl tcal-mono ${m.pnl > 0 ? 'tcal-pos' : m.pnl < 0 ? 'tcal-neg' : 'tcal-muted'}`,
                                fmtSigned(m.pnl, 2, true),
                            ),
                            make('div', 'tcal-mcell-sub tcal-mono', fmtTrades(m.trades)),
                        );
                        td.addEventListener('click', () => {
                            state.currentMonth = ym;
                            state.view = 'month';
                            state.selectedDate = null;
                            render();
                        });
                    } else {
                        td.append(make('div', 'tcal-muted', '—'));
                    }
                    tr.append(td);
                }

                const totalTd = make('td', 'tcal-mcell is-total');
                if (hasAny) {
                    totalTd.append(
                        make(
                            'div',
                            `tcal-mcell-pnl tcal-mono ${yearPnl > 0 ? 'tcal-pos' : yearPnl < 0 ? 'tcal-neg' : 'tcal-muted'}`,
                            `${fmtSigned(yearPnl, 2, true)} U`,
                        ),
                        make(
                            'div',
                            'tcal-mcell-sub tcal-mono',
                            yearTrades > 0 ? `${fmtTrades(yearTrades)} · ${Math.round((yearWins / yearTrades) * 100)}%` : '0',
                        ),
                    );
                } else {
                    totalTd.append(make('div', 'tcal-muted', '—'));
                }
                tr.append(totalTd);
                tbody.append(tr);
            }
            tbl.append(tbody);
            wrap.append(tbl);
            root.append(wrap);
            root.append(make('div', 'tcal-hint', t('点击任意有交易的月份格子，可直接钻取该月的逐日交易日历与成交明细。')));
        }

        function render() {
            ensureValidMonth();
            container.replaceChildren();
            const root = make('div', 'tcal-root');

            // 顶部工具条
            const toolbar = make('div', 'tcal-toolbar');
            const left = make('div', 'tcal-toolbar-left');

            const seg = make('div', 'tcal-seg');
            const btnMonth = make('button', `tcal-seg-btn ${state.view === 'month' ? 'is-active' : ''}`, t('月历视图'));
            btnMonth.type = 'button';
            btnMonth.dataset.tcalView = 'month';
            btnMonth.addEventListener('click', () => {
                if (state.view !== 'month') {
                    state.view = 'month';
                    render();
                }
            });
            const btnYear = make('button', `tcal-seg-btn ${state.view === 'year' ? 'is-active' : ''}`, t('月度矩阵'));
            btnYear.type = 'button';
            btnYear.dataset.tcalView = 'year';
            btnYear.addEventListener('click', () => {
                if (state.view !== 'year') {
                    state.view = 'year';
                    render();
                }
            });
            seg.append(btnMonth, btnYear);
            left.append(seg);

            if (state.view === 'month') {
                const nav = make('div', 'tcal-month-nav');
                const prevBtn = make('button', 'tcal-nav-btn', `‹ ${t('上月')}`);
                prevBtn.type = 'button';
                prevBtn.addEventListener('click', () => {
                    state.currentMonth = shiftMonth(state.currentMonth, -1);
                    state.selectedDate = null;
                    render();
                });
                const label = make('span', 'tcal-month-label tcal-mono', formatMonthTitle(state.currentMonth));
                const nextBtn = make('button', 'tcal-nav-btn', `${t('下月')} ›`);
                nextBtn.type = 'button';
                nextBtn.addEventListener('click', () => {
                    state.currentMonth = shiftMonth(state.currentMonth, 1);
                    state.selectedDate = null;
                    render();
                });
                nav.append(prevBtn, label, nextBtn);

                const latestMonth = state.data.months.length > 0 ? state.data.months[state.data.months.length - 1] : todayChinaStr().slice(0, 7);
                if (state.currentMonth !== latestMonth) {
                    const latestBtn = make('button', 'tcal-nav-btn', t('最新月'));
                    latestBtn.type = 'button';
                    latestBtn.addEventListener('click', () => {
                        state.currentMonth = latestMonth;
                        state.selectedDate = null;
                        render();
                    });
                    nav.append(latestBtn);
                }
                left.append(nav);
            }

            const right = make('div', 'tcal-toolbar-right');
            const legend = make('div', 'tcal-legend');
            legend.append(
                make('span', '', t('盈亏热力')),
                (() => { const s = make('span', 'tcal-legend-dot'); s.style.background = 'rgba(255,77,109,0.55)'; return s; })(),
                (() => { const s = make('span', 'tcal-legend-dot'); s.style.background = 'rgba(255,77,109,0.22)'; return s; })(),
                (() => { const s = make('span', 'tcal-legend-dot'); s.style.background = 'rgba(0,230,118,0.22)'; return s; })(),
                (() => { const s = make('span', 'tcal-legend-dot'); s.style.background = 'rgba(0,230,118,0.58)'; return s; })(),
                make('span', '', t('北京时间 UTC+8')),
            );
            right.append(legend);

            toolbar.append(left, right);
            root.append(toolbar);

            if (state.data.dayMap.size === 0) {
                root.append(make('div', 'tcal-empty', state.emptyText || t('当前筛选区间内暂无已平仓交易记录')));
            } else if (state.view === 'year') {
                renderYearMatrix(root);
            } else {
                renderMonthView(root);
            }

            container.append(root);
        }

        const onLocale = () => render();
        document.addEventListener('quant:locale', onLocale);

        render();

        return {
            update(nextInput = {}) {
                state.data = normalizeInput(nextInput);
                if (nextInput.defaultView === 'year' || nextInput.defaultView === 'month') {
                    state.view = nextInput.defaultView;
                }
                if (nextInput.initialMonth) {
                    state.currentMonth = nextInput.initialMonth;
                } else if (state.data.months.length > 0 && !state.data.monthMap.has(state.currentMonth)) {
                    state.currentMonth = state.data.months[state.data.months.length - 1];
                }
                if (nextInput.emptyText !== undefined) state.emptyText = nextInput.emptyText;
                state.selectedDate = null;
                render();
            },
            setView(v) {
                if (v === 'month' || v === 'year') {
                    state.view = v;
                    render();
                }
            },
            setMonth(ym) {
                if (/^\d{4}-\d{2}$/.test(String(ym || ''))) {
                    state.currentMonth = ym;
                    state.view = 'month';
                    state.selectedDate = null;
                    render();
                }
            },
            destroy() {
                document.removeEventListener('quant:locale', onLocale);
                container.replaceChildren();
            },
        };
    }

    window.QuantUI = window.QuantUI || {};
    window.QuantUI.TradingCalendar = { mount, strategyLabel, exitReasonLabel };
})();
