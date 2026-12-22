// After npm run build, run node --test tests/income.browser.mjs with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('Income tab in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const dashboard = store.getDashboardPayload({periodDays:30});
  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.evaluate(({html, dashboard}) => {
    window.failIncome = false;
    window.revision = 0;
    // Simulate the MCP host. Each refresh changes the recognized payroll count.
    window.addEventListener('message', event => {
      const {method, id, params} = event.data;
      if (id === undefined) return;
      const name = params?.name;
      const result = {content:[], structuredContent:{}};
      if (method === 'ui/initialize') {
        Object.assign(result, {protocolVersion: params.protocolVersion, hostInfo:{name:'test',version:'1'},
          hostCapabilities:{}, hostContext:{theme:'light'}});
      } else if (name === 'app_get_dashboard') {
        dashboard.otherIncome.excludedPaystubCount = 600 + window.revision;
        result.structuredContent = dashboard;
      } else if (name === 'get_other_income') {
        const months = params.arguments.months;
        if (window.failIncome) {
          result.isError = true;
          result.content.push({type:'text', text:'Fixture unavailable'});
        } else {
          result.structuredContent = {otherIncome: {...dashboard.otherIncome,
            monthsRequested:months, excludedPaystubCount:months * 100 + window.revision}};
        }
      }
      event.source.postMessage({jsonrpc:'2.0', id, result}, '*');
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.append(frame);
  }, {html:readFileSync('dist/app.html','utf8'), dashboard});
  const f = page.frameLocator('iframe');
  const button = name => f.getByRole('button', {name, exact:true});
  const count = n => f.getByText(n + ' recognized paystubs', {exact:true}).waitFor();
  const refresh = async revision => {
    await page.evaluate(n => { window.revision = n; }, revision);
    await button('Sync').click();
    await f.getByText('Refreshed Demo Mode dashboard.', {exact:true}).first().waitFor();
  };
  await f.locator('.pf-tab').filter({hasText:'Income'}).click();
  await count(600);

  await t.test('sync refreshes non-default income windows', async () => {
    for (const [months, revision] of [[3, 1], [12, 2]]) {
      await button(months + 'M').click();
      await count(months * 100 + revision - 1);
      await refresh(revision);
      await count(months * 100 + revision);
    }
  });
  await t.test('unchanged saved settings do not overwrite an unsaved payday', async () => {
    await button('6M').click();
    await button('Monthly').click();
    await f.getByLabel('Monthly payday').selectOption('17');
    await refresh(3);
    await count(603);
    assert.equal(await f.getByLabel('Monthly payday').inputValue(), '17');
  });
  await t.test('failed window requests show an error and a correctly labeled fallback', async () => {
    await page.evaluate(() => { window.failIncome = true; });
    await button('12M').click();
    await f.getByRole('alert').filter({hasText:'6M'}).waitFor();
    assert.equal(await f.locator('.pf-subtab.active').innerText(), '6M');
    await count(603);
    await page.evaluate(() => { window.failIncome = false; });
    await button('12M').click();
    await count(1203);
    assert.equal(await f.getByRole('alert').filter({hasText:'6M'}).count(), 0);
  });
  await t.test('large Income cards are collapsible and expand back', async () => {
    for (const [heading, bodyId] of [
      ['Pay-Period Setup', '#pf-income-pay-period-body'],
      ['Monthly Other Income Breakdown', '#pf-income-monthly-body'],
      ['Other Income Sources', '#pf-income-sources-body'],
      ['Recognized Paystubs', '#pf-income-paystubs-body'],
      ['Recent Other Income Inflows', '#pf-income-recent-body'],
    ]) {
      const card = f.locator('.pf-card').filter({ has: f.locator('h3').filter({ hasText: heading }) }).first();
      const body = card.locator(bodyId);
      const collapseBtn = card.getByRole('button', { name: 'Collapse', exact: true });
      assert.ok(await body.isVisible());
      assert.equal(await collapseBtn.getAttribute('aria-expanded'), 'true');
      await collapseBtn.click();
      assert.equal(await body.count(), 0);
      const expandBtn = card.getByRole('button', { name: 'Expand', exact: true });
      assert.equal(await expandBtn.getAttribute('aria-expanded'), 'false');
      await expandBtn.click();
      assert.ok(await body.isVisible());
    }
  });
  assert.deepEqual(errors, []);
});
