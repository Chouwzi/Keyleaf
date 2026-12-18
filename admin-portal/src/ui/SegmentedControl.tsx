import type { CSSProperties, KeyboardEvent } from 'react';
import { cn } from './cn';
import { resolveArrowOptionIndex } from './optionNav';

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

function segmentPillStyle(active: boolean): CSSProperties {
  return {
    backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
    boxShadow: active ? '0 1px 2px rgba(15, 23, 42, 0.1)' : undefined,
  };
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  fullWidth = false,
  size = 'sm',
  className,
}: SegmentedControlProps<T>) {
  const onOptionKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const nextIdx = resolveArrowOptionIndex(event.key, index, options.length);
    if (nextIdx === null) return;
    event.preventDefault();
    const chosen = options[nextIdx];
    if (chosen) onChange(chosen.value);
  };

  const trackStyle: CSSProperties = {
    backgroundColor: 'var(--bg-subtle)',
    border: '1px solid var(--border-hairline)',
    ...(fullWidth
      ? { gridTemplateColumns: `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))` }
      : {}),
  };

  return (
    <div
      className={cn(
        fullWidth ? 'w-full' : 'inline-flex max-w-full',
        'kl-scroll-subtle overflow-x-auto rounded-[8px]',
        className,
      )}
    >
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className={cn(
          fullWidth ? 'grid w-full items-center' : 'inline-flex w-max items-center',
          'gap-0.5 rounded-[8px] p-[3px]',
        )}
        style={trackStyle}
      >
        {options.map((item, idx) => {
          const selected = item.value === value;
          return (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={item.ariaLabel}
              onClick={() => onChange(item.value)}
              onKeyDown={(e) => onOptionKey(e, idx)}
              className={cn(
                'inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0',
                size === 'sm' ? '-my-2' : '-my-1.5',
                fullWidth && 'w-full',
              )}
            >
              <span
                className={cn(
                  'inline-flex w-full items-center justify-center gap-1.5 rounded-[6px] font-medium whitespace-nowrap transition-colors duration-150',
                  size === 'sm' ? 'h-[28px] px-2.5 text-[12.5px]' : 'h-[32px] px-3 text-[13px]',
                )}
                style={segmentPillStyle(selected)}
              >
                <span>{item.label}</span>
                {item.badge !== undefined ? (
                  <span className="font-mono text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    {item.badge}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
