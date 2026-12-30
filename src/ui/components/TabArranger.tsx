import React, { useEffect, useRef } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';

/** How many sections sit in the phone's bottom bar; the rest are under More. */
export const BAR_TABS = 4;

/** Reorders the sections by tapping, because touch screens cannot drag the tabs. */
export function TabArranger<T extends string>({
  order,
  labels,
  onChange,
  onClose,
}: {
  order: T[];
  labels: Record<T, string>;
  onChange: (order: T[]) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);

  const move = (index: number, by: number) => {
    const next = [...order];
    [next[index], next[index + by]] = [next[index + by], next[index]];
    onChange(next);
  };

  return (
    <dialog className="pf-arrange" ref={dialog} aria-label="Arrange tabs" onClose={onClose}>
      <h2 className="pf-modal-title">Arrange tabs</h2>
      <ol>
        {order.map((id, index) => (
          <React.Fragment key={id}>
            {(index === 0 || index === BAR_TABS) && (
              <li className="pf-arrange-head" role="presentation">
                {index === 0 ? 'Bottom bar' : 'Under More'}
              </li>
            )}
            <li>
              <span>{labels[id]}</span>
              <button type="button" className="pf-btn pf-btn-sm" aria-label={`Move ${labels[id]} up`} disabled={index === 0} onClick={() => move(index, -1)}>
                <ArrowUp size={14} />
              </button>
              <button type="button" className="pf-btn pf-btn-sm" aria-label={`Move ${labels[id]} down`} disabled={index === order.length - 1} onClick={() => move(index, 1)}>
                <ArrowDown size={14} />
              </button>
            </li>
          </React.Fragment>
        ))}
      </ol>
      <button type="button" className="pf-btn pf-btn-sm pf-btn-primary" onClick={() => dialog.current?.close()}>
        Done
      </button>
    </dialog>
  );
}
