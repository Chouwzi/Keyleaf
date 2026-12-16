// Domain enums matching Kotlin @SerialName wire values in :core-model

export type LectureStatus = 'RECORDING' | 'PAUSED' | 'COMPLETED';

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

export type CaptureState = 'IDLE' | 'RECORDING' | 'PAUSED';

export type HostCaptureState = 'IDLE' | 'RECORDING' | 'PAUSED' | 'FINALIZING';

export type AppTheme = 'light' | 'dark';

export type VaultStatus = 'ok' | 'corrupted';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';

export type FinalReviewDepth = 'thorough' | 'standard' | 'off';

export type CapturePace = 'balanced' | 'fast';

export type CaptureSourceKind = 'mic' | 'meeting' | 'system' | 'app';

export type HostDomain = 'notebook' | 'capture' | 'playback' | 'vault';

export type HostErrorCode =
  | 'UNSUPPORTED_CAPABILITY'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'VAULT_CORRUPTED'
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'INTERNAL_ERROR';

export interface HostError {
  code: HostErrorCode;
  userMessage: string;
}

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

export const DEFAULT_AI_MODEL = 'gemini-flash-lite-latest';
export const DEFAULT_LIVE_MODEL = DEFAULT_AI_MODEL;
export const DEFAULT_CONSOLIDATOR_MODEL = DEFAULT_AI_MODEL;

export const DEFAULT_STUDIO_PREFERENCES: StudioPreferences = {
  summaryStyle: 'auto',
  customSummaryPrompt: '',
  finalReviewDepth: 'thorough',
  capturePace: 'balanced',
  micSensitivity: 75,
  noiseSuppression: true,
  autoRecordMeetings: true,
  saveLocalAudioBackup: false,
};

export interface CaptureSourceOption {
  id: string;
  label: string;
  kind: CaptureSourceKind;
}

export interface AbnormalTerminationInfo {
  occurredAtMs: number;
  lectureId?: string | null;
  reason: string;
  oemGuidanceAvailable: boolean;
}

export interface HostCapabilities {
  cloudSync: boolean;
  byokMode: boolean;
  assistantAvailable: boolean;
}

export type ExportMode = 'clipboard' | 'file';

export type PermissionKind = 'microphone' | 'notifications' | 'battery' | 'all';

// Domain models matching :core-model Kotlin data classes

export interface NotebookImportAudioPayload {
  courseId: string;
  lectureId?: string | null;
  selection?: 'pick' | 'import' | 'cancel' | 'progress' | 'summarizeSaved';
  selectionId?: string | null;
}

export interface LectureFile {
  id: string;
  title: string;
  durationMs: number | null;
  canGenerateNotes?: boolean;
  summary: string | null;
}

export interface NotebookImportAudioResult {
  lectureId: string | null;
  files?: readonly AndroidSelectedFile[];
  progress?: { stage: string; percent?: number | null } | null;
}

export interface AndroidSelectedFile {
  selectionId: string;
  name: string;
  type: string;
  size: number;
}

export interface Course {
  id: string;
  title: string;
  colorHex: string;
  glossaryHint: string;
  createdAt: number;
  updatedAt: number;
}

export interface Lecture {
  id: string;
  courseId: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  audioPath: string;
  status: LectureStatus;
}

export interface NoteBlock {
  id: string;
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

export const TASK_BLOCK_TYPES: ReadonlySet<BlockType> = new Set(['paragraph', 'bullet', 'callout']);

/** Task search returns full Markdown in each hit's snippet so line offsets stay intact. */
export interface TaskSearchResults {
  hits: SearchHit[];
}

export interface SearchHit {
  blockId: string;
  lectureId: string;
  courseId: string;
  lectureTitle: string;
  courseTitle: string;
  blockType: BlockType;
  snippet: string;
  audioStartMs: number;
  rank: number;
}

export interface AppSettings {
  baseUrl: string;
  apiKey: string;
  liveModel: string;
  consolidatorModel: string;
  cfAccessClientId: string;
  cfAccessClientSecret: string;
  theme: AppTheme;
  thinkingEffortMode?: ThinkingEffortMode;
  customThinkingEffort?: string;
  hasApiKey?: boolean;
  hasCfAccess?: boolean;
  vaultStatus?: VaultStatus;
  clearApiKey?: boolean;
  clearCfAccessSecret?: boolean;
  preferences?: StudioPreferences;
}

export type ThinkingEffortMode = 'model-default' | 'low' | 'medium' | 'high' | 'custom';

export interface PermissionStatus {
  microphoneGranted: boolean;
  notificationsGranted: boolean;
  batteryUnrestricted: boolean;
}

export interface AudioStatusPayload {
  lectureId: string | null;
  captureState: CaptureState;
  elapsedMs: number;
  rmsDb: number;
  pendingChunks: number;
  isSilenced: boolean;
}

export interface PlaybackProgress {
  lectureId: string | null;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  speed: number;
}

// Sealed BlockDelta variants matching Kotlin kotlinx.serialization discriminator ("type")

export type BlockDelta =
  | {
      type: 'insert';
      block: NoteBlock;
      afterBlockId?: string | null;
    }
  | {
      type: 'update';
      block: NoteBlock;
    }
  | {
      type: 'retract';
      blockId: string;
      reason?: string | null;
      supersededBy?: string | null;
    }
  | {
      type: 'replace';
      retractedBlockId: string;
      reason?: string | null;
      replacement: NoteBlock;
    };

// WebMessagePort Envelope (PROJECT.md § 4.2)

export interface BridgeEnvelope<
  TType extends string = string,
  TPayload extends object = Record<string, unknown>,
> {
  type: TType;
  requestId?: string | null;
  payload: TPayload;
}

// Kotlin -> WebView Payloads (8 message types)

export interface HydrateStatePayload {
  courses: Course[];
  activeCourseId: string | null;
  lectures: Lecture[];
  activeLectureId: string | null;
  blocks: NoteBlock[];
  revision: number;
  theme: AppTheme;
  settings: AppSettings;
  audioStatus: AudioStatusPayload;
  permissions: PermissionStatus;
}

export interface ApplyPatchOpsPayload {
  lectureId: string;
  revision: number;
  mutations: BlockDelta[];
}

export interface LiveTranscriptPayload {
  lectureId: string;
  text: string;
  timestampMs: number;
}

export interface SearchResultsPayload {
  query: string;
  hits: SearchHit[];
}

export interface TestConnectionResultPayload {
  ok: boolean;
  latencyMs: number;
  model: string;
  error?: string | null;
}

export interface ExportResultPayload {
  ok: boolean;
  mode: ExportMode;
  message: string;
}

export interface KotlinPayloadMap {
  HydrateState: HydrateStatePayload;
  ApplyPatchOps: ApplyPatchOpsPayload;
  LiveTranscript: LiveTranscriptPayload;
  AudioStatus: AudioStatusPayload;
  PlaybackProgress: PlaybackProgress;
  SearchResults: SearchResultsPayload;
  TestConnectionResult: TestConnectionResultPayload;
  ExportResult: ExportResultPayload;
}

export type KotlinMessageType = keyof KotlinPayloadMap;

export type KotlinToWebMessage = {
  [K in KotlinMessageType]: BridgeEnvelope<K, KotlinPayloadMap[K]>;
}[KotlinMessageType];

// WebView -> Kotlin Payloads (23 message types)

export interface WebPayloadMap {
  Ready: { anchorBlockId?: string | null };
  SelectCourse: { courseId: string };
  SaveCourse: {
    id?: string | null;
    title: string;
    colorHex: string;
    glossaryHint?: string;
  };
  DeleteCourse: { courseId: string };
  SelectLecture: { lectureId: string };
  DeleteLecture: { lectureId: string };
  RenameLecture: { lectureId: string; title: string };
  StartLecture: { courseId: string; title?: string | null };
  PauseLecture: { lectureId: string };
  ResumeLecture: { lectureId: string };
  StopLecture: { lectureId: string };
  UserEditBlock: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  };
  UserCreateBlock: {
    lectureId: string;
    afterBlockId?: string | null;
    type: BlockType;
    contentMd: string;
    codeLang?: string | null;
    calloutKind?: CalloutKind | null;
  };
  UserDeleteBlock: { lectureId: string; blockId: string };
  SeekAudio: { lectureId: string; positionMs: number };
  TogglePlayPause: { lectureId?: string | null };
  SetPlaybackSpeed: { speed: number };
  SearchQuery: { query: string };
  SaveSettings: { settings: AppSettings };
  TestConnection: { settings?: AppSettings };
  SetTheme: { theme: AppTheme };
  ExportMarkdown: { lectureId: string; mode: ExportMode };
  SaveAnchor: { lectureId: string; blockId: string | null };
  RequestPermissions: { kind: PermissionKind };
}

export type WebMessageType = keyof WebPayloadMap;

export type WebToKotlinMessage = {
  [K in WebMessageType]: BridgeEnvelope<K, WebPayloadMap[K]>;
}[WebMessageType];

// Canonical Message Name Registries & Deep-Module Contract Helpers

export const KOTLIN_MESSAGE_TYPES = [
  'HydrateState',
  'ApplyPatchOps',
  'LiveTranscript',
  'AudioStatus',
  'PlaybackProgress',
  'SearchResults',
  'TestConnectionResult',
  'ExportResult',
] as const satisfies readonly KotlinMessageType[];

export const WEB_MESSAGE_TYPES = [
  'Ready',
  'SelectCourse',
  'SaveCourse',
  'DeleteCourse',
  'SelectLecture',
  'DeleteLecture',
  'RenameLecture',
  'StartLecture',
  'PauseLecture',
  'ResumeLecture',
  'StopLecture',
  'UserEditBlock',
  'UserCreateBlock',
  'UserDeleteBlock',
  'SeekAudio',
  'TogglePlayPause',
  'SetPlaybackSpeed',
  'SearchQuery',
  'SaveSettings',
  'TestConnection',
  'SetTheme',
  'ExportMarkdown',
  'SaveAnchor',
  'RequestPermissions',
] as const satisfies readonly WebMessageType[];

const KOTLIN_TYPE_SET: ReadonlySet<string> = new Set(KOTLIN_MESSAGE_TYPES);
const WEB_TYPE_SET: ReadonlySet<string> = new Set(WEB_MESSAGE_TYPES);

const LECTURE_STATUS_SET: ReadonlySet<string> = new Set([
  'RECORDING',
  'PAUSED',
  'COMPLETED',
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
const BLOCK_STATUS_SET: ReadonlySet<string> = new Set([
  'draft',
  'stable',
  'retracted',
  'user_locked',
]);
const CALLOUT_KIND_SET: ReadonlySet<string> = new Set([
  'definition',
  'warning',
  'exam_tip',
  'note',
]);
const CAPTURE_STATE_SET: ReadonlySet<string> = new Set([
  'IDLE',
  'RECORDING',
  'PAUSED',
]);
const APP_THEME_SET: ReadonlySet<string> = new Set(['light', 'dark']);
const THINKING_EFFORT_MODE_SET: ReadonlySet<string> = new Set([
  'model-default',
  'low',
  'medium',
  'high',
  'custom',
]);
const VAULT_STATUS_SET: ReadonlySet<string> = new Set(['ok', 'corrupted']);
const EXPORT_MODE_SET: ReadonlySet<string> = new Set(['clipboard', 'file']);
const NOTE_SUMMARY_STYLE_SET: ReadonlySet<string> = new Set([
  'auto',
  'study',
  'meeting',
  'concise',
  'custom',
]);
const FINAL_REVIEW_DEPTH_SET: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const CAPTURE_PACE_SET: ReadonlySet<string> = new Set(['balanced', 'fast']);

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

function isOneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>): value is T {
  return typeof value === 'string' && allowed.has(value);
}

function isCourse(value: unknown): value is Course {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.id) &&
    isNonBlankString(value.title) &&
    isNonBlankString(value.colorHex) &&
    isString(value.glossaryHint) &&
    isFiniteNumber(value.createdAt) &&
    isFiniteNumber(value.updatedAt)
  );
}

function isLecture(value: unknown): value is Lecture {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.id) &&
    isNonBlankString(value.courseId) &&
    isNonBlankString(value.title) &&
    isFiniteNumber(value.startedAt) &&
    (value.endedAt === null || isFiniteNumber(value.endedAt)) &&
    isFiniteNumber(value.durationMs) &&
    value.durationMs >= 0 &&
    isString(value.audioPath) &&
    isOneOf<LectureStatus>(value.status, LECTURE_STATUS_SET)
  );
}

function isNoteBlock(value: unknown): value is NoteBlock {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.id) &&
    isNonBlankString(value.lectureId) &&
    isNonBlankString(value.sortKey) &&
    isOneOf<BlockType>(value.type, BLOCK_TYPE_SET) &&
    isString(value.contentMd) &&
    isNullableString(value.codeLang) &&
    (value.calloutKind === null || isOneOf<CalloutKind>(value.calloutKind, CALLOUT_KIND_SET)) &&
    isFiniteNumber(value.audioStartMs) &&
    value.audioStartMs >= 0 &&
    isFiniteNumber(value.audioEndMs) &&
    value.audioEndMs >= value.audioStartMs &&
    isOneOf<BlockStatus>(value.status, BLOCK_STATUS_SET) &&
    isNullableString(value.supersededBy) &&
    isFiniteNumber(value.revision) &&
    value.revision >= 1 &&
    isFiniteNumber(value.updatedAt)
  );
}

function isSearchHit(value: unknown): value is SearchHit {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.blockId) &&
    isNonBlankString(value.lectureId) &&
    isNonBlankString(value.courseId) &&
    isString(value.lectureTitle) &&
    isString(value.courseTitle) &&
    isOneOf<BlockType>(value.blockType, BLOCK_TYPE_SET) &&
    isString(value.snippet) &&
    isFiniteNumber(value.audioStartMs) &&
    value.audioStartMs >= 0 &&
    isFiniteNumber(value.rank)
  );
}

function isStudioPreferencesValue(value: unknown): value is StudioPreferences {
  if (!isPlainObject(value)) return false;
  return (
    isOneOf<NoteSummaryStyle>(value.summaryStyle, NOTE_SUMMARY_STYLE_SET) &&
    isString(value.customSummaryPrompt) &&
    value.customSummaryPrompt.length <= 600 &&
    isOneOf<FinalReviewDepth>(value.finalReviewDepth, FINAL_REVIEW_DEPTH_SET) &&
    isOneOf<CapturePace>(value.capturePace, CAPTURE_PACE_SET) &&
    typeof value.micSensitivity === 'number' &&
    Number.isInteger(value.micSensitivity) &&
    value.micSensitivity >= 0 &&
    value.micSensitivity <= 100 &&
    isBoolean(value.noiseSuppression) &&
    isBoolean(value.autoRecordMeetings) &&
    isBoolean(value.saveLocalAudioBackup)
  );
}

function isAppSettings(value: unknown): value is AppSettings {
  if (!isPlainObject(value)) return false;
  return (
    isString(value.baseUrl) &&
    isString(value.apiKey) &&
    isString(value.liveModel) &&
    isString(value.consolidatorModel) &&
    isString(value.cfAccessClientId) &&
    isString(value.cfAccessClientSecret) &&
    (value.thinkingEffortMode === undefined ||
      isOneOf<ThinkingEffortMode>(value.thinkingEffortMode, THINKING_EFFORT_MODE_SET)) &&
    (value.customThinkingEffort === undefined || isString(value.customThinkingEffort)) &&
    isOneOf<AppTheme>(value.theme, APP_THEME_SET) &&
    isOptionalBoolean(value.hasApiKey) &&
    isOptionalBoolean(value.hasCfAccess) &&
    (value.vaultStatus === undefined || isOneOf<VaultStatus>(value.vaultStatus, VAULT_STATUS_SET)) &&
    isOptionalBoolean(value.clearApiKey) &&
    isOptionalBoolean(value.clearCfAccessSecret) &&
    (value.preferences === undefined || isStudioPreferencesValue(value.preferences))
  );
}

function isPermissionStatus(value: unknown): value is PermissionStatus {
  if (!isPlainObject(value)) return false;
  return (
    isBoolean(value.microphoneGranted) &&
    isBoolean(value.notificationsGranted) &&
    isBoolean(value.batteryUnrestricted)
  );
}

function isAudioStatusPayload(value: unknown): value is AudioStatusPayload {
  if (!isPlainObject(value)) return false;
  return (
    isNullableString(value.lectureId) &&
    isOneOf<CaptureState>(value.captureState, CAPTURE_STATE_SET) &&
    isFiniteNumber(value.elapsedMs) &&
    value.elapsedMs >= 0 &&
    isFiniteNumber(value.rmsDb) &&
    isFiniteNumber(value.pendingChunks) &&
    value.pendingChunks >= 0 &&
    isBoolean(value.isSilenced)
  );
}

function isPlaybackProgressPayload(value: unknown): value is PlaybackProgress {
  if (!isPlainObject(value)) return false;
  return (
    isNullableString(value.lectureId) &&
    isFiniteNumber(value.positionMs) &&
    value.positionMs >= 0 &&
    isFiniteNumber(value.durationMs) &&
    value.durationMs >= 0 &&
    isBoolean(value.isPlaying) &&
    isFiniteNumber(value.speed) &&
    value.speed > 0
  );
}

function isBlockDelta(value: unknown): value is BlockDelta {
  if (!isPlainObject(value) || !isString(value.type)) return false;
  switch (value.type) {
    case 'insert':
      return isNoteBlock(value.block) && isOptionalNullableString(value.afterBlockId);
    case 'update':
      return isNoteBlock(value.block);
    case 'retract':
      return (
        isNonBlankString(value.blockId) &&
        isOptionalNullableString(value.reason) &&
        isOptionalNullableString(value.supersededBy)
      );
    case 'replace':
      return (
        isNonBlankString(value.retractedBlockId) &&
        isOptionalNullableString(value.reason) &&
        isNoteBlock(value.replacement)
      );
    default:
      return false;
  }
}

function isHydrateStatePayload(value: unknown): value is HydrateStatePayload {
  if (!isPlainObject(value)) return false;
  return (
    Array.isArray(value.courses) &&
    value.courses.every(isCourse) &&
    isNullableString(value.activeCourseId) &&
    Array.isArray(value.lectures) &&
    value.lectures.every(isLecture) &&
    isNullableString(value.activeLectureId) &&
    Array.isArray(value.blocks) &&
    value.blocks.every(isNoteBlock) &&
    isFiniteNumber(value.revision) &&
    value.revision >= 0 &&
    isOneOf<AppTheme>(value.theme, APP_THEME_SET) &&
    isAppSettings(value.settings) &&
    isAudioStatusPayload(value.audioStatus) &&
    isPermissionStatus(value.permissions)
  );
}

function isApplyPatchOpsPayload(value: unknown): value is ApplyPatchOpsPayload {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.lectureId) &&
    isFiniteNumber(value.revision) &&
    value.revision >= 0 &&
    Array.isArray(value.mutations) &&
    value.mutations.every(isBlockDelta)
  );
}

function isLiveTranscriptPayload(value: unknown): value is LiveTranscriptPayload {
  if (!isPlainObject(value)) return false;
  return (
    isNonBlankString(value.lectureId) &&
    isString(value.text) &&
    isFiniteNumber(value.timestampMs) &&
    value.timestampMs >= 0
  );
}

function isSearchResultsPayload(value: unknown): value is SearchResultsPayload {
  if (!isPlainObject(value)) return false;
  return (
    isString(value.query) &&
    Array.isArray(value.hits) &&
    value.hits.every(isSearchHit)
  );
}

function isTestConnectionResultPayload(value: unknown): value is TestConnectionResultPayload {
  if (!isPlainObject(value)) return false;
  return (
    isBoolean(value.ok) &&
    isFiniteNumber(value.latencyMs) &&
    value.latencyMs >= 0 &&
    isString(value.model) &&
    isOptionalNullableString(value.error)
  );
}

function isExportResultPayload(value: unknown): value is ExportResultPayload {
  if (!isPlainObject(value)) return false;
  return (
    isBoolean(value.ok) &&
    isOneOf<ExportMode>(value.mode, EXPORT_MODE_SET) &&
    isString(value.message)
  );
}

const KOTLIN_PAYLOAD_VALIDATORS: {
  [K in KotlinMessageType]: (payload: unknown) => payload is KotlinPayloadMap[K];
} = {
  HydrateState: isHydrateStatePayload,
  ApplyPatchOps: isApplyPatchOpsPayload,
  LiveTranscript: isLiveTranscriptPayload,
  AudioStatus: isAudioStatusPayload,
  PlaybackProgress: isPlaybackProgressPayload,
  SearchResults: isSearchResultsPayload,
  TestConnectionResult: isTestConnectionResultPayload,
  ExportResult: isExportResultPayload,
};

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isBridgeEnvelope(value: unknown): value is BridgeEnvelope {
  if (!isPlainObject(value)) return false;
  if (!Object.hasOwn(value, 'type') || !Object.hasOwn(value, 'payload')) {
    return false;
  }
  if (typeof value.type !== 'string' || value.type.trim().length === 0) {
    return false;
  }
  if (
    Object.hasOwn(value, 'requestId') &&
    value.requestId !== undefined &&
    value.requestId !== null &&
    typeof value.requestId !== 'string'
  ) {
    return false;
  }
  return isPlainObject(value.payload);
}

export function isKotlinMessageType(type: string): type is KotlinMessageType {
  return KOTLIN_TYPE_SET.has(type);
}

export function isWebMessageType(type: string): type is WebMessageType {
  return WEB_TYPE_SET.has(type);
}

export function parseKotlinMessage(raw: string | unknown): KotlinToWebMessage | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isBridgeEnvelope(parsed)) return null;
  if (!isKotlinMessageType(parsed.type)) return null;
  const validatePayload = KOTLIN_PAYLOAD_VALIDATORS[parsed.type];
  if (!validatePayload(parsed.payload)) return null;
  return parsed as unknown as KotlinToWebMessage;
}

export function createWebEnvelope<K extends WebMessageType>(
  type: K,
  payload: WebPayloadMap[K],
  requestId?: string,
): BridgeEnvelope<K, WebPayloadMap[K]> {
  return requestId !== undefined
    ? { type, requestId, payload }
    : { type, payload };
}
