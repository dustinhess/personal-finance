/**
 * HTTP / PWA / Streamable HTTP MCP server for containerized Personal Finance.
 *
 * Routes:
 * - GET  /healthz                  Unauthenticated liveness probe
 * - GET  /manifest.webmanifest     Web App Manifest for iOS / desktop PWA
 * - GET  /icon.svg                 Vector app icon
 * - GET  /apple-touch-icon.png     180×180 iOS Home Screen icon
 * - GET  /icon-512.png             512×512 PWA icon
 * - GET  /                         PWA host shell (passkey setup/login or dashboard iframe)
 * - GET  /app                      Authenticated self-contained React dashboard (`dist/app.html`)
 * - POST /api/tool                 Session-authenticated MCP `tools/call` bridge for the PWA
 * - *    /mcp                      Bearer-token-authenticated stateless Streamable HTTP MCP
 * - GET  /auth/status              Current auth/setup status (+ passkeys when signed in)
 * - POST /auth/register/options    Begin passkey registration (first-run token or signed-in)
 * - POST /auth/register/verify     Finish passkey registration and set session cookie
 * - POST /auth/login/options       Begin passkey sign-in
 * - POST /auth/login/verify        Finish passkey sign-in and set session cookie
 * - POST /auth/logout              Clear session cookie (optional `all: true` bumps epoch)
 * - DELETE /auth/passkeys/:id      Remove a passkey (refuses removing the last one)
 */

import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { APP_VERSION } from '../version.js';
import type { FinanceStore } from './store.js';
import {
  constantTimeEqual,
  resolveWebAuthConfig,
  WebAuthManager,
  type WebAuthConfig,
} from './webAuth.js';

const MAX_TOOL_BODY_BYTES = 20 * 1024 * 1024; // 20 MiB for PDF statement uploads
const MAX_AUTH_BODY_BYTES = 256 * 1024;
const MAX_MCP_BODY_BYTES = 20 * 1024 * 1024;

export interface HttpServerOptions {
  store: FinanceStore;
  createMcpServer: () => McpServer;
  appHtmlPath: string;
  assetsDir?: string;
  host?: string;
  port?: number;
  mcpToken?: string;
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
        reject(new Error(`Request body exceeds ${maxBytes} bytes.`));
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
  return JSON.parse(raw) as T;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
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
 * - When unauthenticated: shows first-run passkey enrollment (if zero passkeys
 *   exist) or a one-tap passkey sign-in card (Bitwarden-compatible).
 * - When authenticated: mounts `/app` inside a full-bleed iframe wired to the
 *   minimal MCP Apps `postMessage` host shim forwarding `tools/call` to
 *   `POST /api/tool`, plus a subtle corner button to manage passkeys/sign out.
 */
function buildPwaHostHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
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
        --danger: #b91c1c;
        --danger-bg: #fef2f2;
        --pill-bg: rgba(255, 255, 255, 0.85);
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
          --danger: #fca5a5;
          --danger-bg: rgba(127, 29, 29, 0.35);
          --pill-bg: rgba(17, 24, 39, 0.82);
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
      #account-btn {
        position: fixed;
        top: calc(env(safe-area-inset-top, 0px) + 8px);
        right: calc(env(safe-area-inset-right, 0px) + 10px);
        z-index: 40;
        display: none;
        align-items: center;
        gap: 6px;
        min-height: 36px;
        padding: 0 12px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: var(--pill-bg);
        color: var(--text);
        font-size: 13px;
        font-weight: 500;
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
      }
      #account-btn.visible { display: inline-flex; }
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
        max-width: 400px;
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 18px;
        padding: 28px 24px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.1);
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-bottom: 18px;
      }
      .brand img {
        width: 44px;
        height: 44px;
        border-radius: 12px;
      }
      h1 {
        margin: 0;
        font-size: 20px;
        font-weight: 650;
        letter-spacing: -0.02em;
      }
      p.sub {
        margin: 4px 0 0;
        color: var(--muted);
        font-size: 14px;
        line-height: 1.45;
      }
      label {
        display: block;
        margin-top: 14px;
        margin-bottom: 6px;
        font-size: 13px;
        font-weight: 500;
      }
      input[type="text"], input[type="password"] {
        width: 100%;
        min-height: 44px;
        padding: 10px 12px;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font-size: 16px;
      }
      button.primary, button.secondary, button.danger {
        width: 100%;
        min-height: 44px;
        margin-top: 16px;
        padding: 10px 16px;
        border-radius: 12px;
        font-size: 15px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid transparent;
      }
      button.primary {
        background: var(--accent);
        color: #ffffff;
      }
      button.primary:hover { background: var(--accent-hover); }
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
      button:disabled { opacity: 0.6; cursor: wait; }
      .error {
        margin-top: 12px;
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--danger-bg);
        color: var(--danger);
        font-size: 13px;
        display: none;
      }
      .error.visible { display: block; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.55);
        z-index: 60;
        display: none;
        align-items: center;
        justify-content: center;
        padding: 20px;
      }
      .backdrop.visible { display: flex; }
      .passkey-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 0;
        border-bottom: 1px solid var(--border);
      }
      .passkey-row:last-child { border-bottom: 0; }
      .passkey-meta { font-size: 12px; color: var(--muted); }
      .passkey-del {
        width: auto;
        min-height: 32px;
        margin: 0;
        padding: 4px 10px;
        font-size: 12px;
        border-radius: 8px;
        background: var(--danger-bg);
        color: var(--danger);
        border: 0;
        cursor: pointer;
      }
      .row-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 12px;
      }
      .close-btn {
        background: transparent;
        border: 1px solid var(--border);
        color: var(--text);
        border-radius: 8px;
        min-height: 32px;
        padding: 0 10px;
        cursor: pointer;
      }
      .section-sep {
        margin: 18px 0 8px;
        font-size: 12px;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--muted);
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
      <button id="account-btn" type="button" aria-label="Passkeys and sign out">Passkeys</button>
      <iframe id="app-frame" title="Personal Finance Dashboard"></iframe>
    </div>

    <div id="account-modal" class="backdrop" role="dialog" aria-modal="true" aria-labelledby="account-title">
      <section class="card">
        <div class="row-header">
          <h1 id="account-title">Passkeys & Session</h1>
          <button id="close-modal" class="close-btn" type="button">Done</button>
        </div>
        <div class="section-sep">Registered passkeys</div>
        <div id="passkey-list"></div>
        <label for="new-passkey-label">Add another passkey</label>
        <input id="new-passkey-label" type="text" placeholder="e.g. Laptop or Bitwarden backup" maxlength="80" />
        <button id="add-passkey-btn" class="primary" type="button">Register passkey</button>
        <button id="logout-btn" class="secondary" type="button">Sign out</button>
        <button id="logout-all-btn" class="danger" type="button">Sign out all devices</button>
        <div id="modal-error" class="error" role="alert"></div>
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
        const accountBtn = document.getElementById('account-btn');
        const accountModal = document.getElementById('account-modal');
        const closeModalBtn = document.getElementById('close-modal');
        const passkeyList = document.getElementById('passkey-list');
        const newPasskeyLabel = document.getElementById('new-passkey-label');
        const addPasskeyBtn = document.getElementById('add-passkey-btn');
        const logoutBtn = document.getElementById('logout-btn');
        const logoutAllBtn = document.getElementById('logout-all-btn');
        const modalError = document.getElementById('modal-error');

        let currentStatus = null;
        let frameLoaded = false;

        function setError(el, msg) {
          if (!msg) {
            el.textContent = '';
            el.classList.remove('visible');
          } else {
            el.textContent = msg;
            el.classList.add('visible');
          }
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
          if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
          return data;
        }

        function showApp() {
          authView.classList.add('hidden');
          appShell.classList.add('visible');
          accountBtn.classList.add('visible');
          if (!frameLoaded) {
            frameLoaded = true;
            appFrame.src = '/app';
          }
        }

        function showAuth(status) {
          appShell.classList.remove('visible');
          accountBtn.classList.remove('visible');
          authView.classList.remove('hidden');
          setError(authError, '');
          authBody.innerHTML = '';

          if (status.needsSetup) {
            authSubtitle.textContent = 'First-time setup. Enroll a passkey in Bitwarden or your device to lock this server.';
            const form = document.createElement('form');
            form.innerHTML =
              '<label for="setup-token">One-time setup token</label>' +
              '<input id="setup-token" type="password" autocomplete="off" required placeholder="From server startup log" />' +
              '<label for="passkey-label">Passkey label</label>' +
              '<input id="passkey-label" type="text" value="Bitwarden" maxlength="80" />' +
              '<button class="primary" type="submit">Create passkey &amp; sign in</button>';
            form.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const btn = form.querySelector('button');
              btn.disabled = true;
              setError(authError, '');
              try {
                const setupToken = document.getElementById('setup-token').value.trim();
                const label = document.getElementById('passkey-label').value.trim() || 'Passkey';
                const { challengeId, options } = await apiJson('/auth/register/options', {
                  method: 'POST',
                  body: JSON.stringify({ setupToken, label }),
                });
                const cred = await navigator.credentials.create({ publicKey: toCreationOptions(options) });
                if (!cred) throw new Error('Passkey creation was cancelled.');
                await apiJson('/auth/register/verify', {
                  method: 'POST',
                  body: JSON.stringify({ challengeId, label, response: serializeCredential(cred) }),
                });
                await refresh();
              } catch (err) {
                setError(authError, err.message || 'Could not create passkey.');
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
              setError(authError, '');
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
                setError(authError, err.message || 'Passkey sign-in failed.');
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
          for (const pk of passkeys) {
            const row = document.createElement('div');
            row.className = 'passkey-row';
            const info = document.createElement('div');
            const title = document.createElement('div');
            title.textContent = pk.label;
            const meta = document.createElement('div');
            meta.className = 'passkey-meta';
            meta.textContent = pk.lastUsedAt
              ? 'Last used ' + new Date(pk.lastUsedAt).toLocaleDateString()
              : 'Added ' + new Date(pk.createdAt).toLocaleDateString();
            info.append(title, meta);
            row.appendChild(info);
            if (passkeys.length > 1) {
              const del = document.createElement('button');
              del.className = 'passkey-del';
              del.type = 'button';
              del.textContent = 'Remove';
              del.addEventListener('click', async () => {
                setError(modalError, '');
                try {
                  await apiJson('/auth/passkeys/' + encodeURIComponent(pk.credentialId), { method: 'DELETE' });
                  await refresh();
                  renderPasskeyList(currentStatus.passkeys);
                } catch (err) {
                  setError(modalError, err.message || 'Failed to remove passkey.');
                }
              });
              row.appendChild(del);
            }
            passkeyList.appendChild(row);
          }
        }

        async function refresh() {
          try {
            currentStatus = await apiJson('/auth/status');
            if (currentStatus.authenticated) {
              showApp();
            } else {
              frameLoaded = false;
              appFrame.src = 'about:blank';
              showAuth(currentStatus);
            }
          } catch (err) {
            authSubtitle.textContent = 'Unable to connect to server.';
            setError(authError, err.message || 'Connection error.');
          }
        }

        // Minimal MCP Apps postMessage host shim for the dashboard iframe.
        window.addEventListener('message', async (event) => {
          if (event.source !== appFrame.contentWindow) return;
          const msg = event.data;
          if (!msg || typeof msg !== 'object' || msg.id === undefined || !msg.method) return;
          try {
            let result = {};
            if (msg.method === 'ui/initialize') {
              result = {
                protocolVersion: msg.params && msg.params.protocolVersion,
                hostInfo: { name: 'personal-finance-pwa', version: '${APP_VERSION}' },
                hostCapabilities: {},
                hostContext: { theme: currentTheme() },
              };
            } else if (msg.method === 'tools/call') {
              const res = await fetch('/api/tool', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(msg.params || {}),
              });
              if (res.status === 401) {
                await refresh();
                return;
              }
              result = await res.json();
            }
            event.source.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
          } catch (err) {
            event.source.postMessage({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32000, message: err.message || 'Tool call failed' },
            }, '*');
          }
        });

        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
          if (appFrame.contentWindow && frameLoaded) {
            appFrame.contentWindow.postMessage({
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { theme: currentTheme() },
            }, '*');
          }
        });

        accountBtn.addEventListener('click', () => {
          setError(modalError, '');
          renderPasskeyList(currentStatus && currentStatus.passkeys);
          accountModal.classList.add('visible');
        });
        closeModalBtn.addEventListener('click', () => accountModal.classList.remove('visible'));
        accountModal.addEventListener('click', (ev) => {
          if (ev.target === accountModal) accountModal.classList.remove('visible');
        });
        addPasskeyBtn.addEventListener('click', async () => {
          addPasskeyBtn.disabled = true;
          setError(modalError, '');
          try {
            const label = newPasskeyLabel.value.trim() || 'Passkey';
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
            newPasskeyLabel.value = '';
            await refresh();
            renderPasskeyList(currentStatus.passkeys);
          } catch (err) {
            setError(modalError, err.message || 'Could not add passkey.');
          } finally {
            addPasskeyBtn.disabled = false;
          }
        });
        logoutBtn.addEventListener('click', async () => {
          await apiJson('/auth/logout', { method: 'POST', body: JSON.stringify({}) });
          accountModal.classList.remove('visible');
          await refresh();
        });
        logoutAllBtn.addEventListener('click', async () => {
          await apiJson('/auth/logout', { method: 'POST', body: JSON.stringify({ all: true }) });
          accountModal.classList.remove('visible');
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
  const mcpToken = options.mcpToken ?? (process.env.PF_MCP_TOKEN?.trim() || '');
  const assetsDir = resolveAssetsDir(options.appHtmlPath, options.assetsDir);

  const defaultAuth = resolveWebAuthConfig(host, port);
  const mergedAuth: WebAuthConfig = {
    rpId: options.authConfig?.rpId ?? defaultAuth.rpId,
    origin: options.authConfig?.origin ?? defaultAuth.origin,
    sessionDays: options.authConfig?.sessionDays ?? defaultAuth.sessionDays,
    sessionSecret: options.authConfig?.sessionSecret ?? defaultAuth.sessionSecret,
    bootstrapToken: options.authConfig?.bootstrapToken ?? defaultAuth.bootstrapToken,
  };
  const webAuth = new WebAuthManager(options.store, mergedAuth, options.logStartup);

  // One internal MCP Client ↔ McpServer pair for the session-authenticated `/api/tool` bridge.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const internalServer = options.createMcpServer();
  const internalClient = new Client({ name: 'personal-finance-pwa', version: APP_VERSION });
  await Promise.all([internalServer.connect(serverTransport), internalClient.connect(clientTransport)]);

  const manifestJson = JSON.stringify(buildManifest(), null, 2);
  const pwaHostHtml = buildPwaHostHtml();

  const staticAssets: Record<string, { file: string; contentType: string }> = {
    '/icon.svg': { file: 'logo.svg', contentType: 'image/svg+xml; charset=utf-8' },
    '/apple-touch-icon.png': { file: 'apple-touch-icon.png', contentType: 'image/png' },
    '/icon-512.png': { file: 'icon-512.png', contentType: 'image/png' },
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', webAuth.origin);
      const pathname = url.pathname;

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
        sendText(res, 200, pwaHostHtml, 'text/html; charset=utf-8', 'no-store');
        return;
      }

      if (method === 'GET' && pathname === '/app') {
        if (!webAuth.checkSession(req, res)) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        if (!fs.existsSync(options.appHtmlPath)) {
          sendJson(res, 500, { error: 'UI bundle not found. Run npm run build.' });
          return;
        }
        sendText(res, 200, fs.readFileSync(options.appHtmlPath, 'utf8'), 'text/html; charset=utf-8', 'no-store');
        return;
      }

      // ---------------------------------------------------------------------
      // Passkey Authentication Routes
      // ---------------------------------------------------------------------

      if (method === 'GET' && pathname === '/auth/status') {
        sendJson(res, 200, webAuth.getStatus(req, res));
        return;
      }

      if (pathname.startsWith('/auth/') && (method === 'POST' || method === 'DELETE')) {
        if (!webAuth.isOriginAllowed(req)) {
          sendJson(res, 403, { error: 'Forbidden origin.' });
          return;
        }
      }

      if (method === 'POST' && pathname === '/auth/register/options') {
        const body = await readJsonBody<{ setupToken?: string; label?: string }>(req, MAX_AUTH_BODY_BYTES);
        const gate = webAuth.canRegister(req, body.setupToken);
        if (!gate.ok) {
          sendJson(res, gate.status, { error: gate.error });
          return;
        }
        const started = await webAuth.beginRegistration(body.label);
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
        const verified = await webAuth.finishRegistration(body.challengeId, body.response, body.label);
        if (!verified.ok) {
          sendJson(res, verified.status, { error: verified.error });
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, credentialId: verified.credentialId, label: verified.label },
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
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': verified.setCookie });
        return;
      }

      if (method === 'POST' && pathname === '/auth/logout') {
        const body = await readJsonBody<{ all?: boolean }>(req, MAX_AUTH_BODY_BYTES);
        if (body.all && webAuth.checkSession(req)) {
          webAuth.bumpSessionEpoch();
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': webAuth.formatClearSessionCookie() });
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/auth/passkeys/')) {
        if (!webAuth.checkSession(req, res)) {
          sendJson(res, 401, { error: 'Authentication required.' });
          return;
        }
        const id = decodeURIComponent(pathname.slice('/auth/passkeys/'.length));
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
          sendJson(res, 403, { error: 'Forbidden origin.' });
          return;
        }
        if (!webAuth.checkSession(req, res)) {
          sendJson(res, 401, { error: 'Authentication required.' });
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
        const result = await internalClient.callTool({
          name: body.name,
          arguments: body.arguments && typeof body.arguments === 'object' ? body.arguments : {},
        });
        sendJson(res, 200, result);
        return;
      }

      // ---------------------------------------------------------------------
      // Stateless Streamable HTTP MCP Endpoint (`/mcp`)
      // ---------------------------------------------------------------------

      if (pathname === '/mcp') {
        if (!mcpToken) {
          sendJson(res, 503, { error: 'MCP HTTP endpoint disabled: PF_MCP_TOKEN is not configured.' });
          return;
        }
        const bearer = extractBearerToken(req);
        if (!bearer || !constantTimeEqual(bearer, mcpToken)) {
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
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const mcpServer = options.createMcpServer();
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
      const msg = (err as Error).message || 'Internal server error';
      if (!res.headersSent) {
        sendJson(res, err instanceof SyntaxError ? 400 : 500, { error: msg });
      } else {
        res.end();
      }
    }
  });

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
