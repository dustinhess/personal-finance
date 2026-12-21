// Real end-to-end wiring: dist/app.html in Chrome <-> dist/server.mjs over MCP stdio
// <-> a throwaway SQLite database in demo mode. Never touches the real data directory.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../..');
const SHOTS = process.env.SHOTS_DIR || join(tmpdir(), 'pf-shots', 'e2e');

export async function startApp(t, theme) {
  // Must live under the OS temp dir: the server then skips the macOS Keychain.
  const dataDir = mkdtempSync(join(tmpdir(), 'pf-e2e-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

  const client = new Client({ name: 'finance-e2e', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import', pathToFileURL(join(import.meta.dirname, 'offline.mjs')).href,
      join(root, 'dist/server.mjs'),
      '--data-dir=' + dataDir,
    ],
    stderr: 'ignore',
  }));

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ colorScheme: theme, viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(10_000);
  await page.route('**/*', (route) => route.abort());

  const errors = [];
  const calls = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.exposeFunction('mcpCall', async (params) => {
    const result = await client.callTool(params);
    calls.push(params.name);
    if (result.isError) errors.push(`${params.name}: ${result.content[0]?.text}`);
    return result;
  });

  /** Loads (or reloads) the dashboard in a minimal MCP Apps host. */
  async function open() {
    await page.goto('about:blank');
    await page.evaluate(({ html, theme }) => {
      document.body.style.margin = '0';
      window.addEventListener('message', async (event) => {
        const { method, id, params } = event.data;
        if (id === undefined || !method) return;
        let result = {};
        if (method === 'ui/initialize') {
          result = {
            protocolVersion: params.protocolVersion,
            hostInfo: { name: 'e2e', version: '1' },
            hostCapabilities: {},
            hostContext: { theme },
          };
        } else if (method === 'tools/call') result = await window.mcpCall(params);
        event.source.postMessage({ jsonrpc: '2.0', id, result }, '*');
      });
      const iframe = document.createElement('iframe');
      iframe.style.cssText = 'width:1280px;height:1000px;border:0';
      iframe.srcdoc = html;
      document.body.append(iframe);
    }, { html: readFileSync(join(root, 'dist/app.html'), 'utf8'), theme });
    await app.getByRole('heading', { name: 'Personal Finance' }).waitFor();
  }

  const app = page.frameLocator('iframe');
  await open();

  return {
    app,
    page,
    open,
    calls,
    tab: (name) => app.locator('.pf-tab').filter({ hasText: name }).click(),
    card: (title) => app.locator('.pf-card')
      .filter({ has: app.locator('h3').filter({ hasText: title }) }).first(),
    /** Calls a server tool directly, to check what the UI actually saved. */
    async server(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0]?.text);
      return result.structuredContent;
    },
    async shot(name) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}-${theme}.png`) });
    },
    assertNoErrors: () => assert.deepEqual(errors, []),
  };
}
