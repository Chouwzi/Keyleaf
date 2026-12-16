import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';

export interface PopoverProps {
  id?: string;
  open: boolean;
  onClose: () => void;
  onEscapeDismiss?: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  arrowAnchorRef?: RefObject<HTMLElement | null>;
  ariaLabel: string;
  /** Semantic ARIA role for the portal surface (defaults to 'dialog'). */
  role?: 'dialog' | 'region';
  align?: 'start' | 'center' | 'end';
  placement?: 'bottom' | 'top' | 'left' | 'right';
  offsetPx?: number;
  /** Minimum distance (px) from the top of the viewport (e.g. to clear TopCourseStrip). */
  minTopPx?: number;
  /** Optional CSS max-height override (applied inline so it takes precedence over the default viewport cap). */
  maxHeight?: string;
  /** Optional CSS overflow-y override (e.g. 'hidden' for flex popovers with an internal scroll pane). */
  overflowY?: 'auto' | 'hidden' | 'visible';
  focusFirst?: boolean;
  showArrow?: boolean;
  floating?: boolean;
  className?: string;
  children: ReactNode;
}

export function Popover({
  id,
  open,
  onClose,
  onEscapeDismiss,
  anchorRef,
  arrowAnchorRef,
  ariaLabel,
  role = 'dialog',
  align = 'end',
  placement = 'bottom',
  offsetPx,
  minTopPx,
  maxHeight,
  overflowY,
  focusFirst = false,
  showArrow = false,
  floating = false,
  className,
  children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    resolvedPlacement: 'bottom' | 'top' | 'left' | 'right';
    arrowLeft: number;
    inDialog: boolean;
  }>({ top: 16, left: 16, resolvedPlacement: placement, arrowLeft: 24, inDialog: false });

  const effectiveFloating = floating || coords.inDialog;

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !panelRef.current) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const inDialog = Boolean(anchor.closest('[role="dialog"], [role="alertdialog"]'));
      const anchorRect = anchor.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const vw = window.visualViewport?.width || window.innerWidth || 1024;
      const vh = window.visualViewport?.height || window.innerHeight || 768;
      const margin = 12;
      const topMargin = minTopPx ?? margin;
      const gap = offsetPx ?? (showArrow ? 10 : 6);
      const width = panelRect.width || 240;
      const height = panelRect.height || 120;

      if (placement === 'left' || placement === 'right') {
        let resolvedPlacement: 'left' | 'right' = placement;
        let left =
          placement === 'left' ? anchorRect.left - width - gap : anchorRect.right + gap;
        if (placement === 'left' && left < margin && anchorRect.right + gap + width <= vw - margin) {
          left = anchorRect.right + gap;
          resolvedPlacement = 'right';
        } else if (placement === 'right' && left + width > vw - margin && anchorRect.left - gap - width >= margin) {
          left = anchorRect.left - width - gap;
          resolvedPlacement = 'left';
        }
        left = Math.max(margin, Math.min(left, vw - width - margin));
        const centeredTop = anchorRect.top + anchorRect.height / 2 - height / 2;
        const maxTop = Math.max(topMargin, vh - height - margin);
        const top = Math.max(topMargin, Math.min(centeredTop, maxTop));
        setCoords((prev) =>
          prev.top === top &&
          prev.left === left &&
          prev.resolvedPlacement === resolvedPlacement &&
          prev.inDialog === inDialog
            ? prev
            : { top, left, resolvedPlacement, arrowLeft: 24, inDialog },
        );
        return;
      }

      let resolvedPlacement: 'bottom' | 'top' = placement;
      let top =
        placement === 'top' ? anchorRect.top - height - gap : anchorRect.bottom + gap;
      if (top + height > vh - margin && anchorRect.top - height - gap >= topMargin) {
        top = anchorRect.top - height - gap;
        resolvedPlacement = 'top';
      } else if (top < topMargin) {
        top = Math.min(Math.max(topMargin, vh - height - margin), anchorRect.bottom + gap);
        resolvedPlacement = 'bottom';
      }
      top = Math.max(topMargin, Math.min(top, Math.max(topMargin, vh - height - margin)));

      const arrowRect = arrowAnchorRef?.current?.getBoundingClientRect() ?? anchorRect;
      let left =
        align === 'center'
          ? arrowRect.left + arrowRect.width / 2 - width / 2
          : align === 'end'
            ? arrowRect.right - width
            : arrowRect.left;
      left = Math.max(margin, Math.min(left, vw - width - margin));
      const anchorCenterX = arrowRect.left + arrowRect.width / 2;
      const arrowLeft = Math.max(18, Math.min(width - 18, anchorCenterX - left));
      setCoords((prev) =>
        prev.top === top &&
        prev.left === left &&
        prev.resolvedPlacement === resolvedPlacement &&
        prev.arrowLeft === arrowLeft &&
        prev.inDialog === inDialog
          ? prev
          : { top, left, resolvedPlacement, arrowLeft, inDialog },
      );
    };

    updatePosition();
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(updatePosition) : null;
    observer?.observe(panelRef.current);
    window.addEventListener('resize', updatePosition);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, anchorRef, arrowAnchorRef, align, placement, offsetPx, minTopPx, showArrow]);

  useLayoutEffect(() => {
    if (!open || !focusFirst) return;
    panelRef.current
      ?.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )
      ?.focus();
  }, [open, focusFirst]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (
          !effectiveFloating &&
          document.querySelector('[data-vn-floating="true"], [role="listbox"]')
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorRef.current?.focus();
        onEscapeDismiss?.();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const insideFloatingChild =
        !effectiveFloating &&
        target instanceof Element &&
        Boolean(target.closest('[data-vn-floating="true"]'));
      if (
        target &&
        !insideFloatingChild &&
        !panelRef.current?.contains(target) &&
        !anchorRef.current?.contains(target) &&
        !arrowAnchorRef?.current?.contains(target)
      ) {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [open, onClose, onEscapeDismiss, anchorRef, arrowAnchorRef, effectiveFloating]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      tabIndex={-1}
      data-vn-floating={effectiveFloating ? 'true' : undefined}
      data-placement={coords.resolvedPlacement}
      className={cn('kl-popover-enter kl-scroll-subtle fixed overscroll-contain rounded-xl p-3', className)}
      style={{
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: maxHeight ?? 'calc(var(--vn-viewport-height, 100dvh) - 24px)',
        overflowY: overflowY ?? (showArrow ? 'visible' : 'auto'),
        zIndex: effectiveFloating ? 'calc(var(--z-modal) + 10)' : 'var(--z-popover)',
        backgroundColor: 'var(--bg-elevated)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-hairline)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {showArrow && (coords.resolvedPlacement === 'bottom' || coords.resolvedPlacement === 'top') ? (
        <svg
          aria-hidden="true"
          focusable="false"
          width="16"
          height="9"
          viewBox="0 0 16 9"
          className="pointer-events-none absolute select-none overflow-visible"
          style={{
            left: `${coords.arrowLeft - 8}px`,
            ...(coords.resolvedPlacement === 'bottom'
              ? { top: '-8px' }
              : { bottom: '-8px' }),
            caretColor: 'transparent',
          }}
        >
          {coords.resolvedPlacement === 'bottom' ? (
            <>
              <path
                d="M 0.5 9 L 0.5 7.5 L 8 0.5 L 15.5 7.5 L 15.5 9 Z"
                fill="var(--bg-elevated)"
              />
              <path
                d="M 0.5 7.5 L 8 0.5 L 15.5 7.5"
                fill="none"
                stroke="var(--border-hairline)"
                strokeWidth="1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          ) : (
            <>
              <path
                d="M 0.5 0 L 0.5 1.5 L 8 8.5 L 15.5 1.5 L 15.5 0 Z"
                fill="var(--bg-elevated)"
              />
              <path
                d="M 0.5 1.5 L 8 8.5 L 15.5 1.5"
                fill="none"
                stroke="var(--border-hairline)"
                strokeWidth="1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          )}
        </svg>
      ) : null}
      {children}
    </div>,
    document.body,
  );
}
