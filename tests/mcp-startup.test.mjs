import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import pkg from '../package.json' with { type: 'json' };

test('the built MCP server starts over stdio and reports the package version', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pf-mcp-startup-'));
  const env = {
    NODE_OPTIONS: `--import=${new URL('./e2e/offline.mjs', import.meta.url).href}`,
  };
  const client = new Client({ name: 'finance-startup-check', version: '1' });
  t.after(async () => {
    await client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/server.mjs'), `--data-dir=${dataDir}`],
    env,
  }), { timeout: 5000 });
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const { tools } = await client.listTools(undefined, { timeout: 5000 });
  assert.ok(tools.some(({ name }) => name === 'get_accounts_overview'));
  assert.ok(tools.some(({ name }) => name === 'open_personal_finance'));
});
