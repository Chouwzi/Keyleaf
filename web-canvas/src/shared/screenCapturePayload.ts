import type { NoteBlock } from '../bridge-client/types';

export const SCREEN_CAPTURE_CODE_LANG = 'screen_capture' as const;
export const SCREEN_CAPTURE_SCHEMA_VERSION = 1 as const;
export const MAX_SCREEN_CAPTURE_REVISIONS = 3;
export const SCREEN_CAPTURE_BOX_MAX = 1000;
export const SCREEN_CAPTURE_MAX_TITLE_CHARS = 180;
export const SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS = 320;
export const SCREEN_CAPTURE_REDACTED_TITLE = 'Blurred screen capture';
export const SCREEN_CAPTURE_REDACTION_IOU_THRESHOLD = 0.7;
export const SCREEN_CAPTURE_REDACTION_COORD_TOLERANCE = 20;
export const MAX_SCREEN_CAPTURE_IMAGE_DIMENSION = 4096;

const MAX_RAW_PAYLOAD_CHARS = 64_000;
const MAX_ID_CHARS = 128;
const MAX_RIFF_CHUNKS = 16;
const DHASH_HEX_RE = /^[0-9a-fA-F]{16}$/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type ScreenCaptureImageMimeType = 'image/webp' | 'image/jpeg';

export interface EncodedImageDimensions {
  readonly width: number;
  readonly height: number;
}

export type VisualGroundingMode = 'triage' | 'ground';
export type VisualGroundingEntityAction =
  | 'create_new'
  | 'noop_duplicate'
  | 'upgrade_inplace'
  | 'append_revision';

export const VALID_VISUAL_GROUNDING_ENTITY_ACTIONS: ReadonlySet<VisualGroundingEntityAction> =
  new Set(['create_new', 'noop_duplicate', 'upgrade_inplace', 'append_revision']);

export interface VisualGroundingFrameInput {
  mimeType: ScreenCaptureImageMimeType;
  capturedAtMs: number;
  bytes?: Uint8Array;
  base64?: string;
}

export interface VisualGroundingCueInput {
  intent?: VisualCueIntent;
  targetRef?: string;
  transcriptSnippet?: string;
}

export interface VisualGroundingActiveEntityInput {
  entityId: string;
  artifactType: ScreenCaptureArtifactType;
  canonicalLabel: string;
}

export interface VisualGroundingRequestBase {
  lectureId: string;
  mode: VisualGroundingMode;
  frames: readonly VisualGroundingFrameInput[];
  cue?: VisualGroundingCueInput;
  activeEntities?: readonly VisualGroundingActiveEntityInput[];
  pointerHintBox2d?: ScreenCaptureBox2d | null;
}

export interface VisualGroundingResultBase {
  selectedFrameIndex: number;
  isCapturableArtifact: boolean;
  visualAddsValue: boolean;
  artifactType: ScreenCaptureVlmArtifactType;
  entityAction: VisualGroundingEntityAction;
  matchedEntityId: string | null;
  canonicalLabel: string;
  contentState: ScreenCaptureRevisionState;
  stageBox2d: ScreenCaptureBox2d | null;
  targetBox2d: ScreenCaptureBox2d | null;
  visibleItemsCount: number;
  multiItemDisambiguation: string | null;
  ocrSummary: string;
  needsZoomRefine: boolean;
  confidence: number;
}

export type ScreenCaptureBox2d = [number, number, number, number];

export type ScreenCaptureArtifactType =
  | 'question_exercise'
  | 'quiz_poll'
  | 'diagram_chart'
  | 'code_block'
  | 'math_derivation'
  | 'table_data'
  | 'slide_summary';

export type ScreenCaptureVlmArtifactType = ScreenCaptureArtifactType | 'none_noise';

export type ScreenCaptureRevisionState =
  | 'prompt'
  | 'partial'
  | 'solved_annotated'
  | 'corrected'
  | 'reference';

export const VALID_SCREEN_CAPTURE_ARTIFACT_TYPES: ReadonlySet<ScreenCaptureArtifactType> = new Set([
  'question_exercise',
  'quiz_poll',
  'diagram_chart',
  'code_block',
  'math_derivation',
  'table_data',
  'slide_summary',
]);

export const VALID_SCREEN_CAPTURE_REVISION_STATES: ReadonlySet<ScreenCaptureRevisionState> = new Set([
  'prompt',
  'partial',
  'solved_annotated',
  'corrected',
  'reference',
]);

export const SCREEN_CAPTURE_REVISION_LABELS = ['Problem', 'Solved', 'Updated'] as const;
export type ScreenCaptureRevisionLabel = (typeof SCREEN_CAPTURE_REVISION_LABELS)[number];

export interface ScreenCaptureRevision {
  revId: string;
  state: ScreenCaptureRevisionState;
  capturedAtMs: number;
  cropAssetRef: string;
  fullStageAssetRef?: string;
  stageBox2d: ScreenCaptureBox2d;
  targetBox2d: ScreenCaptureBox2d;
  dHash: string;
  clarityScore: number;
  confidence: number;
}

export interface ScreenCaptureBlockPayload {
  schemaVersion: 1;
  entityId: string;
  artifactType: ScreenCaptureArtifactType;
  title: string;
  ocrSummary: string;
  redacted?: boolean;
  anchorBlockId: string | null;
  utteranceTimestampMs: number;
  revisions: ScreenCaptureRevision[];
}

export type ScreenCaptureAssetRole = 'crop' | 'full_stage';

export interface ScreenCaptureAssetMeta {
  id: string;
  lectureId: string;
  entityId: string;
  revId: string;
  role: ScreenCaptureAssetRole;
  mimeType: 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
  byteLength: number;
  createdAt: number;
  syncedAt: number | null;
}

export type ScreenCaptureAssetFile = ScreenCaptureAssetMeta & {
  bytes: ArrayBuffer;
};

export type VisualCueIntent =
  | 'question_exercise'
  | 'visual_deixis'
  | 'reference_artifact'
  | 'state_milestone';

export type VisualCueTemporalHint = 'past' | 'now' | 'upcoming';

export interface VisualCue {
  intent: VisualCueIntent;
  targetRef: string;
  temporalHint: VisualCueTemporalHint;
  anchorBlockAlias?: string | null;
  utteranceOffsetMs?: number;
  confidence: number;
}

export const VALID_VISUAL_CUE_INTENTS: ReadonlySet<VisualCueIntent> = new Set([
  'question_exercise',
  'visual_deixis',
  'reference_artifact',
  'state_milestone',
]);

export const VALID_VISUAL_CUE_TEMPORAL_HINTS: ReadonlySet<VisualCueTemporalHint> = new Set([
  'past',
  'now',
  'upcoming',
]);

export type SmartCaptureDisplaySurface =
  | 'browser'
  | 'window'
  | 'monitor'
  | 'application'
  | 'unknown';

export type SmartCaptureStatusMode =
  | 'inactive'
  | 'active'
  | 'paused'
  | 'monitor_manual_only'
  | 'circuit_open';

export interface SmartCaptureStatusSnapshot {
  available: boolean;
  mode: SmartCaptureStatusMode;
  paused: boolean;
  displaySurface: SmartCaptureDisplaySurface;
  capturing: boolean;
  capturedCount: number;
  lastCapturedAtMs: number | null;
  statusMessage: string;
}

export const DEFAULT_SMART_CAPTURE_STATUS: SmartCaptureStatusSnapshot = {
  available: false,
  mode: 'inactive',
  paused: false,
  displaySurface: 'unknown',
  capturing: false,
  capturedCount: 0,
  lastCapturedAtMs: null,
  statusMessage: 'No shared screen active right now',
};

export type SmartCaptureDiagnosticCode =
  | 'monitor_auto_blocked'
  | 'l1_hash_dup'
  | 'l2_entity_dup'
  | 'l3_cooldown'
  | 'token_bucket'
  | 'chatter_mask'
  | 'low_d_text'
  | 'visual_adds_value_false'
  | 'circuit_open'
  | 'privacy_purged'
  | 'user_locked_cas_skip'
  | 'scene_settled'
  | 'pre_erasure_alert'
  | 'capture_committed'
  | 'capture_upgraded'
  | 'capture_appended'
  | 'manual_snap';

export interface SmartCaptureDiagnosticEvent {
  code: SmartCaptureDiagnosticCode;
  timestampMs: number;
  lectureId?: string;
  entityId?: string;
  frameId?: string;
  detail?: string;
}

export interface ScreenCaptureExportSummary {
  title: string;
  summary: string;
  redacted: boolean;
}

export function sanitizeCaptureInlineText(raw: string, maxChars: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\u2014/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

const sanitizeInlineText = sanitizeCaptureInlineText;

export function hasWebpMagicBytes(bytes: Uint8Array | null | undefined): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

export function hasJpegMagicBytes(bytes: Uint8Array | null | undefined): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 3) return false;
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export function hasValidCaptureImageMagic(
  bytes: Uint8Array | null | undefined,
  mimeType: string | undefined,
): boolean {
  if (mimeType === 'image/webp') return hasWebpMagicBytes(bytes);
  if (mimeType === 'image/jpeg') return hasJpegMagicBytes(bytes);
  return false;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readWebpChunkDimensions(
  bytes: Uint8Array,
  fourCcOffset: number,
  dataOffset: number,
  chunkEnd: number,
): EncodedImageDimensions | null {
  const b0 = bytes[fourCcOffset];
  const b1 = bytes[fourCcOffset + 1];
  const b2 = bytes[fourCcOffset + 2];
  const b3 = bytes[fourCcOffset + 3];
  if (b0 !== 0x56 || b1 !== 0x50 || b2 !== 0x38) return null; // Not "VP8*"

  // "VP8 " (lossy keyframe)
  if (b3 === 0x20) {
    if (chunkEnd < dataOffset + 10) return null;
    const isKeyframe = (bytes[dataOffset]! & 0x01) === 0;
    const hasStartCode =
      bytes[dataOffset + 3] === 0x9d &&
      bytes[dataOffset + 4] === 0x01 &&
      bytes[dataOffset + 5] === 0x2a;
    if (!isKeyframe || !hasStartCode) return null;
    const width = readUint16LE(bytes, dataOffset + 6) & 0x3fff;
    const height = readUint16LE(bytes, dataOffset + 8) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // "VP8L" (lossless)
  if (b3 === 0x4c) {
    if (chunkEnd < dataOffset + 5 || bytes[dataOffset] !== 0x2f) return null;
    const bits = readUint32LE(bytes, dataOffset + 1);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height };
  }

  // "VP8X" (extended canvas)
  if (b3 === 0x58) {
    if (chunkEnd < dataOffset + 10) return null;
    const width = readUint24LE(bytes, dataOffset + 4) + 1;
    const height = readUint24LE(bytes, dataOffset + 7) + 1;
    return { width, height };
  }

  return null;
}

/**
 * Parses actual pixel dimensions from WebP (`VP8 `, `VP8L`, `VP8X`) headers.
 * Inspects up to 16 RIFF chunks and returns the maximum width/height seen so
 * a mismatched `VP8X` wrapper cannot mask an oversized bitstream chunk.
 */
export function parseWebpHeaderDimensions(bytes: Uint8Array): EncodedImageDimensions | null {
  if (!hasWebpMagicBytes(bytes) || bytes.byteLength < 20) return null;
  let offset = 12;
  let maxW = 0;
  let maxH = 0;
  for (let i = 0; i < MAX_RIFF_CHUNKS && offset + 8 <= bytes.byteLength; i += 1) {
    const chunkSize = readUint32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    const chunkEnd = Math.min(bytes.byteLength, dataOffset + chunkSize);
    const dims = readWebpChunkDimensions(bytes, offset, dataOffset, chunkEnd);
    if (dims) {
      if (dims.width > maxW) maxW = dims.width;
      if (dims.height > maxH) maxH = dims.height;
    }
    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = dataOffset + paddedSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }
  return maxW > 0 && maxH > 0 ? { width: maxW, height: maxH } : null;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7);
}

/**
 * Parses actual pixel dimensions from JPEG `SOF0..SOF15` markers.
 */
export function parseJpegHeaderDimensions(bytes: Uint8Array): EncodedImageDimensions | null {
  if (!hasJpegMagicBytes(bytes) || bytes.byteLength < 9) return null;
  let offset = 2;
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (isJpegStandaloneMarker(marker)) continue;
    if (offset + 2 > bytes.byteLength) return null;
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) return null;
    if (isJpegSofMarker(marker)) {
      if (segLen < 7) return null;
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}

export function parseCaptureImageDimensions(
  bytes: Uint8Array,
  mimeType: ScreenCaptureImageMimeType,
): EncodedImageDimensions | null {
  return mimeType === 'image/webp'
    ? parseWebpHeaderDimensions(bytes)
    : parseJpegHeaderDimensions(bytes);
}

export function hasSafeCaptureImageHeaderDimensions(
  bytes: Uint8Array,
  mimeType: ScreenCaptureImageMimeType,
  maxDimension = MAX_SCREEN_CAPTURE_IMAGE_DIMENSION,
): boolean {
  const dims = parseCaptureImageDimensions(bytes, mimeType);
  if (!dims) return false;
  return (
    dims.width >= 1 &&
    dims.width <= maxDimension &&
    dims.height >= 1 &&
    dims.height <= maxDimension
  );
}

/**
 * Decodes base64 safely in Node or browser, enforcing the encoded length cap
 * BEFORE allocating or decoding bytes to prevent base64 OOM bombs.
 */
export function decodeBase64ToBytes(rawBase64: string, maxDecodedBytes?: number): Uint8Array | null {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 === 1) return null;
  if (maxDecodedBytes !== undefined) {
    const maxEncodedChars = Math.ceil((maxDecodedBytes * 4) / 3) + 16;
    if (cleaned.length > maxEncodedChars) return null;
  }
  if (!BASE64_BODY_RE.test(cleaned)) return null;
  try {
    let out: Uint8Array;
    if (typeof Buffer !== 'undefined') {
      out = new Uint8Array(Buffer.from(cleaned, 'base64'));
    } else {
      const bin = atob(cleaned);
      out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
    }
    if (maxDecodedBytes !== undefined && out.byteLength > maxDecodedBytes) {
      return null;
    }
    return out;
  } catch {
    return null;
  }
}

function clampUnitInterval(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return Math.round(value * 10_000) / 10_000;
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function parseIdString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_CHARS) return null;
  return trimmed;
}

export function isScreenCaptureBlock(
  block: Pick<NoteBlock, 'type' | 'codeLang'> | null | undefined,
): boolean {
  if (!block || block.type !== 'code') return false;
  return block.codeLang?.trim().toLowerCase() === SCREEN_CAPTURE_CODE_LANG;
}

/**
 * Validates and clamps a 2D bounding box `[ymin, xmin, ymax, xmax]` into `0..1000`.
 * Fractional normalized boxes in `[0, 1]` are scaled by `1000`.
 * Returns `null` when malformed, non-finite, inverted, or zero-area.
 */
export function normalizeBox2d(box: unknown): ScreenCaptureBox2d | null {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const raw: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const val = box[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    raw.push(val);
  }

  let yMin = raw[0]!;
  let xMin = raw[1]!;
  let yMax = raw[2]!;
  let xMax = raw[3]!;

  if (yMin >= yMax || xMin >= xMax) return null;

  const allInUnitRange =
    yMin >= 0 && xMin >= 0 && yMax <= 1 && xMax <= 1;
  const hasFractional =
    !Number.isInteger(yMin) ||
    !Number.isInteger(xMin) ||
    !Number.isInteger(yMax) ||
    !Number.isInteger(xMax);

  if (allInUnitRange && hasFractional) {
    yMin *= SCREEN_CAPTURE_BOX_MAX;
    xMin *= SCREEN_CAPTURE_BOX_MAX;
    yMax *= SCREEN_CAPTURE_BOX_MAX;
    xMax *= SCREEN_CAPTURE_BOX_MAX;
  }

  const clampCoord = (coord: number): number =>
    Math.max(0, Math.min(SCREEN_CAPTURE_BOX_MAX, Math.round(coord)));

  const clampedYMin = clampCoord(yMin);
  const clampedXMin = clampCoord(xMin);
  const clampedYMax = clampCoord(yMax);
  const clampedXMax = clampCoord(xMax);

  if (clampedYMin >= clampedYMax || clampedXMin >= clampedXMax) {
    return null;
  }

  return [clampedYMin, clampedXMin, clampedYMax, clampedXMax];
}

export function computeBox2dIoU(a: ScreenCaptureBox2d, b: ScreenCaptureBox2d): number {
  const boxA = normalizeBox2d(a);
  const boxB = normalizeBox2d(b);
  if (!boxA || !boxB) return 0;

  const interYMin = Math.max(boxA[0], boxB[0]);
  const interXMin = Math.max(boxA[1], boxB[1]);
  const interYMax = Math.min(boxA[2], boxB[2]);
  const interXMax = Math.min(boxA[3], boxB[3]);

  const interH = Math.max(0, interYMax - interYMin);
  const interW = Math.max(0, interXMax - interXMin);
  const interArea = interH * interW;
  if (interArea <= 0) return 0;

  const areaA = (boxA[2] - boxA[0]) * (boxA[3] - boxA[1]);
  const areaB = (boxB[2] - boxB[0]) * (boxB[3] - boxB[1]);
  const unionArea = areaA + areaB - interArea;
  if (unionArea <= 0) return 0;

  return interArea / unionArea;
}

/**
 * Matches sibling revisions during redaction so minor stage-box jitter between
 * Problem, Solved, and Updated revisions never leaves a sibling unblurred.
 * Returns true when IoU >= 0.7 OR all 4 coordinates are within +/- 20 units.
 */
export function boxesOverlapForRedaction(
  a: ScreenCaptureBox2d,
  b: ScreenCaptureBox2d,
): boolean {
  const boxA = normalizeBox2d(a);
  const boxB = normalizeBox2d(b);
  if (!boxA || !boxB) return false;

  const withinCoordTolerance =
    Math.abs(boxA[0] - boxB[0]) <= SCREEN_CAPTURE_REDACTION_COORD_TOLERANCE &&
    Math.abs(boxA[1] - boxB[1]) <= SCREEN_CAPTURE_REDACTION_COORD_TOLERANCE &&
    Math.abs(boxA[2] - boxB[2]) <= SCREEN_CAPTURE_REDACTION_COORD_TOLERANCE &&
    Math.abs(boxA[3] - boxB[3]) <= SCREEN_CAPTURE_REDACTION_COORD_TOLERANCE;

  if (withinCoordTolerance) return true;

  return computeBox2dIoU(boxA, boxB) >= SCREEN_CAPTURE_REDACTION_IOU_THRESHOLD;
}

function parseRevision(raw: unknown): ScreenCaptureRevision | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const revId = parseIdString(obj['revId']);
  const state = obj['state'];
  const capturedAtMs = parseNonNegativeInt(obj['capturedAtMs']);
  const cropAssetRef = parseIdString(obj['cropAssetRef']);
  const stageBox2d = normalizeBox2d(obj['stageBox2d']);
  const targetBox2d = normalizeBox2d(obj['targetBox2d']);
  const rawHash = typeof obj['dHash'] === 'string' ? obj['dHash'].trim() : '';
  const clarityScore = clampUnitInterval(obj['clarityScore']);
  const confidence = clampUnitInterval(obj['confidence']);

  if (
    !revId ||
    typeof state !== 'string' ||
    !VALID_SCREEN_CAPTURE_REVISION_STATES.has(state as ScreenCaptureRevisionState) ||
    capturedAtMs === null ||
    !cropAssetRef ||
    !stageBox2d ||
    !targetBox2d ||
    !DHASH_HEX_RE.test(rawHash) ||
    clarityScore === null ||
    confidence === null
  ) {
    return null;
  }

  let fullStageAssetRef: string | undefined;
  if (obj['fullStageAssetRef'] !== undefined && obj['fullStageAssetRef'] !== null) {
    const parsedFull = parseIdString(obj['fullStageAssetRef']);
    if (!parsedFull) return null;
    fullStageAssetRef = parsedFull;
  }

  return {
    revId,
    state: state as ScreenCaptureRevisionState,
    capturedAtMs,
    cropAssetRef,
    ...(fullStageAssetRef !== undefined ? { fullStageAssetRef } : {}),
    stageBox2d,
    targetBox2d,
    dHash: rawHash.toLowerCase(),
    clarityScore,
    confidence,
  };
}

export function parseScreenCapturePayload(raw: unknown): ScreenCaptureBlockPayload | null {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > MAX_RAW_PAYLOAD_CHARS) return null;
    try {
      candidate = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  const obj = candidate as Record<string, unknown>;
  if (obj['schemaVersion'] !== SCREEN_CAPTURE_SCHEMA_VERSION) return null;

  const entityId = parseIdString(obj['entityId']);
  const artifactType = obj['artifactType'];
  const rawTitle = typeof obj['title'] === 'string' ? sanitizeInlineText(obj['title'], SCREEN_CAPTURE_MAX_TITLE_CHARS) : '';
  const rawOcr = typeof obj['ocrSummary'] === 'string' ? sanitizeInlineText(obj['ocrSummary'], SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS) : null;
  const utteranceTimestampMs = parseNonNegativeInt(obj['utteranceTimestampMs']);

  if (
    !entityId ||
    typeof artifactType !== 'string' ||
    !VALID_SCREEN_CAPTURE_ARTIFACT_TYPES.has(artifactType as ScreenCaptureArtifactType) ||
    rawTitle.length === 0 ||
    rawOcr === null ||
    utteranceTimestampMs === null
  ) {
    return null;
  }

  if (obj['redacted'] !== undefined && typeof obj['redacted'] !== 'boolean') {
    return null;
  }
  const redacted = obj['redacted'] === true;

  let anchorBlockId: string | null = null;
  if (obj['anchorBlockId'] !== undefined && obj['anchorBlockId'] !== null) {
    if (typeof obj['anchorBlockId'] !== 'string') return null;
    const trimmedAnchor = obj['anchorBlockId'].trim();
    if (trimmedAnchor.length > MAX_ID_CHARS) return null;
    anchorBlockId = trimmedAnchor.length > 0 ? trimmedAnchor : null;
  }

  const rawRevisions = obj['revisions'];
  if (
    !Array.isArray(rawRevisions) ||
    rawRevisions.length === 0 ||
    rawRevisions.length > MAX_SCREEN_CAPTURE_REVISIONS
  ) {
    return null;
  }

  const revisions: ScreenCaptureRevision[] = [];
  for (const item of rawRevisions) {
    const rev = parseRevision(item);
    if (!rev) return null;
    revisions.push(rev);
  }

  return {
    schemaVersion: 1,
    entityId,
    artifactType: artifactType as ScreenCaptureArtifactType,
    title: redacted ? SCREEN_CAPTURE_REDACTED_TITLE : rawTitle,
    ocrSummary: redacted ? '' : rawOcr,
    ...(redacted ? { redacted: true } : {}),
    anchorBlockId,
    utteranceTimestampMs,
    revisions,
  };
}

export function serializeScreenCapturePayload(payload: ScreenCaptureBlockPayload): string {
  const isRedacted = payload.redacted === true;
  const capped: ScreenCaptureBlockPayload = {
    ...payload,
    title: isRedacted ? SCREEN_CAPTURE_REDACTED_TITLE : payload.title,
    ocrSummary: isRedacted ? '' : payload.ocrSummary,
    revisions: Array.isArray(payload.revisions)
      ? payload.revisions.slice(0, MAX_SCREEN_CAPTURE_REVISIONS)
      : [],
  };
  const validated = parseScreenCapturePayload(capped);
  if (!validated) {
    throw new Error('Could not save captured screen details.');
  }
  return JSON.stringify(validated);
}

export function getScreenCaptureRevisionLabel(
  index: number,
  state?: ScreenCaptureRevisionState,
): ScreenCaptureRevisionLabel {
  if (index === 0) return 'Problem';
  if (index === 1) return state === 'corrected' ? 'Updated' : 'Solved';
  return 'Updated';
}

function resolveScreenCapturePayloadInput(
  input: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'> | ScreenCaptureBlockPayload | null | undefined,
): ScreenCaptureBlockPayload | null {
  if (!input) return null;
  if ('schemaVersion' in input) {
    return parseScreenCapturePayload(input);
  }
  if (isScreenCaptureBlock(input)) {
    return parseScreenCapturePayload(input.contentMd);
  }
  return null;
}

function sanitizePromptStubText(raw: string, maxChars: number): string {
  return sanitizeInlineText(raw.replace(/[<>]+/g, ' '), maxChars);
}

export function extractScreenCaptureTitle(
  blockOrPayload: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'> | ScreenCaptureBlockPayload | null | undefined,
): string {
  const payload = resolveScreenCapturePayloadInput(blockOrPayload);
  return payload?.title || 'Captured screen';
}

export function getScreenCaptureExportSummary(
  block: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'>,
): ScreenCaptureExportSummary {
  const parsed = isScreenCaptureBlock(block) ? parseScreenCapturePayload(block.contentMd) : null;
  if (!parsed) {
    return {
      title: 'Captured screen',
      summary: '',
      redacted: false,
    };
  }
  const redacted = parsed.redacted === true;
  return {
    title: redacted ? SCREEN_CAPTURE_REDACTED_TITLE : parsed.title,
    summary: redacted ? '' : parsed.ocrSummary,
    redacted,
  };
}

/**
 * Formats a compact read-only preservation marker for AI synthesis / consolidation / tutor prompts.
 * Strips `<`/`>` tag delimiters so untrusted on-screen text cannot break out of the stub wrapper,
 * and never includes sensitive title or `ocrSummary` when `redacted === true`.
 */
export function formatScreenCaptureStub(
  payloadOrBlock: ScreenCaptureBlockPayload | Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'>,
): string {
  const parsed = resolveScreenCapturePayloadInput(payloadOrBlock);
  if (parsed?.redacted) {
    return `<visual preserved (screen_capture): ${SCREEN_CAPTURE_REDACTED_TITLE}>`;
  }
  const rawTitle = parsed?.title || 'Captured screen';
  const title = sanitizePromptStubText(rawTitle, SCREEN_CAPTURE_MAX_TITLE_CHARS) || 'Captured screen';
  const rawSummary = parsed ? parsed.ocrSummary : '';
  const summary = rawSummary ? sanitizePromptStubText(rawSummary, SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS) : '';
  return summary
    ? `<visual preserved (screen_capture): ${title} - ${summary}>`
    : `<visual preserved (screen_capture): ${title}>`;
}

/**
 * Extracts searchable plain text (`title` + `ocrSummary`) from a `screen_capture` block.
 * Never exposes internal serialization keys and always omits `ocrSummary` when redacted.
 */
export function getScreenCaptureSearchText(
  block: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'>,
): string {
  if (!isScreenCaptureBlock(block)) return '';
  const parsed = parseScreenCapturePayload(block.contentMd);
  if (!parsed) return '';
  if (parsed.redacted) {
    return SCREEN_CAPTURE_REDACTED_TITLE;
  }
  if (parsed.ocrSummary.length === 0) {
    return parsed.title;
  }
  return `${parsed.title} ${parsed.ocrSummary}`;
}

export const formatScreenCaptureSearchText = getScreenCaptureSearchText;

export function sanitizeVisualCues(raw: unknown): VisualCue[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const cues: VisualCue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const intent = obj['intent'];
    const temporalHint = obj['temporalHint'] ?? obj['temporal_hint'];
    const rawTarget = obj['targetRef'] ?? obj['target_ref'];
    const confidence = clampUnitInterval(obj['confidence']);

    if (
      typeof intent !== 'string' ||
      !VALID_VISUAL_CUE_INTENTS.has(intent as VisualCueIntent) ||
      typeof temporalHint !== 'string' ||
      !VALID_VISUAL_CUE_TEMPORAL_HINTS.has(temporalHint as VisualCueTemporalHint) ||
      typeof rawTarget !== 'string' ||
      confidence === null
    ) {
      continue;
    }

    const targetRef = sanitizeInlineText(rawTarget, 160);
    if (!targetRef) continue;

    const rawAlias = obj['anchorBlockAlias'] ?? obj['anchor_block_alias'];
    const anchorBlockAlias =
      typeof rawAlias === 'string' && rawAlias.trim().length > 0
        ? rawAlias.trim().slice(0, MAX_ID_CHARS)
        : null;

    const rawOffset = obj['utteranceOffsetMs'] ?? obj['utterance_offset_ms'];
    const utteranceOffsetMs =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset) && rawOffset >= 0
        ? Math.floor(rawOffset)
        : undefined;

    cues.push({
      intent: intent as VisualCueIntent,
      targetRef,
      temporalHint: temporalHint as VisualCueTemporalHint,
      ...(anchorBlockAlias !== null ? { anchorBlockAlias } : {}),
      ...(utteranceOffsetMs !== undefined ? { utteranceOffsetMs } : {}),
      confidence,
    });
    if (cues.length >= 12) break;
  }
  return cues;
}
