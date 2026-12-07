import { useEffect, useRef, useState } from 'react';
import { sampleLiveAcousticFrame } from '../bridge-client';
import type { AppTheme } from '../bridge-client/types';

export type FluidVisualizerVariant = 'hero' | 'panel' | 'compact' | 'inline';

export type FluidSoundVisualizerProps = Readonly<{
  active: boolean;
  rmsDb: number;
  theme: AppTheme;
  variant?: FluidVisualizerVariant;
  previewUntilMs?: number;
}>;

const NODE_COUNT = 24;
const SPLINE_TENSION = 0.28;
const STITCH_BASE_RADIUS = 29;
const STITCH_AURA_BASE_RADIUS = 31.8;
const AURA_PHASE_SHIFT_RAD = 0.08;
const EMPTY_BANDS: readonly number[] = [];

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function detectReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function isPreviewWindowActive(previewUntilMs: number, rafNowMs: number): boolean {
  if (!Number.isFinite(previewUntilMs) || previewUntilMs <= 0) return false;
  // Support both performance.now() timestamps and Date.now() epoch timestamps.
  if (previewUntilMs > 1_000_000_000_000) {
    return Date.now() < previewUntilMs;
  }
  return rafNowMs < previewUntilMs;
}

function computeDropletKinematics(
  baseRadius: number,
  bands: readonly number[],
  energy: number,
  phaseSec: number,
): { bodyRadii: number[]; auraRadii: number[] } {
  const safeBase = Math.max(1, Number.isFinite(baseRadius) ? baseRadius : STITCH_BASE_RADIUS);
  const unitScale = safeBase / STITCH_BASE_RADIUS;
  const auraBaseRadius = safeBase * (STITCH_AURA_BASE_RADIUS / STITCH_BASE_RADIUS);
  const clampedEnergy = clampUnit(energy);

  let bandMin = Infinity;
  let bandMax = -Infinity;
  const bandCount = bands.length;
  for (let b = 0; b < bandCount; b += 1) {
    const v = clampUnit(bands[b] ?? 0);
    if (v < bandMin) bandMin = v;
    if (v > bandMax) bandMax = v;
  }
  const hasDistinctBands = bandCount > 0 && bandMax > 0.01 && bandMax - bandMin > 0.015;

  const bodyRadii: number[] = [];
  const auraRadii: number[] = [];
  const halfNodes = NODE_COUNT / 2;

  for (let i = 0; i < NODE_COUNT; i += 1) {
    const theta = (i / NODE_COUNT) * Math.PI * 2;
    const waveA = Math.max(0, Math.sin(theta * 3 + phaseSec * 3.4));
    const waveB = Math.max(0, Math.sin(theta * 5 - phaseSec * 4.6 + 1.3));
    const waveC = Math.max(0, Math.cos(theta * 7 + phaseSec * 6.1 + 0.7));
    const idleRipple =
      (0.65 * Math.sin(theta * 2 + phaseSec * 1.4) +
        0.45 * Math.cos(theta * 3 - phaseSec * 1.1)) *
      unitScale;

    let binEnergy = 0;
    if (hasDistinctBands) {
      // Smooth mirrored interpolation across each semicircle maps every frequency band
      // around the full 360-degree perimeter while keeping the droplet centered on its pedestal.
      const semiPhase = (i % halfNodes) / halfNodes;
      const mirrorT = semiPhase <= 0.5 ? semiPhase * 2 : (1 - semiPhase) * 2;
      const bandPos = mirrorT * (bandCount - 1);
      const lowIdx = Math.floor(bandPos);
      const highIdx = Math.min(bandCount - 1, lowIdx + 1);
      const frac = bandPos - lowIdx;
      const lowVal = clampUnit(bands[lowIdx] ?? 0);
      const highVal = clampUnit(bands[highIdx] ?? 0);
      binEnergy = lowVal + (highVal - lowVal) * frac;
    } else if (clampedEnergy > 0.025) {
      binEnergy = clampedEnergy * (0.45 + 0.55 * (0.5 * waveA + 0.35 * waveB + 0.25 * waveC));
    }

    const outwardPush =
      (binEnergy * 11.5 + clampedEnergy * (3.2 * waveA + 2.4 * waveB + 1.6 * waveC)) * unitScale;

    bodyRadii.push(safeBase + idleRipple + outwardPush);
    auraRadii.push(auraBaseRadius + idleRipple * 1.1 + outwardPush * 1.28);
  }

  return { bodyRadii, auraRadii };
}

export function computeOrganicDropletRadii(
  baseRadius: number,
  bands: readonly number[],
  energy: number,
  phaseSec: number,
): number[] {
  return computeDropletKinematics(baseRadius, bands, energy, phaseSec).bodyRadii;
}

interface Point2D {
  x: number;
  y: number;
}

function radiiToPoints(cx: number, cy: number, radii: readonly number[], phaseShift = 0): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < radii.length; i += 1) {
    const theta = (i / radii.length) * Math.PI * 2 + phaseShift;
    const r = radii[i]!;
    pts.push({
      x: cx + Math.cos(theta) * r,
      y: cy + Math.sin(theta) * r,
    });
  }
  return pts;
}

function traceClosedCatmullRom(ctx: CanvasRenderingContext2D, pts: readonly Point2D[]): void {
  const n = pts.length;
  if (n < 3) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);

  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n]!;
    const p1 = pts[i]!;
    const p2 = pts[(i + 1) % n]!;
    const p3 = pts[(i + 2) % n]!;

    const cp1x = p1.x + (p2.x - p0.x) * SPLINE_TENSION;
    const cp1y = p1.y + (p2.y - p0.y) * SPLINE_TENSION;
    const cp2x = p2.x - (p3.x - p1.x) * SPLINE_TENSION;
    const cp2y = p2.y - (p3.y - p1.y) * SPLINE_TENSION;

    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
  }
  ctx.closePath();
}

interface VariantDimensions {
  boxPx: number;
  baseRadius: number;
  shadowBlur: number;
  shadowOffsetY: number;
}

// Generous canvas headroom: boxPx >= (baseRadius + maxOutwardPush) * 2 + aura/shadow padding
// so peak 360-degree outward lobes never clip into square canvas edges.
const VARIANT_DIMENSIONS: Record<FluidVisualizerVariant, VariantDimensions> = {
  hero: { boxPx: 136, baseRadius: 28, shadowBlur: 12, shadowOffsetY: 6 },
  panel: { boxPx: 116, baseRadius: 24, shadowBlur: 10, shadowOffsetY: 5 },
  compact: { boxPx: 72, baseRadius: 14, shadowBlur: 7, shadowOffsetY: 4 },
  inline: { boxPx: 44, baseRadius: 9, shadowBlur: 3.5, shadowOffsetY: 1.5 },
};

export function FluidSoundVisualizer({
  active,
  rmsDb,
  theme,
  variant = 'panel',
  previewUntilMs = 0,
}: FluidSoundVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rmsRef = useRef<number>(rmsDb);
  const activeRef = useRef<boolean>(active);
  const themeRef = useRef<AppTheme>(theme);
  const previewUntilRef = useRef<number>(previewUntilMs);

  const [reducedMotion, setReducedMotion] = useState<boolean>(detectReducedMotion);

  rmsRef.current = rmsDb;
  activeRef.current = active;
  themeRef.current = theme;
  previewUntilRef.current = previewUntilMs;

  const { boxPx, baseRadius, shadowBlur, shadowOffsetY } = VARIANT_DIMENSIONS[variant];
  const auraBaseRadius = baseRadius * (STITCH_AURA_BASE_RADIUS / STITCH_BASE_RADIUS);

  const radiiRef = useRef<number[]>(new Array<number>(NODE_COUNT).fill(baseRadius));
  const auraRadiiRef = useRef<number[]>(new Array<number>(NODE_COUNT).fill(auraBaseRadius));
  const smoothedEnergyRef = useRef<number>(0);
  const rafIdRef = useRef<number>(0);
  const startLoopRef = useRef<(() => void) | null>(null);
  const paintRestingRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mql.matches);
    const handler = (event: MediaQueryListEvent) => setReducedMotion(event.matches);
    mql.addEventListener?.('change', handler);
    return () => mql.removeEventListener?.('change', handler);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(boxPx * dpr);
    canvas.height = Math.round(boxPx * dpr);

    radiiRef.current = new Array<number>(NODE_COUNT).fill(baseRadius);
    auraRadiiRef.current = new Array<number>(NODE_COUNT).fill(auraBaseRadius);
    smoothedEnergyRef.current = 0;

    const paintDroplet = (
      currentRadii: readonly number[],
      currentAuraRadii: readonly number[],
      energyLevel: number,
    ) => {
      const isDark = themeRef.current === 'dark';

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, boxPx, boxPx);

      const unitScale = baseRadius / STITCH_BASE_RADIUS;
      const cx = boxPx / 2;
      const cy = boxPx / 2 - (reducedMotion ? 0 : energyLevel * 1.8 * unitScale);

      let sumR = 0;
      let maxBodyR = baseRadius;
      let maxAuraR = auraBaseRadius;
      for (let i = 0; i < currentRadii.length; i += 1) {
        const r = currentRadii[i]!;
        const ar = currentAuraRadii[i]!;
        sumR += r;
        if (r > maxBodyR) maxBodyR = r;
        if (ar > maxAuraR) maxAuraR = ar;
      }
      const avgR = sumR / currentRadii.length;
      const gradR = Math.max(avgR, maxBodyR * 0.92);

      // 1. Outer translucent cobalt aura layer (matches Stitch dropletAuraGrad, +0.08 rad phase shift)
      const auraPts = radiiToPoints(cx, cy, currentAuraRadii, AURA_PHASE_SHIFT_RAD);
      traceClosedCatmullRom(ctx, auraPts);
      const auraGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, maxAuraR);
      auraGrad.addColorStop(0, isDark ? 'rgba(96, 165, 250, 0.34)' : 'rgba(96, 165, 250, 0.28)');
      auraGrad.addColorStop(0.55, isDark ? 'rgba(96, 165, 250, 0.30)' : 'rgba(96, 165, 250, 0.28)');
      auraGrad.addColorStop(1, isDark ? 'rgba(37, 99, 235, 0.08)' : 'rgba(37, 99, 235, 0.06)');
      ctx.fillStyle = auraGrad;
      ctx.fill();

      // 2. Primary Stitch 5-stop glossy 3D cobalt droplet body with soft drop shadow
      const mainPts = radiiToPoints(cx, cy, currentRadii, 0);
      ctx.save();
      ctx.shadowColor = isDark ? 'rgba(37, 99, 235, 0.44)' : 'rgba(37, 99, 235, 0.34)';
      ctx.shadowBlur = shadowBlur;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = shadowOffsetY;
      traceClosedCatmullRom(ctx, mainPts);
      const bodyGrad = ctx.createRadialGradient(
        cx - gradR * 0.36,
        cy - gradR * 0.46,
        gradR * 0.04,
        cx - gradR * 0.28,
        cy - gradR * 0.38,
        gradR * 1.44,
      );
      bodyGrad.addColorStop(0, '#ffffff');
      bodyGrad.addColorStop(0.2, '#dbeafe');
      bodyGrad.addColorStop(0.52, '#60a5fa');
      bodyGrad.addColorStop(0.84, '#2563eb');
      bodyGrad.addColorStop(1, '#1d4ed8');
      ctx.fillStyle = bodyGrad;
      ctx.fill();
      ctx.restore();

      // 3. Lower rim bounce & glossy specular highlights clipped cleanly inside morphed body
      ctx.save();
      traceClosedCatmullRom(ctx, mainPts);
      ctx.clip();

      const rimGrad = ctx.createRadialGradient(
        cx,
        cy + avgR * 0.72,
        0,
        cx,
        cy + avgR * 0.72,
        maxBodyR * 1.12,
      );
      rimGrad.addColorStop(0, 'rgba(191, 219, 254, 0.55)');
      rimGrad.addColorStop(0.7, 'rgba(147, 197, 253, 0)');
      ctx.fillStyle = rimGrad;
      ctx.fillRect(0, 0, boxPx, boxPx);

      const specUnit = (baseRadius + (avgR - baseRadius) * 0.25) / STITCH_BASE_RADIUS;

      // Upper-left specular ellipse
      ctx.save();
      ctx.translate(cx - 8.5 * specUnit, cy - 12 * specUnit);
      ctx.rotate((-24 * Math.PI) / 180);
      const specRx = 10 * specUnit;
      const specRy = 5.5 * specUnit;
      const specGrad = ctx.createLinearGradient(0, -specRy, 0, specRy);
      specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
      specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = specGrad;
      ctx.beginPath();
      ctx.ellipse(0, 0, specRx, specRy, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Lower-right caustic reflection ellipse
      ctx.save();
      ctx.translate(cx + 9 * specUnit, cy + 14 * specUnit);
      ctx.rotate((-18 * Math.PI) / 180);
      ctx.fillStyle = 'rgba(191, 219, 254, 0.45)';
      ctx.beginPath();
      ctx.ellipse(0, 0, 8.5 * specUnit, 3.5 * specUnit, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.restore();
    };

    const paintResting = () => {
      radiiRef.current.fill(baseRadius);
      auraRadiiRef.current.fill(auraBaseRadius);
      smoothedEnergyRef.current = 0;
      paintDroplet(radiiRef.current, auraRadiiRef.current, 0);
    };
    paintRestingRef.current = paintResting;

    // Strictly honor prefers-reduced-motion: render clean static glossy orb, zero RAF loop.
    if (reducedMotion) {
      startLoopRef.current = null;
      paintResting();
      return () => {
        paintRestingRef.current = null;
      };
    }

    const tick = (now: number) => {
      const phaseSec = now * 0.001;
      const isLive = activeRef.current;
      const isPreview = isPreviewWindowActive(previewUntilRef.current, now);

      let targetRadii: number[];
      let targetAuraRadii: number[];

      if (isLive || isPreview) {
        const sample = isLive
          ? sampleLiveAcousticFrame(rmsRef.current, true, phaseSec)
          : { bands: EMPTY_BANDS, energy: 0, active: false, timestampMs: now };

        const hasLiveSignal = isLive && sample.energy > 0.025;
        let targetEnergy = hasLiveSignal ? sample.energy : 0.04;
        let activeBands: readonly number[] = hasLiveSignal ? sample.bands : EMPTY_BANDS;

        if (isPreview && !hasLiveSignal) {
          const voiceEnv =
            0.52 +
            0.24 * Math.sin(phaseSec * 5.2) +
            0.16 * Math.sin(phaseSec * 9.7 + 1.1) +
            0.08 * Math.cos(phaseSec * 14.3);
          targetEnergy = Math.max(0.18, Math.min(1, voiceEnv));
          activeBands = EMPTY_BANDS;
        }

        smoothedEnergyRef.current += (targetEnergy - smoothedEnergyRef.current) * 0.16;
        const kinematics = computeDropletKinematics(
          baseRadius,
          activeBands,
          smoothedEnergyRef.current,
          phaseSec,
        );
        targetRadii = kinematics.bodyRadii;
        targetAuraRadii = kinematics.auraRadii;
      } else {
        // Smoothly settle back into resting glossy droplet after recording or preview ends.
        smoothedEnergyRef.current += (0 - smoothedEnergyRef.current) * 0.16;
        targetRadii = new Array<number>(NODE_COUNT).fill(baseRadius);
        targetAuraRadii = new Array<number>(NODE_COUNT).fill(auraBaseRadius);
      }

      const currentRadii = radiiRef.current;
      const currentAuraRadii = auraRadiiRef.current;
      let maxDelta = smoothedEnergyRef.current;

      for (let i = 0; i < NODE_COUNT; i += 1) {
        currentRadii[i] = currentRadii[i]! + (targetRadii[i]! - currentRadii[i]!) * 0.22;
        currentAuraRadii[i] =
          currentAuraRadii[i]! + (targetAuraRadii[i]! - currentAuraRadii[i]!) * 0.16;
        const bodyDiff = Math.abs(currentRadii[i]! - baseRadius);
        const auraDiff = Math.abs(currentAuraRadii[i]! - auraBaseRadius);
        if (bodyDiff > maxDelta) maxDelta = bodyDiff;
        if (auraDiff > maxDelta) maxDelta = auraDiff;
      }

      paintDroplet(currentRadii, currentAuraRadii, smoothedEnergyRef.current);

      if (!isLive && !isPreview && maxDelta < 0.08) {
        paintResting();
        rafIdRef.current = 0;
        return;
      }

      rafIdRef.current = requestAnimationFrame(tick);
    };

    const ensureLoop = () => {
      if (rafIdRef.current !== 0) return;
      rafIdRef.current = requestAnimationFrame(tick);
    };
    startLoopRef.current = ensureLoop;

    paintResting();
    if (activeRef.current || isPreviewWindowActive(previewUntilRef.current, getNowMs())) {
      ensureLoop();
    }

    return () => {
      startLoopRef.current = null;
      paintRestingRef.current = null;
      if (rafIdRef.current !== 0) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, [auraBaseRadius, baseRadius, boxPx, reducedMotion, shadowBlur, shadowOffsetY]);

  useEffect(() => {
    if (reducedMotion) {
      paintRestingRef.current?.();
      return;
    }
    if (active || isPreviewWindowActive(previewUntilMs, getNowMs())) {
      startLoopRef.current?.();
    } else if (rafIdRef.current === 0) {
      paintRestingRef.current?.();
    }
  }, [active, previewUntilMs, reducedMotion, theme]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="fluid-sound-visualizer"
      aria-hidden="true"
      className="pointer-events-none shrink-0 select-none overflow-visible"
      style={{ width: `${boxPx}px`, height: `${boxPx}px` }}
    />
  );
}
