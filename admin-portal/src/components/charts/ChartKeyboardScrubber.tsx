import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';

export interface ChartKeyboardScrubberProps {
  ariaLabel: string;
  count: number;
  buttonText: string;
  onSelectIndex: Dispatch<SetStateAction<number | null>>;
}

export function ChartKeyboardScrubber({
  ariaLabel,
  count,
  buttonText,
  onSelectIndex,
}: ChartKeyboardScrubberProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (count <= 0) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      onSelectIndex((prev) => (prev === null ? 0 : Math.min(count - 1, prev + 1)));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onSelectIndex((prev) => (prev === null ? count - 1 : Math.max(0, prev - 1)));
    } else if (event.key === 'Escape') {
      onSelectIndex(null);
    }
  };

  return (
    <button
      type="button"
      onKeyDown={handleKeyDown}
      onFocus={() => onSelectIndex((prev) => (prev === null ? Math.max(0, count - 1) : prev))}
      aria-label={ariaLabel}
      className="sr-only focus:not-sr-only focus:mb-2 focus:inline-flex focus:min-h-[44px] focus:items-center focus:rounded-[6px] focus:px-3 focus:py-1 focus:text-[12px]"
      style={{
        backgroundColor: 'var(--bg-subtle)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      {buttonText}
    </button>
  );
}
