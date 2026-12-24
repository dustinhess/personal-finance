import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore } from './load.mjs';

async function fixture(t, availableBalance = null) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 1, 27, 12).getTime() });
  const store = await createStore(t);
  const checking = store.upsertManualAccount({
    name: 'Bills', institutionName: 'Test', type: 'depository', subtype: 'checking',
    currentBalance: 1000, availableBalance,
  });
  return {
    bill: (date, amount) => store.upsertManualBill({
      name: 'Rent', amount, accountName: 'Bills', category: 'Housing', cadence: 'monthly',
      nextDueDate: date,
    }),
    debit: (name, amount, pending, date = '2026-02-26') => store.upsertTransaction({
      name, amount, pending, date, merchantName: name, transactionId: name, category: 'Housing',
      accountId: checking.accountId, itemId: checking.itemId,
    }),
    read: (windowDays = 30) => store.getSafeToPaySummary('live', { windowDays }),
  };
}

test('missing available balance shows both pending scenarios and reserves a matching bill once', async t => {
  const { debit, bill, read } = await fixture(t);
  debit('Rent', -800, true);
  debit('Reimbursement', 300, true);
  bill('2026-02-26', 800);
  const stp = read(14);
  assert.equal(stp.safeToPayFromChecking, 200);
  assert.equal(stp.pendingDebitsWithoutAvailable, 800);
  assert.equal(stp.safeToPayIfPendingIncluded, 1000);
  assert.ok(stp.upcomingItems.every(item => item.date !== '2026-02-26'));
});

test('reported availability including zero takes precedence over pending charges', async t => {
  for (const available of [200, 0]) {
    await t.test(String(available), async t => {
      const { debit, bill, read } = await fixture(t, available);
      debit('Rent', -800, true);
      bill('2026-02-28', 800);
      assert.equal(read(14).safeToPayFromChecking, available);
      assert.equal(read().pendingDebitsWithoutAvailable, 0);
    });
  }
});

test('manual month-end schedule resumes on the 31st after February', async t => {
  const { bill, read } = await fixture(t);
  bill('2026-01-31', 600);
  const stp = read(30);
  assert.deepEqual(stp.upcomingItems.map(item => item.date), ['2026-02-28']);
  assert.equal(stp.safeToPayFromChecking, 400);
});

test('unresolved overdue bills stay reserved for three days and a posted debit clears only its cycle', async t => {
  const { debit, bill, read } = await fixture(t);
  bill('2026-02-26', 750);
  const overdue = () => read().upcomingItems.filter(item => item.unresolvedManual);
  assert.deepEqual(overdue().map(item => item.date), ['2026-02-26']);
  debit('Unrelated', -750, false);
  assert.equal(overdue().length, 1);
  debit('Rent', -750, false);
  assert.deepEqual(read().upcomingItems.map(item => item.date), ['2026-03-26']);
});

test('grace period includes day three and expires on day four', async t => {
  const { bill, read } = await fixture(t);
  bill('2026-02-24', 50);
  bill('2026-02-23', 25);
  assert.deepEqual(read().upcomingItems.filter(item => item.unresolvedManual).map(item => item.amount), [50]);
});

test('savings surplus reserves pending debits when the bank omits availability', async t => {
  t.mock.timers.enable({apis:['Date'], now:new Date(2026, 1, 27, 12).getTime()});
  const store = await createStore(t);
  const input = {name:'Savings', institutionName:'Test', type:'depository', subtype:'savings', currentBalance:1000};
  const {accountId, itemId} = store.upsertManualAccount(input);
  store.setAccountBuffer(accountId, 500);
  for (const [transactionId,amount] of [['debit',-400],['credit',300]]) {
    store.upsertTransaction({transactionId, accountId, itemId, date:'2026-02-27',
      pending:true, name:transactionId, merchantName:transactionId, category:'Transfer', amount});
  }
  const read = () => store.getSafeToPaySummary('live', {windowDays:3});
  assert.equal(read().savingsAvailable, 600);
  assert.equal(read().savingsSurplus, 100);
  assert.equal(read().pendingDebitsWithoutAvailable, 0);
  store.upsertManualAccount({...input, accountId, availableBalance:550});
  assert.equal(read().savingsAvailable, 550);
  assert.equal(read().savingsSurplus, 50);
});

test('negative safe-to-pay values are returned un-clamped when outflows and buffer exceed checking', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 1, 27, 12).getTime() });
  const store = await createStore(t);
  const checking = store.upsertManualAccount({
    name: 'Bills', institutionName: 'Test', type: 'depository', subtype: 'checking',
    currentBalance: 1000, availableBalance: null,
  });
  store.setAccountBuffer(checking.accountId, 500);
  store.upsertManualBill({
    name: 'Rent', amount: 700, accountName: 'Bills', category: 'Housing', cadence: 'monthly',
    nextDueDate: '2026-02-28',
  });
  // Without pending debits: 1000 - 700 - 500 = -200
  const noPending = store.getSafeToPaySummary('live', { windowDays: 14 });
  assert.equal(noPending.safeToPayFromChecking, -200);
  assert.equal(noPending.safeToPayIfPendingIncluded, -200);
  assert.equal(noPending.checkingBufferShortfall, 200);

  // With a 150 pending debit (unreported available):
  // checking estimate = 1000 - 150 = 850; 850 - 700 - 500 = -350
  // if pending already included: -350 + 150 = -200
  store.upsertTransaction({
    name: 'Groceries', amount: -150, pending: true, date: '2026-02-27',
    merchantName: 'Groceries', transactionId: 'groceries-pending', category: 'Groceries',
    accountId: checking.accountId, itemId: checking.itemId,
  });
  const withPending = store.getSafeToPaySummary('live', { windowDays: 14 });
  assert.equal(withPending.safeToPayFromChecking, -350);
  assert.equal(withPending.safeToPayIfPendingIncluded, -200);
  assert.equal(withPending.checkingBufferShortfall, 350);
});
