/**
 * Bearer keys for `/mcp` that an owner creates in the app. A key is shown once,
 * stored only as a hash, and stops working the moment it is revoked.
 */
import crypto from 'node:crypto';
import type { FinanceStore, McpKeyMode } from './store.js';

export const MAX_MCP_KEYS = 20;
const KEY_PREFIX = 'pfk_';

export const hashMcpKey = (key: string): string => crypto.createHash('sha256').update(key).digest('hex');

export function createMcpKey(store: FinanceStore, label: unknown, mode: McpKeyMode, createdBy?: string, expiresDays = 0) {
  const keyId = crypto.randomBytes(12).toString('base64url');
  const key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  const safeLabel = (typeof label === 'string' && label.trim().slice(0, 80)) || 'AI client';
  const createdAt = new Date().toISOString();
  const expiresAt = expiresDays ? new Date(Date.parse(createdAt) + expiresDays * 86_400_000).toISOString() : null;
  store.createMcpKey({ keyId, tokenHash: hashMcpKey(key), label: safeLabel, mode, createdAt, createdBy, expiresAt });
  return { keyId, key, label: safeLabel, mode, createdAt, expiresAt };
}
