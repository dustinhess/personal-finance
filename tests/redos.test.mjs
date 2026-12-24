import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { isCardIssuerPayment, parseStatementAny } = await load('src/server/providers/importer.ts');

// The pattern that isCardIssuerPayment replaced, kept as the reference for identical results.
const OLD_CARD_PATTERN =
  /^(?!.*\b(?:mortgage|mtg|loan|lease)\b).*\b(?:chase|amex|american express|capital one|discover|citi(?:bank|card)?|barclay\w*|synchrony|apple card|gs bank)\b.*\b(?:payment|pmt|e-?payment|epay|auto\s*pay)\b/i;

const WORDS = [
  'chase', 'amex', 'american express', 'capital one', 'discover', 'citi', 'citibank', 'citicard', 'barclays',
  'synchrony', 'apple card', 'gs bank', 'payment', 'pmt', 'e-payment', 'epay', 'auto pay', 'autopay',
  'mortgage', 'mtg', 'loan', 'lease', 'store', '12', 'ach', 'mobile', 'x', 'chasepayment', 'payments',
];
const SEPARATORS = [' ', ' ', ' ', '-', '*', '\n', '\r\n', '\u2028'];

function seeded(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test('card issuer payment detection matches the original pattern on random descriptions', () => {
  const rand = seeded(12345);
  const pick = list => list[Math.floor(rand() * list.length)];
  for (let i = 0; i < 20000; i++) {
    const n = 1 + Math.floor(rand() * 8);
    let text = '';
    for (let j = 0; j < n; j++) text += pick(WORDS) + pick(SEPARATORS);
    if (rand() < 0.5) text = text.toUpperCase();
    assert.equal(isCardIssuerPayment(text), OLD_CARD_PATTERN.test(text), JSON.stringify(text));
  }
});

test('card issuer payment detection stays fast on very long descriptions', () => {
  for (const text of ['chase '.repeat(200_000), 'chase pmt '.repeat(100_000) + 'loan', 'x'.repeat(1_000_000)]) {
    const start = performance.now();
    isCardIssuerPayment(text);
    assert.ok(performance.now() - start < 1000, 'must scan in linear time');
  }
});

test('a statement with a huge issuer-word description imports quickly', async () => {
  const csv = `Date,Description,Amount\n01/05/2026,${'chase '.repeat(100_000)},-5.00\n`;
  const start = performance.now();
  await parseStatementAny(csv, 'acct');
  assert.ok(performance.now() - start < 3000);
});

const { MONEY_G } = await load('src/server/providers/pdfStatement.ts');

test('PDF money pattern still finds real amounts', () => {
  const line = '01/05/2026 PAYROLL (1,234.56) -$40.00 CR 3,000.00 12.5 1,234,567,890.12';
  assert.deepEqual(line.match(MONEY_G), ['(1,234.56)', '-$40.00 CR', '3,000.00', '1,234,567,890.12']);
});

test('PDF money pattern scans a long run of digits and commas in linear time', () => {
  for (const text of ['1,'.repeat(250_000), '1,2'.repeat(150_000) + '.5']) {
    const start = performance.now();
    text.match(MONEY_G);
    assert.ok(performance.now() - start < 1000, 'must not rescan the run from every comma');
  }
});
