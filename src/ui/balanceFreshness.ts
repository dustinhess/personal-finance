/**
 * Balance-freshness formatting and stale-balance detection for accounts.
 *
 * Distinguishes between when the app last polled SimpleFIN Bridge (`lastSyncedAt`)
 * and when the upstream bank actually reported a new balance (`acc.updatedAt`,
 * populated from SimpleFIN's `balance-date`).
 */

import type { ProviderKind } from '../server/types.js';

import { accountFreshness } from '../accountFreshness.js';

/** Minimum lag (in hours) between `lastSyncedAt` and `balance-date` before flagging cached data. */
export const CACHED_SYNC_LAG_HOURS = 4;

export interface CachedSyncNotice {
  /** ISO timestamp of the newest live SimpleFIN account `balance-date`. */
  latestBankUpdateAt: string;
  /** Formatted date/time of `latestBankUpdateAt`, e.g. "Dec 15, 3:15 PM". */
  bankUpdateLabel: string;
  /** Compact label for inline headers, e.g. "Bank data: Dec 15, 3:15 PM". */
  shortLabel: string;
  /** Full user-facing explanation of cached SimpleFIN Bridge data. */
  note: string;
}

/**
 * Detects when SimpleFIN Bridge was polled recently (`lastSyncedAt`), but all
 * live, non-excluded SimpleFIN accounts still report an older `balance-date`
 * (`updatedAt`) lagging by at least `CACHED_SYNC_LAG_HOURS`.
 */
export function getCachedSyncNotice(
  lastSyncedAt: string | null | undefined,
  accounts: ReadonlyArray<{
    updatedAt?: string | null;
    provider?: ProviderKind;
    isDemo?: boolean;
    isExcludedDuplicate?: boolean;
  }>,
): CachedSyncNotice | null {
  if (!lastSyncedAt) return null;
  const syncMs = Date.parse(lastSyncedAt);
  if (!Number.isFinite(syncMs)) return null;

  let latestBankMs = -Infinity;
  let latestBankUpdateAt: string | null = null;
  for (const acc of accounts) {
    if (acc.isDemo || acc.provider !== 'simplefin' || acc.isExcludedDuplicate) continue;
    if (!acc.updatedAt) continue;
    const ms = Date.parse(acc.updatedAt);
    if (!Number.isFinite(ms)) continue;
    if (ms > latestBankMs) {
      latestBankMs = ms;
      latestBankUpdateAt = acc.updatedAt;
    }
  }

  if (!latestBankUpdateAt || !Number.isFinite(latestBankMs)) return null;
  if ((syncMs - latestBankMs) / 3_600_000 < CACHED_SYNC_LAG_HOURS) return null;

  const bankUpdateLabel =
    getBalanceFreshness(latestBankUpdateAt, { provider: 'simplefin' })?.dateTimeLabel ??
    new Date(latestBankMs).toLocaleString();

  return {
    latestBankUpdateAt,
    bankUpdateLabel,
    shortLabel: `Bank data: ${bankUpdateLabel}`,
    note: `SimpleFIN Bridge returned cached bank data from ${bankUpdateLabel}. Upstream banks typically refresh every ~24h; check beta-bridge.simplefin.org if it stays stale.`,
  };
}

export interface BalanceFreshness {
  /** Compact relative age string, e.g. "<1h ago", "15h ago", "2d ago". */
  ageLabel: string;
  /** Compact date/time without prefix, e.g. "Today, 12:16 AM" or "Dec 12, 7:38 AM". */
  dateTimeLabel: string;
  /** Compact human-readable date/time label, e.g. "As of today, 12:16 AM" or "As of Dec 12, 7:38 AM". */
  shortLabel: string;
  /** True when the live account exceeds its provider’s freshness threshold. */
  isStale: boolean;
  /** Detailed tooltip explaining the bank balance-date and any staleness. */
  tooltip: string;
}

/**
 * Keep the balance date separate from the age of the latest manual activity.
 */
export function getBalanceFreshness(
  updatedAt: string | null | undefined,
  options?: { isDemo?: boolean; provider?: ProviderKind; lastManualActivityAt?: string },
): BalanceFreshness | null {
  if (!updatedAt) return null;
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return null;

  const d = new Date(ms);
  const ageMs = Math.max(0, Date.now() - ms);
  const { ageHours, latestMs, isStale } = accountFreshness(ms, options);

  const ageLabel =
    ageHours < 1
      ? '<1h ago'
      : ageHours < 24
        ? `${Math.floor(ageHours)}h ago`
        : `${Math.floor(ageHours / 24)}d ago`;

  let shortLabel: string;
  let dateTimeLabel: string;
  if (ageMs < 60_000) {
    shortLabel = 'As of just now';
    dateTimeLabel = 'Just now';
  } else {
    const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      shortLabel = `As of today, ${timeStr}`;
      dateTimeLabel = `Today, ${timeStr}`;
    } else {
      const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
      shortLabel = `As of ${dateStr}, ${timeStr}`;
      dateTimeLabel = `${dateStr}, ${timeStr}`;
    }
  }

  if (options?.provider === 'manual' && !options.isDemo) {
    const tooltip = `Balance as of ${d.toLocaleString()}. Last import or balance update: ${new Date(latestMs).toLocaleString()} (${ageLabel}).`
      + (isStale ? ' Import a statement or update the balance.' : '');
    return { ageLabel, dateTimeLabel, shortLabel, isStale, tooltip };
  }
  const fullTs = d.toLocaleString();
  const balanceSource = options?.provider === 'manual' ? 'Saved balance' :
    options?.provider === 'demo' ? 'Demo balance' : 'Bank balance';
  const tooltip = isStale
    ? options?.provider === 'demo'
      ? `${balanceSource} as of ${fullTs} (${ageLabel}).`
      : `Bank balance as of ${fullTs} (${ageLabel}) — SimpleFIN Bridge hasn't received a newer balance from this bank yet. Check SimpleFIN Bridge if this persists.`
    : `${balanceSource} as of ${fullTs} (${ageLabel})`;

  return { ageLabel, dateTimeLabel, shortLabel, isStale, tooltip };
}

/**
 * Formats a `YYYY-MM-DD` transaction date into a concise label ("Today",
 * "Yesterday", or "Dec 10").
 */
export function formatTxnDateShort(isoDate: string | null | undefined): string | null {
  if (!isoDate) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return null;
  const now = new Date();
  const target = new Date(y, m - 1, d);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((today.getTime() - target.getTime()) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (y === now.getFullYear()) {
    return target.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  return target.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
