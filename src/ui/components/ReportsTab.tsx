/**
 * Reports Tab: monthly review and year-end summary, with CSV / printable HTML export.
 *
 * Data comes from the app-only `app_get_report` tool (built in src/server/reports.ts);
 * exports go through `app_export_report`, which returns a saved path or a browser fallback.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarRange, FileDown, FileText, RefreshCw } from 'lucide-react';
import { readReport } from '../readReport.js';
import type { DataMode } from '../../server/types.js';
import type {
  FinanceReport,
  MonthlyReport,
  ReportNetWorthChange,
  YearEndReport,
} from '../../server/reports.js';
import { nullableIntIn, oneOf, usePersistedState, type UiPrefValidator } from '../uiPrefs.js';
import { friendlyDate } from '../dates.js';

type ReportView = 'monthly' | 'year';
type ExportFormat = 'csv' | 'html';

interface ReportsTabProps {
  mode: DataMode;
  asOf: string;
  callServerTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
}

const isMonthOrEmpty: UiPrefValidator<string> = (v): v is string =>
  typeof v === 'string' && (v === '' || /^\d{4}-(0[1-9]|1[0-2])$/.test(v));

function localMonthKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthOptions(count = 36): Array<{ value: string; label: string }> {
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
}

function money(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

function signed(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n > 0.004 ? `+${money(n)}` : money(n);
}

function pctChange(cur: number, prev: number): string {
  if (!(prev > 0)) return '';
  const pct = ((cur - prev) / prev) * 100;
  return ` (${pct > 0 ? '+' : ''}${pct.toFixed(0)}%)`;
}

const Kpi: React.FC<{ label: string; value: string; sub?: React.ReactNode; className?: string }> = ({
  label,
  value,
  sub,
  className,
}) => (
  <div className="pf-kpi">
    <div className="pf-kpi-label">{label}</div>
    <div className={`pf-kpi-value ${className ?? ''}`}>{value}</div>
    {sub ? <div className="pf-kpi-sub">{sub}</div> : null}
  </div>
);

function netWorthSub(nw: ReportNetWorthChange): string {
  if (nw.startValue === null || nw.endValue === null) return 'No balance history for this period';
  return `${money(nw.startValue)} → ${money(nw.endValue)} · recorded synced and manual balances`;
}

export const ReportsTab: React.FC<ReportsTabProps> = ({ mode, asOf, callServerTool, notify }) => {
  const [view, setView] = usePersistedState<ReportView>(
    'reports.view',
    'monthly',
    oneOf<ReportView>(['monthly', 'year']),
  );
  // '' means "current month" so the default keeps moving forward with the calendar.
  const [monthPref, setMonthPref] = usePersistedState<string>('reports.month', '', isMonthOrEmpty);
  const [yearPref, setYearPref] = usePersistedState<number | null>(
    'reports.year',
    null,
    nullableIntIn(1970, 2200),
  );

  const month = monthPref || localMonthKey();
  const year = yearPref ?? new Date().getFullYear();
  const months = useMemo(() => {
    const base = monthOptions();
    if (month && !base.some((m) => m.value === month)) {
      return [...base, { value: month, label: month }].sort((a, b) => b.value.localeCompare(a.value));
    }
    return base;
  }, [month]);
  const years = useMemo(() => {
    const y = new Date().getFullYear();
    const base = Array.from({ length: 6 }, (_, i) => y - i);
    return base.includes(year) ? base : [...base, year].sort((a, b) => b - a);
  }, [year]);

  const [report, setReport] = useState<FinanceReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<ExportFormat | null>(null);
  const [lastSavedPath, setLastSavedPath] = useState<string | null>(null);

  const [refresh, setRefresh] = useState(0);
  const reportArgs = useMemo<{kind: ReportView; month?: string; year?: number}>(
    () => (view === 'monthly' ? { kind: 'monthly', month } : { kind: 'year', year }),
    [view, month, year],
  );

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setLoading(true);
    setError(null);
    setLastSavedPath(null);
    readReport(callServerTool, { ...reportArgs, expectedMode: mode }, () => cancelled)
      .then(next => {
        if (!cancelled) setReport(next);
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [callServerTool, reportArgs, mode, asOf, refresh]);

  const doExport = useCallback(
    async (format: ExportFormat) => {
      setExporting(format);
      try {
        const res = await callServerTool('app_export_report', { ...reportArgs, format, expectedMode: mode });
        const content = typeof res.content === 'string' ? res.content : '';
        const fileName = typeof res.fileName === 'string' ? res.fileName : `report.${format}`;
        const savedPath = typeof res.path === 'string' ? res.path : null;
        if (!savedPath) {
          if (!content) throw new Error('No file or download received.');
          const blob = new Blob([content], {
            type: format === 'csv' ? 'text/csv;charset=utf-8;' : 'text/html;charset=utf-8;',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          try {
            a.href = url;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
          } finally {
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        }
        setLastSavedPath(savedPath);
        notify(savedPath ? 'info' : 'warn', savedPath ? `Report saved to ${savedPath}`
          : `Could not save on the server. Check browser downloads for ${fileName}.`);
      } catch (err) {
        notify('error', `Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(null);
      }
    },
    [callServerTool, mode, notify, reportArgs],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <section className="pf-card">
        <div
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <CalendarRange size={16} />
            <h2 className="pf-card-title" style={{ margin: 0 }}>
              Reports
            </h2>
            <div className="pf-stp-window-group" role="group" aria-label="Report type">
              {(
                [
                  { id: 'monthly', label: 'Monthly review' },
                  { id: 'year', label: 'Year-end summary' },
                ] as Array<{ id: ReportView; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={view === opt.id}
                  className={`pf-btn pf-btn-sm ${view === opt.id ? 'pf-btn-primary' : ''}`}
                  onClick={() => setView(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {view === 'monthly' ? (
              <select
                className="pf-select"
                aria-label="Month"
                value={month}
                onChange={(e) => setMonthPref(e.target.value === localMonthKey() ? '' : e.target.value)}
              >
                {months.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            ) : (
              <select
                className="pf-select"
                aria-label="Year"
                value={year}
                onChange={(e) => {
                  const y = Number(e.target.value);
                  setYearPref(y === new Date().getFullYear() ? null : y);
                }}
              >
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="pf-btn pf-btn-sm" onClick={() => setRefresh(n => n + 1)} disabled={loading}>
              <RefreshCw size={13} /> Refresh
            </button>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              onClick={() => void doExport('csv')}
              disabled={loading || !report || exporting !== null}
            >
              <FileDown size={13} /> {exporting === 'csv' ? 'Exporting…' : 'Export CSV'}
            </button>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              onClick={() => void doExport('html')}
              disabled={loading || !report || exporting !== null}
              title="Saves a printable HTML page you can open in a browser and print or save as PDF"
            >
              <FileText size={13} /> {exporting === 'html' ? 'Exporting…' : 'Printable HTML'}
            </button>
          </div>
        </div>
        {lastSavedPath && (
          <div className="pf-kpi-sub" style={{ marginTop: 8 }}>
            Last export saved to <code>{lastSavedPath}</code>
          </div>
        )}
      </section>

      {error && (
        <section className="pf-card">
          <div className="pf-danger-text">Could not build the report: {error}</div>
        </section>
      )}
      {loading && !report && (
        <section className="pf-card">
          <div className="pf-empty">Building report…</div>
        </section>
      )}
      {report?.kind === 'monthly' && <MonthlyView report={report} />}
      {report?.kind === 'year' && <YearView report={report} />}
    </div>
  );
};

const MonthlyView: React.FC<{ report: MonthlyReport }> = ({ report: r }) => {
  const nw = r.netWorth;
  return (
    <>
      <section className="pf-card">
        <div className="pf-card-header">
          <h3 className="pf-card-title">
            {r.label}
            {r.isPartial ? ' (month to date)' : ''}
          </h3>
        </div>
        <div className="pf-kpi-grid">
          <Kpi
            label="Income"
            value={money(r.cashFlow.income)}
            sub={`Last month ${money(r.previousMonth.income)}`}
          />
          <Kpi
            label="Spending"
            value={money(r.cashFlow.spending)}
            sub={`Last month ${money(r.previousMonth.spending)}${pctChange(r.cashFlow.spending, r.previousMonth.spending)}${
              r.sameMonthLastYear.income || r.sameMonthLastYear.spending ? ` · Last year ${money(r.sameMonthLastYear.spending)}` : ''
            }`}
          />
          <Kpi
            label="Net cash flow"
            value={money(r.cashFlow.net)}
            className={r.cashFlow.net >= 0 ? 'pf-positive' : 'pf-danger-text'}
            sub={`Savings rate ${r.cashFlow.savingsRatePct}%`}
          />
          <Kpi
            label="Net worth change"
            value={signed(nw.change)}
            className={nw.change !== null && nw.change < 0 ? 'pf-danger-text' : 'pf-positive'}
            sub={netWorthSub(nw)}
          />
          {r.budgetTotals && (
            <Kpi
              label="Budgets"
              value={`${money(r.budgetTotals.spentInBudgeted)} of ${money(r.budgetTotals.budgeted)}`}
              className={r.budgetTotals.overCount > 0 ? 'pf-danger-text' : ''}
              sub={
                r.budgetTotals.overCount > 0
                  ? `${r.budgetTotals.overCount} categor${r.budgetTotals.overCount === 1 ? 'y' : 'ies'} over budget`
                  : 'All budgeted categories on track'
              }
            />
          )}
        </div>
      </section>

      <CategoryTable report={r} />
    </>
  );
};

const CategoryTable: React.FC<{ report: MonthlyReport }> = ({ report: r }) => {
  const hasLastYear = Boolean(r.sameMonthLastYear.income || r.sameMonthLastYear.spending);
  const right: React.CSSProperties = { textAlign: 'right' };
  return (
    <section className="pf-card">
      <div className="pf-card-header">
        <h3 className="pf-card-title">Spending by category</h3>
      </div>
      {r.categories.length === 0 ? (
        <div className="pf-empty">No spending or budgets for {r.label}.</div>
      ) : (
        <div className="pf-table-wrap">
          <table className="pf-table pf-stack">
            <thead>
              <tr>
                <th>Category</th>
                <th style={right}>Spent</th>
                <th style={right}>Budget</th>
                <th style={right}>Remaining</th>
                <th style={right}>Last month</th>
                <th style={right}>Change</th>
                {hasLastYear && <th style={right}>Last year</th>}
              </tr>
            </thead>
            <tbody>
              {r.categories.map((c) => (
                <tr key={c.category}>
                  <td>{c.category}</td>
                  <td className="pf-amount" style={right}>{money(c.amount)}</td>
                  <td className={c.budget === null ? 'pf-stack-skip' : ''} style={right}>{money(c.budget)}</td>
                  <td className={c.budget === null ? 'pf-stack-skip' : c.overBudget ? 'pf-danger-text' : ''} style={right}>{money(c.budgetRemaining)}</td>
                  <td style={right}>{money(c.previousMonth)}</td>
                  <td style={right}>{signed(c.changeVsPreviousMonth)}</td>
                  {hasLastYear && <td style={right}>{money(c.sameMonthLastYear)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};

const YearView: React.FC<{ report: YearEndReport }> = ({ report: r }) => {
  const [openTag, setOpenTag] = useState<string | null>(null);
  const prev = r.previousYearTotals;
  return (
    <>
      <section className="pf-card">
        <div className="pf-card-header">
          <h3 className="pf-card-title">
            {r.year}
            {r.isPartial ? ' (year to date)' : ''}
          </h3>
        </div>
        <div className="pf-kpi-grid">
          <Kpi
            label="Income"
            value={money(r.totals.income)}
            sub={prev ? `${r.year - 1}: ${money(prev.income)}` : undefined}
          />
          <Kpi
            label="Spending"
            value={money(r.totals.spending)}
            sub={prev ? `${r.year - 1}: ${money(prev.spending)}` : undefined}
          />
          <Kpi
            label="Net saved"
            value={money(r.totals.net)}
            className={r.totals.net >= 0 ? 'pf-positive' : 'pf-danger-text'}
            sub={`Savings rate ${r.totals.savingsRatePct}%`}
          />
          <Kpi
            label="Net worth change"
            value={signed(r.netWorth.change)}
            className={r.netWorth.change !== null && r.netWorth.change < 0 ? 'pf-danger-text' : 'pf-positive'}
            sub={netWorthSub(r.netWorth)}
          />
        </div>
      </section>

      <section className="pf-card">
        <div className="pf-card-header">
          <h3 className="pf-card-title">Tagged totals</h3>
        </div>
        {r.tags.length === 0 ? (
          <p>No tagged transactions for {r.year}.</p>
        ) : (
          <div className="pf-table-wrap">
            <table className="pf-table pf-stack">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th style={{ textAlign: 'right' }}>Transactions</th>
                  <th style={{ textAlign: 'right' }}>Spent</th>
                  <th style={{ textAlign: 'right' }}>Received</th>
                  <th style={{ textAlign: 'right' }}>Net</th>
                </tr>
              </thead>
              <tbody>
                {r.tags.map((t) => (
                  <React.Fragment key={t.tag}>
                    <tr
                      className="pf-table-row-clickable"
                      onClick={() => setOpenTag(openTag === t.tag ? null : t.tag)}
                    >
                      <td>#{t.tag}</td>
                      <td style={{ textAlign: 'right' }}>{t.count}</td>
                      <td className="pf-amount" style={{ textAlign: 'right' }}>
                        {money(t.outflow)}
                      </td>
                      <td style={{ textAlign: 'right' }}>{money(t.inflow)}</td>
                      <td style={{ textAlign: 'right' }}>{money(t.net)}</td>
                    </tr>
                    {openTag === t.tag &&
                      t.transactions.map((x, i) => (
                        <tr key={`${t.tag}-${i}`} style={{ fontSize: 12 }}>
                          <td style={{ paddingLeft: 24 }}>{friendlyDate(x.date)}</td>
                          <td colSpan={2}>
                            {x.merchantName}
                            {x.note ? <span className="pf-kpi-sub"> · {x.note}</span> : null}
                          </td>
                          <td>{x.category}</td>
                          <td style={{ textAlign: 'right' }}>{money(x.amount)}</td>
                        </tr>
                      ))}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="pf-kpi-sub" style={{ marginTop: 8 }}>
          In Transactions, add a tag like #vacation to group travel expenses here.
          {r.tags.length > 0 && ' Click a tag to see its transactions.'}
        </div>
      </section>

      <section className="pf-card">
        <div className="pf-card-header">
          <h3 className="pf-card-title">Month by month</h3>
        </div>
        <div className="pf-table-wrap">
          <table className="pf-table pf-stack">
            <thead>
              <tr>
                <th>Month</th>
                <th style={{ textAlign: 'right' }}>Income</th>
                <th style={{ textAlign: 'right' }}>Spending</th>
                <th style={{ textAlign: 'right' }}>Net</th>
                <th style={{ textAlign: 'right' }}>Net worth (end)</th>
              </tr>
            </thead>
            <tbody>
              {r.months.map((m) => (
                <tr key={m.month}>
                  <td>{m.label}</td>
                  <td style={{ textAlign: 'right' }}>{money(m.income)}</td>
                  <td style={{ textAlign: 'right' }}>{money(m.spending)}</td>
                  <td
                    style={{ textAlign: 'right' }}
                    className={m.net >= 0 ? 'pf-positive' : 'pf-danger-text'}
                  >
                    {money(m.net)}
                  </td>
                  <td style={{ textAlign: 'right' }}>{money(m.netWorthEnd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
};
