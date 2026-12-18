import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cn } from './cn';

export type FluidDropletOrbSize = 'sm' | 'md' | 'lg' | 'mobile-auth';
export type FluidDropletTheme = 'light' | 'dark';

export type FluidDropletOrbProps = Readonly<{
  size?: FluidDropletOrbSize;
  theme?: FluidDropletTheme;
  active?: boolean;
  audioLevel?: number;
  showRipples?: boolean;
  interactive?: boolean;
  /** Drop the white pedestal (background, border, shadow) and show only the droplet. */
  bare?: boolean;
  onClick?: () => void;
  children?: ReactNode;
  className?: string;
}>;

const NODE_COUNT = 24;
const SPLINE_TENSION = 0.28;
const BASE_BODY_RADIUS = 29;
const BASE_AURA_RADIUS = 31;

interface SizePreset {
  stagePx: number;
  pedestalPx: number;
  svgPx: number;
  innerInsetPx: number;
  outerInsetPx: number;
  defaultRipples: boolean;
}

const SIZE_PRESETS: Record<FluidDropletOrbSize, SizePreset> = {
  sm: {
    stagePx: 56,
    pedestalPx: 42,
    svgPx: 56,
    innerInsetPx: 4,
    outerInsetPx: 0,
    defaultRipples: false,
  },
  md: {
    stagePx: 108,
    pedestalPx: 72,
    svgPx: 100,
    innerInsetPx: 10,
    outerInsetPx: 0,
    defaultRipples: true,
  },
  lg: {
    stagePx: 124,
    pedestalPx: 84,
    svgPx: 116,
    innerInsetPx: 12,
    outerInsetPx: 2,
    defaultRipples: true,
  },
  'mobile-auth': {
    stagePx: 68,
    pedestalPx: 68,
    svgPx: 64,
    innerInsetPx: 4,
    outerInsetPx: 0,
    defaultRipples: false,
  },
};

export function buildClosedDropletSpline(
  radii: readonly number[],
  phaseShift = 0,
): string {
  const n = radii.length;
  if (n < 3) return '';
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < n; i += 1) {
    const angle = (i / n) * Math.PI * 2 + phaseShift;
    const r = radii[i]!;
    pts.push([Math.cos(angle) * r, Math.sin(angle) * r]);
  }

  let d = `M ${pts[0]![0].toFixed(2)} ${pts[0]![1].toFixed(2)}`;
  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n]!;
    const p1 = pts[i]!;
    const p2 = pts[(i + 1) % n]!;
    const p3 = pts[(i + 2) % n]!;
    const cp1x = p1[0] + (p2[0] - p0[0]) * SPLINE_TENSION;
    const cp1y = p1[1] + (p2[1] - p0[1]) * SPLINE_TENSION;
    const cp2x = p2[0] - (p3[0] - p1[0]) * SPLINE_TENSION;
    const cp2y = p2[1] - (p3[1] - p1[1]) * SPLINE_TENSION;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
  }
  return `${d} Z`;
}

const STATIC_BODY_PATH = buildClosedDropletSpline(
  new Array<number>(NODE_COUNT).fill(BASE_BODY_RADIUS),
  0,
);
const STATIC_AURA_PATH = buildClosedDropletSpline(
  new Array<number>(NODE_COUNT).fill(BASE_AURA_RADIUS),
  0.08,
);

function detectReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

interface OrbVisualPalette {
  rippleBorderInner: string;
  rippleBorderOuter: string;
  svgDropShadow: string;
  pedestalBg: string;
  pedestalBorder: string;
  pedestalShadow: string;
  bodyHighlightStop: string;
  bodyGlowStop: string;
  specTopStop: string;
  specTopOpacity: string;
  specBottomStop: string;
  auraInnerOpacity: string;
  auraOuterOpacity: string;
}

const DARK_SVG_DROP_SHADOWS: Record<FluidDropletOrbSize, string> = {
  sm: 'drop-shadow(0 5px 10px rgba(59, 130, 246, 0.42))',
  md: 'drop-shadow(0 10px 18px rgba(59, 130, 246, 0.38)) drop-shadow(0 2px 6px rgba(15, 23, 42, 0.45))',
  lg: 'drop-shadow(0 12px 22px rgba(59, 130, 246, 0.42)) drop-shadow(0 4px 8px rgba(15, 23, 42, 0.45))',
  'mobile-auth':
    'drop-shadow(0 12px 22px rgba(59, 130, 246, 0.42)) drop-shadow(0 4px 8px rgba(15, 23, 42, 0.45))',
};

const LIGHT_SVG_DROP_SHADOWS: Record<FluidDropletOrbSize, string> = {
  sm: 'drop-shadow(0 5px 8px rgba(37, 99, 235, 0.34))',
  md: 'drop-shadow(0 10px 14px rgba(37, 99, 235, 0.32)) drop-shadow(0 3px 5px rgba(15, 23, 42, 0.14))',
  lg: 'drop-shadow(0 12px 16px rgba(37, 99, 235, 0.32)) drop-shadow(0 4px 6px rgba(15, 23, 42, 0.14))',
  'mobile-auth':
    'drop-shadow(0 12px 16px rgba(37, 99, 235, 0.32)) drop-shadow(0 4px 6px rgba(15, 23, 42, 0.14))',
};

function resolveSvgDropShadow(isDark: boolean, size: FluidDropletOrbSize): string {
  return isDark ? DARK_SVG_DROP_SHADOWS[size] : LIGHT_SVG_DROP_SHADOWS[size];
}

function resolvePedestalShadow(isDark: boolean, size: FluidDropletOrbSize): string {
  if (isDark) {
    return size === 'sm'
      ? '0 6px 14px -4px rgba(0, 0, 0, 0.52), 0 0 18px -4px rgba(59, 130, 246, 0.24), inset 0 1px 1px rgba(147, 197, 253, 0.16)'
      : '0 16px 32px -10px rgba(0, 0, 0, 0.62), 0 0 28px -6px rgba(59, 130, 246, 0.26), inset 0 1px 1px rgba(147, 197, 253, 0.16)';
  }
  return size === 'sm'
    ? '0 6px 12px -4px rgba(15, 23, 42, 0.12), inset 0 1px 2px rgba(255, 255, 255, 0.9)'
    : '0 14px 28px -10px rgba(15, 23, 42, 0.14), 0 4px 10px -2px rgba(15, 23, 42, 0.06), inset 0 2px 4px rgba(255, 255, 255, 0.95)';
}

function resolveOrbPalette(isDark: boolean, size: FluidDropletOrbSize): OrbVisualPalette {
  const svgDropShadow = resolveSvgDropShadow(isDark, size);
  const pedestalShadow = resolvePedestalShadow(isDark, size);

  if (isDark) {
    return {
      rippleBorderInner: '1.5px solid rgba(96, 165, 250, 0.28)',
      rippleBorderOuter: '1.5px solid rgba(96, 165, 250, 0.14)',
      svgDropShadow,
      pedestalBg: 'rgba(22, 27, 38, 0.92)',
      pedestalBorder: '1px solid rgba(147, 197, 253, 0.16)',
      pedestalShadow,
      bodyHighlightStop: '#dbeafe',
      bodyGlowStop: '#bae6fd',
      specTopStop: '#dbeafe',
      specTopOpacity: '0.88',
      specBottomStop: '#bae6fd',
      auraInnerOpacity: '0.34',
      auraOuterOpacity: '0.08',
    };
  }

  return {
    rippleBorderInner: '1.5px solid rgba(37, 99, 235, 0.22)',
    rippleBorderOuter: '1.5px solid rgba(37, 99, 235, 0.12)',
    svgDropShadow,
    pedestalBg: 'var(--bg-elevated)',
    pedestalBorder: '1px solid var(--border-hairline)',
    pedestalShadow,
    bodyHighlightStop: '#eff6ff',
    bodyGlowStop: '#e0f2fe',
    specTopStop: '#eff6ff',
    specTopOpacity: '0.92',
    specBottomStop: '#e0f2fe',
    auraInnerOpacity: '0.28',
    auraOuterOpacity: '0.06',
  };
}

export function FluidDropletOrb({
  size = 'lg',
  theme = 'light',
  active = false,
  audioLevel = 0,
  showRipples,
  interactive = false,
  bare = false,
  onClick,
  children,
  className,
}: FluidDropletOrbProps) {
  const uid = useId().replace(/:/g, '');
  const preset = SIZE_PRESETS[size];
  const ripplesVisible = showRipples ?? preset.defaultRipples;
  const stageSizePx = ripplesVisible ? preset.stagePx : preset.pedestalPx;

  const [reducedMotion, setReducedMotion] = useState<boolean>(detectReducedMotion);

  const bodyPathRef = useRef<SVGPathElement | null>(null);
  const rimPathRef = useRef<SVGPathElement | null>(null);
  const auraPathRef = useRef<SVGPathElement | null>(null);
  const innerRippleRef = useRef<HTMLSpanElement | null>(null);
  const outerRippleRef = useRef<HTMLSpanElement | null>(null);

  const activeRef = useRef<boolean>(active);
  const audioLevelRef = useRef<number>(clampUnit(audioLevel));
  const previewUntilRef = useRef<number>(0);

  activeRef.current = active;
  audioLevelRef.current = clampUnit(audioLevel);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mql.matches);
    const handler = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    mql.addEventListener?.('change', handler);
    return () => mql.removeEventListener?.('change', handler);
  }, []);

  const triggerPreviewPulse = useCallback(() => {
    if (!reducedMotion) {
      previewUntilRef.current =
        (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 3200;
    }
    onClick?.();
  }, [onClick, reducedMotion]);

  const hasCustomChildren = children !== undefined && children !== null;

  useEffect(() => {
    if (hasCustomChildren || reducedMotion) {
      if (bodyPathRef.current) bodyPathRef.current.setAttribute('d', STATIC_BODY_PATH);
      if (rimPathRef.current) rimPathRef.current.setAttribute('d', STATIC_BODY_PATH);
      if (auraPathRef.current) auraPathRef.current.setAttribute('d', STATIC_AURA_PATH);
      return;
    }

    const radii = new Array<number>(NODE_COUNT).fill(BASE_BODY_RADIUS);
    const auraRadii = new Array<number>(NODE_COUNT).fill(BASE_AURA_RADIUS);
    let smoothed = 0.04;
    let rafId = 0;

    const tick = (now: number) => {
      const t = now * 0.001;
      const incomingLevel = audioLevelRef.current;
      const previewActive = now < previewUntilRef.current;
      let targetLevel = incomingLevel > 0.025 ? incomingLevel : 0.04;

      if (previewActive && incomingLevel <= 0.025) {
        const envelope =
          0.52 +
          0.24 * Math.sin(t * 5.2) +
          0.16 * Math.sin(t * 9.7 + 1.1) +
          0.08 * Math.cos(t * 14.3);
        targetLevel = Math.max(0.18, Math.min(1, envelope));
      }

      smoothed += (targetLevel - smoothed) * 0.16;

      if (innerRippleRef.current) {
        innerRippleRef.current.style.transform = `scale(${(1 + smoothed * 0.34).toFixed(3)})`;
        innerRippleRef.current.style.opacity = (0.32 + smoothed * 0.5).toFixed(3);
      }
      if (outerRippleRef.current) {
        outerRippleRef.current.style.transform = `scale(${(1 + smoothed * 0.52).toFixed(3)})`;
        outerRippleRef.current.style.opacity = (0.16 + smoothed * 0.4).toFixed(3);
      }

      for (let i = 0; i < NODE_COUNT; i += 1) {
        const theta = (i / NODE_COUNT) * Math.PI * 2;
        const waveA = Math.max(0, Math.sin(theta * 3 + t * 3.4));
        const waveB = Math.max(0, Math.sin(theta * 5 - t * 4.6 + 1.3));
        const waveC = Math.max(0, Math.cos(theta * 7 + t * 6.1 + 0.7));
        const idleRipple =
          0.65 * Math.sin(theta * 2 + t * 1.4) + 0.45 * Math.cos(theta * 3 - t * 1.1);

        const driven = incomingLevel > 0.025 || activeRef.current || previewActive;
        const lobeEnergy = driven
          ? smoothed * (0.45 + 0.55 * (0.5 * waveA + 0.35 * waveB + 0.25 * waveC))
          : 0;

        const outwardPush =
          lobeEnergy * 11.5 + smoothed * (3.2 * waveA + 2.4 * waveB + 1.6 * waveC);
        const targetR = BASE_BODY_RADIUS + idleRipple + outwardPush;
        const targetAuraR = 31.8 + idleRipple * 1.1 + outwardPush * 1.28;

        radii[i] = radii[i]! + (targetR - radii[i]!) * 0.22;
        auraRadii[i] = auraRadii[i]! + (targetAuraR - auraRadii[i]!) * 0.16;
      }

      const dBody = buildClosedDropletSpline(radii, 0);
      const dAura = buildClosedDropletSpline(auraRadii, 0.08);
      if (bodyPathRef.current) bodyPathRef.current.setAttribute('d', dBody);
      if (rimPathRef.current) rimPathRef.current.setAttribute('d', dBody);
      if (auraPathRef.current) auraPathRef.current.setAttribute('d', dAura);

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [hasCustomChildren, reducedMotion]);

  const palette = resolveOrbPalette(theme === 'dark', size);
  const childLevel = reducedMotion ? 0 : active ? Math.max(0.24, clampUnit(audioLevel)) : clampUnit(audioLevel);

  const innerContent = (
    <>
      {ripplesVisible ? (
        <>
          <span
            ref={outerRippleRef}
            aria-hidden="true"
            className="pointer-events-none absolute rounded-full transition-transform duration-150 ease-out"
            style={{
              inset: `${preset.outerInsetPx}px`,
              border: palette.rippleBorderOuter,
              transform: hasCustomChildren ? `scale(${(1 + childLevel * 0.4).toFixed(3)})` : undefined,
              opacity: hasCustomChildren ? Number((0.18 + childLevel * 0.36).toFixed(3)) : 0.22,
            }}
          />
          <span
            ref={innerRippleRef}
            aria-hidden="true"
            className="pointer-events-none absolute rounded-full transition-transform duration-150 ease-out"
            style={{
              inset: `${preset.innerInsetPx}px`,
              border: palette.rippleBorderInner,
              transform: hasCustomChildren ? `scale(${(1 + childLevel * 0.26).toFixed(3)})` : undefined,
              opacity: hasCustomChildren ? Number((0.34 + childLevel * 0.44).toFixed(3)) : 0.36,
            }}
          />
        </>
      ) : null}

      <div
        className="relative flex items-center justify-center overflow-visible rounded-full"
        style={
          size === 'mobile-auth' || bare
            ? {
                width: `${preset.pedestalPx}px`,
                height: `${preset.pedestalPx}px`,
                backgroundColor: 'transparent',
              }
            : {
                width: `${preset.pedestalPx}px`,
                height: `${preset.pedestalPx}px`,
                backgroundColor: palette.pedestalBg,
                border: palette.pedestalBorder,
                boxShadow: palette.pedestalShadow,
              }
        }
      >
        {hasCustomChildren ? (
          children
        ) : (
          <svg
            width={preset.svgPx}
            height={preset.svgPx}
            viewBox="-60 -60 120 120"
            aria-hidden="true"
            className="pointer-events-none overflow-visible select-none"
            style={{
              filter: palette.svgDropShadow,
              forcedColorAdjust: 'none',
              colorScheme: 'light',
            }}
          >
            <defs>
              <radialGradient id={`${uid}-body`} cx="35%" cy="28%" r="72%" fx="30%" fy="24%">
                <stop offset="0%" stopColor={palette.bodyHighlightStop} />
                <stop offset="20%" stopColor={palette.bodyGlowStop} />
                <stop offset="52%" stopColor="#60a5fa" />
                <stop offset="84%" stopColor="#2563eb" />
                <stop offset="100%" stopColor="#1d4ed8" />
              </radialGradient>
              <radialGradient id={`${uid}-aura`} cx="50%" cy="50%" r="50%">
                <stop offset="55%" stopColor="#60a5fa" stopOpacity={palette.auraInnerOpacity} />
                <stop offset="100%" stopColor="#2563eb" stopOpacity={palette.auraOuterOpacity} />
              </radialGradient>
              <linearGradient id={`${uid}-spec`} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor={palette.specTopStop} stopOpacity={palette.specTopOpacity} />
                <stop offset="100%" stopColor={palette.specBottomStop} stopOpacity="0" />
              </linearGradient>
              <radialGradient id={`${uid}-rim`} cx="50%" cy="85%" r="55%">
                <stop offset="0%" stopColor="#bfdbfe" stopOpacity="0.55" />
                <stop offset="70%" stopColor="#93c5fd" stopOpacity="0" />
              </radialGradient>
            </defs>
            <path ref={auraPathRef} fill={`url(#${uid}-aura)`} d={STATIC_AURA_PATH} />
            <path ref={bodyPathRef} fill={`url(#${uid}-body)`} d={STATIC_BODY_PATH} />
            <path ref={rimPathRef} fill={`url(#${uid}-rim)`} d={STATIC_BODY_PATH} />
            <ellipse
              cx="-8.5"
              cy="-12"
              rx="10"
              ry="5.5"
              transform="rotate(-24 -8.5 -12)"
              fill={`url(#${uid}-spec)`}
            />
            <ellipse
              cx="9"
              cy="14"
              rx="8.5"
              ry="3.5"
              transform="rotate(-18 9 14)"
              fill="#bfdbfe"
              fillOpacity="0.45"
            />
          </svg>
        )}
      </div>
    </>
  );

  const stageStyle = {
    width: `${stageSizePx}px`,
    height: `${stageSizePx}px`,
  };

  if (interactive) {
    const interactiveSizePx = Math.max(44, stageSizePx);
    return (
      <button
        type="button"
        data-testid="fluid-droplet-orb"
        data-orb-size={size}
        data-reduced-motion={reducedMotion ? 'true' : 'false'}
        aria-label="Preview voice monitor"
        onClick={triggerPreviewPulse}
        className={cn(
          'relative inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center overflow-visible rounded-full bg-transparent p-0 transition-transform duration-150 ease-out active:scale-[0.97]',
          className,
        )}
        style={{
          width: `${interactiveSizePx}px`,
          height: `${interactiveSizePx}px`,
        }}
      >
        {innerContent}
      </button>
    );
  }

  return (
    <div
      data-testid="fluid-droplet-orb"
      data-orb-size={size}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      aria-hidden={hasCustomChildren ? undefined : 'true'}
      className={cn('relative inline-flex shrink-0 items-center justify-center overflow-visible', className)}
      style={stageStyle}
    >
      {innerContent}
    </div>
  );
}
