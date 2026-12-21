// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('Spending Breakdown period selector', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.exposeFunction('dashboard', args => store.getDashboardPayload(args));
  await page.evaluate(({html}) => {
    window.requests = [];
    window.showDashboard = dashboard => {
      document.querySelector('iframe').contentWindow.postMessage({
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: { content: [], structuredContent: dashboard },
      }, '*');
    };
    window.addEventListener('message', async event => {
      const {method, id, params} = event.data;
      if (id === undefined) return;
      const result = {content:[], structuredContent:{}};
      if (method === 'ui/initialize') {
        Object.assign(result, {protocolVersion:params.protocolVersion, hostInfo:{name:'test',version:'1'},
          hostCapabilities:{}, hostContext:{theme:'light'}});
      } else if (params?.name === 'app_get_dashboard') {
        const args = params.arguments ?? {};
        window.requests.push(args);
        if (window.pauseDashboard) {
          await new Promise(resolve => { window.resumeDashboard = resolve; });
        }
        result.structuredContent = await window.dashboard({...args, spendingAccountId: args.spendingAccountId ?? undefined});
      }
      event.source.postMessage({jsonrpc:'2.0', id, result}, '*');
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.append(frame);
  }, {html:readFileSync('dist/app.html','utf8')});
  const f = page.frameLocator('iframe');
  await f.locator('.pf-tab').filter({hasText:'Spending Breakdown'}).click();
  const period = f.getByLabel('Spending period');
  const start = f.getByLabel('Custom start date');
  const end = f.getByLabel('Custom end date');
  const range = f.getByTestId('spending-range');
  const merchants = f.locator('h3', {hasText:'Top Merchants'});
  const last = () => page.evaluate(() => window.requests.at(-1));
  const settle = () => f.locator('.pf-btn', {hasText:'Sync'}).and(f.locator(':enabled')).waitFor();
  await period.waitFor();

  await t.test('there is one period control, above the budgets, and no other date pickers', async () => {
    assert.equal(await f.locator('input[type="date"]').count(), 0);
    assert.equal(await f.getByRole('button', {name:'30D', exact:true}).count(), 0);
    const [p, b] = await Promise.all([period.boundingBox(), f.getByText('Budgets', {exact:true}).boundingBox()]);
    assert.ok(p.y < b.y, 'period selector sits above the Budgets card');
    assert.equal(await period.inputValue(), '30d');
    assert.equal(await merchants.innerText(), 'Top Merchants');
  });

  await t.test('a preset drives the whole tab', async () => {
    const before = await page.evaluate(() => window.requests.length);
    await period.selectOption('90d');
    await page.waitForFunction(n => window.requests.length > n, before);
    await settle();
    const req = await last();
    assert.equal(req.spendingPeriod, '90d');
    assert.equal(req.periodDays, 90);
    assert.equal(req.spendingStartDate, undefined);
    await period.selectOption('this_month');
    await settle();
    assert.equal((await last()).spendingPeriod, 'this_month');
  });

  await t.test('custom range starts from the range on screen and applies complete, ordered dates only', async () => {
    const shown = await range.innerText();
    await period.selectOption('custom');
    await start.waitFor();
    await settle();
    assert.equal(await period.inputValue(), 'custom');
    assert.equal(await range.innerText(), shown);
    const req = await last();
    assert.equal(req.spendingStartDate, await start.inputValue());
    assert.equal(req.spendingEndDate, await end.inputValue());

    await start.fill('2026-10-01');
    await end.fill('2026-10-31');
    await settle();
    let r = await last();
    assert.equal(r.spendingStartDate, '2026-10-01');
    assert.equal(r.spendingEndDate, '2026-10-31');
    assert.equal(await range.innerText(), 'Oct 1, 2026 – Oct 31, 2026');
    assert.equal(await merchants.innerText(), 'Top Merchants');

    const count = await page.evaluate(() => window.requests.length);
    await start.fill('2026-11-15');
    await f.getByText('Start date must be on or before the end date.').waitFor();
    assert.equal(await page.evaluate(() => window.requests.length), count, 'an inverted range is not requested');
    await start.fill('2026-10-15');
    await settle();
    r = await last();
    assert.equal(r.spendingStartDate, '2026-10-15');
  });

  await t.test('choosing a preset leaves the custom range', async () => {
    await period.selectOption('ytd');
    await settle();
    assert.equal(await start.count(), 0);
    const r = await last();
    assert.equal(r.spendingPeriod, 'ytd');
    assert.equal(r.spendingStartDate, undefined);
    assert.equal(await period.inputValue(), 'ytd');
  });

  await t.test('the account filter sits in the same bar and keeps the period', async () => {
    const account = f.getByLabel('Spending account');
    const id = await account.locator('option').nth(1).getAttribute('value');
    await account.selectOption(id);
    await settle();
    const r = await last();
    assert.equal(r.spendingAccountId, id);
    assert.equal(r.spendingPeriod, 'ytd');
  });

  await t.test('a host dashboard result releases the busy state of a superseded request', async () => {
    await f.getByLabel('Spending account').selectOption('all');
    await period.selectOption('30d');
    await settle();
    await page.evaluate(() => { window.pauseDashboard = true; });
    await period.selectOption('60d');
    await page.waitForFunction(() => window.resumeDashboard);
    try {
      await page.evaluate(payload => window.showDashboard(payload), store.getDashboardPayload({
        periodDays: 60, spendingPeriod: '60d', tab: 'overview',
      }));
      await settle();
    } finally {
      await page.evaluate(() => {
        window.pauseDashboard = false;
        window.resumeDashboard();
      });
    }
  });

  await t.test('no page errors', () => assert.deepEqual(errors, []));
});
