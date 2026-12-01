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

export type AppTheme = 'light' | 'dark';

export type ExportMode = 'clipboard' | 'file';

export type PermissionKind = 'microphone' | 'notifications' | 'battery' | 'all';

// Domain models matching :core-model Kotlin data classes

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
}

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
  requestId?: string;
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isBridgeEnvelope(value: unknown): value is BridgeEnvelope {
  if (!isPlainObject(value)) return false;
  if (typeof value.type !== 'string' || value.type.length === 0) return false;
  if (value.requestId !== undefined && typeof value.requestId !== 'string') {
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
