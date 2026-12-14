import { useEffect, useState } from 'react';
import type { AppTheme, CaptureSourceKind, Course } from '../bridge-client/types';
import { CustomButton, FluidDropletOrb, Icon, KeyleafLogo } from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export interface EmptyWorkspaceStateProps {
  variant: 'no-courses' | 'no-lecture' | 'listening-empty';
  theme?: AppTheme;
  rmsDb?: number;
  isRecordingActive?: boolean;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  activeCourse?: Course | null;
  isCompact?: boolean;
  onNewCourse?: () => void;
  onStartLecture?: () => void;
  onNewBlankNote?: () => void;
  onImportAudio?: () => void;
  onImportAudioFile?: (file: File) => void;
  onOpenGlobalSearch?: () => void;
}

function isEditableFocus(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

export function EmptyWorkspaceState({
  variant,
  theme = 'light',
  rmsDb = -54,
  isRecordingActive = true,
  pendingCaptureSourceKind = null,
  activeCourse = null,
  isCompact = false,
  onNewCourse,
  onStartLecture,
  onNewBlankNote,
  onImportAudio: _onImportAudio,
  onImportAudioFile: _onImportAudioFile,
  onOpenGlobalSearch,
}: EmptyWorkspaceStateProps) {
  const [previewUntilMs, setPreviewUntilMs] = useState(0);
  useEffect(() => {
    if (variant !== 'no-lecture' || isCompact) return;
    if (!onStartLecture && !onNewBlankNote) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableFocus(event.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'r' && onStartLecture && pendingCaptureSourceKind === null) {
        event.preventDefault();
        onStartLecture();
      } else if (key === 'n' && onNewBlankNote) {
        event.preventDefault();
        onNewBlankNote();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [variant, isCompact, onStartLecture, onNewBlankNote, pendingCaptureSourceKind]);

  const audioLevel = Math.min(1, Math.max(0, (rmsDb + 60) / 50));

  if (variant === 'listening-empty') {
    const handlePreviewVoiceMonitor = () => {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      setPreviewUntilMs(nowMs + 3200);
    };
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-8 text-center">
        <FluidDropletOrb
          size={isCompact ? 'md' : 'lg'}
          theme={theme}
          active={isRecordingActive}
          audioLevel={audioLevel}
          showRipples
          interactive
          onClick={handlePreviewVoiceMonitor}
        >
          <FluidSoundVisualizer
            active={isRecordingActive}
            rmsDb={rmsDb}
            theme={theme}
            variant={isCompact ? 'panel' : 'hero'}
            previewUntilMs={previewUntilMs}
          />
        </FluidDropletOrb>
        <div className="flex flex-col items-center gap-1">
          <p className="m-0 text-[15px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Listening for speech...
          </p>
          <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
            Notes and key concepts will appear here automatically.
          </p>
        </div>
      </div>
    );
  }

  if (variant === 'no-lecture') {
    return (
      <div className="flex flex-1 flex-col overflow-y-auto px-5 py-4 pb-28 md:px-10 md:py-7">
        {activeCourse ? (
          isCompact ? (
            <div data-testid="empty-meta-bar" className="kl-empty-meta-bar">
              <span
                className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: activeCourse.colorHex }}
                />
                <span className="max-w-[200px] truncate">{activeCourse.title} · New</span>
              </span>
              <span
                className="shrink-0 font-mono text-[12px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                00:00
              </span>
            </div>
          ) : (
            <header
              data-studio-header="desktop"
              data-testid="empty-meta-bar"
              className="kl-empty-meta-bar"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <span
                  className="inline-flex min-w-0 items-center gap-2 text-[12.5px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span
                    aria-hidden="true"
                    className="size-[7px] shrink-0 rounded-full"
                    style={{ backgroundColor: activeCourse.colorHex }}
                  />
                  <span className="truncate">{activeCourse.title} · Untitled Lecture</span>
                </span>
                <span className="kl-status-pill">
                  <span
                    aria-hidden="true"
                    className="kl-status-dot"
                    style={{ backgroundColor: 'var(--border-strong)' }}
                  />
                  <span>Empty</span>
                </span>
              </div>
              <span
                className="shrink-0 text-[12px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                No audio recorded
              </span>
            </header>
          )
        ) : null}

        <section className="kl-empty-stage">
          <div className="mb-5">
            <FluidDropletOrb size={isCompact ? 'md' : 'lg'} theme={theme} showRipples interactive />
          </div>

          <h1
            className="m-0 text-[22px] font-semibold leading-[1.25] tracking-[-0.02em] text-balance md:text-[24px]"
            style={{ color: 'var(--text-primary)' }}
          >
            No lectures yet
          </h1>

          <p
            className="m-0 mt-2 max-w-[420px] text-[14px] leading-[1.6] text-pretty md:text-[14.5px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            Start recording to capture live notes and key concepts, or open a blank page to write manually.
          </p>

          <div
            className={
              isCompact
                ? 'mt-5 flex w-full max-w-[260px] flex-col gap-2.5'
                : 'mt-6 flex flex-wrap items-center justify-center gap-2.5'
            }
          >
            {onStartLecture ? (
              <CustomButton
                variant={pendingCaptureSourceKind !== null ? 'secondary' : 'primary'}
                visualSize={isCompact ? undefined : 'md'}
                className={isCompact ? 'w-full rounded-[10px]' : undefined}
                loading={pendingCaptureSourceKind !== null}
                onClick={onStartLecture}
              >
                <Icon
                  name={
                    pendingCaptureSourceKind === 'meeting'
                      ? 'monitor'
                      : pendingCaptureSourceKind !== null
                        ? 'mic'
                        : 'play'
                  }
                  size={14}
                />
                <span>
                  {pendingCaptureSourceKind === 'meeting'
                    ? 'Choose screen to start...'
                    : pendingCaptureSourceKind !== null
                      ? 'Waiting for permission...'
                      : 'Start Lecture'}
                </span>
              </CustomButton>
            ) : null}

            {onNewBlankNote ? (
              <CustomButton
                variant="secondary"
                visualSize={isCompact ? undefined : 'md'}
                className={isCompact ? 'w-full rounded-[10px]' : undefined}
                onClick={onNewBlankNote}
              >
                <Icon name="pencil" size={14} />
                <span>New Blank Note</span>
              </CustomButton>
            ) : null}
          </div>

          {!isCompact ? (
            <div
              data-testid="empty-shortcut-hints"
              className="mt-7 flex flex-wrap items-center justify-center gap-4 text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {onStartLecture ? (
                <span className="inline-flex items-center gap-1.5">
                  <kbd className="kl-kbd">R</kbd>
                  <span>Start recording</span>
                </span>
              ) : null}
              {onNewBlankNote ? (
                <span className="inline-flex items-center gap-1.5">
                  <kbd className="kl-kbd">N</kbd>
                  <span>Blank note</span>
                </span>
              ) : null}
              {onOpenGlobalSearch || onStartLecture || onNewBlankNote ? (
                <span className="inline-flex items-center gap-1.5">
                  <kbd className="kl-kbd">Ctrl+K</kbd>
                  <span>Search courses</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-y-auto px-6 py-6 md:px-10 md:py-7">
      <section className="kl-empty-stage">
        <div className="mb-4">
          <FluidDropletOrb size={isCompact ? 'md' : 'lg'} theme={theme} showRipples interactive />
        </div>

        {!isCompact ? (
          <header className="mb-3 flex items-center justify-center">
            <KeyleafLogo size={26} />
          </header>
        ) : (
          <KeyleafLogo size={26} className="mb-3" />
        )}

        <h1
          className="m-0 text-[22px] font-semibold leading-[1.25] tracking-[-0.02em] text-balance md:text-[24px]"
          style={{ color: 'var(--text-primary)' }}
        >
          Ready for your first lecture
        </h1>

        <p
          className="m-0 mt-2 text-[15px] leading-[1.6] text-pretty"
          style={{ color: 'var(--text-secondary)' }}
        >
          Your notes and audio stay saved on this tablet.
        </p>

        <p
          className="m-0 mt-1 text-[13px] leading-[1.5]"
          style={{ color: 'var(--text-secondary)' }}
        >
          Spoken flow, living clarity.
        </p>

        <div
          className={
            isCompact
              ? 'mt-6 flex w-full max-w-[260px] flex-col gap-2.5'
              : 'mt-6 flex flex-wrap items-center justify-center gap-2.5'
          }
        >
          {onNewCourse ? (
            <CustomButton
              variant="primary"
              visualSize={isCompact ? undefined : 'md'}
              className={isCompact ? 'w-full rounded-[10px]' : undefined}
              onClick={onNewCourse}
            >
              New Course
            </CustomButton>
          ) : null}

          {onStartLecture ? (
            <CustomButton
              variant={onNewCourse ? 'secondary' : 'primary'}
              visualSize={isCompact ? undefined : 'md'}
              className={isCompact ? 'w-full rounded-[10px]' : undefined}
              onClick={onStartLecture}
            >
              <Icon name="play" size={14} />
              <span>Start Lecture</span>
            </CustomButton>
          ) : null}

          {onNewBlankNote ? (
            <CustomButton
              variant="secondary"
              visualSize={isCompact ? undefined : 'md'}
              className={isCompact ? 'w-full rounded-[10px]' : undefined}
              onClick={onNewBlankNote}
            >
              <Icon name="pencil" size={14} />
              <span>New Blank Note</span>
            </CustomButton>
          ) : null}
        </div>
      </section>
    </div>
  );
}
