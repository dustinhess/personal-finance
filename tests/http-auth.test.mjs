import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createStore, load } from './load.mjs';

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
