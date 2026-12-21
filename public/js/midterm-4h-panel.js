(() => {
    const root = document.getElementById('midterm-4h-panel');
    if (!root) return;

    const el = (id) => document.getElementById(`midterm-4h-${id}`);
    const make = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = String(text);
        return node;
    };

    const STATUS_MAP = {
        placed: { label: '已挂 GTX 单', tone: 'ok' },
        filled:{label:'已成交',tone:'ok'},partially_filled:{label:'部分成交',tone:'wait'},cancelled:{label:'已撤单',tone:'wait'},
        native_stop:{label:'原生止损已成交',tone:'ok'},
        native_take_profit:{label:'原生止盈已成交',tone:'ok'},
        reversal_exit_partially_filled:{label:'反转离场部分成交',tone:'wait'},
        reversal_exit_unfilled:{label:'未成交',tone:'wait'},
        receipt_pending: { label: '待核验', tone: 'wait' },
        'blocked:ioc_unfilled': { label: '零成交', tone: 'wait' },
        'blocked:not_submitted': { label: '未提交', tone: 'wait' },
        keltner_filled: { label: 'Keltner 已入场', tone: 'ok' },
        keltner_trail_tightened: { label: '移动止损收紧', tone: 'ok' },
        keltner_timeout_exit: { label: '14天限时离场', tone: 'wait' },
        evaluated: { label: '观察中', tone: '' },
        pending: { label: '等待收盘', tone: '' },
         excluded: {label:'已排除',tone:'wait'},
         not_selected:{label:'未入选',tone:''},
         disabled:{label:'已暂停',tone:''},
        skipped_open_position: { label: '已有持仓', tone: 'wait' },
        skipped_capacity: { label: '并发已满', tone: 'wait' },
        skipped_same_side: { label: '同向上限', tone: 'wait' },
        'blocked:funding_crowding': { label: '费率拥挤拦截', tone: 'wait' },
        reversal_exit: { label: '共振反转离场', tone: 'wait' },
        reversal_exit_failed: { label: '反转离场失败', tone: 'error' },
    };

    function statusMeta(raw) {
        const code = String(raw || 'evaluated');
        if (STATUS_MAP[code]) return STATUS_MAP[code];
        if (code.startsWith('blocked:')) return { label: '风控拦截', tone: 'error' };
        return { label: code, tone: '' };
    }

    function fmtTime(val) {
        if (!val) return '--';
        const d = typeof val === 'number' ? new Date(val) : new Date(val);
        if (Number.isNaN(d.getTime())) return '--';
        try {
            return d.toLocaleString(document.documentElement.lang, {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
                timeZone: 'Asia/Shanghai',
            });
        } catch {
            return d.toLocaleString(document.documentElement.lang, { hour12: false });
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

    function fmtPct(val, digits = 2) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        return `${(n * 100).toFixed(digits)}%`;
    }

    function badge(text, tone = '') {
        const node = make('span', 'quant-badge', text);
        if (tone) node.dataset.tone = tone;
        return node;
    }

    function metricCard(label, value, sub, tone = '') {
        const card = make('div', 'quant-metric');
        card.append(make('span', '', label));
        const strong = make('strong', '', value);
        if (tone) strong.dataset.tone = tone;
        card.append(strong);
        if (sub) card.append(make('small', '', sub));
        return card;
    }

    let inFlight = null;
    let editing = false, environment;
    el('config-panel')?.addEventListener('input', () => { editing = true; });

    function render(data) {
        const stateBadge = el('state-badge');
        if (stateBadge) {
            stateBadge.textContent = data.enabled ? '运行中 · 0 AI 成本' : '已停用';
            stateBadge.dataset.tone = data.enabled ? 'ok' : '';
        }
        const cfgState = el('cfg-state');
        if (cfgState) {
            cfgState.textContent = data.enabled ? '运行中' : '已停用';
            cfgState.dataset.tone = data.enabled ? 'ok' : '';
        }
        if (environment !== data.environment) editing = false;
        environment = data.environment;
        if (!editing) {
        if (el('cfg-enabled')) el('cfg-enabled').value = data.enabled ? 'true' : 'false';
        if (el('cfg-keltner')) el('cfg-keltner').value = data.config?.keltnerEnabled === false ? 'false' : 'true';
        if (el('cfg-ema20')) el('cfg-ema20').value = data.config?.ema20Enabled === false ? 'false' : 'true';
        if (el('cfg-funding-filter') && data.config?.fundingFilterMode) el('cfg-funding-filter').value = data.config.fundingFilterMode;
        if (el('cfg-post-tp1-stop') && data.config?.postTp1StopMode) el('cfg-post-tp1-stop').value = data.config.postTp1StopMode;
        if (el('cfg-reversal-exit')) el('cfg-reversal-exit').value = data.config?.reversalExitEnabled === false ? 'false' : 'true';
        if (el('cfg-mode')) {
             el('cfg-mode').value=data.config?.poolMode || 'fixed';
             updatePoolMode();
         }
         if (el('cfg-symbols') && Array.isArray(data.config?.symbols)) el('cfg-symbols').value = data.config.symbols.join(',');
        if (el('cfg-risk') && data.config?.riskPercent !== undefined) el('cfg-risk').value = String(data.config.riskPercent);
        if (el('cfg-max') && data.config?.maxConcurrent !== undefined) el('cfg-max').value = String(data.config.maxConcurrent);
        if (el('cfg-max-same-side') && data.config?.maxSameSide !== undefined) el('cfg-max-same-side').value = String(data.config.maxSameSide);

        }
        const metricsBox = el('metrics');
        if (metricsBox) {
            metricsBox.replaceChildren();
            const btc = data.btcMacro || {};
            const btcBiasText = btc.bias === 'long' ? '4H 多头' : btc.bias === 'short' ? '4H 空头' : '待扫描';
            const dailyBiasText = btc.dailyBias === 'long' ? '日线多头' : btc.dailyBias === 'short' ? '日线空头' : '日线待读';
            const btcSub = btc.ema20 && btc.ema50
                ? `4H ${fmtPrice(btc.ema20)}/${fmtPrice(btc.ema50)}${btc.dailyEma20 && btc.dailyEma50 ? ` · 1D ${fmtPrice(btc.dailyEma20)}/${fmtPrice(btc.dailyEma50)}` : ''}`
                : '顺 BTC 4H+日线宏观方向入场';
            const posCount = (data.activePositions || []).length;
            const ordCount = (data.activeRestingOrders || []).length;
            const cfg = data.config || {};
            const maxConcurrent = cfg.maxConcurrent ?? 4;
            const maxSameSide = cfg.maxSameSide ?? 2;
            const riskPct = Number.isFinite(Number(cfg.riskPercent)) ? Number(cfg.riskPercent).toFixed(1) : '1.0';
            const frLabel = cfg.fundingFilterMode === 'off' ? '费率滤网关' : cfg.fundingFilterMode === 'abs_block' ? '费率>0.04%拦截' : cfg.fundingFilterMode === 'z_half' ? '费率Z>1.8减半' : '费率Z>2.0拦截';
            const postTp1Label = cfg.postTp1StopMode === 'keep_initial' ? '原止损' : cfg.postTp1StopMode === 'half_risk' ? '-0.5R' : '保本';
            const modeLabel = cfg.keltnerEnabled !== false && cfg.ema20Enabled !== false
                ? '双引擎协同'
                : cfg.keltnerEnabled !== false
                    ? '仅 Keltner 突破'
                    : '仅 EMA20 GTX';
            metricsBox.append(
                metricCard('BTC 宏观滤网（4H / 1D）', `${btcBiasText} · ${dailyBiasText}`, btcSub, btc.bias === 'long' ? 'ok' : btc.bias === 'short' ? 'wait' : ''),
                metricCard('4H 持仓 / 挂单', `${posCount} 持仓 · ${ordCount} 挂单`, `并发 ${maxConcurrent} · 同向≤${maxSameSide} · 风险 ${riskPct}%`),
                metricCard('最近 4H 收盘扫描', fmtTime(data.latestBarClose), `下次 4H 收盘 ${fmtTime(data.nextBarClose)}`),
                metricCard(
                    '双引擎策略与滤网',
                    modeLabel,
                    `Keltner ${cfg.keltnerMult ?? 2.2}ATR / Trail ${cfg.keltnerTrailAtr ?? 2.8}ATR · EMA20 2R平半(${postTp1Label})/${cfg.tpRMultiple ?? 4}R · ${frLabel}`,
                ),
            );
        }

        const activeBox = el('active');
        const activeList = el('active-list');
        const positions = data.activePositions || [];
        const orders = data.activeRestingOrders || [];
        if (activeBox && activeList) {
            activeList.replaceChildren();
            if (positions.length || orders.length) {
                activeBox.hidden = false;
                for (const p of positions) {
                    const row = make('div', 'midterm-4h-active-item');
                    const sideText = p.side === 'short' ? '空' : '多';
                    const engTag = p.strategy === 'midterm_4h_keltner_trail' ? 'Keltner' : 'EMA20';
                    const pnl = Number(p.unrealizedPnl || 0);
                    const tpText = p.strategy === 'midterm_4h_keltner_trail' ? 'Chandelier 追踪' : `止盈 ${fmtPrice(p.takeProfit)}`;
                    row.append(
                        badge(`${engTag} · ${p.symbol} ${sideText} ${p.leverage}x`, pnl >= 0 ? 'ok' : 'error'),
                        make('span', 'mono', `入场 ${fmtPrice(p.entryPrice)} · 现价 ${fmtPrice(p.currentPrice)} · 止损 ${fmtPrice(p.stopLoss)} · ${tpText}`),
                        make('span', 'mono', `浮盈 ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} U`),
                    );
                    activeList.append(row);
                }
                for (const o of orders) {
                    const row = make('div', 'midterm-4h-active-item');
                    const sideText = o.side === 'short' ? '空' : '多';
                    row.append(
                        badge(`挂单 · ${o.symbol} ${sideText} ${o.leverage}x`, 'wait'),
                        make('span', 'mono', `限价 ${fmtPrice(o.limitPrice)} · 止损 ${fmtPrice(o.stopLoss)} · 止盈 ${fmtPrice(o.takeProfit)} · 保证金 ${Number(o.marginUsdt || 0).toFixed(2)} U`),
                        make('span', 'quant-muted', `过期 ${fmtTime(o.expiresAt)}`),
                    );
                    activeList.append(row);
                }
            } else {
                activeBox.hidden = true;
            }
        }

        const exits=el('exits'), list=el('exit-list');
        if(exits && list){
            const recent=(data.recentActions || []).filter(a=>['native_stop','native_take_profit','reversal_exit','reversal_exit_failed','reversal_exit_unfilled','reversal_exit_partially_filled'].includes(a.status)).slice(0,4);
            list.replaceChildren();
            exits.hidden=!recent.length;
            for(const a of recent){
                const row=make('div','midterm-4h-active-item');
                const meta=statusMeta(a.status);
                row.append(make('strong','mono',a.symbol),badge(window.QuantI18n?.t(meta.label) || meta.label,meta.tone),
                    make('span','mono',fmtTime(a.createdAt || a.barClose)));
                if(a.status.startsWith('native_'))row.append(make('span','quant-muted',window.QuantI18n?.t('本地请求未成交') || '本地请求未成交'));
                list.append(row);
            }
        }
        const tbody = el('tbody');
        if (tbody) {
            tbody.replaceChildren();
            const rows = data.symbolsStatus || [];
            if (!rows.length) {
                const tr = make('tr');
                const td = make('td', 'quant-empty', '暂无 4H 扫描记录');
                td.colSpan = 7;
                tr.append(td);
                tbody.append(tr);
            } else {
                for (const item of rows) {
                    const tr = make('tr');
                    const meta = statusMeta(item.status);
                    const m = item.metrics || {};

                    const tdSym = make('td', 'midterm-4h-sym mono', item.symbol);
                    const tdStatus = make('td');
                    tdStatus.append(badge(window.QuantI18n?.t(meta.label) || meta.label, meta.tone));

                    const sideLabel = item.side === 'long' ? '做多' : item.side === 'short' ? '做空' : '--';
                    const tdSide = make('td', item.side === 'long' ? 'midterm-4h-long' : item.side === 'short' ? 'midterm-4h-short' : 'quant-muted', sideLabel);

                    const adxStr = Number.isFinite(m.adx14) ? Number(m.adx14).toFixed(1) : '--';
                    const erStr = Number.isFinite(m.er20) ? Number(m.er20).toFixed(2) : '--';
                    const tdTrend = make('td', 'mono', `${adxStr} / ${erStr}`);

                    const tdDist = make('td', 'mono', m.distancePct !== null && m.distancePct !== undefined ? fmtPct(m.distancePct, 2) : '--');

                    const anchorText = item.limitPrice
                        ? `${fmtPrice(item.limitPrice)} / SL ${fmtPrice(item.stopLoss)} / TP ${fmtPrice(item.takeProfit)}`
                        : m.ema20
                            ? `EMA20 ${fmtPrice(m.ema20)}`
                            : '--';
                    const tdAnchor = make('td', 'mono', anchorText);

                    const receiptText = {
                        native_stop:'本地请求未成交',
                        native_take_profit:'本地请求未成交',
                        receipt_pending:'成交待核验，请勿重复提交',
                        'blocked:ioc_unfilled':'订单已终结，零成交',
                        'blocked:not_submitted':'未提交'
                    }[item.status];
                    const trans = key => window.QuantI18n?.t(key) || key;
                    const reason = item.status === 'keltner_filled' && item.reason?.startsWith('4H IOC 已成交 ')
                        ? '4H IOC ' + trans('已成交') + ' ' + item.reason.slice('4H IOC 已成交 '.length)
                        : receiptText ? trans(receiptText) : window.tradeReceiptLabel(item.status) || trans(item.reason || "");
                    const tdReason = make('td', 'midterm-4h-reason', reason || '--');

                    tr.append(tdSym, tdStatus, tdSide, tdTrend, tdDist, tdAnchor, tdReason);
                    tbody.append(tr);
                }
            }
        }

        const note = el('freshness');
        if (note) {
            const auto=data.config?.poolMode==='auto';
             const list=data.config?.selectedSymbols||[];
             note.textContent = !data.enabled ? '已暂停' : [
                 auto?'自动选币':'指定品种', list.length ? '本轮 '+list.length+' 个 · '+list.join(' · ') : '暂无入选品种',
                 '下次收盘 '+fmtTime(data.nextBarClose)
             ].join('  /  ');
        }
    }

    async function refresh({ notify = false } = {}) {
        if (inFlight) return inFlight;
        const btn = el('refresh');
        const note = el('freshness');
        if (btn) btn.disabled = true;
        if (note) note.textContent = '正在读取 4H 趋势引擎状态…';

        const token = sessionStorage.getItem('auth_token');
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        inFlight = fetch('/api/midterm-4h/status', { headers })
            .then(async (res) => {
                const payload = await res.json();
                if (!res.ok || !payload.success) {
                    throw new Error(payload.message || `HTTP ${res.status}`);
                }
                render(payload);
                if (notify) window.monitor?.showToast?.('4H 趋势引擎', '状态已刷新', 'success');
                return payload;
            })
            .catch((err) => {
                if (note) note.textContent = `4H 引擎状态加载失败：${err.message}`;
                return null;
            })
            .finally(() => {
                inFlight = null;
                if (btn) btn.disabled = false;
            });
        return inFlight;
    }

    el('refresh')?.addEventListener('click', () => {
        void refresh({ notify: true });
    });

    function updatePoolMode() {
         const fixed=el('cfg-mode').value==='fixed';
         el('fixed').hidden=!fixed;
         el('pool-help').textContent=fixed?'仅从全局允许的品种中选择，BTC 只用于判断大盘方向。':'每次 4H 收盘最多选 15 个。切换后下轮重选，BTC 仅判断大盘。';
     }
     el('cfg-mode')?.addEventListener('change',updatePoolMode);
     el('cfg-save')?.addEventListener('click', async () => {
        const btn = el('cfg-save');
        const msg = el('cfg-message');
        const token = sessionStorage.getItem('auth_token');
        if (!token) {
            if (msg) msg.textContent = '请先登录后保存配置。';
            return;
        }
        const payload = {
            enabled: el('cfg-enabled')?.value === 'true',
            keltnerEnabled: el('cfg-keltner')?.value !== 'false',
            ema20Enabled: el('cfg-ema20')?.value !== 'false',
            fundingFilterMode: el('cfg-funding-filter')?.value || 'z_block',
            postTp1StopMode: el('cfg-post-tp1-stop')?.value || 'breakeven',
            reversalExitEnabled: el('cfg-reversal-exit')?.value === 'true',
            poolMode: el('cfg-mode')?.value || 'fixed',
            symbols: el('cfg-symbols')?.value || '',
            riskPercent: Number(el('cfg-risk')?.value),
            maxConcurrent: Number(el('cfg-max')?.value),
            maxSameSide: Number(el('cfg-max-same-side')?.value || 2),
        };
        if (btn) btn.disabled = true;
        if (msg) msg.textContent = '正在保存 4H 中长线引擎配置…';
        try {
            const resp = await fetch('/api/midterm-4h/config', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify(payload),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.success) throw new Error(data.message || `HTTP ${resp.status}`);
            editing = false;
            render(data);
            if (msg) msg.textContent = data.message || '4H 引擎配置已保存。';
            window.monitor?.showToast?.('4H 趋势引擎', '配置已保存并生效', 'success');
        } catch (err) {
            if (msg) msg.textContent = `保存失败：${err.message}`;
        } finally {
            if (btn) btn.disabled = false;
        }
    });

    window.addEventListener('quant:config-updated', () => {
        if (sessionStorage.getItem('auth_token')) void refresh({ notify: false });
    });
    window.midTerm4hPanel = { refresh };
})();
