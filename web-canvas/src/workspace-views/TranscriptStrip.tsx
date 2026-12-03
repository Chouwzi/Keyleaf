import type { AppTheme } from '../bridge-client/types';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export interface TranscriptStripProps {
  visible: boolean;
  text: string;
  active?: boolean;
  rmsDb?: number;
  theme?: AppTheme;
}

export function TranscriptStrip({
  visible,
  text,
  active = true,
  rmsDb = -48,
  theme = 'light',
}: TranscriptStripProps) {
  if (!visible) return null;

  const display = text.trim().length > 0 ? text.trim() : 'Listening quietly...';

  return (
    <div
      aria-label="Live audio text"
      aria-live="polite"
      className="flex h-[44px] shrink-0 items-center gap-2.5 px-4"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-sidebar)',
        borderTop: '1px solid var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      <FluidSoundVisualizer active={active} rmsDb={rmsDb} theme={theme} variant="inline" />
      <span
        data-testid="live-transcript-text"
        className="min-w-0 flex-1 truncate text-[13px] leading-none"
      >
        {display}
      </span>
    </div>
  );
}
