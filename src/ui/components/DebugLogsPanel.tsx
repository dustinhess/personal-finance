/**
 * System Alerts > Debug & Logs.
 *
 * Toggle verbose debug logging, browse recent server events (tool calls, outgoing HTTP
 * calls, sync runs, console warnings/errors) and export them. Everything shown here is
 * redacted on the server before it is stored (see src/server/debugLog.ts).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bug, ChevronDown, ChevronRight, Download, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { isBool, oneOf, usePersistedState } from '../uiPrefs.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type LogCategory = 'tool' | 'http' | 'sync' | 'system';

interface LogEntry {
  id: number;
  ts: string;
  level: LogLevel;
  category: LogCategory;
  message: string;
  durationMs?: number;
  details?: unknown;
}

interface LogStats {
  total: number;
  byLevel: Record<LogLevel, number>;
  byCategory: Record<LogCategory, number>;
}

interface DebugLogsPanelProps {
  callServerTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: (kind: 'info' | 'warn' | 'error', text: string) => void;
}

type LevelFilter = 'all' | 'warn' | 'error';
type CategoryFilter = 'all' | LogCategory;
type ExportFormat = 'txt' | 'jsonl';

const CATEGORY_LABELS: Record<LogCategory, string> = {
  tool: 'Tool calls',
  http: 'HTTP calls',
  sync: 'Sync',
  system: 'System',
};

const LEVEL_BADGE: Record<LogLevel, string> = {
  error: 'pf-badge pf-badge-danger',
  warn: 'pf-badge pf-badge-warn',
  info: 'pf-badge pf-badge-indigo',
  debug: 'pf-badge pf-badge-neutral',
};

const AUTO_REFRESH_MS = 5000;

function levelsFor(filter: LevelFilter): LogLevel[] | undefined {
  if (filter === 'error') return ['error'];
  if (filter === 'warn') return ['warn', 'error'];
  return undefined;
}

function fmtTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const DebugLogsPanel: React.FC<DebugLogsPanelProps> = ({ callServerTool, notify }) => {
  const [levelFilter, setLevelFilter] = usePersistedState<LevelFilter>(
    'debugLogs.level',
    'all',
    oneOf<LevelFilter>(['all', 'warn', 'error']),
  );
  const [categoryFilter, setCategoryFilter] = usePersistedState<CategoryFilter>(
    'debugLogs.category',
    'all',
    oneOf<CategoryFilter>(['all', 'tool', 'http', 'sync', 'system']),
  );
  const [autoRefresh, setAutoRefresh] = usePersistedState<boolean>('debugLogs.autoRefresh', false, isBool);
  const [exportFormat, setExportFormat] = usePersistedState<ExportFormat>(
    'debugLogs.exportFormat',
    'txt',
    oneOf<ExportFormat>(['txt', 'jsonl']),
  );

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [matched, setMatched] = useState(0);
  const [stats, setStats] = useState<LogStats | null>(null);
  const [logFile, setLogFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [lastSavedPath, setLastSavedPath] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const filterArgs = useMemo(() => {
    const args: Record<string, unknown> = {};
    const levels = levelsFor(levelFilter);
    if (levels) args.levels = levels;
    if (categoryFilter !== 'all') args.categories = [categoryFilter];
    if (debouncedSearch) args.search = debouncedSearch;
    return args;
  }, [levelFilter, categoryFilter, debouncedSearch]);

  const applyStatus = useCallback((res: Record<string, unknown>) => {
    if (typeof res.enabled === 'boolean') setEnabled(res.enabled);
    if (res.stats && typeof res.stats === 'object') setStats(res.stats as LogStats);
    if (typeof res.logFile === 'string') setLogFile(res.logFile);
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      const reqId = ++reqIdRef.current;
      if (!quiet) setLoading(true);
      try {
        const res = await callServerTool('app_get_debug_logs', { ...filterArgs, limit: 300 });
        if (reqId !== reqIdRef.current) return;
        applyStatus(res);
        setEntries(Array.isArray(res.entries) ? (res.entries as LogEntry[]) : []);
        setMatched(typeof res.matched === 'number' ? res.matched : 0);
        setError(null);
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [applyStatus, callServerTool, filterArgs],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const t = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load(true);
    }, AUTO_REFRESH_MS);
    return () => clearInterval(t);
  }, [autoRefresh, load]);

  useEffect(() => {
    if (!confirmClear) return;
    const t = setTimeout(() => setConfirmClear(false), 4000);
    return () => clearTimeout(t);
  }, [confirmClear]);

  const toggleDebug = useCallback(async () => {
    if (enabled === null) return;
    setToggling(true);
    try {
      const res = await callServerTool('app_set_debug_logging', { enabled: !enabled });
      applyStatus(res);
      notify('info', `Debug logging ${!enabled ? 'enabled' : 'disabled'}.`);
      await load(true);
    } catch (err) {
      notify('error', `Could not change debug logging: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setToggling(false);
    }
  }, [applyStatus, callServerTool, enabled, load, notify]);

  const clearLogs = useCallback(async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    try {
      const res = await callServerTool('app_clear_debug_logs', {});
      applyStatus(res);
      setExpanded(new Set());
      await load(true);
      notify('info', 'Debug log cleared.');
    } catch (err) {
      notify('error', `Clear failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [applyStatus, callServerTool, confirmClear, load, notify]);

  const exportLogs = useCallback(async () => {
    setExporting(true);
    try {
      const res = await callServerTool('app_export_debug_logs', { ...filterArgs, format: exportFormat });
      const content = typeof res.content === 'string' ? res.content : '';
      const fileName = typeof res.fileName === 'string' ? res.fileName : `debug-log.${exportFormat}`;
      const savedPath = typeof res.path === 'string' ? res.path : null;
      const count = typeof res.entryCount === 'number' ? res.entryCount : 0;
      if (content) {
        // Browser download as well, for hosts that allow it from the app frame.
        try {
          const blob = new Blob([content], {
            type: exportFormat === 'jsonl' ? 'application/x-ndjson;charset=utf-8;' : 'text/plain;charset=utf-8;',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
          // The saved file on disk is the reliable copy.
        }
      }
      setLastSavedPath(savedPath);
      if (savedPath) notify('info', `Exported ${count} log entries to ${savedPath}`);
      else if (content) notify('info', `Exported ${count} log entries as ${fileName}`);
      else notify('error', 'Export could not be saved to disk.');
    } catch (err) {
      notify('error', `Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }, [callServerTool, exportFormat, filterArgs, notify]);

  const toggleExpanded = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Debug mode */}
      <section className="pf-card">
        <div className="pf-alerts-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bug size={16} />
              <h2 className="pf-card-title" style={{ margin: 0 }}>
                Debugging
              </h2>
            </div>
            <span className={enabled ? 'pf-badge pf-badge-live' : 'pf-badge pf-badge-neutral'}>
              {enabled === null ? 'Loading…' : enabled ? 'Debug logging on' : 'Debug logging off'}
            </span>
          </div>
          <button
            type="button"
            className={`pf-btn pf-btn-sm ${enabled ? '' : 'pf-btn-primary'}`}
            disabled={enabled === null || toggling}
            onClick={() => void toggleDebug()}
          >
            {enabled ? 'Disable debug logging' : 'Enable debug logging'}
          </button>
        </div>
        <div style={{ fontSize: 12.5, opacity: 0.8, marginTop: 10, lineHeight: 1.5 }}>
          When on, every tool call (dashboard and assistant), outgoing HTTP request (SimpleFIN, price
          quotes) and sync run is logged with timing. Warnings and errors are always logged.
        </div>
        <div
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.75, marginTop: 8 }}
        >
          <ShieldCheck size={13} />
          SimpleFIN tokens, access URLs, passwords and full account numbers are redacted before anything
          is stored or exported.
        </div>
        {logFile && (
          <div style={{ fontSize: 11.5, opacity: 0.6, marginTop: 6, wordBreak: 'break-all' }}>
            Log file: {logFile}
          </div>
        )}
      </section>

      {/* Log viewer */}
      <section className="pf-card">
        <div className="pf-alerts-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2 className="pf-card-title" style={{ margin: 0 }}>
              System Logs &amp; Calls
            </h2>
            {stats && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
                <span className="pf-pill">
                  <strong>{stats.total}</strong>&nbsp;Entries
                </span>
                <span className="pf-pill">
                  <strong>{stats.byLevel.error}</strong>&nbsp;Errors
                </span>
                <span className="pf-pill">
                  <strong>{stats.byLevel.warn}</strong>&nbsp;Warnings
                </span>
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
              Auto-refresh
            </label>
            <button type="button" className="pf-btn pf-btn-sm" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={13} /> Refresh
            </button>
            <select
              className="pf-select"
              style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
              value={exportFormat}
              aria-label="Export format"
              onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
            >
              <option value="txt">Text (.txt)</option>
              <option value="jsonl">JSON Lines (.jsonl)</option>
            </select>
            <button
              type="button"
              className="pf-btn pf-btn-sm pf-btn-primary"
              disabled={exporting || matched === 0}
              onClick={() => void exportLogs()}
              title="Exports the entries matching the current filters"
            >
              <Download size={13} /> {exporting ? 'Exporting…' : 'Export'}
            </button>
            <button
              type="button"
              className={`pf-btn pf-btn-sm ${confirmClear ? 'pf-btn-danger' : ''}`}
              disabled={!stats || stats.total === 0}
              onClick={() => void clearLogs()}
            >
              <Trash2 size={13} /> {confirmClear ? 'Click again to clear' : 'Clear'}
            </button>
          </div>
        </div>

        {lastSavedPath && (
          <div style={{ fontSize: 11.5, opacity: 0.7, marginTop: 8, wordBreak: 'break-all' }}>
            Last export: {lastSavedPath}
          </div>
        )}

        {/* Filters */}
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
          <div className="pf-stp-window-group" role="group" aria-label="Log category filter">
            {(
              [
                { id: 'all', label: 'All' },
                ...(['tool', 'http', 'sync', 'system'] as LogCategory[]).map((c) => ({
                  id: c,
                  label: `${CATEGORY_LABELS[c]}${stats ? ` (${stats.byCategory[c]})` : ''}`,
                })),
              ] as Array<{ id: CategoryFilter; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`pf-btn pf-btn-sm ${categoryFilter === opt.id ? 'pf-btn-primary' : ''}`}
                onClick={() => setCategoryFilter(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div className="pf-stp-window-group" role="group" aria-label="Log level filter">
              {(
                [
                  { id: 'all', label: 'All levels' },
                  { id: 'warn', label: 'Warnings+' },
                  { id: 'error', label: 'Errors' },
                ] as Array<{ id: LevelFilter; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`pf-btn pf-btn-sm ${levelFilter === opt.id ? 'pf-btn-primary' : ''}`}
                  onClick={() => setLevelFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <input
              className="pf-input pf-debug-log-search"
              placeholder="Search logs…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search logs"
            />
          </div>
        </div>
      </section>

      {error && (
        <section className="pf-card pf-alert pf-alert-danger" style={{ fontSize: 12.5 }}>
          Could not load logs: {error}
        </section>
      )}

      {entries.length === 0 && !loading && !error ? (
        <section className="pf-card" style={{ textAlign: 'center', padding: '28px 16px' }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>No log entries</div>
          <div style={{ fontSize: 12.5, opacity: 0.75 }}>
            {stats && stats.total > 0
              ? `None of the ${stats.total} stored entries match the current filters.`
              : enabled
                ? 'Nothing has been logged yet.'
                : 'Enable debug logging to record tool and HTTP calls. Errors appear here automatically.'}
          </div>
        </section>
      ) : (
        <section className="pf-card pf-debug-logs-card">
          <div className="pf-table-wrap" tabIndex={0} role="region" aria-label="System logs and calls">
            <table className="pf-table pf-stack pf-debug-logs" style={{ fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={{ width: 18 }} />
                  <th style={{ whiteSpace: 'nowrap' }}>Time</th>
                  <th>Level</th>
                  <th>Type</th>
                  <th>Message</th>
                  <th style={{ textAlign: 'right' }}>Duration</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => {
                  const isOpen = expanded.has(e.id);
                  const hasDetails = e.details !== undefined && e.details !== null;
                  return (
                    <React.Fragment key={e.id}>
                      <tr
                        className={`pf-debug-log-row${hasDetails ? ' pf-table-row-clickable' : ''}${isOpen ? ' pf-debug-log-row-open' : ''}`}
                        onClick={hasDetails ? () => toggleExpanded(e.id) : undefined}
                      >
                        <td className="pf-debug-log-chevron">
                          {hasDetails ? isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}
                        </td>
                        <td className="pf-debug-log-time" style={{ whiteSpace: 'nowrap', opacity: 0.8 }}>
                          {fmtTime(e.ts)}
                        </td>
                        <td className="pf-debug-log-level">
                          <span className={LEVEL_BADGE[e.level]}>{e.level}</span>
                        </td>
                        <td className="pf-debug-log-type" style={{ whiteSpace: 'nowrap' }}>
                          {CATEGORY_LABELS[e.category]}
                        </td>
                        <td className="pf-debug-log-message" style={{ wordBreak: 'break-word' }}>
                          {e.message}
                        </td>
                        <td
                          className="pf-debug-log-duration"
                          style={{ textAlign: 'right', whiteSpace: 'nowrap', opacity: 0.8 }}
                        >
                          {e.durationMs !== undefined ? `${e.durationMs} ms` : ''}
                        </td>
                      </tr>
                      {isOpen && hasDetails && (
                        <tr className="pf-debug-log-details-row">
                          <td className="pf-debug-log-details-spacer" />
                          <td colSpan={5} className="pf-debug-log-details-cell">
                            <pre className="pf-debug-log-pre">{JSON.stringify(e.details, null, 2)}</pre>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {matched > entries.length && (
            <div style={{ fontSize: 12, opacity: 0.7, padding: '8px 12px' }}>
              Showing the newest {entries.length} of {matched} matching entries. Export includes all of them.
            </div>
          )}
        </section>
      )}
    </div>
  );
};
