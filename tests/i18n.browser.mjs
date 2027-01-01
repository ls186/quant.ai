import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://quant.test';
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
const errors = [];
const logins = [];
const writes = [];
let diagnosticReads = 0;
const privateDashboardReads = [];
let accountHalt;
const pendingStop = 'equity_resting_emergency_stop_unconfirmed:NVDAUSDT:fixture-position';
function diagnosticsFixture() {
    const now = Date.now(), at = new Date(now).toISOString();
    const pending = {trades:1, wins:0, verifiedTrades:0, pendingTrades:1, winRatePct:null, profitFactor:null,
        grossPnlUsdt:-1.25, recordedFeesUsdt:0.125, feesUsdt:0.125, netBeforeFundingUsdt:-1.375,
        fundingUsdt:null, netPnlUsdt:null, issues:{funding_unverified:1}};
    const empty = {trades:0, wins:0, verifiedTrades:0, pendingTrades:0, winRatePct:null, profitFactor:null,
        feesUsdt:null, netPnlUsdt:null, issues:{}};
    const channel = {enabled:true, lastActivityAt:at, openPositions:0, activeResting:0};
    return {success:true, diagnostics:{
        state:'degraded', executionAuthorized:false, observedAt:at, expiresAt:new Date(now+30000).toISOString(),
        telemetry:{elP95Ms:12.8,elMaxMs:78,elMeanMs:4.1,rssMb:128,heapUsedMb:82,uptimeSeconds:3720,
            restOk:200,restFailures:0,restErrorRatePct:0,commit:'abcde12',builtAt:at,startedAt:new Date(now-3720000).toISOString()},
        positionsProtection:[],recentIncidents:[],
        checks:[{id:'account_snapshot',label:'账户快照',status:'ok',message:'OK',recovery:''},
            {id:'safety_mode',label:'账户安全状态',status:'blocked',message:pendingStop,recovery:''}],
        channels:[
            {...channel,id:'midterm_4h',label:'4H 中长线直通引擎',mode:'4H',status:'ok',statusText:'在线 · 在持 1 笔',
                navTab:'tab-quant',openPositions:1,perf7d:pending,
                funnel24h:{evaluated:12,signals:4,placed:3,filled:2,executed:2,blocked:1,topBlockReason:null},
                strategies:[
                    {id:'midterm_4h_ema20',label:'EMA20 GTX',perf7d:pending,openPositions:0,activeResting:0,placed:3,filled:1},
                    {id:'midterm_4h_keltner',label:'Keltner',perf7d:empty,openPositions:1,activeResting:0,placed:0,filled:1},
                ]},
            {...channel,id:'portfolio_ai',label:'组合 AI 执行',mode:'execute',status:'warning',statusText:'最近 1 轮受阻',
                navTab:'tab-portfolio',perf7d:empty,
                funnel24h:{evaluated:13,signals:1,filled:0,executed:0,rejected:1,blocked:1,pending:0,topBlockReason:null,
                    timings:{model:{count:13,p50Ms:780,p95Ms:915,maxMs:1225}}},
                recentSelections:[{at,status:'expired',reason:'portfolio_signal_expired',stage:'pre_submit',
                    elapsedMs:2745,signalAgeMs:62000}]},
        ],
    }};
}
let budgetRequest;
let liveFixture=false;
const livePhrase="确认启用组合正式盘实盘执行";
const closes = [];
const position = { symbol: 'BTC_USDT', side: 'long', positionUid: 'fixture-1', quantity: 1,
    leverage: 2, entryPrice: 100, currentPrice: 103, openValue: 50, unrealizedPnl: 3 };
const crypto = {symbol:'SOL', side:'long', positionUid:'sol-1', leverage:1, openValue:40.2515, unrealizedPnl:7.25};
const equities = [
    {symbol:'AAPL', side:'short', positionUid:'aapl-1', assetClass:'us_equity', leverage:2, openValue:11.696, unrealizedPnl:-1.20},
    {symbol:'MSFT', side:'long', positionUid:'msft-1', assetClass:'us_equity', leverage:2, openValue:8.054, unrealizedPnl:0.50},
];
let positionsResponse = {positions:[crypto, ...equities]};
let closeResponse;
let missingAsset;
try {
    const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.routeWebSocket('**/*', socket => socket.close());
    await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin || url.pathname === missingAsset) return route.abort();
        if (!url.pathname.startsWith('/api/')) {
            const path = fileURLToPath(new URL('../public' + (url.pathname === '/' ? '/index.html' : url.pathname), import.meta.url));
            return existsSync(path) ? route.fulfill({ path }) : route.fulfill({ status: 404 });
        }
        if (request.method() !== 'GET') writes.push(url.pathname);
        if (['/api/history', '/api/scanner/symbol-filter'].includes(url.pathname)) {
            privateDashboardReads.push(url.pathname);
            return route.fulfill({ json: { success: true, history: [], config: {} } });
        }
        if (url.pathname === '/api/ops/diagnostics') {
            assert.equal(request.method(),'GET');
            assert.equal(request.headers().authorization,'Bearer mock-session');
            diagnosticReads++;
            return route.fulfill({json:diagnosticsFixture()});
        }
        if (url.pathname === '/api/reports/model-performance') {
            const stats={decisions:7,samples:2,winRate:0.5,netPnl:-0.0345,avgNetPnl:-0.01725,chaseRiskCount:0,chaseRiskRate:0,actionErrors:0};
            return route.fulfill({json:{success:true,basis:'closed_position_net_pnl',
                models:[{...stats,model:'fixture',strategies:['portfolio']}],
                strategies:[{...stats,strategy:'portfolio',models:['fixture'],samples:0}]}});
        }
        if (url.pathname === '/api/logs') {
            const member=request.headers().authorization==='Bearer mock-session';
            const portfolio={id:'b'.repeat(64),source:'scanner',triggerSymbols:'SOL / ETH',mode:'execute',
                model:'fixture',status:'settled',symbol:'SOL',side:'long',price:101,quantity:1,fee:0.00687704};
            return route.fulfill({json:{logs:member?[{timestamp:1700000000000,portfolio}]:[],total:member?1:0}});
        }
        if (url.pathname === '/api/system/mode') return route.fulfill({json: {
            success:true, mode:'trading_loop', tradingLoopsEnabled:true,
        }});
        if (accountHalt && url.pathname === '/api/config/quick/overview') return route.fulfill({json:{
            success:true, runtimeContext:{accountHaltReason:accountHalt.reason},engines:{safetyMode:'pause_new_positions'},
            findings:[{id:'active_account_halt',severity:'error',title:'当前存在活跃账户熔断',detail:accountHalt.reason}],
        }});
        if (accountHalt && url.pathname === '/api/ops/safety-status') return route.fulfill({json:{
            success:true, accountHalt, effectiveSafetyMode:'pause_new_positions',accountRisk:{lossLocked:false},dataQuality:{ok:true},
        }});
        if (url.pathname === '/api/ops/safety-status') return route.fulfill({ json: {
            mode:'trading_loop', tradingLoopsEnabled:true, tradingLoop:{tradingLoopScheduled:true},
            scanner:{isRunning:true,portfolioSource:true}, scannerBridge:{healthy:true,signalBridge:{portfolio:true}}, runtimeLoad:{schedulers:{'portfolio-signal-scan':{stopped:false}}},
            success: true, safetyMode: 'normal', accountRisk: { blockNewByDrawdown: true, drawdownPercent: 12.3 },
            dataQuality: { ok: false, lastProcessAgeMs: 42000 },
        } });
        if (url.pathname === '/api/decision-dispatch/portfolio/monitor') {
            assert.equal(request.headers().authorization, 'Bearer mock-session');
            return route.fulfill({json:{success:true, mode:'execute',trigger:'hybrid',network:'testnet',cycles:2,calls:2,entries:1,
                held:0,reserved:0,net:0.00874866,at:Date.now(),rows:[
                    {id:'b'.repeat(64),at:Date.now(),status:'reviewed',choice:'cash',source:'scanner',triggers:['SOL','ETH']},
                    {at:Date.now(),symbol:'SKL',side:'long',price:0.002281,quantity:7452,filled:true,stop:0.002243,gap:1808,status:'settled',reason:'protected'}
                ]}});
        }
        if(url.pathname==='/api/decision-dispatch/portfolio/abstention'){
            assert.equal(request.method(),'GET');
            return route.fulfill({json:{success:true,now:Date.now(),counts:{eligible:1,defensive:1,selected:0,invalid:0,blocked:0,review:2},
                rows:[{asOf:Date.now(),source:'periodic',symbol:'BTC',side:'long',reason:'risk',action:'wait',state:'scored',baseline:true,bps:-21}]}});
        }
        if (url.pathname === '/api/config/advanced') return route.fulfill({json:{success:true,groups:{},settings:[],revision:'fixture'}});
        if (url.pathname === '/api/decision-dispatch/portfolio/adaptation') {
            assert.equal(request.method(),'GET');
            return route.fulfill({json:{success:true,state:{championVersion:2,autoPromote:true,previousChampionKnobs:{},
                championKnobs:{executionBias:'balanced',riskScale:1,fallbackTpR:3,breakevenMinR:0.8,profitReduceMinR:1,profitCloseMinR:1.8,pyramidAddEnabled:true,pyramidAddMinR:1.4}},
                events:[{reason:'fixture'}],recentPerformance:{totalEvidence:12,minRequiredSamples:20}}});
        }
        if (url.pathname === '/api/decision-dispatch/portfolio') {
            if(request.method()==='PUT'){
                budgetRequest=request.postDataJSON();
                return route.fulfill({json:{success:true,epoch:'changed',policy:budgetRequest.policy}});
            }
            assert.equal(request.headers().authorization,'Bearer mock-session');
            const id=url.searchParams.get('cycleId');
            const cycles=id ? [{id,asOf:Date.now(),mode:'execute',status:'reviewed',
                account:{equity:500,available:490,aiHeld:0,aiSlots:2,aiReserved:0},totals:{gross:0,net:0},
                holdings:[],blocks:[],plan:{preferred:'cash'},candidates:[],actions:[]}] : [];
            return route.fulfill({json:{success:true,epoch:'fixture',executionNetwork:liveFixture?'live':'testnet',executionPhrase:liveFixture?livePhrase:'确认启用组合测试网执行',policy:{mode:liveFixture?'execute':'shadow',riskPercent:0.2,tradeLoss:1,groupLoss:3,accountLoss:8,aiLoss:4,dailyLoss:8,strategyLoss:4,marginLimit:25,leverage:2,controlledA:true,waitRecheck:true},admission:{gates:{hits:43,emitted:20,gradeRejected:3},rows:[{source:'recheck',cycles:2,calls:1,selected:1,intents:1,receipts:1,fills:0}]},executionAvailable:liveFixture,cycles}});
        }
        if (url.pathname === '/api/features') return route.fulfill({ json: { tokenizedStockModule: true } });
        if (url.pathname === '/api/positions') return route.fulfill({json:{success:true, ...positionsResponse}});
        if (url.pathname === '/api/tokenized-stock-contracts/status') return route.fulfill({json:{
            success:true, settings:{executionMode:'live'}, session:{session:'overnight'}, restingOrders:[],
            state:{positions:equities.map(p=>({...p,symbol:p.symbol+'USDT'}))}
        }});
        if (url.pathname === '/api/close-position') {
            closes.push(request.postDataJSON());
            return route.fulfill({ status: closeResponse.state === 'queued' ? 202 : 200, json: closeResponse });
        }
        if (url.pathname === '/api/login') {
            logins.push(request.postDataJSON());
            return logins.at(-1).password === 'valid'
                ? route.fulfill({ json: { success: true, token: 'mock-session' } })
                : route.fulfill({ status: 403, json: { success: false, message: '密码错误' } });
        }
        if (url.pathname === '/api/auth/google/status') return route.fulfill({ json: { enabled: true, bound: false } });
        return route.fulfill({ json: { success: true, positions: [], data: [] } });
    });

    const login = page.locator('#login-modal [data-language-picker]');
    const account = page.locator('#account-menu [data-language-picker]');
    const password = page.locator('#password-input');
    const text = selector => page.locator(selector).textContent();
    await page.goto(origin);
    await password.waitFor();
    assert.equal(await text('#login-title'), '登录交易仪表盘');
    assert.deepEqual(await page.evaluate(() => {
        const missing = [];
        for (const el of document.querySelectorAll('[data-i18n]:not(.config-help-description)')) {
            if (el.children.length || (el.textContent && !Object.hasOwn(QuantEnglish, el.textContent))) missing.push(el.outerHTML);
        }
        for (const [key, value] of Object.entries(QuantEnglish)) {
            const slots = s => (s.match(/\{\w+\}/g) || []).sort().join();
            if (slots(key) !== slots(value)) missing.push(key);
        }
        for (const [key, value] of Object.entries(QuantModuleEnglish)) {
            if (!value.trim() || key.split('@').length !== value.split('@').length) missing.push(key);
        }
        return missing;
    }), []);
    await page.route('**/api/quant-lab/runs?*', route => route.fulfill({ json: { runs: [] } }));
    let labRequest;
    await page.route('**/api/quant-lab/run', route => {
        labRequest = route.request().postDataJSON();
        return route.fulfill({json:{success:false,message:'mock'}});
    });
    await page.evaluate(() => window.quantLabBacktest.activate());
    assert.equal(Number(await page.inputValue('#ql-tpRMultiple')), 4);
    const er = page.locator('#ql-keltnerMinEr');
    await er.evaluate(input => { input.value = '0.31'; });
    await password.fill('wrong');
    await login.selectOption('en-US');
    assert.equal(await password.inputValue(), 'wrong');
    assert.equal(await text('label[for="ql-keltnerMinEr"]'), '4H Keltner minimum ER');
    assert.equal(await er.inputValue(), '0.31');
    assert.equal(labRequest, undefined);
    await Promise.all([
        page.waitForResponse('**/api/quant-lab/run'),
        page.evaluate(() => document.querySelector('#ql-run-btn').click()),
    ]);
    assert.equal(labRequest.config.keltnerMinEr, 0.31);
    assert.equal(labRequest.config.minEr, 0.25);
    assert.equal(labRequest.config.tpRMultiple, 4);
    assert.equal(labRequest.withAiDiagnosis, false);
    assert.equal(await text('#login-title'), 'Sign in to your dashboard');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en-US');
    assert.equal(await page.locator('.main-tabs').getAttribute('aria-label'), 'Main navigation');
    assert.deepEqual(await page.evaluate(() => [
        QuantI18n.message('4H EMA20 最低效率比 (MIDTERM_4H_TREND_MIN_ER)'),
        QuantI18n.message('安全运行模式 (OPERATION_SAFETY_MODE)'),
        QuantI18n.message('未知（0）'),
    ]), ['4H EMA20 minimum ER (MIDTERM_4H_TREND_MIN_ER)', 'Safety mode (OPERATION_SAFETY_MODE)', 'Unknown (0)']);
    assert.equal(await page.locator('#google-login-btn img').count(), 1);
    assert.equal(await page.evaluate(() => QuantI18n.t('未知消息')), '未知消息');
    assert.deepEqual(await page.evaluate(() => {
        // Exercise the runtime matcher rather than only checking placeholder counts.
        const failures = [];
        function sample(s) {
            let i = 0;
            return s.replace(/@/g, () => 'X' + (++i) + 'X');
        }
        for (const [key, expected] of Object.entries(QuantModuleEnglish)) {
            if (QuantI18n.message(sample(key)) !== sample(expected)) failures.push(key);
        }
        return failures;
    }), []);
    await page.click('#btn-confirm');
    await page.waitForFunction(() => document.querySelector('#login-status').textContent.includes('Incorrect password'));
    await login.selectOption('zh-CN');
    assert.equal(await text('#login-status'), '密码错误（再失败 4 次将被封禁 IP）');
    await login.selectOption('en-US');
    assert.equal(await text('#login-status'), 'Incorrect password (Attempts left before IP block: 4)');
    await page.setViewportSize({ width: 360, height: 740 });
    await page.reload();
    await password.waitFor();
    assert.equal(await login.inputValue(), 'en-US');
    assert.deepEqual(privateDashboardReads, [], 'No chart or scanner requests before sign-in');
    assert.equal(await page.locator('#login-modal .modal-content').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const historyReady = page.waitForResponse(r => new URL(r.url()).pathname === '/api/history');
    const symbolsReady = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scanner/symbol-filter');
    await password.fill('valid');
    await page.click('#btn-confirm');
    await Promise.all([historyReady, symbolsReady]);
    await page.locator('#dashboard-workspace').waitFor();
    assert.equal(await text('#login-btn'), 'Sign out');
    assert.equal(await text('#overview-title'), 'Trading overview');
    assert.equal(await page.locator('.main-tab-btn.active').getAttribute('data-tab'), 'tab-dashboard');
    {
        const tabs = page.locator('#dash-pos-tabs');
        const select = tab => tabs.locator(`[data-pos-tab="${tab}"]`).click();
        const counts = () => tabs.locator('.overview-tab-count').allTextContents();
        const summary = () => page.locator('#tab-dashboard .positions-summary-grid .stat-val:visible').allTextContents();
        const symbols = () => page.locator('.overview-positions-body :is([data-dash-symbol],[data-dash-equity-symbol]):visible')
            .evaluateAll(rows => rows.map(row => (row.dataset.dashSymbol || row.dataset.dashEquitySymbol).replace(/_?USDT$/, '')));
        const refresh = async (rows, stale = false) => {
            positionsResponse = {positions:rows, stale};
            await page.evaluate(async () => {
                await window.monitor._requestInflight.get('positions');
                window.monitor._requestCache.delete('positions');
                await window.monitor.loadDashboardPositionsSummary();
            });
        };
        await page.waitForFunction(()=>document.getElementById('dash-equity-counts').textContent === '2 / 0');
        await refresh([crypto, ...equities]);
        assert.deepEqual(await counts(), ['3','1','2','0'], 'Equity module must not add positions already in the account');
        assert.equal(await text('#overview-pnl-caption'), '3 open positions');
        assert.deepEqual(await symbols(), ['SOL','AAPL','MSFT']);
        assert.deepEqual(await summary(), ['3','$60.00','+$6.55']);
        await page.setViewportSize({width:390,height:844});
        const sizes = await tabs.locator('[data-pos-tab]').evaluateAll(items => items.map(item => ({
            top:item.offsetTop, height:item.offsetHeight, fits:item.scrollWidth <= item.clientWidth + 1
        })));
        assert.ok(sizes.every(item => item.height >= 44 && item.fits && item.top === sizes[0].top),
            'Mobile position filters must fit on one row with full touch targets');
        await select('crypto');
        assert.deepEqual(await symbols(), ['SOL']);
        assert.deepEqual(await summary(), ['1','$40.25','+$7.25']);
        await select('equity');
        assert.deepEqual(await symbols(), ['AAPL','MSFT']);
        assert.deepEqual(await summary(), ['2','$19.75','-$0.70']);
        assert.equal(await text('#overview-pnl-caption'), '3 open positions');
        await refresh([], true);
        assert.deepEqual(await counts(), ['3','1','2','0'], 'An unavailable snapshot is not a flat account');
        assert.equal(await page.locator('#dash-positions-stale').isVisible(), true);
        await select('crypto');
        assert.deepEqual(await summary(), ['1','$40.25','+$7.25']);
        assert.equal(await page.locator('#dash-positions-stale').isVisible(), true);
        await select('orders');
        assert.deepEqual(await summary(), []);
        assert.deepEqual(await symbols(), []);
        await page.evaluate(() => window.DashboardOverview.syncOpenOrders([
            {symbol:'ETH', side:'long', price:1800, orderType:'LIMIT', tif:'gtx'}
        ]));
        assert.deepEqual(await counts(), ['3','1','2','1']);
        assert.equal(await text('#dash-resting-orders-list .dash-resting-sym'), 'ETH');
        await page.evaluate(() => window.DashboardOverview.syncOpenOrders([]));
        await select('crypto');
        await refresh(equities);
        assert.equal(await page.locator('#dash-positions-stale').isVisible(), false);
        assert.deepEqual(await counts(), ['2','0','2','0']);
        assert.deepEqual(await summary(), ['0','$0.00','+$0.00']);
        assert.deepEqual(await symbols(), []);
        assert.equal(await text('#dash-position-list .dashboard-empty'), 'No open positions');
        // The independent equity snapshot is still non-empty. An empty account must win.
        await refresh([]);
        await select('all');
        assert.deepEqual(await counts(), ['0','0','0','0']);
        assert.deepEqual(await symbols(), []);
        assert.equal(await text('#dash-equity-counts'), '0 / 0');
        assert.equal(await text('#overview-pnl-caption'), 'Open positions');
        // Keep distinct logical positions, apply the asset filter before ranking, and sum beyond the top three.
        await refresh([
            {...equities[0], assetClass:undefined, source:'us_equity', unrealizedPnl:100},
            {...equities[1], assetClass:undefined, riskProfile:'us_equity', unrealizedPnl:200},
            crypto, {...crypto,positionUid:'sol-2',unrealizedPnl:-6},
            position, {...position,symbol:'ETH',positionUid:'eth-1',unrealizedPnl:-1}
        ]);
        await select('crypto');
        assert.deepEqual(await counts(), ['6','4','2','0']);
        assert.deepEqual(await symbols(), ['SOL','SOL','BTC']);
        assert.deepEqual(await summary(), ['4','$180.50','+$3.25']);
        assert.match(await text('#dash-position-list [data-open-portfolio-all]'), /1 more/);
        await account.evaluate(el => {el.value='zh-CN'; el.dispatchEvent(new Event('change'));});
        assert.equal(await text('#overview-pnl-caption'), '6 笔当前未平仓');
        assert.deepEqual(await counts(), ['6','4','2','0']);
        assert.deepEqual(await summary(), ['4','$180.50','+$3.25']);
        await account.evaluate(el => {el.value='en-US'; el.dispatchEvent(new Event('change'));});
        await select('all');
        await refresh([position]);
    }
    for (const width of [1400, 1280, 1181, 1025, 1024, 360]) {
        await page.setViewportSize({ width, height: 740 });
        const clipped = await page.locator('.main-tab-btn:visible').evaluateAll(buttons =>
            buttons.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.innerText));
        assert.deepEqual(clipped, [], `Navigation overflow at ${width}px: ${clipped}`);
    }
    await page.evaluate(() => window.monitor.loadOpsSafetyStatus());
    await page.waitForFunction(()=>document.querySelector('#wallet-mode-badge').textContent.includes('Hybrid'));
    assert.equal(await text('#wallet-mode-badge'), 'Portfolio execution · Hybrid');
    assert.equal(await text('#ops-scanner-status'),'Running');
    assert.equal(await text('#ops-safety-mode'), 'New positions paused');
    assert.equal(await page.evaluate(() => window.monitor.getTradeMarkerText({ type: 'close', pnl: -1.25 })), 'Stop loss/Close -1.25');
    assert.equal(await page.evaluate(() => QuantI18n.message('当日亏损限额（USDT）')), 'Daily loss limit (USDT)');
    assert.match(await text('#overview-risk-reason'), /12.30%.*42s/);
    await page.click('#account-menu-button');
    await account.selectOption('zh-CN');
    assert.equal(await text('#wallet-mode-badge'), '组合执行 · 混合驱动');
    assert.equal(await text('#ops-scanner-status'),'运行中');
    assert.equal(await text('#ops-safety-mode'), '暂停开新仓');
    assert.equal(await page.evaluate(() => window.monitor.getTradeMarkerText({ type: 'close', pnl: -1.25 })), '止损/平 -1.25');
    assert.equal(await page.locator('#ops-safety-mode').getAttribute('title'), '暂停开新仓');
    assert.equal(await text('#overview-risk-reason'), '账户回撤 12.30%，已达禁开线。 · 扫描数据 42 秒未更新');
    assert.ok(await page.locator('#ops-safety-mode').evaluate(el => el.classList.contains('is-danger')));
    assert.equal(await text('#login-btn'), '退出');
    assert.equal(await text('#overview-title'), '交易总览');
    {
        const before = writes.length;
        accountHalt = {reason:pendingStop, closeRequired:false,triggeredAt:'2026-12-30T00:12:34Z'};
        const refreshSafety = () => page.evaluate(async () => {
            window.monitor._requestCache.delete('ops-safety-status');
            await window.monitor.loadOpsSafetyStatus();
        });
        await refreshSafety();
        await page.evaluate(() => window.ConfigQuickCopilot.refresh());
        await page.evaluate(() => document.getElementById('account-halt-recover-btn').click());
        await page.waitForFunction(() => !document.getElementById('account-halt-recover-panel').hidden);
        const lock = page.locator('#ops-loss-lock-status');
        assert.ok(await lock.evaluate(el => el.classList.contains('is-danger') && !el.classList.contains('is-ok')));
        for (const locale of ['zh-CN','en-US','zh-CN']) {
            await account.selectOption(locale);
            for (const selector of ['#overview-risk-reason','#ops-loss-lock-status','#qs-engine-pills','#qs-health-list','#account-halt-recover-state']) {
                const msg = await text(selector);
                assert.match(msg,locale==='zh-CN'?/紧急平仓后.*止损单待核验/:/Verify the stop order after the emergency close/i,selector);
                assert.match(msg,/NVDAUSDT/);
                assert.doesNotMatch(msg,/equity_resting_|fixture-position/);
            }
            assert.equal(await lock.getAttribute('title'),await lock.textContent());
            assert.match(await lock.textContent(),/2026-12-30T00:12:34Z/);
            assert.ok((await text('#account-halt-recover-raw')).includes(pendingStop));
            assert.equal(await page.locator('#account-halt-recover-ack').isChecked(),false);
        }
        await page.evaluate(() => document.getElementById('account-halt-recover-cancel').click());
        accountHalt = {...accountHalt,reason:'equity_resting_emergency_close_unconfirmed:AAPLUSDT:fixture-close'};
        await refreshSafety();
        assert.match(await text('#overview-risk-reason'),/紧急平仓待核验.*AAPLUSDT/);
        assert.doesNotMatch(await text('#overview-risk-reason'),/平仓后/);
        accountHalt = undefined;
        await refreshSafety();
        await account.selectOption('en-US');
        assert.doesNotMatch(await lock.textContent(),/AAPL|NVDA|emergency close|equity_resting_/i);
        assert.match(await lock.textContent(), /Account drawdown 12\.30%, new positions paused/);
        assert.equal(await lock.getAttribute('title'), await lock.textContent());
        assert.ok(await lock.evaluate(el => el.classList.contains('is-danger') && !el.classList.contains('is-ok')));
        await account.selectOption('zh-CN');
        assert.match(await lock.textContent(), /账户回撤 12\.30%，暂停开新仓/);
        assert.equal(writes.length,before,'Inspecting a halt and changing locale must not write or recover');
    }
    assert.equal(await page.evaluate(() => sessionStorage.getItem('auth_token')), 'mock-session');
    await page.evaluate(()=>window.monitor.loadLogsData());
    assert.match(await text('#decision-content'),/组合决策/);
    assert.match(await text('#decision-content'),/0.00687704/);
    assert.doesNotMatch(await text('#decision-meta-simple'),/#0/);
    await account.selectOption('en-US');
    assert.match(await text('#decision-content'),/Portfolio decision/);
    await page.click('#account-menu-button');
    await page.evaluate(() => window.monitor.loadPositionsData());
    assert.equal(await text('#positions-body [data-close-position]'), 'Close');
    assert.equal(await page.locator('#positions-body .portfolio-roe-cell').getAttribute('data-label'), 'ROE');
    await page.evaluate(() => window.monitor.closePosition('BTC_USDT', 'long', 'fixture-1'));
    assert.match(await text('#close-confirm-text'), /Close the position in BTC_USDT/);
    await page.click('#close-confirm-cancel');
    assert.equal(closes.length, 0);
    for (const english of [false, true]) {
        await page.click('#account-menu-button');
        await account.selectOption(english ? 'en-US' : 'zh-CN');
        await page.click('#account-menu-button');
        await page.evaluate(() => window.monitor.loadPositionsData());
        assert.equal(await text('#positions-body [data-close-position]'), english ? 'Close' : '平仓');
        for (const [state, message, expected] of [
            ['queued', '全平请求已受理，等待执行', 'Full close request accepted. Awaiting execution.'],
            ['reduced', '本次减仓已成交，请查看剩余仓位', 'Reduction filled. Check the remaining position.'],
            ['closed', '持仓已全部关闭', 'Position fully closed.'],
        ]) {
            closeResponse = { success: true, state, message, data: { positionStatus: state === 'closed' ? 'closed' : 'open' } };
            await page.evaluate(() => window.monitor.closePosition('BTC_USDT', 'long', 'fixture-1'));
            const response = page.waitForResponse(origin + '/api/close-position');
            await page.click('#close-confirm-confirm');
            await response;
            await page.waitForFunction(() => window.monitor._pendingCloseSymbol === null);
            const toast = page.locator('#toast-container .toast').filter({ hasText: english ? expected : message }).last();
            const title = state === 'closed' ? (english ? 'Position closed' : '持仓已关闭') : (english ? 'Exit progress' : '退出进度');
            assert.ok((await toast.textContent()).startsWith(title));
            assert.equal(await page.locator('#positions-body [data-pos-key]').count(), state === 'closed' ? 0 : 1);
            assert.deepEqual(closes.at(-1), { symbol: 'BTC_USDT', side: 'long', positionUid: 'fixture-1' });
        }
        // A separate fixture starts the second run with the same open position.
        await page.evaluate(() => window.monitor._recentlyClosedSymbols.clear());
    }
    await page.setViewportSize({ width: 1440, height: 980 });
    for (const tab of ['portfolio', 'scan', 'quant', 'tokenized-equities', 'intelligent-backtest', 'ai-logs', 'diagnostics', 'config']) {
        await page.locator(`.main-tab-btn[data-tab="tab-${tab}"]`).click();
        await page.locator(`#tab-${tab}.active`).waitFor();
        if (tab === 'portfolio') {
            await page.setViewportSize({width:390,height:844});
            await page.evaluate(()=>window.scrollTo(0,0));
            await page.waitForFunction(()=> {
                const chart=document.getElementById('trade-kline-chart').getBoundingClientRect();
                const positions=document.querySelector('.portfolio-positions-section').getBoundingClientRect();
                return positions.top < chart.top && chart.top < innerHeight - 150 &&
                    chart.top < document.querySelector('.portfolio-summary').getBoundingClientRect().top;
            });
            await page.setViewportSize({width:1440,height:980});
            await page.click('#portfolio-open-monitor');
            await page.waitForSelector('#pm-rows tr:nth-child(2)');
            assert.equal(await text('#pm-gap'),'1808 ms');
            assert.match(await text('#pm-rows'), /Scanner event · SOL \/ ETH/);
            await page.setViewportSize({width:390,height:844});
            assert(await page.locator('#pm-rows .pm-source').filter({hasText:'Scanner event'}).isVisible());
            await page.setViewportSize({width:1440,height:980});
            assert.equal(await text('#pm-net'),'+0.00874866');
            await page.click('#pm-rows .pm-cycle');
            await page.waitForSelector('#tab-ai-logs.active #ai-detail-body .ph-body');
            assert.match(await text('#ai-detail-title'), /Keep cash|Cash|cash|保留现金/);
            assert.match(await text('#ai-detail-body'), /Risk stance|风险姿态/);
            await page.click('#pm-ai-monitor');
            await page.waitForSelector('#tab-portfolio.active #pm-rows tr:nth-child(2)');
            await page.click('#pm-filter');
            assert.equal(await page.locator('#pm-rows tr').count(),1);
            await page.setViewportSize({width:390,height:844});
            assert(await page.locator('#portfolio-monitor').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
            await page.setViewportSize({width:1440,height:980});
            await page.click('#pm-plans');
            await page.waitForSelector('#tab-ai-logs.active #pm-ai-summary');
            assert.match(await text('#pm-ai-summary'), /Portfolio execution.*Keep cash/);
            await page.click('#pm-ai-monitor');
            await page.waitForSelector('#tab-portfolio.active #portfolio-monitor');
            await page.click('#portfolio-open-monitor');
        }
        if (tab === 'scan') await page.waitForFunction(() => window.scannerManager?._initialized);
        if (tab === 'intelligent-backtest') await page.locator('#ql-prompt').waitFor({ state: 'attached' });
        if (tab === 'diagnostics') {
            const channels = page.locator('#diagnostics-channels-body');
            await channels.locator('tr').nth(1).waitFor();
            const reads = diagnosticReads;
            for (const width of [1440, 360]) {
                await page.setViewportSize({width,height:900});
                for (const locale of ['zh-CN','en-US']) {
                    await page.click('#account-menu-button');
                    await account.selectOption(locale);
                    await page.click('#account-menu-button');
                    assert.equal(await channels.locator('details').count(),2);
                    if (width === 1440 && locale === 'zh-CN') {
                        for (const summary of await channels.locator('details summary').all()) await summary.click();
                    }
                    assert.equal(await channels.locator('details[open]').count(),2);
                    const english = locale === 'en-US';
                    const check = await text('#diagnostics-checks');
                    assert.match(check,english?/Verify the stop order after the emergency close/i:/紧急平仓后.*止损单待核验/);
                    assert.doesNotMatch(check,/equity_resting_|fixture-position/);
                    const body = await channels.innerText();
                    assert.deepEqual(await channels.locator('.diag-pending').allTextContents(),
                        Array(2).fill(english ? 'Pending verification' : '净额待核验'));
                    assert.doesNotMatch(body, /\+0(?:\.0+)?\s*(?:U\b|USDT\b)/);
                    assert.match(body, /-1\.375 U/);
                    assert.match(body, /\+0\.125 U/);
                    assert.ok(body.includes(english ? 'Net before funding' : '资金费前净额'), body);
                    assert.ok(body.includes(english ? 'Funding unverified' : '缺资金费凭证'),body);
                    assert.ok(body.includes(english ? 'Model response' : '模型响应'),body);
                    assert.match(body, /780 \/ 915 ms \(n=13\)/);
                    assert.deepEqual(await channels.locator('.diag-strategy th > span:first-child').allTextContents(),
                        ['EMA20 GTX','Keltner']);
                    assert.doesNotMatch(body,/portfolio_signal_expired|pre_submit/);
                    assert.ok(body.includes(english ? 'Scanner signal expired' : '扫描信号已过期'),body);
                    assert.ok(body.includes(english ? 'Pre-submit check' : '提交前复核'),body);
                    assert.ok(body.includes('62000 ms'),body);
                    if (english) assert.doesNotMatch(body,/\p{Script=Han}/u);
                    assert.equal(await page.locator('.main-tab-btn.active').getAttribute('data-tab'),'tab-diagnostics');
                    const overflow = await channels.locator('tr,td,th,button').evaluateAll(elements =>
                        elements.filter(el => el.scrollWidth > el.clientWidth+1).map(el => el.innerText));
                    assert.deepEqual(overflow,[],`Diagnostic content clipped at ${width}px (${locale})`);
                }
            }
            assert.equal(diagnosticReads,reads,'A locale change must render the cached diagnostics without a new request');
            await page.setViewportSize({width:1440,height:980});
        }
    }
    await page.evaluate(()=>document.querySelector('#portfolio-panel').open=true);
    await page.waitForFunction(()=>document.querySelector('#portfolio-mode').value==='shadow');
    assert.equal(await page.inputValue('#portfolio-riskPercent'),'0.2');
    assert.equal(await page.inputValue('#portfolio-trigger'),'periodic');
    for (const name of ['controlledA','waitRecheck']) {
        assert.equal(await page.inputValue('#portfolio-'+name),'true');
        assert(await page.locator('#portfolio-'+name).isDisabled());
    }
    assert.match(await text('#portfolio-admission'), /Wait recheck/);
    assert.equal(await text('#portfolio-admission .ph-stages:last-child b:last-of-type >> nth=5'),'0');
    assert(await page.locator('#portfolio-trigger').isDisabled());
    assert.equal(await page.locator('#portfolio-trigger option').count(),3);
    assert.equal(await page.locator('#portfolio-mode option[value="execute"]').isDisabled(),true);
    assert.equal(await text('#portfolio-feedback'),'Portfolio settings loaded');
    await page.evaluate(()=>window.TradingAuditUI.openConfigPanel("tab-ai-loop","portfolio-panel"));
    const adapt=page.locator('#portfolio-adaptation-box');
    await adapt.waitFor();
    await page.locator('#toast-container .toast').first().waitFor({state:'hidden',timeout:8000});
    for(const locale of ['zh-CN','en-US']){
        await page.setViewportSize({width:locale==='en-US'?390:1440,height:980});
        await account.evaluate((el,value)=>{el.value=value;el.dispatchEvent(new Event('change'));},locale);
        await page.waitForFunction(()=>document.querySelector('#portfolio-adapt-knobs').textContent.includes('1.4R'));
        assert.match(await adapt.innerText(),locale==='en-US'?/Strategy settings v2/:/策略调整 v2/);
        assert(await page.locator('#portfolio-adapt-toggle').isDisabled());
        assert(await page.locator('#portfolio-adapt-rollback').isDisabled());
        await adapt.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(350);
        assert(await adapt.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        await adapt.screenshot({path:'reports/adaptation-'+locale+'.png'});
    }
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.locator('#portfolio-panel input').count(),15);
    await page.evaluate(()=>document.querySelector('#ai-logs-tab').click());
    await page.click('#ai-tab-review');
    await page.click('#portfolio-assess');
    await page.waitForSelector('#portfolio-study details');
    assert.match(await text('#portfolio-study'),/Median/);
    assert(await page.locator('#portfolio-study').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await page.click('#ai-tab-stream');
    assert(await page.locator('#tab-ai-logs').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await page.click('#portfolio-budget');
    await page.waitForSelector('#portfolio-budget-area');
    assert(await page.locator('#portfolio-budget-area').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    assert(await page.locator('#portfolio-save-budget').isDisabled());
    await page.click('#cfg-edit');
    assert(await page.locator('#portfolio-adapt-toggle').isEnabled());
    assert(await page.locator('#portfolio-adapt-rollback').isEnabled());
    await page.fill('#portfolio-groupLoss','3.25');
    await page.fill('#portfolio-leverage','1');
    assert.match(await text('#portfolio-changes'),/3 → 3.25/);
    page.on('dialog',d=>{errors.push('Unexpected native dialog');void d.dismiss()});
    await page.click('#portfolio-save-budget');
    await page.waitForSelector('#quant-ui-confirm-dialog[open]');
    assert.match(await text('#quant-ui-confirm-detail'),/3 → 3.25/);
    await page.click('#quant-ui-confirm-cancel');
    assert.equal(budgetRequest,undefined);
    await page.click('#portfolio-save-budget');
    await page.click('#quant-ui-confirm-ok');
    await page.waitForFunction(()=>document.querySelector('#portfolio-budget-status').textContent.includes("Budgets saved"));
    assert.equal(budgetRequest.policy.leverage,2);
    assert.equal(budgetRequest.policy.groupLoss,3.25);
    assert.equal(budgetRequest.epoch,'fixture');
    assert.equal(await page.inputValue('#portfolio-leverage'),'1');
    liveFixture=true;
    await page.click('#portfolio-load');
    await page.waitForFunction(()=>document.querySelector('#portfolio-mode').value==='execute');
    await page.fill('#portfolio-groupLoss','3.5');
    const input=page.locator('#quant-ui-confirm-input');
    const ok=page.locator('#quant-ui-confirm-ok');
    await page.click('#portfolio-save-budget');
    await input.waitFor();
    assert.match(await text('#quant-ui-confirm-message'), /mainnet/);
    assert.match(await text('#quant-ui-confirm-detail'), /3\.5/);
    assert(await ok.isDisabled());
    assert(await page.locator('#quant-ui-confirm-dialog').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await input.fill(livePhrase+' ');
    assert(await ok.isDisabled());
    await page.keyboard.press('Escape');
    await input.waitFor({state:'hidden'});
    assert.equal(budgetRequest.policy.groupLoss,3.25);
    await page.click('#portfolio-save-budget');
    await input.waitFor();
    assert.equal(await input.inputValue(),'');
    await input.fill(livePhrase);
    assert(await ok.isEnabled());
    await input.press('Enter');
    await page.waitForFunction(()=>document.querySelector('#portfolio-budget-status').textContent.includes("Budgets saved"));
    assert.equal(budgetRequest.confirmation,livePhrase);
    assert.equal(budgetRequest.policy.groupLoss,3.5);
    assert.equal(await input.inputValue(),'');
    await page.evaluate(()=>{void window.QuantUI.Modal.confirm({message:"Cancel check"})});
    await page.click('#quant-ui-confirm-cancel');
    await page.click('#cfg-edit');
    await page.setViewportSize({width:1440,height:980});
    const phrases = ['初始化数据', '恢复默认参数', '应用配置模板', '导入配置备份', '清空并重置数据', '强制应用', '保留已保护持仓解除熔断', '确认应用配置变更'];
    const remaining = await page.evaluate(allowed => {
        const texts = new Set();
        const inspect = value => {
            if (value && /\p{Script=Han}/u.test(value) && !allowed.includes(value.trim())) texts.add(value.trim());
        };
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (!node.parentElement.closest('script,style,pre,code,textarea,[data-language-picker]')) inspect(node.data);
        }
        for (const el of document.querySelectorAll('[title],[placeholder],[aria-label],[data-label]')) {
            if (el.hasAttribute('data-language-picker')) continue;
            for (const name of ['title', 'placeholder', 'aria-label', 'data-label']) inspect(el.getAttribute(name));
        }
        return [...texts];
    }, phrases.map(phrase => 'Enter exactly ' + phrase));
    assert.deepEqual(remaining, []);
    assert.equal(await page.locator('#backtest-force-confirm-modal').count(),0);

    // Locale changes must preserve drafts, selected enum values and event listeners.
    await page.evaluate(() => {
        document.querySelector('#ql-prompt').value = '测试草稿 BTC';
        const fixture = document.createElement('div');
        fixture.id = 'language-test';
        fixture.innerHTML = '<button>保存并生效</button><pre>交易循环</pre><span></span>';
        fixture.querySelector('button').onclick = () => fixture.dataset.clicked = 'yes';
        document.body.appendChild(fixture);
        fixture.querySelector('span').textContent = '已显示 3 / 5 条';
    });
    const snapshot = () => page.evaluate(() => [...document.querySelectorAll('select:not([data-language-picker]), input, textarea')]
        .map(el => [el.id, el.value, el.checked, el.disabled]));
    assert.equal(await text('#language-test span'), 'Showing 3 / 5 records');
    assert.equal(await text('#language-test pre'), '交易循环');
    await page.click('#account-menu-button');
    const before = await snapshot();
    await account.selectOption('zh-CN');
    assert.equal(await text('#language-test button'), '保存并生效');
    assert.equal(await text('#language-test span'), '已显示 3 / 5 条');
    assert.equal(await page.inputValue('#ql-prompt'), '测试草稿 BTC');
    assert.deepEqual(await snapshot(), before);
    await account.selectOption('en-US');
    assert.deepEqual(await snapshot(), before);
    assert.equal(await text('#language-test button'), 'Save and apply');
    await page.locator('#language-test button').evaluate(el => el.click());
    assert.equal(await page.locator('#language-test').getAttribute('data-clicked'), 'yes');

    // Backtest-only controls survive translation without submitting anything.
    const simulations = [];
    await page.route('**/api/tokenized-stock-contracts/backtest', route => {
        simulations.push(route.request().postDataJSON());
        return route.fulfill({json:{success:false,message:'offline backtest fixture'}});
    });
    await page.evaluate(() => window.usEquityBacktestLab.activate());
    await page.evaluate(()=>{document.getElementById('eql-fee').value='0';document.getElementById('eql-slip').value='3.5';});
    await account.selectOption('zh-CN');
    assert.match(await text('label[for=eql-fee]'), /手续费/);
    await account.selectOption('en-US');
    assert.match(await text('label[for=eql-fee]'), /fee/i);
    assert.equal(simulations.length,0);
    const simulation = page.waitForResponse(r=>r.url().endsWith('/backtest'));
    await page.locator('#eql-run-btn').evaluate(el=>el.click());
    await simulation;
    assert.equal(simulations.length,1);
    assert.equal(simulations[0].includeAiDiagnosis, false);
    assert.equal(simulations[0].feeBpsPerSide,0);
    assert.equal(simulations[0].slippageBpsPerSide,3.5);

    // Mock only. Read-only views must never send an apply request, even on a synthetic click.
    let applications = 0;
    await page.route('**/api/config/capital-scaling/**', route => {
        if (route.request().method() === 'POST') {
            applications++;
            return route.fulfill({status:405,body:''});
        }
        return route.fulfill({json:{success:true,plan:{
            targetCapitalUsdt:500,liveEquityUsdt:500,changedCount:1,canApply:true,changes:[]
        }}});
    });
    await page.evaluate(()=>window.CapitalScaling.refresh());
    assert.equal(await page.locator('#scalp-quant-llm-fallback-enabled').count(),0);
    assert.equal(await page.locator('#tab-backtest-advanced').count(),1);
    assert.equal(await page.locator('#config-categories [data-tab=tab-backtest-advanced]').count(),1);
    await page.evaluate(()=>{
        document.querySelector('.main-tab-btn[data-tab=tab-config]').click();
        document.querySelector('#config-categories [data-tab=tab-account-risk]').click();
    });
    for (const width of [360, 821, 900, 1024, 1440]) {
        await page.setViewportSize({width,height:900});
        await page.waitForSelector('#capital-scaling-card');
        assert(await page.locator('#capital-scaling-card').evaluate(card=>{
            const bounds=card.getBoundingClientRect();
            return bounds.right <= innerWidth && [...card.querySelectorAll('.cs-controls :is(input,button)')].every(e=>{
                const rect=e.getBoundingClientRect();
                return rect.width>0 && rect.right <= bounds.right+1 && rect.left >= bounds.left-1;
            });
        }), 'capital inputs exceed card at width '+width);
    }
    const confirmation = page.locator('#cs-confirm-check'), apply = page.locator('#cs-apply-btn');
    assert(await confirmation.isDisabled());
    await apply.dispatchEvent('click');
    assert.equal(applications,0);
    await page.evaluate(()=>document.querySelector('#cfg-edit').click());
    await confirmation.evaluate(el=>el.click());
    assert(await apply.isEnabled());
    await apply.evaluate(el=>el.click());
    await page.waitForFunction(()=>document.querySelector('#cs-action-status').classList.contains('is-error'));
    assert.equal(applications,1);
    assert.doesNotMatch(await text('#cs-action-status'), /Unexpected end|JSON|SyntaxError/);
    assert(await apply.isDisabled());
    await page.evaluate(()=>document.querySelector('#cfg-edit').click());
    assert(await confirmation.isDisabled());
    await page.click('#login-btn');
    await password.waitFor();
    assert.equal(await page.locator('#dash-position-list [data-dash-symbol]').count(), 0, 'Sign out must clear dashboard positions');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('auth_token')), null);
    assert.deepEqual(logins, [{ password: 'wrong' }, { password: 'valid' }]);
    assert.deepEqual(writes, ['/api/login', '/api/login', ...Array(6).fill('/api/close-position'), ...Array(2).fill('/api/decision-dispatch/portfolio'), '/api/logout']);

    for (missingAsset of ['/locales/en-US.js', '/locales/modules-en-US.js', '/js/shared/module-locale.js', '/js/shared/i18n.js']) {
        await page.reload();
        await password.waitFor();
        assert.equal(await text('#login-title'), '登录交易仪表盘');
        assert.equal(await login.isVisible(), false);
        await password.fill('wrong');
        await page.click('#btn-confirm');
        await page.waitForFunction(() => document.querySelector('#login-status').textContent.includes('密码错误'));
    }
    assert.deepEqual(errors, []);
    console.log('Bilingual modules, catalog, forms, trading actions, persistence and fallback checks passed.');
} finally {
    await browser.close();
}
