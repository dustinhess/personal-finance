import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { syncSimpleFinConnection } = await load('src/server/providers/simplefin.ts');
const url = 'https://test:example@bridge.example.org/api';
const base = { name: 'Checking', balance: '1000' };

test('identical checking accounts at different banks stay separate, even with matching last four', async t => {
  const store = await createStore(t);
  const accounts = ['A', 'B'].map(id => ({ ...base, id, org: { name: 'Bank ' + id } }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  for (const name of ['Checking', 'Checking 1234']) {
    for (const account of accounts) account.name = name;
    await syncSimpleFinConnection(store, 'first', url);
    assert.equal(store.getNetWorthSummary('live').netWorth, 2000);
    assert.equal(store.getAccounts('live').length, 2);
  }
});

test('USD totals exclude foreign balances, holdings and history even when explicitly selected', async t => {
  const store = await createStore(t);
  const charge = { posted: Date.UTC(2026, 1, 3) / 1000, description: 'Cafe', amount: '-10' };
  const accounts = [
    { ...base, id: 'usd', currency: 'usd', transactions: [{ ...charge, id: '1' }] },
    { ...base, id: 'eur', currency: 'EUR', transactions: [{ ...charge, id: '2' }] },
    { name: 'Brokerage', id: 'foreign', balance: '500', currency: 'CAD',
      holdings: [{ symbol: 'USDH', shares: '2', market_value: '500', currency: 'USD' }] },
    { name: 'Brokerage', id: 'mixed', balance: '300', currency: 'USD',
      holdings: [{ symbol: 'EURH', shares: '2', market_value: '400', currency: 'EUR' }] },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  const synced = await syncSimpleFinConnection(store, 'first', url);
  assert.match(synced.warnings.join(' '), /USD only/);
  for (const acc of accounts) delete acc.currency;
  await syncSimpleFinConnection(store, 'first', url, { balancesOnly: true });
  store.setDataMode('live');
  const dashboard = store.getDashboardPayload();
  assert.match(dashboard.currencyWarning, /2 non-USD account/);
  assert.match(dashboard.currencyWarning, /1 non-USD holding/);
  assert.equal(dashboard.summary.netWorth, 1300);
  const { buildMonthlyReport, reportToCsv, reportToHtml } = await load('src/server/reports.ts');
  const report = buildMonthlyReport(store, 'live', '2026-02');
  assert.match(reportToCsv(report), /USD only/);
  assert.match(reportToHtml(report), /USD only/);
  assert.equal(dashboard.netWorthHistory.at(-1).netWorth, 1300);
  assert.equal(dashboard.historyStats.totalStoredTransactions, 1);
  assert.equal(store.summarizeTransactions('live').totalOutflow, 10);
  const filter = { accountId: 'sfin_eur' };
  assert.equal(store.summarizeTransactions('live', filter).totalOutflow, 0);
  assert.equal(store.queryTransactions('live', filter).length, 0);
  assert.equal(store.getCashFlowAndSpending('live', {
    ...filter, startDate: '2026-02-01', endDate: '2026-02-28',
  }).cashFlow.totalSpending, 0);
  assert.deepEqual(dashboard.holdings, []);
  for (const accountId of ['sfin_foreign', 'sfin_mixed']) {
    assert.deepEqual(store.getHoldings('live', accountId), []);
  }
  assert.equal(store.getInvestmentPerformance({
    mode: 'live', source: 'snapshots', accountId: 'sfin_foreign',
  }).snapshotCountInPeriod, 0);
  assert.equal(store.getCurrencyWarning('demo'), null);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM holdings WHERE is_demo = 0').get().n, 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE is_demo = 0').get().n, 2);
});

test('blank or whitespace currencies from SimpleFIN default to USD and remain included', async t => {
  const store = await createStore(t);
  const accounts = [
    {
      name: 'Brokerage',
      id: 'blank_acc',
      balance: '1500',
      currency: '',
      holdings: [{ symbol: 'VTI', shares: '5', market_value: '1500', currency: '  ' }],
    },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  const synced = await syncSimpleFinConnection(store, 'first', url);
  assert.equal(synced.warnings.length, 0);

  await syncSimpleFinConnection(store, 'first', url, { balancesOnly: true });
  store.setDataMode('live');
  assert.equal(store.getCurrencyWarning('live'), null);
  assert.equal(store.getAccounts('live').length, 1);
  assert.equal(store.getHoldings('live').length, 1);
  assert.equal(store.getNetWorthSummary('live').netWorth, 1500);
});

test('joint brokerage duplicates without org metadata (Connected Bank) are deduplicated', async t => {
  const store = await createStore(t);
  const accounts = ['dup_a', 'dup_b'].map(id => ({
    id,
    name: 'Alex & Sam - Brokerage Account (1234)',
    balance: '111023.44',
    currency: '',
  }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts }));
  await syncSimpleFinConnection(store, 'first', url);
  store.setDataMode('live');
  assert.equal(store.getAccounts('live').length, 1);
  assert.equal(store.getNetWorthSummary('live').netWorth, 111023.44);
  const all = store.getAccounts('live', { includeExcluded: true });
  assert.equal(all.length, 2);
  assert.equal(all.filter(a => a.isExcluded).length, 1);
});

test('blank brokerage currency retains balances, positions and history before and after refresh', async t => {
  const store = await createStore(t);
  const accounts = [
    {id:'broker', name:'Brokerage', balance:'4200', currency:'',
      holdings:[{symbol:'XYZ', shares:'2', market_value:'4200', currency:'USD'}]},
    {id:'other', name:'Savings', balance:'900', currency:'EUR'},
  ];
  t.mock.method(globalThis,'fetch',async () => Response.json({accounts}));
  const sync = () => syncSimpleFinConnection(store, 'first', url);
  await sync();
  const verify = () => {
    const dashboard = store.getDashboardPayload();
    assert.equal(dashboard.summary.investmentsTotal, 4200);
    assert.equal(dashboard.summary.netWorth, 4200);
    assert.equal(dashboard.holdings.length, 1);
    assert.equal(dashboard.netWorthHistory.at(-1).netWorth, 4200);
    assert.match(dashboard.currencyWarning, /1 non-USD account/);
  };
  store.setDataMode('live');
  store.db.exec("UPDATE accounts SET currency='' WHERE account_id='sfin_broker'");
  verify();
  accounts[1].currency = ' ';
  accounts[0].holdings[0].currency = '';
  await sync();
  assert.equal(store.getAccountCurrency('sfin_other'), 'EUR');
  assert.equal(store.getAccountCurrency('sfin_broker'), 'USD');
  verify();
});
