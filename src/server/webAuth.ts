/**
 * Bitwarden-compatible WebAuthn passkey authentication and signed session cookies
 * for the containerized Personal Finance HTTP/PWA server.
 *
 * Security model:
 * - First-run registration: when zero passkeys exist, registration requires the
 *   one-time bootstrap token (`PF_BOOTSTRAP_TOKEN` or a random token logged once
 *   on startup to stderr).
 * - Locked afterward: once at least one passkey is registered, public
 *   registration closes permanently. Additional passkeys can only be added from
 *   an already-authenticated session.
 * - Bitwarden compatibility: uses discoverable credentials with
 *   `authenticatorAttachment` left unset so Bitwarden (iOS AutoFill and browser
 *   extension) and other synced passkey managers handle enrollment cleanly.
 * - Sessions: HMAC-SHA256 signed `HttpOnly; SameSite=Lax` cookies (`Secure`
 *   when `origin` uses `https://`) with rolling refresh and server-side epoch
 *   revocation.
 */

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FinanceStore } from './store.js';

const SESSION_COOKIE_NAME = 'pf_session';
const SESSION_SECRET_SETTING = 'web_session_secret';
const SESSION_EPOCH_SETTING = 'web_session_epoch';
const CHALLENGE_TTL_MS = 5 * 60_000;
const ROLLING_REFRESH_AFTER_MS = 24 * 60 * 60_000;
const OWNER_USER_ID = new TextEncoder().encode('personal-finance-owner');

export interface WebAuthConfig {
  rpId: string;
  origin: string;
  sessionDays: number;
  sessionSecret?: string;
  bootstrapToken?: string;
}

interface PendingChallenge {
  challenge: string;
  kind: 'registration' | 'authentication';
  label?: string;
  expiresAt: number;
}

interface SessionPayload {
  iat: number;
  exp: number;
  v: number;
}

export interface PasskeySummary {
  credentialId: string;
  label: string;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export interface WebAuthStatus {
  authenticated: boolean;
  needsSetup: boolean;
  hasPasskeys: boolean;
  rpId: string;
  passkeys?: PasskeySummary[];
}

export function resolveWebAuthConfig(host: string, port: number): WebAuthConfig {
  const originEnv = process.env.PF_ORIGIN?.trim();
  const normalizedHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  const origin = originEnv ? originEnv.replace(/\/+$/, '') : `http://${normalizedHost}:${port}`;

  let rpId = process.env.PF_RP_ID?.trim();
  if (!rpId) {
    try {
      rpId = new URL(origin).hostname;
    } catch {
      rpId = 'localhost';
    }
  }

  const daysRaw = Number(process.env.PF_SESSION_DAYS);
  const sessionDays = Number.isFinite(daysRaw) && daysRaw >= 1 && daysRaw <= 365 ? Math.floor(daysRaw) : 90;

  return {
    rpId,
    origin,
    sessionDays,
    sessionSecret: process.env.PF_SESSION_SECRET?.trim() || undefined,
    bootstrapToken: process.env.PF_BOOTSTRAP_TOKEN?.trim() || undefined,
  };
}

/** Constant-time string equality check that handles differing byte lengths safely. */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Still run timingSafeEqual on equal-length dummy buffers to avoid short-circuiting.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

export class WebAuthManager {
  public rpId: string;
  public origin: string;
  public readonly sessionTtlMs: number;
  public secureCookie: boolean;
  private readonly store: FinanceStore;
  private readonly sessionSecret: Buffer;
  private readonly bootstrapToken: string | null;
  private readonly challenges = new Map<string, PendingChallenge>();

  constructor(store: FinanceStore, config: WebAuthConfig, logStartup?: (message: string) => void) {
    this.store = store;
    this.rpId = config.rpId;
    this.origin = config.origin.replace(/\/+$/, '');
    this.sessionTtlMs = config.sessionDays * 86_400_000;
    this.secureCookie = this.origin.startsWith('https://');
    this.sessionSecret = this.loadSessionSecret(config.sessionSecret);

    if (this.store.listWebAuthnCredentials().length === 0) {
      this.bootstrapToken = config.bootstrapToken || crypto.randomBytes(24).toString('hex');
      if (!config.bootstrapToken) {
        const msg =
          `[personal-finance] No passkeys registered yet. One-time setup token: ${this.bootstrapToken}\n` +
          `[personal-finance] Open ${this.origin} to enroll your first passkey. Registration locks automatically afterward.`;
        (logStartup ?? console.error)(msg);
      }
    } else {
      this.bootstrapToken = null;
    }
  }

  private loadSessionSecret(envSecret?: string): Buffer {
    if (envSecret && envSecret.length >= 16) {
      if (/^[0-9a-fA-F]{64}$/.test(envSecret)) return Buffer.from(envSecret, 'hex');
      return crypto.createHash('sha256').update(envSecret).digest();
    }
    const existing = this.store.getSetting(SESSION_SECRET_SETTING);
    if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) {
      return Buffer.from(existing, 'hex');
    }
    const fresh = crypto.randomBytes(32).toString('hex');
    this.store.setSetting(SESSION_SECRET_SETTING, fresh);
    return Buffer.from(fresh, 'hex');
  }

  private getSessionEpoch(): number {
    const raw = Number(this.store.getSetting(SESSION_EPOCH_SETTING));
    return Number.isInteger(raw) && raw >= 0 ? raw : 0;
  }

  public bumpSessionEpoch(): void {
    this.store.setSetting(SESSION_EPOCH_SETTING, String(this.getSessionEpoch() + 1));
  }

  public hasPasskeys(): boolean {
    return this.store.listWebAuthnCredentials().length > 0;
  }

  public isOriginAllowed(req: IncomingMessage): boolean {
    const originHeader = req.headers.origin;
    if (!originHeader || typeof originHeader !== 'string') return false;
    return originHeader.replace(/\/+$/, '') === this.origin;
  }

  public signSessionCookie(now = Date.now()): string {
    const payload: SessionPayload = {
      iat: now,
      exp: now + this.sessionTtlMs,
      v: this.getSessionEpoch(),
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  public formatSessionSetCookie(token: string): string {
    const maxAge = Math.floor(this.sessionTtlMs / 1000);
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
    if (this.secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  public formatClearSessionCookie(): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (this.secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  public verifySessionToken(token: string | undefined, now = Date.now()): SessionPayload | null {
    if (!token) return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto.createHmac('sha256', this.sessionSecret).update(encoded).digest('base64url');
    if (!constantTimeEqual(sig, expectedSig)) return null;

    let payload: SessionPayload;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    } catch {
      return null;
    }
    if (
      !payload ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      typeof payload.v !== 'number'
    ) {
      return null;
    }
    if (payload.exp <= now) return null;
    if (payload.v !== this.getSessionEpoch()) return null;
    return payload;
  }

  /**
   * Returns whether the request carries a valid session cookie and performs a
   * rolling refresh if the cookie is older than 24 hours.
   */
  public checkSession(req: IncomingMessage, res?: ServerResponse): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const payload = this.verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    if (!payload) return false;
    if (res && !res.headersSent && Date.now() - payload.iat >= ROLLING_REFRESH_AFTER_MS) {
      res.setHeader('Set-Cookie', this.formatSessionSetCookie(this.signSessionCookie()));
    }
    return true;
  }

  public getStatus(req: IncomingMessage, res?: ServerResponse): WebAuthStatus {
    const authenticated = this.checkSession(req, res);
    const creds = this.store.listWebAuthnCredentials();
    const hasPasskeys = creds.length > 0;
    const status: WebAuthStatus = {
      authenticated,
      needsSetup: !hasPasskeys,
      hasPasskeys,
      rpId: this.rpId,
    };
    if (authenticated) {
      status.passkeys = creds.map((c) => ({
        credentialId: c.credentialId,
        label: c.label,
        transports: c.transports,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      }));
    }
    return status;
  }

  public validateBootstrapToken(token: string | undefined): boolean {
    if (!this.bootstrapToken || !token || typeof token !== 'string') return false;
    return constantTimeEqual(token.trim(), this.bootstrapToken);
  }

  private pruneChallenges(now = Date.now()): void {
    for (const [id, entry] of this.challenges) {
      if (entry.expiresAt <= now) this.challenges.delete(id);
    }
  }

  private saveChallenge(kind: 'registration' | 'authentication', challenge: string, label?: string): string {
    this.pruneChallenges();
    const id = crypto.randomBytes(16).toString('base64url');
    this.challenges.set(id, {
      challenge,
      kind,
      label,
      expiresAt: Date.now() + CHALLENGE_TTL_MS,
    });
    return id;
  }

  private consumeChallenge(id: string | undefined, kind: 'registration' | 'authentication'): PendingChallenge | null {
    this.pruneChallenges();
    if (!id || typeof id !== 'string') return null;
    const entry = this.challenges.get(id);
    if (!entry || entry.kind !== kind) return null;
    this.challenges.delete(id);
    return entry;
  }

  /**
   * Authorizes a registration request:
   * - If zero passkeys exist, requires the one-time setup token.
   * - If at least one passkey exists, requires an authenticated session.
   */
  public canRegister(req: IncomingMessage, setupToken?: string): { ok: true } | { ok: false; status: number; error: string } {
    if (!this.hasPasskeys()) {
      if (!this.validateBootstrapToken(setupToken)) {
        return { ok: false, status: 403, error: 'Invalid setup token. Check the server startup log for the one-time token.' };
      }
      return { ok: true };
    }
    if (this.checkSession(req)) return { ok: true };
    return { ok: false, status: 403, error: 'Passkey registration is locked. Sign in with an existing passkey to add another.' };
  }

  public async beginRegistration(label?: string) {
    const existing = this.store.listWebAuthnCredentials();
    const options = await generateRegistrationOptions({
      rpName: 'Personal Finance',
      rpID: this.rpId,
      userID: OWNER_USER_ID,
      userName: 'owner',
      userDisplayName: 'Personal Finance Owner',
      attestationType: 'none',
      excludeCredentials: existing.map((c) => ({
        id: c.credentialId,
        transports: c.transports as AuthenticatorTransport[],
      })),
      // Leave `authenticatorAttachment` unset so Bitwarden and other synced passkey
      // managers work seamlessly on both iOS AutoFill and desktop browsers.
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      },
    });
    const safeLabel = typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : 'Passkey';
    const challengeId = this.saveChallenge('registration', options.challenge, safeLabel);
    return { challengeId, options };
  }

  public async finishRegistration(challengeId: string | undefined, response: RegistrationResponseJSON, labelOverride?: string) {
    const pending = this.consumeChallenge(challengeId, 'registration');
    if (!pending) {
      return { ok: false as const, status: 400, error: 'Registration challenge expired or invalid. Please try again.' };
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: false,
      });
    } catch (err) {
      return { ok: false as const, status: 400, error: (err as Error).message || 'Passkey verification failed.' };
    }

    if (!verification.verified || !verification.registrationInfo) {
      return { ok: false as const, status: 400, error: 'Passkey verification failed.' };
    }

    const { credential } = verification.registrationInfo;
    const transports = credential.transports ?? response.response.transports ?? [];
    const label = (typeof labelOverride === 'string' && labelOverride.trim() ? labelOverride : pending.label) || 'Passkey';

    this.store.saveWebAuthnCredential({
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports,
      label,
    });

    const sessionToken = this.signSessionCookie();
    return {
      ok: true as const,
      credentialId: credential.id,
      label,
      setCookie: this.formatSessionSetCookie(sessionToken),
    };
  }

  public async beginAuthentication() {
    const creds = this.store.listWebAuthnCredentials();
    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      userVerification: 'preferred',
      allowCredentials: creds.map((c) => ({
        id: c.credentialId,
        transports: c.transports as AuthenticatorTransport[],
      })),
    });
    const challengeId = this.saveChallenge('authentication', options.challenge);
    return { challengeId, options };
  }

  public async finishAuthentication(challengeId: string | undefined, response: AuthenticationResponseJSON) {
    const pending = this.consumeChallenge(challengeId, 'authentication');
    if (!pending) {
      return { ok: false as const, status: 400, error: 'Sign-in challenge expired or invalid. Please try again.' };
    }

    const stored = this.store.getWebAuthnCredential(response.id);
    if (!stored) {
      return { ok: false as const, status: 401, error: 'Unrecognized passkey.' };
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: false,
        credential: {
          id: stored.credentialId,
          publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')),
          counter: stored.counter,
          transports: stored.transports as AuthenticatorTransport[],
        },
      });
    } catch (err) {
      return { ok: false as const, status: 401, error: (err as Error).message || 'Passkey sign-in failed.' };
    }

    if (!verification.verified) {
      return { ok: false as const, status: 401, error: 'Passkey sign-in failed.' };
    }

    this.store.updateWebAuthnCounter(stored.credentialId, verification.authenticationInfo.newCounter);
    const sessionToken = this.signSessionCookie();
    return {
      ok: true as const,
      setCookie: this.formatSessionSetCookie(sessionToken),
    };
  }

  public deletePasskey(credentialId: string): { ok: true } | { ok: false; status: number; error: string } {
    const creds = this.store.listWebAuthnCredentials();
    if (!creds.some((c) => c.credentialId === credentialId)) {
      return { ok: false, status: 404, error: 'Passkey not found.' };
    }
    if (creds.length <= 1) {
      return { ok: false, status: 400, error: 'Cannot delete the last remaining passkey.' };
    }
    this.store.deleteWebAuthnCredential(credentialId);
    return { ok: true };
  }
}
