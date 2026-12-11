import type { KeyboardEvent } from 'react';
import { cn } from './cn';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  ariaLabel?: string;
  badge?: string | number;
}

export type SegmentedControlProps<T extends string> = Readonly<{
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  fullWidth?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}>;

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  fullWidth = false,
  size = 'sm',
  className,
}: SegmentedControlProps<T>) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (options.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + options.length) % options.length;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const target = options[nextIndex];
      if (target) onChange(target.value);
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        fullWidth ? 'grid w-full items-center' : 'inline-flex items-center',
        'gap-0.5 rounded-[8px] p-[3px]',
        className,
      )}
      style={{
        backgroundColor: 'var(--bg-subtle)',
        border: '1px solid var(--border-hairline)',
        gridTemplateColumns: fullWidth
          ? `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))`
          : undefined,
      }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={opt.ariaLabel}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={cn(
              'inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0',
              size === 'sm' ? '-my-2' : '-my-1.5',
              fullWidth && 'w-full',
            )}
          >
            <span
              className={cn(
                'inline-flex w-full items-center justify-center gap-1.5 rounded-[6px] font-medium whitespace-nowrap transition-colors duration-150',
                size === 'sm' ? 'h-[28px] px-2.5 text-[12.5px]' : 'h-[32px] px-3 text-[13px]',
              )}
              style={{
                backgroundColor: active ? 'var(--bg-canvas)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                boxShadow: active ? '0 1px 2px rgba(15, 23, 42, 0.08)' : undefined,
              }}
            >
              <span>{opt.label}</span>
              {opt.badge !== undefined ? (
                <span
                  className="font-mono text-[11px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {opt.badge}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
