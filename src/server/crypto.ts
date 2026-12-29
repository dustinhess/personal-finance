/**
 * Local encryption helper for protecting bank access tokens, API keys, and
 * mTLS private keys stored in SQLite.
 *
 * Uses AES-256-GCM with a per-installation 32-byte master key. On macOS, the
 * master key is persisted in the user's login Keychain when accessible and falls
 * back gracefully to a mode-0600 keyfile inside the plugin's persistent data
 * directory (`${PLUGIN_DATA}`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Same override as backup.sh and restore.sh. The name goes into a `security -i` command line,
// so anything but a plain token is ignored.
const KEYCHAIN_SERVICE = /^[\w.-]+$/.test(process.env.PERSONAL_FINANCE_KEYCHAIN_SERVICE ?? '')
  ? process.env.PERSONAL_FINANCE_KEYCHAIN_SERVICE!
  : 'personal-finance';
const KEYCHAIN_ACCOUNT = 'local-master-key';
const KEYFILE_NAME = '.master.key';
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

// ---------------------------------------------------------------------------
// Master Key Management
// ---------------------------------------------------------------------------

type KeychainReadResult =
  | { status: 'found'; key: Buffer }
  | { status: 'not_found' }
  | { status: 'unavailable' };

export function isTempDataDir(dataDir: string): boolean {
  const resolved = path.resolve(dataDir);
  if (process.platform === 'darwin' && /^(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(resolved)) {
    return true;
  }
  const candidates = new Set([path.resolve(os.tmpdir()), '/tmp', '/private/tmp']);
  try {
    candidates.add(fs.realpathSync(os.tmpdir()));
  } catch {
    // Ignore if tmpdir cannot be resolved.
  }
  for (const tmp of candidates) {
    if (resolved === tmp || resolved.startsWith(`${tmp}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Loads or generates a 32-byte AES-256 master key.
 * Checks an existing keyfile first, then macOS Keychain (skipped for ephemeral
 * temp directories so tests never touch the user's login Keychain). If macOS
 * Keychain is temporarily unavailable (e.g., locked or sandboxed) on an existing
 * database, refuses to silently generate a new key that would strand encrypted tokens.
 */
export function loadOrCreateMasterKey(dataDir: string): Buffer {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyFilePath = path.join(dataDir, KEYFILE_NAME);
  const dbExists = fs.existsSync(path.join(dataDir, 'finance.db'));
  const useMacKeychain = process.platform === 'darwin' && !isTempDataDir(dataDir);

  // 1. Check existing local keyfile first so switching between keychain/sandbox
  //    never strands previously encrypted rows. Refuse to overwrite a malformed
  //    keyfile when an existing finance.db is already present.
  if (fs.existsSync(keyFilePath)) {
    const raw = fs.readFileSync(keyFilePath, 'utf8').trim();
    if (HEX_KEY_PATTERN.test(raw)) {
      try {
        fs.chmodSync(keyFilePath, 0o600); // Best-effort tighten if permissions drifted.
      } catch {
        // Ignore (read-only mounts, foreign owner).
      }
      return Buffer.from(raw, 'hex');
    }
    if (dbExists) {
      throw new Error(
        `Existing master keyfile at ${keyFilePath} is invalid or corrupted. Refusing to overwrite it while finance.db exists.`,
      );
    }
    // No database yet, so nothing is stranded: move the corrupt keyfile aside. Leaving it in
    // place would make every later launch refuse to start once finance.db exists.
    try {
      fs.renameSync(keyFilePath, `${keyFilePath}.invalid-${Date.now()}`);
    } catch {
      fs.rmSync(keyFilePath, { force: true });
    }
  }

  // 2. Try reading from macOS Keychain if on Darwin (non-temp dataDir).
  if (useMacKeychain) {
    const kc = readMacKeychain();
    if (kc.status === 'found') return kc.key;
    // If a database already exists and Keychain is locked/unavailable (not simply missing
    // the item), avoid generating a new keyfile that would permanently shadow Keychain.
    if (kc.status === 'unavailable' && dbExists) {
      throw new Error(
        'macOS Keychain is currently unavailable and an existing finance.db was found. Unlock your login Keychain and retry so stored SimpleFIN tokens are not stranded.',
      );
    }
  }

  // 3. Generate a fresh 256-bit key and persist it safely.
  const freshKey = crypto.randomBytes(32);
  const hex = freshKey.toString('hex');

  if (useMacKeychain) {
    if (writeMacKeychain(hex)) return freshKey;
    // Add failed (e.g., another process won the race and created the item first): prefer the
    // key that is already persisted so both processes encrypt with the same key.
    const raced = readMacKeychain();
    if (raced.status === 'found') return raced.key;
  }

  if (process.platform === 'darwin' && !useMacKeychain) {
    console.warn(
      `[personal-finance] Data directory ${dataDir} is under the OS temp directory, so the macOS Keychain is not used; the master key is saved to ${keyFilePath}.`,
    );
  }

  try {
    // `wx` fails if a concurrent process created the keyfile first; adopt its key instead.
    fs.writeFileSync(keyFilePath, hex, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (HEX_KEY_PATTERN.test(existing)) return Buffer.from(existing, 'hex');
    }
    throw err;
  }
  try {
    fs.chmodSync(keyFilePath, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  return freshKey;
}

function canAccessDefaultMacKeychain(): boolean {
  try {
    const out = execFileSync('security', ['default-keychain'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 2000,
    })
      .toString('utf8')
      .trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function readMacKeychain(): KeychainReadResult {
  try {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000 },
    )
      .toString('utf8')
      .trim();
    // Strict hex validation: `Buffer.from(x, 'hex')` silently truncates at the first bad char.
    // Treat a malformed existing entry as `unavailable` so we never silently overwrite it
    // when an existing database is present.
    return HEX_KEY_PATTERN.test(out)
      ? { status: 'found', key: Buffer.from(out, 'hex') }
      : { status: 'unavailable' };
  } catch (err) {
    // macOS `security` exits with status 44 (errSecItemNotFound) both when the item is absent
    // AND when a sandbox blocks access to login.keychain-db (printing
    // `SecKeychainSearchCreateFromAttributes` on stderr). Verify Keychain access before
    // treating exit 44 as a genuine `not_found`.
    const execErr = err as { status?: number | null; stderr?: Buffer | string };
    const stderr =
      typeof execErr.stderr === 'string'
        ? execErr.stderr
        : Buffer.isBuffer(execErr.stderr)
          ? execErr.stderr.toString('utf8')
          : '';
    const sandboxOrAccessError =
      /SecKeychainSearchCreateFromAttributes|default keychain could not be found|not permitted|interaction is not allowed/i.test(
        stderr,
      );
    if (execErr.status === 44 && !sandboxOrAccessError && canAccessDefaultMacKeychain()) {
      return { status: 'not_found' };
    }
    return { status: 'unavailable' };
  }
}

/**
 * Adds the key without `-U` so an existing item (created by a concurrent process, or holding a
 * key we could not read because Keychain was locked) is never silently overwritten.
 */
export function writeMacKeychain(hexKey: string, service = KEYCHAIN_SERVICE, account = KEYCHAIN_ACCOUNT): boolean {
  try {
    // The key goes to `security -i` on stdin: as an `-w` argument it would sit in the process
    // list, readable by other processes, while the tool runs.
    execFileSync('security', ['-i'], {
      input: `add-generic-password -s ${service} -a ${account} -w ${hexKey}\n`,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// AES-256-GCM Encrypt / Decrypt
// ---------------------------------------------------------------------------

/**
 * Encrypts a UTF-8 plaintext string into a versioned base64 payload:
 * `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`.
 */
export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) {
    throw new Error(`Invalid AES-256-GCM key length: expected 32 bytes, got ${key.length}.`);
  }
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a payload produced by `encryptSecret`. Returns `null` if the value
 * is empty or cannot be authenticated.
 */
export function decryptSecret(payload: string | null | undefined, key: Buffer): string | null {
  if (!payload || key.length !== 32) return null;
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;

  try {
    const iv = Buffer.from(parts[1], 'base64');
    const authTag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    // Reject truncated tags/IVs: Node otherwise accepts GCM tags as short as 4 bytes, which
    // would weaken authentication of tampered payloads.
    if (iv.length !== GCM_IV_BYTES || authTag.length !== GCM_TAG_BYTES) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}
