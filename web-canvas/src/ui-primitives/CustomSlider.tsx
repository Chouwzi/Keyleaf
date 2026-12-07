import { useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from './cn';

export interface CustomSliderProps {
  value: number;
  min?: number;
  max: number;
  stepMs?: number;
  largeStepMs?: number;
  ariaLabel: string;
  ariaValueText: string;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  onCancel?: () => void;
  disabled?: boolean;
  className?: string;
}

export function CustomSlider({
  value,
  min = 0,
  max,
  stepMs = 5000,
  largeStepMs = 15000,
  ariaLabel,
  ariaValueText,
  onChange,
  onCommit,
  onCancel,
  disabled = false,
  className,
}: CustomSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const safeMax = Math.max(min + 1, max);
  const clamped = Math.min(safeMax, Math.max(min, value));
  const ratio = (clamped - min) / (safeMax - min);

  const valueFromPointer = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return clamped;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return clamped;
    const rawRatio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(min + rawRatio * (safeMax - min));
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const next = valueFromPointer(event.clientX);
    onChange(next);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || !draggingRef.current) return;
    const next = valueFromPointer(event.clientX);
    onChange(next);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const next = valueFromPointer(event.clientX);
    onCommit?.(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let next: number | null = null;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        next = Math.max(min, clamped - stepMs);
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        next = Math.min(safeMax, clamped + stepMs);
        break;
      case 'PageDown':
        next = Math.max(min, clamped - largeStepMs);
        break;
      case 'PageUp':
        next = Math.min(safeMax, clamped + largeStepMs);
        break;
      case 'Home':
        next = min;
        break;
      case 'End':
        next = safeMax;
        break;
    }
    if (next !== null) {
      event.preventDefault();
      onChange(next);
      onCommit?.(next);
    }
  };

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={safeMax}
      aria-valuenow={clamped}
      aria-valuetext={ariaValueText}
      aria-disabled={disabled ? 'true' : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        draggingRef.current = false;
        onCancel?.();
      }}
      onKeyDown={handleKeyDown}
      className={cn(
        'relative flex min-h-[44px] w-full cursor-pointer items-center overflow-x-clip px-2 select-none',
        disabled && 'opacity-45 cursor-not-allowed',
        className,
      )}
      style={{ touchAction: 'none' }}
    >
      <div ref={trackRef} className="relative flex w-full items-center">
        <div
          className="relative h-[6px] w-full overflow-hidden rounded-full"
          style={{
            backgroundColor: 'var(--bg-subtle)',
          }}
        >
          <div
            className="h-full w-full origin-left rounded-full"
            style={{
              backgroundColor: 'var(--accent)',
              transform: `scaleX(${ratio})`,
            }}
          />
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            transform: `translateX(${ratio * 100}%)`,
          }}
        >
          <div
            className="absolute top-1/2 -left-2 size-4 -translate-y-1/2 rounded-full transition-transform duration-150 ease-out"
            style={{
              backgroundColor: 'var(--accent)',
              border: '2px solid var(--bg-card)',
              boxShadow: '0 1px 4px rgba(15, 23, 42, 0.22)',
            }}
          />
        </div>
      </div>
    </div>
  );
}
