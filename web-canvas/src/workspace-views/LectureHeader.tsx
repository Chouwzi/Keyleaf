import { useEffect, useRef, useState } from 'react';
import type { AudioCaptureMode, RefinementStatus } from '../bridge-client/transport';
import type {
  AppTheme,
  AudioStatusPayload,
  Course,
  ExportMode,
  ExportResultPayload,
  Lecture,
} from '../bridge-client/types';
import { formatTimestampMs, type EditorMode } from '../living-editor';
import { CustomButton, Icon, KeyleafLogo, Popover, SegmentedControl } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import { formatLectureShortMeta } from './TopCourseStrip';

export type LectureHeaderProps = Readonly<{
  isCompact?: boolean;
  isDesktop?: boolean;
  theme: AppTheme;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload;
  isOnline: boolean;
  editorMode: EditorMode;
  exportResult: ExportResultPayload | null;
  scrollProgress?: number;
  supportsMeetingAudio?: boolean;
  captureMode?: AudioCaptureMode;
  supportsLectureQa?: boolean;
  refinementStatus?: RefinementStatus;
  isStarred?: boolean;
  onOpenSidebar: () => void;
  onOpenStudioControls?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onOpenExportModal?: () => void;
  onToggleStarred?: (lectureId: string) => void;
  onToggleTheme: () => void;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
  onChangeEditorMode: (mode: EditorMode) => void;
  onChangeCaptureMode?: (mode: AudioCaptureMode) => void;
  onOpenAsk?: () => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onClearExportResult: () => void;
}>;

export function resolveSyncLabel(
  audioStatus: AudioStatusPayload,
  activeLecture: Lecture | null,
  isOnline: boolean,
  refinementStatus?: RefinementStatus,
): string | null {
  if (audioStatus.isSilenced) return 'Microphone paused';
  if (!isOnline && audioStatus.pendingChunks > 0) {
    return `Saving locally · ${audioStatus.pendingChunks} waiting`;
  }
  if (!isOnline) {
    return audioStatus.captureState !== 'IDLE' ? 'Offline — Saved locally' : null;
  }
  if (
    refinementStatus &&
    refinementStatus.phase !== 'idle' &&
    (refinementStatus.lectureId === null ||
      (activeLecture !== null && refinementStatus.lectureId === activeLecture.id))
  ) {
    return refinementStatus.label;
  }
  if (activeLecture?.status === 'COMPLETED' && audioStatus.pendingChunks > 0) {
    return 'Finishing notes...';
  }
  if (audioStatus.pendingChunks > 0) {
    return `Syncing · ${audioStatus.pendingChunks} left`;
  }
  if (audioStatus.captureState !== 'IDLE') {
    return 'Connected';
  }
  return null;
}

export function LectureHeader({
  isCompact = false,
  isDesktop = false,
  theme,
  activeCourse,
  activeLecture,
  audioStatus,
  isOnline,
  editorMode,
  exportResult,
  scrollProgress = 0,
  supportsMeetingAudio = false,
  captureMode = 'mic',
  supportsLectureQa = false,
  refinementStatus,
  isStarred = false,
  onOpenSidebar,
  onOpenStudioControls,
  onOpenCourseDetail,
  onOpenExportModal,
  onToggleStarred,
  onToggleTheme,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onChangeEditorMode,
  onChangeCaptureMode,
  onOpenAsk,
  onExport,
  onClearExportResult,
}: LectureHeaderProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const exportBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!exportResult) return;
    const timer = setTimeout(() => {
      onClearExportResult();
    }, exportResult.ok ? 1800 : 2400);
    return () => clearTimeout(timer);
  }, [exportResult, onClearExportResult]);

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isPaused = audioStatus.captureState === 'PAUSED';
  const syncLabel = resolveSyncLabel(audioStatus, activeLecture, isOnline, refinementStatus);

  const wavePaused = !isRecording || audioStatus.isSilenced;
  const normalizedLevel = Math.min(1, Math.max(0.25, (audioStatus.rmsDb + 60) / 50));

  const titleText = activeLecture
    ? activeLecture.title
    : activeCourse
      ? activeCourse.title
      : 'Keyleaf';

  const clampedProgress = Math.min(1, Math.max(0, scrollProgress));

  if (isCompact) {
    const mobileSubtitle = isCapturing
      ? `${syncLabel ?? 'Recording'} · ${formatTimestampMs(audioStatus.elapsedMs)}`
      : syncLabel
        ? syncLabel
        : activeLecture
          ? `Saved · ${editorMode === 'edit' ? 'Edit mode' : 'Read mode'}`
          : activeCourse
            ? 'Ready to capture'
            : 'Spoken flow, living clarity.';

    const dotColor = isRecording
      ? 'var(--record-dot)'
      : audioStatus.isSilenced
        ? 'var(--warning-border)'
        : activeLecture
          ? 'var(--success)'
          : 'var(--accent)';

    return (
      <header
        data-studio-header="mobile"
        className="kl-mobile-glass-header relative flex min-h-[52px] shrink-0 items-center justify-between gap-2 px-2.5 py-1"
        style={{ zIndex: 'var(--z-chrome)' }}
      >
        <CustomButton variant="icon" aria-label="Show sidebar" onClick={onOpenSidebar}>
          <Icon name="menu" size={20} />
        </CustomButton>

        <div className="flex min-w-0 flex-1 flex-col items-center justify-center text-center">
          <span
            title={titleText}
            className="inline-flex max-w-full items-center justify-center gap-1.5 truncate text-[14px] font-semibold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {!activeLecture && !activeCourse ? (
              <KeyleafLogo size={16} showWordmark={false} decorative />
            ) : null}
            <span className="truncate">{titleText}</span>
          </span>
          <span
            role={syncLabel ? 'status' : undefined}
            className="inline-flex max-w-full items-center gap-1.5 truncate text-[11.5px] font-medium leading-tight tabular-nums"
            style={{
              color: audioStatus.isSilenced ? 'var(--warning-text)' : 'var(--text-secondary)',
            }}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 shrink-0 rounded-full ${isRecording ? 'kl-rec-pulse' : ''}`}
              style={{ backgroundColor: dotColor }}
            />
            <span className="truncate">{mobileSubtitle}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {activeLecture && onToggleStarred ? (
            <CustomButton
              variant="icon"
              aria-label={isStarred ? 'Remove star from lecture' : 'Star lecture'}
              aria-pressed={isStarred}
              onClick={() => onToggleStarred(activeLecture.id)}
            >
              <Icon
                name="star"
                size={17}
                filled={isStarred}
                style={{ color: isStarred ? 'var(--warning)' : 'var(--text-secondary)' }}
              />
            </CustomButton>
          ) : null}
          <CustomButton
            variant="icon"
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            onClick={onToggleTheme}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={17} />
          </CustomButton>
          {onOpenStudioControls ? (
            <CustomButton
              variant="icon"
              aria-label="Studio controls"
              onClick={onOpenStudioControls}
            >
              <Icon name="sliders" size={18} />
            </CustomButton>
          ) : null}
        </div>

        <div
          aria-hidden="true"
          className="kl-read-progress"
          style={{ transform: `scaleX(${clampedProgress})` }}
        />
      </header>
    );
  }

  const showTabletAskButton =
    !isDesktop && activeLecture !== null && supportsLectureQa && Boolean(onOpenAsk);
  const showAudioSourcePicker =
    !isCapturing && activeCourse !== null && supportsMeetingAudio && Boolean(onChangeCaptureMode);

  return (
    <header
      data-studio-header="desktop"
      className="kl-doc-meta-bar relative shrink-0 px-5 py-1.5"
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex min-w-0 flex-1 basis-[300px] items-center gap-2 overflow-hidden">
        {activeCourse && activeLecture ? (
          onOpenCourseDetail ? (
            <button
              type="button"
              data-testid="lecture-course-crumb"
              onClick={() => onOpenCourseDetail(activeCourse.id)}
              className="hidden min-h-[44px] min-w-[44px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] md:inline-flex"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span
                aria-hidden="true"
                className="size-[7px] shrink-0 rounded-full"
                style={{ backgroundColor: activeCourse.colorHex }}
              />
              <span className="max-w-[140px] truncate">{activeCourse.title}</span>
              <span aria-hidden="true">/</span>
            </button>
          ) : (
            <span
              className="hidden shrink-0 items-center gap-1.5 text-[13px] font-medium md:inline-flex"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span
                aria-hidden="true"
                className="size-[7px] shrink-0 rounded-full"
                style={{ backgroundColor: activeCourse.colorHex }}
              />
              <span className="max-w-[140px] truncate">{activeCourse.title}</span>
              <span aria-hidden="true">/</span>
            </span>
          )
        ) : null}

        <span
          title={titleText}
          className="min-w-0 truncate text-[14px] font-semibold tracking-tight"
          style={{ color: 'var(--text-primary)' }}
        >
          {titleText}
        </span>

        {activeLecture && !isCapturing ? (
          <span
            className="hidden shrink-0 font-mono text-[12px] tabular-nums 2xl:inline"
            style={{ color: 'var(--text-secondary)' }}
          >
            · {formatLectureShortMeta(activeLecture)}
          </span>
        ) : null}

        {isCapturing ? (
          <div className="flex shrink-0 items-center gap-2 pl-1">
            <span
              aria-hidden="true"
              className={`size-2 shrink-0 rounded-full ${isRecording ? 'kl-rec-pulse' : ''}`}
              style={{
                backgroundColor: isRecording ? 'var(--record-dot)' : 'var(--border-strong)',
              }}
            />
            <div aria-hidden="true" className="flex h-3.5 items-end gap-0.5">
              {[0.55, 0.95, 0.7, 0.85].map((ratio, idx) => (
                <span
                  key={idx}
                  className="vn-wave-bar w-0.5 rounded-full"
                  data-paused={wavePaused ? 'true' : 'false'}
                  style={{
                    height: `${Math.round(14 * ratio * normalizedLevel)}px`,
                    minHeight: '4px',
                    backgroundColor: 'var(--text-secondary)',
                    animationDelay: `${idx * 120}ms`,
                  }}
                />
              ))}
            </div>
            <span
              className="font-mono text-[12px] font-medium tabular-nums"
              style={{ color: 'var(--text-primary)' }}
            >
              {formatTimestampMs(audioStatus.elapsedMs)}
            </span>
          </div>
        ) : null}

        {syncLabel ? (
          <span
            role="status"
            className="inline-flex min-h-[26px] shrink-0 items-center rounded-full px-2.5 text-[11.5px] font-medium"
            style={{
              backgroundColor: audioStatus.isSilenced ? 'var(--warning-bg)' : 'var(--bg-subtle)',
              color: audioStatus.isSilenced ? 'var(--warning-text)' : 'var(--text-secondary)',
            }}
          >
            {syncLabel}
          </span>
        ) : activeLecture ? (
          <span className="kl-status-pill shrink-0">
            <span
              aria-hidden="true"
              className="kl-status-dot"
              style={{ backgroundColor: 'var(--success)' }}
            />
            <span>Saved</span>
          </span>
        ) : null}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        {showTabletAskButton ? (
          <CustomButton variant="secondary" size="sm" onClick={onOpenAsk}>
            <Icon name="sparkles" size={16} />
            <span>Ask</span>
          </CustomButton>
        ) : null}

        {showAudioSourcePicker ? (
          <SegmentedControl<'mic' | 'meeting'>
            ariaLabel="Audio source"
            value={captureMode}
            onChange={onChangeCaptureMode!}
            options={[
              { value: 'mic', label: 'Microphone' },
              { value: 'meeting', label: 'Online meeting' },
            ]}
          />
        ) : null}

        {activeLecture && onToggleStarred ? (
          <CustomButton
            variant="icon"
            aria-label={isStarred ? 'Remove star from lecture' : 'Star lecture'}
            aria-pressed={isStarred}
            onClick={() => onToggleStarred(activeLecture.id)}
          >
            <Icon
              name="star"
              size={16}
              filled={isStarred}
              style={{ color: isStarred ? 'var(--warning)' : 'var(--text-secondary)' }}
            />
          </CustomButton>
        ) : null}

        {isRecording && audioStatus.lectureId ? (
          <div className="flex items-center gap-3">
            <CustomButton
              variant="secondary"
              size="sm"
              onClick={() => onPauseLecture(audioStatus.lectureId!)}
            >
              <Icon name="pause" size={16} />
              <span>Pause</span>
            </CustomButton>
            <CustomButton
              variant="secondary"
              size="sm"
              onClick={() => onRequestStopLecture(audioStatus.lectureId!, true)}
            >
              <Icon name="stop" size={16} />
              <span>End</span>
            </CustomButton>
          </div>
        ) : isPaused && audioStatus.lectureId ? (
          <div className="flex items-center gap-3">
            <CustomButton
              variant="primary"
              size="sm"
              onClick={() => onResumeLecture(audioStatus.lectureId!)}
            >
              <Icon name="play" size={16} />
              <span>Resume</span>
            </CustomButton>
            <CustomButton
              variant="secondary"
              size="sm"
              onClick={() => onRequestStopLecture(audioStatus.lectureId!, false)}
            >
              <Icon name="stop" size={16} />
              <span>End</span>
            </CustomButton>
          </div>
        ) : activeLecture?.status === 'COMPLETED' ? (
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<'read' | 'edit'>
              ariaLabel="Note mode"
              value={editorMode === 'edit' ? 'edit' : 'read'}
              onChange={(val) => onChangeEditorMode(val === 'edit' ? 'edit' : 'live')}
              options={[
                { value: 'read', label: 'Read' },
                { value: 'edit', label: 'Edit' },
              ]}
            />
            <CustomButton
              ref={exportBtnRef}
              variant="secondary"
              size="sm"
              onClick={() => {
                if (onOpenExportModal) {
                  onOpenExportModal();
                } else {
                  setExportOpen((prev) => !prev);
                }
              }}
            >
              <Icon name="export" size={16} />
              <span
                style={{
                  color: exportResult && !exportResult.ok ? 'var(--danger-text)' : undefined,
                }}
              >
                {exportResult
                  ? exportResult.ok
                    ? exportResult.message
                    : sanitizePlainError(
                        exportResult.message,
                        exportResult.mode === 'clipboard'
                          ? 'Could not copy notes.'
                          : 'Could not save note file. Please try again.',
                      )
                  : 'Export'}
              </span>
            </CustomButton>
            {activeCourse ? (
              <CustomButton
                variant="primary"
                size="sm"
                onClick={() => onStartLecture(activeCourse.id)}
              >
                <Icon name="play" size={16} />
                <span>Start Lecture</span>
              </CustomButton>
            ) : null}
          </div>
        ) : activeCourse && activeLecture ? (
          <CustomButton
            variant="primary"
            size="sm"
            onClick={() => onStartLecture(activeCourse.id)}
          >
            <Icon name="play" size={16} />
            <span>Start Lecture</span>
          </CustomButton>
        ) : null}
      </div>

      <div
        aria-hidden="true"
        className="kl-read-progress"
        style={{ transform: `scaleX(${clampedProgress})` }}
      />

      <Popover
        open={exportOpen && !onOpenExportModal && activeLecture !== null}
        onClose={() => setExportOpen(false)}
        anchorRef={exportBtnRef}
        ariaLabel="Export options"
        align="end"
        className="w-[200px]"
      >
        {activeLecture ? (
          <div className="flex flex-col gap-1">
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                setExportOpen(false);
                onExport(activeLecture.id, 'clipboard');
              }}
            >
              <Icon name="copy" size={16} />
              <span>Copy Notes</span>
            </CustomButton>
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                setExportOpen(false);
                onExport(activeLecture.id, 'file');
              }}
            >
              <Icon name="export" size={16} />
              <span>Save Note File</span>
            </CustomButton>
          </div>
        ) : null}
      </Popover>
    </header>
  );
}
