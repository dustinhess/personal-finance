import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { buildMonthlyReport, buildYearEndReport } = await load('src/server/reports.ts');
const { computeBudgets, monthKeyOf } = await load('src/server/budgets.ts');

function account(store, name, type, subtype, currentBalance, availableBalance) {
  return store.upsertManualAccount({
    name, type, subtype, currentBalance, availableBalance, institutionName: 'Test Bank',
  });
}

function post(store, account, name, amount, category, date, pending = false) {
  store.upsertTransaction({
    transactionId: name, name, merchantName: name, accountId: account.accountId,
    itemId: account.itemId, amount, category, date, pending,
  });
}

test('reports cannot present balances and activity for future periods', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 15, 12).getTime() });
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000);
  post(store, bank, 'Scheduled payment', -50, 'Other', '2026-07-01', true);
  assert.throws(() => buildMonthlyReport(store, 'live', '2026-07'), /future/i);
  assert.throws(() => buildYearEndReport(store, 'live', 2027), /future/i);
  assert.equal(buildMonthlyReport(store, 'live', '2026-06').isPartial, true);
  assert.equal(buildYearEndReport(store, 'live', 2026).isPartial, true);
});

test('reports reconcile leap day splits, exclusions, tags and refunds in a later month', async (t) => {
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000);
  post(store, bank, 'Pay', 500, 'Income', '2024-02-01');
  post(store, bank, 'Shop', -100, 'Dining', '2024-02-29');
  store.updateTransactionMeta({
    transactionId: 'Shop', splits: [{ category: 'Groceries', amount: 40 }], tags: ['family'],
  });
  post(store, bank, 'Excluded', -500, 'Dining', '2024-02-23');
  store.updateTransactionMeta({ transactionId: 'Excluded', excludeFromSpending: true });
  post(store, bank, 'Refund', 20, 'Dining', '2024-03-01');
  store.setCategoryBudget('Groceries', 30);
  const feb = buildMonthlyReport(store, 'live', '2024-02');
  assert.equal(feb.endDate, '2024-02-29');
  assert.deepEqual(feb.cashFlow, { income: 500, spending: 100, net: 400, savingsRatePct: 80 });
  assert.deepEqual(feb.budgetTotals, { budgeted: 30, spentInBudgeted: 40, overCount: 1 });

  const year = buildYearEndReport(store, 'live', 2024);
  assert.deepEqual(year.totals, { income: 500, spending: 80, net: 420, savingsRatePct: 84 });
  assert.deepEqual(Object.fromEntries(year.categories.map(c => [c.category, c.amount])), {
    Dining: 40, Groceries: 40,
  });
  assert.deepEqual(year.tags.map(x => x.tag), ['family']);
  assert.equal(year.tags[0].net, -100);
  assert.deepEqual(buildYearEndReport(store, 'live', 2025).tags, []);

  store.updateTransactionMeta({ transactionId: 'Shop', tags: [] });
  assert.deepEqual(buildYearEndReport(store, 'live', 2024).tags, []);
  assert.equal(buildYearEndReport(store, 'live', 2025).previousYearTotals.spending, 80);
});

test('annual pacing counts leap and daylight-saving days, rollover includes deficits', () => {
  const [annual, monthly] = computeBudgets([
    { category: 'Travel', period: 'annual', annual_limit: 1200 },
    { category: 'Dining', monthly_limit: 100, rollover: 1, rollover_since: '2024-02' },
  ], (month) => new Map([
    ['Dining', month === '2024-02' ? 125 : 80],
    ['Travel', month === '2024-01' ? 100 : 5],
  ]), () => '', new Date(2024, 2, 31));
  assert.equal(annual.pacingPct, 24.86); // 91 of 366 days
  assert.equal(annual.periodSpent, 110);
  assert.equal(annual.monthlyAllowance, 109.5);
  assert.equal(monthly.carryIn, -25);
  assert.equal(monthly.remaining, -5);
  assert.equal(monthly.overBudget, true);
});

test('Safe to Pay uses available checking less buffer and bills, separate from savings and card credits', async (t) => {
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000, 900);
  store.setAccountBuffer(bank.accountId, 300);
  account(store, 'Savings', 'depository', 'savings', 5000);
  account(store, 'Card A', 'credit', 'credit card', 450);
  account(store, 'Card B', 'credit', 'credit card', -55);
  const worth = store.getNetWorthSummary();
  const snapshot = store.getNetWorthHistory().at(-1);
  for (const point of [worth, snapshot]) {
    assert.equal(point.totalAssets, 6055);
    assert.equal(point.totalLiabilities, 450);
    assert.equal(point.netWorth, 5605);
  }
  const { asOfDate } = store.getSafeToPaySummary();
  store.upsertManualBill({
    name: 'Water', category: 'Utilities', cadence: 'monthly', amount: 90,
    nextDueDate: asOfDate, accountName: 'Checking',
  });
  const summary = store.getSafeToPaySummary('live', { windowDays: 7 });
  assert.equal(summary.upcomingCheckingOutflows, 90);
  assert.equal(summary.safeToPayFromChecking, 510);
  assert.equal(summary.totalCreditCardDebt, 450);
  store.setAccountBuffer(bank.accountId, 850);
  const low = store.getSafeToPaySummary('live', { windowDays: 7 });
  assert.equal(low.safeToPayFromChecking, -40);
  assert.equal(low.checkingBufferShortfall, 40);
});

test('investment savings excludes dividends, pending deposits and transfers between brokerage accounts', async (t) => {
  const store = await createStore(t);
  const a = account(store, 'Broker A', 'investment', 'brokerage', 400);
  const b = account(store, 'Broker B', 'investment', 'brokerage', 300);
  const date = monthKeyOf(new Date()) + '-01';
  post(store, a, 'Cash deposit', 500, 'Transfer', date);
  post(store, a, 'Dividend', 20, 'Income', date);
  post(store, a, 'Pending deposit', 40, 'Transfer', date, true);
  post(store, a, 'Transfer to Broker B', -200, 'Transfer', date);
  post(store, b, 'Transfer from Broker A', 200, 'Transfer', date);
  post(store, b, 'Withdrawal', -30, 'Transfer', date);
  const savings = store.getInvestmentSavingsSummary();
  assert.equal(savings.totalContributions, 500);
  assert.equal(savings.totalWithdrawals, 30);
  assert.equal(savings.totalNetSaved, 470);
});

test('current reports and annual budget net prior-month refunds and skip future charges', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2024, 5, 15, 12).getTime() });
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000);
  post(store, bank, 'Fare', -100, 'Travel', '2024-04-01');
  post(store, bank, 'Partial refund', 40, 'Travel', '2024-05-02');
  post(store, bank, 'Hotel', -30, 'Travel', '2024-06-15');
  post(store, bank, 'Future', -150, 'Travel', '2024-06-16', true);
  store.updateTransactionMeta({ transactionId: 'Future', tags: ['future'] });
  store.setCategoryBudget('Travel', 1200, 'live', { period: 'annual' });
  const year = buildYearEndReport(store, 'live');
  assert.equal(year.totals.spending, 90);
  assert.equal(year.categories[0].monthlyAverage, 12);
  assert.equal(year.months.at(-1).spending, 30);
  assert.ok(!year.tags.some(x => x.tag === 'future'));
  assert.equal(buildMonthlyReport(store, 'live').cashFlow.spending, 30);
  const [budget] = store.getBudgets();
  assert.equal(budget.periodSpent, 90);
  assert.equal(budget.remaining, 1110);
  assert.equal(budget.monthlyAllowance, 162.86);
});

test('investment period extremes survive downsampling and payouts count only posted dividends', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2024, 11, 15, 12).getTime() });
  const store = await createStore(t);
  const broker = account(store, 'Broker', 'investment', 'brokerage', 100);
  // 319 daily snapshots shrink to 160 chart points. The odd-index spikes are off the chart.
  store.db.prepare(`
    WITH RECURSIVE days(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM days WHERE i < 318)
    INSERT OR REPLACE INTO account_snapshots (account_id, snapshot_date, balance, type, recorded_at)
    SELECT ?, date('2024-12-15', '-' || i || ' days'),
           CASE i WHEN 1 THEN 200 WHEN 3 THEN 50 ELSE 100 END, 'investment', '2024-12-15'
    FROM days
  `).run(broker.accountId);
  post(store, broker, 'Dividend', 10, 'Income', '2024-12-10');
  post(store, broker, 'Pending dividend', 25, 'Income', '2024-12-15', true);
  const performance = store.getInvestmentPerformance({ source: 'snapshots', period: '1y' });
  assert.equal(performance.highValue, 200);
  assert.equal(performance.lowValue, 50);
  assert.equal(performance.maxDrawdownPct, -50);
  assert.equal(performance.annualizedPct, null);
  assert.equal(performance.dividendSummary.totalDividends, 10);
  assert.equal(performance.dividendSummary.annualEstimate, 40.56);
});

test('rollover credits a refund in a later month even without purchases that month', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 15, 12).getTime() });
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000);
  post(store, bank, 'Fare', -100, 'Travel', '2026-10-01');
  post(store, bank, 'Refund', 40, 'Travel', '2026-11-01');
  store.setCategoryBudget('Travel', 100, 'live', {rollover: true, rolloverSince: '2026-10'});
  const [budget] = store.getBudgets('live');
  assert.equal(budget.carryIn, 140);
  assert.equal(budget.remaining, 240);
  assert.equal(buildMonthlyReport(store, 'live', '2026-11').categories[0].budgetRemaining, 140);
  const december = buildMonthlyReport(store, 'live', '2026-12').categories[0];
  assert.equal(december.budget, 240);
  assert.equal(december.previousMonth, -40);
});

test('historical rollover uses the report month beyond the 12-month chart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 15, 12).getTime() });
  const store = await createStore(t);
  const bank = account(store, 'Checking', 'depository', 'checking', 1000);
  post(store, bank, 'Dinner', -75, 'Dining', '2025-11-01');
  post(store, bank, 'Later', -500, 'Dining', '2026-01-01');
  store.setCategoryBudget('Dining', 100, 'live', {rollover: true, rolloverSince: '2025-09'});
  const report = month => buildMonthlyReport(store, 'live', month).categories.find(c => c.category === 'Dining');
  assert.equal(report('2025-08').budget, 100);
  assert.equal(report('2025-11').budget, 300);
  assert.equal(report('2025-11').budgetRemaining, 225);
  assert.equal(report('2025-12').budget, 325);
  assert.equal(store.getBudgets('live')[0].history.length, 12);
});

test('rollover history uses actual monthly limits and signed refunds', () => {
  const [budget] = computeBudgets([
    { category: 'Dining', monthly_limit: 100, rollover: 1, rollover_since: '2026-01' },
  ], month => new Map([['Dining', ({'2026-01':20, '2026-02':150, '2026-03':-30})[month] ?? 0]]),
  () => '', new Date(2026, 3, 15));
  assert.deepEqual(budget.history.slice(-3), [
    {month:'2026-01', spent:20, limit:100, overBudget:false},
    {month:'2026-02', spent:150, limit:180, overBudget:false},
    {month:'2026-03', spent:-30, limit:130, overBudget:false},
  ]);
  assert.equal(budget.periodLimit, 260);
});

test('budget limits reject values that round to zero before saving', async t => {
  const store = await createStore(t);
  store.setCategoryBudget('Dining', 100, 'live');
  assert.throws(() => store.setCategoryBudget('Dining', 0.001, 'live'), /one cent/);
  assert.throws(() => store.setCategoryBudget('Travel', 0.001, 'live', {period:'annual'}), /one cent/);
  assert.deepEqual(store.getBudgets('live').map(b => [b.category,b.periodLimit]), [['Dining',100]]);
});
