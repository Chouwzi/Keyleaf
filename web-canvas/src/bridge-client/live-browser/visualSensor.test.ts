import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRealBrowserAudioSession, type DisplaySurfaceKind } from './pcAudioEngine';
import {
  BrowserVideoFrameSampler,
  BURST_ENCODE_INTERVAL_MS,
  MAX_RETAINED_RGBA_BYTES,
  RING_MAX_BYTES,
  RING_MAX_FRAMES,
  SCENE_STACK_MAX_BYTES,
  SCENE_STACK_MAX_SCENES,
  SENSOR_ANALYSIS_HEIGHT,
  SENSOR_ANALYSIS_WIDTH,
  type TrackProcessorCtor,
  type VideoFrameLike,
  VisualRingBuffer,
} from './visualRingBuffer';
import {
  computeDHash64,
  computeEdgeSnappedCropBox,
  computeLaplacianSharpness,
  computePHash64,
  computeRoiMad,
  computeTextStrokeDensity,
  computeTileTextStrokeDensities,
  evaluateL1PerceptualDedup,
  evaluateSilentVisualTrigger,
  hammingDistance64,
  type NormalizedBox2d,
  pickBestCandidateFrame,
  rgbaToGray320x180,
  scoreCandidateFrames,
  trackPointerHint,
  VisualTileTracker,
} from './visualSensorMath';

// ---------------------------------------------------------------------------
// Synthetic RGBA Pixel Rendering Helpers (Real Pixel Framebuffers, Zero Mocks)
// ---------------------------------------------------------------------------

interface SyntheticCanvas {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

function createCanvas(
  width: number,
  height: number,
  bg: readonly [number, number, number] = [248, 250, 252],
): SyntheticCanvas {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bg[0];
    rgba[i + 1] = bg[1];
    rgba[i + 2] = bg[2];
    rgba[i + 3] = 255;
  }
  return { width, height, rgba };
}

function cloneCanvas(src: SyntheticCanvas): SyntheticCanvas {
  return {
    width: src.width,
    height: src.height,
    rgba: new Uint8ClampedArray(src.rgba),
  };
}

function invertCanvasPolarity(src: SyntheticCanvas): SyntheticCanvas {
  const out = new Uint8ClampedArray(src.rgba.length);
  for (let i = 0; i < src.rgba.length; i += 4) {
    out[i] = 255 - src.rgba[i]!;
    out[i + 1] = 255 - src.rgba[i + 1]!;
    out[i + 2] = 255 - src.rgba[i + 2]!;
    out[i + 3] = 255;
  }
  return { width: src.width, height: src.height, rgba: out };
}

function shiftBrightness(src: SyntheticCanvas, delta: number): SyntheticCanvas {
  const out = new Uint8ClampedArray(src.rgba.length);
  for (let i = 0; i < src.rgba.length; i += 4) {
    out[i] = Math.max(0, Math.min(255, src.rgba[i]! + delta));
    out[i + 1] = Math.max(0, Math.min(255, src.rgba[i + 1]! + delta));
    out[i + 2] = Math.max(0, Math.min(255, src.rgba[i + 2]! + delta));
    out[i + 3] = 255;
  }
  return { width: src.width, height: src.height, rgba: out };
}

function setPixel(
  canvas: SyntheticCanvas,
  x: number,
  y: number,
  color: readonly [number, number, number],
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= canvas.width || iy >= canvas.height) return;
  const off = (iy * canvas.width + ix) * 4;
  canvas.rgba[off] = color[0];
  canvas.rgba[off + 1] = color[1];
  canvas.rgba[off + 2] = color[2];
  canvas.rgba[off + 3] = 255;
}

function fillRect(
  canvas: SyntheticCanvas,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: readonly [number, number, number],
): void {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(canvas.width, Math.ceil(x0 + w));
  const ey = Math.min(canvas.height, Math.ceil(y0 + h));
  for (let y = sy; y < ey; y += 1) {
    for (let x = sx; x < ex; x += 1) {
      setPixel(canvas, x, y, color);
    }
  }
}

/**
 * Draws realistic crisp bitmap glyph rows (vertical stems, crossbars, loops)
 * inside a bounding rectangle to simulate real slide/PDF/IDE text blocks.
 */
function drawSyntheticTextBlock(
  canvas: SyntheticCanvas,
  x0: number,
  y0: number,
  w: number,
  h: number,
  ink: readonly [number, number, number],
  seed = 1,
): void {
  let state = (seed * 2654435761) >>> 0;
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };

  const lineStep = 9;
  const glyphW = 5;
  const glyphGap = 2;

  for (let ly = y0 + 2; ly + 6 <= y0 + h; ly += lineStep) {
    const lineEnd = x0 + Math.floor(w * (0.72 + nextRand() * 0.25));
    for (let gx = x0 + 2; gx + glyphW <= lineEnd; gx += glyphW + glyphGap) {
      // Word spaces
      if (nextRand() < 0.16) continue;
      const pattern = Math.floor(nextRand() * 5);
      // Left vertical stem
      fillRect(canvas, gx, ly, 1, 6, ink);
      if (pattern === 0) {
        // Right stem + crossbar ('H' / 'A')
        fillRect(canvas, gx + 3, ly, 1, 6, ink);
        fillRect(canvas, gx, ly + 2, 4, 1, ink);
        fillRect(canvas, gx, ly, 4, 1, ink);
      } else if (pattern === 1) {
        // Three horizontal bars ('E' / 'F')
        fillRect(canvas, gx, ly, 4, 1, ink);
        fillRect(canvas, gx, ly + 3, 3, 1, ink);
        fillRect(canvas, gx, ly + 5, 4, 1, ink);
      } else if (pattern === 2) {
        // Boxed loop ('O' / 'D' / '0')
        fillRect(canvas, gx, ly, 4, 1, ink);
        fillRect(canvas, gx + 3, ly, 1, 6, ink);
        fillRect(canvas, gx, ly + 5, 4, 1, ink);
      } else if (pattern === 3) {
        // Diagonal + right stem ('N' / 'M')
        fillRect(canvas, gx + 1, ly + 1, 1, 2, ink);
        fillRect(canvas, gx + 2, ly + 3, 1, 2, ink);
        fillRect(canvas, gx + 3, ly, 1, 6, ink);
      } else {
        // Ascender/descender-style glyph ('b' / 'p')
        fillRect(canvas, gx, ly + 2, 4, 1, ink);
        fillRect(canvas, gx + 3, ly + 2, 1, 4, ink);
        fillRect(canvas, gx, ly + 5, 4, 1, ink);
      }
    }
  }
}

/**
 * Draws a smooth talking-head webcam avatar inside a tile rectangle using radial
 * shading (realistic smooth skin/shirt gradients, low high-frequency stroke density).
 */
function drawSmoothWebcamTile(
  canvas: SyntheticCanvas,
  x0: number,
  y0: number,
  w: number,
  h: number,
  phase: number,
): void {
  const cx = x0 + w * 0.5 + Math.sin(phase) * (w * 0.14);
  const headCy = y0 + h * 0.38 + Math.cos(phase * 1.3) * (h * 0.08);
  const headRx = w * 0.22;
  const headRy = h * 0.26;
  const bodyCy = y0 + h * 0.95;
  const bodyRx = w * 0.42;
  const bodyRy = h * 0.36;

  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      // Soft studio room gradient background
      let r = 82 + ((x - x0) / w) * 20;
      let g = 88 + ((y - y0) / h) * 18;
      let b = 96;

      // Shoulders ellipse
      const bx = (x - cx) / bodyRx;
      const by = (y - bodyCy) / bodyRy;
      const bDist = Math.sqrt(bx * bx + by * by);
      if (bDist < 1.0) {
        const shade = Math.max(0, 1 - bDist * 0.4);
        r = 62 * shade + 24;
        g = 76 * shade + 26;
        b = 104 * shade + 30;
      }

      // Smoothly shaded face ellipse
      const hx = (x - cx) / headRx;
      const hy = (y - headCy) / headRy;
      const hDist = Math.sqrt(hx * hx + hy * hy);
      if (hDist < 1.0) {
        const blend = Math.max(0, 1 - hDist * hDist);
        const lumBoost = 18 * Math.sin(phase * 1.7);
        r = Math.min(255, 165 + 42 * blend + lumBoost);
        g = Math.min(255, 132 + 34 * blend + lumBoost * 0.7);
        b = Math.min(255, 114 + 28 * blend + lumBoost * 0.5);
      }

      setPixel(canvas, x, y, [Math.round(r), Math.round(g), Math.round(b)]);
    }
  }
}

function applyBoxBlur(src: SyntheticCanvas, radius: number): SyntheticCanvas {
  const out = createCanvas(src.width, src.height, [0, 0, 0]);
  const w = src.width;
  const h = src.height;
  for (let y = 0; y < h; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let ky = y0; ky <= y1; ky += 1) {
        const rowOff = ky * w;
        for (let kx = x0; kx <= x1; kx += 1) {
          const p = (rowOff + kx) * 4;
          sr += src.rgba[p]!;
          sg += src.rgba[p + 1]!;
          sb += src.rgba[p + 2]!;
          cnt += 1;
        }
      }
      setPixel(out, x, y, [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)]);
    }
  }
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Perceptual Hashes & Polarity-Invariant Text Stroke Density
// ---------------------------------------------------------------------------

describe('1. Stage-0 Perceptual Hashes & Polarity-Invariant Light PDF vs Dark-Mode IDE', () => {
  it('produces deterministic 16-char dHash64/pHash64 resilient to brightness shift and sensitive to new slides', () => {
    const slideA = createCanvas(320, 180, [245, 247, 250]);
    fillRect(slideA, 0, 0, 320, 32, [30, 58, 138]);
    drawSyntheticTextBlock(slideA, 20, 44, 260, 110, [18, 24, 38], 11);

    const slideABrighter = shiftBrightness(slideA, 14);

    const slideB = createCanvas(320, 180, [245, 247, 250]);
    fillRect(slideB, 0, 0, 110, 180, [15, 23, 42]);
    fillRect(slideB, 140, 20, 160, 60, [220, 38, 38]);
    drawSyntheticTextBlock(slideB, 140, 96, 160, 70, [18, 24, 38], 99);

    const dA = computeDHash64(slideA.rgba, slideA.width, slideA.height);
    const pA = computePHash64(slideA.rgba, slideA.width, slideA.height);
    expect(dA).toMatch(/^[0-9a-f]{16}$/);
    expect(pA).toMatch(/^[0-9a-f]{16}$/);
    expect(hammingDistance64(dA, dA)).toBe(0);
    expect(hammingDistance64(pA, pA)).toBe(0);

    // Brightness shift leaves structural hashes nearly identical
    const dABright = computeDHash64(slideABrighter.rgba, slideABrighter.width, slideABrighter.height);
    const pABright = computePHash64(slideABrighter.rgba, slideABrighter.width, slideABrighter.height);
    expect(hammingDistance64(dA, dABright)).toBeLessThanOrEqual(3);
    expect(hammingDistance64(pA, pABright)).toBeLessThanOrEqual(3);

    // Distinct slide layout yields strong Hamming separation
    const dB = computeDHash64(slideB.rgba, slideB.width, slideB.height);
    const pB = computePHash64(slideB.rgba, slideB.width, slideB.height);
    expect(hammingDistance64(dA, dB)).toBeGreaterThanOrEqual(12);
    expect(hammingDistance64(pA, pB)).toBeGreaterThanOrEqual(12);
  });

  it('computes identical polarity-invariant D_text on Light PDF and Dark-Mode IDE while rejecting blank/webcam frames', () => {
    const lightPdf = createCanvas(320, 180, [250, 250, 250]);
    drawSyntheticTextBlock(lightPdf, 16, 14, 288, 152, [20, 20, 20], 42);

    const darkIde = invertCanvasPolarity(lightPdf);
    const blankSlide = createCanvas(320, 180, [240, 242, 245]);

    const webcamOnly = createCanvas(320, 180, [75, 80, 90]);
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        drawSmoothWebcamTile(webcamOnly, c * 80, r * 45, 80, 45, r + c * 0.7);
      }
    }

    const dLight = computeTextStrokeDensity(lightPdf.rgba, lightPdf.width, lightPdf.height);
    const dDark = computeTextStrokeDensity(darkIde.rgba, darkIde.width, darkIde.height);
    const dBlank = computeTextStrokeDensity(blankSlide.rgba, blankSlide.width, blankSlide.height);
    const dWebcam = computeTextStrokeDensity(webcamOnly.rgba, webcamOnly.width, webcamOnly.height);

    expect(Math.abs(dLight - dDark)).toBeLessThan(1e-6);
    expect(dLight).toBeGreaterThanOrEqual(0.45);
    expect(dDark).toBeGreaterThanOrEqual(0.45);
    expect(dBlank).toBeLessThan(0.02);
    expect(dWebcam).toBeLessThan(0.16);
  });
});

// ---------------------------------------------------------------------------
// 2. 4x4 Chatter Mask, Static-Slide 500ms Clock Tick & Silent Trigger / Kahoot Q1->Q2
// ---------------------------------------------------------------------------

describe('2. VisualTileTracker — 4x4 Webcam Chatter Mask, 500ms Static-Slide Tick & Kahoot Q1->Q2', () => {
  it('masks oscillating 4x4 webcam tiles while preserving actively edited dark-mode IDE tiles and allowing screen settle', () => {
    let nowMs = 10_000;
    const tracker = new VisualTileTracker({ clock: () => nowMs });

    const baseDarkIde = createCanvas(320, 180, [18, 22, 30]);
    // Main IDE stage covers columns 0..2 (x=0..239), rows 0..3 (y=0..179)
    drawSyntheticTextBlock(baseDarkIde, 8, 8, 224, 164, [225, 232, 245], 7);

    // Feed 10 frames over 4.5s: IDE actively types in tiles (row 1, col 1 & 2) while webcam oscillates in tile 15 (row 3, col 3) and tile 11 (row 2, col 3)
    let latestAnalysis = null;
    for (let step = 0; step < 10; step += 1) {
      const frame = cloneCanvas(baseDarkIde);
      // Simulate live dark-mode IDE typing inside col 1..2 during steps 0..5
      if (step <= 5) {
        fillRect(frame, 82, 48, 148, 42, [18, 22, 30]);
        drawSyntheticTextBlock(frame, 84, 50, 144, 38, [225, 232, 245], 100 + step * 7);
      } else {
        fillRect(frame, 82, 48, 148, 42, [18, 22, 30]);
        drawSyntheticTextBlock(frame, 84, 50, 144, 38, [225, 232, 245], 135);
      }

      // Oscillating talking-head webcam strictly in right-hand tiles 11 (row 2, col 3) & 15 (row 3, col 3)
      drawSmoothWebcamTile(frame, 240, 90, 80, 45, step * 1.1);
      drawSmoothWebcamTile(frame, 240, 135, 80, 45, step * 1.4 + 0.6);

      latestAnalysis = tracker.ingestFrame(frame.rgba, frame.width, frame.height, nowMs);
      nowMs += 500;
    }

    expect(latestAnalysis).not.toBeNull();
    const mask = latestAnalysis!.chatterMask;
    // Oscillating webcam tiles 11 and 15 MUST be masked
    expect(mask[11]).toBe(true);
    expect(mask[15]).toBe(true);

    // Live dark-mode IDE tiles (cols 0..2, especially actively typed tiles 5 & 6) MUST NEVER be masked
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        expect(mask[r * 4 + c], `IDE tile (${r},${c}) must remain unmasked`).toBe(false);
      }
    }

    // Because webcam tiles are masked, IDE became static at step 6 -> settled >= 1.2s by step 9!
    expect(latestAnalysis!.isSettled).toBe(true);
  });

  it('emits SCENE_SETTLED and silent visual trigger via 500ms tick(nowMs) even when 0 new frames arrive (WGC/SCK static-slide fix)', () => {
    let nowMs = 1_000;
    const tracker = new VisualTileTracker({ clock: () => nowMs });
    tracker.setTrackState(true, false);

    const slide = createCanvas(320, 180, [252, 252, 252]);
    drawSyntheticTextBlock(slide, 18, 16, 284, 148, [16, 24, 39], 55);

    // Single incoming frame when slide appears, then ZERO further frames from compositor-damage stream
    const first = tracker.ingestFrame(slide.rgba, slide.width, slide.height, nowMs);
    expect(first.sceneSettled).toBe(false);
    expect(first.isSettled).toBe(false);

    // +500ms: not yet 1200ms
    nowMs = 1_500;
    const t1 = tracker.tick(nowMs);
    expect(t1.sceneSettled).toBe(false);
    expect(t1.isSettled).toBe(false);

    // +1000ms: still < 1200ms
    nowMs = 2_000;
    const t2 = tracker.tick(nowMs);
    expect(t2.sceneSettled).toBe(false);

    // +1500ms: deterministically crosses 1200ms settle AND 1500ms silent visual trigger!
    nowMs = 2_500;
    const t3 = tracker.tick(nowMs);
    expect(t3.sceneSettled).toBe(true);
    expect(t3.isSettled).toBe(true);
    expect(t3.silentTrigger?.triggered).toBe(true);

    // Subsequent tick does not re-emit duplicate sceneSettled for the same static plateau
    nowMs = 3_000;
    const t4 = tracker.tick(nowMs);
    expect(t4.sceneSettled).toBe(false);
    expect(t4.isSettled).toBe(true);

    // Muted track MUST NOT settle new slides via tick()
    const slide2 = createCanvas(320, 180, [252, 252, 252]);
    drawSyntheticTextBlock(slide2, 18, 16, 284, 148, [16, 24, 39], 88);
    tracker.setTrackState(true, true);
    tracker.ingestFrame(slide2.rgba, slide2.width, slide2.height, 4_000);
    const mutedTick = tracker.tick(6_000);
    expect(mutedTick.sceneSettled).toBe(false);
    expect(mutedTick.isSettled).toBe(false);
  });

  it('detects compact 18% Kahoot/Poll overlays and fixed-chrome Kahoot/Forms Q1->Q2 without L1 false-kill', () => {
    // Part A: Compact ~19% poll overlay appearing in 3 contiguous tiles (cols 2..3, row 1 + col 3, row 2)
    const baseMeeting = createCanvas(320, 180, [242, 245, 248]);
    fillRect(baseMeeting, 0, 0, 320, 26, [30, 41, 59]); // top chrome bar
    fillRect(baseMeeting, 0, 156, 320, 24, [30, 41, 59]); // bottom meeting controls

    const withPoll = cloneCanvas(baseMeeting);
    fillRect(withPoll, 164, 46, 148, 86, [255, 255, 255]); // ~22% overlay covering tiles 6,7,10,11
    drawSyntheticTextBlock(withPoll, 168, 50, 140, 78, [15, 23, 42], 301);

    const grayBase = rgbaToGray320x180(baseMeeting.rgba, baseMeeting.width, baseMeeting.height);
    const grayPoll = rgbaToGray320x180(withPoll.rgba, withPoll.width, withPoll.height);
    const tileDTextPoll = computeTileTextStrokeDensities(grayPoll);
    const dTextPoll = computeTextStrokeDensity(withPoll.rgba, withPoll.width, withPoll.height);

    const pollTrigger = evaluateSilentVisualTrigger({
      currentGray: grayPoll,
      currentDHash: computeDHash64(withPoll.rgba, withPoll.width, withPoll.height),
      currentPHash: computePHash64(withPoll.rgba, withPoll.width, withPoll.height),
      currentTileDText: tileDTextPoll,
      currentGlobalDText: dTextPoll,
      chatterMask: new Array<boolean>(16).fill(false),
      chatterTileRatio: 0,
      settledDurationMs: 1_600,
      previousGray: grayBase,
      previousDHash: computeDHash64(baseMeeting.rgba, baseMeeting.width, baseMeeting.height),
      previousPHash: computePHash64(baseMeeting.rgba, baseMeeting.width, baseMeeting.height),
    });
    expect(pollTrigger.triggered).toBe(true);
    expect(pollTrigger.maxContiguousChangedTextTiles).toBeGreaterThanOrEqual(2);
    expect(pollTrigger.localChangedTextDensity).toBeGreaterThanOrEqual(0.30);

    // Part B: Fixed-chrome Kahoot / Google Forms Q1 -> Q2 (identical 75% outer chrome!)
    const makeFixedChromeQuiz = (questionSeed: number, shiftedLayout: boolean) => {
      const c = createCanvas(320, 180, [70, 23, 143]); // Kahoot purple chrome
      fillRect(c, 0, 0, 320, 34, [45, 15, 98]); // fixed top header
      fillRect(c, 0, 142, 320, 38, [45, 15, 98]); // fixed bottom bar
      fillRect(c, 10, 108, 145, 26, [226, 27, 60]); // fixed red answer button
      fillRect(c, 165, 108, 145, 26, [19, 104, 206]); // fixed blue answer button
      // Inner question card (tiles 5 & 6: x=80..240, y=45..95)
      fillRect(c, 78, 44, 164, 52, [255, 255, 255]);
      if (shiftedLayout) {
        drawSyntheticTextBlock(c, 84, 48, 152, 44, [15, 23, 42], questionSeed);
      } else {
        drawSyntheticTextBlock(c, 82, 46, 156, 46, [15, 23, 42], questionSeed);
      }
      return c;
    };

    const quizQ1 = makeFixedChromeQuiz(501, false);
    const quizQ2 = makeFixedChromeQuiz(999, true);
    const innerStageBox: NormalizedBox2d = [240, 240, 540, 760];

    const grayQ1 = rgbaToGray320x180(quizQ1.rgba, quizQ1.width, quizQ1.height);
    const grayQ2 = rgbaToGray320x180(quizQ2.rgba, quizQ2.width, quizQ2.height);
    const dQ1 = computeDHash64(quizQ1.rgba, quizQ1.width, quizQ1.height);
    const pQ1 = computePHash64(quizQ1.rgba, quizQ1.width, quizQ1.height);
    const dQ2 = computeDHash64(quizQ2.rgba, quizQ2.width, quizQ2.height);
    const pQ2 = computePHash64(quizQ2.rgba, quizQ2.width, quizQ2.height);

    // Silent trigger catches Q1 -> Q2 via inner-stage contiguous high-text tile delta
    const q1ToQ2Trigger = evaluateSilentVisualTrigger({
      currentGray: grayQ2,
      currentDHash: dQ2,
      currentPHash: pQ2,
      currentTileDText: computeTileTextStrokeDensities(grayQ2),
      currentGlobalDText: computeTextStrokeDensity(quizQ2.rgba, quizQ2.width, quizQ2.height),
      chatterMask: new Array<boolean>(16).fill(false),
      chatterTileRatio: 0,
      settledDurationMs: 1_700,
      previousGray: grayQ1,
      previousDHash: dQ1,
      previousPHash: pQ1,
    });
    expect(q1ToQ2Trigger.triggered).toBe(true);

    // L1 dedup MUST NOT falsely kill Q1 -> Q2 (even if global chrome keeps dHash/pHash close!)
    const roiMadQ1Q2 = computeRoiMad(grayQ1, grayQ2, innerStageBox);
    expect(roiMadQ1Q2).toBeGreaterThanOrEqual(1.8);
    const dedupQ1Q2 = evaluateL1PerceptualDedup({
      prevDHash: dQ1,
      currDHash: dQ2,
      prevPHash: pQ1,
      currPHash: pQ2,
      roiMad: roiMadQ1Q2,
      prevCanonicalLabel: 'Quiz Question 1',
      currCanonicalLabel: 'Quiz Question 2',
      prevOcrSummary: 'What is the time complexity of binary search?',
      currOcrSummary: 'Which traversal yields sorted order in a BST?',
    });
    expect(dedupQ1Q2.isDuplicate).toBe(false);

    // Even WITHOUT labels/OCR, ROI pixel MAD alone protects Q1 -> Q2 from false L1 kill!
    const dedupQ1Q2PixelOnly = evaluateL1PerceptualDedup({
      prevDHash: dQ1,
      currDHash: dQ1, // worst-case identical global chrome hash
      prevPHash: pQ1,
      currPHash: pQ1,
      roiMad: roiMadQ1Q2,
    });
    expect(dedupQ1Q2PixelOnly.isDuplicate).toBe(false);
    expect(dedupQ1Q2PixelOnly.reason).toBe('roi_pixel_delta');

    // Truly identical Q1 frame IS hard-dropped by L1 dedup
    const dedupSame = evaluateL1PerceptualDedup({
      prevDHash: dQ1,
      currDHash: dQ1,
      prevPHash: pQ1,
      currPHash: pQ1,
      roiMad: computeRoiMad(grayQ1, grayQ1, innerStageBox),
      prevCanonicalLabel: 'Quiz Question 1',
      currCanonicalLabel: 'Quiz Question 1',
      prevOcrSummary: 'What is the time complexity of binary search?',
      currOcrSummary: 'What is the time complexity of binary search?',
    });
    expect(dedupSame.isDuplicate).toBe(true);
    expect(dedupSame.reason).toBe('hard_duplicate');
  });

  it('tracks localized cursor/highlight motion centroid inside [t-4s, t+2s] into pointerHintBox2d', () => {
    let nowMs = 20_000;
    const tracker = new VisualTileTracker({ clock: () => nowMs });

    const slide = createCanvas(320, 180, [250, 250, 250]);
    drawSyntheticTextBlock(slide, 16, 14, 288, 152, [20, 25, 35], 19);

    tracker.ingestFrame(slide.rgba, slide.width, slide.height, nowMs);

    // Lecturer draws a yellow highlight / laser pointer strictly around Question 3 (x=175..225, y=100..124 -> norm ~[555..690, 546..703])
    nowMs = 21_000;
    const highlighted = cloneCanvas(slide);
    fillRect(highlighted, 178, 102, 46, 20, [250, 204, 21]);
    const analysis = tracker.ingestFrame(highlighted.rgba, highlighted.width, highlighted.height, nowMs);

    const directHint = trackPointerHint(slide.rgba, highlighted.rgba, slide.width, slide.height);
    expect(directHint).not.toBeNull();
    expect(analysis.pointerHintBox2d).not.toBeNull();

    // Query rolling window for a cue at t = 23_000 (21_000 is inside [19_000, 25_000])
    const hint = tracker.getPointerHint(23_000);
    expect(hint).not.toBeNull();
    const [hy0, hx0, hy1, hx1] = hint!;
    const centerY = (hy0 + hy1) / 2;
    const centerX = (hx0 + hx1) / 2;
    expect(centerX).toBeGreaterThan(520);
    expect(centerX).toBeLessThan(740);
    expect(centerY).toBeGreaterThan(520);
    expect(centerY).toBeLessThan(740);

    // Outside lookback window returns null
    expect(tracker.getPointerHint(30_000)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Peak-Clarity Scorer S(f): Box-Blurred WebRTC Drop & Minority Transient Toast
// ---------------------------------------------------------------------------

describe('3. Peak-Clarity Scorer S(f) — WebRTC Blur Drop & Minority-Burst P_occlude', () => {
  it('detects box-blurred WebRTC quality drops and ranks sharp frames decisively above blurred ones', () => {
    const crisp = createCanvas(320, 180, [250, 250, 250]);
    drawSyntheticTextBlock(crisp, 16, 16, 288, 148, [16, 24, 39], 77);
    const blurred = applyBoxBlur(crisp, 2); // 5x5 box blur simulating WebRTC bitrate drop

    const sharpScore = computeLaplacianSharpness(crisp.rgba, crisp.width, crisp.height);
    const blurScore = computeLaplacianSharpness(blurred.rgba, blurred.width, blurred.height);

    expect(sharpScore).toBeGreaterThan(0.50);
    expect(blurScore).toBeLessThan(0.25);
    expect(sharpScore - blurScore).toBeGreaterThanOrEqual(0.25);

    const scored = scoreCandidateFrames([
      { frameId: 'f_blur', capturedAtMs: 1_000, rgba: blurred.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'f_crisp', capturedAtMs: 1_500, rgba: crisp.rgba, width: 320, height: 180, nonChatterMad: 0 },
    ]);
    expect(scored[1]!.score).toBeGreaterThan(scored[0]!.score + 0.12);
    expect(pickBestCandidateFrame([
      { frameId: 'f_blur', capturedAtMs: 1_000, rgba: blurred.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'f_crisp', capturedAtMs: 1_500, rgba: crisp.rgba, width: 320, height: 180, nonChatterMad: 0 },
    ])?.frameId).toBe('f_crisp');
  });

  it('penalizes minority transient OS toast occlusion via P_occlude without median-inverting persistent content', () => {
    const cleanSlide = createCanvas(320, 180, [250, 250, 252]);
    drawSyntheticTextBlock(cleanSlide, 14, 14, 290, 110, [18, 24, 38], 33);

    // 1 out of 5 frames (20% < 45%) has a crisp OS notification toast covering 2 bottom-right tiles
    const toastFrame = cloneCanvas(cleanSlide);
    fillRect(toastFrame, 168, 118, 146, 56, [15, 23, 42]);
    drawSyntheticTextBlock(toastFrame, 174, 124, 134, 44, [248, 250, 252], 91);

    const plateau = [
      { frameId: 'clean_0', capturedAtMs: 1_000, rgba: cleanSlide.rgba, width: 320, height: 180 },
      { frameId: 'clean_1', capturedAtMs: 1_500, rgba: cleanSlide.rgba, width: 320, height: 180 },
      { frameId: 'toast_2', capturedAtMs: 2_000, rgba: toastFrame.rgba, width: 320, height: 180 },
      { frameId: 'clean_3', capturedAtMs: 2_500, rgba: cleanSlide.rgba, width: 320, height: 180 },
      { frameId: 'clean_4', capturedAtMs: 3_000, rgba: cleanSlide.rgba, width: 320, height: 180 },
    ];

    const scored = scoreCandidateFrames(plateau);
    expect(scored[2]!.pOcclude).toBeGreaterThan(0.25);
    expect(scored[0]!.pOcclude).toBe(0);
    expect(scored[4]!.pOcclude).toBe(0);

    const best = pickBestCandidateFrame(plateau);
    expect(best?.frameId).not.toBe('toast_2');
    expect(best?.pOcclude).toBe(0);

    // Majority persistent content (3/5 = 60% >= 45%) MUST NOT suffer median inversion (P_occlude === 0)
    const majorityPlateau = [
      { frameId: 'old_0', capturedAtMs: 1_000, rgba: cleanSlide.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'old_1', capturedAtMs: 1_500, rgba: cleanSlide.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'new_2', capturedAtMs: 2_000, rgba: toastFrame.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'new_3', capturedAtMs: 2_500, rgba: toastFrame.rgba, width: 320, height: 180, nonChatterMad: 0 },
      { frameId: 'new_4', capturedAtMs: 3_000, rgba: toastFrame.rgba, width: 320, height: 180, nonChatterMad: 0 },
    ];
    const majorityScored = scoreCandidateFrames(majorityPlateau);
    expect(majorityScored[2]!.pOcclude).toBe(0);
    expect(majorityScored[3]!.pOcclude).toBe(0);
    expect(majorityScored[4]!.pOcclude).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Safe-Margin P90 Edge-Snapped Cropper (Vietnamese Diacritics & Fallbacks)
// ---------------------------------------------------------------------------

describe('4. Safe-Margin P90 Edge-Snapped Cropper — Vietnamese Strokes & Malformed Fallbacks', () => {
  it('preserves 100% of Vietnamese ascender/descender diacritics and 1px fraction-bar strokes in both light and dark modes, clamped to stageBox', () => {
    const width = 640;
    const height = 360;
    // Stage excludes right-hand webcam sidebar (x > 820) and top/bottom chrome
    const stageBox: NormalizedBox2d = [60, 40, 940, 820];

    const buildVietnameseEquationSlide = (darkMode: boolean) => {
      const bg: readonly [number, number, number] = darkMode ? [18, 22, 30] : [252, 253, 255];
      const ink: readonly [number, number, number] = darkMode ? [242, 246, 255] : [15, 23, 42];
      const c = createCanvas(width, height, bg);

      // Draw webcam noise strictly outside stageBox (x > 820 -> px > 525) to prove strict stage clamping
      drawSmoothWebcamTile(c, 535, 30, 95, 300, 1.2);

      // Interior text body inside normalized [260, 220, 620, 660] -> px x=[141..422], y=[94..223]
      drawSyntheticTextBlock(c, 152, 108, 256, 100, ink, 404);

      const strokeCoords: Array<{ x: number; y: number }> = [];
      const markStrokeRect = (x0: number, y0: number, rw: number, rh: number) => {
        fillRect(c, x0, y0, rw, rh, ink);
        for (let y = y0; y < y0 + rh; y += 1) {
          for (let x = x0; x < x0 + rw; x += 1) {
            strokeCoords.push({ x, y });
          }
        }
      };

      // Top border-crossing Vietnamese circumflex + acute accent ("ế" at y=89..96, crossing initial y0=94!)
      markStrokeRect(210, 91, 8, 2); // circumflex crown
      markStrokeRect(216, 89, 5, 2); // acute accent stroke
      markStrokeRect(212, 93, 2, 5); // ascender stem into interior

      // Bottom border-crossing descender ("g / q / p" tail at y=220..228, crossing initial y1=223!)
      markStrokeRect(260, 220, 2, 7);
      markStrokeRect(256, 226, 7, 2);

      // Left & right border-crossing 1px horizontal fraction bar (y=158, extending x=134..430, crossing x0=141 and x1=422!)
      markStrokeRect(134, 158, 16, 1);
      markStrokeRect(414, 158, 16, 1);

      return { canvas: c, strokeCoords };
    };

    const tightTargetBox: NormalizedBox2d = [260, 220, 620, 660];

    for (const darkMode of [false, true]) {
      const { canvas, strokeCoords } = buildVietnameseEquationSlide(darkMode);

      // Test with padY=0, padX=0 specifically to exercise the P90 border-nudge engine directly!
      const snappedTight = computeEdgeSnappedCropBox(
        canvas.rgba,
        canvas.width,
        canvas.height,
        stageBox,
        tightTargetBox,
        { padY: 0, padX: 0, maxNudge: 32, nudgeStep: 4 },
      );

      expect(snappedTight.fellBackToStage).toBe(false);
      expect(snappedTight.nudgesNormalized.top).toBeGreaterThan(0);
      expect(snappedTight.nudgesNormalized.bottom).toBeGreaterThan(0);
      expect(snappedTight.nudgesNormalized.left).toBeGreaterThan(0);
      expect(snappedTight.nudgesNormalized.right).toBeGreaterThan(0);

      // Strictly clamped inside stageBox
      expect(snappedTight.cropBox2d[0]).toBeGreaterThanOrEqual(stageBox[0]);
      expect(snappedTight.cropBox2d[1]).toBeGreaterThanOrEqual(stageBox[1]);
      expect(snappedTight.cropBox2d[2]).toBeLessThanOrEqual(stageBox[2]);
      expect(snappedTight.cropBox2d[3]).toBeLessThanOrEqual(stageBox[3]);

      // Verify 100% containment of every single Vietnamese diacritic, descender & fraction-bar pixel!
      const pxY0 = Math.round((snappedTight.cropBox2d[0] / 1000) * height);
      const pxX0 = Math.round((snappedTight.cropBox2d[1] / 1000) * width);
      const pxY1 = Math.round((snappedTight.cropBox2d[2] / 1000) * height);
      const pxX1 = Math.round((snappedTight.cropBox2d[3] / 1000) * width);

      let contained = 0;
      for (const pt of strokeCoords) {
        if (pt.x >= pxX0 && pt.x < pxX1 && pt.y >= pxY0 && pt.y < pxY1) {
          contained += 1;
        }
      }
      expect(contained).toBe(strokeCoords.length);

      // Also verify default asymmetric padding (+20 Y, +24 X) stays strictly inside stageBox
      const nearStageRight: NormalizedBox2d = [70, 500, 930, 815];
      const clampedDefault = computeEdgeSnappedCropBox(
        canvas.rgba,
        canvas.width,
        canvas.height,
        stageBox,
        nearStageRight,
      );
      expect(clampedDefault.cropBox2d[0]).toBeGreaterThanOrEqual(stageBox[0]);
      expect(clampedDefault.cropBox2d[1]).toBeGreaterThanOrEqual(stageBox[1]);
      expect(clampedDefault.cropBox2d[2]).toBeLessThanOrEqual(stageBox[2]);
      expect(clampedDefault.cropBox2d[3]).toBeLessThanOrEqual(stageBox[3]);
    }
  });

  it('falls back cleanly to stageBox on malformed, swapped/inverted, out-of-stage, degenerate, and giant (>92%) targetBox', () => {
    const slide = createCanvas(320, 180, [248, 250, 252]);
    const stageBox: NormalizedBox2d = [100, 100, 900, 850];

    const malformed = computeEdgeSnappedCropBox(slide.rgba, 320, 180, stageBox, [NaN, 120, 400, 500]);
    expect(malformed.fellBackToStage).toBe(true);
    expect(malformed.fallbackReason).toBe('malformed');
    expect(malformed.cropBox2d).toEqual(stageBox);

    const swapped = computeEdgeSnappedCropBox(slide.rgba, 320, 180, stageBox, [600, 200, 300, 500]);
    expect(swapped.fellBackToStage).toBe(true);
    expect(swapped.fallbackReason).toBe('inverted_or_swapped');
    expect(swapped.cropBox2d).toEqual(stageBox);

    const outside = computeEdgeSnappedCropBox(slide.rgba, 320, 180, stageBox, [100, 860, 500, 990]);
    expect(outside.fellBackToStage).toBe(true);
    expect(outside.fallbackReason).toBe('outside_stage');
    expect(outside.cropBox2d).toEqual(stageBox);

    const degenerate = computeEdgeSnappedCropBox(slide.rgba, 320, 180, stageBox, [200, 200, 220, 240]);
    expect(degenerate.fellBackToStage).toBe(true);
    expect(degenerate.fallbackReason).toBe('degenerate');
    expect(degenerate.cropBox2d).toEqual(stageBox);

    // >92% of stage area -> giant_box fallback to stageBox
    const giant = computeEdgeSnappedCropBox(slide.rgba, 320, 180, stageBox, [105, 105, 895, 845]);
    expect(giant.fellBackToStage).toBe(true);
    expect(giant.fallbackReason).toBe('giant_box');
    expect(giant.cropBox2d).toEqual(stageBox);
  });
});

// ---------------------------------------------------------------------------
// 5. ROI-Scoped Ink Growth & Pre-Erasure Detector
// ---------------------------------------------------------------------------

describe('5. ROI-Scoped Whiteboard Ink Growth (>=10%) & Pre-Erasure Alert (>=30% Ink + >=25% D_text_roi)', () => {
  it('detects unfolding ink growth, fires pre_erasure on sudden erasure targeting t-2s peak, and avoids false alerts on split-tone shifts', () => {
    let nowMs = 10_000;
    const tracker = new VisualTileTracker({ clock: () => nowMs });
    const roiBox: NormalizedBox2d = [150, 100, 850, 900];

    // Step 1: Initial question prompt on whiteboard
    const boardPrompt = createCanvas(320, 180, [252, 252, 252]);
    drawSyntheticTextBlock(boardPrompt, 42, 34, 236, 36, [18, 24, 38], 10);
    const initial = tracker.registerEntityRoi('ent_q1', roiBox, boardPrompt.rgba, 320, 180, nowMs);
    expect(initial.foregroundInkRatio).toBeGreaterThan(0.02);
    expect(initial.dTextRoi).toBeGreaterThan(0.20);

    // Step 2: Lecturer unfolds worked solution inside ROI (+30s)
    nowMs = 40_000;
    const boardSolved = cloneCanvas(boardPrompt);
    drawSyntheticTextBlock(boardSolved, 42, 74, 236, 72, [18, 24, 38], 20);
    const growthEval = tracker.updateEntityRoiInk('ent_q1', boardSolved.rgba, 320, 180, nowMs);
    expect(growthEval).not.toBeNull();
    expect(growthEval!.inkGrowthRatio).toBeGreaterThanOrEqual(0.10);
    expect(growthEval!.unfoldingGrowthDetected).toBe(true);
    expect(growthEval!.preErasureAlert).toBe(false);

    // Step 3: Split-tone background dimming/highlight shift WITHOUT erasing strokes -> NO false erasure!
    nowMs = 44_000;
    const splitToneShifted = cloneCanvas(boardSolved);
    // Slightly warm tint across whiteboard without losing crisp strokes
    for (let i = 0; i < splitToneShifted.rgba.length; i += 4) {
      if (splitToneShifted.rgba[i]! > 200) {
        splitToneShifted.rgba[i] = 235;
        splitToneShifted.rgba[i + 1] = 230;
        splitToneShifted.rgba[i + 2] = 212;
      }
    }
    const toneEval = tracker.updateEntityRoiInk('ent_q1', splitToneShifted.rgba, 320, 180, nowMs);
    expect(toneEval!.preErasureAlert).toBe(false);

    // Step 4: Lecturer suddenly wipes away most of the solution (>=30% ink drop AND >=25% D_text_roi drop)
    nowMs = 46_000;
    const boardErased = createCanvas(320, 180, [252, 252, 252]);
    // Only a tiny fragment of line 1 remains
    drawSyntheticTextBlock(boardErased, 42, 34, 60, 14, [18, 24, 38], 10);
    const erasureEval = tracker.updateEntityRoiInk('ent_q1', boardErased.rgba, 320, 180, nowMs);
    expect(erasureEval!.inkDropRatio).toBeGreaterThanOrEqual(0.30);
    expect(erasureEval!.dTextDropRatio).toBeGreaterThanOrEqual(0.25);
    expect(erasureEval!.preErasureAlert).toBe(true);
    // Recommends committing peak frame at or before t - 2s (<= 44_000ms)
    expect(erasureEval!.recommendedPeakTimestampMs).not.toBeNull();
    expect(erasureEval!.recommendedPeakTimestampMs!).toBeLessThanOrEqual(nowMs - 2_000);
  });
});

// ---------------------------------------------------------------------------
// 6. 90s Ring Buffer, 12-Scene Pinned Stack, Lock & Atomic purgeRecentFrames
// ---------------------------------------------------------------------------

describe('6. VisualRingBuffer — 90s Ring + 12-Scene Stack Caps, Burst Throttle, lockFrame & Dual purgeRecentFrames', () => {
  const makeHexHash = (idx: number): string => {
    // Generate mutually distant 64-bit hashes (each separated by >= 16 bits)
    const patterns = [
      '0000000000000000',
      'ffffffff00000000',
      '00000000ffffffff',
      'ffff0000ffff0000',
      '0000ffff0000ffff',
      'ff00ff00ff00ff00',
      '00ff00ff00ff00ff',
      'f0f0f0f0f0f0f0f0',
      '0f0f0f0f0f0f0f0f',
      'cccccccccccccccc',
      '3333333333333333',
      'aaaaaaaaaaaaaaaa',
      '5555555555555555',
      'ff0000ffff0000ff',
      '00ffff0000ffff00',
      'f00ff00ff00ff00f',
    ];
    return patterns[idx % patterns.length]!;
  };

  it('enforces 90s retention, <= 60 frame cap, <= 24 MiB byte cap, 1/2s burst throttle, 12-scene stack cap, and lockFrame protection', () => {
    let nowMs = 0;
    const ring = new VisualRingBuffer({ clock: () => nowMs });

    // Burst throttle during continuous motion (1 frame / 2s): 200ms steps only accept every 2000ms
    let acceptedDuringBurst = 0;
    for (let t = 0; t < 10_000; t += 500) {
      nowMs = t;
      const res = ring.pushFrame({
        capturedAtMs: t,
        width: 1280,
        height: 720,
        dHash: makeHexHash(t / 500),
        pHash: makeHexHash(t / 500),
        dText: 0.5,
        qSharp: 0.8,
        qStable: 0.9,
        encodedBytes: new Uint8Array(1024),
        isMoving: true,
      });
      if (res.accepted) acceptedDuringBurst += 1;
    }
    expect(acceptedDuringBurst).toBe(Math.ceil(10_000 / BURST_ENCODE_INTERVAL_MS));
    expect(ring.getMetrics().totalBurstThrottled).toBeGreaterThan(0);

    // Lock an early frame before advancing > 90s and pushing > 60 frames
    const firstId = ring.getRingFrames()[0]!.frameId;
    expect(ring.lockFrame(firstId)).toBe(true);

    // Push 70 large settled frames across 140s (400 KiB each -> would exceed 24 MiB & 60 frames & 90s)
    for (let i = 0; i < 70; i += 1) {
      nowMs = 20_000 + i * 2_000;
      ring.pushFrame({
        capturedAtMs: nowMs,
        width: 1280,
        height: 720,
        dHash: makeHexHash(i),
        pHash: makeHexHash(i),
        dText: 0.6,
        qSharp: 0.85,
        qStable: 0.95,
        encodedBytes: new Uint8Array(512 * 1024), // 512 KiB
        isMoving: false,
      });
    }

    const metrics = ring.getMetrics();
    // Locked frame survived 90s + 60-frame + 24 MiB eviction!
    expect(ring.getFrame(firstId)).not.toBeNull();
    // Total ring stays within caps (counting unlocked eviction + 1 locked frame)
    expect(metrics.ringFrameCount).toBeLessThanOrEqual(RING_MAX_FRAMES);
    expect(metrics.ringBytes).toBeLessThanOrEqual(RING_MAX_BYTES);

    // Unlocking reclaims the expired frame immediately
    ring.unlockFrame(firstId);
    expect(ring.getFrame(firstId)).toBeNull();

    // Verify 12-scene pinned stack cap & retroactive pickCandidateScenes(maxScenes=3)
    const sceneRing = new VisualRingBuffer({ clock: () => nowMs });
    for (let s = 0; s < 15; s += 1) {
      const ts = 10_000 + s * 5_000;
      const pushed = sceneRing.pushFrame({
        frameId: `scene_f_${s}`,
        capturedAtMs: ts,
        width: 1280,
        height: 720,
        dHash: makeHexHash(s),
        pHash: makeHexHash(s),
        dText: 0.65,
        qSharp: 0.82,
        qStable: 0.98,
        encodedBytes: new Uint8Array(64 * 1024),
      });
      sceneRing.pinSettledScene(pushed.entry!, ts, ts + 2_000, true);
    }
    expect(sceneRing.getPinnedScenes()).toHaveLength(SCENE_STACK_MAX_SCENES);

    // Retroactive query across 4 distinct scenes caps at maxScenes = 3 chronologically
    const picked = sceneRing.pickCandidateScenes(35_000, 62_000, 3);
    expect(picked).toHaveLength(3);
    expect(picked[0]!.capturedAtMs).toBeLessThan(picked[1]!.capturedAtMs);
    expect(picked[1]!.capturedAtMs).toBeLessThan(picked[2]!.capturedAtMs);
  });

  it('purgeRecentFrames(3000) atomically clears BOTH the 90s ring buffer AND 12-scene stack (including locked frames)', () => {
    let nowMs = 50_000;
    const ring = new VisualRingBuffer({ clock: () => nowMs });

    // Older safe scene at t = 40_000..44_000 (outside 3000ms window at now = 50_000)
    const safeFrame = ring.pushFrame({
      frameId: 'safe_old',
      capturedAtMs: 40_000,
      width: 1280,
      height: 720,
      dHash: makeHexHash(1),
      pHash: makeHexHash(1),
      dText: 0.6,
      qSharp: 0.8,
      qStable: 0.95,
      encodedBytes: new Uint8Array(32 * 1024),
    }).entry!;
    ring.pinSettledScene(safeFrame, 40_000, 44_000, true);

    // Scene captured earlier (45_500) whose settledEndMs extends into the last 3s (48_500 >= 47_000)!
    const lingeringSceneFrame = ring.pushFrame({
      frameId: 'lingering_scene',
      capturedAtMs: 45_500,
      width: 1280,
      height: 720,
      dHash: makeHexHash(2),
      pHash: makeHexHash(2),
      dText: 0.6,
      qSharp: 0.85,
      qStable: 0.95,
      encodedBytes: new Uint8Array(32 * 1024),
    }).entry!;
    ring.pinSettledScene(lingeringSceneFrame, 45_500, 48_500, true);

    // Recent Alt-Tab / surface-switch private frame at t = 49_200, even LOCKED in-flight!
    const privateFrame = ring.pushFrame({
      frameId: 'private_recent',
      capturedAtMs: 49_200,
      width: 1280,
      height: 720,
      dHash: makeHexHash(3),
      pHash: makeHexHash(3),
      dText: 0.6,
      qSharp: 0.9,
      qStable: 0.9,
      encodedBytes: new Uint8Array(32 * 1024),
    }).entry!;
    ring.pinSettledScene(privateFrame, 49_200, 49_800, true);
    ring.lockFrame('private_recent');

    const purgedIds = ring.purgeRecentFrames(3_000, nowMs);

    expect(purgedIds).toContain('private_recent');
    expect(purgedIds).toContain('lingering_scene');
    expect(purgedIds).not.toContain('safe_old');

    // Both ring buffer AND 12-scene stack AND lock table cleared for purged frames!
    expect(ring.getFrame('private_recent')).toBeNull();
    expect(ring.isFrameLocked('private_recent')).toBe(false);
    expect(ring.getPinnedScenes().map((s) => s.frameId)).toEqual(['safe_old']);
    expect(ring.getRingFrames().map((f) => f.frameId)).toEqual(['safe_old', 'lingering_scene']);
    // Note: lingering_scene capturedAtMs was 45_500 (< 47_000) so only its recent settled scene was evicted;
    // private_recent (49_200 >= 47_000) is evicted from BOTH ring AND scene stack!
    expect(ring.queryWindow(47_000, 50_000)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 7. BrowserVideoFrameSampler — VideoFrame Close Invariant, Fallback & Surface Switch
// ---------------------------------------------------------------------------

describe('7. BrowserVideoFrameSampler — videoFramesClosed === videoFramesReceived, Fallback & Surface Switch', () => {
  const makeEventTrack = (opts: {
    label?: string;
    displaySurface?: DisplaySurfaceKind;
  } = {}) => {
    const listeners = new Map<string, Set<() => void>>();
    let label = opts.label ?? 'Google Meet - Algorithms';
    let surface: DisplaySurfaceKind = opts.displaySurface ?? 'browser';
    const track = {
      kind: 'video',
      readyState: 'live',
      muted: false,
      get label() {
        return label;
      },
      setLabel(next: string) {
        label = next;
      },
      setDisplaySurface(next: DisplaySurfaceKind) {
        surface = next;
      },
      getSettings: () => ({ displaySurface: surface }),
      stop: vi.fn(),
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev: string) {
        for (const fn of listeners.get(ev) ?? []) fn();
      },
    };
    return track;
  };

  it('closes every VideoFrame in finally (videoFramesClosed === videoFramesReceived) even when onFrame throws, and purges on surfaceSwitch', async () => {
    let nowMs = 30_000;
    const ring = new VisualRingBuffer({ clock: () => nowMs });
    const fakeTrack = makeEventTrack({ label: 'Meet Tab', displaySurface: 'browser' });

    const lockRequests: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn((name: string, _opts: unknown, cb: () => Promise<void>) => {
          lockRequests.push(name);
          return cb();
        }),
      },
    });

    let pushFrame!: (frame: VideoFrameLike) => void;
    let closeStream!: () => void;
    const FakeProcessor: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start(controller) {
          pushFrame = (f) => controller.enqueue(f);
          closeStream = () => controller.close();
        },
      });
    };

    const closeCalls: number[] = [];
    const makeVideoFrame = (id: number): VideoFrameLike => ({
      displayWidth: 320,
      displayHeight: 180,
      close: () => {
        closeCalls.push(id);
      },
    });

    const receivedFrames: number[] = [];
    const errors: unknown[] = [];
    const switches: Array<{ reason: string; purged: readonly string[] }> = [];

    const sampler = new BrowserVideoFrameSampler({
      track: fakeTrack as unknown as MediaStreamTrack,
      lectureId: 'lec_42',
      ringBuffer: ring,
      clock: () => nowMs,
      trackProcessorCtor: FakeProcessor,
      extractFromVideoFrame: async (_frame, capturedAtMs) => ({
        capturedAtMs,
        width: 4,
        height: 4,
        rgba: new Uint8ClampedArray(4 * 4 * 4),
        encodedBytes: new Uint8Array(128),
        mimeType: 'image/webp',
      }),
      onFrame: (sampled) => {
        receivedFrames.push(sampled.capturedAtMs);
        ring.pushFrame({
          frameId: `f_${sampled.capturedAtMs}`,
          capturedAtMs: sampled.capturedAtMs,
          width: sampled.width,
          height: sampled.height,
          dHash: '0000000000000000',
          pHash: '0000000000000000',
          dText: 0.5,
          qSharp: 0.8,
          qStable: 0.9,
          encodedBytes: sampled.encodedBytes ?? new Uint8Array(128),
        });
        // Throw intentionally on frame #2 to verify finally still closes VideoFrame!
        if (receivedFrames.length === 2) {
          throw new Error('Simulated downstream consumer failure');
        }
      },
      onSurfaceSwitch: (ev) => {
        switches.push({ reason: ev.reason, purged: ev.purgedFrameIds });
      },
      onError: (err) => errors.push(err),
    });

    sampler.start();
    expect(sampler.getMetrics().mode).toBe('track_processor');
    expect(lockRequests).toEqual(['keyleaf-meeting-capture-lec_42']);
    expect(sampler.getMetrics().lockHeld).toBe(true);

    nowMs = 30_000;
    pushFrame(makeVideoFrame(1));
    await vi.waitFor(() => expect(sampler.getMetrics().videoFramesClosed).toBe(1));

    nowMs = 31_000;
    pushFrame(makeVideoFrame(2)); // triggers error in onFrame
    await vi.waitFor(() => expect(sampler.getMetrics().videoFramesClosed).toBe(2));

    nowMs = 32_000;
    pushFrame(makeVideoFrame(3));
    await vi.waitFor(() => expect(sampler.getMetrics().videoFramesClosed).toBe(3));
    expect(sampler.getMetrics().videoFramesReceived).toBe(3);
    expect(sampler.getMetrics().videoFramesClosed).toBe(sampler.getMetrics().videoFramesReceived);
    expect(closeCalls).toEqual([1, 2, 3]);
    expect(errors).toHaveLength(1);

    // Pin frame #3 into 12-scene stack, then simulate Chromium surfaceSwitching (track.label changes!)
    ring.pinSettledScene('f_32000', 32_000, 32_500, true);
    nowMs = 33_500; // 3s purge cutoff = 30_500 -> purges f_31000 & f_32000 while preserving f_30000
    fakeTrack.setLabel('Private Banking - Chrome');
    expect(sampler.pollSurfaceState()).toBe(true);
    expect(switches).toHaveLength(1);
    expect(switches[0]!.reason).toBe('label_changed');
    expect(switches[0]!.purged).toContain('f_32000');
    expect(switches[0]!.purged).toContain('f_31000');
    expect(switches[0]!.purged).not.toContain('f_30000');
    expect(ring.getPinnedScenes()).toHaveLength(0);

    // Stopping sampler releases navigator.locks and NEVER calls track.stop() (preserves audio session!)
    closeStream();
    await sampler.stop();
    expect(sampler.getMetrics().lockHeld).toBe(false);
    expect(fakeTrack.stop).not.toHaveBeenCalled();
  });

  it('falls back cleanly to 500ms tick sampler without MediaStreamTrackProcessor and reports displaySurface === monitor', async () => {
    let nowMs = 5_000;
    const fakeTrack = makeEventTrack({ label: 'screen:0:0', displaySurface: 'monitor' });
    const captured: Array<{ capturedAtMs: number; surface: DisplaySurfaceKind }> = [];
    const ticks: Array<{ nowMs: number; surface: DisplaySurfaceKind }> = [];

    const sampler = new BrowserVideoFrameSampler({
      track: fakeTrack as unknown as MediaStreamTrack,
      clock: () => nowMs,
      trackProcessorCtor: null,
      fallbackCaptureFrame: async (_track, capturedAtMs) => ({
        capturedAtMs,
        width: 4,
        height: 4,
        rgba: new Uint8ClampedArray(64),
        encodedBytes: new Uint8Array(64),
        mimeType: 'image/webp',
      }),
      onFrame: (f) => {
        captured.push({ capturedAtMs: f.capturedAtMs, surface: f.displaySurface });
      },
      onClockTick: (ev) => {
        ticks.push({ nowMs: ev.nowMs, surface: ev.displaySurface });
      },
    });

    sampler.start();
    expect(sampler.getMetrics().mode).toBe('video_canvas_fallback');
    expect(sampler.getDisplaySurface()).toBe('monitor');
    expect(sampler.getMetrics().displaySurface).toBe('monitor');

    nowMs = 5_500;
    await sampler.triggerClockTick();
    nowMs = 6_000;
    await sampler.triggerClockTick();

    expect(captured).toEqual([
      { capturedAtMs: 5_500, surface: 'monitor' },
      { capturedAtMs: 6_000, surface: 'monitor' },
    ]);
    expect(ticks).toHaveLength(2);
    expect(ticks[1]!.surface).toBe('monitor');

    await sampler.stop();
    expect(fakeTrack.stop).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 8. pcAudioEngine Zero-Extra-Picker Meeting Video Tap & Conditional Focus Safety
// ---------------------------------------------------------------------------

describe('8. pcAudioEngine — Zero-Picker Meeting Video Tap, Sync setFocusBehavior & Constraint Fallback', () => {
  const makeDummyAudioNode = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    gain: { value: 1 },
    frequency: { value: 0 },
    Q: { value: 1 },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 1 },
    attack: { value: 0 },
    release: { value: 0 },
    type: 'highpass',
    fftSize: 128,
    smoothingTimeConstant: 0.74,
    onaudioprocess: null,
  });

  const makeFakeAudioContext = () =>
    class FakeAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = makeDummyAudioNode();
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => makeDummyAudioNode());
      createBiquadFilter = vi.fn(() => makeDummyAudioNode());
      createDynamicsCompressor = vi.fn(() => makeDummyAudioNode());
      createGain = vi.fn(() => makeDummyAudioNode());
      createAnalyser = vi.fn(() => makeDummyAudioNode());
      createScriptProcessor = vi.fn(() => makeDummyAudioNode());
      createMediaStreamDestination = vi.fn(() => ({
        ...makeDummyAudioNode(),
        stream: {
          getAudioTracks: () => [{ kind: 'audio', readyState: 'live', stop: vi.fn() }],
          getVideoTracks: () => [],
          getTracks: () => [],
        },
      }));
    };

  const makeTrack = (
    kind: 'audio' | 'video',
    displaySurface?: DisplaySurfaceKind,
    label = '',
  ) => ({
    kind,
    label,
    readyState: 'live',
    stop: vi.fn(),
    getSettings: vi.fn(() => (displaySurface ? { displaySurface } : {})),
  });

  const makeStream = (audioTracks: unknown[], videoTracks: unknown[] = []) =>
    ({
      getAudioTracks: () => audioTracks,
      getVideoTracks: () => videoTracks,
      getTracks: () => [...videoTracks, ...audioTracks],
    }) as unknown as MediaStream;

  it('calls CaptureController.setFocusBehavior synchronously BEFORE getUserMedia for browser/window top-level capture and exposes displayVideoTrack/displaySurface', async () => {
    const callOrder: string[] = [];
    const setFocusBehavior = vi.fn((behavior: string) => {
      callOrder.push(`setFocusBehavior:${behavior}`);
    });
    class FakeCaptureController {
      setFocusBehavior = setFocusBehavior;
    }

    const topWin = { AudioContext: makeFakeAudioContext(), CaptureController: FakeCaptureController } as Record<string, unknown>;
    topWin.self = topWin;
    topWin.top = topWin;
    vi.stubGlobal('window', topWin);

    const videoTrack = makeTrack('video', 'browser', 'Google Meet - Calculus');
    const audioTrack = makeTrack('audio');
    const micTrack = makeTrack('audio');

    const getDisplayMedia = vi.fn(async (_opts: unknown) => {
      callOrder.push('getDisplayMedia');
      return makeStream([audioTrack], [videoTrack]);
    });
    const getUserMedia = vi.fn(async () => {
      callOrder.push('getUserMedia');
      return makeStream([micTrack]);
    });

    vi.stubGlobal('navigator', {
      webdriver: true,
      mediaDevices: {
        getSupportedConstraints: () => ({ frameRate: true, width: true, height: true }),
        getDisplayMedia,
        getUserMedia,
      },
    });

    const tappedEvents: Array<{ track: MediaStreamTrack | null; surface: DisplaySurfaceKind; label: string }> = [];
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
      onDisplayVideoTrack: (track, info) => {
        tappedEvents.push({ track, surface: info.displaySurface, label: info.trackLabel });
      },
    });

    await session.start();

    // Extended options passed cleanly to getDisplayMedia
    const calledOpts = getDisplayMedia.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(calledOpts.selfBrowserSurface).toBe('exclude');
    expect(calledOpts.surfaceSwitching).toBe('include');
    expect(calledOpts.controller).toBeInstanceOf(FakeCaptureController);
    expect(calledOpts.video).toEqual({
      frameRate: { ideal: 2, max: 5 },
      width: { ideal: 1920, max: 2560 },
      height: { ideal: 1080, max: 1440 },
    });

    // CRITICAL #18 #2: setFocusBehavior MUST execute synchronously BEFORE getUserMedia!
    expect(callOrder).toEqual([
      'getDisplayMedia',
      'setFocusBehavior:focus-captured-surface',
      'getUserMedia',
    ]);

    expect(session.displayVideoTrack).toBe(videoTrack);
    expect(session.displaySurface).toBe('browser');
    expect(session.getDisplayVideoTrack?.()).toBe(videoTrack);
    expect(session.getDisplaySurface?.()).toBe('browser');
    expect(tappedEvents).toEqual([
      { track: videoTrack as unknown as MediaStreamTrack, surface: 'browser', label: 'Google Meet - Calculus' },
    ]);

    await session.stop();
    expect(videoTrack.stop).toHaveBeenCalledTimes(1);
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(session.displayVideoTrack).toBeNull();
    expect(session.displaySurface).toBe('unknown');
    expect(tappedEvents.at(-1)?.track).toBeNull();
  });

  it('skips setFocusBehavior on monitor capture and inside side-panel iframes, survives setFocusBehavior throws, and falls back on extended constraint rejection', async () => {
    const setFocusBehavior = vi.fn();
    class FakeCaptureController {
      setFocusBehavior = setFocusBehavior;
    }

    // Case A: displaySurface === 'monitor' -> MUST NOT call setFocusBehavior
    const topWin = { AudioContext: makeFakeAudioContext(), CaptureController: FakeCaptureController } as Record<string, unknown>;
    topWin.self = topWin;
    topWin.top = topWin;
    vi.stubGlobal('window', topWin);

    const monitorVideo = makeTrack('video', 'monitor', 'screen:0:0');
    const monitorAudio = makeTrack('audio');
    vi.stubGlobal('navigator', {
      webdriver: true,
      mediaDevices: {
        getSupportedConstraints: () => ({ frameRate: true }),
        getDisplayMedia: vi.fn().mockResolvedValue(makeStream([monitorAudio], [monitorVideo])),
        getUserMedia: vi.fn().mockRejectedValue(new Error('No mic')),
      },
    });

    const onMicError = vi.fn();
    const monitorSession = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
      onDisplayVideoTrack: () => {
        // Throwing consumer MUST NOT break meeting audio capture!
        throw new Error('Visual consumer failed');
      },
    });

    await monitorSession.start();
    expect(setFocusBehavior).not.toHaveBeenCalled();
    expect(monitorSession.displaySurface).toBe('monitor');
    expect(onMicError).not.toHaveBeenCalled();
    await monitorSession.stop();

    // Case B: iframe (window.self !== window.top) -> MUST NOT call setFocusBehavior even for browser tab
    const iframeWin = {
      AudioContext: makeFakeAudioContext(),
      CaptureController: FakeCaptureController,
      self: { id: 'iframe' },
      top: { id: 'parent' },
    };
    vi.stubGlobal('window', iframeWin);
    const tabVideo = makeTrack('video', 'browser', 'Meet Tab');
    vi.stubGlobal('navigator', {
      webdriver: true,
      mediaDevices: {
        getSupportedConstraints: () => ({ frameRate: true }),
        getDisplayMedia: vi.fn().mockResolvedValue(makeStream([makeTrack('audio')], [tabVideo])),
        getUserMedia: vi.fn().mockRejectedValue(new Error('No mic')),
      },
    });
    const iframeSession = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
    });
    await iframeSession.start();
    expect(setFocusBehavior).not.toHaveBeenCalled();
    await iframeSession.stop();

    // Case C: setFocusBehavior throws InvalidStateError + extended constraints rejected with TypeError fallback
    class ThrowingController {
      setFocusBehavior = vi.fn(() => {
        throw new DOMException('Invalid state', 'InvalidStateError');
      });
    }
    const throwWin = { AudioContext: makeFakeAudioContext(), CaptureController: ThrowingController } as Record<string, unknown>;
    throwWin.self = throwWin;
    throwWin.top = throwWin;
    vi.stubGlobal('window', throwWin);

    const fallbackDisplayMedia = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Unsupported display media option'))
      .mockResolvedValueOnce(makeStream([makeTrack('audio')], [makeTrack('video', 'window', 'Zoom')]));
    vi.stubGlobal('navigator', {
      webdriver: true,
      mediaDevices: {
        getSupportedConstraints: () => ({ frameRate: true }),
        getDisplayMedia: fallbackDisplayMedia,
        getUserMedia: vi.fn().mockRejectedValue(new Error('No mic')),
      },
    });

    const fallbackSession = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
    });
    await fallbackSession.start();
    expect(fallbackDisplayMedia).toHaveBeenCalledTimes(2);
    expect(fallbackDisplayMedia).toHaveBeenNthCalledWith(2, {
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    expect(fallbackSession.displaySurface).toBe('window');
    await fallbackSession.stop();
  });

  it('drops large 1080p RGBA buffers when valid WebP exists, accounts honestly for retained gray320x180/small RGBA, and reads sensor pixels strictly at 320x180', async () => {
    let nowMs = 10_000;
    const ring = new VisualRingBuffer({ clock: () => nowMs });

    const makeValidWebp = (byteLen: number): Uint8Array => {
      const buf = new Uint8Array(byteLen);
      buf[0] = 0x52;
      buf[1] = 0x49;
      buf[2] = 0x46;
      buf[3] = 0x46;
      buf[8] = 0x57;
      buf[9] = 0x45;
      buf[10] = 0x42;
      buf[11] = 0x50;
      return buf;
    };

    // One reusable 1920x1080 RGBA buffer (8.29 MiB) simulating full-res input alongside compressed 180 KiB WebP
    const large1080pRgba = new Uint8ClampedArray(1920 * 1080 * 4);
    expect(large1080pRgba.byteLength).toBeGreaterThan(MAX_RETAINED_RGBA_BYTES);
    const gray320 = {
      width: SENSOR_ANALYSIS_WIDTH,
      height: SENSOR_ANALYSIS_HEIGHT,
      luma: new Uint8Array(SENSOR_ANALYSIS_WIDTH * SENSOR_ANALYSIS_HEIGHT),
    };

    // Push 60 x 1920x1080 frames + pin 12 distinct scenes
    for (let i = 0; i < 60; i += 1) {
      nowMs = 10_000 + i * 1_000;
      const webp = makeValidWebp(180 * 1024);
      const dHash = (BigInt(i + 1) * 0x0f0f0f0f0f0f0f0fn)
        .toString(16)
        .padStart(16, '0')
        .slice(-16);
      const res = ring.pushFrame({
        frameId: `hd_${i}`,
        capturedAtMs: nowMs,
        width: 1920,
        height: 1080,
        dHash,
        pHash: dHash,
        dText: 0.45,
        qSharp: 0.9,
        qStable: 1,
        mimeType: 'image/webp',
        encodedBytes: webp,
        rgba: large1080pRgba,
        gray320x180: gray320,
      });
      expect(res.accepted).toBe(true);
      // Large 1080p RGBA MUST NOT be retained on the entry, and byteLength MUST count encoded + gray320x180
      expect(res.entry!.rgba).toBeUndefined();
      expect(res.entry!.byteLength).toBe(webp.byteLength + gray320.luma.byteLength);
      if (i % 5 === 0) {
        ring.pinSettledScene(res.entry!, nowMs - 500, nowMs, true);
      }
    }

    const metrics = ring.getMetrics();
    expect(metrics.ringFrameCount).toBeLessThanOrEqual(RING_MAX_FRAMES);
    expect(metrics.ringBytes).toBeLessThanOrEqual(RING_MAX_BYTES);
    expect(metrics.sceneStackCount).toBeLessThanOrEqual(SCENE_STACK_MAX_SCENES);
    expect(metrics.sceneStackBytes).toBeLessThanOrEqual(SCENE_STACK_MAX_BYTES);
    for (const entry of ring.getRingFrames()) {
      expect(entry.rgba).toBeUndefined();
    }
    for (const scene of ring.getPinnedScenes()) {
      expect(scene.frame.rgba).toBeUndefined();
    }

    // Small <= 320x180 synthetic RGBA IS retained AND honestly counted inside byteLength
    const smallRgba = new Uint8ClampedArray(64 * 36 * 4);
    const smallWebp = makeValidWebp(256);
    const smallRes = ring.pushFrame({
      frameId: 'small_syn',
      capturedAtMs: nowMs + 1_000,
      width: 64,
      height: 36,
      dHash: 'aaaaaaaaaaaaaaaa',
      pHash: 'aaaaaaaaaaaaaaaa',
      dText: 0.5,
      qSharp: 0.9,
      qStable: 1,
      mimeType: 'image/webp',
      encodedBytes: smallWebp,
      rgba: smallRgba,
      gray320x180: gray320,
    });
    expect(smallRes.accepted).toBe(true);
    expect(smallRes.entry!.rgba).toBe(smallRgba);
    expect(smallRes.entry!.byteLength).toBe(
      smallWebp.byteLength + gray320.luma.byteLength + smallRgba.byteLength,
    );

    // Verify BrowserVideoFrameSampler.drawSourceToSampledFrame NEVER calls getImageData at 1920x1080
    // (only calls getImageData at 320x180 on the dedicated sensor canvas while encoding WebP at 1920x1080)
    const getImageDataCalls: Array<{ w: number; h: number }> = [];
    const convertToBlobCalls: Array<{ w: number; h: number }> = [];
    class FakeOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            getImageDataCalls.push({ w, h });
            return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
          },
        };
      }
      async convertToBlob() {
        convertToBlobCalls.push({ w: this.width, h: this.height });
        const bytes = makeValidWebp(128);
        return {
          type: 'image/webp',
          arrayBuffer: async () => bytes.buffer.slice(0),
        };
      }
    }

    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    let enqueueFrame!: (frame: VideoFrameLike) => void;
    const FakeProc: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start(controller) {
          enqueueFrame = (f) => controller.enqueue(f);
        },
      });
    };
    const sampledFrames: Array<{
      width: number;
      height: number;
      sensorWidth?: number;
      sensorHeight?: number;
      rgbaLen: number;
      encodedLen: number;
    }> = [];
    const fakeTrack = {
      readyState: 'live',
      muted: false,
      label: 'Slides Tab',
      getSettings: () => ({ displaySurface: 'browser' }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;

    const sampler = new BrowserVideoFrameSampler({
      track: fakeTrack,
      clock: () => nowMs,
      trackProcessorCtor: FakeProc,
      onFrame: (f) => {
        sampledFrames.push({
          width: f.width,
          height: f.height,
          sensorWidth: f.sensorWidth,
          sensorHeight: f.sensorHeight,
          rgbaLen: f.rgba.byteLength,
          encodedLen: f.encodedBytes?.byteLength ?? 0,
        });
      },
    });
    sampler.start();
    enqueueFrame({
      displayWidth: 1920,
      displayHeight: 1080,
      close: vi.fn(),
    });
    await vi.waitFor(() => expect(sampledFrames).toHaveLength(1));
    await sampler.stop();

    expect(convertToBlobCalls).toEqual([{ w: 1920, h: 1080 }]);
    expect(getImageDataCalls).toEqual([
      { w: SENSOR_ANALYSIS_WIDTH, h: SENSOR_ANALYSIS_HEIGHT },
    ]);
    expect(sampledFrames[0]).toEqual({
      width: 1920,
      height: 1080,
      sensorWidth: SENSOR_ANALYSIS_WIDTH,
      sensorHeight: SENSOR_ANALYSIS_HEIGHT,
      rgbaLen: SENSOR_ANALYSIS_WIDTH * SENSOR_ANALYSIS_HEIGHT * 4,
      encodedLen: 128,
    });
  });

  it('drops in-flight async frames when surface switches or track mutes mid-encode (H2) and retries JPEG instead of mislabeling PNG as WebP (L2)', async () => {
    let nowMs = 20_000;
    const ring = new VisualRingBuffer();
    let currentSurface: 'monitor' | 'browser' = 'monitor';
    const trackState = {
      readyState: 'live' as MediaStreamTrackState,
      muted: false,
      label: 'Entire Screen',
      getSettings: () => ({ displaySurface: currentSurface }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    let resolveEncode!: () => void;
    let enqueueFrame!: (frame: VideoFrameLike) => void;
    const FakeProc: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start(controller) {
          enqueueFrame = (f) => controller.enqueue(f);
        },
      });
    };

    const emitted: Array<{ displaySurface: string; capturedAtMs: number }> = [];
    const sampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      ringBuffer: ring,
      clock: () => nowMs,
      trackProcessorCtor: FakeProc,
      extractFromVideoFrame: async (_frame, capturedAtMs) => {
        await new Promise<void>((resolve) => {
          resolveEncode = resolve;
        });
        return {
          capturedAtMs,
          width: 320,
          height: 180,
          rgba: new Uint8ClampedArray(320 * 180 * 4),
        };
      },
      onFrame: (f) => {
        emitted.push({ displaySurface: f.displaySurface, capturedAtMs: f.capturedAtMs });
      },
    });

    sampler.start();
    const closeSpy = vi.fn();
    enqueueFrame({ displayWidth: 1280, displayHeight: 720, close: closeSpy });
    await vi.waitFor(() => expect(typeof resolveEncode).toBe('function'));

    // While convertToBlob / extraction is in-flight on the monitor frame, user switches to a browser tab!
    nowMs += 80;
    currentSurface = 'browser';
    trackState.label = 'Meet Slides Tab';
    expect(sampler.pollSurfaceState()).toBe(true);

    // Now the stale monitor frame's async encode resolves -> MUST be dropped, NEVER stamped as 'browser'!
    resolveEncode();
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));
    expect(emitted).toHaveLength(0);

    // Same protection on fallback video/canvas tick when track mutes mid-encode
    let resolveFallback!: () => void;
    const fallbackSampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      ringBuffer: ring,
      clock: () => nowMs,
      trackProcessorCtor: null,
      fallbackCaptureFrame: async (_track, capturedAtMs) => {
        await new Promise<void>((resolve) => {
          resolveFallback = resolve;
        });
        return {
          capturedAtMs,
          width: 320,
          height: 180,
          rgba: new Uint8ClampedArray(320 * 180 * 4),
        };
      },
      onFrame: (f) => {
        emitted.push({ displaySurface: f.displaySurface, capturedAtMs: f.capturedAtMs });
      },
    });
    fallbackSampler.start();
    const tickPromise = fallbackSampler.triggerClockTick();
    await vi.waitFor(() => expect(typeof resolveFallback).toBe('function'));
    trackState.muted = true;
    resolveFallback();
    await tickPromise;
    expect(emitted).toHaveLength(0);

    await sampler.stop();
    await fallbackSampler.stop();

    // L2: When convertToBlob('image/webp') falls back to image/png, sampler retries image/jpeg cleanly
    trackState.muted = false;
    const requestedTypes: string[] = [];
    class PngFallbackOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4),
            width: w,
            height: h,
          }),
        };
      }
      async convertToBlob(opts?: { type?: string }) {
        const type = opts?.type ?? 'image/png';
        requestedTypes.push(type);
        if (type === 'image/webp') {
          const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          return { type: 'image/png', arrayBuffer: async () => png.buffer };
        }
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
        return { type: 'image/jpeg', arrayBuffer: async () => jpeg.buffer };
      }
    }
    vi.stubGlobal('OffscreenCanvas', PngFallbackOffscreenCanvas);
    let enqueueL2!: (frame: VideoFrameLike) => void;
    const FakeProcL2: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start(controller) {
          enqueueL2 = (f) => controller.enqueue(f);
        },
      });
    };
    const l2Frames: Array<{ mimeType?: string; byte0?: number }> = [];
    const l2Sampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      clock: () => nowMs,
      trackProcessorCtor: FakeProcL2,
      onFrame: (f) => {
        l2Frames.push({ mimeType: f.mimeType, byte0: f.encodedBytes?.[0] });
      },
    });
    l2Sampler.start();
    enqueueL2({ displayWidth: 640, displayHeight: 360, close: vi.fn() });
    await vi.waitFor(() => expect(l2Frames).toHaveLength(1));
    await l2Sampler.stop();
    expect(requestedTypes).toEqual(['image/webp', 'image/jpeg']);
    expect(l2Frames[0]).toEqual({ mimeType: 'image/jpeg', byte0: 0xff });
  });

  it('bootstraps static track_processor streams via ImageCapture.grabFrame(), supports captureFrameNow(), and degrades to video_canvas_fallback if processor fails', async () => {
    let nowMs = 1_000;
    const trackState = {
      readyState: 'live' as const,
      muted: false,
      label: 'Phone screen',
      getSettings: () => ({ displaySurface: 'window' as const }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const closedBitmaps: number[] = [];
    let grabSeq = 0;
    class FakeImageCapture {
      constructor(public readonly track: MediaStreamTrack) {}
      async grabFrame() {
        const id = ++grabSeq;
        return {
          width: 1280,
          height: 720,
          close: () => {
            closedBitmaps.push(id);
          },
        };
      }
    }
    class SimpleOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4).fill(180),
            width: w,
            height: h,
          }),
        };
      }
      async convertToBlob() {
        const webp = new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
        ]);
        return { type: 'image/webp', arrayBuffer: async () => webp.buffer };
      }
    }
    vi.stubGlobal('ImageCapture', FakeImageCapture);
    vi.stubGlobal('OffscreenCanvas', SimpleOffscreenCanvas);

    // 1. Static MediaStreamTrackProcessor emits 0 VideoFrames -> first clock tick bootstraps frame #1 via ImageCapture
    const SilentProcessor: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start() {
          // Never enqueues a frame (simulates static WGC window after late attachment)
        },
      });
    };

    const frames: Array<{ width: number; height: number; displaySurface: string }> = [];
    const sampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      clock: () => nowMs,
      trackProcessorCtor: SilentProcessor,
      onFrame: (f) => {
        frames.push({ width: f.width, height: f.height, displaySurface: f.displaySurface });
      },
    });
    sampler.start();
    expect(sampler.getMetrics().mode).toBe('track_processor');

    await sampler.triggerClockTick();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ width: 1280, height: 720, displaySurface: 'window' });
    expect(closedBitmaps).toEqual([1]);

    // Subsequent clock tick does NOT spam bootstrap once seeded
    nowMs += 500;
    await sampler.triggerClockTick();
    expect(frames).toHaveLength(1);

    // Explicit captureFrameNow() grabs a fresh snapshot on demand and closes bitmap
    nowMs += 500;
    const onDemand = await sampler.captureFrameNow();
    expect(onDemand).not.toBeNull();
    expect(onDemand?.width).toBe(1280);
    expect(onDemand?.displaySurface).toBe('window');
    expect(closedBitmaps).toEqual([1, 2]);
    await sampler.stop();

    // 2. Failing MediaStreamTrackProcessor degrades automatically to video_canvas_fallback
    const FailingProcessor: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        pull(controller) {
          controller.error(new Error('decoder stalled'));
        },
      });
    };
    const fallbackFrames: number[] = [];
    const recoveringSampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      clock: () => nowMs,
      trackProcessorCtor: FailingProcessor,
      fallbackCaptureFrame: async (_track, ts) => ({
        capturedAtMs: ts,
        width: 320,
        height: 180,
        rgba: new Uint8ClampedArray(320 * 180 * 4).fill(200),
      }),
      onFrame: (f) => {
        fallbackFrames.push(f.capturedAtMs);
      },
    });
    recoveringSampler.start();
    await vi.waitFor(() => expect(recoveringSampler.getMetrics().mode).toBe('video_canvas_fallback'));
    nowMs += 500;
    await recoveringSampler.triggerClockTick();
    expect(fallbackFrames).toEqual([nowMs]);
    await recoveringSampler.stop();
  });

  it('never hangs when ImageCapture.grabFrame() stalls indefinitely: prefers warm <video>, bounds grabFrame timeout, and closes late bitmaps', async () => {
    const nowMs = 2_000;
    const trackState = {
      readyState: 'live' as const,
      muted: false,
      label: 'Phone screen',
      getSettings: () => ({ displaySurface: 'window' as const }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    let resolveHangingGrab!: (bitmap: { width: number; height: number; close: () => void }) => void;
    let lateBitmapClosed = false;
    class HangingImageCapture {
      constructor(public readonly track: MediaStreamTrack) {}
      grabFrame() {
        return new Promise<{ width: number; height: number; close: () => void }>((resolve) => {
          resolveHangingGrab = resolve;
        });
      }
    }
    class SimpleOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4).fill(180),
            width: w,
            height: h,
          }),
        };
      }
      async convertToBlob() {
        const webp = new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
        ]);
        return { type: 'image/webp', arrayBuffer: async () => webp.buffer };
      }
    }
    vi.stubGlobal('ImageCapture', HangingImageCapture);
    vi.stubGlobal('OffscreenCanvas', SimpleOffscreenCanvas);

    const SilentProcessor: TrackProcessorCtor = class {
      readonly readable = new ReadableStream<VideoFrameLike>({
        start() {
          // Simulates static WGC track emitting 0 VideoFrames
        },
      });
    };

    // 1. Even with a hanging ImageCapture.grabFrame() and unready <video>, captureFrameNow resolves cleanly within grabFrameTimeoutMs!
    const sampler = new BrowserVideoFrameSampler({
      track: trackState as unknown as MediaStreamTrack,
      clock: () => nowMs,
      trackProcessorCtor: SilentProcessor,
      grabFrameTimeoutMs: 40,
      videoReadyTimeoutMs: 40,
    });
    sampler.start();

    const startedAt = Date.now();
    const res = await Promise.race([
      sampler.captureFrameNow(),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 350)),
    ]);
    expect(res).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(320);

    // Late-resolving grabFrame bitmap MUST be closed immediately so zero GPU memory leaks!
    resolveHangingGrab({
      width: 1280,
      height: 720,
      close: () => {
        lateBitmapClosed = true;
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateBitmapClosed).toBe(true);
    await sampler.stop();
  });
});
