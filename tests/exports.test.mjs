import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { csvCell } = await load('src/csv.ts');
const { transactionCsv } = await load('src/ui/transactionCsv.ts');
const { boundedTransactionPage } = await load('src/server/transactionPage.ts');

test('CSV quotes text and neutralizes formulas without changing numeric amounts', () => {
  for (const prefix of ['=', '+', '-', '@', '   =', '\t', '＝']) {
    assert.equal(csvCell(prefix + 'SUM(A1)'), "'" + prefix + 'SUM(A1)');
  }
  assert.equal(csvCell('a, "b"\nc'), '"a, ""b""\nc"');
  assert.equal(csvCell(-15.5, 2), '-15.50');
  assert.equal(csvCell(null, 2), '');
});

test('export includes all 10,001 rows across byte-bounded variable-size pages', async () => {
  const metadata = { mode: 'demo', revision: 'initial', totalCount: 10001 };
  const { count, csv } = await transactionCsv('demo', async (offset) => {
    const rows = Array.from({ length: Math.min(512, metadata.totalCount - offset) }, (_, i) => ({
      transactionId: String(offset + i), merchantName: '=SUM(A1)', amount: -1,
      name: 'Cafe ' + (offset + i), note: offset === 0 ? '🧩'.repeat(500) : '',
    }));
    const result = boundedTransactionPage(rows, metadata, 'Export', true, 900000);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 900000);
    if (!offset) assert.ok(result.structuredContent.transactions.length < 512);
    return result.structuredContent;
  });
  assert.equal(count, 10001);
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 10002);
  assert.match(lines.at(-1), /,'=SUM\(A1\),Cafe 10000,.*,-1\.00,/);
});

test('oversized interactive pages and single rows return small explicit errors', () => {
  const row = { note: '🧩'.repeat(300000) };
  for (const exporting of [false, true]) {
    const result = boundedTransactionPage([row], {}, 'Transactions', exporting, 900000);
    assert.equal(result.isError, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024);
  }
});

test('export rejects mode changes, missing pages, repeated rows and changed counts', async () => {
  const page = { mode: 'demo', revision: 'initial', totalCount: 2, transactions: [{ transactionId: '1', amount: 3 }] };
  for (const patch of [{ revision: 'updated' }, { mode: 'live' }, { transactions: [] }, {}, { totalCount: 3 }]) {
    await assert.rejects(transactionCsv('demo', async (offset) => offset ? { ...page, ...patch } : page));
  }
});
