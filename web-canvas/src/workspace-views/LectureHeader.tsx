import { useEffect, useState } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type AudioStatusPayload,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type Course,
  type ExportMode,
  type ExportResultPayload,
  type HostCaptureState,
  type Lecture,
  type RefinementStatus,
} from '../bridge-client';
import { formatTimestampMs, type EditorMode } from '../living-editor';
import { CustomButton, Icon, KeyleafLogo } from '../ui-primitives';
import { formatLectureShortMeta } from './TopCourseStrip';
import { QuickMarkBar, type QuickMarkKind } from './QuickMarkBar';

export interface HeaderCaptureSummary {
  lectureId: string | null;
  captureState: HostCaptureState;
  pendingChunks: number;
  isSilenced: boolean;
  elapsedMs?: number;
  rmsDb?: number;
}

export type LectureHeaderProps = Readonly<{
  isCompact?: boolean;
  isDesktop?: boolean;
  theme: AppTheme;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload | HeaderCaptureSummary;
  isOnline: boolean;
  editorMode: EditorMode;
  exportResult: ExportResultPayload | null;
  scrollProgress?: number;
  captureSources?: readonly CaptureSourceOption[];
  activeSourceId?: string;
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
  onSelectSource?: (sourceId: string) => void;
  onOpenAsk?: () => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onClearExportResult: () => void;
  onQuickMark?: (kind: QuickMarkKind) => void;
}>;

export function resolveSyncLabel(
  audioStatus: HeaderCaptureSummary,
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

function useHeaderCaptureTelemetry(fallbackElapsedMs?: number, fallbackRmsDb?: number): {
  elapsedMs: number;
  rmsDb: number;
} {
  const runtime = useOptionalHostRuntime();
  const [tel, setTel] = useState<CaptureTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('capture') ?? null,
  );
  useEffect(() => {
    if (!runtime) return;
    setTel(runtime.getLatestTelemetry('capture'));
    return runtime.observeTelemetryKind('capture', (payload) => {
      setTel(payload);
    });
  }, [runtime]);
  return {
    elapsedMs: tel?.elapsedMs ?? fallbackElapsedMs ?? 0,
    rmsDb: tel?.rmsDb ?? fallbackRmsDb ?? -60,
  };
}

function DesktopCaptureClock({ fallbackElapsedMs }: { fallbackElapsedMs?: number }) {
  const { elapsedMs } = useHeaderCaptureTelemetry(fallbackElapsedMs, -60);
  return <>Capturing audio · {formatTimestampMs(elapsedMs)}</>;
}

function CompactCaptureSubtitle({
  syncLabel,
  fallbackElapsedMs,
}: {
  syncLabel: string | null;
  fallbackElapsedMs?: number;
}) {
  const { elapsedMs } = useHeaderCaptureTelemetry(fallbackElapsedMs, -60);
  const label = syncLabel && syncLabel !== 'Connected' ? syncLabel : 'Recording';
  return <span className="truncate">{`${label} · ${formatTimestampMs(elapsedMs)}`}</span>;
}

export function LectureHeader({
  isCompact = false,
  activeCourse,
  activeLecture,
  audioStatus,
  isOnline,
  editorMode,
  exportResult,
  scrollProgress = 0,
  refinementStatus,
  isStarred = false,
  onOpenSidebar,
  onOpenStudioControls,
  onOpenCourseDetail,
  onToggleStarred,
  onChangeEditorMode,
  onClearExportResult,
  onQuickMark,
}: LectureHeaderProps) {
  useEffect(() => {
    if (!exportResult) return;
    const timer = setTimeout(() => {
      onClearExportResult();
    }, exportResult.ok ? 1800 : 2400);
    return () => clearTimeout(timer);
  }, [exportResult, onClearExportResult]);

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isEditing = editorMode === 'edit';
  const syncLabel = resolveSyncLabel(audioStatus, activeLecture, isOnline, refinementStatus);
  const clampedProgress = Math.min(1, Math.max(0, scrollProgress));

  if (isCompact) {
    const mobileTitle = activeLecture
      ? activeLecture.title
      : activeCourse
        ? 'Untitled Lecture'
        : 'Keyleaf';

    const mobileStaticSubtitle = syncLabel
      ? syncLabel
      : activeLecture
        ? isEditing
          ? 'Editing notes'
          : 'Saved · Ready'
        : activeCourse
          ? 'Empty · Ready'
          : 'Spoken flow, living clarity.';

    const dotColor = isRecording
      ? 'var(--record-dot)'
      : audioStatus.isSilenced
        ? 'var(--warning-border)'
        : activeLecture
          ? 'var(--success)'
          : 'var(--border-strong)';

    return (
      <header
        data-studio-header="mobile"
        className="kl-mobile-glass-header relative flex h-[52px] min-h-[52px] shrink-0 items-center justify-between gap-2 px-2.5"
        style={{ zIndex: 'var(--z-chrome)' }}
      >
        <CustomButton variant="icon" aria-label="Show sidebar" onClick={onOpenSidebar}>
          <Icon name="menu" size={20} />
        </CustomButton>

        <div className="flex min-w-0 flex-1 flex-col items-center justify-center text-center">
          <span
            title={mobileTitle}
            className="inline-flex max-w-full items-center justify-center gap-1.5 truncate text-[14px] font-semibold tracking-[-0.01em]"
            style={{ color: 'var(--text-primary)' }}
          >
            {!activeLecture && !activeCourse ? (
              <KeyleafLogo size={16} showWordmark={false} decorative />
            ) : null}
            <span className="truncate">{mobileTitle}</span>
          </span>
          <span
            role={syncLabel ? 'status' : undefined}
            className="inline-flex max-w-full items-center gap-1.5 truncate text-[11px] font-medium leading-[1.2] tabular-nums"
            style={{
              color: audioStatus.isSilenced ? 'var(--warning-text)' : 'var(--text-secondary)',
            }}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 shrink-0 rounded-full ${isRecording ? 'kl-rec-pulse' : ''}`}
              style={{ backgroundColor: dotColor }}
            />
            {isCapturing ? (
              <CompactCaptureSubtitle
                syncLabel={syncLabel}
                fallbackElapsedMs={audioStatus.elapsedMs}
              />
            ) : (
              <span className="truncate">{mobileStaticSubtitle}</span>
            )}
          </span>
        </div>

        {onOpenStudioControls ? (
          <CustomButton
            variant="icon"
            aria-label="Studio controls"
            onClick={onOpenStudioControls}
          >
            <Icon name="sliders" size={19} />
          </CustomButton>
        ) : (
          <span aria-hidden="true" className="size-11 shrink-0" />
        )}

        <div
          aria-hidden="true"
          className="kl-read-progress"
          style={{ transform: `scaleX(${clampedProgress})` }}
        />
      </header>
    );
  }

  // Desktop inline Stitch `.doc-meta-bar` (placed inside the centered 760px `.doc-canvas` directly above `<h1>`)
  const shortMeta = activeLecture ? formatLectureShortMeta(activeLecture) : null;

  return (
    <header
      data-studio-header="desktop"
      className="kl-doc-meta-bar flex flex-wrap items-center justify-between gap-3 pb-3 mb-3.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        {activeCourse && activeLecture ? (
          <>
            {onOpenCourseDetail ? (
              <button
                type="button"
                data-testid="lecture-course-crumb"
                onClick={() => onOpenCourseDetail(activeCourse.id)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-lg bg-transparent px-1 text-[12.5px] font-medium transition-colors duration-150 hover:text-[var(--text-primary)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span
                  aria-hidden="true"
                  className="size-[7px] shrink-0 rounded-full"
                  style={{ backgroundColor: activeCourse.colorHex }}
                />
                <span className="max-w-[260px] truncate">{activeCourse.title}</span>
                {shortMeta ? (
                  <span className="shrink-0 tabular-nums">· {shortMeta}</span>
                ) : null}
              </button>
            ) : (
              <span
                className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span
                  aria-hidden="true"
                  className="size-[7px] shrink-0 rounded-full"
                  style={{ backgroundColor: activeCourse.colorHex }}
                />
                <span className="max-w-[260px] truncate">{activeCourse.title}</span>
                {shortMeta ? <span className="shrink-0 tabular-nums">· {shortMeta}</span> : null}
              </span>
            )}

            {syncLabel ? (
              <span
                role="status"
                className="kl-status-pill shrink-0"
                style={{
                  backgroundColor: audioStatus.isSilenced
                    ? 'var(--warning-bg)'
                    : 'var(--bg-subtle)',
                  color: audioStatus.isSilenced
                    ? 'var(--warning-text)'
                    : 'var(--text-secondary)',
                }}
              >
                <span
                  aria-hidden="true"
                  className={`kl-status-dot ${isRecording ? 'kl-rec-pulse' : ''}`}
                  style={{
                    backgroundColor: isRecording
                      ? 'var(--record-dot)'
                      : audioStatus.isSilenced
                        ? 'var(--warning-border)'
                        : 'var(--success)',
                  }}
                />
                <span>{syncLabel}</span>
              </span>
            ) : (
              <span className="kl-status-pill shrink-0">
                <span
                  aria-hidden="true"
                  className="kl-status-dot"
                  style={{ backgroundColor: 'var(--success)' }}
                />
                <span>Saved</span>
              </span>
            )}

            {onToggleStarred ? (
              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label={isStarred ? 'Remove star from lecture' : 'Star lecture'}
                aria-pressed={isStarred}
                onClick={() => onToggleStarred(activeLecture.id)}
              >
                <Icon
                  name="star"
                  size={14}
                  filled={isStarred}
                  style={{ color: isStarred ? 'var(--warning)' : 'var(--text-secondary)' }}
                />
              </CustomButton>
            ) : null}
          </>
        ) : activeCourse ? (
          <>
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
            <span className="kl-status-pill shrink-0">
              <span
                aria-hidden="true"
                className="kl-status-dot"
                style={{ backgroundColor: 'var(--border-strong)' }}
              />
              <span>Empty</span>
            </span>
          </>
        ) : (
          <span
            className="inline-flex items-center gap-2 text-[12.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>Keyleaf</span>
            <span aria-hidden="true">·</span>
            <span>Lecture Studio</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {!isCapturing && activeLecture?.status === 'COMPLETED' ? (
          <button
            type="button"
            data-testid="edit-notes-toggle"
            aria-pressed={isEditing}
            onClick={() => onChangeEditorMode(isEditing ? 'live' : 'edit')}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center bg-transparent py-1.5"
          >
            <span
              className="inline-flex h-[32px] items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: isEditing ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                color: isEditing ? 'var(--accent-text)' : 'var(--text-primary)',
              }}
            >
              <Icon name={isEditing ? 'check' : 'pencil'} size={13} />
              <span>{isEditing ? 'Done editing' : 'Edit notes'}</span>
            </span>
          </button>
        ) : isCapturing ? (
          <span
            className="font-mono text-[12px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <DesktopCaptureClock fallbackElapsedMs={audioStatus.elapsedMs} />
          </span>
        ) : activeCourse && !activeLecture ? (
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            No audio recorded
          </span>
        ) : null}

        {isCapturing && onQuickMark ? <QuickMarkBar onMark={onQuickMark} /> : null}
      </div>

      {isCapturing && onQuickMark ? <QuickMarkBar onMark={onQuickMark} /> : null}
    </header>
  );
}
