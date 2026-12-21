import type { FinanceAccount } from './server/types.js';

type Source = Partial<Pick<FinanceAccount, 'provider' | 'isDemo' | 'lastManualActivityAt'>>;

export function accountFreshness(balanceMs: number, source?: Source) {
  const manual = source?.provider === 'manual';
  const activityMs = manual ? Date.parse(source.lastManualActivityAt ?? '') : NaN;
  const latestMs = Number.isFinite(activityMs) ? Math.max(balanceMs, activityMs) : balanceMs;
  const ageHours = Math.max(0, Date.now() - latestMs) / 3_600_000;
  const isStale = !source?.isDemo && (manual
    ? ageHours > 60 * 24
    : source?.provider === 'simplefin' && ageHours > 72);
  return { latestMs, ageHours, isStale };
}
