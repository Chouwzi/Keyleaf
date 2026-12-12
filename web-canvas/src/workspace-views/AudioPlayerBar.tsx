import { useEffect, useState } from 'react';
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
  onTogglePlayPause: (lectureId: string) => void;
  onSeek: (lectureId: string, positionMs: number) => void;
  onChangeSpeed: (speed: number) => void;
  onClose: () => void;
}>;

const SPEED_OPTIONS = [
  { value: '1', label: '1.0x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '2', label: '2.0x' },
] as const;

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

  useEffect(() => {
    if (!runtime) return;
    setTelemetry(runtime.getLatestTelemetry('playback'));
    return runtime.observeTelemetryKind('playback', (payload) => {
      setTelemetry(payload);
    });
  }, [runtime]);

  useEffect(() => {
    setScrubPositionMs(null);
  }, [playback.lectureId]);

  if (!playback.lectureId) return null;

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

  const displayTime = formatExportTimestampMs(position) + ' / ' + formatExportTimestampMs(duration);
  const statusText =
    label ??
    `${playback.isPlaying ? 'Playing' : 'Paused'} ${formatExportTimestampMs(position)} · Saved audio moment`;

  return (
    <div
      role="region"
      aria-label="Audio player"
      data-layout={isCompact ? 'mobile-pill' : 'desktop-bar'}
      className={
        embedded
          ? 'flex min-h-[44px] items-center gap-1'
          : isCompact
          ? 'kl-mobile-mini-player mx-3 mb-1.5 flex min-h-[54px] shrink-0 items-center gap-2 rounded-[14px] px-2.5 py-1'
          : 'flex h-[52px] shrink-0 items-center gap-3 px-6'
      }
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: isCompact ? undefined : 'var(--bg-rail)',
        borderTop: isCompact ? undefined : '1px solid var(--border-hairline)',
      }}
    >
      <button
        type="button"
        aria-label={playback.isPlaying ? 'Pause audio' : 'Play audio'}
        onClick={() => onTogglePlayPause(lectureId)}
        className={`group inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 ${embedded ? '' : '-ml-2'}`}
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

      {!isCompact ? (
        <span
          className="hidden max-w-[230px] shrink-0 truncate text-[12.5px] font-medium tabular-nums lg:inline"
          style={{ color: 'var(--text-primary)' }}
        >
          {statusText}
        </span>
      ) : null}

      <div className={embedded ? 'kl-dock-player-track min-w-10 flex-1' : 'min-w-[76px] flex-1'}>
        <CustomSlider
          value={position}
          min={0}
          max={duration}
          ariaLabel="Audio position"
          ariaValueText={valueText}
          onChange={(nextMs) => setScrubPositionMs(nextMs)}
          onCommit={(nextMs) => {
            setScrubPositionMs(null);
            onSeek(lectureId, nextMs);
          }}
          onCancel={() => setScrubPositionMs(null)}
        />
        {embedded ? (
          <span className="kl-dock-player-time block text-center font-mono text-[12px] tabular-nums text-[var(--text-secondary)]">
            {displayTime}
          </span>
        ) : null}
      </div>

      {!embedded ? (
        <span className="shrink-0 font-mono text-[12px] font-medium tabular-nums text-[var(--text-secondary)]">
          {displayTime}
        </span>
      ) : null}

      <CustomSelect
        id="playback-speed-select"
        ariaLabel="Playback speed"
        variant="ghost"
        value={String(playback.speed)}
        options={SPEED_OPTIONS}
        onChange={(val) => onChangeSpeed(Number(val))}
      />

      <CustomButton
        variant="icon"
        visualSize="sm"
        aria-label={embedded ? "Stop audio" : "Close audio player"}
        onClick={onClose}
      >
        <Icon name={embedded ? "stop" : "x"} size={16} />
      </CustomButton>
    </div>
  );
}
