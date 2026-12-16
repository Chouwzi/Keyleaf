import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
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
import { formatTimestampMs, type EditorMode } from '../living-editor';
import { useI18n, type TranslationKey } from '../i18n';
import type { NoteLanguage } from '../shared/noteLanguage';
import { collectTaskLines } from '../shared/taskMarkdown';
import {
  CustomButton,
  CustomSelect,
  CustomTextarea,
  FluidDropletOrb,
  Icon,
  Popover,
  SegmentedControl,
  Tooltip,
} from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { NoteLanguageSelector } from './NoteLanguageSelector';
import { RecordingNotice, usePrivateNotes } from './NotePrivacyControls';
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

export { extractCleanOutlineItems, type OutlineItem };

export type StudioInspectorView = 'outline' | 'tasks' | 'ask';

export type DesktopStudioRailProps = Readonly<{
  theme: AppTheme;
  activeLecture: Lecture | null;
  activeCourse?: Course | null;
  courseLectures?: readonly Lecture[];
  blocks: readonly NoteBlock[];
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  liveTranscript?: string;
  showInlineCaption?: boolean;
  showRecordingNotice?: boolean;
  taskOverviewSlot?: ReactNode;
  renderSlidesTool?: (opts: {
    expanded: boolean;
    onExpandedChange: (open: boolean) => void;
  }) => ReactNode;
  renderPrivacyTool?: (opts: {
    expanded: boolean;
    onExpandedChange: (open: boolean) => void;
  }) => ReactNode;
  externalToolPanel?: 'slides' | 'privacy' | null;
  onExternalToolPanelConsumed?: () => void;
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
  meetingTabAudioFallback?: Readonly<{
    hint: string;
    onRecordWithMicrophone: () => void;
    onContinueWithMicrophone?: (lectureId: string) => void;
  }> | null;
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
  editorMode?: EditorMode;
  canEditNotes?: boolean;
  onToggleEditMode?: () => void;
  canPlayAudio?: boolean;
  isPlayingAudio?: boolean;
  onTogglePlayAudio?: (lectureId: string) => void;
  isStarred?: boolean;
  onToggleStarred?: (lectureId: string) => void;
  noteLanguage?: NoteLanguage;
  onChangeNoteLanguage?: (language: NoteLanguage) => void;
  quickMarkSlot?: ReactNode;
  scrollContainerRef?: RefObject<HTMLElement | null>;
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
  showInlineCaption?: boolean;
  showSessionUtility: boolean;
  sessionMenuOpen: boolean;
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

type TranslateFn = (key: TranslationKey) => string;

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
  t: TranslateFn;
}>): string {
  const { t } = params;
  if (params.isRecording) {
    return params.isMeetingSource
      ? t('desktopStudioRail.listeningToMeeting')
      : t('desktopStudioRail.listeningLive');
  }
  if (params.isPaused) return t('desktopStudioRail.recordingPaused');
  if (params.isAwaitingScreenSelection) return t('desktopStudioRail.waitingForScreen');
  if (params.isAwaitingCaptureStart) return t('desktopStudioRail.waitingForMic');
  if (params.isRefiningActive && params.refinementLabel) return params.refinementLabel;
  if (params.isPlayingAudio) return t('desktopStudioRail.playingAudio');
  if (!params.isCapturing && params.activeLectureStatus === 'PAUSED') {
    return t('desktopStudioRail.recordingPaused');
  }
  return t('desktopStudioRail.voiceMonitorReady');
}

function resolveVoiceMonitorTimer(
  isAwaitingCaptureStart: boolean,
  isCapturing: boolean,
  liveElapsed: number,
  activeLecture: Lecture | null,
  playbackLectureId: string | null,
  livePosition: number,
  notRecordingYetLabel: string,
): string {
  if (isAwaitingCaptureStart) return notRecordingYetLabel;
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
  showInlineCaption = false,
  showSessionUtility,
  sessionMenuOpen,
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
    t,
  });

  const timerText = resolveVoiceMonitorTimer(
    isAwaitingCaptureStart,
    isCapturing,
    liveElapsed,
    activeLecture,
    playback.lectureId,
    livePosition,
    t('desktopStudioRail.notRecordingYet'),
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
            <Tooltip
              content={t('desktopStudioRail.lectureOptionsTooltip')}
              placement="bottom"
              disabled={sessionMenuOpen}
            >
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
            </Tooltip>
          ) : null}
          {onCollapse ? (
            <Tooltip content={t('desktopStudioRail.collapseToPill')} placement="bottom">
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
            </Tooltip>
          ) : null}
        </div>
      </div>

      {showInlineCaption && isCapturing && captionText.trim().length > 0 ? (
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
  t: TranslateFn;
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
  t,
}: DesktopAudioSourceParams): ReactNode {
  if (isCapturing || activeCourse === null) return null;

  if (captureSources.length > 1 && onSelectSource) {
    return (
      <SegmentedControl<string>
        ariaLabel={t('desktopStudioRail.audioSource')}
        disabled={isAwaitingCaptureStart}
        fullWidth
        size="sm"
        value={selectedSourceId}
        onChange={onSelectSource}
        options={captureSources.map((src) => ({
          value: src.id,
          label:
            src.kind === 'meeting'
              ? t('desktopStudioRail.meeting')
              : src.kind === 'mic' && src.label === 'Microphone'
                ? t('desktopStudioRail.microphone')
                : src.label,
          ariaLabel:
            src.kind === 'meeting' && src.label === 'Online meeting'
              ? t('desktopStudioRail.onlineMeeting')
              : src.kind === 'mic' && src.label === 'Microphone'
                ? t('desktopStudioRail.microphone')
                : src.label,
        }))}
      />
    );
  }

  if (supportsMeetingAudio && onChangeCaptureMode) {
    return (
      <SegmentedControl<'mic' | 'meeting'>
        ariaLabel={t('desktopStudioRail.audioSource')}
        disabled={isAwaitingCaptureStart}
        fullWidth
        size="sm"
        value={captureMode}
        onChange={onChangeCaptureMode}
        options={[
          { value: 'mic', label: t('desktopStudioRail.microphone'), ariaLabel: t('desktopStudioRail.microphone') },
          { value: 'meeting', label: t('desktopStudioRail.meeting'), ariaLabel: t('desktopStudioRail.onlineMeeting') },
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
  meetingTabAudioFallback?: Readonly<{
    hint: string;
    onRecordWithMicrophone: () => void;
    onContinueWithMicrophone?: (lectureId: string) => void;
  }> | null;
  resolvedIsMeetingSource?: boolean;
  onStartLecture?: (courseId: string) => void;
  onPauseLecture?: (lectureId: string) => void;
  onResumeLecture?: (lectureId: string) => void;
  onRequestStopLecture?: (lectureId: string, requiresConfirm: boolean) => void;
  t: TranslateFn;
}>;

function renderDesktopCaptureControls({
  activeCourse,
  activeLecture,
  audioStatus,
  captureBusy,
  isAwaitingCaptureStart,
  isAwaitingScreenSelection,
  showEmptyInspector,
  meetingTabAudioFallback = null,
  resolvedIsMeetingSource = false,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  t,
}: DesktopCaptureControlsParams): ReactNode {
  if (!onStartLecture || activeCourse === null) {
    if (!showEmptyInspector) return null;
    return (
      <p className="m-0 text-[12.5px] leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
        {t('desktopStudioRail.readyToListen')}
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
          <span>{t('desktopStudioRail.pause')}</span>
        </CustomButton>
        <CustomButton
          variant="danger"
          visualSize="md"
          className="flex-1 w-full"
          onClick={() => onRequestStopLecture(captureLectureId, true)}
        >
          <Icon name="stop" size={14} />
          <span>{t('desktopStudioRail.end')}</span>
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
          <span>{t('desktopStudioRail.resume')}</span>
        </CustomButton>
        <CustomButton
          variant="secondary"
          visualSize="md"
          className="flex-1 w-full"
          onClick={() => onRequestStopLecture(captureLectureId, false)}
        >
          <Icon name="stop" size={14} />
          <span>{t('desktopStudioRail.end')}</span>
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
            ? t('desktopStudioRail.chooseScreen')
            : t('desktopStudioRail.waitingPermission')}
        </span>
      </CustomButton>
    );
  }

  if (!isCapturing && resolvedIsMeetingSource && meetingTabAudioFallback) {
    return (
      <div className="flex flex-col gap-2">
        <CustomButton
          variant="primary"
          visualSize="md"
          className="w-full"
          disabled={captureBusy}
          onClick={meetingTabAudioFallback.onRecordWithMicrophone}
        >
          <Icon name="mic" size={14} />
          <span>{t('desktopStudioRail.recordWithMic')}</span>
        </CustomButton>
        {activeLecture !== null && meetingTabAudioFallback.onContinueWithMicrophone ? (
          <CustomButton
            variant="secondary"
            visualSize="md"
            className="w-full"
            disabled={captureBusy}
            onClick={() => meetingTabAudioFallback.onContinueWithMicrophone!(activeLecture.id)}
          >
            <Icon name="play" size={14} />
            <span>{t('desktopStudioRail.continueWithMic')}</span>
          </CustomButton>
        ) : null}
      </div>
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
            <span>{t('desktopStudioRail.continueRecording')}</span>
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
                <span>{t('desktopStudioRail.finish')}</span>
              </CustomButton>
              <CustomButton
                variant="secondary"
                visualSize="md"
                className="flex-1 w-full"
                disabled={captureBusy}
                onClick={() => onStartLecture(activeCourse.id)}
              >
                <Icon name="plus" size={14} />
                <span>{t('desktopStudioRail.startLecture')}</span>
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
              <span>{t('desktopStudioRail.startLecture')}</span>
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
          <span>{t('desktopStudioRail.startLecture')}</span>
        </CustomButton>
        <CustomButton
          variant="secondary"
          visualSize="md"
          className="w-full"
          disabled={captureBusy}
          onClick={() => onResumeLecture(activeLecture.id)}
        >
          <Icon name="mic" size={14} />
          <span>{t('desktopStudioRail.continueRecording')}</span>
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
      <span>{t('desktopStudioRail.startLecture')}</span>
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
  isStarred?: boolean;
  noteLanguage?: NoteLanguage;
  onClose: () => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onChangeNoteLanguage?: (language: NoteLanguage) => void;
  onToggleStarred?: (lectureId: string) => void;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  onSelectLecture?: (lectureId: string) => void;
  onDeleteLecture?: (lecture: Lecture) => void;
  onSetRefiningKind: (kind: 'polish' | 'rebuild' | null) => void;
}>;

function renderSessionPreferencesSection(
  studioPreferences: StudioPreferences,
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void,
  noteLanguage?: NoteLanguage,
  onChangeNoteLanguage?: (language: NoteLanguage) => void,
  noteLanguageLabel?: string,
): ReactNode {
  if (!onSaveStudioPreferences && !(noteLanguage && onChangeNoteLanguage)) return null;
  return (
    <div className="flex flex-col gap-2 pb-1">
      {onSaveStudioPreferences ? (
        <>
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
              className="min-h-[68px] text-[16px] min-[960px]:text-[13px]"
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
        </>
      ) : null}
      {noteLanguage && onChangeNoteLanguage ? (
        <div className="flex flex-col gap-1">
          {noteLanguageLabel ? (
            <span
              className="text-[12px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              {noteLanguageLabel}
            </span>
          ) : null}
          <NoteLanguageSelector
            value={noteLanguage}
            onChange={onChangeNoteLanguage}
            compact
            showCaption={false}
            testIdPrefix="studio-rail-language"
          />
        </div>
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
  isStarred = false,
  noteLanguage,
  onClose,
  onSaveStudioPreferences,
  onChangeNoteLanguage,
  onToggleStarred,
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
        {onToggleStarred ? (
          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            data-testid="studio-rail-star-action"
            aria-pressed={isStarred}
            onClick={() => {
              onToggleStarred(activeLecture.id);
              onClose();
            }}
          >
            <Icon
              name="star"
              size={15}
              filled={isStarred}
              style={isStarred ? { color: 'var(--warning)' } : undefined}
            />
            <span>
              {isStarred ? t('desktopStudioRail.unstarLecture') : t('desktopStudioRail.starLecture')}
            </span>
          </CustomButton>
        ) : null}
        {renderSessionPreferencesSection(
          studioPreferences,
          onSaveStudioPreferences,
          noteLanguage,
          onChangeNoteLanguage,
          t('noteLanguage.label'),
        )}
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
          showDivider:
            Boolean(onToggleStarred) ||
            Boolean(onSaveStudioPreferences) ||
            Boolean(noteLanguage && onChangeNoteLanguage) ||
            showRefinementRow,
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
  jumpToTop?: Readonly<{
    visible: boolean;
    label: string;
    ariaLabel: string;
    onClick: () => void;
  }>,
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
    <div className="flex flex-col gap-0.5">
      {jumpToTop?.visible ? (
        <div className="mb-1 flex shrink-0 justify-end">
          <button
            type="button"
            data-testid="studio-outline-jump-top"
            aria-label={jumpToTop.ariaLabel}
            onClick={jumpToTop.onClick}
            className="kl-focus-ring -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          >
            <span
              className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <Icon name="arrow-up" size={11} />
              <span>{jumpToTop.label}</span>
            </span>
          </button>
        </div>
      ) : null}
      <nav aria-label="Section outline" className="flex flex-col gap-0.5">
        {outlineItems.map((item) => {
          const isHighlighted = highlightedBlockId === item.id;
          const indentClass = OUTLINE_INDENT_CLASS[item.level];
          return (
            <button
              key={item.id}
              type="button"
              data-outline-block-id={item.id}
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
    </div>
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

export const STUDIO_RAIL_WIDTH_STORAGE_KEY = 'keyleaf_studio_rail_width_v1';
const STUDIO_RAIL_MIN_WIDTH = 300;
const STUDIO_RAIL_MAX_WIDTH = 680;
const STUDIO_RAIL_DEFAULT_COMPACT_WIDTH = 328;
const STUDIO_RAIL_DEFAULT_WIDE_WIDTH = 356;

function resolveStudioRailDefaultWidth(viewportWidth: number): number {
  return viewportWidth >= 1280
    ? STUDIO_RAIL_DEFAULT_WIDE_WIDTH
    : STUDIO_RAIL_DEFAULT_COMPACT_WIDTH;
}

function resolveStudioRailMaxWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return STUDIO_RAIL_MAX_WIDTH;
  return Math.min(STUDIO_RAIL_MAX_WIDTH, Math.max(360, Math.floor(viewportWidth * 0.52)));
}

function clampStudioRailWidth(width: number, viewportWidth: number): number {
  const maxWidth = resolveStudioRailMaxWidth(viewportWidth);
  return Math.round(Math.min(maxWidth, Math.max(STUDIO_RAIL_MIN_WIDTH, width)));
}

function readStoredStudioRailWidth(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STUDIO_RAIL_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= STUDIO_RAIL_MIN_WIDTH ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredStudioRailWidth(width: number | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (width === null) {
      window.localStorage.removeItem(STUDIO_RAIL_WIDTH_STORAGE_KEY);
    } else {
      window.localStorage.setItem(STUDIO_RAIL_WIDTH_STORAGE_KEY, String(Math.round(width)));
    }
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function useStudioRailResize(enabled: boolean) {
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280,
  );
  const [customWidth, setCustomWidth] = useState<number | null>(readStoredStudioRailWidth);
  const [isResizing, setIsResizing] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    rafId: number | null;
    target: HTMLDivElement | null;
  } | null>(null);
  const resetAnimRafRef = useRef<number | null>(null);

  const defaultWidth = resolveStudioRailDefaultWidth(viewportWidth);
  const maxWidth = resolveStudioRailMaxWidth(viewportWidth);
  const width = clampStudioRailWidth(customWidth ?? defaultWidth, viewportWidth);

  const cancelResetAnim = useCallback(() => {
    if (resetAnimRafRef.current !== null) {
      cancelAnimationFrame(resetAnimRafRef.current);
      resetAnimRafRef.current = null;
    }
  }, []);

  const finishDrag = useCallback((pointerId?: number) => {
    const drag = dragRef.current;
    if (!drag) {
      setIsResizing(false);
      return;
    }
    if (pointerId !== undefined && drag.pointerId !== pointerId) return;
    if (drag.rafId !== null) {
      cancelAnimationFrame(drag.rafId);
    }
    const finalWidth = drag.latestWidth;
    const target = drag.target;
    const capturedId = drag.pointerId;
    dragRef.current = null;
    if (target?.hasPointerCapture?.(capturedId)) {
      try {
        target.releasePointerCapture(capturedId);
      } catch {
        // Ignore if pointer capture was already lost
      }
    }
    setCustomWidth(finalWidth);
    writeStoredStudioRailWidth(finalWidth);
    setIsResizing(false);
  }, []);

  useEffect(() => {
    if (!enabled) {
      cancelResetAnim();
      if (isResizing || dragRef.current !== null) {
        finishDrag();
      }
    }
  }, [cancelResetAnim, enabled, finishDrag, isResizing]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => setViewportWidth(window.innerWidth || 1280);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (isResizing && enabled) {
      document.documentElement.dataset.railResizing = 'true';
    } else {
      delete document.documentElement.dataset.railResizing;
    }
    return () => {
      delete document.documentElement.dataset.railResizing;
    };
  }, [enabled, isResizing]);

  useEffect(() => {
    if (!isResizing || typeof window === 'undefined') return;
    const handleWindowBlur = () => finishDrag();
    const handleGlobalPointerEnd = (event: PointerEvent) => finishDrag(event.pointerId);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('pointerup', handleGlobalPointerEnd);
    window.addEventListener('pointercancel', handleGlobalPointerEnd);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('pointerup', handleGlobalPointerEnd);
      window.removeEventListener('pointercancel', handleGlobalPointerEnd);
    };
  }, [finishDrag, isResizing]);

  useEffect(() => {
    return () => {
      cancelResetAnim();
      if (dragRef.current?.rafId != null) {
        cancelAnimationFrame(dragRef.current.rafId);
      }
    };
  }, [cancelResetAnim]);

  const animateWidthTo = useCallback(
    (targetWidth: number, clearStoredOnEnd = false) => {
      cancelResetAnim();
      const clampedTarget = clampStudioRailWidth(targetWidth, viewportWidth);
      if (prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
        if (clearStoredOnEnd) {
          setCustomWidth(null);
          writeStoredStudioRailWidth(null);
        } else {
          setCustomWidth(clampedTarget);
          writeStoredStudioRailWidth(clampedTarget);
        }
        return;
      }

      const startWidth = width;
      const delta = clampedTarget - startWidth;
      if (Math.abs(delta) < 1) {
        if (clearStoredOnEnd) {
          setCustomWidth(null);
          writeStoredStudioRailWidth(null);
        }
        return;
      }

      const durationMs = 180;
      const startTime = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const current = Math.round(startWidth + delta * eased);
        setCustomWidth(current);
        if (progress < 1) {
          resetAnimRafRef.current = requestAnimationFrame(step);
        } else {
          resetAnimRafRef.current = null;
          if (clearStoredOnEnd) {
            setCustomWidth(null);
            writeStoredStudioRailWidth(null);
          } else {
            writeStoredStudioRailWidth(clampedTarget);
          }
        }
      };
      resetAnimRafRef.current = requestAnimationFrame(step);
    },
    [cancelResetAnim, viewportWidth, width],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.preventDefault();
      cancelResetAnim();
      event.currentTarget.focus({ preventScroll: true });
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore synthetic or non-capturable pointer events
      }
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: width,
        latestWidth: width,
        rafId: null,
        target: event.currentTarget,
      };
      setIsResizing(true);
    },
    [cancelResetAnim, width],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const nextWidth = clampStudioRailWidth(
        drag.startWidth + (drag.startX - event.clientX),
        viewportWidth,
      );
      drag.latestWidth = nextWidth;
      if (drag.rafId === null) {
        drag.rafId = requestAnimationFrame(() => {
          const active = dragRef.current;
          if (!active) return;
          active.rafId = null;
          setCustomWidth(active.latestWidth);
        });
      }
    },
    [viewportWidth],
  );

  const endPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      finishDrag(event.pointerId);
    },
    [finishDrag],
  );

  const handleDoubleClick = useCallback(() => {
    animateWidthTo(defaultWidth, true);
  }, [animateWidthTo, defaultWidth]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 20;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        cancelResetAnim();
        const next = clampStudioRailWidth(width + step, viewportWidth);
        setCustomWidth(next);
        writeStoredStudioRailWidth(next);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        cancelResetAnim();
        const next = clampStudioRailWidth(width - step, viewportWidth);
        setCustomWidth(next);
        writeStoredStudioRailWidth(next);
      } else if (event.key === 'Home') {
        event.preventDefault();
        animateWidthTo(defaultWidth, true);
      } else if (event.key === 'End') {
        event.preventDefault();
        animateWidthTo(maxWidth, false);
      }
    },
    [animateWidthTo, cancelResetAnim, defaultWidth, maxWidth, viewportWidth, width],
  );

  return {
    width,
    minWidth: STUDIO_RAIL_MIN_WIDTH,
    maxWidth,
    isResizing,
    handlePointerDown,
    handlePointerMove,
    endPointerDrag,
    handleDoubleClick,
    handleKeyDown,
  };
}

function renderRailMeetingNotice(params: Readonly<{
  isAwaitingScreenSelection: boolean;
  showUnsupportedHint: boolean;
  unsupportedHint: string | null;
}>): ReactNode {
  if (params.isAwaitingScreenSelection) {
    return (
      <div
        role="status"
        className="flex items-start gap-2 rounded-[12px] px-3 py-2 text-[12px] leading-[1.45]"
        style={{
          backgroundColor: 'var(--warning-bg)',
          color: 'var(--warning-text)',
          border: '1px solid var(--warning-surface-border)',
        }}
      >
        <Icon name="monitor" size={16} className="mt-0.5 shrink-0" />
        <span>
          Choose a meeting tab or screen with audio enabled in the browser prompt to begin.
        </span>
      </div>
    );
  }
  if (params.showUnsupportedHint && params.unsupportedHint) {
    return (
      <div
        role="status"
        data-testid="studio-rail-meeting-unsupported"
        className="flex items-start gap-2 rounded-[12px] px-3 py-2 text-[12px] leading-[1.45]"
        style={{
          backgroundColor: 'var(--warning-bg)',
          color: 'var(--warning-text)',
          border: '1px solid var(--warning-surface-border)',
        }}
      >
        <Icon name="monitor" size={16} className="mt-0.5 shrink-0" />
        <span>{params.unsupportedHint}</span>
      </div>
    );
  }
  return null;
}

function resolveLectureScrollHost(container: HTMLElement | null): HTMLElement | null {
  if (!container) return null;
  if (container.classList.contains('vn-canvas-scroll')) return container;
  return container.querySelector<HTMLElement>('.vn-canvas-scroll') ?? container;
}

function useOutlineScrollSpy(params: Readonly<{
  scrollContainerRef?: RefObject<HTMLElement | null>;
  outlineItems: readonly OutlineItem[];
  lectureId: string | null;
  enabled: boolean;
}>): Readonly<{
  activeHeadingId: string | null;
  isScrolledDown: boolean;
  jumpToTop: () => void;
}> {
  const { scrollContainerRef, outlineItems, lectureId, enabled } = params;
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [isScrolledDown, setIsScrolledDown] = useState(false);

  const outlineKey = outlineItems.map((item) => item.id).join('|');

  useEffect(() => {
    if (!enabled || !scrollContainerRef) {
      setActiveHeadingId(null);
      setIsScrolledDown(false);
      return;
    }

    const scroller = resolveLectureScrollHost(scrollContainerRef.current);
    if (!scroller) return;

    const outlineIdSet = new Set(outlineItems.map((item) => item.id));
    let rafId: number | null = null;

    const compute = () => {
      rafId = null;
      setIsScrolledDown(scroller.scrollTop > 180);
      if (outlineIdSet.size === 0) {
        setActiveHeadingId(null);
        return;
      }
      const containerTop = scroller.getBoundingClientRect().top;
      const nodes = scroller.querySelectorAll<HTMLElement>('.vn-block[data-block-id]');
      let matched: string | null = null;
      for (const node of nodes) {
        const blockId = node.dataset.blockId;
        if (!blockId || !outlineIdSet.has(blockId)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top <= containerTop + 96) {
          matched = blockId;
        } else {
          break;
        }
      }
      setActiveHeadingId(matched);
    };

    const scheduleCompute = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(compute);
      } else {
        compute();
      }
    };

    compute();
    scroller.addEventListener('scroll', scheduleCompute, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', scheduleCompute);
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [enabled, lectureId, outlineKey, scrollContainerRef]);

  const jumpToTop = useCallback(() => {
    const scroller = resolveLectureScrollHost(scrollContainerRef?.current ?? null);
    if (!scroller) return;
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({
        top: 0,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    } else {
      scroller.scrollTop = 0;
    }
  }, [scrollContainerRef]);

  return { activeHeadingId, isScrolledDown, jumpToTop };
}

function renderRailQuickActions(params: Readonly<{
  activeLecture: Lecture | null;
  editorMode: EditorMode;
  canEditNotes: boolean;
  onToggleEditMode?: () => void;
  canPlayAudio: boolean;
  isPlayingAudio: boolean;
  onTogglePlayAudio?: (lectureId: string) => void;
  fluid: boolean;
  t: TranslateFn;
}>): ReactNode {
  const {
    activeLecture,
    editorMode,
    canEditNotes,
    onToggleEditMode,
    canPlayAudio,
    isPlayingAudio,
    onTogglePlayAudio,
    fluid,
    t,
  } = params;
  if (!activeLecture) return null;
  const showEdit = canEditNotes && Boolean(onToggleEditMode);
  const showPlay = canPlayAudio && Boolean(onTogglePlayAudio);
  if (!showEdit && !showPlay) return null;

  const isEditing = editorMode === 'edit';

  return (
    <div
      data-testid="studio-rail-quick-actions"
      className="flex shrink-0 items-center gap-2"
    >
      {showEdit && onToggleEditMode ? (
        <Tooltip
          content={t('desktopStudioRail.editShortcutTip')}
          placement="top"
          disabled={fluid}
          wrapperClassName="flex-1 min-w-0"
        >
          <CustomButton
            variant={isEditing ? 'primary' : 'secondary'}
            visualSize="sm"
            className="w-full"
            pillClassName="w-full justify-center"
            data-testid="studio-rail-edit-toggle"
            aria-label={
              isEditing
                ? t('desktopStudioRail.doneEditingAria')
                : t('desktopStudioRail.editNotesAria')
            }
            aria-pressed={isEditing}
            onClick={onToggleEditMode}
          >
            <Icon name={isEditing ? 'check' : 'pencil'} size={14} />
            <span className="truncate">
              {isEditing ? t('desktopStudioRail.doneEditing') : t('desktopStudioRail.editNotes')}
            </span>
          </CustomButton>
        </Tooltip>
      ) : null}

      {showPlay && onTogglePlayAudio ? (
        <CustomButton
          variant="secondary"
          visualSize="sm"
          className={showEdit ? 'shrink-0' : 'flex-1'}
          pillClassName={showEdit ? undefined : 'w-full justify-center'}
          data-testid="studio-rail-play-audio"
          aria-pressed={isPlayingAudio}
          onClick={() => onTogglePlayAudio(activeLecture.id)}
        >
          <Icon name={isPlayingAudio ? 'pause' : 'play'} size={14} />
          <span>
            {isPlayingAudio ? t('desktopStudioRail.pauseAudio') : t('desktopStudioRail.playAudio')}
          </span>
        </CustomButton>
      ) : null}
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
  showInlineCaption = false,
  showRecordingNotice = false,
  taskOverviewSlot,
  renderSlidesTool,
  renderPrivacyTool,
  externalToolPanel = null,
  onExternalToolPanelConsumed,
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
  meetingTabAudioFallback = null,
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
  editorMode = 'live',
  canEditNotes = false,
  onToggleEditMode,
  canPlayAudio = false,
  isPlayingAudio = false,
  onTogglePlayAudio,
  isStarred = false,
  onToggleStarred,
  noteLanguage,
  onChangeNoteLanguage,
  quickMarkSlot,
  scrollContainerRef,
}: DesktopStudioRailProps) {
  const { t } = useI18n();
  const [refiningKind, setRefiningKind] = useState<'polish' | 'rebuild' | null>(null);
  const [studioTab, setStudioTab] = useState<StudioInspectorView>('outline');
  const [activeToolPanel, setActiveToolPanel] = useState<'slides' | 'privacy' | null>(null);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const sessionBtnRef = useRef<HTMLButtonElement | null>(null);
  const outlinePanelRef = useRef<HTMLDivElement | null>(null);
  const outlineHoveredRef = useRef(false);
  const railVisible = activeLecture !== null || emptyMode;
  const railResize = useStudioRailResize(railVisible && !fluid);

  const prevLectureIdRef = useRef<string | null>(activeLecture?.id ?? null);
  useEffect(() => {
    const nextId = activeLecture?.id ?? null;
    const prevId = prevLectureIdRef.current;
    prevLectureIdRef.current = nextId;
    if (prevId !== null && prevId !== nextId) {
      setActiveToolPanel(null);
    }
  }, [activeLecture?.id]);

  useEffect(() => {
    if (!externalToolPanel) return;
    setActiveToolPanel(externalToolPanel);
    onExternalToolPanelConsumed?.();
  }, [externalToolPanel, onExternalToolPanelConsumed]);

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
  const outlineItems = extractCleanOutlineItems(blocks.filter(({ id }) => !privateIds.has(id)));
  const outlineScrollSpy = useOutlineScrollSpy({
    scrollContainerRef,
    outlineItems,
    lectureId: activeLecture?.id ?? null,
    enabled: railVisible && !fluid && activeLecture !== null,
  });
  const effectiveOutlineActiveId = highlightedBlockId ?? outlineScrollSpy.activeHeadingId;

  useEffect(() => {
    if (!effectiveOutlineActiveId || studioTab !== 'outline' || outlineHoveredRef.current) return;
    const panel = outlinePanelRef.current;
    if (!panel) return;
    const buttons = panel.querySelectorAll<HTMLElement>('button[data-outline-block-id]');
    let activeBtn: HTMLElement | null = null;
    for (const btn of buttons) {
      if (btn.dataset.outlineBlockId === effectiveOutlineActiveId) {
        activeBtn = btn;
        break;
      }
    }
    if (!activeBtn) return;
    const btnTop = activeBtn.offsetTop;
    const btnBottom = btnTop + activeBtn.offsetHeight;
    const viewTop = panel.scrollTop;
    const viewBottom = viewTop + panel.clientHeight;
    if (btnTop < viewTop + 8) {
      panel.scrollTop = Math.max(0, btnTop - 8);
    } else if (btnBottom > viewBottom - 8 && panel.clientHeight > 0) {
      panel.scrollTop = Math.max(0, btnBottom - panel.clientHeight + 8);
    }
  }, [effectiveOutlineActiveId, studioTab]);

  if (activeLecture === null && !emptyMode) return null;

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isAwaitingCaptureStart = !isCapturing && pendingCaptureSourceKind !== null;
  const isAwaitingScreenSelection =
    isAwaitingCaptureStart && pendingCaptureSourceKind === 'meeting';
  const isRefiningActive = isRefiningLecture(refinementStatus, activeLecture);
  const openTaskCount = blocks
    .filter((block) => block.status !== 'retracted' && !privateIds.has(block.id))
    .reduce(
      (count, block) =>
        count + collectTaskLines(block.contentMd, block.type).filter((task) => !task.done).length,
      0,
    );
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = activeLecture !== null && Boolean(onAskQuestion && onClearQa);
  const hasTasksTab = Boolean(taskOverviewSlot);
  const resolvedStudioTab: StudioInspectorView =
    studioTab === 'tasks' && !hasTasksTab ? 'outline' : studioTab;
  const inspectorOptions = [
    {
      value: 'outline' as const,
      label: t('desktopStudioRail.outline'),
      ariaLabel: t('desktopStudioRail.outline'),
      badge: outlineItems.length,
    },
    ...(hasTasksTab
      ? [
          {
            value: 'tasks' as const,
            label: t('desktopStudioRail.tasks'),
            ariaLabel: t('desktopStudioRail.tasks'),
            badge: openTaskCount > 0 ? openTaskCount : undefined,
          },
        ]
      : []),
    {
      value: 'ask' as const,
      label: t('desktopStudioRail.askAi'),
      ariaLabel: t('desktopStudioRail.ask'),
    },
  ];
  const showEmptyInspector = emptyMode && activeLecture === null;
  const selectedSourceId = activeSourceId ?? captureSources[0]?.id ?? 'mic_default';
  const resolvedIsMeetingSource = isMeetingSource || captureMode === 'meeting';
  const showSessionUtility =
    activeLecture !== null &&
    (Boolean(onToggleStarred) ||
      Boolean(onSaveStudioPreferences) ||
      Boolean(noteLanguage && onChangeNoteLanguage) ||
      Boolean(onPolishLecture) ||
      Boolean(onRebuildFromAudio) ||
      Boolean(onDeleteLecture));

  return (
    <aside
      aria-label={t('desktopStudioRail.lectureOverview')}
      data-inspector-mode={resolvedStudioTab}
      data-fluid={fluid ? 'true' : undefined}
      data-rail-resizing={!fluid && railResize.isResizing ? 'true' : undefined}
      className={fluid ? 'relative flex h-full w-full min-w-0' : 'relative flex h-full shrink-0'}
      style={{
        width: fluid ? undefined : `${railResize.width}px`,
        backgroundColor: 'var(--bg-rail)',
        borderLeft: fluid ? undefined : '1px solid var(--border-hairline)',
      }}
    >
      {!fluid ? (
        <Tooltip
          content="Drag to resize · Double-click to reset"
          placement="left"
          delayMs={260}
          disabled={railResize.isResizing}
          wrapperClassName="pointer-events-none absolute inset-y-0 left-0 z-[var(--z-chrome)] w-[10px]"
        >
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize lecture panel"
            aria-valuemin={railResize.minWidth}
            aria-valuemax={railResize.maxWidth}
            aria-valuenow={railResize.width}
            data-testid="studio-rail-resizer"
            data-resizing={railResize.isResizing ? 'true' : 'false'}
            onPointerDown={railResize.handlePointerDown}
            onPointerMove={railResize.handlePointerMove}
            onPointerUp={railResize.endPointerDrag}
            onPointerCancel={railResize.endPointerDrag}
            onLostPointerCapture={railResize.endPointerDrag}
            onDoubleClick={railResize.handleDoubleClick}
            onKeyDown={railResize.handleKeyDown}
            className="kl-rail-resizer pointer-events-auto"
          >
            <span aria-hidden="true" className="kl-rail-resizer-line" />
            <span aria-hidden="true" className="kl-rail-resizer-pill" />
            {railResize.isResizing ? (
              <span aria-hidden="true" className="kl-rail-width-badge">
                {railResize.width}px
              </span>
            ) : null}
          </div>
        </Tooltip>
      ) : null}

      <div
        className={
          fluid
            ? 'flex h-full w-full min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain p-3 pb-[max(12px,env(safe-area-inset-bottom))]'
            : 'kl-scroll-subtle flex h-full w-full min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain p-4'
        }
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
          showInlineCaption={showInlineCaption}
          showSessionUtility={showSessionUtility}
          sessionMenuOpen={sessionMenuOpen}
          sessionBtnRef={sessionBtnRef}
          onToggleSessionMenu={() => setSessionMenuOpen((prev) => !prev)}
          onCollapse={onCollapse}
        />

        {renderRailMeetingNotice({
          isAwaitingScreenSelection,
          showUnsupportedHint: resolvedIsMeetingSource && !isCapturing,
          unsupportedHint: meetingTabAudioFallback?.hint ?? null,
        })}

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
            t,
          })}

          {renderDesktopCaptureControls({
            activeCourse,
            activeLecture,
            audioStatus,
            captureBusy,
            isAwaitingCaptureStart,
            isAwaitingScreenSelection,
            showEmptyInspector,
            meetingTabAudioFallback,
            resolvedIsMeetingSource,
            onStartLecture,
            onPauseLecture,
            onResumeLecture,
            onRequestStopLecture,
            t,
          })}

          {showRecordingNotice ? (
            <div className="pt-0.5">
              <RecordingNotice className="w-full justify-center" />
            </div>
          ) : null}

          {!fluid && isCapturing && quickMarkSlot ? (
            <div data-testid="studio-rail-quick-mark" className="pt-0.5">
              {quickMarkSlot}
            </div>
          ) : null}
        </div>
      </section>

      {renderRailQuickActions({
        activeLecture,
        editorMode,
        canEditNotes,
        onToggleEditMode,
        canPlayAudio,
        isPlayingAudio,
        onTogglePlayAudio,
        fluid,
        t,
      })}

      {renderSlidesTool || renderPrivacyTool ? (
        <div
          data-testid="studio-document-tools"
          aria-label={t('desktopStudioRail.documentTools')}
          className={`relative grid shrink-0 gap-2 ${
            renderSlidesTool && renderPrivacyTool ? 'grid-cols-2' : 'grid-cols-1'
          }`}
        >
          {renderSlidesTool
            ? renderSlidesTool({
                expanded: activeToolPanel === 'slides',
                onExpandedChange: (open) => setActiveToolPanel(open ? 'slides' : null),
              })
            : null}
          {renderPrivacyTool
            ? renderPrivacyTool({
                expanded: activeToolPanel === 'privacy',
                onExpandedChange: (open) => setActiveToolPanel(open ? 'privacy' : null),
              })
            : null}
        </div>
      ) : null}

      {/* Card 2: Unified Growing Outline / Tasks / Ask AI Card */}
      <section
        aria-label={t('desktopStudioRail.outlineAndAiAssistant')}
        className="kl-inspector-card flex min-h-[260px] flex-1 flex-col p-3.5"
      >
        <SegmentedControl<StudioInspectorView>
          ariaLabel={t('desktopStudioRail.studioView')}
          fullWidth
          size="sm"
          value={resolvedStudioTab}
          onChange={setStudioTab}
          className="mb-3 shrink-0"
          options={inspectorOptions}
        />

        {resolvedStudioTab === 'outline' ? (
          <div
            ref={outlinePanelRef}
            id="inspector-panel-outline"
            role="region"
            aria-label={t('desktopStudioRail.sectionOutline')}
            onPointerEnter={() => {
              outlineHoveredRef.current = true;
            }}
            onPointerLeave={() => {
              outlineHoveredRef.current = false;
            }}
            className="kl-scroll-subtle flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
          >
            {renderOutlineTabPanel(
              outlineItems,
              effectiveOutlineActiveId,
              onSelectHeading,
              !fluid
                ? {
                    visible: outlineScrollSpy.isScrolledDown,
                    label: t('desktopStudioRail.jumpToTop'),
                    ariaLabel: t('desktopStudioRail.jumpToTopAria'),
                    onClick: outlineScrollSpy.jumpToTop,
                  }
                : undefined,
            )}
          </div>
        ) : resolvedStudioTab === 'tasks' && taskOverviewSlot ? (
          <div
            id="inspector-panel-tasks"
            role="region"
            aria-label={t('desktopStudioRail.openTasks')}
            className="flex min-h-0 flex-1 flex-col"
          >
            {taskOverviewSlot}
          </div>
        ) : (
          <div
            id="inspector-panel-ask"
            role="region"
            aria-label={t('desktopStudioRail.askAi')}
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
          isStarred={isStarred}
          noteLanguage={noteLanguage}
          onClose={() => setSessionMenuOpen(false)}
          onSaveStudioPreferences={onSaveStudioPreferences}
          onChangeNoteLanguage={onChangeNoteLanguage}
          onToggleStarred={onToggleStarred}
          onPolishLecture={onPolishLecture}
          onRebuildFromAudio={onRebuildFromAudio}
          onSelectLecture={onSelectLecture}
          onDeleteLecture={onDeleteLecture}
          onSetRefiningKind={setRefiningKind}
        />
      ) : null}
      </div>
    </aside>
  );
}
