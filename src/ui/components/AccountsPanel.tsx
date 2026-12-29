/**
 * Pop-in panel holding Manage Accounts, styled like the sign-in shell's Access panel.
 * The Access panel lives in the parent page (src/server/httpServer.ts); this one is inside the dashboard.
 */

import React, { useEffect, useRef, useState } from 'react';

interface AccountsPanelProps {
  title: string;
  /** True while a form holds typed input that closing would throw away. */
  dirtyRef: React.RefObject<boolean>;
  onClose: () => void;
  /** Result messages; kept in the pinned header so they show wherever the panel is scrolled. */
  notice?: React.ReactNode;
  /** Lets the Back button ask to close, with the same discard question as Done. */
  closeRef?: React.RefObject<(() => void) | null>;
  children: React.ReactNode;
}

export const AccountsPanel: React.FC<AccountsPanelProps> = ({ title, dirtyRef, onClose, notice, closeRef, children }) => {
  // Asked inside the panel: sandboxed MCP hosts block window.confirm().
  const [confirming, setConfirming] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const requestClose = () => (dirtyRef.current ? setConfirming(true) : onClose());

  useEffect(() => {
    if (closeRef) closeRef.current = requestClose;
  });

  // Lock the page behind (keeping its scroll position), move focus in and restore it on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = 'hidden';
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      root.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  // Escape closes, unless an inline editor already used it to revert.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (confirming) setConfirming(false);
      else requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <div
      className="pf-panel-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pf-panel-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div className="pf-panel" ref={panelRef} tabIndex={-1}>
        <div className="pf-panel-header">
          <div className="pf-panel-title-row">
            <h2 id="pf-panel-title">{title}</h2>
            <button type="button" className="pf-panel-done" onClick={requestClose}>
              Done
            </button>
          </div>
          {notice}
          {confirming && (
            <div className="pf-banner pf-banner-warn" role="alert">
              <div>You have unsaved changes. Close and discard them?</div>
              <div className="pf-panel-confirm-actions">
                <button type="button" className="pf-btn pf-btn-sm" onClick={() => setConfirming(false)}>
                  Keep editing
                </button>
                <button type="button" className="pf-btn pf-btn-sm" onClick={onClose}>
                  Discard
                </button>
              </div>
            </div>
          )}
        </div>
        {children}
      </div>
    </div>
  );
};
