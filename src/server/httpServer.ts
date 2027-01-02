/**
 * HTTP / PWA / Streamable HTTP MCP server for containerized Personal Finance.
 *
 * Routes:
 * - GET  /healthz                  Unauthenticated liveness probe
 * - GET  /manifest.webmanifest     Web App Manifest for iOS / desktop PWA
 * - GET  /icon.svg                 Vector app icon
 * - GET  /apple-touch-icon.png     180×180 iOS Home Screen icon
 * - GET  /icon-512.png             512×512 PWA icon
 * - GET  /                         PWA host shell (passkey setup/invite/login or dashboard iframe)
 * - GET  /app                      Authenticated self-contained React dashboard (`dist/app.html`)
 * - POST /api/tool                 Session-authenticated MCP `tools/call` bridge (enforces read-only role)
 * - *    /mcp                      Bearer-token-authenticated stateless Streamable HTTP MCP
 * - GET  /auth/status              Current auth/setup/role status (+ passkeys/invites for owners)
 * - POST /auth/invites/inspect     Validate a one-time enrollment invite token (public)
 * - POST /auth/invites             Create a one-time enrollment invite URL (owner only)
 * - DELETE /auth/invites/:id       Revoke a pending invite URL (owner only)
 * - POST /auth/register/options    Begin passkey registration (first-run, invite link, or owner)
 * - POST /auth/register/verify     Finish passkey registration and set session cookie
 * - POST /auth/login/options       Begin passkey sign-in
 * - POST /auth/login/verify        Finish passkey sign-in and set session cookie
 * - POST /auth/logout              Sign out and revoke this session (`all: true` owner only, also revokes MCP keys)
 * - POST /auth/uv/options|verify|disable  Owner-only sign-in and idle lock settings
 * - POST /auth/activity            Heartbeat for real use (taps, keys), which postpones the idle lock
 * - POST /auth/unlock/options|verify  Unlock an idle-locked session with its verified passkey
 * - DELETE /auth/passkeys/:id      Remove a passkey (owner only; refuses removing last owner)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { APP_VERSION } from '../version.js';
import type { FinanceStore, PasskeyRole } from './store.js';
import {
  constantTimeEqual,
  resolveWebAuthConfig,
  WebAuthManager,
  type WebAuthConfig,
} from './webAuth.js';
import { createMcpKey, hashMcpKey, MAX_MCP_KEYS } from './mcpKeys.js';

const MAX_TOOL_BODY_BYTES = 20 * 1024 * 1024; // 20 MiB for PDF statement uploads
const MAX_AUTH_BODY_BYTES = 256 * 1024;
const MAX_MCP_BODY_BYTES = 20 * 1024 * 1024;

/** `/mcp` bearer tokens shorter than this are never accepted (`openssl rand -hex 32` makes 64). */
const MCP_FAIL_WINDOW_MS = 60_000;
const MCP_FAIL_LIMIT = 20;
const MCP_KEY_PATTERN = /^pfk_[A-Za-z0-9_-]{43}$/;
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_LIMIT = 60;
const MAX_RATE_LIMIT_IPS = 1000;
const LOCKED_BODY = { error: 'Locked. Confirm with your passkey to continue.', locked: true };

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpStatusError(400, 'Malformed path parameter.');
  }
}

/**
 * The client IP for rate limiting. Behind a single trusted reverse proxy every
 * request shares the proxy's socket address, so when PF_TRUST_PROXY=1 we read
 * the rightmost X-Forwarded-For entry appended by that proxy — reading the
 * leftmost entry would trust client-prepended headers and allow limit evasion.
 */
function resolveClientIp(req: IncomingMessage): string {
  if (process.env.PF_TRUST_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded.at(-1) : forwarded;
    const last = raw
      ?.split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1);
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function recordBoundedRate(map: Map<string, number[]>, ip: string, now: number, windowMs: number): number[] {
  const existing = (map.get(ip) ?? []).filter((t) => now - t < windowMs);
  if (existing.length === 0) map.delete(ip);
  else map.set(ip, existing);
  if (map.size > MAX_RATE_LIMIT_IPS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return existing;
}

/**
 * Tools permitted for `readonly` passkey sessions on `/api/tool`.
 * All other tools (sync, edits, imports, rules, settings, UI prefs) are denied server-side.
 */
export const READONLY_ALLOWED_TOOLS = new Set<string>([
  'app_get_dashboard',
  'app_query_transactions',
  'app_investment_history',
  'app_investment_savings',
  'app_list_pattern_rules',
  'app_preview_pattern_rules',
  'app_get_report',
  'app_export_report',
  'open_personal_finance',
  'get_accounts_overview',
  'get_investment_holdings',
  'get_transactions',
  'get_spending_breakdown',
  'get_recurring_bills',
  'get_safe_to_pay',
  'get_financial_alerts',
  'get_other_income',
  'list_categories',
  'get_budget_status',
  'get_monthly_trend',
  'get_net_worth_history',
  'list_uncategorized',
]);

export interface HttpServerOptions {
  store: FinanceStore;
  createMcpServer: (access: 'local' | 'http' | 'remote' | 'remote-rw') => McpServer;
  appHtmlPath: string;
  assetsDir?: string;
  host?: string;
  port?: number;
  authConfig?: Partial<WebAuthConfig>;
  logStartup?: (message: string) => void;
}

export interface StartedHttpServer {
  server: http.Server;
  host: string;
  port: number;
  origin: string;
  webAuth: WebAuthManager;
  close: () => Promise<void>;
}

/**
 * Content-Security-Policy for a page that carries its own inline scripts: each inline script is
 * allowed by hash, so injected script (or an attacker-controlled attribute) cannot run.
 */
export function buildCsp(html: string, extra: string[]): string {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script(?=[\s/>])([^>]*)>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi)) {
    if (/\bsrc\s*=/i.test(match[1])) continue;
    hashes.push(`'sha256-${crypto.createHash('sha256').update(match[2], 'utf8').digest('base64')}'`);
  }
  return [
    "default-src 'none'",
    `script-src ${hashes.length ? hashes.join(' ') : "'none'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    ...extra,
  ].join('; ');
}

function resolveAssetsDir(appHtmlPath: string, explicit?: string): string {
  if (explicit) return explicit;
  const adjacent = path.resolve(path.dirname(appHtmlPath), '../assets');
  if (fs.existsSync(adjacent)) return adjacent;
  return path.resolve(process.cwd(), 'assets');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  contentType: string,
  cacheControl = 'no-store',
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(new HttpStatusError(413, `Request body exceeds ${maxBytes} bytes.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes: number): Promise<T> {
  const raw = await readBody(req, maxBytes);
  if (!raw.trim()) return {} as T;
  const body: unknown = JSON.parse(raw);
  // Routes read properties off the body, so `null` and friends must not reach them. Arrays are MCP batches.
  if (body === null || typeof body !== 'object') throw new HttpStatusError(400, 'Expected a JSON object.');
  return body as T;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const value = header.trim();
  if (value.slice(0, 6).toLowerCase() !== 'bearer' || (value[6] !== ' ' && value[6] !== '\t')) return null;
  return value.slice(7).trim() || null;
}

function buildManifest(): Record<string, unknown> {
  return {
    name: 'Personal Finance',
    short_name: 'Finance',
    description: 'SimpleFIN-powered Personal Finance dashboard',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0f172a',
    theme_color: '#0f766e',
    icons: [
      {
        src: '/apple-touch-icon.png',
        sizes: '180x180',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any maskable',
      },
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
    ],
  };
}

/**
 * Self-contained PWA host wrapper served at `/`.
 *
 * - First-run setup (`needsSetup`), one-time invite enrollment (`/#enroll=<token>`),
 *   or one-tap passkey sign-in when unauthenticated.
 * - Full-bleed `<iframe src="/app">` with the minimal MCP Apps `postMessage`
 *   host shim when authenticated, plus role-aware Passkeys & Access modal.
 */
function buildPwaHostHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="mobile-web-app-capable" content="yes" />
    <!-- Not black-translucent: with it, recent iOS lays the installed app out shorter than the screen
         by the status bar's height, leaving an empty strip under the bottom bar. -->
    <meta name="apple-mobile-web-app-status-bar-style" content="default" />
    <meta name="apple-mobile-web-app-title" content="Finance" />
    <meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#0f172a" media="(prefers-color-scheme: dark)" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <title>Personal Finance</title>
    <style>
      :root {
        --bg: #f8fafc;
        --card: #ffffff;
        --border: #e2e8f0;
        --text: #0f172a;
        --muted: #64748b;
        --accent: #0f766e;
        --accent-hover: #0d9488;
        --accent-soft: #ecfdf5;
        --accent-text: #065f46;
        --indigo-soft: #eef2ff;
        --indigo-text: #3730a3;
        --danger: #b91c1c;
        --danger-bg: #fef2f2;
        --danger-solid: #b91c1c;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --card: #111827;
          --border: #1f2937;
          --text: #f1f5f9;
          --muted: #94a3b8;
          --accent: #10b981;
          --accent-hover: #34d399;
          --accent-soft: rgba(16, 185, 129, 0.16);
          --accent-text: #6ee7b7;
          --indigo-soft: rgba(99, 102, 241, 0.2);
          --indigo-text: #c7d2fe;
          --danger: #fca5a5;
          --danger-bg: rgba(127, 29, 29, 0.35);
        }
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        background: var(--bg);
        color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
        overflow: hidden;
      }
      #app-shell {
        position: fixed;
        inset: 0;
        display: none;
        flex-direction: column;
      }
      #app-shell.visible { display: flex; }
      #app-frame {
        flex: 1;
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        background: var(--bg);
      }
      #auth-view {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: calc(env(safe-area-inset-top, 0px) + 20px) 20px calc(env(safe-area-inset-bottom, 0px) + 20px);
        overflow-y: auto;
      }
      #auth-view.hidden { display: none; }
      .card {
        width: 100%;
        max-width: 420px;
        /* Fill at most the visible area. 92vh is the tall Safari viewport on iPhone, which pushed the top off screen. */
        max-height: 100%;
        overflow-y: auto;
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 18px;
        padding: 24px 22px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14);
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 16px;
      }
      .brand img {
        width: 44px;
        height: 44px;
        border-radius: 12px;
      }
      h1 {
        margin: 0;
        font-size: 19px;
        font-weight: 650;
        letter-spacing: -0.02em;
      }
      p.sub {
        margin: 4px 0 0;
        color: var(--muted);
        font-size: 13.5px;
        line-height: 1.45;
      }
      label {
        display: block;
        margin-top: 12px;
        margin-bottom: 5px;
        font-size: 12.5px;
        font-weight: 500;
      }
      input[type="text"], input[type="password"], select {
        width: 100%;
        min-height: 42px;
        padding: 9px 11px;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font-size: 16px;
      }
      .grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      button.primary, button.secondary, button.danger {
        width: 100%;
        min-height: 42px;
        margin-top: 12px;
        padding: 9px 14px;
        border-radius: 11px;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid transparent;
      }
      button.primary {
        background: var(--accent);
        color: #ffffff;
      }
      button.secondary {
        background: transparent;
        border-color: var(--border);
        color: var(--text);
      }
      button.danger {
        background: var(--danger-bg);
        color: var(--danger);
        border-color: transparent;
      }
      button:disabled { opacity: 0.6; cursor: default; }
      button {
        -webkit-tap-highlight-color: transparent;
        transition: background-color 0.14s ease, border-color 0.14s ease, filter 0.14s ease, transform 0.08s ease;
      }
      @media (hover: hover) {
        button.primary:not(:disabled):hover { background: var(--accent-hover); }
        button.secondary:not(:disabled):hover, .close-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
        button.danger:not(:disabled):hover, .mini-btn:not(:disabled):hover { box-shadow: inset 0 0 0 1px var(--danger); }
        summary:hover { color: var(--text); }
      }
      button:not(:disabled):active { transform: scale(0.96); filter: brightness(0.85); }
      button:focus-visible, summary:focus-visible, select:focus-visible, input:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      button[aria-busy="true"] { opacity: 0.85; cursor: wait; }
      button[aria-busy="true"]::before {
        content: "";
        display: inline-block;
        width: 0.9em;
        height: 0.9em;
        margin-right: 7px;
        vertical-align: -0.1em;
        border: 2px solid currentColor;
        border-right-color: transparent;
        border-radius: 50%;
        animation: spin 0.7s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      /* A result shown on the button itself ("Copied ✓"). */
      button.done { box-shadow: inset 0 0 0 2px var(--accent); }
      /* The first tap on Remove / Revoke: solid red until the second tap or the timeout. */
      .mini-btn.armed, button.danger.armed { background: var(--danger-solid); color: #ffffff; }
      @media (prefers-reduced-motion: reduce) {
        button { transition: none; }
        button:not(:disabled):active { transform: none; }
        button[aria-busy="true"]::before { animation: none; }
      }
      .error, .notice {
        margin-top: 12px;
        padding: 10px 12px;
        border-radius: 10px;
        font-size: 13px;
        display: none;
      }
      .error {
        background: var(--danger-bg);
        color: var(--danger);
      }
      .notice {
        background: var(--accent-soft);
        color: var(--accent-text);
      }
      .error.visible, .notice.visible { display: block; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.55);
        z-index: 60;
        display: none;
        align-items: center;
        justify-content: center;
        /* Keep the panel clear of the notch, Dynamic Island, status bar and home indicator. */
        padding:
          calc(env(safe-area-inset-top, 0px) + 12px)
          calc(env(safe-area-inset-right, 0px) + 12px)
          calc(env(safe-area-inset-bottom, 0px) + 12px)
          calc(env(safe-area-inset-left, 0px) + 12px);
      }
      .backdrop.visible { display: flex; }
      /* The lock screen hides everything behind it: no translucent backdrop. */
      .backdrop.lock { background: var(--bg); z-index: 80; }
      #app-shell.veiled { visibility: hidden; }
      .list-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 9px 0;
        border-bottom: 1px solid var(--border);
      }
      .key-actions { display: grid; gap: 6px; }
      .mcp-box .two-up { row-gap: 8px; }
      .list-row:last-child { border-bottom: 0; }
      .item-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 14px;
        font-weight: 500;
        flex-wrap: wrap;
      }
      .item-meta { font-size: 12px; color: var(--muted); margin-top: 2px; }
      .role-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
      }
      .role-owner { background: var(--accent-soft); color: var(--accent-text); }
      .role-readonly { background: var(--indigo-soft); color: var(--indigo-text); }
      .mini-btn {
        width: auto;
        min-height: 30px;
        margin: 0;
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 600;
        border-radius: 8px;
        background: var(--danger-bg);
        color: var(--danger);
        border: 0;
        cursor: pointer;
        flex-shrink: 0;
      }
      .row-header {
        /* Stays at the top of the scrolling panel so Done is always reachable. */
        position: sticky;
        top: 0;
        z-index: 2;
        margin: 0 -22px 10px;
        padding: 24px 22px 10px;
        background: var(--card);
      }
      .title-row { display: flex; align-items: center; justify-content: space-between; }
      .row-header .notice, .row-header .error { margin-top: 10px; }
      /* No top padding on the scrolling panel, so the sticky header fully covers what scrolls under it. */
      #account-modal .card { padding-top: 0; }
      #account-modal .card { max-width: 560px; }
      /* The read-only view is short, so it stays narrow. */
      #account-modal .card.narrow { max-width: 420px; }
      .two-up, .session-actions { display: grid; grid-template-columns: minmax(0, 1fr); column-gap: 28px; }
      @media (min-width: 760px) {
        #account-modal .card:not(.narrow) { max-width: 940px; }
        .two-up { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
        .session-actions { grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 10px; }
      }
      @media (max-width: 759px) {
        .list-row { padding: 11px 0; }
        .mini-btn { min-height: 36px; padding: 4px 12px; }
        .close-btn { min-height: 38px; padding: 0 14px; }
        .section-sep { margin-top: 24px; }
      }
      details { margin-top: 6px; font-size: 12px; color: var(--muted); }
      summary { cursor: pointer; width: fit-content; padding: 3px 0; }
      details p { margin: 4px 0 0; line-height: 1.45; }
      .close-btn {
        background: transparent;
        border: 1px solid var(--border);
        color: var(--text);
        border-radius: 8px;
        min-height: 32px;
        padding: 0 10px;
        cursor: pointer;
      }
      .group-title { margin: 22px 0 6px; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
      .section-sep {
        margin: 18px 0 6px;
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--muted);
      }
      .invite-box {
        margin-top: 10px;
        padding: 10px;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: var(--bg);
        display: none;
      }
      .invite-box.visible { display: block; }
      .invite-box input {
        font-size: 16px;
        min-height: 36px;
      }
      .invite-actions {
        display: flex;
        gap: 8px;
        margin-top: 8px;
      }
      .invite-actions button {
        margin-top: 0;
        min-height: 34px;
        font-size: 13px;
      }
      .invite-summary {
        padding: 12px;
        border-radius: 12px;
        border: 1px solid var(--border);
        background: var(--bg);
        margin-bottom: 6px;
      }
      .mcp-box {
        padding: 10px 12px;
        border-radius: 12px;
        border: 1px solid var(--border);
        background: var(--bg);
      }
      .mcp-box label {
        margin-top: 0;
        font-size: 13px;
        font-weight: 500;
        color: var(--text);
      }
      .code-box {
        margin: 6px 0 0;
        font-size: 11px;
        white-space: pre-wrap;
        word-break: break-all;
        user-select: all;
      }
      .toggle-sub {
        font-size: 12px;
        color: var(--muted);
        margin-top: 6px;
      }
    </style>
  </head>
  <body>
    <main id="auth-view" aria-live="polite">
      <section class="card" id="auth-card">
        <div class="brand">
          <img src="/icon.svg" alt="" />
          <div>
            <h1>Personal Finance</h1>
            <p class="sub" id="auth-subtitle">Checking session…</p>
          </div>
        </div>
        <div id="auth-body"></div>
        <div id="auth-error" class="error" role="alert"></div>
      </section>
    </main>

    <div id="app-shell">
      <iframe id="app-frame" title="Personal Finance Dashboard"></iframe>
    </div>

    <div id="account-modal" class="backdrop" role="dialog" aria-modal="true" aria-labelledby="account-title">
      <section class="card">
        <div class="row-header">
          <div class="title-row">
            <h1 id="account-title">Manage Access</h1>
            <button id="close-modal" class="close-btn" type="button">Done</button>
          </div>
          <div id="modal-notice" class="notice" role="status"></div>
          <div id="modal-error" class="error" role="alert"></div>
        </div>

        <div id="owner-panel">
          <div class="section-sep" style="margin-top:4px">Sign-in security</div>
          <div class="mcp-box">
            <div class="two-up">
            <div>
            <label for="uv-select">Require passkey verification at sign-in</label>
            <select id="uv-select">
              <option value="off">Off</option>
              <option value="on">On for everyone</option>
            </select>
            </div>
            <div class="toggle-sub">When on, only passkeys that verify the user can register or sign in. Check that everyone has a compatible passkey first.</div>
            <div>
            <label for="idle-lock-select">Lock when idle</label>
            <select id="idle-lock-select" aria-label="Lock when idle">
              <option value="0">Off</option>
              <option value="5">After 5 minutes</option>
              <option value="15">After 15 minutes</option>
              <option value="30">After 30 minutes</option>
            </select>
            </div>
            <div>
            <div id="idle-status-text" class="toggle-sub">Off.</div>
            <details>
              <summary>About passkey prompts</summary>
              <p>Whether you see a face, fingerprint, or PIN prompt depends on your passkey provider. Security setting changes—and owner-level actions when verification is on—require a passkey check.</p>
            </details>
            </div>
            </div>
          </div>

          <div class="two-up">
          <div>
          <h2 class="group-title">People Access</h2>
          <div id="passkey-list"></div>

          <div class="section-sep">Share one-time enrollment link</div>
          <label for="invite-label">Label for new passkey</label>
          <input id="invite-label" type="text" placeholder="e.g. Spouse iPhone" maxlength="80" />
          <div class="grid-2">
            <div>
              <label for="invite-role">Access</label>
              <select id="invite-role">
                <option value="readonly" selected>Read-only</option>
                <option value="owner">Owner (full access)</option>
              </select>
            </div>
            <div>
              <label for="invite-expiry">Expires in</label>
              <select id="invite-expiry">
                <option value="1">1 hour</option>
                <option value="24" selected>24 hours</option>
                <option value="168">7 days</option>
              </select>
            </div>
          </div>
          <button id="create-invite-btn" class="primary" type="button">Generate one-time link</button>

          <div id="invite-result" class="invite-box">
            <input id="invite-url" type="text" readonly aria-label="One-time enrollment URL" />
            <div class="invite-actions">
              <button id="copy-invite-btn" class="secondary" type="button">Copy link</button>
              <button id="share-invite-btn" class="secondary" type="button" style="display:none">Share</button>
            </div>
          </div>

          <div id="pending-invites-wrap" style="display:none">
            <div class="section-sep">Pending invite links</div>
            <div id="invite-list"></div>
          </div>
          </div>

          <div>
          <h2 class="group-title">Tool Access</h2>
          <div id="mcp-key-list"></div>
          <p id="mcp-rotate-hint" class="toggle-sub" style="display:none">Rotating replaces a key immediately and restarts its lifetime. Update your client with the new key.</p>

          <label for="mcp-key-label">Name for a new key</label>
          <input id="mcp-key-label" type="text" placeholder="e.g. Laptop assistant" maxlength="80" />
          <label for="mcp-key-mode">Key can</label>
          <select id="mcp-key-mode">
            <option value="readonly" selected>Read-only (previews only)</option>
            <option value="readwrite">Read / Write</option>
          </select>
          <label for="mcp-key-expiry">New key expires</label>
          <select id="mcp-key-expiry">
            <option value="0">Never</option>
            <option value="30">After 30 days</option>
            <option value="90">After 90 days</option>
            <option value="365">After 1 year</option>
          </select>
          <button id="create-mcp-key-btn" class="primary" type="button">Create key</button>

          <div id="mcp-key-result" class="invite-box">
            <div class="item-meta" style="margin:0 0 6px">Copy this now. The key is not shown again.</div>
            <input id="mcp-key-value" type="text" readonly aria-label="New MCP key" />
            <div class="invite-actions">
              <button id="copy-mcp-key-btn" class="secondary" type="button">Copy key</button>
              <button id="copy-mcp-config-btn" class="secondary" type="button">Copy client settings</button>
            </div>
            <details id="mcp-key-details">
              <summary>Show client settings</summary>
              <pre id="mcp-key-config" class="code-box"></pre>
            </details>
          </div>
          </div>
          </div>

          <div class="section-sep">This device</div>
          <div class="session-actions">
            <button id="add-passkey-btn" class="secondary" type="button">Add passkey on this device</button>
            <button id="logout-btn" class="secondary" type="button">Sign out</button>
            <button id="logout-all-btn" class="danger" type="button">Sign out all devices</button>
          </div>
        </div>

        <div id="readonly-panel" style="display:none">
          <div class="invite-summary">
            <span class="role-badge role-readonly">Read-only</span>
            <p class="sub" style="margin-top:8px">
              This passkey has view-only access to accounts, transactions, investments, budgets, and reports. Changes and syncing are disabled.
            </p>
          </div>
          <button id="ro-logout-btn" class="secondary" type="button">Sign out</button>
        </div>
      </section>
    </div>

    <div id="lock-view" class="backdrop lock" role="dialog" aria-modal="true" aria-labelledby="lock-title">
      <section class="card">
        <div class="brand">
          <img src="/icon.svg" alt="" />
          <div>
            <h1 id="lock-title">Locked</h1>
            <p class="sub" id="lock-subtitle">Unlock with your passkey to pick up where you left off.</p>
          </div>
        </div>
        <div id="lock-error" class="error" role="alert"></div>
        <button id="unlock-btn" class="primary" type="button">Unlock</button>
        <button id="lock-signout-btn" class="secondary" type="button">Sign out</button>
      </section>
    </div>
    <script>
      (() => {
        const authView = document.getElementById('auth-view');
        const authSubtitle = document.getElementById('auth-subtitle');
        const authBody = document.getElementById('auth-body');
        const authError = document.getElementById('auth-error');
        const appShell = document.getElementById('app-shell');
        const appFrame = document.getElementById('app-frame');
        const accountModal = document.getElementById('account-modal');
        const accountTitle = document.getElementById('account-title');
        const closeModalBtn = document.getElementById('close-modal');
        const ownerPanel = document.getElementById('owner-panel');
        const readonlyPanel = document.getElementById('readonly-panel');
        const mcpKeyList = document.getElementById('mcp-key-list');
        const mcpRotateHint = document.getElementById('mcp-rotate-hint');
        const mcpKeyLabel = document.getElementById('mcp-key-label');
        const mcpKeyExpiry = document.getElementById('mcp-key-expiry');
        const mcpKeyMode = document.getElementById('mcp-key-mode');
        const createMcpKeyBtn = document.getElementById('create-mcp-key-btn');
        const mcpKeyResult = document.getElementById('mcp-key-result');
        const mcpKeyValue = document.getElementById('mcp-key-value');
        const mcpKeyConfig = document.getElementById('mcp-key-config');
        const copyMcpKeyBtn = document.getElementById('copy-mcp-key-btn');
        const copyMcpConfigBtn = document.getElementById('copy-mcp-config-btn');
        const uvSelect = document.getElementById('uv-select');
        const idleLockSelect = document.getElementById('idle-lock-select');
        const idleStatusText = document.getElementById('idle-status-text');
        const lockView = document.getElementById('lock-view');
        const lockError = document.getElementById('lock-error');
        const unlockBtn = document.getElementById('unlock-btn');
        const lockSignoutBtn = document.getElementById('lock-signout-btn');
        const passkeyList = document.getElementById('passkey-list');
        const inviteLabel = document.getElementById('invite-label');
        const inviteRole = document.getElementById('invite-role');
        const inviteExpiry = document.getElementById('invite-expiry');
        const createInviteBtn = document.getElementById('create-invite-btn');
        const inviteResult = document.getElementById('invite-result');
        const inviteUrl = document.getElementById('invite-url');
        const copyInviteBtn = document.getElementById('copy-invite-btn');
        const shareInviteBtn = document.getElementById('share-invite-btn');
        const pendingInvitesWrap = document.getElementById('pending-invites-wrap');
        const inviteList = document.getElementById('invite-list');
        const addPasskeyBtn = document.getElementById('add-passkey-btn');
        const logoutBtn = document.getElementById('logout-btn');
        const logoutAllBtn = document.getElementById('logout-all-btn');
        const roLogoutBtn = document.getElementById('ro-logout-btn');
        const modalNotice = document.getElementById('modal-notice');
        const modalError = document.getElementById('modal-error');

        let currentStatus = null;
        let frameLoaded = false;
        let loadedRole = null;

        // Read and immediately strip any one-time enrollment token from the URL bar.
        // Accept outstanding links issued before invites moved out of the HTTP request.
        let pendingEnrollToken = new URLSearchParams(window.location.hash.slice(1)).get('enroll')
          || new URLSearchParams(window.location.search).get('enroll');
        if (pendingEnrollToken) {
          window.history.replaceState({}, '', '/');
        }

        if (typeof navigator.share === 'function') {
          shareInviteBtn.style.display = '';
        }

        function setMsg(el, msg) {
          if (!msg) {
            el.textContent = '';
            el.classList.remove('visible');
          } else {
            el.textContent = msg;
            el.classList.add('visible');
          }
        }

        function roleBadge(role) {
          const span = document.createElement('span');
          const isOwner = role === 'owner';
          span.className = 'role-badge ' + (isOwner ? 'role-owner' : 'role-readonly');
          span.textContent = isOwner ? 'Owner' : 'Read-only';
          return span;
        }

        function b64urlToBuf(str) {
          const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
          const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return bytes.buffer;
        }

        function bufToB64url(buf) {
          const bytes = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
        }

        function serializeCredential(cred) {
          const res = cred.response;
          const out = {
            id: cred.id,
            rawId: bufToB64url(cred.rawId),
            type: cred.type,
            clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
            authenticatorAttachment: cred.authenticatorAttachment || undefined,
            response: {
              clientDataJSON: bufToB64url(res.clientDataJSON),
            },
          };
          if (res.attestationObject) {
            out.response.attestationObject = bufToB64url(res.attestationObject);
            if (typeof res.getTransports === 'function') {
              out.response.transports = res.getTransports();
            }
          } else {
            out.response.authenticatorData = bufToB64url(res.authenticatorData);
            out.response.signature = bufToB64url(res.signature);
            if (res.userHandle) out.response.userHandle = bufToB64url(res.userHandle);
          }
          return out;
        }

        function toCreationOptions(opts) {
          return {
            ...opts,
            challenge: b64urlToBuf(opts.challenge),
            user: { ...opts.user, id: b64urlToBuf(opts.user.id) },
            excludeCredentials: (opts.excludeCredentials || []).map((c) => ({
              ...c,
              id: b64urlToBuf(c.id),
            })),
          };
        }

        function toRequestOptions(opts) {
          return {
            ...opts,
            challenge: b64urlToBuf(opts.challenge),
            allowCredentials: (opts.allowCredentials || []).map((c) => ({
              ...c,
              id: b64urlToBuf(c.id),
            })),
          };
        }

        function safeAreaBottom() {
          const probe = document.createElement('div');
          probe.style.paddingTop = 'env(safe-area-inset-top, 0px)';
          probe.style.paddingBottom = 'env(safe-area-inset-bottom, 0px)';
          document.body.appendChild(probe);
          const style = getComputedStyle(probe);
          const top = parseFloat(style.paddingTop) || 0;
          const bottom = parseFloat(style.paddingBottom) || 0;
          probe.remove();
          // An icon added with the old translucent status bar stops short of the screen's bottom,
          // so the home indicator is already below the page and needs no room inside it.
          const stopsShort = navigator.standalone && window.matchMedia('(orientation: portrait)').matches
            && top > 0 && window.screen.height - window.innerHeight >= top - 1;
          return stopsShort ? 0 : bottom;
        }

        function currentTheme() {
          return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }

        async function apiJson(url, options = {}) {
          const res = await fetch(url, {
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
            ...options,
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const err = new Error(data.error || ('Request failed (' + res.status + ')'));
            if (data.stepUpRequired) err.stepUpRequired = true;
            throw err;
          }
          return data;
        }

        async function confirmStepUp(target, minutes) {
          const { challengeId, options } = await apiJson('/auth/uv/options', {
            method: 'POST',
            body: JSON.stringify({ target, minutes }),
          });
          let cred;
          const suffix = target === 'privilege' ? ' Nothing was changed.' : ', so the setting was not changed.';
          try {
            cred = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
          } catch {
            throw new Error('The passkey did not verify you (or the prompt was cancelled)' + suffix);
          }
          if (!cred) throw new Error('The check was cancelled' + suffix);
          return apiJson('/auth/uv/verify', {
            method: 'POST',
            body: JSON.stringify({ target, challengeId, response: serializeCredential(cred) }),
          });
        }

        async function withStepUp(action) {
          try {
            return await action();
          } catch (err) {
            if (!err || !err.stepUpRequired) throw err;
            await confirmStepUp('privilege');
            return await action();
          }
        }

        function showApp(status) {
          authView.classList.add('hidden');
          appShell.classList.add('visible');
          if (!status.locked && (!frameLoaded || loadedRole !== status.role)) {
            frameLoaded = true;
            loadedRole = status.role || 'owner';
            appFrame.contentWindow.location.replace('/app');
          }
          applyLock(status);
        }

        // ---- Idle lock: the server decides when a session is locked; this page only shows the lock screen,
        // reports real use (taps, keys, scrolling) and asks the server again when the page comes back.
        let isLocked = false;
        let lockTimer = null;
        let lockDeadline = null;
        let lockWaiters = [];
        let lastActivityPing = 0;

        function scheduleLock(seconds) {
          clearTimeout(lockTimer);
          lockTimer = null;
          lockDeadline = null;
          if (seconds === null || seconds === undefined) return;
          lockDeadline = Date.now() + Math.max(1, seconds) * 1000;
          lockTimer = setTimeout(checkLock, Math.max(1, seconds) * 1000 + 300);
        }

        // Lock on our own clock once the time is up, in case the server cannot be reached.
        // Its answer lifts the screen again if the session turns out to be unlocked.
        function checkLock() {
          if (lockDeadline !== null && Date.now() >= lockDeadline) showLock();
          refresh();
        }

        function showLock() {
          if (isLocked) return;
          isLocked = true;
          accountModal.classList.remove('visible');
          clearMcpKeyResult();
          appShell.classList.add('veiled');
          lockView.classList.add('visible');
          setMsg(lockError, '');
        }

        function hideLock() {
          isLocked = false;
          lockView.classList.remove('visible');
          appShell.classList.remove('veiled');
          const waiting = lockWaiters;
          lockWaiters = [];
          waiting.forEach((resume) => resume());
        }

        function applyLock(status) {
          if (status && status.authenticated && status.locked) {
            showLock();
          } else {
            if (isLocked) hideLock();
            scheduleLock(status ? status.secondsUntilLock : null);
          }
        }

        function waitForUnlock() {
          showLock();
          return new Promise((resume) => lockWaiters.push(resume));
        }

        function noteActivity() {
          if (isLocked || !currentStatus || !currentStatus.authenticated || !currentStatus.idleLockMinutes) return;
          const now = Date.now();
          if (now - lastActivityPing < 15000) return;
          lastActivityPing = now;
          apiJson('/auth/activity', { method: 'POST', body: '{}' })
            .then((res) => scheduleLock(res.secondsUntilLock))
            .catch((err) => { if (/locked/i.test(err.message || '')) refresh(); });
        }

        for (const type of ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'scroll']) {
          document.addEventListener(type, noteActivity, { capture: true, passive: true });
        }
        // Use inside the dashboard frame counts too (same origin, so the host can listen).
        appFrame.addEventListener('load', () => {
          try {
            for (const type of ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'scroll']) {
              appFrame.contentWindow.document.addEventListener(type, noteActivity, { capture: true, passive: true });
            }
          } catch (err) { /* cross-origin frames cannot be watched */ }
        });
        // Phones pause timers in the background, so ask the server again when the page returns.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && currentStatus && currentStatus.authenticated) checkLock();
        });
        window.addEventListener('pageshow', () => { if (currentStatus && currentStatus.authenticated) checkLock(); });

        function showInviteEnroll(token, invite) {
          appShell.classList.remove('visible');
          authView.classList.remove('hidden');
          setMsg(authError, '');
          authBody.innerHTML = '';
          authSubtitle.textContent = 'You were invited to enroll a passkey for this Personal Finance server.';

          const box = document.createElement('div');
          box.className = 'invite-summary';
          const title = document.createElement('div');
          title.className = 'item-title';
          const name = document.createElement('span');
          name.textContent = invite.label;
          title.append(name, roleBadge(invite.role));
          const meta = document.createElement('div');
          meta.className = 'item-meta';
          meta.textContent = 'One-time link · Expires ' + new Date(invite.expiresAt).toLocaleString();
          box.append(title, meta);

          const btn = document.createElement('button');
          btn.className = 'primary';
          btn.type = 'button';
          btn.textContent = 'Create passkey & sign in';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            setMsg(authError, '');
            try {
              const { challengeId, options } = await apiJson('/auth/register/options', {
                method: 'POST',
                body: JSON.stringify({ inviteToken: token, label: invite.label }),
              });
              const cred = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
              if (!cred) throw new Error('Passkey creation was cancelled.');
              await apiJson('/auth/register/verify', {
                method: 'POST',
                body: JSON.stringify({ challengeId, label: invite.label, response: serializeCredential(cred) }),
              });
              pendingEnrollToken = null;
              await refresh();
            } catch (err) {
              setMsg(authError, err.message || 'Could not enroll passkey.');
            } finally {
              btn.disabled = false;
            }
          });

          const cancel = document.createElement('button');
          cancel.className = 'secondary';
          cancel.type = 'button';
          cancel.textContent = 'Back to sign in';
          cancel.addEventListener('click', async () => {
            pendingEnrollToken = null;
            await refresh();
          });

          authBody.append(box, btn, cancel);
        }

        function showAuth(status) {
          appShell.classList.remove('visible');
          authView.classList.remove('hidden');
          setMsg(authError, '');
          authBody.innerHTML = '';

          if (status.needsSetup) {
            authSubtitle.textContent = 'First-time setup. Create the owner passkey using your password manager, device, or security key to lock this server.';
            const form = document.createElement('form');
            form.innerHTML =
              '<label for="passkey-label">Passkey label</label>' +
              '<input id="passkey-label" type="text" value="Owner Passkey" placeholder="e.g. My Phone, Password Manager, YubiKey" maxlength="80" />' +
              '<button class="primary" type="submit">Create passkey &amp; sign in</button>';
            form.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const btn = form.querySelector('button');
              btn.disabled = true;
              setMsg(authError, '');
              try {
                const label = document.getElementById('passkey-label').value.trim() || 'Passkey';
                const { challengeId, options } = await apiJson('/auth/register/options', {
                  method: 'POST',
                  body: JSON.stringify({ label }),
                });
                const cred = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
                if (!cred) throw new Error('Passkey creation was cancelled.');
                await apiJson('/auth/register/verify', {
                  method: 'POST',
                  body: JSON.stringify({ challengeId, label, response: serializeCredential(cred) }),
                });
                await refresh();
              } catch (err) {
                setMsg(authError, err.message || 'Could not create passkey.');
              } finally {
                btn.disabled = false;
              }
            });
            authBody.appendChild(form);
          } else {
            authSubtitle.textContent = 'Sign in with your passkey to open your dashboard.';
            const btn = document.createElement('button');
            btn.className = 'primary';
            btn.type = 'button';
            btn.textContent = 'Sign in with passkey';
            btn.addEventListener('click', async () => {
              btn.disabled = true;
              setMsg(authError, '');
              try {
                const { challengeId, options } = await apiJson('/auth/login/options', {
                  method: 'POST',
                  body: JSON.stringify({}),
                });
                const cred = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
                if (!cred) throw new Error('Sign-in was cancelled.');
                await apiJson('/auth/login/verify', {
                  method: 'POST',
                  body: JSON.stringify({ challengeId, response: serializeCredential(cred) }),
                });
                await refresh();
              } catch (err) {
                setMsg(authError, err.message || 'Passkey sign-in failed.');
              } finally {
                btn.disabled = false;
              }
            });
            authBody.appendChild(btn);
          }
        }

        function renderPasskeyList(passkeys) {
          passkeyList.innerHTML = '';
          if (!passkeys || passkeys.length === 0) {
            passkeyList.textContent = 'None';
            return;
          }
          const ownerCount = passkeys.filter((p) => p.role === 'owner').length;
          for (const pk of passkeys) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const info = document.createElement('div');
            const title = document.createElement('div');
            title.className = 'item-title';
            const name = document.createElement('span');
            name.textContent = pk.label;
            title.append(name, roleBadge(pk.role));
            const meta = document.createElement('div');
            meta.className = 'item-meta';
            meta.textContent = pk.lastUsedAt
              ? 'Last used ' + new Date(pk.lastUsedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) +
                (pk.lastVerified === true
                  ? ' · passkey reported user verification'
                  : pk.lastVerified === false ? ' · passkey did not report user verification' : '')
              : 'Added ' + new Date(pk.createdAt).toLocaleDateString() + ' · not used yet';
            info.append(title, meta);
            row.appendChild(info);
            const canDelete = !(pk.role === 'owner' && ownerCount <= 1);
            if (canDelete) {
              const del = document.createElement('button');
              del.className = 'mini-btn';
              del.type = 'button';
              del.textContent = 'Remove';
              confirmTap(del, pk.role === 'owner' ? 'Remove & revoke keys?' : 'Tap again to remove', async () => {
                setMsg(modalError, '');
                try {
                  await withStepUp(() => apiJson('/auth/passkeys/' + encodeURIComponent(pk.credentialId), { method: 'DELETE' }));
                  await refresh();
                  renderAccountModal();
                setMsg(modalNotice, pk.role === 'owner' ? 'Passkey removed and its MCP keys revoked.' : 'Passkey removed.');
                } catch (err) {
                  setMsg(modalError, err.message || 'Failed to remove passkey.');
                }
              });
              row.appendChild(del);
            }
            passkeyList.appendChild(row);
          }
        }

        /** Spinner and a working label while work runs. */
        function busy(button, working) {
          clearTimeout(button.flashTimer);
          button.label = button.label || button.textContent;
          button.classList.remove('done');
          button.textContent = working;
          button.disabled = true;
          button.setAttribute('aria-busy', 'true');
        }

        /** Ends busy(); with a result, shows it on the button for a moment. */
        function settle(button, result) {
          const label = button.label || button.textContent;
          button.label = label;
          button.disabled = false;
          button.removeAttribute('aria-busy');
          button.textContent = result || label;
          button.classList.toggle('done', Boolean(result));
          clearTimeout(button.flashTimer);
          if (result) button.flashTimer = setTimeout(() => { button.textContent = label; button.classList.remove('done'); }, 2000);
        }

        // Destructive buttons act on the second tap; the first one only asks.
        function confirmTap(button, question, action) {
          const label = button.textContent;
          let timer = null;
          const disarm = () => {
            clearTimeout(timer);
            timer = null;
            button.textContent = label;
            button.classList.remove('armed');
          };
          button.addEventListener('click', async () => {
            if (timer) {
              disarm();
              busy(button, 'Working…');
              await action();
              settle(button);
              return;
            }
            button.textContent = question;
            button.classList.add('armed');
            timer = setTimeout(disarm, 5000);
          });
        }

        function renderInviteList(invites) {
          inviteList.innerHTML = '';
          if (!invites || invites.length === 0) {
            pendingInvitesWrap.style.display = 'none';
            return;
          }
          pendingInvitesWrap.style.display = '';
          for (const inv of invites) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const info = document.createElement('div');
            const title = document.createElement('div');
            title.className = 'item-title';
            const name = document.createElement('span');
            name.textContent = inv.label;
            title.append(name, roleBadge(inv.role));
            const meta = document.createElement('div');
            meta.className = 'item-meta';
            meta.textContent = 'Expires ' + new Date(inv.expiresAt).toLocaleString();
            info.append(title, meta);
            const rev = document.createElement('button');
            rev.className = 'mini-btn';
            rev.type = 'button';
            rev.textContent = 'Revoke';
            confirmTap(rev, 'Tap again to revoke', async () => {
              setMsg(modalError, '');
              try {
                await apiJson('/auth/invites/' + encodeURIComponent(inv.inviteId), { method: 'DELETE' });
                // The link shown above may be the one just revoked.
                inviteResult.classList.remove('visible');
                await refresh();
                renderAccountModal();
                setMsg(modalNotice, 'Invite link revoked.');
              } catch (err) {
                setMsg(modalError, err.message || 'Failed to revoke link.');
              }
            });
            row.append(info, rev);
            inviteList.appendChild(row);
          }
        }

        function renderMcpKeyList(keys) {
          mcpKeyList.innerHTML = '';
          const hasKeys = Boolean(keys && keys.length > 0);
          mcpRotateHint.style.display = hasKeys ? '' : 'none';
          if (!hasKeys) {
            const empty = document.createElement('div');
            empty.className = 'item-meta';
            empty.textContent = 'No keys yet. Create one to connect an AI client.';
            mcpKeyList.appendChild(empty);
            return;
          }
          for (const k of keys) {
            const row = document.createElement('div');
            row.className = 'list-row';
            const info = document.createElement('div');
            const title = document.createElement('div');
            title.className = 'item-title';
            const name = document.createElement('span');
            name.textContent = k.label;
            const badge = document.createElement('span');
            badge.className = 'role-badge ' + (k.mode === 'readwrite' ? 'role-owner' : 'role-readonly');
            badge.textContent = k.mode === 'readwrite' ? 'Read / Write' : 'Read-only';
            title.append(name, badge);
            const meta = document.createElement('div');
            meta.className = 'item-meta';
            meta.textContent = 'Added ' + new Date(k.createdAt).toLocaleDateString() + ' · ' + (k.lastUsedAt
              ? 'last used ' + new Date(k.lastUsedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
              : 'not used yet');
            meta.textContent += k.expiresAt
              ? (Date.parse(k.expiresAt) <= Date.now() ? ' · expired ' : ' · expires ') + new Date(k.expiresAt).toLocaleString()
              : ' · no expiry';
            info.append(title, meta);
            const rotate = document.createElement('button');
            rotate.className = 'mini-btn';
            rotate.type = 'button';
            rotate.textContent = 'Rotate';
            confirmTap(rotate, 'Replace now?', () => issueKey({ rotateId: k.keyId }));
            const rev = document.createElement('button');
            rev.className = 'mini-btn';
            rev.type = 'button';
            rev.textContent = 'Revoke';
            confirmTap(rev, 'Tap again to revoke', async () => {
              setMsg(modalError, '');
              try {
                await apiJson('/auth/mcp/keys/' + encodeURIComponent(k.keyId), { method: 'DELETE' });
                // The key shown below may be the one just revoked.
                clearMcpKeyResult();
                await refresh();
                renderAccountModal();
                setMsg(modalNotice, 'MCP key revoked.');
              } catch (err) {
                setMsg(modalError, err.message || 'Failed to revoke key.');
              }
            });
            const actions = document.createElement('div');
            actions.className = 'key-actions';
            actions.append(rotate, rev);
            row.append(info, actions);
            mcpKeyList.appendChild(row);
          }
        }

        // A new key lives only in this page, and only until the panel closes.
        function clearMcpKeyResult() {
          mcpKeyResult.classList.remove('visible');
          mcpKeyValue.value = '';
          mcpKeyConfig.textContent = '';
        }

        async function copyText(button, text, done, fallback) {
          setMsg(modalError, '');
          try {
            await navigator.clipboard.writeText(text);
            setMsg(modalNotice, done);
            settle(button, 'Copied ✓');
          } catch {
            fallback();
            setMsg(modalNotice, 'Select and copy the text above.');
          }
        }

        function renderSecuritySettings() {
          uvSelect.value = currentStatus.requireUserVerification ? 'on' : 'off';
          const minutes = Number((currentStatus && currentStatus.idleLockMinutes) || 0);
          idleLockSelect.value = String(minutes);
          idleStatusText.textContent = minutes
            ? 'Unlock with your passkey without losing your place.'
            : 'Choose how long before the app locks when idle.';
        }

        async function changeSecuritySetting(target, enabled, doneMessage, minutes) {
          setMsg(modalError, '');
          setMsg(modalNotice, '');
          uvSelect.disabled = idleLockSelect.disabled = true;
          try {
            if (enabled) {
              // The server only switches this on after this passkey reports that it verified the user.
              const res = await confirmStepUp(target, minutes);
              currentStatus = { ...currentStatus, idleLockMinutes: res.idleLockMinutes, requireUserVerification: res.requireUserVerification };
            } else {
              let res;
              try {
                res = await apiJson('/auth/uv/disable', { method: 'POST', body: JSON.stringify({ target }) });
              } catch (err) {
                if (!err || !err.stepUpRequired) throw err;
                res = await confirmStepUp(target === 'signin' ? 'disable-signin' : 'disable-idle');
              }
              currentStatus = { ...currentStatus, idleLockMinutes: res.idleLockMinutes, requireUserVerification: res.requireUserVerification };
            }
            await refresh();
            renderAccountModal();
            setMsg(modalNotice, doneMessage);
          } catch (err) {
            setMsg(modalError, err.message || 'Could not change this setting.');
            renderSecuritySettings();
          } finally {
            uvSelect.disabled = idleLockSelect.disabled = false;
          }
        }

        function renderAccountModal() {
          const isOwner = currentStatus && currentStatus.role === 'owner';
          accountTitle.textContent = isOwner ? 'Manage Access' : 'Account';
          accountModal.firstElementChild.classList.toggle('narrow', !isOwner);
          ownerPanel.style.display = isOwner ? '' : 'none';
          readonlyPanel.style.display = isOwner ? 'none' : '';
          if (isOwner) {
            renderSecuritySettings();
            renderPasskeyList(currentStatus.passkeys);
            renderInviteList(currentStatus.invites);
            renderMcpKeyList(currentStatus.mcpKeys);
          }
        }

        async function refresh() {
          try {
            if (pendingEnrollToken) {
              try {
                const invite = await apiJson('/auth/invites/inspect', {
                  method: 'POST',
                  body: JSON.stringify({ token: pendingEnrollToken }),
                });
                showInviteEnroll(pendingEnrollToken, invite);
                return;
              } catch (err) {
                pendingEnrollToken = null;
                currentStatus = await apiJson('/auth/status');
                if (currentStatus.authenticated) {
                  showApp(currentStatus);
                } else {
                  showAuth(currentStatus);
                }
                setMsg(authError, err.message || 'Invalid enrollment link.');
                return;
              }
            }
            currentStatus = await apiJson('/auth/status');
            if (currentStatus.authenticated) {
              showApp(currentStatus);
            } else {
              scheduleLock(null);
              if (isLocked) hideLock();
              accountModal.classList.remove('visible');
              inviteResult.classList.remove('visible');
              inviteUrl.value = '';
              passkeyList.replaceChildren();
              inviteList.replaceChildren();
              mcpKeyList.replaceChildren();
              clearMcpKeyResult();
              frameLoaded = false;
              loadedRole = null;
              appView = { tab: null, overlay: false };
              historyView = null;
              appFrame.contentWindow.location.replace('about:blank');
              showAuth(currentStatus);
            }
          } catch (err) {
            authSubtitle.textContent = 'Unable to connect to server.';
            setMsg(authError, err.message || 'Connection error.');
          }
        }

        function openPasskeysModal() {
          setMsg(modalError, '');
          setMsg(modalNotice, '');
          renderAccountModal();
          accountModal.classList.add('visible');
          // "Last used" and the lists may have changed since the page last asked.
          refresh().then(renderAccountModal);
        }

        // ---- Browser Back: one history entry per tab change, and one while a pop-in is open.
        let appView = { tab: null, overlay: false };
        let historyView = null;
        let ignorePop = false;

        function syncHistory() {
          if (!appView.tab) return;
          const next = { tab: appView.tab, overlay: appView.overlay || accountModal.classList.contains('visible') };
          const current = historyView;
          if (current && current.tab === next.tab && current.overlay === next.overlay) return;
          historyView = next;
          if (!current) {
            history.replaceState(next, '');
          } else if (next.overlay && !current.overlay) {
            if (next.tab !== current.tab) history.pushState({ tab: next.tab, overlay: false }, '');
            history.pushState(next, '');
          } else if (current.overlay && !next.overlay && next.tab === current.tab) {
            // Closed by its own button: take its entry off again.
            ignorePop = true;
            history.back();
          } else if (current.overlay) {
            history.replaceState(next, '');
          } else {
            history.pushState(next, '');
          }
        }

        window.addEventListener('popstate', (event) => {
          if (ignorePop) { ignorePop = false; return; }
          // Signed out or locked: let Back do what the browser does.
          if (!historyView || !frameLoaded || lockView.classList.contains('visible')) return;
          const state = event.state;
          const tell = (message) => appFrame.contentWindow.postMessage(message, location.origin);
          if (historyView.overlay) {
            historyView = { tab: (state && state.tab) || historyView.tab, overlay: false };
            appView = { tab: appView.tab, overlay: false };
            if (accountModal.classList.contains('visible')) accountModal.classList.remove('visible');
            else tell({ type: 'pf:close-overlay' });
          } else if (state && state.tab) {
            historyView = { tab: state.tab, overlay: false };
            appView = { tab: state.tab, overlay: false };
            // A forward step onto a closed pop-in's entry only shows its tab.
            if (state.overlay) history.replaceState(historyView, '');
            tell({ type: 'pf:show-tab', tab: state.tab });
          }
        });

        new MutationObserver(syncHistory).observe(accountModal, { attributes: true, attributeFilter: ['class'] });

        // Minimal MCP Apps postMessage host shim for the dashboard iframe.
        window.addEventListener('message', async (event) => {
          if (!frameLoaded || event.origin !== location.origin || event.source !== appFrame.contentWindow) return;
          const msg = event.data;
          if (msg && typeof msg === 'object' && msg.type === 'pf:open-passkeys') {
            openPasskeysModal();
            return;
          }
          if (msg && typeof msg === 'object' && msg.type === 'pf:view') {
            appView = { tab: String(msg.tab), overlay: !!msg.overlay };
            syncHistory();
            return;
          }
          if (!msg || typeof msg !== 'object' || msg.id === undefined || !msg.method) return;
          try {
            let result = {};
            if (msg.method === 'ui/initialize') {
              result = {
                protocolVersion: msg.params && msg.params.protocolVersion,
                hostInfo: { name: 'personal-finance-pwa', version: '${APP_VERSION}' },
                hostCapabilities: {},
                hostContext: {
                  theme: currentTheme(),
                  pwaPasskeys: true,
                  pwaRole: (currentStatus && currentStatus.role) || 'owner',
                  safeAreaInsets: { top: 0, right: 0, left: 0, bottom: safeAreaBottom() },
                },
              };
            } else if (msg.method === 'tools/call') {
              const callTool = () => fetch('/api/tool', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(msg.params || {}),
              });
              let res = await callTool();
              if (res.status === 423) {
                // Locked while the dashboard was working: wait for the unlock, then carry on where it left off.
                await waitForUnlock();
                res = await callTool();
              }
              if (res.status === 401) {
                await refresh();
                return;
              }
              result = await res.json();
            }
            event.source.postMessage({ jsonrpc: '2.0', id: msg.id, result }, location.origin);
          } catch (err) {
            event.source.postMessage({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                // fetch or JSON parsing failed: the server never gave a usable answer.
                message: err instanceof TypeError || err instanceof SyntaxError
                  ? "Can't reach the server. Check your connection and try again."
                  : err.message || 'Tool call failed',
              },
            }, location.origin);
          }
        });

        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
          if (appFrame.contentWindow && frameLoaded) {
            appFrame.contentWindow.postMessage({
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { theme: currentTheme() },
            }, location.origin);
          }
        });

        // Keyboard: the panel takes focus, holds it while open, closes on Escape and gives it back.
        let focusBeforeModal = null;
        let modalOpen = false;
        new MutationObserver(() => {
          const open = accountModal.classList.contains('visible');
          if (open === modalOpen) return;
          modalOpen = open;
          appShell.inert = open;
          if (open) {
            focusBeforeModal = appFrame.contentDocument && appFrame.contentDocument.activeElement;
            closeModalBtn.focus();
          } else if (!isLocked && frameLoaded) {
            appFrame.focus();
            if (focusBeforeModal && focusBeforeModal.isConnected) focusBeforeModal.focus();
          }
        }).observe(accountModal, { attributes: true, attributeFilter: ['class'] });
        document.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape' && modalOpen) accountModal.classList.remove('visible');
        });

        closeModalBtn.addEventListener('click', () => accountModal.classList.remove('visible'));
        accountModal.addEventListener('click', (ev) => {
          if (ev.target === accountModal) accountModal.classList.remove('visible');
        });

        createInviteBtn.addEventListener('click', async () => {
          busy(createInviteBtn, 'Creating…');
          let result = '';
          setMsg(modalError, '');
          setMsg(modalNotice, '');
          try {
            const label = inviteLabel.value.trim() || (inviteRole.value === 'owner' ? 'Owner Passkey' : 'Read-only Passkey');
            const created = await withStepUp(() => apiJson('/auth/invites', {
              method: 'POST',
              body: JSON.stringify({
                label,
                role: inviteRole.value,
                expiresHours: Number(inviteExpiry.value),
              }),
            }));
            inviteUrl.value = created.url;
            inviteResult.classList.add('visible');
            inviteLabel.value = '';
            setMsg(modalNotice, 'One-time link created. It works for one enrollment.');
            await refresh();
            renderAccountModal();
            result = 'Link created ✓';
          } catch (err) {
            setMsg(modalError, err.message || 'Could not create invite link.');
          } finally {
            settle(createInviteBtn, result);
          }
        });

        copyInviteBtn.addEventListener('click', () => copyText(copyInviteBtn, inviteUrl.value, 'Enrollment link copied to clipboard.', () => inviteUrl.select()));

        shareInviteBtn.addEventListener('click', async () => {
          try {
            await navigator.share({ title: 'Personal Finance Passkey Invite', url: inviteUrl.value });
          } catch {
            // User cancelled share sheet.
          }
        });

        addPasskeyBtn.addEventListener('click', async () => {
          busy(addPasskeyBtn, 'Waiting for passkey…');
          let result = '';
          setMsg(modalError, '');
          setMsg(modalNotice, '');
          try {
            const label = inviteLabel.value.trim() || 'Owner Passkey';
            const { challengeId, options } = await withStepUp(() => apiJson('/auth/register/options', {
              method: 'POST',
              body: JSON.stringify({ label, role: 'owner' }),
            }));
            const cred = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
            if (!cred) throw new Error('Passkey creation was cancelled.');
            await apiJson('/auth/register/verify', {
              method: 'POST',
              body: JSON.stringify({ challengeId, label, response: serializeCredential(cred) }),
            });
            inviteLabel.value = '';
            setMsg(modalNotice, 'Passkey added.');
            await refresh();
            renderAccountModal();
            result = 'Passkey added ✓';
          } catch (err) {
            setMsg(modalError, err.message || 'Could not add passkey.');
          } finally {
            settle(addPasskeyBtn, result);
          }
        });

        async function doLogout(all, button) {
          busy(button, 'Signing out…');
          try {
            await apiJson('/auth/logout', { method: 'POST', body: JSON.stringify(all ? { all: true } : {}) });
            inviteResult.classList.remove('visible');
            accountModal.classList.remove('visible');
            await refresh();
          } catch (err) {
            setMsg(modalError, err.message || 'Could not sign out.');
          } finally {
            settle(button);
          }
        }
        logoutBtn.addEventListener('click', () => doLogout(false, logoutBtn));
        confirmTap(logoutAllBtn, 'Sign out all & revoke keys?', () => doLogout(true, logoutAllBtn));
        roLogoutBtn.addEventListener('click', () => doLogout(false, roLogoutBtn));

        createMcpKeyBtn.addEventListener('click', () => issueKey({
          label: mcpKeyLabel.value, mode: mcpKeyMode.value, expiresDays: Number(mcpKeyExpiry.value),
        }));

        async function issueKey(request) {
          busy(createMcpKeyBtn, request.rotateId ? 'Rotating…' : 'Creating…');
          let result = '';
          setMsg(modalError, '');
          setMsg(modalNotice, '');
          try {
            const created = await withStepUp(() => apiJson('/auth/mcp/keys', {
              method: 'POST',
              body: JSON.stringify(request),
            }));
            if (!accountModal.classList.contains('visible') || isLocked) return;
            if (!request.rotateId) mcpKeyLabel.value = '';
            result = request.rotateId ? 'Key rotated ✓' : 'Key created ✓';
            mcpKeyValue.value = created.key;
            mcpKeyConfig.textContent = JSON.stringify({
              mcpServers: {
                'personal-finance': { url: currentStatus.mcpUrl, headers: { Authorization: 'Bearer ' + created.key } },
              },
            }, null, 2);
            mcpKeyResult.classList.add('visible');
            mcpKeyResult.scrollIntoView({ block: 'nearest' });
            await refresh();
            renderAccountModal();
          } catch (err) {
            setMsg(modalError, err.message || 'Could not create the key.');
          } finally {
            settle(createMcpKeyBtn, result);
          }
        }
        copyMcpKeyBtn.addEventListener('click', () => copyText(copyMcpKeyBtn, mcpKeyValue.value, 'Key copied.', () => mcpKeyValue.select()));
        copyMcpConfigBtn.addEventListener('click', () => copyText(copyMcpConfigBtn, mcpKeyConfig.textContent, 'Client settings copied.', () => {
          document.getElementById('mcp-key-details').open = true;
          getSelection().selectAllChildren(mcpKeyConfig);
        }));
        new MutationObserver(() => { if (!accountModal.classList.contains('visible')) clearMcpKeyResult(); })
          .observe(accountModal, { attributes: true, attributeFilter: ['class'] });

        uvSelect.addEventListener('change', () => {
          const enabled = uvSelect.value === 'on';
          changeSecuritySetting('signin', enabled, enabled
            ? 'Passkey verification is now required to sign in.'
            : 'Passkey verification is now optional at sign-in.');
        });

        idleLockSelect.addEventListener('change', () => {
          const minutes = Number(idleLockSelect.value);
          changeSecuritySetting(
            'idle', minutes > 0,
            minutes > 0 ? 'The app will lock after ' + minutes + ' minutes without use.' : 'The idle lock is off.',
            minutes,
          );
        });

        unlockBtn.addEventListener('click', async () => {
          unlockBtn.disabled = true;
          setMsg(lockError, '');
          try {
            const { challengeId, options } = await apiJson('/auth/unlock/options', { method: 'POST', body: '{}' });
            let cred;
            try {
              cred = await navigator.credentials.get({ publicKey: toRequestOptions(options) });
            } catch (err) {
              throw new Error('Not confirmed. Try again, or sign out and sign in.');
            }
            if (!cred) throw new Error('Not confirmed. Try again.');
            await apiJson('/auth/unlock/verify', {
              method: 'POST',
              body: JSON.stringify({ challengeId, response: serializeCredential(cred) }),
            });
            await refresh();
          } catch (err) {
            setMsg(lockError, err.message || 'Could not unlock.');
          } finally {
            unlockBtn.disabled = false;
          }
        });

        lockSignoutBtn.addEventListener('click', async () => {
          try {
            await apiJson('/auth/logout', { method: 'POST', body: '{}' });
          } catch (err) {
            // Lifting the lock without the server would show the loaded data to whoever is holding the device.
            setMsg(lockError, 'Could not sign out: the server cannot be reached. Try again.');
            return;
          }
          hideLock();
          await refresh();
        });

        refresh();
      })();
    </script>
  </body>
</html>
`;
}

export async function startHttpServer(options: HttpServerOptions): Promise<StartedHttpServer> {
  const host = options.host ?? process.env.PF_HTTP_HOST?.trim() ?? '127.0.0.1';
  const portRaw = options.port ?? (process.env.PF_HTTP_PORT ? Number(process.env.PF_HTTP_PORT) : 3847);
  const port = Number.isFinite(portRaw) && portRaw >= 0 ? Math.trunc(portRaw) : 3847;
  const assetsDir = resolveAssetsDir(options.appHtmlPath, options.assetsDir);
  const mcpFailuresByIp = new Map<string, number[]>();
  const authRequestsByIp = new Map<string, number[]>();

  const defaultAuth = resolveWebAuthConfig(host, port);
  const mergedAuth: WebAuthConfig = {
    rpId: options.authConfig?.rpId ?? defaultAuth.rpId,
    origin: options.authConfig?.origin ?? defaultAuth.origin,
    sessionDays: options.authConfig?.sessionDays ?? defaultAuth.sessionDays,
    sessionSecret: options.authConfig?.sessionSecret ?? defaultAuth.sessionSecret,
  };
  const webAuth = new WebAuthManager(options.store, mergedAuth, options.logStartup);
  if (process.env.PF_MCP_TOKEN?.trim()) {
    (options.logStartup ?? console.error)(
      '[personal-finance] PF_MCP_TOKEN is no longer used and is ignored. Create a key in the app under Manage Access, then remove the setting.',
    );
  }

  // One internal MCP Client ↔ McpServer pair for the session-authenticated `/api/tool` bridge.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const internalServer = options.createMcpServer('http');
  const internalClient = new Client({ name: 'personal-finance-pwa', version: APP_VERSION });
  await Promise.all([internalServer.connect(serverTransport), internalClient.connect(clientTransport)]);

  const manifestJson = JSON.stringify(buildManifest(), null, 2);
  const pwaHostHtml = buildPwaHostHtml();
  const pwaHostCsp = buildCsp(pwaHostHtml, ["frame-src 'self'", "form-action 'self'", "frame-ancestors 'none'"]);

  const staticAssets: Record<string, { file: string; contentType: string }> = {
    '/icon.svg': { file: 'logo.svg', contentType: 'image/svg+xml; charset=utf-8' },
    '/apple-touch-icon.png': { file: 'apple-touch-icon.png', contentType: 'image/png' },
    '/icon-512.png': { file: 'icon-512.png', contentType: 'image/png' },
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      let url: URL;
      try {
        url = new URL(req.url ?? '/', webAuth.origin);
      } catch {
        throw new HttpStatusError(400, 'Malformed request URL.');
      }
      const pathname = url.pathname;
      const clientIp = resolveClientIp(req);

      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
      if (webAuth.secureCookie) res.setHeader('Strict-Transport-Security', 'max-age=31536000');

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, version: APP_VERSION });
        return;
      }

      if (method === 'GET' && pathname === '/manifest.webmanifest') {
        sendText(res, 200, manifestJson, 'application/manifest+json; charset=utf-8', 'public, max-age=3600');
        return;
      }

      if (method === 'GET' && pathname in staticAssets) {
        const asset = staticAssets[pathname];
        const filePath = path.join(assetsDir, asset.file);
        if (!fs.existsSync(filePath)) {
          sendJson(res, 404, { error: 'Asset not found.' });
          return;
        }
        sendText(res, 200, fs.readFileSync(filePath), asset.contentType, 'public, max-age=86400');
        return;
      }

      if (method === 'GET' && pathname === '/') {
        res.setHeader('Content-Security-Policy', pwaHostCsp);
        sendText(res, 200, pwaHostHtml, 'text/html; charset=utf-8', 'no-store');
        return;
      }

      if (method === 'GET' && pathname === '/app') {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (!fs.existsSync(options.appHtmlPath)) {
          sendJson(res, 500, { error: 'UI bundle not found. Run npm run build.' });
          return;
        }
        const appHtml = fs.readFileSync(options.appHtmlPath, 'utf8');
        res.setHeader('Content-Security-Policy', buildCsp(appHtml, ["form-action 'none'", "frame-ancestors 'self'"]));
        sendText(res, 200, appHtml, 'text/html; charset=utf-8', 'no-store');
        return;
      }

      // ---------------------------------------------------------------------
      // Passkey Authentication & Invite Routes
      // ---------------------------------------------------------------------

      if (method === 'GET' && pathname === '/auth/status') {
        const status = webAuth.getStatus(req, res);
        if (status.authenticated && status.role === 'owner' && !status.locked) {
          sendJson(res, 200, {
            ...status,
            mcpKeys: options.store.listMcpKeys(),
            mcpUrl: `${webAuth.origin}/mcp`,
          });
          return;
        }
        sendJson(res, 200, status);
        return;
      }

      if (pathname.startsWith('/auth/') && (method === 'POST' || method === 'DELETE')) {
        if (!webAuth.isOriginAllowed(req)) {
          sendJson(res, 403, { error: `Forbidden origin. Open this app at ${webAuth.origin} instead (set by PF_ORIGIN).` });
          return;
        }
      }

      if (
        method === 'POST' &&
        (pathname === '/auth/login/options' ||
          pathname === '/auth/login/verify' ||
          pathname === '/auth/invites/inspect' ||
          pathname === '/auth/register/options' ||
          pathname === '/auth/register/verify')
      ) {
        const now = Date.now();
        const hits = recordBoundedRate(authRequestsByIp, clientIp, now, AUTH_RATE_WINDOW_MS);
        if (hits.length >= AUTH_RATE_LIMIT) {
          sendJson(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'Retry-After': '60' });
          return;
        }
        hits.push(now);
        authRequestsByIp.set(clientIp, hits);
      }

      if (method === 'POST' && pathname === '/auth/invites/inspect') {
        const body = await readJsonBody<{ token?: string }>(req, MAX_AUTH_BODY_BYTES);
        const inspected = webAuth.inspectInvite(body.token);
        if (!inspected.ok) {
          sendJson(res, inspected.status, { error: inspected.error });
          return;
        }
        sendJson(res, 200, {
          valid: true,
          label: inspected.label,
          role: inspected.role,
          expiresAt: inspected.expiresAt,
        });
        return;
      }

      if (method === 'POST' && pathname === '/auth/invites') {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (session.role !== 'owner') {
          sendJson(res, 403, { error: 'Owner access is required to create enrollment links.' });
          return;
        }
        const body = await readJsonBody<{ label?: string; role?: PasskeyRole; expiresHours?: number }>(
          req,
          MAX_AUTH_BODY_BYTES,
        );
        // The body can arrive slowly. Recheck access just before issuing a link.
        const current = webAuth.getSessionInfo(req);
        if (!current.authenticated || current.role !== 'owner') {
          sendJson(res, 403, { error: 'Owner access is required to create enrollment links.' });
          return;
        }
        if (current.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (body.role === 'owner' && webAuth.getRequireUserVerification() && !webAuth.hasRecentStepUp(current.sid)) {
          sendJson(res, 403, { error: 'Confirm with your passkey to continue.', stepUpRequired: true });
          return;
        }
        const created = webAuth.createInvite(body.label ?? '', body.role, body.expiresHours);
        sendJson(res, 200, created);
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/auth/invites/')) {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (session.role !== 'owner') {
          sendJson(res, 403, { error: 'Owner access is required to revoke enrollment links.' });
          return;
        }
        const id = safeDecodeParam(pathname.slice('/auth/invites/'.length));
        const revoked = webAuth.revokeInvite(id);
        if (!revoked.ok) {
          sendJson(res, revoked.status, { error: revoked.error });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/auth/register/options') {
        const body = await readJsonBody<{
          inviteToken?: string;
          label?: string;
          role?: PasskeyRole;
        }>(req, MAX_AUTH_BODY_BYTES);
        const gate = webAuth.canRegister(req, {
          inviteToken: body.inviteToken,
          role: body.role,
        });
        if (!gate.ok) {
          sendJson(res, gate.status, { error: gate.error, stepUpRequired: gate.stepUpRequired });
          return;
        }
        const started = await webAuth.beginRegistration({
          // An invite is named by the owner who made it, not by whoever redeems it.
          label: gate.inviteId ? gate.defaultLabel : body.label ?? gate.defaultLabel,
          role: gate.role,
          inviteId: gate.inviteId,
          firstRun: gate.firstRun,
        });
        sendJson(res, 200, started);
        return;
      }

      if (method === 'POST' && pathname === '/auth/register/verify') {
        const body = await readJsonBody<{
          challengeId?: string;
          label?: string;
          response?: RegistrationResponseJSON;
        }>(req, MAX_AUTH_BODY_BYTES);
        if (!body.response) {
          sendJson(res, 400, { error: 'Missing registration response.' });
          return;
        }
        const verified = await webAuth.finishRegistration(req, body.challengeId, body.response, body.label);
        if (!verified.ok) {
          sendJson(res, verified.status, { error: verified.error });
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, credentialId: verified.credentialId, label: verified.label, role: verified.role },
          { 'Set-Cookie': verified.setCookie },
        );
        return;
      }

      if (method === 'POST' && pathname === '/auth/login/options') {
        if (!webAuth.hasPasskeys()) {
          sendJson(res, 400, { error: 'No passkeys registered yet. Complete first-time setup first.' });
          return;
        }
        const started = await webAuth.beginAuthentication();
        sendJson(res, 200, started);
        return;
      }

      if (method === 'POST' && pathname === '/auth/login/verify') {
        const body = await readJsonBody<{
          challengeId?: string;
          response?: AuthenticationResponseJSON;
        }>(req, MAX_AUTH_BODY_BYTES);
        if (!body.response) {
          sendJson(res, 400, { error: 'Missing authentication response.' });
          return;
        }
        const verified = await webAuth.finishAuthentication(body.challengeId, body.response);
        if (!verified.ok) {
          sendJson(res, verified.status, { error: verified.error });
          return;
        }
        sendJson(res, 200, { ok: true, role: verified.role }, { 'Set-Cookie': verified.setCookie });
        return;
      }

      if (method === 'POST' && pathname === '/auth/logout') {
        const body = await readJsonBody<{ all?: boolean }>(req, MAX_AUTH_BODY_BYTES);
        if (!body.all) webAuth.revokeSession(req);
        if (body.all) {
          const session = webAuth.getSessionInfo(req);
          if (!session.authenticated) {
            sendJson(res, 401, { error: 'Authentication required.' });
            return;
          }
          if (session.locked) {
            sendJson(res, 423, LOCKED_BODY);
            return;
          }
          if (session.role !== 'owner') {
            sendJson(res, 403, { error: 'Owner access is required to sign out all devices.' });
            return;
          }
          webAuth.revokeAllAccess();
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': webAuth.formatClearSessionCookie() });
        return;
      }

      // Only an unlocked owner can change sign-in and idle lock settings.
      if (method === 'POST' && pathname.startsWith('/auth/uv/')) {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (session.role !== 'owner' || !session.credentialId) {
          sendJson(res, 403, { error: 'Owner access is required to change this setting.' });
          return;
        }
        const body = await readJsonBody<{
          target?: string;
          minutes?: unknown;
          challengeId?: string;
          response?: AuthenticationResponseJSON;
        }>(req, MAX_AUTH_BODY_BYTES);
        // Older clients only sent minutes for idle settings.
        const target = body.target === undefined ? 'idle' : body.target;
        const validTargets = new Set(['idle', 'signin', 'disable-signin', 'disable-idle', 'privilege']);
        if (!validTargets.has(target)) {
          sendJson(res, 400, { error: 'Invalid security setting.' });
          return;
        }
        if (pathname === '/auth/uv/options') {
          const started = await webAuth.beginStepUp(
            { credentialId: session.credentialId, sid: session.sid },
            target as 'idle' | 'signin' | 'disable-signin' | 'disable-idle' | 'privilege',
            body.minutes,
          );
          if (!started) {
            sendJson(res, 404, { error: 'Passkey not found.' });
            return;
          }
          if ('error' in started) {
            sendJson(res, 400, { error: started.error });
            return;
          }
          sendJson(res, 200, started);
          return;
        }
        if (pathname === '/auth/uv/verify') {
          if (!body.response) {
            sendJson(res, 400, { error: 'Missing authentication response.' });
            return;
          }
          const done = await webAuth.finishStepUp(
            { credentialId: session.credentialId, sid: session.sid },
            body.challengeId,
            body.response,
            target as 'idle' | 'signin' | 'disable-signin' | 'disable-idle' | 'privilege',
          );
          if (!done.ok) {
            sendJson(res, done.status, { error: done.error });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            idleLockMinutes: webAuth.getIdleLockMinutes(),
            requireUserVerification: webAuth.getRequireUserVerification(),
          });
          return;
        }
        if (pathname === '/auth/uv/disable') {
          if (target !== 'signin' && target !== 'idle') {
            sendJson(res, 400, { error: 'Invalid security setting.' });
            return;
          }
          const isCurrentlyEnabled = target === 'signin'
            ? webAuth.getRequireUserVerification()
            : webAuth.getIdleLockMinutes() > 0;
          if (isCurrentlyEnabled) {
            sendJson(res, 403, { error: 'Confirm with your passkey to disable this setting.', stepUpRequired: true });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            idleLockMinutes: webAuth.getIdleLockMinutes(),
            requireUserVerification: webAuth.getRequireUserVerification(),
          });
          return;
        }
      }

      // Unlocking an idle session and the "I am here" heartbeat. Both work for any role.
      if (method === 'POST' && (pathname === '/auth/activity' || pathname.startsWith('/auth/unlock/'))) {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated || !session.credentialId) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (pathname === '/auth/activity') {
          if (session.locked) {
            sendJson(res, 423, LOCKED_BODY);
            return;
          }
          sendJson(res, 200, { ok: true, ...webAuth.recordActivity(session) });
          return;
        }
        const body = await readJsonBody<{ challengeId?: string; response?: AuthenticationResponseJSON }>(req, MAX_AUTH_BODY_BYTES);
        if (pathname === '/auth/unlock/options') {
          const started = await webAuth.beginStepUp({ credentialId: session.credentialId, sid: session.sid }, 'unlock');
          if (!started || 'error' in started) {
            sendJson(res, 404, { error: 'Passkey not found.' });
            return;
          }
          sendJson(res, 200, started);
          return;
        }
        if (pathname === '/auth/unlock/verify') {
          if (!body.response) {
            sendJson(res, 400, { error: 'Missing authentication response.' });
            return;
          }
          const done = await webAuth.finishStepUp(
            { credentialId: session.credentialId, sid: session.sid },
            body.challengeId,
            body.response,
            'unlock',
          );
          if (!done.ok) {
            sendJson(res, done.status, { error: done.error });
            return;
          }
          sendJson(res, 200, { ok: true, secondsUntilLock: webAuth.recordActivity({ ...session, locked: false }).secondsUntilLock });
          return;
        }
      }

      if (method === 'DELETE' && pathname.startsWith('/auth/passkeys/')) {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (session.role !== 'owner') {
          sendJson(res, 403, { error: 'Owner access is required to remove passkeys.' });
          return;
        }
        const id = safeDecodeParam(pathname.slice('/auth/passkeys/'.length));
        const targetPk = options.store.getWebAuthnCredential(id);
        if (targetPk?.role === 'owner' && webAuth.getRequireUserVerification() && !webAuth.hasRecentStepUp(session.sid)) {
          sendJson(res, 403, { error: 'Confirm with your passkey to continue.', stepUpRequired: true });
          return;
        }
        const deleted = webAuth.deletePasskey(id);
        if (!deleted.ok) {
          sendJson(res, deleted.status, { error: deleted.error });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---------------------------------------------------------------------
      // PWA Tool Bridge (`/api/tool`)
      // ---------------------------------------------------------------------

      if (method === 'POST' && pathname === '/api/tool') {
        if (!webAuth.isOriginAllowed(req)) {
          sendJson(res, 403, { error: `Forbidden origin. Open this app at ${webAuth.origin} instead (set by PF_ORIGIN).` });
          return;
        }
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        const body = await readJsonBody<{ name?: unknown; arguments?: Record<string, unknown> }>(
          req,
          MAX_TOOL_BODY_BYTES,
        );
        if (typeof body.name !== 'string' || !body.name.trim()) {
          sendJson(res, 400, { error: 'Tool name is required.' });
          return;
        }
        // The body can arrive slowly: the session may have been revoked, locked or demoted since.
        const current = webAuth.getSessionInfo(req);
        if (!current.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (current.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (current.role === 'readonly' && !READONLY_ALLOWED_TOOLS.has(body.name)) {
          const errorText = 'Read-only access: changes are disabled for this passkey.';
          sendJson(res, 403, {
            error: errorText,
            isError: true,
            content: [{ type: 'text', text: errorText }],
          });
          return;
        }
        const result = await internalClient.callTool({
          name: body.name,
          arguments: body.arguments && typeof body.arguments === 'object' ? body.arguments : {},
        });
        sendJson(res, 200, result);
        return;
      }

      // Only a signed-in owner can create or revoke keys; no MCP tool reaches these routes.
      if (
        (method === 'POST' && pathname === '/auth/mcp/keys') ||
        (method === 'DELETE' && pathname.startsWith('/auth/mcp/keys/'))
      ) {
        const session = webAuth.getSessionInfo(req, res);
        if (!session.authenticated) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (session.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        if (session.role !== 'owner') {
          sendJson(res, 403, { error: 'Owner access is required to manage MCP keys.' });
          return;
        }
        if (method === 'DELETE') {
          const id = safeDecodeParam(pathname.slice('/auth/mcp/keys/'.length));
          if (!options.store.deleteMcpKey(id)) {
            sendJson(res, 404, { error: 'Key not found.' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        const body = await readJsonBody<{
          label?: unknown; mode?: unknown; expiresDays?: unknown; rotateId?: unknown;
        }>(req, MAX_AUTH_BODY_BYTES);
        // The body can arrive slowly. Recheck access just before issuing a secret.
        const current = webAuth.getSessionInfo(req);
        if (!current.authenticated || current.role !== 'owner' || !current.credentialId) {
          sendJson(res, 403, { error: 'Owner access is required to manage MCP keys.' });
          return;
        }
        if (current.locked) {
          sendJson(res, 423, LOCKED_BODY);
          return;
        }
        const createdBy = current.credentialId;
        if (body.rotateId !== undefined) {
          const previous = options.store.listMcpKeys().find(k => k.keyId === body.rotateId);
          if (!previous) {
            sendJson(res, 404, { error: 'Key not found.' });
            return;
          }
          if (previous.mode === 'readwrite' && webAuth.getRequireUserVerification() && !webAuth.hasRecentStepUp(current.sid)) {
            sendJson(res, 403, { error: 'Confirm with your passkey to continue.', stepUpRequired: true });
            return;
          }
          // Keep scope and lifetime, restarting the clock. Roll back revocation if creation fails.
          const days = previous.expiresAt ? (Date.parse(previous.expiresAt) - Date.parse(previous.createdAt)) / 86_400_000 : 0;
          const rotated = options.store.runInTransaction(() => {
            options.store.deleteMcpKey(previous.keyId);
            return createMcpKey(options.store, previous.label, previous.mode, createdBy, days);
          });
          sendJson(res, 200, rotated);
          return;
        }
        if (body.mode !== 'readonly' && body.mode !== 'readwrite') {
          sendJson(res, 400, { error: 'Expected "mode" ("readonly" | "readwrite").' });
          return;
        }
        if (body.mode === 'readwrite' && webAuth.getRequireUserVerification() && !webAuth.hasRecentStepUp(current.sid)) {
          sendJson(res, 403, { error: 'Confirm with your passkey to continue.', stepUpRequired: true });
          return;
        }
        const days = body.expiresDays === undefined ? 0 : body.expiresDays;
        if (typeof days !== 'number' || ![0, 30, 90, 365].includes(days)) {
          sendJson(res, 400, { error: 'Choose no expiry (0), 30, 90 or 365 days.' });
          return;
        }
        if (options.store.listMcpKeys().length >= MAX_MCP_KEYS) {
          sendJson(res, 400, { error: `There are already ${MAX_MCP_KEYS} keys. Revoke one you no longer use.` });
          return;
        }
        sendJson(res, 200, createMcpKey(options.store, body.label, body.mode, createdBy, days));
        return;
      }

      // ---------------------------------------------------------------------
      // Stateless Streamable HTTP MCP Endpoint (`/mcp`)
      // ---------------------------------------------------------------------

      if (pathname === '/mcp') {
        if (options.store.listMcpKeys().length === 0) {
          sendJson(res, 503, { error: 'MCP HTTP endpoint disabled: create a key in the app under Manage Access.' });
          return;
        }
        const now = Date.now();
        const failures = recordBoundedRate(mcpFailuresByIp, clientIp, now, MCP_FAIL_WINDOW_MS);
        if (failures.length >= MCP_FAIL_LIMIT) {
          sendJson(res, 429, { error: 'Too many failed attempts. Try again in a minute.' }, { 'Retry-After': '60' });
          return;
        }
        const bearer = extractBearerToken(req);
        const mcpMode = bearer && MCP_KEY_PATTERN.test(bearer)
          ? options.store.useMcpKey(hashMcpKey(bearer), now)
          : null;
        // A good key clears the IP's earlier misses, so stray typos do not lock out
        // every client behind a shared address for a whole minute.
        if (mcpMode) mcpFailuresByIp.delete(clientIp);
        if (!mcpMode) {
          failures.push(now);
          mcpFailuresByIp.set(clientIp, failures);
          sendJson(res, 401, { error: 'Invalid or missing bearer token.' });
          return;
        }
        if (method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Method not allowed in stateless MCP mode.' },
              id: null,
            }),
          );
          return;
        }

        const parsedBody = await readJsonBody<unknown>(req, MAX_MCP_BODY_BYTES);
        // Look the key up again: it may have been revoked while the body was uploading.
        const currentMode = options.store.useMcpKey(hashMcpKey(bearer!), Date.now());
        if (!currentMode) {
          sendJson(res, 401, { error: 'Invalid or missing bearer token.' });
          return;
        }
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const mcpServer = options.createMcpServer(currentMode === 'readwrite' ? 'remote-rw' : 'remote');
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof HttpStatusError) {
          sendJson(res, err.status, { error: err.message });
        } else if (err instanceof SyntaxError) {
          sendJson(res, 400, { error: 'Invalid JSON request body.' });
        } else {
          console.error('[personal-finance] HTTP server error:', (err as Error)?.message || 'unknown error');
          sendJson(res, 500, { error: 'Internal server error.' });
        }
      } else {
        res.end();
      }
    }
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const hasExplicitOrigin = Boolean(options.authConfig?.origin || process.env.PF_ORIGIN?.trim());
  if (!hasExplicitOrigin && port === 0) {
    const normalizedHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    webAuth.origin = `http://${normalizedHost}:${actualPort}`;
    webAuth.secureCookie = webAuth.origin.startsWith('https://');
  }
  if (!hasExplicitOrigin && !isLoopbackBindHost(host)) {
    (options.logStartup ?? console.error)(
      `[personal-finance] PF_ORIGIN is not set while listening on ${host}; defaulting to ${webAuth.origin}. Set PF_ORIGIN to your permanent HTTPS URL for network or phone access.`,
    );
  }
  const origin = webAuth.origin;

  return {
    server,
    host,
    port: actualPort,
    origin,
    webAuth,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled([internalClient.close(), internalServer.close()]);
    },
  };
}
