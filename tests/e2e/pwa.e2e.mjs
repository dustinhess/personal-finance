// End-to-end test for the containerized HTTP/PWA host wrapper in both light and dark modes,
// including an iPhone-sized mobile viewport (390×844), one-time invite URLs, and read-only view.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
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
  return `http://localhost:${port}`;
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
      'https://github.com/dustinhess/personal-finance/pkgs/container/personal-finance',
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
    assert.equal(await roFrame.getByRole('button', { name: /Manage Accounts|Connect SimpleFIN/ }).count(), 0);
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
    await page.getByText('Require fingerprint, face or PIN').waitFor();
    await page.getByText(/^Off: passkeys sign in with whatever/).waitFor();
    await page.getByRole('button', { name: 'Turn on' }).click();
    await page.getByText('Fingerprint, face or PIN is now required to sign in.').waitFor();
    await page.getByText(/^On: every passkey sign-in must be confirmed/).waitFor();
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
    await page.getByText('Fingerprint, face or PIN is no longer required.').waitFor();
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
    const origin = await startServer(t);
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
    await page.getByText(/did not confirm a fingerprint, face or PIN.*so the setting was left off/).waitFor();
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
    const origin = await startServer(t);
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
