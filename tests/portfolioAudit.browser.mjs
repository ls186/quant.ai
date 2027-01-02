import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

// Use actual authenticated Hono responses from an isolated process. Its
// socket denylist must not interfere with the Playwright browser transport.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i.test(key)));
env.DOTENV_CONFIG_PATH = join(tmpdir(), "no-project-env-audit");
env.NODE_ENV = "test";
const output = execFileSync(process.execPath, [
    "--import", new URL("./system/helpers/safetyPreload.mjs", import.meta.url).href,
    "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./system/portfolioAudit.test.ts", import.meta.url)), "--browser",
], {env, encoding:"utf8", windowsHide:true, maxBuffer:8*1024*1024});
const {portfolio,monitor,pages} = JSON.parse(output.split(/\r?\n/).find(s=>s.startsWith("AUDIT_FIXTURE=")).slice(14));
const origin = "http://quant.test";
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : {channel:"chrome"});
const errors = [];
try {
    const page = await browser.newPage({locale:"zh-CN",serviceWorkers:"block",viewport:{width:1550,height:1080}});
    page.setDefaultTimeout(8000);
    page.on("pageerror",e=>errors.push(e.message));
    await page.routeWebSocket("**/*", socket=>socket.close());
    await page.route("**/*", async route=>{
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        const p = url.pathname;
        if (!p.startsWith("/api/")) {
            const path = fileURLToPath(new URL("../public"+(p==="/"?"/index.html":p),import.meta.url));
            return existsSync(path) ? route.fulfill({path}) : route.fulfill({status:404});
        }
        const json = p==="/api/login" ? {success:true,token:"offline"} :
            p==="/api/logs" ? pages[Number(url.searchParams.get("page")||1)-1] :
            p==="/api/decision-dispatch/portfolio" ? portfolio :
            p==="/api/decision-dispatch/portfolio/monitor" ? monitor : {success:true,data:[],positions:[]};
        return route.fulfill({json});
    });
    await page.goto(origin);
    await page.fill("#password-input","offline");
    await page.click("#btn-confirm");
    await page.locator("#dashboard-workspace").waitFor();
    await page.evaluate(()=>document.querySelector('.main-tab-btn[data-tab="tab-ai-logs"]').click());
    await page.waitForFunction(()=>document.querySelector("#ai-kpi-cycles").innerText.includes("50"));
    const cards = page.locator("#decisions-list .ai-stream-item");
    const chip = name=>page.locator('[data-ai-chip="'+name+'"]').click();
    assert.match(await page.innerText("#ai-kpi-cycles"),/50 轮 · 成交 3/);
    assert.match(await page.innerText("#ai-kpi-attention"),/挂单 2 · 异常 10/);
    await page.waitForFunction(()=>document.querySelector("#pm-ai-summary").innerText.includes("执行前盘口超出授权区间"));
    await page.waitForFunction(()=>document.querySelectorAll("#decisions-list .ai-stream-item").length===20);
    assert.match(await cards.nth(14).innerText(),/评估中/);
    await cards.nth(14).click();
    assert.doesNotMatch(await page.innerText("#ai-detail-pane"),/未生成有效计划|加载失败/);
    await cards.nth(15).click();
    assert.match(await cards.nth(15).innerText(),/异常待核/);
    assert.doesNotMatch(await page.innerText("#ai-detail-pane"),/开仓未发单|买一价/);
    for (const status of ["planning","validated","reserved","sending","resting","reviewed","rejected","uncertain","failed","released","settled"]) {
        const d = await page.evaluate(status=>window.PortfolioAuditBridge.describeCycle({status,blocks:[],plan:null,reason:null}),status);
        assert(d.head && d.statusText && d.note,status);
    }
    await chip("blocked");
    assert.equal(await cards.count(),2);
    const first = await cards.first().innerText();
    for (const term of ["AAVE","开仓未发单","风险预留已释放","重评触发","执行前盘口超出授权区间","重评任务已结束"]) assert(first.includes(term),first);
    assert(!/portfolio_quote|等待重评/.test(first));
    const detail = await page.innerText("#ai-detail-body");
    for (const term of ["卖一价 96.86","授权区间 [96.8, 96.85]","快照价 96.82","盘口接收","拦截时间"]) assert(detail.includes(term),detail);
    await cards.nth(1).click();
    assert.match(await page.innerText("#ai-detail-body"),/缺少完整拦截证据/);
    assert.doesNotMatch(await page.innerText("#ai-detail-pane"),/未发单/);
    await chip("all");
    await page.click("#decisions-next");
    await page.waitForFunction(()=>window.monitor.decisionsPage===2);
    await page.click("#ai-kpi-cycles-btn");
    assert.equal(await cards.count(),3);
    for (const [key,count] of [["pending",2],["issue",10],["recheck",1],["inactive",portfolio.cycles.filter(c=>c.audit.inactive).length]]) {
        await chip(key);
        assert.equal(await cards.count(),count,key);
    }
    await page.setViewportSize({width:390,height:844});
    await chip("blocked");
    assert(await cards.first().evaluate(card=>card.scrollWidth <= card.clientWidth+1));
    const states = await page.evaluate(()=>["pending","unknown","wait_invalidated","failed"].map(recheckStatus =>
        window.PortfolioAuditBridge.outcomeLabel({status:"reviewed",audit:{inactive:true},recheckStatus})));
    assert.match(states[0],/重评排队中/);
    assert.match(states[1],/重评任务状态未核实/);
    assert.match(states[2],/重评条件失效，已跳过/);
    assert.match(states[3],/重评任务失败，原因待核/);
    for (const locale of ["zh-CN","en-US","zh-CN"]) {
        const detail = await page.evaluate(({locale,cycle})=>{
            const picker = document.querySelector("[data-language-picker]");
            picker.value=locale;
            picker.dispatchEvent(new Event("change",{bubbles:true}));
            const budgetRejection={stage:"recheck",symbol:"AAVE",side:"long",execution:"ioc",reason:"micro_drift",
                requested:0.25,allowed:0.1,capacity:10,spreadBps:1,limit:"liquidity",
                failures:[{check:"quantity",actual:0.25,ceiling:0.10500000000000001}]};
            const pane=document.querySelector("#ai-detail-body");
            window.PortfolioAuditBridge.renderCycleDetail({...cycle,reason:"budget_changed",
                audit:{...cycle.audit,quoteRejection:null,budgetRejection}},pane);
            const rows=[...pane.querySelectorAll(".ph-reason-row")];
            return {lang:document.documentElement.lang,body:rows.map(el=>el.innerText).join(" "),
                fits:rows.every(el=>el.scrollWidth<=el.clientWidth+1)};
        }, {locale,cycle:portfolio.cycles[0]});
        assert.equal(detail.lang,locale);
        assert(detail.fits);
        assert.doesNotMatch(detail.body,/micro_drift|budget_changed|liquidity/);
        for (const term of locale==="en-US" ? ["Quantity limit","Market depth","0.25 > 0.105"] :
            ["数量上限","盘口深度","0.25 > 0.105"]) assert(detail.body.includes(term),term);
    }
    assert.deepEqual(errors,[]);
    console.log("PASS offline portfolio browser, paginated logs, filters and audit evidence");
} catch (err) {
    console.error(errors.slice(0,3));
    throw err;
} finally { await browser.close(); }
