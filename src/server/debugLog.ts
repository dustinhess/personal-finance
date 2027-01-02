/**
 * Debug log: an in-memory ring buffer of server events (tool calls, outgoing HTTP calls,
 * sync runs, console warnings/errors), mirrored to <dataDir>/logs/debug-log.jsonl so it
 * survives restarts.
 *
 * Warnings and errors are always recorded. Info/debug entries (every tool call and HTTP
 * request) are recorded only while debug logging is enabled (setting `debug_logging_enabled`).
 *
 * Every entry is scrubbed BEFORE it is stored, so neither the viewer, the file on disk nor an
 * export can contain SimpleFIN setup tokens, access URLs, Basic/Bearer credentials, passwords
 * or full account/card numbers. Exports are scrubbed a second time as a backstop.
 */

import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogCategory = 'tool' | 'http' | 'sync' | 'system';

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
export const LOG_CATEGORIES: readonly LogCategory[] = ['tool', 'http', 'sync', 'system'];

export interface DebugLogEntry {
  id: number;
  ts: string;
  level: LogLevel;
  category: LogCategory;
  message: string;
  durationMs?: number;
  details?: unknown;
}

export interface DebugLogQuery {
  levels?: LogLevel[];
  categories?: LogCategory[];
  search?: string;
  limit?: number;
}

const MAX_ENTRIES = 2000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_STRING_CHARS = 2000;
const MAX_ARRAY_ITEMS = 25;
const MAX_OBJECT_KEYS = 60;
const MAX_DEPTH = 6;
const MAX_KEY_CHARS = 100;
const MAX_TOOL_NAME_CHARS = 100;
const MAX_DETAILS_CHARS = 16_000;

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/** Keys whose values are secrets: dropped entirely. */
const SECRET_KEY_RE =
  /token|secret|passw|passwd|credential|access_?url|accessurl|authorization|cookie|api_?key|apikey|auth(?:_|(?=[A-Z]|$))|setup|master_?key|private_?key|session_?id|signature/i;
/** Keys whose values are account identifiers: masked to the last 4 digits. */
const ACCOUNT_KEY_RE = /account_?number|acct_?num|routing|(?:^|_)ssn(?:_|$)|card_?number|\biban\b|^number$/i;

/** Bank statements: only their length is logged. */
const OMITTED_KEY = 'statementText';

function maskDigits(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length <= 4) return '••••';
  return `••••${digits.slice(-4)}`;
}

/** Scrubs secrets and long account/card numbers out of free text. */
export function scrubText(input: string): string {
  let s = input.replace(/\\\//g, '/');
  // Percent-encoded URL credentials (https%3A%2F%2Fuser%3Apass%40host).
  // The lookbehind stands in for the scheme name, which would be rescanned from every word in it.
  s = s.replace(/(?<=[a-z0-9+.-])(?::|%3A)(?:\/|%2F){2}[^\s/"'<>]*?(?:@|%40)/gi, '://[redacted]@');
  // Credentials embedded in URLs (SimpleFIN access URLs are https://user:pass@host/...).
  s = s.replace(/(?<=[a-z0-9+.-]:\/\/)[^/\s@"'<>]+@/gi, '[redacted]@');
  // Authorization header values.
  s = s.replace(/\b(Basic|Bearer|Token)\s+[A-Za-z0-9+/=._~-]{8,}/gi, '$1 [redacted]');
  // SimpleFIN claim URLs carry the one-time secret in the path.
  s = s.replace(/\/claim\/[^\s/?#"'<>]+/gi, '/claim/[redacted]');
  // key=value / "key": "value" pairs for secret-looking keys. Each word is tested once, from its start.
  s = s.replace(
    /(["']?)(?<![A-Za-z_])(?=[A-Za-z_]*(?:token|secret|password|passwd|access_?url|accessurl|api_?key|apikey|authorization|cookie|master_?key|private_?key|session_?id|signature))([A-Za-z_]+)\1(\s*[:=]\s*)(["']?)[^\s"'&,;}]+\4/gi,
    '$1$2$1$3$4[redacted]$4',
  );
  // Long base64 / random token-looking strings (SimpleFIN setup tokens are base64 URLs).
  s = s.replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, (m) =>
    /\d/.test(m) && /[A-Za-z]/.test(m) ? '[redacted-token]' : m,
  );
  // IBANs, with or without spaces, and account numbers with a letter prefix (Z12345678).
  s = s.replace(/(?<![\w-])[A-Z]{2}\d{2}(?:[A-Z0-9]{11,30}|(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,4})?)(?![\w-])/g, (m) => maskDigits(m));
  s = s.replace(/(?<![\w-])[A-Z]{1,3}\d{6,}(?![\w-])/g, (m) => maskDigits(m));
  // Card-style grouped numbers (1234 5678 9012 3456 / 1234-5678-...).
  s = s.replace(/(?<![\w-])(?:\d{4}[ -]){2,4}\d{1,4}(?![\w-])/g, (m) => maskDigits(m));
  // Hyphenated numbers (1234-5678, 123-45-6789), except dates and year ranges.
  s = s.replace(/(?<![\w-])\d{2,8}(?:-\d{2,8}){1,4}(?![\w-])/g, (m) =>
    m.replace(/-/g, '').length < 8 || /^(?:(?:19|20)\d\d-\d\d-\d\d|\d\d-\d\d-(?:19|20)\d\d|(?:19|20)\d\d-(?:19|20)\d\d)$/.test(m)
      ? m
      : maskDigits(m),
  );
  // Bare runs of 8+ digits (account numbers). Not part of identifiers like imp_1734....
  s = s.replace(/(?<![\w.])\d{8,}(?![\w.])/g, (m) => maskDigits(m));
  return s;
}

/** Sibling keys that hold the *name* of a field whose value lives in a neighbouring key. */
const NAME_KEYS = new Set(['name', 'key', 'field', 'header', 'param', 'parameter', 'label', 'prop', 'property']);
const VALUE_KEYS = new Set(['value', 'val', 'content', 'data', 'text']);
/** A bare label or flag that names a secret: "password", "--api-key", "Authorization:", "token=". */
const SECRET_LABEL_RE = /^\s*-{0,2}[\w.-]*[:=]?\s*$/;

function isSecretLabel(v: unknown): boolean {
  return typeof v === 'string' && v.length <= 60 && SECRET_LABEL_RE.test(v) && SECRET_KEY_RE.test(v.replace(/-/g, '_'));
}

/** Deep-copies a value with secrets removed and sizes capped. */
export function redactValue(value: unknown, maxString = MAX_STRING_CHARS, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    // Scrub before clipping so a secret cut by the length limit cannot keep its leading part.
    const scrubbed = scrubText(value.length > maxString * 8 ? value.slice(0, maxString * 8) : value);
    return scrubbed.length > maxString ? `${scrubbed.slice(0, maxString)}… [${value.length} chars]` : scrubbed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Error) {
    return { name: value.name, message: redactValue(value.message, maxString) };
  }
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) {
    // argv-style arrays split a secret from its label: ['--token', 'abc'] or ['password:', 'abc'].
    const out = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((v, i, arr) =>
        i > 0 && isSecretLabel(arr[i - 1]) && v !== null && v !== undefined && v !== ''
          ? '[redacted]'
          : redactValue(v, maxString, depth + 1),
      );
    if (value.length > MAX_ARRAY_ITEMS) out.push(`… ${value.length - MAX_ARRAY_ITEMS} more`);
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    // {name: 'password', value: 'abc'} splits the secret's label and value across two fields.
    const splitSecret = entries.some(([k, v]) => NAME_KEYS.has(k.toLowerCase()) && isSecretLabel(v));
    for (const [rawKey, v] of entries.slice(0, MAX_OBJECT_KEYS)) {
      // Callers choose key names, so they need a length limit too.
      const k = rawKey.length > MAX_KEY_CHARS ? `${rawKey.slice(0, MAX_KEY_CHARS)}…` : rawKey;
      if (splitSecret && VALUE_KEYS.has(k.toLowerCase()) && v !== null && v !== undefined && v !== '') {
        out[k] = '[redacted]';
      } else if (k === OMITTED_KEY) {
        out[k] = `[not logged, ${String(v ?? '').length} chars]`;
      } else if (SECRET_KEY_RE.test(k)) {
        out[k] = v === null || v === undefined || v === '' ? v : '[redacted]';
      } else if (ACCOUNT_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        out[k] = maskDigits(String(v));
      } else {
        out[k] = redactValue(v, maxString, depth + 1);
      }
    }
    if (entries.length > MAX_OBJECT_KEYS) out['…'] = `${entries.length - MAX_OBJECT_KEYS} more keys`;
    return out;
  }
  return String(value);
}

/** Caps one entry's details, so the 2000-entry ring also has a size limit. */
function boundDetails(details: unknown): unknown {
  const size = details === undefined ? 0 : (JSON.stringify(details)?.length ?? 0);
  return size > MAX_DETAILS_CHARS ? `[details omitted, ${size} chars]` : details;
}

/** host + path of a URL with credentials, secret query values and token-like path parts removed. */
export function sanitizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    const parts = u.pathname.split('/').map((seg, i, all) => {
      if (i > 0 && all[i - 1].toLowerCase() === 'claim' && seg) return '[redacted]';
      return seg.length >= 16 && /\d/.test(seg) && /[A-Za-z]/.test(seg) ? '[redacted]' : seg;
    });
    u.pathname = parts.join('/');
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_KEY_RE.test(key)) u.searchParams.set(key, '[redacted]');
    }
    u.hash = '';
    return scrubText(decodeURI(u.toString()));
  } catch {
    return scrubText(raw);
  }
}

// ---------------------------------------------------------------------------
// Log store
// ---------------------------------------------------------------------------

export class DebugLog {
  private entries: DebugLogEntry[] = [];
  private nextId = 1;
  private enabled: boolean;
  private readonly filePath: string;
  public readonly startedAt = new Date().toISOString();

  constructor(dataDir: string, enabled: boolean) {
    this.enabled = enabled;
    const dir = path.join(dataDir, 'logs');
    this.filePath = path.join(dir, 'debug-log.jsonl');
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Logging must never break the server.
    }
    this.loadFromDisk();
  }

  public get logFilePath(): string {
    return this.filePath;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    if (enabled) {
      this.enabled = true;
      this.record('info', 'system', 'Debug logging enabled');
    } else {
      this.record('info', 'system', 'Debug logging disabled', undefined, undefined, true);
      this.enabled = false;
    }
  }

  /** Whether an entry at this level would be kept (lets callers skip building details). */
  public wants(level: LogLevel): boolean {
    return this.enabled || level === 'warn' || level === 'error';
  }

  public record(
    level: LogLevel,
    category: LogCategory,
    message: string,
    details?: unknown,
    durationMs?: number,
    force = false,
  ): void {
    if (!force && !this.wants(level)) return;
    try {
      const entry: DebugLogEntry = {
        id: this.nextId++,
        ts: new Date().toISOString(),
        level,
        category,
        message: ((m) => (m.length > 1000 ? `${m.slice(0, 1000)}…` : m))(scrubText(message.slice(0, 8000))),
      };
      if (durationMs !== undefined && Number.isFinite(durationMs)) {
        entry.durationMs = Math.round(durationMs);
      }
      if (details !== undefined) entry.details = boundDetails(redactValue(details));
      // Copy through JSON: a sliced string can otherwise keep its whole request body in memory.
      this.entries.push(JSON.parse(JSON.stringify(entry)) as DebugLogEntry);
      if (this.entries.length > MAX_ENTRIES) {
        this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      }
      this.appendToDisk(entry);
    } catch {
      // Never throw from logging.
    }
  }

  public query(q: DebugLogQuery = {}): { entries: DebugLogEntry[]; matched: number } {
    const levels = q.levels?.length ? new Set(q.levels) : null;
    const cats = q.categories?.length ? new Set(q.categories) : null;
    const needle = q.search?.trim().toLowerCase() || '';
    const limit = Math.max(1, Math.min(q.limit ?? 200, MAX_ENTRIES));
    const matches: DebugLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (levels && !levels.has(e.level)) continue;
      if (cats && !cats.has(e.category)) continue;
      if (needle) {
        const hay = `${e.message} ${e.details !== undefined ? JSON.stringify(e.details) : ''}`;
        if (!hay.toLowerCase().includes(needle)) continue;
      }
      matches.push(e);
    }
    return { entries: matches.slice(0, limit), matched: matches.length };
  }

  public stats(): {
    total: number;
    byLevel: Record<LogLevel, number>;
    byCategory: Record<LogCategory, number>;
  } {
    const byLevel = { debug: 0, info: 0, warn: 0, error: 0 } as Record<LogLevel, number>;
    const byCategory = { tool: 0, http: 0, sync: 0, system: 0 } as Record<LogCategory, number>;
    for (const e of this.entries) {
      byLevel[e.level]++;
      byCategory[e.category]++;
    }
    return { total: this.entries.length, byLevel, byCategory };
  }

  public clear(): void {
    this.entries = [];
    for (const p of [this.filePath, `${this.filePath}.1`]) {
      try {
        if (fs.existsSync(p)) fs.writeFileSync(p, '', { mode: 0o600 });
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(path.join(path.dirname(this.filePath), 'exports'), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private appendToDisk(entry: DebugLogEntry): void {
    try {
      try {
        if (fs.statSync(this.filePath).size > MAX_FILE_BYTES) {
          fs.renameSync(this.filePath, `${this.filePath}.1`);
        }
      } catch {
        // file may not exist yet
      }
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Disk problems should not take the server down.
    }
  }

  private loadFromDisk(): void {
    const lines: string[] = [];
    for (const p of [`${this.filePath}.1`, this.filePath]) {
      try {
        if (fs.existsSync(p)) for (const line of fs.readFileSync(p, 'utf8').split('\n')) lines.push(line);
      } catch {
        // ignore
      }
    }
    const parsed: DebugLogEntry[] = [];
    for (const line of lines.slice(-MAX_ENTRIES * 2)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as DebugLogEntry;
        if (
          typeof e.id === 'number' &&
          typeof e.ts === 'string' &&
          LOG_LEVELS.includes(e.level) &&
          LOG_CATEGORIES.includes(e.category) &&
          typeof e.message === 'string'
        ) {
          // Re-scrub in case the file predates a redaction rule.
          parsed.push({ ...e, message: scrubText(e.message), details: boundDetails(redactValue(e.details)) });
        }
      } catch {
        // skip a torn line
      }
    }
    this.entries = parsed.slice(-MAX_ENTRIES);
    this.nextId = this.entries.reduce((m, e) => Math.max(m, e.id), 0) + 1;
  }
}

// ---------------------------------------------------------------------------
// Export formatting
// ---------------------------------------------------------------------------

export function formatEntriesAsText(entries: DebugLogEntry[]): string {
  return entries
    .map((e) => {
      const dur = e.durationMs !== undefined ? ` (${e.durationMs} ms)` : '';
      // Continuation lines are indented, so text inside a message cannot pose as another entry.
      const message = scrubText(e.message)
        .replace(/\r\n|[\r\n\u2028\u2029]/g, '\n    ')
        .replace(/(?![\n\t])\p{Cc}/gu, '\uFFFD');
      const head = `${e.ts} ${e.level.toUpperCase().padEnd(5)} [${e.category}] ${message}${dur}`;
      if (e.details === undefined) return head;
      const body = JSON.stringify(redactValue(e.details), null, 2)
        .split('\n')
        .map((l) => `    ${l}`)
        .join('\n');
      return `${head}\n${body}`;
    })
    .join('\n');
}

export function formatEntriesAsJsonl(entries: DebugLogEntry[]): string {
  return entries
    .map((e) =>
      JSON.stringify({ ...e, message: scrubText(e.message), details: redactValue(e.details) }),
    )
    .join('\n');
}

// ---------------------------------------------------------------------------
// Instrumentation
// ---------------------------------------------------------------------------

/** Tools that are polled by the log viewer itself; logging them would flood the log. */
const UNLOGGED_TOOLS = new Set(['app_get_debug_logs']);

/**
 * Wraps `server.registerTool` so every tool registered afterwards logs its calls:
 * name, caller (app/model), redacted arguments, duration, outcome and result size.
 * Call before any tool is registered. Result contents are never logged.
 */
export function installToolCallLogging(server: McpServer, log: DebugLog): void {
  // Requests whose tool callback ran (and logged itself), keyed by the request's `extra` object.
  const reachedCallback = new WeakSet<object>();
  // The SDK rejects unknown tools and invalid arguments before any tool callback runs, so those
  // calls are logged here, at the tools/call request handler.
  const logRejected = (handler: (...a: unknown[]) => unknown) => async (...reqArgs: unknown[]) => {
    const start = performance.now();
    const request = reqArgs[0] as { params?: { name?: unknown; arguments?: unknown } } | undefined;
    const extra = reqArgs[1];
    const result = (await handler(...reqArgs)) as
      | { isError?: boolean; content?: Array<{ text?: string }> }
      | undefined;
    const handled = typeof extra === 'object' && extra !== null && reachedCallback.has(extra);
    const rawName = String(request?.params?.name ?? 'unknown');
    const name = rawName.length > MAX_TOOL_NAME_CHARS ? `${rawName.slice(0, MAX_TOOL_NAME_CHARS)}…` : rawName;
    if (!handled && result?.isError && !UNLOGGED_TOOLS.has(name)) {
      log.record(
        'warn',
        'tool',
        `${name} rejected before running`,
        {
          tool: name,
          args: redactValue(request?.params?.arguments, 300),
          error: result.content?.map((c) => c.text ?? '').join(' ').slice(0, 500),
        },
        performance.now() - start,
      );
    }
    return result;
  };
  const lowLevel = server.server as unknown as {
    setRequestHandler: (schema: unknown, handler: (...a: unknown[]) => unknown) => unknown;
    _requestHandlers?: Map<string, (...a: unknown[]) => unknown>;
  };
  // A server created with a `tools` capability installs its tools/call handler in the
  // constructor; wrap that one. Otherwise it is installed with the first registerTool call.
  const existing = lowLevel._requestHandlers?.get('tools/call');
  if (existing) lowLevel._requestHandlers!.set('tools/call', logRejected(existing));
  const originalSetHandler = lowLevel.setRequestHandler.bind(lowLevel);
  lowLevel.setRequestHandler = (schema, handler) => {
    const method = (schema as { shape?: { method?: { value?: unknown } } } | undefined)?.shape?.method?.value;
    return originalSetHandler(schema, method === 'tools/call' ? logRejected(handler) : handler);
  };

  const original = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (
    ...regArgs: unknown[]
  ) => {
    const name = String(regArgs[0]);
    const config = (regArgs[1] ?? {}) as { inputSchema?: unknown; _meta?: { ui?: { visibility?: string[] } } };
    const cb = regArgs[regArgs.length - 1];
    if (typeof cb !== 'function' || UNLOGGED_TOOLS.has(name)) return original(...regArgs);
    const visibility = config._meta?.ui?.visibility;
    const caller = Array.isArray(visibility) && !visibility.includes('model') ? 'app' : 'model';
    const hasArgs = config.inputSchema !== undefined;

    const wrapped = async (...callArgs: unknown[]) => {
      const start = performance.now();
      const extra = callArgs[callArgs.length - 1];
      if (typeof extra === 'object' && extra !== null) reachedCallback.add(extra);
      try {
        const result = (await (cb as (...a: unknown[]) => unknown)(...callArgs)) as
          | { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
          | undefined;
        const failed = Boolean(result?.isError);
        const level: LogLevel = failed ? 'warn' : 'info';
        if (log.wants(level)) {
          let resultBytes: number | undefined;
          try {
            resultBytes = Buffer.byteLength(JSON.stringify(result ?? null), 'utf8');
          } catch {
            resultBytes = undefined;
          }
          const errorText = failed
            ? result?.content?.map((c) => c.text ?? '').join(' ').slice(0, 500)
            : undefined;
          log.record(
            level,
            'tool',
            `${name} ${failed ? 'returned an error' : 'ok'}`,
            {
              tool: name,
              caller,
              ...(hasArgs ? { args: redactValue(callArgs[0], 300) } : {}),
              ...(resultBytes !== undefined ? { resultBytes } : {}),
              ...(errorText ? { error: errorText } : {}),
            },
            performance.now() - start,
          );
        }
        return result;
      } catch (err) {
        log.record(
          'error',
          'tool',
          `${name} threw: ${(err as Error)?.message ?? String(err)}`,
          { tool: name, caller, ...(hasArgs ? { args: redactValue(callArgs[0], 300) } : {}) },
          performance.now() - start,
        );
        throw err;
      }
    };
    const next = [...regArgs];
    next[next.length - 1] = wrapped;
    return original(...next);
  };
}

let httpLog: DebugLog | undefined;

/** Use the same redacted logging for fetch and SimpleFIN's pinned HTTPS requests. */
export async function withHttpLogging<T extends { status: number; headers: Headers | { 'content-length'?: string } }>(
  rawUrl: string,
  method: string,
  request: () => Promise<T>,
): Promise<T> {
  const log = httpLog;
  if (!log) return request();
  const start = performance.now();
  const url = sanitizeUrl(rawUrl);
  try {
    const res = await request();
    const level: LogLevel = res.status >= 400 ? 'warn' : 'info';
    if (log.wants(level)) {
      const len = res.headers instanceof Headers ? res.headers.get('content-length') : res.headers['content-length'];
      log.record(
        level,
        'http',
        `${method} ${url} → ${res.status}`,
        {
          method,
          url,
          status: res.status,
          ...(len ? { contentLength: Number(len) } : {}),
        },
        performance.now() - start,
      );
    }
    return res;
  } catch (err) {
    log.record(
      'error',
      'http',
      `${method} ${url} failed: ${(err as Error)?.message ?? String(err)}`,
      { method, url, error: (err as Error)?.name },
      performance.now() - start,
    );
    throw err;
  }
}

/** Wraps global fetch to log outgoing HTTP calls (method, sanitized URL, status, timing). */
export function installFetchLogging(log: DebugLog): void {
  httpLog = log;
  const g = globalThis as { fetch?: typeof fetch; __pfFetchLogged?: boolean };
  if (!g.fetch || g.__pfFetchLogged) return;
  const originalFetch = g.fetch.bind(globalThis);
  g.__pfFetchLogged = true;
  g.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    return withHttpLogging(rawUrl, method, () => originalFetch(input, init));
  }) as typeof fetch;
}

/** Mirrors console.warn / console.error (stderr) into the log. stdout is the MCP channel. */
export function installConsoleCapture(log: DebugLog): void {
  const c = console as Console & { __pfCaptured?: boolean };
  if (c.__pfCaptured) return;
  c.__pfCaptured = true;
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    log.record('warn', 'system', util.format(...args));
  };
  console.error = (...args: unknown[]) => {
    origError(...args);
    const text = util.format(...args);
    // Node runtime notices (e.g. node:sqlite ExperimentalWarning) are noise, not errors.
    // Startup banners go to stderr because stdout is reserved for MCP JSON-RPC.
    const level: LogLevel = /\b(Experimental|Deprecation)Warning\b/.test(text)
      ? 'debug'
      : /^\[personal-finance\] (?:HTTP\/PWA server listening on |No passkeys registered yet\.)/.test(text)
        ? 'info'
        : /^\[personal-finance\] (?:PF_MCP_TOKEN is no longer used|PF_ORIGIN is not set)\b/.test(text)
          ? 'warn'
          : 'error';
    log.record(level, 'system', text);
  };
}
