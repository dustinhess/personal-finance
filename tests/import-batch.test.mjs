import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { parseBankStatement } = await load('src/server/providers/importer.ts');
const parse = (text) => parseBankStatement(text, 'checking');

test('detects the CSV delimiter from the statement header after a banner', () => {
  for (const delimiter of [';', '\t', ',']) {
    const result = parse([
      'Statement for January, prepared for example account',
      ['Date', 'Description', 'Amount'].join(delimiter),
      ['2025-01-15', '"Cafe; Lunch, Table 3"', '-18.15'].join(delimiter),
    ].join('\n'));
    assert.deepEqual(result.transactions.map(({ name, amount }) => ({ name, amount })), [
      { name: 'Cafe; Lunch, Table 3', amount: -18.15 },
    ]);
    assert.equal(result.skippedRows, 0);
  }
});

test('retains the first headerless day-first transaction with the date in a later column', () => {
  const result = parse([
    'Cafe;18/02/2025;-18.15',
    'Books;20/02/2025;-12.50',
    'Lunch;03/03/2025;-11.20',
  ].join('\n'));
  assert.deepEqual(result.transactions.map(({ date, name, amount }) => ({ date, name, amount })), [
    { date: '2025-02-18', name: 'Cafe', amount: -18.15 },
    { date: '2025-02-20', name: 'Books', amount: -12.50 },
    { date: '2025-03-03', name: 'Lunch', amount: -11.20 },
  ]);
  assert.equal(result.skippedRows, 0);
});

test('a description containing OFX markers does not make a CSV an OFX statement', () => {
  const result = parse('Date,Description,Amount\n2025-01-15,"Software OFXHEADER: <STMTTRN>",-18.15');
  assert.equal(result.format, 'csv');
  assert.equal(result.transactions[0].amount, -18.15);
  const ofx = parse('OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><STMTTRN><DTPOSTED>20250115<TRNAMT>-18.15<NAME>Cafe</STMTTRN></OFX>');
  assert.equal(ofx.format, 'ofx');
  assert.equal(ofx.transactions[0].amount, -18.15);
  const xml = parse('<?xml version="1.0"?>\n<?OFX OFXHEADER="200"?>\n<OFX><STMTTRN><DTPOSTED>20250115</DTPOSTED><TRNAMT>-18.15</TRNAMT></STMTTRN></OFX>');
  assert.equal(xml.format, 'ofx');
  assert.equal(xml.transactions[0].amount, -18.15);
});

test('day-first detection uses the selected date column, not date-like descriptions', () => {
  const parsed = parse('Date;Description;Amount\n17/02/2025;02/28/2025 Invoice;-10\n03/02/2025;Cafe;-20');
  assert.deepEqual(parsed.transactions.map(t => t.date), ['2025-02-17','2025-02-03']);
});

test('single-day running balances select the closing balance in either row order', () => {
  const rows = ['2025-01-15,Shop,-10,90','2025-01-15,Cafe,-20,70'];
  for (const statement of [rows, [...rows].reverse()]) {
    assert.equal(parse(['Date,Description,Amount,Balance',...statement].join('\n')).detectedBalance, 70);
  }
});
