import { useId, useRef, type ReactNode } from 'react';
import { CustomButton } from './CustomButton';
import { OverlayShell } from './OverlayShell';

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
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  return (
    <OverlayShell
      open={open}
      onDismiss={onCancel}
      role="alertdialog"
      layout="center"
      respectFloating={false}
      initialFocusRef={cancelBtnRef}
      ariaTitleId={titleId}
      ariaDescId={descId}
      panelClassName="kl-modal-enter w-full max-w-[440px] rounded-[12px] p-5"
      panelStyle={{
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
    </OverlayShell>
  );
}
