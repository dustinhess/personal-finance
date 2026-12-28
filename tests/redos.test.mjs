import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, load } from './load.mjs';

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

const { categorizeMerchant, cleanMerchantName, MAX_DESCRIPTION_CHARS } = await load('src/server/providers/importer.ts');
const { scrubText, redactValue } = await load('src/server/debugLog.ts');
const { syncSimpleFinConnection } = await load('src/server/providers/simplefin.ts');

/** Runs `fn` and fails if it takes a second or more. */
async function quickly(label, fn) {
  const start = performance.now();
  const result = await fn();
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `${label} took ${Math.round(ms)} ms`);
  return result;
}

test('long descriptions are categorized, cleaned, imported and stored quickly', async t => {
  for (const word of ['ach credit ', 'transfer from ', 'autopay ', 'chase ']) {
    const text = word.repeat(200_000);
    await quickly(`categorize ${word}`, () => categorizeMerchant(text, -5));
    await quickly(`clean ${word}`, () => cleanMerchantName(text));
  }
  const text = 'venmo ' + 'transfer from '.repeat(50_000) + 'autopay '.repeat(50_000);
  const ofx = `<OFX><STMTTRN><DTPOSTED>20260105<TRNAMT>-5.00<NAME>${text}</STMTTRN></OFX>`;
  for (const statement of [`Date,Description,Amount\n01/05/2026,${text},-5.00\n`, ofx]) {
    const { transactions } = await quickly('import', () => parseStatementAny(statement, 'acct'));
    assert.equal(transactions[0].name.length, MAX_DESCRIPTION_CHARS);
  }

  const store = await createStore(t);
  store.setDataMode('live');
  const { accountId, itemId } = store.upsertManualAccount({
    name: 'Checking', institutionName: 'Fixture', currentBalance: 1000, type: 'depository', subtype: 'checking',
  });
  const date = new Date().toISOString().slice(0, 10);
  for (const [transactionId, amount] of [['in', 900], ['out', -900]]) {
    store.upsertTransaction({ transactionId, accountId, itemId, name: text, merchantName: 'Venmo', category: 'Other', date, amount });
  }
  assert.ok(store.queryAllTransactions('live').every(row => row.name.length === MAX_DESCRIPTION_CHARS));
  await quickly('dashboard', () => store.getDashboardPayload({ periodDays: 30 }));
});

test('hostile amount cells and quote marks do not stall an import', async () => {
  const cells = [`1${' '.repeat(500_000)}x`, `${'1'.repeat(500_000)}x`];
  for (const cell of cells) {
    await quickly('CSV amount', () => parseStatementAny(`01/05/2026,Shop,${cell}\n`, 'acct'));
    await quickly('OFX amount', () => parseStatementAny(
      `<OFX><STMTTRN><DTPOSTED>20260105<TRNAMT>${cell}<NAME>Shop</STMTTRN></OFX>`, 'acct'));
  }
  await quickly('quote marks', () => parseStatementAny('a' + '"'.repeat(500_000), 'acct'));
});

test('quoted CSV fields still parse as before', async () => {
  const csv = 'Date,Description,Amount\n01/05/2026, "Shop, ""The"" One",-5.00\n01/06/2026,15" Monitor,-6.00\n01/07/2026,"","-7.00"\n';
  const { transactions } = await parseStatementAny(csv, 'acct');
  assert.deepEqual(transactions.map(row => [row.name, row.amount]),
    [['Shop, "The" One', -5], ['15" Monitor', -6], ['Bank Transaction', -7]]);
});

test('log redaction stays fast and still removes secrets', async () => {
  for (const text of ['token', 'a.', 'token=', 'token="', 'a%3A%2F%2F', '_', 'secret ']) {
    await quickly(`redact ${text}`, () => scrubText(text.repeat(16_000 / text.length)));
  }
  const error = await quickly('redact an error', () => redactValue(new Error('token'.repeat(200_000))));
  assert.ok(error.message.length < 3000);

  for (const [text, expected] of [
    ['access_token=abc', 'access_token=[redacted]'],
    ['{"apiKey": "abc", "id": 1}', '{"apiKey": "[redacted]", "id": 1}'],
    ['note=token:abc', 'note=token:[redacted]'],
    ['2token = abc', '2token = [redacted]'],
    ['see https://user:pw@example.org/x', 'see https://[redacted]@example.org/x'],
    ['u=https%3A%2F%2Fuser%3Apw%40example.org', 'u=https://[redacted]@example.org'],
    ['nothing secret: here', 'nothing secret: [redacted]'],
    ['plain=value', 'plain=value'],
  ]) assert.equal(scrubText(text), expected);
});

test('an overlong Access URL is refused before any request', async t => {
  const store = await createStore(t);
  const url = `https://user:pw@bridge.example.org/${'/'.repeat(300_000)}x`;
  await quickly('Access URL', () => assert.rejects(syncSimpleFinConnection(store, 'item', url), /Access URL is too long/));
});
