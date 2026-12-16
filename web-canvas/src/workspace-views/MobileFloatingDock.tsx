import { useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import type {
  AudioStatusPayload,
  CaptureSourceKind,
  Course,
  ExportMode,
  ExportResultPayload,
  Lecture,
} from '../bridge-client/types';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import { QuickMarkBar, type QuickMarkKind } from './QuickMarkBar';

export type MobileFloatingDockProps = Readonly<{
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  exportResult: ExportResultPayload | null;
  supportsLectureQa: boolean;
  captureBusy?: boolean;
  canContinueSavedRecording?: boolean;
  showListenLabel?: boolean;
  player?: ReactNode;
  onPlaySavedAudio?: () => void;
  onOpenOutline?: () => void;
  dockRef?: Ref<HTMLDivElement>;
  transcriptSlot?: ReactNode;
  onOpenAsk: () => void;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
  onExport: (lectureId: string, mode: ExportMode) => void;
  onOpenExportModal?: () => void;
  lectureFilesMenu?: boolean;
  onQuickMark?: (kind: QuickMarkKind) => void;
}>;

const PRIMARY_ACTION_STYLE: CSSProperties = {
  backgroundColor: 'var(--accent)',
  color: 'var(--on-accent)',
};

const SUBTLE_ACTION_STYLE: CSSProperties = {
  backgroundColor: 'var(--bg-subtle)',
  color: 'var(--text-primary)',
  border: '1px solid var(--border-hairline)',
};

function resolveExportStatusText(exportResult: ExportResultPayload | null): string | null {
  if (exportResult === null) return null;
  if (exportResult.ok) return exportResult.message;
  const fallback =
    exportResult.mode === 'clipboard'
      ? 'Could not copy notes.'
      : 'Could not save note file. Please try again.';
  return sanitizePlainError(exportResult.message, fallback);
}

function resolveExportIconColor(exportResult: ExportResultPayload | null): string {
  if (exportResult === null) return 'var(--text-secondary)';
  return exportResult.ok ? 'var(--success-text)' : 'var(--danger-text)';
}

type DockCaptureControlsParams = Readonly<{
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: AudioStatusPayload;
  pendingCaptureSourceKind: CaptureSourceKind | null;
  captureBusy: boolean;
  canContinueSavedRecording: boolean;
  isInterrupted: boolean;
  onStartLecture: (courseId: string) => void;
  onPauseLecture: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
  onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => void;
}>;

function renderDockCaptureControls({
  activeCourse,
  activeLecture,
  audioStatus,
  pendingCaptureSourceKind,
  captureBusy,
  canContinueSavedRecording,
  isInterrupted,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
}: DockCaptureControlsParams): ReactNode {
  const captureLectureId = audioStatus.lectureId;

  if (audioStatus.captureState === 'RECORDING' && captureLectureId !== null) {
    return (
      <div className="kl-capture-pair flex items-center gap-3">
        <button
          type="button"
          onClick={() => onPauseLecture(captureLectureId)}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150"
          style={SUBTLE_ACTION_STYLE}
        >
          <span
            aria-hidden="true"
            className="kl-rec-pulse size-2 shrink-0 rounded-full"
            style={{ backgroundColor: 'var(--record-dot)' }}
          />
          <Icon name="pause" size={15} className="shrink-0" />
          <span>Pause</span>
        </button>
        <button
          type="button"
          onClick={() => onRequestStopLecture(captureLectureId, true)}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors duration-150"
          style={{
            backgroundColor: 'var(--danger)',
            color: 'var(--on-accent)',
          }}
        >
          <Icon name="stop" size={15} className="shrink-0" />
          <span>End</span>
        </button>
      </div>
    );
  }

  if (audioStatus.captureState === 'PAUSED' && captureLectureId !== null) {
    return (
      <div className="kl-capture-pair flex items-center gap-3">
        <button
          type="button"
          disabled={captureBusy}
          onClick={() => onResumeLecture(captureLectureId)}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45"
          style={PRIMARY_ACTION_STYLE}
        >
          <Icon name="play" size={15} className="shrink-0" />
          <span>Resume</span>
        </button>
        <button
          type="button"
          onClick={() => onRequestStopLecture(captureLectureId, false)}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150"
          style={SUBTLE_ACTION_STYLE}
        >
          <Icon name="stop" size={15} className="shrink-0" />
          <span>End</span>
        </button>
      </div>
    );
  }

  if (activeCourse === null) return null;

  if (pendingCaptureSourceKind !== null) {
    return (
      <button
        type="button"
        disabled
        aria-busy="true"
        aria-label={
          pendingCaptureSourceKind === 'meeting'
            ? 'Choose screen to start'
            : 'Waiting for permission'
        }
        className="inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-not-allowed items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-medium opacity-75"
        style={SUBTLE_ACTION_STYLE}
      >
        <Icon name={pendingCaptureSourceKind === 'meeting' ? 'monitor' : 'mic'} size={14} className="shrink-0" />
        <span className="min-w-0 truncate">
          {pendingCaptureSourceKind === 'meeting' ? 'Choose screen...' : 'Starting...'}
        </span>
      </button>
    );
  }

  if (activeLecture !== null && canContinueSavedRecording) {
    const continueWeightClass = isInterrupted ? 'font-semibold' : 'font-medium';
    const recordWeightClass = isInterrupted ? 'font-medium' : 'font-semibold';
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1 min-[420px]:gap-1.5">
        <button
          type="button"
          aria-label="Continue Recording"
          disabled={captureBusy}
          onClick={() => onResumeLecture(activeLecture.id)}
          className={`kl-dock-primary inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-full px-2.5 text-[13px] whitespace-nowrap transition-transform duration-150 ease-out active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45 ${continueWeightClass}`}
          style={isInterrupted ? PRIMARY_ACTION_STYLE : SUBTLE_ACTION_STYLE}
        >
          <Icon name={isInterrupted ? 'play' : 'mic'} size={13} className="shrink-0" />
          <span className="min-w-0 truncate">Continue</span>
        </button>
        <button
          type="button"
          aria-label="Start Lecture"
          disabled={captureBusy}
          onClick={() => onStartLecture(activeCourse.id)}
          className={`kl-dock-primary inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-full px-2.5 text-[13px] whitespace-nowrap transition-transform duration-150 ease-out active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45 ${recordWeightClass}`}
          style={isInterrupted ? SUBTLE_ACTION_STYLE : PRIMARY_ACTION_STYLE}
        >
          <Icon name="play" size={13} className="shrink-0" />
          <span className="min-w-0 truncate">Record</span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      aria-label="Start Lecture"
      disabled={captureBusy}
      onClick={() => onStartLecture(activeCourse.id)}
      className="kl-dock-primary inline-flex min-h-[44px] min-w-[44px] flex-1 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-full px-4 text-[13.5px] font-semibold transition-transform duration-150 ease-out active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45"
      style={PRIMARY_ACTION_STYLE}
    >
      <Icon name="play" size={14} className="shrink-0" />
      <span className="whitespace-nowrap">Record</span>
    </button>
  );
}

export function MobileFloatingDock({
  activeCourse,
  activeLecture,
  audioStatus,
  pendingCaptureSourceKind = null,
  exportResult,
  supportsLectureQa,
  captureBusy = false,
  canContinueSavedRecording = true,
  showListenLabel = false,
  player,
  onPlaySavedAudio,
  dockRef,
  transcriptSlot,
  onOpenOutline,
  onOpenAsk,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onExport,
  onOpenExportModal,
  lectureFilesMenu = false,
  onQuickMark,
}: MobileFloatingDockProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const exportBtnRef = useRef<HTMLButtonElement | null>(null);

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isInterrupted = !isCapturing && activeLecture?.status === 'PAUSED';
  const canExport =
    !isCapturing &&
    activeLecture !== null &&
    (activeLecture.status === 'COMPLETED' || activeLecture.status === 'PAUSED');
  const exportStatusText = resolveExportStatusText(exportResult);
  const canOpenExport = canExport || (lectureFilesMenu && onOpenExportModal !== undefined);
  const exportLabel = lectureFilesMenu ? 'Export & Share' : 'Export';
  const exportTitle = canOpenExport
    ? (exportStatusText ?? exportLabel)
    : 'Add notes or audio to enable export';
  const exportIconName = exportResult?.ok ? 'check' : lectureFilesMenu ? 'download' : 'export';
  const showListen = !isCapturing && onPlaySavedAudio !== undefined && !player;
  const balanceReviewActions = lectureFilesMenu && showListen && activeCourse !== null;

  return (
    <div ref={dockRef} className={dockRef
      ? 'kl-floating-dock-shell pointer-events-none'
      : 'kl-lecture-bar z-[var(--z-chrome)] shrink-0 px-3 py-2'}>
      {(transcriptSlot || (isCapturing && onQuickMark)) ? (
        <div className="mx-auto mb-2 flex w-full max-w-[420px] items-center gap-2">
          {transcriptSlot ? (
            <div className="pointer-events-auto flex min-w-0 flex-1 items-center">
              {transcriptSlot}
            </div>
          ) : null}
          {isCapturing && onQuickMark ? (
            <div data-testid="mobile-quick-mark-controls" className="pointer-events-auto ml-auto flex shrink-0 items-center">
              <QuickMarkBar onMark={onQuickMark} align="end" />
            </div>
          ) : null}
        </div>
      ) : null}
      <nav
        aria-label="Lecture quick actions"
        className={`kl-floating-dock mx-auto flex w-full max-w-[420px] flex-wrap items-center justify-between gap-1.5 rounded-2xl p-1.5 ${balanceReviewActions ? 'kl-dock-review' : ''}`}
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
            aria-label="Ask AI"
            onClick={onOpenAsk}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] min-[420px]:px-3.5"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            <Icon name="sparkles" size={15} className="shrink-0" />
            <span className="hidden min-[420px]:inline">Ask</span>
          </button>
        ) : null}

        {renderDockCaptureControls({
          activeCourse,
          activeLecture,
          audioStatus,
          pendingCaptureSourceKind,
          captureBusy,
          canContinueSavedRecording,
          isInterrupted,
          onStartLecture,
          onPauseLecture,
          onResumeLecture,
          onRequestStopLecture,
        })}

        {showListen ? (
          <CustomButton
            variant={showListenLabel ? 'secondary' : 'icon'}
            className={showListenLabel ? 'kl-dock-primary' : 'kl-dock-icon'}
            pillClassName={showListenLabel ? 'w-full whitespace-nowrap' : undefined}
            aria-label="Play saved recording"
            onClick={onPlaySavedAudio}
          >
            <Icon name="play" size={16} />
            {showListenLabel ? <span>Listen</span> : null}
          </CustomButton>
        ) : null}

        {!isCapturing ? (
          <Tooltip content={exportTitle} placement="top">
            <button
              ref={exportBtnRef}
              type="button"
              disabled={!canOpenExport}
              aria-label={exportStatusText ?? exportLabel}
              onClick={() => {
                if (!canOpenExport) return;
                if (onOpenExportModal) {
                  onOpenExportModal();
                } else {
                  setExportOpen((prev) => !prev);
                }
              }}
              className="kl-dock-icon inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                color: resolveExportIconColor(exportResult),
              }}
            >
              <Icon name={exportIconName} size={18} />
            </button>
          </Tooltip>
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
        {activeLecture !== null ? (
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
