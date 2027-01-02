(() => {
    const byId = id => document.getElementById(id);
    const get = id => byId('pm-' + id);
    const panel = byId('portfolio-monitor'), button = byId('portfolio-open-monitor');
    const page = byId('tab-portfolio'), workspace = byId('dashboard-workspace');
    if (!panel || !button || !page || !workspace) return;
    const t = (...args) => window.QuantI18n.t(...args);
    const num = n => Number.isFinite(n) ? String(n) : '—';
    const ms = n => Number.isFinite(n) && n >= 0 ? n + ' ms' : '—';
    const clock = n => new Date(n).toLocaleString(document.documentElement.lang, {
        month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
    });
    const modes = { execute:'组合执行', shadow:'影子模式', legacy:'传统模式' };
    const triggerNames = { hybrid:'混合驱动', event:'仅扫描事件', periodic:'仅周期' };
    const labels = {
        pre_submit:'提交前复核',
        preflight:'执行预检',
        validation:'方案校验',
        reservation:'风险预留',
        submission:'委托提交',
        reconciliation:'回执核验',
        quote:'盘口报价',
        leverage:'杠杆复核',
        recheck:'下单复核',
        submitting:'提交中',
        failed:'失败',
        filled:'已成交',
        equity_signal_expired:'美股开仓信号已过期',
        equity_clock_invalid:'美股信号时间无效',
        equity_session_changed:'美股交易时段已切换',
        equity_bar_changed:'已跨越美股入场周期',
        equity_quote_stale:'美股盘口报价已过期',
        equity_price_changed:'美股开仓价格偏移过大',
        equity_source_bar_stale:'美股信号来源已过期',
        equity_orb_window_closed:'开盘突破时段已结束',
        midterm_4h_signal_expired:'4H 入场信号已过期',
        midterm_4h_quote_stale:'4H 盘口报价已过期',
        other:'其他执行原因',
        resting:'挂单中',cancelled:'已撤单',partially_filled:'部分成交',portfolio_cancel:'组合决定撤单',
        portfolio_unbound_evidence:'快照或证据编号不匹配，计划未通过校验',portfolio_reprice:'已撤单，等待重新报价',
        portfolio_disabled:'组合挂单已停用',ttl_expired:'挂单到期',
        planning:'评估中', validated:'已校验', reserved:'已预留', sending:'发单中',
        closed:'已平仓', active:'止损生效', portfolio_expired:'已过期', portfolio_shadow:'影子模式',
        portfolio_provider_failed:'模型请求失败', portfolio_model_timeout:'模型响应超时',
        portfolio_output_truncated:'模型输出被截断',
        portfolio_incomplete:'模型响应不完整', portfolio_empty_response:'模型响应为空',
        portfolio_changed:'决策条件已变化', portfolio_invalid_plan:'组合方案格式无效',
        portfolio_audit_failed:'审计记录失败', portfolio_execution_unavailable:'组合执行不可用',
        portfolio_execution_failed:'组合执行失败', portfolio_resting:'组合限价挂单已提交',
        portfolio_candidate_scope:'候选范围不匹配', portfolio_review_scope:'持仓复核范围不匹配',
        portfolio_order_scope:'挂单复核范围不匹配', portfolio_scope:'组合执行范围不匹配',
        portfolio_entry_blocked:'开仓受组合规则限制', portfolio_entry_method:'挂单价格或权限无效',
        portfolio_entry_method_disabled:'组合挂单方式未启用', portfolio_entry_limit_invalid:'挂单入场价无效',
        portfolio_entry_budget:'开仓超出风控预算', portfolio_exit_evidence:'平仓依据不满足要求',
        portfolio_invalid_wait:'等待复评参数无效', portfolio_invalid_review_rule:'持仓复核规则无效',
        portfolio_selection_conflict:'候选选择冲突', portfolio_stale_plan:'组合计划已过期',
        portfolio_plan_expired:'组合计划已过期', portfolio_signal_expired:'扫描信号已过期',
        portfolio_entry_deadline:'已超出开仓时效窗口', portfolio_quote_unavailable:'执行前盘口不可用',
        portfolio_quote:'执行前盘口超出授权区间', portfolio_quote_stale:'执行前盘口已过期', portfolio_price_changed:'执行前报价偏离过大',
        portfolio_leverage_changed:'授权杠杆已变化', portfolio_execution_type:'保护限价执行方式不可用',
        portfolio_exit_changed:'平仓前持仓状态已变化', portfolio_inventory_changed:'账本与持仓已变化',
        portfolio_review_incomplete:'持仓复核未完成', portfolio_exit_unverified:'平仓结果待核验',
        settled:'已结清', released:'已释放', uncertain:'待核验', rejected:'已拒绝',
        reviewed:'已评估', shadow:'影子模式', reviewing:'评估中', check_required:'待核验',
        expired:'已过期', protected:'止损已核验', closed_after_fill:'成交后已平仓', unfilled:'未成交',
        no_eligible_entry:'无合格候选', no_actionable_review:'持仓正常免调模型', portfolio_momentum_decay:'持仓动量衰退退出', execution_market_gate:'行情拦截',
        budget_changed:'可用预算已变化', request_changed:'订单参数已变化', price_changed:'报价已变化',
        stale_account:'账户快照已过期', stale_plan:'组合计划已过期', book_changed:'持仓或预留已变化',
        event_blocked:'事件风控拦截', strategy_changed:'决策条件已变化', lease_required:'调度授权失效',
        open_execution_error:'开仓执行失败', open_execution_uncertain:'开仓结果待核验',
        post_only_rejected:'被动挂单被盘口拒绝', execution_scope_changed:'执行范围已变化',
        risk_writer_busy:'风控写入锁正忙', risk_writer_expired:'风控写入锁已过期',
        risk_reservation_pending:'存在待结清风控预留', action_pending:'存在待确认仓位操作',
        quant_pending:'量化存在待确认委托', resting_pending:'存在待确认挂单',
        reservation_unavailable:'风控预留不可用', execution_busy:'执行通道正忙',
        symbol_action_busy:'该标的正在执行其他操作', invalid_amount:'下单金额无效',
        invalid_leverage:'杠杆配置无效', shared_leverage_limit:'超出共享杠杆上限',
        trade_state_check_failed:'交易状态自检未通过', check_failed:'风控校验未通过',
        risk_budget_exceeded:'超出单笔风险预算', final_exposure_limit:'超出最终敞口上限',
        order_busy:'订单状态锁正忙', order_scope:'挂单归属范围不匹配',
        pending_reconciliation:'待对账恢复', interrupted:'执行中断', expired_before_send:'发单前计划已过期',
        price_ran_away:'偏离挂单价格', structure_invalidated:'入场结构失效',
        entry_window_wait:'等待入场窗口', execution_market_timing:'等待入场时机',
        receipt_pending:'回执待核验', entry_denied:'开仓被拒绝', portfolio_review:'已评估',
        review_position_changed:'评估期间仓位已变化',
        paused:'保护暂停', running:'运行中', done:'已结束', stale:'心跳超时',
    };
    window.QuantUI.executionLabel = key => Object.hasOwn(labels, key) ? t(labels[key]) : null;
    const label = key => window.PortfolioAuditBridge?.label(key) || window.QuantUI.executionLabel(key) || key || '—';
    const verdict = r => r.audit && window.PortfolioAuditBridge
        ? [...new Set([window.PortfolioAuditBridge.outcomeLabel(r), r.reason && label(r.reason)].filter(Boolean))].join(' · ')
        : label(r.reason || r.status);
    const direction = row => row.symbol ? row.symbol + ' ' + (row.side==='long' ? t('做多') : row.side==='short' ? t('做空') : '')
        : row.choice==='cash' ? t('保留现金') : row.choice==='keep' ? t('维持持仓') : '—';
    let data, updated, timer, pending, failed=false, only=false;
    const aiPage = byId('tab-ai-logs');
    const visible = () => !document.hidden && !workspace.hidden &&
        (aiPage.classList.contains('active') || (!panel.hidden && page.classList.contains('active')));
    function render() {
        const table = get('rows');
        get('sync').textContent = failed ? t('监控刷新失败') : updated ? t('更新于 {time}', {time:clock(updated)}) : t('读取监控中');
        get('sync').classList.toggle('text-yellow',failed);
        get('mode').textContent = data ? [t(data.network==='testnet'?'测试网':'正式网'), t(modes[data.mode] || '未知模式'), data.state && label(data.state)].filter(Boolean).join(' · ') : '';
        if (data?.mode !== 'legacy' && triggerNames[data?.trigger]) get('mode').textContent += ' · '+t(triggerNames[data.trigger]);
        get('scope').textContent = !data ? '' : data.start && data.end
            ? t('连续测试 {start} 至 {end} · 每 5 秒刷新', {start:clock(data.start),end:clock(data.end)})
            : t('最近 50 轮 · 每 5 秒刷新 · 数据截至 {time}', {time:data.at?clock(data.at):'—'});
        const all = data?.rows || [];
        const fill = all.find(r=>r.filled);
        const latest = all[0];
        get('ai-summary').textContent = !data ? get('sync').textContent : [
            get('mode').textContent,
            latest ? t('最近一轮 {time} · {choice} · {status}', {
                time:clock(latest.at),choice:direction(latest),status:verdict(latest)
            }) : t('暂无组合决策记录')
        ].join(' · ');
        for (const k of ['cycles','calls','entries']) get(k).textContent = num(data?.[k]);
        const net = data?.net;
        get('net').textContent = Number.isFinite(net) ? (net>0?'+':'') + net.toFixed(8).replace(/\.?0+$/, '') : '—';
        get('net').classList.toggle('text-green',net>0);
        get('net').classList.toggle('text-red',net<0);
        get('gap').textContent = ms(fill?.gap);
        get('fill').textContent = fill ? direction(fill)+' · '+num(fill.quantity)+' @ '+num(fill.price) : '—';
        get('stop').textContent = num(fill?.stop)+(fill?.stopState ? ' · '+label(fill.stopState) : '');
        get('held').textContent = num(data?.held)+' / '+num(data?.reserved);
        window.QuantI18n.bind(get('count-label'),data?.start?'测试持仓 / 挂单':'快照持仓 / 预留');
        const fragment = document.createDocumentFragment();
        for (const r of all) {
            const issue = r.audit ? r.audit.issue : ['uncertain','failed','rejected','check_required','expired'].includes(r.status) ||
                (r.status==='released' && r.reason!=='unfilled');
            if (only && !r.filled && !issue) continue;
            const tr = document.createElement('tr');
            const fields = [clock(r.at),direction(r),verdict(r),
                r.filled ? num(r.quantity)+' / '+num(r.price) : '—',num(r.stop),ms(r.gap),ms(r.latency)];
            fields.forEach((value,i)=>{
                const td = document.createElement('td');
                td.textContent = value;
                if (i===0 && /^[a-f0-9]{64}$/.test(r.id)) {
                    const link = document.createElement('button');
                    link.type = 'button';
                    link.className = 'pm-cycle';
                    link.textContent = value;
                    link.title = t('查看组合计划');
                    link.addEventListener('click',()=>document.dispatchEvent(
                        new CustomEvent('quant:portfolio-detail',{detail:r.id})
                    ));
                    td.replaceChildren(link);
                    if (r.source) {
                        const source = document.createElement('div');
                        source.className='pm-source';
                        source.textContent = r.source==='scanner' ? t('扫描触发')+' · '+(Array.isArray(r.triggers)?r.triggers:[]).join(' / ')
                            : t(r.source==='periodic'?'周期触发':r.source==='recheck'?'重评触发':'持仓复核');
                        td.append(source);
                    }
                }
                td.dataset.label = get('scroll').querySelectorAll('th')[i].textContent;
                if (i===1 && r.side) td.className = r.side==='long'?'text-green':'text-red';
                if (i===2 && issue) td.className='text-yellow';
                if (i===6 && r.model) td.title=r.model;
                tr.append(td);
            });
            fragment.append(tr);
        }
        if (!fragment.childElementCount) {
            const td = document.createElement('td'), tr = document.createElement('tr');
            td.colSpan=7;
            td.textContent=t(failed?'监控刷新失败':!data?'读取监控中':only?'暂无成交或异常':'暂无组合决策记录');
            tr.className='portfolio-empty-row';
            tr.append(td); fragment.append(tr);
        }
        table.replaceChildren(fragment);
        document.dispatchEvent(new CustomEvent('quant:portfolio-monitor-updated', { detail: { data, failed, updated } }));
    }
    async function refresh() {
        if (!visible() || pending) return;
        clearTimeout(timer);
        const request = pending = new AbortController();
        const timeout = setTimeout(()=>request.abort(),12000);
        get('refresh').disabled=true;
        try {
            const token = window.TradingAuditUI?.getAuthToken?.() || sessionStorage.getItem('auth_token') || localStorage.getItem('auth_token');
            const res = await fetch('/api/decision-dispatch/portfolio/monitor',{
                cache:'no-store', signal:request.signal, headers:token?{Authorization:'Bearer '+token}:{}
            });
            if (!res.ok) throw Error('monitor');
            const result = await res.json();
            if (!result.success || !Array.isArray(result.rows)) throw Error('monitor');
            if (pending!==request || !visible()) return;
            data=result; updated=Date.now(); failed=false;
        } catch {
            if (pending!==request) return;
            failed=true; data=null; updated=null;
        } finally {
            clearTimeout(timeout);
            if (pending===request) {
                pending=null;
                get('refresh').disabled=false;
                render();
                if (visible()) timer=setTimeout(refresh,5000);
            }
        }
    }
    let deepLink = location.hash === '#portfolio-monitor';
    function sync() {
        if (deepLink && !workspace.hidden) {
            deepLink=false;
            document.querySelector('.main-tab-btn[data-tab="tab-portfolio"]')?.click();
            panel.hidden=false;
            button.setAttribute('aria-expanded','true');
            requestAnimationFrame(()=>panel.scrollIntoView({block:'start'}));
        }
        if (visible()) return refresh();
        clearTimeout(timer);
        pending?.abort(); pending=null;
        get('refresh').disabled=false;
        if (workspace.hidden) {
            data=null; updated=null; failed=false; only=false;
            get('filter').setAttribute('aria-pressed','false');
            panel.hidden=true; button.setAttribute('aria-expanded','false'); render();
        }
    }
    byId('portfolio-scan-link')?.addEventListener('click',()=>{
        deepLink=true;
        sync();
    });
    button.addEventListener('click',()=>{
        panel.hidden=!panel.hidden;
        button.setAttribute('aria-expanded',String(!panel.hidden));
        sync();
        if (!panel.hidden) panel.scrollIntoView({block:'nearest'});
    });
    get('refresh').addEventListener('click',refresh);
    get('filter').addEventListener('click',()=>{
        only=!only; get('filter').setAttribute('aria-pressed',String(only)); render();
    });
    const observer=new MutationObserver(sync);
    observer.observe(page,{attributes:true,attributeFilter:['class']});
    observer.observe(aiPage,{attributes:true,attributeFilter:['class']});
    const showPlans = () => {
        if (!aiPage.classList.contains('active')) byId('ai-logs-tab').click();
        else byId('portfolio-reload')?.click();
        if (window.AiDecisionWorkbench?.openLatestStream) {
            window.AiDecisionWorkbench.openLatestStream();
            return;
        }
        requestAnimationFrame(()=>byId('portfolio-audit').scrollIntoView({block:'start'}));
    };
    get('plans').addEventListener('click',showPlans);
    get('ai-plans').addEventListener('click',showPlans);
    get('ai-monitor').addEventListener('click',()=>{ deepLink=true; sync(); });
    observer.observe(workspace,{attributes:true,attributeFilter:['hidden']});
    document.addEventListener('visibilitychange',sync);
    document.addEventListener('quant:locale',render);
    render();
    sync();
})();
