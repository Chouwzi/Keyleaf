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
  maxWidthClass = 'max-w-[540px]',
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
        if (document.querySelector('[data-kl-floating="true"], [role="listbox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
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
        backdropFilter: 'blur(3px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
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
          'kl-modal-enter flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-[12px] outline-none',
          maxWidthClass,
        )}
        style={{
          backgroundColor: 'var(--bg-card)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div
          className="flex shrink-0 items-start justify-between gap-3 px-5 pt-4 pb-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className="m-0 text-[16px] font-semibold leading-[1.3] tracking-[-0.015em]"
            >
              {title}
            </h2>
            {description ? (
              <p
                id={descId}
                className="m-0 mt-1 text-[12.5px] leading-[1.45]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {description}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="group -my-2 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-8 items-center justify-center rounded-[7px] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
              <Icon name="x" size={16} />
            </span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        {footer ? (
          <div
            className="flex shrink-0 items-center justify-end gap-2 px-5 py-3"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
              borderTop: '1px solid var(--border-hairline)',
            }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
