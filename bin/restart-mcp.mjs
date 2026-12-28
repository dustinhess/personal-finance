#!/usr/bin/env node
/**
 * Cross-agent CLI to restart live Personal Finance MCP supervisor processes.
 *
 * Discovers running `mcp-supervisor.mjs` instances in `/tmp/personal-finance-mcp-<uid>`
 * (or `PERSONAL_FINANCE_SUPERVISOR_DIR`), sends `SIGUSR2` to each live supervisor,
 * and waits for its reload counter to increment.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertPrivateDir, registryDir } from './registry.mjs';

// ---------------------------------------------------------------------------
// Configuration & Helpers
// ---------------------------------------------------------------------------

const strict = process.argv.includes('--strict');
const TIMEOUT_MS = 5000;
const POLL_MS = 50;

/** Probes whether `pid` is alive, permission-blocked (`EPERM`), or dead. */
export function probeProcess(pid, killFn = process.kill) {
  try {
    killFn(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EPERM') {
      return 'eperm';
    }
    return 'dead';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Discovery & Restart Loop
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(registryDir)) {
    console.log(
      '[restart-mcp] No running Personal Finance MCP supervisor found. Restart personal-finance_personal-finance once from Antigravity MCP Servers settings to attach the supervisor.',
    );
    process.exit(strict ? 1 : 0);
  }

  try {
    assertPrivateDir(registryDir);
  } catch (err) {
    console.error(`[restart-mcp] ${err.message}`);
    process.exit(1);
  }

  // Unreadable entries are deleted below, so only consider files that a supervisor names.
  const entries = fs.readdirSync(registryDir).filter((f) => /^\d+\.json$/.test(f));
  const liveTargets = [];
  const blockedTargets = [];

  for (const name of entries) {
    const filePath = path.join(registryDir, name);
    const info = readJsonSafe(filePath);
    if (!info || typeof info.pid !== 'number') {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup races.
      }
      continue;
    }

    const state = probeProcess(info.pid);
    if (state === 'dead') {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup races.
      }
      continue;
    }
    if (state === 'eperm') {
      blockedTargets.push({ filePath, info });
      continue;
    }
    liveTargets.push({ filePath, info });
  }

  for (const { info } of blockedTargets) {
    console.error(
      `[restart-mcp] Permission denied (EPERM) signaling supervisor pid=${info.pid}; registry file preserved. Retry outside the sandbox.`,
    );
  }

  if (liveTargets.length === 0) {
    if (blockedTargets.length > 0) {
      process.exit(1);
    }
    console.log(
      '[restart-mcp] No running Personal Finance MCP supervisor found. Restart personal-finance_personal-finance once from Antigravity MCP Servers settings to attach the supervisor.',
    );
    process.exit(strict ? 1 : 0);
  }

  let failed = blockedTargets.length;
  for (const target of liveTargets) {
    const { filePath, info } = target;
    const prevReloads = typeof info.reloads === 'number' ? info.reloads : 0;
    try {
      process.kill(info.pid, 'SIGUSR2');
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'EPERM') {
        console.error(
          `[restart-mcp] Permission denied (EPERM) signaling supervisor pid=${info.pid}; registry file preserved. Retry outside the sandbox.`,
        );
      } else {
        console.error(`[restart-mcp] Failed to signal supervisor pid=${info.pid}:`, err);
      }
      failed += 1;
      continue;
    }

    const deadline = Date.now() + TIMEOUT_MS;
    let updated = null;
    while (Date.now() < deadline) {
      const current = readJsonSafe(filePath);
      if (current && typeof current.reloads === 'number' && current.reloads > prevReloads) {
        updated = current;
        break;
      }
      await sleep(POLL_MS);
    }

    if (updated) {
      console.log(
        `[restart-mcp] Restarted supervisor pid=${info.pid} (new childPid=${updated.childPid}, reloads=${updated.reloads}).`,
      );
    } else {
      console.error(
        `[restart-mcp] Timed out waiting for supervisor pid=${info.pid} to reload.`,
      );
      failed += 1;
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('[restart-mcp] Error:', err);
    process.exit(1);
  });
}
