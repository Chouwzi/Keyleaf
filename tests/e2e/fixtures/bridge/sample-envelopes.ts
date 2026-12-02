// Opaque-box mirror of web-canvas/src/bridge-client/types.ts & :core-model wire contracts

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

export interface BridgeEnvelope<
  TType extends string = string,
  TPayload extends object = Record<string, unknown>,
> {
  type: TType;
  requestId?: string | null;
  payload: TPayload;
}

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

const BASE_TIMESTAMP = 1_764_590_400_000;

export function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    baseUrl: 'http://127.0.0.1:8045/v1',
    apiKey: 'sk-test',
    liveModel: 'gemini-4-hydrogen-low',
    consolidatorModel: 'gemini-4-hydrogen-medium',
    cfAccessClientId: '',
    cfAccessClientSecret: '',
    theme: 'light',
    ...overrides,
  };
}

export function makeCourse(overrides: Partial<Course> = {}): Course {
  return {
    id: 'course_cs101',
    title: 'Data Structures',
    colorHex: '#2563EB',
    glossaryHint: 'AVL tree, Big-O, std::vector, pointer',
    createdAt: BASE_TIMESTAMP,
    updatedAt: BASE_TIMESTAMP,
    ...overrides,
  };
}

export function makeLecture(overrides: Partial<Lecture> = {}): Lecture {
  return {
    id: 'lec_001',
    courseId: 'course_cs101',
    title: 'Lecture 1 — Binary Search',
    startedAt: BASE_TIMESTAMP,
    endedAt: null,
    durationMs: 0,
    audioPath: '/data/user/0/com.voicenote.app/files/lectures/lec_001/lecture_master.ogg',
    status: 'RECORDING',
    ...overrides,
  };
}

export function makeNoteBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'blk_001',
    lectureId: 'lec_001',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Binary search divides a sorted array in half at each step.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 12_000,
    audioEndMs: 19_000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: BASE_TIMESTAMP + 19_000,
    ...overrides,
  };
}

export function makeAudioStatus(
  overrides: Partial<AudioStatusPayload> = {},
): AudioStatusPayload {
  return {
    lectureId: 'lec_001',
    captureState: 'RECORDING',
    elapsedMs: 15_000,
    rmsDb: -18.5,
    pendingChunks: 0,
    isSilenced: false,
    ...overrides,
  };
}

export function makePlaybackProgress(
  overrides: Partial<PlaybackProgress> = {},
): PlaybackProgress {
  return {
    lectureId: 'lec_001',
    positionMs: 0,
    durationMs: 120_000,
    isPlaying: false,
    speed: 1.0,
    ...overrides,
  };
}

export function makeHydrateState(
  overrides: Partial<HydrateStatePayload> = {},
): BridgeEnvelope<'HydrateState', HydrateStatePayload> {
  return {
    type: 'HydrateState',
    requestId: null,
    payload: {
      courses: [],
      activeCourseId: null,
      lectures: [],
      activeLectureId: null,
      blocks: [],
      revision: 0,
      theme: 'light',
      settings: makeSettings(),
      audioStatus: makeAudioStatus({
        lectureId: null,
        captureState: 'IDLE',
        elapsedMs: 0,
      }),
      permissions: {
        microphoneGranted: true,
        notificationsGranted: true,
        batteryUnrestricted: true,
      },
      ...overrides,
    },
  };
}

export function makeApplyPatchOps(
  lectureId: string,
  revision: number,
  mutations: BlockDelta[],
  requestId: string | null = null,
): BridgeEnvelope<'ApplyPatchOps', ApplyPatchOpsPayload> {
  return {
    type: 'ApplyPatchOps',
    requestId,
    payload: {
      lectureId,
      revision,
      mutations,
    },
  };
}

export function makeLiveTranscript(
  lectureId: string,
  text: string,
  timestampMs = 12_000,
): BridgeEnvelope<'LiveTranscript', LiveTranscriptPayload> {
  return {
    type: 'LiveTranscript',
    requestId: null,
    payload: {
      lectureId,
      text,
      timestampMs,
    },
  };
}

export function makeSearchResults(
  query: string,
  hits: SearchHit[],
  requestId: string | null = null,
): BridgeEnvelope<'SearchResults', SearchResultsPayload> {
  return {
    type: 'SearchResults',
    requestId,
    payload: {
      query,
      hits,
    },
  };
}

export function makeTestConnectionResult(
  overrides: Partial<TestConnectionResultPayload> = {},
  requestId: string | null = null,
): BridgeEnvelope<'TestConnectionResult', TestConnectionResultPayload> {
  return {
    type: 'TestConnectionResult',
    requestId,
    payload: {
      ok: true,
      latencyMs: 210,
      model: 'gemini-4-hydrogen-low',
      error: null,
      ...overrides,
    },
  };
}

export function makeExportResult(
  overrides: Partial<ExportResultPayload> = {},
  requestId: string | null = null,
): BridgeEnvelope<'ExportResult', ExportResultPayload> {
  return {
    type: 'ExportResult',
    requestId,
    payload: {
      ok: true,
      mode: 'clipboard',
      message: 'Copied',
      ...overrides,
    },
  };
}
