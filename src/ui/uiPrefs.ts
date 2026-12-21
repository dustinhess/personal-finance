/**
 * Remembered UI selections (time ranges, filters, sort order, view toggles, ...).
 *
 * Values live in the SQLite `settings` table under `ui_prefs` (one JSON object). The dashboard
 * payload carries them as `uiPrefs`; App hydrates this module from it and registers a sender that
 * writes changes back through the `app_set_ui_pref` tool.
 *
 * Panels use `usePersistedState(key, fallback, isValid)` in place of `useState`. A stored value
 * that is missing or fails `isValid` falls back to `fallback`, so old defaults still apply.
 * Only persist deliberate selections, never transient state (open modals, typed form text).
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

export type UiPrefValidator<T> = (value: unknown) => value is T;
type Sender = (key: string, value: unknown) => Promise<unknown>;

let prefs: Record<string, unknown> = {};
let hydrated = false;
let sender: Sender | null = null;
const listeners = new Set<() => void>();
/** Keys changed locally whose write has not reached the server yet (server copy is stale). */
const pendingWrites = new Map<string, unknown>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Merges stored prefs from a dashboard payload. Local writes still in flight win. */
export function hydrateUiPrefs(stored: Record<string, unknown> | undefined | null): void {
  if (!stored || typeof stored !== 'object') return;
  const next: Record<string, unknown> = { ...stored };
  for (const [k, v] of pendingWrites) next[k] = v;
  prefs = next;
  hydrated = true;
  for (const fn of [...listeners]) fn();
}

export function isUiPrefsHydrated(): boolean {
  return hydrated;
}

/** Registers the function that saves a pref on the server, and flushes queued writes. */
export function setUiPrefSender(fn: Sender | null): void {
  sender = fn;
  if (fn) for (const key of pendingWrites.keys()) scheduleSend(key, 0);
}

const retryCounts = new Map<string, number>();
const MAX_RETRY_ATTEMPTS = 3;

function scheduleSend(key: string, delayMs = 300): void {
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      if (!sender || !pendingWrites.has(key)) return;
      const value = pendingWrites.get(key);
      sender(key, value)
        .then(() => {
          retryCounts.delete(key);
          if (pendingWrites.get(key) === value) pendingWrites.delete(key);
        })
        .catch(() => {
          // Bounded backoff retry so transient MCP hiccups don't silently drop prefs.
          const attempt = (retryCounts.get(key) ?? 0) + 1;
          retryCounts.set(key, attempt);
          if (attempt <= MAX_RETRY_ATTEMPTS && pendingWrites.has(key)) {
            scheduleSend(key, Math.min(8000, 1000 * 2 ** (attempt - 1)));
          }
        });
    }, delayMs),
  );
}

export function readUiPref<T>(key: string, fallback: T, isValid: UiPrefValidator<T>): T {
  const value = prefs[key];
  return value !== undefined && isValid(value) ? value : fallback;
}

export function writeUiPref(key: string, value: unknown): void {
  prefs = { ...prefs, [key]: value };
  pendingWrites.set(key, value);
  scheduleSend(key);
}

/**
 * Drop-in replacement for `useState` whose value is remembered across visits.
 * Until the user (or code) changes it in this view, it follows the stored value as it hydrates.
 */
export function usePersistedState<T>(
  key: string,
  fallback: T,
  isValid: UiPrefValidator<T>,
): [T, Dispatch<SetStateAction<T>>] {
  const fallbackRef = useRef(fallback);
  const validRef = useRef(isValid);
  validRef.current = isValid;
  const [value, setValue] = useState<T>(() => readUiPref(key, fallback, isValid));
  const valueRef = useRef(value);
  const touchedRef = useRef(false);

  useEffect(() => {
    const onHydrate = () => {
      if (touchedRef.current) return;
      const next = readUiPref(key, fallbackRef.current, validRef.current);
      valueRef.current = next;
      setValue(next);
    };
    listeners.add(onHydrate);
    return () => {
      listeners.delete(onHydrate);
    };
  }, [key]);

  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const next =
        typeof action === 'function' ? (action as (prev: T) => T)(valueRef.current) : action;
      touchedRef.current = true;
      if (Object.is(next, valueRef.current)) return;
      valueRef.current = next;
      setValue(next);
      writeUiPref(key, next);
    },
    [key],
  );

  return [value, set];
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

export function oneOf<const T extends string | number>(
  options: readonly T[],
): UiPrefValidator<T> {
  return (v: unknown): v is T => options.includes(v as T);
}

export const isBool: UiPrefValidator<boolean> = (v): v is boolean => typeof v === 'boolean';

export const isString: UiPrefValidator<string> = (v): v is string =>
  typeof v === 'string' && v.length <= 200;

export const isIsoDateOrEmpty: UiPrefValidator<string> = (v): v is string =>
  v === '' || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v));

/** '' or a YYYY-MM-DD date that is today or later (a remembered past cutoff falls back). */
export const isFutureIsoDateOrEmpty: UiPrefValidator<string> = (v): v is string => {
  if (v === '') return true;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return v >= today;
};

export function nullableIntIn(min: number, max: number): UiPrefValidator<number | null> {
  return (v: unknown): v is number | null =>
    v === null || (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max);
}

export function sortState<F extends string>(
  fields: readonly F[],
): UiPrefValidator<{ field: F; dir: 'asc' | 'desc' }> {
  return (v: unknown): v is { field: F; dir: 'asc' | 'desc' } => {
    if (!v || typeof v !== 'object') return false;
    const o = v as { field?: unknown; dir?: unknown };
    return fields.includes(o.field as F) && (o.dir === 'asc' || o.dir === 'desc');
  };
}
