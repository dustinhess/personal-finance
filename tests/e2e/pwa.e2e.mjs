// End-to-end test for the containerized HTTP/PWA host wrapper in both light and dark modes,
// including an iPhone-sized mobile viewport (390×844).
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

for (const theme of ['light', 'dark']) {
  test(`PWA host shell renders setup screen and authenticated mobile dashboard (${theme})`, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pf-pwa-e2e-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

    const { spawn } = await import('node:child_process');
    const bootstrapToken = randomBytes(16).toString('hex');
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
          PF_BOOTSTRAP_TOKEN: bootstrapToken,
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

    // 1. Unauthenticated visit shows first-run setup UI.
    await page.goto(origin);
    await page.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    await page.getByText('One-time setup token').waitFor();
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `pwa-setup-${theme}.png`) });

    // 2. Mint a valid session cookie matching the server's PF_SESSION_SECRET and epoch 0.
    const crypto = await import('node:crypto');
    const now = Date.now();
    const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 86_400_000, v: 0 }), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', Buffer.from(sessionSecret, 'hex')).update(payload).digest('base64url');
    await context.addCookies([
      {
        name: 'pf_session',
        value: encodeURIComponent(`${payload}.${sig}`),
        url: origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    // 3. Reloading opens the full dashboard inside the PWA iframe on mobile viewport.
    await page.reload();
    const frame = page.frameLocator('#app-frame');
    await frame.getByRole('heading', { name: 'Personal Finance' }).waitFor();
    const passkeysBtn = frame.getByRole('button', { name: 'Passkeys' });
    await passkeysBtn.waitFor();

    // Ensure the dashboard shell does not overflow horizontally at 390px wide.
    const overflow = await frame.locator('body').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 2, `Expected no horizontal overflow at 390px, got ${overflow}px`);

    await page.screenshot({ path: join(SHOTS, `pwa-dashboard-${theme}.png`) });

    // Clicking Passkeys inside the header opens the host-shell modal.
    await passkeysBtn.click();
    await page.getByRole('heading', { name: 'Passkeys & Session' }).waitFor();
    await page.getByRole('button', { name: 'Done' }).click();
    assert.deepEqual(errors, []);
  });
}
