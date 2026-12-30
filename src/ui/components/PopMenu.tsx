import React, { useEffect, useRef, useState } from 'react';

export interface PopMenuItem {
  key: string;
  label: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  current?: boolean;
}

/** A button that opens a short list of actions. Closes on a choice, Escape or a tap outside. */
export function PopMenu({
  items,
  button,
  buttonClass,
  label,
  className,
  up,
}: {
  items: PopMenuItem[];
  button: React.ReactNode;
  buttonClass: string;
  label: string;
  className?: string;
  up?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div className={`pf-menu ${className ?? ''}`} ref={root}>
      <button
        type="button"
        ref={trigger}
        className={buttonClass}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {button}
      </button>
      {open && (
        <div className={`pf-menu-list ${up ? 'pf-menu-up' : ''}`}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              disabled={item.disabled}
              aria-current={item.current ? 'page' : undefined}
              onClick={() => {
                setOpen(false);
                // Focus returns here, so a panel opened by the choice can hand it back.
                trigger.current?.focus();
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
