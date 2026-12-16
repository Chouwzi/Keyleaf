import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { Icon } from '../ui-primitives';
import { getFocusableElements, trapTabKey, useFocusRestore } from '../ui-primitives/focusTrap';

export type MobileStudioRailSheetProps = Readonly<{
  open: boolean;
  onClose: () => void;
  /** The full studio rail (recorder, Microphone/Meeting, outline, Ask AI). */
  children: ReactNode;
}>;

/**
 * Mobile counterpart of the desktop right rail. Renders the same studio panel
 * (status, capture source, start button, outline, Ask AI) as a bottom sheet so
 * nothing the desktop rail offers is missing on small screens.
 */
export function MobileStudioRailSheet({ open, onClose, children }: MobileStudioRailSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) (getFocusableElements(panel)[0] ?? panel).focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        if (document.querySelector('[data-vn-floating="true"], [role="listbox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Tab' && panelRef.current) {
        const floatingDialogs = document.querySelectorAll<HTMLElement>(
          '[data-vn-floating="true"][role="dialog"]',
        );
        const activeFloating =
          floatingDialogs.length > 0 ? floatingDialogs[floatingDialogs.length - 1] : null;
        trapTabKey(event, activeFloating ?? panelRef.current);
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
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 flex items-end justify-center"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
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
        data-testid="mobile-studio-rail-sheet"
        className="kl-modal-enter flex w-full max-w-[560px] flex-col overflow-hidden rounded-t-[18px] outline-none"
        style={{
          height: 'calc(var(--vn-viewport-height, 100dvh) * 0.92)',
          backgroundColor: 'var(--bg-rail)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          borderBottom: 0,
          boxShadow: 'var(--shadow-settings)',
        }}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-4 pt-1.5">
          <h2
            id={titleId}
            className="m-0 min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em]"
          >
            {t('desktopStudioRail.outlineAndAiAssistant')}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
