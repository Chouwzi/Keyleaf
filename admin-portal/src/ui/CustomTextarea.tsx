import { forwardRef, type TextareaHTMLAttributes } from 'react';
import { cn } from './cn';

export interface CustomTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  id: string;
  label: string;
  helperText?: string;
  error?: string;
  monospace?: boolean;
}

export const CustomTextarea = forwardRef<HTMLTextAreaElement, CustomTextareaProps>(
  ({ id, label, helperText, error, monospace = false, className, rows = 3, ...props }, ref) => {
    const helperId = helperText ? `${id}-helper` : undefined;
    const errorId = error ? `${id}-error` : undefined;
    const describedBy = [helperId, errorId].filter(Boolean).join(' ') || undefined;

    return (
      <div className="flex w-full flex-col gap-1.5">
        <label
          htmlFor={id}
          className="text-[13px] font-medium leading-[1.35]"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </label>
        <textarea
          ref={ref}
          id={id}
          rows={rows}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy}
          className={cn(
            'min-h-[84px] w-full resize-y rounded-[8px] px-3 py-2.5 text-[13.5px] outline-none placeholder:text-[var(--text-muted)]',
            monospace && 'font-mono text-[12.5px] leading-[1.5]',
            className,
          )}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            color: 'var(--text-primary)',
            border: `1px solid ${error ? 'var(--danger-text)' : 'var(--border-hairline)'}`,
          }}
          {...props}
        />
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

CustomTextarea.displayName = 'CustomTextarea';
