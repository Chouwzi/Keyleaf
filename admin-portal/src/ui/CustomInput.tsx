import { forwardRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { cn } from './cn';
import { FieldWrapper } from './FieldWrapper';
import { Icon } from './Icon';

export interface CustomInputProps extends InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  labelSuffix?: ReactNode;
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
      labelSuffix,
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
    const inputType = revealToggle ? (revealed ? 'text' : 'password') : type;

    return (
      <FieldWrapper
        id={id}
        label={label}
        labelSuffix={labelSuffix}
        helperText={helperText}
        error={error}
        hideLabelVisually={hideLabelVisually}
        className={className}
      >
        {(describedBy) => (
          <div
            className="kl-focus-ring flex min-h-[44px] w-full items-center rounded-[8px] transition-colors duration-150"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: `1px solid ${error ? 'var(--danger-text)' : 'var(--border-hairline)'}`,
            }}
          >
            {leadingIcon ? (
              <span className="inline-flex shrink-0 items-center pl-3" style={{ color: 'var(--text-muted)' }}>
                <Icon name={leadingIcon} size={16} />
              </span>
            ) : null}
            <input
              ref={ref}
              id={id}
              type={inputType}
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
                className="inline-flex size-11 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-r-[8px] border-0 bg-transparent hover:bg-[var(--bg-subtle)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Icon name={revealed ? 'eye-off' : 'eye'} size={17} />
              </button>
            ) : null}
          </div>
        )}
      </FieldWrapper>
    );
  },
);

CustomInput.displayName = 'CustomInput';
