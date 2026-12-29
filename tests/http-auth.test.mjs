import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createStore, load } from './load.mjs';

const { startHttpServer } = await load('src/server/httpServer.ts');
const { forwardJsonRpcLine, extractJsonRpcMessages } = await load('src/server/remoteProxy.ts');
const { WebAuthManager } = await load('src/server/webAuth.ts');

const root = resolve(import.meta.dirname, '..');

function makeTestMcpServer(store) {
  const server = new McpServer({ name: 'pf-http-test', version: '1.0.0' });
  server.registerTool('ping_test', { description: 'Returns pong' }, async () => ({
    content: [{ type: 'text', text: `mode:${store.getDataMode()}` }],
    structuredContent: { ok: true, mode: store.getDataMode() },
  }));
  return server;
}

test('HTTP server enforces auth, CSRF, first-run passkey lock, and MCP bearer token', async (t) => {
  const store = await createStore(t);
  const bootstrapToken = randomBytes(16).toString('hex');
  const mcpToken = randomBytes(16).toString('hex');
  const sessionSecret = randomBytes(32).toString('hex');

  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '127.0.0.1',
    port: 0,
    mcpToken,
    authConfig: {
      rpId: 'localhost',
      origin: 'http://localhost:3847',
      sessionSecret,
      bootstrapToken,
      sessionDays: 90,
    },
    logStartup: () => {},
  });
  t.after(() => started.close());

  const base = `http://127.0.0.1:${started.port}`;
  const origin = started.origin;

  // Health & static PWA assets are public.
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);

  const manifest = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  const manifestJson = await manifest.json();
  assert.equal(manifestJson.display, 'standalone');

  for (const asset of ['/icon.svg', '/apple-touch-icon.png', '/icon-512.png']) {
    const res = await fetch(`${base}${asset}`);
    assert.equal(res.status, 200, asset);
  }

  // Protected routes reject unauthenticated requests.
  assert.equal((await fetch(`${base}/app`)).status, 401);
  assert.equal(
    (
      await fetch(`${base}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ name: 'ping_test' }),
      })
    ).status,
    401,
  );

  // CSRF check rejects missing or mismatched Origin.
  assert.equal(
    (
      await fetch(`${base}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ping_test' }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${base}/auth/login/options`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.org' },
        body: '{}',
      })
    ).status,
    403,
  );

  // Initial status shows setup mode.
  const status0 = await (await fetch(`${base}/auth/status`)).json();
  assert.equal(status0.authenticated, false);
  assert.equal(status0.needsSetup, true);
  assert.equal(status0.hasPasskeys, false);

  // Registration requires the one-time setup token when zero passkeys exist.
  const badReg = await fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ setupToken: 'wrong-token', label: 'Phone' }),
  });
  assert.equal(badReg.status, 403);

  const okReg = await fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ setupToken: bootstrapToken, label: 'Bitwarden' }),
  });
  assert.equal(okReg.status, 200);
  const regPayload = await okReg.json();
  assert.ok(regPayload.challengeId);
  assert.equal(regPayload.options.rp.id, 'localhost');
  assert.equal(regPayload.options.authenticatorSelection.residentKey, 'required');
  assert.equal(regPayload.options.authenticatorSelection.authenticatorAttachment, undefined);

  // Once a passkey is stored, public registration locks permanently even with the setup token.
  store.saveWebAuthnCredential({
    credentialId: 'cred-1',
    publicKey: Buffer.from('placeholder-key').toString('base64url'),
    counter: 0,
    transports: ['internal', 'hybrid'],
    label: 'Bitwarden',
  });
  const lockedReg = await fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ setupToken: bootstrapToken, label: 'Attacker' }),
  });
  assert.equal(lockedReg.status, 403);

  const status1 = await (await fetch(`${base}/auth/status`)).json();
  assert.equal(status1.needsSetup, false);
  assert.equal(status1.hasPasskeys, true);
  assert.equal(status1.passkeys, undefined);

  // Valid signed session cookie grants access to /app, /api/tool, and adding another passkey.
  const cookieValue = started.webAuth.signSessionCookie();
  const cookieHeader = `pf_session=${encodeURIComponent(cookieValue)}`;

  const appRes = await fetch(`${base}/app`, { headers: { Cookie: cookieHeader } });
  assert.equal(appRes.status, 200);
  assert.match(await appRes.text(), /<!doctype html>/i);

  const toolRes = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieHeader },
    body: JSON.stringify({ name: 'ping_test', arguments: {} }),
  });
  assert.equal(toolRes.status, 200);
  const toolJson = await toolRes.json();
  assert.equal(toolJson.structuredContent.ok, true);

  // Cannot delete the last remaining passkey.
  const delLast = await fetch(`${base}/auth/passkeys/cred-1`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookieHeader },
  });
  assert.equal(delLast.status, 400);

  // Adding a second passkey allows deleting one.
  store.saveWebAuthnCredential({
    credentialId: 'cred-2',
    publicKey: Buffer.from('placeholder-key-2').toString('base64url'),
    counter: 0,
    transports: ['hybrid'],
    label: 'Backup',
  });
  const delSecond = await fetch(`${base}/auth/passkeys/cred-2`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookieHeader },
  });
  assert.equal(delSecond.status, 200);

  // Authenticated user can bump session epoch via logout { all: true }.
  const logoutAll = await fetch(`${base}/auth/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieHeader },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(logoutAll.status, 200);
  const afterRevoke = await fetch(`${base}/app`, { headers: { Cookie: cookieHeader } });
  assert.equal(afterRevoke.status, 401);

  // /mcp requires bearer token.
  assert.equal(
    (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer wrong',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
    ).status,
    401,
  );

  // remoteProxy forwards JSON-RPC round-trips cleanly to /mcp.
  const proxyCfg = { url: `${base}/mcp`, token: mcpToken };
  const initLines = await forwardJsonRpcLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'proxy-test', version: '1' },
      },
    }),
    proxyCfg,
  );
  assert.equal(initLines.length, 1);
  assert.equal(JSON.parse(initLines[0]).result.serverInfo.name, 'pf-http-test');

  const callLines = await forwardJsonRpcLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping_test', arguments: {} },
    }),
    proxyCfg,
  );
  assert.equal(callLines.length, 1);
  assert.equal(JSON.parse(callLines[0]).result.structuredContent.ok, true);
});

test('WebAuthManager expires old sessions and remoteProxy parses SSE', async (t) => {
  const store = await createStore(t);
  const auth = new WebAuthManager(
    store,
    { rpId: 'finance.example.org', origin: 'https://finance.example.org', sessionDays: 1 },
    () => {},
  );
  assert.equal(auth.secureCookie, true);
  const token = auth.signSessionCookie(1_000_000);
  assert.ok(auth.verifySessionToken(token, 1_000_000 + 60_000));
  assert.equal(auth.verifySessionToken(token, 1_000_000 + 86_400_001), null);
  assert.match(auth.formatSessionSetCookie(token), /; Secure$/);

  const sseMsgs = extractJsonRpcMessages(
    'text/event-stream; charset=utf-8',
    'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n',
  );
  assert.deepEqual(sseMsgs, ['{"jsonrpc":"2.0","id":1,"result":{"ok":true}}']);
});
