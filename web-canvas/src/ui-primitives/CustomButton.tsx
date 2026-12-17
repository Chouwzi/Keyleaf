import { forwardRef, type ButtonHTMLAttributes, type CSSProperties } from 'react';
import { cn } from './cn';

export type CustomButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'ghost'
  | 'danger'
  | 'icon';
export type CustomButtonSize = 'md' | 'sm';
export type CustomButtonVisualSize = 'xs' | 'sm' | 'md' | 'lg';

export interface CustomButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: CustomButtonVariant;
  size?: CustomButtonSize;
  /** Renders a transparent 44px+ UX-6 hit box wrapping a sleek Stitch-sized visual pill. */
  visualSize?: CustomButtonVisualSize;
  pillClassName?: string;
  loading?: boolean;
}

const VARIANT_STYLES: Record<CustomButtonVariant, CSSProperties> = {
  primary: {
    backgroundColor: 'var(--accent)',
    color: 'var(--on-accent)',
    border: '1px solid transparent',
  },
  secondary: {
    backgroundColor: 'var(--bg-subtle)',
    color: 'var(--text-primary)',
    border: '1px solid transparent',
  },
  outline: {
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-control)',
  },
  ghost: {
    backgroundColor: 'transparent',
    color: 'var(--text-secondary)',
    border: '1px solid transparent',
  },
  danger: {
    backgroundColor: 'var(--danger)',
    color: 'var(--on-accent)',
    border: '1px solid transparent',
  },
  icon: {
    backgroundColor: 'transparent',
    color: 'var(--text-secondary)',
    border: '1px solid transparent',
  },
};

const VARIANT_HOVER_CLASS: Record<CustomButtonVariant, string> = {
  primary: 'hover:bg-[var(--accent-hover)]',
  secondary: 'hover:bg-[var(--border-hairline)]',
  outline: 'hover:bg-[var(--bg-subtle)]',
  ghost: 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
  danger: 'hover:opacity-92',
  icon: 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
};

const GROUP_HOVER_CLASS: Record<CustomButtonVariant, string> = {
  primary: 'group-hover:bg-[var(--accent-hover)]',
  secondary: 'group-hover:bg-[var(--border-hairline)]',
  outline: 'group-hover:bg-[var(--bg-subtle)]',
  ghost: 'group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]',
  danger: 'group-hover:opacity-92',
  icon: 'group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]',
};

const VISUAL_SIZE_CLASS: Record<CustomButtonVisualSize, string> = {
  xs: 'h-[28px] rounded-[7px] px-2.5 text-[12px] gap-1.5',
  sm: 'h-[32px] rounded-[8px] px-3 text-[12.5px] gap-1.5',
  md: 'h-[36px] rounded-[8px] px-3.5 text-[13px] gap-2',
  lg: 'h-[40px] rounded-[9px] px-4 text-[13.5px] gap-2',
};

const VISUAL_ICON_SIZE_CLASS: Record<CustomButtonVisualSize, string> = {
  xs: 'size-[28px] rounded-[7px] p-0',
  sm: 'size-[32px] rounded-[8px] p-0',
  md: 'size-[36px] rounded-[8px] p-0',
  lg: 'size-[40px] rounded-[10px] p-0',
};

export const CustomButton = forwardRef<HTMLButtonElement, CustomButtonProps>(
  (
    {
      variant = 'secondary',
      size = 'md',
      visualSize,
      pillClassName,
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

    if (visualSize) {
      return (
        <button
          ref={ref}
          type={type}
          disabled={isDisabled}
          aria-busy={loading ? 'true' : undefined}
          className={cn(
            'kl-hit-target-btn group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 select-none',
            'disabled:opacity-45 disabled:cursor-not-allowed',
            className,
          )}
          {...props}
        >
          <span
            className={cn(
              'kl-hit-target-pill inline-flex items-center justify-center font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-150 ease-out group-active:scale-[0.98] group-disabled:active:scale-100',
              isIcon ? VISUAL_ICON_SIZE_CLASS[visualSize] : VISUAL_SIZE_CLASS[visualSize],
              className?.includes('w-full') && 'w-full',
              GROUP_HOVER_CLASS[variant],
              pillClassName,
            )}
            style={{
              ...VARIANT_STYLES[variant],
              ...style,
            }}
          >
            {children}
          </span>
        </button>
      );
    }

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading ? 'true' : undefined}
        className={cn(
          'inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg text-[14px] font-medium whitespace-nowrap select-none',
          'transition-[background-color,color,opacity,transform] duration-150 ease-out active:scale-[0.98]',
          'disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
          isIcon
            ? 'size-11 min-h-[44px] min-w-[44px] p-0'
            : size === 'sm'
              ? 'min-h-[44px] min-w-[44px] px-3 text-[13px]'
              : 'min-h-[44px] min-w-[44px] px-4',
          VARIANT_HOVER_CLASS[variant],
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
