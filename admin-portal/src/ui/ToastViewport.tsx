import { Icon } from './Icon';
import { useToast, type ToastKind } from './ToastContext';

const KIND_STYLES: Record<ToastKind, { bg: string; fg: string; icon: 'check' | 'alert-triangle' | 'x-circle' | 'info' }> = {
  info: { bg: 'var(--accent-soft)', fg: 'var(--accent-text)', icon: 'info' },
  success: { bg: 'var(--success-soft)', fg: 'var(--success-text)', icon: 'check' },
  warning: { bg: 'var(--warning-soft)', fg: 'var(--warning-text)', icon: 'alert-triangle' },
  error: { bg: 'var(--danger-soft)', fg: 'var(--danger-text)', icon: 'x-circle' },
};

export function ToastViewport() {
  const { toasts, dismissToast } = useToast();
  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="toast-viewport"
      aria-label="Notifications"
      className="pointer-events-none fixed right-3 bottom-3 left-3 flex flex-col gap-2 sm:right-5 sm:bottom-5 sm:left-auto sm:w-full sm:max-w-[360px]"
      style={{ zIndex: 'var(--z-toast)' }}
    >
      {toasts.map((toast) => {
        const style = KIND_STYLES[toast.kind];
        const isAssertive = toast.kind === 'error' || toast.kind === 'warning';
        return (
          <div
            key={toast.id}
            role={isAssertive ? 'alert' : 'status'}
            aria-live={isAssertive ? 'assertive' : 'polite'}
            className="kl-toast-enter pointer-events-auto flex items-start gap-3 rounded-[10px] px-3.5 py-3"
            style={{
              backgroundColor: 'var(--bg-card)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-toast)',
            }}
          >
            <span
              className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[7px]"
              style={{ backgroundColor: style.bg, color: style.fg }}
            >
              <Icon name={style.icon} size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold leading-[1.35]" style={{ color: 'var(--text-primary)' }}>
                {toast.title}
              </div>
              {toast.description ? (
                <div className="mt-0.5 text-[12px] leading-[1.4]" style={{ color: 'var(--text-secondary)' }}>
                  {toast.description}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismissToast(toast.id)}
              className="-my-2 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
