import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { Icon } from './Icon';

export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'right';

export interface CustomTooltipProps {
  content?: string | null;
  children: ReactNode;
  placement?: TooltipPlacement;
  delayMs?: number;
  disabled?: boolean;
  /** Allows tapping/clicking the wrapper to toggle visibility (useful for touch devices). */
  tapToggle?: boolean;
  className?: string;
  wrapperClassName?: string;
}

interface PositionedCoords {
  top: number;
  left: number;
  placement: TooltipPlacement;
  maxWidth: number;
}

function computeTooltipCoords(
  triggerEl: HTMLElement,
  bubbleEl: HTMLElement,
  placement: TooltipPlacement,
  gap: number,
  fallbackHeight: number,
): PositionedCoords {
  const triggerRect = triggerEl.getBoundingClientRect();
  const vw = window.visualViewport?.width || window.innerWidth || 1024;
  const vh = window.visualViewport?.height || window.innerHeight || 768;
  const margin = 12;
  const maxWidth = Math.min(264, Math.max(160, vw - margin * 2));

  const bubbleRect = bubbleEl.getBoundingClientRect();
  const bw = Math.min(bubbleRect.width || 180, maxWidth);
  const bh = bubbleRect.height || fallbackHeight;

  let nextPlacement: TooltipPlacement = placement;
  let top = 0;
  let left = 0;

  if (placement === 'top' || placement === 'bottom') {
    const fitsTop = triggerRect.top - bh - gap >= margin;
    const fitsBottom = triggerRect.bottom + bh + gap <= vh - margin;
    if (placement === 'top' && !fitsTop && fitsBottom) {
      nextPlacement = 'bottom';
    } else if (placement === 'bottom' && !fitsBottom && fitsTop) {
      nextPlacement = 'top';
    }
    top = nextPlacement === 'top' ? triggerRect.top - bh - gap : triggerRect.bottom + gap;
    left = triggerRect.left + triggerRect.width / 2 - bw / 2;
  } else {
    const fitsLeft = triggerRect.left - bw - gap >= margin;
    const fitsRight = triggerRect.right + bw + gap <= vw - margin;
    if (placement === 'left' && !fitsLeft && fitsRight) {
      nextPlacement = 'right';
    } else if (placement === 'right' && !fitsRight && fitsLeft) {
      nextPlacement = 'left';
    }
    if ((nextPlacement === 'left' && !fitsLeft) || (nextPlacement === 'right' && !fitsRight)) {
      nextPlacement = triggerRect.top - bh - gap >= margin ? 'top' : 'bottom';
      top = nextPlacement === 'top' ? triggerRect.top - bh - gap : triggerRect.bottom + gap;
      left = triggerRect.left + triggerRect.width / 2 - bw / 2;
    } else {
      left = nextPlacement === 'left' ? triggerRect.left - bw - gap : triggerRect.right + gap;
      top = triggerRect.top + triggerRect.height / 2 - bh / 2;
    }
  }

  top = Math.max(margin, Math.min(top, Math.max(margin, vh - bh - margin)));
  left = Math.max(margin, Math.min(left, Math.max(margin, vw - bw - margin)));

  return { top, left, placement: nextPlacement, maxWidth };
}

function useTooltipPositionAndDismiss(params: {
  isVisible: boolean;
  contentKey: string;
  placement: TooltipPlacement;
  gap: number;
  fallbackHeight: number;
  triggerRef: RefObject<HTMLElement | null>;
  bubbleRef: RefObject<HTMLDivElement | null>;
  closeAll: () => void;
}): PositionedCoords {
  const {
    isVisible,
    contentKey,
    placement,
    gap,
    fallbackHeight,
    triggerRef,
    bubbleRef,
    closeAll,
  } = params;

  const [coords, setCoords] = useState<PositionedCoords>({
    top: -9999,
    left: -9999,
    placement,
    maxWidth: 260,
  });

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || !bubbleRef.current) return;
    setCoords(
      computeTooltipCoords(triggerRef.current, bubbleRef.current, placement, gap, fallbackHeight),
    );
  }, [bubbleRef, fallbackHeight, gap, placement, triggerRef]);

  useLayoutEffect(() => {
    if (!isVisible) return;
    updatePosition();
  }, [contentKey, isVisible, updatePosition]);

  useEffect(() => {
    if (!isVisible) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAll();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || bubbleRef.current?.contains(target)) {
        return;
      }
      closeAll();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [bubbleRef, closeAll, isVisible, triggerRef, updatePosition]);

  return coords;
}

interface TooltipBubbleProps {
  bubbleRef: RefObject<HTMLDivElement | null>;
  tooltipId: string;
  coords: PositionedCoords;
  className?: string;
  text: string;
}

function TooltipBubble({ bubbleRef, tooltipId, coords, className, text }: TooltipBubbleProps) {
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={bubbleRef}
      id={tooltipId}
      role="tooltip"
      data-kl-floating="true"
      data-kl-tooltip="true"
      data-placement={coords.placement}
      className={cn(
        'kl-tooltip-enter fixed rounded-[8px] px-2.5 py-2 text-[12px] font-normal leading-[1.45] text-pretty',
        className,
      )}
      style={{
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        maxWidth: `${coords.maxWidth}px`,
        zIndex: 'var(--z-tooltip)',
        backgroundColor: 'var(--bg-elevated)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-strong)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {text}
    </div>,
    document.body,
  );
}

export function CustomTooltip({
  content,
  children,
  placement = 'top',
  delayMs = 120,
  disabled = false,
  tapToggle = false,
  className,
  wrapperClassName,
}: CustomTooltipProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);

  const trimmed = typeof content === 'string' ? content.trim() : '';
  const isActive = !disabled && trimmed.length > 0;
  const isVisible = isActive && (hovered || focused || pinned);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(() => {
    clearTimer();
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }, [clearTimer]);

  const scheduleHoverOpen = useCallback(() => {
    if (!isActive) return;
    clearTimer();
    if (delayMs <= 0) {
      setHovered(true);
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setHovered(true);
    }, delayMs);
  }, [clearTimer, delayMs, isActive]);

  useEffect(() => {
    if (!isActive) closeAll();
  }, [closeAll, isActive]);

  useEffect(() => clearTimer, [clearTimer]);

  // Attach hover, focus, and optional touch tap-toggle listeners via DOM effect so the wrapper
  // stays a non-interactive span (preserving native disabled button semantics & a11y rules).
  useEffect(() => {
    const node = triggerRef.current;
    if (!node) return;

    const handleMouseEnter = () => {
      if (isActive) scheduleHoverOpen();
    };
    const handleMouseLeave = () => {
      clearTimer();
      setHovered(false);
    };
    const handleFocusIn = () => {
      if (isActive) setFocused(true);
    };
    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (next && (node.contains(next) || bubbleRef.current?.contains(next))) {
        return;
      }
      setFocused(false);
      setPinned(false);
    };
    const handleClick = (event: MouseEvent) => {
      if (!isActive || !tapToggle) return;
      event.stopPropagation();
      setPinned((prev) => !prev);
    };

    node.addEventListener('mouseenter', handleMouseEnter);
    node.addEventListener('mouseleave', handleMouseLeave);
    node.addEventListener('focusin', handleFocusIn);
    node.addEventListener('focusout', handleFocusOut);
    if (tapToggle) {
      node.addEventListener('click', handleClick);
    }

    return () => {
      node.removeEventListener('mouseenter', handleMouseEnter);
      node.removeEventListener('mouseleave', handleMouseLeave);
      node.removeEventListener('focusin', handleFocusIn);
      node.removeEventListener('focusout', handleFocusOut);
      if (tapToggle) {
        node.removeEventListener('click', handleClick);
      }
    };
  }, [clearTimer, isActive, scheduleHoverOpen, tapToggle]);

  const coords = useTooltipPositionAndDismiss({
    isVisible,
    contentKey: trimmed,
    placement,
    gap: 8,
    fallbackHeight: 32,
    triggerRef,
    bubbleRef,
    closeAll,
  });

  const hasHiddenWrapper = Boolean(
    wrapperClassName && /(?:^|\s)hidden(?:\s|$)/.test(wrapperClassName),
  );

  return (
    <>
      <span
        ref={triggerRef}
        className={cn(
          !hasHiddenWrapper && 'inline-flex',
          'max-w-full items-center',
          wrapperClassName,
        )}
        aria-describedby={isVisible ? tooltipId : undefined}
      >
        {children}
      </span>

      {isVisible ? (
        <TooltipBubble
          bubbleRef={bubbleRef}
          tooltipId={tooltipId}
          coords={coords}
          className={className}
          text={trimmed}
        />
      ) : null}
    </>
  );
}

export interface InfoTooltipProps {
  content: string;
  label: string;
  placement?: TooltipPlacement;
  className?: string;
}

/**
 * Compact info trigger (`?` icon) with a full 44x44px touch target via negative margin.
 * Supports desktop hover, keyboard Tab focus, mobile tap toggle, outside tap, and Escape dismiss.
 */
export function InfoTooltip({
  content,
  label,
  placement = 'top',
  className,
}: InfoTooltipProps) {
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);

  const isVisible = hovered || focused || pinned;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(() => {
    clearTimer();
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  const coords = useTooltipPositionAndDismiss({
    isVisible,
    contentKey: content,
    placement,
    gap: 4,
    fallbackHeight: 36,
    triggerRef: buttonRef,
    bubbleRef,
    closeAll,
  });

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-expanded={isVisible}
        aria-describedby={isVisible ? tooltipId : undefined}
        onMouseEnter={() => {
          clearTimer();
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setHovered(true);
          }, 90);
        }}
        onMouseLeave={() => {
          clearTimer();
          setHovered(false);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setPinned(false);
        }}
        onClick={(event) => {
          event.stopPropagation();
          setPinned((prev) => {
            const next = !prev;
            if (!next) {
              setHovered(false);
              setFocused(false);
            }
            return next;
          });
        }}
        className={cn(
          'group -m-3 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 align-middle',
          className,
        )}
        style={{ color: isVisible ? 'var(--accent-text)' : 'var(--text-muted)' }}
      >
        <span
          className="inline-flex size-[18px] items-center justify-center rounded-full transition-colors duration-150 group-hover:bg-[var(--accent-soft)] group-hover:text-[var(--accent-text)]"
          style={{
            backgroundColor: isVisible ? 'var(--accent-soft)' : 'transparent',
          }}
        >
          <Icon name="help-circle" size={14} />
        </span>
      </button>

      {isVisible ? (
        <TooltipBubble
          bubbleRef={bubbleRef}
          tooltipId={tooltipId}
          coords={coords}
          text={content}
        />
      ) : null}
    </>
  );
}
