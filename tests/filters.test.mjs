import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

const range = { startDate: '2000-01-01', endDate: '2000-01-31' };
function purchase(store, id, amount, meta) {
  store.db.prepare(`INSERT INTO transactions
    (transaction_id,account_id,item_id,date,name,merchant_name,amount,category,is_demo)
    SELECT ?,account_id,item_id,'2000-01-15','Shop','Shop',?,'Other',1
    FROM accounts WHERE is_demo=1 AND subtype='checking' LIMIT 1`).run(id, amount);
  store.updateTransactionMeta({transactionId: id, ...meta});
}

test('category drill-down, totals, amount filters and CSV use allocations and retain full parent values', async t => {
  const store = await createStore(t);
  purchase(store, 'purchase', -100, { splits: [
    {category: 'Market', amount: 50}, {category: 'Dining', amount: 40}, {category: 'Market', amount: 10},
  ] });
  const filter = {...range, category: 'Market', minAmount: 60, maxAmount: 60};
  const rows = store.queryTransactions('demo', filter);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, -100);
  assert.equal(rows[0].category, 'Other');
  assert.equal(rows[0].categoryAmount, -60);
  assert.equal(store.countTransactions('demo', {...range, category: 'Other'}), 0);
  assert.equal(store.countTransactions('demo', {...range, category: 'Market', parentCategoryOnly: true}), 0);
  assert.deepEqual(store.summarizeTransactions('demo', filter),
    {count: 1, totalOutflow: 60, totalInflow: 0, netAmount: -60});
  const { transactionCsv } = await load('src/ui/transactionCsv.ts');
  const { csv } = await transactionCsv('demo', async () => ({
    mode:'demo', totalCount: 1, transactions: rows, revision: '1',
  }));
  assert.match(csv, /,Market,-60.00,Posted,No,,Other,-100.00$/);
  assert.equal(store.getManagedCategories('demo').find(c => c.name === 'Market').transactionCount, 1);
  assert.equal(store.deleteCategory('Market', 'Dining', 'demo').reassignedTransactions, 1);
  assert.equal(store.summarizeTransactions('demo', {...range, category: 'Dining'}).totalOutflow, 100);
  const [dining] = store.getCashFlowAndSpending('demo', range).categories;
  assert.equal(dining.amount, 100);
  assert.equal(dining.count, 1);
});

test('unallocated remainder combines with same-category splits and clips revised amounts', async t => {
  const store = await createStore(t);
  purchase(store, 'purchase', -100, { splits: [
    {category: 'Market', amount: 60}, {category: 'Other', amount: 10},
  ] });
  assert.equal(store.summarizeTransactions('demo', {...range, category: 'Other'}).totalOutflow, 40);
  store.db.exec("UPDATE transactions SET amount=-45 WHERE transaction_id='purchase'");
  assert.equal(store.summarizeTransactions('demo', {...range, category: 'Market'}).totalOutflow, 45);
  assert.equal(store.countTransactions('demo', {...range, category: 'Other'}), 0);
});

test('tag filters require exact JSON membership and tolerate malformed legacy rows', async t => {
  const store = await createStore(t);
  purchase(store, 'wanted', -900, { tags: ['Project_A','test%','a"b'] });
  purchase(store, 'other', -100, { tags: ['projectxa','testing'] });
  purchase(store, 'broken', -30, {});
  store.db.exec("UPDATE transactions SET tags='bad' WHERE transaction_id='broken'");
  for (const tag of ['#PROJECT_A','test%','a"b']) {
    assert.equal(store.summarizeTransactions('demo', {...range, tag}).totalOutflow, 900);
  }
});

test('category filters separate case variants in parent, split, zero and bulk selections', async t => {
  const store = await createStore(t);
  purchase(store, 'a', -20, {category: 'Trips'});
  purchase(store, 'b', -80, {category: 'trips'});
  purchase(store, 'zero', 0, {category: 'trips'});
  const filter = {...range, category: 'Trips'};
  assert.equal(store.summarizeTransactions('demo', filter).totalOutflow, 20);
  assert.equal(store.countTransactions('demo', filter), 1);
  purchase(store, 'split', -50, {category: 'trips', splits: [
    {category: 'Trips', amount: 15}, {category: 'trips', amount: 5},
  ]});
  assert.equal(store.summarizeTransactions('demo', filter).totalOutflow, 35);
  assert.equal(store.summarizeTransactions('demo', {...range, category: 'trips'}).totalOutflow, 115);
  assert.equal(store.countTransactions('demo', {...filter, parentCategoryOnly: true}), 1);
});

test('merchant sorting uses the name displayed in the ledger', async t => {
  const store = await createStore(t);
  purchase(store,'a',-10,{});
  purchase(store,'b',-20,{});
  store.db.exec("UPDATE transactions SET merchant_name='Alpha',display_name='Zulu' WHERE transaction_id='a'");
  const order = sortDir => store.queryTransactions('demo',{...range, sortBy:'merchant',sortDir}).map(r => r.transactionId);
  assert.deepEqual(order('asc'), ['b','a']);
  assert.deepEqual(order('desc'), ['a','b']);
});

test('search finds split categories once, treating wildcard characters literally', async t => {
  const store = await createStore(t);
  purchase(store,'a',-50,{splits:[{category:'Project_A%',amount:10},{category:'Project_A%',amount:20}]});
  purchase(store,'b',-25,{splits:[{category:'ProjectXAB',amount:12}]});
  const filter = {...range,search:'project_a%'};
  assert.equal(store.countTransactions('demo',filter),1);
  assert.equal(store.summarizeTransactions('demo',filter).totalOutflow,50);
  assert.equal(store.queryTransactions('demo',filter)[0].transactionId,'a');
});

test('a mixed-mode bulk edit rolls back without modifying either ledger', async t => {
  const store = await createStore(t);
  purchase(store,'demo-row',-25,{});
  const bank = store.upsertManualAccount({name:'Checking',institutionName:'Fixture',type:'depository',subtype:'checking',currentBalance:100});
  store.upsertTransaction({transactionId:'live-row',accountId:bank.accountId,itemId:bank.itemId,
    name:'Shop',merchantName:'Shop',amount:-25,date:'2000-01-15',category:'Other'});
  for (const mode of ['live','demo']) {
    store.setDataMode(mode);
    const ids = mode === 'live' ? ['live-row','demo-row'] : ['demo-row','live-row'];
    assert.throws(() => store.bulkUpdateTransactions({transactionIds:ids,addTag:'mixed',category:'Travel'}), /mode/i);
    for (const id of ids) {
      const row = store.db.prepare('SELECT category,tags FROM transactions WHERE transaction_id=?').get(id);
      assert.equal(row.category,'Other');
      assert.equal(row.tags,null);
    }
  }
});
