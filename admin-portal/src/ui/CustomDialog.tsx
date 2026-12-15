import type { ReactNode, RefObject } from 'react';
import { cn } from './cn';
import { OverlayChrome } from './OverlayShell';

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
  return (
    <OverlayChrome
      open={open}
      onClose={onClose}
      layout="center"
      blurBackdrop
      title={title}
      subtitle={description}
      closeButtonLabel="Close dialog"
      initialFocusRef={initialFocusRef}
      panelClassName={cn(
        'kl-modal-enter flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-[12px] sm:max-h-[90dvh]',
        maxWidthClass,
      )}
      panelStyle={{
        backgroundColor: 'var(--bg-card)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-hairline)',
        boxShadow: 'var(--shadow-modal)',
      }}
      footer={footer}
    >
      {children}
    </OverlayChrome>
  );
}
