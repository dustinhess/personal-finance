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
/** One JSON-RPC line / one remote response may not grow the proxy's memory without bound. */
export const MAX_PROXY_MESSAGE_BYTES = 20 * 1024 * 1024;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function sameOrigin(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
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
  const explicitCliUrl = (cliUrl ?? '').trim();
  const envUrl = (process.env.PF_REMOTE_URL ?? '').trim();
  let url = explicitCliUrl || envUrl;
  // The second name is what earlier versions called it.
  let token = (process.env.PF_MCP_KEY ?? process.env.PF_MCP_TOKEN ?? '').trim();

  if (explicitCliUrl && envUrl && !sameOrigin(explicitCliUrl, envUrl)) {
    throw new Error(
      'Refusing to send stored MCP credentials to a --remote-url override with a different origin than PF_REMOTE_URL.',
    );
  }

  const configPath = process.env.PF_REMOTE_CONFIG?.trim() || defaultRemoteConfigPath();
  if ((!url || !token || explicitCliUrl) && fs.existsSync(configPath)) {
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
    const fileUrl = typeof parsed.url === 'string' ? parsed.url.trim() : '';
    const fileToken = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (explicitCliUrl && !envUrl && fileUrl && !sameOrigin(explicitCliUrl, fileUrl)) {
      throw new Error(
        `Refusing to send stored MCP credentials to a --remote-url override with a different origin than ${configPath}.`,
      );
    }
    if (!url && fileUrl) url = fileUrl;
    if (!token && fileToken) {
      if (!fileUrl || !sameOrigin(url, fileUrl)) {
        throw new Error(
          `Refusing to send the MCP token from ${configPath} to a different origin.`,
        );
      }
      token = fileToken;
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
    const bodyText = await readCappedResponseText(res);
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

/** Reads a remote response body up to the cap, cancelling the stream instead of buffering an unbounded reply. */
async function readCappedResponseText(res: Response): Promise<string> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_PROXY_MESSAGE_BYTES) {
          await reader.cancel();
          throw new Error('Remote Personal Finance response was too large.');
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
    return new TextDecoder().decode(merged);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_PROXY_MESSAGE_BYTES) {
    throw new Error('Remote Personal Finance response was too large.');
  }
  return text;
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
      // No newline within the cap: the sender is not speaking newline-delimited JSON-RPC.
      // Drop the buffer instead of letting it grow without bound.
      if (buffer.length > MAX_PROXY_MESSAGE_BYTES) {
        buffer = '';
        emitLine(makeRpcError(null, 'Request line was too large.'));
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
