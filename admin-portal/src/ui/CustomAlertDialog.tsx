import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CustomButton } from './CustomButton';
import { trapTabKey, useFocusRestore } from './focusTrap';

export interface CustomAlertDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  extraContent?: ReactNode;
  cancelLabel?: string;
  confirmLabel: string;
  confirmVariant?: 'danger' | 'primary';
  confirmDisabled?: boolean;
  loading?: boolean;
}

export function CustomAlertDialog({
  open,
  onCancel,
  onConfirm,
  title,
  description,
  extraContent,
  cancelLabel = 'Cancel',
  confirmLabel,
  confirmVariant = 'danger',
  confirmDisabled = false,
  loading = false,
}: CustomAlertDialogProps) {
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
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
  }, [open, onCancel]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="kl-modal-enter w-full max-w-[440px] rounded-[12px] p-5 outline-none"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <h2 id={titleId} className="m-0 text-[16.5px] font-semibold leading-[1.3]">
          {title}
        </h2>
        <p
          id={descId}
          className="m-0 mt-2 text-[13.5px] leading-[1.55]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {description}
        </p>

        {extraContent ? <div className="mt-4">{extraContent}</div> : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          <CustomButton ref={cancelBtnRef} variant="outline" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </CustomButton>
          <CustomButton
            variant={confirmVariant}
            disabled={confirmDisabled}
            loading={loading}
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
