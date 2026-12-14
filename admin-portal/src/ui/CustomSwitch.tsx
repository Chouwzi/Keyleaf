import { useId, type ReactNode } from 'react';
import { cn } from './cn';

export type CustomSwitchProps = Readonly<{
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  labelSuffix?: ReactNode;
  description?: string;
  hideLabel?: boolean;
  disabled?: boolean;
  className?: string;
}>;

export function CustomSwitch({
  id,
  checked,
  onCheckedChange,
  label,
  labelSuffix,
  description,
  hideLabel = false,
  disabled = false,
  className,
}: CustomSwitchProps) {
  const autoId = useId();
  const labelId = `${id ?? autoId}-label`;

  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      {!hideLabel ? (
        <div className="flex min-w-0 flex-col">
          <div className="flex items-center gap-1.5">
            <span
              id={labelId}
              className="text-[13.5px] font-medium leading-[1.35]"
              style={{ color: 'var(--text-primary)' }}
            >
              {label}
            </span>
            {labelSuffix}
          </div>
          {description ? (
            <span
              className="mt-0.5 text-[12px] leading-[1.35]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {description}
            </span>
          ) : null}
        </div>
      ) : null}

      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={hideLabel ? undefined : labelId}
        aria-label={hideLabel ? label : undefined}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className="-my-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent disabled:cursor-not-allowed disabled:opacity-45"
      >
        <span
          aria-hidden="true"
          className="relative inline-flex h-[22px] w-[40px] items-center rounded-full transition-colors duration-150 ease-out"
          style={{
            backgroundColor: checked ? 'var(--accent)' : 'var(--toggle-off)',
          }}
        >
          <span
            className="inline-block size-[18px] rounded-full transition-transform duration-200 ease-out"
            style={{
              backgroundColor: 'var(--on-accent)',
              boxShadow: '0 1px 2px rgba(0, 0, 0, 0.16)',
              transform: checked ? 'translateX(20px)' : 'translateX(2px)',
            }}
          />
        </span>
      </button>
    </div>
  );
}
