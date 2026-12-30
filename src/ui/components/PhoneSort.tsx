import React from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';

/**
 * Phone stand-in for a sortable table's header row. `onSort` is the table's own header handler:
 * a new column picks its default direction and the current one flips it.
 */
export function PhoneSort<F extends string>({
  options,
  field,
  dir,
  onSort,
}: {
  options: ReadonlyArray<readonly [F, string]>;
  field: F;
  dir: 'asc' | 'desc';
  onSort: (field: F) => void;
}) {
  const known = options.some(([value]) => value === field);
  return (
    <div className="pf-phone-sort">
      <label>
        Sort by
        <select className="pf-select" value={known ? field : ''} onChange={(e) => onSort(e.target.value as F)}>
          {!known && <option value="">Default</option>}
          {options.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {known && (
        <button type="button" className="pf-btn pf-btn-sm" onClick={() => onSort(field)}>
          {dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
          {dir === 'asc' ? 'Ascending' : 'Descending'}
        </button>
      )}
    </div>
  );
}
