import {
  cloneElement,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { isProgrammaticFocusRestoreActive } from './focusTrap';

export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'right';

export interface TooltipProps {
  content?: string | null;
  children: ReactNode;
  placement?: TooltipPlacement;
  delayMs?: number;
  disabled?: boolean;
  className?: string;
  wrapperClassName?: string;
}

const RECENT_POINTER_MS = 280;
let lastGlobalPointerDownAt = 0;
let modalityListenersAttached = false;

function ensureModalityListeners(): void {
  if (modalityListenersAttached || typeof window === 'undefined') return;
  modalityListenersAttached = true;
  window.addEventListener(
    'pointerdown',
    () => {
      lastGlobalPointerDownAt = Date.now();
    },
    true,
  );
  window.addEventListener(
    'keydown',
    () => {
      lastGlobalPointerDownAt = 0;
    },
    true,
  );
}

function isFocusSuppressedByPointer(target: EventTarget | null): boolean {
  if (isProgrammaticFocusRestoreActive()) return true;
  if (lastGlobalPointerDownAt <= 0) return false;
  if (Date.now() - lastGlobalPointerDownAt > RECENT_POINTER_MS) return false;
  if (target instanceof Element) {
    try {
      if (target.matches(':focus-visible')) return false;
    } catch {
      // Ignore environments without :focus-visible selector support.
    }
  }
  return true;
}

function hasExpandedTrigger(wrapper: HTMLElement | null, target: EventTarget | null): boolean {
  if (Boolean(wrapper?.querySelector('[aria-expanded="true"]'))) return true;
  if (target instanceof Element && target.closest('[aria-expanded="true"]') !== null) return true;
  return false;
}

export function Tooltip({
  content,
  children,
  placement = 'top',
  delayMs = 150,
  disabled = false,
  className,
  wrapperClassName,
}: TooltipProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressedRef = useRef(false);
  const [open, setOpen] = useState(false);

  ensureModalityListeners();
  const [resolvedPlacement, setResolvedPlacement] = useState<TooltipPlacement>(placement);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 });

  const trimmed = typeof content === 'string' ? content.trim() : '';
  const isActive = !disabled && trimmed.length > 0;
  const isVisible = open && isActive;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  const isCoarsePointer = useCallback((): boolean => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    try {
      return window.matchMedia('(hover: none), (pointer: coarse)').matches;
    } catch {
      return false;
    }
  }, []);

  const scheduleShow = useCallback(
    (immediate = false) => {
      if (!isActive || isCoarsePointer()) return;
      clearTimer();
      if (immediate || delayMs <= 0) {
        setOpen(true);
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setOpen(true);
      }, delayMs);
    },
    [clearTimer, delayMs, isActive, isCoarsePointer],
  );

  useEffect(() => {
    if (!isActive) {
      hide();
    }
  }, [hide, isActive]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    const wrapper = triggerRef.current;
    if (!wrapper) return;
    const handleNativeClick = () => {
      suppressedRef.current = true;
      hide();
    };
    wrapper.addEventListener('click', handleNativeClick);
    return () => wrapper.removeEventListener('click', handleNativeClick);
  }, [hide]);

  useEffect(() => {
    if (!isVisible) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        hide();
      }
    };
    const handleScroll = () => hide();
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [hide, isVisible]);

  useLayoutEffect(() => {
    if (!isVisible || !triggerRef.current || !bubbleRef.current) return;
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const bubbleRect = bubbleRef.current.getBoundingClientRect();
    const vw = window.visualViewport?.width || window.innerWidth || 1024;
    const vh = window.visualViewport?.height || window.innerHeight || 768;
    const margin = 10;
    const gap = 8;
    const bw = bubbleRect.width || 96;
    const bh = bubbleRect.height || 28;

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
      left = nextPlacement === 'left' ? triggerRect.left - bw - gap : triggerRect.right + gap;
      top = triggerRect.top + triggerRect.height / 2 - bh / 2;
    }

    top = Math.max(margin, Math.min(top, vh - bh - margin));
    left = Math.max(margin, Math.min(left, vw - bw - margin));
    setResolvedPlacement(nextPlacement);
    setCoords({ top, left });
  }, [isVisible, placement, trimmed]);

  const canAttachToChild = isValidElement(children) && children.type !== Fragment;
  const describedChild = (() => {
    if (!isVisible || !canAttachToChild) return children;
    const child = children as ReactElement<{ 'aria-describedby'?: string }>;
    const existing = child.props['aria-describedby'];
    const merged = [existing, tooltipId].filter(Boolean).join(' ');
    return cloneElement(child, { 'aria-describedby': merged || undefined });
  })();

  return (
    <>
      <span
        ref={triggerRef}
        className={cn('inline-flex max-w-full items-center', wrapperClassName)}
        aria-describedby={!canAttachToChild && isVisible ? tooltipId : undefined}
        onMouseEnter={
          isActive
            ? (event) => {
                if (suppressedRef.current || hasExpandedTrigger(triggerRef.current, event.target)) {
                  return;
                }
                scheduleShow(false);
              }
            : undefined
        }
        onMouseLeave={() => {
          suppressedRef.current = false;
          hide();
        }}
        onPointerLeave={() => {
          suppressedRef.current = false;
          hide();
        }}
        onFocus={
          isActive
            ? (event) => {
                if (
                  suppressedRef.current ||
                  hasExpandedTrigger(triggerRef.current, event.target) ||
                  isFocusSuppressedByPointer(event.target)
                ) {
                  return;
                }
                scheduleShow(true);
              }
            : undefined
        }
        onBlur={() => {
          suppressedRef.current = false;
          hide();
        }}
        onPointerDown={() => {
          suppressedRef.current = true;
          hide();
        }}
      >
        {describedChild}
      </span>

      {isVisible && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={bubbleRef}
              id={tooltipId}
              role="tooltip"
              data-vn-tooltip="true"
              data-placement={resolvedPlacement}
              className={cn('kl-tooltip select-none', className)}
              style={{
                top: `${coords.top}px`,
                left: `${coords.left}px`,
                caretColor: 'transparent',
              }}
            >
              {trimmed}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
