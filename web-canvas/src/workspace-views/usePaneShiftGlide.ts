import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

export const DEFAULT_PANE_GLIDE_MS = 280;
export const DEFAULT_PANE_GLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

export interface UsePaneShiftGlideOptions {
  /** Container wrapping the shifting canvas column (e.g. `<main>`). */
  containerRef: RefObject<HTMLElement | null>;
  /**
   * Optional inner selector (e.g. `.vn-editor-prose`) whose horizontal position
   * glides via GPU-only `translate3d` while the outer scroll container & scrollbar
   * remain flush at the column edge. Falls back to `containerRef.current`.
   */
  targetSelector?: string;
  /** Changes to this key (e.g. `${sessionSidebarOpen}:${studioRailOpen}`) trigger FLIP glide. */
  layoutKey: string;
  /** Changes to this key (e.g. active view or lecture id) resnap baseline without animating. */
  resetKey?: string;
  /** Disable glide on compact/mobile viewports where drawers float over the canvas. */
  enabled?: boolean;
  /** Glide duration in ms (defaults to 280ms Apple split-view curve). */
  durationMs?: number;
  /** CSS timing function (defaults to `cubic-bezier(0.22, 1, 0.36, 1)`). */
  easing?: string;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** Extracts horizontal translation (px) from a computed CSS `transform` value. */
export function parseTranslateX(transformValue: string): number {
  if (!transformValue || transformValue === 'none') return 0;

  const matrix3dMatch = transformValue.match(/^matrix3d\(([^)]+)\)$/);
  if (matrix3dMatch) {
    const parts = matrix3dMatch[1]!.split(',').map((part) => Number.parseFloat(part.trim()));
    const tx = parts[12];
    return typeof tx === 'number' && Number.isFinite(tx) ? tx : 0;
  }

  const matrixMatch = transformValue.match(/^matrix\(([^)]+)\)$/);
  if (matrixMatch) {
    const parts = matrixMatch[1]!.split(',').map((part) => Number.parseFloat(part.trim()));
    const tx = parts[4];
    return typeof tx === 'number' && Number.isFinite(tx) ? tx : 0;
  }

  const translateMatch = transformValue.match(/translate(?:3d|X)\(\s*(-?[\d.]+)px/);
  if (translateMatch) {
    const tx = Number.parseFloat(translateMatch[1]!);
    return Number.isFinite(tx) ? tx : 0;
  }

  return 0;
}

/** Computes the FLIP horizontal inversion offset needed so content starts at its prior screen X. */
export function computePaneFlipDelta(prevVisualX: number, nextLayoutX: number): number {
  if (!Number.isFinite(prevVisualX) || !Number.isFinite(nextLayoutX)) return 0;
  const delta = prevVisualX - nextLayoutX;
  return Math.abs(delta) < 0.5 ? 0 : Math.round(delta * 100) / 100;
}

function resolveGlideTarget(
  container: HTMLElement | null,
  targetSelector?: string,
): HTMLElement | null {
  if (!container) return null;
  if (targetSelector) {
    const inner = container.querySelector<HTMLElement>(targetSelector);
    if (inner) return inner;
  }
  return container;
}

/**
 * GPU-composited FLIP horizontal glide for split-pane sidebar / rail toggles.
 * Never transitions `width` or `left` (100% UX-8 safe); only animates `transform: translate3d`.
 */
export function usePaneShiftGlide({
  containerRef,
  targetSelector,
  layoutKey,
  resetKey = '',
  enabled = true,
  durationMs = DEFAULT_PANE_GLIDE_MS,
  easing = DEFAULT_PANE_GLIDE_EASING,
}: UsePaneShiftGlideOptions): void {
  const prevLayoutKeyRef = useRef<string | null>(null);
  const prevResetKeyRef = useRef<string>(resetKey);
  const prevTargetRef = useRef<HTMLElement | null>(null);
  const prevXRef = useRef<number | null>(null);
  const animatingRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (!container) return;

    const syncBaseline = () => {
      if (animatingRef.current) return;
      const target = resolveGlideTarget(containerRef.current, targetSelector);
      if (!target) return;
      prevTargetRef.current = target;
      prevXRef.current = target.getBoundingClientRect().left;
    };

    const handleResize = () => syncBaseline();
    window.addEventListener('resize', handleResize);

    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncBaseline) : null;
    observer?.observe(container);

    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };
  }, [containerRef, enabled, targetSelector, resetKey]);

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    const container = containerRef.current;
    const target = resolveGlideTarget(container, targetSelector);
    const resetChanged = prevResetKeyRef.current !== resetKey;
    const layoutChanged = prevLayoutKeyRef.current !== null && prevLayoutKeyRef.current !== layoutKey;
    prevResetKeyRef.current = resetKey;
    prevLayoutKeyRef.current = layoutKey;

    if (!enabled || !target) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      prevTargetRef.current = target;
      prevXRef.current = target ? target.getBoundingClientRect().left : null;
      return;
    }

    if (resetChanged || !layoutChanged || prevTargetRef.current !== target || prevXRef.current === null) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      prevTargetRef.current = target;
      prevXRef.current = target.getBoundingClientRect().left;
      return;
    }

    const inFlightTx = animatingRef.current
      ? parseTranslateX(window.getComputedStyle(target).transform || target.style.transform)
      : 0;
    const prevVisualX = prevXRef.current + inFlightTx;

    cleanupRef.current?.();
    cleanupRef.current = null;

    target.style.transition = '';
    target.style.transform = '';
    target.style.willChange = '';

    const nextLayoutX = target.getBoundingClientRect().left;
    prevXRef.current = nextLayoutX;

    const deltaX = computePaneFlipDelta(prevVisualX, nextLayoutX);
    if (prefersReducedMotion() || Math.abs(deltaX) < 1) {
      return;
    }

    let rafId: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const clearInlineStyles = (syncAfterClear = false) => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      target.removeEventListener('transitionend', handleTransitionEnd);
      animatingRef.current = false;
      target.style.transition = '';
      target.style.transform = '';
      target.style.willChange = '';
      if (syncAfterClear) {
        prevXRef.current = target.getBoundingClientRect().left;
      }
      if (cleanupRef.current === cancelCurrent) {
        cleanupRef.current = null;
      }
    };

    const cancelCurrent = () => clearInlineStyles(false);

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== target || event.propertyName !== 'transform') return;
      clearInlineStyles(true);
    };

    cleanupRef.current = cancelCurrent;
    animatingRef.current = true;

    // FLIP Invert synchronously before paint
    target.style.transition = 'none';
    target.style.transform = `translate3d(${deltaX}px, 0, 0)`;
    target.style.willChange = 'transform';
    void target.getBoundingClientRect();

    // FLIP Play on next frame with GPU-only transform transition
    target.addEventListener('transitionend', handleTransitionEnd);
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      target.style.transition = `transform ${durationMs}ms ${easing}`;
      target.style.transform = 'translate3d(0, 0, 0)';
    });
    fallbackTimer = setTimeout(() => clearInlineStyles(true), durationMs + 80);
  }, [containerRef, durationMs, easing, enabled, layoutKey, resetKey, targetSelector]);
}
