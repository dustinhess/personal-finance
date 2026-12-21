import type { DashboardPayload, NetWorthHistoryPoint, SpendingPeriod } from '../server/types.js';

export function householdRunway({ summary, householdCashFlow }: DashboardPayload): number | null {
  if (summary.liquidCash <= 0 || householdCashFlow.totalSpending <= 0 || householdCashFlow.periodDays <= 0) return null;
  return summary.liquidCash / (householdCashFlow.totalSpending * 30 / householdCashFlow.periodDays);
}

export function needsDashboardRefresh(next: DashboardPayload, selection: {
  period?: SpendingPeriod;
  days: number;
  accountId: string;
  start: string;
  end: string;
  windowDays: number | null;
}): boolean {
  const { period, days, accountId, start, end, windowDays } = selection;
  const custom = Boolean(start && end);
  return (period ? next.spendingPeriod !== period : next.periodDays !== days) ||
    (next.spendingStartDate ?? '') !== (custom ? start : '') ||
    (next.spendingEndDate ?? '') !== (custom ? end : '') ||
    (next.spendingAccountId ?? 'all') !== accountId ||
    (windowDays !== null && (next.safeToPay.windowMode !== 'fixed' || next.safeToPay.windowDays !== windowDays));
}

export function netWorthPoints(data: NetWorthHistoryPoint[], period: 'all' | '30d' | '90d' | 'ytd' | '1y', now = new Date()) {
  const start = period === 'ytd' ? new Date(now.getFullYear(), 0, 1)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate() - (period === '30d' ? 30 : period === '90d' ? 90 : 365));
  const cutoff = period === 'all' ? '' : [
    start.getFullYear(), String(start.getMonth() + 1).padStart(2, '0'), String(start.getDate()).padStart(2, '0'),
  ].join('-');
  return data.filter(p => Number.isFinite(p.netWorth) && p.date >= cutoff);
}
