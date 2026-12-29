/**
 * Bills & Recurring Charges tab.
 *
 * Displays auto-detected and user-corrected recurring bills/subscriptions,
 * allows removing false positives or editing name/category/cadence/amount,
 * and shows the persistent decision history applied to future transactions.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  History,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Split,
  Trash2,
  X,
} from 'lucide-react';
import { CadenceBadge, PriceTrendBadge } from './PriceTrendBadge.js';
import { CategoryCombobox } from './CategoryCombobox.js';
import { readReport } from '../readReport.js';
import type { MonthlyReport } from '../../server/reports.js';
import type {
  DashboardPayload,
  RecurringBill,
  RecurringCadence,
  RecurringRule,
  SplitBillPreview,
} from '../../server/types.js';
import { isBool, isFutureIsoDateOrEmpty, isString, oneOf, sortState, usePersistedState, type UiPrefValidator } from '../uiPrefs.js';

type BillSortField =
  | 'merchant'
  | 'category'
  | 'cadence'
  | 'date'
  | 'averageAmount'
  | 'trend'
  | 'estimatedMonthly';

type RuleSortField = 'merchant' | 'decision' | 'details' | 'updatedAt';
type SortDir = 'asc' | 'desc';

const CADENCE_FILTER_OPTIONS: ReadonlyArray<readonly [RecurringCadence, string]> = [
  ['weekly', 'Weekly'],
  ['biweekly', 'Biweekly'],
  ['semimonthly', 'Twice a month'],
  ['monthly', 'Monthly'],
  ['annual', 'Yearly'],
];
const isCadenceFilter = oneOf(['all', 'weekly', 'biweekly', 'semimonthly', 'monthly', 'annual'] as const);

const CADENCE_RANK: Record<RecurringCadence, number> = {
  weekly: 1,
  biweekly: 2,
  semimonthly: 3,
  monthly: 4,
  annual: 5,
};

interface SubscriptionsTabProps {
  data: DashboardPayload;
  busy: boolean;
  onCallTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onDashboardUpdate: (dashboard: DashboardPayload) => void;
  onNotify: (kind: 'info' | 'warn' | 'error', text: string) => void;
  onSelectBill: (bill: RecurringBill) => void;
  onSelectRule: (rule: RecurringRule) => void;
  pendingSplitKey?: string | null;
  onConsumePendingSplitKey?: () => void;
}

const fmtMoney = (value: number): string => {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${safe < 0 ? '-' : ''}$${abs}`;
};

const fmtIsoDate = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : iso;
};

/** Formats a Date as local YYYY-MM-DD (avoids UTC evening rollover). */
const localIsoDate = (d: Date = new Date()): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const localMonthKey = (d: Date = new Date()): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

const isMonthOrEmpty: UiPrefValidator<string> = (v): v is string =>
  typeof v === 'string' && (v === '' || /^\d{4}-(0[1-9]|1[0-2])$/.test(v));

const subChangeMonthOptions = (count = 24): Array<{ value: string; label: string }> => {
  const now = new Date();
  const out: Array<{ value: string; label: string }> = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push({
      value: localMonthKey(d),
      label: d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
    });
  }
  return out;
};

const addLocalDays = (days: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localIsoDate(d);
};

const fmtShortIsoDate = (iso: string): string => {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

const CATEGORY_OPTIONS = [
  'Subscriptions',
  'Utilities',
  'Housing',
  'Loan Payment',
  'Rent & Mortgage',
  'Insurance',
  'Telecom',
  'Health & Fitness',
  'Entertainment',
  'Software & Cloud',
  'Other',
];

export const SubscriptionsTab: React.FC<SubscriptionsTabProps> = ({
  data,
  busy,
  onCallTool,
  onDashboardUpdate,
  onNotify,
  onSelectBill,
  onSelectRule,
  pendingSplitKey,
  onConsumePendingSplitKey,
}) => {
  const [working, setWorking] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editCategory, setEditCategory] = useState('Subscriptions');
  const [editCadence, setEditCadence] = useState<RecurringCadence>('monthly');
  const [editAmount, setEditAmount] = useState('');
  const [editNote, setEditNote] = useState('');

  // Inline removal confirmation + optional note state
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [removeNote, setRemoveNote] = useState('');

  // Inline split-bundled-bill preview & draft state
  const [splittingKey, setSplittingKey] = useState<string | null>(null);
  const [splitLoading, setSplitLoading] = useState(false);
  const [splitPreview, setSplitPreview] = useState<SplitBillPreview | null>(null);
  const [splitDrafts, setSplitDrafts] = useState<
    Array<{
      tierKey: string;
      displayName: string;
      category: string;
      cadence: RecurringCadence;
    }>
  >([]);

  const categoryOptions = useMemo(() => {
    if (data.availableCategories && data.availableCategories.length > 0) {
      return data.availableCategories;
    }
    return CATEGORY_OPTIONS;
  }, [data.availableCategories]);

  // Table sort state (active & inactive subscription tables + decision history table)
  const [billSort, setBillSort] = usePersistedState<{ field: BillSortField; dir: SortDir }>(
    'subscriptions.billSort',
    { field: 'estimatedMonthly', dir: 'desc' },
    sortState<BillSortField>([
      'merchant',
      'category',
      'cadence',
      'date',
      'averageAmount',
      'trend',
      'estimatedMonthly',
    ]),
  );
  const [ruleSort, setRuleSort] = usePersistedState<{ field: RuleSortField; dir: SortDir }>(
    'subscriptions.ruleSort',
    { field: 'updatedAt', dir: 'desc' },
    sortState<RuleSortField>(['merchant', 'decision', 'details', 'updatedAt']),
  );

  // Upcoming bills horizon filter ('14d', '30d', or custom 'before' date)
  const [upcomingMode, setUpcomingMode] = usePersistedState<'14d' | '30d' | 'before'>(
    'subscriptions.upcomingMode',
    '30d',
    oneOf(['14d', '30d', 'before'] as const),
  );
  const [upcomingBeforeDate, setUpcomingBeforeDate] = usePersistedState<string>(
    'subscriptions.upcomingBeforeDate',
    '',
    isFutureIsoDateOrEmpty,
  );
  const [billSearch, setBillSearch] = useState<string>('');
  const [billCategoryFilter, setBillCategoryFilter] = usePersistedState<string>(
    'subscriptions.categoryFilter',
    'all',
    isString,
  );
  const [billCadenceFilter, setBillCadenceFilter] = usePersistedState<'all' | RecurringCadence>(
    'subscriptions.cadenceFilter',
    'all',
    isCadenceFilter,
  );
  // Collapsible states for large Bills tab cards
  const [upcomingCollapsed, setUpcomingCollapsed] = usePersistedState<boolean>(
    'subscriptions.upcomingCollapsed',
    false,
    isBool,
  );
  const [recurringCollapsed, setRecurringCollapsed] = usePersistedState<boolean>(
    'subscriptions.recurringCollapsed',
    false,
    isBool,
  );
  const [suggestedCollapsed, setSuggestedCollapsed] = usePersistedState<boolean>(
    'subscriptions.suggestedCollapsed',
    false,
    isBool,
  );
  const [inactiveCollapsed, setInactiveCollapsed] = usePersistedState<boolean>(
    'subscriptions.inactiveCollapsed',
    false,
    isBool,
  );
  const [subChangesCollapsed, setSubChangesCollapsed] = usePersistedState<boolean>(
    'subscriptions.changesCollapsed',
    false,
    isBool,
  );
  // Collapsible state for Decision History & Saved Rules section
  const [decisionHistoryCollapsed, setDecisionHistoryCollapsed] = usePersistedState<boolean>(
    'subscriptions.decisionHistoryCollapsed',
    false,
    isBool,
  );
  // Subscription changes (new this month) state
  const [subChangesMonth, setSubChangesMonth] = usePersistedState<string>(
    'subscriptions.changesMonth',
    '',
    isMonthOrEmpty,
  );
  const effectiveSubChangesMonth = subChangesMonth || localMonthKey();
  const subChangesMonths = useMemo(() => subChangeMonthOptions(24), []);
  const [subChangesReport, setSubChangesReport] = useState<
    Pick<MonthlyReport, 'month' | 'label' | 'newSubscriptions'> | null
  >(null);
  const [subChangesLoading, setSubChangesLoading] = useState(false);
  const [subChangesError, setSubChangesError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSubChangesReport(null);
    setSubChangesLoading(true);
    setSubChangesError(null);
    readReport(onCallTool, { kind: 'monthly', month: effectiveSubChangesMonth, expectedMode: data.mode }, () => cancelled)
      .then(report => {
        if (!cancelled && report.kind === 'monthly') setSubChangesReport(report);
      })
      .catch((err) => {
        if (cancelled) return;
        setSubChangesError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setSubChangesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveSubChangesMonth, data.mode, data.asOf, data.recurringBills, onCallTool]);
  const matchesCadence = (b: RecurringBill) =>
    billCadenceFilter === 'all' || b.cadence === billCadenceFilter;

  // Manual bill form state
  const checkingAccounts = useMemo(
    () => data.accounts.filter((a) => a.type === 'depository' && a.subtype === 'checking'),
    [data.accounts],
  );
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualName, setManualName] = useState('');
  const [manualCategory, setManualCategory] = useState('Subscriptions');
  const [manualCadence, setManualCadence] = useState<RecurringCadence>('monthly');
  const [manualAmount, setManualAmount] = useState('');
  const [manualDueDate, setManualDueDate] = useState(() => localIsoDate());
  const [manualAccountName, setManualAccountName] = useState(() => checkingAccounts[0]?.name || 'Manual');
  const [manualNote, setManualNote] = useState('');

  // Combine transactions into bill state
  const [showCombineForm, setShowCombineForm] = useState(false);
  const [combineSearch, setCombineSearch] = useState('');
  const [combineSelectedIds, setCombineSelectedIds] = useState<Set<string>>(() => new Set());
  const [combineTargetKey, setCombineTargetKey] = useState<string>('');
  const [combineName, setCombineName] = useState('');
  const [combineCategory, setCombineCategory] = useState('Loan Payment');
  const [combineCadence, setCombineCadence] = useState<RecurringCadence>('semimonthly');
  const [combineAmount, setCombineAmount] = useState('');
  const [combineNote, setCombineNote] = useState('');
  const [combineIncludeFuture, setCombineIncludeFuture] = useState(true);
  const [combineUpdateCats, setCombineUpdateCats] = useState(true);

  // Reset search/category when switching Demo <-> Live, but not on mount (keeps remembered filter).
  const prevModeRef = useRef(data.mode);
  useEffect(() => {
    if (prevModeRef.current === data.mode) return;
    prevModeRef.current = data.mode;
    setBillSearch('');
    setBillCategoryFilter('all');
  }, [data.mode]);

  useEffect(() => {
    if (
      manualAccountName !== 'Manual' &&
      !checkingAccounts.some((a) => a.name === manualAccountName)
    ) {
      setManualAccountName(checkingAccounts[0]?.name || 'Manual');
    }
  }, [data.mode, checkingAccounts, manualAccountName]);

  // Clear inline edit/remove/split drafts when switching between Demo and Live partitions.
  const [confirmingResetAll, setConfirmingResetAll] = useState(false);
  useEffect(() => {
    setEditingKey(null);
    setRemovingKey(null);
    setRemoveNote('');
    setSplittingKey(null);
    setSplitPreview(null);
    setSplitDrafts([]);
    setConfirmingResetAll(false);
  }, [data.mode]);

  const disabled = busy || working;
  const bills = data.recurringBills;
  const activeBills = bills.filter((b) => !b.isInactive);
  useEffect(() => {
    if (
      billCategoryFilter !== 'all' &&
      !activeBills.some((b) => b.category === billCategoryFilter)
    ) {
      setBillCategoryFilter('all');
    }
  }, [activeBills, billCategoryFilter]);
  const inactiveBills = bills.filter((b) => b.isInactive);
  const decisions = data.recurringDecisions ?? [];
  const totalMonthly = activeBills.reduce((sum, b) => sum + b.estimatedMonthly, 0);
  const totalAnnual = totalMonthly * 12;

  const toggleBillSort = (field: BillSortField) => {
    setBillSort((prev) => {
      if (prev.field === field) {
        return { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
      }
      const defaultDesc =
        field === 'averageAmount' || field === 'estimatedMonthly' || field === 'trend';
      return { field, dir: defaultDesc ? 'desc' : 'asc' };
    });
  };

  const toggleRuleSort = (field: RuleSortField) => {
    setRuleSort((prev) => {
      if (prev.field === field) {
        return { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
      }
      return { field, dir: field === 'updatedAt' ? 'desc' : 'asc' };
    });
  };

  const sortBills = (list: RecurringBill[], inactiveSection: boolean): RecurringBill[] => {
    const mult = billSort.dir === 'asc' ? 1 : -1;
    const safeNum = (v: number) => (Number.isFinite(v) ? v : 0);
    return [...list].sort((a, b) => {
      let cmp = 0;
      switch (billSort.field) {
        case 'merchant':
          cmp = a.merchantName.localeCompare(b.merchantName) * mult;
          break;
        case 'category':
          cmp = a.category.localeCompare(b.category) * mult;
          break;
        case 'cadence':
          cmp = ((CADENCE_RANK[a.cadence] ?? 9) - (CADENCE_RANK[b.cadence] ?? 9)) * mult;
          break;
        case 'date': {
          const da = inactiveSection ? a.lastDate : a.nextExpectedDate;
          const db = inactiveSection ? b.lastDate : b.nextExpectedDate;
          cmp = da.localeCompare(db) * mult;
          break;
        }
        case 'averageAmount':
          cmp = (safeNum(a.averageAmount) - safeNum(b.averageAmount)) * mult;
          break;
        case 'trend': {
          // Keep 1-cycle items (null/non-finite trend) at the bottom regardless of sort direction.
          const aHas = a.priceChangePct !== null && Number.isFinite(a.priceChangePct);
          const bHas = b.priceChangePct !== null && Number.isFinite(b.priceChangePct);
          if (!aHas && !bHas) cmp = 0;
          else if (!aHas) return 1;
          else if (!bHas) return -1;
          else cmp = ((a.priceChangePct as number) - (b.priceChangePct as number)) * mult;
          break;
        }
        case 'estimatedMonthly':
        default:
          cmp = (safeNum(a.estimatedMonthly) - safeNum(b.estimatedMonthly)) * mult;
          break;
      }
      if (cmp !== 0) return cmp;
      return a.merchantName.localeCompare(b.merchantName) || a.merchantKey.localeCompare(b.merchantKey);
    });
  };

  const formatRuleDetails = (rule: RecurringRule): string => {
    if (rule.action === 'dismissed') {
      return rule.note || 'Excluded from current and future bill detections';
    }
    if (rule.action === 'split') {
      return rule.note || 'Split into separate recurring bills (applied to current & future syncs)';
    }
    const base = [
      rule.displayName ? `Name: ${rule.displayName}` : null,
      rule.category ? `Category: ${rule.category}` : null,
      rule.cadence ? `Cadence: ${rule.cadence === 'semimonthly' ? 'Twice a month' : rule.cadence}` : null,
      rule.amount != null ? `Amount: ${fmtMoney(rule.amount)}` : null,
      rule.note ? `Note: ${rule.note}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return base || (rule.action === 'combined' ? 'Combined transactions into one bill' : '');
  };

  const sortedDecisions = useMemo(() => {
    const mult = ruleSort.dir === 'asc' ? 1 : -1;
    return [...decisions].sort((a, b) => {
      let cmp = 0;
      switch (ruleSort.field) {
        case 'merchant':
          cmp = (a.displayName || a.merchantKey).localeCompare(b.displayName || b.merchantKey) * mult;
          break;
        case 'decision':
          cmp = a.action.localeCompare(b.action) * mult;
          break;
        case 'details':
          cmp = formatRuleDetails(a).localeCompare(formatRuleDetails(b)) * mult;
          break;
        case 'updatedAt':
        default:
          cmp = a.updatedAt.localeCompare(b.updatedAt) * mult;
          break;
      }
      if (cmp !== 0) return cmp;
      return (
        (a.displayName || a.merchantKey).localeCompare(b.displayName || b.merchantKey) ||
        a.merchantKey.localeCompare(b.merchantKey)
      );
    });
  }, [decisions, ruleSort]);

  const renderSortIcon = (active: boolean, dir: SortDir) => {
    if (!active) return <ArrowUpDown size={11} style={{ opacity: 0.4 }} />;
    return dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />;
  };

  const startEdit = (bill: RecurringBill) => {
    setRemovingKey(null);
    setSplittingKey(null);
    setSplitPreview(null);
    setEditingKey(bill.merchantKey);
    setEditName(bill.merchantName);
    setEditCategory(bill.category || 'Subscriptions');
    setEditCadence(bill.cadence);
    const currentCycleAmt = bill.expectedAmount ?? bill.latestAmount;
    setEditAmount(currentCycleAmt > 0 ? currentCycleAmt.toFixed(2) : '');
    setEditNote(bill.note ?? '');
  };

  const startRemove = (bill: RecurringBill) => {
    setEditingKey(null);
    setSplittingKey(null);
    setSplitPreview(null);
    setRemovingKey(bill.merchantKey);
    setRemoveNote(bill.note ?? '');
  };

  const cancelSplit = () => {
    setSplittingKey(null);
    setSplitPreview(null);
    setSplitDrafts([]);
  };

  const startSplit = async (bill: RecurringBill) => {
    setEditingKey(null);
    setRemovingKey(null);
    setSplittingKey(bill.merchantKey);
    setSplitLoading(true);
    setSplitPreview(null);
    try {
      const res = await onCallTool('app_preview_split_bill', {
        merchantKey: bill.merchantKey,
      });
      const preview = res.preview as SplitBillPreview | undefined;
      if (!preview || preview.groups.length < 2) {
        onNotify('warn', `Could not find 2+ distinct payment groups to split for "${bill.merchantName}".`);
        setSplittingKey(null);
        return;
      }
      setSplitPreview(preview);
      setSplitDrafts(
        preview.groups.map((g) => ({
          tierKey: g.tierKey,
          displayName: g.suggestedName,
          category: g.category || bill.category || 'Loan Payment',
          cadence: g.cadence,
        })),
      );
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to preview bill split.');
      setSplittingKey(null);
    } finally {
      setSplitLoading(false);
    }
  };

  const confirmSplit = async (bill: RecurringBill) => {
    if (!splitPreview || splitDrafts.length < 2) return;
    setWorking(true);
    try {
      const res = await onCallTool('app_split_bill', {
        merchantKey: bill.merchantKey,
        displayName: bill.merchantName,
        groups: splitDrafts.map((d) => ({
          tierKey: d.tierKey,
          displayName: d.displayName.trim() || null,
          category: d.category.trim() || null,
          cadence: d.cadence,
        })),
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      cancelSplit();
      onNotify('info', `Split "${bill.merchantName}" into ${splitDrafts.length} separate recurring bills.`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to split bill.');
    } finally {
      setWorking(false);
    }
  };

  useEffect(() => {
    if (!pendingSplitKey) return;
    const targetBill = bills.find((b) => b.merchantKey === pendingSplitKey);
    onConsumePendingSplitKey?.();
    if (targetBill && targetBill.canSplit && !targetBill.isManual) {
      void startSplit(targetBill);
    }
  }, [pendingSplitKey, bills]);

  const cancelRemove = () => {
    setRemovingKey(null);
    setRemoveNote('');
  };

  const cancelEdit = () => {
    setEditingKey(null);
  };

  const saveEdit = async (bill: RecurringBill) => {
    const rawAmount = editAmount.trim();
    const cleanedAmount = rawAmount.replace(/[$,\s]/g, '');
    const parsedAmount = rawAmount ? (cleanedAmount ? Number(cleanedAmount) : NaN) : null;
    if (parsedAmount !== null && (!Number.isFinite(parsedAmount) || parsedAmount <= 0)) {
      onNotify('warn', 'Enter a positive dollar amount or leave it blank.');
      return;
    }

    const nextDisplayName = editName.trim() || bill.originalMerchantName;
    setWorking(true);
    try {
      const res = await onCallTool('app_set_recurring_rule', {
        merchantKey: bill.merchantKey,
        action: bill.ruleAction === 'combined' ? 'combined' : 'corrected',
        displayName: nextDisplayName,
        category: editCategory,
        cadence: editCadence,
        amount: parsedAmount,
        note: editNote.trim() || null,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      setEditingKey(null);
      onNotify('info', `Saved bill correction for "${nextDisplayName}".`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to save bill correction.');
    } finally {
      setWorking(false);
    }
  };

  const dismissBill = async (bill: RecurringBill, noteText: string) => {
    setWorking(true);
    try {
      const res =
        bill.isManual && bill.billId
          ? await onCallTool('app_delete_manual_bill', {
              billId: bill.billId,
              periodDays: data.periodDays,
            })
          : await onCallTool('app_set_recurring_rule', {
              merchantKey: bill.merchantKey,
              action: 'dismissed',
              displayName: bill.merchantName,
              note: noteText.trim() || null,
              periodDays: data.periodDays,
            });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      if (editingKey === bill.merchantKey) setEditingKey(null);
      setRemovingKey(null);
      setRemoveNote('');
      onNotify(
        'info',
        bill.isManual && bill.billId
          ? `Removed manual bill "${bill.merchantName}".`
          : `Removed "${bill.merchantName}". Future transactions from this merchant will stay excluded.`,
      );
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to remove bill.');
    } finally {
      setWorking(false);
    }
  };

  const deleteRule = async (merchantKey: string, label: string) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_delete_recurring_rule', {
        merchantKey,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      onNotify('info', `Restored "${label}" to automatic bill detection.`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to remove decision.');
    } finally {
      setWorking(false);
    }
  };

  const resetAllRules = async () => {
    setWorking(true);
    try {
      const res = await onCallTool('app_reset_bill_decisions', {
        includeManual: false,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      setConfirmingResetAll(false);
      const count = Number(res.deletedRules ?? decisions.length);
      onNotify('info', `Reset ${count} saved bill decision(s) to automatic detection.`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to reset bill decisions.');
    } finally {
      setWorking(false);
    }
  };

  const confirmSuggestedBill = async (bill: RecurringBill) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_set_recurring_rule', {
        merchantKey: bill.merchantKey,
        action: 'corrected',
        displayName: bill.merchantName,
        category: bill.category,
        cadence: bill.cadence,
        amount: bill.latestAmount,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      onNotify('info', `Confirmed "${bill.merchantName}" as a ${bill.cadence} bill.`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to confirm suggested bill.');
    } finally {
      setWorking(false);
    }
  };

  const dismissSuggestedBill = async (bill: RecurringBill) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_set_recurring_rule', {
        merchantKey: bill.merchantKey,
        action: 'dismissed',
        displayName: bill.merchantName,
        note: 'Dismissed suggested bill',
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      onNotify('info', `Dismissed suggested bill "${bill.merchantName}".`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to dismiss suggested bill.');
    } finally {
      setWorking(false);
    }
  };

  const renderBillsTable = (list: RecurringBill[], inactiveSection: boolean) => {
    const sortedList = sortBills(list, inactiveSection);
    const sortHeader = (
      field: BillSortField,
      label: string,
      alignRight = false,
      title?: string,
    ) => {
      const isActive = billSort.field === field;
      return (
        <th style={alignRight ? { textAlign: 'right' } : undefined} title={title}>
          <button
            type="button"
            className={`pf-sort-btn ${alignRight ? 'pf-sort-btn-right' : ''} ${isActive ? 'active' : ''}`}
            onClick={() => toggleBillSort(field)}
          >
            <span>{label}</span>
            {renderSortIcon(isActive, billSort.dir)}
          </button>
        </th>
      );
    };

    return (
    <div className="pf-table-wrap">
      <table className="pf-table pf-stack pf-stack-sort">
        <thead>
          <tr>
            {sortHeader('merchant', 'Product / Vendor')}
            {sortHeader('category', 'Category')}
            {sortHeader('cadence', 'Frequency')}
            {sortHeader('date', inactiveSection ? 'Last Charged' : 'Next Est.')}
            {sortHeader(
              'averageAmount',
              'Monthly Avg',
              true,
              'True historical monthly average across all detected transactions',
            )}
            {sortHeader('trend', 'Trend', true)}
            {sortHeader(
              'estimatedMonthly',
              'Estimated Cost',
              true,
              'Sort by projected monthly cost',
            )}
            <th style={{ textAlign: 'right' }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {sortedList.map((bill) => {
            const isEditing = editingKey === bill.merchantKey;
            const isRemoving = removingKey === bill.merchantKey;
            const isSplitting = splittingKey === bill.merchantKey;
            return (
              <React.Fragment key={bill.merchantKey}>
                <tr
                  className="pf-table-row-clickable"
                  style={inactiveSection ? { opacity: 0.8 } : undefined}
                  onClick={() => onSelectBill(bill)}
                  title="Click to inspect bill details and charge history"
                >
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <span>{bill.merchantName}</span>
                      {inactiveSection && (
                        <span className="pf-badge pf-badge-demo">Inactive</span>
                      )}
                      {bill.ruleAction === 'corrected' && (
                        <span className="pf-badge pf-badge-live">Edited</span>
                      )}
                      {bill.ruleAction === 'combined' && (
                        <span className="pf-badge pf-badge-indigo">Combined</span>
                      )}
                      {!bill.isManual && !bill.ruleAction && bill.confidence === 'medium' && (
                        <span
                          className="pf-badge pf-badge-neutral"
                          title={bill.confidenceReason ?? 'Moderate detection confidence'}
                        >
                          Likely
                        </span>
                      )}
                    </div>
                    <div
                      style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}
                      title={bill.confidenceReason}
                    >
                      {bill.occurrences} charge(s)
                      {!inactiveSection && ` · Last ${bill.lastDate}`}
                      {bill.note ? ` · ${bill.note}` : ''}
                    </div>
                  </td>
                  <td>
                    <span className="pf-badge pf-badge-neutral">{bill.category}</span>
                  </td>
                  <td>
                    <CadenceBadge cadence={bill.cadence} />
                  </td>
                  <td>
                    {inactiveSection ? (
                      <span style={{ color: 'var(--pf-text-muted)' }}>
                        {bill.lastDate} ({bill.daysSinceLast}d ago)
                      </span>
                    ) : (
                      bill.nextExpectedDate
                    )}
                  </td>
                  <td
                    className="pf-amount"
                    style={{ textAlign: 'right', fontWeight: 600 }}
                    title={
                      bill.cadence === 'annual'
                        ? 'Charged annually — not a monthly bill'
                        : bill.occurrences > 0
                          ? `True monthly average across ${bill.occurrences} detected transaction(s)`
                          : 'No detected transactions yet'
                    }
                  >
                    {bill.cadence === 'annual'
                      ? '—'
                      : bill.occurrences > 0
                        ? fmtMoney(bill.averageAmount)
                        : '—'}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <PriceTrendBadge bill={bill} />
                  </td>
                  <td
                    className="pf-amount"
                    style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}
                  >
                    {bill.cadence === 'annual' && (
                      <div>{fmtMoney(bill.expectedAmount ?? bill.latestAmount)}/yr</div>
                    )}
                    <div
                      className={bill.cadence === 'annual' ? 'pf-kpi-sub' : undefined}
                      title={bill.cadence === 'annual' ? 'Monthly equivalent of the annual charge' : undefined}
                    >
                      {fmtMoney(bill.estimatedMonthly)}/mo
                    </div>
                  </td>
                  <td
                    style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      {bill.canSplit && !bill.isManual && (
                        <button
                          className="pf-btn pf-btn-sm"
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isSplitting) cancelSplit();
                            else void startSplit(bill);
                          }}
                          title="Split bundled payments into separate recurring bills"
                        >
                          {isSplitting ? <X size={12} /> : <Split size={12} />}
                          {isSplitting ? 'Cancel' : 'Split'}
                        </button>
                      )}
                      <button
                        className="pf-btn pf-btn-sm"
                        disabled={disabled}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isEditing) cancelEdit();
                          else startEdit(bill);
                        }}
                        title="Edit bill details"
                      >
                        {isEditing ? <X size={12} /> : <Pencil size={12} />}
                        {isEditing ? 'Cancel' : 'Edit'}
                      </button>
                      <button
                        className="pf-btn pf-btn-sm pf-btn-danger"
                        disabled={disabled}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isRemoving) cancelRemove();
                          else startRemove(bill);
                        }}
                        title="Remove and exclude from future detections"
                      >
                        {isRemoving ? <X size={12} /> : <Trash2 size={12} />}
                        {isRemoving ? 'Cancel' : 'Remove'}
                      </button>
                    </div>
                  </td>
                </tr>
                {isSplitting && (
                  <tr>
                    <td
                      colSpan={8}
                      style={{ background: 'var(--pf-surface-alt)', padding: 12 }}
                    >
                      {splitLoading || !splitPreview ? (
                        <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
                          Analyzing bundled transactions for {bill.merchantName}...
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
                            Detected <strong>{splitPreview.groups.length}</strong> separate payment
                            series (grouped{' '}
                            {splitPreview.strategy === 'amount'
                              ? 'by payment amount'
                              : 'by billing schedule'}
                            ). Name each bill below—future synced transactions will stay separated
                            automatically.
                          </div>
                          {splitPreview.groups.map((grp, idx) => {
                            const draft = splitDrafts[idx];
                            if (!draft) return null;
                            return (
                              <div
                                key={grp.tierKey}
                                style={{
                                  border: '1px solid var(--pf-border)',
                                  borderRadius: 8,
                                  padding: 10,
                                  background: 'var(--pf-surface)',
                                }}
                              >
                                <div
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    marginBottom: 8,
                                    fontSize: 12,
                                  }}
                                >
                                  <span>
                                    <strong>{fmtMoney(grp.averageAmount)}</strong> ·{' '}
                                    {grp.occurrences} charge(s) · Last {grp.lastDate}
                                  </span>
                                  <span style={{ color: 'var(--pf-text-subtle)', fontSize: 11 }}>
                                    {grp.transactions
                                      .slice(-3)
                                      .map((t) => `${t.date} (${fmtMoney(Math.abs(t.amount))})`)
                                      .join(', ')}
                                  </span>
                                </div>
                                <div className="pf-form-grid">
                                  <div className="pf-field">
                                    <label>Bill Name</label>
                                    <input
                                      className="pf-input"
                                      value={draft.displayName}
                                      onChange={(e) =>
                                        setSplitDrafts((prev) =>
                                          prev.map((row, i) =>
                                            i === idx ? { ...row, displayName: e.target.value } : row,
                                          ),
                                        )
                                      }
                                    />
                                  </div>
                                  <div className="pf-field">
                                    <label>Category</label>
                                    <CategoryCombobox
                                      value={draft.category}
                                      onChange={(next) =>
                                        setSplitDrafts((prev) =>
                                          prev.map((row, i) =>
                                            i === idx ? { ...row, category: next } : row,
                                          ),
                                        )
                                      }
                                      options={categoryOptions}
                                      managedCategories={data.managedCategories}
                                    />
                                  </div>
                                  <div className="pf-field">
                                    <label>Cadence</label>
                                    <select
                                      className="pf-select"
                                      value={draft.cadence}
                                      onChange={(e) =>
                                        setSplitDrafts((prev) =>
                                          prev.map((row, i) =>
                                            i === idx
                                              ? {
                                                  ...row,
                                                  cadence: e.target.value as RecurringCadence,
                                                }
                                              : row,
                                          ),
                                        )
                                      }
                                    >
                                      <option value="weekly">Weekly</option>
                                      <option value="biweekly">Biweekly</option>
                                      <option value="semimonthly">Twice a month</option>
                                      <option value="monthly">Monthly</option>
                                      <option value="annual">Annual</option>
                                    </select>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              className="pf-btn pf-btn-sm pf-btn-primary"
                              disabled={disabled}
                              onClick={() => void confirmSplit(bill)}
                            >
                              <Check size={12} /> Confirm Split ({splitPreview.groups.length} Bills)
                            </button>
                            <button
                              className="pf-btn pf-btn-sm"
                              disabled={disabled}
                              onClick={cancelSplit}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                  </tr>
                )}
                {isRemoving && (
                  <tr>
                    <td
                      colSpan={8}
                      style={{ background: 'var(--pf-surface-alt)', padding: 12 }}
                    >
                      <div className="pf-field">
                        <label>Removal Note (Optional)</label>
                        <input
                          className="pf-input"
                          placeholder="e.g., One-off purchase, canceled subscription, or reimbursed by work"
                          value={removeNote}
                          onChange={(e) => setRemoveNote(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !disabled) {
                              e.preventDefault();
                              void dismissBill(bill, removeNote);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelRemove();
                            }
                          }}
                          autoFocus
                        />
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                        <button
                          className="pf-btn pf-btn-sm pf-btn-danger"
                          disabled={disabled}
                          onClick={() => dismissBill(bill, removeNote)}
                        >
                          <Trash2 size={12} /> Confirm Remove
                        </button>
                        <button
                          className="pf-btn pf-btn-sm"
                          disabled={disabled}
                          onClick={cancelRemove}
                        >
                          Cancel
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
                {isEditing && (
                  <tr>
                    <td
                      colSpan={8}
                      style={{ background: 'var(--pf-surface-alt)', padding: 12 }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelEdit();
                        } else if (
                          e.key === 'Enter' &&
                          !disabled &&
                          (e.target as HTMLElement)?.tagName === 'INPUT'
                        ) {
                          e.preventDefault();
                          void saveEdit(bill);
                        }
                      }}
                    >
                      <div className="pf-form-grid">
                        <div className="pf-field">
                          <label>Bill Name</label>
                          <input
                            className="pf-input"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                          />
                        </div>
                        <div className="pf-field">
                          <label>Category</label>
                          <CategoryCombobox
                            value={editCategory}
                            onChange={setEditCategory}
                            options={categoryOptions}
                            managedCategories={data.managedCategories}
                          />
                        </div>
                        <div className="pf-field">
                          <label>Cadence</label>
                          <select
                            className="pf-select"
                            value={editCadence}
                            onChange={(e) => setEditCadence(e.target.value as RecurringCadence)}
                          >
                            <option value="weekly">Weekly</option>
                            <option value="biweekly">Biweekly</option>
                            <option value="semimonthly">Twice a month</option>
                            <option value="monthly">Monthly</option>
                            <option value="annual">Annual</option>
                          </select>
                        </div>
                        <div className="pf-field">
                          <label>Expected Charge ($)</label>
                          <input
                            className="pf-input"
                            type="number"
                            step="0.01"
                            min="0.01"
                            value={editAmount}
                            onChange={(e) => setEditAmount(e.target.value)}
                          />
                        </div>
                        <div className="pf-field" style={{ gridColumn: '1 / -1' }}>
                          <label>Note (Optional)</label>
                          <input
                            className="pf-input"
                            placeholder="e.g., Family plan, billed on the 15th"
                            value={editNote}
                            onChange={(e) => setEditNote(e.target.value)}
                          />
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                        <button
                          className="pf-btn pf-btn-sm pf-btn-primary"
                          disabled={disabled}
                          onClick={() => saveEdit(bill)}
                        >
                          <Check size={12} /> Save Correction
                        </button>
                        <button
                          className="pf-btn pf-btn-sm"
                          disabled={disabled}
                          onClick={cancelEdit}
                        >
                          Cancel
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Summary KPIs */}
      <div className="pf-kpi-grid" style={{ marginBottom: 0 }}>
        <div className="pf-kpi">
          <div className="pf-kpi-label">Est. Monthly Bills</div>
          <div className="pf-kpi-value">{fmtMoney(totalMonthly)}</div>
          <div className="pf-kpi-sub">
            {activeBills.length} active
            {inactiveBills.length > 0 ? ` · ${inactiveBills.length} inactive` : ' recurring bill(s)'}
          </div>
        </div>
        <div className="pf-kpi">
          <div className="pf-kpi-label">Est. Annual Run Rate</div>
          <div className="pf-kpi-value">{fmtMoney(totalAnnual)}</div>
          <div className="pf-kpi-sub">Projected 12-month active total</div>
        </div>
        <div className="pf-kpi">
          <div className="pf-kpi-label">Saved Decisions</div>
          <div className="pf-kpi-value">{decisions.length}</div>
          <div className="pf-kpi-sub">Applied to current &amp; future syncs</div>
        </div>
      </div>

      {/* Upcoming Bill Forecast */}
      {(() => {
        const today = localIsoDate();
        const in14 = addLocalDays(14);
        const in30 = addLocalDays(30);
        const due14Bills = activeBills.filter(
          (b) => b.nextExpectedDate >= today && b.nextExpectedDate <= in14,
        );
        const due30Bills = activeBills.filter(
          (b) => b.nextExpectedDate >= today && b.nextExpectedDate <= in30,
        );
        const due14Total = due14Bills.reduce(
          (s, b) => s + (b.expectedAmount ?? b.latestAmount),
          0,
        );
        const due30Total = due30Bills.reduce(
          (s, b) => s + (b.expectedAmount ?? b.latestAmount),
          0,
        );

        const activeCutoff =
          upcomingMode === 'before' && upcomingBeforeDate
            ? upcomingBeforeDate
            : upcomingMode === '14d'
              ? in14
              : in30;
        const filteredUpcoming = activeBills
          .filter((b) => b.nextExpectedDate >= today && b.nextExpectedDate <= activeCutoff)
          .sort((a, b) => a.nextExpectedDate.localeCompare(b.nextExpectedDate));
        const filteredTotal = filteredUpcoming.reduce(
          (s, b) => s + (b.expectedAmount ?? b.latestAmount),
          0,
        );
        const isCustomBefore = upcomingMode === 'before' && Boolean(upcomingBeforeDate);

        const cardTitle = isCustomBefore
          ? `Upcoming Bills (Due by ${fmtShortIsoDate(upcomingBeforeDate)})`
          : upcomingMode === '14d'
            ? 'Upcoming Bills (Next 14 Days)'
            : 'Upcoming Bills (Next 30 Days)';

        return (
          <div className="pf-card">
            <div
              className="pf-card-header"
              style={{ flexWrap: 'wrap', gap: 8, marginBottom: upcomingCollapsed ? 0 : undefined }}
            >
              <h3 className="pf-card-title">
                <button
                  type="button"
                  className="pf-card-title"
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    color: 'inherit',
                    font: 'inherit',
                  }}
                  aria-expanded={!upcomingCollapsed}
                  aria-controls="pf-upcoming-bills-body"
                  onClick={() => setUpcomingCollapsed((v) => !v)}
                >
                  {upcomingCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                  <Calendar size={15} /> {cardTitle}
                </button>
              </h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <div className="pf-upcoming-filter-bar">
                  <button
                    type="button"
                    className={`pf-btn pf-btn-sm ${upcomingMode === '14d' ? 'pf-btn-primary' : ''}`}
                    onClick={() => setUpcomingMode('14d')}
                  >
                    14d: <strong>{fmtMoney(due14Total)}</strong>
                  </button>
                  <button
                    type="button"
                    className={`pf-btn pf-btn-sm ${upcomingMode === '30d' ? 'pf-btn-primary' : ''}`}
                    onClick={() => setUpcomingMode('30d')}
                  >
                    30d: <strong>{fmtMoney(due30Total)}</strong>
                  </button>
                  <label
                    className={`pf-upcoming-date-wrap ${isCustomBefore ? 'active' : ''}`}
                    title="Show bills due on or before a specific date"
                  >
                    <span>Before / By:</span>
                    <input
                      className="pf-input pf-upcoming-date-input"
                      type="date"
                      min={today}
                      value={upcomingBeforeDate}
                      onChange={(e) => {
                        const val = e.target.value;
                        setUpcomingBeforeDate(val);
                        setUpcomingMode(val ? 'before' : '30d');
                      }}
                    />
                  </label>
                  {isCustomBefore && (
                    <>
                      <span className="pf-badge pf-badge-neutral">
                        {fmtMoney(filteredTotal)} ({filteredUpcoming.length})
                      </span>
                      <button
                        type="button"
                        className="pf-btn pf-btn-sm"
                        title="Clear custom date"
                        onClick={() => {
                          setUpcomingBeforeDate('');
                          setUpcomingMode('30d');
                        }}
                      >
                        ✕
                      </button>
                    </>
                  )}
                </div>
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={busy || working}
                  onClick={() =>
                    setShowCombineForm((v) => {
                      const next = !v;
                      if (next) setUpcomingCollapsed(false);
                      return next;
                    })
                  }
                  title="Combine multiple transactions into one recurring bill"
                >
                  <Repeat size={12} /> {showCombineForm ? 'Close Combine' : 'Combine Transactions'}
                </button>
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={busy || working}
                  onClick={() =>
                    setShowManualForm((v) => {
                      const next = !v;
                      if (next) setUpcomingCollapsed(false);
                      return next;
                    })
                  }
                >
                  <Plus size={12} /> Add Manual Bill
                </button>
                <button
                  type="button"
                  className="pf-btn pf-btn-sm"
                  aria-expanded={!upcomingCollapsed}
                  aria-controls="pf-upcoming-bills-body"
                  onClick={() => setUpcomingCollapsed((v) => !v)}
                >
                  {upcomingCollapsed ? 'Expand' : 'Collapse'}
                </button>
              </div>
            </div>

            {!upcomingCollapsed && (
              <div id="pf-upcoming-bills-body">
            {showCombineForm && (() => {
              const q = combineSearch.trim().toLowerCase();
              const outflowTxns = (data.recentTransactions ?? [])
                .filter((t) => {
                  if (t.amount >= 0) return false;
                  if (!q) return true;
                  return (
                    t.merchantName.toLowerCase().includes(q) ||
                    t.name.toLowerCase().includes(q) ||
                    t.category.toLowerCase().includes(q) ||
                    t.accountName.toLowerCase().includes(q)
                  );
                })
                .slice(0, 60);
              const selectedList = (data.recentTransactions ?? []).filter((t) =>
                combineSelectedIds.has(t.transactionId),
              );
              return (
                <div
                  style={{
                    marginTop: 10,
                    padding: 12,
                    borderRadius: 8,
                    border: '1px solid var(--pf-border)',
                    background: 'var(--pf-surface-alt, rgba(128,128,128,0.08))',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                    <strong style={{ fontSize: 12.5 }}>Combine Transactions into One Bill</strong>
                    <input
                      className="pf-input"
                      style={{ width: 220, padding: '4px 8px', fontSize: 12 }}
                      placeholder="Search outflows (e.g. Bank of America)..."
                      value={combineSearch}
                      onChange={(e) => setCombineSearch(e.target.value)}
                    />
                  </div>
                  <div
                    style={{
                      maxHeight: 180,
                      overflowY: 'auto',
                      border: '1px solid var(--pf-border)',
                      borderRadius: 6,
                      background: 'var(--pf-surface)',
                      marginBottom: 10,
                    }}
                  >
                    {outflowTxns.length === 0 ? (
                      <div style={{ padding: 10, fontSize: 12, color: 'var(--pf-text-muted)' }}>
                        No matching outflow transactions found in recent history.
                      </div>
                    ) : (
                      outflowTxns.map((t) => {
                        const checked = combineSelectedIds.has(t.transactionId);
                        return (
                          <label
                            key={t.transactionId}
                            style={{
                              display: 'grid',
                              gridTemplateColumns: '22px 86px 1fr 120px 80px',
                              alignItems: 'center',
                              gap: 8,
                              padding: '5px 8px',
                              fontSize: 12,
                              borderBottom: '1px solid var(--pf-border)',
                              cursor: 'pointer',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const next = new Set(combineSelectedIds);
                                if (e.target.checked) next.add(t.transactionId);
                                else next.delete(t.transactionId);
                                setCombineSelectedIds(next);
                                if (e.target.checked && !combineName) {
                                  setCombineName(t.merchantName);
                                  if (!combineAmount) setCombineAmount(Math.abs(t.amount).toFixed(2));
                                }
                              }}
                            />
                            <span style={{ color: 'var(--pf-text-muted)' }}>{t.date}</span>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {t.merchantName}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--pf-text-subtle)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {t.category}
                            </span>
                            <span className="pf-amount" style={{ textAlign: 'right', fontWeight: 600 }}>
                              {fmtMoney(Math.abs(t.amount))}
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                  <div className="pf-form-grid">
                    <div className="pf-field">
                      <label>Target</label>
                      <select
                        className="pf-select"
                        value={combineTargetKey || '__new__'}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === '__new__') {
                            setCombineTargetKey('');
                          } else {
                            setCombineTargetKey(val);
                            const existing = bills.find((b) => b.merchantKey === val);
                            if (existing) {
                              setCombineName(existing.merchantName);
                              setCombineCategory(existing.category);
                              setCombineCadence(existing.cadence);
                              setCombineAmount((existing.expectedAmount ?? existing.latestAmount).toFixed(2));
                            }
                          }
                        }}
                      >
                        <option value="__new__">Create New Combined Bill</option>
                        {bills
                          .filter((b) => !b.isManual)
                          .map((b) => (
                            <option key={b.merchantKey} value={b.merchantKey}>
                              Add to: {b.merchantName} ({b.category})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div className="pf-field">
                      <label>Bill Name</label>
                      <input
                        className="pf-input"
                        placeholder="e.g., Bank of America Loan"
                        value={combineName}
                        onChange={(e) => setCombineName(e.target.value)}
                      />
                    </div>
                    <div className="pf-field">
                      <label>Category</label>
                      <CategoryCombobox
                        value={combineCategory}
                        onChange={setCombineCategory}
                        options={categoryOptions}
                        managedCategories={data.managedCategories}
                      />
                    </div>
                    <div className="pf-field">
                      <label>Frequency</label>
                      <select
                        className="pf-select"
                        value={combineCadence}
                        onChange={(e) => setCombineCadence(e.target.value as RecurringCadence)}
                      >
                        <option value="weekly">Weekly</option>
                        <option value="biweekly">Biweekly</option>
                        <option value="semimonthly">Twice a month</option>
                        <option value="monthly">Monthly</option>
                        <option value="annual">Annual</option>
                      </select>
                    </div>
                    <div className="pf-field">
                      <label>Expected Charge ($)</label>
                      <input
                        className="pf-input"
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={combineAmount}
                        onChange={(e) => setCombineAmount(e.target.value)}
                      />
                    </div>
                    <div className="pf-field">
                      <label>Note (Optional)</label>
                      <input
                        className="pf-input"
                        placeholder="e.g., Paid twice a month"
                        value={combineNote}
                        onChange={(e) => setCombineNote(e.target.value)}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 8, fontSize: 12 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={combineIncludeFuture}
                        onChange={(e) => setCombineIncludeFuture(e.target.checked)}
                      />
                      Auto-include future transactions from these merchant(s)
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={combineUpdateCats}
                        onChange={(e) => setCombineUpdateCats(e.target.checked)}
                      />
                      Update category of selected transactions
                    </label>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                    <button
                      type="button"
                      className="pf-btn pf-btn-sm pf-btn-primary"
                      disabled={working || selectedList.length === 0}
                      onClick={async () => {
                        const rawAmt = combineAmount.trim().replace(/[$,\s]/g, '');
                        const parsedAmt = rawAmt ? Number(rawAmt) : null;
                        if (parsedAmt !== null && (!Number.isFinite(parsedAmt) || parsedAmt <= 0)) {
                          onNotify('warn', 'Enter a positive dollar amount or leave it blank.');
                          return;
                        }
                        setWorking(true);
                        try {
                          const res = await onCallTool('app_combine_bill_txns', {
                            transactionIds: [...combineSelectedIds],
                            targetBillKey: combineTargetKey || null,
                            displayName: combineName.trim() || null,
                            category: combineCategory.trim() || undefined,
                            cadence: combineCadence,
                            amount: parsedAmt,
                            note: combineNote.trim() || null,
                            includeFutureFromMerchants: combineIncludeFuture,
                            updateTransactionCategories: combineUpdateCats,
                            periodDays: data.periodDays,
                          });
                          if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
                          setShowCombineForm(false);
                          setCombineSelectedIds(new Set());
                          setCombineName('');
                          setCombineAmount('');
                          setCombineNote('');
                          onNotify(
                            'info',
                            `Combined ${Number(res.linkedCount ?? selectedList.length)} transaction(s) into "${String(res.displayName ?? combineName)}".`,
                          );
                        } catch (err) {
                          onNotify('error', (err as Error).message || 'Failed to combine transactions.');
                        } finally {
                          setWorking(false);
                        }
                      }}
                    >
                      <Check size={12} /> Combine {selectedList.length} Selected
                    </button>
                    <button
                      type="button"
                      className="pf-btn pf-btn-sm"
                      disabled={working}
                      onClick={() => setShowCombineForm(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })()}

            {showManualForm && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', alignItems: 'end', gap: 8, marginTop: 10, padding: 10, borderRadius: 8, background: 'var(--pf-surface-alt, rgba(128,128,128,0.08))' }}>
                <label className="pf-field">
                  <span>Name</span>
                  <input
                  className="pf-input"
                  placeholder="Bill name (e.g. Car Insurance)"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                />
                </label>
                <div className="pf-field">
                  <span>Category</span>
                  <CategoryCombobox
                  value={manualCategory}
                  onChange={setManualCategory}
                  options={categoryOptions}
                  managedCategories={data.managedCategories}
                  placeholder="Category..."
                />
                </div>
                <label className="pf-field">
                  <span>How often</span>
                  <select className="pf-input" value={manualCadence} onChange={(e) => setManualCadence(e.target.value as RecurringCadence)}>
                  <option value="weekly">Weekly</option>
                  <option value="biweekly">Biweekly</option>
                  <option value="semimonthly">Twice a month</option>
                  <option value="monthly">Monthly</option>
                  <option value="annual">Annual</option>
                </select>
                </label>
                <label className="pf-field">
                  <span>Amount ($)</span>
                  <input
                  className="pf-input"
                  type="number"
                  step="0.01"
                  placeholder="Amount ($)"
                  value={manualAmount}
                  onChange={(e) => setManualAmount(e.target.value)}
                />
                </label>
                <label className="pf-field">
                  <span>Next due date</span>
                  <input
                  className="pf-input"
                  type="date"
                  value={manualDueDate}
                  onChange={(e) => setManualDueDate(e.target.value)}
                />
                </label>
                <label className="pf-field">
                  <span>Paid from</span>
                  <select
                  className="pf-input"
                  value={manualAccountName}
                  onChange={(e) => setManualAccountName(e.target.value)}
                >
                  {checkingAccounts.map((a) => (
                    <option key={a.accountId} value={a.name}>
                      {a.name}
                    </option>
                  ))}
                  <option value="Manual">Manual</option>
                </select>
                </label>
                <label className="pf-field">
                  <span>Note (optional)</span>
                  <input
                  className="pf-input"
                  placeholder="Note (optional)"
                  value={manualNote}
                  onChange={(e) => setManualNote(e.target.value)}
                />
                </label>
                <button
                  className="pf-btn pf-btn-sm pf-btn-primary"
                  disabled={working}
                  onClick={async () => {
                    const amt = Number(manualAmount);
                    if (!manualName.trim() || !Number.isFinite(amt) || amt <= 0) {
                      onNotify('warn', 'Enter a bill name and positive amount.');
                      return;
                    }
                    setWorking(true);
                    try {
                      const res = await onCallTool('app_upsert_manual_bill', {
                        name: manualName.trim(),
                        category: manualCategory,
                        cadence: manualCadence,
                        amount: amt,
                        nextDueDate: manualDueDate,
                        accountName: manualAccountName,
                        note: manualNote.trim() || null,
                      });
                      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
                      setShowManualForm(false);
                      setManualName('');
                      setManualAmount('');
                      setManualNote('');
                      onNotify('info', `Added manual bill "${manualName.trim()}".`);
                    } catch (err) {
                      onNotify('error', (err as Error).message || 'Failed to add manual bill.');
                    } finally {
                      setWorking(false);
                    }
                  }}
                >
                  Save Bill
                </button>
              </div>
            )}

            {filteredUpcoming.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                {filteredUpcoming.map((b) => (
                  <div
                    key={`up_${b.merchantKey}`}
                    className="pf-upcoming-chip"
                    onClick={() => onSelectBill(b)}
                    style={{ cursor: 'pointer' }}
                  >
                    <span style={{ fontWeight: 600 }}>{b.merchantName}</span>
                    <span style={{ color: 'var(--pf-text-muted)', fontSize: 11 }}>{b.nextExpectedDate}</span>
                    <span className="pf-amount">{fmtMoney(b.expectedAmount ?? b.latestAmount)}</span>
                    {b.isManual && b.billId && (
                      <button
                        className="pf-btn pf-btn-sm"
                        style={{ padding: '1px 4px', marginLeft: 2 }}
                        title="Delete manual bill"
                        onClick={async (e) => {
                          e.stopPropagation();
                          setWorking(true);
                          try {
                            const res = await onCallTool('app_delete_manual_bill', {
                              billId: b.billId,
                              periodDays: data.periodDays,
                            });
                            if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
                            onNotify('info', `Deleted manual bill "${b.merchantName}".`);
                          } catch (err) {
                            onNotify('error', (err as Error).message || 'Failed to delete manual bill.');
                          } finally {
                            setWorking(false);
                          }
                        }}
                      >
                        <Trash2 size={10} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--pf-text-muted)', marginTop: 10 }}>
                No active bills due in this window.
              </div>
            )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Active Recurring Bills */}
      {(() => {
        const q = billSearch.trim().toLowerCase();
        const visibleActive = activeBills.filter((b) => {
          if (billCategoryFilter !== 'all' && b.category !== billCategoryFilter) return false;
          if (!matchesCadence(b)) return false;
          if (
            q &&
            !b.merchantName.toLowerCase().includes(q) &&
            !b.category.toLowerCase().includes(q)
          ) {
            return false;
          }
          return true;
        });
        const isFiltered = billCategoryFilter !== 'all' || billCadenceFilter !== 'all' || q !== '';
        const visibleMonthly = visibleActive.reduce((sum, b) => sum + b.estimatedMonthly, 0);
        const visibleInactive = inactiveBills.filter(matchesCadence);
        return (
          <>
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: recurringCollapsed ? 0 : undefined }}
        >
          <h3 className="pf-card-title">
            <button
              type="button"
              className="pf-card-title"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
              aria-expanded={!recurringCollapsed}
              aria-controls="pf-recurring-bills-body"
              onClick={() => setRecurringCollapsed((v) => !v)}
            >
              {recurringCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Repeat size={15} /> Recurring Bills
            </button>
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <input
              className="pf-input"
              style={{ width: 150, padding: '4px 8px', fontSize: 12 }}
              placeholder="Search bills..."
              aria-label="Search bills"
              value={billSearch}
              onChange={(e) => setBillSearch(e.target.value)}
            />
            <select aria-label="Filter by category"
              className="pf-select"
              style={{ width: 'auto', fontSize: 12 }}
              value={billCategoryFilter}
              onChange={(e) => setBillCategoryFilter(e.target.value)}
            >
              <option value="all">All Categories</option>
              {[...new Set(activeBills.map((b) => b.category))].sort().map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select aria-label="Filter by frequency"
              className="pf-select"
              style={{ width: 'auto', fontSize: 12 }}
              value={billCadenceFilter}
              onChange={(e) => setBillCadenceFilter(e.target.value as 'all' | RecurringCadence)}
            >
              <option value="all">All Frequencies</option>
              {CADENCE_FILTER_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <span
              className="pf-badge pf-badge-indigo"
              title={isFiltered ? `Filtered: ${visibleActive.length} of ${activeBills.length} bills` : undefined}
            >
              {isFiltered ? `${visibleActive.length} shown · ` : ''}~{fmtMoney(visibleMonthly)}/mo · ~
              {fmtMoney(visibleMonthly * 12)}/yr
            </span>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!recurringCollapsed}
              aria-controls="pf-recurring-bills-body"
              onClick={() => setRecurringCollapsed((v) => !v)}
            >
              {recurringCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!recurringCollapsed && (
          <div id="pf-recurring-bills-body">
            {(() => {
              if (activeBills.length === 0) {
                return (
                  <div className="pf-empty">
                    No active recurring bills detected in the past month. Check Inactive Bills or
                    Decision History below.
                  </div>
                );
              }
              if (visibleActive.length === 0) {
                return <div className="pf-empty">No recurring bills match your filter.</div>;
              }
              return renderBillsTable(visibleActive, false);
            })()}
          </div>
        )}
      </div>

      {/* Suggested Bills (Lower-confidence detections awaiting user confirmation) */}
      {(data.suggestedBills ?? []).length > 0 && (
        <div className="pf-card">
          <div
            className="pf-card-header"
            style={{ marginBottom: suggestedCollapsed ? 0 : undefined }}
          >
            <h3 className="pf-card-title">
              <button
                type="button"
                className="pf-card-title"
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  color: 'inherit',
                  font: 'inherit',
                }}
                aria-expanded={!suggestedCollapsed}
                aria-controls="pf-suggested-bills-body"
                onClick={() => setSuggestedCollapsed((v) => !v)}
              >
                {suggestedCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                <Repeat size={15} /> Suggested Bills
              </button>
            </h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="pf-badge pf-badge-neutral">
                {(data.suggestedBills ?? []).length} to review
              </span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                aria-expanded={!suggestedCollapsed}
                aria-controls="pf-suggested-bills-body"
                onClick={() => setSuggestedCollapsed((v) => !v)}
              >
                {suggestedCollapsed ? 'Expand' : 'Collapse'}
              </button>
            </div>
          </div>
          {!suggestedCollapsed && (
            <div id="pf-suggested-bills-body">
          <div className="pf-table-wrap">
            <table className="pf-table pf-stack">
              <thead>
                <tr>
                  <th>Product / Vendor</th>
                  <th>Category</th>
                  <th>Frequency</th>
                  <th>Last Charge</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {(data.suggestedBills ?? []).map((bill) => (
                  <tr
                    key={bill.merchantKey}
                    className="pf-table-row-clickable"
                    onClick={() => onSelectBill(bill)}
                    title="Click to inspect matching transactions"
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{bill.merchantName}</div>
                      <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                        {bill.confidenceReason ?? `${bill.occurrences} charge(s)`}
                      </div>
                    </td>
                    <td>
                      <span className="pf-badge pf-badge-neutral">{bill.category}</span>
                    </td>
                    <td>
                      <CadenceBadge cadence={bill.cadence} />
                    </td>
                    <td>{bill.lastDate}</td>
                    <td className="pf-amount" style={{ textAlign: 'right', fontWeight: 600 }}>
                      {fmtMoney(bill.latestAmount)}
                    </td>
                    <td
                      style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          className="pf-btn pf-btn-sm pf-btn-primary"
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            void confirmSuggestedBill(bill);
                          }}
                          title="Confirm as a recurring bill"
                        >
                          <Check size={12} /> Confirm
                        </button>
                        <button
                          className="pf-btn pf-btn-sm"
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            void dismissSuggestedBill(bill);
                          }}
                          title="Dismiss this suggestion"
                        >
                          <X size={12} /> Dismiss
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
            </div>
          )}
        </div>
      )}

      {/* Inactive Bills (No Charge in Over 1 Month) */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ marginBottom: inactiveCollapsed ? 0 : undefined }}
        >
          <h3 className="pf-card-title">
            <button
              type="button"
              className="pf-card-title"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
              aria-expanded={!inactiveCollapsed}
              aria-controls="pf-inactive-bills-body"
              onClick={() => setInactiveCollapsed((v) => !v)}
            >
              {inactiveCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Clock size={15} /> Inactive Bills
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className={`pf-badge ${inactiveBills.length > 0 ? 'pf-badge-demo' : 'pf-badge-neutral'}`}>
              {billCadenceFilter !== 'all' && visibleInactive.length !== inactiveBills.length
                ? `${visibleInactive.length} of ${inactiveBills.length}`
                : inactiveBills.length}{' '}
              inactive · No recent charge
            </span>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!inactiveCollapsed}
              aria-controls="pf-inactive-bills-body"
              onClick={() => setInactiveCollapsed((v) => !v)}
            >
              {inactiveCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!inactiveCollapsed && (
          <div id="pf-inactive-bills-body">
            {inactiveBills.length > 0 && visibleInactive.length === 0 ? (
              <div className="pf-empty">No inactive bills match your frequency filter.</div>
            ) : inactiveBills.length === 0 ? (
              <div className="pf-empty">
                No inactive bills right now. Any recurring bill that has missed about 1.5 billing
                cycles (45+ days for monthly plans) automatically moves here and is excluded from your
                active monthly total.
              </div>
            ) : (
              renderBillsTable(visibleInactive, true)
            )}
          </div>
        )}
      </div>
          </>
        );
      })()}

      {/* Subscription Changes (New) */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: subChangesCollapsed ? 0 : undefined }}
        >
          <h3 className="pf-card-title">
            <button
              type="button"
              className="pf-card-title"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
              aria-expanded={!subChangesCollapsed}
              aria-controls="pf-sub-changes-body"
              onClick={() => setSubChangesCollapsed((v) => !v)}
            >
              {subChangesCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Repeat size={15} /> Subscription Changes
              {subChangesLoading && (
                <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--pf-text-subtle)', marginLeft: 6 }}>
                  Loading…
                </span>
              )}
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <select
              className="pf-input"
              style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
              value={effectiveSubChangesMonth}
              onChange={(e) => setSubChangesMonth(e.target.value)}
              aria-label="Subscription changes month"
            >
              {subChangesMonths.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!subChangesCollapsed}
              aria-controls="pf-sub-changes-body"
              onClick={() => setSubChangesCollapsed((v) => !v)}
            >
              {subChangesCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!subChangesCollapsed && (
          <div id="pf-sub-changes-body">
            {subChangesError ? (
              <div className="pf-notice pf-notice-error">{subChangesError}</div>
            ) : !subChangesReport ? (
              <div className="pf-empty">Loading subscription changes…</div>
            ) : (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>
                  New this month ({subChangesReport.newSubscriptions.length})
                </div>
                {subChangesReport.newSubscriptions.length === 0 ? (
                  <div className="pf-kpi-sub">None</div>
                ) : (
                  <div className="pf-table-wrap">
                    <table className="pf-table pf-stack">
                      <thead>
                        <tr>
                          <th>Merchant</th>
                          <th>Category</th>
                          <th>Cadence</th>
                          <th>First charge</th>
                          <th style={{ textAlign: 'right' }}>Charge Amount</th>
                          <th style={{ textAlign: 'right' }}>Est. monthly</th>
                        </tr>
                      </thead>
                      <tbody>
                        {subChangesReport.newSubscriptions.map((s) => (
                          <tr key={`${s.merchantName}-${s.date}`}>
                            <td>{s.merchantName}</td>
                            <td>{s.category}</td>
                            <td>{s.cadence}</td>
                            <td>{s.date}</td>
                            <td className="pf-amount" style={{ textAlign: 'right' }}>
                              {fmtMoney(s.amount)}
                            </td>
                            <td style={{ textAlign: 'right' }}>{fmtMoney(s.estimatedMonthly)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Decision History & Saved Rules */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ marginBottom: decisionHistoryCollapsed ? 0 : undefined }}
        >
          <h3 className="pf-card-title">
            <button
              type="button"
              className="pf-card-title"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
              aria-expanded={!decisionHistoryCollapsed}
              aria-controls="pf-decision-history-body"
              onClick={() => setDecisionHistoryCollapsed((v) => !v)}
            >
              {decisionHistoryCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <History size={15} /> Decision History &amp; Saved Rules
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="pf-badge pf-badge-neutral">{decisions.length} saved</span>
            {decisions.length > 0 && !confirmingResetAll && (
              <button
                type="button"
                className="pf-btn pf-btn-sm pf-btn-danger"
                disabled={disabled}
                onClick={() => setConfirmingResetAll(true)}
                title="Remove all saved decisions and revert to automatic bill detection"
              >
                <RotateCcw size={12} /> Reset All
              </button>
            )}
            {decisions.length > 0 && confirmingResetAll && (
              <>
                <button
                  type="button"
                  className="pf-btn pf-btn-sm pf-btn-danger"
                  disabled={disabled}
                  onClick={() => void resetAllRules()}
                >
                  Confirm Reset ({decisions.length})
                </button>
                <button
                  type="button"
                  className="pf-btn pf-btn-sm"
                  disabled={disabled}
                  onClick={() => setConfirmingResetAll(false)}
                >
                  Cancel
                </button>
              </>
            )}
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!decisionHistoryCollapsed}
              aria-controls="pf-decision-history-body"
              onClick={() => setDecisionHistoryCollapsed((v) => !v)}
            >
              {decisionHistoryCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!decisionHistoryCollapsed && (
          <div id="pf-decision-history-body">
            {decisions.length === 0 ? (
          <div className="pf-empty">
            No bill corrections or removals yet. Any bill you edit or remove above is recorded
            here and automatically applied to future synced transactions.
          </div>
        ) : (
          <div className="pf-table-wrap">
            <table className="pf-table pf-stack pf-stack-sort">
              <thead>
                <tr>
                  {(
                    [
                      ['merchant', 'Merchant'],
                      ['decision', 'Decision'],
                      ['details', 'Rule Details'],
                      ['updatedAt', 'Updated'],
                    ] as Array<[RuleSortField, string]>
                  ).map(([field, label]) => {
                    const isActive = ruleSort.field === field;
                    return (
                      <th key={field}>
                        <button
                          type="button"
                          className={`pf-sort-btn ${isActive ? 'active' : ''}`}
                          onClick={() => toggleRuleSort(field)}
                        >
                          <span>{label}</span>
                          {renderSortIcon(isActive, ruleSort.dir)}
                        </button>
                      </th>
                    );
                  })}
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {sortedDecisions.map((rule) => {
                  const label = rule.displayName || rule.merchantKey;
                  const details = formatRuleDetails(rule);

                  return (
                    <tr
                      key={rule.merchantKey}
                      className="pf-table-row-clickable"
                      onClick={() => onSelectRule(rule)}
                      title="Click to view saved note and matching transactions"
                    >
                      <td>
                        <div style={{ fontWeight: 600 }}>{label}</div>
                        <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                          Key: {rule.merchantKey}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`pf-badge ${
                            rule.action === 'dismissed'
                              ? 'pf-badge-demo'
                              : rule.action === 'split' || rule.action === 'combined'
                                ? 'pf-badge-indigo'
                                : 'pf-badge-live'
                          }`}
                        >
                          {rule.action === 'dismissed'
                            ? 'Removed'
                            : rule.action === 'split'
                              ? 'Split'
                              : rule.action === 'combined'
                                ? 'Combined'
                                : 'Corrected'}
                        </span>
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>{details}</td>
                      <td style={{ fontSize: 12, color: 'var(--pf-text-subtle)', whiteSpace: 'nowrap' }}>
                        {fmtIsoDate(rule.updatedAt)}
                      </td>
                      <td style={{ textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                        <button
                          className="pf-btn pf-btn-sm"
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            void deleteRule(rule.merchantKey, label);
                          }}
                          title={
                            rule.action === 'split'
                              ? 'Merge split bills back into automatic detection'
                              : rule.action === 'combined'
                                ? 'Uncombine bill and revert to automatic detection'
                                : 'Revert this decision to automatic detection'
                          }
                        >
                          <RotateCcw size={12} />{' '}
                          {rule.action === 'dismissed'
                            ? 'Restore'
                            : rule.action === 'split'
                              ? 'Merge'
                              : rule.action === 'combined'
                                ? 'Uncombine'
                                : 'Reset'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
          </div>
        )}
      </div>
    </div>
  );
};
