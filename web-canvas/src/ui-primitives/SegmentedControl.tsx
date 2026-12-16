import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { cn } from './cn';
import { Icon, type IconName } from './Icon';

export interface SegmentedOption<T extends string> {
  id?: string;
  value: T;
  label: string;
  ariaLabel?: string;
  badge?: string | number;
  testId?: string;
  trailingIcon?: IconName;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  ariaHasPopup?: 'dialog' | 'menu' | 'listbox';
  ariaExpanded?: boolean;
  ariaControls?: string;
}

export type SegmentedControlSize = 'sm' | 'md' | 'lg';

export type SegmentedControlProps<T extends string> = Readonly<{
  ariaLabel: string;
  groupRole?: 'radiogroup' | 'tablist';
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  size?: SegmentedControlSize;
  className?: string;
}>;

interface SegmentMetric {
  left: number;
  width: number;
  center: number;
}

interface ScrubState {
  pointerId: number;
  startX: number;
  grabOffsetX: number;
  dragged: boolean;
  draggedOffTrack: boolean;
  hoveredIndex: number;
  committedIndex: number;
  metrics: readonly SegmentMetric[];
  innerLeft: number;
  trackTop: number;
  trackBottom: number;
  minLeft: number;
  maxLeft: number;
}

interface ScrubUiState {
  hoveredIndex: number;
  thumbX: number | null;
  thumbWidth: number | null;
  active: boolean;
  dragging: boolean;
}

const TRACK_SIZE_CLASS: Record<SegmentedControlSize, string> = {
  sm: 'rounded-[10px] p-[3px]',
  md: 'rounded-[11px] p-1',
  lg: 'rounded-[12px] p-1',
};

const PILL_SIZE_CLASS: Record<SegmentedControlSize, string> = {
  sm: 'h-[28px] rounded-[7px] px-1.5 text-[12px] sm:px-2.5 sm:text-[12.5px]',
  md: 'h-[34px] rounded-[7px] px-3 text-[13px]',
  lg: 'h-[38px] rounded-[8px] px-3 text-[13.5px]',
};

const THUMB_RADIUS_CLASS: Record<SegmentedControlSize, string> = {
  sm: 'rounded-[7px]',
  md: 'rounded-[7px]',
  lg: 'rounded-[8px]',
};

const HIT_MARGIN_CLASS: Record<SegmentedControlSize, string> = {
  sm: '-my-2',
  md: '-my-[5px]',
  lg: '-my-[3px]',
};

const DRAG_THRESHOLD_PX = 4;
const VERTICAL_EXIT_THRESHOLD_PX = 96;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function measureSegmentMetrics(
  inner: HTMLDivElement | null,
  buttons: ReadonlyArray<HTMLButtonElement | null>,
  count: number,
): { innerLeft: number; metrics: SegmentMetric[] } {
  if (!inner || count === 0) return { innerLeft: 0, metrics: [] };
  const innerRect = inner.getBoundingClientRect();
  const measured: SegmentMetric[] = [];
  for (let idx = 0; idx < count; idx += 1) {
    const btn = buttons[idx];
    if (!btn) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width > 0 && innerRect.width > 0) {
      const left = rect.left - innerRect.left;
      measured.push({ left, width: rect.width, center: left + rect.width / 2 });
    } else if (btn.offsetWidth > 0) {
      const left = btn.offsetLeft;
      measured.push({ left, width: btn.offsetWidth, center: left + btn.offsetWidth / 2 });
    }
  }
  return {
    innerLeft: innerRect.left,
    metrics: measured.length === count ? measured : [],
  };
}

function findHoveredSegmentIndex(
  relX: number,
  metrics: readonly SegmentMetric[],
  fallbackIndex: number,
): number {
  if (metrics.length === 0) return fallbackIndex;
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i]!;
    if (relX >= m.left && relX <= m.left + m.width) {
      return i;
    }
  }
  let nearestIdx = 0;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < metrics.length; i += 1) {
    const dist = Math.abs(relX - metrics[i]!.center);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestIdx = i;
    }
  }
  return nearestIdx;
}

function clampThumbWithRubberBand(rawX: number, minLeft: number, maxLeft: number): number {
  if (rawX < minLeft) {
    return minLeft + Math.max(-4, (rawX - minLeft) * 0.22);
  }
  if (rawX > maxLeft) {
    return maxLeft + Math.min(4, (rawX - maxLeft) * 0.22);
  }
  return rawX;
}

function assignOptionRef<T extends string>(
  option: SegmentedOption<T>,
  buttonsRef: RefObject<Array<HTMLButtonElement | null>>,
  idx: number,
  node: HTMLButtonElement | null,
): void {
  buttonsRef.current[idx] = node;
  if (option.buttonRef) {
    (option.buttonRef as { current: HTMLButtonElement | null }).current = node;
  }
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  groupRole = 'radiogroup',
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  size = 'sm',
  className,
}: SegmentedControlProps<T>) {
  const isTablist = groupRole === 'tablist';
  const isFullWidth = fullWidth || Boolean(className?.includes('w-full'));
  const innerRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const scrubRef = useRef<ScrubState | null>(null);
  const suppressClickUntilRef = useRef<number>(0);

  const [metrics, setMetrics] = useState<readonly SegmentMetric[]>([]);
  const [scrubUi, setScrubUi] = useState<ScrubUiState | null>(null);

  const activeIndex = options.findIndex((opt) => opt.value === value);
  const focusableIndex = activeIndex >= 0 ? activeIndex : 0;
  const visualIndex = scrubUi !== null ? scrubUi.hoveredIndex : activeIndex;

  const syncMetrics = useCallback(() => {
    const { metrics: next } = measureSegmentMetrics(
      innerRef.current,
      buttonRefs.current,
      options.length,
    );
    setMetrics((prev) => {
      if (
        prev.length === next.length &&
        prev.every(
          (item, i) =>
            Math.abs(item.left - next[i]!.left) < 0.5 &&
            Math.abs(item.width - next[i]!.width) < 0.5,
        )
      ) {
        return prev;
      }
      return next;
    });
  }, [options.length]);

  useLayoutEffect(() => {
    syncMetrics();
  }, [syncMetrics, options, size, isFullWidth]);

  useEffect(() => {
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncMetrics());
    observer.observe(inner);
    return () => observer.disconnect();
  }, [syncMetrics]);

  const cancelScrub = useCallback(() => {
    const activeScrub = scrubRef.current;
    if (!activeScrub) return;
    try {
      if (innerRef.current?.hasPointerCapture?.(activeScrub.pointerId)) {
        innerRef.current.releasePointerCapture(activeScrub.pointerId);
      }
    } catch {
      // Ignore synthetic or already-released captures.
    }
    scrubRef.current = null;
    setScrubUi(null);
  }, []);

  useEffect(() => {
    if (disabled) {
      cancelScrub();
    }
  }, [disabled, cancelScrub]);

  useEffect(() => {
    if (!scrubUi?.active) return;
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancelScrub();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [cancelScrub, scrubUi?.active]);

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabled || options.length === 0) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;

      const measured = measureSegmentMetrics(innerRef.current, buttonRefs.current, options.length);
      if (measured.metrics.length > 0) {
        setMetrics(measured.metrics);
      }

      const targetBtn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        'button[role="radio"], button[role="tab"]',
      );
      let pressedIndex = targetBtn ? buttonRefs.current.indexOf(targetBtn) : -1;
      if (pressedIndex < 0 && measured.metrics.length > 0) {
        pressedIndex = findHoveredSegmentIndex(
          event.clientX - measured.innerLeft,
          measured.metrics,
          focusableIndex,
        );
      }
      if (pressedIndex < 0) return;

      try {
        innerRef.current?.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore non-capturable synthetic pointer events in tests.
      }

      const slot = measured.metrics[pressedIndex];
      const relX = event.clientX - measured.innerLeft;
      let grabOffsetX = slot ? slot.width / 2 : 0;
      if (slot && pressedIndex === activeIndex) {
        grabOffsetX = Math.max(0, Math.min(slot.width, relX - slot.left));
      }

      const innerRect = innerRef.current?.getBoundingClientRect();
      const minLeft = measured.metrics[0]?.left ?? 0;
      const lastSlot = measured.metrics[measured.metrics.length - 1];
      const maxLeft = lastSlot ? lastSlot.left : 0;

      scrubRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        grabOffsetX,
        dragged: false,
        draggedOffTrack: false,
        hoveredIndex: pressedIndex,
        committedIndex: activeIndex >= 0 ? activeIndex : pressedIndex,
        metrics: measured.metrics,
        innerLeft: measured.innerLeft,
        trackTop: innerRect ? innerRect.top : event.clientY - 17,
        trackBottom: innerRect ? innerRect.bottom : event.clientY + 17,
        minLeft,
        maxLeft,
      };

      setScrubUi({
        hoveredIndex: pressedIndex,
        thumbX: slot ? slot.left : null,
        thumbWidth: slot ? slot.width : null,
        active: true,
        dragging: false,
      });
    },
    [activeIndex, disabled, focusableIndex, options.length],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const scrub = scrubRef.current;
      if (!scrub || scrub.pointerId !== event.pointerId) return;

      // Refresh live geometry if viewport/container resized mid-drag
      const liveMeasured = measureSegmentMetrics(
        innerRef.current,
        buttonRefs.current,
        options.length,
      );
      if (liveMeasured.metrics.length === options.length) {
        scrub.metrics = liveMeasured.metrics;
        scrub.innerLeft = liveMeasured.innerLeft;
        scrub.minLeft = liveMeasured.metrics[0]?.left ?? 0;
        const lastLive = liveMeasured.metrics[liveMeasured.metrics.length - 1];
        scrub.maxLeft = lastLive ? lastLive.left : 0;
        const rect = innerRef.current?.getBoundingClientRect();
        if (rect && rect.height > 0) {
          scrub.trackTop = rect.top;
          scrub.trackBottom = rect.bottom;
        }
      }

      const dx = event.clientX - scrub.startX;
      if (!scrub.dragged && Math.abs(dx) >= DRAG_THRESHOLD_PX) {
        scrub.dragged = true;
      }

      let verticalDrift = 0;
      if (event.clientY < scrub.trackTop) {
        verticalDrift = scrub.trackTop - event.clientY;
      } else if (event.clientY > scrub.trackBottom) {
        verticalDrift = event.clientY - scrub.trackBottom;
      }
      const offTrack = verticalDrift > VERTICAL_EXIT_THRESHOLD_PX;
      scrub.draggedOffTrack = offTrack;

      if (offTrack) {
        const committedSlot = scrub.metrics[scrub.committedIndex];
        scrub.hoveredIndex = scrub.committedIndex;
        setScrubUi({
          hoveredIndex: scrub.committedIndex,
          thumbX: committedSlot ? committedSlot.left : null,
          thumbWidth: committedSlot ? committedSlot.width : null,
          active: false,
          dragging: false,
        });
        return;
      }

      const relX = event.clientX - scrub.innerLeft;
      const hoveredIndex = findHoveredSegmentIndex(relX, scrub.metrics, scrub.hoveredIndex);
      scrub.hoveredIndex = hoveredIndex;

      const hoveredSlot = scrub.metrics[hoveredIndex];
      let thumbX: number | null = hoveredSlot ? hoveredSlot.left : null;
      if (scrub.dragged && scrub.metrics.length > 0) {
        const rawX = relX - scrub.grabOffsetX;
        thumbX = clampThumbWithRubberBand(rawX, scrub.minLeft, scrub.maxLeft);
      }

      setScrubUi({
        hoveredIndex,
        thumbX,
        thumbWidth: hoveredSlot ? hoveredSlot.width : null,
        active: true,
        dragging: scrub.dragged,
      });
    },
    [options.length],
  );

  const handleTrackPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const scrub = scrubRef.current;
      if (!scrub || scrub.pointerId !== event.pointerId) return;

      const relX = event.clientX - scrub.innerLeft;
      const finalIndex =
        scrub.metrics.length > 0
          ? findHoveredSegmentIndex(relX, scrub.metrics, scrub.hoveredIndex)
          : scrub.hoveredIndex;
      const wasOffTrack = scrub.draggedOffTrack;

      try {
        if (innerRef.current?.hasPointerCapture?.(event.pointerId)) {
          innerRef.current.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore already-released pointer captures.
      }

      scrubRef.current = null;
      setScrubUi(null);
      suppressClickUntilRef.current =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 400;

      if (wasOffTrack) return;

      const target = options[finalIndex];
      if (target && !disabled) {
        onChange(target.value);
      }
    },
    [disabled, onChange, options],
  );

  const handleTrackPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrubRef.current?.pointerId === event.pointerId) {
        cancelScrub();
      }
    },
    [cancelScrub],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled || options.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const target = options[nextIndex];
      if (target) {
        onChange(target.value);
        buttonRefs.current[nextIndex]?.focus();
      }
    }
  };

  const hasVisibleThumb = visualIndex >= 0 && visualIndex < options.length;
  const activeMetric = hasVisibleThumb ? metrics[visualIndex] : undefined;
  const thumbX = scrubUi?.thumbX ?? activeMetric?.left ?? null;
  const thumbWidth = scrubUi?.thumbWidth ?? activeMetric?.width ?? null;
  const shouldScaleLift = Boolean(scrubUi?.active && !prefersReducedMotion());

  let thumbTransform = 'translate3d(0, 0, 0)';
  let resolvedThumbWidth: string | undefined;
  if (thumbX !== null && thumbWidth !== null) {
    thumbTransform = shouldScaleLift
      ? `translate3d(${thumbX.toFixed(2)}px, 0, 0) scale(1.02)`
      : `translate3d(${thumbX.toFixed(2)}px, 0, 0)`;
    resolvedThumbWidth = `${thumbWidth.toFixed(2)}px`;
  } else if (hasVisibleThumb) {
    const slotCount = Math.max(1, options.length);
    const pct = visualIndex * 100;
    thumbTransform = shouldScaleLift
      ? `translate3d(${pct}%, 0, 0) scale(1.02)`
      : `translate3d(${pct}%, 0, 0)`;
    resolvedThumbWidth = `${100 / slotCount}%`;
  }

  return (
    <div
      role={groupRole}
      aria-label={ariaLabel}
      aria-disabled={disabled ? 'true' : undefined}
      className={cn(
        isFullWidth ? 'block w-full' : 'inline-block',
        TRACK_SIZE_CLASS[size],
        disabled && 'opacity-60',
        className,
      )}
      style={{
        backgroundColor: 'var(--bg-subtle)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div
        ref={innerRef}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={handleTrackPointerUp}
        onPointerCancel={handleTrackPointerCancel}
        onLostPointerCapture={handleTrackPointerCancel}
        className={cn(
          'relative',
          isFullWidth ? 'grid w-full items-center' : 'inline-flex items-center',
          'gap-0.5 select-none',
        )}
        style={{
          touchAction: 'pan-y',
          gridTemplateColumns: isFullWidth
            ? `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))`
            : undefined,
        }}
      >
        {hasVisibleThumb ? (
          <span
            aria-hidden="true"
            data-testid="segmented-thumb"
            data-scrubbing={scrubUi?.dragging ? 'true' : 'false'}
            data-pressed={scrubUi?.active ? 'true' : 'false'}
            className={cn('kl-segment-thumb', THUMB_RADIUS_CLASS[size])}
            style={{
              width: resolvedThumbWidth,
              transform: thumbTransform,
            }}
          />
        ) : null}

        {options.map((opt, idx) => {
          const committedActive = opt.value === value;
          const visuallyHighlighted = idx === visualIndex;
          const buttonTabIndex = !disabled && idx === focusableIndex ? 0 : -1;
          return (
            <button
              key={opt.value}
              id={opt.id}
              ref={(node) => assignOptionRef(opt, buttonRefs, idx, node)}
              type="button"
              role={isTablist ? 'tab' : 'radio'}
              disabled={disabled}
              tabIndex={buttonTabIndex}
              aria-checked={isTablist ? undefined : committedActive}
              aria-selected={isTablist ? committedActive : undefined}
              aria-label={opt.ariaLabel}
              aria-haspopup={opt.ariaHasPopup}
              aria-expanded={opt.ariaExpanded}
              aria-controls={opt.ariaControls}
              data-testid={opt.testId}
              data-hovered-segment={scrubUi?.active && visuallyHighlighted ? 'true' : undefined}
              onClick={() => {
                const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                if (now < suppressClickUntilRef.current) {
                  suppressClickUntilRef.current = 0;
                  return;
                }
                if (!disabled) onChange(opt.value);
              }}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={cn(
                'kl-segment-btn group relative z-[1] inline-flex min-h-[44px] min-w-[44px] items-center justify-center border-0 bg-transparent p-0',
                disabled ? 'cursor-not-allowed' : 'cursor-pointer',
                HIT_MARGIN_CLASS[size],
                isFullWidth ? 'w-full' : undefined,
              )}
            >
              <span
                className={cn(
                  'kl-segment-label inline-flex w-full items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors duration-150',
                  PILL_SIZE_CLASS[size],
                )}
                style={{
                  color: visuallyHighlighted ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                <span className="truncate">{opt.label}</span>
                {opt.badge !== undefined ? (
                  <span
                    className="font-mono text-[11px] tabular-nums"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {opt.badge}
                  </span>
                ) : null}
                {opt.trailingIcon ? (
                  <Icon name={opt.trailingIcon} size={12} className="shrink-0 opacity-70" />
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
