import type {
  BlockStatus,
  BlockType,
  CalloutKind,
  HostError,
  HostErrorCode,
  StudioPreferences,
} from '../hostLink';
import { DEFAULT_AI_MODEL } from '../types';
import {
  decodeBase64ToBytes,
  hasJpegMagicBytes,
  hasValidCaptureImageMagic,
  hasWebpMagicBytes,
  normalizeBox2d,
  sanitizeCaptureInlineText,
  sanitizeVisualCues,
  SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS,
  SCREEN_CAPTURE_MAX_TITLE_CHARS,
  VALID_SCREEN_CAPTURE_ARTIFACT_TYPES,
  VALID_SCREEN_CAPTURE_REVISION_STATES,
  VALID_VISUAL_GROUNDING_ENTITY_ACTIONS,
  type ScreenCaptureArtifactType,
  type ScreenCaptureBox2d,
  type ScreenCaptureRevisionState,
  type ScreenCaptureVlmArtifactType,
  type VisualCue,
  type VisualGroundingActiveEntityInput,
  type VisualGroundingCueInput,
  type VisualGroundingEntityAction,
  type VisualGroundingFrameInput,
  type VisualGroundingMode,
  type VisualGroundingRequestBase,
  type VisualGroundingResultBase,
} from '../../shared/screenCapturePayload';

const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const CLOUD_MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MIN_OGG_PAGE_HEADER_BYTES = 28;
const MIN_WAV_HEADER_BYTES = 44;
const DEFAULT_MAX_AUDIO_BYTES = 50 * 1024 * 1024; // 50 MiB matching cloud-backbone r2Audio.ts
export const DEFAULT_MAX_SYNTHESIS_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MiB raw -> < 8 MiB Base64/JSON Worker cap
export const MAX_VISUAL_GROUNDING_FRAME_BYTES = 600 * 1024; // 600 KiB per frame matching cloud-backbone worker
export const MAX_VISUAL_GROUNDING_FRAMES = 3;
export const MAX_VISUAL_GROUNDING_ACTIVE_ENTITIES = 8;
const DEFAULT_MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB bounded JSON response cap
const MAX_MODEL_CATALOG_RESPONSE_BYTES = 256 * 1024; // 256 KiB bounded model catalog cap
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024; // 64 KiB bounded health response cap
const MAX_PUSH_BATCH_SIZE = 100;
const MAX_PULL_LIMIT = 500;
const RESERVED_REBALANCE_OP_PREFIX = 'rebalance:';

const VALID_CLIENT_SYNC_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'upsert_lecture',
  'delete_lecture',
  'insert_block',
  'update_block',
  'retract_block',
  'replace_block',
  'delete_block',
  'user_edit_block',
  'unlock_block',
  'update_preferences',
]);

const ENTITY_ONLY_SYNC_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'update_preferences',
]);

/**
 * Wraps `fetch` so calling `this.fetchFn(...)` on a class instance never loses the
 * `globalThis` receiver in Chromium/WebKit (`TypeError: Illegal invocation`), while
 * still resolving `globalThis.fetch` lazily for Vitest `vi.stubGlobal('fetch', ...)`.
 */
export function bindDefaultFetch(customFetch?: typeof fetch): typeof fetch {
  if (customFetch) {
    return (input, init) => customFetch(input, init);
  }
  return (input, init) => globalThis.fetch(input, init);
}

const OGG_MAGIC = [0x4f, 0x67, 0x67, 0x53] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const WAVE_MAGIC = [0x57, 0x41, 0x56, 0x45] as const;
const MAX_SSE_VISUAL_CUES = 12;

const BLOCKED_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

export function stripTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeHostForChecks(rawHostname: string): string {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return stripTrailingChar(host, 0x2e);
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (a === 192 && b === 0 && c === 0 && d === 192) return true;
  return false;
}

function parseIpv6SegmentList(segmentText: string): number[] | null {
  if (!segmentText) return [];
  const rawParts = segmentText.split(':');
  const groups: number[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i]!;
    if (i === rawParts.length - 1 && part.includes('.')) {
      const octets = parseIpv4Octets(part);
      if (!octets) return null;
      groups.push(((octets[0] << 8) | octets[1]) >>> 0, ((octets[2] << 8) | octets[3]) >>> 0);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function parseIpv6Groups(host: string): number[] | null {
  if (!host.includes(':')) return null;
  const doubleColonIdx = host.indexOf('::');
  if (doubleColonIdx !== -1 && host.indexOf('::', doubleColonIdx + 2) !== -1) {
    return null;
  }
  if (doubleColonIdx === -1) {
    const groups = parseIpv6SegmentList(host);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6SegmentList(host.slice(0, doubleColonIdx));
  const right = parseIpv6SegmentList(host.slice(doubleColonIdx + 2));
  if (!left || !right || left.length + right.length >= 8) {
    return null;
  }
  const zeroFillCount = 8 - left.length - right.length;
  return [...left, ...new Array<number>(zeroFillCount).fill(0), ...right];
}

function isBlockedIpv6Groups(g: readonly number[]): boolean {
  const isAllZero = g.every((word) => word === 0);
  if (isAllZero) return true;
  // RFC 4291 link-local fe80::/10 (fe80..febf) and deprecated site-local fec0::/10
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;
  // AWS IPv6 IMDSv2 (fd00:ec2::254)
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true;
  }
  // NAT64 well-known / local-use prefix (64:ff9b::)
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  // 6to4 prefix (2002::/16) carrying embedded IPv4 in groups 1..2
  if (g[0] === 0x2002) {
    const w1 = g[1]!;
    const w2 = g[2]!;
    if (isBlockedIpv4Octets(w1 >> 8, w1 & 0xff, w2 >> 8, w2 & 0xff)) return true;
  }
  // IPv4-mapped (::ffff:w:x), IPv4-translated (::ffff:0:w:x), IPv4-compatible (::w:x)
  const leadingFourZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  const isIpv4Mapped = leadingFourZero && g[4] === 0 && g[5] === 0xffff;
  const isIpv4Translated = leadingFourZero && g[4] === 0xffff && g[5] === 0;
  const isIpv4Compatible =
    leadingFourZero && g[4] === 0 && g[5] === 0 && (g[6] !== 0 || g[7]! > 1);
  if (isIpv4Mapped || isIpv4Translated || isIpv4Compatible) {
    const hi = g[6]!;
    const lo = g[7]!;
    if (isBlockedIpv4Octets(hi >> 8, hi & 0xff, lo >> 8, lo & 0xff)) return true;
  }
  return false;
}

export function isBlockedMetadataHost(rawHostname: string): boolean {
  const host = normalizeHostForChecks(rawHostname);
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTNAMES.has(host)) return true;
  if (
    host.endsWith('.metadata.google.internal') ||
    host.endsWith('.metadata.goog') ||
    host.endsWith('.ec2.internal') ||
    host.endsWith('.metadata.internal')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }
  const ipv6 = parseIpv6Groups(host);
  if (ipv6) {
    return isBlockedIpv6Groups(ipv6);
  }
  return false;
}

export function isLoopbackHost(rawHostname: string): boolean {
  const host = normalizeHostForChecks(rawHostname);
  if (host === 'localhost') return true;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4 && ipv4[0] === 127) return true;
  const ipv6 = parseIpv6Groups(host);
  if (
    ipv6 &&
    ipv6[0] === 0 &&
    ipv6[1] === 0 &&
    ipv6[2] === 0 &&
    ipv6[3] === 0 &&
    ipv6[4] === 0 &&
    ipv6[5] === 0 &&
    ipv6[6] === 0 &&
    ipv6[7] === 1
  ) {
    return true;
  }
  return false;
}

function isStrictCloudLoopbackHost(host: string): boolean {
  if (host === 'localhost') return true;
  const ipv4 = parseIpv4Octets(host);
  return ipv4 !== null && ipv4[0] === 127 && ipv4[1] === 0 && ipv4[2] === 0 && ipv4[3] === 1;
}

export const CLOUD_SYNC_USER_MESSAGES = {
  AUTH_REQUIRED: 'Please sign in again to continue.',
  FORBIDDEN: 'You do not have access to this lecture.',
  USER_SUSPENDED: 'This account is currently paused. Contact support for help.',
  CONFLICT_USER_LOCKED: 'This note was edited by you and was kept unchanged.',
  CONFLICT_STALE: 'A newer version of this note is already saved. Please refresh and try again.',
  NOT_FOUND: 'The requested item was not found.',
  MODEL_NOT_ALLOWED: 'Selected note mode was not found on the server.',
  RATE_LIMITED: 'Server is busy right now. Please try again shortly.',
  QUOTA_EXCEEDED: 'Usage limit reached for this note mode. Switch modes or try again later.',
  INVALID_AUDIO: 'This recording file could not be read. Please record again.',
  AUDIO_TOO_LARGE: 'This recording is too large to upload.',
  INVALID_IMAGE: 'This screen image could not be read.',
  IMAGE_TOO_LARGE: 'This screen image is too large to send.',
  AUDIO_RANGE_INVALID: 'The requested audio position is outside this recording.',
  INVALID_SERVER_ADDRESS: 'This server address is not allowed. Use a secure web address.',
  INVALID_INPUT: 'The request could not be processed. Please try again.',
  NETWORK_UNAVAILABLE: 'Could not reach the cloud service. Check your connection and try again.',
  SERVICE_UNAVAILABLE: 'The note service is temporarily unavailable. Please try again shortly.',
  INTERNAL_ERROR: 'Something went wrong. Please try again shortly.',
} as const;

export type CloudSyncErrorReason =
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'USER_SUSPENDED'
  | 'USER_LOCKED'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'MODEL_NOT_ALLOWED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_AUDIO'
  | 'AUDIO_TOO_LARGE'
  | 'INVALID_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'AUDIO_RANGE_INVALID'
  | 'INVALID_SERVER_ADDRESS'
  | 'INVALID_INPUT'
  | 'NETWORK_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export class CloudSyncError extends Error {
  readonly status: number;
  readonly hostErrorCode: HostErrorCode;
  readonly reason: CloudSyncErrorReason;
  readonly userMessage: string;
  readonly isUserLocked: boolean;
  readonly retryAfterMs: number | null;

  constructor(params: {
    status: number;
    hostErrorCode: HostErrorCode;
    reason: CloudSyncErrorReason;
    userMessage: string;
    isUserLocked?: boolean;
    retryAfterMs?: number | null;
  }) {
    super(params.userMessage);
    this.name = 'CloudSyncError';
    this.status = params.status;
    this.hostErrorCode = params.hostErrorCode;
    this.reason = params.reason;
    this.userMessage = params.userMessage;
    this.isUserLocked = params.isUserLocked ?? params.reason === 'USER_LOCKED';
    this.retryAfterMs =
      typeof params.retryAfterMs === 'number' &&
      Number.isFinite(params.retryAfterMs) &&
      params.retryAfterMs > 0
        ? Math.ceil(params.retryAfterMs)
        : null;
  }

  toHostError(): HostError {
    return {
      code: this.hostErrorCode,
      userMessage: this.userMessage,
    };
  }
}

export function parseCloudRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (typeof retryAfterHeader !== 'string') return null;
  const trimmed = retryAfterHeader.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;

  if (/^\d{1,7}(?:\.\d{1,3})?$/.test(trimmed)) {
    const secs = Number.parseFloat(trimmed);
    const ms = secs * 1000;
    if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
    return null;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const diff = parsedDateMs - nowMs;
    if (Number.isFinite(diff) && diff > 0) return Math.ceil(diff);
  }
  return null;
}

// ─── Wire Types Mirroring cloud-backbone/worker/src/ ─────────────────────────

export type CloudSyncActor = 'user' | 'ai_synthesis' | 'system_rebalance';
export type CloudClientSyncActor = 'user' | 'ai_synthesis';

export type CloudSyncOpKind =
  | 'upsert_course'
  | 'delete_course'
  | 'upsert_lecture'
  | 'delete_lecture'
  | 'insert_block'
  | 'update_block'
  | 'retract_block'
  | 'replace_block'
  | 'delete_block'
  | 'user_edit_block'
  | 'unlock_block'
  | 'update_preferences'
  | 'rebalance_lecture_keys';

export type CloudSyncOutcome = 'APPLIED' | 'DUPLICATE' | 'CONFLICT' | 'NOT_FOUND' | 'INVALID';

export type CloudSyncConflictReason =
  | 'USER_LOCKED'
  | 'REVISION_MISMATCH'
  | 'BLOCK_ALREADY_EXISTS'
  | 'USER_ACTOR_REQUIRED'
  | 'LECTURE_NOT_FOUND'
  | 'BLOCK_NOT_FOUND'
  | 'INVALID_SORT_KEY'
  | 'INVALID_REPLACEMENT_ID'
  | 'INVALID_PAYLOAD';

export interface CloudReplacementBlockPayload {
  id: string;
  sortKey?: string;
  type?: BlockType;
  contentMd?: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  status?: BlockStatus;
}

export interface CloudSyncOpPayload {
  sortKey?: string;
  type?: BlockType;
  contentMd?: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  status?: BlockStatus | 'RECORDING' | 'PAUSED' | 'COMPLETED';
  supersededBy?: string | null;
  updatedAt?: number;
  replacement?: CloudReplacementBlockPayload;
  keyMap?: Record<string, string>;
  rebalanceEpoch?: number;
  title?: string;
  colorHex?: string;
  glossaryHint?: string;
  courseId?: string;
  startedAt?: number;
  endedAt?: number | null;
  durationMs?: number;
  audioPath?: string;
  starred?: boolean;
  privateNoteBlockIds?: string[];
  publicNoteBlockIds?: string[];
  summaryStyle?: StudioPreferences['summaryStyle'];
  customSummaryPrompt?: string;
  finalReviewDepth?: StudioPreferences['finalReviewDepth'];
  capturePace?: StudioPreferences['capturePace'];
  micSensitivity?: number;
  noiseSuppression?: boolean;
  autoRecordMeetings?: boolean;
  saveLocalAudioBackup?: boolean;
}

export interface CloudSyncOpInput {
  clientOpId: string;
  lectureId?: string;
  entityId: string;
  opKind: Exclude<CloudSyncOpKind, 'rebalance_lecture_keys'>;
  actor: CloudClientSyncActor;
  baseRevision?: number | null;
  payload: CloudSyncOpPayload;
}

export interface CloudSyncOpRecord {
  serverSeq: number;
  userId: string;
  clientOpId: string;
  lectureId: string;
  entityType: 'course' | 'lecture' | 'note_block' | 'studio_preferences' | 'rebalance';
  entityId: string;
  opKind: CloudSyncOpKind;
  actor: CloudSyncActor;
  baseRevision: number | null;
  resultingRevision: number | null;
  rebalanceEpoch: number | null;
  payload: CloudSyncOpPayload;
  createdAt: number;
}

export interface CloudSyncOpResult {
  clientOpId: string;
  outcome: CloudSyncOutcome;
  serverSeq: number | null;
  revision: number | null;
  conflictReason: CloudSyncConflictReason | null;
  needsRebalance: boolean;
}

export interface CloudPushOpsResponse {
  results: CloudSyncOpResult[];
  shouldRebalanceLectureIds: string[];
  lockedConflicts: CloudSyncOpResult[];
}

export interface CloudPullOpsResponse {
  ops: CloudSyncOpRecord[];
  latestSeq: number;
  hasMore: boolean;
}

export interface CloudRebalanceResponse {
  lectureId: string;
  rebalanceEpoch: number;
  serverSeq: number;
  updatedCount: number;
  keyMap: Record<string, string>;
}

export interface CloudAudioUploadMetadata {
  lectureId: string;
  sizeBytes: number;
  sha256Hex: string;
  contentType: 'audio/ogg';
  hasOpusHead: boolean;
}

export interface CloudAudioByteRange {
  start: number;
  end?: number;
}

export interface CloudAudioDownloadResult {
  lectureId: string;
  bytes: Uint8Array;
  status: 200 | 206;
  contentRange: string | null;
  totalBytes: number | null;
  etag: string | null;
}

export type CloudModelRole = 'fast' | 'deep';
export type CloudModelTier = 'fast' | 'balanced' | 'deep';

export interface CloudServerModel {
  id: string;
  displayName: string;
  provider: string;
  tier: CloudModelTier;
  roles: CloudModelRole[];
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  description?: string;
  isDefaultFast: boolean;
  isDefaultDeep: boolean;
}

export interface CloudModelCatalog {
  catalogVersion: number;
  updatedAt: number;
  defaultFastModel: string;
  defaultDeepModel: string;
  models: CloudServerModel[];
  authenticated?: boolean;
  serverModeAvailable?: boolean;
  serverModeReason?: 'disabled' | 'no_provider_keys';
  byokAllowed?: boolean;
}

export interface CloudHealthResult {
  ok: boolean;
  latencyMs: number;
  service: string;
  version: string;
}

export type CloudSynthesisAction = 'chunk_synthesis' | 'ask' | 'polish' | 'rebuild';
export type CloudSynthesisProvider =
  | 'gemini'
  | 'openai_transcriptions'
  | 'openai_chat_input_audio';

export interface CloudSynthesisContextBlock {
  id: string;
  sortKey: string;
  type: BlockType;
  contentMd: string;
  status: BlockStatus;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  revision?: number;
}

export interface CloudSynthesisPriorTurn {
  role: 'user' | 'assistant';
  contentMd: string;
  editSummary?: string | null;
}

export interface CloudSynthesisRequest {
  lectureId: string;
  provider?: CloudSynthesisProvider;
  model?: string;
  /** Optional raw Ogg/Opus bytes (validated as OggS and encoded as audioOggBase64). */
  audioOggBytes?: Uint8Array;
  /** Optional raw PCM16 WAV bytes (validated as RIFF....WAVE and encoded as audioWavBase64). */
  audioWavBytes?: Uint8Array;
  transcriptHint?: string;
  fullTranscript?: string;
  question?: string;
  priorTurns?: readonly CloudSynthesisPriorTurn[];
  courseGlossary?: string;
  preferences?: Partial<StudioPreferences> & { noteLanguage?: string };
  existingBlocks: readonly CloudSynthesisContextBlock[];
  /** Opt-in Stage 1A visual cues piggyback (Meeting Mode with active screen tap only). */
  enableVisualCues?: boolean;
  /** Opt-in Server-Sent Events streaming response parsing (`Accept: text/event-stream`). */
  stream?: boolean;
}

export interface CloudSanitizedBlockPayload {
  id: string;
  sortKey?: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
  audioStartMs: number;
  audioEndMs: number;
  status: Exclude<BlockStatus, 'user_locked'>;
}

export type CloudSanitizedBlockMutation =
  | { type: 'insert'; afterBlockId: string | null; block: CloudSanitizedBlockPayload }
  | { type: 'update'; block: CloudSanitizedBlockPayload }
  | { type: 'retract'; blockId: string; reason: string | null; supersededBy: string | null }
  | {
      type: 'replace';
      retractedBlockId: string;
      reason: string | null;
      replacement: CloudSanitizedBlockPayload;
    };

export interface CloudSynthesisCitation {
  label: string;
  blockId: string | null;
  audioStartMs: number | null;
}

export interface CloudSynthesisResult {
  action: CloudSynthesisAction;
  lectureId: string;
  provider: CloudSynthesisProvider;
  model: string;
  audioDeliveryMode: 'ogg_passthrough' | 'wav_passthrough' | 'wav_transcode' | 'text_only';
  verbatimTranscript: string;
  answerMd: string | null;
  citations: CloudSynthesisCitation[];
  mutations: CloudSanitizedBlockMutation[];
  skippedLockedBlockIds: string[];
  visualCues?: VisualCue[];
  suggestedQuestions?: string[];
}

export type CloudVisualGroundingMode = VisualGroundingMode;
export type CloudVisualGroundingEntityAction = VisualGroundingEntityAction;
export type CloudVisualGroundingFrameInput = VisualGroundingFrameInput;
export type CloudVisualGroundingCueInput = VisualGroundingCueInput;
export type CloudVisualGroundingActiveEntityInput = VisualGroundingActiveEntityInput;
export type CloudVisualGroundingRequest = VisualGroundingRequestBase;

export interface CloudVisualGroundingUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs?: number;
}

export interface CloudVisualGroundingResult extends VisualGroundingResultBase {
  action: 'visual_grounding';
  lectureId: string;
  mode: CloudVisualGroundingMode;
  provider: 'gemini';
  model: string;
  usage?: CloudVisualGroundingUsage;
}

const VALID_SYNTHESIS_ACTIONS: ReadonlySet<string> = new Set<CloudSynthesisAction>([
  'chunk_synthesis',
  'ask',
  'polish',
  'rebuild',
]);

// ─── Strict Validation Helpers ───────────────────────────────────────────────

/**
 * Enforces HTTPS-only cloud base URLs with a strict loopback dev exception
 * (`http://127.0.0.1` or `http://localhost` ONLY). Rejects credentials, control chars,
 * query/hash fragments, non-loopback HTTP, and cloud metadata hosts.
 */
export function validateCloudBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || rawUrl.length > 1024) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }
  const trimmed = rawUrl.trim();
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }

  const host = normalizeHostForChecks(parsed.hostname);
  if (isBlockedMetadataHost(host)) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }

  const isHttps = parsed.protocol === 'https:';
  const isStrictLoopbackHttp = parsed.protocol === 'http:' && isStrictCloudLoopbackHost(host);

  if (!isHttps && !isStrictLoopbackHttp) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }

  // Normalize without trailing slash
  const basePath = stripTrailingChar(parsed.pathname, 0x2f);
  return `${parsed.origin}${basePath}`;
}

export function isValidOggSBlob(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < MIN_OGG_PAGE_HEADER_BYTES) {
    return false;
  }
  for (let i = 0; i < OGG_MAGIC.length; i += 1) {
    if (bytes[i] !== OGG_MAGIC[i]) return false;
  }
  // stream_structure_version must be 0x00 per RFC 3533
  if (bytes[4] !== 0x00) return false;
  const pageSegments = bytes[26]!;
  return bytes.byteLength >= 27 + pageSegments;
}

export function isValidWavBlob(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < MIN_WAV_HEADER_BYTES) {
    return false;
  }
  for (let i = 0; i < RIFF_MAGIC.length; i += 1) {
    if (bytes[i] !== RIFF_MAGIC[i]) return false;
  }
  for (let i = 0; i < WAVE_MAGIC.length; i += 1) {
    if (bytes[8 + i] !== WAVE_MAGIC[i]) return false;
  }
  return true;
}

export function isValidWebpBlob(bytes: Uint8Array): boolean {
  return hasWebpMagicBytes(bytes);
}

export function isValidJpegBlob(bytes: Uint8Array): boolean {
  return hasJpegMagicBytes(bytes);
}

interface ParsedSseEvent {
  eventName: string;
  parsed: unknown;
}

function parseSseEventBlock(rawBlock: string): ParsedSseEvent | null {
  if (!rawBlock.trim()) return null;
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const line of rawBlock.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      const afterColon = line.slice('data:'.length);
      dataLines.push(afterColon.startsWith(' ') ? afterColon.slice(1) : afterColon);
    }
  }
  if (dataLines.length === 0) return null;
  const rawData = dataLines.join('\n').trim();
  if (!rawData) return null;
  try {
    return { eventName, parsed: JSON.parse(rawData) };
  } catch {
    return null;
  }
}

function extractSseVisualCueSource(parsed: unknown): unknown {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    return record['visualCues'] ?? record['visual_cues'];
  }
  return undefined;
}

function applyDoneSseEvent(
  state: CloudSynthesisResult,
  obj: Record<string, unknown>,
): void {
  if (typeof obj['action'] === 'string' && VALID_SYNTHESIS_ACTIONS.has(obj['action'])) {
    state.action = obj['action'] as CloudSynthesisAction;
  }
  if (typeof obj['model'] === 'string' && obj['model'].trim().length > 0) {
    state.model = obj['model'];
  }
  if (
    obj['provider'] === 'gemini' ||
    obj['provider'] === 'openai_transcriptions' ||
    obj['provider'] === 'openai_chat_input_audio'
  ) {
    state.provider = obj['provider'];
  }
  if (
    obj['audioDeliveryMode'] === 'ogg_passthrough' ||
    obj['audioDeliveryMode'] === 'wav_passthrough' ||
    obj['audioDeliveryMode'] === 'wav_transcode' ||
    obj['audioDeliveryMode'] === 'text_only'
  ) {
    state.audioDeliveryMode = obj['audioDeliveryMode'];
  }
}

function applySynthesisSseEvent(
  state: CloudSynthesisResult,
  eventName: string,
  obj: Record<string, unknown>,
): void {
  if (eventName === 'transcript') {
    if (typeof obj['text'] === 'string') {
      state.verbatimTranscript = obj['text'];
    }
    return;
  }
  if (eventName === 'answer') {
    state.answerMd = typeof obj['answerMd'] === 'string' ? obj['answerMd'] : null;
    if (Array.isArray(obj['citations'])) {
      state.citations = obj['citations'] as CloudSynthesisCitation[];
    }
    return;
  }
  if (eventName === 'mutations') {
    if (typeof obj['lectureId'] === 'string' && obj['lectureId'].trim().length > 0) {
      state.lectureId = obj['lectureId'];
    }
    if (Array.isArray(obj['mutations'])) {
      state.mutations = obj['mutations'] as CloudSanitizedBlockMutation[];
    }
    if (Array.isArray(obj['skippedLockedBlockIds'])) {
      state.skippedLockedBlockIds = obj['skippedLockedBlockIds'].filter(
        (id): id is string => typeof id === 'string',
      );
    }
    return;
  }
  if (eventName === 'done') {
    applyDoneSseEvent(state, obj);
  }
}

export function parseSynthesisSseText(
  sseText: string,
  defaults: {
    action: CloudSynthesisAction;
    lectureId: string;
    provider: CloudSynthesisProvider;
    model: string;
  },
): CloudSynthesisResult {
  const state: CloudSynthesisResult = {
    action: defaults.action,
    lectureId: defaults.lectureId,
    provider: defaults.provider,
    model: defaults.model,
    audioDeliveryMode: 'text_only',
    verbatimTranscript: '',
    answerMd: null,
    citations: [],
    mutations: [],
    skippedLockedBlockIds: [],
  };
  let visualCues: VisualCue[] | undefined;

  for (const rawBlock of sseText.split(/\r?\n\r?\n/)) {
    const ev = parseSseEventBlock(rawBlock);
    if (!ev) continue;
    if (ev.eventName === 'visual_cues') {
      const sanitized = sanitizeVisualCues(extractSseVisualCueSource(ev.parsed));
      const existing = visualCues ?? [];
      const remaining = Math.max(0, MAX_SSE_VISUAL_CUES - existing.length);
      visualCues = remaining > 0 ? [...existing, ...sanitized.slice(0, remaining)] : existing;
      continue;
    }
    if (!ev.parsed || typeof ev.parsed !== 'object' || Array.isArray(ev.parsed)) continue;
    applySynthesisSseEvent(state, ev.eventName, ev.parsed as Record<string, unknown>);
  }

  return visualCues !== undefined ? { ...state, visualCues } : state;
}

function parseNonNegTruncatedInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return fallback;
}

function parseCloudVisualUsage(rawUsage: unknown): CloudVisualGroundingUsage | undefined {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) return undefined;
  const u = rawUsage as Record<string, unknown>;
  const inputTokens = parseNonNegTruncatedInt(u['inputTokens'], 0);
  const outputTokens = parseNonNegTruncatedInt(u['outputTokens'], 0);
  const totalTokens = parseNonNegTruncatedInt(u['totalTokens'], inputTokens + outputTokens);
  const latencyMs =
    typeof u['latencyMs'] === 'number' && Number.isFinite(u['latencyMs']) && u['latencyMs'] >= 0
      ? Math.trunc(u['latencyMs'])
      : undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
}

function resolveCloudVisualArtifactAndAction(
  obj: Record<string, unknown>,
  mode: CloudVisualGroundingMode,
  visualAddsValue: boolean,
  validEntityIds: ReadonlySet<string>,
): {
  artifactType: ScreenCaptureVlmArtifactType;
  entityAction: CloudVisualGroundingEntityAction;
  matchedEntityId: string | null;
} {
  const rawArtifactType = obj['artifactType'] ?? obj['artifact_type'];
  let artifactType: ScreenCaptureVlmArtifactType = 'none_noise';
  if (
    typeof rawArtifactType === 'string' &&
    (rawArtifactType === 'none_noise' ||
      VALID_SCREEN_CAPTURE_ARTIFACT_TYPES.has(rawArtifactType as ScreenCaptureArtifactType))
  ) {
    artifactType = rawArtifactType as ScreenCaptureVlmArtifactType;
  }
  if (mode === 'ground' && !visualAddsValue) {
    artifactType = 'none_noise';
  }

  const rawMatchedEntityId = obj['matchedEntityId'] ?? obj['matched_entity_id'];
  const trimmedMatched =
    typeof rawMatchedEntityId === 'string' ? rawMatchedEntityId.trim() : '';
  const matchedEntityId =
    artifactType !== 'none_noise' && trimmedMatched.length > 0 && validEntityIds.has(trimmedMatched)
      ? trimmedMatched
      : null;

  const rawEntityAction = obj['entityAction'] ?? obj['entity_action'];
  let entityAction: CloudVisualGroundingEntityAction = 'noop_duplicate';
  if (
    artifactType !== 'none_noise' &&
    typeof rawEntityAction === 'string' &&
    VALID_VISUAL_GROUNDING_ENTITY_ACTIONS.has(rawEntityAction as CloudVisualGroundingEntityAction)
  ) {
    entityAction = rawEntityAction as CloudVisualGroundingEntityAction;
  }
  if (
    (entityAction === 'upgrade_inplace' || entityAction === 'append_revision') &&
    matchedEntityId === null
  ) {
    entityAction = 'create_new';
  }

  return { artifactType, entityAction, matchedEntityId };
}

function sanitizeVisualGroundingResponse(
  raw: unknown,
  fallback: {
    lectureId: string;
    mode: CloudVisualGroundingMode;
    frameCount: number;
    validEntityIds: ReadonlySet<string>;
  },
): CloudVisualGroundingResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudSyncError({
      status: 502,
      hostErrorCode: 'INTERNAL_ERROR',
      reason: 'INTERNAL_ERROR',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
    });
  }
  const obj = raw as Record<string, unknown>;
  const lectureId =
    typeof obj['lectureId'] === 'string' && obj['lectureId'].trim().length > 0
      ? obj['lectureId'].trim()
      : fallback.lectureId;
  const mode: CloudVisualGroundingMode =
    obj['mode'] === 'triage' || obj['mode'] === 'ground' ? obj['mode'] : fallback.mode;
  const model =
    typeof obj['model'] === 'string' && obj['model'].trim().length > 0
      ? obj['model'].trim()
      : DEFAULT_AI_MODEL;

  const rawFrameIdx = obj['selectedFrameIndex'] ?? obj['selected_frame_index'];
  const maxFrameIdx = Math.max(0, fallback.frameCount - 1);
  const selectedFrameIndex =
    typeof rawFrameIdx === 'number' && Number.isFinite(rawFrameIdx)
      ? Math.max(0, Math.min(maxFrameIdx, Math.trunc(rawFrameIdx)))
      : 0;

  const visualAddsValue = (obj['visualAddsValue'] ?? obj['visual_adds_value']) === true;
  const isCapturableArtifact =
    (obj['isCapturableArtifact'] ?? obj['is_capturable_artifact']) === true &&
    (mode === 'triage' || visualAddsValue);

  const { artifactType, entityAction, matchedEntityId } = resolveCloudVisualArtifactAndAction(
    obj,
    mode,
    visualAddsValue,
    fallback.validEntityIds,
  );

  const rawCanonicalLabel = obj['canonicalLabel'] ?? obj['canonical_label'];
  const canonicalLabel =
    typeof rawCanonicalLabel === 'string'
      ? sanitizeCaptureInlineText(rawCanonicalLabel, SCREEN_CAPTURE_MAX_TITLE_CHARS)
      : '';

  const rawContentState = obj['contentState'] ?? obj['content_state'];
  const contentState: ScreenCaptureRevisionState =
    typeof rawContentState === 'string' &&
    VALID_SCREEN_CAPTURE_REVISION_STATES.has(rawContentState as ScreenCaptureRevisionState)
      ? (rawContentState as ScreenCaptureRevisionState)
      : 'reference';

  const stageBox2d = normalizeBox2d(obj['stageBox2d'] ?? obj['stage_box_2d']);
  const targetBox2d = normalizeBox2d(obj['targetBox2d'] ?? obj['target_box_2d']);

  const visibleItemsCount = parseNonNegTruncatedInt(
    obj['visibleItemsCount'] ?? obj['visible_items_count'],
    0,
  );

  const rawDisambiguation = obj['multiItemDisambiguation'] ?? obj['multi_item_disambiguation'];
  const cleanDisambig =
    typeof rawDisambiguation === 'string'
      ? sanitizeCaptureInlineText(rawDisambiguation, 200)
      : '';
  const multiItemDisambiguation = cleanDisambig.length > 0 ? cleanDisambig : null;

  const rawOcrSummary = obj['ocrSummary'] ?? obj['ocr_summary'];
  const ocrSummary =
    typeof rawOcrSummary === 'string'
      ? sanitizeCaptureInlineText(rawOcrSummary, SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS)
      : '';

  const needsZoomRefine = (obj['needsZoomRefine'] ?? obj['needs_zoom_refine']) === true;

  const rawConfidence = obj['confidence'];
  const confidence =
    typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
      ? Math.max(0, Math.min(1, rawConfidence))
      : 0;

  const usage = parseCloudVisualUsage(obj['usage']);

  return {
    action: 'visual_grounding',
    lectureId,
    mode,
    provider: 'gemini',
    model,
    selectedFrameIndex,
    isCapturableArtifact,
    visualAddsValue,
    artifactType,
    entityAction,
    matchedEntityId,
    canonicalLabel,
    contentState,
    stageBox2d,
    targetBox2d,
    visibleItemsCount,
    multiItemDisambiguation,
    ocrSummary,
    needsZoomRefine,
    confidence,
    ...(usage !== undefined ? { usage } : {}),
  };
}

function nowMonotonicMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function normalizeModelTier(raw: unknown): CloudModelTier {
  if (raw === 'fast' || raw === 'balanced' || raw === 'deep') {
    return raw;
  }
  return 'fast';
}

function normalizeModelRoles(
  raw: unknown,
  tier: CloudModelTier,
  supportsAudio: boolean,
  isDefaultFast: boolean,
): CloudModelRole[] {
  const valid: CloudModelRole[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if ((item === 'fast' || item === 'deep') && !valid.includes(item)) {
        valid.push(item);
      }
    }
  }
  if (valid.length > 0) return valid;
  const derived: CloudModelRole[] = [];
  if (supportsAudio || tier === 'fast' || isDefaultFast) {
    derived.push('fast');
  }
  derived.push('deep');
  return derived;
}

function sanitizeModelCatalogResponse(raw: unknown): CloudModelCatalog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudSyncError({
      status: 502,
      hostErrorCode: 'INTERNAL_ERROR',
      reason: 'INTERNAL_ERROR',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
    });
  }
  const obj = raw as Record<string, unknown>;
  const rawModels = Array.isArray(obj['models']) ? obj['models'] : [];
  const models: CloudServerModel[] = [];
  const seenIds = new Set<string>();

  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (rec['enabled'] === false) continue;
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const displayName = typeof rec['displayName'] === 'string' ? rec['displayName'].trim() : '';
    if (!id || !CLOUD_MODEL_ID_REGEX.test(id) || !displayName || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    const provider =
      typeof rec['provider'] === 'string' && rec['provider'].trim().length > 0
        ? rec['provider'].trim().toLowerCase()
        : 'gemini';
    const tier = normalizeModelTier(rec['tier']);
    const supportsAudio = typeof rec['supportsAudio'] === 'boolean' ? rec['supportsAudio'] : true;
    const supportsNativeOgg =
      typeof rec['supportsNativeOgg'] === 'boolean' ? rec['supportsNativeOgg'] : supportsAudio;
    const supportsStreaming =
      typeof rec['supportsStreaming'] === 'boolean' ? rec['supportsStreaming'] : true;
    const priority =
      typeof rec['priority'] === 'number' && Number.isFinite(rec['priority'])
        ? Math.trunc(rec['priority'])
        : 100;
    const description =
      typeof rec['description'] === 'string' && rec['description'].trim().length > 0
        ? rec['description'].trim()
        : undefined;
    const isDefaultFast = rec['isDefaultFast'] === true;
    const isDefaultDeep = rec['isDefaultDeep'] === true;
    const roles = normalizeModelRoles(rec['roles'], tier, supportsAudio, isDefaultFast);

    models.push({
      id,
      displayName,
      provider,
      tier,
      roles,
      supportsAudio,
      supportsNativeOgg,
      supportsStreaming,
      priority,
      ...(description !== undefined ? { description } : {}),
      isDefaultFast,
      isDefaultDeep,
    });
  }

  models.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.id.localeCompare(b.id)));

  const rawDefaultFast =
    typeof obj['defaultFastModel'] === 'string'
      ? obj['defaultFastModel'].trim()
      : typeof obj['defaultFastModelId'] === 'string'
        ? obj['defaultFastModelId'].trim()
        : '';
  const rawDefaultDeep =
    typeof obj['defaultDeepModel'] === 'string'
      ? obj['defaultDeepModel'].trim()
      : typeof obj['defaultDeepModelId'] === 'string'
        ? obj['defaultDeepModelId'].trim()
        : '';

  const fallbackFast =
    models.find((m) => m.isDefaultFast)?.id ??
    models.find((m) => m.roles.includes('fast') && m.supportsAudio)?.id ??
    models[0]?.id ??
    DEFAULT_AI_MODEL;
  const fallbackDeep =
    models.find((m) => m.isDefaultDeep)?.id ??
    models.find((m) => m.roles.includes('deep'))?.id ??
    models[0]?.id ??
    DEFAULT_AI_MODEL;

  const defaultFastModel =
    rawDefaultFast && CLOUD_MODEL_ID_REGEX.test(rawDefaultFast) && (models.length === 0 || seenIds.has(rawDefaultFast))
      ? rawDefaultFast
      : fallbackFast;
  const defaultDeepModel =
    rawDefaultDeep && CLOUD_MODEL_ID_REGEX.test(rawDefaultDeep) && (models.length === 0 || seenIds.has(rawDefaultDeep))
      ? rawDefaultDeep
      : fallbackDeep;

  for (const m of models) {
    m.isDefaultFast = m.id === defaultFastModel;
    m.isDefaultDeep = m.id === defaultDeepModel;
  }

  const catalogVersion =
    typeof obj['catalogVersion'] === 'number' &&
    Number.isSafeInteger(obj['catalogVersion']) &&
    obj['catalogVersion'] >= 0
      ? obj['catalogVersion']
      : 1;
  const updatedAt =
    typeof obj['updatedAt'] === 'number' && Number.isFinite(obj['updatedAt']) && obj['updatedAt'] >= 0
      ? Math.trunc(obj['updatedAt'])
      : 0;

  return {
    catalogVersion,
    updatedAt,
    defaultFastModel,
    defaultDeepModel,
    models,
    ...(typeof obj['authenticated'] === 'boolean' ? { authenticated: obj['authenticated'] } : {}),
    ...(typeof obj['serverModeAvailable'] === 'boolean'
      ? { serverModeAvailable: obj['serverModeAvailable'] }
      : {}),
    ...(obj['serverModeReason'] === 'disabled' || obj['serverModeReason'] === 'no_provider_keys'
      ? { serverModeReason: obj['serverModeReason'] }
      : {}),
    ...(typeof obj['byokAllowed'] === 'boolean' ? { byokAllowed: obj['byokAllowed'] } : {}),
  };
}

function assertValidLectureId(lectureId: string): string {
  if (typeof lectureId !== 'string' || !ENTITY_ID_REGEX.test(lectureId)) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_INPUT',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
    });
  }
  return lectureId;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let part = '';
    for (let j = 0; j < slice.byteLength; j += 1) {
      part += String.fromCharCode(slice[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
  tooLargeReason: CloudSyncErrorReason,
  tooLargeMessage: string,
): Promise<Uint8Array> {
  const lenHeader = response.headers.get('content-length');
  if (lenHeader !== null && /^\d+$/.test(lenHeader.trim())) {
    const declared = Number.parseInt(lenHeader.trim(), 10);
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new CloudSyncError({
        status: 413,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: tooLargeReason,
        userMessage: tooLargeMessage,
      });
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new CloudSyncError({
        status: 413,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: tooLargeReason,
        userMessage: tooLargeMessage,
      });
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CloudSyncError({
          status: 413,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: tooLargeReason,
          userMessage: tooLargeMessage,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface ParsedContentRange {
  start: number;
  end: number;
  totalBytes: number | null;
}

function parseContentRangeHeader(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match || !match[1] || !match[2] || !match[3]) return null;
  const start = Number.parseInt(match[1], 10);
  const end = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  if (match[3] === '*') {
    return { start, end, totalBytes: null };
  }
  const totalBytes = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= end) {
    return null;
  }
  return { start, end, totalBytes };
}

function validatePushOpInput(op: unknown): op is CloudSyncOpInput {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
  const candidate = op as Record<string, unknown>;
  const clientOpId = candidate['clientOpId'];
  if (
    typeof clientOpId !== 'string' ||
    clientOpId.length < 1 ||
    clientOpId.length > 128 ||
    clientOpId.startsWith(RESERVED_REBALANCE_OP_PREFIX)
  ) {
    return false;
  }
  if (
    typeof candidate['opKind'] !== 'string' ||
    !VALID_CLIENT_SYNC_OP_KINDS.has(candidate['opKind'])
  ) {
    return false;
  }
  const lectureOptional = ENTITY_ONLY_SYNC_OP_KINDS.has(candidate['opKind']);
  const rawLectureId = candidate['lectureId'];
  const lectureValid = lectureOptional
    ? rawLectureId === undefined ||
      rawLectureId === '' ||
      (typeof rawLectureId === 'string' && ENTITY_ID_REGEX.test(rawLectureId))
    : typeof rawLectureId === 'string' && ENTITY_ID_REGEX.test(rawLectureId);
  if (
    !lectureValid ||
    typeof candidate['entityId'] !== 'string' ||
    !ENTITY_ID_REGEX.test(candidate['entityId'])
  ) {
    return false;
  }
  if (candidate['actor'] !== 'user' && candidate['actor'] !== 'ai_synthesis') {
    return false;
  }
  const payload = candidate['payload'];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const baseRevision = candidate['baseRevision'];
  if (
    baseRevision !== undefined &&
    baseRevision !== null &&
    (typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 0)
  ) {
    return false;
  }
  return true;
}

export interface CloudSyncClientOptions {
  baseUrl: string;
  /**
   * In-memory bearer token callback. Never persisted to persistent browser storage or Service Worker cache.
   */
  getAuthToken?: () => string | null | Promise<string | null>;
  /**
   * Enable HttpOnly cookie auth (`credentials: 'include'`) when no in-memory bearer token is returned.
   */
  useCookieAuth?: boolean;
  fetchFn?: typeof fetch;
  maxAudioBytes?: number;
  maxSynthesisAudioBytes?: number;
  visualGroundingTimeoutMs?: number;
}

/**
 * Zero-trust browser/worker HTTP client speaking to Keyleaf's `cloud-backbone/worker/` routes:
 * - `POST /v1/sync/ops` & `GET /v1/sync/ops`
 * - `POST /v1/sync/rebalance`
 * - `PUT /v1/audio/:lectureId` (OggS verified before send) & `GET /v1/audio/:lectureId` (HTTP Range)
 * - `POST /v1/synthesis/:action` (`ask`, `polish`, `rebuild`, `chunk_synthesis`)
 *
 * Security invariants:
 * - Enforces HTTPS-only base URL (strict `http://127.0.0.1` / `http://localhost` dev exception only)
 * - Holds auth token strictly via in-memory callback (zero persistent browser storage access)
 * - Uses `redirect: 'error'` and `cache: 'no-store'` on every request
 * - Maps 409 CONFLICT (`user_locked`) and all HTTP/network failures into jargon-free user copy
 */
export class CloudSyncClient {
  readonly baseUrl: string;
  private readonly getAuthToken?: () => string | null | Promise<string | null>;
  private readonly useCookieAuth: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly maxAudioBytes: number;
  private readonly maxSynthesisAudioBytes: number;
  private readonly visualGroundingTimeoutMs: number;

  constructor(options: CloudSyncClientOptions) {
    this.baseUrl = validateCloudBaseUrl(options.baseUrl);
    this.getAuthToken = options.getAuthToken;
    this.useCookieAuth = options.useCookieAuth ?? false;
    this.fetchFn = bindDefaultFetch(options.fetchFn);
    this.maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
    const rawSynthesisCap = options.maxSynthesisAudioBytes ?? DEFAULT_MAX_SYNTHESIS_AUDIO_BYTES;
    this.maxSynthesisAudioBytes =
      typeof rawSynthesisCap === 'number' && Number.isFinite(rawSynthesisCap) && rawSynthesisCap > 0
        ? Math.min(this.maxAudioBytes, Math.trunc(rawSynthesisCap))
        : Math.min(this.maxAudioBytes, DEFAULT_MAX_SYNTHESIS_AUDIO_BYTES);
    const rawVisionTimeout = options.visualGroundingTimeoutMs;
    this.visualGroundingTimeoutMs =
      typeof rawVisionTimeout === 'number' && Number.isFinite(rawVisionTimeout) && rawVisionTimeout >= 20
        ? Math.trunc(rawVisionTimeout)
        : 15_000;
  }

  hasAuthConfigured(): boolean {
    return Boolean(this.getAuthToken || this.useCookieAuth);
  }

  async canAuthenticate(): Promise<boolean> {
    try {
      await this.resolveAuthHeader(true);
      return true;
    } catch {
      return false;
    }
  }

  async checkHealth(signal?: AbortSignal): Promise<CloudHealthResult> {
    const startMs = nowMonotonicMs();
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/v1/health`, {
        method: 'GET',
        headers: new Headers({ Accept: 'application/json' }),
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
        signal,
      });
    } catch {
      throw new CloudSyncError({
        status: 0,
        hostErrorCode: 'NETWORK_ERROR',
        reason: 'NETWORK_UNAVAILABLE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.NETWORK_UNAVAILABLE,
      });
    }

    if (!response.ok) {
      throw await this.mapHttpErrorResponse(response);
    }

    const parsed = await this.parseJsonResponse<{
      ok?: unknown;
      service?: unknown;
      version?: unknown;
    }>(response, MAX_HEALTH_RESPONSE_BYTES);
    const latencyMs = Math.max(0, Math.round(nowMonotonicMs() - startMs));
    return {
      ok: parsed.ok === true,
      latencyMs,
      service: typeof parsed.service === 'string' ? parsed.service : '',
      version: typeof parsed.version === 'string' ? parsed.version : '',
    };
  }

  async listServerModels(signal?: AbortSignal): Promise<CloudModelCatalog> {
    const res = await this.fetchWithAuth(
      '/v1/models',
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      },
      false,
    );
    const parsed = await this.parseJsonResponse<unknown>(res, MAX_MODEL_CATALOG_RESPONSE_BYTES);
    return sanitizeModelCatalogResponse(parsed);
  }

  async pushOps(
    ops: readonly CloudSyncOpInput[],
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; keepalive?: boolean },
  ): Promise<CloudPushOpsResponse> {
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_PUSH_BATCH_SIZE) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }
    for (const op of ops) {
      if (!validatePushOpInput(op)) {
        throw new CloudSyncError({
          status: 400,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'INVALID_INPUT',
          userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
        });
      }
    }

    const normalizedOps = ops.map((op) => ({
      ...op,
      lectureId: op.lectureId ?? '',
    }));

    const isSignal =
      signalOrOptions !== undefined &&
      typeof AbortSignal !== 'undefined' &&
      signalOrOptions instanceof AbortSignal;
    const signal = isSignal ? signalOrOptions : (signalOrOptions as { signal?: AbortSignal } | undefined)?.signal;
    const keepalive = !isSignal
      ? Boolean((signalOrOptions as { keepalive?: boolean } | undefined)?.keepalive)
      : false;

    const res = await this.authorizedFetch('/v1/sync/ops', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: normalizedOps }),
      signal,
      ...(keepalive ? { keepalive: true } : {}),
    });
    const parsed = await this.parseJsonResponse<{
      results?: CloudSyncOpResult[];
      shouldRebalanceLectureIds?: string[];
    }>(res);

    const results = Array.isArray(parsed.results) ? parsed.results : [];
    const shouldRebalanceLectureIds = Array.isArray(parsed.shouldRebalanceLectureIds)
      ? parsed.shouldRebalanceLectureIds
      : [];
    const lockedConflicts = results.filter(
      (r) => r.outcome === 'CONFLICT' && r.conflictReason === 'USER_LOCKED',
    );
    return { results, shouldRebalanceLectureIds, lockedConflicts };
  }

  async pullOps(
    afterSeq = 0,
    limit = 100,
    signal?: AbortSignal,
  ): Promise<CloudPullOpsResponse> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }
    const safeLimit = Number.isSafeInteger(limit)
      ? Math.max(1, Math.min(MAX_PULL_LIMIT, limit))
      : 100;

    const res = await this.authorizedFetch(
      `/v1/sync/ops?afterSeq=${afterSeq}&limit=${safeLimit}`,
      {
        method: 'GET',
        signal,
      },
    );
    return this.parseJsonResponse<CloudPullOpsResponse>(res);
  }

  async rebalanceLecture(lectureId: string, signal?: AbortSignal): Promise<CloudRebalanceResponse> {
    const safeId = assertValidLectureId(lectureId);
    const res = await this.authorizedFetch('/v1/sync/rebalance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lectureId: safeId }),
      signal,
    });
    return this.parseJsonResponse<CloudRebalanceResponse>(res);
  }

  async uploadAudio(
    lectureId: string,
    oggBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<CloudAudioUploadMetadata> {
    const safeId = assertValidLectureId(lectureId);
    if (!isValidOggSBlob(oggBytes)) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_AUDIO',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_AUDIO,
      });
    }
    if (oggBytes.byteLength > this.maxAudioBytes) {
      throw new CloudSyncError({
        status: 413,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'AUDIO_TOO_LARGE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
      });
    }

    const bodyCopy = new Uint8Array(oggBytes.byteLength);
    bodyCopy.set(oggBytes);

    const res = await this.authorizedFetch(`/v1/audio/${safeId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/ogg' },
      body: bodyCopy,
      signal,
    });
    return this.parseJsonResponse<CloudAudioUploadMetadata>(res);
  }

  async deleteAudio(
    lectureId: string,
    signal?: AbortSignal,
  ): Promise<{ deleted: boolean; lectureId: string }> {
    const safeId = assertValidLectureId(lectureId);
    const res = await this.authorizedFetch(`/v1/audio/${safeId}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (res.status === 204) {
      return { deleted: true, lectureId: safeId };
    }
    const parsed = await this.parseJsonResponse<{ deleted?: unknown; lectureId?: unknown }>(
      res,
      MAX_HEALTH_RESPONSE_BYTES,
    );
    return {
      deleted: parsed.deleted !== false,
      lectureId: typeof parsed.lectureId === 'string' && parsed.lectureId ? parsed.lectureId : safeId,
    };
  }

  async downloadAudio(
    lectureId: string,
    range?: CloudAudioByteRange,
    signal?: AbortSignal,
  ): Promise<CloudAudioDownloadResult> {
    const safeId = assertValidLectureId(lectureId);
    const headers: Record<string, string> = {};
    if (range !== undefined) {
      if (!Number.isSafeInteger(range.start) || range.start < 0) {
        throw new CloudSyncError({
          status: 416,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'AUDIO_RANGE_INVALID',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_RANGE_INVALID,
        });
      }
      if (range.end !== undefined) {
        if (!Number.isSafeInteger(range.end) || range.end < range.start) {
          throw new CloudSyncError({
            status: 416,
            hostErrorCode: 'VALIDATION_ERROR',
            reason: 'AUDIO_RANGE_INVALID',
            userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_RANGE_INVALID,
          });
        }
        headers['Range'] = `bytes=${range.start}-${range.end}`;
      } else {
        headers['Range'] = `bytes=${range.start}-`;
      }
    }

    const res = await this.authorizedFetch(`/v1/audio/${safeId}`, {
      method: 'GET',
      headers,
      signal,
    });

    if (range !== undefined) {
      // Ranged audio seeks MUST receive 206 Partial Content with a verified matching Content-Range
      // so a misconfigured server/proxy ignoring Range can never cause a 50 MiB RAM spike or offset drift.
      if (res.status !== 206) {
        await res.body?.cancel().catch(() => undefined);
        throw new CloudSyncError({
          status: res.status,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'AUDIO_RANGE_INVALID',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_RANGE_INVALID,
        });
      }
      const contentRange = res.headers.get('content-range');
      const parsedRange = parseContentRangeHeader(contentRange);
      if (
        !parsedRange ||
        parsedRange.start !== range.start ||
        (range.end !== undefined && parsedRange.end > range.end)
      ) {
        await res.body?.cancel().catch(() => undefined);
        throw new CloudSyncError({
          status: 206,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'AUDIO_RANGE_INVALID',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_RANGE_INVALID,
        });
      }
      const rangeByteCap = Math.min(this.maxAudioBytes, parsedRange.end - parsedRange.start + 1);
      const bytes = await readResponseBytesLimited(
        res,
        rangeByteCap,
        'AUDIO_TOO_LARGE',
        CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
      );
      return {
        lectureId: safeId,
        bytes,
        status: 206,
        contentRange,
        totalBytes: parsedRange.totalBytes,
        etag: res.headers.get('etag'),
      };
    }

    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => undefined);
      throw new CloudSyncError({
        status: res.status,
        hostErrorCode: 'INTERNAL_ERROR',
        reason: 'INTERNAL_ERROR',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
      });
    }

    const bytes = await readResponseBytesLimited(
      res,
      this.maxAudioBytes,
      'AUDIO_TOO_LARGE',
      CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
    );
    const contentRange = res.headers.get('content-range');
    const parsedRange = parseContentRangeHeader(contentRange);
    return {
      lectureId: safeId,
      bytes,
      status: res.status === 206 ? 206 : 200,
      contentRange,
      totalBytes: parsedRange?.totalBytes ?? (res.status === 200 ? bytes.byteLength : null),
      etag: res.headers.get('etag'),
    };
  }

  async runSynthesis(
    action: CloudSynthesisAction,
    request: CloudSynthesisRequest,
    signal?: AbortSignal,
  ): Promise<CloudSynthesisResult> {
    if (!VALID_SYNTHESIS_ACTIONS.has(action)) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }
    const safeLectureId = assertValidLectureId(request.lectureId);
    if (action === 'ask' && (!request.question || request.question.trim().length === 0)) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }

    if (request.audioOggBytes !== undefined && request.audioWavBytes !== undefined) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }

    let audioOggBase64: string | undefined;
    if (request.audioOggBytes !== undefined) {
      if (!isValidOggSBlob(request.audioOggBytes)) {
        throw new CloudSyncError({
          status: 400,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'INVALID_AUDIO',
          userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_AUDIO,
        });
      }
      if (request.audioOggBytes.byteLength > this.maxSynthesisAudioBytes) {
        throw new CloudSyncError({
          status: 413,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'AUDIO_TOO_LARGE',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
        });
      }
      audioOggBase64 = encodeBytesToBase64(request.audioOggBytes);
    }

    let audioWavBase64: string | undefined;
    if (request.audioWavBytes !== undefined) {
      if (!isValidWavBlob(request.audioWavBytes)) {
        throw new CloudSyncError({
          status: 400,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'INVALID_AUDIO',
          userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_AUDIO,
        });
      }
      if (request.audioWavBytes.byteLength > this.maxSynthesisAudioBytes) {
        throw new CloudSyncError({
          status: 413,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'AUDIO_TOO_LARGE',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
        });
      }
      audioWavBase64 = encodeBytesToBase64(request.audioWavBytes);
    }

    // Never forward upstreamUrl from the client (server pins upstream provider hosts).
    const payload: Record<string, unknown> = {
      lectureId: safeLectureId,
      provider: request.provider,
      model: request.model,
      audioOggBase64,
      audioWavBase64,
      transcriptHint: request.transcriptHint,
      fullTranscript: request.fullTranscript,
      question: request.question,
      ...(request.priorTurns && request.priorTurns.length > 0
        ? { priorTurns: request.priorTurns }
        : {}),
      courseGlossary: request.courseGlossary,
      preferences: request.preferences,
      existingBlocks: request.existingBlocks.map((block) => ({
        ...block,
        ...(block.codeLang !== undefined ? { codeLang: block.codeLang } : {}),
      })),
      ...(request.enableVisualCues === true ? { enableVisualCues: true } : {}),
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(request.stream === true ? { Accept: 'text/event-stream' } : {}),
    };

    const res = await this.authorizedFetch(`/v1/synthesis/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      const bytes = await readResponseBytesLimited(
        res,
        DEFAULT_MAX_JSON_RESPONSE_BYTES,
        'INTERNAL_ERROR',
        CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
      );
      const sseText = new TextDecoder('utf-8').decode(bytes);
      return parseSynthesisSseText(sseText, {
        action,
        lectureId: safeLectureId,
        provider: request.provider ?? 'gemini',
        model: request.model ?? DEFAULT_AI_MODEL,
      });
    }

    const parsed = await this.parseJsonResponse<
      CloudSynthesisResult & { visual_cues?: unknown }
    >(res);
    const rawVisualCues = parsed.visualCues ?? parsed.visual_cues;
    if (rawVisualCues !== undefined) {
      const { visual_cues: _ignoredSnakeCues, ...rest } = parsed;
      return {
        ...rest,
        visualCues: sanitizeVisualCues(rawVisualCues),
      };
    }
    return parsed;
  }

  private serializeVisualGroundingFrame(frame: CloudVisualGroundingFrameInput): {
    mimeType: 'image/webp' | 'image/jpeg';
    base64: string;
    capturedAtMs: number;
  } {
    if (
      !frame ||
      (frame.mimeType !== 'image/webp' && frame.mimeType !== 'image/jpeg') ||
      typeof frame.capturedAtMs !== 'number' ||
      !Number.isFinite(frame.capturedAtMs) ||
      frame.capturedAtMs < 0
    ) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_IMAGE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_IMAGE,
      });
    }

    let rawBytes: Uint8Array;
    let base64: string;
    if (frame.bytes !== undefined) {
      if (frame.bytes.byteLength > MAX_VISUAL_GROUNDING_FRAME_BYTES) {
        throw new CloudSyncError({
          status: 413,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'IMAGE_TOO_LARGE',
          userMessage: CLOUD_SYNC_USER_MESSAGES.IMAGE_TOO_LARGE,
        });
      }
      rawBytes = frame.bytes;
      base64 = encodeBytesToBase64(frame.bytes);
    } else if (typeof frame.base64 === 'string' && frame.base64.trim().length > 0) {
      const trimmed = frame.base64.replace(/\s+/g, '');
      const maxEncodedChars = Math.ceil((MAX_VISUAL_GROUNDING_FRAME_BYTES * 4) / 3) + 16;
      if (trimmed.length > maxEncodedChars) {
        throw new CloudSyncError({
          status: 413,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'IMAGE_TOO_LARGE',
          userMessage: CLOUD_SYNC_USER_MESSAGES.IMAGE_TOO_LARGE,
        });
      }
      const decoded = decodeBase64ToBytes(trimmed, MAX_VISUAL_GROUNDING_FRAME_BYTES);
      if (!decoded) {
        throw new CloudSyncError({
          status: 400,
          hostErrorCode: 'VALIDATION_ERROR',
          reason: 'INVALID_IMAGE',
          userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_IMAGE,
        });
      }
      rawBytes = decoded;
      base64 = trimmed;
    } else {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_IMAGE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_IMAGE,
      });
    }

    if (!hasValidCaptureImageMagic(rawBytes, frame.mimeType)) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_IMAGE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_IMAGE,
      });
    }

    return {
      mimeType: frame.mimeType,
      base64,
      capturedAtMs: Math.floor(frame.capturedAtMs),
    };
  }

  private normalizeVisualGroundingEntities(
    rawEntities: readonly CloudVisualGroundingActiveEntityInput[] | undefined,
  ): CloudVisualGroundingActiveEntityInput[] | undefined {
    if (rawEntities === undefined) return undefined;
    if (!Array.isArray(rawEntities) || rawEntities.length > MAX_VISUAL_GROUNDING_ACTIVE_ENTITIES) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }
    return rawEntities.map((entity) => ({
      entityId: entity.entityId,
      artifactType: entity.artifactType,
      canonicalLabel: entity.canonicalLabel,
    }));
  }

  private normalizeVisualGroundingPointerHint(
    rawHint: ScreenCaptureBox2d | null | undefined,
  ): ScreenCaptureBox2d | null | undefined {
    if (rawHint === undefined || rawHint === null) return rawHint;
    const normalized = normalizeBox2d(rawHint);
    if (!normalized) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }
    return normalized;
  }

  async requestVisualGrounding(
    request: CloudVisualGroundingRequest,
    signal?: AbortSignal,
  ): Promise<CloudVisualGroundingResult> {
    const safeLectureId = assertValidLectureId(request.lectureId);
    if (
      (request.mode !== 'triage' && request.mode !== 'ground') ||
      !Array.isArray(request.frames) ||
      request.frames.length < 1 ||
      request.frames.length > MAX_VISUAL_GROUNDING_FRAMES
    ) {
      throw new CloudSyncError({
        status: 400,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_INPUT',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT,
      });
    }

    const serializedFrames = request.frames.map((frame) =>
      this.serializeVisualGroundingFrame(frame),
    );
    const activeEntities = this.normalizeVisualGroundingEntities(request.activeEntities);
    const pointerHintBox2d = this.normalizeVisualGroundingPointerHint(request.pointerHintBox2d);
    const validEntityIds = new Set((activeEntities ?? []).map((entity) => entity.entityId));

    // Never forward upstreamUrl from the client (server pins upstream provider hosts).
    const payload: Record<string, unknown> = {
      lectureId: safeLectureId,
      mode: request.mode,
      frames: serializedFrames,
      ...(request.cue !== undefined ? { cue: request.cue } : {}),
      ...(activeEntities !== undefined ? { activeEntities } : {}),
      ...(pointerHintBox2d !== undefined ? { pointerHintBox2d } : {}),
    };

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      const err = new Error('Visual grounding timed out.');
      err.name = 'TimeoutError';
      controller.abort(err);
    }, this.visualGroundingTimeoutMs);

    try {
      const res = await this.authorizedFetch('/v1/synthesis/visual_grounding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const parsed = await this.parseJsonResponse<unknown>(res);
      return sanitizeVisualGroundingResponse(parsed, {
        lectureId: safeLectureId,
        mode: request.mode,
        frameCount: serializedFrames.length,
        validEntityIds,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async resolveAuthHeader(required: boolean): Promise<{
    authorization?: string;
    credentials: RequestCredentials;
  }> {
    let rawToken: string | null = null;
    if (this.getAuthToken) {
      try {
        rawToken = await this.getAuthToken();
      } catch {
        throw new CloudSyncError({
          status: 401,
          hostErrorCode: 'PERMISSION_DENIED',
          reason: 'AUTH_REQUIRED',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED,
        });
      }
    }
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (token.length > 0) {
      // Strictly allow visible ASCII non-whitespace (0x21..0x7E) to prevent header injection or Fetch TypeError.
      if (!/^[\x21-\x7e]+$/.test(token)) {
        throw new CloudSyncError({
          status: 401,
          hostErrorCode: 'PERMISSION_DENIED',
          reason: 'AUTH_REQUIRED',
          userMessage: CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED,
        });
      }
      return {
        authorization: `Bearer ${token}`,
        credentials: 'omit',
      };
    }

    if (this.useCookieAuth) {
      return { credentials: 'include' };
    }

    if (!required) {
      return { credentials: 'omit' };
    }

    throw new CloudSyncError({
      status: 401,
      hostErrorCode: 'PERMISSION_DENIED',
      reason: 'AUTH_REQUIRED',
      userMessage: CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED,
    });
  }

  private async fetchWithAuth(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      headers?: Record<string, string>;
      body?: BodyInit;
      signal?: AbortSignal;
      keepalive?: boolean;
    },
    requireAuth: boolean,
  ): Promise<Response> {
    const auth = await this.resolveAuthHeader(requireAuth);
    const headers = new Headers(init.headers);
    if (auth.authorization) {
      headers.set('Authorization', auth.authorization);
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body,
        cache: 'no-store',
        redirect: 'error',
        credentials: auth.credentials,
        signal: init.signal,
        ...(init.keepalive ? { keepalive: true } : {}),
      });
    } catch {
      throw new CloudSyncError({
        status: 0,
        hostErrorCode: 'NETWORK_ERROR',
        reason: 'NETWORK_UNAVAILABLE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.NETWORK_UNAVAILABLE,
      });
    }

    if (!response.ok) {
      throw await this.mapHttpErrorResponse(response);
    }

    return response;
  }

  private authorizedFetch(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      headers?: Record<string, string>;
      body?: BodyInit;
      signal?: AbortSignal;
      keepalive?: boolean;
    },
  ): Promise<Response> {
    return this.fetchWithAuth(path, init, true);
  }

  private async parseJsonResponse<T>(
    response: Response,
    maxBytes: number = DEFAULT_MAX_JSON_RESPONSE_BYTES,
  ): Promise<T> {
    const bytes = await readResponseBytesLimited(
      response,
      maxBytes,
      'INTERNAL_ERROR',
      CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
    );
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return JSON.parse(text) as T;
    } catch {
      throw new CloudSyncError({
        status: response.status,
        hostErrorCode: 'INTERNAL_ERROR',
        reason: 'INTERNAL_ERROR',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
      });
    }
  }

  private async mapHttpErrorResponse(response: Response): Promise<CloudSyncError> {
    const retryAfterMs = parseCloudRetryAfterMs(response.headers?.get?.('retry-after'));
    const remoteCodes: string[] = [];
    try {
      const bytes = await readResponseBytesLimited(
        response,
        64 * 1024,
        'INTERNAL_ERROR',
        CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
      );
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
        error?: { code?: unknown; reason?: unknown };
        code?: unknown;
        conflictReason?: unknown;
      };
      for (const candidate of [
        parsed?.error?.code,
        parsed?.error?.reason,
        parsed?.conflictReason,
        parsed?.code,
      ]) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          remoteCodes.push(candidate.trim().toUpperCase());
        }
      }
    } catch {
      // Never leak raw server error body into user copy
    }

    const hasCode = (targets: readonly string[]): boolean =>
      remoteCodes.some((code) => targets.includes(code));

    if (
      hasCode([
        'MODEL_NOT_FOUND',
        'MODEL_DISABLED',
        'MODEL_NOT_AVAILABLE',
        'MODEL_NOT_ALLOWED',
      ])
    ) {
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'NOT_FOUND',
        reason: 'MODEL_NOT_ALLOWED',
        userMessage: CLOUD_SYNC_USER_MESSAGES.MODEL_NOT_ALLOWED,
      });
    }

    if (hasCode(['USER_SUSPENDED'])) {
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'PERMISSION_DENIED',
        reason: 'USER_SUSPENDED',
        userMessage: CLOUD_SYNC_USER_MESSAGES.USER_SUSPENDED,
      });
    }

    if (hasCode(['QUOTA_EXCEEDED'])) {
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'NETWORK_ERROR',
        reason: 'QUOTA_EXCEEDED',
        userMessage: CLOUD_SYNC_USER_MESSAGES.QUOTA_EXCEEDED,
        retryAfterMs,
      });
    }

    if (response.status === 429 || hasCode(['RATE_LIMITED'])) {
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'NETWORK_ERROR',
        reason: 'RATE_LIMITED',
        userMessage: CLOUD_SYNC_USER_MESSAGES.RATE_LIMITED,
        retryAfterMs,
      });
    }

    if (response.status === 409) {
      const isUserLocked = remoteCodes.some(
        (code) => code === 'USER_LOCKED' || code === 'SYNC_ITEM_LOCKED' || code.includes('LOCKED'),
      );
      return new CloudSyncError({
        status: 409,
        hostErrorCode: 'CONFLICT',
        reason: isUserLocked ? 'USER_LOCKED' : 'CONFLICT',
        userMessage: isUserLocked
          ? CLOUD_SYNC_USER_MESSAGES.CONFLICT_USER_LOCKED
          : CLOUD_SYNC_USER_MESSAGES.CONFLICT_STALE,
        isUserLocked,
      });
    }

    if (response.status === 401) {
      return new CloudSyncError({
        status: 401,
        hostErrorCode: 'PERMISSION_DENIED',
        reason: 'AUTH_REQUIRED',
        userMessage: CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED,
      });
    }
    if (response.status === 403) {
      return new CloudSyncError({
        status: 403,
        hostErrorCode: 'PERMISSION_DENIED',
        reason: 'FORBIDDEN',
        userMessage: CLOUD_SYNC_USER_MESSAGES.FORBIDDEN,
      });
    }
    if (response.status === 404) {
      return new CloudSyncError({
        status: 404,
        hostErrorCode: 'NOT_FOUND',
        reason: 'NOT_FOUND',
        userMessage: CLOUD_SYNC_USER_MESSAGES.NOT_FOUND,
      });
    }
    if (response.status === 413) {
      const isImageErr = remoteCodes.some(
        (code) => code.includes('IMAGE') || code.includes('FRAME') || code.includes('VISUAL'),
      );
      return new CloudSyncError({
        status: 413,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: isImageErr ? 'IMAGE_TOO_LARGE' : 'AUDIO_TOO_LARGE',
        userMessage: isImageErr
          ? CLOUD_SYNC_USER_MESSAGES.IMAGE_TOO_LARGE
          : CLOUD_SYNC_USER_MESSAGES.AUDIO_TOO_LARGE,
      });
    }
    if (response.status === 416) {
      return new CloudSyncError({
        status: 416,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'AUDIO_RANGE_INVALID',
        userMessage: CLOUD_SYNC_USER_MESSAGES.AUDIO_RANGE_INVALID,
      });
    }
    if (response.status === 400 || response.status === 415 || response.status === 422) {
      const isAudioErr = remoteCodes.some((code) => code.includes('AUDIO'));
      const isImageErr = remoteCodes.some((code) => code.includes('IMAGE') || code.includes('FRAME'));
      let reason: CloudSyncErrorReason = 'INVALID_INPUT';
      let userMessage: string = CLOUD_SYNC_USER_MESSAGES.INVALID_INPUT;
      if (isAudioErr) {
        reason = 'INVALID_AUDIO';
        userMessage = CLOUD_SYNC_USER_MESSAGES.INVALID_AUDIO;
      } else if (isImageErr) {
        reason = 'INVALID_IMAGE';
        userMessage = CLOUD_SYNC_USER_MESSAGES.INVALID_IMAGE;
      }
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'VALIDATION_ERROR',
        reason,
        userMessage,
      });
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return new CloudSyncError({
        status: response.status,
        hostErrorCode: 'NETWORK_ERROR',
        reason: 'SERVICE_UNAVAILABLE',
        userMessage: CLOUD_SYNC_USER_MESSAGES.SERVICE_UNAVAILABLE,
        retryAfterMs,
      });
    }

    return new CloudSyncError({
      status: response.status,
      hostErrorCode: 'INTERNAL_ERROR',
      reason: 'INTERNAL_ERROR',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
    });
  }
}
