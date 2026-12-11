import { forwardRef, useState, type InputHTMLAttributes } from 'react';
import { cn } from './cn';
import { Icon } from './Icon';

export interface CustomInputProps extends InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  helperText?: string;
  error?: string;
  revealToggle?: boolean;
  monospace?: boolean;
  hideLabelVisually?: boolean;
  leadingIcon?: 'search' | 'lock';
}

export const CustomInput = forwardRef<HTMLInputElement, CustomInputProps>(
  (
    {
      id,
      label,
      helperText,
      error,
      revealToggle = false,
      monospace = false,
      hideLabelVisually = false,
      leadingIcon,
      type = 'text',
      className,
      ...props
    },
    ref,
  ) => {
    const [revealed, setRevealed] = useState(false);
    const effectiveType = revealToggle ? (revealed ? 'text' : 'password') : type;
    const helperId = helperText ? `${id}-helper` : undefined;
    const errorId = error ? `${id}-error` : undefined;
    const describedBy = [helperId, errorId].filter(Boolean).join(' ') || undefined;

    return (
      <div className={cn('flex w-full flex-col gap-1.5', className)}>
        <label
          htmlFor={id}
          className={cn(
            hideLabelVisually ? 'sr-only' : 'text-[13px] font-medium leading-[1.35]',
          )}
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </label>
        <div
          className="kl-focus-ring flex min-h-[44px] w-full items-center rounded-[8px] transition-colors duration-150"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: `1px solid ${error ? 'var(--danger-text)' : 'var(--border-hairline)'}`,
          }}
        >
          {leadingIcon ? (
            <span
              className="inline-flex shrink-0 items-center pl-3"
              style={{ color: 'var(--text-muted)' }}
            >
              <Icon name={leadingIcon} size={16} />
            </span>
          ) : null}
          <input
            ref={ref}
            id={id}
            type={effectiveType}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={describedBy}
            className={cn(
              'kl-input-bare min-h-[44px] w-full flex-1 bg-transparent px-3 py-2 text-[13.5px] outline-none placeholder:text-[var(--text-muted)]',
              leadingIcon && 'pl-2',
              monospace && 'font-mono text-[12.5px] tabular-nums',
            )}
            style={{ color: 'var(--text-primary)' }}
            {...props}
          />
          {revealToggle ? (
            <button
              type="button"
              onClick={() => setRevealed((prev) => !prev)}
              aria-pressed={revealed}
              aria-label={revealed ? 'Hide value' : 'Show value'}
              className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-r-[8px] hover:bg-[var(--bg-subtle)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name={revealed ? 'eye-off' : 'eye'} size={17} />
            </button>
          ) : null}
        </div>
        {helperText ? (
          <p id={helperId} className="m-0 text-[12px] leading-[1.4]" style={{ color: 'var(--text-secondary)' }}>
            {helperText}
          </p>
        ) : null}
        {error ? (
          <p
            id={errorId}
            role="alert"
            className="m-0 text-[12px] font-medium leading-[1.4]"
            style={{ color: 'var(--danger-text)' }}
          >
            {error}
          </p>
        ) : null}
      </div>
    );
  },
);

CustomInput.displayName = 'CustomInput';
