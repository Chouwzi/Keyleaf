import type { ReactNode } from 'react';
import { cn } from './cn';
import { OverlayChrome } from './OverlayShell';

export interface SlideOverDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  widthClass?: string;
}

export function SlideOverDrawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  widthClass = 'max-w-[468px]',
}: SlideOverDrawerProps) {
  return (
    <OverlayChrome
      open={open}
      onClose={onClose}
      layout="drawer"
      title={title}
      subtitle={subtitle}
      subtitleMono
      closeButtonLabel="Close inspector"
      headerSurface="var(--bg-sidebar)"
      panelClassName={cn('kl-drawer-enter flex h-full w-full flex-col', widthClass)}
      panelStyle={{
        backgroundColor: 'var(--bg-card)',
        color: 'var(--text-primary)',
        borderLeft: '1px solid var(--border-hairline)',
        boxShadow: 'var(--shadow-modal)',
      }}
      footer={footer}
    >
      {children}
    </OverlayChrome>
  );
}
