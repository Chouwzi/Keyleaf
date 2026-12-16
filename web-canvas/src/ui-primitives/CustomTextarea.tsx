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
  ({ id, label, helperText, error, monospace = false, className, rows = 4, ...props }, ref) => {
    const helperId = helperText ? `${id}-helper` : undefined;
    const errorId = error ? `${id}-error` : undefined;
    const describedBy = [helperId, errorId].filter(Boolean).join(' ') || undefined;

    return (
      <div className="flex w-full flex-col gap-1.5">
        <label
          htmlFor={id}
          className="text-[14px] font-medium leading-[1.4]"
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
            'min-h-[88px] w-full resize-y rounded-[9px] px-3 py-2.5 text-[16px] min-[960px]:text-[14px] outline-none placeholder:text-[var(--text-muted)]',
            monospace && 'font-mono text-[16px] min-[960px]:text-[13px] leading-[1.55]',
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
