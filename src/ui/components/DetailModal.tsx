/**
 * Transaction & Bill Detail Modal.
 *
 * Renders an inspectable detail view whenever the user clicks any single
 * transaction (Overview Recent Activity, Transactions Ledger, or inside a
 * Bill's charge history) or any single recurring bill
 * (Bills tab).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Check,
  CreditCard,
  Filter,
  History,
  Landmark,
  MessageSquare,
  Pencil,
  Receipt,
  Repeat,
  Split,
  Tag,
  X,
} from 'lucide-react';
import type {
  DashboardPayload,
  FinanceTransaction,
  RecurringBill,
  RecurringCadence,
  RecurringRule,
} from '../../server/types.js';
import { QUOTED_NAMES_NOTE, quotedName } from '../../server/untrusted.js';
import { CadenceBadge, PriceTrendBadge } from './PriceTrendBadge.js';
import { CategoryCombobox } from './CategoryCombobox.js';
import { friendlyDate } from '../dates.js';

export type DetailTarget =
  | {
      kind: 'transaction';
      transaction: FinanceTransaction;
      backToSubscription?: RecurringBill;
      backToRule?: RecurringRule;
    }
  | {
      kind: 'subscription';
      bill: RecurringBill;
    }
  | {
      kind: 'rule';
      rule: RecurringRule;
    };

interface DetailModalProps {
  target: DetailTarget;
  data: DashboardPayload;
  canMessage: boolean;
  onSelectTarget: (next: DetailTarget | null) => void;
  onFilterTransactions: (opts: { accountId?: string; category?: string; search?: string }) => void;
  onManageSubscription: () => void;
  onSplitBill?: (bill: RecurringBill) => void;
  onSaveRuleNote: (rule: RecurringRule, note: string | null) => Promise<void>;
  onUpdateTransaction: (input: {
    transactionId: string;
    category: string;
    note: string | null;
    excludeFromSpending: boolean;
    applyToMerchant: boolean;
    tags?: string[];
    splits?: Array<{ category: string; amount: number; note?: string | null }>;
  }) => Promise<void>;
  onMarkTransactionRecurring?: (input: {
    transactionId: string;
    displayName: string;
    category: string;
    cadence: RecurringCadence;
    amount: number | null;
    note: string | null;
  }) => Promise<void>;
  onAskAi: (prompt: string) => void;
}

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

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

function fmtIsoDate(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : iso;
}

function fmtLongDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

// ---------------------------------------------------------------------------
// Detail Modal Component
// ---------------------------------------------------------------------------

export const DetailModal: React.FC<DetailModalProps> = ({
  target,
  data,
  canMessage,
  onSelectTarget,
  onFilterTransactions,
  onManageSubscription,
  onSplitBill,
  onSaveRuleNote,
  onUpdateTransaction,
  onMarkTransactionRecurring,
  onAskAi,
}) => {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  const activeTxnId = target.kind === 'transaction' ? target.transaction.transactionId : null;
  const activeTxnCat = target.kind === 'transaction' ? target.transaction.category : 'Other';
  const activeTxnNote = target.kind === 'transaction' ? (target.transaction.note ?? '') : '';
  const activeTxnExcluded =
    target.kind === 'transaction' ? Boolean(target.transaction.excludeFromSpending) : false;

  const [txnCategoryDraft, setTxnCategoryDraft] = useState(activeTxnCat);
  const [txnNoteDraft, setTxnNoteDraft] = useState(activeTxnNote);
  const [txnExcludeDraft, setTxnExcludeDraft] = useState(activeTxnExcluded);
  const [applyToMerchantDraft, setApplyToMerchantDraft] = useState(false);
  const [savingTxn, setSavingTxn] = useState(false);
  const [catMenuOpen, setCatMenuOpen] = useState(false);
  const [catQueryDirty, setCatQueryDirty] = useState(false);
  const catComboboxRef = useRef<HTMLDivElement | null>(null);

  const [txnTagsDraft, setTxnTagsDraft] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [txnSplitsDraft, setTxnSplitsDraft] = useState<Array<{ category: string; amount: string; note: string }>>([]);
  const [showSplits, setShowSplits] = useState(false);

  const [showMarkRecurring, setShowMarkRecurring] = useState(false);
  const [recNameDraft, setRecNameDraft] = useState('');
  const [recCategoryDraft, setRecCategoryDraft] = useState('Subscriptions');
  const [recCadenceDraft, setRecCadenceDraft] = useState<RecurringCadence>('monthly');
  const [recAmountDraft, setRecAmountDraft] = useState('');
  const [recNoteDraft, setRecNoteDraft] = useState('');
  const [savingRecurring, setSavingRecurring] = useState(false);

  const activeTxnTagsKey = target.kind === 'transaction' ? (target.transaction.tags ?? []).join(',') : '';
  const activeTxnSplitsKey =
    target.kind === 'transaction'
      ? (target.transaction.splits ?? []).map((s) => `${s.category}:${s.amount}:${s.note ?? ''}`).join('|')
      : '';

  // Sync draft only when switching to a different transaction (not when background sync refreshes `target`).
  useEffect(() => {
    setTxnCategoryDraft(activeTxnCat);
    setTxnNoteDraft(activeTxnNote);
    setTxnExcludeDraft(activeTxnExcluded);
    setApplyToMerchantDraft(false);
    setCatMenuOpen(false);
    setCatQueryDirty(false);
    if (target.kind === 'transaction') {
      setTxnTagsDraft(target.transaction.tags ?? []);
      setTagInput('');
      const existingSplits = target.transaction.splits ?? [];
      setTxnSplitsDraft(
        existingSplits.map((s) => ({
          category: s.category,
          amount: String(s.amount),
          note: s.note ?? '',
        })),
      );
      setShowSplits(existingSplits.length > 0);
      setShowMarkRecurring(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTxnId]);

  // Close the category combobox menu on outside mousedown.
  useEffect(() => {
    if (!catMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (catComboboxRef.current && !catComboboxRef.current.contains(e.target as Node)) {
        setCatMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [catMenuOpen]);

  const activeRuleKey = target.kind === 'rule' ? target.rule.merchantKey : null;
  const activeRuleNote = target.kind === 'rule' ? (target.rule.note ?? '') : '';

  // Sync draft only when switching to a different rule (not when background sync refreshes `target`).
  useEffect(() => {
    setNoteDraft(activeRuleNote);
    setEditingNote(false);
    setNoteError(null);
  }, [target.kind, activeRuleKey]);

  // Move focus into the modal on mount and restore prior focus on unmount.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    modalRef.current?.focus();
    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, []);

  // Escape cancels nested UI first then closes the modal; Tab stays trapped inside the dialog.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        const container = modalRef.current;
        if (!container) return;
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusable.length === 0) {
          e.preventDefault();
          container.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === container || !container.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !container.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (catMenuOpen) {
        e.preventDefault();
        setCatMenuOpen(false);
        return;
      }
      if (editingNote) {
        e.preventDefault();
        setEditingNote(false);
        setNoteDraft(activeRuleNote);
        setNoteError(null);
        return;
      }
      onSelectTarget(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeRuleNote, catMenuOpen, editingNote, onSelectTarget]);

  // Precompute related history for whichever entity is open.
  const txnContext = useMemo(() => {
    if (target.kind !== 'transaction') return null;
    const txn = target.transaction;
    const normKey = txn.merchantName.trim().toLowerCase();
    const knownAccounts = data.allAccounts ?? data.accounts;
    const account = knownAccounts.find((a) => a.accountId === txn.accountId) ?? null;
    const recentSame = data.recentTransactions.filter(
      (t) => t.merchantName.trim().toLowerCase() === normKey,
    );
    // Include `txn` itself if it came from an older paginated page beyond the 500-row window.
    const sameMerchant = recentSame.some((t) => t.transactionId === txn.transactionId)
      ? recentSame
      : [txn, ...recentSame];
    const totalAmount = sameMerchant.reduce((sum, t) => sum + t.amount, 0);
    const matchedBill =
      data.recurringBills.find((b) => b.transactionIds?.includes(txn.transactionId)) ??
      data.recurringBills.find((b) => {
        const baseKey = b.merchantKey.split('::')[0];
        const keyMatches =
          b.merchantKey === normKey ||
          baseKey === normKey ||
          b.originalMerchantName.trim().toLowerCase() === normKey ||
          b.merchantName.trim().toLowerCase() === normKey ||
          (b.paymentMerchantKey != null && b.paymentMerchantKey === normKey);
        if (!keyMatches) return false;
        // For multi-plan bills (e.g., youtube tv::55 vs youtube tv::35), match the per-charge
        // price tier rather than monthly average (which differs for weekly/biweekly/annual plans).
        if (b.merchantKey.includes('::') && b.paymentMerchantKey !== normKey) {
          const tierPart = Number(b.merchantKey.split('::')[1]);
          const perChargeTarget =
            Number.isFinite(tierPart) && tierPart > 0 ? tierPart : b.latestAmount;
          const tol = Math.max(2, perChargeTarget * 0.2);
          return Math.abs(Math.abs(txn.amount) - perChargeTarget) <= tol;
        }
        return true;
      }) ?? null;

    return { account, sameMerchant, totalAmount, matchedBill };
  }, [data.accounts, data.allAccounts, data.recentTransactions, data.recurringBills, target]);

  const subContext = useMemo(() => {
    if (target.kind !== 'subscription') return null;
    const bill = target.bill;
    if (bill.transactionIds && bill.transactionIds.length > 0) {
      const idSet = new Set(bill.transactionIds);
      const exactTxns = data.recentTransactions.filter((t) => idSet.has(t.transactionId));
      const paymentTxns = bill.paymentMerchantKey
        ? data.recentTransactions.filter(
            (t) => t.merchantName.trim().toLowerCase() === bill.paymentMerchantKey,
          )
        : [];
      const totalSpent = exactTxns.reduce(
        (sum, t) => sum + (t.amount < 0 ? Math.abs(t.amount) : -t.amount),
        0,
      );
      return { matchingTxns: exactTxns, paymentTxns, totalSpent };
    }
    const baseMerchantKey = bill.merchantKey.split('::')[0];
    const isTieredPlan = bill.merchantKey.includes('::');
    const vendorKeys = new Set(
      [baseMerchantKey, bill.merchantKey, bill.originalMerchantName, bill.merchantName]
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean),
    );
    const vendorTxns = data.recentTransactions.filter((t) => {
      if (!vendorKeys.has(t.merchantName.trim().toLowerCase())) return false;
      // Prefer charges on the resolved card account when multiple accounts share a merchant.
      if (bill.accountId && bill.paidFromAccountName && t.accountId !== bill.accountId) {
        return false;
      }
      // For multi-plan bills (e.g., YouTube TV $54.99 vs $35.25, or Apple tiers),
      // scope charge history to the matching per-charge price tier.
      if (isTieredPlan) {
        if (t.amount >= 0) return false;
        const tierPart = Number(bill.merchantKey.split('::')[1]);
        const perChargeTarget =
          Number.isFinite(tierPart) && tierPart > 0 ? tierPart : bill.latestAmount;
        const tol = Math.max(2, perChargeTarget * 0.2);
        return Math.abs(Math.abs(t.amount) - perChargeTarget) <= tol;
      }
      return true;
    });
    const paymentTxns = bill.paymentMerchantKey
      ? data.recentTransactions.filter(
          (t) => t.merchantName.trim().toLowerCase() === bill.paymentMerchantKey,
        )
      : [];

    // Show actual product charges on the card first; fall back to linked autopay rows if none loaded.
    const matchingTxns = vendorTxns.length > 0 ? vendorTxns : paymentTxns;
    const totalSpent = matchingTxns.reduce(
      (sum, t) => sum + (t.amount < 0 ? Math.abs(t.amount) : -t.amount),
      0,
    );
    return { matchingTxns, paymentTxns: vendorTxns.length > 0 ? paymentTxns : [], totalSpent };
  }, [data.recentTransactions, target]);

  const ruleContext = useMemo(() => {
    if (target.kind !== 'rule') return null;
    const rule = target.rule;
    if (rule.action === 'combined') {
      const matchedBill = data.recurringBills.find((b) => b.merchantKey === rule.merchantKey);
      if (matchedBill?.transactionIds && matchedBill.transactionIds.length > 0) {
        const idSet = new Set(matchedBill.transactionIds);
        const matchingTxns = data.recentTransactions
          .filter((t) => idSet.has(t.transactionId))
          .sort((a, b) => b.date.localeCompare(a.date));
        const totalNet = matchingTxns.reduce((sum, t) => sum + t.amount, 0);
        return { matchingTxns, totalNet };
      }
    }
    const parts = rule.merchantKey.split('::');
    const baseKey = parts[0].trim().toLowerCase();
    const tierAmount = parts.length > 1 && Number.isFinite(Number(parts[1])) ? Number(parts[1]) : null;

    const keys = new Set(
      [baseKey, rule.merchantKey, rule.displayName ?? '']
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean),
    );
    const matchingTxns = data.recentTransactions.filter((t) => {
      const norm = t.merchantName.trim().toLowerCase();
      if (!keys.has(norm)) return false;
      if (tierAmount !== null) {
        if (t.amount >= 0) return false;
        const tol = Math.max(2, tierAmount * 0.2);
        return Math.abs(Math.abs(t.amount) - tierAmount) <= tol;
      }
      return true;
    });
    const totalNet = matchingTxns.reduce((sum, t) => sum + t.amount, 0);
    return { baseKey, matchingTxns, totalNet };
  }, [data.recentTransactions, target]);

  return (
    <div
      className="pf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={
        target.kind === 'transaction'
          ? 'Transaction Details'
          : target.kind === 'subscription'
            ? 'Bill Details'
            : 'Saved Decision Details'
      }
      onClick={(e) => {
        if (e.target === e.currentTarget) onSelectTarget(null);
      }}
    >
      <div className="pf-modal" ref={modalRef} tabIndex={-1}>
        {/* =============================================================== */}
        {/* TRANSACTION DETAIL VIEW                                         */}
        {/* =============================================================== */}
        {target.kind === 'transaction' && txnContext && (() => {
          const txn = target.transaction;
          const isInflow = txn.amount > 0;
          const expenseCents = Math.round(Math.abs(txn.amount) * 100);
          const splits = showSplits ? txnSplitsDraft.map(split => ({
            category: split.category.trim(),
            amount: Number(split.amount),
            note: split.note.trim() || null,
          })) : [];
          const invalidSplit = splits.some(({ category, amount }) => {
            const cents = Math.round(amount * 100);
            return !category || !Number.isSafeInteger(cents) || cents < 1 || cents / 100 !== amount;
          });
          const allocatedCents = splits.reduce((sum, split) => sum + Math.round(split.amount * 100), 0);
          const overAllocated = allocatedCents > expenseCents;
          return (
            <>
              <div className="pf-modal-header">
                <div style={{ minWidth: 0 }}>
                  {target.backToSubscription && (
                    <button
                      className="pf-btn pf-btn-sm"
                      style={{ marginBottom: 8 }}
                      onClick={() =>
                        onSelectTarget({ kind: 'subscription', bill: target.backToSubscription! })
                      }
                    >
                      <ArrowLeft size={12} /> Back to {target.backToSubscription.merchantName}
                    </button>
                  )}
                  {target.backToRule && (
                    <button
                      className="pf-btn pf-btn-sm"
                      style={{ marginBottom: 8 }}
                      onClick={() =>
                        onSelectTarget({ kind: 'rule', rule: target.backToRule! })
                      }
                    >
                      <ArrowLeft size={12} /> Back to{' '}
                      {target.backToRule.displayName || target.backToRule.merchantKey}
                    </button>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <Receipt size={16} style={{ color: 'var(--pf-accent)', flexShrink: 0 }} />
                    <h2 className="pf-modal-title">{txn.merchantName}</h2>
                    <span className={`pf-badge ${txn.pending ? 'pf-badge-demo' : 'pf-badge-live'}`}>
                      {txn.pending ? 'Pending' : 'Posted'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--pf-text-muted)', marginTop: 3 }}>
                    {fmtLongDate(txn.date)}
                  </div>
                </div>
                <button
                  className="pf-btn pf-btn-sm"
                  onClick={() => onSelectTarget(null)}
                  aria-label="Close details"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="pf-modal-body">
                {/* Amount Banner */}
                <div className="pf-detail-hero">
                  <div>
                    <div className="pf-detail-label">Amount</div>
                    <div
                      className={`pf-detail-amount ${isInflow ? 'pf-positive' : 'pf-negative'}`}
                    >
                      {fmtMoney(txn.amount, true)}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="pf-detail-label">Category</div>
                    <button
                      className="pf-badge pf-badge-neutral"
                      style={{ cursor: 'pointer', marginTop: 4 }}
                      onClick={() => {
                        onSelectTarget(null);
                        onFilterTransactions({ category: txn.category });
                      }}
                      title={`Filter all ${txn.category} transactions`}
                    >
                      <Tag size={10} /> {txn.category}
                    </button>
                  </div>
                </div>

                {/* Metadata Grid */}
                <div className="pf-detail-grid">
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">
                      <Landmark size={11} /> Account
                    </div>
                    <div className="pf-detail-value">
                      {txn.institutionName} — {txn.accountName}
                      {txn.accountMask ? ` (••••${txn.accountMask})` : ''}
                    </div>
                  </div>

                  <div className="pf-detail-item">
                    <div className="pf-detail-label">
                      <Calendar size={11} /> Transaction Date
                    </div>
                    <div className="pf-detail-value">{friendlyDate(txn.date)}</div>
                  </div>

                  <div className="pf-detail-item">
                    <div className="pf-detail-label">
                      <CreditCard size={11} /> Account Type
                    </div>
                    <div className="pf-detail-value" style={{ textTransform: 'capitalize' }}>
                      {txnContext.account
                        ? `${txnContext.account.type} · ${txnContext.account.subtype}`
                        : 'Connected Account'}
                    </div>
                  </div>

                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Payment Channel</div>
                    <div className="pf-detail-value" style={{ textTransform: 'capitalize' }}>
                      {txn.paymentChannel || 'other'}
                    </div>
                  </div>
                </div>

                {/* Inline Category, Note & Exclusion Editor */}
                <div className="pf-detail-section" style={{ paddingTop: 10 }}>
                  <div className="pf-detail-section-title">Categorization &amp; Notes</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: 8, marginTop: 6 }}>
                    <div>
                      <div className="pf-detail-label" style={{ marginBottom: 4 }}>Category</div>
                      {(() => {
                        const baseOptions =
                          data.availableCategories && data.availableCategories.length > 0
                            ? data.availableCategories
                            : [
                                ...new Set([
                                  ...(data.allCategories ?? []),
                                  txn.category,
                                ]),
                              ].sort((a, b) => a.localeCompare(b));
                        const options = baseOptions.includes(txn.category)
                          ? baseOptions
                          : [...baseOptions, txn.category].sort((a, b) => a.localeCompare(b));
                        const colorMap = new Map(
                          (data.managedCategories ?? []).map((c) => [c.name, c.color]),
                        );
                        const trimmed = txnCategoryDraft.trim();
                        const query = catQueryDirty ? trimmed.toLowerCase() : '';
                        const filtered = query
                          ? options.filter((c) => c.toLowerCase().includes(query))
                          : options;
                        const exactMatch =
                          trimmed.length > 0 &&
                          options.some((c) => c.toLowerCase() === trimmed.toLowerCase());

                        return (
                          <div className="pf-combobox" ref={catComboboxRef}>
                            <input
                              className="pf-input"
                              type="text"
                              placeholder="Type or pick a category..."
                              maxLength={60}
                              value={txnCategoryDraft}
                              onFocus={() => {
                                setCatMenuOpen(true);
                                setCatQueryDirty(false);
                              }}
                              onClick={() => {
                                setCatMenuOpen(true);
                                setCatQueryDirty(false);
                              }}
                              onChange={(e) => {
                                setTxnCategoryDraft(e.target.value);
                                setCatQueryDirty(true);
                                setCatMenuOpen(true);
                              }}
                            />
                            {catMenuOpen && (
                              <div className="pf-combobox-menu" role="listbox">
                                {filtered.map((c) => (
                                  <button
                                    key={c}
                                    type="button"
                                    className={`pf-combobox-item ${
                                      c.toLowerCase() === trimmed.toLowerCase() ? 'active' : ''
                                    }`}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      setTxnCategoryDraft(c);
                                      setCatMenuOpen(false);
                                      setCatQueryDirty(false);
                                    }}
                                  >
                                    <span
                                      className="pf-cat-dot"
                                      style={{ background: colorMap.get(c) ?? '#6b7280' }}
                                    />
                                    <span>{c}</span>
                                  </button>
                                ))}
                                {trimmed && !exactMatch && (
                                  <button
                                    type="button"
                                    className="pf-combobox-item pf-combobox-create"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      setTxnCategoryDraft(trimmed);
                                      setCatMenuOpen(false);
                                      setCatQueryDirty(false);
                                    }}
                                  >
                                    + Use custom category &ldquo;{trimmed}&rdquo;
                                  </button>
                                )}
                                {filtered.length === 0 && !trimmed && (
                                  <div className="pf-combobox-empty">No categories available</div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                    <div>
                      <div className="pf-detail-label" style={{ marginBottom: 4 }}>Note</div>
                      <input
                        className="pf-input"
                        type="text"
                        placeholder="Optional note..."
                        value={txnNoteDraft}
                        onChange={(e) => setTxnNoteDraft(e.target.value)}
                      />
                    </div>
                  </div>
                  {/* Tags Editor */}
                  <div style={{ marginTop: 10 }}>
                    <div className="pf-detail-label" style={{ marginBottom: 4 }}>Tags</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      {txnTagsDraft.map((tag) => (
                        <span key={tag} className="pf-tag-pill">
                          #{tag}
                          <button
                            type="button"
                            title={`Remove #${tag}`}
                            onClick={() => setTxnTagsDraft((prev) => prev.filter((t) => t !== tag))}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <input
                        className="pf-input"
                        style={{ width: 150, padding: '3px 8px', fontSize: 12 }}
                        type="text"
                        placeholder="Add tag (Enter)..."
                        value={tagInput}
                        onChange={(e) => setTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ',') {
                            e.preventDefault();
                            const clean = tagInput.trim().toLowerCase().replace(/^#+/, '').replace(/,/g, '');
                            if (clean && !txnTagsDraft.includes(clean) && txnTagsDraft.length < 12) {
                              setTxnTagsDraft((prev) => [...prev, clean]);
                            }
                            setTagInput('');
                          }
                        }}
                      />
                    </div>
                  </div>

                  {/* Split Transaction Editor */}
                  {txn.amount < 0 && (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                        <div className="pf-detail-label">Split Across Categories</div>
                        <button
                          type="button"
                          className="pf-btn pf-btn-sm"
                          onClick={() => {
                            if (!showSplits) {
                              setShowSplits(true);
                              if (txnSplitsDraft.length === 0) {
                                const first = Math.ceil(expenseCents / 2);
                                const remaining = expenseCents - first;
                                const draft = [
                                  { category: txnCategoryDraft || 'Other', amount: (first / 100).toFixed(2), note: '' },
                                ];
                                if (remaining > 0) {
                                  draft.push({ category: 'Other', amount: (remaining / 100).toFixed(2), note: '' });
                                }
                                setTxnSplitsDraft(draft);
                              }
                            } else {
                              setShowSplits(false);
                              setTxnSplitsDraft([]);
                            }
                          }}
                        >
                          {showSplits ? 'Clear Splits' : 'Split Transaction'}
                        </button>
                      </div>
                      {showSplits && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {txnSplitsDraft.map((sp, idx) => (
                            <div key={idx} className="pf-split-row">
                              <CategoryCombobox
                                value={sp.category}
                                onChange={(next) =>
                                  setTxnSplitsDraft((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, category: next } : row)),
                                  )
                                }
                                options={data.availableCategories ?? data.allCategories ?? []}
                                managedCategories={data.managedCategories}
                                placeholder="Category..."
                              />
                              <input
                                className="pf-input"
                                type="number"
                                step="0.01"
                                min="0.01"
                                placeholder="Amount"
                                value={sp.amount}
                                onChange={(e) =>
                                  setTxnSplitsDraft((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, amount: e.target.value } : row)),
                                  )
                                }
                              />
                              <input
                                className="pf-input"
                                type="text"
                                placeholder="Note (optional)"
                                value={sp.note}
                                onChange={(e) =>
                                  setTxnSplitsDraft((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, note: e.target.value } : row)),
                                  )
                                }
                              />
                              <button
                                type="button"
                                className="pf-btn pf-btn-sm"
                                onClick={() =>
                                  setTxnSplitsDraft((prev) => prev.filter((_, i) => i !== idx))
                                }
                              >
                                ×
                              </button>
                            </div>
                          ))}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: 'var(--pf-text-muted)' }}>
                            <button
                              type="button"
                              className="pf-btn pf-btn-sm"
                              onClick={() =>
                                setTxnSplitsDraft((prev) => [
                                  ...prev,
                                  { category: 'Other', amount: '', note: '' },
                                ])
                              }
                            >
                              + Add Split
                            </button>
                            {invalidSplit ? (
                              <span className="pf-danger-text">Each split needs a category and a positive amount in whole cents.</span>
                            ) : (
                              <span className={overAllocated ? 'pf-danger-text' : undefined}>
                                Allocated: {fmtMoney(allocatedCents / 100)} / {fmtMoney(expenseCents / 100)} (Remaining:{' '}
                                {fmtMoney((expenseCents - allocatedCents) / 100)})
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', marginTop: 8, fontSize: 12 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={txnExcludeDraft}
                        onChange={(e) => setTxnExcludeDraft(e.target.checked)}
                      />
                      Exclude from spending
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={applyToMerchantDraft}
                        onChange={(e) => setApplyToMerchantDraft(e.target.checked)}
                      />
                      Always apply to &ldquo;{txn.merchantName}&rdquo;
                    </label>
                    <button
                      className="pf-btn pf-btn-sm pf-btn-primary"
                      style={{ marginLeft: 'auto' }}
                      disabled={savingTxn || !txnCategoryDraft.trim() || invalidSplit || overAllocated}
                      onClick={async () => {
                        const cleanCategory = txnCategoryDraft.trim();
                        if (!cleanCategory || invalidSplit || overAllocated) return;
                        const pendingTag = tagInput.trim().toLowerCase().replace(/^#+/, '').replace(/,/g, '');
                        const finalTags =
                          pendingTag && !txnTagsDraft.includes(pendingTag)
                            ? [...txnTagsDraft, pendingTag]
                            : txnTagsDraft;
                        setSavingTxn(true);
                        try {
                          await onUpdateTransaction({
                            transactionId: txn.transactionId,
                            category: cleanCategory,
                            note: txnNoteDraft.trim() || null,
                            excludeFromSpending: txnExcludeDraft,
                            applyToMerchant: applyToMerchantDraft,
                            tags: finalTags,
                            splits,
                          });
                        } finally {
                          setSavingTxn(false);
                        }
                      }}
                    >
                      <Check size={12} /> {savingTxn ? 'Saving...' : 'Save Changes'}
                    </button>
                  </div>
                </div>

                {/* Raw Bank Description & ID */}
                <div className="pf-detail-box">
                  <div className="pf-detail-label">Raw Bank / Statement Description</div>
                  <div className="pf-mono" style={{ marginTop: 4 }}>
                    {txn.name}
                  </div>
                  <div
                    style={{
                      marginTop: 8,
                      fontSize: 11,
                      color: 'var(--pf-text-subtle)',
                      wordBreak: 'break-all',
                    }}
                  >
                    ID: <code>{txn.transactionId}</code>
                  </div>
                </div>

                {/* Matched Recurring Subscription Link */}
                {txnContext.matchedBill ? (
                  <div
                    className="pf-banner pf-banner-info"
                    style={{ marginBottom: 0, alignItems: 'center' }}
                  >
                    <div>
                      <strong>Recurring Charge Detected:</strong>{' '}
                      {txnContext.matchedBill.merchantName} (~
                      {fmtMoney(
                        txnContext.matchedBill.expectedAmount ??
                          txnContext.matchedBill.latestAmount,
                      )}{' '}
                      {txnContext.matchedBill.cadence} · ~
                      {fmtMoney(txnContext.matchedBill.estimatedMonthly)}/mo)
                    </div>
                    <button
                      className="pf-btn pf-btn-sm"
                      onClick={() =>
                        onSelectTarget({
                          kind: 'subscription',
                          bill: txnContext.matchedBill!,
                        })
                      }
                    >
                      <Repeat size={12} /> View Bill
                    </button>
                  </div>
                ) : (
                  txn.amount < 0 &&
                  onMarkTransactionRecurring && (
                    <div className="pf-detail-box" style={{ marginBottom: 0 }}>
                      {!showMarkRecurring ? (
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
                            Not tracked as a recurring bill yet.
                          </span>
                          <button
                            type="button"
                            className="pf-btn pf-btn-sm"
                            onClick={() => {
                              setRecNameDraft(txn.merchantName);
                              setRecCategoryDraft(txnCategoryDraft || txn.category || 'Subscriptions');
                              setRecCadenceDraft('monthly');
                              setRecAmountDraft(Math.abs(txn.amount).toFixed(2));
                              setRecNoteDraft('');
                              setShowMarkRecurring(true);
                            }}
                          >
                            <Repeat size={12} /> Mark as Recurring Bill
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div className="pf-detail-section-title">Mark as Recurring Bill</div>
                          <div className="pf-form-grid">
                            <div className="pf-field">
                              <label>Bill Name</label>
                              <input
                                className="pf-input"
                                value={recNameDraft}
                                onChange={(e) => setRecNameDraft(e.target.value)}
                              />
                            </div>
                            <div className="pf-field">
                              <label>Category</label>
                              <CategoryCombobox
                                value={recCategoryDraft}
                                onChange={setRecCategoryDraft}
                                options={
                                  data.availableCategories ?? data.allCategories ?? []
                                }
                                managedCategories={data.managedCategories}
                              />
                            </div>
                            <div className="pf-field">
                              <label>Frequency</label>
                              <select
                                className="pf-select"
                                value={recCadenceDraft}
                                onChange={(e) =>
                                  setRecCadenceDraft(e.target.value as RecurringCadence)
                                }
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
                                value={recAmountDraft}
                                onChange={(e) => setRecAmountDraft(e.target.value)}
                              />
                            </div>
                            <div className="pf-field" style={{ gridColumn: '1 / -1' }}>
                              <label>Note (Optional)</label>
                              <input
                                className="pf-input"
                                placeholder="e.g., Annual plan, auto-drafted"
                                value={recNoteDraft}
                                onChange={(e) => setRecNoteDraft(e.target.value)}
                              />
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              className="pf-btn pf-btn-sm pf-btn-primary"
                              disabled={savingRecurring || !recCategoryDraft.trim()}
                              onClick={async () => {
                                const parsedAmt = Number(recAmountDraft);
                                const amount =
                                  Number.isFinite(parsedAmt) && parsedAmt > 0 ? parsedAmt : null;
                                setSavingRecurring(true);
                                try {
                                  await onMarkTransactionRecurring({
                                    transactionId: txn.transactionId,
                                    displayName: recNameDraft.trim() || txn.merchantName,
                                    category: recCategoryDraft.trim(),
                                    cadence: recCadenceDraft,
                                    amount,
                                    note: recNoteDraft.trim() || null,
                                  });
                                  setShowMarkRecurring(false);
                                } finally {
                                  setSavingRecurring(false);
                                }
                              }}
                            >
                              <Check size={12} />{' '}
                              {savingRecurring ? 'Saving...' : 'Save Recurring Bill'}
                            </button>
                            <button
                              type="button"
                              className="pf-btn pf-btn-sm"
                              disabled={savingRecurring}
                              onClick={() => setShowMarkRecurring(false)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                )}

                {/* Related Merchant History */}
                {txnContext.sameMerchant.length > 1 && (
                  <div>
                    <div className="pf-detail-section-header">
                      <span>
                        Recent History with {txn.merchantName} ({txnContext.sameMerchant.length}{' '}
                        {txnContext.sameMerchant.length === 1 ? 'txn' : 'txns'})
                      </span>
                      <span className="pf-amount">
                        Net {fmtMoney(txnContext.totalAmount, true)}
                      </span>
                    </div>
                    <div className="pf-detail-list">
                      {txnContext.sameMerchant.slice(0, 8).map((other) => {
                        const isCurrent = other.transactionId === txn.transactionId;
                        return (
                          <div
                            key={other.transactionId}
                            className={`pf-detail-list-row ${isCurrent ? 'active' : ''}`}
                            onClick={() =>
                              !isCurrent &&
                              onSelectTarget({
                                kind: 'transaction',
                                transaction: other,
                                backToSubscription: target.backToSubscription,
                                backToRule: target.backToRule,
                              })
                            }
                          >
                            <div>
                              <span style={{ fontWeight: isCurrent ? 700 : 500 }}>
                                {friendlyDate(other.date)}
                              </span>
                              <span style={{ color: 'var(--pf-text-subtle)', marginLeft: 8 }}>
                                {other.accountName}
                                {other.pending ? ' · Pending' : ''}
                                {isCurrent ? ' · Viewing' : ''}
                              </span>
                            </div>
                            <span
                              className={`pf-amount ${other.amount > 0 ? 'pf-positive' : 'pf-negative'}`}
                            >
                              {fmtMoney(other.amount, true)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div className="pf-modal-footer">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      onSelectTarget(null);
                      onFilterTransactions({ search: txn.merchantName });
                    }}
                  >
                    <Filter size={12} /> Filter Merchant
                  </button>
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      onSelectTarget(null);
                      onFilterTransactions({ accountId: txn.accountId });
                    }}
                  >
                    <Landmark size={12} /> Filter Account
                  </button>
                  {canMessage && (
                    <button
                      className="pf-btn pf-btn-sm"
                      onClick={() => {
                        onSelectTarget(null);
                        onAskAi(
                          `Look up details and spending history for my ${txn.date} transaction at ${quotedName(txn.merchantName)} (${fmtMoney(txn.amount, true)}, category ${quotedName(txn.category)}, account ${quotedName(`${txn.institutionName} — ${txn.accountName}`, 128)}). ${QUOTED_NAMES_NOTE}`,
                        );
                      }}
                    >
                      <MessageSquare size={12} /> Ask AI
                    </button>
                  )}
                </div>
                <button className="pf-btn pf-btn-sm pf-btn-primary" onClick={() => onSelectTarget(null)}>
                  Close
                </button>
              </div>
            </>
          );
        })()}

        {/* =============================================================== */}
        {/* SUBSCRIPTION DETAIL VIEW                                        */}
        {/* =============================================================== */}
        {target.kind === 'subscription' && subContext && (() => {
          const bill = target.bill;
          return (
            <>
              <div className="pf-modal-header">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <Repeat size={16} style={{ color: 'var(--pf-indigo)', flexShrink: 0 }} />
                    <h2 className="pf-modal-title">{bill.merchantName}</h2>
                    <span className="pf-badge pf-badge-neutral">{bill.category}</span>
                    <CadenceBadge cadence={bill.cadence} />
                    {bill.isInactive && (
                      <span className="pf-badge pf-badge-demo">Inactive</span>
                    )}
                    <PriceTrendBadge bill={bill} />
                    {bill.ruleAction === 'corrected' && (
                      <span className="pf-badge pf-badge-live">Edited</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--pf-text-muted)',
                      marginTop: 3,
                      textTransform: 'capitalize',
                    }}
                  >
                    {bill.cadence} recurring charge · {bill.accountName}
                  </div>
                </div>
                <button
                  className="pf-btn pf-btn-sm"
                  onClick={() => onSelectTarget(null)}
                  aria-label="Close details"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="pf-modal-body">
                {/* Summary KPI Strip */}
                {bill.cadence === 'annual' ? (
                  <div className="pf-detail-kpis">
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Annual Charge</div>
                      <div className="pf-detail-kpi-val">
                        {fmtMoney(bill.expectedAmount ?? bill.latestAmount)}
                      </div>
                    </div>
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Billing Cycle</div>
                      <div className="pf-detail-kpi-val">Once per year</div>
                    </div>
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Monthly Equivalent</div>
                      <div className="pf-detail-kpi-val">{fmtMoney(bill.estimatedMonthly)}/mo</div>
                    </div>
                  </div>
                ) : (
                  <div className="pf-detail-kpis">
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Monthly Avg</div>
                      <div className="pf-detail-kpi-val">
                        {bill.occurrences > 0 ? fmtMoney(bill.averageAmount) : '—'}
                      </div>
                    </div>
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Monthly Est.</div>
                      <div className="pf-detail-kpi-val">{fmtMoney(bill.estimatedMonthly)}</div>
                    </div>
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Est. Annual</div>
                      <div className="pf-detail-kpi-val">{fmtMoney(bill.estimatedMonthly * 12)}</div>
                    </div>
                  </div>
                )}

                {/* Metadata Grid */}
                <div className="pf-detail-grid">
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Last Charged</div>
                    <div className="pf-detail-value">
                      {fmtLongDate(bill.lastDate)}
                      {bill.daysSinceLast > 0 ? ` (${bill.daysSinceLast}d ago)` : ''}
                    </div>
                  </div>
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Next Expected</div>
                    <div className="pf-detail-value">{fmtLongDate(bill.nextExpectedDate)}</div>
                  </div>
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Occurrences Detected</div>
                    <div className="pf-detail-value">{bill.occurrences} charge(s)</div>
                  </div>
                  {bill.previousAmount !== null && (
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">Latest vs. Previous</div>
                      <div className="pf-detail-value">
                        {fmtMoney(bill.latestAmount)} vs. {fmtMoney(bill.previousAmount)}
                      </div>
                    </div>
                  )}
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">
                      <CreditCard size={11} /> Charged To
                    </div>
                    <div className="pf-detail-value">{bill.accountName}</div>
                  </div>
                  {bill.paidFromAccountName && (
                    <div className="pf-detail-item">
                      <div className="pf-detail-label">
                        <Landmark size={11} /> Autopaid From
                      </div>
                      <div className="pf-detail-value">{bill.paidFromAccountName}</div>
                    </div>
                  )}
                </div>

                {(bill.note || bill.originalMerchantName !== bill.merchantName) && (
                  <div className="pf-detail-box">
                    {bill.originalMerchantName !== bill.merchantName && (
                      <div style={{ fontSize: 12, marginBottom: bill.note ? 6 : 0 }}>
                        <span className="pf-detail-label">Original Bank Merchant: </span>
                        <strong>{bill.originalMerchantName}</strong>
                      </div>
                    )}
                    {bill.note && (
                      <div style={{ fontSize: 12 }}>
                        <span className="pf-detail-label">Note: </span>
                        {bill.note}
                      </div>
                    )}
                  </div>
                )}

                {/* Underlying Individual Charges */}
                <div>
                  <div className="pf-detail-section-header">
                    <span>
                      Charge History ({subContext.matchingTxns.length} loaded)
                    </span>
                    {subContext.matchingTxns.length > 0 && (
                      <span className="pf-amount">
                        Total {fmtMoney(subContext.totalSpent)}
                      </span>
                    )}
                  </div>

                  {subContext.matchingTxns.length === 0 ? (
                    <div className="pf-detail-box" style={{ color: 'var(--pf-text-muted)', fontSize: 12 }}>
                      No matching transactions in the recently loaded window for key{' '}
                      <code>{bill.merchantKey}</code>.
                    </div>
                  ) : (
                    <div className="pf-detail-list">
                      {subContext.matchingTxns.map((txn) => (
                        <div
                          key={txn.transactionId}
                          className="pf-detail-list-row"
                          onClick={() =>
                            onSelectTarget({
                              kind: 'transaction',
                              transaction: txn,
                              backToSubscription: bill,
                            })
                          }
                          title="Click to inspect this transaction"
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600 }}>
                              {friendlyDate(txn.date)}
                              {txn.pending && (
                                <span
                                  className="pf-badge pf-badge-demo"
                                  style={{ marginLeft: 6, fontSize: 10 }}
                                >
                                  Pending
                                </span>
                              )}
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                color: 'var(--pf-text-subtle)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {txn.name} · {txn.institutionName}
                            </div>
                          </div>
                          <span
                            className={`pf-amount ${txn.amount > 0 ? 'pf-positive' : 'pf-negative'}`}
                            style={{ flexShrink: 0 }}
                          >
                            {fmtMoney(txn.amount, true)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {subContext.paymentTxns.length > 0 && (
                  <div>
                    <div className="pf-detail-section-header">
                      <span>
                        Linked Card Payments ({subContext.paymentTxns.length})
                      </span>
                    </div>
                    <div className="pf-detail-list">
                      {subContext.paymentTxns.map((txn) => (
                        <div
                          key={txn.transactionId}
                          className="pf-detail-list-row"
                          onClick={() =>
                            onSelectTarget({
                              kind: 'transaction',
                              transaction: txn,
                              backToSubscription: bill,
                            })
                          }
                          title="Click to inspect this card payment"
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600 }}>{friendlyDate(txn.date)}</div>
                            <div
                              style={{
                                fontSize: 11,
                                color: 'var(--pf-text-subtle)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {txn.merchantName} · {txn.accountName}
                            </div>
                          </div>
                          <span
                            className={`pf-amount ${txn.amount > 0 ? 'pf-positive' : 'pf-negative'}`}
                            style={{ flexShrink: 0 }}
                          >
                            {fmtMoney(txn.amount, true)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="pf-modal-footer">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      onSelectTarget(null);
                      onManageSubscription();
                    }}
                  >
                    <Repeat size={12} /> Manage in Bills
                  </button>
                  {bill.canSplit && !bill.isManual && onSplitBill && (
                    <button
                      className="pf-btn pf-btn-sm"
                      onClick={() => {
                        onSelectTarget(null);
                        onSplitBill(bill);
                      }}
                    >
                      <Split size={12} /> Split Bill
                    </button>
                  )}
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      onSelectTarget(null);
                      onFilterTransactions({ search: bill.originalMerchantName });
                    }}
                  >
                    <Filter size={12} /> View in Ledger
                  </button>
                  {canMessage && (
                    <button
                      className="pf-btn pf-btn-sm"
                      onClick={() => {
                        onSelectTarget(null);
                        onAskAi(
                          `Review my recurring ${quotedName(bill.merchantName)} subscription (~${fmtMoney(bill.expectedAmount ?? bill.latestAmount)} ${bill.cadence}, ~${fmtMoney(bill.estimatedMonthly)}/mo) and check if its price has changed over time. ${QUOTED_NAMES_NOTE}`,
                        );
                      }}
                    >
                      <MessageSquare size={12} /> Ask AI
                    </button>
                  )}
                </div>
                <button className="pf-btn pf-btn-sm pf-btn-primary" onClick={() => onSelectTarget(null)}>
                  Close
                </button>
              </div>
            </>
          );
        })()}

        {/* =============================================================== */}
        {/* REMOVED / SAVED RULE DETAIL VIEW                                */}
        {/* =============================================================== */}
        {target.kind === 'rule' && ruleContext && (() => {
          const rule = target.rule;
          const label = rule.displayName || rule.merchantKey;
          const isDismissed = rule.action === 'dismissed';
          const isSplit = rule.action === 'split';
          const isCombined = rule.action === 'combined';

          const handleSaveNote = async () => {
            setSavingNote(true);
            setNoteError(null);
            try {
              const cleaned = noteDraft.trim() || null;
              await onSaveRuleNote(rule, cleaned);
              setEditingNote(false);
            } catch (err) {
              setNoteError((err as Error).message || 'Failed to save note.');
            } finally {
              setSavingNote(false);
            }
          };

          return (
            <>
              <div className="pf-modal-header">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <History size={16} style={{ color: 'var(--pf-warn)', flexShrink: 0 }} />
                    <h2 className="pf-modal-title">{label}</h2>
                    <span
                      className={`pf-badge ${
                        isDismissed ? 'pf-badge-demo' : isSplit || isCombined ? 'pf-badge-indigo' : 'pf-badge-live'
                      }`}
                    >
                      {isDismissed ? 'Removed' : isSplit ? 'Split' : isCombined ? 'Combined' : 'Corrected'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--pf-text-muted)', marginTop: 3 }}>
                    Updated {fmtIsoDate(rule.updatedAt)} · Key:{' '}
                    <code>{rule.merchantKey}</code>
                  </div>
                </div>
                <button
                  className="pf-btn pf-btn-sm"
                  onClick={() => onSelectTarget(null)}
                  aria-label="Close details"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="pf-modal-body">
                {/* Saved Note (View + Edit) */}
                <div className="pf-detail-box">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      marginBottom: 6,
                    }}
                  >
                    <div className="pf-detail-label">
                      {isDismissed ? 'Removal Note' : 'Rule Note'}
                    </div>
                    {!editingNote && (
                      <button
                        className="pf-btn pf-btn-sm"
                        onClick={() => {
                          setNoteDraft(rule.note ?? '');
                          setEditingNote(true);
                        }}
                      >
                        <Pencil size={11} /> {rule.note ? 'Edit Note' : 'Add Note'}
                      </button>
                    )}
                  </div>

                  {editingNote ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <input
                        className="pf-input"
                        placeholder="e.g., One-off purchase, canceled subscription, or reimbursed by work"
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !savingNote) {
                            e.preventDefault();
                            void handleSaveNote();
                          }
                        }}
                        autoFocus
                      />
                      {noteError && (
                        <div className="pf-danger-text" style={{ fontSize: 11.5 }}>
                          {noteError}
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="pf-btn pf-btn-sm pf-btn-primary"
                          disabled={savingNote}
                          onClick={() => void handleSaveNote()}
                        >
                          <Check size={12} /> Save Note
                        </button>
                        <button
                          type="button"
                          className="pf-btn pf-btn-sm"
                          disabled={savingNote}
                          onClick={() => {
                            setEditingNote(false);
                            setNoteDraft(rule.note ?? '');
                            setNoteError(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      style={{
                        fontSize: 12.5,
                        color: rule.note ? 'var(--pf-text)' : 'var(--pf-text-subtle)',
                      }}
                    >
                      {rule.note || 'No note added yet.'}
                    </div>
                  )}
                </div>

                {/* Rule Metadata */}
                <div className="pf-detail-grid">
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Decision Status</div>
                    <div className="pf-detail-value">
                      {isDismissed
                        ? 'Excluded from current & future detections'
                        : isSplit
                          ? 'Split into separate recurring bills'
                          : 'Custom subscription override'}
                    </div>
                  </div>
                  <div className="pf-detail-item">
                    <div className="pf-detail-label">Matching Transactions</div>
                    <div className="pf-detail-value">
                      {ruleContext.matchingTxns.length} loaded
                      {ruleContext.matchingTxns.length > 0
                        ? ` (net ${fmtMoney(ruleContext.totalNet, true)})`
                        : ''}
                    </div>
                  </div>
                </div>

                {/* Matching Transactions List */}
                <div>
                  <div className="pf-detail-section-header">
                    <span>Transaction History ({ruleContext.matchingTxns.length})</span>
                    {ruleContext.matchingTxns.length > 0 && (
                      <span className="pf-amount">
                        {fmtMoney(ruleContext.totalNet, true)}
                      </span>
                    )}
                  </div>

                  {ruleContext.matchingTxns.length === 0 ? (
                    <div
                      className="pf-detail-box"
                      style={{ color: 'var(--pf-text-muted)', fontSize: 12 }}
                    >
                      No matching transactions in the loaded history for <code>{rule.merchantKey}</code>.
                    </div>
                  ) : (
                    <div className="pf-detail-list">
                      {ruleContext.matchingTxns.map((txn) => (
                        <div
                          key={txn.transactionId}
                          className="pf-detail-list-row"
                          onClick={() =>
                            onSelectTarget({
                              kind: 'transaction',
                              transaction: txn,
                              backToRule: rule,
                            })
                          }
                          title="Click to inspect full transaction details"
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600 }}>
                              {friendlyDate(txn.date)} · {txn.merchantName}
                              {txn.pending && (
                                <span
                                  className="pf-badge pf-badge-demo"
                                  style={{ marginLeft: 6, fontSize: 10 }}
                                >
                                  Pending
                                </span>
                              )}
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                color: 'var(--pf-text-subtle)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {txn.accountName} · {txn.name}
                            </div>
                          </div>
                          <span
                            className={`pf-amount ${txn.amount > 0 ? 'pf-positive' : 'pf-negative'}`}
                            style={{ flexShrink: 0 }}
                          >
                            {fmtMoney(txn.amount, true)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="pf-modal-footer">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    className="pf-btn pf-btn-sm"
                    onClick={() => {
                      onSelectTarget(null);
                      onFilterTransactions({ search: ruleContext.baseKey });
                    }}
                  >
                    <Filter size={12} /> View in Ledger
                  </button>
                  {canMessage && (
                    <button
                      className="pf-btn pf-btn-sm"
                      onClick={() => {
                        onSelectTarget(null);
                        onAskAi(
                          `Review my transactions for ${quotedName(label)} (marked as ${
                            isDismissed
                              ? 'removed from subscriptions'
                              : isSplit
                                ? 'split into separate recurring bills'
                                : isCombined
                                  ? 'combined into one recurring bill'
                                  : 'corrected'
                          }${rule.note ? `, note: ${quotedName(rule.note, 200)}` : ''}). ${QUOTED_NAMES_NOTE}`,
                        );
                      }}
                    >
                      <MessageSquare size={12} /> Ask AI
                    </button>
                  )}
                </div>
                <button
                  className="pf-btn pf-btn-sm pf-btn-primary"
                  onClick={() => onSelectTarget(null)}
                >
                  Close
                </button>
              </div>
            </>
          );
        })()}
      </div>
    </div>
  );
};
