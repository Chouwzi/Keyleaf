import { useEffect, useState, type ReactNode } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type AudioStatusPayload,
  type CaptureSourceKind,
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
import { useI18n } from '../i18n';
import { CustomButton, Icon, KeyleafLogo, SegmentedControl, Tooltip } from '../ui-primitives';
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
  canEditNotes?: boolean;
  audioStatus: AudioStatusPayload | HeaderCaptureSummary;
  isOnline: boolean;
  editorMode: EditorMode;
  exportResult: ExportResultPayload | null;
  scrollProgress?: number;
  captureSources?: readonly CaptureSourceOption[];
  activeSourceId?: string;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  supportsLectureQa?: boolean;
  refinementStatus?: RefinementStatus;
  isStarred?: boolean;
  showSheetTitle?: boolean;
  hideEditDoneAction?: boolean;
  hideQuickMarkBar?: boolean;
  hasToolsBadge?: boolean;
  privateCount?: number;
  canPlayAudio?: boolean;
  isPlayingAudio?: boolean;
  isFindOpen?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  studioMode?: 'notes' | 'studio';
  showStudioSwitch?: boolean;
  onChangeStudioMode?: (mode: 'notes' | 'studio') => void;
  onOpenFindInNote?: () => void;
  onOpenPrivacyTool?: () => void;
  onPlaySessionAudio?: (lectureId: string) => void;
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
    return audioStatus.captureState !== 'IDLE' ? 'Offline - Saved locally' : null;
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

function resolveMobileTitle(activeLecture: Lecture | null, activeCourse: Course | null): string {
  if (activeLecture !== null) return activeLecture.title;
  if (activeCourse !== null) return 'Untitled Lecture';
  return 'Keyleaf';
}

function resolveMobileStaticSubtitle(params: Readonly<{
  syncLabel: string | null;
  activeLecture: Lecture | null;
  activeCourse: Course | null;
  isEditing: boolean;
  isInterruptedPaused: boolean;
  isAwaitingCaptureStart: boolean;
  pendingCaptureSourceKind: CaptureSourceKind | null;
  t: ReturnType<typeof useI18n>['t'];
}>): string {
  if (params.isAwaitingCaptureStart) {
    return params.pendingCaptureSourceKind === 'meeting'
      ? params.t('lectureHeader.chooseScreen')
      : params.t('lectureHeader.waitingMicrophone');
  }
  if (params.syncLabel !== null) return params.syncLabel;
  if (params.activeLecture !== null) {
    if (params.isEditing) return params.t('lectureHeader.editingNotes');
    if (params.isInterruptedPaused) return params.t('lectureHeader.pausedReady');
    return params.t('lectureHeader.savedReady');
  }
  if (params.activeCourse !== null) return params.t('lectureHeader.emptyReady');
  return params.t('lectureHeader.ready');
}

function resolveMobileDotColor(params: Readonly<{
  isRecording: boolean;
  isSilenced: boolean;
  isInterruptedPaused: boolean;
  isAwaitingCaptureStart: boolean;
  hasActiveLecture: boolean;
}>): string {
  if (params.isRecording) return 'var(--record-dot)';
  if (params.isSilenced || params.isInterruptedPaused || params.isAwaitingCaptureStart) {
    return 'var(--warning-border)';
  }
  if (params.hasActiveLecture) return 'var(--success)';
  return 'var(--border-strong)';
}

function resolveDesktopSyncDotColor(isRecording: boolean, isSilenced: boolean): string {
  if (isRecording) return 'var(--record-dot)';
  if (isSilenced) return 'var(--warning-border)';
  return 'var(--success)';
}

function renderDesktopStatusPill(
  syncLabel: string | null,
  isRecording: boolean,
  isSilenced: boolean,
  isInterruptedPaused: boolean,
  t: ReturnType<typeof useI18n>['t'],
): ReactNode {
  if (syncLabel !== null) {
    return (
      <span
        role="status"
        className="kl-status-pill shrink-0"
        style={{
          backgroundColor: isSilenced ? 'var(--warning-bg)' : 'var(--bg-subtle)',
          color: isSilenced ? 'var(--warning-text)' : 'var(--text-secondary)',
        }}
      >
        <span
          aria-hidden="true"
          className={`kl-status-dot ${isRecording ? 'kl-rec-pulse' : ''}`}
          style={{
            backgroundColor: resolveDesktopSyncDotColor(isRecording, isSilenced),
          }}
        />
        <span>{syncLabel}</span>
      </span>
    );
  }

  if (isInterruptedPaused) {
    return (
      <span
        className="kl-status-pill shrink-0"
        style={{
          backgroundColor: 'var(--warning-bg)',
          color: 'var(--warning-text)',
        }}
      >
        <span
          aria-hidden="true"
          className="kl-status-dot"
          style={{ backgroundColor: 'var(--warning-border)' }}
        />
        <span>{t('lectureHeader.paused')}</span>
      </span>
    );
  }

  return (
    <span className="kl-status-pill shrink-0">
      <span
        aria-hidden="true"
        className="kl-status-dot"
        style={{ backgroundColor: 'var(--success)' }}
      />
      <span>{t('lectureHeader.saved')}</span>
    </span>
  );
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

function DesktopCaptureClock({ fallbackElapsedMs }: Readonly<{ fallbackElapsedMs?: number }>) {
  const { elapsedMs } = useHeaderCaptureTelemetry(fallbackElapsedMs, -60);
  return (
    <Tooltip content="Capture elapsed time" placement="bottom">
      <span
        role="timer"
        aria-label="Capture elapsed time"
        className="font-mono text-[12px] tabular-nums"
        style={{ color: 'var(--text-secondary)' }}
      >
        {formatTimestampMs(elapsedMs)}
      </span>
    </Tooltip>
  );
}

function CompactCaptureSubtitle({
  syncLabel,
  fallbackElapsedMs,
}: Readonly<{
  syncLabel: string | null;
  fallbackElapsedMs?: number;
}>) {
  const { t } = useI18n();
  const { elapsedMs } = useHeaderCaptureTelemetry(fallbackElapsedMs, -60);
  const label =
    syncLabel !== null && syncLabel !== 'Connected' ? syncLabel : t('lectureHeader.recording');
  return <span className="truncate">{`${label} · ${formatTimestampMs(elapsedMs)}`}</span>;
}

type DesktopHeaderLeftParams = Readonly<{
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  shortMeta: string | null;
  syncLabel: string | null;
  isRecording: boolean;
  isSilenced: boolean;
  isInterruptedPaused: boolean;
  isStarred: boolean;
  t: ReturnType<typeof useI18n>['t'];
  onOpenCourseDetail?: (courseId: string) => void;
  onToggleStarred?: (lectureId: string) => void;
}>;

function renderDesktopCourseCrumb(
  activeCourse: Course,
  shortMeta: string | null,
  onOpenCourseDetail?: (courseId: string) => void,
): ReactNode {
  const crumbContent = (
    <>
      <span
        aria-hidden="true"
        className="size-[7px] shrink-0 rounded-full"
        style={{ backgroundColor: activeCourse.colorHex }}
      />
      <Tooltip
        content={activeCourse.title}
        placement="bottom"
        wrapperClassName="min-w-[56px] overflow-hidden"
      >
        <span className="block max-w-[240px] truncate">{activeCourse.title}</span>
      </Tooltip>
      {shortMeta ? <span className="shrink-0 whitespace-nowrap tabular-nums">· {shortMeta}</span> : null}
    </>
  );

  if (onOpenCourseDetail) {
    return (
      <button
        type="button"
        data-testid="lecture-course-crumb"
        onClick={() => onOpenCourseDetail(activeCourse.id)}
        className="inline-flex min-h-[44px] min-w-[44px] max-w-full items-center gap-1.5 overflow-hidden rounded-lg bg-transparent px-1 text-[12.5px] font-medium transition-colors duration-150 hover:text-[var(--text-primary)]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {crumbContent}
      </button>
    );
  }

  return (
    <span
      className="inline-flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden text-[12.5px] font-medium"
      style={{ color: 'var(--text-secondary)' }}
    >
      {crumbContent}
    </span>
  );
}

function renderDesktopHeaderLeft({
  activeCourse,
  activeLecture,
  shortMeta,
  syncLabel,
  isRecording,
  isSilenced,
  isInterruptedPaused,
  isStarred,
  t,
  onOpenCourseDetail,
  onToggleStarred,
}: DesktopHeaderLeftParams): ReactNode {
  if (activeCourse !== null && activeLecture !== null) {
    const starAriaLabel = isStarred ? 'Remove star from lecture' : 'Star lecture';
    const starColor = isStarred ? 'var(--warning)' : 'var(--text-secondary)';
    return (
      <>
        {renderDesktopCourseCrumb(activeCourse, shortMeta, onOpenCourseDetail)}

        {renderDesktopStatusPill(syncLabel, isRecording, isSilenced, isInterruptedPaused, t)}

        {onToggleStarred ? (
          <CustomButton
            variant="icon"
            visualSize="xs"
            aria-label={starAriaLabel}
            aria-pressed={isStarred}
            onClick={() => onToggleStarred(activeLecture.id)}
          >
            <Icon name="star" size={14} filled={isStarred} style={{ color: starColor }} />
          </CustomButton>
        ) : null}
      </>
    );
  }

  if (activeCourse !== null) {
    return (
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
    );
  }

  return (
    <span
      className="inline-flex items-center gap-2 text-[12.5px] font-medium"
      style={{ color: 'var(--text-secondary)' }}
    >
      <span>Keyleaf</span>
      <span aria-hidden="true">·</span>
      <span>Lecture Studio</span>
    </span>
  );
}

type DesktopHeaderRightParams = Readonly<{
  isCapturing: boolean;
  isEditing: boolean;
  canEditNotes: boolean;
  hideEditDoneAction: boolean;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  fallbackElapsedMs?: number;
  editNotesLabel: string;
  doneEditingLabel: string;
  onChangeEditorMode: (mode: EditorMode) => void;
}>;

function renderDesktopHeaderRight({
  isCapturing,
  isEditing,
  canEditNotes,
  hideEditDoneAction,
  activeCourse,
  activeLecture,
  fallbackElapsedMs,
  editNotesLabel,
  doneEditingLabel,
  onChangeEditorMode,
}: DesktopHeaderRightParams): ReactNode {
  return (
    <>
      {canEditNotes && activeLecture !== null && !(isEditing && hideEditDoneAction) ? (
      <button
        type="button"
        data-testid="edit-notes-toggle"
        aria-label={isEditing ? doneEditingLabel : editNotesLabel}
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
          <span>{isEditing ? doneEditingLabel : editNotesLabel}</span>
        </span>
      </button>
      ) : null}
      {isCapturing ? (
        <DesktopCaptureClock fallbackElapsedMs={fallbackElapsedMs} />
      ) : activeCourse !== null && activeLecture === null ? (
      <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
        No audio recorded
      </span>
      ) : null}
    </>
  );
}

export function LectureHeader({
  isCompact = false,
  activeCourse,
  activeLecture,
  canEditNotes,
  audioStatus,
  isOnline,
  editorMode,
  exportResult,
  scrollProgress = 0,
  pendingCaptureSourceKind = null,
  refinementStatus,
  isStarred = false,
  showSheetTitle = false,
  hideEditDoneAction = false,
  hideQuickMarkBar = false,
  hasToolsBadge = false,
  privateCount = 0,
  canPlayAudio = false,
  isPlayingAudio = false,
  isFindOpen = false,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  studioMode = 'notes',
  showStudioSwitch = false,
  onChangeStudioMode,
  onOpenFindInNote,
  onOpenPrivacyTool,
  onPlaySessionAudio,
  onOpenSidebar,
  onOpenStudioControls,
  onOpenStudioRail,
  onOpenCourseDetail,
  onToggleStarred,
  onChangeEditorMode,
  onClearExportResult,
  onQuickMark,
}: LectureHeaderProps) {
  const { t } = useI18n();
  useEffect(() => {
    if (exportResult === null) return;
    const timer = setTimeout(() => {
      onClearExportResult();
    }, exportResult.ok ? 1800 : 2400);
    return () => clearTimeout(timer);
  }, [exportResult, onClearExportResult]);

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isStudioMode = studioMode === 'studio' && !isCapturing;
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isAwaitingCaptureStart = !isCapturing && pendingCaptureSourceKind !== null;
  const isEditing = editorMode === 'edit';
  const showEditNotes =
    canEditNotes ??
    Boolean(
      activeLecture &&
        (isCapturing || activeLecture.status === 'COMPLETED' || activeLecture.status === 'PAUSED'),
    );
  const isInterruptedPaused = !isCapturing && activeLecture?.status === 'PAUSED';
  const syncLabel = resolveSyncLabel(audioStatus, activeLecture, isOnline, refinementStatus);
  const clampedProgress = Math.min(1, Math.max(0, scrollProgress));

  if (isCompact) {
    const mobileTitle = resolveMobileTitle(activeLecture, activeCourse);
    const mobileStaticSubtitle = resolveMobileStaticSubtitle({
      syncLabel,
      activeLecture,
      activeCourse,
      isEditing,
      isInterruptedPaused,
      isAwaitingCaptureStart,
      pendingCaptureSourceKind,
      t,
    });
    const dotColor = resolveMobileDotColor({
      isRecording,
      isSilenced: audioStatus.isSilenced,
      isInterruptedPaused,
      isAwaitingCaptureStart,
      hasActiveLecture: activeLecture !== null,
    });

    return (
      <header
        data-studio-header="mobile"
        className="kl-mobile-glass-header kl-glass-surface relative flex h-[52px] min-h-[52px] shrink-0 items-center justify-between gap-2 px-2.5"
        style={{
          zIndex: 'var(--z-chrome)',
          borderTop: 0,
          borderLeft: 0,
          borderRight: 0,
          borderRadius: 0,
          boxShadow: 'none',
        }}
      >
        {activeCourse !== null && onOpenCourseDetail ? (
          <button
            type="button"
            data-testid="mobile-back-to-course"
            aria-label={t('nav.backToCourse', { course: activeCourse.title })}
            onClick={() => onOpenCourseDetail(activeCourse.id)}
            className="inline-flex min-h-[44px] min-w-[44px] max-w-[136px] shrink-0 cursor-pointer items-center gap-0.5 rounded-lg border-0 bg-transparent px-1 text-[14px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--accent-text)' }}
          >
            <Icon name="chevron-left" size={18} className="shrink-0" />
            <span className="truncate">{activeCourse.title}</span>
          </button>
        ) : (
          <CustomButton variant="icon" aria-label="Show sidebar" onClick={onOpenSidebar}>
            <Icon name="menu" size={20} />
          </CustomButton>
        )}

        <div className="flex min-w-0 flex-1 flex-col items-center justify-center text-center">
          <Tooltip content={mobileTitle} placement="bottom" wrapperClassName="min-w-0 max-w-full">
            <span
              className="inline-flex max-w-full items-center justify-center gap-1.5 truncate text-[14px] font-semibold tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {activeLecture === null && activeCourse === null ? (
                <KeyleafLogo size={16} showWordmark={false} decorative />
              ) : null}
              <span className="truncate">{mobileTitle}</span>
            </span>
          </Tooltip>
          <span
            role={syncLabel !== null ? 'status' : undefined}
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
              aria-label="Outline and Ask AI"
              className="relative"
              onClick={onOpenStudioRail}
            >
              <Icon name="panel-right" size={19} />
              {hasToolsBadge ? (
                <span
                  aria-hidden="true"
                  className="absolute right-2 top-2 size-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--accent)' }}
                />
              ) : null}
            </CustomButton>
          ) : null}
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
  if (!activeCourse && !activeLecture) {
    return null;
  }

  const shortMeta = activeLecture !== null ? formatLectureShortMeta(activeLecture) : null;
  const hasStudioSwitch = Boolean(showStudioSwitch && !isCapturing && onChangeStudioMode);

  return (
    <>
      <header
        data-studio-header="desktop"
        className={
          hasStudioSwitch
            ? 'kl-doc-meta-bar mb-3.5 flex-wrap gap-y-1.5 pb-3'
            : 'kl-doc-meta-bar mb-3.5 pb-3'
        }
      >
        <div
          data-testid="lecture-header-meta-left"
          className={
            hasStudioSwitch
              ? 'flex min-w-[min(210px,100%)] max-w-full flex-1 items-center gap-2 overflow-hidden'
              : 'flex min-w-0 flex-1 items-center gap-2'
          }
        >
          {renderDesktopHeaderLeft({
            activeCourse,
            activeLecture,
            shortMeta: isCapturing ? null : shortMeta,
            syncLabel,
            isRecording,
            isSilenced: audioStatus.isSilenced,
            isInterruptedPaused,
            isStarred,
            t,
            onOpenCourseDetail,
            onToggleStarred,
          })}
        </div>

        <div
          data-testid="lecture-header-meta-right"
          className={
            hasStudioSwitch
              ? 'ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 whitespace-nowrap'
              : 'flex shrink-0 items-center gap-2 whitespace-nowrap'
          }
        >
          {hasStudioSwitch && onChangeStudioMode ? (
            <SegmentedControl<'notes' | 'studio'>
              ariaLabel={t('studio.modeAria')}
              size="sm"
              value={isStudioMode ? 'studio' : 'notes'}
              onChange={onChangeStudioMode}
              options={[
                {
                  value: 'notes',
                  label: t('studio.modeNotes'),
                  testId: 'lecture-mode-notes',
                },
                {
                  value: 'studio',
                  label: t('studio.modeStudio'),
                  testId: 'lecture-mode-studio',
                },
              ]}
            />
          ) : null}
          {activeLecture !== null && canPlayAudio && !isPlayingAudio && onPlaySessionAudio ? (
            <button
              type="button"
              data-testid="session-play-pill"
              aria-label={t('playback.playSession')}
              onClick={() => onPlaySessionAudio(activeLecture.id)}
              className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent py-1.5"
            >
              <span
                className="inline-flex h-[30px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium tabular-nums transition-colors duration-150 hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                }}
              >
                <Icon name="play" size={11} />
                <span>
                  {activeLecture.durationMs >= 60_000
                    ? `${Math.max(1, Math.round(activeLecture.durationMs / 60_000))}m`
                    : activeLecture.durationMs > 0
                      ? formatTimestampMs(activeLecture.durationMs)
                      : t('playback.playSession')}
                </span>
              </span>
            </button>
          ) : null}
          {privateCount > 0 && onOpenPrivacyTool ? (
            <button
              type="button"
              aria-label={`${t('notePrivacy.title')} (${privateCount})`}
              onClick={onOpenPrivacyTool}
              className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent py-1.5"
            >
              <span
                className="inline-flex h-[28px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Icon name="lock" size={12} />
                <span>{privateCount}</span>
              </span>
            </button>
          ) : null}
          {!isStudioMode &&
          !isEditing &&
          activeLecture !== null &&
          (canUndo || canRedo) &&
          onUndo &&
          onRedo ? (
            <div
              data-testid="lecture-history-controls"
              role="group"
              aria-label={`${t('history.undo')} / ${t('history.redo')}`}
              className="inline-flex shrink-0 items-center"
            >
              <Tooltip content={t('history.undoTooltip')} placement="bottom" disabled={!canUndo}>
                <button
                  type="button"
                  data-testid="lecture-undo-btn"
                  aria-label={t('history.undo')}
                  disabled={!canUndo}
                  onClick={onUndo}
                  className="kl-hit-target-btn group -mr-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <span
                    className="inline-flex h-[30px] w-[32px] items-center justify-center rounded-l-lg transition-colors duration-150 group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-hairline)',
                      borderRight: 0,
                    }}
                  >
                    <Icon name="undo" size={14} />
                  </span>
                </button>
              </Tooltip>
              <Tooltip content={t('history.redoTooltip')} placement="bottom" disabled={!canRedo}>
                <button
                  type="button"
                  data-testid="lecture-redo-btn"
                  aria-label={t('history.redo')}
                  disabled={!canRedo}
                  onClick={onRedo}
                  className="kl-hit-target-btn group -ml-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <span
                    className="inline-flex h-[30px] w-[32px] items-center justify-center rounded-r-lg transition-colors duration-150 group-hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <Icon name="redo" size={14} />
                  </span>
                </button>
              </Tooltip>
            </div>
          ) : null}
          {!isStudioMode && !isCapturing && activeLecture !== null && onOpenFindInNote ? (
            <Tooltip content={t('sessionFind.triggerTooltip')} placement="bottom">
              <button
                type="button"
                data-testid="lecture-find-trigger"
                aria-label={t('sessionFind.label')}
                aria-pressed={isFindOpen}
                onClick={onOpenFindInNote}
                className="kl-hit-target-btn group -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
              >
                <span
                  className="inline-flex size-[30px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                  style={
                    isFindOpen
                      ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                      : { color: 'var(--text-secondary)' }
                  }
                >
                  <Icon name="search" size={14} />
                </span>
              </button>
            </Tooltip>
          ) : null}
          {renderDesktopHeaderRight({
            isCapturing,
            isEditing,
            canEditNotes: Boolean(!isStudioMode && activeLecture && showEditNotes),
            hideEditDoneAction,
            activeCourse,
            activeLecture,
            fallbackElapsedMs: audioStatus.elapsedMs,
            editNotesLabel: t('lectureHeader.editNotes'),
            doneEditingLabel: t('lectureHeader.doneEditing'),
            onChangeEditorMode,
          })}
          {!hideQuickMarkBar &&
          (audioStatus.captureState === 'RECORDING' || audioStatus.captureState === 'PAUSED') &&
          onQuickMark ? (
            <QuickMarkBar
              onMark={onQuickMark}
              placement="bottom"
              align="end"
              floating={false}
            />
          ) : null}
        </div>
      </header>

      {activeLecture && showSheetTitle ? (
        <h1
          data-testid="lecture-sheet-title"
          className="m-0 mb-4 text-[26px] font-semibold leading-[1.24] tracking-[-0.02em] text-balance"
          style={{ color: 'var(--text-primary)' }}
        >
          {activeLecture.title}
        </h1>
      ) : null}
    </>
  );
}
