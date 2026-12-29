import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from './load.mjs';

test('a newer demo dataset reseeds demo rows and leaves live data and demo budgets alone', async t => {
  const { FinanceStore } = await load('src/server/store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pf-demo-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.master.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

  // Stand in for an install seeded by an older version.
  const old = new FinanceStore(dir);
  const seeded = old.countTransactions('demo');
  old.upsertManualAccount({ accountId: 'manual_own', institutionName: 'Example Bank', name: 'Own', type: 'depository', subtype: 'checking', currentBalance: 10 });
  old.setCategoryBudget('Groceries', 999, 'demo');
  old.db.exec(`DELETE FROM transactions WHERE is_demo = 1 AND merchant_name = 'Maple Studio';
    DELETE FROM category_budgets WHERE is_demo = 1 AND category = 'Utilities';
    DELETE FROM settings WHERE key = 'demo_data_version';`);
  const live = () => old.db.prepare('SELECT account_id, current_balance FROM accounts WHERE is_demo = 0').all();
  const before = live();
  assert.equal(before.length, 1);
  old.db.close();

  const next = new FinanceStore(dir);
  t.after(() => next.db.close());
  assert.equal(next.countTransactions('demo'), seeded);
  const budgets = Object.fromEntries(next.db.prepare(
    'SELECT category, monthly_limit FROM category_budgets WHERE is_demo = 1').all().map(r => [r.category, r.monthly_limit]));
  assert.deepEqual([budgets.Groceries, budgets.Utilities], [999, 200]);
  assert.deepEqual(next.db.prepare('SELECT account_id, current_balance FROM accounts WHERE is_demo = 0').all(), before);
});
