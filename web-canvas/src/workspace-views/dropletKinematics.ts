export const NODE_COUNT = 24;
export const STITCH_BASE_RADIUS = 29;
export const STITCH_AURA_BASE_RADIUS = 31.8;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function computeDropletKinematics(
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
