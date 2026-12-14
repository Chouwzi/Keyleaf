import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useOptionalHostRuntime,
  type AppTheme,
  type PlaybackProgress,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
} from '../bridge-client';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import { CustomButton, CustomSelect, CustomSlider, Icon } from '../ui-primitives';

export type AudioPlayerBarProps = Readonly<{
  playback: (PlaybackProjection | PlaybackProgress) & { positionMs?: number };
  theme?: AppTheme;
  isCompact?: boolean;
  embedded?: boolean;
  label?: string;
  reviewSegments?: readonly number[];
  reviewInterruptKey?: number;
  onTogglePlayPause: (lectureId: string) => void;
  onSeek: (lectureId: string, positionMs: number) => void;
  onChangeSpeed: (speed: number) => void;
  onClose: () => void;
}>;

const SPEED_OPTIONS = [
  { value: '0.5', label: '0.5x' },
  { value: '0.75', label: '0.75x' },
  { value: '1', label: '1.0x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '2', label: '2.0x' },
] as const;
const REVIEW_SEGMENT_DURATION_MS = 20_000;
const REVIEW_PLAYBACK_START_TIMEOUT_MS = 5_000;

function spokenTime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min} minutes ${sec} seconds`;
}

export function AudioPlayerBar({
  playback,
  theme: _theme = 'light',
  isCompact = false,
  embedded = false,
  label,
  reviewSegments = [],
  reviewInterruptKey = 0,
  onTogglePlayPause,
  onSeek,
  onChangeSpeed,
  onClose,
}: AudioPlayerBarProps) {
  const runtime = useOptionalHostRuntime();
  const [telemetry, setTelemetry] = useState<PlaybackTelemetryPayload | null>(() =>
    runtime?.getLatestTelemetry('playback') ?? null,
  );
  const [scrubPositionMs, setScrubPositionMs] = useState<number | null>(null);
  const [isReviewingMarks, setIsReviewingMarks] = useState(false);
  const isPlayingRef = useRef(playback.isPlaying);
  const wasPlayingRef = useRef(playback.isPlaying);
  const reviewInputsRef = useRef({
    speed: playback.speed,
    segments: reviewSegments,
    onSeek,
    onTogglePlayPause,
  });
  const reviewClipRef = useRef<{
    startMs: number;
    startedAt: number;
    speed: number;
    remainingAudioMs: number;
    generation: number;
    waitingForPlayback: boolean;
  } | null>(null);
  const reviewStepRef = useRef<((index: number, generation: number) => void) | null>(null);
  const stopReviewRef = useRef<((pausePlayback?: boolean) => void) | null>(null);
  const reviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reviewGenerationRef = useRef(0);
  const reviewInterruptKeyRef = useRef(reviewInterruptKey);
  isPlayingRef.current = playback.isPlaying;
  reviewInputsRef.current = {
    speed: playback.speed,
    segments: reviewSegments,
    onSeek,
    onTogglePlayPause,
  };

  const scheduleReviewClip = useCallback((clip: NonNullable<typeof reviewClipRef.current>) => {
    if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    reviewTimerRef.current = setTimeout(
      () => {
        reviewTimerRef.current = null;
        const current = reviewClipRef.current;
        if (!current || current.generation !== clip.generation) return;
        if (current.waitingForPlayback) {
          stopReviewRef.current?.();
          return;
        }
        reviewClipRef.current = null;
        const segments = reviewInputsRef.current.segments;
        const nextIndex = segments.findIndex((segment) => segment > current.startMs);
        reviewStepRef.current?.(nextIndex < 0 ? segments.length : nextIndex, current.generation);
      },
      clip.waitingForPlayback
        ? REVIEW_PLAYBACK_START_TIMEOUT_MS
        : clip.remainingAudioMs / Math.max(0.5, clip.speed),
    );
  }, []);

  useEffect(() => {
    if (!runtime) return;
    setTelemetry(runtime.getLatestTelemetry('playback'));
    return runtime.observeTelemetryKind('playback', (payload) => {
      setTelemetry(payload);
    });
  }, [runtime]);

  useEffect(() => {
    setScrubPositionMs(null);
    reviewGenerationRef.current += 1;
    if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    reviewTimerRef.current = null;
    reviewClipRef.current = null;
    setIsReviewingMarks(false);
  }, [playback.lectureId]);

  useEffect(() => {
    const current = reviewClipRef.current;
    if (!current || current.speed === playback.speed) return;
    if (current.waitingForPlayback) {
      current.speed = playback.speed;
      return;
    }
    const playedAudioMs = (Date.now() - current.startedAt) * current.speed;
    current.remainingAudioMs = Math.max(0, current.remainingAudioMs - playedAudioMs);
    current.startedAt = Date.now();
    current.speed = playback.speed;
    scheduleReviewClip(current);
  }, [playback.speed, scheduleReviewClip]);

  useEffect(() => {
    if (reviewInterruptKeyRef.current === reviewInterruptKey) return;
    reviewInterruptKeyRef.current = reviewInterruptKey;
    stopReviewRef.current?.();
  }, [reviewInterruptKey]);

  useEffect(() => {
    const wasPlaying = wasPlayingRef.current;
    wasPlayingRef.current = playback.isPlaying;
    if (!wasPlaying && playback.isPlaying && isReviewingMarks) {
      const current = reviewClipRef.current;
      if (current?.waitingForPlayback) {
        current.waitingForPlayback = false;
        current.startedAt = Date.now();
        current.speed = playback.speed;
        scheduleReviewClip(current);
      }
    }
    if (wasPlaying && !playback.isPlaying && isReviewingMarks) {
      const current = reviewClipRef.current;
      if (current && !current.waitingForPlayback) {
        current.remainingAudioMs = Math.max(
          0,
          current.remainingAudioMs - (Date.now() - current.startedAt) * current.speed,
        );
        current.waitingForPlayback = true;
        current.startedAt = 0;
        scheduleReviewClip(current);
      }
    }
  }, [isReviewingMarks, playback.isPlaying, playback.speed, scheduleReviewClip]);

  useEffect(() => () => {
    reviewGenerationRef.current += 1;
    if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    reviewClipRef.current = null;
  }, []);

  const lectureId = playback.lectureId;
  const matchedTel = telemetry && telemetry.lectureId === lectureId ? telemetry : null;
  const duration = Math.max(1000, matchedTel?.durationMs || playback.durationMs);
  const livePosition = Math.min(
    duration,
    Math.max(0, matchedTel?.positionMs ?? playback.positionMs ?? 0),
  );
  const position =
    scrubPositionMs !== null ? Math.min(duration, Math.max(0, scrubPositionMs)) : livePosition;
  const valueText = `${spokenTime(position)} of ${spokenTime(duration)}`;
  const playReviewSegments = () => {
    if (reviewInputsRef.current.segments.length === 0) return;
    setIsReviewingMarks(true);
    const generation = ++reviewGenerationRef.current;
    if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    const playAt = (index: number, activeGeneration = generation) => {
      if (activeGeneration !== reviewGenerationRef.current) return;
      const {
        segments,
        speed,
        onSeek: seek,
        onTogglePlayPause: togglePlayPause,
      } = reviewInputsRef.current;
      if (index >= segments.length) {
        setIsReviewingMarks(false);
        reviewTimerRef.current = null;
        reviewClipRef.current = null;
        if (lectureId && isPlayingRef.current) togglePlayPause(lectureId);
        return;
      }
      if (!lectureId) return;
      seek(lectureId, segments[index]!);
      const waitingForPlayback = !isPlayingRef.current;
      const clip = {
        startMs: segments[index]!,
        startedAt: waitingForPlayback ? 0 : Date.now(),
        speed,
        remainingAudioMs: REVIEW_SEGMENT_DURATION_MS,
        generation: activeGeneration,
        waitingForPlayback,
      };
      reviewClipRef.current = clip;
      scheduleReviewClip(clip);
    };
    reviewStepRef.current = playAt;
    playAt(0);
  };
  const stopReviewSequence = (pausePlayback = false) => {
    reviewGenerationRef.current += 1;
    setIsReviewingMarks(false);
    if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    reviewTimerRef.current = null;
    reviewClipRef.current = null;
    if (pausePlayback && lectureId && isPlayingRef.current) {
      onTogglePlayPause(lectureId);
    }
  };
  stopReviewRef.current = stopReviewSequence;

  if (!lectureId) return null;

  const displayTime = formatExportTimestampMs(position) + ' / ' + formatExportTimestampMs(duration);
  const statusText =
    label ??
    `${playback.isPlaying ? 'Playing' : 'Paused'} ${formatExportTimestampMs(position)} · Saved audio moment`;

  const playControl = (
    <button
      type="button"
      aria-label={playback.isPlaying ? 'Pause audio' : 'Play audio'}
      onClick={() => {
        stopReviewSequence();
        onTogglePlayPause(lectureId);
      }}
      className="group -ml-2 inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
    >
      <span
        className="inline-flex size-7 items-center justify-center rounded-full transition-transform duration-150 ease-out group-active:scale-[0.95]"
        style={{
          backgroundColor: 'var(--accent)',
          color: 'var(--on-accent)',
        }}
      >
        <Icon name={playback.isPlaying ? 'pause' : 'play'} size={14} />
      </span>
    </button>
  );

  const rewindControl = (
    <CustomButton
      variant="icon"
      visualSize="sm"
      aria-label="Rewind 5 seconds"
      onClick={() => {
        stopReviewSequence();
        onSeek(lectureId, Math.max(0, position - 5_000));
      }}
    >
      <span className="text-[11px] font-semibold">−5</span>
    </CustomButton>
  );

  const sliderControl = (
    <div className={isCompact ? 'min-w-0 flex-1' : 'min-w-[76px] flex-1'}>
      <CustomSlider
        value={position}
        min={0}
        max={duration}
        ariaLabel="Audio position"
        ariaValueText={valueText}
        onChange={(nextMs) => setScrubPositionMs(nextMs)}
        onCommit={(nextMs) => {
          stopReviewSequence();
          setScrubPositionMs(null);
          onSeek(lectureId, nextMs);
        }}
        onCancel={() => setScrubPositionMs(null)}
      />
    </div>
  );

  const timeControl = (
    <span
      className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
      style={{ color: 'var(--text-secondary)' }}
    >
      {formatExportTimestampMs(position)} / {formatExportTimestampMs(duration)}
    </span>
  );

  const speedControl = (
    <CustomSelect
      id="playback-speed-select"
      ariaLabel="Playback speed"
      variant="ghost"
      value={String(playback.speed)}
      options={SPEED_OPTIONS}
      onChange={(val) => onChangeSpeed(Number(val))}
    />
  );

  const reviewControl =
    reviewSegments.length > 0 || isReviewingMarks ? (
      <CustomButton
        variant={isCompact ? 'icon' : 'secondary'}
        visualSize="sm"
        aria-label={isReviewingMarks ? 'Stop marked review clips' : 'Play marked review clips'}
        aria-pressed={isReviewingMarks}
        onClick={isReviewingMarks ? () => stopReviewSequence(true) : playReviewSegments}
      >
        {isCompact ? (
          <Icon name={isReviewingMarks ? 'stop' : 'bookmark'} size={14} />
        ) : (
          isReviewingMarks ? 'Stop review' : 'Review marks'
        )}
      </CustomButton>
    ) : null;

  const closeControl = (
    <CustomButton
      variant="icon"
      visualSize="sm"
      aria-label={embedded ? "Stop audio" : "Close audio player"}
      onClick={() => {
        stopReviewSequence();
        onClose();
      }}
    >
      <Icon name={embedded ? "stop" : "x"} size={16} />
    </CustomButton>
  );

  return (
    <div
      role="region"
      aria-label="Audio player"
      data-layout={isCompact ? 'mobile-two-row' : 'desktop-bar'}
      className={
        embedded
          ? 'flex min-h-[44px] flex-col gap-1'
          : isCompact
          ? 'kl-mobile-mini-player mx-3 mb-[calc(78px+env(safe-area-inset-bottom))] flex min-h-[94px] shrink-0 flex-col gap-1.5 rounded-[14px] px-2.5 py-1.5'
          : 'flex h-[52px] shrink-0 items-center gap-3 px-6'
      }
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: isCompact ? undefined : 'var(--bg-rail)',
        borderTop: isCompact ? undefined : '1px solid var(--border-hairline)',
      }}
    >
      {isCompact ? (
        <>
          <div
            data-audio-player-row="controls"
            className="flex min-h-11 w-full min-w-0 items-center gap-1.5"
          >
            {playControl}
            {rewindControl}
            {speedControl}
            <span className="min-w-0 flex-1" aria-hidden="true" />
            {reviewControl}
            {closeControl}
          </div>
          <div
            data-audio-player-row="seek"
            className="flex min-h-8 w-full min-w-0 items-center gap-2"
          >
            {sliderControl}
            {timeControl}
          </div>
        </>
      ) : (
        <>
          {playControl}
          {rewindControl}
          <span
            className="hidden max-w-[230px] shrink-0 truncate text-[12.5px] font-medium tabular-nums xl:inline"
            style={{ color: 'var(--text-primary)' }}
          >
            {statusText}
          </span>
          {sliderControl}
          {timeControl}
          {speedControl}
          {reviewControl}
          {closeControl}
        </>
      )}
    </div>
  );
}
