/**
 * Pure, deterministic Stage-0 visual sensor math & DSP/CV engine.
 *
 * Operates identically on raw RGBA Uint8ClampedArray / Uint8Array buffers in
 * Web Workers, the browser main thread, and Node/Vitest without DOM globals.
 * All time-dependent state uses injectable clock / explicit timestamps.
 */

export type RgbaBuffer = Uint8ClampedArray | Uint8Array;

/** Normalized bounding box [ymin, xmin, ymax, xmax] on a 0..1000 integer scale. */
export type NormalizedBox2d = readonly [number, number, number, number];
export type MutableBox2d = [number, number, number, number];

export interface GrayFrame {
  readonly width: number;
  readonly height: number;
  readonly luma: Uint8Array;
}

export const SENSOR_WIDTH = 320;
export const SENSOR_HEIGHT = 180;
export const TILE_COLS = 4;
export const TILE_ROWS = 4;
export const TILE_COUNT = TILE_COLS * TILE_ROWS;

export const DEFAULT_SETTLE_DURATION_MS = 1_200;
export const DEFAULT_SILENT_STABLE_MS = 1_500;
export const DEFAULT_CHATTER_WINDOW_MS = 10_000;
export const DEFAULT_STATIC_TICK_MS = 500;
export const FULL_STAGE_BOX_2D: NormalizedBox2d = [0, 0, 1000, 1000];
/** Inner [10%..90%] x [10%..85%] core ROI skipping top title bars & bottom player controls/captions. */
export const CORE_DHASH_INNER_ROI: NormalizedBox2d = [100, 100, 850, 900];

const NON_CHATTER_SETTLE_MAD_LIMIT = 2.0;
const SINGLE_CARET_TILE_MAD_LIMIT = 5.0;
const LOCAL_TILE_CHANGE_MAD = 3.5;
const LOCAL_TILE_TEXT_MIN = 0.30;
const GLOBAL_DHASH_TRIGGER_MIN = 12;
const GLOBAL_DTEXT_TRIGGER_MIN = 0.22;
const CHATTER_MIN_DTEXT_PROTECTION = 0.16;
const CHATTER_MIN_OSC_RATIO = 0.60;
const CHATTER_MIN_SAMPLES = 6;
const CHATTER_MIN_SPAN_MS = 3_500;
const CHATTER_SETTLED_DECAY_MS = 1_500;
const LAPLACIAN_NORM_K = 360;
const MAX_STROKE_WIDTH_PX = 8;

// ---------------------------------------------------------------------------
// Precomputed 32x32 Orthonormal DCT-II Table (only first 8 frequencies needed)
// ---------------------------------------------------------------------------

const PHASH_SIZE = 32;
const PHASH_LOW_FREQ = 8;
const DCT_COS_TABLE: Float64Array = (() => {
  const table = new Float64Array(PHASH_LOW_FREQ * PHASH_SIZE);
  const scale0 = Math.sqrt(1 / PHASH_SIZE);
  const scaleK = Math.sqrt(2 / PHASH_SIZE);
  for (let u = 0; u < PHASH_LOW_FREQ; u += 1) {
    const alpha = u === 0 ? scale0 : scaleK;
    const rowOffset = u * PHASH_SIZE;
    for (let x = 0; x < PHASH_SIZE; x += 1) {
      table[rowOffset + x] = alpha * Math.cos(((2 * x + 1) * u * Math.PI) / (2 * PHASH_SIZE));
    }
  }
  return table;
})();

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.round(clampNumber(value, min, max));
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function bits64ToHex(hi: number, lo: number): string {
  const hiHex = (hi >>> 0).toString(16).padStart(8, '0');
  const loHex = (lo >>> 0).toString(16).padStart(8, '0');
  return `${hiHex}${loHex}`;
}

// ---------------------------------------------------------------------------
// 1. Luminance Conversion & Area-Averaging Resampler
// ---------------------------------------------------------------------------

export function rgbaToLuma(rgba: RgbaBuffer, width: number, height: number): Uint8Array {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  const total = w * h;
  const out = new Uint8Array(total);
  if (total === 0 || rgba.length < total * 4) return out;
  for (let i = 0, p = 0; i < total; i += 1, p += 4) {
    const r = rgba[p] ?? 0;
    const g = rgba[p + 1] ?? 0;
    const b = rgba[p + 2] ?? 0;
    out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return out;
}

/**
 * Downscale/resample a grayscale luma buffer to targetW x targetH using
 * exact box area-averaging when downscaling and nearest/bilinear when upscaling.
 */
export function resampleGray(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  targetW: number,
  targetH: number,
  roi?: { x0: number; y0: number; x1: number; y1: number },
): Uint8Array {
  const dstW = Math.max(1, Math.floor(targetW));
  const dstH = Math.max(1, Math.floor(targetH));
  const out = new Uint8Array(dstW * dstH);
  if (srcW <= 0 || srcH <= 0 || src.length < srcW * srcH) return out;

  const rx0 = roi ? clampInt(roi.x0, 0, srcW - 1) : 0;
  const ry0 = roi ? clampInt(roi.y0, 0, srcH - 1) : 0;
  const rx1 = roi ? clampInt(roi.x1, rx0 + 1, srcW) : srcW;
  const ry1 = roi ? clampInt(roi.y1, ry0 + 1, srcH) : srcH;
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  if (rx0 === 0 && ry0 === 0 && rw === dstW && rh === dstH) {
    out.set(src.subarray(0, dstW * dstH));
    return out;
  }

  const scaleX = rw / dstW;
  const scaleY = rh / dstH;

  for (let ty = 0; ty < dstH; ty += 1) {
    const syStart = ry0 + Math.floor(ty * scaleY);
    const syEnd = Math.min(ry1, Math.max(syStart + 1, ry0 + Math.ceil((ty + 1) * scaleY)));
    const rowOut = ty * dstW;
    for (let tx = 0; tx < dstW; tx += 1) {
      const sxStart = rx0 + Math.floor(tx * scaleX);
      const sxEnd = Math.min(rx1, Math.max(sxStart + 1, rx0 + Math.ceil((tx + 1) * scaleX)));
      let sum = 0;
      let count = 0;
      for (let sy = syStart; sy < syEnd; sy += 1) {
        const sRow = sy * srcW;
        for (let sx = sxStart; sx < sxEnd; sx += 1) {
          sum += src[sRow + sx] ?? 0;
          count += 1;
        }
      }
      out[rowOut + tx] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return out;
}

export function rgbaToGray320x180(rgba: RgbaBuffer, width: number, height: number): GrayFrame {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w === SENSOR_WIDTH && h === SENSOR_HEIGHT) {
    return { width: SENSOR_WIDTH, height: SENSOR_HEIGHT, luma: rgbaToLuma(rgba, w, h) };
  }
  if (w <= 0 || h <= 0 || rgba.length < w * h * 4) {
    return {
      width: SENSOR_WIDTH,
      height: SENSOR_HEIGHT,
      luma: new Uint8Array(SENSOR_WIDTH * SENSOR_HEIGHT),
    };
  }
  const fullLuma = rgbaToLuma(rgba, w, h);
  return {
    width: SENSOR_WIDTH,
    height: SENSOR_HEIGHT,
    luma: resampleGray(fullLuma, w, h, SENSOR_WIDTH, SENSOR_HEIGHT),
  };
}

function boxToPixelRect(
  box: NormalizedBox2d,
  width: number,
  height: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const x0 = clampInt((box[1] / 1000) * width, 0, Math.max(0, width - 1));
  const y0 = clampInt((box[0] / 1000) * height, 0, Math.max(0, height - 1));
  const x1 = clampInt((box[3] / 1000) * width, Math.min(width, x0 + 1), width);
  const y1 = clampInt((box[2] / 1000) * height, Math.min(height, y0 + 1), height);
  return { x0, y0, x1, y1 };
}

// ---------------------------------------------------------------------------
// 2. Perceptual Hashes: dHash64, pHash64, Hamming Distance
// ---------------------------------------------------------------------------

export function computeDHash64FromGray(
  luma: Uint8Array,
  width: number,
  height: number,
  roiBox?: NormalizedBox2d,
): string {
  if (width <= 0 || height <= 0 || luma.length < width * height) {
    return '0000000000000000';
  }
  const roi = roiBox ? boxToPixelRect(roiBox, width, height) : undefined;
  const small = resampleGray(luma, width, height, 9, 8, roi);
  let hi = 0;
  let lo = 0;
  let bitIndex = 0;
  for (let y = 0; y < 8; y += 1) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x += 1) {
      const bit = (small[rowOffset + x + 1] ?? 0) > (small[rowOffset + x] ?? 0) ? 1 : 0;
      if (bitIndex < 32) {
        hi = ((hi << 1) | bit) >>> 0;
      } else {
        lo = ((lo << 1) | bit) >>> 0;
      }
      bitIndex += 1;
    }
  }
  return bits64ToHex(hi, lo);
}

export function computeDHash64(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  roiBox?: NormalizedBox2d,
): string {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w <= 0 || h <= 0 || rgba.length < w * h * 4) return '0000000000000000';
  const luma = rgbaToLuma(rgba, w, h);
  return computeDHash64FromGray(luma, w, h, roiBox);
}

export interface SubRectDHashResult {
  readonly dHash: string;
  readonly lumaStdDev: number;
  readonly valid: boolean;
}

/**
 * Computes a 64-bit dHash and luminance standard deviation over a normalized sub-rect
 * (`stageRectNorm`, [ymin, xmin, ymax, xmax] on 0..1000) of a grayscale frame.
 * When `applyCoreInset` is true (default), insets to inner [10%..90%] x [10%..85%]
 * matching Chrome extension `coreDHash` / `probeCoreDHash`.
 */
export function computeSubRectDHash64(
  gray: GrayFrame,
  stageRectNorm: NormalizedBox2d = FULL_STAGE_BOX_2D,
  applyCoreInset = true,
): SubRectDHashResult {
  if (gray.width <= 0 || gray.height <= 0 || gray.luma.length < gray.width * gray.height) {
    return { dHash: '0000000000000000', lumaStdDev: 0, valid: false };
  }
  const sy0 = clampNumber(stageRectNorm[0], 0, 1000);
  const sx0 = clampNumber(stageRectNorm[1], 0, 1000);
  const sy1 = clampNumber(stageRectNorm[2], 0, 1000);
  const sx1 = clampNumber(stageRectNorm[3], 0, 1000);
  if (sy1 <= sy0 || sx1 <= sx0) {
    return { dHash: '0000000000000000', lumaStdDev: 0, valid: false };
  }

  const stageH = sy1 - sy0;
  const stageW = sx1 - sx0;
  const effectiveBox: NormalizedBox2d = applyCoreInset
    ? [
        clampNumber(sy0 + (stageH * CORE_DHASH_INNER_ROI[0]) / 1000, 0, 1000),
        clampNumber(sx0 + (stageW * CORE_DHASH_INNER_ROI[1]) / 1000, 0, 1000),
        clampNumber(sy0 + (stageH * CORE_DHASH_INNER_ROI[2]) / 1000, 0, 1000),
        clampNumber(sx0 + (stageW * CORE_DHASH_INNER_ROI[3]) / 1000, 0, 1000),
      ]
    : [sy0, sx0, sy1, sx1];

  const rect = boxToPixelRect(effectiveBox, gray.width, gray.height);
  const rw = rect.x1 - rect.x0;
  const rh = rect.y1 - rect.y0;
  if (rw < 4 || rh < 4) {
    return { dHash: '0000000000000000', lumaStdDev: 0, valid: false };
  }

  let sum = 0;
  let sumSq = 0;
  const count = rw * rh;
  for (let y = rect.y0; y < rect.y1; y += 1) {
    const rowOffset = y * gray.width;
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const v = gray.luma[rowOffset + x] ?? 0;
      sum += v;
      sumSq += v * v;
    }
  }
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  const lumaStdDev = Math.sqrt(variance);
  const dHash = computeDHash64FromGray(gray.luma, gray.width, gray.height, effectiveBox);

  return { dHash, lumaStdDev, valid: true };
}

export function computePHash64FromGray(
  luma: Uint8Array,
  width: number,
  height: number,
  roiBox?: NormalizedBox2d,
): string {
  if (width <= 0 || height <= 0 || luma.length < width * height) {
    return '0000000000000000';
  }
  const roi = roiBox ? boxToPixelRect(roiBox, width, height) : undefined;
  const small = resampleGray(luma, width, height, PHASH_SIZE, PHASH_SIZE, roi);

  // Separable 2D DCT: Step 1 -> horizontal transform (32 rows x 8 low freqs)
  const temp = new Float64Array(PHASH_SIZE * PHASH_LOW_FREQ);
  for (let y = 0; y < PHASH_SIZE; y += 1) {
    const srcRow = y * PHASH_SIZE;
    const dstRow = y * PHASH_LOW_FREQ;
    for (let u = 0; u < PHASH_LOW_FREQ; u += 1) {
      const cosRow = u * PHASH_SIZE;
      let sum = 0;
      for (let x = 0; x < PHASH_SIZE; x += 1) {
        sum += (small[srcRow + x] ?? 0) * (DCT_COS_TABLE[cosRow + x] ?? 0);
      }
      temp[dstRow + u] = sum;
    }
  }

  // Step 2 -> vertical transform (8 x 8 low-frequency block)
  const dct = new Float64Array(PHASH_LOW_FREQ * PHASH_LOW_FREQ);
  for (let v = 0; v < PHASH_LOW_FREQ; v += 1) {
    const cosRow = v * PHASH_SIZE;
    const dstRow = v * PHASH_LOW_FREQ;
    for (let u = 0; u < PHASH_LOW_FREQ; u += 1) {
      let sum = 0;
      for (let y = 0; y < PHASH_SIZE; y += 1) {
        sum += (temp[y * PHASH_LOW_FREQ + u] ?? 0) * (DCT_COS_TABLE[cosRow + y] ?? 0);
      }
      dct[dstRow + u] = sum;
    }
  }

  // Compute median over the 63 AC coefficients (excluding DC at index 0)
  const acValues = new Float64Array(63);
  for (let i = 1; i < 64; i += 1) {
    acValues[i - 1] = dct[i] ?? 0;
  }
  acValues.sort();
  const median = acValues[31] ?? 0;

  // Bit 0 (DC) is fixed to 0 for strict global-brightness invariance.
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < 64; i += 1) {
    const bit = i > 0 && (dct[i] ?? 0) > median ? 1 : 0;
    if (i < 32) {
      hi = ((hi << 1) | bit) >>> 0;
    } else {
      lo = ((lo << 1) | bit) >>> 0;
    }
  }
  return bits64ToHex(hi, lo);
}

export function computePHash64(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  roiBox?: NormalizedBox2d,
): string {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w <= 0 || h <= 0 || rgba.length < w * h * 4) return '0000000000000000';
  const luma = rgbaToLuma(rgba, w, h);
  return computePHash64FromGray(luma, w, h, roiBox);
}

export function hammingDistance64(a: string, b: string): number {
  const cleanA = a.trim().toLowerCase().padStart(16, '0').slice(-16);
  const cleanB = b.trim().toLowerCase().padStart(16, '0').slice(-16);
  const aHi = Number.parseInt(cleanA.slice(0, 8), 16) >>> 0;
  const aLo = Number.parseInt(cleanA.slice(8, 16), 16) >>> 0;
  const bHi = Number.parseInt(cleanB.slice(0, 8), 16) >>> 0;
  const bLo = Number.parseInt(cleanB.slice(8, 16), 16) >>> 0;
  return popcount32(aHi ^ bHi) + popcount32(aLo ^ bLo);
}

// ---------------------------------------------------------------------------
// 3. Polarity-Invariant 4x4 Tile Metrics: MAD, D_text, Laplacian Q_sharp
// ---------------------------------------------------------------------------

/**
 * Computes per-tile Mean Absolute Difference (0..255 luma units) on the 4x4 grid.
 */
export function computeTileMad(prev: GrayFrame, curr: GrayFrame): Float32Array {
  const out = new Float32Array(TILE_COUNT);
  if (prev.width !== curr.width || prev.height !== curr.height || prev.width <= 0 || prev.height <= 0) {
    out.fill(255);
    return out;
  }
  const w = curr.width;
  const h = curr.height;
  const tileW = Math.floor(w / TILE_COLS);
  const tileH = Math.floor(h / TILE_ROWS);

  for (let tr = 0; tr < TILE_ROWS; tr += 1) {
    const y0 = tr * tileH;
    const y1 = tr === TILE_ROWS - 1 ? h : y0 + tileH;
    for (let tc = 0; tc < TILE_COLS; tc += 1) {
      const x0 = tc * tileW;
      const x1 = tc === TILE_COLS - 1 ? w : x0 + tileW;
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const rowOffset = y * w;
        for (let x = x0; x < x1; x += 1) {
          const idx = rowOffset + x;
          sum += Math.abs((curr.luma[idx] ?? 0) - (prev.luma[idx] ?? 0));
          count += 1;
        }
      }
      out[tr * TILE_COLS + tc] = count > 0 ? sum / count : 0;
    }
  }
  return out;
}

/**
 * Computes pixel MAD (0..255 luma units) inside an optional normalized box_2d ROI.
 */
export function computeRoiMad(
  prev: GrayFrame,
  curr: GrayFrame,
  roiBox: NormalizedBox2d = FULL_STAGE_BOX_2D,
): number {
  if (prev.width !== curr.width || prev.height !== curr.height || prev.width <= 0 || prev.height <= 0) {
    return 255;
  }
  const rect = boxToPixelRect(roiBox, curr.width, curr.height);
  let sum = 0;
  let count = 0;
  for (let y = rect.y0; y < rect.y1; y += 1) {
    const rowOffset = y * curr.width;
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const idx = rowOffset + x;
      sum += Math.abs((curr.luma[idx] ?? 0) - (prev.luma[idx] ?? 0));
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function computeNormalizedSobelAt(
  luma: Uint8Array,
  width: number,
  x: number,
  y: number,
): number {
  const rPrev = (y - 1) * width;
  const rCurr = y * width;
  const rNext = (y + 1) * width;
  const tl = luma[rPrev + x - 1] ?? 0;
  const tc = luma[rPrev + x] ?? 0;
  const tr = luma[rPrev + x + 1] ?? 0;
  const ml = luma[rCurr + x - 1] ?? 0;
  const mr = luma[rCurr + x + 1] ?? 0;
  const bl = luma[rNext + x - 1] ?? 0;
  const bc = luma[rNext + x] ?? 0;
  const br = luma[rNext + x + 1] ?? 0;
  const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
  const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
  return (Math.abs(gx) + Math.abs(gy)) * 0.25;
}

/**
 * Computes polarity-invariant text/stroke density in a pixel rectangle of a grayscale buffer.
 * Exactly invariant under Y -> 255 - Y (dark-mode IDE === light-mode PDF).
 */
export function computeRectTextStrokeDensity(
  luma: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const rx0 = clampInt(x0, 0, Math.max(0, width - 1));
  const ry0 = clampInt(y0, 0, Math.max(0, height - 1));
  const rx1 = clampInt(x1, Math.min(width, rx0 + 1), width);
  const ry1 = clampInt(y1, Math.min(height, ry0 + 1), height);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  const totalPixels = rw * rh;
  if (totalPixels < 9 || rw < 3 || rh < 3) return 0;

  // Tile mean and standard deviation (invariant to polarity inversion)
  let sum = 0;
  let sumSq = 0;
  for (let y = ry0; y < ry1; y += 1) {
    const rowOffset = y * width;
    for (let x = rx0; x < rx1; x += 1) {
      const v = luma[rowOffset + x] ?? 0;
      sum += v;
      sumSq += v * v;
    }
  }
  const mean = sum / totalPixels;
  const variance = Math.max(0, sumSq / totalPixels - mean * mean);
  const sigma = Math.sqrt(variance);
  if (sigma < 4.0) return 0;

  // Normalized 3x3 Sobel magnitude: G_norm = (|Gx| + |Gy|) / 4 (in 0..255 step units)
  const edgeThreshold = Math.max(28, 1.25 * sigma);
  let edgePixels = 0;
  let interiorPixels = 0;

  const sy0 = Math.max(1, ry0);
  const sy1 = Math.min(height - 1, ry1);
  const sx0 = Math.max(1, rx0);
  const sx1 = Math.min(width - 1, rx1);

  for (let y = sy0; y < sy1; y += 1) {
    for (let x = sx0; x < sx1; x += 1) {
      if (computeNormalizedSobelAt(luma, width, x, y) >= edgeThreshold) {
        edgePixels += 1;
      }
      interiorPixels += 1;
    }
  }

  const edgeOcc = interiorPixels > 0 ? edgePixels / interiorPixels : 0;
  // Smooth trapezoid: flat (<0.03) -> 0, text/diagram plateau [0.09..0.42] -> 1, noisy (>0.65) -> 0
  let occScore = 0;
  if (edgeOcc <= 0.03 || edgeOcc >= 0.65) {
    occScore = 0;
  } else if (edgeOcc < 0.09) {
    occScore = (edgeOcc - 0.03) / (0.09 - 0.03);
  } else if (edgeOcc <= 0.42) {
    occScore = 1;
  } else {
    occScore = (0.65 - edgeOcc) / (0.65 - 0.42);
  }

  // Polarity-invariant narrow-stroke horizontal sign-change transitions per row.
  // Requiring opposite-polarity edge pairs within MAX_STROKE_WIDTH_PX (<= 8px at 320x180)
  // cleanly separates crisp text/code/diagram strokes from wide smooth webcam head/shoulder silhouettes
  // while remaining 100% invariant under Y -> 255 - Y polarity inversion.
  const stepThreshold = Math.max(22, 1.0 * sigma);
  let totalNarrowStrokes = 0;
  for (let y = ry0; y < ry1; y += 1) {
    const rowOffset = y * width;
    let lastSign = 0;
    let lastEdgeX = -1000;
    let rowStrokes = 0;
    for (let x = rx0 + 1; x < rx1; x += 1) {
      const diff = (luma[rowOffset + x] ?? 0) - (luma[rowOffset + x - 1] ?? 0);
      if (Math.abs(diff) >= stepThreshold) {
        const sign = diff > 0 ? 1 : -1;
        if (lastSign !== 0 && sign !== lastSign && x - lastEdgeX <= MAX_STROKE_WIDTH_PX) {
          rowStrokes += 1;
        }
        lastSign = sign;
        lastEdgeX = x;
      }
    }
    totalNarrowStrokes += rowStrokes;
  }

  // Scale narrow stroke rate relative to an 80px reference tile width
  const widthScale = rw / 80;
  const avgStrokesPerRow = rh > 0 ? totalNarrowStrokes / (rh * Math.max(0.25, widthScale)) : 0;
  const transRate = Math.min(1, avgStrokesPerRow / 10);
  // Gate silhouette edge occupancy by narrow-stroke presence so wide webcam outlines never masquerade as text
  const strokeGate = Math.min(1, transRate * 2.5);

  return clampNumber(0.55 * transRate + 0.45 * occScore * strokeGate, 0, 1);
}

export function computeTileTextStrokeDensities(gray: GrayFrame): Float32Array {
  const out = new Float32Array(TILE_COUNT);
  const w = gray.width;
  const h = gray.height;
  if (w < TILE_COLS * 3 || h < TILE_ROWS * 3) return out;
  const tileW = Math.floor(w / TILE_COLS);
  const tileH = Math.floor(h / TILE_ROWS);

  for (let tr = 0; tr < TILE_ROWS; tr += 1) {
    const y0 = tr * tileH;
    const y1 = tr === TILE_ROWS - 1 ? h : y0 + tileH;
    for (let tc = 0; tc < TILE_COLS; tc += 1) {
      const x0 = tc * tileW;
      const x1 = tc === TILE_COLS - 1 ? w : x0 + tileW;
      out[tr * TILE_COLS + tc] = computeRectTextStrokeDensity(gray.luma, w, h, x0, y0, x1, y1);
    }
  }
  return out;
}

export function aggregateGlobalTextDensity(
  tileDText: ArrayLike<number>,
  chatterMask?: readonly boolean[],
): number {
  const active: number[] = [];
  for (let i = 0; i < TILE_COUNT; i += 1) {
    if (chatterMask && chatterMask[i]) continue;
    active.push(tileDText[i] ?? 0);
  }
  if (active.length === 0) {
    for (let i = 0; i < TILE_COUNT; i += 1) {
      active.push(tileDText[i] ?? 0);
    }
  }
  active.sort((a, b) => b - a);
  const topCount = Math.min(6, active.length);
  let topSum = 0;
  for (let i = 0; i < topCount; i += 1) topSum += active[i] ?? 0;
  const topMean = topCount > 0 ? topSum / topCount : 0;

  if (active.length <= topCount) return topMean;
  let restSum = 0;
  for (let i = topCount; i < active.length; i += 1) restSum += active[i] ?? 0;
  const restMean = restSum / (active.length - topCount);
  return clampNumber(0.7 * topMean + 0.3 * restMean, 0, 1);
}

export function computeTextStrokeDensity(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  chatterMask?: readonly boolean[],
): number {
  const gray = rgbaToGray320x180(rgba, width, height);
  const tileDensities = computeTileTextStrokeDensities(gray);
  return aggregateGlobalTextDensity(tileDensities, chatterMask);
}

export function computeLaplacianSharpnessFromGray(
  gray: GrayFrame,
  chatterMask?: readonly boolean[],
): number {
  const w = gray.width;
  const h = gray.height;
  if (w < 3 || h < 3 || gray.luma.length < w * h) return 0;

  const tileW = Math.floor(w / TILE_COLS);
  const tileH = Math.floor(h / TILE_ROWS);
  let useMask = false;
  if (chatterMask && chatterMask.length >= TILE_COUNT) {
    for (let i = 0; i < TILE_COUNT; i += 1) {
      if (!chatterMask[i]) {
        useMask = true;
        break;
      }
    }
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = 1; y < h - 1; y += 1) {
    const tr = Math.min(TILE_ROWS - 1, Math.floor(y / tileH));
    const rPrev = (y - 1) * w;
    const rCurr = y * w;
    const rNext = (y + 1) * w;
    for (let x = 1; x < w - 1; x += 1) {
      if (useMask) {
        const tc = Math.min(TILE_COLS - 1, Math.floor(x / tileW));
        if (chatterMask![tr * TILE_COLS + tc]) continue;
      }
      const center = gray.luma[rCurr + x] ?? 0;
      const neighbors =
        (gray.luma[rPrev + x - 1] ?? 0) +
        (gray.luma[rPrev + x] ?? 0) +
        (gray.luma[rPrev + x + 1] ?? 0) +
        (gray.luma[rCurr + x - 1] ?? 0) +
        (gray.luma[rCurr + x + 1] ?? 0) +
        (gray.luma[rNext + x - 1] ?? 0) +
        (gray.luma[rNext + x] ?? 0) +
        (gray.luma[rNext + x + 1] ?? 0);
      // Normalized 3x3 Laplacian: center - mean(8 neighbors), range [-255, +255]
      const lap = center - neighbors * 0.125;
      sum += lap;
      sumSq += lap * lap;
      count += 1;
    }
  }

  if (count === 0) return 0;
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  return clampNumber(variance / (variance + LAPLACIAN_NORM_K), 0, 1);
}

/**
 * Computes normalized Laplacian sharpness Q_sharp in [0, 1] strictly on 320x180 grayscale.
 */
export function computeLaplacianSharpness(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  chatterMask?: readonly boolean[],
): number {
  const gray = rgbaToGray320x180(rgba, width, height);
  return computeLaplacianSharpnessFromGray(gray, chatterMask);
}

// ---------------------------------------------------------------------------
// 4. Silent Visual Trigger Gate & L1 Perceptual Deduplication
// ---------------------------------------------------------------------------

export interface SilentVisualTriggerInput {
  readonly currentGray: GrayFrame;
  readonly currentDHash: string;
  readonly currentPHash: string;
  readonly currentTileDText: ArrayLike<number>;
  readonly currentGlobalDText: number;
  readonly chatterMask: readonly boolean[];
  readonly chatterTileRatio: number;
  readonly settledDurationMs: number;
  readonly previousGray: GrayFrame | null;
  readonly previousDHash: string | null;
  readonly previousPHash: string | null;
  readonly minStableMs?: number;
}

export interface SilentVisualTriggerResult {
  readonly triggered: boolean;
  readonly reason:
    | 'global_dhash_change'
    | 'local_high_text_overlay'
    | 'initial_scene'
    | 'suppressed_chatter_majority'
    | 'not_settled_long_enough'
    | 'low_text_density'
    | 'below_change_threshold';
  readonly globalDHashDistance: number;
  readonly globalPHashDistance: number;
  readonly maxContiguousChangedTextTiles: number;
  readonly localChangedTextDensity: number;
  readonly changedClusterBox2d: NormalizedBox2d | null;
}

function findLargestContiguousTileCluster(
  activeTiles: readonly boolean[],
): number[] {
  const visited = new Array<boolean>(TILE_COUNT).fill(false);
  let best: number[] = [];

  for (let start = 0; start < TILE_COUNT; start += 1) {
    if (!activeTiles[start] || visited[start]) continue;
    const queue: number[] = [start];
    const component: number[] = [];
    visited[start] = true;

    while (queue.length > 0) {
      const idx = queue.shift()!;
      component.push(idx);
      const r = Math.floor(idx / TILE_COLS);
      const c = idx % TILE_COLS;
      const neighbors = [
        r > 0 ? (r - 1) * TILE_COLS + c : -1,
        r < TILE_ROWS - 1 ? (r + 1) * TILE_COLS + c : -1,
        c > 0 ? r * TILE_COLS + (c - 1) : -1,
        c < TILE_COLS - 1 ? r * TILE_COLS + (c + 1) : -1,
      ];
      for (const n of neighbors) {
        if (n >= 0 && activeTiles[n] && !visited[n]) {
          visited[n] = true;
          queue.push(n);
        }
      }
    }
    if (component.length > best.length) {
      best = component;
    }
  }
  return best;
}

function tilesToBox2d(tileIndices: readonly number[]): NormalizedBox2d | null {
  if (tileIndices.length === 0) return null;
  let minR = TILE_ROWS;
  let maxR = -1;
  let minC = TILE_COLS;
  let maxC = -1;
  for (const idx of tileIndices) {
    const r = Math.floor(idx / TILE_COLS);
    const c = idx % TILE_COLS;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;
  }
  return [
    Math.round((minR / TILE_ROWS) * 1000),
    Math.round((minC / TILE_COLS) * 1000),
    Math.round(((maxR + 1) / TILE_ROWS) * 1000),
    Math.round(((maxC + 1) / TILE_COLS) * 1000),
  ];
}

function findChangedTextTileCluster(input: SilentVisualTriggerInput): {
  cluster: number[];
  localChangedTextDensity: number;
} {
  const tileDeltaMad = input.previousGray
    ? computeTileMad(input.previousGray, input.currentGray)
    : null;
  const qualifyingTiles = new Array<boolean>(TILE_COUNT).fill(false);
  for (let i = 0; i < TILE_COUNT; i += 1) {
    if (input.chatterMask[i]) continue;
    const hasEnoughText = (input.currentTileDText[i] ?? 0) >= LOCAL_TILE_TEXT_MIN;
    const hasEnoughChange = tileDeltaMad === null || (tileDeltaMad[i] ?? 0) >= LOCAL_TILE_CHANGE_MAD;
    if (hasEnoughText && hasEnoughChange) {
      qualifyingTiles[i] = true;
    }
  }
  const cluster = findLargestContiguousTileCluster(qualifyingTiles);
  if (cluster.length === 0) {
    return { cluster, localChangedTextDensity: 0 };
  }
  let sum = 0;
  for (const idx of cluster) {
    sum += input.currentTileDText[idx] ?? 0;
  }
  return { cluster, localChangedTextDensity: sum / cluster.length };
}

function buildSilentVisualResult(
  triggered: boolean,
  reason: SilentVisualTriggerResult['reason'],
  metrics: {
    globalDHashDistance: number;
    globalPHashDistance: number;
    maxContiguousChangedTextTiles: number;
    localChangedTextDensity: number;
    changedClusterBox2d: NormalizedBox2d | null;
  },
): SilentVisualTriggerResult {
  return { triggered, reason, ...metrics };
}

/**
 * Evaluates Stage-1B silent visual-only trigger gate.
 * Fires on global dHash >= 12/64 (with D_text >= 0.22) OR >= 2 contiguous
 * non-chatter 4x4 tiles with local MAD >= 3.5 + D_text_local >= 0.30 stable >= 1.5s
 * (catches 15-20% Kahoot/Poll overlays and fixed-chrome Kahoot/Forms Q1->Q2).
 */
export function evaluateSilentVisualTrigger(
  input: SilentVisualTriggerInput,
): SilentVisualTriggerResult {
  const minStableMs = input.minStableMs ?? DEFAULT_SILENT_STABLE_MS;

  if (input.chatterTileRatio > 0.50) {
    return buildSilentVisualResult(false, 'suppressed_chatter_majority', {
      globalDHashDistance: 0,
      globalPHashDistance: 0,
      maxContiguousChangedTextTiles: 0,
      localChangedTextDensity: 0,
      changedClusterBox2d: null,
    });
  }

  const globalDHashDistance = input.previousDHash
    ? hammingDistance64(input.currentDHash, input.previousDHash)
    : 64;
  const globalPHashDistance = input.previousPHash
    ? hammingDistance64(input.currentPHash, input.previousPHash)
    : 64;
  const { cluster, localChangedTextDensity } = findChangedTextTileCluster(input);
  const metrics = {
    globalDHashDistance,
    globalPHashDistance,
    maxContiguousChangedTextTiles: cluster.length,
    localChangedTextDensity,
    changedClusterBox2d: tilesToBox2d(cluster),
  };

  if (input.settledDurationMs < minStableMs) {
    return buildSilentVisualResult(false, 'not_settled_long_enough', metrics);
  }

  const hasLocalOverlay = cluster.length >= 2 && localChangedTextDensity >= LOCAL_TILE_TEXT_MIN;
  if (input.previousDHash === null) {
    const canFireInitial = input.currentGlobalDText >= GLOBAL_DTEXT_TRIGGER_MIN || hasLocalOverlay;
    return buildSilentVisualResult(
      canFireInitial,
      canFireInitial ? 'initial_scene' : 'low_text_density',
      metrics,
    );
  }

  if (globalDHashDistance >= GLOBAL_DHASH_TRIGGER_MIN && input.currentGlobalDText >= GLOBAL_DTEXT_TRIGGER_MIN) {
    return buildSilentVisualResult(true, 'global_dhash_change', metrics);
  }

  if (hasLocalOverlay) {
    return buildSilentVisualResult(true, 'local_high_text_overlay', metrics);
  }

  const rejectReason =
    input.currentGlobalDText < GLOBAL_DTEXT_TRIGGER_MIN ? 'low_text_density' : 'below_change_threshold';
  return buildSilentVisualResult(false, rejectReason, metrics);
}

function tokenizeNormalizedText(text: string): Set<string> {
  const normalized = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  if (!normalized) return tokens;
  for (const tok of normalized.split(/\s+/)) {
    if (tok.length > 0) tokens.add(tok);
  }
  return tokens;
}

export function computeTokenJaccard(a: string, b: string): number {
  const setA = tokenizeNormalizedText(a);
  const setB = tokenizeNormalizedText(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export interface L1PerceptualDedupInput {
  readonly prevDHash: string;
  readonly currDHash: string;
  readonly prevPHash: string;
  readonly currPHash: string;
  /** ROI pixel MAD in 0..255 luma units inside the active target/inner-stage box. */
  readonly roiMad: number;
  readonly prevCanonicalLabel?: string | null;
  readonly currCanonicalLabel?: string | null;
  readonly prevOcrSummary?: string | null;
  readonly currOcrSummary?: string | null;
}

export interface L1PerceptualDedupResult {
  readonly isDuplicate: boolean;
  readonly reason:
    | 'hard_duplicate'
    | 'distinct_label'
    | 'distinct_ocr'
    | 'roi_pixel_delta'
    | 'hash_distance_above_threshold';
  readonly dHashDistance: number;
  readonly pHashDistance: number;
  readonly maxHashDistance: number;
  readonly ocrJaccard: number | null;
}

/**
 * L1 identical hard-drop gate (per locked spec #22):
 * Requires BOTH max(H_dHash, H_pHash) <= 6 AND ROI pixel MAD < 1.8, and NEVER
 * drops when Stage 3 returns a new canonical_label or distinct ocr_summary
 * (token Jaccard < 0.50). Protects fixed-chrome Kahoot/Forms Q1->Q2 templates.
 */
export function evaluateL1PerceptualDedup(
  input: L1PerceptualDedupInput,
): L1PerceptualDedupResult {
  const dHashDistance = hammingDistance64(input.prevDHash, input.currDHash);
  const pHashDistance = hammingDistance64(input.prevPHash, input.currPHash);
  const maxHashDistance = Math.max(dHashDistance, pHashDistance);

  const prevLabel = input.prevCanonicalLabel?.trim().toLowerCase() ?? '';
  const currLabel = input.currCanonicalLabel?.trim().toLowerCase() ?? '';
  if (prevLabel && currLabel && prevLabel !== currLabel) {
    return {
      isDuplicate: false,
      reason: 'distinct_label',
      dHashDistance,
      pHashDistance,
      maxHashDistance,
      ocrJaccard: null,
    };
  }

  let ocrJaccard: number | null = null;
  if (input.prevOcrSummary?.trim() && input.currOcrSummary?.trim()) {
    ocrJaccard = computeTokenJaccard(input.prevOcrSummary, input.currOcrSummary);
    if (ocrJaccard < 0.50) {
      return {
        isDuplicate: false,
        reason: 'distinct_ocr',
        dHashDistance,
        pHashDistance,
        maxHashDistance,
        ocrJaccard,
      };
    }
  }

  if (maxHashDistance > 6) {
    return {
      isDuplicate: false,
      reason: 'hash_distance_above_threshold',
      dHashDistance,
      pHashDistance,
      maxHashDistance,
      ocrJaccard,
    };
  }

  if (input.roiMad >= 1.8) {
    return {
      isDuplicate: false,
      reason: 'roi_pixel_delta',
      dHashDistance,
      pHashDistance,
      maxHashDistance,
      ocrJaccard,
    };
  }

  return {
    isDuplicate: true,
    reason: 'hard_duplicate',
    dHashDistance,
    pHashDistance,
    maxHashDistance,
    ocrJaccard,
  };
}

// ---------------------------------------------------------------------------
// 5. Pointer / Highlight Motion Centroid & ROI Ink Growth / Pre-Erasure
// ---------------------------------------------------------------------------

function findLocalizedMovingTiles(
  tileMads: Float32Array,
  chatterMask?: readonly boolean[],
): number[] | null {
  const movingTiles: number[] = [];
  let quietSum = 0;
  let quietCount = 0;

  for (let i = 0; i < TILE_COUNT; i += 1) {
    if (chatterMask?.[i]) continue;
    const mad = tileMads[i] ?? 0;
    if (mad >= 2.0) {
      movingTiles.push(i);
    } else {
      quietSum += mad;
      quietCount += 1;
    }
  }

  // Localized pointer / highlight motion occurs in 1..2 tiles on an otherwise quiet screen
  if (movingTiles.length < 1 || movingTiles.length > 2) return null;
  if (quietCount > 0 && quietSum / quietCount >= 1.2) return null;
  return movingTiles;
}

function accumulateMotionCentroid(
  prev: GrayFrame,
  curr: GrayFrame,
  movingTiles: readonly number[],
): {
  weightedX: number;
  weightedY: number;
  totalWeight: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  const w = curr.width;
  const h = curr.height;
  const tileW = Math.floor(w / TILE_COLS);
  const tileH = Math.floor(h / TILE_ROWS);
  const acc = { weightedX: 0, weightedY: 0, totalWeight: 0, minX: w, maxX: -1, minY: h, maxY: -1 };

  for (const idx of movingTiles) {
    const tr = Math.floor(idx / TILE_COLS);
    const tc = idx % TILE_COLS;
    const x0 = tc * tileW;
    const x1 = tc === TILE_COLS - 1 ? w : x0 + tileW;
    const y0 = tr * tileH;
    const y1 = tr === TILE_ROWS - 1 ? h : y0 + tileH;

    for (let y = y0; y < y1; y += 1) {
      const rowOffset = y * w;
      for (let x = x0; x < x1; x += 1) {
        const diff = Math.abs((curr.luma[rowOffset + x] ?? 0) - (prev.luma[rowOffset + x] ?? 0));
        if (diff < 18) continue;
        acc.weightedX += x * diff;
        acc.weightedY += y * diff;
        acc.totalWeight += diff;
        if (x < acc.minX) acc.minX = x;
        if (x > acc.maxX) acc.maxX = x;
        if (y < acc.minY) acc.minY = y;
        if (y > acc.maxY) acc.maxY = y;
      }
    }
  }
  return acc;
}

export function computePointerMotionHintFromGray(
  prev: GrayFrame,
  curr: GrayFrame,
  chatterMask?: readonly boolean[],
): NormalizedBox2d | null {
  if (prev.width !== curr.width || prev.height !== curr.height || prev.width <= 0 || prev.height <= 0) {
    return null;
  }
  const movingTiles = findLocalizedMovingTiles(computeTileMad(prev, curr), chatterMask);
  if (!movingTiles) return null;

  const acc = accumulateMotionCentroid(prev, curr, movingTiles);
  if (acc.totalWeight <= 0 || acc.maxX < acc.minX || acc.maxY < acc.minY) return null;

  const w = curr.width;
  const h = curr.height;
  const cx = (acc.weightedX / acc.totalWeight / w) * 1000;
  const cy = (acc.weightedY / acc.totalWeight / h) * 1000;
  const rawX0 = (acc.minX / w) * 1000;
  const rawX1 = ((acc.maxX + 1) / w) * 1000;
  const rawY0 = (acc.minY / h) * 1000;
  const rawY1 = ((acc.maxY + 1) / h) * 1000;

  const halfW = Math.max(40, (rawX1 - rawX0) * 0.5 + 12);
  const halfH = Math.max(40, (rawY1 - rawY0) * 0.5 + 12);

  return [
    clampInt(cy - halfH, 0, 999),
    clampInt(cx - halfW, 0, 999),
    clampInt(cy + halfH, 1, 1000),
    clampInt(cx + halfW, 1, 1000),
  ];
}

export function trackPointerHint(
  prevRgba: RgbaBuffer,
  currRgba: RgbaBuffer,
  width: number,
  height: number,
  chatterMask?: readonly boolean[],
): NormalizedBox2d | null {
  const prevGray = rgbaToGray320x180(prevRgba, width, height);
  const currGray = rgbaToGray320x180(currRgba, width, height);
  return computePointerMotionHintFromGray(prevGray, currGray, chatterMask);
}

export interface RoiInkMeasurement {
  /** Fraction of pixels in targetBox2d classified as foreground strokes (0..1). */
  readonly foregroundInkRatio: number;
  /** Polarity-invariant text/stroke density inside targetBox2d (0..1). */
  readonly dTextRoi: number;
  /** Estimated dominant background luma inside targetBox2d (0..255). */
  readonly backgroundLuma: number;
}

export function measureRoiInkFromGray(
  gray: GrayFrame,
  targetBox2d: NormalizedBox2d,
): RoiInkMeasurement {
  if (gray.width <= 0 || gray.height <= 0 || gray.luma.length < gray.width * gray.height) {
    return { foregroundInkRatio: 0, dTextRoi: 0, backgroundLuma: 0 };
  }
  const rect = boxToPixelRect(targetBox2d, gray.width, gray.height);
  const rw = rect.x1 - rect.x0;
  const rh = rect.y1 - rect.y0;
  const total = rw * rh;
  if (total < 9) {
    return { foregroundInkRatio: 0, dTextRoi: 0, backgroundLuma: 0 };
  }

  // 16-bin histogram mode for polarity-aware background estimation
  const bins = new Int32Array(16);
  let sum = 0;
  let sumSq = 0;
  for (let y = rect.y0; y < rect.y1; y += 1) {
    const rowOffset = y * gray.width;
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const v = gray.luma[rowOffset + x] ?? 0;
      bins[v >> 4] = (bins[v >> 4] ?? 0) + 1;
      sum += v;
      sumSq += v * v;
    }
  }

  let modeBin = 0;
  let modeCount = -1;
  for (let b = 0; b < 16; b += 1) {
    if ((bins[b] ?? 0) > modeCount) {
      modeCount = bins[b] ?? 0;
      modeBin = b;
    }
  }

  // Compute refined background luma from pixels in the modal bin
  let bgSum = 0;
  let bgCount = 0;
  for (let y = rect.y0; y < rect.y1; y += 1) {
    const rowOffset = y * gray.width;
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const v = gray.luma[rowOffset + x] ?? 0;
      if ((v >> 4) === modeBin) {
        bgSum += v;
        bgCount += 1;
      }
    }
  }
  const backgroundLuma = bgCount > 0 ? bgSum / bgCount : modeBin * 16 + 8;
  const mean = sum / total;
  const sigma = Math.sqrt(Math.max(0, sumSq / total - mean * mean));
  const inkThresh = Math.max(24, 1.0 * sigma);

  let inkPixels = 0;
  for (let y = rect.y0; y < rect.y1; y += 1) {
    const rowOffset = y * gray.width;
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const v = gray.luma[rowOffset + x] ?? 0;
      if (Math.abs(v - backgroundLuma) > inkThresh) {
        inkPixels += 1;
      }
    }
  }

  const dTextRoi = computeRectTextStrokeDensity(
    gray.luma,
    gray.width,
    gray.height,
    rect.x0,
    rect.y0,
    rect.x1,
    rect.y1,
  );

  return {
    foregroundInkRatio: inkPixels / total,
    dTextRoi,
    backgroundLuma,
  };
}

export function measureRoiInkMetrics(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  targetBox2d: NormalizedBox2d,
): RoiInkMeasurement {
  const gray = rgbaToGray320x180(rgba, width, height);
  return measureRoiInkFromGray(gray, targetBox2d);
}

export interface RoiInkEvaluation {
  readonly currentInkRatio: number;
  readonly currentDTextRoi: number;
  readonly baselineInkRatio: number;
  readonly peakInkRatio: number;
  readonly peakDTextRoi: number;
  readonly inkGrowthRatio: number;
  readonly inkDropRatio: number;
  readonly dTextDropRatio: number;
  readonly unfoldingGrowthDetected: boolean;
  readonly preErasureAlert: boolean;
  readonly recommendedPeakTimestampMs: number | null;
}

export function evaluateRoiInkChange(params: {
  readonly baselineInkRatio: number;
  readonly peakInkRatio: number;
  readonly peakDTextRoi: number;
  readonly peakTimestampMs: number;
  readonly current: RoiInkMeasurement;
  readonly capturedAtMs: number;
}): RoiInkEvaluation {
  const { baselineInkRatio, peakInkRatio, peakDTextRoi, peakTimestampMs, current, capturedAtMs } =
    params;

  let inkGrowthRatio = 0;
  if (baselineInkRatio > 0) {
    inkGrowthRatio = (current.foregroundInkRatio - baselineInkRatio) / baselineInkRatio;
  } else if (current.foregroundInkRatio >= 0.01) {
    inkGrowthRatio = 1;
  }

  const inkDropRatio =
    peakInkRatio > 0
      ? Math.max(0, (peakInkRatio - current.foregroundInkRatio) / peakInkRatio)
      : 0;
  const dTextDropRatio =
    peakDTextRoi > 0
      ? Math.max(0, (peakDTextRoi - current.dTextRoi) / peakDTextRoi)
      : 0;

  const unfoldingGrowthDetected =
    inkGrowthRatio >= 0.10 && current.foregroundInkRatio - baselineInkRatio >= 0.004;

  // Per locked spec #22: requires BOTH >= 30% ink drop AND >= 25% D_text_roi drop inside targetBox2d
  const preErasureAlert =
    peakInkRatio >= 0.012 &&
    peakDTextRoi >= 0.12 &&
    inkDropRatio >= 0.30 &&
    dTextDropRatio >= 0.25;

  const recommendedPeakTimestampMs = preErasureAlert
    ? Math.min(peakTimestampMs, Math.max(0, capturedAtMs - 2_000))
    : null;

  return {
    currentInkRatio: current.foregroundInkRatio,
    currentDTextRoi: current.dTextRoi,
    baselineInkRatio,
    peakInkRatio,
    peakDTextRoi,
    inkGrowthRatio,
    inkDropRatio,
    dTextDropRatio,
    unfoldingGrowthDetected,
    preErasureAlert,
    recommendedPeakTimestampMs,
  };
}

// ---------------------------------------------------------------------------
// 6. VisualTileTracker (4x4 Chatter Mask + 500ms Clock Tick + Pointer + ROI Ink)
// ---------------------------------------------------------------------------

export interface VisualTileTrackerOptions {
  readonly clock?: () => number;
  readonly settleDurationMs?: number;
  readonly silentStableMs?: number;
  readonly chatterWindowMs?: number;
}

export interface VisualFrameAnalysis {
  readonly capturedAtMs: number;
  readonly dHash: string;
  readonly pHash: string;
  readonly dText: number;
  readonly tileDText: Float32Array;
  readonly tileMad: Float32Array;
  readonly nonChatterMad: number;
  readonly chatterMask: readonly boolean[];
  readonly chatterTileRatio: number;
  readonly qSharp: number;
  readonly qStable: number;
  readonly frameChanged: boolean;
  readonly isSettled: boolean;
  readonly sceneSettled: boolean;
  readonly settledDurationMs: number;
  readonly pointerHintBox2d: NormalizedBox2d | null;
  readonly silentTrigger: SilentVisualTriggerResult;
  readonly gray: GrayFrame;
}

export interface VisualTickResult {
  readonly nowMs: number;
  readonly trackLive: boolean;
  readonly trackMuted: boolean;
  readonly isSettled: boolean;
  readonly sceneSettled: boolean;
  readonly settledDurationMs: number;
  readonly chatterMask: readonly boolean[];
  readonly chatterTileRatio: number;
  readonly silentTrigger: SilentVisualTriggerResult | null;
}

interface TileSample {
  readonly tsMs: number;
  readonly mad: number;
}

interface TileState {
  emaMad: number;
  firstSampledMs: number | null;
  settledStreakMs: number;
  samples: TileSample[];
  isChatter: boolean;
  lastDText: number;
}

interface PointerHistoryEntry {
  readonly tsMs: number;
  readonly box2d: NormalizedBox2d;
}

interface TrackedRoiState {
  targetBox2d: NormalizedBox2d;
  baselineInkRatio: number;
  peakInkRatio: number;
  peakDTextRoi: number;
  peakTimestampMs: number;
}

export class VisualTileTracker {
  private readonly clock: () => number;
  private readonly settleDurationMs: number;
  private readonly silentStableMs: number;
  private readonly chatterWindowMs: number;
  private readonly tiles: TileState[];

  private lastGray: GrayFrame | null = null;
  private lastDHash: string | null = null;
  private lastPHash: string | null = null;
  private lastTileDText: Float32Array = new Float32Array(TILE_COUNT);
  private lastGlobalDText = 0;
  private lastAdvanceMs: number | null = null;
  private lastChangedFrameTs: number | null = null;
  private settledEmittedForPlateau = false;
  private silentTriggeredForPlateau = false;

  private lastCommittedGray: GrayFrame | null = null;
  private lastCommittedDHash: string | null = null;
  private lastCommittedPHash: string | null = null;

  private trackLive = true;
  private trackMuted = false;

  private readonly pointerHistory: PointerHistoryEntry[] = [];
  private readonly trackedRois = new Map<string, TrackedRoiState>();

  constructor(options: VisualTileTrackerOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.settleDurationMs = options.settleDurationMs ?? DEFAULT_SETTLE_DURATION_MS;
    this.silentStableMs = options.silentStableMs ?? DEFAULT_SILENT_STABLE_MS;
    this.chatterWindowMs = options.chatterWindowMs ?? DEFAULT_CHATTER_WINDOW_MS;
    this.tiles = Array.from({ length: TILE_COUNT }, () => ({
      emaMad: 0,
      firstSampledMs: null,
      settledStreakMs: 0,
      samples: [],
      isChatter: false,
      lastDText: 0,
    }));
  }

  setTrackState(live: boolean, muted: boolean): void {
    this.trackLive = live;
    this.trackMuted = muted;
  }

  getChatterMask(): boolean[] {
    return this.tiles.map((t) => t.isChatter);
  }

  getChatterTileRatio(): number {
    let count = 0;
    for (const tile of this.tiles) {
      if (tile.isChatter) count += 1;
    }
    return count / TILE_COUNT;
  }

  /**
   * Marks the current settled scene as the committed baseline for future
   * silent visual trigger comparisons (e.g., after a capture is handled).
   */
  markCurrentSceneCommitted(): void {
    if (!this.lastGray || !this.lastDHash || !this.lastPHash) return;
    this.lastCommittedGray = this.lastGray;
    this.lastCommittedDHash = this.lastDHash;
    this.lastCommittedPHash = this.lastPHash;
    this.silentTriggeredForPlateau = true;
  }

  reset(): void {
    for (const tile of this.tiles) {
      tile.emaMad = 0;
      tile.firstSampledMs = null;
      tile.settledStreakMs = 0;
      tile.samples.length = 0;
      tile.isChatter = false;
      tile.lastDText = 0;
    }
    this.lastGray = null;
    this.lastDHash = null;
    this.lastPHash = null;
    this.lastTileDText = new Float32Array(TILE_COUNT);
    this.lastGlobalDText = 0;
    this.lastAdvanceMs = null;
    this.lastChangedFrameTs = null;
    this.settledEmittedForPlateau = false;
    this.silentTriggeredForPlateau = false;
    this.lastCommittedGray = null;
    this.lastCommittedDHash = null;
    this.lastCommittedPHash = null;
    this.pointerHistory.length = 0;
    this.trackedRois.clear();
  }

  private updateTileChatter(
    tileIndex: number,
    mad: number,
    dText: number,
    nowMs: number,
    dtMs: number,
  ): void {
    const state = this.tiles[tileIndex]!;
    if (state.firstSampledMs === null) {
      state.firstSampledMs = nowMs;
    }
    state.lastDText = dText;
    state.emaMad = state.samples.length === 0 ? mad : 0.25 * mad + 0.75 * state.emaMad;
    state.samples.push({ tsMs: nowMs, mad });

    const windowCutoff = nowMs - this.chatterWindowMs;
    while (state.samples.length > 0 && state.samples[0]!.tsMs < windowCutoff) {
      state.samples.shift();
    }

    if (mad < 1.8) {
      state.settledStreakMs += dtMs;
    } else {
      state.settledStreakMs = 0;
    }

    let oscillatingCount = 0;
    for (const sample of state.samples) {
      if (sample.mad >= 1.8 && sample.mad <= 60) {
        oscillatingCount += 1;
      }
    }
    const oscillatingRatio =
      state.samples.length > 0 ? oscillatingCount / state.samples.length : 0;
    const elapsedSpanMs = nowMs - state.firstSampledMs;

    state.isChatter =
      elapsedSpanMs >= CHATTER_MIN_SPAN_MS &&
      state.samples.length >= CHATTER_MIN_SAMPLES &&
      oscillatingRatio >= CHATTER_MIN_OSC_RATIO &&
      state.settledStreakMs < CHATTER_SETTLED_DECAY_MS &&
      dText < CHATTER_MIN_DTEXT_PROTECTION;
  }

  private computeNonChatterMad(tileMad: ArrayLike<number>, chatterMask: readonly boolean[]): {
    effectiveMad: number;
    contiguousChangedTiles: number;
  } {
    const activeMads: number[] = [];
    const changedFlags = new Array<boolean>(TILE_COUNT).fill(false);

    for (let i = 0; i < TILE_COUNT; i += 1) {
      if (chatterMask[i]) continue;
      const mad = tileMad[i] ?? 0;
      activeMads.push(mad);
      if (mad >= LOCAL_TILE_CHANGE_MAD) {
        changedFlags[i] = true;
      }
    }

    if (activeMads.length === 0) {
      return { effectiveMad: 0, contiguousChangedTiles: 0 };
    }

    // Ignore <= 1 single-tile micro-change (< 5.0 luma) to tolerate blinking IDE carets
    let microChangedIdx = -1;
    let nonZeroTiles = 0;
    for (let i = 0; i < activeMads.length; i += 1) {
      if ((activeMads[i] ?? 0) >= 0.8) {
        nonZeroTiles += 1;
        microChangedIdx = i;
      }
    }

    let sum = 0;
    let count = 0;
    for (let i = 0; i < activeMads.length; i += 1) {
      const m = activeMads[i] ?? 0;
      if (nonZeroTiles === 1 && i === microChangedIdx && m < SINGLE_CARET_TILE_MAD_LIMIT) {
        continue;
      }
      sum += m;
      count += 1;
    }

    const contiguousChangedTiles = findLargestContiguousTileCluster(changedFlags).length;
    return {
      effectiveMad: count > 0 ? sum / count : 0,
      contiguousChangedTiles,
    };
  }

  ingestFrame(
    rgba: RgbaBuffer,
    width: number,
    height: number,
    capturedAtMs?: number,
  ): VisualFrameAnalysis {
    const nowMs = capturedAtMs ?? this.clock();
    const gray = rgbaToGray320x180(rgba, width, height);
    const dHash = computeDHash64FromGray(gray.luma, gray.width, gray.height);
    const pHash = computePHash64FromGray(gray.luma, gray.width, gray.height);
    const tileDText = computeTileTextStrokeDensities(gray);

    const isFirstFrame = this.lastGray === null;
    const tileMad = this.lastGray
      ? computeTileMad(this.lastGray, gray)
      : new Float32Array(TILE_COUNT);
    const dtMs =
      this.lastAdvanceMs !== null ? clampNumber(nowMs - this.lastAdvanceMs, 0, 5_000) : 0;

    if (!isFirstFrame) {
      for (let i = 0; i < TILE_COUNT; i += 1) {
        this.updateTileChatter(i, tileMad[i] ?? 0, tileDText[i] ?? 0, nowMs, dtMs);
      }
    } else {
      for (let i = 0; i < TILE_COUNT; i += 1) {
        const state = this.tiles[i]!;
        state.firstSampledMs = nowMs;
        state.lastDText = tileDText[i] ?? 0;
      }
    }

    const chatterMask = this.getChatterMask();
    const chatterTileRatio = this.getChatterTileRatio();
    const { effectiveMad, contiguousChangedTiles } = this.computeNonChatterMad(tileMad, chatterMask);
    const dText = aggregateGlobalTextDensity(tileDText, chatterMask);
    const qSharp = computeLaplacianSharpnessFromGray(gray, chatterMask);
    const qStable = clampNumber(1 - effectiveMad / 8.0, 0, 1);

    // Track localized pointer/highlight motion before updating lastGray
    let pointerHintBox2d: NormalizedBox2d | null = null;
    if (this.lastGray) {
      pointerHintBox2d = computePointerMotionHintFromGray(this.lastGray, gray, chatterMask);
      if (pointerHintBox2d) {
        this.pointerHistory.push({ tsMs: nowMs, box2d: pointerHintBox2d });
        const cutoff = nowMs - 15_000;
        while (this.pointerHistory.length > 0 && this.pointerHistory[0]!.tsMs < cutoff) {
          this.pointerHistory.shift();
        }
      }
    }

    const frameChanged =
      isFirstFrame ||
      effectiveMad >= NON_CHATTER_SETTLE_MAD_LIMIT ||
      contiguousChangedTiles >= 2;

    if (frameChanged) {
      this.lastChangedFrameTs = nowMs;
      this.settledEmittedForPlateau = false;
      this.silentTriggeredForPlateau = false;
    }

    this.lastGray = gray;
    this.lastDHash = dHash;
    this.lastPHash = pHash;
    this.lastTileDText = tileDText;
    this.lastGlobalDText = dText;
    this.lastAdvanceMs = nowMs;

    const settledDurationMs =
      this.trackLive && !this.trackMuted && this.lastChangedFrameTs !== null
        ? Math.max(0, nowMs - this.lastChangedFrameTs)
        : 0;
    const isSettled =
      this.trackLive && !this.trackMuted && settledDurationMs >= this.settleDurationMs;
    const sceneSettled = isSettled && !this.settledEmittedForPlateau;
    if (sceneSettled) {
      this.settledEmittedForPlateau = true;
    }

    const silentTrigger = this.evaluateCurrentSilentTrigger(settledDurationMs, chatterMask, chatterTileRatio);

    return {
      capturedAtMs: nowMs,
      dHash,
      pHash,
      dText,
      tileDText,
      tileMad,
      nonChatterMad: effectiveMad,
      chatterMask,
      chatterTileRatio,
      qSharp,
      qStable,
      frameChanged,
      isSettled,
      sceneSettled,
      settledDurationMs,
      pointerHintBox2d,
      silentTrigger,
      gray,
    };
  }

  /**
   * 500ms static-slide clock tick (fixes WGC / ScreenCaptureKit zero-frame deadlock).
   * When trackLive && !trackMuted and no new frame arrived, treats implicit MAD as 0
   * and deterministically emits SCENE_SETTLED once nowMs - lastChangedFrameTs >= 1200ms.
   */
  tick(nowMs?: number): VisualTickResult {
    const ts = nowMs ?? this.clock();
    if (!this.trackLive || this.trackMuted || !this.lastGray || this.lastChangedFrameTs === null) {
      return {
        nowMs: ts,
        trackLive: this.trackLive,
        trackMuted: this.trackMuted,
        isSettled: false,
        sceneSettled: false,
        settledDurationMs: 0,
        chatterMask: this.getChatterMask(),
        chatterTileRatio: this.getChatterTileRatio(),
        silentTrigger: null,
      };
    }

    const dtMs =
      this.lastAdvanceMs !== null ? clampNumber(ts - this.lastAdvanceMs, 0, 5_000) : 0;
    if (dtMs > 0) {
      for (let i = 0; i < TILE_COUNT; i += 1) {
        this.updateTileChatter(i, 0, this.lastTileDText[i] ?? 0, ts, dtMs);
      }
      this.lastAdvanceMs = ts;
    }

    const chatterMask = this.getChatterMask();
    const chatterTileRatio = this.getChatterTileRatio();
    const settledDurationMs = Math.max(0, ts - this.lastChangedFrameTs);
    const isSettled = settledDurationMs >= this.settleDurationMs;
    const sceneSettled = isSettled && !this.settledEmittedForPlateau;
    if (sceneSettled) {
      this.settledEmittedForPlateau = true;
    }

    const silentTrigger = this.evaluateCurrentSilentTrigger(
      settledDurationMs,
      chatterMask,
      chatterTileRatio,
    );

    return {
      nowMs: ts,
      trackLive: this.trackLive,
      trackMuted: this.trackMuted,
      isSettled,
      sceneSettled,
      settledDurationMs,
      chatterMask,
      chatterTileRatio,
      silentTrigger,
    };
  }

  private evaluateCurrentSilentTrigger(
    settledDurationMs: number,
    chatterMask: readonly boolean[],
    chatterTileRatio: number,
  ): SilentVisualTriggerResult {
    if (!this.lastGray || !this.lastDHash || !this.lastPHash || this.silentTriggeredForPlateau) {
      return {
        triggered: false,
        reason: 'below_change_threshold',
        globalDHashDistance: 0,
        globalPHashDistance: 0,
        maxContiguousChangedTextTiles: 0,
        localChangedTextDensity: 0,
        changedClusterBox2d: null,
      };
    }

    const result = evaluateSilentVisualTrigger({
      currentGray: this.lastGray,
      currentDHash: this.lastDHash,
      currentPHash: this.lastPHash,
      currentTileDText: this.lastTileDText,
      currentGlobalDText: this.lastGlobalDText,
      chatterMask,
      chatterTileRatio,
      settledDurationMs,
      previousGray: this.lastCommittedGray,
      previousDHash: this.lastCommittedDHash,
      previousPHash: this.lastCommittedPHash,
      minStableMs: this.silentStableMs,
    });
    if (result.triggered) {
      this.silentTriggeredForPlateau = true;
      this.lastCommittedGray = this.lastGray;
      this.lastCommittedDHash = this.lastDHash;
      this.lastCommittedPHash = this.lastPHash;
    }
    return result;
  }

  /**
   * Returns aggregated pointer/highlight hint box in [tCueMs - 4000, tCueMs + 2000].
   */
  getPointerHint(
    tCueMs: number,
    lookbackMs = 4_000,
    lookaheadMs = 2_000,
  ): NormalizedBox2d | null {
    const startMs = tCueMs - lookbackMs;
    const endMs = tCueMs + lookaheadMs;
    const matches = this.pointerHistory.filter(
      (entry) => entry.tsMs >= startMs && entry.tsMs <= endMs,
    );
    if (matches.length === 0) return null;

    let sumY0 = 0;
    let sumX0 = 0;
    let sumY1 = 0;
    let sumX1 = 0;
    for (const m of matches) {
      sumY0 += m.box2d[0];
      sumX0 += m.box2d[1];
      sumY1 += m.box2d[2];
      sumX1 += m.box2d[3];
    }
    const n = matches.length;
    return [
      clampInt(sumY0 / n, 0, 999),
      clampInt(sumX0 / n, 0, 999),
      clampInt(sumY1 / n, 1, 1000),
      clampInt(sumX1 / n, 1, 1000),
    ];
  }

  /**
   * Registers or resets an active entity ROI for unfolding ink growth and pre-erasure tracking.
   */
  registerEntityRoi(
    entityId: string,
    targetBox2d: NormalizedBox2d,
    rgba: RgbaBuffer,
    width: number,
    height: number,
    capturedAtMs?: number,
  ): RoiInkMeasurement {
    const ts = capturedAtMs ?? this.clock();
    const measurement = measureRoiInkMetrics(rgba, width, height, targetBox2d);
    this.trackedRois.set(entityId, {
      targetBox2d,
      baselineInkRatio: measurement.foregroundInkRatio,
      peakInkRatio: measurement.foregroundInkRatio,
      peakDTextRoi: measurement.dTextRoi,
      peakTimestampMs: ts,
    });
    return measurement;
  }

  /**
   * Evaluates ink growth (>= 10% unfolding) and pre-erasure (>= 30% ink + >= 25% D_text drop)
   * strictly inside the registered entity's targetBox2d ROI.
   */
  updateEntityRoiInk(
    entityId: string,
    rgba: RgbaBuffer,
    width: number,
    height: number,
    capturedAtMs?: number,
  ): RoiInkEvaluation | null {
    const state = this.trackedRois.get(entityId);
    if (!state) return null;
    const ts = capturedAtMs ?? this.clock();
    const current = measureRoiInkMetrics(rgba, width, height, state.targetBox2d);

    const evaluation = evaluateRoiInkChange({
      baselineInkRatio: state.baselineInkRatio,
      peakInkRatio: state.peakInkRatio,
      peakDTextRoi: state.peakDTextRoi,
      peakTimestampMs: state.peakTimestampMs,
      current,
      capturedAtMs: ts,
    });

    if (current.foregroundInkRatio >= state.peakInkRatio) {
      state.peakInkRatio = current.foregroundInkRatio;
      state.peakDTextRoi = Math.max(state.peakDTextRoi, current.dTextRoi);
      state.peakTimestampMs = ts;
    }

    return evaluation;
  }

  commitEntityRoiBaseline(entityId: string, inkRatio: number): void {
    const state = this.trackedRois.get(entityId);
    if (!state) return;
    state.baselineInkRatio = inkRatio;
  }

  removeEntityRoi(entityId: string): void {
    this.trackedRois.delete(entityId);
  }
}

// ---------------------------------------------------------------------------
// 7. Peak-Clarity Scorer S(f) with Minority-Burst P_occlude
// ---------------------------------------------------------------------------

export interface CandidateFrameInput {
  readonly frameId?: string;
  readonly capturedAtMs: number;
  readonly rgba: RgbaBuffer;
  readonly width: number;
  readonly height: number;
  readonly chatterMask?: readonly boolean[];
  readonly nonChatterMad?: number;
}

export interface ScoredCandidateFrame {
  readonly index: number;
  readonly frameId: string | null;
  readonly capturedAtMs: number;
  readonly score: number;
  readonly qSharp: number;
  readonly qStable: number;
  readonly pOcclude: number;
  readonly qText: number;
}

/**
 * Scores candidate frames in a settled plateau using:
 *   S(f) = 0.35 * Q_sharp + 0.30 * Q_stable + 0.20 * (1 - P_occlude) + 0.15 * Q_text
 *
 * P_occlude strictly penalizes minority transient bursts (< 45% of plateau differing
 * from the temporal plateau median), avoiding median inversion on genuine transitions.
 */
function computeTemporalMedianGray(grays: readonly GrayFrame[]): GrayFrame | null {
  const n = grays.length;
  if (n < 3) return null;
  const pixelCount = SENSOR_WIDTH * SENSOR_HEIGHT;
  const medianLuma = new Uint8Array(pixelCount);
  const scratch = new Uint8Array(n);
  const mid = n >> 1;
  for (let p = 0; p < pixelCount; p += 1) {
    for (let i = 0; i < n; i += 1) {
      scratch[i] = grays[i]!.luma[p] ?? 0;
    }
    scratch.sort();
    medianLuma[p] = scratch[mid] ?? 0;
  }
  return { width: SENSOR_WIDTH, height: SENSOR_HEIGHT, luma: medianLuma };
}

function computeTileBurstStats(
  medianGray: GrayFrame | null,
  grays: readonly GrayFrame[],
): { frameMedianTileMads: Float32Array[]; tileBurstCounts: Int32Array } {
  const frameMedianTileMads: Float32Array[] = [];
  const tileBurstCounts = new Int32Array(TILE_COUNT);
  if (!medianGray) return { frameMedianTileMads, tileBurstCounts };
  for (const gray of grays) {
    const mads = computeTileMad(medianGray, gray);
    frameMedianTileMads.push(mads);
    for (let t = 0; t < TILE_COUNT; t += 1) {
      if ((mads[t] ?? 0) > 6.0) {
        tileBurstCounts[t] = (tileBurstCounts[t] ?? 0) + 1;
      }
    }
  }
  return { frameMedianTileMads, tileBurstCounts };
}

function estimateFrameNeighborMad(
  grays: readonly GrayFrame[],
  index: number,
  mask?: readonly boolean[],
): number {
  const n = grays.length;
  if (n <= 1) return 0;
  const gray = grays[index]!;
  const neighborIndices: number[] = [];
  if (index > 0) neighborIndices.push(index - 1);
  if (index < n - 1) neighborIndices.push(index + 1);
  let neighborMadSum = 0;
  for (const ni of neighborIndices) {
    const pairMads = computeTileMad(grays[ni]!, gray);
    let tileSum = 0;
    let tileCnt = 0;
    for (let t = 0; t < TILE_COUNT; t += 1) {
      if (mask?.[t]) continue;
      tileSum += pairMads[t] ?? 0;
      tileCnt += 1;
    }
    neighborMadSum += tileCnt > 0 ? tileSum / tileCnt : 0;
  }
  return neighborIndices.length > 0 ? neighborMadSum / neighborIndices.length : 0;
}

function computeMinorityBurstOcclusion(
  mads: Float32Array | undefined,
  tileBurstCounts: Int32Array,
  frameCount: number,
  mask?: readonly boolean[],
): number {
  if (!mads) return 0;
  let occludedTiles = 0;
  let nonChatterTiles = 0;
  for (let t = 0; t < TILE_COUNT; t += 1) {
    if (mask?.[t]) continue;
    nonChatterTiles += 1;
    const burstFraction = (tileBurstCounts[t] ?? 0) / frameCount;
    if (burstFraction > 0 && burstFraction < 0.45 && (mads[t] ?? 0) > 6.0) {
      occludedTiles += 1;
    }
  }
  if (nonChatterTiles <= 0 || occludedTiles <= 0) return 0;
  return clampNumber((occludedTiles / nonChatterTiles) * 4.0, 0, 1);
}

export function scoreCandidateFrames(
  frames: readonly CandidateFrameInput[],
): ScoredCandidateFrame[] {
  const n = frames.length;
  if (n === 0) return [];

  const grays: GrayFrame[] = frames.map((f) => rgbaToGray320x180(f.rgba, f.width, f.height));
  const medianGray = computeTemporalMedianGray(grays);
  const { frameMedianTileMads, tileBurstCounts } = computeTileBurstStats(medianGray, grays);

  return frames.map((frame, i) => {
    const gray = grays[i]!;
    const mask = frame.chatterMask;
    const tileDText = computeTileTextStrokeDensities(gray);
    const qText = aggregateGlobalTextDensity(tileDText, mask);
    const qSharp = computeLaplacianSharpnessFromGray(gray, mask);
    const mad = frame.nonChatterMad ?? estimateFrameNeighborMad(grays, i, mask);
    const qStable = clampNumber(1 - mad / 8.0, 0, 1);
    const pOcclude = computeMinorityBurstOcclusion(frameMedianTileMads[i], tileBurstCounts, n, mask);
    const score = clampNumber(
      0.35 * qSharp + 0.30 * qStable + 0.20 * (1 - pOcclude) + 0.15 * qText,
      0,
      1,
    );
    return {
      index: i,
      frameId: frame.frameId ?? null,
      capturedAtMs: frame.capturedAtMs,
      score,
      qSharp,
      qStable,
      pOcclude,
      qText,
    };
  });
}

export function pickBestCandidateFrame(
  frames: readonly CandidateFrameInput[],
): ScoredCandidateFrame | null {
  const scored = scoreCandidateFrames(frames);
  if (scored.length === 0) return null;
  let best = scored[0]!;
  for (let i = 1; i < scored.length; i += 1) {
    if (scored[i]!.score > best.score) {
      best = scored[i]!;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// 8. Safe-Margin P90 Edge-Snapped Cropper
// ---------------------------------------------------------------------------

export interface EdgeSnappedCropOptions {
  /** Asymmetric vertical safe padding in 0..1000 units (default 20). */
  readonly padY?: number;
  /** Asymmetric horizontal safe padding in 0..1000 units (default 24). */
  readonly padX?: number;
  /** Maximum outward border nudge in 0..1000 units (default 32). */
  readonly maxNudge?: number;
  /** Outward nudge increment in 0..1000 units (default 4). */
  readonly nudgeStep?: number;
  /** Giant box area ratio threshold vs stageBox (default 0.92). */
  readonly giantBoxAreaRatio?: number;
}

export interface EdgeSnappedCropResult {
  readonly cropBox2d: NormalizedBox2d;
  readonly stageBox2d: NormalizedBox2d;
  readonly fellBackToStage: boolean;
  readonly fallbackReason:
    | 'none'
    | 'malformed'
    | 'inverted_or_swapped'
    | 'outside_stage'
    | 'degenerate'
    | 'giant_box';
  readonly nudgesNormalized: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
  readonly borderClean: boolean;
}

function parseRawBox(
  raw: readonly number[] | null | undefined,
  width: number,
  height: number,
): { ok: true; box: MutableBox2d } | { ok: false; reason: 'malformed' | 'inverted_or_swapped' } {
  if (!raw || raw.length !== 4) {
    return { ok: false, reason: 'malformed' };
  }
  let y0 = raw[0]!;
  let x0 = raw[1]!;
  let y1 = raw[2]!;
  let x1 = raw[3]!;
  if (![y0, x0, y1, x1].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { ok: false, reason: 'malformed' };
  }

  // Auto-scale [0..1] floats
  const maxVal = Math.max(y0, x0, y1, x1);
  const minVal = Math.min(y0, x0, y1, x1);
  if (minVal >= 0 && maxVal <= 1.0 && (y1 - y0 > 0 || x1 - x0 > 0)) {
    y0 *= 1000;
    x0 *= 1000;
    y1 *= 1000;
    x1 *= 1000;
  } else if (maxVal > 1000 && width > 0 && height > 0 && y1 <= height && x1 <= width) {
    y0 = (y0 / height) * 1000;
    y1 = (y1 / height) * 1000;
    x0 = (x0 / width) * 1000;
    x1 = (x1 / width) * 1000;
  }

  if (y0 >= y1 || x0 >= x1) {
    return { ok: false, reason: 'inverted_or_swapped' };
  }
  if (y1 <= 0 || x1 <= 0 || y0 >= 1000 || x0 >= 1000) {
    return { ok: false, reason: 'malformed' };
  }

  return {
    ok: true,
    box: [
      clampInt(y0, 0, 1000),
      clampInt(x0, 0, 1000),
      clampInt(y1, 0, 1000),
      clampInt(x1, 0, 1000),
    ],
  };
}

function normalizeStageBox(
  rawStage: readonly number[] | null | undefined,
  width: number,
  height: number,
): NormalizedBox2d {
  const parsed = parseRawBox(rawStage, width, height);
  if (!parsed.ok) return FULL_STAGE_BOX_2D;
  const [y0, x0, y1, x1] = parsed.box;
  if (y1 - y0 < 60 || x1 - x0 < 60) return FULL_STAGE_BOX_2D;
  return [y0, x0, y1, x1];
}

function percentile90(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.9));
  return sorted[idx] ?? 0;
}

interface BorderStripMetrics {
  readonly meanEnergy: number;
  readonly maxContiguousEdgePx: number;
}

interface EdgeSnapCalibration {
  readonly grad: Float32Array;
  readonly strokeEdgeThresh: number;
  readonly eP90Row: number;
  readonly eP90Col: number;
}

type CropBorderSide = 'top' | 'bottom' | 'left' | 'right';

function validateTargetWithinStage(
  targetBox: readonly number[] | null | undefined,
  stageBox2d: NormalizedBox2d,
  w: number,
  h: number,
  giantBoxAreaRatio: number,
):
  | { ok: true; inter: MutableBox2d }
  | { ok: false; reason: EdgeSnappedCropResult['fallbackReason'] } {
  const parsedTarget = parseRawBox(targetBox, w, h);
  if (!parsedTarget.ok) {
    return { ok: false, reason: parsedTarget.reason };
  }

  const [ty0, tx0, ty1, tx1] = parsedTarget.box;
  const rawArea = Math.max(1, (ty1 - ty0) * (tx1 - tx0));
  const interY0 = Math.max(ty0, stageBox2d[0]);
  const interX0 = Math.max(tx0, stageBox2d[1]);
  const interY1 = Math.min(ty1, stageBox2d[2]);
  const interX1 = Math.min(tx1, stageBox2d[3]);
  const interArea =
    interY1 > interY0 && interX1 > interX0 ? (interY1 - interY0) * (interX1 - interX0) : 0;

  if (interArea / rawArea < 0.50) {
    return { ok: false, reason: 'outside_stage' };
  }

  const clampedH = interY1 - interY0;
  const clampedW = interX1 - interX0;
  const aspect = clampedH > 0 ? clampedW / clampedH : 0;
  if (clampedW < 60 || clampedH < 35 || aspect < 0.12 || aspect > 9.0) {
    return { ok: false, reason: 'degenerate' };
  }

  const stageArea = Math.max(1, (stageBox2d[2] - stageBox2d[0]) * (stageBox2d[3] - stageBox2d[1]));
  if (interArea / stageArea > giantBoxAreaRatio) {
    return { ok: false, reason: 'giant_box' };
  }

  return { ok: true, inter: [interY0, interX0, interY1, interX1] };
}

function buildEdgeSnapCalibration(
  rgba: RgbaBuffer,
  w: number,
  h: number,
  stageBox2d: NormalizedBox2d,
  initialCropBox: NormalizedBox2d,
): EdgeSnapCalibration {
  const luma = rgbaToLuma(rgba, w, h);
  const stagePx = boxToPixelRect(stageBox2d, w, h);
  const grad = new Float32Array(w * h);

  for (let y = Math.max(1, stagePx.y0); y < Math.min(h - 1, stagePx.y1); y += 1) {
    const rowOff = y * w;
    for (let x = Math.max(1, stagePx.x0); x < Math.min(w - 1, stagePx.x1); x += 1) {
      grad[rowOff + x] = computeNormalizedSobelAt(luma, w, x, y);
    }
  }

  const initPx = boxToPixelRect(initialCropBox, w, h);
  let lumaSum = 0;
  let lumaSumSq = 0;
  let lumaCount = 0;
  const rowMeans: number[] = [];
  for (let y = initPx.y0; y < initPx.y1; y += 1) {
    const rowOff = y * w;
    let rGradSum = 0;
    for (let x = initPx.x0; x < initPx.x1; x += 1) {
      const v = luma[rowOff + x] ?? 0;
      lumaSum += v;
      lumaSumSq += v * v;
      lumaCount += 1;
      rGradSum += grad[rowOff + x] ?? 0;
    }
    rowMeans.push(rGradSum / Math.max(1, initPx.x1 - initPx.x0));
  }

  const colMeans: number[] = [];
  for (let x = initPx.x0; x < initPx.x1; x += 1) {
    let cGradSum = 0;
    for (let y = initPx.y0; y < initPx.y1; y += 1) {
      cGradSum += grad[y * w + x] ?? 0;
    }
    colMeans.push(cGradSum / Math.max(1, initPx.y1 - initPx.y0));
  }

  const meanLuma = lumaCount > 0 ? lumaSum / lumaCount : 0;
  const meanSq = lumaCount > 0 ? lumaSumSq / lumaCount : 0;
  const sigmaLuma = Math.sqrt(Math.max(0, meanSq - meanLuma * meanLuma));
  return {
    grad,
    strokeEdgeThresh: Math.max(24, 0.9 * sigmaLuma),
    eP90Row: Math.max(4.0, percentile90(rowMeans)),
    eP90Col: Math.max(4.0, percentile90(colMeans)),
  };
}

function inspectCropBorderStrip(
  cal: EdgeSnapCalibration,
  w: number,
  h: number,
  cropBox: NormalizedBox2d,
  side: CropBorderSide,
): BorderStripMetrics {
  const px = boxToPixelRect(cropBox, w, h);
  const isHorizontal = side === 'top' || side === 'bottom';
  const outerLimit = isHorizontal ? h : w;
  let rawStart: number;
  let rawEnd: number;
  let spanStart: number;
  let spanEnd: number;
  if (side === 'top') {
    rawStart = px.y0;
    rawEnd = Math.min(px.y1, px.y0 + 3);
    spanStart = px.x0;
    spanEnd = px.x1;
  } else if (side === 'bottom') {
    rawStart = Math.max(px.y0, px.y1 - 3);
    rawEnd = px.y1;
    spanStart = px.x0;
    spanEnd = px.x1;
  } else if (side === 'left') {
    rawStart = px.x0;
    rawEnd = Math.min(px.x1, px.x0 + 3);
    spanStart = px.y0;
    spanEnd = px.y1;
  } else {
    rawStart = Math.max(px.x0, px.x1 - 3);
    rawEnd = px.x1;
    spanStart = px.y0;
    spanEnd = px.y1;
  }

  const outerStart = clampInt(rawStart, 0, outerLimit - 1);
  const outerEnd = clampInt(rawEnd, outerStart + 1, outerLimit);
  let energySum = 0;
  let count = 0;
  let maxRun = 0;

  for (let o = outerStart; o < outerEnd; o += 1) {
    let run = 0;
    for (let s = spanStart; s < spanEnd; s += 1) {
      const idx = isHorizontal ? o * w + s : s * w + o;
      const g = cal.grad[idx] ?? 0;
      energySum += g;
      count += 1;
      const prevIdx = isHorizontal ? o * w + (s - 1) : (s - 1) * w + o;
      const nextIdx = isHorizontal ? o * w + (s + 1) : (s + 1) * w + o;
      // Bridge 1px interior of a crisp 1px stroke ([edge, 0, edge]) while ignoring isolated 1px noise
      const isEdge =
        g >= cal.strokeEdgeThresh ||
        (s > spanStart &&
          s + 1 < spanEnd &&
          (cal.grad[prevIdx] ?? 0) >= cal.strokeEdgeThresh &&
          (cal.grad[nextIdx] ?? 0) >= cal.strokeEdgeThresh);
      if (isEdge) {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
  }

  return { meanEnergy: count > 0 ? energySum / count : 0, maxContiguousEdgePx: maxRun };
}

const CROP_BORDER_INDEX: Record<CropBorderSide, number> = {
  top: 0,
  left: 1,
  bottom: 2,
  right: 3,
};

function nudgeCropBorderOutward(params: {
  cal: EdgeSnapCalibration;
  w: number;
  h: number;
  cropBox: MutableBox2d;
  stageBox2d: NormalizedBox2d;
  side: CropBorderSide;
  maxNudge: number;
  nudgeStep: number;
}): number {
  const { cal, w, h, cropBox, stageBox2d, side, maxNudge, nudgeStep } = params;
  const isMinSide = side === 'top' || side === 'left';
  const boxIndex = CROP_BORDER_INDEX[side];
  const eP90 = side === 'top' || side === 'bottom' ? cal.eP90Row : cal.eP90Col;

  let totalNudged = 0;
  let active = false;
  while (totalNudged < maxNudge) {
    const current = cropBox[boxIndex]!;
    const bound = stageBox2d[boxIndex]!;
    if (isMinSide ? current <= bound : current >= bound) break;

    const { meanEnergy, maxContiguousEdgePx } = inspectCropBorderStrip(cal, w, h, cropBox, side);
    if (!active) {
      if (meanEnergy <= 0.25 * eP90 && maxContiguousEdgePx < 2) break;
      active = true;
    } else if (meanEnergy <= 0.12 * eP90 && maxContiguousEdgePx === 0) {
      break;
    }

    const next = isMinSide
      ? Math.max(bound, current - nudgeStep)
      : Math.min(bound, current + nudgeStep);
    const delta = Math.abs(next - current);
    if (delta <= 0) break;
    cropBox[boxIndex] = next;
    totalNudged += delta;
  }
  return totalNudged;
}

/**
 * Validates, pads (+20 Y, +24 X), and edge-snaps targetBox strictly within stageBox
 * using P90-calibrated 1D Sobel border energy & contiguous border stroke detection.
 */
export function computeEdgeSnappedCropBox(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  stageBox: readonly number[] | null | undefined,
  targetBox: readonly number[] | null | undefined,
  options: EdgeSnappedCropOptions = {},
): EdgeSnappedCropResult {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  const padY = options.padY ?? 20;
  const padX = options.padX ?? 24;
  const maxNudge = options.maxNudge ?? 32;
  const nudgeStep = Math.max(1, options.nudgeStep ?? 4);
  const giantBoxAreaRatio = options.giantBoxAreaRatio ?? 0.92;

  const stageBox2d = normalizeStageBox(stageBox, w, h);
  const validation = validateTargetWithinStage(targetBox, stageBox2d, w, h, giantBoxAreaRatio);
  if (!validation.ok) {
    return {
      cropBox2d: stageBox2d,
      stageBox2d,
      fellBackToStage: true,
      fallbackReason: validation.reason,
      nudgesNormalized: { top: 0, bottom: 0, left: 0, right: 0 },
      borderClean: true,
    };
  }

  const [interY0, interX0, interY1, interX1] = validation.inter;
  const cropBox: MutableBox2d = [
    Math.max(stageBox2d[0], interY0 - padY),
    Math.max(stageBox2d[1], interX0 - padX),
    Math.min(stageBox2d[2], interY1 + padY),
    Math.min(stageBox2d[3], interX1 + padX),
  ];

  if (w < 6 || h < 6 || rgba.length < w * h * 4) {
    return {
      cropBox2d: [cropBox[0], cropBox[1], cropBox[2], cropBox[3]],
      stageBox2d,
      fellBackToStage: false,
      fallbackReason: 'none',
      nudgesNormalized: { top: 0, bottom: 0, left: 0, right: 0 },
      borderClean: true,
    };
  }

  const cal = buildEdgeSnapCalibration(rgba, w, h, stageBox2d, cropBox);
  const nudge = (side: CropBorderSide): number =>
    nudgeCropBorderOutward({ cal, w, h, cropBox, stageBox2d, side, maxNudge, nudgeStep });

  const nudges = {
    top: nudge('top'),
    bottom: nudge('bottom'),
    left: nudge('left'),
    right: nudge('right'),
  };

  const borderClean = (['top', 'bottom', 'left', 'right'] as const).every(
    (side) => inspectCropBorderStrip(cal, w, h, cropBox, side).maxContiguousEdgePx === 0,
  );

  return {
    cropBox2d: [cropBox[0], cropBox[1], cropBox[2], cropBox[3]],
    stageBox2d,
    fellBackToStage: false,
    fallbackReason: 'none',
    nudgesNormalized: nudges,
    borderClean,
  };
}
