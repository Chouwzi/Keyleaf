import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CustomButton } from './CustomButton';
import { trapTabKey, useFocusRestore } from './focusTrap';

export interface CustomAlertDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  cancelLabel?: string;
  confirmLabel: string;
  confirmVariant?: 'danger' | 'primary';
  confirmDisabled?: boolean;
}

export function CustomAlertDialog({
  open,
  onCancel,
  onConfirm,
  title,
  description,
  cancelLabel = 'Cancel',
  confirmLabel,
  confirmVariant = 'danger',
  confirmDisabled = false,
}: CustomAlertDialogProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCancel();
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
  }, [open, onCancel]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        WebkitBackdropFilter: 'blur(4px)',
        backdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="w-full max-w-[420px] rounded-xl p-5 outline-none"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <h2 id={titleId} className="m-0 text-[18px] font-semibold leading-[1.3] text-balance">
          {title}
        </h2>
        <p
          id={descId}
          className="m-0 mt-2 text-[14px] leading-[1.55] text-pretty"
          style={{ color: 'var(--text-secondary)' }}
        >
          {description}
        </p>

        <div className="mt-5 flex items-center justify-end gap-3">
          <CustomButton ref={cancelBtnRef} variant="secondary" onClick={onCancel}>
            {cancelLabel}
          </CustomButton>
          <CustomButton
            variant={confirmVariant}
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </CustomButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
