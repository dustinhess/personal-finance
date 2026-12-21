import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

async function fixture(t) {
  const store = await createStore(t);
  const {accountId, itemId} = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 100, type: 'depository', subtype: 'checking',
  });
  const put = (transactionId, category = 'Other') => store.upsertTransaction({
    accountId, itemId, transactionId, category, date: '2026-01-10', name: 'Vet', merchantName: 'Vet', amount: -50,
  });
  const row = id => store.db.prepare('SELECT category, tags FROM transactions WHERE transaction_id = ?').get(id);
  return {store, accountId, itemId, put, row};
}

test('deletion targets the exact category across transactions, splits, rules and budgets', async t => {
  const {store, put, row} = await fixture(t);
  for (const name of ['Trips', 'trips']) {
    store.addCategory(name, 'live');
    store.setCategoryBudget(name, 100, 'live');
    store.saveMerchantCategoryRule(name + ' ' + (name === 'Trips' ? 'A' : 'B'), name, false, 'live');
    put(name, name);
    store.updateTransactionMeta({transactionId: name, splits: [{category: name, amount: 10}]});
  }
  assert.equal(store.deleteCategory('trips', 'Other', 'live').reassignedTransactions, 1);
  assert.equal(row('Trips').category, 'Trips');
  assert.equal(row('trips').category, 'Other');
  assert.equal(store.summarizeTransactions('live', {category: 'Trips'}).totalOutflow, 50);
  assert.deepEqual(store.getBudgets('live').map(b => b.category), ['Trips']);
  assert.deepEqual(store.getMerchantCategoryRules('live').map(r => r.category).sort(), ['Other','Trips']);
});

test('deletion redirects cached pattern rules and preserves other modes and actions', async t => {
  const {store, put, row} = await fixture(t);
  const rule = {enabled:true, name:'Vet', matchText:'Vet', matchMode:'contains', minAmount:null,
    maxAmount:null, direction:'any', accountId:null, setCategory:'Pets', addTags:['pet'], setExclude:false, setDisplayName:null};
  for (const mode of [0,1]) store.patternRules.saveRule(mode, rule);
  put('before');
  assert.equal(row('before').category, 'Pets');
  store.deleteCategory('Pets', 'Health & Fitness', 'live');
  put('after');
  store.patternRules.applyAll(0);
  assert.equal(row('after').category, 'Health & Fitness');
  assert.equal(row('after').tags, '["pet"]');
  assert.equal(store.patternRules.listRules(0)[0].setCategory, 'Health & Fitness');
  assert.equal(store.patternRules.listRules(1)[0].setCategory, 'Pets');
});

test('CSV categories respect deleted built-in and custom names until explicitly restored', async t => {
  const {store, accountId, itemId, row} = await fixture(t);
  const {parseBankStatement} = await load('src/server/providers/importer.ts');
  store.addCategory('Pets', 'live');
  for (const name of ['Dining', 'Pets']) {
    store.deleteCategory(name, 'Other', 'live');
    for (const day of ['01', '02']) {
      if (day === '02') store.addCategory(name, 'live');
      const [txn] = parseBankStatement(`Date,Description,Amount,Category\n2026-01-${day},Shop ${name},-50,${name}`, accountId).transactions;
      store.upsertTransaction({...txn, accountId, itemId, categoryOverridden:txn.categoryFromSource});
      assert.equal(row(txn.transactionId).category, day === '01' ? 'Other' : name);
      assert.equal(store.getAvailableCategories('live').includes(name), day === '02');
    }
  }
});

test('bulk tags report capacity skips, ignore duplicates and count mixed edits once', async t => {
  const {store, put, row} = await fixture(t);
  put('full');
  put('empty');
  const tags = Array.from({length:12}, (_, i) => 'tag' + i);
  store.updateTransactionMeta({transactionId:'full', tags});
  const edit = {transactionIds:['full','empty','empty'], addTag:'#Trip'};
  assert.deepEqual(store.bulkUpdateTransactions(edit), {updated:1, tagLimitSkipped:1});
  assert.deepEqual(store.bulkUpdateTransactions(edit), {updated:0, tagLimitSkipped:1});
  assert.deepEqual(store.bulkUpdateTransactions({...edit, category:'Travel'}), {updated:2, tagLimitSkipped:1});
  assert.deepEqual(JSON.parse(row('full').tags), tags);
  assert.equal(row('empty').tags, '["trip"]');
  assert.deepEqual(store.bulkUpdateTransactions({...edit, removeTag:'tag0'}), {updated:1, tagLimitSkipped:0});
  assert.deepEqual(JSON.parse(row('full').tags), [...tags.slice(1), 'trip']);
});

test('dashboard and store agree on protected categories', async t => {
  const {store} = await fixture(t);
  const {canDeleteCategory} = await load('src/categories.ts');
  for (const name of ['Income', 'Transfer', 'Other', ' income ']) {
    assert.equal(canDeleteCategory(name), false);
    assert.throws(() => store.deleteCategory(name, 'Other', 'live'), /cannot be deleted/);
  }
  assert.equal(canDeleteCategory('Dining'), true);
});
