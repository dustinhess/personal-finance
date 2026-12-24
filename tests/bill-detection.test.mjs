import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, load } from './load.mjs';

const { normalizeBillMerchantKey } = await load('src/server/providers/importer.ts');

/** ISO date string `daysAgo` calendar days before today. */
function daysAgo(days) {
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** Creates an isolated temporary live FinanceStore with one checking account. */
async function makeStore(t) {
  const store = await createStore(t);
  store.setDataMode('live');
  const account = store.upsertManualAccount({
    institutionName: 'Demo Bank',
    name: 'Main Checking',
    type: 'depository',
    subtype: 'checking',
    currentBalance: 5000,
  });
  return { store, account };
}

function addTxn(store, account, id, date, merchantName, amount, category = 'Subscriptions', name = merchantName) {
  store.upsertTransaction({
    transactionId: id,
    accountId: account.accountId,
    itemId: account.itemId,
    name,
    merchantName,
    date,
    amount,
    category,
    categoryOverridden: true,
  });
}

test('missed monthly cycle is tolerated on 4+ charge series', async (t) => {
  const { store, account } = await makeStore(t);
  // 5 monthly charges with one skipped month (~60 day gap)
  addTxn(store, account, 'm1', daysAgo(150), 'Cloud Backup', -15.0, 'Subscriptions');
  addTxn(store, account, 'm2', daysAgo(120), 'Cloud Backup', -15.0, 'Subscriptions');
  addTxn(store, account, 'm3', daysAgo(90), 'Cloud Backup', -15.0, 'Subscriptions');
  // skip day 60
  addTxn(store, account, 'm4', daysAgo(30), 'Cloud Backup', -15.0, 'Subscriptions');
  addTxn(store, account, 'm5', daysAgo(2), 'Cloud Backup', -15.0, 'Subscriptions');

  const bill = store.getRecurringBills('live').find((b) => b.merchantName === 'Cloud Backup');
  assert.ok(bill, 'expected Cloud Backup to be detected despite 1 skipped month');
  assert.equal(bill.cadence, 'monthly');
  assert.equal(bill.occurrences, 5);
});

test('step-change price hike is tolerated as a single recurring bill', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'p1', daysAgo(125), 'StreamPlus', -10.0, 'Subscriptions');
  addTxn(store, account, 'p2', daysAgo(95), 'StreamPlus', -10.0, 'Subscriptions');
  addTxn(store, account, 'p3', daysAgo(65), 'StreamPlus', -10.0, 'Subscriptions');
  addTxn(store, account, 'p4', daysAgo(35), 'StreamPlus', -20.0, 'Subscriptions');
  addTxn(store, account, 'p5', daysAgo(5), 'StreamPlus', -20.0, 'Subscriptions');

  const bill = store.getRecurringBills('live').find((b) => b.merchantName === 'StreamPlus');
  assert.ok(bill, 'expected StreamPlus to survive a 2x promo-to-regular price jump');
  assert.equal(bill.cadence, 'monthly');
  assert.equal(bill.latestAmount, 20);
  assert.equal(bill.confidence, 'high');
});

test('760-day lookback detects annual renewals with 10% increase while ignoring stale monthly bills', async (t) => {
  const { store, account } = await makeStore(t);
  // Annual bill with prior renewal > 410 days ago and a 10% YoY increase
  addTxn(store, account, 'a1', daysAgo(500), 'Domain Registrar', -100.0, 'Subscriptions');
  addTxn(store, account, 'a2', daysAgo(135), 'Domain Registrar', -110.0, 'Subscriptions');

  // Stale monthly bill entirely outside the 410-day window
  addTxn(store, account, 's1', daysAgo(540), 'Old Monthly App', -12.0, 'Subscriptions');
  addTxn(store, account, 's2', daysAgo(510), 'Old Monthly App', -12.0, 'Subscriptions');
  addTxn(store, account, 's3', daysAgo(480), 'Old Monthly App', -12.0, 'Subscriptions');

  const bills = store.getRecurringBills('live');
  const annual = bills.find((b) => b.merchantName === 'Domain Registrar');
  assert.ok(annual, 'expected annual bill within 760-day window');
  assert.equal(annual.cadence, 'annual');

  const stale = bills.find((b) => b.merchantName === 'Old Monthly App');
  assert.equal(stale, undefined, 'expected stale >410d monthly bill to remain excluded');
});

test('known subscriptions above $75 are detected on 1 cycle while APPLE.COM/BILL stays capped at $75', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'k1', daysAgo(10), 'YouTube TV', -82.99, 'Subscriptions');
  addTxn(store, account, 'k2', daysAgo(12), 'Starlink', -120.0, 'Telecom');
  addTxn(store, account, 'ap1', daysAgo(14), 'Apple', -99.99, 'Subscriptions', 'APPLE.COM/BILL');

  const bills = store.getRecurringBills('live');
  assert.ok(bills.some((b) => b.merchantName === 'YouTube TV'), 'YouTube TV $82.99 should be detected');
  assert.ok(bills.some((b) => b.merchantName === 'Starlink'), 'Starlink $120 should be detected');
  assert.ok(!bills.some((b) => b.merchantName === 'Apple'), 'APPLE.COM/BILL $99.99 should stay excluded');
});

test('refunded charges are netted out before bill detection', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'r1', daysAgo(60), 'Widget Service', -49.0, 'Subscriptions');
  addTxn(store, account, 'r2', daysAgo(57), 'Widget Service', 49.0, 'Subscriptions');
  addTxn(store, account, 'r3', daysAgo(30), 'Widget Service', -49.0, 'Subscriptions');
  addTxn(store, account, 'r4', daysAgo(27), 'Widget Service', 49.0, 'Subscriptions');

  const bills = store.getRecurringBills('live');
  assert.equal(
    bills.some((b) => b.merchantName === 'Widget Service'),
    false,
    'expected refunded debits to be excluded from bill detection',
  );
});

test('normalized merchant grouping merges bank descriptor drift', async (t) => {
  assert.equal(
    normalizeBillMerchantKey('NETFLIX.COM *1A2B'),
    normalizeBillMerchantKey('NETFLIX.COM *9Z8Y'),
  );
  assert.equal(
    normalizeBillMerchantKey('APPLE.COM/BILL'),
    'apple.com/bill',
  );

  const { store, account } = await makeStore(t);
  addTxn(store, account, 'd1', daysAgo(90), 'NETFLIX.COM *1A2B', -15.49, 'Subscriptions');
  addTxn(store, account, 'd2', daysAgo(60), 'NETFLIX.COM *9Z8Y', -15.49, 'Subscriptions');
  addTxn(store, account, 'd3', daysAgo(30), 'NETFLIX.COM *4C5D', -15.49, 'Subscriptions');

  const bills = store.getRecurringBills('live').filter((b) => /netflix/i.test(b.merchantName));
  assert.equal(bills.length, 1, 'expected drifted Netflix descriptors to merge into 1 bill');
  assert.equal(bills[0].occurrences, 3);
});

test('single-cycle detection recognizes subscription names that end in a plus sign', async t => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'plus1', daysAgo(5), 'Apple TV+', -12, 'Entertainment');
  addTxn(store, account, 'plus2', daysAgo(5), 'Walmart+ Monthly', -13, 'Shopping');
  addTxn(store, account, 'retail', daysAgo(5), 'Walmart', -25, 'Shopping');
  assert.deepEqual(store.getRecurringBills('live').map(b => b.merchantName).sort(), ['Apple TV+', 'Walmart+ Monthly']);
});

test('borderline candidates appear in suggestedBills and not recurringBills', async (t) => {
  const { store, account } = await makeStore(t);
  // 2 monthly charges with ~12% amount variance (non-known-sub)
  addTxn(store, account, 'sg1', daysAgo(40), 'Local Cleaning Co', -100.0, 'Other');
  addTxn(store, account, 'sg2', daysAgo(10), 'Local Cleaning Co', -112.0, 'Other');
  // 1 recent charge in Utilities (non-known-sub)
  addTxn(store, account, 'sg3', daysAgo(8), 'Municipal Water Co', -65.0, 'Utilities');

  const bills = store.getRecurringBills('live');
  const suggested = store.getSuggestedBills('live');

  assert.equal(bills.some((b) => b.merchantName === 'Local Cleaning Co'), false);
  assert.equal(bills.some((b) => b.merchantName === 'Municipal Water Co'), false);

  assert.ok(suggested.some((b) => b.merchantName === 'Local Cleaning Co'));
  assert.ok(suggested.some((b) => b.merchantName === 'Municipal Water Co'));
});

test('resetRecurringRules clears all, action-filtered, or merchantKey-filtered rules and optionally manual bills', async (t) => {
  const { store } = await makeStore(t);
  store.setRecurringRule({ merchantKey: 'acme', action: 'dismissed', note: 'One-off' });
  store.setRecurringRule({ merchantKey: 'streamco', action: 'corrected', displayName: 'StreamCo', cadence: 'monthly', amount: 15 });
  store.setRecurringRule({ merchantKey: 'otherco', action: 'corrected', displayName: 'OtherCo', cadence: 'monthly', amount: 25 });
  store.upsertManualBill({ name: 'Gym', category: 'Health', cadence: 'monthly', amount: 40, nextDueDate: daysAgo(-10) });

  // Filter to a single merchant key (case-insensitive)
  const single = store.resetRecurringRules({ merchantKeys: ['STREAMCO'], includeManual: false }, 'live');
  assert.equal(single.deletedRules, 1);
  assert.equal(single.deletedManualBills, 0);
  assert.equal(store.getRecurringRules('live').length, 2);
  assert.ok(!store.getRecurringRules('live').some((r) => r.merchantKey === 'streamco'));

  // Filter to dismissed only
  const partial = store.resetRecurringRules({ actions: ['dismissed'], includeManual: false }, 'live');
  assert.equal(partial.deletedRules, 1);
  assert.equal(partial.deletedManualBills, 0);
  assert.equal(store.getRecurringRules('live').length, 1);
  assert.equal(store.getRecurringRules('live')[0].merchantKey, 'otherco');

  // Reset remaining rules + manual bills
  const full = store.resetRecurringRules({ includeManual: true }, 'live');
  assert.equal(full.deletedRules, 1);
  assert.equal(full.deletedManualBills, 1);
  assert.equal(store.getRecurringRules('live').length, 0);
  assert.equal(store.getRecurringBills('live').filter((b) => b.isManual).length, 0);
});

test('single-cycle descriptor with annual keyword is suggested as annual', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'ann1', daysAgo(5), 'Annual Membership Fee', -150.0, 'Subscriptions');

  const suggested = store.getSuggestedBills('live');
  const match = suggested.find((b) => b.merchantName === 'Annual Membership Fee');
  assert.ok(match, 'expected Annual Membership Fee in suggestedBills');
  assert.equal(match.cadence, 'annual');
  assert.equal(match.estimatedMonthly, 12.5);
});

test('saved dismiss rule stays effective when merchant descriptors drift', async (t) => {
  const { store, account } = await makeStore(t);
  store.setRecurringRule({ merchantKey: 'netflix.com *1a2b', action: 'dismissed', note: 'Canceled' });
  addTxn(store, account, 'dr1', daysAgo(90), 'NETFLIX.COM *1A2B', -15.49, 'Subscriptions');
  addTxn(store, account, 'dr2', daysAgo(60), 'NETFLIX.COM *9Z8Y', -15.49, 'Subscriptions');
  addTxn(store, account, 'dr3', daysAgo(30), 'NETFLIX.COM *4C5D', -15.49, 'Subscriptions');

  const bills = store.getRecurringBills('live').filter((b) => /netflix/i.test(b.merchantName));
  assert.equal(bills.length, 0, 'dismissed rule should suppress drifted Netflix charges');
});

test('distinct merchants do not collide under normalizeBillMerchantKey', () => {
  assert.notEqual(
    normalizeBillMerchantKey('City Water'),
    normalizeBillMerchantKey('City Electric'),
  );
  assert.notEqual(
    normalizeBillMerchantKey('Acme Store #100'),
    normalizeBillMerchantKey('Beta Store #100'),
  );
});

test('3+ steady charges with irregular monthly timing land in suggestedBills', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'ir1', daysAgo(92), 'Local Pool Service', -25.0, 'Other');
  addTxn(store, account, 'ir2', daysAgo(70), 'Local Pool Service', -25.0, 'Other'); // 22d
  addTxn(store, account, 'ir3', daysAgo(26), 'Local Pool Service', -25.0, 'Other'); // 44d
  addTxn(store, account, 'ir4', daysAgo(2), 'Local Pool Service', -25.0, 'Other');  // 24d

  assert.equal(
    store.getRecurringBills('live').some((b) => b.merchantName === 'Local Pool Service'),
    false,
  );
  assert.ok(
    store.getSuggestedBills('live').some((b) => b.merchantName === 'Local Pool Service'),
    'expected steady irregular monthly series in suggestedBills',
  );
});

test('out-of-window and mismatched refunds do not suppress a legitimate bill', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'rb1', daysAgo(90), 'Cloud Vault', -30.0, 'Subscriptions');
  addTxn(store, account, 'rb2', daysAgo(70), 'Cloud Vault', 30.0, 'Subscriptions'); // 20d later (out of window)
  addTxn(store, account, 'rb3', daysAgo(60), 'Cloud Vault', -30.0, 'Subscriptions');
  addTxn(store, account, 'rb4', daysAgo(57), 'Cloud Vault', 15.0, 'Subscriptions'); // partial mismatch
  addTxn(store, account, 'rb5', daysAgo(30), 'Cloud Vault', -30.0, 'Subscriptions');

  const bill = store.getRecurringBills('live').find((b) => b.merchantName === 'Cloud Vault');
  assert.ok(bill, 'expected Cloud Vault to remain detected');
  assert.equal(bill.occurrences, 3);
});

test('known subscription with annual keyword is detected on 1 cycle as annual', async (t) => {
  const { store, account } = await makeStore(t);
  addTxn(store, account, 'ka1', daysAgo(6), 'Amazon Prime Annual', -139.0, 'Subscriptions');

  const bill = store.getRecurringBills('live').find((b) => b.merchantName === 'Amazon Prime Annual');
  assert.ok(bill, 'expected Amazon Prime Annual to be detected on 1 cycle');
  assert.equal(bill.cadence, 'annual');
  assert.equal(bill.estimatedMonthly, 11.58);
});

test('MCP get_recurring_bills formats annual bills and reset_bill_decisions previews then applies', async (t) => {
  const store = await createStore(t);
  store.setDataMode('live');
  store.setAutoSyncFrequency('off');
  const account = store.upsertManualAccount({
    institutionName: 'Demo Bank',
    name: 'Main Checking',
    type: 'depository',
    subtype: 'checking',
    currentBalance: 5000,
  });
  store.upsertManualBill({
    name: 'Annual Water',
    category: 'Utilities',
    cadence: 'annual',
    amount: 120,
    nextDueDate: daysAgo(-15),
    accountName: account.name,
  });
  store.upsertTransaction({
    transactionId: 'mcp_sug_1',
    accountId: account.accountId,
    itemId: account.itemId,
    name: 'Regional Utility Co',
    merchantName: 'Regional Utility Co',
    date: daysAgo(5),
    amount: -55,
    category: 'Utilities',
    categoryOverridden: true,
  });
  store.setRecurringRule({ merchantKey: 'old_dismissed', action: 'dismissed', note: 'One-off' });
  store.setRecurringRule({ merchantKey: 'old_corrected', action: 'corrected', displayName: 'Old App', cadence: 'monthly', amount: 9 });

  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'bill-detection-mcp-test', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [outfile, `--data-dir=${store.dataDir}`],
    }),
  );

  // 1. get_recurring_bills formats annual bills as $X/yr (annual) and reports suggestedCount.
  const rec = await client.callTool({ name: 'get_recurring_bills', arguments: {} });
  assert.ok(!rec.isError, rec.content[0]?.text);
  assert.match(rec.content[0].text, /\$120\.00\/yr \(annual\)/);
  assert.doesNotMatch(rec.content[0].text, /avg \$10\.00\/mo, est \$10\.00\/mo/);
  assert.ok(rec.structuredContent.suggestedCount >= 1);

  // 2. reset_bill_decisions preview with merchantKeys only targets the matching rule.
  const singlePreview = await client.callTool({
    name: 'reset_bill_decisions',
    arguments: { merchantKeys: ['OLD_CORRECTED'], confirm: false },
  });
  assert.ok(!singlePreview.isError, singlePreview.content[0]?.text);
  assert.equal(singlePreview.structuredContent.preview, true);
  assert.equal(singlePreview.structuredContent.ruleCount, 1);
  assert.equal(singlePreview.structuredContent.rules[0].merchantKey, 'old_corrected');
  assert.equal(store.getRecurringRules('live').length, 2);

  // 3. reset_bill_decisions confirm with merchantKeys removes only that rule.
  const singleApplied = await client.callTool({
    name: 'reset_bill_decisions',
    arguments: { merchantKeys: ['OLD_CORRECTED'], confirm: true, previewId: singlePreview.structuredContent.previewId },
  });
  assert.ok(!singleApplied.isError, singleApplied.content[0]?.text);
  assert.equal(singleApplied.structuredContent.applied, true);
  assert.equal(singleApplied.structuredContent.deletedRules, 1);
  assert.equal(store.getRecurringRules('live').length, 1);
  assert.equal(store.getRecurringRules('live')[0].merchantKey, 'old_dismissed');

  // 4. reset_bill_decisions confirm without filters removes the remaining rule and returns fresh bills.
  const fullPreview = await client.callTool({ name: 'reset_bill_decisions', arguments: {} });
  const applied = await client.callTool({
    name: 'reset_bill_decisions',
    arguments: { confirm: true, previewId: fullPreview.structuredContent.previewId },
  });
  assert.ok(!applied.isError, applied.content[0]?.text);
  assert.equal(applied.structuredContent.applied, true);
  assert.equal(applied.structuredContent.deletedRules, 1);
  assert.ok(Array.isArray(applied.structuredContent.bills));
  assert.ok(Array.isArray(applied.structuredContent.suggestedBills));
  assert.equal(store.getRecurringRules('live').length, 0);
});
