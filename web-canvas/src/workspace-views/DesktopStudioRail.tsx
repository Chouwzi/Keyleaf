import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type CaptionTelemetryPayload,
  type CaptureProjection,
  type CaptureSourceKind,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type Course,
  type Lecture,
  type NoteBlock,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type QaCitation,
  type QaTurn,
  type RefinementStatus,
} from '../bridge-client';
import type { AudioCaptureMode } from '../bridge-client/transport';
import type { AudioStatusPayload, PlaybackProgress } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { useI18n } from '../i18n';
import {
  CustomButton,
  CustomSelect,
  CustomTextarea,
  FluidDropletOrb,
  Icon,
  Popover,
  SegmentedControl,
} from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { usePrivateNotes } from './NotePrivacyControls';
import { extractCleanOutlineItems, type OutlineItem } from './studioOutline';
import { formatLectureShortMeta } from './TopCourseStrip';
import {
  DEFAULT_STUDIO_PREFERENCES,
  NOTE_STYLE_OPTIONS,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';

const OUTLINE_INDENT_CLASS: Readonly<Record<1 | 2 | 3, string>> = {
  1: 'pl-2.5',
  2: 'pl-4',
  3: 'pl-6',
};

const WAVE_BAR_RATIOS = [0.55, 0.95, 0.7, 0.85] as const;

export type StudioInspectorView = 'outline' | 'ask';

export type DesktopStudioRailProps = Readonly<{
  theme: AppTheme;
  activeLecture: Lecture | null;
  activeCourse?: Course | null;
  courseLectures?: readonly Lecture[];
  blocks: readonly NoteBlock[];
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  liveTranscript?: string;
  highlightedBlockId: string | null;
  emptyMode?: boolean;
  captureBusy?: boolean;
  queuedQuestion?: { id: number; text: string } | null;
  onQueuedQuestionConsumed?: () => void;
  externalTab?: StudioInspectorView | null;
  onExternalTabConsumed?: () => void;
  supportsMeetingAudio?: boolean;
  captureMode?: AudioCaptureMode;
  onChangeCaptureMode?: (mode: AudioCaptureMode) => void;
  captureSources?: readonly CaptureSourceOption[];
  activeSourceId?: string;
  onSelectSource?: (sourceId: string) => void;
  onStartLecture?: (courseId: string) => void;
  onPauseLecture?: (lectureId: string) => void;
  onResumeLecture?: (lectureId: string) => void;
  onRequestStopLecture?: (lectureId: string, requiresConfirm: boolean) => void;
  onSelectHeading: (blockId: string) => void;
  onSelectLecture?: (lectureId: string) => void;
  onDeleteLecture?: (lecture: Lecture) => void;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  isMeetingSource?: boolean;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  studioPreferences?: StudioPreferences;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  refinementStatus?: RefinementStatus;
  qaTurns?: readonly QaTurn[];
  onAskQuestion?: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onUndoQaEdit?: (lectureId: string, actionId: string) => boolean;
  onClearQa?: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
  studyRecapEnabled?: boolean;
  onBuildStudyRecap?: (lectureId: string) => Promise<QaTurn[]>;
  studyRecapBuilding?: boolean;
  /** Collapses the whole form into the floating recorder pill. */
  onCollapse?: () => void;
  /** Fill the parent's width (mobile sheet) instead of the fixed desktop rail width. */
  fluid?: boolean;
}>;

type StudioVoiceMonitorProps = Readonly<{
  theme: AppTheme;
  activeLecture: Lecture | null;
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  isMeetingSource: boolean;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  refinementStatus?: RefinementStatus;
  fallbackTranscript?: string;
  showSessionUtility: boolean;
  sessionBtnRef: RefObject<HTMLButtonElement | null>;
  onToggleSessionMenu: () => void;
  onCollapse?: () => void;
}>;

function resolveActiveRms(
  isRecording: boolean,
  liveRms: number,
  isPlayingAudio: boolean,
): number {
  if (isRecording) return liveRms;
  if (isPlayingAudio) return -20;
  return -60;
}

function resolveVoiceMonitorStatus(params: Readonly<{
  isRecording: boolean;
  isMeetingSource: boolean;
  isPaused: boolean;
  isAwaitingCaptureStart: boolean;
  isAwaitingScreenSelection: boolean;
  isRefiningActive: boolean;
  refinementLabel?: string;
  isPlayingAudio: boolean;
  isCapturing: boolean;
  activeLectureStatus: Lecture['status'] | null;
}>): string {
  if (params.isRecording) {
    return params.isMeetingSource ? 'Listening to meeting' : 'Listening live';
  }
  if (params.isPaused) return 'Recording paused';
  if (params.isAwaitingScreenSelection) return 'Waiting for screen selection';
  if (params.isAwaitingCaptureStart) return 'Waiting for microphone';
  if (params.isRefiningActive && params.refinementLabel) return params.refinementLabel;
  if (params.isPlayingAudio) return 'Playing audio';
  if (!params.isCapturing && params.activeLectureStatus === 'PAUSED') {
    return 'Recording paused';
  }
  return 'Voice monitor ready';
}

function resolveVoiceMonitorTimer(
  isAwaitingCaptureStart: boolean,
  isCapturing: boolean,
  liveElapsed: number,
  activeLecture: Lecture | null,
  playbackLectureId: string | null,
  livePosition: number,
): string {
  if (isAwaitingCaptureStart) return 'Not recording yet';
  if (isCapturing) return formatTimestampMs(liveElapsed);
  if (activeLecture !== null && playbackLectureId === activeLecture.id) {
    return formatTimestampMs(livePosition);
  }
  if (activeLecture !== null) return formatTimestampMs(activeLecture.durationMs);
  return '00:00';
}

function resolveVoiceMonitorCaption(
  fallbackTranscript: string | undefined,
  captionTel: CaptionTelemetryPayload | null,
): string {
  if (fallbackTranscript !== undefined) return fallbackTranscript;
  if (captionTel === null) return '';
  if (captionTel.source === 'meet_caption' && captionTel.speaker) {
    return `${captionTel.speaker}: ${captionTel.text}`;
  }
  return captionTel.text;
}

function formatLectureMenuStatus(lecture: Lecture): string {
  if (lecture.status === 'RECORDING') return 'Recording';
  if (lecture.status === 'PAUSED') return 'Paused';
  return formatLectureShortMeta(lecture);
}

function resolveRebuildButtonLabel(
  refiningKind: 'polish' | 'rebuild' | null,
  pendingChunks: number,
): string {
  if (refiningKind !== 'rebuild') return 'Rebuild from Audio';
  if (pendingChunks > 0) return `Rebuilding · ${pendingChunks} left`;
  return 'Rebuilding...';
}

function isRefiningLecture(
  refinementStatus: RefinementStatus | undefined,
  activeLecture: Lecture | null,
): boolean {
  if (!refinementStatus || refinementStatus.phase === 'idle') return false;
  if (refinementStatus.lectureId === null) return true;
  return activeLecture !== null && refinementStatus.lectureId === activeLecture.id;
}

function matchesLectureCaption(
  caption: CaptionTelemetryPayload | null,
  activeLecture: Lecture | null,
): boolean {
  if (caption === null) return false;
  if (activeLecture === null || !caption.lectureId) return true;
  return caption.lectureId === activeLecture.id;
}

function StudioVoiceMonitor({
  theme,
  activeLecture,
  audioStatus,
  playback,
  isMeetingSource,
  pendingCaptureSourceKind = null,
  refinementStatus,
  fallbackTranscript,
  showSessionUtility,
  sessionBtnRef,
  onToggleSessionMenu,
  onCollapse,
}: StudioVoiceMonitorProps) {
  const runtime = useOptionalHostRuntime();
  const [previewUntilMs, setPreviewUntilMs] = useState(0);
  const [captureTel, setCaptureTel] = useState<CaptureTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('capture') ?? null,
  );
  const [playbackTel, setPlaybackTel] = useState<PlaybackTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('playback') ?? null,
  );
  const [captionTel, setCaptionTel] = useState<CaptionTelemetryPayload | null>(() => {
    const latest = runtime?.getLatestTelemetry('caption') ?? null;
    return matchesLectureCaption(latest, activeLecture) ? latest : null;
  });

  useEffect(() => {
    if (!runtime) return;
    setCaptureTel(runtime.getLatestTelemetry('capture'));
    setPlaybackTel(runtime.getLatestTelemetry('playback'));
    const latestCaption = runtime.getLatestTelemetry('caption');
    setCaptionTel(matchesLectureCaption(latestCaption, activeLecture) ? latestCaption : null);
    const unsubCap = runtime.observeTelemetryKind('capture', (p) => setCaptureTel(p));
    const unsubPb = runtime.observeTelemetryKind('playback', (p) => setPlaybackTel(p));
    const unsubTxt = runtime.observeTelemetryKind('caption', (p) => {
      if (!matchesLectureCaption(p, activeLecture)) return;
      setCaptionTel(p);
    });
    return () => {
      unsubCap();
      unsubPb();
      unsubTxt();
    };
  }, [runtime, activeLecture?.id]);

  const { t } = useI18n();
  const isRecording = audioStatus.captureState === 'RECORDING' && !audioStatus.isSilenced;
  const isPaused = audioStatus.captureState === 'PAUSED' || audioStatus.isSilenced;
  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isAwaitingCaptureStart = !isCapturing && pendingCaptureSourceKind !== null;
  const isAwaitingScreenSelection =
    isAwaitingCaptureStart && pendingCaptureSourceKind === 'meeting';
  const isPlayingAudio =
    activeLecture !== null && playback.lectureId === activeLecture.id && playback.isPlaying;
  const visualizerActive = isRecording || isPlayingAudio;
  const isRefiningActive = isRefiningLecture(refinementStatus, activeLecture);

  const fallbackRms = 'rmsDb' in audioStatus ? audioStatus.rmsDb : -60;
  const fallbackElapsed = 'elapsedMs' in audioStatus ? audioStatus.elapsedMs : 0;
  const fallbackPosition = 'positionMs' in playback ? playback.positionMs : 0;
  const liveRms = captureTel?.rmsDb ?? fallbackRms;
  const liveElapsed = captureTel?.elapsedMs ?? fallbackElapsed;
  const livePosition =
    activeLecture !== null && playbackTel !== null && playbackTel.lectureId === activeLecture.id
      ? playbackTel.positionMs
      : fallbackPosition;

  const activeRms = resolveActiveRms(isRecording, liveRms, isPlayingAudio);
  const normalizedLevel = Math.min(1, Math.max(0.28, (activeRms + 60) / 50));
  const orbAudioLevel = visualizerActive ? normalizedLevel : 0;

  const statusLabel = resolveVoiceMonitorStatus({
    isRecording,
    isMeetingSource,
    isPaused,
    isAwaitingCaptureStart,
    isAwaitingScreenSelection,
    isRefiningActive,
    refinementLabel: refinementStatus?.label,
    isPlayingAudio,
    isCapturing,
    activeLectureStatus: activeLecture?.status ?? null,
  });

  const timerText = resolveVoiceMonitorTimer(
    isAwaitingCaptureStart,
    isCapturing,
    liveElapsed,
    activeLecture,
    playback.lectureId,
    livePosition,
  );

  const captionText = resolveVoiceMonitorCaption(fallbackTranscript, captionTel);

  const handlePreviewVoiceMonitor = () => {
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    setPreviewUntilMs(nowMs + 3200);
  };

  return (
    <>
      <div className="flex items-center gap-3">
        <FluidDropletOrb
          size="sm"
          theme={theme}
          active={visualizerActive}
          audioLevel={orbAudioLevel}
          showRipples={false}
          interactive
          onClick={handlePreviewVoiceMonitor}
        >
          <FluidSoundVisualizer
            active={visualizerActive}
            rmsDb={activeRms}
            theme={theme}
            variant="compact"
            previewUntilMs={previewUntilMs}
          />
        </FluidDropletOrb>

        <div className="flex min-w-0 flex-1 flex-col">
          <span
            className="truncate text-[13px] font-semibold leading-snug"
            style={{ color: 'var(--text-primary)' }}
          >
            {statusLabel}
          </span>
          <span
            className={
              isAwaitingCaptureStart
                ? 'mt-0.5 text-[11.5px] font-medium'
                : 'mt-0.5 font-mono text-[11.5px] font-medium tabular-nums'
            }
            style={{ color: isAwaitingCaptureStart ? 'var(--warning-text)' : 'var(--text-secondary)' }}
          >
            {timerText}
          </span>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {visualizerActive ? (
            <div aria-hidden="true" className="flex h-3.5 items-end gap-[2.5px]">
              {WAVE_BAR_RATIOS.map((ratio, idx) => (
                <span
                  key={ratio}
                  className="vn-wave-bar kl-eq-bar w-[2.5px] rounded-full"
                  data-paused="false"
                  style={{
                    height: `${Math.round(14 * ratio * normalizedLevel)}px`,
                    minHeight: '4px',
                    backgroundColor: 'var(--accent-text)',
                    animationDelay: `${idx * 120}ms`,
                  }}
                />
              ))}
            </div>
          ) : null}

          {showSessionUtility && activeLecture !== null ? (
            <CustomButton
              ref={sessionBtnRef}
              variant="icon"
              visualSize="xs"
              className="-mr-2 opacity-70 hover:opacity-100"
              aria-label={`Lecture options for ${activeLecture.title}`}
              onClick={onToggleSessionMenu}
            >
              <Icon name="more-horizontal" size={15} />
            </CustomButton>
          ) : null}
          {onCollapse ? (
            <CustomButton
              variant="icon"
              visualSize="xs"
              data-testid="studio-rail-collapse"
              className="opacity-70 hover:opacity-100"
              aria-label={t('desktopStudioRail.collapseToPill')}
              onClick={onCollapse}
            >
              <Icon name="chevron-right" size={15} />
            </CustomButton>
          ) : null}
        </div>
      </div>

      {isCapturing && captionText.trim().length > 0 ? (
        <p
          data-lecture-content="true"
          className="m-0 line-clamp-2 w-full rounded-lg px-2.5 py-1.5 text-[12.5px] leading-[1.45]"
          style={{
            backgroundColor: 'var(--bg-rail)',
            color: 'var(--text-secondary)',
          }}
        >
          {captionText.trim()}
        </p>
      ) : null}
    </>
  );
}

type DesktopAudioSourceParams = Readonly<{
  isCapturing: boolean;
  isAwaitingCaptureStart: boolean;
  activeCourse: Course | null;
  captureSources: readonly CaptureSourceOption[];
  selectedSourceId: string;
  onSelectSource?: (sourceId: string) => void;
  supportsMeetingAudio: boolean;
  captureMode: AudioCaptureMode;
  onChangeCaptureMode?: (mode: AudioCaptureMode) => void;
}>;

function renderDesktopAudioSourceControl({
  isCapturing,
  isAwaitingCaptureStart,
  activeCourse,
  captureSources,
  selectedSourceId,
  onSelectSource,
  supportsMeetingAudio,
  captureMode,
  onChangeCaptureMode,
}: DesktopAudioSourceParams): ReactNode {
  if (isCapturing || activeCourse === null) return null;

  if (captureSources.length > 1 && onSelectSource) {
    return (
      <SegmentedControl<string>
        ariaLabel="Audio source"
        disabled={isAwaitingCaptureStart}
        fullWidth
        size="sm"
        value={selectedSourceId}
        onChange={onSelectSource}
        options={captureSources.map((src) => ({
          value: src.id,
          label: src.kind === 'meeting' ? 'Meeting' : src.label,
          ariaLabel: src.label,
        }))}
      />
    );
  }

  if (supportsMeetingAudio && onChangeCaptureMode) {
    return (
      <SegmentedControl<'mic' | 'meeting'>
        ariaLabel="Audio source"
        disabled={isAwaitingCaptureStart}
        fullWidth
        size="sm"
        value={captureMode}
        onChange={onChangeCaptureMode}
        options={[
          { value: 'mic', label: 'Microphone', ariaLabel: 'Microphone' },
          { value: 'meeting', label: 'Meeting', ariaLabel: 'Online meeting' },
        ]}
      />
    );
  }

  return null;
}

type DesktopCaptureControlsParams = Readonly<{
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  audioStatus: CaptureProjection | AudioStatusPayload;
  captureBusy: boolean;
  isAwaitingCaptureStart: boolean;
  isAwaitingScreenSelection: boolean;
  showEmptyInspector: boolean;
  onStartLecture?: (courseId: string) => void;
  onPauseLecture?: (lectureId: string) => void;
  onResumeLecture?: (lectureId: string) => void;
  onRequestStopLecture?: (lectureId: string, requiresConfirm: boolean) => void;
}>;

function renderDesktopCaptureControls({
  activeCourse,
  activeLecture,
  audioStatus,
  captureBusy,
  isAwaitingCaptureStart,
  isAwaitingScreenSelection,
  showEmptyInspector,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
}: DesktopCaptureControlsParams): ReactNode {
  if (!onStartLecture || activeCourse === null) {
    if (!showEmptyInspector) return null;
    return (
      <p className="m-0 text-[12.5px] leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
        Ready to listen when you start a lecture.
      </p>
    );
  }

  const captureLectureId = audioStatus.lectureId;
  const isCapturing = audioStatus.captureState !== 'IDLE';

  if (
    audioStatus.captureState === 'RECORDING' &&
    captureLectureId !== null &&
    onPauseLecture &&
    onRequestStopLecture
  ) {
    return (
      <div className="flex items-center gap-3">
        <CustomButton
          variant="secondary"
          visualSize="md"
          className="flex-1 w-full"
          onClick={() => onPauseLecture(captureLectureId)}
        >
          <Icon name="pause" size={14} />
          <span>Pause</span>
        </CustomButton>
        <CustomButton
          variant="danger"
          visualSize="md"
          className="flex-1 w-full"
          onClick={() => onRequestStopLecture(captureLectureId, true)}
        >
          <Icon name="stop" size={14} />
          <span>End</span>
        </CustomButton>
      </div>
    );
  }

  if (
    audioStatus.captureState === 'PAUSED' &&
    captureLectureId !== null &&
    onResumeLecture &&
    onRequestStopLecture
  ) {
    return (
      <div className="flex items-center gap-3">
        <CustomButton
          variant="primary"
          visualSize="md"
          className="flex-1 w-full"
          disabled={captureBusy}
          onClick={() => onResumeLecture(captureLectureId)}
        >
          <Icon name="play" size={14} />
          <span>Resume</span>
        </CustomButton>
        <CustomButton
          variant="secondary"
          visualSize="md"
          className="flex-1 w-full"
          onClick={() => onRequestStopLecture(captureLectureId, false)}
        >
          <Icon name="stop" size={14} />
          <span>End</span>
        </CustomButton>
      </div>
    );
  }

  if (isAwaitingCaptureStart) {
    return (
      <CustomButton variant="secondary" visualSize="md" className="w-full" loading>
        <Icon name={isAwaitingScreenSelection ? 'monitor' : 'mic'} size={14} />
        <span>
          {isAwaitingScreenSelection
            ? 'Choose screen to start...'
            : 'Waiting for permission...'}
        </span>
      </CustomButton>
    );
  }

  if (!isCapturing && activeLecture !== null && onResumeLecture) {
    if (activeLecture.status === 'PAUSED') {
      return (
        <div className="flex flex-col gap-2">
          <CustomButton
            variant="primary"
            visualSize="md"
            className="w-full"
            disabled={captureBusy}
            onClick={() => onResumeLecture(activeLecture.id)}
          >
            <Icon name="play" size={14} />
            <span>Continue Recording</span>
          </CustomButton>
          {onRequestStopLecture ? (
            <div className="flex items-center gap-2">
              <CustomButton
                variant="secondary"
                visualSize="md"
                className="shrink-0"
                disabled={captureBusy}
                onClick={() => onRequestStopLecture(activeLecture.id, false)}
              >
                <Icon name="check" size={14} />
                <span>Finish</span>
              </CustomButton>
              <CustomButton
                variant="secondary"
                visualSize="md"
                className="flex-1 w-full"
                disabled={captureBusy}
                onClick={() => onStartLecture(activeCourse.id)}
              >
                <Icon name="plus" size={14} />
                <span>Start Lecture</span>
              </CustomButton>
            </div>
          ) : (
            <CustomButton
              variant="secondary"
              visualSize="md"
              className="w-full"
              disabled={captureBusy}
              onClick={() => onStartLecture(activeCourse.id)}
            >
              <Icon name="plus" size={14} />
              <span>Start Lecture</span>
            </CustomButton>
          )}
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-2">
        <CustomButton
          variant="primary"
          visualSize="md"
          className="w-full"
          disabled={captureBusy}
          onClick={() => onStartLecture(activeCourse.id)}
        >
          <Icon name="play" size={14} />
          <span>Start Lecture</span>
        </CustomButton>
        <CustomButton
          variant="secondary"
          visualSize="md"
          className="w-full"
          disabled={captureBusy}
          onClick={() => onResumeLecture(activeLecture.id)}
        >
          <Icon name="mic" size={14} />
          <span>Continue Recording</span>
        </CustomButton>
      </div>
    );
  }

  return (
    <CustomButton
      variant="primary"
      visualSize="md"
      className="w-full"
      disabled={captureBusy}
      aria-label={showEmptyInspector ? 'Start recording' : undefined}
      onClick={() => onStartLecture(activeCourse.id)}
    >
      <Icon name="play" size={14} />
      <span>Start Lecture</span>
    </CustomButton>
  );
}

type StudioSessionOptionsPopoverProps = Readonly<{
  open: boolean;
  anchorRef: RefObject<HTMLButtonElement | null>;
  activeLecture: Lecture;
  courseLectures: readonly Lecture[];
  audioStatus: CaptureProjection | AudioStatusPayload;
  isCapturing: boolean;
  activeBlockCount: number;
  isRefiningActive: boolean;
  refinementStatus?: RefinementStatus;
  refiningKind: 'polish' | 'rebuild' | null;
  studioPreferences: StudioPreferences;
  onClose: () => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  onSelectLecture?: (lectureId: string) => void;
  onDeleteLecture?: (lecture: Lecture) => void;
  onSetRefiningKind: (kind: 'polish' | 'rebuild' | null) => void;
}>;

function renderSessionPreferencesSection(
  studioPreferences: StudioPreferences,
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void,
): ReactNode {
  if (!onSaveStudioPreferences) return null;
  return (
    <div className="flex flex-col gap-2 pb-1">
      <CustomSelect
        id="studio-note-style"
        label="Note style"
        value={studioPreferences.summaryStyle}
        options={NOTE_STYLE_OPTIONS}
        onChange={(val) => {
          onSaveStudioPreferences({
            ...studioPreferences,
            summaryStyle: val as NoteSummaryStyle,
          });
        }}
      />
      {studioPreferences.summaryStyle === 'custom' ? (
        <CustomTextarea
          id="studio-custom-instructions"
          label="Your instructions"
          rows={2}
          className="min-h-[68px] text-[13px]"
          placeholder="Write how you want notes summarized in plain words..."
          value={studioPreferences.customSummaryPrompt}
          onChange={(e) =>
            onSaveStudioPreferences({
              ...studioPreferences,
              customSummaryPrompt: e.target.value,
            })
          }
        />
      ) : null}
    </div>
  );
}

function renderSessionRefinementSection(params: Readonly<{
  activeLectureId: string;
  isCapturing: boolean;
  activeBlockCount: number;
  refiningKind: 'polish' | 'rebuild' | null;
  refiningBlocked: boolean;
  pendingChunks: number;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  onSetRefiningKind: (kind: 'polish' | 'rebuild' | null) => void;
}>): ReactNode {
  const {
    activeLectureId,
    isCapturing,
    activeBlockCount,
    refiningKind,
    refiningBlocked,
    pendingChunks,
    onPolishLecture,
    onRebuildFromAudio,
    onSetRefiningKind,
  } = params;
  if (isCapturing || (!onPolishLecture && !onRebuildFromAudio)) return null;
  const polishLabel = refiningKind === 'polish' ? 'Polishing notes...' : 'Polish Notes';

  return (
    <div className="flex w-full items-center gap-2 pb-1">
      {onPolishLecture ? (
        <CustomButton
          variant="secondary"
          visualSize="sm"
          className="flex-1"
          loading={refiningKind === 'polish'}
          disabled={refiningBlocked || activeBlockCount === 0}
          onClick={() => {
            onSetRefiningKind('polish');
            void onPolishLecture(activeLectureId)
              .catch(() => undefined)
              .finally(() => {
                onSetRefiningKind(null);
              });
          }}
        >
          {polishLabel}
        </CustomButton>
      ) : null}

      {onRebuildFromAudio ? (
        <CustomButton
          variant="secondary"
          visualSize="sm"
          className="flex-1"
          loading={refiningKind === 'rebuild'}
          disabled={refiningBlocked}
          onClick={() => {
            onSetRefiningKind('rebuild');
            void onRebuildFromAudio(activeLectureId)
              .catch(() => undefined)
              .finally(() => {
                onSetRefiningKind(null);
              });
          }}
        >
          {resolveRebuildButtonLabel(refiningKind, pendingChunks)}
        </CustomButton>
      ) : null}
    </div>
  );
}

function renderSessionLecturesSection(params: Readonly<{
  activeLectureId: string;
  courseLectures: readonly Lecture[];
  showDivider: boolean;
  onClose: () => void;
  onSelectLecture?: (lectureId: string) => void;
}>): ReactNode {
  const { activeLectureId, courseLectures, showDivider, onClose, onSelectLecture } = params;
  if (courseLectures.length <= 1) return null;

  return (
    <>
      {showDivider ? (
        <div className="my-0.5 h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />
      ) : null}
      <div className="kl-scroll-subtle flex max-h-[180px] flex-col gap-0.5 overflow-y-auto">
        {courseLectures.map((lecture) => {
          const selected = lecture.id === activeLectureId;
          return (
            <button
              key={lecture.id}
              type="button"
              data-lecture-id={lecture.id}
              onClick={() => {
                onClose();
                onSelectLecture?.(lecture.id);
              }}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
              style={{
                backgroundColor: selected ? 'var(--accent-soft)' : 'transparent',
              }}
            >
              <span
                className="min-w-0 flex-1 truncate text-[13px] font-medium"
                style={{ color: selected ? 'var(--accent-text)' : 'var(--text-primary)' }}
              >
                {lecture.title}
              </span>
              <span
                className="shrink-0 font-mono text-[11px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {formatLectureMenuStatus(lecture)}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function renderSessionDeleteSection(params: Readonly<{
  activeLecture: Lecture;
  deleteLabel: string;
  deleteHint: string;
  onClose: () => void;
  onDeleteLecture?: (lecture: Lecture) => void;
}>): ReactNode {
  const { activeLecture, deleteLabel, deleteHint, onClose, onDeleteLecture } = params;
  if (!onDeleteLecture) return null;

  return (
    <>
      <div className="my-1 h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />
      <CustomButton
        variant="ghost"
        className="w-full justify-start"
        disabled={activeLecture.status !== 'COMPLETED'}
        style={{ color: 'var(--danger-text)' }}
        onClick={() => {
          onClose();
          onDeleteLecture(activeLecture);
        }}
      >
        <Icon name="trash" size={16} />
        <span>{deleteLabel}</span>
      </CustomButton>
      {activeLecture.status !== 'COMPLETED' ? (
        <span className="px-3 pb-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          {deleteHint}
        </span>
      ) : null}
    </>
  );
}

function StudioSessionOptionsPopover({
  open,
  anchorRef,
  activeLecture,
  courseLectures,
  audioStatus,
  isCapturing,
  activeBlockCount,
  isRefiningActive,
  refinementStatus,
  refiningKind,
  studioPreferences,
  onClose,
  onSaveStudioPreferences,
  onPolishLecture,
  onRebuildFromAudio,
  onSelectLecture,
  onDeleteLecture,
  onSetRefiningKind,
}: StudioSessionOptionsPopoverProps) {
  const { t } = useI18n();
  const showRefinementRow = !isCapturing && Boolean(onPolishLecture || onRebuildFromAudio);
  const refiningBlocked =
    refiningKind !== null || (isRefiningActive && refinementStatus?.phase !== 'completed');

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      ariaLabel="Lecture options"
      align="end"
      className="w-[300px]"
    >
      <div className="flex flex-col gap-1.5">
        {renderSessionPreferencesSection(studioPreferences, onSaveStudioPreferences)}
        {renderSessionRefinementSection({
          activeLectureId: activeLecture.id,
          isCapturing,
          activeBlockCount,
          refiningKind,
          refiningBlocked,
          pendingChunks: audioStatus.pendingChunks,
          onPolishLecture,
          onRebuildFromAudio,
          onSetRefiningKind,
        })}
        {renderSessionLecturesSection({
          activeLectureId: activeLecture.id,
          courseLectures,
          showDivider: Boolean(onSaveStudioPreferences) || showRefinementRow,
          onClose,
          onSelectLecture,
        })}
        {renderSessionDeleteSection({
          activeLecture,
          deleteLabel: t('sessionSidebar.delete'),
          deleteHint: t('sessionSidebar.stopRecordingBeforeDeleting'),
          onClose,
          onDeleteLecture,
        })}
      </div>
    </Popover>
  );
}

function renderOutlineTabPanel(
  outlineItems: readonly OutlineItem[],
  highlightedBlockId: string | null,
  onSelectHeading: (blockId: string) => void,
): ReactNode {
  if (outlineItems.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center">
        <span
          aria-hidden="true"
          className="inline-flex size-9 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="list" size={16} />
        </span>
        <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
          No sections yet
        </p>
        <p
          className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
          style={{ color: 'var(--text-secondary)' }}
        >
          Headings and timestamped topics will appear here as you record or write.
        </p>
      </div>
    );
  }

  return (
    <nav aria-label="Section outline" className="flex flex-col gap-0.5">
      {outlineItems.map((item) => {
        const isHighlighted = highlightedBlockId === item.id;
        const indentClass = OUTLINE_INDENT_CLASS[item.level];
        return (
          <button
            key={item.id}
            type="button"
            data-active={isHighlighted ? 'true' : undefined}
            onClick={() => onSelectHeading(item.id)}
            className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-[7px] py-2 pr-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)] ${indentClass}`}
            style={{
              backgroundColor: isHighlighted ? 'var(--accent-soft)' : 'transparent',
            }}
          >
            <span
              data-lecture-content="true"
              className={`min-w-0 flex-1 line-clamp-2 text-[12.5px] leading-[1.4] ${
                isHighlighted || item.level === 1 ? 'font-medium' : 'font-normal'
              }`}
              style={{
                color: isHighlighted ? 'var(--accent-text)' : 'var(--text-primary)',
              }}
            >
              {item.title}
            </span>
            <span
              className="shrink-0 font-mono text-[11px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {formatTimestampMs(item.audioStartMs)}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function renderAskTabPanel(params: Readonly<{
  activeLecture: Lecture | null;
  hasQaPanel: boolean;
  isCapturing: boolean;
  qaTurns: readonly QaTurn[];
  onAskQuestion?: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onUndoQaEdit?: (lectureId: string, actionId: string) => boolean;
  onClearQa?: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
  studyRecapEnabled?: boolean;
  onBuildStudyRecap?: (lectureId: string) => Promise<QaTurn[]>;
  studyRecapBuilding?: boolean;
  queuedQuestion: { id: number; text: string } | null;
  onQueuedQuestionConsumed?: () => void;
  blocks: readonly NoteBlock[];
  askWaitingTitle: string;
  askWaitingDescription: string;
}>): ReactNode {
  const {
    activeLecture,
    hasQaPanel,
    isCapturing,
    qaTurns,
    onAskQuestion,
    onUndoQaEdit,
    onClearQa,
    onSelectCitation,
    studyRecapEnabled,
    onBuildStudyRecap,
    studyRecapBuilding,
    queuedQuestion,
    onQueuedQuestionConsumed,
    blocks,
    askWaitingTitle,
    askWaitingDescription,
  } = params;

  if (activeLecture !== null && hasQaPanel && onAskQuestion && onClearQa) {
    return (
      <LectureAssistantPanel
        lectureId={activeLecture.id}
        isCapturing={isCapturing}
        turns={qaTurns}
        onAskQuestion={onAskQuestion}
        onUndoEdit={onUndoQaEdit}
        onClearChat={onClearQa}
        onSelectCitation={onSelectCitation}
        studyRecapEnabled={studyRecapEnabled}
        onBuildStudyRecap={onBuildStudyRecap}
        studyRecapBuilding={studyRecapBuilding}
        queuedQuestion={queuedQuestion}
        onQueuedQuestionConsumed={onQueuedQuestionConsumed}
        lecture={activeLecture}
        blocks={blocks}
      />
    );
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center">
      <span
        aria-hidden="true"
        className="inline-flex size-9 items-center justify-center rounded-full"
        style={{
          backgroundColor: 'var(--bg-subtle)',
          color: 'var(--text-secondary)',
        }}
      >
        <Icon name="sparkles" size={16} />
      </span>
      <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
        {askWaitingTitle}
      </p>
      <p
        className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {askWaitingDescription}
      </p>
    </div>
  );
}

export function DesktopStudioRail({
  theme,
  activeLecture,
  activeCourse = null,
  courseLectures = [],
  blocks,
  audioStatus,
  playback,
  liveTranscript,
  highlightedBlockId,
  emptyMode = false,
  captureBusy = false,
  queuedQuestion = null,
  onQueuedQuestionConsumed,
  externalTab = null,
  onExternalTabConsumed,
  supportsMeetingAudio = false,
  captureMode = 'mic',
  onChangeCaptureMode,
  captureSources = [],
  activeSourceId,
  onSelectSource,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onSelectHeading,
  onSelectLecture,
  onDeleteLecture,
  onPolishLecture,
  onRebuildFromAudio,
  isMeetingSource = false,
  pendingCaptureSourceKind = null,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  onSaveStudioPreferences,
  refinementStatus,
  qaTurns = [],
  onAskQuestion,
  onUndoQaEdit,
  onClearQa,
  onSelectCitation,
  studyRecapEnabled = false,
  onBuildStudyRecap,
  studyRecapBuilding = false,
  onCollapse,
  fluid = false,
}: DesktopStudioRailProps) {
  const { t } = useI18n();
  const [refiningKind, setRefiningKind] = useState<'polish' | 'rebuild' | null>(null);
  const [studioTab, setStudioTab] = useState<StudioInspectorView>('outline');
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const sessionBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!externalTab) return;
    setStudioTab(externalTab);
    onExternalTabConsumed?.();
  }, [externalTab, onExternalTabConsumed]);

  useEffect(() => {
    if (queuedQuestion) {
      setStudioTab('ask');
    }
  }, [queuedQuestion]);

  const { ids: privateIds } = usePrivateNotes(activeLecture?.id, blocks);
  if (activeLecture === null && !emptyMode) return null;

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isAwaitingCaptureStart = !isCapturing && pendingCaptureSourceKind !== null;
  const isAwaitingScreenSelection =
    isAwaitingCaptureStart && pendingCaptureSourceKind === 'meeting';
  const isRefiningActive = isRefiningLecture(refinementStatus, activeLecture);
  const outlineItems = extractCleanOutlineItems(blocks.filter(({ id }) => !privateIds.has(id)));
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = activeLecture !== null && Boolean(onAskQuestion && onClearQa);
  const showEmptyInspector = emptyMode && activeLecture === null;
  const selectedSourceId = activeSourceId ?? captureSources[0]?.id ?? 'mic_default';
  const resolvedIsMeetingSource = isMeetingSource || captureMode === 'meeting';
  const showSessionUtility =
    activeLecture !== null &&
    (Boolean(onSaveStudioPreferences) ||
      Boolean(onPolishLecture) ||
      Boolean(onRebuildFromAudio) ||
      Boolean(onDeleteLecture));

  return (
    <aside
      aria-label={t('desktopStudioRail.lectureOverview')}
      data-inspector-mode={studioTab}
      data-fluid={fluid ? 'true' : undefined}
      className={
        fluid
          ? 'flex h-full w-full min-w-0 flex-col gap-3 overflow-y-auto p-3 pb-[max(12px,env(safe-area-inset-bottom))]'
          : 'kl-scroll-subtle flex h-full w-[328px] shrink-0 flex-col gap-3 overflow-y-auto p-4 xl:w-[356px]'
      }
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderLeft: fluid ? undefined : '1px solid var(--border-hairline)',
      }}
    >
      {/* Card 1: Unified Recording & Audio Source Card */}
      <section aria-label={t('desktopStudioRail.voiceRecording')} className="kl-inspector-card flex shrink-0 flex-col gap-3 p-3.5">
        <StudioVoiceMonitor
          theme={theme}
          activeLecture={activeLecture}
          audioStatus={audioStatus}
          playback={playback}
          isMeetingSource={resolvedIsMeetingSource}
          pendingCaptureSourceKind={pendingCaptureSourceKind}
          refinementStatus={refinementStatus}
          fallbackTranscript={liveTranscript}
          showSessionUtility={showSessionUtility}
          sessionBtnRef={sessionBtnRef}
          onToggleSessionMenu={() => setSessionMenuOpen((prev) => !prev)}
          onCollapse={onCollapse}
        />

        {isAwaitingScreenSelection ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg px-2.5 py-2 text-[12px] leading-[1.45]"
            style={{
              backgroundColor: 'var(--warning-bg)',
              color: 'var(--warning-text)',
              borderLeft: '2.5px solid var(--warning-border)',
            }}
          >
            <Icon name="monitor" size={14} className="mt-0.5 shrink-0" />
            <span>
              Choose a meeting tab or screen with audio enabled in the browser prompt to begin.
            </span>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          {renderDesktopAudioSourceControl({
            isCapturing,
            isAwaitingCaptureStart,
            activeCourse,
            captureSources,
            selectedSourceId,
            onSelectSource,
            supportsMeetingAudio,
            captureMode,
            onChangeCaptureMode,
          })}

          {renderDesktopCaptureControls({
            activeCourse,
            activeLecture,
            audioStatus,
            captureBusy,
            isAwaitingCaptureStart,
            isAwaitingScreenSelection,
            showEmptyInspector,
            onStartLecture,
            onPauseLecture,
            onResumeLecture,
            onRequestStopLecture,
          })}
        </div>
      </section>

      {/* Card 2: Unified Growing 2-Tab Outline / Ask AI Card */}
      <section
        aria-label={t('desktopStudioRail.outlineAndAiAssistant')}
        className="kl-inspector-card flex min-h-[260px] flex-1 flex-col p-3.5"
      >
        <SegmentedControl<StudioInspectorView>
          ariaLabel={t('desktopStudioRail.studioView')}
          fullWidth
          size="sm"
          value={studioTab}
          onChange={setStudioTab}
          className="mb-3 shrink-0"
          options={[
            {
              value: 'outline',
              label: t('desktopStudioRail.outline'),
              ariaLabel: t('desktopStudioRail.outline'),
              badge: outlineItems.length,
            },
            {
              value: 'ask',
              label: t('desktopStudioRail.askAi'),
              ariaLabel: t('desktopStudioRail.ask'),
            },
          ]}
        />

        {studioTab === 'outline' ? (
          <div
            id="inspector-panel-outline"
            role="tabpanel"
            aria-labelledby="inspector-tab-outline"
            className="kl-scroll-subtle flex min-h-0 flex-1 flex-col overflow-y-auto"
          >
            {renderOutlineTabPanel(outlineItems, highlightedBlockId, onSelectHeading)}
          </div>
        ) : (
          <div
            id="inspector-panel-ask"
            role="tabpanel"
            aria-labelledby="inspector-tab-ask"
            className="flex min-h-0 flex-1 flex-col"
          >
            {renderAskTabPanel({
              activeLecture,
              hasQaPanel,
              isCapturing,
              qaTurns,
              onAskQuestion,
              onUndoQaEdit,
              onClearQa,
              onSelectCitation,
              studyRecapEnabled,
              onBuildStudyRecap,
              studyRecapBuilding,
              queuedQuestion,
              onQueuedQuestionConsumed,
              blocks,
              askWaitingTitle: t('desktopStudioRail.askAiIsWaiting'),
              askWaitingDescription: t('desktopStudioRail.recordALectureOr'),
            })}
          </div>
        )}
      </section>

      {activeLecture !== null ? (
        <StudioSessionOptionsPopover
          open={sessionMenuOpen && showSessionUtility}
          anchorRef={sessionBtnRef}
          activeLecture={activeLecture}
          courseLectures={courseLectures}
          audioStatus={audioStatus}
          isCapturing={isCapturing}
          activeBlockCount={activeBlockCount}
          isRefiningActive={isRefiningActive}
          refinementStatus={refinementStatus}
          refiningKind={refiningKind}
          studioPreferences={studioPreferences}
          onClose={() => setSessionMenuOpen(false)}
          onSaveStudioPreferences={onSaveStudioPreferences}
          onPolishLecture={onPolishLecture}
          onRebuildFromAudio={onRebuildFromAudio}
          onSelectLecture={onSelectLecture}
          onDeleteLecture={onDeleteLecture}
          onSetRefiningKind={setRefiningKind}
        />
      ) : null}
    </aside>
  );
}
