import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

const { syncSimpleFinConnection } = await load('src/server/providers/simplefin.ts');

// A crafted statement or bank feed can hold tens of thousands of look-alike rows. Matching has to
// grow in step with the row count, or every dashboard load freezes the server.
const ROWS = 15_000;
const LIMIT_MS = 4000;
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

async function ledger(t, rowAt, count = ROWS) {
  const store = await createStore(t);
  store.setDataMode('live');
  store.upsertConnection({ itemId: 'item', provider: 'simplefin', label: 'Example', accentColor: '#000', accessToken: 'x', status: 'connected' });
  for (const [accountId, type] of [['checking', 'depository'], ['savings', 'depository'], ['card', 'credit'], ['broker', 'investment']]) {
    store.upsertAccount({ accountId, itemId: 'item', institutionName: 'Example Bank', name: accountId, type, subtype: accountId, currentBalance: 1 });
  }
  const insert = store.db.prepare(
    `INSERT INTO transactions (transaction_id, account_id, item_id, date, name, merchant_name, amount, category)
     VALUES (?, ?, 'item', ?, ?, ?, ?, ?)`,
  );
  store.runInTransaction(() => {
    for (let i = 0; i < count; i++) {
      const [account, date, name, amount, category] = rowAt(i);
      insert.run(`t${String(i).padStart(6, '0')}`, account, date, name, name, amount, category);
    }
  });
  return store;
}

const SHAPES = {
  'equal transfers': (i) => [i % 2 ? 'checking' : 'savings', daysAgo(i % 60), 'Online Transfer', i % 2 ? -10 : 10, 'Transfer'],
  'refunds outside the refund window': (i) => ['checking', daysAgo(i % 2 ? 700 : i % 600), 'Example Store', i % 2 ? 10 : -10, 'Shopping'],
  'card payments with no matching inflow': (i) => i % 2
    ? ['card', daysAgo(500 + (i % 200)), 'Payment', 10, 'Transfer']
    : ['checking', daysAgo((i % 40) * 7), 'Card Autopay', -10, 'Bills'],
  'upcoming bills and recent debits': (i) => i % 4 < 2
    ? ['checking', daysAgo(29 + (i % 2) * 30), `Merchant ${i >> 2}`, -10, 'Bills']
    : ['checking', daysAgo(i % 5), `Store ${i}`, -10, 'Shopping'],
};

// Measure process CPU time rather than wall-clock time so parallel test workers
// cannot cause false timeouts while keeping the 4000 ms compute budget intact.
function measureCpuMs(fn) {
  const start = process.cpuUsage();
  fn();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

for (const [name, rowAt] of Object.entries(SHAPES)) {
  test(`the dashboard loads quickly with many ${name}`, async (t) => {
    const store = await ledger(t, rowAt);
    const ms = measureCpuMs(() => store.getDashboardPayload());
    assert.ok(ms < LIMIT_MS, `took ${Math.round(ms)} ms CPU`);
  });
}

test('dividend reinvestments pair quickly, and only within a day', async (t) => {
  const store = await ledger(t, (i) => ['broker', daysAgo(i % 2 ? 400 : (i >> 1) % 380), 'VTSAX', i % 2 ? -5 : 5, 'Other']);
  const ms = measureCpuMs(() => store.reconcileDividendReinvestments(0));
  assert.ok(ms < LIMIT_MS, `took ${Math.round(ms)} ms CPU`);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE drip_role IS NOT NULL').get().n, 0);
});

test('one merchant with many charges and two price levels is analyzed quickly', async (t) => {
  const store = await ledger(t, () => [], 0);
  const CHARGES = 60_000;
  const charge = (i, amount) => ({ transactionId: `t${i}`, date: daysAgo(700 - Math.floor(i / (CHARGES / 50)) * 14), amount });
  let step;
  let clusters;
  const ms = measureCpuMs(() => {
    step = store.analyzeCadenceForSeries(Array.from({ length: CHARGES }, (_, i) => charge(i, i < CHARGES / 2 ? -10 : -20)), false);
    clusters = store.clusterTransactionsByAmount(Array.from({ length: CHARGES }, (_, i) => charge(i, i % 2 ? -10 : -20)));
  });
  assert.ok(ms < LIMIT_MS, `took ${Math.round(ms)} ms CPU`);
  assert.deepEqual([step.cadence, step.hadStepChange], ['biweekly', true]);
  assert.deepEqual(clusters.map((c) => c.length), [CHARGES / 2, CHARGES / 2]);
});

test('transfers pair with the closest day, then the first listed', async (t) => {
  const store = await ledger(t, () => [], 0);
  const types = new Map([['checking', 'depository'], ['savings', 'depository']]);
  const row = (transactionId, accountId, date, amount) => ({
    transactionId, accountId, date, amount, name: 'Online Transfer', merchantName: 'Online Transfer', category: 'Transfer', pending: false,
  });
  const pairs = store.transferPairs([
    row('in-late', 'savings', '2026-03-12', 10),
    row('in-early', 'savings', '2026-03-08', 10),
    row('in-far', 'savings', '2026-03-14', 10),
    row('same-account', 'checking', '2026-03-10', 10),
    row('out-1', 'checking', '2026-03-10', -10),
    row('out-2', 'checking', '2026-03-10', -10),
    row('out-3', 'checking', '2026-03-10', -10),
  ], types);
  assert.deepEqual(pairs.map((p) => p.map((r) => r.transactionId)), [['out-1', 'in-late'], ['out-2', 'in-early']]);
});

test('a sync with an absurd number of accounts is refused and saves nothing', async (t) => {
  const store = await createStore(t);
  const accounts = Array.from({ length: 501 }, (_, i) => ({ id: `a${i}`, name: 'Checking', balance: '1' }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  await assert.rejects(
    syncSimpleFinConnection(store, 'item', 'https://test:example@bridge.example.org/api'),
    /more than 500 accounts/,
  );
  assert.equal(store.getAccounts('live', { includeExcluded: true }).length, 0);
});
