import { useEffect, useRef, useState } from 'react';
import type { AudioCaptureMode } from '../bridge-client/transport';
import type {
  AppTheme,
  AudioStatusPayload,
  Course,
  ExportMode,
  ExportResultPayload,
  Lecture,
} from '../bridge-client/types';
import { formatTimestampMs, type EditorMode } from '../living-editor';
import { CustomButton, Icon, Popover, SegmentedControl } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

export interface LectureHeaderProps {
  sidebarOpen: boolean;
  isDesktop?: boolean;
  theme: AppTheme;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload;
  isOnline: boolean;
  editorMode: EditorMode;
  exportResult: ExportResultPayload | null;
  supportsMeetingAudio?: boolean;
  captureMode?: AudioCaptureMode;
  supportsLectureQa?: boolean;
  onOpenSidebar: () => void;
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
}

function resolveSyncLabel(
  audioStatus: AudioStatusPayload,
  activeLecture: Lecture | null,
  isOnline: boolean,
): string | null {
  if (audioStatus.isSilenced) return 'Microphone paused';
  if (!isOnline && audioStatus.pendingChunks > 0) {
    return `Saving locally · ${audioStatus.pendingChunks} waiting`;
  }
  if (!isOnline) {
    return audioStatus.captureState !== 'IDLE' ? 'Offline — Saved locally' : null;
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
  sidebarOpen,
  isDesktop = false,
  theme,
  activeCourse,
  activeLecture,
  audioStatus,
  isOnline,
  editorMode,
  exportResult,
  supportsMeetingAudio = false,
  captureMode = 'mic',
  supportsLectureQa = false,
  onOpenSidebar,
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
  const syncLabel = resolveSyncLabel(audioStatus, activeLecture, isOnline);

  const wavePaused = !isRecording || audioStatus.isSilenced;
  const normalizedLevel = Math.min(1, Math.max(0.25, (audioStatus.rmsDb + 60) / 50));

  const titleText = activeLecture
    ? activeLecture.title
    : activeCourse
      ? activeCourse.title
      : 'Lecture Notes';

  const showCompactAskButton = !isDesktop && activeLecture !== null && supportsLectureQa && Boolean(onOpenAsk);
  const showAudioSourcePicker =
    !isCapturing && activeCourse !== null && supportsMeetingAudio && Boolean(onChangeCaptureMode);

  return (
    <header
      className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-1"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-sidebar)',
        borderBottom: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex min-w-[140px] flex-1 items-center gap-2">
        {!sidebarOpen ? (
          <CustomButton variant="icon" aria-label="Show sidebar" onClick={onOpenSidebar}>
            <Icon name="sidebar-toggle" size={18} />
          </CustomButton>
        ) : null}

        <div className="flex min-w-0 flex-col">
          <span
            title={titleText}
            className="truncate text-[14px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {titleText}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {isCapturing ? (
          <div className="flex items-center gap-2 px-1">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{
                backgroundColor: isRecording ? 'var(--record-dot)' : 'var(--text-muted)',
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
            className="inline-flex min-h-[28px] items-center rounded-full px-2.5 text-[12px] font-medium"
            style={{
              backgroundColor: audioStatus.isSilenced ? 'var(--warning-bg)' : 'var(--bg-subtle)',
              color: audioStatus.isSilenced ? 'var(--warning-text)' : 'var(--text-secondary)',
            }}
          >
            {syncLabel}
          </span>
        ) : null}

        {showCompactAskButton ? (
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

        {!sidebarOpen ? (
          <CustomButton
            variant="secondary"
            size="sm"
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            onClick={onToggleTheme}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
            <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
          </CustomButton>
        ) : null}
      </div>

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
          </div>
        ) : null}
      </Popover>
    </header>
  );
}
