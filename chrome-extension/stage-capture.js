(() => {
  'use strict';

  if (globalThis.__KeyleafStageCapture) return;

  const SENSOR_WIDTH = 160;
  const SENSOR_HEIGHT = 90;
  const TILE_COLS = 8;
  const TILE_ROWS = 5;
  const TILE_COUNT = TILE_COLS * TILE_ROWS;
  const CHATTER_HISTORY_LEN = 6;
  const CHATTER_TILE_CHANGE_MAD = 3.0;
  const CHATTER_MIN_TICKS = 4;

  const SAMPLE_INTERVAL_MS = 500;
  const HEARTBEAT_INTERVAL_MS = 4000;
  const SETTLE_TICKS_REQUIRED = 2;
  const STATIC_MAD_THRESHOLD = 2.2;
  const LOW_MOTION_MAD_THRESHOLD = 2.5;
  const STATIC_DHASH_THRESHOLD = 3;
  const LOCAL_CHANGE_TILE_MAD = 3.5;
  const CONTINUOUS_MOTION_CAP_MS = 2500;
  const CHATTER_HEAVY_RATIO = 0.75;
  const CHATTER_HEAVY_CAP_MS = 4000;
  const MIN_EMIT_GAP_MS = 1000;

  const MAX_STAGE_WIDTH = 1920;
  const MAX_STAGE_HEIGHT = 1080;
  const MOTION_STAGE_WIDTH = 1280;
  const MOTION_STAGE_HEIGHT = 720;
  const MAX_ENCODED_BYTES = 400 * 1024;
  const MAX_BASE64_LENGTH = 560_000;
  const ENCODE_QUALITY_STEPS = [0.82, 0.72, 0.60];
  const CORE_ROI_BOX_2D = [100, 100, 850, 900];
  const BLANK_READ_FALLBACK_COUNT = 3;
  const STAGE_SCORE_THRESHOLD = 50;

  const STAGE_PORT_NAME = 'keyleaf-stage-stream';
  const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 5000];
  const COMPANION_ROOT_ID = 'vn-meet-companion-root';
  const PRESENTATION_CUE_RE = /\b(?:present|presentation|presenting|screen\s*share|screenshare|shared\s*screen|share\s*screen|slides?|trình\s*bày|chia\s*sẻ)\b/i;
  const NON_STAGE_CANVAS_RE = /\b(?:avatar|reaction|emoji|thumbnail|preview|self|local|pip|mini)\b/i;

  function clampNumber(value, min, max) {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
  }

  function clampInt(value, min, max) {
    return Math.round(clampNumber(value, min, max));
  }

  function popcount32(x) {
    let v = x >>> 0;
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  function bits64ToHex(hi, lo) {
    const hiHex = (hi >>> 0).toString(16).padStart(8, '0');
    const loHex = (lo >>> 0).toString(16).padStart(8, '0');
    return `${hiHex}${loHex}`;
  }

  function rgbaToLuma(rgba, width, height) {
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    const total = w * h;
    const out = new Uint8Array(total);
    if (total === 0 || !rgba || rgba.length < total * 4) return out;
    for (let i = 0, p = 0; i < total; i += 1, p += 4) {
      const r = rgba[p] ?? 0;
      const g = rgba[p + 1] ?? 0;
      const b = rgba[p + 2] ?? 0;
      out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
    return out;
  }

  function boxToPixelRect(box, width, height) {
    const x0 = clampInt((box[1] / 1000) * width, 0, Math.max(0, width - 1));
    const y0 = clampInt((box[0] / 1000) * height, 0, Math.max(0, height - 1));
    const x1 = clampInt((box[3] / 1000) * width, Math.min(width, x0 + 1), width);
    const y1 = clampInt((box[2] / 1000) * height, Math.min(height, y0 + 1), height);
    return { x0, y0, x1, y1 };
  }

  function resolveRoiBounds(roi, srcW, srcH) {
    if (!roi) {
      return { rx0: 0, ry0: 0, rx1: srcW, ry1: srcH };
    }
    const rx0 = clampInt(roi.x0, 0, srcW - 1);
    const ry0 = clampInt(roi.y0, 0, srcH - 1);
    const rx1 = clampInt(roi.x1, rx0 + 1, srcW);
    const ry1 = clampInt(roi.y1, ry0 + 1, srcH);
    return { rx0, ry0, rx1, ry1 };
  }

  function averageGrayBlock(src, srcW, sxStart, sxEnd, syStart, syEnd) {
    let sum = 0;
    let count = 0;
    for (let sy = syStart; sy < syEnd; sy += 1) {
      const sRow = sy * srcW;
      for (let sx = sxStart; sx < sxEnd; sx += 1) {
        sum += src[sRow + sx] ?? 0;
        count += 1;
      }
    }
    return count > 0 ? Math.round(sum / count) : 0;
  }

  function resampleGray(src, srcW, srcH, targetW, targetH, roi) {
    const dstW = Math.max(1, Math.floor(targetW));
    const dstH = Math.max(1, Math.floor(targetH));
    const out = new Uint8Array(dstW * dstH);
    if (srcW <= 0 || srcH <= 0 || !src || src.length < srcW * srcH) return out;

    const { rx0, ry0, rx1, ry1 } = resolveRoiBounds(roi, srcW, srcH);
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
        out[rowOut + tx] = averageGrayBlock(src, srcW, sxStart, sxEnd, syStart, syEnd);
      }
    }
    return out;
  }

  function computeDHash64FromGray(luma, width, height, roiBox) {
    if (width <= 0 || height <= 0 || !luma || luma.length < width * height) {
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

  function computeCoreDHash64FromGray(luma, width, height) {
    return computeDHash64FromGray(luma, width, height, CORE_ROI_BOX_2D);
  }

  function hammingDistance64(a, b) {
    const cleanA = String(a || '').trim().toLowerCase().padStart(16, '0').slice(-16);
    const cleanB = String(b || '').trim().toLowerCase().padStart(16, '0').slice(-16);
    const aHi = Number.parseInt(cleanA.slice(0, 8), 16) >>> 0;
    const aLo = Number.parseInt(cleanA.slice(8, 16), 16) >>> 0;
    const bHi = Number.parseInt(cleanB.slice(0, 8), 16) >>> 0;
    const bLo = Number.parseInt(cleanB.slice(8, 16), 16) >>> 0;
    return popcount32(aHi ^ bHi) + popcount32(aLo ^ bLo);
  }

  function isSensorBlankOrCleared(rgba, width, height) {
    if (!rgba || width <= 0 || height <= 0 || rgba.length < width * height * 4) return true;
    const totalPixels = width * height;
    const byteLen = totalPixels * 4;
    let allAlphaZero = true;
    let minY = 255;
    let maxY = 0;
    let sumY = 0;
    for (let p = 0; p < byteLen; p += 4) {
      const a = rgba[p + 3] ?? 0;
      if (a > 0) allAlphaZero = false;
      const yVal = 0.299 * (rgba[p] ?? 0) + 0.587 * (rgba[p + 1] ?? 0) + 0.114 * (rgba[p + 2] ?? 0);
      if (yVal < minY) minY = yVal;
      if (yVal > maxY) maxY = yVal;
      sumY += yVal;
    }
    if (allAlphaZero) return true;
    const meanY = totalPixels > 0 ? sumY / totalPixels : 0;
    const lumaRange = maxY - minY;
    return lumaRange < 4 && (meanY < 6 || meanY > 250);
  }

  function computeSingleTileMad(prevLuma, currLuma, width, x0, y0, x1, y1) {
    let sum = 0;
    let count = 0;
    for (let y = y0; y < y1; y += 1) {
      const row = y * width;
      for (let x = x0; x < x1; x += 1) {
        const idx = row + x;
        sum += Math.abs((currLuma[idx] ?? 0) - (prevLuma[idx] ?? 0));
        count += 1;
      }
    }
    return count > 0 ? sum / count : 0;
  }

  function computeTileMads8x5(prevLuma, currLuma, width = SENSOR_WIDTH, height = SENSOR_HEIGHT) {
    const out = new Float32Array(TILE_COUNT);
    if (!prevLuma || !currLuma || prevLuma.length < width * height || currLuma.length < width * height) {
      out.fill(255);
      return out;
    }
    const tileW = Math.floor(width / TILE_COLS);
    const tileH = Math.floor(height / TILE_ROWS);
    for (let tr = 0; tr < TILE_ROWS; tr += 1) {
      const y0 = tr * tileH;
      const y1 = tr === TILE_ROWS - 1 ? height : y0 + tileH;
      for (let tc = 0; tc < TILE_COLS; tc += 1) {
        const x0 = tc * tileW;
        const x1 = tc === TILE_COLS - 1 ? width : x0 + tileW;
        out[tr * TILE_COLS + tc] = computeSingleTileMad(prevLuma, currLuma, width, x0, y0, x1, y1);
      }
    }
    return out;
  }

  function uint8ToBase64(bytes) {
    if (!bytes || bytes.length === 0) return '';
    if (typeof globalThis.btoa === 'function') {
      const chunkSize = 0x8000;
      const parts = [];
      for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
        parts.push(String.fromCharCode.apply(null, slice));
      }
      return globalThis.btoa(parts.join(''));
    }
    if (typeof Buffer === 'function') {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    }
    return '';
  }

  function parseLeadingMatrixValue(trimmed, prefix) {
    if (!trimmed.toLowerCase().startsWith(prefix)) return Number.NaN;
    const commaIdx = trimmed.indexOf(',', prefix.length);
    if (commaIdx < 0) return Number.NaN;
    return Number.parseFloat(trimmed.slice(prefix.length, commaIdx).trim());
  }

  function isMirroredTransform(transformValue) {
    if (typeof transformValue !== 'string') return false;
    const trimmed = transformValue.trim();
    if (!trimmed || trimmed === 'none') return false;
    if (/scaleX\(\s*-[0-9.]+\s*\)/i.test(trimmed)) return true;
    const m2d = parseLeadingMatrixValue(trimmed, 'matrix(');
    if (Number.isFinite(m2d) && m2d < 0) return true;
    const m3d = parseLeadingMatrixValue(trimmed, 'matrix3d(');
    return Number.isFinite(m3d) && m3d < 0;
  }

  function getComputedStyleSafe(el, win) {
    try {
      if (win && typeof win.getComputedStyle === 'function') {
        return win.getComputedStyle(el);
      }
    } catch {
      // Ignore style read errors in detached or mock trees.
    }
    return el?.style || null;
  }

  function getElementSrcKey(el) {
    if (!el) return '';
    let src = '';
    if (typeof el.currentSrc === 'string' && el.currentSrc) {
      src = el.currentSrc;
    } else if (typeof el.src === 'string') {
      src = el.src;
    }
    const id = typeof el.getAttribute === 'function' ? (el.getAttribute('id') || '') : '';
    return `${el.tagName || ''}::${src}::${id}`;
  }

  function isElementHiddenOrDetached(el, style) {
    if (!el) return true;
    if (el.isConnected === false) return true;
    if (el.hidden) return true;
    if (typeof el.closest === 'function') {
      if (el.closest(`#${COMPANION_ROOT_ID}, [hidden], [aria-hidden="true"]`)) return true;
    }
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden') return true;
      const opacity = style.opacity !== undefined && style.opacity !== '' ? Number.parseFloat(style.opacity) : 1;
      if (Number.isFinite(opacity) && opacity <= 0) return true;
    }
    return false;
  }

  function readPresentationCue(el) {
    if (!el) return false;
    let cur = el;
    for (let depth = 0; depth < 4 && cur; depth += 1) {
      if (typeof cur.getAttribute === 'function') {
        const label = cur.getAttribute('aria-label') || cur.getAttribute('title') || '';
        if (label && PRESENTATION_CUE_RE.test(label)) return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function isNonStageCanvas(el) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    const text = [
      el.getAttribute('id') || '',
      el.getAttribute('class') || '',
      el.getAttribute('aria-label') || '',
    ].join(' ');
    return NON_STAGE_CANVAS_RE.test(text);
  }

  function applyContainFit(painted, sourceWidth, sourceHeight) {
    if (sourceWidth <= 0 || sourceHeight <= 0 || painted.width <= 0 || painted.height <= 0) {
      return painted;
    }
    const srcAspect = sourceWidth / sourceHeight;
    const boxAspect = painted.width / painted.height;
    if (srcAspect > boxAspect) {
      const fittedHeight = painted.width / srcAspect;
      return {
        left: painted.left,
        top: painted.top + (painted.height - fittedHeight) / 2,
        width: painted.width,
        height: fittedHeight,
      };
    }
    const fittedWidth = painted.height * srcAspect;
    return {
      left: painted.left + (painted.width - fittedWidth) / 2,
      top: painted.top,
      width: fittedWidth,
      height: painted.height,
    };
  }

  function computeViewportVisibility(painted, vw, vh) {
    const paintedArea = painted.width * painted.height;
    if (vw <= 0 || vh <= 0 || paintedArea <= 0) {
      return { visibleFraction: 0, stageRectNorm: null };
    }
    const visLeft = Math.max(0, Math.min(vw, painted.left));
    const visTop = Math.max(0, Math.min(vh, painted.top));
    const visRight = Math.max(0, Math.min(vw, painted.left + painted.width));
    const visBottom = Math.max(0, Math.min(vh, painted.top + painted.height));
    const visArea = Math.max(0, visRight - visLeft) * Math.max(0, visBottom - visTop);
    return {
      visibleFraction: visArea / paintedArea,
      stageRectNorm: [
        clampInt((visTop / vh) * 1000, 0, 1000),
        clampInt((visLeft / vw) * 1000, 0, 1000),
        clampInt((visBottom / vh) * 1000, 0, 1000),
        clampInt((visRight / vw) * 1000, 0, 1000),
      ],
    };
  }

  function computeRenderedStageRect(el, win, doc) {
    const vw = Number.isFinite(win?.innerWidth) ? win.innerWidth : 0;
    const vh = Number.isFinite(win?.innerHeight) ? win.innerHeight : 0;
    const rect = typeof el?.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };

    const tag = String(el?.tagName || '').toUpperCase();
    const sourceWidth = tag === 'VIDEO' ? Number(el.videoWidth || 0) : Number(el?.width || 0);
    const sourceHeight = tag === 'VIDEO' ? Number(el.videoHeight || 0) : Number(el?.height || 0);
    const style = getComputedStyleSafe(el, win);
    const objectFit = String(style?.objectFit || '').toLowerCase();

    const basePainted = {
      left: Number(rect.left || 0),
      top: Number(rect.top || 0),
      width: Math.max(0, Number(rect.width || 0)),
      height: Math.max(0, Number(rect.height || 0)),
    };
    const paintedRect = objectFit === 'contain'
      ? applyContainFit(basePainted, sourceWidth, sourceHeight)
      : basePainted;
    const { visibleFraction, stageRectNorm } = computeViewportVisibility(paintedRect, vw, vh);

    const stageRectReliable = Boolean(
      !doc?.hidden &&
      visibleFraction >= 0.85 &&
      stageRectNorm &&
      stageRectNorm[2] > stageRectNorm[0] &&
      stageRectNorm[3] > stageRectNorm[1],
    );

    return {
      rect,
      paintedRect,
      stageRectNorm,
      visibleFraction,
      stageRectReliable,
      objectFit,
      sourceWidth,
      sourceHeight,
    };
  }

  function medianOf(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function computeCandidateAspect(videoW, videoH, rectW, rectH) {
    if (videoH > 0) return videoW / videoH;
    if (rectH > 0) return rectW / rectH;
    return 1.77;
  }

  function scoreZoomCanvasCandidate(candidate, context, area, areaRatio) {
    if (context.provider !== 'zoom' || candidate.isNonStageCanvas) return -Infinity;
    const canvasW = Number(candidate.sourceWidth || 0);
    const canvasH = Number(candidate.sourceHeight || 0);
    if (canvasW < 960 || canvasH < 540 || areaRatio < 0.25) return -Infinity;
    const canvasCount = Math.max(1, Number(context.canvasCount ?? context.count));
    const canvasMedianArea = Math.max(0, Number(context.canvasMedianArea ?? context.medianArea));
    const dominantCanvas = canvasCount === 1 || (canvasMedianArea > 0 && area >= 1.8 * canvasMedianArea);
    if (!dominantCanvas) return -Infinity;
    return candidate.hasPresentationCue ? 70 : 60;
  }

  function scoreVideoCandidate(candidate, context, area, areaRatio, rectW, rectH) {
    if (Number(candidate.readyState ?? 0) < 2 || candidate.hasMediaKeys) return -Infinity;
    const videoW = Number(candidate.sourceWidth || 0);
    const videoH = Number(candidate.sourceHeight || 0);
    if (videoW < 320 || videoH < 180) return -Infinity;

    const objectFit = String(candidate.objectFit || '').toLowerCase();
    let score = 0;
    if (objectFit === 'contain') {
      score += videoW >= 960 ? 55 : 35;
    } else if (objectFit === 'cover') {
      score -= 25;
    }

    const dominantByCount = context.count === 1
      ? areaRatio >= 0.35
      : (context.medianArea > 0 && area >= 1.8 * context.medianArea);
    if (areaRatio >= 0.20 && dominantByCount) score += 25;
    if (candidate.hasPresentationCue) score += 10;

    const aspect = computeCandidateAspect(videoW, videoH, rectW, rectH);
    if (objectFit !== 'contain' && aspect < 1.15) score -= 20;
    return score;
  }

  function scoreStageCandidate(candidate, context = {}) {
    if (!candidate || candidate.hidden || candidate.inCompanionRoot) return -Infinity;
    const rectW = Number(candidate.rectWidth || 0);
    const rectH = Number(candidate.rectHeight || 0);
    if (rectW < 240 || rectH < 135) return -Infinity;
    if (Number(candidate.visibleFraction ?? 0) < 0.25) return -Infinity;
    if (candidate.mirrored || candidate.isLocalVideo) return -Infinity;

    const normalizedCtx = {
      provider: context.provider || 'meet',
      viewportArea: Math.max(1, Number(context.viewportArea || (1280 * 720))),
      count: Math.max(1, Number(context.count || 1)),
      medianArea: Math.max(0, Number(context.medianArea || 0)),
      canvasCount: context.canvasCount,
      canvasMedianArea: context.canvasMedianArea,
    };
    const area = rectW * rectH;
    const areaRatio = area / normalizedCtx.viewportArea;
    const tag = String(candidate.tagName || '').toUpperCase();

    if (tag === 'CANVAS') {
      return scoreZoomCanvasCandidate(candidate, normalizedCtx, area, areaRatio);
    }
    if (tag === 'VIDEO') {
      return scoreVideoCandidate(candidate, normalizedCtx, area, areaRatio, rectW, rectH);
    }
    return -Infinity;
  }

  function buildCandidateDescriptor(el, win, doc) {
    const style = getComputedStyleSafe(el, win);
    const hidden = isElementHiddenOrDetached(el, style);
    const inCompanionRoot = Boolean(typeof el?.closest === 'function' && el.closest(`#${COMPANION_ROOT_ID}`));
    const metrics = computeRenderedStageRect(el, win, doc);
    const tag = String(el?.tagName || '').toUpperCase();
    const transform = style?.transform || '';
    const isLocalVideo = typeof el?.getAttribute === 'function' && el.getAttribute('data-is-local-video') === 'true';

    return {
      element: el,
      tagName: tag,
      hidden,
      inCompanionRoot,
      rectWidth: Number(metrics.rect.width || 0),
      rectHeight: Number(metrics.rect.height || 0),
      area: Math.max(0, Number(metrics.rect.width || 0)) * Math.max(0, Number(metrics.rect.height || 0)),
      visibleFraction: metrics.visibleFraction,
      stageRectNorm: metrics.stageRectNorm,
      stageRectReliable: metrics.stageRectReliable,
      objectFit: metrics.objectFit,
      sourceWidth: metrics.sourceWidth,
      sourceHeight: metrics.sourceHeight,
      readyState: tag === 'VIDEO' ? Number(el.readyState ?? 0) : 4,
      hasMediaKeys: tag === 'VIDEO' ? Boolean(el.mediaKeys != null) : false,
      mirrored: isMirroredTransform(transform),
      isLocalVideo,
      hasPresentationCue: readPresentationCue(el),
      isNonStageCanvas: tag === 'CANVAS' ? isNonStageCanvas(el) : false,
    };
  }

  function makeEmptyStageResult(overrides = {}) {
    return {
      element: null,
      stageSource: 'none',
      presenting: false,
      stageDimensions: null,
      stageRectNorm: null,
      stageRectReliable: false,
      blockedReason: null,
      ...overrides,
    };
  }

  function makeBlockedStageResult(desc) {
    return makeEmptyStageResult({
      presenting: true,
      stageDimensions: { width: desc.sourceWidth, height: desc.sourceHeight },
      stageRectNorm: desc.stageRectNorm,
      stageRectReliable: desc.stageRectReliable,
      blockedReason: desc.hasMediaKeys ? 'drm' : 'tainted',
    });
  }

  function selectPinnedStageCandidate(doc, win, selectPinnedElement, isTainted) {
    const pinned = selectPinnedElement(doc);
    if (!pinned) return makeEmptyStageResult();
    const desc = buildCandidateDescriptor(pinned, win, doc);
    const readyEnough = desc.tagName !== 'VIDEO' || desc.readyState >= 2;
    if (desc.hidden || !readyEnough || desc.sourceWidth < 320 || desc.sourceHeight < 180) {
      return makeEmptyStageResult({
        stageRectNorm: desc.stageRectNorm,
        stageRectReliable: desc.stageRectReliable,
      });
    }
    if (desc.hasMediaKeys || isTainted(pinned)) {
      return makeBlockedStageResult(desc);
    }
    return {
      element: pinned,
      stageSource: desc.tagName === 'CANVAS' ? 'canvas' : 'video',
      presenting: true,
      stageDimensions: { width: desc.sourceWidth, height: desc.sourceHeight },
      stageRectNorm: desc.stageRectNorm,
      stageRectReliable: desc.stageRectReliable,
      sourceWidth: desc.sourceWidth,
      sourceHeight: desc.sourceHeight,
      blockedReason: null,
    };
  }

  function evaluateCandidatePool(descs, scoreCtx, isTainted, state) {
    for (const desc of descs) {
      const blocked = isTainted(desc.element) || desc.hasMediaKeys;
      const probeDesc = desc.hasMediaKeys ? { ...desc, hasMediaKeys: false } : desc;
      const score = scoreStageCandidate(blocked ? probeDesc : desc, scoreCtx);
      if (score < STAGE_SCORE_THRESHOLD) continue;
      if (blocked) {
        state.drmOrTaintedPresent ??= desc;
      } else if (score > state.bestScore) {
        state.best = desc;
        state.bestScore = score;
      }
    }
  }

  function selectStageCandidate(doc, win, options = {}) {
    const provider = options.provider || 'meet';
    const taintedElements = options.taintedElements;
    const isTainted = (el) => Boolean(taintedElements && el && taintedElements.get(el) === getElementSrcKey(el));

    if (typeof options.selectPinnedElement === 'function') {
      return selectPinnedStageCandidate(doc, win, options.selectPinnedElement, isTainted);
    }
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return makeEmptyStageResult();
    }

    const vw = Number.isFinite(win?.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 1280;
    const vh = Number.isFinite(win?.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 720;
    const viewportArea = vw * vh;

    const videoDescs = Array.from(doc.querySelectorAll('video')).map((el) => buildCandidateDescriptor(el, win, doc));
    const visibleVideos = videoDescs.filter((d) => !d.hidden && !d.inCompanionRoot && d.rectWidth >= 120 && d.rectHeight >= 80);
    const canvasEls = provider === 'zoom' ? Array.from(doc.querySelectorAll('canvas')) : [];
    const canvasDescs = canvasEls.map((el) => buildCandidateDescriptor(el, win, doc));
    const visibleCanvases = canvasDescs.filter((d) => !d.hidden && !d.inCompanionRoot && !d.isNonStageCanvas && d.rectWidth >= 240 && d.rectHeight >= 135);

    const state = { best: null, bestScore: -Infinity, drmOrTaintedPresent: null };
    evaluateCandidatePool(videoDescs, {
      provider,
      viewportArea,
      count: Math.max(1, visibleVideos.length),
      medianArea: medianOf(visibleVideos.map((d) => d.area)),
    }, isTainted, state);
    evaluateCandidatePool(canvasDescs, {
      provider,
      viewportArea,
      count: Math.max(1, visibleCanvases.length),
      medianArea: medianOf(visibleCanvases.map((d) => d.area)),
      canvasCount: Math.max(1, visibleCanvases.length),
      canvasMedianArea: medianOf(visibleCanvases.map((d) => d.area)),
    }, isTainted, state);

    if (!state.best) {
      return state.drmOrTaintedPresent ? makeBlockedStageResult(state.drmOrTaintedPresent) : makeEmptyStageResult();
    }
    return {
      element: state.best.element,
      stageSource: state.best.tagName === 'CANVAS' ? 'canvas' : 'video',
      presenting: true,
      stageDimensions: { width: state.best.sourceWidth, height: state.best.sourceHeight },
      stageRectNorm: state.best.stageRectNorm,
      stageRectReliable: state.best.stageRectReliable,
      sourceWidth: state.best.sourceWidth,
      sourceHeight: state.best.sourceHeight,
      score: state.bestScore,
      blockedReason: null,
    };
  }

  function createSurface(width, height, doc, customFactory) {
    if (typeof customFactory === 'function') {
      return customFactory(width, height);
    }
    if (typeof globalThis.OffscreenCanvas === 'function') {
      return new globalThis.OffscreenCanvas(width, height);
    }
    if (doc && typeof doc.createElement === 'function') {
      const canvas = doc.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    }
    return null;
  }

  async function canvasToBlob(canvas, mimeType, quality) {
    if (typeof canvas.convertToBlob === 'function') {
      return canvas.convertToBlob({ type: mimeType, quality });
    }
    if (typeof canvas.toBlob === 'function') {
      return new Promise((resolve) => {
        canvas.toBlob((blob) => resolve(blob), mimeType, quality);
      });
    }
    return null;
  }

  function computeFitDimensions(sourceWidth, sourceHeight, maxWidth, maxHeight) {
    const sw = Math.max(64, Math.round(Number(sourceWidth) || maxWidth));
    const sh = Math.max(64, Math.round(Number(sourceHeight) || maxHeight));
    const scale = Math.min(1, maxWidth / sw, maxHeight / sh);
    return {
      width: Math.max(64, Math.round(sw * scale)),
      height: Math.max(64, Math.round(sh * scale)),
    };
  }

  function createStageCaptureController(options = {}) {
    const provider = options.provider || 'meet';
    const chromeApi = options.chromeApi ?? globalThis.chrome;
    const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
    const win = options.win ?? (typeof window !== 'undefined' ? window : null);
    const nowFn = options.now ?? (() => Date.now());
    const setIntervalFn = options.setInterval ?? globalThis.setInterval;
    const clearIntervalFn = options.clearInterval ?? globalThis.clearInterval;
    const setTimeoutFn = options.setTimeout ?? globalThis.setTimeout;
    const clearTimeoutFn = options.clearTimeout ?? globalThis.clearTimeout;
    const selectPinnedElement = options.selectPinnedElement ?? null;
    const getCallCode = options.getCallCode ?? (() => '');
    const onStageStatusChange = options.onStageStatusChange ?? (() => {});
    const createCanvas = options.createCanvas ?? null;
    const encodeOverride = options.encodeStageElement ?? null;

    const taintedElements = new WeakMap();
    const tileChangeHistory = new Uint8Array(TILE_COUNT * CHATTER_HISTORY_LEN);
    let historyCursor = 0;
    let historyCount = 0;

    let enabled = false;
    let inCall = false;
    let suppressed = false;
    let adPlaying = false;
    let videoId = '';
    let destroyed = false;

    let captureEpoch = 0;
    let frameSeq = 0;
    let port = null;
    let reconnectAttempt = 0;
    let reconnectTimer = null;
    let sampleTimer = null;
    let encodingInFlight = false;
    let pendingPauseSnap = false;

    let sensorCanvas = null;
    let sensorCtx = null;
    let encodeCanvas = null;
    let encodeCtx = null;

    let prevSensorLuma = null;
    let prevTickDHash = null;
    let lastEmittedLuma = null;
    let lastEmittedDHash = null;
    let lastEmittedWasSettled = false;
    let settledTicks = 0;
    let motionTicks = 0;
    let lastEmitAtMs = 0;
    let lastHeartbeatAtMs = 0;

    let consecutiveBlankReads = 0;
    let blankFallbackActive = false;
    let lastReportedStatusKey = '';
    let lastStatus = {
      presenting: false,
      adPlaying: false,
      stageSource: 'none',
      stageDimensions: null,
    };
    let latestProbe = {
      probeCoreDHash: null,
      stageRectNorm: null,
      stageRectReliable: false,
      probeLowMotion: false,
      nonChatterMad: 0,
      updatedAtMs: 0,
    };

    function resetVisualBaseline() {
      prevSensorLuma = null;
      prevTickDHash = null;
      lastEmittedLuma = null;
      lastEmittedDHash = null;
      lastEmittedWasSettled = false;
      settledTicks = 0;
      motionTicks = 0;
      pendingPauseSnap = false;
      historyCursor = 0;
      historyCount = 0;
      tileChangeHistory.fill(0);
    }

    function resetSensorSurface() {
      sensorCanvas = null;
      sensorCtx = null;
    }

    function resetEncodeSurface() {
      encodeCanvas = null;
      encodeCtx = null;
    }

    function isCanvasSecurityError(err) {
      const name = err?.name || '';
      return name === 'SecurityError' || name === 'InvalidStateError';
    }

    function ensureSensorSurface() {
      if (sensorCanvas && sensorCtx) return true;
      sensorCanvas = createSurface(SENSOR_WIDTH, SENSOR_HEIGHT, doc, createCanvas);
      if (!sensorCanvas || typeof sensorCanvas.getContext !== 'function') {
        resetSensorSurface();
        return false;
      }
      sensorCtx = sensorCanvas.getContext('2d', { willReadFrequently: true });
      if (!sensorCtx) {
        resetSensorSurface();
        return false;
      }
      return true;
    }

    function ensureEncodeSurface(width, height) {
      if (!encodeCanvas) {
        encodeCanvas = createSurface(width, height, doc, createCanvas);
        if (!encodeCanvas || typeof encodeCanvas.getContext !== 'function') {
          resetEncodeSurface();
          return false;
        }
        encodeCtx = encodeCanvas.getContext('2d');
      } else if (encodeCanvas.width !== width || encodeCanvas.height !== height) {
        encodeCanvas.width = width;
        encodeCanvas.height = height;
      }
      if (!encodeCtx) {
        resetEncodeSurface();
        return false;
      }
      return true;
    }

    function reportStatusIfChanged(nextStatus) {
      const dims = nextStatus.stageDimensions
        ? { width: nextStatus.stageDimensions.width, height: nextStatus.stageDimensions.height }
        : null;
      const normalized = {
        presenting: Boolean(nextStatus.presenting),
        adPlaying: Boolean(nextStatus.adPlaying),
        stageSource: nextStatus.stageSource || 'none',
        stageDimensions: dims,
      };
      const key = JSON.stringify(normalized);
      lastStatus = normalized;
      if (key === lastReportedStatusKey) return;
      lastReportedStatusKey = key;
      try {
        onStageStatusChange(normalized);
      } catch {
        // Ignore callback errors.
      }
    }

    function disconnectPort() {
      if (reconnectTimer) {
        clearTimeoutFn(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectAttempt = 0;
      if (port) {
        const activePort = port;
        port = null;
        try {
          activePort.disconnect();
        } catch {
          // Port may already be closed.
        }
      }
    }

    function stopSamplingLoop() {
      if (sampleTimer) {
        clearIntervalFn(sampleTimer);
        sampleTimer = null;
      }
    }

    function scheduleReconnect() {
      if (destroyed || !enabled || !inCall || reconnectTimer) return;
      const delay = RECONNECT_BACKOFF_MS[Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
      reconnectAttempt += 1;
      reconnectTimer = setTimeoutFn(() => {
        reconnectTimer = null;
        if (!destroyed && enabled && inCall) {
          connectPort();
        }
      }, delay);
    }

    function connectPort() {
      if (destroyed || !enabled || !inCall || port) return;
      if (!chromeApi?.runtime?.connect) return;
      try {
        const nextPort = chromeApi.runtime.connect({ name: STAGE_PORT_NAME });
        port = nextPort;
        reconnectAttempt = 0;
        nextPort.onDisconnect?.addListener?.(() => {
          if (port === nextPort) {
            port = null;
            if (!destroyed && enabled && inCall) {
              scheduleReconnect();
            }
          }
        });
      } catch {
        port = null;
        scheduleReconnect();
      }
    }

    function triggerSampleSafe(opts) {
      void sampleAndMaybeEmit(opts).catch(() => {});
    }

    function syncLifecycle() {
      if (!destroyed && enabled && inCall) {
        connectPort();
        if (!sampleTimer) {
          sampleTimer = setIntervalFn(() => {
            triggerSampleSafe({ forcePauseSettle: false });
          }, SAMPLE_INTERVAL_MS);
        }
      } else {
        captureEpoch += 1;
        stopSamplingLoop();
        disconnectPort();
        resetVisualBaseline();
      }
    }

    function postPortMessage(payload, allowRuntimeFallback = false) {
      if (port) {
        try {
          port.postMessage(payload);
          return true;
        } catch {
          disconnectPort();
          if (!destroyed && enabled && inCall) scheduleReconnect();
        }
      }
      if (allowRuntimeFallback && chromeApi?.runtime?.sendMessage) {
        try {
          const maybePromise = chromeApi.runtime.sendMessage(payload);
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(() => {});
          }
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }

    function currentVideoId() {
      return videoId || getCallCode() || '';
    }

    function buildHeartbeatPayload(candidateState, probeInfo, now) {
      const stageSource = suppressed ? 'none' : (candidateState.stageSource || 'none');
      const nonChatterMad = Number.isFinite(probeInfo?.nonChatterMad) ? probeInfo.nonChatterMad : 0;
      return {
        provider,
        presenting: Boolean(candidateState.presenting && !suppressed),
        adPlaying: Boolean(adPlaying),
        stageSource,
        capturedAtMs: now,
        probeCoreDHash: probeInfo?.probeCoreDHash ?? null,
        stageRectNorm: probeInfo?.stageRectNorm ?? candidateState.stageRectNorm ?? null,
        stageRectReliable: Boolean(probeInfo?.stageRectReliable ?? candidateState.stageRectReliable),
        probeLowMotion: Boolean(probeInfo?.probeLowMotion),
        nonChatterMad,
        captureEpoch,
        videoId: currentVideoId() || undefined,
      };
    }

    function sendHeartbeat(candidateState, probeInfo) {
      if (!enabled || !inCall) return;
      const now = nowFn();
      lastHeartbeatAtMs = now;
      postPortMessage({
        type: 'MEET_STAGE_HEARTBEAT',
        heartbeat: buildHeartbeatPayload(candidateState, probeInfo, now),
      });
    }

    function readSensorSample(el) {
      if (!el || !ensureSensorSurface()) return { ok: false, tainted: false, blank: false };
      let imageData;
      try {
        sensorCtx.clearRect?.(0, 0, SENSOR_WIDTH, SENSOR_HEIGHT);
        sensorCtx.drawImage(el, 0, 0, SENSOR_WIDTH, SENSOR_HEIGHT);
        imageData = sensorCtx.getImageData(0, 0, SENSOR_WIDTH, SENSOR_HEIGHT);
      } catch (err) {
        // Always discard sensorCanvas on SecurityError/read error so an origin-dirty canvas
        // cannot permanently poison subsequent clean stage videos.
        resetSensorSurface();
        if (isCanvasSecurityError(err)) {
          taintedElements.set(el, getElementSrcKey(el));
          return { ok: false, tainted: true, blank: false };
        }
        return { ok: false, tainted: false, blank: false };
      }
      const rgba = imageData?.data;
      if (!rgba || isSensorBlankOrCleared(rgba, SENSOR_WIDTH, SENSOR_HEIGHT)) {
        return { ok: false, tainted: false, blank: true };
      }
      const luma = rgbaToLuma(rgba, SENSOR_WIDTH, SENSOR_HEIGHT);
      const dHash = computeDHash64FromGray(luma, SENSOR_WIDTH, SENSOR_HEIGHT);
      const coreDHash = computeCoreDHash64FromGray(luma, SENSOR_WIDTH, SENSOR_HEIGHT);
      return { ok: true, tainted: false, blank: false, luma, dHash, coreDHash };
    }

    async function encodeSurfaceAtQuality(dims, quality) {
      let blob = await canvasToBlob(encodeCanvas, 'image/webp', quality);
      let mimeType = 'image/webp';
      const invalidWebp = !blob || (blob.type && blob.type !== 'image/webp' && blob.type !== 'image/jpeg');
      if (invalidWebp) {
        blob = await canvasToBlob(encodeCanvas, 'image/jpeg', quality);
        mimeType = 'image/jpeg';
      } else if (blob.type === 'image/jpeg') {
        mimeType = 'image/jpeg';
      }
      if (!blob) return null;
      const arrayBuffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_ENCODED_BYTES) return null;
      const base64 = uint8ToBase64(bytes);
      if (!base64 || base64.length > MAX_BASE64_LENGTH) return null;
      return {
        width: dims.width,
        height: dims.height,
        mimeType,
        base64,
        byteLength: bytes.byteLength,
      };
    }

    async function tryEncodePass(el, dims) {
      if (!ensureEncodeSurface(dims.width, dims.height)) return { status: 'abort', result: null };
      try {
        encodeCtx.drawImage(el, 0, 0, dims.width, dims.height);
        for (const quality of ENCODE_QUALITY_STEPS) {
          const encoded = await encodeSurfaceAtQuality(dims, quality);
          if (encoded) return { status: 'ok', result: encoded };
        }
        return { status: 'retry', result: null };
      } catch (err) {
        resetEncodeSurface();
        if (isCanvasSecurityError(err)) {
          taintedElements.set(el, getElementSrcKey(el));
        }
        return { status: 'abort', result: null };
      }
    }

    async function encodeElementToWebp(el, sourceWidth, sourceHeight, maxWidth, maxHeight) {
      if (typeof encodeOverride === 'function') {
        try {
          return await encodeOverride({ el, sourceWidth, sourceHeight, maxWidth, maxHeight });
        } catch (err) {
          if (isCanvasSecurityError(err)) {
            taintedElements.set(el, getElementSrcKey(el));
          }
          return null;
        }
      }
      const passes = [computeFitDimensions(sourceWidth, sourceHeight, maxWidth, maxHeight)];
      if (passes[0].width > MOTION_STAGE_WIDTH || passes[0].height > MOTION_STAGE_HEIGHT) {
        passes.push(computeFitDimensions(sourceWidth, sourceHeight, MOTION_STAGE_WIDTH, MOTION_STAGE_HEIGHT));
      }
      for (const dims of passes) {
        const outcome = await tryEncodePass(el, dims);
        if (outcome.status === 'ok') return outcome.result;
        if (outcome.status === 'abort') return null;
      }
      return null;
    }

    function updateChatterMetrics(luma) {
      if (!prevSensorLuma) {
        return { chatterMask: new Uint8Array(TILE_COUNT), chatterTileRatio: 0, nonChatterMad: 255 };
      }
      const tileMads = computeTileMads8x5(prevSensorLuma, luma, SENSOR_WIDTH, SENSOR_HEIGHT);
      for (let i = 0; i < TILE_COUNT; i += 1) {
        tileChangeHistory[i * CHATTER_HISTORY_LEN + historyCursor] = tileMads[i] >= CHATTER_TILE_CHANGE_MAD ? 1 : 0;
      }
      historyCursor = (historyCursor + 1) % CHATTER_HISTORY_LEN;
      if (historyCount < CHATTER_HISTORY_LEN) historyCount += 1;

      const chatterMask = new Uint8Array(TILE_COUNT);
      let chatterCount = 0;
      let nonChatterSum = 0;
      let nonChatterCount = 0;
      let allSum = 0;
      for (let i = 0; i < TILE_COUNT; i += 1) {
        let changedTicks = 0;
        const base = i * CHATTER_HISTORY_LEN;
        for (let k = 0; k < historyCount; k += 1) {
          changedTicks += tileChangeHistory[base + k];
        }
        const isChatter = historyCount >= CHATTER_MIN_TICKS && changedTicks >= CHATTER_MIN_TICKS;
        if (isChatter) {
          chatterMask[i] = 1;
          chatterCount += 1;
        } else {
          nonChatterSum += tileMads[i];
          nonChatterCount += 1;
        }
        allSum += tileMads[i];
      }
      const chatterTileRatio = chatterCount / TILE_COUNT;
      const nonChatterMad = nonChatterCount > 0 ? nonChatterSum / nonChatterCount : allSum / TILE_COUNT;
      return { chatterMask, chatterTileRatio, nonChatterMad };
    }

    function computeMaxTileMadFromLastEmit(luma, chatterMask) {
      if (!lastEmittedLuma) return 255;
      const tileMads = computeTileMads8x5(lastEmittedLuma, luma, SENSOR_WIDTH, SENSOR_HEIGHT);
      let maxNonChatter = 0;
      let anyNonChatter = false;
      let maxAll = 0;
      for (let i = 0; i < TILE_COUNT; i += 1) {
        const val = tileMads[i];
        if (val > maxAll) maxAll = val;
        if (!chatterMask[i]) {
          anyNonChatter = true;
          if (val > maxNonChatter) maxNonChatter = val;
        }
      }
      return anyNonChatter ? maxNonChatter : maxAll;
    }

    function probeLightweightFromDom() {
      const candidate = selectStageCandidate(doc, win, {
        provider,
        selectPinnedElement,
        taintedElements,
      });
      if (!candidate.element) {
        return {
          probeCoreDHash: null,
          stageRectNorm: candidate.stageRectNorm,
          stageRectReliable: candidate.stageRectReliable,
          probeLowMotion: false,
          nonChatterMad: 0,
        };
      }
      const sample = readSensorSample(candidate.element);
      if (!sample.ok) {
        return {
          probeCoreDHash: null,
          stageRectNorm: candidate.stageRectNorm,
          stageRectReliable: candidate.stageRectReliable,
          probeLowMotion: false,
          nonChatterMad: 0,
        };
      }
      let nonChatterMad = 0;
      if (prevSensorLuma) {
        const mads = computeTileMads8x5(prevSensorLuma, sample.luma, SENSOR_WIDTH, SENSOR_HEIGHT);
        let sum = 0;
        for (let i = 0; i < TILE_COUNT; i += 1) sum += mads[i];
        nonChatterMad = sum / TILE_COUNT;
      }
      prevSensorLuma = sample.luma;
      latestProbe = {
        probeCoreDHash: sample.coreDHash,
        stageRectNorm: candidate.stageRectNorm,
        stageRectReliable: candidate.stageRectReliable,
        probeLowMotion: nonChatterMad < LOW_MOTION_MAD_THRESHOLD,
        nonChatterMad,
        updatedAtMs: nowFn(),
      };
      return latestProbe;
    }

    function reportUnavailableStage(candidate, now) {
      consecutiveBlankReads = 0;
      blankFallbackActive = false;
      reportStatusIfChanged({
        presenting: candidate.presenting,
        adPlaying: false,
        stageSource: 'none',
        stageDimensions: candidate.stageDimensions,
      });
      if (now - lastHeartbeatAtMs >= HEARTBEAT_INTERVAL_MS) {
        sendHeartbeat({ ...candidate, stageSource: 'none' }, null);
      }
    }

    function handleSuppressedSample(now) {
      reportStatusIfChanged({
        presenting: false,
        adPlaying,
        stageSource: 'none',
        stageDimensions: null,
      });
      if (now - lastHeartbeatAtMs >= HEARTBEAT_INTERVAL_MS) {
        const probe = probeLightweightFromDom();
        sendHeartbeat(
          {
            presenting: false,
            stageSource: 'none',
            stageRectNorm: probe.stageRectNorm,
            stageRectReliable: probe.stageRectReliable,
          },
          probe,
        );
      }
    }

    function handleBlankSample(candidate, now) {
      consecutiveBlankReads += 1;
      if (consecutiveBlankReads >= BLANK_READ_FALLBACK_COUNT) {
        blankFallbackActive = true;
        reportStatusIfChanged({
          presenting: candidate.presenting,
          adPlaying: false,
          stageSource: 'none',
          stageDimensions: candidate.stageDimensions,
        });
      }
      if (now - lastHeartbeatAtMs >= HEARTBEAT_INTERVAL_MS) {
        sendHeartbeat(
          { ...candidate, stageSource: blankFallbackActive ? 'none' : candidate.stageSource },
          null,
        );
      }
    }

    function decideFrameEmitPlan(params) {
      const { forcePauseSettle, needsSettleEmit, changedSinceLastEmit, timeSinceLastEmit, chatterTileRatio } = params;
      if (forcePauseSettle) {
        return needsSettleEmit
          ? { shouldEmit: true, maxWidth: MAX_STAGE_WIDTH, maxHeight: MAX_STAGE_HEIGHT, isSettled: true }
          : { shouldEmit: false };
      }
      const gapOk = timeSinceLastEmit >= MIN_EMIT_GAP_MS || lastEmitAtMs === 0;
      if (settledTicks >= SETTLE_TICKS_REQUIRED) {
        return needsSettleEmit && gapOk
          ? { shouldEmit: true, maxWidth: MAX_STAGE_WIDTH, maxHeight: MAX_STAGE_HEIGHT, isSettled: true }
          : { shouldEmit: false };
      }
      if (!changedSinceLastEmit || motionTicks < 2) {
        return { shouldEmit: false };
      }
      const motionCap = chatterTileRatio >= CHATTER_HEAVY_RATIO ? CHATTER_HEAVY_CAP_MS : CONTINUOUS_MOTION_CAP_MS;
      if (timeSinceLastEmit >= motionCap || lastEmitAtMs === 0) {
        return { shouldEmit: true, maxWidth: MOTION_STAGE_WIDTH, maxHeight: MOTION_STAGE_HEIGHT, isSettled: false };
      }
      return { shouldEmit: false };
    }

    async function encodeAndEmitFrame(params) {
      const { candidate, sample, metrics, emitPlan, forcePauseSettle, now } = params;
      encodingInFlight = true;
      const epoch = captureEpoch;
      try {
        const encoded = await encodeElementToWebp(
          candidate.element,
          candidate.sourceWidth,
          candidate.sourceHeight,
          emitPlan.maxWidth,
          emitPlan.maxHeight,
        );
        if (!encoded || destroyed || epoch !== captureEpoch || !enabled || !inCall || suppressed || !port) {
          return;
        }
        lastEmitAtMs = now;
        lastHeartbeatAtMs = now;
        lastEmittedDHash = sample.dHash;
        lastEmittedLuma = sample.luma.slice();
        lastEmittedWasSettled = emitPlan.isSettled;
        frameSeq += 1;
        postPortMessage({
          type: 'MEET_STAGE_FRAME',
          frame: {
            frameId: `${provider}-stage-${epoch}-${frameSeq}`,
            provider,
            stageSource: candidate.stageSource,
            capturedAtMs: now,
            width: encoded.width,
            height: encoded.height,
            sourceWidth: candidate.sourceWidth,
            sourceHeight: candidate.sourceHeight,
            mimeType: encoded.mimeType,
            webpBase64: encoded.base64,
            byteLength: encoded.byteLength,
            dHash: sample.dHash,
            coreDHash: sample.coreDHash,
            stageRectNorm: candidate.stageRectNorm,
            stageRectReliable: candidate.stageRectReliable,
            nonChatterMad: forcePauseSettle ? 0 : metrics.nonChatterMad,
            isSettled: emitPlan.isSettled,
            chatterTileRatio: metrics.chatterTileRatio,
            captureEpoch: epoch,
            videoId: currentVideoId() || undefined,
          },
        });
      } catch {
        // Swallow unexpected encode failures so periodic sampling stays resilient.
      } finally {
        encodingInFlight = false;
        const shouldReplayPause =
          pendingPauseSnap && !destroyed && epoch === captureEpoch && enabled && inCall && !suppressed;
        pendingPauseSnap = false;
        if (shouldReplayPause) {
          triggerSampleSafe({ forcePauseSettle: true });
        }
      }
    }

    function analyzeSampleMotion(candidate, sample, forcePauseSettle, now) {
      const hadPrevLuma = prevSensorLuma !== null;
      const metrics = updateChatterMetrics(sample.luma);
      const tickDHashDist = prevTickDHash ? hammingDistance64(sample.dHash, prevTickDHash) : 64;
      const lowMotion = forcePauseSettle ||
        (hadPrevLuma && metrics.nonChatterMad < STATIC_MAD_THRESHOLD && tickDHashDist <= STATIC_DHASH_THRESHOLD);
      if (lowMotion) {
        settledTicks += 1;
        motionTicks = 0;
      } else {
        settledTicks = 0;
        if (hadPrevLuma) motionTicks += 1;
      }

      prevSensorLuma = sample.luma;
      prevTickDHash = sample.dHash;

      const dHashDistFromLastEmit = lastEmittedDHash ? hammingDistance64(sample.dHash, lastEmittedDHash) : 64;
      const maxTileMadFromLastEmit = computeMaxTileMadFromLastEmit(sample.luma, metrics.chatterMask);
      const changedSinceLastEmit = !lastEmittedLuma || !lastEmittedDHash ||
        dHashDistFromLastEmit > STATIC_DHASH_THRESHOLD ||
        maxTileMadFromLastEmit >= LOCAL_CHANGE_TILE_MAD;

      latestProbe = {
        probeCoreDHash: sample.coreDHash,
        stageRectNorm: candidate.stageRectNorm,
        stageRectReliable: candidate.stageRectReliable,
        probeLowMotion: forcePauseSettle || (hadPrevLuma && metrics.nonChatterMad < LOW_MOTION_MAD_THRESHOLD),
        nonChatterMad: !forcePauseSettle && hadPrevLuma ? metrics.nonChatterMad : 0,
        updatedAtMs: now,
      };
      return { metrics, changedSinceLastEmit };
    }

    async function sampleAndMaybeEmit({ forcePauseSettle = false } = {}) {
      if (destroyed || !enabled || !inCall) return;
      const now = nowFn();

      const candidate = selectStageCandidate(doc, win, {
        provider,
        selectPinnedElement,
        taintedElements,
      });

      if (suppressed) {
        handleSuppressedSample(now);
        return;
      }
      if (!candidate.element) {
        reportUnavailableStage(candidate, now);
        return;
      }

      const sample = readSensorSample(candidate.element);
      if (sample.tainted) {
        reportUnavailableStage(candidate, now);
        return;
      }
      if (sample.blank) {
        handleBlankSample(candidate, now);
        return;
      }

      consecutiveBlankReads = 0;
      blankFallbackActive = false;
      reportStatusIfChanged({
        presenting: candidate.presenting,
        adPlaying: false,
        stageSource: candidate.stageSource,
        stageDimensions: candidate.stageDimensions,
      });

      const { metrics, changedSinceLastEmit } = analyzeSampleMotion(candidate, sample, forcePauseSettle, now);
      const emitPlan = decideFrameEmitPlan({
        forcePauseSettle,
        needsSettleEmit: changedSinceLastEmit || !lastEmittedWasSettled,
        changedSinceLastEmit,
        timeSinceLastEmit: now - lastEmitAtMs,
        chatterTileRatio: metrics.chatterTileRatio,
      });
      if (!emitPlan.shouldEmit) {
        if (now - lastHeartbeatAtMs >= HEARTBEAT_INTERVAL_MS) {
          sendHeartbeat(candidate, latestProbe);
        }
        return;
      }
      if (encodingInFlight) {
        if (forcePauseSettle) pendingPauseSnap = true;
        return;
      }

      await encodeAndEmitFrame({ candidate, sample, metrics, emitPlan, forcePauseSettle, now });
    }

    function pollStatusNow() {
      if (suppressed) {
        const next = {
          presenting: false,
          adPlaying,
          stageSource: 'none',
          stageDimensions: null,
        };
        lastStatus = next;
        return next;
      }
      const candidate = selectStageCandidate(doc, win, {
        provider,
        selectPinnedElement,
        taintedElements,
      });
      const effectiveSource = blankFallbackActive ? 'none' : candidate.stageSource;
      const next = {
        presenting: candidate.presenting,
        adPlaying: false,
        stageSource: effectiveSource,
        stageDimensions: candidate.stageDimensions,
      };
      lastStatus = next;
      return next;
    }

    function setEnabled(nextEnabled) {
      const normalized = Boolean(nextEnabled);
      if (enabled === normalized) return;
      enabled = normalized;
      syncLifecycle();
      if (enabled && inCall && !destroyed) {
        triggerSampleSafe({ forcePauseSettle: false });
      }
    }

    function setInCall(nextInCall, opts = {}) {
      const normalized = Boolean(nextInCall);
      if (typeof opts.videoId === 'string') {
        videoId = opts.videoId;
      }
      if (inCall === normalized) return;
      inCall = normalized;
      if (!inCall) {
        consecutiveBlankReads = 0;
        blankFallbackActive = false;
      }
      syncLifecycle();
    }

    function resolveNextAdPlaying(opts, normalized) {
      if (typeof opts.adPlaying === 'boolean') return opts.adPlaying;
      return normalized ? adPlaying : false;
    }

    function setSuppressed(nextSuppressed, opts = {}) {
      const normalized = Boolean(nextSuppressed);
      const nextAd = resolveNextAdPlaying(opts, normalized);
      const changed = suppressed !== normalized || adPlaying !== nextAd;
      suppressed = normalized;
      adPlaying = nextAd;
      if (normalized) {
        captureEpoch += 1;
        resetVisualBaseline();
      } else if (changed) {
        resetVisualBaseline();
      }
    }

    function resolvePurgeProbe(includeProbe) {
      if (!includeProbe || !enabled) return null;
      const now = nowFn();
      if (latestProbe.probeCoreDHash && now - latestProbe.updatedAtMs <= 2000) {
        return latestProbe;
      }
      return probeLightweightFromDom();
    }

    function buildPurgePayload(reason, clampedWindowMs, probe) {
      return {
        provider,
        reason,
        windowMs: clampedWindowMs,
        capturedAtMs: nowFn(),
        probeCoreDHash: probe?.probeCoreDHash ?? null,
        stageRectNorm: probe?.stageRectNorm ?? null,
        stageRectReliable: Boolean(probe?.stageRectReliable),
        probeLowMotion: Boolean(probe?.probeLowMotion),
        captureEpoch,
        videoId: currentVideoId() || undefined,
      };
    }

    function bumpEpochAndPurge(reason, windowMs, opts = {}) {
      captureEpoch += 1;
      resetVisualBaseline();
      const clampedWindowMs = clampInt(windowMs ?? 90_000, 0, 90_000);
      const probe = resolvePurgeProbe(Boolean(opts.includeProbe));
      if (enabled || port) {
        postPortMessage({
          type: 'MEET_STAGE_PURGE',
          purge: buildPurgePayload(reason, clampedWindowMs, probe),
        }, true);
      }
      return captureEpoch;
    }

    function triggerPauseSettle() {
      if (destroyed || !enabled || !inCall || suppressed) return;
      triggerSampleSafe({ forcePauseSettle: true });
    }

    function resetSettleTimer() {
      settledTicks = 0;
      motionTicks = 0;
      lastEmittedDHash = null;
      lastEmittedLuma = null;
      lastEmittedWasSettled = false;
      prevTickDHash = null;
    }

    function getStageState() {
      return {
        ...lastStatus,
        captureEpoch,
        enabled,
        inCall,
        suppressed,
        portConnected: Boolean(port),
      };
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      enabled = false;
      inCall = false;
      captureEpoch += 1;
      stopSamplingLoop();
      disconnectPort();
      resetVisualBaseline();
    }

    return {
      setEnabled,
      setInCall,
      setSuppressed,
      bumpEpochAndPurge,
      triggerPauseSettle,
      resetSettleTimer,
      pollStatusNow,
      sampleAndMaybeEmit,
      getStageState,
      destroy,
    };
  }

  globalThis.__KeyleafStageCapture = {
    SENSOR_WIDTH,
    SENSOR_HEIGHT,
    TILE_COLS,
    TILE_ROWS,
    TILE_COUNT,
    CORE_ROI_BOX_2D,
    MAX_ENCODED_BYTES,
    MAX_BASE64_LENGTH,
    STAGE_SCORE_THRESHOLD,
    STAGE_PORT_NAME,
    rgbaToLuma,
    resampleGray,
    computeDHash64FromGray,
    computeCoreDHash64FromGray,
    hammingDistance64,
    isSensorBlankOrCleared,
    computeTileMads8x5,
    uint8ToBase64,
    isMirroredTransform,
    computeRenderedStageRect,
    scoreStageCandidate,
    selectStageCandidate,
    createStageCaptureController,
  };
})();
