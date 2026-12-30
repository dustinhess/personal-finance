import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { load } from './load.mjs';

const migrations = () => load('src/server/migrations.ts');
const version = (db) => db.prepare('PRAGMA user_version').get().user_version;
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-mig-'));
  const db = new DatabaseSync(join(dir, 'finance.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, backup: version => join(dir, `finance.db.pre-v${version}.bak`) };
}

test('a new database is migrated without a backup, and re-running is a no-op', async (t) => {
  const { runMigrations, MIGRATIONS } = await migrations();
  const { db, backup } = open(t);
  runMigrations(db);
  runMigrations(db);
  assert.equal(version(db), MIGRATIONS.at(-1).version);
  assert.ok(columns(db, 'transactions').includes('rule_excluded'));
  assert.ok(columns(db, 'accounts').includes('statement_balance_date'));
  assert.equal(existsSync(backup(MIGRATIONS.at(-1).version)), false);
});

test('an unversioned database is backed up, upgraded and keeps its rows', async (t) => {
  const { runMigrations, MIGRATIONS } = await migrations();
  const { db, backup } = open(t);
  db.exec(`
    CREATE TABLE category_budgets (category TEXT NOT NULL, is_demo INTEGER NOT NULL DEFAULT 0,
      monthly_limit REAL NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (category, is_demo));
    INSERT INTO category_budgets VALUES ('Groceries', 0, 500, '2025-01-01');
  `);
  runMigrations(db);
  const row = db.prepare('SELECT * FROM category_budgets').get();
  assert.deepEqual([row.category, row.monthly_limit, row.period], ['Groceries', 500, 'monthly']);
  const old = new DatabaseSync(backup(MIGRATIONS.at(-1).version), { readOnly: true });
  assert.equal(version(old), 0);
  assert.equal(columns(old, 'category_budgets').includes('period'), false);
  old.close();
});

test('a version 1 account retains its balance and starts without a statement date', async t => {
  const { runMigrations, MIGRATIONS } = await migrations();
  const { db } = open(t);
  runMigrations(db, MIGRATIONS.filter(migration => migration.version <= 1));
  db.exec(`
    INSERT INTO items (item_id, provider, institution_id, institution_name)
    VALUES ('fixture-item', 'manual', 'fixture-bank', 'Fixture Bank');
    INSERT INTO accounts (account_id, item_id, name, type, subtype, current_balance, updated_at)
    VALUES ('fixture-account', 'fixture-item', 'Checking', 'depository', 'checking', 123, '2025-01-01');
  `);
  runMigrations(db);
  const row = db.prepare('SELECT current_balance, statement_balance_date FROM accounts').get();
  assert.deepEqual([row.current_balance, row.statement_balance_date], [123, null]);
});

test('a failing migration rolls back and leaves the last good version', async (t) => {
  const { runMigrations, MIGRATIONS } = await migrations();
  const { db } = open(t);
  const lastGood = MIGRATIONS.at(-1).version;
  const bad = {
    version: lastGood + 1,
    name: 'bad',
    up: (d) => {
      d.exec('CREATE TABLE half_done (x)');
      throw new Error('boom');
    },
  };
  assert.throws(() => runMigrations(db, [...MIGRATIONS, bad]), /\(bad\) failed/);
  assert.equal(version(db), lastGood);
  assert.equal(columns(db, 'half_done').length, 0);
});

test('a database from a newer build is refused', async (t) => {
  const { runMigrations } = await migrations();
  const { db } = open(t);
  db.exec('PRAGMA user_version = 99');
  assert.throws(() => runMigrations(db), /newer than this build/);
});

test('upgrading preserves existing MCP keys without an expiration', async t => {
  const { runMigrations, MIGRATIONS } = await migrations();
  const { db } = open(t);
  runMigrations(db, MIGRATIONS.filter(migration => migration.version <= 9));
  db.exec("INSERT INTO mcp_keys (key_id, token_hash, label, created_at) VALUES ('old', 'fixture', 'Example', '2026-01-01')");
  runMigrations(db);
  const row = db.prepare("SELECT token_hash, expires_at FROM mcp_keys WHERE key_id = 'old'").get();
  assert.equal(row.token_hash, 'fixture');
  assert.equal(row.expires_at, null);
});
