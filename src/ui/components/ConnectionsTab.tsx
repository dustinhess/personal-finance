/**
 * Connections & SimpleFIN Setup Tab.
 *
 * Designed around SimpleFIN Bridge (~$1.50/mo) as the primary read-only
 * aggregator for banks, credit card issuers, and other U.S.
 * institutions—plus account classification overrides and a lightweight
 * Manual Account / CSV-OFX fallback for any off-platform asset.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  Landmark,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import type { AccountType, AutoSyncFrequency, DashboardPayload } from '../../server/types.js';
import { isBool, oneOf, sortState, usePersistedState } from '../uiPrefs.js';
import { getBalanceFreshness, getCachedSyncNotice } from '../balanceFreshness.js';
import { investmentAccountSource } from './InvestmentBalanceSources.js';

interface ConnectionsTabProps {
  data: DashboardPayload;
  busy: boolean;
  /** Set while typed input is unsaved, so the panel can warn before closing. */
  dirtyRef: React.RefObject<boolean>;
  onCallTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onOpenLink: (url: string) => Promise<void>;
  onDashboardUpdate: (dashboard: DashboardPayload) => void;
  onNotify: (kind: 'info' | 'warn' | 'error', text: string) => void;
}

const SIMPLEFIN_ACCOUNT_URL = 'https://beta-bridge.simplefin.org/my-account';
const MAX_STATEMENT_FILE_BYTES = 5 * 1024 * 1024;

const ACCOUNT_SORT_FIELDS = [
  'default', 'account', 'source', 'status', 'category', 'subtype', 'limit', 'balance', 'updated',
] as const;
type AccountSortField = (typeof ACCOUNT_SORT_FIELDS)[number];

function parseDollars(raw: string): number {
  const value = raw.trim();
  if (!/^(?:[+-]?\$?|\$[+-])\s*(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) {
    return NaN;
  }
  return Number(value.replace(/[$,\s]/g, ''));
}

function fmtMoney(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${safe < 0 ? '-' : ''}$${abs}`;
}

function fmtIsoDate(iso: string): string | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : null;
}

function fmtIsoDateTime(iso: string): string | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : null;
}

const SUBTYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'checking', label: 'Checking' },
  { value: 'savings', label: 'Savings' },
  { value: 'money market', label: 'Money Market' },
  { value: 'cd', label: 'CD' },
  { value: 'credit card', label: 'Credit Card' },
  { value: 'brokerage', label: 'Brokerage' },
  { value: '401(k)', label: '401(k)' },
  { value: 'ira', label: 'IRA' },
  { value: 'roth ira', label: 'Roth IRA' },
  { value: '529', label: '529 Plan' },
  { value: 'auto', label: 'Auto Loan' },
  { value: 'mortgage', label: 'Mortgage' },
  { value: 'heloc', label: 'HELOC' },
  { value: 'loan', label: 'Loan' },
  { value: 'other', label: 'Other' },
];

const TYPE_OPTIONS: Array<{ value: AccountType; label: string }> = [
  { value: 'depository', label: 'Bank (Cash)' },
  { value: 'credit', label: 'Credit Card' },
  { value: 'investment', label: 'Investment' },
  { value: 'loan', label: 'Loan / Mortgage' },
  { value: 'other', label: 'Other' },
];

export const ConnectionsTab: React.FC<ConnectionsTabProps> = ({
  data,
  busy,
  dirtyRef,
  onCallTool,
  onOpenLink,
  onDashboardUpdate,
  onNotify,
}) => {
  const [working, setWorking] = useState(false);
  const [accountActionError, setAccountActionError] = useState<string | null>(null);
  // Optimistic visibility state so checkboxes respond immediately while the server persists.
  const [optimisticExcluded, setOptimisticExcluded] = useState<Record<string, boolean>>({});
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [dataSourceCollapsed, setDataSourceCollapsed] = useState(data.simplefin.connected);
  const [setupCollapsed, setSetupCollapsed] = useState(data.simplefin.connected);
  const [connectionsCollapsed, setConnectionsCollapsed] = useState(data.simplefin.connected);
  const [accountCategoriesCollapsed, setAccountCategoriesCollapsed] = usePersistedState<boolean>(
    'connections.accountCategoriesCollapsed',
    false,
    isBool,
  );
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [confirmDeleteAccId, setConfirmDeleteAccId] = useState<string | null>(null);
  const [syncingAccountId, setSyncingAccountId] = useState<string | null>(null);
  // Tracks unsaved balance edits for manual accounts keyed by accountId.
  const [balanceDrafts, setBalanceDrafts] = useState<Record<string, string>>({});
  const [accountVisibilityFilter, setAccountVisibilityFilter] = usePersistedState<
    'all' | 'included' | 'hidden'
  >('connections.accountVisibility', 'all', oneOf(['all', 'included', 'hidden'] as const));

  const [accountSort, setAccountSort] = usePersistedState<{ field: AccountSortField; dir: 'asc' | 'desc' }>(
    'connections.accountSort',
    { field: 'default', dir: 'asc' },
    sortState(ACCOUNT_SORT_FIELDS),
  );

  // SimpleFIN form state
  const [setupToken, setSetupToken] = useState('');
  const [connectionLabel, setConnectionLabel] = useState('');
  const [syncDays, setSyncDays] = useState(Math.min(45, data.simplefin.syncDaysWindow || 45));

  // Manual account & CSV/OFX fallback state
  const [manInst, setManInst] = useState('');
  const [manName, setManName] = useState('');
  const [manMask, setManMask] = useState('');
  const [manType, setManType] = useState<AccountType>('depository');
  const [manSubtype, setManSubtype] = useState('checking');
  const [manBalance, setManBalance] = useState('');
  const [manLimit, setManLimit] = useState('');

  const savedInstRef = useRef('');
  const savedLabelRef = useRef('');

  const handleSyncAccount = async (acc: DashboardPayload['accounts'][number]) => {
    if (acc.isDemo || acc.provider !== 'simplefin') return;
    const prevUpdatedAt = acc.updatedAt;
    setSyncingAccountId(acc.accountId);
    try {
      const res = await onCallTool('app_sync_simplefin', {
        accountId: acc.accountId,
        periodDays: data.periodDays,
      });
      const nextDashboard = res.dashboard as DashboardPayload | undefined;
      if (nextDashboard?.summary) onDashboardUpdate(nextDashboard);
      const results = (res.results as Array<{ ok: boolean; detail?: string }> | undefined) ?? [];
      const firstErr = results.find((r) => !r.ok);
      if (firstErr) {
        onNotify('error', `Sync failed for ${acc.name}: ${firstErr.detail || 'Unknown error'}`);
        return;
      }
      const updatedAcc = nextDashboard?.accounts.find((a) => a.accountId === acc.accountId);
      if (updatedAcc && updatedAcc.updatedAt !== prevUpdatedAt) {
        onNotify('info', `Synced ${acc.name} — balance updated to ${fmtMoney(updatedAcc.currentBalance)}.`);
      } else {
        const freshnessLabel =
          getBalanceFreshness(updatedAcc?.updatedAt ?? prevUpdatedAt, {
            isDemo: acc.isDemo,
            provider: acc.provider,
          })?.shortLabel ?? 'earlier';
        onNotify(
          'warn',
          `Checked ${acc.name} — SimpleFIN Bridge still reports balance ${freshnessLabel}. Refresh or re-authenticate this bank in SimpleFIN Bridge if it stays stale.`,
        );
      }
    } catch (err) {
      onNotify('error', (err as Error).message || `Failed to sync ${acc.name}.`);
    } finally {
      setSyncingAccountId(null);
    }
  };

  const liveAccounts = data.mode === 'live' ? data.accounts : [];
  const allLiveAccounts = data.mode === 'live' ? (data.allAccounts ?? data.accounts) : [];
  const excludedLiveAccounts = allLiveAccounts.filter((a) => a.isExcluded);
  const duplicatePrimaryIds = new Set(
    allLiveAccounts
      .map((a) => a.duplicateOfAccountId)
      .filter((id): id is string => Boolean(id)),
  );
  const [importAccountId, setImportAccountId] = useState(liveAccounts[0]?.accountId ?? '');
  const [statementText, setStatementText] = useState('');
  // A chosen PDF is kept as base64 (never shown in the textarea) and parsed locally by the server.
  const [pdfPayload, setPdfPayload] = useState('');
  const [pdfName, setPdfName] = useState('');
  type StatementPreview = {
    format: string; total: number; newCount: number; alreadyPresentCount: number; skippedRows: number;
    detectedBalance: number | null; firstDate: string | null; lastDate: string | null; statementDate?: string | null;
    funds?: Array<{ name: string; beginningBalance: number | null; endingBalance: number }>;
    rows: Array<{ date: string; name: string; amount: number; category: string; duplicate: boolean }>;
  };
  const [preview, setPreview] = useState<StatementPreview | null>(null);
  const payload = pdfPayload || statementText;
  const [invertCc, setInvertCc] = useState(false);
  const [updateBalance, setUpdateBalance] = useState(true);

  // Keep syncDays and importAccountId aligned when dashboard data or live accounts change.
  useEffect(() => {
    if (data.simplefin.syncDaysWindow) {
      setSyncDays(Math.min(45, data.simplefin.syncDaysWindow));
    }
  }, [data.simplefin.syncDaysWindow]);

  // Auto-collapse SimpleFIN setup, data source, and connections once connected (and re-expand if disconnected).
  useEffect(() => {
    setDataSourceCollapsed(data.simplefin.connected);
    setSetupCollapsed(data.simplefin.connected);
    setConnectionsCollapsed(data.simplefin.connected);
  }, [data.simplefin.connected]);

  // Never silently move a statement to a different account after a sync or deletion.
  const targetId = liveAccounts.some(a => a.accountId === importAccountId) ? importAccountId : '';
  useEffect(() => {
    if (importAccountId && !targetId) setImportAccountId('');
  }, [importAccountId, targetId]);

  // Clear stale confirmation prompts, inline errors, and optimistic toggles when switching modes.
  useEffect(() => {
    setConfirmUnlinkId(null);
    setConfirmDeleteAccId(null);
    setAccountActionError(null);
    setOptimisticExcluded({});
    setBalanceDrafts({});
  }, [data.mode]);

  useEffect(() => {
    dirtyRef.current =
      [setupToken, manName, manMask, manBalance, manLimit, payload].some((v) => v.trim() !== '') ||
      manInst !== savedInstRef.current ||
      connectionLabel !== savedLabelRef.current ||
      allLiveAccounts.some((a) => isBalanceDraftDirty(a, balanceDrafts[a.accountId]));
  });
  useEffect(() => () => { dirtyRef.current = false; }, [dirtyRef]);

  const disabled = busy || working;

  const readFileText = (file: File, setter: (val: string) => void) => {
    if (file.size > MAX_STATEMENT_FILE_BYTES) {
      onNotify('warn', 'Statement file is larger than 5 MB. Export a shorter date range and retry.');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => onNotify('error', 'Could not read the selected statement file.');
    setPreview(null);
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
      reader.onload = () => {
        const bytes = new Uint8Array(reader.result as ArrayBuffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        setter('');
        setPdfPayload(`pdf-base64:${btoa(bin)}`);
        setPdfName(file.name);
      };
      reader.readAsArrayBuffer(file);
      return;
    }
    setPdfPayload('');
    setPdfName('');
    reader.onload = () => setter(String(reader.result ?? ''));
    reader.readAsText(file);
  };

  const handleSetMode = async (mode: 'demo' | 'live') => {
    setWorking(true);
    try {
      const res = (await onCallTool('app_set_mode', {
        mode,
        periodDays: data.periodDays,
      })) as unknown as DashboardPayload;
      if (res?.summary) onDashboardUpdate(res);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to switch data mode');
    } finally {
      setWorking(false);
    }
  };

  // -------------------------------------------------------------------------
  // SimpleFIN Actions
  // -------------------------------------------------------------------------

  const handleConnectSimpleFin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (setupToken.trim().length < 8) {
      onNotify('warn', 'Paste your SimpleFIN Bridge Setup Token first.');
      return;
    }
    setWorking(true);
    try {
      const res = await onCallTool('app_connect_simplefin', {
        setupToken: setupToken.trim(),
        label: connectionLabel.trim() || undefined,
        daysWindow: syncDays,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      savedLabelRef.current = connectionLabel;
      setSetupToken('');
      setConnectionLabel('');
      setDataSourceCollapsed(true);
      setSetupCollapsed(true);
      setConnectionsCollapsed(true);
      const synced = res.synced as
        | {
            accountsSynced?: number;
            transactionsSynced?: number;
            holdingsSynced?: number;
            warnings?: string[];
          }
        | undefined;
      const warnSuffix = synced?.warnings?.length
        ? ` (Notice from SimpleFIN: ${synced.warnings.join('; ')})`
        : '';
      onNotify(
        synced?.warnings?.length ? 'warn' : 'info',
        `Connected SimpleFIN! Synced ${synced?.accountsSynced ?? 0} account(s), ${synced?.transactionsSynced ?? 0} transaction(s), and ${synced?.holdingsSynced ?? 0} investment holding(s).${warnSuffix}`,
      );
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to connect SimpleFIN');
    } finally {
      setWorking(false);
    }
  };

  const handleSyncSimpleFin = async () => {
    setWorking(true);
    try {
      const res = await onCallTool('app_sync_simplefin', {
        daysWindow: syncDays,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      const results = (res.results as Array<{ ok: boolean; detail: string; warnings: string[] }>) ?? [];
      const failed = results.filter((r) => !r.ok);
      const warnings = results.flatMap((r) => r.warnings);
      if (failed.length > 0) {
        onNotify('error', failed.map((f) => f.detail).join(' | '));
      } else if (warnings.length > 0) {
        onNotify('warn', `Synced with SimpleFIN notice: ${warnings.join(' | ')}`);
      } else {
        const nextDash = res.dashboard as DashboardPayload | undefined;
        const cachedNotice = nextDash
          ? getCachedSyncNotice(nextDash.simplefin.lastSyncedAt, nextDash.accounts)
          : null;
        if (cachedNotice) {
          onNotify(
            'warn',
            `Synced with SimpleFIN Bridge, but bank data is still cached from ${cachedNotice.bankUpdateLabel} (upstream banks typically refresh every ~24h).`,
          );
        } else {
          onNotify(
            'info',
            results.length > 0
              ? `Full SimpleFIN sync complete (${results.map((r) => r.detail).join('; ')}).`
              : 'Full SimpleFIN sync complete.',
          );
        }
      }
    } catch (err) {
      onNotify('error', (err as Error).message || 'SimpleFIN sync failed');
    } finally {
      setWorking(false);
    }
  };

  const handleUnlink = async (itemId: string, label: string) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_unlink_connection', {
        itemId,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      setConfirmUnlinkId(null);
      onNotify('info', `Disconnected "${label}" and cleared its local cache.`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to disconnect');
    } finally {
      setWorking(false);
    }
  };

  const handleDeleteAccount = async (accountId: string, accountName: string) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_delete_account', {
        accountId,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      setConfirmDeleteAccId(null);
      onNotify('info', `Deleted manual account "${accountName}".`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to delete account');
    } finally {
      setWorking(false);
    }
  };

  const handleOverrideAccount = async (
    accountId: string,
    type: AccountType,
    subtype: string,
    creditLimit?: number | null,
  ) => {
    setWorking(true);
    try {
      const res = await onCallTool('app_override_account_type', {
        accountId,
        type,
        subtype,
        periodDays: data.periodDays,
        ...(creditLimit !== undefined ? { creditLimit } : {}),
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      onNotify('info', 'Updated account classification (preserved across future syncs).');
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to update account');
    } finally {
      setWorking(false);
    }
  };

  const handleQuickBalance = async (accountId: string, name: string, balance: number): Promise<boolean> => {
    setWorking(true);
    try {
      const res = await onCallTool('app_update_manual_balance', {
        accountId,
        balance,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      onNotify('info', `Updated ${name} balance to ${fmtMoney(balance)}.`);
      return true;
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to update balance');
      return false;
    } finally {
      setWorking(false);
    }
  };

  // Returns true when a manual account's draft differs from its saved balance (or is invalid).
  const isBalanceDraftDirty = (
    acc: DashboardPayload['accounts'][number],
    draft: string | undefined,
  ): boolean => {
    if (draft === undefined) return false;
    const trimmed = draft.trim();
    if (!trimmed) return false;
    const parsed = parseDollars(trimmed);
    return !Number.isFinite(parsed) || Math.round(parsed * 100) !== Math.round(acc.currentBalance * 100);
  };

  // Validates and persists a manual account's balance draft, clearing the draft on success.
  const submitManualBalance = async (acc: DashboardPayload['accounts'][number]) => {
    const raw = (balanceDrafts[acc.accountId] ?? '').trim();
    if (!raw) {
      setBalanceDrafts((prev) => {
        const next = { ...prev };
        delete next[acc.accountId];
        return next;
      });
      return;
    }
    const num = parseDollars(raw);
    if (!Number.isFinite(num)) {
      onNotify('warn', 'Enter a valid numeric balance.');
      return;
    }
    if (Math.round(num * 100) === Math.round(acc.currentBalance * 100)) {
      setBalanceDrafts((prev) => {
        const next = { ...prev };
        delete next[acc.accountId];
        return next;
      });
      return;
    }
    const ok = await handleQuickBalance(acc.accountId, acc.name, num);
    if (ok) {
      setBalanceDrafts((prev) => {
        const next = { ...prev };
        delete next[acc.accountId];
        return next;
      });
    }
  };

  const handleDuplicateOverride = async (
    accountId: string,
    override: 'auto' | 'keep' | 'hide',
    accountName: string,
    optimisticNextExcluded?: boolean,
  ) => {
    setWorking(true);
    setAccountActionError(null);
    if (optimisticNextExcluded !== undefined) {
      setOptimisticExcluded((prev) => ({ ...prev, [accountId]: optimisticNextExcluded }));
    }
    try {
      const res = await onCallTool('app_set_dup_override', {
        accountId,
        override,
        periodDays: data.periodDays,
      });
      if (!res.dashboard) {
        throw new Error(
          'Server did not return updated account state. Close and reopen the Personal Finance panel to reconnect.',
        );
      }
      onDashboardUpdate(res.dashboard as DashboardPayload);
      const msg =
        override === 'keep'
          ? `Included "${accountName}" in Net Worth and analytics.`
          : override === 'hide'
            ? `Hidden "${accountName}" from Net Worth, holdings, and transactions.`
            : `Reset "${accountName}" to automatic duplicate detection.`;
      onNotify('info', msg);
    } catch (err) {
      const errMsg = (err as Error).message || 'Failed to update duplicate status';
      setAccountActionError(errMsg);
      onNotify('error', errMsg);
    } finally {
      setOptimisticExcluded((prev) => {
        if (!(accountId in prev)) return prev;
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      setWorking(false);
    }
  };

  // Group duplicate accounts immediately beneath their canonical primary copy for clear side-by-side control.
  const orderedLiveAccounts = [...allLiveAccounts].sort((a, b) => {
    const aGroup = a.duplicateOfAccountId ?? a.accountId;
    const bGroup = b.duplicateOfAccountId ?? b.accountId;
    if (aGroup !== bGroup) {
      const aPrimary = allLiveAccounts.find((x) => x.accountId === aGroup) ?? a;
      const bPrimary = allLiveAccounts.find((x) => x.accountId === bGroup) ?? b;
      const nameCmp = aPrimary.name.localeCompare(bPrimary.name);
      if (nameCmp !== 0) return nameCmp;
      return aGroup.localeCompare(bGroup);
    }
    const aIsDup = a.duplicateOfAccountId ? 1 : 0;
    const bIsDup = b.duplicateOfAccountId ? 1 : 0;
    if (aIsDup !== bIsDup) return aIsDup - bIsDup;
    return a.accountId.localeCompare(b.accountId);
  });

  const visibleLiveAccounts = orderedLiveAccounts.filter((acc) => {
    if (accountVisibilityFilter === 'included') return !acc.isExcluded;
    if (accountVisibilityFilter === 'hidden') return acc.isExcluded;
    return true;
  });

  const filteredLiveAccounts = (() => {
    if (accountSort.field === 'default') return visibleLiveAccounts;
    const key = (a: (typeof visibleLiveAccounts)[number]): string | number => {
      switch (accountSort.field) {
        case 'account': return a.name.toLowerCase();
        case 'source': return a.provider === 'manual' ? 'Manual' : 'Synced';
        case 'status': return a.isExcluded ? 1 : 0;
        case 'category': return a.type;
        case 'subtype': return a.subtype.toLowerCase();
        case 'limit': return a.creditLimit ?? -1;
        case 'balance': return a.currentBalance;
        case 'updated': return Date.parse(a.updatedAt) || 0;
        default: return 0;
      }
    };
    const sign = accountSort.dir === 'asc' ? 1 : -1;
    return [...visibleLiveAccounts].sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      const c = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : String(ka).localeCompare(String(kb));
      return c !== 0 ? sign * c : a.name.localeCompare(b.name);
    });
  })();

  const toggleAccountSort = (field: AccountSortField) =>
    setAccountSort((prev) =>
      prev.field === field
        ? prev.dir === 'asc'
          ? { field, dir: 'desc' }
          : { field: 'default', dir: 'asc' }
        : { field, dir: 'asc' },
    );
  const sortIcon = (field: AccountSortField) =>
    accountSort.field !== field ? (
      <ArrowUpDown size={11} style={{ opacity: 0.4 }} />
    ) : accountSort.dir === 'asc' ? (
      <ArrowUp size={11} />
    ) : (
      <ArrowDown size={11} />
    );
  const sortTh = (field: AccountSortField, label: string, style?: React.CSSProperties) => (
    <th
      style={{ cursor: 'pointer', userSelect: 'none', ...style }}
      aria-sort={
        accountSort.field === field ? (accountSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
      }
    >
      <button
        type="button"
        onClick={() => toggleAccountSort(field)}
        style={{
          all: 'inherit', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, padding: 0,
        }}
        title="Click to sort; third click restores the default order"
      >
        {label} {sortIcon(field)}
      </button>
    </th>
  );

  const handleToggleAccountCheckbox = (
    acc: (typeof allLiveAccounts)[number],
    nextIncluded: boolean,
  ) => {
    const nextOverride: 'auto' | 'keep' | 'hide' = nextIncluded
      ? acc.duplicateOfAccountId
        ? 'keep'
        : 'auto'
      : acc.duplicateOfAccountId
        ? 'auto'
        : 'hide';
    void handleDuplicateOverride(acc.accountId, nextOverride, acc.name, !nextIncluded);
  };

  // -------------------------------------------------------------------------
  // Optional Manual / CSV-OFX Fallback Actions
  // -------------------------------------------------------------------------

  const handleAddManualAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedBal = parseDollars(manBalance);
    if (!manInst.trim() || !manName.trim() || !Number.isFinite(parsedBal)) {
      onNotify('warn', 'Enter institution name, account name, and a valid numeric balance.');
      return;
    }
    const parsedLimit = manLimit.trim() ? parseDollars(manLimit) : null;
    if (parsedLimit !== null && (!Number.isFinite(parsedLimit) || parsedLimit < 0)) {
      onNotify('warn', 'Enter a valid non-negative credit limit or leave it blank.');
      return;
    }
    setWorking(true);
    try {
      const res = await onCallTool('app_upsert_manual_account', {
        institutionName: manInst.trim(),
        name: manName.trim(),
        mask: manMask.trim() || undefined,
        type: manType,
        subtype: manSubtype,
        currentBalance: parsedBal,
        creditLimit: parsedLimit !== null && Number.isFinite(parsedLimit) ? parsedLimit : null,
        periodDays: data.periodDays,
      });
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      const createdAcc = res.account as { accountId?: string } | undefined;
      if (createdAcc?.accountId && !statementText.trim()) setImportAccountId(createdAcc.accountId);
      savedInstRef.current = manInst;
      setManName('');
      setManMask('');
      setManBalance('');
      setManLimit('');
      onNotify('info', `Added manual account "${manName.trim()}".`);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Failed to add manual account');
    } finally {
      setWorking(false);
    }
  };

  const handlePreviewStatement = async () => {
    if (!targetId) {
      onNotify('warn', 'Select a target account before importing.');
      return;
    }
    if (payload.trim().length < 10) {
      onNotify('warn', 'Upload a .csv / .ofx / .qfx / .pdf file or paste statement text first.');
      return;
    }
    setWorking(true);
    try {
      const res = await onCallTool('app_preview_statement', {
        accountId: targetId,
        statementText: payload,
        invertCreditCardSigns: invertCc,
      });
      if (!res.total && res.detectedBalance == null) {
        setPreview(null);
        onNotify('warn', 'No valid transactions were found in the statement. Check the date and amount columns.');
        return;
      }
      setPreview(res as unknown as StatementPreview);
    } catch (err) {
      setPreview(null);
      onNotify('error', (err as Error).message || 'Statement preview failed');
    } finally {
      setWorking(false);
    }
  };

  const handleImportStatement = async () => {
    if (!targetId) {
      onNotify('warn', 'Select a target account before importing.');
      return;
    }
    if (payload.trim().length < 10) {
      onNotify('warn', 'Upload a .csv / .ofx / .qfx / .pdf file or paste statement text first.');
      return;
    }
    setWorking(true);
    try {
      const res = await onCallTool('app_import_statement', {
        accountId: targetId,
        statementText: payload,
        invertCreditCardSigns: invertCc,
        updateBalanceFromStatement: updateBalance,
        periodDays: data.periodDays,
      });
      const importedCount = typeof res.importedCount === 'number' ? res.importedCount : 0;
      const alreadyPresent = typeof res.alreadyPresentCount === 'number' ? res.alreadyPresentCount : 0;
      const skippedRows = typeof res.skippedRows === 'number' ? res.skippedRows : 0;
      const balanceSkipped = typeof res.balanceSkippedReason === 'string' ? res.balanceSkippedReason : null;
      if (importedCount === 0 && alreadyPresent === 0 && res.balanceUpdated !== true && !balanceSkipped) {
        onNotify(
          'warn',
          `No valid transactions were found in the statement${skippedRows > 0 ? ` (${skippedRows} row(s) skipped)` : ''}. Check the date and amount columns.`,
        );
        return;
      }
      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
      setStatementText('');
      setPdfPayload('');
      setPdfName('');
      setPreview(null);
      const messages: string[] = [];
      if (importedCount > 0) messages.push(`Imported ${importedCount} ${String(res.format ?? '').toUpperCase()} transaction(s).`);
      if (alreadyPresent > 0) messages.push(`${alreadyPresent} transaction(s) already present.`);
      if (res.balanceUpdated === true) messages.push('Updated the account balance from the statement.');
      if (balanceSkipped) messages.push(`Balance unchanged. ${balanceSkipped}`);
      if (skippedRows > 0) messages.push(`Skipped ${skippedRows} row(s) with a missing or unreadable date or amount.`);
      onNotify(skippedRows > 0 || balanceSkipped ? 'warn' : 'info', messages.join(' '));
    } catch (err) {
      onNotify('error', (err as Error).message || 'Statement import failed');
    } finally {
      setWorking(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Active Data Mode Card */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ marginBottom: dataSourceCollapsed ? 0 : 8, flexWrap: 'wrap' }}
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
              aria-expanded={!dataSourceCollapsed}
              aria-controls="pf-data-source-body"
              onClick={() => setDataSourceCollapsed((v) => !v)}
            >
              {dataSourceCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Landmark size={15} /> Active Data Source
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={`pf-badge ${data.mode === 'demo' ? 'pf-badge-demo' : 'pf-badge-live'}`}>
              {data.mode === 'demo' ? 'Demo Mode (Sample Data)' : 'SimpleFIN / Live Accounts'}
            </span>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!dataSourceCollapsed}
              aria-controls="pf-data-source-body"
              onClick={() => setDataSourceCollapsed((v) => !v)}
            >
              {dataSourceCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>
        {!dataSourceCollapsed && (
          <div id="pf-data-source-body">
            <p style={{ margin: '0 0 12px', color: 'var(--pf-text-muted)', fontSize: 12.5 }}>
              Demo data and your real SimpleFIN accounts are stored in completely separate local
              partitions.
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className={`pf-btn ${data.mode === 'demo' ? 'pf-btn-primary' : ''}`}
                disabled={disabled}
                onClick={() => handleSetMode('demo')}
              >
                Demo Mode
              </button>
              <button
                className={`pf-btn ${data.mode === 'live' ? 'pf-btn-primary' : ''}`}
                disabled={disabled}
                onClick={() => handleSetMode('live')}
              >
                My SimpleFIN Accounts
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Primary SimpleFIN Bridge Setup Card */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ marginBottom: setupCollapsed ? 0 : undefined, flexWrap: 'wrap' }}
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
              aria-expanded={!setupCollapsed}
              aria-controls="pf-simplefin-setup-body"
              onClick={() => setSetupCollapsed((v) => !v)}
            >
              {setupCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Link2 size={15} /> SimpleFIN Bridge Setup (~$1.50/mo)
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {data.simplefin.connected && (
              <span className="pf-badge pf-badge-live">Connected</span>
            )}
            <a
              className="pf-btn pf-btn-sm pf-link-btn"
              href={SIMPLEFIN_ACCOUNT_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                void onOpenLink(SIMPLEFIN_ACCOUNT_URL);
              }}
            >
              <ExternalLink size={12} /> Open SimpleFIN Bridge
            </a>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!setupCollapsed}
              aria-controls="pf-simplefin-setup-body"
              onClick={() => setSetupCollapsed((v) => !v)}
            >
              {setupCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!setupCollapsed && (
          <div id="pf-simplefin-setup-body">
            <ol
              style={{
                margin: '0 0 14px',
                paddingLeft: 18,
                color: 'var(--pf-text-muted)',
                fontSize: 12.5,
                lineHeight: 1.6,
              }}
            >
              <li>
                Sign in to{' '}
                <a
                  className="pf-link"
                  href={SIMPLEFIN_ACCOUNT_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault();
                    void onOpenLink(SIMPLEFIN_ACCOUNT_URL);
                  }}
                >
                  SimpleFIN Bridge ({SIMPLEFIN_ACCOUNT_URL}) <ExternalLink size={11} />
                </a>{' '}
                and connect your bank or credit card accounts from institutions such as{' '}
                <strong>Chase</strong>, <strong>Bank of America</strong>, or <strong>American Express</strong>.
              </li>
              <li>
                Under <strong>Apps → New Connection</strong>, create a connection named{' '}
                <code>Personal Finance</code> and copy the one-time <strong>Setup Token</strong>.
              </li>
              <li>
                Paste the token below—Personal Finance will claim it once, encrypt the Access URL locally,
                and sync all your balances, transactions, and investment holdings.
              </li>
            </ol>

            <form onSubmit={handleConnectSimpleFin}>
              <div className="pf-form-grid">
                <div className="pf-field" style={{ gridColumn: '1 / -1' }}>
                  <label>SimpleFIN Setup Token (one-time base64 token)</label>
                  <input
                    className="pf-input"
                    type="password"
                    placeholder="Paste your SimpleFIN Setup Token here..."
                    value={setupToken}
                    onChange={(e) => setSetupToken(e.target.value)}
                  />
                </div>
                <div className="pf-field">
                  <label>Connection Label (Optional)</label>
                  <input
                    className="pf-input"
                    placeholder="e.g., Household Banks"
                    value={connectionLabel}
                    onChange={(e) => setConnectionLabel(e.target.value)}
                  />
                </div>
                <div className="pf-field">
                  <label>Transaction Sync Window</label>
                  <select
                    className="pf-select"
                    disabled={disabled}
                    value={syncDays}
                    onChange={async (e) => {
                      const prevDays = syncDays;
                      const days = Number(e.target.value);
                      setSyncDays(days);
                      setWorking(true);
                      try {
                        const res = await onCallTool('app_set_sync_window', {
                          days,
                          periodDays: data.periodDays,
                        });
                        if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
                      } catch (err) {
                        setSyncDays(prevDays);
                        onNotify('error', (err as Error).message || 'Failed to update sync window.');
                      } finally {
                        setWorking(false);
                      }
                    }}
                  >
                    <option value={7}>Last 7 days</option>
                    <option value={14}>Last 14 days</option>
                    <option value={30}>Last 30 days</option>
                    <option value={45}>Last 45 days (Max / Recommended)</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                <button className="pf-btn pf-btn-primary" type="submit" disabled={disabled}>
                  <CheckCircle2 size={14} /> Claim Token &amp; Sync Accounts
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Connected Feeds List */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ marginBottom: connectionsCollapsed ? 0 : undefined, flexWrap: 'wrap' }}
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
              aria-expanded={!connectionsCollapsed}
              aria-controls="pf-active-connections-body"
              onClick={() => setConnectionsCollapsed((v) => !v)}
            >
              {connectionsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              Active Connections ({data.mode === 'demo' ? 'Demo' : 'Live'})
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {data.simplefin.lastSyncedAt &&
              data.mode === 'live' &&
              fmtIsoDateTime(data.simplefin.lastSyncedAt) && (
                <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                  Last synced {fmtIsoDateTime(data.simplefin.lastSyncedAt)}
                </span>
              )}
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!connectionsCollapsed}
              aria-controls="pf-active-connections-body"
              onClick={() => setConnectionsCollapsed((v) => !v)}
            >
              {connectionsCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!connectionsCollapsed && (
          <div id="pf-active-connections-body">
            {(() => {
              const cachedSyncNotice =
                data.mode === 'live'
                  ? getCachedSyncNotice(data.simplefin.lastSyncedAt, data.accounts)
                  : null;
              if (!cachedSyncNotice) return null;
              return (
                <div
                  role="status"
                  style={{
                    background: 'var(--pf-warn-soft)',
                    border: '1px solid rgba(245, 158, 11, 0.35)',
                    borderRadius: 'var(--pf-radius-sm)',
                    padding: '8px 10px',
                    fontSize: 12,
                    marginBottom: 10,
                  }}
                >
                  {cachedSyncNotice.note}
                </div>
              );
            })()}

            <div
              style={{
                marginBottom: 12,
                paddingBottom: 10,
                borderBottom: '1px solid var(--pf-border-subtle)',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
                fontSize: 12,
              }}
            >
              {data.simplefin.connected && (
                <button
                  className="pf-btn"
                  type="button"
                  disabled={disabled}
                  onClick={handleSyncSimpleFin}
                >
                  <RefreshCw size={13} className={working ? 'pf-spin' : ''} /> Full Sync
                </button>
              )}
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontWeight: 500,
                }}
              >
                Auto-sync schedule
                <select
                  className="pf-select"
                  style={{ width: 'auto', minWidth: 150, padding: '4px 8px', fontSize: 12 }}
                  value={
                    data.simplefin.autoSyncFrequency ??
                    (data.simplefin.autoSyncWeekly ? 'weekly' : 'off')
                  }
                  disabled={disabled}
                  onChange={async (e) => {
                    const frequency = e.target.value as AutoSyncFrequency;
                    setWorking(true);
                    try {
                      const res = await onCallTool('app_set_auto_sync', {
                        frequency,
                        periodDays: data.periodDays,
                      });
                      if (res.dashboard) onDashboardUpdate(res.dashboard as DashboardPayload);
                      onNotify(
                        'info',
                        frequency === 'off'
                          ? 'Automatic SimpleFIN sync disabled.'
                          : `Automatic SimpleFIN sync set to ${frequency}.`,
                      );
                    } catch (err) {
                      onNotify('error', (err as Error).message || 'Failed to update auto-sync setting.');
                    } finally {
                      setWorking(false);
                    }
                  }}
                >
                  <option value="daily">Daily (recommended)</option>
                  <option value="weekly">Weekly</option>
                  <option value="off">Off</option>
                </select>
              </label>
              <span style={{ color: 'var(--pf-text-subtle)', fontSize: 11.5 }}>
                {(data.simplefin.autoSyncFrequency ?? (data.simplefin.autoSyncWeekly ? 'weekly' : 'off')) !==
                  'off' &&
                data.simplefin.nextAutoSyncAt &&
                fmtIsoDateTime(data.simplefin.nextAutoSyncAt)
                  ? `Next auto-sync: ${fmtIsoDateTime(data.simplefin.nextAutoSyncAt)}`
                  : 'Auto-sync off · History is retained locally beyond 45 days'}
              </span>
            </div>

            {data.connections.length === 0 ? (
              <div className="pf-empty">
                No SimpleFIN connection yet. Paste your SimpleFIN Setup Token above to sync your banks.
              </div>
            ) : (
              <div className="pf-account-list">
                {data.connections.map((conn) => (
                  <div
                    key={conn.itemId}
                    className="pf-account-row"
                    style={{ cursor: 'default' }}
                  >
                    <div className="pf-account-left">
                      <span className="pf-dot" style={{ background: conn.accentColor }} />
                      <div>
                        <div className="pf-account-name">{conn.label}</div>
                        <div className="pf-account-sub">
                          <span className="pf-badge pf-badge-neutral">{conn.provider}</span>
                          <span>{conn.accountCount} account(s)</span>
                          {conn.lastSyncedAt && fmtIsoDate(conn.lastSyncedAt) && (
                            <span>Synced {fmtIsoDate(conn.lastSyncedAt)}</span>
                          )}
                          {conn.lastError && (
                            <span className="pf-danger-text">{conn.lastError}</span>
                          )}
                        </div>
                      </div>
                    </div>
                    {!conn.isDemo && (
                      <div style={{ display: 'inline-flex', gap: 6, flexShrink: 0 }}>
                        {confirmUnlinkId === conn.itemId ? (
                          <>
                            <button
                              className="pf-btn pf-btn-sm pf-btn-danger"
                              disabled={disabled}
                              onClick={() => handleUnlink(conn.itemId, conn.label)}
                              title="Permanently delete this connection and all locally cached accounts, snapshots, and transactions"
                            >
                              <Trash2 size={12} /> Confirm Delete
                            </button>
                            <button
                              className="pf-btn pf-btn-sm"
                              disabled={disabled}
                              onClick={() => setConfirmUnlinkId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            className="pf-btn pf-btn-sm pf-btn-danger"
                            disabled={disabled}
                            onClick={() => setConfirmUnlinkId(conn.itemId)}
                          >
                            <Trash2 size={12} /> Disconnect
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Account Classification & Duplicate Account Controls (Live Mode) */}
      {data.mode === 'live' && allLiveAccounts.length > 0 && (
        <div className="pf-card">
          <div
            className="pf-card-header"
            style={{ marginBottom: accountCategoriesCollapsed ? 0 : undefined, flexWrap: 'wrap', gap: 8 }}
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
                aria-expanded={!accountCategoriesCollapsed}
                aria-controls="pf-account-categories-body"
                onClick={() => setAccountCategoriesCollapsed((v) => !v)}
              >
                {accountCategoriesCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                <SlidersHorizontal size={15} /> Account Categories, Duplicates &amp; Credit Limits
              </button>
            </h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                {busy
                  ? 'Sync in progress — controls will unlock shortly'
                  : 'Auto-checks for shared/duplicate accounts across logins'}
              </span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                aria-expanded={!accountCategoriesCollapsed}
                aria-controls="pf-account-categories-body"
                onClick={() => setAccountCategoriesCollapsed((v) => !v)}
              >
                {accountCategoriesCollapsed ? 'Expand' : 'Collapse'}
              </button>
            </div>
          </div>

          {!accountCategoriesCollapsed && (
            <div id="pf-account-categories-body">
          {excludedLiveAccounts.length > 0 && (
            <div className="pf-banner pf-banner-info" style={{ marginBottom: 12 }}>
              <div>
                <strong>Duplicate Protection Active:</strong> Excluded accounts are omitted from
                Net Worth, holdings, and transactions. Use the <strong>Include</strong> checkboxes
                below to include or hide any account.
              </div>
            </div>
          )}

          {accountActionError && (
            <div className="pf-banner pf-banner-error" style={{ marginBottom: 12 }}>
              <div>{accountActionError}</div>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                onClick={() => setAccountActionError(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          <div className="pf-subtabs" style={{ marginBottom: 10 }}>
            <button
              type="button"
              className={`pf-subtab ${accountVisibilityFilter === 'all' ? 'active' : ''}`}
              onClick={() => setAccountVisibilityFilter('all')}
            >
              All ({allLiveAccounts.length})
            </button>
            <button
              type="button"
              className={`pf-subtab ${accountVisibilityFilter === 'included' ? 'active' : ''}`}
              onClick={() => setAccountVisibilityFilter('included')}
            >
              Included ({liveAccounts.length})
            </button>
            <button
              type="button"
              className={`pf-subtab ${accountVisibilityFilter === 'hidden' ? 'active' : ''}`}
              onClick={() => setAccountVisibilityFilter('hidden')}
            >
              Duplicates / Hidden ({excludedLiveAccounts.length})
            </button>
          </div>

          <div className="pf-table-wrap pf-table-wrap-sticky">
            <table className="pf-table pf-accounts-table">
              <thead>
                <tr>
                  <th style={{ width: 52 }}>Include</th>
                  {sortTh('account', 'Account')}
                  {sortTh('source', 'Source')}
                  {sortTh('status', 'Status')}
                  {sortTh('category', 'Category')}
                  {sortTh('subtype', 'Subtype')}
                  {sortTh('limit', 'Credit Limit')}
                  {sortTh('balance', 'Balance')}
                  {sortTh('updated', 'Updated')}
                </tr>
              </thead>
              <tbody>
                {filteredLiveAccounts.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="pf-empty" style={{ padding: 20 }}>
                      No accounts in this filter.
                    </td>
                  </tr>
                ) : (
                filteredLiveAccounts.map((acc) => {
                  const effectiveExcluded =
                    acc.accountId in optimisticExcluded
                      ? optimisticExcluded[acc.accountId]
                      : acc.isExcluded;
                  const isPrimaryWithDup = !effectiveExcluded && duplicatePrimaryIds.has(acc.accountId);
                  const freshness = getBalanceFreshness(acc.updatedAt, acc);
                  return (
                  <tr
                    key={acc.accountId}
                    style={effectiveExcluded ? { opacity: 0.72 } : undefined}
                  >
                    <td data-label="Include" style={{ textAlign: 'center' }}>
                      <label
                        className="pf-checkbox-hit"
                        title={
                          effectiveExcluded
                            ? 'Check to include this account in Net Worth'
                            : 'Uncheck to hide/exclude this account'
                        }
                      >
                        <input
                          type="checkbox"
                          className="pf-checkbox"
                          checked={!effectiveExcluded}
                          disabled={disabled}
                          aria-label={`Include ${acc.name} in Net Worth`}
                          onChange={() => handleToggleAccountCheckbox(acc, effectiveExcluded)}
                        />
                      </label>
                    </td>
                    <td data-label="Account" className="pf-account-name-cell">
                      <div style={{ fontWeight: 600 }}>
                        {acc.name}
                        {acc.mask && (
                          <span
                            style={{
                              color: 'var(--pf-text-subtle)',
                              fontWeight: 500,
                              marginLeft: 5,
                              fontSize: 11,
                            }}
                          >
                            ••••{acc.mask}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                        {acc.institutionName} ·{' '}
                        {acc.type === 'investment' && <>{investmentAccountSource(acc.provider)} · </>}
                        <code>{acc.accountId.slice(-8)}</code>
                      </div>
                      {freshness?.isStale && (
                        <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span className="pf-badge pf-badge-warn" title={freshness.tooltip}>
                            <AlertTriangle size={11} />
                            Stale · {freshness.ageLabel}
                          </span>
                          {acc.provider === 'simplefin' && (
                            <button
                              type="button"
                              className="pf-badge pf-badge-btn pf-badge-neutral"
                              disabled={disabled || syncingAccountId !== null}
                              title={`Sync ${acc.name} from SimpleFIN Bridge`}
                              onClick={() => void handleSyncAccount(acc)}
                            >
                              <RefreshCw
                                size={11}
                                className={syncingAccountId === acc.accountId ? 'pf-spin' : ''}
                              />
                              {syncingAccountId === acc.accountId ? 'Syncing…' : 'Sync'}
                            </button>
                          )}
                        </div>
                      )}
                      {acc.duplicateReason && (
                        <div style={{ fontSize: 11, color: 'var(--pf-warn)', marginTop: 2 }}>
                          {acc.duplicateOfAccountName
                            ? `Matches ${acc.duplicateOfAccountName} (${acc.duplicateReason})`
                            : acc.duplicateReason}
                        </div>
                      )}
                    </td>
                    <td data-label="Source">
                      <span
                        className={`pf-badge ${acc.provider === 'manual' ? 'pf-badge-demo' : 'pf-badge-live'}`}
                        title={acc.provider === 'manual' ? 'Created or imported manually' : 'Synced automatically from your bank'}
                      >
                        {acc.provider === 'manual' ? 'Manual' : 'Synced'}
                      </span>
                    </td>
                    <td data-label="Status">
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 5 }}>
                        {effectiveExcluded ? (
                          <span className="pf-badge pf-badge-demo">
                            {acc.duplicateOverride === 'hide' ? 'Hidden' : 'Duplicate'}
                          </span>
                        ) : acc.duplicateOverride === 'keep' ? (
                          <span className="pf-badge pf-badge-live">Kept Separate</span>
                        ) : isPrimaryWithDup ? (
                          <span className="pf-badge pf-badge-indigo">Primary</span>
                        ) : (
                          <span className="pf-badge pf-badge-live">Included</span>
                        )}
                        {acc.duplicateOverride !== null && (
                          <button
                            className="pf-btn pf-btn-sm"
                            disabled={disabled}
                            onClick={() => handleDuplicateOverride(acc.accountId, 'auto', acc.name)}
                            title="Revert to automatic duplicate detection"
                          >
                            Reset Auto
                          </button>
                        )}
                        {acc.provider === 'manual' && (
                          confirmDeleteAccId === acc.accountId ? (
                            <div style={{ display: 'inline-flex', gap: 4 }}>
                              <button
                                className="pf-btn pf-btn-sm pf-btn-danger"
                                disabled={disabled}
                                onClick={() => void handleDeleteAccount(acc.accountId, acc.name)}
                                title="Permanently delete this manual account and its imported transactions"
                              >
                                <Trash2 size={11} /> Confirm
                              </button>
                              <button
                                className="pf-btn pf-btn-sm"
                                disabled={disabled}
                                onClick={() => setConfirmDeleteAccId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              className="pf-btn pf-btn-sm pf-btn-danger"
                              disabled={disabled}
                              onClick={() => setConfirmDeleteAccId(acc.accountId)}
                              title="Delete this manual account"
                            >
                              <Trash2 size={11} /> Delete
                            </button>
                          )
                        )}
                      </div>
                    </td>
                    <td data-label="Category">
                      <select
                        className="pf-select"
                        disabled={disabled}
                        value={acc.type}
                        onChange={(e) => {
                          const nextType = e.target.value as AccountType;
                          const nextSub =
                            nextType === 'depository'
                              ? 'checking'
                              : nextType === 'credit'
                                ? 'credit card'
                                : nextType === 'investment'
                                  ? 'brokerage'
                                  : nextType === 'loan'
                                    ? 'loan'
                                    : 'other';
                          handleOverrideAccount(acc.accountId, nextType, nextSub);
                        }}
                      >
                        {TYPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </td>
                    <td data-label="Subtype">
                      <select
                        className="pf-select"
                        disabled={disabled}
                        value={acc.subtype}
                        onChange={(e) =>
                          handleOverrideAccount(acc.accountId, acc.type, e.target.value)
                        }
                      >
                        {!SUBTYPE_OPTIONS.some((o) => o.value === acc.subtype) && (
                          <option value={acc.subtype}>{acc.subtype}</option>
                        )}
                        {SUBTYPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td data-label="Credit Limit">
                      {acc.type === 'credit' ? (
                        <input
                          key={`${acc.accountId}-${acc.creditLimit ?? 'none'}`}
                          className="pf-input"
                          placeholder="e.g. 15000"
                          disabled={disabled}
                          defaultValue={acc.creditLimit ?? ''}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              e.currentTarget.blur();
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              e.currentTarget.value =
                                acc.creditLimit != null ? String(acc.creditLimit) : '';
                              e.currentTarget.blur();
                            }
                          }}
                          onBlur={(e) => {
                            const raw = e.currentTarget.value.trim();
                            // The saved limit remains authoritative until a new dashboard confirms the edit.
                            e.currentTarget.value = String(acc.creditLimit ?? '');
                            const num = raw ? parseDollars(raw) : 0;
                            if (!Number.isFinite(num) || num < 0) {
                              onNotify('warn', 'Enter a valid positive credit limit (or clear to remove).');
                              return;
                            }
                            const normalized = num === 0 ? null : num;
                            if (normalized !== acc.creditLimit) {
                              void handleOverrideAccount(acc.accountId, acc.type, acc.subtype, normalized);
                            }
                          }}
                        />
                      ) : (
                        <span style={{ color: 'var(--pf-text-subtle)', fontSize: 11.5 }}>—</span>
                      )}
                    </td>
                    <td data-label="Balance">
                      {acc.provider === 'manual' ? (
                        (() => {
                          const draft = balanceDrafts[acc.accountId];
                          const inputValue = draft ?? fmtMoney(acc.currentBalance);
                          const dirty = isBalanceDraftDirty(acc, draft);
                          return (
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <input
                                className="pf-input"
                                style={{ fontVariantNumeric: 'tabular-nums' }}
                                aria-label={`Balance for ${acc.name}`}
                                disabled={disabled}
                                value={inputValue}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setBalanceDrafts((prev) => ({ ...prev, [acc.accountId]: val }));
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void submitManualBalance(acc);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setBalanceDrafts((prev) => {
                                      const next = { ...prev };
                                      delete next[acc.accountId];
                                      return next;
                                    });
                                    e.currentTarget.blur();
                                  }
                                }}
                              />
                              {dirty && (
                                <button
                                  type="button"
                                  className="pf-btn pf-btn-sm pf-btn-primary"
                                  disabled={disabled}
                                  title={`Save balance for ${acc.name}`}
                                  onClick={() => void submitManualBalance(acc)}
                                >
                                  Save
                                </button>
                              )}
                            </div>
                          );
                        })()
                      ) : (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontWeight: 600,
                            fontVariantNumeric: 'tabular-nums',
                            whiteSpace: 'nowrap',
                          }}
                          title="Synced automatically — balance is not editable"
                        >
                          {fmtMoney(acc.currentBalance)}
                          <Lock size={11} aria-label="Read-only synced balance" style={{ color: 'var(--pf-text-subtle)' }} />
                        </span>
                      )}
                    </td>
                    <td data-label="Updated" className="pf-updated-cell" style={{ color: 'var(--pf-text-subtle)' }} title={acc.updatedAt}>
                      {Number.isNaN(Date.parse(acc.updatedAt))
                        ? '—'
                        : new Date(acc.updatedAt).toLocaleString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            ...(new Date(acc.updatedAt).getFullYear() === new Date().getFullYear()
                              ? {}
                              : { year: '2-digit' as const }),
                            hour: 'numeric',
                            minute: '2-digit',
                          })}
                    </td>
                  </tr>
                  );
                }))}
              </tbody>
            </table>
          </div>
            </div>
          )}
        </div>
      )}

      {/* Optional Manual / CSV-OFX Fallback */}
      <div className="pf-card">
        <div className="pf-card-header" style={{ marginBottom: showManualFallback ? 12 : 0 }}>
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
              aria-expanded={showManualFallback}
              aria-controls="pf-manual-fallback-body"
              onClick={() => setShowManualFallback((v) => !v)}
            >
              {showManualFallback ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <FileSpreadsheet size={15} /> Optional Fallback: Manual Accounts &amp; CSV / OFX / PDF Import
            </button>
          </h3>
          <button
            type="button"
            className="pf-btn pf-btn-sm"
            aria-expanded={showManualFallback}
            aria-controls="pf-manual-fallback-body"
            onClick={() => setShowManualFallback((v) => !v)}
          >
            {showManualFallback ? 'Hide' : 'Show'}
          </button>
        </div>

        {showManualFallback && (
          <div id="pf-manual-fallback-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <form onSubmit={handleAddManualAccount}>
              <h4 style={{ margin: '0 0 8px', fontSize: 12.5 }}>
                Add an Off-Platform Account (e.g., HSA, Car Loan, or Non-SimpleFIN Bank)
              </h4>
              <div className="pf-form-grid">
                <div className="pf-field">
                  <label>Institution</label>
                  <input
                    className="pf-input"
                    placeholder="e.g., Bank of America"
                    value={manInst}
                    onChange={(e) => setManInst(e.target.value)}
                  />
                </div>
                <div className="pf-field">
                  <label>Account Name</label>
                  <input
                    className="pf-input"
                    placeholder="e.g., Primary Checking"
                    value={manName}
                    onChange={(e) => setManName(e.target.value)}
                  />
                </div>
                <div className="pf-field">
                  <label>Type</label>
                  <select
                    className="pf-select"
                    value={manType}
                    onChange={(e) => {
                      const next = e.target.value as AccountType;
                      setManType(next);
                      setManSubtype(
                        next === 'depository'
                          ? 'checking'
                          : next === 'credit'
                            ? 'credit card'
                            : next === 'investment'
                              ? 'brokerage'
                              : next === 'loan'
                                ? 'loan'
                                : 'other',
                      );
                    }}
                  >
                    {TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                <div className="pf-field">
                  <label>Subtype</label>
                  <select
                    className="pf-select"
                    aria-label="Manual account subtype"
                    value={manSubtype}
                    onChange={(e) => setManSubtype(e.target.value)}
                  >
                    {SUBTYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                <div className="pf-field">
                  <label>Current Balance ($)</label>
                  <input
                    className="pf-input"
                    placeholder="2500.00"
                    value={manBalance}
                    onChange={(e) => setManBalance(e.target.value)}
                  />
                </div>
                {manType === 'credit' && (
                  <div className="pf-field">
                    <label>Credit Limit ($)</label>
                    <input
                      className="pf-input"
                      aria-label="Manual account credit limit"
                      placeholder="5000.00 (optional)"
                      value={manLimit}
                      onChange={(e) => setManLimit(e.target.value)}
                    />
                  </div>
                )}
              </div>
              <button className="pf-btn pf-btn-primary" type="submit" disabled={disabled}>
                <Plus size={14} /> Add Account
              </button>
            </form>

            <div style={{ borderTop: '1px solid var(--pf-border-subtle)', paddingTop: 12 }}>
              <h4 style={{ margin: '0 0 8px', fontSize: 12.5 }}>
                Import CSV / OFX / QFX / PDF Statement into Any Account
              </h4>
              <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
                Investment statements add transaction history. Choose “Update balance if present” to use the
                statement balance in Investments and Net Worth. Position data comes from SimpleFIN.
              </div>
              <div className="pf-form-grid">
                <div className="pf-field">
                  <label>Target Account</label>
                  <select
                    className="pf-select"
                    aria-label="Statement target account"
                    value={targetId}
                    disabled={disabled}
                    onChange={(e) => { setImportAccountId(e.target.value); setPreview(null); }}
                  >
                    <option value="" disabled>
                      {liveAccounts.length ? 'Select a target account' : 'Connect SimpleFIN or add an account first'}
                    </option>
                    {liveAccounts.map((a) => (
                      <option key={a.accountId} value={a.accountId}>
                        {a.institutionName} — {a.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="pf-field">
                  <label>Statement File (.csv, .ofx, .qfx, .pdf)</label>
                  <input
                    type="file"
                    accept=".csv,.ofx,.qfx,.qbo,.txt,.pdf,application/pdf"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) readFileText(f, setStatementText);
                      // Reset input value so re-selecting the same edited file still triggers onChange.
                      e.target.value = '';
                    }}
                  />
                </div>
              </div>
              <textarea
                className="pf-textarea"
                placeholder="Or paste CSV / OFX rows..."
                value={statementText}
                onChange={(e) => { setStatementText(e.target.value); setPdfPayload(''); setPdfName(''); setPreview(null); }}
              />
              {pdfName && (
                <div className="pf-kpi-sub" style={{ margin: '6px 0' }} data-testid="pdf-loaded">
                  PDF loaded: <strong>{pdfName}</strong> — read locally on this computer, never uploaded.
                </div>
              )}
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', margin: '8px 0', fontSize: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <input
                    type="checkbox"
                    checked={invertCc}
                    onChange={(e) => { setInvertCc(e.target.checked); setPreview(null); }}
                  />
                  Invert CSV signs (positive = purchase)
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <input
                    type="checkbox"
                    checked={updateBalance}
                    onChange={(e) => setUpdateBalance(e.target.checked)}
                  />
                  Update balance if present
                </label>
              </div>
              <button
                className="pf-btn pf-btn-primary"
                disabled={disabled || !targetId}
                onClick={handlePreviewStatement}
              >
                <Upload size={14} /> Preview Statement
              </button>
              {preview && (
                <div
                  data-testid="statement-preview"
                  style={{ marginTop: 12, border: '1px solid var(--pf-border-subtle)', borderRadius: 8, padding: 12 }}
                >
                  <div style={{ fontSize: 12.5, marginBottom: 8 }}>
                    {preview.total === 0 && (
                      <div style={{ marginBottom: 6 }}>
                        This {preview.format.toUpperCase()} is a summary statement with no individual transactions
                        {preview.statementDate ? ` (as of ${preview.statementDate})` : ''}. Only the balance
                        {preview.funds?.length ? ' and fund breakdown' : ''} can be used.
                      </div>
                    )}
                    {preview.total > 0 && <><strong>{preview.newCount} new</strong> of {preview.total} {preview.format.toUpperCase()} transaction(s)</>}
                    {preview.firstDate ? ` (${preview.firstDate} to ${preview.lastDate})` : ''}
                    {preview.alreadyPresentCount > 0 ? ` · ${preview.alreadyPresentCount} already present, will be skipped` : ''}
                    {preview.skippedRows > 0 ? ` · ${preview.skippedRows} unreadable row(s) skipped` : ''}
                    {preview.detectedBalance !== null ? `${preview.total > 0 ? ' · ' : ''}statement balance ${fmtMoney(preview.detectedBalance)}` : ' · no balance found'}
                  </div>
                  {!!preview.funds?.length && (
                    <div className="pf-table-wrap" style={{ marginBottom: 10 }} data-testid="statement-funds">
                      <table className="pf-table">
                        <thead>
                          <tr><th>Invested in</th><th style={{ textAlign: 'right' }}>Beginning</th><th style={{ textAlign: 'right' }}>Ending balance</th></tr>
                        </thead>
                        <tbody>
                          {preview.funds.map((f) => (
                            <tr key={f.name}>
                              <td>{f.name}</td>
                              <td style={{ textAlign: 'right' }}>{f.beginningBalance === null ? '—' : fmtMoney(f.beginningBalance)}</td>
                              <td style={{ textAlign: 'right' }}>{fmtMoney(f.endingBalance)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {preview.rows.length > 0 && <div className="pf-table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                    <table className="pf-table">
                      <thead>
                        <tr><th>Date</th><th>Description</th><th>Category</th><th style={{ textAlign: 'right' }}>Amount</th><th /></tr>
                      </thead>
                      <tbody>
                        {preview.rows.map((r, i) => (
                          <tr key={i} style={r.duplicate ? { opacity: 0.55 } : undefined}>
                            <td>{r.date}</td>
                            <td>{r.name}</td>
                            <td>{r.category}</td>
                            <td style={{ textAlign: 'right' }}>{fmtMoney(r.amount)}</td>
                            <td>{r.duplicate ? <span className="pf-badge pf-badge-neutral">Already present</span> : null}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>}
                  {preview.total > preview.rows.length && (
                    <div className="pf-kpi-sub">Showing the first {preview.rows.length} of {preview.total}.</div>
                  )}
                  {preview.total === 0 && !updateBalance && (
                    <div className="pf-kpi-sub" style={{ marginTop: 8 }}>
                      Check “Update balance if present” above to apply the statement balance.
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                    <button
                      className="pf-btn pf-btn-primary"
                      disabled={disabled || (preview.total === 0
                        ? !(updateBalance && preview.detectedBalance !== null)
                        : preview.newCount === 0)}
                      onClick={handleImportStatement}
                    >
                      <Upload size={14} />{' '}
                      {preview.total === 0 ? 'Update Balance from Statement' : `Import ${preview.newCount} Transaction(s)`}
                    </button>
                    <button className="pf-btn" disabled={disabled} onClick={() => setPreview(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Security & Privacy Notice */}
      <div className="pf-card" style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <ShieldCheck size={20} style={{ color: 'var(--pf-accent)', flexShrink: 0, marginTop: 2 }} />
        <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
          <strong style={{ color: 'var(--pf-text)' }}>
            Strictly Read-Only &amp; Encrypted Locally
          </strong>
          <div style={{ marginTop: 3 }}>
            <Lock size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Your SimpleFIN Access URL is encrypted at rest with AES-256-GCM (using a local master key
            file in the data directory) and handled only by <code>app</code>-only tools—the AI model
            never sees
            your token or bank logins. SimpleFIN is strictly read-only and cannot move money.
          </div>
        </div>
      </div>
    </div>
  );
};
