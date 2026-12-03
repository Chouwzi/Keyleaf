import { useState } from 'react';
import type { AudioCaptureMode, QaCitation, QaTurn } from '../bridge-client/transport';
import type {
  AppTheme,
  AudioStatusPayload,
  Lecture,
  NoteBlock,
  PlaybackProgress,
} from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { CustomButton, SegmentedControl } from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';
import { LectureAssistantPanel } from './LectureAssistantPanel';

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

export interface DesktopStudioRailProps {
  theme: AppTheme;
  activeLecture: Lecture | null;
  blocks: readonly NoteBlock[];
  audioStatus: AudioStatusPayload;
  playback: PlaybackProgress;
  liveTranscript: string;
  highlightedBlockId: string | null;
  onSelectHeading: (blockId: string) => void;
  onPolishLecture?: (lectureId: string) => Promise<boolean>;
  onRebuildFromAudio?: (lectureId: string) => Promise<boolean>;
  captureMode?: AudioCaptureMode;
  qaTurns?: readonly QaTurn[];
  onAskQuestion?: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onClearQa?: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
}

export function DesktopStudioRail({
  theme,
  activeLecture,
  blocks,
  audioStatus,
  playback,
  liveTranscript,
  highlightedBlockId,
  onSelectHeading,
  onPolishLecture,
  onRebuildFromAudio,
  captureMode = 'mic',
  qaTurns = [],
  onAskQuestion,
  onClearQa,
  onSelectCitation,
}: DesktopStudioRailProps) {
  const [refiningKind, setRefiningKind] = useState<'polish' | 'rebuild' | null>(null);
  const [studioTab, setStudioTab] = useState<'outline' | 'ask'>('outline');

  if (!activeLecture) return null;

  const isRecording = audioStatus.captureState === 'RECORDING' && !audioStatus.isSilenced;
  const isPaused = audioStatus.captureState === 'PAUSED' || audioStatus.isSilenced;
  const isCapturing = audioStatus.captureState !== 'IDLE';
  const isPlayingAudio = playback.lectureId === activeLecture.id && playback.isPlaying;
  const visualizerActive = isRecording || isPlayingAudio;

  const activeRms = isRecording ? audioStatus.rmsDb : isPlayingAudio ? -20 : -60;

  const statusLabel = isRecording
    ? captureMode === 'meeting'
      ? 'Listening to meeting'
      : 'Listening live'
    : isPaused
      ? 'Recording paused'
      : isPlayingAudio
        ? 'Playing audio'
        : 'Voice monitor ready';

  const timerText = isCapturing
    ? formatTimestampMs(audioStatus.elapsedMs)
    : playback.lectureId === activeLecture.id
      ? `${formatTimestampMs(playback.positionMs)} / ${formatTimestampMs(Math.max(1000, playback.durationMs))}`
      : formatTimestampMs(activeLecture.durationMs);

  const outlineItems = extractCleanOutlineItems(blocks);
  const activeBlockCount = blocks.filter((b) => b.status !== 'retracted').length;
  const hasQaPanel = Boolean(onAskQuestion && onClearQa);

  return (
    <aside
      aria-label="Lecture overview"
      className="flex h-full w-[316px] shrink-0 flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-sidebar)',
        borderLeft: '1px solid var(--border-hairline)',
      }}
    >
      <div
        className="flex flex-col items-center px-5 py-4"
        style={{ borderBottom: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex w-full flex-col items-center rounded-xl px-4 py-4"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <FluidSoundVisualizer
            active={visualizerActive}
            rmsDb={activeRms}
            theme={theme}
            variant="panel"
          />

          <div className="mt-2 flex items-center gap-2">
            <span
              className="inline-block size-2 rounded-full"
              style={{
                backgroundColor: visualizerActive ? 'var(--accent-text)' : 'var(--border-strong)',
              }}
            />
            <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {statusLabel}
            </span>
          </div>

          <span
            className="mt-1 font-mono text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {timerText}
          </span>

          {isCapturing && liveTranscript.trim().length > 0 ? (
            <p
              data-lecture-content="true"
              className="m-0 mt-3 line-clamp-2 w-full text-center text-[12.5px] leading-[1.45]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {liveTranscript.trim()}
            </p>
          ) : null}

          {!isCapturing && (onPolishLecture || onRebuildFromAudio) ? (
            <div className="mt-3.5 flex w-full flex-col gap-2">
              {onPolishLecture ? (
                <CustomButton
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  loading={refiningKind === 'polish'}
                  disabled={refiningKind !== null || activeBlockCount === 0}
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
                  className="w-full"
                  loading={refiningKind === 'rebuild'}
                  disabled={refiningKind !== null}
                  onClick={() => {
                    setRefiningKind('rebuild');
                    void onRebuildFromAudio(activeLecture.id).finally(() => {
                      setRefiningKind(null);
                    });
                  }}
                >
                  {refiningKind === 'rebuild'
                    ? audioStatus.pendingChunks > 0
                      ? `Rebuilding notes · ${audioStatus.pendingChunks} left`
                      : 'Rebuilding notes...'
                    : 'Rebuild from Audio'}
                </CustomButton>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {hasQaPanel ? (
        <div
          className="flex items-center justify-between gap-2 px-4 py-2.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <SegmentedControl<'outline' | 'ask'>
            ariaLabel="Studio view"
            value={studioTab}
            onChange={setStudioTab}
            options={[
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

      {hasQaPanel && studioTab === 'ask' ? (
        <LectureAssistantPanel
          lectureId={activeLecture.id}
          isCapturing={isCapturing}
          turns={qaTurns}
          onAskQuestion={onAskQuestion!}
          onClearChat={onClearQa!}
          onSelectCitation={onSelectCitation}
          className="px-4 py-3"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3">
          {!hasQaPanel ? (
            <div className="mb-2 flex items-center justify-between px-2">
              <span
                className="text-[12px] font-semibold tracking-tight"
                style={{ color: 'var(--text-secondary)' }}
              >
                Outline
              </span>
              <span
                className="font-mono text-[11.5px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {activeBlockCount} notes
              </span>
            </div>
          ) : null}

          {outlineItems.length === 0 ? (
            <p
              className="m-0 px-2 py-3 text-[13px] leading-[1.5]"
              style={{ color: 'var(--text-secondary)' }}
            >
              Section headings appear here automatically as topics unfold.
            </p>
          ) : (
            <nav aria-label="Section outline" className="flex flex-col gap-0.5">
              {outlineItems.map((item) => {
                const isHighlighted = highlightedBlockId === item.id;
                const indentClass =
                  item.level === 1 ? 'pl-2.5' : item.level === 2 ? 'pl-4' : 'pl-7';
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectHeading(item.id)}
                    className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-lg py-1.5 pr-2.5 text-left hover:bg-[var(--bg-subtle)] ${indentClass}`}
                    style={{
                      backgroundColor: isHighlighted ? 'var(--accent-soft)' : 'transparent',
                    }}
                  >
                    <span
                      data-lecture-content="true"
                      className={`min-w-0 flex-1 line-clamp-2 text-[13px] leading-[1.38] ${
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
      )}
    </aside>
  );
}
