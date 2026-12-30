import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { redactValue } = await load('src/server/debugLog.ts');
const { syncSimpleFinConnection } = await load('src/server/providers/simplefin.ts');
const url = 'https://test:example@bridge.example.org/api';

test('debug log redacts secrets whose label and value sit in separate fields', () => {
  const out = redactValue({
    headers: [{ name: 'Authorization', value: 'abc123' }, { name: 'Accept', value: 'json' }],
    argv: ['--api-key', 'sk-live-1', '--verbose', 'x'],
    pair: { key: 'password', val: 'hunter2' },
  });
  assert.equal(out.headers[0].value, '[redacted]');
  assert.equal(out.headers[1].value, 'json');
  assert.deepEqual(out.argv, ['--api-key', '[redacted]', '--verbose', 'x']);
  assert.equal(out.pair.val, '[redacted]');
  assert.ok(!JSON.stringify(out).includes('hunter2'));
});

test('merchant rules and pending matching fold non-ASCII case', async t => {
  const store = await createStore(t);
  const posted = Date.UTC(2026, 1, 3) / 1000;
  let response;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const sync = accounts => { response = { accounts }; return syncSimpleFinConnection(store, 'first', url); };
  const tx = (id, description, extra = {}) => ({ id, posted, amount: '-9.00', description, ...extra });
  const acct = transactions => ({ id: 'a', name: 'Checking', balance: '100', transactions });
  await sync([acct([tx('p1', 'CAFÉ ÉCLAIR', { pending: true, posted: 0, transacted_at: posted })])]);
  const [pendingRow] = store.queryTransactions('live');
  store.updateTransactionMeta({ transactionId: pendingRow.transactionId, note: 'keep me' });
  await sync([acct([tx('r1', 'Café éclair')])]);
  const rows = store.queryTransactions('live');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].note, 'keep me');

  // A merchant rule must reach other rows whose name differs only by non-ASCII case.
  await sync([acct([tx('r1', 'Café éclair'), tx('r2', 'CAFÉ ÉCLAIR', { amount: '-4.00' })])]);
  const target = store.queryTransactions('live').find(r => r.merchantName === 'Café éclair');
  store.updateTransactionMeta({ transactionId: target.transactionId, category: 'Dining', applyToMerchant: true });
  const after = store.queryTransactions('live');
  assert.equal(after.length, 2);
  assert.ok(after.every(r => r.category === 'Dining'), JSON.stringify(after.map(r => [r.merchantName, r.category])));
});

test('stale auto-sync backoff entries are pruned', async t => {
  const store = await createStore(t);
  const now = Date.now();
  store.setSetting('autosync_failed_gone', String(now));
  store.setSetting('autosync_failed_old', String(now - 10_000));
  store.setSetting('autosync_failed_live', String(now - 100));
  const removed = store.pruneAutoSyncFailures(['old', 'live'], 5_000, now).sort();
  assert.deepEqual(removed, ['gone', 'old']);
  assert.equal(store.getSetting('autosync_failed_live'), String(now - 100));
  assert.equal(store.getSetting('autosync_failed_gone'), null);
});

test('deleting a split recurring rule does not remove another merchant whose key matches as a LIKE wildcard', async (t) => {
  const store = await createStore(t);
  store.setRecurringRule({ merchantKey: 'my_gym', action: 'split' });
  store.setRecurringRule({ merchantKey: 'my_gym::5', action: 'corrected' });
  store.setRecurringRule({ merchantKey: 'myxgym::5', action: 'corrected' });
  store.deleteRecurringRule('my_gym');
  const keys = store.getRecurringRules().map((r) => r.merchantKey);
  assert.deepEqual(keys, ['myxgym::5']);
});

test('net worth history treats a negative loan balance as an asset, matching the summary', async (t) => {
  const store = await createStore(t);
  store.setDataMode('live');
  store.upsertManualAccount({ institutionName: 'Demo Bank', name: 'Checking', type: 'depository', subtype: 'checking', currentBalance: 1000 });
  store.upsertManualAccount({ institutionName: 'Demo Bank', name: 'Overpaid Loan', type: 'loan', subtype: 'loan', currentBalance: -500 });
  // A synced loan can report an overpaid (negative) balance; manual accounts normalise the sign.
  store.db.prepare("UPDATE accounts SET current_balance = -500 WHERE name = 'Overpaid Loan'").run();
  store.db.prepare("UPDATE account_snapshots SET balance = -500 WHERE account_id IN (SELECT account_id FROM accounts WHERE name = 'Overpaid Loan')").run();
  const history = store.getNetWorthHistory('live');
  assert.ok(history.length > 0);
  assert.equal(history.at(-1).netWorth, store.getNetWorthSummary('live').netWorth);
  assert.equal(history.at(-1).netWorth, 1500);
});

test('a dashboard build analyses recurring bills once and the memo does not leak across builds', async (t) => {
  const proto = Object.getPrototypeOf(await createStore(t));
  const original = proto.analyzeRecurringBills;
  let calls = 0;
  proto.analyzeRecurringBills = function (...args) { calls++; return original.apply(this, args); };
  t.after(() => { proto.analyzeRecurringBills = original; });
  const store = await createStore(t);
  store.setDataMode('live');
  store.getDashboardPayload({ periodDays: 30 });
  assert.equal(calls, 1);
  store.getDashboardPayload({ periodDays: 30 });
  assert.equal(calls, 2, 'each build recomputes so new transactions are seen');
});

test('new manual accounts use distinct UUIDs and existing identifiers survive edits', async t => {
  const store = await createStore(t);
  const input = { institutionName: 'Demo Bank', name: 'Checking', type: 'depository', subtype: 'checking', currentBalance: 0 };
  const first = store.upsertManualAccount(input);
  assert.match(first.accountId, /^manual_acc_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(store.upsertManualAccount(input).accountId, first.accountId);
  const legacy = { ...input, accountId: 'manual_acc_example_1234' };
  store.upsertManualAccount(legacy);
  assert.equal(store.upsertManualAccount({ ...legacy, name: 'Renamed' }).accountId, legacy.accountId);
});
