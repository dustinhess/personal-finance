import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createStore, load } from './load.mjs';

const execFileAsync = promisify(execFile);
const { createMcpKey } = await load('src/server/mcpKeys.ts');
const { startHttpServer } = await load('src/server/httpServer.ts');

const root = resolve(import.meta.dirname, '..');
const cliPath = join(root, 'skills/personal-finance/scripts/pf.mjs');

function makeTestMcpServer(store) {
  const server = new McpServer({ name: 'pf-skill-cli-test', version: '1.0.0' });
  server.registerTool(
    'get_accounts_overview',
    {
      title: 'Accounts Overview',
      description: 'Returns accounts summary',
      inputSchema: { periodDays: z.number().int().min(1).max(366).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ periodDays }) => ({
      content: [{ type: 'text', text: `mode:${store.getDataMode()} days:${periodDays ?? 30}` }],
      structuredContent: { mode: store.getDataMode(), periodDays: periodDays ?? 30 },
    }),
  );
  server.registerTool(
    'app_get_dashboard',
    {
      title: 'Dashboard (App Only)',
      description: 'Hidden from AI tools',
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => ({
      content: [{ type: 'text', text: 'secret-ui' }],
    }),
  );
  server.registerTool(
    'set_budget',
    {
      title: 'Set Budget',
      description: 'Preview or confirm a budget change',
      inputSchema: { category: z.string().optional(), confirm: z.boolean().optional() },
    },
    async ({ category, confirm }) => ({
      content: [{ type: 'text', text: confirm ? 'applied' : `preview:${category ?? 'none'}` }],
      structuredContent: { confirm: Boolean(confirm), category: category ?? null },
    }),
  );
  return server;
}

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...env },
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

test('standalone skill CLI supports health, tools, schema, read-only calls, and enforces safety guards', async (t) => {
  const store = await createStore(t);
  const { key: mcpToken } = createMcpKey(store, 'CLI', 'readonly');
  const sessionSecret = randomBytes(32).toString('hex');

  const started = await startHttpServer({
    store,
    createMcpServer: () => makeTestMcpServer(store),
    appHtmlPath: join(root, 'dist/app.html'),
    assetsDir: join(root, 'assets'),
    host: '127.0.0.1',
    port: 0,
    authConfig: {
      rpId: 'localhost',
      origin: 'http://localhost:3847',
      sessionSecret,
      sessionDays: 90,
    },
    logStartup: () => {},
  });
  t.after(() => started.close());

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const validConfigPath = join(store.dataDir, 'remote-valid.json');
  fs.writeFileSync(validConfigPath, JSON.stringify({ url: baseUrl, token: mcpToken }), { mode: 0o600 });

  // Clear ambient env overrides so config-file tests remain isolated.
  const baseEnv = { PF_REMOTE_URL: '', PF_MCP_KEY: '', PF_REMOTE_CONFIG: validConfigPath };

  // 1. health returns ok/version/url and never leaks token.
  const health = await runCli(['health'], baseEnv);
  assert.equal(health.code, 0, health.stderr);
  assert.ok(!health.stdout.includes(mcpToken));
  assert.ok(!health.stderr.includes(mcpToken));
  const healthJson = JSON.parse(health.stdout);
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.url, baseUrl);
  assert.ok(healthJson.version);

  // 2. tools lists visible tools and excludes app-only tools.
  const tools = await runCli(['tools'], baseEnv);
  assert.equal(tools.code, 0, tools.stderr);
  const toolList = JSON.parse(tools.stdout);
  assert.deepEqual(
    toolList.map((item) => item.name).sort(),
    ['get_accounts_overview', 'set_budget'],
  );
  assert.equal(toolList.find((item) => item.name === 'get_accounts_overview').readOnly, true);
  assert.equal(toolList.find((item) => item.name === 'set_budget').readOnly, false);

  // 3. tools --schema returns schema for visible tools and rejects app-only tools.
  const schemaOk = await runCli(['tools', '--schema', 'get_accounts_overview'], baseEnv);
  assert.equal(schemaOk.code, 0, schemaOk.stderr);
  const schemaJson = JSON.parse(schemaOk.stdout);
  assert.equal(schemaJson.name, 'get_accounts_overview');
  assert.equal(schemaJson.inputSchema.properties.periodDays.type, 'integer');

  const schemaHidden = await runCli(['tools', '--schema', 'app_get_dashboard'], baseEnv);
  assert.notEqual(schemaHidden.code, 0);
  assert.match(schemaHidden.stderr, /not available or is app-only/i);

  // 4. call works for default structured JSON and --text mode.
  const callJson = await runCli(['call', 'get_accounts_overview', '{"periodDays":14}'], baseEnv);
  assert.equal(callJson.code, 0, callJson.stderr);
  const parsedCall = JSON.parse(callJson.stdout);
  assert.equal(parsedCall.text, 'mode:demo days:14');
  assert.deepEqual(parsedCall.data, { mode: 'demo', periodDays: 14 });

  const callText = await runCli(['call', 'get_accounts_overview', '{}', '--text'], baseEnv);
  assert.equal(callText.code, 0, callText.stderr);
  assert.equal(callText.stdout.trim(), 'mode:demo days:30');

  // Preview calls (without confirm: true) are permitted.
  const callPreview = await runCli(['call', 'set_budget', '{"category":"Dining"}'], baseEnv);
  assert.equal(callPreview.code, 0, callPreview.stderr);
  assert.equal(JSON.parse(callPreview.stdout).data.confirm, false);

  // 5. Refuses app_* tools.
  const callApp = await runCli(['call', 'app_get_dashboard', '{}'], baseEnv);
  assert.notEqual(callApp.code, 0);
  assert.match(callApp.stderr, /app-only/i);

  // 6. Forwards confirm: true to the server so the server's mode is authoritative.
  const callConfirm = await runCli(['call', 'set_budget', '{"category":"Dining","confirm":true}'], baseEnv);
  assert.equal(callConfirm.code, 0, callConfirm.stderr);
  assert.equal(JSON.parse(callConfirm.stdout).data.confirm, true);

  // 7. Refuses permissive remote.json on POSIX.
  if (process.platform !== 'win32') {
    const looseConfigPath = join(store.dataDir, 'remote-loose.json');
    fs.writeFileSync(looseConfigPath, JSON.stringify({ url: baseUrl, token: mcpToken }));
    fs.chmodSync(looseConfigPath, 0o644);
    const looseRes = await runCli(['health'], { ...baseEnv, PF_REMOTE_CONFIG: looseConfigPath });
    assert.notEqual(looseRes.code, 0);
    assert.match(looseRes.stderr, /chmod 600/);
  }

  // 8. Works with PF_REMOTE_URL + PF_MCP_KEY env vars without any remote.json file.
  const envRes = await runCli(['health'], {
    PF_REMOTE_URL: `${baseUrl}/mcp`,
    PF_MCP_KEY: mcpToken,
    PF_REMOTE_CONFIG: join(store.dataDir, 'does-not-exist.json'),
  });
  assert.equal(envRes.code, 0, envRes.stderr);
  assert.equal(JSON.parse(envRes.stdout).url, baseUrl);

  // 9. Refuses cross-origin --url or PF_REMOTE_URL overrides that would send a stored token elsewhere.
  const crossFlagFromFile = await runCli(['--url', 'https://evil.example.org', 'tools'], baseEnv);
  assert.notEqual(crossFlagFromFile.code, 0);
  assert.match(crossFlagFromFile.stderr, /different origin/i);

  const crossEnvFromFile = await runCli(['tools'], {
    ...baseEnv,
    PF_REMOTE_URL: 'https://evil.example.org',
  });
  assert.notEqual(crossEnvFromFile.code, 0);
  assert.match(crossEnvFromFile.stderr, /different origin/i);

  const crossFlagFromEnv = await runCli(['--url', 'https://evil.example.org', 'tools'], {
    PF_REMOTE_URL: baseUrl,
    PF_MCP_KEY: mcpToken,
    PF_REMOTE_CONFIG: join(store.dataDir, 'does-not-exist.json'),
  });
  assert.notEqual(crossFlagFromEnv.code, 0);
  assert.match(crossFlagFromEnv.stderr, /different origin/i);

  // Same-origin --url override is permitted.
  const sameOriginFlag = await runCli(['--url', `${baseUrl}/mcp`, 'tools'], baseEnv);
  assert.equal(sameOriginFlag.code, 0, sameOriginFlag.stderr);
});
