import assert from 'node:assert/strict';
import test from 'node:test';
import { createStore, load } from './load.mjs';

const { buildMonthlyReport, reportToHtml } = await load('src/server/reports.ts');
const { shiftMonth } = await load('src/server/budgets.ts');
const { DebugLog } = await load('src/server/debugLog.ts');
const { registerDebugLogTools } = await load('src/server/debugLogTools.ts');

test('a regex that backtracks without end is interrupted and reported', async t => {
  const store = await createStore(t);
  store.setDataMode('live');
  const { accountId, itemId } = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 10, type: 'depository', subtype: 'checking',
  });
  for (let i = 0; i < 50; i++) {
    store.upsertTransaction({ transactionId: `t${i}`, accountId, itemId, name: 'a'.repeat(200), merchantName: 'Shop', category: 'Other', date: '2026-01-05', amount: -1 });
  }
  const draft = matchText => ({
    enabled: true, name: null, matchText, matchMode: 'regex', minAmount: null, maxAmount: null,
    direction: 'any', accountId: null, setCategory: null, addTags: [], setExclude: true, setDisplayName: null,
  });
  for (const pattern of ['.{0,99}'.repeat(30) + '~', '(a|a)'.repeat(40) + '~']) {
    const start = performance.now();
    assert.throws(() => store.patternRules.preview(0, draft(pattern)), /too slow/);
    assert.ok(performance.now() - start < 3000);
  }
  assert.equal(store.patternRules.preview(0, draft('(shop|store) a+')).changed, 50);
});

test('month arithmetic keeps early years, and reports for them stay cheap', async t => {
  assert.equal(shiftMonth('0099-05', -12), '0098-05');
  const store = await createStore(t);
  const start = performance.now();
  try { buildMonthlyReport(store, 'demo', '0099-05'); } catch { /* refusing is fine too */ }
  assert.ok(performance.now() - start < 2000);
});

test('the debug log bounds key names and the size of each entry', async t => {
  const store = await createStore(t);
  const log = new DebugLog(store.dataDir, false);
  log.record('warn', 'tool', 'rejected', { ['k'.repeat(1_000_000)]: 1 });
  log.record('warn', 'tool', 'rejected', Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, 'x '.repeat(900)])));
  const { entries } = log.query();
  assert.ok(entries.every(entry => JSON.stringify(entry).length < 17_000));
});

test('HTTP debug log tools omit host paths, render inline without disk writes, and clear exports dir', async t => {
  const { existsSync, mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

  const store = await createStore(t);
  const log = new DebugLog(store.dataDir, true);
  log.record('warn', 'system', 'sample warning entry');

  const server = new McpServer({ name: 'dbg-http', version: '1' });
  registerDebugLogTools(server, store, log, { allowDiskSave: false });
  const client = new Client({ name: 'dbg-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(() => Promise.allSettled([client.close(), server.close()]));

  const statusRes = await client.callTool({ name: 'app_get_debug_logs', arguments: {} });
  assert.equal('logFile' in statusRes.structuredContent, false);

  const exportRes = await client.callTool({ name: 'app_export_debug_logs', arguments: { format: 'jsonl' } });
  assert.equal(exportRes.structuredContent.path, null);
  assert.match(exportRes.structuredContent.content, /sample warning entry/);
  assert.equal(existsSync(join(store.dataDir, 'logs', 'exports')), false);

  // Local exports directory is removed when logs are cleared.
  const exportsDir = join(store.dataDir, 'logs', 'exports');
  mkdirSync(exportsDir, { recursive: true });
  writeFileSync(join(exportsDir, 'old.txt'), 'old');
  assert.equal(readdirSync(exportsDir).length, 1);
  log.clear();
  assert.equal(existsSync(exportsDir), false);
});

test('standalone HTML report export includes a strict Content-Security-Policy meta tag', async t => {
  const store = await createStore(t);
  const html = reportToHtml(buildMonthlyReport(store, 'demo'));
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
});
