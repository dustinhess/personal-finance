import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, load } from './load.mjs';

const { claimSimpleFinSetupToken, syncSimpleFinConnection } = await load('src/server/providers/simplefin.ts');
const { DebugLog, installConsoleCapture, redactValue, scrubText } = await load('src/server/debugLog.ts');
const { csvCell } = await load('src/csv.ts');

const url = 'https://test:example@bridge.example.org/api';
const token = (claimUrl) => Buffer.from(claimUrl).toString('base64');

test('a formula cannot start after a separator inside a CSV cell', () => {
  assert.equal(csvCell('Shop;=1+1;'), "Shop;'=1+1;");
  assert.equal(csvCell('Shop\t @SUM(A1)'), "Shop\t '@SUM(A1)");
  assert.equal(csvCell('Shop\n=1+1'), `"Shop\n'=1+1"`);
  for (const plain of ['Shop; Bar', 'A-B = C', 'user@example.org', 'Rent | March']) assert.equal(csvCell(plain), plain);
});

test('the debug log keeps the length of a statement, not its text', () => {
  const statementText = 'Date,Description,Amount\n01/05/2026,Example Store,-5.00';
  assert.deepEqual(redactValue({ accountId: 'a', statementText }), { accountId: 'a', statementText: `[not logged, ${statementText.length} chars]` });
});

test('log redaction masks account numbers with letters or hyphens and leaves dates alone', () => {
  for (const number of ['Z12345678', '1234-5678', '123-45-6789', 'GB00TEST12345678901234', 'DE00 1234 5678 9012 3456 00']) {
    const masked = scrubText(`account ${number} ok`);
    assert.match(masked, /^account ••••\d{4} ok$/, `${number} -> ${masked}`);
  }
  for (const plain of ['2026-01-05', '01-05-2026', '2025-2026', '2026-01-05T12:00:00.000Z', '2026.12.28.4', 'HTTP 503', 'VTSAX 1234.56']) {
    assert.equal(scrubText(plain), plain);
  }
});

test('disconnecting during a sync does not bring the connection back', async (t) => {
  const store = await createStore(t);
  const accounts = [{ id: 'a', name: 'Checking', balance: '1', transactions: [] }];
  let onFetch = () => {};
  t.mock.method(globalThis, 'fetch', async () => {
    onFetch();
    return Response.json({ accounts });
  });
  await syncSimpleFinConnection(store, 'item', url);
  assert.equal(store.hasConnection('item'), true);

  onFetch = () => store.deleteConnection('item');
  await assert.rejects(syncSimpleFinConnection(store, 'item', url), /connection was removed/);
  assert.equal(store.hasConnection('item'), false);
  assert.equal(store.getAccounts('live', { includeExcluded: true }).length, 0);

  // One that was removed while it waited its turn is not even requested.
  const calls = globalThis.fetch.mock.callCount();
  await assert.rejects(syncSimpleFinConnection(store, 'item', url, { existingOnly: true }), /connection was removed/);
  assert.equal(globalThis.fetch.mock.callCount(), calls);
});

test('a SimpleFIN name that leads to a private address is never contacted', async (t) => {
  const store = await createStore(t);
  let address;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ accounts: [] }));
  t.mock.method(dns.promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }, address]);
  for (const [ip, family] of [['10.0.0.5', 4], ['127.0.0.1', 4], ['169.254.169.254', 4], ['::1', 6], ['fd00::5', 6], ['::ffff:c0a8:105', 6], ['64:ff9b::a00:5', 6]]) {
    address = { address: ip, family };
    await assert.rejects(syncSimpleFinConnection(store, 'item', url), /local or private network/, ip);
    await assert.rejects(claimSimpleFinSetupToken(token('https://bridge.example.org/claim/x')), /local or private network/, ip);
  }
  for (const host of ['10.0.0.5', '100.64.0.1', '198.18.0.1', '[::1]', '[::ffff:10.0.0.5]', '[2002:a00:5::]', 'nas.local', 'router']) {
    await assert.rejects(claimSimpleFinSetupToken(token(`https://${host}/claim/x`)), /local or private network/, host);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  address = { address: '2001:4860:4860::8888', family: 6 };
  await syncSimpleFinConnection(store, 'item', url);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('a failed claim does not repeat what the server answered', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('internal page', { status: 500 }));
  await assert.rejects(claimSimpleFinSetupToken(token('https://bridge.example.org/claim/x')), (err) => err.message === 'SimpleFIN claim failed (500).');
});

test('SimpleFIN uses the checked addresses for HTTPS and never follows redirects', async t => {
  const addresses = [{ address: '93.184.216.34', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }];
  const lookup = t.mock.method(dns.promises, 'lookup', async () => addresses);
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 302 }));
  const claim = token('https://bridge.example.org/claim/x');
  await assert.rejects(claimSimpleFinSetupToken(claim), /unexpected redirect/);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(lookup.mock.callCount(), 1);
  const [target, options] = request.mock.calls[0].arguments;
  assert.equal(new URL(target).hostname, 'bridge.example.org');
  assert.equal(options.method, 'POST');
  assert.equal(options.agent, false);
  const resolve = all => new Promise((accept, reject) => {
    options.lookup('bridge.example.org', { all }, (err, address, family) =>
      err ? reject(err) : accept(all ? address : { address, family }));
  });
  assert.deepEqual(await resolve(true), addresses);
  assert.deepEqual(await resolve(false), addresses[0]);
});

test('SimpleFIN follows same-origin 307/308 redirects but blocks cross-origin and loop redirects', async (t) => {
  const store = await createStore(t);
  const accounts = [{ id: 'a', name: 'Checking', balance: '42.00', transactions: [] }];

  // Same-URL 307 polling ("Response not ready yet.") succeeds when SimpleFIN finishes.
  let pollCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    pollCalls++;
    if (pollCalls <= 2) {
      return new Response('{"x-api-message":["Response not ready yet."]}', {
        status: 307,
        headers: { location: '/api/accounts?version=2&balances-only=1', 'retry-after': '0' },
      });
    }
    return Response.json({ accounts });
  });
  const summary = await syncSimpleFinConnection(store, 'item-307', url, { balancesOnly: true });
  assert.equal(summary.accountsSynced, 1);
  assert.equal(pollCalls, 3);

  // Endless same-URL 307 polling reports a clear retry message instead of a security error.
  let endlessPolls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    endlessPolls++;
    return new Response('{"x-api-message":["Response not ready yet."]}', {
      status: 307,
      headers: { location: '/api/accounts?version=2&balances-only=1', 'retry-after': '0' },
    });
  });
  await assert.rejects(
    syncSimpleFinConnection(store, 'item-307', url, { balancesOnly: true }),
    /still refreshing your bank data/,
  );
  assert.equal(endlessPolls, 26);

  // Cross-origin 307 is still blocked so Basic Auth headers are never leaked.
  t.mock.method(globalThis, 'fetch', async () =>
    new Response('', { status: 307, headers: { location: 'https://evil.example.org/api/accounts' } }),
  );
  await assert.rejects(
    syncSimpleFinConnection(store, 'item-307', url, { balancesOnly: true }),
    /unexpected redirect \(307\)/,
  );

  // Endless path-changing same-origin 307 loop stops after the 5-hop cap.
  let pathLoops = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    pathLoops++;
    return new Response('', { status: 307, headers: { location: `/api/accounts/hop-${pathLoops}` } });
  });
  await assert.rejects(
    syncSimpleFinConnection(store, 'item-307', url, { balancesOnly: true }),
    /too many redirects \(307\)/,
  );
  assert.equal(pathLoops, 6);
});

test('console capture classifies startup banners as info and deprecated token notice as warn', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-console-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new DebugLog(dir, true);
  const origError = console.error;
  const origWarn = console.warn;
  const hadCaptured = console.__pfCaptured;
  t.after(() => {
    console.error = origError;
    console.warn = origWarn;
    console.__pfCaptured = hadCaptured;
  });
  console.error = () => {};
  console.__pfCaptured = false;
  installConsoleCapture(log);

  console.error('[personal-finance] HTTP/PWA server listening on http://127.0.0.1:3847 (origin: https://example.org)');
  console.error('[personal-finance] PF_MCP_TOKEN is no longer used and is ignored.');
  console.error('[personal-finance] Auto-sync error: upstream failure');

  const { entries } = log.query({ limit: 10 });
  const byMsg = (sub) => entries.find((e) => e.message.includes(sub));
  assert.equal(byMsg('HTTP/PWA server listening')?.level, 'info');
  assert.equal(byMsg('PF_MCP_TOKEN is no longer used')?.level, 'warn');
  assert.equal(byMsg('Auto-sync error')?.level, 'error');
});
