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
      <div className="flex w-full flex-col gap-1.5">
        <label
          htmlFor={id}
          className={cn(
            hideLabelVisually ? 'sr-only' : 'text-[14px] font-medium leading-[1.4]',
          )}
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </label>
        <div
          className="kl-focus-ring flex min-h-[44px] w-full items-center rounded-[9px] transition-colors duration-150"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: `1px solid ${error ? 'var(--danger-text)' : 'var(--border-hairline)'}`,
          }}
        >
          <input
            ref={ref}
            id={id}
            type={effectiveType}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={describedBy}
            className={cn(
              'kl-input-bare min-h-[44px] w-full flex-1 bg-transparent px-3 py-2 text-[16px] min-[960px]:text-[14px] outline-none placeholder:text-[var(--text-muted)]',
              monospace && 'font-mono text-[16px] min-[960px]:text-[13px]',
              className,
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
              className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-r-lg hover:bg-[var(--bg-subtle)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name={revealed ? 'eye-off' : 'eye'} size={18} />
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
