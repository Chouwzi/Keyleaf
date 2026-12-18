import { useEffect, useRef, useState, type ReactElement } from 'react';
import './onboardingGuide.css';

export type GhostCursorRect = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type GhostCursorCueProps = Readonly<{
  targetRect: GhostCursorRect | null;
  stepKey: string;
  isCoarsePointer: boolean;
  reducedMotion: boolean;
}>;

type CursorPoint = Readonly<{
  x: number;
  y: number;
}>;

type CursorPhase = 'glide' | 'settle' | 'press' | 'breathe';

const GLIDE_DURATION_MS = 680;
const SETTLE_DURATION_MS = 220;
const PRESS_DURATION_MS = 360;
const REPEAT_CADENCE_MS = 2400;
const PROXIMITY_YIELD_PX = 72;
const PROXIMITY_RESTORE_MS = 2200;
const INITIAL_OFFSET_X = 88;
const INITIAL_OFFSET_Y = 64;
const VIEWPORT_EDGE_MARGIN = 12;
const CURSOR_BOX_WIDTH = 22;
const CURSOR_BOX_HEIGHT = 26;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function getTargetCenter(rect: GhostCursorRect): CursorPoint {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  };
}

function computeInitialOrigin(center: CursorPoint): CursorPoint {
  const viewportWidth =
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const viewportHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;

  return {
    x: clamp(
      center.x + INITIAL_OFFSET_X,
      VIEWPORT_EDGE_MARGIN,
      viewportWidth - CURSOR_BOX_WIDTH - VIEWPORT_EDGE_MARGIN,
    ),
    y: clamp(
      center.y + INITIAL_OFFSET_Y,
      VIEWPORT_EDGE_MARGIN,
      viewportHeight - CURSOR_BOX_HEIGHT - VIEWPORT_EDGE_MARGIN,
    ),
  };
}

function distanceToRectEdges(px: number, py: number, rect: GhostCursorRect): number {
  const dx = Math.max(rect.x - px, 0, px - (rect.x + rect.width));
  const dy = Math.max(rect.y - py, 0, py - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

/**
 * Purely visual onboarding pointer / touch cue.
 * Never invokes .click() or dispatches synthetic pointer/mouse events.
 */
export function GhostCursorCue({
  targetRect,
  stepKey,
  isCoarsePointer,
  reducedMotion,
}: GhostCursorCueProps): ReactElement | null {
  const active = !reducedMotion && targetRect !== null;
  const targetCenter = targetRect ? getTargetCenter(targetRect) : null;

  const [position, setPosition] = useState<CursorPoint | null>(() => {
    if (!targetCenter) return null;
    return isCoarsePointer ? targetCenter : computeInitialOrigin(targetCenter);
  });
  const [gliding, setGliding] = useState(false);
  const [phase, setPhase] = useState<CursorPhase>(isCoarsePointer ? 'settle' : 'glide');
  const [pressing, setPressing] = useState(false);
  const [pulseCount, setPulseCount] = useState(0);
  const [yielded, setYielded] = useState(false);

  const lastCenterRef = useRef<CursorPoint | null>(null);
  const awaitingInitialGlideRef = useRef(false);
  const targetRectRef = useRef<GhostCursorRect | null>(targetRect);
  const yieldedRef = useRef(false);
  const restoreTimerRef = useRef<number | null>(null);

  targetRectRef.current = targetRect;

  // Reset tracked step origin whenever cue is hidden.
  useEffect(() => {
    if (active) return;
    lastCenterRef.current = null;
    awaitingInitialGlideRef.current = false;
    yieldedRef.current = false;
    setPosition(null);
    setYielded(false);
    setPressing(false);
    setGliding(false);
    setPulseCount(0);
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
  }, [active]);

  // Choreograph glide -> settle -> visual press + ripple -> calm 2400ms cadence per step/input mode.
  // Intentionally decoupled from targetRect coordinate ticks so resize/scroll never kills the cadence.
  useEffect(() => {
    const initialRect = targetRectRef.current;
    if (!active || !initialRect) return;

    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
    yieldedRef.current = false;
    setYielded(false);
    setPressing(false);
    setPulseCount(0);

    const timeouts: number[] = [];
    let rafId: number | null = null;
    let cancelled = false;

    const scheduleTimeout = (fn: () => void, delayMs: number): void => {
      const id = window.setTimeout(() => {
        if (!cancelled) fn();
      }, delayMs);
      timeouts.push(id);
    };

    const runPressCycle = (): void => {
      setPhase('press');
      setPressing(true);
      setPulseCount((count) => count + 1);

      scheduleTimeout(() => {
        setPressing(false);
        setPhase('breathe');
      }, PRESS_DURATION_MS);

      scheduleTimeout(() => {
        runPressCycle();
      }, REPEAT_CADENCE_MS);
    };

    const currentCenter = getTargetCenter(initialRect);

    if (isCoarsePointer) {
      awaitingInitialGlideRef.current = false;
      lastCenterRef.current = currentCenter;
      setGliding(false);
      setPosition(currentCenter);
      setPhase('settle');
      scheduleTimeout(runPressCycle, SETTLE_DURATION_MS);
    } else {
      const previousCenter = lastCenterRef.current;

      const startGlideAndCadence = (): void => {
        const latestRect = targetRectRef.current;
        if (!latestRect) return;
        const destination = getTargetCenter(latestRect);
        awaitingInitialGlideRef.current = false;
        lastCenterRef.current = destination;
        setGliding(true);
        setPhase('glide');
        setPosition(destination);

        scheduleTimeout(() => {
          setPhase('settle');
        }, GLIDE_DURATION_MS);

        scheduleTimeout(runPressCycle, GLIDE_DURATION_MS + SETTLE_DURATION_MS);
      };

      if (previousCenter !== null) {
        // Glide directly from previous step's target center to the new target center.
        startGlideAndCadence();
      } else {
        // First render: place at clamped offset origin, then glide cleanly on the next animation frame.
        const initialOrigin = computeInitialOrigin(currentCenter);
        awaitingInitialGlideRef.current = true;
        setGliding(false);
        setPhase('glide');
        setPosition(initialOrigin);

        if (typeof window.requestAnimationFrame === 'function') {
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            if (!cancelled) {
              startGlideAndCadence();
            }
          });
        } else {
          scheduleTimeout(startGlideAndCadence, 16);
        }
      }
    }

    return () => {
      cancelled = true;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      for (const id of timeouts) {
        window.clearTimeout(id);
      }
    };
  }, [active, isCoarsePointer, stepKey]);

  // Follow same-step target geometry shifts (scroll/resize) without restarting press/ripple cadence.
  useEffect(() => {
    if (!active || !targetRect || awaitingInitialGlideRef.current) return;
    const nextCenter = getTargetCenter(targetRect);
    lastCenterRef.current = nextCenter;
    setPosition(nextCenter);
  }, [active, targetRect?.x, targetRect?.y, targetRect?.width, targetRect?.height]);

  // Passive real-pointer proximity yield: fade away within 72px of targetRect edges, restore after 2200ms away.
  useEffect(() => {
    if (!active) return;

    const handlePointerMove = (event: Event): void => {
      const rect = targetRectRef.current;
      if (!rect) return;

      const pointerEvent = event as PointerEvent;
      if (!Number.isFinite(pointerEvent.clientX) || !Number.isFinite(pointerEvent.clientY)) {
        return;
      }

      const distance = distanceToRectEdges(pointerEvent.clientX, pointerEvent.clientY, rect);
      if (distance <= PROXIMITY_YIELD_PX) {
        if (restoreTimerRef.current !== null) {
          window.clearTimeout(restoreTimerRef.current);
          restoreTimerRef.current = null;
        }
        if (!yieldedRef.current) {
          yieldedRef.current = true;
          setYielded(true);
        }
      } else if (yieldedRef.current && restoreTimerRef.current === null) {
        restoreTimerRef.current = window.setTimeout(() => {
          restoreTimerRef.current = null;
          yieldedRef.current = false;
          setYielded(false);
        }, PROXIMITY_RESTORE_MS);
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      if (restoreTimerRef.current !== null) {
        window.clearTimeout(restoreTimerRef.current);
        restoreTimerRef.current = null;
      }
    };
  }, [active]);

  if (!active || !targetRect || !targetCenter) {
    return null;
  }

  const resolvedPosition =
    position ?? (isCoarsePointer ? targetCenter : computeInitialOrigin(targetCenter));

  return (
    <div
      data-testid="onboarding-ghost-cursor"
      data-cue-kind={isCoarsePointer ? 'touch' : 'pointer'}
      data-yielded={yielded ? 'true' : 'false'}
      data-phase={phase}
      data-gliding={!isCoarsePointer && gliding ? 'true' : 'false'}
      aria-hidden="true"
      className="kl-ghost-cursor"
      style={{
        transform: `translate3d(${resolvedPosition.x}px, ${resolvedPosition.y}px, 0)`,
      }}
    >
      {isCoarsePointer ? (
        <span className="kl-touch-cue" aria-hidden="true">
          {pulseCount > 0 ? (
            <span
              key={`touch-ripple-${stepKey}-${pulseCount}`}
              className="kl-ghost-ripple kl-touch-cue-ripple"
              aria-hidden="true"
            />
          ) : null}
          <span
            className={
              pressing
                ? 'kl-touch-cue-ring kl-touch-cue-ring-pressing'
                : 'kl-touch-cue-ring'
            }
            data-pressing={pressing ? 'true' : 'false'}
            aria-hidden="true"
          />
        </span>
      ) : (
        <>
          {pulseCount > 0 ? (
            <span
              key={`pointer-ripple-${stepKey}-${pulseCount}`}
              className="kl-ghost-ripple"
              aria-hidden="true"
            />
          ) : null}
          <span
            className={
              pressing
                ? 'kl-ghost-pointer kl-ghost-pointer-pressing'
                : 'kl-ghost-pointer'
            }
            data-pressing={pressing ? 'true' : 'false'}
            aria-hidden="true"
          >
            <svg
              className="kl-ghost-pointer-svg"
              width="22"
              height="26"
              viewBox="0 0 22 26"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M2 2L2 20.4L6.8 15.8L10.2 23.2L13.1 21.8L9.8 14.5L16.2 14.5Z"
                fill="#0f172a"
                stroke="#ffffff"
                strokeWidth="1.75"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>
          </span>
        </>
      )}
    </div>
  );
}
