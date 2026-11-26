// Run against an assembled, authenticated local workbench with synthetic data.
// node frontend/tests/smoke_browser.cjs playwright http://127.0.0.1:8766
const assert = require('node:assert/strict');
const { chromium } = require(process.argv[2] || 'playwright');
const base = process.argv[3];
const username = process.env.P2_TEST_USERNAME;
const password = process.env.P2_TEST_PASSWORD;
if (!base || !username || !password) throw new Error('Supply base URL and synthetic P2_TEST_USERNAME/P2_TEST_PASSWORD');
(async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.P2_TEST_BROWSER_CHANNEL ? {channel:process.env.P2_TEST_BROWSER_CHANNEL} : {}) });
  try {
    const page = await browser.newPage();
    const errors = [];
    const missing = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => {
      if (r.status() === 404 && new URL(r.url()).origin === new URL(base).origin) missing.push(r.url());
    });
    await page.goto(base + '/login?brand=ANTA');
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await Promise.all([page.waitForURL(url => url.pathname === '/'), page.getByRole('button', { name: '登录', exact: true }).click()]);
    await page.waitForFunction(() => window.workbenchRole === 'admin');
    assert.equal(await page.locator('form[action^="/auth/logout"]').count(), 1);
    const config = await page.evaluate(async () => {
      const r = await fetch('/api/config');
      const data = await r.json();
      return { status: r.status, hasToken: Boolean(data.token) };
    });
    assert.deepEqual(config, { status: 200, hasToken: true });
    await page.goto(base + '/admin/?brand=ANTA');
    await page.waitForFunction(() => window.workbenchRole === 'admin');
    assert.equal(await page.locator('#tab-workbench').isVisible(), true);
    assert.deepEqual(errors, [], 'Uncaught browser JavaScript errors');
    assert.deepEqual(missing, [], 'Missing same-origin resources');
    await page.goto(base + '/?brand=ANTA');
    await page.waitForFunction(() => window.workbenchRole === 'admin');
    await Promise.all([page.waitForURL(url => url.pathname === '/login'), page.locator('form[action^="/auth/logout"] button').click()]);
    assert.equal((await page.request.get(base + '/api/config')).status(), 401);
    console.log('PASS: browser login, static assets, authenticated config API, admin shell, logout; no uncaught JS errors or missing resources');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
