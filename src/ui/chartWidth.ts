import { useCallback, useState } from 'react';

/**
 * Measures the element a chart sits in, so the SVG can be drawn at its real width. A fixed-width
 * viewBox scales the labels down to a few pixels on a phone.
 */
export function useChartWidth(fallback: number): [(node: HTMLElement | null) => (() => void) | void, number] {
  const [width, setWidth] = useState(fallback);
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    const measure = () => {
      if (node.clientWidth > 0) setWidth(node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}
