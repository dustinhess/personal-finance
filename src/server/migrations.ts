/**
 * Numbered schema migrations for finance.db, tracked in `PRAGMA user_version`.
 *
 * To change the schema, append a migration with the next number. Never edit or
 * reorder one that has shipped: existing databases will not run it again.
 */
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

/**
 * Everything that predates versioning. Databases from then are all at user_version 0
 * with differing columns, so this one checks before it creates or alters anything.
 */
function baseline(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS items (
      item_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      institution_id TEXT NOT NULL,
      institution_name TEXT NOT NULL,
      accent_color TEXT NOT NULL DEFAULT '#0ea5e9',
      encrypted_access_token TEXT,
      transactions_cursor TEXT,
      status TEXT NOT NULL DEFAULT 'connected',
      last_error TEXT,
      last_synced_at TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      institution_name TEXT,
      accent_color TEXT,
      name TEXT NOT NULL,
      official_name TEXT,
      mask TEXT,
      type TEXT NOT NULL,
      subtype TEXT NOT NULL,
      type_overridden INTEGER NOT NULL DEFAULT 0,
      current_balance REAL NOT NULL DEFAULT 0,
      raw_balance REAL,
      available_balance REAL,
      credit_limit REAL,
      currency TEXT NOT NULL DEFAULT 'USD',
      updated_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      duplicate_override TEXT,
      buffer_low REAL,
      FOREIGN KEY (item_id) REFERENCES items(item_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS holdings (
      holding_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      description TEXT NOT NULL,
      shares REAL NOT NULL DEFAULT 0,
      market_value REAL NOT NULL DEFAULT 0,
      cost_basis REAL,
      purchase_price REAL,
      current_price REAL,
      day_change REAL,
      day_change_pct REAL,
      price_updated_at TEXT,
      price_source TEXT,
      currency TEXT NOT NULL DEFAULT 'USD',
      is_demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS transactions (
      transaction_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      date TEXT NOT NULL,
      name TEXT NOT NULL,
      merchant_name TEXT NOT NULL,
      amount REAL NOT NULL,
      category TEXT NOT NULL DEFAULT 'Other',
      pending INTEGER NOT NULL DEFAULT 0,
      payment_channel TEXT NOT NULL DEFAULT 'other',
      is_demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_txn_mode_date ON transactions (is_demo, date DESC);
    CREATE INDEX IF NOT EXISTS idx_txn_account ON transactions (account_id, date DESC);
    CREATE INDEX IF NOT EXISTS idx_acc_mode ON accounts (is_demo, type);
    CREATE INDEX IF NOT EXISTS idx_hold_mode ON holdings (is_demo, account_id);

    CREATE TABLE IF NOT EXISTS recurring_rules (
      merchant_key TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      action TEXT NOT NULL,
      display_name TEXT,
      category TEXT,
      cadence TEXT,
      amount REAL,
      note TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (merchant_key, is_demo)
    );

    CREATE TABLE IF NOT EXISTS account_snapshots (
      account_id TEXT NOT NULL,
      snapshot_date TEXT NOT NULL,
      balance REAL NOT NULL,
      available_balance REAL,
      type TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (account_id, snapshot_date),
      FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_snap_mode_date ON account_snapshots (is_demo, snapshot_date ASC);

    CREATE TABLE IF NOT EXISTS merchant_category_rules (
      merchant_key TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL,
      exclude_from_spending INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (merchant_key, is_demo)
    );

    CREATE TABLE IF NOT EXISTS category_budgets (
      category TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      monthly_limit REAL NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (category, is_demo)
    );

    CREATE TABLE IF NOT EXISTS manual_recurring_bills (
      bill_id TEXT PRIMARY KEY,
      is_demo INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      cadence TEXT NOT NULL,
      amount REAL NOT NULL,
      next_due_date TEXT NOT NULL,
      account_name TEXT NOT NULL DEFAULT 'Manual',
      note TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_categories (
      name TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'custom',
      created_at TEXT NOT NULL,
      PRIMARY KEY (name, is_demo)
    );

    CREATE TABLE IF NOT EXISTS symbol_price_history (
      symbol TEXT NOT NULL,
      price_date TEXT NOT NULL,
      close_price REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      is_demo INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (symbol, price_date, is_demo)
    );

    CREATE INDEX IF NOT EXISTS idx_sph_mode_sym_date
      ON symbol_price_history (is_demo, symbol, price_date ASC);

    CREATE TABLE IF NOT EXISTS transaction_splits (
      split_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      note TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (transaction_id) REFERENCES transactions(transaction_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_txn_splits_txn
      ON transaction_splits (transaction_id);

    CREATE TABLE IF NOT EXISTS recurring_bill_links (
      bill_key TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      link_type TEXT NOT NULL,
      link_value TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (bill_key, is_demo, link_type, link_value)
    );

    CREATE INDEX IF NOT EXISTS idx_bill_links_mode
      ON recurring_bill_links (is_demo, bill_key);

    CREATE TABLE IF NOT EXISTS alert_states (
      alert_id TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unread',
      read_at TEXT,
      dismissed_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (alert_id, is_demo)
    );
  `);

  const holdCols = new Set(
    (
      db.prepare('PRAGMA table_info(holdings)').all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!holdCols.has('current_price')) {
    db.exec('ALTER TABLE holdings ADD COLUMN current_price REAL;');
  }
  if (!holdCols.has('day_change')) {
    db.exec('ALTER TABLE holdings ADD COLUMN day_change REAL;');
  }
  if (!holdCols.has('day_change_pct')) {
    db.exec('ALTER TABLE holdings ADD COLUMN day_change_pct REAL;');
  }
  if (!holdCols.has('price_updated_at')) {
    db.exec('ALTER TABLE holdings ADD COLUMN price_updated_at TEXT;');
  }
  if (!holdCols.has('price_source')) {
    db.exec('ALTER TABLE holdings ADD COLUMN price_source TEXT;');
  }

  const txnCols = new Set(
    (
      db.prepare('PRAGMA table_info(transactions)').all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!txnCols.has('category_overridden')) {
    db.exec('ALTER TABLE transactions ADD COLUMN category_overridden INTEGER NOT NULL DEFAULT 0;');
  }
  if (!txnCols.has('note')) {
    db.exec('ALTER TABLE transactions ADD COLUMN note TEXT;');
  }
  if (!txnCols.has('exclude_from_spending')) {
    db.exec('ALTER TABLE transactions ADD COLUMN exclude_from_spending INTEGER NOT NULL DEFAULT 0;');
  }
  if (!txnCols.has('tags')) {
    db.exec('ALTER TABLE transactions ADD COLUMN tags TEXT;');
  }

  // Forward-compatible column migrations for existing finance.db files.
  const accCols = new Set(
    (
      db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!accCols.has('institution_name')) {
    db.exec('ALTER TABLE accounts ADD COLUMN institution_name TEXT;');
  }
  if (!accCols.has('accent_color')) {
    db.exec('ALTER TABLE accounts ADD COLUMN accent_color TEXT;');
  }
  if (!accCols.has('type_overridden')) {
    db.exec('ALTER TABLE accounts ADD COLUMN type_overridden INTEGER NOT NULL DEFAULT 0;');
  }
  if (!accCols.has('duplicate_override')) {
    db.exec('ALTER TABLE accounts ADD COLUMN duplicate_override TEXT;');
  }
  if (!accCols.has('buffer_low')) {
    db.exec('ALTER TABLE accounts ADD COLUMN buffer_low REAL;');
  }
  if (!accCols.has('last_seen_at')) {
    db.exec('ALTER TABLE accounts ADD COLUMN last_seen_at TEXT;');
    // Start the clock now so existing accounts are never flagged stale by the upgrade itself.
    db.prepare('UPDATE accounts SET last_seen_at = ?').run(new Date().toISOString());
  }
  if (!accCols.has('raw_balance')) {
    db.exec('ALTER TABLE accounts ADD COLUMN raw_balance REAL;');
    // Backfill SimpleFIN raw signed balance so reclassifying across `credit`, `loan`,
    // and asset types remains lossless even before the next SimpleFIN sync.
    db.exec(`
      UPDATE accounts
      SET raw_balance = CASE
        WHEN type = 'credit' THEN -current_balance
        WHEN type = 'loan' THEN -ABS(current_balance)
        ELSE current_balance
      END
      WHERE is_demo = 0
        AND raw_balance IS NULL
        AND item_id IN (SELECT item_id FROM items WHERE provider = 'simplefin');
    `);
  }

  // Smarter budgets (rollover, annual). Defaults keep existing budgets monthly with no rollover.
  const budgetCols = new Set(
    (
      db.prepare('PRAGMA table_info(category_budgets)').all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!budgetCols.has('period')) {
    db.exec("ALTER TABLE category_budgets ADD COLUMN period TEXT NOT NULL DEFAULT 'monthly';");
  }
  if (!budgetCols.has('annual_limit')) {
    db.exec('ALTER TABLE category_budgets ADD COLUMN annual_limit REAL;');
  }
  if (!budgetCols.has('rollover')) {
    db.exec('ALTER TABLE category_budgets ADD COLUMN rollover INTEGER NOT NULL DEFAULT 0;');
  }
  if (!budgetCols.has('rollover_since')) {
    db.exec('ALTER TABLE category_budgets ADD COLUMN rollover_since TEXT;');
  }

  // Pattern category rules and the columns that track what they changed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pattern_category_rules (
      rule_id TEXT PRIMARY KEY,
      is_demo INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      name TEXT,
      match_text TEXT,
      match_mode TEXT NOT NULL DEFAULT 'contains',
      min_amount REAL,
      max_amount REAL,
      direction TEXT NOT NULL DEFAULT 'any',
      account_id TEXT,
      set_category TEXT,
      add_tags TEXT,
      set_exclude INTEGER NOT NULL DEFAULT 0,
      set_display_name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pattern_rules_mode ON pattern_category_rules (is_demo, position);
  `);
  const ruleCols = new Set(
    (db.prepare('PRAGMA table_info(transactions)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!ruleCols.has('display_name')) db.exec('ALTER TABLE transactions ADD COLUMN display_name TEXT;');
  if (!ruleCols.has('rule_category_id')) db.exec('ALTER TABLE transactions ADD COLUMN rule_category_id TEXT;');
  if (!ruleCols.has('rule_tags')) db.exec('ALTER TABLE transactions ADD COLUMN rule_tags TEXT;');
  if (!ruleCols.has('rule_excluded')) {
    db.exec('ALTER TABLE transactions ADD COLUMN rule_excluded INTEGER NOT NULL DEFAULT 0;');
  }
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline', up: baseline },
  {
    version: 2,
    name: 'statement balance dates',
    up: db => db.exec('ALTER TABLE accounts ADD COLUMN statement_balance_date TEXT;'),
  },
  {
    version: 3,
    name: 'dividend reinvestment pairing',
    up: db => db.exec('ALTER TABLE transactions ADD COLUMN drip_role TEXT;'),
  },
  {
    version: 4,
    name: 'webauthn passkeys',
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS webauthn_credentials (
        credential_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports TEXT,
        label TEXT NOT NULL DEFAULT 'Passkey',
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
    `),
  },
  {
    version: 5,
    name: 'passkey roles and enrollment invites',
    up: db => db.exec(`
      ALTER TABLE webauthn_credentials ADD COLUMN role TEXT NOT NULL DEFAULT 'owner';

      CREATE TABLE IF NOT EXISTS webauthn_invites (
        invite_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'readonly',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by_credential_id TEXT
      );
    `),
  },
  {
    version: 6,
    name: 'revoked web sessions',
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS revoked_sessions (
        session_id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
    `),
  },
  {
    version: 7,
    name: 'session activity and passkey verification history',
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS session_activity (
        session_id TEXT PRIMARY KEY,
        last_active INTEGER NOT NULL
      );
      ALTER TABLE webauthn_credentials ADD COLUMN last_uv INTEGER;
    `),
  },
  {
    version: 8,
    name: 'app-generated MCP keys',
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_keys (
        key_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'readonly',
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
    `),
  },
  {
    version: 9,
    name: 'owning passkey of each MCP key',
    up: db => db.exec('ALTER TABLE mcp_keys ADD COLUMN created_by TEXT;'),
  },
  {
    version: 10,
    name: 'optional MCP key expiration',
    up: db => db.exec('ALTER TABLE mcp_keys ADD COLUMN expires_at TEXT;'),
  },
];

const userVersion = (db: DatabaseSync): number =>
  Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

/** Copies an existing database aside before upgrading it. */
function backUp(db: DatabaseSync, target: string): void {
  if (existsSync(target)) return; // Keep the earliest copy: it predates any attempt.
  const temp = `${target}.${process.pid}.tmp`;
  rmSync(temp, { force: true });
  db.prepare('VACUUM INTO ?').run(temp);
  chmodSync(temp, 0o600);
  renameSync(temp, target);
}

/**
 * Applies pending migrations. Each commits together with its version number, so a
 * failure leaves the database at the last version that completed.
 */
export function runMigrations(db: DatabaseSync, migrations: Migration[] = MIGRATIONS): void {
  const latest = migrations.at(-1)?.version ?? 0;
  const current = userVersion(db);
  if (current > latest) {
    throw new Error(
      `finance.db is at schema version ${current}, newer than this build supports (${latest}). Update the plugin.`,
    );
  }
  if (current === latest) return;

  const file = db.location();
  if (file && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
    backUp(db, `${file}.pre-v${latest}.bak`);
  }

  for (const migration of migrations) {
    // IMMEDIATE takes the write lock first, so a second process waits and then sees the new version.
    db.exec('BEGIN IMMEDIATE');
    try {
      if (userVersion(db) < migration.version) {
        migration.up(db);
        db.exec(`PRAGMA user_version = ${Math.trunc(migration.version)}`);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`finance.db migration ${migration.version} (${migration.name}) failed`, { cause: err });
    }
  }
}
