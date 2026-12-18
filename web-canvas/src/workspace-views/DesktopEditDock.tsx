import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { EditFormattingBar, type LivingEditorInstance } from '../living-editor';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';
import {
  LectureAssistantPanel,
  type LectureAssistantPanelProps,
} from './LectureAssistantPanel';
import { RecorderPill, type RecorderPillProps } from './RecorderPill';
import { useMagneticEdgePill } from './useMagneticEdgePill';

export type DesktopEditRailPhase = 'entering' | 'open' | 'exiting';

export interface DesktopEditDockProps {
  editor: LivingEditorInstance | null;
  isEditing: boolean;
  studioRailOpen: boolean;
  onFinishEditing: () => void;
  canDocumentUndo?: boolean;
  canDocumentRedo?: boolean;
  onDocumentUndo?: () => void;
  onDocumentRedo?: () => void;
  pill: Omit<
    RecorderPillProps,
    | 'open'
    | 'onOpenChange'
    | 'orientation'
    | 'defaultOpen'
    | 'isAskAiOpen'
    | 'onOpenAskAi'
    | 'askAiButtonRef'
  >;
  askOpen: boolean;
  onAskOpenChange: (open: boolean) => void;
  onPinAskToRail?: () => void;
  askPanelProps: LectureAssistantPanelProps | null;
}

const EXIT_UNMOUNT_MS = 240;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function DesktopEditDock({
  editor,
  isEditing,
  studioRailOpen,
  onFinishEditing,
  canDocumentUndo = false,
  canDocumentRedo = false,
  onDocumentUndo,
  onDocumentRedo,
  pill,
  askOpen,
  onAskOpenChange,
  onPinAskToRail,
  askPanelProps,
}: DesktopEditDockProps) {
  const { t } = useI18n();
  const [pillOpen, setPillOpen] = useState(true);
  const [editPhase, setEditPhase] = useState<DesktopEditRailPhase | null>(() =>
    isEditing && editor ? 'open' : null,
  );
  const [formattingPopoverOpen, setFormattingPopoverOpen] = useState(false);

  const pillShiftWrapperRef = useRef<HTMLDivElement | null>(null);
  const pillTrackRef = useRef<HTMLDivElement | null>(null);
  const editBarRef = useRef<HTMLDivElement | null>(null);
  const askAiButtonRef = useRef<HTMLButtonElement | null>(null);

  const showDock = !studioRailOpen || isEditing;
  const showRecorderPill = !studioRailOpen;
  const shouldShowEditRail = isEditing && editor !== null;

  useEffect(() => {
    if (shouldShowEditRail) {
      setPillOpen(true);
      if (prefersReducedMotion()) {
        setEditPhase('open');
        return;
      }
      setEditPhase((prev) => (prev === 'open' ? 'open' : 'entering'));
      if (typeof requestAnimationFrame !== 'function') {
        setEditPhase('open');
        return;
      }
      const raf = requestAnimationFrame(() => {
        setEditPhase('open');
      });
      return () => cancelAnimationFrame(raf);
    }

    setFormattingPopoverOpen(false);
    setEditPhase((prev) => {
      if (prev === null) return null;
      return prefersReducedMotion() ? null : 'exiting';
    });
    if (prefersReducedMotion()) return;
    const timer = setTimeout(() => {
      setEditPhase((prev) => (prev === 'exiting' ? null : prev));
    }, EXIT_UNMOUNT_MS);
    return () => clearTimeout(timer);
  }, [shouldShowEditRail]);

  useMagneticEdgePill({
    enabled: showRecorderPill && isEditing && editPhase === 'open',
    hasOpenPopover: formattingPopoverOpen || askOpen,
    layoutKey: studioRailOpen,
    editBarRef,
    pillTrackRef,
  });

  useEffect(() => {
    if (!isEditing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (formattingPopoverOpen || askOpen) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .ProseMirror.vn-brush-mode',
        )
      ) {
        return;
      }
      event.preventDefault();
      onFinishEditing();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [askOpen, formattingPopoverOpen, isEditing, onFinishEditing]);

  const handleCloseAsk = useCallback(() => {
    onAskOpenChange(false);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => askAiButtonRef.current?.focus());
    } else {
      askAiButtonRef.current?.focus();
    }
  }, [onAskOpenChange]);

  const handleToggleAskAi = useCallback(() => {
    if (studioRailOpen) {
      onPinAskToRail?.();
      return;
    }
    if (askOpen) {
      handleCloseAsk();
    } else {
      onAskOpenChange(true);
    }
  }, [askOpen, handleCloseAsk, onAskOpenChange, onPinAskToRail, studioRailOpen]);

  if (!showDock) return null;

  const showFloatingAskPopover = askOpen && !studioRailOpen && askPanelProps !== null;

  return (
    <div
      data-testid="desktop-edit-stage"
      data-editing={isEditing ? 'true' : 'false'}
      data-rail-open={studioRailOpen ? 'true' : 'false'}
      className="kl-edge-dock-stage"
    >
      {showRecorderPill ? (
        <div
          ref={pillShiftWrapperRef}
          data-editing={isEditing ? 'true' : 'false'}
          className="kl-edge-pill-shift"
        >
          <div
            ref={pillTrackRef}
            data-testid="desktop-edit-pill-track"
            className="kl-edge-pill-track"
          >
            <RecorderPill
              {...pill}
              orientation="vertical"
              open={pillOpen}
              onOpenChange={setPillOpen}
              isAskAiOpen={showFloatingAskPopover}
              onOpenAskAi={handleToggleAskAi}
              askAiButtonRef={askAiButtonRef}
            />
          </div>
        </div>
      ) : null}

      {editPhase !== null && editor ? (
        <div
          ref={editBarRef}
          data-testid="desktop-edit-rail"
          data-phase={editPhase}
          className="kl-edge-edit-slot kl-glass-surface"
        >
          <EditFormattingBar
            editor={editor}
            orientation="vertical"
            popoverPlacement="left"
            popoverOffsetPx={showRecorderPill ? 76 : 12}
            onPopoverOpenChange={setFormattingPopoverOpen}
            onFinishEditing={onFinishEditing}
            canDocumentUndo={canDocumentUndo}
            canDocumentRedo={canDocumentRedo}
            onDocumentUndo={onDocumentUndo}
            onDocumentRedo={onDocumentRedo}
            finishEditingLabel={t('toolbar.finishEditing')}
            finishEditingTestId="desktop-edit-done"
          />
        </div>
      ) : null}

      {showFloatingAskPopover && askPanelProps ? (
        <Popover
          open={showFloatingAskPopover}
          onClose={handleCloseAsk}
          anchorRef={pillShiftWrapperRef}
          placement="left"
          offsetPx={12}
          minTopPx={64}
          maxHeight="min(560px, calc(var(--vn-viewport-height, 100dvh) - 140px))"
          overflowY="hidden"
          showArrow={false}
          ariaLabel={t('recorderPill.askAi')}
          className="kl-glass-surface flex min-h-[min(360px,calc(100dvh-140px))] max-h-[min(560px,calc(100dvh-140px))] w-[min(384px,calc(100vw-160px))] flex-col rounded-[18px] p-3.5"
        >
          <div data-testid="desktop-ask-popover" className="flex min-h-0 flex-1 flex-col">
            <div
              className="mb-2.5 flex items-center justify-between gap-2 pb-2"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <span
                className="inline-flex min-w-0 items-center gap-1.5 text-[14px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                <Icon name="sparkles" size={15} style={{ color: 'var(--accent-text)' }} />
                <span className="truncate">{t('recorderPill.askAi')}</span>
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                {onPinAskToRail ? (
                  <Tooltip content={t('desktopAsk.pinToPanel')} placement="top">
                    <CustomButton
                      variant="icon"
                      visualSize="sm"
                      aria-label={t('desktopAsk.pinToPanel')}
                      onClick={() => {
                        onAskOpenChange(false);
                        onPinAskToRail();
                      }}
                    >
                      <Icon name="panel-right" size={16} />
                    </CustomButton>
                  </Tooltip>
                ) : null}
                <CustomButton
                  variant="icon"
                  visualSize="sm"
                  aria-label={t('common.close')}
                  onClick={handleCloseAsk}
                >
                  <Icon name="x" size={16} />
                </CustomButton>
              </div>
            </div>
            <LectureAssistantPanel {...askPanelProps} autoFocusInput />
          </div>
        </Popover>
      ) : null}
    </div>
  );
}
