import { useRef, type KeyboardEvent } from 'react';
import { cn } from './cn';

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  ariaLabel?: string;
  badge?: string | number;
}

export type SegmentedControlSize = 'sm' | 'md' | 'lg';

export type SegmentedControlProps<T extends string> = Readonly<{
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  size?: SegmentedControlSize;
  className?: string;
}>;

const TRACK_SIZE_CLASS: Record<SegmentedControlSize, string> = {
  sm: 'rounded-[8px] p-[3px]',
  md: 'rounded-[10px] p-1',
  lg: 'rounded-[12px] p-1',
};

const PILL_SIZE_CLASS: Record<SegmentedControlSize, string> = {
  sm: 'h-[28px] rounded-[6px] px-2.5 text-[12.5px]',
  md: 'h-[34px] rounded-[7px] px-3 text-[13px]',
  lg: 'h-[38px] rounded-[8px] px-3 text-[13.5px]',
};

const HIT_MARGIN_CLASS: Record<SegmentedControlSize, string> = {
  sm: '-my-2',
  md: '-my-[5px]',
  lg: '-my-[3px]',
};

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  size = 'sm',
  className,
}: SegmentedControlProps<T>) {
  const isFullWidth = fullWidth || Boolean(className?.includes('w-full'));
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = options.findIndex((opt) => opt.value === value);
  const focusableIndex = activeIndex >= 0 ? activeIndex : 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled || options.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const target = options[nextIndex];
      if (target) {
        onChange(target.value);
        buttonRefs.current[nextIndex]?.focus();
      }
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled ? 'true' : undefined}
      className={cn(
        isFullWidth ? 'grid w-full items-center' : 'inline-flex items-center',
        'gap-0.5',
        TRACK_SIZE_CLASS[size],
        disabled && 'opacity-60',
        className,
      )}
      style={{
        backgroundColor: 'var(--bg-subtle)',
        gridTemplateColumns: isFullWidth
          ? `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))`
          : undefined,
      }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(node) => {
              buttonRefs.current[idx] = node;
            }}
            type="button"
            role="radio"
            disabled={disabled}
            tabIndex={disabled ? -1 : idx === focusableIndex ? 0 : -1}
            aria-checked={active}
            aria-label={opt.ariaLabel}
            onClick={() => {
              if (!disabled) onChange(opt.value);
            }}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={cn(
              'group inline-flex min-h-[44px] min-w-[44px] items-center justify-center border-0 bg-transparent p-0',
              disabled ? 'cursor-not-allowed' : 'cursor-pointer',
              HIT_MARGIN_CLASS[size],
              isFullWidth ? 'w-full' : undefined,
            )}
          >
            <span
              className={cn(
                'inline-flex w-full items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors duration-150',
                PILL_SIZE_CLASS[size],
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
