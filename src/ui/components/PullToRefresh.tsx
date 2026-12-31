/**
 * Touch pull-down-to-refresh indicator for mobile / installed PWA views.
 *
 * Renders a collapsible status bar at the top of `.pf-shell` and listens for
 * single-finger downward drags while scrolled to the top of the page.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, RefreshCw } from 'lucide-react';

const START_DEADZONE_PX = 10;
const DAMPING = 0.45;
const PULL_THRESHOLD_PX = 52;
const MAX_PULL_PX = 84;
const REFRESH_HOLD_PX = 48;

const IGNORED_TARGET_SELECTOR =
  '.pf-modal, dialog[open], .pf-menu-list, .pf-combobox-list, input, textarea, select, [contenteditable="true"]';

function getPageScrollTop(): number {
  return window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
}

function hasScrolledAncestor(target: EventTarget | null): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight + 1 &&
      node.scrollTop > 0
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export interface PullToRefreshProps {
  /** Called when the user pulls past the threshold and releases. */
  onRefresh: () => Promise<unknown>;
  /** When true, new pull gestures are ignored (e.g., a refresh or sync is already running). */
  disabled?: boolean;
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({ onRefresh, disabled = false }) => {
  const [pullDist, setPullDist] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const armedRef = useRef(false);
  const pullingRef = useRef(false);
  const refreshingRef = useRef(false);
  const startXRef = useRef(0);
  const startYRef = useRef(0);
  const pullDistRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      armedRef.current = false;
      pullingRef.current = false;
      if (refreshingRef.current || disabledRef.current) return;
      if (e.touches.length !== 1) return;
      if (getPageScrollTop() > 0) return;

      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(IGNORED_TARGET_SELECTOR)) return;
      if (hasScrolledAncestor(e.target)) return;

      armedRef.current = true;
      startXRef.current = e.touches[0].clientX;
      startYRef.current = e.touches[0].clientY;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!armedRef.current || refreshingRef.current) return;
      if (e.touches.length !== 1) {
        armedRef.current = false;
        pullingRef.current = false;
        pullDistRef.current = 0;
        setPullDist(0);
        return;
      }

      const touch = e.touches[0];
      const dx = touch.clientX - startXRef.current;
      const dy = touch.clientY - startYRef.current;

      if (!pullingRef.current) {
        // Bail early on upward scroll or horizontal swipes so normal scrolling stays native.
        if (dy <= 0 || Math.abs(dx) > dy * 0.85) {
          armedRef.current = false;
          return;
        }
        if (dy < START_DEADZONE_PX) return;
        if (getPageScrollTop() > 0) {
          armedRef.current = false;
          return;
        }
        pullingRef.current = true;
      }

      if (dy <= 0) {
        pullDistRef.current = 0;
        setPullDist(0);
        return;
      }

      if (e.cancelable) e.preventDefault();
      const damped = Math.min(MAX_PULL_PX, Math.round(dy * DAMPING));
      pullDistRef.current = damped;
      setPullDist(damped);
    };

    const finishPull = (cancelled: boolean) => {
      const wasPulling = pullingRef.current;
      const distance = pullDistRef.current;
      armedRef.current = false;
      pullingRef.current = false;

      if (!wasPulling) return;

      if (!cancelled && distance >= PULL_THRESHOLD_PX && !refreshingRef.current && !disabledRef.current) {
        refreshingRef.current = true;
        pullDistRef.current = REFRESH_HOLD_PX;
        setRefreshing(true);
        setPullDist(REFRESH_HOLD_PX);
        Promise.resolve()
          .then(() => onRefreshRef.current())
          .finally(() => {
            refreshingRef.current = false;
            pullDistRef.current = 0;
            if (mountedRef.current) {
              setRefreshing(false);
              setPullDist(0);
            }
          });
      } else {
        pullDistRef.current = 0;
        setPullDist(0);
      }
    };

    const onTouchEnd = () => finishPull(false);
    const onTouchCancel = () => finishPull(true);

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchCancel);
    };
  }, []);

  const ready = !refreshing && pullDist >= PULL_THRESHOLD_PX;
  const active = refreshing || pullDist > 0;
  const label = refreshing ? 'Refreshing…' : ready ? 'Release to refresh' : 'Pull to refresh';

  return (
    <div
      className={`pf-ptr${active ? ' pf-ptr-active' : ''}${ready ? ' pf-ptr-ready' : ''}${refreshing ? ' pf-ptr-refreshing' : active ? ' pf-ptr-pulling' : ''}`}
      style={{ height: pullDist }}
      data-ptr-state={refreshing ? 'refreshing' : ready ? 'ready' : pullDist > 0 ? 'pulling' : 'idle'}
      aria-hidden={!active}
    >
      <div className="pf-ptr-inner" role={refreshing ? 'status' : undefined} aria-live={refreshing ? 'polite' : undefined}>
        {refreshing ? (
          <RefreshCw size={15} className="pf-spin" aria-hidden="true" />
        ) : (
          <ArrowDown size={15} className="pf-ptr-arrow" aria-hidden="true" />
        )}
        <span>{label}</span>
      </div>
    </div>
  );
};
