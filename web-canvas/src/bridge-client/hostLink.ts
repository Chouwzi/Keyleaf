import type { AudioRecoveryBridge } from '../shared/audioRecoveryTypes';
import type { AiChatBridge } from './aiChatTypes';
import type { AiServiceMode, ProbePersonalModelsResult } from './aiServiceConfig';
import type { CourseQaBridge } from './courseQaTypes';
import type { DocumentHistoryBridge } from './documentHistoryTypes';
import type { CloudSyncStatusSnapshot } from './pwa/cloudSyncCoordinator';
import type { StudioArtifactsBridge } from './studioArtifactBridge';
import type { QaAppliedEditSummary, QaCitation, QaTurn, RefinementPhase, RefinementStatus } from './transport';
import {
  DEFAULT_STUDIO_PREFERENCES,
  isPlainObject,
  type AbnormalTerminationInfo,
  type AppTheme,
  type BlockDelta,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type CapturePace,
  type CaptureSourceKind,
  type CaptureSourceOption,
  type Course,
  type ExportMode,
  type FinalReviewDepth,
  type HostCapabilities,
  type HostCaptureState,
  type HostDomain,
  type HostError,
  type HostErrorCode,
  type Lecture,
  type LectureStatus,
  type NoteBlock,
  type NoteSummaryStyle,
  type PermissionKind,
  type PermissionStatus,
  type SearchHit,
  type StudioPreferences,
  type ThinkingEffortMode,
  type VaultStatus,
} from './types';

export {
  DEFAULT_STUDIO_PREFERENCES,
  type AbnormalTerminationInfo,
  type AppTheme,
  type BlockDelta,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type CapturePace,
  type CaptureSourceKind,
  type CaptureSourceOption,
  type Course,
  type ExportMode,
  type FinalReviewDepth,
  type HostCapabilities,
  type HostCaptureState,
  type HostDomain,
  type HostError,
  type HostErrorCode,
  type Lecture,
  type LectureStatus,
  type NoteBlock,
  type NoteSummaryStyle,
  type PermissionKind,
  type PermissionStatus,
  type QaAppliedEditSummary,
  type QaCitation,
  type QaTurn,
  type RefinementPhase,
  type RefinementStatus,
  type SearchHit,
  type StudioPreferences,
  type VaultStatus,
};

export const HOST_LINK_FRAMES = ['intent_req', 'intent_res', 'state_patch', 'telemetry'] as const;
export type HostLinkFrameKind = (typeof HOST_LINK_FRAMES)[number];

export const HOST_LINK_DOMAINS = ['notebook', 'capture', 'playback', 'vault'] as const satisfies readonly HostDomain[];

export const HOST_ERROR_CODES = [
  'UNSUPPORTED_CAPABILITY',
  'VALIDATION_ERROR',
  'CONFLICT',
  'VAULT_CORRUPTED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'NETWORK_ERROR',
  'INTERNAL_ERROR',
] as const satisfies readonly HostErrorCode[];

// ─── Domain Projections & Delta Patches ──────────────────────────────────────

export interface DocumentProjection {
  courses: Course[];
  activeCourseId: string | null;
  lectures: Lecture[];
  activeLectureId: string | null;
  blocks: NoteBlock[];
  revision: number;
  qaTurns: QaTurn[];
  refinement: RefinementStatus;
  searchQuery?: string;
  searchHits?: SearchHit[];
}

export interface NotebookDeltaPatch {
  lectureId?: string;
  revision?: number;
  mutations?: BlockDelta[];
  courses?: Course[];
  activeCourseId?: string | null;
  lectures?: Lecture[];
  activeLectureId?: string | null;
  qaTurns?: QaTurn[];
  refinement?: RefinementStatus;
  searchQuery?: string;
  searchHits?: SearchHit[];
}

export interface CaptureProjection {
  lectureId: string | null;
  captureState: HostCaptureState;
  activeSourceId: string;
  captureSources: CaptureSourceOption[];
  pendingChunks: number;
  isSilenced: boolean;
  permissions: PermissionStatus;
  lastAbnormalTermination?: AbnormalTerminationInfo | null;
}

export type CaptureDeltaPatch = Partial<CaptureProjection>;

export interface PlaybackProjection {
  lectureId: string | null;
  durationMs: number;
  isPlaying: boolean;
  speed: number;
  available: boolean;
}

export type PlaybackDeltaPatch = Partial<PlaybackProjection>;

export interface EndpointConfig {
  baseUrl: string;
  liveModel: string;
  consolidatorModel: string;
  cfAccessClientId: string;
  thinkingEffortMode?: ThinkingEffortMode;
  customThinkingEffort?: string;
}

export type EndpointConfigPatch = Partial<EndpointConfig>;

export interface WriteOnlySecrets {
  apiKey?: string | null;
  cfAccessClientSecret?: string | null;
}

export type StudioPreferencesPatch = Partial<StudioPreferences>;

export interface VaultProjection {
  theme: AppTheme;
  endpoint: EndpointConfig;
  hasApiKey: boolean;
  hasCfAccess: boolean;
  vaultStatus: VaultStatus;
  preferences: StudioPreferences;
  capabilities: HostCapabilities;
}

export type VaultDeltaPatch = Partial<VaultProjection>;

export interface EndpointHealthResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  error?: string | null;
}

// ─── RunAssistant Payload ────────────────────────────────────────────────────

export type RunAssistantPayload =
  | { action: 'ask'; lectureId: string; question: string }
  | { action: 'undoQa'; lectureId: string; actionId: string }
  | { action: 'clearQa'; lectureId: string }
  | { action: 'polish'; lectureId: string }
  | { action: 'rebuild'; lectureId: string };

// ─── Intent Payload Maps ─────────────────────────────────────────────────────

export interface NotebookIntentPayloads {
  'notebook.ready': { anchorBlockId?: string | null };
  'notebook.selectCourse': { courseId: string };
  'notebook.saveCourse': {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint?: string;
  };
  'notebook.deleteCourse': { courseId: string };
  'notebook.selectLecture': { lectureId: string };
  'notebook.deleteLecture': { lectureId: string };
  'notebook.renameLecture': { lectureId: string; title: string };
  'notebook.editBlock': {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  };
  'notebook.createBlock': {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
  };
  'notebook.deleteBlock': { lectureId: string; blockId: string };
  'notebook.search': { query: string };
  'notebook.searchTasks': Record<string, never>;
  'notebook.exportMarkdown': { lectureId: string; mode: ExportMode };
  'notebook.saveAnchor': { lectureId: string; blockId: string | null };
  'notebook.runAssistant': RunAssistantPayload;
}

export interface CaptureIntentPayloads {
  'capture.start': { courseId: string; title?: string | null; sourceId?: string | null };
  'capture.pause': { lectureId: string };
  'capture.resume': { lectureId: string };
  'capture.stop': { lectureId: string };
  'capture.selectSource': { sourceId: string };
  'capture.requestPermissions': { kind: PermissionKind };
}

export interface PlaybackIntentPayloads {
  'playback.seek': { lectureId: string; positionMs: number };
  'playback.togglePlayPause': { lectureId?: string | null };
  'playback.setSpeed': { lectureId?: string | null; speed: number };
}

export interface VaultIntentPayloads {
  'vault.setTheme': { theme: AppTheme };
  'vault.updatePreferences': StudioPreferencesPatch;
  'vault.updateEndpoint': {
    config: EndpointConfigPatch;
    writeOnlySecrets?: WriteOnlySecrets;
  };
  'vault.testEndpoint': {
    config?: EndpointConfigPatch;
    writeOnlySecrets?: WriteOnlySecrets;
  };
  'vault.reset': Record<string, never>;
}

export type NotebookIntentOp = keyof NotebookIntentPayloads;
export type CaptureIntentOp = keyof CaptureIntentPayloads;
export type PlaybackIntentOp = keyof PlaybackIntentPayloads;
export type VaultIntentOp = keyof VaultIntentPayloads;

export type NotebookIntentRequest = {
  [K in NotebookIntentOp]: {
    frame: 'intent_req';
    intentId: string;
    domain: 'notebook';
    op: K;
    payload: NotebookIntentPayloads[K];
  };
}[NotebookIntentOp];

export type CaptureIntentRequest = {
  [K in CaptureIntentOp]: {
    frame: 'intent_req';
    intentId: string;
    domain: 'capture';
    op: K;
    payload: CaptureIntentPayloads[K];
  };
}[CaptureIntentOp];

export type PlaybackIntentRequest = {
  [K in PlaybackIntentOp]: {
    frame: 'intent_req';
    intentId: string;
    domain: 'playback';
    op: K;
    payload: PlaybackIntentPayloads[K];
  };
}[PlaybackIntentOp];

export type VaultIntentRequest = {
  [K in VaultIntentOp]: {
    frame: 'intent_req';
    intentId: string;
    domain: 'vault';
    op: K;
    payload: VaultIntentPayloads[K];
  };
}[VaultIntentOp];

export type IntentRequest =
  | NotebookIntentRequest
  | CaptureIntentRequest
  | PlaybackIntentRequest
  | VaultIntentRequest;

export type IntentOp = IntentRequest['op'];

export type IntentPayloadForOp<TOp extends IntentOp> = Extract<IntentRequest, { op: TOp }>['payload'];
export type IntentDomainForOp<TOp extends IntentOp> = Extract<IntentRequest, { op: TOp }>['domain'];

// ─── IntentReply Frame ───────────────────────────────────────────────────────

export type IntentReply<TData = unknown> =
  | {
      frame: 'intent_res';
      intentId: string;
      ok: true;
      data?: TData;
    }
  | {
      frame: 'intent_res';
      intentId: string;
      ok: false;
      error: HostError;
    };

// ─── StatePatch Frame ────────────────────────────────────────────────────────

export type NotebookStatePatchFrame =
  | {
      frame: 'state_patch';
      kind: 'reset';
      generation: number;
      domain: 'notebook';
      revision?: number;
      patch: DocumentProjection;
    }
  | {
      frame: 'state_patch';
      kind: 'delta';
      generation: number;
      domain: 'notebook';
      revision?: number;
      patch: NotebookDeltaPatch;
    };

export type CaptureStatePatchFrame =
  | {
      frame: 'state_patch';
      kind: 'reset';
      generation: number;
      domain: 'capture';
      revision?: number;
      patch: CaptureProjection;
    }
  | {
      frame: 'state_patch';
      kind: 'delta';
      generation: number;
      domain: 'capture';
      revision?: number;
      patch: CaptureDeltaPatch;
    };

export type PlaybackStatePatchFrame =
  | {
      frame: 'state_patch';
      kind: 'reset';
      generation: number;
      domain: 'playback';
      revision?: number;
      patch: PlaybackProjection;
    }
  | {
      frame: 'state_patch';
      kind: 'delta';
      generation: number;
      domain: 'playback';
      revision?: number;
      patch: PlaybackDeltaPatch;
    };

export type VaultStatePatchFrame =
  | {
      frame: 'state_patch';
      kind: 'reset';
      generation: number;
      domain: 'vault';
      revision?: number;
      patch: VaultProjection;
    }
  | {
      frame: 'state_patch';
      kind: 'delta';
      generation: number;
      domain: 'vault';
      revision?: number;
      patch: VaultDeltaPatch;
    };

export type StatePatch =
  | NotebookStatePatchFrame
  | CaptureStatePatchFrame
  | PlaybackStatePatchFrame
  | VaultStatePatchFrame;

// ─── TelemetryFrame ──────────────────────────────────────────────────────────

export interface CaptureTelemetryPayload {
  lectureId: string | null;
  captureState: HostCaptureState;
  elapsedMs: number;
  rmsDb: number;
  pendingChunks: number;
  isSilenced: boolean;
  isSpeechActive?: boolean;
}

export interface PlaybackTelemetryPayload {
  lectureId: string | null;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  speed: number;
}

export type CaptionSource = 'live_audio' | 'meet_caption';

export interface CaptionTelemetryPayload {
  lectureId: string | null;
  lineId?: string | null;
  speaker?: string | null;
  text: string;
  timestampMs: number;
  source: CaptionSource;
}

export type TelemetryFrame =
  | {
      frame: 'telemetry';
      kind: 'capture';
      payload: CaptureTelemetryPayload;
    }
  | {
      frame: 'telemetry';
      kind: 'playback';
      payload: PlaybackTelemetryPayload;
    }
  | {
      frame: 'telemetry';
      kind: 'caption';
      payload: CaptionTelemetryPayload;
    };

export type TelemetryKind = TelemetryFrame['kind'];

export type HostToWebFrame = IntentReply | StatePatch | TelemetryFrame;
export type HostLinkFrame = IntentRequest | HostToWebFrame;

// ─── HostLink Transport Interface ────────────────────────────────────────────

export interface SecretPersistenceBridge {
  readonly supported: boolean;
  getRememberKeys(): boolean;
  setRememberKeys(remember: boolean): Promise<boolean>;
  isHydrated(): boolean;
}

export interface LectureStyleState {
  lectureId: string;
  activeStyle: NoteSummaryStyle;
  customPrompt: string;
  liveSwitchPending: boolean;
  hasCanonicalSnapshot: boolean;
  lateRecoveryRefresh: {
    count: number;
    rangeLabel: string | null;
  } | null;
}

export interface SwitchLectureStyleResult {
  ok: boolean;
  fromCache?: boolean;
  appliedLiveBiasOnly?: boolean;
  preservedUserEditCount?: number;
  reason?: 'cannot_expand_compressed_without_snapshot' | 'busy' | 'not_found' | 'error';
  message?: string;
}

export interface HostLink {
  send(frame: IntentRequest): void;
  subscribe(listener: (frame: HostToWebFrame) => void): () => void;
  start?(): void;
  dispose?(): void;
  createBlankLecture?(courseId: string, title?: string): string | null;
  importAudioFile?(courseId: string, file: File): Promise<string | null>;
  getAudioBlob?(lectureId: string): Promise<Blob | null>;
  probePersonalModels?(
    overrides: {
      config?: EndpointConfigPatch;
      writeOnlySecrets?: WriteOnlySecrets;
    },
    signal?: AbortSignal,
  ): Promise<ProbePersonalModelsResult>;
  testEndpointForMode?(
    overrides: {
      config?: EndpointConfigPatch;
      writeOnlySecrets?: WriteOnlySecrets;
    },
    serviceMode?: AiServiceMode,
  ): Promise<EndpointHealthResult>;
  hasCloudAuth?(): boolean;
  setCaptureStyleOverride?(style: NoteSummaryStyle | null): void;
  getLectureStyleState?(lectureId: string): LectureStyleState;
  switchLectureStyle?(
    lectureId: string,
    style: NoteSummaryStyle,
    options?: { customPrompt?: string },
  ): Promise<SwitchLectureStyleResult>;
  applyLiveStyleNow?(lectureId: string): Promise<SwitchLectureStyleResult>;
  refreshCompressedStyleFromSnapshot?(lectureId: string): Promise<SwitchLectureStyleResult>;
  subscribeLectureStyleState?(listener: () => void): () => void;
  readonly secretPersistence?: SecretPersistenceBridge;
  readonly courseQa?: CourseQaBridge;
  getCloudBaseUrl?(): string | null;
  setCloudBaseUrl?(nextUrl: string | null): void;
  notifyCloudAuthChanged?(authenticated: boolean, userId?: string | null): void | Promise<void>;
  triggerCloudSync?(): Promise<void>;
  getCloudSyncStatus?(): CloudSyncStatusSnapshot;
  observeCloudSyncStatus?(listener: () => void): () => void;
  observeCloudAuthUnauthorized?(listener: () => void): () => void;
  readonly aiChat?: AiChatBridge;
  readonly studioArtifacts?: StudioArtifactsBridge;
  readonly audioRecovery?: AudioRecoveryBridge;
  readonly documentHistory?: DocumentHistoryBridge;
}

// ─── Strict Runtime Validators Matching contracts/seam/*.schema.json ─────────

const ERROR_CODE_SET: ReadonlySet<string> = new Set(HOST_ERROR_CODES);
const LECTURE_STATUS_SET: ReadonlySet<string> = new Set(['RECORDING', 'PAUSED', 'COMPLETED']);
const HOST_CAPTURE_STATE_SET: ReadonlySet<string> = new Set([
  'IDLE',
  'RECORDING',
  'PAUSED',
  'FINALIZING',
]);
const BLOCK_TYPE_SET: ReadonlySet<string> = new Set([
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
const BLOCK_STATUS_SET: ReadonlySet<string> = new Set(['draft', 'stable', 'retracted', 'user_locked']);
const CALLOUT_KIND_SET: ReadonlySet<string> = new Set(['definition', 'warning', 'exam_tip', 'note']);
const EXPORT_MODE_SET: ReadonlySet<string> = new Set(['clipboard', 'file']);
const REFINEMENT_PHASE_SET: ReadonlySet<string> = new Set([
  'idle',
  'refining_window',
  'finishing_audio',
  'deep_review',
  'completed',
]);
const PERMISSION_KIND_SET: ReadonlySet<string> = new Set(['microphone', 'notifications', 'battery', 'all']);
const CAPTURE_SOURCE_KIND_SET: ReadonlySet<string> = new Set(['mic', 'meeting', 'system', 'app']);
const CAPTION_SOURCE_SET: ReadonlySet<string> = new Set(['live_audio', 'meet_caption']);
const APP_THEME_SET: ReadonlySet<string> = new Set(['light', 'dark']);
const VAULT_STATUS_SET: ReadonlySet<string> = new Set(['ok', 'corrupted']);
const SUMMARY_STYLE_SET: ReadonlySet<string> = new Set(['auto', 'study', 'meeting', 'concise', 'custom']);
const FINAL_REVIEW_DEPTH_SET: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const CAPTURE_PACE_SET: ReadonlySet<string> = new Set(['balanced', 'fast']);
const QA_ROLE_SET: ReadonlySet<string> = new Set(['user', 'assistant']);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

function isMinLen1String(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1;
}

function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonNegativeNumber(v: unknown): v is number {
  return isFiniteNumber(v) && v >= 0;
}

function isPositiveNumber(v: unknown): v is number {
  return isFiniteNumber(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

function isOptionalNullableString(v: unknown): v is string | null | undefined {
  return v === undefined || v === null || typeof v === 'string';
}

function isOneOf<T extends string>(v: unknown, set: ReadonlySet<string>): v is T {
  return typeof v === 'string' && set.has(v);
}

const HOST_ERROR_KEYS = new Set(['code', 'userMessage']);
function isHostError(v: unknown): v is HostError {
  if (!isPlainObject(v) || !hasOnlyKeys(v, HOST_ERROR_KEYS)) return false;
  return isOneOf<HostErrorCode>(v.code, ERROR_CODE_SET) && isMinLen1String(v.userMessage);
}

const COURSE_KEYS = new Set(['id', 'title', 'colorHex', 'glossaryHint', 'createdAt', 'updatedAt']);
function isCourse(v: unknown): v is Course {
  if (!isPlainObject(v) || !hasOnlyKeys(v, COURSE_KEYS)) return false;
  return (
    isMinLen1String(v.id) &&
    isMinLen1String(v.title) &&
    isMinLen1String(v.colorHex) &&
    isString(v.glossaryHint) &&
    isFiniteNumber(v.createdAt) &&
    isFiniteNumber(v.updatedAt)
  );
}

const LECTURE_KEYS = new Set([
  'id',
  'courseId',
  'title',
  'startedAt',
  'endedAt',
  'durationMs',
  'audioPath',
  'status',
]);
function isLecture(v: unknown): v is Lecture {
  if (!isPlainObject(v) || !hasOnlyKeys(v, LECTURE_KEYS)) return false;
  return (
    isMinLen1String(v.id) &&
    isMinLen1String(v.courseId) &&
    isMinLen1String(v.title) &&
    isFiniteNumber(v.startedAt) &&
    (v.endedAt === null || isFiniteNumber(v.endedAt)) &&
    isNonNegativeNumber(v.durationMs) &&
    isString(v.audioPath) &&
    isOneOf<LectureStatus>(v.status, LECTURE_STATUS_SET)
  );
}

const NOTE_BLOCK_KEYS = new Set([
  'id',
  'lectureId',
  'sortKey',
  'type',
  'contentMd',
  'codeLang',
  'calloutKind',
  'audioStartMs',
  'audioEndMs',
  'status',
  'supersededBy',
  'revision',
  'updatedAt',
]);
function isNoteBlock(v: unknown): v is NoteBlock {
  if (!isPlainObject(v) || !hasOnlyKeys(v, NOTE_BLOCK_KEYS)) return false;
  return (
    isMinLen1String(v.id) &&
    isMinLen1String(v.lectureId) &&
    isMinLen1String(v.sortKey) &&
    isOneOf<BlockType>(v.type, BLOCK_TYPE_SET) &&
    isString(v.contentMd) &&
    isNullableString(v.codeLang) &&
    (v.calloutKind === null || isOneOf<CalloutKind>(v.calloutKind, CALLOUT_KIND_SET)) &&
    isNonNegativeNumber(v.audioStartMs) &&
    isNonNegativeNumber(v.audioEndMs) &&
    isOneOf<BlockStatus>(v.status, BLOCK_STATUS_SET) &&
    isNullableString(v.supersededBy) &&
    isPositiveInt(v.revision) &&
    isFiniteNumber(v.updatedAt)
  );
}

const SEARCH_HIT_KEYS = new Set([
  'blockId',
  'lectureId',
  'courseId',
  'lectureTitle',
  'courseTitle',
  'blockType',
  'snippet',
  'audioStartMs',
  'rank',
]);
function isSearchHit(v: unknown): v is SearchHit {
  if (!isPlainObject(v) || !hasOnlyKeys(v, SEARCH_HIT_KEYS)) return false;
  return (
    isMinLen1String(v.blockId) &&
    isMinLen1String(v.lectureId) &&
    isMinLen1String(v.courseId) &&
    isString(v.lectureTitle) &&
    isString(v.courseTitle) &&
    isOneOf<BlockType>(v.blockType, BLOCK_TYPE_SET) &&
    isString(v.snippet) &&
    isNonNegativeNumber(v.audioStartMs) &&
    isFiniteNumber(v.rank)
  );
}

const DELTA_INSERT_KEYS = new Set(['type', 'block', 'afterBlockId']);
const DELTA_UPDATE_KEYS = new Set(['type', 'block']);
const DELTA_RETRACT_KEYS = new Set(['type', 'blockId', 'reason', 'supersededBy']);
const DELTA_REPLACE_KEYS = new Set(['type', 'retractedBlockId', 'reason', 'replacement']);
function isBlockDelta(v: unknown): v is BlockDelta {
  if (!isPlainObject(v) || !isString(v.type)) return false;
  switch (v.type) {
    case 'insert':
      return (
        hasOnlyKeys(v, DELTA_INSERT_KEYS) &&
        isNoteBlock(v.block) &&
        isOptionalNullableString(v.afterBlockId)
      );
    case 'update':
      return hasOnlyKeys(v, DELTA_UPDATE_KEYS) && isNoteBlock(v.block);
    case 'retract':
      return (
        hasOnlyKeys(v, DELTA_RETRACT_KEYS) &&
        isMinLen1String(v.blockId) &&
        isOptionalNullableString(v.reason) &&
        isOptionalNullableString(v.supersededBy)
      );
    case 'replace':
      return (
        hasOnlyKeys(v, DELTA_REPLACE_KEYS) &&
        isMinLen1String(v.retractedBlockId) &&
        isOptionalNullableString(v.reason) &&
        isNoteBlock(v.replacement)
      );
    default:
      return false;
  }
}

const QA_CITATION_KEYS = new Set(['label', 'blockId', 'audioStartMs']);
function isQaCitation(v: unknown): v is QaCitation {
  if (!isPlainObject(v) || !hasOnlyKeys(v, QA_CITATION_KEYS)) return false;
  return (
    isMinLen1String(v.label) &&
    isOptionalNullableString(v.blockId) &&
    (v.audioStartMs === undefined || v.audioStartMs === null || isNonNegativeNumber(v.audioStartMs))
  );
}

const QA_APPLIED_EDIT_KEYS = new Set(['actionId', 'summary', 'changedCount', 'undone']);
function isQaAppliedEditSummary(v: unknown): v is QaAppliedEditSummary {
  if (!isPlainObject(v) || !hasOnlyKeys(v, QA_APPLIED_EDIT_KEYS)) return false;
  return (
    isMinLen1String(v.actionId) &&
    isMinLen1String(v.summary) &&
    isNonNegativeInt(v.changedCount) &&
    (v.undone === undefined || isBoolean(v.undone))
  );
}

const QA_TURN_KEYS = new Set([
  'id',
  'lectureId',
  'role',
  'contentMd',
  'createdAt',
  'citations',
  'appliedEdit',
]);
function isQaTurn(v: unknown): v is QaTurn {
  if (!isPlainObject(v) || !hasOnlyKeys(v, QA_TURN_KEYS)) return false;
  return (
    isMinLen1String(v.id) &&
    isMinLen1String(v.lectureId) &&
    isOneOf<'user' | 'assistant'>(v.role, QA_ROLE_SET) &&
    isString(v.contentMd) &&
    isFiniteNumber(v.createdAt) &&
    (v.citations === undefined || (Array.isArray(v.citations) && v.citations.every(isQaCitation))) &&
    (v.appliedEdit === undefined || v.appliedEdit === null || isQaAppliedEditSummary(v.appliedEdit))
  );
}

const REFINEMENT_STATUS_KEYS = new Set(['lectureId', 'phase', 'label', 'progress']);
function isRefinementStatus(v: unknown): v is RefinementStatus {
  if (!isPlainObject(v) || !hasOnlyKeys(v, REFINEMENT_STATUS_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isOneOf<RefinementPhase>(v.phase, REFINEMENT_PHASE_SET) &&
    isString(v.label) &&
    isFiniteNumber(v.progress) &&
    v.progress >= 0 &&
    v.progress <= 1
  );
}

const DOCUMENT_PROJECTION_KEYS = new Set([
  'courses',
  'activeCourseId',
  'lectures',
  'activeLectureId',
  'blocks',
  'revision',
  'qaTurns',
  'refinement',
  'searchQuery',
  'searchHits',
]);
export function isDocumentProjection(v: unknown): v is DocumentProjection {
  if (!isPlainObject(v) || !hasOnlyKeys(v, DOCUMENT_PROJECTION_KEYS)) return false;
  return (
    Array.isArray(v.courses) &&
    v.courses.every(isCourse) &&
    isNullableString(v.activeCourseId) &&
    Array.isArray(v.lectures) &&
    v.lectures.every(isLecture) &&
    isNullableString(v.activeLectureId) &&
    Array.isArray(v.blocks) &&
    v.blocks.every(isNoteBlock) &&
    isNonNegativeInt(v.revision) &&
    Array.isArray(v.qaTurns) &&
    v.qaTurns.every(isQaTurn) &&
    isRefinementStatus(v.refinement) &&
    (v.searchQuery === undefined || isString(v.searchQuery)) &&
    (v.searchHits === undefined || (Array.isArray(v.searchHits) && v.searchHits.every(isSearchHit)))
  );
}

const NOTEBOOK_DELTA_KEYS = new Set([
  'lectureId',
  'revision',
  'mutations',
  'courses',
  'activeCourseId',
  'lectures',
  'activeLectureId',
  'qaTurns',
  'refinement',
  'searchQuery',
  'searchHits',
]);
function isNotebookDeltaPatch(v: unknown): v is NotebookDeltaPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, NOTEBOOK_DELTA_KEYS)) return false;
  return (
    (v.lectureId === undefined || isMinLen1String(v.lectureId)) &&
    (v.revision === undefined || isNonNegativeInt(v.revision)) &&
    (v.mutations === undefined || (Array.isArray(v.mutations) && v.mutations.every(isBlockDelta))) &&
    (v.courses === undefined || (Array.isArray(v.courses) && v.courses.every(isCourse))) &&
    (v.activeCourseId === undefined || isNullableString(v.activeCourseId)) &&
    (v.lectures === undefined || (Array.isArray(v.lectures) && v.lectures.every(isLecture))) &&
    (v.activeLectureId === undefined || isNullableString(v.activeLectureId)) &&
    (v.qaTurns === undefined || (Array.isArray(v.qaTurns) && v.qaTurns.every(isQaTurn))) &&
    (v.refinement === undefined || isRefinementStatus(v.refinement)) &&
    (v.searchQuery === undefined || isString(v.searchQuery)) &&
    (v.searchHits === undefined || (Array.isArray(v.searchHits) && v.searchHits.every(isSearchHit)))
  );
}

const PERMISSION_STATUS_KEYS = new Set([
  'microphoneGranted',
  'notificationsGranted',
  'batteryUnrestricted',
]);
function isPermissionStatus(v: unknown): v is PermissionStatus {
  if (!isPlainObject(v) || !hasOnlyKeys(v, PERMISSION_STATUS_KEYS)) return false;
  return (
    isBoolean(v.microphoneGranted) &&
    isBoolean(v.notificationsGranted) &&
    isBoolean(v.batteryUnrestricted)
  );
}

const CAPTURE_SOURCE_KEYS = new Set(['id', 'label', 'kind']);
function isCaptureSourceOption(v: unknown): v is CaptureSourceOption {
  if (!isPlainObject(v) || !hasOnlyKeys(v, CAPTURE_SOURCE_KEYS)) return false;
  return (
    isMinLen1String(v.id) &&
    isMinLen1String(v.label) &&
    isOneOf<CaptureSourceKind>(v.kind, CAPTURE_SOURCE_KIND_SET)
  );
}

const ABNORMAL_TERM_KEYS = new Set(['occurredAtMs', 'lectureId', 'reason', 'oemGuidanceAvailable']);
function isAbnormalTerminationInfo(v: unknown): v is AbnormalTerminationInfo {
  if (!isPlainObject(v) || !hasOnlyKeys(v, ABNORMAL_TERM_KEYS)) return false;
  return (
    isNonNegativeNumber(v.occurredAtMs) &&
    isOptionalNullableString(v.lectureId) &&
    isMinLen1String(v.reason) &&
    isBoolean(v.oemGuidanceAvailable)
  );
}

const CAPTURE_PROJECTION_KEYS = new Set([
  'lectureId',
  'captureState',
  'activeSourceId',
  'captureSources',
  'pendingChunks',
  'isSilenced',
  'permissions',
  'lastAbnormalTermination',
]);
export function isCaptureProjection(v: unknown): v is CaptureProjection {
  if (!isPlainObject(v) || !hasOnlyKeys(v, CAPTURE_PROJECTION_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isOneOf<HostCaptureState>(v.captureState, HOST_CAPTURE_STATE_SET) &&
    isMinLen1String(v.activeSourceId) &&
    Array.isArray(v.captureSources) &&
    v.captureSources.every(isCaptureSourceOption) &&
    isNonNegativeInt(v.pendingChunks) &&
    isBoolean(v.isSilenced) &&
    isPermissionStatus(v.permissions) &&
    (v.lastAbnormalTermination === undefined ||
      v.lastAbnormalTermination === null ||
      isAbnormalTerminationInfo(v.lastAbnormalTermination))
  );
}

function isCaptureDeltaPatch(v: unknown): v is CaptureDeltaPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, CAPTURE_PROJECTION_KEYS)) return false;
  return (
    (v.lectureId === undefined || isNullableString(v.lectureId)) &&
    (v.captureState === undefined || isOneOf<HostCaptureState>(v.captureState, HOST_CAPTURE_STATE_SET)) &&
    (v.activeSourceId === undefined || isMinLen1String(v.activeSourceId)) &&
    (v.captureSources === undefined ||
      (Array.isArray(v.captureSources) && v.captureSources.every(isCaptureSourceOption))) &&
    (v.pendingChunks === undefined || isNonNegativeInt(v.pendingChunks)) &&
    (v.isSilenced === undefined || isBoolean(v.isSilenced)) &&
    (v.permissions === undefined || isPermissionStatus(v.permissions)) &&
    (v.lastAbnormalTermination === undefined ||
      v.lastAbnormalTermination === null ||
      isAbnormalTerminationInfo(v.lastAbnormalTermination))
  );
}

const PLAYBACK_PROJECTION_KEYS = new Set(['lectureId', 'durationMs', 'isPlaying', 'speed', 'available']);
export function isPlaybackProjection(v: unknown): v is PlaybackProjection {
  if (!isPlainObject(v) || !hasOnlyKeys(v, PLAYBACK_PROJECTION_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isNonNegativeNumber(v.durationMs) &&
    isBoolean(v.isPlaying) &&
    isPositiveNumber(v.speed) &&
    isBoolean(v.available)
  );
}

function isPlaybackDeltaPatch(v: unknown): v is PlaybackDeltaPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, PLAYBACK_PROJECTION_KEYS)) return false;
  return (
    (v.lectureId === undefined || isNullableString(v.lectureId)) &&
    (v.durationMs === undefined || isNonNegativeNumber(v.durationMs)) &&
    (v.isPlaying === undefined || isBoolean(v.isPlaying)) &&
    (v.speed === undefined || isPositiveNumber(v.speed)) &&
    (v.available === undefined || isBoolean(v.available))
  );
}

const STUDIO_PREFS_KEYS = new Set([
  'summaryStyle',
  'customSummaryPrompt',
  'finalReviewDepth',
  'capturePace',
  'micSensitivity',
  'noiseSuppression',
  'autoRecordMeetings',
  'saveLocalAudioBackup',
]);
export function isStudioPreferences(v: unknown): v is StudioPreferences {
  if (!isPlainObject(v) || !hasOnlyKeys(v, STUDIO_PREFS_KEYS)) return false;
  return (
    isOneOf<NoteSummaryStyle>(v.summaryStyle, SUMMARY_STYLE_SET) &&
    isString(v.customSummaryPrompt) &&
    v.customSummaryPrompt.length <= 600 &&
    isOneOf<FinalReviewDepth>(v.finalReviewDepth, FINAL_REVIEW_DEPTH_SET) &&
    isOneOf<CapturePace>(v.capturePace, CAPTURE_PACE_SET) &&
    typeof v.micSensitivity === 'number' &&
    Number.isInteger(v.micSensitivity) &&
    v.micSensitivity >= 0 &&
    v.micSensitivity <= 100 &&
    isBoolean(v.noiseSuppression) &&
    isBoolean(v.autoRecordMeetings) &&
    isBoolean(v.saveLocalAudioBackup)
  );
}

function isStudioPreferencesPatch(v: unknown): v is StudioPreferencesPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, STUDIO_PREFS_KEYS)) return false;
  return (
    (v.summaryStyle === undefined || isOneOf<NoteSummaryStyle>(v.summaryStyle, SUMMARY_STYLE_SET)) &&
    (v.customSummaryPrompt === undefined ||
      (isString(v.customSummaryPrompt) && v.customSummaryPrompt.length <= 600)) &&
    (v.finalReviewDepth === undefined ||
      isOneOf<FinalReviewDepth>(v.finalReviewDepth, FINAL_REVIEW_DEPTH_SET)) &&
    (v.capturePace === undefined || isOneOf<CapturePace>(v.capturePace, CAPTURE_PACE_SET)) &&
    (v.micSensitivity === undefined ||
      (typeof v.micSensitivity === 'number' &&
        Number.isInteger(v.micSensitivity) &&
        v.micSensitivity >= 0 &&
        v.micSensitivity <= 100)) &&
    (v.noiseSuppression === undefined || isBoolean(v.noiseSuppression)) &&
    (v.autoRecordMeetings === undefined || isBoolean(v.autoRecordMeetings)) &&
    (v.saveLocalAudioBackup === undefined || isBoolean(v.saveLocalAudioBackup))
  );
}

const ENDPOINT_CONFIG_KEYS = new Set([
  'baseUrl',
  'liveModel',
  'consolidatorModel',
  'cfAccessClientId',
  'thinkingEffortMode',
  'customThinkingEffort',
]);
// Matches `pcThinkingOptions.ts` (`.slice(0, 48)`) and the Android adapter (`take(48)`).
const MAX_CUSTOM_THINKING_EFFORT_LENGTH = 48;
function isEndpointConfig(v: unknown): v is EndpointConfig {
  if (!isPlainObject(v) || !hasOnlyKeys(v, ENDPOINT_CONFIG_KEYS)) return false;
  return (
    isString(v.baseUrl) &&
    isString(v.liveModel) &&
    isString(v.consolidatorModel) &&
    isString(v.cfAccessClientId) &&
    (v.thinkingEffortMode === undefined ||
      isOneOf<ThinkingEffortMode>(
        v.thinkingEffortMode,
        new Set(['model-default', 'low', 'medium', 'high', 'custom']),
      )) &&
    (v.customThinkingEffort === undefined ||
      (isString(v.customThinkingEffort) && v.customThinkingEffort.length <= MAX_CUSTOM_THINKING_EFFORT_LENGTH))
  );
}

function isEndpointConfigPatch(v: unknown): v is EndpointConfigPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, ENDPOINT_CONFIG_KEYS)) return false;
  return (
    (v.baseUrl === undefined || isString(v.baseUrl)) &&
    (v.liveModel === undefined || isString(v.liveModel)) &&
    (v.consolidatorModel === undefined || isString(v.consolidatorModel)) &&
    (v.cfAccessClientId === undefined || isString(v.cfAccessClientId)) &&
    // `ENDPOINT_CONFIG_KEYS` already accepts these two, so the patch guard must
    // validate them the same way `isEndpointConfig` does; otherwise an out-of-range
    // mode or a 10 MB custom instruction reaches the host unchecked.
    (v.thinkingEffortMode === undefined ||
      isOneOf<ThinkingEffortMode>(
        v.thinkingEffortMode,
        new Set(['model-default', 'low', 'medium', 'high', 'custom']),
      )) &&
    (v.customThinkingEffort === undefined ||
      (isString(v.customThinkingEffort) && v.customThinkingEffort.length <= MAX_CUSTOM_THINKING_EFFORT_LENGTH))
  );
}

const WRITE_ONLY_SECRETS_KEYS = new Set(['apiKey', 'cfAccessClientSecret']);
function isWriteOnlySecrets(v: unknown): v is WriteOnlySecrets {
  if (!isPlainObject(v) || !hasOnlyKeys(v, WRITE_ONLY_SECRETS_KEYS)) return false;
  return (
    (v.apiKey === undefined || v.apiKey === null || isMinLen1String(v.apiKey)) &&
    (v.cfAccessClientSecret === undefined ||
      v.cfAccessClientSecret === null ||
      isMinLen1String(v.cfAccessClientSecret))
  );
}

const HOST_CAPABILITIES_KEYS = new Set(['cloudSync', 'byokMode', 'assistantAvailable']);
export function isHostCapabilities(v: unknown): v is HostCapabilities {
  if (!isPlainObject(v) || !hasOnlyKeys(v, HOST_CAPABILITIES_KEYS)) return false;
  return isBoolean(v.cloudSync) && isBoolean(v.byokMode) && isBoolean(v.assistantAvailable);
}

const VAULT_PROJECTION_KEYS = new Set([
  'theme',
  'endpoint',
  'hasApiKey',
  'hasCfAccess',
  'vaultStatus',
  'preferences',
  'capabilities',
]);
export function isVaultProjection(v: unknown): v is VaultProjection {
  if (!isPlainObject(v) || !hasOnlyKeys(v, VAULT_PROJECTION_KEYS)) return false;
  return (
    isOneOf<AppTheme>(v.theme, APP_THEME_SET) &&
    isEndpointConfig(v.endpoint) &&
    isBoolean(v.hasApiKey) &&
    isBoolean(v.hasCfAccess) &&
    isOneOf<VaultStatus>(v.vaultStatus, VAULT_STATUS_SET) &&
    isStudioPreferences(v.preferences) &&
    isHostCapabilities(v.capabilities)
  );
}

function isVaultDeltaPatch(v: unknown): v is VaultDeltaPatch {
  if (!isPlainObject(v) || !hasOnlyKeys(v, VAULT_PROJECTION_KEYS)) return false;
  return (
    (v.theme === undefined || isOneOf<AppTheme>(v.theme, APP_THEME_SET)) &&
    (v.endpoint === undefined || isEndpointConfig(v.endpoint)) &&
    (v.hasApiKey === undefined || isBoolean(v.hasApiKey)) &&
    (v.hasCfAccess === undefined || isBoolean(v.hasCfAccess)) &&
    (v.vaultStatus === undefined || isOneOf<VaultStatus>(v.vaultStatus, VAULT_STATUS_SET)) &&
    (v.preferences === undefined || isStudioPreferences(v.preferences)) &&
    (v.capabilities === undefined || isHostCapabilities(v.capabilities))
  );
}

const CAPTURE_TELEMETRY_KEYS = new Set([
  'lectureId',
  'captureState',
  'elapsedMs',
  'rmsDb',
  'pendingChunks',
  'isSilenced',
  'isSpeechActive',
]);
function isCaptureTelemetryPayload(v: unknown): v is CaptureTelemetryPayload {
  if (!isPlainObject(v) || !hasOnlyKeys(v, CAPTURE_TELEMETRY_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isOneOf<HostCaptureState>(v.captureState, HOST_CAPTURE_STATE_SET) &&
    isNonNegativeNumber(v.elapsedMs) &&
    isFiniteNumber(v.rmsDb) &&
    isNonNegativeInt(v.pendingChunks) &&
    isBoolean(v.isSilenced) &&
    (v.isSpeechActive === undefined || isBoolean(v.isSpeechActive))
  );
}

const PLAYBACK_TELEMETRY_KEYS = new Set(['lectureId', 'positionMs', 'durationMs', 'isPlaying', 'speed']);
function isPlaybackTelemetryPayload(v: unknown): v is PlaybackTelemetryPayload {
  if (!isPlainObject(v) || !hasOnlyKeys(v, PLAYBACK_TELEMETRY_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isNonNegativeNumber(v.positionMs) &&
    isNonNegativeNumber(v.durationMs) &&
    isBoolean(v.isPlaying) &&
    isPositiveNumber(v.speed)
  );
}

const CAPTION_TELEMETRY_KEYS = new Set(['lectureId', 'lineId', 'speaker', 'text', 'timestampMs', 'source']);
function isCaptionTelemetryPayload(v: unknown): v is CaptionTelemetryPayload {
  if (!isPlainObject(v) || !hasOnlyKeys(v, CAPTION_TELEMETRY_KEYS)) return false;
  return (
    isNullableString(v.lectureId) &&
    isOptionalNullableString(v.lineId) &&
    isOptionalNullableString(v.speaker) &&
    isString(v.text) &&
    isNonNegativeNumber(v.timestampMs) &&
    isOneOf<CaptionSource>(v.source, CAPTION_SOURCE_SET)
  );
}

const ASK_KEYS = new Set(['action', 'lectureId', 'question']);
const UNDO_QA_KEYS = new Set(['action', 'lectureId', 'actionId']);
const LECTURE_ACTION_KEYS = new Set(['action', 'lectureId']);
function isRunAssistantPayload(v: unknown): v is RunAssistantPayload {
  if (!isPlainObject(v) || !isString(v.action)) return false;
  switch (v.action) {
    case 'ask':
      return hasOnlyKeys(v, ASK_KEYS) && isMinLen1String(v.lectureId) && isMinLen1String(v.question);
    case 'undoQa':
      return hasOnlyKeys(v, UNDO_QA_KEYS) && isMinLen1String(v.lectureId) && isMinLen1String(v.actionId);
    case 'clearQa':
    case 'polish':
    case 'rebuild':
      return hasOnlyKeys(v, LECTURE_ACTION_KEYS) && isMinLen1String(v.lectureId);
    default:
      return false;
  }
}

const EMPTY_KEYS = new Set<string>();
const READY_KEYS = new Set(['anchorBlockId']);
const COURSE_ID_KEYS = new Set(['courseId']);
const SAVE_COURSE_KEYS = new Set(['id', 'title', 'colorHex', 'glossaryHint']);
const LECTURE_ID_KEYS = new Set(['lectureId']);
const RENAME_LECTURE_KEYS = new Set(['lectureId', 'title']);
const EDIT_BLOCK_KEYS = new Set(['lectureId', 'blockId', 'type', 'contentMd', 'codeLang']);
const CREATE_BLOCK_KEYS = new Set([
  'lectureId',
  'afterBlockId',
  'type',
  'contentMd',
  'codeLang',
  'calloutKind',
]);
const DELETE_BLOCK_KEYS = new Set(['lectureId', 'blockId']);
const SEARCH_KEYS = new Set(['query']);
const EXPORT_KEYS = new Set(['lectureId', 'mode']);
const ANCHOR_KEYS = new Set(['lectureId', 'blockId']);
const CAPTURE_START_KEYS = new Set(['courseId', 'title', 'sourceId']);
const SOURCE_ID_KEYS = new Set(['sourceId']);
const PERM_REQ_KEYS = new Set(['kind']);
const PLAYBACK_SEEK_KEYS = new Set(['lectureId', 'positionMs']);
const PLAYBACK_SPEED_KEYS = new Set(['lectureId', 'speed']);
const THEME_KEYS = new Set(['theme']);
const ENDPOINT_REQ_KEYS = new Set(['config', 'writeOnlySecrets']);

function validateIntentPayload(domain: HostDomain, op: string, payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  if (domain === 'notebook') {
    switch (op) {
      case 'notebook.ready':
        return hasOnlyKeys(payload, READY_KEYS) && isOptionalNullableString(payload.anchorBlockId);
      case 'notebook.selectCourse':
      case 'notebook.deleteCourse':
        return hasOnlyKeys(payload, COURSE_ID_KEYS) && isMinLen1String(payload.courseId);
      case 'notebook.saveCourse':
        return (
          hasOnlyKeys(payload, SAVE_COURSE_KEYS) &&
          isOptionalNullableString(payload.id) &&
          isMinLen1String(payload.title) &&
          isMinLen1String(payload.colorHex) &&
          (payload.glossaryHint === undefined || isString(payload.glossaryHint))
        );
      case 'notebook.selectLecture':
      case 'notebook.deleteLecture':
        return hasOnlyKeys(payload, LECTURE_ID_KEYS) && isMinLen1String(payload.lectureId);
      case 'notebook.renameLecture':
        return (
          hasOnlyKeys(payload, RENAME_LECTURE_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isMinLen1String(payload.title)
        );
      case 'notebook.editBlock':
        return (
          hasOnlyKeys(payload, EDIT_BLOCK_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isMinLen1String(payload.blockId) &&
          (payload.type === undefined ||
            payload.type === null ||
            isOneOf<BlockType>(payload.type, BLOCK_TYPE_SET)) &&
          isString(payload.contentMd) &&
          isOptionalNullableString(payload.codeLang)
        );
      case 'notebook.createBlock':
        return (
          hasOnlyKeys(payload, CREATE_BLOCK_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isOptionalNullableString(payload.afterBlockId) &&
          isOneOf<BlockType>(payload.type, BLOCK_TYPE_SET) &&
          isString(payload.contentMd) &&
          isOptionalNullableString(payload.codeLang) &&
          (payload.calloutKind === undefined ||
            payload.calloutKind === null ||
            isOneOf<CalloutKind>(payload.calloutKind, CALLOUT_KIND_SET))
        );
      case 'notebook.deleteBlock':
        return (
          hasOnlyKeys(payload, DELETE_BLOCK_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isMinLen1String(payload.blockId)
        );
      case 'notebook.search':
        return hasOnlyKeys(payload, SEARCH_KEYS) && isString(payload.query);
      case 'notebook.searchTasks':
        return hasOnlyKeys(payload, EMPTY_KEYS);
      case 'notebook.exportMarkdown':
        return (
          hasOnlyKeys(payload, EXPORT_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isOneOf<ExportMode>(payload.mode, EXPORT_MODE_SET)
        );
      case 'notebook.saveAnchor':
        return (
          hasOnlyKeys(payload, ANCHOR_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isNullableString(payload.blockId)
        );
      case 'notebook.runAssistant':
        return isRunAssistantPayload(payload);
      default:
        return false;
    }
  }
  if (domain === 'capture') {
    switch (op) {
      case 'capture.start':
        return (
          hasOnlyKeys(payload, CAPTURE_START_KEYS) &&
          isMinLen1String(payload.courseId) &&
          isOptionalNullableString(payload.title) &&
          isOptionalNullableString(payload.sourceId)
        );
      case 'capture.pause':
      case 'capture.resume':
      case 'capture.stop':
        return hasOnlyKeys(payload, LECTURE_ID_KEYS) && isMinLen1String(payload.lectureId);
      case 'capture.selectSource':
        return hasOnlyKeys(payload, SOURCE_ID_KEYS) && isMinLen1String(payload.sourceId);
      case 'capture.requestPermissions':
        return (
          hasOnlyKeys(payload, PERM_REQ_KEYS) &&
          isOneOf<PermissionKind>(payload.kind, PERMISSION_KIND_SET)
        );
      default:
        return false;
    }
  }
  if (domain === 'playback') {
    switch (op) {
      case 'playback.seek':
        return (
          hasOnlyKeys(payload, PLAYBACK_SEEK_KEYS) &&
          isMinLen1String(payload.lectureId) &&
          isNonNegativeNumber(payload.positionMs)
        );
      case 'playback.togglePlayPause':
        return hasOnlyKeys(payload, LECTURE_ID_KEYS) && isOptionalNullableString(payload.lectureId);
      case 'playback.setSpeed':
        return (
          hasOnlyKeys(payload, PLAYBACK_SPEED_KEYS) &&
          isOptionalNullableString(payload.lectureId) &&
          isPositiveNumber(payload.speed)
        );
      default:
        return false;
    }
  }
  if (domain === 'vault') {
    switch (op) {
      case 'vault.setTheme':
        return hasOnlyKeys(payload, THEME_KEYS) && isOneOf<AppTheme>(payload.theme, APP_THEME_SET);
      case 'vault.updatePreferences':
        return isStudioPreferencesPatch(payload);
      case 'vault.updateEndpoint':
        return (
          hasOnlyKeys(payload, ENDPOINT_REQ_KEYS) &&
          isEndpointConfigPatch(payload.config) &&
          (payload.writeOnlySecrets === undefined || isWriteOnlySecrets(payload.writeOnlySecrets))
        );
      case 'vault.testEndpoint':
        return (
          hasOnlyKeys(payload, ENDPOINT_REQ_KEYS) &&
          (payload.config === undefined || isEndpointConfigPatch(payload.config)) &&
          (payload.writeOnlySecrets === undefined || isWriteOnlySecrets(payload.writeOnlySecrets))
        );
      case 'vault.reset':
        return hasOnlyKeys(payload, EMPTY_KEYS);
      default:
        return false;
    }
  }
  return false;
}

const INTENT_REQ_KEYS = new Set(['frame', 'intentId', 'domain', 'op', 'payload']);
const INTENT_RES_OK_KEYS = new Set(['frame', 'intentId', 'ok', 'data']);
const INTENT_RES_ERR_KEYS = new Set(['frame', 'intentId', 'ok', 'error']);
const STATE_PATCH_KEYS = new Set(['frame', 'kind', 'generation', 'domain', 'revision', 'patch']);
const TELEMETRY_KEYS = new Set(['frame', 'kind', 'payload']);

export function isIntentRequest(value: unknown): value is IntentRequest {
  if (!isPlainObject(value) || !hasOnlyKeys(value, INTENT_REQ_KEYS)) return false;
  if (value.frame !== 'intent_req' || !isMinLen1String(value.intentId)) return false;
  if (
    value.domain !== 'notebook' &&
    value.domain !== 'capture' &&
    value.domain !== 'playback' &&
    value.domain !== 'vault'
  ) {
    return false;
  }
  if (!isMinLen1String(value.op)) return false;
  return validateIntentPayload(value.domain, value.op, value.payload);
}

export function isIntentReply(value: unknown): value is IntentReply {
  if (!isPlainObject(value)) return false;
  if (value.frame !== 'intent_res' || !isMinLen1String(value.intentId)) return false;
  if (value.ok === true) {
    return hasOnlyKeys(value, INTENT_RES_OK_KEYS);
  }
  if (value.ok === false) {
    return hasOnlyKeys(value, INTENT_RES_ERR_KEYS) && isHostError(value.error);
  }
  return false;
}

export function isStatePatch(value: unknown): value is StatePatch {
  if (!isPlainObject(value) || !hasOnlyKeys(value, STATE_PATCH_KEYS)) return false;
  if (value.frame !== 'state_patch') return false;
  if (value.kind !== 'reset' && value.kind !== 'delta') return false;
  if (!isNonNegativeInt(value.generation)) return false;
  if (value.revision !== undefined && !isNonNegativeInt(value.revision)) return false;

  switch (value.domain) {
    case 'notebook':
      return value.kind === 'reset'
        ? isDocumentProjection(value.patch)
        : isNotebookDeltaPatch(value.patch);
    case 'capture':
      return value.kind === 'reset'
        ? isCaptureProjection(value.patch)
        : isCaptureDeltaPatch(value.patch);
    case 'playback':
      return value.kind === 'reset'
        ? isPlaybackProjection(value.patch)
        : isPlaybackDeltaPatch(value.patch);
    case 'vault':
      return value.kind === 'reset'
        ? isVaultProjection(value.patch)
        : isVaultDeltaPatch(value.patch);
    default:
      return false;
  }
}

export function isTelemetryFrame(value: unknown): value is TelemetryFrame {
  if (!isPlainObject(value) || !hasOnlyKeys(value, TELEMETRY_KEYS)) return false;
  if (value.frame !== 'telemetry') return false;
  switch (value.kind) {
    case 'capture':
      return isCaptureTelemetryPayload(value.payload);
    case 'playback':
      return isPlaybackTelemetryPayload(value.payload);
    case 'caption':
      return isCaptionTelemetryPayload(value.payload);
    default:
      return false;
  }
}

export function isHostLinkFrame(value: unknown): value is HostLinkFrame {
  if (!isPlainObject(value) || !isString(value.frame)) return false;
  switch (value.frame) {
    case 'intent_req':
      return isIntentRequest(value);
    case 'intent_res':
      return isIntentReply(value);
    case 'state_patch':
      return isStatePatch(value);
    case 'telemetry':
      return isTelemetryFrame(value);
    default:
      return false;
  }
}

export function parseHostLinkFrame(raw: string | unknown): HostLinkFrame | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return isHostLinkFrame(parsed) ? parsed : null;
}

export function parseHostToWebFrame(raw: string | unknown): HostToWebFrame | null {
  const frame = parseHostLinkFrame(raw);
  if (!frame || frame.frame === 'intent_req') return null;
  return frame;
}

export function createIntentRequest<TOp extends IntentOp>(
  op: TOp,
  payload: IntentPayloadForOp<TOp>,
  intentId: string,
): Extract<IntentRequest, { op: TOp }> {
  const domain = op.split('.')[0] as IntentDomainForOp<TOp>;
  return {
    frame: 'intent_req',
    intentId,
    domain,
    op,
    payload,
  } as Extract<IntentRequest, { op: TOp }>;
}
