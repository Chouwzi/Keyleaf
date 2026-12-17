import { useId, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { useBodyScrollLock, useOverlayFocus } from './focusTrap';
import { Icon } from './Icon';

export interface OverlayShellProps {
  open: boolean;
  onDismiss: () => void;
  role: 'dialog' | 'alertdialog';
  layout: 'center' | 'drawer';
  blurBackdrop?: boolean;
  backdropLabel?: string;
  respectFloating?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  panelClassName: string;
  panelStyle: CSSProperties;
  ariaTitleId?: string;
  ariaDescId?: string;
  children: ReactNode;
}

export function OverlayShell({
  open,
  onDismiss,
  role,
  layout,
  blurBackdrop = false,
  backdropLabel = 'Dismiss overlay',
  respectFloating = true,
  initialFocusRef,
  panelClassName,
  panelStyle,
  ariaTitleId,
  ariaDescId,
  children,
}: OverlayShellProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);

  useOverlayFocus({
    open,
    panelRef,
    initialFocusRef,
    respectFloating,
    onDismiss,
  });

  useBodyScrollLock(open);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={cn(
        'fixed inset-0 flex',
        layout === 'drawer'
          ? 'justify-end'
          : 'items-end justify-center p-2 sm:items-center sm:p-4',
      )}
      style={{ zIndex: 'var(--z-modal)' }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={backdropLabel}
        onClick={onDismiss}
        className={cn(
          'fixed inset-0 cursor-default border-0 p-0',
          blurBackdrop && 'kl-backdrop-blur',
        )}
        style={{
          backgroundColor: 'var(--scrim)',
        }}
      />
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={ariaTitleId}
        aria-describedby={ariaDescId}
        tabIndex={-1}
        className={cn('relative z-10 outline-none', panelClassName)}
        style={panelStyle}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

export interface OverlayChromeProps {
  open: boolean;
  onClose: () => void;
  layout: 'center' | 'drawer';
  title: string;
  subtitle?: string;
  subtitleMono?: boolean;
  closeButtonLabel: string;
  headerSurface?: string;
  panelClassName: string;
  panelStyle: CSSProperties;
  blurBackdrop?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  footer?: ReactNode;
  children: ReactNode;
}

export function OverlayChrome({
  open,
  onClose,
  layout,
  title,
  subtitle,
  subtitleMono = false,
  closeButtonLabel,
  headerSurface,
  panelClassName,
  panelStyle,
  blurBackdrop = false,
  initialFocusRef,
  footer,
  children,
}: OverlayChromeProps) {
  const titleId = useId();
  const descId = useId();

  return (
    <OverlayShell
      open={open}
      onDismiss={onClose}
      role="dialog"
      layout={layout}
      blurBackdrop={blurBackdrop}
      initialFocusRef={initialFocusRef}
      panelClassName={panelClassName}
      panelStyle={panelStyle}
      ariaTitleId={titleId}
      ariaDescId={subtitle && !subtitleMono ? descId : undefined}
    >
      <div
        className="flex shrink-0 items-start justify-between gap-3 px-4 py-3.5 sm:px-5 sm:py-4"
        style={{
          backgroundColor: headerSurface,
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="min-w-0">
          <h2
            id={titleId}
            className={cn(
              'm-0 text-[16px] font-semibold leading-[1.3] tracking-[-0.015em]',
              layout === 'drawer' && 'truncate',
            )}
          >
            {title}
          </h2>
          {subtitle ? (
            <p
              id={subtitleMono ? undefined : descId}
              className={cn(
                'm-0 mt-1',
                subtitleMono
                  ? 'truncate font-mono text-[12px] tabular-nums'
                  : 'text-[12.5px] leading-[1.45]',
              )}
              style={{ color: 'var(--text-secondary)' }}
            >
              {subtitle}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={closeButtonLabel}
          className="group -my-2 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span className="inline-flex size-8 items-center justify-center rounded-[7px] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
            <Icon name="x" size={16} />
          </span>
        </button>
      </div>

      <div className="kl-scroll-subtle flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>

      {footer ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            borderTop: '1px solid var(--border-hairline)',
          }}
        >
          {footer}
        </div>
      ) : null}
    </OverlayShell>
  );
}
