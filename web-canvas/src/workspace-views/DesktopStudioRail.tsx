import { useEffect, useRef, useState } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type CaptionTelemetryPayload,
  type CaptureProjection,
  type CaptureTelemetryPayload,
  type Lecture,
  type NoteBlock,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type QaCitation,
  type QaTurn,
  type RefinementStatus,
} from '../bridge-client';
import type { AudioStatusPayload, PlaybackProgress } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import {
  CustomButton,
  CustomSelect,
  CustomTextarea,
  Icon,
  Popover,
  SegmentedControl,
} from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';
import { LectureAssistantPanel } from './LectureAssistantPanel';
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
    const cleaned = block.contentMd
      .replace(/\$\$?([^$]+)\$\$?/g, '$1')
      .replace(/\\vec\{([^}]+)\}/g, '$1')
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/[*_`~#]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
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

export type StudioInspectorView = 'split' | 'outline' | 'ask';

export type DesktopStudioRailProps = Readonly<{
  theme: AppTheme;
  activeLecture: Lecture | null;
  courseLectures?: readonly Lecture[];
  blocks: readonly NoteBlock[];
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  liveTranscript?: string;
  highlightedBlockId: string | null;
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
}>;

function StudioVoiceMonitor({
  theme,
  activeLecture,
  audioStatus,
  playback,
  isMeetingSource,
  refinementStatus,
  fallbackTranscript,
}: {
  theme: AppTheme;
  activeLecture: Lecture;
  audioStatus: CaptureProjection | AudioStatusPayload;
  playback: PlaybackProjection | PlaybackProgress;
  isMeetingSource: boolean;
  refinementStatus?: RefinementStatus;
  fallbackTranscript?: string;
}) {
  const runtime = useOptionalHostRuntime();
  const [captureTel, setCaptureTel] = useState<CaptureTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('capture') ?? null,
  );
  const [playbackTel, setPlaybackTel] = useState<PlaybackTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('playback') ?? null,
  );
  const [captionTel, setCaptionTel] = useState<CaptionTelemetryPayload | null>(() => {
    const latest = runtime?.getLatestTelemetry('caption') ?? null;
    if (!latest) return null;
    if (latest.lectureId && latest.lectureId !== activeLecture.id) return null;
    return latest;
  });

  useEffect(() => {
    if (!runtime) return;
    setCaptureTel(runtime.getLatestTelemetry('capture'));
    setPlaybackTel(runtime.getLatestTelemetry('playback'));
    const latestCaption = runtime.getLatestTelemetry('caption');
    if (latestCaption && (!latestCaption.lectureId || latestCaption.lectureId === activeLecture.id)) {
      setCaptionTel(latestCaption);
    } else {
      setCaptionTel(null);
    }
    const unsubCap = runtime.observeTelemetryKind('capture', (p) => setCaptureTel(p));
    const unsubPb = runtime.observeTelemetryKind('playback', (p) => setPlaybackTel(p));
    const unsubTxt = runtime.observeTelemetryKind('caption', (p) => {
      if (p.lectureId && p.lectureId !== activeLecture.id) return;
      setCaptionTel(p);
    });
    return () => {
      unsubCap();
      unsubPb();
      unsubTxt();
    };
  }, [runtime, activeLecture.id]);

  const isRecording = audioStatus.captureState === 'RECORDING' && !audioStatus.isSilenced;
  const isPaused = audioStatus.captureState === 'PAUSED' || audioStatus.isSilenced;
  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isPlayingAudio = playback.lectureId === activeLecture.id && playback.isPlaying;
  const visualizerActive = isRecording || isPlayingAudio;
  const isRefiningActive =
    Boolean(refinementStatus && refinementStatus.phase !== 'idle') &&
    (refinementStatus?.lectureId === null || refinementStatus?.lectureId === activeLecture.id);

  const fallbackRms = 'rmsDb' in audioStatus ? audioStatus.rmsDb : -60;
  const fallbackElapsed = 'elapsedMs' in audioStatus ? audioStatus.elapsedMs : 0;
  const fallbackPosition = 'positionMs' in playback ? playback.positionMs : 0;
  const liveRms = captureTel?.rmsDb ?? fallbackRms;
  const liveElapsed = captureTel?.elapsedMs ?? fallbackElapsed;
  const livePosition =
    playbackTel && playbackTel.lectureId === activeLecture.id
      ? playbackTel.positionMs
      : fallbackPosition;

  const activeRms = isRecording ? liveRms : isPlayingAudio ? -20 : -60;
  const normalizedLevel = Math.min(1, Math.max(0.28, (activeRms + 60) / 50));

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
    : playback.lectureId === activeLecture.id
      ? `${formatTimestampMs(livePosition)} / ${formatTimestampMs(Math.max(1000, playback.durationMs))}`
      : formatTimestampMs(activeLecture.durationMs);

  const captionText =
    fallbackTranscript !== undefined
      ? fallbackTranscript
      : captionTel
        ? captionTel.source === 'meet_caption' && captionTel.speaker
          ? `${captionTel.speaker}: ${captionTel.text}`
          : captionTel.text
        : '';

  return (
    <>
      <div className="flex items-center gap-3">
        <FluidSoundVisualizer
          active={visualizerActive}
          rmsDb={activeRms}
          theme={theme}
          variant="compact"
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block size-2 shrink-0 rounded-full"
              style={{
                backgroundColor: visualizerActive ? 'var(--accent-text)' : 'var(--border-strong)',
              }}
            />
            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {statusLabel}
            </span>
          </div>
          <span
            className="mt-0.5 font-mono text-[11.5px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {timerText}
          </span>
        </div>

        <div aria-hidden="true" className="ml-auto flex h-3.5 items-end gap-0.5">
          {[0.55, 0.95, 0.7, 0.85].map((ratio, idx) => (
            <span
              key={idx}
              className="vn-wave-bar w-0.5 rounded-full"
              data-paused={visualizerActive ? 'false' : 'true'}
              style={{
                height: `${Math.round(14 * ratio * normalizedLevel)}px`,
                minHeight: '4px',
                backgroundColor: visualizerActive ? 'var(--accent-text)' : 'var(--border-strong)',
                animationDelay: `${idx * 120}ms`,
              }}
            />
          ))}
        </div>
      </div>

      {isCapturing && captionText.trim().length > 0 ? (
        <p
          data-lecture-content="true"
          className="m-0 line-clamp-2 w-full rounded-lg px-2.5 py-1.5 text-[12.5px] leading-[1.45]"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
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
  courseLectures = [],
  blocks,
  audioStatus,
  playback,
  liveTranscript,
  highlightedBlockId,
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
}: DesktopStudioRailProps) {
  const [refiningKind, setRefiningKind] = useState<'polish' | 'rebuild' | null>(null);
  const [studioTab, setStudioTab] = useState<StudioInspectorView>('split');
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const sessionBtnRef = useRef<HTMLButtonElement | null>(null);

  if (!activeLecture) return null;

  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isRefiningActive =
    Boolean(refinementStatus && refinementStatus.phase !== 'idle') &&
    (refinementStatus?.lectureId === null || refinementStatus?.lectureId === activeLecture.id);

  const outlineItems = extractCleanOutlineItems(blocks);
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = Boolean(onAskQuestion && onClearQa);
  const showOutlineCard = !hasQaPanel || studioTab === 'split' || studioTab === 'outline';
  const showAskCard = hasQaPanel && (studioTab === 'split' || studioTab === 'ask');

  return (
    <aside
      aria-label="Lecture overview"
      data-inspector-mode={studioTab}
      className="flex h-full w-[372px] shrink-0 flex-col gap-3 overflow-y-auto p-3.5"
      style={{
        backgroundColor: 'var(--bg-sidebar)',
        borderLeft: '1px solid var(--border-hairline)',
      }}
    >
      {/* Card 1: Voice Monitor & Active Session Switcher */}
      <div
        className="flex shrink-0 flex-col gap-3 rounded-[10px] p-3.5"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <StudioVoiceMonitor
          theme={theme}
          activeLecture={activeLecture}
          audioStatus={audioStatus}
          playback={playback}
          isMeetingSource={isMeetingSource}
          refinementStatus={refinementStatus}
          fallbackTranscript={liveTranscript}
        />

        <button
          ref={sessionBtnRef}
          type="button"
          onClick={() => {
            if (courseLectures.length > 0 && onSelectLecture) {
              setSessionMenuOpen((prev) => !prev);
            }
          }}
          className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <span
            className="min-w-0 flex-1 truncate text-[12.5px] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {activeLecture.title}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span
              className="font-mono text-[11px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {formatLectureShortMeta(activeLecture)}
            </span>
            {courseLectures.length > 1 ? (
              <span style={{ color: 'var(--text-secondary)' }}>
                <Icon name="chevron-down" size={14} />
              </span>
            ) : null}
          </span>
        </button>

        {onSaveStudioPreferences ? (
          <div className="flex flex-col gap-2">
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
          <div className="flex w-full items-center gap-2">
            {onPolishLecture ? (
              <CustomButton
                variant="secondary"
                size="sm"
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
                size="sm"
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
      </div>

      {hasQaPanel ? (
        <div className="flex shrink-0 items-center justify-between gap-2">
          <SegmentedControl<StudioInspectorView>
            ariaLabel="Studio view"
            value={studioTab}
            onChange={setStudioTab}
            options={[
              { value: 'split', label: 'Split' },
              { value: 'outline', label: 'Outline' },
              { value: 'ask', label: 'Ask' },
            ]}
          />
          <span
            className="font-mono text-[11.5px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {activeBlockCount} notes
          </span>
        </div>
      ) : null}

      {/* Card 2: Outline Card */}
      {showOutlineCard ? (
        <div
          className={`flex flex-col rounded-[10px] p-3.5 ${
            studioTab === 'outline' || !hasQaPanel ? 'min-h-0 flex-1' : 'max-h-[260px] shrink-0'
          }`}
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              {hasQaPanel ? 'Sections' : 'Outline'}
            </span>
            <span
              className="font-mono text-[11.5px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {activeBlockCount} notes
            </span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {outlineItems.length === 0 ? (
              <p
                className="m-0 py-2 text-[12.5px] leading-[1.5]"
                style={{ color: 'var(--text-secondary)' }}
              >
                Section headings appear here automatically as topics unfold.
              </p>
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
                      onClick={() => onSelectHeading(item.id)}
                      className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-lg py-1.5 pr-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)] ${indentClass}`}
                      style={{
                        backgroundColor: isHighlighted ? 'var(--accent-soft)' : 'transparent',
                      }}
                    >
                      <span
                        data-lecture-content="true"
                        className={`min-w-0 flex-1 line-clamp-2 text-[12.5px] leading-[1.38] ${
                          item.level <= 2 ? 'font-medium' : 'font-normal'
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
        </div>
      ) : null}

      {/* Card 3: Ask Card */}
      {showAskCard ? (
        <div
          className="mt-auto flex min-h-[300px] flex-1 flex-col rounded-[10px] p-3.5"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              Study Assistant
            </span>
          </div>
          <LectureAssistantPanel
            lectureId={activeLecture.id}
            isCapturing={isCapturing}
            turns={qaTurns}
            onAskQuestion={onAskQuestion!}
            onUndoEdit={onUndoQaEdit}
            onClearChat={onClearQa!}
            onSelectCitation={onSelectCitation}
          />
        </div>
      ) : null}

      <Popover
        open={sessionMenuOpen && courseLectures.length > 0 && Boolean(onSelectLecture)}
        onClose={() => setSessionMenuOpen(false)}
        anchorRef={sessionBtnRef}
        ariaLabel="Switch lecture"
        align="end"
        className="w-[300px]"
      >
        <div className="flex flex-col gap-1">
          {courseLectures.map((lecture) => {
            const selected = lecture.id === activeLecture.id;
            return (
              <button
                key={lecture.id}
                type="button"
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
                  {formatLectureShortMeta(lecture)}
                </span>
              </button>
            );
          })}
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
            </>
          ) : null}
        </div>
      </Popover>
    </aside>
  );
}
