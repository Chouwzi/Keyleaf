import { forwardRef, type ButtonHTMLAttributes, type CSSProperties } from 'react';
import { cn } from './cn';

export type CustomButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'ghost'
  | 'danger'
  | 'danger-soft'
  | 'icon';

export type CustomButtonVisualSize = 'xs' | 'sm' | 'md' | 'lg';

export interface CustomButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: CustomButtonVariant;
  visualSize?: CustomButtonVisualSize;
  loading?: boolean;
}

type VariantTuple = readonly [bg: string, fg: string, border: string, hover: string];

const VARIANT_TABLE: Record<CustomButtonVariant, VariantTuple> = {
  primary: ['var(--accent)', 'var(--on-accent)', 'transparent', 'group-hover:bg-[var(--accent-hover)]'],
  secondary: ['var(--bg-subtle)', 'var(--text-primary)', 'var(--border-hairline)', 'group-hover:bg-[var(--border-hairline)]'],
  outline: ['var(--bg-canvas)', 'var(--text-primary)', 'var(--border-hairline)', 'group-hover:bg-[var(--bg-subtle)]'],
  ghost: ['transparent', 'var(--text-secondary)', 'transparent', 'group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]'],
  danger: ['var(--danger)', 'var(--on-accent)', 'transparent', 'group-hover:opacity-90'],
  'danger-soft': ['var(--danger-soft)', 'var(--danger-text)', 'transparent', 'group-hover:opacity-85'],
  icon: ['transparent', 'var(--text-secondary)', 'transparent', 'group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]'],
};

const SIZE_SPECS: Record<CustomButtonVisualSize, readonly [textCls: string, iconCls: string]> = {
  xs: ['h-[28px] rounded-[7px] px-2.5 text-[12px] gap-1.5', 'size-[28px] rounded-[7px] p-0'],
  sm: ['h-[32px] rounded-[8px] px-3 text-[12.5px] gap-1.5', 'size-[32px] rounded-[8px] p-0'],
  md: ['h-[36px] rounded-[8px] px-3.5 text-[13px] gap-2', 'size-[36px] rounded-[8px] p-0'],
  lg: ['h-[40px] rounded-[9px] px-4 text-[13.5px] gap-2', 'size-[40px] rounded-[9px] p-0'],
};

function resolveSurfaceStyle(variant: CustomButtonVariant, extra?: CSSProperties): CSSProperties {
  const [backgroundColor, color, borderColor] = VARIANT_TABLE[variant];
  return { backgroundColor, color, border: `1px solid ${borderColor}`, ...extra };
}

export const CustomButton = forwardRef<HTMLButtonElement, CustomButtonProps>(
  (
    {
      variant = 'secondary',
      visualSize = 'md',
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
    const [, , , hoverClass] = VARIANT_TABLE[variant];
    const [textCls, iconCls] = SIZE_SPECS[visualSize];
    const hasHiddenClass = Boolean(className && /(?:^|\s)hidden(?:\s|$)/.test(className));

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        aria-busy={loading ? 'true' : undefined}
        className={cn(
          'group min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 select-none',
          !hasHiddenClass && 'inline-flex',
          'disabled:cursor-not-allowed disabled:opacity-45',
          className,
        )}
        {...props}
      >
        <span
          className={cn(
            'inline-flex items-center justify-center font-medium whitespace-nowrap transition-[background-color,color,opacity,transform] duration-150 ease-out group-active:scale-[0.98] group-disabled:active:scale-100',
            variant === 'icon' ? iconCls : textCls,
            className?.includes('w-full') && 'w-full',
            hoverClass,
          )}
          style={resolveSurfaceStyle(variant, style)}
        >
          {children}
        </span>
      </button>
    );
  },
);

CustomButton.displayName = 'CustomButton';
