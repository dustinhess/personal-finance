import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { createStore } from './load.mjs';

async function fixture(t) {
  const store = await createStore(t);
  store.setAutoSyncFrequency('off');
  store.setDataMode('live');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'write-preview', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir],
  }));
  const { accountId, itemId } = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 1000, type: 'depository', subtype: 'checking',
  });
  const today = new Date().toISOString().slice(0, 10);
  for (const id of ['t1', 't2']) {
    store.upsertTransaction({
      transactionId: id, accountId, itemId, name: 'Coffee Shop', merchantName: 'Coffee Shop',
      category: 'Other', date: today, amount: -5,
    });
  }
  store.setCategoryBudget('Dining', 50);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError, text: result.content[0]?.text, ...result.structuredContent };
  };
  return { store, call };
}

const CASES = [
  { tool: 'categorize_transactions', args: { transactionIds: ['t1', 't2'], newCategory: 'Dining' } },
  { tool: 'tag_transactions', args: { transactionIds: ['t1', 't2'], addTag: 'treat' } },
  { tool: 'set_transaction_note', args: { transactionIds: ['t1'], note: 'latte' } },
  { tool: 'set_budget', args: { category: 'Dining', monthlyLimit: 80 } },
];

const snapshot = store => JSON.stringify([
  store.queryAllTransactions('live').map(t => [t.transactionId, t.category, t.tags, t.note]),
  store.getBudgets(),
]);

for (const { tool, args } of CASES) {
  test(`${tool} refuses confirm without a matching preview`, async t => {
    const { store, call } = await fixture(t);
    const before = snapshot(store);

    const skipped = await call(tool, { ...args, confirm: true });
    assert.equal(skipped.needsReview, true);
    assert.equal(skipped.applied, false);

    const forged = await call(tool, { ...args, confirm: true, previewId: 'a'.repeat(64) });
    assert.equal(forged.needsReview, true);
    assert.equal(snapshot(store), before, 'nothing may change without the preview');

    const preview = await call(tool, args);
    assert.equal(preview.preview, true);
    assert.match(preview.previewId, /^[0-9a-f]{64}$/);
    assert.equal(snapshot(store), before, 'a preview changes nothing');

    const applied = await call(tool, { ...args, confirm: true, previewId: preview.previewId });
    assert.equal(applied.applied, true);
    assert.notEqual(snapshot(store), before);
  });
}

test('a previewId does not carry over to different arguments or changed data', async t => {
  const { store, call } = await fixture(t);
  const preview = await call('categorize_transactions', { transactionIds: ['t1'], newCategory: 'Dining' });
  const before = snapshot(store);

  const otherArgs = await call('categorize_transactions', {
    transactionIds: ['t1'], newCategory: 'Groceries', confirm: true, previewId: preview.previewId,
  });
  assert.equal(otherArgs.needsReview, true);
  const otherTool = await call('tag_transactions', {
    transactionIds: ['t1'], addTag: 'x', confirm: true, previewId: preview.previewId,
  });
  assert.equal(otherTool.needsReview, true);

  store.updateTransactionMeta({ transactionId: 't1', note: 'edited after the preview' });
  const stale = await call('categorize_transactions', {
    transactionIds: ['t1'], newCategory: 'Dining', confirm: true, previewId: preview.previewId,
  });
  assert.equal(stale.needsReview, true);
  assert.equal(snapshot(store).includes('Dining'), before.includes('Dining'));
  assert.equal(store.queryAllTransactions('live').find(t => t.transactionId === 't1').category, 'Other');
});

test('reset_bill_decisions refuses confirm without a matching preview', async t => {
  const { call } = await fixture(t);
  const skipped = await call('reset_bill_decisions', { confirm: true });
  assert.equal(skipped.needsReview, true);
  assert.equal(skipped.applied, false);
  const preview = await call('reset_bill_decisions', {});
  assert.match(preview.previewId, /^[0-9a-f]{64}$/);
  const scoped = await call('reset_bill_decisions', { merchantKeys: ['x'], confirm: true, previewId: preview.previewId });
  assert.equal(scoped.needsReview, true, 'a different filter needs its own preview');
  const applied = await call('reset_bill_decisions', { confirm: true, previewId: preview.previewId });
  assert.equal(applied.applied, true);
});
