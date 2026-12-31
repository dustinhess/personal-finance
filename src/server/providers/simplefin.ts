/**
 * SimpleFIN Bridge Connector (`beta-bridge.simplefin.org`).
 *
 * Implements the SimpleFIN Protocol v1/v2 read-only client:
 * 1. Claims a user-pasted Base64 Setup Token via HTTP POST to obtain a
 *    permanent Basic-Auth Access URL (encrypted at rest via AES-256-GCM).
 * 2. Syncs accounts, balances, pending + posted transactions (`pending=1`),
 *    and brokerage holdings (`accounts[].holdings`, e.g., Vanguard ETFs/funds)
 *    via `GET <accessUrl>/accounts?start-date=<epoch>&pending=1&version=2`.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { withHttpLogging } from '../debugLog.js';
import type { FinanceStore } from '../store.js';
import type { AccountType } from '../types.js';
import { untrustedText } from '../untrusted.js';
import { categorizeMerchant, cleanMerchantName, MAX_MONEY } from './importer.js';
import { fetchLiveQuotes, isSaneLivePrice, type LiveQuote } from './quotes.js';

// ---------------------------------------------------------------------------
// SimpleFIN Wire Types
// ---------------------------------------------------------------------------

interface SimpleFinHolding {
  id?: string;
  symbol?: string;
  description?: string;
  shares?: string | number;
  market_value?: string | number;
  cost_basis?: string | number | null;
  purchase_price?: string | number | null;
  currency?: string;
}

interface SimpleFinTransaction {
  id: string;
  posted?: number; // 0 when pending
  transacted_at?: number;
  amount: string;
  description: string;
  payee?: string;
  memo?: string;
  pending?: boolean;
}

interface SimpleFinAccount {
  org?: {
    id?: string;
    domain?: string;
    name?: string;
    'sfin-url'?: string;
  };
  id: string;
  name: string;
  currency?: string;
  balance?: string;
  'available-balance'?: string;
  'balance-date'?: number;
  transactions?: SimpleFinTransaction[];
  holdings?: SimpleFinHolding[];
}

interface SimpleFinResponse {
  errors?: string[];
  errlist?: Array<{ code?: string; msg?: string }>;
  accounts?: SimpleFinAccount[];
}

// SimpleFIN Bridge can take >30s when upstream bank aggregators are slow.
export const SIMPLEFIN_TIMEOUT_MS = 60_000;
// Real claim and Access URLs are a few hundred characters at most.
const MAX_URL_CHARS = 2048;
// Far more than any household has. Duplicate detection compares accounts with each other.
const MAX_ACCOUNTS = 500;
const MAX_HOLDINGS = 5_000;
// SQLite takes at most 32,766 values in one query, and pending cleanup passes one per transaction.
const MAX_TRANSACTIONS = 30_000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_SHORT_BODY_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 1000;

// ---------------------------------------------------------------------------
// URL Validation, SSRF Protection & Credential Helpers
// ---------------------------------------------------------------------------

/**
 * Strips Basic-Auth userinfo from any URLs appearing in error strings so
 * SimpleFIN credentials are never persisted to SQLite or returned to callers.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
}

const MAX_SERVER_MESSAGES = 25;
const MAX_SERVER_MESSAGE_CHARS = 500;

/** Error texts in a response, without credentials. The server controls their number and length. */
function serverMessages(data: SimpleFinResponse): string[] {
  return [
    ...(Array.isArray(data.errors) ? data.errors : []),
    ...(Array.isArray(data.errlist) ? data.errlist : []).map((e) =>
      typeof e?.msg === 'string' && e.msg.trim() ? e.msg : e?.code,
    ),
  ]
    .slice(0, MAX_SERVER_MESSAGES)
    .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    .map((e) => redactUrlCredentials(e.trim()).slice(0, MAX_SERVER_MESSAGE_CHARS));
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Addresses that are not on the public internet: this machine, home and carrier networks, reserved ranges. */
const NON_PUBLIC_ADDRESSES = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
  // Documentation, benchmarking and anycast relay ranges: never routable to a real bank,
  // but block them anyway so a literal or DNS answer can never reach a reserved address.
  ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
  ['192.175.48.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24],
] as const) {
  // These also match IPv4-mapped IPv6 (::ffff:10.0.0.1). NAT64 embeds the IPv4 address after 64:ff9b::.
  NON_PUBLIC_ADDRESSES.addSubnet(address, bits, 'ipv4');
  NON_PUBLIC_ADDRESSES.addSubnet(`64:ff9b::${address}`, 96 + bits, 'ipv6');
}
for (const [address, bits] of [
  ['::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16],
  // Benchmarking, ORCHID, documentation-adjacent DART and SRv6 SID ranges.
  ['2001:2::', 48], ['2001:10::', 28], ['2001:20::', 28], ['3fff::', 20], ['5f00::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) {
  NON_PUBLIC_ADDRESSES.addSubnet(address, bits, 'ipv6');
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion) return NON_PUBLIC_ADDRESSES.check(host, ipVersion === 6 ? 'ipv6' : 'ipv4');

  // Reject single-label hostnames (e.g., `metadata`, `intranet`) that cannot be public FQDNs.
  if (!host.includes('.')) return true;
  return false;
}

/**
 * Validates that a SimpleFIN claim URL or Access URL uses HTTPS, points to a
 * non-private public host (blocking SSRF to loopback/RFC1918/metadata IPs),
 * and optionally carries Basic-Auth credentials.
 */
function validateSimpleFinUrl(
  rawUrl: string,
  options: { requireCredentials?: boolean; label: string },
): URL {
  if (rawUrl.length > MAX_URL_CHARS) throw new Error(`SimpleFIN ${options.label} is too long.`);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid SimpleFIN ${options.label}.`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Insecure ${parsed.protocol} SimpleFIN ${options.label} rejected. HTTPS is required.`);
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(
      `SimpleFIN ${options.label} points to a local or private network host and was rejected.`,
    );
  }
  if (options.requireCredentials && !parsed.username && !parsed.password) {
    throw new Error('SimpleFIN Access URL is missing Basic Auth credentials.');
  }
  return parsed;
}

// Resolve at socket creation so HTTPS can only connect to addresses we checked. Keep the
// hostname on the request for the Host header, TLS server name and certificate verification.
// Literal IPs bypass lookup and are checked by validateSimpleFinUrl.
const lookupPublicAddress: net.LookupFunction = (hostname, options, callback) => {
  dns.promises.lookup(hostname, { all: true }).then((addresses) => {
    if (!addresses.length || addresses.some((a) => NON_PUBLIC_ADDRESSES.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) {
      callback(new Error('The SimpleFIN address leads to a local or private network device and was rejected.'), '');
    } else if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  }, (error) => callback(error, ''));
};

interface SimpleFinHttpResponse {
  status: number;
  ok: boolean;
  headers: IncomingMessage['headers'];
  body: IncomingMessage;
}

const MAX_SIMPLEFIN_REDIRECTS = 5;
// SimpleFIN Bridge returns HTTP 307 to the same URL ("Response not ready yet.") while an
// upstream bank refresh is in flight. Poll with a short pause until ready or the 60s deadline.
const MAX_SIMPLEFIN_POLL_REDIRECTS = 25;
const SAME_URL_POLL_DELAY_MS = 2_000;
const MAX_POLL_DELAY_MS = 10_000;
const SIMPLEFIN_STILL_REFRESHING_MSG =
  'SimpleFIN Bridge is still refreshing your bank data (response not ready yet). Please wait a minute and try syncing again.';

function parseRetryAfterMs(header: string | string[] | undefined): number | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return null;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(MAX_POLL_DELAY_MS, Math.round(seconds * 1000));
}

async function fetchSimpleFin(
  url: string,
  { method = 'GET', headers }: { method?: string; headers: Record<string, string> },
): Promise<SimpleFinHttpResponse> {
  let sawPendingPoll = false;
  try {
    let target = new URL(url);
    if (target.username || target.password) throw new Error('Unexpected credentials in SimpleFIN request URL.');
    const initialOrigin = target.origin;
    const deadline = Date.now() + SIMPLEFIN_TIMEOUT_MS;
    let pathRedirects = 0;
    let sameUrlPolls = 0;

    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        if (sawPendingPoll) throw new Error(SIMPLEFIN_STILL_REFRESHING_MSG);
        const err = new Error('SimpleFIN request timed out');
        err.name = 'TimeoutError';
        throw err;
      }

      const currentUrl = target.href;
      const res = await withHttpLogging(currentUrl, method, () => new Promise<SimpleFinHttpResponse>((resolve, reject) => {
        const req = https.request(target, {
          method,
          headers,
          agent: false,
          lookup: lookupPublicAddress,
          signal: AbortSignal.timeout(remainingMs),
        }, (body) => {
          const status = body.statusCode ?? 0;
          resolve({ status, ok: status >= 200 && status < 300, headers: body.headers, body });
        });
        req.on('error', reject);
        req.end();
      }));

      // https.request never follows redirects. Only follow 307/308 redirects that stay on the
      // exact same HTTPS origin (SimpleFIN Bridge polls /accounts with same-URL 307 while refreshing).
      if (res.status >= 300 && res.status < 400) {
        res.body.destroy();
        const rawLocation = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
        if ((res.status === 307 || res.status === 308) && rawLocation) {
          let next: URL;
          try {
            next = new URL(rawLocation, target);
          } catch {
            throw new Error(
              `SimpleFIN request returned an unexpected redirect (${res.status}), which is blocked for security.`,
            );
          }
          if (next.protocol === 'https:' && next.origin === initialOrigin && !next.username && !next.password) {
            if (res.status === 307 && next.href === target.href) {
              sawPendingPoll = true;
              if (sameUrlPolls >= MAX_SIMPLEFIN_POLL_REDIRECTS) {
                throw new Error(SIMPLEFIN_STILL_REFRESHING_MSG);
              }
              sameUrlPolls++;
              const delayMs = parseRetryAfterMs(res.headers['retry-after']) ?? SAME_URL_POLL_DELAY_MS;
              const waitMs = Math.min(delayMs, Math.max(0, deadline - Date.now()));
              if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
            } else {
              if (pathRedirects >= MAX_SIMPLEFIN_REDIRECTS) {
                throw new Error(`SimpleFIN request returned too many redirects (${res.status}).`);
              }
              pathRedirects++;
            }
            target = next;
            continue;
          }
        }
        throw new Error(
          `SimpleFIN request returned an unexpected redirect (${res.status}), which is blocked for security.`,
        );
      }
      return res;
    }
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      if (sawPendingPoll) {
        throw new Error(SIMPLEFIN_STILL_REFRESHING_MSG);
      }
      throw new Error(
        `SimpleFIN request timed out after ${Math.round(SIMPLEFIN_TIMEOUT_MS / 1000)}s. Please try again.`,
      );
    }
    throw new Error(redactUrlCredentials(e.message || 'SimpleFIN network request failed.'));
  }
}

/** Reads a response body up to `maxBytes`, so a hostile server can't fill the memory. */
async function readBody(res: SimpleFinHttpResponse, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Exiting the async iterator also destroys the stream on overflow.
  for await (const value of res.body) {
    size += value.byteLength;
    if (size > maxBytes) {
      throw new Error('SimpleFIN sent far more data than expected, so nothing was saved.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The start of an error page, without credentials. Empty when it can't be read. */
async function readErrorText(res: SimpleFinHttpResponse, maxChars: number): Promise<string> {
  const text = await readBody(res, MAX_SHORT_BODY_BYTES).catch(() => '');
  return redactUrlCredentials(text).slice(0, maxChars);
}

/** The server's account id, or a hash of it when it holds hidden characters, line breaks or very long text. */
function safeAccountId(id: string): string {
  return untrustedText(id, 128) === id ? id : `h_${crypto.createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/** Parses an account response, cutting overlong fields and refusing absurd row counts. */
async function readAccounts(res: SimpleFinHttpResponse): Promise<SimpleFinResponse> {
  const text = await readBody(res, MAX_RESPONSE_BYTES);
  let data: SimpleFinResponse;
  try {
    data = JSON.parse(text, (_key, value) => (typeof value === 'string' ? value.slice(0, MAX_FIELD_CHARS) : value));
  } catch {
    throw new Error('SimpleFIN returned an invalid JSON response. Please try syncing again.');
  }
  if (!data || typeof data !== 'object') {
    throw new Error('SimpleFIN returned an unexpected empty response.');
  }
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  const count = (key: 'holdings' | 'transactions') =>
    accounts.reduce((sum, acc) => sum + (Array.isArray(acc?.[key]) ? acc[key].length : 0), 0);
  for (const [label, found, max] of [
    ['accounts', accounts.length, MAX_ACCOUNTS],
    ['holdings', count('holdings'), MAX_HOLDINGS],
    ['transactions', count('transactions'), MAX_TRANSACTIONS],
  ] as const) {
    if (found > max) throw new Error(`SimpleFIN returned more than ${max.toLocaleString('en-US')} ${label}, so nothing was saved.`);
  }
  // Account ids reach the assistant, and tools match on them, so they are made safe once, here.
  for (const acc of accounts) {
    if (typeof acc?.id === 'string' && acc.id.trim()) acc.id = safeAccountId(acc.id);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Setup Token Claim
// ---------------------------------------------------------------------------

/**
 * Claims a SimpleFIN Base64 Setup Token (or accepts an already-claimed
 * `https://user:pass@...` Access URL) and returns the Access URL.
 */
export async function claimSimpleFinSetupToken(setupToken: string): Promise<string> {
  const trimmed = setupToken.trim();

  if (/^https:\/\//i.test(trimmed)) {
    validateSimpleFinUrl(trimmed, { requireCredentials: true, label: 'Access URL' });
    return trimmed;
  }
  if (/^http:\/\//i.test(trimmed)) {
    throw new Error('Insecure http:// Access URL rejected. SimpleFIN requires https://.');
  }

  // Strip embedded whitespace from wrapped copy-pastes and normalize base64url characters.
  const compact = trimmed.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("That doesn't look like a SimpleFIN setup token. Copy the whole token from SimpleFIN Bridge and paste it again.");
  }

  const claimUrl = Buffer.from(compact, 'base64').toString('utf8').trim();
  if (!URL.canParse(claimUrl)) {
    throw new Error("That setup token didn't work. Copy a new one from SimpleFIN Bridge and paste the whole token.");
  }
  const parsedClaim = validateSimpleFinUrl(claimUrl, {
    requireCredentials: false,
    label: 'Setup Token claim URL',
  });

  const res = await fetchSimpleFin(parsedClaim.toString(), {
    method: 'POST',
    headers: { 'Content-Length': '0' },
  });

  if (!res.ok) res.body.destroy();
  if (res.status === 403) {
    throw new Error(
      'This SimpleFIN Setup Token was already claimed or expired. Generate a fresh Setup Token in SimpleFIN Bridge (Apps -> New Connection).',
    );
  }
  if (!res.ok) {
    throw new Error(`SimpleFIN claim failed (${res.status}).`);
  }

  const accessUrl = (await readBody(res, MAX_SHORT_BODY_BYTES)).trim();
  validateSimpleFinUrl(accessUrl, { requireCredentials: true, label: 'Access URL' });
  return accessUrl;
}

// ---------------------------------------------------------------------------
// Classification & Institution Helpers
// ---------------------------------------------------------------------------

function pickInstitutionAccent(orgName: string): string {
  const lower = orgName.toLowerCase();
  if (lower.includes('chase')) return '#0b6efd';
  if (lower.includes('vanguard')) return '#96151d';
  if (lower.includes('tbk')) return '#0d9488';
  if (lower.includes('fidelity')) return '#16a34a';
  if (lower.includes('schwab')) return '#0284c7';
  if (lower.includes('amex') || lower.includes('american express')) return '#2563eb';
  if (lower.includes('capital one')) return '#dc2626';
  if (lower.includes('bank of america')) return '#e11d48';
  if (lower.includes('ally')) return '#7c3aed';
  return '#0ea5e9';
}

function inferSimpleFinAccountType(
  accountName: string,
  orgName: string,
  signedBalance: number,
  hasHoldings: boolean,
): { type: AccountType; subtype: string } {
  const nameLower = accountName.toLowerCase();
  const orgLower = orgName.toLowerCase();

  const hasExplicitDepositKeyword = /\b(?:checking|savings)\b/i.test(nameLower);
  const isExplicitInvestment =
    hasHoldings ||
    /\b(?:401\s*\(?k\)?|403\s*\(?b\)?|457\s*\(?b\)?|ira|roth|brokerage|529|retirement|pension)\b/i.test(
      nameLower,
    ) ||
    (!hasExplicitDepositKeyword && /\binvest\w*\b/i.test(nameLower));

  if (isExplicitInvestment) {
    const subtype = /\broth\b/i.test(nameLower)
      ? 'roth ira'
      : /\bira\b/i.test(nameLower)
        ? 'ira'
        : /\b401\b/i.test(nameLower)
          ? '401(k)'
          : /\b529\b/i.test(nameLower)
            ? '529'
            : 'brokerage';
    return { type: 'investment', subtype };
  }

  // Check explicit credit cards before brokerage org heuristics (e.g., Fidelity Rewards Visa),
  // while excluding debit cards (e.g., "Debit Card Checking").
  if (
    !/\bdebit\b/i.test(nameLower) &&
    /\b(?:credit|card|sapphire|freedom|slate|ink|visa|mastercard|amex|discover|quicksilver|venture|savor)\b/i.test(
      nameLower,
    )
  ) {
    return { type: 'credit', subtype: 'credit card' };
  }

  if (/\b(?:mortgage|loan|auto\s*(?:loan|finance)|heloc|line of credit)\b/i.test(nameLower)) {
    const subtype = /\bmortgage\b/i.test(nameLower)
      ? 'mortgage'
      : /\bheloc\b/i.test(nameLower)
        ? 'heloc'
        : 'loan';
    return { type: 'loan', subtype };
  }

  if (
    /\b(?:sav(?:ings?|er)?|money market|cd|certificate of deposit|reserve)\b/i.test(nameLower)
  ) {
    return { type: 'depository', subtype: 'savings' };
  }

  if (/\bcheck(?:ing)?\b/i.test(nameLower)) {
    return { type: 'depository', subtype: 'checking' };
  }

  if (
    orgLower.includes('vanguard') ||
    orgLower.includes('fidelity') ||
    orgLower.includes('schwab')
  ) {
    return { type: 'investment', subtype: 'brokerage' };
  }

  if (signedBalance < 0) {
    return { type: 'credit', subtype: 'credit card' };
  }

  return { type: 'depository', subtype: 'checking' };
}

function extractMaskFromName(name: string): string | null {
  const m = name.match(/(?:\.{2,4}|x{2,4}|\*{2,4}|#|\()(\d{4})\)?/i);
  return m ? m[1] : null;
}

function toNumber(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null;
  const cleaned = typeof v === 'string' ? v.trim().replace(/[$,\s]/g, '') : v;
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Math.abs(n) <= MAX_MONEY ? n : null;
}

/**
 * Converts a SimpleFIN timestamp to a `YYYY-MM-DD` calendar date. Banks that only report a
 * date send midnight UTC, which must stay on that UTC date; real timestamps (evening purchases)
 * are converted to the local calendar date so they don't slip to the next day.
 */
export function bankCalendarDate(isoTs: string): string {
  const d = new Date(isoTs);
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0) {
    return isoTs.slice(0, 10);
  }
  return localIsoDate(d);
}

function safeEpochToIso(epochSeconds: number | null | undefined): string | null {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null;
  }
  const d = new Date(epochSeconds * 1000);
  if (!Number.isFinite(d.getTime())) return null;
  const year = d.getUTCFullYear();
  if (year < 1970 || year > 2100) return null;
  return d.toISOString();
}

function localIsoDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Normalizes a SimpleFIN signed balance according to account type:
 * - `depository` / `investment`: keep sign as reported so overdrafts or margin
 *   balances stay negative instead of turning into positive assets.
 * - `credit`: negate SimpleFIN's sign (owed balances are negative in SimpleFIN)
 *   so debt is positive and credit-card overpayments/refunds stay negative.
 * - `loan`: use magnitude to stay resilient across banks that report loan
 *   principal with either sign.
 */
function normalizeSimpleFinBalance(signedBalance: number, accountType: AccountType): number {
  let normalized: number;
  if (accountType === 'credit') {
    normalized = -signedBalance;
  } else if (accountType === 'loan') {
    normalized = Math.abs(signedBalance);
  } else {
    normalized = signedBalance;
  }
  return Object.is(normalized, -0) ? 0 : normalized;
}

// ---------------------------------------------------------------------------
// Account, Transaction & Holdings Sync
// ---------------------------------------------------------------------------

// A bank can reuse a transaction ID across accounts. Preserve existing IDs (and their
// local edits) only for the account that owns them, including after a reconnect.
function transactionIdResolver(store: FinanceStore, accountId: string) {
  const occurrences = new Map<string, number>();
  return (id: string, date: string, description: string, amount: number): string => {
    const raw = typeof id === 'string' ? id.trim() : '';
    if (raw) {
      const legacy = `sfin_${raw}`;
      if (store.hasAccountTransaction(accountId, legacy)) return legacy;
      const digest = crypto.createHash('sha256').update(JSON.stringify([accountId, raw])).digest('hex');
      return `sf2_${digest.slice(0, 32)}`;
    }
    // Count identical ID-less rows within each account response, matching statement imports.
    const digest = crypto.createHash('sha256')
      .update(`${accountId}|${date}|${description}|${amount.toFixed(2)}`)
      .digest('hex').slice(0, 18);
    const occurrence = occurrences.get(digest) ?? 0;
    occurrences.set(digest, occurrence + 1);
    return occurrence === 0 ? `sfin_gen_${digest}` : `sf2_gen_${digest}_${occurrence}`;
  };
}

export interface SimpleFinSyncSummary {
  accountsSynced: number;
  transactionsSynced: number;
  holdingsSynced: number;
  quotesUpdated: number;
  institutions: string[];
  warnings: string[];
  /** The bridge answered but returned no usable accounts, only errors (e.g. a login needing attention). */
  connectionFailed: boolean;
}

export async function syncSimpleFinConnection(
  store: FinanceStore,
  itemId: string,
  accessUrl: string,
  options?: {
    daysWindow?: number;
    balancesOnly?: boolean;
    label?: string;
    accountId?: string;
    /** Refresh a saved connection, and never create one. */
    existingOnly?: boolean;
  },
): Promise<SimpleFinSyncSummary> {
  // Disconnecting during a sync must not bring the connection and its Access URL back.
  const mustExist = options?.existingOnly || store.hasConnection(itemId);
  const assertStillConnected = () => {
    if (mustExist && !store.hasConnection(itemId)) {
      throw new Error('This connection was removed, so nothing was saved.');
    }
  };
  assertStillConnected();
  const parsedUrl = validateSimpleFinUrl(accessUrl, {
    requireCredentials: true,
    label: 'Access URL',
  });
  const username = safeDecodeURIComponent(parsedUrl.username);
  const password = safeDecodeURIComponent(parsedUrl.password);
  parsedUrl.username = '';
  parsedUrl.password = '';
  parsedUrl.search = '';
  parsedUrl.hash = '';

  const base = parsedUrl.toString().replace(/\/accounts\/?$/i, '').replace(/\/+$/, '');
  // Enforce SimpleFIN's 45-day maximum lookback window even if a caller passes a larger value.
  const days = Math.min(45, Math.max(7, Math.round(options?.daysWindow ?? store.getSyncDaysWindow())));
  const params = new URLSearchParams({ version: '2' });

  if (options?.accountId) {
    const simpleFinAccountId = options.accountId.replace(/^sfin_/, '').trim();
    if (simpleFinAccountId) params.set('account', simpleFinAccountId);
  }

  if (options?.balancesOnly) {
    params.set('balances-only', '1');
  } else {
    const startEpoch = Math.floor(Date.now() / 1000) - days * 86_400;
    params.set('start-date', String(startEpoch));
    params.set('pending', '1');
  }

  const endpoint = `${base}/accounts?${params.toString()}`;
  const auth = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');

  const res = await fetchSimpleFin(endpoint, {
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json',
      'User-Agent': 'personal-finance/1.1',
    },
  });

  if (res.status === 403) {
    res.body.destroy();
    throw new Error(
      'SimpleFIN Access URL was rejected (403). Your token may have been revoked or your SimpleFIN subscription paused.',
    );
  }
  if (res.status === 402) {
    res.body.destroy();
    throw new Error(
      'SimpleFIN returned 402 Payment Required. Check your subscription status at beta-bridge.simplefin.org.',
    );
  }
  if (!res.ok) {
    throw new Error(`SimpleFIN sync failed (${res.status}): ${await readErrorText(res, 220)}`);
  }

  const data = await readAccounts(res);
  // A partial bank response must not replace a known balance with a fabricated zero.
  const receivedAccounts = Array.isArray(data.accounts) ? data.accounts : [];
  const accounts = receivedAccounts.filter(
    (acc) => typeof acc?.id === 'string' && acc.id.trim() && toNumber(acc.balance) !== null,
  );

  const warnings = serverMessages(data);
  if (accounts.length !== receivedAccounts.length) {
    warnings.push(`Skipped ${receivedAccounts.length - accounts.length} account(s) with missing IDs or invalid balances.`);
  }
  const uniqueWarnings = [...new Set(warnings)];

  const institutionSet = new Set<string>();
  for (const acc of accounts) {
    // A partial refresh or brokerage feed can omit or send an empty string for currency.
    // Preserve a non-empty stored unit, falling back to USD when blank.
    acc.currency =
      acc.currency?.trim().toUpperCase() ||
      store.getAccountCurrency(`sfin_${acc.id}`)?.trim().toUpperCase() ||
      'USD';
    const orgName = acc.org?.name?.trim() || acc.org?.domain?.trim();
    if (orgName) institutionSet.add(orgName);
  }

  const institutions = [...institutionSet].sort();
  const existingLabel = store.getConnectionLabel(itemId);
  const defaultLabel =
    options?.label ||
    existingLabel ||
    (institutions.length > 0
      ? `SimpleFIN (${institutions.slice(0, 3).join(', ')}${institutions.length > 3 ? ` +${institutions.length - 3}` : ''})`
      : 'SimpleFIN Bridge');

  let transactionsSynced = 0;
  let holdingsSynced = 0;
  let quotesUpdated = 0;
  // Older connections whose accounts this sync migrated onto `itemId` (reconnect with a new token).
  const migratedFromItemIds = new Set<string>();

  // Fetch live stock/ETF/fund quotes before entering the synchronous SQLite transaction.
  let liveQuotes = new Map<string, LiveQuote>();
  if (!options?.balancesOnly) {
    const symbolsToFetch: string[] = [];
    for (const acc of accounts) {
      if (acc.currency !== 'USD' || !Array.isArray(acc.holdings)) continue;
      for (const h of acc.holdings) {
        if ((h.currency?.trim() || acc.currency).toUpperCase() !== 'USD') continue;
        const shares = toNumber(h.shares) ?? 0;
        const sym = (h.symbol || '').trim();
        if (shares > 0 && sym) symbolsToFetch.push(sym);
      }
    }
    if (symbolsToFetch.length > 0) {
      try {
        liveQuotes = await fetchLiveQuotes(symbolsToFetch);
      } catch {
        liveQuotes = new Map();
      }
    }
  }

  // Commit the connection, accounts, holdings, and transactions atomically so a
  // mid-sync exception never leaves partial state in SQLite.
  const connectionFailedAll = accounts.length === 0 && uniqueWarnings.length > 0;
  // Missing balance dates all share one fallback. Millisecond differences from
  // processing order otherwise change which duplicate is primary on each sync.
  const syncedAt = new Date().toISOString();
  store.runInTransaction(() => {
    assertStillConnected();
    store.upsertConnection({
      itemId,
      provider: 'simplefin',
      label: defaultLabel,
      accentColor: '#0ea5e9',
      accessToken: accessUrl,
      status: connectionFailedAll ? 'error' : 'connected',
      lastError: uniqueWarnings.length ? uniqueWarnings.join(' | ') : null,
      ...(connectionFailedAll || options?.accountId ? {} : { lastSyncedAt: syncedAt }),
      isDemo: false,
    });

    for (const acc of accounts) {
      const orgName = acc.org?.name?.trim() || acc.org?.domain?.trim() || 'Connected Bank';
      const accName = (acc.name || acc.id || 'Account').trim();
      const accentColor = pickInstitutionAccent(orgName);
      const signedBal = toNumber(acc.balance)!;
      const availBal = toNumber(acc['available-balance']);
      const holdings = acc.holdings ?? [];
      const accountId = `sfin_${acc.id}`;
      // Preserve `investment` classification during `balancesOnly` syncs (or partial
      // responses omitting `holdings`) when holdings are already stored for the account.
      const hasHoldings = Array.isArray(acc.holdings)
        ? holdings.length > 0
        : store.accountHasHoldings(accountId);
      const { type, subtype } = inferSimpleFinAccountType(
        accName,
        orgName,
        signedBal,
        hasHoldings,
      );

      const override = store.getAccountTypeOverride(accountId);
      const effectiveType = override?.type ?? type;
      let normalizedBalance = normalizeSimpleFinBalance(signedBal, effectiveType);
      const rawAvailable =
        availBal !== null
          ? effectiveType === 'credit'
            ? Math.abs(availBal)
            : availBal
          : null;
      const normalizedAvailable =
        rawAvailable !== null && Object.is(rawAvailable, -0) ? 0 : rawAvailable;

      const updatedAt = safeEpochToIso(acc['balance-date']) ?? syncedAt;

      // Prepare holdings before upserting the account so live quote valuation deltas
      // can be reflected in the investment account's balance atomically.
      let accountValuationDelta = 0;
      const preparedHoldings: Array<{
        holdingId: string;
        symbol: string;
        description: string;
        shares: number;
        marketValue: number;
        costBasis: number | null;
        purchasePrice: number | null;
        currentPrice: number | null;
        dayChange: number | null;
        dayChangePct: number | null;
        priceUpdatedAt: string | null;
        priceSource: 'yahoo' | 'simplefin' | null;
        currency: string;
      }> = [];

      if (!options?.balancesOnly && Array.isArray(acc.holdings)) {
        for (let i = 0; i < holdings.length; i++) {
          const h = holdings[i];
          const shares = toNumber(h.shares) ?? 0;
          const sfMarketValue = toNumber(h.market_value) ?? 0;
          const costBasis = toNumber(h.cost_basis);
          const purchasePrice = toNumber(h.purchase_price);
          const symbol = (h.symbol || h.description || `POS${i + 1}`).trim();
          const currency = (h.currency?.trim() || acc.currency?.trim() || 'USD').toUpperCase();
          const holdingId = `sfin_h_${acc.id}_${(h.id || symbol).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}_${i}`;

          const quote = liveQuotes.get(symbol.toUpperCase());
          const useLiveQuote =
            acc.currency === 'USD' && currency === 'USD' &&
            Boolean(quote) &&
            quote!.currency === currency &&
            isSaneLivePrice(quote!.price, shares, sfMarketValue);

          const effectiveMarketValue = useLiveQuote
            ? Math.round((shares * quote!.price + Number.EPSILON) * 100) / 100
            : sfMarketValue;
          if (useLiveQuote) {
            accountValuationDelta += effectiveMarketValue - sfMarketValue;
            quotesUpdated++;
          }

          const fallbackPrice =
            shares > 0 && sfMarketValue > 0
              ? Math.round((sfMarketValue / shares + Number.EPSILON) * 100) / 100
              : null;

          preparedHoldings.push({
            holdingId,
            symbol,
            description: h.description?.trim() || symbol,
            shares,
            marketValue: effectiveMarketValue,
            costBasis,
            purchasePrice,
            currentPrice: useLiveQuote ? quote!.price : fallbackPrice,
            dayChange: useLiveQuote ? quote!.dayChange : null,
            dayChangePct: useLiveQuote ? quote!.dayChangePct : null,
            priceUpdatedAt: useLiveQuote ? quote!.asOf : null,
            priceSource: useLiveQuote ? 'yahoo' : fallbackPrice != null ? 'simplefin' : null,
            currency,
          });
        }
      }

      if (effectiveType === 'investment' && Math.abs(accountValuationDelta) >= 0.005) {
        normalizedBalance =
          Math.round((normalizedBalance + accountValuationDelta + Number.EPSILON) * 100) / 100;
      }

      const previousItemId = store.getAccountItemId(accountId);
      if (previousItemId && previousItemId !== itemId) migratedFromItemIds.add(previousItemId);

      store.upsertAccount({
        accountId,
        itemId,
        institutionName: orgName,
        accentColor,
        name: accName,
        officialName: accName,
        mask: extractMaskFromName(accName),
        type,
        subtype,
        currentBalance: normalizedBalance,
        rawBalance: signedBal,
        availableBalance: normalizedAvailable,
        currency: acc.currency?.trim().toUpperCase() || 'USD',
        updatedAt,
        isDemo: false,
      });

      // Replace holdings snapshot for brokerage accounts (e.g., Vanguard). When SimpleFIN
      // returns a holdings array at all (even empty), it is authoritative, so fully sold
      // positions are cleared instead of lingering from the previous sync.
      if (!options?.balancesOnly && Array.isArray(acc.holdings)) {
        store.clearAccountHoldings(accountId);
        for (const ph of preparedHoldings) {
          store.upsertHolding({
            holdingId: ph.holdingId,
            accountId,
            symbol: ph.symbol,
            description: ph.description,
            shares: ph.shares,
            marketValue: ph.marketValue,
            costBasis: ph.costBasis,
            purchasePrice: ph.purchasePrice,
            currentPrice: ph.currentPrice,
            dayChange: ph.dayChange,
            dayChangePct: ph.dayChangePct,
            priceUpdatedAt: ph.priceUpdatedAt,
            priceSource: ph.priceSource,
            currency: ph.currency,
            isDemo: false,
          });
          holdingsSynced++;
        }
      }

      // Upsert posted & pending transactions, then prune stale pending entries
      // whose bank IDs disappeared after posting. Guard on `Array.isArray(acc.transactions)`
      // so partial institution errors omitting the array do not wipe pending charges.
      if (!options?.balancesOnly && Array.isArray(acc.transactions)) {
        const activePendingIds: string[] = [];
        let invalidAmounts = 0;
        const resolveTransactionId = transactionIdResolver(store, accountId);
        for (const txn of acc.transactions) {
          const amount = toNumber(txn.amount);
          if (amount === null) {
            invalidAmounts++;
            continue;
          }

          const isPending = Boolean(txn.pending || !txn.posted || txn.posted === 0);
          const epoch =
            txn.posted && txn.posted > 0
              ? txn.posted
              : txn.transacted_at && txn.transacted_at > 0
                ? txn.transacted_at
                : null;
          const isoTs = safeEpochToIso(epoch);
          const date = isoTs ? bankCalendarDate(isoTs) : localIsoDate();
          const rawDesc = (txn.payee || txn.description || txn.memo || 'Transaction').trim();
          // Inspect payee, description, and memo together so descriptors like
          // `APPLE.COM/BILL` in `description` categorize accurately even when `payee` is just `Apple`.
          const categoryText = [txn.payee, txn.description, txn.memo].filter(Boolean).join(' ');
          const transactionId = resolveTransactionId(txn.id, date, rawDesc, amount);

          if (isPending) {
            activePendingIds.push(transactionId);
          }

          store.upsertTransaction({
            transactionId,
            accountId,
            itemId,
            date,
            name: txn.description?.trim() || rawDesc,
            merchantName: cleanMerchantName(rawDesc),
            amount,
            category: categorizeMerchant(categoryText || rawDesc, amount, effectiveType),
            pending: isPending,
            paymentChannel: 'other',
            isDemo: false,
          });
          transactionsSynced++;
        }
        if (invalidAmounts) {
          uniqueWarnings.push(`Skipped ${invalidAmounts} transaction(s) with invalid amounts. Pending cleanup deferred for this account.`);
        } else {
          store.pruneStalePendingTransactions(accountId, activePendingIds);
        }
      }
    }

    if (!options?.balancesOnly) {
      store.reconcileDividendReinvestments(0);
    }

    store.updateConnectionStatus(
      itemId,
      connectionFailedAll ? 'error' : 'connected',
      uniqueWarnings.length ? uniqueWarnings.join(' | ') : null,
      // A one-account or balances-only refresh must not make auto-sync skip the other accounts.
      !(options?.accountId || options?.balancesOnly),
    );

    // If reconnecting with a fresh Setup Token migrated accounts off an older SimpleFIN
    // connection (leaving it with 0 accounts), remove the superseded connection so future
    // syncs never retry a revoked or undecryptable token.
    if (accounts.length > 0 && !options?.accountId) {
      store.pruneSupersededSimpleFinConnections(itemId, [...migratedFromItemIds]);
    }
  });

  const currencyWarning = store.getCurrencyWarning('live');
  if (currencyWarning) uniqueWarnings.push(currencyWarning);
  return {
    accountsSynced: accounts.length,
    transactionsSynced,
    holdingsSynced,
    quotesUpdated,
    institutions,
    warnings: uniqueWarnings,
    connectionFailed: connectionFailedAll,
  };
}

// ---------------------------------------------------------------------------
// Historical Backfill (Chunked Multi-Window Ingestion)
// ---------------------------------------------------------------------------

export interface SimpleFinBackfillSummary {
  requestsMade: number;
  historicalChunksFetched: number;
  initialTransactionsSynced: number;
  historicalTransactionsUpserted: number;
  earliestDateFetched: string | null;
  stopReason: string;
  warnings: string[];
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Performs a one-time, rate-limit-safe historical backfill for a SimpleFIN
 * connection by first running a standard 45-day sync (updating balances,
 * holdings, live quotes, and pending transactions) and then walking backward
 * in `chunkDays` windows (default 60, max 90) up to `maxChunks` (default 15,
 * max 18) until two consecutive empty windows or an API/quota limit is hit.
 */
export async function backfillSimpleFinConnection(
  store: FinanceStore,
  itemId: string,
  accessUrl: string,
  options?: { chunkDays?: number; maxChunks?: number; delayMs?: number },
): Promise<SimpleFinBackfillSummary> {
  const parsedUrl = validateSimpleFinUrl(accessUrl, {
    requireCredentials: true,
    label: 'Access URL',
  });
  const username = safeDecodeURIComponent(parsedUrl.username);
  const password = safeDecodeURIComponent(parsedUrl.password);
  parsedUrl.username = '';
  parsedUrl.password = '';
  parsedUrl.search = '';
  parsedUrl.hash = '';

  const base = parsedUrl.toString().replace(/\/accounts\/?$/i, '').replace(/\/+$/, '');
  const auth = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');

  const chunkDays = Math.min(90, Math.max(30, Math.round(options?.chunkDays ?? 60)));
  const maxChunks = Math.min(18, Math.max(1, Math.round(options?.maxChunks ?? 15)));
  const delayMs = Math.min(10_000, Math.max(0, Math.round(options?.delayMs ?? 1500)));

  // Phase 1: Standard 45-day sync to refresh balances, holdings, quotes, and pending txns.
  const initialSummary = await syncSimpleFinConnection(store, itemId, accessUrl, {
    existingOnly: true,
    daysWindow: 45,
  });

  let requestsMade = 1;
  let historicalChunksFetched = 0;
  let historicalTransactionsUpserted = 0;
  let earliestDateFetched: string | null = null;
  let stopReason = `Reached maxChunks limit (${maxChunks})`;
  const warningSet = new Set<string>(initialSummary.warnings);

  // Start 1 day after the 45-day boundary so boundary-second transactions are never missed.
  const firstBoundaryEpoch = Math.floor(Date.now() / 1000) - 45 * 86_400;
  let cursorEndEpoch = firstBoundaryEpoch + 86_400;
  let consecutiveEmptyChunks = 0;

  // Phase 2: Walk backward in chunkDays windows without modifying balances, holdings, or pending txns.
  for (let chunkIdx = 0; chunkIdx < maxChunks; chunkIdx++) {
    await sleepMs(delayMs);

    const chunkStartEpoch = cursorEndEpoch - chunkDays * 86_400;
    const params = new URLSearchParams({
      version: '2',
      'start-date': String(chunkStartEpoch),
      'end-date': String(cursorEndEpoch),
    });
    const endpoint = `${base}/accounts?${params.toString()}`;

    let res: SimpleFinHttpResponse;
    try {
      res = await fetchSimpleFin(endpoint, {
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: 'application/json',
          'User-Agent': 'personal-finance/1.1',
        },
      });
      requestsMade++;
    } catch (err) {
      const msg = redactUrlCredentials((err as Error).message || 'SimpleFIN backfill request failed');
      warningSet.add(msg);
      stopReason = `Network/request error: ${msg}`;
      break;
    }

    if (res.status === 429 || res.status === 403 || res.status === 402) {
      res.body.destroy();
      stopReason = `HTTP ${res.status} from SimpleFIN`;
      warningSet.add(stopReason);
      break;
    }
    if (!res.ok) {
      stopReason = `HTTP ${res.status}: ${await readErrorText(res, 180)}`;
      warningSet.add(stopReason);
      break;
    }

    let data: SimpleFinResponse;
    try {
      data = await readAccounts(res);
    } catch (err) {
      stopReason = (err as Error).message;
      warningSet.add(stopReason);
      break;
    }

    const chunkWarnings = serverMessages(data);
    for (const w of chunkWarnings) warningSet.add(w);

    if (chunkWarnings.some((w) => /rate\s*limit|too many|quota|limit exceeded/i.test(w))) {
      stopReason = 'SimpleFIN rate-limit/quota warning received';
      break;
    }

    historicalChunksFetched++;
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    let chunkPostedCount = 0;

    store.runInTransaction(() => {
      for (const acc of accounts) {
        if (!Array.isArray(acc.transactions) || acc.transactions.length === 0) continue;
        const accountId = `sfin_${acc.id}`;
        if (store.getAccountItemId(accountId) !== itemId) {
          warningSet.add('Skipped history for an account unavailable on this connection.');
          continue;
        }

        const orgName = acc.org?.name?.trim() || acc.org?.domain?.trim() || 'Connected Bank';
        const accName = (acc.name || acc.id || 'Account').trim();
        const signedBal = toNumber(acc.balance) ?? 0;
        const hasHoldings = Array.isArray(acc.holdings)
          ? acc.holdings.length > 0
          : store.accountHasHoldings(accountId);
        const { type } = inferSimpleFinAccountType(accName, orgName, signedBal, hasHoldings);
        const effectiveType = store.getAccountTypeOverride(accountId)?.type ?? type;

        const resolveTransactionId = transactionIdResolver(store, accountId);
        for (const txn of acc.transactions) {
          // Skip pending transactions so historical chunks never re-insert ghost pending items.
          if (txn.pending || !txn.posted || txn.posted === 0) continue;

          const amount = toNumber(txn.amount);
          if (amount === null) continue;

          const isoTs = safeEpochToIso(txn.posted);
          const date = isoTs ? bankCalendarDate(isoTs) : localIsoDate();
          const rawDesc = (txn.payee || txn.description || txn.memo || 'Transaction').trim();
          const categoryText = [txn.payee, txn.description, txn.memo].filter(Boolean).join(' ');
          const transactionId = resolveTransactionId(txn.id, date, rawDesc, amount);

          store.upsertTransaction({
            transactionId,
            accountId,
            itemId,
            date,
            name: txn.description?.trim() || rawDesc,
            merchantName: cleanMerchantName(rawDesc),
            amount,
            category: categorizeMerchant(categoryText || rawDesc, amount, effectiveType),
            pending: false,
            paymentChannel: 'other',
            isDemo: false,
          });

          chunkPostedCount++;
          historicalTransactionsUpserted++;
          if (!earliestDateFetched || date < earliestDateFetched) {
            earliestDateFetched = date;
          }
        }
      }
    });

    if (chunkPostedCount === 0) {
      consecutiveEmptyChunks++;
      if (consecutiveEmptyChunks >= 2) {
        stopReason = 'Reached institution history limit (2 consecutive empty windows)';
        break;
      }
    } else {
      consecutiveEmptyChunks = 0;
    }

    cursorEndEpoch = chunkStartEpoch;
  }

  return {
    requestsMade,
    historicalChunksFetched,
    initialTransactionsSynced: initialSummary.transactionsSynced,
    historicalTransactionsUpserted,
    earliestDateFetched,
    stopReason,
    warnings: [...warningSet],
  };
}
