import { useEffect, useRef, useState } from 'react';
import type {
  AudioCaptureMode,
  QaCitation,
  QaTurn,
  RefinementStatus,
} from '../bridge-client/transport';
import type {
  AppTheme,
  AudioStatusPayload,
  Course,
  Lecture,
  NoteBlock,
  PlaybackProgress,
} from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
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
  activeCourse?: Course | null;
  courseLectures?: readonly Lecture[];
  blocks: readonly NoteBlock[];
  audioStatus: AudioStatusPayload;
  playback: PlaybackProgress;
  liveTranscript: string;
  highlightedBlockId: string | null;
  emptyMode?: boolean;
  queuedQuestion?: { id: number; text: string } | null;
  onQueuedQuestionConsumed?: () => void;
  externalTab?: StudioInspectorView | null;
  onExternalTabConsumed?: () => void;
  supportsMeetingAudio?: boolean;
  onChangeCaptureMode?: (mode: AudioCaptureMode) => void;
  onStartLecture?: (courseId: string) => void;
  onPauseLecture?: (lectureId: string) => void;
  onResumeLecture?: (lectureId: string) => void;
  onRequestStopLecture?: (lectureId: string, requiresConfirm: boolean) => void;
  onSelectHeading: (blockId: string) => void;
  onSelectLecture?: (lectureId: string) => void;
  onDeleteLecture?: (lecture: Lecture) => void;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  captureMode?: AudioCaptureMode;
  studioPreferences?: StudioPreferences;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  refinementStatus?: RefinementStatus;
  qaTurns?: readonly QaTurn[];
  onAskQuestion?: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onUndoQaEdit?: (lectureId: string, actionId: string) => boolean;
  onClearQa?: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
}>;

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
  onChangeCaptureMode,
  onStartLecture,
  onPauseLecture,
  onResumeLecture,
  onRequestStopLecture,
  onSelectHeading,
  onSelectLecture,
  onDeleteLecture,
  onPolishLecture,
  onRebuildFromAudio,
  captureMode = 'mic',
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

  useEffect(() => {
    if (!externalTab) return;
    setStudioTab(externalTab);
    onExternalTabConsumed?.();
  }, [externalTab, onExternalTabConsumed]);

  if (!activeLecture && !emptyMode) return null;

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

  const activeRms = isRecording ? audioStatus.rmsDb : isPlayingAudio ? -20 : -60;
  const normalizedLevel = Math.min(1, Math.max(0.28, (activeRms + 60) / 50));
  const orbAudioLevel = visualizerActive ? normalizedLevel : 0;

  const statusLabel = isRecording
    ? captureMode === 'meeting'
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
    ? formatTimestampMs(audioStatus.elapsedMs)
    : activeLecture && playback.lectureId === activeLecture.id
      ? `${formatTimestampMs(playback.positionMs)} / ${formatTimestampMs(Math.max(1000, playback.durationMs))}`
      : activeLecture
        ? formatTimestampMs(activeLecture.durationMs)
        : '00:00';

  const outlineItems = extractCleanOutlineItems(blocks);
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = Boolean(activeLecture && onAskQuestion && onClearQa);
  const showEmptyInspector = emptyMode && !activeLecture;
  const showOutlineCard =
    showEmptyInspector || !hasQaPanel || studioTab === 'split' || studioTab === 'outline';
  const showAskCard =
    (showEmptyInspector && (studioTab === 'split' || studioTab === 'ask')) ||
    (hasQaPanel && (studioTab === 'split' || studioTab === 'ask'));

  const showInlineAudioSource =
    !isCapturing && supportsMeetingAudio && Boolean(onChangeCaptureMode) && Boolean(onStartLecture);

  return (
    <aside
      aria-label="Lecture overview"
      data-inspector-mode={studioTab}
      className="flex h-full w-[356px] shrink-0 flex-col gap-3 overflow-y-auto p-4"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderLeft: '1px solid var(--border-hairline)',
      }}
    >
      {/* Card 1: Voice Monitor & Active Session Card */}
      <div className="kl-inspector-card flex shrink-0 flex-col gap-3 p-3.5">
        <div className="flex items-center gap-3">
          <FluidDropletOrb
            size="sm"
            theme={theme}
            active={visualizerActive}
            audioLevel={orbAudioLevel}
            showRipples={false}
          >
            <FluidSoundVisualizer
              active={visualizerActive}
              rmsDb={activeRms}
              theme={theme}
              variant="compact"
            />
          </FluidDropletOrb>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`inline-block size-2 shrink-0 rounded-full ${isRecording ? 'kl-rec-pulse' : ''}`}
                style={{
                  backgroundColor: isRecording
                    ? 'var(--record-dot)'
                    : visualizerActive
                      ? 'var(--accent-text)'
                      : 'var(--border-strong)',
                }}
              />
              <span
                className="truncate text-[13px] font-semibold"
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
                className="vn-wave-bar kl-eq-bar w-0.5 rounded-full"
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

        {showInlineAudioSource ? (
          <SegmentedControl<'mic' | 'meeting'>
            ariaLabel="Voice monitor audio source"
            className="w-full"
            value={captureMode}
            onChange={onChangeCaptureMode!}
            options={[
              { value: 'mic', label: 'Microphone' },
              { value: 'meeting', label: 'Meeting' },
            ]}
          />
        ) : null}

        {onStartLecture && activeCourse ? (
          isRecording && audioStatus.lectureId && onPauseLecture && onRequestStopLecture ? (
            <div className="flex items-center gap-3">
              <CustomButton
                variant="secondary"
                size="sm"
                className="flex-1"
                onClick={() => onPauseLecture(audioStatus.lectureId!)}
              >
                <Icon name="pause" size={15} />
                <span>Pause</span>
              </CustomButton>
              <CustomButton
                variant="danger"
                size="sm"
                className="flex-1"
                onClick={() => onRequestStopLecture(audioStatus.lectureId!, true)}
              >
                <Icon name="stop" size={15} />
                <span>Stop Lecture</span>
              </CustomButton>
            </div>
          ) : isPaused && audioStatus.lectureId && onResumeLecture && onRequestStopLecture ? (
            <div className="flex items-center gap-3">
              <CustomButton
                variant="primary"
                size="sm"
                className="flex-1"
                onClick={() => onResumeLecture(audioStatus.lectureId!)}
              >
                <Icon name="play" size={15} />
                <span>Resume</span>
              </CustomButton>
              <CustomButton
                variant="secondary"
                size="sm"
                className="flex-1"
                onClick={() => onRequestStopLecture(audioStatus.lectureId!, false)}
              >
                <Icon name="stop" size={15} />
                <span>End</span>
              </CustomButton>
            </div>
          ) : (
            <CustomButton
              variant="primary"
              size="sm"
              className="w-full"
              onClick={() => onStartLecture(activeCourse.id)}
            >
              <Icon name="mic" size={15} />
              <span>Start Lecture</span>
            </CustomButton>
          )
        ) : showEmptyInspector ? (
          <p className="m-0 text-[12.5px] leading-[1.45]" style={{ color: 'var(--text-secondary)' }}>
            Ready to listen when you start a lecture.
          </p>
        ) : null}

        {isCapturing && liveTranscript.trim().length > 0 ? (
          <p
            data-lecture-content="true"
            className="m-0 line-clamp-2 w-full rounded-lg px-2.5 py-1.5 text-[12.5px] leading-[1.45]"
            style={{
              backgroundColor: 'var(--bg-rail)',
              color: 'var(--text-secondary)',
            }}
          >
            {liveTranscript.trim()}
          </p>
        ) : null}

        {activeLecture ? (
          <button
            ref={sessionBtnRef}
            type="button"
            onClick={() => {
              if (courseLectures.length > 0 && onSelectLecture) {
                setSessionMenuOpen((prev) => !prev);
              }
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-rail)',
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
        ) : null}

        {activeLecture && onSaveStudioPreferences ? (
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

        {activeLecture && !isCapturing && (onPolishLecture || onRebuildFromAudio) ? (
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

      {hasQaPanel || showEmptyInspector ? (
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
          className={`kl-inspector-card flex flex-col p-3.5 ${
            studioTab === 'outline' || (!hasQaPanel && !showEmptyInspector)
              ? 'min-h-0 flex-1'
              : 'max-h-[260px] shrink-0'
          }`}
        >
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              <span>Outline ({outlineItems.length})</span>
            </span>
            <span className="kl-count-pill">{activeBlockCount}</span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {outlineItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-3 py-5 text-center">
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
                      className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-lg py-1.5 pr-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)] ${indentClass}`}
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

      {/* Card 3: Ask AI Card */}
      {showAskCard ? (
        <div className="kl-inspector-card mt-auto flex min-h-[260px] flex-1 flex-col p-3.5">
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              <span style={{ color: 'var(--accent-text)' }}>
                <Icon name="sparkles" size={14} />
              </span>
              <span>Ask AI</span>
            </span>
          </div>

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
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-5 text-center">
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
      ) : null}

      {activeLecture ? (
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
      ) : null}
    </aside>
  );
}
