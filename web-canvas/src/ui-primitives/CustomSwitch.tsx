import { useId } from 'react';
import { cn } from './cn';

export type CustomSwitchProps = Readonly<{
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
  className?: string;
}>;

export function CustomSwitch({
  id,
  checked,
  onCheckedChange,
  label,
  description,
  size = 'sm',
  disabled = false,
  className,
}: CustomSwitchProps) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = `${switchId}-label`;
  const descId = description ? `${switchId}-desc` : undefined;
  const isMd = size === 'md';

  const handleToggle = () => {
    if (!disabled) onCheckedChange(!checked);
  };

  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      <label
        htmlFor={switchId}
        className={cn(
          'flex min-w-0 flex-1 flex-col select-none',
          disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        )}
      >
        <span
          id={labelId}
          className="text-[13.5px] font-medium leading-[1.35]"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
        {description ? (
          <span
            id={descId}
            className="mt-0.5 text-[12px] leading-[1.35]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {description}
          </span>
        ) : null}
      </label>

      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descId}
        disabled={disabled}
        onClick={handleToggle}
        className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent disabled:opacity-45 disabled:cursor-not-allowed"
      >
        <span
          aria-hidden="true"
          className={cn(
            'relative inline-flex items-center rounded-full transition-colors duration-150 ease-out',
            isMd ? 'h-[24px] w-[42px]' : 'h-[22px] w-[40px]',
          )}
          style={{
            backgroundColor: checked ? 'var(--accent)' : 'var(--toggle-off)',
          }}
        >
          <span
            className={cn(
              'inline-block rounded-full transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)]',
              isMd ? 'size-[20px]' : 'size-[18px]',
            )}
            style={{
              backgroundColor: 'var(--on-accent)',
              boxShadow: '0 1px 2px rgba(0, 0, 0, 0.15)',
              transform: checked ? 'translateX(20px)' : 'translateX(2px)',
            }}
          />
        </span>
      </button>
    </div>
  );
}
