import { forwardRef, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { cn } from './cn';
import { FieldWrapper } from './FieldWrapper';

export interface CustomTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  id: string;
  label: string;
  labelSuffix?: ReactNode;
  helperText?: string;
  error?: string;
  monospace?: boolean;
}

export const CustomTextarea = forwardRef<HTMLTextAreaElement, CustomTextareaProps>(
  ({ id, label, labelSuffix, helperText, error, monospace = false, className, rows = 3, ...props }, ref) => (
    <FieldWrapper id={id} label={label} labelSuffix={labelSuffix} helperText={helperText} error={error}>
      {(describedBy) => (
        <textarea
          ref={ref}
          id={id}
          rows={rows}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy}
          className={cn(
            'kl-scroll-subtle min-h-[84px] w-full resize-y rounded-[8px] px-3 py-2.5 text-[13.5px] outline-none placeholder:text-[var(--text-muted)]',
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
      )}
    </FieldWrapper>
  ),
);

CustomTextarea.displayName = 'CustomTextarea';
