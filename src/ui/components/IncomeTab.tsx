/**
 * Income Tab — Pay-Period Setup, Other Income & Payroll Breakdown.
 *
 * Tracks incoming transfers and non-payroll deposits into checking accounts
 * (e.g. PayPal, Venmo, mobile deposits) on a monthly basis while excluding
 * recognized paystubs and internal own-account transfers. Every summary KPI,
 * month row, source row, and recent inflow drills into the exact matching
 * transactions in the Transactions tab.
 */

import React, { useEffect, useState } from 'react';
import { Calendar, ChevronDown, ChevronRight, RefreshCw, Wallet } from 'lucide-react';
import { isBool, usePersistedState } from '../uiPrefs.js';
import type {
  OtherIncomeSummary,
  PayFrequency,
  PayScheduleConfig,
  SafeToPaySummary,
} from '../../server/types.js';

interface IncomeTabProps {
  initialData: OtherIncomeSummary;
  safeToPay?: SafeToPaySummary;
  busy?: boolean;
  onCallTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onSavePaySchedule: (schedule: PayScheduleConfig) => Promise<void>;
  onDrillDown: (opts: { label: string; transactionIds: string[] }) => void;
}

const WINDOW_OPTIONS = [3, 6, 12] as const;

const PAY_FREQUENCY_OPTIONS: Array<{ value: PayFrequency; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Bi-weekly' },
  { value: 'bimonthly', label: 'Bi-monthly' },
  { value: 'monthly', label: 'Monthly' },
];

const WEEKDAY_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Sunday' },
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
];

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

function fmtShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

function fmtDayOfMonth(day: number): string {
  if (day >= 31) return 'End of month';
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

export const IncomeTab: React.FC<IncomeTabProps> = ({
  initialData,
  safeToPay,
  busy = false,
  onCallTool,
  onSavePaySchedule,
  onDrillDown,
}) => {
  const [months, setMonths] = useState<number>(6);
  const [summary, setSummary] = useState<OtherIncomeSummary>(initialData);
  const [loading, setLoading] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);

  // Pay-period schedule draft state
  const [payFreq, setPayFreq] = useState<PayFrequency>(safeToPay?.paySchedule?.frequency ?? 'auto');
  const [payDow, setPayDow] = useState<number>(safeToPay?.paySchedule?.dayOfWeek ?? 5);
  const [payDom1, setPayDom1] = useState<number>(safeToPay?.paySchedule?.dayOfMonth1 ?? 15);
  const [payDom2, setPayDom2] = useState<number>(safeToPay?.paySchedule?.dayOfMonth2 ?? 31);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);

  // Collapsible states for Income tab cards
  const [payPeriodCollapsed, setPayPeriodCollapsed] = usePersistedState<boolean>(
    'income.payPeriodCollapsed',
    false,
    isBool,
  );
  const [monthlyBreakdownCollapsed, setMonthlyBreakdownCollapsed] = usePersistedState<boolean>(
    'income.monthlyBreakdownCollapsed',
    false,
    isBool,
  );
  const [sourcesCollapsed, setSourcesCollapsed] = usePersistedState<boolean>(
    'income.sourcesCollapsed',
    false,
    isBool,
  );
  const [paystubsCollapsed, setPaystubsCollapsed] = usePersistedState<boolean>(
    'income.paystubsCollapsed',
    false,
    isBool,
  );
  const [recentInflowsCollapsed, setRecentInflowsCollapsed] = usePersistedState<boolean>(
    'income.recentInflowsCollapsed',
    false,
    isBool,
  );

  useEffect(() => {
    if (months === 6) {
      setSummary(initialData);
      setLoading(false);
      return;
    }
    // Dashboard updates include only 6M. Refresh the selected range after each sync.
    let cancelled = false;
    setLoading(true);
    onCallTool('get_other_income', { months })
      .then(res => {
        if (cancelled) return;
        const next = res.otherIncome as OtherIncomeSummary | undefined;
        if (next?.monthsRequested !== months) throw new Error('Missing income summary');
        setSummary(next);
      })
      .catch(() => {
        if (cancelled) return;
        setWindowError(`Could not load ${months}M income. Showing 6M instead. Select ${months}M to retry.`);
        setSummary(initialData);
        setMonths(6);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [initialData, months, onCallTool]);

  // A refresh replaces the schedule object even when its saved values are unchanged.
  const { frequency, dayOfWeek, dayOfMonth1, dayOfMonth2 } = safeToPay?.paySchedule ?? {};
  useEffect(() => {
    if (!frequency) return;
    setPayFreq(frequency);
    setPayDow(dayOfWeek ?? 5);
    setPayDom1(dayOfMonth1 ?? 15);
    setPayDom2(dayOfMonth2 ?? 31);
    setScheduleError(null);
  }, [frequency, dayOfWeek, dayOfMonth1, dayOfMonth2]);

  const handleSavePaySchedule = async () => {
    setScheduleError(null);
    if (payFreq === 'bimonthly' && payDom1 === payDom2) {
      setScheduleError('Choose two different days of the month for bi-monthly pay.');
      return;
    }
    setSavingSchedule(true);
    try {
      await onSavePaySchedule({
        frequency: payFreq,
        dayOfWeek: payDow,
        dayOfMonth1: payDom1,
        dayOfMonth2: payDom2,
      });
    } finally {
      setSavingSchedule(false);
    }
  };

  const triggerDrill = (label: string, transactionIds: string[]) => {
    if (!transactionIds || transactionIds.length === 0) return;
    onDrillDown({ label, transactionIds });
  };

  const maxMonthlyOther = Math.max(
    1,
    ...summary.monthlyBreakdown.map((m) => m.otherIncome),
  );
  const maxSourceTotal = Math.max(1, ...summary.sources.map((s) => s.total));
  // The monthly rows always carry complete id lists; the summary-level lists are duplicates that
  // the dashboard payload cap may drop, so derive the totals from the months.
  const otherIds = summary.monthlyBreakdown.flatMap((m) => m.otherTransactionIds);
  const payrollIds = summary.monthlyBreakdown.flatMap((m) => m.payrollTransactionIds);
  const combinedMonthlyAvg = summary.monthlyAverage + summary.payrollMonthlyAverage;
  const combinedIds = [...otherIds, ...payrollIds];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Summary & Lookback Switcher */}
      <div className="pf-card">
        <div className="pf-card-header">
          <h3 className="pf-card-title">
            <Wallet size={15} /> Income &amp; Other Checking Inflows
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {loading && <RefreshCw size={13} className="pf-spin" />}
            <div className="pf-subtabs">
              {WINDOW_OPTIONS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`pf-subtab ${summary.monthsRequested === w ? 'active' : ''}`}
                  disabled={loading}
                  onClick={() => {
                    setWindowError(null);
                    setMonths(w);
                  }}
                >
                  {w}M
                </button>
              ))}
            </div>
          </div>
        </div>

        {windowError && <div role="alert" className="pf-banner pf-banner-warn">{windowError}</div>}
        <div className="pf-kpi-grid" style={{ marginBottom: 4 }}>
          <div
            className="pf-kpi"
            style={otherIds.length > 0 ? { cursor: 'pointer' } : undefined}
            title={
              otherIds.length > 0
                ? `Click to view all ${otherIds.length} Other Income transactions`
                : undefined
            }
            onClick={() =>
              triggerDrill(`Other Income (${summary.monthsMeasured}M)`, otherIds)
            }
          >
            <div className="pf-kpi-label">Other Income Avg</div>
            <div className="pf-kpi-value pf-positive">
              {fmtMoney(summary.monthlyAverage)}
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--pf-text-subtle)' }}>
                /mo
              </span>
            </div>
            <div className="pf-kpi-sub">
              across {summary.monthsMeasured} mo · {summary.transactionCount} transfer
              {summary.transactionCount === 1 ? '' : 's'}
            </div>
          </div>

          <div
            className="pf-kpi"
            style={otherIds.length > 0 ? { cursor: 'pointer' } : undefined}
            title={
              otherIds.length > 0
                ? `Click to view all ${otherIds.length} Other Income transactions`
                : undefined
            }
            onClick={() =>
              triggerDrill(`Other Income (${summary.monthsMeasured}M)`, otherIds)
            }
          >
            <div className="pf-kpi-label">Total Other Income</div>
            <div className="pf-kpi-value">{fmtMoney(summary.totalAmount)}</div>
            <div className="pf-kpi-sub">
              excl. {summary.excludedPaystubCount} paystub
              {summary.excludedPaystubCount === 1 ? '' : 's'} ·{' '}
              {summary.excludedInternalTransferCount} internal
            </div>
          </div>

          <div
            className="pf-kpi"
            style={payrollIds.length > 0 ? { cursor: 'pointer' } : undefined}
            title={
              payrollIds.length > 0
                ? `Click to view ${payrollIds.length} recognized paystubs`
                : undefined
            }
            onClick={() =>
              triggerDrill(
                `Recognized Paystubs (${summary.monthsMeasured}M)`,
                payrollIds,
              )
            }
          >
            <div className="pf-kpi-label">Payroll Avg</div>
            <div className="pf-kpi-value">
              {fmtMoney(summary.payrollMonthlyAverage)}
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--pf-text-subtle)' }}>
                /mo
              </span>
            </div>
            <div className="pf-kpi-sub">
              {summary.excludedPaystubCount} recognized paystub
              {summary.excludedPaystubCount === 1 ? '' : 's'}
            </div>
          </div>

          <div
            className="pf-kpi"
            style={combinedIds.length > 0 ? { cursor: 'pointer' } : undefined}
            title={
              combinedIds.length > 0
                ? `Click to view all ${combinedIds.length} checking income transactions`
                : undefined
            }
            onClick={() =>
              triggerDrill(`All Checking Income (${summary.monthsMeasured}M)`, combinedIds)
            }
          >
            <div className="pf-kpi-label">Combined Monthly Avg</div>
            <div className="pf-kpi-value">
              {fmtMoney(combinedMonthlyAvg)}
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--pf-text-subtle)' }}>
                /mo
              </span>
            </div>
            <div className="pf-kpi-sub">payroll + other inflows</div>
          </div>
        </div>
      </div>

      {/* Pay-Period Setup */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: payPeriodCollapsed ? 0 : undefined }}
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
              aria-expanded={!payPeriodCollapsed}
              aria-controls="pf-income-pay-period-body"
              onClick={() => setPayPeriodCollapsed((v) => !v)}
            >
              {payPeriodCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              <Calendar size={15} /> Pay-Period Setup
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {safeToPay?.nextPaydayDate && (
              <span style={{ fontSize: 12, color: 'var(--pf-text-subtle)' }}>
                Next payday: <strong>{fmtShortDate(safeToPay.nextPaydayDate)}</strong>
                {safeToPay.estimatedPaycheckAmount
                  ? ` (~${fmtMoney(safeToPay.estimatedPaycheckAmount)})`
                  : ''}
              </span>
            )}
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!payPeriodCollapsed}
              aria-controls="pf-income-pay-period-body"
              onClick={() => setPayPeriodCollapsed((v) => !v)}
            >
              {payPeriodCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>
        {!payPeriodCollapsed && (
          <div id="pf-income-pay-period-body">
        <div className="pf-stp-schedule-controls">
          <div className="pf-stp-window-group" role="group" aria-label="Pay frequency">
            {PAY_FREQUENCY_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`pf-btn pf-btn-sm ${payFreq === opt.value ? 'pf-btn-primary' : ''}`}
                disabled={busy || savingSchedule}
                onClick={() => {
                  setScheduleError(null);
                  setPayFreq(opt.value);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {(payFreq === 'weekly' || payFreq === 'biweekly') && (
            <label className="pf-stp-field-inline">
              <span>Payday</span>
              <select
                className="pf-input pf-stp-select"
                value={payDow}
                disabled={busy || savingSchedule}
                onChange={(e) => setPayDow(Number(e.target.value))}
              >
                {WEEKDAY_OPTIONS.map((w) => (
                  <option key={w.value} value={w.value}>
                    {w.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {payFreq === 'bimonthly' && (
            <div className="pf-stp-field-inline" style={{ flexWrap: 'wrap' }}>
              <span>Days</span>
              <select
                className="pf-input pf-stp-select"
                value={payDom1}
                disabled={busy || savingSchedule}
                aria-label="First payday of month"
                onChange={(e) => {
                  setScheduleError(null);
                  setPayDom1(Number(e.target.value));
                }}
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {fmtDayOfMonth(d)}
                  </option>
                ))}
              </select>
              <span style={{ opacity: 0.7 }}>&amp;</span>
              <select
                className="pf-input pf-stp-select"
                value={payDom2}
                disabled={busy || savingSchedule}
                aria-label="Second payday of month"
                onChange={(e) => {
                  setScheduleError(null);
                  setPayDom2(Number(e.target.value));
                }}
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {fmtDayOfMonth(d)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {payFreq === 'monthly' && (
            <label className="pf-stp-field-inline">
              <span>Day of month</span>
              <select
                className="pf-input pf-stp-select"
                value={payDom1}
                disabled={busy || savingSchedule}
                aria-label="Monthly payday"
                onChange={(e) => setPayDom1(Number(e.target.value))}
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {fmtDayOfMonth(d)}
                  </option>
                ))}
              </select>
            </label>
          )}

          <button
            type="button"
            className="pf-btn pf-btn-sm pf-btn-primary"
            disabled={busy || savingSchedule}
            onClick={() => void handleSavePaySchedule()}
          >
            {savingSchedule ? 'Saving...' : 'Save Schedule'}
          </button>
        </div>
        {scheduleError && (
          <div style={{ fontSize: 12, color: 'var(--pf-danger)', marginTop: 6 }}>
            {scheduleError}
          </div>
        )}
          </div>
        )}
      </div>

      {/* Monthly Breakdown */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: monthlyBreakdownCollapsed ? 0 : undefined }}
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
              aria-expanded={!monthlyBreakdownCollapsed}
              aria-controls="pf-income-monthly-body"
              onClick={() => setMonthlyBreakdownCollapsed((v) => !v)}
            >
              {monthlyBreakdownCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              Monthly Other Income Breakdown
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
              Click any value to view matching transactions
            </span>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!monthlyBreakdownCollapsed}
              aria-controls="pf-income-monthly-body"
              onClick={() => setMonthlyBreakdownCollapsed((v) => !v)}
            >
              {monthlyBreakdownCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>

        {!monthlyBreakdownCollapsed && (
          <div id="pf-income-monthly-body">
        {summary.monthlyBreakdown.length === 0 ? (
          <div className="pf-empty">No checking inflows recorded in this window.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {[...summary.monthlyBreakdown].reverse().map((m) => {
              const barPct =
                m.otherIncome > 0
                  ? Math.min(100, Math.max(3, (m.otherIncome / maxMonthlyOther) * 100))
                  : 0;
              return (
                <div
                  key={m.month}
                  style={m.otherTransactionIds.length > 0 ? { cursor: 'pointer' } : undefined}
                  onClick={() => triggerDrill(`Other Income · ${m.label}`, m.otherTransactionIds)}
                  title={
                    m.otherTransactionIds.length > 0
                      ? `Click to view ${m.otherTransactionIds.length} Other Income transactions in ${m.label}`
                      : undefined
                  }
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: 12.5,
                      marginBottom: 4,
                      gap: 8,
                    }}
                  >
                    <span style={{ fontWeight: 600 }}>
                      {m.label}{' '}
                      <span style={{ color: 'var(--pf-text-subtle)', fontWeight: 400 }}>
                        ({m.otherCount} other · {m.payrollCount} payroll)
                      </span>
                    </span>
                    <span className="pf-amount">
                      <span className="pf-positive">{fmtMoney(m.otherIncome)}</span>
                      <span
                        style={{
                          color: 'var(--pf-text-subtle)',
                          fontWeight: 400,
                          fontSize: 11.5,
                          marginLeft: 6,
                          cursor: m.payrollTransactionIds.length > 0 ? 'pointer' : 'default',
                          textDecoration:
                            m.payrollTransactionIds.length > 0 ? 'underline dotted' : 'none',
                        }}
                        title={
                          m.payrollTransactionIds.length > 0
                            ? `Click to view ${m.payrollTransactionIds.length} payroll deposits in ${m.label}`
                            : undefined
                        }
                        onClick={(e) => {
                          if (m.payrollTransactionIds.length === 0) return;
                          e.stopPropagation();
                          triggerDrill(`Payroll · ${m.label}`, m.payrollTransactionIds);
                        }}
                      >
                        · Payroll {fmtMoney(m.payroll)}
                      </span>
                    </span>
                  </div>
                  <div className="pf-bar-track">
                    <div
                      className="pf-bar-fill"
                      style={{
                        width: `${barPct}%`,
                        background: 'var(--pf-accent)',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
          </div>
        )}
      </div>

      {/* Sources Breakdown */}
      <div className="pf-two-col">
        <div className="pf-card">
          <div
            className="pf-card-header"
            style={{ flexWrap: 'wrap', gap: 8, marginBottom: sourcesCollapsed ? 0 : undefined }}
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
                aria-expanded={!sourcesCollapsed}
                aria-controls="pf-income-sources-body"
                onClick={() => setSourcesCollapsed((v) => !v)}
              >
                {sourcesCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                Other Income Sources
              </button>
            </h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                Excl. paystubs &amp; internal transfers
              </span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                aria-expanded={!sourcesCollapsed}
                aria-controls="pf-income-sources-body"
                onClick={() => setSourcesCollapsed((v) => !v)}
              >
                {sourcesCollapsed ? 'Expand' : 'Collapse'}
              </button>
            </div>
          </div>
          {!sourcesCollapsed && (
            <div id="pf-income-sources-body">
          {summary.sources.length === 0 ? (
            <div className="pf-empty">No other income transfers found in this window.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {summary.sources.map((src) => (
                <div
                  key={src.merchantName}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    triggerDrill(`${src.merchantName} (Other Income)`, src.transactionIds)
                  }
                  title={`Click to view ${src.count} ${src.merchantName} transaction(s)`}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 12.5,
                      marginBottom: 4,
                    }}
                  >
                    <span style={{ fontWeight: 600 }}>
                      {src.merchantName}{' '}
                      <span style={{ color: 'var(--pf-text-subtle)', fontWeight: 400 }}>
                        ({src.count}× · last {src.lastDate})
                      </span>
                    </span>
                    <span className="pf-amount">
                      {fmtMoney(src.total)}{' '}
                      <span style={{ color: 'var(--pf-text-subtle)', fontWeight: 500, fontSize: 11.5 }}>
                        ({fmtMoney(src.monthlyAverage)}/mo)
                      </span>
                    </span>
                  </div>
                  <div className="pf-bar-track">
                    <div
                      className="pf-bar-fill"
                      style={{
                        width: `${Math.min(100, Math.max(3, (src.total / maxSourceTotal) * 100))}%`,
                        background: 'var(--pf-accent)',
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
            </div>
          )}
        </div>

        <div className="pf-card">
          <div
            className="pf-card-header"
            style={{ flexWrap: 'wrap', gap: 8, marginBottom: paystubsCollapsed ? 0 : undefined }}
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
                aria-expanded={!paystubsCollapsed}
                aria-controls="pf-income-paystubs-body"
                onClick={() => setPaystubsCollapsed((v) => !v)}
              >
                {paystubsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                Recognized Paystubs (Excluded)
              </button>
            </h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                {summary.excludedPaystubCount} deposit{summary.excludedPaystubCount === 1 ? '' : 's'}
              </span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                aria-expanded={!paystubsCollapsed}
                aria-controls="pf-income-paystubs-body"
                onClick={() => setPaystubsCollapsed((v) => !v)}
              >
                {paystubsCollapsed ? 'Expand' : 'Collapse'}
              </button>
            </div>
          </div>
          {!paystubsCollapsed && (
            <div id="pf-income-paystubs-body">
          {summary.payrollSources.length === 0 ? (
            <div className="pf-empty">No recognized paystubs detected in this window.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {summary.payrollSources.map((src) => (
                <div
                  key={src.merchantName}
                  className="pf-recent-row"
                  onClick={() => triggerDrill(`${src.merchantName} (Paystubs)`, src.transactionIds)}
                  title={`Click to view ${src.count} ${src.merchantName} paystub(s)`}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>{src.merchantName}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                      {src.count} paystub{src.count === 1 ? '' : 's'} · last {src.lastDate}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="pf-amount">{fmtMoney(src.monthlyAverage)}/mo</div>
                    <div style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                      {fmtMoney(src.total)} total
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
            </div>
          )}
        </div>
      </div>

      {/* Recent Other Income Inflows */}
      <div className="pf-card">
        <div
          className="pf-card-header"
          style={{ flexWrap: 'wrap', gap: 8, marginBottom: recentInflowsCollapsed ? 0 : undefined }}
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
              aria-expanded={!recentInflowsCollapsed}
              aria-controls="pf-income-recent-body"
              onClick={() => setRecentInflowsCollapsed((v) => !v)}
            >
              {recentInflowsCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
              Recent Other Income Inflows
            </button>
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
              Showing {summary.recentInflows.length} of {summary.transactionCount}
            </span>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              aria-expanded={!recentInflowsCollapsed}
              aria-controls="pf-income-recent-body"
              onClick={() => setRecentInflowsCollapsed((v) => !v)}
            >
              {recentInflowsCollapsed ? 'Expand' : 'Collapse'}
            </button>
          </div>
        </div>
        {!recentInflowsCollapsed && (
          <div id="pf-income-recent-body">
        {summary.recentInflows.length === 0 ? (
          <div className="pf-empty">No other income inflows recorded in this window.</div>
        ) : (
          <div className="pf-table-wrap">
            <table className="pf-table pf-stack">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Source</th>
                  <th>Description</th>
                  <th>Category</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                </tr>
              </thead>
              <tbody>
                {summary.recentInflows.map((t) => (
                  <tr
                    key={t.transactionId}
                    style={{ cursor: 'pointer' }}
                    title="Click to view this transaction"
                    onClick={() => triggerDrill(`${t.merchantName} · ${t.date}`, [t.transactionId])}
                  >
                    <td style={{ whiteSpace: 'nowrap' }}>{t.date}</td>
                    <td style={{ fontWeight: 600 }}>{t.merchantName}</td>
                    <td style={{ color: 'var(--pf-text-subtle)', fontSize: 12 }}>{t.name}</td>
                    <td>
                      <span className="pf-badge pf-badge-neutral">{t.category}</span>
                    </td>
                    <td style={{ textAlign: 'right' }} className="pf-amount pf-positive">
                      +{fmtMoney(t.amount)}
                    </td>
                  </tr>
                ))}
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
