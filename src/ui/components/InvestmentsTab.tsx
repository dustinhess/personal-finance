/**
 * Investments & Holdings Tab.
 *
 * Displays synced brokerage and retirement holdings with account filtering,
 * ticker grouping, $0-position hiding, sortable columns (including Avg Cost
 * and Cost Basis), account-type breakdown, and CSV export.
 */

import { csvCell } from '../../csv.js';
import { useChartWidth } from '../chartWidth.js';
import { PhoneSort } from './PhoneSort.js';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Briefcase,
  ChevronDown,
  ChevronRight,
  Download,
  MessageSquare,
  PiggyBank,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import { InvestmentBalanceSources, investmentAccountSource } from './InvestmentBalanceSources.js';
import type {
  DashboardPayload,
  FinanceHolding,
  HoldingPeriodReturn,
  InvestmentHistorySource,
  InvestmentPerformanceResponse,
  InvestmentPeriod,
  InvestmentSavingsSummary,
  InvestmentSavingsWindow,
} from '../../server/types.js';
import { downloadCsv, localDateStamp } from '../transactionCsv.js';
import { isBool, isString, oneOf, sortState, usePersistedState } from '../uiPrefs.js';
import { friendlyDate } from '../dates.js';

type SortField =
  | 'symbol'
  | 'account'
  | 'shares'
  | 'price'
  | 'avgCost'
  | 'costBasis'
  | 'marketValue'
  | 'weight'
  | 'periodReturn'
  | 'gainLoss';
type SortDir = 'asc' | 'desc';
const SORT_FIELDS: readonly SortField[] = [
  'symbol',
  'account',
  'shares',
  'price',
  'avgCost',
  'costBasis',
  'marketValue',
  'weight',
  'periodReturn',
  'gainLoss',
];

const INVESTMENT_PERIODS: ReadonlyArray<{ id: InvestmentPeriod; label: string }> = [
  { id: '30d', label: '30D' },
  { id: '60d', label: '60D' },
  { id: '90d', label: '90D' },
  { id: '6m', label: '6M' },
  { id: 'ytd', label: 'YTD' },
  { id: '1y', label: '1Y' },
  { id: '3y', label: '3Y' },
  { id: '5y', label: '5Y' },
];

const SAVINGS_WINDOWS: ReadonlyArray<{ id: InvestmentSavingsWindow; label: string }> = [
  { id: '6m', label: '6M' },
  { id: '12m', label: '12M' },
  { id: 'ytd', label: 'YTD' },
];

function fmtAxisDate(isoDate: string, period: InvestmentPeriod): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const date = new Date(y, m - 1, d);
  if (period === '1y' || period === '3y' || period === '5y') {
    return date.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
  }
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

interface InvestmentsTabProps {
  data: DashboardPayload;
  canMessage: boolean;
  busy?: boolean;
  onRefreshPrices?: () => Promise<void>;
  onLoadInvestmentHistory?: (params: {
    period: InvestmentPeriod;
    accountId: string | null;
    source?: InvestmentHistorySource;
    forceRefresh?: boolean;
  }) => Promise<InvestmentPerformanceResponse>;
  onLoadInvestmentSavings?: (params: {
    window: InvestmentSavingsWindow;
    accountId: string | null;
  }) => Promise<InvestmentSavingsSummary>;
  onDrillDown?: (opts: { label: string; transactionIds: string[] }) => void;
  onAskAi: (prompt: string) => void;
  fmtMoney: (value: number, showSign?: boolean) => string;
  fmtCompact: (value: number) => string;
  fmtSignedPct: (value: number, decimals?: number) => string;
}

export const InvestmentsTab: React.FC<InvestmentsTabProps> = ({
  data,
  canMessage,
  busy = false,
  onRefreshPrices,
  onLoadInvestmentHistory,
  onLoadInvestmentSavings,
  onDrillDown,
  onAskAi,
  fmtMoney,
  fmtCompact,
  fmtSignedPct,
}) => {
  const [perfRef, perfWidth] = useChartWidth(680);
  const [savingsRef, savingsWidth] = useChartWidth(680);
  const gradId = useId();
  const [refreshingPrices, setRefreshingPrices] = useState<boolean>(false);
  const [accountFilter, setAccountFilter] = usePersistedState<string>(
    'investments.accountId',
    'all',
    isString,
  );
  const [holdingSearch, setHoldingSearch] = useState<string>('');
  const [groupBySymbol, setGroupBySymbol] = usePersistedState<boolean>(
    'investments.groupBySymbol',
    false,
    isBool,
  );
  const [hideZeroPositions, setHideZeroPositions] = usePersistedState<boolean>(
    'investments.hideZeroPositions',
    true,
    isBool,
  );
  const [sort, setSort] = usePersistedState<{ field: SortField; dir: SortDir }>(
    'investments.sort',
    { field: 'marketValue', dir: 'desc' },
    sortState(SORT_FIELDS),
  );

  const [selectedPeriod, setSelectedPeriod] = usePersistedState<InvestmentPeriod>(
    'investments.period',
    '90d',
    oneOf(INVESTMENT_PERIODS.map((p) => p.id)),
  );
  // null = automatic source (stored as null since JSON has no undefined).
  const [storedHistorySource, setStoredHistorySource] = usePersistedState<InvestmentHistorySource | null>(
    'investments.historySource',
    null,
    (v): v is InvestmentHistorySource | null => v === null || v === 'market' || v === 'snapshots',
  );
  const historySource = storedHistorySource ?? undefined;
  const setHistorySource = useCallback(
    (next: InvestmentHistorySource | undefined) => setStoredHistorySource(next ?? null),
    [setStoredHistorySource],
  );
  const [showBenchmark, setShowBenchmark] = usePersistedState<boolean>(
    'investments.showBenchmark',
    true,
    isBool,
  );
  const [allocMode, setAllocMode] = usePersistedState<'ticker' | 'accountType'>(
    'investments.allocationMode',
    'ticker',
    oneOf(['ticker', 'accountType'] as const),
  );
  const [performance, setPerformance] = useState<InvestmentPerformanceResponse | null>(null);
  const [loadingHistory, setLoadingHistory] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const reqIdRef = useRef<number>(0);
  const historyCacheRef = useRef<Map<string, InvestmentPerformanceResponse>>(new Map());

  const [savingsWindow, setSavingsWindow] = usePersistedState<InvestmentSavingsWindow>(
    'investments.savingsWindow',
    '6m',
    oneOf(SAVINGS_WINDOWS.map((w) => w.id)),
  );
  const [savingsSummary, setSavingsSummary] = useState<InvestmentSavingsSummary | null>(
    data.investmentSavings ?? null,
  );
  // Rebuilt from the monthly rows, which always carry complete id lists; the summary-level
  // list is a duplicate that the dashboard payload cap may drop.
  const savingsIds = savingsSummary ? savingsSummary.monthlyBreakdown.flatMap((m) => m.transactionIds) : [];
  const [loadingSavings, setLoadingSavings] = useState<boolean>(false);
  const [savingsError, setSavingsError] = useState(false);
  const [savingsRetry, setSavingsRetry] = useState(0);
  const savingsCacheRef = useRef<Map<string, InvestmentSavingsSummary>>(new Map());

  // Without positions (manual balances only), sections that have nothing to show are left out.
  // They stay once a different period is picked, so its controls do not vanish.
  const noPositions = data.holdings.length === 0;
  const emptyPerformance = noPositions && selectedPeriod === '90d' && !historyError
    && performance !== null && performance.points.length < 2;
  const emptySavings = noPositions && savingsWindow === '6m' && !savingsError && savingsSummary !== null
    && savingsSummary.contributionCount === 0 && savingsSummary.withdrawalCount === 0;
  const shownAllocMode = noPositions ? 'accountType' : allocMode;

  // Collapsible states for Investments tab cards
  const [performanceCollapsed, setPerformanceCollapsed] = usePersistedState<boolean>(
    'investments.performanceCollapsed',
    false,
    isBool,
  );
  const [savingsCollapsed, setSavingsCollapsed] = usePersistedState<boolean>(
    'investments.savingsCollapsed',
    false,
    isBool,
  );
  const [allocationCollapsed, setAllocationCollapsed] = usePersistedState<boolean>(
    'investments.allocationCollapsed',
    false,
    isBool,
  );
  const [dividendsCollapsed, setDividendsCollapsed] = usePersistedState<boolean>(
    'investments.dividendsCollapsed',
    false,
    isBool,
  );
  const [positionsCollapsed, setPositionsCollapsed] = usePersistedState<boolean>(
    'investments.positionsCollapsed',
    false,
    isBool,
  );

  useEffect(() => {
    let cancelled = false;
    setSavingsError(false);
    setLoadingSavings(false);
    if (savingsWindow === '6m' && accountFilter === 'all' && data.investmentSavings) {
      setSavingsSummary(data.investmentSavings);
      return;
    }
    if (!onLoadInvestmentSavings) return;
    const cacheKey = `${data.mode}|${data.asOf}|${accountFilter}|${savingsWindow}`;
    const cached = savingsCacheRef.current.get(cacheKey);
    if (cached) {
      setSavingsSummary(cached);
      return;
    }
    setSavingsSummary(null);
    setLoadingSavings(true);
    void onLoadInvestmentSavings({
      window: savingsWindow,
      accountId: accountFilter === 'all' ? null : accountFilter,
    })
      .then((res) => {
        if (cancelled) return;
        if (res?.window !== savingsWindow || res.accountId !== (accountFilter === 'all' ? null : accountFilter)) {
          throw new Error('Missing savings summary');
        }
        if (savingsCacheRef.current.size > 32) savingsCacheRef.current.clear();
        savingsCacheRef.current.set(cacheKey, res);
        setSavingsSummary(res);
      })
      .catch(() => {
        if (!cancelled) setSavingsError(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingSavings(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    savingsWindow,
    savingsRetry,
    accountFilter,
    data.mode,
    data.asOf,
    data.investmentSavings,
    onLoadInvestmentSavings,
  ]);

  const triggerSavingsDrill = (label: string, transactionIds: string[]) => {
    if (!onDrillDown || !transactionIds || transactionIds.length === 0) return;
    onDrillDown({ label, transactionIds });
  };

  const loadHistory = useCallback(
    async (forceRefresh = false) => {
      if (!onLoadInvestmentHistory) return;
      // A cache hit also supersedes any slower request for the previous period.
      const reqId = ++reqIdRef.current;
      setHistoryError(false);
      setHoverIdx(null);
      const cacheKey = `${data.mode}|${data.asOf}|${accountFilter}|${selectedPeriod}|${historySource ?? 'auto'}`;
      if (forceRefresh) {
        historyCacheRef.current.clear();
      } else {
        const cached = historyCacheRef.current.get(cacheKey);
        if (cached) {
          setPerformance(cached);
          setLoadingHistory(false);
          return;
        }
      }
      setPerformance(null);
      setLoadingHistory(true);
      try {
        const res = await onLoadInvestmentHistory({
          period: selectedPeriod,
          accountId: accountFilter === 'all' ? null : accountFilter,
          source: historySource,
          forceRefresh,
        });
        if (reqId !== reqIdRef.current) return;
        if (res?.period !== selectedPeriod || res.accountId !== (accountFilter === 'all' ? null : accountFilter)) {
          throw new Error('Missing investment history');
        }
        if (historyCacheRef.current.size > 64) {
          historyCacheRef.current.clear();
        }
        historyCacheRef.current.set(cacheKey, res);
        setPerformance(res);
      } catch {
        if (reqId === reqIdRef.current) setHistoryError(true);
      } finally {
        if (reqId === reqIdRef.current) {
          setLoadingHistory(false);
        }
      }
    },
    [onLoadInvestmentHistory, data.mode, data.asOf, selectedPeriod, accountFilter, historySource],
  );

  useEffect(() => {
    void loadHistory(false);
  }, [loadHistory, data.mode, data.holdings.length]);

  const investmentAccounts = useMemo(
    () => data.accounts.filter((a) => a.type === 'investment'),
    [data.accounts],
  );

  // Reset the chart source and search when switching Demo <-> Live, but not on mount, so the
  // remembered source survives reopening the tab.
  const prevModeRef = useRef(data.mode);
  useEffect(() => {
    if (prevModeRef.current !== data.mode) {
      prevModeRef.current = data.mode;
      setHistorySource(undefined);
      setHoldingSearch('');
    }
    if (accountFilter !== 'all' && !investmentAccounts.some((a) => a.accountId === accountFilter)) {
      setAccountFilter('all');
    }
  }, [data.mode, investmentAccounts, accountFilter]);

  const zeroPositionCount = useMemo(
    () => data.holdings.filter((h) => h.shares === 0 && h.marketValue === 0).length,
    [data.holdings],
  );

  const filteredHoldings = useMemo(() => {
    const q = holdingSearch.trim().toLowerCase();
    return data.holdings.filter((h) => {
      if (accountFilter !== 'all' && h.accountId !== accountFilter) return false;
      if (hideZeroPositions && h.shares === 0 && h.marketValue === 0) return false;
      if (q && !h.symbol.toLowerCase().includes(q) && !h.description.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data.holdings, accountFilter, hideZeroPositions, holdingSearch]);

  const displayRows = useMemo(() => {
    if (!groupBySymbol) return filteredHoldings;

    const grouped = new Map<string, FinanceHolding>();
    for (const h of filteredHoldings) {
      const key = h.symbol.trim().toUpperCase();
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, {
          ...h,
          accountName: 'All Accounts',
          institutionName: h.institutionName,
        });
      } else {
        const shares = existing.shares + h.shares;
        const marketValue = existing.marketValue + h.marketValue;
        // A combined basis is only known when every lot has one; otherwise one lot's basis would
        // be compared against every lot's market value and overstate the gain.
        const costBasis =
          existing.costBasis != null && h.costBasis != null
            ? existing.costBasis + h.costBasis
            : null;
        const gainLoss = costBasis != null ? marketValue - costBasis : null;
        const gainLossPct =
          costBasis != null && costBasis > 0 && gainLoss != null
            ? (gainLoss / costBasis) * 100
            : null;
        grouped.set(key, {
          ...existing,
          accountName: `${existing.accountName.includes('+') ? existing.accountName : 'Multiple Accounts'}`,
          shares,
          marketValue,
          costBasis,
          purchasePrice: costBasis != null && shares > 0 ? costBasis / shares : null,
          gainLoss,
          gainLossPct,
          currentPrice: existing.currentPrice ?? h.currentPrice ?? null,
          dayChange: existing.dayChange ?? h.dayChange ?? null,
          dayChangePct: existing.dayChangePct ?? h.dayChangePct ?? null,
          priceUpdatedAt: existing.priceUpdatedAt ?? h.priceUpdatedAt ?? null,
          priceSource: existing.priceSource ?? h.priceSource ?? null,
        });
      }
    }
    return [...grouped.values()];
  }, [filteredHoldings, groupBySymbol]);

  const totals = useMemo(() => {
    const marketValue = filteredHoldings.reduce((s, h) => s + h.marketValue, 0);
    const withBasis = filteredHoldings.filter((h) => h.costBasis != null && h.costBasis > 0);
    const costBasis = withBasis.reduce((s, h) => s + (h.costBasis ?? 0), 0);
    const mvWithBasis = withBasis.reduce((s, h) => s + h.marketValue, 0);
    const gainLoss = mvWithBasis - costBasis;
    const gainLossPct = costBasis > 0 ? (gainLoss / costBasis) * 100 : 0;
    const withDayChange = filteredHoldings.filter((h) => h.dayChange != null && h.shares !== 0);
    const dayChangeTotal = withDayChange.reduce(
      (s, h) => s + (h.dayChange ?? 0) * h.shares,
      0,
    );
    const dayPrevBase = withDayChange.reduce(
      (s, h) => s + (h.marketValue - (h.dayChange ?? 0) * h.shares),
      0,
    );
    const dayChangePct = dayPrevBase > 0 ? (dayChangeTotal / dayPrevBase) * 100 : null;
    return {
      marketValue,
      costBasis,
      gainLoss,
      gainLossPct,
      hasBasis: withBasis.length > 0 && costBasis > 0,
      hasDayChange: withDayChange.length > 0,
      dayChangeTotal,
      dayChangePct,
    };
  }, [filteredHoldings]);

  const subtypeBreakdown = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of investmentAccounts) {
      if (accountFilter !== 'all' && a.accountId !== accountFilter) continue;
      const label = (a.subtype || 'brokerage').toUpperCase();
      map.set(label, (map.get(label) ?? 0) + a.currentBalance);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [investmentAccounts, accountFilter]);

  const periodReturnByHoldingId = useMemo(() => {
    const map = new Map<string, HoldingPeriodReturn>();
    if (!performance) return map;
    for (const r of performance.holdingReturns) {
      map.set(r.holdingId, r);
    }
    return map;
  }, [performance]);

  const periodReturnBySymbol = useMemo(() => {
    const map = new Map<string, { change: number | null; changePct: number | null }>();
    const agg = new Map<string, { start: number; end: number; hasAll: boolean }>();
    for (const holding of filteredHoldings) {
      const sym = holding.symbol.trim().toUpperCase();
      const r = periodReturnByHoldingId.get(holding.holdingId);
      const cur = agg.get(sym) ?? { start: 0, end: 0, hasAll: true };
      if (r?.startValue != null && r.hasMarketHistory) {
        cur.start += r.startValue;
        cur.end += r.endValue;
      } else {
        cur.hasAll = false;
      }
      agg.set(sym, cur);
    }
    for (const [sym, v] of agg.entries()) {
      if (v.hasAll && v.start > 0) {
        const change = v.end - v.start;
        map.set(sym, { change, changePct: (change / v.start) * 100 });
      } else {
        map.set(sym, { change: null, changePct: null });
      }
    }
    return map;
  }, [filteredHoldings, periodReturnByHoldingId]);

  const getHoldingPeriodReturn = useCallback(
    (h: FinanceHolding): { change: number | null; changePct: number | null } => {
      if (groupBySymbol) {
        return periodReturnBySymbol.get(h.symbol.trim().toUpperCase()) ?? { change: null, changePct: null };
      }
      const r = periodReturnByHoldingId.get(h.holdingId);
      return r ? { change: r.change, changePct: r.changePct } : { change: null, changePct: null };
    },
    [groupBySymbol, periodReturnByHoldingId, periodReturnBySymbol],
  );

  const sortedRows = useMemo(() => {
    const list = [...displayRows];
    list.sort((a, b) => {
      const mul = sort.dir === 'asc' ? 1 : -1;
      const avgA = a.costBasis != null && a.shares > 0 ? a.costBasis / a.shares : -1;
      const avgB = b.costBasis != null && b.shares > 0 ? b.costBasis / b.shares : -1;
      switch (sort.field) {
        case 'symbol':
          return mul * a.symbol.localeCompare(b.symbol);
        case 'account':
          return mul * a.accountName.localeCompare(b.accountName);
        case 'shares':
          return mul * (a.shares - b.shares);
        case 'price':
          return mul * ((a.currentPrice ?? -1) - (b.currentPrice ?? -1));
        case 'avgCost':
          return mul * (avgA - avgB);
        case 'costBasis':
          return mul * ((a.costBasis ?? -1) - (b.costBasis ?? -1));
        case 'weight':
        case 'marketValue':
          return mul * (a.marketValue - b.marketValue);
        case 'periodReturn': {
          const retA = getHoldingPeriodReturn(a).changePct ?? -Infinity;
          const retB = getHoldingPeriodReturn(b).changePct ?? -Infinity;
          return mul * (retA - retB);
        }
        case 'gainLoss':
          return mul * ((a.gainLoss ?? -Infinity) - (b.gainLoss ?? -Infinity));
        default:
          return 0;
      }
    });
    return list;
  }, [displayRows, sort, getHoldingPeriodReturn]);

  const toggleSort = (field: SortField) => {
    setSort((prev) =>
      prev.field === field
        ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { field, dir: field === 'symbol' || field === 'account' ? 'asc' : 'desc' },
    );
  };

  const renderSortIcon = (field: SortField) => {
    if (sort.field !== field) return <ArrowUpDown size={11} style={{ opacity: 0.4 }} />;
    return sort.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />;
  };

  const handleExportCsv = () => {
    const headers = [
      'Symbol',
      'Description',
      'Account',
      'Shares',
      'Price',
      'Day Change %',
      'Avg Cost',
      'Cost Basis',
      'Market Value',
      'Weight %',
      `${performance?.periodLabel ?? selectedPeriod.toUpperCase()} Return`,
      `${performance?.periodLabel ?? selectedPeriod.toUpperCase()} Return %`,
      'Gain / Loss',
      'Gain / Loss %',
    ];
    const rows = sortedRows.map((h) => {
      const avgCost = h.costBasis != null && h.shares > 0 ? h.costBasis / h.shares : null;
      const weight = totals.marketValue > 0 ? (h.marketValue / totals.marketValue) * 100 : 0;
      const pRet = getHoldingPeriodReturn(h);
      return [
        csvCell(h.symbol),
        csvCell(h.description),
        csvCell(`${h.institutionName} - ${h.accountName}`),
        csvCell(h.shares),
        csvCell(h.currentPrice, 2),
        csvCell(h.dayChangePct, 2),
        csvCell(avgCost, 2),
        csvCell(h.costBasis, 2),
        csvCell(h.marketValue, 2),
        csvCell(weight, 2),
        csvCell(pRet.change, 2),
        csvCell(pRet.changePct, 2),
        csvCell(h.gainLoss, 2),
        csvCell(h.gainLossPct, 2),
      ].join(',');
    });
    const csv = [headers.map((h) => csvCell(h)).join(','), ...rows].join('\n');
    downloadCsv(csv, `investments-${localDateStamp()}.csv`);
  };

  return (
    <div>
      <div className="pf-kpi-grid" style={{ marginBottom: 16 }}>
        <div className="pf-kpi">
          <div className="pf-kpi-label">Investment Account Balances</div>
          <div className="pf-kpi-value">{fmtMoney(data.summary.investmentsTotal)}</div>
          <InvestmentBalanceSources data={data} formatMoney={fmtMoney} />
          {accountFilter !== 'all' && <div className="pf-kpi-sub">Total across all investment accounts</div>}
        </div>
        {!noPositions && (
        <div className="pf-kpi">
          <div className="pf-kpi-label">Tracked Holdings Value</div>
          <div className="pf-kpi-value">{fmtMoney(totals.marketValue)}</div>
          <div className="pf-kpi-sub">{sortedRows.length} positions shown · position data only</div>
        </div>
        )}
        {totals.hasDayChange && (
          <div className="pf-kpi">
            <div className="pf-kpi-label">Day&apos;s Change</div>
            <div
              className={`pf-kpi-value ${totals.dayChangeTotal >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
            >
              {fmtMoney(totals.dayChangeTotal, true)}
            </div>
            <div className="pf-kpi-sub">
              {totals.dayChangePct != null && `${fmtSignedPct(totals.dayChangePct, 2)} `}for positions with live quotes
            </div>
          </div>
        )}
        {totals.hasBasis && (
          <div className="pf-kpi">
            <div className="pf-kpi-label">Unrealized Gain / Loss</div>
            <div
              className={`pf-kpi-value ${totals.gainLoss >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
            >
              {fmtMoney(totals.gainLoss, true)}
            </div>
            <div className="pf-kpi-sub">
              {fmtSignedPct(totals.gainLossPct, 2)} on positions with known cost basis ({fmtMoney(totals.costBasis)})
            </div>
          </div>
        )}
      </div>

      {/* Investment Performance Over Time */}
      {onLoadInvestmentHistory && !emptyPerformance && (
        <div className="pf-card" style={{ marginBottom: 16 }}>
          <div
            className="pf-card-header"
            style={{ flexWrap: 'wrap', gap: 8, marginBottom: performanceCollapsed ? 0 : undefined }}
          >
            <h3 className="pf-card-title">
              <button
                type="button"
                className="pf-card-title pf-card-toggle"
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  color: 'inherit',
                  font: 'inherit',
                }}
                aria-expanded={!performanceCollapsed}
                aria-controls="pf-inv-performance-body"
                onClick={() => setPerformanceCollapsed((v) => !v)}
              >
                {performanceCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                <TrendingUp size={15} /> Investment Performance
                {loadingHistory && (
                  <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--pf-text-subtle)', marginLeft: 6 }}>
                    Loading…
                  </span>
                )}
              </button>
            </h3>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <div className="pf-period-bar">
                {INVESTMENT_PERIODS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`pf-btn pf-btn-sm ${selectedPeriod === p.id ? 'pf-btn-primary' : ''}`}
                    onClick={() => setSelectedPeriod(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {performance?.hasSnapshotsInPeriod && performance.coveredHoldingsCount > 0 && (
                <div className="pf-period-bar" style={{ marginLeft: 4 }}>
                  <button
                    type="button"
                    className={`pf-btn pf-btn-sm ${(historySource ?? performance.source) === 'market' ? 'pf-btn-primary' : ''}`}
                    onClick={() => setHistorySource('market')}
                    title="Historical prices for current holdings with market history"
                  >
                    Market History
                  </button>
                  <button
                    type="button"
                    className={`pf-btn pf-btn-sm ${(historySource ?? performance.source) === 'snapshots' ? 'pf-btn-primary' : ''}`}
                    onClick={() => setHistorySource('snapshots')}
                    title="Recorded balances from synced and manual investment accounts"
                  >
                    Snapshots
                  </button>
                </div>
              )}
              {performance?.benchmarkSymbol && (
                <button
                  type="button"
                  className={`pf-btn pf-btn-sm ${showBenchmark ? 'pf-btn-primary' : ''}`}
                  onClick={() => setShowBenchmark((v) => !v)}
                  title="Overlay S&P 500 (SPY) normalized to your portfolio starting value"
                >
                  vs. S&amp;P 500 (SPY)
                </button>
              )}
            </div>
          </div>

          {!performanceCollapsed && (
            <div id="pf-inv-performance-body">
          <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
            Market History tracks positions reported by SimpleFIN in Live Mode. Snapshots use recorded account balances,
            including manual accounts with saved balances. Balance changes can include deposits and withdrawals.
          </div>
          {historyError ? (
            <div role="alert" className="pf-banner pf-banner-warn">
              Could not load investment performance for this period.
              <button className="pf-btn pf-btn-sm" onClick={() => void loadHistory()}>Retry</button>
            </div>
          ) : !performance || performance.points.length < 2 ? (
            <div className="pf-empty">
              {loadingHistory
                ? 'Loading historical investment performance…'
                : 'No historical price or snapshot data available for this period yet.'}
            </div>
          ) : (
            (() => {
              const pts = performance.points;
              const activePt = hoverIdx != null && pts[hoverIdx] ? pts[hoverIdx] : pts[pts.length - 1];
              const isHovering = hoverIdx != null && pts[hoverIdx] != null;
              const displayChange = isHovering ? activePt.changeFromStart : performance.change;
              const displayChangePct = isHovering ? activePt.changeFromStartPct : performance.changePct;
              const isPositive = displayChange >= 0;
              const strokeColor = isPositive ? '#10b981' : '#ef4444';

              const hasBench =
                showBenchmark &&
                Boolean(performance.benchmarkSymbol) &&
                pts.some((p) => p.benchmarkValue != null);
              const values = pts.flatMap((p) =>
                hasBench && p.benchmarkValue != null ? [p.value, p.benchmarkValue] : [p.value],
              );
              const rawMin = Math.min(...values);
              const rawMax = Math.max(...values);
              const span = rawMax - rawMin;
              const pad = span > 0 ? span * 0.14 : Math.max(100, Math.abs(rawMax) * 0.05);
              const yMin = rawMin - pad;
              const yMax = rawMax + pad;
              const yRange = Math.max(1, yMax - yMin);

              const svgW = perfWidth;
              const svgH = 180;
              const padL = 72;
              const padR = 16;
              const padT = 14;
              const padB = 26;
              const plotW = svgW - padL - padR;
              const plotH = svgH - padT - padB;

              const coords = pts.map((pt, i) => {
                const x = padL + (i / (pts.length - 1)) * plotW;
                const y = padT + plotH - ((pt.value - yMin) / yRange) * plotH;
                return { x, y, pt };
              });

              const linePath = coords
                .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
                .join(' ');
              const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
              const benchPath = hasBench
                ? coords
                    .map((c, idx) => {
                      const bv = c.pt.benchmarkValue ?? c.pt.value;
                      const by = padT + plotH - ((bv - yMin) / yRange) * plotH;
                      return `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${by.toFixed(1)}`;
                    })
                    .join(' ')
                : '';
              const yTicks = [yMax, yMin + yRange / 2, yMin];
              const midIdx = Math.floor(pts.length / 2);
              const hoverCoord = hoverIdx != null && coords[hoverIdx] ? coords[hoverIdx] : null;

              const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
                // The SVG transform accounts for the viewBox scale and centered margins.
                const transform = e.currentTarget.getScreenCTM();
                if (!transform) return;
                const { x: relX } = new DOMPoint(e.clientX, e.clientY).matrixTransform(transform.inverse());
                const clamped = Math.max(padL, Math.min(svgW - padR, relX));
                const ratio = (clamped - padL) / plotW;
                const idx = Math.round(ratio * (pts.length - 1));
                setHoverIdx(Math.max(0, Math.min(pts.length - 1, idx)));
              };

              return (
                <div ref={perfRef}>
                  <div className="pf-perf-summary">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                          {fmtMoney(activePt.value)}
                        </span>
                        <span
                          className={isPositive ? 'pf-positive' : 'pf-danger-text'}
                          style={{ fontSize: 13.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                        >
                          {fmtMoney(displayChange, true)} ({fmtSignedPct(displayChangePct, 2)})
                        </span>
                        {performance.source === 'snapshots' && (
                          <span
                            className="pf-badge pf-badge-neutral"
                            title="Recorded account balances: deposits and withdrawals are included in this change, so it is not an investment return."
                          >
                            Balance change, incl. deposits
                          </span>
                        )}
                        {performance.annualizedPct != null && !isHovering && (
                          <span className="pf-badge pf-badge-neutral">
                            CAGR {fmtSignedPct(performance.annualizedPct, 2)}
                          </span>
                        )}
                        {hasBench && (isHovering ? activePt.benchmarkChangePct : performance.benchmarkChangePct) != null && (
                          <span className="pf-badge pf-badge-indigo">
                            SPY {fmtSignedPct((isHovering ? activePt.benchmarkChangePct : performance.benchmarkChangePct) ?? 0, 2)}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--pf-text-muted)', marginTop: 2 }}>
                        {isHovering
                          ? `As of ${friendlyDate(activePt.date)} · vs. ${friendlyDate(performance.startDate)}`
                          : `${performance.periodLabel} (${friendlyDate(performance.startDate)} → ${friendlyDate(performance.endDate)})`}
                      </div>
                    </div>
                    <div className="pf-perf-meta">
                      <span>Start: <strong>{fmtCompact(performance.startValue)}</strong></span>
                      <span>Low: <strong>{fmtCompact(performance.lowValue)}</strong></span>
                      <span>High: <strong>{fmtCompact(performance.highValue)}</strong></span>
                      {performance.maxDrawdownPct < -0.5 && (
                        <span className="pf-danger-text">
                          Max Drawdown: <strong>{performance.maxDrawdownPct.toFixed(1)}%</strong>
                        </span>
                      )}
                    </div>
                  </div>

                  <svg
                    viewBox={`0 0 ${svgW} ${svgH}`}
                    style={{ width: '100%', height: 180, display: 'block', cursor: 'crosshair' }}
                    role="img"
                    aria-label={`Investment performance over ${performance.periodLabel}`}
                    onMouseMove={handleMouseMove}
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <defs>
                      <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={strokeColor} stopOpacity="0.24" />
                        <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
                      </linearGradient>
                    </defs>

                    {yTicks.map((val, idx) => {
                      const y = padT + (idx / (yTicks.length - 1)) * plotH;
                      return (
                        <g key={idx}>
                          <line
                            x1={padL}
                            y1={y}
                            x2={svgW - padR}
                            y2={y}
                            stroke="currentColor"
                            strokeOpacity={0.12}
                            strokeDasharray="3 3"
                          />
                          <text
                            x={padL - 8}
                            y={y + 3.5}
                            textAnchor="end"
                            fontSize="10.5"
                            fill="currentColor"
                            opacity={0.62}
                          >
                            {fmtCompact(val)}
                          </text>
                        </g>
                      );
                    })}

                    <path d={areaPath} fill={`url(#${gradId})`} />
                    {hasBench && benchPath && (
                      <path
                        d={benchPath}
                        fill="none"
                        stroke="#6366f1"
                        strokeWidth={1.7}
                        strokeDasharray="4 4"
                        strokeOpacity={0.85}
                      />
                    )}
                    <path
                      d={linePath}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={2.2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />

                    {hoverCoord && (
                      <g>
                        <line
                          x1={hoverCoord.x}
                          y1={padT}
                          x2={hoverCoord.x}
                          y2={padT + plotH}
                          stroke="currentColor"
                          strokeOpacity={0.35}
                          strokeDasharray="3 3"
                        />
                        <circle
                          cx={hoverCoord.x}
                          cy={hoverCoord.y}
                          r={4.5}
                          fill={strokeColor}
                          stroke="var(--pf-surface)"
                          strokeWidth={2}
                        />
                      </g>
                    )}

                    <text
                      x={padL}
                      y={svgH - 6}
                      textAnchor="start"
                      fontSize="10.5"
                      fill="currentColor"
                      opacity={0.65}
                    >
                      {fmtAxisDate(pts[0].date, performance.period)}
                    </text>
                    {pts.length >= 3 && (
                      <text
                        x={coords[midIdx].x}
                        y={svgH - 6}
                        textAnchor="middle"
                        fontSize="10.5"
                        fill="currentColor"
                        opacity={0.65}
                      >
                        {fmtAxisDate(pts[midIdx].date, performance.period)}
                      </text>
                    )}
                    <text
                      x={svgW - padR}
                      y={svgH - 6}
                      textAnchor="end"
                      fontSize="10.5"
                      fill="currentColor"
                      opacity={0.65}
                    >
                      {fmtAxisDate(pts[pts.length - 1].date, performance.period)}
                    </text>
                  </svg>

                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--pf-text-subtle)', marginTop: 4 }}>
                    <span>
                      {performance.source === 'market'
                        ? `Historical prices for ${performance.coveredHoldingsCount}/${performance.totalHoldingsCount} positions. Positions without price history use their saved value.`
                        : `Based on ${performance.snapshotCountInPeriod} recorded investment balance snapshot(s).`}
                    </span>
                    {(() => {
                      const quoted = performance.holdingReturns.filter(
                        (r) => r.hasMarketHistory && r.changePct != null,
                      );
                      if (quoted.length < 2) return null;
                      const sorted = [...quoted].sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));
                      const best = sorted[0];
                      const worst = sorted[sorted.length - 1];
                      return (
                        <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                          <span className={`pf-badge ${(best.changePct ?? 0) >= 0 ? 'pf-badge-live' : 'pf-badge-neutral'}`}>
                            Top Gainer: {best.symbol} ({fmtSignedPct(best.changePct ?? 0, 1)})
                          </span>
                          <span className={`pf-badge ${(worst.changePct ?? 0) < 0 ? 'pf-badge-danger' : 'pf-badge-neutral'}`}>
                            Laggard: {worst.symbol} ({fmtSignedPct(worst.changePct ?? 0, 1)})
                          </span>
                        </span>
                      );
                    })()}
                  </div>
                </div>
              );
            })()
          )}
            </div>
          )}
        </div>
      )}

      {/* Monthly Saving Summary */}
      {(savingsSummary || onLoadInvestmentSavings) && !emptySavings && (
        <div className="pf-card" style={{ marginBottom: 16 }}>
          <div
            className="pf-card-header"
            style={{ flexWrap: 'wrap', gap: 8, marginBottom: savingsCollapsed ? 0 : undefined }}
          >
            <h3 className="pf-card-title">
              <button
                type="button"
                className="pf-card-title pf-card-toggle"
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  color: 'inherit',
                  font: 'inherit',
                }}
                aria-expanded={!savingsCollapsed}
                aria-controls="pf-inv-savings-body"
                onClick={() => setSavingsCollapsed((v) => !v)}
              >
                {savingsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                <PiggyBank size={15} /> Monthly Saving Summary
                {loadingSavings && (
                  <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--pf-text-subtle)', marginLeft: 6 }}>
                    Loading…
                  </span>
                )}
              </button>
            </h3>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <div className="pf-period-bar">
                {SAVINGS_WINDOWS.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={`pf-btn pf-btn-sm ${savingsWindow === w.id ? 'pf-btn-primary' : ''}`}
                    onClick={() => setSavingsWindow(w.id)}
                  >
                    {w.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {!savingsCollapsed && (
            <div id="pf-inv-savings-body">
          <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
            Contributions and withdrawals detected in synced and CSV-imported transactions for the selected accounts.
          </div>
          {savingsError ? (
            <div role="alert" className="pf-banner pf-banner-warn">
              Could not load savings for this window.
              <button className="pf-btn pf-btn-sm" onClick={() => setSavingsRetry(n => n + 1)}>Retry</button>
            </div>
          ) : !savingsSummary ? null : savingsSummary.contributionCount === 0 && savingsSummary.withdrawalCount === 0 ? (
            <div className="pf-empty">
              No investment contributions or withdrawals were detected for the selected window or account.
            </div>
          ) : (
            <div>
              <div className="pf-kpi-grid" style={{ marginBottom: 14 }}>
                <div className="pf-kpi">
                  <div className="pf-kpi-label">Avg Monthly Saved</div>
                  <div
                    className={`pf-kpi-value ${savingsSummary.avgMonthlyNetSaved >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
                  >
                    {fmtMoney(savingsSummary.avgMonthlyNetSaved)}
                    <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--pf-text-subtle)' }}>
                      /mo
                    </span>
                  </div>
                  <div className="pf-kpi-sub">
                    Avg {fmtCompact(savingsSummary.avgMonthlyContribution)}/mo in · {savingsSummary.monthsMeasured} mo
                  </div>
                </div>

                <div className="pf-kpi">
                  <div className="pf-kpi-label">This Month</div>
                  <div
                    className={`pf-kpi-value ${savingsSummary.currentMonthNetSaved >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
                  >
                    {fmtMoney(savingsSummary.currentMonthNetSaved, true)}
                  </div>
                  <div className="pf-kpi-sub">
                    {fmtCompact(savingsSummary.currentMonthContributions)} in
                    {savingsSummary.currentMonthWithdrawals > 0
                      ? ` · ${fmtCompact(savingsSummary.currentMonthWithdrawals)} out`
                      : ''}
                  </div>
                </div>

                <div
                  className="pf-kpi"
                  style={
                    onDrillDown && savingsIds.length > 0
                      ? { cursor: 'pointer' }
                      : undefined
                  }
                  title={
                    onDrillDown && savingsIds.length > 0
                      ? 'Click to view matching investment contributions and withdrawals'
                      : undefined
                  }
                  onClick={() =>
                    triggerSavingsDrill(
                      `Investment Savings (${savingsWindow.toUpperCase()})`,
                      savingsIds,
                    )
                  }
                >
                  <div className="pf-kpi-label">Total Contributed</div>
                  <div className="pf-kpi-value pf-positive">
                    {fmtMoney(savingsSummary.totalContributions)}
                  </div>
                  <div className="pf-kpi-sub">
                    {savingsSummary.contributionCount} deposit{savingsSummary.contributionCount === 1 ? '' : 's'}
                  </div>
                </div>

                <div
                  className="pf-kpi"
                  style={
                    onDrillDown && savingsIds.length > 0
                      ? { cursor: 'pointer' }
                      : undefined
                  }
                  title={
                    onDrillDown && savingsIds.length > 0
                      ? 'Click to view matching investment contributions and withdrawals'
                      : undefined
                  }
                  onClick={() =>
                    triggerSavingsDrill(
                      `Investment Savings (${savingsWindow.toUpperCase()})`,
                      savingsIds,
                    )
                  }
                >
                  <div className="pf-kpi-label">Net Saved</div>
                  <div
                    className={`pf-kpi-value ${savingsSummary.totalNetSaved >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
                  >
                    {fmtMoney(savingsSummary.totalNetSaved, true)}
                  </div>
                  <div className="pf-kpi-sub">
                    Withdrawn {fmtCompact(savingsSummary.totalWithdrawals)} ({savingsSummary.withdrawalCount})
                  </div>
                </div>
              </div>

              {savingsSummary.monthlyBreakdown.length > 0 && (() => {
                const pts = savingsSummary.monthlyBreakdown;
                const hasWithdrawals = pts.some((p) => p.withdrawals > 0);
                const maxVal = Math.max(
                  1,
                  ...pts.map((p) => Math.max(p.contributions, p.withdrawals)),
                );
                const svgW = savingsWidth;
                const svgH = 120;
                const padL = 56;
                const padR = 12;
                const padT = 10;
                const padB = 22;
                const plotW = svgW - padL - padR;
                const plotH = svgH - padT - padB;
                const slotW = plotW / pts.length;
                const barW = Math.min(28, Math.max(8, slotW * (hasWithdrawals ? 0.34 : 0.52)));

                // Month labels need about 44px each; on narrow screens label every few months.
                const labelEvery = Math.max(1, Math.ceil(44 / slotW));

                return (
                  <div ref={savingsRef}>
                  <svg
                    viewBox={`0 0 ${svgW} ${svgH}`}
                    style={{ width: '100%', height: 120, display: 'block', marginBottom: 12 }}
                    role="img"
                    aria-label="Monthly investment contributions and withdrawals"
                  >
                    {[1, 0.5, 0].map((frac, idx) => {
                      const y = padT + plotH * (1 - frac);
                      return (
                        <g key={idx}>
                          <line
                            x1={padL}
                            y1={y}
                            x2={svgW - padR}
                            y2={y}
                            stroke="currentColor"
                            strokeOpacity={0.12}
                            strokeDasharray="3 3"
                          />
                          <text
                            x={padL - 6}
                            y={y + 3.5}
                            textAnchor="end"
                            fontSize="10"
                            fill="currentColor"
                            opacity={0.62}
                          >
                            {fmtCompact(maxVal * frac)}
                          </text>
                        </g>
                      );
                    })}
                    {pts.map((p, idx) => {
                      const centerX = padL + idx * slotW + slotW / 2;
                      const cH = (p.contributions / maxVal) * plotH;
                      const wH = (p.withdrawals / maxVal) * plotH;
                      const cX = hasWithdrawals ? centerX - barW - 1.5 : centerX - barW / 2;
                      const wX = centerX + 1.5;
                      return (
                        <g key={p.month}>
                          {p.contributions > 0 && (
                            <rect
                              x={cX}
                              y={padT + plotH - cH}
                              width={barW}
                              height={Math.max(2, cH)}
                              rx={3}
                              fill="#10b981"
                              opacity={0.9}
                            >
                              <title>{`${p.label} Contributed: ${fmtMoney(p.contributions)}`}</title>
                            </rect>
                          )}
                          {hasWithdrawals && p.withdrawals > 0 && (
                            <rect
                              x={wX}
                              y={padT + plotH - wH}
                              width={barW}
                              height={Math.max(2, wH)}
                              rx={3}
                              fill="#ef4444"
                              opacity={0.85}
                            >
                              <title>{`${p.label} Withdrawn: ${fmtMoney(p.withdrawals)}`}</title>
                            </rect>
                          )}
                          {(pts.length - 1 - idx) % labelEvery === 0 && (
                            <text
                              x={centerX}
                              y={svgH - 5}
                              textAnchor="middle"
                              fontSize="10"
                              fill="currentColor"
                              opacity={0.68}
                            >
                              {p.label}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                  </div>
                );
              })()}

              <div className="pf-table-wrap">
                <table className="pf-table pf-stack">
                  <thead>
                    <tr>
                      <th>Month</th>
                      <th style={{ textAlign: 'right' }}>Contributed</th>
                      <th style={{ textAlign: 'right' }}>Withdrawn</th>
                      <th style={{ textAlign: 'right' }}>Net Saved</th>
                      <th style={{ textAlign: 'right' }}>Deposits</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...savingsSummary.monthlyBreakdown].reverse().map((m) => {
                      const clickable = Boolean(onDrillDown && m.transactionIds.length > 0);
                      return (
                        <tr
                          key={m.month}
                          className={clickable ? 'pf-table-row-clickable' : undefined}
                          title={
                            clickable
                              ? `Click to view ${m.transactionIds.length} transaction(s) in ${m.label}`
                              : undefined
                          }
                          onClick={() =>
                            clickable &&
                            triggerSavingsDrill(`Investment Savings — ${m.label}`, m.transactionIds)
                          }
                        >
                          <td>
                            <strong>{m.label}</strong>
                            {m.month === savingsSummary.currentMonthKey && (
                              <span
                                className="pf-badge pf-badge-neutral"
                                style={{ marginLeft: 6, fontSize: 10 }}
                              >
                                MTD
                              </span>
                            )}
                          </td>
                          <td
                            style={{ textAlign: 'right' }}
                            className={`pf-amount ${m.contributions > 0 ? 'pf-positive' : ''}`}
                          >
                            {fmtMoney(m.contributions)}
                          </td>
                          <td
                            style={{ textAlign: 'right' }}
                            className={`pf-amount ${m.withdrawals > 0 ? 'pf-danger-text' : ''}`}
                          >
                            {m.withdrawals > 0 ? fmtMoney(m.withdrawals) : '—'}
                          </td>
                          <td
                            style={{ textAlign: 'right' }}
                            className={`pf-amount ${m.netSaved >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
                          >
                            {fmtMoney(m.netSaved, true)}
                          </td>
                          <td style={{ textAlign: 'right', color: 'var(--pf-text-muted)' }}>
                            {m.contributionCount}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {accountFilter === 'all' && savingsSummary.byAccount.length > 1 && (() => {
                const maxAcc = Math.max(
                  1,
                  ...savingsSummary.byAccount.map((a) => a.contributions),
                );
                return (
                  <div style={{ marginTop: 14 }}>
                    <div
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: 'var(--pf-text-muted)',
                        marginBottom: 8,
                      }}
                    >
                      By Investment Account
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {savingsSummary.byAccount.map((a) => {
                        const pct = Math.min(100, Math.max(2, (a.contributions / maxAcc) * 100));
                        const clickable = Boolean(onDrillDown && a.transactionIds.length > 0);
                        return (
                          <div
                            key={a.accountId}
                            style={clickable ? { cursor: 'pointer' } : undefined}
                            onClick={() =>
                              clickable &&
                              triggerSavingsDrill(
                                `Investment Savings — ${a.accountName}`,
                                a.transactionIds,
                              )
                            }
                          >
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                fontSize: 12,
                                marginBottom: 3,
                              }}
                            >
                              <span>
                                <strong>{a.accountName}</strong>
                                <span style={{ color: 'var(--pf-text-subtle)', marginLeft: 6 }}>
                                  {fmtCompact(a.monthlyAverage)}/mo avg
                                </span>
                              </span>
                              <span className="pf-amount pf-positive">
                                {fmtMoney(a.contributions)}
                              </span>
                            </div>
                            <div className="pf-bar-track">
                              <div
                                className="pf-bar-fill"
                                style={{ width: `${pct}%`, background: '#10b981' }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
            </div>
          )}
        </div>
      )}

      {/* Asset Allocation & Dividends */}
      {(filteredHoldings.length > 0 || subtypeBreakdown.length > 0 || (performance?.dividendSummary?.dividendCount ?? 0) > 0) && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns:
              (performance?.dividendSummary?.dividendCount ?? 0) > 0 ? 'repeat(auto-fit, minmax(300px, 1fr))' : '1fr',
            gap: 14,
            marginBottom: 16,
          }}
        >
          {(filteredHoldings.length > 0 || subtypeBreakdown.length > 0) && (() => {
            const palette = ['#10b981', '#6366f1', '#0ea5e9', '#f59e0b', '#ec4899', '#14b8a6', '#8b5cf6', '#64748b'];
            const rawSlices: Array<{ label: string; value: number }> =
              shownAllocMode === 'ticker'
                ? (() => {
                    const m = new Map<string, number>();
                    for (const h of filteredHoldings) {
                      if (h.marketValue <= 0) continue;
                      const k = h.symbol.trim().toUpperCase();
                      m.set(k, (m.get(k) ?? 0) + h.marketValue);
                    }
                    return [...m.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
                  })()
                : subtypeBreakdown.map(([label, value]) => ({ label, value }));

            const totalAlloc = rawSlices.reduce((s, r) => s + r.value, 0);
            const topSlices = rawSlices.slice(0, 6);
            if (rawSlices.length > 6) {
              const otherVal = rawSlices.slice(6).reduce((s, r) => s + r.value, 0);
              if (otherVal > 0) topSlices.push({ label: 'Other', value: otherVal });
            }

            const r = 58;
            const circ = 2 * Math.PI * r;
            let offset = 0;

            return (
              <div className="pf-card">
                <div
                  className="pf-card-header"
                  style={{ flexWrap: 'wrap', gap: 8, marginBottom: allocationCollapsed ? 0 : undefined }}
                >
                  <h3 className="pf-card-title">
                    <button
                      type="button"
                      className="pf-card-title pf-card-toggle"
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        cursor: 'pointer',
                        color: 'inherit',
                        font: 'inherit',
                      }}
                      aria-expanded={!allocationCollapsed}
                      aria-controls="pf-inv-allocation-body"
                      onClick={() => setAllocationCollapsed((v) => !v)}
                    >
                      {allocationCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                      Asset Allocation
                    </button>
                  </h3>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    {!noPositions && <div className="pf-period-bar">
                      <button
                        type="button"
                        className={`pf-btn pf-btn-sm ${shownAllocMode === 'ticker' ? 'pf-btn-primary' : ''}`}
                        onClick={() => setAllocMode('ticker')}
                      >
                        By Ticker
                      </button>
                      <button
                        type="button"
                        className={`pf-btn pf-btn-sm ${shownAllocMode === 'accountType' ? 'pf-btn-primary' : ''}`}
                        onClick={() => setAllocMode('accountType')}
                      >
                        By Account Type
                      </button>
                    </div>}
                  </div>
                </div>
                {!allocationCollapsed && (
                  <div id="pf-inv-allocation-body">
                <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
                  {shownAllocMode === 'ticker'
                    ? 'Uses tracked positions with positive market value. Manual account balances appear under By Account Type.'
                    : 'Uses saved balances for synced and manual investment accounts in the account filter.'}
                </div>
                {rawSlices.length === 0 && <div className="pf-empty">No positions with positive market value in this view.</div>}
                {rawSlices.length > 0 && <div className="pf-donut-layout">
                  <svg viewBox="0 0 160 160" style={{ width: 160, height: 160, margin: '0 auto', display: 'block' }}>
                    {topSlices.map((sl, idx) => {
                      const pct = totalAlloc > 0 ? sl.value / totalAlloc : 0;
                      const dash = pct * circ;
                      const seg = (
                        <circle
                          key={sl.label}
                          cx="80"
                          cy="80"
                          r={r}
                          fill="none"
                          stroke={palette[idx % palette.length]}
                          strokeWidth="22"
                          strokeDasharray={`${dash} ${circ - dash}`}
                          strokeDashoffset={-offset}
                          transform="rotate(-90 80 80)"
                        >
                          <title>{`${sl.label}: ${fmtMoney(sl.value)} (${(pct * 100).toFixed(1)}%)`}</title>
                        </circle>
                      );
                      offset += dash;
                      return seg;
                    })}
                    <text x="80" y="76" textAnchor="middle" fontSize="11" fill="currentColor" opacity={0.65}>
                      Total
                    </text>
                    <text x="80" y="94" textAnchor="middle" fontSize="13.5" fontWeight="700" fill="currentColor">
                      {fmtCompact(totalAlloc)}
                    </text>
                  </svg>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {topSlices.map((sl, idx) => {
                      const pct = totalAlloc > 0 ? (sl.value / totalAlloc) * 100 : 0;
                      return (
                        <div key={sl.label} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <span className="pf-dot" style={{ background: palette[idx % palette.length] }} />
                            <strong>{sl.label}</strong>
                          </span>
                          <span className="pf-amount" style={{ color: 'var(--pf-text-muted)' }}>
                            {fmtCompact(sl.value)} ({pct.toFixed(1)}%)
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>}
                  </div>
                )}
              </div>
            );
          })()}

          {performance?.dividendSummary && performance.dividendSummary.dividendCount > 0 && (
            <div className="pf-card">
              <div
                className="pf-card-header"
                style={{ marginBottom: dividendsCollapsed ? 0 : undefined }}
              >
                <h3 className="pf-card-title">
                  <button
                    type="button"
                    className="pf-card-title pf-card-toggle"
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      cursor: 'pointer',
                      color: 'inherit',
                      font: 'inherit',
                    }}
                    aria-expanded={!dividendsCollapsed}
                    aria-controls="pf-inv-dividends-body"
                    onClick={() => setDividendsCollapsed((v) => !v)}
                  >
                    {dividendsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                    Dividends &amp; Distributions ({performance.periodLabel})
                  </button>
                </h3>
              </div>
              {!dividendsCollapsed && (
                <div id="pf-inv-dividends-body">
              <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
                Payouts detected in synced and CSV-imported transactions for the selected accounts.
              </div>
              <div className="pf-kpi-grid" style={{ marginBottom: 10 }}>
                <div className="pf-kpi">
                  <div className="pf-kpi-label">Period Dividends</div>
                  <div className="pf-kpi-value pf-positive">
                    {fmtMoney(performance.dividendSummary.totalDividends)}
                  </div>
                  <div className="pf-kpi-sub">
                    {performance.dividendSummary.dividendCount} payout(s)
                  </div>
                </div>
                <div className="pf-kpi">
                  <div className="pf-kpi-label">Est. Annual</div>
                  <div className="pf-kpi-value">
                    {fmtCompact(performance.dividendSummary.annualEstimate)}
                  </div>
                  <div className="pf-kpi-sub">Annualized run-rate</div>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {performance.dividendSummary.recentDividends.slice(0, 5).map((d, i) => (
                  <div key={`${d.date}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                    <span style={{ color: 'var(--pf-text-muted)' }}>
                      {friendlyDate(d.date)} · <strong style={{ color: 'var(--pf-text)' }}>{d.description}</strong>
                    </span>
                    <span className="pf-amount pf-positive">{fmtMoney(d.amount, true)}</span>
                  </div>
                ))}
              </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!noPositions && (
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: positionsCollapsed ? 0 : undefined }}
        >
          <h3 className="pf-card-title">
            <button
              type="button"
              className="pf-card-title pf-card-toggle"
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
              aria-expanded={!positionsCollapsed}
              aria-controls="pf-inv-positions-body"
              onClick={() => setPositionsCollapsed((v) => !v)}
            >
              {positionsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Briefcase size={15} /> Portfolio Positions
            </button>
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <input
              className="pf-input"
              style={{ width: 160, padding: '4px 8px', fontSize: 12 }}
              placeholder="Filter ticker or name..."
              aria-label="Filter holdings by ticker or name"
              value={holdingSearch}
              onChange={(e) => setHoldingSearch(e.target.value)}
            />
            {investmentAccounts.length > 1 && (
              <select
                className="pf-input"
                style={{ width: 'auto', minWidth: 160, padding: '4px 8px', fontSize: 12 }}
                aria-label="Filter investment views by account"
                value={accountFilter}
                onChange={(e) => setAccountFilter(e.target.value)}
              >
                <option value="all">All Investment Accounts</option>
                {investmentAccounts.map((a) => (
                  <option key={a.accountId} value={a.accountId}>
                    {a.name} · {investmentAccountSource(a.provider)}
                  </option>
                ))}
              </select>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={groupBySymbol}
                onChange={(e) => setGroupBySymbol(e.target.checked)}
              />
              Group by Ticker
            </label>
            {zeroPositionCount > 0 && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={hideZeroPositions}
                  onChange={(e) => setHideZeroPositions(e.target.checked)}
                />
                Hide $0 ({zeroPositionCount})
              </label>
            )}
            {data.mode === 'live' && onRefreshPrices && data.holdings.length > 0 && (
              <button
                className="pf-btn pf-btn-sm"
                disabled={busy || refreshingPrices}
                onClick={async () => {
                  setRefreshingPrices(true);
                  try {
                    await onRefreshPrices();
                    await loadHistory(true);
                  } finally {
                    setRefreshingPrices(false);
                  }
                }}
              >
                <RefreshCw size={12} /> {refreshingPrices ? 'Refreshing…' : 'Refresh Prices'}
              </button>
            )}
            {sortedRows.length > 0 && (
              <button className="pf-btn pf-btn-sm" onClick={handleExportCsv}>
                <Download size={12} /> Export CSV
              </button>
            )}
            {canMessage && data.holdings.length > 0 && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={() =>
                  onAskAi(
                    'Review my investment holdings, asset allocation, and unrealized gains/losses.',
                  )
                }
              >
                <MessageSquare size={12} /> Analyze Allocation
              </button>
            )}
          </div>
        </div>

        {!positionsCollapsed && (
          <div id="pf-inv-positions-body">
        <div className="pf-kpi-sub" style={{ marginBottom: 8 }}>
          Position details come from SimpleFIN. CSV statement imports add transactions and can update a saved balance.
        </div>
        {sortedRows.length === 0 ? (
          <div className="pf-empty">
            No tracked positions for the current account and position filters.
          </div>
        ) : (
          <>
          <PhoneSort
            options={[
              ['symbol', 'Symbol'],
              ...(groupBySymbol ? [] : [['account', 'Account'] as const]),
              ['shares', 'Shares'],
              ['price', 'Price'],
              ['avgCost', 'Avg Cost'],
              ['costBasis', 'Cost Basis'],
              ['marketValue', 'Market Value'],
              ['weight', 'Weight'],
              ...(performance ? [['periodReturn', `${performance.periodLabel} Return`] as const] : []),
              ['gainLoss', 'Gain / Loss'],
            ]}
            field={sort.field}
            dir={sort.dir}
            onSort={toggleSort}
          />
          <div className="pf-table-wrap">
            <table className="pf-table pf-stack pf-stack-sort">
              <thead>
                <tr>
                  <th onClick={() => toggleSort('symbol')} style={{ cursor: 'pointer' }}>
                    Symbol {renderSortIcon('symbol')}
                  </th>
                  {!groupBySymbol && (
                    <th onClick={() => toggleSort('account')} style={{ cursor: 'pointer' }}>
                      Account {renderSortIcon('account')}
                    </th>
                  )}
                  <th
                    onClick={() => toggleSort('shares')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Shares {renderSortIcon('shares')}
                  </th>
                  <th
                    onClick={() => toggleSort('price')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Price {renderSortIcon('price')}
                  </th>
                  <th
                    onClick={() => toggleSort('avgCost')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Avg Cost {renderSortIcon('avgCost')}
                  </th>
                  <th
                    onClick={() => toggleSort('costBasis')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Cost Basis {renderSortIcon('costBasis')}
                  </th>
                  <th
                    onClick={() => toggleSort('marketValue')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Market Value {renderSortIcon('marketValue')}
                  </th>
                  <th
                    onClick={() => toggleSort('weight')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Weight {renderSortIcon('weight')}
                  </th>
                  {performance && (
                    <th
                      onClick={() => toggleSort('periodReturn')}
                      style={{ textAlign: 'right', cursor: 'pointer' }}
                    >
                      {performance.periodLabel} Return {renderSortIcon('periodReturn')}
                    </th>
                  )}
                  <th
                    onClick={() => toggleSort('gainLoss')}
                    style={{ textAlign: 'right', cursor: 'pointer' }}
                  >
                    Gain / Loss {renderSortIcon('gainLoss')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedRows.map((h) => {
                  const weightPct =
                    totals.marketValue > 0 ? (h.marketValue / totals.marketValue) * 100 : 0;
                  const avgCost =
                    h.costBasis != null && h.shares > 0 ? h.costBasis / h.shares : null;
                  return (
                    <tr key={h.holdingId}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{h.symbol}</div>
                        <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                          {h.description}
                        </div>
                      </td>
                      {!groupBySymbol && (
                        <td style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
                          {h.institutionName} — {h.accountName}
                        </td>
                      )}
                      <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {Number.isFinite(h.shares)
                          ? h.shares.toLocaleString('en-US', { maximumFractionDigits: 4 })
                          : '—'}
                      </td>
                      <td
                        style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                        className="pf-amount"
                        title={
                          h.priceSource === 'yahoo' && h.priceUpdatedAt
                            ? `Live quote (Yahoo Finance) · ${new Date(h.priceUpdatedAt).toLocaleString()}`
                            : h.priceSource === 'simplefin'
                              ? 'Implied from SimpleFIN market value'
                              : undefined
                        }
                      >
                        {h.currentPrice != null ? fmtMoney(h.currentPrice) : '—'}
                        {h.dayChangePct != null && Number.isFinite(h.dayChangePct) && (
                          <div
                            style={{ fontSize: 11 }}
                            className={h.dayChangePct >= 0 ? 'pf-positive' : 'pf-danger-text'}
                          >
                            {fmtSignedPct(h.dayChangePct, 2)}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }} className="pf-amount">
                        {avgCost != null ? fmtMoney(avgCost) : '—'}
                      </td>
                      <td style={{ textAlign: 'right' }} className="pf-amount">
                        {h.costBasis != null ? fmtMoney(h.costBasis) : '—'}
                      </td>
                      <td style={{ textAlign: 'right' }} className="pf-amount">
                        {fmtMoney(h.marketValue)}
                      </td>
                      <td style={{ textAlign: 'right', color: 'var(--pf-text-muted)' }}>
                        {Number.isFinite(weightPct) ? weightPct.toFixed(1) : '0.0'}%
                      </td>
                      {performance && (() => {
                        const pRet = getHoldingPeriodReturn(h);
                        return (
                          <td
                            style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                            className={`pf-amount ${
                              pRet.changePct == null
                                ? ''
                                : pRet.changePct >= 0
                                  ? 'pf-positive'
                                  : 'pf-danger-text'
                            }`}
                          >
                            {pRet.change != null && pRet.changePct != null ? (
                              <>
                                {fmtMoney(pRet.change, true)}
                                <span style={{ fontSize: 11, marginLeft: 4 }}>
                                  ({fmtSignedPct(pRet.changePct, 2)})
                                </span>
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                        );
                      })()}
                      <td
                        style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                        className={`pf-amount ${
                          h.gainLoss == null
                            ? ''
                            : h.gainLoss >= 0
                              ? 'pf-positive'
                              : 'pf-danger-text'
                        }`}
                      >
                        {h.gainLoss != null ? (
                          <>
                            {fmtMoney(h.gainLoss, true)}
                            {h.gainLossPct != null && Number.isFinite(h.gainLossPct) && (
                              <span style={{ fontSize: 11, marginLeft: 4 }}>
                                ({fmtSignedPct(h.gainLossPct, 2)})
                              </span>
                            )}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
          </div>
        )}
      </div>
      )}
    </div>
  );
};
