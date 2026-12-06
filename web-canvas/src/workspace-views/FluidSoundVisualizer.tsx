import { useEffect, useRef } from 'react';
import { sampleLiveAcousticFrame } from '../bridge-client';
import type { AppTheme } from '../bridge-client/types';

export type FluidVisualizerVariant = 'hero' | 'panel' | 'compact' | 'inline';

export type FluidSoundVisualizerProps = Readonly<{
  active: boolean;
  rmsDb: number;
  theme: AppTheme;
  variant?: FluidVisualizerVariant;
}>;

const NODE_COUNT = 10;

export function computeOrganicDropletRadii(
  baseRadius: number,
  bands: readonly number[],
  energy: number,
  phaseSec: number,
): number[] {
  const b0 = ((bands[0] ?? 0) + (bands[1] ?? 0)) * 0.5;
  const bMid = ((bands[2] ?? 0) + (bands[3] ?? 0) + (bands[4] ?? 0)) / 3;
  const bHigh = ((bands[5] ?? 0) + (bands[6] ?? 0) + (bands[7] ?? 0)) / 3;

  const radii: number[] = [];
  const volumeScale = 1 + energy * 0.24 + b0 * 0.12;

  for (let i = 0; i < NODE_COUNT; i += 1) {
    const theta = (i / NODE_COUNT) * Math.PI * 2;
    const bandVal = bands[i % bands.length] ?? 0;

    // Natural surface-tension resting asymmetry (pebble-droplet on glass, never a sharp teardrop)
    const restOrganic =
      1 +
      0.048 * Math.sin(theta * 2 + 0.55) +
      0.034 * Math.cos(theta * 3 - 0.85) +
      0.018 * Math.sin(theta * 4 + 1.4);

    // Sound-reactive multi-lobe fluid undulation
    const dynamicWave =
      b0 * 0.14 * Math.sin(theta * 2 + phaseSec * 2.3) +
      bMid * 0.17 * Math.cos(theta * 3 - phaseSec * 3.4 + 0.7) +
      bHigh * 0.09 * Math.sin(theta * 5 + phaseSec * 5.1) +
      bandVal * 0.11 * Math.cos(theta * 4 + phaseSec * 2.8 + i);

    const idleBreath = 0.018 * Math.sin(phaseSec * 1.6 + theta * 2);
    const r = baseRadius * (restOrganic * volumeScale + dynamicWave + idleBreath);
    radii.push(Math.max(baseRadius * 0.58, r));
  }

  return radii;
}

interface Point2D {
  x: number;
  y: number;
}

function radiiToPoints(cx: number, cy: number, radii: readonly number[], rotationRad = 0): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < radii.length; i += 1) {
    const theta = (i / radii.length) * Math.PI * 2 + rotationRad;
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

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;

    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
  }
  ctx.closePath();
}

const VARIANT_DIMENSIONS: Record<FluidVisualizerVariant, { boxPx: number; baseRadius: number }> = {
  hero: { boxPx: 116, baseRadius: 29 },
  panel: { boxPx: 100, baseRadius: 25 },
  compact: { boxPx: 50, baseRadius: 14 },
  inline: { boxPx: 32, baseRadius: 10 },
};

export function FluidSoundVisualizer({
  active,
  rmsDb,
  theme,
  variant = 'panel',
}: FluidSoundVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rmsRef = useRef<number>(rmsDb);
  const activeRef = useRef<boolean>(active);
  const themeRef = useRef<AppTheme>(theme);

  rmsRef.current = rmsDb;
  activeRef.current = active;
  themeRef.current = theme;

  const { boxPx, baseRadius } = VARIANT_DIMENSIONS[variant];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(boxPx * dpr);
    canvas.height = Math.round(boxPx * dpr);

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const currentRadii = computeOrganicDropletRadii(
      baseRadius,
      [0, 0, 0, 0, 0, 0, 0, 0],
      0,
      0,
    );
    const velocities = new Array<number>(NODE_COUNT).fill(0);
    let smoothedEnergy = 0;

    const renderSingleFrame = (phaseSec: number) => {
      const isDark = themeRef.current === 'dark';
      const isLive = activeRef.current && !reducedMotion;
      const sample = sampleLiveAcousticFrame(rmsRef.current, isLive, phaseSec);
      const targetRadii = computeOrganicDropletRadii(
        baseRadius,
        sample.bands,
        sample.energy,
        phaseSec,
      );

      smoothedEnergy += (sample.energy - smoothedEnergy) * 0.18;

      for (let i = 0; i < NODE_COUNT; i += 1) {
        const diff = targetRadii[i]! - currentRadii[i]!;
        velocities[i] = velocities[i]! * 0.76 + diff * 0.21;
        currentRadii[i] = currentRadii[i]! + velocities[i]!;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, boxPx, boxPx);

      const cx = boxPx / 2;
      const cy = boxPx / 2;
      const driftRot = reducedMotion ? 0 : phaseSec * 0.16;
      const avgR = currentRadii.reduce((acc, r) => acc + r, 0) / currentRadii.length;

      // 1. Soft cobalt acoustic aura halo
      const auraScale = 1.09 + smoothedEnergy * 0.12;
      const auraPts = radiiToPoints(
        cx,
        cy,
        currentRadii.map((r) => r * auraScale),
        driftRot + 0.08,
      );
      traceClosedCatmullRom(ctx, auraPts);
      const auraGrad = ctx.createRadialGradient(cx, cy, avgR * 0.55, cx, cy, avgR * auraScale * 1.15);
      auraGrad.addColorStop(0, isDark ? 'rgba(96, 165, 250, 0.34)' : 'rgba(96, 165, 250, 0.28)');
      auraGrad.addColorStop(1, 'rgba(37, 99, 235, 0.05)');
      ctx.fillStyle = auraGrad;
      ctx.fill();

      // 2. Primary Stitch glossy 3D cobalt droplet body with soft drop shadow
      const mainPts = radiiToPoints(cx, cy, currentRadii, driftRot);
      ctx.save();
      ctx.shadowColor = isDark ? 'rgba(37, 99, 235, 0.44)' : 'rgba(37, 99, 235, 0.34)';
      ctx.shadowBlur = variant === 'inline' ? 4 : variant === 'compact' ? 8 : 14;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = variant === 'inline' ? 2 : variant === 'compact' ? 4 : 8;
      traceClosedCatmullRom(ctx, mainPts);
      const bodyGrad = ctx.createRadialGradient(
        cx - avgR * 0.34,
        cy - avgR * 0.42,
        avgR * 0.04,
        cx - avgR * 0.22,
        cy - avgR * 0.26,
        avgR * 1.44,
      );
      bodyGrad.addColorStop(0, '#ffffff');
      bodyGrad.addColorStop(0.2, '#dbeafe');
      bodyGrad.addColorStop(0.52, '#60a5fa');
      bodyGrad.addColorStop(0.84, '#2563eb');
      bodyGrad.addColorStop(1, '#1d4ed8');
      ctx.fillStyle = bodyGrad;
      ctx.fill();
      ctx.restore();

      // 3. Lower rim bounce & glossy specular highlights clipped inside droplet body
      ctx.save();
      traceClosedCatmullRom(ctx, mainPts);
      ctx.clip();

      const rimGrad = ctx.createRadialGradient(
        cx,
        cy + avgR * 0.72,
        0,
        cx,
        cy + avgR * 0.72,
        avgR * 1.08,
      );
      rimGrad.addColorStop(0, 'rgba(191, 219, 254, 0.55)');
      rimGrad.addColorStop(0.7, 'rgba(147, 197, 253, 0)');
      ctx.fillStyle = rimGrad;
      ctx.fillRect(cx - avgR * 1.4, cy - avgR * 1.4, avgR * 2.8, avgR * 2.8);

      // Upper-left specular ellipse
      ctx.save();
      ctx.translate(cx - avgR * 0.29, cy - avgR * 0.41);
      ctx.rotate((-24 * Math.PI) / 180);
      const specRy = avgR * 0.19;
      const specGrad = ctx.createLinearGradient(0, -specRy, 0, specRy);
      specGrad.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
      specGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = specGrad;
      ctx.beginPath();
      ctx.ellipse(0, 0, avgR * 0.34, specRy, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Lower-right caustic reflection ellipse
      ctx.save();
      ctx.translate(cx + avgR * 0.31, cy + avgR * 0.48);
      ctx.rotate((-18 * Math.PI) / 180);
      ctx.fillStyle = 'rgba(191, 219, 254, 0.45)';
      ctx.beginPath();
      ctx.ellipse(0, 0, avgR * 0.29, avgR * 0.12, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.restore();
    };

    if (!active || reducedMotion) {
      renderSingleFrame(0);
      return;
    }

    let rafId = 0;
    const t0 = performance.now();
    const loop = (now: number) => {
      const phaseSec = (now - t0) / 1000;
      renderSingleFrame(phaseSec);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [active, baseRadius, boxPx, theme, variant]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="fluid-sound-visualizer"
      aria-hidden="true"
      className="shrink-0 select-none pointer-events-none"
      style={{ width: `${boxPx}px`, height: `${boxPx}px` }}
    />
  );
}
