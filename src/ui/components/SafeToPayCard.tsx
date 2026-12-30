/**
 * Checking/Savings Low Buffer & Safe-to-Pay Credit Card Card.
 *
 * Displayed on the Overview tab to show:
 * 1. Available Cash: checking cash that can go toward credit card payments
 *    after reserving configured low-balance buffers and upcoming checking
 *    bills/recurring transfers through the next payday (or a fixed window).
 * 2. Savings buffer health (surplus above buffer or shortfall).
 * 3. Inline per-account low-buffer configuration for checking & savings accounts.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Pencil,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type {
  PayFrequency,
  SafeToPaySummary,
} from '../../server/types.js';
import { isBool, usePersistedState } from '../uiPrefs.js';
import { usePhone } from '../usePhone.js';

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

function fmtMoney(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value * 100) / 100;
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const abs = Math.abs(safe).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return safe < 0 ? `-$${abs}` : `$${abs}`;
}

function fmtShortDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

function fmtFrequencyLabel(freq: PayFrequency): string {
  switch (freq) {
    case 'weekly':
      return 'Weekly';
    case 'biweekly':
      return 'Bi-weekly';
    case 'bimonthly':
      return 'Bi-monthly';
    case 'monthly':
      return 'Monthly';
    default:
      return 'Auto';
  }
}

// ---------------------------------------------------------------------------
// Props & Component
// ---------------------------------------------------------------------------

interface SafeToPayCardProps {
  safeToPay: SafeToPaySummary;
  selectedWindowDays: number | null; // null = auto (until next payday)
  busy: boolean;
  editingAccountId?: string | null;
  onClearEditingAccount?: () => void;
  onChangeWindowDays: (days: number | null) => void;
  /** Resolves true once the buffer is saved, false when the save failed (already reported). */
  onSaveBuffer: (accountId: string, bufferLow: number | null) => Promise<boolean>;
  onOpenIncomeTab?: () => void;
}

export const SafeToPayCard: React.FC<SafeToPayCardProps> = ({
  safeToPay,
  selectedWindowDays,
  busy,
  editingAccountId,
  onClearEditingAccount,
  onChangeWindowDays,
  onSaveBuffer,
  onOpenIncomeTab,
}) => {
  const [showEditor, setShowEditor] = useState(false);
  // On a phone the notes and breakdowns wait behind Details, so the accounts come sooner.
  const isPhone = usePhone();
  const [showDetails, setShowDetails] = useState(false);
  const details = !isPhone || showDetails;
  const [showOutflows, setShowOutflows] = usePersistedState<boolean>(
    'safeToPay.showOutflows',
    true,
    isBool,
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);

  // Sync draft input strings when saved buffers change. Every dashboard refresh brings a new
  // accountBuffers array, so only rows whose saved value changed (or that are untouched) are
  // reset; an unsaved edit in another row survives a save, window change or sync.
  const savedBuffersRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const saved: Record<string, string> = {};
    for (const b of safeToPay.accountBuffers) {
      saved[b.accountId] = b.bufferLow != null ? String(b.bufferLow) : '';
    }
    const prevSaved = savedBuffersRef.current;
    savedBuffersRef.current = saved;
    setDrafts((prev) => {
      const next: Record<string, string> = {};
      for (const [id, value] of Object.entries(saved)) {
        const edited = id in prev && id in prevSaved && prev[id] !== prevSaved[id];
        next[id] = edited && prevSaved[id] === value ? prev[id] : value;
      }
      return next;
    });
  }, [safeToPay.accountBuffers]);

  useEffect(() => {
    if (editingAccountId) {
      setShowEditor(true);
      cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [editingAccountId]);

  const handleSaveRow = async (accountId: string) => {
    setInputError(null);
    const raw = (drafts[accountId] ?? '').trim().replace(/[$,]/g, '');
    let parsed: number | null = null;
    if (raw !== '') {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        setInputError('Enter a valid non-negative dollar amount (or leave blank to clear).');
        return;
      }
      parsed = Math.round(n * 100) / 100;
    }
    setSavingId(accountId);
    try {
      // A failed save keeps the typed value and the highlighted row so it can be retried.
      if (await onSaveBuffer(accountId, parsed)) onClearEditingAccount?.();
    } finally {
      setSavingId(null);
    }
  };

  const handleClearRow = async (accountId: string) => {
    setInputError(null);
    setSavingId(accountId);
    try {
      if (await onSaveBuffer(accountId, null)) {
        setDrafts((prev) => ({ ...prev, [accountId]: '' }));
        onClearEditingAccount?.();
      }
    } finally {
      setSavingId(null);
    }
  };

  const checkingBuffers = safeToPay.accountBuffers.filter((b) => b.kind === 'checking');
  const savingsBuffers = safeToPay.accountBuffers.filter((b) => b.kind === 'savings');
  const hasCheckingAccounts = checkingBuffers.length > 0;
  const hasAnyDepository = safeToPay.accountBuffers.length > 0;

  if (!hasAnyDepository) return null;

  const isShortfall = safeToPay.checkingBufferShortfall > 0 || safeToPay.safeToPayFromChecking < 0;
  const uncertain = safeToPay.pendingDebitsWithoutAvailable > 0;
  const overdue = safeToPay.upcomingItems.filter((item) => item.unresolvedManual);
  const ccCoveragePct =
    safeToPay.totalCreditCardDebt > 0 && safeToPay.safeToPayFromChecking > 0
      ? Math.min(100, Math.round((safeToPay.safeToPayFromChecking / safeToPay.totalCreditCardDebt) * 100))
      : null;

  const windowOptions: Array<{ label: string; value: number | null }> = [
    ...(safeToPay.nextPaydayDate
      ? [{ label: `Payday (${fmtShortDate(safeToPay.nextPaydayDate)})`, value: null }]
      : []),
    { label: '7d', value: 7 },
    { label: '14d', value: 14 },
    { label: '30d', value: 30 },
  ];

  return (
    <section ref={cardRef} className="pf-card pf-stp-card">
      <div className="pf-card-header" style={{ marginBottom: 12 }}>
        <h2 className="pf-card-title">
          <ShieldCheck size={15} /> Checking Buffer &amp; Safe-to-Pay
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <div className="pf-stp-window-group" role="group" aria-label="Lookahead window">
            {windowOptions.map((opt) => {
              const active =
                opt.value === null
                  ? safeToPay.windowMode === 'payday'
                  : safeToPay.windowMode === 'fixed' && safeToPay.windowDays === opt.value;
              return (
                <button
                  key={opt.label}
                  type="button"
                  className={`pf-btn pf-btn-sm ${active ? 'pf-btn-primary' : ''}`}
                  disabled={busy}
                  onClick={() => onChangeWindowDays(opt.value)}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={`pf-btn pf-btn-sm ${showEditor ? 'pf-btn-primary' : ''}`}
            onClick={() => {
              setShowEditor((v) => !v);
              if (showEditor) onClearEditingAccount?.();
            }}
          >
            {showEditor ? <X size={12} /> : <SlidersHorizontal size={12} />}
            {showEditor ? 'Done' : 'Configure'}
          </button>
        </div>
      </div>

      {/* Headline Safe-to-Pay Strip */}
      {hasCheckingAccounts && (
        <div className={`pf-stp-hero ${isShortfall ? 'pf-stp-hero-warn' : ''}`}>
          <div className="pf-stp-hero-main">
            <div className="pf-stp-hero-label">
              {uncertain || overdue.length ? 'Estimated Available Cash' : 'Available Cash'}
              <span className="pf-stp-window-tag">
                <Calendar size={11} />
                Through {fmtShortDate(safeToPay.windowEndDate)} ({safeToPay.windowDays}d)
              </span>
            </div>
            <div
              className={`pf-stp-hero-value ${
                isShortfall
                  ? 'pf-danger-text'
                  : safeToPay.safeToPayFromChecking > 0
                    ? 'pf-positive'
                    : ''
              }`}
            >
              {fmtMoney(safeToPay.safeToPayFromChecking)}
            </div>
            {safeToPay.nextPaydayDate && (
              <div className="pf-stp-payday-note">
                Next payday ({fmtFrequencyLabel(safeToPay.paySchedule?.frequency ?? 'auto')}):{' '}
                <strong>{fmtShortDate(safeToPay.nextPaydayDate)}</strong>
                {safeToPay.estimatedPaycheckAmount
                  ? ` (~${fmtMoney(safeToPay.estimatedPaycheckAmount)})`
                  : ''}
                {ccCoveragePct !== null && safeToPay.safeToPayFromChecking > 0
                  ? ` · Covers ${ccCoveragePct}% of ${fmtMoney(safeToPay.totalCreditCardDebt)} card balances`
                  : ''}
              </div>
            )}
          </div>

          <div className="pf-stp-formula">
            <div className="pf-stp-formula-item">
              <span>{uncertain ? 'Checking Estimate' : 'Checking Avail'}</span>
              <strong>{fmtMoney(safeToPay.checkingAvailable)}</strong>
            </div>
            <span className="pf-stp-op">−</span>
            <div className="pf-stp-formula-item">
              <span>Low Buffer</span>
              <strong>
                {safeToPay.checkingBufferTotal > 0 ? fmtMoney(safeToPay.checkingBufferTotal) : '$0.00'}
              </strong>
            </div>
            <span className="pf-stp-op">−</span>
            <div className="pf-stp-formula-item">
              <span>Upcoming ({safeToPay.upcomingItems.length})</span>
              <strong>{fmtMoney(safeToPay.upcomingCheckingOutflows)}</strong>
            </div>
          </div>
          {onOpenIncomeTab && details && (
            <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--pf-text-subtle)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>Pay-period schedule is configured on the Income tab.</span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                onClick={onOpenIncomeTab}
              >
                Configure Pay Schedule
              </button>
            </div>
          )}
        </div>
      )}

      {uncertain && details && (
        <div className="pf-banner pf-banner-warn" style={{ marginTop: 10 }}>
          <div>
            Some banks supplied only a current balance. The checking estimate reserves{' '}
            <strong>{fmtMoney(safeToPay.pendingDebitsWithoutAvailable)}</strong> for pending debits
            on those accounts. If the balances already include those debits, the estimated available
            cash is <strong>{fmtMoney(safeToPay.safeToPayIfPendingIncluded)}</strong>. Verify available
            balances before paying.
          </div>
        </div>
      )}
      {overdue.length > 0 && (
        <div className="pf-banner pf-banner-warn" style={{ marginTop: 10 }}>
          <div>
            Check whether you paid {overdue.map((item) =>
              `${item.name} (${fmtMoney(item.amount)}, due ${fmtShortDate(item.date)})`).join(', ')}.
            The estimate reserves these overdue amounts for three days because no matching debit was found.
          </div>
        </div>
      )}

      {/* Unconfigured Buffer Callout */}
      {!safeToPay.hasConfiguredBuffer && !showEditor && details && (
        <div className="pf-banner pf-banner-info" style={{ marginTop: 10, marginBottom: 0 }}>
          <div style={{ flex: 1 }}>
            No checking or savings low-balance buffers set yet. Configure a buffer floor to protect
            your cash cushion when deciding how much to pay toward credit cards.
          </div>
          <button
            type="button"
            className="pf-btn pf-btn-sm pf-btn-primary"
            onClick={() => setShowEditor(true)}
          >
            <Pencil size={11} /> Set Buffers
          </button>
        </div>
      )}

      {/* Per-Account Buffer Editor */}
      {showEditor && (
        <div className="pf-stp-editor">
          <div className="pf-stp-editor-title">
            Configure Low-Balance Buffers (Checking &amp; Savings)
          </div>
          {inputError && (
            <div style={{ fontSize: 12, color: 'var(--pf-danger)', marginBottom: 8 }}>
              {inputError}
            </div>
          )}
          <div className="pf-stp-editor-list">
            {safeToPay.accountBuffers.map((b) => {
              const isHighlighted = editingAccountId === b.accountId;
              const isSaving = savingId === b.accountId;
              return (
                <div
                  key={b.accountId}
                  className={`pf-stp-editor-row ${isHighlighted ? 'pf-stp-editor-row-focus' : ''}`}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                      {b.name}
                      {b.mask && (
                        <span style={{ color: 'var(--pf-text-subtle)', marginLeft: 5 }}>
                          •••• {b.mask}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--pf-text-subtle)' }}>
                      <span style={{ textTransform: 'capitalize' }}>{b.kind}</span> · Avail{' '}
                      {fmtMoney(b.balance)}
                      {b.bufferLow != null && (
                        <>
                          {' '}
                          ·{' '}
                          <span className={b.isBelowBuffer ? 'pf-danger-text' : 'pf-positive'}>
                            {b.isBelowBuffer
                              ? `${fmtMoney(b.bufferLow - b.balance)} under buffer`
                              : `${fmtMoney(b.aboveBuffer)} above buffer`}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="pf-stp-editor-controls">
                    <div className="pf-stp-input-wrap">
                      <span className="pf-stp-dollar">$</span>
                      <input
                        type="number"
                        min="0"
                        step="50"
                        className="pf-input pf-stp-input"
                        placeholder="0.00"
                        value={drafts[b.accountId] ?? ''}
                        disabled={busy || isSaving}
                        aria-label={`Low buffer for ${b.name}`}
                        onChange={(e) =>
                          setDrafts((prev) => ({ ...prev, [b.accountId]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSaveRow(b.accountId);
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="pf-btn pf-btn-sm pf-btn-primary"
                      disabled={busy || isSaving}
                      onClick={() => void handleSaveRow(b.accountId)}
                    >
                      {isSaving ? 'Saving...' : 'Save'}
                    </button>
                    {b.bufferLow != null && (
                      <button
                        type="button"
                        className="pf-btn pf-btn-sm"
                        disabled={busy || isSaving}
                        title="Clear buffer"
                        onClick={() => void handleClearRow(b.accountId)}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {onOpenIncomeTab && (
            <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--pf-text-subtle)', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>Pay-period schedule is configured on the Income tab.</span>
              <button
                type="button"
                className="pf-btn pf-btn-sm"
                onClick={onOpenIncomeTab}
              >
                Configure Pay Schedule
              </button>
            </div>
          )}
        </div>
      )}

      {/* Detail Breakdown Grid: Upcoming Checking Outflows + Savings & Credit Cards */}
      {isPhone && (
        <button
          type="button"
          className="pf-btn pf-btn-sm pf-stp-details"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((v) => !v)}
        >
          {showDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {showDetails ? 'Fewer details' : uncertain ? 'Details (balances are estimates)' : 'Details'}
        </button>
      )}

      {details && <div className="pf-stp-grid">
        {/* Upcoming Checking Outflows */}
        <div className="pf-stp-panel">
          <button
            type="button"
            className="pf-stp-panel-toggle"
            onClick={() => setShowOutflows((v) => !v)}
          >
            <span>
              Upcoming Checking Outflows ({safeToPay.upcomingItems.length}) ·{' '}
              <strong>{fmtMoney(safeToPay.upcomingCheckingOutflows)}</strong>
            </span>
            {showOutflows ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          {showOutflows && (
            <div className="pf-stp-list">
              {safeToPay.upcomingItems.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--pf-text-subtle)', padding: '6px 0' }}>
                  No scheduled checking bills or recurring transfers projected through{' '}
                  {fmtShortDate(safeToPay.windowEndDate)}.
                </div>
              ) : (
                safeToPay.upcomingItems.map((item) => (
                  <div key={item.id} className="pf-stp-list-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="pf-stp-item-name">
                        {item.name}
                        <span
                          className={`pf-badge ${
                            item.source === 'bill' ? 'pf-badge-indigo' : 'pf-badge-neutral'
                          }`}
                          style={{ marginLeft: 6, fontSize: 10 }}
                        >
                          {item.source === 'bill' ? 'Bill' : 'Transfer'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--pf-text-subtle)' }}>
                        {fmtShortDate(item.date)}
                        {item.unresolvedManual ? ' (overdue, verify payment)' : item.date < safeToPay.asOfDate ? ' (pending)' : ''} · {item.cadence}
                      </div>
                    </div>
                    <strong className="pf-amount" style={{ fontSize: 12.5 }}>
                      -{fmtMoney(item.amount)}
                    </strong>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {/* Savings Buffer & Credit Card Targets */}
        <div className="pf-stp-panel">
          {savingsBuffers.length > 0 && (() => {
            const hasSavingsBuffer = savingsBuffers.some((b) => b.bufferLow !== null);
            return (
              <div style={{ marginBottom: safeToPay.creditCards.length > 0 ? 12 : 0 }}>
                <div className="pf-stp-panel-heading">Savings Buffer Status</div>
                <div className="pf-stp-stat-row">
                  <span>Savings Avail</span>
                  <strong>{fmtMoney(safeToPay.savingsAvailable)}</strong>
                </div>
                <div className="pf-stp-stat-row">
                  <span>Savings Buffer</span>
                  <strong>
                    {hasSavingsBuffer ? fmtMoney(safeToPay.savingsBufferTotal) : 'Not set'}
                  </strong>
                </div>
                {hasSavingsBuffer && (
                  <div className="pf-stp-stat-row">
                    <span>{safeToPay.savingsShortfall > 0 ? 'Shortfall' : 'Above Buffer'}</span>
                    <strong
                      className={safeToPay.savingsShortfall > 0 ? 'pf-danger-text' : 'pf-positive'}
                    >
                      {safeToPay.savingsShortfall > 0
                        ? `-${fmtMoney(safeToPay.savingsShortfall)}`
                        : `+${fmtMoney(safeToPay.savingsSurplus)}`}
                    </strong>
                  </div>
                )}
              </div>
            );
          })()}

          {safeToPay.creditCards.length > 0 && (
            <div>
              <div className="pf-stp-panel-heading">
                <CreditCard size={12} /> Credit Card Balances ({fmtMoney(safeToPay.totalCreditCardDebt)})
              </div>
              {safeToPay.creditCards.map((c) => (
                <div key={c.accountId} className="pf-stp-stat-row">
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {c.name}
                    {c.mask ? ` ••••${c.mask}` : ''}
                  </span>
                  <strong>{fmtMoney(c.balance)}</strong>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>}
    </section>
  );
};
