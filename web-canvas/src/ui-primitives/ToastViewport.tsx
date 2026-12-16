import type { CSSProperties, FocusEvent } from 'react';
import { cn } from './cn';
import { Icon } from './Icon';
import {
  useToast,
  useToastTimerControl,
  type ToastIcon,
  type ToastItem,
  type ToastKind,
} from './ToastContext';

export type ToastViewportProps = Readonly<{
  isCompact?: boolean;
  compactPlacement?: 'top' | 'bottom';
  className?: string;
}>;

const KIND_STYLES: Record<ToastKind, { chipBg: string; chipColor: string; actionBg: string; actionColor: string }> = {
  info: {
    chipBg: 'var(--accent-soft-alpha)',
    chipColor: 'var(--accent-text)',
    actionBg: 'var(--bg-subtle)',
    actionColor: 'var(--text-primary)',
  },
  success: {
    chipBg: 'var(--success-soft)',
    chipColor: 'var(--success-text)',
    actionBg: 'var(--bg-subtle)',
    actionColor: 'var(--text-primary)',
  },
  warning: {
    chipBg: 'var(--warning-soft)',
    chipColor: 'var(--warning-text)',
    actionBg: 'var(--warning-soft)',
    actionColor: 'var(--warning-text)',
  },
  error: {
    chipBg: 'var(--danger-soft)',
    chipColor: 'var(--danger-text)',
    actionBg: 'var(--danger-soft)',
    actionColor: 'var(--danger-text)',
  },
};

function resolveToastIcon(toast: ToastItem): ToastIcon {
  if (toast.icon) return toast.icon;
  if (toast.livePulse) return 'recording';
  if (toast.kind === 'success') return 'check';
  if (toast.kind === 'warning') return 'warning';
  if (toast.kind === 'error') return 'error';
  return 'info';
}

function ToastIconBadge({ toast }: Readonly<{ toast: ToastItem }>) {
  const iconKind = resolveToastIcon(toast);
  const colors = KIND_STYLES[toast.kind];
  const style: CSSProperties =
    iconKind === 'recording'
      ? { backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }
      : iconKind === 'copy' || iconKind === 'export'
        ? { backgroundColor: 'var(--accent-soft-alpha)', color: 'var(--accent-text)' }
        : { backgroundColor: colors.chipBg, color: colors.chipColor };

  return (
    <span
      aria-hidden="true"
      data-toast-icon={iconKind}
      className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[8px]"
      style={style}
    >
      {iconKind === 'recording' ? (
        <span
          className="kl-rec-pulse inline-block size-2 rounded-full"
          style={{ backgroundColor: 'var(--danger)' }}
        />
      ) : iconKind === 'check' ? (
        <Icon name="check" size={15} />
      ) : iconKind === 'copy' ? (
        <Icon name="copy" size={15} />
      ) : iconKind === 'export' ? (
        <Icon name="export" size={15} />
      ) : iconKind === 'warning' ? (
        <Icon name="alert-triangle" size={15} />
      ) : iconKind === 'error' ? (
        <Icon name="x-circle" size={15} />
      ) : (
        <Icon name="info" size={15} />
      )}
    </span>
  );
}

export function ToastViewport({ isCompact, compactPlacement = 'top', className }: ToastViewportProps) {
  const { toasts, dismissToast } = useToast();
  const { pauseToast, resumeToast } = useToastTimerControl();

  if (toasts.length === 0) return null;

  const positionClass =
    isCompact === true
      ? cn(
          'inset-x-3.5 mx-auto max-w-[362px] gap-2',
          compactPlacement === 'bottom' ? 'bottom-[max(16px,env(safe-area-inset-bottom))]' : 'top-[64px]',
        )
      : isCompact === false
        ? 'bottom-6 right-6 w-full max-w-[356px] gap-2.5'
        : 'inset-x-3.5 top-[64px] mx-auto max-w-[362px] gap-2 min-[960px]:inset-x-auto min-[960px]:top-auto min-[960px]:bottom-6 min-[960px]:right-6 min-[960px]:mx-0 min-[960px]:w-full min-[960px]:max-w-[356px] min-[960px]:gap-2.5';

  return (
    <div
      data-testid="toast-viewport"
      aria-label="Notifications"
      className={cn(
        'pointer-events-none fixed flex flex-col',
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
            className={cn(
              'kl-toast-enter pointer-events-auto flex items-start rounded-[12px]',
              isCompact ? 'gap-2.5 p-3' : 'gap-3 px-3.5 py-[13px]',
            )}
            style={{
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-toast)',
            }}
          >
            <ToastIconBadge toast={toast} />

            <div className="min-w-0 flex-1">
              <div
                className={cn(
                  'font-semibold leading-[1.3] tracking-[-0.005em]',
                  isCompact ? 'text-[13px]' : 'text-[13.5px]',
                )}
                style={{ color: 'var(--text-primary)' }}
              >
                {toast.title}
              </div>
              {toast.description ? (
                <div
                  className={cn(
                    'mt-0.5 leading-[1.4]',
                    isCompact ? 'text-[12px]' : 'text-[12.5px]',
                  )}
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
                  className="-my-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 transition-opacity duration-150 ease-out hover:opacity-85"
                >
                  <span
                    className={cn(
                      'inline-flex items-center justify-center font-medium whitespace-nowrap text-[12px]',
                      isCompact
                        ? 'h-[30px] rounded-[7px] px-2.5'
                        : 'h-[28px] rounded-[6px] px-[9px]',
                    )}
                    style={{
                      backgroundColor: kindStyle.actionBg,
                      color: kindStyle.actionColor,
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
                className="group -my-2 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 transition-colors duration-150 ease-out"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span
                  className={cn(
                    'inline-flex items-center justify-center transition-colors duration-150 ease-out group-hover:bg-[var(--bg-subtle)] group-hover:text-[var(--text-primary)]',
                    isCompact ? 'size-7 rounded-[8px]' : 'size-[26px] rounded-[6px]',
                  )}
                >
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
