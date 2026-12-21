import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { buildYearEndReport } = await load('src/server/reports.ts');
const { householdRunway, needsDashboardRefresh, netWorthPoints } = await load('src/ui/financialViews.ts');

async function fixture(t) {
  t.mock.timers.enable({apis: ['Date'], now: new Date(2026, 5, 15, 12).getTime()});
  const store = await createStore(t);
  const account = (name, type = 'depository', currentBalance = 1000, creditLimit) =>
    store.upsertManualAccount({name, type, subtype: type === 'depository' ? 'checking' : type,
      institutionName: 'Fixture', currentBalance, creditLimit});
  function post(a, id, amount, category, date = '2026-06-12') {
    store.upsertTransaction({transactionId: id, accountId: a.accountId, itemId: a.itemId,
      name: id, merchantName: id, amount, category, date});
  }
  return { store, account, post };
}

test('note and tag edits preserve transfer matches, automatic corrections and intentional overrides', async t => {
  const { store, account, post } = await fixture(t);
  const bank = account('Checking');
  post(bank, 'Checking debit', -500, 'Other');
  post(account('Visa', 'credit'), 'Card payment received', 500, 'Transfer');
  store.updateTransactionMeta({transactionId: 'Checking debit', category: 'Other', note: 'receipt', tags: ['paid']});
  assert.equal(store.getCashFlowAndSpending().cashFlow.totalSpending, 0);
  assert.equal(store.queryTransactions('live', {tag: 'paid'})[0].categoryOverridden, false);
  post(bank, 'Store', -10, 'Other');
  store.updateTransactionMeta({transactionId: 'Store', note: 'hello'});
  post(bank, 'Store', -10, 'Groceries');
  const category = () => store.queryTransactions('live', {search: 'Store'})[0].category;
  assert.equal(category(), 'Groceries');
  store.updateTransactionMeta({transactionId: 'Store', category: 'Travel'});
  post(bank, 'Store', -10, 'Groceries');
  assert.equal(category(), 'Travel');
});

test('unrelated equal amounts preserve purchases, dividends and as-of dates', async t => {
  const { store, account, post } = await fixture(t);
  const bank = account('Checking');
  const broker = account('Broker', 'investment');
  post(bank, 'Grocery Store', -250, 'Groceries');
  post(broker, 'Quarterly dividend', 250, 'Income');
  post(bank, 'Restaurant', -75, 'Dining', '2026-06-14');
  post(broker, 'Sale of shares', 75, 'Transfer', '2026-06-16');
  post(broker, 'Cash deposit', 500, 'Transfer', '2026-06-28');
  post(bank, 'Payroll', 2500, 'Income', '2026-06-28');
  post(bank, 'Online transfer', 1500, 'Transfer');
  assert.equal(store.getCashFlowAndSpending().cashFlow.totalSpending, 325);
  assert.equal(store.getInvestmentSavingsSummary({window:'ytd'}).totalContributions, 0);
  assert.equal(store.getInvestmentPerformance().dividendSummary.totalDividends, 250);
  assert.equal(store.getOtherIncomeSummary().payrollTotal, 0);
  assert.equal(store.getOtherIncomeSummary().totalAmount, 0);
});

test('other income includes P2P inflows and excludes brokerage CASH sweeps and ACH transfers', async t => {
  const { store, account, post } = await fixture(t);
  const bank = account('Checking');
  const broker = account('Brokerage', 'investment');
  post(broker, 'CASH', -2500, 'Transfer', '2026-05-01');
  post(bank, 'Alex Doe PAYMENTS TEST00000001', 2500, 'Income', '2026-05-02');
  post(bank, 'MORGAN STANLEY ACH CREDIT', 1234.56, 'Income', '2026-05-10');
  post(bank, 'Online transfer', 1000, 'Transfer', '2026-05-12');
  post(bank, 'VENMO CASHOUT', 150, 'Transfer', '2026-05-15');
  post(bank, 'PAYPAL TRANSFER', 85, 'Transfer', '2026-05-16');

  const summary = store.getOtherIncomeSummary();
  assert.equal(summary.totalAmount, 235);
  assert.equal(summary.transactionCount, 2);
  assert.equal(summary.excludedInternalTransferCount, 3);
});

test('refund-only months reconcile across spending, trend and annual reports', async t => {
  const { store, account, post } = await fixture(t);
  const bank = account('Checking');
  post(bank, 'Paycheck', 1000, 'Income');
  post(bank, 'Refund', 125, 'Shopping');
  const { cashFlow } = store.getCashFlowAndSpending();
  assert.equal(cashFlow.totalIncome - cashFlow.totalSpending, 1125);
  assert.equal(cashFlow.netCashFlow, 1125);
  assert.equal(store.getMonthlyTrend().at(-1).spending, -125);
  assert.equal(buildYearEndReport(store, 'live').totals.spending, -125);
});

test('account filters never inflate household runway and default refresh cannot replace filtered results', async t => {
  const { store, account, post } = await fixture(t);
  post(account('Primary'), 'Insurance', -240, 'Insurance', '2026-05-25');
  const other = account('Secondary', 'depository', 500);
  post(other, 'Cafe', -10, 'Dining');
  const selection = {period:'30d', days:30, accountId:other.accountId, start:'', end:'', windowDays:null};
  const scoped = store.getDashboardPayload({spendingPeriod:'30d', spendingAccountId:other.accountId});
  assert.equal(scoped.cashFlow.totalSpending, 10);
  assert.equal(householdRunway(scoped), 6);
  const plain = store.getDashboardPayload();
  assert.equal(needsDashboardRefresh(plain, selection), true);
  assert.equal(needsDashboardRefresh(scoped, selection), false);
  assert.equal(needsDashboardRefresh(plain, {...selection,accountId:'all',period:'last_month'}), true);
  assert.equal(needsDashboardRefresh(scoped, {...selection,start:'2026-06-01',end:'2026-06-04'}), true);
  assert.equal(store.getDashboardPayload({periodDays:7}).cashFlow.totalSpending, 10);
  assert.equal(store.getDashboardPayload({periodDays:15}).cashFlow.totalSpending, 10);
  assert.equal(store.getDashboardPayload({periodDays:365}).cashFlow.periodDays, 365);
  const history = [{date:'2025-12-31',netWorth:40},{date:'2026-06-01',netWorth:60}];
  assert.deepEqual(netWorthPoints(history,'30d'), [history[1]]);
});

test('credit utilization matches the known limit population while total debt includes all cards', async t => {
  const { store, account } = await fixture(t);
  account('Unknown', 'credit', 800);
  assert.equal(store.getNetWorthSummary().creditUtilizationPct, null);
  account('Known', 'credit', 200, 1000);
  const s = store.getNetWorthSummary();
  assert.equal(s.creditUtilizationPct, 20);
  assert.equal(s.creditCardDebt, 1000);
  assert.equal(s.cardsMissingLimit, 1);
});

test('portfolio, benchmark and holding use the same Friday close for a Saturday start', async t => {
  const { store, account } = await fixture(t);
  const broker = account('Broker', 'investment', 1100);
  store.upsertHolding({accountId:broker.accountId,holdingId:'lot',symbol:'XYZ',description:'Example',
    shares:10,marketValue:1100,costBasis:900});
  store.saveSymbolPriceHistory(new Map(['XYZ','SPY'].map(symbol => [symbol,{symbol,currency:'USD',points:[
    {date:'2026-05-15',close:100},{date:'2026-05-18',close:105},{date:'2026-06-12',close:110},
  ]}])));
  const p = store.getInvestmentPerformance({period:'30d', source:'market'});
  assert.equal(p.holdingReturns[0].changePct, 10);
  assert.equal(p.changePct, 10);
  assert.equal(p.benchmarkChangePct, 10);
  assert.equal(store.getHoldings()[0].gainLoss, 200);
});

test('seeded integer-cent ledger reconciles 200 ranges and the annual report', async t => {
  const { store, account, post } = await fixture(t);
  const bank = account('Checking');
  let seed = 58;
  const random = n => (seed = seed * 16807 % 2147483647) % n;
  const rows = [];
  store.runInTransaction(() => {
    for (let i = 0; i < 4000; i++) {
      const date = new Date(Date.UTC(2025,0,1 + random(365))).toISOString().slice(0,10);
      const kind = random(6);
      const cents = (random(100000)+1) * (kind < 2 ? 1 : -1);
      const category = kind === 0 ? 'Income' : kind === 5 ? 'Transfer' : 'Dining';
      rows.push({date,category,cents});
      post(bank, 'row'+i, cents/100, category, date);
    }
  });
  const net = (start,end) => rows.reduce((n,r) =>
    r.date >= start && r.date <= end && r.category !== 'Transfer' ? n + r.cents : n, 0) / 100;
  for (let i = 0; i < 200; i++) {
    const [startDate,endDate] = [rows[random(rows.length)].date,rows[random(rows.length)].date].sort();
    const { cashFlow } = store.getCashFlowAndSpending('live', {startDate,endDate});
    assert.equal(cashFlow.netCashFlow, net(startDate,endDate));
  }
  assert.equal(buildYearEndReport(store,'live',2025).totals.net, net('2025-01-01','2025-12-31'));
});

test('First in an employer name does not suppress payroll as an IRS deposit', async t => {
  const {store, account, post} = await fixture(t);
  const checking = account('Checking');
  post(checking, 'FIRST INDUSTRIES PAYROLL', 1800, 'Income');
  post(checking, 'IRS TREAS 310 DIRECT DEP', 900, 'Income');
  const summary = store.getOtherIncomeSummary();
  assert.deepEqual(summary.payrollTransactionIds, ['FIRST INDUSTRIES PAYROLL']);
  assert.equal(summary.totalAmount, 900);
});

test('ADP embedded in an unrelated word cannot create a paycheck or affect payday estimates', async t => {
  const {store, account, post} = await fixture(t);
  const checking = account('Checking');
  post(checking, 'HEADPHONES RETURN', 350, 'Shopping');
  assert.equal(store.getOtherIncomeSummary().payrollTotal, 0);
  assert.equal(store.getSafeToPaySummary('live').estimatedPaycheckAmount, null);
  post(checking, 'ADP-12345', 1200, 'Other');
  assert.equal(store.getOtherIncomeSummary().payrollTotal, 1200);
  assert.equal(store.getSafeToPaySummary('live').estimatedPaycheckAmount, 1200);
});
