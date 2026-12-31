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

/** Manage Access (or Account) sits in the header on a wide screen and in its menu on a phone. */
async function openAccess(frame, name = 'Manage Access') {
  const menu = frame.getByRole('button', { name: 'Menu', exact: true });
  const direct = frame.getByRole('button', { name, exact: true });
  await menu.or(direct).first().waitFor();
  if (await menu.isVisible()) await menu.click();
  await direct.click();
}

/** A section is a tab on a wide screen; on a phone it is in the bottom bar, or under More. */
async function openSection(frame, name) {
  const direct = frame.locator('.pf-tab, .pf-bottom-tab').filter({ hasText: name });
  const more = frame.getByRole('button', { name: 'More sections' });
  await direct.or(more).first().waitFor();
  if (await direct.count()) return direct.click();
  await more.click();
  await frame.locator('.pf-menu-list button').filter({ hasText: name }).click();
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
    let mcpToken = 'not-a-key';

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
    const accessBtn = frame.getByRole('button', { name: 'Menu', exact: true });
    await accessBtn.click();
    const versionButton = frame.getByRole('button', { name: /^Version \d{4}\.\d{2}\.\d{2}\.\d+/ });
    await frame.getByRole('button', { name: 'Manage Access' }).waitFor();
    // Opening the release notes must not be mistaken for a blocked popup.
    await context.route('https://github.com/**', (route) => route.fulfill({ body: 'release notes' }));
    const popup = context.waitForEvent('page');
    await versionButton.click();
    const notes = await popup;
    await notes.waitForURL('https://github.com/dustinhess/personal-finance/releases');
    assert.equal(await notes.evaluate(() => window.opener), null);
    await notes.close();
    await page.waitForTimeout(300);
    assert.equal(await frame.getByText(/Open this URL in your browser/).count(), 0);

    const overflow = await frame.locator('body').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 2, `Expected no horizontal overflow at 390px, got ${overflow}px`);
    await page.screenshot({ path: join(SHOTS, `pwa-dashboard-${theme}.png`) });

    // A phone arranges its tabs by tapping, and the choice survives a reload.
    const bar = frame.locator('.pf-bottom-tab');
    await frame.getByRole('button', { name: 'More sections' }).click();
    await frame.getByRole('button', { name: 'Arrange tabs' }).click();
    await frame.getByRole('button', { name: 'Move Investments up' }).click();
    await frame.getByRole('button', { name: 'Done' }).click();
    assert.deepEqual(await bar.allInnerTexts().then((t) => t.slice(0, 4).map((s) => s.trim())),
      ['Overview', 'Transactions', 'Spending', 'Investments']);
    await page.reload();
    await bar.filter({ hasText: 'Investments' }).waitFor();

    // Only the same-origin parent can drive dashboard navigation.
    const navigate = (messageOrigin, tab) => frame.locator('body').evaluate((_, { messageOrigin, tab }) => {
      window.dispatchEvent(new MessageEvent('message', {
        source: window.parent, origin: messageOrigin, data: { type: 'pf:show-tab', tab },
      }));
    }, { messageOrigin, tab });
    const active = frame.locator('.pf-bottom-tab[aria-current="page"]');
    await navigate(origin, 'transactions');
    await active.filter({ hasText: 'Transactions' }).waitFor();
    await navigate('https://other.example.org', 'overview');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await active.innerText()).trim(), 'Transactions');
    await navigate(origin, 'overview');
    await active.filter({ hasText: 'Overview' }).waitFor();

    // /mcp is off until an owner creates a key.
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

    // The panel takes focus, closes on Escape and gives focus back.
    await accessBtn.focus();
    await page.keyboard.press('Enter');
    await frame.getByRole('button', { name: 'Manage Access' }).press('Enter');
    await page.locator('#close-modal:focus').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#account-modal.visible').waitFor({ state: 'detached' });
    assert.equal(await accessBtn.evaluate((el) => el === el.ownerDocument.activeElement), true);

    await openAccess(frame);
    await page.getByRole('heading', { name: 'Manage Access', exact: true }).waitFor();
    const createKey = async (name, mode) => {
      await page.getByLabel('Name for a new key').fill(name);
      await page.locator('#mcp-key-mode').selectOption(mode);
      await page.getByRole('button', { name: 'Create key' }).click();
      await page.locator('#mcp-key-result.visible').waitFor();
      return page.getByLabel('New MCP key').inputValue();
    };
    await page.getByLabel('New key expires').selectOption('30');
    mcpToken = await createKey('Reader', 'readonly');
    const reader = page.locator('#mcp-key-list .list-row').filter({ hasText: 'Reader' });
    await reader.getByText(/expires/).waitFor();
    await reader.getByRole('button', { name: 'Rotate' }).click();
    await reader.getByRole('button', { name: 'Replace now?' }).click();
    await expectPoll(async () => (await page.getByLabel('New MCP key').inputValue()) !== mcpToken, 'rotation should replace the key');
    mcpToken = await page.getByLabel('New MCP key').inputValue();

    await page.getByLabel('Label for new passkey').fill('Spouse iPhone');
    await page.locator('#invite-role').selectOption('readonly');
    await page.getByRole('button', { name: 'Generate one-time link' }).click();
    await page.getByText('Pending invite links').waitFor();
    const inviteUrlValue = await page.getByLabel('One-time enrollment URL').inputValue();
    assert.match(inviteUrlValue, /#enroll=/);
    await page.screenshot({ path: join(SHOTS, `pwa-invites-${theme}.png`) });

    // Buttons report what happened, and Revoke acts only on the second tap.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await page.getByRole('button', { name: 'Copied ✓' }).waitFor();
    await page.locator('#invite-list').getByRole('button', { name: 'Revoke', exact: true }).click();
    const armed = page.getByRole('button', { name: 'Tap again to revoke' });
    assert.match(await armed.getAttribute('class'), /armed/);
    await page.screenshot({ path: join(SHOTS, `pwa-revoke-armed-${theme}.png`) });
    assert.equal(await page.locator('#invite-list .list-row').count(), 1);
    // The invite link is still needed below, so let the question time out.
    await page.locator('#invite-list').getByRole('button', { name: 'Revoke', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Done' }).click();

    // 3. Opening the one-time link in a fresh context strips #enroll= and renders the invite card.
    const inviteCtx = await browser.newContext({
      colorScheme: theme,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const invitePage = await inviteCtx.newPage();
    invitePage.setDefaultTimeout(10_000);
    const navigation = await invitePage.goto(inviteUrlValue);
    assert.equal(navigation.request().url(), origin + '/');
    await invitePage.getByText('Spouse iPhone').waitFor();
    await invitePage.locator('#auth-body').getByText('Read-only', { exact: true }).waitFor();
    await invitePage.getByRole('button', { name: 'Create passkey & sign in' }).waitFor();
    assert.equal(new URL(invitePage.url()).search, '');
    assert.equal(new URL(invitePage.url()).hash, '');

    // 4. Complete actual WebAuthn enrollment and sign in again as the viewer.
    const roPage = invitePage;
    await addAuthenticator(roPage);
    await roPage.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const roFrame = roPage.frameLocator('#app-frame');
    await roFrame.getByText('View Only').waitFor();
    await roFrame.getByRole('button', { name: 'Menu', exact: true }).click();
    assert.equal(await roFrame.getByRole('button', { name: /Manage Accounts|Add Accounts/ }).count(), 0);
    await roPage.keyboard.press('Escape');
    assert.equal(await roFrame.getByRole('button', { name: 'Sync' }).count(), 0);
    await openAccess(roFrame, 'Account');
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

    // A Read / Write key allows confirmed assistant edits while app_* stays blocked.
    await openAccess(frame);
    await page.getByRole('heading', { name: 'Manage Access', exact: true }).waitFor();
    mcpToken = await createKey('Writer', 'readwrite');
    await page.getByRole('button', { name: 'Done' }).click();

    const blockedRw = await rpc('tools/call', { name: 'app_set_mode', arguments: { mode: 'live' } });
    assert.ok(blockedRw.error || blockedRw.result?.isError);
    const appliedRw = await rpc('tools/call', { name: 'set_budget', arguments: { ...budget, previewId, confirm: true } });
    assert.equal(appliedRw.result.structuredContent.applied, true);

    // Revoking a key cuts it off at once.
    await openAccess(frame);
    await page.getByRole('heading', { name: 'Manage Access', exact: true }).waitFor();
    const writerRow = page.locator('#mcp-key-list .list-row').filter({ hasText: 'Writer' });
    await writerRow.getByRole('button', { name: 'Revoke', exact: true }).click();
    await writerRow.getByRole('button', { name: 'Tap again to revoke' }).click();
    await writerRow.waitFor({ state: 'detached' });
    const revoked = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(revoked.status, 401);

    assert.deepEqual(errors, []);
  });
}

for (const theme of ['light', 'dark']) {
  test(`a passkey that cannot verify signs in despite a setting saved by an older version (${theme})`, async (t) => {
    const { origin, dataDir } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const page = await (await browser.newContext({ colorScheme: theme, viewport: { width: 1280, height: 900 } })).newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    const db = new DatabaseSync(join(dataDir, 'finance.db'));
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('require_user_verification', 'true', '2026-01-01')").run();
    db.close();
    await addAuthenticator(page, { canVerifyUser: false });
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const frame = page.frameLocator('#app-frame');
    await openAccess(frame);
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
    await openAccess(page.frameLocator('#app-frame'));
    await page.getByRole('heading', { name: 'Manage Access', exact: true }).waitFor();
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
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE session_activity SET last_active = ?').run(Date.now() - minutes * 60_000);
  } finally {
    db.close();
  }
}

function readActivity(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'finance.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return Number(db.prepare('SELECT MAX(last_active) AS t FROM session_activity').get().t);
  } finally {
    db.close();
  }
}

async function expectPoll(check, message) {
  for (let i = 0; i < 40; i++) {
    if (await check()) return;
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

      await openAccess(frame);
      await page.getByRole('heading', { name: 'Manage Access', exact: true }).waitFor();
      assert.equal(await page.getByLabel('Lock when idle').inputValue(), '30');
      const verification = page.getByLabel('Require passkey verification at sign-in');
      assert.equal(await verification.inputValue(), 'off');
      await verification.selectOption('on');
      await page.getByText('Passkey verification is now required to sign in.').waitFor();
      const options = await page.evaluate(async () => (await fetch('/auth/login/options', { method: 'POST' })).json());
      assert.equal(options.options.userVerification, 'required');
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: 'Sign in with passkey' }).click();
      await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
      await openAccess(frame);
      await verification.waitFor();
      assert.equal(await verification.inputValue(), 'on');
      await verification.selectOption('off');
      await page.getByText('Passkey verification is now optional at sign-in.').waitFor();
      await page.getByLabel('Lock when idle').selectOption('0');
      await page.getByText('The idle lock is off.').waitFor();
      await page.getByRole('button', { name: 'Done' }).click();
      // Explicitly off: an old session is never locked.
      ageSessions(dataDir, 600);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForTimeout(500);
      assert.equal(await page.locator('#lock-view.visible').count(), 0);
      assert.equal((await page.evaluate(() => fetch('/api/tool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'get_accounts_overview' }) }).then((r) => r.status))), 200);

      // Turn it on (the passkey proves it can confirm fingerprint, face or PIN), then pick a place in the dashboard.
      await openAccess(frame);
      await page.getByLabel('Lock when idle').selectOption('5');
      await page.getByText('The app will lock after 5 minutes without use.').waitFor();
      await page.getByRole('button', { name: 'Done' }).click();
      const startText = await frame.locator('body').innerText();
      await openSection(frame, 'Investments');
      await page.waitForTimeout(300);
      const placeBefore = await frame.locator('body').innerText();
      assert.notEqual(placeBefore, startText, 'the Investments tab should be showing');

      // Real use inside the dashboard (a tap) reaches the server and postpones the lock...
      if (device.name === 'desktop' && theme === 'light') {
        // (The page reports use at most every 15 seconds, so wait past that once per run.)
        await page.waitForTimeout(16_000);
        ageSessions(dataDir, 4);
        await openSection(frame, 'Investments');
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
      await openAccess(frame);
      await page.getByText(/passkey reported user verification/).waitFor();
      await page.screenshot({ path: join(SHOTS, `pwa-passkey-history-${device.name}-${theme}.png`) });
      await page.getByLabel('Lock when idle').selectOption('0');
      await page.getByText('The idle lock is off.').waitFor();
      assert.deepEqual(errors, []);
    });
  }

  test(`idle lock: still locks, and stays locked, when the server cannot be reached (${theme})`, async (t) => {
    const { origin } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.clock.install();
    await page.goto(origin);
    await addAuthenticator(page);
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    await page.frameLocator('#app-frame').getByRole('heading', { name: 'Personal Finance' }).waitFor();
    await context.setOffline(true);
    // The default lock is 30 minutes.
    await page.clock.fastForward('31:00');
    await page.locator('#lock-view.visible').waitFor();
    await page.locator('#lock-view').getByRole('button', { name: 'Sign out' }).click();
    await page.getByText('Could not sign out: the server cannot be reached. Try again.').waitFor();
    assert.equal(await page.locator('#app-shell').evaluate((el) => getComputedStyle(el).visibility), 'hidden');
    await page.screenshot({ path: join(SHOTS, `pwa-locked-offline-${theme}.png`) });
  });

  test(`idle lock: a passkey that cannot confirm the check cannot switch it on (${theme})`, async (t) => {
    const { origin } = await startServer(t);
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    t.after(() => browser.close());
    const page = await (await browser.newContext({ colorScheme: theme, viewport: { width: 1280, height: 900 } })).newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await addAuthenticator(page, { canVerifyUser: false });
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    await openAccess(page.frameLocator('#app-frame'));
    await page.getByLabel('Require passkey verification at sign-in').selectOption('on');
    await page.getByText(/did not (report verifying|verify) you.*so the setting was not changed/).waitFor();
    assert.equal(await page.getByLabel('Require passkey verification at sign-in').inputValue(), 'off');
    await page.getByLabel('Lock when idle').selectOption('0');
    await page.getByText(/did not (report verifying|verify) you.*so the setting was not changed/).waitFor();
    assert.equal(await page.getByLabel('Lock when idle').inputValue(), '30');
  });

  test(`pull-to-refresh reloads dashboard data on mobile touch (${theme})`, async (t) => {
    const { origin } = await startServer(t);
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

    await page.goto(origin);
    await addAuthenticator(page);
    await page.getByRole('button', { name: 'Create passkey & sign in' }).click();
    const frame = page.frameLocator('#app-frame');
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();

    let dashboardCalls = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/tool') && req.method() === 'POST') {
        try {
          const body = JSON.parse(req.postData() || '{}');
          if (body.name === 'app_get_dashboard') dashboardCalls += 1;
        } catch { /* ignore non-JSON */ }
      }
    });

    const ptr = frame.locator('.pf-ptr');
    const dispatchTouch = (type, x, y) =>
      frame.locator('.pf-header').evaluate((el, { type, x, y }) => {
        const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y });
        const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch];
        el.dispatchEvent(new TouchEvent(type, {
          bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: [touch],
        }));
      }, { type, x, y });

    // Short pull shows "Pull to refresh" without firing a refresh on release.
    const callsBeforeShort = dashboardCalls;
    await dispatchTouch('touchstart', 195, 140);
    await dispatchTouch('touchmove', 195, 190);
    assert.equal(await ptr.getAttribute('data-ptr-state'), 'pulling');
    await dispatchTouch('touchend', 195, 190);
    assert.equal(await ptr.getAttribute('data-ptr-state'), 'idle');
    assert.equal(dashboardCalls, callsBeforeShort);

    // Pull past the threshold shows "Release to refresh" and reloads on release.
    const callsBeforeRefresh = dashboardCalls;
    await dispatchTouch('touchstart', 195, 140);
    await dispatchTouch('touchmove', 195, 290);
    assert.equal(await ptr.getAttribute('data-ptr-state'), 'ready');
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `pwa-pull-to-refresh-${theme}.png`) });
    await dispatchTouch('touchend', 195, 290);
    await expectPoll(() => dashboardCalls > callsBeforeRefresh, 'pull-to-refresh should call app_get_dashboard');
    await frame.locator('.pf-ptr[data-ptr-state="idle"]').waitFor();

    // Pulling while scrolled down must not trigger a refresh.
    const callsBeforeScrolled = dashboardCalls;
    await frame.locator('body').evaluate(() => { window.scrollTo(0, 120); });
    await dispatchTouch('touchstart', 195, 140);
    await dispatchTouch('touchmove', 195, 290);
    assert.equal(await ptr.getAttribute('data-ptr-state'), 'idle');
    await dispatchTouch('touchend', 195, 290);
    assert.equal(dashboardCalls, callsBeforeScrolled);

    // Returning from the background (visibilitychange) refreshes stale data automatically.
    const callsBeforeResume = dashboardCalls;
    await frame.locator('body').evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expectPoll(() => dashboardCalls > callsBeforeResume, 'visibilitychange should call app_get_dashboard');

    assert.deepEqual(errors, []);
  });
}
