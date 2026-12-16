import { useEffect, useRef, type RefObject } from 'react';

export const MOBILE_TS_PEEK_CONFIG = {
  naturalRevealPx: 60,
  rubberBandCoeff: 0.55,
  rubberBandDimPx: 48,
  intentLockDxPx: 12,
  verticalCancelDyPx: 8,
  horizontalRatio: 1.6,
  systemRightEdgeGuardPx: 20,
  rightZoneMinFraction: 0.45,
} as const;

const HORIZONTAL_SCROLL_EXCLUSION_SELECTOR =
  'pre, code, table, .vn-code-card, .vn-table-scroll, .vn-table-wrap, .vn-math-card, .vn-svg-stage, [data-horizontal-scroll="true"], input, textarea, [contenteditable="true"]';

const SETTLE_FALLBACK_MS = 380;

export function computeRubberBandPeekPx(
  rawLeftDragPx: number,
  cfg: typeof MOBILE_TS_PEEK_CONFIG = MOBILE_TS_PEEK_CONFIG,
): number {
  if (!Number.isFinite(rawLeftDragPx) || rawLeftDragPx <= 0) return 0;
  if (rawLeftDragPx <= cfg.naturalRevealPx) return rawLeftDragPx;
  const extra = rawLeftDragPx - cfg.naturalRevealPx;
  const rubber =
    (cfg.rubberBandCoeff * extra * cfg.rubberBandDimPx) /
    (cfg.rubberBandDimPx + cfg.rubberBandCoeff * extra);
  return cfg.naturalRevealPx + rubber;
}

export function isInsideHorizontalScrollContainer(
  target: EventTarget | null,
  boundaryEl: HTMLElement | null,
): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(HORIZONTAL_SCROLL_EXCLUSION_SELECTOR)) {
    return true;
  }
  let node: HTMLElement | null = target.closest('*') as HTMLElement | null;
  while (node && node !== boundaryEl) {
    if (node.scrollWidth > node.clientWidth + 2) {
      const ovX = getComputedStyle(node).overflowX;
      if (ovX === 'auto' || ovX === 'scroll') return true;
    }
    node = node.parentElement;
  }
  return false;
}

export interface UseMobileTimestampPeekOptions {
  proseRef: RefObject<HTMLElement | null>;
  peekTrackRef: RefObject<HTMLElement | null>;
  enabled: boolean;
}

interface ActiveSwipeState {
  pointerId: number;
  startX: number;
  startY: number;
  locked: boolean;
  cancelled: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Single-layer GPU right-edge swipe-left timestamp peek for mobile read mode.
 * Animates ONLY `peekTrackRef.current.style.transform` via coalesced rAF with zero React re-renders.
 */
export function useMobileTimestampPeek({
  proseRef,
  peekTrackRef,
  enabled,
}: UseMobileTimestampPeekOptions): RefObject<number> {
  const lastPeekEndedAtRef = useRef<number>(0);

  useEffect(() => {
    const proseEl = proseRef.current;
    const trackEl = peekTrackRef.current;
    if (!proseEl || !trackEl) return;

    if (!enabled) {
      proseEl.dataset.tsPeeking = 'idle';
      trackEl.style.transform = '';
      return;
    }

    let active: ActiveSwipeState | null = null;
    let pendingPeekPx: number | null = null;
    let rafId: number | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const cancelFrame = () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      pendingPeekPx = null;
    };

    const finishSettle = () => {
      clearSettleTimer();
      trackEl.removeEventListener('transitionend', handleTransitionEnd);
      proseEl.dataset.tsPeeking = 'idle';
      trackEl.style.transform = '';
    };

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== trackEl || event.propertyName !== 'transform') return;
      finishSettle();
    };

    const applyPeekFrame = () => {
      rafId = null;
      if (pendingPeekPx === null) return;
      const px = pendingPeekPx;
      pendingPeekPx = null;
      trackEl.style.transform = `translate3d(${(-px).toFixed(2)}px, 0, 0)`;
    };

    const schedulePeekPx = (px: number) => {
      pendingPeekPx = px;
      if (typeof requestAnimationFrame !== 'function') {
        applyPeekFrame();
        return;
      }
      if (rafId === null) {
        rafId = requestAnimationFrame(applyPeekFrame);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') return;
      if (event.isPrimary === false) return;
      if (isInsideHorizontalScrollContainer(event.target, proseEl)) return;

      const rect = proseEl.getBoundingClientRect();
      const viewportW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : rect.right;
      const effectiveWidth = rect.width > 0 ? rect.width : viewportW;
      const effectiveLeft = rect.width > 0 ? rect.left : 0;

      if (viewportW > 0 && event.clientX > viewportW - MOBILE_TS_PEEK_CONFIG.systemRightEdgeGuardPx) {
        return;
      }
      if (
        effectiveWidth > 0 &&
        event.clientX < effectiveLeft + effectiveWidth * MOBILE_TS_PEEK_CONFIG.rightZoneMinFraction
      ) {
        return;
      }

      clearSettleTimer();
      trackEl.removeEventListener('transitionend', handleTransitionEnd);
      active = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        locked: false,
        cancelled: false,
      };
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (!active || active.cancelled || event.pointerId !== active.pointerId) return;
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (!active.locked) {
        if (
          absDy >= MOBILE_TS_PEEK_CONFIG.verticalCancelDyPx &&
          absDx <= absDy * MOBILE_TS_PEEK_CONFIG.horizontalRatio
        ) {
          active.cancelled = true;
          return;
        }
        if (
          dx <= -MOBILE_TS_PEEK_CONFIG.intentLockDxPx &&
          absDx > absDy * MOBILE_TS_PEEK_CONFIG.horizontalRatio
        ) {
          active.locked = true;
          proseEl.dataset.tsPeeking = 'dragging';
        } else {
          return;
        }
      }

      const peekPx = computeRubberBandPeekPx(Math.max(0, -dx));
      schedulePeekPx(peekPx);
    };

    const releasePointer = (event: PointerEvent) => {
      if (!active || event.pointerId !== active.pointerId) return;
      const wasLocked = active.locked;
      active = null;
      cancelFrame();
      if (!wasLocked) return;

      lastPeekEndedAtRef.current = Date.now();
      if (prefersReducedMotion()) {
        proseEl.dataset.tsPeeking = 'idle';
        trackEl.style.transform = 'translate3d(0px, 0, 0)';
        return;
      }

      proseEl.dataset.tsPeeking = 'settling';
      trackEl.style.transform = 'translate3d(0px, 0, 0)';
      trackEl.addEventListener('transitionend', handleTransitionEnd);
      clearSettleTimer();
      settleTimer = setTimeout(finishSettle, SETTLE_FALLBACK_MS);
    };

    proseEl.addEventListener('pointerdown', handlePointerDown, { passive: true });
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', releasePointer, { passive: true });
    window.addEventListener('pointercancel', releasePointer, { passive: true });

    return () => {
      cancelFrame();
      clearSettleTimer();
      trackEl.removeEventListener('transitionend', handleTransitionEnd);
      proseEl.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', releasePointer);
      window.removeEventListener('pointercancel', releasePointer);
      proseEl.dataset.tsPeeking = 'idle';
      trackEl.style.transform = '';
    };
  }, [enabled, peekTrackRef, proseRef]);

  return lastPeekEndedAtRef;
}
