// Run after building with Playwright and Chrome available.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {createStore} from './load.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('transaction selections in the bundled dashboard', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const dashboard = store.getDashboardPayload({periodDays:30});
  const browser = await chromium.launch({channel:'chrome',headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.evaluate(({html, dashboard}) => {
    window.openLedgerAccount = () => {
      document.querySelector('iframe').contentWindow.postMessage({
        jsonrpc: '2.0', method: 'ui/notifications/tool-result',
        params: { content: [], structuredContent: {
          ...dashboard, initialTab: 'transactions', selectedAccountId: dashboard.accounts[0].accountId,
        } },
      }, '*');
    };
    window.addEventListener('message', event => {
      const {method,id,params} = event.data;
      if (id === undefined) return;
      const result = {content:[],structuredContent:{}};
      if (method === 'ui/initialize') {
        Object.assign(result, {protocolVersion:params.protocolVersion,hostInfo:{name:'test',version:'1'},
          hostCapabilities:{},hostContext:{theme:'light'}});
      } else if (params?.name === 'app_get_dashboard') {
        result.structuredContent = dashboard;
      } else if (params?.name === 'app_query_transactions') {
        window.lastQuery = params.arguments;
        const {page,search} = params.arguments;
        if (search === 'fail' && !window.failedOnce) {
          window.failedOnce = true;
          result.isError = true;
          result.content.push({type:'text',text:'Fixture unavailable'});
        } else {
          const count = search === 'ten' ? 10 : search === 'many' ? 15 : 2;
          const labels = Array.from({length: count}, (_, i) => String.fromCharCode(65 + i));
          const transactions = labels.map(letter => {
            const name = (search || 'Ledger') + page + letter;
            return {...dashboard.recentTransactions[0],transactionId:name,merchantName:name,name,displayName:null,pending:false,
              date:'2026-01-0'+page,amount:search==='penny'?-0.01:-10,category:'Dining',splits:[],tags:[]};
          });
          result.structuredContent = {mode:'demo',page,totalCount:102,totalPages:2,transactions,
            totalOutflow:1020,totalInflow:0,netAmount:-1020};
        }
      } else if (params?.name === 'app_combine_bill_txns') {
        window.combined = params.arguments.transactionIds;
      }
      event.source.postMessage({jsonrpc:'2.0',id,result},'*');
    });
    const frame = document.createElement('iframe');
    frame.width=1200;
    frame.height=900;
    frame.srcdoc=html;
    document.body.append(frame);
  }, {html:readFileSync('dist/app.html','utf8'), dashboard});
  const f = page.frameLocator('iframe');
  const button = name => f.getByRole('button',{name,exact:true}).first();
  const search = f.getByPlaceholder('Search merchant', {exact:false});
  const select = name => f.locator('tbody tr').filter({hasText:name}).getByRole('checkbox').click();
  const bulk = f.locator('.pf-bulk-bar');
  const reset = async () => {
    if (await bulk.isVisible()) await bulk.getByText('Clear',{exact:true}).click();
    await search.fill('');
    if (await f.getByText('Ledger2A',{exact:true}).isVisible()) await button('First').click();
    await f.getByText('Ledger1A',{exact:true}).waitFor();
  };
  await f.locator('.pf-tab').filter({hasText:'Transactions'}).click();
  await f.getByText('Ledger1A',{exact:true}).waitFor();

  await t.test('combining across pages submits every selected outflow',async () => {
    await select('Ledger1A');
    await button('Next').click();
    await select('Ledger2A');
    await button('Combine into Bill').click();
    await f.getByRole('button',{name:/^Combine \d+ Transaction/}).click();
    await page.waitForFunction(() => window.combined);
    assert.deepEqual(await page.evaluate(() => window.combined.sort()),['Ledger1A','Ledger2A']);
  });
  await reset();
  await t.test('Clear discards draft edits before selecting another row',async () => {
    await select('Ledger1A');
    const tag = f.getByPlaceholder('Add #tag...');
    await tag.fill('oldtag');
    await bulk.getByText('Clear',{exact:true}).click();
    await select('Ledger1B');
    assert.equal(await tag.inputValue(),'');
    assert.ok(await button('Apply').isDisabled());
  });
  await reset();
  await t.test('changing selection invalidates the previous bill draft', async () => {
    await select('Ledger1A');
    await button('Combine into Bill').click();
    await select('Ledger1B');
    assert.equal(await button('Close Combine').isVisible(),false);
  });
  await reset();
  await t.test('a different search cannot bulk-edit hidden selections',async () => {
    await select('Ledger1A');
    await search.fill('Other');
    await f.getByText('Other1A',{exact:true}).waitFor();
    assert.equal(await bulk.isVisible(),false);
  });
  await reset();
  await t.test('failed queries clear old rows and totals and disable export',async () => {
    await search.fill('fail');
    await f.getByText(/Fixture unavailable/).first().waitFor();
    assert.equal(await f.getByText('Ledger1A',{exact:true}).isVisible(),false);
    assert.equal(await f.locator('.pf-pagination-bar').getByText(/1,020/).count(),0);
    assert.ok(await button('Export CSV').isDisabled());
    await button('Retry').click();
    await f.getByText('fail1A',{exact:true}).waitFor();
    assert.equal(await search.inputValue(),'fail');
    assert.ok(await button('Export CSV').isEnabled());
  });
  await t.test('incomplete and fractional-cent splits are never silently dropped or rounded', async () => {
    await search.fill('');
    await f.getByText('Ledger1A',{exact:true}).click();
    await button('Split Transaction').click();
    const amounts = f.locator('.pf-split-row input[type=number]');
    await amounts.last().fill('');
    assert.ok(await button('Save Changes').isDisabled());
    await amounts.last().fill('4.001');
    assert.ok(await button('Save Changes').isDisabled());
    await amounts.last().fill('4.01');
    assert.ok(await button('Save Changes').isEnabled());
  });
  await t.test('a one-cent purchase starts with a valid single allocation', async () => {
    await f.locator('.pf-modal').press('Escape');
    await search.fill('penny');
    await f.getByText('penny1A',{exact:true}).click();
    await button('Split Transaction').click();
    const amounts = f.locator('.pf-split-row input[type=number]');
    assert.equal(await amounts.count(),1);
    assert.equal(await amounts.first().inputValue(),'0.01');
    assert.ok(await button('Save Changes').isEnabled());
  });
  await t.test('combobox Escape closes only the dropdown and supports arrow navigation', async () => {
    const combo = f.locator('.pf-split-row [role="combobox"]').first();
    await combo.click();
    await f.locator('.pf-combobox-menu [role="option"]').first().waitFor();
    assert.equal(await combo.getAttribute('aria-expanded'),'true');
    await combo.press('ArrowDown');
    const activeId = await combo.getAttribute('aria-activedescendant');
    assert.ok(activeId, 'expected aria-activedescendant after ArrowDown');
    await combo.press('Escape');
    assert.equal(await combo.getAttribute('aria-expanded'),'false');
    assert.ok(await f.locator('.pf-modal').isVisible(),'DetailModal should stay open after combobox Escape');
  });
  await t.test('DetailModal traps Tab focus inside the dialog', async () => {
    const inside = await f.locator('.pf-modal').evaluate(modal => {
      const focusable = Array.from(
        modal.querySelectorAll('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      ).filter(el => el.offsetParent !== null);
      const last = focusable[focusable.length - 1];
      last.focus();
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      const afterLast = modal.contains(document.activeElement);
      const first = focusable[0];
      first.focus();
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      const beforeFirst = modal.contains(document.activeElement);
      return { afterLast, beforeFirst, count: focusable.length };
    });
    assert.ok(inside.count >= 2);
    assert.equal(inside.afterLast, true);
    assert.equal(inside.beforeFirst, true);
  });
  await t.test('keyboard Enter opens a transaction row', async () => {
    await f.locator('.pf-modal').press('Escape');
    await f.locator('.pf-modal').waitFor({state:'hidden'});
    const row = f.locator('tbody tr.pf-table-row-clickable').first();
    await row.focus();
    await row.press('Enter');
    await f.locator('.pf-modal').waitFor();
    await f.locator('.pf-modal').press('Escape');
  });
  await t.test('tables with more than 10 rows automatically stick headers on scroll', async () => {
    const wrap = f.locator('.pf-table-wrap').first();

    // Exactly 10 rows: table wrapper stays unbounded and header stays static.
    await search.fill('ten');
    await f.locator('tbody tr').nth(9).waitFor();
    const tenState = await wrap.evaluate(el => {
      const th = el.querySelector('thead th');
      const wrapStyle = getComputedStyle(el);
      const thStyle = th ? getComputedStyle(th) : null;
      return {
        rowCount: el.querySelectorAll('tbody tr').length,
        maxHeight: wrapStyle.maxHeight,
        thPosition: thStyle?.position,
      };
    });
    assert.equal(tenState.rowCount, 10);
    assert.equal(tenState.maxHeight, 'none');
    assert.equal(tenState.thPosition, 'static');

    // 15 rows (>10): table wrapper becomes scrollable and header sticks at top: 0.
    await search.fill('many');
    await f.locator('tbody tr').nth(14).waitFor();
    const manyState = await wrap.evaluate(el => {
      const th = el.querySelector('thead th');
      const wrapStyle = getComputedStyle(el);
      const thStyle = th ? getComputedStyle(th) : null;
      const wrapTop = el.getBoundingClientRect().top;
      const prevMax = el.style.maxHeight;
      if (el.scrollHeight <= el.clientHeight) el.style.maxHeight = '160px';
      el.scrollTop = 120;
      const thTopAfter = th ? th.getBoundingClientRect().top : 0;
      const scrolled = el.scrollTop;
      el.style.maxHeight = prevMax;
      return {
        rowCount: el.querySelectorAll('tbody tr').length,
        maxHeight: wrapStyle.maxHeight,
        thPosition: thStyle?.position,
        thTop: thStyle?.top,
        thBg: thStyle?.backgroundColor,
        wrapTop,
        thTopAfter,
        scrolled,
      };
    });
    assert.equal(manyState.rowCount, 15);
    assert.notEqual(manyState.maxHeight, 'none');
    assert.equal(manyState.thPosition, 'sticky');
    assert.equal(manyState.thTop, '0px');
    assert.notEqual(manyState.thBg, 'rgba(0, 0, 0, 0)');
    assert.ok(manyState.scrolled > 0, 'expected table wrapper to scroll');
    assert.ok(Math.abs(manyState.thTopAfter - manyState.wrapTop) <= 2,
      `expected header pinned to top after scroll (got ${manyState.thTopAfter} vs ${manyState.wrapTop})`);
  });
  await t.test('an assistant opening an account clears previous ledger filters and selections', async () => {
    await f.locator('input[title="From date"]').fill('2026-01-01');
    await f.locator('input[title="To date"]').fill('2026-01-07');
    await f.getByPlaceholder('Min $').fill('5');
    await select('many1A');
    await page.evaluate(() => window.openLedgerAccount());
    await f.getByText('Ledger1A', {exact:true}).waitFor();
    const query = await page.evaluate(() => window.lastQuery);
    assert.equal(query.accountId, dashboard.accounts[0].accountId);
    for (const key of ['startDate', 'endDate', 'minAmount', 'search']) assert.equal(query[key], undefined);
    assert.equal(await bulk.isVisible(), false);
  });
  assert.deepEqual(errors,[]);
});
