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
        if(url.pathname==='/api/features')return route.fulfill({json:{tokenizedStockModule:true}});
        if(url.pathname.endsWith('/reduce')){
            assert.ok(request.headers()['idempotency-key']);
            return route.fulfill({status:202,json:{success:false,state:'reconciling'}});
        }
        if (url.pathname === '/api/login')
            return route.fulfill({json:{success:true,token:"mock-session"}});
        if (url.pathname==='/api/midterm-4h/status') return route.fulfill({json:{success:true,enabled:true,config:{poolMode:'fixed'},
            symbolsStatus:['receipt_pending','blocked:ioc_unfilled','keltner_filled'].map((status,i)=>({symbol:['ETH','SOL','ADA'][i],side:'long',status,reason:i===2?'4H IOC 已成交 10 @ 0.41':'',metrics:{}}))}});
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
        await page.evaluate(()=>{
            window.UsEquityPerp.getState().cycles=[{status:'reconciling',session:'regular',executionMode:'testnet',asOf:new Date().toISOString(),
                actions:[{type:'open',symbol:'NVDA',success:true,state:'filled',orderId:'76349296'},
                    {type:'close',symbol:'QQQ',success:false,state:'reconciling',message:'成交待核验'},
                    {type:'place_limit',symbol:'AAPL',success:true,state:'open',orderId:'76349298'}]}];
            document.dispatchEvent(new Event('quant:locale'));
        });
        const card=page.locator('#equity-cycles-list');
        await card.evaluate(e=>e.scrollIntoView({block:'center'}));
        await page.waitForTimeout(500);
        console.log(await card.innerText());
        assert.match(await card.innerText(),lang==='zh-CN'?/待核验/:/Reconciling/);
        await card.screenshot({path:'reports/r7-'+lang+'.png'});
    }
    assert.deepEqual(errors,[]);
}finally{await browser.close();}
