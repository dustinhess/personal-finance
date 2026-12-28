import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildSync } from 'esbuild';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Tests never look up real host names. This is a documentation address that counts as public.
dns.promises.lookup = async () => [{ address: '203.0.113.10', family: 4 }];

const modules = new Map();

// Use the same bundler as the MCP server, without modifying the shipped dist files.
export async function load(entry) {
  if (!modules.has(entry)) {
    const dir = mkdtempSync(join(tmpdir(), 'pf-module-'));
    const outfile = join(dir, 'module.mjs');
    try {
      buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile });
      modules.set(entry, await import(pathToFileURL(outfile).href));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return modules.get(entry);
}

export async function createStore(t) {
  const { FinanceStore } = await load('src/server/store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pf-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Always supply an isolated key so tests never access the login Keychain.
  writeFileSync(join(dir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });
  const store = new FinanceStore(dir);
  t.after(() => store.db.close());
  return store;
}

// An app that can show approval prompts. The user accepts each one unless `answer` says otherwise.
export function approvingClient(name, answer = () => ({ action: 'accept', content: {} })) {
  const client = new Client({ name, version: '1' }, { capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => answer(params));
  return client;
}
