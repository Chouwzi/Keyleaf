import type { ReactNode } from 'react';
import { cn } from './cn';

export interface FieldWrapperProps {
  id: string;
  label: string;
  helperText?: string;
  error?: string;
  hideLabelVisually?: boolean;
  className?: string;
  children: (describedBy: string | undefined) => ReactNode;
}

export function FieldWrapper({
  id,
  label,
  helperText,
  error,
  hideLabelVisually = false,
  className,
  children,
}: FieldWrapperProps) {
  const helperId = helperText ? `${id}-helper` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helperId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={cn('flex w-full flex-col gap-1.5', className)}>
      <label
        htmlFor={id}
        className={hideLabelVisually ? 'sr-only' : 'text-[13px] font-medium leading-[1.35]'}
        style={{ color: 'var(--text-primary)' }}
      >
        {label}
      </label>
      {children(describedBy)}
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
}
