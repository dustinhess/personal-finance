/**
 * Reusable searchable Category Combobox with inline custom category creation.
 *
 * Mirrors the `.pf-combobox` UX used in `DetailModal` so users can pick an
 * existing category or type a new custom category name in any form.
 */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ManagedCategory } from '../../server/types.js';

interface CategoryComboboxProps {
  value: string;
  onChange: (next: string) => void;
  options: string[];
  managedCategories?: ManagedCategory[];
  placeholder?: string;
  maxLength?: number;
}

export const CategoryCombobox: React.FC<CategoryComboboxProps> = ({
  value,
  onChange,
  options,
  managedCategories,
  placeholder = 'Type or pick a category...',
  maxLength = 60,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [queryDirty, setQueryDirty] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!menuOpen) return;
    const updatePos = () => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const flipUp = spaceBelow < 180 && rect.top > spaceBelow;
      setMenuStyle({
        position: 'fixed',
        left: rect.left,
        width: Math.max(rect.width, 180),
        zIndex: 1300,
        ...(flipUp
          ? { bottom: window.innerHeight - rect.top + 4, top: 'auto' }
          : { top: rect.bottom + 4, bottom: 'auto' }),
      });
    };
    updatePos();
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setQueryDirty(false);
        setActiveIndex(-1);
      }
    };
    const onScrollOrResize = () => updatePos();
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [menuOpen]);

  const colorMap = useMemo(
    () => new Map((managedCategories ?? []).map((c) => [c.name, c.color])),
    [managedCategories],
  );

  const trimmed = value.trim();
  const query = queryDirty ? trimmed.toLowerCase() : '';
  const filtered = useMemo(
    () => (query ? options.filter((c) => c.toLowerCase().includes(query)) : options),
    [options, query],
  );
  const exactMatch =
    trimmed.length > 0 && options.some((c) => c.toLowerCase() === trimmed.toLowerCase());
  const canCreate = Boolean(trimmed && !exactMatch);
  const itemCount = filtered.length + (canCreate ? 1 : 0);

  return (
    <div className="pf-combobox" ref={containerRef}>
      <input
        className="pf-input"
        type="text"
        role="combobox"
        aria-expanded={menuOpen}
        aria-autocomplete="list"
        aria-controls={menuOpen ? listboxId : undefined}
        aria-activedescendant={
          menuOpen && activeIndex >= 0 && activeIndex < itemCount
            ? `${listboxId}-opt-${activeIndex}`
            : undefined
        }
        placeholder={placeholder}
        maxLength={maxLength}
        value={value}
        onFocus={() => {
          setMenuOpen(true);
          setQueryDirty(false);
          setActiveIndex(-1);
        }}
        onClick={() => {
          setMenuOpen(true);
          setQueryDirty(false);
          setActiveIndex(-1);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          setQueryDirty(true);
          setMenuOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && menuOpen) {
            // Prevent Escape from bubbling to parent modal window keydown listeners.
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopPropagation();
            setMenuOpen(false);
            setQueryDirty(false);
            setActiveIndex(-1);
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!menuOpen) {
              setMenuOpen(true);
              setActiveIndex(itemCount > 0 ? 0 : -1);
            } else if (itemCount > 0) {
              setActiveIndex((prev) => (prev + 1) % itemCount);
            }
          } else if (e.key === 'ArrowUp' && menuOpen && itemCount > 0) {
            e.preventDefault();
            setActiveIndex((prev) => (prev <= 0 ? itemCount - 1 : prev - 1));
          } else if (e.key === 'Enter' && menuOpen) {
            e.preventDefault();
            if (activeIndex >= 0 && activeIndex < filtered.length) {
              onChange(filtered[activeIndex]);
            } else if (trimmed) {
              onChange(trimmed);
            }
            setMenuOpen(false);
            setQueryDirty(false);
            setActiveIndex(-1);
          }
        }}
      />
      {menuOpen && (
        <div id={listboxId} className="pf-combobox-menu" role="listbox" style={menuStyle}>
          {filtered.map((c, idx) => (
            <button
              key={c}
              id={`${listboxId}-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={c.toLowerCase() === trimmed.toLowerCase() || idx === activeIndex}
              className={`pf-combobox-item ${
                c.toLowerCase() === trimmed.toLowerCase() || idx === activeIndex ? 'active' : ''
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(c);
                setMenuOpen(false);
                setQueryDirty(false);
                setActiveIndex(-1);
              }}
            >
              <span
                className="pf-cat-dot"
                style={{ background: colorMap.get(c) ?? '#6b7280' }}
              />
              <span>{c}</span>
            </button>
          ))}
          {canCreate && (
            <button
              id={`${listboxId}-opt-${filtered.length}`}
              type="button"
              role="option"
              aria-selected={activeIndex === filtered.length}
              className={`pf-combobox-item pf-combobox-create ${
                activeIndex === filtered.length ? 'active' : ''
              }`}
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(trimmed);
                setMenuOpen(false);
                setQueryDirty(false);
                setActiveIndex(-1);
              }}
            >
              + Use custom category &ldquo;{trimmed}&rdquo;
            </button>
          )}
          {filtered.length === 0 && !trimmed && (
            <div className="pf-combobox-empty">No categories available</div>
          )}
        </div>
      )}
    </div>
  );
};
