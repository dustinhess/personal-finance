import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createStore, load } from './load.mjs';

const { DebugLog, installToolCallLogging } = await load('src/server/debugLog.ts');
const { orderTransactionRanges } = await load('src/server/store.ts');

for (const [label, options] of [['lazy tool handlers', undefined], ['a declared tools capability, like the app server', { capabilities: { tools: {} } }]])
test(`debug log records tool calls the SDK rejects before the tool runs (${label})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-dbg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new DebugLog(dir, false);
  const server = new McpServer({ name: 'fixture', version: '1' }, options);
  installToolCallLogging(server, log);
  server.registerTool('echo', { inputSchema: { n: z.number() } }, async ({ n }) =>
    n < 0 ? { isError: true, content: [{ type: 'text', text: 'negative' }] } : { content: [{ type: 'text', text: String(n) }] });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'c', version: '1' });
  await client.connect(b);
  t.after(() => client.close());

  await client.callTool({ name: 'echo', arguments: { n: 'not a number' } });
  await client.callTool({ name: 'nope', arguments: {} });
  await client.callTool({ name: 'echo', arguments: { n: -1 } });
  await client.callTool({ name: 'echo', arguments: { n: 1 } });

  const { entries } = log.query({});
  const messages = entries.map(e => e.message).reverse();
  // Logging is off, so only the three failures are kept, each exactly once.
  assert.deepEqual(messages, ['echo rejected before running', 'nope rejected before running', 'echo returned an error']);
  assert.match(entries.at(-1).details.error, /Invalid arguments/);
  assert.equal(entries.every(e => e.level === 'warn'), true);
});

test('reversed date and amount ranges still find the transactions in range', async t => {
  assert.deepEqual(orderTransactionRanges({ startDate: '2026-12-10', endDate: '2026-11-01', minAmount: 50, maxAmount: 5 }),
    { startDate: '2026-11-01', endDate: '2026-12-10', minAmount: 5, maxAmount: 50 });
  assert.deepEqual(orderTransactionRanges({ startDate: '2026-11-01' }), { startDate: '2026-11-01' });

  const store = await createStore(t);
  store.setDataMode('demo');
  const day = n => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString('en-CA'); };
  const [from, to] = [day(45), day(5)];
  const ordered = store.queryTransactions('demo', { startDate: from, endDate: to, limit: 500 });
  assert.ok(ordered.length > 0);
  const reversed = store.queryTransactions('demo', orderTransactionRanges({ startDate: to, endDate: from, limit: 500 }));
  assert.equal(reversed.length, ordered.length);
});

test('manual bills need a real due date and categories stay within 60 characters', async t => {
  const store = await createStore(t);
  const bill = { name: 'Gym', category: 'Health & Fitness', cadence: 'monthly', amount: 30, nextDueDate: '2026-03-15' };
  for (const nextDueDate of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-3-5'])
    assert.throws(() => store.upsertManualBill({ ...bill, nextDueDate }), /real date/);
  assert.ok(store.upsertManualBill(bill));
  const long = 'x'.repeat(61);
  assert.throws(() => store.upsertManualBill({ ...bill, category: long }), /60 characters/);
  assert.throws(() => store.setCategoryBudget(long, 50), /60 characters/);
  const account = store.upsertManualAccount({ name: 'Checking', type: 'depository', subtype: 'checking', institutionName: 'Fixture', currentBalance: 10 });
  store.upsertTransaction({ transactionId: 'tx', accountId: account.accountId, itemId: account.itemId, name: 'Shop', merchantName: 'Shop', amount: -5, category: 'Other', date: '2026-03-01' });
  assert.throws(() => store.updateTransactionMeta({ transactionId: 'tx', category: long }), /60 characters/);
  assert.throws(() => store.updateTransactionMeta({ transactionId: 'tx', splits: [{ category: long, amount: 1 }] }), /60 characters/);
  assert.throws(() => store.bulkUpdateTransactions({ transactionIds: ['tx'], category: long }), /60 characters/);
  assert.equal(store.queryTransactions('live', {})[0].category, 'Other');
});
