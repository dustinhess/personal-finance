import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

const { syncSimpleFinConnection, claimSimpleFinSetupToken } = await load('src/server/providers/simplefin.ts');
const { parseStatementAny } = await load('src/server/providers/importer.ts');
const { pdfPayloadToCsv, PDF_PREFIX } = await load('src/server/providers/pdfStatement.ts');
const { fetchLiveQuotes, fetchHistoricalPrices } = await load('src/server/providers/quotes.ts');
const { DASHBOARD_PAYLOAD_LIMIT } = await load('src/server/store.ts');

const url = 'https://test:example@bridge.example.org/api';
const posted = Date.UTC(2026, 1, 3) / 1000;
// Local dates, as the app uses, so the test also passes when UTC is already on the next day.
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('en-CA');

/** A live store with one account and `count` rows written straight to the table. */
async function ledger(t, type, count, rowAt) {
  const store = await createStore(t);
  store.setDataMode('live');
  store.upsertConnection({ itemId: 'item', provider: 'simplefin', label: 'Example', accentColor: '#000', accessToken: 'x', status: 'connected' });
  store.upsertAccount({ accountId: 'account', itemId: 'item', institutionName: 'Example Bank', name: 'Example', type, subtype: 'checking', currentBalance: 1 });
  const insert = store.db.prepare(
    `INSERT INTO transactions (transaction_id, account_id, item_id, date, name, merchant_name, amount, category)
     VALUES (?, 'account', 'item', ?, ?, ?, ?, ?)`,
  );
  store.runInTransaction(() => {
    for (let i = 0; i < count; i++) {
      const [date, name, amount, category] = rowAt(i);
      insert.run(`t${i}`, date, name, name, amount, category);
    }
  });
  return store;
}

test('absurd amounts in a statement are skipped instead of stored', async () => {
  const csv = `Date,Description,Amount\n01/05/2026,Cafe,-5.00\n01/06/2026,Cafe,${'9'.repeat(40)}\n01/07/2026,Cafe,-${'9'.repeat(14)}\n`;
  const parsed = await parseStatementAny(csv, 'account');
  assert.deepEqual(parsed.transactions.map((x) => x.amount), [-5]);
  assert.equal(parsed.skippedRows, 2);
});

test('the store refuses an amount that cannot be stored in cents', async (t) => {
  const store = await ledger(t, 'depository', 0);
  const row = { transactionId: 'a', accountId: 'account', itemId: 'item', date: '2026-02-03', name: 'Cafe', merchantName: 'Cafe', category: 'Other' };
  for (const amount of [1e307, Infinity, NaN]) assert.throws(() => store.upsertTransaction({ ...row, amount }), /out of range/);
});

test('a statement with too many rows is refused', async () => {
  const csv = 'Date,Description,Amount\n' + '01/05/2026,Cafe,-5.00\n'.repeat(50_001);
  await assert.rejects(parseStatementAny(csv, 'account'), /more than 50,000 transactions/);
});

test('an OFX file with too many transactions is refused before it is scanned', async () => {
  const block = '<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20260105</DTPOSTED><TRNAMT>-5.00</TRNAMT><NAME>Cafe</NAME><FITID>1</FITID></STMTTRN>';
  await assert.rejects(parseStatementAny(block.repeat(50_002), 'account'), /more than 50,000 transactions/);
});

test('a PDF over the decoded size cap is refused before it is parsed', async () => {
  const oversized = Buffer.alloc(5_502_593, 0x20).toString('base64');
  await assert.rejects(pdfPayloadToCsv(`${PDF_PREFIX}${oversized}`), /more than 5\.25 MiB/);
});

test('a sync skips absurd amounts and cuts overlong names', async (t) => {
  const store = await createStore(t);
  store.setDataMode('live');
  const accounts = [
    { id: 'a', name: 'N'.repeat(100_000), balance: '200', transactions: [
      { id: '1', posted, amount: '-5', description: 'Cafe' },
      { id: '2', posted, amount: '1e307', description: 'Cafe' },
    ] },
    { id: 'b', name: 'Savings', balance: '1e300', transactions: [] },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  await syncSimpleFinConnection(store, 'item', url);
  const [stored, ...others] = store.getAccounts('live', { includeExcluded: true });
  assert.deepEqual([stored.accountId, stored.name.length, others.length], ['sfin_a', 1000, 0]);
  assert.deepEqual(store.queryTransactions('live').map((x) => x.amount), [-5]);
});

test('an endless SimpleFIN response is cut off and nothing is saved', async (t) => {
  const store = await createStore(t);
  let sent = 0;
  let cancelled = 0;
  const endless = () => new Response(new ReadableStream({
    pull(controller) { sent++; controller.enqueue(new Uint8Array(1024 * 1024).fill(32)); },
    cancel() { cancelled++; },
  }));
  t.mock.method(globalThis, 'fetch', async () => endless());
  await assert.rejects(syncSimpleFinConnection(store, 'item', url), /far more data than expected/);
  await assert.rejects(claimSimpleFinSetupToken(Buffer.from('https://bridge.example.org/claim/x').toString('base64')), /far more data/);
  assert.ok(sent < 30, `read ${sent} MB`);
  assert.equal(cancelled, 2);
  assert.equal(store.getConnectionLabel('item'), null);
});

test('a sync with an absurd number of rows is refused and saves nothing', async (t) => {
  const store = await createStore(t);
  let account;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts: [{ id: 'a', name: 'Example', balance: '1', ...account }] }));
  account = { transactions: Array.from({ length: 30_001 }, (_, i) => ({ id: `${i}`, posted, amount: '-1', description: 'Cafe' })) };
  await assert.rejects(syncSimpleFinConnection(store, 'item', url), /more than 30,000 transactions/);
  account = { holdings: Array.from({ length: 5001 }, (_, i) => ({ id: `${i}`, symbol: 'VTI', shares: '1', market_value: '1' })) };
  await assert.rejects(syncSimpleFinConnection(store, 'item', url), /more than 5,000 holdings/);
  assert.equal(store.getAccounts('live', { includeExcluded: true }).length, 0);
});

test('price lookups stop at a symbol limit and at a deadline', async (t) => {
  const symbols = Array.from({ length: 1000 }, (_, i) => `T${i}`);
  const asked = new Set();
  t.mock.method(globalThis, 'fetch', async (input) => {
    asked.add(new URL(input).pathname);
    return new Response('', { status: 404 });
  });
  for (const lookup of [fetchLiveQuotes, fetchHistoricalPrices]) {
    asked.clear();
    await lookup(symbols);
    assert.equal(asked.size, 300);
    asked.clear();
    await lookup(symbols, { deadlineMs: 0 });
    assert.equal(asked.size, 0);
  }
});

test('thousands of crafted bills still give a dashboard under the size limit', async (t) => {
  const store = await ledger(t, 'depository', 6000, (i) => [daysAgo(5 + (i % 2) * 30), 'N'.repeat(480) + (i >> 1), -10, 'Bills']);
  const payload = store.getDashboardPayload();
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= DASHBOARD_PAYLOAD_LIMIT);
  assert.ok(payload.recurringBills.length > 50);
  assert.equal(payload.accounts.length, 1);
});

test('a merchant or fund with more rows than fit on the stack still loads', async (t) => {
  const COUNT = 130_000;
  const bills = await ledger(t, 'depository', COUNT, (i) => [daysAgo((i % 50) * 14), 'Example Store', i % 2 ? -10 : -20, 'Other']);
  bills.getRecurringBills();
  const payouts = await ledger(t, 'investment', COUNT, (i) => [daysAgo(i % 300), 'Dividend', 1, 'Income']);
  assert.match(JSON.stringify(payouts.getInvestmentPerformance({ period: '1y' })), new RegExp(`"totalDividends":${COUNT}\\b`));
});
