/**
 * Local SQLite persistence and financial analytics engine backed by Node's
 * built-in `node:sqlite` (`DatabaseSync`).
 *
 * Stores SimpleFIN Bridge access URLs encrypted at rest with AES-256-GCM,
 * tracks per-account institutions (Chase, Vanguard, TBK Bank, etc.), supports
 * investment holdings (`holdings` table) and user account-type overrides, and
 * keeps Demo Mode (`is_demo = 1`) completely isolated from Live data (`is_demo = 0`).
 */

import path from 'node:path';
import { canDeleteCategory } from '../categories.js';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret, loadOrCreateMasterKey } from './crypto.js';
import { buildDemoDataset, DEMO_DATA_VERSION } from './demo.js';
import { computeBudgets, isMonthKey, monthBounds, type StoredBudgetRow } from './budgets.js';
import {
  categorizeMerchant,
  INVESTMENT_TRANSFER_PATTERN,
  isKnownSubscriptionDescriptor,
  MAX_DESCRIPTION_CHARS, MAX_MONEY,
  normalizeBillMerchantKey,
} from './providers/importer.js';
import { runMigrations } from './migrations.js';
import { PatternRuleService } from './patternRules.js';
import { isLookupTicker, isSaneLivePrice, type LiveQuote, type SymbolHistoryResult } from './providers/quotes.js';
import type {
  AccountBufferStatus,
  AccountType,
  BillConfidence,
  AlertStatus,
  AutoSyncFrequency,
  CashFlowSummary,
  CategoryBudget,
  CategorySpend,
  DashboardPayload,
  DashboardTab,
  DataMode,
  DuplicateOverride,
  FinanceAccount,
  FinanceHolding,
  FinanceTransaction,
  FinancialAlert,
  HistorySummary,
  HoldingPeriodReturn,
  InvestmentHistoryPoint,
  InvestmentHistorySource,
  InvestmentPerformanceResponse,
  InvestmentPeriod,
  InvestmentSavingsAccountBreakdown,
  InvestmentSavingsMonthPoint,
  InvestmentSavingsSummary,
  InvestmentSavingsWindow,
  LinkedConnection,
  ManagedCategory,
  MerchantCategoryRule,
  MerchantSpend,
  MonthlyCashFlowPoint,
  NavTab,
  NetWorthHistoryPoint,
  NetWorthSummary,
  OtherIncomeMonthPoint,
  OtherIncomeSource,
  OtherIncomeSummary,
  OtherIncomeTransaction,
  PayFrequency,
  PayScheduleConfig,
  PriceTrend,
  ProviderKind,
  RecurringBill,
  RecurringCadence,
  RecurringRule,
  SafeToPayCreditCard,
  SafeToPayOutflowItem,
  SafeToPaySummary,
  SimpleFinConfigStatus,
  SpendingPeriod,
  SplitBillPreview,
  SplitBillPreviewGroup,
} from './types.js';

// ---------------------------------------------------------------------------
// Category Color Palette & Helpers
// ---------------------------------------------------------------------------

const CATEGORY_COLORS: Record<string, string> = {
  Housing: '#6366f1',
  Groceries: '#10b981',
  Dining: '#f59e0b',
  Shopping: '#ec4899',
  Utilities: '#0ea5e9',
  Subscriptions: '#8b5cf6',
  Transportation: '#14b8a6',
  Travel: '#3b82f6',
  'Health & Fitness': '#ef4444',
  'Loan Payment': '#64748b',
  Entertainment: '#f97316',
  Income: '#22c55e',
  Transfer: '#94a3b8',
  Other: '#6b7280',
};

const NON_SPENDING_CATEGORIES = new Set(['Income', 'Transfer']);

// Only the 5 main sections appear in the draggable tab bar; SimpleFIN uses the top-right CTA.
const DEFAULT_TAB_ORDER: NavTab[] = [
  'overview',
  'investments',
  'transactions',
  'spending',
  'income',
  'subscriptions',
  'alerts',
  'reports',
];
const VALID_TABS = new Set<string>(DEFAULT_TAB_ORDER);

function normalizeTabOrder(input: unknown): NavTab[] {
  const seen = new Set<NavTab>();
  const out: NavTab[] = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string' && VALID_TABS.has(item)) {
        const tab = item as NavTab;
        if (!seen.has(tab)) {
          seen.add(tab);
          out.push(tab);
        }
      }
    }
  }
  for (const fallback of DEFAULT_TAB_ORDER) {
    if (!seen.has(fallback)) out.push(fallback);
  }
  return out;
}

export interface RecategorizeTransition {
  from: string;
  to: string;
  count: number;
}

export interface RecategorizeResult {
  scanned: number;
  changed: number;
  /** Transactions whose category stays as set by hand, by an exact merchant rule or by a CSV. */
  keptManual: number;
  /** Hand-set categories cleared by a full reset. */
  clearedManual: number;
  otherBefore: number;
  otherAfter: number;
  transitions: RecategorizeTransition[];
  samples: Array<{ transactionId: string; date: string; merchantName: string; amount: number; from: string; to: string }>;
  applied: boolean;
}

// Match standalone ADP and processor IDs such as ADP123 while avoiding HEADPHONES.
const PAYROLL_HINT = /payroll|direct\s*dep|salary|wages|\badp(?=\b|\d)|paychex|workday|gusto/i;

const INVESTMENT_PAYOUT = /\b(?:dividends?|div|distributions?|reinv(?:est\w*)?|interest|capital\s+gains?)\b/i;
const INVESTMENT_CONTRIBUTION = /\b(?:contributions?|deposits?|ach\s*(?:in|credit)|(?:electronic\s*)?bank\s*transfer|wire\s*in|transfer\s*from|auto[\s-]*invest|employee\s+deferrals?|employer\s+match(?:ing)?)\b/i;
const INVESTMENT_WITHDRAWAL = /\b(?:withdrawals?|withdraw|ach\s*(?:out|debit)|wire\s*out|transfer\s*to|(?:required\s+minimum|retirement|participant|hardship)\s+distributions?|rmd)\b/i;
const INVESTMENT_TRADE_PROCEEDS = /\b(?:sale\s+of|sold|sell|redemption|trade\s+proceeds)\b/i;
const DRIP_EXCLUDE_PATTERN =
  /\b(?:transfer|xfer|trnsfr|ach|wire|sweep|deposit|withdrawal|contribution|exchange|buy|bought|sell|sold|redemption)\b/i;

function normalizeDripSecurityKey(name: string, merchantName: string): string {
  const rawName = name.trim();
  const rawMerchant = merchantName.trim();
  if (/^cash$/i.test(rawName) || /^cash$/i.test(rawMerchant)) return '';
  const combined = `${rawMerchant} ${rawName}`;
  if (
    INVESTMENT_CONTRIBUTION.test(combined) ||
    INVESTMENT_WITHDRAWAL.test(combined) ||
    INVESTMENT_TRADE_PROCEEDS.test(combined) ||
    DRIP_EXCLUDE_PATTERN.test(combined)
  ) {
    return '';
  }
  const base = (rawName || rawMerchant)
    .toLowerCase()
    .replace(/\b(?:dividends?|div|distributions?|reinv(?:est(?:ment)?)?|drip)\b/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return base.length >= 3 ? base : '';
}

function isInvestmentPayout(transaction: FinanceTransaction): boolean {
  if (transaction.pending || transaction.amount <= 0) return false;
  if (transaction.isDividendReinvestment) return true;
  const description = `${transaction.merchantName} ${transaction.name}`;
  if (INVESTMENT_PAYOUT.test(description)) return true;
  // Income remains a fallback for older or custom entries with no specific description.
  return transaction.category === 'Income' &&
    !INVESTMENT_CONTRIBUTION.test(description) &&
    !INVESTMENT_WITHDRAWAL.test(description) &&
    !INVESTMENT_TRADE_PROCEEDS.test(description);
}

/** Canonical built-in transaction categories (sorted alphabetically). */
export const DEFAULT_CATEGORIES: readonly string[] = [
  'Dining',
  'Entertainment',
  'Gas & Fuel',
  'Groceries',
  'Health & Fitness',
  'Housing',
  'Income',
  'Insurance',
  'Loan Payment',
  'Other',
  'Shopping',
  'Subscriptions',
  'Telecom',
  'Transfer',
  'Transportation',
  'Travel',
  'Utilities',
];

const DEFAULT_CATEGORY_SET = new Set<string>(DEFAULT_CATEGORIES);

const CUSTOM_CATEGORY_PALETTE = [
  '#06b6d4',
  '#84cc16',
  '#eab308',
  '#d946ef',
  '#f43f5e',
  '#0d9488',
  '#6366f1',
  '#ec4899',
  '#f97316',
  '#3b82f6',
  '#10b981',
  '#8b5cf6',
];

export function getCategoryColor(category: string): string {
  if (CATEGORY_COLORS[category]) return CATEGORY_COLORS[category];
  if (category === 'Other') return '#6b7280';
  let hash = 0;
  for (let i = 0; i < category.length; i += 1) {
    hash = (hash * 31 + category.charCodeAt(i)) | 0;
  }
  return CUSTOM_CATEGORY_PALETTE[Math.abs(hash) % CUSTOM_CATEGORY_PALETTE.length];
}

/** Largest distance from `center`, relative to it. Loops because Math.max(...) overflows the stack on huge lists. */
function maxDeviationFrom(amounts: number[], center: number): number {
  return amounts.reduce((max, a) => Math.max(max, Math.abs(a - center) / Math.max(center, 0.01)), 0);
}

function round2(n: number): number {
  // Round half away from zero so +0.005 and -0.005 are symmetric.
  const rounded = Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function localIsoDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isoDateDaysAgo(days: number): string {
  const now = new Date();
  // Construct directly at local noon so DST transitions around midnight never shift ±1 day.
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12, 0, 0, 0);
  return localIsoDate(d);
}

/** True for a real calendar date written YYYY-MM-DD (rejects 2026-02-31 and 2026-13-01). */
function isRealIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

const MAX_CATEGORY_LENGTH = 60;

function assertCategoryLength(category: string): void {
  if (category.trim().length > MAX_CATEGORY_LENGTH) {
    throw new Error(`Category name must be ${MAX_CATEGORY_LENGTH} characters or fewer.`);
  }
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Adds whole calendar months, clamping the day to the target month's length (Jan 31 + 1 = Feb 28). */
function addMonthsClamped(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return addDays(isoDate, Math.round(months * 30.44));
  const total = y * 12 + (m - 1) + months;
  const ty = Math.floor(total / 12);
  const tm = total - ty * 12 + 1;
  const lastDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  return `${ty}-${String(tm).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}

/**
 * Date `steps` billing cycles after `isoDate`. Monthly and annual cadences step by calendar
 * month/year (not 30/365 days), and stepping several cycles from one anchor avoids the
 * day-of-month drift that chaining clamped dates would cause (Jan 31 -> Feb 28 -> Mar 28).
 */
function advanceByCadence(
  isoDate: string,
  cadence: RecurringCadence,
  steps = 1,
  monthEnd = false,
  semimonthlyDays?: [number, number],
): string {
  // Month-end bills (charged on the last day of every month) step from day 31 so the clamp
  // lands on each target month's last day (Nov 30 -> Dec 31, not Dec 30).
  if (monthEnd && (cadence === 'monthly' || cadence === 'annual')) {
    isoDate = `${isoDate.slice(0, 8)}31`;
  }
  switch (cadence) {
    case 'weekly':
      return addDays(isoDate, 7 * steps);
    case 'biweekly':
      return addDays(isoDate, 14 * steps);
    case 'semimonthly': {
      if (semimonthlyDays) {
        // Walk the real two days of each month (e.g. 1st and 15th) instead of assuming 15-day gaps.
        const [d1, d2] = semimonthlyDays;
        const [y0, m0] = isoDate.split('-').map(Number);
        const hits: string[] = [];
        for (let k = 0; hits.length < steps + 2 && k < steps + 4; k++) {
          for (const d of [d1, d2]) {
            const dt = addMonthsClamped(`${y0}-${String(m0).padStart(2, '0')}-${d >= 31 ? '31' : String(d).padStart(2, '0')}`, k);
            if (dt > isoDate && !hits.includes(dt)) hits.push(dt);
          }
        }
        hits.sort();
        if (hits[steps - 1]) return hits[steps - 1];
      }
      // Twice a month: whole months for each pair of cycles. An odd cycle moves to the other
      // half of the month (5th <-> 20th): +15 days from a first-half date, or the next month's
      // day - 15 from a second-half date, so Dec 20 -> Jan 5 (not Jan 4).
      const whole = addMonthsClamped(isoDate, Math.floor(steps / 2));
      if (steps % 2 === 0) return whole;
      const day = Number(whole.slice(8, 10));
      if (day <= 15) return addMonthsClamped(`${whole.slice(0, 8)}${String(day + 15).padStart(2, '0')}`, 0);
      const next = addMonthsClamped(whole, 1);
      return `${next.slice(0, 8)}${String(day >= 28 ? 15 : Math.max(1, day - 15)).padStart(2, '0')}`;
    }
    case 'annual':
      return addMonthsClamped(isoDate, 12 * steps);
    default:
      return addMonthsClamped(isoDate, steps);
  }
}

/**
 * Monthly average that leaves out the current, unfinished month: (total - currentMonth) / (months - 1).
 * Falls back to the plain average when the current month is the only one measured.
 */
function completeMonthAverage(total: number, currentMonthTotal: number, monthsMeasured: number): number {
  if (monthsMeasured <= 1) return total / Math.max(1, monthsMeasured);
  return (total - currentMonthTotal) / (monthsMeasured - 1);
}

/** Calendar-monthly equivalent of one charge at each cadence. */
const CADENCE_MONTHLY_FACTOR: Record<RecurringCadence, number> = {
  weekly: 52 / 12,
  biweekly: 26 / 12,
  semimonthly: 2,
  monthly: 1,
  annual: 1 / 12,
};

// ---------------------------------------------------------------------------
// Store Implementation
// ---------------------------------------------------------------------------

export type TransactionSortField = 'date' | 'merchant' | 'account' | 'category' | 'amount';
export type SortDirection = 'asc' | 'desc';

export interface TransactionQuery {
  accountId?: string;
  transactionIds?: string[];
  category?: string;
  parentCategoryOnly?: boolean;
  tag?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  minAmount?: number;
  maxAmount?: number;
  pendingOnly?: boolean;
  sortBy?: TransactionSortField;
  sortDir?: SortDirection;
  limit?: number;
  offset?: number;
}

/**
 * Puts a reversed date or amount range in order (end before start, min above max), so a
 * swapped filter finds the transactions in that range instead of silently matching nothing.
 */
export function orderTransactionRanges<T extends Pick<TransactionQuery, 'startDate' | 'endDate' | 'minAmount' | 'maxAmount'>>(
  q: T,
): T {
  const out = { ...q };
  if (out.startDate && out.endDate && out.startDate > out.endDate) {
    [out.startDate, out.endDate] = [out.endDate, out.startDate];
  }
  if (out.minAmount !== undefined && out.maxAmount !== undefined && out.minAmount > out.maxAmount) {
    [out.minAmount, out.maxAmount] = [out.maxAmount, out.minAmount];
  }
  return out;
}

const DASHBOARD_BILL_ID_CAP = 24;
export const MAX_TRAJECTORY_RESULT_BYTES = 900_000;
// Reserve room for the MCP content and structuredContent wrapper.
export const DASHBOARD_PAYLOAD_LIMIT = MAX_TRAJECTORY_RESULT_BYTES - 128;

/**
 * Keep a dashboard payload under the 1 MiB host limit however much history there is, trimming in place.
 * The Transactions tab pages through app_query_transactions, so shrinking the recent sample loses nothing.
 */
export function capDashboardPayloadSize(payload: DashboardPayload, limit = DASHBOARD_PAYLOAD_LIMIT): DashboardPayload {
  const sizeOf = () => Buffer.byteLength(JSON.stringify(payload));
  if (sizeOf() <= limit) return payload;
  for (const keep of [250, 100, 50]) {
    payload.recentTransactions = payload.recentTransactions.slice(0, keep);
    if (sizeOf() <= limit) return payload;
  }
  if (payload.otherIncome) {
    payload.otherIncome = {
      ...payload.otherIncome,
      // These duplicate the per-month id lists; the Income tab rebuilds its totals from the
      // months, so drop them whole rather than keep a partial list that would undercount.
      otherTransactionIds: [],
      payrollTransactionIds: [],
    };
    if (sizeOf() <= limit) return payload;
  }
  if (payload.investmentSavings) {
    payload.investmentSavings = {
      ...payload.investmentSavings,
      // Duplicates the per-month id lists; the Investments tab rebuilds from the months, so drop
      // it whole rather than keep a partial list that would undercount.
      allTransactionIds: [],
    };
    if (sizeOf() <= limit) return payload;
  }
  // Rank whole lists by their serialized UTF-8 size, including lists inside summary objects.
  // A single entry can itself contain a very large list of transaction ids.
  const owners: Record<string, unknown>[] = [payload as unknown as Record<string, unknown>];
  for (const owner of owners) {
    for (const value of Object.values(owner)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) owners.push(value as Record<string, unknown>);
    }
  }
  while (sizeOf() > limit) {
    let heaviest: { owner: Record<string, unknown>; key: string; list: unknown[]; size: number } | undefined;
    for (const owner of owners) {
      for (const [key, list] of Object.entries(owner)) {
        if (!Array.isArray(list) || !list.length) continue;
        const size = Buffer.byteLength(JSON.stringify(list));
        if (!heaviest || size > heaviest.size) heaviest = { owner, key, list, size };
      }
    }
    if (!heaviest) throw new Error('The dashboard is too large to return safely.');
    const { owner, key, list } = heaviest;
    const keep = Math.floor(list.length / 2);
    // Keep both ends of the chart when downsampling long histories.
    owner[key] = key === 'netWorthHistory' && keep >= 2
      ? Array.from({ length: keep }, (_, i) => list[Math.round(i * (list.length - 1) / (keep - 1))])
      : list.slice(0, keep);
  }
  return payload;
}

export type McpKeyMode = 'readonly' | 'readwrite';
export interface McpKeySummary {
  keyId: string;
  label: string;
  mode: McpKeyMode;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** "$18,250.50" for alert text. */
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export class FinanceStore {
  private readonly db: DatabaseSync;
  private readonly masterKey: Buffer;
  private txDepth = 0;
  public readonly patternRules: PatternRuleService;
  public readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.installDashboardMemo();
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.masterKey = loadOrCreateMasterKey(dataDir);

    const dbPath = path.join(dataDir, 'finance.db');
    this.db = new DatabaseSync(dbPath);
    // WAL + busy_timeout prevent SQLITE_BUSY when --sync-if-due runs alongside the live MCP server.
    // busy_timeout must come first so the journal_mode switch also waits instead of failing.
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    // SQLite's built-in LOWER() only folds ASCII; register a Unicode-aware one (Node 22.13+).
    this.db.function('pf_lower', { deterministic: true }, (v) => (typeof v === 'string' ? v.toLowerCase() : v));
    this.patternRules = new PatternRuleService(
      this.db, (fn) => this.runInTransaction(fn), (category, mode) => this.isDeletedCategory(category, mode),
    );
    this.initSchema();
    this.ensureDemoSeeded();
  }

  // -------------------------------------------------------------------------
  // Schema, Safe Migrations & Demo Seed
  // -------------------------------------------------------------------------

  private initSchema(): void {
    runMigrations(this.db);

    // Normalize legacy blank/whitespace currency values (e.g., SimpleFIN brokerage feeds
    // sending `currency: ""`) so USD-only queries do not misclassify them as foreign accounts.
    this.db.exec(`
      UPDATE accounts SET currency = 'USD' WHERE currency IS NULL OR TRIM(currency) = '';
      UPDATE holdings SET currency = 'USD' WHERE currency IS NULL OR TRIM(currency) = '';
    `);

    if (!this.getSetting('data_mode')) {
      this.setSetting('data_mode', 'demo');
    }
    if (!this.getSetting('simplefin_sync_days')) {
      this.setSetting('simplefin_sync_days', '45');
    }
    if (!this.getSetting('auto_sync_weekly')) {
      this.setSetting('auto_sync_weekly', 'true');
    }
    if (!this.getSetting('auto_sync_frequency')) {
      const legacyDisabled = this.getSetting('auto_sync_weekly') === 'false';
      this.setSetting('auto_sync_frequency', legacyDisabled ? 'off' : 'daily');
    }

    // One-time re-categorization of stored live transactions whenever the merchant
    // categorization rules change (v5: brand/keyword tables in providers/categorizer.ts with
    // Insurance, Telecom and Gas & Fuel), preserving hand-set, merchant-rule and CSV categories.
    const CATEGORY_RULES_VERSION = '8';
    if (this.getSetting('category_rules_version') !== CATEGORY_RULES_VERSION) {
      this.recategorizeTransactions({ isDemo: 0 });
      this.setSetting('category_rules_version', CATEGORY_RULES_VERSION);
    }

    // Heal any legacy transactions whose `item_id` lagged behind an account migrated to a
    // newer SimpleFIN connection so joins and cascades remain consistent.
    this.db.exec(`
      UPDATE transactions
      SET item_id = (SELECT a.item_id FROM accounts a WHERE a.account_id = transactions.account_id)
      WHERE EXISTS (
        SELECT 1 FROM accounts a
        WHERE a.account_id = transactions.account_id AND a.item_id != transactions.item_id
      );
    `);

    // Backfill an initial snapshot for any existing accounts that don't have one yet.
    const today = isoDateDaysAgo(0);
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO account_snapshots (
           account_id, snapshot_date, balance, available_balance, type, is_demo, recorded_at
         )
         SELECT account_id, ?, current_balance, available_balance, type, is_demo, ?
         FROM accounts`,
      )
      .run(today, nowIso);
  }

  private ensureDemoSeeded(): void {
    const holdRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM holdings WHERE is_demo = 1')
      .get() as { cnt: number };
    const accRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM accounts WHERE is_demo = 1')
      .get() as { cnt: number };
    const snapRow = this.db
      .prepare('SELECT COUNT(DISTINCT snapshot_date) AS days FROM account_snapshots WHERE is_demo = 1')
      .get() as { days: number };
    const latestDemoTxn = this.db
      .prepare('SELECT MAX(date) AS max_date FROM transactions WHERE is_demo = 1')
      .get() as { max_date: string | null };

    const isCurrentDemo = this.getSetting('demo_data_version') === DEMO_DATA_VERSION;

    // Reseed demo partition cleanly if missing, outdated, upgraded without holdings, or stale (>3 days old)
    // so Demo Mode trailing cash flow and active subscriptions always stay anchored near today.
    const staleCutoff = isoDateDaysAgo(3);
    const isFreshDemo =
      isCurrentDemo &&
      accRow.cnt > 0 &&
      holdRow.cnt > 0 &&
      Boolean(latestDemoTxn.max_date && latestDemoTxn.max_date >= staleCutoff);

    if (isFreshDemo) {
      // Backfill demo net worth history snapshots on upgraded databases without wiping demo rules.
      if (snapRow.days <= 1) {
        const demo = buildDemoDataset();
        const now = new Date().toISOString();
        const stmt = this.db.prepare(
          `INSERT OR IGNORE INTO account_snapshots (
             account_id, snapshot_date, balance, available_balance, type, is_demo, recorded_at
           ) VALUES (?, ?, ?, NULL, ?, 1, ?)`,
        );
        this.runInTransaction(() => {
          for (const s of demo.snapshots) {
            stmt.run(s.accountId, s.snapshotDate, round2(s.balance), s.type, now);
          }
        });
      }
      const histRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM symbol_price_history WHERE is_demo = 1')
        .get() as { cnt: number };
      const spyRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM symbol_price_history WHERE is_demo = 1 AND symbol = 'SPY'")
        .get() as { cnt: number };
      if (histRow.cnt === 0 || spyRow.cnt === 0) {
        const demo = buildDemoDataset();
        const now = new Date().toISOString();
        const histStmt = this.db.prepare(
          `INSERT OR IGNORE INTO symbol_price_history (
             symbol, price_date, close_price, currency, is_demo, fetched_at
           ) VALUES (?, ?, ?, ?, 1, ?)`,
        );
        const toInsert = histRow.cnt === 0
          ? demo.priceHistory
          : demo.priceHistory.filter((p) => p.symbol === 'SPY');
        this.runInTransaction(() => {
          for (const p of toInsert) {
            histStmt.run(p.symbol, p.priceDate, p.closePrice, p.currency, now);
          }
        });
      }
      const brokTxnRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM transactions WHERE is_demo = 1 AND account_id = 'demo_acc_brokerage'")
        .get() as { cnt: number };
      if (brokTxnRow.cnt === 0) {
        const demo = buildDemoDataset();
        const brokTxns = demo.transactions.filter((t) => t.accountId === 'demo_acc_brokerage');
        this.runInTransaction(() => {
          for (const txn of brokTxns) {
            this.upsertTransaction({ ...txn, isDemo: true });
          }
        });
      }
      return;
    }

    const demo = buildDemoDataset();
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM items WHERE is_demo = 1').run();

      for (const conn of demo.connections) {
        this.upsertConnection({
          itemId: conn.itemId,
          provider: 'demo',
          label: conn.label,
          accentColor: conn.accentColor,
          accessToken: null,
          status: 'connected',
          lastSyncedAt: now,
          isDemo: true,
        });
      }

      for (const acc of demo.accounts) {
        this.upsertAccount({
          accountId: acc.accountId,
          itemId: acc.itemId,
          institutionName: acc.institutionName,
          accentColor: acc.accentColor,
          name: acc.name,
          officialName: acc.officialName,
          mask: acc.mask,
          type: acc.type,
          subtype: acc.subtype,
          currentBalance: acc.currentBalance,
          availableBalance: acc.availableBalance,
          creditLimit: acc.creditLimit,
          currency: 'USD',
          updatedAt: now,
          isDemo: true,
        });
      }

      const snapStmt = this.db.prepare(
        `INSERT OR REPLACE INTO account_snapshots (
           account_id, snapshot_date, balance, available_balance, type, is_demo, recorded_at
         ) VALUES (?, ?, ?, NULL, ?, 1, ?)`,
      );
      for (const s of demo.snapshots) {
        snapStmt.run(s.accountId, s.snapshotDate, round2(s.balance), s.type, now);
      }

      for (const h of demo.holdings) {
        this.upsertHolding({ ...h, currency: 'USD', isDemo: true });
      }

      this.db.prepare('DELETE FROM symbol_price_history WHERE is_demo = 1').run();
      const histStmt = this.db.prepare(
        `INSERT OR REPLACE INTO symbol_price_history (
           symbol, price_date, close_price, currency, is_demo, fetched_at
         ) VALUES (?, ?, ?, ?, 1, ?)`,
      );
      for (const p of demo.priceHistory) {
        histStmt.run(p.symbol, p.priceDate, p.closePrice, p.currency, now);
      }

      for (const txn of demo.transactions) {
        this.upsertTransaction({ ...txn, isDemo: true });
      }

      const budgetCnt = (
        this.db
          .prepare('SELECT COUNT(*) AS cnt FROM category_budgets WHERE is_demo = 1')
          .get() as { cnt: number }
      ).cnt;
      // Existing installs keep their demo budgets and only gain the ones added since.
      const budgetStmt = this.db.prepare(
        'INSERT OR IGNORE INTO category_budgets (category, is_demo, monthly_limit, updated_at) VALUES (?, 1, ?, ?)',
      );
      if (budgetCnt === 0) {
        budgetStmt.run('Groceries', 650, now);
        budgetStmt.run('Dining', 300, now);
        budgetStmt.run('Shopping', 400, now);
      }
      if (budgetCnt === 0 || !isCurrentDemo) {
        budgetStmt.run('Utilities', 200, now);
        budgetStmt.run('Subscriptions', 100, now);
      }
      this.setSetting('demo_data_version', DEMO_DATA_VERSION);
    });
  }

  // -------------------------------------------------------------------------
  // Settings & Mode
  // -------------------------------------------------------------------------

  public getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  public setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  /**
   * Deletes `autosync_failed_*` backoff settings that no longer matter: those for connections
   * that no longer exist and those whose backoff window has already expired. Returns the
   * item ids whose entries were removed so callers can drop matching in-memory entries.
   */
  public pruneAutoSyncFailures(activeItemIds: string[], backoffMs: number, now = Date.now()): string[] {
    const prefix = 'autosync_failed_';
    const rows = this.db
      .prepare("SELECT key, value FROM settings WHERE key LIKE 'autosync\\_failed\\_%' ESCAPE '\\'")
      .all() as Array<{ key: string; value: string }>;
    const active = new Set(activeItemIds);
    const removed: string[] = [];
    for (const row of rows) {
      const itemId = row.key.slice(prefix.length);
      const failedAt = Number(row.value);
      const expired = !Number.isFinite(failedAt) || failedAt <= 0 || now - failedAt >= backoffMs;
      if (!active.has(itemId) || expired) {
        this.db.prepare('DELETE FROM settings WHERE key = ?').run(row.key);
        removed.push(itemId);
      }
    }
    return removed;
  }

  public getDataMode(): DataMode {
    return this.getSetting('data_mode') === 'live' ? 'live' : 'demo';
  }

  public setDataMode(mode: DataMode): void {
    this.setSetting('data_mode', mode);
  }

  public getSyncDaysWindow(): number {
    const parsed = Number(this.getSetting('simplefin_sync_days') ?? '45');
    // Cap at 45 days to match SimpleFIN's recommended lookback limit.
    return Number.isFinite(parsed) && parsed >= 7 ? Math.min(45, Math.round(parsed)) : 45;
  }

  public setSyncDaysWindow(days: number): void {
    const clamped = Math.min(45, Math.max(7, Math.round(days)));
    this.setSetting('simplefin_sync_days', String(clamped));
  }

  public getAutoSyncFrequency(): AutoSyncFrequency {
    const raw = this.getSetting('auto_sync_frequency');
    if (raw === 'off' || raw === 'daily' || raw === 'weekly') return raw;
    return this.getSetting('auto_sync_weekly') === 'false' ? 'off' : 'daily';
  }

  public setAutoSyncFrequency(frequency: AutoSyncFrequency): void {
    this.setSetting('auto_sync_frequency', frequency);
    this.setSetting('auto_sync_weekly', frequency === 'off' ? 'false' : 'true');
  }

  public getAutoSyncWeekly(): boolean {
    return this.getAutoSyncFrequency() !== 'off';
  }

  public setAutoSyncWeekly(enabled: boolean): void {
    this.setAutoSyncFrequency(enabled ? 'daily' : 'off');
  }

  public getTabOrder(): NavTab[] {
    const raw = this.getSetting('tab_order');
    if (!raw) return [...DEFAULT_TAB_ORDER];
    try {
      return normalizeTabOrder(JSON.parse(raw));
    } catch {
      return [...DEFAULT_TAB_ORDER];
    }
  }

  public setTabOrder(order: NavTab[]): NavTab[] {
    const normalized = normalizeTabOrder(order);
    this.setSetting('tab_order', JSON.stringify(normalized));
    return normalized;
  }

  /** Remembered UI selections (time ranges, filters, sort order, view toggles). */
  public getUiPrefs(): Record<string, unknown> {
    const raw = this.getSetting('ui_prefs');
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  /** Saves one UI pref; `undefined` removes it. Capped so a runaway client cannot bloat settings. */
  public setUiPref(key: string, value: unknown): Record<string, unknown> {
    const prefs = this.getUiPrefs();
    if (value === undefined) {
      delete prefs[key];
    } else {
      if (!(key in prefs) && Object.keys(prefs).length >= 200) {
        throw new Error('Too many saved UI preferences.');
      }
      prefs[key] = value;
    }
    this.setSetting('ui_prefs', JSON.stringify(prefs));
    return prefs;
  }

  public getSimpleFinStatus(): SimpleFinConfigStatus {
    const rows = this.db
      .prepare(
        `SELECT last_synced_at, last_error FROM items
         WHERE provider = 'simplefin' AND is_demo = 0
         ORDER BY last_synced_at DESC`,
      )
      .all() as Array<{ last_synced_at: string | null; last_error: string | null }>;

    const lastErrors = rows
      .map((r) => r.last_error)
      .filter((e): e is string => Boolean(e && e.trim()));

    const lastSyncedAt = rows[0]?.last_synced_at ?? null;
    const autoSyncFrequency = this.getAutoSyncFrequency();
    const autoSyncWeekly = autoSyncFrequency !== 'off';
    const intervalMs =
      autoSyncFrequency === 'daily'
        ? 86_400_000
        : autoSyncFrequency === 'weekly'
          ? 7 * 86_400_000
          : null;
    let nextAutoSyncAt: string | null = null;
    if (intervalMs !== null && rows.length > 0) {
      // Base the next scheduled auto-sync on the stalest connection so a freshly synced
      // connection never masks an overdue or never-synced sibling connection.
      let oldestMs = Infinity;
      let hasUnsynced = false;
      for (const r of rows) {
        if (!r.last_synced_at || !Number.isFinite(Date.parse(r.last_synced_at))) {
          hasUnsynced = true;
          break;
        }
        oldestMs = Math.min(oldestMs, Date.parse(r.last_synced_at));
      }
      if (hasUnsynced || !Number.isFinite(oldestMs)) {
        nextAutoSyncAt = new Date().toISOString();
      } else {
        nextAutoSyncAt = new Date(oldestMs + intervalMs).toISOString();
      }
    }

    return {
      connected: rows.length > 0,
      connectionCount: rows.length,
      lastSyncedAt,
      lastErrors,
      syncDaysWindow: this.getSyncDaysWindow(),
      autoSyncWeekly,
      autoSyncFrequency,
      nextAutoSyncAt,
    };
  }

  // -------------------------------------------------------------------------
  // Connections, Accounts, Holdings & Transactions Mutations
  // -------------------------------------------------------------------------

  public upsertConnection(input: {
    itemId: string;
    provider: ProviderKind;
    label: string;
    accentColor?: string;
    accessToken?: string | null;
    status?: 'connected' | 'error' | 'manual';
    lastError?: string | null;
    lastSyncedAt?: string | null;
    isDemo?: boolean;
  }): void {
    const encryptedToken =
      input.accessToken !== undefined
        ? input.accessToken
          ? encryptSecret(input.accessToken, this.masterKey)
          : null
        : undefined;

    const existing = this.db
      .prepare('SELECT encrypted_access_token, last_synced_at FROM items WHERE item_id = ?')
      .get(input.itemId) as
      | { encrypted_access_token: string | null; last_synced_at: string | null }
      | undefined;

    const finalToken =
      encryptedToken !== undefined ? encryptedToken : (existing?.encrypted_access_token ?? null);
    const finalLastSyncedAt =
      input.lastSyncedAt !== undefined ? input.lastSyncedAt : (existing?.last_synced_at ?? null);

    this.db
      .prepare(
        `INSERT INTO items (
           item_id, provider, institution_id, institution_name, accent_color,
           encrypted_access_token, status, last_error, last_synced_at, is_demo
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           provider = excluded.provider,
           institution_name = excluded.institution_name,
           accent_color = excluded.accent_color,
           encrypted_access_token = excluded.encrypted_access_token,
           status = excluded.status,
           last_error = excluded.last_error,
           last_synced_at = excluded.last_synced_at,
           is_demo = excluded.is_demo`,
      )
      .run(
        input.itemId,
        input.provider,
        input.itemId,
        input.label,
        input.accentColor ?? '#0ea5e9',
        finalToken,
        input.status ?? 'connected',
        input.lastError ?? null,
        finalLastSyncedAt,
        input.isDemo ? 1 : 0,
      );
  }

  /**
   * Executes a synchronous callback inside a SQLite transaction (supporting
   * re-entrant nesting via `SAVEPOINT`) so multi-row mutations commit atomically
   * or roll back cleanly.
   */
  public runInTransaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0;
    const spName = `pf_sp_${this.txDepth}`;
    this.db.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${spName}`);
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(
          isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`,
        );
      } catch {
        // Ignore secondary rollback error if transaction was already closed.
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  public getSimpleFinConnections(): Array<{
    itemId: string;
    label: string;
    accessUrl: string;
    lastSyncedAt: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT item_id, institution_name, encrypted_access_token, last_synced_at
         FROM items WHERE provider = 'simplefin' AND is_demo = 0`,
      )
      .all() as Array<{
      item_id: string;
      institution_name: string;
      encrypted_access_token: string | null;
      last_synced_at: string | null;
    }>;

    const out: Array<{
      itemId: string;
      label: string;
      accessUrl: string;
      lastSyncedAt: string | null;
    }> = [];
    for (const r of rows) {
      const accessUrl = decryptSecret(r.encrypted_access_token, this.masterKey);
      if (accessUrl) {
        out.push({
          itemId: r.item_id,
          label: r.institution_name,
          accessUrl,
          lastSyncedAt: r.last_synced_at,
        });
      } else if (r.encrypted_access_token) {
        const msg =
          'Could not decrypt stored SimpleFIN Access URL (master key mismatch or Keychain locked). Reconnect SimpleFIN with a fresh Setup Token.';
        console.error(`[personal-finance] ${msg} (itemId=${r.item_id})`);
        this.updateConnectionStatus(r.item_id, 'error', msg);
      }
    }
    return out;
  }

  /**
   * Returns any SimpleFIN connections currently in an error state with undecryptable
   * tokens so manual/startup sync calls can report actionable errors instead of
   * returning an empty result list.
   */
  public getFailedSimpleFinConnections(): Array<{
    itemId: string;
    label: string;
    lastError: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT item_id, institution_name, encrypted_access_token, last_error
         FROM items
         WHERE provider = 'simplefin' AND is_demo = 0`,
      )
      .all() as Array<{
      item_id: string;
      institution_name: string;
      encrypted_access_token: string | null;
      last_error: string | null;
    }>;

    const failed: Array<{ itemId: string; label: string; lastError: string }> = [];
    for (const r of rows) {
      if (!r.encrypted_access_token || !decryptSecret(r.encrypted_access_token, this.masterKey)) {
        failed.push({
          itemId: r.item_id,
          label: r.institution_name,
          lastError:
            r.last_error ||
            'Could not decrypt stored SimpleFIN Access URL. Reconnect SimpleFIN with a fresh Setup Token.',
        });
      }
    }
    return failed;
  }

  /**
   * Removes older SimpleFIN connection rows that were left with 0 accounts after
   * reconnecting with a fresh Setup Token migrated their accounts to `activeItemId`.
   */
  public pruneSupersededSimpleFinConnections(
    activeItemId: string,
    candidateItemIds: string[],
  ): number {
    // Only remove connections whose accounts were just migrated onto `activeItemId` and that are
    // now empty; never touch unrelated connections that merely have no accounts yet.
    const ids = [...new Set(candidateItemIds)].filter((id) => id && id !== activeItemId);
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `DELETE FROM items
         WHERE provider = 'simplefin'
           AND is_demo = 0
           AND item_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM accounts a WHERE a.item_id = items.item_id
           )`,
      )
      .run(...ids);
    return Number(res.changes ?? 0);
  }

  /** Returns the connection (`item_id`) an account currently belongs to, if it exists. */
  public getAccountItemId(accountId: string): string | null {
    const row = this.db
      .prepare('SELECT item_id FROM accounts WHERE account_id = ?')
      .get(accountId) as { item_id: string } | undefined;
    return row?.item_id ?? null;
  }

  public getAccountCurrency(accountId: string): string | undefined {
    const row = this.db.prepare('SELECT currency FROM accounts WHERE account_id = ?')
      .get(accountId) as { currency: string } | undefined;
    return row?.currency?.trim() || undefined;
  }

  /** Returns true if any brokerage holdings are stored for `accountId`. */
  public accountHasHoldings(accountId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM holdings WHERE account_id = ? LIMIT 1')
      .get(accountId) as { ok: number } | undefined;
    return Boolean(row);
  }

  /**
   * Returns the saved label for an existing connection so subsequent syncs
   * preserve user-provided labels instead of overwriting them with defaults.
   */
  public getConnectionLabel(itemId: string): string | null {
    const row = this.db
      .prepare('SELECT institution_name FROM items WHERE item_id = ?')
      .get(itemId) as { institution_name: string } | undefined;
    return row?.institution_name?.trim() || null;
  }

  /**
   * Returns the user-overridden classification for an account, if set.
   * Used during SimpleFIN sync to normalize balance signs against the effective type.
   */
  public getAccountTypeOverride(
    accountId: string,
  ): { type: AccountType; subtype: string } | null {
    const row = this.db
      .prepare(
        'SELECT type, subtype FROM accounts WHERE account_id = ? AND type_overridden = 1',
      )
      .get(accountId) as { type: AccountType; subtype: string } | undefined;
    return row ? { type: row.type, subtype: row.subtype } : null;
  }

  /**
   * Updates connection status and last error. Only advances `last_synced_at`
   * on successful (`connected`) syncs so transient failures do not delay
   * scheduled weekly auto-sync retries.
   */
  public updateConnectionStatus(
    itemId: string,
    status: 'connected' | 'error' | 'manual',
    lastError: string | null,
    touchSyncedAt = true,
  ): void {
    if (status === 'connected' && touchSyncedAt) {
      this.db
        .prepare('UPDATE items SET status = ?, last_error = ?, last_synced_at = ? WHERE item_id = ?')
        .run(status, lastError, new Date().toISOString(), itemId);
    } else {
      this.db
        .prepare('UPDATE items SET status = ?, last_error = ? WHERE item_id = ?')
        .run(status, lastError, itemId);
    }
  }

  public hasConnection(itemId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM items WHERE item_id = ? AND is_demo = 0').get(itemId));
  }

  public deleteConnection(itemId: string): void {
    this.db.prepare('DELETE FROM items WHERE item_id = ? AND is_demo = 0').run(itemId);
  }

  public upsertAccount(input: {
    accountId: string;
    itemId: string;
    institutionName?: string;
    accentColor?: string;
    name: string;
    officialName?: string | null;
    mask?: string | null;
    type: AccountType;
    subtype: string;
    currentBalance: number;
    rawBalance?: number | null;
    availableBalance?: number | null;
    creditLimit?: number | null;
    currency?: string;
    updatedAt?: string;
    snapshotDate?: string;
    statementBalanceDate?: string | null;
    isDemo?: boolean;
  }): void {
    // Preserve user's manual account-type classification and omitted optional fields across syncs.
    const existing = this.db
      .prepare(
        `SELECT type, subtype, type_overridden, official_name, mask,
                available_balance, credit_limit, raw_balance
         FROM accounts WHERE account_id = ?`,
      )
      .get(input.accountId) as
      | {
          type: AccountType;
          subtype: string;
          type_overridden: number;
          official_name: string | null;
          mask: string | null;
          available_balance: number | null;
          credit_limit: number | null;
          raw_balance: number | null;
        }
      | undefined;

    const keepOverride = existing?.type_overridden === 1;

    // When an account is re-synced under a different connection (e.g., after reconnecting
    // SimpleFIN with a fresh Setup Token), move its transactions along with it so removing
    // the old connection does not orphan or delete them.
    if (existing) {
      this.db
        .prepare('UPDATE transactions SET item_id = ? WHERE account_id = ? AND item_id != ?')
        .run(input.itemId, input.accountId, input.itemId);
    }
    const finalType = keepOverride ? existing.type : input.type;
    const finalSubtype = keepOverride ? existing.subtype : input.subtype;
    const finalOfficialName =
      input.officialName !== undefined ? input.officialName : (existing?.official_name ?? null);
    const finalMask = input.mask !== undefined ? input.mask : (existing?.mask ?? null);
    const finalAvailableBalance =
      input.availableBalance !== undefined
        ? input.availableBalance != null
          ? round2(input.availableBalance)
          : null
        : (existing?.available_balance ?? null);
    const finalCreditLimit =
      input.creditLimit !== undefined ? input.creditLimit : (existing?.credit_limit ?? null);
    const finalRawBalance =
      input.rawBalance !== undefined
        ? input.rawBalance != null
          ? round2(input.rawBalance)
          : null
        : (existing?.raw_balance ?? null);

    this.db
      .prepare(
        `INSERT INTO accounts (
           account_id, item_id, institution_name, accent_color, name, official_name,
           mask, type, subtype, type_overridden, current_balance, raw_balance,
           available_balance, credit_limit, currency, updated_at, is_demo, last_seen_at, statement_balance_date
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           item_id = excluded.item_id,
           institution_name = COALESCE(excluded.institution_name, accounts.institution_name),
           accent_color = COALESCE(excluded.accent_color, accounts.accent_color),
           name = excluded.name,
           official_name = excluded.official_name,
           mask = excluded.mask,
           type = excluded.type,
           subtype = excluded.subtype,
           current_balance = excluded.current_balance,
           raw_balance = excluded.raw_balance,
           available_balance = excluded.available_balance,
           credit_limit = excluded.credit_limit,
           currency = excluded.currency,
           updated_at = excluded.updated_at,
           statement_balance_date = excluded.statement_balance_date`,
      )
      .run(
        input.accountId,
        input.itemId,
        input.institutionName ?? null,
        input.accentColor ?? null,
        input.name,
        finalOfficialName,
        finalMask,
        finalType,
        finalSubtype,
        keepOverride ? 1 : 0,
        round2(input.currentBalance),
        finalRawBalance,
        finalAvailableBalance,
        finalCreditLimit != null ? round2(finalCreditLimit) : null,
        input.currency?.trim().toUpperCase() || 'USD',
        input.updatedAt ?? new Date().toISOString(),
        input.isDemo ? 1 : 0,
        new Date().toISOString(),
        input.statementBalanceDate ?? null,
      );

    // Record daily account balance snapshot keyed by the local observation date (`YYYY-MM-DD`)
    // rather than bank `balance-date` (which can lag by days/weeks on loans or brokerages and
    // scatter a single sync's portfolio across staggered historical dates).
    const recordedAt = new Date().toISOString();
    const snapshotDate = input.snapshotDate ?? localIsoDate();
    this.db
      .prepare(
        `INSERT INTO account_snapshots (
           account_id, snapshot_date, balance, available_balance, type, is_demo, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, snapshot_date) DO UPDATE SET
           balance = excluded.balance,
           available_balance = excluded.available_balance,
           type = excluded.type,
           recorded_at = excluded.recorded_at`,
      )
      .run(
        input.accountId,
        snapshotDate,
        round2(input.currentBalance),
        finalAvailableBalance,
        finalType,
        input.isDemo ? 1 : 0,
        recordedAt,
      );
  }

  /**
   * Allows the user to override an account's classification (e.g., marking a
   * bank-labeled account as `credit`, `loan`, or `investment`) and optionally
   * record or clear its credit limit so utilization calculates accurately.
   * Also updates historical `account_snapshots.type` so net worth history stays consistent.
   */
  public overrideAccountClassification(input: {
    accountId: string;
    type: AccountType;
    subtype?: string;
    creditLimit?: number | null;
  }): boolean {
    const defaultSub =
      input.type === 'depository'
        ? 'checking'
        : input.type === 'credit'
          ? 'credit card'
          : input.type === 'investment'
            ? 'brokerage'
            : input.type === 'loan'
              ? 'loan'
              : 'other';

    const subtype = input.subtype?.trim() || defaultSub;

    /** False when no live account matched (demo accounts cannot be reclassified). */
    return this.runInTransaction((): boolean => {
      const existing = this.db
        .prepare(
          `SELECT a.type, a.current_balance, a.raw_balance, i.provider
           FROM accounts a
           JOIN items i ON i.item_id = a.item_id
           WHERE a.account_id = ? AND a.is_demo = 0`,
        )
        .get(input.accountId) as
        | {
            type: AccountType;
            current_balance: number;
            raw_balance: number | null;
            provider: ProviderKind;
          }
        | undefined;
      if (!existing) return false;

      const normalizeFromRaw = (raw: number, targetType: AccountType): number => {
        const val =
          targetType === 'credit'
            ? -raw
            : targetType === 'loan'
              ? Math.abs(raw)
              : raw;
        return Object.is(val, -0) ? 0 : round2(val);
      };

      const prevType = existing.type;
      const isSimpleFinOrSigned =
        existing.provider === 'simplefin' || existing.raw_balance !== null;
      const rawCurrent =
        existing.raw_balance ??
        (prevType === 'credit'
          ? -existing.current_balance
          : prevType === 'loan'
            ? -Math.abs(existing.current_balance)
            : existing.current_balance);

      const nextBalance = isSimpleFinOrSigned
        ? normalizeFromRaw(rawCurrent, input.type)
        : input.type === 'loan'
          ? round2(Math.abs(existing.current_balance))
          : round2(existing.current_balance);

      // Persist inferred raw_balance on SimpleFIN accounts if NULL so chained
      // reclassifications (e.g., depository -> loan -> depository) stay lossless.
      const persistedRaw = isSimpleFinOrSigned ? round2(rawCurrent) : null;

      if (input.creditLimit !== undefined) {
        const normalizedLimit =
          input.creditLimit !== null &&
          Number.isFinite(input.creditLimit) &&
          input.creditLimit > 0
            ? round2(Math.abs(input.creditLimit))
            : null;
        this.db
          .prepare(
            `UPDATE accounts
             SET type = ?, subtype = ?, type_overridden = 1, current_balance = ?,
                 raw_balance = COALESCE(raw_balance, ?), credit_limit = ?
             WHERE account_id = ? AND is_demo = 0`,
          )
          .run(input.type, subtype, nextBalance, persistedRaw, normalizedLimit, input.accountId);
      } else {
        this.db
          .prepare(
            `UPDATE accounts
             SET type = ?, subtype = ?, type_overridden = 1, current_balance = ?,
                 raw_balance = COALESCE(raw_balance, ?)
             WHERE account_id = ? AND is_demo = 0`,
          )
          .run(input.type, subtype, nextBalance, persistedRaw, input.accountId);
      }

      // Update historical `account_snapshots` so Net Worth history stays consistent across
      // any reclassification sequence (including `credit <-> loan <-> depository` on SimpleFIN
      // accounts, without falsely negating positive user-entered manual account balances).
      if (isSimpleFinOrSigned && prevType !== input.type) {
        const snaps = this.db
          .prepare(
            'SELECT snapshot_date, balance FROM account_snapshots WHERE account_id = ? AND is_demo = 0',
          )
          .all(input.accountId) as Array<{ snapshot_date: string; balance: number }>;
        const updateSnap = this.db.prepare(
          'UPDATE account_snapshots SET type = ?, balance = ? WHERE account_id = ? AND snapshot_date = ? AND is_demo = 0',
        );
        for (const s of snaps) {
          const snapRaw =
            prevType === 'credit'
              ? -s.balance
              : prevType === 'loan'
                ? rawCurrent <= 0
                  ? -Math.abs(s.balance)
                  : Math.abs(s.balance)
                : s.balance;
          updateSnap.run(
            input.type,
            normalizeFromRaw(snapRaw, input.type),
            input.accountId,
            s.snapshot_date,
          );
        }
      } else if (!isSimpleFinOrSigned && input.type === 'loan' && prevType !== 'loan') {
        this.db
          .prepare(
            `UPDATE account_snapshots
             SET type = ?, balance = ABS(balance)
             WHERE account_id = ? AND is_demo = 0`,
          )
          .run(input.type, input.accountId);
      } else {
        this.db
          .prepare('UPDATE account_snapshots SET type = ? WHERE account_id = ? AND is_demo = 0')
          .run(input.type, input.accountId);
      }
      if (prevType === 'investment' || input.type === 'investment') {
        this.reconcileDividendReinvestments(0, input.accountId);
      }
      return true;
    });
  }

  public deleteAccount(accountId: string): void {
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM accounts WHERE account_id = ? AND is_demo = 0').run(accountId);
      // Clean up the manual bucket connection automatically once its last manual account is deleted.
      this.db
        .prepare(
          `DELETE FROM items
           WHERE item_id = 'manual_accounts_bucket'
             AND is_demo = 0
             AND NOT EXISTS (
               SELECT 1 FROM accounts WHERE item_id = 'manual_accounts_bucket'
             )`,
        )
        .run();
    });
  }

  /**
   * Sets a user's duplicate-account override for a live account:
   * - `'auto'` (NULL): let automatic duplicate detection decide
   * - `'keep'`: always include this account even if flagged as a duplicate
   * - `'hide'`: always exclude this account from Net Worth, holdings, and transactions
   */
  public setAccountDuplicateOverride(
    accountId: string,
    override: 'auto' | 'keep' | 'hide',
  ): void {
    const val = override === 'auto' ? null : override;
    const res = this.db
      .prepare('UPDATE accounts SET duplicate_override = ? WHERE account_id = ? AND is_demo = 0')
      .run(val, accountId);
    if (res.changes === 0) {
      throw new Error(`Account "${accountId}" was not found in live accounts.`);
    }
  }

  /**
   * Configures or clears the low-balance buffer threshold for a checking or
   * savings account (persisted across SimpleFIN syncs).
   */
  public setAccountBuffer(
    accountId: string,
    bufferLow: number | null,
    mode: DataMode = this.getDataMode(),
  ): void {
    const isDemo = mode === 'demo' ? 1 : 0;
    let normalized: number | null = null;
    if (bufferLow !== null && bufferLow !== undefined) {
      if (!Number.isFinite(bufferLow) || bufferLow < 0) {
        throw new Error('Buffer low value must be a non-negative number or null.');
      }
      normalized = round2(bufferLow);
    }
    const row = this.db
      .prepare('SELECT type FROM accounts WHERE account_id = ? AND is_demo = ?')
      .get(accountId, isDemo) as { type: AccountType } | undefined;
    if (!row) {
      throw new Error(`Account "${accountId}" was not found.`);
    }
    if (row.type !== 'depository') {
      throw new Error('Low-balance buffers can only be configured on checking or savings accounts.');
    }
    this.db
      .prepare('UPDATE accounts SET buffer_low = ? WHERE account_id = ? AND is_demo = ?')
      .run(normalized, accountId, isDemo);
  }

  /** Returns the user's configured pay schedule (defaults to auto-detection). */
  public getPaySchedule(): PayScheduleConfig {
    const raw = this.getSetting('pay_schedule');
    const defaults: PayScheduleConfig = {
      frequency: 'auto',
      dayOfWeek: 5, // Friday
      dayOfMonth1: 15,
      dayOfMonth2: 31, // Last day of month
    };
    if (!raw) return defaults;
    try {
      const parsed = JSON.parse(raw) as Partial<PayScheduleConfig>;
      const validFreq = new Set<PayFrequency>(['auto', 'weekly', 'biweekly', 'bimonthly', 'monthly']);
      const frequency: PayFrequency =
        parsed.frequency && validFreq.has(parsed.frequency) ? parsed.frequency : 'auto';
      const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
        typeof v === 'number' && Number.isFinite(v)
          ? Math.max(min, Math.min(max, Math.round(v)))
          : fallback;
      return {
        frequency,
        dayOfWeek: clampInt(parsed.dayOfWeek, 0, 6, 5),
        dayOfMonth1: clampInt(parsed.dayOfMonth1, 1, 31, 15),
        dayOfMonth2: clampInt(parsed.dayOfMonth2, 1, 31, 31),
      };
    } catch {
      return defaults;
    }
  }

  /** Persists the user's pay frequency and payday anchor settings. */
  public setPaySchedule(input: Partial<PayScheduleConfig>): PayScheduleConfig {
    const current = this.getPaySchedule();
    const validFreq = new Set<PayFrequency>(['auto', 'weekly', 'biweekly', 'bimonthly', 'monthly']);
    const frequency: PayFrequency =
      input.frequency && validFreq.has(input.frequency) ? input.frequency : current.frequency;
    const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v)
        ? Math.max(min, Math.min(max, Math.round(v)))
        : fallback;

    const next: PayScheduleConfig = {
      frequency,
      dayOfWeek: clampInt(input.dayOfWeek, 0, 6, current.dayOfWeek ?? 5),
      dayOfMonth1: clampInt(input.dayOfMonth1, 1, 31, current.dayOfMonth1 ?? 15),
      dayOfMonth2: clampInt(input.dayOfMonth2, 1, 31, current.dayOfMonth2 ?? 31),
    };
    if (next.frequency === 'bimonthly' && next.dayOfMonth1 === next.dayOfMonth2) {
      throw new Error('Bi-monthly pay requires two different days of the month.');
    }
    this.setSetting('pay_schedule', JSON.stringify(next));
    return next;
  }

  public upsertManualAccount(input: {
    accountId?: string;
    institutionName: string;
    name: string;
    mask?: string | null;
    type: AccountType;
    subtype: string;
    currentBalance: number;
    availableBalance?: number | null;
    creditLimit?: number | null;
  }): FinanceAccount {
    const itemId = 'manual_accounts_bucket';
    const now = new Date().toISOString();
    const accountId = input.accountId?.trim() || `manual_acc_${crypto.randomUUID()}`;
    const existing = this.db.prepare('SELECT item_id, is_demo FROM accounts WHERE account_id = ?')
      .get(accountId) as { item_id: string; is_demo: number } | undefined;
    if (existing && (existing.item_id !== itemId || existing.is_demo)) {
      throw new Error('Only a live manual account can be updated here.');
    }

    this.upsertConnection({
      itemId,
      provider: 'manual',
      label: 'Manual & Imported Accounts',
      accentColor: '#14b8a6',
      status: 'manual',
      lastSyncedAt: now,
      isDemo: false,
    });

    this.upsertAccount({
      accountId,
      itemId,
      institutionName: input.institutionName.trim() || 'Manual Account',
      accentColor: '#14b8a6',
      name: input.name.trim(),
      officialName: input.name.trim(),
      mask: input.mask === undefined ? undefined : input.mask?.trim() || null,
      type: input.type,
      subtype: input.subtype.trim() || input.type,
      currentBalance:
        input.type === 'loan'
          ? Math.abs(input.currentBalance)
          : Object.is(input.currentBalance, -0)
            ? 0
            : input.currentBalance,
      availableBalance: input.availableBalance,
      creditLimit: input.creditLimit == null || (Number.isFinite(input.creditLimit) && input.creditLimit > 0)
        ? input.creditLimit : null,
      currency: 'USD',
      updatedAt: now,
      isDemo: false,
    });

    this.setDataMode('live');
    const created = this.getAccounts('live', { includeExcluded: true }).find(
      (a) => a.accountId === accountId,
    );
    if (!created) throw new Error('Failed to retrieve created manual account.');
    return created;
  }

  // Manual balance saves already set last_seen_at via upsertAccount. Transaction-only
  // imports also count as activity but must preserve the actual balance timestamp.
  public recordManualImport(accountId: string): void {
    this.db.prepare(
      "UPDATE accounts SET last_seen_at = ? WHERE account_id = ? AND item_id = 'manual_accounts_bucket' AND is_demo = 0",
    ).run(new Date().toISOString(), accountId);
  }

  /**
   * Quick balance update for a live manual account: keeps every other field, saves the new
   * balance and writes today's snapshot so balance and net worth history stay correct.
   */
  public updateManualBalance(accountId: string, balance: number): FinanceAccount {
    if (!Number.isFinite(balance)) throw new Error('Enter a valid balance.');
    const acc = this.getAccounts('live', { includeExcluded: true }).find((a) => a.accountId === accountId);
    const row = this.db.prepare('SELECT item_id, is_demo FROM accounts WHERE account_id = ?')
      .get(accountId) as { item_id: string; is_demo: number } | undefined;
    if (!acc || !row || row.item_id !== 'manual_accounts_bucket' || row.is_demo) {
      throw new Error('Only a live manual account balance can be updated here.');
    }
    return this.upsertManualAccount({
      accountId,
      institutionName: acc.institutionName ?? 'Manual Account',
      name: acc.name,
      type: acc.type,
      subtype: acc.subtype ?? acc.type,
      currentBalance: balance,
    });
  }

  public clearAccountHoldings(accountId: string): void {
    this.db.prepare('DELETE FROM holdings WHERE account_id = ? AND is_demo = 0').run(accountId);
  }

  public upsertHolding(input: {
    holdingId: string;
    accountId: string;
    symbol: string;
    description: string;
    shares: number;
    marketValue: number;
    costBasis?: number | null;
    purchasePrice?: number | null;
    currentPrice?: number | null;
    dayChange?: number | null;
    dayChangePct?: number | null;
    priceUpdatedAt?: string | null;
    priceSource?: 'yahoo' | 'simplefin' | null;
    currency?: string;
    isDemo?: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO holdings (
           holding_id, account_id, symbol, description, shares, market_value,
           cost_basis, purchase_price, current_price, day_change, day_change_pct,
           price_updated_at, price_source, currency, is_demo
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(holding_id) DO UPDATE SET
           symbol = excluded.symbol,
           description = excluded.description,
           shares = excluded.shares,
           market_value = excluded.market_value,
           cost_basis = excluded.cost_basis,
           purchase_price = excluded.purchase_price,
           current_price = excluded.current_price,
           day_change = excluded.day_change,
           day_change_pct = excluded.day_change_pct,
           price_updated_at = excluded.price_updated_at,
           price_source = excluded.price_source,
           currency = excluded.currency`,
      )
      .run(
        input.holdingId,
        input.accountId,
        input.symbol.trim().toUpperCase() || 'POS',
        input.description.trim() || input.symbol,
        input.shares,
        round2(input.marketValue),
        input.costBasis != null ? round2(input.costBasis) : null,
        input.purchasePrice != null ? round2(input.purchasePrice) : null,
        input.currentPrice != null ? input.currentPrice : null,
        input.dayChange != null ? input.dayChange : null,
        input.dayChangePct != null ? round2(input.dayChangePct) : null,
        input.priceUpdatedAt ?? null,
        input.priceSource ?? null,
        input.currency?.trim().toUpperCase() || 'USD',
        input.isDemo ? 1 : 0,
      );
  }

  /**
   * Applies live market quotes to stored holdings and adjusts each affected
   * investment account's balance + today's snapshot by the net valuation delta.
   */
  public applyLiveQuotes(
    quotes: Map<string, LiveQuote>,
    mode: DataMode = this.getDataMode(),
  ): { updatedHoldings: number; updatedAccounts: number } {
    if (quotes.size === 0 || mode === 'demo') {
      return { updatedHoldings: 0, updatedAccounts: 0 };
    }

    let updatedHoldings = 0;
    const accountDeltas = new Map<string, number>();

    this.runInTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT holding_id, account_id, symbol, shares, market_value, currency
           FROM holdings
           WHERE is_demo = 0 AND shares > 0 AND COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD'
             AND account_id IN (SELECT account_id FROM accounts WHERE COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD')`,
        )
        .all() as Array<{
        holding_id: string;
        account_id: string;
        symbol: string;
        shares: number;
        market_value: number;
        currency: string;
      }>;

      const updateHolding = this.db.prepare(
        `UPDATE holdings
         SET market_value = ?,
             current_price = ?,
             day_change = ?,
             day_change_pct = ?,
             price_updated_at = ?,
             price_source = 'yahoo'
         WHERE holding_id = ?`,
      );

      for (const r of rows) {
        const quote = quotes.get(r.symbol.trim().toUpperCase());
        if (!quote) continue;
        if ((r.currency || 'USD').toUpperCase() !== quote.currency) continue;
        if (!isSaneLivePrice(quote.price, r.shares, r.market_value)) continue;

        const newMarketValue = round2(r.shares * quote.price);
        const delta = newMarketValue - r.market_value;
        updateHolding.run(
          newMarketValue,
          quote.price,
          quote.dayChange,
          quote.dayChangePct,
          quote.asOf,
          r.holding_id,
        );
        updatedHoldings++;
        if (Math.abs(delta) >= 0.005) {
          accountDeltas.set(r.account_id, (accountDeltas.get(r.account_id) ?? 0) + delta);
        }
      }

      const nowIso = new Date().toISOString();
      const today = isoDateDaysAgo(0);
      const getAcc = this.db.prepare(
        'SELECT current_balance, available_balance, type FROM accounts WHERE account_id = ?',
      );
      const updateAcc = this.db.prepare(
        'UPDATE accounts SET current_balance = ?, updated_at = ? WHERE account_id = ?',
      );
      const upsertSnap = this.db.prepare(
        `INSERT INTO account_snapshots (
           account_id, snapshot_date, balance, available_balance, type, is_demo, recorded_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(account_id, snapshot_date) DO UPDATE SET
           balance = excluded.balance,
           recorded_at = excluded.recorded_at`,
      );

      for (const [accountId, delta] of accountDeltas) {
        const acc = getAcc.get(accountId) as
          | { current_balance: number; available_balance: number | null; type: string }
          | undefined;
        if (!acc) continue;
        const newBal = round2(acc.current_balance + delta);
        updateAcc.run(newBal, nowIso, accountId);
        upsertSnap.run(accountId, today, newBal, acc.available_balance, acc.type, nowIso);
      }
    });

    return { updatedHoldings, updatedAccounts: accountDeltas.size };
  }

  private isDeletedCategory(category: string, isDemo: number): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM user_categories WHERE is_demo = ? AND kind = 'deleted' AND name = ?")
        .get(isDemo, category),
    );
  }

  /**
   * Re-runs the built-in categorizer over every stored transaction in a mode, then re-applies
   * pattern rules on top. Categories the user set by hand, exact merchant rules and a CSV's own
   * Category column (all `category_overridden = 1`) are kept unless `resetManual` is set, which
   * clears hand-set categories (except on imported-file rows, whose category may be the CSV's)
   * and then re-applies exact merchant rules. With `dryRun` nothing is saved: the whole run is
   * rolled back after counting, so the preview matches what applying would do.
   */
  public recategorizeTransactions(opts: { isDemo: number; resetManual?: boolean; dryRun?: boolean }): RecategorizeResult {
    const { isDemo } = opts;
    const DRY_RUN = Symbol('dry-run');
    let result: RecategorizeResult | null = null;
    const snapshot = () =>
      new Map(
        (
          this.db
            .prepare('SELECT transaction_id, category, category_overridden FROM transactions WHERE is_demo = ?')
            .all(isDemo) as Array<{ transaction_id: string; category: string; category_overridden: number }>
        ).map((r) => [r.transaction_id, r]),
      );
    try {
      this.runInTransaction(() => {
        const before = snapshot();
        let clearedManual = 0;
        if (opts.resetManual) {
          clearedManual = Number(
            this.db
              .prepare(
                `UPDATE transactions SET category_overridden = 0
                 WHERE is_demo = ? AND category_overridden = 1 AND transaction_id NOT LIKE 'imp\\_%' ESCAPE '\\'`,
              )
              .run(isDemo).changes,
          );
          const rules = this.db
            .prepare('SELECT merchant_key, category FROM merchant_category_rules WHERE is_demo = ?')
            .all(isDemo) as Array<{ merchant_key: string; category: string }>;
          const applyRule = this.db.prepare(
            `UPDATE transactions SET category = ?, category_overridden = 1
             WHERE is_demo = ? AND pf_lower(TRIM(merchant_name)) = ?`,
          );
          for (const r of rules) applyRule.run(r.category, isDemo, r.merchant_key);
        }

        const deleted = new Set(
          (
            this.db
              .prepare("SELECT name FROM user_categories WHERE is_demo = ? AND kind = 'deleted'")
              .all(isDemo) as Array<{ name: string }>
          ).map((r) => r.name),
        );
        const rows = this.db
          .prepare(
            `SELECT t.transaction_id, t.name, t.merchant_name, t.amount, a.type AS account_type
             FROM transactions t
             LEFT JOIN accounts a ON a.account_id = t.account_id
             WHERE t.is_demo = ? AND t.category_overridden = 0`,
          )
          .all(isDemo) as Array<{
          transaction_id: string;
          name: string;
          merchant_name: string;
          amount: number;
          account_type: string | null;
        }>;
        const update = this.db.prepare('UPDATE transactions SET category = ? WHERE transaction_id = ?');
        for (const r of rows) {
          const text = [r.merchant_name, r.name].filter(Boolean).join(' ');
          const category = categorizeMerchant(text, r.amount, r.account_type ?? undefined);
          update.run(deleted.has(category) ? 'Other' : category, r.transaction_id);
        }
        this.reconcileDividendReinvestments(isDemo);
        // Re-apply pattern rules on top of the fresh built-in categories.
        this.patternRules.applyAll(isDemo);

        const after = snapshot();
        const transitions = new Map<string, RecategorizeTransition>();
        const changedIds: string[] = [];
        for (const [id, b] of before) {
          const a = after.get(id);
          if (!a || a.category === b.category) continue;
          changedIds.push(id);
          const key = `${b.category}\u0000${a.category}`;
          const t = transitions.get(key) ?? { from: b.category, to: a.category, count: 0 };
          t.count++;
          transitions.set(key, t);
        }
        const sampleIds = changedIds.slice(0, 400);
        const samples = sampleIds.length
          ? (
              this.db
                .prepare(
                  `SELECT transaction_id, date, merchant_name, name, amount FROM transactions
                   WHERE transaction_id IN (${sampleIds.map(() => '?').join(',')})
                   ORDER BY date DESC LIMIT 15`,
                )
                .all(...sampleIds) as Array<{
                transaction_id: string;
                date: string;
                merchant_name: string;
                name: string;
                amount: number;
              }>
            ).map((r) => ({
              transactionId: r.transaction_id,
              date: r.date,
              merchantName: r.merchant_name || r.name,
              amount: r.amount,
              from: before.get(r.transaction_id)?.category ?? '',
              to: after.get(r.transaction_id)?.category ?? '',
            }))
          : [];
        let kept = 0;
        for (const a of after.values()) if (a.category_overridden === 1) kept++;
        let otherBefore = 0;
        let otherAfter = 0;
        for (const b of before.values()) if (b.category === 'Other') otherBefore++;
        for (const a of after.values()) if (a.category === 'Other') otherAfter++;
        result = {
          scanned: before.size,
          changed: changedIds.length,
          keptManual: kept,
          clearedManual,
          otherBefore,
          otherAfter,
          transitions: [...transitions.values()].sort((x, y) => y.count - x.count).slice(0, 12),
          samples,
          applied: !opts.dryRun,
        };
        if (opts.dryRun) throw DRY_RUN;
      });
    } catch (err) {
      if (err !== DRY_RUN) throw err;
    }
    return result as unknown as RecategorizeResult;
  }

  /** date|amount|merchant keys of rows that did not come from a statement import (bank-synced or manual). */
  public getBankFedTransactionCounts(accountId: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT date, amount, merchant_name FROM transactions
         WHERE account_id = ? AND is_demo = 0
           AND transaction_id NOT LIKE 'imp!_%' ESCAPE '!' AND transaction_id NOT LIKE 'ofx!_%' ESCAPE '!'`,
      )
      .all(accountId) as Array<{ date: string; amount: number; merchant_name: string }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.date}|${row.amount.toFixed(2)}|${row.merchant_name.toLowerCase().trim()}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  public hasAccountTransaction(accountId: string, transactionId: string): boolean {
    return Boolean(this.db
      .prepare('SELECT 1 FROM transactions WHERE transaction_id = ? AND account_id = ?')
      .get(transactionId, accountId));
  }

  public getStatementBalanceDate(accountId: string): string | null {
    const account = this.db.prepare('SELECT statement_balance_date FROM accounts WHERE account_id = ?')
      .get(accountId) as { statement_balance_date: string | null } | undefined;
    return account?.statement_balance_date ?? null;
  }

  public getLatestPostedTransactionDate(accountId: string): string | null {
    const row = this.db.prepare(
      'SELECT MAX(date) AS date FROM transactions WHERE account_id = ? AND is_demo = 0 AND pending = 0',
    ).get(accountId) as { date: string | null };
    return row.date;
  }

  /**
   * Pairs same-account, same-fund opposite-sign transactions on investment accounts
   * (such as Vanguard DRIP entries synced via SimpleFIN) into a single positive
   * dividend row while keeping the offsetting negative row in SQLite for sync dedup.
   */
  public reconcileDividendReinvestments(isDemo: number, accountId?: string): void {
    this.runInTransaction(() => {
      const deleted = new Set(
        (
          this.db
            .prepare("SELECT name FROM user_categories WHERE is_demo = ? AND kind = 'deleted'")
            .all(isDemo) as Array<{ name: string }>
        ).map((r) => r.name),
      );
      const params: Array<string | number> = [isDemo];
      const accountFilter = accountId ? 'AND t.account_id = ?' : '';
      if (accountId) params.push(accountId);

      const rows = this.db
        .prepare(
          `SELECT t.transaction_id, t.account_id, t.date, t.name, t.merchant_name,
                  t.amount, t.category, t.category_overridden, t.pending, t.drip_role,
                  a.type AS account_type,
                  EXISTS (
                    SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = t.transaction_id
                  ) AS has_splits
           FROM transactions t
           JOIN accounts a ON a.account_id = t.account_id
           WHERE t.is_demo = ? ${accountFilter}
             AND (a.type = 'investment' OR t.drip_role IS NOT NULL)`,
        )
        .all(...params) as Array<{
        transaction_id: string;
        account_id: string;
        date: string;
        name: string;
        merchant_name: string;
        amount: number;
        category: string;
        category_overridden: number;
        pending: number;
        drip_role: string | null;
        account_type: string;
        has_splits: number;
      }>;

      if (rows.length === 0) return;

      const byAccount = new Map<string, typeof rows>();
      for (const r of rows) {
        const list = byAccount.get(r.account_id) ?? [];
        list.push(r);
        byAccount.set(r.account_id, list);
      }

      const toEpochDays = (isoDate: string): number =>
        Math.round(new Date(`${isoDate}T12:00:00Z`).getTime() / 86_400_000);

      const desiredRoles = new Map<string, 'dividend' | 'reinvestment' | null>();
      for (const r of rows) desiredRoles.set(r.transaction_id, null);

      for (const accRows of byAccount.values()) {
        if (accRows[0].account_type !== 'investment') continue;
        const posByKey = new Map<string, typeof rows>();
        const negByKey = new Map<string, typeof rows>();

        for (const r of accRows) {
          if (r.pending !== 0 || r.amount === 0 || r.has_splits !== 0) continue;
          if (
            r.category_overridden === 1 &&
            r.category !== 'Transfer' &&
            r.category !== 'Income'
          ) {
            continue;
          }
          const securityKey = normalizeDripSecurityKey(r.name, r.merchant_name);
          if (!securityKey) continue;
          const cents = Math.round(Math.abs(r.amount) * 100);
          if (cents <= 0) continue;
          const key = `${cents}|${securityKey}`;
          const target = r.amount > 0 ? posByKey : negByKey;
          const list = target.get(key) ?? [];
          list.push(r);
          target.set(key, list);
        }

        for (const [key, positives] of posByKey) {
          const negatives = negByKey.get(key);
          if (!negatives?.length) continue;
          positives.sort((a, b) => a.date.localeCompare(b.date) || a.transaction_id.localeCompare(b.transaction_id));
          // Latest first, so pop() takes the earliest unused row of a day.
          negatives.sort((a, b) => b.date.localeCompare(a.date) || b.transaction_id.localeCompare(a.transaction_id));
          const negativesByDay = new Map<number, typeof rows>();
          for (const neg of negatives) {
            const day = toEpochDays(neg.date);
            const list = negativesByDay.get(day) ?? [];
            list.push(neg);
            negativesByDay.set(day, list);
          }

          const usedPos = new Set<string>();

          // Pass 1: exact same calendar date; Pass 2: 1 day apart.
          for (const offsets of [[0], [-1, 0, 1]]) {
            for (const pos of positives) {
              if (usedPos.has(pos.transaction_id)) continue;
              const posDay = toEpochDays(pos.date);
              const day = offsets.map((offset) => posDay + offset).find((d) => negativesByDay.get(d)?.length);
              const match = day === undefined ? undefined : negativesByDay.get(day)!.pop();
              if (match) {
                usedPos.add(pos.transaction_id);
                desiredRoles.set(pos.transaction_id, 'dividend');
                desiredRoles.set(match.transaction_id, 'reinvestment');
              }
            }
          }
        }
      }

      const updateRole = this.db.prepare('UPDATE transactions SET drip_role = ? WHERE transaction_id = ?');
      const updateRoleAndCategory = this.db.prepare(
        'UPDATE transactions SET drip_role = ?, category = ? WHERE transaction_id = ?',
      );

      for (const r of rows) {
        const desired = desiredRoles.get(r.transaction_id) ?? null;
        if (desired === 'dividend') {
          const needsCategory = r.category_overridden === 0 && r.category !== 'Income' && !deleted.has('Income');
          if (r.drip_role !== 'dividend' || needsCategory) {
            if (needsCategory) {
              updateRoleAndCategory.run('dividend', 'Income', r.transaction_id);
            } else {
              updateRole.run('dividend', r.transaction_id);
            }
          }
        } else if (desired === 'reinvestment') {
          if (r.drip_role !== 'reinvestment') {
            updateRole.run('reinvestment', r.transaction_id);
          }
        } else if (r.drip_role !== null) {
          if (r.drip_role === 'dividend' && r.category_overridden === 0 && r.category === 'Income') {
            const text = [r.merchant_name, r.name].filter(Boolean).join(' ');
            const fallback = categorizeMerchant(text, r.amount, r.account_type);
            updateRoleAndCategory.run(null, deleted.has(fallback) ? 'Other' : fallback, r.transaction_id);
          } else {
            updateRole.run(null, r.transaction_id);
          }
        }
      }
    });
  }

  public upsertTransaction(input: {
    transactionId: string;
    accountId: string;
    itemId: string;
    date: string;
    name: string;
    merchantName: string;
    amount: number;
    category: string;
    pending?: boolean;
    paymentChannel?: string;
    /** Category came from the source statement itself (e.g., a CSV Category column). */
    categoryOverridden?: boolean;
    isDemo?: boolean;
  }): void {
    if (!(Math.abs(input.amount) <= MAX_MONEY)) throw new Error('Transaction amount is out of range.');
    const isDemoInt = input.isDemo ? 1 : 0;
    const merchantKey = input.merchantName.trim().toLowerCase();
    const rule = merchantKey
      ? (this.db
          .prepare(
            'SELECT category, exclude_from_spending FROM merchant_category_rules WHERE merchant_key = ? AND is_demo = ?',
          )
          .get(merchantKey, isDemoInt) as
          | { category: string; exclude_from_spending: number }
          | undefined)
      : undefined;

    const effectiveCategory =
      rule?.category ||
      (input.category && !this.isDeletedCategory(input.category, isDemoInt)
        ? input.category
        : 'Other');
    const effectiveOverridden = rule || input.categoryOverridden ? 1 : 0;
    const effectiveExcluded = rule?.exclude_from_spending ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO transactions (
           transaction_id, account_id, item_id, date, name, merchant_name,
           amount, category, pending, payment_channel, is_demo,
           category_overridden, exclude_from_spending
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(transaction_id) DO UPDATE SET
           item_id = excluded.item_id,
           date = excluded.date,
           name = excluded.name,
           merchant_name = excluded.merchant_name,
           amount = excluded.amount,
           category = CASE
             WHEN transactions.category_overridden = 1 THEN transactions.category
             ELSE excluded.category
           END,
           category_overridden = MAX(transactions.category_overridden, excluded.category_overridden),
           pending = excluded.pending,
           payment_channel = excluded.payment_channel`,
      )
      .run(
        input.transactionId,
        input.accountId,
        input.itemId,
        input.date,
        // Every dashboard load matches text rules against stored names, so keep them short.
        input.name.slice(0, MAX_DESCRIPTION_CHARS),
        input.merchantName,
        round2(input.amount),
        effectiveCategory,
        input.pending ? 1 : 0,
        input.paymentChannel ?? 'other',
        isDemoInt,
        effectiveOverridden,
        effectiveExcluded,
      );
    this.patternRules.applyToTransaction(input.transactionId);
  }

  /**
   * A bank can post a pending charge under a new id. Before the old pending row is pruned, move the
   * user's category, note, tags, exclusion and splits to the single posted row that matches it
   * (same account, merchant and amount, within 10 days), so those edits are not silently lost.
   */
  private carryPendingEditsToPosted(accountId: string, activePendingIds: string[]): void {
    const placeholders = activePendingIds.map(() => '?').join(', ');
    const stale = this.db
      .prepare(
        `SELECT transaction_id, date, merchant_name, amount, category, category_overridden, note, tags, exclude_from_spending
         FROM transactions
         WHERE account_id = ? AND is_demo = 0 AND pending = 1
           ${activePendingIds.length ? `AND transaction_id NOT IN (${placeholders})` : ''}
           AND (category_overridden = 1 OR note IS NOT NULL OR tags IS NOT NULL OR exclude_from_spending = 1
                OR EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = transactions.transaction_id))`,
      )
      .all(accountId, ...activePendingIds) as Array<{
      transaction_id: string; date: string; merchant_name: string; amount: number; category: string;
      category_overridden: number; note: string | null; tags: string | null; exclude_from_spending: number;
    }>;
    for (const p of stale) {
      const candidates = this.db
        .prepare(
          `SELECT transaction_id FROM transactions
           WHERE account_id = ? AND is_demo = 0 AND pending = 0 AND transaction_id <> ?
             AND amount = ? AND pf_lower(merchant_name) = pf_lower(?)
             AND ABS(julianday(date) - julianday(?)) <= 10
             AND category_overridden = 0 AND note IS NULL AND tags IS NULL AND exclude_from_spending = 0
             AND NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = transactions.transaction_id)`,
        )
        .all(accountId, p.transaction_id, p.amount, p.merchant_name, p.date) as Array<{ transaction_id: string }>;
      if (candidates.length !== 1) continue;
      const target = candidates[0].transaction_id;
      this.db
        .prepare(
          `UPDATE transactions SET category = CASE WHEN ? = 1 THEN ? ELSE category END,
             category_overridden = ?, note = ?, tags = ?, exclude_from_spending = ?
           WHERE transaction_id = ?`,
        )
        .run(p.category_overridden, p.category, p.category_overridden, p.note, p.tags, p.exclude_from_spending, target);
      this.db.prepare('UPDATE transaction_splits SET transaction_id = ? WHERE transaction_id = ?').run(target, p.transaction_id);
    }
  }

  /**
   * Removes stale pending transactions for a live account that are no longer
   * present in the latest SimpleFIN sync (e.g., when a bank assigns a new
   * transaction ID upon posting). Call after upserting the fresh transactions.
   */
  public pruneStalePendingTransactions(accountId: string, activePendingIds: string[]): number {
    this.carryPendingEditsToPosted(accountId, activePendingIds);
    if (activePendingIds.length === 0) {
      const res = this.db
        .prepare('DELETE FROM transactions WHERE account_id = ? AND is_demo = 0 AND pending = 1')
        .run(accountId);
      return Number(res.changes ?? 0);
    }

    const placeholders = activePendingIds.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `DELETE FROM transactions
         WHERE account_id = ? AND is_demo = 0 AND pending = 1
           AND transaction_id NOT IN (${placeholders})`,
      )
      .run(accountId, ...activePendingIds);
    return Number(res.changes ?? 0);
  }

  // -------------------------------------------------------------------------
  // Read Queries & Financial Analytics
  // -------------------------------------------------------------------------

  /**
   * Returns per-account transaction counts and earliest/latest transaction dates
   * for the specified data mode (used by `--backfill` before/after reporting).
   */
  public getAccountTransactionDateRanges(mode: DataMode = 'live'): Array<{
    accountId: string;
    institutionName: string;
    name: string;
    type: AccountType;
    subtype: string;
    transactionCount: number;
    earliestDate: string | null;
    latestDate: string | null;
  }> {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT a.account_id,
                COALESCE(a.institution_name, 'Connected Bank') AS institution_name,
                a.name,
                a.type,
                a.subtype,
                COUNT(t.transaction_id) AS transaction_count,
                MIN(t.date) AS earliest_date,
                MAX(t.date) AS latest_date
         FROM accounts a
         LEFT JOIN transactions t
           ON t.account_id = a.account_id AND t.is_demo = ?
         WHERE a.is_demo = ?
         GROUP BY a.account_id
         ORDER BY institution_name ASC, a.name ASC`,
      )
      .all(isDemo, isDemo) as Array<{
      account_id: string;
      institution_name: string;
      name: string;
      type: AccountType;
      subtype: string;
      transaction_count: number;
      earliest_date: string | null;
      latest_date: string | null;
    }>;

    return rows.map((r) => ({
      accountId: r.account_id,
      institutionName: r.institution_name,
      name: r.name,
      type: r.type,
      subtype: r.subtype,
      transactionCount: Number(r.transaction_count ?? 0),
      earliestDate: r.earliest_date ?? null,
      latestDate: r.latest_date ?? null,
    }));
  }

  public getConnections(mode: DataMode = this.getDataMode()): LinkedConnection[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT i.item_id, i.provider, i.institution_name AS label, i.accent_color,
                i.status, i.last_error, i.last_synced_at, i.is_demo,
                COUNT(a.account_id) AS account_count
         FROM items i
         LEFT JOIN accounts a ON a.item_id = i.item_id
         WHERE i.is_demo = ?
         GROUP BY i.item_id
         ORDER BY i.provider ASC, i.institution_name ASC`,
      )
      .all(isDemo) as Array<{
      item_id: string;
      provider: ProviderKind;
      label: string;
      accent_color: string;
      status: 'connected' | 'error' | 'manual';
      last_error: string | null;
      last_synced_at: string | null;
      is_demo: number;
      account_count: number;
    }>;

    return rows.map((r) => ({
      itemId: r.item_id,
      provider: r.provider,
      label: r.label,
      accentColor: r.accent_color,
      status: r.status,
      lastError: r.last_error,
      lastSyncedAt: r.last_synced_at,
      accountCount: r.account_count,
      isDemo: r.is_demo === 1,
    }));
  }

  // Read the persisted currencies so existing imports and older syncs also surface the warning.
  public getCurrencyWarning(mode: DataMode = this.getDataMode()): string | null {
    const isDemo = mode === 'demo' ? 1 : 0;
    const counts = this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM accounts WHERE is_demo = ? AND COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') <> 'USD') AS accounts,
             (SELECT COUNT(*) FROM holdings h JOIN accounts a ON a.account_id = h.account_id
              WHERE h.is_demo = ? AND COALESCE(NULLIF(UPPER(TRIM(a.currency)), ''), 'USD') = 'USD'
                AND COALESCE(NULLIF(UPPER(TRIM(h.currency)), ''), 'USD') <> 'USD') AS holdings
    `).get(isDemo, isDemo) as { accounts: number; holdings: number };
    if (!counts.accounts && !counts.holdings) return null;
    const excluded = [
      counts.accounts && `${counts.accounts} non-USD account(s) and their history`,
      counts.holdings && `${counts.holdings} non-USD holding(s) in USD accounts`,
    ].filter(Boolean).join(' and ');
    return `USD only. Excluded ${excluded}. Data is retained without currency conversion.`;
  }

  /**
   * Loads accounts for the given mode and runs automatic duplicate-account
   * detection (e.g., joint Vanguard/bank accounts accessible from two separate
   * logins in SimpleFIN). Excluded duplicates are omitted by default unless
   * `options.includeExcluded` is true.
   */
  public getAccounts(
    mode: DataMode = this.getDataMode(),
    options?: { includeExcluded?: boolean },
  ): FinanceAccount[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT a.account_id, a.item_id, i.provider,
                COALESCE(a.institution_name, i.institution_name) AS institution_name,
                COALESCE(a.accent_color, i.accent_color) AS accent_color,
                a.name, a.official_name, a.mask, a.type, a.subtype, a.type_overridden,
                a.current_balance, a.available_balance, a.credit_limit,
                a.currency, a.updated_at, a.is_demo, a.duplicate_override, a.buffer_low,
                a.last_seen_at, i.last_synced_at AS item_last_synced_at,
                (SELECT MAX(t.date) FROM transactions t WHERE t.account_id = a.account_id AND t.is_demo = a.is_demo) AS latest_txn_date
         FROM accounts a
         JOIN items i ON i.item_id = a.item_id
         WHERE a.is_demo = ? AND COALESCE(NULLIF(UPPER(TRIM(a.currency)), ''), 'USD') = 'USD'
         ORDER BY
           CASE a.type
             WHEN 'depository' THEN 1
             WHEN 'credit' THEN 2
             WHEN 'investment' THEN 3
             WHEN 'loan' THEN 4
             ELSE 5
           END,
           institution_name ASC,
           a.current_balance DESC`,
      )
      .all(isDemo) as Array<{
      account_id: string;
      item_id: string;
      provider: ProviderKind;
      institution_name: string;
      accent_color: string;
      name: string;
      official_name: string | null;
      mask: string | null;
      type: AccountType;
      subtype: string;
      type_overridden: number;
      current_balance: number;
      available_balance: number | null;
      credit_limit: number | null;
      currency: string;
      updated_at: string;
      is_demo: number;
      duplicate_override: DuplicateOverride | null;
      buffer_low: number | null;
      last_seen_at: string | null;
      item_last_synced_at: string | null;
      latest_txn_date: string | null;
    }>;

    const accounts: FinanceAccount[] = rows.map((r) => ({
      accountId: r.account_id,
      itemId: r.item_id,
      provider: r.provider,
      institutionName: r.institution_name,
      accentColor: r.accent_color,
      name: r.name,
      officialName: r.official_name,
      mask: r.mask,
      type: r.type,
      subtype: r.subtype,
      typeOverridden: r.type_overridden === 1,
      currentBalance: round2(r.current_balance),
      availableBalance: r.available_balance != null ? round2(r.available_balance) : null,
      creditLimit: r.credit_limit != null ? round2(r.credit_limit) : null,
      currency: r.currency?.trim().toUpperCase() || 'USD',
      updatedAt: r.updated_at,
      ...(r.provider === 'manual' && r.last_seen_at ? { lastManualActivityAt: r.last_seen_at } : {}),
      latestTransactionDate: r.latest_txn_date ?? null,
      isDemo: r.is_demo === 1,
      duplicateOverride:
        r.duplicate_override === 'keep' || r.duplicate_override === 'hide'
          ? r.duplicate_override
          : null,
      duplicateOfAccountId: null,
      duplicateOfAccountName: null,
      duplicateReason: null,
      isExcluded: r.duplicate_override === 'hide',
      bufferLow: r.buffer_low != null ? round2(r.buffer_low) : null,
    }));

    if (mode === 'live' && accounts.length >= 2) {
      this.annotateDuplicateAccounts(accounts);
    }

    for (const acc of accounts) {
      if (acc.duplicateOverride === 'hide' && !acc.duplicateReason) {
        acc.duplicateReason = 'Manually excluded';
      }
    }

    // Closed/unlinked SimpleFIN accounts stop appearing in sync responses. After 14 days of
    // absence (while the connection itself synced within the last 3 days), exclude them from
    // net worth until the user explicitly keeps them, instead of carrying a stale balance forever.
    if (mode === 'live') {
      const nowMs = Date.now();
      const rowById = new Map(rows.map((r) => [r.account_id, r]));
      for (const acc of accounts) {
        const r = rowById.get(acc.accountId);
        if (!r || r.provider !== 'simplefin' || acc.duplicateOverride === 'keep' || acc.isExcluded) continue;
        const seenMs = r.last_seen_at ? Date.parse(r.last_seen_at) : NaN;
        const syncedMs = r.item_last_synced_at ? Date.parse(r.item_last_synced_at) : NaN;
        if (
          Number.isFinite(seenMs) &&
          Number.isFinite(syncedMs) &&
          nowMs - seenMs > 14 * 86_400_000 &&
          nowMs - syncedMs < 3 * 86_400_000
        ) {
          acc.isExcluded = true;
          acc.isStale = true;
          acc.duplicateReason =
            'Not returned by SimpleFIN for 14+ days. It may be closed or unlinked, or its bank may need re-login. Include it to keep it in Net Worth.';
        }
      }
    }

    return options?.includeExcluded ? accounts : accounts.filter((a) => !a.isExcluded);
  }

  /**
   * Identifies duplicate accounts (such as joint Vanguard investment accounts
   * exposed under two separate household logins) using mask, account type,
   * bag-of-words name similarity, and balance proximity, then picks a stable
   * primary copy per duplicate group.
   */
  private annotateDuplicateAccounts(accounts: FinanceAccount[]): void {
    const STOP_WORDS = new Set(['account', 'acct', 'the', 'and', 'of', 'for']);
    const tokenize = (raw: string): Set<string> => {
      const cleaned = raw
        .toLowerCase()
        .replace(/\b\d{4}\b/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      const tokens = new Set<string>();
      for (const tok of cleaned.split(/\s+/)) {
        if (tok.length >= 2 && !STOP_WORDS.has(tok)) tokens.add(tok);
      }
      return tokens;
    };

    const jaccard = (a: Set<string>, b: Set<string>): number => {
      if (a.size === 0 || b.size === 0) return 0;
      let intersect = 0;
      for (const t of a) if (b.has(t)) intersect++;
      const union = a.size + b.size - intersect;
      return union > 0 ? intersect / union : 0;
    };

    const tokensByIdx = accounts.map((a) => tokenize(a.name));

    const matchReason = (i: number, j: number): string | null => {
      const a = accounts[i];
      const b = accounts[j];
      if (a.type !== b.type) return null;
      if (a.currency.toUpperCase() !== b.currency.toUpperCase()) return null;
      // Distinct 4-digit account masks mean distinct accounts (e.g., two spouses' Roth IRAs).
      if (a.mask && b.mask && a.mask !== b.mask) return null;

      const absDiff = Math.abs(a.currentBalance - b.currentBalance);
      const maxBal = Math.max(Math.abs(a.currentBalance), Math.abs(b.currentBalance));
      const relDiff = maxBal > 0 ? absDiff / maxBal : 0;
      const closeBal = absDiff <= 5 || (maxBal > 0 && relDiff <= 0.02);
      const veryCloseBal = absDiff <= 1 || (maxBal > 0 && relDiff <= 0.005);
      const sim = jaccard(tokensByIdx[i], tokensByIdx[j]);
      const instA = a.institutionName.trim();
      const sameInst = instA.toLowerCase() === b.institutionName.trim().toLowerCase();

      // Similar names, rounded balances and even last-four digits can coincide across banks.
      if (!sameInst) return null;
      const isGenericInst = !instA || /^connected bank$/i.test(instA);

      if (a.mask && b.mask && a.mask === b.mask) {
        if (isGenericInst) {
          if (sim >= 0.55 && closeBal) {
            return `Same mask ••••${a.mask}, matching name & balance`;
          }
          return null;
        }
        if (sim >= 0.55) {
          return `Same mask ••••${a.mask} & matching account name`;
        }
        if (closeBal) {
          return `Same mask ••••${a.mask} & matching balance`;
        }
        return null;
      }

      // Without matching masks on both sides, require a named institution, matching subtype,
      // near-identical name, and nearly identical balance.
      if (
        !isGenericInst &&
        a.subtype.toLowerCase() === b.subtype.toLowerCase() &&
        sim >= 0.85 &&
        veryCloseBal
      ) {
        return 'Matching account name & balance';
      }
      return null;
    };

    // Union-Find to group transitively matching duplicate accounts while enforcing that
    // components containing distinct non-null 4-digit masks are never merged via a
    // maskless bridge account.
    const parent = accounts.map((_, idx) => idx);
    const componentMask = accounts.map((a) => a.mask || null);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (x: number, y: number): void => {
      const rx = find(x);
      const ry = find(y);
      if (rx === ry) return;
      const mx = componentMask[rx];
      const my = componentMask[ry];
      if (mx && my && mx !== my) return;
      parent[ry] = rx;
      componentMask[rx] = mx ?? my;
    };

    // Only accounts that share a type, currency and institution can match, so compare within those groups.
    const comparable = new Map<string, number[]>();
    accounts.forEach((a, idx) => {
      const key = JSON.stringify([a.type, a.currency.toUpperCase(), a.institutionName.trim().toLowerCase()]);
      const list = comparable.get(key) ?? [];
      list.push(idx);
      comparable.set(key, list);
    });
    for (const idxs of comparable.values()) {
      for (let x = 0; x < idxs.length; x++) {
        for (let y = x + 1; y < idxs.length; y++) {
          if (find(idxs[x]) !== find(idxs[y]) && matchReason(idxs[x], idxs[y])) union(idxs[x], idxs[y]);
        }
      }
    }

    const components = new Map<number, number[]>();
    for (let i = 0; i < accounts.length; i++) {
      const root = find(i);
      const list = components.get(root) ?? [];
      list.push(i);
      components.set(root, list);
    }

    const hasAnyDupGroup = [...components.values()].some((c) => c.length >= 2);
    if (!hasAnyDupGroup) return;

    // Fetch holdings/transaction/snapshot counts to pick the richest, oldest primary account.
    const holdingCounts = new Map<string, number>();
    for (const r of this.db
      .prepare('SELECT account_id, COUNT(*) AS cnt FROM holdings WHERE is_demo = 0 GROUP BY account_id')
      .all() as Array<{ account_id: string; cnt: number }>) {
      holdingCounts.set(r.account_id, r.cnt);
    }

    const txnCounts = new Map<string, number>();
    for (const r of this.db
      .prepare(
        'SELECT account_id, COUNT(*) AS cnt FROM transactions WHERE is_demo = 0 GROUP BY account_id',
      )
      .all() as Array<{ account_id: string; cnt: number }>) {
      txnCounts.set(r.account_id, r.cnt);
    }

    const firstSnapByAcc = new Map<string, string>();
    for (const r of this.db
      .prepare(
        'SELECT account_id, MIN(snapshot_date) AS first_date FROM account_snapshots WHERE is_demo = 0 GROUP BY account_id',
      )
      .all() as Array<{ account_id: string; first_date: string }>) {
      firstSnapByAcc.set(r.account_id, r.first_date);
    }

    for (const idxs of components.values()) {
      if (idxs.length < 2) continue;

      // Sort candidates so index 0 is the stable canonical primary copy.
      // Do NOT rank by `duplicateOverride === 'hide'`: hiding the primary must
      // leave it unchecked rather than silently promoting and checking its twin.
      const ranked = [...idxs].sort((ai, bi) => {
        const a = accounts[ai];
        const b = accounts[bi];

        const aHold = holdingCounts.get(a.accountId) ?? 0;
        const bHold = holdingCounts.get(b.accountId) ?? 0;
        if (bHold !== aHold) return bHold - aHold;

        const aTxn = txnCounts.get(a.accountId) ?? 0;
        const bTxn = txnCounts.get(b.accountId) ?? 0;
        if (bTxn !== aTxn) return bTxn - aTxn;

        const aSnap = firstSnapByAcc.get(a.accountId) ?? '9999-99-99';
        const bSnap = firstSnapByAcc.get(b.accountId) ?? '9999-99-99';
        if (aSnap !== bSnap) return aSnap.localeCompare(bSnap);

        if (b.updatedAt !== a.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
        return a.accountId.localeCompare(b.accountId);
      });

      const primaryIdx = ranked[0];
      const primary = accounts[primaryIdx];
      primary.isExcluded = primary.duplicateOverride === 'hide';

      for (let k = 1; k < ranked.length; k++) {
        const dupIdx = ranked[k];
        const dup = accounts[dupIdx];
        dup.duplicateOfAccountId = primary.accountId;
        dup.duplicateOfAccountName = primary.name;
        dup.duplicateReason =
          matchReason(Math.min(dupIdx, primaryIdx), Math.max(dupIdx, primaryIdx)) ??
          (dup.mask ? `Duplicate of ••••${dup.mask}` : 'Duplicate account');
        dup.isExcluded = dup.duplicateOverride !== 'keep';
      }
    }
  }

  /**
   * Account ids hidden from current views. Stale accounts (no longer returned by SimpleFIN) are
   * only excluded when `includeStale` is true so their past transactions and net worth history
   * stay intact.
   */
  private getExcludedAccountIds(mode: DataMode, includeStale = true): Set<string> {
    if (mode !== 'live') return new Set();
    const all = this.getAccounts(mode, { includeExcluded: true });
    return new Set(
      all.filter((a) => a.isExcluded && (includeStale || !a.isStale)).map((a) => a.accountId),
    );
  }

  public getHoldings(mode: DataMode = this.getDataMode(), accountId?: string): FinanceHolding[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const excludedIds = accountId ? new Set<string>() : this.getExcludedAccountIds(mode);
    const where = ['h.is_demo = ?', "COALESCE(NULLIF(UPPER(TRIM(a.currency)), ''), 'USD') = 'USD'", "COALESCE(NULLIF(UPPER(TRIM(h.currency)), ''), 'USD') = 'USD'"];
    const params: Array<string | number> = [isDemo];
    if (accountId) {
      where.push('h.account_id = ?');
      params.push(accountId);
    }

    const rows = this.db
      .prepare(
        `SELECT h.holding_id, h.account_id, a.name AS account_name,
                COALESCE(a.institution_name, i.institution_name) AS institution_name,
                h.symbol, h.description, h.shares, h.market_value,
                h.cost_basis, h.purchase_price, h.current_price, h.day_change,
                h.day_change_pct, h.price_updated_at, h.price_source, h.currency, h.is_demo
         FROM holdings h
         JOIN accounts a ON a.account_id = h.account_id
         JOIN items i ON i.item_id = a.item_id
         WHERE ${where.join(' AND ')}
         ORDER BY h.market_value DESC`,
      )
      .all(...params) as Array<{
      holding_id: string;
      account_id: string;
      account_name: string;
      institution_name: string;
      symbol: string;
      description: string;
      shares: number;
      market_value: number;
      cost_basis: number | null;
      purchase_price: number | null;
      current_price: number | null;
      day_change: number | null;
      day_change_pct: number | null;
      price_updated_at: string | null;
      price_source: 'yahoo' | 'simplefin' | null;
      currency: string;
      is_demo: number;
    }>;

    const filtered = rows.filter((r) => !excludedIds.has(r.account_id));
    const perShareAccounts = detectPerShareCostBasisAccounts(filtered);

    return filtered.map((r) => {
      const rawCostBasis = r.cost_basis != null && r.cost_basis > 0 ? r.cost_basis : null;
      const rawPurchasePrice =
        r.purchase_price != null && r.purchase_price > 0 ? r.purchase_price : null;

      let costBasis: number | null = null;
      let purchasePrice: number | null =
        rawPurchasePrice != null ? round2(rawPurchasePrice) : null;

      if (rawCostBasis == null) {
        if (rawPurchasePrice != null && r.shares > 0) {
          costBasis = round2(rawPurchasePrice * r.shares);
        }
      } else if (perShareAccounts.has(r.account_id) && r.shares > 0) {
        const matchesTotalPurchasePrice =
          rawPurchasePrice != null &&
          Math.abs(rawCostBasis - rawPurchasePrice * r.shares) <=
            Math.max(1, 0.05 * rawPurchasePrice * r.shares);

        if (matchesTotalPurchasePrice) {
          costBasis = round2(rawCostBasis);
        } else {
          costBasis = round2(rawCostBasis * r.shares);
          purchasePrice = round2(rawPurchasePrice ?? rawCostBasis);
        }
      } else {
        costBasis = round2(rawCostBasis);
      }

      const gainLoss = costBasis != null ? round2(r.market_value - costBasis) : null;
      const gainLossPct =
        costBasis != null && costBasis > 0
          ? round2(((r.market_value - costBasis) / costBasis) * 100)
          : null;

      const fallbackPrice =
        r.shares > 0 && r.market_value > 0 ? round2(r.market_value / r.shares) : null;
      const currentPrice = r.current_price != null ? r.current_price : fallbackPrice;
      const priceSource: 'yahoo' | 'simplefin' | null =
        r.price_source ?? (currentPrice != null ? 'simplefin' : null);

      return {
        holdingId: r.holding_id,
        accountId: r.account_id,
        accountName: r.account_name,
        institutionName: r.institution_name,
        symbol: r.symbol,
        description: r.description,
        shares: r.shares,
        marketValue: round2(r.market_value),
        costBasis,
        purchasePrice,
        gainLoss,
        gainLossPct,
        currentPrice,
        dayChange: r.day_change ?? null,
        dayChangePct: r.day_change_pct ?? null,
        priceUpdatedAt: r.price_updated_at ?? null,
        priceSource,
        currency: r.currency?.trim().toUpperCase() || 'USD',
        isDemo: r.is_demo === 1,
      };
    });
  }

  public getNetWorthSummary(mode: DataMode = this.getDataMode()): NetWorthSummary {
    const accounts = this.getAccounts(mode);

    let checkingTotal = 0;
    let savingsTotal = 0;
    let otherCash = 0;
    let investmentsTotal = 0;
    let otherAssets = 0;
    let creditCardDebt = 0;
    let totalCreditLimit = 0;
    let debtWithKnownLimit = 0;
    let cardsMissingLimit = 0;
    let loansTotal = 0;

    for (const acc of accounts) {
      const bal = acc.currentBalance;
      if (acc.type === 'depository') {
        const sub = acc.subtype.toLowerCase();
        if (sub.includes('check')) checkingTotal += bal;
        else if (sub.includes('sav') || sub.includes('money market') || sub.includes('cd')) {
          savingsTotal += bal;
        } else {
          otherCash += bal;
        }
      } else if (acc.type === 'investment') {
        investmentsTotal += bal;
      } else if (acc.type === 'credit') {
        // Negative balance on a credit card represents an overpayment/credit balance.
        creditCardDebt += Math.max(0, bal);
        otherAssets += Math.max(0, -bal);
        if (acc.creditLimit && acc.creditLimit > 0) {
          totalCreditLimit += acc.creditLimit;
          debtWithKnownLimit += Math.max(0, bal);
        } else {
          cardsMissingLimit++;
        }
      } else if (acc.type === 'loan') {
        loansTotal += Math.max(0, bal);
        otherAssets += Math.max(0, -bal);
      } else {
        // Count `other` accounts (e.g., HSA, property, custom assets) toward total assets.
        otherAssets += bal;
      }
    }

    const liquidCash = checkingTotal + savingsTotal + otherCash;
    const totalAssets = liquidCash + investmentsTotal + otherAssets;
    const totalLiabilities = creditCardDebt + loansTotal;
    const netWorth = totalAssets - totalLiabilities;
    const creditUtilizationPct =
      totalCreditLimit > 0 ? round2((debtWithKnownLimit / totalCreditLimit) * 100) : null;

    return {
      netWorth: round2(netWorth),
      totalAssets: round2(totalAssets),
      totalLiabilities: round2(totalLiabilities),
      liquidCash: round2(liquidCash),
      checkingTotal: round2(checkingTotal),
      savingsTotal: round2(savingsTotal),
      investmentsTotal: round2(investmentsTotal),
      creditCardDebt: round2(creditCardDebt),
      totalCreditLimit: round2(totalCreditLimit),
      debtWithKnownLimit: round2(debtWithKnownLimit),
      cardsMissingLimit,
      creditUtilizationPct,
      loansTotal: round2(loansTotal),
      accountCount: accounts.length,
    };
  }

  /**
   * Builds the shared SQL WHERE clause and bind parameters for querying and
   * counting transactions (automatically excluding hidden/duplicate accounts
   * unless a specific `accountId` is requested).
   */
  private buildTransactionWhere(
    mode: DataMode,
    query: TransactionQuery,
  ): { source: string; amount: string; whereSql: string; params: Array<string | number> } {
    const isDemo = mode === 'demo' ? 1 : 0;
    const where: string[] = [
      't.is_demo = ?',
      "COALESCE(NULLIF(UPPER(TRIM(a.currency)), ''), 'USD') = 'USD'",
      "COALESCE(t.drip_role, '') != 'reinvestment'",
    ];
    const params: Array<string | number> = [isDemo];

    if (query.accountId) {
      where.push('t.account_id = ?');
      params.push(query.accountId);
    } else {
      const excludedIds = [...this.getExcludedAccountIds(mode, false)];
      if (excludedIds.length > 0) {
        const placeholders = excludedIds.map(() => '?').join(', ');
        where.push(`t.account_id NOT IN (${placeholders})`);
        params.push(...excludedIds);
      }
    }
    let source = 'transactions t';
    let amount = 't.amount';
    if (query.category && !query.parentCategoryOnly) {
      // One signed amount per parent, including any unallocated remainder.
      // Clip in insertion order if a bank later revises the original amount down.
      source = `(
        SELECT p.*, ROUND(
          CASE WHEN p.category = ? THEN p.amount + COALESCE(s.allocated, 0) ELSE 0 END
          - COALESCE(s.matched, 0), 2
        ) AS category_amount
        FROM transactions p
        LEFT JOIN (
          SELECT transaction_id, SUM(portion) AS allocated,
                 SUM(CASE WHEN category = ? THEN portion ELSE 0 END) AS matched
          FROM (
            SELECT sp.transaction_id, sp.category,
              MIN(sp.amount, MAX(0, -parent.amount - COALESCE(SUM(sp.amount) OVER (
                PARTITION BY sp.transaction_id ORDER BY sp.rowid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ), 0))) AS portion
            FROM transaction_splits sp
            JOIN transactions parent ON parent.transaction_id = sp.transaction_id
            WHERE sp.amount > 0 AND parent.is_demo = ?
          ) GROUP BY transaction_id
        ) s ON s.transaction_id = p.transaction_id
      ) t`;
      params.unshift(query.category, query.category, isDemo);
      amount = 't.category_amount';
      where.push('(t.category_amount <> 0 OR (t.amount = 0 AND t.category = ?))');
      params.push(query.category);
    } else if (query.category) {
      where.push('t.category = ?');
      params.push(query.category);
    }
    if (query.tag) {
      const cleanTag = query.tag.trim().toLowerCase().replace(/^#+/, '');
      if (cleanTag) {
        where.push(`EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(t.tags) THEN t.tags ELSE '[]' END)
          WHERE type = 'text' AND LOWER(value) = ?
        )`);
        params.push(cleanTag);
      }
    }
    if (query.startDate) {
      where.push('t.date >= ?');
      params.push(query.startDate);
    }
    if (query.endDate) {
      where.push('t.date <= ?');
      params.push(query.endDate);
    }
    if (query.search && query.search.trim()) {
      where.push(`(
        pf_lower(t.merchant_name) LIKE pf_lower(?) ESCAPE '\\'
        OR pf_lower(t.name) LIKE pf_lower(?) ESCAPE '\\'
        OR pf_lower(t.category) LIKE pf_lower(?) ESCAPE '\\'
        OR pf_lower(a.name) LIKE pf_lower(?) ESCAPE '\\'
        OR LOWER(COALESCE(a.institution_name, i.institution_name)) LIKE LOWER(?) ESCAPE '\\'
        OR LOWER(COALESCE(t.display_name, '')) LIKE LOWER(?) ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.transaction_id = t.transaction_id
                   AND LOWER(sp.category) LIKE LOWER(?) ESCAPE '\\')
      )`);
      const escaped = query.search.trim().replace(/[\\%_]/g, '\\$&');
      const like = `%${escaped}%`;
      params.push(like, like, like, like, like, like, like);
    }
    if (query.minAmount !== undefined) {
      where.push(`ABS(${amount}) >= ?`);
      params.push(Math.abs(query.minAmount));
    }
    if (query.maxAmount !== undefined) {
      where.push(`ABS(${amount}) <= ?`);
      params.push(Math.abs(query.maxAmount));
    }
    if (query.pendingOnly) {
      where.push('t.pending = 1');
    }
    // A single JSON parameter avoids SQLite's variable limit and keeps [] distinct from no filter.
    if (query.transactionIds !== undefined) {
      where.push('t.transaction_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(query.transactionIds));
    }

    return { source, amount, whereSql: where.join(' AND '), params };
  }

  public countTransactions(
    mode: DataMode = this.getDataMode(),
    query: TransactionQuery = {},
  ): number {
    const { source, whereSql, params } = this.buildTransactionWhere(mode, query);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM ${source}
         JOIN accounts a ON a.account_id = t.account_id
         JOIN items i ON i.item_id = a.item_id
         WHERE ${whereSql}`,
      )
      .get(...params) as { cnt: number };
    return row?.cnt ?? 0;
  }

  public summarizeTransactions(
    mode: DataMode = this.getDataMode(),
    query: TransactionQuery = {},
  ): { count: number; totalInflow: number; totalOutflow: number; netAmount: number } {
    const { source, amount, whereSql, params } = this.buildTransactionWhere(mode, query);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(CASE WHEN ${amount} > 0 THEN ${amount} ELSE 0 END), 0) AS total_inflow,
                COALESCE(SUM(CASE WHEN ${amount} < 0 THEN ABS(${amount}) ELSE 0 END), 0) AS total_outflow,
                COALESCE(SUM(${amount}), 0) AS net_amount
         FROM ${source}
         JOIN accounts a ON a.account_id = t.account_id
         JOIN items i ON i.item_id = a.item_id
         WHERE ${whereSql}`,
      )
      .get(...params) as {
      cnt: number;
      total_inflow: number;
      total_outflow: number;
      net_amount: number;
    };
    return {
      count: row?.cnt ?? 0,
      totalInflow: round2(row?.total_inflow ?? 0),
      totalOutflow: round2(row?.total_outflow ?? 0),
      netAmount: round2(row?.net_amount ?? 0),
    };
  }

  public getTransactionCategories(mode: DataMode = this.getDataMode()): string[] {
    const { whereSql, params } = this.buildTransactionWhere(mode, {});
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.category
         FROM transactions t
         JOIN accounts a ON a.account_id = t.account_id
         JOIN items i ON i.item_id = a.item_id
         WHERE ${whereSql}
         ORDER BY t.category ASC`,
      )
      .all(...params) as Array<{ category: string }>;
    return rows.map((r) => r.category).filter(Boolean);
  }

  /**
   * Returns all active categories (built-in defaults + custom categories + categories
   * present on transactions, minus any user-deleted categories) with transaction counts.
   */
  public getManagedCategories(mode: DataMode = this.getDataMode()): ManagedCategory[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const userRows = this.db
      .prepare('SELECT name, kind FROM user_categories WHERE is_demo = ?')
      .all(isDemo) as Array<{ name: string; kind: string }>;

    const customSet = new Set<string>();
    const deletedSet = new Set<string>();
    for (const r of userRows) {
      if (r.kind === 'deleted') {
        deletedSet.add(r.name);
      } else {
        customSet.add(r.name);
      }
    }

    const { whereSql, params } = this.buildTransactionWhere(mode, {});
    const countRows = this.db
      .prepare(
        `WITH visible AS (
           SELECT t.transaction_id, t.category
           FROM transactions t
           JOIN accounts a ON a.account_id = t.account_id
           JOIN items i ON i.item_id = a.item_id
           WHERE ${whereSql}
         )
         SELECT category, COUNT(*) AS cnt FROM (
           SELECT transaction_id, category FROM visible
           UNION
           SELECT s.transaction_id, s.category FROM transaction_splits s
           JOIN visible v ON v.transaction_id = s.transaction_id
         ) GROUP BY category`,
      )
      .all(...params) as Array<{ category: string; cnt: number }>;

    const counts = new Map<string, number>();
    for (const r of countRows) {
      if (r.category) counts.set(r.category, Number(r.cnt ?? 0));
    }

    const activeSet = new Set<string>([
      ...DEFAULT_CATEGORIES,
      ...customSet,
      ...counts.keys(),
    ]);
    for (const del of deletedSet) {
      if (del !== 'Other') activeSet.delete(del);
    }
    activeSet.add('Other');

    return Array.from(activeSet)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        name,
        color: getCategoryColor(name),
        isCustom: !DEFAULT_CATEGORY_SET.has(name),
        transactionCount: counts.get(name) ?? 0,
      }));
  }

  public getAvailableCategories(mode: DataMode = this.getDataMode()): string[] {
    return this.getManagedCategories(mode).map((c) => c.name);
  }

  // SQLite data_version tracks other connections, total_changes tracks this one.
  // Include an instance ID so a server restart also invalidates an in-flight export.
  private readonly instanceId = crypto.randomUUID();

  public exportRevision(): string {
    const { version, changes } = this.db.prepare(
      'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version',
    ).get() as { version: number; changes: number };
    return `${this.instanceId}:${version}:${changes}`;
  }

  /** Internal analytics only. Read every page from the same SQLite snapshot so a
   * concurrent sync cannot move a transaction across a page boundary. */
  public queryAllTransactions(
    mode: DataMode,
    query: Omit<TransactionQuery, 'limit' | 'offset'> = {},
  ): FinanceTransaction[] {
    return this.runInTransaction(() => {
      const limit = 5000;
      const rows: FinanceTransaction[] = [];
      for (;;) {
        const page = this.queryTransactions(mode, { ...query, limit, offset: rows.length });
        rows.push(...page);
        if (page.length < limit) return rows;
      }
    });
  }

  public queryTransactions(
    mode: DataMode = this.getDataMode(),
    query: TransactionQuery = {},
  ): FinanceTransaction[] {
    const { source, amount, whereSql, params } = this.buildTransactionWhere(mode, query);
    const dir = query.sortDir === 'asc' ? 'ASC' : 'DESC';
    let orderBySql = `t.date ${dir}, t.pending ${dir}, t.transaction_id ${dir}`;
    switch (query.sortBy) {
      case 'merchant':
        orderBySql = `LOWER(COALESCE(t.display_name, t.merchant_name)) ${dir}, t.date DESC, t.transaction_id DESC`;
        break;
      case 'account':
        orderBySql = `LOWER(a.name) ${dir}, t.date DESC, t.transaction_id DESC`;
        break;
      case 'category':
        orderBySql = `LOWER(t.category) ${dir}, t.date DESC, t.transaction_id DESC`;
        break;
      case 'amount':
        orderBySql = `${amount} ${dir}, t.date DESC, t.transaction_id DESC`;
        break;
      case 'date':
      default:
        orderBySql = `t.date ${dir}, t.pending ${dir}, t.transaction_id ${dir}`;
        break;
    }

    const limit = Math.min(Math.max(query.limit ?? 150, 1), 10000);
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    params.push(limit, offset);

    const rows = this.db
      .prepare(
        `SELECT t.transaction_id, t.account_id, a.name AS account_name, a.mask AS account_mask,
                COALESCE(a.institution_name, i.institution_name) AS institution_name,
                a.item_id AS item_id, t.date, t.name, t.merchant_name,
                t.amount, ${amount} AS filtered_amount, t.category, t.pending, t.payment_channel, t.is_demo,
                t.category_overridden, t.note, t.exclude_from_spending, t.tags, t.display_name, t.drip_role
         FROM ${source}
         JOIN accounts a ON a.account_id = t.account_id
         JOIN items i ON i.item_id = a.item_id
         WHERE ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<{
      transaction_id: string;
      account_id: string;
      account_name: string;
      account_mask: string | null;
      institution_name: string;
      item_id: string;
      date: string;
      name: string;
      merchant_name: string;
      filtered_amount: number;
      amount: number;
      category: string;
      pending: number;
      payment_channel: string;
      is_demo: number;
      category_overridden: number;
      note: string | null;
      exclude_from_spending: number;
      tags: string | null;
      display_name: string | null;
      drip_role: string | null;
    }>;

    const splitsByTxn = new Map<string, Array<{ splitId: string; category: string; amount: number; note: string | null }>>();
    if (rows.length > 0) {
      const placeholders = rows.map(() => '?').join(', ');
      const splitRows = this.db
        .prepare(
          `SELECT split_id, transaction_id, category, amount, note
           FROM transaction_splits
           WHERE transaction_id IN (${placeholders}) ORDER BY transaction_id, rowid`,
        )
        .all(...rows.map((r) => r.transaction_id)) as Array<{
        split_id: string;
        transaction_id: string;
        category: string;
        amount: number;
        note: string | null;
      }>;
      for (const s of splitRows) {
        const list = splitsByTxn.get(s.transaction_id) ?? [];
        list.push({
          splitId: s.split_id,
          category: s.category,
          amount: round2(s.amount),
          note: s.note ?? null,
        });
        splitsByTxn.set(s.transaction_id, list);
      }
    }

    return rows.map((r) => {
      let parsedTags: string[] = [];
      if (r.tags) {
        try {
          const arr = JSON.parse(r.tags);
          if (Array.isArray(arr)) parsedTags = arr.filter((t): t is string => typeof t === 'string');
        } catch {
          // ignore malformed tags
        }
      }
      const splits = splitsByTxn.get(r.transaction_id);
      return {
        transactionId: r.transaction_id,
        accountId: r.account_id,
        accountName: r.account_name,
        accountMask: r.account_mask,
        institutionName: r.institution_name,
        itemId: r.item_id,
        date: r.date,
        name: r.name,
        merchantName: r.merchant_name,
        amount: round2(r.amount),
        ...(query.category && !query.parentCategoryOnly && splits?.length
          ? { categoryAmount: round2(r.filtered_amount), matchedCategory: query.category }
          : {}),
        category: r.category,
        pending: r.pending === 1,
        paymentChannel: r.payment_channel,
        isDemo: r.is_demo === 1,
        categoryOverridden: r.category_overridden === 1,
        note: r.note ?? null,
        excludeFromSpending: r.exclude_from_spending === 1,
        ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
        ...(r.display_name ? { displayName: r.display_name } : {}),
        ...(r.drip_role === 'dividend' ? { isDividendReinvestment: true } : {}),
        ...(splits && splits.length > 0 ? { splits } : {}),
      };
    });
  }

  public getAvailableTags(mode: DataMode = this.getDataMode()): string[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare('SELECT DISTINCT tags FROM transactions WHERE is_demo = ? AND tags IS NOT NULL')
      .all(isDemo) as Array<{ tags: string }>;
    const tagSet = new Set<string>();
    for (const r of rows) {
      try {
        const arr = JSON.parse(r.tags);
        if (Array.isArray(arr)) {
          for (const t of arr) {
            if (typeof t === 'string' && t.trim()) tagSet.add(t.trim());
          }
        }
      } catch {
        // ignore
      }
    }
    return [...tagSet].sort((a, b) => a.localeCompare(b));
  }

  /** Match a transfer only when both legs are plausible and at least one
   * descriptor indicates money movement. Equal amounts alone are common. */
  private transferPairs(
    txns: FinanceTransaction[],
    accountTypeById: Map<string, AccountType>,
  ): Array<[FinanceTransaction, FinanceTransaction]> {
    const pairs: Array<[FinanceTransaction, FinanceTransaction]> = [];
    const movement = /\b(?:transfer|xfer|trnsfr|ach (?:in|out|credit|debit)|wire|contribution|deposit|withdrawal|internal)\b/i;
    const payment = /\b(?:payment|pmt|autopay|auto pay|card pay)\b/i;
    const unrelated = /\b(?:payroll|salary|direct dep(?:osit)?|dividends?|div|distributions?|interest|capital gains?|refund|rebate|reinvest(?:ment)?|sale of shares|sold|bought)\b/i;
    const isUnrelated = (t: FinanceTransaction) =>
      unrelated.test(t.merchantName + ' ' + t.name) ||
      (t.category !== 'Transfer' && /\bpurchase\b/i.test(t.merchantName + ' ' + t.name));
    const plausible = (out: FinanceTransaction, inflow: FinanceTransaction, from: AccountType, to: AccountType) => {
      const debit = out.merchantName + ' ' + out.name;
      const credit = inflow.merchantName + ' ' + inflow.name;
      if (from === 'depository' && to === 'credit') {
        return payment.test(credit) || payment.test(debit);
      }
      if (!['depository', 'investment'].includes(from) || !['depository', 'investment'].includes(to)) return false;
      // Brokers also classify buys and sells as Transfer. Require a cash
      // movement descriptor (or brokerage CASH sweep) on the investment leg before pairing to a bank.
      const isCashSweep = from === 'investment' && out.name.trim().toUpperCase() === 'CASH';
      if (from === 'investment' && !movement.test(debit) && !isCashSweep) return false;
      if (to === 'investment' && !movement.test(credit)) return false;
      return movement.test(debit) || movement.test(credit) || isCashSweep ||
        (out.category === 'Transfer' && inflow.category === 'Transfer');
    };

    const P2P_TRANSFER = /\b(?:paypal|venmo|zelle|cash\s*app|apple\s*cash|square\s*cash|popmoney)\b/i;
    const outflowsByCents = new Map<number, FinanceTransaction[]>();
    // Inflows by amount and day, then in one queue per set of traits that plausible() reads.
    // Rows in a queue are interchangeable, so only the first of each needs checking.
    type InflowQueue = { items: Array<{ txn: FinanceTransaction; order: number }>; next: number };
    const inflowQueues = new Map<string, Map<string, InflowQueue>>();
    const toEpochDays = (isoDate: string): number =>
      Math.round(new Date(`${isoDate}T12:00:00Z`).getTime() / 86_400_000);

    for (const [order, t] of txns.entries()) {
      if (t.amount === 0 || t.splits?.length || isUnrelated(t)) continue;
      const isDepositoryIncomeCandidate =
        t.amount > 0 &&
        t.category === 'Income' &&
        !t.categoryOverridden &&
        accountTypeById.get(t.accountId) === 'depository' &&
        !P2P_TRANSFER.test(t.merchantName + ' ' + t.name);
      if (!['Transfer', 'Other'].includes(t.category) && !isDepositoryIncomeCandidate) continue;
      // Respect explicit user category overrides to non-Transfer categories.
      if (t.categoryOverridden && t.category !== 'Transfer' && !t.excludeFromSpending) continue;
      const cents = Math.round(Math.abs(t.amount) * 100);
      if (cents <= 0) continue;
      if (t.amount < 0) {
        const list = outflowsByCents.get(cents) ?? [];
        list.push(t);
        outflowsByCents.set(cents, list);
      } else {
        const text = t.merchantName + ' ' + t.name;
        const traits = JSON.stringify([
          t.accountId, t.pending, t.category === 'Transfer', payment.test(text), movement.test(text),
        ]);
        const dayKey = `${cents}|${toEpochDays(t.date)}`;
        const queues = inflowQueues.get(dayKey) ?? new Map<string, InflowQueue>();
        const queue = queues.get(traits) ?? { items: [], next: 0 };
        queue.items.push({ txn: t, order });
        queues.set(traits, queue);
        inflowQueues.set(dayKey, queues);
      }
    }

    const matchedIds = new Set<string>();

    // Pair like statuses first. A pending leg may pair with a posted leg when
    // the feeds update at different times, but it can't take an existing posted match.
    for (const sameStatus of [true, false]) {
      for (const [cents, outflows] of outflowsByCents) {
        for (const out of outflows) {
          if (matchedIds.has(out.transactionId)) continue;
          const outType = accountTypeById.get(out.accountId);
          if (!outType) continue;
          const outDay = toEpochDays(out.date);

          // Closest day first, then the earliest row in the list.
          let best: InflowQueue | null = null;
          for (let dayDiff = 0; dayDiff <= 3 && !best; dayDiff++) {
            for (const day of new Set([outDay - dayDiff, outDay + dayDiff])) {
              for (const queue of inflowQueues.get(`${cents}|${day}`)?.values() ?? []) {
                const head = queue.items[queue.next];
                if (!head || (best && head.order > best.items[best.next].order)) continue;
                const inflow = head.txn;
                if ((out.pending === inflow.pending) !== sameStatus || inflow.accountId === out.accountId) continue;
                const inType = accountTypeById.get(inflow.accountId);
                if (inType && plausible(out, inflow, outType, inType)) best = queue;
              }
            }
          }

          if (best) {
            pairs.push([out, best.items[best.next++].txn]);
            matchedIds.add(out.transactionId);
          }
        }
      }
    }

    return pairs;
  }

  private findMatchedTransferIds(txns: FinanceTransaction[], types: Map<string, AccountType>): Set<string> {
    return new Set(this.transferPairs(txns, types).flatMap(([out, into]) => [out.transactionId, into.transactionId]));
  }

  /**
   * Computes cash flow, category totals, and top merchants for a trailing window.
   * Positive transactions categorized as `Income` count toward income, while
   * positive transactions in spending categories (e.g., retail returns/refunds)
   * net against spending in that category and merchant instead of inflating income.
   */
  public getCashFlowAndSpending(
    mode: DataMode = this.getDataMode(),
    periodOrDays:
      | number
      | {
          period?: SpendingPeriod;
          periodDays?: number;
          accountId?: string | null;
          startDate?: string | null;
          endDate?: string | null;
          includeComparison?: boolean;
        } = 30,
  ): {
    cashFlow: CashFlowSummary;
    categories: CategorySpend[];
    // Preserve net refunds for budgets spanning multiple months.
    netByCategory: Map<string, number>;
    topMerchants: MerchantSpend[];
  } {
    const opts = typeof periodOrDays === 'number' ? { periodDays: periodOrDays } : periodOrDays;
    let startDate: string;
    let endDate: string | undefined;
    let periodDays: number;
    let comparePeriod: SpendingPeriod | null = null;

    if (opts.startDate && opts.endDate) {
      startDate = opts.startDate <= opts.endDate ? opts.startDate : opts.endDate;
      endDate = opts.startDate <= opts.endDate ? opts.endDate : opts.startDate;
      const ms = Date.parse(`${endDate}T12:00:00Z`) - Date.parse(`${startDate}T12:00:00Z`);
      periodDays = Math.max(1, Math.round(ms / 86_400_000) + 1);
    } else {
      const resolved = resolveSpendingRange(opts.period, opts.periodDays ?? 30);
      startDate = resolved.startDate;
      endDate = resolved.endDate ?? localIsoDate();
      periodDays = resolved.periodDays;
      comparePeriod = resolved.spendingPeriod ?? null;
    }

    const accountFilter = opts.accountId || undefined;
    const accountTypeById = new Map(
      this.getAccounts(mode, { includeExcluded: true }).map((a) => [a.accountId, a.type]),
    );

    const today = localIsoDate();
    const aggregateWindow = (winStart: string, winEnd?: string) => {
      // Permit cross-boundary matches for historical periods without letting
      // a scheduled future row change today's spending.
      const bufferedEnd = winEnd ? addDays(winEnd, 3) : today;
      const bufferedTxns = this.queryAllTransactions(mode, {
        // Match transfers across accounts before restricting the displayed totals.
        // Explicitly selected hidden accounts still need their own history.
        accountId: accountFilter && this.getExcludedAccountIds(mode, false).has(accountFilter)
          ? accountFilter : undefined,
        startDate: addDays(winStart, -3),
        endDate: winEnd && winEnd > today ? winEnd : bufferedEnd < today ? bufferedEnd : today,
      });
      const matchedTransferIds = this.findMatchedTransferIds(bufferedTxns, accountTypeById);
      const txns = bufferedTxns.filter(
        (t) => (!accountFilter || t.accountId === accountFilter) && t.date >= winStart && (!winEnd || t.date <= winEnd),
      );

      let totalIncome = 0;
      let rawNetSpending = 0;
      const catMap = new Map<string, { amount: number; count: number }>();
      const merchantMap = new Map<
        string,
        { displayName: string; category: string; amount: number; count: number }
      >();

      const addCat = (category: string, delta: number) => {
        const cEntry = catMap.get(category) ?? { amount: 0, count: 0 };
        cEntry.amount += delta;
        cEntry.count += 1;
        catMap.set(category, cEntry);
      };

      for (const t of txns) {
        if (t.excludeFromSpending) continue;
        if (t.category === 'Transfer') continue;
        if (accountTypeById.get(t.accountId) === 'investment') continue;
        if (matchedTransferIds.has(t.transactionId)) continue;

        if (t.category === 'Income') {
          totalIncome += t.amount;
          continue;
        }

        if (t.amount < 0) {
          const spend = Math.abs(t.amount);
          rawNetSpending += spend;

          if (t.splits && t.splits.length > 0) {
            const portions = new Map<string, number>();
            let allocated = 0;
            for (const s of t.splits) {
              if (s.amount <= 0) continue;
              const portion = Math.min(s.amount, Math.max(0, spend - allocated));
              if (portion > 0) {
                portions.set(s.category, (portions.get(s.category) ?? 0) + portion);
                allocated += portion;
              }
            }
            const remainder = round2(spend - allocated);
            if (remainder > 0.005) {
              portions.set(t.category, (portions.get(t.category) ?? 0) + remainder);
            }
            for (const [category, amount] of portions) addCat(category, amount);
          } else {
            addCat(t.category, spend);
          }

          const displayName = (t.merchantName || t.name).trim();
          const mKey = displayName.toLowerCase();
          const mEntry = merchantMap.get(mKey) ?? {
            displayName,
            category: t.category,
            amount: 0,
            count: 0,
          };
          mEntry.amount += spend;
          mEntry.count += 1;
          merchantMap.set(mKey, mEntry);
        } else if (t.amount > 0 && !NON_SPENDING_CATEGORIES.has(t.category)) {
          // Retail refund / reimbursement: offset spending in the matching category & merchant.
          rawNetSpending -= t.amount;
          addCat(t.category, -t.amount);

          const displayName = (t.merchantName || t.name).trim();
          const mKey = displayName.toLowerCase();
          const mEntry = merchantMap.get(mKey) ?? {
            displayName,
            category: t.category,
            amount: 0,
            count: 0,
          };
          mEntry.amount -= t.amount;
          mEntry.count += 1;
          merchantMap.set(mKey, mEntry);
        }
      }

      // Preserve signed refunds and reversals so income minus spending always reconciles.
      return { txns, totalIncome, totalSpending: rawNetSpending, netCashFlow: totalIncome - rawNetSpending, catMap, merchantMap };
    };

    const cur = aggregateWindow(startDate, endDate);
    // Comparison window: calendar periods compare to the same calendar days one month/year
    // earlier (Dec 1-15 vs Nov 1-15, YTD vs last year's YTD, last month vs the whole month
    // before); rolling and custom windows compare to the same number of days just before.
    const comparisonWindow = (): { start: string; end: string } => {
      const curEnd = endDate ?? isoDateDaysAgo(0);
      if (comparePeriod === 'this_month') {
        return { start: addMonthsClamped(startDate, -1), end: addMonthsClamped(curEnd, -1) };
      }
      if (comparePeriod === 'last_month') {
        return { start: addMonthsClamped(startDate, -1), end: addDays(startDate, -1) };
      }
      if (comparePeriod === 'ytd') {
        return { start: addMonthsClamped(startDate, -12), end: addMonthsClamped(curEnd, -12) };
      }
      return { start: addDays(startDate, -periodDays), end: addDays(startDate, -1) };
    };
    const prevWindow = opts.includeComparison ? comparisonWindow() : null;
    const prev = prevWindow ? aggregateWindow(prevWindow.start, prevWindow.end) : null;

    const savingsRatePct =
      cur.totalIncome > 0 ? round2((cur.netCashFlow / cur.totalIncome) * 100) : 0;

    // Exclude categories that ended with a net refund (<= 0) from breakdown bars.
    const positiveCats = [...cur.catMap.entries()].filter(([, info]) => info.amount > 0.005);
    const positiveCatTotal = positiveCats.reduce((sum, [, info]) => sum + info.amount, 0);

    const categories: CategorySpend[] = positiveCats
      .map(([category, info]) => {
        const amt = round2(info.amount);
        const prevAmt = prev ? round2(prev.catMap.get(category)?.amount ?? 0) : undefined;
        const changeAmount = prevAmt !== undefined ? round2(amt - prevAmt) : undefined;
        const changePct =
          prevAmt !== undefined && prevAmt > 0 ? round2(((amt - prevAmt) / prevAmt) * 100) : null;
        return {
          category,
          amount: amt,
          sharePct: positiveCatTotal > 0 ? round2((info.amount / positiveCatTotal) * 100) : 0,
          count: info.count,
          color: getCategoryColor(category),
          ...(prev ? { previousAmount: prevAmt, changeAmount, changePct } : {}),
        };
      })
      .sort((a, b) => b.amount - a.amount);

    const topMerchants: MerchantSpend[] = [...cur.merchantMap.values()]
      .filter((info) => info.amount > 0.005)
      .map((info) => ({
        merchantName: info.displayName,
        category: info.category,
        amount: round2(info.amount),
        count: info.count,
      }))
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 10);

    const incomeChangePct =
      prev && prev.totalIncome > 0
        ? round2(((cur.totalIncome - prev.totalIncome) / prev.totalIncome) * 100)
        : null;
    const spendingChangePct =
      prev && prev.totalSpending > 0
        ? round2(((cur.totalSpending - prev.totalSpending) / prev.totalSpending) * 100)
        : null;

    return {
      cashFlow: {
        startDate,
        endDate: endDate ?? localIsoDate(),
        periodDays,
        totalIncome: round2(cur.totalIncome),
        totalSpending: round2(cur.totalSpending),
        netCashFlow: round2(cur.netCashFlow),
        savingsRatePct,
        transactionCount: cur.txns.length,
        ...(prev
          ? {
              previousIncome: round2(prev.totalIncome),
              previousSpending: round2(prev.totalSpending),
              incomeChangePct,
              spendingChangePct,
            }
          : {}),
      },
      categories,
      netByCategory: new Map([...cur.catMap].map(([name, info]) => [name, round2(info.amount)])),
      topMerchants,
    };
  }

  public getMonthlyTrend(mode: DataMode = this.getDataMode(), months = 12): MonthlyCashFlowPoint[] {
    const safeMonths = Math.max(1, Math.min(60, Math.round(months)));
    const now = new Date();
    const bucketOrder: string[] = [];
    const buckets = new Map<string, { income: number; spending: number }>();

    for (let i = safeMonths - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1, 12, 0, 0, 0);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      bucketOrder.push(key);
      buckets.set(key, { income: 0, spending: 0 });
    }

    // Query starting on the exact 1st day of the oldest bucket (with a 3-day buffer
    // for cross-account transfer pairing) so we never miss day-1 transactions.
    const startDate = `${bucketOrder[0]}-01`;
    const accountTypeById = new Map(this.getAccounts(mode, { includeExcluded: true }).map((a) => [a.accountId, a.type]));
    const bufferedTxns = this.queryAllTransactions(mode, {
      startDate: addDays(startDate, -3),
      endDate: localIsoDate(now),
    });
    const matchedTransferIds = this.findMatchedTransferIds(bufferedTxns, accountTypeById);

    const today = localIsoDate(now);
    for (const t of bufferedTxns) {
      if (t.date < startDate || t.date > today) continue;
      if (t.excludeFromSpending) continue;
      if (t.category === 'Transfer') continue;
      if (accountTypeById.get(t.accountId) === 'investment') continue;
      if (matchedTransferIds.has(t.transactionId)) continue;
      const monthKey = t.date.slice(0, 7);
      const b = buckets.get(monthKey);
      if (!b) continue;
      if (t.category === 'Income') {
        b.income += t.amount;
      } else if (t.amount < 0) {
        b.spending += Math.abs(t.amount);
      } else if (t.amount > 0 && !NON_SPENDING_CATEGORIES.has(t.category)) {
        // Refund offsets monthly spending rather than inflating monthly income.
        b.spending -= t.amount;
      }
    }

    return bucketOrder.map((month) => {
      const b = buckets.get(month)!;
      const [y, m] = month.split('-').map(Number);
      const label = new Date(y, m - 1, 1, 12, 0, 0, 0).toLocaleString('en-US', { month: 'short' });
      return {
        month,
        label,
        income: round2(b.income),
        spending: round2(b.spending),
        net: round2(b.income - b.spending),
      };
    });
  }

  /**
   * Computes monthly incoming transfers and non-payroll deposits into active
   * checking accounts, excluding recognized paystubs and internal own-account transfers.
   */
  public getOtherIncomeSummary(
    mode: DataMode = this.getDataMode(),
    months = 6,
  ): OtherIncomeSummary {
    const monthsRequested = Math.max(1, Math.min(24, Math.round(months)));
    const now = new Date();
    const bucketOrder: string[] = [];
    for (let i = monthsRequested - 1; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1, 12, 0, 0, 0);
      bucketOrder.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const startDate = `${bucketOrder[0]}-01`;

    const activeAccounts = this.getAccounts(mode);
    const checkingAccountIds = new Set(
      activeAccounts
        .filter((a) => a.type === 'depository' && a.subtype === 'checking')
        .map((a) => a.accountId),
    );
    const otherAccountMasks = new Set(
      activeAccounts
        .filter((a) => !checkingAccountIds.has(a.accountId) && a.mask && /^\d{4}$/.test(a.mask))
        .map((a) => a.mask!),
    );
    const accountTypeById = new Map(activeAccounts.map((a) => [a.accountId, a.type]));

    const bufferedTxns = this.queryAllTransactions(mode, {
      startDate: addDays(startDate, -3),
      endDate: localIsoDate(now),
    });
    const matchedTransferIds = this.findMatchedTransferIds(bufferedTxns, accountTypeById);

    const checkingTxns = bufferedTxns.filter(
      (t) => !t.pending && t.date >= startDate && checkingAccountIds.has(t.accountId),
    );

    // Measure monthly average only across months where checking history exists.
    let earliestMonth: string | null = null;
    for (const t of checkingTxns) {
      const mk = t.date.slice(0, 7);
      if (!earliestMonth || mk < earliestMonth) earliestMonth = mk;
    }
    const startIdx = earliestMonth ? bucketOrder.indexOf(earliestMonth) : -1;
    const activeBuckets =
      startIdx >= 0 ? bucketOrder.slice(startIdx) : [bucketOrder[bucketOrder.length - 1]];
    const monthsMeasured = Math.max(1, activeBuckets.length);

    const monthMap = new Map<
      string,
      {
        otherIncome: number;
        otherCount: number;
        otherTransactionIds: string[];
        payroll: number;
        payrollCount: number;
        payrollTransactionIds: string[];
      }
    >();
    for (const mk of activeBuckets) {
      monthMap.set(mk, {
        otherIncome: 0,
        otherCount: 0,
        otherTransactionIds: [],
        payroll: 0,
        payrollCount: 0,
        payrollTransactionIds: [],
      });
    }

    const NON_PAYROLL_INFLOW =
      /transfer|paypal|venmo|zelle|cash\s*app|mobile\s*deposit|check\s*deposit|refund|interest|dividend|rebate|cash\s*back|healthequity|reimburse|\birs(?=\b|\d)|treasury/i;

    const positiveInflows = checkingTxns.filter((t) => t.amount > 0);
    const recurringIncomeCounts = new Map<string, number>();
    for (const t of positiveInflows) {
      if (
        t.category === 'Income' &&
        t.amount >= 500 &&
        !NON_PAYROLL_INFLOW.test(t.name) &&
        !NON_PAYROLL_INFLOW.test(t.merchantName)
      ) {
        const key = t.merchantName.toLowerCase().trim();
        recurringIncomeCounts.set(key, (recurringIncomeCounts.get(key) ?? 0) + 1);
      }
    }
    const recurringPayrollMerchants = new Set(
      [...recurringIncomeCounts.entries()].filter(([, c]) => c >= 2).map(([k]) => k),
    );

    let totalAmount = 0;
    let transactionCount = 0;
    let payrollTotal = 0;
    let excludedPaystubCount = 0;
    let excludedInternalTransferCount = 0;
    const otherTransactionIds: string[] = [];
    const payrollTransactionIds: string[] = [];

    type IncomeSourceAgg = {
      merchantName: string;
      total: number;
      currentMonthTotal: number;
      count: number;
      lastDate: string;
      transactionIds: string[];
    };
    const otherSourceMap = new Map<string, IncomeSourceAgg>();
    const payrollSourceMap = new Map<string, IncomeSourceAgg>();
    const currentIncomeMonth = bucketOrder[bucketOrder.length - 1];
    let currentMonthOther = 0;
    let currentMonthPayroll = 0;
    const recentInflows: OtherIncomeTransaction[] = [];

    const P2P_OTHER_INCOME = /\b(?:paypal|venmo|zelle|cash\s*app|apple\s*cash|square\s*cash|popmoney)\b/i;

    for (const t of positiveInflows) {
      const monthKey = t.date.slice(0, 7);
      const bucket = monthMap.get(monthKey);
      if (!bucket) continue;

      if (matchedTransferIds.has(t.transactionId)) {
        excludedInternalTransferCount++;
        continue;
      }
      const isP2PInflow = P2P_OTHER_INCOME.test(t.name) || P2P_OTHER_INCOME.test(t.merchantName);
      if (t.category === 'Transfer' && !isP2PInflow) {
        excludedInternalTransferCount++;
        continue;
      }
      const normMerchant = t.merchantName.toLowerCase().trim();
      const isNonPayrollHint =
        NON_PAYROLL_INFLOW.test(t.name) || NON_PAYROLL_INFLOW.test(t.merchantName);
      const isPaystub =
        ((PAYROLL_HINT.test(t.name) || PAYROLL_HINT.test(t.merchantName)) && !isNonPayrollHint) ||
        (t.category === 'Income' && t.amount >= 500 && recurringPayrollMerchants.has(normMerchant));

      if (isPaystub) {
        excludedPaystubCount += 1;
        payrollTotal += t.amount;
        payrollTransactionIds.push(t.transactionId);
        bucket.payroll += t.amount;
        bucket.payrollCount += 1;
        bucket.payrollTransactionIds.push(t.transactionId);
        const isCurMonth = monthKey === currentIncomeMonth;
        if (isCurMonth) currentMonthPayroll += t.amount;
        const prev = payrollSourceMap.get(normMerchant);
        if (prev) {
          prev.total += t.amount;
          if (isCurMonth) prev.currentMonthTotal += t.amount;
          prev.count += 1;
          prev.transactionIds.push(t.transactionId);
          if (t.date > prev.lastDate) prev.lastDate = t.date;
        } else {
          payrollSourceMap.set(normMerchant, {
            merchantName: t.merchantName,
            total: t.amount,
            currentMonthTotal: isCurMonth ? t.amount : 0,
            count: 1,
            lastDate: t.date,
            transactionIds: [t.transactionId],
          });
        }
        continue;
      }

      const maskMatch = t.name.match(/transfer\s+from\s+.*?(\d{4})\b/i);
      const isInternalTransfer =
        /online\s+banking\s+transfer\s+from/i.test(t.name) ||
        /\bach\s+credit\b|\bwire\s+transfer\b|\bexternal\s+transfer\b/i.test(t.name) ||
        Boolean(maskMatch && otherAccountMasks.has(maskMatch[1]));

      if (isInternalTransfer) {
        excludedInternalTransferCount += 1;
        continue;
      }

      // Only count Income, Other, or P2P inflows (not retail/spending-category refunds).
      if (t.category !== 'Income' && t.category !== 'Other' && !isP2PInflow) {
        continue;
      }

      // Skip negligible bank interest pennies (< $5).
      if (/^\s*interest\b/i.test(t.name) && t.amount < 5) {
        continue;
      }

      totalAmount += t.amount;
      transactionCount += 1;
      otherTransactionIds.push(t.transactionId);
      bucket.otherIncome += t.amount;
      bucket.otherCount += 1;
      bucket.otherTransactionIds.push(t.transactionId);
      const isCurMonth = monthKey === currentIncomeMonth;
      if (isCurMonth) currentMonthOther += t.amount;

      const prev = otherSourceMap.get(normMerchant);
      if (prev) {
        prev.total += t.amount;
        if (isCurMonth) prev.currentMonthTotal += t.amount;
        prev.count += 1;
        prev.transactionIds.push(t.transactionId);
        if (t.date > prev.lastDate) prev.lastDate = t.date;
      } else {
        otherSourceMap.set(normMerchant, {
          merchantName: t.merchantName,
          total: t.amount,
          currentMonthTotal: isCurMonth ? t.amount : 0,
          count: 1,
          lastDate: t.date,
          transactionIds: [t.transactionId],
        });
      }

      recentInflows.push({
        transactionId: t.transactionId,
        date: t.date,
        merchantName: t.merchantName,
        name: t.name,
        category: t.category,
        amount: round2(t.amount),
      });
    }

    recentInflows.sort((a, b) => b.date.localeCompare(a.date));

    const toSourceList = (map: Map<string, IncomeSourceAgg>): OtherIncomeSource[] =>
      [...map.values()]
        .map((s) => ({
          merchantName: s.merchantName,
          total: round2(s.total),
          monthlyAverage: round2(completeMonthAverage(s.total, s.currentMonthTotal, monthsMeasured)),
          count: s.count,
          lastDate: s.lastDate,
          transactionIds: s.transactionIds,
        }))
        .sort((a, b) => b.total - a.total);

    const monthlyBreakdown: OtherIncomeMonthPoint[] = activeBuckets.map((month) => {
      const b = monthMap.get(month)!;
      const [y, m] = month.split('-').map(Number);
      const shortMonth = new Date(y, m - 1, 1, 12, 0, 0, 0).toLocaleString('en-US', {
        month: 'short',
      });
      return {
        month,
        label: `${shortMonth} '${String(y).slice(-2)}`,
        otherIncome: round2(b.otherIncome),
        otherCount: b.otherCount,
        otherTransactionIds: b.otherTransactionIds,
        payroll: round2(b.payroll),
        payrollCount: b.payrollCount,
        payrollTransactionIds: b.payrollTransactionIds,
        totalIncome: round2(b.otherIncome + b.payroll),
      };
    });

    return {
      monthsRequested,
      monthsMeasured,
      totalAmount: round2(totalAmount),
      monthlyAverage: round2(completeMonthAverage(totalAmount, currentMonthOther, monthsMeasured)),
      transactionCount,
      payrollTotal: round2(payrollTotal),
      payrollMonthlyAverage: round2(completeMonthAverage(payrollTotal, currentMonthPayroll, monthsMeasured)),
      excludedPaystubCount,
      excludedInternalTransferCount,
      otherTransactionIds,
      payrollTransactionIds,
      monthlyBreakdown,
      sources: toSourceList(otherSourceMap),
      payrollSources: toSourceList(payrollSourceMap),
      recentInflows: recentInflows.slice(0, 25),
    };
  }

  public getRecurringRules(mode: DataMode = this.getDataMode()): RecurringRule[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT merchant_key, action, display_name, category, cadence, amount, note, updated_at
         FROM recurring_rules
         WHERE is_demo = ?
         ORDER BY updated_at DESC`,
      )
      .all(isDemo) as Array<{
      merchant_key: string;
      action: 'dismissed' | 'corrected' | 'split' | 'combined';
      display_name: string | null;
      category: string | null;
      cadence: RecurringCadence | null;
      amount: number | null;
      note: string | null;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      merchantKey: r.merchant_key,
      action: r.action,
      displayName: r.display_name,
      category: r.category,
      cadence: r.cadence,
      amount: r.amount,
      note: r.note,
      updatedAt: r.updated_at,
    }));
  }

  public setRecurringRule(input: {
    merchantKey: string;
    action: 'dismissed' | 'corrected' | 'split' | 'combined';
    displayName?: string | null;
    category?: string | null;
    cadence?: RecurringCadence | null;
    amount?: number | null;
    note?: string | null;
    mode?: DataMode;
  }): void {
    const mode = input.mode ?? this.getDataMode();
    const isDemo = mode === 'demo' ? 1 : 0;
    const key = input.merchantKey.trim().toLowerCase();
    if (!key) return;
    if (key.startsWith('manual::') && input.action === 'dismissed') {
      this.deleteManualBill(input.merchantKey.trim().slice('manual::'.length), mode);
      return;
    }
    const now = new Date().toISOString();
    const cleanedCategory = input.category?.trim() || null;
    const effectiveAction =
      key.startsWith('combined::') && input.action === 'corrected' ? 'combined' : input.action;

    this.db
      .prepare(
        `INSERT INTO recurring_rules (
           merchant_key, is_demo, action, display_name, category, cadence, amount, note, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(merchant_key, is_demo) DO UPDATE SET
           action = excluded.action,
           display_name = excluded.display_name,
           category = excluded.category,
           cadence = excluded.cadence,
           amount = excluded.amount,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(
        key,
        isDemo,
        effectiveAction,
        input.displayName?.trim() || null,
        cleanedCategory,
        input.cadence ?? null,
        input.amount != null && Number.isFinite(input.amount) && input.amount > 0
          ? round2(input.amount)
          : null,
        input.note?.trim() || null,
        now,
      );

    if (cleanedCategory) {
      this.ensureCategoryPersisted(cleanedCategory, isDemo, now);
    }
  }

  public deleteRecurringRule(merchantKey: string, mode: DataMode = this.getDataMode()): void {
    const isDemo = mode === 'demo' ? 1 : 0;
    const key = merchantKey.trim().toLowerCase();
    const existing = this.db
      .prepare('SELECT action FROM recurring_rules WHERE merchant_key = ? AND is_demo = ?')
      .get(key, isDemo) as { action: string } | undefined;

    this.runInTransaction(() => {
      this.db
        .prepare('DELETE FROM recurring_rules WHERE merchant_key = ? AND is_demo = ?')
        .run(key, isDemo);
      // When merging/undoing a split rule, also remove its child tier rules (`${key}::%`).
      if (existing?.action === 'split') {
        this.db
          .prepare('DELETE FROM recurring_rules WHERE substr(merchant_key, 1, ?) = ? AND is_demo = ?')
          .run(`${key}::`.length, `${key}::`, isDemo);
      }
      // When uncombining a combined bill, also remove its transaction/merchant links.
      if (existing?.action === 'combined' || key.startsWith('combined::')) {
        this.db
          .prepare('DELETE FROM recurring_bill_links WHERE bill_key = ? AND is_demo = ?')
          .run(key, isDemo);
      }
    });
  }

  /**
   * Everything a reset with these filters deletes, so a preview can show exactly that:
   * the matching decisions, the tier rules of matched split bills, and the links of matched
   * combined bills.
   */
  public planRecurringReset(
    options: { actions?: Array<RecurringRule['action']>; merchantKeys?: string[] } = {},
    mode: DataMode = this.getDataMode(),
  ): { rules: RecurringRule[]; links: Array<{ billKey: string; type: string; value: string }> } {
    const all = this.getRecurringRules(mode);
    const links = this.db
      .prepare(
        `SELECT bill_key AS billKey, link_type AS type, link_value AS value
         FROM recurring_bill_links WHERE is_demo = ? ORDER BY bill_key, link_type, link_value`,
      )
      .all(mode === 'demo' ? 1 : 0) as Array<{ billKey: string; type: string; value: string }>;
    const actionSet = options.actions?.length ? new Set(options.actions) : null;
    // Blank keys match nothing. They must never widen the reset to every decision.
    const keySet = options.merchantKeys?.length
      ? new Set(options.merchantKeys.map((k) => k.trim().toLowerCase()).filter(Boolean))
      : null;
    if (!actionSet && !keySet) return { rules: all, links };

    const matched = all.filter(
      (r) =>
        (!actionSet || actionSet.has(r.action)) &&
        (!keySet || keySet.has(r.merchantKey.trim().toLowerCase())),
    );
    const matchedSet = new Set(matched);
    const splitPrefixes = matched.filter((r) => r.action === 'split').map((r) => `${r.merchantKey}::`);
    const combinedKeys = new Set(
      matched
        .filter((r) => r.action === 'combined' || r.merchantKey.startsWith('combined::'))
        .map((r) => r.merchantKey),
    );
    return {
      rules: all.filter((r) => matchedSet.has(r) || splitPrefixes.some((p) => r.merchantKey.startsWith(p))),
      links: links.filter((l) => combinedKeys.has(l.billKey)),
    };
  }

  /**
   * Resets saved recurring-bill decisions (and optionally manual bills) for the
   * active data mode so merchants revert to automatic detection.
   */
  public resetRecurringRules(
    options: {
      actions?: Array<RecurringRule['action']>;
      merchantKeys?: string[];
      includeManual?: boolean;
    } = {},
    mode: DataMode = this.getDataMode(),
  ): { deletedRules: number; deletedManualBills: number } {
    const isDemo = mode === 'demo' ? 1 : 0;
    let deletedRules = 0;
    let deletedManualBills = 0;

    this.runInTransaction(() => {
      const { rules, links } = this.planRecurringReset(options, mode);
      const deleteRule = this.db.prepare('DELETE FROM recurring_rules WHERE merchant_key = ? AND is_demo = ?');
      for (const rule of rules) deletedRules += Number(deleteRule.run(rule.merchantKey, isDemo).changes ?? 0);
      const deleteLinks = this.db.prepare('DELETE FROM recurring_bill_links WHERE bill_key = ? AND is_demo = ?');
      for (const billKey of new Set(links.map((l) => l.billKey))) deleteLinks.run(billKey, isDemo);

      if (options.includeManual) {
        const delManual = this.db
          .prepare('DELETE FROM manual_recurring_bills WHERE is_demo = ?')
          .run(isDemo);
        deletedManualBills = Number(delManual.changes ?? 0);
      }
    });

    return { deletedRules, deletedManualBills };
  }

  private dateDiffDays(a: string, b: string): number {
    return Math.round(
      Math.abs(new Date(`${a}T12:00:00Z`).getTime() - new Date(`${b}T12:00:00Z`).getTime()) /
        86_400_000,
    );
  }

  /**
   * Analyzes whether a chronologically sorted transaction series exhibits a
   * consistent weekly, biweekly, semimonthly, monthly, or annual billing cadence.
   * Tolerates occasional skipped cycles (2x gaps) on 4+ charge series and single
   * step-change price hikes (promo expiry or plan upgrade).
   */
  private analyzeCadenceForSeries(
    sorted: FinanceTransaction[],
    allowWideAmountVariance: boolean,
    maxAmountDeviation = 0.25,
  ): {
    cadence: RecurringCadence;
    inlierRatio: number;
    hadStepChange: boolean;
    maxDeviation: number;
  } | null {
    if (sorted.length < 2) return null;
    const amounts = sorted.map((t) => Math.abs(t.amount));
    const avgAmt = amounts.reduce((s, v) => s + v, 0) / amounts.length;
    const maxDeviation = maxDeviationFrom(amounts, avgAmt);

    const intervals: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const diff = this.dateDiffDays(sorted[i - 1].date, sorted[i].date);
      if (diff > 0) intervals.push(diff);
    }
    if (intervals.length === 0) return null;

    const sortedInts = [...intervals].sort((a, b) => a - b);
    const midIdx = Math.floor(sortedInts.length / 2);
    const medianInterval =
      sortedInts.length % 2 === 1
        ? sortedInts[midIdx]
        : (sortedInts[midIdx - 1] + sortedInts[midIdx]) / 2;

    const matchCadenceWindow = (
      medMin: number,
      medMax: number,
      strictMin: number,
      strictMax: number,
      inlierMin: number,
      inlierMax: number,
      skipMin?: number,
      skipMax?: number,
    ): { matched: boolean; inlierRatio: number } => {
      if (medianInterval < medMin || medianInterval > medMax) {
        return { matched: false, inlierRatio: 0 };
      }
      if (intervals.length <= 2) {
        const minInt = sortedInts[0];
        const maxInt = sortedInts[sortedInts.length - 1];
        const ok = minInt >= strictMin && maxInt <= strictMax;
        return { matched: ok, inlierRatio: ok ? 1 : 0 };
      }
      let inliers = 0;
      let skipped = 0;
      for (const gap of intervals) {
        if (gap >= inlierMin && gap <= inlierMax) inliers++;
        else if (skipMin != null && skipMax != null && gap >= skipMin && gap <= skipMax) skipped++;
      }
      const inlierRatio = inliers / intervals.length;
      const coveredRatio = (inliers + skipped) / intervals.length;
      return {
        matched: inlierRatio >= 0.65 && coveredRatio >= 0.8,
        inlierRatio,
      };
    };

    let cadence: RecurringCadence | null = null;
    let inlierRatio = 0;

    const annual = matchCadenceWindow(345, 385, 335, 395, 335, 395);
    if (annual.matched) {
      cadence = 'annual';
      inlierRatio = annual.inlierRatio;
    } else {
      const monthly = matchCadenceWindow(25, 35, 18, 42, 21, 40, 52, 70);
      if (monthly.matched) {
        cadence = 'monthly';
        inlierRatio = monthly.inlierRatio;
      } else {
        const biweekly = matchCadenceWindow(12, 18, 7, 23, 10, 20, 25, 36);
        if (biweekly.matched) {
          // Semimonthly (two fixed days a month, e.g. 5th & 20th) averages ~15.2 days between charges
          // and keeps its days of month; biweekly averages 14 and drifts ~2.4 days per month.
          const avgInterval = intervals.reduce((s, v) => s + v, 0) / intervals.length;
          if (sorted.length >= 4 && avgInterval >= 14.6 && this.hasTwoFixedMonthDays(sorted)) {
            cadence = 'semimonthly';
            inlierRatio = biweekly.inlierRatio;
          } else if (avgInterval <= 16) {
            cadence = 'biweekly';
            inlierRatio = biweekly.inlierRatio;
          }
        }
        if (!cadence) {
          const weekly = matchCadenceWindow(6, 8, 4, 11, 5, 10, 12, 16);
          if (weekly.matched) {
            cadence = 'weekly';
            inlierRatio = weekly.inlierRatio;
          }
        }
      }
    }

    if (!cadence) return null;

    let hadStepChange = false;
    if (maxDeviation > maxAmountDeviation && !allowWideAmountVariance) {
      // Allow a single step-change (e.g., promo expiry or plan upgrade) when both sides
      // form tight plateaus and the jump is within 2.5x.
      if (amounts.length >= 3) {
        const plateauTol = Math.max(0.08, maxAmountDeviation * 0.5);
        // Running totals from each end, so a split point costs the same however long the series is.
        const runningStats = (values: number[]) => {
          let sum = 0;
          let low = Infinity;
          let high = -Infinity;
          return values.map((v, i) => {
            sum += v;
            low = Math.min(low, v);
            high = Math.max(high, v);
            const mean = sum / (i + 1);
            return { mean, dev: Math.max(high - mean, mean - low) / Math.max(mean, 0.01) };
          });
        };
        const fromStart = runningStats(amounts);
        const fromEnd = runningStats([...amounts].reverse());
        for (let k = 1; k < amounts.length; k++) {
          const { mean: lMean, dev: lDev } = fromStart[k - 1];
          const { mean: rMean, dev: rDev } = fromEnd[amounts.length - k - 1];
          const ratio = Math.max(lMean, rMean) / Math.max(Math.min(lMean, rMean), 0.01);
          if (lDev <= plateauTol && rDev <= plateauTol && ratio <= 2.5) {
            hadStepChange = true;
            break;
          }
        }
      }
      // For very regular 4+ charge series, allow up to 35% deviation from the median amount
      // when not running in tight sub-clustering mode (maxAmountDeviation >= 0.2).
      if (!hadStepChange && amounts.length >= 4 && inlierRatio === 1 && maxAmountDeviation >= 0.2) {
        const sortedAmts = [...amounts].sort((a, b) => a - b);
        const aMid = Math.floor(sortedAmts.length / 2);
        const medAmt =
          sortedAmts.length % 2 === 1
            ? sortedAmts[aMid]
            : (sortedAmts[aMid - 1] + sortedAmts[aMid]) / 2;
        const medMaxDev = maxDeviationFrom(amounts, medAmt);
        if (medMaxDev <= 0.35) {
          hadStepChange = true;
        }
      }
      if (!hadStepChange) return null;
    }

    return { cadence, inlierRatio, hadStepChange, maxDeviation };
  }

  private detectCadenceForSeries(
    sorted: FinanceTransaction[],
    allowWideAmountVariance: boolean,
    maxAmountDeviation = 0.25,
  ): RecurringCadence | null {
    return (
      this.analyzeCadenceForSeries(sorted, allowWideAmountVariance, maxAmountDeviation)?.cadence ??
      null
    );
  }

  /**
   * True when every charge falls within 3 days of one of two days of the month that are
   * 10-20 days apart (e.g. the 5th and 20th, or the 15th and month-end).
   */
  /** The two fixed days of month (31 = month end) a semimonthly series lands on, or undefined. */
  private semimonthlyDays(sorted: FinanceTransaction[]): [number, number] | undefined {
    const days = sorted.map((t) => {
      const d = Number(t.date.slice(8, 10));
      const [y, m] = t.date.split('-').map(Number);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return d >= last - 2 && d >= 28 ? 31 : d;
    });
    const low = days.filter((d) => d <= 22).sort((a, b) => a - b);
    const high = days.filter((d) => d > 22).sort((a, b) => a - b);
    const mid = (a: number[]) => a[Math.floor(a.length / 2)];
    if (low.length >= 2 && high.length >= 2) return [mid(low), mid(high)];
    // Two days both under 22 (e.g. 1st and 15th, or 5th and 20th): split on the biggest gap.
    const all = [...days].sort((a, b) => a - b);
    let cut = -1;
    let gap = 0;
    for (let i = 0; i < all.length - 1; i++) if (all[i + 1] - all[i] > gap) { gap = all[i + 1] - all[i]; cut = i; }
    if (cut < 0 || gap < 8) return undefined;
    return [mid(all.slice(0, cut + 1)), mid(all.slice(cut + 1))];
  }

  private hasTwoFixedMonthDays(sorted: FinanceTransaction[]): boolean {
    const days = sorted
      .map((t) => {
        const d = Number(t.date.slice(8, 10));
        const [y, m] = t.date.split('-').map(Number);
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
        // Treat the last 3 days of any month as one "month-end" day.
        return d >= last - 2 && d >= 28 ? 31 : d;
      })
      .sort((a, b) => a - b);
    for (let i = 0; i < days.length - 1; i++) {
      const spreadLow = days[i] - days[0];
      const spreadHigh = days[days.length - 1] - days[i + 1];
      if (spreadLow > 3 || spreadHigh > 3 || i < 1 || days.length - i < 3) continue;
      const gap = days[i + 1] - days[i];
      if (gap >= 10 && gap <= 20) return true;
    }
    return false;
  }

  /**
   * Splits a merchant's transactions into tight price-tier clusters (within ±4% or ±$0.50)
   * so vendors with multiple fixed plans or bundled loans are detected independently.
   */
  private clusterTransactionsByAmount(list: FinanceTransaction[]): FinanceTransaction[][] {
    const byAmt = [...list].sort((a, b) => Math.abs(a.amount) - Math.abs(b.amount));
    const clusters: Array<{ mean: number; sum: number; items: FinanceTransaction[] }> = [];
    for (const t of byAmt) {
      const amt = Math.abs(t.amount);
      const match = clusters.find((c) => Math.abs(amt - c.mean) <= Math.max(0.5, c.mean * 0.04));
      if (match) {
        match.items.push(t);
        match.sum += amt;
        match.mean = match.sum / match.items.length;
      } else {
        clusters.push({ mean: amt, sum: amt, items: [t] });
      }
    }
    return clusters.map((c) => c.items.sort((a, b) => a.date.localeCompare(b.date)));
  }

  /**
   * Fallback clustering by circular day-of-month (within ±5 days) when a merchant
   * has multiple separate bills of the exact same dollar amount.
   */
  private clusterTransactionsByDayOfMonth(
    list: FinanceTransaction[],
  ): Array<{ medianDay: number; items: FinanceTransaction[] }> {
    const withDay = list
      .map((t) => ({ txn: t, day: Number(t.date.slice(8, 10)) || 15 }))
      .sort((a, b) => a.day - b.day);

    const circularDist = (a: number, b: number): number => {
      const d = Math.abs(a - b);
      return Math.min(d, 30 - d);
    };

    const clusters: Array<{ anchorDay: number; items: FinanceTransaction[] }> = [];
    for (const entry of withDay) {
      const match = clusters.find((c) => circularDist(entry.day, c.anchorDay) <= 5);
      if (match) {
        match.items.push(entry.txn);
      } else {
        clusters.push({ anchorDay: entry.day, items: [entry.txn] });
      }
    }

    return clusters
      .map((c) => {
        const sortedItems = c.items.sort((a, b) => a.date.localeCompare(b.date));
        const days = sortedItems.map((t) => Number(t.date.slice(8, 10)) || 15).sort((a, b) => a - b);
        const medianDay = days[Math.floor(days.length / 2)] ?? c.anchorDay;
        return { medianDay, items: sortedItems };
      })
      .sort((a, b) => a.medianDay - b.medianDay);
  }

  private allocateSplitTierKey(
    baseKey: string,
    avg: number,
    usedKeys: Set<string>,
    rules: Map<string, RecurringRule>,
  ): string {
    const roundedKey = `${baseKey}::${Math.round(avg)}`;
    const centsKey = `${baseKey}::${avg.toFixed(2)}`;
    if (!usedKeys.has(centsKey) && rules.has(centsKey) && !rules.has(roundedKey)) {
      usedKeys.add(centsKey);
      return centsKey;
    }
    if (!usedKeys.has(roundedKey)) {
      usedKeys.add(roundedKey);
      return roundedKey;
    }
    if (!usedKeys.has(centsKey)) {
      usedKeys.add(centsKey);
      return centsKey;
    }
    let suffix = 2;
    while (usedKeys.has(`${centsKey}_${suffix}`)) suffix++;
    const key = `${centsKey}_${suffix}`;
    usedKeys.add(key);
    return key;
  }

  /**
   * Partitions a merchant's sorted transactions into sub-groups for splitting,
   * preferring distinct amount tiers and falling back to billing day-of-month.
   */
  private partitionSplitMerchant(
    baseKey: string,
    sorted: FinanceTransaction[],
    rules: Map<string, RecurringRule>,
  ): {
    strategy: 'amount' | 'schedule';
    groups: Array<{
      tierKey: string;
      items: FinanceTransaction[];
      cadence: RecurringCadence;
      avg: number;
      medianDay: number;
    }>;
  } {
    const amountClusters = this.clusterTransactionsByAmount(sorted);
    if (amountClusters.length >= 2) {
      const usedKeys = new Set<string>();
      const groups = amountClusters.map((items) => {
        const avg = items.reduce((s, t) => s + Math.abs(t.amount), 0) / items.length;
        const tierKey = this.allocateSplitTierKey(baseKey, avg, usedKeys, rules);
        const cRule = rules.get(tierKey);
        const detected = this.detectCadenceForSeries(items, cRule?.action === 'corrected', 0.1);
        const cadence: RecurringCadence =
          cRule?.action === 'corrected' ? (cRule.cadence ?? detected ?? 'monthly') : (detected ?? 'monthly');
        const days = items.map((t) => Number(t.date.slice(8, 10)) || 15).sort((a, b) => a - b);
        const medianDay = days[Math.floor(days.length / 2)] ?? 15;
        return { tierKey, items, cadence, avg, medianDay };
      });
      return { strategy: 'amount', groups };
    }

    if (sorted.length >= 2) {
      const dayClusters = this.clusterTransactionsByDayOfMonth(sorted);
      if (dayClusters.length >= 2) {
        const usedKeys = new Set<string>();
        const groups = dayClusters.map(({ medianDay, items }) => {
          let tierKey = `${baseKey}::day${medianDay}`;
          if (usedKeys.has(tierKey)) {
            let suffix = 2;
            while (usedKeys.has(`${tierKey}_${suffix}`)) suffix++;
            tierKey = `${tierKey}_${suffix}`;
          }
          usedKeys.add(tierKey);
          const avg = items.reduce((s, t) => s + Math.abs(t.amount), 0) / items.length;
          const cRule = rules.get(tierKey);
          const detected = this.detectCadenceForSeries(items, cRule?.action === 'corrected', 0.1);
          const cadence: RecurringCadence =
            cRule?.action === 'corrected' ? (cRule.cadence ?? detected ?? 'monthly') : (detected ?? 'monthly');
          return { tierKey, items, cadence, avg, medianDay };
        });
        return { strategy: 'schedule', groups };
      }
    }

    return { strategy: 'amount', groups: [] };
  }

  /**
   * Determines whether a non-tiered recurring bill appears to bundle 2+ distinct
   * charges (e.g. two separate monthly loans under one merchant) and can be split.
   */
  private canSplitTransactionSeries(
    sorted: FinanceTransaction[],
    cadence: RecurringCadence,
  ): boolean {
    if (sorted.length < 2) return false;
    const monthCounts = new Map<string, number>();
    for (const t of sorted) {
      const ym = t.date.slice(0, 7);
      monthCounts.set(ym, (monthCounts.get(ym) ?? 0) + 1);
    }
    const hasMultiChargeMonth = [...monthCounts.values()].some((cnt) => cnt >= 2);

    const amountClusters = this.clusterTransactionsByAmount(sorted);
    if (
      amountClusters.length >= 2 &&
      (amountClusters.some((c) => c.length >= 2) ||
        cadence === 'weekly' ||
        cadence === 'biweekly' ||
        hasMultiChargeMonth)
    ) {
      return true;
    }

    const dayClusters = this.clusterTransactionsByDayOfMonth(sorted);
    return (
      dayClusters.length >= 2 &&
      (hasMultiChargeMonth || cadence === 'weekly' || cadence === 'biweekly')
    );
  }

  /**
   * Detects recurring bills & subscriptions across transaction history.
   *
   * When a recurring outflow on a checking/savings account is a credit-card
   * autopay payment matching inflows on a connected credit card account:
   * - If the source card already has a directly detected recurring subscription
   *   (e.g., Garmin on Barclays), the checking card-payment row is deduplicated
   *   so the subscription appears once under the vendor/product name.
   * - If the source card has a single/dominant vendor whose charges were not
   *   detected directly (e.g., due to a price change or statement credit, like
   *   Disney+ on Blue Cash Everyday), the subscription is resolved to that
   *   vendor/product name and attributed to the card it is charged against.
   */
  public getRecurringBills(mode: DataMode = this.getDataMode()): RecurringBill[] {
    return this.analyzeRecurringBills(mode).bills;
  }

  public getSuggestedBills(mode: DataMode = this.getDataMode()): RecurringBill[] {
    return this.analyzeRecurringBills(mode).suggested;
  }

  private analyzeRecurringBills(
    mode: DataMode = this.getDataMode(),
  ): { bills: RecurringBill[]; suggested: RecurringBill[] } {
    // Query ~760 days so annual renewals retain 2 billing cycles year-round, while
    // non-annual detection continues to operate on the 410-day recent window.
    const startDate = isoDateDaysAgo(760);
    const recentCutoff = isoDateDaysAgo(410);
    const txns = this.queryAllTransactions(mode, { startDate });
    const rules = new Map(this.getRecurringRules(mode).map((r) => [r.merchantKey, r]));
    const accounts = this.getAccounts(mode);
    const accountById = new Map(accounts.map((a) => [a.accountId, a]));

    const cadenceMeta: Record<RecurringCadence, { cycleDays: number; monthlyFactor: number }> = {
      weekly: { cycleDays: 7, monthlyFactor: CADENCE_MONTHLY_FACTOR.weekly },
      biweekly: { cycleDays: 14, monthlyFactor: CADENCE_MONTHLY_FACTOR.biweekly },
      semimonthly: { cycleDays: 15, monthlyFactor: CADENCE_MONTHLY_FACTOR.semimonthly },
      monthly: { cycleDays: 30, monthlyFactor: CADENCE_MONTHLY_FACTOR.monthly },
      annual: { cycleDays: 365, monthlyFactor: CADENCE_MONTHLY_FACTOR.annual },
    };

    const dateDiffDays = (a: string, b: string): number => this.dateDiffDays(a, b);
    const analyzeCadenceForSeries = (
      sorted: FinanceTransaction[],
      allowWideAmountVariance: boolean,
      maxAmountDeviation = 0.25,
    ) => this.analyzeCadenceForSeries(sorted, allowWideAmountVariance, maxAmountDeviation);
    const detectCadenceForSeries = (
      sorted: FinanceTransaction[],
      allowWideAmountVariance: boolean,
      maxAmountDeviation = 0.25,
    ): RecurringCadence | null =>
      this.detectCadenceForSeries(sorted, allowWideAmountVariance, maxAmountDeviation);
    const clusterByAmount = (list: FinanceTransaction[]): FinanceTransaction[][] =>
      this.clusterTransactionsByAmount(list);

    // Variable retail/restaurant categories should not be amount-subclustered unless they match
    // a known subscription descriptor (e.g., Amazon Prime).
    const VARIABLE_SPEND_CATEGORIES = new Set(['Groceries', 'Dining', 'Shopping', 'Travel', 'Entertainment']);
    // Utility, telecom, housing, insurance & loan bills legitimately fluctuate month-to-month,
    // so allow wider amount variance on clean monthly cycles.
    const VARIABLE_BILL_CATEGORIES = new Set(['Utilities', 'Telecom', 'Housing', 'Insurance', 'Loan Payment']);
    // Categories eligible for single-cycle "Suggested Bill" prompts when not in KNOWN_SUBSCRIPTION_PATTERN.
    const SUGGESTED_BILL_CATEGORIES = new Set(['Utilities', 'Telecom', 'Insurance', 'Subscriptions', 'Housing']);

    const singleCycleCutoff = isoDateDaysAgo(45);
    const SINGLE_CYCLE_MAX_APPLE = 75;
    const SINGLE_CYCLE_MAX_KNOWN = 250;
    const todayIso = isoDateDaysAgo(0);

    const scoreBillConfidence = (params: {
      occurrences: number;
      cadence: RecurringCadence;
      isKnownSub: boolean;
      isUserManaged: boolean;
      isManual?: boolean;
      category: string;
      inlierRatio?: number;
      hadStepChange?: boolean;
      maxDeviation?: number;
    }): { confidence: BillConfidence; confidenceScore: number; confidenceReason: string } => {
      if (params.isManual) {
        return { confidence: 'high', confidenceScore: 100, confidenceReason: 'Manual bill' };
      }
      if (params.isUserManaged) {
        return { confidence: 'high', confidenceScore: 100, confidenceReason: 'Confirmed by you' };
      }
      let score =
        params.occurrences >= 6
          ? 92
          : params.occurrences >= 4
            ? 85
            : params.occurrences === 3
              ? 75
              : params.occurrences === 2
                ? 55
                : 35;
      if (params.isKnownSub) score += 20;
      const dev = params.maxDeviation ?? 0;
      if (params.occurrences >= 2) {
        if (dev <= 0.03) score += 10;
        else if (dev <= 0.15) score += 5;
        else if (params.hadStepChange || dev > 0.25) score -= 5;
      }
      const inliers = params.inlierRatio ?? 1;
      if (params.occurrences >= 3) {
        if (inliers >= 0.99) score += 8;
        else if (inliers < 0.9) score -= 8;
      }
      if (!params.isKnownSub && VARIABLE_SPEND_CATEGORIES.has(params.category)) {
        score -= 15;
      }
      const confidenceScore = Math.max(0, Math.min(100, Math.round(score)));
      const confidence: BillConfidence =
        confidenceScore >= 75 ? 'high' : confidenceScore >= 50 ? 'medium' : 'low';
      const parts: string[] = [
        `${params.occurrences} ${params.cadence} charge${params.occurrences === 1 ? '' : 's'}`,
      ];
      if (params.isKnownSub) parts.push('known subscription');
      else if (params.occurrences >= 2 && dev <= 0.03) parts.push('steady amount');
      else if (params.hadStepChange) parts.push('price change detected');
      else if (params.occurrences >= 3 && inliers < 0.9) parts.push('skipped cycle tolerated');
      return { confidence, confidenceScore, confidenceReason: parts.join(' · ') };
    };

    const computeActivityState = (
      lastDate: string,
      cadence: RecurringCadence,
      occurrences: number,
    ): { daysSinceLast: number; isInactive: boolean } => {
      // Signed difference so future-dated pending/scheduled charges report 0 days elapsed.
      const signedDays = Math.round(
        (new Date(`${todayIso}T12:00:00Z`).getTime() - new Date(`${lastDate}T12:00:00Z`).getTime()) /
          86_400_000,
      );
      const daysSinceLast = Math.max(0, signedDays);
      if (occurrences === 0) return { daysSinceLast: 0, isInactive: false };
      // Allow ~1.5 billing cycles (and ~35 days past 1 year for annual plans) so weekend/holiday
      // posting delays never prematurely flag active subscriptions as inactive.
      const thresholdDays =
        cadence === 'annual'
          ? 400
          : cadence === 'monthly'
            ? 45
            : cadence === 'biweekly' || cadence === 'semimonthly'
              ? 28
              : 14;
      return { daysSinceLast, isInactive: daysSinceLast > thresholdDays };
    };

    // Index credit card inflows (for matching checking card payments) and card purchases.
    const cardIdsWithInflows = new Set<string>();
    // Cents, then day, then the cards paid that amount on that day.
    const cardsByInflow = new Map<number, Map<number, Set<string>>>();
    const epochDay = (isoDate: string): number =>
      Math.round(new Date(`${isoDate}T12:00:00Z`).getTime() / 86_400_000);
    const ccPurchasesByAccountId = new Map<string, FinanceTransaction[]>();
    for (const t of txns) {
      const acc = accountById.get(t.accountId);
      if (acc?.type !== 'credit') continue;
      if (t.amount > 0) {
        cardIdsWithInflows.add(t.accountId);
        const cents = Math.round(t.amount * 100);
        const byDay = cardsByInflow.get(cents) ?? new Map<number, Set<string>>();
        const day = epochDay(t.date);
        byDay.set(day, (byDay.get(day) ?? new Set<string>()).add(t.accountId));
        cardsByInflow.set(cents, byDay);
      } else if (t.amount < 0 && !NON_SPENDING_CATEGORIES.has(t.category)) {
        const list = ccPurchasesByAccountId.get(t.accountId) ?? [];
        list.push(t);
        ccPurchasesByAccountId.set(t.accountId, list);
      }
    }

    // Load user-combined bill links (`transaction` IDs and `merchant` keys) so combined
    // bills are assembled first and their transactions are excluded from auto-detection.
    const isDemo = mode === 'demo' ? 1 : 0;
    const linkRows = this.db
      .prepare(
        `SELECT bill_key, link_type, link_value
         FROM recurring_bill_links
         WHERE is_demo = ?`,
      )
      .all(isDemo) as Array<{
      bill_key: string;
      link_type: 'transaction' | 'merchant';
      link_value: string;
    }>;
    const billLinksByKey = new Map<string, { txnIds: Set<string>; merchantKeys: Set<string> }>();
    for (const row of linkRows) {
      let entry = billLinksByKey.get(row.bill_key);
      if (!entry) {
        entry = { txnIds: new Set<string>(), merchantKeys: new Set<string>() };
        billLinksByKey.set(row.bill_key, entry);
      }
      if (row.link_type === 'transaction') {
        entry.txnIds.add(row.link_value);
      } else if (row.link_type === 'merchant') {
        entry.merchantKeys.add(row.link_value.trim().toLowerCase());
      }
    }

    const claimedTxnIds = new Set<string>();
    const claimedMerchantKeys = new Set<string>();

    // Refund netting: match non-investment, non-Transfer inflows 1-to-1 to outflows on the
    // same account and normalized merchant key within [-2, +14] days and ±$0.05 so refunded
    // debits never trigger false-positive bills.
    // Each merchant's refunds by cents and day. The queues hold list positions, last first,
    // so pop() takes the first unused refund.
    const refundBuckets = new Map<string, Map<number, Map<number, number[]>>>();
    for (let i = txns.length - 1; i >= 0; i--) {
      const t = txns[i];
      if (t.amount <= 0) continue;
      if (accountById.get(t.accountId)?.type === 'investment') continue;
      if (NON_SPENDING_CATEGORIES.has(t.category) && t.category !== 'Other') continue;
      const rNorm = normalizeBillMerchantKey(t.merchantName);
      if (!rNorm) continue;
      const bKey = `${t.accountId}::${rNorm}`;
      const byCents = refundBuckets.get(bKey) ?? new Map<number, Map<number, number[]>>();
      const cents = Math.round(t.amount * 100);
      const byDay = byCents.get(cents) ?? new Map<number, number[]>();
      const day = epochDay(t.date);
      const queue = byDay.get(day) ?? [];
      queue.push(i);
      byDay.set(day, queue);
      byCents.set(cents, byDay);
      refundBuckets.set(bKey, byCents);
    }
    const refundedOutflowIds = new Set<string>();
    for (const t of txns) {
      if (t.amount >= 0) continue;
      if (accountById.get(t.accountId)?.type === 'investment') continue;
      const rNorm = normalizeBillMerchantKey(t.merchantName);
      if (!rNorm) continue;
      const bucket = refundBuckets.get(`${t.accountId}::${rNorm}`);
      if (!bucket) continue;
      const outAmt = Math.abs(t.amount);
      const outCents = Math.round(outAmt * 100);
      const outDay = epochDay(t.date);
      let match: number[] | undefined;
      for (let cents = outCents - 5; cents <= outCents + 5; cents++) {
        const byDay = bucket.get(cents);
        if (!byDay || Math.abs(cents / 100 - outAmt) > 0.05) continue;
        for (let day = outDay - 2; day <= outDay + 14; day++) {
          const queue = byDay.get(day);
          if (queue?.length && (!match || queue[queue.length - 1] < match[match.length - 1])) match = queue;
        }
      }
      if (match) {
        match.pop();
        refundedOutflowIds.add(t.transactionId);
      }
    }

    // Card payments made from checking are categorized as Transfer, but the second pass below
    // still needs them to resolve the vendor behind a card autopay. They are only used for that
    // matching and are dropped if no connected card explains them.
    const CARD_PAYMENT_TEXT = /\b(?:payment|pmt|epay\w*|autopay|auto\s*pay|card ending in|credit crd|crd)\b/i;
    const cardPaymentGroupKeys = new Set<string>();
    const normBuckets = new Map<string, FinanceTransaction[]>();
    for (const t of txns) {
      if (t.amount >= 0) continue;
      if (refundedOutflowIds.has(t.transactionId)) continue;
      if (NON_SPENDING_CATEGORIES.has(t.category)) {
        const isCardPaymentTransfer =
          t.category === 'Transfer' &&
          !t.categoryOverridden &&
          accountById.get(t.accountId)?.type === 'depository' &&
          CARD_PAYMENT_TEXT.test(`${t.merchantName} ${t.name}`);
        if (!isCardPaymentTransfer) continue;
        const cpKey = t.merchantName.trim().toLowerCase();
        if (cpKey) cardPaymentGroupKeys.add(cpKey);
      }
      // Exclude brokerage/investment account activity and outbound investment transfers.
      if (accountById.get(t.accountId)?.type === 'investment') continue;
      if (INVESTMENT_TRANSFER_PATTERN.test(`${t.merchantName} ${t.name}`)) continue;
      const normKey = normalizeBillMerchantKey(t.merchantName);
      if (!normKey) continue;
      const list = normBuckets.get(normKey) ?? [];
      list.push(t);
      normBuckets.set(normKey, list);
    }

    // Preserve exact merchant keys for clean merchants and saved recurring_rules;
    // only use the normalized key when 2+ drifted descriptors merge together.
    const groups = new Map<string, FinanceTransaction[]>();
    for (const [normKey, list] of normBuckets.entries()) {
      const exactKeys = new Set(list.map((t) => t.merchantName.trim().toLowerCase()).filter(Boolean));
      const ruledExact = [...exactKeys].find((ek) => rules.has(ek));
      const canonicalKey =
        ruledExact ?? (exactKeys.size === 1 ? [...exactKeys][0] : normKey);
      if (list.some((t) => cardPaymentGroupKeys.has(t.merchantName.trim().toLowerCase()))) {
        cardPaymentGroupKeys.add(canonicalKey);
      }
      const existing = groups.get(canonicalKey) ?? [];
      for (const t of list) existing.push(t);
      groups.set(canonicalKey, existing);
    }

    interface CandidateBill {
      rawKey: string;
      bill: RecurringBill;
      sorted: FinanceTransaction[];
      accountType: AccountType | null;
      hasRawCorrection: boolean;
    }

    const candidates: CandidateBill[] = [];
    const suggested: RecurringBill[] = [];
    const directCreditBillsByAccountId = new Map<string, RecurringBill[]>();
    const candidateKeys = new Set<string>();
    const seenKeys = new Set<string>();

    const allocateTierKey = (baseKey: string, avg: number): string => {
      const roundedKey = `${baseKey}::${Math.round(avg)}`;
      const centsKey = `${baseKey}::${avg.toFixed(2)}`;
      // Preserve an existing cents-qualified user rule even if a previously colliding
      // sibling tier disappears on a later sync.
      if (!candidateKeys.has(centsKey) && rules.has(centsKey) && !rules.has(roundedKey)) {
        return centsKey;
      }
      if (!candidateKeys.has(roundedKey)) return roundedKey;
      if (!candidateKeys.has(centsKey)) return centsKey;
      let suffix = 2;
      while (candidateKeys.has(`${centsKey}_${suffix}`)) suffix++;
      return `${centsKey}_${suffix}`;
    };

    const pushCandidate = (
      rawKey: string,
      sorted: FinanceTransaction[],
      detectedCadence: RecurringCadence,
      splitSourceKey: string | null = null,
      quality?: { inlierRatio?: number; hadStepChange?: boolean; maxDeviation?: number },
    ): void => {
      if (candidateKeys.has(rawKey)) return;
      candidateKeys.add(rawKey);
      const rule = rules.get(rawKey);
      if (rule?.action === 'dismissed') return;

      const latest = sorted[sorted.length - 1];
      const amounts = sorted.map((t) => Math.abs(t.amount));
      const totalDetected = amounts.reduce((s, v) => s + v, 0);
      const rawAvgPerCharge = totalDetected / amounts.length;
      let latestAmount = round2(amounts[amounts.length - 1] ?? 0);
      let previousAmount =
        amounts.length >= 2 ? round2(amounts[amounts.length - 2]) : null;
      // A combined bill bundles several charges per cycle (e.g. Spotify + iCloud). Its per-cycle
      // amount is the sum of each part's latest charge, and the trend compares each part with its
      // own previous charge, never one part with another.
      if (rule?.action === 'combined' && sorted.length >= 2) {
        const byPart = new Map<string, number[]>();
        for (const t of sorted) {
          const k = t.merchantName.trim().toLowerCase();
          const list = byPart.get(k) ?? [];
          list.push(Math.abs(t.amount));
          byPart.set(k, list);
        }
        let parts: number[][] = [...byPart.values()];
        if (parts.length === 1) {
          // One merchant with several fixed charges: split by amount tier instead.
          const tiers = this.clusterTransactionsByAmount(sorted).map((c) =>
            [...c].sort((a, b) => a.date.localeCompare(b.date)).map((t) => Math.abs(t.amount)),
          );
          if (tiers.length >= 2) parts = tiers;
        }
        if (parts.length >= 2) {
          latestAmount = round2(parts.reduce((s, p) => s + p[p.length - 1], 0));
          previousAmount = round2(
            parts.reduce((s, p) => s + (p.length >= 2 ? p[p.length - 2] : p[p.length - 1]), 0),
          );
        }
      }

      let priceTrend: PriceTrend | null = null;
      let priceChangePct: number | null = null;
      if (previousAmount !== null && previousAmount > 0) {
        const diff = latestAmount - previousAmount;
        const rawPct = round2((diff / previousAmount) * 100);
        if (Math.abs(diff) < 0.01 || Math.abs(rawPct) < 0.1) {
          priceTrend = 'steady';
          priceChangePct = 0;
        } else if (diff > 0) {
          priceTrend = 'up';
          priceChangePct = rawPct;
        } else {
          priceTrend = 'down';
          priceChangePct = rawPct;
        }
      }

      const isUserManaged = rule?.action === 'corrected' || rule?.action === 'combined';
      const finalCadence =
        isUserManaged ? (rule.cadence ?? detectedCadence) : detectedCadence;
      const { cycleDays, monthlyFactor } = cadenceMeta[finalCadence];

      // Compute the true historical monthly average strictly from detected transactions
      // (never overwritten by a user's manual expected/estimated amount).
      let trueMonthlyAvg: number;
      const hasMultiChargeMonth =
        rule?.action === 'combined' &&
        finalCadence === 'monthly' &&
        (() => {
          const counts = new Map<string, number>();
          for (const t of sorted) {
            const mk = t.date.slice(0, 7);
            counts.set(mk, (counts.get(mk) ?? 0) + 1);
          }
          return [...counts.values()].some((c) => c >= 2);
        })();
      if (finalCadence === 'monthly' && !hasMultiChargeMonth) {
        trueMonthlyAvg = rawAvgPerCharge;
      } else if (finalCadence === 'annual') {
        trueMonthlyAvg = rawAvgPerCharge / 12;
      } else {
        // Weekly / biweekly / semimonthly (or combined monthly with 2+ charges/mo):
        // average totals across complete calendar months when available
        // so neither a partial current month nor a mid-month start artificially depresses the average.
        const currentMonthKey = todayIso.slice(0, 7);
        const firstDate = sorted[0]?.date ?? '';
        const firstMonthKey = firstDate.slice(0, 7);
        const firstDayOfMonth = Number(firstDate.slice(8, 10));
        const skipPartialFirstMonth = Number.isFinite(firstDayOfMonth) && firstDayOfMonth > cycleDays;
        const byCompleteMonth = new Map<string, number>();
        for (const t of sorted) {
          const mk = t.date.slice(0, 7);
          if (mk < currentMonthKey && (!skipPartialFirstMonth || mk > firstMonthKey)) {
            byCompleteMonth.set(mk, (byCompleteMonth.get(mk) ?? 0) + Math.abs(t.amount));
          }
        }
        if (byCompleteMonth.size > 0) {
          const monthSum = [...byCompleteMonth.values()].reduce((s, v) => s + v, 0);
          trueMonthlyAvg = monthSum / byCompleteMonth.size;
        } else {
          trueMonthlyAvg = rawAvgPerCharge * monthlyFactor;
        }
      }

      const expectedPerCycle =
        isUserManaged && rule.amount != null ? round2(rule.amount) : null;
      const projectedPerCycle = expectedPerCycle ?? latestAmount;
      const latestAcc = accountById.get(latest.accountId) ?? null;

      // Upgrade legacy `Other` / `Shopping` category to `Subscriptions` for known subscription descriptors.
      const defaultCategory =
        (latest.category === 'Other' || latest.category === 'Shopping') &&
        isKnownSubscriptionDescriptor(`${latest.merchantName} ${latest.name}`)
          ? 'Subscriptions'
          : latest.category;

      const activity = computeActivityState(latest.date, finalCadence, sorted.length);
      // Charged on the last day of every month (Jul 31, Aug 31, Sep 30, ...): keep month-end dates.
      const isMonthEnd =
        (finalCadence === 'monthly' || finalCadence === 'annual') &&
        sorted.length >= 2 &&
        sorted.some((t) => Number(t.date.slice(8, 10)) < 31) &&
        sorted.every((t) => {
          const [y, m, d] = t.date.split('-').map(Number);
          return d === new Date(Date.UTC(y, m, 0)).getUTCDate();
        });
      const isKnownSubForScore = sorted.some((t) =>
        isKnownSubscriptionDescriptor(`${t.merchantName} ${t.name}`),
      );
      const confidenceMeta = scoreBillConfidence({
        occurrences: sorted.length,
        cadence: finalCadence,
        isKnownSub: isKnownSubForScore,
        isUserManaged,
        category: isUserManaged && rule.category ? rule.category : defaultCategory,
        inlierRatio: quality?.inlierRatio,
        hadStepChange: quality?.hadStepChange,
        maxDeviation: quality?.maxDeviation,
      });

      const semiDays = finalCadence === 'semimonthly' ? this.semimonthlyDays(sorted) : undefined;
      const bill: RecurringBill = {
        merchantKey: rawKey,
        merchantName:
          isUserManaged && rule.displayName
            ? rule.displayName
            : latest.merchantName,
        originalMerchantName: latest.merchantName,
        category:
          isUserManaged && rule.category ? rule.category : defaultCategory,
        averageAmount: round2(trueMonthlyAvg),
        expectedAmount: expectedPerCycle,
        latestAmount,
        previousAmount,
        priceTrend,
        priceChangePct,
        cadence: finalCadence,
        estimatedMonthly: round2(projectedPerCycle * monthlyFactor),
        lastDate: latest.date,
        nextExpectedDate: advanceByCadence(latest.date, finalCadence, 1, isMonthEnd, semiDays),
        ...(semiDays ? { semimonthlyDays: semiDays } : {}),
        monthEnd: isMonthEnd || undefined,
        daysSinceLast: activity.daysSinceLast,
        isInactive: activity.isInactive,
        occurrences: sorted.length,
        accountId: latest.accountId,
        accountName: latest.accountName,
        paidFromAccountName: null,
        paymentMerchantKey: null,
        ruleAction:
          rule?.action === 'combined'
            ? 'combined'
            : rule?.action === 'corrected'
              ? 'corrected'
              : null,
        isCombined: rule?.action === 'combined',
        note: rule?.note ?? null,
        transactionIds: sorted.map((t) => t.transactionId),
        canSplit:
          !rawKey.includes('::') &&
          rule?.action !== 'combined' &&
          this.canSplitTransactionSeries(sorted, finalCadence),
        splitSourceKey,
        ...confidenceMeta,
      };

      candidates.push({
        rawKey,
        bill,
        sorted,
        accountType: latestAcc?.type ?? null,
        hasRawCorrection: isUserManaged,
      });

      if (latestAcc?.type === 'credit') {
        const listForCard = directCreditBillsByAccountId.get(latest.accountId) ?? [];
        listForCard.push(bill);
        directCreditBillsByAccountId.set(latest.accountId, listForCard);
      }
    };

    // Assemble user-combined bills first so linked transactions (including Transfer outflows)
    // and linked merchants are claimed before automatic merchant grouping runs.
    for (const [billKey, rule] of rules.entries()) {
      if (rule.action !== 'combined') continue;
      const links = billLinksByKey.get(billKey);
      const matched: FinanceTransaction[] = [];
      if (links) {
        for (const t of txns) {
          if (t.amount >= 0) continue;
          if (accountById.get(t.accountId)?.type === 'investment') continue;
          const mKey = t.merchantName.trim().toLowerCase();
          if (links.txnIds.has(t.transactionId) || (mKey && links.merchantKeys.has(mKey))) {
            matched.push(t);
            claimedTxnIds.add(t.transactionId);
          }
        }
        for (const mk of links.merchantKeys) {
          claimedMerchantKeys.add(mk);
          seenKeys.add(mk);
        }
      }
      if (matched.length > 0) {
        const sorted = matched.sort((a, b) => a.date.localeCompare(b.date));
        const detected = detectCadenceForSeries(sorted, true) ?? 'monthly';
        pushCandidate(billKey, sorted, rule.cadence ?? detected);
      } else {
        seenKeys.add(billKey);
        const finalCadence = rule.cadence ?? 'monthly';
        const finalAmount = rule.amount ?? 0;
        const { cycleDays, monthlyFactor } = cadenceMeta[finalCadence];
        const todayStr = isoDateDaysAgo(0);
        candidates.push({
          rawKey: billKey,
          bill: {
            merchantKey: billKey,
            merchantName: rule.displayName || billKey,
            originalMerchantName: rule.displayName || billKey,
            category: rule.category || 'Loan Payment',
            averageAmount: 0,
            expectedAmount: rule.amount != null ? round2(rule.amount) : null,
            latestAmount: round2(finalAmount),
            previousAmount: null,
            priceTrend: null,
            priceChangePct: null,
            cadence: finalCadence,
            estimatedMonthly: round2(finalAmount * monthlyFactor),
            lastDate: todayStr,
            nextExpectedDate: advanceByCadence(todayStr, finalCadence),
            daysSinceLast: 0,
            isInactive: false,
            occurrences: 0,
            accountName: 'Combined bill',
            paidFromAccountName: null,
            paymentMerchantKey: null,
            ruleAction: 'combined',
            isCombined: true,
            note: rule.note ?? null,
            canSplit: false,
          },
          sorted: [],
          accountType: null,
          hasRawCorrection: true,
        });
      }
    }

    for (const [key, list] of groups.entries()) {
      if (claimedMerchantKeys.has(key)) continue;
      const unclaimedList = list.filter((t) => !claimedTxnIds.has(t.transactionId));
      if (unclaimedList.length === 0) continue;
      const rootRule = rules.get(key) ?? rules.get(normalizeBillMerchantKey(key));
      if (rootRule?.action === 'dismissed') continue;

      const fullSorted = [...unclaimedList].sort((a, b) => a.date.localeCompare(b.date));
      const recentSorted = fullSorted.filter((t) => t.date >= recentCutoff);
      const sorted = recentSorted.length > 0 ? recentSorted : [];

      // Annual-only check over the full 760-day window so annual renewals remain detected
      // year-round even when their prior renewal falls outside the 410-day window.
      const tryAnnualFullWindow = (): boolean => {
        if (fullSorted.length < 2) return false;
        const isKnownFull = fullSorted.some((t) =>
          isKnownSubscriptionDescriptor(`${t.merchantName} ${t.name}`),
        );
        const latestFull = fullSorted[fullSorted.length - 1];
        const isVariableBillFull = VARIABLE_BILL_CATEGORIES.has(latestFull.category);
        const annualDev = fullSorted.length === 2 && !isKnownFull ? 0.15 : 0.25;
        const annualAnalysis = analyzeCadenceForSeries(
          fullSorted,
          rootRule?.action === 'corrected' || isVariableBillFull,
          annualDev,
        );
        if (annualAnalysis?.cadence === 'annual') {
          pushCandidate(key, fullSorted, 'annual', null, annualAnalysis);
          return true;
        }
        return false;
      };

      if (sorted.length === 0) {
        tryAnnualFullWindow();
        continue;
      }

      // If the user explicitly split this merchant, partition into sub-bills directly.
      if (rootRule?.action === 'split') {
        const partitioned = this.partitionSplitMerchant(key, sorted, rules);
        if (partitioned.groups.length >= 2) {
          for (const g of partitioned.groups) {
            pushCandidate(g.tierKey, g.items, g.cadence, key);
          }
          continue;
        }
      }

      const latest = sorted[sorted.length - 1];
      const isConsolidatedAppleRail = sorted.some((t) => /apple\.com\/bill/i.test(t.name));
      const isKnownSub = sorted.some((t) =>
        isKnownSubscriptionDescriptor(`${t.merchantName} ${t.name}`),
      );

      // 1. Standard single-plan merchant detection (skip direct merge for consolidated Apple rail).
      //    Utilities, Telecom, Housing, Insurance & Loan bills allow wider month-to-month
      //    amount variance as long as the billing cadence itself is cleanly monthly.
      if (!isConsolidatedAppleRail) {
        const isVariableBillCategory = VARIABLE_BILL_CATEGORIES.has(latest.category);
        const allowWideVariance = rootRule?.action === 'corrected' || isVariableBillCategory;
        // Two charges are weak evidence: unless the merchant is a known subscription, require
        // near-identical amounts so two rides or meals ~a month apart are not called a bill.
        const twoChargeDeviation = sorted.length === 2 && !isKnownSub ? 0.03 : 0.25;
        const wholeAnalysis = analyzeCadenceForSeries(sorted, allowWideVariance, twoChargeDeviation);
        const validWholeAnalysis =
          isVariableBillCategory && wholeAnalysis && wholeAnalysis.cadence !== 'monthly' && rootRule?.action !== 'corrected'
            ? analyzeCadenceForSeries(sorted, false, twoChargeDeviation)
            : wholeAnalysis;
        const finalWholeCadence =
          rootRule?.action === 'corrected'
            ? (rootRule.cadence ?? validWholeAnalysis?.cadence ?? 'monthly')
            : validWholeAnalysis?.cadence ?? null;
        if (finalWholeCadence) {
          pushCandidate(key, sorted, finalWholeCadence, null, validWholeAnalysis ?? undefined);
          continue;
        }
      }

      // 2. Multi-plan / price-tier clustering (e.g., YouTube TV base + add-on, Amazon Prime, Apple).
      //    Skip sub-clustering variable retail/grocery/dining merchants unless they are known subscriptions.
      const allowSubCluster =
        isConsolidatedAppleRail ||
        isKnownSub ||
        !VARIABLE_SPEND_CATEGORIES.has(latest.category);

      const clusters = clusterByAmount(sorted);
      const recurringClusters: Array<{
        items: FinanceTransaction[];
        cadence: RecurringCadence;
        avg: number;
        quality: { inlierRatio: number; hadStepChange: boolean; maxDeviation: number };
      }> = [];

      if (allowSubCluster) {
        for (const items of clusters) {
          const avg = items.reduce((s, t) => s + Math.abs(t.amount), 0) / items.length;
          const clusterKey = `${key}::${Math.round(avg)}`;
          const cRule = rules.get(clusterKey) ?? rules.get(`${key}::${avg.toFixed(2)}`);
          const analysis = analyzeCadenceForSeries(items, cRule?.action === 'corrected', 0.05);
          if (analysis) {
            recurringClusters.push({ items, cadence: analysis.cadence, avg, quality: analysis });
          }
        }

        // For non-Apple/non-known-subscription merchants, require high coverage (>= 60%) so
        // 2 coincidental purchases at a general store or fast-food chain are not flagged.
        const coveredCount = recurringClusters.reduce((s, rc) => s + rc.items.length, 0);
        const meetsCoverage =
          isConsolidatedAppleRail || isKnownSub || coveredCount / sorted.length >= 0.6;

        if (meetsCoverage && recurringClusters.length > 0) {
          const useClusterKeys = isConsolidatedAppleRail || recurringClusters.length > 1;
          for (const rc of recurringClusters) {
            const clusterKey = useClusterKeys ? allocateTierKey(key, rc.avg) : key;
            pushCandidate(clusterKey, rc.items, rc.cadence, null, rc.quality);
          }
        }
      }

      // 3. Single-cycle fallback for known subscription descriptors within SimpleFIN's 45-day window.
      //    - Consolidated Apple rail (`APPLE.COM/BILL`): inspect each distinct <= $75 price tier.
      //    - Other known subscription vendors (e.g., YouTube TV, Starlink): allow up to $250/mo.
      const inferSingleCycleCadence = (txn: FinanceTransaction): RecurringCadence => {
        const text = `${txn.merchantName} ${txn.name}`;
        if (/\b(?:annual(?:ly)?|yearly|per\s+year|12\s*mo(?:nth)?s?)\b/i.test(text)) return 'annual';
        if (/\b(?:bi-?weekly|every\s+2\s+weeks?)\b/i.test(text)) return 'biweekly';
        if (/\b(?:weekly|per\s+week)\b/i.test(text)) return 'weekly';
        return 'monthly';
      };

      let matchedSingleCycle = false;
      if (isConsolidatedAppleRail) {
        for (const items of clusters) {
          if (items.length !== 1) continue;
          const txn = items[0];
          const amt = Math.abs(txn.amount);
          const tierKey = `${key}::${Math.round(amt)}`;
          const cRule = rules.get(tierKey) ?? rules.get(`${key}::${amt.toFixed(2)}`);
          if (cRule?.action === 'corrected') {
            pushCandidate(
              rules.has(`${key}::${amt.toFixed(2)}`) && !rules.has(tierKey)
                ? `${key}::${amt.toFixed(2)}`
                : tierKey,
              [txn],
              cRule.cadence ?? inferSingleCycleCadence(txn),
            );
            matchedSingleCycle = true;
          } else if (
            txn.date >= singleCycleCutoff &&
            amt >= 0.99 &&
            amt <= SINGLE_CYCLE_MAX_APPLE &&
            isKnownSubscriptionDescriptor(`${txn.merchantName} ${txn.name}`)
          ) {
            pushCandidate(allocateTierKey(key, amt), [txn], inferSingleCycleCadence(txn));
            matchedSingleCycle = true;
          }
        }
      } else if (recurringClusters.length === 0 && sorted.length === 1) {
        const txn = sorted[0];
        const amt = Math.abs(txn.amount);
        if (
          txn.date >= singleCycleCutoff &&
          amt >= 0.99 &&
          amt <= SINGLE_CYCLE_MAX_KNOWN &&
          isKnownSubscriptionDescriptor(`${txn.merchantName} ${txn.name}`)
        ) {
          pushCandidate(key, [txn], inferSingleCycleCadence(txn));
          matchedSingleCycle = true;
        }
      }

      // 4. Annual fallback over full 760-day history when no recent bill was detected.
      if (!isConsolidatedAppleRail && recurringClusters.length === 0 && !matchedSingleCycle) {
        if (tryAnnualFullWindow()) continue;
      }

      // 5. Collect borderline active candidates into Suggested Bills for user review.
      if (
        !isConsolidatedAppleRail &&
        recurringClusters.length === 0 &&
        !matchedSingleCycle &&
        !candidateKeys.has(key) &&
        !cardPaymentGroupKeys.has(key)
      ) {
        const pushSuggestion = (cadence: RecurringCadence, reason: string, score: number) => {
          const activity = computeActivityState(latest.date, cadence, sorted.length);
          if (activity.isInactive) return;
          const amounts = sorted.map((t) => Math.abs(t.amount));
          const latestAmt = round2(amounts[amounts.length - 1] ?? 0);
          const avgAmt = round2(amounts.reduce((s, v) => s + v, 0) / amounts.length);
          const { monthlyFactor } = cadenceMeta[cadence];
          suggested.push({
            merchantKey: key,
            merchantName: latest.merchantName,
            originalMerchantName: latest.merchantName,
            category: latest.category,
            averageAmount: round2(avgAmt * monthlyFactor),
            expectedAmount: null,
            latestAmount: latestAmt,
            previousAmount: amounts.length >= 2 ? round2(amounts[amounts.length - 2]) : null,
            priceTrend: null,
            priceChangePct: null,
            cadence,
            estimatedMonthly: round2(latestAmt * monthlyFactor),
            lastDate: latest.date,
            nextExpectedDate: advanceByCadence(latest.date, cadence),
            daysSinceLast: activity.daysSinceLast,
            isInactive: false,
            occurrences: sorted.length,
            accountId: latest.accountId,
            accountName: latest.accountName,
            paidFromAccountName: null,
            paymentMerchantKey: null,
            ruleAction: null,
            note: null,
            transactionIds: sorted.map((t) => t.transactionId),
            canSplit: false,
            splitSourceKey: null,
            confidence: score >= 50 ? 'medium' : 'low',
            confidenceScore: score,
            confidenceReason: reason,
          });
        };

        if (sorted.length === 2 && !VARIABLE_SPEND_CATEGORIES.has(latest.category)) {
          const loose = analyzeCadenceForSeries(sorted, false, 0.25);
          if (loose && loose.maxDeviation > 0.03) {
            pushSuggestion(
              loose.cadence,
              `2 ${loose.cadence} charges · amount varied ${Math.round(loose.maxDeviation * 100)}%`,
              52,
            );
          }
        } else if (sorted.length >= 3 && !VARIABLE_SPEND_CATEGORIES.has(latest.category)) {
          const amounts = sorted.map((t) => Math.abs(t.amount));
          const avgAmt = amounts.reduce((s, v) => s + v, 0) / amounts.length;
          const dev = maxDeviationFrom(amounts, avgAmt);
          const gaps: number[] = [];
          for (let i = 1; i < sorted.length; i++) {
            const d = dateDiffDays(sorted[i - 1].date, sorted[i].date);
            if (d > 0) gaps.push(d);
          }
          if (dev <= 0.2 && gaps.length >= 2) {
            const sGaps = [...gaps].sort((a, b) => a - b);
            const medGap = sGaps[Math.floor(sGaps.length / 2)];
            const inWide = gaps.filter((g) => g >= 15 && g <= 50).length / gaps.length;
            if (medGap >= 20 && medGap <= 45 && inWide >= 0.5) {
              pushSuggestion(
                'monthly',
                `${sorted.length} steady charges · irregular monthly timing`,
                58,
              );
            }
          }
        } else if (
          sorted.length === 1 &&
          latest.date >= singleCycleCutoff &&
          SUGGESTED_BILL_CATEGORIES.has(latest.category) &&
          Math.abs(latest.amount) >= 0.99 &&
          Math.abs(latest.amount) <= 500
        ) {
          pushSuggestion(inferSingleCycleCadence(latest), `1 recent charge in ${latest.category}`, 40);
        }
      }
    }

    // Second pass: resolve depository outflows that match connected credit card payments
    // to the actual underlying vendor/product on that card (or deduplicate if already listed).
    const recurring: RecurringBill[] = [];
    const listedKeys = new Set<string>();
    const vendorGroupsByCard = new Map<string, Map<string, FinanceTransaction[]>>();
    for (const cand of candidates) {
      if (cand.accountType === 'depository' && !cand.hasRawCorrection && cardIdsWithInflows.size > 0) {
        let matchedCardId: string | null = null;
        let bestMatches = 0;

        // Charges with a card inflow within $0.05 and 5 days, counted per card.
        const matchesByCard = new Map<string, number>();
        for (const chkTxn of cand.sorted) {
          const targetAmt = Math.abs(chkTxn.amount);
          const targetCents = Math.round(targetAmt * 100);
          const chkDay = epochDay(chkTxn.date);
          const paidCards = new Set<string>();
          for (let cents = targetCents - 5; cents <= targetCents + 5; cents++) {
            const byDay = cardsByInflow.get(cents);
            if (!byDay || Math.abs(cents / 100 - targetAmt) > 0.05) continue;
            for (let day = chkDay - 5; day <= chkDay + 5; day++) {
              for (const cardId of byDay.get(day) ?? []) paidCards.add(cardId);
            }
          }
          for (const cardId of paidCards) matchesByCard.set(cardId, (matchesByCard.get(cardId) ?? 0) + 1);
        }

        for (const cardAccountId of cardIdsWithInflows) {
          const matches = matchesByCard.get(cardAccountId) ?? 0;
          if (matches > bestMatches && matches / cand.sorted.length >= 0.5) {
            bestMatches = matches;
            matchedCardId = cardAccountId;
          }
        }

        if (matchedCardId) {
          const targetCard = accountById.get(matchedCardId);
          const directBills = directCreditBillsByAccountId.get(matchedCardId) ?? [];

          // Subcase A: the source card already produced a direct recurring bill (e.g., Garmin).
          if (directBills.length > 0) {
            const distance = (b: RecurringBill) => Math.abs(b.averageAmount - cand.bill.averageAmount);
            const closest = directBills.reduce((best, b) => (distance(b) < distance(best) ? b : best));
            if (!closest.paidFromAccountName) {
              closest.paidFromAccountName = cand.bill.accountName;
              closest.paymentMerchantKey = cand.rawKey;
            }
            seenKeys.add(cand.rawKey);
            continue;
          }

          // Subcase B: resolve to the dominant vendor/product charged on the source card.
          const cardPurchases = ccPurchasesByAccountId.get(matchedCardId) ?? [];
          let vendorGroups = vendorGroupsByCard.get(matchedCardId);
          if (!vendorGroups) {
            vendorGroups = new Map<string, FinanceTransaction[]>();
            for (const p of cardPurchases) {
              const vKey = p.merchantName.trim().toLowerCase();
              if (!vKey) continue;
              const vList = vendorGroups.get(vKey) ?? [];
              vList.push(p);
              vendorGroups.set(vKey, vList);
            }
            vendorGroupsByCard.set(matchedCardId, vendorGroups);
          }

          if (targetCard && vendorGroups.size > 0) {
            const rankedVendors = [...vendorGroups.entries()].sort((a, b) => {
              if (b[1].length !== a[1].length) return b[1].length - a[1].length;
              const aLatest = a[1][0]?.date ?? '';
              const bLatest = b[1][0]?.date ?? '';
              return bLatest.localeCompare(aLatest);
            });
            const [vendorKey, vendorTxns] = rankedVendors[0];
            const isDominantVendor =
              vendorGroups.size === 1 || vendorTxns.length / cardPurchases.length >= 0.7;

            if (isDominantVendor) {
              const vendorRule = rules.get(vendorKey);
              seenKeys.add(cand.rawKey);
              if (seenKeys.has(vendorKey) || candidateKeys.has(vendorKey)) {
                continue;
              }
              seenKeys.add(vendorKey);
              if (vendorRule?.action === 'dismissed') continue;

              const latestVendorTxn = [...vendorTxns].sort((a, b) =>
                b.date.localeCompare(a.date),
              )[0];
              const resolvedCadence =
                vendorRule?.action === 'corrected'
                  ? (vendorRule.cadence ?? cand.bill.cadence)
                  : cand.bill.cadence;
              const resolvedExpected =
                vendorRule?.action === 'corrected' && vendorRule.amount != null
                  ? round2(vendorRule.amount)
                  : null;
              const projectedPerCycle = resolvedExpected ?? cand.bill.latestAmount;
              const { cycleDays, monthlyFactor } = cadenceMeta[resolvedCadence];

              // Preserve true detected monthly average, re-scaling from the detected per-charge
              // average whenever a user rule overrides the cadence.
              const rawPerCharge =
                cand.sorted.reduce((s, t) => s + Math.abs(t.amount), 0) /
                Math.max(1, cand.sorted.length);
              const resolvedTrueMonthlyAvg =
                resolvedCadence !== cand.bill.cadence
                  ? round2(rawPerCharge * monthlyFactor)
                  : cand.bill.averageAmount;

              const resolvedActivity = computeActivityState(
                cand.bill.lastDate,
                resolvedCadence,
                cand.bill.occurrences,
              );

              listedKeys.add(vendorKey);
              recurring.push({
                ...cand.bill,
                merchantKey: vendorKey,
                merchantName:
                  vendorRule?.action === 'corrected' && vendorRule.displayName
                    ? vendorRule.displayName
                    : latestVendorTxn.merchantName,
                originalMerchantName: latestVendorTxn.merchantName,
                category:
                  vendorRule?.action === 'corrected' && vendorRule.category
                    ? vendorRule.category
                    : latestVendorTxn.category,
                averageAmount: resolvedTrueMonthlyAvg,
                expectedAmount: resolvedExpected,
                cadence: resolvedCadence,
                estimatedMonthly: round2(projectedPerCycle * monthlyFactor),
                nextExpectedDate: advanceByCadence(cand.bill.lastDate, resolvedCadence),
                daysSinceLast: resolvedActivity.daysSinceLast,
                isInactive: resolvedActivity.isInactive,
                accountId: targetCard.accountId,
                accountName: targetCard.name,
                paidFromAccountName: cand.bill.accountName,
                paymentMerchantKey: cand.rawKey,
                ruleAction: vendorRule?.action === 'corrected' ? 'corrected' : null,
                note: vendorRule?.note ?? null,
                transactionIds: cand.sorted.map((t) => t.transactionId),
                canSplit: false,
                splitSourceKey: null,
              });
              continue;
            }

            // Subcase C: general-purpose multi-merchant credit card autopay (transfer, not a product).
            if (vendorGroups.size >= 3) {
              seenKeys.add(cand.rawKey);
              continue;
            }
          }
        }
      }

      seenKeys.add(cand.rawKey);
      // Unresolved card payments are plain transfers, not bills.
      if (!cand.hasRawCorrection && cardPaymentGroupKeys.has(cand.rawKey.split('::')[0])) continue;
      if (!listedKeys.has(cand.bill.merchantKey)) {
        listedKeys.add(cand.bill.merchantKey);
        recurring.push(cand.bill);
      }
    }

    // Retain user-corrected subscriptions even if no transaction fell in the lookback window.
    for (const [key, rule] of rules.entries()) {
      if (rule.action !== 'corrected' || seenKeys.has(key)) continue;
      const finalCadence = rule.cadence ?? 'monthly';
      const finalAmount = rule.amount ?? 0;
      const { cycleDays, monthlyFactor } = cadenceMeta[finalCadence];
      const today = isoDateDaysAgo(0);
      recurring.push({
        merchantKey: key,
        merchantName: rule.displayName || key,
        originalMerchantName: key,
        category: rule.category || 'Subscriptions',
        averageAmount: 0,
        expectedAmount: rule.amount != null ? round2(rule.amount) : null,
        latestAmount: round2(finalAmount),
        previousAmount: null,
        priceTrend: null,
        priceChangePct: null,
        cadence: finalCadence,
        estimatedMonthly: round2(finalAmount * monthlyFactor),
        lastDate: today,
        nextExpectedDate: advanceByCadence(today, finalCadence),
        daysSinceLast: 0,
        isInactive: false,
        occurrences: 0,
        accountName: 'Saved rule',
        paidFromAccountName: null,
        paymentMerchantKey: null,
        ruleAction: 'corrected',
        note: rule.note ?? null,
      });
    }

    const manualRows = this.db
      .prepare(
        `SELECT bill_id, name, category, cadence, amount, next_due_date, account_name, note
         FROM manual_recurring_bills
         WHERE is_demo = ?`,
      )
      .all(mode === 'demo' ? 1 : 0) as Array<{
      bill_id: string;
      name: string;
      category: string;
      cadence: RecurringCadence;
      amount: number;
      next_due_date: string;
      account_name: string;
      note: string | null;
    }>;

    const today = isoDateDaysAgo(0);
    for (const m of manualRows) {
      if (rules.get(`manual::${m.bill_id}`.toLowerCase())?.action === 'dismissed') continue;
      const monthlyFactor = CADENCE_MONTHLY_FACTOR[m.cadence] ?? 1;
      // Step whole cycles from the saved due date so monthly bills keep their day of month.
      let nextDue = m.next_due_date;
      let cycle = 0;
      while (nextDue < today && cycle < 600) {
        nextDue = advanceByCadence(m.next_due_date, m.cadence, ++cycle);
      }
      recurring.push({
        merchantKey: `manual::${m.bill_id}`,
        merchantName: m.name,
        originalMerchantName: m.name,
        category: m.category,
        // Monthly Avg is a monthly figure for every bill, so scale the per-charge amount.
        averageAmount: round2(m.amount * monthlyFactor),
        expectedAmount: round2(m.amount),
        latestAmount: round2(m.amount),
        previousAmount: null,
        priceTrend: null,
        priceChangePct: null,
        cadence: m.cadence,
        estimatedMonthly: round2(m.amount * monthlyFactor),
        lastDate: today,
        nextExpectedDate: nextDue,
        daysSinceLast: 0,
        isInactive: false,
        occurrences: 1,
        accountName: m.account_name || 'Manual',
        paidFromAccountName: null,
        paymentMerchantKey: null,
        ruleAction: null,
        note: m.note ?? null,
        isManual: true,
        manualSchedule: { anchor: m.next_due_date, cycle },
        billId: m.bill_id,
        confidence: 'high',
        confidenceScore: 100,
        confidenceReason: 'Manual bill',
      });
    }

    const sortedBills = recurring.sort((a, b) => b.estimatedMonthly - a.estimatedMonthly);
    const sortedSuggested = suggested
      .sort(
        (a, b) =>
          (b.confidenceScore ?? 0) - (a.confidenceScore ?? 0) ||
          b.estimatedMonthly - a.estimatedMonthly,
      )
      .slice(0, 10);
    return { bills: sortedBills, suggested: sortedSuggested };
  }

  /**
   * Previews how a bundled recurring bill's transactions would be partitioned
   * into separate recurring bills (by amount tier or billing day-of-month).
   */
  public previewSplitRecurringBill(
    merchantKey: string,
    mode: DataMode = this.getDataMode(),
  ): SplitBillPreview {
    const baseKey = merchantKey.trim().toLowerCase().split('::')[0];
    const startDate = isoDateDaysAgo(410);
    const txns = this.queryAllTransactions(mode, { startDate });
    const accounts = this.getAccounts(mode);
    const accountById = new Map(accounts.map((a) => [a.accountId, a]));
    const rules = new Map(this.getRecurringRules(mode).map((r) => [r.merchantKey, r]));

    const matching = txns
      .filter((t) => {
        if (t.amount >= 0 || NON_SPENDING_CATEGORIES.has(t.category)) return false;
        if (accountById.get(t.accountId)?.type === 'investment') return false;
        if (INVESTMENT_TRANSFER_PATTERN.test(`${t.merchantName} ${t.name}`)) return false;
        return t.merchantName.trim().toLowerCase() === baseKey;
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    const rootRule = rules.get(baseKey);
    const latestMerchantName = matching[matching.length - 1]?.merchantName ?? baseKey;
    const baseDisplayName = rootRule?.displayName || latestMerchantName;

    const partitioned = this.partitionSplitMerchant(baseKey, matching, rules);
    const groups: SplitBillPreviewGroup[] = partitioned.groups.map((g) => {
      const latest = g.items[g.items.length - 1];
      const existingRule = rules.get(g.tierKey);
      const suggestedName =
        existingRule?.displayName ||
        (partitioned.strategy === 'schedule'
          ? `${baseDisplayName} (Day ${g.medianDay})`
          : `${baseDisplayName} ($${Math.round(g.avg)})`);
      return {
        tierKey: g.tierKey,
        suggestedName,
        averageAmount: round2(g.avg),
        latestAmount: round2(Math.abs(latest.amount)),
        cadence: g.cadence,
        occurrences: g.items.length,
        lastDate: latest.date,
        category: existingRule?.category || rootRule?.category || latest.category,
        transactions: g.items.map((t) => ({
          transactionId: t.transactionId,
          date: t.date,
          amount: t.amount,
          name: t.name,
          accountName: t.accountName,
        })),
      };
    });

    return {
      baseKey,
      merchantName: baseDisplayName,
      strategy: partitioned.strategy,
      groups,
    };
  }

  /**
   * Persists a `split` rule on the parent merchant key and optional `corrected`
   * rules for each resulting sub-bill tier so current and future syncs stay separated.
   */
  public splitRecurringBill(
    input: {
      merchantKey: string;
      displayName?: string | null;
      note?: string | null;
      groups?: Array<{
        tierKey: string;
        displayName?: string | null;
        category?: string | null;
        cadence?: RecurringCadence | null;
        amount?: number | null;
        note?: string | null;
      }>;
    },
    mode: DataMode = this.getDataMode(),
  ): void {
    const baseKey = input.merchantKey.trim().toLowerCase().split('::')[0];
    if (!baseKey) return;

    this.runInTransaction(() => {
      this.setRecurringRule({
        merchantKey: baseKey,
        action: 'split',
        displayName: input.displayName ?? null,
        note: input.note ?? null,
        mode,
      });

      for (const g of input.groups ?? []) {
        const tierKey = g.tierKey.trim().toLowerCase();
        if (!tierKey) continue;
        this.setRecurringRule({
          merchantKey: tierKey,
          action: 'corrected',
          displayName: g.displayName ?? null,
          category: g.category ?? null,
          cadence: g.cadence ?? null,
          amount: g.amount ?? null,
          note: g.note ?? null,
          mode,
        });
      }
    });
  }

  /**
   * Promotes an outflow transaction into a tracked recurring bill by saving a
   * `corrected` recurring rule and updating the transaction's category if changed.
   */
  public markTransactionRecurring(
    input: {
      transactionId: string;
      displayName?: string | null;
      category: string;
      cadence: RecurringCadence;
      amount?: number | null;
      note?: string | null;
    },
    mode: DataMode = this.getDataMode(),
  ): { merchantKey: string; displayName: string } {
    const isDemo = mode === 'demo' ? 1 : 0;
    const txn = this.db
      .prepare(
        `SELECT transaction_id, name, merchant_name, amount, category
         FROM transactions
         WHERE transaction_id = ? AND is_demo = ?`,
      )
      .get(input.transactionId, isDemo) as
      | {
          transaction_id: string;
          name: string;
          merchant_name: string;
          amount: number;
          category: string;
        }
      | undefined;

    if (!txn) {
      throw new Error('Transaction not found.');
    }
    if (txn.amount >= 0) {
      throw new Error('Only outflow (spending) transactions can be marked as recurring bills.');
    }

    const baseKey = txn.merchant_name.trim().toLowerCase();
    if (!baseKey) {
      throw new Error('Transaction has no merchant name.');
    }

    const rootRule = this.db
      .prepare('SELECT action FROM recurring_rules WHERE merchant_key = ? AND is_demo = ?')
      .get(baseKey, isDemo) as { action: string } | undefined;

    const isAppleRail = /apple\.com\/bill/i.test(txn.name);
    const merchantKey =
      isAppleRail || rootRule?.action === 'split'
        ? `${baseKey}::${Math.round(Math.abs(txn.amount))}`
        : baseKey;

    const nextCategory = input.category.trim() || txn.category;
    const displayName = input.displayName?.trim() || txn.merchant_name;
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      if (nextCategory !== txn.category) {
        this.db
          .prepare('UPDATE transactions SET category = ?, category_overridden = 1 WHERE transaction_id = ?')
          .run(nextCategory, txn.transaction_id);
        this.ensureCategoryPersisted(nextCategory, isDemo, now);
      }

      this.setRecurringRule({
        merchantKey,
        action: 'corrected',
        displayName,
        category: nextCategory,
        cadence: input.cadence,
        amount: input.amount ?? round2(Math.abs(txn.amount)),
        note: input.note ?? null,
        mode,
      });
    });

    return { merchantKey, displayName };
  }

  /**
   * Combines one or more outflow transactions (and optionally their merchants for future syncs)
   * into a single tracked recurring bill—useful for twice-a-month loan payments or mixed transfers.
   */
  public combineTransactionsIntoBill(
    input: {
      transactionIds: string[];
      targetBillKey?: string | null;
      displayName?: string | null;
      category?: string | null;
      cadence?: RecurringCadence | null;
      amount?: number | null;
      note?: string | null;
      includeFutureFromMerchants?: boolean;
      updateTransactionCategories?: boolean;
    },
    mode: DataMode = this.getDataMode(),
  ): { billKey: string; displayName: string; linkedCount: number } {
    const isDemo = mode === 'demo' ? 1 : 0;
    const uniqueIds = [...new Set(input.transactionIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new Error('Select at least one transaction to combine.');
    }

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT transaction_id, date, name, merchant_name, amount, category
         FROM transactions
         WHERE is_demo = ? AND transaction_id IN (${placeholders})`,
      )
      .all(isDemo, ...uniqueIds) as Array<{
      transaction_id: string;
      date: string;
      name: string;
      merchant_name: string;
      amount: number;
      category: string;
    }>;

    const outflows = rows.filter((r) => r.amount < 0).sort((a, b) => a.date.localeCompare(b.date));
    if (outflows.length === 0) {
      throw new Error('Only outflow (spending/payment) transactions can be combined into a bill.');
    }

    const rawTarget = input.targetBillKey?.trim().toLowerCase() || null;
    let existingRule: RecurringRule | undefined;
    if (rawTarget) {
      existingRule = this.getRecurringRules(mode).find((r) => r.merchantKey === rawTarget);
    }

    let billKey: string;
    let extraMerchantKey: string | null = null;
    if (rawTarget && rawTarget.startsWith('combined::')) {
      billKey = rawTarget;
    } else {
      if (rawTarget) {
        extraMerchantKey = rawTarget.split('::')[0] || null;
      }
      const seedName =
        input.displayName?.trim() ||
        existingRule?.displayName ||
        outflows[outflows.length - 1].merchant_name ||
        'combined';
      const slug =
        seedName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 24) || 'bill';
      billKey = `combined::${slug}_${randomBytes(3).toString('hex')}`;
    }

    // Auto-detect cadence from chronological intervals if the user did not specify one.
    let resolvedCadence: RecurringCadence =
      input.cadence ?? existingRule?.cadence ?? 'monthly';
    if (!input.cadence && !existingRule?.cadence && outflows.length >= 2) {
      const distinctDates = [...new Set(outflows.map((o) => o.date))].sort();
      if (distinctDates.length >= 2) {
        const intervals: number[] = [];
        for (let i = 1; i < distinctDates.length; i++) {
          const diff = this.dateDiffDays(distinctDates[i - 1], distinctDates[i]);
          if (diff > 0) intervals.push(diff);
        }
        if (intervals.length > 0) {
          const avg = intervals.reduce((s, v) => s + v, 0) / intervals.length;
          if (avg >= 6 && avg <= 8) resolvedCadence = 'weekly';
          else if (avg >= 12 && avg < 14.5) resolvedCadence = 'biweekly';
          else if (avg >= 14.5 && avg <= 17) resolvedCadence = 'semimonthly';
          else if (avg >= 25 && avg <= 35) resolvedCadence = 'monthly';
          else if (avg >= 345 && avg <= 385) resolvedCadence = 'annual';
        }
      }
    }

    const latest = outflows[outflows.length - 1];
    const resolvedName =
      input.displayName?.trim() || existingRule?.displayName || latest.merchant_name;
    const nonTransferTxn = [...outflows].reverse().find((o) => o.category !== 'Transfer');
    const resolvedCategory =
      input.category?.trim() ||
      existingRule?.category ||
      nonTransferTxn?.category ||
      latest.category ||
      'Loan Payment';
    const resolvedAmount =
      input.amount !== undefined ? input.amount : (existingRule?.amount ?? null);
    const resolvedNote =
      input.note !== undefined ? input.note : (existingRule?.note ?? null);

    const includeFuture = input.includeFutureFromMerchants !== false;
    const updateCategories = input.updateTransactionCategories !== false;
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      this.setRecurringRule({
        merchantKey: billKey,
        action: 'combined',
        displayName: resolvedName,
        category: resolvedCategory,
        cadence: resolvedCadence,
        amount: resolvedAmount,
        note: resolvedNote,
        mode,
      });

      const insertLink = this.db.prepare(
        `INSERT OR IGNORE INTO recurring_bill_links (
           bill_key, is_demo, link_type, link_value, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      );

      for (const o of outflows) {
        insertLink.run(billKey, isDemo, 'transaction', o.transaction_id, now);
      }

      if (includeFuture) {
        const merchantKeys = new Set<string>();
        for (const o of outflows) {
          const mk = o.merchant_name.trim().toLowerCase();
          if (mk) merchantKeys.add(mk);
        }
        if (extraMerchantKey) merchantKeys.add(extraMerchantKey);
        for (const mk of merchantKeys) {
          insertLink.run(billKey, isDemo, 'merchant', mk, now);
        }
      }

      if (updateCategories && resolvedCategory) {
        const updateTxn = this.db.prepare(
          `UPDATE transactions
           SET category = ?, category_overridden = 1
           WHERE transaction_id = ? AND is_demo = ?`,
        );
        for (const o of outflows) {
          updateTxn.run(resolvedCategory, o.transaction_id, isDemo);
        }
        this.ensureCategoryPersisted(resolvedCategory, isDemo, now);
      }
    });

    return { billKey, displayName: resolvedName, linkedCount: outflows.length };
  }

  /**
   * Computes daily Net Worth history by forward-filling each account's latest
   * known snapshot balance onto subsequent dates, preventing artificial drops
   * when institutions report balances on different dates.
   */
  public getNetWorthHistory(mode: DataMode = this.getDataMode()): NetWorthHistoryPoint[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const excludedIds = this.getExcludedAccountIds(mode, false);
    const staleIds =
      mode === 'live'
        ? new Set(
            this.getAccounts(mode, { includeExcluded: true })
              .filter((a) => a.isStale)
              .map((a) => a.accountId),
          )
        : new Set<string>();
    // Stale accounts stay in the past but stop being carried forward after their last snapshot.
    const lastSnapshotByStale = new Map<string, string>();
    const rows = this.db
      .prepare(
        `SELECT account_id, snapshot_date, type, balance
         FROM account_snapshots
         WHERE is_demo = ? AND account_id IN (SELECT account_id FROM accounts WHERE COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD')
         ORDER BY snapshot_date ASC, account_id ASC`,
      )
      .all(isDemo) as Array<{
      account_id: string;
      snapshot_date: string;
      type: AccountType;
      balance: number;
    }>;

    // Group snapshot updates by date while preserving ascending date order,
    // excluding duplicate/hidden accounts so Net Worth History is not double-counted.
    const updatesByDate = new Map<
      string,
      Array<{ accountId: string; type: AccountType; balance: number }>
    >();
    for (const r of rows) {
      if (excludedIds.has(r.account_id)) continue;
      if (staleIds.has(r.account_id)) {
        const prev = lastSnapshotByStale.get(r.account_id);
        if (!prev || r.snapshot_date > prev) lastSnapshotByStale.set(r.account_id, r.snapshot_date);
      }
      const list = updatesByDate.get(r.snapshot_date) ?? [];
      list.push({ accountId: r.account_id, type: r.type, balance: r.balance });
      updatesByDate.set(r.snapshot_date, list);
    }

    // Carry each account's most recent known balance forward across subsequent dates.
    const latestByAccount = new Map<string, { type: AccountType; balance: number }>();
    const history: NetWorthHistoryPoint[] = [];

    for (const [date, updates] of updatesByDate.entries()) {
      for (const u of updates) {
        latestByAccount.set(u.accountId, { type: u.type, balance: u.balance });
      }
      for (const [staleId, lastDate] of lastSnapshotByStale) {
        if (date > lastDate) latestByAccount.delete(staleId);
      }

      let assets = 0;
      let liabilities = 0;
      for (const entry of latestByAccount.values()) {
        if (entry.type === 'credit') {
          liabilities += Math.max(0, entry.balance);
          assets += Math.max(0, -entry.balance);
        } else if (entry.type === 'loan') {
          liabilities += Math.max(0, entry.balance);
          assets += Math.max(0, -entry.balance);
        } else {
          assets += entry.balance;
        }
      }

      history.push({
        date,
        totalAssets: round2(assets),
        totalLiabilities: round2(liabilities),
        netWorth: round2(assets - liabilities),
      });
    }

    return history;
  }

  public getHistoryStats(mode: DataMode = this.getDataMode()): HistorySummary {
    const isDemo = mode === 'demo' ? 1 : 0;
    const excludedIds = [...this.getExcludedAccountIds(mode, false)];
    const exclClause =
      excludedIds.length > 0
        ? ` AND account_id NOT IN (${excludedIds.map(() => '?').join(', ')})`
        : '';

    const txnStats = this.db
      .prepare(
        `SELECT MIN(date) AS oldest_date, COUNT(*) AS cnt
         FROM transactions
         WHERE is_demo = ?${exclClause}
           AND account_id IN (SELECT account_id FROM accounts WHERE COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD')`,
      )
      .get(isDemo, ...excludedIds) as { oldest_date: string | null; cnt: number };

    const snapStats = this.db
      .prepare(
        `SELECT MIN(snapshot_date) AS oldest_date, COUNT(DISTINCT snapshot_date) AS days
         FROM account_snapshots
         WHERE is_demo = ?${exclClause}
           AND account_id IN (SELECT account_id FROM accounts WHERE COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD')`,
      )
      .get(isDemo, ...excludedIds) as { oldest_date: string | null; days: number };

    return {
      oldestTransactionDate: txnStats.oldest_date ?? null,
      totalStoredTransactions: txnStats.cnt ?? 0,
      oldestSnapshotDate: snapStats.oldest_date ?? null,
      snapshotDays: snapStats.days ?? 0,
    };
  }

  // -------------------------------------------------------------------------
  // Investment Price History Cache & Time-Period Performance Engine
  // -------------------------------------------------------------------------

  public saveSymbolPriceHistory(
    results: Map<string, SymbolHistoryResult>,
    mode: DataMode = 'live',
  ): number {
    if (results.size === 0) return 0;
    const isDemo = mode === 'demo' ? 1 : 0;
    const nowIso = new Date().toISOString();
    let saved = 0;

    const stmt = this.db.prepare(
      `INSERT INTO symbol_price_history (
         symbol, price_date, close_price, currency, is_demo, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, price_date, is_demo) DO UPDATE SET
         close_price = excluded.close_price,
         currency = excluded.currency,
         fetched_at = excluded.fetched_at`,
    );

    this.runInTransaction(() => {
      for (const res of results.values()) {
        const sym = res.symbol.trim().toUpperCase();
        for (const pt of res.points) {
          stmt.run(sym, pt.date, pt.close, res.currency, isDemo, nowIso);
          saved++;
        }
      }
    });

    return saved;
  }

  public getStaleHistorySymbols(
    symbols: Iterable<string>,
    mode: DataMode = 'live',
    maxAgeHours = 12,
  ): string[] {
    const unique = new Set<string>();
    for (const raw of symbols) {
      const sym = raw.trim().toUpperCase();
      if (isLookupTicker(sym)) unique.add(sym);
    }
    if (unique.size === 0) return [];

    const isDemo = mode === 'demo' ? 1 : 0;
    const cutoffMs = Date.now() - maxAgeHours * 3_600_000;
    const stmt = this.db.prepare(
      `SELECT COUNT(*) AS cnt, MAX(fetched_at) AS latest_fetch
       FROM symbol_price_history
       WHERE is_demo = ? AND symbol = ?`,
    );

    const stale: string[] = [];
    for (const sym of unique) {
      const row = stmt.get(isDemo, sym) as { cnt: number; latest_fetch: string | null };
      if (!row || row.cnt < 2 || !row.latest_fetch) {
        stale.push(sym);
        continue;
      }
      const fetchedMs = Date.parse(row.latest_fetch);
      if (!Number.isFinite(fetchedMs) || fetchedMs < cutoffMs) {
        stale.push(sym);
      }
    }
    return stale;
  }

  public getInvestmentPerformance(options?: {
    mode?: DataMode;
    period?: InvestmentPeriod;
    accountId?: string | null;
    source?: InvestmentHistorySource;
    includeBenchmark?: boolean;
  }): InvestmentPerformanceResponse {
    const mode = options?.mode ?? this.getDataMode();
    const isDemo = mode === 'demo' ? 1 : 0;
    const period: InvestmentPeriod = options?.period ?? '90d';
    const accountId = options?.accountId ?? null;
    const endDate = isoDateDaysAgo(0);

    const periodMeta: Record<InvestmentPeriod, { label: string; startDate: string }> = {
      '30d': { label: '30D', startDate: isoDateDaysAgo(30) },
      '60d': { label: '60D', startDate: isoDateDaysAgo(60) },
      '90d': { label: '90D', startDate: isoDateDaysAgo(90) },
      '6m': { label: '6M', startDate: isoDateDaysAgo(182) },
      ytd: { label: 'YTD', startDate: `${endDate.slice(0, 4)}-01-01` },
      '1y': { label: '1Y', startDate: isoDateDaysAgo(365) },
      '3y': { label: '3Y', startDate: isoDateDaysAgo(365 * 3) },
      '5y': { label: '5Y', startDate: isoDateDaysAgo(365 * 5) },
    };
    const { label: periodLabel, startDate } = periodMeta[period];

    const holdings = this.getHoldings(mode, accountId ?? undefined).filter((h) => h.shares > 0);
    const totalHoldingsCount = holdings.length;

    // 1. Compute investment account snapshot series in [startDate, endDate].
    const excludedIds = this.getExcludedAccountIds(mode);
    const snapRows = this.db
      .prepare(
        `SELECT account_id, snapshot_date, balance
         FROM account_snapshots
         WHERE is_demo = ? AND type = 'investment'
           AND account_id IN (SELECT account_id FROM accounts WHERE COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') = 'USD')
         ORDER BY snapshot_date ASC, account_id ASC`,
      )
      .all(isDemo) as Array<{ account_id: string; snapshot_date: string; balance: number }>;

    const latestBeforeStart = new Map<string, number>();
    const updatesByDate = new Map<string, Array<{ accountId: string; balance: number }>>();
    for (const r of snapRows) {
      if (excludedIds.has(r.account_id)) continue;
      if (accountId && r.account_id !== accountId) continue;
      if (r.snapshot_date < startDate) {
        latestBeforeStart.set(r.account_id, r.balance);
      } else if (r.snapshot_date <= endDate) {
        const list = updatesByDate.get(r.snapshot_date) ?? [];
        list.push({ accountId: r.account_id, balance: r.balance });
        updatesByDate.set(r.snapshot_date, list);
      }
    }

    const snapshotCountInPeriod = updatesByDate.size;
    const rawSnapshotSeries: Array<{ date: string; value: number }> = [];
    const runningSnap = new Map<string, number>(latestBeforeStart);

    if (runningSnap.size > 0) {
      const sumStart = [...runningSnap.values()].reduce((s, v) => s + v, 0);
      rawSnapshotSeries.push({ date: startDate, value: round2(sumStart) });
    }
    for (const [d, updates] of updatesByDate.entries()) {
      for (const u of updates) runningSnap.set(u.accountId, u.balance);
      const sum = [...runningSnap.values()].reduce((s, v) => s + v, 0);
      if (rawSnapshotSeries.length > 0 && rawSnapshotSeries[rawSnapshotSeries.length - 1].date === d) {
        rawSnapshotSeries[rawSnapshotSeries.length - 1].value = round2(sum);
      } else {
        rawSnapshotSeries.push({ date: d, value: round2(sum) });
      }
    }
    const hasSnapshotsInPeriod = rawSnapshotSeries.length >= 2;

    // 2. Load cached market price history for each holding.
    const lookbackStart = addDays(startDate, -10);
    const priceStmt = this.db.prepare(
      `SELECT price_date, close_price, currency, fetched_at
       FROM symbol_price_history
       WHERE is_demo = ? AND symbol = ? AND price_date BETWEEN ? AND ?
       ORDER BY price_date ASC`,
    );

    interface HoldingSeriesData {
      holding: FinanceHolding;
      endPrice: number;
      points: Array<{ date: string; close: number }>;
      hasMarketHistory: boolean;
    }

    const holdingSeries: HoldingSeriesData[] = [];
    const allMarketDates = new Set<string>();
    let coveredHoldingsCount = 0;
    let lastHistoryUpdatedAt: string | null = null;

    for (const h of holdings) {
      const sym = h.symbol.trim().toUpperCase();
      const endPrice =
        h.currentPrice != null && h.currentPrice > 0
          ? h.currentPrice
          : h.shares > 0
            ? h.marketValue / h.shares
            : 0;

      const rows = priceStmt.all(isDemo, sym, lookbackStart, endDate) as Array<{
        price_date: string;
        close_price: number;
        currency: string;
        fetched_at: string;
      }>;

      const validRows = rows.filter(
        (r) => (r.currency || 'USD').toUpperCase() === (h.currency || 'USD').toUpperCase(),
      );
      const latestRow = validRows[validRows.length - 1];
      const sane =
        validRows.length >= 2 &&
        latestRow != null &&
        isSaneLivePrice(latestRow.close_price, h.shares, h.marketValue);

      if (sane) {
        coveredHoldingsCount++;
        if (latestRow.fetched_at && (!lastHistoryUpdatedAt || latestRow.fetched_at > lastHistoryUpdatedAt)) {
          lastHistoryUpdatedAt = latestRow.fetched_at;
        }
        const pts = validRows.map((r) => {
          if (r.price_date >= startDate) allMarketDates.add(r.price_date);
          return { date: r.price_date, close: r.close_price };
        });
        holdingSeries.push({ holding: h, endPrice, points: pts, hasMarketHistory: true });
      } else {
        holdingSeries.push({ holding: h, endPrice, points: [], hasMarketHistory: false });
      }
    }

    const resolvedSource: InvestmentHistorySource =
      options?.source === 'snapshots' && rawSnapshotSeries.length >= 1
        ? 'snapshots'
        : coveredHoldingsCount === 0 && rawSnapshotSeries.length >= 1
          ? 'snapshots'
          : 'market';

    // Helper to find forward-filled close price on or before `targetDate`.
    const lookupCloseOnDate = (
      pts: Array<{ date: string; close: number }>,
      targetDate: string,
    ): { date: string; close: number } | null => {
      if (pts.length === 0) return null;
      let lo = 0;
      let hi = pts.length - 1;
      let best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].date <= targetDate) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best >= 0 ? pts[best] : null;
    };

    // A weekend or holiday opens at the last known close. Never use prices
    // from a later day to value an earlier date. Start at common coverage.
    const marketStart = holdingSeries.reduce(
      (start, h) => h.hasMarketHistory && h.points[0].date > start ? h.points[0].date : start,
      startDate,
    );

    // 3. Compute per-holding period returns from market history.
    const holdingReturns: HoldingPeriodReturn[] = holdingSeries.map((hs) => {
      const { holding: h, endPrice, points, hasMarketHistory } = hs;
      if (!hasMarketHistory || points.length === 0) {
        return {
          holdingId: h.holdingId,
          symbol: h.symbol,
          startDate: null,
          startPrice: null,
          endPrice: round2(endPrice),
          startValue: null,
          endValue: round2(h.marketValue),
          change: null,
          changePct: null,
          hasMarketHistory: false,
        };
      }
      const startPt = lookupCloseOnDate(points, marketStart) ?? points[0];
      const startPrice = startPt.close;
      const startValue = round2(h.shares * startPrice);
      const endValue = round2(h.marketValue);
      const change = round2(endValue - startValue);
      const changePct = startValue > 0 ? round2((change / startValue) * 100) : null;
      return {
        holdingId: h.holdingId,
        symbol: h.symbol,
        startDate: startPt.date,
        startPrice: round2(startPrice),
        endPrice: round2(endPrice),
        startValue,
        endValue,
        change,
        changePct,
        hasMarketHistory: true,
      };
    });

    // 4. Build raw portfolio time series.
    let rawSeries: Array<{ date: string; value: number }> = [];
    if (resolvedSource === 'snapshots') {
      rawSeries = rawSnapshotSeries;
    } else if (holdingSeries.length > 0) {
      if (coveredHoldingsCount > 0) allMarketDates.add(marketStart);
      allMarketDates.add(endDate);
      const sortedDates = [...allMarketDates].filter(d => d >= marketStart).sort((a, b) => a.localeCompare(b));
      rawSeries = sortedDates.map((d) => {
        let total = 0;
        for (const hs of holdingSeries) {
          if (!hs.hasMarketHistory || d === endDate) {
            total += hs.holding.marketValue;
          } else {
            const pt = lookupCloseOnDate(hs.points, d);
            total += pt ? hs.holding.shares * pt.close : hs.holding.marketValue;
          }
        }
        return { date: d, value: round2(total) };
      });
    }

    // Downsample to at most 160 points while preserving first and last points.
    const maxPts = 160;
    let sampled = rawSeries;
    if (rawSeries.length > maxPts) {
      sampled = [];
      const step = (rawSeries.length - 1) / (maxPts - 1);
      for (let i = 0; i < maxPts; i++) {
        sampled.push(rawSeries[Math.round(i * step)]);
      }
    }

    const startValue = sampled.length > 0 ? sampled[0].value : 0;
    const endValue = sampled.length > 0 ? sampled[sampled.length - 1].value : 0;
    const change = round2(endValue - startValue);
    const changePct = startValue > 0 ? round2((change / startValue) * 100) : 0;

    // 5. Optional SPY benchmark normalized to portfolio startValue.
    const includeBenchmark = options?.includeBenchmark !== false;
    let benchmarkSymbol: string | null = null;
    let benchmarkChangePct: number | null = null;
    let spyPoints: Array<{ date: string; close: number }> = [];
    let spyStartClose: number | null = null;

    if (includeBenchmark && sampled.length >= 2 && startValue > 0) {
      const spyRows = priceStmt.all(isDemo, 'SPY', lookbackStart, endDate) as Array<{
        price_date: string;
        close_price: number;
      }>;
      if (spyRows.length >= 2) {
        spyPoints = spyRows.map((r) => ({ date: r.price_date, close: r.close_price }));
        const startPt = lookupCloseOnDate(spyPoints, sampled[0].date);
        if (startPt && startPt.close > 0) {
          spyStartClose = startPt.close;
          benchmarkSymbol = 'SPY';
        }
      }
    }

    let highValue = startValue;
    let lowValue = startValue;
    // Sampling is only for rendering. A peak or trough can occur between chart points.
    let maxDrawdownPct = 0;
    for (const pt of rawSeries) {
      highValue = Math.max(highValue, pt.value);
      lowValue = Math.min(lowValue, pt.value);
      if (highValue > 0) {
        maxDrawdownPct = Math.min(maxDrawdownPct, ((pt.value - highValue) / highValue) * 100);
      }
    }
    const points: InvestmentHistoryPoint[] = sampled.map((pt) => {
      const diff = round2(pt.value - startValue);
      const pct = startValue > 0 ? round2((diff / startValue) * 100) : 0;

      let benchmarkValue: number | null | undefined;
      let ptBenchPct: number | null | undefined;
      if (spyStartClose != null && spyPoints.length > 0) {
        const spyPt = lookupCloseOnDate(spyPoints, pt.date);
        if (spyPt && spyPt.close > 0) {
          benchmarkValue = round2(startValue * (spyPt.close / spyStartClose));
          ptBenchPct = round2(((spyPt.close - spyStartClose) / spyStartClose) * 100);
        }
      }

      return {
        date: pt.date,
        value: pt.value,
        changeFromStart: diff,
        changeFromStartPct: pct,
        ...(benchmarkValue !== undefined ? { benchmarkValue, benchmarkChangePct: ptBenchPct } : {}),
      };
    });

    if (points.length >= 2 && points[points.length - 1].benchmarkChangePct != null) {
      benchmarkChangePct = points[points.length - 1].benchmarkChangePct ?? null;
    }

    let annualizedPct: number | null = null;
    let spanDays = 90;
    if (sampled.length >= 2 && startValue > 0 && endValue > 0) {
      const startMs = Date.parse(`${sampled[0].date}T12:00:00Z`);
      const endMs = Date.parse(`${sampled[sampled.length - 1].date}T12:00:00Z`);
      spanDays = Math.max(1, (endMs - startMs) / 86_400_000);
      // Snapshot balances include deposits and withdrawals, so a growth rate from them would
      // count contributions as returns; only annualize market-price series.
      if (spanDays >= 360 && resolvedSource === 'market') {
        const years = spanDays / 365.25;
        annualizedPct = round2((Math.pow(endValue / startValue, 1 / years) - 1) * 100);
      }
    }

    // 6. Dividend & distribution summary from investment account transactions in [startDate, endDate].
    const invAccountIds = new Set(
      this.getAccounts(mode)
        .filter((a) => a.type === 'investment' && (!accountId || a.accountId === accountId))
        .map((a) => a.accountId),
    );
    const invTxns: FinanceTransaction[] = [];
    for (const invId of invAccountIds) {
      const accTxns = this.queryAllTransactions(mode, {
        accountId: invId,
        startDate,
        endDate,
      }).filter(isInvestmentPayout);
      for (const t of accTxns) invTxns.push(t);
    }
    invTxns.sort((a, b) => b.date.localeCompare(a.date));
    const totalDividends = round2(invTxns.reduce((s, t) => s + t.amount, 0));

    // Annual estimate from the trailing 12 months of payouts (independent of the chart period,
    // so a single quarterly dividend in a 30-day window is not multiplied by 12). When the
    // accounts have less than a year of history, scale up from the covered span (90 days minimum).
    const ttmStart = isoDateDaysAgo(364);
    let ttmDividends = 0;
    let earliestInvTxn: string | null = null;
    for (const invId of invAccountIds) {
      const accTxns = this.queryAllTransactions(mode, {
        accountId: invId,
        startDate: ttmStart,
        endDate,
      });
      for (const t of accTxns) {
        if (t.pending) continue;
        if (!earliestInvTxn || t.date < earliestInvTxn) earliestInvTxn = t.date;
        if (isInvestmentPayout(t)) {
          ttmDividends += t.amount;
        }
      }
    }
    const coveredDays = earliestInvTxn
      ? Math.round((Date.parse(`${endDate}T12:00:00Z`) - Date.parse(`${earliestInvTxn}T12:00:00Z`)) / 86_400_000) + 1
      : 365;
    const annualEstimate =
      coveredDays >= 365 ? ttmDividends : ttmDividends * (365 / Math.max(90, coveredDays));

    const dividendSummary = {
      totalDividends,
      dividendCount: invTxns.length,
      annualEstimate: round2(annualEstimate),
      recentDividends: invTxns.slice(0, 8).map((t) => ({
        date: t.date,
        description: t.displayName || (t.isDividendReinvestment ? t.name : t.merchantName) || t.name,
        amount: round2(t.amount),
        accountName: t.accountName,
      })),
    };

    return {
      period,
      periodLabel,
      startDate: sampled[0]?.date ?? startDate,
      endDate: sampled[sampled.length - 1]?.date ?? endDate,
      accountId,
      source: resolvedSource,
      hasSnapshotsInPeriod,
      snapshotCountInPeriod,
      coveredHoldingsCount,
      totalHoldingsCount,
      startValue: round2(startValue),
      endValue: round2(endValue),
      change,
      changePct,
      annualizedPct,
      highValue: round2(highValue),
      lowValue: round2(lowValue),
      maxDrawdownPct: round2(maxDrawdownPct),
      points,
      holdingReturns,
      lastHistoryUpdatedAt,
      benchmarkSymbol,
      benchmarkChangePct,
      dividendSummary,
    };
  }

  /**
   * Computes monthly contributions, withdrawals, and net savings into active
   * investment accounts, pairing cross-account depository transfers and filtering
   * out internal fund trades and dividend reinvestments.
   */
  public getInvestmentSavingsSummary(options?: {
    mode?: DataMode;
    window?: InvestmentSavingsWindow;
    accountId?: string | null;
  }): InvestmentSavingsSummary {
    const mode = options?.mode ?? this.getDataMode();
    const window: InvestmentSavingsWindow = options?.window ?? '6m';
    const accountId = options?.accountId ?? null;

    const now = new Date();
    const monthsRequested =
      window === 'ytd' ? now.getMonth() + 1 : window === '12m' ? 12 : 6;
    const bucketOrder: string[] = [];
    for (let i = monthsRequested - 1; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1, 12, 0, 0, 0);
      bucketOrder.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const startDate = `${bucketOrder[0]}-01`;
    const currentMonthKey = bucketOrder[bucketOrder.length - 1];

    const activeAccounts = this.getAccounts(mode);
    const investmentAccounts = activeAccounts.filter(
      (a) => a.type === 'investment' && (!accountId || a.accountId === accountId),
    );
    const invAccountMap = new Map(investmentAccounts.map((a) => [a.accountId, a]));
    const allInvestmentAccountIds = new Set(
      activeAccounts.filter((a) => a.type === 'investment').map((a) => a.accountId),
    );
    const types = new Map(activeAccounts.map(a => [a.accountId, a.type]));
    const bufferedTxns = this.queryAllTransactions(mode, {
      startDate: addDays(startDate, -3),
      endDate: localIsoDate(now),
    }).filter((t) => !t.pending);

    const matchedDepoToInvIds = new Set<string>();
    const matchedInvToDepoIds = new Set<string>();
    const matchedInvToInvIds = new Set<string>();
    for (const [out, into] of this.transferPairs(bufferedTxns, types)) {
      const fromInvestment = allInvestmentAccountIds.has(out.accountId);
      const toInvestment = allInvestmentAccountIds.has(into.accountId);
      if (fromInvestment && toInvestment) {
        matchedInvToInvIds.add(out.transactionId);
        matchedInvToInvIds.add(into.transactionId);
      } else if (fromInvestment) {
        matchedInvToDepoIds.add(out.transactionId);
      } else if (toInvestment) {
        matchedDepoToInvIds.add(into.transactionId);
      }
    }

    const invTxnsInWindow = bufferedTxns.filter(
      (t) => t.date >= startDate && invAccountMap.has(t.accountId) && t.amount !== 0,
    );

    // Measure monthly average only across months where investment history exists.
    let earliestMonth: string | null = null;
    for (const t of invTxnsInWindow) {
      const mk = t.date.slice(0, 7);
      if (!earliestMonth || mk < earliestMonth) earliestMonth = mk;
    }
    const startIdx = earliestMonth ? bucketOrder.indexOf(earliestMonth) : -1;
    const activeBuckets =
      startIdx >= 0 ? bucketOrder.slice(startIdx) : [currentMonthKey];
    const monthsMeasured = Math.max(1, activeBuckets.length);

    const monthMap = new Map<
      string,
      {
        contributions: number;
        withdrawals: number;
        contributionCount: number;
        withdrawalCount: number;
        transactionIds: string[];
      }
    >();
    for (const mk of activeBuckets) {
      monthMap.set(mk, {
        contributions: 0,
        withdrawals: 0,
        contributionCount: 0,
        withdrawalCount: 0,
        transactionIds: [],
      });
    }

    const accountAgg = new Map<
      string,
      {
        accountId: string;
        accountName: string;
        institutionName: string;
        contributions: number;
        withdrawals: number;
        currentMonthContributions: number;
        transactionIds: string[];
      }
    >();

    const allTransactionIds: string[] = [];
    let totalContributions = 0;
    let totalWithdrawals = 0;
    let contributionCount = 0;
    let withdrawalCount = 0;

    for (const t of invTxnsInWindow) {
      if (accountId === null && matchedInvToInvIds.has(t.transactionId)) continue;

      const merch = (t.merchantName || '').trim();
      const rawName = (t.name || '').trim();
      const desc = `${merch} ${rawName}`;
      const isCashLabel =
        /^cash$/i.test(merch) ||
        /^cash$/i.test(rawName) ||
        /\bcash\s*(?:deposit|contribution|transfer|withdrawal)\b/i.test(desc);

      let kind: 'contribution' | 'withdrawal' | null = null;
      if (t.amount > 0) {
        if (
          matchedDepoToInvIds.has(t.transactionId) ||
          (!INVESTMENT_PAYOUT.test(desc) &&
            (INVESTMENT_CONTRIBUTION.test(desc) || (isCashLabel && t.category !== 'Income')))
        ) {
          kind = 'contribution';
        }
      } else if (t.amount < 0) {
        if (
          matchedInvToDepoIds.has(t.transactionId) ||
          isCashLabel ||
          INVESTMENT_WITHDRAWAL.test(desc)
        ) {
          kind = 'withdrawal';
        }
      }

      if (!kind) continue;

      const mk = t.date.slice(0, 7);
      const bucket = monthMap.get(mk);
      if (!bucket) continue;

      const absAmt = Math.abs(t.amount);
      allTransactionIds.push(t.transactionId);
      bucket.transactionIds.push(t.transactionId);

      const acc = invAccountMap.get(t.accountId)!;
      let accEntry = accountAgg.get(t.accountId);
      if (!accEntry) {
        accEntry = {
          accountId: t.accountId,
          accountName: acc.name,
          institutionName: acc.institutionName,
          contributions: 0,
          withdrawals: 0,
          currentMonthContributions: 0,
          transactionIds: [],
        };
        accountAgg.set(t.accountId, accEntry);
      }
      accEntry.transactionIds.push(t.transactionId);

      if (kind === 'contribution') {
        bucket.contributions += absAmt;
        bucket.contributionCount += 1;
        accEntry.contributions += absAmt;
        if (mk === currentMonthKey) accEntry.currentMonthContributions += absAmt;
        totalContributions += absAmt;
        contributionCount += 1;
      } else {
        bucket.withdrawals += absAmt;
        bucket.withdrawalCount += 1;
        accEntry.withdrawals += absAmt;
        totalWithdrawals += absAmt;
        withdrawalCount += 1;
      }
    }

    const monthlyBreakdown: InvestmentSavingsMonthPoint[] = activeBuckets.map((mk) => {
      const b = monthMap.get(mk)!;
      const [y, m] = mk.split('-').map(Number);
      const label = new Date(y, m - 1, 1, 12, 0, 0, 0).toLocaleString('en-US', {
        month: 'short',
        year: '2-digit',
      });
      const contributions = round2(b.contributions);
      const withdrawals = round2(b.withdrawals);
      return {
        month: mk,
        label,
        contributions,
        withdrawals,
        netSaved: round2(contributions - withdrawals),
        contributionCount: b.contributionCount,
        withdrawalCount: b.withdrawalCount,
        transactionIds: b.transactionIds,
      };
    });

    const byAccount: InvestmentSavingsAccountBreakdown[] = [...accountAgg.values()]
      .map((a) => {
        const contributions = round2(a.contributions);
        const withdrawals = round2(a.withdrawals);
        const netSaved = round2(contributions - withdrawals);
        return {
          accountId: a.accountId,
          accountName: a.accountName,
          institutionName: a.institutionName,
          contributions,
          withdrawals,
          netSaved,
          monthlyAverage: round2(
            completeMonthAverage(contributions, a.currentMonthContributions, monthsMeasured),
          ),
          transactionIds: a.transactionIds,
        };
      })
      .sort((a, b) => b.contributions - a.contributions || b.netSaved - a.netSaved);

    const roundedContrib = round2(totalContributions);
    const roundedWithdrawals = round2(totalWithdrawals);
    const totalNetSaved = round2(roundedContrib - roundedWithdrawals);
    const curBucket = monthlyBreakdown[monthlyBreakdown.length - 1];
    // Averages use complete months only; the current month is still in progress.
    const curContrib = curBucket?.month === currentMonthKey ? curBucket.contributions : 0;
    const curNet = curBucket?.month === currentMonthKey ? curBucket.netSaved : 0;
    return {
      window,
      monthsRequested,
      monthsMeasured,
      accountId,
      totalContributions: roundedContrib,
      totalWithdrawals: roundedWithdrawals,
      totalNetSaved,
      avgMonthlyContribution: round2(completeMonthAverage(roundedContrib, curContrib, monthsMeasured)),
      avgMonthlyNetSaved: round2(completeMonthAverage(totalNetSaved, curNet, monthsMeasured)),
      currentMonthKey,
      currentMonthContributions: curBucket?.contributions ?? 0,
      currentMonthWithdrawals: curBucket?.withdrawals ?? 0,
      currentMonthNetSaved: curBucket?.netSaved ?? 0,
      contributionCount,
      withdrawalCount,
      allTransactionIds,
      monthlyBreakdown,
      byAccount,
    };
  }

  // -------------------------------------------------------------------------
  // Transaction Overrides, Budgets, Manual Bills, Calendar Sync & Alerts
  // -------------------------------------------------------------------------

  public updateTransactionMeta(input: {
    transactionId: string;
    category?: string;
    note?: string | null;
    excludeFromSpending?: boolean;
    applyToMerchant?: boolean;
    tags?: string[];
    splits?: Array<{ category: string; amount: number; note?: string | null }>;
  }): void {
    const existing = this.db
      .prepare('SELECT merchant_name, is_demo, category, exclude_from_spending, amount FROM transactions WHERE transaction_id = ?')
      .get(input.transactionId) as
      | { merchant_name: string; is_demo: number; category: string; exclude_from_spending: number; amount: number }
      | undefined;
    if (!existing) throw new Error('Transaction not found.');

    if (input.splits?.length) {
      let allocatedCents = 0;
      for (const split of input.splits) {
        const cents = Math.round(split.amount * 100);
        if (!split.category.trim() || !Number.isSafeInteger(cents) || cents <= 0) {
          throw new Error('Each split needs a category and an amount of at least one cent.');
        }
        if (cents / 100 !== split.amount) {
          throw new Error('Each split amount must be in whole cents.');
        }
        allocatedCents += cents;
      }
      if (allocatedCents > Math.round(-existing.amount * 100)) {
        throw new Error('Split amounts cannot exceed the original expense.');
      }
    }

    if (input.category) assertCategoryLength(input.category);
    for (const split of input.splits ?? []) assertCategoryLength(split.category);
    const nextCategory = input.category?.trim() || existing.category;
    const nextExcluded =
      input.excludeFromSpending !== undefined
        ? input.excludeFromSpending
          ? 1
          : 0
        : existing.exclude_from_spending;
    const nextNote = input.note !== undefined ? (input.note?.trim() || null) : undefined;
    const now = new Date().toISOString();

    this.runInTransaction(() => {
      // The detail form sends the current category even for a note-only edit.
      // A no-op must preserve whether the provider can update it on the next sync.
      this.db.prepare(
        `UPDATE transactions SET category = ?,
           category_overridden = CASE WHEN category <> ? THEN 1 ELSE category_overridden END,
           exclude_from_spending = ?, note = CASE WHEN ? THEN ? ELSE note END
         WHERE transaction_id = ?`,
      ).run(nextCategory, nextCategory, nextExcluded, Number(nextNote !== undefined), nextNote ?? null, input.transactionId);

      // Persist custom categories (or restore a previously deleted default) so they remain selectable.
      if (nextCategory) {
        this.ensureCategoryPersisted(nextCategory, existing.is_demo, now);
      }

      if (input.tags !== undefined) {
        const normalizedTags = [
          ...new Set(
            input.tags
              .map((t) => t.trim().toLowerCase().replace(/^#+/, ''))
              .filter(Boolean),
          ),
        ].slice(0, 12);
        this.db
          .prepare('UPDATE transactions SET tags = ? WHERE transaction_id = ?')
          .run(normalizedTags.length > 0 ? JSON.stringify(normalizedTags) : null, input.transactionId);
      }

      if (input.splits !== undefined) {
        this.db
          .prepare('DELETE FROM transaction_splits WHERE transaction_id = ?')
          .run(input.transactionId);
        const insSplit = this.db.prepare(
          `INSERT INTO transaction_splits (split_id, transaction_id, category, amount, note, is_demo)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const s of input.splits) {
          const cat = s.category.trim();
          insSplit.run(
            `spl_${crypto.randomUUID().slice(0, 12)}`,
            input.transactionId,
            cat,
            round2(s.amount),
            s.note?.trim() || null,
            existing.is_demo,
          );
          this.ensureCategoryPersisted(cat, existing.is_demo, now);
        }
      }

      if (input.applyToMerchant && existing.merchant_name) {
        const merchantKey = existing.merchant_name.trim().toLowerCase();
        this.db
          .prepare(
            `INSERT INTO merchant_category_rules (
               merchant_key, is_demo, category, exclude_from_spending, updated_at
             ) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(merchant_key, is_demo) DO UPDATE SET
               category = excluded.category,
               exclude_from_spending = excluded.exclude_from_spending,
               updated_at = excluded.updated_at`,
          )
          .run(merchantKey, existing.is_demo, nextCategory, nextExcluded, now);

        this.db
          .prepare(
            `UPDATE transactions
             SET category = ?, category_overridden = 1, exclude_from_spending = ?
             WHERE is_demo = ? AND pf_lower(TRIM(merchant_name)) = ?`,
          )
          .run(nextCategory, nextExcluded, existing.is_demo, merchantKey);
      }
    });
  }

  public bulkUpdateTransactions(input: {
    transactionIds: string[];
    category?: string;
    excludeFromSpending?: boolean;
    addTag?: string;
    removeTag?: string;
  }): { updated: number; tagLimitSkipped: number } {
    const ids = [...new Set(input.transactionIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return { updated: 0, tagLimitSkipped: 0 };
    const now = new Date().toISOString();
    const cleanCat = input.category?.trim();
    if (cleanCat) assertCategoryLength(cleanCat);
    const cleanTag = input.addTag?.trim().toLowerCase().replace(/^#+/, '');

    const removeTag = input.removeTag?.trim().toLowerCase().replace(/^#+/, '');
    let updated = 0;
    let tagLimitSkipped = 0;
    this.runInTransaction(() => {
      const isDemo = this.getDataMode() === 'demo' ? 1 : 0;
      const getStmt = this.db.prepare(
        'SELECT is_demo, tags, category, category_overridden, exclude_from_spending FROM transactions WHERE transaction_id = ?',
      );
      for (const id of ids) {
        const row = getStmt.get(id) as {
          is_demo: number; tags: string | null; category: string;
          category_overridden: number; exclude_from_spending: number;
        } | undefined;
        if (!row) continue;
        if (row.is_demo !== isDemo) {
          throw new Error('Selection includes a transaction from another data mode. Refresh and select again.');
        }

        let changed = false;
        if (cleanCat && (row.category !== cleanCat || !row.category_overridden)) {
          changed = true;
          this.db
            .prepare(
              'UPDATE transactions SET category = ?, category_overridden = 1 WHERE transaction_id = ?',
            )
            .run(cleanCat, id);
          this.ensureCategoryPersisted(cleanCat, row.is_demo, now);
        }
        if (input.excludeFromSpending !== undefined && Boolean(row.exclude_from_spending) !== input.excludeFromSpending) {
          changed = true;
          this.db
            .prepare('UPDATE transactions SET exclude_from_spending = ? WHERE transaction_id = ?')
            .run(input.excludeFromSpending ? 1 : 0, id);
        }
        if (cleanTag || removeTag) {
          let existingTags: string[] = [];
          if (row.tags) {
            try {
              const arr = JSON.parse(row.tags);
              if (Array.isArray(arr)) existingTags = arr.filter((t): t is string => typeof t === 'string');
            } catch {
              // ignore
            }
          }
          // Remove first so a replacement can use the freed slot at the limit.
          const nextTags = existingTags.filter(tag => tag !== removeTag);
          if (cleanTag && !nextTags.includes(cleanTag)) {
            if (nextTags.length < 12) nextTags.push(cleanTag);
            else tagLimitSkipped++;
          }
          if (nextTags.length !== existingTags.length || nextTags.some((tag, i) => tag !== existingTags[i])) {
            this.db.prepare('UPDATE transactions SET tags = ? WHERE transaction_id = ?')
              .run(nextTags.length ? JSON.stringify(nextTags) : null, id);
            changed = true;
          }
        }
        if (changed) updated++;
      }
    });
    return { updated, tagLimitSkipped };
  }

  public getMerchantCategoryRules(mode: DataMode = this.getDataMode()): MerchantCategoryRule[] {
    const rows = this.db
      .prepare(
        `SELECT merchant_key, category, exclude_from_spending, updated_at
         FROM merchant_category_rules
         WHERE is_demo = ?
         ORDER BY updated_at DESC`,
      )
      .all(mode === 'demo' ? 1 : 0) as Array<{
      merchant_key: string;
      category: string;
      exclude_from_spending: number;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      merchantKey: r.merchant_key,
      category: r.category,
      excludeFromSpending: r.exclude_from_spending === 1,
      updatedAt: r.updated_at,
    }));
  }

  /**
   * Saves (or replaces) a merchant category rule without re-applying it to stored
   * transactions, so hand-set categories stay as they are. Future syncs of that merchant
   * pick up the rule. Callers recategorize existing rows themselves.
   */
  public saveMerchantCategoryRule(
    merchantKey: string,
    category: string,
    excludeFromSpending = false,
    mode: DataMode = this.getDataMode(),
  ): void {
    const key = merchantKey.trim().toLowerCase();
    const cat = category.trim();
    if (!key || !cat) throw new Error('Merchant and category are required.');
    this.db
      .prepare(
        `INSERT INTO merchant_category_rules (
           merchant_key, is_demo, category, exclude_from_spending, updated_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(merchant_key, is_demo) DO UPDATE SET
           category = excluded.category,
           exclude_from_spending = excluded.exclude_from_spending,
           updated_at = excluded.updated_at`,
      )
      .run(key, mode === 'demo' ? 1 : 0, cat, excludeFromSpending ? 1 : 0, new Date().toISOString());
  }

  public deleteMerchantCategoryRule(
    merchantKey: string,
    mode: DataMode = this.getDataMode(),
  ): void {
    this.db
      .prepare('DELETE FROM merchant_category_rules WHERE merchant_key = ? AND is_demo = ?')
      .run(merchantKey.trim().toLowerCase(), mode === 'demo' ? 1 : 0);
  }

  /** Creates (or restores) a custom transaction category. */
  public addCategory(name: string, mode: DataMode = this.getDataMode()): string {
    const clean = name.trim();
    if (!clean) throw new Error('Category name is required.');
    assertCategoryLength(clean);
    const isDemo = mode === 'demo' ? 1 : 0;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_categories (name, is_demo, kind, created_at)
         VALUES (?, ?, 'custom', ?)
         ON CONFLICT(name, is_demo) DO UPDATE SET
           kind = 'custom',
           created_at = excluded.created_at`,
      )
      .run(clean, isDemo, now);
    return clean;
  }

  /**
   * Deletes a category and reassigns its transactions, merchant rules, recurring rules,
   * and manual bills to `replacementCategory` (defaulting to 'Other'), while removing
   * any budget for the deleted category.
   */
  public deleteCategory(
    name: string,
    replacementCategory = 'Other',
    mode: DataMode = this.getDataMode(),
  ): { reassignedTransactions: number } {
    const clean = name.trim();
    if (!canDeleteCategory(clean)) {
      throw new Error(
        'The built-in "Other", "Income", and "Transfer" categories cannot be deleted because spending and cash-flow reports depend on them.',
      );
    }
    const replacement = replacementCategory.trim() || 'Other';
    if (replacement === clean) {
      throw new Error('Replacement category must be different from the deleted category.');
    }

    const isDemo = mode === 'demo' ? 1 : 0;
    const now = new Date().toISOString();
    let reassignedTransactions = 0;

    this.runInTransaction(() => {
      // Count each affected transaction once, even if multiple splits match its parent.
      const affected = this.db.prepare(`
        SELECT COUNT(*) AS count FROM transactions
        WHERE is_demo = ? AND (category = ? OR transaction_id IN (
          SELECT transaction_id FROM transaction_splits WHERE is_demo = ? AND category = ?
        ))`).get(isDemo, clean, isDemo, clean) as { count: number };
      reassignedTransactions = affected.count;
      this.db.prepare(`UPDATE transaction_splits SET category = ?
        WHERE is_demo = ? AND category = ?`).run(replacement, isDemo, clean);
      this.db
        .prepare(
          `UPDATE transactions
           SET category = ?, category_overridden = 1
           WHERE is_demo = ? AND category = ?`,
        )
        .run(replacement, isDemo, clean);

      this.db
        .prepare(
          `UPDATE merchant_category_rules
           SET category = ?, updated_at = ?
           WHERE is_demo = ? AND category = ?`,
        )
        .run(replacement, now, isDemo, clean);

      this.db
        .prepare('DELETE FROM category_budgets WHERE is_demo = ? AND category = ?')
        .run(isDemo, clean);

      this.db
        .prepare(
          `UPDATE recurring_rules
           SET category = ?, updated_at = ?
           WHERE is_demo = ? AND category = ?`,
        )
        .run(replacement, now, isDemo, clean);

      this.db
        .prepare(
          `UPDATE manual_recurring_bills
           SET category = ?, updated_at = ?
           WHERE is_demo = ? AND category = ?`,
        )
        .run(replacement, now, isDemo, clean);

      this.patternRules.reassignCategory(isDemo, clean, replacement, now);

      // Remember custom deletions too so later statements cannot recreate them.
      this.db.prepare(
        `INSERT INTO user_categories (name, is_demo, kind, created_at)
         VALUES (?, ?, 'deleted', ?)
         ON CONFLICT(name, is_demo) DO UPDATE SET kind = 'deleted', created_at = excluded.created_at`,
      ).run(clean, isDemo, now);
      this.ensureCategoryPersisted(replacement, isDemo, now);
    });

    return { reassignedTransactions };
  }

  public getBudgets(mode: DataMode = this.getDataMode(), reportMonth?: string): CategoryBudget[] {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT category, monthly_limit, period, annual_limit, rollover, rollover_since
         FROM category_budgets
         WHERE is_demo = ?
         ORDER BY monthly_limit DESC`,
      )
      .all(isDemo) as unknown as StoredBudgetRow[];

    // Anchor historical rollover at the requested month, independent of the dashboard chart.
    const historical = reportMonth && reportMonth < localIsoDate().slice(0, 7);
    const asOf = historical ? new Date(monthBounds(reportMonth).endDate + 'T12:00:00') : new Date();
    return computeBudgets(
      rows,
      (monthKey, isCurrentMonth) => {
        const { netByCategory } = isCurrentMonth && !historical
          ? this.getCashFlowAndSpending(mode, { period: 'this_month' })
          : this.getCashFlowAndSpending(mode, monthBounds(monthKey));
        return netByCategory;
      },
      getCategoryColor,
      asOf,
    );
  }

  /**
   * Saves a budget. `limit` is the monthly limit, or the yearly limit when `opts.period` is
   * 'annual'. Rollover applies to monthly budgets only; `rolloverSince` (YYYY-MM) defaults to
   * the current month.
   */
  public setCategoryBudget(
    category: string,
    limit: number,
    mode: DataMode = this.getDataMode(),
    opts: { period?: 'monthly' | 'annual'; rollover?: boolean; rolloverSince?: string | null } = {},
  ): void {
    const clean = category.trim();
    if (!clean) throw new Error('Category is required.');
    assertCategoryLength(clean);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error('Budget limit must be greater than 0.');
    }
    const roundedLimit = round2(limit);
    if (roundedLimit < 0.01) throw new Error('Budget limit must be at least one cent.');
    const isDemo = mode === 'demo' ? 1 : 0;
    // Options left out keep the budget's current settings, so callers that only change the
    // amount (e.g. older tools) never reset an annual or rollover budget.
    const existing = this.db
      .prepare(
        'SELECT period, rollover, rollover_since FROM category_budgets WHERE is_demo = ? AND category = ?',
      )
      .get(isDemo, clean) as { period: string | null; rollover: number | null; rollover_since: string | null } | undefined;
    const period = (opts.period ?? existing?.period) === 'annual' ? 'annual' : 'monthly';
    const rollover = period === 'monthly' && (opts.rollover ?? Boolean(existing?.rollover)) ? 1 : 0;
    let rolloverSince: string | null = null;
    if (rollover) {
      const current = localIsoDate().slice(0, 7);
      rolloverSince =
        opts.rolloverSince ?? (isMonthKey(existing?.rollover_since) ? existing!.rollover_since! : current);
      if (!isMonthKey(rolloverSince)) throw new Error('Rollover start must be a month (YYYY-MM).');
      if (rolloverSince > current) rolloverSince = current;
    }
    const annualLimit = period === 'annual' ? roundedLimit : null;
    const monthlyLimit = annualLimit === null ? roundedLimit : round2(annualLimit / 12);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO category_budgets
           (category, is_demo, monthly_limit, period, annual_limit, rollover, rollover_since, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(category, is_demo) DO UPDATE SET
           monthly_limit = excluded.monthly_limit,
           period = excluded.period,
           annual_limit = excluded.annual_limit,
           rollover = excluded.rollover,
           rollover_since = excluded.rollover_since,
           updated_at = excluded.updated_at`,
      )
      .run(clean, isDemo, monthlyLimit, period, annualLimit, rollover, rolloverSince, now);
    this.ensureCategoryPersisted(clean, isDemo, now);
  }

  public deleteCategoryBudget(category: string, mode: DataMode = this.getDataMode()): void {
    this.db
      .prepare('DELETE FROM category_budgets WHERE category = ? AND is_demo = ?')
      .run(category.trim(), mode === 'demo' ? 1 : 0);
  }

  public upsertManualBill(
    input: {
      billId?: string;
      name: string;
      category: string;
      cadence: RecurringCadence;
      amount: number;
      nextDueDate: string;
      accountName?: string;
      note?: string | null;
    },
    mode: DataMode = this.getDataMode(),
  ): string {
    const billId = input.billId?.trim() || `mbill_${crypto.randomUUID().slice(0, 12)}`;
    const name = input.name.trim();
    if (!name) throw new Error('Bill name is required.');
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      throw new Error('Bill amount must be greater than 0.');
    }
    if (!isRealIsoDate(input.nextDueDate)) {
      throw new Error('Next due date must be a real date (YYYY-MM-DD).');
    }
    assertCategoryLength(input.category);
    const isDemo = mode === 'demo' ? 1 : 0;
    const now = new Date().toISOString();
    const resolvedCategory = input.category.trim() || 'Subscriptions';
    this.db
      .prepare(
        `INSERT INTO manual_recurring_bills (
           bill_id, is_demo, name, category, cadence, amount, next_due_date, account_name, note, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bill_id) DO UPDATE SET
           name = excluded.name,
           category = excluded.category,
           cadence = excluded.cadence,
           amount = excluded.amount,
           next_due_date = excluded.next_due_date,
           account_name = excluded.account_name,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(
        billId,
        isDemo,
        name,
        resolvedCategory,
        input.cadence,
        round2(input.amount),
        input.nextDueDate,
        input.accountName?.trim() || 'Manual',
        input.note?.trim() || null,
        now,
      );
    this.ensureCategoryPersisted(resolvedCategory, isDemo, now);
    return billId;
  }

  private ensureCategoryPersisted(category: string, isDemo: number, now: string): void {
    const clean = category.trim();
    if (!clean) return;
    const existingCatRow = this.db
      .prepare('SELECT kind FROM user_categories WHERE name = ? AND is_demo = ?')
      .get(clean, isDemo) as { kind: string } | undefined;
    if (!DEFAULT_CATEGORY_SET.has(clean) || existingCatRow?.kind === 'deleted') {
      this.db
        .prepare(
          `INSERT INTO user_categories (name, is_demo, kind, created_at)
           VALUES (?, ?, 'custom', ?)
           ON CONFLICT(name, is_demo) DO UPDATE SET
             kind = 'custom',
             created_at = excluded.created_at`,
        )
        .run(clean, isDemo, now);
    }
  }

  public deleteManualBill(billId: string, mode: DataMode = this.getDataMode()): void {
    const isDemo = mode === 'demo' ? 1 : 0;
    this.db
      .prepare('DELETE FROM manual_recurring_bills WHERE LOWER(bill_id) = LOWER(?) AND is_demo = ?')
      .run(billId, isDemo);
    this.db
      .prepare('DELETE FROM recurring_rules WHERE LOWER(merchant_key) = LOWER(?) AND is_demo = ?')
      .run(`manual::${billId}`, isDemo);
  }

  // -------------------------------------------------------------------------
  // Checking/Savings Low Buffer & Safe-to-Pay Credit Card Engine
  // -------------------------------------------------------------------------

  /**
   * Computes checking/savings buffer health and the safe amount available from
   * checking to apply toward credit card payments after accounting for
   * configured low-balance buffers and upcoming checking outflows (bills +
   * recurring checking transfers) through the next estimated payday or a fixed
   * lookahead window.
   */
  public getSafeToPaySummary(
    mode: DataMode = this.getDataMode(),
    options?: { windowDays?: number | null },
  ): SafeToPaySummary {
    const today = isoDateDaysAgo(0);
    const accounts = this.getAccounts(mode);

    const diffDays = (fromIso: string, toIso: string): number => {
      const a = Date.parse(`${fromIso}T12:00:00Z`);
      const b = Date.parse(`${toIso}T12:00:00Z`);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
      return Math.round((b - a) / 86_400_000);
    };

    const medianNum = (values: number[]): number => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((x, y) => x - y);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };


    // 1. Classify checking, savings, and credit card accounts.
    const accountBuffers: AccountBufferStatus[] = [];
    const checkingAccountIds = new Set<string>();
    const checkingAccountById = new Map<string, FinanceAccount>();
    const creditCards: SafeToPayCreditCard[] = [];

    let checkingAvailable = 0;
    let pendingDebitsWithoutAvailable = 0;
    const pendingDebits = this.queryAllTransactions(mode, { pendingOnly: true, endDate: today })
      .filter((t) => t.amount < 0);
    const pendingByAccount = new Map<string, number>();
    for (const t of pendingDebits) {
      pendingByAccount.set(t.accountId, (pendingByAccount.get(t.accountId) ?? 0) - t.amount);
    }
    let checkingBufferTotal = 0;
    let savingsAvailable = 0;
    let savingsBufferTotal = 0;
    let totalCreditCardDebt = 0;

    for (const acc of accounts) {
      if (acc.type === 'depository') {
        const sub = acc.subtype.toLowerCase();
        const isSavings =
          sub.includes('sav') || sub.includes('money market') || sub.includes('cd');
        const kind: 'checking' | 'savings' = isSavings ? 'savings' : 'checking';
        // When the bank supplies no available balance, show the conservative case
        // and report how much could already be included in its ledger balance.
        const reserve = acc.availableBalance == null
          ? round2(pendingByAccount.get(acc.accountId) ?? 0)
          : 0;
        if (!isSavings) pendingDebitsWithoutAvailable += reserve;
        const balance = round2((acc.availableBalance ?? acc.currentBalance) - reserve);
        const bufferLow = acc.bufferLow;
        const aboveBuffer = round2(balance - (bufferLow ?? 0));
        const isBelowBuffer = bufferLow !== null && balance < bufferLow;

        accountBuffers.push({
          accountId: acc.accountId,
          name: acc.name,
          mask: acc.mask,
          institutionName: acc.institutionName,
          kind,
          balance,
          bufferLow,
          aboveBuffer,
          isBelowBuffer,
        });

        if (kind === 'checking') {
          checkingAccountIds.add(acc.accountId);
          checkingAccountById.set(acc.accountId, acc);
          checkingAvailable += balance;
          if (bufferLow !== null) checkingBufferTotal += bufferLow;
        } else {
          savingsAvailable += balance;
          if (bufferLow !== null) savingsBufferTotal += bufferLow;
        }
      } else if (acc.type === 'credit') {
        if (acc.currentBalance > 0) {
          totalCreditCardDebt += acc.currentBalance;
          creditCards.push({
            accountId: acc.accountId,
            name: acc.name,
            mask: acc.mask,
            balance: round2(acc.currentBalance),
          });
        }
      }
    }

    creditCards.sort((a, b) => b.balance - a.balance);

    // 2. Estimate next payday from recent payroll/income deposits into checking.
    const checkingTxns90 = this.queryAllTransactions(mode, {
      startDate: isoDateDaysAgo(90),
      endDate: today,
    }).filter((t) => checkingAccountIds.has(t.accountId));

    const NON_PAYROLL_INFLOW = /transfer|paypal|venmo|zelle|refund|interest|dividend|rebate|cash\s*back/i;

    const payrollDeposits = checkingTxns90
      .filter(
        (t) =>
          !t.pending &&
          t.amount >= 250 &&
          (t.category === 'Income' || PAYROLL_HINT.test(t.name) || PAYROLL_HINT.test(t.merchantName)) &&
          !NON_PAYROLL_INFLOW.test(t.name) &&
          !NON_PAYROLL_INFLOW.test(t.merchantName),
      )
      .sort((a, b) => a.date.localeCompare(b.date));

    // Cluster deposits landing within 2 days of each other into a single payday event.
    const paydayEvents: Array<{ date: string; total: number }> = [];
    for (const dep of payrollDeposits) {
      const last = paydayEvents[paydayEvents.length - 1];
      if (last && diffDays(last.date, dep.date) <= 2) {
        last.total = round2(last.total + dep.amount);
      } else {
        paydayEvents.push({ date: dep.date, total: round2(dep.amount) });
      }
    }

    const paySchedule = this.getPaySchedule();
    let nextPaydayDate: string | null = null;
    let estimatedPaycheckAmount: number | null = null;

    if (paydayEvents.length >= 1) {
      estimatedPaycheckAmount = round2(medianNum(paydayEvents.map((e) => e.total)));
    }

    const clampMonthDate = (year: number, month1Based: number, day: number): string => {
      const lastDay = new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
      const clamped = Math.max(1, Math.min(day, lastDay));
      return `${year}-${String(month1Based).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
    };

    const nextWeekdayAfter = (fromIso: string, targetDow: number): string => {
      const d = new Date(`${fromIso}T12:00:00Z`);
      const curDow = d.getUTCDay();
      let delta = (targetDow - curDow + 7) % 7;
      if (delta === 0) delta = 7;
      return addDays(fromIso, delta);
    };

    if (paySchedule.frequency === 'weekly') {
      nextPaydayDate = nextWeekdayAfter(today, paySchedule.dayOfWeek ?? 5);
    } else if (paySchedule.frequency === 'biweekly') {
      if (paydayEvents.length >= 1) {
        let anchorDate = paydayEvents[paydayEvents.length - 1].date;
        if (paySchedule.dayOfWeek != null) {
          const anchorDow = new Date(`${anchorDate}T12:00:00Z`).getUTCDay();
          let delta = (paySchedule.dayOfWeek - anchorDow + 7) % 7;
          if (delta > 3) delta -= 7;
          anchorDate = addDays(anchorDate, delta);
        }
        let candidate = addDays(anchorDate, 14);
        while (candidate <= today) candidate = addDays(candidate, 14);
        nextPaydayDate = candidate;
      } else {
        nextPaydayDate = nextWeekdayAfter(today, paySchedule.dayOfWeek ?? 5);
      }
    } else if (paySchedule.frequency === 'bimonthly') {
      const [ty, tm] = today.split('-').map(Number);
      const d1 = paySchedule.dayOfMonth1 ?? 15;
      const d2 = paySchedule.dayOfMonth2 ?? 31;
      const nextM = tm === 12 ? 1 : tm + 1;
      const nextY = tm === 12 ? ty + 1 : ty;
      const candidates = [
        clampMonthDate(ty, tm, d1),
        clampMonthDate(ty, tm, d2),
        clampMonthDate(nextY, nextM, d1),
        clampMonthDate(nextY, nextM, d2),
      ].sort();
      nextPaydayDate = candidates.find((c) => c > today) ?? candidates[candidates.length - 1];
    } else if (paySchedule.frequency === 'monthly') {
      const [ty, tm] = today.split('-').map(Number);
      const d1 = paySchedule.dayOfMonth1 ?? 31;
      const thisMonthCandidate = clampMonthDate(ty, tm, d1);
      if (thisMonthCandidate > today) {
        nextPaydayDate = thisMonthCandidate;
      } else {
        const nextM = tm === 12 ? 1 : tm + 1;
        const nextY = tm === 12 ? ty + 1 : ty;
        nextPaydayDate = clampMonthDate(nextY, nextM, d1);
      }
    } else if (paydayEvents.length >= 2) {
      const gaps: number[] = [];
      for (let i = 1; i < paydayEvents.length; i += 1) {
        gaps.push(diffDays(paydayEvents[i - 1].date, paydayEvents[i].date));
      }
      const medGap = medianNum(gaps);
      const lastPayday = paydayEvents[paydayEvents.length - 1].date;

      // Detect semi-monthly (around 15th and end-of-month) vs. weekly/biweekly/monthly.
      const dayOfMonths = paydayEvents.map((e) => Number(e.date.slice(8, 10)));
      const semiMonthlyHits = dayOfMonths.filter((d) => (d >= 12 && d <= 16) || d >= 28 || d <= 2).length;
      const isSemiMonthly =
        medGap >= 12 && medGap <= 17 && semiMonthlyHits >= Math.ceil(dayOfMonths.length * 0.75);

      if (isSemiMonthly) {
        const [ty, tm, td] = today.split('-').map(Number);
        const lastDayOfCurMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
        if (td < 15) {
          nextPaydayDate = `${ty}-${String(tm).padStart(2, '0')}-15`;
        } else if (td < lastDayOfCurMonth) {
          nextPaydayDate = `${ty}-${String(tm).padStart(2, '0')}-${String(lastDayOfCurMonth).padStart(2, '0')}`;
        } else {
          const nextM = tm === 12 ? 1 : tm + 1;
          const nextY = tm === 12 ? ty + 1 : ty;
          nextPaydayDate = `${nextY}-${String(nextM).padStart(2, '0')}-15`;
        }
      } else if (medGap >= 5 && medGap <= 9) {
        let candidate = addDays(lastPayday, 7);
        while (candidate <= today) candidate = addDays(candidate, 7);
        nextPaydayDate = candidate;
      } else if (medGap >= 12 && medGap <= 16) {
        let candidate = addDays(lastPayday, 14);
        while (candidate <= today) candidate = addDays(candidate, 14);
        nextPaydayDate = candidate;
      } else if (medGap >= 26 && medGap <= 34) {
        let step = 1;
        let candidate = advanceByCadence(lastPayday, 'monthly');
        while (candidate <= today && step < 120) candidate = advanceByCadence(lastPayday, 'monthly', ++step);
        nextPaydayDate = candidate;
      }
    }

    // 3. Determine lookahead window (explicit fixed days vs. until next payday).
    const explicitWindow =
      options?.windowDays != null && Number.isFinite(options.windowDays)
        ? Math.max(1, Math.min(60, Math.round(options.windowDays)))
        : null;

    let windowDays = 14;
    let windowMode: 'payday' | 'fixed' = 'fixed';
    if (explicitWindow !== null) {
      windowDays = explicitWindow;
      windowMode = 'fixed';
    } else if (nextPaydayDate) {
      const daysUntilPayday = diffDays(today, nextPaydayDate);
      if (daysUntilPayday >= 1 && daysUntilPayday <= 31) {
        windowDays = daysUntilPayday;
        windowMode = 'payday';
      }
    }
    const windowEndDate = addDays(today, windowDays);

    // 4. Collect upcoming checking outflows in [overdueFloor, windowEndDate].
    // Include 1-3 days overdue so weekend-delayed ACH debits are still reserved.
    const overdueFloor = addDays(today, -3);
    const upcomingItems: SafeToPayOutflowItem[] = [];
    const coveredBillKeys = new Set<string>();
    // A matching debit is already in the balance or pending reserve. Require a
    // unique checking account and consume a payment for only one occurrence.
    const recentDebits = checkingTxns90.filter((t) => t.amount < 0 && t.date >= addDays(overdueFloor, -3));
    const debitKey = (accountId: string, label: string, amount: number) =>
      JSON.stringify([accountId, label.trim().toLowerCase(), amount]);
    const debitsByKey = new Map<string, FinanceTransaction[]>();
    for (const t of recentDebits) {
      for (const key of new Set([t.merchantName, t.name].map((label) => debitKey(t.accountId, label, -t.amount)))) {
        const list = debitsByKey.get(key) ?? [];
        list.push(t);
        debitsByKey.set(key, list);
      }
    }
    const matched = new Set<string>();
    const hasDebit = (accountId: string | undefined, name: string, amount: number, due: string) => {
      if (!accountId) return false;
      const debit = debitsByKey.get(debitKey(accountId, name, amount))?.find((t) =>
        !matched.has(t.transactionId) && Math.abs(diffDays(t.date, due)) <= 3,
      );
      if (!debit) return false;
      matched.add(debit.transactionId);
      return true;
    };

    // Source A: Active recurring bills debited directly from a checking account.
    const bills = this.getRecurringBills(mode).filter((b) => !b.isInactive);
    for (const b of bills) {
      const debitsChecking =
        (b.accountId ? checkingAccountIds.has(b.accountId) : false) ||
        (b.paidFromAccountName
          ? [...checkingAccountById.values()].some(
              (a) => a.name.toLowerCase() === b.paidFromAccountName!.toLowerCase(),
            )
          : false) ||
        (b.isManual &&
          [...checkingAccountById.values()].some(
            (a) => a.name.trim().toLowerCase() === b.accountName.trim().toLowerCase(),
          ));
      if (!debitsChecking) continue;

      coveredBillKeys.add(b.merchantName.trim().toLowerCase());
      coveredBillKeys.add(b.originalMerchantName.trim().toLowerCase());

      const amount = round2(b.expectedAmount ?? b.latestAmount);
      if (amount <= 0) continue;

      // Start one manual cycle back for the grace period. Preserve the saved
      // anchor even when the next occurrence was clamped to a shorter month.
      const anchorOnLast = b.occurrences > 0 && !b.isManual && Boolean(b.lastDate);
      const anchor = b.manualSchedule?.anchor ?? (anchorOnLast ? b.lastDate : b.nextExpectedDate);
      let step = b.manualSchedule ? Math.max(0, b.manualSchedule.cycle - 1) : anchorOnLast ? 1 : 0;
      const namedAccounts = [...checkingAccountById.values()].filter(
        (a) => a.name.trim().toLowerCase() === (b.paidFromAccountName || b.accountName).trim().toLowerCase(),
      );
      const checkingId = b.accountId && checkingAccountIds.has(b.accountId)
        ? b.accountId : namedAccounts.length === 1 ? namedAccounts[0].accountId : undefined;
      const monthEnd = Boolean(b.monthEnd) && anchorOnLast;
      let cursor = anchor ? advanceByCadence(anchor, b.cadence, step, monthEnd, b.semimonthlyDays) : '';
      let guard = 0;
      while (cursor && cursor <= windowEndDate && guard < 12) {
        if (cursor >= overdueFloor && !hasDebit(checkingId, b.merchantName, amount, cursor)) {
          upcomingItems.push({
            id: `bill_${b.merchantKey}_${cursor}`,
            name: b.merchantName,
            date: cursor,
            amount,
            source: 'bill',
            unresolvedManual: Boolean(b.isManual && cursor < today),
            cadence: b.cadence,
            accountName: b.accountName,
          });
        }
        step += 1;
        cursor = advanceByCadence(anchor, b.cadence, step, monthEnd, b.semimonthlyDays);
        guard += 1;
      }
    }

    // Source B: Recurring checking transfers/debits not already in recurringBills
    // (e.g., weekly Vanguard brokerage transfers, weekly allowance, biweekly bank transfers).
    // Exclude credit card payments so they are never double-counted against Safe-to-Pay.
    const CC_PAYMENT_PATTERN =
      /chase\s*credit|american\s*express|amex|barclaycard|barclays|citi\s*card|citibank\s*card|capital\s*one|discover\s*(card|e-?pay)|credit\s*card\s*(pmt|pay)|card\s*payment|autopay.*card/i;
    const SKIP_NON_RECURRING = /^check\b|\batm\b|cash\s*withdrawal|venmo|zelle|paypal\s*transfer/i;

    // Merchants the user dismissed in Subscriptions must not resurface as inferred outflows.
    const dismissedMerchantKeys = new Set<string>();
    for (const rule of this.getRecurringRules(mode)) {
      if (rule.action === 'dismissed') {
        dismissedMerchantKeys.add(rule.merchantKey.split('::')[0].trim().toLowerCase());
      }
    }

    const cutoff65 = isoDateDaysAgo(65);
    const byMerchantDay = new Map<
      string,
      {
        accountId: string;
        accountName: string;
        merchantName: string;
        byDate: Map<string, number>;
      }
    >();

    for (const t of checkingTxns90) {
      if (t.pending || t.amount >= 0 || t.date < cutoff65) continue;
      const rawText = `${t.merchantName} ${t.name}`;
      if (CC_PAYMENT_PATTERN.test(rawText) || SKIP_NON_RECURRING.test(rawText)) continue;
      const normName = t.merchantName.trim().toLowerCase();
      if (!normName || coveredBillKeys.has(normName) || dismissedMerchantKeys.has(normName)) continue;

      const key = `${t.accountId}::${normName}`;
      let group = byMerchantDay.get(key);
      if (!group) {
        group = {
          accountId: t.accountId,
          accountName: t.accountName,
          merchantName: t.merchantName,
          byDate: new Map<string, number>(),
        };
        byMerchantDay.set(key, group);
      }
      group.byDate.set(t.date, round2((group.byDate.get(t.date) ?? 0) + Math.abs(t.amount)));
    }

    for (const [groupKey, group] of byMerchantDay.entries()) {
      const dates = [...group.byDate.keys()].sort();
      if (dates.length < 2) continue;

      const gaps: number[] = [];
      for (let i = 1; i < dates.length; i += 1) {
        gaps.push(diffDays(dates[i - 1], dates[i]));
      }
      const medGap = medianNum(gaps);
      let cadence: RecurringCadence | null = null;
      let maxStaleDays = 0;
      if (medGap >= 5 && medGap <= 9 && dates.length >= 3) {
        cadence = 'weekly';
        maxStaleDays = 11;
      } else if (medGap >= 12 && medGap <= 16) {
        cadence = 'biweekly';
        maxStaleDays = 21;
      } else if (medGap >= 26 && medGap <= 35) {
        cadence = 'monthly';
        maxStaleDays = 40;
      }
      if (!cadence) continue;

      const lastDate = dates[dates.length - 1];
      if (diffDays(lastDate, today) > maxStaleDays) continue;

      const latestAmount = round2(group.byDate.get(lastDate) ?? 0);
      if (latestAmount <= 0) continue;

      let step = 1;
      let cursor = advanceByCadence(lastDate, cadence, step);
      let guard = 0;
      while (cursor <= windowEndDate && guard < 12) {
        if (cursor >= overdueFloor && !hasDebit(group.accountId, group.merchantName, latestAmount, cursor)) {
          upcomingItems.push({
            id: `xfer_${groupKey}_${cursor}`,
            name: group.merchantName,
            date: cursor,
            amount: latestAmount,
            source: 'transfer',
            cadence,
            accountName: group.accountName,
          });
        }
        step += 1;
        cursor = advanceByCadence(lastDate, cadence, step);
        guard += 1;
      }
    }

    upcomingItems.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);

    const upcomingCheckingOutflows = round2(upcomingItems.reduce((s, item) => s + item.amount, 0));
    const projectedCheckingAfterOutflows = round2(checkingAvailable - upcomingCheckingOutflows);
    const safeToPayFromChecking = round2(
      projectedCheckingAfterOutflows - checkingBufferTotal,
    );
    const checkingBufferShortfall = round2(
      Math.max(0, checkingBufferTotal - projectedCheckingAfterOutflows),
    );
    const savingsSurplus = round2(Math.max(0, savingsAvailable - savingsBufferTotal));
    const savingsShortfall = round2(Math.max(0, savingsBufferTotal - savingsAvailable));
    const hasConfiguredBuffer = accountBuffers.some((b) => b.bufferLow !== null);

    return {
      asOfDate: today,
      windowDays,
      windowEndDate,
      windowMode,
      paySchedule,
      nextPaydayDate,
      estimatedPaycheckAmount,
      checkingAvailable: round2(checkingAvailable),
      pendingDebitsWithoutAvailable: round2(pendingDebitsWithoutAvailable),
      safeToPayIfPendingIncluded: round2(
        projectedCheckingAfterOutflows + pendingDebitsWithoutAvailable - checkingBufferTotal,
      ),
      checkingBufferTotal: round2(checkingBufferTotal),
      upcomingCheckingOutflows,
      safeToPayFromChecking,
      projectedCheckingAfterOutflows,
      checkingBufferShortfall,
      savingsAvailable: round2(savingsAvailable),
      savingsBufferTotal: round2(savingsBufferTotal),
      savingsSurplus,
      savingsShortfall,
      totalCreditCardDebt: round2(totalCreditCardDebt),
      hasConfiguredBuffer,
      accountBuffers,
      upcomingItems,
      creditCards,
    };
  }

  /**
   * Returns persisted read states for financial alerts in the given data mode.
   */
  public getAlertStates(
    mode: DataMode = this.getDataMode(),
  ): Map<string, { status: AlertStatus; readAt: string | null }> {
    const isDemo = mode === 'demo' ? 1 : 0;
    const rows = this.db
      .prepare(
        `SELECT alert_id, status, read_at, dismissed_at
         FROM alert_states
         WHERE is_demo = ?`,
      )
      .all(isDemo) as Array<{
      alert_id: string;
      status: string;
      read_at: string | null;
      dismissed_at: string | null;
    }>;

    const map = new Map<
      string,
      { status: AlertStatus; readAt: string | null }
    >();
    for (const r of rows) {
      const status: AlertStatus =
        r.status === 'read' || r.status === 'dismissed' ? 'read' : 'unread';
      map.set(r.alert_id, {
        status,
        readAt: r.read_at ?? r.dismissed_at ?? null,
      });
    }
    return map;
  }

  /**
   * Persists read/unread status for one or more financial alerts.
   */
  public setAlertStatus(
    alertIds: string[],
    status: AlertStatus,
    mode: DataMode = this.getDataMode(),
  ): number {
    const uniqueIds = [...new Set(alertIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const isDemo = mode === 'demo' ? 1 : 0;
    const now = new Date().toISOString();

    return this.runInTransaction(() => {
      if (status === 'unread') {
        const delStmt = this.db.prepare(
          'DELETE FROM alert_states WHERE alert_id = ? AND is_demo = ?',
        );
        let changes = 0;
        for (const id of uniqueIds) {
          changes += Number(delStmt.run(id, isDemo).changes ?? 0);
        }
        return changes;
      }

      const upsertStmt = this.db.prepare(
        `INSERT INTO alert_states (alert_id, is_demo, status, read_at, dismissed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(alert_id, is_demo) DO UPDATE SET
           status = excluded.status,
           read_at = COALESCE(alert_states.read_at, excluded.read_at),
           dismissed_at = excluded.dismissed_at,
           updated_at = excluded.updated_at`,
      );
      let changes = 0;
      for (const id of uniqueIds) {
        const readAt = now;
        changes += Number(upsertStmt.run(id, isDemo, status, readAt, null, now).changes ?? 0);
      }
      return changes;
    });
  }

  public getFinancialAlerts(mode: DataMode = this.getDataMode()): FinancialAlert[] {
    const rawAlerts: Array<Omit<FinancialAlert, 'status' | 'readAt'>> = [];
    const bills = this.getRecurringBills(mode).filter((b) => !b.isInactive);
    const budgets = this.getBudgets(mode);
    const summary = this.getNetWorthSummary(mode);
    const monthKey = localIsoDate().slice(0, 7);

    // 1. Subscription price hikes (>= 5%)
    for (const b of bills) {
      if (b.priceTrend === 'up' && (b.priceChangePct ?? 0) >= 5) {
        rawAlerts.push({
          id: `hike_${b.merchantKey}_${b.latestAmount.toFixed(2)}`,
          severity: 'warn',
          category: 'price_hike',
          title: `${b.merchantName} price increased +${b.priceChangePct}%`,
          detail: `Latest charge ${usd(b.latestAmount)} vs. previous ${usd(b.previousAmount ?? 0)}.`,
          actionTab: 'subscriptions',
        });
      }
    }

    // 2. Budget overruns & pacing warnings (scoped by YYYY-MM so next month resets cleanly)
    for (const bud of budgets) {
      const annual = bud.period === 'annual';
      const periodKey = annual ? `y${monthKey.slice(0, 4)}` : monthKey;
      if (bud.overBudget) {
        rawAlerts.push({
          id: `budget_over_${periodKey}_${bud.category}`,
          severity: 'danger',
          category: 'budget',
          title: `${bud.category} budget exceeded (${bud.pctUsed.toFixed(0)}%)`,
          detail: `Spent ${usd(bud.periodSpent)} of ${usd(bud.periodLimit)} this ${annual ? 'year' : 'month'}.`,
          actionTab: 'spending',
        });
      } else if (bud.pctUsed >= 85 && bud.pctUsed > bud.pacingPct + 10) {
        rawAlerts.push({
          id: `budget_pace_${periodKey}_${bud.category}`,
          severity: 'warn',
          category: 'budget',
          title: `${bud.category} budget pacing high (${bud.pctUsed.toFixed(0)}%)`,
          detail: `${usd(bud.remaining)} remaining with ${(100 - bud.pacingPct).toFixed(0)}% of the ${annual ? 'year' : 'month'} left.`,
          actionTab: 'spending',
        });
      }
    }

    // 3. Checking/savings low-buffer alerts & upcoming bills vs. checking, over the same window
    //    the user picked on the Safe-to-Pay card (saved UI pref), so the alert and card agree.
    const savedWindow = this.getUiPrefs()['overview.safeToPayWindowDays'];
    const safeToPay = this.getSafeToPaySummary(mode, {
      windowDays:
        typeof savedWindow === 'number' && Number.isInteger(savedWindow) && savedWindow >= 1 && savedWindow <= 60
          ? savedWindow
          : null,
    });
    for (const buf of safeToPay.accountBuffers) {
      if (buf.isBelowBuffer && buf.bufferLow !== null) {
        const deficit = round2(buf.bufferLow - buf.balance);
        rawAlerts.push({
          id: `buffer_low_${buf.accountId}`,
          severity: 'danger',
          category: 'buffer',
          title: `${buf.name} below low buffer (${usd(buf.bufferLow)})`,
          detail: `Balance ${usd(buf.balance)} is ${usd(deficit)} under your configured buffer.`,
          actionTab: 'overview',
        });
      }
    }
    if (safeToPay.checkingBufferTotal > 0 && safeToPay.checkingBufferShortfall > 0 && safeToPay.upcomingCheckingOutflows > 0) {
      rawAlerts.push({
        id: 'upcoming_dips_checking_buffer',
        severity: 'warn',
        category: 'buffer',
        title: `Upcoming outflows (${usd(safeToPay.upcomingCheckingOutflows)}) dip into checking buffer`,
        detail: `Projected checking (${usd(safeToPay.projectedCheckingAfterOutflows)}) falls ${usd(safeToPay.checkingBufferShortfall)} below your ${usd(safeToPay.checkingBufferTotal)} buffer through ${safeToPay.windowEndDate}.`,
        actionTab: 'overview',
      });
    }

    // Bills that actually debit checking (via Safe-to-Pay's window) vs. the checking balance;
    // card-paid bills and repeat charges within the window are handled there.
    if (
      safeToPay.upcomingCheckingOutflows > 0 &&
      safeToPay.upcomingCheckingOutflows > Math.max(0, safeToPay.checkingAvailable)
    ) {
      rawAlerts.push({
        id: 'bills_exceed_checking',
        severity: 'warn',
        category: 'bills',
        title: `Upcoming checking outflows (${usd(safeToPay.upcomingCheckingOutflows)}) exceed checking`,
        detail: `Checking balance is ${usd(safeToPay.checkingAvailable)} with bills and transfers due through ${safeToPay.windowEndDate}.`,
        actionTab: 'subscriptions',
      });
    }

    // 4. Unusually large recent charges (>= $250 and >= 3x category average)
    const billKeys = new Set(bills.map((b) => b.merchantName.trim().toLowerCase()));
    const accountTypeById = new Map(this.getAccounts(mode).map((a) => [a.accountId, a.type]));
    const history90 = this.queryAllTransactions(mode, { startDate: isoDateDaysAgo(90) });
    const recentStart = isoDateDaysAgo(14);
    const recent14 = history90.filter((t) => t.date >= recentStart);
    const matchedTransferIds = this.findMatchedTransferIds(history90, accountTypeById);
    const catTotals = new Map<string, { sum: number; count: number }>();
    for (const t of history90) {
      if (
        t.excludeFromSpending ||
        t.amount >= 0 ||
        t.category === 'Transfer' ||
        accountTypeById.get(t.accountId) === 'investment' ||
        matchedTransferIds.has(t.transactionId)
      ) {
        continue;
      }
      const entry = catTotals.get(t.category) ?? { sum: 0, count: 0 };
      entry.sum += Math.abs(t.amount);
      entry.count += 1;
      catTotals.set(t.category, entry);
    }
    for (const t of recent14) {
      if (
        t.excludeFromSpending ||
        t.amount >= 0 ||
        t.category === 'Transfer' ||
        accountTypeById.get(t.accountId) === 'investment' ||
        matchedTransferIds.has(t.transactionId)
      ) {
        continue;
      }
      const abs = Math.abs(t.amount);
      if (abs < 250) continue;
      if (billKeys.has(t.merchantName.trim().toLowerCase())) continue;
      const cat = catTotals.get(t.category);
      if (!cat) continue;
      // Compare against the category's other charges, so the outlier cannot raise its own bar.
      const otherSum = cat.sum - abs;
      const otherCount = cat.count - 1;
      if (otherCount < 3 || otherSum <= 0) continue;
      const avg = otherSum / otherCount;
      if (abs >= avg * 3) {
        rawAlerts.push({
          id: `large_${t.transactionId}`,
          severity: 'info',
          category: 'large_charge',
          title: `Large ${t.category} charge: ${t.merchantName} (${usd(abs)})`,
          detail: `On ${t.date} — ${(abs / avg).toFixed(1)}x your $${avg.toFixed(0)} category average.`,
          actionTab: 'transactions',
        });
      }
    }

    const states = this.getAlertStates(mode);
    const statusOrder: Record<AlertStatus, number> = { unread: 0, read: 1 };
    const severityOrder: Record<FinancialAlert['severity'], number> = {
      danger: 0,
      warn: 1,
      info: 2,
    };

    return rawAlerts
      .map((a) => {
        const st = states.get(a.id);
        return {
          ...a,
          status: st?.status ?? 'unread',
          readAt: st?.readAt ?? null,
        };
      })
      .sort(
        (a, b) =>
          statusOrder[a.status] - statusOrder[b.status] ||
          severityOrder[a.severity] - severityOrder[b.severity],
      );
  }

  /** Per-call cache so the dashboard computes bills, budgets and safe-to-pay once, not once per consumer. */
  private dashboardMemo: Map<string, unknown> | null = null;

  private installDashboardMemo(): void {
    const self = this as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of ['analyzeRecurringBills', 'getRecurringBills', 'getBudgets', 'getSafeToPaySummary']) {
      const original = self[name].bind(this);
      self[name] = (...args: unknown[]) => {
        const memo = this.dashboardMemo;
        if (!memo) return original(...args);
        const key = `${name}:${JSON.stringify(args)}`;
        if (!memo.has(key)) memo.set(key, original(...args));
        return memo.get(key);
      };
    }
  }

  public getDashboardPayload(options?: {
    periodDays?: number;
    spendingPeriod?: SpendingPeriod;
    spendingAccountId?: string | null;
    spendingStartDate?: string | null;
    spendingEndDate?: string | null;
    safeToPayWindowDays?: number | null;
    tab?: DashboardTab;
    accountId?: string | null;
  }, limit = DASHBOARD_PAYLOAD_LIMIT): DashboardPayload {
    this.dashboardMemo = new Map();
    try {
      return capDashboardPayloadSize(this.buildDashboardPayload(options), limit);
    } finally {
      this.dashboardMemo = null;
    }
  }

  private buildDashboardPayload(options?: {
    periodDays?: number;
    spendingPeriod?: SpendingPeriod;
    spendingAccountId?: string | null;
    spendingStartDate?: string | null;
    spendingEndDate?: string | null;
    safeToPayWindowDays?: number | null;
    tab?: DashboardTab;
    accountId?: string | null;
  }): DashboardPayload {
    const mode = this.getDataMode();
    const resolvedRange = resolveSpendingRange(options?.spendingPeriod, options?.periodDays ?? 30);
    const periodDays = resolvedRange.periodDays;
    const spendingAccountId = options?.spendingAccountId ?? null;
    const spendingStartDate = options?.spendingStartDate ?? null;
    const spendingEndDate = options?.spendingEndDate ?? null;
    const allAccounts = this.getAccounts(mode, { includeExcluded: true });
    const activeAccounts = allAccounts.filter((a) => !a.isExcluded);
    const duplicateAccountCount = allAccounts.length - activeAccounts.length;
    const summary = this.getNetWorthSummary(mode);
    const { cashFlow, categories, topMerchants } = this.getCashFlowAndSpending(mode, {
      period: options?.spendingPeriod,
      periodDays,
      accountId: spendingAccountId,
      startDate: spendingStartDate,
      endDate: spendingEndDate,
      includeComparison: true,
    });
    // An account or custom-date selection on Spending must never change household runway.
    const householdCashFlow = !spendingAccountId && !spendingStartDate && !spendingEndDate &&
      cashFlow.periodDays === 30 && cashFlow.endDate === localIsoDate()
      ? cashFlow : this.getCashFlowAndSpending(mode, 30).cashFlow;
    const managedCategories = this.getManagedCategories(mode);

    return {
      mode,
      asOf: new Date().toISOString(),
      periodDays,
      spendingPeriod: resolvedRange.spendingPeriod,
      initialTab: options?.tab,
      tabOrder: this.getTabOrder(),
      tabOrderSaved: Boolean(this.getSetting('tab_order')),
      uiPrefs: this.getUiPrefs(),
      selectedAccountId: options?.accountId ?? null,
      summary,
      cashFlow,
      householdCashFlow,
      accounts: activeAccounts,
      currencyWarning: this.getCurrencyWarning(mode),
      allAccounts,
      duplicateAccountCount,
      holdings: this.getHoldings(mode),
      connections: this.getConnections(mode),
      recentTransactions: this.queryTransactions(mode, {
        limit: 500,
      }),
      allCategories: this.getTransactionCategories(mode),
      availableCategories: managedCategories.map((c) => c.name),
      availableTags: this.getAvailableTags(mode),
      managedCategories,
      spendingAccountId,
      spendingStartDate,
      spendingEndDate,
      categories,
      topMerchants,
      monthlyTrend: this.getMonthlyTrend(mode, 12),
      otherIncome: this.getOtherIncomeSummary(mode, 6),
      investmentSavings: this.getInvestmentSavingsSummary({ mode, window: '6m' }),
      budgets: this.getBudgets(mode),
      merchantCategoryRules: this.getMerchantCategoryRules(mode),
      alerts: this.getFinancialAlerts(mode),
      safeToPay: this.getSafeToPaySummary(mode, { windowDays: options?.safeToPayWindowDays }),
      // The dashboard never shows a bill's full match list, so cap it; the list grows with every year of history.
      ...(() => {
        const { bills: rawBills, suggested: rawSuggested } = this.analyzeRecurringBills(mode);
        const capBillIds = (b: RecurringBill): RecurringBill =>
          b.transactionIds && b.transactionIds.length > DASHBOARD_BILL_ID_CAP
            ? { ...b, transactionIds: b.transactionIds.slice(-DASHBOARD_BILL_ID_CAP) }
            : b;
        return {
          recurringBills: rawBills.map(capBillIds),
          suggestedBills: rawSuggested.map(capBillIds),
        };
      })(),
      recurringDecisions: this.getRecurringRules(mode),
      netWorthHistory: this.getNetWorthHistory(mode),
      historyStats: this.getHistoryStats(mode),
      simplefin: this.getSimpleFinStatus(),
    };
  }

  // -------------------------------------------------------------------------
  // WebAuthn Passkeys & One-Time Enrollment Invites
  // -------------------------------------------------------------------------

  public listWebAuthnCredentials(): Array<{
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[];
    label: string;
    role: PasskeyRole;
    createdAt: string;
    lastUsedAt: string | null;
    /** Whether the last sign-in or unlock was confirmed by fingerprint, face or PIN; null if never used. */
    lastVerified: boolean | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT credential_id, public_key, counter, transports, label, role, created_at, last_used_at, last_uv
         FROM webauthn_credentials
         ORDER BY created_at ASC`,
      )
      .all() as Array<{
      credential_id: string;
      public_key: string;
      counter: number;
      transports: string | null;
      label: string;
      role: string;
      created_at: string;
      last_used_at: string | null;
      last_uv: number | null;
    }>;
    return rows.map((row) => {
      let transports: string[] = [];
      if (row.transports) {
        try {
          const parsed = JSON.parse(row.transports);
          if (Array.isArray(parsed)) {
            transports = parsed.filter((t): t is string => typeof t === 'string');
          }
        } catch {
          transports = [];
        }
      }
      return {
        credentialId: row.credential_id,
        publicKey: row.public_key,
        counter: Number(row.counter) || 0,
        transports,
        label: row.label,
        role: row.role === 'readonly' ? 'readonly' : 'owner',
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        lastVerified: row.last_uv === null || row.last_uv === undefined ? null : Number(row.last_uv) === 1,
      };
    });
  }

  public getWebAuthnCredential(credentialId: string): {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[];
    label: string;
    role: PasskeyRole;
    createdAt: string;
    lastUsedAt: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT credential_id, public_key, counter, transports, label, role, created_at, last_used_at
         FROM webauthn_credentials
         WHERE credential_id = ?`,
      )
      .get(credentialId) as
      | {
          credential_id: string;
          public_key: string;
          counter: number;
          transports: string | null;
          label: string;
          role: string;
          created_at: string;
          last_used_at: string | null;
        }
      | undefined;
    if (!row) return null;
    let transports: string[] = [];
    if (row.transports) {
      try {
        const parsed = JSON.parse(row.transports);
        if (Array.isArray(parsed)) {
          transports = parsed.filter((t): t is string => typeof t === 'string');
        }
      } catch {
        transports = [];
      }
    }
    return {
      credentialId: row.credential_id,
      publicKey: row.public_key,
      counter: Number(row.counter) || 0,
      transports,
      label: row.label,
      role: row.role === 'readonly' ? 'readonly' : 'owner',
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    };
  }

  public saveWebAuthnCredential(cred: {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[];
    label: string;
    role?: PasskeyRole;
  }): void {
    const safeLabel = cred.label.trim().slice(0, 80) || 'Passkey';
    const role: PasskeyRole = cred.role === 'readonly' ? 'readonly' : 'owner';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO webauthn_credentials (credential_id, public_key, counter, transports, label, role, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        cred.credentialId,
        cred.publicKey,
        Math.max(0, Math.trunc(cred.counter)),
        JSON.stringify(cred.transports),
        cred.label.trim().slice(0, 80) || 'Passkey',
        role,
        now,
      );
  }

  /**
   * Atomically saves the first `owner` passkey only when `webauthn_credentials`
   * is empty. Returns false if another request already completed setup.
   */
  public saveFirstWebAuthnCredentialIfEmpty(cred: {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[];
    label: string;
  }): boolean {
    const safeLabel = cred.label.trim().slice(0, 80) || 'Owner Passkey';
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT COUNT(*) AS count FROM webauthn_credentials').get() as {
        count: number;
      };
      if (Number(row.count) > 0) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO webauthn_credentials (credential_id, public_key, counter, transports, label, role, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, 'owner', ?, NULL)`,
        )
        .run(
          cred.credentialId,
          cred.publicKey,
          Math.max(0, Math.trunc(cred.counter)),
          JSON.stringify(cred.transports),
          safeLabel,
          now,
        );
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public updateWebAuthnCounter(credentialId: string, counter: number, userVerified?: boolean): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE webauthn_credentials
         SET counter = ?, last_used_at = ?, last_uv = COALESCE(?, last_uv)
         WHERE credential_id = ?`,
      )
      .run(Math.max(0, Math.trunc(counter)), now, userVerified === undefined ? null : userVerified ? 1 : 0, credentialId);
  }

  /** Records that a person used this web session just now (not a background refresh). */
  public touchWebSession(sessionId: string, atMs = Date.now()): void {
    this.db
      .prepare('INSERT OR REPLACE INTO session_activity (session_id, last_active) VALUES (?, ?)')
      .run(sessionId, Math.trunc(atMs));
  }

  public getWebSessionActivity(sessionId: string): number | null {
    const row = this.db.prepare('SELECT last_active FROM session_activity WHERE session_id = ?').get(sessionId) as
      | { last_active: number }
      | undefined;
    return row ? Number(row.last_active) : null;
  }

  /** Marks a web session id as signed out until its cookie would have expired anyway. */
  public revokeWebSession(sessionId: string, expiresAtMs: number): void {
    const now = Date.now();
    this.db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM session_activity WHERE session_id = ? OR last_active < ?').run(sessionId, now - 120 * 86_400_000);
    this.db
      .prepare('INSERT OR REPLACE INTO revoked_sessions (session_id, expires_at) VALUES (?, ?)')
      .run(sessionId, Math.max(expiresAtMs, now + 1000));
  }

  public isWebSessionRevoked(sessionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM revoked_sessions WHERE session_id = ?').get(sessionId));
  }

  /**
   * Removes a passkey together with the MCP keys it created. Removing an owner also revokes keys
   * from before creators were recorded, since any owner may have made them.
   */
  public deleteWebAuthnCredential(credentialId: string): boolean {
    return this.runInTransaction(() => {
      const target = this.db.prepare('SELECT role FROM webauthn_credentials WHERE credential_id = ?').get(credentialId) as
        | { role: string }
        | undefined;
      if (!target) return false;
      this.db.prepare('DELETE FROM mcp_keys WHERE created_by = ?').run(credentialId);
      if (target.role === 'owner') {
        this.db.exec('DELETE FROM mcp_keys WHERE created_by IS NULL');
        // Invites do not record their creator, so any owner may have made a pending one.
        this.db.exec('DELETE FROM webauthn_invites WHERE used_at IS NULL');
      }
      this.db.prepare('DELETE FROM webauthn_credentials WHERE credential_id = ?').run(credentialId);
      return true;
    });
  }

  /** "Sign out all devices": ends every session, revokes every MCP key and cancels pending invite links. */
  public revokeAllAccess(epochSetting: string): void {
    this.runInTransaction(() => {
      this.db.exec('DELETE FROM mcp_keys');
      this.db.exec('DELETE FROM webauthn_invites WHERE used_at IS NULL');
      this.db.exec('DELETE FROM revoked_sessions');
      this.db.exec('DELETE FROM session_activity');
      this.setSetting(epochSetting, String(Number(this.getSetting(epochSetting) || 0) + 1));
    });
  }

  public clearWebAuthnCredentials(): number {
    return this.runInTransaction(() => {
      this.db.exec('DELETE FROM webauthn_invites');
      this.db.exec('DELETE FROM mcp_keys');
      this.db.exec('DELETE FROM revoked_sessions');
      this.db.exec('DELETE FROM session_activity');
      this.db.prepare("DELETE FROM settings WHERE key = 'web_session_secret'").run();
      const result = this.db.prepare('DELETE FROM webauthn_credentials').run();
      this.setSetting('web_session_epoch', String(Number(this.getSetting('web_session_epoch') || 0) + 1));
      return Number(result.changes);
    });
  }

  // App-generated bearer keys for /mcp. Only the SHA-256 of each key is stored.
  public createMcpKey(key: { keyId: string; tokenHash: string; label: string; mode: McpKeyMode; createdAt: string; createdBy?: string; expiresAt?: string | null }): void {
    this.db
      .prepare('INSERT INTO mcp_keys (key_id, token_hash, label, mode, created_at, last_used_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)')
      .run(key.keyId, key.tokenHash, key.label, key.mode, key.createdAt, key.createdBy ?? null, key.expiresAt ?? null);
  }

  public listMcpKeys(): McpKeySummary[] {
    const rows = this.db
      .prepare('SELECT key_id, label, mode, created_at, last_used_at, expires_at FROM mcp_keys ORDER BY created_at ASC')
      .all() as Array<{ key_id: string; label: string; mode: string; created_at: string; last_used_at: string | null; expires_at: string | null }>;
    return rows.map((row) => ({
      keyId: row.key_id,
      label: row.label,
      mode: row.mode === 'readwrite' ? 'readwrite' : 'readonly',
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
    }));
  }

  /** Looks up a presented key by its hash and records the use, at most once a minute. */
  public useMcpKey(tokenHash: string, nowMs = Date.now()): McpKeyMode | null {
    const row = this.db
      .prepare('SELECT mode, last_used_at FROM mcp_keys WHERE token_hash = ? AND (expires_at IS NULL OR expires_at > ?)')
      .get(tokenHash, new Date(nowMs).toISOString()) as
      | { mode: string; last_used_at: string | null }
      | undefined;
    if (!row) return null;
    if (!row.last_used_at || nowMs - Date.parse(row.last_used_at) >= 60_000) {
      this.db.prepare('UPDATE mcp_keys SET last_used_at = ? WHERE token_hash = ?').run(new Date(nowMs).toISOString(), tokenHash);
    }
    return row.mode === 'readwrite' ? 'readwrite' : 'readonly';
  }

  public deleteMcpKey(keyId: string): boolean {
    return Number(this.db.prepare('DELETE FROM mcp_keys WHERE key_id = ?').run(keyId).changes) > 0;
  }

  public createWebAuthnInvite(invite: {
    inviteId: string;
    tokenHash: string;
    label: string;
    role: PasskeyRole;
    expiresAt: string;
  }): void {
    const safeLabel = invite.label.trim().slice(0, 80) || 'Passkey';
    const role: PasskeyRole = invite.role === 'owner' ? 'owner' : 'readonly';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO webauthn_invites (invite_id, token_hash, label, role, created_at, expires_at, used_at, used_by_credential_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(invite.inviteId, invite.tokenHash, safeLabel, role, now, invite.expiresAt);
  }

  public getWebAuthnInviteByHash(tokenHash: string): {
    inviteId: string;
    tokenHash: string;
    label: string;
    role: PasskeyRole;
    createdAt: string;
    expiresAt: string;
    usedAt: string | null;
    usedByCredentialId: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT invite_id, token_hash, label, role, created_at, expires_at, used_at, used_by_credential_id
         FROM webauthn_invites
         WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          invite_id: string;
          token_hash: string;
          label: string;
          role: string;
          created_at: string;
          expires_at: string;
          used_at: string | null;
          used_by_credential_id: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      inviteId: row.invite_id,
      tokenHash: row.token_hash,
      label: row.label,
      role: row.role === 'owner' ? 'owner' : 'readonly',
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      usedByCredentialId: row.used_by_credential_id,
    };
  }

  public listPendingWebAuthnInvites(nowIso = new Date().toISOString()): Array<{
    inviteId: string;
    label: string;
    role: PasskeyRole;
    createdAt: string;
    expiresAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT invite_id, label, role, created_at, expires_at
         FROM webauthn_invites
         WHERE used_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(nowIso) as Array<{
      invite_id: string;
      label: string;
      role: string;
      created_at: string;
      expires_at: string;
    }>;
    return rows.map((row) => ({
      inviteId: row.invite_id,
      label: row.label,
      role: row.role === 'owner' ? 'owner' : 'readonly',
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
  }

  public deleteWebAuthnInvite(inviteId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM webauthn_invites WHERE invite_id = ?')
      .run(inviteId);
    return Number(result.changes) > 0;
  }

  /**
   * Atomically consumes an unused, unexpired invite link and persists the new
   * WebAuthn credential. Returns false if the invite was already used, revoked,
   * or expired.
   */
  public consumeWebAuthnInviteAndSaveCredential(
    inviteId: string,
    cred: {
      credentialId: string;
      publicKey: string;
      counter: number;
      transports: string[];
      label: string;
      role: PasskeyRole;
    },
    nowIso = new Date().toISOString(),
  ): boolean {
    const safeLabel = cred.label.trim().slice(0, 80) || 'Passkey';
    const role: PasskeyRole = cred.role === 'owner' ? 'owner' : 'readonly';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db
        .prepare(
          `UPDATE webauthn_invites
           SET used_at = ?, used_by_credential_id = ?
           WHERE invite_id = ? AND used_at IS NULL AND expires_at > ?`,
        )
        .run(nowIso, cred.credentialId, inviteId, nowIso);
      if (Number(updated.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO webauthn_credentials (credential_id, public_key, counter, transports, label, role, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          cred.credentialId,
          cred.publicKey,
          Math.max(0, Math.trunc(cred.counter)),
          JSON.stringify(cred.transports),
          safeLabel,
          role,
          nowIso,
        );
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

export type PasskeyRole = 'owner' | 'readonly';

// ---------------------------------------------------------------------------
// Holdings Cost-Basis Normalization Helpers
// ---------------------------------------------------------------------------

interface HoldingBasisRow {
  account_id: string;
  shares: number;
  market_value: number;
  cost_basis: number | null;
  purchase_price: number | null;
}

/**
 * Detects accounts whose SimpleFIN `cost_basis` is reported per-share (e.g., Vanguard)
 * rather than as a total position basis. Voting at the account level prevents a single
 * extreme winner/loser in a total-basis account from being misclassified.
 */
function detectPerShareCostBasisAccounts(rows: HoldingBasisRow[]): Set<string> {
  const votes = new Map<string, { perShare: number; total: number }>();

  for (const r of rows) {
    if (
      r.shares <= 0 ||
      r.market_value <= 0 ||
      r.cost_basis == null ||
      r.cost_basis <= 0 ||
      Math.abs(r.shares - 1) <= 0.05
    ) {
      continue;
    }

    let vote: 'perShare' | 'total' | null = null;

    if (r.purchase_price != null && r.purchase_price > 0) {
      const totalFromPurchase = r.purchase_price * r.shares;
      if (Math.abs(r.cost_basis - totalFromPurchase) <= Math.max(1, 0.05 * totalFromPurchase)) {
        vote = 'total';
      } else if (Math.abs(r.cost_basis - r.purchase_price) <= Math.max(0.05, 0.05 * r.purchase_price)) {
        vote = 'perShare';
      }
    }

    if (vote == null) {
      const unitPrice = r.market_value / r.shares;
      const ratioToUnit = Math.max(r.cost_basis / unitPrice, unitPrice / r.cost_basis);
      const ratioToTotal = Math.max(r.cost_basis / r.market_value, r.market_value / r.cost_basis);

      if (ratioToUnit <= 4 && ratioToUnit * 2 < ratioToTotal) {
        vote = 'perShare';
      } else if (ratioToTotal <= 4 && ratioToTotal * 2 < ratioToUnit) {
        vote = 'total';
      }
    }

    if (vote != null) {
      const entry = votes.get(r.account_id) ?? { perShare: 0, total: 0 };
      if (vote === 'perShare') entry.perShare += 1;
      else entry.total += 1;
      votes.set(r.account_id, entry);
    }
  }

  const perShareAccounts = new Set<string>();
  for (const [accountId, entry] of votes) {
    if (entry.perShare > entry.total) {
      perShareAccounts.add(accountId);
    }
  }
  return perShareAccounts;
}

function resolveSpendingRange(
  period?: SpendingPeriod,
  fallbackDays = 30,
): {
  startDate: string;
  endDate?: string;
  periodDays: number;
  spendingPeriod?: SpendingPeriod;
} {
  const now = new Date();
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  if (period === 'this_month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return {
      startDate: fmt(start),
      periodDays: Math.max(1, now.getDate()),
      spendingPeriod: 'this_month',
    };
  }
  if (period === 'last_month') {
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 0);
    return {
      startDate: fmt(start),
      endDate: fmt(end),
      periodDays: end.getDate(),
      spendingPeriod: 'last_month',
    };
  }
  if (period === 'ytd') {
    const start = new Date(now.getFullYear(), 0, 1);
    const diffDays = Math.max(1, Math.round((Date.parse(fmt(now)) - Date.parse(fmt(start))) / 86_400_000) + 1);
    return {
      startDate: fmt(start),
      periodDays: diffDays,
      spendingPeriod: 'ytd',
    };
  }
  if (period === '12m') {
    return { startDate: isoDateDaysAgo(364), periodDays: 365, spendingPeriod: '12m' };
  }
  if (period === '60d') {
    return { startDate: isoDateDaysAgo(59), periodDays: 60, spendingPeriod: '60d' };
  }
  if (period === '90d') {
    return { startDate: isoDateDaysAgo(89), periodDays: 90, spendingPeriod: '90d' };
  }
  if (period === '30d') {
    return { startDate: isoDateDaysAgo(29), periodDays: 30, spendingPeriod: '30d' };
  }
  const days = Math.max(1, Math.round(fallbackDays));
  const inferredPeriod = days === 60 ? '60d' : days === 90 ? '90d' : days === 30 ? '30d' : days === 365 ? '12m' : undefined;
  // `days` days including today.
  return { startDate: isoDateDaysAgo(days - 1), periodDays: days, spendingPeriod: inferredPeriod };
}
