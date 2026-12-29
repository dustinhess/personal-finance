// End-to-end test for the containerized HTTP/PWA host wrapper in both light and dark modes,
// including an iPhone-sized mobile viewport (390×844), one-time invite URLs, and read-only view.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../..');
const SHOTS = process.env.SHOTS_DIR || join(tmpdir(), 'pf-shots', 'e2e');

async function addAuthenticator(page, { canVerifyUser = true } = {}) {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: canVerifyUser, isUserVerified: canVerifyUser, automaticPresenceSimulation: true,
    },
  });
}

/** Starts the built server (demo data, throwaway data directory) and returns its origin. */
async function startServer(t, extraEnv = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pf-pwa-e2e-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });
  const { spawn } = await import('node:child_process');
  const serverProc = spawn(
    process.execPath,
    ['--import', pathToFileURL(join(import.meta.dirname, 'offline.mjs')).href,
      join(root, 'dist/server.mjs'), '--http', '--data-dir=' + dataDir],
    {
      env: { ...process.env, PF_HTTP_HOST: 'localhost', PF_HTTP_PORT: '0', PF_ORIGIN: '', PF_RP_ID: 'localhost',
        PF_REMOTE_URL: 'https://unused.example.org', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(() => serverProc.kill('SIGTERM'));
  const port = await new Promise((resolvePort, rejectPort) => {
    let stderr = '';
    const timer = setTimeout(() => rejectPort(new Error(`Server start timeout: ${stderr}`)), 10_000);
    serverProc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = /listening on http:\/\/localhost:(\d+)/.exec(stderr);
      if (match) { clearTimeout(timer); resolvePort(Number(match[1])); }
    });
    serverProc.once('exit', (code) => { clearTimeout(timer); rejectPort(new Error(`Server exited early (${code}): ${stderr}`)); });
  });
  return { origin: `http://localhost:${port}`, dataDir };
}

for (const theme of ['light', 'dark']) {
  test(`PWA host shell supports setup, one-time invites, and read-only mode (${theme})`, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pf-pwa-e2e-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

    const { spawn } = await import('node:child_process');
    const mcpToken = randomBytes(32).toString('hex');

    const serverProc = spawn(
      process.execPath,
      [
        '--import', pathToFileURL(join(import.meta.dirname, 'offline.mjs')).href,
        join(root, 'dist/server.mjs'),
        '--http',
        '--data-dir=' + dataDir,
      ],
      {
        env: {
          ...process.env,
          PF_HTTP_HOST: 'localhost',
          PF_HTTP_PORT: '0',
          PF_ORIGIN: '',
          PF_RP_ID: 'localhost',
          PF_REMOTE_URL: 'https://unused.example.org',
          PF_MCP_TOKEN: mcpToken,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => serverProc.kill('SIGTERM'));

    const port = await new Promise((resolvePort, rejectPort) => {
      let stderr = '';
      const timer = setTimeout(() => rejectPort(new Error(`Server start timeout: ${stderr}`)), 10_000);
      serverProc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = /listening on http:\/\/localhost:(\d+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolvePort(Number(match[1]));
        }
      });
      serverProc.once('exit', (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`Server exited early (${code}): ${stderr}`));
      });
    });

    const origin = `http://localhost:${port}`;
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());

    const context = await browser.newContext({
      colorScheme: theme,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    // The page-level Content-Security-Policy must never block the app's own scripts or styles.
    page.on('console', (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text())) errors.push(msg.text());
    });

    // 1. Unauthenticated first-run visit opens directly to passkey setup (no setup token required).
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    await page.getByLabel('Passkey label').waitFor();
    await page.getByRole('button', { name: 'Create passkey & sign in' }).waitFor();
    assert.equal(await page.locator('#setup-token').count(), 0);
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `pwa-setup-${theme}.png`) });

    // 2. Owner session opens dashboard, creates a one-time read-only invite link.
    await addAuthenticator(page);
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const frame = page.frameLocator('#app-frame');
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    const versionLink = frame.locator('.pf-version-link');
    await versionLink.waitFor();
    assert.equal(
      await versionLink.getAttribute('href'),
      'https://github.com/dustinhess/personal-finance/releases',
    );
    assert.match((await versionLink.textContent()) ?? '', /^v\d{4}\.\d{2}\.\d{2}\.\d+$/);
    const accessBtn = frame.getByRole('button', { name: 'Access' });
    await accessBtn.waitFor();

    const overflow = await frame.locator('body').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 2, `Expected no horizontal overflow at 390px, got ${overflow}px`);
    await page.screenshot({ path: join(SHOTS, `pwa-dashboard-${theme}.png`) });

    // /mcp is disabled by default even with a valid bearer token.
    const disabledMcp = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(disabledMcp.status, 503);

    await accessBtn.click();
    await page.getByRole('heading', { name: 'Access' }).waitFor();
    const mcpSelect = page.getByLabel('Remote MCP access');
    await mcpSelect.waitFor();
    assert.equal(await mcpSelect.inputValue(), 'disabled');
    // A token from the container settings is listed with the keys, with its access and how to remove it.
    const envKey = page.locator('#mcp-env-box');
    await envKey.getByText('Container token (PF_MCP_TOKEN)').waitFor();
    assert.equal(await page.locator('#mcp-env-badge').textContent(), 'Off');
    assert.match(await envKey.textContent(), /delete PF_MCP_TOKEN/);
    await mcpSelect.selectOption('readonly');
    await page.getByText('Remote MCP access set to Read-only.').waitFor();
    assert.equal(await mcpSelect.inputValue(), 'readonly');

    await page.getByLabel('Label for new passkey').fill('Spouse iPhone');
    await page.locator('#invite-role').selectOption('readonly');
    await page.getByRole('button', { name: 'Generate one-time link' }).click();
    await page.getByText('Pending invite links').waitFor();
    const inviteUrlValue = await page.getByLabel('One-time enrollment URL').inputValue();
    assert.match(inviteUrlValue, /\?enroll=/);
    await page.screenshot({ path: join(SHOTS, `pwa-invites-${theme}.png`) });

    // Buttons report what happened, and Revoke acts only on the second tap.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await page.getByRole('button', { name: 'Copied ✓' }).waitFor();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    const armed = page.getByRole('button', { name: 'Tap again to revoke' });
    assert.match(await armed.getAttribute('class'), /armed/);
    await page.screenshot({ path: join(SHOTS, `pwa-revoke-armed-${theme}.png`) });
    assert.equal(await page.locator('#invite-list .list-row').count(), 1);
    // The invite link is still needed below, so let the question time out.
    await page.getByRole('button', { name: 'Revoke', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Done' }).click();

    // 3. Opening the one-time link in a fresh context strips ?enroll= and renders the invite card.
    const inviteCtx = await browser.newContext({
      colorScheme: theme,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const invitePage = await inviteCtx.newPage();
    invitePage.setDefaultTimeout(10_000);
    await invitePage.goto(inviteUrlValue);
    await invitePage.getByText('Spouse iPhone').waitFor();
    await invitePage.locator('#auth-body').getByText('Read-only', { exact: true }).waitFor();
    await invitePage.getByRole('button', { name: 'Create passkey & sign in' }).waitFor();
    assert.equal(new URL(invitePage.url()).search, '');

    // 4. Complete actual WebAuthn enrollment and sign in again as the viewer.
    const roPage = invitePage;
    await addAuthenticator(roPage);
    await roPage.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const roFrame = roPage.frameLocator('#app-frame');
    await roFrame.getByText('View Only').waitFor();
    assert.equal(await roFrame.getByRole('button', { name: /Manage Accounts|Add Accounts/ }).count(), 0);
    assert.equal(await roFrame.getByRole('button', { name: 'Sync' }).count(), 0);
    await roFrame.getByRole('button', { name: 'Account', exact: true }).click();
    await roPage.getByText(/view-only access/i).waitFor();
    await roPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await roPage.getByRole('button', { name: 'Sign in with passkey' }).click();
    await roFrame.getByText('View Only').waitFor();
    await inviteCtx.close();

    // The same built server must expose only reads and previews over bearer MCP.
    const rpc = async (method, params) => {
      const response = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mcpToken}`, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const { result: { tools } } = await rpc('tools/list', {});
    assert.ok(tools.some(t => t.name === 'get_accounts_overview'));
    assert.ok(!tools.some(t => t.name === 'app_set_mode' || t.name === 'app_sync_simplefin'));
    const blocked = await rpc('tools/call', { name: 'app_set_mode', arguments: { mode: 'live' } });
    assert.ok(blocked.error || blocked.result?.isError);
    const dashboard = await rpc('tools/call', { name: 'app_get_dashboard', arguments: {} });
    assert.equal(dashboard.result.structuredContent.viewOnly, true);
    assert.equal(dashboard.result.structuredContent.mode, 'demo');
    const budget = { category: 'Dining', monthlyLimit: 123 };
    const preview = await rpc('tools/call', { name: 'set_budget', arguments: budget });
    const { previewId } = preview.result.structuredContent;
    assert.ok(previewId);
    const denied = await rpc('tools/call', { name: 'set_budget', arguments: { ...budget, previewId, confirm: true } });
    assert.equal(denied.result.structuredContent.applied, false);

    // Switching to Read / Write allows confirmed assistant edits while app_* stays blocked.
    await accessBtn.click();
    await page.getByRole('heading', { name: 'Access' }).waitFor();
    await mcpSelect.selectOption('readwrite');
    await page.getByText('Remote MCP access set to Read / Write.').waitFor();
    await page.getByRole('button', { name: 'Done' }).click();

    const blockedRw = await rpc('tools/call', { name: 'app_set_mode', arguments: { mode: 'live' } });
    assert.ok(blockedRw.error || blockedRw.result?.isError);
    const appliedRw = await rpc('tools/call', { name: 'set_budget', arguments: { ...budget, previewId, confirm: true } });
    assert.equal(appliedRw.result.structuredContent.applied, true);

    // Optional "require fingerprint, face or PIN": off by default, on only after this passkey proves it can.
    await accessBtn.click();
    await page.getByRole('heading', { name: 'Access' }).waitFor();
    await page.getByText('Require passkey verification').waitFor();
    await page.getByText(/^Off: passkeys sign in with whatever/).waitFor();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await page.getByText('Passkey verification is now required to sign in.').waitFor();
    await page.getByText(/^On: a sign-in is accepted only if the passkey reports/).waitFor();
    const modalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(modalOverflow <= 2, `Expected no horizontal overflow in the Access screen, got ${modalOverflow}px`);
    await page.screenshot({ path: join(SHOTS, `pwa-uv-on-${theme}.png`) });
    await page.getByRole('button', { name: 'Done' }).click();
    // Signing in again still works because this device confirms the check.
    await frame.getByRole('button', { name: 'Access' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in with passkey' }).click();
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    await accessBtn.click();
    await page.getByRole('button', { name: 'Turn off' }).click();
    await page.getByText('Passkey verification is no longer required to sign in.').waitFor();
    await page.getByRole('button', { name: 'Done' }).click();

    // Switching back to Disabled turns /mcp off again.
    await accessBtn.click();
    await page.getByRole('heading', { name: 'Access' }).waitFor();
    await mcpSelect.selectOption('disabled');
    await page.getByText('Remote MCP access disabled.').waitFor();
    await page.getByRole('button', { name: 'Done' }).click();
    const reDisabledMcp = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(reDisabledMcp.status, 503);

    assert.deepEqual(errors, []);
  });
}

for (const theme of ['light', 'dark']) {
  test(`a passkey that cannot confirm fingerprint, face or PIN cannot switch the requirement on (${theme})`, async (t) => {
    const { origin } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await addAuthenticator(page, { canVerifyUser: false });
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const frame = page.frameLocator('#app-frame');
    await frame.getByRole('button', { name: 'Access' }).click();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await page.getByText(/did not (report verifying|verify) you.*so the setting was left off/).waitFor();
    await page.getByText(/^Off: passkeys sign in with whatever/).waitFor();
    await page.screenshot({ path: join(SHOTS, `pwa-uv-refused-${theme}.png`) });
    // Still signed in and still able to sign in again: nothing was locked.
    await page.getByRole('button', { name: 'Done' }).click();
    await frame.getByRole('button', { name: 'Access' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in with passkey' }).click();
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
  });
}

for (const theme of ['light', 'dark']) {
  test(`the Access panel's Done button stays reachable on an iPhone with a Dynamic Island (${theme})`, async (t) => {
    const { origin } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({
      colorScheme: theme, viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    // Chrome can pretend to be a phone with a notch: the page then sees real safe-area insets.
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
    await page.goto(origin);
    await addAuthenticator(page);
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    await page.frameLocator('#app-frame').getByRole('button', { name: 'Access' }).click();
    await page.getByRole('heading', { name: 'Access' }).waitFor();
    const columnTops = () => page.locator('#owner-panel > .two-up > div').evaluateAll(
      (cols) => cols.map((c) => Math.round(c.getBoundingClientRect().top)));
    for (const [width, sideBySide] of [[1280, true], [768, true], [700, false], [393, false]]) {
      await page.setViewportSize({ width, height: 852 });
      const [passkeys, keys] = await columnTops();
      assert.equal(passkeys === keys, sideBySide, `columns at ${width}px`);
      assert.equal(await page.locator('#account-modal .card').evaluate((el) => el.scrollWidth - el.clientWidth), 0);
    }
    const done = page.getByRole('button', { name: 'Done' });
    const inView = async () => {
      const box = await done.boundingBox();
      const height = await page.evaluate(() => window.innerHeight);
      return box.y >= 59 && box.y + box.height <= height - 34;
    };
    assert.ok(await inView(), 'Done must sit below the notch when the panel opens');
    // Scrolling the long panel must not carry Done out of reach.
    await page.locator('#account-modal .card').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    assert.ok(await inView(), 'Done must stay reachable after scrolling the panel');
    // The panel never grows taller than the area it can use.
    const fits = await page.locator('#account-modal .card').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 59 && r.bottom <= window.innerHeight - 34;
    });
    assert.ok(fits, 'The panel must fit between the notch and the home indicator');
    await page.screenshot({ path: join(SHOTS, `pwa-access-notch-${theme}.png`) });
    await done.click();
  });
}

/** Pretends the signed-in session was last used `minutes` ago, as if that much time had passed. */
function ageSessions(dataDir, minutes) {
  const db = new DatabaseSync(join(dataDir, 'finance.db'));
  try {
    db.prepare('UPDATE session_activity SET last_active = ?').run(Date.now() - minutes * 60_000);
  } finally {
    db.close();
  }
}

function readActivity(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'finance.db'));
  try {
    return Number(db.prepare('SELECT MAX(last_active) AS t FROM session_activity').get().t);
  } finally {
    db.close();
  }
}

async function expectPoll(check, message) {
  for (let i = 0; i < 40; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(message);
}

for (const theme of ['light', 'dark']) {
  for (const device of [
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true },
    { name: 'desktop', viewport: { width: 1280, height: 900 }, isMobile: false },
  ]) {
    test(`idle lock: asks for fingerprint, face or PIN again and keeps your place (${device.name}, ${theme})`, async (t) => {
      const { origin, dataDir } = await startServer(t);
      const browser = await chromium.launch({ channel: 'chrome', headless: true });
      t.after(() => browser.close());
      const context = await browser.newContext({
        colorScheme: theme, viewport: device.viewport, isMobile: device.isMobile, hasTouch: device.isMobile,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('console', (msg) => { if (/Content Security Policy|Refused to/i.test(msg.text())) errors.push(msg.text()); });
      await page.goto(origin);
      await addAuthenticator(page);
      await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
      const frame = page.frameLocator('#app-frame');
      await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();

      // Off by default: an old session is never locked.
      ageSessions(dataDir, 600);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForTimeout(500);
      assert.equal(await page.locator('#lock-view.visible').count(), 0);
      assert.equal((await page.evaluate(() => fetch('/api/tool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'get_accounts_overview' }) }).then((r) => r.status))), 200);

      // Turn it on (the passkey proves it can confirm fingerprint, face or PIN), then pick a place in the dashboard.
      await frame.getByRole('button', { name: 'Access' }).click();
      await page.getByLabel('Lock when idle').selectOption('5');
      await page.getByText('The app will lock after 5 minutes without use.').waitFor();
      await page.getByRole('button', { name: 'Done' }).click();
      const startText = await frame.locator('body').innerText();
      await frame.locator('.pf-tab').filter({ hasText: 'Investments' }).click();
      await page.waitForTimeout(300);
      const placeBefore = await frame.locator('body').innerText();
      assert.notEqual(placeBefore, startText, 'the Investments tab should be showing');

      // Real use inside the dashboard (a tap) reaches the server and postpones the lock...
      if (device.name === 'desktop' && theme === 'light') {
        // (The page reports use at most every 15 seconds, so wait past that once per run.)
        await page.waitForTimeout(16_000);
        ageSessions(dataDir, 4);
        await frame.locator('.pf-tab').filter({ hasText: 'Investments' }).click();
        await expectPoll(() => Date.now() - readActivity(dataDir) < 20_000, 'a tap in the dashboard should postpone the lock');
      }

      // ...but after five quiet minutes, coming back to the page must show the lock and hide the data.
      ageSessions(dataDir, 6);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.locator('#lock-view.visible').waitFor();
      await page.getByRole('heading', { name: 'Locked' }).waitFor();
      assert.equal(await page.locator('#app-shell').evaluate((el) => getComputedStyle(el).visibility), 'hidden');
      const direct = await page.evaluate(() => fetch('/api/tool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'get_accounts_overview' }) }).then((r) => r.status));
      assert.equal(direct, 423, 'calling the API directly must not get past the lock');
      await page.screenshot({ path: join(SHOTS, `pwa-locked-${device.name}-${theme}.png`) });

      // Unlock with the (simulated) fingerprint/face/PIN: the same dashboard comes back, still where it was.
      await page.getByRole('button', { name: 'Unlock' }).click();
      await page.locator('#lock-view.visible').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#app-shell').evaluate((el) => getComputedStyle(el).visibility), 'visible');
      assert.equal(await frame.locator('body').innerText(), placeBefore);
      assert.equal((await page.evaluate(() => fetch('/api/tool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'get_accounts_overview' }) }).then((r) => r.status))), 200);

      // A device that cannot confirm the check is refused, with a clear reason.
      await frame.getByRole('button', { name: 'Access' }).click();
      await page.getByText(/passkey reported it verified you/).waitFor();
      await page.screenshot({ path: join(SHOTS, `pwa-passkey-history-${device.name}-${theme}.png`) });
      await page.getByLabel('Lock when idle').selectOption('0');
      await page.getByText('The idle lock is off.').waitFor();
      assert.deepEqual(errors, []);
    });
  }

  test(`idle lock: a passkey that cannot confirm the check cannot switch it on (${theme})`, async (t) => {
    const { origin } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const page = await (await browser.newContext({ colorScheme: theme, viewport: { width: 1280, height: 900 } })).newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await addAuthenticator(page, { canVerifyUser: false });
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    await page.frameLocator('#app-frame').getByRole('button', { name: 'Access' }).click();
    await page.getByLabel('Lock when idle').selectOption('5');
    await page.getByText(/did not (report verifying|verify) you.*so the setting was left off/).waitFor();
    assert.equal(await page.getByLabel('Lock when idle').inputValue(), '0');
  });
}
