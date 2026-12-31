import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://quant.test';
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
const errors = [];
const cycle = {session:'regular',executionMode:'testnet',asOf:new Date().toISOString()};
const takeProfit = {type:'close',symbol:'TSLA',success:true,state:'filled',source:'native_take_profit',orderId:'76349297'};
const equityCycles = [
    {...cycle,id:'settled',status:'executed',actions:[takeProfit]},
    {...cycle,id:'pending',status:'reconciling',actions:[
        {type:'open',symbol:'NVDA',success:true,state:'filled',orderId:'76349296'}, takeProfit,
        {type:'close',symbol:'QQQ',success:false,state:'reconciling',message:'成交待核验'},
        {type:'place_limit',symbol:'AAPL',success:true,state:'open',orderId:'76349298'}]},
    {...cycle,id:'expired',status:'expired',actions:[
        {type:'place_limit',symbol:'PLTR',success:false,state:'expired',orderId:'130876322'}]}
];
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
        if(url.pathname==='/api/tokenized-stock-contracts/status')return route.fulfill({json:{
            success:true,settings:{enabled:true,executionMode:'testnet'},state:{positions:[]},cycles:equityCycles
        }});
        if(url.pathname==='/api/tokenized-stock-contracts/cycles')return route.fulfill({json:{
            success:true,items:equityCycles,page:1,total:equityCycles.length,totalPages:1
        }});
        if(url.pathname==='/api/decision-dispatch/portfolio'){
            const cycle={id:'c'.repeat(64),asOf:Date.now(),mode:'execute',status:'reviewed',source:'review',
              account:{equity:500,available:490,aiHeld:0,aiSlots:2,aiReserved:0},totals:{gross:0,net:0},
              holdings:[],blocks:[],plan:{preferred:'cash',stance:'normal'},candidates:[],
              actions:[{target:'position:u',action:'reduce',status:'settled',receipt:{source:'native_stop',intentState:'unfilled',
                state:'filled',quantity:7465,orderId:'334561218',price:0.02642}}]};
            const blocked={...cycle,id:'d'.repeat(64),source:'scanner',reason:'portfolio_entry_blocked',blocks:['daily_loss_unknown'],
                plan:null,actions:[],policy:{dailyLoss:299.6,accountLoss:299.6,aiLoss:180,strategyLoss:112.4,riskPercent:1,tradeLoss:10,groupLoss:112.4},
                totals:{risk:0,aiRisk:0,strategyRisk:0,gross:0,net:0},account:{...cycle.account,dailyLoss:299.6},
                candidates:[{id:'btc',quote:{symbol:'BTC',side:'short'},budget:{ok:false,reason:'daily'},groupUsed:0}]};
            const added={...cycle,id:'e'.repeat(64),status:'check_required',
                holdings:[{uid:'p',symbol:'SOL',side:'long',entry:100,mark:108,quantity:4,owner:'ai',manageable:true,protected:true,stop:95}],
                plan:{...cycle.plan,reviews:[{positionUid:'p',action:'add'}]},
                actions:[{target:'position:p',action:'add',status:'check_required',receipt:{
                    orderId:'501',state:'filled',quantity:2,price:108.01,reasonCode:'protection_pending'}}]};
            return route.fulfill({json:{success:true,policy:{mode:'execute'},cycles:[cycle,blocked,added]}});
        }
        if(url.pathname==='/api/features')return route.fulfill({json:{tokenizedStockModule:true}});
        if(url.pathname.endsWith('/reduce')){
            assert.ok(request.headers()['idempotency-key']);
            return route.fulfill({status:202,json:{success:false,state:'reconciling'}});
        }
        if (url.pathname === '/api/login')
            return route.fulfill({json:{success:true,token:"mock-session"}});
        if (url.pathname==='/api/midterm-4h/status') return route.fulfill({json:{success:true,enabled:true,config:{poolMode:'fixed'},
            recentActions:[{symbol:'ETH',status:'native_stop',createdAt:new Date().toISOString()},{symbol:'SOL',status:'native_take_profit',createdAt:new Date().toISOString()}],
            symbolsStatus:['receipt_pending','blocked:ioc_unfilled','keltner_filled','native_stop','native_take_profit'].map((status,i)=>({symbol:['ETH','SOL','ADA','DOGE','XRP'][i],side:'long',status,reason:i===2?'4H IOC 已成交 10 @ 0.41':'',metrics:{}}))}});
        if(url.pathname.endsWith('/add/preview'))return route.fulfill({json:{success:true,allowed:true,preview:{addQty:1,mergedQty:3,mergedEntry:100,estimatedLiqPrice:55,mergedMargin:150,estimatedRiskUsdt:15}}});
        if(url.pathname.endsWith('/add'))return route.fulfill({status:202,json:{success:false,state:'reconciling'}});
        if(request.method()!=="GET")return route.abort();
        if (url.pathname === '/api/auth/google/status') return route.fulfill({ json: { enabled: true, bound: false } });
        return route.fulfill({ json: { success: true, positions: [], data: [] } });
    });


    const password = page.locator("#password-input");

    await page.goto(origin);
    await password.fill("valid");
    await page.click("#btn-confirm");
    await page.locator("#dashboard-workspace").waitFor();
    await page.evaluate(()=>document.getElementById("quant-tab").click());
    for (const lang of ["zh-CN","en-US"]) {
        await page.setViewportSize({width:lang==='zh-CN'?1440:390,height:1100});
        await page.locator('#account-menu [data-language-picker]').evaluate((el,v)=>{el.value=v;el.dispatchEvent(new Event('change',{bubbles:true}))},lang);
        await page.evaluate(()=>window.midTerm4hPanel.refresh());
        const table=page.locator('#midterm-4h-panel .midterm-4h-table-wrap');
        await table.waitFor();
        await table.evaluate(e=>{e.scrollIntoView({block:"center"});});
        await page.waitForTimeout(700);
        assert.match(await table.innerText(),lang==='zh-CN'?/零成交/:/No fills/);
        assert.match(await table.innerText(),lang==='zh-CN'?/待核验/:/Checking the order/);
        assert.match(await table.innerText(),lang==='zh-CN'?/原生止损已成交/:/Exchange stop-loss filled/);
        assert.match(await table.innerText(),lang==='zh-CN'?/原生止盈已成交/:/Exchange take-profit filled/);
        const exits=page.locator('#midterm-4h-exits');
        await exits.evaluate(e=>e.scrollIntoView({block:'center'}));
        await page.waitForTimeout(400);
        assert.match(await exits.innerText(),lang==='zh-CN'?/本地请求未成交/:/Local request unfilled/);
        await exits.screenshot({path:'reports/s7-4h-'+lang+'.png'});
        await table.screenshot({path:'reports/r2-'+lang+'.png'});
        await page.evaluate(()=>window.PositionOpsDrawer.openPosition({positionUid:'test-01',symbol:'BTC',side:'long',quantity:2,leverage:2,entryPrice:100,currentPrice:100,stopLoss:95},'add'));
        await page.waitForTimeout(750);
        await page.locator("#pos-ops-submit-add").click();

        await page.waitForFunction(()=>document.querySelector('#pos-ops-status').textContent.match(/待核验|Checking the addition/));
        await page.waitForTimeout(400);
        assert.equal(await page.locator('#pos-ops-submit-add').isDisabled(),true);

        await page.locator('#pos-ops-drawer').screenshot({path:'reports/r1-'+lang+'.png'});
        await page.evaluate(()=>window.PositionOpsDrawer.close());
        await page.evaluate(()=>window.PositionOpsDrawer.openPosition({positionUid:'test-01',symbol:'BTC',side:'long',quantity:2,leverage:2,entryPrice:100,currentPrice:100,stopLoss:95},'reduce'));
        await page.waitForTimeout(750);
        await page.locator("#pos-ops-submit-reduce").click();
        const status=page.locator('#pos-ops-status');
        await page.waitForFunction(()=>document.querySelector('#pos-ops-status').textContent.match(/待核验|Checking the order/));
        await page.waitForTimeout(400);
        assert.equal(await page.locator('#pos-ops-submit-reduce').isDisabled(),true);

        await page.locator('#pos-ops-drawer').screenshot({path:'reports/r4-'+lang+'.png'});
        await page.evaluate(()=>window.PositionOpsDrawer.close());
    }
    await page.evaluate(()=>document.getElementById('tokenized-equities-tab').click());
    await page.waitForTimeout(650);
    for(const lang of ['zh-CN','en-US']){
        await page.setViewportSize({width:lang==='zh-CN'?1440:390,height:1040});
        await page.locator('#account-menu [data-language-picker]').evaluate((el,v)=>{el.value=v;el.dispatchEvent(new Event('change',{bubbles:true}))},lang);
        // Single-action receipts are on the dashboard. Inspect multi-action and expired cycles in the audit workspace.
        await page.evaluate(()=>document.querySelector('.main-tab-btn[data-tab="tab-dashboard"]').click());
        await page.click('#dash-dec-tabs [data-dec-tab="equity"]');
        const nativeReceipt = page.locator('#dash-equity-dec-receipt');
        await nativeReceipt.waitFor();
        assert.match(await nativeReceipt.innerText(),lang==='zh-CN'?/原生止盈已成交/:/Exchange take-profit filled/);
        assert.match(await nativeReceipt.innerText(),/TSLA/);
        assert.equal(await page.locator('#dash-equity-dec-sltp').isVisible(),false);
        assert.equal(await page.locator('#dash-equity-dec-target').isVisible(),false);
        await page.evaluate(()=>document.querySelector('.main-tab-btn[data-tab="tab-ai-logs"]').click());
        await page.click('#ai-tab-equity');
        const card=page.locator('#equity-audit-detail');
        await page.locator('[data-equity-audit-cycle-id="pending"]').click();
        assert.match(await card.innerText(),lang==='zh-CN'?/待核验/:/Reconciling/);
        assert.match(await card.innerText(),/QQQ/);
        assert.match(await card.innerText(),/TSLA/);
        await card.screenshot({path:'reports/r7-'+lang+'.png'});
        await page.locator('[data-equity-audit-cycle-id="expired"]').click();
        assert.match(await card.innerText(),lang==='zh-CN'?/挂单到期 · 未成交/:/Expired · No fill/);
        assert.match(await card.innerText(),/PLTR/);
        await card.screenshot({path:'reports/demo-expiry-'+lang+'.png'});
        await page.click('#ai-tab-review');
        await page.evaluate(()=>{const f=document.getElementById('portfolio-archive-fold'); if(f) f.open=true;});
        const detail=page.locator('#portfolio-history > details').first();
        await detail.waitFor();
        await detail.evaluate(el=>{el.open=true;el.scrollIntoView({block:'center'});});
        await page.waitForTimeout(500);
        assert.match(await detail.innerText(),lang==='zh-CN'?/本地请求未成交/:/Local request unfilled/);
        await detail.screenshot({path:'reports/s7-'+lang+'.png'});
        const blocked=page.locator('#portfolio-history > details').nth(1);
        await blocked.evaluate(el=>el.open=true);
        await blocked.locator('.ph-more-details').evaluate(el=>el.open=true);
        await blocked.evaluate(el=>el.scrollIntoView({block:'center'}));
        await page.waitForTimeout(500);
        const body=await blocked.innerText();
        assert.match(body,lang==='zh-CN'?/日内亏损待核验，暂停开仓/:/Daily loss unverified/);
        assert.doesNotMatch(body,/日内损失预算不足/);
        assert.equal(await blocked.getAttribute('data-group'),'issue');
        const lossArea=lang==='zh-CN'?blocked:blocked.locator('.ph-more-details');
        await lossArea.evaluate(el=>el.scrollIntoView({block:'center'}));
        await page.waitForTimeout(500);
        await lossArea.screenshot({path:'reports/day-loss-'+lang+'.png'});
        if(lang==='en-US') await page.setViewportSize({width:390,height:1450});
        const added=page.locator('#portfolio-history > details').nth(2);
        await added.evaluate(el=>{el.open=true;el.scrollIntoView({block:'center',behavior:'instant'});});
        await page.waitForTimeout(400);
        const receipt=await added.innerText();
        assert.match(receipt,lang==='zh-CN'?/持仓保护待核验/:/Protection pending verification/i);
        assert.match(receipt,lang==='zh-CN'?/已成交/:/filled/i);
        assert.doesNotMatch(receipt,/已拒绝|rejected/i);
        await added.screenshot({path:'reports/ai-add-'+lang+'.png'});
        await page.evaluate(()=>document.getElementById('tokenized-equities-tab').click());
    }
    assert.deepEqual(errors,[]);
}finally{await browser.close();}
