import { useEffect, useState } from 'react';
import type { AppTheme, PlaybackProgress } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { CustomButton, CustomSelect, CustomSlider, Icon } from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export interface AudioPlayerBarProps {
  playback: PlaybackProgress;
  theme?: AppTheme;
  onTogglePlayPause: (lectureId: string) => void;
  onSeek: (lectureId: string, positionMs: number) => void;
  onChangeSpeed: (speed: number) => void;
  onClose: () => void;
}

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
  theme = 'light',
  onTogglePlayPause,
  onSeek,
  onChangeSpeed,
  onClose,
}: AudioPlayerBarProps) {
  const [scrubPositionMs, setScrubPositionMs] = useState<number | null>(null);

  useEffect(() => {
    setScrubPositionMs(null);
  }, [playback.lectureId]);

  if (!playback.lectureId) return null;

  const lectureId = playback.lectureId;
  const duration = Math.max(1000, playback.durationMs);
  const livePosition = Math.min(duration, Math.max(0, playback.positionMs));
  const position =
    scrubPositionMs !== null ? Math.min(duration, Math.max(0, scrubPositionMs)) : livePosition;
  const valueText = `${spokenTime(position)} of ${spokenTime(duration)}`;

  return (
    <div
      role="region"
      aria-label="Audio player"
      className="flex min-h-[56px] shrink-0 items-center gap-3 px-4 py-1.5"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-elevated)',
        borderTop: '1px solid var(--border-hairline)',
      }}
    >
      <FluidSoundVisualizer
        active={playback.isPlaying}
        rmsDb={playback.isPlaying ? -20 : -60}
        theme={theme}
        variant="inline"
      />

      <CustomButton
        variant="icon"
        aria-label={playback.isPlaying ? 'Pause audio' : 'Play audio'}
        onClick={() => onTogglePlayPause(lectureId)}
      >
        <Icon name={playback.isPlaying ? 'pause' : 'play'} size={18} />
      </CustomButton>

      <div className="min-w-[80px] flex-1">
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
      </div>

      <span
        className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
        style={{ color: 'var(--text-secondary)' }}
      >
        {formatTimestampMs(position)} / {formatTimestampMs(duration)}
      </span>

      <CustomSelect
        id="playback-speed-select"
        ariaLabel="Playback speed"
        value={String(playback.speed)}
        options={SPEED_OPTIONS}
        onChange={(val) => onChangeSpeed(Number(val))}
      />

      <CustomButton variant="icon" aria-label="Close audio player" onClick={onClose}>
        <Icon name="x" size={18} />
      </CustomButton>
    </div>
  );
}
