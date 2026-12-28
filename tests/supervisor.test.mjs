import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { assertPrivateDir } from '../bin/registry.mjs';
import { probeProcess } from '../bin/restart-mcp.mjs';

const execFileAsync = promisify(execFile);

/**
 * Spawns `bin/mcp-supervisor.mjs` wrapping a lightweight dummy stdio MCP server
 * that reads a version string from a temp file on startup, then verifies:
 * 1. Initial `initialize` + `tools/call` returns v1.
 * 2. Running `bin/restart-mcp.mjs` reloads the child over the same stdio pipe,
 *    emits `notifications/tools/list_changed` & `notifications/resources/list_changed`,
 *    and subsequent `tools/call` returns v2.
 * 3. Requests sent while `SIGUSR2` is in flight are buffered and answered by the new child.
 * 4. Reload survives removal of the original Node binary's path after an upgrade.
 */
test('mcp-supervisor restarts child on restart-mcp and buffers in-flight requests', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-supervisor-test-'));
  const supervisorDir = path.join(tmpDir, 'reg');
  const versionFile = path.join(tmpDir, 'version.txt');
  const dummyServer = path.join(tmpDir, 'dummy-server.mjs');
  const initialNodePath = path.join(tmpDir, 'original-node');
  const replacementNodeDir = path.join(tmpDir, 'bin');
  const replacementNodePath = path.join(replacementNodeDir, 'node');
  const simulatedExecPath = path.join(tmpDir, 'exec-path.mjs');
  fs.symlinkSync(process.execPath, initialNodePath);
  fs.mkdirSync(replacementNodeDir);
  fs.symlinkSync(process.execPath, replacementNodePath);
  // Model a long-running process whose versioned executable path can disappear.
  fs.writeFileSync(simulatedExecPath, `process.execPath = ${JSON.stringify(initialNodePath)};`);

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  fs.writeFileSync(versionFile, 'v1', 'utf8');
  fs.writeFileSync(
    dummyServer,
    `
import fs from 'node:fs';
const version = fs.readFileSync(${JSON.stringify(versionFile)}, 'utf8').trim();
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx = buf.indexOf('\\n');
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { version, pid: process.pid } }) + '\\n');
      }
    }
    idx = buf.indexOf('\\n');
  }
});
`,
    'utf8',
  );

  const supervisor = spawn(
    process.execPath,
    ['--import', simulatedExecPath, path.resolve('bin/mcp-supervisor.mjs'), dummyServer],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PATH: replacementNodeDir, PERSONAL_FINANCE_SUPERVISOR_DIR: supervisorDir },
    },
  );

  t.after(() => {
    supervisor.kill('SIGTERM');
  });

  const messages = [];
  let outBuf = '';
  supervisor.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx = outBuf.indexOf('\n');
    while (idx !== -1) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
      idx = outBuf.indexOf('\n');
    }
  });

  const waitForMessage = async (predicate, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(messages)}`);
  };

  // 1. Initialize handshake + initial tools/call -> v1
  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
  );
  const initResp = await waitForMessage((m) => m.id === 1);
  assert.equal(initResp.result.protocolVersion, '2024-11-05');

  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
  );
  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ping' } })}\n`,
  );
  const call1 = await waitForMessage((m) => m.id === 2);
  assert.equal(call1.result.version, 'v1');

  // 2. Bump version to v2 and restart via bin/restart-mcp.mjs
  fs.writeFileSync(versionFile, 'v2', 'utf8');
  const { stdout } = await execFileAsync(process.execPath, [path.resolve('bin/restart-mcp.mjs')], {
    env: { ...process.env, PERSONAL_FINANCE_SUPERVISOR_DIR: supervisorDir },
  });
  assert.match(stdout, /Restarted supervisor pid=\d+ .*reloads=1/);

  // Verify list_changed notifications were emitted
  await waitForMessage((m) => m.method === 'notifications/tools/list_changed');
  await waitForMessage((m) => m.method === 'notifications/resources/list_changed');

  // 3. Subsequent tools/call -> v2 with new child PID
  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping' } })}\n`,
  );
  const call2 = await waitForMessage((m) => m.id === 3);
  assert.equal(call2.result.version, 'v2');
  assert.notEqual(call2.result.pid, call1.result.pid);

  // 4. Send SIGUSR2 and send a tools/call while restarting -> buffered and answered by v3
  fs.writeFileSync(versionFile, 'v3', 'utf8');
  supervisor.kill('SIGUSR2');
  await new Promise((r) => setTimeout(r, 15));
  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ping' } })}\n`,
  );
  const call3 = await waitForMessage((m) => m.id === 4);
  assert.equal(call3.result.version, 'v3');

  fs.unlinkSync(initialNodePath);
  fs.writeFileSync(versionFile, 'v4', 'utf8');
  const reload = await execFileAsync(process.execPath, [path.resolve('bin/restart-mcp.mjs'), '--strict'], {
    env: { ...process.env, PERSONAL_FINANCE_SUPERVISOR_DIR: supervisorDir },
  });
  assert.match(reload.stdout, /reloads=3/);
  supervisor.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ping' } })}\n`,
  );
  const call4 = await waitForMessage((m) => m.id === 5);
  assert.equal(call4.result.version, 'v4');
  assert.notEqual(call4.result.pid, call3.result.pid);
});

test('probeProcess distinguishes alive, eperm, and dead processes', () => {
  assert.equal(probeProcess(123, () => true), 'alive');
  assert.equal(
    probeProcess(123, () => {
      const err = new Error('Operation not permitted');
      err.code = 'EPERM';
      throw err;
    }),
    'eperm',
  );
  assert.equal(
    probeProcess(123, () => {
      const err = new Error('No such process');
      err.code = 'ESRCH';
      throw err;
    }),
    'dead',
  );
});

test('restart-mcp preserves registry file and exits non-zero on EPERM', async (t) => {
  if (probeProcess(1) !== 'eperm') {
    t.skip('Requires non-root environment where signaling PID 1 returns EPERM');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-restart-eperm-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const regFile = path.join(tmpDir, '1.json');
  const payload = JSON.stringify({ pid: 1, childPid: 2, reloads: 0 });
  fs.writeFileSync(regFile, payload, 'utf8');

  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [path.resolve('bin/restart-mcp.mjs')], {
        env: { ...process.env, PERSONAL_FINANCE_SUPERVISOR_DIR: tmpDir },
      }),
    (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /EPERM/);
      assert.match(err.stderr, /preserved/);
      return true;
    },
  );

  assert.equal(fs.existsSync(regFile), true);
  assert.equal(fs.readFileSync(regFile, 'utf8'), payload);
});

test('the registry is refused unless it is a private directory of this user', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-registry-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const real = path.join(tmpDir, 'real');
  const link = path.join(tmpDir, 'link');
  const shared = path.join(tmpDir, 'shared');
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, link);
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);

  assert.doesNotThrow(() => assertPrivateDir(real));
  assert.throws(() => assertPrivateDir(link), /not a private directory/);
  assert.throws(() => assertPrivateDir(shared), /not a private directory/);
  // Root owns the filesystem root, and only root passes the owner check there.
  if (process.getuid() !== 0) assert.throws(() => assertPrivateDir('/'), /not a private directory/);

  // restart-mcp must not delete anything through a planted link.
  fs.writeFileSync(path.join(real, '1.json'), '{}');
  const restart = (dir) => execFileAsync(process.execPath, [path.resolve('bin/restart-mcp.mjs')], {
    env: { ...process.env, PERSONAL_FINANCE_SUPERVISOR_DIR: dir },
  });
  await assert.rejects(restart(link), (err) => err.code === 1 && /not a private directory/.test(err.stderr));
  assert.ok(fs.existsSync(path.join(real, '1.json')));

  // In its own directory it clears stale entries only, never other JSON files.
  fs.writeFileSync(path.join(real, 'settings.json'), '{}');
  await restart(real);
  assert.deepEqual(fs.readdirSync(real), ['settings.json']);
});

test('the supervisor never writes through a planted registry link but still serves', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-registry-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const real = path.join(tmpDir, 'real');
  const link = path.join(tmpDir, 'link');
  const server = path.join(tmpDir, 'server.mjs');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  fs.writeFileSync(server, "process.stdin.on('data', (chunk) => process.stdout.write(chunk));");

  const supervisor = spawn(process.execPath, [path.resolve('bin/mcp-supervisor.mjs'), server], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PERSONAL_FINANCE_SUPERVISOR_DIR: link },
  });
  t.after(() => supervisor.kill('SIGKILL'));
  let stderr = '';
  supervisor.stderr.on('data', (chunk) => { stderr += chunk; });

  supervisor.stdin.write('{"id":1}\n');
  const [reply] = await once(supervisor.stdout, 'data');
  assert.equal(String(reply), '{"id":1}\n');
  assert.deepEqual(fs.readdirSync(real), []);
  supervisor.stdin.end();
  await once(supervisor, 'exit');
  assert.match(stderr, /not a private directory/);
});
