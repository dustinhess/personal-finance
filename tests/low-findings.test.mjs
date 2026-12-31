import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSync } from 'esbuild';
import { approvingClient, createStore, load } from './load.mjs';

const { startHttpServer } = await load('src/server/httpServer.ts');
const { createMcpKey } = await load('src/server/mcpKeys.ts');
const { DebugLog, formatEntriesAsText } = await load('src/server/debugLog.ts');
const { csvCell } = await load('src/csv.ts');
const { parseBankStatement } = await load('src/server/providers/importer.ts');
const { pdfLinesToCsv } = await load('src/server/providers/pdfStatement.ts');
const { createRefreshGate } = await load('src/server/providers/quotes.ts');

const root = resolve(import.meta.dirname, '..');

async function server(t) {
  const store = await createStore(t);
  const calls = [];
  const started = await startHttpServer({
    store,
    createMcpServer: () => {
      const mcp = new McpServer({ name: 'low', version: '1' });
      mcp.registerTool('app_set_budget', { description: 'Mutating test tool' }, async () => {
        calls.push('app_set_budget');
        return { content: [{ type: 'text', text: 'mutated' }] };
      });
      return mcp;
    },
    appHtmlPath: join(root, 'dist/app.html'), assetsDir: join(root, 'assets'), host: '127.0.0.1', port: 0,
    authConfig: { rpId: 'localhost', origin: 'http://localhost:3847', sessionSecret: randomBytes(32).toString('hex'), sessionDays: 30 },
    logStartup: () => {},
  });
  t.after(() => started.close());
  store.saveWebAuthnCredential({ credentialId: 'owner', label: 'Owner', counter: 0, publicKey: 'test', transports: [], role: 'owner' });
  const auth = started.webAuth;
  const cookie = () => `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const post = (path, body, headers) => fetch(`http://127.0.0.1:${started.port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: started.origin, ...headers }, body,
  });
  return { store, started, auth, cookie, post, calls };
}

/** Sends the headers, runs `meanwhile`, then sends the body. */
function slowPost(started, path, headers, body, meanwhile) {
  return new Promise((done, fail) => {
    const req = request({
      host: '127.0.0.1', port: started.port, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.origin, 'Content-Length': Buffer.byteLength(body), ...headers },
    }, res => { res.resume(); res.on('end', () => done(res.statusCode)); });
    req.on('error', fail);
    req.flushHeaders();
    setTimeout(async () => { await meanwhile(); req.end(body); }, 200);
  });
}

test('access revoked while a request body uploads is not honored', async t => {
  const { store, started, auth, cookie, calls } = await server(t);
  for (const [path, body] of [
    ['/auth/invites', JSON.stringify({ role: 'owner' })],
    ['/api/tool', JSON.stringify({ name: 'app_set_budget' })],
  ]) {
    const value = cookie();
    const status = await slowPost(started, path, { Cookie: value }, body,
      () => auth.revokeSession({ headers: { cookie: value } }));
    assert.ok(status === 401 || status === 403, `${path} answered ${status}`);
  }
  const { key, keyId } = createMcpKey(store, 'Slow', 'readwrite');
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'app_set_budget', arguments: {} } });
  const status = await slowPost(started, '/mcp', { Authorization: `Bearer ${key}`, Accept: 'application/json, text/event-stream' }, rpc,
    () => store.deleteMcpKey(keyId));
  assert.equal(status, 401);
  assert.deepEqual(calls, []);
});

test('a JSON body that is not an object is a bad request, not a logged server error', async t => {
  const { post } = await server(t);
  const logged = t.mock.method(console, 'error', () => {});
  for (const body of ['null', '1', '"x"']) assert.equal((await post('/auth/logout', body)).status, 400);
  assert.equal(logged.mock.callCount(), 0);
});

test('whoever redeems an invite cannot rename it', async t => {
  const { auth, post } = await server(t);
  const link = new URL(auth.createInvite('Accountant', 'readonly').url);
  const inviteToken = new URLSearchParams(link.hash.slice(1)).get('enroll');
  const res = await post('/auth/register/options', JSON.stringify({ inviteToken, label: 'Spouse phone' }));
  assert.equal((await res.json()).label, 'Accountant');
});

test('renewal never carries a session past its absolute lifetime', async t => {
  const { auth } = await server(t);
  const day = 86_400_000;
  const signedIn = Date.now() - 89 * day;
  const token = auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner', origIat: signedIn });
  assert.equal(auth.verifySessionToken(token).exp, signedIn + 90 * day);
  assert.equal(auth.verifySessionToken(token, signedIn + 90 * day + 1), null);
});

test('one session holds one pending unlock check, so it cannot crowd out others', async t => {
  const { auth } = await server(t);
  const begin = sid => auth.beginStepUp({ credentialId: 'owner', sid }, 'unlock');
  const other = await begin('other');
  const first = await begin('flood');
  for (let i = 0; i < 600; i++) await begin('flood');
  assert.ok(auth.challenges.has(other.challengeId));
  assert.ok(!auth.challenges.has(first.challengeId));
});

test('statement parsing stays linear on very long lines', () => {
  let start = performance.now();
  try { parseBankStatement('1/1/20,'.repeat(100_000), 'a'); } catch { /* refusing is fine */ }
  assert.ok(performance.now() - start < 3000);
  start = performance.now();
  pdfLinesToCsv(['01/02 Shop ' + '1.00 '.repeat(100_000)]);
  assert.ok(performance.now() - start < 3000);
});

test('forced refreshes run one at a time and do not refetch a fresh symbol', async () => {
  const gate = createRefreshGate(60_000);
  const fetched = [];
  const refresh = () => gate.run(async () => {
    const due = ['SPY'].filter(gate.due);
    await new Promise(done => setImmediate(done));
    fetched.push(...due);
    gate.fetched(due);
  });
  await Promise.all([refresh(), refresh(), refresh()]);
  assert.deepEqual(fetched, ['SPY']);
});

test('a quote cannot hide a formula from the CSV guard', () => {
  assert.equal(csvCell('A;"=1+1;'), '"A;""\'=1+1;"');
  assert.match(csvCell('\t=1'), /^'\t'=1$/);
});

test('text in a log message cannot pose as another entry', async t => {
  const store = await createStore(t);
  const log = new DebugLog(store.dataDir, false);
  log.record('warn', 'tool', 'x\n2026-01-01T00:00:00.000Z INFO  [sync] forged\u001b[2J rejected');
  const text = formatEntriesAsText(log.query().entries);
  assert.ok(!/^2026-01-01/m.test(text));
  assert.ok(!text.includes('\u001b'));
});

test('line breaks in a tag or category cannot push details out of the approval prompt', async t => {
  const prompts = [];
  const client = approvingClient('low-findings', params => { prompts.push(params.message); return { action: 'decline' }; });
  const store = await createStore(t);
  store.setAutoSyncFrequency('off');
  store.setDataMode('live');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir] }));
  const { accountId, itemId } = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 10, type: 'depository', subtype: 'checking',
  });
  store.upsertTransaction({ transactionId: 't1', accountId, itemId, name: 'Shop', merchantName: 'Shop', category: 'Other', date: new Date().toISOString().slice(0, 10), amount: -5 });
  const odd = 'a' + '\n'.repeat(38) + 'b';
  for (const [tool, args] of [
    ['tag_transactions', { transactionIds: ['t1'], addTag: odd }],
    ['categorize_transactions', { transactionIds: ['t1'], newCategory: odd }],
  ]) {
    const preview = await client.callTool({ name: tool, arguments: args });
    await client.callTool({ name: tool, arguments: { ...args, confirm: true, previewId: preview.structuredContent.previewId } });
  }
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) assert.ok(prompt.split('\n').length < 12, prompt);
});
