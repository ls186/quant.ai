import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://quant.test';
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
const errors = [];
const logins = [];
const writes = [];
const closes = [];
const position = { symbol: 'BTC_USDT', side: 'long', positionUid: 'fixture-1', quantity: 1,
    leverage: 2, entryPrice: 100, currentPrice: 103, openValue: 50, unrealizedPnl: 3 };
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
        if (url.pathname === '/api/ops/safety-status') return route.fulfill({ json: {
            success: true, safetyMode: 'normal', accountRisk: { blockNewByDrawdown: true, drawdownPercent: 12.3 },
            dataQuality: { ok: false, lastProcessAgeMs: 42000 },
        } });
        if (url.pathname === '/api/positions') return route.fulfill({ json: { success: true, positions: [position] } });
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
        for (const el of document.querySelectorAll('[data-i18n]')) {
            if (el.children.length || (el.textContent && !Object.hasOwn(QuantEnglish, el.textContent))) missing.push(el.outerHTML);
        }
        for (const [key, value] of Object.entries(QuantEnglish)) {
            const slots = s => (s.match(/\{\w+\}/g) || []).sort().join();
            if (slots(key) !== slots(value)) missing.push(key);
        }
        return missing;
    }), []);
    await password.fill('wrong');
    await login.selectOption('en-US');
    assert.equal(await password.inputValue(), 'wrong');
    assert.equal(await text('#login-title'), 'Sign in to your dashboard');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en-US');
    assert.equal(await page.locator('.main-tabs').getAttribute('aria-label'), 'Main navigation');
    assert.equal(await page.locator('#google-login-btn img').count(), 1);
    assert.equal(await page.evaluate(() => QuantI18n.t('未知消息')), '未知消息');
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
    assert.equal(await page.locator('#login-modal .modal-content').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await password.fill('valid');
    await page.click('#btn-confirm');
    await page.locator('#dashboard-workspace').waitFor();
    assert.equal(await text('#login-btn'), 'Sign out');
    assert.equal(await text('#overview-title'), 'Trading overview');
    assert.equal(await page.locator('.main-tab-btn.active').getAttribute('data-tab'), 'tab-dashboard');
    for (const width of [1280, 1024, 360]) {
        await page.setViewportSize({ width, height: 740 });
        const clipped = await page.locator('.main-tab-btn:visible').evaluateAll(buttons =>
            buttons.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.innerText));
        assert.deepEqual(clipped, [], `Navigation overflow at ${width}px: ${clipped}`);
    }
    await page.evaluate(() => window.monitor.loadOpsSafetyStatus());
    assert.equal(await text('#ops-safety-mode'), 'New positions paused');
    assert.match(await text('#overview-risk-reason'), /12.30%.*42s/);
    await page.click('#account-menu-button');
    await account.selectOption('zh-CN');
    assert.equal(await text('#ops-safety-mode'), '暂停开新仓');
    assert.equal(await page.locator('#ops-safety-mode').getAttribute('title'), '暂停开新仓');
    assert.equal(await text('#overview-risk-reason'), '账户回撤 12.30%，已达禁开线。 · 扫描数据 42 秒未更新');
    assert.ok(await page.locator('#ops-safety-mode').evaluate(el => el.classList.contains('is-danger')));
    assert.equal(await text('#login-btn'), '退出');
    assert.equal(await text('#overview-title'), '交易总览');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('auth_token')), 'mock-session');
    await account.selectOption('en-US');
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
    await page.click('#account-menu-button');
    await page.click('#login-btn');
    await password.waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('auth_token')), null);
    assert.deepEqual(logins, [{ password: 'wrong' }, { password: 'valid' }]);
    assert.deepEqual(writes, ['/api/login', '/api/login', ...Array(6).fill('/api/close-position'), '/api/logout']);

    for (missingAsset of ['/locales/en-US.js', '/js/shared/i18n.js']) {
        await page.reload();
        await password.waitFor();
        assert.equal(await text('#login-title'), '登录交易仪表盘');
        assert.equal(await login.isVisible(), false);
        await password.fill('wrong');
        await page.click('#btn-confirm');
        await page.waitForFunction(() => document.querySelector('#login-status').textContent.includes('密码错误'));
    }
    assert.deepEqual(errors, []);
    console.log('Bilingual login, navigation, risk, position close, persistence and fallback checks passed.');
} finally {
    await browser.close();
}
