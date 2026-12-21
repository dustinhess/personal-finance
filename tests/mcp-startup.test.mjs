import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import pkg from '../package.json' with { type: 'json' };

const execFileAsync = promisify(execFile);

test('the packaged MCP server starts and reloads through the installed launcher', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pf-mcp-startup-'));
  const env = {
    PERSONAL_FINANCE_SUPERVISOR_DIR: join(dataDir, 'supervisors'),
    PERSONAL_FINANCE_NO_SUPERVISOR: '0',
    NODE_OPTIONS: `--import=${new URL('./e2e/offline.mjs', import.meta.url).href}`,
  };
  const client = new Client({ name: 'finance-startup-check', version: '1' });
  t.after(async () => {
    await client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  writeFileSync(join(dataDir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

  await client.connect(new StdioClientTransport({
    command: 'bash',
    args: [resolve('bin/personal-finance-server'), `--data-dir=${dataDir}`],
    env,
  }), { timeout: 5000 });
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const first = await client.listTools(undefined, { timeout: 5000 });
  assert.ok(first.tools.some(({ name }) => name === 'open_personal_finance'));

  const { stdout } = await execFileAsync(process.execPath, ['bin/restart-mcp.mjs', '--strict'], {
    env: { ...process.env, ...env },
  });
  assert.match(stdout, /reloads=1/);
  const reloaded = await client.listTools(undefined, { timeout: 5000 });
  assert.deepEqual(reloaded.tools.map(({ name }) => name), first.tools.map(({ name }) => name));
});
