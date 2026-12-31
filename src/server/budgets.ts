/**
 * Smarter budgets: rollover, annual budgets and 12-month history.
 *
 * Pure computation, kept out of store.ts. The store supplies the stored budget rows and a
 * function that returns per-category net spending for one calendar month; everything else
 * (carry-over, year-to-date pacing, history) is derived here.
 *
 * Semantics:
 * - Monthly budget, no rollover: unchanged from before (month-to-date vs. the monthly limit).
 * - Monthly budget with rollover: each month from `rolloverSince` up to last month carries
 *   (limit - spent) into the current month, so leftovers add to this month's limit and
 *   overspending reduces it. The current limit is used for every past month (no limit history).
 * - Annual budget: calendar year-to-date spending vs. the annual limit, paced by day of year,
 *   with a hint of how much is left per remaining month (this month included).
 */
import type { BudgetHistoryMonth, BudgetPeriod, CategoryBudget } from './types.js';

export interface StoredBudgetRow {
  category: string;
  monthly_limit: number;
  period: string | null;
  annual_limit: number | null;
  rollover: number | null;
  rollover_since: string | null;
}

/** Per-category net spending for a month key (YYYY-MM). */
export type MonthSpendFn = (monthKey: string, isCurrentMonth: boolean) => Map<string, number>;

export const BUDGET_HISTORY_MONTHS = 12;
/** Oldest month a rollover may start from, counted back from the current month. */
export const MAX_ROLLOVER_MONTHS = 24;

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isMonthKey(value: unknown): value is string {
  return typeof value === 'string' && MONTH_KEY_RE.test(value);
}

function round2(n: number): number {
  const rounded = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function monthKeyOf(d: Date): string {
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** Month key shifted by `delta` months (negative = earlier). */
export function shiftMonth(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split('-').map(Number);
  // setFullYear, unlike the Date constructor, does not read years 0-99 as 1900-1999.
  const d = new Date(2000, 0, 1);
  d.setFullYear(y, m - 1 + delta, 1);
  return monthKeyOf(d);
}

/** First and last calendar day (YYYY-MM-DD) of a month key. */
export function monthBounds(monthKey: string): { startDate: string; endDate: string } {
  const [y, m] = monthKey.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return { startDate: `${monthKey}-01`, endDate: `${monthKey}-${String(last).padStart(2, '0')}` };
}

function monthsBetween(fromKey: string, toKey: string): number {
  const [fy, fm] = fromKey.split('-').map(Number);
  const [ty, tm] = toKey.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/** Clamps a stored rollover start month into [current - MAX_ROLLOVER_MONTHS, current]. */
export function clampRolloverSince(since: string | null, currentKey: string): string {
  const earliest = shiftMonth(currentKey, -MAX_ROLLOVER_MONTHS);
  if (!isMonthKey(since)) return currentKey;
  if (since > currentKey) return currentKey;
  if (since < earliest) return earliest;
  return since;
}

export function computeBudgets(
  rows: StoredBudgetRow[],
  spendForMonth: MonthSpendFn,
  getColor: (category: string) => string,
  now: Date = new Date(),
): CategoryBudget[] {
  if (rows.length === 0) return [];

  const currentKey = monthKeyOf(now);
  const yearStartKey = `${now.getFullYear()}-01`;

  // Months we need spending for: 12 completed months of history, the year so far, and the
  // earliest rollover start, through the current month.
  let earliestKey = shiftMonth(currentKey, -BUDGET_HISTORY_MONTHS);
  if (yearStartKey < earliestKey) earliestKey = yearStartKey;
  for (const r of rows) {
    if (r.rollover && r.period !== 'annual') {
      const since = clampRolloverSince(r.rollover_since, currentKey);
      if (since < earliestKey) earliestKey = since;
    }
  }

  const spendByMonth = new Map<string, Map<string, number>>();
  for (let k = earliestKey; k <= currentKey; k = shiftMonth(k, 1)) {
    spendByMonth.set(k, spendForMonth(k, k === currentKey));
  }
  const netSpent = (monthKey: string, category: string) => spendByMonth.get(monthKey)?.get(category) ?? 0;
  const spent = (monthKey: string, category: string) => Math.max(0, netSpent(monthKey, category));

  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const monthPacingPct = round2((now.getDate() / Math.max(1, daysInMonth)) * 100);
  const yearStart = new Date(now.getFullYear(), 0, 1);
  const daysInYear = Math.round((new Date(now.getFullYear() + 1, 0, 1).getTime() - yearStart.getTime()) / 86_400_000);
  // Local midnights can differ by an extra or missing hour across DST.
  const dayOfYear = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - yearStart.getTime()) / 86_400_000) + 1;
  const yearPacingPct = round2((dayOfYear / Math.max(1, daysInYear)) * 100);

  return rows.map((r) => {
    const period: BudgetPeriod = r.period === 'annual' ? 'annual' : 'monthly';
    const annualLimit =
      period === 'annual' ? round2(r.annual_limit && r.annual_limit > 0 ? r.annual_limit : r.monthly_limit * 12) : null;
    const monthlyLimit = period === 'annual' ? round2((annualLimit ?? 0) / 12) : round2(r.monthly_limit);
    const spentThisMonth = round2(spent(currentKey, r.category));

    const rollover = period === 'monthly' && Boolean(r.rollover);
    const rolloverSince = rollover ? clampRolloverSince(r.rollover_since, currentKey) : null;

    const history: BudgetHistoryMonth[] = [];
    const historyStart = shiftMonth(currentKey, -BUDGET_HISTORY_MONTHS);
    const firstMonth = rolloverSince && rolloverSince < historyStart ? rolloverSince : historyStart;
    let carryIn = 0;
    for (let key = firstMonth; key < currentKey; key = shiftMonth(key, 1)) {
      const carriesForward = rolloverSince !== null && key >= rolloverSince;
      const amount = round2(carriesForward ? netSpent(key, r.category) : spent(key, r.category));
      const limit = round2(monthlyLimit + carryIn);
      if (key >= historyStart) {
        history.push({ month: key, spent: amount, limit, overBudget: amount > limit + 0.005 });
      }
      if (carriesForward) carryIn = round2(limit - amount);
    }
    const monthsWithData = history.filter(h => h.spent !== 0).length;
    const avgMonthlySpend = round2(history.reduce((sum, h) => sum + h.spent, 0) / BUDGET_HISTORY_MONTHS);

    let periodLimit: number;
    let periodSpent: number;
    let pacingPct: number;
    let monthlyAllowance: number | null = null;

    if (period === 'annual') {
      let ytd = 0;
      let beforeThisMonth = 0;
      for (let k = yearStartKey; k <= currentKey; k = shiftMonth(k, 1)) {
        // A later refund can offset a purchase earlier in this budget year.
        const s = netSpent(k, r.category);
        ytd += s;
        if (k < currentKey) beforeThisMonth += s;
      }
      periodLimit = annualLimit ?? 0;
      periodSpent = round2(Math.max(0, ytd));
      pacingPct = yearPacingPct;
      const monthsLeft = 12 - now.getMonth();
      monthlyAllowance = round2(Math.max(0, periodLimit - Math.max(0, beforeThisMonth)) / Math.max(1, monthsLeft));
    } else {
      periodLimit = round2(monthlyLimit + carryIn);
      // A refund-only month restores available funds now and carries them into the next month.
      periodSpent = rollover ? round2(netSpent(currentKey, r.category)) : spentThisMonth;
      pacingPct = monthPacingPct;
    }

    const remaining = round2(periodLimit - periodSpent);
    const pctUsed =
      periodLimit > 0 ? round2((periodSpent / periodLimit) * 100) : periodSpent > 0 ? 100 : 0;

    return {
      category: r.category,
      monthlyLimit,
      spentThisMonth,
      remaining,
      pctUsed,
      pacingPct,
      overBudget: periodSpent > periodLimit + 0.005 || (periodLimit <= 0 && periodSpent > 0),
      color: getColor(r.category),
      period,
      annualLimit,
      rollover,
      rolloverSince,
      rolloverMonths: rolloverSince ? monthsBetween(rolloverSince, currentKey) : 0,
      carryIn,
      periodLimit,
      periodSpent,
      monthlyAllowance,
      history,
      avgMonthlySpend,
      historyMonthsWithSpend: monthsWithData,
    };
  });
}
