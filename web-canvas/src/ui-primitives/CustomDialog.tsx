import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { getFocusableElements, trapTabKey, useFocusRestore } from './focusTrap';
import { Icon } from './Icon';

export interface CustomDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  initialFocusRef?: RefObject<HTMLElement | null>;
  maxWidthClass?: string;
}

export function CustomDialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  initialFocusRef,
  maxWidthClass = 'max-w-[480px]',
}: CustomDialogProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) {
      const target = initialFocusRef?.current ?? getFocusableElements(panel)[0] ?? panel;
      target.focus();
    }

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        if (document.querySelector('[data-vn-floating="true"], [role="listbox"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', handleCaptureKeyDown, true);
    window.addEventListener('keydown', handleBubbleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleCaptureKeyDown, true);
      window.removeEventListener('keydown', handleBubbleKeyDown);
    };
  }, [open, onClose, initialFocusRef]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={cn(
          'flex w-full flex-col rounded-xl outline-none',
          maxWidthClass,
        )}
        style={{
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) * 0.9)',
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <div
          className="flex min-h-[56px] shrink-0 items-center justify-between gap-3 px-5 py-3"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <div className="min-w-0">
            <h2 id={titleId} className="m-0 text-[18px] font-semibold leading-[1.3] text-balance">
              {title}
            </h2>
            {description ? (
              <p
                id={descId}
                className="m-0 mt-1 text-[13px] leading-[1.45] text-pretty"
                style={{ color: 'var(--text-secondary)' }}
              >
                {description}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg hover:bg-[var(--bg-subtle)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="x" size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        {footer ? (
          <div
            className="flex shrink-0 items-center justify-end gap-3 px-5 py-3"
            style={{ borderTop: '1px solid var(--border-hairline)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
