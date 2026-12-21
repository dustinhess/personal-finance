import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore, load } from './load.mjs';

const { parseBankStatement } = await load('src/server/providers/importer.ts');
const parse = text => parseBankStatement(text, 'fixture');

test('a standalone Debit Amount column records spending', () => {
  const result = parse('Date,Description,Debit Amount\n2025-01-01,Cafe,15');
  assert.equal(result.transactions[0].amount, -15);
});

test('a zero placeholder cannot turn an unreadable debit or credit into a zero transaction', () => {
  const result = parse('Date,Description,Debit,Credit\n2025-01-01,Cafe,error,0\n2025-01-02,Pay,0,error\n2025-01-03,Cafe,5,0\n2025-01-04,Pay,,12');
  assert.deepEqual(result.transactions.map(t => t.amount), [-5, 12]);
  assert.equal(result.skippedRows, 2);
});

test('headerless descriptions preceding dates retain the first transaction', () => {
  const result = parse('Cafe,2025-01-01,-15\nGrocery,2025-01-02,-23');
  assert.deepEqual(result.transactions.map(t => [t.name, t.date, t.amount]), [
    ['Cafe', '2025-01-01', -15], ['Grocery', '2025-01-02', -23],
  ]);
});

test('misplaced commas cannot silently multiply amounts or balances', () => {
  const result = parse('Date,Description,Amount,Balance\n2025-01-01,Shop,"($1,234.56)",100\n2025-01-02,Cafe,"12,34",5\n2025-01-03,Pay,10,"15,00"');
  assert.deepEqual(result.transactions.map(t => t.amount), [-1234.56, 10]);
  assert.equal(result.skippedRows, 1);
  assert.equal(result.detectedBalance, 100);
});

test('an empty OFX import leaves the account balance and dashboard mode unchanged', async t => {
  const store = await createStore(t);
  const { accountId } = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 100, type: 'depository', subtype: 'checking',
  });
  store.setAutoSyncFrequency('off');
  store.setDataMode('demo');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'import-regression', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir],
  }));
  const statement = txn => client.callTool({ name: 'app_import_statement', arguments: {
    accountId, updateBalanceFromStatement: true,
    statementText: '<OFX>' + txn + '<LEDGERBAL><BALAMT>90</BALAMT></LEDGERBAL></OFX>',
  }});
  const balance = () => store.getAccounts('live').find(a => a.accountId === accountId).currentBalance;
  const empty = await statement('');
  assert.equal(empty.structuredContent.importedCount, 0);
  assert.deepEqual([balance(), store.getDataMode()], [100, 'demo']);
  const success = await statement('<STMTTRN><DTPOSTED>20250101<TRNAMT>-10<NAME>Cafe</STMTTRN>');
  assert.equal(success.structuredContent.importedCount, 1);
  assert.deepEqual([balance(), store.getDataMode()], [90, 'live']);
});

test('an overlapping import preserves repeated purchases and the canonical category', async t => {
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name:'Checking', institutionName:'Fixture', currentBalance:100, type:'depository', subtype:'checking',
  });
  store.setAutoSyncFrequency('off');
  store.upsertTransaction({transactionId:'bank-cafe', accountId:account.accountId, itemId:account.itemId,
    date:'2025-01-15', name:'Cafe', merchantName:'Cafe', amount:-10, category:'Dining'});
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({entryPoints:['src/server/index.ts'], bundle:true, platform:'node', format:'esm', outfile});
  const client = new Client({name:'overlap-regression',version:'1'});
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[outfile,'--data-dir='+store.dataDir]}));
  const importCsv = statementText => client.callTool({name:'app_import_statement',arguments:{
    accountId:account.accountId,statementText,
  }});
  const csv = 'Date,Description,Amount,Category\n2025-01-15,Cafe,-10,dining\n2025-01-15,Cafe,-10,dining';
  await t.test('mixed feeds preserve real repeated purchases and re-import stays idempotent', async () => {
    const beforeImport = Date.now();
    const first = await importCsv(csv);
    const refreshed = store.getAccounts('live').find(a => a.accountId === account.accountId);
    assert.equal(refreshed.updatedAt, account.updatedAt);
    assert.ok(Date.parse(refreshed.lastManualActivityAt) >= beforeImport);
    assert.equal(first.structuredContent.importedCount,1);
    assert.equal(first.structuredContent.alreadyPresentCount,1);
    const repeat = await importCsv(csv);
    assert.equal(repeat.structuredContent.importedCount,0);
    assert.equal(store.countTransactions('live'),2);
  });
  await t.test('case-insensitive source labels use exact dashboard categories', async () => {
    const result = await importCsv('Date,Description,Amount,Category\n2025-01-16,Vendor,-13,dining');
    assert.equal(result.structuredContent.importedCount,1);
    assert.equal(store.queryTransactions('live',{search:'Vendor'})[0].category,'Dining');
  });
});

test('semicolon-delimited decimal-comma CSVs with dotted dates import day-first', () => {
  const result = parse('Date;Description;Amount\n03.01.2025;Cafe;-1.234,56\n13.02.2025;Gehalt;2500,00');
  assert.deepEqual(result.transactions.map(t => [t.date, t.amount]), [['2025-01-03', -1234.56], ['2025-02-13', 2500]]);
  assert.equal(result.skippedRows, 0);
});

test('headerless semicolon decimal-comma rows import', () => {
  const result = parse('05.03.2025;Cafe;-4,50\n06.03.2025;Bakery;-3,20');
  assert.deepEqual(result.transactions.map(t => [t.date, t.amount]), [['2025-03-05', -4.5], ['2025-03-06', -3.2]]);
});

test('locale conversion preserves statement descriptions and legacy import IDs', () => {
  const result = parse('Date;Description;Memo;Amount;Balance\n03.01.2025;03.04.2025;4,50;-4,50;100,00');
  const [txn] = result.transactions;
  assert.equal(txn.name, '03.04.2025');
  assert.equal(txn.amount, -4.5);
  assert.equal(result.detectedBalance, 100);
  assert.equal(txn.transactionId, parse('Date,Description,Amount\n2025-01-03,2025-04-03,-4.50').transactions[0].transactionId);
});

test('statement balance dates guard the ledger and replace obsolete available cash', async t => {
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 500, availableBalance: 480,
    type: 'depository', subtype: 'checking',
  });
  const { accountId, itemId } = account;
  store.upsertTransaction({ transactionId: 'later-posted', accountId, itemId,
    date: '2025-02-03', name: 'Books', merchantName: 'Books', amount: -25, category: 'Other' });
  store.upsertTransaction({ transactionId: 'later-pending', accountId, itemId,
    date: '2025-02-05', name: 'Pending', merchantName: 'Pending', amount: -30, category: 'Other', pending: true });
  store.setAutoSyncFrequency('off');
  const client = new Client({ name: 'balance-date-regression', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ['dist/server.mjs', '--data-dir=' + store.dataDir] }));
  const importStatement = async (statementText, destination = accountId) => {
    const result = await client.callTool({ name: 'app_import_statement', arguments: {
      accountId: destination, statementText, updateBalanceFromStatement: true,
    } });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  };
  const getAccount = (id = accountId) => store.getAccounts('live').find(a => a.accountId === id);
  const old = await importStatement('Date,Description,Amount,Balance\n2025-02-01,Cafe,-10,90\n2025-02-04,Grocer,-20,');
  assert.equal(old.importedCount, 2);
  assert.equal(old.balanceUpdated, false);
  assert.match(old.balanceSkippedReason, /posted transaction/);
  assert.equal(getAccount().currentBalance, 500);

  const asOf = await importStatement('<OFX><STMTTRN><DTPOSTED>20250202<TRNAMT>-10<NAME>Shop</STMTTRN><LEDGERBAL><BALAMT>300<DTASOF>20250204</LEDGERBAL></OFX>');
  assert.equal(asOf.balanceUpdated, true);
  assert.deepEqual([getAccount().currentBalance, getAccount().availableBalance], [300, null]);

  store.upsertConnection({ itemId: 'bank-fixture', provider: 'simplefin', label: 'Fixture', status: 'connected' });
  store.upsertAccount({ accountId: 'bank-checking', itemId: 'bank-fixture', name: 'Bank Checking',
    type: 'depository', subtype: 'checking', currentBalance: 700, updatedAt: '2025-02-10T12:00:00.000Z' });
  const bank = await importStatement('Date,Description,Amount,Balance\n2025-02-08,Cafe,-10,100', 'bank-checking');
  assert.match(bank.balanceSkippedReason, /SimpleFIN balance/);
  assert.equal(getAccount('bank-checking').currentBalance, 700);
});

test('OFX entities decode exactly once', () => {
  const ofx = 'OFXHEADER:100\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20250105<TRNAMT>-5.00<FITID>1<NAME>A &amp;#38; B &amp;lt; C &amp; D</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';
  const result = parse(ofx);
  assert.equal(result.transactions[0].name, 'A &#38; B &lt; C & D');
});
