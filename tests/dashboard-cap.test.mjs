import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

const { capDashboardPayloadSize, DASHBOARD_PAYLOAD_LIMIT } = await load('src/server/store.ts');
const size = p => Buffer.byteLength(JSON.stringify(p));

async function demoPayload(t) {
  const store = await createStore(t);
  store.setDataMode('demo');
  return store.getDashboardPayload({ periodDays: 30 });
}

test('a normal dashboard payload is returned untouched and under the limit', async t => {
  const payload = await demoPayload(t);
  assert.ok(size(payload) < DASHBOARD_PAYLOAD_LIMIT);
  const before = payload.recentTransactions.length;
  assert.equal(capDashboardPayloadSize(payload), payload);
  assert.equal(payload.recentTransactions.length, before);
});

test('an oversized payload is trimmed under the limit, shrinking transactions before id lists', async t => {
  const payload = await demoPayload(t);
  const row = payload.recentTransactions[0];
  payload.recentTransactions = Array.from({ length: 500 }, (_, i) => ({ ...row, transactionId: `t${i}`, name: 'x'.repeat(2500) }));
  assert.ok(size(payload) > DASHBOARD_PAYLOAD_LIMIT);
  const ids = Array.from({ length: 2000 }, (_, i) => `id${i}`);
  payload.otherIncome.otherTransactionIds = ids;
  capDashboardPayloadSize(payload);
  assert.ok(size(payload) <= DASHBOARD_PAYLOAD_LIMIT);
  assert.ok(payload.recentTransactions.length < 500 && payload.recentTransactions.length >= 50);
  // Trimming the sample was enough, so the Income drill-down ids stay complete.
  assert.equal(payload.otherIncome.otherTransactionIds.length, 2000);
});

test('id lists are capped only when shrinking the transaction sample is not enough', async t => {
  const payload = await demoPayload(t);
  payload.otherIncome.otherTransactionIds = Array.from({ length: 60000 }, (_, i) => `income-transaction-${i}`);
  assert.ok(size(payload) > DASHBOARD_PAYLOAD_LIMIT);
  capDashboardPayloadSize(payload);
  assert.ok(size(payload) <= DASHBOARD_PAYLOAD_LIMIT);
  // Partial lists would undercount the drill-down, so the duplicate summary lists are dropped
  // whole; the Income tab rebuilds its totals from the complete per-month lists.
  assert.equal(payload.otherIncome.otherTransactionIds.length, 0);
});

test('getDashboardPayload applies the guard itself and caps each bill id list', async t => {
  const store = await createStore(t);
  store.setDataMode('demo');
  const payload = store.getDashboardPayload({ periodDays: 30 });
  assert.ok(size(payload) <= DASHBOARD_PAYLOAD_LIMIT);
  assert.ok(payload.recurringBills.every(b => (b.transactionIds?.length ?? 0) <= 24));
  // Cached bills and budgets are shared within one build only: a second call is not poisoned by the first.
  const first = JSON.stringify(store.getRecurringBills());
  store.getDashboardPayload({ periodDays: 30 });
  assert.equal(JSON.stringify(store.getRecurringBills()), first);
});

test('the investment savings summary id list is dropped whole when the cap needs it', async t => {
  const payload = await demoPayload(t);
  payload.investmentSavings.allTransactionIds = Array.from({ length: 60000 }, (_, i) => `savings-transaction-${i}`);
  assert.ok(size(payload) > DASHBOARD_PAYLOAD_LIMIT);
  capDashboardPayloadSize(payload);
  assert.ok(size(payload) <= DASHBOARD_PAYLOAD_LIMIT);
  assert.equal(payload.investmentSavings.allTransactionIds.length, 0);
});

test('the dashboard ranks lists by UTF-8 bytes and reserves space for the MCP wrapper', async t => {
  const payload = await demoPayload(t);
  payload.holdings = Array.from({ length: 200 }, () => ({ name: '界'.repeat(1000) }));
  payload.recurringBills = Array.from({ length: 320 }, () => ({ name: 'A'.repeat(1000) }));
  capDashboardPayloadSize(payload);
  assert.ok(size(payload) + 128 <= 900_000);
  assert.equal(payload.holdings.length, 100);
  assert.equal(payload.recurringBills.length, 320);
});

test('a single oversized entry cannot escape the dashboard cap', async t => {
  const payload = await demoPayload(t);
  payload.holdings = [{ name: '界'.repeat(360_000) }];
  const accounts = payload.accounts.length;
  capDashboardPayloadSize(payload);
  assert.ok(size(payload) <= DASHBOARD_PAYLOAD_LIMIT);
  assert.equal(payload.accounts.length, accounts);
  assert.deepEqual(payload.holdings, []);
});

test('a dashboard too large even without lists fails with a bounded error', async t => {
  const payload = await demoPayload(t);
  assert.throws(() => capDashboardPayloadSize(payload, 1), /dashboard.*too large/i);
});
