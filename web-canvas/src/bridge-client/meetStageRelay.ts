import {
  hasValidCaptureImageMagic,
  parseCaptureImageDimensions,
} from '../shared/screenCapturePayload';

export type MeetExtensionProvider = 'meet' | 'teams' | 'zoom' | 'youtube';
export type MeetStageSource = 'video' | 'canvas' | 'none';
export type MeetStagePurgeReason =
  | 'ad_started'
  | 'video_switched'
  | 'session_ended'
  | 'presentation_ended';

export interface MeetStageDimensions {
  readonly width: number;
  readonly height: number;
}

/** Normalized [ymin, xmin, ymax, xmax] bounding rect on a 0..1000 integer scale. */
export type NormalizedStageRect = readonly [number, number, number, number];

export interface ParsedMeetCallStatus {
  readonly inCall: boolean;
  readonly provider: MeetExtensionProvider;
  readonly callCode: string | null;
  readonly callTitle: string | null;
  readonly videoId: string | null;
  readonly captionsEnabled?: boolean;
  readonly presenting?: boolean;
  readonly adPlaying?: boolean;
  readonly stageSource?: MeetStageSource;
  readonly stageDimensions?: MeetStageDimensions | null;
}

export interface ParsedMeetStageFrame {
  readonly frameId: string | null;
  readonly provider: MeetExtensionProvider;
  readonly stageSource: 'video' | 'canvas';
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly mimeType: 'image/webp' | 'image/jpeg';
  readonly encodedBytes: Uint8Array;
  readonly byteLength: number;
  readonly dHash: string | null;
  readonly coreDHash: string | null;
  readonly stageRectNorm: NormalizedStageRect | null;
  readonly stageRectReliable: boolean;
  readonly nonChatterMad: number;
  readonly isSettled: boolean;
  readonly chatterTileRatio: number;
  readonly captureEpoch: number;
  readonly videoId: string | null;
}

export interface ParsedMeetStageHeartbeat {
  readonly provider: MeetExtensionProvider;
  readonly presenting: boolean;
  readonly adPlaying: boolean;
  readonly stageSource: MeetStageSource;
  readonly capturedAtMs: number;
  readonly probeCoreDHash: string | null;
  readonly stageRectNorm: NormalizedStageRect | null;
  readonly stageRectReliable: boolean;
  readonly probeLowMotion: boolean;
  readonly nonChatterMad: number;
  readonly captureEpoch: number;
  readonly videoId: string | null;
}

export interface ParsedMeetStagePurge {
  readonly provider: MeetExtensionProvider;
  readonly reason: MeetStagePurgeReason;
  readonly windowMs: number;
  readonly capturedAtMs: number;
  readonly probeCoreDHash: string | null;
  readonly stageRectNorm: NormalizedStageRect | null;
  readonly stageRectReliable: boolean;
  readonly probeLowMotion: boolean;
  readonly captureEpoch: number;
  readonly videoId: string | null;
}

export const MAX_STAGE_FRAME_BYTES = 600 * 1024;
export const MIN_STAGE_DIMENSION = 64;
export const MAX_STAGE_DIMENSION = 4096;
export const MAX_STAGE_SOURCE_DIMENSION = 8192;
export const MAX_STAGE_PURGE_WINDOW_MS = 90_000;

export const TRUSTED_MEET_WORKSPACE_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'MEET_CALL_STATUS',
  'MEET_CAPTION_LINE',
  'MEET_STAGE_FRAME',
  'MEET_STAGE_HEARTBEAT',
  'MEET_STAGE_PURGE',
]);

const ALLOWED_EXTENSION_SOURCES: ReadonlySet<string> = new Set([
  'keyleaf-meet-extension',
  'voicenote-meet-extension',
]);

const ALLOWED_STAGE_SOURCES: ReadonlySet<string> = new Set(['keyleaf-meet-extension']);

const VALID_STAGE_PURGE_REASONS: ReadonlySet<string> = new Set([
  'ad_started',
  'video_switched',
  'session_ended',
  'presentation_ended',
]);

const HEX_HASH_64_RE = /^[0-9a-f]{16}$/i;

export function normalizeMeetExtensionProvider(raw: unknown): MeetExtensionProvider | null {
  if (raw === 'meet' || raw === 'google-meet') return 'meet';
  if (raw === 'teams' || raw === 'zoom' || raw === 'youtube') return raw;
  return null;
}

export function normalizeMeetStageSource(raw: unknown): MeetStageSource | null {
  if (raw === 'video' || raw === 'canvas' || raw === 'none') return raw;
  return null;
}

export function hasValidStageImageMagic(
  bytes: Uint8Array,
  mimeType: 'image/webp' | 'image/jpeg',
): boolean {
  return hasValidCaptureImageMagic(bytes, mimeType);
}

function hasAcceptableStageHeaderDimensions(
  bytes: Uint8Array,
  mimeType: 'image/webp' | 'image/jpeg',
): boolean {
  const dims = parseCaptureImageDimensions(bytes, mimeType);
  if (!dims) return true;
  return (
    dims.width >= 1 &&
    dims.width <= MAX_STAGE_DIMENSION &&
    dims.height >= 1 &&
    dims.height <= MAX_STAGE_DIMENSION
  );
}

function parseHexHash64(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return HEX_HASH_64_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parseStageDimension(raw: unknown, max: number = MAX_STAGE_DIMENSION): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < MIN_STAGE_DIMENSION || rounded > max) return null;
  return rounded;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  return Object.prototype.toString.call(value) === '[object Object]';
}

function parseStageDimensions(raw: unknown): MeetStageDimensions | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecordObject(raw)) return undefined;
  const width = parseStageDimension(raw.width, MAX_STAGE_SOURCE_DIMENSION);
  const height = parseStageDimension(raw.height, MAX_STAGE_SOURCE_DIMENSION);
  if (width === null || height === null) return undefined;
  return { width, height };
}

export function parseStageRectNorm(raw: unknown): NormalizedStageRect | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const values: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
      return null;
    }
    values.push(Math.round(v));
  }
  const [y0, x0, y1, x1] = values as [number, number, number, number];
  if (y0 >= y1 || x0 >= x1) return null;
  return [y0, x0, y1, x1];
}

function parseBoundedString(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, maxLength);
  return cleaned.length > 0 ? cleaned : null;
}

function parseNonNegNumber(raw: unknown, fallback: number, max?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return fallback;
  return max !== undefined ? Math.min(max, raw) : raw;
}

function toTightBoundedUint8Array(view: Uint8Array, maxBytes: number): Uint8Array | null {
  if (view.byteLength === 0 || view.byteLength > maxBytes) return null;
  // Clone sliced views into a tight ArrayBuffer so a small slice cannot pin an oversized backing buffer.
  if (view.byteOffset !== 0 || view.byteLength !== view.buffer.byteLength) {
    return view.slice();
  }
  return view;
}

function extractEncodedBytes(raw: unknown, maxBytes = MAX_STAGE_FRAME_BYTES): Uint8Array | null {
  if (raw instanceof ArrayBuffer) {
    return raw.byteLength > 0 && raw.byteLength <= maxBytes ? new Uint8Array(raw) : null;
  }
  if (raw instanceof Uint8Array) {
    return toTightBoundedUint8Array(raw, maxBytes);
  }
  const tag = Object.prototype.toString.call(raw);
  if (tag === '[object ArrayBuffer]') {
    const ab = raw as ArrayBuffer;
    return ab.byteLength > 0 && ab.byteLength <= maxBytes ? new Uint8Array(ab) : null;
  }
  if (ArrayBuffer.isView(raw) && tag === '[object Uint8Array]') {
    return toTightBoundedUint8Array(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      maxBytes,
    );
  }
  return null;
}

function hasTrustedOrigin(
  event: Pick<MessageEvent, 'origin'>,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  return (
    typeof event.origin === 'string' &&
    event.origin !== 'null' &&
    allowedOrigins.has(event.origin)
  );
}

function isTrustedCallStatusPayload(data: Record<string, unknown>): boolean {
  if (!isRecordObject(data.callStatus) || typeof data.callStatus.inCall !== 'boolean') {
    return false;
  }
  if (
    data.callStatus.provider !== undefined &&
    normalizeMeetExtensionProvider(data.callStatus.provider) === null
  ) {
    return false;
  }
  return (
    data.callStatus.stageSource === undefined ||
    normalizeMeetStageSource(data.callStatus.stageSource) !== null
  );
}

function isTrustedStageFramePayload(data: Record<string, unknown>): boolean {
  if (!isRecordObject(data.frame)) return false;
  if (normalizeMeetExtensionProvider(data.frame.provider) === null) return false;
  const stageSource = data.frame.stageSource;
  if (stageSource !== 'video' && stageSource !== 'canvas') return false;
  const mimeType = data.frame.mimeType;
  if (mimeType !== 'image/webp' && mimeType !== 'image/jpeg') return false;
  const bytes = extractEncodedBytes(data.frame.encodedBuffer, MAX_STAGE_FRAME_BYTES);
  if (!bytes || !hasValidStageImageMagic(bytes, mimeType)) return false;
  return hasAcceptableStageHeaderDimensions(bytes, mimeType);
}

function isTrustedStageHeartbeatPayload(data: Record<string, unknown>): boolean {
  const container = isRecordObject(data.heartbeat) ? data.heartbeat : data;
  if (normalizeMeetExtensionProvider(container.provider) === null) return false;
  return (
    container.stageSource === undefined ||
    normalizeMeetStageSource(container.stageSource) !== null
  );
}

function isTrustedStagePurgePayload(data: Record<string, unknown>): boolean {
  const container = isRecordObject(data.purge) ? data.purge : data;
  return (
    normalizeMeetExtensionProvider(container.provider) !== null &&
    typeof container.reason === 'string' &&
    VALID_STAGE_PURGE_REASONS.has(container.reason) &&
    typeof container.windowMs === 'number' &&
    Number.isFinite(container.windowMs) &&
    container.windowMs >= 0 &&
    container.windowMs <= MAX_STAGE_PURGE_WINDOW_MS
  );
}

/**
 * Fast structural whitelist check executed inside `meetWorkspace.ts` before fanning
 * `MessageChannel` payloads out to subscribers. Full magic-byte & range validation runs
 * in the typed parsers below.
 */
export function isTrustedMeetWorkspacePayload(data: unknown): boolean {
  if (!isRecordObject(data)) return false;
  if (data.source !== 'keyleaf-meet-extension') return false;
  if (typeof data.type !== 'string' || !TRUSTED_MEET_WORKSPACE_MESSAGE_TYPES.has(data.type)) {
    return false;
  }
  switch (data.type) {
    case 'MEET_CAPTION_LINE':
      return true;
    case 'MEET_CALL_STATUS':
      return isTrustedCallStatusPayload(data);
    case 'MEET_STAGE_FRAME':
      return isTrustedStageFramePayload(data);
    case 'MEET_STAGE_HEARTBEAT':
      return isTrustedStageHeartbeatPayload(data);
    case 'MEET_STAGE_PURGE':
      return isTrustedStagePurgePayload(data);
    default:
      return false;
  }
}

export function parseMeetCallStatusMessage(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigins: ReadonlySet<string>,
): ParsedMeetCallStatus | null {
  if (!hasTrustedOrigin(event, allowedOrigins)) return null;
  if (!isRecordObject(event.data)) return null;
  const source = event.data.source;
  if (typeof source !== 'string' || !ALLOWED_EXTENSION_SOURCES.has(source)) return null;
  if (event.data.type !== 'MEET_CALL_STATUS') return null;

  const status = event.data.callStatus;
  if (!isRecordObject(status) || typeof status.inCall !== 'boolean') return null;

  const provider =
    status.provider === undefined
      ? 'meet'
      : normalizeMeetExtensionProvider(status.provider);
  if (!provider) return null;

  if (status.stageSource !== undefined && normalizeMeetStageSource(status.stageSource) === null) {
    return null;
  }
  const stageSource =
    status.stageSource !== undefined
      ? (normalizeMeetStageSource(status.stageSource) ?? undefined)
      : undefined;

  const callCode = parseBoundedString(status.callCode, 80);
  const rawVideoId = parseBoundedString(status.videoId, 40);
  const videoId = rawVideoId ?? (provider === 'youtube' ? callCode : null);
  const callTitle = parseBoundedString(status.callTitle, 160);
  const stageDimensions = parseStageDimensions(status.stageDimensions);

  return {
    inCall: status.inCall,
    provider,
    callCode: callCode ?? videoId,
    callTitle,
    videoId,
    ...(typeof status.captionsEnabled === 'boolean'
      ? { captionsEnabled: status.captionsEnabled }
      : {}),
    ...(typeof status.presenting === 'boolean' ? { presenting: status.presenting } : {}),
    ...(typeof status.adPlaying === 'boolean' ? { adPlaying: status.adPlaying } : {}),
    ...(stageSource !== undefined ? { stageSource } : {}),
    ...(stageDimensions !== undefined ? { stageDimensions } : {}),
  };
}

export function parseMeetStageFrameMessage(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigins: ReadonlySet<string>,
  now: () => number = () => Date.now(),
): ParsedMeetStageFrame | null {
  if (!hasTrustedOrigin(event, allowedOrigins)) return null;
  if (!isRecordObject(event.data)) return null;
  const source = event.data.source;
  if (typeof source !== 'string' || !ALLOWED_STAGE_SOURCES.has(source)) return null;
  if (event.data.type !== 'MEET_STAGE_FRAME') return null;

  const frame = event.data.frame;
  if (!isRecordObject(frame)) return null;

  const provider = normalizeMeetExtensionProvider(frame.provider);
  if (!provider) return null;

  const stageSource = frame.stageSource;
  if (stageSource !== 'video' && stageSource !== 'canvas') return null;

  const mimeType = frame.mimeType;
  if (mimeType !== 'image/webp' && mimeType !== 'image/jpeg') return null;

  const encodedBytes = extractEncodedBytes(frame.encodedBuffer, MAX_STAGE_FRAME_BYTES);
  if (!encodedBytes) {
    return null;
  }
  if (
    frame.byteLength !== undefined &&
    (typeof frame.byteLength !== 'number' ||
      !Number.isFinite(frame.byteLength) ||
      frame.byteLength !== encodedBytes.byteLength)
  ) {
    return null;
  }
  if (
    !hasValidStageImageMagic(encodedBytes, mimeType) ||
    !hasAcceptableStageHeaderDimensions(encodedBytes, mimeType)
  ) {
    return null;
  }

  const width = parseStageDimension(frame.width, MAX_STAGE_DIMENSION);
  const height = parseStageDimension(frame.height, MAX_STAGE_DIMENSION);
  if (width === null || height === null) return null;

  const sourceWidth =
    frame.sourceWidth === undefined
      ? width
      : parseStageDimension(frame.sourceWidth, MAX_STAGE_SOURCE_DIMENSION);
  const sourceHeight =
    frame.sourceHeight === undefined
      ? height
      : parseStageDimension(frame.sourceHeight, MAX_STAGE_SOURCE_DIMENSION);
  if (sourceWidth === null || sourceHeight === null) return null;

  const stageRectNorm =
    frame.stageRectNorm === undefined || frame.stageRectNorm === null
      ? null
      : parseStageRectNorm(frame.stageRectNorm);
  if (frame.stageRectNorm !== undefined && frame.stageRectNorm !== null && !stageRectNorm) {
    return null;
  }

  const capturedAtMs = parseNonNegNumber(frame.capturedAtMs, now());
  const nonChatterMad = parseNonNegNumber(frame.nonChatterMad, 0, 255);
  const chatterTileRatio = parseNonNegNumber(frame.chatterTileRatio, 0, 1);
  const captureEpoch = Math.floor(parseNonNegNumber(frame.captureEpoch, 0));

  return {
    frameId: parseBoundedString(frame.frameId, 80),
    provider,
    stageSource,
    capturedAtMs,
    width,
    height,
    sourceWidth,
    sourceHeight,
    mimeType,
    encodedBytes,
    byteLength: encodedBytes.byteLength,
    dHash: parseHexHash64(frame.dHash),
    coreDHash: parseHexHash64(frame.coreDHash),
    stageRectNorm,
    stageRectReliable:
      typeof frame.stageRectReliable === 'boolean'
        ? frame.stageRectReliable && stageRectNorm !== null
        : stageRectNorm !== null,
    nonChatterMad,
    isSettled: frame.isSettled === true,
    chatterTileRatio,
    captureEpoch,
    videoId: parseBoundedString(frame.videoId, 40),
  };
}

export function parseMeetStageHeartbeatMessage(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigins: ReadonlySet<string>,
  now: () => number = () => Date.now(),
): ParsedMeetStageHeartbeat | null {
  if (!hasTrustedOrigin(event, allowedOrigins)) return null;
  if (!isRecordObject(event.data)) return null;
  const source = event.data.source;
  if (typeof source !== 'string' || !ALLOWED_STAGE_SOURCES.has(source)) return null;
  if (event.data.type !== 'MEET_STAGE_HEARTBEAT') return null;

  const container = isRecordObject(event.data.heartbeat) ? event.data.heartbeat : event.data;
  const provider = normalizeMeetExtensionProvider(container.provider);
  if (!provider) return null;

  const stageSource =
    container.stageSource === undefined
      ? 'video'
      : normalizeMeetStageSource(container.stageSource);
  if (!stageSource) return null;

  const stageRectNorm =
    container.stageRectNorm === undefined || container.stageRectNorm === null
      ? null
      : parseStageRectNorm(container.stageRectNorm);
  if (container.stageRectNorm !== undefined && container.stageRectNorm !== null && !stageRectNorm) {
    return null;
  }

  const nonChatterMad = parseNonNegNumber(container.nonChatterMad, 0, 255);
  const capturedAtMs = parseNonNegNumber(container.capturedAtMs, now());
  const captureEpoch = Math.floor(parseNonNegNumber(container.captureEpoch, 0));

  return {
    provider,
    presenting:
      typeof container.presenting === 'boolean' ? container.presenting : stageSource !== 'none',
    adPlaying: container.adPlaying === true,
    stageSource,
    capturedAtMs,
    probeCoreDHash: parseHexHash64(container.probeCoreDHash),
    stageRectNorm,
    stageRectReliable:
      typeof container.stageRectReliable === 'boolean'
        ? container.stageRectReliable && stageRectNorm !== null
        : stageRectNorm !== null,
    probeLowMotion:
      typeof container.probeLowMotion === 'boolean'
        ? container.probeLowMotion
        : nonChatterMad < 2.5,
    nonChatterMad,
    captureEpoch,
    videoId: parseBoundedString(container.videoId, 40),
  };
}

export function parseMeetStagePurgeMessage(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigins: ReadonlySet<string>,
  now: () => number = () => Date.now(),
): ParsedMeetStagePurge | null {
  if (!hasTrustedOrigin(event, allowedOrigins)) return null;
  if (!isRecordObject(event.data)) return null;
  const source = event.data.source;
  if (typeof source !== 'string' || !ALLOWED_STAGE_SOURCES.has(source)) return null;
  if (event.data.type !== 'MEET_STAGE_PURGE') return null;

  const container = isRecordObject(event.data.purge) ? event.data.purge : event.data;
  const provider = normalizeMeetExtensionProvider(container.provider);
  if (!provider) return null;

  if (typeof container.reason !== 'string' || !VALID_STAGE_PURGE_REASONS.has(container.reason)) {
    return null;
  }
  const rawWindowMs = container.windowMs;
  if (
    typeof rawWindowMs !== 'number' ||
    !Number.isFinite(rawWindowMs) ||
    rawWindowMs < 0 ||
    rawWindowMs > MAX_STAGE_PURGE_WINDOW_MS
  ) {
    return null;
  }

  const stageRectNorm =
    container.stageRectNorm === undefined || container.stageRectNorm === null
      ? null
      : parseStageRectNorm(container.stageRectNorm);
  if (container.stageRectNorm !== undefined && container.stageRectNorm !== null && !stageRectNorm) {
    return null;
  }

  const capturedAtMs = parseNonNegNumber(container.capturedAtMs, now());
  const captureEpoch = Math.floor(parseNonNegNumber(container.captureEpoch, 0));

  return {
    provider,
    reason: container.reason as MeetStagePurgeReason,
    windowMs: Math.round(rawWindowMs),
    capturedAtMs,
    probeCoreDHash: parseHexHash64(container.probeCoreDHash),
    stageRectNorm,
    stageRectReliable:
      typeof container.stageRectReliable === 'boolean'
        ? container.stageRectReliable && stageRectNorm !== null
        : stageRectNorm !== null,
    probeLowMotion: container.probeLowMotion === true,
    captureEpoch,
    videoId: parseBoundedString(container.videoId, 40),
  };
}
