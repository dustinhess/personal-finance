/**
 * Live Stock, ETF & Mutual Fund Quote Provider (Yahoo Finance v8 Chart API).
 *
 * Fetches current market prices and 1-day change for brokerage holdings
 * during SimpleFIN sync and on-demand price refreshes. All network errors
 * or unrecognized symbols fail gracefully so SimpleFIN sync is never blocked.
 */

// ---------------------------------------------------------------------------
// Types & Rounding Helpers
// ---------------------------------------------------------------------------

export interface LiveQuote {
  symbol: string;
  price: number;
  previousClose: number | null;
  dayChange: number | null;
  dayChangePct: number | null;
  currency: string;
  asOf: string; // ISO timestamp
  source: 'yahoo';
}

export interface HistoricalPricePoint {
  date: string; // YYYY-MM-DD
  close: number;
}

export interface SymbolHistoryResult {
  symbol: string;
  currency: string;
  points: HistoricalPricePoint[];
}

// A household holds far fewer tickers. The limits keep a hostile feed from tying up syncs for hours.
const MAX_SYMBOLS = 300;
const LOOKUP_DEADLINE_MS = 60_000;
const MAX_QUOTE_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readJsonWithLimit<T>(res: Response, maxBytes = MAX_QUOTE_RESPONSE_BYTES): Promise<T | null> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) return null;
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return JSON.parse(text) as T;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged)) as T;
}

const NON_QUOTED_TICKERS = new Set(['CASH', 'USD', 'MMF']);

function round2(n: number): number {
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function round4(n: number): number {
  const r = Math.round((n + Number.EPSILON) * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

// ---------------------------------------------------------------------------
// Ticker Validation & Sanity Guards
// ---------------------------------------------------------------------------

/**
 * Returns true when `symbol` looks like a real exchange-traded stock, ETF,
 * or mutual fund ticker rather than a cash/placeholder identifier.
 */
export function isLookupTicker(symbol: string): boolean {
  const sym = symbol.trim().toUpperCase();
  if (!sym) return false;
  if (NON_QUOTED_TICKERS.has(sym) || /^POS\d+$/.test(sym)) return false;
  return /^[A-Z][A-Z0-9.-]{0,9}$/.test(sym);
}

/**
 * Guards against ticker collisions (e.g., an internal fund code matching an
 * unrelated foreign equity) by requiring the live price to stay within 0.2x–5x
 * of SimpleFIN's implied per-share price when SimpleFIN reported a market value.
 */
export function isSaneLivePrice(
  livePrice: number,
  shares: number,
  simplefinMarketValue: number,
): boolean {
  if (shares <= 0 || !Number.isFinite(livePrice) || livePrice <= 0) return false;
  if (simplefinMarketValue > 0) {
    const implied = simplefinMarketValue / shares;
    if (implied > 0 && (livePrice < implied * 0.2 || livePrice > implied * 5)) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Yahoo Finance Fetcher
// ---------------------------------------------------------------------------

interface YahooChartMeta {
  regularMarketPrice?: number;
  previousClose?: number;
  regularMarketTime?: number;
  currency?: string;
}

async function fetchSingleQuote(symbol: string, timeoutMs: number): Promise<LiveQuote | null> {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  const encoded = encodeURIComponent(symbol);

  for (const host of hosts) {
    try {
      const res = await fetch(
        `https://${host}/v8/finance/chart/${encoded}?range=5d&interval=1d`,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'personal-finance/1.1',
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (!res.ok) continue;

      const data = await readJsonWithLimit<{
        chart?: {
          result?: Array<{
            meta?: YahooChartMeta;
            indicators?: { quote?: Array<{ close?: Array<number | null> }> };
          }>;
        };
      }>(res);
      const chart = data?.chart?.result?.[0];
      const meta = chart?.meta;
      if (!meta) continue;

      const rawPrice = Number(meta.regularMarketPrice);
      if (!Number.isFinite(rawPrice) || rawPrice <= 0) continue;

      // `chartPreviousClose` is the close before the 5-day range starts, so it would turn the
      // day change into a five-day change. The prior session is the second-to-last daily bar.
      const closes = (chart?.indicators?.quote?.[0]?.close ?? []).filter(
        (c): c is number => typeof c === 'number' && Number.isFinite(c) && c > 0,
      );
      const rawPrev = closes.length >= 2 ? closes[closes.length - 2] : Number(meta.previousClose);
      const previousClose =
        Number.isFinite(rawPrev) && rawPrev > 0 ? round4(rawPrev) : null;
      const price = round4(rawPrice);
      const dayChange = previousClose != null ? round4(price - previousClose) : null;
      const dayChangePct =
        previousClose != null && previousClose > 0
          ? round2(((price - previousClose) / previousClose) * 100)
          : null;
      const asOf =
        typeof meta.regularMarketTime === 'number' &&
        Number.isFinite(meta.regularMarketTime) &&
        meta.regularMarketTime > 0
          ? new Date(meta.regularMarketTime * 1000).toISOString()
          : new Date().toISOString();

      return {
        symbol,
        price,
        previousClose,
        dayChange,
        dayChangePct,
        currency: (meta.currency || 'USD').toUpperCase(),
        asOf,
        source: 'yahoo',
      };
    } catch {
      // Try next host or fall back silently.
    }
  }

  return null;
}

/**
 * Fetches live quotes for a collection of ticker symbols with bounded
 * concurrency. Never throws; failed symbols are omitted from the returned map.
 */
export async function fetchLiveQuotes(
  symbols: Iterable<string>,
  options?: { timeoutMs?: number; concurrency?: number; deadlineMs?: number },
): Promise<Map<string, LiveQuote>> {
  const unique = new Set<string>();
  for (const raw of symbols) {
    const sym = raw.trim().toUpperCase();
    if (isLookupTicker(sym)) unique.add(sym);
  }

  const out = new Map<string, LiveQuote>();
  if (unique.size === 0) return out;

  const queue = [...unique].slice(0, MAX_SYMBOLS);
  const deadline = Date.now() + (options?.deadlineMs ?? LOOKUP_DEADLINE_MS);
  const timeoutMs = options?.timeoutMs ?? 6_000;
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 5, queue.length));

  const worker = async () => {
    while (queue.length > 0 && Date.now() < deadline) {
      const sym = queue.shift();
      if (!sym) break;
      const quote = await fetchSingleQuote(sym, timeoutMs);
      if (quote) out.set(sym, quote);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return out;
}

// ---------------------------------------------------------------------------
// 5-Year Historical Price Fetcher (Yahoo Finance v8 Chart API)
// ---------------------------------------------------------------------------

async function fetchSingleSymbolHistory(
  symbol: string,
  timeoutMs: number,
): Promise<SymbolHistoryResult | 'no-data' | null> {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  const encoded = encodeURIComponent(symbol);

  let emptyResponses = 0;
  for (const host of hosts) {
    try {
      const res = await fetch(
        `https://${host}/v8/finance/chart/${encoded}?range=5y&interval=1d`,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'personal-finance/1.1',
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (!res.ok) {
        if (res.status === 404) emptyResponses++;
        continue;
      }

      const data = await readJsonWithLimit<{
        chart?: {
          result?: Array<{
            meta?: YahooChartMeta;
            timestamp?: number[];
            indicators?: { quote?: Array<{ close?: Array<number | null> }> };
          }>;
        };
      }>(res);
      if (data?.chart?.result?.length === 0) {
        emptyResponses++;
        continue;
      }
      const result = data?.chart?.result?.[0];
      const timestamps = result?.timestamp;
      const closes = result?.indicators?.quote?.[0]?.close;
      if (!Array.isArray(timestamps) || !Array.isArray(closes)) continue;

      const byDate = new Map<string, number>();
      const len = Math.min(timestamps.length, closes.length);
      for (let i = 0; i < len; i++) {
        const ts = timestamps[i];
        const rawClose = Number(closes[i]);
        if (!Number.isFinite(ts) || ts <= 0) continue;
        if (!Number.isFinite(rawClose) || rawClose <= 0) continue;
        const date = new Date(ts * 1000).toISOString().slice(0, 10);
        byDate.set(date, round4(rawClose));
      }

      if (byDate.size === 0) {
        if (timestamps.length === 0 && closes.length === 0) emptyResponses++;
        continue;
      }

      const points: HistoricalPricePoint[] = [...byDate.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, close]) => ({ date, close }));

      return {
        symbol,
        currency: (result?.meta?.currency || 'USD').toUpperCase(),
        points,
      };
    } catch {
      // Try next host or fall back silently.
    }
  }

  // Only cache a miss if both hosts confirmed it. An outage or malformed reply is retryable.
  return emptyResponses === hosts.length ? 'no-data' : null;
}

/**
 * Fetches up to 5 years of daily closing prices for a collection of ticker
 * symbols with bounded concurrency. Never throws; failed symbols are omitted.
 */
export async function fetchHistoricalPrices(
  symbols: Iterable<string>,
  options?: { timeoutMs?: number; concurrency?: number; deadlineMs?: number; onNoData?: (symbol: string) => void },
): Promise<Map<string, SymbolHistoryResult>> {
  const unique = new Set<string>();
  for (const raw of symbols) {
    const sym = raw.trim().toUpperCase();
    if (isLookupTicker(sym)) unique.add(sym);
  }

  const out = new Map<string, SymbolHistoryResult>();
  if (unique.size === 0) return out;

  const queue = [...unique].slice(0, MAX_SYMBOLS);
  const deadline = Date.now() + (options?.deadlineMs ?? LOOKUP_DEADLINE_MS);
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 5, queue.length));

  const worker = async () => {
    while (queue.length > 0 && Date.now() < deadline) {
      const sym = queue.shift();
      if (!sym) break;
      const history = await fetchSingleSymbolHistory(sym, timeoutMs);
      if (history === 'no-data') options?.onNoData?.(sym);
      else if (history) out.set(sym, history);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return out;
}

/**
 * A forced refresh skips the cache, and read-only callers can ask for one. So refreshes run one at a
 * time, and a symbol fetched within `floorMs` is not fetched again.
 */
export function createRefreshGate(floorMs: number) {
  const fetchedAt = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const result = queue.then(task);
      queue = result.catch(() => {});
      return result;
    },
    due: (symbol: string): boolean => (fetchedAt.get(symbol) ?? 0) + floorMs <= Date.now(),
    fetched(symbols: Iterable<string>): void {
      for (const symbol of symbols) fetchedAt.set(symbol, Date.now());
    },
  };
}
