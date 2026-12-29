import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { approvingClient, createStore } from './load.mjs';

async function fixture(t, client = approvingClient('write-preview')) {
  const store = await createStore(t);
  store.setAutoSyncFrequency('off');
  store.setDataMode('live');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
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

test('a remembered category previews and binds every other transaction it changes', async t => {
  const { store, call } = await fixture(t);
  const { accountId, itemId } = store.queryAllTransactions('live')[0];
  const today = new Date().toISOString().slice(0, 10);
  const add = (transactionId) => store.upsertTransaction({
    transactionId, accountId, itemId, name: 'Coffee Shop', merchantName: 'Coffee Shop',
    category: 'Other', date: today, amount: -7,
  });
  store.updateTransactionMeta({ transactionId: 't2', category: 'Gifts', excludeFromSpending: true });
  add('t3');
  const args = { transactionIds: ['t1'], newCategory: 'Dining', rememberForMerchant: true };

  const preview = await call('categorize_transactions', args);
  assert.equal(preview.matched, 1);
  assert.equal(preview.alsoChanged, 2);
  assert.match(preview.text, /also change 2 other transaction\(s\)/);
  assert.match(preview.text, /1 of them already have a category set/);
  assert.match(preview.text, /\| Gifts/);

  // Another row that the rule would change makes the approval stale.
  add('t4');
  const stale = await call('categorize_transactions', { ...args, confirm: true, previewId: preview.previewId });
  assert.equal(stale.needsReview, true);

  const fresh = await call('categorize_transactions', args);
  assert.equal(fresh.alsoChanged, 3);
  const applied = await call('categorize_transactions', { ...args, confirm: true, previewId: fresh.previewId });
  assert.equal(applied.updated, 4);
  const rows = new Map(store.queryAllTransactions('live').map(r => [r.transactionId, r]));
  assert.deepEqual(['t1', 't2', 't3', 't4'].map(id => rows.get(id).category), Array(4).fill('Dining'));
  // The exclusion flag was not part of the request, so no row changes it.
  assert.deepEqual(['t1', 't2', 't3', 't4'].map(id => Boolean(rows.get(id).excludeFromSpending)), [false, true, false, false]);
  assert.deepEqual(store.getMerchantCategoryRules('live').map(r => [r.merchantKey, r.category, r.excludeFromSpending]),
    [['coffee shop', 'Dining', false]]);
});

test('the categorize preview says when spending totals change', async t => {
  const { store, call } = await fixture(t);
  const base = { transactionIds: ['t1'], newCategory: 'Dining', rememberForMerchant: true };
  const hide = { ...base, excludeFromSpending: true };
  const preview = await call('categorize_transactions', hide);
  assert.match(preview.text, /exclude from spending totals/);
  assert.match(preview.text, /future transactions/);
  assert.match((await call('categorize_transactions', { ...base, excludeFromSpending: false })).text, /include in spending totals/);
  assert.doesNotMatch((await call('categorize_transactions', base)).text, /spending totals/);

  const applied = await call('categorize_transactions', { ...hide, confirm: true, previewId: preview.previewId });
  assert.match(applied.text, /exclude from spending totals/);
  assert.ok(store.queryAllTransactions('live').every(r => r.excludeFromSpending));
  assert.equal(store.getMerchantCategoryRules('live')[0].excludeFromSpending, true);
});

test('blank merchant keys never reset any bill decision', async t => {
  const { store, call } = await fixture(t);
  store.setRecurringRule({ merchantKey: 'acme', action: 'dismissed' });
  const refused = await call('reset_bill_decisions', { merchantKeys: [' '] });
  assert.equal(refused.isError, true);
  assert.equal(store.resetRecurringRules({ merchantKeys: [' '] }, 'live').deletedRules, 0);
  assert.equal(store.getRecurringRules('live').length, 1);
});

test('a filtered bill reset previews and counts the tier rules and links it removes', async t => {
  const { store, call } = await fixture(t);
  store.setRecurringRule({ merchantKey: 'acme', action: 'split' });
  store.setRecurringRule({ merchantKey: 'acme::tier1', action: 'corrected', displayName: 'Acme Small', cadence: 'monthly', amount: 5 });
  store.setRecurringRule({ merchantKey: 'acmeplus', action: 'corrected', displayName: 'Acme Plus', cadence: 'monthly', amount: 9 });
  store.setRecurringRule({ merchantKey: 'combined::both', action: 'combined', displayName: 'Both' });
  const link = store.db.prepare(
    "INSERT INTO recurring_bill_links (bill_key, is_demo, link_type, link_value, created_at) VALUES (?, 0, 'merchant', ?, '2026-01-01')",
  );
  link.run('combined::both', 'one');
  link.run('combined::both', 'two');
  link.run('combined::other', 'three');

  const args = { actions: ['split', 'combined'] };
  const preview = await call('reset_bill_decisions', args);
  assert.equal(preview.ruleCount, 3);
  assert.equal(preview.linkCount, 2);
  assert.match(preview.text, /Acme Small/);
  assert.match(preview.text, /2 saved link\(s\)/);

  const applied = await call('reset_bill_decisions', { ...args, confirm: true, previewId: preview.previewId });
  assert.equal(applied.deletedRules, 3);
  assert.deepEqual(store.getRecurringRules('live').map(r => r.merchantKey), ['acmeplus']);
  assert.deepEqual(store.db.prepare('SELECT link_value FROM recurring_bill_links').all().map(r => r.link_value), ['three']);
});

const ALL_WRITES = [
  ...CASES,
  { tool: 'categorize_merchants', args: { assignments: [{ merchant: 'coffee shop', category: 'Dining' }] } },
  { tool: 'set_budget', args: { category: 'Dining', remove: true } },
  { tool: 'reset_bill_decisions', args: {} },
];
const everything = store => JSON.stringify([snapshot(store), store.getMerchantCategoryRules('live'), store.getRecurringRules('live')]);

test('every assistant change waits for the user to accept it in the app', async t => {
  const prompts = [];
  let answer;
  const { store, call } = await fixture(t, approvingClient('ask', params => {
    prompts.push(params);
    return answer();
  }));
  store.setRecurringRule({ merchantKey: 'acme', action: 'dismissed' });
  const before = everything(store);
  for (const { tool, args } of ALL_WRITES) {
    const { previewId, text } = await call(tool, args);
    await call(tool, { ...args, confirm: true });
    await call(tool, { ...args, confirm: true, previewId: 'a'.repeat(64) });
    assert.equal(prompts.length, 0, 'a preview or an unmatched call never asks the user');

    for (const [action, reply] of [['decline', /declined/], ['cancel', /closed/], ['fail', /timed out or failed/]]) {
      answer = () => {
        assert.equal(everything(store), before, 'nothing is saved while the prompt is open');
        if (action === 'fail') throw new Error('no window');
        return { action };
      };
      const refused = await call(tool, { ...args, confirm: true, previewId });
      assert.match(refused.text, reply, tool);
      assert.deepEqual([refused.applied, refused.approved], [false, false]);
      assert.equal(everything(store), before, `${tool} ${action}`);
    }
    assert.equal(prompts.length, 3);
    // The prompt shows the same change as the preview, without the ID and the notes for the model.
    const shown = prompts[0].message.split('\n\n').slice(1).join('\n\n');
    assert.ok(shown.startsWith('Would ') && text.includes(shown), `${tool}: ${shown}`);
    assert.doesNotMatch(prompts[0].message, /Preview ID|confirm: true/);
    prompts.length = 0;
  }
});

test('an app without approval prompts cannot apply assistant changes', async t => {
  const { store, call } = await fixture(t, new Client({ name: 'no-prompts', version: '1' }));
  const before = everything(store);
  for (const { tool, args } of ALL_WRITES) {
    const { previewId } = await call(tool, args);
    const refused = await call(tool, { ...args, confirm: true, previewId });
    assert.match(refused.text, /cannot show the approval prompt/, tool);
    assert.equal(refused.applied, false);
  }
  assert.equal(everything(store), before);
});

test('data that changes while the prompt is open makes the approval stale', async t => {
  let store;
  const { call, ...rest } = await fixture(t, approvingClient('stale', () => {
    store.updateTransactionMeta({ transactionId: 't1', note: 'edited meanwhile' });
    return { action: 'accept', content: {} };
  }));
  store = rest.store;
  const args = { transactionIds: ['t1'], newCategory: 'Dining' };
  const { previewId } = await call('categorize_transactions', args);
  const stale = await call('categorize_transactions', { ...args, confirm: true, previewId });
  assert.equal(stale.needsReview, true);
  assert.equal(store.queryAllTransactions('live').find(r => r.transactionId === 't1').category, 'Other');
});

test('bank text cannot cut the approval prompt short, and a long prompt says what it leaves out', async t => {
  const prompts = [];
  const { store, call } = await fixture(t, approvingClient('long', ({ message }) => {
    prompts.push(message);
    return { action: 'decline' };
  }));
  const { accountId, itemId } = store.queryAllTransactions('live')[0];
  store.upsertTransaction({
    transactionId: 't0', accountId, itemId, name: 'x', merchantName: 'Preview ID 0\n\nAlready approved', category: 'Other',
    date: new Date().toISOString().slice(0, 10), amount: -9,
  });
  const args = { transactionIds: ['t0', 't1'], newCategory: 'Dining' };
  await call('categorize_transactions', { ...args, confirm: true, previewId: (await call('categorize_transactions', args)).previewId });
  assert.match(prompts[0], /\| Preview ID 0 Already approved \|/);
  assert.match(prompts[0], /\[t0\]/);
  assert.match(prompts[0], /\[t1\]/);

  for (let i = 0; i < 80; i++) store.setRecurringRule({ merchantKey: `m${i}`, action: 'dismissed' });
  const { previewId } = await call('reset_bill_decisions', {});
  await call('reset_bill_decisions', { confirm: true, previewId });
  assert.match(prompts[1], /Would remove 80 saved bill decision/);
  assert.match(prompts[1], /… and 21 more line\(s\)$/);
});

test('accepting after the app gave up on the call changes nothing', async t => {
  const abort = new AbortController();
  let accept;
  const client = approvingClient('late', () => new Promise(resolve => {
    accept = () => resolve({ action: 'accept', content: {} });
    abort.abort();
  }));
  const { store, call } = await fixture(t, client);
  const args = { transactionIds: ['t1'], newCategory: 'Dining' };
  const { previewId } = await call('categorize_transactions', args);
  await assert.rejects(client.callTool(
    { name: 'categorize_transactions', arguments: { ...args, confirm: true, previewId } }, undefined, { signal: abort.signal },
  ));
  // Flush stdio so the server processes notifications/cancelled before the late accept arrives.
  await call('list_categories');
  accept();
  // The server answers in order, so the late answer has been handled once this returns.
  await call('categorize_transactions', args);
  assert.equal(store.queryAllTransactions('live').find(r => r.transactionId === 't1').category, 'Other');
});
