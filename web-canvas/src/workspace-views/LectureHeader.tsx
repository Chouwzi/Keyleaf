import { useEffect, useRef, useState } from 'react';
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
import { CustomButton, Icon, KeyleafLogo, Popover, SegmentedControl } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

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
  onOpenSidebar: () => void;
  onOpenStudioControls?: () => void;
  onToggleTheme: () => void;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
  onChangeEditorMode: (mode: EditorMode) => void;
  onSelectSource?: (sourceId: string) => void;
  onOpenAsk?: () => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onOpenFileSummary?: () => void;
  onClearExportResult: () => void;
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

function DesktopCaptureMeter({
  isRecording,
  isSilenced,
  fallbackElapsedMs,
  fallbackRmsDb,
}: {
  isRecording: boolean;
  isSilenced: boolean;
  fallbackElapsedMs?: number;
  fallbackRmsDb?: number;
}) {
  const { elapsedMs, rmsDb } = useHeaderCaptureTelemetry(fallbackElapsedMs, fallbackRmsDb);
  const wavePaused = !isRecording || isSilenced;
  const normalizedLevel = Math.min(1, Math.max(0.25, (rmsDb + 60) / 50));

  return (
    <div className="flex shrink-0 items-center gap-2 pl-1">
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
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
        {formatTimestampMs(elapsedMs)}
      </span>
    </div>
  );
}

function CompactCaptureSubtitle({
  syncLabel,
  fallbackElapsedMs,
}: {
  syncLabel: string | null;
  fallbackElapsedMs?: number;
}) {
  const { elapsedMs } = useHeaderCaptureTelemetry(fallbackElapsedMs, -60);
  return <span className="truncate">{`${syncLabel ?? 'Recording'} · ${formatTimestampMs(elapsedMs)}`}</span>;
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
  captureSources = [],
  activeSourceId,
  supportsLectureQa = false,
  refinementStatus,
  onOpenSidebar,
  onOpenStudioControls,
  onToggleTheme,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onChangeEditorMode,
  onSelectSource,
  onOpenAsk,
  onExport,
  onOpenFileSummary,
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

  const titleText = activeLecture
    ? activeLecture.title
    : activeCourse
      ? activeCourse.title
      : 'Keyleaf';

  const clampedProgress = Math.min(1, Math.max(0, scrollProgress));

  if (isCompact) {
    const mobileStaticSubtitle = syncLabel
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
        className="relative flex min-h-[54px] shrink-0 items-center justify-between gap-2 px-2.5 py-1"
        style={{
          zIndex: 'var(--z-chrome)',
          backgroundColor: 'var(--bg-canvas)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <CustomButton variant="icon" aria-label="Show sidebar" onClick={onOpenSidebar}>
          <Icon name="list" size={19} />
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
              className="size-1.5 shrink-0 rounded-full"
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

        <div className="flex shrink-0 items-center gap-0.5">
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
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left transition-transform duration-150 ease-out"
          style={{
            backgroundColor: 'var(--accent)',
            transform: `scaleX(${clampedProgress})`,
          }}
        />
      </header>
    );
  }

  const showTabletAskButton =
    !isDesktop && activeLecture !== null && supportsLectureQa && Boolean(onOpenAsk);
  const showAudioSourcePicker =
    !isCapturing && activeCourse !== null && captureSources.length > 1 && Boolean(onSelectSource);
  const selectedSourceId = activeSourceId ?? captureSources[0]?.id ?? 'mic_default';

  return (
    <header
      data-studio-header="desktop"
      className="relative flex min-h-[54px] shrink-0 flex-wrap items-center justify-between gap-3 px-5 py-1.5"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-canvas)',
        borderBottom: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex min-w-[160px] flex-1 items-center gap-2.5">
        {activeCourse && activeLecture ? (
          <span
            className="hidden shrink-0 text-[13px] font-medium md:inline"
            style={{ color: 'var(--text-secondary)' }}
          >
            {activeCourse.title} /
          </span>
        ) : null}

        <span
          title={titleText}
          className="truncate text-[14px] font-semibold tracking-tight"
          style={{ color: 'var(--text-primary)' }}
        >
          {titleText}
        </span>

        {isCapturing ? (
          <DesktopCaptureMeter
            isRecording={isRecording}
            isSilenced={audioStatus.isSilenced}
            fallbackElapsedMs={audioStatus.elapsedMs}
            fallbackRmsDb={audioStatus.rmsDb}
          />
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
          <span
            className="inline-flex min-h-[26px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full"
              style={{ backgroundColor: 'var(--success)' }}
            />
            <span>Saved</span>
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {showTabletAskButton ? (
          <CustomButton variant="secondary" size="sm" onClick={onOpenAsk}>
            <Icon name="sparkles" size={16} />
            <span>Ask</span>
          </CustomButton>
        ) : null}

        {showAudioSourcePicker ? (
          <SegmentedControl<string>
            ariaLabel="Audio source"
            value={selectedSourceId}
            onChange={onSelectSource!}
            options={captureSources.map((src) => ({ value: src.id, label: src.label }))}
          />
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
              onClick={() => setExportOpen((prev) => !prev)}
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
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left transition-transform duration-150 ease-out"
        style={{
          backgroundColor: 'var(--accent)',
          transform: `scaleX(${clampedProgress})`,
        }}
      />

      <Popover
        open={exportOpen && activeLecture !== null}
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
            {onOpenFileSummary ? (
              <CustomButton
                variant="ghost"
                className="w-full justify-start"
                onClick={() => {
                  setExportOpen(false);
                  onOpenFileSummary();
                }}
              >
                <Icon name="file-text" size={16} />
                <span>Up File and Video</span>
              </CustomButton>
            ) : null}
          </div>
        ) : null}
      </Popover>
    </header>
  );
}
