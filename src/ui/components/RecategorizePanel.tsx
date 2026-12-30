/**
 * "Re-evaluate categories": previews, then re-runs the built-in categorizer and pattern rules over
 * every stored transaction. By default it keeps what the user set (hand-set categories, exact
 * merchant rules, CSV categories); a full reset also clears hand-set categories, behind an
 * explicit confirmation.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { DashboardPayload } from '../../server/types.js';
import type { RecategorizeResult } from '../../server/store.js';
import { friendlyDate } from '../dates.js';

type CallTool = (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface Props {
  callServerTool: CallTool;
  periodDays: number;
  onDashboard: (payload: DashboardPayload) => void;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
  onClose: () => void;
}

function money(n: number): string {
  return `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const RecategorizePanel: React.FC<Props> = ({ callServerTool, periodDays, onDashboard, notify, onClose }) => {
  const [resetManual, setResetManual] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [preview, setPreview] = useState<RecategorizeResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Switching modes quickly must not show (and let you apply) the other mode's preview.
  const previewReqRef = useRef(0);
  const loadPreview = useCallback(async () => {
    const reqId = ++previewReqRef.current;
    setLoading(true);
    setError(null);
    setPreview(null);
    try {
      const res = await callServerTool('app_recategorize', { resetManual, apply: false });
      if (reqId === previewReqRef.current) setPreview((res.result as RecategorizeResult) ?? null);
    } catch (err) {
      if (reqId === previewReqRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === previewReqRef.current) setLoading(false);
    }
  }, [callServerTool, resetManual]);

  useEffect(() => {
    setConfirmReset(false);
    void loadPreview();
  }, [loadPreview]);

  const apply = async () => {
    setBusy(true);
    try {
      const res = await callServerTool('app_recategorize', { resetManual, apply: true, periodDays });
      if (res.dashboard) onDashboard(res.dashboard as DashboardPayload);
      const result = res.result as RecategorizeResult | undefined;
      notify('info', `Categories re-evaluated: ${result?.changed ?? 0} transaction(s) updated.`);
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // The confirmation is only asked for (and only needed) when hand-set categories would be cleared.
  const needsConfirm = resetManual && !!preview && preview.clearedManual > 0;
  const canApply = !!preview && preview.changed > 0 && !busy && !loading && (!needsConfirm || confirmReset);
  const pct = (n: number) => (preview && preview.scanned > 0 ? `${Math.round((100 * n) / preview.scanned)}%` : '0%');

  return (
    <div className="pf-cat-manager" style={{ marginBottom: 10 }}>
      <div className="pf-cat-manager-header">
        <span style={{ fontWeight: 600, fontSize: 12 }}>Re-evaluate categories</span>
        <button className="pf-btn pf-btn-sm" onClick={onClose} title="Close">
          <X size={12} />
        </button>
      </div>

      <div style={{ fontSize: 11.5, color: 'var(--pf-text-muted)', margin: '4px 0 8px' }}>
        Re-runs automatic categorization and your pattern rules over every transaction, replacing automatic
        categories with fresh ones.
      </div>

      <div style={{ display: 'grid', gap: 4, fontSize: 12, marginBottom: 8 }}>
        <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', cursor: 'pointer' }}>
          <input type="radio" checked={!resetManual} onChange={() => setResetManual(false)} />
          <span>
            <b>Keep my own work</b>: categories I set by hand, merchant rules and CSV categories stay as they are.
          </span>
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', cursor: 'pointer' }}>
          <input type="radio" checked={resetManual} onChange={() => setResetManual(true)} />
          <span>
            <b>Full reset</b>: also clear categories I set by hand on single transactions. Merchant rules and pattern
            rules are re-applied; imported-file categories are kept.
          </span>
        </label>
      </div>

      {loading && <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>Checking what would change…</div>}
      {error && <div style={{ fontSize: 12, color: 'var(--pf-danger, #ef4444)' }}>{error}</div>}

      {preview && !loading && (
        <div
          style={{
            padding: 8,
            borderRadius: 8,
            background: 'var(--pf-accent-soft, rgba(14,165,233,0.1))',
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            {preview.changed === 0
              ? 'Every transaction already has the category it would get. Nothing to change.'
              : `${preview.changed} of ${preview.scanned} transactions will change`}
          </div>
          <div style={{ color: 'var(--pf-text-muted)', marginBottom: 6 }}>
            Other: {preview.otherBefore} ({pct(preview.otherBefore)}) → {preview.otherAfter} ({pct(preview.otherAfter)}) ·{' '}
            {preview.keptManual} kept as you set them
            {resetManual ? ` · ${preview.clearedManual} hand-set categories cleared` : ''}
          </div>
          {preview.transitions.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
              {preview.transitions.map((t) => (
                <span key={`${t.from}>${t.to}`} className="pf-badge pf-badge-neutral">
                  {t.from} → {t.to}: {t.count}
                </span>
              ))}
            </div>
          )}
          {preview.samples.length > 0 && (
            <div style={{ display: 'grid', gap: 2, marginBottom: 6 }}>
              {preview.samples.slice(0, 8).map((s) => (
                <div key={s.transactionId} style={{ display: 'flex', gap: 8, color: 'var(--pf-text-muted)' }}>
                  <span style={{ minWidth: 78 }}>{friendlyDate(s.date)}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.merchantName}
                  </span>
                  <span>{money(s.amount)}</span>
                  <span>
                    {s.from} → <b>{s.to}</b>
                  </span>
                </div>
              ))}
            </div>
          )}
          {resetManual && preview.clearedManual > 0 && (
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, cursor: 'pointer' }}>
              <input type="checkbox" checked={confirmReset} onChange={(e) => setConfirmReset(e.target.checked)} />
              <span>
                I understand this clears {preview.clearedManual} categories I set by hand. This can't be undone.
              </span>
            </label>
          )}
          <div style={{ display: 'flex', gap: 6 }}>
            {preview.changed > 0 && (
              <button className="pf-btn pf-btn-sm pf-btn-primary" disabled={!canApply} onClick={apply}>
                <RefreshCw size={12} /> Update {preview.changed} transactions
              </button>
            )}
            <button className="pf-btn pf-btn-sm" onClick={onClose}>
              {preview.changed > 0 ? 'Cancel' : 'Close'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
