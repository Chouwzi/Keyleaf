import { useEffect, useRef, useState, type RefObject } from 'react';

export function useMeasuredChartWidth(initialWidth: number): {
  containerRef: RefObject<HTMLDivElement | null>;
  measuredWidth: number;
} {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(initialWidth);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const syncWidth = () => {
      const w = node.getBoundingClientRect().width;
      if (w > 120) setMeasuredWidth(Math.round(w));
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return { containerRef, measuredWidth };
}
