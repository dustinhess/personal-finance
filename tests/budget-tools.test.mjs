import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { createStore } from './load.mjs';

async function fixture(t) {
  const store = await createStore(t);
  store.setAutoSyncFrequency('off');
  store.setDataMode('live');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'budget-regression', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir],
  }));
  async function call(args) {
    const result = await client.callTool({name: args ? 'set_budget' : 'get_budget_status', arguments: args ?? {}});
    assert.ok(!result.isError, result.content[0].text);
    return {text: result.content[0].text, ...result.structuredContent};
  }
  return {store, call};
}

test('budget changes and removal preserve exact case, rejecting ambiguous requests', async t => {
  const {store, call} = await fixture(t);
  store.setCategoryBudget('Trips', 120);
  store.setCategoryBudget('trips', 200, 'live', {period:'annual'});
  const remove = {category:'Trips', remove:true};
  assert.equal((await call(remove)).budget.category, 'Trips');
  assert.equal((await call({...remove, category:'TRIPS', confirm:true})).ok, false);
  assert.equal(store.getBudgets().length, 2);
  const changed = await call({category:'trips', monthlyLimit:30, confirm:true});
  assert.equal(changed.budget.annualLimit, 360);
  assert.equal((await call({...remove, confirm:true})).removed.category, 'Trips');
  assert.deepEqual(store.getBudgets().map(b => b.category), ['trips']);
  assert.equal((await call({...remove, category:'TRIPS'})).ok, false);
  store.setCategoryBudget('Dining', 75);
  assert.equal((await call({...remove, category:'DINING'})).budget.category, 'Dining');
});

test('assistant labels annual limits, spending and pacing separately from monthly totals', async t => {
  const {store, call} = await fixture(t);
  const {accountId, itemId} = store.upsertManualAccount({
    name:'Checking', institutionName:'Fixture', currentBalance:1000, type:'depository', subtype:'checking',
  });
  store.upsertTransaction({
    transactionId:'premium', accountId, itemId, name:'Policy', merchantName:'Policy',
    category:'Insurance', date:`${new Date().getFullYear()}-01-01`, amount:-240,
  });
  store.setCategoryBudget('Insurance', 1200, 'live', {period:'annual'});
  store.setCategoryBudget('Dining', 50);
  const args = {category:'Insurance', monthlyLimit:110};
  assert.match((await call(args)).text, /1,320\.00\/year/);
  const result = await call({...args, confirm:true});
  assert.equal(result.budget.annualLimit, 1320);
  assert.match(result.text, /year so far/i);
  assert.match(result.text, /\$240\.00 spent/);
  assert.doesNotMatch(result.text, /month elapsed/);
  const status = await call();
  assert.equal(status.totalLimit, 50);
  assert.equal(status.annualTotalLimit, 1320);
  assert.equal(status.annualTotalSpent, 240);
  assert.equal(status.totalSpent, 0);
  assert.equal(status.pacingPct, status.budgets.find(b => b.category === 'Dining').pacingPct);
  assert.match((await call({category:'Insurance', remove:true})).text, /1,320\.00\/year/);
});
