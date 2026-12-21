import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from './load.mjs';

test('quick manual balance update keeps fields and updates snapshot and net worth', async t => {
  const store = await createStore(t);
  const acc = store.upsertManualAccount({
    name: 'HSA', type: 'investment', subtype: 'hsa', institutionName: 'Test', currentBalance: 100,
  });
  const updated = store.updateManualBalance(acc.accountId, 250.5);
  assert.equal(updated.currentBalance, 250.5);
  assert.equal(updated.name, 'HSA');
  assert.equal(updated.subtype, 'hsa');
  assert.equal(updated.type, 'investment');
  const history = store.getNetWorthHistory('live');
  assert.equal(history.at(-1).netWorth, 250.5);
  assert.throws(() => store.updateManualBalance('nope', 5), /manual account/);
  assert.throws(() => store.updateManualBalance(acc.accountId, NaN), /valid/);
});
