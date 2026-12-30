/**
 * Pattern rules manager: create, edit, reorder, enable/disable and delete pattern-based
 * categorization rules, preview their effect, and apply them to past transactions.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Play, Plus, Trash2, X } from 'lucide-react';
import type { DashboardPayload, FinanceAccount, ManagedCategory } from '../../server/types.js';
import type { PatternRule, RulePreview } from '../../server/patternRules.js';
import { CategoryCombobox } from './CategoryCombobox.js';
import { isBool, usePersistedState } from '../uiPrefs.js';
import { friendlyDate } from '../dates.js';

type CallTool = (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Remembers whether the panel is open across visits. */
export function usePatternRulesOpen() {
  return usePersistedState<boolean>('txn.patternRulesOpen', false, isBool);
}

interface Draft {
  ruleId?: string;
  enabled: boolean;
  name: string;
  matchText: string;
  matchMode: 'contains' | 'regex';
  minAmount: string;
  maxAmount: string;
  direction: 'any' | 'outflow' | 'inflow';
  accountId: string;
  setCategory: string;
  addTags: string;
  setExclude: boolean;
  setDisplayName: string;
}

const EMPTY_DRAFT: Draft = {
  enabled: true,
  name: '',
  matchText: '',
  matchMode: 'contains',
  minAmount: '',
  maxAmount: '',
  direction: 'any',
  accountId: '',
  setCategory: '',
  addTags: '',
  setExclude: false,
  setDisplayName: '',
};

function toDraft(r: PatternRule): Draft {
  return {
    ruleId: r.ruleId,
    enabled: r.enabled,
    name: r.name ?? '',
    matchText: r.matchText ?? '',
    matchMode: r.matchMode,
    minAmount: r.minAmount == null ? '' : String(r.minAmount),
    maxAmount: r.maxAmount == null ? '' : String(r.maxAmount),
    direction: r.direction,
    accountId: r.accountId ?? '',
    setCategory: r.setCategory ?? '',
    addTags: r.addTags.join(', '),
    setExclude: r.setExclude,
    setDisplayName: r.setDisplayName ?? '',
  };
}

function numOrNull(s: string): number | null {
  if (!s.trim()) return null;
  const n = Math.abs(Number(s));
  return Number.isFinite(n) ? n : null;
}

function toArgs(d: Draft): Record<string, unknown> {
  return {
    ...(d.ruleId ? { ruleId: d.ruleId } : {}),
    enabled: d.enabled,
    name: d.name.trim() || null,
    matchText: d.matchText.trim() || null,
    matchMode: d.matchMode,
    minAmount: numOrNull(d.minAmount),
    maxAmount: numOrNull(d.maxAmount),
    direction: d.direction,
    accountId: d.accountId || null,
    setCategory: d.setCategory.trim() || null,
    addTags: d.addTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    setExclude: d.setExclude,
    setDisplayName: d.setDisplayName.trim() || null,
  };
}

function money(n: number): string {
  return n.toLocaleString(undefined, { style: 'currency', currency: 'USD' });
}

function describeConditions(r: PatternRule, accounts: FinanceAccount[]): string {
  const parts: string[] = [];
  if (r.matchText) parts.push(r.matchMode === 'regex' ? `matches /${r.matchText}/` : `contains "${r.matchText}"`);
  if (r.direction !== 'any') parts.push(r.direction === 'outflow' ? 'money out' : 'money in');
  if (r.minAmount != null && r.maxAmount != null) parts.push(`${money(r.minAmount)}–${money(r.maxAmount)}`);
  else if (r.minAmount != null) parts.push(`≥ ${money(r.minAmount)}`);
  else if (r.maxAmount != null) parts.push(`≤ ${money(r.maxAmount)}`);
  if (r.accountId) {
    const a = accounts.find((x) => x.accountId === r.accountId);
    parts.push(`account ${a ? a.name : r.accountId}`);
  }
  return parts.join(' · ');
}

function describeActions(r: PatternRule): string {
  const parts: string[] = [];
  if (r.setCategory) parts.push(`→ ${r.setCategory}`);
  if (r.setDisplayName) parts.push(`name "${r.setDisplayName}"`);
  if (r.addTags.length > 0) parts.push(r.addTags.map((t) => `#${t}`).join(' '));
  if (r.setExclude) parts.push('exclude');
  return parts.join(' · ');
}

interface Props {
  callServerTool: CallTool;
  categories: string[];
  managedCategories?: ManagedCategory[];
  accounts: FinanceAccount[];
  periodDays: number;
  onDashboard: (payload: DashboardPayload) => void;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
  onClose: () => void;
}

export const PatternRulesPanel: React.FC<Props> = ({
  callServerTool,
  categories,
  managedCategories,
  accounts,
  periodDays,
  onDashboard,
  notify,
  onClose,
}) => {
  const [rules, setRules] = useState<PatternRule[]>([]);
  const [matchCounts, setMatchCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // Delete asks once: the first click arms the button, a second click within 4s deletes.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  useEffect(() => {
    if (!confirmDeleteId) return;
    const t = setTimeout(() => setConfirmDeleteId(null), 4000);
    return () => clearTimeout(t);
  }, [confirmDeleteId]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftPreview, setDraftPreview] = useState<RulePreview | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [applyPreview, setApplyPreview] = useState<RulePreview | null>(null);

  const takeListing = useCallback((res: Record<string, unknown>) => {
    if (Array.isArray(res.rules)) setRules(res.rules as PatternRule[]);
    if (res.matchCounts && typeof res.matchCounts === 'object') {
      setMatchCounts(res.matchCounts as Record<string, number>);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await callServerTool('app_list_pattern_rules', {});
        if (!cancelled) takeListing(res);
      } catch (err) {
        if (!cancelled) notify('error', (err as Error).message || 'Could not load rules.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [callServerTool, notify, takeListing]);

  // Live preview of the draft rule (debounced).
  useEffect(() => {
    if (!draft) {
      setDraftPreview(null);
      setDraftError(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await callServerTool('app_preview_pattern_rules', { draft: toArgs(draft) });
        if (cancelled) return;
        setDraftPreview((res.preview as RulePreview) ?? null);
        setDraftError(null);
      } catch (err) {
        if (cancelled) return;
        setDraftPreview(null);
        setDraftError((err as Error).message.replace(/^.*?Error:\s*/, ''));
      }
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [callServerTool, draft]);

  const draftMatchCount = useMemo(() => {
    if (!draftPreview || !draft) return null;
    return draftPreview.matchCounts[draft.ruleId || '__draft__'] ?? 0;
  }, [draft, draftPreview]);

  const run = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      try {
        await fn();
      } catch (err) {
        notify('error', (err as Error).message || 'Rule update failed.');
      } finally {
        setBusy(false);
      }
    },
    [notify],
  );

  const saveDraft = () =>
    run(async () => {
      if (!draft) return;
      const res = await callServerTool('app_save_pattern_rule', toArgs(draft));
      takeListing(res);
      setDraft(null);
      setApplyPreview(null);
      notify('info', 'Rule saved. It applies to new transactions; use "Apply to past" to update older ones.');
    });

  const deleteRule = (r: PatternRule) =>
    run(async () => {
      const res = await callServerTool('app_delete_pattern_rule', { ruleId: r.ruleId });
      takeListing(res);
      setApplyPreview(null);
      if (draft?.ruleId === r.ruleId) setDraft(null);
    });

  const toggleRule = (r: PatternRule) =>
    run(async () => {
      const res = await callServerTool('app_save_pattern_rule', toArgs({ ...toDraft(r), enabled: !r.enabled }));
      takeListing(res);
      setApplyPreview(null);
    });

  const move = (idx: number, delta: number) =>
    run(async () => {
      const ids = rules.map((r) => r.ruleId);
      const j = idx + delta;
      if (j < 0 || j >= ids.length) return;
      [ids[idx], ids[j]] = [ids[j], ids[idx]];
      const res = await callServerTool('app_reorder_pattern_rules', { ruleIds: ids });
      takeListing(res);
      setApplyPreview(null);
    });

  const previewApply = () =>
    run(async () => {
      const res = await callServerTool('app_preview_pattern_rules', {});
      setApplyPreview((res.preview as RulePreview) ?? null);
    });

  const confirmApply = () =>
    run(async () => {
      const res = await callServerTool('app_apply_pattern_rules', { periodDays });
      takeListing(res);
      if (res.dashboard) onDashboard(res.dashboard as DashboardPayload);
      const changed = Number((res.result as RulePreview | undefined)?.changed ?? 0);
      setApplyPreview(null);
      notify('info', `Rules applied: ${changed} transaction(s) updated.`);
    });

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));

  const sortedAccounts = useMemo(
    () => [...accounts].sort((a, b) => `${a.institutionName} ${a.name}`.localeCompare(`${b.institutionName} ${b.name}`)),
    [accounts],
  );

  return (
    <div className="pf-cat-manager" style={{ marginBottom: 10 }}>
      <div className="pf-cat-manager-header">
        <span style={{ fontWeight: 600, fontSize: 12 }}>Pattern rules</span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button className="pf-btn pf-btn-sm" disabled={busy || !!draft} onClick={() => setDraft({ ...EMPTY_DRAFT })}>
            <Plus size={12} /> New rule
          </button>
          <button className="pf-btn pf-btn-sm" disabled={busy} onClick={previewApply}>
            <Play size={12} /> Apply to past…
          </button>
          <button className="pf-btn pf-btn-sm" onClick={onClose} title="Close">
            <X size={12} />
          </button>
        </div>
      </div>

      <div style={{ fontSize: 11.5, color: 'var(--pf-text-muted)', margin: '4px 0 8px' }}>
        Rules run top to bottom on synced and imported transactions. The first rule that sets a category or name wins;
        tags from every matching rule are added. Categories you set by hand, exact merchant rules and CSV categories are
        never changed.
      </div>

      {applyPreview && (
        <div
          style={{
            padding: 8,
            borderRadius: 8,
            marginBottom: 8,
            background: 'var(--pf-accent-soft, rgba(14,165,233,0.1))',
            fontSize: 12,
          }}
        >
          {applyPreview.changed === 0 ? (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>Past transactions already match your rules. Nothing to change.</span>
              <button className="pf-btn pf-btn-sm" onClick={() => setApplyPreview(null)}>
                OK
              </button>
            </div>
          ) : (
            <>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                {applyPreview.changed} of {applyPreview.scanned} transactions will change
              </div>
              <div style={{ color: 'var(--pf-text-muted)', marginBottom: 6 }}>
                {applyPreview.categoryChanges} category · {applyPreview.tagChanges} tags ·{' '}
                {applyPreview.excludeChanges} exclude · {applyPreview.displayNameChanges} display name
              </div>
              <PreviewSamples preview={applyPreview} />
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button className="pf-btn pf-btn-sm pf-btn-primary" disabled={busy} onClick={confirmApply}>
                  Apply to {applyPreview.changed} transactions
                </button>
                <button className="pf-btn pf-btn-sm" onClick={() => setApplyPreview(null)}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {draft && (
        <div
          style={{
            border: '1px solid var(--pf-border, rgba(128,128,128,0.25))',
            borderRadius: 8,
            padding: 10,
            marginBottom: 8,
            display: 'grid',
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 600, fontSize: 12 }}>{draft.ruleId ? 'Edit rule' : 'New rule'}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
            <div className="pf-field">
              <label>Description</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <select
                  className="pf-select"
                  value={draft.matchMode}
                  onChange={(e) => set('matchMode', e.target.value as Draft['matchMode'])}
                  style={{ fontSize: 12 }}
                >
                  <option value="contains">contains</option>
                  <option value="regex">regex</option>
                </select>
                <input
                  className="pf-input"
                  style={{ fontSize: 12, flex: 1, minWidth: 0 }}
                  placeholder={draft.matchMode === 'regex' ? 'e.g. ^(sq|tst)\\*.*coffee' : 'e.g. amazon'}
                  value={draft.matchText}
                  maxLength={300}
                  onChange={(e) => set('matchText', e.target.value)}
                />
              </div>
            </div>
            <div className="pf-field">
              <label>Amount (absolute)</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <input
                  className="pf-input"
                  type="number"
                  min={0}
                  placeholder="Min $"
                  style={{ fontSize: 12, width: '50%' }}
                  value={draft.minAmount}
                  onChange={(e) => set('minAmount', e.target.value)}
                />
                <input
                  className="pf-input"
                  type="number"
                  min={0}
                  placeholder="Max $"
                  style={{ fontSize: 12, width: '50%' }}
                  value={draft.maxAmount}
                  onChange={(e) => set('maxAmount', e.target.value)}
                />
              </div>
            </div>
            <div className="pf-field">
              <label>Direction</label>
              <select
                className="pf-select"
                value={draft.direction}
                onChange={(e) => set('direction', e.target.value as Draft['direction'])}
                style={{ fontSize: 12 }}
              >
                <option value="any">Money in or out</option>
                <option value="outflow">Money out</option>
                <option value="inflow">Money in</option>
              </select>
            </div>
            <div className="pf-field">
              <label>Account</label>
              <select
                className="pf-select"
                value={draft.accountId}
                onChange={(e) => set('accountId', e.target.value)}
                style={{ fontSize: 12 }}
              >
                <option value="">Any account</option>
                {sortedAccounts.map((a) => (
                  <option key={a.accountId} value={a.accountId}>
                    {a.institutionName} · {a.name}
                    {a.mask ? ` ••${a.mask}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}>
            <div className="pf-field">
              <label>Set category</label>
              <CategoryCombobox
                value={draft.setCategory}
                onChange={(v) => set('setCategory', v)}
                options={categories}
                managedCategories={managedCategories}
                placeholder="(leave unchanged)"
              />
            </div>
            <div className="pf-field">
              <label>Display name</label>
              <input
                className="pf-input"
                style={{ fontSize: 12 }}
                placeholder="(leave unchanged)"
                maxLength={80}
                value={draft.setDisplayName}
                onChange={(e) => set('setDisplayName', e.target.value)}
              />
            </div>
            <div className="pf-field">
              <label>Add tags (comma separated)</label>
              <input
                className="pf-input"
                style={{ fontSize: 12 }}
                placeholder="e.g. work, reimbursable"
                value={draft.addTags}
                onChange={(e) => set('addTags', e.target.value)}
              />
            </div>
            <div className="pf-field">
              <label>Rule name (optional)</label>
              <input
                className="pf-input"
                style={{ fontSize: 12 }}
                maxLength={80}
                value={draft.name}
                onChange={(e) => set('name', e.target.value)}
              />
            </div>
          </div>

          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
            <input type="checkbox" checked={draft.setExclude} onChange={(e) => set('setExclude', e.target.checked)} />
            Exclude matching transactions from spending
          </label>

          <div style={{ fontSize: 12, color: draftError ? 'var(--pf-danger)' : 'var(--pf-text-muted)' }}>
            {draftError
              ? draftError
              : draftPreview
                ? `Matches ${draftMatchCount} stored transaction(s); applying would change ${draftPreview.changed} (with your other rules).`
                : 'Checking matches…'}
          </div>
          {draftPreview && draftPreview.samples.length > 0 && !draftError && <PreviewSamples preview={draftPreview} />}

          <div style={{ display: 'flex', gap: 6 }}>
            <button className="pf-btn pf-btn-sm pf-btn-primary" disabled={busy || !!draftError} onClick={saveDraft}>
              Save rule
            </button>
            <button className="pf-btn pf-btn-sm" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>Loading rules…</div>
      ) : rules.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--pf-text-muted)' }}>
          No pattern rules yet. Example: description contains "uber", money out, under $40 → Transportation.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 4 }}>
          {rules.map((r, i) => (
            <div
              key={r.ruleId}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '6px 8px',
                borderRadius: 6,
                background: 'var(--pf-surface-alt, rgba(128,128,128,0.08))',
                opacity: r.enabled ? 1 : 0.55,
                fontSize: 12,
              }}
            >
              <span style={{ color: 'var(--pf-text-subtle)', width: 18, textAlign: 'right' }}>{i + 1}</span>
              <input
                type="checkbox"
                title={r.enabled ? 'Disable rule' : 'Enable rule'}
                checked={r.enabled}
                disabled={busy}
                onChange={() => toggleRule(r)}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.name || describeConditions(r, accounts)}
                </div>
                <div style={{ color: 'var(--pf-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.name ? `${describeConditions(r, accounts)} · ` : ''}
                  {describeActions(r)}
                </div>
              </div>
              <span className="pf-badge pf-badge-neutral" title="Stored transactions this rule matches">
                {matchCounts[r.ruleId] ?? 0}
              </span>
              <button className="pf-btn pf-btn-sm" title="Move up" disabled={busy || i === 0} onClick={() => move(i, -1)}>
                <ArrowUp size={12} />
              </button>
              <button
                className="pf-btn pf-btn-sm"
                title="Move down"
                disabled={busy || i === rules.length - 1}
                onClick={() => move(i, 1)}
              >
                <ArrowDown size={12} />
              </button>
              <button className="pf-btn pf-btn-sm" title="Edit" disabled={busy} onClick={() => setDraft(toDraft(r))}>
                <Pencil size={12} />
              </button>
              <button
                className="pf-btn pf-btn-sm pf-btn-danger"
                title={confirmDeleteId === r.ruleId ? 'Click again to delete this rule' : 'Delete'}
                disabled={busy}
                onClick={() => {
                  if (confirmDeleteId === r.ruleId) {
                    setConfirmDeleteId(null);
                    deleteRule(r);
                  } else {
                    setConfirmDeleteId(r.ruleId);
                  }
                }}
              >
                <Trash2 size={12} />
                {confirmDeleteId === r.ruleId ? ' Delete?' : null}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const PreviewSamples: React.FC<{ preview: RulePreview }> = ({ preview }) => {
  const rows = preview.samples.slice(0, 8);
  if (rows.length === 0) return null;
  return (
    <div style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
      {rows.map((c) => {
        const bits: string[] = [];
        if (c.after.category !== c.before.category) bits.push(`${c.before.category} → ${c.after.category}`);
        if (c.after.displayName !== c.before.displayName) bits.push(`name: ${c.after.displayName ?? '(original)'}`);
        if (c.after.excluded !== c.before.excluded) bits.push(c.after.excluded ? 'excluded' : 'included');
        const added = c.after.tags.filter((t) => !c.before.tags.includes(t));
        const removed = c.before.tags.filter((t) => !c.after.tags.includes(t));
        if (added.length) bits.push(added.map((t) => `+#${t}`).join(' '));
        if (removed.length) bits.push(removed.map((t) => `−#${t}`).join(' '));
        return (
          <div key={c.transactionId} style={{ display: 'flex', gap: 8, color: 'var(--pf-text-muted)' }}>
            <span style={{ whiteSpace: 'nowrap' }}>{friendlyDate(c.date)}</span>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {c.merchantName} ({money(c.amount)})
            </span>
            <span style={{ whiteSpace: 'nowrap' }}>{bits.join(' · ')}</span>
          </div>
        );
      })}
      {preview.changed > rows.length && (
        <div style={{ color: 'var(--pf-text-subtle)' }}>…and {preview.changed - rows.length} more</div>
      )}
    </div>
  );
};
