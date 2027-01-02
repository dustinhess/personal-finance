import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createStore, load } from './load.mjs';

const { createMcpKey } = await load('src/server/mcpKeys.ts');
const { buildCsp, startHttpServer } = await load('src/server/httpServer.ts');
const { forwardJsonRpcLine, extractJsonRpcMessages, MAX_PROXY_MESSAGE_BYTES } = await load('src/server/remoteProxy.ts');
const { WebAuthManager, resolveWebAuthConfig, hashInviteToken, MAX_PENDING_CHALLENGES } = await load('src/server/webAuth.ts');

function inviteSecret(url) {
  const link = new URL(url);
  assert.equal(link.search, '');
  return new URLSearchParams(link.hash.slice(1)).get('enroll');
}

const root = resolve(import.meta.dirname, '..');

function makeTestMcpServer(store) {
  const server = new McpServer({ name: 'pf-http-test', version: '1.0.0' });
  server.registerTool('get_accounts_overview', { description: 'Read-only test tool' }, async () => ({
    content: [{ type: 'text', text: `mode:${store.getDataMode()}` }],
    structuredContent: { ok: true, mode: store.getDataMode() },
  }));
  server.registerTool('app_set_budget', { description: 'Mutating test tool' }, async () => ({
    content: [{ type: 'text', text: 'mutated' }],
    structuredContent: { ok: true, mutated: true },
  }));
  return server;
}

test('HTTP server enforces auth, CSRF, first-run lock, roles, invites, and MCP bearer token', async (t) => {
  const store = await createStore(t);
  let { key: mcpToken, keyId } = createMcpKey(store, 'Journey', 'readonly');
  const sessionSecret = randomBytes(32).toString('hex');

  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '127.0.0.1',
    port: 0,
    authConfig: {
      rpId: 'localhost',
      origin: 'http://localhost:3847',
      sessionSecret,
      sessionDays: 90,
    },
    logStartup: () => {},
  });
  t.after(() => started.close());

  const base = `http://127.0.0.1:${started.port}`;
  const origin = started.origin;

  // Health & static PWA assets are public.
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.equal(manifest.display, 'standalone');
  for (const asset of ['/icon.svg', '/apple-touch-icon.png', '/icon-512.png']) {
    assert.equal((await fetch(`${base}${asset}`)).status, 200, asset);
  }

  // Protected routes reject unauthenticated requests.
  assert.equal((await fetch(`${base}/app`)).status, 401);
  assert.equal(
    (
      await fetch(`${base}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ name: 'get_accounts_overview' }),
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
        body: JSON.stringify({ name: 'get_accounts_overview' }),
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

  // First-run registration opens directly with zero passkeys (no setup token required).
  const okReg = await fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ label: 'Primary Passkey' }),
  });
  assert.equal(okReg.status, 200);
  const regPayload = await okReg.json();
  assert.ok(regPayload.challengeId);
  assert.equal(regPayload.options.rp.id, 'localhost');
  assert.equal(regPayload.options.authenticatorSelection.residentKey, 'required');
  assert.equal(regPayload.options.authenticatorSelection.authenticatorAttachment, undefined);

  // Atomic first-run save succeeds once, then refuses any second attempt.
  const firstSaved = store.saveFirstWebAuthnCredentialIfEmpty({
    credentialId: 'owner-1',
    publicKey: Buffer.from('placeholder-key').toString('base64url'),
    counter: 0,
    transports: ['internal', 'hybrid'],
    label: 'Owner Passkey',
  });
  assert.equal(firstSaved, true);
  const secondSaved = store.saveFirstWebAuthnCredentialIfEmpty({
    credentialId: 'owner-race',
    publicKey: Buffer.from('attacker-key').toString('base64url'),
    counter: 0,
    transports: ['hybrid'],
    label: 'Attacker',
  });
  assert.equal(secondSaved, false);

  // Once a passkey exists, unauthenticated registration is permanently locked.
  assert.equal(
    (
      await fetch(`${base}/auth/register/options`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ label: 'Attacker' }),
      })
    ).status,
    403,
  );

  // Owner cookie can access /app, mutating tools, and create one-time invite links.
  const ownerCookie = `pf_session=${encodeURIComponent(
    started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner-1', role: 'owner' }),
  )}`;

  assert.equal((await fetch(`${base}/app`, { headers: { Cookie: ownerCookie } })).status, 200);
  const ownerMut = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ name: 'app_set_budget', arguments: {} }),
  });
  assert.equal(ownerMut.status, 200);
  assert.equal((await ownerMut.json()).structuredContent.mutated, true);

  // Create a one-time read-only invite link (token stored hashed, never plaintext).
  const createInviteRes = await fetch(`${base}/auth/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ label: 'Viewer Phone', role: 'readonly', expiresHours: 24 }),
  });
  assert.equal(createInviteRes.status, 200);
  const invite = await createInviteRes.json();
  assert.equal(invite.role, 'readonly');
  const rawToken = inviteSecret(invite.url);
  assert.ok(rawToken);
  const storedRow = store.getWebAuthnInviteByHash(hashInviteToken(rawToken));
  assert.ok(storedRow);
  assert.notEqual(storedRow.tokenHash, rawToken);

  // Public inspection succeeds and reports bound label & role.
  const inspectRes = await fetch(`${base}/auth/invites/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(inspectRes.status, 200);
  const inspectJson = await inspectRes.json();
  assert.equal(inspectJson.valid, true);
  assert.equal(inspectJson.role, 'readonly');
  assert.equal(inspectJson.label, 'Viewer Phone');

  // Unauthenticated visitor with valid inviteToken can start registration with bound readonly role.
  const inviteRegRes = await fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ inviteToken: rawToken, role: 'owner' }), // role override ignored for invite!
  });
  assert.equal(inviteRegRes.status, 200);
  const inviteReg = await inviteRegRes.json();
  assert.equal(inviteReg.role, 'readonly');

  // Atomic one-time consumption prevents replay.
  const consumed1 = store.consumeWebAuthnInviteAndSaveCredential(invite.inviteId, {
    credentialId: 'viewer-1',
    publicKey: Buffer.from('viewer-key').toString('base64url'),
    counter: 0,
    transports: ['hybrid'],
    label: 'Viewer Phone',
    role: 'readonly',
  });
  assert.equal(consumed1, true);
  const consumed2 = store.consumeWebAuthnInviteAndSaveCredential(invite.inviteId, {
    credentialId: 'viewer-replay',
    publicKey: Buffer.from('viewer-key-2').toString('base64url'),
    counter: 0,
    transports: ['hybrid'],
    label: 'Replay',
    role: 'readonly',
  });
  assert.equal(consumed2, false);
  assert.equal(
    (
      await fetch(`${base}/auth/invites/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ token: rawToken }),
      })
    ).status,
    410,
  );

  // Expired invite cannot be inspected.
  const expInvite = started.webAuth.createInvite('Expired', 'readonly', 1);
  const expToken = inviteSecret(expInvite.url);
  store.db
    .prepare('UPDATE webauthn_invites SET expires_at = ? WHERE invite_id = ?')
    .run('2020-01-01T00:00:00.000Z', expInvite.inviteId);
  assert.equal(
    (
      await fetch(`${base}/auth/invites/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ token: expToken }),
      })
    ).status,
    410,
  );

  // Revoking a pending invite removes it.
  const revInvite = started.webAuth.createInvite('To Revoke', 'owner', 24);
  const revToken = inviteSecret(revInvite.url);
  assert.equal(
    (
      await fetch(`${base}/auth/invites/${encodeURIComponent(revInvite.inviteId)}`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: ownerCookie },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${base}/auth/invites/inspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ token: revToken }),
      })
    ).status,
    404,
  );

  // Read-only session can call read-only tools but is blocked from mutations and admin routes.
  const viewerCookie = `pf_session=${encodeURIComponent(
    started.webAuth.signSessionCookie(Date.now(), { credentialId: 'viewer-1', role: 'readonly' }),
  )}`;
  const viewerStatus = await (await fetch(`${base}/auth/status`, { headers: { Cookie: viewerCookie } })).json();
  assert.equal(viewerStatus.role, 'readonly');
  assert.equal(viewerStatus.passkeys, undefined);
  assert.equal(viewerStatus.invites, undefined);
  assert.equal(viewerStatus.mcpKeys, undefined);

  assert.equal(
    (
      await fetch(`${base}/api/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: viewerCookie },
        body: JSON.stringify({ name: 'get_accounts_overview', arguments: {} }),
      })
    ).status,
    200,
  );
  const viewerMut = await fetch(`${base}/api/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: viewerCookie },
    body: JSON.stringify({ name: 'app_set_budget', arguments: {} }),
  });
  assert.equal(viewerMut.status, 403);
  assert.equal((await viewerMut.json()).isError, true);

  assert.equal(
    (
      await fetch(`${base}/auth/invites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: viewerCookie },
        body: JSON.stringify({ label: 'Sneaky', role: 'owner' }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${base}/auth/passkeys/owner-1`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: viewerCookie },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${base}/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: viewerCookie },
        body: JSON.stringify({ all: true }),
      })
    ).status,
    403,
  );

  // Cannot delete the last remaining owner passkey even when a readonly passkey exists.
  assert.equal(
    (
      await fetch(`${base}/auth/passkeys/owner-1`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: ownerCookie },
      })
    ).status,
    400,
  );

  // Deleting viewer-1 immediately invalidates viewerCookie.
  assert.equal(
    (
      await fetch(`${base}/auth/passkeys/viewer-1`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: ownerCookie },
      })
    ).status,
    200,
  );
  assert.equal((await fetch(`${base}/app`, { headers: { Cookie: viewerCookie } })).status, 401);

  // Owner can sign out all devices via logout { all: true }.
  assert.equal(
    (
      await fetch(`${base}/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
        body: JSON.stringify({ all: true }),
      })
    ).status,
    200,
  );
  assert.equal((await fetch(`${base}/app`, { headers: { Cookie: ownerCookie } })).status, 401);

  // That also revoked the key, so /mcp is off until there is a new one.
  assert.equal(store.listMcpKeys().length, 0);
  ({ key: mcpToken, keyId } = createMcpKey(store, 'Journey', 'readonly'));

  // /mcp requires bearer token once enabled.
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
  assert.equal(JSON.parse(initLines[0]).result.serverInfo.name, 'pf-http-test');

  // Revoking the only key turns /mcp off again.
  store.deleteMcpKey(keyId);
  assert.equal(
    (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${mcpToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
    ).status,
    503,
  );
});

test('rolling sessions default to 30 days and cap older, longer cookies', async t => {
  const previous = process.env.PF_SESSION_DAYS;
  t.after(() => {
    if (previous === undefined) delete process.env.PF_SESSION_DAYS;
    else process.env.PF_SESSION_DAYS = previous;
  });
  delete process.env.PF_SESSION_DAYS;
  const config = resolveWebAuthConfig('localhost', 3847);
  assert.equal(config.sessionDays, 30);
  const auth = new WebAuthManager(await createStore(t), config, () => {});
  const now = Date.now();
  const old = auth.signSessionCookie(now, { exp: now + 90 * 86_400_000 });
  assert.ok(auth.verifySessionToken(old, now + 29 * 86_400_000));
  assert.equal(auth.verifySessionToken(old, now + 30 * 86_400_000), null);
  process.env.PF_SESSION_DAYS = '45';
  assert.equal(resolveWebAuthConfig('localhost', 3847).sessionDays, 45);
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

test('reset revokes outstanding invites and sessions, including during subsequent setup', async t => {
  const store = await createStore(t);
  const auth = new WebAuthManager(store, {
    rpId: 'localhost', origin: 'http://localhost', sessionDays: 1,
  }, () => {});
  const owner = { credentialId: 'owner', label: 'Owner', counter: 0, publicKey: 'test', transports: [] };
  store.saveWebAuthnCredential(owner);
  const invite = auth.createInvite('Guest', 'readonly');
  const inviteToken = inviteSecret(invite.url);
  const session = auth.signSessionCookie(Date.now() - 13 * 3600_000, { credentialId: 'owner' });
  store.touchWebSession(auth.verifySessionToken(session).sid, Date.now());
  const req = { headers: { cookie: `other=%; pf_session=${session}` } };
  let renewed;
  assert.equal(auth.getSessionInfo(req, { setHeader: (_, value) => { renewed = value; } }).authenticated, true);
  assert.match(renewed, /Max-Age=86400/);
  assert.equal(auth.getSessionInfo({ headers: { cookie: 'pf_session=' + auth.signSessionCookie() } }).authenticated, false);
  assert.equal(store.clearWebAuthnCredentials(), 1);
  assert.equal(store.getSetting('web_session_secret'), null);
  assert.equal(auth.canRegister(req, { inviteToken }).ok, false);
  assert.equal(auth.canRegister(req).firstRun, true);
  store.saveWebAuthnCredential(owner);
  assert.equal(auth.getSessionInfo(req).authenticated, false);
  assert.equal(auth.inspectInvite(inviteToken).ok, false);
  // Cookies issued by the running server after reset use a newly persisted secret that survives restart.
  const postResetCookie = auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' });
  const freshSecret = store.getSetting('web_session_secret');
  assert.match(freshSecret, /^[0-9a-f]{64}$/);
  const restarted = new WebAuthManager(store, {
    rpId: 'localhost', origin: 'http://localhost', sessionDays: 1,
  }, () => {});
  assert.ok(restarted.verifySessionToken(postResetCookie));
});

test('proxy returns a correlated error after a dropped response or invalid gateway reply', async () => {
  const config = { url: 'https://finance.example.org/mcp', token: randomBytes(32).toString('hex') };
  const request = JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 17 });
  for (const response of [
    { text: async () => { throw new Error(config.token); } },
    new Response(config.token, { status: 502 }),
    new Response('<html>Unavailable</html>'),
    new Response(null, { status: 204 }),
  ]) {
    const [line] = await forwardJsonRpcLine(request, config, async () => response);
    assert.equal(JSON.parse(line).id, 17);
    assert.ok(JSON.parse(line).error);
    assert.ok(!line.includes(config.token));
  }
  assert.deepEqual(await forwardJsonRpcLine('{"jsonrpc":"2.0","method":"notifications/initialized"}',
    config, async () => new Response(null, { status: 202 })), []);
});

test('PF_TRUST_PROXY decides whether X-Forwarded-For separates rate-limit buckets', async (t) => {
  const previous = process.env.PF_TRUST_PROXY;
  t.after(() => {
    if (previous === undefined) delete process.env.PF_TRUST_PROXY;
    else process.env.PF_TRUST_PROXY = previous;
  });
  const hit = async (base, xff) => (await fetch(`${base}/auth/login/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3847', ...(xff ? { 'X-Forwarded-For': xff } : {}) },
    body: '{}',
  })).status;

  process.env.PF_TRUST_PROXY = '1';
  const trusted = await startAuthServer(t);
  let status;
  // Rotating client-prepended leftmost X-Forwarded-For values cannot evade the rightmost proxy IP.
  for (let i = 0; i < 61; i++) {
    status = await hit(`http://127.0.0.1:${trusted.started.port}`, `203.0.113.${i}, 198.51.100.10`);
  }
  assert.equal(status, 429);
  assert.notEqual(await hit(`http://127.0.0.1:${trusted.started.port}`, '198.51.100.11'), 429);

  delete process.env.PF_TRUST_PROXY;
  const untrusted = await startAuthServer(t);
  for (let i = 0; i < 60; i++) await hit(`http://127.0.0.1:${untrusted.started.port}`, i % 2 ? '198.51.100.10' : '198.51.100.11');
  assert.equal(await hit(`http://127.0.0.1:${untrusted.started.port}`, '198.51.100.12'), 429);
});

test('a successful /mcp request clears earlier failures from the same address', async (t) => {
  const store = await createStore(t);
  const { key: mcpToken } = createMcpKey(store, 'FailureClear', 'readonly');
  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '127.0.0.1',
    port: 0,
    authConfig: { rpId: 'localhost', origin: 'http://localhost:3847', sessionSecret: randomBytes(32).toString('hex'), sessionDays: 90 },
    logStartup: () => {},
  });
  t.after(() => started.close());
  const base = `http://127.0.0.1:${started.port}`;
  const call = async (token) => (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })).status;
  for (let i = 0; i < 19; i++) assert.equal(await call('pfk_' + 'x'.repeat(43)), 401);
  assert.equal(await call(mcpToken), 200);
  for (let i = 0; i < 19; i++) assert.equal(await call('pfk_' + 'x'.repeat(43)), 401);
  assert.equal(await call(mcpToken), 200);
});

test('proxy returns a correlated error instead of buffering an oversized remote response', async () => {
  const config = { url: 'https://finance.example.org/mcp', token: randomBytes(32).toString('hex') };
  const request = JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 21 });
  const [line] = await forwardJsonRpcLine(request, config, async () =>
    new Response('x'.repeat(MAX_PROXY_MESSAGE_BYTES + 1), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const parsed = JSON.parse(line);
  assert.equal(parsed.id, 21);
  assert.ok(parsed.error);
  assert.ok(!line.includes(config.token));
});

async function startAuthServer(t, extra = {}) {
  const store = await createStore(t);
  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '127.0.0.1',
    port: 0,
    authConfig: { rpId: 'localhost', origin: 'http://localhost:3847', sessionSecret: randomBytes(32).toString('hex'), sessionDays: 90 },
    logStartup: () => {},
    ...extra,
  });
  t.after(() => started.close());
  store.saveWebAuthnCredential({ credentialId: 'owner', label: 'Owner', counter: 0, publicKey: 'test', transports: [], role: 'owner' });
  return { store, started, base: `http://127.0.0.1:${started.port}`, origin: started.origin };
}

test('logout revokes the session on the server, so a copied cookie stops working', async (t) => {
  const { started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  const cookie = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const call = (path, init = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, ...init.headers } });

  assert.equal((await call('/app')).status, 200);
  assert.equal((await call('/auth/logout', { method: 'POST', body: '{}' })).status, 200);
  assert.equal((await call('/app')).status, 401, 'the copied cookie must not outlive logout');

  // Cookies from before session ids existed are refused rather than left unrevocable.
  const legacy = Buffer.from(JSON.stringify({ iat: Date.now(), exp: Date.now() + 1e6, v: 0, cid: 'owner' })).toString('base64url');
  const sig = (await import('node:crypto')).createHmac('sha256', Buffer.from('x')).update(legacy).digest('base64url');
  assert.equal(auth.verifySessionToken(`${legacy}.${sig}`), null);
});

test('rolling session renewal keeps the session id and revoked ids stay revoked', async (t) => {
  const { started, store } = await startAuthServer(t);
  const auth = started.webAuth;
  const old = auth.signSessionCookie(Date.now() - 25 * 3600_000, { credentialId: 'owner', role: 'owner' });
  const sid = auth.verifySessionToken(old).sid;
  store.touchWebSession(sid, Date.now());
  let renewed;
  assert.equal(auth.getSessionInfo({ headers: { cookie: `pf_session=${old}` } }, { setHeader: (_, v) => { renewed = v; } }).authenticated, true);
  const renewedToken = decodeURIComponent(/pf_session=([^;]+)/.exec(renewed)[1]);
  assert.equal(auth.verifySessionToken(renewedToken).sid, sid);
  auth.revokeSession({ headers: { cookie: `pf_session=${renewedToken}` } });
  assert.equal(auth.verifySessionToken(old), null);
  assert.equal(auth.verifySessionToken(renewedToken), null);
});

test('CSP hashes only inline script bodies and recognizes HTML closing tag delimiters', () => {
  const html = '<script-widget>ignored</script-widget><script src="external.js"></script>'
    + '<script>first()</SCRIPT   ><script type="module">second()</script\n>';
  const hashes = ['first()', 'second()'].map(body => `'sha256-${createHash('sha256').update(body).digest('base64')}'`);
  assert.equal(buildCsp(html, []).split('; ')[1], 'script-src ' + hashes.join(' '));
  assert.match(buildCsp('<script-widget>ignored</script>', []), /script-src 'none'/);
});

test('origin checks allow trailing slashes only after the exact configured origin', async t => {
  const { started, origin } = await startAuthServer(t);
  const allowed = value => started.webAuth.isOriginAllowed({ headers: { origin: value } });
  assert.equal(allowed(origin + '/'), true);
  assert.equal(allowed(origin + '/'.repeat(4096) + 'other'), false);
  assert.equal(allowed(origin + '.example.org/'), false);
  assert.equal(allowed('null'), false);
});

test('responses carry hash-based CSP and security headers; HSTS only for https origins', async (t) => {
  const { started, base } = await startAuthServer(t);
  const auth = started.webAuth;
  const cookie = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const host = await fetch(`${base}/`);
  const hostCsp = host.headers.get('content-security-policy');
  assert.match(hostCsp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(hostCsp, /script-src[^;]*unsafe-inline/);
  assert.match(hostCsp, /frame-ancestors 'none'/);
  assert.equal(host.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(host.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(host.headers.get('strict-transport-security'), null);

  const app = await fetch(`${base}/app`, { headers: { Cookie: cookie } });
  const appCsp = app.headers.get('content-security-policy');
  assert.match(appCsp, /script-src 'sha256-[^;]+'sha256-|script-src 'sha256-/);
  assert.doesNotMatch(appCsp, /script-src[^;]*unsafe-inline/);
  assert.match(appCsp, /connect-src 'self'/);
  assert.match(appCsp, /frame-ancestors 'self'/);

  const secure = await startAuthServer(t, {
    authConfig: { rpId: 'finance.example.org', origin: 'https://finance.example.org', sessionSecret: randomBytes(32).toString('hex'), sessionDays: 90 },
  });
  assert.match((await fetch(`${secure.base}/healthz`)).headers.get('strict-transport-security'), /max-age=31536000/);
});

test('/mcp answers bad keys before anything else and throttles guessing', async (t) => {
  const { store, base } = await startAuthServer(t);
  const { key } = createMcpKey(store, 'Real', 'readonly');
  const rpc = (token, scheme = 'Bearer ') =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: scheme + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  assert.equal((await rpc(key, 'bEaReR\t  ')).status, 200);
  assert.equal((await rpc(key, 'Bearer')).status, 401);
  assert.equal((await rpc(key, 'Basic ')).status, 401);
  assert.equal((await rpc('', 'Bearer ')).status, 401);
  assert.equal((await rpc('wrong')).status, 401);
  assert.equal((await rpc(key)).status, 200);
  for (let i = 0; i < 25; i++) await rpc(`guess-${i}`);
  assert.equal((await rpc('guess-final')).status, 429);
  assert.equal((await rpc(key)).status, 429, 'rate limit applies before key lookup to prevent an oracle');
});

test('sign-in verification stays opt-in even with the retired setting saved', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  store.setSetting('require_user_verification', 'true');
  assert.equal((await auth.beginRegistration({})).options.authenticatorSelection.userVerification, 'preferred');
  assert.equal((await auth.beginAuthentication()).options.userVerification, 'preferred');

  const cookie = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const call = (path, extra = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, ...extra }, body: '{}' });
  // The idle lock's switch stays owner-only.
  assert.equal((await call('/auth/uv/options', { Cookie: '' })).status, 401);
  store.saveWebAuthnCredential({ credentialId: 'viewer', label: 'Viewer', counter: 0, publicKey: 'test', transports: [], role: 'readonly' });
  const viewer = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'viewer', role: 'readonly' })}`;
  assert.equal((await call('/auth/uv/options', { Cookie: viewer })).status, 403);
  assert.equal((await call('/auth/uv/disable', { Cookie: viewer })).status, 403);
});

test('the idle lock defaults to 30 minutes and honors explicit overrides', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  const sessionFor = (credentialId, role) => {
    const token = auth.signSessionCookie(Date.now(), { credentialId, role });
    return { cookie: `pf_session=${token}`, sid: auth.verifySessionToken(token).sid };
  };
  const call = (session, path, init = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      body: '{}',
      ...init,
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: session.cookie, ...init.headers },
    });
  const owner = sessionFor('owner', 'owner');
  const aged = (session, minutes) => store.touchWebSession(session.sid, Date.now() - minutes * 60_000);

  assert.equal(auth.getIdleLockMinutes(), 30);
  aged(owner, 29);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 200);
  aged(owner, 30);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 423);
  auth.disableIdleLock();
  assert.equal(auth.getIdleLockMinutes(), 0);
  aged(owner, 600);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 200);

  store.setSetting('idle_lock_minutes', '5');
  assert.equal(auth.getIdleLockMinutes(), 5);
  // Used 4 minutes ago: still open, and the status says how long is left.
  aged(owner, 4);
  const open = await (await fetch(`${base}/auth/status`, { headers: { Cookie: owner.cookie } })).json();
  assert.equal(open.locked, false);
  assert.ok(open.secondsUntilLock > 0 && open.secondsUntilLock <= 60);
  assert.equal(open.idleLockMinutes, 5);

  // Tool calls are not "use": a background refresh must not keep a session open.
  const before = store.getWebSessionActivity(owner.sid);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 200);
  assert.equal(store.getWebSessionActivity(owner.sid), before);

  // A real-use heartbeat postpones the lock.
  const beat = await (await call(owner, '/auth/activity')).json();
  assert.ok(beat.secondsUntilLock > 290);

  // Idle for 6 minutes: every data and admin route refuses, status reveals nothing, sign-out still works.
  aged(owner, 6);
  const tool = await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) });
  assert.equal(tool.status, 423);
  assert.equal((await tool.json()).locked, true);
  for (const [path, init] of [
    ['/auth/invites', {}],
    ['/auth/mcp/keys', { body: JSON.stringify({ label: 'sneaky', mode: 'readwrite' }) }],
    ['/auth/activity', {}],
    ['/auth/uv/options', {}],
    ['/auth/logout', { body: JSON.stringify({ all: true }) }],
    ['/auth/register/options', { body: JSON.stringify({ label: 'sneaky' }) }],
  ]) {
    assert.equal((await call(owner, path, init)).status, path === '/auth/register/options' ? 403 : 423, path);
  }
  assert.equal((await fetch(`${base}/auth/passkeys/viewer`, { method: 'DELETE', headers: { Cookie: owner.cookie, Origin: origin } })).status, 423);
  const lockedStatus = await (await fetch(`${base}/auth/status`, { headers: { Cookie: owner.cookie } })).json();
  assert.equal(lockedStatus.locked, true);
  assert.equal(lockedStatus.authenticated, true);
  for (const key of ['passkeys', 'invites', 'mcpKeys', 'mcpUrl']) {
    assert.equal(key in lockedStatus, false, `${key} must stay hidden while locked`);
  }
  assert.equal((await fetch(`${base}/app`, { headers: { Cookie: owner.cookie } })).status, 423);

  // Read-only sessions lock too.
  store.saveWebAuthnCredential({ credentialId: 'viewer', label: 'Viewer', counter: 0, publicKey: 'test', transports: [], role: 'readonly' });
  const viewer = sessionFor('viewer', 'readonly');
  aged(viewer, 6);
  assert.equal((await call(viewer, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 423);

  // Unlocking needs fingerprint, face or PIN; a response that does not prove it changes nothing.
  const opts = await (await call(owner, '/auth/unlock/options')).json();
  assert.equal(opts.options.userVerification, 'required');
  assert.deepEqual(opts.options.allowCredentials.map((c) => c.id), ['owner']);
  const bad = await call(owner, '/auth/unlock/verify', {
    body: JSON.stringify({ challengeId: opts.challengeId, response: { id: 'owner', rawId: 'owner', type: 'public-key', response: {}, clientExtensionResults: {} } }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 423);
  // A proof made for one session cannot unlock another.
  const other = sessionFor('owner', 'owner');
  aged(other, 6);
  const otherOpts = await (await call(other, '/auth/unlock/options')).json();
  const crossed = await auth.finishStepUp({ credentialId: 'owner', sid: owner.sid }, otherOpts.challengeId, { id: 'owner' }, 'unlock');
  assert.equal(crossed.ok, false);

  // Signing out works while locked, and the cookie is dead afterwards.
  assert.equal((await call(owner, '/auth/logout')).status, 200);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 401);
});

test('the idle lock never affects bearer-token /mcp clients', async (t) => {
  const { store, base } = await startAuthServer(t);
  const { key: token } = createMcpKey(store, 'Idle', 'readonly');
  store.setSetting('idle_lock_minutes', '5');
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(res.status, 200);
});

test('the passkey list reports when each passkey was last used and whether it was confirmed', async (t) => {
  const { store, started, base } = await startAuthServer(t);
  const cookie = `pf_session=${started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const list = async () => (await (await fetch(`${base}/auth/status`, { headers: { Cookie: cookie } })).json()).passkeys;
  assert.deepEqual([(await list())[0].lastUsedAt, (await list())[0].lastVerified], [null, null]);
  store.updateWebAuthnCounter('owner', 1, true);
  let [pk] = await list();
  assert.ok(pk.lastUsedAt);
  assert.equal(pk.lastVerified, true);
  store.updateWebAuthnCounter('owner', 2, false);
  [pk] = await list();
  assert.equal(pk.lastVerified, false);
  // A use that does not say (older code paths) keeps the last known answer.
  store.updateWebAuthnCounter('owner', 3);
  [pk] = await list();
  assert.equal(pk.lastVerified, false);
});

test('MCP keys: owner-only, shown once, stored hashed, scoped, and dead once revoked', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  store.saveWebAuthnCredential({ credentialId: 'viewer', label: 'Viewer', counter: 0, publicKey: 'test', transports: [], role: 'readonly' });
  const cookieFor = (id) => `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: id })}`;
  const owner = cookieFor('owner');
  const call = (path, { cookie = owner, body, method = 'POST', from = origin } = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: from, Cookie: cookie },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  const rpc = (token) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

  // Nothing is reachable until an owner creates a key.
  assert.equal((await rpc('anything')).status, 503);

  const request = { label: 'Laptop', mode: 'readonly' };
  assert.equal((await call('/auth/mcp/keys', { cookie: '', body: request })).status, 401);
  assert.equal((await call('/auth/mcp/keys', { cookie: cookieFor('viewer'), body: request })).status, 403);
  assert.equal((await call('/auth/mcp/keys', { from: 'https://evil.example.org', body: request })).status, 403);
  assert.equal((await call('/auth/mcp/keys', { body: { label: 'x', mode: 'admin' } })).status, 400);
  assert.equal(store.listMcpKeys().length, 0);

  const created = await (await call('/auth/mcp/keys', { body: request })).json();
  assert.match(created.key, /^pfk_[A-Za-z0-9_-]{43}$/);

  // The key is never returned again, and only its hash is stored.
  const status = await (await call('/auth/status', { method: 'GET' })).json();
  assert.equal(status.mcpKeys.length, 1);
  assert.equal(status.mcpUrl, `${origin}/mcp`);
  assert.ok(!JSON.stringify(status).includes(created.key));
  const rows = store.db.prepare('SELECT * FROM mcp_keys').all();
  assert.ok(!JSON.stringify(rows).includes(created.key));
  const viewerStatus = await (await call('/auth/status', { method: 'GET', cookie: cookieFor('viewer') })).json();
  assert.equal(viewerStatus.mcpKeys, undefined);

  assert.equal((await rpc('wrong')).status, 401);
  assert.equal((await rpc(created.key)).status, 200);
  assert.ok(store.listMcpKeys()[0].lastUsedAt);

  assert.equal(created.expiresAt, null);
  const issue = async body => call('/auth/mcp/keys', { body });
  assert.equal((await issue({ ...request, expiresDays: -1 })).status, 400);
  const temporary = await (await issue({ ...request, expiresDays: 30 })).json();
  assert.equal(Date.parse(temporary.expiresAt) - Date.parse(temporary.createdAt), 30 * 86_400_000);
  const rotation = { rotateId: temporary.keyId, mode: 'readwrite' };
  assert.equal((await call('/auth/mcp/keys', { cookie: cookieFor('viewer'), body: rotation })).status, 403);
  const replacement = await (await issue(rotation)).json();
  assert.equal(replacement.mode, 'readonly');
  assert.equal(Date.parse(replacement.expiresAt) - Date.parse(replacement.createdAt), 30 * 86_400_000);
  assert.equal((await issue(rotation)).status, 404);
  assert.equal((await rpc(temporary.key)).status, 401);
  assert.equal((await rpc(replacement.key)).status, 200);
  store.db.prepare('UPDATE mcp_keys SET expires_at = ? WHERE key_id = ?').run(new Date().toISOString(), replacement.keyId);
  assert.equal((await rpc(replacement.key)).status, 401);
  assert.equal(store.deleteMcpKey(replacement.keyId), true);

  // Revoking needs an owner, takes effect at once, and leaves other keys working.
  const other = await (await call('/auth/mcp/keys', { body: { label: 'Other', mode: 'readwrite' } })).json();
  const path = `/auth/mcp/keys/${created.keyId}`;
  assert.equal((await call(path, { method: 'DELETE', cookie: cookieFor('viewer') })).status, 403);
  assert.equal((await call(path, { method: 'DELETE' })).status, 200);
  assert.equal((await rpc(created.key)).status, 401);
  assert.equal((await rpc(other.key)).status, 200);

  // Removing a passkey revokes the keys it created; keys with no recorded creator go with any owner.
  for (const id of ['second', 'third']) {
    store.saveWebAuthnCredential({ credentialId: id, label: id, counter: 0, publicKey: 'test', transports: [], role: 'owner' });
  }
  const theirs = await (await call('/auth/mcp/keys', { cookie: cookieFor('second'), body: { label: 'Theirs', mode: 'readwrite' } })).json();
  const unattributed = createMcpKey(store, 'Older', 'readonly');
  assert.equal((await call('/auth/passkeys/viewer', { method: 'DELETE' })).status, 200);
  assert.equal((await rpc(unattributed.key)).status, 200);
  assert.equal((await call('/auth/passkeys/second', { method: 'DELETE' })).status, 200);
  assert.equal((await rpc(theirs.key)).status, 401);
  assert.equal((await rpc(unattributed.key)).status, 401);
  assert.equal((await rpc(other.key)).status, 200);

  // "Sign out all devices" revokes every key, whoever made it.
  const fromThird = await (await call('/auth/mcp/keys', { cookie: cookieFor('third'), body: request })).json();
  assert.equal((await call('/auth/logout', { body: { all: true } })).status, 200);
  assert.equal(store.listMcpKeys().length, 0);
  assert.equal((await rpc(fromThird.key)).status, 503);

  // Resetting passkeys also revokes keys.
  const last = createMcpKey(store, 'Last', 'readonly');
  store.clearWebAuthnCredentials();
  assert.equal((await rpc(last.key)).status, 503);
});

test('each MCP key keeps its own access level', async (t) => {
  const modes = [];
  let store;
  const started = await startAuthServer(t, {
    createMcpServer: (mode) => { modes.push(mode); return makeTestMcpServer(store); },
  });
  store = started.store;
  const rw = createMcpKey(store, 'Writer', 'readwrite');
  const ro = createMcpKey(store, 'Reader', 'readonly');
  // A switch saved by an earlier version no longer affects anything.
  store.setSetting('mcp_http_mode', 'disabled');
  modes.length = 0;
  for (const { key } of [rw, ro]) {
    const res = await fetch(`${started.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(modes, ['remote-rw', 'remote']);
});

test('a leftover PF_MCP_TOKEN is refused and logged once without its value', async (t) => {
  const token = randomBytes(32).toString('hex');
  const before = process.env.PF_MCP_TOKEN;
  process.env.PF_MCP_TOKEN = token;
  t.after(() => {
    if (before === undefined) delete process.env.PF_MCP_TOKEN;
    else process.env.PF_MCP_TOKEN = before;
  });
  const logs = [];
  const { store, base } = await startAuthServer(t, { logStartup: (line) => logs.push(line) });
  store.setSetting('mcp_http_mode', 'readwrite');
  const rpc = () =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  assert.equal((await rpc()).status, 503, '/mcp stays off without app keys');
  createMcpKey(store, 'App', 'readonly');
  assert.equal((await rpc()).status, 401);
  const about = logs.filter((line) => line.includes('PF_MCP_TOKEN'));
  assert.equal(about.length, 1);
  assert.match(about[0], /no longer used.*Manage Access/);
  assert.ok(!logs.join('\n').includes(token));
});

test('unanswered passkey challenges are capped, and sign-in floods leave other checks alone', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  const stepUp = await auth.beginStepUp({ credentialId: 'owner', sid: 'sid' }, 'unlock');
  assert.ok(stepUp);
  const signIn = async () =>
    (await fetch(`${base}/auth/login/options`, { method: 'POST', headers: { Origin: origin } })).json();
  const first = await signIn();
  for (let i = 0; i < MAX_PENDING_CHALLENGES; i++) await auth.beginAuthentication();
  const latest = await signIn();
  assert.equal(auth.challenges.size, MAX_PENDING_CHALLENGES + 1);
  assert.equal(auth.challenges.has(first.challengeId), false);
  assert.equal(auth.challenges.has(latest.challengeId), true);
  assert.equal(auth.challenges.has(stepUp.challengeId), true);
});

test('short PF_SESSION_SECRET fails fast instead of falling back silently', async (t) => {
  const store = await createStore(t);
  assert.throws(
    () => new WebAuthManager(store, { rpId: 'localhost', origin: 'http://localhost:3847', sessionDays: 30, sessionSecret: 'too-short' }),
    /PF_SESSION_SECRET must be at least 16 characters/,
  );
});

test('idle lock blocks GET /app and prevents rolling cookie refresh while locked', async (t) => {
  const { store, started, base } = await startAuthServer(t);
  const auth = started.webAuth;
  const twoDaysAgo = Date.now() - 2 * 86_400_000;
  const token = auth.signSessionCookie(twoDaysAgo, { credentialId: 'owner', role: 'owner' });
  const sid = auth.verifySessionToken(token).sid;
  store.touchWebSession(sid, Date.now() - 31 * 60_000);
  const headers = { Cookie: `pf_session=${token}` };

  const appRes = await fetch(`${base}/app`, { headers });
  assert.equal(appRes.status, 423);
  assert.equal(appRes.headers.get('set-cookie'), null);

  const statusRes = await fetch(`${base}/auth/status`, { headers });
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json()).locked, true);
  assert.equal(statusRes.headers.get('set-cookie'), null);
});

test('step-up is required to disable active security settings and for privileged actions when UV is on', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  const token = auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' });
  const sid = auth.verifySessionToken(token).sid;
  const call = (path, method = 'POST', body = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `pf_session=${token}` },
      body: method === 'DELETE' ? undefined : JSON.stringify(body),
    });

  // Idle lock defaults to 30 minutes, so disabling it requires step-up.
  const disableIdle = await call('/auth/uv/disable', 'POST', { target: 'idle' });
  assert.equal(disableIdle.status, 403);
  assert.equal((await disableIdle.json()).stepUpRequired, true);
  auth.disableIdleLock();
  assert.equal((await call('/auth/uv/disable', 'POST', { target: 'idle' })).status, 200);

  // When sign-in UV is on, high-privilege owner actions require recent step-up.
  store.setSetting('signin_require_uv', 'true');
  store.saveWebAuthnCredential({ credentialId: 'owner2', label: 'Owner 2', counter: 0, publicKey: 'test', transports: [], role: 'owner' });

  for (const [path, method, body] of [
    ['/auth/invites', 'POST', { label: 'Co-owner', role: 'owner' }],
    ['/auth/mcp/keys', 'POST', { label: 'Writer', mode: 'readwrite' }],
    ['/auth/passkeys/owner2', 'DELETE'],
  ]) {
    const res = await call(path, method, body);
    assert.equal(res.status, 403, `${method} ${path} should require step-up`);
    assert.equal((await res.json()).stepUpRequired, true);
  }

  auth.recordStepUp(sid);
  assert.equal((await call('/auth/invites', 'POST', { label: 'Co-owner', role: 'owner' })).status, 200);
  assert.equal((await call('/auth/mcp/keys', 'POST', { label: 'Writer', mode: 'readwrite' })).status, 200);
  assert.equal((await call('/auth/passkeys/owner2', 'DELETE')).status, 200);
});

test('adding an owner passkey needs a recent step-up when UV is on', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  const token = auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' });
  const add = () => fetch(`${base}/auth/register/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `pf_session=${token}` },
    body: JSON.stringify({ label: 'Second', role: 'owner' }),
  });
  assert.equal((await add()).status, 200);
  store.setSetting('signin_require_uv', 'true');
  const refused = await add();
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).stepUpRequired, true);
  auth.recordStepUp(auth.verifySessionToken(token).sid);
  assert.equal((await add()).status, 200);
});

test('removing an owner or signing out everywhere cancels pending invite links', async (t) => {
  const { store, started } = await startAuthServer(t);
  const auth = started.webAuth;
  const pending = () => auth.createInvite('Guest', 'owner').url.split('enroll=')[1];
  store.saveWebAuthnCredential({ credentialId: 'owner2', label: 'Owner 2', counter: 0, publicKey: 'test', transports: [], role: 'owner' });
  const first = pending();
  assert.equal(auth.deletePasskey('owner2').ok, true);
  assert.equal(auth.inspectInvite(first).ok, false);

  const second = pending();
  const cookie = auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' });
  auth.revokeAllAccess();
  assert.equal(auth.inspectInvite(second).ok, false);
  assert.equal(auth.verifySessionToken(cookie), null);
});

test('unauthenticated /auth/login/options is rate-limited per IP', async (t) => {
  const { base, origin } = await startAuthServer(t);
  let lastStatus = 200;
  let retryAfter = null;
  for (let i = 0; i < 65; i++) {
    const res = await fetch(`${base}/auth/login/options`, { method: 'POST', headers: { Origin: origin } });
    lastStatus = res.status;
    retryAfter = res.headers.get('retry-after');
    if (lastStatus === 429) break;
  }
  assert.equal(lastStatus, 429);
  assert.equal(retryAfter, '60');
});

test('malformed path parameters and invalid JSON return 400 with safe errors', async (t) => {
  const { started, base, origin } = await startAuthServer(t);
  const cookie = `pf_session=${started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const badParam = await fetch(`${base}/auth/passkeys/%E0%A4%A`, {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookie },
  });
  assert.equal(badParam.status, 400);

  const badJson = await fetch(`${base}/auth/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: '{not-json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error, 'Invalid JSON request body.');
});

test('loadRemoteConfig rejects non-loopback HTTP URLs unless opted in', async (t) => {
  const { loadRemoteConfig } = await load('src/server/remoteProxy.ts');
  const prev = { url: process.env.PF_REMOTE_URL, key: process.env.PF_MCP_KEY, allow: process.env.PF_ALLOW_INSECURE_HTTP };
  t.after(() => {
    for (const [k, v] of [['PF_REMOTE_URL', prev.url], ['PF_MCP_KEY', prev.key], ['PF_ALLOW_INSECURE_HTTP', prev.allow]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.PF_MCP_KEY = 'pfk_test';
  delete process.env.PF_ALLOW_INSECURE_HTTP;

  process.env.PF_REMOTE_URL = 'http://finance.example.org';
  assert.throws(() => loadRemoteConfig(), /must use HTTPS/);

  process.env.PF_REMOTE_URL = 'http://127.0.0.1:3847';
  assert.equal(loadRemoteConfig().url, 'http://127.0.0.1:3847/mcp');

  process.env.PF_REMOTE_URL = 'http://finance.example.org';
  process.env.PF_ALLOW_INSECURE_HTTP = '1';
  assert.equal(loadRemoteConfig().url, 'http://finance.example.org/mcp');

  // Cross-origin overrides refuse to reuse a token bound to another origin.
  assert.throws(() => loadRemoteConfig('https://evil.example.org'), /different origin/i);
  const store = await createStore(t);
  const cfgFile = join(store.dataDir, 'remote.json');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(cfgFile, JSON.stringify({ url: 'https://finance.example.org', token: 'pfk_from_file' }), { mode: 0o600 });
  const prevCfg = process.env.PF_REMOTE_CONFIG;
  t.after(() => {
    if (prevCfg === undefined) delete process.env.PF_REMOTE_CONFIG;
    else process.env.PF_REMOTE_CONFIG = prevCfg;
  });
  process.env.PF_REMOTE_CONFIG = cfgFile;
  delete process.env.PF_MCP_KEY;
  process.env.PF_REMOTE_URL = 'https://evil.example.org';
  assert.throws(() => loadRemoteConfig(), /different origin/i);
  delete process.env.PF_REMOTE_URL;
  assert.throws(() => loadRemoteConfig('https://evil.example.org'), /different origin/i);
  assert.equal(loadRemoteConfig('https://finance.example.org/mcp').token, 'pfk_from_file');
});

test('non-loopback bind without PF_ORIGIN logs a startup warning', async (t) => {
  const prevOrigin = process.env.PF_ORIGIN;
  delete process.env.PF_ORIGIN;
  t.after(() => {
    if (prevOrigin !== undefined) process.env.PF_ORIGIN = prevOrigin;
  });
  const logs = [];
  const store = await createStore(t);
  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '0.0.0.0',
    port: 0,
    authConfig: { rpId: 'localhost', sessionSecret: randomBytes(32).toString('hex'), sessionDays: 30 },
    logStartup: (line) => logs.push(line),
  });
  t.after(() => started.close());
  assert.ok(logs.some((line) => line.includes('PF_ORIGIN is not set while listening on 0.0.0.0')));
});
