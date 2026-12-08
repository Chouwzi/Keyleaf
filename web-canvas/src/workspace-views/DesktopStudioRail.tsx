import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type CaptionTelemetryPayload,
  type CaptureProjection,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type Course,
  type Lecture,
  type NoteBlock,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type PracticeHintRequest,
  type QaCitation,
  type QaTurn,
  type RefinementStatus,
  type StudyCard,
} from '../bridge-client';
import type { AudioCaptureMode } from '../bridge-client/transport';
import type { AudioStatusPayload, PlaybackProgress } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { decodeMarkdownText } from '../shared/markdownText';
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
import { StudyPanel } from './study/StudyPanel';
import { formatLectureShortMeta } from './TopCourseStrip';
import {
  DEFAULT_STUDIO_PREFERENCES,
  NOTE_STYLE_OPTIONS,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';

export interface OutlineItem {
  id: string;
  level: 1 | 2 | 3;
  title: string;
  audioStartMs: number;
}

export function extractCleanOutlineItems(blocks: readonly NoteBlock[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const block of blocks) {
    if (block.status === 'retracted') continue;
    if (block.type !== 'h1' && block.type !== 'h2' && block.type !== 'h3') continue;
    const rawTitle = block.contentMd
      .replace(/\$\$?([^$]+)\$\$?/g, '$1')
      .replace(/\\vec\{([^}]+)\}/g, '$1')
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/^[ \t]{0,3}#{1,6}(?=[ \t]|$)/gm, '')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ');
    const cleaned = decodeMarkdownText(rawTitle).trim();
    if (!cleaned) continue;
    items.push({
      id: block.id,
      level: block.type === 'h1' ? 1 : block.type === 'h2' ? 2 : 3,
      title: cleaned,
      audioStartMs: block.audioStartMs,
    });
  }
  return items;
}

export type StudioInspectorView = 'outline' | 'ask' | 'study';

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
  studioPreferences?: StudioPreferences;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  refinementStatus?: RefinementStatus;
  qaTurns?: readonly QaTurn[];
  onAskQuestion?: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onUndoQaEdit?: (lectureId: string, actionId: string) => boolean;
  onClearQa?: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  onRequestStudyCards?: (lectureId: string) => Promise<StudyCard[]>;
  onRequestPracticeHints?: (request: PracticeHintRequest) => Promise<string[]>;
}>;

function StudioVoiceMonitor({
  theme,
  activeLecture,
  audioStatus,
  playback,
  isMeetingSource,
  refinementStatus,
  fallbackTranscript,
  showSessionUtility,
  sessionBtnRef,
  onToggleSessionMenu,
}: {
  theme: AppTheme;
  activeLecture: Lecture | null;
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  isMeetingSource: boolean;
  refinementStatus?: RefinementStatus;
  fallbackTranscript?: string;
  showSessionUtility: boolean;
  sessionBtnRef: RefObject<HTMLButtonElement | null>;
  onToggleSessionMenu: () => void;
}) {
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
    if (!latest) return null;
    if (activeLecture && latest.lectureId && latest.lectureId !== activeLecture.id) return null;
    return latest;
  });

  useEffect(() => {
    if (!runtime) return;
    setCaptureTel(runtime.getLatestTelemetry('capture'));
    setPlaybackTel(runtime.getLatestTelemetry('playback'));
    const latestCaption = runtime.getLatestTelemetry('caption');
    if (
      latestCaption &&
      (!activeLecture || !latestCaption.lectureId || latestCaption.lectureId === activeLecture.id)
    ) {
      setCaptionTel(latestCaption);
    } else {
      setCaptionTel(null);
    }
    const unsubCap = runtime.observeTelemetryKind('capture', (p) => setCaptureTel(p));
    const unsubPb = runtime.observeTelemetryKind('playback', (p) => setPlaybackTel(p));
    const unsubTxt = runtime.observeTelemetryKind('caption', (p) => {
      if (activeLecture && p.lectureId && p.lectureId !== activeLecture.id) return;
      setCaptionTel(p);
    });
    return () => {
      unsubCap();
      unsubPb();
      unsubTxt();
    };
  }, [runtime, activeLecture?.id]);

  const isRecording = audioStatus.captureState === 'RECORDING' && !audioStatus.isSilenced;
  const isPaused = audioStatus.captureState === 'PAUSED' || audioStatus.isSilenced;
  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isPlayingAudio =
    activeLecture !== null && playback.lectureId === activeLecture.id && playback.isPlaying;
  const visualizerActive = isRecording || isPlayingAudio;
  const isRefiningActive =
    Boolean(refinementStatus && refinementStatus.phase !== 'idle') &&
    (refinementStatus?.lectureId === null ||
      (activeLecture !== null && refinementStatus?.lectureId === activeLecture.id));

  const fallbackRms = 'rmsDb' in audioStatus ? audioStatus.rmsDb : -60;
  const fallbackElapsed = 'elapsedMs' in audioStatus ? audioStatus.elapsedMs : 0;
  const fallbackPosition = 'positionMs' in playback ? playback.positionMs : 0;
  const liveRms = captureTel?.rmsDb ?? fallbackRms;
  const liveElapsed = captureTel?.elapsedMs ?? fallbackElapsed;
  const livePosition =
    activeLecture && playbackTel && playbackTel.lectureId === activeLecture.id
      ? playbackTel.positionMs
      : fallbackPosition;

  const activeRms = isRecording ? liveRms : isPlayingAudio ? -20 : -60;
  const normalizedLevel = Math.min(1, Math.max(0.28, (activeRms + 60) / 50));
  const orbAudioLevel = visualizerActive ? normalizedLevel : 0;

  const statusLabel = isRecording
    ? isMeetingSource
      ? 'Listening to meeting'
      : 'Listening live'
    : isPaused
      ? 'Recording paused'
      : isRefiningActive
        ? refinementStatus!.label
        : isPlayingAudio
          ? 'Playing audio'
          : 'Voice monitor ready';

  const timerText = isCapturing
    ? formatTimestampMs(liveElapsed)
    : activeLecture && playback.lectureId === activeLecture.id
      ? formatTimestampMs(livePosition)
      : activeLecture
        ? formatTimestampMs(activeLecture.durationMs)
        : '00:00';

  const captionText =
    fallbackTranscript !== undefined
      ? fallbackTranscript
      : captionTel
        ? captionTel.source === 'meet_caption' && captionTel.speaker
          ? `${captionTel.speaker}: ${captionTel.text}`
          : captionTel.text
        : '';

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
            className="mt-0.5 font-mono text-[11.5px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {timerText}
          </span>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {visualizerActive ? (
            <div aria-hidden="true" className="flex h-3.5 items-end gap-[2.5px]">
              {[0.55, 0.95, 0.7, 0.85].map((ratio, idx) => (
                <span
                  key={idx}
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

          {showSessionUtility && activeLecture ? (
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
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  onSaveStudioPreferences,
  refinementStatus,
  qaTurns = [],
  onAskQuestion,
  onUndoQaEdit,
  onClearQa,
  onSelectCitation,
  onSeekAudio,
  onRequestStudyCards,
  onRequestPracticeHints,
}: DesktopStudioRailProps) {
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

  if (!activeLecture && !emptyMode) return null;

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isRecording = audioStatus.captureState === 'RECORDING';
  const isPaused = audioStatus.captureState === 'PAUSED';
  const isRefiningActive =
    Boolean(refinementStatus && refinementStatus.phase !== 'idle') &&
    (refinementStatus?.lectureId === null ||
      (activeLecture !== null && refinementStatus?.lectureId === activeLecture.id));

  const outlineItems = extractCleanOutlineItems(blocks);
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = Boolean(activeLecture && onAskQuestion && onClearQa);
  const showEmptyInspector = emptyMode && !activeLecture;
  const hasHostCaptureSources =
    !isCapturing && activeCourse !== null && captureSources.length > 1 && Boolean(onSelectSource);
  const hasLegacyCaptureMode =
    !hasHostCaptureSources &&
    !isCapturing &&
    activeCourse !== null &&
    supportsMeetingAudio &&
    Boolean(onChangeCaptureMode);
  const selectedSourceId = activeSourceId ?? captureSources[0]?.id ?? 'mic_default';
  const resolvedIsMeetingSource = isMeetingSource || captureMode === 'meeting';
  const showSessionUtility =
    activeLecture !== null &&
    (Boolean(onSaveStudioPreferences) || courseLectures.length > 1 || Boolean(onDeleteLecture));

  return (
    <aside
      aria-label="Lecture overview"
      data-inspector-mode={studioTab}
      className="flex h-full w-[328px] shrink-0 flex-col gap-3 overflow-y-auto p-4 xl:w-[356px]"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderLeft: '1px solid var(--border-hairline)',
      }}
    >
      {/* Card 1: Unified Recording & Audio Source Card */}
      <section aria-label="Voice recording" className="kl-inspector-card flex shrink-0 flex-col gap-3 p-3.5">
        <StudioVoiceMonitor
          theme={theme}
          activeLecture={activeLecture}
          audioStatus={audioStatus}
          playback={playback}
          isMeetingSource={resolvedIsMeetingSource}
          refinementStatus={refinementStatus}
          fallbackTranscript={liveTranscript}
          showSessionUtility={showSessionUtility}
          sessionBtnRef={sessionBtnRef}
          onToggleSessionMenu={() => setSessionMenuOpen((prev) => !prev)}
        />

        <div className="flex flex-col gap-2">
          {hasHostCaptureSources ? (
            <SegmentedControl<string>
              ariaLabel="Audio source"
              fullWidth
              size="sm"
              value={selectedSourceId}
              onChange={onSelectSource!}
              options={captureSources.map((src) => ({
                value: src.id,
                label: src.kind === 'meeting' ? 'Meeting' : src.label,
                ariaLabel: src.label,
              }))}
            />
          ) : hasLegacyCaptureMode ? (
            <SegmentedControl<'mic' | 'meeting'>
              ariaLabel="Audio source"
              fullWidth
              size="sm"
              value={captureMode}
              onChange={onChangeCaptureMode!}
              options={[
                { value: 'mic', label: 'Microphone', ariaLabel: 'Microphone' },
                { value: 'meeting', label: 'Meeting', ariaLabel: 'Online meeting' },
              ]}
            />
          ) : null}

          {onStartLecture && activeCourse ? (
            isRecording && audioStatus.lectureId && onPauseLecture && onRequestStopLecture ? (
              <div className="flex items-center gap-3">
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  className="flex-1 w-full"
                  onClick={() => onPauseLecture(audioStatus.lectureId!)}
                >
                  <Icon name="pause" size={14} />
                  <span>Pause</span>
                </CustomButton>
                <CustomButton
                  variant="danger"
                  visualSize="md"
                  className="flex-1 w-full"
                  onClick={() => onRequestStopLecture(audioStatus.lectureId!, true)}
                >
                  <Icon name="stop" size={14} />
                  <span>End</span>
                </CustomButton>
              </div>
            ) : isPaused && audioStatus.lectureId && onResumeLecture && onRequestStopLecture ? (
              <div className="flex items-center gap-3">
                <CustomButton
                  variant="primary"
                  visualSize="md"
                  className="flex-1 w-full"
                  onClick={() => onResumeLecture(audioStatus.lectureId!)}
                >
                  <Icon name="play" size={14} />
                  <span>Resume</span>
                </CustomButton>
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  className="flex-1 w-full"
                  onClick={() => onRequestStopLecture(audioStatus.lectureId!, false)}
                >
                  <Icon name="stop" size={14} />
                  <span>End</span>
                </CustomButton>
              </div>
            ) : (
              <CustomButton
                variant="primary"
                visualSize="md"
                className="w-full"
                aria-label={showEmptyInspector ? 'Start recording' : undefined}
                onClick={() => onStartLecture(activeCourse.id)}
              >
                <Icon name="play" size={14} />
                <span>Start Lecture</span>
              </CustomButton>
            )
          ) : showEmptyInspector ? (
            <p className="m-0 text-[12.5px] leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
              Ready to listen when you start a lecture.
            </p>
          ) : null}
        </div>
      </section>

      {/* Card 2: Unified Growing 2-Tab Outline / Ask AI Card */}
      <section
        aria-label="Outline and AI assistant"
        className="kl-inspector-card flex min-h-[260px] flex-1 flex-col p-3.5"
      >
        <SegmentedControl<StudioInspectorView>
          ariaLabel="Studio view"
          fullWidth
          size="sm"
          value={studioTab}
          onChange={setStudioTab}
          className="mb-3 shrink-0"
          options={[
            {
              value: 'outline',
              label: 'Outline',
              ariaLabel: 'Outline',
              badge: outlineItems.length,
            },
            {
              value: 'ask',
              label: 'Ask AI',
              ariaLabel: 'Ask',
            },
            {
              value: 'study',
              label: 'Study',
              ariaLabel: 'Study',
            },
          ]}
        />

        {studioTab === 'outline' ? (
          <div
            id="inspector-panel-outline"
            role="tabpanel"
            aria-labelledby="inspector-tab-outline"
            className="flex min-h-0 flex-1 flex-col overflow-y-auto"
          >
            {outlineItems.length === 0 ? (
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
                <p
                  className="m-0 text-[13px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  No sections yet
                </p>
                <p
                  className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Headings and timestamped topics will appear here as you record or write.
                </p>
              </div>
            ) : (
              <nav aria-label="Section outline" className="flex flex-col gap-0.5">
                {outlineItems.map((item) => {
                  const isHighlighted = highlightedBlockId === item.id;
                  const indentClass =
                    item.level === 1 ? 'pl-2.5' : item.level === 2 ? 'pl-4' : 'pl-6';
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
            )}
          </div>
        ) : studioTab === 'ask' ? (
          <div
            id="inspector-panel-ask"
            role="tabpanel"
            aria-labelledby="inspector-tab-ask"
            className="flex min-h-0 flex-1 flex-col"
          >
            {activeLecture && hasQaPanel ? (
              <LectureAssistantPanel
                lectureId={activeLecture.id}
                isCapturing={isCapturing}
                turns={qaTurns}
                onAskQuestion={onAskQuestion!}
                onUndoEdit={onUndoQaEdit}
                onClearChat={onClearQa!}
                onSelectCitation={onSelectCitation}
                queuedQuestion={queuedQuestion}
                onQueuedQuestionConsumed={onQueuedQuestionConsumed}
              />
            ) : (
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
                  Ask AI is waiting
                </p>
                <p
                  className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Record a lecture or add notes first to ask questions and generate summaries.
                </p>
              </div>
            )}
          </div>
        ) : (
          <div
            id="inspector-panel-study"
            role="tabpanel"
            aria-labelledby="inspector-tab-study"
            className="flex min-h-0 flex-1 flex-col"
          >
            {activeLecture ? (
              <StudyPanel
                lectureId={activeLecture.id}
                lectureTitle={activeLecture.title}
                blocks={blocks}
                onSeekAudio={onSeekAudio}
                onRequestCards={onRequestStudyCards}
                onRequestHints={onRequestPracticeHints}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center">
                <span
                  aria-hidden="true"
                  className="inline-flex size-9 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Icon name="book" size={16} />
                </span>
                <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  Study tools are waiting
                </p>
                <p
                  className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Open a session with saved notes to review it from memory.
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {activeLecture ? (
        <Popover
          open={sessionMenuOpen && showSessionUtility}
          onClose={() => setSessionMenuOpen(false)}
          anchorRef={sessionBtnRef}
          ariaLabel="Lecture options"
          align="end"
          className="w-[300px]"
        >
          <div className="flex flex-col gap-1.5">
            {onSaveStudioPreferences ? (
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
            ) : null}

            {!isCapturing && (onPolishLecture || onRebuildFromAudio) ? (
              <div className="flex w-full items-center gap-2 pb-1">
                {onPolishLecture ? (
                  <CustomButton
                    variant="secondary"
                    visualSize="sm"
                    className="flex-1"
                    loading={refiningKind === 'polish'}
                    disabled={
                      refiningKind !== null ||
                      activeBlockCount === 0 ||
                      (isRefiningActive && refinementStatus?.phase !== 'completed')
                    }
                    onClick={() => {
                      setRefiningKind('polish');
                      void onPolishLecture(activeLecture.id).finally(() => {
                        setRefiningKind(null);
                      });
                    }}
                  >
                    {refiningKind === 'polish' ? 'Polishing notes...' : 'Polish Notes'}
                  </CustomButton>
                ) : null}

                {onRebuildFromAudio ? (
                  <CustomButton
                    variant="secondary"
                    visualSize="sm"
                    className="flex-1"
                    loading={refiningKind === 'rebuild'}
                    disabled={
                      refiningKind !== null ||
                      (isRefiningActive && refinementStatus?.phase !== 'completed')
                    }
                    onClick={() => {
                      setRefiningKind('rebuild');
                      void onRebuildFromAudio(activeLecture.id).finally(() => {
                        setRefiningKind(null);
                      });
                    }}
                  >
                    {refiningKind === 'rebuild'
                      ? audioStatus.pendingChunks > 0
                        ? `Rebuilding · ${audioStatus.pendingChunks} left`
                        : 'Rebuilding...'
                      : 'Rebuild from Audio'}
                  </CustomButton>
                ) : null}
              </div>
            ) : null}

            {courseLectures.length > 0 ? (
              <>
                {onSaveStudioPreferences || (!isCapturing && (onPolishLecture || onRebuildFromAudio)) ? (
                  <div
                    className="my-0.5 h-px w-full"
                    style={{ backgroundColor: 'var(--border-hairline)' }}
                  />
                ) : null}
                {courseLectures.map((lecture) => {
                  const selected = lecture.id === activeLecture.id;
                  return (
                    <button
                      key={lecture.id}
                      type="button"
                      data-lecture-id={lecture.id}
                      onClick={() => {
                        setSessionMenuOpen(false);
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
                        {lecture.status === 'RECORDING'
                          ? 'Recording'
                          : lecture.status === 'PAUSED'
                            ? 'Paused'
                            : formatLectureShortMeta(lecture)}
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
            {onDeleteLecture ? (
              <>
                <div
                  className="my-1 h-px w-full"
                  style={{ backgroundColor: 'var(--border-hairline)' }}
                />
                <CustomButton
                  variant="ghost"
                  className="w-full justify-start"
                  disabled={activeLecture.status !== 'COMPLETED'}
                  style={{ color: 'var(--danger-text)' }}
                  onClick={() => {
                    setSessionMenuOpen(false);
                    onDeleteLecture(activeLecture);
                  }}
                >
                  <Icon name="trash" size={16} />
                  <span>Delete</span>
                </CustomButton>
                {activeLecture.status !== 'COMPLETED' ? (
                  <span className="px-3 pb-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    Stop recording before deleting
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
        </Popover>
      ) : null}
    </aside>
  );
}
