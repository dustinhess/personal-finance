// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('investment balances distinguish a CSV-only account from synced holdings', async t => {
  const store = await createStore(t);
  const manual = store.upsertManualAccount({name:'Fixture 401(k)', institutionName:'Fixture',
    type:'investment', subtype:'401k', currentBalance:2000});
  store.upsertConnection({itemId:'bridge', label:'Fixture Bridge', provider:'simplefin',
    lastSyncedAt:new Date().toISOString()});
  store.upsertAccount({accountId:'broker', itemId:'bridge', name:'Fixture Brokerage',
    type:'investment', subtype:'brokerage', currentBalance:3000});
  store.upsertHolding({holdingId:'fund', accountId:'broker', symbol:'FUND', description:'Fixture Fund',
    shares:30, marketValue:2700});
  store.upsertTransaction({transactionId:'imp_fixture', accountId:manual.accountId, itemId:manual.itemId,
    date: new Date().toISOString().slice(0,10), name:'401k contribution', merchantName:'Fixture', amount:100,
    category:'Transfer'});
  const dashboard = store.getDashboardPayload({periodDays:30});
  dashboard.simplefin.lastSyncedAt = new Date().toISOString();
  assert.equal(dashboard.summary.investmentsTotal, 5000);
  assert.equal(dashboard.summary.netWorth, 5000);
  assert.equal(dashboard.holdings.length, 1);

  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(90000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluate(({html,dashboard}) => {
    window.addEventListener('message', event => {
      const {method,id,params} = event.data;
      if (id === undefined) return;
      let result = {content:[], structuredContent:{}};
      if (method === 'ui/initialize') {
        result = {protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},
          hostCapabilities:{},hostContext:{theme:'light'}};
      } else if (params?.name === 'app_get_dashboard') {
        result.structuredContent = dashboard;
      } else if (params?.name === 'app_investment_savings') {
        result.structuredContent = {investmentSavings:{...dashboard.investmentSavings, ...params.arguments}};
      } else if (params?.name === 'app_investment_history') {
        result.structuredContent = {performance:{period:params.arguments.period,periodLabel:'Fixture',
          accountId:params.arguments.accountId,points:[],holdingReturns:[]}};
      }
      event.source.postMessage({jsonrpc:'2.0',id,result},'*');
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.appendChild(frame);
  }, {html:readFileSync('dist/app.html','utf8'), dashboard});

  const frame = page.frameLocator('iframe');
  const balances = frame.locator('.pf-kpi').filter({hasText:'Investment Account Balances'});
  await balances.getByText('Synced via SimpleFIN $3,000.00').waitFor();
  await balances.getByText('Manual / CSV $2,000.00').waitFor();
  await frame.getByText('Includes saved balances for synced and manual accounts.').waitFor();

  await frame.locator('.pf-tab').getByText('Investments',{exact:true}).click();
  const holdings = frame.locator('.pf-kpi').filter({hasText:'Tracked Holdings Value'});
  await balances.getByText('$5,000.00',{exact:true}).waitFor();
  await holdings.getByText('$2,700.00',{exact:true}).waitFor();
  await frame.getByText('Contributions and withdrawals detected in synced and CSV-imported transactions', {exact:false}).waitFor();
  await frame.getByLabel('Filter investment views by account').selectOption(manual.accountId);
  await holdings.getByText('$0.00',{exact:true}).waitFor();
  await balances.getByText('$5,000.00',{exact:true}).waitFor();
  await balances.getByText('Total across all investment accounts',{exact:true}).waitFor();
  await frame.getByRole('button',{name:'By Account Type'}).click();
  await frame.getByText('Uses saved balances for synced and manual investment accounts in the account filter.').waitFor();
  await frame.getByText('Position details come from SimpleFIN.',{exact:false}).waitFor();
  assert.deepEqual(errors, []);
});
