import { cn } from './cn';

export const KEYLEAF_MARK_PATH =
  'M 44.197 306 A 261.803 261.803 0 0 1 306 44.197 L 429.607 44.197 A 38.197 38.197 0 0 1 467.803 82.393 L 467.803 206 A 261.803 261.803 0 0 1 206 467.803 L 112.805 467.803 A 14.59 14.59 0 0 1 102.488 442.897 L 255.911 289.474 A 61.803 61.803 0 1 0 222.526 256.089 L 69.103 409.512 A 14.59 14.59 0 0 1 44.197 399.195 Z';

export type KeyleafLogoProps = Readonly<{
  size?: number;
  showWordmark?: boolean;
  subtitle?: string;
  tone?: 'brand' | 'monochrome';
  className?: string;
}>;

export function KeyleafLogo({
  size = 24,
  showWordmark = true,
  subtitle,
  tone = 'brand',
  className,
}: KeyleafLogoProps) {
  const markColor = tone === 'monochrome' ? 'currentColor' : 'var(--accent-text)';
  const wordmarkColor = tone === 'monochrome' ? 'currentColor' : 'var(--text-primary)';
  const gapPx = Math.max(8, Math.round(size * 0.34));
  const wordmarkFontSizePx = Math.max(14, Math.round(size * 0.72 * 10) / 10);

  const svgMark = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      className="shrink-0"
      aria-hidden={showWordmark ? 'true' : undefined}
      role={showWordmark ? undefined : 'img'}
      aria-label={showWordmark ? undefined : 'Keyleaf'}
    >
      {!showWordmark ? <title>Keyleaf</title> : null}
      <path d={KEYLEAF_MARK_PATH} fill={markColor} />
    </svg>
  );

  if (!showWordmark) {
    return (
      <span
        data-brand-logo="keyleaf"
        className={cn('inline-flex shrink-0 items-center justify-center', className)}
      >
        {svgMark}
      </span>
    );
  }

  return (
    <span
      data-brand-logo="keyleaf"
      className={cn('inline-flex shrink-0 items-center select-none', className)}
      style={{ gap: `${gapPx}px` }}
    >
      {svgMark}
      <span className="flex flex-col">
        <span
          className="font-semibold leading-none tracking-[-0.028em]"
          style={{
            color: wordmarkColor,
            fontFamily: 'var(--font-sans)',
            fontSize: `${wordmarkFontSizePx}px`,
          }}
        >
          Keyleaf
        </span>
        {subtitle ? (
          <span
            className="mt-0.5 text-[11px] font-medium leading-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            {subtitle}
          </span>
        ) : null}
      </span>
    </span>
  );
}
