#!/usr/bin/env node
/**
 * Transparent stdio MCP supervisor for Personal Finance.
 *
 * Owns the stdio pipe to the host (Antigravity, Claude Code, Codex, etc.) and
 * spawns `dist/server.mjs` as a child process. On `SIGUSR2`, it cleanly
 * restarts the child, replays the cached MCP `initialize` / `initialized`
 * handshake, flushes any buffered client messages, and notifies the host of
 * updated tools and resources.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration & Registry State
// ---------------------------------------------------------------------------

const serverEntry = process.argv[2];
const serverArgs = process.argv.slice(3);

if (!serverEntry) {
  console.error('[mcp-supervisor] Usage: mcp-supervisor.mjs <server-entry> [args...]');
  process.exit(1);
}

const uid = typeof process.getuid === 'function' ? process.getuid() : 'default';
const registryDir =
  process.env.PERSONAL_FINANCE_SUPERVISOR_DIR?.trim() ||
  path.join('/tmp', `personal-finance-mcp-${uid}`);
const registryFile = path.join(registryDir, `${process.pid}.json`);

const startedAt = new Date().toISOString();
let reloads = 0;
let reloadedAt = null;
let child = null;
let shuttingDown = false;
let restarting = false;
let restartQueued = false;

// Cached MCP handshake lines from the host so we can re-initialize new children.
let initRequestLine = null;
let initRequestId = undefined;
let initializedNotificationLine = null;

// Buffered host lines received while a restart is in progress.
const pendingClientLines = [];

// ---------------------------------------------------------------------------
// Registry File Helpers
// ---------------------------------------------------------------------------

function writeRegistry() {
  try {
    fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    const payload = {
      pid: process.pid,
      childPid: child?.pid ?? null,
      serverEntry,
      startedAt,
      reloadedAt,
      reloads,
    };
    const tmpFile = `${registryFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpFile, registryFile);
  } catch (err) {
    console.error('[mcp-supervisor] Failed to write registry:', err);
  }
}

function removeRegistry() {
  try {
    fs.unlinkSync(registryFile);
  } catch {
    // Ignore ENOENT or cleanup races on exit.
  }
}

// ---------------------------------------------------------------------------
// Line-Buffered Stream Helpers
// ---------------------------------------------------------------------------

function createLineReader(onLine) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.toString('utf8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        onLine(line);
      }
      idx = buffer.indexOf('\n');
    }
  };
}

function sendToHost(objOrLine) {
  if (!process.stdout || process.stdout.destroyed || !process.stdout.writable) return;
  const line = typeof objOrLine === 'string' ? objOrLine : JSON.stringify(objOrLine);
  try {
    process.stdout.write(`${line}\n`);
  } catch (err) {
    if (err && err.code === 'EPIPE') return;
    console.error(`[mcp-supervisor] Failed to write to host stdout: ${err?.message ?? err}`);
  }
}

function sendToChild(line) {
  if (child && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    try {
      child.stdin.write(`${line}\n`);
    } catch (err) {
      if (err && err.code === 'EPIPE') return;
      console.error(`[mcp-supervisor] Failed to write to child stdin: ${err?.message ?? err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Child Lifecycle & Handshake Replay
// ---------------------------------------------------------------------------

function stopChild(targetChild) {
  return new Promise((resolve) => {
    if (!targetChild || targetChild.exitCode !== null || targetChild.signalCode !== null) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    targetChild.once('exit', done);
    try {
      targetChild.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      targetChild.kill('SIGTERM');
    } catch {
      done();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        targetChild.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      // Wait briefly for the OS to reap the killed child so SQLite locks clear.
      setTimeout(done, 150).unref();
    }, 2000);
  });
}

function resolveReloadExecutable() {
  try {
    fs.accessSync(process.execPath, fs.constants.X_OK);
    return process.execPath;
  } catch {
    // A package-manager upgrade can remove the running process's versioned Node path.
    // Check the replacement from the launcher's PATH before stopping the current child.
    return execFileSync('node', ['-e', "require('node:sqlite'); process.stdout.write(process.execPath);"], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 2000,
    });
  }
}

function spawnChild({ executable = process.execPath, isReload = false } = {}) {
  const nextChild = spawn(executable, [serverEntry, ...serverArgs], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: process.env,
  });
  child = nextChild;
  writeRegistry();

  let childSwallowInitResponseId = isReload && initRequestLine ? initRequestId : undefined;

  const onChildLine = createLineReader((line) => {
    if (child !== nextChild) return;
    if (childSwallowInitResponseId !== undefined) {
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id === childSwallowInitResponseId && ('result' in msg || 'error' in msg)) {
          childSwallowInitResponseId = undefined;
          return;
        }
      } catch {
        // Non-JSON line; forward as-is.
      }
    }
    sendToHost(line);
  });

  nextChild.stdout.on('data', onChildLine);
  nextChild.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') return;
    if (child !== nextChild || restarting || shuttingDown) return;
    console.error(`[mcp-supervisor] Child stdout error: ${err?.message ?? err}`);
  });
  nextChild.stdin?.on('error', (err) => {
    if (err && err.code === 'EPIPE') return;
    if (child !== nextChild || restarting || shuttingDown) return;
    console.error(`[mcp-supervisor] Child stdin error: ${err?.message ?? err}`);
  });
  nextChild.on('error', (err) => {
    if (child !== nextChild || restarting || shuttingDown) return;
    console.error(`[mcp-supervisor] Failed to run child process: ${err?.message ?? err}`);
    removeRegistry();
    process.exit(1);
  });

  nextChild.on('exit', (code, signal) => {
    if (child !== nextChild || restarting || shuttingDown) {
      return;
    }
    console.error(
      `[mcp-supervisor] Child exited unexpectedly (code=${code}, signal=${signal}); exiting.`,
    );
    removeRegistry();
    process.exit(code ?? 1);
  });

  if (isReload && initRequestLine) {
    sendToChild(initRequestLine);
    if (initializedNotificationLine) {
      sendToChild(initializedNotificationLine);
    }
  }
}

async function performRestart() {
  if (shuttingDown) return;
  if (restarting) {
    restartQueued = true;
    return;
  }
  restarting = true;
  try {
    let executable;
    try {
      executable = resolveReloadExecutable();
    } catch (err) {
      console.error('[mcp-supervisor] Could not find a usable Node executable for reload:', err.message);
      return;
    }
    const previousChild = child;
    await stopChild(previousChild);
    if (shuttingDown) return;

    spawnChild({ executable, isReload: true });

    while (pendingClientLines.length > 0) {
      const line = pendingClientLines.shift();
      sendToChild(line);
    }

    sendToHost({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    sendToHost({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });

    reloads += 1;
    reloadedAt = new Date().toISOString();
    writeRegistry();
  } finally {
    restarting = false;
    if (restartQueued && !shuttingDown) {
      restartQueued = false;
      void performRestart();
    }
  }
}

// ---------------------------------------------------------------------------
// Host Stdin & Signal Handling
// ---------------------------------------------------------------------------

const onHostLine = createLineReader((line) => {
  try {
    const msg = JSON.parse(line);
    if (msg && msg.method === 'initialize' && initRequestLine === null) {
      initRequestLine = line;
      initRequestId = msg.id;
    } else if (
      msg &&
      msg.method === 'notifications/initialized' &&
      initializedNotificationLine === null
    ) {
      initializedNotificationLine = line;
    }
  } catch {
    // Ignore parse errors; forward raw line.
  }

  if (restarting) {
    pendingClientLines.push(line);
  } else {
    sendToChild(line);
  }
});

process.stdin.on('data', onHostLine);
process.stdin.on('error', (err) => {
  if (err && err.code === 'EPIPE') return;
  console.error(`[mcp-supervisor] Host stdin error: ${err?.message ?? err}`);
  void shutdown(0);
});
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    void shutdown(0);
    return;
  }
  console.error(`[mcp-supervisor] Host stdout error: ${err?.message ?? err}`);
  void shutdown(1);
});

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopChild(child);
  removeRegistry();
  process.exit(exitCode);
}

process.stdin.on('end', () => void shutdown(0));
process.stdin.on('close', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
process.on('SIGUSR2', () => {
  void performRestart();
});

// Start initial server child.
spawnChild({ isReload: false });
