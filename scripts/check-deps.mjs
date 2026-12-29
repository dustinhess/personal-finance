// A checkout without its own node_modules (a new git worktree) resolves packages from a parent
// folder, which writes ../../../node_modules paths into dist/ and fails CI's stale-dist check.
import { existsSync } from 'node:fs';

if (!existsSync(new URL('../node_modules/.package-lock.json', import.meta.url))) {
  console.error('Build stopped: this checkout has no installed node_modules of its own. Run `npm ci` here, then build again.');
  process.exit(1);
}
