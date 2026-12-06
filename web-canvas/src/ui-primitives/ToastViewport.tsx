import type { CSSProperties, FocusEvent } from 'react';
import { cn } from './cn';
import { Icon } from './Icon';
import {
  useToast,
  useToastTimerControl,
  type ToastItem,
  type ToastKind,
} from './ToastContext';

export interface ToastViewportProps {
  isCompact?: boolean;
  className?: string;
}

const KIND_STYLES: Record<ToastKind, { chipBg: string; chipColor: string }> = {
  info: {
    chipBg: 'var(--accent-soft-alpha)',
    chipColor: 'var(--accent-text)',
  },
  success: {
    chipBg: 'var(--success-soft)',
    chipColor: 'var(--success-text)',
  },
  warning: {
    chipBg: 'var(--warning-soft)',
    chipColor: 'var(--warning-text)',
  },
  error: {
    chipBg: 'var(--danger-soft)',
    chipColor: 'var(--danger-text)',
  },
};

function ToastIconBadge({ toast }: { toast: ToastItem }) {
  const colors = KIND_STYLES[toast.kind];
  const style: CSSProperties = {
    backgroundColor: colors.chipBg,
    color: colors.chipColor,
  };

  return (
    <span
      aria-hidden="true"
      className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-lg"
      style={style}
    >
      {toast.kind === 'info' && toast.livePulse ? (
        <span
          className="kl-rec-pulse inline-block size-2 rounded-full"
          style={{ backgroundColor: 'var(--danger)' }}
        />
      ) : toast.kind === 'success' ? (
        <Icon name="check" size={15} />
      ) : toast.kind === 'warning' ? (
        <Icon name="alert-triangle" size={15} />
      ) : toast.kind === 'error' ? (
        <Icon name="x-circle" size={15} />
      ) : (
        <Icon name="info" size={15} />
      )}
    </span>
  );
}

export function ToastViewport({ isCompact, className }: ToastViewportProps) {
  const { toasts, dismissToast } = useToast();
  const { pauseToast, resumeToast } = useToastTimerControl();

  if (toasts.length === 0) return null;

  const positionClass =
    isCompact === true
      ? 'inset-x-4 bottom-[88px] mx-auto max-w-[358px]'
      : isCompact === false
        ? 'bottom-5 right-6 w-full max-w-[420px]'
        : 'inset-x-4 bottom-[88px] mx-auto max-w-[358px] min-[960px]:inset-x-auto min-[960px]:bottom-5 min-[960px]:right-6 min-[960px]:mx-0 min-[960px]:w-full min-[960px]:max-w-[420px]';

  return (
    <div
      data-testid="toast-viewport"
      aria-label="Notifications"
      className={cn(
        'pointer-events-none fixed flex flex-col gap-2.5',
        positionClass,
        className,
      )}
      style={{ zIndex: 'var(--z-toast)' }}
    >
      {toasts.map((toast) => {
        const isAssertive = toast.kind === 'warning' || toast.kind === 'error';
        const kindStyle = KIND_STYLES[toast.kind];

        const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            resumeToast(toast.id);
          }
        };

        return (
          <div
            key={toast.id}
            role={isAssertive ? 'alert' : 'status'}
            aria-live={isAssertive ? 'assertive' : 'polite'}
            aria-atomic="true"
            data-toast-kind={toast.kind}
            data-toast-id={toast.id}
            onMouseEnter={() => pauseToast(toast.id)}
            onMouseLeave={() => resumeToast(toast.id)}
            onFocus={() => pauseToast(toast.id)}
            onBlur={handleBlur}
            className="kl-toast-enter pointer-events-auto flex items-center gap-2.5 rounded-xl py-2 pl-3.5 pr-1.5"
            style={{
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-toast)',
            }}
          >
            <ToastIconBadge toast={toast} />

            <div className="min-w-0 flex-1 py-0.5">
              <div
                className="text-[13.5px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                {toast.title}
              </div>
              {toast.description ? (
                <div
                  className="mt-0.5 text-[12.5px] leading-[1.45]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {toast.description}
                </div>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              {toast.action ? (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    dismissToast(toast.id);
                  }}
                  className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg px-1 transition-opacity duration-150 ease-out hover:opacity-85"
                >
                  <span
                    className="inline-flex h-7 items-center justify-center rounded-[6px] px-2.5 text-[12px] font-medium whitespace-nowrap"
                    style={{
                      backgroundColor: kindStyle.chipBg,
                      color: kindStyle.chipColor,
                    }}
                  >
                    {toast.action.label}
                  </span>
                </button>
              ) : null}

              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
                className="group inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg transition-colors duration-150 ease-out"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span className="inline-flex size-7 items-center justify-center rounded-[6px] transition-colors duration-150 ease-out group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
                  <Icon name="x" size={14} />
                </span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
