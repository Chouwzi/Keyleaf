import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  onEscapeDismiss?: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  ariaLabel: string;
  align?: 'start' | 'center' | 'end';
  placement?: 'bottom' | 'top';
  focusFirst?: boolean;
  className?: string;
  children: ReactNode;
}

export function Popover({
  open,
  onClose,
  onEscapeDismiss,
  anchorRef,
  ariaLabel,
  align = 'end',
  placement = 'bottom',
  focusFirst = false,
  className,
  children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 16, left: 16 });

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !panelRef.current) return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const panelRect = panelRef.current.getBoundingClientRect();
    const vw = window.visualViewport?.width || window.innerWidth || 1024;
    const vh = window.visualViewport?.height || window.innerHeight || 768;
    const margin = 12;
    const width = panelRect.width || 240;
    const height = panelRect.height || 120;

    let top =
      placement === 'top' ? anchorRect.top - height - 6 : anchorRect.bottom + 6;
    if (top + height > vh - margin && anchorRect.top - height - 6 >= margin) {
      top = anchorRect.top - height - 6;
    } else if (top < margin) {
      top = Math.min(vh - height - margin, anchorRect.bottom + 6);
    }
    top = Math.max(margin, Math.min(top, vh - height - margin));

    let left =
      align === 'center'
        ? anchorRect.left + (anchorRect.width - width) / 2
        : align === 'end'
          ? anchorRect.right - width
          : anchorRect.left;
    left = Math.max(margin, Math.min(left, vw - width - margin));
    setCoords({ top, left });
  }, [open, anchorRef, align, placement]);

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
        if (document.querySelector('[data-vn-floating="true"], [role="listbox"]')) {
          return;
        }
        event.preventDefault();
        onClose();
        anchorRef.current?.focus();
        onEscapeDismiss?.();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const insideFloatingChild =
        target instanceof Element && Boolean(target.closest('[data-vn-floating="true"]'));
      if (
        target &&
        !insideFloatingChild &&
        !panelRef.current?.contains(target) &&
        !anchorRef.current?.contains(target)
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
  }, [open, onClose, onEscapeDismiss, anchorRef]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      tabIndex={-1}
      className={cn('fixed rounded-xl p-3', className)}
      style={{
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: 'calc(var(--vn-viewport-height, 100dvh) - 24px)',
        overflowY: 'auto',
        zIndex: 'var(--z-popover)',
        backgroundColor: 'var(--bg-elevated)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-hairline)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
