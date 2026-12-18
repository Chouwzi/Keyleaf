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

const SETTLE_SPRING = {
  stiffness: 240,
  damping: 31,
  stopEpsilonPx: 0.25,
  stopVelocityPxPerSec: 0.8,
  maxDtSec: 0.032,
} as const;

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
 * Right-to-left mobile timestamp peek that preserves the left margin of every line:
 * increases `paddingRight` in coalesced rAF so prose wraps naturally onto the next line
 * (zero left-edge clipping, zero CSS layout transitions for UX-8), while timestamp chips
 * glide smoothly into the opened right gutter via GPU `transform` + `opacity`.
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

    const resetTrackStyles = () => {
      proseEl.dataset.tsPeeking = 'idle';
      trackEl.style.paddingRight = '';
      trackEl.style.transform = '';
      trackEl.style.removeProperty('--ts-peek-progress');
    };

    if (!enabled) {
      resetTrackStyles();
      return;
    }

    let active: ActiveSwipeState | null = null;
    let currentPeekPx = 0;
    let velocityPx = 0;
    let pendingPeekPx: number | null = null;
    let dragRafId: number | null = null;
    let settleRafId: number | null = null;
    let lastSettleTs = 0;

    const cancelDragFrame = () => {
      if (dragRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(dragRafId);
      }
      dragRafId = null;
      pendingPeekPx = null;
    };

    const cancelSettleFrame = () => {
      if (settleRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(settleRafId);
      }
      settleRafId = null;
      lastSettleTs = 0;
    };

    const applyPeekPx = (px: number) => {
      const clamped = Math.max(0, px);
      currentPeekPx = clamped;
      const progress = Math.min(1, clamped / MOBILE_TS_PEEK_CONFIG.naturalRevealPx);
      trackEl.style.paddingRight = `${clamped.toFixed(2)}px`;
      trackEl.style.setProperty('--ts-peek-progress', progress.toFixed(3));
    };

    const finishSettle = () => {
      cancelSettleFrame();
      currentPeekPx = 0;
      velocityPx = 0;
      resetTrackStyles();
    };

    const stepSettle = (now: number) => {
      settleRafId = null;
      const dt =
        lastSettleTs > 0
          ? Math.min(SETTLE_SPRING.maxDtSec, Math.max(0.001, (now - lastSettleTs) / 1000))
          : 0.016;
      lastSettleTs = now;

      const accel = -SETTLE_SPRING.stiffness * currentPeekPx - SETTLE_SPRING.damping * velocityPx;
      velocityPx += accel * dt;
      currentPeekPx += velocityPx * dt;

      if (currentPeekPx <= 0) {
        currentPeekPx = 0;
        velocityPx = 0;
        finishSettle();
        return;
      }

      if (
        currentPeekPx < SETTLE_SPRING.stopEpsilonPx &&
        Math.abs(velocityPx) < SETTLE_SPRING.stopVelocityPxPerSec
      ) {
        finishSettle();
        return;
      }

      applyPeekPx(currentPeekPx);
      if (typeof requestAnimationFrame === 'function') {
        settleRafId = requestAnimationFrame(stepSettle);
      } else {
        finishSettle();
      }
    };

    const applyDragFrame = () => {
      dragRafId = null;
      if (pendingPeekPx === null) return;
      const px = pendingPeekPx;
      pendingPeekPx = null;
      applyPeekPx(px);
    };

    const schedulePeekPx = (px: number) => {
      pendingPeekPx = px;
      if (typeof requestAnimationFrame !== 'function') {
        applyDragFrame();
        return;
      }
      if (dragRafId === null) {
        dragRafId = requestAnimationFrame(applyDragFrame);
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

      cancelSettleFrame();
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
      cancelDragFrame();
      if (!wasLocked) return;

      lastPeekEndedAtRef.current = Date.now();
      if (prefersReducedMotion() || currentPeekPx <= 0.1 || typeof requestAnimationFrame !== 'function') {
        finishSettle();
        return;
      }

      proseEl.dataset.tsPeeking = 'settling';
      velocityPx = 0;
      lastSettleTs = 0;
      settleRafId = requestAnimationFrame(stepSettle);
    };

    proseEl.addEventListener('pointerdown', handlePointerDown, { passive: true });
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerup', releasePointer, { passive: true });
    window.addEventListener('pointercancel', releasePointer, { passive: true });

    return () => {
      cancelDragFrame();
      cancelSettleFrame();
      proseEl.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', releasePointer);
      window.removeEventListener('pointercancel', releasePointer);
      resetTrackStyles();
    };
  }, [enabled, peekTrackRef, proseRef]);

  return lastPeekEndedAtRef;
}
