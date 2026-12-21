// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore, load} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('Reports and Bills in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  store.setUiPref('reports.month', '2020-01');
  const dashboard = store.getDashboardPayload({periodDays:30});
  const {buildMonthlyReport} = await load('src/server/reports.ts');
  const report = buildMonthlyReport(store, 'demo');
  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2200);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.evaluate(({html, dashboard, report}) => {
    window.hold = false;
    window.empty = false;
    window.pending = [];
    window.downloads = 0;
    let sync = 0;
    window.addEventListener('message', event => {
      const {method, id, params} = event.data;
      if (id === undefined) return;
      const name = params?.name;
      const result = {content:[], structuredContent:{}};
      const send = () => event.source.postMessage({jsonrpc:'2.0', id, result}, '*');
      if (method === 'ui/initialize') {
        Object.assign(result, {protocolVersion:params.protocolVersion, hostInfo:{name:'test',version:'1'},
          hostCapabilities:{}, hostContext:{theme:'light'}});
      } else if (name === 'app_get_dashboard') {
        dashboard.asOf = new Date(Date.now() + ++sync * 1000).toISOString();
        result.structuredContent = dashboard;
      } else if (name === 'app_get_report') {
        const month = params.arguments.month;
        const label = 'Fixture ' + month + ' revision ' + sync;
        if (!window.empty) result.structuredContent = {report:{...report, month, label, isPartial:false,
          newSubscriptions:[{merchantName:label, category:'Other', date:month+'-01', cadence:'monthly', amount:1, estimatedMonthly:1}]}};
        if (window.hold) { window.pending.push(send); return; }
      } else if (name === 'app_export_report') {
        result.structuredContent = {path:'/fixture/report.csv',fileName:'report.csv',content:'test'};
      }
      send();
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.append(frame);
    frame.onload = () => frame.contentWindow.HTMLAnchorElement.prototype.click = () => {window.downloads++};
  }, {html:readFileSync('dist/app.html','utf8'), dashboard, report});
  const f = page.frameLocator('iframe');
  const tab = name => f.locator('.pf-tab').filter({hasText:name}).click();
  const button = name => f.getByRole('button', {name, exact:true});
  const fixture = f.getByText(/^Fixture /).first();
  const month = f.getByLabel('Month',{exact:true});
  const billsMonth = f.getByLabel('Subscription changes month');
  const hold = () => page.evaluate(() => {window.hold=true});
  const release = async () => {
    await page.evaluate(() => {window.hold=false; window.pending.reverse().forEach(send => send()); window.pending=[]});
    await f.getByText('Building report…').waitFor({state:'hidden'});
    await f.getByText('Loading subscription changes…').waitFor({state:'hidden'});
  };
  const refresh = async () => {
    const old = await fixture.innerText();
    await button('Sync').click();
    await f.getByText(old,{exact:true}).waitFor({state:'hidden'});
    assert.notEqual(await fixture.innerText(),old);
  };
  await tab('Reports');
  await fixture.waitFor();
  await t.test('persisted older month stays selectable and view toggles expose aria-pressed', async () => {
    assert.equal(await month.inputValue(), '2020-01');
    const hasOption = await month.evaluate(el => Array.from(el.options).some(o => o.value === '2020-01'));
    assert.equal(hasOption, true);
    assert.equal(await button('Monthly review').getAttribute('aria-pressed'), 'true');
    assert.equal(await button('Year-end summary').getAttribute('aria-pressed'), 'false');
    await button('Year-end summary').click();
    assert.equal(await button('Year-end summary').getAttribute('aria-pressed'), 'true');
    assert.equal(await button('Monthly review').getAttribute('aria-pressed'), 'false');
    await button('Monthly review').click();
    await fixture.waitFor();
  });
  await t.test('reports refresh on dashboard sync',refresh);
  await t.test('a disk export does not also download a second copy',async () => {
    await button('Export CSV').click();
    await f.locator('code').filter({hasText:'report.csv'}).waitFor();
    assert.equal(await page.evaluate(() => window.downloads),0);
  });
  await t.test('exports wait until the selected month is ready',async () => {
    await hold();
    await month.selectOption({index:1});
    await page.waitForFunction(() => window.pending.length === 1);
    const disabled = await button('Export CSV').isDisabled() && await button('Printable HTML').isDisabled();
    await release();
    assert.ok(disabled);
  });
  await t.test('the latest month wins when responses arrive in reverse order',async () => {
    await hold();
    await month.selectOption({index:2});
    await month.selectOption({index:3});
    await page.waitForFunction(() => window.pending.length === 2);
    await release();
    await button('Refresh').waitFor();
    await f.locator('.pf-card-title').filter({hasText:'Fixture ' + await month.inputValue()}).waitFor();
  });
  await tab('Bills');
  await billsMonth.waitFor();
  await fixture.waitFor();
  await t.test('subscription changes refresh with the same number of bills',refresh);
  await t.test('switching months hides outdated subscription changes',async () => {
    await hold();
    await billsMonth.selectOption({index:1});
    await page.waitForFunction(() => window.pending.length === 1);
    const stale = await fixture.isVisible();
    await release();
    assert.ok(!stale);
  });
  await t.test('missing report data displays an error instead of perpetual loading',async () => {
    await page.evaluate(() => {window.empty=true});
    await billsMonth.selectOption({index:2});
    await f.locator('.pf-notice-error').waitFor();
  });
  assert.deepEqual(errors,[]);
});
