import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './load.mjs';

function bank(store, type = 'depository') {
  return store.upsertManualAccount({
    institutionName: 'Test', name: type, type, currentBalance: 200,
    subtype: type === 'credit' ? 'credit card' : 'checking',
  });
}

function post(store, account, id, date, amount, category, merchant = id) {
  store.upsertTransaction({
    transactionId: id, accountId: account.accountId, itemId: account.itemId,
    name: merchant, merchantName: merchant, date, amount, category,
  });
}

test('cash flow, comparisons and trends include every row past the 10,000-row boundary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2024, 2, 31, 20).getTime() });
  const store = await createStore(t);
  const account = bank(store);
  store.db.prepare(`WITH RECURSIVE seq(n) AS (
    VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10001
  ) INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category)
    SELECT 'sample'||n,?,?,'2024-03-05','Cafe','Cafe',-1,'Dining' FROM seq`)
    .run(account.accountId, account.itemId);
  post(store, account, 'previous', '2024-02-29', -25, 'Dining');
  post(store, account, 'future', '2024-04-01', -45, 'Dining');
  const {cashFlow, categories, topMerchants} = store.getCashFlowAndSpending('live', {
    period: 'this_month', includeComparison: true,
  });
  assert.equal(cashFlow.transactionCount, 10001);
  assert.equal(cashFlow.totalSpending, 10001);
  assert.equal(cashFlow.netCashFlow, -10001);
  assert.equal(cashFlow.previousSpending, 25);
  assert.equal(categories[0].amount, 10001);
  assert.equal(topMerchants[0].amount, 10001);
  assert.deepEqual(store.getMonthlyTrend('live', 2).map(m => m.spending), [25, 10001]);
  assert.equal(store.getCashFlowAndSpending('live', {period: 'ytd'}).cashFlow.periodDays, 91);
});

test('matched card payments crossing a month boundary stay excluded under account filters', async t => {
  const store = await createStore(t);
  const checking = bank(store);
  const card = bank(store, 'credit');
  post(store, checking, 'payment', '2024-05-31', -100, 'Other');
  post(store, card, 'received', '2024-06-02', 100, 'Other');
  post(store, checking, 'purchase', '2024-05-31', -15, 'Dining');
  const range = {startDate: '2024-05-01', endDate: '2024-05-31'};
  for (const accountId of [undefined, checking.accountId]) {
    const {cashFlow} = store.getCashFlowAndSpending('live', {...range, accountId});
    assert.equal(cashFlow.totalSpending, 15);
  }
  const june = store.getCashFlowAndSpending('live', {
    startDate: '2024-06-01', endDate: '2024-06-30', accountId: card.accountId,
  });
  assert.equal(june.cashFlow.netCashFlow, 0);
});

test('invalid split edits leave notes and existing allocations untouched', async t => {
  const store = await createStore(t);
  const account = bank(store);
  post(store, account, 'buy', '2024-01-02', -10.01, 'Other');
  const edit = {transactionId: 'buy', note: 'receipt', splits: [
    {category: 'Dining', amount: 5}, {category: 'Groceries', amount: 5.01},
  ]};
  store.updateTransactionMeta(edit);
  const before = store.queryTransactions();
  assert.throws(() => store.updateTransactionMeta({
    ...edit, note: 'invalid', splits: [{category: 'Dining', amount: 10.02}],
  }), /exceed/);
  assert.deepEqual(store.queryTransactions(), before);
});

test('recurring month-end charges survive leap day and become inactive after missed renewals', async t => {
  t.mock.timers.enable({apis: ['Date'], now: new Date(2024, 3, 1, 12).getTime()});
  const store = await createStore(t);
  const checking = bank(store);
  for (const date of ['2024-01-31', '2024-02-29', '2024-03-31']) {
    post(store, checking, date, date, -14.99, 'Subscriptions', 'Netflix');
  }
  const [bill] = store.getRecurringBills();
  assert.equal(bill.cadence, 'monthly');
  assert.equal(bill.nextExpectedDate, '2024-04-30');
  assert.equal(bill.estimatedMonthly, 14.99);
  assert.equal(bill.isInactive, false);
  t.mock.timers.setTime(new Date(2024, 5, 1, 12).getTime());
  assert.equal(store.getRecurringBills()[0].isInactive, true);
});

test('retirement plan deferrals and employer matches count as contributions', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 5, 15, 12).getTime()});
  const store = await createStore(t);
  const plan = store.upsertManualAccount({
    institutionName:'Fixture', name:'401(k)', type:'investment', subtype:'401k', currentBalance:1000,
  });
  post(store, plan, 'employee', '2026-05-03', 300, 'Income', 'Employee Deferral');
  post(store, plan, 'match', '2026-05-03', 150, 'Other', 'Employer Match');
  post(store, plan, 'deposit', '2026-05-18', 200, 'Income', 'Direct Deposit');
  post(store, plan, 'dividend', '2026-05-20', 50, 'Income', 'Dividend Reinvestment');
  post(store, plan, 'trade', '2026-05-21', 900, 'Income', 'Sale of Shares');
  const savings = store.getInvestmentSavingsSummary({accountId:plan.accountId});
  assert.deepEqual(new Set(savings.allTransactionIds), new Set(['employee','match','deposit']));
  assert.equal(savings.totalContributions, 650);
  assert.equal(savings.avgMonthlyContribution, 650);
});

test('investment payout totals exclude deposits and sale proceeds labeled Income', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 5, 15, 12).getTime()});
  const store = await createStore(t);
  const brokerage = bank(store, 'investment');
  post(store, brokerage, 'history', '2025-06-16', -10, 'Transfer', 'Purchase of Shares');
  post(store, brokerage, 'payroll', '2026-05-04', 400, 'Income', 'Payroll Contribution');
  post(store, brokerage, 'sale', '2026-05-05', 1000, 'Income', 'Sale of Shares');
  post(store, brokerage, 'div', '2026-05-06', 50, 'Income', 'Dividend Reinvestment');
  post(store, brokerage, 'interest', '2026-05-07', 5, 'Transfer', 'Interest Credit');
  const payout = store.getInvestmentPerformance({period:'90d'}).dividendSummary;
  assert.equal(payout.totalDividends, 55);
  assert.equal(payout.annualEstimate, 55);
  assert.equal(payout.dividendCount, 2);
});

test('retirement distributions count as withdrawals in investment savings', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 5, 15, 12).getTime()});
  const store = await createStore(t);
  const plan = bank(store, 'investment');
  post(store, plan, 'distribution', '2026-06-05', -250, 'Transfer', 'Required Minimum Distribution');
  post(store, plan, 'contribution', '2026-06-06', 100, 'Transfer', 'Contribution');
  const savings = store.getInvestmentSavingsSummary();
  assert.equal(savings.totalWithdrawals, 250);
  assert.equal(savings.currentMonthNetSaved, -150);
  assert.equal(savings.totalNetSaved, -150);
});

test('fractional-cent split edits fail without changing the stored amount or note', async t => {
  const store = await createStore(t);
  const account = bank(store);
  post(store, account, 'expense', '2026-05-03', -2, 'Other');
  store.updateTransactionMeta({transactionId:'expense', note:'Original', splits:[{category:'Dining',amount:1}]});
  const before = store.queryTransactions();
  assert.throws(() => store.updateTransactionMeta({transactionId:'expense', note:'Changed',
    splits:[{category:'Dining',amount:1.005}]}), /whole cents/);
  assert.deepEqual(store.queryTransactions(), before);
});

test('pending transfers do not displace posted matches from cash flow or budgets', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 1, 15, 12).getTime()});
  const store = await createStore(t);
  const checking = bank(store);
  const savings = store.upsertManualAccount({
    institutionName:'Test', name:'Savings', type:'depository', subtype:'savings', currentBalance:1000,
  });
  post(store, checking, 'posted-debit', '2026-02-11', -200, 'Other', 'Bank Transfer');
  post(store, savings, 'posted-credit', '2026-02-12', 200, 'Transfer', 'Bank Transfer');
  post(store, checking, 'pending-debit', '2026-02-13', -200, 'Transfer', 'Bank Transfer');
  store.db.prepare("UPDATE transactions SET pending=1 WHERE transaction_id='pending-debit'").run();
  post(store, checking, 'purchase', '2026-02-14', -30, 'Other', 'Groceries');
  store.setCategoryBudget('Other', 100);
  assert.equal(store.getCashFlowAndSpending('live', {period:'this_month'}).cashFlow.totalSpending, 30);
  assert.equal(store.getMonthlyTrend('live', 1)[0].spending, 30);
  assert.equal(store.getBudgets('live')[0].remaining, 70);
  // An unmatched posted credit can still pair with a pending debit.
  store.db.exec("DELETE FROM transactions WHERE transaction_id='posted-debit'");
  store.db.exec("UPDATE transactions SET category='Other' WHERE transaction_id='pending-debit'");
  assert.equal(store.getCashFlowAndSpending('live', {period:'this_month'}).cashFlow.totalSpending, 30);
});

test('cash-flow comparisons preserve a prior net refund when measuring change', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 1, 15, 12).getTime()});
  const store = await createStore(t);
  const checking = bank(store);
  post(store, checking, 'refund', '2026-01-05', 40, 'Dining');
  post(store, checking, 'dinner', '2026-02-05', -20, 'Dining');
  const {cashFlow, categories:[dining]} = store.getCashFlowAndSpending('live', {
    period:'this_month', includeComparison:true,
  });
  assert.equal(cashFlow.previousSpending, -40);
  assert.equal(dining.previousAmount, -40);
  assert.equal(dining.changeAmount, 60);
  assert.equal(dining.changePct, null);
});

test('same-fund investment DRIP pairs collapse to one positive dividend reinvestment row', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 11, 23, 12).getTime()});
  const store = await createStore(t);
  const brokerage = bank(store, 'investment');
  const add = (id, date, amount, name, merchantName = 'Acme Brokerage') =>
    store.upsertTransaction({
      transactionId: id,
      accountId: brokerage.accountId,
      itemId: brokerage.itemId,
      date,
      name,
      merchantName,
      amount,
      category: 'Transfer',
      pending: false,
      isDemo: false,
    });

  add('drip-pos', '2026-12-22', 83.84, 'Acme Total Stock Index Admiral');
  add('drip-neg', '2026-12-22', -83.84, 'Acme Total Stock Index Admiral');
  store.reconcileDividendReinvestments(0);

  const visible = store.queryTransactions('live', { accountId: brokerage.accountId });
  assert.equal(visible.length, 1);
  assert.equal(visible[0].transactionId, 'drip-pos');
  assert.equal(visible[0].amount, 83.84);
  assert.equal(visible[0].category, 'Income');
  assert.equal(visible[0].isDividendReinvestment, true);

  assert.equal(store.countTransactions('live', { accountId: brokerage.accountId }), 1);
  assert.equal(store.summarizeTransactions('live', { accountId: brokerage.accountId }).netAmount, 83.84);
  assert.equal(store.hasAccountTransaction(brokerage.accountId, 'drip-neg'), true);

  const payout = store.getInvestmentPerformance({ period: '30d' }).dividendSummary;
  assert.equal(payout.totalDividends, 83.84);
  assert.equal(payout.dividendCount, 1);
  assert.equal(payout.recentDividends[0].description, 'Acme Total Stock Index Admiral');

  const savings = store.getInvestmentSavingsSummary({ accountId: brokerage.accountId });
  assert.equal(savings.totalContributions, 0);
  assert.equal(savings.totalWithdrawals, 0);

  const cashFlow = store.getCashFlowAndSpending('live', { period: 'this_month' }).cashFlow;
  assert.equal(cashFlow.totalIncome, 0);
  assert.equal(cashFlow.totalSpending, 0);

  // Re-upserting both raw legs on a subsequent sync keeps the single visible row.
  add('drip-pos', '2026-12-22', 83.84, 'Acme Total Stock Index Admiral');
  add('drip-neg', '2026-12-22', -83.84, 'Acme Total Stock Index Admiral');
  store.reconcileDividendReinvestments(0);
  assert.equal(store.countTransactions('live', { accountId: brokerage.accountId }), 1);
});

test('different-fund exchanges, depository offsets, and CASH pairs are not treated as DRIP', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 11, 23, 12).getTime()});
  const store = await createStore(t);
  const brokerage = bank(store, 'investment');
  const checking = bank(store, 'depository');
  const add = (acc, id, date, amount, name, merchantName = 'Acme') =>
    store.upsertTransaction({
      transactionId: id,
      accountId: acc.accountId,
      itemId: acc.itemId,
      date,
      name,
      merchantName,
      amount,
      category: 'Transfer',
      pending: false,
      isDemo: false,
    });

  // Same-day fund exchange (different funds).
  add(brokerage, 'ex-pos', '2026-12-16', 5000, 'Acme Bond Index Admiral');
  add(brokerage, 'ex-neg', '2026-12-16', -5000, 'Acme Total Stock Index Admiral');
  // Same-day CASH sweep pair.
  add(brokerage, 'cash-pos', '2026-12-18', 100, 'CASH', 'CASH');
  add(brokerage, 'cash-neg', '2026-12-18', -100, 'CASH', 'CASH');
  // Depository account with identical opposite-sign rows.
  add(checking, 'chk-pos', '2026-12-20', 50, 'Acme Total Stock Index Admiral');
  add(checking, 'chk-neg', '2026-12-20', -50, 'Acme Total Stock Index Admiral');

  store.reconcileDividendReinvestments(0);

  const visible = store.queryTransactions('live');
  assert.equal(visible.length, 6);
  assert.ok(visible.every((txn) => !txn.isDividendReinvestment && txn.category === 'Transfer'));
  const payout = store.getInvestmentPerformance({ period: '30d' }).dividendSummary;
  assert.equal(payout.totalDividends, 0);
  assert.equal(payout.dividendCount, 0);
});
