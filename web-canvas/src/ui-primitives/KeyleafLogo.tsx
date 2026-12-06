import { cn } from './cn';

/**
 * Exact Golden Ratio (phi = 1.61803398875) production vector path for
 * Concept 01: The Golden Keyleaf on a 512x512 viewBox.
 */
export const KEYLEAF_MARK_PATH =
  'M 44.197 306 A 261.803 261.803 0 0 1 306 44.197 L 429.607 44.197 A 38.197 38.197 0 0 1 467.803 82.393 L 467.803 206 A 261.803 261.803 0 0 1 206 467.803 L 112.805 467.803 A 14.59 14.59 0 0 1 102.488 442.897 L 255.911 289.474 A 61.803 61.803 0 1 0 222.526 256.089 L 69.103 409.512 A 14.59 14.59 0 0 1 44.197 399.195 Z';

export type KeyleafLogoProps = Readonly<{
  /** Rendered width and height of the square Golden Keyleaf mark in px. */
  size?: number;
  /** Whether to display the "Keyleaf" Title Case wordmark beside the mark. */
  showWordmark?: boolean;
  /** Brand token colors (#2563EB Light / #60A5FA Dark) or inherited monochrome currentColor. */
  tone?: 'brand' | 'monochrome';
  /** Mark the icon decorative (aria-hidden) when adjacent text already names Keyleaf. */
  decorative?: boolean;
  className?: string;
  wordmarkClassName?: string;
}>;

export function KeyleafLogo({
  size = 24,
  showWordmark = true,
  tone = 'brand',
  decorative = false,
  className,
  wordmarkClassName,
}: KeyleafLogoProps) {
  const markColor = tone === 'monochrome' ? 'currentColor' : 'var(--accent-text)';
  const wordmarkColor = tone === 'monochrome' ? 'currentColor' : 'var(--text-primary)';
  // Preserves Golden Ratio lockup geometry:
  // Visible mark spans 423.61/512 (~0.8274 * size); gap = mark / phi^2 (~0.316 * size);
  // wordmark cap-height = mark / phi (~0.72 * size font-size in IBM Plex Sans).
  const gapPx = Math.max(6, Math.round(size * 0.316));
  const wordmarkFontSizePx = Math.max(13, Math.round(size * 0.72 * 10) / 10);
  const isMarkHidden = showWordmark || decorative;

  const svgMark = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      className="shrink-0"
      aria-hidden={isMarkHidden ? 'true' : undefined}
      role={isMarkHidden ? undefined : 'img'}
      aria-label={isMarkHidden ? undefined : 'Keyleaf'}
    >
      {!isMarkHidden ? <title>Keyleaf</title> : null}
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
      <span
        className={cn('font-semibold leading-none tracking-[-0.028em]', wordmarkClassName)}
        style={{
          color: wordmarkColor,
          fontFamily: 'var(--font-sans)',
          fontSize: `${wordmarkFontSizePx}px`,
        }}
      >
        Keyleaf
      </span>
    </span>
  );
}
