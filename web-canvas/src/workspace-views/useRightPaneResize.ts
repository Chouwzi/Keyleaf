import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export interface RightPaneResizeOptions {
  enabled: boolean;
  storageKey: string;
  minWidth: number;
  maxWidth: number;
  resolveDefaultWidth: (viewportWidth: number) => number;
  resolveMaxWidth?: (viewportWidth: number) => number;
}

export interface RightPaneResizeResult {
  width: number;
  minWidth: number;
  maxWidth: number;
  isResizing: boolean;
  handlePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  endPointerDrag: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handleDoubleClick: () => void;
  handleKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function readStoredWidth(storageKey: string, minWidth: number): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= minWidth ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredWidth(storageKey: string, width: number | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (width === null) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, String(Math.round(width)));
    }
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function useRightPaneResize({
  enabled,
  storageKey,
  minWidth,
  maxWidth: absoluteMaxWidth,
  resolveDefaultWidth,
  resolveMaxWidth,
}: RightPaneResizeOptions): RightPaneResizeResult {
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280,
  );
  const [customWidth, setCustomWidth] = useState<number | null>(() =>
    readStoredWidth(storageKey, minWidth),
  );
  const [isResizing, setIsResizing] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    rafId: number | null;
    target: HTMLDivElement | null;
  } | null>(null);
  const resetAnimRafRef = useRef<number | null>(null);

  const computeMaxWidth = useCallback(
    (vw: number) => {
      if (resolveMaxWidth) return Math.max(minWidth, resolveMaxWidth(vw));
      if (!Number.isFinite(vw) || vw <= 0) return absoluteMaxWidth;
      return Math.min(absoluteMaxWidth, Math.max(minWidth + 60, Math.floor(vw * 0.52)));
    },
    [absoluteMaxWidth, minWidth, resolveMaxWidth],
  );

  const clampWidth = useCallback(
    (rawWidth: number, vw: number) => {
      const upper = computeMaxWidth(vw);
      return Math.round(Math.min(upper, Math.max(minWidth, rawWidth)));
    },
    [computeMaxWidth, minWidth],
  );

  const defaultWidth = resolveDefaultWidth(viewportWidth);
  const maxWidth = computeMaxWidth(viewportWidth);
  const width = clampWidth(customWidth ?? defaultWidth, viewportWidth);

  const cancelResetAnim = useCallback(() => {
    if (resetAnimRafRef.current !== null) {
      cancelAnimationFrame(resetAnimRafRef.current);
      resetAnimRafRef.current = null;
    }
  }, []);

  const finishDrag = useCallback(
    (pointerId?: number) => {
      const drag = dragRef.current;
      if (!drag) {
        setIsResizing(false);
        return;
      }
      if (pointerId !== undefined && drag.pointerId !== pointerId) return;
      if (drag.rafId !== null) {
        cancelAnimationFrame(drag.rafId);
      }
      const finalWidth = drag.latestWidth;
      const target = drag.target;
      const capturedId = drag.pointerId;
      dragRef.current = null;
      if (target?.hasPointerCapture?.(capturedId)) {
        try {
          target.releasePointerCapture(capturedId);
        } catch {
          // Ignore if pointer capture was already lost
        }
      }
      setCustomWidth(finalWidth);
      writeStoredWidth(storageKey, finalWidth);
      setIsResizing(false);
    },
    [storageKey],
  );

  useEffect(() => {
    if (!enabled) {
      cancelResetAnim();
      if (isResizing || dragRef.current !== null) {
        finishDrag();
      }
    }
  }, [cancelResetAnim, enabled, finishDrag, isResizing]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => setViewportWidth(window.innerWidth || 1280);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (isResizing && enabled) {
      document.documentElement.dataset.railResizing = 'true';
    } else {
      delete document.documentElement.dataset.railResizing;
    }
    return () => {
      delete document.documentElement.dataset.railResizing;
    };
  }, [enabled, isResizing]);

  useEffect(() => {
    if (!isResizing || typeof window === 'undefined') return;
    const handleWindowBlur = () => finishDrag();
    const handleGlobalPointerEnd = (event: PointerEvent) => finishDrag(event.pointerId);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('pointerup', handleGlobalPointerEnd);
    window.addEventListener('pointercancel', handleGlobalPointerEnd);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('pointerup', handleGlobalPointerEnd);
      window.removeEventListener('pointercancel', handleGlobalPointerEnd);
    };
  }, [finishDrag, isResizing]);

  useEffect(() => {
    return () => {
      cancelResetAnim();
      if (dragRef.current?.rafId != null) {
        cancelAnimationFrame(dragRef.current.rafId);
      }
    };
  }, [cancelResetAnim]);

  const animateWidthTo = useCallback(
    (targetWidth: number, clearStoredOnEnd = false) => {
      cancelResetAnim();
      const clampedTarget = clampWidth(targetWidth, viewportWidth);
      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        if (clearStoredOnEnd) {
          setCustomWidth(null);
          writeStoredWidth(storageKey, null);
        } else {
          setCustomWidth(clampedTarget);
          writeStoredWidth(storageKey, clampedTarget);
        }
        return;
      }

      const startWidth = width;
      const delta = clampedTarget - startWidth;
      if (Math.abs(delta) < 1) {
        if (clearStoredOnEnd) {
          setCustomWidth(null);
          writeStoredWidth(storageKey, null);
        }
        return;
      }

      const durationMs = 180;
      const startTime = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const current = Math.round(startWidth + delta * eased);
        setCustomWidth(current);
        if (progress < 1) {
          resetAnimRafRef.current = requestAnimationFrame(step);
        } else {
          resetAnimRafRef.current = null;
          if (clearStoredOnEnd) {
            setCustomWidth(null);
            writeStoredWidth(storageKey, null);
          } else {
            writeStoredWidth(storageKey, clampedTarget);
          }
        }
      };
      resetAnimRafRef.current = requestAnimationFrame(step);
    },
    [cancelResetAnim, clampWidth, storageKey, viewportWidth, width],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.preventDefault();
      cancelResetAnim();
      event.currentTarget.focus({ preventScroll: true });
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic or non-capturable pointer events
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: width,
        latestWidth: width,
        rafId: null,
        target: event.currentTarget,
      };
      setIsResizing(true);
    },
    [cancelResetAnim, width],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const nextWidth = clampWidth(
        drag.startWidth + (drag.startX - event.clientX),
        viewportWidth,
      );
      drag.latestWidth = nextWidth;
      if (drag.rafId === null) {
        drag.rafId = requestAnimationFrame(() => {
          const active = dragRef.current;
          if (!active) return;
          active.rafId = null;
          setCustomWidth(active.latestWidth);
        });
      }
    },
    [clampWidth, viewportWidth],
  );

  const endPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      finishDrag(event.pointerId);
    },
    [finishDrag],
  );

  const handleDoubleClick = useCallback(() => {
    animateWidthTo(defaultWidth, true);
  }, [animateWidthTo, defaultWidth]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 20;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        cancelResetAnim();
        const next = clampWidth(width + step, viewportWidth);
        setCustomWidth(next);
        writeStoredWidth(storageKey, next);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        cancelResetAnim();
        const next = clampWidth(width - step, viewportWidth);
        setCustomWidth(next);
        writeStoredWidth(storageKey, next);
      } else if (event.key === 'Home') {
        event.preventDefault();
        animateWidthTo(defaultWidth, true);
      } else if (event.key === 'End') {
        event.preventDefault();
        animateWidthTo(maxWidth, false);
      }
    },
    [animateWidthTo, cancelResetAnim, clampWidth, defaultWidth, maxWidth, storageKey, viewportWidth, width],
  );

  return {
    width,
    minWidth,
    maxWidth,
    isResizing,
    handlePointerDown,
    handlePointerMove,
    endPointerDrag,
    handleDoubleClick,
    handleKeyDown,
  };
}
