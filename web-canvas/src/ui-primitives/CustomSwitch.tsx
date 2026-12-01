import { useId } from 'react';
import { cn } from './cn';

export interface CustomSwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  className?: string;
}

export function CustomSwitch({
  id,
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  className,
}: CustomSwitchProps) {
  const autoId = useId();
  const labelId = `${id ?? autoId}-label`;

  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      <div className="flex min-w-0 flex-col">
        <span
          id={labelId}
          className="text-[14px] font-medium leading-[1.4]"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
        {description ? (
          <span className="text-[12px] leading-[1.4]" style={{ color: 'var(--text-secondary)' }}>
            {description}
          </span>
        ) : null}
      </div>

      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg disabled:opacity-45 disabled:cursor-not-allowed"
      >
        <span
          aria-hidden="true"
          className="relative inline-flex h-[22px] w-[40px] items-center rounded-full transition-colors duration-150 ease-out"
          style={{
            backgroundColor: checked ? 'var(--accent)' : 'var(--bg-subtle)',
            border: checked ? '1px solid transparent' : '1px solid var(--border-strong)',
          }}
        >
          <span
            className="inline-block size-4 rounded-full transition-transform duration-150 ease-out"
            style={{
              backgroundColor: checked ? '#ffffff' : 'var(--text-secondary)',
              transform: checked ? 'translateX(19px)' : 'translateX(3px)',
            }}
          />
        </span>
      </button>
    </div>
  );
}
