// Opaque-box mirror of contracts/seam/*.schema.json (4-frame HostLink v2)
// plus legacy v1 envelope helpers retained temporarily for untouched tier4/tier5 specs (deleted in PR 1A.3d-2).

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

export type ExportMode = 'clipboard' | 'file';

export type PermissionKind = 'microphone' | 'notifications' | 'battery' | 'all';

export type CaptureSourceKind = 'mic' | 'meeting' | 'system' | 'app';

export type CaptionSource = 'live_audio' | 'meet_caption';

export type RefinementPhase =
  | 'idle'
  | 'refining_window'
  | 'finishing_audio'
  | 'deep_review'
  | 'completed';

export type VaultStatus = 'ok' | 'corrupted';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';

export type FinalReviewDepth = 'thorough' | 'standard' | 'off';

export type CapturePace = 'balanced' | 'fast';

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

export interface QaCitation {
  label: string;
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface QaAppliedEditSummary {
  actionId: string;
  summary: string;
  changedCount: number;
  undone?: boolean;
}

export interface QaTurn {
  id: string;
  lectureId: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: QaCitation[];
  appliedEdit?: QaAppliedEditSummary | null;
}

export interface RefinementStatus {
  lectureId: string | null;
  phase: RefinementPhase;
  label: string;
  progress: number;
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

export type StudioPreferencesPatch = Partial<StudioPreferences>;

export interface EndpointConfig {
  baseUrl: string;
  liveModel: string;
  consolidatorModel: string;
  cfAccessClientId: string;
}

export type EndpointConfigPatch = Partial<EndpointConfig>;

export interface WriteOnlySecrets {
  apiKey?: string | null;
  cfAccessClientSecret?: string | null;
}

export interface HostCapabilities {
  cloudSync: boolean;
  byokMode: boolean;
  assistantAvailable: boolean;
}

export interface EndpointHealthResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  error?: string | null;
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
    audioPath: '/data/user/0/com.keyleaf.app/files/lectures/lec_001/lecture_master.ogg',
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

// ─── Canonical 4-Frame HostLink v2 Types (contracts/seam/*.schema.json) ──────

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

export type RunAssistantPayload =
  | { action: 'ask'; lectureId: string; question: string }
  | { action: 'undoQa'; lectureId: string; actionId: string }
  | { action: 'clearQa'; lectureId: string }
  | { action: 'polish'; lectureId: string }
  | { action: 'rebuild'; lectureId: string };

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

export type HostToWebFrame = IntentReply | StatePatch | TelemetryFrame;
export type HostLinkFrame = IntentRequest | HostToWebFrame;

// ─── Canonical 4-Frame Domain Data Builders ──────────────────────────────────

export function makeEndpointConfig(overrides: Partial<EndpointConfig> = {}): EndpointConfig {
  return {
    baseUrl: 'http://127.0.0.1:8045/v1',
    liveModel: 'gemini-4-hydrogen-low',
    consolidatorModel: 'gemini-4-hydrogen-medium',
    cfAccessClientId: '',
    ...overrides,
  };
}

export function makeStudioPreferences(
  overrides: Partial<StudioPreferences> = {},
): StudioPreferences {
  return {
    summaryStyle: 'auto',
    customSummaryPrompt: '',
    finalReviewDepth: 'thorough',
    capturePace: 'balanced',
    micSensitivity: 75,
    noiseSuppression: true,
    autoRecordMeetings: true,
    saveLocalAudioBackup: false,
    ...overrides,
  };
}

export function makeHostCapabilities(
  overrides: Partial<HostCapabilities> = {},
): HostCapabilities {
  return {
    cloudSync: false,
    byokMode: true,
    assistantAvailable: false,
    ...overrides,
  };
}

export function makePermissionStatus(
  overrides: Partial<PermissionStatus> = {},
): PermissionStatus {
  return {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
    ...overrides,
  };
}

export function makeCaptureSources(
  sources: CaptureSourceOption[] = [{ id: 'mic_default', label: 'Microphone', kind: 'mic' }],
): CaptureSourceOption[] {
  return sources.map((s) => ({ ...s }));
}

export function makeAbnormalTermination(
  overrides: Partial<AbnormalTerminationInfo> = {},
): AbnormalTerminationInfo {
  return {
    occurredAtMs: BASE_TIMESTAMP,
    lectureId: null,
    reason: 'Interrupted in background',
    oemGuidanceAvailable: true,
    ...overrides,
  };
}

export function makeRefinementStatus(
  overrides: Partial<RefinementStatus> = {},
): RefinementStatus {
  return {
    lectureId: null,
    phase: 'idle',
    label: '',
    progress: 0,
    ...overrides,
  };
}

export function makeEndpointHealthResult(
  overrides: Partial<EndpointHealthResult> = {},
): EndpointHealthResult {
  return {
    ok: true,
    latencyMs: 210,
    model: 'gemini-4-hydrogen-low',
    error: null,
    ...overrides,
  };
}

export function makeExportResultData(
  overrides: Partial<ExportResultPayload> = {},
): ExportResultPayload {
  return {
    ok: true,
    mode: 'clipboard',
    message: 'Copied',
    ...overrides,
  };
}

export function makeDocumentProjection(
  overrides: Partial<DocumentProjection> = {},
): DocumentProjection {
  return {
    courses: [],
    activeCourseId: null,
    lectures: [],
    activeLectureId: null,
    blocks: [],
    revision: 0,
    qaTurns: [],
    refinement: makeRefinementStatus(),
    searchQuery: '',
    searchHits: [],
    ...overrides,
  };
}

export function makeCaptureProjection(
  overrides: Partial<CaptureProjection> = {},
): CaptureProjection {
  return {
    lectureId: null,
    captureState: 'IDLE',
    activeSourceId: 'mic_default',
    captureSources: makeCaptureSources(),
    pendingChunks: 0,
    isSilenced: false,
    permissions: makePermissionStatus(),
    lastAbnormalTermination: null,
    ...overrides,
  };
}

export function makePlaybackProjection(
  overrides: Partial<PlaybackProjection> = {},
): PlaybackProjection {
  return {
    lectureId: null,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
    available: false,
    ...overrides,
  };
}

export function makeVaultProjection(
  overrides: Partial<VaultProjection> = {},
): VaultProjection {
  return {
    theme: 'light',
    endpoint: makeEndpointConfig(),
    hasApiKey: true,
    hasCfAccess: false,
    vaultStatus: 'ok',
    preferences: makeStudioPreferences(),
    capabilities: makeHostCapabilities(),
    ...overrides,
  };
}

// ─── Canonical 4-Frame HostLink Frame Builders ───────────────────────────────

export interface StatePatchFrameOptions {
  generation?: number;
  revision?: number;
}

export function makeNotebookReset(
  patch: Partial<DocumentProjection> = {},
  opts: StatePatchFrameOptions = {},
): Extract<NotebookStatePatchFrame, { kind: 'reset' }> {
  const fullPatch = makeDocumentProjection(patch);
  const revision = opts.revision ?? fullPatch.revision;
  return {
    frame: 'state_patch',
    kind: 'reset',
    generation: opts.generation ?? 1,
    domain: 'notebook',
    revision,
    patch: fullPatch,
  };
}

export function makeNotebookDelta(
  patch: NotebookDeltaPatch,
  opts: StatePatchFrameOptions = {},
): Extract<NotebookStatePatchFrame, { kind: 'delta' }> {
  const revision = opts.revision ?? patch.revision;
  return {
    frame: 'state_patch',
    kind: 'delta',
    generation: opts.generation ?? 1,
    domain: 'notebook',
    ...(revision !== undefined ? { revision } : {}),
    patch,
  };
}

export function makeCaptureReset(
  patch: Partial<CaptureProjection> = {},
  opts: StatePatchFrameOptions = {},
): Extract<CaptureStatePatchFrame, { kind: 'reset' }> {
  return {
    frame: 'state_patch',
    kind: 'reset',
    generation: opts.generation ?? 1,
    domain: 'capture',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch: makeCaptureProjection(patch),
  };
}

export function makeCaptureDelta(
  patch: CaptureDeltaPatch,
  opts: StatePatchFrameOptions = {},
): Extract<CaptureStatePatchFrame, { kind: 'delta' }> {
  return {
    frame: 'state_patch',
    kind: 'delta',
    generation: opts.generation ?? 1,
    domain: 'capture',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch,
  };
}

export function makeCaptureTelemetry(
  payload: Partial<CaptureTelemetryPayload> = {},
): Extract<TelemetryFrame, { kind: 'capture' }> {
  return {
    frame: 'telemetry',
    kind: 'capture',
    payload: {
      lectureId: 'lec_001',
      captureState: 'RECORDING',
      elapsedMs: 15_000,
      rmsDb: -18.5,
      pendingChunks: 0,
      isSilenced: false,
      ...payload,
    },
  };
}

export function makeCaptionTelemetry(
  lectureId: string | null,
  text: string,
  opts: Partial<Omit<CaptionTelemetryPayload, 'lectureId' | 'text'>> = {},
): Extract<TelemetryFrame, { kind: 'caption' }> {
  return {
    frame: 'telemetry',
    kind: 'caption',
    payload: {
      lectureId,
      ...(opts.lineId !== undefined ? { lineId: opts.lineId } : {}),
      ...(opts.speaker !== undefined ? { speaker: opts.speaker } : {}),
      text,
      timestampMs: opts.timestampMs ?? 12_000,
      source: opts.source ?? 'live_audio',
    },
  };
}

export function makePlaybackReset(
  patch: Partial<PlaybackProjection> = {},
  opts: StatePatchFrameOptions = {},
): Extract<PlaybackStatePatchFrame, { kind: 'reset' }> {
  return {
    frame: 'state_patch',
    kind: 'reset',
    generation: opts.generation ?? 1,
    domain: 'playback',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch: makePlaybackProjection(patch),
  };
}

export function makePlaybackDelta(
  patch: PlaybackDeltaPatch,
  opts: StatePatchFrameOptions = {},
): Extract<PlaybackStatePatchFrame, { kind: 'delta' }> {
  return {
    frame: 'state_patch',
    kind: 'delta',
    generation: opts.generation ?? 1,
    domain: 'playback',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch,
  };
}

export function makePlaybackTelemetry(
  payload: Partial<PlaybackTelemetryPayload> = {},
): Extract<TelemetryFrame, { kind: 'playback' }> {
  return {
    frame: 'telemetry',
    kind: 'playback',
    payload: {
      lectureId: 'lec_001',
      positionMs: 0,
      durationMs: 120_000,
      isPlaying: false,
      speed: 1.0,
      ...payload,
    },
  };
}

export function makeVaultReset(
  patch: Partial<VaultProjection> = {},
  opts: StatePatchFrameOptions = {},
): Extract<VaultStatePatchFrame, { kind: 'reset' }> {
  return {
    frame: 'state_patch',
    kind: 'reset',
    generation: opts.generation ?? 1,
    domain: 'vault',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch: makeVaultProjection(patch),
  };
}

export function makeVaultDelta(
  patch: VaultDeltaPatch,
  opts: StatePatchFrameOptions = {},
): Extract<VaultStatePatchFrame, { kind: 'delta' }> {
  return {
    frame: 'state_patch',
    kind: 'delta',
    generation: opts.generation ?? 1,
    domain: 'vault',
    ...(opts.revision !== undefined ? { revision: opts.revision } : {}),
    patch,
  };
}

export function makeIntentReplyOk<TData = unknown>(
  intentId: string,
  data?: TData,
): Extract<IntentReply<TData>, { ok: true }> {
  return data !== undefined
    ? { frame: 'intent_res', intentId, ok: true, data }
    : { frame: 'intent_res', intentId, ok: true };
}

export function makeIntentReplyError(
  intentId: string,
  code: HostErrorCode,
  userMessage: string,
): Extract<IntentReply<never>, { ok: false }> {
  return {
    frame: 'intent_res',
    intentId,
    ok: false,
    error: { code, userMessage },
  };
}

export function makeIntentRequest<TOp extends IntentOp>(
  op: TOp,
  payload: IntentPayloadForOp<TOp>,
  intentId = `op_${op.replace(/\./g, '_')}_1`,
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
