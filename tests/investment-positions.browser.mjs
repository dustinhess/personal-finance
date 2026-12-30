// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('investment position totals in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const dashboard = store.getDashboardPayload({periodDays:30});
  const [holding] = dashboard.holdings;
  dashboard.holdings = [
    {...holding, holdingId:'retirement', symbol:'FUND', description:'Retirement lot', shares:1, marketValue:100, dayChange:2},
    {...holding, holdingId:'taxable', symbol:'FUND', description:'Taxable lot', shares:1, marketValue:200, dayChange:3},
    {...holding, holdingId:'short', symbol:'SHORT', description:'Short position', shares:-2, marketValue:-80, dayChange:5},
  ];
  const holdingReturns = [
    {holdingId:'retirement', symbol:'FUND', startValue:90, endValue:100, hasMarketHistory:true},
    {holdingId:'taxable', symbol:'FUND', startValue:150, endValue:200, hasMarketHistory:true},
  ];
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(90000);
  await page.route('**/*', route => route.abort());
  await page.evaluate(({html, dashboard, holdingReturns}) => {
    window.addEventListener('message', event => {
      const {method,id,params} = event.data;
      if (id === undefined) return;
      let result = {content:[],structuredContent:{}};
      if (method === 'ui/initialize') {
        result = {protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},
          hostCapabilities:{},hostContext:{theme:'light'}};
      } else if (params?.name === 'app_get_dashboard') {
        result.structuredContent = dashboard;
      } else if (params?.name === 'app_investment_history') {
        result.structuredContent = {performance:{period:params.arguments.period,periodLabel:'Fixture',
          accountId:null,points:[],holdingReturns}};
      }
      event.source.postMessage({jsonrpc:'2.0',id,result},'*');
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.appendChild(frame);
  }, {html:readFileSync(process.env.FINANCE_TEST_UI ?? 'dist/app.html','utf8'),dashboard,holdingReturns});
  const frame = page.frameLocator('iframe');
  await frame.locator('.pf-tab').filter({hasText:'Investments'}).click();

  await t.test("Day's Change includes losses from rising prices on short positions", async () => {
    const dailyChange = frame.locator('.pf-kpi').filter({hasText:"Day's Change"}).locator('.pf-kpi-value');
    assert.equal(await dailyChange.innerText(), '-$5.00');
  });

  await t.test('grouped returns use only the lots visible after filtering by description', async () => {
    await frame.getByRole('columnheader',{name:'Fixture Return',exact:true}).waitFor();
    await frame.getByLabel('Group by Ticker').check();
    const row = frame.locator('tbody tr').filter({hasText:'Retirement lot'});
    assert.match(await row.innerText(), /\+\$60\.00/);
    await frame.getByPlaceholder('Filter ticker or name...').fill('Retirement');
    assert.match(await row.innerText(), /\+\$10\.00.*11\.11%/s);
  });
});
