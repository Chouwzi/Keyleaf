import { useI18n } from '../i18n';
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
  type Lecture,
  type RefinementStatus,
} from '../bridge-client';
import { formatTimestampMs, type EditorMode } from '../living-editor';
import { CustomButton, Icon, KeyleafLogo } from '../ui-primitives';
import { formatLectureShortMeta } from './lectureDisplay';
import { resolveSyncLabel, type HeaderCaptureSummary } from './lectureHeaderSync';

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
  /** Mobile only: opens the full studio rail (recorder, outline, Ask AI) as a sheet. */
  onOpenStudioRail?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onOpenExportModal?: () => void;
  onToggleStarred?: (lectureId: string) => void;
  onToggleTheme: () => void;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
  onChangeEditorMode: (mode: EditorMode) => void;
  /** Hide the pen next to the star (the floating recorder pill has its own). */
  hideEditToggle?: boolean;
  onSelectSource?: (sourceId: string) => void;
  onOpenAsk?: () => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onClearExportResult: () => void;
}>;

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
  onOpenStudioRail,
  onOpenCourseDetail,
  onToggleStarred,
  onChangeEditorMode,
  hideEditToggle = false,
  onClearExportResult,
}: LectureHeaderProps) {
  const { t } = useI18n();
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
        ? t('lectureHeader.untitledLecture')
        : 'Keyleaf';

    const mobileStaticSubtitle = syncLabel
      ? syncLabel
      : activeLecture
        ? isEditing
          ? t('lectureHeader.editingNotes')
          : t('lectureHeader.savedReady')
        : activeCourse
          ? t('lectureHeader.emptyReady')
          : t('lectureHeader.spokenFlowLivingClarity');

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
        <CustomButton variant="icon" aria-label={t('lectureHeader.showSidebar')} onClick={onOpenSidebar}>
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

        <div className="flex shrink-0 items-center">
          {onOpenStudioRail ? (
            <CustomButton
              variant="icon"
              data-testid="mobile-open-studio-rail"
              aria-label={t('lectureHeader.openStudioRail')}
              onClick={onOpenStudioRail}
            >
              <Icon name="list" size={19} />
            </CustomButton>
          ) : null}
          {onOpenStudioControls ? (
            <CustomButton
              variant="icon"
              aria-label={t('lectureHeader.studioControls')}
              onClick={onOpenStudioControls}
            >
              <Icon name="sliders" size={19} />
            </CustomButton>
          ) : (
            <span aria-hidden="true" className="size-11 shrink-0" />
          )}
        </div>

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
                <span>{t('lectureHeader.saved')}</span>
              </span>
            )}

            {onToggleStarred ? (
              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label={isStarred ? t('lectureHeader.removeStarFromLecture') : t('lectureHeader.starLecture')}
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

            {!hideEditToggle && !isCapturing && activeLecture.status === 'COMPLETED' ? (
              <CustomButton
                variant="icon"
                visualSize="xs"
                data-testid="edit-notes-toggle"
                aria-label={isEditing ? t('lectureHeader.doneEditing') : t('lectureHeader.editNotes')}
                title={isEditing ? t('lectureHeader.doneEditing') : t('lectureHeader.editNotes')}
                aria-pressed={isEditing}
                onClick={() => onChangeEditorMode(isEditing ? 'live' : 'edit')}
              >
                <Icon
                  name={isEditing ? 'check' : 'pencil'}
                  size={14}
                  style={{ color: isEditing ? 'var(--accent-text)' : 'var(--text-secondary)' }}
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
              <span>{t('lectureHeader.empty')}</span>
            </span>
          </>
        ) : (
          <span
            className="inline-flex items-center gap-2 text-[12.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>Keyleaf</span>
            <span aria-hidden="true">·</span>
            <span>{t('lectureHeader.lectureStudio')}</span>
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {isCapturing ? (
          <span
            className="font-mono text-[12px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            <DesktopCaptureClock fallbackElapsedMs={audioStatus.elapsedMs} />
          </span>
        ) : activeCourse && !activeLecture ? (
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {t('lectureHeader.noAudioRecorded')}
          </span>
        ) : null}
      </div>
    </header>
  );
}
