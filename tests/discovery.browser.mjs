import {fork} from "node:child_process";
import {once} from "node:events";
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
        if (url.pathname === '/api/config/advanced') return route.fulfill({json:advanced});
        assert.equal(request.method(),"GET");
        if (url.pathname === '/api/auth/google/status') return route.fulfill({ json: { enabled: true, bound: false } });
        return route.fulfill({ json: { success: true, positions: [], data: [] } });
    });


    const password = page.locator("#password-input");
    const advanced={success:true,revision:"mock",groups:{scanner:{tab:"tab-scanner",label:"\u626b\u63cf\u7ba1\u7ebf\u3001\u6570\u636e\u4e0e\u5019\u9009\u6c60"}},
        settings:[{key:"MARKET_DISCOVERY_MODE",group:"scanner",label:"\u5e02\u573a\u53d1\u73b0\u6a21\u5f0f",type:"select",
          options:["legacy","shadow","shared"],optionLabels:{legacy:"原路径",shadow:"影子对照",shared:"共享采集"},value:"legacy",activeValue:"legacy",effect:"reload"}]};
    advanced.settings.push({key:"MARKET_DISCOVERY_QUALITY",group:"scanner",label:"动态候选质量",type:"select",options:["compat-v1","quality-v1"],optionLabels:{"compat-v1":"兼容排序","quality-v1":"质量优先"},value:"compat-v1",activeValue:"compat-v1",effect:"restart"},
    {key:"MARKET_DISCOVERY_CAPTURE",group:"scanner",label:"记录发现快照",type:"boolean",value:"false",activeValue:"false",effect:"restart"},
    {key:"MARKET_DISCOVERY_ARCHIVE_MB",group:"scanner",label:"发现归档上限（MiB）",type:"number",min:1,max:1024,value:"64",activeValue:"64",effect:"restart"});
    const batch=(route,formal,diff=[])=>({route,samples:8,errors:0,mismatches:diff.length,
      latest:{batchId:route==="pool"?41:42,at:Date.UTC(2026,11,20,5,30),status:"ready",
        formal,items:formal.map((symbol,i)=>({symbol,sources:route==="pool"?[i?"gainers":"volume"]:[]})),
        diff,called:route==="scanner",evaluated:["BTC","ETH"],excluded:{SOL_USDT:"outside_scope",DOGE_USDT:"limit"}}});
    const diagnostics={};
    const discovery={mode:"shadow",revision:3,source:"binance_mainnet",candles:{hits:51,joined:6,fetches:18},batches:[]};
    await page.route("**/api/scanner/status",route=>route.fulfill({json:{success:true,status:{
      discovery,discoveryDiagnostics:diagnostics,isRunning:true,marketDataSource:"binance_mainnet",executionEnvironment:"testnet",dataAggregator:{totalSymbols:4}
    }}}));
    await page.goto(origin);
    await password.fill("valid");
    await page.click("#btn-confirm");
    await page.locator("#dashboard-workspace").waitFor();
    await page.locator('[data-tab="tab-scan"]').first().click();
    const audit=page.locator("#discovery-audit");
    await audit.waitFor();
    await audit.locator("summary").click();
    await page.waitForTimeout(4200);
    await page.waitForTimeout(500);
    const shot=async(name,width)=>{
      await page.setViewportSize({width,height:1000});
      await page.evaluate(()=>window.scannerManager.updateStatus());
      await page.waitForTimeout(400);
      assert(await audit.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
      await audit.evaluate(el=>el.scrollIntoView({block:"center"}));
      await page.waitForTimeout(500);
      await audit.screenshot({path:"reports/discovery-"+name+".png"});
    };
    await shot("empty",1280);
    discovery.batches=[batch("pool",["BTC_USDT","ETH_USDT","XRP_USDT"]),batch("scanner",["ETH_USDT","BTC_USDT"])];
    await shot("desktop",1366);
    discovery.batches[1].latest.items.reverse();
    discovery.batches[1].latest.diff=["order"];
    discovery.batches[1].mismatches=1;
    await shot("mobile",390);
    assert.equal(await audit.getAttribute("data-alert"),"true");
    Object.assign(discovery,{mode:"shared",owner:"scanner",consumers:["scannerSignal","quant"],
      generation:4,profile:"compat-v1",network:"testnet",busy:true});
    await shot("shared",1366);
    assert.match(await audit.innerText(),/扫描器事件/);
    Object.assign(discovery,{owner:"standalone",consumers:["portfolio"],busy:false,blocked:"waiting_for_clearance"});
    await shot("shared-mobile",390);
    assert.match(await audit.innerText(),/独立调度/);
    assert.equal(await audit.getAttribute("data-alert"),"true");
    Object.assign(discovery,{profile:"quality-v1",blocked:null,owner:"scanner",consumers:["quant"]});
    diagnostics.quality={directory:"available",observed:123,eligible:36,actual:["BTC","ETH"],at:Date.now(),
      budget:{requested:6,filled:4,skipped:["XYZ"]},added:["ETH"],removed:["ABC","DEF"]};
    diagnostics.archive={enabled:true,written:14,dropped:0};
    await shot("quality",1366);
    assert.match(await audit.innerText(),/质量合格/);
    diagnostics.archive.dropped=2;
    diagnostics.quality={directory:"unavailable",observed:123,eligible:0,actual:[],at:Date.now(),
      budget:{requested:0,filled:0,skipped:[]},added:[],removed:[]};
    await shot("quality-mobile",390);
    assert.match(await audit.innerText(),/记录缺口/);
    assert.equal(await audit.getAttribute("data-alert"),"true");
    discovery.tiered=false;
    await shot("quality-paused",1366);
    assert.match(await audit.innerText(),/动态候选暂停/);
    const fixture=fork(fileURLToPath(new URL("./system/discoveryDiagnostics.test.ts",import.meta.url)),[],{execArgv:["--import","./tests/system/helpers/safetyPreload.mjs","--import","tsx"]});
    try{
      const controller=AbortSignal.timeout(15000);
      await once(fixture,"message",{signal:controller});
      await page.route("**/api/market-discovery/{candidates,explain}?**",async route=>{
        const q=Object.fromEntries(new URL(route.request().url()).searchParams);
        const response=once(fixture,"message",{signal:AbortSignal.timeout(5000)});
        fixture.send(q);
        await route.fulfill({json:(await response)[0]});
      });
      const panel=page.locator("#discovery-inspector");
      const capture=async(name,width)=>{
        await page.setViewportSize({width,height:1000});
        await panel.evaluate(el=>el.scrollIntoView({block:"center"}));
        await page.waitForTimeout(350);
        assert(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().right<=innerWidth));
        await panel.screenshot({path:"reports/discovery-"+name+".png"});
      };
      await panel.locator(":scope > summary").click();
      await panel.getByText("已入选",{exact:true}).waitFor();
      await panel.locator(".di-cost summary").click();
      await capture("inspector",1366);
      await page.fill("#di-symbol","BTC");
      await page.click("#di-run");
      await panel.getByText("明确禁止",{exact:true}).first().waitFor();
      assert.equal(await panel.locator(".di-row:not(.di-heading)").count(),1);
      await capture("explain",1366);
      const setLanguage=lang=>page.locator("#account-menu [data-language-picker]").evaluate((el,value)=>{
        el.value=value;
        el.dispatchEvent(new Event("change",{bubbles:true}));
      },lang);
      await panel.locator(".di-cost summary").click();
      const beforeSwitch=await page.locator("#di-batch").inputValue();
      await page.fill("#di-symbol","ETH");
      await setLanguage("en-US");
      await panel.getByText("Quote age",{exact:true}).waitFor({state:"attached"});
      assert.equal(await page.locator("#di-symbol").inputValue(),"ETH");
      assert.equal(await page.locator("#di-batch").inputValue(),beforeSwitch);
      assert.equal(await panel.locator(".di-row strong").first().innerText(),"BTC");
      assert.equal(await panel.locator(".di-cost").evaluate(el=>el.open),true);
      await capture("english-mobile",390);
      await setLanguage("zh-CN");
      await panel.getByText("明确禁止",{exact:true}).first().waitFor();
      await page.selectOption("#di-route","watch");
      await panel.getByText("本批未观察",{exact:true}).waitFor();
      await capture("watch-mobile",390);
      await page.selectOption("#di-route","standalone");
      await panel.getByText(/暂无记录/).waitFor();
      await capture("empty-mobile",390);
      await panel.locator(":scope > summary").click();
    }finally{await page.unroute("**/api/market-discovery/{candidates,explain}?**");fixture.kill()}
    discovery.mode="legacy";
    await page.evaluate(()=>window.scannerManager.updateStatus());
    await audit.waitFor({state:"hidden"});
    await page.setViewportSize({width:1366,height:1000});
    await page.evaluate(async()=>{
      document.querySelector(".main-tab-btn[data-tab=tab-config]").click();
      document.querySelector("#config-categories [data-tab=tab-scanner]").click();
      await window.AdvancedSettings.load();
    });
    const section=page.locator('[data-advanced-group="scanner"]');
    await section.waitFor();
    await section.evaluate(el=>el.scrollIntoView({block:"center"}));
    await page.waitForTimeout(500);
    assert.equal(await section.locator("#advanced-MARKET_DISCOVERY_MODE").inputValue(),"legacy");
    await section.screenshot({path:"reports/discovery-settings.png"});
    await page.evaluate(()=>window.AdvancedSettings.setEditable(true));
    await section.locator("#advanced-MARKET_DISCOVERY_MODE").selectOption("shared");
    await section.locator("#advanced-MARKET_DISCOVERY_QUALITY").selectOption("quality-v1");
    assert.match(await section.innerText(),/共享采集、开放发现和分层扫描/);
    assert.match(await section.innerText(),/需重启服务/);
    await section.screenshot({path:"reports/discovery-shared-settings.png"});
    assert.deepEqual(errors,[]);
    console.log("PASS discovery UI");
} finally { await browser.close(); }
