export const CLOUD_BACKBONE_VERSION = '1.5.0';

export type BlockType =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'paragraph'
  | 'bullet'
  | 'numbered'
  | 'callout'
  | 'code'
  | 'math'
  | 'divider'
  | 'audio_bookmark';

export type BlockStatus = 'draft' | 'stable' | 'retracted' | 'user_locked';

export type CalloutKind = 'definition' | 'warning' | 'exam_tip' | 'note';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';
export type FinalReviewDepth = 'thorough' | 'standard' | 'off';
export type CapturePace = 'balanced' | 'fast';

export interface StudioPreferences {
  summaryStyle: NoteSummaryStyle;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
  capturePace: CapturePace;
  micSensitivity: number;
  noiseSuppression: boolean;
  autoRecordMeetings: boolean;
  saveLocalAudioBackup: boolean;
}

export interface NoteBlockRecord {
  id: string;
  userId: string;
  lectureId: string;
  sortKey: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
  audioStartMs: number;
  audioEndMs: number;
  status: BlockStatus;
  supersededBy: string | null;
  revision: number;
  updatedAt: number;
}

export const VALID_BLOCK_TYPES: ReadonlySet<BlockType> = new Set([
  'h1',
  'h2',
  'h3',
  'paragraph',
  'bullet',
  'numbered',
  'callout',
  'code',
  'math',
  'divider',
  'audio_bookmark',
]);

export const VALID_BLOCK_STATUSES: ReadonlySet<BlockStatus> = new Set([
  'draft',
  'stable',
  'retracted',
  'user_locked',
]);

export const VALID_CALLOUT_KINDS: ReadonlySet<CalloutKind> = new Set([
  'definition',
  'warning',
  'exam_tip',
  'note',
]);

// Minimal Web-Standard R2 bindings compatible with Cloudflare Workers Runtime & unit tests.
export interface R2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}

export interface R2HTTPMetadata {
  contentType?: string;
  cacheControl?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

export interface R2GetOptions {
  range?: R2Range;
}

export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpMetadata?: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  get(key: string, options?: R2GetOptions): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike>;
  delete(key: string): Promise<void>;
}

export interface WorkerEnv {
  R2_AUDIO: R2BucketLike;
  SUPABASE_ISSUER: string;
  SUPABASE_AUDIENCE?: string;
  SUPABASE_JWKS_URL?: string;
  SUPABASE_JWKS_JSON?: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_UPSTREAM_HOSTS?: string;
  MAX_AUDIO_UPLOAD_BYTES?: string;
  MAX_JSON_BODY_BYTES?: string;
  MAX_SYNTHESIS_BODY_BYTES?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  DEFAULT_GEMINI_MODEL?: string;
}

/**
 * Plain-language, jargon-free, emoji-free user error messages.
 * Verified by unit tests directly against contracts/lexicon/ux-rules.json.
 */
export const USER_ERROR_MESSAGES = {
  AUTH_REQUIRED: 'Please sign in again to continue.',
  FORBIDDEN: 'You do not have access to this lecture.',
  ORIGIN_NOT_ALLOWED: 'This app location is not permitted.',
  INVALID_REQUEST: 'The request could not be processed. Please try again.',
  BODY_TOO_LARGE: 'The request is too large to process.',
  NOT_FOUND: 'The requested item was not found.',
  METHOD_NOT_ALLOWED: 'This action is not supported here.',
  INVALID_LECTURE_ID: 'This lecture identifier is not valid.',
  INVALID_AUDIO_FORMAT: 'This recording file could not be read. Please record again.',
  AUDIO_TOO_LARGE: 'This recording is too large to upload.',
  AUDIO_NOT_FOUND: 'Audio for this lecture was not found.',
  AUDIO_RANGE_INVALID: 'The requested audio position is outside this recording.',
  SYNC_ITEM_LOCKED: 'This note was edited by you and was kept unchanged.',
  SYNC_ORDER_INVALID: 'Note ordering could not be verified. Please refresh and try again.',
  SYNC_STALE_CHANGE: 'A newer version of this note is already saved. Please refresh and try again.',
  UPSTREAM_HOST_BLOCKED: 'The selected note service address is not allowed.',
  SYNTHESIS_UNAVAILABLE: 'The note service is temporarily unavailable. Please try again shortly.',
  SYNTHESIS_AUDIO_UNSUPPORTED: 'This note service requires a different recording format.',
  INTERNAL_ERROR: 'Something went wrong. Please try again shortly.',
} as const;

export type UserErrorCode = keyof typeof USER_ERROR_MESSAGES;

export class CloudApiError extends Error {
  readonly status: number;
  readonly code: UserErrorCode;
  readonly userMessage: string;

  constructor(status: number, code: UserErrorCode, customUserMessage?: string) {
    const safeMessage = customUserMessage ?? USER_ERROR_MESSAGES[code];
    super(safeMessage);
    this.name = 'CloudApiError';
    this.status = status;
    this.code = code;
    this.userMessage = safeMessage;
  }
}

export const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function normalizeUuid(value: string): string {
  if (!isValidUuid(value)) {
    throw new CloudApiError(401, 'AUTH_REQUIRED');
  }
  return value.toLowerCase();
}

export function isValidEntityId(value: unknown): value is string {
  return typeof value === 'string' && ENTITY_ID_REGEX.test(value);
}

export function isValidModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    MODEL_ID_REGEX.test(value) &&
    !value.includes('..')
  );
}

export const DEFAULT_ALLOWED_UPSTREAM_HOSTS: readonly string[] = [
  'generativelanguage.googleapis.com',
  'api.openai.com',
];

function isIpv4NumericOrPrivateHost(host: string): boolean {
  // Reject IPv6 literals or bracketed addresses
  if (host.startsWith('[') || host.endsWith(']') || host.includes(':')) {
    return true;
  }
  // Reject pure integer / hex / octal numeric IP encodings (e.g. 2130706433, 0x7f000001)
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) {
    return true;
  }
  // Reject any dotted numeric IPv4 form (including shorthand 127.1 or octal 0177.0.0.1)
  const labels = host.split('.');
  if (labels.every((part) => /^(?:\d+|0x[0-9a-f]+)$/i.test(part))) {
    return true;
  }
  return false;
}

export function isPrivateOrBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > 253) {
    return true;
  }
  if (/[\s\\/@?#%\u0000-\u001f\u007f]/.test(host)) {
    return true;
  }
  if (host.endsWith('.')) {
    return true;
  }
  if (isIpv4NumericOrPrivateHost(host)) {
    return true;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.arpa') ||
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === 'instance-data'
  ) {
    return true;
  }
  // Require at least one dot for a public FQDN and valid DNS label syntax
  const labels = host.split('.');
  if (labels.length < 2) {
    return true;
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return true;
    }
  }
  return false;
}

/**
 * Strict SSRF guard for all outbound Worker requests (AI gateways & JWKS).
 * Enforces HTTPS-only, zero credentials, default 443 port, non-private public DNS host,
 * and exact case-insensitive membership in an explicit allowlist.
 */
export function validateUpstreamUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_UPSTREAM_HOSTS,
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }
  if (rawUrl.includes('\\') || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.protocol !== 'https:') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHost(normalizedHost)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  const safeAllowlist = new Set(
    allowedHosts
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0 && !isPrivateOrBlockedHost(entry)),
  );

  if (!safeAllowlist.has(normalizedHost)) {
    throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
  }

  return parsed;
}

export function parseCsvAllowlist(raw: string | undefined, fallback: readonly string[]): string[] {
  if (!raw || !raw.trim()) {
    return [...fallback];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Streaming byte-limited reader so chunked requests cannot bypass Content-Length caps.
 */
export async function readLimitedBytes(
  request: Request,
  maxBytes: number,
  tooLargeCode: UserErrorCode,
): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
      throw new CloudApiError(413, tooLargeCode);
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new CloudApiError(413, tooLargeCode);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
