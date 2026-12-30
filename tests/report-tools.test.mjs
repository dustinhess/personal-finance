import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, load } from './load.mjs';

async function fixture(t, large = false) {
  const store = await createStore(t);
  const bank = store.upsertManualAccount({name:'Checking', type:'depository', subtype:'checking',
    institutionName:'Fixture', currentBalance:100});
  store.setAutoSyncFrequency('off');
  if (large) {
    store.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1200)
      INSERT INTO transactions(transaction_id,account_id,item_id,date,name,merchant_name,amount,category,tags,note)
      SELECT 'test'||i,?,?,'2025-01-10','Shop','Shop',-1,'Shopping','["tax"]',?||i FROM n`)
      .run(bank.accountId, bank.itemId, '🧩'.repeat(250));
  }
  const dir = join(store.dataDir, 'Downloads');
  mkdirSync(dir);
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({entryPoints:['src/server/index.ts'], bundle:true, platform:'node', format:'esm', outfile});
  const client = new Client({name:'report-test', version:'1'});
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({command:process.execPath, args:[outfile, '--data-dir='+store.dataDir],
    env:{HOME:store.dataDir}}));
  const rawCall = async (name, args) => client.callTool({name, arguments:args});
  const call = async (name, args) => {
    const result = await rawCall(name, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024*1024, name + ' exceeded 1 MiB');
    return result.structuredContent;
  };
  return {call, rawCall, dir, store};
}

const year = {kind:'year', year:2025};
test('large reports retain every tagged row through bounded MCP responses', async t => {
  const {call} = await fixture(t, true);
  const {readReport} = await load('src/ui/readReport.ts');
  const report = await readReport(call, year);
  const tax = report.tags.find(x => x.tag === 'tax');
  assert.equal(tax.transactions.length, 1200);
  assert.equal(tax.outflow, 1200);
  assert.ok(tax.transactions.some(x => x.note === '🧩'.repeat(250)+'1200'));
});

test('large CSV and HTML exports keep full files and bounded receipts', async t => {
  const {call, dir} = await fixture(t, true);
  for (const format of ['csv','html']) {
    const result = await call('app_export_report', {...year, format});
    assert.equal(result.path, join(dir, result.fileName));
    const data = readFileSync(result.path, 'utf8');
    assert.ok(data.includes('🧩'.repeat(250)+'1200'));
    assert.ok(Buffer.byteLength(data) > 1024*1024);
  }
});

test('exporting again preserves the previous report', async t => {
  const {call} = await fixture(t);
  const save = () => call('app_export_report', {...year, format:'csv'});
  const a = await save();
  const original = readFileSync(a.path, 'utf8');
  const b = await save();
  assert.notEqual(a.path, b.path);
  assert.equal(readFileSync(a.path, 'utf8'), original);
  assert.equal(readFileSync(b.path, 'utf8'), original);
});

test('exports fall back to the report folder when Downloads is read-only', async t => {
  if (process.getuid?.() === 0) return t.skip('Root can write to a read-only Downloads folder.');
  const {call, dir, store} = await fixture(t);
  chmodSync(dir, 0o500);
  try {
    const result = await call('app_export_report', {...year, format:'csv'});
    assert.equal(result.path, join(store.dataDir, 'reports', result.fileName));
    assert.match(readFileSync(result.path, 'utf8'), /Year-end summary,2025/);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('a report request from a stale Demo view cannot read or export Live data', async t => {
  const {rawCall, call, dir} = await fixture(t);
  for (const tool of ['app_get_report', 'app_export_report']) {
    const options = tool === 'app_export_report' ? {format:'csv'} : {};
    const result = await rawCall(tool, {...year, ...options, expectedMode:'demo'});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /mode changed/i);
  }
  assert.deepEqual(readdirSync(dir), []);
  assert.ok((await call('app_export_report', {...year, format:'csv', expectedMode:'live'})).path);
});

test('app_export_report with allowDiskSave: false renders inline and writes nothing to disk', async t => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { registerReportTools } = await load('src/server/reportTools.ts');
  const store = await createStore(t);
  const server = new McpServer({ name: 'test', version: '1' });
  registerReportTools(server, store, { allowDiskSave: false });
  const client = new Client({ name: 'test-client', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(() => Promise.allSettled([client.close(), server.close()]));

  const res = await client.callTool({ name: 'app_export_report', arguments: { ...year, format: 'csv' } });
  assert.ok(!res.isError, res.content?.[0]?.text);
  assert.equal(res.structuredContent.path, null);
  assert.match(res.structuredContent.content, /Year-end summary,2025/);
  assert.ok(!readdirSync(store.dataDir).includes('reports'));
});
