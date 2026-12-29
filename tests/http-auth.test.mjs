import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createStore, load } from './load.mjs';

const { createMcpKey } = await load('src/server/mcpKeys.ts');
const { startHttpServer } = await load('src/server/httpServer.ts');
const { forwardJsonRpcLine, extractJsonRpcMessages } = await load('src/server/remoteProxy.ts');
const { WebAuthManager, hashInviteToken } = await load('src/server/webAuth.ts');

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
  const rawToken = new URL(invite.url).searchParams.get('enroll');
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
  const expToken = new URL(expInvite.url).searchParams.get('enroll');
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
  const revToken = new URL(revInvite.url).searchParams.get('enroll');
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
  assert.equal(viewerStatus.mcpConfigured, undefined);
  assert.equal(viewerStatus.mcpMode, undefined);
  assert.equal(viewerStatus.mcpEnabled, undefined);
  assert.equal(
    (
      await fetch(`${base}/auth/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: viewerCookie },
        body: JSON.stringify({ mode: 'readwrite' }),
      })
    ).status,
    403,
  );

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

  // Owner /auth/status reports MCP configured but disabled by default.
  const ownerStatusBefore = await (
    await fetch(`${base}/auth/status`, { headers: { Cookie: ownerCookie } })
  ).json();
  assert.equal(ownerStatusBefore.mcpConfigured, true);
  assert.equal(ownerStatusBefore.mcpMode, 'disabled');
  assert.equal(ownerStatusBefore.mcpEnabled, false);

  // Invalid mode is rejected with 400.
  assert.equal(
    (
      await fetch(`${base}/auth/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
        body: JSON.stringify({ mode: 'invalid' }),
      })
    ).status,
    400,
  );

  // /mcp returns 503 while disabled even with a valid bearer token.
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

  // Owner enables /mcp in readonly mode, then switches to readwrite.
  const roRes = await fetch(`${base}/auth/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ mode: 'readonly' }),
  });
  assert.equal(roRes.status, 200);
  const roJson = await roRes.json();
  assert.equal(roJson.mcpMode, 'readonly');
  assert.equal(roJson.mcpEnabled, true);

  const rwRes = await fetch(`${base}/auth/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: ownerCookie },
    body: JSON.stringify({ mode: 'readwrite' }),
  });
  assert.equal(rwRes.status, 200);
  const rwJson = await rwRes.json();
  assert.equal(rwJson.mcpMode, 'readwrite');
  assert.equal(rwJson.mcpEnabled, true);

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

  // Owner can disable /mcp again, returning it to 503.
  const freshOwnerCookie = `pf_session=${encodeURIComponent(
    started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner-1', role: 'owner' }),
  )}`;
  const disableRes = await fetch(`${base}/auth/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: freshOwnerCookie },
    body: JSON.stringify({ mode: 'disabled' }),
  });
  assert.equal(disableRes.status, 200);
  const disableJson = await disableRes.json();
  assert.equal(disableJson.mcpMode, 'disabled');
  assert.equal(disableJson.mcpEnabled, false);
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
  const inviteToken = new URL(invite.url).searchParams.get('enroll');
  const session = auth.signSessionCookie(Date.now() - 13 * 3600_000, { credentialId: 'owner' });
  const req = { headers: { cookie: `other=%; pf_session=${session}` } };
  let renewed;
  assert.equal(auth.getSessionInfo(req, { setHeader: (_, value) => { renewed = value; } }).authenticated, true);
  assert.match(renewed, /Max-Age=86400/);
  assert.equal(auth.getSessionInfo({ headers: { cookie: 'pf_session=' + auth.signSessionCookie() } }).authenticated, false);
  assert.equal(store.clearWebAuthnCredentials(), 1);
  assert.equal(auth.canRegister(req, { inviteToken }).ok, false);
  assert.equal(auth.canRegister(req).firstRun, true);
  store.saveWebAuthnCredential(owner);
  assert.equal(auth.getSessionInfo(req).authenticated, false);
  assert.equal(auth.inspectInvite(inviteToken).ok, false);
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
  const { started } = await startAuthServer(t);
  const auth = started.webAuth;
  const old = auth.signSessionCookie(Date.now() - 25 * 3600_000, { credentialId: 'owner', role: 'owner' });
  const sid = auth.verifySessionToken(old).sid;
  let renewed;
  assert.equal(auth.getSessionInfo({ headers: { cookie: `pf_session=${old}` } }, { setHeader: (_, v) => { renewed = v; } }).authenticated, true);
  const renewedToken = decodeURIComponent(/pf_session=([^;]+)/.exec(renewed)[1]);
  assert.equal(auth.verifySessionToken(renewedToken).sid, sid);
  auth.revokeSession({ headers: { cookie: `pf_session=${renewedToken}` } });
  assert.equal(auth.verifySessionToken(old), null);
  assert.equal(auth.verifySessionToken(renewedToken), null);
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

test('/mcp refuses short tokens, answers bad tokens before revealing mode, and throttles guessing', async (t) => {
  const short = await startAuthServer(t, { mcpToken: 'short-token' });
  const ownerCookie = `pf_session=${short.started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const rpc = (base, token) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const tooShort = await rpc(short.base, 'short-token');
  assert.equal(tooShort.status, 503);
  assert.match((await tooShort.json()).error, /at least 32 characters/);
  const status = await (await fetch(`${short.base}/auth/status`, { headers: { Cookie: ownerCookie } })).json();
  assert.equal(status.mcpConfigured, false);
  assert.equal(status.mcpTokenTooShort, true);

  const token = randomBytes(32).toString('hex');
  const good = await startAuthServer(t, { mcpToken: token });
  // MCP is still switched off: an unauthenticated caller learns nothing about that.
  assert.equal((await rpc(good.base, 'wrong')).status, 401);
  assert.equal((await rpc(good.base, token)).status, 503);
  good.store.setMcpHttpMode('readonly');
  assert.equal((await rpc(good.base, token)).status, 200);
  for (let i = 0; i < 25; i++) await rpc(good.base, `guess-${i}`);
  assert.equal((await rpc(good.base, 'guess-final')).status, 429);
  assert.equal((await rpc(good.base, token)).status, 200, 'the real token keeps working while guesses are throttled');
});

test('requiring fingerprint, face or PIN is off by default and only turns on after a passing check', async (t) => {
  const { store, started, base, origin } = await startAuthServer(t);
  const auth = started.webAuth;
  assert.equal(auth.getRequireUserVerification(), false);
  const reg0 = await auth.beginRegistration({});
  assert.equal(reg0.options.authenticatorSelection.userVerification, 'preferred');
  assert.equal((await auth.beginAuthentication()).options.userVerification, 'preferred');

  const cookie = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'owner', role: 'owner' })}`;
  const call = (path, body, extra = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, ...extra }, body: JSON.stringify(body ?? {}) });

  // Not signed in, or read-only: refused.
  assert.equal((await call('/auth/uv/options', {}, { Cookie: '' })).status, 401);
  store.saveWebAuthnCredential({ credentialId: 'viewer', label: 'Viewer', counter: 0, publicKey: 'test', transports: [], role: 'readonly' });
  const viewer = `pf_session=${auth.signSessionCookie(Date.now(), { credentialId: 'viewer', role: 'readonly' })}`;
  assert.equal((await call('/auth/uv/options', {}, { Cookie: viewer })).status, 403);
  assert.equal((await call('/auth/uv/disable', {}, { Cookie: viewer })).status, 403);

  // A response that does not prove the check leaves the setting off.
  const opts = await (await call('/auth/uv/options')).json();
  assert.equal(opts.options.userVerification, 'required');
  assert.deepEqual(opts.options.allowCredentials.map((c) => c.id), ['owner']);
  const failed = await call('/auth/uv/verify', { challengeId: opts.challengeId, response: { id: 'owner', rawId: 'owner', type: 'public-key', response: {}, clientExtensionResults: {} } });
  assert.equal(failed.status, 400);
  assert.equal(auth.getRequireUserVerification(), false);
  // The test challenge can never be replayed as a normal sign-in.
  assert.equal((await auth.finishAuthentication(opts.challengeId, { id: 'owner' })).ok, false);

  // Once on, sign-in and registration both ask for it, and an owner can always turn it off.
  store.setSetting('require_user_verification', 'true');
  assert.equal((await auth.beginAuthentication()).options.userVerification, 'required');
  assert.equal((await auth.beginRegistration({})).options.authenticatorSelection.userVerification, 'required');
  const status = await (await fetch(`${base}/auth/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(status.requireUserVerification, true);
  assert.equal((await call('/auth/uv/disable')).status, 200);
  assert.equal(auth.getRequireUserVerification(), false);
});

test('the idle lock is off by default and the server enforces it once on', async (t) => {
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

  // Off by default: even a very old session is never locked.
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
    ['/auth/mcp', { body: JSON.stringify({ mode: 'readwrite' }) }],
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
  for (const key of ['passkeys', 'invites', 'mcpMode', 'mcpConfigured', 'requireUserVerification']) {
    assert.equal(key in lockedStatus, false, `${key} must stay hidden while locked`);
  }
  assert.equal((await fetch(`${base}/app`, { headers: { Cookie: owner.cookie } })).status, 200);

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
  const crossed = await auth.finishStepUp({ credentialId: 'owner', sid: owner.sid }, otherOpts.challengeId, { id: 'owner' });
  assert.equal(crossed.ok, false);

  // Signing out works while locked, and the cookie is dead afterwards.
  assert.equal((await call(owner, '/auth/logout')).status, 200);
  assert.equal((await call(owner, '/api/tool', { body: JSON.stringify({ name: 'get_accounts_overview' }) })).status, 401);
});

test('the idle lock never affects bearer-token /mcp clients', async (t) => {
  const token = randomBytes(32).toString('hex');
  const { store, base } = await startAuthServer(t, { mcpToken: token });
  store.setMcpHttpMode('readonly');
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
  const { store, started, base, origin } = await startAuthServer(t, { mcpToken: '' });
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

  // Revoking needs an owner, takes effect at once, and leaves other keys working.
  const other = await (await call('/auth/mcp/keys', { body: { label: 'Other', mode: 'readwrite' } })).json();
  const path = `/auth/mcp/keys/${created.keyId}`;
  assert.equal((await call(path, { method: 'DELETE', cookie: cookieFor('viewer') })).status, 403);
  assert.equal((await call(path, { method: 'DELETE' })).status, 200);
  assert.equal((await rpc(created.key)).status, 401);
  assert.equal((await rpc(other.key)).status, 200);

  // Resetting passkeys also revokes keys.
  store.clearWebAuthnCredentials();
  assert.equal((await rpc(other.key)).status, 503);
});

test('MCP keys work alongside PF_MCP_TOKEN, each with its own access', async (t) => {
  const token = randomBytes(32).toString('hex');
  const modes = [];
  let store;
  const started = await startAuthServer(t, {
    mcpToken: token,
    createMcpServer: (mode) => { modes.push(mode); return makeTestMcpServer(store); },
  });
  store = started.store;
  const rw = createMcpKey(store, 'Writer', 'readwrite');
  const ro = createMcpKey(store, 'Reader', 'readonly');
  const rpc = (bearer) =>
    fetch(`${started.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  modes.length = 0;
  const cookie = `pf_session=${started.started.webAuth.signSessionCookie(Date.now(), { credentialId: 'owner' })}`;
  const status = async () => (await fetch(`${started.base}/auth/status`, { headers: { Cookie: cookie } })).json();
  assert.equal((await status()).mcpConfigured, true);
  assert.equal((await status()).mcpTokenLastUsedAt, null);
  assert.equal((await rpc(rw.key)).status, 200);
  assert.equal((await rpc(ro.key)).status, 200);
  // The switch in Access governs only the container token.
  assert.equal((await rpc(token)).status, 503);
  store.setMcpHttpMode('readonly');
  assert.equal((await rpc(token)).status, 200);
  assert.deepEqual(modes, ['remote-rw', 'remote', 'remote']);
  assert.ok((await status()).mcpTokenLastUsedAt);
});
