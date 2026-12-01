import { forwardRef, type ButtonHTMLAttributes, type CSSProperties } from 'react';
import { cn } from './cn';

export type CustomButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon';
export type CustomButtonSize = 'md' | 'sm';

export interface CustomButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: CustomButtonVariant;
  size?: CustomButtonSize;
  loading?: boolean;
}

const VARIANT_STYLES: Record<CustomButtonVariant, CSSProperties> = {
  primary: {
    backgroundColor: 'var(--accent)',
    color: 'var(--on-accent)',
    border: '1px solid transparent',
  },
  secondary: {
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-strong)',
  },
  ghost: {
    backgroundColor: 'transparent',
    color: 'var(--text-primary)',
    border: '1px solid transparent',
  },
  danger: {
    backgroundColor: 'var(--danger)',
    color: '#ffffff',
    border: '1px solid transparent',
  },
  icon: {
    backgroundColor: 'transparent',
    color: 'var(--text-secondary)',
    border: '1px solid transparent',
  },
};

export const CustomButton = forwardRef<HTMLButtonElement, CustomButtonProps>(
  (
    {
      variant = 'secondary',
      size = 'md',
      loading = false,
      disabled = false,
      type = 'button',
      className,
      style,
      children,
      ...props
    },
    ref,
  ) => {
    const isDisabled = disabled || loading;
    const isIcon = variant === 'icon';

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading ? 'true' : undefined}
        className={cn(
          'inline-flex shrink-0 items-center justify-center gap-2 rounded-lg text-[14px] font-medium whitespace-nowrap select-none',
          'transition-transform duration-150 ease-out active:scale-[0.98]',
          'disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
          isIcon
            ? 'size-11 min-h-[44px] min-w-[44px] p-0 hover:bg-[var(--bg-subtle)]'
            : size === 'sm'
              ? 'min-h-[44px] min-w-[44px] px-3'
              : 'min-h-[44px] min-w-[44px] px-4',
          variant === 'ghost' && 'hover:bg-[var(--bg-subtle)]',
          className,
        )}
        style={{
          ...VARIANT_STYLES[variant],
          ...style,
        }}
        {...props}
      >
        {children}
      </button>
    );
  },
);

CustomButton.displayName = 'CustomButton';
