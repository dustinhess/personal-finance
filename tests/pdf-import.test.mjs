import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { parseStatementAny } = await load('src/server/providers/importer.ts');

/** Minimal text-only PDF: one Helvetica line per entry, absolute positions. */
function makePdf(lines) {
  const esc = s => s.replace(/[\\()]/g, m => `\\${m}`);
  const stream = lines.map(([x, y, t]) => `BT /F1 10 Tf ${x} ${y} Td (${esc(t)}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return `pdf-base64:${Buffer.from(out, 'latin1').toString('base64')}`;
}

const rows = (y0, items) => items.flatMap(([d, n, a, b], i) => [
  [40, y0 - i * 16, d], [100, y0 - i * 16, n], [380, y0 - i * 16, a], [470, y0 - i * 16, b],
]);

test('text PDF yields transactions, signs reconciled to the running balance, and a balance', async () => {
  const pdf = makePdf([
    [40, 760, 'Checking Statement January 2026'],
    [40, 740, 'Date  Description  Amount  Balance'],
    ...rows(720, [
      ['01/05/2026', 'PAYROLL ACME INC', '2,000.00', '3,000.00'],
      ['01/06/2026', 'STARBUCKS STORE 12', '5.25', '2,994.75'],
      ['01/07/2026', 'TRADER JOES', '(40.00)', '2,954.75'],
    ]),
  ]);
  const r = await parseStatementAny(pdf, 'acct');
  assert.equal(r.format, 'pdf');
  assert.deepEqual(r.transactions.map(t => [t.date, t.amount]), [
    ['2026-01-05', 2000], ['2026-01-06', -5.25], ['2026-01-07', -40],
  ]);
  assert.equal(r.detectedBalance, 2954.75);
});

test('date, description and amount on separate lines still parse as one transaction', async () => {
  const pdf = makePdf([
    [40, 760, 'Checking Statement January 2026'],
    [40, 720, '01/05/2026'], [40, 706, 'PAYROLL ACME INC'], [40, 692, '2,000.00'], [40, 678, '3,000.00'],
    [40, 650, '01/06/2026'], [40, 636, 'STARBUCKS STORE 12'], [40, 622, '5.25'], [40, 608, '2,994.75'],
  ]);
  const r = await parseStatementAny(pdf, 'acct');
  assert.deepEqual(r.transactions.map(t => [t.date, t.amount]), [['2026-01-05', 2000], ['2026-01-06', -5.25]]);
  assert.equal(r.detectedBalance, 2994.75);
});

test('same PDF re-parsed yields identical ids (dedupe-safe)', async () => {
  const pdf = makePdf(rows(720, [['01/05/2026', 'COFFEE', '-4.00', '96.00']]));
  const a = await parseStatementAny(pdf, 'acct');
  const b = await parseStatementAny(pdf, 'acct');
  assert.equal(a.transactions[0].transactionId, b.transactions[0].transactionId);
});

test('overlapping PDF reads leave process logging intact', async () => {
  const originalLog = console.log;
  const pdf = makePdf(rows(720, [['01/05/2026', 'COFFEE', '-4.00', '96.00']]));
  const parsed = await Promise.all([parseStatementAny(pdf, 'a'), parseStatementAny(pdf, 'b')]);
  assert.ok(parsed.every(result => result.detectedBalance === 96));
  assert.equal(console.log, originalLog);
});

test('closing balance falls back to summary text when rows have no running balance', async () => {
  const pdf = makePdf([
    [40, 760, 'Ending Balance  $1,234.56'],
    [40, 700, 'Withdrawals'],
    [40, 680, '02/01/2026'], [100, 680, 'RENT PAYMENT'], [380, 680, '900.00'],
  ]);
  const r = await parseStatementAny(pdf, 'acct');
  assert.equal(r.transactions[0].amount, -900);
  assert.equal(r.detectedBalance, 1234.56);
});

test('image-only / empty-text PDFs fail clearly', async () => {
  await assert.rejects(parseStatementAny(makePdf([]), 'acct'), /no readable text layer/);
});

test('non-PDF bytes are rejected', async () => {
  await assert.rejects(parseStatementAny(`pdf-base64:${Buffer.from('hello world not a pdf').toString('base64')}`, 'a'), /not a valid PDF/);
});

test('PDF preview saves nothing, import dedupes on re-import, and stdout stays clean (bundled server)', async t => {
  const { join } = await import('node:path');
  const { buildSync } = await import('esbuild');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { createStore } = await import('./load.mjs');
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 1, type: 'depository', subtype: 'checking',
  });
  store.setAutoSyncFrequency('off');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'pdf-import', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir] }));
  const statementText = makePdf(rows(720, [
    ['01/05/2026', 'PAYROLL ACME INC', '2,000.00', '3,000.00'],
    ['01/06/2026', 'STARBUCKS STORE 12', '5.25', '2,994.75'],
  ]));
  const args = { accountId: account.accountId, statementText, updateBalanceFromStatement: true };
  const preview = await client.callTool({ name: 'app_preview_statement', arguments: args });
  assert.equal(preview.structuredContent.format, 'pdf');
  assert.equal(preview.structuredContent.newCount, 2);
  assert.equal(store.countTransactions('live'), 0);
  const first = await client.callTool({ name: 'app_import_statement', arguments: args });
  assert.equal(first.structuredContent.importedCount, 2);
  assert.equal(store.getAccounts('live').find(a => a.accountId === account.accountId).currentBalance, 2994.75);
  const again = await client.callTool({ name: 'app_preview_statement', arguments: args });
  assert.equal(again.structuredContent.newCount, 0);
  const repeat = await client.callTool({ name: 'app_import_statement', arguments: args });
  assert.equal(repeat.structuredContent.importedCount, 0);
  await assert.rejects(client.callTool({ name: 'app_preview_statement', arguments: { ...args, statementText: makePdf([]) } }).then(r => { if (r.isError) throw new Error(r.content[0].text); }), /no readable text layer/);
});

// Synthetic (not real) retirement-plan summary: no transactions, wrapped fund names around number rows.
const summaryPdf = () => makePdf([
  [40, 760, 'Example Employee Savings Plan'],
  [40, 740, 'Statement for the Period 12/01/2026 to 12/15/2026'],
  [40, 720, 'Account Summary'],
  [40, 704, 'Beginning Balance  $1,000.00'],
  [40, 690, 'Ending Balance  $900.00'],
  [40, 660, 'Investment Detail'],
  [40, 646, 'Investment  Beginning Balance  Contributions  Distributions  Transfers  Gain/Loss  Ending Balance'],
  [40, 630, 'Sample'],
  [40, 620, 'Growth'], [100, 620, '$600.00  $0.00  $0.00  $0.00  $-50.00  $550.00'],
  [40, 610, 'Fund A'],
  [40, 590, 'Example Bond'], [200, 590, '$400.00  $0.00  $0.00  $0.00  $-50.00  $350.00'],
  [40, 580, 'Index'],
  [40, 560, 'Total  $1,000.00  $0.00  $0.00  $0.00  $-100.00  $900.00'],
]);

test('summary-only PDF yields balance, statement date, and the funds invested in', async () => {
  const r = await parseStatementAny(summaryPdf(), 'acct');
  assert.equal(r.transactions.length, 0);
  assert.equal(r.detectedBalance, 900);
  assert.equal(r.statementDate, '2026-12-15');
  assert.deepEqual(r.funds.map(f => [f.name, f.endingBalance]), [['Sample Growth Fund A', 550], ['Example Bond Index', 350]]);
});

test('summary PDF updates the balance only when asked and rejects an older closing balance', async t => {
  const { join } = await import('node:path');
  const { buildSync } = await import('esbuild');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { createStore } = await import('./load.mjs');
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: '401k', institutionName: 'Plan', currentBalance: 1, type: 'investment', subtype: '401k',
  });
  store.setAutoSyncFrequency('off');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'pdf-summary', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir] }));
  const statementText = summaryPdf();
  const preview = await client.callTool({ name: 'app_preview_statement', arguments: { accountId: account.accountId, statementText } });
  assert.equal(preview.structuredContent.funds.length, 2);
  const without = await client.callTool({ name: 'app_import_statement', arguments: { accountId: account.accountId, statementText } });
  assert.equal(without.structuredContent.ok, false);
  const bal = () => store.getAccounts('live').find(a => a.accountId === account.accountId).currentBalance;
  assert.equal(bal(), 1);
  const withBal = await client.callTool({ name: 'app_import_statement', arguments: { accountId: account.accountId, statementText, updateBalanceFromStatement: true } });
  assert.equal(withBal.structuredContent.balanceUpdated, true);
  assert.equal(bal(), 900);
  const older = await client.callTool({ name: 'app_import_statement', arguments: {
    accountId: account.accountId, updateBalanceFromStatement: true,
    statementText: makePdf([
      [40, 760, 'Example Employee Savings Plan'],
      [40, 740, 'Statement for the Period 11/01/2026 to 11/30/2026'],
      [40, 690, 'Ending Balance  $700.00'],
    ]),
  } });
  assert.equal(older.structuredContent.balanceUpdated, false);
  assert.match(older.structuredContent.balanceSkippedReason, /previously imported balance/);
  assert.equal(bal(), 900);
});

test('a statement running from December into January moves the yearless dates to the next year', async () => {
  const pdf = makePdf([
    [40, 760, 'Checking Statement December 2025'],
    [40, 740, 'Date  Description  Amount  Balance'],
    ...rows(720, [
      ['12/28', 'PAYROLL ACME INC', '2,000.00', '3,000.00'],
      ['01/03', 'STARBUCKS STORE 12', '5.25', '2,994.75'],
    ]),
  ]);
  const r = await parseStatementAny(pdf, 'acct');
  assert.deepEqual(r.transactions.map(t => t.date), ['2025-12-28', '2026-01-03']);
});

test('a balance-only PDF with no statement date still updates the balance when asked', async t => {
  const { join } = await import('node:path');
  const { buildSync } = await import('esbuild');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const { createStore } = await import('./load.mjs');
  const store = await createStore(t);
  const account = store.upsertManualAccount({
    name: '401k', institutionName: 'Plan', currentBalance: 1, type: 'investment', subtype: '401k',
  });
  store.upsertTransaction({
    transactionId: 'newer', accountId: account.accountId, itemId: account.itemId,
    date: '2026-12-18', name: 'Deposit', merchantName: 'Deposit', amount: 10, category: 'Income',
  });
  store.setAutoSyncFrequency('off');
  const outfile = join(store.dataDir, 'server.mjs');
  buildSync({ entryPoints: ['src/server/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const client = new Client({ name: 'pdf-undated', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [outfile, '--data-dir=' + store.dataDir] }));
  const statementText = makePdf([
    [40, 760, 'Example Employee Savings Plan'],
    [40, 720, 'Account Summary'],
    [40, 704, 'Beginning Balance  $1,000.00'],
    [40, 690, 'Ending Balance  $900.00'],
  ]);
  const res = await client.callTool({ name: 'app_import_statement', arguments: { accountId: account.accountId, statementText, updateBalanceFromStatement: true } });
  assert.equal(res.structuredContent.balanceUpdated, true);
  assert.equal(store.getAccounts('live').find(a => a.accountId === account.accountId).currentBalance, 900);
});

test('bundled PDF reader isolates extraction in a worker thread and terminates on timeout', async t => {
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { buildSync } = await import('esbuild');
  const { createStore } = await import('./load.mjs');
  const store = await createStore(t);
  const outfile = join(store.dataDir, 'pdf-worker-bundle.mjs');
  buildSync({ entryPoints: ['src/server/providers/pdfStatement.ts'], bundle: true, platform: 'node', format: 'esm', outfile });
  const mod = await import(pathToFileURL(outfile).href);
  const pdf = makePdf(rows(720, [['01/05/2026', 'COFFEE', '-4.00', '96.00']]));
  const bytes = Uint8Array.from(Buffer.from(pdf.slice('pdf-base64:'.length), 'base64'));
  const lines = await mod.extractPositionedLines(bytes, 10_000);
  assert.ok(lines.some((l) => l.text.includes('COFFEE')));
  await assert.rejects(mod.extractPositionedLines(bytes, 1), /took more than 1 seconds/);
});
