/**
 * Monthly review and year-end summary reports.
 *
 * Built entirely on FinanceStore's public read APIs so spending totals match the
 * Spending tab exactly (same transfer matching, refund netting, splits and exclusions).
 * Also renders each report as CSV or a printable standalone HTML page for export.
 */

import { csvCell } from '../csv.js';
import type { FinanceStore } from './store.js';
import type { DataMode, NetWorthHistoryPoint } from './types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ReportCashFlow {
  income: number;
  spending: number;
  net: number;
  savingsRatePct: number;
}

export interface ReportNetWorthChange {
  startDate: string | null;
  startValue: number | null;
  endDate: string | null;
  endValue: number | null;
  change: number | null;
  changePct: number | null;
}

export interface MonthlyCategoryRow {
  category: string;
  amount: number;
  previousMonth: number;
  sameMonthLastYear: number;
  changeVsPreviousMonth: number;
  changeVsLastYear: number;
  budget: number | null;
  budgetRemaining: number | null;
  overBudget: boolean;
}

export interface ReportSubscriptionItem {
  merchantName: string;
  category: string;
  cadence: string;
  amount: number;
  estimatedMonthly: number;
  date: string; // first charge (new) or last charge (ended)
}

export interface MonthlyReport {
  kind: 'monthly';
  month: string; // YYYY-MM
  label: string; // e.g. "November 2026"
  startDate: string;
  endDate: string;
  isPartial: boolean; // current month, still in progress
  generatedAt: string;
  currencyWarning?: string | null;
  cashFlow: ReportCashFlow;
  previousMonth: ReportCashFlow & { month: string };
  sameMonthLastYear: ReportCashFlow & { month: string };
  categories: MonthlyCategoryRow[];
  budgetTotals: { budgeted: number; spentInBudgeted: number; overCount: number } | null;
  topMerchants: Array<{ merchantName: string; category: string; amount: number; count: number }>;
  netWorth: ReportNetWorthChange;
  newSubscriptions: ReportSubscriptionItem[];
  endedSubscriptions: ReportSubscriptionItem[];
}

export interface YearMonthRow extends ReportCashFlow {
  month: string;
  label: string;
  netWorthEnd: number | null;
}

export interface YearTagTransaction {
  date: string;
  merchantName: string;
  category: string;
  accountName: string;
  amount: number;
  note: string | null;
}

export interface YearTagSummary {
  tag: string;
  count: number;
  outflow: number; // money spent (positive number)
  inflow: number; // money received (positive number)
  net: number; // signed sum (negative = net spending)
  transactions: YearTagTransaction[];
}

export interface YearEndReport {
  kind: 'year';
  year: number;
  startDate: string;
  endDate: string;
  isPartial: boolean;
  generatedAt: string;
  currencyWarning?: string | null;
  totals: ReportCashFlow;
  previousYearTotals: ReportCashFlow | null;
  months: YearMonthRow[];
  categories: Array<{ category: string; amount: number; sharePct: number; monthlyAverage: number }>;
  tags: YearTagSummary[];
  netWorth: ReportNetWorthChange;
}

export type FinanceReport = MonthlyReport | YearEndReport;

// ---------------------------------------------------------------------------
// Date helpers (local calendar dates, YYYY-MM-DD)
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function round2(n: number): number {
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function currentMonthKey(): string {
  return todayIso().slice(0, 7);
}

function parseMonth(month: string): { y: number; m: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new Error(`Invalid month "${month}" (expected YYYY-MM).`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (m < 1 || m > 12) throw new Error(`Invalid month "${month}".`);
  return { y, m };
}

function monthKey(y: number, m: number): string {
  // Normalizes overflow/underflow (m may be 0 or 13).
  const d = new Date(Date.UTC(y, m - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthBounds(month: string): { start: string; end: string } {
  const { y, m } = parseMonth(month);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, '0')}` };
}

function monthLabel(month: string): string {
  const { y, m } = parseMonth(month);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

// ---------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------

function cashFlowFor(store: FinanceStore, mode: DataMode, start: string, end: string) {
  const res = store.getCashFlowAndSpending(mode, { startDate: start, endDate: end });
  const cf: ReportCashFlow = {
    income: res.cashFlow.totalIncome,
    spending: res.cashFlow.totalSpending,
    net: res.cashFlow.netCashFlow,
    savingsRatePct: res.cashFlow.savingsRatePct,
  };
  return { cf, categories: res.categories, netByCategory: res.netByCategory, topMerchants: res.topMerchants };
}

function netWorthChange(
  history: NetWorthHistoryPoint[],
  start: string,
  end: string,
): ReportNetWorthChange {
  let startPoint: NetWorthHistoryPoint | null = null;
  let endPoint: NetWorthHistoryPoint | null = null;
  let firstInRange: NetWorthHistoryPoint | null = null;
  for (const p of history) {
    if (p.date < start) startPoint = p;
    if (p.date >= start && p.date <= end && !firstInRange) firstInRange = p;
    if (p.date <= end) endPoint = p;
  }
  // No snapshot before the period: measure from the first snapshot inside it.
  const from = startPoint ?? firstInRange;
  // No snapshot inside the period at all: the change is unknown rather than zero.
  const to = endPoint && endPoint.date >= start ? endPoint : null;
  if (!from || !to || to.date < from.date) {
    return { startDate: null, startValue: null, endDate: null, endValue: null, change: null, changePct: null };
  }
  const change = round2(to.netWorth - from.netWorth);
  return {
    startDate: from.date,
    startValue: from.netWorth,
    endDate: to.date,
    endValue: to.netWorth,
    change,
    changePct: from.netWorth !== 0 ? round2((change / Math.abs(from.netWorth)) * 100) : null,
  };
}

function netWorthAt(history: NetWorthHistoryPoint[], date: string): number | null {
  let value: number | null = null;
  for (const p of history) {
    if (p.date <= date) value = p.netWorth;
    else break;
  }
  return value;
}

function normalizeTag(tag: string): string {
  return tag.trim().replace(/^#+/, '').toLowerCase();
}

// ---------------------------------------------------------------------------
// Monthly review
// ---------------------------------------------------------------------------

export function buildMonthlyReport(
  store: FinanceStore,
  mode: DataMode,
  month: string = currentMonthKey(),
): MonthlyReport {
  const { y, m } = parseMonth(month);
  const { start, end: monthEnd } = monthBounds(month);
  const today = todayIso();
  if (start > today) throw new Error('Monthly reports are unavailable for future months.');
  const isPartial = today <= monthEnd;
  const end = isPartial ? today : monthEnd;

  const prevKey = monthKey(y, m - 1);
  const lastYearKey = monthKey(y - 1, m);
  const prevBounds = monthBounds(prevKey);
  const lyBounds = monthBounds(lastYearKey);

  const cur = cashFlowFor(store, mode, start, end);
  const prev = cashFlowFor(store, mode, prevBounds.start, prevBounds.end);
  const ly = cashFlowFor(store, mode, lyBounds.start, lyBounds.end);

  const budgets = new Map(store.getBudgets(mode, month).map(b => [b.category, b]));
  const curMap = new Map(cur.categories.map((c) => [c.category, c.amount]));
  const prevMap = new Map(prev.categories.map((c) => [c.category, c.amount]));
  const lyMap = new Map(ly.categories.map((c) => [c.category, c.amount]));

  const allCats = new Set<string>([...curMap.keys(), ...prevMap.keys(), ...lyMap.keys(), ...budgets.keys()]);
  const categories: MonthlyCategoryRow[] = [...allCats]
    .map((category) => {
      const plan = budgets.get(category);
      // Rollover budgets retain signed refunds, including in comparison months.
      const amount = (plan?.rollover ? cur.netByCategory : curMap).get(category) ?? 0;
      const previousMonth = (plan?.rollover ? prev.netByCategory : prevMap).get(category) ?? 0;
      const sameMonthLastYear = (plan?.rollover ? ly.netByCategory : lyMap).get(category) ?? 0;
      const budget = plan ? (plan.rollover ? plan.periodLimit : plan.monthlyLimit) : null;
      return {
        category,
        amount,
        previousMonth,
        sameMonthLastYear,
        changeVsPreviousMonth: round2(amount - previousMonth),
        changeVsLastYear: round2(amount - sameMonthLastYear),
        budget,
        budgetRemaining: budget !== null ? round2(budget - amount) : null,
        overBudget: budget !== null && amount > budget,
      };
    })
    .sort((a, b) => b.amount - a.amount || b.previousMonth - a.previousMonth);

  const budgetRows = categories.filter((c) => c.budget !== null);
  const budgetTotals =
    budgetRows.length > 0
      ? {
          budgeted: round2(budgetRows.reduce((s, c) => s + (c.budget ?? 0), 0)),
          spentInBudgeted: round2(budgetRows.reduce((s, c) => s + c.amount, 0)),
          overCount: budgetRows.filter((c) => c.overBudget).length,
        }
      : null;

  const history = store.getNetWorthHistory(mode);
  const { newSubscriptions, endedSubscriptions } = subscriptionChanges(store, mode, start, end);

  return {
    kind: 'monthly',
    month,
    label: monthLabel(month),
    startDate: start,
    endDate: end,
    isPartial,
    generatedAt: new Date().toISOString(),
    currencyWarning: store.getCurrencyWarning(mode),
    cashFlow: cur.cf,
    previousMonth: { ...prev.cf, month: prevKey },
    sameMonthLastYear: { ...ly.cf, month: lastYearKey },
    categories,
    budgetTotals,
    topMerchants: cur.topMerchants,
    netWorth: netWorthChange(history, start, end),
    newSubscriptions,
    endedSubscriptions,
  };
}

/**
 * New = the bill's first detected charge falls in the month.
 * Ended = the bill's last charge fell in the month and it has since gone inactive.
 */
function subscriptionChanges(store: FinanceStore, mode: DataMode, start: string, end: string) {
  const bills = store.getRecurringBills(mode).filter((b) => !b.isManual);
  // Dates of every transaction from the month's start onward. A bill transaction that is
  // missing here predates the month, so that bill cannot be new this month.
  const dateById = new Map<string, string>();
  for (const t of store.queryAllTransactions(mode, { startDate: start })) {
    dateById.set(t.transactionId, t.date);
  }

  const newSubscriptions: ReportSubscriptionItem[] = [];
  const endedSubscriptions: ReportSubscriptionItem[] = [];
  for (const b of bills) {
    const ids = b.transactionIds ?? [];
    if (ids.length > 0) {
      let first: string | null = null;
      let allFound = true;
      for (const id of ids) {
        const d = dateById.get(id);
        if (!d) {
          allFound = false;
          break;
        }
        if (!first || d < first) first = d;
      }
      if (allFound && first && first >= start && first <= end) {
        newSubscriptions.push({
          merchantName: b.merchantName,
          category: b.category,
          cadence: b.cadence,
          amount: b.latestAmount,
          estimatedMonthly: b.estimatedMonthly,
          date: first,
        });
      }
    }
    if (b.isInactive && b.lastDate >= start && b.lastDate <= end) {
      endedSubscriptions.push({
        merchantName: b.merchantName,
        category: b.category,
        cadence: b.cadence,
        amount: b.latestAmount,
        estimatedMonthly: b.estimatedMonthly,
        date: b.lastDate,
      });
    }
  }
  newSubscriptions.sort((a, b) => a.date.localeCompare(b.date));
  endedSubscriptions.sort((a, b) => a.date.localeCompare(b.date));
  return { newSubscriptions, endedSubscriptions };
}

// ---------------------------------------------------------------------------
// Year-end summary
// ---------------------------------------------------------------------------

export function buildYearEndReport(
  store: FinanceStore,
  mode: DataMode,
  year: number = new Date().getFullYear(),
): YearEndReport {
  if (!Number.isInteger(year) || year < 1970 || year > 2200) throw new Error(`Invalid year ${year}.`);
  const start = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const today = todayIso();
  if (start > today) throw new Error('Year-end reports are unavailable for future years.');
  const isPartial = today <= yearEnd;
  const end = isPartial ? today : yearEnd;
  const history = store.getNetWorthHistory(mode);

  const months: YearMonthRow[] = [];
  const lastMonth = isPartial ? Number(today.slice(5, 7)) : 12;
  for (let m = 1; m <= lastMonth; m++) {
    const key = monthKey(year, m);
    const b = monthBounds(key);
    const res = cashFlowFor(store, mode, b.start, b.end > end ? end : b.end);
    months.push({
      ...res.cf,
      month: key,
      label: MONTH_NAMES[m - 1].slice(0, 3),
      netWorthEnd: netWorthAt(history, b.end > today ? today : b.end),
    });
  }

  // Net refunds against purchases across months while preserving signed cash flow.
  // The same whole-period calculation is used by the dashboard and previous year.
  const { cf: totals, categories: annualCategories } = cashFlowFor(store, mode, start, end);

  // Previous full year, for comparison (one window; limited only by stored history).
  const prevRes = cashFlowFor(store, mode, `${year - 1}-01-01`, `${year - 1}-12-31`);
  const previousYearTotals =
    prevRes.cf.income !== 0 || prevRes.cf.spending !== 0 ? prevRes.cf : null;

  // Average over completed months when available. Net this window independently
  // because a refund in the current month may offset a prior month's purchase.
  const averageMonths = isPartial && lastMonth > 1 ? lastMonth - 1 : lastMonth;
  const averageCategories = averageMonths === lastMonth
    ? annualCategories
    : cashFlowFor(store, mode, start, monthBounds(monthKey(year, averageMonths)).end).categories;
  const averageAmounts = new Map(averageCategories.map((c) => [c.category, c.amount]));
  const categories = annualCategories.map(({ category, amount, sharePct }) => ({
    category,
    amount,
    sharePct,
    monthlyAverage: round2((averageAmounts.get(category) ?? 0) / averageMonths),
  }));

  // Include all tagged transactions in the report period, including transfers and income.
  const tagMap = new Map<string, YearTagSummary>();
  for (const t of store.queryAllTransactions(mode, { startDate: start, endDate: end, sortBy: 'date', sortDir: 'asc' })) {
    if (!t.tags || t.tags.length === 0) continue;
    const seen = new Set<string>();
    for (const raw of t.tags) {
      const tag = normalizeTag(raw);
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      const entry = tagMap.get(tag) ?? { tag, count: 0, outflow: 0, inflow: 0, net: 0, transactions: [] };
      entry.count += 1;
      if (t.amount < 0) entry.outflow += -t.amount;
      else entry.inflow += t.amount;
      entry.net += t.amount;
      entry.transactions.push({
        date: t.date,
        merchantName: t.merchantName || t.name,
        category: t.category,
        accountName: t.accountName,
        amount: t.amount,
        note: t.note ?? null,
      });
      tagMap.set(tag, entry);
    }
  }
  const tags = [...tagMap.values()]
    .map((e) => ({ ...e, outflow: round2(e.outflow), inflow: round2(e.inflow), net: round2(e.net) }))
    .sort((a, b) => b.outflow - a.outflow || a.tag.localeCompare(b.tag));

  return {
    kind: 'year',
    year,
    startDate: start,
    endDate: end,
    isPartial,
    generatedAt: new Date().toISOString(),
    currencyWarning: store.getCurrencyWarning(mode),
    totals,
    previousYearTotals,
    months,
    categories,
    tags,
    netWorth: netWorthChange(history, start, end),
  };
}

// ---------------------------------------------------------------------------
// Export rendering
// ---------------------------------------------------------------------------

function csvLines(rows: unknown[][]): string {
  return rows.map((r) => r.map((v) => csvCell(typeof v === 'number' ? round2(v) : v)).join(',')).join('\r\n');
}

export function reportToCsv(report: FinanceReport): string {
  const sections: string[] = [];
  if (report.currencyWarning) sections.push(csvLines([[report.currencyWarning]]));
  if (report.kind === 'monthly') {
    const r = report;
    sections.push(
      csvLines([
        ['Monthly review', r.label + (r.isPartial ? ' (month to date)' : '')],
        [],
        ['Summary', 'This month', 'Previous month', 'Same month last year'],
        ['Income', r.cashFlow.income, r.previousMonth.income, r.sameMonthLastYear.income],
        ['Spending', r.cashFlow.spending, r.previousMonth.spending, r.sameMonthLastYear.spending],
        ['Net', r.cashFlow.net, r.previousMonth.net, r.sameMonthLastYear.net],
        ['Savings rate %', r.cashFlow.savingsRatePct, r.previousMonth.savingsRatePct, r.sameMonthLastYear.savingsRatePct],
        [],
        ['Net worth start', r.netWorth.startDate, r.netWorth.startValue],
        ['Net worth end', r.netWorth.endDate, r.netWorth.endValue],
        ['Net worth change', '', r.netWorth.change],
      ]),
    );
    sections.push(
      csvLines([
        ['Category', 'Spent', 'Budget', 'Remaining', 'Previous month', 'Change vs previous', 'Same month last year', 'Change vs last year'],
        ...r.categories.map((c) => [
          c.category, c.amount, c.budget, c.budgetRemaining, c.previousMonth, c.changeVsPreviousMonth, c.sameMonthLastYear, c.changeVsLastYear,
        ]),
      ]),
    );
    sections.push(
      csvLines([
        ['Subscription change', 'Merchant', 'Category', 'Cadence', 'Amount', 'Est. monthly', 'Date'],
        ...r.newSubscriptions.map((s) => ['New', s.merchantName, s.category, s.cadence, s.amount, s.estimatedMonthly, s.date]),
        ...r.endedSubscriptions.map((s) => ['Ended', s.merchantName, s.category, s.cadence, s.amount, s.estimatedMonthly, s.date]),
      ]),
    );
  } else {
    const r = report;
    sections.push(
      csvLines([
        ['Year-end summary', String(r.year) + (r.isPartial ? ' (year to date)' : '')],
        [],
        ['Total income', r.totals.income],
        ['Total spending', r.totals.spending],
        ['Net', r.totals.net],
        ['Savings rate %', r.totals.savingsRatePct],
        ['Net worth start', r.netWorth.startDate, r.netWorth.startValue],
        ['Net worth end', r.netWorth.endDate, r.netWorth.endValue],
        ['Net worth change', '', r.netWorth.change],
      ]),
    );
    sections.push(
      csvLines([
        ['Month', 'Income', 'Spending', 'Net', 'Savings rate %', 'Net worth (month end)'],
        ...r.months.map((m) => [m.month, m.income, m.spending, m.net, m.savingsRatePct, m.netWorthEnd]),
      ]),
    );
    sections.push(
      csvLines([
        ['Category', 'Spent', 'Share %', 'Monthly average'],
        ...r.categories.map((c) => [c.category, c.amount, c.sharePct, c.monthlyAverage]),
      ]),
    );
    sections.push(
      csvLines([
        ['Tag', 'Transactions', 'Outflow', 'Inflow', 'Net'],
        ...r.tags.map((t) => [`#${t.tag}`, t.count, t.outflow, t.inflow, t.net]),
      ]),
    );
    sections.push(
      csvLines([
        ['Tag', 'Date', 'Merchant', 'Category', 'Account', 'Amount', 'Note'],
        ...r.tags.flatMap((t) =>
          t.transactions.map((x) => [`#${t.tag}`, x.date, x.merchantName, x.category, x.accountName, x.amount, x.note]),
        ),
      ]),
    );
  }
  return sections.join('\r\n\r\n') + '\r\n';
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

function signedMoney(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n > 0 ? `+${money(n)}` : money(n);
}

function table(headers: string[], rows: string[][], numericFrom = 1): string {
  const th = headers.map((h, i) => `<th${i >= numericFrom ? ' class="n"' : ''}>${esc(h)}</th>`).join('');
  const body = rows
    .map((r) => `<tr>${r.map((c, i) => `<td${i >= numericFrom ? ' class="n"' : ''}>${c}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${th}</tr></thead><tbody>${body || `<tr><td colspan="${headers.length}" class="muted">None</td></tr>`}</tbody></table>`;
}

function kpis(items: Array<[string, string]>): string {
  return `<div class="kpis">${items.map(([k, v]) => `<div class="kpi"><div class="k">${esc(k)}</div><div class="v">${v}</div></div>`).join('')}</div>`;
}

export function reportToHtml(report: FinanceReport): string {
  let title: string;
  let body: string;
  if (report.kind === 'monthly') {
    const r = report;
    title = `Monthly review: ${r.label}${r.isPartial ? ' (month to date)' : ''}`;
    body =
      kpis([
        ['Income', money(r.cashFlow.income)],
        ['Spending', money(r.cashFlow.spending)],
        ['Net', money(r.cashFlow.net)],
        ['Savings rate', `${r.cashFlow.savingsRatePct}%`],
        ['Net worth change', signedMoney(r.netWorth.change)],
      ]) +
      `<h2>Compared with</h2>` +
      table(
        ['', 'This month', `Previous (${r.previousMonth.month})`, `Last year (${r.sameMonthLastYear.month})`],
        [
          ['Income', money(r.cashFlow.income), money(r.previousMonth.income), money(r.sameMonthLastYear.income)],
          ['Spending', money(r.cashFlow.spending), money(r.previousMonth.spending), money(r.sameMonthLastYear.spending)],
          ['Net', money(r.cashFlow.net), money(r.previousMonth.net), money(r.sameMonthLastYear.net)],
        ],
      ) +
      `<h2>Spending by category</h2>` +
      table(
        ['Category', 'Spent', 'Budget', 'Remaining', 'vs prev. month', 'vs last year'],
        r.categories.map((c) => [
          esc(c.category),
          money(c.amount),
          c.budget !== null ? money(c.budget) : '',
          c.budgetRemaining !== null ? `<span class="${c.overBudget ? 'bad' : ''}">${money(c.budgetRemaining)}</span>` : '',
          signedMoney(c.changeVsPreviousMonth),
          signedMoney(c.changeVsLastYear),
        ]),
      ) +
      `<h2>Net worth</h2><p>${r.netWorth.startDate ? `${esc(r.netWorth.startDate)}: ${money(r.netWorth.startValue)} → ${esc(r.netWorth.endDate)}: ${money(r.netWorth.endValue)} (${signedMoney(r.netWorth.change)})` : 'No balance history for this month.'}</p>` +
      `<h2>New subscriptions</h2>` +
      table(['Merchant', 'First charge', 'Amount', 'Est. monthly'], r.newSubscriptions.map((s) => [esc(s.merchantName), esc(s.date), money(s.amount), money(s.estimatedMonthly)]), 2) +
      `<h2>Ended subscriptions</h2>` +
      table(['Merchant', 'Last charge', 'Amount', 'Est. monthly'], r.endedSubscriptions.map((s) => [esc(s.merchantName), esc(s.date), money(s.amount), money(s.estimatedMonthly)]), 2);
  } else {
    const r = report;
    title = `Year-end summary: ${r.year}${r.isPartial ? ' (year to date)' : ''}`;
    body =
      kpis([
        ['Income', money(r.totals.income)],
        ['Spending', money(r.totals.spending)],
        ['Net', money(r.totals.net)],
        ['Savings rate', `${r.totals.savingsRatePct}%`],
        ['Net worth change', signedMoney(r.netWorth.change)],
      ]) +
      `<h2>Tagged totals</h2>` +
      table(['Tag', 'Transactions', 'Outflow', 'Inflow', 'Net'], r.tags.map((t) => [`#${esc(t.tag)}`, String(t.count), money(t.outflow), money(t.inflow), money(t.net)])) +
      `<h2>By month</h2>` +
      table(['Month', 'Income', 'Spending', 'Net', 'Net worth (end)'], r.months.map((m) => [esc(m.label), money(m.income), money(m.spending), money(m.net), money(m.netWorthEnd)])) +
      `<h2>Spending by category</h2>` +
      table(['Category', 'Spent', 'Share', 'Monthly avg'], r.categories.map((c) => [esc(c.category), money(c.amount), `${c.sharePct}%`, money(c.monthlyAverage)])) +
      r.tags
        .filter((t) => t.transactions.length > 0)
        .map(
          (t) =>
            `<h2 class="pb">#${esc(t.tag)} transactions</h2>` +
            table(
              ['Date', 'Merchant', 'Category', 'Account', 'Amount', 'Note'],
              t.transactions.map((x) => [esc(x.date), esc(x.merchantName), esc(x.category), esc(x.accountName), money(x.amount), esc(x.note ?? '')]),
              4,
            ),
        )
        .join('');
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#111;margin:32px;max-width:960px}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:24px 0 8px}
  .muted{color:#666} .bad{color:#b91c1c}
  table{border-collapse:collapse;width:100%} th,td{padding:4px 8px;border-bottom:1px solid #e5e7eb;text-align:left}
  th{font-weight:600;background:#f8fafc} .n{text-align:right;font-variant-numeric:tabular-nums}
  .kpis{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0} .kpi{border:1px solid #e5e7eb;border-radius:8px;padding:8px 12px;min-width:120px}
  .kpi .k{color:#666;font-size:11px;text-transform:uppercase;letter-spacing:.04em} .kpi .v{font-size:16px;font-weight:600}
  @media print{body{margin:0} .pb{break-before:page} tr{break-inside:avoid}}
</style></head>
<body><h1>${esc(title)}</h1>${report.currencyWarning ? `<p>${esc(report.currencyWarning)}</p>` : ''}<div class="muted">Generated ${esc(new Date(report.generatedAt).toLocaleString('en-US'))}</div>${body}</body></html>
`;
}
