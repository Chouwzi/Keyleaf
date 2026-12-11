import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getFocusableElements, trapTabKey, useFocusRestore } from './focusTrap';
import { Icon } from './Icon';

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
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) {
      const target = getFocusableElements(panel)[0] ?? panel;
      target.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('[data-kl-floating="true"], [role="listbox"]')) return;
        event.preventDefault();
        onClose();
      } else if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 flex justify-end"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`kl-drawer-enter flex h-full w-full flex-col outline-none ${widthClass}`}
        style={{
          backgroundColor: 'var(--bg-card)',
          color: 'var(--text-primary)',
          borderLeft: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div
          className="flex shrink-0 items-start justify-between gap-3 px-5 py-4"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div className="min-w-0">
            <h2
              id={titleId}
              className="m-0 truncate text-[16px] font-semibold leading-[1.3] tracking-[-0.015em]"
            >
              {title}
            </h2>
            {subtitle ? (
              <p
                className="m-0 mt-1 truncate font-mono text-[12px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {subtitle}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="group -my-2 -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-8 items-center justify-center rounded-[7px] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
              <Icon name="x" size={16} />
            </span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        {footer ? (
          <div
            className="flex shrink-0 items-center justify-end gap-2 px-5 py-3"
            style={{
              backgroundColor: 'var(--bg-sidebar)',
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
