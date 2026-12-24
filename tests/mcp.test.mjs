import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, load } from './load.mjs';

const { transactionCsv } = await load('src/ui/transactionCsv.ts');

test('MCP dashboard, model, transaction totals and CSV agree above 10,000 rows', async t => {
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 100, type: 'depository', subtype: 'checking',
  });
  store.setAutoSyncFrequency('off');
  store.db.prepare(`WITH RECURSIVE seq(n) AS (
    VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10001
  ) INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category)
    SELECT 'sample'||n,?,?,date('now','localtime','-1 day'),'Cafe','Cafe',-1,'Dining' FROM seq`)
    .run(account.accountId, account.itemId);
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'finance-regression', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir],
  }));
  const { tools } = await client.listTools();
  for (const tool of tools) assert.ok(tool.name.length <= 26, tool.name);
  const query = 'app_query_transactions';
  assert.deepEqual(tools.find(tool => tool.name === query)._meta.ui.visibility, ['app']);
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024, name);
    return result.structuredContent;
  }
  const dashboard = await call('app_get_dashboard');
  const model = await call('get_spending_breakdown');
  assert.equal(dashboard.cashFlow.totalSpending, 10001);
  assert.equal(model.cashFlow.netCashFlow, -10001);
  const page = await call(query);
  assert.equal(page.totalOutflow, 10001);
  assert.equal(page.transactions.length, 100);
  const read = exportOffset => call(query, { exportOffset });
  const { count, csv } = await transactionCsv('live', read);
  assert.equal(count, 10001);
  assert.equal(csv.split('\r\n').length, count + 1);
  await assert.rejects(transactionCsv('live', offset => {
    if (offset) store.updateTransactionMeta({ transactionId: 'sample1', note: 'changed' });
    return read(offset);
  }), /changed/);
  store.db.exec("UPDATE transactions SET date = date('now','localtime','-18 days') WHERE transaction_id='sample1'");
  for (const name of ['get_spending_breakdown', 'open_personal_finance', 'app_get_dashboard']) {
    const result = await call(name, {periodDays: 7});
    assert.equal(result.cashFlow.totalSpending, 10000);
    assert.equal(result.cashFlow.periodDays, 7);
  }
  for (const periodDays of [5, 366]) {
    const edit = await call('app_update_transaction', {transactionId:'sample1', note:'receipt', periodDays});
    assert.equal(edit.dashboard.cashFlow.periodDays, periodDays);
  }
  const transactionIds = ['sample1'];
  store.updateTransactionMeta({transactionId:'sample1', tags:Array.from({length:12}, (_, i) => 'tag' + i)});
  for (const name of ['app_bulk_update_txns', 'tag_transactions']) {
    const args = {transactionIds, addTag:'trip'};
    const previewId = name === 'tag_transactions' ? (await call(name, args)).previewId : undefined;
    const result = await call(name, previewId ? {...args, confirm:true, previewId} : args);
    assert.equal(result.updated, 0);
    assert.equal(result.tagLimitSkipped, 1);
  }
  const swapArgs = {transactionIds, addTag:'trip', removeTag:'tag0'};
  const swap = await call('tag_transactions', {...swapArgs, confirm:true, previewId:(await call('tag_transactions', swapArgs)).previewId});
  assert.equal(swap.updated, 1);
  assert.equal(swap.tagLimitSkipped, 0);
  await t.test('explicitly empty drill-downs never expand to the whole ledger', async () => {
    for (const options of [{}, {exportOffset:0}]) {
      const empty = await call(query, {transactionIds:[], ...options});
      assert.equal(empty.totalCount, 0);
      assert.deepEqual(empty.transactions, []);
    }
  });
  await t.test('large drill-downs support paging, summaries and CSV', async () => {
    const transactionIds = Array.from({length:620}, (_, i) => 'sample'+(i+1));
    const page = await call(query, {transactionIds, page:7});
    assert.equal(page.totalCount,620);
    assert.equal(page.totalOutflow,620);
    assert.equal(page.transactions.length,20);
    const exported = await transactionCsv('live', exportOffset => call(query, {transactionIds,exportOffset}));
    assert.equal(exported.count,620);
  });
});

test('a long merchant key from list_uncategorized round-trips into categorize_merchants', async t => {
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 100, type: 'depository', subtype: 'checking',
  });
  store.setAutoSyncFrequency('off');
  const longName = 'Very Long Merchant Name '.repeat(5).trim();
  store.upsertTransaction({
    transactionId: 'long1', accountId: account.accountId, itemId: account.itemId, date: '2026-01-05',
    name: longName, merchantName: longName, amount: -12, category: 'Other',
  });
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'long-key', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir] }));
  const listed = await client.callTool({ name: 'list_uncategorized', arguments: {} });
  const key = (listed.structuredContent?.merchants ?? [])[0]?.merchantKey
    ?? /merchant "([^"]+)"/.exec(listed.content[0].text)?.[1];
  assert.ok(key && key.length > 64, `expected a key longer than 64 characters, got ${key}`);
  const preview = await client.callTool({ name: 'categorize_merchants', arguments: { assignments: [{ merchant: key, category: 'Dining' }] } });
  assert.notEqual(preview.structuredContent?.ok, false, preview.content[0].text);
});
