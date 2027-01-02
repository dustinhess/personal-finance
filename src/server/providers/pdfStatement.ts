/**
 * Local PDF bank-statement reader. Text is extracted on this machine with pdf.js (no network,
 * no OCR), grouped into visual lines, and turned into Date/Description/Amount/Balance rows that
 * the CSV pipeline then categorizes and dedupes like any other statement.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { PDFDocumentProxy } from 'pdfjs-dist';

export const PDF_NO_TEXT_ERROR =
  'This PDF has no readable text layer (it looks scanned or image-only). Download the CSV/OFX export from your bank instead; scanned PDFs are not supported.';

interface TextItem { str: string; x: number; y: number; w: number }

/** Statements the user uploads travel as base64 inside the statement text field. */
export const PDF_PREFIX = 'pdf-base64:';

export function isPdfPayload(content: string): boolean {
  return content.startsWith(PDF_PREFIX);
}

export async function extractLines(bytes: Uint8Array): Promise<string[]> {
  return (await extractPositionedLines(bytes)).map((l) => l.text);
}

export interface PositionedLine { text: string; y: number }

export const MAX_PDF_PAGES = 200;
export const MAX_PDF_LINES = 100_000;
/** Decoded PDF bytes: MAX_STATEMENT_CHARS (7 MiB) of base64 decodes to at most 5,502,592 bytes. */
export const MAX_PDF_BYTES = 5_502_592;
/** A statement should extract in well under a second; bound a pathological file's CPU instead of stalling the server. */
export const PDF_READ_TIMEOUT_MS = 30_000;
/** Text items across the whole document, well above any real statement's, to stop a page of millions of items. */
const MAX_PDF_ITEMS = 1_000_000;

const pdfTimeoutMessage = (ms: number): string =>
  `This PDF took more than ${Math.max(1, Math.round(ms / 1000))} seconds to read. Export a shorter statement or use CSV/OFX.`;

/** Races `work` against a timeout (fallback when running in-process without a backing module file). */
function withTimeout<T>(work: () => Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  return Promise.race([work(), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function extractPositionedLinesInProcess(
  bytes: Uint8Array,
  timeoutMs = PDF_READ_TIMEOUT_MS,
): Promise<PositionedLine[]> {
  // Bundled builds have no worker file on disk; hand pdf.js its in-process worker handler.
  const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({
    data: bytes,
    useSystemFonts: false,
    verbosity: 0,
    disableFontFace: true,
    // pdfjs-dist v6 removed isEvalSupported from DocumentInitParameters; keep it false at runtime if present.
    ...({ isEvalSupported: false } as Record<string, unknown>),
  });
  try {
    return await withTimeout(
      async () => readDocumentLines(await loading.promise),
      timeoutMs,
      pdfTimeoutMessage(timeoutMs),
    );
  } finally {
    await loading.destroy().catch(() => undefined);
  }
}

function canSpawnSelfWorker(): boolean {
  if (!isMainThread || !import.meta.url.startsWith('file:')) return false;
  try {
    return fs.existsSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export async function extractPositionedLines(
  bytes: Uint8Array,
  timeoutMs = PDF_READ_TIMEOUT_MS,
): Promise<PositionedLine[]> {
  if (!canSpawnSelfWorker()) {
    return extractPositionedLinesInProcess(bytes, timeoutMs);
  }
  return await new Promise<PositionedLine[]>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { pfPdfWorker: true, bytes },
      // Keep any pdf.js console noise off the parent's MCP JSON-RPC stdout channel.
      stdout: true,
      stderr: true,
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(pdfTimeoutMessage(timeoutMs))));
    }, timeoutMs);
    timer.unref();

    worker.once('message', (msg: { ok?: boolean; lines?: PositionedLine[]; error?: string }) => {
      if (msg && msg.ok && Array.isArray(msg.lines)) {
        const lines = msg.lines;
        finish(() => resolve(lines));
      } else {
        finish(() => reject(new Error(msg?.error || 'Could not read this PDF.')));
      }
    });
    worker.once('error', (err) => {
      finish(() => reject(err));
    });
    worker.once('exit', (code) => {
      finish(() => reject(new Error(`PDF reader exited unexpectedly (code ${code}).`)));
    });
  });
}

if (!isMainThread && (workerData as { pfPdfWorker?: boolean; bytes?: Uint8Array } | null)?.pfPdfWorker) {
  const payload = workerData as { bytes: Uint8Array };
  void extractPositionedLinesInProcess(payload.bytes).then(
    (lines) => parentPort?.postMessage({ ok: true, lines }),
    (err) => parentPort?.postMessage({ ok: false, error: (err as Error)?.message || String(err) }),
  );
}

async function readDocumentLines(doc: PDFDocumentProxy): Promise<PositionedLine[]> {
  if (doc.numPages > MAX_PDF_PAGES) {
    throw new Error(`This PDF has ${doc.numPages} pages (limit ${MAX_PDF_PAGES}). Export a shorter statement or use CSV/OFX.`);
  }
  const lines: PositionedLine[] = [];
  let itemCount = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    if (itemCount + content.items.length > MAX_PDF_ITEMS) {
      throw new Error(`This PDF has more than ${MAX_PDF_ITEMS.toLocaleString('en-US')} text items. Export a shorter statement or use CSV/OFX.`);
    }
    itemCount += content.items.length;
    const items: TextItem[] = [];
    for (const it of content.items as Array<{ str?: string; transform?: number[]; width?: number }>) {
      if (!it.str || !it.str.trim() || !it.transform) continue;
      items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width ?? 0 });
    }
    // Group by baseline (top to bottom), then left to right.
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    let cur: TextItem[] = [];
    let curY = NaN;
    const flush = () => {
      if (!cur.length) return;
      if (lines.length >= MAX_PDF_LINES) {
        throw new Error(`This PDF has more than ${MAX_PDF_LINES.toLocaleString('en-US')} lines. Export a shorter statement or use CSV/OFX.`);
      }
      cur.sort((a, b) => a.x - b.x);
      let text = '';
      let end = -Infinity;
      for (const it of cur) {
        // A wide gap separates table cells; keep it visible as two spaces.
        text += (text ? (it.x - end > 6 ? '  ' : (it.x - end > 0.5 ? ' ' : '')) : '') + it.str.trim();
        end = it.x + it.w;
      }
      // Reading-order key: later pages sort after earlier ones, higher on the page sorts first.
      lines.push({ text: text.trim(), y: p * 100000 - curY });
      cur = [];
    };
    for (const it of items) {
      if (cur.length && Math.abs(it.y - curY) > 2.5) flush();
      if (!cur.length) curY = it.y;
      cur.push(it);
    }
    flush();
  }
  return lines;
}

// The digit run is capped (31 chars, far beyond any real amount) so a long unbroken run of digits and
// commas cannot make the matcher rescan the run from every comma, which was quadratic in its length.
const MONEY = String.raw`\(?-?\$?\s?\d[\d,]{0,30}\.\d{2}\)?-?(?:\s?CR|\s?DR)?`;
export const MONEY_G = new RegExp(`(?<![\\w.])${MONEY}(?![\\w.])`, 'g');
const DATE_LEAD = /^(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:,? \d{4})?)\b\s*(?:\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\s+)?/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function toNum(raw: string): number {
  let s = raw.trim();
  const credit = /CR$/i.test(s);
  s = s.replace(/\s?(?:CR|DR)$/i, '');
  let neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s) || /DR$/i.test(raw.trim());
  s = s.replace(/[()$\s,-]/g, '');
  const n = Number(s);
  if (credit) neg = false;
  return neg ? -n : n;
}

function yearHint(lines: string[]): number {
  for (const l of lines.slice(0, 60)) {
    const m = l.match(/\b(20\d{2})\b/);
    if (m) return Number(m[1]);
  }
  return new Date().getFullYear();
}

/** Month (1-12) of a date written without a year (`12/28`, `Dec 28`), else null. */
function yearlessMonth(raw: string): number | null {
  const named = raw.match(/^([A-Za-z]{3})[a-z]*\.? \d{1,2}$/);
  if (named) {
    const mo = MONTHS.indexOf(named[1].toLowerCase()) + 1;
    return mo > 0 ? mo : null;
  }
  const num = raw.match(/^(\d{1,2})[/-]\d{1,2}$/);
  return num ? Number(num[1]) : null;
}

function normalizeDate(raw: string, year: number): string {
  const m = raw.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:,? (\d{4}))?$/);
  if (m) {
    const mo = MONTHS.indexOf(m[1].toLowerCase()) + 1;
    return `${m[3] ?? year}-${String(mo).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  if (/^\d{1,2}[/-]\d{1,2}$/.test(raw)) return `${raw.replace('-', '/')}/${year}`;
  return raw;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Pulls the statement's closing balance from summary text when no running balance exists. */
function summaryBalance(lines: string[]): number | null {
  for (const l of lines) {
    if (/\b(?:ending|closing|new|statement)\s+balance\b/i.test(l) && !DATE_LEAD.test(l)) {
      const nums = l.match(MONEY_G);
      if (nums) return toNum(nums[nums.length - 1]);
    }
  }
  return null;
}

export interface StatementFund { name: string; beginningBalance: number | null; endingBalance: number }
export interface PdfStatementRows {
  csv: string;
  summaryBalance: number | null;
  funds: StatementFund[];
  /** End of the statement period (YYYY-MM-DD), when the statement states one. */
  statementDate: string | null;
}

function isoFromUs(raw: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (!m || Number(m[3]) < 1900 || Number(m[3]) > 2100) return null;
  const date = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const time = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === date ? date : null;
}

function statementPeriodEnd(lines: string[]): string | null {
  for (const l of lines) {
    const m = l.match(/period\s+(?:of\s+)?(\d{1,2}\/\d{1,2}\/\d{4})\s+(?:to|through|-)\s+(\d{1,2}\/\d{1,2}\/\d{4})/i);
    if (m) return isoFromUs(m[2]);
  }
  return null;
}

/**
 * Finds the "Investment Detail" table of a retirement/brokerage summary statement. Fund names
 * wrap around the vertically centered number row, so each text line joins the nearest number row.
 */
export function parseFunds(lines: PositionedLine[]): StatementFund[] {
  const start = lines.findIndex((l) => /^(?:investment|fund)\s+(?:detail|summary|balances?)\b/i.test(l.text));
  if (start < 0) return [];
  const section: PositionedLine[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^total\b/i.test(lines[i].text)) break;
    if (/^statement printed\b/i.test(lines[i].text) || /^balance by investment\b/i.test(lines[i].text)) break;
    section.push(lines[i]);
  }
  const countMoney = (t: string) => (t.match(MONEY_G) ?? []).length;
  const numeric = section.filter((l) => countMoney(l.text) >= 2);
  if (!numeric.length) return [];
  const isHeader = (t: string) => /^investment\b.*\bbalance\b/i.test(t) || /\bbeginning balance\b/i.test(t);
  const parts = new Map<PositionedLine, PositionedLine[]>(numeric.map((n) => [n, [n]]));
  for (const l of section) {
    if (numeric.includes(l) || isHeader(l.text)) continue;
    let best = numeric[0];
    for (const n of numeric) if (Math.abs(n.y - l.y) < Math.abs(best.y - l.y)) best = n;
    parts.get(best)!.push(l);
  }
  const funds: StatementFund[] = [];
  for (const n of numeric) {
    const nums = n.text.match(MONEY_G)!.map(toNum);
    const name = parts.get(n)!
      .sort((a, b) => a.y - b.y)
      .map((l) => (l === n ? n.text.slice(0, n.text.search(MONEY_G)) : l.text))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name) continue;
    funds.push({ name, beginningBalance: nums.length > 2 ? nums[0] : null, endingBalance: nums[nums.length - 1] });
  }
  return funds;
}

/**
 * Some layouts put the date, description and amount on separate visual lines. When a dated line
 * has no amount, join the next few undated lines up to the first one that carries money.
 */
export function joinSplitRows(lines: string[]): string[] {
  const hasMoney = (t: string) => { const r = MONEY_G.test(t); MONEY_G.lastIndex = 0; return r; };
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!DATE_LEAD.test(line) || hasMoney(line)) { out.push(line); continue; }
    let joined = line;
    let end = -1;
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      if (DATE_LEAD.test(lines[j])) break;
      joined += ' ' + lines[j];
      if (hasMoney(lines[j])) { end = j; break; }
    }
    if (end < 0) { out.push(line); continue; }
    // A running balance may sit on its own line right after the amount.
    const onlyMoney = (t: string) => hasMoney(t) && !t.replace(MONEY_G, '').trim();
    while (end + 1 < lines.length && onlyMoney(lines[end + 1]) && (joined.match(MONEY_G) ?? []).length < 2) {
      end++;
      joined += ' ' + lines[end];
    }
    out.push(joined);
    i = end;
  }
  return out;
}

export function pdfLinesToCsv(rawLines: string[]): PdfStatementRows {
  const lines = joinSplitRows(rawLines);
  const statementDate = statementPeriodEnd(lines);
  const year = yearHint(lines);
  const out: string[] = ['Date,Description,Amount,Balance'];
  let section: 'debit' | 'credit' | null = null;
  let prevBal: number | null = null;
  let rows = 0;
  // Dates without a year take the statement's year; a statement running from December into
  // January moves to the next year when the month number wraps back down.
  let rowYear = year;
  let prevMonth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!DATE_LEAD.test(line)) {
      const hasMoney = MONEY_G.test(line);
      MONEY_G.lastIndex = 0;
      if (!hasMoney && /\b(?:withdrawals?|debits?|purchases?|checks? paid|payments? and other debits|fees?)\b/i.test(line)) {
        section = 'debit';
        prevBal = null;
      } else if (!hasMoney && /\b(?:deposits?|credits?|payments? and other credits)\b/i.test(line)) {
        section = 'credit';
        prevBal = null;
      } else if (!hasMoney && /\baccount\s+(?:number|#|ending)\b/i.test(line)) {
        section = null;
        prevBal = null;
      }
      continue;
    }
    const dm = line.match(DATE_LEAD)!;
    let rest = line.slice(dm[0].length);
    const nums = rest.match(MONEY_G);
    MONEY_G.lastIndex = 0;
    if (!nums || nums.length === 0) continue;
    let amtRaw: string;
    let bal: number | null = null;
    if (nums.length >= 2) {
      amtRaw = nums[nums.length - 2];
      bal = toNum(nums[nums.length - 1]);
    } else amtRaw = nums[0];
    // One pass: replacing amount by amount is quadratic on a very long line.
    let desc = rest.replace(MONEY_G, ' ').replace(/\s+/g, ' ').trim();
    if (!desc) desc = 'Bank Transaction';
    let amt = toNum(amtRaw);
    const explicitSign = /^\(|^-|-$|CR$|DR$/i.test(amtRaw.trim());
    if (bal !== null && prevBal !== null) {
      // Reconcile against the running balance when it explains the movement.
      if (Math.abs(prevBal + Math.abs(amt) - bal) < 0.005) amt = Math.abs(amt);
      else if (Math.abs(prevBal - Math.abs(amt) - bal) < 0.005) amt = -Math.abs(amt);
    } else if (!explicitSign && section === 'debit') amt = -Math.abs(amt);
    if (bal !== null) prevBal = bal;
    const mo = yearlessMonth(dm[1]);
    if (mo !== null) {
      if (prevMonth && mo < prevMonth - 6) rowYear++;
      prevMonth = mo;
    }
    out.push([normalizeDate(dm[1], rowYear), q(desc), amt.toFixed(2), bal === null ? '' : bal.toFixed(2)].join(','));
    rows++;
  }
  return { csv: rows ? out.join('\n') : '', summaryBalance: summaryBalance(lines), funds: [], statementDate };
}

export async function pdfPayloadToCsv(payload: string): Promise<PdfStatementRows> {
  const bytes = Uint8Array.from(Buffer.from(payload.slice(PDF_PREFIX.length), 'base64'));
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`This PDF is more than 5.25 MiB. Export a shorter statement or use CSV/OFX.`);
  }
  if (bytes.length < 8 || Buffer.from(bytes.subarray(0, 5)).toString() !== '%PDF-') {
    throw new Error('That file is not a valid PDF.');
  }
  let positioned: PositionedLine[];
  try {
    positioned = await extractPositionedLines(bytes);
  } catch (e) {
    const msg = (e as Error).message || '';
    if (/password/i.test(msg)) throw new Error('This PDF is password-protected. Remove the password and try again.');
    throw new Error(`Could not read this PDF: ${msg}`);
  }
  const lines = positioned.map((l) => l.text);
  if (lines.join('').replace(/\s/g, '').length < 20) throw new Error(PDF_NO_TEXT_ERROR);
  return { ...pdfLinesToCsv(lines), funds: parseFunds(positioned) };
}
