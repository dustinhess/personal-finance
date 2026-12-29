import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { syncSimpleFinConnection, backfillSimpleFinConnection, SIMPLEFIN_TIMEOUT_MS } = await load('src/server/providers/simplefin.ts');
const { getCachedSyncNotice, getBalanceFreshness } = await load('src/ui/balanceFreshness.ts');
const { parseBankStatement } = await load('src/server/providers/importer.ts');
const url = 'https://test:example@bridge.example.org/api';
const posted = Date.UTC(2026, 1, 3) / 1000;
const charge = { id: '42', posted, amount: '-12.34', description: 'Cafe' };
const pending = { ...charge, id: 'pending', pending: true, posted: 0, transacted_at: posted };
const account = (id, transactions) => ({ id, name: 'Checking ' + id, balance: id === 'a' ? '200' : '350', transactions });

async function fixture(t) {
  const store = await createStore(t);
  let response;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const sync = (accounts, options, itemId = 'first') => {
    response = { accounts };
    return syncSimpleFinConnection(store, itemId, url, options);
  };
  return { store, sync };
}

test('pending charges survive partial and balance-only refreshes, then clear on posting', async (t) => {
  const { store, sync } = await fixture(t);
  await sync([account('a', [pending])]);
  await sync([account('a')]);
  await sync([account('a', [])], { balancesOnly: true });
  assert.equal(store.countTransactions('live', { pendingOnly: true }), 1);
  await sync([account('a', [charge])]);
  assert.equal(store.countTransactions('live'), 1);
  assert.equal(store.countTransactions('live', { pendingOnly: true }), 0);
  assert.equal(store.queryTransactions('live')[0].date, '2026-02-03');
});

test('reconnect preserves legacy IDs, edits and demo isolation with repeated bank IDs', async (t) => {
  const { store, sync } = await fixture(t);
  const demoCount = store.countTransactions('demo');
  assert.ok(demoCount > 0);
  await sync([account('a', [])]);
  store.upsertTransaction({
    transactionId: 'sfin_42', accountId: 'sfin_a', itemId: 'first', date: '2026-02-03',
    amount: -12, name: 'Cafe', merchantName: 'Cafe', category: 'Other',
  });
  store.updateTransactionMeta({ transactionId: 'sfin_42', category: 'Travel', note: 'receipt' });
  const accounts = [account('b', [{ ...charge, amount: '-5' }]), account('a', [charge])];
  await sync(accounts, {}, 'replacement');
  await sync(accounts.reverse(), {}, 'replacement');
  assert.equal(store.getConnectionLabel('first'), null);
  assert.equal(store.countTransactions('live'), 2);
  const [a] = store.queryTransactions('live', { accountId: 'sfin_a' });
  const [b] = store.queryTransactions('live', { accountId: 'sfin_b' });
  assert.equal(a.amount, -12.34);
  assert.equal(a.transactionId, 'sfin_42');
  assert.equal(a.category, 'Travel');
  assert.equal(a.note, 'receipt');
  assert.equal(b.amount, -5);
  assert.ok(!b.note);
  assert.equal(store.countTransactions('demo'), demoCount);
  assert.equal(store.countTransactions('demo', { accountId: 'sfin_a' }), 0);
});

test('backfill and sync agree on account IDs and ID-less repeats, ignoring historical pending rows', async (t) => {
  const { store, sync } = await fixture(t);
  const noId = { ...charge, id: '' };
  const accounts = [account('a', [charge, noId, noId]), account('b', [charge])];
  await sync(accounts);
  const before = store.queryTransactions('live');
  assert.equal(before.length, 4);
  const responses = [
    { accounts: [account('a', []), account('b', [])] },
    { accounts: [...accounts, account('a', [pending])] },
  ];
  globalThis.fetch.mock.mockImplementation(async () => Response.json(responses.shift()));
  await backfillSimpleFinConnection(store, 'first', url, { maxChunks: 1, delayMs: 0 });
  assert.equal(responses.length, 0);
  assert.deepEqual(store.queryTransactions('live'), before);
});

test('CSV imports keep case-only repeats distinct and stable and reject invalid dates', () => {
  const csv = 'Date,Description,Debit,Credit\n02/03/2026,Cafe,12.34,\n02/03/2026,CAFE,12.34,\n02/30/2026,Invalid,3,\n02/04/2026,Refund,,2';
  const parsed = parseBankStatement(csv, 'a');
  assert.equal(parsed.skippedRows, 1);
  assert.deepEqual(parsed.transactions.map(x => x.amount), [-12.34, -12.34, 2]);
  assert.equal(new Set(parsed.transactions.map(x => x.transactionId)).size, 3);
  assert.deepEqual(parseBankStatement(csv, 'a'), parsed);
});

test('OFX imports scope FITIDs to the account and preserve ID-less repeated charges', () => {
  const row = '<STMTTRN><DTPOSTED>20260203<TRNAMT>-12.34<NAME>Cafe';
  const ofx = '<OFX>' + row + '<FITID>42' + row + row.replace('Cafe', 'CAFE');
  const ids = id => parseBankStatement(ofx, id).transactions.map(x => x.transactionId);
  assert.equal(new Set([...ids('a'), ...ids('b')]).size, 6);
});

test('partial responses cannot zero a balance or remove pending charges with malformed amounts', async (t) => {
  const { store, sync } = await fixture(t);
  await sync([account('a', [pending])]);
  const skipped = await sync([{ ...account('a', []), balance: '' }]);
  assert.equal(skipped.accountsSynced, 0);
  assert.ok(skipped.warnings.length);
  assert.equal(store.getAccounts('live')[0].currentBalance, 200);
  const incomplete = await sync([account('a', [{ ...pending, amount: '' }])]);
  assert.ok(incomplete.warnings.length);
  assert.equal(store.countTransactions('live'), 1);
  await sync([{ ...account('a', []), balance: '0' }]);
  assert.equal(store.getAccounts('live')[0].currentBalance, 0);
  assert.equal(store.countTransactions('live'), 0);
});

test('matched duplicates count once unless explicitly included, with overrides retained across syncs', async (t) => {
  const { store, sync } = await fixture(t);
  const accounts = ['a', 'b'].map(id => ({
    ...account(id, [charge]), org: { name: 'Joint Bank' }, name: 'Checking 1234', balance: '75',
  }));
  await sync(accounts);
  assert.equal(store.countTransactions('live'), 1);
  const all = store.getAccounts('live', { includeExcluded: true });
  assert.equal(all[0].updatedAt, all[1].updatedAt);
  const hidden = all.find(a => a.isExcluded);
  store.setAccountDuplicateOverride(hidden.accountId, 'keep');
  await sync([...accounts].reverse());
  assert.equal(store.countTransactions('live'), 2);
  store.setAccountDuplicateOverride(hidden.accountId, 'hide');
  assert.equal(store.countTransactions('live'), 1);
});

test('manual account updates cannot take ownership of a feed or demo account', async t => {
  const {store, sync} = await fixture(t);
  await sync([account('a', [charge])]);
  const original = store.getAccounts('live')[0];
  for (const {accountId} of [original, store.getAccounts('demo')[0]]) {
    assert.throws(() => store.upsertManualAccount({accountId, name:'Replacement', institutionName:'Test',
      type:'depository', subtype:'checking', currentBalance:1}), /manual account/i);
  }
  assert.deepEqual(store.getAccounts('live')[0], original);
  assert.equal(store.queryTransactions('live')[0].itemId, original.itemId);
});

test('partial manual account updates preserve omitted fields and honor explicit clears', async t => {
  const store = await createStore(t);
  const fields = {name:'Card', institutionName:'Test', type:'credit', subtype:'credit card', currentBalance:10};
  const {accountId} = store.upsertManualAccount({...fields, mask:'1234', availableBalance:990, creditLimit:1000});
  const updated = store.upsertManualAccount({...fields, accountId, name:'Renamed'});
  assert.deepEqual([updated.mask, updated.availableBalance, updated.creditLimit], ['1234',990,1000]);
  const cleared = store.upsertManualAccount({...fields,accountId,mask:null,availableBalance:null,creditLimit:null});
  assert.deepEqual([cleared.mask, cleared.availableBalance, cleared.creditLimit], [null,null,null]);
});

test('SIMPLEFIN_TIMEOUT_MS is 60s to tolerate slow upstream responses', () => {
  assert.equal(SIMPLEFIN_TIMEOUT_MS, 60_000);
});

test('getCachedSyncNotice detects cached SimpleFIN bank data while ignoring demo/manual/excluded accounts', () => {
  const syncAt = '2026-12-16T12:06:11.000Z';
  const freshBank = '2026-12-16T10:30:00.000Z'; // < 4h lag
  const olderBank = '2026-12-15T21:15:00.000Z'; // ~15h lag
  const evenOlderBank = '2026-12-15T18:00:00.000Z';

  // Within 4h lag -> null
  assert.equal(
    getCachedSyncNotice(syncAt, [
      { provider: 'simplefin', updatedAt: freshBank },
      { provider: 'simplefin', updatedAt: olderBank },
    ]),
    null,
  );

  // Only demo, manual, or excluded-duplicate accounts -> null
  assert.equal(
    getCachedSyncNotice(syncAt, [
      { provider: 'simplefin', updatedAt: olderBank, isDemo: true },
      { provider: 'manual', updatedAt: olderBank },
      { provider: 'simplefin', updatedAt: olderBank, isExcludedDuplicate: true },
    ]),
    null,
  );

  // All live non-excluded SimpleFIN accounts lag >= 4h -> returns notice with newest bank timestamp
  const notice = getCachedSyncNotice(syncAt, [
    { provider: 'simplefin', updatedAt: evenOlderBank },
    { provider: 'simplefin', updatedAt: olderBank },
    { provider: 'manual', updatedAt: freshBank },
  ]);
  assert.ok(notice);
  assert.equal(notice.latestBankUpdateAt, olderBank);
  assert.match(notice.note, /SimpleFIN Bridge returned cached bank data/);
});

test('account freshness uses strict provider cutoffs and the latest manual activity', t => {
  const now = Date.UTC(2026, 11, 17);
  t.mock.method(Date, 'now', () => now);
  const ago = (hours, extra = 0) => new Date(now - hours * 3_600_000 - extra).toISOString();
  for (const [provider, hours] of [['simplefin', 72], ['manual', 60 * 24]]) {
    assert.equal(getBalanceFreshness(ago(hours), { provider }).isStale, false);
    assert.equal(getBalanceFreshness(ago(hours, 1), { provider }).isStale, true);
    assert.equal(getBalanceFreshness(ago(hours, 1), { provider, isDemo: true }).isStale, false);
  }
  const manual = { provider: 'manual', lastManualActivityAt: ago(24) };
  assert.equal(getBalanceFreshness(ago(2000), manual).isStale, false);
  assert.equal(getBalanceFreshness(ago(1), { ...manual, lastManualActivityAt: ago(2000) }).isStale, false);
  const stale = getBalanceFreshness(ago(2000), { ...manual, lastManualActivityAt: ago(61 * 24) });
  assert.equal(stale.ageLabel, '61d ago');
  assert.match(stale.tooltip, /Import a statement/);
});

test('an error-only SimpleFIN answer is reported as a failed connection, a normal one is not', async t => {
  const store = await createStore(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts: [], errlist: [{ code: 'gen.auth', msg: 'Reconnect the bank.' }] }));
  const failed = await syncSimpleFinConnection(store, 'item', url);
  assert.equal(failed.connectionFailed, true);
  assert.deepEqual(failed.warnings, ['Reconnect the bank.']);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts: [{ id: 'a', name: 'Checking', balance: '10' }] }));
  assert.equal((await syncSimpleFinConnection(store, 'item', url)).connectionFailed, false);
});

test('--sync-if-due reports failed connections even with remote client settings present', async t => {
  const { execFileSync } = await import('node:child_process');
  const store = await createStore(t);
  store.setAutoSyncFrequency('daily');
  store.upsertConnection({ itemId: 'sample', label: 'Test', provider: 'simplefin', accessToken: url });
  const run = () => execFileSync(process.execPath, [
    '--import', new URL('./e2e/offline.mjs', import.meta.url).href,
    'dist/server.mjs', '--sync-if-due', '--data-dir=' + store.dataDir,
  ], {
    env: { ...process.env, PF_REMOTE_URL: 'https://unused.example.org', PF_MCP_TOKEN: '' },
    stdio: 'pipe', timeout: 10_000,
  });
  assert.throws(run, /Auto-sync failed for 1 connection/);
  assert.ok(store.getSetting('autosync_failed_sample'));
  run(); // Normal backoff, no request due.
  store.upsertConnection({ itemId: 'sample', label: 'Test', provider: 'simplefin', accessToken: null });
  assert.throws(run, /Auto-sync failed for 1 connection/);
  store.setAutoSyncFrequency('off');
  run();
});
