import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore } from './load.mjs';

// Exercise the actual public schemas and synthetic store in an offline MCP process.
async function fixture(t) {
  const store = await createStore(t);
  store.setAutoSyncFrequency('off');
  const account = store.upsertManualAccount({
    name: 'Example', institutionName: 'Fixture', currentBalance: 100, type: 'depository', subtype: 'checking',
  });
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'skills', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir],
    env: { NODE_OPTIONS: '--import=' + new URL('./e2e/offline.mjs', import.meta.url).href },
  }));
  const { tools } = await client.listTools();
  const schema = name => tools.find(tool => tool.name === name).inputSchema.properties;
  async function call(name, args = {}) {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }
  return { store, account, tools, schema, call };
}

test('financial discovery derives views and separates missing history from a zero balance', async t => {
  const { account, store, schema, call, tools } = await fixture(t);
  const reads = tools.filter(x => x.annotations?.readOnlyHint &&
    (!x._meta?.ui?.visibility || x._meta.ui.visibility.includes('model')));
  assert.ok(reads.some(x => x.name === 'get_accounts_overview'));
  assert.ok(reads.every(x => !x.name.startsWith('app_')));
  const tabs = schema('open_personal_finance').tab.enum;
  for (const tab of tabs) assert.equal((await call('open_personal_finance', { tab })).mode, 'live');
  const empty = await call('get_accounts_overview');
  assert.equal(empty.coverage.withoutTransactions, 1);
  assert.equal(empty.accounts[0].freshness, 'current');
  assert.equal(empty.accounts[0].holdingCount, 0);
  store.db.prepare(`INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category)
    VALUES('one',?,?,date('now','localtime','start of month','-1 day'),'Cafe','Cafe',-20,'Dining')`)
    .run(account.accountId, account.itemId);
  assert.equal((await call('get_accounts_overview')).accounts[0].transactionCount, 1);
  const trend = await call('get_monthly_trend', { months: 3 });
  const change = trend.completedMonthChanges.changes.find(x => x.metric === 'spending');
  assert.deepEqual(change, { metric: 'spending', delta: 20, pct: null });
  assert.equal((await call('get_monthly_trend', { months: 2 })).completedMonthChanges, null);
});

test('opening the dashboard gives the assistant totals and the view, never bank text', async t => {
  const { store, account, tools, call } = await fixture(t);
  store.upsertAccount({ accountId: 'bank', itemId: account.itemId, institutionName: 'BANKTEXT', name: 'BANKTEXT',
    type: 'depository', subtype: 'checking', currentBalance: 5 });
  store.db.prepare(`INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category)
    VALUES('one','bank',?,date('now','localtime'),'BANKTEXT','BANKTEXT',-20,'Dining')`).run(account.itemId);
  assert.ok(tools.some(x => x.name === 'app_get_dashboard' && x._meta.ui.visibility.join() === 'app'));
  assert.ok(JSON.stringify(await call('app_get_dashboard')).includes('BANKTEXT'));
  const opened = await call('open_personal_finance', { tab: 'transactions', accountId: 'bank', periodDays: 7 });
  assert.ok(!JSON.stringify(opened).includes('BANKTEXT'));
  assert.deepEqual(Object.keys(opened).sort(), ['cashFlow', 'initialTab', 'mode', 'selectedAccountId']);
  assert.deepEqual([opened.cashFlow.totalSpending, opened.initialTab, opened.selectedAccountId], [20, 'transactions', 'bank']);
});

test('merchant review detects conflicting history, stale evidence and rule changes before writing', async t => {
  const { store, account, call, schema } = await fixture(t);
  const insert = store.db.prepare(`INSERT INTO transactions
    (transaction_id,account_id,item_id,date,name,merchant_name,amount,category,category_overridden)
    VALUES(?,?,?,?,'Example Store','Example Store',-10,?,?)`);
  const add = (id, day, cat, manual) => insert.run(id, account.accountId, account.itemId, day, cat, manual);
  add('candidate', '2026-05-01', 'Other', 0);
  add('older', '2026-01-01', 'Other', 0);
  add('hand', '2026-05-01', 'Dining', 1);
  add('mixed', '2026-05-01', 'Groceries', 0);
  store.saveMerchantCategoryRule('example store', 'Groceries', true);
  const startDate = '2026-02-01';
  const { merchants } = await call('list_uncategorized', { startDate });
  assert.equal(merchants[0].reviewReasons.length, 2);
  assert.equal(merchants[0].transactionCount, 1);
  assert.ok(schema('categorize_merchants').assignments.maxItems > 0);
  const args = { assignments: [{ merchant: merchants[0].merchantKey, category: 'Dining' }], onlyOther: true, startDate };
  const preview = () => call('categorize_merchants', args);
  const confirm = previewId => call('categorize_merchants', { ...args, previewId, confirm: true });
  assert.equal((await confirm(undefined)).needsReview, true);
  const first = await preview();
  assert.equal(first.transactions, 1);
  store.db.exec("UPDATE transactions SET amount=-12 WHERE transaction_id='candidate'");
  assert.equal((await confirm(first.previewId)).needsReview, true);
  const next = await preview();
  store.saveMerchantCategoryRule('example store', 'Dining', true);
  assert.equal((await confirm(next.previewId)).needsReview, true);
  const approved = await preview();
  assert.equal((await confirm(approved.previewId)).updated, 1);
  assert.equal((await confirm(approved.previewId)).needsReview, true);
  assert.equal(store.getMerchantCategoryRules()[0].excludeFromSpending, true);
  const rows = store.db.prepare('SELECT transaction_id,category FROM transactions WHERE is_demo=0').all();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.transaction_id, r.category])),
    { candidate: 'Dining', older: 'Other', hand: 'Dining', mixed: 'Groceries' });
});

test('merchant paging continues beyond the current skip-array maximum without oversized requests', async t => {
  const { store, account, call, schema } = await fixture(t);
  const { limit, skipMerchants } = schema('list_uncategorized');
  const max = skipMerchants.maxItems;
  const size = Math.min(limit.maximum, schema('categorize_merchants').assignments.maxItems);
  const total = max + size + 1;
  store.db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
    INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category)
    SELECT 'id'||n,?,?,'2026-05-01','Sample'||n,'Sample'||n,-1,'Other' FROM seq`).run(total, account.accountId, account.itemId);
  const seen = new Set();
  let offset = 0;
  while (seen.size < total) {
    const skip = [...seen].slice(0, max);
    const page = await call('list_uncategorized', { limit: size, skipMerchants: skip, offset });
    for (const m of page.merchants) {
      assert.ok(!seen.has(m.merchantKey));
      seen.add(m.merchantKey);
    }
    assert.ok(page.merchants.length);
    offset = Math.max(0, seen.size - max);
    if (page.remainingMerchants === 0) {
      assert.equal(page.nextOffset, null);
      break;
    }
    assert.equal(page.nextOffset, page.offset + page.merchants.length);
  }
  assert.equal(seen.size, total);
});
