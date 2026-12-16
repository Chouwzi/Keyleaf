import { useEffect, useRef, type RefObject } from 'react';

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  height: number;
}

export const MAGNETIC_ZONE_DEFAULTS = {
  /** Active proximity reach to the left of RecorderPill. */
  pillLeftPaddingPx: 72,
  /** Covers the 12px screen-edge gutter cleanly on the right of thanh edit. */
  rightPaddingPx: 24,
  /** Vertical proximity reach above/below thanh edit. */
  verticalPaddingPx: 24,
  /** Stability pad around live RecorderPill bounds so pointer inside pill freezes cleanly. */
  pillFreezePadPx: 2,
} as const;

export const MAGNETIC_SPRING_CONFIG = {
  trackStiffness: 260,
  trackDamping: 30,
  returnStiffness: 180,
  returnDamping: 26,
  stopEpsilonPx: 0.15,
  stopVelocityPxPerSec: 0.5,
  maxDtSec: 0.032,
} as const;

export interface MagneticOffsetBounds {
  minOffset: number;
  maxOffset: number;
}

export interface MagneticTargetResult {
  mode: 'track' | 'freeze' | 'return';
  targetY: number;
}

export function computeMaxPillOffsetY(editBarHeight: number, pillHeight: number): number {
  if (!Number.isFinite(editBarHeight) || !Number.isFinite(pillHeight)) return 0;
  return Math.max(0, (editBarHeight - pillHeight) / 2);
}

export function computeMagneticOffsetBounds(
  editRect: RectLike,
  pillBaseRect: RectLike,
): MagneticOffsetBounds {
  const rawMin = editRect.top - pillBaseRect.top;
  const rawMax = editRect.bottom - pillBaseRect.bottom;
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || rawMin > rawMax) {
    return { minOffset: 0, maxOffset: 0 };
  }
  return { minOffset: rawMin, maxOffset: rawMax };
}

function clampOffset(value: number, bounds: MagneticOffsetBounds): number {
  return Math.max(bounds.minOffset, Math.min(bounds.maxOffset, value));
}

export function isPointerInMagneticField(
  clientX: number,
  clientY: number,
  editRect: RectLike,
  pillBaseRect: RectLike,
  zone: typeof MAGNETIC_ZONE_DEFAULTS = MAGNETIC_ZONE_DEFAULTS,
): boolean {
  const leftBound = Math.min(pillBaseRect.left, editRect.left) - zone.pillLeftPaddingPx;
  const rightBound = Math.max(pillBaseRect.right, editRect.right) + zone.rightPaddingPx;
  return (
    clientX >= leftBound &&
    clientX <= rightBound &&
    clientY >= editRect.top - zone.verticalPaddingPx &&
    clientY <= editRect.bottom + zone.verticalPaddingPx
  );
}

export function isPointerInsideLivePill(
  clientX: number,
  clientY: number,
  pillBaseRect: RectLike,
  currentOffsetY: number,
  padPx: number = MAGNETIC_ZONE_DEFAULTS.pillFreezePadPx,
): boolean {
  if (pillBaseRect.height <= 0) return false;
  const liveTop = pillBaseRect.top + currentOffsetY;
  const liveBottom = pillBaseRect.bottom + currentOffsetY;
  return (
    clientX >= pillBaseRect.left - padPx &&
    clientX <= pillBaseRect.right + padPx &&
    clientY >= liveTop - padPx &&
    clientY <= liveBottom + padPx
  );
}

export function computeMagneticPillTargetY(
  clientX: number,
  clientY: number,
  editRect: RectLike,
  pillBaseRect: RectLike,
  currentOffsetY: number,
  zone: typeof MAGNETIC_ZONE_DEFAULTS = MAGNETIC_ZONE_DEFAULTS,
): MagneticTargetResult {
  const bounds = computeMagneticOffsetBounds(editRect, pillBaseRect);
  if (isPointerInsideLivePill(clientX, clientY, pillBaseRect, currentOffsetY, zone.pillFreezePadPx)) {
    return { mode: 'freeze', targetY: clampOffset(currentOffsetY, bounds) };
  }
  if (!isPointerInMagneticField(clientX, clientY, editRect, pillBaseRect, zone)) {
    return { mode: 'return', targetY: 0 };
  }
  const restPillCenterY = pillBaseRect.top + pillBaseRect.height / 2;
  return {
    mode: 'track',
    targetY: clampOffset(clientY - restPillCenterY, bounds),
  };
}

export interface UseMagneticEdgePillOptions {
  enabled: boolean;
  hasOpenPopover: boolean;
  layoutKey?: boolean | string | number;
  editBarRef: RefObject<HTMLElement | null>;
  pillTrackRef: RefObject<HTMLElement | null>;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Spring-driven magnetic Y-axis tracking for the desktop right-edge RecorderPill alongside Thanh Edit.
 * - Zero layout reads in pointermove or rAF (cached rects via ResizeObserver + transitionend + resize).
 * - Aligns geometric center of RecorderPill to pointer Y within the expanded magnetic field
 *   (left proximity ~72px, pill vertical travel lane, gap, and Thanh Edit), strictly clamped to Thanh Edit height.
 * - Freezes cleanly when pointer enters the live RecorderPill so buttons never drift away or snap back.
 * - Springs smoothly back to vertical center (0) when pointer leaves the field, window blurs, or a popover opens.
 */
export function useMagneticEdgePill({
  enabled,
  hasOpenPopover,
  layoutKey,
  editBarRef,
  pillTrackRef,
}: UseMagneticEdgePillOptions): void {
  const hasOpenPopoverRef = useRef(hasOpenPopover);
  hasOpenPopoverRef.current = hasOpenPopover;
  const centerTriggerRef = useRef<(() => void) | null>(null);
  const remeasureRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (hasOpenPopover) {
      centerTriggerRef.current?.();
    }
  }, [hasOpenPopover]);

  useEffect(() => {
    if (!enabled) return;
    remeasureRef.current?.();
    const timer = setTimeout(() => {
      remeasureRef.current?.();
    }, 380);
    return () => clearTimeout(timer);
  }, [enabled, layoutKey]);

  useEffect(() => {
    const pillEl = pillTrackRef.current;
    if (!pillEl) return;

    if (!enabled) {
      pillEl.style.willChange = '';
      pillEl.style.transform = 'translate3d(0, 0px, 0)';
      centerTriggerRef.current = null;
      return;
    }

    if (prefersReducedMotion()) {
      pillEl.style.willChange = '';
      pillEl.style.transform = 'translate3d(0, 0px, 0)';
      centerTriggerRef.current = null;
      return;
    }

    const editEl = editBarRef.current;
    if (!editEl) {
      pillEl.style.transform = 'translate3d(0, 0px, 0)';
      centerTriggerRef.current = null;
      return;
    }

    pillEl.style.willChange = 'transform';

    let cachedEditRect: RectLike = { left: 0, right: 0, top: 0, bottom: 0, height: 0 };
    let cachedPillBaseRect: RectLike = { left: 0, right: 0, top: 0, bottom: 0, height: 0 };
    let bounds: MagneticOffsetBounds = { minOffset: 0, maxOffset: 0 };

    let currentY = 0;
    let velocity = 0;
    let targetY = 0;
    let isReturning = true;
    let rafId: number | null = null;
    let lastTs = 0;

    const applyTransform = (y: number) => {
      pillEl.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    };

    const measureRects = () => {
      const eRect = editEl.getBoundingClientRect();
      const pRect = pillEl.getBoundingClientRect();
      cachedEditRect = {
        left: eRect.left,
        right: eRect.right,
        top: eRect.top,
        bottom: eRect.bottom,
        height: eRect.height,
      };
      cachedPillBaseRect = {
        left: pRect.left,
        right: pRect.right,
        top: pRect.top - currentY,
        bottom: pRect.bottom - currentY,
        height: pRect.height,
      };
      bounds = computeMagneticOffsetBounds(cachedEditRect, cachedPillBaseRect);
      const clampedCurrent = clampOffset(currentY, bounds);
      if (clampedCurrent !== currentY) {
        currentY = clampedCurrent;
        applyTransform(currentY);
      }
      targetY = clampOffset(targetY, bounds);
    };

    const stopLoop = () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      lastTs = 0;
    };

    const step = (now: number) => {
      rafId = null;
      const dt =
        lastTs > 0
          ? Math.min(MAGNETIC_SPRING_CONFIG.maxDtSec, Math.max(0.001, (now - lastTs) / 1000))
          : 0.016;
      lastTs = now;

      const stiffness = isReturning
        ? MAGNETIC_SPRING_CONFIG.returnStiffness
        : MAGNETIC_SPRING_CONFIG.trackStiffness;
      const damping = isReturning
        ? MAGNETIC_SPRING_CONFIG.returnDamping
        : MAGNETIC_SPRING_CONFIG.trackDamping;

      const accel = stiffness * (targetY - currentY) - damping * velocity;
      velocity += accel * dt;
      currentY += velocity * dt;

      if (currentY > bounds.maxOffset) {
        currentY = bounds.maxOffset;
        if (velocity > 0) velocity = 0;
      } else if (currentY < bounds.minOffset) {
        currentY = bounds.minOffset;
        if (velocity < 0) velocity = 0;
      }

      const settled =
        Math.abs(targetY - currentY) < MAGNETIC_SPRING_CONFIG.stopEpsilonPx &&
        Math.abs(velocity) < MAGNETIC_SPRING_CONFIG.stopVelocityPxPerSec;

      if (settled) {
        currentY = clampOffset(targetY, bounds);
        velocity = 0;
        lastTs = 0;
        applyTransform(currentY);
        return;
      }

      applyTransform(currentY);
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(step);
      }
    };

    const startLoop = () => {
      if (rafId !== null) return;
      if (
        Math.abs(targetY - currentY) < MAGNETIC_SPRING_CONFIG.stopEpsilonPx &&
        Math.abs(velocity) < MAGNETIC_SPRING_CONFIG.stopVelocityPxPerSec
      ) {
        currentY = clampOffset(targetY, bounds);
        velocity = 0;
        applyTransform(currentY);
        return;
      }
      if (typeof requestAnimationFrame === 'function') {
        lastTs = 0;
        rafId = requestAnimationFrame(step);
      } else {
        currentY = clampOffset(targetY, bounds);
        velocity = 0;
        applyTransform(currentY);
      }
    };

    const returnToCenter = () => {
      targetY = 0;
      isReturning = true;
      startLoop();
    };
    centerTriggerRef.current = returnToCenter;
    remeasureRef.current = measureRects;

    measureRects();
    applyTransform(0);

    let settleMeasureTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      settleMeasureTimer = null;
      measureRects();
    }, 380);

    const handleEditTransitionEnd = (event: TransitionEvent) => {
      if (event.target === editEl && event.propertyName === 'transform') {
        measureRects();
      }
    };
    editEl.addEventListener('transitionend', handleEditTransitionEnd);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        measureRects();
      });
      resizeObserver.observe(editEl);
      resizeObserver.observe(pillEl);
      if (editEl.parentElement) {
        resizeObserver.observe(editEl.parentElement);
      }
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      if (hasOpenPopoverRef.current) {
        returnToCenter();
        return;
      }
      if (cachedEditRect.height <= 0 || cachedPillBaseRect.height <= 0) {
        measureRects();
      }
      const next = computeMagneticPillTargetY(
        event.clientX,
        event.clientY,
        cachedEditRect,
        cachedPillBaseRect,
        currentY,
      );
      if (next.mode === 'freeze') {
        targetY = next.targetY;
        currentY = next.targetY;
        velocity = 0;
        stopLoop();
        applyTransform(currentY);
        return;
      }
      targetY = next.targetY;
      isReturning = next.mode === 'return';
      startLoop();
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('resize', measureRects, { passive: true });
    window.addEventListener('blur', returnToCenter);
    document.addEventListener('mouseleave', returnToCenter);

    return () => {
      centerTriggerRef.current = null;
      remeasureRef.current = null;
      stopLoop();
      if (settleMeasureTimer !== null) {
        clearTimeout(settleMeasureTimer);
        settleMeasureTimer = null;
      }
      editEl.removeEventListener('transitionend', handleEditTransitionEnd);
      resizeObserver?.disconnect();
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('resize', measureRects);
      window.removeEventListener('blur', returnToCenter);
      document.removeEventListener('mouseleave', returnToCenter);
      pillEl.style.willChange = '';
      pillEl.style.transform = 'translate3d(0, 0px, 0)';
    };
  }, [editBarRef, enabled, pillTrackRef]);
}
