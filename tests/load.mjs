import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildSync } from 'esbuild';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Tests never look up real host names. A real public address (example.com) stands in,
// since documentation ranges such as TEST-NET-3 are now blocked as reserved.
dns.promises.lookup = async () => [{ address: '93.184.216.34', family: 4 }];

// Exercise the socket lookup, then use each test's existing fetch fixture for the HTTP response.
https.request = (url, options, onResponse) => {
  const req = new EventEmitter();
  req.end = () => {
    options.lookup(url.hostname, { all: true }, async (error) => {
      if (error) return req.emit('error', error);
      try {
        if (!globalThis.fetch.mock) throw new Error('Network disabled in tests');
        const res = await globalThis.fetch(url.href, options);
        const body = res.body ? Readable.fromWeb(res.body) : Readable.from([]);
        onResponse(Object.assign(body, { statusCode: res.status, headers: Object.fromEntries(res.headers) }));
      } catch (err) {
        req.emit('error', err);
      }
    });
  };
  return req;
};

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
