import { useEffect, useId, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { Icon } from '../ui-primitives';
import { getFocusableElements, trapTabKey, useFocusRestore } from '../ui-primitives/focusTrap';

export type MobileStudioRailSheetMode = 'full' | 'ask-only';

export type MobileStudioRailSheetProps = Readonly<{
  open: boolean;
  onClose: () => void;
  mode?: MobileStudioRailSheetMode;
  title?: string;
  /** The full studio rail or focused Ask AI panel. */
  children: ReactNode;
}>;

const DISMISS_SWIPE_THRESHOLD_PX = 84;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Mobile Apple-HIG bottom sheet for the Studio Inspector (`mode="full"`)
 * or focused 1-tap Ask AI (`mode="ask-only"`).
 */
export function MobileStudioRailSheet({
  open,
  onClose,
  mode = 'full',
  title,
  children,
}: MobileStudioRailSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{ pointerId: number; startY: number; offsetY: number } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useFocusRestore(open);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) {
      panel.style.transform = '';
      panel.style.transition = '';
      (getFocusableElements(panel)[0] ?? panel).focus();
    }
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

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as Element | null)?.closest('button')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStateRef.current = { pointerId: event.pointerId, startY: event.clientY, offsetY: 0 };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic capture failures
    }
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || !panel || event.pointerId !== drag.pointerId) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    drag.offsetY = dy;
    panel.style.transition = 'none';
    panel.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
  };

  const finishHeaderDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragStateRef.current = null;
    if (drag.offsetY >= DISMISS_SWIPE_THRESHOLD_PX) {
      if (panel) {
        panel.style.transform = '';
        panel.style.transition = '';
      }
      onCloseRef.current();
      return;
    }
    if (panel) {
      panel.style.transition = prefersReducedMotion()
        ? 'none'
        : 'transform 260ms var(--ease-apple-spring)';
      panel.style.transform = 'translate3d(0, 0, 0)';
    }
  };

  if (!open || typeof document === 'undefined') return null;

  const isAskOnly = mode === 'ask-only';
  const resolvedTitle =
    title ?? (isAskOnly ? t('recorderPill.askAi') : t('desktopStudioRail.outlineAndAiAssistant'));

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
        data-testid={isAskOnly ? 'mobile-ask-sheet' : 'mobile-studio-rail-sheet'}
        data-sheet-mode={mode}
        className="kl-modal-enter flex w-full max-w-[560px] flex-col overflow-hidden rounded-t-[20px] outline-none"
        style={{
          height: isAskOnly ? 'min(76dvh, calc(var(--vn-viewport-height, 100dvh) - 32px))' : 'calc(var(--vn-viewport-height, 100dvh) * 0.92)',
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) - 32px)',
          backgroundColor: 'var(--bg-rail)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          borderBottom: 0,
          boxShadow: 'var(--shadow-settings)',
        }}
      >
        <div
          className="flex shrink-0 touch-none flex-col items-center pt-2"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={finishHeaderDrag}
          onPointerCancel={finishHeaderDrag}
        >
          <span
            aria-hidden="true"
            className="h-1 w-9 rounded-full"
            style={{ backgroundColor: 'var(--border-strong)' }}
          />
          <div className="flex w-full items-center justify-between gap-3 px-4 pt-1">
            <h2
              id={titleId}
              className="m-0 inline-flex min-w-0 items-center gap-1.5 truncate text-[15px] font-semibold tracking-[-0.01em]"
            >
              {isAskOnly ? (
                <Icon name="sparkles" size={15} style={{ color: 'var(--accent-text)' }} />
              ) : null}
              <span className="truncate">{resolvedTitle}</span>
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
        </div>
        <div
          className={
            isAskOnly
              ? 'flex min-h-0 flex-1 flex-col px-4 pb-[max(12px,env(safe-area-inset-bottom))] pt-1'
              : 'min-h-0 flex-1'
          }
        >
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}
