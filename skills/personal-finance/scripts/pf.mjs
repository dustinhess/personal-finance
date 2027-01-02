#!/usr/bin/env node

/**
 * Zero-dependency CLI client for a self-hosted Personal Finance `/mcp` server.
 *
 * Works with any AI tool or shell (Node.js 22+). Reads credentials from
 * `PF_REMOTE_URL` / `PF_MCP_KEY`, or `~/.config/personal-finance/remote.json`
 * (mode `0600` required on POSIX). Never prints tokens.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

function isLoopbackHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function sameOrigin(urlA, urlB) {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

function validateRemoteUrl(rawUrl) {
  let parsed;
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

// ---------------------------------------------------------------------------
// Config & Transport Helpers
// ---------------------------------------------------------------------------

function defaultConfigPath() {
  return path.join(os.homedir(), '.config', 'personal-finance', 'remote.json');
}

function loadConfig(cliUrl) {
  const explicitCliUrl = (cliUrl ?? '').trim();
  const envUrl = (process.env.PF_REMOTE_URL ?? '').trim();
  let url = explicitCliUrl || envUrl;
  // The second name is what earlier versions called it.
  let token = (process.env.PF_MCP_KEY ?? process.env.PF_MCP_TOKEN ?? '').trim();

  if (explicitCliUrl && envUrl && !sameOrigin(explicitCliUrl, envUrl)) {
    throw new Error(
      'Refusing to send stored MCP credentials to a --url override with a different origin than PF_REMOTE_URL.',
    );
  }

  const cfgPath = process.env.PF_REMOTE_CONFIG?.trim() || defaultConfigPath();
  if ((!url || !token || explicitCliUrl) && fs.existsSync(cfgPath)) {
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        throw new Error(
          `Remote config at ${cfgPath} is too permissive (mode ${mode.toString(8)}). Run: chmod 600 ${cfgPath}`,
        );
      }
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      throw new Error(`Remote config at ${cfgPath} is not valid JSON.`);
    }
    const fileUrl = typeof parsed?.url === 'string' ? parsed.url.trim() : '';
    const fileToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (explicitCliUrl && !envUrl && fileUrl && !sameOrigin(explicitCliUrl, fileUrl)) {
      throw new Error(
        `Refusing to send stored MCP credentials to a --url override with a different origin than ${cfgPath}.`,
      );
    }
    if (!url && fileUrl) url = fileUrl;
    if (!token && fileToken) {
      if (!fileUrl || !sameOrigin(url, fileUrl)) {
        throw new Error(
          `Refusing to send the MCP token from ${cfgPath} to a different origin.`,
        );
      }
      token = fileToken;
    }
  }

  if (!url) {
    throw new Error(
      'Remote URL is required. Set PF_REMOTE_URL, pass --url <url>, or configure ~/.config/personal-finance/remote.json.',
    );
  }
  if (!token) {
    throw new Error(
      'Remote MCP bearer token is required. Create a key in the app under Manage Access, then set PF_MCP_KEY or add "token" to ~/.config/personal-finance/remote.json.',
    );
  }

  const trimmed = url.replace(/\/+$/, '');
  const baseUrl = trimmed.endsWith('/mcp') ? trimmed.slice(0, -4) : trimmed;
  validateRemoteUrl(baseUrl);
  const mcpUrl = `${baseUrl}/mcp`;

  const rawTimeout = Number(process.env.PF_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : DEFAULT_TIMEOUT_MS;

  return { baseUrl, mcpUrl, token, timeoutMs };
}

function extractJsonRpcMessages(contentType, bodyText) {
  const trimmed = bodyText.trim();
  if (!trimmed) return [];

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const messages = [];
    let dataLines = [];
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

function redactToken(text, token) {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

async function readCappedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error('Personal Finance server response exceeded the 20 MiB safety limit.');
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
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('Personal Finance server response exceeded the 20 MiB safety limit.');
  }
  return text;
}

async function mcpRequest(config, method, params) {
  let res;
  try {
    res = await fetch(config.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = redactToken(err?.message || 'Network error', config.token);
    throw new Error(`Failed to reach Personal Finance server at ${config.baseUrl}: ${detail}`);
  }

  const contentType = res.headers.get('content-type') ?? '';
  const bodyText = await readCappedResponseText(res);

  if (!res.ok) {
    const preview = redactToken(bodyText.trim().slice(0, 300), config.token);
    throw new Error(
      `Personal Finance server returned HTTP ${res.status}${preview ? `: ${preview}` : ''}`,
    );
  }

  const messages = extractJsonRpcMessages(contentType, bodyText);
  if (messages.length === 0) {
    throw new Error('Personal Finance server returned an empty MCP response.');
  }

  let parsed = null;
  for (const raw of messages) {
    try {
      const candidate = JSON.parse(raw);
      if (candidate && typeof candidate === 'object' && ('result' in candidate || 'error' in candidate)) {
        parsed = candidate;
        break;
      }
    } catch {
      // Skip non-JSON SSE keepalives or lines.
    }
  }

  if (!parsed) {
    throw new Error('Could not parse JSON-RPC response from Personal Finance server.');
  }
  if (parsed.error) {
    const msg = redactToken(String(parsed.error.message || 'Unknown MCP error'), config.token);
    throw new Error(`MCP error (${parsed.error.code ?? 'error'}): ${msg}`);
  }
  return parsed.result;
}

function isAppOnlyTool(tool) {
  if (!tool || typeof tool !== 'object') return true;
  if (typeof tool.name === 'string' && tool.name.startsWith('app_')) return true;
  const visibility = tool._meta?.ui?.visibility;
  return Array.isArray(visibility) && visibility.includes('app');
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

function usage() {
  return [
    'Usage: node pf.mjs [--url <url>] <command> [args]',
    '',
    'Commands:',
    '  health                                Check server liveness (/healthz)',
    '  tools [--schema <name>] [--json]      List visible tools or inspect a tool schema',
    '  call <toolName> [jsonArgs] [options]  Call a visible read-only or preview tool',
    '    --text                              Print text content only',
    '    --raw                               Print raw MCP CallToolResult JSON',
    '  help                                  Show this help message',
    '',
    'Configuration:',
    '  PF_REMOTE_URL / PF_MCP_KEY            Environment overrides',
    '  PF_REMOTE_CONFIG                      Override config file path',
    '  ~/.config/personal-finance/remote.json  Default config (mode 0600 on POSIX)',
    '  PF_TIMEOUT_MS                         Request timeout in ms (default: 30000)',
  ].join('\n');
}

function parseGlobalArgs(argv) {
  let url;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --url.');
      url = next;
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else {
      rest.push(arg);
    }
  }
  return { url, rest };
}

async function cmdHealth(config) {
  let res;
  try {
    res = await fetch(`${config.baseUrl}/healthz`, {
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const detail = redactToken(err?.message || 'Network error', config.token);
    throw new Error(`Failed to reach Personal Finance server at ${config.baseUrl}: ${detail}`);
  }
  const text = await readCappedResponseText(res);
  if (!res.ok) {
    throw new Error(`Health check failed with HTTP ${res.status}`);
  }
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('Health check did not return valid JSON.');
  }
  console.log(
    JSON.stringify(
      {
        ok: Boolean(body.ok),
        version: body.version ?? null,
        url: config.baseUrl,
      },
      null,
      2,
    ),
  );
}

async function fetchVisibleTools(config) {
  const visible = [];
  const seenCursors = new Set();
  let cursor;

  while (true) {
    const params = cursor ? { cursor } : {};
    const result = await mcpRequest(config, 'tools/list', params);
    const list = Array.isArray(result?.tools) ? result.tools : [];
    for (const tool of list) {
      if (!isAppOnlyTool(tool)) {
        visible.push(tool);
      }
    }
    const nextCursor = result?.nextCursor;
    if (!nextCursor || typeof nextCursor !== 'string' || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return visible;
}

async function cmdTools(config, args) {
  let schemaName = null;
  let fullJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--schema') {
      schemaName = args[++i] ?? null;
      if (!schemaName) throw new Error('Missing tool name for --schema.');
    } else if (arg.startsWith('--schema=')) {
      schemaName = arg.slice('--schema='.length);
      if (!schemaName) throw new Error('Missing tool name for --schema.');
    } else if (arg === '--json') {
      fullJson = true;
    } else {
      throw new Error(`Unknown option for tools: ${arg}`);
    }
  }

  const tools = await fetchVisibleTools(config);

  if (schemaName) {
    const match = tools.find((t) => t.name === schemaName);
    if (!match) {
      throw new Error(`Tool "${schemaName}" is not available or is app-only.`);
    }
    console.log(
      JSON.stringify(
        {
          name: match.name,
          title: match.title ?? null,
          description: match.description ?? '',
          annotations: match.annotations ?? null,
          inputSchema: match.inputSchema ?? {},
        },
        null,
        2,
      ),
    );
    return;
  }

  if (fullJson) {
    console.log(JSON.stringify(tools, null, 2));
    return;
  }

  console.log(
    JSON.stringify(
      tools.map((t) => ({
        name: t.name,
        readOnly: Boolean(t.annotations?.readOnlyHint),
        description: t.description ?? '',
      })),
      null,
      2,
    ),
  );
}

function extractText(result) {
  if (!Array.isArray(result?.content)) return '';
  return result.content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
}

async function cmdCall(config, args) {
  let toolName = null;
  let rawJsonArgs = null;
  let mode = 'default';

  for (const arg of args) {
    if (arg === '--text') {
      mode = 'text';
    } else if (arg === '--raw') {
      mode = 'raw';
    } else if (!toolName) {
      toolName = arg;
    } else if (rawJsonArgs === null) {
      rawJsonArgs = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!toolName) {
    throw new Error('Usage: node pf.mjs call <toolName> [jsonArgs] [--text | --raw]');
  }
  if (toolName.startsWith('app_')) {
    throw new Error(`Refusing to call app-only tool "${toolName}". App-only tools are reserved for the web UI.`);
  }

  let toolArgs = {};
  if (rawJsonArgs !== null && rawJsonArgs.trim() !== '') {
    try {
      toolArgs = JSON.parse(rawJsonArgs);
    } catch {
      throw new Error('Tool arguments must be valid JSON.');
    }
    if (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      throw new Error('Tool arguments must be a JSON object.');
    }
  }

  const result = await mcpRequest(config, 'tools/call', {
    name: toolName,
    arguments: toolArgs,
  });

  const text = extractText(result);

  if (result?.isError) {
    const errText = redactToken(text || 'Tool call failed.', config.token);
    console.error(errText);
    process.exitCode = 1;
    return;
  }

  if (mode === 'raw') {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (mode === 'text') {
    console.log(text);
    return;
  }

  if (result && 'structuredContent' in result && result.structuredContent !== undefined) {
    const output = text ? { text, data: result.structuredContent } : { data: result.structuredContent };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  console.log(text);
}

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------

async function main() {
  const { url, rest } = parseGlobalArgs(process.argv.slice(2));
  const [command, ...cmdArgs] = rest;

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }

  const config = loadConfig(url);

  if (command === 'health') {
    await cmdHealth(config);
  } else if (command === 'tools') {
    await cmdTools(config, cmdArgs);
  } else if (command === 'call') {
    await cmdCall(config, cmdArgs);
  } else {
    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
