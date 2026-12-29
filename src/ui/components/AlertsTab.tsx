/**
 * Financial Alerts Tab.
 *
 * Centralizes all unread and read financial alerts (subscription
 * price hikes, budget overruns/pacing, checking/savings low-buffer warnings,
 * upcoming 14-day bill coverage, and unusually large charges) with persistent
 * read/unread state stored in SQLite.
 */

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Bug,
  Check,
  CheckCheck,
  EyeOff,
  Info,
} from 'lucide-react';
import type {
  AlertCategory,
  AlertStatus,
  DashboardTab,
  FinancialAlert,
} from '../../server/types.js';
import { oneOf, usePersistedState } from '../uiPrefs.js';
import { DebugLogsPanel } from './DebugLogsPanel.js';

interface AlertsTabProps {
  viewOnly: boolean;
  alerts: FinancialAlert[];
  busy: boolean;
  onUpdateStatus: (alertIds: string[], status: AlertStatus) => Promise<void>;
  onNavigateTab: (tab: DashboardTab) => void;
  callServerTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
}

type AlertsView = 'alerts' | 'debug';

type StatusFilter = 'all' | 'unread' | 'read';
type SeverityFilter = 'all' | 'danger' | 'warn' | 'info';

const CATEGORY_LABELS: Record<AlertCategory, string> = {
  price_hike: 'Price Hike',
  budget: 'Budget',
  buffer: 'Low Buffer',
  bills: 'Upcoming Bills',
  large_charge: 'Large Charge',
};

function fmtTimestamp(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

export const AlertsTab: React.FC<AlertsTabProps> = ({
  alerts,
  viewOnly,
  busy,
  onUpdateStatus,
  onNavigateTab,
  callServerTool,
  notify,
}) => {
  const [view, setView] = usePersistedState<AlertsView>(
    'alerts.view',
    'alerts',
    oneOf<AlertsView>(['alerts', 'debug']),
  );
  const [statusFilter, setStatusFilter] = usePersistedState<StatusFilter>(
    'alerts.statusFilter',
    'all',
    oneOf<StatusFilter>(['all', 'unread', 'read']),
  );
  const [severityFilter, setSeverityFilter] = usePersistedState<SeverityFilter>(
    'alerts.severityFilter',
    'all',
    oneOf<SeverityFilter>(['all', 'danger', 'warn', 'info']),
  );

  const counts = useMemo(() => {
    let unread = 0;
    let read = 0;
    for (const a of alerts) {
      if (a.status === 'read') read++;
      else unread++;
    }
    return { unread, read, total: alerts.length };
  }, [alerts]);

  const filteredAlerts = useMemo(() => {
    return alerts.filter((a) => {
      if (statusFilter === 'unread' && a.status !== 'unread') return false;
      if (statusFilter === 'read' && a.status !== 'read') return false;
      if (severityFilter !== 'all' && a.severity !== severityFilter) return false;
      return true;
    });
  }, [alerts, statusFilter, severityFilter]);

  // "Mark read" acts on the alerts on screen: a severity filter must not mark hidden alerts read.
  const unreadIds = useMemo(
    () => filteredAlerts.filter((a) => a.status === 'unread').map((a) => a.id),
    [filteredAlerts],
  );
  const filtered = severityFilter !== 'all';

  const subMenu = (
    <div className="pf-stp-window-group" role="tablist" aria-label="System alerts sections">
      {(
        [
          { id: 'alerts', label: `Financial Alerts${counts.unread ? ` (${counts.unread})` : ''}`, icon: <Bell size={13} /> },
          { id: 'debug', label: 'Debug & Logs', icon: <Bug size={13} /> },
        ] as Array<{ id: AlertsView; label: string; icon: React.ReactNode }>
      ).map((opt) => (
        <button
          key={opt.id}
          type="button"
          role="tab"
          aria-selected={view === opt.id}
          className={`pf-btn pf-btn-sm ${view === opt.id ? 'pf-btn-primary' : ''}`}
          onClick={() => setView(opt.id)}
        >
          {opt.icon} {opt.label}
        </button>
      ))}
    </div>
  );

  if (!viewOnly && view === 'debug') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {subMenu}
        <DebugLogsPanel callServerTool={callServerTool} notify={notify} />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {!viewOnly && subMenu}
      {/* Summary & Bulk Actions */}
      <section className="pf-card">
        <div className="pf-alerts-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bell size={16} />
              <h2 className="pf-card-title" style={{ margin: 0 }}>
                Financial Alerts
              </h2>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
              <span className="pf-pill">
                <strong>{counts.unread}</strong>&nbsp;Unread
              </span>
              <span className="pf-pill">
                <strong>{counts.read}</strong>&nbsp;Read
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pf-btn pf-btn-sm"
              disabled={viewOnly || busy || unreadIds.length === 0}
              onClick={() => void onUpdateStatus(unreadIds, 'read')}
            >
              <CheckCheck size={13} /> {filtered ? 'Mark Shown Read' : 'Mark All Read'}
            </button>
          </div>
        </div>

        {/* Status & Severity Filters */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            marginTop: 12,
            paddingTop: 12,
            borderTop: '1px solid var(--pf-border)',
          }}
        >
          <div className="pf-stp-window-group" role="group" aria-label="Alert status filter">
            {(
              [
                { id: 'all', label: `All (${counts.total})` },
                { id: 'unread', label: `Unread (${counts.unread})` },
                { id: 'read', label: `Read (${counts.read})` },
              ] as Array<{ id: StatusFilter; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`pf-btn pf-btn-sm ${statusFilter === opt.id ? 'pf-btn-primary' : ''}`}
                onClick={() => setStatusFilter(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="pf-stp-window-group" role="group" aria-label="Alert severity filter">
            {(
              [
                { id: 'all', label: 'All Severities' },
                { id: 'danger', label: 'Critical' },
                { id: 'warn', label: 'Warning' },
                { id: 'info', label: 'Info' },
              ] as Array<{ id: SeverityFilter; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`pf-btn pf-btn-sm ${severityFilter === opt.id ? 'pf-btn-primary' : ''}`}
                onClick={() => setSeverityFilter(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Alert List */}
      {filteredAlerts.length === 0 ? (
        <section className="pf-card" style={{ textAlign: 'center', padding: '28px 16px' }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>
            {statusFilter === 'unread' && counts.unread === 0 ? 'All caught up!' : 'No matching alerts'}
          </div>
          <div style={{ fontSize: 12.5, opacity: 0.75 }}>
            {statusFilter === 'unread' && counts.unread === 0
              ? 'There are no unread financial alerts right now.'
              : 'No alerts match the current filter.'}
          </div>
        </section>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {filteredAlerts.map((a) => {
            const isUnread = a.status === 'unread';
            const statusDate = fmtTimestamp(a.readAt);
            const categoryLabel = a.category ? CATEGORY_LABELS[a.category] : null;

            return (
              <div
                key={a.id}
                className={[
                  'pf-alert',
                  'pf-alert-card',
                  `pf-alert-${a.severity}`,
                  isUnread ? 'pf-alert-unread' : 'pf-alert-read',
                ].join(' ')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flex: 1, minWidth: 0 }}>
                  <div style={{ marginTop: 2, flexShrink: 0 }}>
                    {a.severity === 'info' ? (
                      <Info size={16} />
                    ) : (
                      <AlertTriangle size={16} />
                    )}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {isUnread && <span className="pf-alert-dot" title="Unread" />}
                      <strong style={{ fontSize: 13 }}>{a.title}</strong>
                      {categoryLabel && (
                        <span className="pf-pill" style={{ fontSize: 11, padding: '1px 7px' }}>
                          {categoryLabel}
                        </span>
                      )}
                      {a.status === 'read' && statusDate && (
                        <span style={{ fontSize: 11, opacity: 0.7 }}>
                          Read {statusDate}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, opacity: 0.88, marginTop: 3 }}>{a.detail}</div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0, flexWrap: 'wrap' }}>
                  {a.actionTab && !(viewOnly && a.actionTab === 'connections') && (
                    <button
                      type="button"
                      className="pf-btn pf-btn-sm pf-btn-primary"
                      disabled={busy}
                      onClick={() => {
                        if (!viewOnly && isUnread) {
                          void onUpdateStatus([a.id], 'read');
                        }
                        onNavigateTab(a.actionTab!);
                      }}
                    >
                      View <ArrowRight size={12} />
                    </button>
                  )}

                  <button
                    type="button"
                    className="pf-btn pf-btn-sm"
                    disabled={viewOnly || busy}
                    title={isUnread ? 'Mark as read' : 'Mark as unread'}
                    onClick={() =>
                      void onUpdateStatus([a.id], isUnread ? 'read' : 'unread')
                    }
                  >
                    {isUnread ? (
                      <>
                        <Check size={12} /> Mark Read
                      </>
                    ) : (
                      <>
                        <EyeOff size={12} /> Unread
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
