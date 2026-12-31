import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://quant.test';
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
const errors = [];
try {
    const page = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.routeWebSocket('**/*', socket => socket.close());
    await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (!url.pathname.startsWith('/api/')) {
            const path = fileURLToPath(new URL('../public' + (url.pathname === '/' ? '/index.html' : url.pathname), import.meta.url));
            return existsSync(path) ? route.fulfill({ path }) : route.fulfill({ status: 404 });
        }
        if (url.pathname === '/api/login')
            return route.fulfill({json:{success:true,token:"mock-session"}});
        assert.equal(request.method(),"GET");
        if (url.pathname === '/api/auth/google/status') return route.fulfill({ json: { enabled: true, bound: false } });
        return route.fulfill({ json: { success: true, positions: [], data: [] } });
    });


    const password = page.locator("#password-input");
    const requests = [];
    await page.addInitScript(() => {
        const original = window.fetch;
        window.fetch = function(url, options) {
            if (String(url).includes('execution-funnel')) {
                options.signal.addEventListener('abort', () => { window.traceAborted = true; });
            }
            return original.apply(this, arguments);
        };
    });
    await page.route('**/api/scanner/**', async route => {
        const url = new URL(route.request().url());
        const name = url.pathname.split('/').pop();
        if (['execution-funnel', 'signal-attribution', 'position-cycle-candidates', 'forward-outcome-report',
             'forward-calibration', 'forward-symbol-regime-validation'].includes(name)) requests.push(name);
        if (name === 'execution-funnel') {
            const hours = url.searchParams.get('hours');
            if (hours === '24') await new Promise(resolve => setTimeout(resolve, 750));
            return route.fulfill({json:{success:true, funnel:{
                totals:{events:Number(hours)}, uniqueTotals:{orders:1}, coverage:{complete:false},
                reasonCodes:[{reasonCode:'aggregation_reject',label:'未归类原因',count:5}],
                routes:[{route:'degrade',label:'未归类路由',count:2}]
            }}});
        }
        if (name === 'forward-outcome-report') {
            if (requests.filter(r=>r===name).length===1) assert.equal(url.searchParams.get('preset'),'24h');
            const hours = (Date.parse(url.searchParams.get('to')) - Date.parse(url.searchParams.get('from'))) / 3600000;
            if (hours === 168) return route.fulfill({status:413,json:{success:false}});
            if (hours === 6) return route.fulfill({json:{success:true,report:{
                completeStoredWindow:true,window:{},raw:{observations:5,indicatorVerified:4},groups:{
                  scoringVersion:[{key:'G2',raw:{observations:4,indicatorVerified:4},effective:{observations:4}},
                    {key:'previous',raw:{observations:1,indicatorVerified:0,indicatorReasons:{missing_indicators:1}},effective:{observations:0}}],
                  grade:[{key:'G2 · A',raw:{observations:4},effective:{observations:4,due:4,resolved:4,dueMissingRate:0,directionHitRate:0.75,meanDirectionReturnPct:1.32,simulatedNetReturnPct:1.12,simulatedNetSamples:3,meanMfePct:2,mfeAvailable:2,meanMaePct:-0.6,maeAvailable:2}},
                    {key:'previous · S',raw:{observations:1},effective:{observations:0,due:0,resolved:0,simulatedNetSamples:0,mfeAvailable:0,maeAvailable:0}}]
                },
                effective:{observations:4,resolved:4,directionHitRate:0.75,simulatedNetSamples:3,simulatedNetReturnPct:1.12,
                  mfeAvailable:2,meanMfePct:2,meanMaePct:-0.6,costCoverage:0.75,fullBarSamples:4,fullBarMfePct:1.7,fullBarMaePct:-0.5},
                retrospective:{assumption:"100 USDT",samples:4,meanNetPct:0.91},
                funnel:{raw:85,duplicates:3,repeats:50,invalid:2,observations:30,emitted:4,signals:6,steps:[
                  {stage:"direction",entered:30,lost:11,remaining:19},{stage:"grade",entered:19,lost:15,remaining:4}]},
                gradeStudy:{observations:12,comparison:{compared:15,pending:3,invalid:0,legacy:9,
                  arms:[["formal",4,2,0.22],["shadow",6,4,0.31],["added",3,2,0.32],["removed",1,0,-0.02]].map(([arm,n,k,p])=>({arm,
                    groups:["all","liquid"].map(quality=>({quality,total:n,netSamples:n,positive:k,hitRate:k/n,meanNetPct:p}))}))},pending:5,unavailable:0,groups:[
                  {quality:'liquid',total:8,formalMean:68.2,shadowMean:91.2,above:6,withinAtr:3,resolved:6,netSamples:6,meanNetPct:0.245},
                  {quality:'thin',total:3,formalMean:61,shadowMean:82,above:2,withinAtr:1,resolved:1,netSamples:1,meanNetPct:-0.32},
                  {quality:'unknown',total:1,formalMean:53,shadowMean:74,above:0,withinAtr:0,resolved:0,netSamples:0,meanNetPct:null}]},
                strategyPerformance:{observations:12,unverified:1,uncovered:3,averageGrossAtr:1.18,averageCostAtr:0.37,averageNetAtr:0.81,
                  groups:[{family:'trend',grade:'A',regime:'trend_up',source:'binance:testnet:linear_perpetual',horizon:'30',
                    observations:12,resolved:9,netSamples:8,netHitRate:0.625,meanNetPct:-0.012,passSamples:4,passMeanNetPct:0.123}]},
                conflicts:{observations:9,unconfirmed:2,pending:1,unavailable:0,groups:[
                  {family:"trend",total:4,resolved:3,positive:2,netSamples:3,netPositive:1,meanNetPct:-0.12},
                  {family:"breakout",total:3,resolved:3,positive:3,netSamples:2,netPositive:2,meanNetPct:0.21},
                  {family:"reversal",total:0,resolved:0,positive:0,netSamples:0,netPositive:0,meanNetPct:null}]},
                entryComparison:{version:"G2",observations:4,blocked:1,sharedStrata:1,matchedHitGap:-0.5,matchedGrossGapPct:-0.4,grades:[
                  {grade:"A",n:2,hit:1,gross:1.5,net:1.25,netSamples:2,matched:2,topSymbol:"BTC_USDT",topCount:2},
                  {grade:"S",n:2,hit:0.5,gross:1.1,net:0.86,netSamples:1,matched:2,topSymbol:"BTC_USDT",topCount:2}
                ]}
            }}});
            return route.fulfill({json:{success:true, report:{
            completeStoredWindow:true,window:{from:Date.now()-86460000,to:Date.now()-60000,asOf:Date.now()-58000},raw:{observations:0},effective:{observations:0,resolved:0},groups:{}
        }}});
        }
        return route.fallback();
    });
    await page.goto(origin);
    await password.fill("valid");
    await page.click("#btn-confirm");
    await page.locator("#dashboard-workspace").waitFor();
    await page.locator('[data-tab="tab-scan"]').first().click();

    const toggle = id => page.locator('#'+id+' > summary').first().evaluate(el=>el.click());
    await page.waitForFunction(()=>document.getElementById('scan-diagnostics').dataset.bound);
    await toggle('scan-diagnostics');
    await page.waitForTimeout(1800);
    assert.deepEqual(requests, []);
    const started = page.waitForRequest('**/api/scanner/execution-funnel?**');
    await toggle('scanner-execution-funnel-panel');
    await started;
    await page.selectOption('#scanner-funnel-hours', '6');
    await page.waitForFunction(()=>window.traceAborted);
    await page.locator('#sd-results').waitFor();
    await page.waitForTimeout(850);
    assert.equal(await page.locator('#sd-metrics strong').first().innerText(), '6');
    assert.match(await page.locator('#sd-reasons').innerText(), /信号聚合未通过/);
    assert.match(await page.locator('#sd-warning').innerText(), /不完整/);
    assert.equal(await page.locator('#sd-legacy, [id^=forward-validation-]').count(), 0);
    await toggle('sd-performance');
    await page.locator('.sd-empty').waitFor();
    await page.locator('#account-menu [data-language-picker]').evaluate(el=>{
        el.value='en-US';el.dispatchEvent(new Event('change',{bubbles:true}));
    });
    await page.waitForFunction(()=>document.querySelector('#sd-reasons').innerText.includes('Signal aggregation rejected'));
    assert.equal(await page.locator('.sd-empty').innerText(),'No settled samples available.');
    for(const width of [1440,390,320]){
        await page.setViewportSize({width,height:900});
        assert(await page.locator('#scan-diagnostics').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    for (const [lang,width] of [['zh-CN',1440],['en-US',390]]) {
        await page.setViewportSize({width,height:900});
        await page.locator('#account-menu [data-language-picker]').evaluate((el,value)=>{
            el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));
        },lang);
        const cutoff=page.locator('[data-forward-cutoff]');
        await page.waitForFunction(text=>document.querySelector('[data-forward-cutoff]')?.innerText.includes(text),
          lang==='en-US'?'Window ends at':'窗口截至');
        assert(await cutoff.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        const section=page.locator('#scanner-strict-forward-report');
        await section.evaluate(el=>window.scrollBy({top:el.getBoundingClientRect().top-190,behavior:'instant'}));
        await page.waitForTimeout(500);
        const box=await section.boundingBox();
        assert(box.y>=150);
        await page.screenshot({clip:{x:box.x-6,y:box.y,width:box.width+12,height:lang==='en-US'?539:310},
          path:'reports/forward-precompute-'+lang+'.png'});
    }
    const manual = page.waitForRequest(r=>r.url().includes('forward-outcome-report?from='));
    await page.click('[data-forward-load]');
    const url = new URL((await manual).url());
    assert.equal(Date.parse(url.searchParams.get('to'))-Date.parse(url.searchParams.get('from')),86400000);
    await page.locator('[data-forward-cutoff]').waitFor();
    await page.selectOption('[data-forward-window]', '6');
    await page.waitForFunction(()=>document.querySelector('#sd-performance .sd-metrics')?.textContent.includes('75.0%'));
    assert.equal(await page.locator('#sd-performance .sd-metrics strong').last().innerText(),'1.120%');
    for (const [lang,width] of [['en-US',390],['zh-CN',1440]]) {
        await page.setViewportSize({width,height:1150});
        await page.locator('#account-menu [data-language-picker]').evaluate((el,value)=>{
            el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));
        },lang);
        const panel=page.locator('.sd-quality');
        await page.waitForFunction(label=>document.querySelector('.sd-quality')?.innerText.includes(label),
            lang==='en-US'?'Estimated cost coverage at capture (not actual fees)':'采集时估算成本覆盖率（非实付）');
        assert.equal(await panel.locator('[data-scoring-version]').count(),2);
        assert.match(await panel.innerText(),lang==='en-US'?/Legacy/:/旧版/);
        assert.match(await panel.innerText(),/75.0%/);
        assert.match(await panel.innerText(),/80.0%/);
        assert.match(await panel.innerText(),lang==="en-US"?/Extension blocks 1/:/追价限制仅观察 1/);
        assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await page.setViewportSize({width,height:width<500?1950:1150});
        await panel.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(350);
        await panel.screenshot({path:'reports/forward-quality-'+lang+'.png'});
        await page.setViewportSize({width,height:1550});
        const comparison=page.locator('.sd-grade-compare');
        await comparison.locator("summary").first().click();
        await comparison.locator("summary").last().click();
        assert.match(await comparison.innerText(),lang==="en-US"?/Minimum grade/:/最低评级/);
        assert.match(await comparison.innerText(),/0.320%/);
        assert(await comparison.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await page.setViewportSize({width,height:width<500?4100:1750});
        await comparison.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(350);
        await comparison.screenshot({path:'reports/g35-'+lang+'.png'});
        await page.setViewportSize({width,height:1550});
        const grade=page.locator('.sd-grade-shadow');
        assert.match(await grade.innerText(),/68.2 \/ 91.2/);
        assert.match(await grade.innerText(),lang==='en-US'?/Thin liquidity/:/流动性偏低/);
        assert(await grade.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await grade.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(300);
        await grade.screenshot({path:'reports/g3-grade-'+lang+'.png'});
        await page.setViewportSize({width,height:1150});
        const cost=page.locator('.sd-cost');
        assert.match(await cost.innerText(),/0.123%/);
        assert.match(await cost.innerText(),lang==='en-US'?/Uptrend/:/上涨/);
        assert(await cost.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await cost.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(300);
        await cost.screenshot({path:'reports/g2-cost-'+lang+'.png'});
        const conflicts=page.locator('.sd-conflicts');
        assert.match(await conflicts.innerText(),/33.3%/);
        assert.match(await conflicts.innerText(),lang==='en-US'?/Trend continuation/:/趋势延续/);
        assert(await conflicts.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await conflicts.screenshot({path:'reports/g2-conflicts-'+lang+'.png'});
        await page.selectOption('[data-forward-group]', 'grade');
        const table=page.locator('.sd-groups');
        assert.match(await table.innerText(),/G2 · A/);
        assert.match(await table.innerText(),lang==='en-US'?/Legacy · S/:/旧版 · S/);
        await table.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await page.waitForTimeout(250);
        await table.screenshot({path:'reports/forward-grades-'+lang+'.png'});
        await page.selectOption('[data-forward-group]', 'scoringVersion');
        assert.match(await page.locator('.sd-groups').innerText(),/G2/);
    }
    await page.selectOption('[data-forward-window]', '168');
    await page.waitForFunction(()=>!document.querySelector('#scanner-strict-forward-report').hasAttribute('aria-busy'));
    assert.equal(await page.locator('[data-forward-result]').isVisible(),false);
    assert.equal(await page.locator('#sd-performance .sd-metrics').count(),0);
    await toggle('scan-diagnostics');
    await page.waitForFunction(()=>!document.querySelector('#scan-diagnostics details[open]'));
    assert.deepEqual(requests,['execution-funnel','execution-funnel',...Array(4).fill('forward-outcome-report')]);
    assert.deepEqual(errors,[]);
    console.log('PASS diagnostics: lazy reads, cancellation, empty state, bilingual layout');
} finally { await browser.close(); }
