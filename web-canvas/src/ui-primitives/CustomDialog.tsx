import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { getFocusableElements, trapTabKey, useFocusRestore } from './focusTrap';
import { Icon } from './Icon';

export interface CustomDialogProps {
  open: boolean;
  onClose: () => void;
  closeLabel?: string;
  title: string;
  description?: string;
  subheader?: ReactNode;
  bodyRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  footer?: ReactNode;
  initialFocusRef?: RefObject<HTMLElement | null>;
  maxWidthClass?: string;
  maxHeightStyle?: string;
}

export function CustomDialog({
  open,
  onClose,
  closeLabel = 'Close',
  title,
  description,
  subheader,
  bodyRef,
  children,
  footer,
  initialFocusRef,
  maxWidthClass = 'max-w-[480px]',
  maxHeightStyle = 'calc(var(--vn-viewport-height, 100dvh) * 0.9)',
}: CustomDialogProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) {
      const target = initialFocusRef?.current ?? getFocusableElements(panel)[0] ?? panel;
      target.focus();
    }
  }, [open, initialFocusRef]);

  useEffect(() => {
    if (!open) return;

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
        onCloseRef.current();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Tab' && panelRef.current) {
        const floatingDialogs = document.querySelectorAll<HTMLElement>(
          '[data-vn-floating="true"][role="dialog"]',
        );
        const activeFloating =
          floatingDialogs.length > 0 ? floatingDialogs[floatingDialogs.length - 1] : null;
        trapTabKey(event, activeFloating ?? panelRef.current);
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
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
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
          'kl-modal-enter flex w-full flex-col overflow-hidden rounded-[16px] outline-none',
          maxWidthClass,
        )}
        style={{
          maxHeight: maxHeightStyle,
          backgroundColor: 'var(--bg-card)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-settings)',
        }}
      >
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-[22px] pt-[18px] pb-[14px]"
          style={{
            borderBottom: subheader ? 'none' : '1px solid var(--border-hairline)',
          }}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className="m-0 text-[17px] font-semibold leading-[1.3] tracking-[-0.015em] text-balance"
            >
              {title}
            </h2>
            {description ? (
              <p
                id={descId}
                className="m-0 mt-1 text-[12.5px] leading-[1.45] text-pretty"
                style={{ color: 'var(--text-secondary)' }}
              >
                {description}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="group -my-1.5 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
              <Icon name="x" size={16} />
            </span>
          </button>
        </div>

        {subheader ? (
          <div
            className="shrink-0 px-[22px] pb-3"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            {subheader}
          </div>
        ) : null}

        <div
          ref={bodyRef}
          className="kl-scroll-subtle flex-1 overflow-y-auto overscroll-contain px-[22px] py-[18px]"
        >
          {children}
        </div>

        {footer ? (
          <div
            className="flex shrink-0 items-center justify-end gap-2 px-[22px] pt-[14px] pb-[18px]"
            style={{
              backgroundColor: 'var(--bg-rail)',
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
