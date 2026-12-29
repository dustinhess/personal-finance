// End-to-end test for the containerized HTTP/PWA host wrapper in both light and dark modes,
// including an iPhone-sized mobile viewport (390×844), one-time invite URLs, and read-only view.
import assert from 'node:assert/strict';
import crypto, { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../..');
const SHOTS = process.env.SHOTS_DIR || join(tmpdir(), 'pf-shots', 'e2e');

function signCookie(sessionSecret, role) {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({ iat: now, exp: now + 86_400_000, v: 0, role }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', Buffer.from(sessionSecret, 'hex'))
    .update(payload)
    .digest('base64url');
  return encodeURIComponent(`${payload}.${sig}`);
}

for (const theme of ['light', 'dark']) {
  test(`PWA host shell supports setup, one-time invites, and read-only mode (${theme})`, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pf-pwa-e2e-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

    const { spawn } = await import('node:child_process');
    const sessionSecret = randomBytes(32).toString('hex');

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
          PF_HTTP_HOST: '127.0.0.1',
          PF_HTTP_PORT: '0',
          PF_SESSION_SECRET: sessionSecret,
          PF_RP_ID: '127.0.0.1',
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
        const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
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

    const origin = `http://127.0.0.1:${port}`;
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

    // 1. Unauthenticated first-run visit opens directly to passkey setup (no setup token required).
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    await page.getByLabel('Passkey label').waitFor();
    await page.getByRole('button', { name: 'Create passkey & sign in' }).waitFor();
    assert.equal(await page.locator('#setup-token').count(), 0);
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `pwa-setup-${theme}.png`) });

    // 2. Owner session opens dashboard, creates a one-time read-only invite link.
    await context.addCookies([
      {
        name: 'pf_session',
        value: signCookie(sessionSecret, 'owner'),
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    await page.reload();
    const frame = page.frameLocator('#app-frame');
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    const passkeysBtn = frame.getByRole('button', { name: 'Passkeys' });
    await passkeysBtn.waitFor();

    const overflow = await frame.locator('body').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 2, `Expected no horizontal overflow at 390px, got ${overflow}px`);
    await page.screenshot({ path: join(SHOTS, `pwa-dashboard-${theme}.png`) });

    await passkeysBtn.click();
    await page.getByRole('heading', { name: 'Passkeys & Access' }).waitFor();
    await page.getByLabel('Label for new passkey').fill('Spouse iPhone');
    await page.getByLabel('Access', { exact: true }).selectOption('readonly');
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
    await inviteCtx.close();

    // 4. Read-only session renders View Only badge and hides Manage Accounts and Sync.
    const roCtx = await browser.newContext({
      colorScheme: theme,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await roCtx.addCookies([
      {
        name: 'pf_session',
        value: signCookie(sessionSecret, 'readonly'),
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const roPage = await roCtx.newPage();
    roPage.setDefaultTimeout(10_000);
    await roPage.goto(origin);
    const roFrame = roPage.frameLocator('#app-frame');
    await roFrame.getByText('View Only').waitFor();
    assert.equal(await roFrame.getByRole('button', { name: /Manage Accounts|Connect SimpleFIN/ }).count(), 0);
    assert.equal(await roFrame.getByRole('button', { name: 'Sync' }).count(), 0);
    await roFrame.getByRole('button', { name: 'Account', exact: true }).click();
    await roPage.getByText(/view-only access/i).waitFor();
    await roCtx.close();

    assert.deepEqual(errors, []);
  });
}
