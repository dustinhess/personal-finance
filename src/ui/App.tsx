/**
 * Personal Finance MCP App — Main React Dashboard (SimpleFIN-Powered).
 *
 * Connects to the host via `@modelcontextprotocol/ext-apps` (`App`), syncs
 * live light/dark host styles, gates conversation actions on
 * `app.getHostCapabilities()`, and renders:
 * - Accounts & Balances Overview (Checking, Savings, Credit Cards, Investments, Loans)
 * - Investments & Holdings (e.g., Vanguard ETFs/funds synced via SimpleFIN)
 * - Searchable Transactions Ledger
 * - Spending Breakdown & Monthly Budgets
 * - Recurring Bills & Upcoming Forecast
 * - SimpleFIN Bridge Setup & Account Classification
 */

import { canDeleteCategory } from '../categories.js';
import { APP_VERSION } from '../version.js';
import { useChartWidth } from './chartWidth.js';
import { PhoneSort } from './components/PhoneSort.js';

const RELEASE_NOTES_URL = 'https://github.com/dustinhess/personal-finance/releases';
import { householdRunway, needsDashboardRefresh, netWorthPoints } from './financialViews.js';
import { csvCell } from '../csv.js';
import { downloadCsv, localDateStamp, transactionCsv } from './transactionCsv.js';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownRight,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  Briefcase,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Landmark,
  MoreHorizontal,
  Lock,
  MessageSquare,
  PieChart,
  Plus,
  Receipt,
  RefreshCw,
  Repeat,
  Search,
  SlidersHorizontal,
  Sparkles,
  Store,
  Tag,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import type {
  AccountType,
  AlertStatus,
  DashboardPayload,
  DashboardTab,
  FinanceAccount,
  FinanceTransaction,
  InvestmentHistorySource,
  InvestmentPerformanceResponse,
  InvestmentPeriod,
  InvestmentSavingsSummary,
  InvestmentSavingsWindow,
  NavTab,
  PayScheduleConfig,
  RecurringCadence,
  RecurringRule,
  SpendingPeriod,
} from '../server/types.js';
import { QUOTED_NAMES_NOTE, quotedName } from '../server/untrusted.js';
import { AccountsPanel } from './components/AccountsPanel.js';
import { ConnectionsTab } from './components/ConnectionsTab.js';
import { CategoryCombobox } from './components/CategoryCombobox.js';
import { PatternRulesPanel, usePatternRulesOpen } from './components/PatternRulesPanel.js';
import { RecategorizePanel } from './components/RecategorizePanel.js';
import { DetailModal, type DetailTarget } from './components/DetailModal.js';
import { InvestmentBalanceSources, investmentAccountSource } from './components/InvestmentBalanceSources.js';
import { InvestmentsTab } from './components/InvestmentsTab.js';
import { AlertsTab } from './components/AlertsTab.js';
import { ReportsTab } from './components/ReportsTab.js';
import { SafeToPayCard } from './components/SafeToPayCard.js';
import { SubscriptionsTab } from './components/SubscriptionsTab.js';
import { IncomeTab } from './components/IncomeTab.js';
import { BudgetsCard } from './components/BudgetsCard.js';
import appIcon from '../../assets/logo.svg';
import {
  hydrateUiPrefs,
  isBool,
  isIsoDateOrEmpty,
  isString,
  nullableIntIn,
  oneOf,
  readUiPref,
  setUiPrefSender,
  sortState,
  usePersistedState,
} from './uiPrefs.js';
import { formatTxnDateShort, getBalanceFreshness, getCachedSyncNotice } from './balanceFreshness.js';
import { friendlyDate } from './dates.js';
import { usePhone } from './usePhone.js';
import { PopMenu } from './components/PopMenu.js';
import { BottomNav, PHONE_ORDER, SECTIONS } from './components/BottomNav.js';
import { TabArranger } from './components/TabArranger.js';
import { PullToRefresh } from './components/PullToRefresh.js';

const SPENDING_PERIODS = ['this_month', 'last_month', '30d', '60d', '90d', 'ytd', '12m'] as const;
const NW_PERIODS = ['30d', '90d', 'ytd', '1y', 'all'] as const;
const TXN_SORT_FIELDS = ['date', 'merchant', 'account', 'category', 'amount'] as const;
const isSpendingPeriod = oneOf<SpendingPeriod>(SPENDING_PERIODS);
const isSafeToPayWindow = nullableIntIn(1, 60);

const SPENDING_PERIOD_OPTIONS: ReadonlyArray<{ id: SpendingPeriod; label: string }> = [
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: '30d', label: 'Last 30 Days' },
  { id: '60d', label: 'Last 60 Days' },
  { id: '90d', label: 'Last 90 Days' },
  { id: 'ytd', label: 'Year to Date' },
  { id: '12m', label: 'Last 12 Months' },
];

/** "Dec 1, 2026" from an ISO date (or date-time). */
function fmtRangeDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function spendingPeriodDays(period: SpendingPeriod): number {
  return period === '60d' ? 60 : period === '90d' ? 90 : period === '12m' ? 365 : 30;
}

type ActiveTab = DashboardTab;

// Only the 5 main views appear in the top tab bar; SimpleFIN is opened via the header CTA.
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

const VALID_TABS: ReadonlySet<ActiveTab> = new Set<ActiveTab>([
  ...DEFAULT_TAB_ORDER,
  'connections',
]);

function normalizeTabOrder(input?: NavTab[]): NavTab[] {
  const seen = new Set<NavTab>();
  const out: NavTab[] = [];
  for (const t of input ?? []) {
    if (DEFAULT_TAB_ORDER.includes(t) && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  for (const t of DEFAULT_TAB_ORDER) {
    if (!seen.has(t)) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

// Normalize non-finite values and -0 / sub-cent noise so UI never shows -$0.00 or $NaN.
function fmtMoney(value: number, showSign = false): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (safe < 0) return `-$${abs}`;
  if (showSign && safe > 0) return `+$${abs}`;
  return `$${abs}`;
}

function fmtCompact(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe);
  const sign = safe < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return fmtMoney(safe);
}

function fmtSignedPct(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return '0%';
  const threshold = 0.5 * Math.pow(10, -decimals);
  const safe = Math.abs(value) < threshold ? 0 : value;
  return `${safe >= 0 ? '+' : ''}${safe.toFixed(decimals)}%`;
}

// ---------------------------------------------------------------------------
// Compact SVG Monthly Cash Flow Chart (Zero External CDN Dependencies)
// ---------------------------------------------------------------------------

const CashFlowChart: React.FC<{ data: DashboardPayload['monthlyTrend'] }> = ({ data }) => {
  if (data.length === 0) {
    return <div className="pf-empty">No monthly cash flow data yet.</div>;
  }
  const safePoints = data.map((d) => ({
    ...d,
    income: Number.isFinite(d.income) ? d.income : 0,
    spending: Number.isFinite(d.spending) ? d.spending : 0,
  }));
  const maxVal = Math.max(100, ...safePoints.flatMap((d) => [d.income, d.spending]));
  const minVal = Math.min(0, ...safePoints.flatMap(d => [d.income, d.spending]));
  const chartH = 116;
  const scale = chartH / (maxVal - minVal);
  const zero = maxVal * scale + 4;
  const barHeight = (v: number) => Math.min(v < 0 ? -minVal * scale : maxVal * scale,
    v === 0 ? 1.5 : Math.max(4, Math.abs(v) * scale));

  return (
    <div>
      <svg
        viewBox={`0 0 ${safePoints.length * 88} ${chartH + 28}`}
        style={{ width: '100%', height: 152, display: 'block' }}
        role="img"
        aria-label="Monthly Income vs Spending"
      >
        {minVal < 0 && <line x1={0} x2={safePoints.length * 88} y1={zero} y2={zero} stroke="currentColor" opacity={0.4} />}
        {safePoints.map((pt, idx) => {
          const xBase = idx * 88 + 14;
          // Distinguish $0 months (faint 1.5px baseline tick) from small non-zero bars under outliers.
          const hasIncome = pt.income !== 0;
          const hasSpending = pt.spending !== 0;
          const incH = barHeight(pt.income);
          const spH = barHeight(pt.spending);
          return (
            <g key={`${pt.month}-${idx}`}>
              <rect
                x={xBase}
                y={pt.income < 0 ? zero : zero - incH}
                width={24}
                height={incH}
                rx={hasIncome ? Math.min(5, incH / 2) : 0.75}
                fill="var(--pf-accent)"
                opacity={hasIncome ? 0.9 : 0.22}
              >
                <title>{`${pt.label} Income: ${fmtMoney(pt.income)}`}</title>
              </rect>
              <rect
                x={xBase + 29}
                y={pt.spending < 0 ? zero : zero - spH}
                width={24}
                height={spH}
                rx={hasSpending ? Math.min(5, spH / 2) : 0.75}
                fill="var(--pf-indigo)"
                opacity={hasSpending ? 0.85 : 0.22}
              >
                <title>{`${pt.label} Spending: ${fmtMoney(pt.spending)}`}</title>
              </rect>
              <text
                x={xBase + 26}
                y={chartH + 22}
                textAnchor="middle"
                fontSize="11"
                fill="currentColor"
                opacity={0.7}
              >
                {pt.label}
              </text>
            </g>
          );
        })}
      </svg>
      <div
        style={{
          display: 'flex',
          gap: 14,
          justifyContent: 'center',
          fontSize: 11.5,
          color: 'var(--pf-text-muted)',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span className="pf-dot" style={{ background: 'var(--pf-accent)' }} /> Income
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span className="pf-dot" style={{ background: 'var(--pf-indigo)' }} /> Spending
        </span>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Compact SVG Net Worth History Chart (Zero External CDN Dependencies)
// ---------------------------------------------------------------------------

function fmtShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

const NetWorthChart: React.FC<{ data: DashboardPayload['netWorthHistory'] }> = ({ data }) => {
  const gradId = useId();
  const [chartRef, chartWidth] = useChartWidth(640);
  const [nwPeriod, setNwPeriod] = usePersistedState<(typeof NW_PERIODS)[number]>(
    'overview.netWorthPeriod',
    'all',
    oneOf(NW_PERIODS),
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const points = useMemo(() => netWorthPoints(data, nwPeriod), [data, nwPeriod]);

  const rangeSelector = (
    <div className="pf-period-bar">
      {(
        [
          { id: '30d', label: '30D' },
          { id: '90d', label: '90D' },
          { id: 'ytd', label: 'YTD' },
          { id: '1y', label: '1Y' },
          { id: 'all', label: 'All' },
        ] as const
      ).map((p) => (
        <button
          key={p.id}
          type="button"
          className={`pf-btn pf-btn-sm ${nwPeriod === p.id ? 'pf-btn-primary' : ''}`}
          onClick={() => {
            setNwPeriod(p.id);
            setHoverIdx(null);
          }}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
  if (points.length < 2 && data.length > 0 && nwPeriod !== 'all') {
    return (
      <div>
        {rangeSelector}
        <div className="pf-empty">
          Fewer than two snapshots in this period. Choose a longer range to compare balances.
        </div>
      </div>
    );
  }

  if (points.length === 0) {
    return <div className="pf-empty">No balance snapshots recorded yet.</div>;
  }

  if (points.length === 1) {
    const pt = points[0];
    return (
      <div style={{ fontSize: 12.5, color: 'var(--pf-text-muted)', padding: '6px 2px' }}>
        Baseline snapshot recorded on <strong>{friendlyDate(pt.date)}</strong> ({fmtMoney(pt.netWorth)}). As
        future syncs capture daily balances, your Net Worth trend will plot here automatically.
      </div>
    );
  }

  const first = points[0];
  const latest = points[points.length - 1];
  const activePt = hoverIdx != null && points[hoverIdx] ? points[hoverIdx] : latest;
  const delta = activePt.netWorth - first.netWorth;
  const deltaPct = first.netWorth !== 0 ? (delta / Math.abs(first.netWorth)) * 100 : 0;
  const isPositive = latest.netWorth >= first.netWorth;
  const strokeColor = isPositive ? 'var(--pf-accent)' : 'var(--pf-danger)';

  const values = points.map((d) => d.netWorth);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;
  const pad = span > 0 ? span * 0.14 : Math.max(100, Math.abs(rawMax) * 0.05);
  const yMin = rawMin - pad;
  const yMax = rawMax + pad;
  const yRange = Math.max(1, yMax - yMin);

  const svgW = chartWidth;
  const svgH = 164;
  // Wide left gutter so negative/large compact labels (e.g. -$9,999.99, -$12.34M) never clip.
  const padL = 74;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const coords = points.map((pt, i) => {
    const x = padL + (i / (points.length - 1)) * plotW;
    const y = padT + plotH - ((pt.netWorth - yMin) / yRange) * plotH;
    return { x, y, pt };
  });

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

  const yTicks = [yMax, yMin + yRange / 2, yMin];
  const zeroY = yMin < 0 && yMax > 0 ? padT + plotH - ((0 - yMin) / yRange) * plotH : null;
  const midIdx = Math.floor(points.length / 2);
  const hoverCoord = hoverIdx != null && coords[hoverIdx] ? coords[hoverIdx] : null;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * svgW;
    const clamped = Math.max(padL, Math.min(svgW - padR, relX));
    const idx = Math.round(((clamped - padL) / plotW) * (points.length - 1));
    setHoverIdx(Math.max(0, Math.min(points.length - 1, idx)));
  };

  const isHovering = hoverIdx != null && Boolean(points[hoverIdx]);

  return (
    <div ref={chartRef}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
        <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
          {isHovering && (
            <>
              <strong style={{ color: 'var(--pf-text)', fontSize: 13.5 }}>{fmtMoney(activePt.netWorth)}</strong>{' '}
            </>
          )}
          <span className={delta >= 0 ? 'pf-positive' : 'pf-danger-text'} style={{ fontWeight: 600 }}>
            {fmtMoney(delta, true)} ({fmtSignedPct(deltaPct, 1)})
          </span>{' '}
          {isHovering ? (
            <span>
              · {friendlyDate(activePt.date)} · Assets {fmtCompact(activePt.totalAssets)} · Liabilities{' '}
              {fmtCompact(activePt.totalLiabilities)}
            </span>
          ) : (
            <span>
              · {friendlyDate(first.date)} – {friendlyDate(latest.date)}
            </span>
          )}
        </div>
        {rangeSelector}
      </div>
      <svg
        viewBox={`0 0 ${svgW} ${svgH}`}
        style={{ width: '100%', height: 164, display: 'block', cursor: 'crosshair' }}
        role="img"
        aria-label="Net Worth History"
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

        {zeroY !== null && (
          <line
            x1={padL}
            y1={zeroY}
            x2={svgW - padR}
            y2={zeroY}
            stroke="currentColor"
            strokeOpacity={0.32}
            strokeWidth={1}
          />
        )}

        <path d={areaPath} fill={`url(#${gradId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth={2.4}
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        {coords.map(({ x, y, pt }, idx) => (
          <g key={`${pt.date}-${idx}`}>
            <circle
              cx={x}
              cy={y}
              r={idx === coords.length - 1 ? 4 : points.length <= 24 ? 3 : 2.2}
              fill={strokeColor}
              stroke="var(--pf-surface)"
              strokeWidth={1.5}
            >
              <title>{`${pt.date}\nNet Worth: ${fmtMoney(pt.netWorth)}\nAssets: ${fmtMoney(pt.totalAssets)} | Liabilities: ${fmtMoney(pt.totalLiabilities)}`}</title>
            </circle>
          </g>
        ))}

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
          {fmtShortDate(first.date)}
        </text>
        {points.length >= 3 && (
          <text
            x={coords[midIdx].x}
            y={svgH - 6}
            textAnchor="middle"
            fontSize="10.5"
            fill="currentColor"
            opacity={0.65}
          >
            {fmtShortDate(points[midIdx].date)}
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
          {fmtShortDate(latest.date)}
        </text>
      </svg>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Main Application Component
// ---------------------------------------------------------------------------

// Avoid hitting SimpleFIN Bridge daily rate limits on repeated pane reloads.
const STARTUP_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
const TXN_PAGE_SIZE = 100;
// Auto-fade green (info) notification banners after 30s; warn/error stay until dismissed.
const INFO_BANNER_AUTO_DISMISS_MS = 30_000;
const INFO_BANNER_FADE_MS = 500;

function formatLastUpdated(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const diffMs = Date.now() - ms;
  if (diffMs >= 0 && diffMs < 60_000) return 'just now';
  const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `today ${timeStr}`;
  const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${dateStr}, ${timeStr}`;
}

export const AppView: React.FC = () => {
  const appRef = useRef<App | null>(null);
  // Monotonic token so out-of-order dashboard fetches/syncs never overwrite newer state.
  const dashboardReqIdRef = useRef(0);

  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [canContext, setCanContext] = useState(false);
  const [canManagePasskeys, setCanManagePasskeys] = useState(false);
  const [pwaRole, setPwaRole] = useState<'owner' | 'readonly' | null>(null);
  const isViewOnly = pwaRole === 'readonly';
  const [canOpenLinks, setCanOpenLinks] = useState(false);

  const [data, setData] = useState<DashboardPayload | null>(null);
  const [activeTab, setMainTab] = usePersistedState<ActiveTab>(
    'app.activeTab',
    'overview',
    (v): v is ActiveTab => DEFAULT_TAB_ORDER.includes(v as NavTab),
  );
  // 'connections' is a pop-in panel over the current tab, not a tab of its own.
  const [accountsOpen, setAccountsOpen] = useState(false);
  const accountsDirtyRef = useRef(false);
  const setActiveTab = useCallback(
    (tab: ActiveTab) => {
      setAccountsOpen(tab === 'connections');
      if (tab !== 'connections') setMainTab(tab);
    },
    [setMainTab],
  );
  const [periodDays, setPeriodDays] = useState(30);
  const periodDaysRef = useRef(30);
  /** True when the assistant opened the panel with an explicit periodDays (wins over remembered). */
  const explicitPeriodRef = useRef(false);
  const [spendingAccountId, setSpendingAccountId] = usePersistedState<string>(
    'spending.accountId',
    'all',
    isString,
  );
  const spendingAccountIdRef = useRef<string>('all');
  const [spendingStartDate, setSpendingStartDate] = usePersistedState<string>(
    'spending.startDate',
    '',
    isIsoDateOrEmpty,
  );
  const spendingStartDateRef = useRef<string>('');
  const [spendingEndDate, setSpendingEndDate] = usePersistedState<string>(
    'spending.endDate',
    '',
    isIsoDateOrEmpty,
  );
  const spendingEndDateRef = useRef<string>('');
  /** The custom range to request: only a complete range whose start is on or before its end. */
  const customSpendingRange = () => {
    const start = spendingStartDateRef.current;
    const end = spendingEndDateRef.current;
    return start && end && start <= end ? { start, end } : null;
  };
  /** The user picked "Custom range…" (dates may still be incomplete). */
  const [spendingCustomPicked, setSpendingCustomPicked] = useState(false);
  const [txnTag, setTxnTag] = usePersistedState<string>('transactions.tag', 'all', isString);
  // Keep the selected rows across pagination, including rows outside the recent dashboard sample.
  const [selectedTxns, setSelectedTxns] = useState(() => new Map<string, FinanceTransaction>());
  const [bulkCategory, setBulkCategory] = useState<string>('');
  const [bulkExclude, setBulkExclude] = useState<'unchanged' | 'exclude' | 'include'>('unchanged');
  const [bulkTag, setBulkTag] = useState<string>('');
  const [bulkBusy, setBulkBusy] = useState<boolean>(false);
  const [showCombinePanel, setShowCombinePanel] = useState<boolean>(false);
  const [combineMode, setCombineMode] = useState<'new' | 'existing'>('new');
  const [combineTargetKey, setCombineTargetKey] = useState<string>('');
  const [combineName, setCombineName] = useState<string>('');
  const [combineCategory, setCombineCategory] = useState<string>('Loan Payment');
  const [combineCadence, setCombineCadence] = useState<RecurringCadence>('semimonthly');
  const [combineAmount, setCombineAmount] = useState<string>('');
  const [combineNote, setCombineNote] = useState<string>('');
  const [combineIncludeFuture, setCombineIncludeFuture] = useState<boolean>(true);
  const [combineUpdateCats, setCombineUpdateCats] = useState<boolean>(true);
  const [busy, setBusy] = useState(false);
  const tabsRef = useRef<HTMLElement | null>(null);
  const isPhone = usePhone();
  const [showTxnFilters, setShowTxnFilters] = useState(false);
  const [syncingAccountId, setSyncingAccountId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'info' | 'warn' | 'error'; text: string } | null>(
    null,
  );
  const [bannerFading, setBannerFading] = useState(false);

  const loaded = !!data;
  useEffect(() => {
    const nav = tabsRef.current;
    const tab = nav?.querySelector<HTMLElement>('.pf-tab.active');
    if (!nav || !tab) return;
    const box = nav.getBoundingClientRect();
    const r = tab.getBoundingClientRect();
    if (r.left < box.left || r.right > box.right) {
      nav.scrollLeft += r.left - box.left - (box.width - r.width) / 2;
    }
  }, [activeTab, loaded]);

  useEffect(() => {
    setBanner((current) => (current?.kind === 'error' ? null : current));
  }, [activeTab, accountsOpen, data?.mode]);

  useEffect(() => {
    setBannerFading(false);
    if (!banner || banner.kind !== 'info') return;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const fadeTimer = setTimeout(() => {
      setBannerFading(true);
      clearTimer = setTimeout(() => {
        setBanner(null);
        setBannerFading(false);
      }, INFO_BANNER_FADE_MS);
    }, INFO_BANNER_AUTO_DISMISS_MS);
    return () => {
      clearTimeout(fadeTimer);
      if (clearTimer !== undefined) clearTimeout(clearTimer);
    };
  }, [banner]);

  // Transaction filter & server-side pagination state (100 rows per page across full history)
  const [txnSearch, setTxnSearch] = useState('');
  const [txnAccountId, setTxnAccountId] = usePersistedState<string>(
    'transactions.accountId',
    'all',
    isString,
  );
  const [txnCategory, setTxnCategory] = usePersistedState<string>(
    'transactions.category',
    'all',
    isString,
  );
  const [txnStartDate, setTxnStartDate] = useState('');
  const [txnEndDate, setTxnEndDate] = useState('');
  const [txnIdsFilter, setTxnIdsFilter] = useState<{ label: string; ids: string[] } | null>(null);
  const [txnMinAmount, setTxnMinAmount] = useState('');
  const [txnMaxAmount, setTxnMaxAmount] = useState('');
  const [txnPendingOnly, setTxnPendingOnly] = usePersistedState<boolean>(
    'transactions.pendingOnly',
    false,
    isBool,
  );
  const [, setSpendingPeriod] = usePersistedState<SpendingPeriod>(
    'spending.period',
    '30d',
    isSpendingPeriod,
  );
  const spendingPeriodRef = useRef<SpendingPeriod>('30d');
  const [showMerchantRules, setShowMerchantRules] = useState(false);
  const [showPatternRules, setShowPatternRules] = usePatternRulesOpen();
  const [showCategoriesPanel, setShowCategoriesPanel] = useState(false);
  const [showRecategorize, setShowRecategorize] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [pendingDeleteCategory, setPendingDeleteCategory] = useState<{
    name: string;
    count: number;
  } | null>(null);
  const [deleteReplacementCategory, setDeleteReplacementCategory] = useState('Other');
  const [categoryBusy, setCategoryBusy] = useState(false);
  const [txnPage, setTxnPage] = useState(1);
  const [txnSort, setTxnSort] = usePersistedState<{
    field: (typeof TXN_SORT_FIELDS)[number];
    dir: 'asc' | 'desc';
  }>('transactions.sort', { field: 'date', dir: 'desc' }, sortState(TXN_SORT_FIELDS));
  const sortTxns = (field: (typeof TXN_SORT_FIELDS)[number]) => {
    setTxnSort((prev) =>
      prev.field === field
        ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { field, dir: field === 'date' || field === 'amount' ? 'desc' : 'asc' },
    );
    setTxnPage(1);
  };
  const [txnRows, setTxnRows] = useState<FinanceTransaction[]>([]);
  const [txnTotalCount, setTxnTotalCount] = useState(0);
  const [txnTotalPages, setTxnTotalPages] = useState(1);
  const [txnSummary, setTxnSummary] = useState<{
    totalInflow: number;
    totalOutflow: number;
    netAmount: number;
  } | null>(null);
  const [txnLoading, setTxnLoading] = useState(false);
  const [txnError, setTxnError] = useState<string | null>(null);
  const [txnRetry, setTxnRetry] = useState(0);

  // Active detail modal target (transaction or subscription)
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(null);
  const [pendingSplitKey, setPendingSplitKey] = useState<string | null>(null);

  // Overview toggle to inspect & check/uncheck duplicate or hidden accounts inline
  const [showHiddenAccounts, setShowHiddenAccounts] = usePersistedState<boolean>(
    'overview.showHiddenAccounts',
    false,
    isBool,
  );
  const [safeToPayWindowDays, setSafeToPayWindowDays] = usePersistedState<number | null>(
    'overview.safeToPayWindowDays',
    null,
    isSafeToPayWindow,
  );
  const safeToPayWindowDaysRef = useRef<number | null>(null);
  const [editingBufferAccountId, setEditingBufferAccountId] = useState<string | null>(null);

  // Draggable navigation tab order (persisted to SQLite via app_set_tab_order)
  const [tabOrder, setTabOrder] = useState<NavTab[]>(DEFAULT_TAB_ORDER);
  const [draggedTab, setDraggedTab] = useState<NavTab | null>(null);
  const [arrangingTabs, setArrangingTabs] = useState(false);
  const [dragOver, setDragOver] = useState<{ tab: NavTab; side: 'before' | 'after' } | null>(
    null,
  );

  useEffect(() => {
    periodDaysRef.current = periodDays;
  }, [periodDays]);

  // Sync persisted tab order whenever a fresh dashboard payload arrives.
  useEffect(() => {
    if (data?.tabOrder && data.tabOrder.length > 0) {
      setTabOrder(normalizeTabOrder(data.tabOrder));
    }
  }, [data?.tabOrder]);

  // Browser Back moves between tabs and closes pop-ins. Only the sign-in shell (PWA) does this;
  // an MCP host's history is not ours to change.
  const accountsCloseRef = useRef<(() => void) | null>(null);
  const overlayOpen = accountsOpen || !!detailTarget;
  const loadedTab = data ? activeTab : null;
  useEffect(() => {
    if (!canManagePasskeys || !loadedTab) return;
    window.parent.postMessage({ type: 'pf:view', tab: loadedTab, overlay: overlayOpen }, window.location.origin);
  }, [canManagePasskeys, loadedTab, overlayOpen]);
  useEffect(() => {
    if (!canManagePasskeys) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent || e.origin !== window.location.origin) return;
      if (e.data?.type === 'pf:show-tab' && DEFAULT_TAB_ORDER.includes(e.data.tab)) {
        setMainTab(e.data.tab);
      } else if (e.data?.type === 'pf:close-overlay') {
        setDetailTarget(null);
        accountsCloseRef.current?.();
        // Unsaved input keeps the panel open: report it again so Back still has something to close.
        setTimeout(() => {
          if (accountsDirtyRef.current) window.parent.postMessage({ type: 'pf:view', tab: loadedTab, overlay: true }, window.location.origin);
        }, 0);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [canManagePasskeys, loadedTab, setMainTab]);

  // Close any open detail modal when switching between Demo and Live partitions.
  useEffect(() => {
    setDetailTarget(null);
  }, [data?.mode]);

  const notify = useCallback((kind: 'info' | 'warn' | 'error', text: string) => {
    setBanner({ kind, text });
  }, []);

  const callServerTool = useCallback(
    async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const app = appRef.current;
      if (!app) throw new Error('MCP App bridge is not connected yet.');
      const res = await app.callServerTool({ name, arguments: args }).catch((err: unknown) => {
        throw new Error((err instanceof Error ? err.message : String(err)).replace(/^MCP error -?\d+: /, ''));
      });
      if (res.isError) {
        const errText =
          res.content
            ?.map((c) => ('text' in c ? c.text : ''))
            .filter(Boolean)
            .join(' ') || `Tool ${name} failed`;
        throw new Error(errText);
      }
      return (res.structuredContent as Record<string, unknown>) ?? {};
    },
    [],
  );

  const fetchDashboard = useCallback(
    async (days = periodDaysRef.current) => {
      const reqId = ++dashboardReqIdRef.current;
      setBusy(true);
      try {
        const custom = customSpendingRange();
        const payload = (await callServerTool('app_get_dashboard', {
          periodDays: days,
          spendingPeriod: explicitPeriodRef.current ? undefined : spendingPeriodRef.current,
          spendingAccountId:
            spendingAccountIdRef.current === 'all' ? null : spendingAccountIdRef.current,
          spendingStartDate: custom?.start,
          spendingEndDate: custom?.end,
          safeToPayWindowDays: safeToPayWindowDaysRef.current,
        })) as unknown as DashboardPayload;
        if (reqId === dashboardReqIdRef.current && payload && payload.summary) {
          setData(payload);
        }
        return true;
      } catch (err) {
        if (reqId === dashboardReqIdRef.current) {
          notify('error', (err as Error).message || 'Could not load dashboard');
        }
        return false;
      } finally {
        if (reqId === dashboardReqIdRef.current) {
          setBusy(false);
        }
      }
    },
    [callServerTool, notify],
  );

  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Refresh stale dashboard data when the installed PWA returns from the background.
  useEffect(() => {
    if (!connected || !canManagePasskeys) return;
    let lastRefreshAt = 0;
    const refreshOnResume = () => {
      if (document.visibilityState !== 'visible' || busyRef.current) return;
      const now = Date.now();
      if (now - lastRefreshAt < 2_000) return;
      lastRefreshAt = now;
      void fetchDashboard(periodDaysRef.current);
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) refreshOnResume();
    };
    document.addEventListener('visibilitychange', refreshOnResume);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', refreshOnResume);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [connected, canManagePasskeys, fetchDashboard]);

  // Mutations often return a default rolling dashboard. Never install that
  // response under a calendar, custom, account or fixed Safe-to-Pay selection.
  const applyDashboardUpdate = useCallback((next: DashboardPayload) => {
    const account = spendingAccountIdRef.current;
    const hasAccount = account !== 'all' && next.accounts.some(a => a.accountId === account);
    if (account !== 'all' && !hasAccount) {
      spendingAccountIdRef.current = 'all';
      setSpendingAccountId('all');
    }
    if (needsDashboardRefresh(next, {
      period: explicitPeriodRef.current ? undefined : spendingPeriodRef.current,
      days: periodDaysRef.current,
      accountId: spendingAccountIdRef.current,
      start: customSpendingRange()?.start ?? '',
      end: customSpendingRange()?.end ?? '',
      windowDays: safeToPayWindowDaysRef.current,
    })) {
      void fetchDashboard();
      return;
    }
    dashboardReqIdRef.current += 1;
    setBusy(false);
    setData(next);
  }, [fetchDashboard]);

  // Remembered UI selections: hydrate from each payload. The spending range, spending account and
  // Safe-to-Pay window are computed server-side, so when a payload opened with defaults (first load,
  // or the assistant reopening the panel) re-fetch once with the remembered values.
  const viewPrefsAppliedRef = useRef(false);
  useEffect(() => {
    if (!data?.uiPrefs) return;
    hydrateUiPrefs(data.uiPrefs);
    if (viewPrefsAppliedRef.current) return;
    viewPrefsAppliedRef.current = true;
    let changed = false;
    if (!explicitPeriodRef.current) {
      const period = readUiPref<SpendingPeriod>('spending.period', '30d', isSpendingPeriod);
      const start = readUiPref('spending.startDate', '', isIsoDateOrEmpty);
      const end = readUiPref('spending.endDate', '', isIsoDateOrEmpty);
      spendingPeriodRef.current = period;
      spendingStartDateRef.current = start;
      spendingEndDateRef.current = end;
      if (period !== (data.spendingPeriod ?? '30d') || (start && end)) {
        periodDaysRef.current = spendingPeriodDays(period);
        setPeriodDays(periodDaysRef.current);
        changed = true;
      }
    }
    const spendAcc = readUiPref('spending.accountId', 'all', isString);
    spendingAccountIdRef.current = spendAcc;
    if (spendAcc !== 'all') changed = true;
    const stpWindow = readUiPref('overview.safeToPayWindowDays', null, isSafeToPayWindow);
    safeToPayWindowDaysRef.current = stpWindow;
    if (stpWindow !== null) changed = true;
    if (changed) void fetchDashboard(periodDaysRef.current);
  }, [data?.uiPrefs, data?.spendingPeriod, fetchDashboard]);

  // -------------------------------------------------------------------------
  // MCP App Lifecycle & Host Style Binding
  // -------------------------------------------------------------------------

  const drillIntoTransactions = useCallback((opts: {
    accountId?: string;
    category?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
    transactionIds?: string[];
    filterLabel?: string;
  }) => {
    setTxnAccountId(opts.accountId ?? 'all');
    setTxnPendingOnly(false);
    setTxnCategory(opts.category ?? 'all');
    setTxnTag('all');
    setTxnSearch(opts.search ?? '');
    setTxnStartDate(opts.startDate ?? '');
    setTxnEndDate(opts.endDate ?? '');
    setTxnMinAmount('');
    setTxnMaxAmount('');
    setTxnIdsFilter(opts.transactionIds !== undefined
      ? { label: opts.filterLabel ?? 'Selected transactions', ids: opts.transactionIds }
      : null);
    setSelectedTxns(new Map());
    setTxnPage(1);
    setActiveTab('transactions');
  }, []);

  useEffect(() => {
    let disposed = false;
    let cleanupMq: (() => void) | null = null;
    const app = new App({ name: 'Personal Finance', version: APP_VERSION }, {});

    // Register handlers BEFORE connect() so no host notifications are missed.
    app.ontoolinput = ({ arguments: args }) => {
      if (disposed) return;
      const tab = args?.tab as ActiveTab | undefined;
      if (tab && VALID_TABS.has(tab)) setActiveTab(tab);
      if (typeof args?.accountId === 'string') {
        drillIntoTransactions({ accountId: args.accountId });
        if (tab && VALID_TABS.has(tab)) setActiveTab(tab);
        setDetailTarget(null);
      }
      explicitPeriodRef.current =
        typeof args?.periodDays === 'number' && Number.isFinite(args.periodDays);
      if (typeof args?.periodDays === 'number' && Number.isFinite(args.periodDays)) {
        spendingStartDateRef.current = '';
        spendingEndDateRef.current = '';
        setSpendingCustomPicked(false);
        periodDaysRef.current = args.periodDays;
        setPeriodDays(args.periodDays);
      }
    };

    app.ontoolresult = (result) => {
      if (disposed) return;
      const payload = result.structuredContent as DashboardPayload | undefined;
      if (payload?.cashFlow) {
        // A fresh open from the assistant uses default ranges; re-apply remembered ones.
        viewPrefsAppliedRef.current = false;
        setDetailTarget(null);
        if (payload.selectedAccountId || payload.initialTab === 'transactions') {
          drillIntoTransactions({ accountId: payload.selectedAccountId ?? undefined });
        }
        if (payload.initialTab && VALID_TABS.has(payload.initialTab)) {
          setActiveTab(payload.initialTab);
        }
        if (payload.summary) {
          // A server from before this page was updated still sends the whole dashboard.
          dashboardReqIdRef.current += 1;
          setBusy(false);
          setData(payload);
          if (payload.periodDays) {
            periodDaysRef.current = payload.periodDays;
            setPeriodDays(payload.periodDays);
          }
        } else if (appRef.current) {
          // The assistant can read this result, so it only names the view. Before the app has
          // connected, the first load below picks that view up.
          void fetchDashboard();
        }
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (disposed) return;
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    (async () => {
      try {
        await app.connect();
        if (disposed) {
          void app.close();
          return;
        }
        // Only expose appRef after ui/initialize completes so no pre-handshake RPCs can fire.
        appRef.current = app;
        setConnected(true);
        const ctx = app.getHostContext();
        const roleFromHost = (ctx as { pwaRole?: string } | undefined)?.pwaRole;
        const resolvedRole = roleFromHost === 'readonly' ? 'readonly' : roleFromHost === 'owner' ? 'owner' : null;
        setCanManagePasskeys(Boolean((ctx as { pwaPasskeys?: boolean } | undefined)?.pwaPasskeys));
        // A frame cannot read the phone's safe area itself, so the host passes it in.
        const inset = (ctx as { safeAreaInsets?: { bottom?: number } } | undefined)?.safeAreaInsets?.bottom;
        if (inset !== undefined) document.documentElement.style.setProperty('--pf-safe-bottom', `${inset}px`);
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        else if (typeof window.matchMedia === 'function') {
          const mq = window.matchMedia('(prefers-color-scheme: dark)');
          applyDocumentTheme(mq.matches ? 'dark' : 'light');
          const onMqChange = (e: MediaQueryListEvent) => {
            if (!app.getHostContext()?.theme) applyDocumentTheme(e.matches ? 'dark' : 'light');
          };
          mq.addEventListener?.('change', onMqChange);
          cleanupMq = () => mq.removeEventListener?.('change', onMqChange);
        }
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

        const caps = app.getHostCapabilities();
        setCanMessage(Boolean(caps?.message));
        setCanContext(Boolean(caps?.updateModelContext));
        setCanOpenLinks(Boolean(caps?.openLinks));

        dashboardReqIdRef.current += 1;
        const initialPayload = (await callServerTool('app_get_dashboard', {
          periodDays: periodDaysRef.current,
        })) as unknown as DashboardPayload & { viewOnly?: boolean };
        if (disposed) return;
        const viewOnly = resolvedRole === 'readonly' || initialPayload?.viewOnly === true;
        setPwaRole(viewOnly ? 'readonly' : resolvedRole);
        if (!viewOnly) {
          setUiPrefSender((key, value) =>
            callServerTool('app_set_ui_pref', {
              key,
              valueJson: value === undefined ? null : JSON.stringify(value),
            }),
          );
        }
        if (initialPayload?.summary) setData((prev) => prev ?? initialPayload);

        // Automatically refresh live SimpleFIN connections on startup only if
        // auto-sync is on and the last successful sync is older than the cooldown window.
        const lastSyncMs = initialPayload?.simplefin.lastSyncedAt
          ? Date.parse(initialPayload.simplefin.lastSyncedAt)
          : NaN;
        const needsStartupSync =
          !Number.isFinite(lastSyncMs) || Date.now() - lastSyncMs >= STARTUP_SYNC_COOLDOWN_MS;

        if (
          !viewOnly &&
          initialPayload?.mode === 'live' &&
          initialPayload.simplefin.connected &&
          initialPayload.simplefin.autoSyncFrequency !== 'off' &&
          needsStartupSync
        ) {
          const syncPeriodDays = periodDaysRef.current;
          const syncReqId = ++dashboardReqIdRef.current;
          setBusy(true);
          try {
            const sc = (await callServerTool('app_sync_simplefin', {
              periodDays: syncPeriodDays,
            })) as {
              dashboard?: DashboardPayload;
              results?: Array<{ ok: boolean; detail: string; warnings: string[] }>;
            };
            if (disposed) return;
            if (syncReqId === dashboardReqIdRef.current && sc?.dashboard) {
              applyDashboardUpdate(sc.dashboard);
            }
            const results = sc?.results ?? [];
            const failed = results.filter((r) => !r.ok);
            const warnings = results.flatMap((r) => r.warnings);
            if (failed.length > 0) {
              notify('error', `Startup sync failed: ${failed.map((f) => f.detail).join(' | ')}`);
            } else if (warnings.length > 0) {
              notify('warn', `Synced with SimpleFIN notice: ${warnings.join(' | ')}`);
            }
          } catch (err) {
            if (!disposed) {
              notify('error', `Startup sync failed: ${(err as Error).message}`);
            }
          } finally {
            if (!disposed && syncReqId === dashboardReqIdRef.current) setBusy(false);
          }
        }
      } catch (err) {
        if (!disposed) {
          notify('error', `Failed to connect MCP App: ${(err as Error).message}`);
        }
      }
    })();

    return () => {
      disposed = true;
      cleanupMq?.();
      setUiPrefSender(null);
      appRef.current = null;
      void app.close();
    };
  }, [applyDashboardUpdate, callServerTool, drillIntoTransactions, fetchDashboard, notify]);

  const openExternalLink = useCallback(
    async (url: string) => {
      let safeUrl: string;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          notify('warn', 'Only http/https links can be opened.');
          return;
        }
        safeUrl = parsed.toString();
      } catch {
        notify('warn', 'Invalid external link URL.');
        return;
      }

      const app = appRef.current;
      if (app && canOpenLinks) {
        try {
          const res = (await app.openLink({ url: safeUrl })) as { isError?: boolean } | undefined;
          if (!res?.isError) return;
        } catch {
          // Fall through to browser fallback.
        }
      }
      // Passing 'noopener' to window.open makes it return null even on success, which would
      // look like a blocked popup, so cut the opener link afterwards instead.
      const opened = window.open(safeUrl, '_blank');
      if (opened) opened.opener = null;
      else notify('warn', `Open this URL in your browser: ${safeUrl}`);
    },
    [canOpenLinks, notify],
  );

  const askInChat = useCallback(
    async (prompt: string) => {
      const app = appRef.current;
      if (!app || !canMessage) return;
      try {
        const res = await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: prompt }],
        });
        if (res?.isError) {
          notify('error', 'The host rejected sending that message to chat.');
        }
      } catch (err) {
        notify('error', (err as Error).message || 'Could not send message to chat');
      }
    },
    [canMessage, notify],
  );

  const attachSnapshotContext = useCallback(async () => {
    const app = appRef.current;
    if (!app || !canContext || !data) return;
    const spendingAccount = data.accounts.find(a => a.accountId === data.spendingAccountId);
    const text = [
      `Personal Finance Snapshot (${data.mode} mode):`,
      `Net Worth: ${fmtMoney(data.summary.netWorth)} | Cash: ${fmtMoney(data.summary.liquidCash)} | Investments: ${fmtMoney(data.summary.investmentsTotal)} | Credit Debt: ${fmtMoney(data.summary.creditCardDebt)} | Loans: ${fmtMoney(data.summary.loansTotal)}`,
      ...(data.currencyWarning ? [data.currencyWarning] : []),
      `Spending view ${data.cashFlow.startDate} to ${data.cashFlow.endDate} (${spendingAccount ? `account ${quotedName(spendingAccount.name)}` : 'all accounts'}): Income ${fmtMoney(data.cashFlow.totalIncome)}, Spending ${fmtMoney(data.cashFlow.totalSpending)}, Net ${fmtMoney(data.cashFlow.netCashFlow)}`,
      ...(spendingAccount ? [QUOTED_NAMES_NOTE] : []),
    ].join('\n');
    try {
      await app.updateModelContext({
        content: [{ type: 'text', text }],
      });
      notify('info', 'Attached current balance snapshot to your next chat message.');
    } catch {
      // Surface does not support context updates.
    }
  }, [canContext, data, notify]);

  // -------------------------------------------------------------------------
  // Derived View Data
  // -------------------------------------------------------------------------

  const groupedAccounts = useMemo(() => {
    if (!data) return [];
    const sourceAccounts =
      showHiddenAccounts && data.mode === 'live'
        ? (data.allAccounts ?? data.accounts)
        : data.accounts;
    const order: Array<{ key: AccountType; label: string }> = [
      { key: 'depository', label: 'Checking & Savings' },
      { key: 'credit', label: 'Credit Cards' },
      { key: 'investment', label: 'Investments & Retirement' },
      { key: 'loan', label: 'Loans & Liabilities' },
      { key: 'other', label: 'Other Accounts' },
    ];
    return order
      .map((g) => {
        const items = sourceAccounts.filter((a) => a.type === g.key);
        // Group total always reflects only included (non-excluded) accounts.
        const total = items
          .filter((a) => !a.isExcluded)
          .reduce((s, a) => s + a.currentBalance, 0);
        return { ...g, items, total };
      })
      .filter((g) => g.items.length > 0);
  }, [data, showHiddenAccounts]);

  const duplicatePrimaryIds = useMemo(() => {
    const all = data?.allAccounts ?? [];
    return new Set(
      all.map((a) => a.duplicateOfAccountId).filter((id): id is string => Boolean(id)),
    );
  }, [data]);

  // Reset pagination to page 1 when switching Demo <-> Live partitions.
  useEffect(() => {
    setTxnPage(1);
  }, [data?.mode]);

  // Fetch paginated transactions directly from SQLite whenever the Transactions tab is active.
  useEffect(() => {
    if (activeTab !== 'transactions' || !connected || !data) {
      setTxnLoading(false);
      return;
    }
    let cancelled = false;
    setTxnLoading(true);
    setTxnError(null);
    setTxnRows([]);
    setTxnSummary(null);
    setTxnTotalCount(0);
    setTxnTotalPages(1);
    const delayMs = txnSearch.trim() ? 180 : 0;

    const timer = window.setTimeout(async () => {
      try {
        const minAmt = txnMinAmount.trim() ? Number(txnMinAmount) : undefined;
        const maxAmt = txnMaxAmount.trim() ? Number(txnMaxAmount) : undefined;
        const res = await callServerTool('app_query_transactions', {
          search: txnSearch.trim() || undefined,
          accountId: txnAccountId !== 'all' ? txnAccountId : undefined,
          transactionIds: txnIdsFilter?.ids,
          category: txnCategory !== 'all' ? txnCategory : undefined,
          tag: txnTag !== 'all' ? txnTag : undefined,
          startDate: txnStartDate || undefined,
          endDate: txnEndDate || undefined,
          minAmount: minAmt !== undefined && Number.isFinite(minAmt) ? minAmt : undefined,
          maxAmount: maxAmt !== undefined && Number.isFinite(maxAmt) ? maxAmt : undefined,
          pendingOnly: txnPendingOnly || undefined,
          sortBy: txnSort.field,
          sortDir: txnSort.dir,
          page: txnPage,
          pageSize: TXN_PAGE_SIZE,
        });
        if (cancelled) return;
        if (!Array.isArray(res.transactions) || res.mode !== data.mode) {
          throw new Error('Transaction data unavailable or data mode changed. Refresh and try again.');
        }
        const rows = res.transactions as FinanceTransaction[];
        const total = typeof res.totalCount === 'number' ? res.totalCount : rows.length;
        const pages = typeof res.totalPages === 'number' ? res.totalPages : 1;
        const returnedPage = typeof res.page === 'number' ? res.page : txnPage;
        setTxnRows(rows);
        setTxnTotalCount(total);
        setTxnTotalPages(pages);
        if (
          typeof res.totalInflow === 'number' &&
          typeof res.totalOutflow === 'number' &&
          typeof res.netAmount === 'number'
        ) {
          setTxnSummary({
            totalInflow: res.totalInflow,
            totalOutflow: res.totalOutflow,
            netAmount: res.netAmount,
          });
        } else {
          setTxnSummary(null);
        }
        if (returnedPage !== txnPage) setTxnPage(returnedPage);
      } catch (err) {
        if (!cancelled) {
          setTxnError((err as Error).message || 'Could not load transactions page');
          setSelectedTxns(new Map());
        }
      } finally {
        if (!cancelled) setTxnLoading(false);
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeTab,
    callServerTool,
    connected,
    data?.asOf,
    data?.mode,
    txnRetry,
    txnAccountId,
    txnCategory,
    txnTag,
    txnStartDate,
    txnEndDate,
    txnIdsFilter,
    txnMinAmount,
    txnMaxAmount,
    txnPage,
    txnPendingOnly,
    txnSearch,
    txnSort.dir,
    txnSort.field,
  ]);

  const allCategories = useMemo(() => {
    if (!data) return [];
    if (data.availableCategories && data.availableCategories.length > 0) {
      return data.availableCategories;
    }
    if (data.allCategories && data.allCategories.length > 0) return data.allCategories;
    return [...new Set(data.recentTransactions.map((t) => t.category))].sort();
  }, [data]);

  // Clear stale account/category filters when switching Demo <-> Live or deleting accounts,
  // while still permitting inspection of excluded/duplicate accounts present in `allAccounts`.
  useEffect(() => {
    if (!data) return;
    const knownAccounts = data.allAccounts ?? data.accounts;
    if (txnAccountId !== 'all' && !knownAccounts.some((a) => a.accountId === txnAccountId)) {
      setTxnAccountId('all');
    }
    if (txnCategory !== 'all' && allCategories.length > 0 && !allCategories.includes(txnCategory)) {
      setTxnCategory('all');
    }
    if (txnTag !== 'all' && !(data.availableTags ?? []).includes(txnTag)) {
      setTxnTag('all');
    }
    if (spendingAccountId !== 'all' && !knownAccounts.some((a) => a.accountId === spendingAccountId)) {
      spendingAccountIdRef.current = 'all';
      setSpendingAccountId('all');
    }
  }, [data, allCategories, txnAccountId, txnCategory, txnTag, spendingAccountId]);

  // Page and sort changes preserve the selection. A new filter defines a different set of rows.
  useEffect(() => {
    setSelectedTxns(new Map());
  }, [data?.mode, txnAccountId, txnCategory, txnTag, txnStartDate, txnEndDate, txnIdsFilter,
    txnMinAmount, txnMaxAmount, txnPendingOnly, txnSearch]);

  useEffect(() => {
    setShowCombinePanel(false);
    if (selectedTxns.size === 0) {
      setBulkCategory('');
      setBulkExclude('unchanged');
      setBulkTag('');
    }
  }, [selectedTxns]);

  // Keep any open DetailModal synchronized with the latest dashboard payload.
  const liveDetailTarget = useMemo<DetailTarget | null>(() => {
    if (!detailTarget || !data) return detailTarget;
    if (detailTarget.kind === 'subscription') {
      const freshBill = data.recurringBills.find(
        (b) => b.merchantKey === detailTarget.bill.merchantKey,
      );
      return freshBill ? { kind: 'subscription', bill: freshBill } : detailTarget;
    }
    if (detailTarget.kind === 'rule') {
      const freshRule = (data.recurringDecisions ?? []).find(
        (r) => r.merchantKey === detailTarget.rule.merchantKey,
      );
      return freshRule ? { kind: 'rule', rule: freshRule } : detailTarget;
    }
    const freshTxn =
      data.recentTransactions.find(
        (t) => t.transactionId === detailTarget.transaction.transactionId,
      ) ??
      txnRows.find((t) => t.transactionId === detailTarget.transaction.transactionId) ??
      detailTarget.transaction;
    const freshBackBill = detailTarget.backToSubscription
      ? (data.recurringBills.find(
          (b) => b.merchantKey === detailTarget.backToSubscription!.merchantKey,
        ) ?? detailTarget.backToSubscription)
      : undefined;
    const freshBackRule = detailTarget.backToRule
      ? ((data.recurringDecisions ?? []).find(
          (r) => r.merchantKey === detailTarget.backToRule!.merchantKey,
        ) ?? detailTarget.backToRule)
      : undefined;
    return {
      kind: 'transaction',
      transaction: freshTxn,
      backToSubscription: freshBackBill,
      backToRule: freshBackRule,
    };
  }, [detailTarget, data, txnRows]);

  const holdingsTotals = useMemo(() => {
    if (!data) return { marketValue: 0, costBasis: 0, gainLoss: 0, gainLossPct: 0, hasBasis: false };
    const marketValue = data.holdings.reduce((s, h) => s + h.marketValue, 0);
    const withBasis = data.holdings.filter((h) => h.costBasis != null && h.costBasis > 0);
    const costBasis = withBasis.reduce((s, h) => s + (h.costBasis ?? 0), 0);
    const mvWithBasis = withBasis.reduce((s, h) => s + h.marketValue, 0);
    const gainLoss = mvWithBasis - costBasis;
    const gainLossPct = costBasis > 0 ? (gainLoss / costBasis) * 100 : 0;
    return {
      marketValue,
      costBasis,
      gainLoss,
      gainLossPct,
      hasBasis: withBasis.length > 0 && costBasis > 0,
    };
  }, [data]);

  const accountsLabel =
    data?.simplefin.connected || data?.mode === 'live' ? 'Manage Accounts' : 'Add Accounts';

  const handleSync = async () => {
    if (!data) return;
    if (data.mode === 'demo') {
      if (await fetchDashboard(periodDaysRef.current)) notify('info', 'Refreshed Demo Mode dashboard.');
      return;
    }
    if (!data.simplefin.connected) {
      notify('info', `Nothing to sync: Sync fetches from SimpleFIN. To add or import data, choose ${accountsLabel}.`);
      return;
    }
    const syncReqId = ++dashboardReqIdRef.current;
    setBusy(true);
    try {
      const res = await callServerTool('app_sync_simplefin', { periodDays: periodDaysRef.current });
      if (syncReqId === dashboardReqIdRef.current && res.dashboard) {
        applyDashboardUpdate(res.dashboard as DashboardPayload);
      }
      const results = (res.results as Array<{ ok: boolean; detail: string; warnings: string[] }>) ?? [];
      const warnings = results.flatMap((r) => r.warnings);
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0) {
        notify('error', failed.map((f) => f.detail).join(' | '));
      } else if (warnings.length > 0) {
        notify('warn', `Synced with SimpleFIN notice: ${warnings.join(' | ')}`);
      } else {
        const nextDash = res.dashboard as DashboardPayload | undefined;
        const cachedNotice = nextDash
          ? getCachedSyncNotice(nextDash.simplefin.lastSyncedAt, nextDash.accounts)
          : null;
        if (cachedNotice) {
          notify(
            'warn',
            `Synced with SimpleFIN Bridge, but bank data is still cached from ${cachedNotice.bankUpdateLabel} (upstream banks typically refresh every ~24h).`,
          );
        } else if (results.length > 0) {
          notify('info', `SimpleFIN synced (${results.map((r) => r.detail).join('; ')}).`);
        } else {
          notify('info', 'Refreshed SimpleFIN dashboard.');
        }
      }
    } catch (err) {
      notify('error', (err as Error).message || 'SimpleFIN sync failed');
    } finally {
      if (syncReqId === dashboardReqIdRef.current) setBusy(false);
    }
  };

  const handleSyncAccount = async (acc: FinanceAccount) => {
    if (!data || data.mode !== 'live' || acc.provider !== 'simplefin') return;
    const prevUpdatedAt = acc.updatedAt;
    const syncReqId = ++dashboardReqIdRef.current;
    setSyncingAccountId(acc.accountId);
    try {
      const res = await callServerTool('app_sync_simplefin', {
        accountId: acc.accountId,
        periodDays: periodDaysRef.current,
      });
      const nextDashboard = res.dashboard as DashboardPayload | undefined;
      if (syncReqId === dashboardReqIdRef.current && nextDashboard?.summary) {
        applyDashboardUpdate(nextDashboard);
      }
      const results = (res.results as Array<{ ok: boolean; detail?: string; warnings?: string[] }> | undefined) ?? [];
      const firstErr = results.find((r) => !r.ok);
      if (firstErr) {
        notify('error', `Sync failed for ${acc.name}: ${firstErr.detail || 'Unknown error'}`);
        return;
      }
      const updatedAcc = nextDashboard?.accounts.find((a) => a.accountId === acc.accountId);
      if (updatedAcc && updatedAcc.updatedAt !== prevUpdatedAt) {
        notify('info', `Synced ${acc.name} — balance updated to ${fmtMoney(updatedAcc.currentBalance)}.`);
      } else {
        const freshnessLabel =
          getBalanceFreshness(updatedAcc?.updatedAt ?? prevUpdatedAt, {
            isDemo: acc.isDemo,
            provider: acc.provider,
          })?.shortLabel ?? 'earlier';
        notify(
          'warn',
          `Checked ${acc.name} — SimpleFIN Bridge still reports balance ${freshnessLabel}. Refresh or re-authenticate this bank in SimpleFIN Bridge if it stays stale.`,
        );
      }
    } catch (err) {
      notify('error', (err as Error).message || `Failed to sync ${acc.name}.`);
    } finally {
      setSyncingAccountId((prev) => (prev === acc.accountId ? null : prev));
    }
  };

  const handlePeriodChange = async (days: number) => {
    periodDaysRef.current = days;
    setPeriodDays(days);
    await fetchDashboard(days);
  };

  const handleChangeSpendingPeriod = useCallback(
    async (next: SpendingPeriod) => {
      explicitPeriodRef.current = false;
      spendingPeriodRef.current = next;
      setSpendingPeriod(next);
      spendingStartDateRef.current = '';
      spendingEndDateRef.current = '';
      setSpendingStartDate('');
      setSpendingEndDate('');
      const nextDays = spendingPeriodDays(next);
      periodDaysRef.current = nextDays;
      setPeriodDays(nextDays);
      await fetchDashboard(nextDays);
    },
    [fetchDashboard],
  );

  const handleLoadInvestmentHistory = useCallback(
    async (params: {
      period: InvestmentPeriod;
      accountId: string | null;
      source?: InvestmentHistorySource;
      forceRefresh?: boolean;
    }) => {
      const res = await callServerTool('app_investment_history', params);
      return res.performance as InvestmentPerformanceResponse;
    },
    [callServerTool],
  );

  const handleLoadInvestmentSavings = useCallback(
    async (params: { window: InvestmentSavingsWindow; accountId: string | null }) => {
      const res = await callServerTool('app_investment_savings', params);
      return res.investmentSavings as InvestmentSavingsSummary;
    },
    [callServerTool],
  );

  const handleUpdateTransaction = useCallback(
    async (input: {
      transactionId: string;
      category: string;
      note: string | null;
      excludeFromSpending: boolean;
      applyToMerchant: boolean;
      tags?: string[];
      splits?: Array<{ category: string; amount: number; note?: string | null }>;
    }) => {
      try {
        const res = await callServerTool('app_update_transaction', {
          ...input,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (res.dashboard) {
          applyDashboardUpdate(res.dashboard as DashboardPayload);
        }
        notify('info', input.applyToMerchant ? 'Saved category rule for merchant.' : 'Updated transaction.');
      } catch (err) {
        notify('error', (err as Error).message || 'Failed to update transaction.');
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );

  const handleMarkTransactionRecurring = useCallback(
    async (input: {
      transactionId: string;
      displayName: string;
      category: string;
      cadence: RecurringCadence;
      amount: number | null;
      note: string | null;
    }) => {
      try {
        const res = await callServerTool('app_mark_recurring', {
          ...input,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (res.dashboard) {
          applyDashboardUpdate(res.dashboard as DashboardPayload);
        }
        setTxnRows((prev) =>
          prev.map((t) =>
            t.transactionId === input.transactionId
              ? { ...t, category: input.category, categoryOverridden: true }
              : t,
          ),
        );
        notify('info', `Marked "${input.displayName}" as a ${input.cadence} recurring bill.`);
      } catch (err) {
        const msg = (err as Error).message || 'Failed to mark transaction as recurring.';
        notify('error', msg);
        throw err instanceof Error ? err : new Error(msg);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );

  const handleBulkUpdateTransactions = useCallback(async () => {
    if (selectedTxns.size === 0) return;
    setBulkBusy(true);
    try {
      const res = await callServerTool('app_bulk_update_txns', {
        transactionIds: [...selectedTxns.keys()],
        category: bulkCategory.trim() || undefined,
        excludeFromSpending:
          bulkExclude === 'exclude' ? true : bulkExclude === 'include' ? false : undefined,
        addTag: bulkTag.trim() || undefined,
        periodDays: data?.periodDays ?? periodDays,
      });
      if (res.dashboard) applyDashboardUpdate(res.dashboard as DashboardPayload);
      setSelectedTxns(new Map());
      const skipped = Number(res.tagLimitSkipped ?? 0);
      const message = `Updated ${Number(res.updated ?? 0)} transaction(s).`;
      if (skipped) {
        notify('warn', `${message} Skipped adding the tag on ${skipped} transaction(s) at the 12-tag limit.`);
      } else {
        notify('info', message);
      }
    } catch (err) {
      notify('error', (err as Error).message || 'Bulk update failed.');
    } finally {
      setBulkBusy(false);
    }
  }, [applyDashboardUpdate, bulkCategory, bulkExclude, bulkTag, callServerTool, data?.periodDays, notify, periodDays, selectedTxns]);

  const selectedOutflows = useMemo(() => {
    const byId = new Map(selectedTxns);
    // Prefer refreshed values when a selected row is available on the current page.
    for (const t of data?.recentTransactions ?? []) {
      if (byId.has(t.transactionId)) byId.set(t.transactionId, t);
    }
    for (const t of txnRows) {
      if (byId.has(t.transactionId)) byId.set(t.transactionId, t);
    }
    return [...byId.values()].filter(t => t.amount < 0).sort((a, b) => a.date.localeCompare(b.date));
  }, [selectedTxns, txnRows, data?.recentTransactions]);

  const openCombinePanel = useCallback(() => {
    if (selectedOutflows.length === 0) {
      notify('warn', 'Select at least one outflow (spending/payment) transaction to combine.');
      return;
    }
    const latest = selectedOutflows[selectedOutflows.length - 1];
    const nonTransfer = [...selectedOutflows].reverse().find((t) => t.category !== 'Transfer');
    setCombineMode('new');
    setCombineTargetKey('');
    setCombineName(latest.merchantName);
    setCombineCategory(nonTransfer?.category || latest.category || 'Loan Payment');
    // Auto-guess cadence from average interval between distinct dates
    const distinctDates = [...new Set(selectedOutflows.map((t) => t.date))].sort();
    let guessed: RecurringCadence = 'monthly';
    if (distinctDates.length >= 2) {
      const intervals: number[] = [];
      for (let i = 1; i < distinctDates.length; i++) {
        const diff = Math.round(
          (Date.parse(`${distinctDates[i]}T12:00:00Z`) - Date.parse(`${distinctDates[i - 1]}T12:00:00Z`)) /
            86_400_000,
        );
        if (diff > 0) intervals.push(diff);
      }
      if (intervals.length > 0) {
        const avg = intervals.reduce((s, v) => s + v, 0) / intervals.length;
        if (avg >= 6 && avg <= 8) guessed = 'weekly';
        else if (avg >= 12 && avg < 14.5) guessed = 'biweekly';
        else if (avg >= 14.5 && avg <= 17) guessed = 'semimonthly';
        else if (avg >= 25 && avg <= 35) guessed = 'monthly';
        else if (avg >= 345 && avg <= 385) guessed = 'annual';
      }
    }
    setCombineCadence(guessed);
    setCombineAmount(Math.abs(latest.amount).toFixed(2));
    setCombineNote('');
    setCombineIncludeFuture(true);
    setCombineUpdateCats(true);
    setShowCombinePanel(true);
  }, [selectedOutflows, notify]);

  const handleCombineSelectedTransactions = useCallback(async () => {
    if (selectedOutflows.length === 0) return;
    const rawAmt = combineAmount.trim().replace(/[$,\s]/g, '');
    const parsedAmt = rawAmt ? Number(rawAmt) : null;
    if (parsedAmt !== null && (!Number.isFinite(parsedAmt) || parsedAmt <= 0)) {
      notify('warn', 'Enter a positive dollar amount or leave it blank.');
      return;
    }
    setBulkBusy(true);
    try {
      const res = await callServerTool('app_combine_bill_txns', {
        transactionIds: selectedOutflows.map((t) => t.transactionId),
        targetBillKey: combineMode === 'existing' && combineTargetKey ? combineTargetKey : null,
        displayName: combineName.trim() || null,
        category: combineCategory.trim() || undefined,
        cadence: combineCadence,
        amount: parsedAmt,
        note: combineNote.trim() || null,
        includeFutureFromMerchants: combineIncludeFuture,
        updateTransactionCategories: combineUpdateCats,
        periodDays: data?.periodDays ?? periodDays,
      });
      if (res.dashboard) {
        applyDashboardUpdate(res.dashboard as DashboardPayload);
      }
      setShowCombinePanel(false);
      setSelectedTxns(new Map());
      notify(
        'info',
        `Combined ${Number(res.linkedCount ?? selectedOutflows.length)} transaction(s) into "${String(res.displayName ?? combineName)}".`,
      );
    } catch (err) {
      notify('error', (err as Error).message || 'Failed to combine transactions into bill.');
    } finally {
      setBulkBusy(false);
    }
  }, [
    applyDashboardUpdate,
    callServerTool,
    combineAmount,
    combineCadence,
    combineCategory,
    combineIncludeFuture,
    combineMode,
    combineName,
    combineNote,
    combineTargetKey,
    combineUpdateCats,
    data?.periodDays,
    notify,
    periodDays,
    selectedOutflows,
  ]);

  const handleAddCategory = useCallback(async () => {
    const clean = newCategoryName.trim();
    if (!clean) return;
    setCategoryBusy(true);
    try {
      const res = await callServerTool('app_add_category', {
        name: clean,
        periodDays: data?.periodDays ?? periodDays,
      });
      if (res.dashboard) {
        applyDashboardUpdate(res.dashboard as DashboardPayload);
      }
      setNewCategoryName('');
      notify('info', `Added category "${clean}".`);
    } catch (err) {
      notify('error', (err as Error).message || 'Failed to add category.');
    } finally {
      setCategoryBusy(false);
    }
  }, [applyDashboardUpdate, callServerTool, data?.periodDays, newCategoryName, notify, periodDays]);

  const handleDeleteCategory = useCallback(
    async (name: string, replacementCategory = 'Other') => {
      setCategoryBusy(true);
      try {
        const res = await callServerTool('app_delete_category', {
          name,
          replacementCategory,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (res.dashboard) {
          applyDashboardUpdate(res.dashboard as DashboardPayload);
        }
        setPendingDeleteCategory(null);
        setDeleteReplacementCategory('Other');
        const reassigned =
          typeof res.reassignedTransactions === 'number' ? res.reassignedTransactions : 0;
        notify(
          'info',
          reassigned > 0
            ? `Deleted "${name}" and reassigned ${reassigned} transaction(s) to ${replacementCategory}.`
            : `Deleted category "${name}".`,
        );
      } catch (err) {
        notify('error', (err as Error).message || 'Failed to delete category.');
      } finally {
        setCategoryBusy(false);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );

  const [exportingTransactions, setExportingTransactions] = useState(false);
  const handleExportTransactionsCsv = useCallback(async () => {
    if (!data) return;
    setExportingTransactions(true);
    try {
      const minAmt = txnMinAmount.trim() ? Number(txnMinAmount) : undefined;
      const maxAmt = txnMaxAmount.trim() ? Number(txnMaxAmount) : undefined;
      const filters = {
        search: txnSearch.trim() || undefined,
        accountId: txnAccountId !== 'all' ? txnAccountId : undefined,
        transactionIds: txnIdsFilter?.ids,
        category: txnCategory !== 'all' ? txnCategory : undefined,
        tag: txnTag !== 'all' ? txnTag : undefined,
        startDate: txnStartDate || undefined,
        endDate: txnEndDate || undefined,
        minAmount: minAmt !== undefined && Number.isFinite(minAmt) ? minAmt : undefined,
        maxAmount: maxAmt !== undefined && Number.isFinite(maxAmt) ? maxAmt : undefined,
        pendingOnly: txnPendingOnly || undefined,
        sortBy: txnSort.field,
        sortDir: txnSort.dir,
      };
      const { csv, count } = await transactionCsv(data.mode, (exportOffset) =>
        callServerTool('app_query_transactions', { ...filters, exportOffset }),
      );
      downloadCsv(csv, `transactions-${localDateStamp()}.csv`);
      notify('info', `Exported ${count} transaction(s) to CSV.`);
    } catch (err) {
      notify('error', (err as Error).message || 'Failed to export CSV.');
    } finally {
      setExportingTransactions(false);
    }
  }, [
    data,
    txnIdsFilter,
    txnSort,
    callServerTool,
    notify,
    txnAccountId,
    txnCategory,
    txnTag,
    txnEndDate,
    txnMaxAmount,
    txnMinAmount,
    txnPendingOnly,
    txnSearch,
    txnStartDate,
  ]);

  const handleSaveRuleNote = useCallback(
    async (rule: RecurringRule, note: string | null) => {
      try {
        const res = await callServerTool('app_set_recurring_rule', {
          merchantKey: rule.merchantKey,
          action: rule.action,
          displayName: rule.displayName,
          category: rule.category,
          cadence: rule.cadence,
          amount: rule.amount,
          note,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (res.dashboard) {
          const nextDashboard = res.dashboard as DashboardPayload;
          applyDashboardUpdate(nextDashboard);
          const updatedRule = nextDashboard.recurringDecisions?.find(
            (r) => r.merchantKey === rule.merchantKey,
          );
          if (updatedRule) {
            // Only update the modal if it is still inspecting this exact rule.
            setDetailTarget((prev) =>
              prev?.kind === 'rule' && prev.rule.merchantKey === rule.merchantKey
                ? { kind: 'rule', rule: updatedRule }
                : prev,
            );
          }
        }
        notify('info', `Saved note for "${rule.displayName || rule.merchantKey}".`);
      } catch (err) {
        const msg = (err as Error).message || 'Failed to save note.';
        notify('error', msg);
        throw err instanceof Error ? err : new Error(msg);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );



  const handleToggleAccountIncluded = useCallback(
    async (acc: FinanceAccount, nextIncluded: boolean) => {
      if (acc.isDemo) return;
      const nextOverride: 'auto' | 'keep' | 'hide' = nextIncluded
        ? acc.duplicateOfAccountId
          ? 'keep'
          : 'auto'
        : acc.duplicateOfAccountId
          ? 'auto'
          : 'hide';

      setBusy(true);
      try {
        const res = await callServerTool('app_set_dup_override', {
          accountId: acc.accountId,
          override: nextOverride,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (!res.dashboard) {
          throw new Error(
            'Server did not return updated account state. Close and reopen the Personal Finance panel to reconnect.',
          );
        }
        applyDashboardUpdate(res.dashboard as DashboardPayload);
        notify(
          'info',
          nextIncluded
            ? `Included "${acc.name}" in Net Worth and analytics.`
            : `Hidden "${acc.name}" from Net Worth, holdings, and transactions.`,
        );
      } catch (err) {
        notify('error', (err as Error).message || 'Could not update account visibility');
      } finally {
        setBusy(false);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );

  const handleSaveAccountBuffer = useCallback(
    async (accountId: string, bufferLow: number | null) => {
      setBusy(true);
      try {
        const res = await callServerTool('app_set_account_buffer', {
          accountId,
          bufferLow,
          safeToPayWindowDays,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (!res.dashboard) {
          throw new Error(
            'Server did not return updated buffer state. Close and reopen the Personal Finance panel to reconnect.',
          );
        }
        applyDashboardUpdate(res.dashboard as DashboardPayload);
        notify(
          'info',
          bufferLow == null
            ? 'Cleared account low-balance buffer.'
            : `Saved low-balance buffer (${fmtMoney(bufferLow)}).`,
        );
        return true;
      } catch (err) {
        notify('error', (err as Error).message || 'Could not update account buffer');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays, safeToPayWindowDays],
  );

  const handleSavePaySchedule = useCallback(
    async (schedule: PayScheduleConfig) => {
      setBusy(true);
      try {
        // Switch back to the Payday window so the updated schedule takes effect immediately.
        safeToPayWindowDaysRef.current = null;
        setSafeToPayWindowDays(null);
        const res = await callServerTool('app_set_pay_schedule', {
          frequency: schedule.frequency,
          dayOfWeek: schedule.dayOfWeek,
          dayOfMonth1: schedule.dayOfMonth1,
          dayOfMonth2: schedule.dayOfMonth2,
          safeToPayWindowDays: null,
          periodDays: data?.periodDays ?? periodDays,
        });
        if (!res.dashboard) {
          throw new Error(
            'Server did not return updated pay schedule. Close and reopen the Personal Finance panel to reconnect.',
          );
        }
        applyDashboardUpdate(res.dashboard as DashboardPayload);
        notify('info', `Saved pay schedule (${schedule.frequency}).`);
      } catch (err) {
        notify('error', (err as Error).message || 'Could not update pay schedule');
      } finally {
        setBusy(false);
      }
    },
    [applyDashboardUpdate, callServerTool, data?.periodDays, notify, periodDays],
  );

  const handleChangeSafeToPayWindow = useCallback(
    async (days: number | null) => {
      safeToPayWindowDaysRef.current = days;
      setSafeToPayWindowDays(days);
      const reqId = ++dashboardReqIdRef.current;
      setBusy(true);
      try {
        const custom = customSpendingRange();
        const res = (await callServerTool('app_get_dashboard', {
          periodDays: data?.periodDays ?? periodDays,
          spendingPeriod: explicitPeriodRef.current ? undefined : spendingPeriodRef.current,
          spendingAccountId:
            spendingAccountIdRef.current === 'all' ? null : spendingAccountIdRef.current,
          spendingStartDate: custom?.start,
          spendingEndDate: custom?.end,
          safeToPayWindowDays: days,
        })) as unknown as DashboardPayload;
        if (reqId === dashboardReqIdRef.current && res && res.summary) {
          setData(res);
        }
      } catch (err) {
        if (reqId === dashboardReqIdRef.current) {
          notify('error', (err as Error).message || 'Could not refresh Safe-to-Pay window');
        }
      } finally {
        if (reqId === dashboardReqIdRef.current) {
          setBusy(false);
        }
      }
    },
    [callServerTool, data?.periodDays, notify, periodDays],
  );

  const handleUpdateAlertStatus = useCallback(
    async (alertIds: string[], status: AlertStatus) => {
      if (!alertIds.length) return;
      try {
        const res = await callServerTool('app_set_alert_status', {
          alertIds,
          status,
          periodDays,
        });
        if (res.dashboard) {
          applyDashboardUpdate(res.dashboard as DashboardPayload);
        }
      } catch (err) {
        setBanner({
          kind: 'error',
          text: (err as Error).message || 'Failed to update alert status',
        });
      }
    },
    [applyDashboardUpdate, callServerTool, periodDays],
  );

  const saveTabOrder = useCallback(
    async (next: NavTab[]) => {
      setTabOrder(next);
      setData((prev) => (prev ? { ...prev, tabOrder: next, tabOrderSaved: true } : prev));
      try {
        await callServerTool('app_set_tab_order', { order: next });
      } catch (err) {
        notify('error', (err as Error).message || 'Could not save the tab order');
      }
    },
    [callServerTool, notify],
  );

  const handleTabDrop = useCallback(
    async (sourceTab: NavTab, targetTab: NavTab, side: 'before' | 'after') => {
      if (sourceTab === targetTab) return;
      const next = tabOrder.filter((t) => t !== sourceTab);
      const targetIdx = next.indexOf(targetTab);
      if (targetIdx < 0) return;
      const insertAt = side === 'after' ? targetIdx + 1 : targetIdx;
      next.splice(insertAt, 0, sourceTab);
      // Skip no-op drops that leave the tab in its existing position.
      if (next.every((t, idx) => t === tabOrder[idx])) return;

      await saveTabOrder(next);
    },
    [saveTabOrder, tabOrder],
  );

  const openAccountDetails = (acc: FinanceAccount) => {
    if (acc.type === 'investment' && data?.holdings.some((h) => h.accountId === acc.accountId)) {
      setActiveTab('investments');
      return;
    }
    drillIntoTransactions({ accountId: acc.accountId });
  };

  if (!data) {
    return (
      <div className={`pf-shell ${isPhone && canManagePasskeys ? 'pf-has-bottom-nav' : ''}`}>
        <div className="pf-empty">
          <RefreshCw size={22} className="pf-spin" style={{ marginBottom: 8 }} />
          <div>
            {connected ? 'Loading your financial overview...' : 'Connecting to Personal Finance...'}
          </div>
        </div>
      </div>
    );
  }

  const { summary, cashFlow, householdCashFlow } = data;
  const activeFilterCount = [
    txnAccountId !== 'all', txnCategory !== 'all', txnTag !== 'all', txnPendingOnly,
    txnStartDate, txnEndDate, txnMinAmount, txnMaxAmount,
  ].filter(Boolean).length;
  // A new live setup has nothing to show: offer the next step instead of pages of $0.00.
  const noAccounts = data.mode === 'live' && (data.allAccounts ?? data.accounts).length === 0;
  const runwayMonths = householdRunway(data);
  const spendingScope = {
    accountId: data.spendingAccountId ?? undefined,
    startDate: cashFlow.startDate,
    endDate: cashFlow.endDate,
  };
  const spendingCustomMode =
    spendingCustomPicked || Boolean(data.spendingStartDate && data.spendingEndDate);
  const activeRecurringBills = data.recurringBills.filter((b) => !b.isInactive);
  const lastUpdatedLabel = formatLastUpdated(data.simplefin.lastSyncedAt);
  const cachedSyncNotice =
    data.mode === 'live'
      ? getCachedSyncNotice(data.simplefin.lastSyncedAt, data.accounts)
      : null;
  const nwHistory = data.netWorthHistory ?? [];
  const assetSharePct =
    summary.totalAssets + summary.totalLiabilities > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (summary.totalAssets / (summary.totalAssets + summary.totalLiabilities)) * 100,
            ),
          ),
        )
      : summary.totalAssets < 0
        ? 0
        : 100;

  const notificationBanner = banner && (
        <div
          role={banner.kind === 'error' ? 'alert' : 'status'}
          className={`pf-banner pf-banner-${banner.kind}${bannerFading ? ' pf-banner-fading' : ''}`}
        >
          <div>{banner.text}</div>
          <button
            className="pf-btn pf-btn-sm"
            onClick={() => setBanner(null)}
            style={{ flexShrink: 0 }}
          >
            Dismiss
          </button>
        </div>
      
  );

  // An order saved earlier applies to the bottom bar too.
  const phoneOrder = data.tabOrderSaved ? tabOrder : PHONE_ORDER;
  // On a phone, a date-sorted list gets one heading per day instead of a date on every row.
  const byDay = isPhone && txnSort.field === 'date';
  const openPasskeys = () => window.parent.postMessage({ type: 'pf:open-passkeys' }, window.location.origin);

  return (
    <div className="pf-shell">
      <PullToRefresh onRefresh={() => fetchDashboard(periodDaysRef.current)} disabled={busy} />
      {/* Header */}
      <header className="pf-header">
        {!isPhone && <div className="pf-header-util">
          {!isViewOnly && (
            <button
              className={`pf-btn-util${data.simplefin.connected ? '' : ' pf-btn-util-primary'}`}
              aria-haspopup="dialog"
              onClick={() => setActiveTab('connections')}
            >
              <SlidersHorizontal size={12} />
              {accountsLabel}
            </button>
          )}
          {canManagePasskeys && (
            <button
              type="button"
              className="pf-btn-util"
              onClick={openPasskeys}
            >
              <KeyRound size={12} />
              {isViewOnly ? 'Account' : 'Manage Access'}
            </button>
          )}
        </div>}

        <div className="pf-header-main">
          <div className="pf-brand">
            <div className="pf-brand-icon">
              <img src={appIcon} alt="" />
            </div>
            <div className="pf-brand-text">
              <div className="pf-brand-title-row">
                <h1>Personal Finance</h1>
                {!isPhone && <a
                  className="pf-version-link"
                  href={RELEASE_NOTES_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Version ${APP_VERSION} — see what’s new`}
                  onClick={(e) => {
                    e.preventDefault();
                    void openExternalLink(RELEASE_NOTES_URL);
                  }}
                >
                  v{APP_VERSION}
                </a>}
              </div>
              <div className="pf-brand-meta">
                <span
                  className={`pf-badge ${data.mode === 'demo' ? 'pf-badge-demo' : 'pf-badge-live'}`}
                >
                  {data.mode === 'demo' ? 'Demo Mode' : data.simplefin.connected ? 'SimpleFIN Live' : 'Your Data'}
                </span>
                <span
                  className="pf-badge pf-badge-neutral pf-badge-readonly"
                  role={isPhone ? 'img' : undefined}
                  aria-label={isPhone ? 'Can’t move money' : undefined}
                  title="Bank connections are read-only: this app cannot move money."
                >
                  <Lock size={10} /> Can&rsquo;t move money
                </span>
                {isViewOnly && (
                  <span className="pf-badge pf-badge-indigo">
                    View Only
                  </span>
                )}
              </div>
              {data.mode === 'live' && (busy || lastUpdatedLabel) && (
                <span
                  className="pf-last-updated"
                  title={
                    !busy && cachedSyncNotice && data.simplefin.lastSyncedAt
                      ? `Last polled SimpleFIN: ${new Date(data.simplefin.lastSyncedAt).toLocaleString()} — ${cachedSyncNotice.note}`
                      : data.simplefin.lastSyncedAt &&
                          Number.isFinite(Date.parse(data.simplefin.lastSyncedAt))
                        ? `Last synced: ${new Date(data.simplefin.lastSyncedAt).toLocaleString()}`
                        : undefined
                  }
                >
                  {busy
                    ? 'Syncing…'
                    : cachedSyncNotice
                      ? isPhone
                        ? `Synced ${lastUpdatedLabel} · Bank ${cachedSyncNotice.bankUpdateLabel.replace(/^Today, /, '')}`
                        : `Synced ${lastUpdatedLabel} · Bank data ${cachedSyncNotice.bankUpdateLabel}`
                      : `Updated ${lastUpdatedLabel}`}
                </span>
              )}
            </div>
          </div>

          <div className="pf-actions">
            {canContext && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={attachSnapshotContext}
                title="Attach balance snapshot to your next chat prompt"
              >
                <Sparkles size={13} /> Attach to Chat
              </button>
            )}
            {!isViewOnly && (
              <button className="pf-btn pf-btn-sm" disabled={busy} onClick={handleSync}>
                <RefreshCw size={13} className={busy ? 'pf-spin' : ''} /> Sync
              </button>
            )}
            {isPhone && (
              <PopMenu
                label="Menu"
                className="pf-header-menu"
                buttonClass="pf-btn pf-btn-sm"
                button={<MoreHorizontal size={16} />}
                items={[
                  ...(!isViewOnly ? [{ key: 'accounts', label: accountsLabel, onSelect: () => setActiveTab('connections') }] : []),
                  ...(canManagePasskeys ? [{ key: 'access', label: isViewOnly ? 'Account' : 'Manage Access', onSelect: openPasskeys }] : []),
                  { key: 'version', label: `Version ${APP_VERSION}: what’s new`, onSelect: () => void openExternalLink(RELEASE_NOTES_URL) },
                ]}
              />
            )}
          </div>
        </div>
      </header>

      {data.currencyWarning && (
        <div role="status" className="pf-banner pf-banner-warn">{data.currencyWarning}</div>
      )}
      {/* Notification Banner (shown inside the accounts panel while it is open) */}
      {!accountsOpen && notificationBanner}

      {/* Demo Mode Hint */}
      {data.mode === 'demo' && activeTab === 'overview' && (
        <div className="pf-banner pf-banner-warn">
          <div>
            <strong>Demo Mode Active:</strong> Sample accounts, Vanguard ETF holdings, and 90 days
            of transactions are shown.
            {!isViewOnly && (
              <>
                {' '}To use your own accounts, choose <strong>{accountsLabel}</strong>: import a
                statement file, add an account by hand, or connect a bank through SimpleFIN.
              </>
            )}
          </div>
          {!isViewOnly && (
            <button
              className="pf-btn pf-btn-sm pf-btn-primary"
              onClick={() => setActiveTab('connections')}
              style={{ flexShrink: 0 }}
            >
              {accountsLabel}
            </button>
          )}
        </div>
      )}

      {arrangingTabs && (
        <TabArranger
          order={phoneOrder}
          labels={Object.fromEntries(PHONE_ORDER.map((id) => [id, SECTIONS[id][0]])) as Record<NavTab, string>}
          onChange={(next) => void saveTabOrder(next)}
          onClose={() => setArrangingTabs(false)}
        />
      )}

      {/* The installed app on a phone gets a bottom bar; everywhere else, draggable tabs. */}
      {isPhone && canManagePasskeys ? (
        <BottomNav
          order={phoneOrder}
          onArrange={isViewOnly ? undefined : () => setArrangingTabs(true)}
          active={activeTab}
          unread={(data.alerts ?? []).filter((a) => a.status === 'unread').length}
          onSelect={setActiveTab}
        />
      ) : (
      <nav className="pf-tabs" ref={tabsRef} aria-label="Finance Sections">
        {tabOrder.map((tabId) => {
          const unreadAlerts = (data.alerts ?? []).filter((a) => a.status === 'unread');
          const hasCriticalUnread = unreadAlerts.some((a) => a.severity === 'danger');
          const tabMeta: Record<NavTab, { icon: React.ReactNode; label: React.ReactNode }> = {
            overview: {
              icon: <Landmark size={14} />,
              label: 'Accounts & Balances',
            },
            investments: {
              icon: <Briefcase size={14} />,
              label: 'Investments',
            },
            transactions: {
              icon: <Receipt size={14} />,
              label: 'Transactions',
            },
            spending: {
              icon: <PieChart size={14} />,
              label: 'Spending Breakdown',
            },
            income: {
              icon: <Wallet size={14} />,
              label: 'Income',
            },
            subscriptions: {
              icon: <Repeat size={14} />,
              label: `Bills (${activeRecurringBills.length})`,
            },
            alerts: {
              icon: <Bell size={14} />,
              label: (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  Alerts
                  {unreadAlerts.length > 0 && (
                    <span
                      className={`pf-tab-badge ${hasCriticalUnread ? 'pf-tab-badge-danger' : ''}`}
                    >
                      {unreadAlerts.length}
                    </span>
                  )}
                </span>
              ),
            },
            reports: {
              icon: <CalendarRange size={14} />,
              label: 'Reports',
            },
          };

          const meta = tabMeta[tabId];
          const isDragging = draggedTab === tabId;
          const isDropBefore = dragOver?.tab === tabId && dragOver.side === 'before' && !isDragging;
          const isDropAfter = dragOver?.tab === tabId && dragOver.side === 'after' && !isDragging;

          return (
            <button
              key={tabId}
              type="button"
              draggable={!isViewOnly}
              aria-current={activeTab === tabId ? 'page' : undefined}
              className={[
                'pf-tab',
                activeTab === tabId ? 'active' : '',
                isDragging ? 'pf-tab-dragging' : '',
                isDropBefore ? 'pf-tab-drop-before' : '',
                isDropAfter ? 'pf-tab-drop-after' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={isViewOnly ? undefined : 'Drag to reorder tabs'}
              onClick={() => setActiveTab(tabId)}
              onDragStart={(e) => {
                setDraggedTab(tabId);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tabId);
              }}
              onDragOver={(e) => {
                if (!draggedTab) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (draggedTab === tabId) {
                  if (dragOver) setDragOver(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                const side: 'before' | 'after' =
                  e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                if (dragOver?.tab !== tabId || dragOver?.side !== side) {
                  setDragOver({ tab: tabId, side });
                }
              }}
              onDragLeave={(e) => {
                // Ignore dragleave bubbling when crossing child SVG/text nodes inside the button.
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dragOver?.tab === tabId) setDragOver(null);
              }}
              onDrop={(e) => {
                if (!draggedTab) return;
                e.preventDefault();
                const source = draggedTab;
                const rect = e.currentTarget.getBoundingClientRect();
                const side: 'before' | 'after' =
                  e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                setDraggedTab(null);
                setDragOver(null);
                if (DEFAULT_TAB_ORDER.includes(source)) {
                  void handleTabDrop(source, tabId, side);
                }
              }}
              onDragEnd={() => {
                setDraggedTab(null);
                setDragOver(null);
              }}
            >
              {meta.icon} {meta.label}
            </button>
          );
        })}
      </nav>
      )}

      {/* =================================================================== */}
      {/* TAB 1: ACCOUNTS & BALANCES OVERVIEW                                 */}
      {/* =================================================================== */}
      {noAccounts && activeTab !== 'alerts' && (
        <div className="pf-card pf-empty">
          <h2 style={{ margin: '0 0 6px', fontSize: 16 }}>No accounts yet</h2>
          <p style={{ margin: '0 0 12px' }}>
            {isViewOnly
              ? 'An owner needs to connect a bank or import a file.'
              : 'Connect a bank through SimpleFIN, or import a statement file.'}
          </p>
          {!isViewOnly && (
            <button type="button" className="pf-btn pf-btn-primary" onClick={() => setActiveTab('connections')}>
              Connect a bank or import a file
            </button>
          )}
        </div>
      )}

      {!noAccounts && activeTab === 'overview' && (
        <div>
          <section className="pf-hero">
            <div className="pf-hero-top">
              <div>
                <div className="pf-hero-label">Total Net Worth</div>
                <div className="pf-hero-value">{fmtMoney(summary.netWorth)}</div>
                <div className="pf-kpi-sub">Includes saved balances for synced and manual accounts.</div>
              </div>
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 12.5 }}>
                <div>
                  <div style={{ color: 'var(--pf-text-subtle)', fontSize: 11 }}>Total Assets</div>
                  <strong className="pf-positive">{fmtMoney(summary.totalAssets)}</strong>
                </div>
                <div>
                  <div style={{ color: 'var(--pf-text-subtle)', fontSize: 11 }}>
                    Total Liabilities
                  </div>
                  <strong>{fmtMoney(summary.totalLiabilities)}</strong>
                </div>
                {canMessage && (
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() =>
                      askInChat(
                        'Review my current accounts, balances, investments, and net worth, and highlight anything worth paying attention to.',
                      )
                    }
                  >
                    <MessageSquare size={12} /> Ask AI
                  </button>
                )}
              </div>
            </div>
            <div className="pf-bar-track" style={{ height: 8, marginTop: 12 }}>
              <div
                className="pf-bar-fill"
                style={{ width: `${assetSharePct}%`, background: 'var(--pf-accent)' }}
              />
            </div>
          </section>

          <section className="pf-kpi-grid">
            <div className="pf-kpi">
              <div className="pf-kpi-label">
                Liquid Cash <Wallet size={13} />
              </div>
              <div className="pf-kpi-value">{fmtMoney(summary.liquidCash)}</div>
              <div className="pf-kpi-sub">
                Checking {fmtMoney(summary.checkingTotal)} · Savings{' '}
                {fmtMoney(summary.savingsTotal)}
                {runwayMonths !== null && (
                  <span title="Household liquid cash divided by the last 30 days of net spending">
                    {runwayMonths > 99 ? ' · 99+ mo runway' : ' · ~' + runwayMonths.toFixed(1) + ' mo runway'}
                  </span>
                )}
              </div>
            </div>

            <div className="pf-kpi">
              <div className="pf-kpi-label">
                Investment Account Balances <TrendingUp size={13} />
              </div>
              <div className="pf-kpi-value">{fmtMoney(summary.investmentsTotal)}</div>
              <InvestmentBalanceSources data={data} formatMoney={fmtMoney} />
            </div>

            <div className="pf-kpi">
              <div className="pf-kpi-label">
                Credit Cards <CreditCard size={13} />
              </div>
              <div className="pf-kpi-value">{fmtMoney(summary.creditCardDebt)}</div>
              <div className="pf-kpi-sub">
                {summary.totalCreditLimit > 0
                  ? `${summary.creditUtilizationPct}% of ${fmtMoney(summary.totalCreditLimit)} limit${summary.cardsMissingLimit ? " (known limits only)" : ""}`
                  : 'Current card balances'}
              </div>
            </div>

            <div className="pf-kpi">
              <div className="pf-kpi-label">
                {householdCashFlow.periodDays}d Household Net Cash Flow
                {householdCashFlow.netCashFlow >= 0 ? (
                  <ArrowUpRight size={13} className="pf-positive" />
                ) : (
                  <ArrowDownRight size={13} className="pf-danger-text" />
                )}
              </div>
              <div
                className={`pf-kpi-value ${householdCashFlow.netCashFlow >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
              >
                {fmtMoney(householdCashFlow.netCashFlow)}
              </div>
              <div className="pf-kpi-sub">
                In {fmtMoney(householdCashFlow.totalIncome)} · Net spending {fmtMoney(householdCashFlow.totalSpending)}
              </div>
            </div>
          </section>

          {data.safeToPay && (
            <SafeToPayCard
              safeToPay={data.safeToPay}
              selectedWindowDays={safeToPayWindowDays}
              busy={busy}
              editingAccountId={editingBufferAccountId}
              onClearEditingAccount={() => setEditingBufferAccountId(null)}
              onChangeWindowDays={(days) => void handleChangeSafeToPayWindow(days)}
              onSaveBuffer={handleSaveAccountBuffer}
              onOpenIncomeTab={() => setActiveTab('income')}
            />
          )}

          <section className="pf-card">
            <div className="pf-card-header">
              <h2 className="pf-card-title">
                <Landmark size={15} /> Accounts ({summary.accountCount}
                {data.duplicateAccountCount > 0
                  ? ` active · ${data.duplicateAccountCount} hidden`
                  : ''}
                )
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {!isViewOnly && data.mode === 'live' && (data.allAccounts?.length ?? 0) > 0 && (
                  <button
                    className={`pf-btn pf-btn-sm ${showHiddenAccounts ? 'pf-btn-primary' : ''}`}
                    onClick={() => setShowHiddenAccounts((v) => !v)}
                    title="Show duplicate and hidden accounts with checkboxes to include or exclude them"
                  >
                    {showHiddenAccounts ? <EyeOff size={12} /> : <Eye size={12} />}
                    {showHiddenAccounts
                      ? 'Done Managing'
                      : data.duplicateAccountCount > 0
                        ? 'Show Duplicates / Hidden'
                        : 'Manage Visibility'}
                  </button>
                )}
              </div>
            </div>

            {showHiddenAccounts && data.mode === 'live' && (
              <div className="pf-banner pf-banner-info" style={{ marginBottom: 12 }}>
                <div>
                  Check or uncheck any account below to include or hide it from Net Worth, holdings,
                  and transactions. Duplicated accounts (e.g., shared Vanguard accounts across two
                  logins) are shown alongside their primary copy.
                </div>
              </div>
            )}

            {groupedAccounts.length === 0 ? (
              <div className="pf-empty">
                <p style={{ marginBottom: 12 }}>No live accounts connected yet.</p>
                {!isViewOnly && (
                  <button
                    className="pf-btn pf-btn-primary"
                    onClick={() => setActiveTab('connections')}
                  >
                    <Plus size={14} /> Add Accounts
                  </button>
                )}
              </div>
            ) : (
              groupedAccounts.map((group) => (
                <div key={group.key} className="pf-group">
                  <div className="pf-group-header">
                    <span>{group.label}</span>
                    <span>{fmtMoney(group.total)}</span>
                  </div>
                  <div className="pf-account-list">
                    {group.items.map((acc) => {
                      const utilPct =
                        acc.type === 'credit' && acc.creditLimit && acc.creditLimit > 0
                          ? Math.min(
                              100,
                              Math.max(0, Math.round((acc.currentBalance / acc.creditLimit) * 100)),
                            )
                          : null;
                      const isPrimaryWithDup =
                        !acc.isExcluded && duplicatePrimaryIds.has(acc.accountId);
                      const freshness = getBalanceFreshness(acc.updatedAt, acc);
                      return (
                        <div
                          key={acc.accountId}
                          role="button"
                          tabIndex={0}
                          className={`pf-account-row ${acc.isExcluded ? 'pf-account-row-excluded' : ''}`}
                          onClick={() => openAccountDetails(acc)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              openAccountDetails(acc);
                            }
                          }}
                        >
                          <div className="pf-account-left">
                            {showHiddenAccounts && !acc.isDemo && (
                              <label
                                className="pf-checkbox-hit"
                                onClick={(e) => e.stopPropagation()}
                                title={
                                  acc.isExcluded
                                    ? 'Check to include this account in Net Worth'
                                    : 'Uncheck to hide/exclude this account'
                                }
                              >
                                <input
                                  type="checkbox"
                                  className="pf-checkbox"
                                  checked={!acc.isExcluded}
                                  disabled={busy}
                                  aria-label={`Include ${acc.name} in Net Worth`}
                                  onChange={() =>
                                    void handleToggleAccountIncluded(acc, acc.isExcluded)
                                  }
                                />
                              </label>
                            )}
                            <span className="pf-dot" style={{ background: acc.accentColor }} />
                            <div style={{ minWidth: 0 }}>
                              <div className="pf-account-name">
                                {acc.name}
                                {acc.mask && (
                                  <span
                                    style={{
                                      color: 'var(--pf-text-subtle)',
                                      fontWeight: 500,
                                      marginLeft: 6,
                                      fontSize: 12,
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    •••• {acc.mask}
                                  </span>
                                )}
                              </div>
                              <div className="pf-account-sub">
                                <span>{acc.institutionName}</span>
                                <span>·</span>
                                <span style={{ textTransform: 'capitalize' }}>{acc.subtype}</span>
                                {acc.type === 'investment' && data.mode === 'live' && (
                                  <span>{investmentAccountSource(acc.provider)}</span>
                                )}
                                {acc.isExcluded && (
                                  <span className="pf-badge pf-badge-demo">
                                    {acc.duplicateOverride === 'hide' ? 'Hidden' : 'Duplicate'}
                                  </span>
                                )}
                                {!acc.isExcluded && acc.duplicateOverride === 'keep' && (
                                  <span className="pf-badge pf-badge-live">Kept Separate</span>
                                )}
                                {showHiddenAccounts && isPrimaryWithDup && (
                                  <span className="pf-badge pf-badge-indigo">Primary</span>
                                )}
                                {utilPct !== null && (
                                  <span className="pf-badge pf-badge-indigo">
                                    {utilPct}% util
                                  </span>
                                )}
                                {freshness?.isStale && (
                                  <>
                                    <span className="pf-badge pf-badge-warn" title={freshness.tooltip}>
                                      <AlertTriangle size={11} />
                                      Stale · {freshness.ageLabel}
                                    </span>
                                    {acc.provider === 'simplefin' && (
                                      <button
                                        type="button"
                                        className="pf-badge pf-badge-btn pf-badge-neutral"
                                        disabled={busy || syncingAccountId !== null}
                                        title={`Sync ${acc.name} from SimpleFIN Bridge`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleSyncAccount(acc);
                                        }}
                                      >
                                        <RefreshCw
                                          size={11}
                                          className={syncingAccountId === acc.accountId ? 'pf-spin' : ''}
                                        />
                                        {syncingAccountId === acc.accountId ? 'Syncing…' : 'Sync'}
                                      </button>
                                    )}
                                  </>
                                )}
                                {acc.type === 'depository' && !acc.isExcluded && (
                                  <button
                                    type="button"
                                    className={`pf-badge pf-badge-btn ${
                                      acc.bufferLow != null &&
                                      (acc.availableBalance ?? acc.currentBalance) < acc.bufferLow
                                        ? 'pf-badge-danger'
                                        : acc.bufferLow != null
                                          ? 'pf-badge-live'
                                          : 'pf-badge-neutral'
                                    }`}
                                    title="Configure low-balance buffer for this account"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setEditingBufferAccountId(acc.accountId);
                                    }}
                                  >
                                    {acc.bufferLow != null
                                      ? (acc.availableBalance ?? acc.currentBalance) < acc.bufferLow
                                        ? `Below buffer (${fmtMoney(acc.bufferLow)})`
                                        : `Buffer ${fmtMoney(acc.bufferLow)}`
                                      : '+ Buffer'}
                                  </button>
                                )}
                              </div>
                              {showHiddenAccounts && acc.duplicateReason && (
                                <div style={{ fontSize: 11, color: 'var(--pf-warn)', marginTop: 2 }}>
                                  {acc.duplicateOfAccountName
                                    ? `${acc.duplicateReason} · Duplicate of ${acc.duplicateOfAccountName}`
                                    : acc.duplicateReason}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="pf-account-right">
                            <div
                              className="pf-amount"
                              style={
                                acc.isExcluded ? { textDecoration: 'line-through' } : undefined
                              }
                            >
                              {fmtMoney(acc.currentBalance)}
                            </div>
                            {acc.availableBalance !== null && (
                              <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                                {fmtMoney(acc.availableBalance)} avail
                              </div>
                            )}
                            {freshness && (
                              <div
                                className={
                                  freshness.isStale
                                    ? 'pf-account-bal-date pf-account-bal-date-stale'
                                    : 'pf-account-bal-date'
                                }
                                title={freshness.tooltip}
                              >
                                Balance: {freshness.dateTimeLabel}
                              </div>
                            )}
                            <div
                              className="pf-account-bal-date"
                              title={
                                acc.latestTransactionDate
                                  ? `Most recent synced transaction: ${acc.latestTransactionDate}`
                                  : 'No transactions synced for this account yet'
                              }
                            >
                              Latest txn: {formatTxnDateShort(acc.latestTransactionDate) ?? '—'}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </section>

          {nwHistory.length > 0 && (
            <section className="pf-card" style={{ marginTop: 14 }}>
              <div className="pf-card-header">
                <h3 className="pf-card-title">
                  <TrendingUp size={15} /> Net Worth History
                </h3>
                {nwHistory.length < 2 && (
                  <span className="pf-badge pf-badge-neutral">1 snapshot</span>
                )}
              </div>
              <div className="pf-kpi-sub">Uses recorded balances from synced and manual accounts.</div>
              <NetWorthChart data={nwHistory} />
            </section>
          )}

          <div className="pf-two-col">
            <div className="pf-card">
              <div className="pf-card-header">
                <h3 className="pf-card-title">Monthly Cash Flow</h3>
                <button className="pf-btn pf-btn-sm" onClick={() => setActiveTab('spending')}>
                  Details
                </button>
              </div>
              <CashFlowChart
                data={(() => {
                  // Cap Overview's compact half-width chart to the latest 6 months so labels stay legible.
                  const recent = data.monthlyTrend.slice(-6);
                  const firstActiveIdx = recent.findIndex((m) => m.income !== 0 || m.spending !== 0);
                  return firstActiveIdx > 0 ? recent.slice(firstActiveIdx) : recent;
                })()}
              />
            </div>

            <div className="pf-card">
              <div className="pf-card-header">
                <h3 className="pf-card-title">Recent Activity</h3>
                <button
                  className="pf-btn pf-btn-sm"
                  onClick={() => drillIntoTransactions({})}
                >
                  View All
                </button>
              </div>
              {data.recentTransactions.length === 0 ? (
                <div className="pf-empty">No transactions synced yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {data.recentTransactions.slice(0, 6).map((t) => (
                    <div
                      key={t.transactionId}
                      role="button"
                      tabIndex={0}
                      className="pf-recent-row"
                      onClick={() => setDetailTarget({ kind: 'transaction', transaction: t })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setDetailTarget({ kind: 'transaction', transaction: t });
                        }
                      }}
                      title="Click to inspect transaction details"
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', fontWeight: 600, fontSize: 12.5 }}>
                          <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {t.merchantName}
                          </span>
                          {t.pending && (
                            <span
                              className="pf-badge pf-badge-demo"
                              style={{ marginLeft: 6, fontSize: 10 }}
                            >
                              Pending
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                          {friendlyDate(t.date)} · {t.category} · {t.institutionName}
                        </div>
                      </div>
                      <div
                        className={`pf-amount ${t.amount > 0 ? 'pf-positive' : 'pf-negative'}`}
                        style={{ flexShrink: 0 }}
                      >
                        {fmtMoney(t.amount, true)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 2: INVESTMENTS & HOLDINGS (E.G., VANGUARD)                      */}
      {/* =================================================================== */}
      {!noAccounts && activeTab === 'investments' && (
        <InvestmentsTab
          data={data}
          canMessage={canMessage}
          busy={busy}
          onRefreshPrices={isViewOnly ? undefined : async () => {
            try {
              const res = await callServerTool('app_refresh_prices', { periodDays });
              if (res.dashboard) applyDashboardUpdate(res.dashboard as DashboardPayload);
              const updated = Number(res.updatedHoldings ?? 0);
              notify(
                'info',
                updated > 0
                  ? `Updated live quotes for ${updated} holding(s).`
                  : 'No live quotes updated.',
              );
            } catch (err) {
              notify('error', (err as Error).message || 'Failed to refresh live prices.');
            }
          }}
          onLoadInvestmentHistory={handleLoadInvestmentHistory}
          onLoadInvestmentSavings={handleLoadInvestmentSavings}
          onDrillDown={(opts) =>
            drillIntoTransactions({
              transactionIds: opts.transactionIds,
              filterLabel: opts.label,
            })
          }
          onAskAi={askInChat}
          fmtMoney={fmtMoney}
          fmtCompact={fmtCompact}
          fmtSignedPct={fmtSignedPct}
        />
      )}

      {/* =================================================================== */}
      {/* TAB 3: TRANSACTIONS LEDGER                                          */}
      {/* =================================================================== */}
      {!noAccounts && activeTab === 'transactions' && (
        <div className="pf-card">
          <div className="pf-toolbar">
            {/* On a phone the search has its own row, so Filters and Actions share the next one. */}
            <div style={{ position: 'relative', flex: isPhone ? '1 1 100%' : '1 1 200px' }}>
              <Search
                size={13}
                style={{
                  position: 'absolute',
                  left: 10,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--pf-text-subtle)',
                }}
              />
              <input
                className="pf-input"
                style={{ width: '100%', paddingLeft: 30 }}
                aria-label="Search transactions"
                placeholder="Search merchant, bank, description, or category..."
                value={txnSearch}
                onChange={(e) => {
                  setTxnSearch(e.target.value);
                  setTxnPage(1);
                }}
              />
            </div>

            <button
              type="button"
              className="pf-btn pf-btn-sm pf-filters-toggle"
              aria-expanded={showTxnFilters}
              onClick={() => setShowTxnFilters((v) => !v)}
            >
              <SlidersHorizontal size={12} /> Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
            </button>
            <div className={`pf-txn-filters${showTxnFilters ? ' open' : ''}`}>
            <select
              className="pf-select"
              aria-label="Account"
              value={txnAccountId}
              onChange={(e) => {
                setTxnAccountId(e.target.value);
                setTxnPage(1);
              }}
            >
              <option value="all">All Accounts</option>
              {data.accounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.institutionName} — {a.name}
                  {a.mask ? ` (••••${a.mask})` : ''}
                </option>
              ))}
              {data.mode === 'live' &&
                (data.allAccounts ?? []).some((a) => a.isExcluded) && (
                  <optgroup label="Duplicates / Hidden">
                    {(data.allAccounts ?? [])
                      .filter((a) => a.isExcluded)
                      .map((a) => (
                        <option key={a.accountId} value={a.accountId}>
                          {a.institutionName} — {a.name}
                          {a.mask ? ` (••••${a.mask})` : ''} [Hidden]
                        </option>
                      ))}
                  </optgroup>
                )}
            </select>

            <select
              className="pf-select"
              aria-label="Category"
              value={txnCategory}
              onChange={(e) => {
                setTxnCategory(e.target.value);
                setTxnPage(1);
              }}
            >
              <option value="all">All Categories</option>
              {allCategories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>

            {(data.availableTags?.length ?? 0) > 0 && (
              <select
                className="pf-select"
                aria-label="Tag"
                value={txnTag}
                onChange={(e) => {
                  setTxnTag(e.target.value);
                  setTxnPage(1);
                }}
              >
                <option value="all">All Tags</option>
                {data.availableTags!.map((tag) => (
                  <option key={tag} value={tag}>
                    #{tag}
                  </option>
                ))}
              </select>
            )}

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={txnPendingOnly}
                onChange={(e) => {
                  setTxnPendingOnly(e.target.checked);
                  setTxnPage(1);
                }}
              />
              Pending
            </label>

            <label className="pf-inline-field">
            From
            <input
              className="pf-input"
              type="date"
              title="From date"
              style={{ width: 150, fontSize: 12 }}
              value={txnStartDate}
              onChange={(e) => {
                setTxnStartDate(e.target.value);
                setTxnPage(1);
              }}
            />
            </label>
            <label className="pf-inline-field">
            To
            <input
              className="pf-input"
              type="date"
              title="To date"
              style={{ width: 150, fontSize: 12 }}
              value={txnEndDate}
              onChange={(e) => {
                setTxnEndDate(e.target.value);
                setTxnPage(1);
              }}
            />
            </label>
            <label className="pf-inline-field">
              Min
              <input
              className="pf-input"
              type="number"
              placeholder="Min $"
              aria-label="Minimum amount"
              style={{ width: 80, fontSize: 12 }}
              value={txnMinAmount}
              onChange={(e) => {
                setTxnMinAmount(e.target.value);
                setTxnPage(1);
              }}
            />
            </label>
            <label className="pf-inline-field">
              Max
              <input
              className="pf-input"
              type="number"
              placeholder="Max $"
              aria-label="Maximum amount"
              style={{ width: 80, fontSize: 12 }}
              value={txnMaxAmount}
              onChange={(e) => {
                setTxnMaxAmount(e.target.value);
                setTxnPage(1);
              }}
            />
            </label>
            </div>
            {txnIdsFilter && (
              <button
                type="button"
                className="pf-badge pf-badge-btn pf-badge-indigo"
                title="Click to clear this transaction subset filter"
                onClick={() => {
                  setTxnIdsFilter(null);
                  setTxnPage(1);
                }}
              >
                {txnIdsFilter.label} ({txnIdsFilter.ids.length}) ×
              </button>
            )}
            {(txnSearch || txnAccountId !== 'all' || txnCategory !== 'all' || txnTag !== 'all' || txnStartDate || txnEndDate || txnMinAmount || txnMaxAmount || txnPendingOnly || txnIdsFilter) && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={() => {
                  setTxnSearch('');
                  setTxnAccountId('all');
                  setTxnCategory('all');
                  setTxnTag('all');
                  setTxnStartDate('');
                  setTxnEndDate('');
                  setTxnMinAmount('');
                  setTxnMaxAmount('');
                  setTxnPendingOnly(false);
                  setTxnIdsFilter(null);
                  setTxnPage(1);
                }}
              >
                Clear
              </button>
            )}
            {isPhone ? (
              <>
              <PopMenu
                label="More transaction actions"
                buttonClass="pf-btn pf-btn-sm"
                button={<><MoreHorizontal size={14} /> Actions</>}
                items={[
                  { key: 'export', label: exportingTransactions ? 'Exporting…' : 'Export CSV', disabled: exportingTransactions || txnLoading || !!txnError, onSelect: () => void handleExportTransactionsCsv() },
                  { key: 'rules', label: 'Pattern rules', disabled: isViewOnly, onSelect: () => setShowPatternRules((v) => !v) },
                  { key: 'recategorize', label: 'Re-evaluate categories', disabled: isViewOnly, onSelect: () => setShowRecategorize((v) => !v) },
                  { key: 'categories', label: `Categories (${data.managedCategories?.length ?? allCategories.length})`, onSelect: () => setShowCategoriesPanel((v) => !v) },
                ]}
              />
            {(data.merchantCategoryRules?.length ?? 0) > 0 && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={() => setShowMerchantRules((v) => !v)}
              >
                Rules ({data.merchantCategoryRules.length})
              </button>
            )}
              </>
            ) : (
              <>
            <button className="pf-btn pf-btn-sm" disabled={exportingTransactions || txnLoading || !!txnError} onClick={handleExportTransactionsCsv}>
              <Download size={12} /> {exportingTransactions ? 'Exporting…' : 'Export CSV'}
            </button>
            {(data.merchantCategoryRules?.length ?? 0) > 0 && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={() => setShowMerchantRules((v) => !v)}
              >
                Rules ({data.merchantCategoryRules.length})
              </button>
            )}
            <button
              className="pf-btn pf-btn-sm"
              disabled={isViewOnly}
              onClick={() => setShowPatternRules((v) => !v)}
            >
              Pattern rules
            </button>
            <button
              className="pf-btn pf-btn-sm"
              title="Re-run automatic categorization over all transactions, keeping what you set yourself"
              disabled={isViewOnly}
              onClick={() => setShowRecategorize((v) => !v)}
            >
              Re-evaluate categories
            </button>
            <button
              className="pf-btn pf-btn-sm"
              onClick={() => setShowCategoriesPanel((v) => !v)}
            >
              <Tag size={12} /> Categories ({data.managedCategories?.length ?? allCategories.length})
            </button>
              </>
            )}

            {canMessage && (
              <button
                className="pf-btn pf-btn-sm"
                onClick={() =>
                  askInChat(
                    `Analyze my recent transactions${txnCategory !== 'all' ? ` in ${quotedName(txnCategory)}` : ''}${txnSearch ? ` matching ${quotedName(txnSearch)}` : ''} and highlight notable patterns.${txnCategory !== 'all' || txnSearch ? ` ${QUOTED_NAMES_NOTE}` : ''}`,
                  )
                }
              >
                <MessageSquare size={12} /> Ask AI
              </button>
            )}
          </div>

          {showMerchantRules && (data.merchantCategoryRules?.length ?? 0) > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10, padding: 8, borderRadius: 8, background: 'var(--pf-surface-alt, rgba(128,128,128,0.08))' }}>
              {data.merchantCategoryRules.map((r) => (
                <span key={r.merchantKey} className="pf-badge pf-badge-neutral" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {r.merchantKey} → {r.category}{r.excludeFromSpending ? ' (Excluded)' : ''}
                  <button
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', padding: 0 }}
                    disabled={isViewOnly}
                    title="Delete rule"
                    onClick={async () => {
                      const res = await callServerTool('app_delete_cat_rule', {
                        merchantKey: r.merchantKey,
                        periodDays: data.periodDays,
                      });
                      if (res.dashboard) applyDashboardUpdate(res.dashboard as DashboardPayload);
                    }}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}

          {showRecategorize && (
            <RecategorizePanel
              callServerTool={callServerTool}
              periodDays={data.periodDays}
              onDashboard={applyDashboardUpdate}
              notify={notify}
              onClose={() => setShowRecategorize(false)}
            />
          )}

          {!isViewOnly && showPatternRules && (
            <PatternRulesPanel
              callServerTool={callServerTool}
              categories={allCategories}
              managedCategories={data.managedCategories}
              accounts={data.accounts}
              periodDays={data.periodDays}
              onDashboard={applyDashboardUpdate}
              notify={notify}
              onClose={() => setShowPatternRules(false)}
            />
          )}

          {showCategoriesPanel && (
            <div className="pf-cat-manager">
              <div className="pf-cat-manager-header">
                <span style={{ fontWeight: 600, fontSize: 12 }}>Manage Categories</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    className="pf-input"
                    type="text"
                    placeholder="New category name..."
                    maxLength={60}
                    style={{ width: 200, fontSize: 12 }}
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newCategoryName.trim() && !categoryBusy) {
                        e.preventDefault();
                        void handleAddCategory();
                      }
                    }}
                  />
                  <button
                    className="pf-btn pf-btn-sm pf-btn-primary"
                    disabled={categoryBusy || !newCategoryName.trim()}
                    onClick={() => void handleAddCategory()}
                  >
                    <Plus size={12} /> Add
                  </button>
                </div>
              </div>

              <div className="pf-cat-chips">
                {(data.managedCategories ?? []).map((cat) => (
                  <span key={cat.name} className="pf-cat-chip">
                    <span className="pf-cat-dot" style={{ background: cat.color }} />
                    <span>{cat.name}</span>
                    {cat.transactionCount > 0 && (
                      <span className="pf-cat-count">{cat.transactionCount}</span>
                    )}
                    {cat.isCustom && <span className="pf-cat-custom">Custom</span>}
                    {canDeleteCategory(cat.name) && (
                      <button
                        type="button"
                        className="pf-cat-del"
                        title={`Delete ${cat.name}`}
                        disabled={categoryBusy}
                        onClick={() => {
                          if (cat.transactionCount === 0) {
                            void handleDeleteCategory(cat.name, 'Other');
                          } else {
                            setPendingDeleteCategory({
                              name: cat.name,
                              count: cat.transactionCount,
                            });
                            setDeleteReplacementCategory('Other');
                          }
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </span>
                ))}
              </div>

              {pendingDeleteCategory && (
                <div className="pf-cat-confirm">
                  <span>
                    Delete <strong>{pendingDeleteCategory.name}</strong>?{' '}
                    {pendingDeleteCategory.count} transaction(s) will be reassigned to:
                  </span>
                  <select
                    className="pf-select"
                    style={{ width: 'auto', minWidth: 140, fontSize: 12 }}
                    value={deleteReplacementCategory}
                    onChange={(e) => setDeleteReplacementCategory(e.target.value)}
                  >
                    {allCategories
                      .filter((c) => c !== pendingDeleteCategory.name)
                      .map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                  </select>
                  <button
                    className="pf-btn pf-btn-sm pf-btn-danger"
                    disabled={categoryBusy}
                    onClick={() =>
                      void handleDeleteCategory(
                        pendingDeleteCategory.name,
                        deleteReplacementCategory,
                      )
                    }
                  >
                    Delete
                  </button>
                  <button
                    className="pf-btn pf-btn-sm"
                    disabled={categoryBusy}
                    onClick={() => setPendingDeleteCategory(null)}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="pf-pagination-bar" style={{ marginBottom: 10 }}>
            <span style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
              {txnLoading
                ? 'Loading transactions…'
                : txnError ? 'Transactions unavailable' : txnTotalCount === 0
                  ? '0 matching transactions'
                  : `Showing ${((txnPage - 1) * TXN_PAGE_SIZE + 1).toLocaleString()}–${Math.min(
                      txnPage * TXN_PAGE_SIZE,
                      txnTotalCount,
                    ).toLocaleString()} of ${txnTotalCount.toLocaleString()} transactions`}
              {!txnLoading && txnSummary && txnTotalCount > 0 && (
                <span style={{ marginLeft: 10 }}>
                  · In: <strong className="pf-positive">{fmtMoney(txnSummary.totalInflow, true)}</strong> · Out:{' '}
                  <strong className="pf-danger-text">{fmtMoney(-txnSummary.totalOutflow)}</strong> · Net:{' '}
                  <strong>{fmtMoney(txnSummary.netAmount, true)}</strong>
                </span>
              )}
            </span>
            {txnTotalPages > 1 && (
              <div className="pf-pagination-controls">
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={txnLoading || txnPage <= 1}
                  onClick={() => setTxnPage(1)}
                >
                  First
                </button>
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={txnLoading || txnPage <= 1}
                  onClick={() => setTxnPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={13} /> Prev
                </button>
                <span className="pf-pagination-page">
                  Page {txnPage} of {txnTotalPages}
                </span>
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={txnLoading || txnPage >= txnTotalPages}
                  onClick={() => setTxnPage((p) => Math.min(txnTotalPages, p + 1))}
                >
                  Next <ChevronRight size={13} />
                </button>
                <button
                  className="pf-btn pf-btn-sm"
                  disabled={txnLoading || txnPage >= txnTotalPages}
                  onClick={() => setTxnPage(txnTotalPages)}
                >
                  Last
                </button>
              </div>
            )}
          </div>

          {selectedTxns.size > 0 && (
            <div className="pf-bulk-bar">
              <strong style={{ fontSize: 12.5 }}>{selectedTxns.size} selected</strong>
              <div style={{ width: 170 }}>
                <CategoryCombobox
                  value={bulkCategory}
                  onChange={setBulkCategory}
                  options={allCategories}
                  managedCategories={data.managedCategories}
                  placeholder="Set category..."
                />
              </div>
              <select
                className="pf-select"
                style={{ width: 'auto', fontSize: 12 }}
                value={bulkExclude}
                onChange={(e) => setBulkExclude(e.target.value as 'unchanged' | 'exclude' | 'include')}
              >
                <option value="unchanged">Spending: Unchanged</option>
                <option value="exclude">Exclude from spending</option>
                <option value="include">Include in spending</option>
              </select>
              <input
                className="pf-input"
                style={{ width: 120, fontSize: 12 }}
                placeholder="Add #tag..."
                value={bulkTag}
                onChange={(e) => setBulkTag(e.target.value)}
              />
              <button
                type="button"
                className="pf-btn pf-btn-sm pf-btn-primary"
                disabled={
                  bulkBusy ||
                  (!bulkCategory.trim() && bulkExclude === 'unchanged' && !bulkTag.trim())
                }
                onClick={() => void handleBulkUpdateTransactions()}
              >
                {bulkBusy ? 'Applying…' : 'Apply'}
              </button>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                disabled={bulkBusy || selectedOutflows.length === 0}
                onClick={() => (showCombinePanel ? setShowCombinePanel(false) : openCombinePanel())}
                title="Combine selected outflow transactions into one recurring bill"
              >
                <Repeat size={12} /> {showCombinePanel ? 'Close Combine' : 'Combine into Bill'}
              </button>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                onClick={() => {
                  setSelectedTxns(new Map());
                  setShowCombinePanel(false);
                }}
              >
                Clear
              </button>
            </div>
          )}

          {selectedTxns.size > 0 && showCombinePanel && (
            <div
              style={{
                border: '1px solid var(--pf-border)',
                borderRadius: 10,
                padding: 12,
                marginBottom: 12,
                background: 'var(--pf-surface-alt, rgba(128,128,128,0.06))',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                  Combine {selectedOutflows.length} Outflow Transaction(s) into One Bill
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--pf-text-muted)' }}>
                  Total: {fmtMoney(selectedOutflows.reduce((s, t) => s + Math.abs(t.amount), 0))}
                  {selectedOutflows.length > 0 && ` · ${selectedOutflows[0].date} to ${selectedOutflows[selectedOutflows.length - 1].date}`}
                </div>
              </div>
              <div className="pf-form-grid">
                <div className="pf-field">
                  <label>Target</label>
                  <select
                    className="pf-select"
                    value={combineMode === 'existing' ? combineTargetKey : '__new__'}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__new__') {
                        setCombineMode('new');
                        setCombineTargetKey('');
                      } else {
                        setCombineMode('existing');
                        setCombineTargetKey(val);
                        const existing = data.recurringBills.find((b) => b.merchantKey === val);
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
                    {data.recurringBills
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
                    value={combineName}
                    onChange={(e) => setCombineName(e.target.value)}
                    placeholder="e.g., Bank of America Loan"
                  />
                </div>
                <div className="pf-field">
                  <label>Category</label>
                  <CategoryCombobox
                    value={combineCategory}
                    onChange={setCombineCategory}
                    options={allCategories}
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
                    value={combineNote}
                    onChange={(e) => setCombineNote(e.target.value)}
                    placeholder="e.g., Paid 1st & 15th"
                  />
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 10, fontSize: 12 }}>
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
                  disabled={bulkBusy || selectedOutflows.length === 0}
                  onClick={() => void handleCombineSelectedTransactions()}
                >
                  {bulkBusy ? 'Combining…' : `Combine ${selectedOutflows.length} Transaction(s)`}
                </button>
                <button
                  type="button"
                  className="pf-btn pf-btn-sm"
                  disabled={bulkBusy}
                  onClick={() => setShowCombinePanel(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {txnError ? (
            <div className="pf-banner pf-banner-warn" role="alert">
              <span>{txnError}</span>
              <button className="pf-btn pf-btn-sm" onClick={() => setTxnRetry(n => n + 1)}>Retry</button>
            </div>
          ) : txnRows.length === 0 && !txnLoading ? (
            <div className="pf-empty">No transactions match the current filters.</div>
          ) : (
            <>
              <PhoneSort
                options={[
                  ['date', 'Date'],
                  ['merchant', 'Merchant'],
                  ['account', 'Account'],
                  ['category', 'Category'],
                  ['amount', 'Amount'],
                ]}
                field={txnSort.field}
                dir={txnSort.dir}
                onSort={sortTxns}
              />
              <div className="pf-table-wrap">
                <table className={`pf-table pf-stack pf-stack-sort pf-txn ${byDay ? 'pf-by-day' : ''}`}>
                  <thead>
                    <tr>
                      <th style={{ width: 28 }}>
                        <label className="pf-check-hit">
                        <input
                          type="checkbox"
                          title="Select all on page"
                          checked={
                            txnRows.length > 0 &&
                            txnRows.every((r) => selectedTxns.has(r.transactionId))
                          }
                          onChange={(e) => {
                            const next = new Map(selectedTxns);
                            if (e.target.checked) {
                              for (const r of txnRows) next.set(r.transactionId, r);
                            } else {
                              for (const r of txnRows) next.delete(r.transactionId);
                            }
                            setSelectedTxns(next);
                          }}
                        />
                        </label>
                      </th>
                      {(
                        [
                          { field: 'date', label: 'Date', alignRight: false },
                          { field: 'merchant', label: 'Merchant', alignRight: false },
                          { field: 'account', label: 'Account', alignRight: false },
                          { field: 'category', label: 'Category', alignRight: false },
                          { field: 'amount', label: 'Amount', alignRight: true },
                        ] as const
                      ).map((col) => {
                        const isActive = txnSort.field === col.field;
                        return (
                          <th
                            key={col.field}
                            style={col.alignRight ? { textAlign: 'right' } : undefined}
                            aria-sort={
                              isActive
                                ? txnSort.dir === 'asc'
                                  ? 'ascending'
                                  : 'descending'
                                : 'none'
                            }
                          >
                            <button
                              type="button"
                              className={`pf-sort-btn ${col.alignRight ? 'pf-sort-btn-right' : ''} ${isActive ? 'active' : ''}`}
                              onClick={() => sortTxns(col.field)}
                            >
                              <span>{col.label}</span>
                              {isActive ? (
                                txnSort.dir === 'asc' ? (
                                  <ArrowUp size={11} />
                                ) : (
                                  <ArrowDown size={11} />
                                )
                              ) : (
                                <ArrowUpDown size={11} style={{ opacity: 0.4 }} />
                              )}
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {txnRows.map((t, i) => (
                      <React.Fragment key={t.transactionId}>
                      {byDay && t.date !== txnRows[i - 1]?.date && (
                        <tr className="pf-day">
                          <td colSpan={6}>{friendlyDate(t.date)}</td>
                        </tr>
                      )}
                      <tr
                        role="button"
                        tabIndex={0}
                        className="pf-table-row-clickable"
                        onClick={() => setDetailTarget({ kind: 'transaction', transaction: t })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setDetailTarget({ kind: 'transaction', transaction: t });
                          }
                        }}
                        title="Click to inspect transaction details"
                      >
                        <td onClick={(e) => e.stopPropagation()}>
                          <label className="pf-check-hit">
                          <input
                            type="checkbox"
                            aria-label={`Select ${t.merchantName || t.name} on ${t.date}`}
                            checked={selectedTxns.has(t.transactionId)}
                            onChange={(e) => {
                              const next = new Map(selectedTxns);
                              if (e.target.checked) next.set(t.transactionId, t);
                              else next.delete(t.transactionId);
                              setSelectedTxns(next);
                            }}
                          />
                          </label>
                        </td>
                        <td style={{ whiteSpace: 'nowrap', color: 'var(--pf-text-muted)' }}>
                          {friendlyDate(t.date)}
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>
                            {t.displayName ?? t.merchantName}
                            {t.pending && (
                              <span
                                className="pf-badge pf-badge-demo"
                                style={{ marginLeft: 6, fontSize: 10 }}
                              >
                                Pending
                              </span>
                            )}
                          </div>
                          {(t.displayName ? t.name !== t.displayName : t.name !== t.merchantName) && (
                            <div className="pf-t-raw" style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                              {t.name}
                            </div>
                          )}
                        </td>
                        <td style={{ color: 'var(--pf-text-muted)', fontSize: 12 }}>
                          {isPhone ? t.accountName : `${t.institutionName} · ${t.accountName}`}
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                            <span className="pf-badge pf-badge-neutral">{t.matchedCategory ?? t.category}</span>
                            {t.isDividendReinvestment && (
                              <span className="pf-badge pf-badge-live" style={{ fontSize: 10 }}>
                                Dividend Reinvestment
                              </span>
                            )}
                            {t.splits && t.splits.length > 0 && (
                              <span className="pf-badge pf-badge-indigo" style={{ fontSize: 10 }}>
                                Split ({t.splits.length})
                              </span>
                            )}
                            {t.tags?.map((tag) => (
                              <span
                                key={tag}
                                role="button"
                                tabIndex={0}
                                className="pf-tag-pill"
                                style={{ fontSize: 10, cursor: 'pointer' }}
                                title={`Filter by #${tag}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setTxnTag(tag);
                                  setTxnPage(1);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setTxnTag(tag);
                                    setTxnPage(1);
                                  }
                                }}
                              >
                                #{tag}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td
                          style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                          className={`pf-amount ${(t.categoryAmount ?? t.amount) > 0 ? 'pf-positive' : 'pf-negative'}`}
                        >
                          {fmtMoney(t.categoryAmount ?? t.amount, true)}
                          {t.categoryAmount != null && (
                            <div style={{ fontSize: 11, color: 'var(--pf-text-muted)' }}>
                              Allocated from {fmtMoney(t.amount, true)}
                            </div>
                          )}
                        </td>
                      </tr>
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>

              {txnTotalPages > 1 && (
                <div className="pf-pagination-bar" style={{ marginTop: 12 }}>
                  <span style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
                    Page {txnPage} of {txnTotalPages} ({txnTotalCount.toLocaleString()} total)
                  </span>
                  <div className="pf-pagination-controls">
                    <button
                      className="pf-btn pf-btn-sm"
                      disabled={txnLoading || txnPage <= 1}
                      onClick={() => setTxnPage(1)}
                    >
                      First
                    </button>
                    <button
                      className="pf-btn pf-btn-sm"
                      disabled={txnLoading || txnPage <= 1}
                      onClick={() => setTxnPage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft size={13} /> Prev
                    </button>
                    <button
                      className="pf-btn pf-btn-sm"
                      disabled={txnLoading || txnPage >= txnTotalPages}
                      onClick={() => setTxnPage((p) => Math.min(txnTotalPages, p + 1))}
                    >
                      Next <ChevronRight size={13} />
                    </button>
                    <button
                      className="pf-btn pf-btn-sm"
                      disabled={txnLoading || txnPage >= txnTotalPages}
                      onClick={() => setTxnPage(txnTotalPages)}
                    >
                      Last
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 4: SPENDING                                                   */}
      {/* =================================================================== */}
      {!noAccounts && activeTab === 'spending' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* One period + account control drives the breakdown, KPIs and merchants below. */}
          <div className="pf-card pf-spending-period-bar">
            <div className="pf-toolbar" style={{ marginBottom: 0 }}>
              <label className="pf-spending-period-field">
                <CalendarDays size={14} aria-hidden="true" />
                <span>Period</span>
                <select
                  className="pf-select"
                  aria-label="Spending period"
                  style={{ width: 'auto', fontSize: 12 }}
                  value={spendingCustomMode ? 'custom' : (data.spendingPeriod ?? '30d')}
                  disabled={busy}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'custom') {
                      // Start from the range on screen, so switching to custom changes nothing yet.
                      const start = cashFlow.startDate.slice(0, 10);
                      const end = cashFlow.endDate.slice(0, 10);
                      spendingStartDateRef.current = start;
                      spendingEndDateRef.current = end;
                      setSpendingStartDate(start);
                      setSpendingEndDate(end);
                      setSpendingCustomPicked(true);
                      void fetchDashboard(periodDaysRef.current);
                    } else if (isSpendingPeriod(v)) {
                      setSpendingCustomPicked(false);
                      void handleChangeSpendingPeriod(v);
                    }
                  }}
                >
                  {SPENDING_PERIOD_OPTIONS.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                  <option value="custom">Custom range…</option>
                </select>
              </label>
              {spendingCustomMode && (
                <>
                  <input
                    className="pf-input"
                    type="date"
                    aria-label="Custom start date"
                    title="Custom start date"
                    style={{ width: 135, fontSize: 11.5 }}
                    value={spendingStartDate}
                    max={spendingEndDate || undefined}
                    onChange={(e) => {
                      const v = e.target.value;
                      spendingStartDateRef.current = v;
                      setSpendingStartDate(v);
                      const end = spendingEndDateRef.current;
                      if (!v && !end) setSpendingCustomPicked(false);
                      if ((v && end && v <= end) || (!v && !end)) void fetchDashboard(periodDaysRef.current);
                    }}
                  />
                  <span style={{ fontSize: 12, color: 'var(--pf-text-subtle)' }}>to</span>
                  <input
                    className="pf-input"
                    type="date"
                    aria-label="Custom end date"
                    title="Custom end date"
                    style={{ width: 135, fontSize: 11.5 }}
                    value={spendingEndDate}
                    min={spendingStartDate || undefined}
                    onChange={(e) => {
                      const v = e.target.value;
                      spendingEndDateRef.current = v;
                      setSpendingEndDate(v);
                      const start = spendingStartDateRef.current;
                      if (!v && !start) setSpendingCustomPicked(false);
                      if ((start && v && start <= v) || (!v && !start)) void fetchDashboard(periodDaysRef.current);
                    }}
                  />
                  {spendingStartDate && spendingEndDate && spendingStartDate > spendingEndDate && (
                    <span className="pf-danger-text" style={{ fontSize: 11.5 }}>
                      Start date must be on or before the end date.
                    </span>
                  )}
                </>
              )}
              <select
                className="pf-select"
                aria-label="Spending account"
                style={{ width: 'auto', fontSize: 12 }}
                value={spendingAccountId}
                onChange={(e) => {
                  const nextAcc = e.target.value;
                  spendingAccountIdRef.current = nextAcc;
                  setSpendingAccountId(nextAcc);
                  void fetchDashboard(periodDaysRef.current);
                }}
              >
                <option value="all">All Accounts</option>
                {data.accounts
                  .filter((a) => a.type !== 'investment')
                  .map((a) => (
                    <option key={a.accountId} value={a.accountId}>
                      {a.name}
                    </option>
                  ))}
              </select>
              <span className="pf-spending-period-range" data-testid="spending-range">
                {spendingStartDate && spendingEndDate && spendingStartDate > spendingEndDate
                  ? 'Range not applied'
                  : `${fmtRangeDate(cashFlow.startDate)} – ${fmtRangeDate(cashFlow.endDate)}`}
              </span>
            </div>
          </div>

          {/* Budgets Card (monthly, rollover, annual, 12-month history) */}
          <BudgetsCard
            readOnly={isViewOnly}
            budgets={data.budgets ?? []}
            categoryOptions={(data.availableCategories && data.availableCategories.length > 0
              ? data.availableCategories
              : allCategories
            )
              .filter((c) => c !== 'Income' && c !== 'Transfer')
              .sort((a, b) => a.localeCompare(b))}
            managedCategories={data.managedCategories}
            busy={busy}
            periodDays={data.periodDays}
            callServerTool={callServerTool}
            onDashboard={applyDashboardUpdate}
            notify={notify}
            onDrill={(category, startDate) => drillIntoTransactions({ category, startDate })}
          />

          <div className="pf-card">
            <div className="pf-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
              <h3 className="pf-card-title">
                <PieChart size={15} /> Spending Breakdown
              </h3>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {data.categories.length > 0 && (
                  <button
                    type="button"
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      const headers = ['Category', 'Amount', 'Share %', 'Transactions', 'Prior Period', 'Change %'];
                      const rows = data.categories.map((c) => [
                        csvCell(c.category),
                        csvCell(c.amount, 2),
                        csvCell(c.sharePct, 1),
                        csvCell(c.count),
                        csvCell(c.previousAmount, 2),
                        csvCell(c.changePct, 1),
                      ].join(','));
                      const csv = [headers.join(','), ...rows].join('\n');
                      // Name the file after the period and account on screen, not the export day.
                      const account = data.spendingAccountId
                        ? data.accounts.find((acc) => acc.accountId === data.spendingAccountId)?.name
                        : undefined;
                      const accountPart = account
                        ? `-${account.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
                        : '';
                      downloadCsv(
                        csv,
                        `spending-breakdown-${cashFlow.startDate.slice(0, 10)}-to-${cashFlow.endDate.slice(0, 10)}${accountPart}.csv`,
                      );
                    }}
                  >
                    <Download size={12} /> Export CSV
                  </button>
                )}
              </div>
            </div>
            {data.historyStats?.oldestTransactionDate && (
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--pf-text-subtle)',
                  marginBottom: 10,
                }}
              >
                Local history retained since <strong>{friendlyDate(data.historyStats.oldestTransactionDate)}</strong>{' '}
                ({data.historyStats.totalStoredTransactions.toLocaleString()} transactions ·{' '}
                {data.historyStats.snapshotDays} balance snapshot day(s))
              </div>
            )}

            <div className="pf-kpi-grid" style={{ marginBottom: 14 }}>
              <div className="pf-kpi">
                <div className="pf-kpi-label">Income</div>
                <div className="pf-kpi-value pf-positive">{fmtMoney(cashFlow.totalIncome)}</div>
                {cashFlow.incomeChangePct != null && (
                  <div className={`pf-kpi-sub ${cashFlow.incomeChangePct >= 0 ? 'pf-positive' : 'pf-danger-text'}`}>
                    {fmtSignedPct(cashFlow.incomeChangePct, 1)} vs. prior period
                  </div>
                )}
              </div>
              <div className="pf-kpi">
                <div className="pf-kpi-label">Net spending</div>
                {cashFlow.totalSpending < 0 && <div className="pf-kpi-sub">Refunds exceeded purchases</div>}
                <div className="pf-kpi-value">{fmtMoney(cashFlow.totalSpending)}</div>
                {cashFlow.spendingChangePct != null && (
                  <div className={`pf-kpi-sub ${cashFlow.spendingChangePct <= 0 ? 'pf-positive' : 'pf-danger-text'}`}>
                    {fmtSignedPct(cashFlow.spendingChangePct, 1)} vs. prior period
                  </div>
                )}
              </div>
              <div className="pf-kpi">
                <div className="pf-kpi-label">Net Cash Flow</div>
                <div
                  className={`pf-kpi-value ${cashFlow.netCashFlow >= 0 ? 'pf-positive' : 'pf-danger-text'}`}
                >
                  {fmtMoney(cashFlow.netCashFlow, true)}
                </div>
              </div>
              <div className="pf-kpi">
                <div className="pf-kpi-label">Savings Rate</div>
                <div className="pf-kpi-value">{cashFlow.savingsRatePct}%</div>
              </div>
            </div>

            {data.categories.length === 0 ? (
              <div className="pf-empty">No spending categories recorded in this window.</div>
            ) : (
              <div className="pf-donut-layout">
                {(() => {
                  const top6 = data.categories.slice(0, 6).map((c) => ({
                    key: c.category,
                    category: c.category,
                    amount: c.amount,
                    color: c.color,
                    isAggregate: false,
                  }));
                  const otherAmt = data.categories.slice(6).reduce((s, c) => s + c.amount, 0);
                  const slices =
                    otherAmt > 0
                      ? [
                          ...top6,
                          {
                            key: '__other_tail__',
                            category: `Other (${data.categories.length - 6} more)`,
                            amount: otherAmt,
                            color: '#64748b',
                            isAggregate: true,
                          },
                        ]
                      : top6;
                  const total = slices.reduce((s, c) => s + c.amount, 0);
                  const r = 58;
                  const circ = 2 * Math.PI * r;
                  let offset = 0;
                  return (
                    <svg viewBox="0 0 160 160" style={{ width: 160, height: 160, margin: '0 auto', display: 'block' }}>
                      {slices.map((sl) => {
                        const pct = total > 0 ? sl.amount / total : 0;
                        const dash = pct * circ;
                        const seg = (
                          <circle
                            key={sl.key}
                            cx="80"
                            cy="80"
                            r={r}
                            fill="none"
                            stroke={sl.color}
                            strokeWidth="22"
                            strokeDasharray={`${dash} ${circ - dash}`}
                            strokeDashoffset={-offset}
                            transform="rotate(-90 80 80)"
                            style={sl.isAggregate ? undefined : { cursor: 'pointer' }}
                            onClick={
                              sl.isAggregate
                                ? undefined
                                : () => drillIntoTransactions({ ...spendingScope, category: sl.category })
                            }
                          >
                            <title>{`${sl.category}: ${fmtMoney(sl.amount)} (${(pct * 100).toFixed(1)}%)`}</title>
                          </circle>
                        );
                        offset += dash;
                        return seg;
                      })}
                      <text x="80" y="76" textAnchor="middle" fontSize="11" fill="currentColor" opacity={0.65}>
                        Spending
                      </text>
                      <text x="80" y="94" textAnchor="middle" fontSize="13.5" fontWeight="700" fill="currentColor">
                        {fmtCompact(total)}
                      </text>
                    </svg>
                  );
                })()}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {data.categories.map((cat) => (
                    <div
                      key={cat.category}
                      className="pf-clickable-item"
                      onClick={() => drillIntoTransactions({ ...spendingScope, category: cat.category })}
                      title={`View ${cat.category} transactions`}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          fontSize: 12.5,
                          fontWeight: 600,
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                          <span className="pf-dot" style={{ background: cat.color }} />
                          {cat.category}
                          <span style={{ color: 'var(--pf-text-subtle)', fontWeight: 400, whiteSpace: 'nowrap' }}>
                            ({cat.count} {cat.count === 1 ? 'txn' : 'txns'})
                          </span>
                          {cat.changePct != null && (
                            <span
                              style={{ fontSize: 11, fontWeight: 600 }}
                              className={cat.changePct <= 0 ? 'pf-positive' : 'pf-danger-text'}
                            >
                              {fmtSignedPct(cat.changePct, 0)}
                            </span>
                          )}
                        </span>
                        <span className="pf-amount">
                          {fmtMoney(cat.amount)}{' '}
                          <span style={{ color: 'var(--pf-text-subtle)', fontWeight: 500 }}>
                            ({cat.sharePct}%)
                          </span>
                        </span>
                      </div>
                      <div className="pf-bar-track">
                        <div
                          className="pf-bar-fill"
                          style={{
                            width: `${Math.min(100, Math.max(2, Number.isFinite(cat.sharePct) ? cat.sharePct : 0))}%`,
                            background: cat.color,
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="pf-card">
            <div className="pf-card-header">
              <h3 className="pf-card-title">
                <Store size={15} /> Top Merchants
              </h3>
              <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                Click a merchant to filter transactions
              </span>
            </div>

            {data.topMerchants.length === 0 ? (
              <div className="pf-empty">No merchant spending recorded in this window.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {data.topMerchants.map((m, idx) => {
                  const maxMerchant = Math.max(0, data.topMerchants[0]?.amount ?? 0);
                  const pct =
                    maxMerchant > 0
                      ? Math.min(100, Math.max(4, Math.round((m.amount / maxMerchant) * 100)))
                      : 4;
                  return (
                    <div
                      key={m.merchantName}
                      className="pf-clickable-item"
                      onClick={() => drillIntoTransactions({ ...spendingScope, search: m.merchantName })}
                      title={`View transactions at ${m.merchantName}`}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                          fontSize: 12.5,
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            columnGap: 8,
                            rowGap: 2,
                            minWidth: 0,
                          }}
                        >
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              color: 'var(--pf-text-subtle)',
                              width: 20,
                              flexShrink: 0,
                            }}
                          >
                            #{idx + 1}
                          </span>
                          <strong style={{ overflowWrap: 'anywhere' }}>
                            {m.merchantName}
                          </strong>
                          <span className="pf-badge pf-badge-neutral">{m.category}</span>
                          <span style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                            {m.count}x
                          </span>
                        </span>
                        <span className="pf-amount" style={{ flexShrink: 0 }}>
                          {fmtMoney(m.amount)}
                          {cashFlow.totalSpending > 0 && (
                            <span style={{ fontSize: 11, color: 'var(--pf-text-subtle)', marginLeft: 4 }}>
                              ({((m.amount / cashFlow.totalSpending) * 100).toFixed(1)}%)
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="pf-bar-track" style={{ height: 5 }}>
                        <div
                          className="pf-bar-fill"
                          style={{ width: `${pct}%`, background: 'var(--pf-indigo)' }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

        </div>
      )}

      {/* =================================================================== */}
      {/* TAB 5: BILLS & RECURRING CHARGES                                    */}
      {/* =================================================================== */}
      {!noAccounts && activeTab === 'subscriptions' && (
        <SubscriptionsTab
          data={data}
          busy={busy}
          onCallTool={callServerTool}
          onDashboardUpdate={applyDashboardUpdate}
          onNotify={notify}
          onSelectBill={(bill) => setDetailTarget({ kind: 'subscription', bill })}
          onSelectRule={(rule) => setDetailTarget({ kind: 'rule', rule })}
          pendingSplitKey={pendingSplitKey}
          onConsumePendingSplitKey={() => setPendingSplitKey(null)}
        />
      )}

      {activeTab === 'alerts' && (
        <AlertsTab
          viewOnly={isViewOnly}
          alerts={data.alerts ?? []}
          busy={busy}
          onUpdateStatus={handleUpdateAlertStatus}
          onNavigateTab={(tab) => setActiveTab(tab)}
          callServerTool={callServerTool}
          notify={notify}
        />
      )}

      {!noAccounts && activeTab === 'income' && data.otherIncome && (
        <IncomeTab
          key={data.mode}
          initialData={data.otherIncome}
          safeToPay={data.safeToPay}
          busy={busy}
          onCallTool={callServerTool}
          onSavePaySchedule={handleSavePaySchedule}
          onDrillDown={(opts) =>
            drillIntoTransactions({
              transactionIds: opts.transactionIds,
              filterLabel: opts.label,
            })
          }
        />
      )}

      {!noAccounts && activeTab === 'reports' && (
        <ReportsTab mode={data.mode} asOf={data.asOf} callServerTool={callServerTool} notify={notify} />
      )}

      {accountsOpen && !isViewOnly && (
        <AccountsPanel
          title={accountsLabel}
          dirtyRef={accountsDirtyRef}
          onClose={() => setAccountsOpen(false)}
          notice={notificationBanner}
          closeRef={accountsCloseRef}
        >
          <ConnectionsTab
            data={data}
            busy={busy}
            dirtyRef={accountsDirtyRef}
            onCallTool={callServerTool}
            onOpenLink={openExternalLink}
            onDashboardUpdate={applyDashboardUpdate}
            onNotify={notify}
          />
        </AccountsPanel>
      )}

      {/* Transaction / Subscription / Rule Detail Modal */}
      {liveDetailTarget && (
        <DetailModal
          target={liveDetailTarget}
          data={data}
          canMessage={canMessage}
          onSelectTarget={setDetailTarget}
          onFilterTransactions={drillIntoTransactions}
          onManageSubscription={() => setActiveTab('subscriptions')}
          onSplitBill={(bill) => {
            setActiveTab('subscriptions');
            setPendingSplitKey(bill.merchantKey);
          }}
          onSaveRuleNote={handleSaveRuleNote}
          onUpdateTransaction={handleUpdateTransaction}
          onMarkTransactionRecurring={handleMarkTransactionRecurring}
          onAskAi={askInChat}
        />
      )}
    </div>
  );
};
