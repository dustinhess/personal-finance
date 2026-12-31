/**
 * Free Bank Statement Importer (CSV, OFX, QFX, QBO).
 *
 * Works with zero API keys for any U.S. or international bank, credit card, or
 * brokerage export. Automatically detects common bank CSV column layouts
 * (Chase, Bank of America, Capital One, Amex, Citi, Wells Fargo, Apple Card,
 * Discover, and generic Date/Description/Amount tables) as well as standard
 * OFX/QFX SGML/XML files, normalizes transaction signs, categorizes merchants,
 * and generates deterministic transaction IDs so re-importing overlapping
 * statements safely deduplicates records.
 */

import crypto from 'node:crypto';
import { matchCategoryTerms } from './categorizer.js';
import { isPdfPayload, pdfPayloadToCsv, type StatementFund } from './pdfStatement.js';

export interface ParsedStatementTransaction {
  transactionId: string;
  date: string; // YYYY-MM-DD
  name: string;
  merchantName: string;
  amount: number; // Signed: negative = spending, positive = income
  category: string;
  /** What the categorizer would pick, used when a statement's own category is not one the app has. */
  inferredCategory?: string;
  /** True when `category` came from the statement's own Category column (not inferred). */
  categoryFromSource?: boolean;
  pending: boolean;
  paymentChannel: string;
}

export interface StatementImportResult {
  format: 'ofx' | 'csv' | 'pdf';
  transactions: ParsedStatementTransaction[];
  detectedBalance: number | null;
  skippedRows: number;
  /** Funds named by a summary-style PDF statement (no per-fund transactions). */
  funds?: StatementFund[];
  /** End of the statement period, when the statement states one. */
  statementDate?: string | null;
  /** Date of the detected balance when shown by the ledger or running balance column. */
  balanceDate?: string | null;
}

// ---------------------------------------------------------------------------
// Merchant Cleaning & Categorization
// ---------------------------------------------------------------------------

// Known subscription billing rails & services (used for both categorization
// and 1-cycle detection when SimpleFIN's 45-day window only contains 1 billing cycle).
// Intentionally excludes bare generic store names (e.g., amazon, walmart, apple, google,
// target, costco) so one-off retail purchases are never flagged on a single cycle.
const KNOWN_SUBSCRIPTION_PATTERN = new RegExp(
  [
    // Streaming & Media
    '\\b(?:netflix|spotify|hulu|apple\\s*music|apple\\s*one|youtube\\s*(?:tv|premium|music)|max\\.com|hbo\\s*max|peacock|audible|siriusxm|crunchyroll|fubotv|sling\\s*tv|tidal|pandora|kindle\\s*unlimited|substack|patreon|nytimes|wsj|washington\\s*post|the\\s*atlantic|economist|bloomberg)\\b',
    '\\b(?:disney|paramount)\\s*plus\\b',
    // A plus sign followed by a space or the end of the descriptor has no word boundary.
    '\\b(?:apple\\s*tv|espn|discovery|disney|paramount|walmart|instacart)\\s*\\+(?!\\w)',
    // Cloud, AI & Productivity
    '\\b(?:apple\\.com\\/bill|icloud|google\\s*one|google\\s*workspace|google\\s*fi|microsoft\\s*365|adobe|dropbox|box\\.com|1password|bitwarden|dashlane|lastpass|nordvpn|expressvpn|proton|openai|chatgpt|anthropic|claude|perplexity|cursor|github|figma|notion|slack|zoom|canva|linear|vercel|cloudflare|grammarly|linkedin\\s*premium|duolingo)\\b',
    // Memberships, Fitness & Smart Home
    '\\b(?:amazon\\s*prime|dashpass|uber\\s*one|peloton|strava|planet\\s*fitness|equinox|orangetheory|anytime\\s*fitness|ymca|ring\\s*protect|nest\\s*aware|simplisafe|adt|arlo|whoop|oura|headspace|calm|chewy\\s*autoship)\\b',
    // Telecom & Internet
    '\\b(?:starlink|comcast|xfinity|verizon\\s*(?:wireless|fios)|at&t|t-?mobile|mint\\s*mobile|visible|spectrum|cox\\s*communications|frontier|optimum|google\\s*fiber)\\b',
  ].join('|'),
  'i',
);

// Leading bank/payment-rail prefixes stripped during normalized bill grouping.
const BILL_KEY_PREFIX_RE =
  /^(?:(?:auto\s*pay|autopay|recurring|bill\s*pay|ach|pos|dbt|crd|web\s*pmt|online\s*pmt|pp\*|paypal\s*\*|sq\s*\*|tst\s*\*)\s*)+/i;

/**
 * Normalizes a merchant name for fuzzy recurring-bill grouping so minor bank
 * descriptor drift (e.g., `NETFLIX.COM *1A2B` vs `NETFLIX.COM *9Z8Y`, trailing
 * reference numbers, or month/date suffixes) merges into a single bill series.
 * Preserves `apple.com/bill` intact so consolidated Apple rail handling is unaffected.
 */
export function normalizeBillMerchantKey(merchantName: string): string {
  const raw = merchantName.trim().toLowerCase();
  if (!raw) return '';
  if (/apple\.com\/bill/i.test(raw)) return raw;

  let norm = raw
    .replace(BILL_KEY_PREFIX_RE, '')
    // Strip hash numbers and processor random tokens (e.g., `#1234`, `*ab12cd`).
    .replace(/\s+#\d+.*$/i, '')
    .replace(/\s*\*[a-z0-9]{3,}.*$/i, '')
    // Strip trailing dates (MM/DD, YYYY-MM) and month-year suffixes.
    .replace(/\s+\d{4}-\d{2}(?:-\d{2})?$/i, '')
    .replace(/\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/i, '')
    .replace(/\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*\d{0,4}$/i, '')
    // Strip trailing billing/reference suffixes.
    .replace(/\s+\b(?:ref|id|conf|acct|inv|bill|pmt|pay|autopay|ach|debit|web|online|recurring)\b[\s:#-]*[a-z0-9-]*$/i, '')
    // Strip trailing standalone 4+ digit reference/store numbers.
    .replace(/\s+\d{4,}$/i, '')
    // Strip trailing domain TLD (e.g., `netflix.com` -> `netflix`).
    .replace(/\.(?:com|net|org|io)\b/i, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s\-*/.]+$/g, '')
    .trim();

  return norm.length >= 3 ? norm : raw;
}

// Credit card issuers whose payment descriptors appear on the paying checking account
// (e.g., `CAPITAL ONE MOBILE PMT`, `AMEX EPAYMENT ACH PMT`, `CHASE AUTO PAY`). Mortgage/loan
// payments to the same banks are excluded so they are not hidden as transfers.
const CARD_LOAN_WORD = /\b(?:mortgage|mtg|loan|lease)\b/i;
const CARD_ISSUER_WORD = /\b(?:chase|amex|american express|capital one|discover|citi(?:bank|card)?|barclay\w*|synchrony|apple card|gs bank)\b/gi;
const CARD_PAYMENT_WORD = /\b(?:payment|pmt|e-?payment|epay|auto\s*pay)\b/gi;

/**
 * True when the first line of `text` names a card issuer followed later by a payment word and no
 * mortgage/loan word. Equivalent to one anchored regex with two `.*` gaps, but that form
 * backtracked quadratically on long descriptions full of issuer words; this scans linearly.
 */
export function isCardIssuerPayment(text: string): boolean {
  const line = text.split(/[\n\r\u2028\u2029]/, 1)[0];
  if (CARD_LOAN_WORD.test(line)) return false;
  CARD_ISSUER_WORD.lastIndex = 0;
  const issuer = CARD_ISSUER_WORD.exec(line);
  if (!issuer) return false;
  CARD_PAYMENT_WORD.lastIndex = issuer.index + issuer[0].length;
  return CARD_PAYMENT_WORD.exec(line) !== null;
}

// Brokerage and investment firms whose transfers from/to checking or savings represent
// asset allocation rather than spending or income.
export const INVESTMENT_TRANSFER_PATTERN =
  /\b(?:vanguard|fidelity|(?<!\bles\s)schwab|(?<!\bles\s)charles\s*schwab|betterment|wealthfront|e\*?trade|robinhood|treasurydirect|merrill\s*(?:edge|lynch)|interactive\s*brokers|td\s*ameritrade|sofi\s*invest|m1\s*finance|acorns?|wealthsimple|empower\s*retirement|t\.?\s*rowe\s*price|tiaa|edward\s*jones|raymond\s*james|morgan\s*stanley|goldman\s*sachs\s*marcus|marcus\s*by\s*goldman)\b/i;

// Rules that run before the brand/keyword tables in categorizer.ts: income and money moving
// between the user's own accounts must win over any merchant name inside the description.
const INCOME_PATTERN =
  /\b(?:payroll|direct dep|salary|interest credit|interest paid|dividends?|irs treas|ssa treas|tax refund)\b/i;
const TRANSFER_PATTERN =
  /\b(?:transfer|xfer|zelle|venmo|cash app|apple cash|credit crd|crd pmt|credit card (?:payment|pmt)|card ending in|payment received)\b|\bpayment\W+thank|\bach credit.*\bcard\b/i;
// Rent paid through a payment app (`ZELLE RENT PAYMENT`) is housing, not a transfer.
const RENT_VIA_APP_PATTERN = /\b(?:rent|hoa dues|mortgage)\b(?!\W+a\W+car)/i;

// Unmatched inflows that look like refunds/reversals offset spending instead of counting as income.
const REFUND_PATTERN = /\b(?:refund|return|reversal|rebate|chargeback|credit adj\w*|adjustment)\b/i;

/**
 * Returns true when a transaction's merchant or raw bank description matches
 * an unmistakable subscription service or billing rail (e.g., `APPLE.COM/BILL`,
 * `YouTube TV`, `Anthropic`, `Netflix`).
 */
export function isKnownSubscriptionDescriptor(text: string): boolean {
  return KNOWN_SUBSCRIPTION_PATTERN.test(text);
}

/**
 * Longest bank description that is stored or matched. Real ones are far shorter, and several text
 * rules take time that grows with the square of the length.
 */
export const MAX_DESCRIPTION_CHARS = 512;

export function categorizeMerchant(rawText: string, amount: number, accountType?: string): string {
  const rawName = rawText.slice(0, MAX_DESCRIPTION_CHARS);
  // Investment/brokerage accounts only generate Income on explicit dividends/interest/capital gains;
  // all other sweeps, buys, sells, and deposits/withdrawals are internal Transfers.
  if (accountType === 'investment') {
    if (amount > 0 && /\b(?:dividends?|interest(?:\s+credit)?|capital\s+gains?)\b/i.test(rawName)) {
      return 'Income';
    }
    return 'Transfer';
  }
  // Positive inflows labeled "Autopay" / "Auto Pay" on a credit card statement are
  // card payment transfers (whereas outbound checking autopays for utilities/mortgages
  // must fall through to Housing/Utilities/Loan Payment).
  if (amount > 0 && /\bauto\s*pay\b/i.test(rawName)) {
    return 'Transfer';
  }
  // Only apply the Income rule to positive inflows so tax payments (e.g., IRS TREAS)
  // or outbound payroll debits are never misclassified as negative income.
  if (amount > 0 && INCOME_PATTERN.test(rawName)) return 'Income';
  if (TRANSFER_PATTERN.test(rawName)) {
    return amount < 0 && RENT_VIA_APP_PATTERN.test(rawName) ? 'Housing' : 'Transfer';
  }
  if (isCardIssuerPayment(rawName) || INVESTMENT_TRANSFER_PATTERN.test(rawName)) return 'Transfer';
  const match = matchCategoryTerms(rawName);
  // Inflows from a merchant (refunds, returns) keep the merchant's category so they offset spending.
  if (match) return match.category;
  if (amount > 0) return REFUND_PATTERN.test(rawName) ? 'Other' : 'Income';
  return 'Other';
}

export function cleanMerchantName(rawText: string): string {
  const raw = rawText.slice(0, MAX_DESCRIPTION_CHARS);
  // Strip chained bank rail prefixes (e.g., "POS DEBIT ", "ACH DEBIT ", "DEBIT CARD PURCHASE ")
  // only when meaningful merchant text remains afterwards.
  let cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(
      /^(?:(?:POS|ACH|DEBIT|CREDIT|CARD|PURCHASE|CHECKCARD|RECURRING|SQ\s*\*|TST\s*\*|PAYPAL\s*\*)\s*)+(?=\S)/i,
      '',
    )
    .replace(/\s+#\d+.*$/, '')
    .replace(/\s+\d{2}\/\d{2}.*$/, '')
    .trim();

  if (!cleaned) cleaned = raw.trim() || 'Unknown Merchant';

  // Convert ALL CAPS bank strings into clean Title Case without capitalizing apostrophe suffixes (e.g., "Trader Joe's").
  if (cleaned === cleaned.toUpperCase() && /[A-Z]/.test(cleaned)) {
    cleaned = cleaned
      .toLowerCase()
      .replace(/(^|[\s\-/(&])([a-z])/g, (_, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);
  }
  return cleaned.slice(0, 64);
}

// ---------------------------------------------------------------------------
// Date & Amount Parsing Helpers
// ---------------------------------------------------------------------------

/**
 * Validates calendar components (year, month, day) so malformed dates like
 * `2026-02-30` or `99/99/9999` are rejected instead of polluting the ledger.
 */
function buildValidatedIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseDateString(raw: string, dayFirst = false): string | null {
  const s = raw.trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD (optionally followed by time/whitespace)
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[\sT])/);
  if (iso) {
    return buildValidatedIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  // MM/DD/YYYY or MM-DD-YYYY or MM/DD/YY (optionally followed by time/whitespace)
  const us = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})(?:$|[\sT])/);
  if (us) {
    const rawYear = Number(us[3]);
    const year = us[3].length === 2 ? (rawYear >= 70 ? 1900 + rawYear : 2000 + rawYear) : rawYear;
    return dayFirst
      ? buildValidatedIsoDate(year, Number(us[2]), Number(us[1]))
      : buildValidatedIsoDate(year, Number(us[1]), Number(us[2]));
  }

  // OFX format: YYYYMMDD (optionally followed by HHMMSS[.xxx][TZ])
  const ofx = s.match(/^(\d{4})(\d{2})(\d{2})(?:$|\D|\d{4,6})/);
  if (ofx) {
    return buildValidatedIsoDate(Number(ofx[1]), Number(ofx[2]), Number(ofx[3]));
  }

  return null;
}

// Far longer than any real amount. The patterns below take quadratic time on longer cells.
const MAX_AMOUNT_CHARS = 64;
/** Larger amounts and balances are treated as invalid. Cents overflow to Infinity near 1e306. */
export const MAX_MONEY = 1e12;
/** The dashboard refuses files over 5 MB, and a PDF grows by a third when it is sent as base64. */
export const MAX_STATEMENT_CHARS = 7 * 1024 * 1024;
const MAX_STATEMENT_ROWS = 50_000;

function parseMoney(raw: string): number | null {
  const text = raw.trim();
  if (text.length > MAX_AMOUNT_CHARS) return null;
  let cleaned = text
    // Normalize Unicode minus/en-dash to ASCII hyphen-minus.
    .replace(/[\u2212\u2013]/g, '-')
    // Preserve commas until grouping has been validated.
    .replace(/^(?:USD|CAD|EUR|GBP|AUD|CHF|JPY)\s*/i, '')
    .replace(/\s*(?:USD|CAD|EUR|GBP|AUD|CHF|JPY)$/i, '')
    .replace(/[$€£¥\s]/g, '');

  // Handle accounting parentheses `(123.45)` and trailing minus `123.45-`.
  if (/^\(.+\)$/.test(cleaned)) {
    const inner = cleaned.slice(1, -1).replace(/^[+-]/, '');
    cleaned = `-${inner}`;
  } else if (/^[\d,]+(?:\.\d+)?-$/.test(cleaned)) {
    cleaned = `-${cleaned.slice(0, -1)}`;
  }

  if (cleaned.includes(',')) {
    if (!/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(cleaned)) return null;
    cleaned = cleaned.replace(/,/g, '');
  }
  if (!cleaned || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (Math.abs(num) > MAX_MONEY) return null;
  return Object.is(num, -0) ? 0 : num;
}

function stableHashId(accountId: string, date: string, name: string, amount: number, index: number): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${accountId}|${date}|${name.toLowerCase().trim()}|${amount.toFixed(2)}|${index}`)
    .digest('hex')
    .slice(0, 18);
  return `imp_${digest}`;
}

// ---------------------------------------------------------------------------
// OFX / QFX / QBO Parser
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  // One pass, so a double-escaped entity such as `&amp;#38;` decodes exactly once to `&#38;`.
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (m, dec?: string, hex?: string, name?: string) => {
    if (name) return named[name.toLowerCase()];
    const cp = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);
    return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

function readOfxTag(fragment: string, tag: string): string {
  // Match closed OFX v2 XML tags (including pretty-printed multiline values) first,
  // then fall back to single-line SGML tags (`<TAG>value`).
  const xmlMatch = fragment.match(new RegExp(`<${tag}>([^<]*)<\\/${tag}>`, 'i'));
  if (xmlMatch) return decodeXmlEntities(xmlMatch[1].trim());
  const sgmlMatch = fragment.match(new RegExp(`<${tag}>[ \\t]*([^<\\r\\n]+)`, 'i'));
  return sgmlMatch ? decodeXmlEntities(sgmlMatch[1].trim()) : '';
}

function parseOfxStatement(content: string, accountId: string): StatementImportResult {
  const transactions: ParsedStatementTransaction[] = [];
  let skippedRows = 0;

  // Extract ledger balance if present in <LEDGERBAL><BALAMT>, preserving sign for overdrafts.
  const ledgerMatch = content.match(/<LEDGERBAL>([\s\S]*?)(?:<\/LEDGERBAL>|$)/i);
  const balText = ledgerMatch ? readOfxTag(ledgerMatch[1], 'BALAMT') : '';
  const detectedBalance = balText ? parseMoney(balText) : null;
  const balanceDate = ledgerMatch ? parseDateString(readOfxTag(ledgerMatch[1], 'DTASOF')) : null;

  const blocks = content.split(/<STMTTRN>/i).slice(1);
  // Fail before scanning a file that cannot fit the row cap, instead of
  // building an unbounded transactions array first.
  if (blocks.length > MAX_STATEMENT_ROWS + 1) {
    throw new Error(`The statement has more than ${MAX_STATEMENT_ROWS.toLocaleString('en-US')} transactions. Export a shorter date range and retry.`);
  }
  const seenKeys = new Map<string, number>();
  const seenFitIds = new Map<string, number>();

  for (const block of blocks) {
    const body = block.split(/<\/STMTTRN>/i)[0] ?? block;
    const readTag = (tag: string): string => readOfxTag(body, tag);

    const date = parseDateString(readTag('DTPOSTED'));
    const amount = parseMoney(readTag('TRNAMT'));
    const nameTag = readTag('NAME');
    const memoTag = readTag('MEMO');
    const rawName = nameTag || memoTag || 'Bank Transaction';
    const categoryText = [nameTag, memoTag].filter(Boolean).join(' ') || rawName;
    const fitId = readTag('FITID');

    if (!date || amount === null) {
      skippedRows++;
      continue;
    }

    const dedupKey = `${date}|${rawName.toLowerCase().trim()}|${amount.toFixed(2)}`;
    const occurrence = seenKeys.get(dedupKey) ?? 0;
    seenKeys.set(dedupKey, occurrence + 1);

    const merchantName = cleanMerchantName(rawName);
    let transactionId: string;
    if (fitId) {
      // Only use raw FITID directly when it is already safe and <=32 chars; otherwise
      // hash the original FITID so punctuation differences or long suffixes never collide.
      const baseFitPart = /^[a-zA-Z0-9_-]{1,32}$/.test(fitId)
        ? fitId
        : crypto.createHash('sha256').update(fitId).digest('hex').slice(0, 18);
      const fitOcc = seenFitIds.get(fitId) ?? 0;
      seenFitIds.set(fitId, fitOcc + 1);
      transactionId =
        fitOcc === 0
          ? `ofx_${accountId}_${baseFitPart}`
          : `ofx_${accountId}_${baseFitPart}_${fitOcc}`;
    } else {
      transactionId = stableHashId(accountId, date, rawName, amount, occurrence);
    }

    transactions.push({
      transactionId,
      date,
      name: rawName.slice(0, MAX_DESCRIPTION_CHARS),
      merchantName,
      amount,
      category: categorizeMerchant(categoryText, amount),
      pending: false,
      paymentChannel: 'other',
    });
  }

  return { format: 'ofx', transactions, detectedBalance, balanceDate, skippedRows };
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV Parser
// ---------------------------------------------------------------------------

function isCsvHeader(row: string[]): boolean {
  const cells = row.map((cell) => cell.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim());
  const dateColumn = cells.findIndex((cell) => /\bdate\b/.test(cell));
  return dateColumn >= 0 && cells.some((cell, index) =>
    index !== dateColumn &&
    /\b(?:amount|debit|credit|withdrawal|deposit|outflow|inflow|description|merchant|payee)\b/.test(cell),
  ) && !row.some((cell) => parseDateString(cell) || parseDateString(cell, true));
}

/**
 * European-style exports: dotted day-first dates (31.12.2025) are always day-first, and a
 * semicolon-delimited file may write decimal commas (1.234,56). Normalise both to the
 * ISO / dot-decimal forms the rest of the parser understands.
 */
function normalizeLocaleCell(cell: string, delimiter: string): string {
  const value = cell.trim();
  const dotted = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})(?=$|[\sT])/.exec(value);
  if (dotted) {
    const rawYear = Number(dotted[3]);
    const year = dotted[3].length === 2 ? (rawYear >= 70 ? 1900 + rawYear : 2000 + rawYear) : rawYear;
    return buildValidatedIsoDate(year, Number(dotted[2]), Number(dotted[1])) ?? cell;
  }
  if (delimiter === ';' && /^[+-]?\(?[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{1,2}\)?-?$/.test(value.replace(/[$€£¥\s]/g, ''))) {
    return value.replace(/[$€£¥\s]/g, '').replace(/\./g, '').replace(',', '.');
  }
  return cell;
}

/** Check logical records, including quoted fields and headers after a preamble. */
function sniffDelimiter(text: string): string {
  const candidates = [',', ';', '\t'].map((delimiter) => {
    const rows = parseCsvRows(text, delimiter, 25).map((row) => row.map((cell) => normalizeLocaleCell(cell, delimiter)));
    const hasHeader = rows.some(isCsvHeader);
    // A data row has a date cell and a money cell that is not the same cell. One pass per row.
    const dataRows = rows.filter((row) => {
      let dates = 0;
      let money = 0;
      let both = 0;
      for (const cell of row) {
        const isDate = Boolean(parseDateString(cell) || parseDateString(cell, true));
        const isMoney = parseMoney(cell) !== null;
        if (isDate) dates++;
        if (isMoney) money++;
        if (isDate && isMoney) both++;
      }
      return dates > 0 && money > 0 && !(dates === 1 && money === 1 && both === 1);
    }).length;
    return { delimiter, hasHeader, dataRows };
  });
  candidates.sort((a, b) => Number(b.hasHeader) - Number(a.hasHeader) || b.dataRows - a.dataRows);
  return candidates[0].delimiter;
}

function parseCsvRows(text: string, delimiter: string, rowLimit = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  // Whether `field` is still empty or whitespace. Trimming it at every quote mark would copy it each time.
  let blank = true;
  let inQuotes = false;
  const append = (ch: string) => {
    field += ch;
    if (blank && ch.trim()) blank = false;
  };
  const endField = () => {
    row.push(field.trim());
    field = '';
    blank = true;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        append('"');
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        append(ch);
      }
    } else if (ch === '"' && blank) {
      // Only enter quoted-field mode at the start of a cell so unquoted inch marks
      // or mid-string quotes (e.g., `15" Monitor`) never swallow subsequent rows.
      inQuotes = true;
    } else if (ch === delimiter) {
      endField();
    } else if (ch === '\r' && next === '\n') {
      endField();
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      i++;
    } else if (ch === '\n' || ch === '\r') {
      endField();
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      append(ch);
    }
    if (rows.length >= rowLimit) return rows;
  }

  if (field.length > 0 || row.length > 0) {
    endField();
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  return rows;
}

function parseCsvStatement(
  content: string,
  accountId: string,
  invertCreditCardSigns: boolean,
): StatementImportResult {
  const delimiter = sniffDelimiter(content);
  // Cap the parsed rows up front (header plus slack, so a file at the transaction
  // cap still reaches parseStatementAny's check instead of being silently cut).
  const rows = parseCsvRows(content, delimiter, MAX_STATEMENT_ROWS + 2);
  const readDate = (cell: string, dayFirst = false) => parseDateString(normalizeLocaleCell(cell, delimiter), dayFirst);
  const readMoney = (cell: string) => parseMoney(normalizeLocaleCell(cell, delimiter));
  if (rows.length === 0) {
    return { format: 'csv', transactions: [], detectedBalance: null, skippedRows: 0 };
  }

  // Locate header row (some banks put summary lines before the actual CSV header,
  // while some exports omit headers altogether). Require distinct header cells so
  // single-cell title banners like "Date Range ... Total Amount ..." are not misread as headers.
  const headerIdx = rows.slice(0, 25).findIndex(isCsvHeader);

  const hasHeader = headerIdx >= 0 || !rows[0].some(cell => readDate(cell) !== null || readDate(cell, true) !== null);
  const effectiveHeaderIdx = headerIdx >= 0 ? headerIdx : 0;
  if (hasHeader && rows.length < 2) {
    return { format: 'csv', transactions: [], detectedBalance: null, skippedRows: rows.length };
  }

  const headers = hasHeader
    ? rows[effectiveHeaderIdx].map((h) => h.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim())
    : [];
  // Match patterns in priority order so exact headers win over generic fallback patterns.
  const findCol = (patterns: RegExp[]): number => {
    for (const p of patterns) {
      const idx = headers.findIndex((h) => p.test(h));
      if (idx >= 0) return idx;
    }
    return -1;
  };

  let dateCol = findCol([/transaction date/, /^date$/, /post date/, /posting date/, /date/]);
  let descCol = findCol([/description/, /merchant/, /payee/, /name/, /memo/]);
  const memoCol = findCol([/^memo$/, /extended details/, /additional details/]);
  let amountCol = findCol([/^amount$/, /transaction amount/, /amount usd/, /amount/]);
  const debitCol = findCol([/^debit$/, /^debits$/, /^withdrawal$/, /^withdrawals$/, /^outflow$/, /debit amount/]);
  const creditCol = findCol([/^credit$/, /^credits$/, /^deposit$/, /^deposits$/, /^inflow$/, /credit amount/]);
  // Never match generic `Type` columns (e.g., Chase's `ACH_DEBIT` / `ACH_CREDIT`), which
  // represent accounting entry types rather than spending categories.
  const categoryCol = findCol([/^category$/, /spend category/, /expense category/]);
  const balanceCol = findCol([/running bal/, /^balance$/, /ending bal/]);

  // Headerless exports (e.g., Wells Fargo: date, amount, `*`, blank, description) have no column
  // names, so infer the date, amount, and description columns from the first rows' contents.
  if (!hasHeader) {
    const sample = rows.slice(0, 25);
    const width = Math.max(...sample.map((r) => r.length));
    const isDateCell = (v: string): boolean => readDate(v) !== null || readDate(v, true) !== null;
    const isMoneyCell = (v: string): boolean =>
      !isDateCell(v) && readMoney(v) !== null;
    let bestDate = -1;
    let bestDateHits = 0;
    let bestMoney = -1;
    let bestMoneyHits = 0;
    for (let c = 0; c < width; c++) {
      const dateHits = sample.filter((r) => isDateCell(r[c] ?? '')).length;
      if (dateHits > bestDateHits) {
        bestDateHits = dateHits;
        bestDate = c;
      }
    }
    for (let c = 0; c < width; c++) {
      if (c === bestDate) continue;
      const moneyHits = sample.filter((r) => isMoneyCell(r[c] ?? '')).length;
      if (moneyHits > bestMoneyHits) {
        bestMoneyHits = moneyHits;
        bestMoney = c;
      }
    }
    let bestDesc = -1;
    let bestDescLen = 0;
    for (let c = 0; c < width; c++) {
      if (c === bestDate || c === bestMoney) continue;
      const textCells = sample
        .map((r) => (r[c] ?? '').trim())
        .filter((v) => v && v !== '*' && !isDateCell(v) && !isMoneyCell(v));
      if (textCells.length === 0) continue;
      const avgLen = textCells.reduce((sum, v) => sum + v.length, 0) / sample.length;
      if (avgLen > bestDescLen) {
        bestDescLen = avgLen;
        bestDesc = c;
      }
    }
    if (bestDate >= 0) dateCol = bestDate;
    if (bestMoney >= 0) amountCol = bestMoney;
    if (bestDesc >= 0) descCol = bestDesc;
  }

  const startRow = hasHeader ? effectiveHeaderIdx + 1 : 0;
  // Infer the date convention from the selected column alone. Descriptions and
  // preambles often contain unrelated dates written in a different convention.
  let firstOver12 = false;
  let secondOver12 = false;
  for (let i = startRow; i < rows.length; i++) {
    const cell = rows[i][dateCol >= 0 ? dateCol : 0] ?? '';
    const match = /^(\d{1,2})[-/](\d{1,2})[-/](?:\d{2}|\d{4})(?:$|[\sT])/.exec(cell);
    if (!match) continue;
    if (Number(match[1]) > 12) firstOver12 = true;
    if (Number(match[2]) > 12) secondOver12 = true;
  }
  const dayFirst = firstOver12 && !secondOver12;

  const transactions: ParsedStatementTransaction[] = [];
  let detectedBalance: number | null = null;
  let detectedBalanceDate: string | null = null;
  let firstValidDate: string | null = null;
  let firstDayAscending: boolean | undefined;
  let previousBalance: { date: string; cents: number; amountCents: number } | undefined;
  let skippedRows = 0;
  const seenKeys = new Map<string, number>();

  // A generic /amount/ match can point at the debit or credit column itself.
  const hasSeparateAmount = amountCol >= 0 && amountCol !== debitCol && amountCol !== creditCol;
  const useSplitDebitCredit = (debitCol >= 0 && creditCol >= 0) ||
    (!hasSeparateAmount && (debitCol >= 0 || creditCol >= 0));
  for (let i = startRow; i < rows.length; i++) {
    const r = rows[i];
    const dateRaw = dateCol >= 0 ? r[dateCol] ?? '' : r[0] ?? '';
    const date = readDate(dateRaw, dayFirst);
    if (!date) {
      skippedRows++;
      previousBalance = undefined;
      continue;
    }
    if (firstValidDate === null) firstValidDate = date;

    const rawName = (descCol >= 0 ? r[descCol] : r[1]) || 'Bank Transaction';
    const memoText = memoCol >= 0 && memoCol !== descCol ? (r[memoCol] ?? '').trim() : '';
    const categoryText = memoText ? `${rawName} ${memoText}` : rawName;
    let amount: number | null = null;

    if (useSplitDebitCredit) {
      const debit = debitCol >= 0 ? readMoney(r[debitCol] ?? '') : null;
      const credit = creditCol >= 0 ? readMoney(r[creditCol] ?? '') : null;
      if (debit !== null && debit !== 0) amount = -Math.abs(debit);
      else if (credit !== null && credit !== 0) amount = Math.abs(credit);
      // A blank opposite cell is allowed, but a failed parse must not become zero.
      else if (debit === 0 && (credit === 0 || !r[creditCol])) amount = 0;
      else if (credit === 0 && !r[debitCol]) amount = 0;
    } else {
      const rawAmtCell = amountCol >= 0 ? r[amountCol] ?? '' : !hasHeader ? r[2] ?? '' : '';
      amount = readMoney(rawAmtCell);
      if (amount !== null && invertCreditCardSigns) {
        // Card issuers like Amex/Apple Card export purchases as positive numbers.
        amount = Object.is(-amount, -0) ? 0 : -amount;
      }
    }

    if (amount === null) {
      skippedRows++;
      previousBalance = undefined;
      continue;
    }

    if (balanceCol >= 0) {
      const parsedBal = readMoney(r[balanceCol] ?? '');
      if (parsedBal !== null) {
        const cents = Math.round(parsedBal * 100);
        // Rows with the same date have no date order. Infer their direction
        // from adjacent running balances when only one direction reconciles.
        if (date === firstValidDate && previousBalance?.date === date && firstDayAscending === undefined) {
          const ascending = previousBalance.cents + Math.round(amount * 100) === cents;
          const descending = cents + previousBalance.amountCents === previousBalance.cents;
          if (ascending !== descending) firstDayAscending = ascending;
        }
        const isAscending = date === firstValidDate ? firstDayAscending === true : date > firstValidDate;
        if (detectedBalanceDate === null || date > detectedBalanceDate ||
            (date === detectedBalanceDate && isAscending)) {
          detectedBalance = parsedBal;
          detectedBalanceDate = date;
        }
        previousBalance = { date, cents, amountCents: Math.round(amount * 100) };
      } else {
        previousBalance = undefined;
      }
    }

    // Keep IDs stable for files imported before locale parsing preserved the original description.
    const idName = normalizeLocaleCell(rawName, delimiter);
    const dedupKey = `${date}|${idName.toLowerCase().trim()}|${amount.toFixed(2)}`;
    const occurrence = seenKeys.get(dedupKey) ?? 0;
    seenKeys.set(dedupKey, occurrence + 1);

    const csvCategory = categoryCol >= 0 ? (r[categoryCol] ?? '').trim() : '';
    const inferredCategory = categorizeMerchant(categoryText, amount);
    const isEntryTypeToken =
      /^(?:sale|debit|credit|payment|ach[_\s-]*debit|ach[_\s-]*credit|debit[_\s-]*card|pos(?:[_\s-]*debit)?|check|wire|withdrawal|deposit|fee|adjustment|return|refund)$/i.test(
        csvCategory,
      );
    let category: string;
    let categoryFromSource = false;
    if (/^(?:transfer|xfer|credit card payment)$/i.test(csvCategory)) {
      category = 'Transfer';
    } else if (
      amount > 0 &&
      (/^(?:income|paycheck|payroll|salary|direct deposit|interest|dividends?)$/i.test(
        csvCategory,
      ) ||
        inferredCategory === 'Income' ||
        inferredCategory === 'Transfer')
    ) {
      // Ensure positive inflows that represent income or transfers are never labeled with
      // non-standard CSV labels that cash-flow analytics would mistake for retail refunds.
      category =
        /^(?:income|paycheck|payroll|salary|direct deposit|interest|dividends?)$/i.test(
          csvCategory,
        ) && inferredCategory !== 'Transfer'
          ? 'Income'
          : inferredCategory;
    } else if (csvCategory && csvCategory.length <= 24 && !isEntryTypeToken) {
      category = csvCategory;
      categoryFromSource = true;
    } else {
      category = inferredCategory;
    }

    transactions.push({
      transactionId: stableHashId(accountId, date, idName, amount, occurrence),
      date,
      name: rawName.slice(0, MAX_DESCRIPTION_CHARS),
      merchantName: cleanMerchantName(rawName),
      amount,
      category,
      inferredCategory,
      ...(categoryFromSource ? { categoryFromSource: true } : {}),
      pending: false,
      paymentChannel: 'other',
    });
  }

  return { format: 'csv', transactions, detectedBalance, balanceDate: detectedBalanceDate, skippedRows };
}

// ---------------------------------------------------------------------------
// Public Entry Point
// ---------------------------------------------------------------------------

/**
 * Parses either an OFX/QFX/QBO or CSV bank statement into normalized
 * transactions ready to upsert into `FinanceStore`.
 */
export function parseBankStatement(
  content: string,
  accountId: string,
  options?: { invertCreditCardSigns?: boolean },
): StatementImportResult {
  const trimmed = content.replace(/^\uFEFF/, '').trim();
  const xmlBody = trimmed.replace(/^(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->)\s*)+/, '');
  if (/^OFXHEADER\s*:\s*\d+/i.test(trimmed) || /^<(?:OFX\b|STMTTRN>)/i.test(xmlBody)) {
    return parseOfxStatement(trimmed, accountId);
  }
  return parseCsvStatement(trimmed, accountId, Boolean(options?.invertCreditCardSigns));
}

/**
 * Like `parseBankStatement`, but also accepts a PDF (sent as `pdf-base64:<data>`). PDF text is
 * extracted locally, converted to rows, and run through the same CSV pipeline.
 */
export async function parseStatementAny(
  content: string,
  accountId: string,
  options?: { invertCreditCardSigns?: boolean },
): Promise<StatementImportResult> {
  const result = await parseStatementContent(content, accountId, options);
  if (result.transactions.length > MAX_STATEMENT_ROWS) {
    throw new Error(`The statement has more than ${MAX_STATEMENT_ROWS.toLocaleString('en-US')} transactions. Export a shorter date range and retry.`);
  }
  return result;
}

async function parseStatementContent(
  content: string,
  accountId: string,
  options?: { invertCreditCardSigns?: boolean },
): Promise<StatementImportResult> {
  if (!isPdfPayload(content)) return parseBankStatement(content, accountId, options);
  const { csv, summaryBalance, funds, statementDate } = await pdfPayloadToCsv(content);
  const extras = { funds, statementDate };
  // Summary statements (e.g. 401(k) quarterly/period summaries) carry a balance but no dated rows.
  if (!csv) return { format: 'pdf', transactions: [], detectedBalance: summaryBalance, skippedRows: 0, ...extras };
  const parsed = parseCsvStatement(csv, accountId, Boolean(options?.invertCreditCardSigns));
  const useSummary = summaryBalance !== null && (statementDate !== null || parsed.detectedBalance === null);
  return {
    ...parsed,
    format: 'pdf',
    detectedBalance: useSummary ? summaryBalance : parsed.detectedBalance,
    balanceDate: useSummary ? statementDate : parsed.balanceDate,
    ...extras,
  };
}
