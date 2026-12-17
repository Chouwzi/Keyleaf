import * as lectureVisualStorage from '../../shared/lectureVisualStorage';
import {
  DEFAULT_SMART_CAPTURE_STATUS,
  hasSafeCaptureImageHeaderDimensions,
  hasValidCaptureImageMagic,
  isScreenCaptureBlock,
  MAX_SCREEN_CAPTURE_IMAGE_DIMENSION,
  MAX_SCREEN_CAPTURE_REVISIONS,
  normalizeBox2d,
  parseScreenCapturePayload,
  SCREEN_CAPTURE_CODE_LANG,
  serializeScreenCapturePayload,
  type ScreenCaptureArtifactType,
  type ScreenCaptureAssetMeta,
  type ScreenCaptureBlockPayload,
  type ScreenCaptureBox2d,
  type ScreenCaptureRevision,
  type ScreenCaptureRevisionState,
  type SmartCaptureDiagnosticCode,
  type SmartCaptureDiagnosticEvent,
  type SmartCaptureDisplaySurface,
  type SmartCaptureStatusMode,
  type SmartCaptureStatusSnapshot,
  type VisualCue,
  type VisualGroundingActiveEntityInput,
  type VisualGroundingCueInput,
  type VisualGroundingFrameInput,
  type VisualGroundingRequestBase,
  type VisualGroundingResultBase,
} from '../../shared/screenCapturePayload';
import type {
  MeetExtensionProvider,
  MeetStageSource,
  NormalizedStageRect,
  ParsedMeetCallStatus,
  ParsedMeetStageFrame,
  ParsedMeetStageHeartbeat,
  ParsedMeetStagePurge,
} from '../meetStageRelay';
import type { BlockDelta, NoteBlock } from '../types';
import {
  BrowserVideoFrameSampler,
  type BrowserVideoFrameSamplerMetrics,
  type BrowserVideoFrameSamplerOptions,
  DEFAULT_PURGE_WINDOW_MS,
  normalizeDisplaySurface,
  readDisplaySurfaceFromTrack,
  type RingFrameEntry,
  type SampledVideoFrame,
  type SurfaceSwitchEvent,
  type VideoClockTickEvent,
  VisualRingBuffer,
  type VisualRingBufferMetrics,
  type VisualFrameMimeType,
  type VisualFrameSourceKind,
} from './visualRingBuffer';
import {
  computeEdgeSnappedCropBox,
  computeRoiMad,
  computeSubRectDHash64,
  computeTokenJaccard,
  DEFAULT_STATIC_TICK_MS,
  evaluateL1PerceptualDedup,
  FULL_STAGE_BOX_2D,
  type GrayFrame,
  hammingDistance64,
  rgbaToGray320x180,
  type RgbaBuffer,
  scoreCandidateFrames,
  SENSOR_HEIGHT,
  SENSOR_WIDTH,
  VisualTileTracker,
} from './visualSensorMath';

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

const MAX_PENDING_TICKETS = 3;
const MAX_VISION_CIRCUIT_ERRORS = 3;
const VISION_CIRCUIT_PAUSE_MS = 60_000;
const ENTITY_COOLDOWN_MS = 25_000;
const ENTITY_COOLDOWN_DHASH_OVERRIDE = 10;
const UNFOLDING_SETTLE_PAUSE_MS = 3_000;
const UNFOLDING_UPGRADE_MIN_INTERVAL_MS = 20_000;
const TOKEN_BUCKET_BURST = 3;
const TOKEN_BUCKET_REFILL_MS = 20_000;
const HOURLY_CAPTURE_CAP = 40;
const HOURLY_WINDOW_MS = 3_600_000;
const BASE_CONFIDENCE_THRESHOLD = 0.72;
const HIGH_PRESSURE_CONFIDENCE_THRESHOLD = 0.85;
const HIGH_PRESSURE_HOURLY_COUNT = 25;
const DISMISSED_HASH_TTL_MS = 60_000;
const CAPTION_HISTORY_MAX = 40;
const CAPTION_RETENTION_MS = 120_000;
const RETROACTIVE_LOOKBACK_MS = 10_000;
const RETROACTIVE_LOOKAHEAD_MS = 12_000;
const FORWARD_WAIT_CAP_MS = 8_000;
const FORWARD_WAIT_STEP_MS = 1_500;
const CHUNK_FALLBACK_PAD_MS = 5_000;
const ZOOM_REFINE_SMALL_HEIGHT = 150; // < 15% of 1000
const ZOOM_REFINE_MIN_VISIBLE_ITEMS = 4;
const ACTIVE_ENTITY_TOP_RECENT = 4;
const ACTIVE_ENTITY_TOP_MATCHED = 4;
const MAX_ACTIVE_ENTITIES_FOR_VLM = 8;
const MAX_SUPERSEDED_DEPTH = 5;

export const MAX_VISUAL_GROUNDING_FRAME_BYTES = 600 * 1024; // 600 KiB Hosted Worker cap
export const STAGE_1B_TRIAGE_CONFIDENCE_THRESHOLD = 0.75;
export const VLM_TRIAGE_MAX_WIDTH = 768;
export const VLM_TRIAGE_MAX_HEIGHT = 432;
export const VLM_GROUND_1_2_MAX_WIDTH = 1366;
export const VLM_GROUND_1_2_MAX_HEIGHT = 768;
export const VLM_GROUND_3_MAX_WIDTH = 1024;
export const VLM_GROUND_3_MAX_HEIGHT = 576;
export const VLM_ZOOM_MAX_WIDTH = 1536;
export const VLM_ZOOM_MAX_HEIGHT = 768;
const EDGE_SNAP_DECODE_MAX_WIDTH = 1280;
const EDGE_SNAP_DECODE_MAX_HEIGHT = 720;
const ENCODE_QUALITY_STEPS = [0.82, 0.72, 0.6, 0.5] as const;

const EXTERNAL_STAGE_STALE_MS = 12_000;
const RECENT_DISPLAY_GRAYS_MAX = 3;
const SAME_TAB_WALL_ALIGN_MAX_MS = 750;
const SAME_TAB_CORE_DHASH_MAX_DIST = 14;
const SAME_TAB_MIN_LUMA_STDDEV = 5.0;
const SAME_TAB_LOW_MOTION_MAD_LIMIT = 2.5;
const SAME_TAB_UNKNOWN_MISMATCH_STRIKES = 2;
const SAME_TAB_VERIFIED_MISMATCH_STRIKES = 3;

const MEETING_TAB_LABEL_RE =
  /\b(?:google\s+meet|meet\.google\.com|meet\s*[-–—]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}|zoom|microsoft\s+teams|teams\.microsoft\.com|teams\.live\.com|teams\.cloud\.microsoft|youtube|youtu\.be|webex|jitsi|huddle)\b/i;

const MEETING_CAPTURE_HANDLE_ORIGIN_RE =
  /^https:\/\/(?:meet\.google\.com|(?:[a-z0-9-]+\.)?zoom\.us|teams\.microsoft\.com|teams\.live\.com|teams\.cloud\.microsoft|www\.youtube\.com|m\.youtube\.com)$/i;

const OPAQUE_CHROME_TAB_LABEL_RE =
  /^(?:web-contents-media-stream:\/\/|current-tab|tab:\d+|screen:\d+|window:\d+)/i;

export interface SmartCaptureGroundingRequest extends VisualGroundingRequestBase {
  isZoomRefine?: boolean;
}

export type SmartCaptureGroundingResult = VisualGroundingResultBase;

export interface SmartCaptureNotebookStorePort {
  getBlocks(lectureId: string): NoteBlock[];
  getActiveBlocks(lectureId: string): NoteBlock[];
  getLectures(): readonly { id: string }[];
  getRevision(): number;
  applyBlockDeltas(lectureId: string, deltas: readonly BlockDelta[]): BlockDelta[];
}

export interface SmartCaptureAssetStore {
  putScreenCaptureAsset(meta: ScreenCaptureAssetMeta, bytes: ArrayBuffer | Uint8Array): Promise<void>;
  deleteScreenCaptureAssets(assetIds: readonly string[]): Promise<void>;
  requestPersistentCaptureStorage?(): Promise<boolean>;
}

export interface EncodedCaptureImage {
  bytes: Uint8Array;
  mimeType: 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
}

export interface EncodeRegionOptions {
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly maxBytes?: number;
}

export type SmartCaptureRegionEncoder = (
  frame: RingFrameEntry,
  box2d: ScreenCaptureBox2d | null,
  options?: EncodeRegionOptions,
) => Promise<EncodedCaptureImage>;

export interface ExternalStageFrame {
  readonly capturedAtMs?: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly sensorWidth?: number;
  readonly sensorHeight?: number;
  readonly encodedBytes?: Uint8Array;
  readonly mimeType?: VisualFrameMimeType;
}

export interface ExternalEncodedStageFrame {
  readonly frameId?: string | null;
  readonly provider?: MeetExtensionProvider;
  readonly stageSource?: 'video' | 'canvas';
  readonly capturedAtMs?: number;
  readonly width: number;
  readonly height: number;
  readonly mimeType: 'image/webp' | 'image/jpeg';
  readonly encodedBytes: Uint8Array;
  readonly coreDHash?: string | null;
  readonly stageRectNorm?: NormalizedStageRect | null;
  readonly stageRectReliable?: boolean;
  readonly nonChatterMad?: number;
  readonly isSettled?: boolean;
  readonly captureEpoch?: number;
  readonly videoId?: string | null;
}

export type ExternalFrameDecoder = (
  bytes: Uint8Array,
  mimeType: 'image/webp' | 'image/jpeg',
  maxWidth: number,
  maxHeight: number,
) => Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null>;

export type SameTabArbitrationState = 'unknown' | 'verified' | 'mismatch';

export interface ExternalStageArbitrationSnapshot {
  readonly activeVisualSource: 'display_media' | 'isolated_stage';
  readonly sameTabState: SameTabArbitrationState;
  readonly hardTabMismatch: boolean;
  readonly isMeetingTabTrack: boolean;
  readonly extensionProvider: MeetExtensionProvider | null;
  readonly extensionAdPlaying: boolean;
  readonly extensionPresenting: boolean | null;
  readonly extensionStageSource: MeetStageSource | null;
  readonly externalCaptureEpoch: number;
}

export interface IngestVideoFrameInput {
  readonly frameId?: string;
  readonly capturedAtMs?: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly sensorWidth?: number;
  readonly sensorHeight?: number;
  readonly encodedBytes?: Uint8Array;
  readonly mimeType?: VisualFrameMimeType;
  readonly sourceKind?: VisualFrameSourceKind;
  readonly displaySurface?: SmartCaptureDisplaySurface;
}

export interface SpeechChunkVisualInput {
  readonly lectureId: string;
  readonly chunkStartMs: number;
  readonly chunkEndMs: number;
  readonly transcript: string;
  readonly visualCues: readonly VisualCue[];
  readonly aliasToBlockId?: ReadonlyMap<string, string>;
  readonly tempIdToRealId?: ReadonlyMap<string, string>;
  readonly createdBlockIds?: readonly string[];
}

export interface StartSmartCaptureSessionInput {
  readonly lectureId: string;
  readonly track?: MediaStreamTrack | null;
  readonly displaySurface?: SmartCaptureDisplaySurface;
  readonly trackLabel?: string;
  readonly isMeetingTabTrack?: boolean;
  readonly baseAudioOffsetMs?: number;
}

export interface BrowserVideoFrameSamplerLike {
  start(): void;
  stop(): void;
  getMetrics(): BrowserVideoFrameSamplerMetrics;
  captureFrameNow?(): Promise<SampledVideoFrame | null>;
}

export interface SmartCaptureOrchestratorOptions {
  readonly store: SmartCaptureNotebookStorePort;
  readonly onBlockDeltas: (lectureId: string, revision: number, mutations: BlockDelta[]) => void;
  readonly groundVisual: (
    request: SmartCaptureGroundingRequest,
    signal: AbortSignal,
  ) => Promise<SmartCaptureGroundingResult>;
  readonly storage?: SmartCaptureAssetStore;
  readonly encodeRegion?: SmartCaptureRegionEncoder;
  readonly decodeExternalFrame?: ExternalFrameDecoder;
  /** Enables a 500ms static-slide clock tick when `sampler === null`. Defaults to `false`. */
  readonly enableExternalClockTimer?: boolean;
  readonly clock?: () => number;
  readonly getAudioElapsedMs?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly ringBuffer?: VisualRingBuffer;
  readonly tileTracker?: VisualTileTracker;
  readonly samplerFactory?: (options: BrowserVideoFrameSamplerOptions) => BrowserVideoFrameSamplerLike;
  readonly onStatusChange?: (status: SmartCaptureStatusSnapshot) => void;
  readonly onDiagnosticEvent?: (event: SmartCaptureDiagnosticEvent) => void;
  /** Hard timeout for on-demand static frame grab during manual Snap Now (default 1500ms). */
  readonly manualFrameGrabTimeoutMs?: number;
  /** Hard timeout for VLM grounding during manual Snap Now before full-frame fallback (default 6000ms). */
  readonly manualVisionTimeoutMs?: number;
  /** Hard timeout for automatic Stage 1B triage VLM calls (default 8000ms). */
  readonly triageVisionTimeoutMs?: number;
  /** Hard timeout for automatic Stage 3 grounding VLM calls (default 15000ms). */
  readonly autoVisionTimeoutMs?: number;
  /** Hard timeout for IndexedDB capture asset writes (default 5000ms). */
  readonly storageWriteTimeoutMs?: number;
}

export interface SmartCaptureOrchestratorMetrics {
  readonly sessionGeneration: number;
  readonly activeLectureId: string | null;
  readonly queueLength: number;
  readonly inFlight: boolean;
  readonly activeEntityCount: number;
  readonly capturedCount: number;
  readonly hourlyAutomaticCount: number;
  readonly consecutiveVisionErrors: number;
  readonly circuitOpen: boolean;
  readonly ring: VisualRingBufferMetrics;
  readonly sampler: BrowserVideoFrameSamplerMetrics | null;
}

// ---------------------------------------------------------------------------
// Internal State Types
// ---------------------------------------------------------------------------

type TicketOrigin = 'manual' | 'pre_erasure' | 'speech_cue' | 'unfolding_upgrade' | 'silent_visual';

interface CaptureTicket {
  readonly ticketId: string;
  readonly generation: number;
  readonly lectureId: string;
  readonly origin: TicketOrigin;
  readonly priority: number;
  readonly createdAtMs: number;
  readonly tCueMs: number;
  readonly anchorBlockId: string | null;
  readonly cue?: VisualCue;
  readonly chunkStartMs?: number;
  readonly chunkEndMs?: number;
  readonly hasExactCaptionTs?: boolean;
  readonly transcript?: string;
  readonly pinnedFrameId?: string;
  readonly targetEntityId?: string;
  readonly controller: AbortController;
  readonly lockedFrameIds: Set<string>;
  readonly resolveResult?: (committed: boolean) => void;
}

interface TrackedEntity {
  readonly entityId: string;
  readonly blockId: string;
  artifactType: ScreenCaptureArtifactType;
  canonicalLabel: string;
  ocrSummary: string;
  lastDHash: string;
  lastPHash: string;
  lastGray320x180?: RingFrameEntry['gray320x180'];
  lastStageBox2d: ScreenCaptureBox2d;
  lastTargetBox2d: ScreenCaptureBox2d;
  lastCommittedRevision: number;
  lastCommittedAtMs: number;
  lastSeenAtMs: number;
  lastUnfoldingUpgradeAtMs: number;
  lastPreErasureAtMs: number | null;
  unfoldingPendingSinceMs: number | null;
  lastInkRatio: number;
}

interface MeetCaptionTimestampEntry {
  readonly lineId: string | null;
  readonly text: string;
  readonly speaker: string | null;
  readonly timestampMs: number;
}

interface DismissedHashEntry {
  readonly dHash: string;
  readonly expiresAtMs: number;
}

interface RecentDisplayGrayEntry {
  readonly gray: GrayFrame;
  readonly capturedAtMs: number;
  readonly wallCapturedAtMs: number;
  readonly nonChatterMad: number;
}

// ---------------------------------------------------------------------------
// Default Helpers (Valid WebP Encoder & Abortable Sleep)
// ---------------------------------------------------------------------------

function createAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function hasValidWebpOrJpegMagic(bytes: Uint8Array, mimeType: VisualFrameMimeType): boolean {
  return hasValidCaptureImageMagic(bytes, mimeType);
}

/**
 * Builds a minimal syntactically tagged RIFF/WEBP byte payload for headless/test environments
 * where OffscreenCanvas / HTMLCanvasElement WebP encoding is unavailable.
 */
function buildSyntheticWebpPayload(
  width: number,
  height: number,
  sampleBytes?: RgbaBuffer,
): Uint8Array {
  const payloadLen = sampleBytes ? Math.min(256, sampleBytes.byteLength) : 16;
  const totalLen = 20 + payloadLen;
  const out = new Uint8Array(totalLen);
  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  const riffSize = totalLen - 8;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >> 8) & 0xff;
  out[6] = (riffSize >> 16) & 0xff;
  out[7] = (riffSize >> 24) & 0xff;
  // "WEBP"
  out[8] = 0x57;
  out[9] = 0x45;
  out[10] = 0x42;
  out[11] = 0x50;
  // "VP8L" chunk header
  out[12] = 0x56;
  out[13] = 0x50;
  out[14] = 0x38;
  out[15] = 0x4c;
  out[16] = width & 0xff;
  out[17] = (width >> 8) & 0xff;
  out[18] = height & 0xff;
  out[19] = (height >> 8) & 0xff;
  if (sampleBytes && payloadLen > 0) {
    out.set(sampleBytes.subarray(0, payloadLen), 20);
  }
  return out;
}

function cropRgbaBox(
  rgba: RgbaBuffer,
  width: number,
  height: number,
  box2d: ScreenCaptureBox2d | null,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const x0 = box2d ? Math.max(0, Math.min(width - 1, Math.round((box2d[1] / 1000) * width))) : 0;
  const y0 = box2d ? Math.max(0, Math.min(height - 1, Math.round((box2d[0] / 1000) * height))) : 0;
  const x1 = box2d
    ? Math.max(x0 + 1, Math.min(width, Math.round((box2d[3] / 1000) * width)))
    : width;
  const y1 = box2d
    ? Math.max(y0 + 1, Math.min(height, Math.round((box2d[2] / 1000) * height)))
    : height;
  const cropW = Math.max(1, x1 - x0);
  const cropH = Math.max(1, y1 - y0);
  const out = new Uint8ClampedArray(cropW * cropH * 4);
  for (let row = 0; row < cropH; row += 1) {
    const srcOffset = ((y0 + row) * width + x0) * 4;
    const dstOffset = row * cropW * 4;
    out.set(rgba.subarray(srcOffset, srcOffset + cropW * 4), dstOffset);
  }
  return { rgba: out, width: cropW, height: cropH };
}

function copyBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

function computeScaledDimensions(
  srcW: number,
  srcH: number,
  maxWidth?: number,
  maxHeight?: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  const scaleW = maxWidth && maxWidth > 0 ? maxWidth / safeW : 1;
  const scaleH = maxHeight && maxHeight > 0 ? maxHeight / safeH : 1;
  const scale = Math.min(1, scaleW, scaleH);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function computePixelCropRect(
  srcW: number,
  srcH: number,
  box2d: ScreenCaptureBox2d | null,
): { sx: number; sy: number; sw: number; sh: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  const sx = box2d ? Math.max(0, Math.min(safeW - 1, Math.round((box2d[1] / 1000) * safeW))) : 0;
  const sy = box2d ? Math.max(0, Math.min(safeH - 1, Math.round((box2d[0] / 1000) * safeH))) : 0;
  const sx1 = box2d
    ? Math.max(sx + 1, Math.min(safeW, Math.round((box2d[3] / 1000) * safeW)))
    : safeW;
  const sy1 = box2d
    ? Math.max(sy + 1, Math.min(safeH, Math.round((box2d[2] / 1000) * safeH)))
    : safeH;
  return {
    sx,
    sy,
    sw: Math.max(1, sx1 - sx),
    sh: Math.max(1, sy1 - sy),
  };
}

function downsampleRgbaNearest(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  if (dstW >= srcW && dstH >= srcH) {
    return { rgba, width: srcW, height: srcH };
  }
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / dstW));
      const srcIdx = (sy * srcW + sx) * 4;
      const dstIdx = (y * dstW + x) * 4;
      out[dstIdx] = rgba[srcIdx]!;
      out[dstIdx + 1] = rgba[srcIdx + 1]!;
      out[dstIdx + 2] = rgba[srcIdx + 2]!;
      out[dstIdx + 3] = rgba[srcIdx + 3]!;
    }
  }
  return { rgba: out, width: dstW, height: dstH };
}

function gray320x180ToRgba(gray: GrayFrame): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const pixelCount = gray.width * gray.height;
  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const v = gray.luma[i] ?? 0;
    const o = i * 4;
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }
  return { rgba: out, width: gray.width, height: gray.height };
}

async function encodeCanvasBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  quality: number,
): Promise<{ bytes: Uint8Array; mimeType: 'image/webp' | 'image/jpeg' } | null> {
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    if (typeof canvas.convertToBlob !== 'function') return null;
    let blob = await canvas.convertToBlob({ type: 'image/webp', quality });
    let mime: 'image/webp' | 'image/jpeg' = 'image/webp';
    if (blob.type !== 'image/webp') {
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      mime = 'image/jpeg';
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return hasValidWebpOrJpegMagic(bytes, mime) ? { bytes, mimeType: mime } : null;
  }
  if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
    let blob = await new Promise<Blob | null>((resolve) => {
      (canvas as HTMLCanvasElement).toBlob((b) => resolve(b), 'image/webp', quality);
    });
    let mime: 'image/webp' | 'image/jpeg' = 'image/webp';
    if (!blob || blob.type !== 'image/webp') {
      blob = await new Promise<Blob | null>((resolve) => {
        (canvas as HTMLCanvasElement).toBlob((b) => resolve(b), 'image/jpeg', quality);
      });
      mime = 'image/jpeg';
    }
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return hasValidWebpOrJpegMagic(bytes, mime) ? { bytes, mimeType: mime } : null;
  }
  return null;
}

async function encodeDrawnCanvasWithCap(
  draw: (
    ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
    w: number,
    h: number,
  ) => void,
  initialW: number,
  initialH: number,
  maxBytes?: number,
): Promise<EncodedCaptureImage | null> {
  let curW = Math.max(1, Math.round(initialW));
  let curH = Math.max(1, Math.round(initialH));
  let best: EncodedCaptureImage | null = null;

  for (let dimStep = 0; dimStep < 4; dimStep += 1) {
    let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
    try {
      if (typeof OffscreenCanvas === 'function') {
        canvas = new OffscreenCanvas(curW, curH);
      } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        canvas = document.createElement('canvas');
        canvas.width = curW;
        canvas.height = curH;
      }
      if (!canvas) return null;
      const ctx = canvas.getContext('2d') as
        | OffscreenCanvasRenderingContext2D
        | CanvasRenderingContext2D
        | null;
      if (!ctx) return null;
      draw(ctx, curW, curH);

      for (const quality of ENCODE_QUALITY_STEPS) {
        const encoded = await encodeCanvasBlob(canvas, quality);
        if (!encoded) continue;
        const candidate: EncodedCaptureImage = {
          bytes: encoded.bytes,
          mimeType: encoded.mimeType,
          width: curW,
          height: curH,
        };
        if (!best || candidate.bytes.byteLength < best.bytes.byteLength) {
          best = candidate;
        }
        if (!maxBytes || candidate.bytes.byteLength <= maxBytes) {
          return candidate;
        }
      }
    } catch {
      return best;
    }

    if (!maxBytes) break;
    const nextW = Math.max(320, Math.round(curW * 0.75));
    const nextH = Math.max(180, Math.round(curH * 0.75));
    if (nextW === curW && nextH === curH) break;
    curW = nextW;
    curH = nextH;
  }

  return best;
}

export async function decodeEncodedBytesToRgba(
  bytes: Uint8Array,
  mimeType: 'image/webp' | 'image/jpeg',
  maxWidth = EDGE_SNAP_DECODE_MAX_WIDTH,
  maxHeight = EDGE_SNAP_DECODE_MAX_HEIGHT,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null> {
  if (
    typeof createImageBitmap !== 'function' ||
    (mimeType !== 'image/webp' && mimeType !== 'image/jpeg') ||
    !hasValidWebpOrJpegMagic(bytes, mimeType) ||
    !hasSafeCaptureImageHeaderDimensions(bytes, mimeType, MAX_SCREEN_CAPTURE_IMAGE_DIMENSION)
  ) {
    return null;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    const blob = new Blob([copyBytesToArrayBuffer(bytes)], { type: mimeType });
    bitmap = await createImageBitmap(blob);
    const dims = computeScaledDimensions(bitmap.width, bitmap.height, maxWidth, maxHeight);
    let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
    if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(dims.width, dims.height);
    } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      canvas = document.createElement('canvas');
      canvas.width = dims.width;
      canvas.height = dims.height;
    }
    if (!canvas) return null;
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, dims.width, dims.height);
    const imgData = ctx.getImageData(0, 0, dims.width, dims.height);
    return { rgba: imgData.data, width: dims.width, height: dims.height };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

async function decodeEncodedFrameToRgba(
  frame: RingFrameEntry,
  maxWidth = EDGE_SNAP_DECODE_MAX_WIDTH,
  maxHeight = EDGE_SNAP_DECODE_MAX_HEIGHT,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null> {
  if (frame.mimeType !== 'image/webp' && frame.mimeType !== 'image/jpeg') {
    return null;
  }
  return decodeEncodedBytesToRgba(frame.encodedBytes, frame.mimeType, maxWidth, maxHeight);
}

async function encodeRgbaToWebpOrJpeg(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxBytes?: number,
): Promise<EncodedCaptureImage> {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));

  if (typeof ImageData !== 'undefined') {
    const clamped = new Uint8ClampedArray(rgba.byteLength);
    clamped.set(rgba);
    const encoded = await encodeDrawnCanvasWithCap(
      (ctx, outW, outH) => {
        if (outW === safeW && outH === safeH) {
          ctx.putImageData(new ImageData(clamped, safeW, safeH), 0, 0);
        } else {
          const resized = downsampleRgbaNearest(clamped, safeW, safeH, outW, outH);
          const copy = new Uint8ClampedArray(resized.rgba.byteLength);
          copy.set(resized.rgba);
          ctx.putImageData(new ImageData(copy, outW, outH), 0, 0);
        }
      },
      safeW,
      safeH,
      maxBytes,
    );
    if (encoded) {
      return encoded;
    }
  }

  const synthetic = buildSyntheticWebpPayload(safeW, safeH, rgba);
  return {
    bytes: maxBytes && synthetic.byteLength > maxBytes ? synthetic.slice(0, Math.max(20, maxBytes)) : synthetic,
    mimeType: 'image/webp',
    width: safeW,
    height: safeH,
  };
}

export async function defaultEncodeRegion(
  frame: RingFrameEntry,
  box2d: ScreenCaptureBox2d | null,
  options?: EncodeRegionOptions,
): Promise<EncodedCaptureImage> {
  const isFullFrame =
    !box2d || (box2d[0] === 0 && box2d[1] === 0 && box2d[2] === 1000 && box2d[3] === 1000);
  const hasValidEncoded =
    (frame.mimeType === 'image/webp' || frame.mimeType === 'image/jpeg') &&
    hasValidWebpOrJpegMagic(frame.encodedBytes, frame.mimeType);
  const fitsDimBounds =
    (!options?.maxWidth || frame.width <= options.maxWidth) &&
    (!options?.maxHeight || frame.height <= options.maxHeight);
  const fitsByteBound = !options?.maxBytes || frame.encodedBytes.byteLength <= options.maxBytes;

  if (isFullFrame && hasValidEncoded && fitsDimBounds && fitsByteBound) {
    return {
      bytes: frame.encodedBytes,
      mimeType: frame.mimeType as 'image/webp' | 'image/jpeg',
      width: frame.width,
      height: frame.height,
    };
  }

  // Real browser path: decode compressed full-res WebP/JPEG via ImageBitmap -> crop + resize + <= maxBytes cap.
  if (
    hasValidEncoded &&
    typeof createImageBitmap === 'function' &&
    hasSafeCaptureImageHeaderDimensions(
      frame.encodedBytes,
      frame.mimeType as 'image/webp' | 'image/jpeg',
      MAX_SCREEN_CAPTURE_IMAGE_DIMENSION,
    )
  ) {
    let bitmap: ImageBitmap | null = null;
    try {
      const blob = new Blob([copyBytesToArrayBuffer(frame.encodedBytes)], {
        type: frame.mimeType,
      });
      bitmap = await createImageBitmap(blob);
      const crop = computePixelCropRect(bitmap.width, bitmap.height, box2d);
      const outDims = computeScaledDimensions(
        crop.sw,
        crop.sh,
        options?.maxWidth,
        options?.maxHeight,
      );
      const sourceBitmap = bitmap;
      const encoded = await encodeDrawnCanvasWithCap(
        (ctx, outW, outH) => {
          ctx.drawImage(sourceBitmap, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, outW, outH);
        },
        outDims.width,
        outDims.height,
        options?.maxBytes,
      );
      if (encoded) {
        return encoded;
      }
    } catch {
      // Fall through to RGBA / headless fallback
    } finally {
      bitmap?.close();
    }
  }

  // Headless / synthetic RGBA path
  if (frame.rgba) {
    const rgbaW = frame.rgbaWidth ?? frame.width;
    const rgbaH = frame.rgbaHeight ?? frame.height;
    if (rgbaW > 0 && rgbaH > 0) {
      const cropped = cropRgbaBox(frame.rgba, rgbaW, rgbaH, box2d);
      const outDims = computeScaledDimensions(
        cropped.width,
        cropped.height,
        options?.maxWidth,
        options?.maxHeight,
      );
      const resized = downsampleRgbaNearest(
        cropped.rgba,
        cropped.width,
        cropped.height,
        outDims.width,
        outDims.height,
      );
      return encodeRgbaToWebpOrJpeg(
        resized.rgba,
        resized.width,
        resized.height,
        options?.maxBytes,
      );
    }
  }

  // Headless fallback when large RGBA was stripped and createImageBitmap is unavailable (e.g. Node Vitest)
  const cropRect = computePixelCropRect(Math.max(1, frame.width), Math.max(1, frame.height), box2d);
  const outDims = computeScaledDimensions(
    cropRect.sw,
    cropRect.sh,
    options?.maxWidth,
    options?.maxHeight,
  );
  const synthetic = buildSyntheticWebpPayload(outDims.width, outDims.height, frame.encodedBytes);
  return {
    bytes:
      options?.maxBytes && synthetic.byteLength > options.maxBytes
        ? synthetic.slice(0, Math.max(20, options.maxBytes))
        : synthetic,
    mimeType: 'image/webp',
    width: outDims.width,
    height: outDims.height,
  };
}

function remapSubCropBoxToFullFrame(
  outerBox: ScreenCaptureBox2d,
  innerBox: ScreenCaptureBox2d,
  stageBox: ScreenCaptureBox2d,
): ScreenCaptureBox2d {
  const outerH = Math.max(1, outerBox[2] - outerBox[0]);
  const outerW = Math.max(1, outerBox[3] - outerBox[1]);
  const mappedY0 = Math.round(outerBox[0] + (innerBox[0] / 1000) * outerH);
  const mappedX0 = Math.round(outerBox[1] + (innerBox[1] / 1000) * outerW);
  const mappedY1 = Math.round(outerBox[0] + (innerBox[2] / 1000) * outerH);
  const mappedX1 = Math.round(outerBox[1] + (innerBox[3] / 1000) * outerW);

  const y0 = Math.max(stageBox[0], Math.min(stageBox[2] - 1, mappedY0));
  const x0 = Math.max(stageBox[1], Math.min(stageBox[3] - 1, mappedX0));
  const y1 = Math.max(y0 + 1, Math.min(stageBox[2], mappedY1));
  const x1 = Math.max(x0 + 1, Math.min(stageBox[3], mappedX1));
  return [y0, x0, y1, x1];
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

function computePriority(origin: TicketOrigin): number {
  switch (origin) {
    case 'manual':
      return 100;
    case 'pre_erasure':
      return 90;
    case 'speech_cue':
      return 60;
    case 'unfolding_upgrade':
      return 40;
    case 'silent_visual':
      return 20;
  }
}

function createDefaultScreenCaptureStorage(): SmartCaptureAssetStore {
  return {
    putScreenCaptureAsset: (meta, bytes) => {
      const fn = (lectureVisualStorage as Partial<SmartCaptureAssetStore>).putScreenCaptureAsset;
      return typeof fn === 'function' ? fn(meta, bytes) : Promise.resolve();
    },
    deleteScreenCaptureAssets: (assetIds) => {
      const fn = (lectureVisualStorage as Partial<SmartCaptureAssetStore>).deleteScreenCaptureAssets;
      return typeof fn === 'function' ? fn(assetIds) : Promise.resolve();
    },
    requestPersistentCaptureStorage: () => {
      const fn = (lectureVisualStorage as Partial<SmartCaptureAssetStore>)
        .requestPersistentCaptureStorage;
      return typeof fn === 'function' ? fn() : Promise.resolve(false);
    },
  };
}

// ---------------------------------------------------------------------------
// SmartCaptureOrchestrator
// ---------------------------------------------------------------------------

export class SmartCaptureOrchestrator {
  private readonly store: SmartCaptureNotebookStorePort;
  private readonly onBlockDeltas: (
    lectureId: string,
    revision: number,
    mutations: BlockDelta[],
  ) => void;
  private readonly groundVisual: SmartCaptureOrchestratorOptions['groundVisual'];
  private readonly storage: SmartCaptureAssetStore;
  private readonly encodeRegion: SmartCaptureRegionEncoder;
  private readonly decodeExternalFrameImpl: ExternalFrameDecoder;
  private readonly enableExternalClockTimer: boolean;
  private readonly clock: () => number;
  private readonly getAudioElapsedMs?: () => number;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly ringBuffer: VisualRingBuffer;
  readonly tileTracker: VisualTileTracker;
  private readonly samplerFactory: (
    options: BrowserVideoFrameSamplerOptions,
  ) => BrowserVideoFrameSamplerLike;
  private readonly onStatusChange?: (status: SmartCaptureStatusSnapshot) => void;
  private readonly onDiagnosticEvent?: (event: SmartCaptureDiagnosticEvent) => void;
  private readonly manualFrameGrabTimeoutMs: number;
  private readonly manualVisionTimeoutMs: number;
  private readonly triageVisionTimeoutMs: number;
  private readonly autoVisionTimeoutMs: number;
  private readonly storageWriteTimeoutMs: number;

  private sessionGeneration = 0;
  private sessionWallOriginMs = 0;
  private baseAudioOffsetMs = 0;
  private sessionController: AbortController | null = null;
  private activeLectureId: string | null = null;
  private sampler: BrowserVideoFrameSamplerLike | null = null;
  private externalClockTimer: ReturnType<typeof setInterval> | null = null;
  private displaySurface: SmartCaptureDisplaySurface = 'unknown';
  private isMeetingTabTrack = false;
  private extensionPresenting: boolean | null = null;
  private extensionProvider: MeetExtensionProvider | null = null;
  private extensionAdPlaying = false;
  private extensionStageSource: MeetStageSource | null = null;
  private extensionVideoOrCallKey: string | null = null;
  private activeVisualSource: 'display_media' | 'isolated_stage' = 'display_media';
  private lastExternalActivityWallMs = 0;
  private sameTabState: SameTabArbitrationState = 'unknown';
  private hardTabMismatch = false;
  private consecutiveCorrMismatches = 0;
  private readonly recentDisplayGrays: RecentDisplayGrayEntry[] = [];
  private externalCaptureEpoch = 0;
  private externalDecodeInFlight = false;
  private pendingExternalFrame: ExternalEncodedStageFrame | null = null;
  private externalDecodePromise: Promise<void> | null = null;
  private paused = false;
  private disposed = false;

  private readonly pendingQueue: CaptureTicket[] = [];
  private activeTicket: CaptureTicket | null = null;
  private drainPromise: Promise<void> | null = null;
  private ticketSeq = 0;
  private entitySeq = 0;
  private revSeq = 0;
  private assetSeq = 0;
  private blockSeq = 0;

  private readonly activeEntities = new Map<string, TrackedEntity>();
  private readonly dismissedEntities = new Set<string>();
  private readonly dismissedHashes: DismissedHashEntry[] = [];
  private readonly meetCaptions: MeetCaptionTimestampEntry[] = [];

  private tokens = TOKEN_BUCKET_BURST;
  private lastTokenRefillAtMs = 0;
  private readonly hourlyAutoCommitTimestamps: number[] = [];

  private consecutiveVisionErrors = 0;
  private circuitOpenUntilMs = 0;

  private capturedCount = 0;
  private lastCapturedAtMs: number | null = null;
  private statusSnapshot: SmartCaptureStatusSnapshot = { ...DEFAULT_SMART_CAPTURE_STATUS };
  private readonly statusListeners = new Set<(status: SmartCaptureStatusSnapshot) => void>();

  private lastSettledStartMs: number | null = null;
  private lastFrameWasSettled = false;

  constructor(options: SmartCaptureOrchestratorOptions) {
    this.store = options.store;
    this.onBlockDeltas = options.onBlockDeltas;
    this.groundVisual = options.groundVisual;
    this.storage = options.storage ?? createDefaultScreenCaptureStorage();
    this.encodeRegion = options.encodeRegion ?? defaultEncodeRegion;
    this.decodeExternalFrameImpl = options.decodeExternalFrame ?? decodeEncodedBytesToRgba;
    this.enableExternalClockTimer = options.enableExternalClockTimer ?? false;
    this.clock = options.clock ?? (() => Date.now());
    this.getAudioElapsedMs = options.getAudioElapsedMs;
    this.sleepImpl = options.sleep ?? createAbortableSleep;
    const timelineClock = () => this.nowTimelineMs();
    this.ringBuffer = options.ringBuffer ?? new VisualRingBuffer({ clock: timelineClock });
    this.tileTracker = options.tileTracker ?? new VisualTileTracker({ clock: timelineClock });
    this.samplerFactory =
      options.samplerFactory ?? ((opts) => new BrowserVideoFrameSampler(opts));
    this.onStatusChange = options.onStatusChange;
    this.onDiagnosticEvent = options.onDiagnosticEvent;
    this.manualFrameGrabTimeoutMs = Math.max(20, options.manualFrameGrabTimeoutMs ?? 1_500);
    this.manualVisionTimeoutMs = Math.max(20, options.manualVisionTimeoutMs ?? 6_000);
    this.triageVisionTimeoutMs = Math.max(20, options.triageVisionTimeoutMs ?? 8_000);
    this.autoVisionTimeoutMs = Math.max(20, options.autoVisionTimeoutMs ?? 15_000);
    this.storageWriteTimeoutMs = Math.max(20, options.storageWriteTimeoutMs ?? 5_000);
    this.lastTokenRefillAtMs = this.clock();
  }

  private runWithDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error('capture_operation_timeout');
          err.name = 'TimeoutError';
          reject(err);
        }, timeoutMs);
      }),
    ]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
      }
    });
  }

  private nowTimelineMs(): number {
    if (this.getAudioElapsedMs) {
      const elapsed = this.getAudioElapsedMs();
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        return Math.round(elapsed);
      }
    }
    const rawNow = this.clock();
    if (this.sessionWallOriginMs >= 1e11 && rawNow >= 1e11) {
      return Math.max(0, Math.round(this.baseAudioOffsetMs + (rawNow - this.sessionWallOriginMs)));
    }
    return Math.max(0, Math.round(rawNow));
  }

  private normalizeTimelineMs(rawMs?: number): number {
    if (rawMs === undefined || !Number.isFinite(rawMs)) {
      return this.nowTimelineMs();
    }
    if (this.sessionWallOriginMs >= 1e11 && rawMs >= 1e11) {
      if (this.getAudioElapsedMs) {
        const deltaFromNow = rawMs - this.clock();
        return Math.max(0, Math.round(this.nowTimelineMs() + deltaFromNow));
      }
      return Math.max(0, Math.round(this.baseAudioOffsetMs + (rawMs - this.sessionWallOriginMs)));
    }
    return Math.max(0, Math.round(rawMs));
  }

  private readCaptureHandleOrigin(track: MediaStreamTrack | null | undefined): string {
    if (!track) return '';
    const withHandle = track as MediaStreamTrack & {
      getCaptureHandle?: () => { origin?: unknown } | null;
    };
    if (typeof withHandle.getCaptureHandle !== 'function') return '';
    try {
      const handle = withHandle.getCaptureHandle();
      return typeof handle?.origin === 'string' ? handle.origin.trim() : '';
    } catch {
      return '';
    }
  }

  private classifyTrackState(
    surface: SmartCaptureDisplaySurface,
    label: string,
    track: MediaStreamTrack | null | undefined,
    explicitIsMeetingTab?: boolean,
  ): void {
    const trimmedLabel = label.trim();
    const handleOrigin = this.readCaptureHandleOrigin(track);
    this.consecutiveCorrMismatches = 0;

    if (!track) {
      this.hardTabMismatch = false;
      if (typeof explicitIsMeetingTab === 'boolean') {
        this.isMeetingTabTrack = explicitIsMeetingTab;
        this.sameTabState = explicitIsMeetingTab ? 'verified' : 'mismatch';
      } else {
        this.isMeetingTabTrack = surface === 'browser' && MEETING_TAB_LABEL_RE.test(trimmedLabel);
        this.sameTabState = this.isMeetingTabTrack ? 'verified' : 'unknown';
      }
      return;
    }

    if (surface !== 'browser' && surface !== 'unknown') {
      this.hardTabMismatch = true;
      this.sameTabState = 'mismatch';
      this.isMeetingTabTrack = false;
      return;
    }

    if (handleOrigin.length > 0) {
      if (MEETING_CAPTURE_HANDLE_ORIGIN_RE.test(handleOrigin)) {
        this.hardTabMismatch = false;
        this.sameTabState = 'verified';
        this.isMeetingTabTrack = true;
      } else {
        this.hardTabMismatch = true;
        this.sameTabState = 'mismatch';
        this.isMeetingTabTrack = false;
      }
      return;
    }

    if (explicitIsMeetingTab === true) {
      this.hardTabMismatch = false;
      this.sameTabState = 'verified';
      this.isMeetingTabTrack = true;
      return;
    }
    if (explicitIsMeetingTab === false) {
      this.hardTabMismatch = true;
      this.sameTabState = 'mismatch';
      this.isMeetingTabTrack = false;
      return;
    }

    if (trimmedLabel.length > 0 && MEETING_TAB_LABEL_RE.test(trimmedLabel)) {
      this.hardTabMismatch = false;
      this.sameTabState = 'verified';
      this.isMeetingTabTrack = true;
      return;
    }

    if (trimmedLabel.length > 0 && !OPAQUE_CHROME_TAB_LABEL_RE.test(trimmedLabel)) {
      this.hardTabMismatch = true;
      this.sameTabState = 'mismatch';
      this.isMeetingTabTrack = false;
      return;
    }

    this.hardTabMismatch = false;
    this.sameTabState = 'unknown';
    this.isMeetingTabTrack = false;
  }

  private recordRecentDisplayGray(
    gray: GrayFrame,
    capturedAtMs: number,
    wallCapturedAtMs: number,
    nonChatterMad: number,
  ): void {
    this.recentDisplayGrays.push({
      gray,
      capturedAtMs,
      wallCapturedAtMs,
      nonChatterMad,
    });
    while (this.recentDisplayGrays.length > RECENT_DISPLAY_GRAYS_MAX) {
      this.recentDisplayGrays.shift();
    }
  }

  private revertToDisplayMediaIfIsolated(): void {
    if (this.activeVisualSource === 'isolated_stage') {
      this.activeVisualSource = 'display_media';
      this.tileTracker.reset();
    }
  }

  private isIsolatedStageActive(nowWallMs: number = this.clock()): boolean {
    if (this.activeVisualSource !== 'isolated_stage') return false;
    if (
      this.extensionAdPlaying ||
      this.extensionPresenting === false ||
      this.extensionStageSource === 'none'
    ) {
      return false;
    }
    if (
      this.lastExternalActivityWallMs > 0 &&
      nowWallMs - this.lastExternalActivityWallMs > EXTERNAL_STAGE_STALE_MS
    ) {
      return false;
    }
    return true;
  }

  private evaluateSameTabCorrelation(params: {
    extCoreDHash: string | null;
    stageRectNorm: NormalizedStageRect | null;
    stageRectReliable: boolean;
    extWallCapturedAtMs: number;
    extLowMotion: boolean;
  }): SameTabArbitrationState {
    if (this.sampler === null) return 'verified';
    if (this.hardTabMismatch) return 'mismatch';
    if (!params.extCoreDHash || !params.stageRectNorm) {
      return this.sameTabState;
    }

    const aligned = this.recentDisplayGrays.filter(
      (entry) => Math.abs(entry.wallCapturedAtMs - params.extWallCapturedAtMs) <= SAME_TAB_WALL_ALIGN_MAX_MS,
    );
    if (aligned.length === 0) {
      // Static-slide / paused-video repaint-gap fallback: when display_media emits no new frames
      // for > 750ms, allow settled-only positive promotion (<= 14 Hamming) without mismatch strikes.
      if (
        this.sameTabState !== 'mismatch' &&
        params.extLowMotion &&
        this.recentDisplayGrays.length > 0
      ) {
        const latest = this.recentDisplayGrays[this.recentDisplayGrays.length - 1]!;
        if (latest.nonChatterMad < SAME_TAB_LOW_MOTION_MAD_LIMIT || this.lastFrameWasSettled) {
          const sub = computeSubRectDHash64(latest.gray, params.stageRectNorm, true);
          if (sub.valid && sub.lumaStdDev >= SAME_TAB_MIN_LUMA_STDDEV) {
            const dist = hammingDistance64(sub.dHash, params.extCoreDHash);
            if (dist <= SAME_TAB_CORE_DHASH_MAX_DIST) {
              this.sameTabState = 'verified';
              this.isMeetingTabTrack = true;
              this.consecutiveCorrMismatches = 0;
              this.publishStatus();
              return 'verified';
            }
          }
        }
      }
      return this.sameTabState;
    }

    let minDist = Number.POSITIVE_INFINITY;
    let evaluatedNonFlat = 0;
    let hasLowMotionDisplay = false;

    for (const entry of aligned) {
      const sub = computeSubRectDHash64(entry.gray, params.stageRectNorm, true);
      if (!sub.valid || sub.lumaStdDev < SAME_TAB_MIN_LUMA_STDDEV) continue;
      evaluatedNonFlat += 1;
      if (entry.nonChatterMad < SAME_TAB_LOW_MOTION_MAD_LIMIT) {
        hasLowMotionDisplay = true;
      }
      const dist = hammingDistance64(sub.dHash, params.extCoreDHash);
      if (dist < minDist) {
        minDist = dist;
      }
    }

    if (evaluatedNonFlat === 0) {
      return this.sameTabState;
    }

    if (minDist <= SAME_TAB_CORE_DHASH_MAX_DIST) {
      this.sameTabState = 'verified';
      this.isMeetingTabTrack = true;
      this.consecutiveCorrMismatches = 0;
      this.publishStatus();
      return 'verified';
    }

    if (params.stageRectReliable && params.extLowMotion && hasLowMotionDisplay) {
      this.consecutiveCorrMismatches += 1;
      const threshold =
        this.sameTabState === 'verified'
          ? SAME_TAB_VERIFIED_MISMATCH_STRIKES
          : SAME_TAB_UNKNOWN_MISMATCH_STRIKES;
      if (this.consecutiveCorrMismatches >= threshold) {
        this.sameTabState = 'mismatch';
        this.isMeetingTabTrack = false;
        this.revertToDisplayMediaIfIsolated();
        this.publishStatus();
      }
    }

    return this.sameTabState;
  }

  // -------------------------------------------------------------------------
  // Public Lifecycle & Status API
  // -------------------------------------------------------------------------

  private handleObservedDisplaySurface(nextSurface: SmartCaptureDisplaySurface): void {
    if (nextSurface === 'unknown' || nextSurface === this.displaySurface) return;
    this.displaySurface = nextSurface;
    if (nextSurface !== 'browser') {
      this.hardTabMismatch = true;
      this.sameTabState = 'mismatch';
      this.isMeetingTabTrack = false;
      this.revertToDisplayMediaIfIsolated();
    }
    this.publishStatus();
  }

  private handleSamplerFrame(gen: number, frame: SampledVideoFrame): void {
    if (this.sessionGeneration !== gen || this.disposed) return;
    this.handleObservedDisplaySurface(frame.displaySurface);
    const wallNow = this.clock();
    if (this.activeVisualSource === 'isolated_stage' && !this.isIsolatedStageActive(wallNow)) {
      this.revertToDisplayMediaIfIsolated();
    }
    if (
      this.activeVisualSource === 'isolated_stage' ||
      (this.extensionAdPlaying && this.isMeetingTabTrack)
    ) {
      const analysisWidth = frame.sensorWidth ?? frame.width;
      const analysisHeight = frame.sensorHeight ?? frame.height;
      const gray = rgbaToGray320x180(frame.rgba, analysisWidth, analysisHeight);
      const prevGray = this.recentDisplayGrays[this.recentDisplayGrays.length - 1]?.gray;
      const quickMad = prevGray ? computeRoiMad(prevGray, gray) : 0;
      this.recordRecentDisplayGray(
        gray,
        this.normalizeTimelineMs(frame.capturedAtMs),
        wallNow,
        quickMad,
      );
      return;
    }
    this.ingestVideoFrame({
      capturedAtMs: frame.capturedAtMs,
      width: frame.width,
      height: frame.height,
      rgba: frame.rgba,
      sensorWidth: frame.sensorWidth,
      sensorHeight: frame.sensorHeight,
      encodedBytes: frame.encodedBytes,
      mimeType: frame.mimeType,
      sourceKind: 'display_media',
      displaySurface: frame.displaySurface,
    });
  }

  private handleSamplerClockTick(gen: number, ev: VideoClockTickEvent): void {
    if (this.sessionGeneration !== gen || this.disposed) return;
    this.handleObservedDisplaySurface(ev.displaySurface);
    this.tick(ev.nowMs, { trackLive: ev.trackLive, trackMuted: ev.trackMuted });
  }

  private resetSessionCountersAndCaches(): void {
    this.pendingExternalFrame = null;
    this.recentDisplayGrays.length = 0;
    this.activeVisualSource = 'display_media';
    this.lastExternalActivityWallMs = 0;
    this.sessionWallOriginMs = this.clock();
    this.paused = false;
    this.tokens = TOKEN_BUCKET_BURST;
    this.lastTokenRefillAtMs = this.clock();
    this.hourlyAutoCommitTimestamps.length = 0;
    this.consecutiveVisionErrors = 0;
    this.circuitOpenUntilMs = 0;
    this.capturedCount = 0;
    this.lastCapturedAtMs = null;
    this.lastSettledStartMs = null;
    this.lastFrameWasSettled = false;
    this.dismissedEntities.clear();
    this.dismissedHashes.length = 0;
    this.meetCaptions.length = 0;
    this.activeEntities.clear();
    this.ringBuffer.clear();
    this.tileTracker.reset();
    this.tileTracker.setTrackState(true, false);
  }

  startSession(input: StartSmartCaptureSessionInput): void {
    if (this.disposed) return;
    this.teardownCurrentSession();

    this.sessionGeneration += 1;
    const gen = this.sessionGeneration;
    this.externalCaptureEpoch += 1;
    this.baseAudioOffsetMs = Math.max(0, Math.round(input.baseAudioOffsetMs ?? 0));
    this.sessionController = new AbortController();
    this.activeLectureId = input.lectureId;
    this.resetSessionCountersAndCaches();

    const normalizedSurface = normalizeDisplaySurface(input.displaySurface);
    this.displaySurface =
      normalizedSurface === 'unknown' && input.track
        ? readDisplaySurfaceFromTrack(input.track)
        : normalizedSurface;
    const label = input.trackLabel ?? input.track?.label ?? '';
    this.classifyTrackState(this.displaySurface, label, input.track, input.isMeetingTabTrack);

    void this.storage.requestPersistentCaptureStorage?.().catch(() => undefined);

    if (input.track) {
      const sampler = this.samplerFactory({
        track: input.track,
        lectureId: input.lectureId,
        ringBuffer: this.ringBuffer,
        clock: () => this.nowTimelineMs(),
        onFrame: (frame: SampledVideoFrame) => this.handleSamplerFrame(gen, frame),
        onClockTick: (ev: VideoClockTickEvent) => this.handleSamplerClockTick(gen, ev),
        onSurfaceSwitch: (ev: SurfaceSwitchEvent) => {
          if (this.sessionGeneration !== gen || this.disposed) return;
          this.handleSurfaceSwitchEvent(ev);
        },
        onTrackEnded: () => {
          if (this.sessionGeneration !== gen || this.disposed) return;
          this.tileTracker.setTrackState(false, true);
          this.stopSession(input.lectureId);
        },
      });
      this.sampler = sampler;
      sampler.start();
    } else if (this.enableExternalClockTimer) {
      this.externalClockTimer = setInterval(() => {
        if (this.sessionGeneration !== gen || this.disposed) return;
        this.tick(this.nowTimelineMs());
      }, DEFAULT_STATIC_TICK_MS);
      (this.externalClockTimer as { unref?: () => void }).unref?.();
    }

    this.publishStatus();
  }

  stopSession(lectureId?: string): void {
    if (lectureId && this.activeLectureId && this.activeLectureId !== lectureId) {
      return;
    }
    this.teardownCurrentSession();
    this.publishStatus();
  }

  handleLectureDeleted(lectureId: string): void {
    if (this.activeLectureId === lectureId) {
      this.stopSession(lectureId);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.teardownCurrentSession();
    this.statusListeners.clear();
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.publishStatus();
  }

  setDisplaySurface(surface: SmartCaptureDisplaySurface, trackLabel?: string): void {
    const normalized = normalizeDisplaySurface(surface);
    this.displaySurface = normalized;
    if (trackLabel !== undefined) {
      this.classifyTrackState(
        normalized,
        trackLabel,
        this.sampler ? ({ label: trackLabel } as MediaStreamTrack) : null,
      );
      if (this.hardTabMismatch) {
        this.revertToDisplayMediaIfIsolated();
      }
    } else if (normalized !== 'browser' && normalized !== 'unknown' && this.sampler !== null) {
      this.hardTabMismatch = true;
      this.sameTabState = 'mismatch';
      this.isMeetingTabTrack = false;
      this.revertToDisplayMediaIfIsolated();
    }
    this.publishStatus();
  }

  /**
   * PR #3 Chrome Extension seam:
   * Only suppresses automatic captures when `presenting === false` AND the active
   * captured tab IS the meeting tab (`isMeetingTabTrack === true`).
   */
  setExtensionPresenting(presenting: boolean | null, isMeetingTabCaptured?: boolean): void {
    this.extensionPresenting = presenting;
    if (typeof isMeetingTabCaptured === 'boolean') {
      this.isMeetingTabTrack = isMeetingTabCaptured;
      this.sameTabState = isMeetingTabCaptured ? 'verified' : 'mismatch';
    }
    if (presenting === false && (this.sampler === null || this.isMeetingTabTrack)) {
      this.revertToDisplayMediaIfIsolated();
    }
    this.publishStatus();
  }

  handleExtensionCallStatus(status: ParsedMeetCallStatus): void {
    if (this.disposed) return;

    const nextKey = status.videoId ?? status.callCode ?? null;
    const transitioned =
      (this.extensionProvider !== null && this.extensionProvider !== status.provider) ||
      (this.extensionVideoOrCallKey !== null &&
        nextKey !== null &&
        this.extensionVideoOrCallKey !== nextKey) ||
      (this.extensionPresenting === false && status.presenting === true);

    if (transitioned && !this.hardTabMismatch && this.sameTabState === 'mismatch') {
      this.sameTabState = 'unknown';
      this.consecutiveCorrMismatches = 0;
    }

    this.extensionProvider = status.provider;
    this.extensionVideoOrCallKey = nextKey;

    if (!status.inCall) {
      this.extensionAdPlaying = false;
      this.extensionPresenting = null;
      this.extensionStageSource = 'none';
      this.revertToDisplayMediaIfIsolated();
      this.publishStatus();
      return;
    }

    const wasAd = this.extensionAdPlaying;
    this.extensionAdPlaying = status.adPlaying === true;
    if (!wasAd && this.extensionAdPlaying) {
      this.externalCaptureEpoch += 1;
      this.pendingExternalFrame = null;
    }

    if (typeof status.presenting === 'boolean') {
      this.extensionPresenting = status.presenting;
    } else if (this.extensionAdPlaying) {
      this.extensionPresenting = false;
    }

    if (status.stageSource !== undefined) {
      this.extensionStageSource = status.stageSource;
    } else if (this.extensionAdPlaying) {
      this.extensionStageSource = 'none';
    }

    if (
      this.extensionAdPlaying ||
      this.extensionPresenting === false ||
      this.extensionStageSource === 'none'
    ) {
      this.revertToDisplayMediaIfIsolated();
    }

    this.publishStatus();
  }

  handleExtensionStageHeartbeat(heartbeat: ParsedMeetStageHeartbeat): void {
    if (!this.activeLectureId || this.disposed) return;

    const wasMeetingTab = this.isMeetingTabTrack;
    const corr = this.evaluateSameTabCorrelation({
      extCoreDHash: heartbeat.probeCoreDHash,
      stageRectNorm: heartbeat.stageRectNorm,
      stageRectReliable: heartbeat.stageRectReliable,
      extWallCapturedAtMs: heartbeat.capturedAtMs,
      extLowMotion: heartbeat.probeLowMotion || heartbeat.nonChatterMad < SAME_TAB_LOW_MOTION_MAD_LIMIT,
    });

    if (this.sampler !== null && (this.hardTabMismatch || corr === 'mismatch')) {
      return;
    }

    this.extensionProvider = heartbeat.provider;
    if (heartbeat.videoId) {
      this.extensionVideoOrCallKey = heartbeat.videoId;
    }
    const wasAd = this.extensionAdPlaying;
    this.extensionAdPlaying = heartbeat.adPlaying;
    this.extensionPresenting = heartbeat.presenting;
    this.extensionStageSource = heartbeat.stageSource;

    if (!wasAd && heartbeat.adPlaying) {
      this.externalCaptureEpoch += 1;
      this.pendingExternalFrame = null;
    }

    // Evict pre-verification pre-roll ad frames already ingested by display_media before
    // the first heartbeat verified same-tab (or when transitioning into adPlaying).
    if (
      heartbeat.adPlaying &&
      (this.sampler === null || this.isMeetingTabTrack) &&
      (!wasAd || !wasMeetingTab)
    ) {
      this.tileTracker.reset();
      const purgeNow = Math.max(
        this.nowTimelineMs(),
        this.normalizeTimelineMs(heartbeat.capturedAtMs),
      );
      this.purgeRecentFrames(4_000, purgeNow);
    }

    if (heartbeat.stageSource === 'none' || heartbeat.adPlaying || !heartbeat.presenting) {
      this.revertToDisplayMediaIfIsolated();
    } else if (this.sampler === null || corr === 'verified') {
      this.lastExternalActivityWallMs = this.clock();
      if (this.sampler === null) {
        this.tick(this.nowTimelineMs());
      }
    }

    this.publishStatus();
  }

  handleExtensionStagePurge(purge: ParsedMeetStagePurge): string[] {
    if (!this.activeLectureId || this.disposed) return [];

    // Run correlation first so pre-roll YouTube ad_started purges on opaque
    // web-contents-media-stream:// tabs can verify same-tab via probeCoreDHash!
    if (purge.probeCoreDHash && purge.stageRectNorm) {
      this.evaluateSameTabCorrelation({
        extCoreDHash: purge.probeCoreDHash,
        stageRectNorm: purge.stageRectNorm,
        stageRectReliable: purge.stageRectReliable,
        extWallCapturedAtMs: purge.capturedAtMs,
        extLowMotion: purge.probeLowMotion,
      });
    }

    // Scoped purge: NEVER purge a separate PDF/IDE browser tab or window!
    if (
      this.hardTabMismatch ||
      (this.sampler !== null &&
        !this.isMeetingTabTrack &&
        this.activeVisualSource !== 'isolated_stage')
    ) {
      return [];
    }

    this.externalCaptureEpoch += 1;
    this.pendingExternalFrame = null;
    this.extensionProvider = purge.provider;

    if (purge.reason === 'ad_started') {
      this.extensionAdPlaying = true;
      this.extensionPresenting = false;
      this.extensionStageSource = 'none';
    } else if (purge.reason === 'presentation_ended') {
      this.extensionPresenting = false;
      this.extensionStageSource = 'none';
    } else {
      this.extensionStageSource = 'none';
    }

    this.activeVisualSource = 'display_media';
    this.tileTracker.reset();
    const purgeNow = Math.max(this.nowTimelineMs(), this.normalizeTimelineMs(purge.capturedAtMs));
    const purged = this.purgeRecentFrames(purge.windowMs, purgeNow);
    this.publishStatus();
    return purged;
  }

  /**
   * Chrome Extension encoded stage frame seam:
   * Checks duplicate-source arbitration FIRST (0ms decode cost when dropped), then runs
   * a keep-latest single-flight async decode guarded by monotonic `externalCaptureEpoch`.
   */
  ingestExternalEncodedStageFrame(frame: ExternalEncodedStageFrame | ParsedMeetStageFrame): void {
    if (!this.activeLectureId || this.disposed) return;
    if (this.extensionAdPlaying && (this.sampler === null || this.isMeetingTabTrack)) return;

    const corr = this.evaluateSameTabCorrelation({
      extCoreDHash: frame.coreDHash ?? null,
      stageRectNorm: frame.stageRectNorm ?? null,
      stageRectReliable: frame.stageRectReliable ?? false,
      extWallCapturedAtMs: frame.capturedAtMs ?? this.clock(),
      extLowMotion:
        frame.isSettled === true ||
        (typeof frame.nonChatterMad === 'number' &&
          frame.nonChatterMad < SAME_TAB_LOW_MOTION_MAD_LIMIT),
    });

    if (this.sampler !== null && corr !== 'verified') {
      return;
    }

    if (frame.provider) {
      this.extensionProvider = frame.provider;
    }
    if (frame.videoId) {
      this.extensionVideoOrCallKey = frame.videoId;
    }
    this.extensionStageSource = frame.stageSource ?? 'video';
    this.extensionPresenting = true;
    this.lastExternalActivityWallMs = this.clock();

    if (this.activeVisualSource !== 'isolated_stage') {
      this.activeVisualSource = 'isolated_stage';
      this.tileTracker.reset();
    }
    this.publishStatus();

    if (this.externalDecodeInFlight) {
      // Keep-latest single-flight slot: drop older pending frame, preserve newest (e.g. pause settle).
      this.pendingExternalFrame = frame;
      return;
    }

    this.kickExternalFrameDecode(frame);
  }

  private kickExternalFrameDecode(initialFrame: ExternalEncodedStageFrame): void {
    this.externalDecodeInFlight = true;
    let run: Promise<void> | null = null;
    run = (async () => {
      let current: ExternalEncodedStageFrame | null = initialFrame;
      try {
        while (current !== null && !this.disposed) {
          const decodeEpoch = this.externalCaptureEpoch;
          const decodeGen = this.sessionGeneration;
          const lectureId = this.activeLectureId;
          const decoded = await this.decodeExternalFrameImpl(
            current.encodedBytes,
            current.mimeType,
            SENSOR_WIDTH,
            SENSOR_HEIGHT,
          ).catch(() => null);

          const stale =
            this.disposed ||
            this.sessionGeneration !== decodeGen ||
            this.externalCaptureEpoch !== decodeEpoch ||
            this.activeLectureId !== lectureId ||
            (this.extensionAdPlaying && (this.sampler === null || this.isMeetingTabTrack)) ||
            (this.sampler !== null && this.sameTabState !== 'verified');

          if (!stale && decoded) {
            this.lastExternalActivityWallMs = this.clock();
            this.ingestVideoFrame({
              frameId: current.frameId ?? undefined,
              capturedAtMs: current.capturedAtMs,
              width: current.width,
              height: current.height,
              rgba: decoded.rgba,
              sensorWidth: decoded.width,
              sensorHeight: decoded.height,
              encodedBytes: current.encodedBytes,
              mimeType: current.mimeType,
              sourceKind: 'isolated_stage',
              displaySurface: this.displaySurface,
            });
          } else if (!stale && !decoded && this.pendingExternalFrame === null) {
            this.revertToDisplayMediaIfIsolated();
          }

          current = this.pendingExternalFrame;
          this.pendingExternalFrame = null;
        }
      } finally {
        this.externalDecodeInFlight = false;
        if (this.externalDecodePromise === run) {
          this.externalDecodePromise = null;
        }
        if (this.pendingExternalFrame && !this.disposed && this.activeLectureId) {
          const next = this.pendingExternalFrame;
          this.pendingExternalFrame = null;
          this.kickExternalFrameDecode(next);
        }
      }
    })();
    this.externalDecodePromise = run;
  }

  getExternalSourceState(): ExternalStageArbitrationSnapshot {
    return {
      activeVisualSource: this.activeVisualSource,
      sameTabState: this.sameTabState,
      hardTabMismatch: this.hardTabMismatch,
      isMeetingTabTrack: this.isMeetingTabTrack,
      extensionProvider: this.extensionProvider,
      extensionAdPlaying: this.extensionAdPlaying,
      extensionPresenting: this.extensionPresenting,
      extensionStageSource: this.extensionStageSource,
      externalCaptureEpoch: this.externalCaptureEpoch,
    };
  }

  /**
   * PR #3 Chrome Extension seam:
   * Ingests an isolated presentation `<video>` stage frame (`sourceKind: 'isolated_stage'`).
   */
  ingestExternalStageFrame(frame: ExternalStageFrame): void {
    if (!this.activeLectureId || this.disposed) return;
    if (this.sampler !== null && (this.hardTabMismatch || this.sameTabState === 'mismatch')) {
      return;
    }
    this.ingestVideoFrame({
      capturedAtMs: frame.capturedAtMs,
      width: frame.width,
      height: frame.height,
      rgba: frame.rgba,
      sensorWidth: frame.sensorWidth,
      sensorHeight: frame.sensorHeight,
      encodedBytes: frame.encodedBytes,
      mimeType: frame.mimeType,
      sourceKind: 'isolated_stage',
      displaySurface: this.displaySurface,
    });
  }

  getStatus(): SmartCaptureStatusSnapshot {
    return this.statusSnapshot;
  }

  subscribeStatus(listener: (status: SmartCaptureStatusSnapshot) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getMetrics(): SmartCaptureOrchestratorMetrics {
    const now = this.clock();
    this.pruneHourlyTimestamps(now);
    return {
      sessionGeneration: this.sessionGeneration,
      activeLectureId: this.activeLectureId,
      queueLength: this.pendingQueue.length,
      inFlight: this.activeTicket !== null,
      activeEntityCount: this.activeEntities.size,
      capturedCount: this.capturedCount,
      hourlyAutomaticCount: this.hourlyAutoCommitTimestamps.length,
      consecutiveVisionErrors: this.consecutiveVisionErrors,
      circuitOpen: now < this.circuitOpenUntilMs,
      ring: this.ringBuffer.getMetrics(),
      sampler: this.sampler ? this.sampler.getMetrics() : null,
    };
  }

  isAutomaticCaptureAllowed(nowMs: number = this.clock()): boolean {
    if (!this.activeLectureId || this.disposed) return false;
    if (this.displaySurface === 'monitor') return false;
    if (this.paused) return false;
    if (nowMs < this.circuitOpenUntilMs) return false;
    if (this.extensionAdPlaying && (this.sampler === null || this.isMeetingTabTrack)) return false;
    if (this.extensionPresenting === false && this.isMeetingTabTrack) return false;
    return true;
  }

  // -------------------------------------------------------------------------
  // Manual Snap, Undo/Dismiss & Privacy Purge
  // -------------------------------------------------------------------------

  /**
   * Executes ONE explicit manual capture (`Snap Now`).
   * Works even on `displaySurface === 'monitor'` or while paused, and NEVER
   * re-enables automatic Stage 1A/1B capture!
   */
  async triggerManualCapture(lectureId?: string): Promise<boolean> {
    if (this.disposed || !this.activeLectureId) {
      return false;
    }
    if (lectureId && lectureId !== this.activeLectureId) {
      return false;
    }
    let latestFrame = this.ringBuffer.getLatestFrame();
    const samplerMetrics = this.sampler?.getMetrics();
    const shouldGrabOnDemand =
      Boolean(this.sampler?.captureFrameNow) &&
      (latestFrame === null ||
        (this.activeVisualSource !== 'isolated_stage' &&
          samplerMetrics?.mode === 'track_processor' &&
          samplerMetrics.videoFramesReceived === 0));
    if (shouldGrabOnDemand && this.sampler?.captureFrameNow) {
      const gen = this.sessionGeneration;
      let snapped: SampledVideoFrame | null = null;
      try {
        snapped = await this.runWithDeadline(
          this.sampler.captureFrameNow(),
          this.manualFrameGrabTimeoutMs,
        );
      } catch {
        snapped = null;
      }
      if (
        this.disposed ||
        this.sessionGeneration !== gen ||
        !this.activeLectureId ||
        (lectureId && lectureId !== this.activeLectureId)
      ) {
        return false;
      }
      if (snapped) {
        this.handleObservedDisplaySurface(snapped.displaySurface);
        this.ingestVideoFrame({
          capturedAtMs: snapped.capturedAtMs,
          width: snapped.width,
          height: snapped.height,
          rgba: snapped.rgba,
          sensorWidth: snapped.sensorWidth,
          sensorHeight: snapped.sensorHeight,
          encodedBytes: snapped.encodedBytes,
          mimeType: snapped.mimeType,
          sourceKind: 'display_media',
          displaySurface: snapped.displaySurface,
        });
        latestFrame = this.ringBuffer.getLatestFrame();
      }
    }
    if (!latestFrame) {
      return false;
    }
    const timelineNow = this.nowTimelineMs();
    const targetLectureId = this.activeLectureId;
    const activeBlocks = this.store.getActiveBlocks(targetLectureId);
    const anchorBlock =
      [...activeBlocks]
        .reverse()
        .find((b) => !isScreenCaptureBlock(b) && b.audioStartMs <= timelineNow) ??
      [...activeBlocks].reverse().find((b) => !isScreenCaptureBlock(b)) ??
      null;

    this.ringBuffer.lockFrame(latestFrame.frameId);
    return new Promise<boolean>((resolve) => {
      const ticket = this.createTicket({
        lectureId: targetLectureId,
        origin: 'manual',
        tCueMs: timelineNow,
        anchorBlockId: anchorBlock?.id ?? null,
        pinnedFrameId: latestFrame.frameId,
        resolveResult: resolve,
      });
      ticket.lockedFrameIds.add(latestFrame.frameId);
      this.enqueueTicket(ticket);
    });
  }

  /**
   * Dismisses (`Undo`) a capture:
   * - Suppresses `dHash` for 60s so identical content is not re-captured automatically
   * - Aborts/drops any queued or in-flight `upgrade_inplace`/`append_revision` ticket for `entityId`
   * - Removes `entityId` from active tracking and ROI ink tracking
   */
  dismissCapture(blockId: string, dHash: string, entityId?: string): void {
    const now = this.clock();
    this.recordSuppressedHashes([dHash], now + DISMISSED_HASH_TTL_MS);
    this.purgeTrackedEntityAndTickets(blockId, entityId);
  }

  /**
   * Immediately stops tracking a capture after the user Blurs / locks it:
   * - Suppresses all revision `dHash`es for the remainder of the session
   * - Removes the entity from `activeEntities` and ROI ink tracking so pre-redaction
   *   `canonicalLabel` is never sent to external VLMs and no wasted ROI tickets fire
   * - Drops queued tickets and aborts any in-flight ticket targeting the entity/block
   */
  notifyCaptureRedacted(
    blockId: string,
    entityId?: string,
    dHashes?: readonly string[],
  ): void {
    const hashesToSuppress: string[] = [...(dHashes ?? [])];
    const cleanEntityId = entityId?.trim() || null;
    if (cleanEntityId) {
      const tracked = this.activeEntities.get(cleanEntityId);
      if (tracked?.lastDHash) {
        hashesToSuppress.push(tracked.lastDHash);
      }
    }
    for (const entity of this.activeEntities.values()) {
      if (entity.blockId === blockId && entity.lastDHash) {
        hashesToSuppress.push(entity.lastDHash);
      }
    }
    this.recordSuppressedHashes(hashesToSuppress, Number.MAX_SAFE_INTEGER);
    this.purgeTrackedEntityAndTickets(blockId, entityId);
  }

  private recordSuppressedHashes(hashes: readonly string[], expiresAtMs: number): void {
    for (const rawHash of hashes) {
      const cleanHash = rawHash.trim().toLowerCase();
      if (cleanHash.length !== 16) continue;
      const existingIdx = this.dismissedHashes.findIndex((entry) => entry.dHash === cleanHash);
      if (existingIdx >= 0) {
        const prev = this.dismissedHashes[existingIdx]!;
        this.dismissedHashes[existingIdx] = {
          dHash: cleanHash,
          expiresAtMs: Math.max(prev.expiresAtMs, expiresAtMs),
        };
      } else {
        this.dismissedHashes.push({ dHash: cleanHash, expiresAtMs });
      }
    }
  }

  private resolveTrackedEntityId(blockId: string, entityId?: string): string | null {
    const explicit = entityId?.trim();
    if (explicit) return explicit;
    for (const entity of this.activeEntities.values()) {
      if (entity.blockId === blockId) return entity.entityId;
    }
    if (!this.activeLectureId) return null;
    const block = this.store.getBlocks(this.activeLectureId).find((b) => b.id === blockId);
    const parsed =
      block && isScreenCaptureBlock(block) ? parseScreenCapturePayload(block.contentMd) : null;
    return parsed?.entityId ?? null;
  }

  private cancelTicketsForEntityOrBlock(blockId: string, resolvedEntityId: string | null): void {
    const matchesTarget = (ticket: CaptureTicket): boolean =>
      Boolean(resolvedEntityId && ticket.targetEntityId === resolvedEntityId) ||
      ticket.anchorBlockId === blockId;

    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      const ticket = this.pendingQueue[i]!;
      if (matchesTarget(ticket)) {
        this.pendingQueue.splice(i, 1);
        this.abortAndReleaseTicket(ticket);
      }
    }
    if (this.activeTicket && matchesTarget(this.activeTicket)) {
      this.activeTicket.controller.abort();
    }
  }

  private purgeTrackedEntityAndTickets(blockId: string, entityId?: string): void {
    const resolvedEntityId = this.resolveTrackedEntityId(blockId, entityId);
    if (resolvedEntityId) {
      this.dismissedEntities.add(resolvedEntityId);
      this.activeEntities.delete(resolvedEntityId);
      this.tileTracker.removeEntityRoi(resolvedEntityId);
    }
    for (const [eid, entity] of this.activeEntities.entries()) {
      if (entity.blockId === blockId) {
        this.dismissedEntities.add(eid);
        this.activeEntities.delete(eid);
        this.tileTracker.removeEntityRoi(eid);
      }
    }
    this.cancelTicketsForEntityOrBlock(blockId, resolvedEntityId);
  }

  private isTrackedEntityBlockedByLiveBlock(
    entity: TrackedEntity,
    liveBlocksById: ReadonlyMap<string, NoteBlock>,
  ): boolean {
    const liveBlock = liveBlocksById.get(entity.blockId);
    if (
      !liveBlock ||
      liveBlock.status === 'retracted' ||
      liveBlock.status === 'user_locked' ||
      !isScreenCaptureBlock(liveBlock)
    ) {
      return true;
    }
    const parsed = parseScreenCapturePayload(liveBlock.contentMd);
    return parsed?.redacted === true;
  }

  private pruneAndCollectLiveActiveEntities(lectureId: string): TrackedEntity[] {
    if (this.activeEntities.size === 0) return [];
    const liveBlocksById = new Map<string, NoteBlock>(
      this.store.getBlocks(lectureId).map((block) => [block.id, block]),
    );
    const liveEntities: TrackedEntity[] = [];
    for (const entity of Array.from(this.activeEntities.values())) {
      if (this.isTrackedEntityBlockedByLiveBlock(entity, liveBlocksById)) {
        this.dismissedEntities.add(entity.entityId);
        this.activeEntities.delete(entity.entityId);
        this.tileTracker.removeEntityRoi(entity.entityId);
        this.recordSuppressedHashes([entity.lastDHash], Number.MAX_SAFE_INTEGER);
        continue;
      }
      liveEntities.push(entity);
    }
    return liveEntities;
  }

  /**
   * Atomically purges recent frames from BOTH the 90s ring buffer AND 12-scene stack,
   * and immediately cancels/aborts any queued or in-flight tickets referencing purged frames.
   */
  purgeRecentFrames(windowMs = DEFAULT_PURGE_WINDOW_MS, nowMs?: number): string[] {
    this.externalCaptureEpoch += 1;
    this.pendingExternalFrame = null;
    const ts = this.normalizeTimelineMs(nowMs);
    const purgedIds = this.ringBuffer.purgeRecentFrames(windowMs, ts);
    this.cancelTicketsForPurgedFrames(purgedIds, ts - Math.max(0, windowMs), ts);
    return purgedIds;
  }

  /**
   * Waits for any pending external frame decodes and currently queued/in-flight tickets to finish draining.
   */
  async flush(): Promise<void> {
    while (this.externalDecodePromise || this.drainPromise) {
      if (this.externalDecodePromise) {
        await this.externalDecodePromise;
      }
      if (this.drainPromise) {
        await this.drainPromise;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Video Frame Ingestion, Clock Tick, Meet Captions & Speech Cues
  // -------------------------------------------------------------------------

  recordMeetCaption(caption: {
    text: string;
    speaker?: string | null;
    lineId?: string | null;
    timestampMs: number;
  }): void {
    const cleanText = caption.text.replace(/\s+/g, ' ').trim();
    if (!cleanText) return;
    const ts = this.normalizeTimelineMs(caption.timestampMs);

    if (caption.lineId) {
      const idx = this.meetCaptions.findIndex((c) => c.lineId === caption.lineId);
      if (idx >= 0) {
        this.meetCaptions[idx] = {
          lineId: caption.lineId,
          text: cleanText,
          speaker: caption.speaker ?? null,
          timestampMs: ts,
        };
        return;
      }
    }

    this.meetCaptions.push({
      lineId: caption.lineId ?? null,
      text: cleanText,
      speaker: caption.speaker ?? null,
      timestampMs: ts,
    });

    const cutoff = ts - CAPTION_RETENTION_MS;
    while (
      this.meetCaptions.length > CAPTION_HISTORY_MAX ||
      (this.meetCaptions.length > 0 && this.meetCaptions[0]!.timestampMs < cutoff)
    ) {
      this.meetCaptions.shift();
    }
  }

  ingestVideoFrame(input: IngestVideoFrameInput): RingFrameEntry | null {
    if (!this.activeLectureId || this.disposed) return null;
    const capturedAtMs = this.normalizeTimelineMs(input.capturedAtMs);
    if (input.displaySurface && input.displaySurface !== 'unknown') {
      if (this.displaySurface !== input.displaySurface) {
        this.displaySurface = input.displaySurface;
        this.publishStatus();
      }
    }

    const analysisWidth = input.sensorWidth ?? input.width;
    const analysisHeight = input.sensorHeight ?? input.height;
    const analysis = this.tileTracker.ingestFrame(
      input.rgba,
      analysisWidth,
      analysisHeight,
      capturedAtMs,
    );

    if ((input.sourceKind ?? 'display_media') === 'display_media') {
      this.recordRecentDisplayGray(analysis.gray, capturedAtMs, this.clock(), analysis.nonChatterMad);
    }

    if (analysis.frameChanged) {
      this.lastSettledStartMs = capturedAtMs;
      this.lastFrameWasSettled = false;
    } else if (this.lastSettledStartMs === null) {
      this.lastSettledStartMs = capturedAtMs;
    }

    const mimeType: VisualFrameMimeType = input.mimeType ?? 'image/webp';
    const hasRealEncoded = Boolean(
      input.encodedBytes && hasValidWebpOrJpegMagic(input.encodedBytes, mimeType),
    );
    const encodedBytes = hasRealEncoded
      ? input.encodedBytes!
      : buildSyntheticWebpPayload(input.width, input.height, input.rgba);

    // Do not retain raw RGBA in ring buffer / scene stack when valid compressed WebP/JPEG bytes exist.
    const pushResult = this.ringBuffer.pushFrame({
      frameId: input.frameId,
      capturedAtMs,
      width: input.width,
      height: input.height,
      dHash: analysis.dHash,
      pHash: analysis.pHash,
      dText: analysis.dText,
      qSharp: analysis.qSharp,
      qStable: analysis.qStable,
      chatterTileRatio: analysis.chatterTileRatio,
      nonChatterMad: analysis.nonChatterMad,
      sourceKind: input.sourceKind ?? 'display_media',
      mimeType,
      encodedBytes,
      ...(hasRealEncoded
        ? {}
        : {
            rgba: input.rgba,
            rgbaWidth: analysisWidth,
            rgbaHeight: analysisHeight,
          }),
      gray320x180: analysis.gray,
      // Extension isolated_stage frames are already rate-capped/settle-gated in stage-capture.js,
      // so never drop a first takeover or pause-settle frame via display_media's 2s burst throttle.
      isMoving:
        input.sourceKind === 'isolated_stage' ? false : analysis.frameChanged && !analysis.isSettled,
    });

    const entry = pushResult.entry ?? this.ringBuffer.getLatestFrame();

    if (analysis.chatterTileRatio > 0.5) {
      this.emitDiagnostic('chatter_mask', {
        timestampMs: capturedAtMs,
        frameId: entry?.frameId,
      });
    }

    if (analysis.sceneSettled && entry) {
      this.lastFrameWasSettled = true;
      this.ringBuffer.pinSettledScene(
        entry,
        this.lastSettledStartMs ?? capturedAtMs,
        capturedAtMs,
      );
      this.emitDiagnostic('scene_settled', {
        timestampMs: capturedAtMs,
        frameId: entry.frameId,
      });
    } else if (analysis.isSettled && entry) {
      this.lastFrameWasSettled = true;
      this.ringBuffer.pinSettledScene(
        entry,
        this.lastSettledStartMs ?? capturedAtMs,
        capturedAtMs,
      );
    }

    // Evaluate unfolding ink growth and pre-erasure alerts on active entities
    this.evaluateActiveEntitiesRoi(
      input.rgba,
      analysisWidth,
      analysisHeight,
      capturedAtMs,
      analysis.isSettled,
    );

    // Stage 1B silent visual trigger
    if (analysis.silentTrigger.triggered && entry) {
      this.handleSilentVisualTrigger(entry, capturedAtMs);
    }

    return pushResult.entry ?? null;
  }

  tick(
    nowMs?: number,
    trackState?: { trackLive?: boolean; trackMuted?: boolean },
  ): void {
    if (!this.activeLectureId || this.disposed) return;
    const ts = this.normalizeTimelineMs(nowMs);

    if (this.activeVisualSource === 'isolated_stage' && !this.isIsolatedStageActive(this.clock())) {
      this.revertToDisplayMediaIfIsolated();
    }

    if (trackState) {
      this.tileTracker.setTrackState(
        trackState.trackLive ?? true,
        trackState.trackMuted ?? false,
      );
    }

    const tickResult = this.tileTracker.tick(ts);
    const latestFrame = this.ringBuffer.getLatestFrame();

    if (tickResult.sceneSettled && latestFrame) {
      this.lastFrameWasSettled = true;
      this.ringBuffer.pinSettledScene(
        latestFrame,
        this.lastSettledStartMs ?? latestFrame.capturedAtMs,
        ts,
      );
      this.emitDiagnostic('scene_settled', {
        timestampMs: ts,
        frameId: latestFrame.frameId,
      });
    } else if (tickResult.isSettled && latestFrame && this.lastFrameWasSettled) {
      this.ringBuffer.pinSettledScene(
        latestFrame,
        this.lastSettledStartMs ?? latestFrame.capturedAtMs,
        ts,
      );
    }

    if (tickResult.isSettled && latestFrame) {
      this.evaluatePendingUnfoldingUpgrades(latestFrame, ts);
    }

    if (tickResult.silentTrigger?.triggered && latestFrame) {
      this.handleSilentVisualTrigger(latestFrame, ts);
    }

    // Re-publish status if vision circuit breaker cooldown just elapsed
    if (
      this.statusSnapshot.mode === 'circuit_open' &&
      this.circuitOpenUntilMs > 0 &&
      this.clock() >= this.circuitOpenUntilMs
    ) {
      this.publishStatus();
    }
  }

  /**
   * Stage 1A Speech-Cue entry point invoked right AFTER a live synthesis chunk commits its ops.
   */
  onSpeechChunkCommitted(input: SpeechChunkVisualInput): void {
    if (this.disposed || !this.activeLectureId || input.lectureId !== this.activeLectureId) {
      return;
    }
    if (!input.visualCues || input.visualCues.length === 0) return;

    const now = this.clock();
    if (this.displaySurface === 'monitor') {
      this.emitDiagnostic('monitor_auto_blocked', {
        timestampMs: now,
        detail: 'stage_1a_speech_cue',
      });
      return;
    }
    if (!this.isAutomaticCaptureAllowed(now)) {
      if (now < this.circuitOpenUntilMs) {
        this.emitDiagnostic('circuit_open', { timestampMs: now });
      }
      return;
    }

    for (const cue of input.visualCues) {
      if (cue.confidence < 0.55) continue;

      const captionMatch = this.findMatchingCaptionTimestamp(
        cue,
        input.transcript,
        input.chunkStartMs,
        input.chunkEndMs,
      );
      let tCueMs: number;
      let hasExactCaptionTs = false;
      if (captionMatch !== null) {
        tCueMs = captionMatch;
        hasExactCaptionTs = true;
      } else if (
        typeof cue.utteranceOffsetMs === 'number' &&
        Number.isFinite(cue.utteranceOffsetMs) &&
        cue.utteranceOffsetMs >= 0
      ) {
        tCueMs = Math.min(
          Math.max(input.chunkStartMs, input.chunkEndMs),
          Math.max(0, input.chunkStartMs + cue.utteranceOffsetMs),
        );
        hasExactCaptionTs = true;
      } else {
        tCueMs = Math.max(0, Math.round((input.chunkStartMs + input.chunkEndMs) * 0.5));
      }

      const anchorBlockId = this.resolveAnchorBlockId({
        lectureId: input.lectureId,
        cue,
        tCueMs,
        aliasToBlockId: input.aliasToBlockId,
        tempIdToRealId: input.tempIdToRealId,
        createdBlockIds: input.createdBlockIds,
      });

      const ticket = this.createTicket({
        lectureId: input.lectureId,
        origin: 'speech_cue',
        tCueMs,
        anchorBlockId,
        cue,
        chunkStartMs: input.chunkStartMs,
        chunkEndMs: input.chunkEndMs,
        hasExactCaptionTs,
        transcript: input.transcript,
      });
      this.enqueueTicket(ticket);
    }
  }

  // -------------------------------------------------------------------------
  // Private: Surface Switch, ROI Ink, Silent Trigger & Anchor Resolution
  // -------------------------------------------------------------------------

  private handleSurfaceSwitchEvent(ev: SurfaceSwitchEvent): void {
    const prevSurface = this.displaySurface;
    this.externalCaptureEpoch += 1;
    this.pendingExternalFrame = null;
    this.recentDisplayGrays.length = 0;
    this.revertToDisplayMediaIfIsolated();
    if (ev.nextSurface !== 'unknown') {
      this.displaySurface = ev.nextSurface;
    }
    this.classifyTrackState(
      this.displaySurface,
      ev.nextLabel ?? '',
      this.sampler ? ({ label: ev.nextLabel ?? '' } as MediaStreamTrack) : null,
    );
    if (ev.reason === 'track_muted') {
      this.tileTracker.setTrackState(true, true);
    }
    const evTimelineMs = this.normalizeTimelineMs(ev.timestampMs);
    const localPurged = this.ringBuffer.purgeRecentFrames(DEFAULT_PURGE_WINDOW_MS, evTimelineMs);
    const allPurged = Array.from(new Set([...ev.purgedFrameIds, ...localPurged]));
    this.cancelTicketsForPurgedFrames(
      allPurged,
      evTimelineMs - DEFAULT_PURGE_WINDOW_MS,
      evTimelineMs,
    );
    if (prevSurface !== this.displaySurface) {
      this.publishStatus();
    }
  }

  private cancelTicketsForPurgedFrames(
    purgedFrameIds: readonly string[],
    cutoffMs: number,
    nowMs: number,
  ): void {
    const purgedSet = new Set(purgedFrameIds);
    let cancelledAny = false;

    const ticketAffected = (ticket: CaptureTicket): boolean => {
      if (ticket.pinnedFrameId && purgedSet.has(ticket.pinnedFrameId)) return true;
      for (const fid of ticket.lockedFrameIds) {
        if (purgedSet.has(fid)) return true;
      }
      if (ticket.createdAtMs >= cutoffMs || ticket.tCueMs >= cutoffMs) return true;
      return false;
    };

    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      const ticket = this.pendingQueue[i]!;
      if (ticketAffected(ticket)) {
        this.pendingQueue.splice(i, 1);
        this.abortAndReleaseTicket(ticket);
        cancelledAny = true;
      }
    }

    if (this.activeTicket && ticketAffected(this.activeTicket)) {
      this.activeTicket.controller.abort();
      cancelledAny = true;
    }

    if (cancelledAny || purgedSet.size > 0) {
      this.emitDiagnostic('privacy_purged', {
        timestampMs: nowMs,
        detail: `purged=${purgedSet.size}`,
      });
    }
  }

  private evaluateActiveEntitiesRoi(
    rgba: RgbaBuffer,
    width: number,
    height: number,
    capturedAtMs: number,
    isSettled: boolean,
  ): void {
    if (!this.activeLectureId || this.activeEntities.size === 0) return;

    const liveEntities = this.pruneAndCollectLiveActiveEntities(this.activeLectureId);
    if (liveEntities.length === 0) return;

    const recentEntities = liveEntities
      .sort((a, b) => b.lastSeenAtMs - a.lastSeenAtMs)
      .slice(0, 3);

    for (const entity of recentEntities) {
      const evalRes = this.tileTracker.updateEntityRoiInk(
        entity.entityId,
        rgba,
        width,
        height,
        capturedAtMs,
      );
      if (!evalRes) continue;
      entity.lastInkRatio = evalRes.currentInkRatio;

      if (evalRes.preErasureAlert) {
        entity.unfoldingPendingSinceMs = null;
        if (
          entity.lastPreErasureAtMs !== null &&
          capturedAtMs - entity.lastPreErasureAtMs < 5_000
        ) {
          continue;
        }
        entity.lastPreErasureAtMs = capturedAtMs;
        this.emitDiagnostic('pre_erasure_alert', {
          timestampMs: capturedAtMs,
          entityId: entity.entityId,
        });

        if (this.displaySurface === 'monitor') {
          this.emitDiagnostic('monitor_auto_blocked', {
            timestampMs: capturedAtMs,
            entityId: entity.entityId,
            detail: 'pre_erasure',
          });
          continue;
        }
        if (!this.isAutomaticCaptureAllowed(this.clock())) continue;

        const targetPeakTs =
          evalRes.recommendedPeakTimestampMs ?? Math.max(0, capturedAtMs - 2_000);
        const peakCandidates = this.ringBuffer.queryWindow(
          Math.max(0, targetPeakTs - 3_500),
          Math.min(capturedAtMs - 200, targetPeakTs + 1_500),
        );
        const bestPeak = this.pickClosestClearFrame(peakCandidates, targetPeakTs);
        if (bestPeak) {
          this.ringBuffer.lockFrame(bestPeak.frameId);
          const ticket = this.createTicket({
            lectureId: this.activeLectureId,
            origin: 'pre_erasure',
            tCueMs: bestPeak.capturedAtMs,
            anchorBlockId: entity.blockId,
            pinnedFrameId: bestPeak.frameId,
            targetEntityId: entity.entityId,
          });
          ticket.lockedFrameIds.add(bestPeak.frameId);
          this.enqueueTicket(ticket);
        }
        continue;
      }

      if (evalRes.unfoldingGrowthDetected) {
        if (entity.unfoldingPendingSinceMs === null) {
          entity.unfoldingPendingSinceMs = capturedAtMs;
        }
        if (isSettled) {
          const latest = this.ringBuffer.getLatestFrame();
          if (latest) {
            this.maybeTriggerUnfoldingUpgrade(entity, latest, capturedAtMs);
          }
        }
      }
    }
  }

  private evaluatePendingUnfoldingUpgrades(latestFrame: RingFrameEntry, nowMs: number): void {
    if (!this.activeLectureId || this.activeEntities.size === 0) return;
    for (const entity of this.pruneAndCollectLiveActiveEntities(this.activeLectureId)) {
      if (entity.unfoldingPendingSinceMs !== null) {
        this.maybeTriggerUnfoldingUpgrade(entity, latestFrame, nowMs);
      }
    }
  }

  private maybeTriggerUnfoldingUpgrade(
    entity: TrackedEntity,
    latestFrame: RingFrameEntry,
    nowMs: number,
  ): void {
    if (!this.activeLectureId || entity.unfoldingPendingSinceMs === null) return;
    if (nowMs - entity.unfoldingPendingSinceMs < UNFOLDING_SETTLE_PAUSE_MS) return;
    if (nowMs - entity.lastUnfoldingUpgradeAtMs < UNFOLDING_UPGRADE_MIN_INTERVAL_MS) return;

    if (this.displaySurface === 'monitor') {
      this.emitDiagnostic('monitor_auto_blocked', {
        timestampMs: nowMs,
        entityId: entity.entityId,
        detail: 'unfolding_upgrade',
      });
      entity.unfoldingPendingSinceMs = null;
      return;
    }
    if (!this.isAutomaticCaptureAllowed(this.clock())) return;

    entity.unfoldingPendingSinceMs = null;
    entity.lastUnfoldingUpgradeAtMs = nowMs;
    this.ringBuffer.lockFrame(latestFrame.frameId);
    const ticket = this.createTicket({
      lectureId: this.activeLectureId,
      origin: 'unfolding_upgrade',
      tCueMs: nowMs,
      anchorBlockId: entity.blockId,
      pinnedFrameId: latestFrame.frameId,
      targetEntityId: entity.entityId,
    });
    ticket.lockedFrameIds.add(latestFrame.frameId);
    this.enqueueTicket(ticket);
  }

  private handleSilentVisualTrigger(entry: RingFrameEntry, nowMs: number): void {
    if (!this.activeLectureId) return;
    if (this.displaySurface === 'monitor') {
      this.emitDiagnostic('monitor_auto_blocked', {
        timestampMs: nowMs,
        frameId: entry.frameId,
        detail: 'stage_1b_silent_visual',
      });
      return;
    }
    const wallNow = this.clock();
    if (!this.isAutomaticCaptureAllowed(wallNow)) {
      if (wallNow < this.circuitOpenUntilMs) {
        this.emitDiagnostic('circuit_open', { timestampMs: wallNow, frameId: entry.frameId });
      }
      return;
    }
    const activeBlocks = this.store.getActiveBlocks(this.activeLectureId);
    const anchorBlock =
      [...activeBlocks]
        .reverse()
        .find((b) => !isScreenCaptureBlock(b) && b.audioStartMs <= entry.capturedAtMs) ??
      [...activeBlocks].reverse().find((b) => !isScreenCaptureBlock(b)) ??
      null;

    this.ringBuffer.lockFrame(entry.frameId);
    const ticket = this.createTicket({
      lectureId: this.activeLectureId,
      origin: 'silent_visual',
      tCueMs: entry.capturedAtMs,
      anchorBlockId: anchorBlock?.id ?? null,
      pinnedFrameId: entry.frameId,
    });
    ticket.lockedFrameIds.add(entry.frameId);
    this.enqueueTicket(ticket);
  }

  private findMatchingCaptionTimestamp(
    cue: VisualCue,
    transcript: string,
    chunkStartMs: number,
    chunkEndMs: number,
  ): number | null {
    const winStart = Math.max(0, chunkStartMs - 2_000);
    const winEnd = chunkEndMs + 2_000;
    const candidates = this.meetCaptions.filter(
      (c) => c.timestampMs >= winStart && c.timestampMs <= winEnd,
    );
    if (candidates.length === 0) return null;

    let best: MeetCaptionTimestampEntry | null = null;
    let bestScore = -1;
    const refText = `${cue.targetRef} ${transcript}`.trim();
    for (const c of candidates) {
      const targetOverlap = computeTokenJaccard(cue.targetRef, c.text);
      const transcriptOverlap = computeTokenJaccard(refText, c.text);
      const score = targetOverlap * 0.7 + transcriptOverlap * 0.3;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    if (best && bestScore >= 0.08) {
      return best.timestampMs;
    }
    return candidates[candidates.length - 1]!.timestampMs;
  }

  private followSupersededBlock(
    byId: ReadonlyMap<string, NoteBlock>,
    id: string,
  ): NoteBlock | null {
    let curId: string | null = id;
    for (let depth = 0; depth < MAX_SUPERSEDED_DEPTH && curId; depth += 1) {
      const found = byId.get(curId);
      if (!found) return null;
      if (found.status !== 'retracted') return found;
      curId = found.supersededBy ?? null;
    }
    return null;
  }

  private resolveLiveNonCaptureBlockId(lectureId: string, blockId: string): string | null {
    const allBlocks = this.store.getBlocks(lectureId);
    const byId = new Map<string, NoteBlock>(allBlocks.map((b) => [b.id, b]));
    const live = this.followSupersededBlock(byId, blockId);
    return live && !isScreenCaptureBlock(live) ? live.id : null;
  }

  private resolveAnchorBlockId(params: {
    lectureId: string;
    cue: VisualCue;
    tCueMs: number;
    aliasToBlockId?: ReadonlyMap<string, string>;
    tempIdToRealId?: ReadonlyMap<string, string>;
    createdBlockIds?: readonly string[];
  }): string | null {
    const allBlocks = this.store.getBlocks(params.lectureId);
    const byId = new Map<string, NoteBlock>(allBlocks.map((b) => [b.id, b]));
    const activeBlocks = allBlocks.filter((b) => b.status !== 'retracted');
    const followSuperseded = (id: string): NoteBlock | null => this.followSupersededBlock(byId, id);

    const alias = params.cue.anchorBlockAlias?.trim() || null;
    if (alias) {
      // 1. Same-chunk tempId match
      const fromTemp = params.tempIdToRealId?.get(alias);
      if (fromTemp) {
        const live = followSuperseded(fromTemp);
        if (live && !isScreenCaptureBlock(live)) return live.id;
      }
      // 2. Pre-chunk aliasToBlockId match (following supersededBy up to depth 5)
      const fromAlias =
        params.aliasToBlockId?.get(alias) ?? params.aliasToBlockId?.get(alias.toLowerCase());
      if (fromAlias) {
        const live = followSuperseded(fromAlias);
        if (live && !isScreenCaptureBlock(live)) return live.id;
      }
      // 3. Direct existing block ID
      const direct = followSuperseded(alias);
      if (direct && !isScreenCaptureBlock(direct)) return direct.id;
    }

    // 4. Last newly created non-heading, non-capture block in this chunk
    if (params.createdBlockIds && params.createdBlockIds.length > 0) {
      for (let i = params.createdBlockIds.length - 1; i >= 0; i -= 1) {
        const live = followSuperseded(params.createdBlockIds[i]!);
        if (
          live &&
          !isScreenCaptureBlock(live) &&
          live.type !== 'h1' &&
          live.type !== 'h2' &&
          live.type !== 'h3'
        ) {
          return live.id;
        }
      }
      for (let i = params.createdBlockIds.length - 1; i >= 0; i -= 1) {
        const live = followSuperseded(params.createdBlockIds[i]!);
        if (live && !isScreenCaptureBlock(live)) {
          return live.id;
        }
      }
    }

    // 5. Fallback: latest active non-capture block with audioStartMs <= t_cue
    for (let i = activeBlocks.length - 1; i >= 0; i -= 1) {
      const b = activeBlocks[i]!;
      if (!isScreenCaptureBlock(b) && b.audioStartMs <= params.tCueMs) {
        return b.id;
      }
    }

    for (let i = activeBlocks.length - 1; i >= 0; i -= 1) {
      const b = activeBlocks[i]!;
      if (!isScreenCaptureBlock(b)) return b.id;
    }

    return null;
  }

  // -------------------------------------------------------------------------
  // Private: Single-Flight Serial Queue (maxConcurrency = 1, maxPending = 3)
  // -------------------------------------------------------------------------

  private createTicket(params: {
    lectureId: string;
    origin: TicketOrigin;
    tCueMs: number;
    anchorBlockId: string | null;
    cue?: VisualCue;
    chunkStartMs?: number;
    chunkEndMs?: number;
    hasExactCaptionTs?: boolean;
    transcript?: string;
    pinnedFrameId?: string;
    targetEntityId?: string;
    resolveResult?: (committed: boolean) => void;
  }): CaptureTicket {
    const controller = new AbortController();
    const sessionSignal = this.sessionController?.signal;
    if (sessionSignal) {
      if (sessionSignal.aborted) {
        controller.abort();
      } else {
        sessionSignal.addEventListener('abort', () => controller.abort(), { once: true });
      }
    }
    return {
      ticketId: `sct_${++this.ticketSeq}`,
      generation: this.sessionGeneration,
      lectureId: params.lectureId,
      origin: params.origin,
      priority: computePriority(params.origin),
      createdAtMs: this.nowTimelineMs(),
      tCueMs: params.tCueMs,
      anchorBlockId: params.anchorBlockId,
      cue: params.cue,
      chunkStartMs: params.chunkStartMs,
      chunkEndMs: params.chunkEndMs,
      hasExactCaptionTs: params.hasExactCaptionTs,
      transcript: params.transcript,
      pinnedFrameId: params.pinnedFrameId,
      targetEntityId: params.targetEntityId,
      controller,
      lockedFrameIds: new Set<string>(),
      resolveResult: params.resolveResult,
    };
  }

  private enqueueTicket(ticket: CaptureTicket): void {
    if (this.pendingQueue.length >= MAX_PENDING_TICKETS) {
      let evictIdx = -1;
      let lowestPriority = Number.POSITIVE_INFINITY;
      for (let i = 0; i < this.pendingQueue.length; i += 1) {
        const queued = this.pendingQueue[i]!;
        if (queued.priority < lowestPriority) {
          lowestPriority = queued.priority;
          evictIdx = i;
        }
      }
      if (evictIdx >= 0 && ticket.priority >= lowestPriority) {
        const [dropped] = this.pendingQueue.splice(evictIdx, 1);
        if (dropped) this.abortAndReleaseTicket(dropped);
      } else {
        this.abortAndReleaseTicket(ticket);
        return;
      }
    }

    if (
      ticket.origin === 'manual' &&
      this.activeTicket !== null &&
      this.activeTicket.origin !== 'manual'
    ) {
      this.activeTicket.controller.abort(new Error('preempted_by_manual'));
    }

    // Insert sorted descending by priority (FIFO within same priority)
    let insertAt = this.pendingQueue.length;
    for (let i = 0; i < this.pendingQueue.length; i += 1) {
      if (ticket.priority > this.pendingQueue[i]!.priority) {
        insertAt = i;
        break;
      }
    }
    this.pendingQueue.splice(insertAt, 0, ticket);
    this.kickDrain();
  }

  private kickDrain(): void {
    if (this.drainPromise || this.disposed) return;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        while (this.pendingQueue.length > 0 && !this.disposed) {
          const next = this.pendingQueue.shift()!;
          this.activeTicket = next;
          this.publishStatus();
          let committed = false;
          try {
            committed = await this.executeTicket(next);
          } catch (err) {
            if (!isAbortError(err) && !next.controller.signal.aborted) {
              this.recordVisionError();
            }
            committed = false;
          } finally {
            this.releaseTicketLocks(next);
            next.resolveResult?.(committed);
            if (this.activeTicket === next) {
              this.activeTicket = null;
            }
            this.publishStatus();
          }
        }
      } finally {
        if (this.drainPromise === run) {
          this.drainPromise = null;
        }
        if (this.pendingQueue.length > 0 && !this.disposed) {
          this.kickDrain();
        }
      }
    })();
    this.drainPromise = run;
  }

  private isTicketStale(ticket: CaptureTicket): boolean {
    if (this.disposed) return true;
    if (ticket.generation !== this.sessionGeneration) return true;
    if (ticket.controller.signal.aborted) return true;
    if (this.activeLectureId !== ticket.lectureId) return true;
    if (ticket.targetEntityId && this.dismissedEntities.has(ticket.targetEntityId)) return true;
    if (ticket.origin !== 'manual') {
      if (this.paused || this.displaySurface === 'monitor') return true;
      if (this.extensionAdPlaying && (this.sampler === null || this.isMeetingTabTrack)) {
        return true;
      }
    }
    if (!this.store.getLectures().some((l) => l.id === ticket.lectureId)) return true;
    return false;
  }

  private releaseTicketLocks(ticket: CaptureTicket): void {
    for (const frameId of ticket.lockedFrameIds) {
      this.ringBuffer.unlockFrame(frameId);
    }
    ticket.lockedFrameIds.clear();
  }

  private abortAndReleaseTicket(ticket: CaptureTicket): void {
    ticket.controller.abort();
    this.releaseTicketLocks(ticket);
    ticket.resolveResult?.(false);
  }

  // -------------------------------------------------------------------------
  // Private: Stage 2 / 2.5 / 3 / 4 Ticket Execution
  // -------------------------------------------------------------------------

  private buildTicketCueInput(ticket: CaptureTicket): VisualGroundingCueInput | undefined {
    if (ticket.cue) {
      return {
        intent: ticket.cue.intent,
        targetRef: ticket.cue.targetRef,
        transcriptSnippet: ticket.transcript?.slice(0, 320),
      };
    }
    if (ticket.origin === 'manual') {
      return { intent: 'reference_artifact', targetRef: 'manual_snap' };
    }
    if (ticket.origin === 'pre_erasure') {
      return { intent: 'state_milestone', targetRef: 'pre_erasure_save' };
    }
    return undefined;
  }

  private resolveRevisionStateForTicket(
    ticket: CaptureTicket,
    groundRes: SmartCaptureGroundingResult,
  ): ScreenCaptureRevisionState {
    if (ticket.origin === 'pre_erasure') return 'solved_annotated';
    if (ticket.origin === 'unfolding_upgrade' && groundRes.contentState === 'prompt') {
      return 'partial';
    }
    return groundRes.contentState;
  }

  private async runStage1bSilentTriage(
    ticket: CaptureTicket,
    triageCandidate: RingFrameEntry,
  ): Promise<boolean> {
    const triageEncoded = await this.encodeRegion(triageCandidate, null, {
      maxWidth: VLM_TRIAGE_MAX_WIDTH,
      maxHeight: VLM_TRIAGE_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    if (this.isTicketStale(ticket)) return false;

    const triageRes = await this.callGroundVisualWithCircuit(
      {
        lectureId: ticket.lectureId,
        mode: 'triage',
        frames: [
          {
            mimeType: triageEncoded.mimeType,
            capturedAtMs: triageCandidate.capturedAtMs,
            bytes: triageEncoded.bytes,
          },
        ],
      },
      ticket,
    );
    if (!triageRes || this.isTicketStale(ticket)) return false;
    if (
      !triageRes.isCapturableArtifact ||
      !triageRes.visualAddsValue ||
      triageRes.artifactType === 'none_noise' ||
      triageRes.confidence < STAGE_1B_TRIAGE_CONFIDENCE_THRESHOLD
    ) {
      this.emitDiagnostic('visual_adds_value_false', {
        timestampMs: this.clock(),
        frameId: triageCandidate.frameId,
        detail: 'stage_1b_triage_rejected',
      });
      return false;
    }
    return true;
  }

  private async runOptionalZoomRefine(params: {
    ticket: CaptureTicket;
    chosenFrame: RingFrameEntry;
    stageBox: ScreenCaptureBox2d;
    targetBox: ScreenCaptureBox2d;
    groundRes: SmartCaptureGroundingResult;
    cueInput: VisualGroundingCueInput | undefined;
    activeEntitiesForVlm: readonly VisualGroundingActiveEntityInput[];
    pointerHintBox2d: ScreenCaptureBox2d | null;
  }): Promise<{
    groundRes: SmartCaptureGroundingResult;
    targetBox: ScreenCaptureBox2d;
  } | null> {
    const {
      ticket,
      chosenFrame,
      stageBox,
      targetBox,
      groundRes,
      cueInput,
      activeEntitiesForVlm,
      pointerHintBox2d,
    } = params;
    const targetHeight = targetBox[2] - targetBox[0];
    const shouldZoomRefine =
      chosenFrame.sourceKind !== 'isolated_stage' &&
      (groundRes.needsZoomRefine === true ||
        targetHeight < ZOOM_REFINE_SMALL_HEIGHT ||
        groundRes.visibleItemsCount >= ZOOM_REFINE_MIN_VISIBLE_ITEMS);
    if (!shouldZoomRefine) {
      return { groundRes, targetBox };
    }
    if (this.isTicketStale(ticket)) return null;

    const zoomEncoded = await this.encodeRegion(chosenFrame, stageBox, {
      maxWidth: VLM_ZOOM_MAX_WIDTH,
      maxHeight: VLM_ZOOM_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    if (this.isTicketStale(ticket)) return null;

    const zoomRes = await this.callGroundVisualWithCircuit(
      {
        lectureId: ticket.lectureId,
        mode: 'ground',
        isZoomRefine: true,
        frames: [
          {
            mimeType: zoomEncoded.mimeType,
            capturedAtMs: chosenFrame.capturedAtMs,
            bytes: zoomEncoded.bytes,
          },
        ],
        cue: cueInput,
        activeEntities: activeEntitiesForVlm,
        pointerHintBox2d,
      },
      ticket,
    );
    if (this.isTicketStale(ticket)) return null;
    if (!zoomRes || !zoomRes.isCapturableArtifact || !zoomRes.visualAddsValue) {
      return { groundRes, targetBox };
    }

    const refinedInner = normalizeBox2d(zoomRes.targetBox2d);
    const nextTargetBox = refinedInner
      ? remapSubCropBoxToFullFrame(stageBox, refinedInner, stageBox)
      : targetBox;
    return {
      targetBox: nextTargetBox,
      groundRes: {
        ...groundRes,
        canonicalLabel: zoomRes.canonicalLabel || groundRes.canonicalLabel,
        ocrSummary: zoomRes.ocrSummary || groundRes.ocrSummary,
        contentState: zoomRes.contentState || groundRes.contentState,
        confidence: Math.max(groundRes.confidence, zoomRes.confidence),
        needsZoomRefine: false,
      },
    };
  }

  private passesAntiSpamGates(params: {
    ticket: CaptureTicket;
    matchedEntity: TrackedEntity | null;
    groundRes: SmartCaptureGroundingResult;
    chosenFrame: RingFrameEntry;
    targetBox: ScreenCaptureBox2d;
    now: number;
  }): boolean {
    const { ticket, matchedEntity, groundRes, chosenFrame, targetBox, now } = params;

    if (ticket.origin !== 'manual' && this.isHashDismissed(chosenFrame.dHash, now)) {
      this.emitDiagnostic('l1_hash_dup', {
        timestampMs: now,
        frameId: chosenFrame.frameId,
        detail: 'dismissed_60s',
      });
      return false;
    }

    if (
      (matchedEntity && this.dismissedEntities.has(matchedEntity.entityId)) ||
      (groundRes.matchedEntityId && this.dismissedEntities.has(groundRes.matchedEntityId))
    ) {
      return false;
    }

    const bypassesThrottle = ticket.origin === 'manual' || ticket.origin === 'pre_erasure';
    if (!bypassesThrottle) {
      const compareEntity = matchedEntity ?? this.getMostRecentEntity();
      if (compareEntity) {
        let roiMad: number;
        if (compareEntity.lastGray320x180 && chosenFrame.gray320x180) {
          roiMad = computeRoiMad(compareEntity.lastGray320x180, chosenFrame.gray320x180, targetBox);
        } else {
          roiMad = hammingDistance64(compareEntity.lastDHash, chosenFrame.dHash) <= 6 ? 0 : 10;
        }
        const l1 = evaluateL1PerceptualDedup({
          prevDHash: compareEntity.lastDHash,
          currDHash: chosenFrame.dHash,
          prevPHash: compareEntity.lastPHash,
          currPHash: chosenFrame.pHash,
          roiMad,
          prevCanonicalLabel: compareEntity.canonicalLabel,
          currCanonicalLabel: groundRes.canonicalLabel,
          prevOcrSummary: compareEntity.ocrSummary,
          currOcrSummary: groundRes.ocrSummary,
        });
        if (l1.isDuplicate && (!matchedEntity || groundRes.entityAction === 'noop_duplicate')) {
          this.emitDiagnostic('l1_hash_dup', {
            timestampMs: now,
            frameId: chosenFrame.frameId,
            entityId: compareEntity.entityId,
          });
          return false;
        }
      }
    }

    if (
      matchedEntity &&
      groundRes.entityAction === 'noop_duplicate' &&
      !bypassesThrottle &&
      ticket.origin !== 'unfolding_upgrade'
    ) {
      matchedEntity.lastSeenAtMs = now;
      this.emitDiagnostic('l2_entity_dup', {
        timestampMs: now,
        entityId: matchedEntity.entityId,
        frameId: chosenFrame.frameId,
      });
      return false;
    }

    if (!bypassesThrottle) {
      if (matchedEntity) {
        const sinceLastCommit = now - matchedEntity.lastCommittedAtMs;
        const dHashDelta = hammingDistance64(matchedEntity.lastDHash, chosenFrame.dHash);
        const isExempt =
          ticket.cue?.intent === 'state_milestone' || ticket.origin === 'unfolding_upgrade';
        if (!isExempt && sinceLastCommit < ENTITY_COOLDOWN_MS && dHashDelta < ENTITY_COOLDOWN_DHASH_OVERRIDE) {
          this.emitDiagnostic('l3_cooldown', {
            timestampMs: now,
            entityId: matchedEntity.entityId,
            frameId: chosenFrame.frameId,
          });
          return false;
        }
      }
      if (!this.canSpendAutomaticBudget(groundRes.confidence, now)) {
        this.emitDiagnostic('token_bucket', {
          timestampMs: now,
          entityId: matchedEntity?.entityId,
          frameId: chosenFrame.frameId,
        });
        return false;
      }
    }

    return true;
  }

  private async stageAndCommitCapture(params: {
    ticket: CaptureTicket;
    matchedEntity: TrackedEntity | null;
    expectedRevision: number | null;
    groundRes: SmartCaptureGroundingResult;
    chosenFrame: RingFrameEntry;
    stageBox: ScreenCaptureBox2d;
    targetBox: ScreenCaptureBox2d;
    now: number;
  }): Promise<boolean> {
    const {
      ticket,
      matchedEntity,
      expectedRevision,
      groundRes,
      chosenFrame,
      stageBox,
      targetBox,
      now,
    } = params;

    const edgePixels =
      chosenFrame.rgba &&
      (chosenFrame.rgbaWidth ?? chosenFrame.width) > 0 &&
      (chosenFrame.rgbaHeight ?? chosenFrame.height) > 0
        ? {
            rgba: chosenFrame.rgba,
            width: chosenFrame.rgbaWidth ?? chosenFrame.width,
            height: chosenFrame.rgbaHeight ?? chosenFrame.height,
          }
        : await decodeEncodedFrameToRgba(chosenFrame);
    if (this.isTicketStale(ticket)) return false;

    const edgeResult = edgePixels
      ? computeEdgeSnappedCropBox(
          edgePixels.rgba,
          edgePixels.width,
          edgePixels.height,
          stageBox,
          targetBox,
        )
      : null;

    const roiPixels =
      edgePixels ?? (chosenFrame.gray320x180 ? gray320x180ToRgba(chosenFrame.gray320x180) : null);

    const finalStageBox: ScreenCaptureBox2d = edgeResult
      ? [
          edgeResult.stageBox2d[0],
          edgeResult.stageBox2d[1],
          edgeResult.stageBox2d[2],
          edgeResult.stageBox2d[3],
        ]
      : stageBox;
    const finalCropBox: ScreenCaptureBox2d = edgeResult
      ? [
          edgeResult.cropBox2d[0],
          edgeResult.cropBox2d[1],
          edgeResult.cropBox2d[2],
          edgeResult.cropBox2d[3],
        ]
      : targetBox;

    const cropEncoded = await this.encodeRegion(chosenFrame, finalCropBox);
    if (this.isTicketStale(ticket)) return false;

    const fullStageEncoded = await this.encodeRegion(chosenFrame, finalStageBox);
    if (this.isTicketStale(ticket)) return false;

    const entityId = matchedEntity?.entityId ?? `sce_${++this.entitySeq}_${now}`;
    const revId = `rev_${++this.revSeq}_${now}`;
    const cropAssetId = `sca_crop_${++this.assetSeq}_${now}`;
    const fullStageAssetId = `sca_stage_${++this.assetSeq}_${now}`;
    const stagedAssetIds = [cropAssetId, fullStageAssetId];

    const buildMeta = (
      id: string,
      role: 'crop' | 'full_stage',
      enc: EncodedCaptureImage,
    ): ScreenCaptureAssetMeta => ({
      id,
      lectureId: ticket.lectureId,
      entityId,
      revId,
      role,
      mimeType: enc.mimeType,
      width: enc.width,
      height: enc.height,
      byteLength: enc.bytes.byteLength,
      createdAt: now,
      syncedAt: null,
    });

    try {
      await this.runWithDeadline(
        this.storage.putScreenCaptureAsset(buildMeta(cropAssetId, 'crop', cropEncoded), cropEncoded.bytes),
        this.storageWriteTimeoutMs,
      );
      if (this.isTicketStale(ticket)) {
        await this.rollbackStagedAssets(stagedAssetIds);
        return false;
      }
      await this.runWithDeadline(
        this.storage.putScreenCaptureAsset(
          buildMeta(fullStageAssetId, 'full_stage', fullStageEncoded),
          fullStageEncoded.bytes,
        ),
        this.storageWriteTimeoutMs,
      );
    } catch {
      void this.rollbackStagedAssets(stagedAssetIds);
      return false;
    }

    if (
      this.isTicketStale(ticket) ||
      this.ringBuffer.getFrame(chosenFrame.frameId) === null ||
      (matchedEntity && this.dismissedEntities.has(matchedEntity.entityId))
    ) {
      await this.rollbackStagedAssets(stagedAssetIds);
      return false;
    }

    const newRevision: ScreenCaptureRevision = {
      revId,
      state: this.resolveRevisionStateForTicket(ticket, groundRes),
      capturedAtMs: chosenFrame.capturedAtMs,
      cropAssetRef: cropAssetId,
      fullStageAssetRef: fullStageAssetId,
      stageBox2d: finalStageBox,
      targetBox2d: finalCropBox,
      dHash: chosenFrame.dHash.toLowerCase(),
      clarityScore: Math.max(0, Math.min(1, chosenFrame.qSharp)),
      confidence: Math.max(0, Math.min(1, groundRes.confidence)),
    };

    if (matchedEntity) {
      return this.commitEntityEvolutionSynchronously({
        ticket,
        entity: matchedEntity,
        expectedRevision: expectedRevision ?? matchedEntity.lastCommittedRevision,
        groundRes,
        newRevision,
        chosenFrame,
        stagedAssetIds,
        now,
      });
    }

    return this.commitNewCaptureSynchronously({
      ticket,
      entityId,
      groundRes,
      newRevision,
      chosenFrame,
      roiPixels,
      stagedAssetIds,
      now,
    });
  }

  private async executeTicket(ticket: CaptureTicket): Promise<boolean> {
    const nowStart = this.clock();
    const isAuto = ticket.origin !== 'manual';

    if (isAuto && this.displaySurface === 'monitor') {
      this.emitDiagnostic('monitor_auto_blocked', {
        timestampMs: nowStart,
        entityId: ticket.targetEntityId,
        detail: ticket.origin,
      });
      return false;
    }
    if (this.isTicketStale(ticket)) return false;
    if (isAuto && !this.isAutomaticCaptureAllowed(nowStart)) {
      if (nowStart < this.circuitOpenUntilMs) {
        this.emitDiagnostic('circuit_open', { timestampMs: nowStart });
      }
      return false;
    }

    const candidates = await this.selectCandidateFramesForTicket(ticket);
    if (this.isTicketStale(ticket) || candidates.length === 0) return false;

    for (const candidate of candidates) {
      if (!ticket.lockedFrameIds.has(candidate.frameId) && this.ringBuffer.lockFrame(candidate.frameId)) {
        ticket.lockedFrameIds.add(candidate.frameId);
      }
    }

    const liveCandidates = candidates.filter((c) => this.ringBuffer.getFrame(c.frameId) !== null);
    if (liveCandidates.length === 0 || this.isTicketStale(ticket)) return false;

    if (ticket.origin === 'silent_visual') {
      const passedTriage = await this.runStage1bSilentTriage(ticket, liveCandidates[0]!);
      if (!passedTriage) return false;
    }

    const groundEncodeOpts: EncodeRegionOptions =
      liveCandidates.length >= 3
        ? {
            maxWidth: VLM_GROUND_3_MAX_WIDTH,
            maxHeight: VLM_GROUND_3_MAX_HEIGHT,
            maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
          }
        : {
            maxWidth: VLM_GROUND_1_2_MAX_WIDTH,
            maxHeight: VLM_GROUND_1_2_MAX_HEIGHT,
            maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
          };

    const encodedInputs: VisualGroundingFrameInput[] = [];
    for (const candidate of liveCandidates) {
      const encoded = await this.encodeRegion(candidate, null, groundEncodeOpts);
      if (this.isTicketStale(ticket)) return false;
      encodedInputs.push({
        mimeType: encoded.mimeType,
        capturedAtMs: candidate.capturedAtMs,
        bytes: encoded.bytes,
      });
    }

    const primaryCandidate = liveCandidates[liveCandidates.length - 1]!;
    const activeEntitiesForVlm = this.selectHybridTop8Entities(ticket, primaryCandidate);
    const pointerHintRaw = this.tileTracker.getPointerHint(ticket.tCueMs);
    const pointerHintBox2d: ScreenCaptureBox2d | null = pointerHintRaw
      ? [pointerHintRaw[0], pointerHintRaw[1], pointerHintRaw[2], pointerHintRaw[3]]
      : null;
    const cueInput = this.buildTicketCueInput(ticket);

    const initialGroundRes = await this.callGroundVisualWithCircuit(
      {
        lectureId: ticket.lectureId,
        mode: 'ground',
        frames: encodedInputs,
        cue: cueInput,
        activeEntities: activeEntitiesForVlm,
        pointerHintBox2d,
      },
      ticket,
    );
    if (this.isTicketStale(ticket) || ticket.controller.signal.aborted) return false;

    const needsManualFallback =
      !initialGroundRes ||
      !initialGroundRes.isCapturableArtifact ||
      !initialGroundRes.visualAddsValue ||
      initialGroundRes.artifactType === 'none_noise';

    let resolvedGroundRes = initialGroundRes;
    if (needsManualFallback) {
      if (ticket.origin !== 'manual') {
        if (initialGroundRes) {
          this.emitDiagnostic('visual_adds_value_false', {
            timestampMs: this.clock(),
            frameId: liveCandidates[initialGroundRes.selectedFrameIndex]?.frameId,
          });
        }
        return false;
      }
      resolvedGroundRes = this.buildManualFallbackGroundResult(
        liveCandidates.length - 1,
        initialGroundRes,
      );
    }
    if (!resolvedGroundRes) return false;

    const chosenIdx = Math.max(0, Math.min(liveCandidates.length - 1, resolvedGroundRes.selectedFrameIndex));
    const chosenFrame = liveCandidates[chosenIdx]!;
    if (this.ringBuffer.getFrame(chosenFrame.frameId) === null) {
      this.emitDiagnostic('privacy_purged', {
        timestampMs: this.clock(),
        frameId: chosenFrame.frameId,
      });
      return false;
    }

    const stageBox: ScreenCaptureBox2d =
      normalizeBox2d(resolvedGroundRes.stageBox2d) ?? [
        FULL_STAGE_BOX_2D[0],
        FULL_STAGE_BOX_2D[1],
        FULL_STAGE_BOX_2D[2],
        FULL_STAGE_BOX_2D[3],
      ];
    const initialTargetBox: ScreenCaptureBox2d =
      normalizeBox2d(resolvedGroundRes.targetBox2d) ?? [...stageBox];

    const refined = await this.runOptionalZoomRefine({
      ticket,
      chosenFrame,
      stageBox,
      targetBox: initialTargetBox,
      groundRes: resolvedGroundRes,
      cueInput,
      activeEntitiesForVlm,
      pointerHintBox2d,
    });
    if (!refined) return false;
    const { groundRes, targetBox } = refined;

    const now = this.clock();
    let matchedEntity = needsManualFallback
      ? null
      : this.resolveMatchedEntity(ticket, groundRes, chosenFrame);
    if (!this.passesAntiSpamGates({ ticket, matchedEntity, groundRes, chosenFrame, targetBox, now })) {
      return false;
    }

    let expectedRevision: number | null = null;
    if (matchedEntity) {
      const liveBeforeStage = this.store
        .getBlocks(ticket.lectureId)
        .find((b) => b.id === matchedEntity!.blockId);
      if (
        !liveBeforeStage ||
        liveBeforeStage.status === 'user_locked' ||
        liveBeforeStage.status === 'retracted'
      ) {
        if (ticket.origin === 'manual') {
          matchedEntity = null;
        } else {
          this.emitDiagnostic('user_locked_cas_skip', {
            timestampMs: now,
            entityId: matchedEntity.entityId,
            detail: 'locked_before_stage',
          });
          return false;
        }
      } else {
        expectedRevision = liveBeforeStage.revision;
      }
    }

    return this.stageAndCommitCapture({
      ticket,
      matchedEntity,
      expectedRevision,
      groundRes,
      chosenFrame,
      stageBox,
      targetBox,
      now,
    });
  }

  private buildManualFallbackGroundResult(
    selectedFrameIndex: number,
    initialGroundRes: SmartCaptureGroundingResult | null,
  ): SmartCaptureGroundingResult {
    const fallbackStageBox: ScreenCaptureBox2d =
      (initialGroundRes && normalizeBox2d(initialGroundRes.stageBox2d)) ?? [
        FULL_STAGE_BOX_2D[0],
        FULL_STAGE_BOX_2D[1],
        FULL_STAGE_BOX_2D[2],
        FULL_STAGE_BOX_2D[3],
      ];
    const rawLabel = initialGroundRes?.canonicalLabel?.trim() ?? '';
    const canonicalLabel =
      rawLabel.length > 0 && !/^(?:none|noise|webcam|empty|blank|none_noise)$/i.test(rawLabel)
        ? rawLabel
        : 'Captured screen';
    return {
      selectedFrameIndex,
      isCapturableArtifact: true,
      visualAddsValue: true,
      artifactType: 'slide_summary',
      entityAction: 'create_new',
      matchedEntityId: null,
      canonicalLabel,
      contentState: 'reference',
      stageBox2d: fallbackStageBox,
      targetBox2d: [...fallbackStageBox],
      visibleItemsCount: 1,
      multiItemDisambiguation: null,
      ocrSummary: initialGroundRes?.ocrSummary?.trim() ?? '',
      needsZoomRefine: false,
      confidence: 1,
    };
  }

  private commitNewCaptureSynchronously(params: {
    ticket: CaptureTicket;
    entityId: string;
    groundRes: SmartCaptureGroundingResult;
    newRevision: ScreenCaptureRevision;
    chosenFrame: RingFrameEntry;
    roiPixels: { rgba: Uint8ClampedArray; width: number; height: number } | null;
    stagedAssetIds: string[];
    now: number;
  }): boolean {
    const {
      ticket,
      entityId,
      groundRes,
      newRevision,
      chosenFrame,
      roiPixels,
      stagedAssetIds,
      now,
    } = params;
    const utteranceTimestampMs = Math.max(0, Math.floor(ticket.tCueMs));
    const activeBlocks = this.store.getActiveBlocks(ticket.lectureId);

    // Ensure anchor still exists right beneath the referenced question/utterance block,
    // following supersededBy chains (max depth 5) if Consolidation retracted the anchor in-flight.
    let resolvedAfterBlockId: string | null = ticket.anchorBlockId
      ? this.resolveLiveNonCaptureBlockId(ticket.lectureId, ticket.anchorBlockId)
      : null;
    if (!resolvedAfterBlockId) {
      for (let i = activeBlocks.length - 1; i >= 0; i -= 1) {
        const b = activeBlocks[i]!;
        if (!isScreenCaptureBlock(b) && b.audioStartMs <= utteranceTimestampMs) {
          resolvedAfterBlockId = b.id;
          break;
        }
      }
      if (!resolvedAfterBlockId) {
        for (let i = activeBlocks.length - 1; i >= 0; i -= 1) {
          const b = activeBlocks[i]!;
          if (!isScreenCaptureBlock(b)) {
            resolvedAfterBlockId = b.id;
            break;
          }
        }
      }
    }

    const payload: ScreenCaptureBlockPayload = {
      schemaVersion: 1,
      entityId,
      artifactType: groundRes.artifactType as ScreenCaptureArtifactType,
      title: groundRes.canonicalLabel || 'Captured screen',
      ocrSummary: groundRes.ocrSummary || '',
      anchorBlockId: resolvedAfterBlockId,
      utteranceTimestampMs,
      revisions: [newRevision],
    };

    let serialized: string;
    try {
      serialized = serializeScreenCapturePayload(payload);
    } catch {
      void this.rollbackStagedAssets(stagedAssetIds);
      return false;
    }

    const blockId = `sc_${now}_${++this.blockSeq}`;
    const nextRevision = this.store.getRevision() + 1;
    const block: NoteBlock = {
      id: blockId,
      lectureId: ticket.lectureId,
      sortKey: '',
      type: 'code',
      contentMd: serialized,
      codeLang: SCREEN_CAPTURE_CODE_LANG,
      calloutKind: null,
      audioStartMs: utteranceTimestampMs,
      audioEndMs: Math.max(utteranceTimestampMs, chosenFrame.capturedAtMs),
      status: 'stable',
      supersededBy: null,
      revision: nextRevision,
      updatedAt: now,
    };

    const applied = this.store.applyBlockDeltas(ticket.lectureId, [
      {
        type: 'insert',
        afterBlockId: resolvedAfterBlockId,
        block,
      },
    ]);
    if (applied.length === 0) {
      void this.rollbackStagedAssets(stagedAssetIds);
      return false;
    }

    this.onBlockDeltas(ticket.lectureId, this.store.getRevision(), applied);

    const committedBlock = applied[0]?.type === 'insert' ? applied[0].block : block;
    const tracked: TrackedEntity = {
      entityId,
      blockId: committedBlock.id,
      artifactType: payload.artifactType,
      canonicalLabel: payload.title,
      ocrSummary: payload.ocrSummary,
      lastDHash: chosenFrame.dHash.toLowerCase(),
      lastPHash: chosenFrame.pHash.toLowerCase(),
      lastGray320x180: chosenFrame.gray320x180,
      lastStageBox2d: [...newRevision.stageBox2d],
      lastTargetBox2d: [...newRevision.targetBox2d],
      lastCommittedRevision: committedBlock.revision,
      lastCommittedAtMs: now,
      lastSeenAtMs: now,
      lastUnfoldingUpgradeAtMs: now,
      lastPreErasureAtMs: null,
      unfoldingPendingSinceMs: null,
      lastInkRatio: 0,
    };
    this.activeEntities.set(entityId, tracked);

    if (roiPixels && roiPixels.width > 0 && roiPixels.height > 0) {
      const m = this.tileTracker.registerEntityRoi(
        entityId,
        newRevision.targetBox2d,
        roiPixels.rgba,
        roiPixels.width,
        roiPixels.height,
        chosenFrame.capturedAtMs,
      );
      tracked.lastInkRatio = m.foregroundInkRatio;
    }
    this.tileTracker.markCurrentSceneCommitted();

    if (ticket.origin !== 'manual' && ticket.origin !== 'pre_erasure') {
      this.spendAutomaticBudget(now);
    }
    this.capturedCount += 1;
    this.lastCapturedAtMs = now;
    this.emitDiagnostic(ticket.origin === 'manual' ? 'manual_snap' : 'capture_committed', {
      timestampMs: now,
      entityId,
      frameId: chosenFrame.frameId,
    });
    this.publishStatus();
    return true;
  }

  private buildUpdatedSlotRevision(rev: ScreenCaptureRevision, isThirdSlot: boolean): ScreenCaptureRevision {
    if (!isThirdSlot) return rev;
    const adjustedState =
      rev.state === 'prompt' || rev.state === 'reference' ? 'corrected' : rev.state;
    return { ...rev, state: adjustedState };
  }

  private applyRevisionEvolutionSlot(
    existingPayload: ScreenCaptureBlockPayload,
    ticket: CaptureTicket,
    groundRes: SmartCaptureGroundingResult,
    newRevision: ScreenCaptureRevision,
  ): {
    nextRevisions: ScreenCaptureRevision[];
    replacedAssetIds: string[];
    eventCode: SmartCaptureDiagnosticCode;
    nextUtteranceTs: number;
  } {
    const nextRevisions = [...existingPayload.revisions];
    const replacedAssetIds: string[] = [];
    let eventCode: SmartCaptureDiagnosticCode = 'capture_upgraded';
    let nextUtteranceTs = existingPayload.utteranceTimestampMs;

    const hasRollingUnfoldingSlot =
      nextRevisions.length === 2 && nextRevisions[1]!.state === 'partial';
    const canAppendFirstFollowUp =
      nextRevisions.length === 1 &&
      (groundRes.entityAction === 'append_revision' ||
        ticket.origin === 'pre_erasure' ||
        ticket.origin === 'unfolding_upgrade');
    const canAppendThirdSlot =
      nextRevisions.length === 2 &&
      !hasRollingUnfoldingSlot &&
      groundRes.entityAction === 'append_revision';

    if (canAppendFirstFollowUp || canAppendThirdSlot) {
      const isThirdSlot = nextRevisions.length === 2;
      nextRevisions.push(this.buildUpdatedSlotRevision(newRevision, isThirdSlot));
      eventCode = 'capture_appended';
      if (isThirdSlot) {
        nextUtteranceTs = Math.max(existingPayload.utteranceTimestampMs, Math.floor(ticket.tCueMs));
      }
      return { nextRevisions, replacedAssetIds, eventCode, nextUtteranceTs };
    }

    let replaceIdx = 0;
    if (nextRevisions.length >= 2) {
      replaceIdx =
        groundRes.entityAction === 'upgrade_inplace' && nextRevisions.length === 2
          ? 1
          : nextRevisions.length - 1;
    }
    const oldRev = nextRevisions[replaceIdx]!;
    replacedAssetIds.push(oldRev.cropAssetRef);
    if (oldRev.fullStageAssetRef) replacedAssetIds.push(oldRev.fullStageAssetRef);
    nextRevisions[replaceIdx] = this.buildUpdatedSlotRevision(newRevision, replaceIdx === 2);
    if (replaceIdx === 2) {
      nextUtteranceTs = Math.max(existingPayload.utteranceTimestampMs, Math.floor(ticket.tCueMs));
    }
    return { nextRevisions, replacedAssetIds, eventCode, nextUtteranceTs };
  }

  /**
   * Performs ZERO awaits between synchronous CAS validation (`live.status !== 'user_locked'
   * && live.status !== 'retracted' && live.revision === expectedRevision`) and committing
   * `applyBlockDeltas` + `onBlockDeltas`. Rolls back staged IDB blobs immediately if CAS fails.
   */
  private commitEntityEvolutionSynchronously(params: {
    ticket: CaptureTicket;
    entity: TrackedEntity;
    expectedRevision: number;
    groundRes: SmartCaptureGroundingResult;
    newRevision: ScreenCaptureRevision;
    chosenFrame: RingFrameEntry;
    stagedAssetIds: string[];
    now: number;
  }): boolean {
    const {
      ticket,
      entity,
      expectedRevision,
      groundRes,
      newRevision,
      chosenFrame,
      stagedAssetIds,
      now,
    } = params;

    // SYNCHRONOUS CAS CHECK (ZERO awaits before applyBlockDeltas!)
    const live = this.store.getBlocks(ticket.lectureId).find((b) => b.id === entity.blockId);
    if (
      !live ||
      live.status === 'user_locked' ||
      live.status === 'retracted' ||
      live.revision !== expectedRevision ||
      live.revision !== entity.lastCommittedRevision
    ) {
      void this.rollbackStagedAssets(stagedAssetIds);
      this.emitDiagnostic('user_locked_cas_skip', {
        timestampMs: now,
        entityId: entity.entityId,
        frameId: chosenFrame.frameId,
      });
      return false;
    }

    const existingPayload = parseScreenCapturePayload(live.contentMd);
    if (!existingPayload || existingPayload.redacted === true) {
      void this.rollbackStagedAssets(stagedAssetIds);
      this.emitDiagnostic('user_locked_cas_skip', {
        timestampMs: now,
        entityId: entity.entityId,
        frameId: chosenFrame.frameId,
        detail: 'redacted_or_invalid',
      });
      return false;
    }

    const { nextRevisions, replacedAssetIds, eventCode, nextUtteranceTs } =
      this.applyRevisionEvolutionSlot(existingPayload, ticket, groundRes, newRevision);

    const updatedPayload: ScreenCaptureBlockPayload = {
      ...existingPayload,
      title: groundRes.canonicalLabel || existingPayload.title,
      ocrSummary: groundRes.ocrSummary || existingPayload.ocrSummary,
      utteranceTimestampMs: nextUtteranceTs,
      revisions: nextRevisions.slice(0, MAX_SCREEN_CAPTURE_REVISIONS),
    };

    let serialized: string;
    try {
      serialized = serializeScreenCapturePayload(updatedPayload);
    } catch {
      void this.rollbackStagedAssets(stagedAssetIds);
      return false;
    }

    const updatedBlock: NoteBlock = {
      ...live,
      contentMd: serialized,
      audioEndMs: Math.max(live.audioEndMs, chosenFrame.capturedAtMs, nextUtteranceTs),
      revision: this.store.getRevision() + 1,
      updatedAt: now,
    };

    const applied = this.store.applyBlockDeltas(ticket.lectureId, [
      {
        type: 'update',
        block: updatedBlock,
      },
    ]);
    if (applied.length === 0) {
      void this.rollbackStagedAssets(stagedAssetIds);
      this.emitDiagnostic('user_locked_cas_skip', {
        timestampMs: now,
        entityId: entity.entityId,
        frameId: chosenFrame.frameId,
      });
      return false;
    }

    this.onBlockDeltas(ticket.lectureId, this.store.getRevision(), applied);

    // Clean up replaced old revision IDB assets after commit succeeds
    if (replacedAssetIds.length > 0) {
      void this.rollbackStagedAssets(replacedAssetIds);
    }

    const committedBlock = applied[0]?.type === 'update' ? applied[0].block : updatedBlock;
    entity.canonicalLabel = updatedPayload.title;
    entity.ocrSummary = updatedPayload.ocrSummary;
    entity.lastDHash = chosenFrame.dHash.toLowerCase();
    entity.lastPHash = chosenFrame.pHash.toLowerCase();
    entity.lastGray320x180 = chosenFrame.gray320x180;
    entity.lastStageBox2d = [...newRevision.stageBox2d];
    entity.lastTargetBox2d = [...newRevision.targetBox2d];
    entity.lastCommittedRevision = committedBlock.revision;
    entity.lastCommittedAtMs = now;
    entity.lastSeenAtMs = now;
    if (ticket.origin === 'unfolding_upgrade') {
      entity.lastUnfoldingUpgradeAtMs = now;
    }
    this.tileTracker.commitEntityRoiBaseline(entity.entityId, entity.lastInkRatio);
    this.tileTracker.markCurrentSceneCommitted();

    if (ticket.origin !== 'manual' && ticket.origin !== 'pre_erasure') {
      this.spendAutomaticBudget(now);
    }
    this.lastCapturedAtMs = now;
    this.emitDiagnostic(eventCode, {
      timestampMs: now,
      entityId: entity.entityId,
      frameId: chosenFrame.frameId,
    });
    this.publishStatus();
    return true;
  }

  // -------------------------------------------------------------------------
  // Private: Retroactive Alignment, Hybrid Top-8, Circuit Breaker & Budget
  // -------------------------------------------------------------------------

  private async selectCandidateFramesForTicket(ticket: CaptureTicket): Promise<RingFrameEntry[]> {
    if (ticket.pinnedFrameId) {
      const pinned = this.ringBuffer.getFrame(ticket.pinnedFrameId);
      return pinned ? [pinned] : [];
    }

    // Speech-cue retroactive alignment inside 90s ring buffer + 12-scene stack FIRST
    const winStart = ticket.hasExactCaptionTs
      ? Math.max(0, ticket.tCueMs - RETROACTIVE_LOOKBACK_MS)
      : Math.max(
          0,
          Math.min(
            ticket.tCueMs - RETROACTIVE_LOOKBACK_MS,
            (ticket.chunkStartMs ?? ticket.tCueMs) - CHUNK_FALLBACK_PAD_MS,
          ),
        );
    const winEnd = ticket.hasExactCaptionTs
      ? ticket.tCueMs + RETROACTIVE_LOOKAHEAD_MS
      : Math.max(
          ticket.tCueMs + RETROACTIVE_LOOKAHEAD_MS,
          (ticket.chunkEndMs ?? ticket.tCueMs) + CHUNK_FALLBACK_PAD_MS,
        );

    let candidates = this.ringBuffer.pickCandidateScenes(winStart, winEnd, 3);

    // Forward-wait ONLY when nowTimeline < t_cue + 8s AND (upcoming cue without post-cue settled frame, OR no frame yet / motion active)
    const forwardDeadline = ticket.tCueMs + FORWARD_WAIT_CAP_MS;
    const isUpcoming = ticket.cue?.temporalHint === 'upcoming';
    const hasPostCueFrame = (list: readonly RingFrameEntry[]): boolean =>
      list.some((f) => f.capturedAtMs >= ticket.tCueMs);

    let waitIterations = 0;
    const maxForwardWaits = Math.ceil(FORWARD_WAIT_CAP_MS / FORWARD_WAIT_STEP_MS) + 1;
    while (
      waitIterations < maxForwardWaits &&
      !this.isTicketStale(ticket) &&
      this.nowTimelineMs() < forwardDeadline &&
      (candidates.length === 0 ||
        !this.lastFrameWasSettled ||
        (isUpcoming && !hasPostCueFrame(candidates)))
    ) {
      const beforeSleepMs = this.nowTimelineMs();
      const waitMs = Math.min(
        FORWARD_WAIT_STEP_MS,
        Math.max(50, forwardDeadline - beforeSleepMs),
      );
      waitIterations += 1;
      await this.sleepImpl(waitMs, ticket.controller.signal);
      if (this.isTicketStale(ticket)) return [];
      candidates = this.ringBuffer.pickCandidateScenes(
        winStart,
        Math.max(winEnd, this.nowTimelineMs()),
        3,
      );
      if (this.nowTimelineMs() <= beforeSleepMs) {
        break;
      }
      if (
        candidates.length > 0 &&
        this.lastFrameWasSettled &&
        (!isUpcoming || hasPostCueFrame(candidates))
      ) {
        break;
      }
    }

    if (candidates.length === 0) {
      const latest = this.ringBuffer.getLatestFrame();
      if (latest && latest.capturedAtMs >= winStart - 5_000) {
        candidates = [latest];
      }
    }

    // Refine single-plateau ordering with scoreCandidateFrames when RGBA buffers are present
    if (candidates.length >= 2 && candidates.every((c) => Boolean(c.rgba))) {
      const scored = scoreCandidateFrames(
        candidates.map((c) => ({
          frameId: c.frameId,
          capturedAtMs: c.capturedAtMs,
          rgba: c.rgba!,
          width: c.width,
          height: c.height,
          nonChatterMad: c.nonChatterMad,
        })),
      );
      const scoreById = new Map<string, number>(
        scored.filter((s) => s.frameId).map((s) => [s.frameId!, s.score]),
      );
      candidates = [...candidates].sort(
        (a, b) => (scoreById.get(b.frameId) ?? 0) - (scoreById.get(a.frameId) ?? 0),
      );
    }

    return candidates.slice(0, 3);
  }

  /**
   * Selects up to 8 active entities for Stage 3 using Hybrid Top-8:
   * - 4 most recently seen/updated entities
   * - 4 best lexical + perceptual dHash matches from the remaining full-session entities
   * Guarantees revisiting e.g. Question 2 ten minutes later still resolves `matchedEntityId`.
   */
  private selectHybridTop8Entities(
    ticket: CaptureTicket,
    candidateFrame: RingFrameEntry,
  ): VisualGroundingActiveEntityInput[] {
    if (this.activeEntities.size === 0) return [];
    const all = this.pruneAndCollectLiveActiveEntities(ticket.lectureId);
    if (all.length === 0) return [];
    const chosen: TrackedEntity[] = [];
    const chosenIds = new Set<string>();

    // Always include explicit targetEntityId first if present and still live
    if (ticket.targetEntityId) {
      const explicit = this.activeEntities.get(ticket.targetEntityId);
      if (explicit) {
        chosen.push(explicit);
        chosenIds.add(explicit.entityId);
      }
    }

    // 4 most recent entities
    const byRecency = [...all].sort((a, b) => b.lastSeenAtMs - a.lastSeenAtMs);
    for (const entity of byRecency) {
      if (chosen.length >= ACTIVE_ENTITY_TOP_RECENT) break;
      if (chosenIds.has(entity.entityId)) continue;
      chosen.push(entity);
      chosenIds.add(entity.entityId);
    }

    // 4 best lexical + perceptual dHash matches from remaining full-session entities
    const remaining = all.filter((e) => !chosenIds.has(e.entityId));
    if (remaining.length > 0 && chosen.length < MAX_ACTIVE_ENTITIES_FOR_VLM) {
      const queryText = `${ticket.cue?.targetRef ?? ''} ${ticket.transcript ?? ''}`.trim();
      const scored = remaining
        .map((entity) => {
          const lexical = queryText
            ? computeTokenJaccard(queryText, `${entity.canonicalLabel} ${entity.ocrSummary}`)
            : 0;
          const dHashSim = Math.max(
            0,
            1 - hammingDistance64(candidateFrame.dHash, entity.lastDHash) / 64,
          );
          return {
            entity,
            score: lexical * 0.65 + dHashSim * 0.35,
          };
        })
        .sort((a, b) => b.score - a.score);

      for (const item of scored) {
        if (chosen.length >= ACTIVE_ENTITY_TOP_RECENT + ACTIVE_ENTITY_TOP_MATCHED) break;
        chosen.push(item.entity);
        chosenIds.add(item.entity.entityId);
      }
    }

    return chosen.slice(0, MAX_ACTIVE_ENTITIES_FOR_VLM).map((e) => ({
      entityId: e.entityId,
      artifactType: e.artifactType,
      canonicalLabel: e.canonicalLabel,
    }));
  }

  private resolveMatchedEntity(
    ticket: CaptureTicket,
    groundRes: SmartCaptureGroundingResult,
    frame: RingFrameEntry,
  ): TrackedEntity | null {
    if (groundRes.matchedEntityId) {
      const direct = this.activeEntities.get(groundRes.matchedEntityId);
      if (direct) return direct;
    }
    if (ticket.targetEntityId) {
      const explicit = this.activeEntities.get(ticket.targetEntityId);
      if (explicit) return explicit;
    }
    // Exact canonical label match with close perceptual hash acts as L2 entity guard
    const normLabel = groundRes.canonicalLabel.trim().toLowerCase();
    if (normLabel) {
      for (const entity of this.activeEntities.values()) {
        if (
          entity.canonicalLabel.trim().toLowerCase() === normLabel &&
          hammingDistance64(entity.lastDHash, frame.dHash) <= 12
        ) {
          return entity;
        }
      }
    }
    return null;
  }

  private getMostRecentEntity(): TrackedEntity | null {
    let latest: TrackedEntity | null = null;
    for (const entity of this.activeEntities.values()) {
      if (!latest || entity.lastCommittedAtMs > latest.lastCommittedAtMs) {
        latest = entity;
      }
    }
    return latest;
  }

  private pickClosestClearFrame(
    frames: readonly RingFrameEntry[],
    targetMs: number,
  ): RingFrameEntry | null {
    if (frames.length === 0) return null;
    let best = frames[0]!;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const f of frames) {
      const distPenalty = Math.abs(f.capturedAtMs - targetMs) / 5_000;
      const score = f.qSharp * 0.55 + f.qStable * 0.3 + f.dText * 0.15 - distPenalty * 0.35;
      if (score > bestScore) {
        bestScore = score;
        best = f;
      }
    }
    return best;
  }

  private async callGroundVisualWithCircuit(
    request: SmartCaptureGroundingRequest,
    ticket: CaptureTicket,
  ): Promise<SmartCaptureGroundingResult | null> {
    let timeoutMs = this.autoVisionTimeoutMs;
    if (ticket.origin === 'manual') {
      timeoutMs = this.manualVisionTimeoutMs;
    } else if (request.mode === 'triage') {
      timeoutMs = this.triageVisionTimeoutMs;
    }

    const callController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onTicketAbort = () => {
      callController.abort(ticket.controller.signal.reason);
    };
    if (ticket.controller.signal.aborted) {
      callController.abort(ticket.controller.signal.reason);
    } else {
      ticket.controller.signal.addEventListener('abort', onTicketAbort, { once: true });
    }

    let onCallAbort: (() => void) | null = null;
    try {
      const abortOrTimeoutPromise = new Promise<never>((_resolve, reject) => {
        const failWithAbort = () => {
          const err = new Error(timedOut ? 'vision_grounding_timeout' : 'vision_grounding_aborted');
          err.name = timedOut ? 'TimeoutError' : 'AbortError';
          reject(err);
        };
        onCallAbort = failWithAbort;
        if (callController.signal.aborted) {
          failWithAbort();
          return;
        }
        callController.signal.addEventListener('abort', failWithAbort, { once: true });
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error('vision_grounding_timeout');
          err.name = 'TimeoutError';
          callController.abort(err);
        }, timeoutMs);
      });
      const groundPromise = Promise.resolve(this.groundVisual(request, callController.signal));
      // Prevent unhandled rejection if groundVisual rejects after abort/timeout wins the race.
      void groundPromise.catch(() => undefined);
      const res = await Promise.race([groundPromise, abortOrTimeoutPromise]);
      if (!this.isTicketStale(ticket)) {
        this.consecutiveVisionErrors = 0;
        if (this.circuitOpenUntilMs > 0) {
          this.circuitOpenUntilMs = 0;
          this.publishStatus();
        }
      }
      return res;
    } catch (err) {
      if (!timedOut && (ticket.controller.signal.aborted || isAbortError(err))) {
        return null;
      }
      this.recordVisionError();
      return null;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (onCallAbort) {
        callController.signal.removeEventListener('abort', onCallAbort);
      }
      ticket.controller.signal.removeEventListener('abort', onTicketAbort);
    }
  }

  private recordVisionError(): void {
    this.consecutiveVisionErrors += 1;
    if (this.consecutiveVisionErrors >= MAX_VISION_CIRCUIT_ERRORS) {
      const now = this.clock();
      this.circuitOpenUntilMs = now + VISION_CIRCUIT_PAUSE_MS;
      this.emitDiagnostic('circuit_open', {
        timestampMs: now,
        detail: `errors=${this.consecutiveVisionErrors}`,
      });
      this.publishStatus();
    }
  }

  private refillTokens(nowMs: number): void {
    if (nowMs <= this.lastTokenRefillAtMs) return;
    const elapsed = nowMs - this.lastTokenRefillAtMs;
    const gained = Math.floor(elapsed / TOKEN_BUCKET_REFILL_MS);
    if (gained > 0) {
      this.tokens = Math.min(TOKEN_BUCKET_BURST, this.tokens + gained);
      this.lastTokenRefillAtMs += gained * TOKEN_BUCKET_REFILL_MS;
    }
  }

  private pruneHourlyTimestamps(nowMs: number): void {
    const cutoff = nowMs - HOURLY_WINDOW_MS;
    while (
      this.hourlyAutoCommitTimestamps.length > 0 &&
      this.hourlyAutoCommitTimestamps[0]! < cutoff
    ) {
      this.hourlyAutoCommitTimestamps.shift();
    }
  }

  private canSpendAutomaticBudget(confidence: number, nowMs: number): boolean {
    this.refillTokens(nowMs);
    this.pruneHourlyTimestamps(nowMs);

    if (this.hourlyAutoCommitTimestamps.length >= HOURLY_CAPTURE_CAP) {
      return false;
    }
    if (this.tokens < 1) {
      return false;
    }
    const highPressure =
      this.hourlyAutoCommitTimestamps.length >= HIGH_PRESSURE_HOURLY_COUNT || this.tokens <= 1;
    const minConfidence = highPressure
      ? HIGH_PRESSURE_CONFIDENCE_THRESHOLD
      : BASE_CONFIDENCE_THRESHOLD;
    return confidence >= minConfidence;
  }

  private spendAutomaticBudget(nowMs: number): void {
    this.refillTokens(nowMs);
    this.pruneHourlyTimestamps(nowMs);
    this.tokens = Math.max(0, this.tokens - 1);
    this.hourlyAutoCommitTimestamps.push(nowMs);
  }

  private isHashDismissed(dHash: string, nowMs: number): boolean {
    for (let i = this.dismissedHashes.length - 1; i >= 0; i -= 1) {
      if (this.dismissedHashes[i]!.expiresAtMs <= nowMs) {
        this.dismissedHashes.splice(i, 1);
      }
    }
    const clean = dHash.trim().toLowerCase();
    return this.dismissedHashes.some((entry) => hammingDistance64(entry.dHash, clean) <= 6);
  }

  private async rollbackStagedAssets(assetIds: readonly string[]): Promise<void> {
    if (assetIds.length === 0) return;
    await this.storage.deleteScreenCaptureAssets(assetIds).catch(() => undefined);
  }

  private teardownCurrentSession(): void {
    const wasActive = this.activeLectureId !== null;
    this.sessionGeneration += 1;
    this.externalCaptureEpoch += 1;
    this.pendingExternalFrame = null;
    this.externalDecodeInFlight = false;
    this.externalDecodePromise = null;
    this.sessionController?.abort();
    this.sessionController = null;

    if (this.externalClockTimer !== null) {
      clearInterval(this.externalClockTimer);
      this.externalClockTimer = null;
    }

    if (this.sampler) {
      try {
        this.sampler.stop();
      } catch {
        // Ignore teardown errors
      }
      this.sampler = null;
    }

    while (this.pendingQueue.length > 0) {
      const dropped = this.pendingQueue.shift()!;
      this.abortAndReleaseTicket(dropped);
    }
    if (this.activeTicket) {
      this.activeTicket.controller.abort();
      this.releaseTicketLocks(this.activeTicket);
      this.activeTicket = null;
    }

    this.activeLectureId = null;
    this.displaySurface = 'unknown';
    this.isMeetingTabTrack = false;
    this.activeVisualSource = 'display_media';
    this.sameTabState = 'unknown';
    this.hardTabMismatch = false;
    this.consecutiveCorrMismatches = 0;
    this.lastExternalActivityWallMs = 0;
    this.recentDisplayGrays.length = 0;
    if (wasActive) {
      this.extensionAdPlaying = false;
      this.extensionPresenting = null;
      this.extensionProvider = null;
      this.extensionStageSource = null;
      this.extensionVideoOrCallKey = null;
    }
    this.paused = false;
    this.activeEntities.clear();
    this.dismissedEntities.clear();
    this.dismissedHashes.length = 0;
    this.meetCaptions.length = 0;
    this.ringBuffer.clear();
    this.tileTracker.reset();
    this.lastSettledStartMs = null;
    this.lastFrameWasSettled = false;
  }

  private emitDiagnostic(
    code: SmartCaptureDiagnosticCode,
    extra?: { timestampMs?: number; entityId?: string; frameId?: string; detail?: string },
  ): void {
    if (!this.onDiagnosticEvent) return;
    this.onDiagnosticEvent({
      code,
      timestampMs: extra?.timestampMs ?? this.clock(),
      ...(this.activeLectureId ? { lectureId: this.activeLectureId } : {}),
      ...(extra?.entityId ? { entityId: extra.entityId } : {}),
      ...(extra?.frameId ? { frameId: extra.frameId } : {}),
      ...(extra?.detail ? { detail: extra.detail } : {}),
    });
  }

  private computeStatusSnapshot(): SmartCaptureStatusSnapshot {
    if (!this.activeLectureId || this.disposed) {
      return { ...DEFAULT_SMART_CAPTURE_STATUS };
    }
    const now = this.clock();
    let mode: SmartCaptureStatusMode = 'active';
    let statusMessage = 'Watching shared screen for key questions';

    if (this.displaySurface === 'monitor') {
      mode = 'monitor_manual_only';
      statusMessage = 'Full screen shared: use Snap Now to capture';
    } else if (this.paused) {
      mode = 'paused';
      statusMessage = 'Capture paused';
    } else if (now < this.circuitOpenUntilMs) {
      mode = 'circuit_open';
      statusMessage = 'Screen capture temporarily paused';
    } else if (this.extensionAdPlaying && (this.sampler === null || this.isMeetingTabTrack)) {
      mode = 'paused';
      statusMessage = 'Paused during ad';
    } else if (this.extensionPresenting === false && this.isMeetingTabTrack) {
      mode = 'paused';
      statusMessage = 'Waiting for shared presentation';
    }

    return {
      available: true,
      mode,
      paused: this.paused,
      displaySurface: this.displaySurface,
      capturing: this.activeTicket !== null,
      capturedCount: this.capturedCount,
      lastCapturedAtMs: this.lastCapturedAtMs,
      statusMessage,
    };
  }

  private publishStatus(): void {
    const next = this.computeStatusSnapshot();
    const prev = this.statusSnapshot;
    if (
      prev.available === next.available &&
      prev.mode === next.mode &&
      prev.paused === next.paused &&
      prev.displaySurface === next.displaySurface &&
      prev.capturing === next.capturing &&
      prev.capturedCount === next.capturedCount &&
      prev.lastCapturedAtMs === next.lastCapturedAtMs &&
      prev.statusMessage === next.statusMessage
    ) {
      return;
    }
    this.statusSnapshot = next;
    this.onStatusChange?.(next);
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }
}
