/**
 * Transparent stdio-to-HTTP MCP proxy for connecting any stdio
 * MCP client) to a remote containerized Personal Finance server over `/mcp`.
 *
 * Reads newline-delimited JSON-RPC messages from stdin, forwards them to
 * `<remoteUrl>/mcp` with a Bearer token, and writes JSON-RPC responses back to
 * stdout (handling both `application/json` and SSE `text/event-stream` replies).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RemoteConfig {
  url: string;
  token: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function validateRemoteUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Remote URL is invalid.');
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && (isLoopbackHost(parsed.hostname) || process.env.PF_ALLOW_INSECURE_HTTP === '1')) {
    return parsed;
  }
  throw new Error('Remote URL must use HTTPS (or loopback HTTP; set PF_ALLOW_INSECURE_HTTP=1 to override).');
}

export function defaultRemoteConfigPath(): string {
  return path.join(os.homedir(), '.config', 'personal-finance', 'remote.json');
}

/**
 * Loads remote configuration from CLI flag / env vars, falling back to
 * `~/.config/personal-finance/remote.json` (which must not be group/world
 * readable on POSIX).
 */
export function loadRemoteConfig(cliUrl?: string): RemoteConfig {
  let url = (cliUrl ?? process.env.PF_REMOTE_URL ?? '').trim();
  // The second name is what earlier versions called it.
  let token = (process.env.PF_MCP_KEY ?? process.env.PF_MCP_TOKEN ?? '').trim();

  if (!url || !token) {
    const configPath = process.env.PF_REMOTE_CONFIG?.trim() || defaultRemoteConfigPath();
    if (fs.existsSync(configPath)) {
      if (process.platform !== 'win32') {
        const mode = fs.statSync(configPath).mode & 0o777;
        if ((mode & 0o077) !== 0) {
          throw new Error(
            `Remote config at ${configPath} is too permissive (mode ${mode.toString(8)}). Run: chmod 600 ${configPath}`,
          );
        }
      }
      let parsed: { url?: unknown; token?: unknown };
      try {
        parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object') throw new Error();
      } catch {
        // JSON.parse errors may echo part of the bearer token.
        throw new Error(`Cannot read remote configuration at ${configPath}. Expected a JSON object.`);
      }
      if (!url && typeof parsed.url === 'string') url = parsed.url.trim();
      if (!token && typeof parsed.token === 'string') token = parsed.token.trim();
    }
  }

  if (!url) {
    throw new Error('Remote URL is required (--remote-url=... or PF_REMOTE_URL).');
  }
  if (!token) {
    throw new Error('Remote MCP bearer token is required (PF_MCP_KEY or remote.json token).');
  }

  const normalizedUrl = url.replace(/\/+$/, '');
  const mcpUrl = normalizedUrl.endsWith('/mcp') ? normalizedUrl : `${normalizedUrl}/mcp`;
  validateRemoteUrl(mcpUrl);
  return { url: mcpUrl, token };
}

/** Extracts JSON-RPC messages from either a JSON body or an SSE event stream. */
export function extractJsonRpcMessages(contentType: string, bodyText: string): string[] {
  const trimmed = bodyText.trim();
  if (!trimmed) return [];

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const messages: string[] = [];
    let dataLines: string[] = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join('\n').trim();
      dataLines = [];
      if (payload) messages.push(payload);
    };
    for (const rawLine of bodyText.split(/\r?\n/)) {
      if (rawLine === '') {
        flush();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    flush();
    return messages;
  }

  return [trimmed];
}

function makeRpcError(id: unknown, message: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code: -32000,
      message,
    },
  });
}

/**
 * Forwards a single raw JSON-RPC line to the remote `/mcp` endpoint and
 * returns any JSON-RPC response lines to emit on stdout.
 */
export async function forwardJsonRpcLine(
  line: string,
  config: RemoteConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  let parsed: { id?: unknown; method?: unknown } | undefined;
  try {
    parsed = JSON.parse(line) as { id?: unknown; method?: unknown };
  } catch {
    return [makeRpcError(null, 'Invalid JSON-RPC request received by remote proxy.')];
  }

  const hasId = parsed !== null && typeof parsed === 'object' && 'id' in parsed && parsed.id !== undefined;

  const rawTimeout = Number(process.env.PF_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : DEFAULT_TIMEOUT_MS;

  try {
    const res = await fetchImpl(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: line,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bodyText = await res.text();
    if (!hasId) return [];
    if (!res.ok) {
      return [makeRpcError(parsed.id, `Remote Personal Finance server returned HTTP ${res.status}.`)];
    }
    const messages = extractJsonRpcMessages(res.headers.get('content-type') ?? '', bodyText);
    const replies = messages.map(message => JSON.parse(message));
    if (!replies.some(reply => reply?.jsonrpc === '2.0' && reply.id === parsed.id &&
        ('result' in reply || 'error' in reply))) {
      return [makeRpcError(parsed.id, 'Missing response from remote Personal Finance server.')];
    }
    return replies.map(reply => JSON.stringify(reply));
  } catch {
    // Dropped connections can also reject while reading the response body.
    // Never forward a proxy error page, token or partial JSON to the stdio client.
    if (!hasId) return [];
    return [makeRpcError(parsed.id, 'Failed to reach remote Personal Finance server or read its response.')];
  }
}

/** Starts the stdio-to-HTTP MCP proxy loop until stdin closes. */
export async function runRemoteProxy(cliUrl?: string): Promise<void> {
  const config = loadRemoteConfig(cliUrl);

  // Never let incidental console.log corrupt stdout JSON-RPC framing.
  console.log = (...args: unknown[]) => console.error(...args);

  let buffer = '';
  const pending = new Set<Promise<void>>();

  const emitLine = (msg: string) => {
    process.stdout.write(`${msg.replace(/\r?\n/g, '')}\n`);
  };

  const handleLine = (line: string) => {
    const task = (async () => {
      const responses = await forwardJsonRpcLine(line, config);
      for (const response of responses) {
        emitLine(response);
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  };

  await new Promise<void>((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line.trim().length > 0) {
          handleLine(line);
        }
        idx = buffer.indexOf('\n');
      }
    });
    process.stdin.on('end', () => {
      if (buffer.trim().length > 0) {
        handleLine(buffer.trim());
        buffer = '';
      }
      resolve();
    });
  });

  if (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
