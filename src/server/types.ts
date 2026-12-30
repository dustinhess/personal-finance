/**
 * Shared TypeScript types for the SimpleFIN-powered Personal Finance MCP App.
 *
 * Conventions:
 * - Transaction `amount` is signed: negative (< 0) = outflow/spending,
 *   positive (> 0) = inflow/income/refund.
 * - Account balances (`currentBalance`, `availableBalance`) are stored as
 *   positive magnitudes; account `type` determines whether an account counts
 *   as an asset (`depository`, `investment`) or liability (`credit`, `loan`).
 */

// ---------------------------------------------------------------------------
// Provider & Configuration Types
// ---------------------------------------------------------------------------

export type DataMode = 'demo' | 'live';

export type ProviderKind = 'demo' | 'simplefin' | 'manual';

export type AccountType = 'depository' | 'credit' | 'investment' | 'loan' | 'other';

export type AutoSyncFrequency = 'off' | 'daily' | 'weekly';

export interface SimpleFinConfigStatus {
  connected: boolean;
  connectionCount: number;
  lastSyncedAt: string | null;
  lastErrors: string[];
  syncDaysWindow: number;
  autoSyncWeekly: boolean;
  autoSyncFrequency: AutoSyncFrequency;
  nextAutoSyncAt: string | null;
}

export interface NetWorthHistoryPoint {
  date: string; // YYYY-MM-DD
  netWorth: number;
  totalAssets: number;
  totalLiabilities: number;
}

export interface HistorySummary {
  oldestTransactionDate: string | null;
  totalStoredTransactions: number;
  oldestSnapshotDate: string | null;
  snapshotDays: number;
}

// ---------------------------------------------------------------------------
// Core Financial Entities
// ---------------------------------------------------------------------------

export interface LinkedConnection {
  itemId: string;
  provider: ProviderKind;
  label: string;
  accentColor: string;
  status: 'connected' | 'error' | 'manual';
  lastError: string | null;
  lastSyncedAt: string | null;
  accountCount: number;
  isDemo: boolean;
}

export type DuplicateOverride = 'keep' | 'hide';

export interface FinanceAccount {
  accountId: string;
  itemId: string;
  provider: ProviderKind;
  institutionName: string;
  accentColor: string;
  name: string;
  officialName: string | null;
  mask: string | null;
  type: AccountType;
  subtype: string;
  typeOverridden: boolean;
  currentBalance: number;
  availableBalance: number | null;
  creditLimit: number | null;
  currency: string;
  updatedAt: string;
  lastManualActivityAt?: string;
  latestTransactionDate?: string | null;
  isDemo: boolean;
  duplicateOverride: DuplicateOverride | null;
  duplicateOfAccountId: string | null;
  duplicateOfAccountName: string | null;
  duplicateReason: string | null;
  isExcluded: boolean;
  /** True when excluded only because SimpleFIN stopped returning the account (not a duplicate/hidden one). */
  isStale?: boolean;
  /** User-configured low-balance buffer threshold for checking/savings accounts (null = unset). */
  bufferLow: number | null;
}

export interface FinanceHolding {
  holdingId: string;
  accountId: string;
  accountName: string;
  institutionName: string;
  symbol: string;
  description: string;
  shares: number;
  marketValue: number;
  costBasis: number | null;
  purchasePrice: number | null;
  gainLoss: number | null;
  gainLossPct: number | null;
  currentPrice?: number | null;
  dayChange?: number | null;
  dayChangePct?: number | null;
  priceUpdatedAt?: string | null;
  priceSource?: 'yahoo' | 'simplefin' | null;
  currency: string;
  isDemo: boolean;
}

export interface TransactionSplit {
  splitId: string;
  category: string;
  amount: number; // positive magnitude; sign follows parent transaction
  note?: string | null;
}

export interface FinanceTransaction {
  transactionId: string;
  accountId: string;
  accountName: string;
  accountMask: string | null;
  institutionName: string;
  itemId: string;
  date: string; // YYYY-MM-DD
  name: string;
  merchantName: string;
  amount: number; // Signed: negative = spending, positive = income
  category: string;
  pending: boolean;
  paymentChannel: string;
  isDemo: boolean;
  categoryOverridden?: boolean;
  note?: string | null;
  excludeFromSpending?: boolean;
  tags?: string[];
  splits?: TransactionSplit[];
  /** Signed allocation for a category-filtered split. Keep amount/category intact for edits. */
  categoryAmount?: number;
  matchedCategory?: string;
  /** Display name set by a pattern rule; UI shows it in place of merchantName. */
  displayName?: string;
  /** True for the positive payout leg of a detected same-fund dividend reinvestment pair. */
  isDividendReinvestment?: boolean;
}

export interface MerchantCategoryRule {
  merchantKey: string;
  category: string;
  excludeFromSpending: boolean;
  updatedAt: string;
}

/** Category metadata for the transaction category manager and combobox. */
export interface ManagedCategory {
  name: string;
  color: string;
  isCustom: boolean;
  transactionCount: number;
}

// ---------------------------------------------------------------------------
// Analytics & Dashboard Summaries
// ---------------------------------------------------------------------------

export interface NetWorthSummary {
  netWorth: number;
  totalAssets: number;
  totalLiabilities: number;
  liquidCash: number;
  checkingTotal: number;
  savingsTotal: number;
  investmentsTotal: number;
  creditCardDebt: number;
  totalCreditLimit: number;
  creditUtilizationPct: number | null;
  debtWithKnownLimit: number;
  cardsMissingLimit: number;
  loansTotal: number;
  accountCount: number;
}

export interface CashFlowSummary {
  startDate: string;
  endDate: string;
  periodDays: number;
  totalIncome: number;
  totalSpending: number;
  netCashFlow: number;
  savingsRatePct: number;
  transactionCount: number;
  previousIncome?: number;
  previousSpending?: number;
  incomeChangePct?: number | null;
  spendingChangePct?: number | null;
}

export type SpendingPeriod =
  | 'this_month'
  | 'last_month'
  | '30d'
  | '60d'
  | '90d'
  | 'ytd'
  | '12m';

export type InvestmentPeriod = '30d' | '60d' | '90d' | '6m' | 'ytd' | '1y' | '3y' | '5y';

export type InvestmentHistorySource = 'market' | 'snapshots';

export interface InvestmentHistoryPoint {
  date: string; // YYYY-MM-DD
  value: number;
  changeFromStart: number;
  changeFromStartPct: number;
  benchmarkValue?: number | null;
  benchmarkChangePct?: number | null;
}

export interface DividendPayout {
  date: string;
  description: string;
  amount: number;
  accountName: string;
}

export interface DividendSummary {
  totalDividends: number;
  dividendCount: number;
  annualEstimate: number;
  recentDividends: DividendPayout[];
}

export interface HoldingPeriodReturn {
  holdingId: string;
  symbol: string;
  startDate: string | null;
  startPrice: number | null;
  endPrice: number | null;
  startValue: number | null;
  endValue: number;
  change: number | null;
  changePct: number | null;
  hasMarketHistory: boolean;
}

export interface InvestmentPerformanceResponse {
  period: InvestmentPeriod;
  periodLabel: string;
  startDate: string;
  endDate: string;
  accountId: string | null;
  source: InvestmentHistorySource;
  hasSnapshotsInPeriod: boolean;
  snapshotCountInPeriod: number;
  coveredHoldingsCount: number;
  totalHoldingsCount: number;
  startValue: number;
  endValue: number;
  change: number;
  changePct: number;
  annualizedPct: number | null;
  highValue: number;
  lowValue: number;
  maxDrawdownPct: number;
  points: InvestmentHistoryPoint[];
  holdingReturns: HoldingPeriodReturn[];
  lastHistoryUpdatedAt: string | null;
  benchmarkSymbol?: string | null;
  benchmarkChangePct?: number | null;
  dividendSummary?: DividendSummary;
}

export type InvestmentSavingsWindow = '6m' | '12m' | 'ytd';

export interface InvestmentSavingsMonthPoint {
  month: string; // YYYY-MM
  label: string; // e.g., "Nov '26"
  contributions: number;
  withdrawals: number;
  netSaved: number;
  contributionCount: number;
  withdrawalCount: number;
  transactionIds: string[];
}

export interface InvestmentSavingsAccountBreakdown {
  accountId: string;
  accountName: string;
  institutionName: string;
  contributions: number;
  withdrawals: number;
  netSaved: number;
  monthlyAverage: number;
  transactionIds: string[];
}

export interface InvestmentSavingsSummary {
  window: InvestmentSavingsWindow;
  monthsRequested: number;
  monthsMeasured: number;
  accountId: string | null;
  totalContributions: number;
  totalWithdrawals: number;
  totalNetSaved: number;
  avgMonthlyContribution: number;
  avgMonthlyNetSaved: number;
  currentMonthKey: string; // YYYY-MM
  currentMonthContributions: number;
  currentMonthWithdrawals: number;
  currentMonthNetSaved: number;
  contributionCount: number;
  withdrawalCount: number;
  allTransactionIds: string[];
  monthlyBreakdown: InvestmentSavingsMonthPoint[];
  byAccount: InvestmentSavingsAccountBreakdown[];
}

export interface CategoryBudget {
  category: string;
  monthlyLimit: number;
  spentThisMonth: number;
  remaining: number;
  pctUsed: number;
  pacingPct: number;
  overBudget: boolean;
  color: string;
  /** 'monthly' (default, month-to-date) or 'annual' (calendar year-to-date). */
  period: BudgetPeriod;
  /** Annual budgets only: the yearly limit. `monthlyLimit` is then annualLimit / 12. */
  annualLimit: number | null;
  /** Monthly budgets only: carry unspent (or overspent) amounts into the next month. */
  rollover: boolean;
  /** First month (YYYY-MM) whose leftover carries forward; null when rollover is off. */
  rolloverSince: string | null;
  /** Number of past months included in `carryIn`. */
  rolloverMonths: number;
  /** Net carry into this month from earlier months (negative after overspending). */
  carryIn: number;
  /** Limit for the current period: monthly limit + carryIn, or the annual limit. */
  periodLimit: number;
  /** Spending in the current period: month-to-date, or year-to-date for annual budgets. */
  periodSpent: number;
  /** Annual budgets only: what is left per remaining month, this month included. */
  monthlyAllowance: number | null;
  /** The 12 completed months before this one, oldest first. */
  history: BudgetHistoryMonth[];
  avgMonthlySpend: number;
  historyMonthsWithSpend: number;
}

export type BudgetPeriod = 'monthly' | 'annual';

export interface BudgetHistoryMonth {
  /** YYYY-MM */
  month: string;
  spent: number;
  /** Monthly-equivalent limit (current limit; budgets keep no limit history). */
  limit: number;
  overBudget: boolean;
}

export interface CategorySpend {
  category: string;
  amount: number;
  sharePct: number;
  count: number;
  color: string;
  previousAmount?: number;
  changeAmount?: number;
  changePct?: number | null;
}

export interface MerchantSpend {
  merchantName: string;
  category: string;
  amount: number;
  count: number;
}

export interface MonthlyCashFlowPoint {
  month: string; // YYYY-MM
  label: string; // e.g., "Oct"
  income: number;
  spending: number;
  net: number;
}

export type RecurringCadence = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'annual';

export type PriceTrend = 'up' | 'down' | 'steady';

export type BillConfidence = 'high' | 'medium' | 'low';

export interface RecurringBill {
  merchantKey: string;
  merchantName: string;
  originalMerchantName: string;
  category: string;
  averageAmount: number; // True historical monthly average of detected transactions
  expectedAmount?: number | null; // User-overridden per-cycle expected charge, if set
  latestAmount: number;
  previousAmount: number | null;
  priceTrend: PriceTrend | null;
  priceChangePct: number | null;
  cadence: RecurringCadence;
  estimatedMonthly: number; // Projected monthly cost (user override or latest rate)
  lastDate: string;
  nextExpectedDate: string;
  /** Charged on the last day of each month; next dates stay on month-end. */
  monthEnd?: boolean;
  /** For semimonthly bills: the two fixed days of the month (31 = month end). */
  semimonthlyDays?: [number, number];
  daysSinceLast: number;
  isInactive: boolean;
  occurrences: number;
  accountId?: string;
  accountName: string;
  paidFromAccountName?: string | null;
  paymentMerchantKey?: string | null;
  ruleAction?: 'corrected' | 'combined' | null;
  note?: string | null;
  isManual?: boolean;
  manualSchedule?: { anchor: string; cycle: number };
  isCombined?: boolean;
  billId?: string;
  transactionIds?: string[];
  canSplit?: boolean;
  splitSourceKey?: string | null;
  /** Detection confidence level (`high`, `medium`, or `low`). */
  confidence?: BillConfidence;
  /** Numeric detection confidence score from 0 to 100. */
  confidenceScore?: number;
  /** Short human-readable explanation of why the bill was detected or suggested. */
  confidenceReason?: string;
}

export type AlertStatus = 'unread' | 'read';
export type AlertCategory = 'price_hike' | 'budget' | 'buffer' | 'bills' | 'large_charge';

export interface FinancialAlert {
  id: string;
  severity: 'info' | 'warn' | 'danger';
  category?: AlertCategory;
  title: string;
  detail: string;
  actionTab?: DashboardTab;
  status: AlertStatus;
  readAt?: string | null;
}

// ---------------------------------------------------------------------------
// Checking/Savings Buffer & Safe-to-Pay Credit Card Calculator
// ---------------------------------------------------------------------------

export interface AccountBufferStatus {
  accountId: string;
  name: string;
  mask: string | null;
  institutionName: string;
  kind: 'checking' | 'savings';
  balance: number; // available balance, or current less any checking pending reserve
  bufferLow: number | null;
  aboveBuffer: number; // balance - (bufferLow ?? 0)
  isBelowBuffer: boolean;
}

export interface SafeToPayOutflowItem {
  id: string;
  name: string;
  date: string; // YYYY-MM-DD
  amount: number; // positive dollar magnitude
  source: 'bill' | 'transfer';
  unresolvedManual?: boolean;
  cadence: RecurringCadence;
  accountName: string;
}

export interface SafeToPayCreditCard {
  accountId: string;
  name: string;
  mask: string | null;
  balance: number;
}

export type PayFrequency = 'auto' | 'weekly' | 'biweekly' | 'bimonthly' | 'monthly';

export interface PayScheduleConfig {
  frequency: PayFrequency;
  /** Day of week (0 = Sun .. 6 = Sat) for weekly / biweekly schedules. */
  dayOfWeek: number | null;
  /** Primary day of month (1-31; 31 = last day of month) for monthly / bimonthly schedules. */
  dayOfMonth1: number | null;
  /** Secondary day of month (1-31; 31 = last day of month) for bimonthly schedules. */
  dayOfMonth2: number | null;
}

export interface SafeToPaySummary {
  asOfDate: string; // YYYY-MM-DD
  windowDays: number;
  windowEndDate: string; // YYYY-MM-DD
  windowMode: 'payday' | 'fixed';
  paySchedule: PayScheduleConfig;
  nextPaydayDate: string | null;
  estimatedPaycheckAmount: number | null;
  checkingAvailable: number;
  pendingDebitsWithoutAvailable: number;
  safeToPayIfPendingIncluded: number;
  checkingBufferTotal: number;
  upcomingCheckingOutflows: number;
  safeToPayFromChecking: number;
  projectedCheckingAfterOutflows: number;
  checkingBufferShortfall: number; // > 0 if projected checking dips below buffer
  savingsAvailable: number;
  savingsBufferTotal: number;
  savingsSurplus: number; // max(0, savingsAvailable - savingsBufferTotal)
  savingsShortfall: number; // max(0, savingsBufferTotal - savingsAvailable)
  totalCreditCardDebt: number;
  hasConfiguredBuffer: boolean;
  accountBuffers: AccountBufferStatus[];
  upcomingItems: SafeToPayOutflowItem[];
  creditCards: SafeToPayCreditCard[];
}

export interface RecurringRule {
  merchantKey: string;
  action: 'dismissed' | 'corrected' | 'split' | 'combined';
  displayName: string | null;
  category: string | null;
  cadence: RecurringCadence | null;
  amount: number | null;
  note: string | null;
  updatedAt: string;
}

export interface SplitBillPreviewGroup {
  tierKey: string;
  suggestedName: string;
  averageAmount: number;
  latestAmount: number;
  cadence: RecurringCadence;
  occurrences: number;
  lastDate: string;
  category: string;
  transactions: Array<{
    transactionId: string;
    date: string;
    amount: number;
    name: string;
    accountName: string;
  }>;
}

export interface SplitBillPreview {
  baseKey: string;
  merchantName: string;
  strategy: 'amount' | 'schedule';
  groups: SplitBillPreviewGroup[];
}

export interface OtherIncomeMonthPoint {
  month: string; // YYYY-MM
  label: string;
  otherIncome: number;
  otherCount: number;
  otherTransactionIds: string[];
  payroll: number;
  payrollCount: number;
  payrollTransactionIds: string[];
  totalIncome: number;
}

export interface OtherIncomeSource {
  merchantName: string;
  total: number;
  monthlyAverage: number;
  count: number;
  lastDate: string;
  transactionIds: string[];
}

export interface OtherIncomeTransaction {
  transactionId: string;
  date: string;
  merchantName: string;
  name: string;
  category: string;
  amount: number;
}

export interface OtherIncomeSummary {
  monthsRequested: number;
  monthsMeasured: number;
  totalAmount: number;
  monthlyAverage: number;
  transactionCount: number;
  payrollTotal: number;
  payrollMonthlyAverage: number;
  excludedPaystubCount: number;
  excludedInternalTransferCount: number;
  otherTransactionIds: string[];
  payrollTransactionIds: string[];
  monthlyBreakdown: OtherIncomeMonthPoint[];
  sources: OtherIncomeSource[];
  payrollSources: OtherIncomeSource[];
  recentInflows: OtherIncomeTransaction[];
}

export type DashboardTab =
  | 'overview'
  | 'investments'
  | 'transactions'
  | 'spending'
  | 'income'
  | 'subscriptions'
  | 'alerts'
  | 'reports'
  | 'connections';

/** Top navigation tabs rendered in the draggable tab bar (SimpleFIN lives in the header CTA). */
export type NavTab = Exclude<DashboardTab, 'connections'>;

export interface DashboardPayload {
  currencyWarning?: string | null;
  mode: DataMode;
  asOf: string;
  periodDays: number;
  spendingPeriod?: SpendingPeriod;
  initialTab?: DashboardTab;
  tabOrder?: NavTab[];
  /** True once someone has arranged the tabs, so the order is a choice rather than the default. */
  tabOrderSaved?: boolean;
  /** Remembered UI selections keyed by panel/control (see src/ui/uiPrefs.ts). */
  uiPrefs?: Record<string, unknown>;
  selectedAccountId?: string | null;
  summary: NetWorthSummary;
  cashFlow: CashFlowSummary;
  householdCashFlow: CashFlowSummary;
  accounts: FinanceAccount[];
  allAccounts: FinanceAccount[];
  duplicateAccountCount: number;
  holdings: FinanceHolding[];
  connections: LinkedConnection[];
  recentTransactions: FinanceTransaction[];
  allCategories?: string[];
  availableCategories?: string[];
  availableTags?: string[];
  managedCategories?: ManagedCategory[];
  spendingAccountId?: string | null;
  spendingStartDate?: string | null;
  spendingEndDate?: string | null;
  categories: CategorySpend[];
  topMerchants: MerchantSpend[];
  monthlyTrend: MonthlyCashFlowPoint[];
  otherIncome?: OtherIncomeSummary;
  investmentSavings?: InvestmentSavingsSummary;
  budgets: CategoryBudget[];
  merchantCategoryRules: MerchantCategoryRule[];
  alerts: FinancialAlert[];
  safeToPay: SafeToPaySummary;
  recurringBills: RecurringBill[];
  /** Lower-confidence candidates surfaced for user review (Confirm / Dismiss). */
  suggestedBills?: RecurringBill[];
  recurringDecisions: RecurringRule[];
  netWorthHistory: NetWorthHistoryPoint[];
  historyStats: HistorySummary;
  simplefin: SimpleFinConfigStatus;
}
