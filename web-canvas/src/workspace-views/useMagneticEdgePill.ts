import { useEffect, useRef, type RefObject } from 'react';

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  height: number;
}

export const MAGNETIC_ZONE_DEFAULTS = {
  /** Strictly < DOCK_GAP (10px) so hovering RecorderPill or canvas springs back to center. */
  leftPaddingPx: 8,
  /** Covers the 12px screen-edge gutter cleanly. */
  rightPaddingPx: 24,
  /** Vertical proximity reach above/below thanh edit for smooth entry. */
  verticalPaddingPx: 36,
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

export function computeMaxPillOffsetY(editBarHeight: number, pillHeight: number): number {
  if (!Number.isFinite(editBarHeight) || !Number.isFinite(pillHeight)) return 0;
  return Math.max(0, (editBarHeight - pillHeight) / 2);
}

export function isPointerInEditZone(
  clientX: number,
  clientY: number,
  editRect: RectLike,
  zone: typeof MAGNETIC_ZONE_DEFAULTS = MAGNETIC_ZONE_DEFAULTS,
): boolean {
  return (
    clientX >= editRect.left - zone.leftPaddingPx &&
    clientX <= editRect.right + zone.rightPaddingPx &&
    clientY >= editRect.top - zone.verticalPaddingPx &&
    clientY <= editRect.bottom + zone.verticalPaddingPx
  );
}

export function computeMagneticTargetY(
  clientX: number,
  clientY: number,
  editRect: RectLike,
  pillHeight: number,
  zone: typeof MAGNETIC_ZONE_DEFAULTS = MAGNETIC_ZONE_DEFAULTS,
): number {
  if (!isPointerInEditZone(clientX, clientY, editRect, zone)) {
    return 0;
  }
  const maxOffset = computeMaxPillOffsetY(editRect.height, pillHeight);
  const editCenterY = editRect.top + editRect.height / 2;
  const rawDelta = clientY - editCenterY;
  return Math.max(-maxOffset, Math.min(maxOffset, rawDelta));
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
 * - Zero layout reads in pointermove or rAF (cached rects via ResizeObserver + window resize).
 * - Strictly clamped to Thanh Edit height; springs smoothly to vertical center (0) when pointer leaves
 *   the edit bar zone or any formatting/Ask popover is open.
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
    let cachedPillHeight = 0;
    let maxOffset = 0;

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
      cachedPillHeight = pRect.height;
      maxOffset = computeMaxPillOffsetY(cachedEditRect.height, cachedPillHeight);
      if (Math.abs(currentY) > maxOffset) {
        currentY = Math.max(-maxOffset, Math.min(maxOffset, currentY));
        applyTransform(currentY);
      }
      if (Math.abs(targetY) > maxOffset) {
        targetY = Math.max(-maxOffset, Math.min(maxOffset, targetY));
      }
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

      if (currentY > maxOffset) {
        currentY = maxOffset;
        if (velocity > 0) velocity = 0;
      } else if (currentY < -maxOffset) {
        currentY = -maxOffset;
        if (velocity < 0) velocity = 0;
      }

      const settled =
        Math.abs(targetY - currentY) < MAGNETIC_SPRING_CONFIG.stopEpsilonPx &&
        Math.abs(velocity) < MAGNETIC_SPRING_CONFIG.stopVelocityPxPerSec;

      if (settled) {
        currentY = Math.max(-maxOffset, Math.min(maxOffset, targetY));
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
        currentY = Math.max(-maxOffset, Math.min(maxOffset, targetY));
        velocity = 0;
        applyTransform(currentY);
        return;
      }
      if (typeof requestAnimationFrame === 'function') {
        lastTs = 0;
        rafId = requestAnimationFrame(step);
      } else {
        currentY = Math.max(-maxOffset, Math.min(maxOffset, targetY));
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
        if (settleMeasureTimer !== null) {
          clearTimeout(settleMeasureTimer);
          settleMeasureTimer = null;
        }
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
      if (cachedEditRect.height <= 0) {
        measureRects();
      }
      const inZone = isPointerInEditZone(event.clientX, event.clientY, cachedEditRect);
      targetY = computeMagneticTargetY(
        event.clientX,
        event.clientY,
        cachedEditRect,
        cachedPillHeight,
      );
      isReturning = !inZone;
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
