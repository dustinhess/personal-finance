/**
 * Budgets card (Spending tab): monthly budgets with optional rollover, annual budgets paced
 * year-to-date, and an optional 12-month history per category.
 */
import React, { useState, useRef } from 'react';
import { Plus } from 'lucide-react';
import { MAX_ROLLOVER_MONTHS, monthKeyOf, shiftMonth } from '../../server/budgets.js';
import type { CategoryBudget, DashboardPayload } from '../../server/types.js';
import { CategoryCombobox } from './CategoryCombobox.js';
import { isBool, usePersistedState } from '../uiPrefs.js';

function fmtMoney(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return safe < 0 ? `-$${abs}` : `$${abs}`;
}

function fmtWhole(value: number): string {
  const r = Math.round(value);
  const abs = Math.abs(r).toLocaleString('en-US');
  return r < 0 ? `-$${abs}` : `$${abs}`;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthLabel(key: string, withYear = false): string {
  const [y, m] = key.split('-').map(Number);
  const name = MONTH_NAMES[(m || 1) - 1] ?? key;
  return withYear ? `${name} ${y}` : name;
}

type Period = 'monthly' | 'annual';

interface FormState {
  category: string;
  period: Period;
  amount: string;
  rollover: boolean;
  rolloverSince: string;
  editing: boolean;
}

export interface BudgetsCardProps {
  /** View-only visitors open the transactions instead of the editor. */
  readOnly?: boolean;
  budgets: CategoryBudget[];
  categoryOptions: string[];
  managedCategories?: DashboardPayload['managedCategories'];
  busy: boolean;
  periodDays: number;
  callServerTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onDashboard: (next: DashboardPayload) => void;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
  onDrill: (category: string, startDate: string) => void;
}

/** Green while there is room, amber from 80% used, red once over. */
function statusColor(b: CategoryBudget): string {
  if (b.overBudget) return 'var(--pf-danger)';
  return b.pctUsed >= 80 ? 'var(--pf-warn)' : 'var(--pf-accent)';
}

function HistoryBars({ b }: { b: CategoryBudget }) {
  const values = b.history.flatMap(h => [h.limit, h.spent]);
  const min = Math.min(0, ...values);
  const max = Math.max(1, ...values);
  const position = (amount: number) => (amount - min) / (max - min) * 100;
  const overCount = b.history.filter((h) => h.overBudget).length;
  const tracked = b.historyMonthsWithSpend;
  return (
    <div className="pf-budget-history" onClick={(e) => e.stopPropagation()}>
      <div className="pf-budget-history-plot" role="img" aria-label={`${b.category} spending, last 12 months`}>
        {min < 0 && (
          <div className="pf-budget-history-limit" style={{ bottom: `${position(0)}%`, borderTopStyle: 'solid' }} />
        )}
        {b.history.map((h) => (
          <div
            key={h.month}
            className="pf-budget-history-col"
            style={{ position: 'relative' }}
            title={`${monthLabel(h.month, true)}: ${fmtMoney(h.spent)} of ${fmtMoney(h.limit)}${h.overBudget ? ' (over)' : ''}`}
          >
            <div
              className="pf-budget-history-bar"
              style={{
                position: 'absolute',
                bottom: `${position(Math.min(0, h.spent))}%`,
                height: `${Math.abs(position(h.spent) - position(0))}%`,
                background: h.overBudget ? 'var(--pf-danger, #ef4444)' : b.color,
              }}
            />
            <div className="pf-budget-history-limit" style={{ bottom: `${position(h.limit)}%` }} />
          </div>
        ))}
      </div>
      <div className="pf-budget-history-axis">
        {b.history.map((h, i) => (
          <span key={h.month}>{i % 2 === 0 || b.history.length <= 6 ? monthLabel(h.month) : ''}</span>
        ))}
      </div>
      <div className="pf-budget-sub">
        12-mo avg {fmtMoney(b.avgMonthlySpend)} vs. {fmtMoney(b.monthlyLimit)}/mo
        {tracked > 0 ? ` · over in ${overCount} of 12 months` : ' · no spending recorded yet'}
      </div>
    </div>
  );
}

export function BudgetsCard(props: BudgetsCardProps) {
  const { budgets, busy } = props;
  const [showHistory, setShowHistory] = usePersistedState<boolean>('budgets.showHistory', false, isBool);
  const [form, setForm] = useState<FormState | null>(null);

  const [saving, setSaving] = useState(false);
  const locked = busy || saving;
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const deleteBudget = async (category: string) => {
    setConfirmDelete(null);
    setSaving(true);
    try {
      const res = await props.callServerTool('app_delete_budget', { category, periodDays: props.periodDays });
      if (res.dashboard) props.onDashboard(res.dashboard as DashboardPayload);
      setForm(current => current?.editing && current.category === category ? null : current);
    } catch (err) {
      props.notify('error', (err as Error).message || 'Could not delete budget');
    } finally {
      setSaving(false);
    }
  };
  const thisMonth = monthKeyOf(new Date());
  const rolloverOptions = Array.from({ length: MAX_ROLLOVER_MONTHS + 1 }, (_, i) => shiftMonth(thisMonth, -i));

  const formRef = useRef<HTMLFieldSetElement>(null);
  const openNew = () =>
    setForm((f) =>
      f && !f.editing
        ? null
        : { category: 'Groceries', period: 'monthly', amount: '', rollover: false, rolloverSince: thisMonth, editing: false },
    );

  const drill = (category: string, period: string) =>
    props.onDrill(category, period === 'annual' ? `${new Date().getFullYear()}-01-01` : `${thisMonth}-01`);

  const openEdit = (b: CategoryBudget) => {
    // A save or delete in flight owns the form.
    if (locked) return;
    setConfirmDelete(null);
    // The form sits above the list, which may be scrolled out of view.
    requestAnimationFrame(() => formRef.current?.scrollIntoView({ block: 'nearest' }));
    setForm({
      category: b.category,
      period: b.period,
      amount: String(b.period === 'annual' ? b.annualLimit ?? b.monthlyLimit * 12 : b.monthlyLimit),
      rollover: b.rollover,
      rolloverSince: b.rolloverSince ?? thisMonth,
      editing: true,
    });
  };

  const save = async () => {
    if (!form || locked) return;
    const limit = Number(form.amount);
    if (!Number.isFinite(limit) || limit <= 0) {
      props.notify('warn', `Enter a positive ${form.period === 'annual' ? 'yearly' : 'monthly'} budget limit.`);
      return;
    }
    setSaving(true);
    try {
      const res = await props.callServerTool('app_set_budget', {
        category: form.category,
        monthlyLimit: limit,
        period: form.period,
        rollover: form.period === 'monthly' && form.rollover,
        rolloverSince: form.period === 'monthly' && form.rollover ? form.rolloverSince : null,
        periodDays: props.periodDays,
      });
      if (res.dashboard) props.onDashboard(res.dashboard as DashboardPayload);
      props.notify('info', `Saved $${Number.isInteger(limit) ? limit : limit.toFixed(2)}/${form.period === 'annual' ? 'yr' : 'mo'} budget for ${form.category}.`);
      setForm(null);
    } catch (err) {
      props.notify('error', (err as Error).message || 'Could not save budget');
    } finally {
      setSaving(false);
    }
  };

  const monthly = budgets.filter((b) => b.period !== 'annual');
  const totalSpent = monthly.reduce((s, b) => s + b.periodSpent, 0);
  const totalLimit = monthly.reduce((s, b) => s + b.periodLimit, 0);
  const totalPct = totalLimit > 0 ? Math.round((totalSpent / totalLimit) * 100) : 0;

  return (
    <div className="pf-card">
      <div className="pf-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <h3 className="pf-card-title">Budgets</h3>
          {monthly.length >= 2 && (
            <span className={`pf-badge ${totalSpent > totalLimit ? 'pf-badge-danger' : 'pf-badge-neutral'}`}>
              Monthly total: {fmtWhole(totalSpent)} / {fmtWhole(totalLimit)} ({totalPct}%)
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {budgets.length > 0 && (
            <button
              className={`pf-btn pf-btn-sm${showHistory ? ' pf-btn-primary' : ''}`}
              onClick={() => setShowHistory((v) => !v)}
              title="Compare each budget with the last 12 months of spending"
            >
              12-mo history
            </button>
          )}
          <button className="pf-btn pf-btn-sm" disabled={locked} onClick={openNew}>
            <Plus size={12} /> Add Budget
          </button>
        </div>
      </div>

      {form && (
        <fieldset
          ref={formRef}
          disabled={locked}
          inert={locked}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '0 0 12px', padding: 0, border: 0, minWidth: 0, alignItems: 'center' }}
        >
          <div style={{ minWidth: 170 }}>
            {form.editing ? (
              <strong style={{ fontSize: 13 }}>{form.category}</strong>
            ) : (
              <div className="pf-field">
              <span>Category</span>
              <CategoryCombobox
                value={form.category}
                onChange={(v) => setForm((f) => (f ? { ...f, category: v } : f))}
                options={props.categoryOptions}
                managedCategories={props.managedCategories}
                placeholder="Budget category..."
              />
              </div>
            )}
          </div>
          <label className="pf-inline-field">
          Period
          <select
            className="pf-select"
            style={{ width: 'auto', fontSize: 12 }}
            value={form.period}
            onChange={(e) => setForm((f) => (f ? { ...f, period: e.target.value as Period } : f))}
          >
            <option value="monthly">Monthly</option>
            <option value="annual">Annual (irregular costs)</option>
          </select>
          </label>
          <label className="pf-inline-field">
          {form.period === 'annual' ? 'Yearly limit' : 'Monthly limit'}
          <input
            className="pf-input"
            type="number"
            step="10"
            placeholder={form.period === 'annual' ? 'Yearly limit ($)' : 'Monthly limit ($)'}
            style={{ width: 140 }}
            value={form.amount}
            onChange={(e) => setForm((f) => (f ? { ...f, amount: e.target.value } : f))}
          />
          </label>
          {form.period === 'monthly' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={form.rollover}
                onChange={(e) => setForm((f) => (f ? { ...f, rollover: e.target.checked } : f))}
              />
              Roll over leftovers
            </label>
          )}
          {form.period === 'monthly' && form.rollover && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              starting
              <select
                className="pf-select"
                style={{ width: 'auto', fontSize: 12 }}
                value={form.rolloverSince}
                onChange={(e) => setForm((f) => (f ? { ...f, rolloverSince: e.target.value } : f))}
                title="Leftover (or overspent) amounts from this month onward carry into the current month"
              >
                {rolloverOptions.map((k) => (
                  <option key={k} value={k}>
                    {k === thisMonth ? 'this month' : monthLabel(k, true)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="pf-btn pf-btn-sm pf-btn-primary" onClick={save}>
            Save Budget
          </button>
          <button className="pf-btn pf-btn-sm" onClick={() => setForm(null)}>
            Cancel
          </button>
          {form.editing && confirmDelete === form.category ? (
            <div className="pf-confirm-row" role="alert">
              <span>Delete the {form.category} budget?</span>
              <button type="button" className="pf-btn pf-btn-sm pf-btn-danger" onClick={() => void deleteBudget(form.category)}>
                Delete
              </button>
              <button type="button" className="pf-btn pf-btn-sm" onClick={() => setConfirmDelete(null)}>
                Keep
              </button>
            </div>
          ) : form.editing && (
            <>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                onClick={() => drill(form.category, form.period)}
              >
                View transactions
              </button>
              <button type="button" className="pf-btn pf-btn-sm pf-btn-danger" onClick={() => setConfirmDelete(form.category)}>
                Delete budget
              </button>
            </>
          )}
        </fieldset>
      )}

      {budgets.length === 0 ? (
        <div className="pf-empty">
          No budgets set yet. Click <strong>Add Budget</strong> to track spending against a monthly or yearly target.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {budgets.map((b) => {
            const annual = b.period === 'annual';
            return (
              <div
                key={b.category}
                className="pf-clickable-item"
                role="button"
                tabIndex={0}
                style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                aria-label={props.readOnly ? `${b.category} budget transactions` : `Edit ${b.category} budget`}
                aria-disabled={!props.readOnly && locked}
                onClick={() => (props.readOnly ? drill(b.category, b.period) : openEdit(b))}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    e.currentTarget.click();
                  }
                }}
                title={props.readOnly ? `See ${b.category} transactions` : `Edit the ${b.category} budget`}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, fontSize: 12.5 }}>
                  <span style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    {b.category}
                    {annual && <span className="pf-badge pf-badge-neutral">Annual</span>}
                    {b.rollover && <span className="pf-badge pf-badge-neutral">Rollover</span>}
                  </span>
                  <span style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <strong className={b.overBudget ? 'pf-danger-text' : ''}>
                      {b.overBudget ? `${fmtMoney(b.periodSpent - b.periodLimit)} over` : `${fmtMoney(b.periodLimit - b.periodSpent)} left`}
                    </strong>{' '}
                    <span style={{ color: 'var(--pf-text-muted)' }}>
                      of {fmtMoney(b.periodLimit)}
                    </span>
                  </span>
                </div>
                <div className="pf-budget-bar">
                  <div
                    style={{
                      width: `${Math.max(0, Math.min(100, b.pctUsed))}%`,
                      height: '100%',
                      background: statusColor(b),
                      borderRadius: 4,
                    }}
                  />
                  <div
                    className="pf-budget-pace"
                    style={{ left: `${Math.min(100, b.pacingPct)}%` }}
                    title={`${annual ? 'Year' : 'Month'} pacing: ${b.pacingPct.toFixed(0)}%`}
                  />
                </div>
                {annual ? (
                  <div className="pf-budget-sub">
                    Year to date · on pace would be {fmtWhole((b.periodLimit * b.pacingPct) / 100)} by now
                    {b.monthlyAllowance !== null &&
                      ` · about ${fmtWhole(b.monthlyAllowance)}/mo left for the rest of the year (${fmtWhole(b.spentThisMonth)} so far this month)`}
                  </div>
                ) : b.rollover ? (
                  <div className="pf-budget-sub">
                    {fmtMoney(b.monthlyLimit)}/mo{' '}
                    {b.rolloverMonths === 0
                      ? '· leftovers start rolling over next month'
                      : b.carryIn >= 0
                        ? `+ ${fmtMoney(b.carryIn)} carried over since ${monthLabel(b.rolloverSince ?? thisMonth, true)}`
                        : `− ${fmtMoney(-b.carryIn)} overspent since ${monthLabel(b.rolloverSince ?? thisMonth, true)}`}
                  </div>
                ) : null}
                {showHistory && <HistoryBars b={b} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
