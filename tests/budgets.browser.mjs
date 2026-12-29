// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore, load} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('budget editor in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const {shiftMonth, monthKeyOf} = await load('src/server/budgets.ts');
  const since = shiftMonth(monthKeyOf(new Date()), -18);
  store.setCategoryBudget('Fixture A', 123, 'demo', {rollover:true, rolloverSince:since});
  store.setCategoryBudget('Fixture B', 456, 'demo');
  store.setCategoryBudget('Fixture C', 789, 'demo');
  const demoAccount = store.getAccounts('demo').find(account => account.subtype === 'checking');
  store.upsertTransaction({
    transactionId:'fixture-refund', accountId:demoAccount.accountId, itemId:demoAccount.itemId, isDemo:true,
    date:shiftMonth(monthKeyOf(new Date()), -1) + '-05', name:'Refund', merchantName:'Fixture',
    amount:30, category:'Fixture A',
  });
  const dashboard = store.getDashboardPayload({periodDays:30});
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.evaluate(({html,dashboard}) => {
    window.addEventListener('message', event => {
      const {method,id,params} = event.data;
      if (id === undefined) return;
      const result = {content:[],structuredContent:{}};
      const send = () => event.source.postMessage({jsonrpc:'2.0',id,result},'*');
      if (method === 'ui/initialize') {
        Object.assign(result,{protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},
          hostCapabilities:{},hostContext:{theme:'light'}});
      } else if (params?.name === 'app_get_dashboard') {
        result.structuredContent = dashboard;
      } else if (params?.name === 'app_set_budget') {
        result.structuredContent = {dashboard};
        window.saved = params.arguments;
        window.finishSave = send;
        return;
      } else if (params?.name === 'app_delete_budget') {
        dashboard.budgets = dashboard.budgets.filter(b => b.category !== params.arguments.category);
        result.structuredContent = {dashboard};
      }
      send();
    });
    const frame = document.createElement('iframe');
    frame.width = 1200;
    frame.height = 900;
    frame.srcdoc = html;
    document.body.append(frame);
  }, {html:readFileSync('dist/app.html','utf8'), dashboard});
  const f = page.frameLocator('iframe');
  await f.locator('.pf-tab').filter({hasText:'Spending Breakdown'}).click();
  const row = name => f.locator('.pf-clickable-item').filter({hasText:name});
  const edit = name => row(name).getByTitle('Edit budget').click();
  const save = f.getByRole('button',{name:'Save Budget'});
  await t.test('rollover history displays a refund and its effective monthly limit', async () => {
    await f.getByRole('button',{name:'12-mo history'}).click();
    const month = row('Fixture A').getByTitle(/-\$30\.00 of \$2,214\.00$/);
    await month.waitFor();
    const bar = month.locator('.pf-budget-history-bar');
    assert.ok((await bar.boundingBox()).height > 0);
    assert.equal(await bar.evaluate(element => element.style.bottom), '0%');
  });
  await edit('Fixture A');
  await t.test('editing an older rollover shows the actual start month', async () => {
    assert.equal(await f.locator('select[title^="Leftover"]').inputValue(), since);
  });
  await t.test('a delayed save cannot overwrite or close a new draft', async () => {
    await save.click();
    await page.waitForFunction(() => !!window.finishSave);
    const locked = await save.isDisabled() && await row('Fixture B').getByTitle('Edit budget').isDisabled()
      && await f.getByPlaceholder('Monthly limit ($)').isDisabled();
    await page.evaluate(() => window.finishSave());
    await save.waitFor({state:'hidden'});
    assert.equal(await page.evaluate(() => window.saved.rolloverSince), since);
    assert.ok(locked);
  });
  await t.test('deleting the budget being edited closes the obsolete form', async () => {
    await edit('Fixture B');
    await row('Fixture C').getByTitle('Delete budget').click();
    assert.equal(await row('Fixture C').count(), 1, 'the first click only asks');
    await f.getByRole('button', { name: 'Delete', exact: true }).click();
    await row('Fixture C').waitFor({state:'hidden'});
    assert.equal(await f.getByPlaceholder('Monthly limit ($)').inputValue(), '456');
    await row('Fixture B').getByTitle('Delete budget').click();
    assert.equal(await row('Fixture B').count(), 1, 'the first click only asks');
    await f.getByRole('button', { name: 'Delete', exact: true }).click();
    await row('Fixture B').waitFor({state:'hidden'});
    assert.equal(await save.isVisible(), false);
  });
  assert.deepEqual(errors, []);
});
