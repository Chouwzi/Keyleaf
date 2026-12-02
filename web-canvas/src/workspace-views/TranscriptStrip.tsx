import { Icon } from '../ui-primitives';

export interface TranscriptStripProps {
  visible: boolean;
  text: string;
}

export function TranscriptStrip({ visible, text }: TranscriptStripProps) {
  if (!visible) return null;

  const display = text.trim().length > 0 ? text.trim() : 'Listening quietly...';

  return (
    <div
      aria-label="Live audio text"
      aria-live="polite"
      className="flex h-[40px] shrink-0 items-center gap-2.5 px-4"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-sidebar)',
        borderTop: '1px solid var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      <span className="shrink-0" style={{ color: 'var(--accent-text)' }}>
        <Icon name="mic" size={16} />
      </span>
      <span
        data-testid="live-transcript-text"
        className="min-w-0 flex-1 truncate text-[13px] leading-none"
      >
        {display}
      </span>
    </div>
  );
}
