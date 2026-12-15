import type { CSSProperties, ReactNode } from 'react';
import { cn } from './cn';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

const TONE_STYLES: Record<BadgeTone, CSSProperties> = {
  neutral: {
    backgroundColor: 'var(--bg-subtle)',
    color: 'var(--text-secondary)',
    border: '1px solid var(--border-hairline)',
  },
  accent: {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-text)',
    border: '1px solid transparent',
  },
  success: {
    backgroundColor: 'var(--success-soft)',
    color: 'var(--success-text)',
    border: '1px solid transparent',
  },
  warning: {
    backgroundColor: 'var(--warning-soft)',
    color: 'var(--warning-text)',
    border: '1px solid transparent',
  },
  danger: {
    backgroundColor: 'var(--danger-soft)',
    color: 'var(--danger-text)',
    border: '1px solid transparent',
  },
};

export interface BadgeProps {
  tone?: BadgeTone;
  dot?: boolean;
  mono?: boolean;
  className?: string;
  children: ReactNode;
}

export function Badge({
  tone = 'neutral',
  dot = false,
  mono = false,
  className,
  children,
}: BadgeProps) {
  const dotColor =
    tone === 'success'
      ? 'var(--success)'
      : tone === 'warning'
        ? 'var(--warning)'
        : tone === 'danger'
          ? 'var(--danger)'
          : tone === 'accent'
            ? 'var(--accent)'
            : 'var(--text-muted)';

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-[6px] px-2 py-0.5 text-[11.5px] font-medium leading-[1.35] whitespace-nowrap',
        mono && 'font-mono tabular-nums',
        className,
      )}
      style={TONE_STYLES[tone]}
    >
      {dot ? (
        <span
          aria-hidden="true"
          className="inline-block size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
        />
      ) : null}
      {children}
    </span>
  );
}
