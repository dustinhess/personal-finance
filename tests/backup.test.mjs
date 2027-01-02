import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, linkSync, readFileSync, writeFileSync, readdirSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore, load } from './load.mjs';

test('restore rejects symbolic and hard links before touching the destination', async t => {
  const store = await createStore(t);
  const dir = store.dataDir;
  const dest = join(dir, 'restored');
  const archive = join(dir, 'archive.tar.gz');
  mkdirSync(dest);
  const db = join(dir, 'finance.db');
  symlinkSync('finance.db', join(dir, '.passphrase'));
  linkSync(db, join(dir, 'manifest.json'));
  for (const member of ['.passphrase', 'manifest.json']) {
    execFileSync('tar', ['-czf', archive, '-C', dir, 'finance.db', member]);
    assert.throws(() => execFileSync('bash', ['restore.sh', archive, '--data-dir', dest, '--yes', '--skip-key'],
      { stdio: 'pipe' }), /only regular files/);
    assert.deepEqual(readdirSync(dest), []);
  }
});

test('backup restores WAL data and key, rejects incorrect passphrases and saves the previous database', async t => {
  const store = await createStore(t);
  const { FinanceStore } = await load('src/server/store.ts');
  const dir = store.dataDir;
  const dest = join(dir, 'restored');
  const archive = join(dir, 'archive.tar.gz');
  const pass = join(dir, 'pass');
  const opts = {stdio: 'pipe', env: {...process.env, HOME: dir}};
  store.setSetting('test', 'from WAL');
  store.setSetting('web_session_secret', 'ab'.repeat(32));
  writeFileSync(pass, 'temporary test secret');
  execFileSync('bash', ['backup.sh', '--data-dir', dir, '--out', archive, '--passphrase-file', pass], opts);
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(!members.includes('restore.sh'), 'a script inside an unauthenticated archive must not be offered to run');
  mkdirSync(dest);
  const key = join(dest, '.master.key');
  writeFileSync(key, 'a'.repeat(64));
  const previous = new FinanceStore(dest);
  previous.setSetting('test', 'older');
  previous.db.close();
  const restore = () => execFileSync('bash', ['restore.sh', archive, '--data-dir', dest,
    '--yes', '--keyfile', '--passphrase-file', pass], opts);
  const original = readFileSync(join(dest, 'finance.db'));
  writeFileSync(pass, 'wrong');
  assert.throws(restore, /decrypt|passphrase/i);
  assert.deepEqual(readFileSync(join(dest, 'finance.db')), original);
  assert.equal(readFileSync(key, 'utf8'), 'a'.repeat(64));
  writeFileSync(pass, 'temporary test secret');
  restore();
  assert.deepEqual(readFileSync(key), readFileSync(join(dir, '.master.key')));
  const safety = readdirSync(dest).find(name => name.startsWith('finance.db.pre-restore-'));
  assert.ok(safety);
  const restored = new FinanceStore(dest);
  try {
    assert.equal(restored.getSetting('test'), 'from WAL');
    assert.equal(restored.getSetting('web_session_secret'), null);
    assert.ok(!readFileSync(join(dest, 'finance.db')).includes('ab'.repeat(32)), 'no leftover copy in free pages');
  } finally {
    restored.db.close();
  }
});

test('restore without sqlite3 captures uncheckpointed writes in its safety backup', async t => {
  const store = await createStore(t);
  const dir = store.dataDir;
  const archive = join(dir, 'archive.tar.gz');
  const dest = join(dir, 'restored');
  mkdirSync(dest);
  store.setSetting('test', 'archived value');
  execFileSync('bash', ['backup.sh', '--data-dir', dir, '--out', archive, '--no-key']);

  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.setSetting('test', 'newer value only in WAL');
  for (const file of ['finance.db', 'finance.db-wal']) {
    copyFileSync(join(dir, file), join(dest, file));
  }
  const shellSetup = join(dir, 'restore-env.sh');
  writeFileSync(shellSetup, `command() {
  if [[ "$1" == "-v" && "$2" == sqlite3 ]]; then return 1; fi
  builtin command "$@"
}
`);
  execFileSync('bash', ['restore.sh', archive, '--data-dir', dest, '--yes', '--skip-key'], {
    env: { ...process.env, BASH_ENV: shellSetup },
  });
  const safety = readdirSync(dest).find(name => name.startsWith('finance.db.pre-restore-'));
  assert.ok(safety);
  const saved = new DatabaseSync(join(dest, safety), { readOnly: true });
  try {
    assert.equal(saved.prepare("SELECT value FROM settings WHERE key = 'test'").get().value, 'newer value only in WAL');
  } finally {
    saved.close();
  }
});

test('backup and restore honor the same PF_DATA_DIR override as the container', async t => {
  const store = await createStore(t);
  const dir = store.dataDir;
  const archive = join(dir, 'archive.tar.gz');
  const dest = join(dir, 'recovered');
  const env = { ...process.env, HOME: dir, PERSONAL_FINANCE_DATA_DIR: join(dir, 'unused') };
  store.setSetting('test', 'container');
  execFileSync('bash', ['backup.sh', '--out', archive, '--no-key'], { env: { ...env, PF_DATA_DIR: dir } });
  execFileSync('bash', ['restore.sh', archive, '--yes', '--skip-key'], { env: { ...env, PF_DATA_DIR: dest } });
  const db = new DatabaseSync(join(dest, 'finance.db'), { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'test'").get().value, 'container');
});

test('backup rejects invalid PERSONAL_FINANCE_KEYCHAIN_SERVICE and handles quotes in data dir', async t => {
  const store = await createStore(t);
  const dir = store.dataDir;
  const quotedDir = join(dir, "bob's data");
  mkdirSync(quotedDir);
  copyFileSync(join(dir, 'finance.db'), join(quotedDir, 'finance.db'));
  const archive = join(dir, 'quoted.tar.gz');

  assert.throws(
    () => execFileSync('bash', ['backup.sh', '--data-dir', quotedDir, '--out', archive, '--no-key'], {
      env: { ...process.env, PERSONAL_FINANCE_KEYCHAIN_SERVICE: 'bad;service' },
      stdio: 'pipe',
    }),
    /Invalid PERSONAL_FINANCE_KEYCHAIN_SERVICE/,
  );

  execFileSync('bash', ['backup.sh', '--data-dir', quotedDir, '--out', archive, '--no-key'], { stdio: 'pipe' });
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'manifest.json'], { encoding: 'utf8' }));
  assert.equal(manifest.dataDir, quotedDir);
});

test('backup fails with a clear error when neither node nor sqlite3 is available', async t => {
  const store = await createStore(t);
  const dir = store.dataDir;
  const archive = join(dir, 'missing-tools.tar.gz');
  const shellSetup = join(dir, 'no-db-tools.sh');
  writeFileSync(shellSetup, `command() {
  if [[ "$1" == "-v" && ( "$2" == node || "$2" == sqlite3 ) ]]; then return 1; fi
  builtin command "$@"
}
`);
  assert.throws(
    () => execFileSync('bash', ['backup.sh', '--data-dir', dir, '--out', archive, '--no-key'], {
      env: { ...process.env, BASH_ENV: shellSetup },
      stdio: 'pipe',
    }),
    /requires node.*or sqlite3/,
  );
});
