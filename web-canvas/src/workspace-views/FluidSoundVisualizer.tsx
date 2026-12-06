import { useEffect, useRef } from 'react';
import { sampleLiveAcousticFrame } from '../bridge-client/live-browser/acousticFeed';
import type { AppTheme } from '../bridge-client/types';

export type FluidVisualizerVariant = 'hero' | 'panel' | 'compact' | 'inline';

export interface FluidSoundVisualizerProps {
  active: boolean;
  rmsDb: number;
  theme: AppTheme;
  variant?: FluidVisualizerVariant;
}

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

function traceSpecularArc(
  ctx: CanvasRenderingContext2D,
  pts: readonly Point2D[],
  startIndex: number,
  segmentCount: number,
): void {
  const n = pts.length;
  if (n < 4) return;
  const first = pts[startIndex % n]!;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (let step = 0; step < segmentCount; step += 1) {
    const idx = (startIndex + step) % n;
    const p0 = pts[(idx - 1 + n) % n]!;
    const p1 = pts[idx]!;
    const p2 = pts[(idx + 1) % n]!;
    const p3 = pts[(idx + 2) % n]!;
    ctx.bezierCurveTo(
      p1.x + (p2.x - p0.x) / 6,
      p1.y + (p2.y - p0.y) / 6,
      p2.x - (p3.x - p1.x) / 6,
      p2.y - (p3.y - p1.y) / 6,
      p2.x,
      p2.y,
    );
  }
}

const VARIANT_DIMENSIONS: Record<FluidVisualizerVariant, { boxPx: number; baseRadius: number }> = {
  hero: { boxPx: 156, baseRadius: 46 },
  panel: { boxPx: 128, baseRadius: 38 },
  compact: { boxPx: 44, baseRadius: 14 },
  inline: { boxPx: 34, baseRadius: 10.5 },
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

      // 1. Outer acoustic surface-wave halo
      if (variant !== 'inline') {
        const haloScale = 1.15 + smoothedEnergy * 0.16;
        const haloPts = radiiToPoints(
          cx,
          cy,
          currentRadii.map((r) => r * haloScale),
          driftRot - 0.12,
        );
        traceClosedCatmullRom(ctx, haloPts);
        ctx.strokeStyle = isDark
          ? `rgba(96, 165, 250, ${(0.14 + smoothedEnergy * 0.24).toFixed(3)})`
          : `rgba(37, 99, 235, ${(0.11 + smoothedEnergy * 0.2).toFixed(3)})`;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }

      // 2. Subtle 2D contact shadow contour on glass
      const shadowOffset = variant === 'inline' ? 1 : 2.5;
      const shadowPts = radiiToPoints(cx + shadowOffset * 0.6, cy + shadowOffset, currentRadii, driftRot);
      traceClosedCatmullRom(ctx, shadowPts);
      ctx.fillStyle = isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(17, 24, 39, 0.07)';
      ctx.fill();

      // 3. Primary 2D organic droplet membrane body + surface-tension rim
      const mainPts = radiiToPoints(cx, cy, currentRadii, driftRot);
      traceClosedCatmullRom(ctx, mainPts);
      ctx.fillStyle = isDark
        ? `rgba(96, 165, 250, ${(0.16 + smoothedEnergy * 0.14).toFixed(3)})`
        : `rgba(37, 99, 235, ${(0.10 + smoothedEnergy * 0.12).toFixed(3)})`;
      ctx.fill();

      ctx.strokeStyle = isDark
        ? `rgba(147, 197, 253, ${(0.72 + smoothedEnergy * 0.22).toFixed(3)})`
        : `rgba(37, 99, 235, ${(0.64 + smoothedEnergy * 0.26).toFixed(3)})`;
      ctx.lineWidth = variant === 'inline' ? 1.35 : 1.85;
      ctx.stroke();

      // 4. Inner refracted meniscus layer
      const innerPts = radiiToPoints(
        cx - (variant === 'inline' ? 0.6 : 2),
        cy - (variant === 'inline' ? 0.6 : 2),
        currentRadii.map((r) => r * 0.78),
        driftRot + 0.08,
      );
      traceClosedCatmullRom(ctx, innerPts);
      ctx.fillStyle = isDark
        ? 'rgba(255, 255, 255, 0.06)'
        : 'rgba(255, 255, 255, 0.58)';
      ctx.fill();

      // 5. Signature 2D droplet specular crescent (upper-left) & caustic rim (lower-right)
      ctx.lineCap = 'round';
      const specPts = radiiToPoints(
        cx,
        cy,
        currentRadii.map((r) => r * 0.84),
        driftRot,
      );
      traceSpecularArc(ctx, specPts, 5, 3);
      ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.52)' : 'rgba(255, 255, 255, 0.92)';
      ctx.lineWidth = variant === 'inline' ? 1.4 : 2.8;
      ctx.stroke();

      if (variant !== 'inline') {
        const causticPts = radiiToPoints(
          cx,
          cy,
          currentRadii.map((r) => r * 0.89),
          driftRot,
        );
        traceSpecularArc(ctx, causticPts, 1, 2);
        ctx.strokeStyle = isDark
          ? 'rgba(147, 197, 253, 0.42)'
          : 'rgba(37, 99, 235, 0.34)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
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
