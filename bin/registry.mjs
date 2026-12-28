/**
 * Location of the supervisor registry, shared by `mcp-supervisor.mjs` and `restart-mcp.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';

const uid = typeof process.getuid === 'function' ? process.getuid() : null;

export const registryDir =
  process.env.PERSONAL_FINANCE_SUPERVISOR_DIR?.trim() ||
  path.join('/tmp', `personal-finance-mcp-${uid ?? 'default'}`);

/**
 * Throws unless `dir` is a real directory that only this user can write to. Any local user can
 * create the default path in /tmp first, as a symlink or as a directory that they control.
 */
export function assertPrivateDir(dir) {
  if (uid === null) return;
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new Error(`${dir} is not a private directory of this user. Check who made it, then remove it.`);
  }
}
