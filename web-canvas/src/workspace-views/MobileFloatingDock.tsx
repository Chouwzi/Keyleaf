import { useRef, useState, type ReactNode } from 'react';
import type {
  AudioStatusPayload,
  Course,
  ExportMode,
  ExportResultPayload,
  Lecture,
} from '../bridge-client/types';
import { CustomButton, Icon, Popover } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

export type MobileFloatingDockProps = Readonly<{
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload;
  exportResult: ExportResultPayload | null;
  supportsLectureQa: boolean;
  player?: ReactNode;
  onPlaySavedAudio?: () => void;
  onOpenOutline?: () => void;
  onOpenAsk: () => void;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onOpenExportModal?: () => void;
}>;

export function MobileFloatingDock({
  activeCourse,
  activeLecture,
  audioStatus,
  exportResult,
  supportsLectureQa,
  player,
  onPlaySavedAudio,
  onOpenOutline,
  onOpenAsk,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onExport,
  onOpenExportModal,
}: MobileFloatingDockProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const exportBtnRef = useRef<HTMLButtonElement | null>(null);

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isPaused = audioStatus.captureState === 'PAUSED';
  const canExport = !isCapturing && activeLecture !== null && activeLecture.status === 'COMPLETED';

  const exportStatusText = exportResult
    ? exportResult.ok
      ? exportResult.message
      : sanitizePlainError(
          exportResult.message,
          exportResult.mode === 'clipboard'
            ? 'Could not copy notes.'
            : 'Could not save note file. Please try again.',
        )
    : null;

  return (
    <div className="kl-lecture-bar z-[var(--z-chrome)] shrink-0 px-3 py-2">
      <nav
        aria-label="Lecture quick actions"
        className="kl-floating-dock mx-auto flex max-w-md flex-wrap items-center justify-between gap-1.5 rounded-2xl p-1.5"
      >
        {onOpenOutline ? (
          <button
            type="button"
            aria-label="Lecture outline"
            onClick={onOpenOutline}
            className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="list" size={18} />
          </button>
        ) : null}

        {supportsLectureQa ? (
          <button
            type="button"
            onClick={onOpenAsk}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            <Icon name="sparkles" size={15} />
            <span>Ask</span>
          </button>
        ) : null}

        {isRecording && audioStatus.lectureId ? (
          <div className="kl-capture-pair flex items-center gap-3">
            <button
              type="button"
              onClick={() => onPauseLecture(audioStatus.lectureId!)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <span
                aria-hidden="true"
                className="kl-rec-pulse size-2 shrink-0 rounded-full"
                style={{ backgroundColor: 'var(--record-dot)' }}
              />
              <Icon name="pause" size={15} />
              <span>Pause</span>
            </button>
            <button
              type="button"
              onClick={() => onRequestStopLecture(audioStatus.lectureId!, true)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors duration-150"
              style={{
                backgroundColor: 'var(--danger)',
                color: 'var(--on-accent)',
              }}
            >
              <Icon name="stop" size={15} />
              <span>End</span>
            </button>
          </div>
        ) : isPaused && audioStatus.lectureId ? (
          <div className="kl-capture-pair flex items-center gap-3">
            <button
              type="button"
              onClick={() => onResumeLecture(audioStatus.lectureId!)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition-colors duration-150"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
            >
              <Icon name="play" size={15} />
              <span>Resume</span>
            </button>
            <button
              type="button"
              onClick={() => onRequestStopLecture(audioStatus.lectureId!, false)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <Icon name="stop" size={15} />
              <span>End</span>
            </button>
          </div>
        ) : activeCourse ? (
          <button
            type="button"
            aria-label="Start Lecture"
            onClick={() => onStartLecture(activeCourse.id)}
            className="kl-dock-primary inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full px-4 text-[13.5px] font-semibold transition-transform duration-150 ease-out active:scale-[0.97]"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--on-accent)',
            }}
          >
            <Icon name="mic" size={16} />
            <span>Record</span>
          </button>
        ) : null}

        {!isCapturing && onPlaySavedAudio && !player ? (
          <CustomButton variant="icon" className="kl-dock-icon" aria-label="Play saved recording" onClick={onPlaySavedAudio}>
            <Icon name="play" size={18} />
          </CustomButton>
        ) : null}

        {!isCapturing ? (
          <button
            ref={exportBtnRef}
            type="button"
            disabled={!canExport}
            title={!canExport ? 'Add notes or audio to enable export' : exportStatusText ?? 'Export'}
            aria-label={exportStatusText ?? 'Export'}
            onClick={() => {
              if (!canExport) return;
              if (onOpenExportModal) {
                onOpenExportModal();
              } else {
                setExportOpen((prev) => !prev);
              }
            }}
            className="kl-dock-icon inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              color:
                exportResult && !exportResult.ok
                  ? 'var(--danger-text)'
                  : exportResult?.ok
                    ? 'var(--success-text)'
                    : 'var(--text-secondary)',
            }}
          >
            <Icon name={exportResult?.ok ? 'check' : 'export'} size={18} />
          </button>
        ) : null}
        {player ? (
          <div className="w-full border-t border-[var(--border-hairline)] pt-1">{player}</div>
        ) : null}
      </nav>

      <Popover
        open={exportOpen && !onOpenExportModal && canExport}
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
    </div>
  );
}
