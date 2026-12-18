import {
  getCloudAuthTokenProvider,
  probePersonalServerModels,
  resolveEffectiveServiceMode,
  resolveHostedCloudBaseUrl,
  type AiServiceMode,
  type CloudAuthTokenProvider,
  type ProbePersonalModelsResult,
} from './aiServiceConfig';
import { subscribeToMeetingWorkspace, type MeetingWorkspaceMessage } from './meetWorkspace';
import {
  parseMeetCallStatusMessage,
  parseMeetStageFrameMessage,
  parseMeetStageHeartbeatMessage,
  parseMeetStagePurgeMessage,
} from './meetStageRelay';
import type { AudioRecoveryBridge } from '../shared/audioRecoveryTypes';
import { summaryFileExtension, summaryFileFormat, validateSummaryFile, type FileSummaryProgress } from '../shared/fileSummary';
import { sanitizeImportedAudioTitle } from './audioImportValidation';
import { exportPcLectureMarkdown, getVisualBlockKind } from '../shared/noteFormatting';
import { readStoredNoteLanguage } from '../shared/noteLanguage';
import {
  PRIVATE_NOTES_CHANGED,
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteArrays,
  readPrivateNoteSnapshot,
  setPrivateNotesUserScope,
  type PrivateNotesChangeDetail,
} from '../shared/notePrivacy';
import {
  STARRED_LECTURES_CHANGED,
  readStarredLectureIds,
  setStarredLecturesUserScope,
  type StarredLecturesChangeDetail,
} from '../shared/starredLectures';
import type { VisualNoteWriter } from '../shared/lectureVisuals';
import * as lectureVisualStorage from '../shared/lectureVisualStorage';
import {
  isScreenCaptureBlock,
  parseScreenCapturePayload,
  type SmartCaptureStatusSnapshot,
} from '../shared/screenCapturePayload';
import {
  type BlockDelta,
  type CaptureIntentRequest,
  type CaptureProjection,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type EndpointConfigPatch,
  type EndpointHealthResult,
  type HostCapabilities,
  type HostDomain,
  type HostErrorCode,
  type HostLink,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
  type LectureStyleState,
  type NotebookIntentRequest,
  type NoteSummaryStyle,
  type PlaybackIntentRequest,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type SecretPersistenceBridge,
  type StatePatch,
  type SwitchLectureStyleResult,
  type VaultIntentRequest,
  type WriteOnlySecrets,
} from './hostLink';
import type { AudioRecoveryStore } from './live-browser/audioRecoveryStore';
import { DocumentHistoryStore } from './live-browser/documentHistoryStore';
import {
  hasH1BlockDelta,
  hasNewOrChangedH1Block,
} from './live-browser/lectureAutoTitle';
import {
  type CaptureActionResult,
  LiveSessionController,
} from './live-browser/liveSessionController';
import { PcAiClient, type PcAiClientLike } from './live-browser/pcAiPipeline';
import {
  type AudioCaptureMode,
  type BrowserAudioSessionFactory,
  createRealBrowserAudioSession,
  PcAudioPlayerController,
} from './live-browser/pcAudioEngine';
import { summarizeFileAsNotes } from './live-browser/pcFileSummary';
import {
  createDefaultPcSettings,
  PcStorageNotebookPersistence,
  persistSessionSecretsFallback,
  scrubSessionSecrets,
  type PcNotebookStore,
  type StudioCapturePreferences,
} from './live-browser/pcStorage';
import {
  PcSecretVault,
  readRememberKeysPreference,
  writeRememberKeysPreference,
} from './live-browser/pcSecretVault';
import type { AiChatBridge } from './aiChatTypes';
import type { DocumentHistoryBridge } from './documentHistoryTypes';
import {
  LIBRARY_QA_SCOPE_ID,
  type CourseQaBridge,
  type CourseQaResult,
  type CourseQaTurn,
} from './courseQaTypes';
import { PcAiChatEngine } from './live-browser/pcAiChatEngine';
import type { PcAiChatStore } from './live-browser/pcAiChatStore';
import type {
  MindmapBranchAction,
  StudioActionExtractOptions,
  StudioActionExtractResult,
  StudioArtifactsBridge,
  StudioFlashcardGenerateOptions,
  StudioFlashcardGenerateResult,
  StudioMindmapBranchResult,
  StudioMindmapGenerateOptions,
  StudioMindmapGenerateResult,
  StudioQuizGenerateOptions,
  StudioQuizGenerateResult,
  StudioReportGenerateOptions,
  StudioReportGenerateResult,
  StudioReportSectionRegenOptions,
  StudioReportSectionRegenResult,
} from './studioArtifactBridge';
import { mergeFlashcardDeckWithLatest } from '../shared/studioPracticeEngine';
import {
  mergeRegeneratedSectionIntoLatest,
  mergeReportDocWithLatestLocks,
} from '../shared/studioReportEngine';
import type {
  MindmapDocument,
  StudioReportDocument,
  StudioScopeKind,
  StudioScopeRef,
} from '../shared/studioArtifactTypes';
import {
  buildCoursePromptContext,
  buildEmptyCourseQaResult,
  buildHostedCourseRequestPayload,
  extractCourseAnswerCitations,
  runLiveCourseQaTurn,
  subscribeCourseQaStream,
} from './live-browser/pcCourseQa';
import { runLiveStudioActionExtraction } from './live-browser/pcStudioArtifacts';
import {
  runLiveStudioMindmapBranchAction,
  runLiveStudioMindmapGeneration,
} from './live-browser/pcStudioMindmap';
import {
  runLiveStudioFlashcardGeneration,
  runLiveStudioQuizGeneration,
} from './live-browser/pcStudioPractice';
import {
  runLiveStudioReportGeneration,
  runLiveStudioReportSectionRegen,
} from './live-browser/pcStudioReport';
import type { SmartCaptureOrchestrator } from './live-browser/smartCaptureOrchestrator';
import { StudioArtifactsStore } from './live-browser/studioArtifactsStore';
import {
  extractPrivacyInfo,
  readStudioScopeNoteBlocks,
  readStudioScopePrivacyInfo,
  readStudioScopeSummary,
} from './live-browser/studioSourceContext';
import {
  cleanTutorAnswer,
  isExplicitEditOrDeleteNoteRequest,
  isPureDeleteNoteRequest,
  resolveDeterministicDeleteTargets,
  runLiveLectureQaTurn,
  undoLiveLectureQaEdit,
} from './live-browser/pcTutorChat';
import {
  classifyPipelineError,
  type ClassifiedPipelineError,
} from './live-browser/pipelineRetry';
import { NotebookStore } from './notebookStore';
import {
  CLOUD_SYNC_USER_MESSAGES,
  CloudSyncClient,
  CloudSyncError,
  type CloudSyncOpInput,
} from './pwa/cloudSyncClient';
import {
  CloudSyncCoordinator,
  type CloudSyncStatusSnapshot,
} from './pwa/cloudSyncCoordinator';
import { HostedSynthesisBridge } from './pwa/hostedSynthesisBridge';
import type { QaTurn } from './transport';
import { isPlainObject, type Course, type Lecture, type NoteBlock } from './types';

interface StudioScopeWriteGuard {
  epoch: number;
  generation: number;
  privacySignature: string;
  excludedPrivateCount: number;
}

function pickMatchingOrLatestArtifact<T extends { id: string; updatedAt: number }>(
  records: readonly T[],
  preferredId: string,
): T | null {
  if (records.length === 0) return null;
  const exact = records.find((item) => item.id === preferredId);
  if (exact) return exact;
  let latest = records[0]!;
  for (let i = 1; i < records.length; i += 1) {
    const candidate = records[i]!;
    if (candidate.updatedAt >= latest.updatedAt) {
      latest = candidate;
    }
  }
  return latest;
}

export const PINNED_MEET_EXTENSION_ID = 'cpdncineeejjkjfdemcaedklicmohkcl';
export const PINNED_MEET_EXTENSION_ORIGIN = `chrome-extension://${PINNED_MEET_EXTENSION_ID}`;

const ALLOWED_CAPTION_SOURCES: ReadonlySet<string> = new Set([
  'keyleaf-meet-extension',
  'voicenote-meet-extension',
]);

const BROWSER_LIVE_CAPABILITIES: HostCapabilities = {
  cloudSync: false,
  byokMode: true,
  assistantAvailable: true,
};

const MIC_CAPTURE_SOURCE: CaptureSourceOption = {
  id: 'mic_default',
  label: 'Microphone',
  kind: 'mic',
};

const MEETING_CAPTURE_SOURCE: CaptureSourceOption = {
  id: 'meeting_tab',
  label: 'Online meeting',
  kind: 'meeting',
};

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

function isExactAllowedOverrideOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed.includes('*') || trimmed.endsWith('/')) {
    return null;
  }
  if (trimmed.startsWith('chrome-extension://')) {
    return CHROME_EXTENSION_ORIGIN_RE.test(trimmed) ? trimmed : null;
  }
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (parsed.protocol !== 'https:' && !isLocalHttp) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (parsed.search || parsed.hash || parsed.origin !== trimmed) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveAllowedMeetExtensionOrigins(
  overrideOrigin?: string | null,
): ReadonlySet<string> {
  const origins = new Set<string>([PINNED_MEET_EXTENSION_ORIGIN]);
  const envOrigin =
    overrideOrigin !== undefined
      ? overrideOrigin
      : (import.meta as { env?: Record<string, string | undefined> }).env
          ?.VITE_MEET_EXTENSION_ORIGIN;
  if (typeof envOrigin === 'string') {
    const valid = isExactAllowedOverrideOrigin(envOrigin);
    if (valid) origins.add(valid);
  }
  return origins;
}

export interface ParsedMeetCaptionLine {
  text: string;
  speaker: string | null;
  lineId: string | null;
  timestampMs: number;
}

export function parseMeetCaptionMessage(
  event: Pick<MessageEvent, 'origin' | 'data'>,
  allowedOrigins: ReadonlySet<string>,
  now: () => number = () => Date.now(),
): ParsedMeetCaptionLine | null {
  if (typeof event.origin !== 'string' || event.origin === 'null' || !allowedOrigins.has(event.origin)) {
    return null;
  }
  if (!isPlainObject(event.data)) return null;
  const source = event.data.source;
  const type = event.data.type;
  if (typeof source !== 'string' || !ALLOWED_CAPTION_SOURCES.has(source)) return null;
  if (type !== 'MEET_CAPTION_LINE') return null;

  const container = isPlainObject(event.data.line) ? event.data.line : event.data;
  if (typeof container.text !== 'string') return null;
  const text = container.text.replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!text) return null;

  const speaker =
    typeof container.speaker === 'string' && container.speaker.trim().length > 0
      ? container.speaker.replace(/\s+/g, ' ').trim().slice(0, 80)
      : null;
  const lineId =
    typeof container.lineId === 'string' && container.lineId.trim().length > 0
      ? container.lineId.trim().slice(0, 80)
      : null;
  const timestampMs =
    typeof container.timestampMs === 'number' &&
    Number.isFinite(container.timestampMs) &&
    container.timestampMs >= 0
      ? container.timestampMs
      : now();

  return { text, speaker, lineId, timestampMs };
}

export interface BrowserLiveHostLinkOptions {
  store?: NotebookStore;
  audioSessionFactory?: BrowserAudioSessionFactory;
  aiClient?: PcAiClientLike;
  targetWindow?: Window;
  enableWebSpeechPreview?: boolean;
  supportsMeetingAudio?: boolean;
  meetExtensionOriginOverride?: string | null;
  cloudBaseUrl?: string | null;
  cloudSyncClient?: CloudSyncClient;
  getCloudAuthToken?: () => string | null | Promise<string | null>;
  useCloudCookieAuth?: boolean;
  serviceModeStorage?: Storage | null;
  secretVault?: PcSecretVault | null;
  aiChatStore?: PcAiChatStore;
  rememberKeysStorage?: Storage | null;
  secretSessionStorage?: Storage | null;
  studioArtifactsStore?: StudioArtifactsStore;
  audioRecoveryStore?: AudioRecoveryStore;
  documentHistoryStore?: DocumentHistoryStore;
  smartCaptureOrchestrator?: SmartCaptureOrchestrator;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function createDefaultBrowserStore(clock: () => number): NotebookStore {
  const defaults = createDefaultPcSettings();
  return new NotebookStore({
    persistence: new PcStorageNotebookPersistence(),
    defaultEndpoint: {
      baseUrl: defaults.baseUrl,
      liveModel: defaults.liveModel,
      consolidatorModel: defaults.consolidatorModel,
      cfAccessClientId: defaults.cfAccessClientId,
    },
    defaultSecrets: {
      apiKey: defaults.apiKey,
      cfAccessClientSecret: defaults.cfAccessClientSecret,
    },
    defaultTheme: defaults.theme,
    clock,
  });
}

export class BrowserLiveHostLink implements HostLink {
  readonly store: NotebookStore;
  private readonly win: Window | undefined;
  private readonly clock: () => number;
  private readonly aiClient: PcAiClientLike;
  private cloudBaseUrl: string | null = null;
  private readonly injectedCloudClient: CloudSyncClient | null;
  private cloudClient: CloudSyncClient | null = null;
  private readonly explicitCloudAuthTokenProvider?: CloudAuthTokenProvider;
  private readonly useCloudCookieAuth: boolean;
  private hostedBridge: HostedSynthesisBridge | null = null;
  private syncCoordinator: CloudSyncCoordinator | null = null;
  private syncStatusUnsub: (() => void) | null = null;
  private readonly syncStatusListeners = new Set<() => void>();
  private readonly authUnauthorizedListeners = new Set<() => void>();
  private cloudSyncActive = false;
  private activeCloudUserId: string | null = null;
  private syncOpSeq = 0;
  private capabilities: HostCapabilities = { ...BROWSER_LIVE_CAPABILITIES };
  private readonly serviceModeStorage: Storage | null | undefined;
  private readonly allowedMeetOrigins: ReadonlySet<string>;
  private readonly captureSources: CaptureSourceOption[];
  private readonly player: PcAudioPlayerController;
  private readonly sessionController: LiveSessionController;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();
  private readonly courseQaTurns = new Map<string, CourseQaTurn[]>();
  private readonly secretVault: PcSecretVault | null;
  private readonly rememberKeysStorage: Storage | null | undefined;
  private readonly secretSessionStorage: Storage | null | undefined;
  private rememberKeys: boolean;
  private secretsHydrationPromise: Promise<void> | null = null;
  private secretsHydrated = false;
  readonly secretPersistence: SecretPersistenceBridge;
  readonly courseQa: CourseQaBridge;
  private readonly aiChatEngine: PcAiChatEngine;
  readonly aiChat: AiChatBridge;
  readonly studioArtifacts: StudioArtifactsBridge;
  readonly audioRecovery: AudioRecoveryBridge;
  readonly documentHistory: DocumentHistoryBridge;
  private readonly studioStore: StudioArtifactsStore;
  private readonly historyStore: DocumentHistoryStore;
  private readonly generations: Record<HostDomain, number> = {
    notebook: 0,
    capture: 0,
    playback: 0,
    vault: 0,
  };

  private activeSourceId: string;
  private sessionSummaryStyleOverride: NoteSummaryStyle | null = null;
  private captureNoticeSeq = 0;
  private lastPlaybackCold: PlaybackProjection = {
    lectureId: null,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
    available: false,
  };
  private attachedMessageWindow: Window | null = null;
  private unsubscribeMeetingWorkspace?: () => void;
  private disposed = false;

  constructor(options: BrowserLiveHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.clock = options.clock ?? (() => Date.now());
    this.allowedMeetOrigins = resolveAllowedMeetExtensionOrigins(
      options.meetExtensionOriginOverride,
    );
    this.store = options.store ?? createDefaultBrowserStore(this.clock);
    this.secretVault = options.secretVault !== undefined ? options.secretVault : new PcSecretVault();
    this.rememberKeysStorage = options.rememberKeysStorage;
    this.secretSessionStorage = options.secretSessionStorage;
    this.rememberKeys = readRememberKeysPreference(this.rememberKeysStorage);

    this.secretPersistence = {
      supported: Boolean(this.secretVault?.isSupported()),
      getRememberKeys: () => this.rememberKeys,
      setRememberKeys: (remember: boolean) => this.handleSetRememberKeys(remember),
      isHydrated: () => this.secretsHydrated,
    };

    const supportsMeeting =
      options.supportsMeetingAudio ??
      (typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getDisplayMedia === 'function');
    this.captureSources = supportsMeeting
      ? [{ ...MIC_CAPTURE_SOURCE }, { ...MEETING_CAPTURE_SOURCE }]
      : [{ ...MIC_CAPTURE_SOURCE }];
    const preferMeet = Boolean(this.win?.location?.search?.includes('meet=1'));
    this.activeSourceId =
      preferMeet && supportsMeeting ? MEETING_CAPTURE_SOURCE.id : MIC_CAPTURE_SOURCE.id;

    this.courseQa = {
      getCourseQaTurns: (courseId: string) => [...(this.courseQaTurns.get(courseId) ?? [])],
      clearCourseQa: (courseId: string) => {
        this.courseQaTurns.delete(courseId);
      },
      subscribeCourseQaStream,
      askCourseQuestion: (courseId: string, question: string) =>
        this.askCourseQuestion(courseId, question),
    };

    this.studioStore = options.studioArtifactsStore ?? new StudioArtifactsStore();
    this.historyStore = options.documentHistoryStore ?? new DocumentHistoryStore({ clock: this.clock });
    this.documentHistory = {
      getState: (lectureId) => this.historyStore.getStateSync(lectureId),
      subscribe: (listener) => this.historyStore.subscribe(listener),
      undo: (lectureId) => this.undoDocumentStep(lectureId),
      redo: (lectureId) => this.redoDocumentStep(lectureId),
    };
    this.studioArtifacts = this.createStudioArtifactsBridge();

    this.aiClient = options.aiClient ?? new PcAiClient();
    this.serviceModeStorage = options.serviceModeStorage;
    this.explicitCloudAuthTokenProvider = options.getCloudAuthToken;
    this.useCloudCookieAuth = options.useCloudCookieAuth ?? false;
    this.injectedCloudClient = options.cloudSyncClient ?? null;
    const resolvedCloudBaseUrl = options.cloudSyncClient
      ? options.cloudSyncClient.baseUrl
      : resolveHostedCloudBaseUrl(options.cloudBaseUrl);
    this.configureCloudClient(resolvedCloudBaseUrl, options.cloudSyncClient ?? null);
    this.aiChatEngine = new PcAiChatEngine({
      store: this.store,
      chatStore: options.aiChatStore,
      aiClient: this.aiClient,
      hosted: {
        isActive: () => this.isHostedModeActive() && this.hostedBridge !== null,
        getBridge: () => this.hostedBridge,
        getPreferences: () => this.getEffectiveCapturePreferences(),
        getRevision: () => this.store.getRevision(),
        onFallbackModel: (slot, model) => this.syncHostedFallbackModel(slot, model),
      },
      ensureSecretsHydrated: () => this.ensureSecretsHydrated(),
      clock: this.clock,
    });
    this.aiChat = this.aiChatEngine;

    this.player = new PcAudioPlayerController(
      (progress) => {
        this.handlePlayerProgress(progress);
      },
      {
        resolveLiveAudio: (lectureId) => this.sessionController.getLiveAudioSegments(lectureId),
        resolveClipAudio: (lectureId, positionMs) =>
          this.sessionController.loadClipAudioForPlayback(lectureId, positionMs),
      },
    );

    this.sessionController = this.createSessionController(options);
    this.audioRecovery = this.sessionController.audioRecoveryBridge;
  }

  private createSessionController(options: BrowserLiveHostLinkOptions): LiveSessionController {
    const self = this;
    return new LiveSessionController({
      store: this.store,
      audioSessionFactory: options.audioSessionFactory ?? createRealBrowserAudioSession,
      aiClient: this.aiClient,
      audioRecoveryStore: options.audioRecoveryStore,
      smartCaptureOrchestrator: options.smartCaptureOrchestrator,
      hosted: {
        isActive: () => self.isHostedModeActive(),
        getServiceFingerprintContext: () => self.buildServiceFingerprintContext(),
        get bridge(): HostedSynthesisBridge {
          return self.requireHostedBridge();
        },
        onFallbackModel: (slot, model) => self.syncHostedFallbackModel(slot, model),
        classifyError: (err) => self.classifyHostedOrPipelineError(err),
      },
      enableWebSpeechPreview: Boolean(options.enableWebSpeechPreview),
      clock: this.clock,
      sleep: options.sleep,
      delegate: {
        getCaptureMode: () => this.resolveCaptureMode(),
        getCapturePreferences: () => this.getEffectiveCapturePreferences(),
        shouldKeepLocalAudio: () => this.store.getPreferences().saveLocalAudioBackup,
        getRefinementProgressScale: () => 1,
        resetPlayer: () => this.player.reset(),
        onCaptureStateChanged: () => {
          this.emitCaptureReset();
          this.emitCaptureTelemetry();
        },
        onCaptureTelemetry: () => this.emitCaptureTelemetry(),
        onCapturePendingChange: (pendingChunks) => this.emitCapturePendingDelta(pendingChunks),
        onNotebookReset: () => this.emitNotebookReset(),
        onNewLectureSaved: (id) => this.enqueueNewLectureForSync(id),
        onPlaybackReset: () => this.emitPlaybackReset(),
        onBlockDeltas: (lectureId, revision, mutations) => {
          this.emitNotebookDelta({ lectureId, revision, mutations });
          this.enqueueBlockDeltasForSync(lectureId, mutations, 'ai_synthesis');
        },
        onLectureListChanged: () => {
          this.emitNotebookDelta({ lectures: [...this.store.getLectures()] });
        },
        onLectureLifecycleChanged: (lectureId, immediate = true) => {
          this.syncLectureLifecycle(lectureId, immediate);
        },
        onLiveCaption: (lectureId, text, timestampMs) => {
          this.emit({
            frame: 'telemetry',
            kind: 'caption',
            payload: { lectureId, text, timestampMs, source: 'live_audio' },
          });
        },
        onRefinementStatus: (status) => {
          const stored = this.store.setRefinement(status);
          this.emitNotebookDelta({ refinement: stored });
        },
        onAudioUpdated: (lectureId) => {
          this.player.invalidateLectureMedia(lectureId);
        },
        onPipelineNotice: (code, userMessage) => {
          this.captureNoticeSeq += 1;
          this.replyError(`capture_notice_${this.captureNoticeSeq}`, code, userMessage);
        },
        onDeleteBookmarkBlock: (lectureId, blockId) =>
          this.deleteBookmarkBlockFromSession(lectureId, blockId),
      },
    });
  }

  private buildServiceFingerprintContext() {
    const active = this.isHostedModeActive();
    return {
      serviceMode: active ? ('hosted' as const) : ('personal' as const),
      cloudBaseUrl: active ? (this.cloudBaseUrl ?? '') : '',
      userScope: this.activeCloudUserId ?? '__local__',
    };
  }

  private requireHostedBridge(): HostedSynthesisBridge {
    if (!this.hostedBridge) {
      throw new CloudSyncError({
        status: 0,
        hostErrorCode: 'VALIDATION_ERROR',
        reason: 'INVALID_SERVER_ADDRESS',
        userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
      });
    }
    return this.hostedBridge;
  }

  private syncLectureLifecycle(lectureId: string, immediate: boolean): void {
    const changed = this.store.getLectures().find((l) => l.id === lectureId);
    if (changed) {
      this.enqueueLectureUpsert(changed, immediate);
    }
  }

  private deleteBookmarkBlockFromSession(lectureId: string, blockId: string): boolean {
    const mutations = this.store.applyUserDeleteBlock(lectureId, blockId);
    if (mutations.length === 0) return false;
    this.enqueueUserBlockDelete(lectureId, blockId);
    this.emitNotebookDelta({
      lectureId,
      revision: this.store.getRevision(),
      mutations,
    });
    return true;
  }

  private createStudioArtifactsBridge(): StudioArtifactsBridge {
    return {
      getScopeSummary: (scope) =>
        readStudioScopeSummary(
          this.store,
          (ref, now) => this.studioStore.getScopeCounts(ref, now),
          scope,
          this.clock(),
        ),
      getScopePrivacyInfo: (scope) => readStudioScopePrivacyInfo(this.store, scope),
      getScopeNoteBlocks: (scope) => readStudioScopeNoteBlocks(this.store, scope),
      listActionItems: (scope) => this.studioStore.listActionItems(scope),
      saveActionItem: (item) => this.studioStore.saveActionItem(item),
      saveActionItems: (scope, items) => this.studioStore.saveActionItems(scope, items),
      deleteActionItem: (id, scope) => this.studioStore.deleteActionItem(id, scope),
      extractActionItems: (scope, extractOptions) =>
        this.extractStudioActionItems(scope, extractOptions),
      deleteScopeArtifacts: (scopeKind, scopeId) =>
        this.studioStore.deleteScope(scopeKind, scopeId),
      listMindmaps: (scope) => this.studioStore.listMindmaps(scope),
      saveMindmap: (doc) => this.studioStore.saveMindmap(doc),
      deleteMindmap: (id, scope) => this.studioStore.deleteMindmap(id, scope),
      generateMindmap: (scope, genOptions) => this.generateStudioMindmap(scope, genOptions),
      transformMindmapBranch: (scope, doc, nodeId, action, genOptions) =>
        this.transformStudioMindmapBranch(scope, doc, nodeId, action, genOptions),
      listQuizzes: (scope) => this.studioStore.listQuizzes(scope),
      saveQuiz: (quiz) => this.studioStore.saveQuiz(quiz),
      deleteQuiz: (id, scope) => this.studioStore.deleteQuiz(id, scope),
      generateQuiz: (scope, genOptions) => this.generateStudioQuiz(scope, genOptions),
      listFlashcardDecks: (scope) => this.studioStore.listFlashcardDecks(scope),
      saveFlashcardDeck: (deck) => this.studioStore.saveFlashcardDeck(deck),
      deleteFlashcardDeck: (id, scope) => this.studioStore.deleteFlashcardDeck(id, scope),
      generateFlashcards: (scope, genOptions) =>
        this.generateStudioFlashcards(scope, genOptions),
      listReports: (scope) => this.studioStore.listReports(scope),
      saveReport: (doc) => this.studioStore.saveReport(doc),
      deleteReport: (id, scope) => this.studioStore.deleteReport(id, scope),
      generateReport: (scope, genOptions) => this.generateStudioReport(scope, genOptions),
      regenerateReportSection: (scope, doc, sectionId, regenOptions) =>
        this.regenerateStudioReportSection(scope, doc, sectionId, regenOptions),
    };
  }

  private studioScopeExists(scope: StudioScopeRef): boolean {
    if (scope.scopeKind === 'lecture') {
      return this.store.getLectures().some((l) => l.id === scope.scopeId);
    }
    return this.store.getCourses().some((c) => c.id === scope.scopeId);
  }

  private captureStudioScopeGuard(scope: StudioScopeRef): StudioScopeWriteGuard {
    const privacy = readStudioScopePrivacyInfo(this.store, scope);
    return {
      epoch: this.studioStore.getScopeEpoch(),
      generation: this.studioStore.getScopeGeneration(scope),
      privacySignature: privacy.sourceSignature,
      excludedPrivateCount: privacy.excludedPrivateCount,
    };
  }

  private isStudioScopeActive(scope: StudioScopeRef, guard: StudioScopeWriteGuard): boolean {
    return (
      this.studioStore.getScopeEpoch() === guard.epoch &&
      this.studioStore.getScopeGeneration(scope) === guard.generation
    );
  }

  private isStudioScopeGuardValid(
    scope: StudioScopeRef,
    guard: StudioScopeWriteGuard,
  ): boolean {
    if (!this.isStudioScopeActive(scope, guard)) return false;
    if (!this.studioScopeExists(scope)) return false;
    const currentPrivacy = readStudioScopePrivacyInfo(this.store, scope);
    if (currentPrivacy.privacyUnavailable) return false;
    if (currentPrivacy.sourceSignature !== guard.privacySignature) return false;
    return currentPrivacy.excludedPrivateCount <= guard.excludedPrivateCount;
  }

  private async extractStudioActionItems(
    scope: StudioScopeRef,
    extractOptions?: StudioActionExtractOptions,
  ): Promise<StudioActionExtractResult> {
    const guard = this.captureStudioScopeGuard(scope);
    const stored =
      extractOptions?.existingItems ?? (await this.studioStore.listActionItems(scope));
    if (!this.isStudioScopeActive(scope, guard)) {
      return {
        items: [],
        detectedParticipants: [],
        privacy: extractPrivacyInfo(null),
        usedAi: false,
      };
    }
    const res = await runLiveStudioActionExtraction({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      existingItems: stored,
      userName: extractOptions?.userName ?? null,
      language: extractOptions?.language ?? readStoredNoteLanguage(),
      useAi: extractOptions?.useAi ?? true,
      maskSensitive: extractOptions?.maskSensitive ?? false,
    });
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return {
        items: [],
        detectedParticipants: [],
        privacy: res.privacy,
        usedAi: false,
      };
    }
    await this.studioStore.saveActionItems(scope, res.items, guard.generation);
    return res;
  }

  private async generateStudioMindmap(
    scope: StudioScopeRef,
    genOptions?: StudioMindmapGenerateOptions,
  ): Promise<StudioMindmapGenerateResult> {
    const startEpoch = this.studioStore.getScopeEpoch();
    const res = await runLiveStudioMindmapGeneration({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      language: genOptions?.language ?? readStoredNoteLanguage(),
      useAi: genOptions?.useAi ?? true,
      maskSensitive: genOptions?.maskSensitive ?? false,
      layout: genOptions?.layout,
      stylePreset: genOptions?.stylePreset,
    });
    if (this.studioStore.getScopeEpoch() !== startEpoch) {
      return { doc: null, privacy: res.privacy, usedAi: false };
    }
    return res;
  }

  private async transformStudioMindmapBranch(
    scope: StudioScopeRef,
    doc: MindmapDocument,
    nodeId: string,
    action: MindmapBranchAction,
    genOptions?: StudioMindmapGenerateOptions,
  ): Promise<StudioMindmapBranchResult> {
    const startEpoch = this.studioStore.getScopeEpoch();
    const res = await runLiveStudioMindmapBranchAction({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      language: genOptions?.language ?? readStoredNoteLanguage(),
      useAi: genOptions?.useAi ?? true,
      maskSensitive: genOptions?.maskSensitive ?? false,
      doc,
      nodeId,
      action,
    });
    if (this.studioStore.getScopeEpoch() !== startEpoch) {
      return { doc, usedAi: false, changed: false };
    }
    return res;
  }

  private async generateStudioQuiz(
    scope: StudioScopeRef,
    genOptions?: StudioQuizGenerateOptions,
  ): Promise<StudioQuizGenerateResult> {
    const guard = this.captureStudioScopeGuard(scope);
    const res = await runLiveStudioQuizGeneration({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      difficulty: genOptions?.difficulty,
      questionCount: genOptions?.questionCount,
      language: genOptions?.language ?? readStoredNoteLanguage(),
      useAi: genOptions?.useAi ?? true,
      maskSensitive: genOptions?.maskSensitive ?? false,
    });
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { quiz: null, privacy: res.privacy, usedAi: false };
    }
    if (res.quiz) {
      await this.studioStore.replaceScopeQuizzes(scope, [res.quiz], guard.generation);
    }
    return res;
  }

  private async generateStudioFlashcards(
    scope: StudioScopeRef,
    genOptions?: StudioFlashcardGenerateOptions,
  ): Promise<StudioFlashcardGenerateResult> {
    const guard = this.captureStudioScopeGuard(scope);
    const existingDeck =
      genOptions?.existingDeck ??
      (await this.studioStore.listFlashcardDecks(scope))[0] ??
      null;
    if (!this.isStudioScopeActive(scope, guard)) {
      return { deck: null, privacy: extractPrivacyInfo(null), usedAi: false };
    }
    const res = await runLiveStudioFlashcardGeneration({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      cardCount: genOptions?.cardCount,
      language: genOptions?.language ?? readStoredNoteLanguage(),
      useAi: genOptions?.useAi ?? true,
      maskSensitive: genOptions?.maskSensitive ?? false,
      existingDeck,
    });
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { deck: null, privacy: res.privacy, usedAi: false };
    }
    if (!res.deck) {
      return res;
    }
    const latestDecks = await this.studioStore.listFlashcardDecks(scope);
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { deck: null, privacy: res.privacy, usedAi: false };
    }
    const latestDeck = pickMatchingOrLatestArtifact(latestDecks, res.deck.id);
    const mergedDeck = mergeFlashcardDeckWithLatest(res.deck, latestDeck);
    await this.studioStore.saveFlashcardDeck(mergedDeck, guard.generation);
    return { ...res, deck: mergedDeck };
  }

  private async generateStudioReport(
    scope: StudioScopeRef,
    genOptions: StudioReportGenerateOptions,
  ): Promise<StudioReportGenerateResult> {
    const guard = this.captureStudioScopeGuard(scope);
    const actionItems = await this.studioStore.listActionItems(scope);
    if (!this.isStudioScopeActive(scope, guard)) {
      return { report: null, privacy: extractPrivacyInfo(null), usedAi: false };
    }
    const res = await runLiveStudioReportGeneration({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      templateId: genOptions.templateId,
      customization: genOptions.customization,
      existingDoc: genOptions.existingDoc ?? null,
      actionItems,
      useAi: genOptions.useAi ?? true,
      maskSensitive: genOptions.maskSensitive ?? false,
    });
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { report: null, privacy: res.privacy, usedAi: false };
    }
    if (!res.report) {
      return res;
    }
    const latestReports = await this.studioStore.listReports(scope);
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { report: null, privacy: res.privacy, usedAi: false };
    }
    const latestReport = pickMatchingOrLatestArtifact(latestReports, res.report.id);
    const mergedReport = mergeReportDocWithLatestLocks(res.report, latestReport);
    await this.studioStore.saveReport(mergedReport, guard.generation);
    return { ...res, report: mergedReport };
  }

  private async regenerateStudioReportSection(
    scope: StudioScopeRef,
    doc: StudioReportDocument,
    sectionId: string,
    regenOptions?: StudioReportSectionRegenOptions,
  ): Promise<StudioReportSectionRegenResult> {
    const guard = this.captureStudioScopeGuard(scope);
    const actionItems = await this.studioStore.listActionItems(scope);
    if (!this.isStudioScopeActive(scope, guard)) {
      return { report: doc, usedAi: false, changed: false };
    }
    const res = await runLiveStudioReportSectionRegen({
      ...this.studioAiRunBase(scope.scopeKind, scope.scopeId),
      doc,
      sectionId,
      instruction: regenOptions?.instruction,
      actionItems,
      useAi: regenOptions?.useAi ?? true,
      maskSensitive: regenOptions?.maskSensitive ?? false,
    });
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { report: doc, usedAi: false, changed: false };
    }
    if (!res.changed) {
      return res;
    }
    const latestReports = await this.studioStore.listReports(scope);
    if (!this.isStudioScopeGuardValid(scope, guard)) {
      return { report: doc, usedAi: false, changed: false };
    }
    const latestReport = pickMatchingOrLatestArtifact(latestReports, doc.id);
    const mergedReport = latestReport
      ? mergeRegeneratedSectionIntoLatest(latestReport, res.report, sectionId)
      : res.report;
    const targetLockedInLatest =
      latestReport?.sections.some((s) => s.id === sectionId && s.lockedByUser) ?? false;
    if (latestReport && (mergedReport === latestReport || targetLockedInLatest)) {
      return { ...res, report: mergedReport, changed: false };
    }
    await this.studioStore.saveReport(mergedReport, guard.generation);
    return { ...res, report: mergedReport };
  }

  private get isSilenced(): boolean {
    return this.sessionController.isSilenced;
  }

  private set isSilenced(value: boolean) {
    this.sessionController.isSilenced = value;
  }

  start(): void {
    this.disposed = false;
    this.sessionController.markStarted();
    if (this.sessionController.getCaptureState() === 'IDLE') {
      this.sessionController.reconcileStaleRecordingLectures(null);
    }
    void this.ensureSecretsHydrated();
    void this.sessionController.hydrateAudioRecovery();
    void this.historyStore.hydrateAllForCurrentScope().catch(() => undefined);
    if (this.win && this.attachedMessageWindow !== this.win) {
      if (this.attachedMessageWindow) {
        this.unsubscribeMeetingWorkspace?.();
        this.attachedMessageWindow.removeEventListener('message', this.handleWindowMessage);
        this.attachedMessageWindow.removeEventListener('pagehide', this.handleWindowPageHide);
        this.attachedMessageWindow.removeEventListener('online', this.handleWindowOnline);
        this.attachedMessageWindow.removeEventListener(
          STARRED_LECTURES_CHANGED,
          this.handleStarredLecturesChanged,
        );
        this.attachedMessageWindow.removeEventListener(
          PRIVATE_NOTES_CHANGED,
          this.handlePrivateNotesChanged,
        );
        this.attachedMessageWindow.document?.removeEventListener(
          'visibilitychange',
          this.handleVisibilityChange,
        );
      }
      this.attachedMessageWindow = this.win;
      this.win.addEventListener('message', this.handleWindowMessage);
      this.win.addEventListener('pagehide', this.handleWindowPageHide);
      this.win.addEventListener('online', this.handleWindowOnline);
      this.win.addEventListener(STARRED_LECTURES_CHANGED, this.handleStarredLecturesChanged);
      this.win.addEventListener(PRIVATE_NOTES_CHANGED, this.handlePrivateNotesChanged);
      this.win.document?.addEventListener('visibilitychange', this.handleVisibilityChange);
      this.unsubscribeMeetingWorkspace = subscribeToMeetingWorkspace(
        this.win,
        this.allowedMeetOrigins,
        this.handleWindowMessage,
        true,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeMeetingWorkspace?.();
    this.unsubscribeMeetingWorkspace = undefined;
    if (this.attachedMessageWindow) {
      this.attachedMessageWindow.removeEventListener('message', this.handleWindowMessage);
      this.attachedMessageWindow.removeEventListener('pagehide', this.handleWindowPageHide);
      this.attachedMessageWindow.removeEventListener('online', this.handleWindowOnline);
      this.attachedMessageWindow.removeEventListener(
        STARRED_LECTURES_CHANGED,
        this.handleStarredLecturesChanged,
      );
      this.attachedMessageWindow.removeEventListener(
        PRIVATE_NOTES_CHANGED,
        this.handlePrivateNotesChanged,
      );
      this.attachedMessageWindow.document?.removeEventListener(
        'visibilitychange',
        this.handleVisibilityChange,
      );
      this.attachedMessageWindow = null;
    }
    this.syncStatusUnsub?.();
    this.syncStatusUnsub = null;
    this.syncCoordinator?.dispose();
    this.syncCoordinator = null;
    this.syncStatusListeners.clear();
    this.authUnauthorizedListeners.clear();
    this.aiChatEngine.abortAll();
    this.studioStore.close();
    this.historyStore.close();
    this.sessionController.dispose();
    this.player.cleanup();
    this.listeners.clear();
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getMeetingCaptionHints(lectureId: string): readonly string[] {
    return this.sessionController.getMeetingCaptionHints(lectureId);
  }

  setCaptureStyleOverride(style: NoteSummaryStyle | null): void {
    this.sessionSummaryStyleOverride = style;
  }

  getLectureStyleState(lectureId: string): LectureStyleState {
    this.sessionController.hydrateLectureStyleState(lectureId);
    return this.sessionController.getLectureStyleState(lectureId);
  }

  async switchLectureStyle(
    lectureId: string,
    style: NoteSummaryStyle,
    options?: { customPrompt?: string },
  ): Promise<SwitchLectureStyleResult> {
    const beforeBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
    const result = await this.sessionController.switchLectureStyle(lectureId, style, options);
    if (result.ok && !result.appliedLiveBiasOnly) {
      this.historyStore.recordMutation({
        lectureId,
        source: 'style_switch',
        label: `Switched style to ${style}`,
        beforeBlocks,
        afterBlocks: this.store.getBlocks(lectureId),
      });
    }
    return result;
  }

  applyLiveStyleNow(lectureId: string): Promise<SwitchLectureStyleResult> {
    return this.sessionController.applyLiveStyleNow(lectureId);
  }

  refreshCompressedStyleFromSnapshot(lectureId: string): Promise<SwitchLectureStyleResult> {
    return this.sessionController.refreshCompressedStyleFromSnapshot(lectureId);
  }

  subscribeLectureStyleState(listener: () => void): () => void {
    return this.sessionController.subscribeLectureStyleState(listener);
  }

  private getEffectiveCapturePreferences(): StudioCapturePreferences {
    const base = this.store.getPreferences();
    return {
      ...base,
      summaryStyle: this.sessionSummaryStyleOverride ?? base.summaryStyle,
      noteLanguage: readStoredNoteLanguage(),
    };
  }

  createBlankLecture(courseId: string, title?: string): string | null {
    return this.sessionController.createBlankLecture(courseId, title);
  }

  importAudioFile(courseId: string, file: File, signal?: AbortSignal): Promise<string | null> {
    return this.sessionController.importAudioFile(courseId, file, signal);
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.sessionController.getAudioBlob(lectureId);
  }

  hasCloudAuth(): boolean {
    if (this.injectedCloudClient) {
      return this.injectedCloudClient.hasAuthConfigured();
    }
    return Boolean(
      this.explicitCloudAuthTokenProvider || getCloudAuthTokenProvider() || this.useCloudCookieAuth,
    );
  }

  getCloudBaseUrl(): string | null {
    return this.cloudBaseUrl;
  }

  setCloudBaseUrl(nextUrl: string | null): void {
    if (this.disposed) return;
    const resolved = nextUrl ? resolveHostedCloudBaseUrl(nextUrl) : null;
    if (resolved === this.cloudBaseUrl && !this.injectedCloudClient) {
      return;
    }
    this.configureCloudClient(resolved, null);
    this.emitVaultReset();
    this.notifySyncStatusListeners();
    if (this.cloudSyncActive && this.syncCoordinator) {
      void this.syncCoordinator.onAuthChanged(true).catch(() => undefined);
    }
  }

  notifyCloudAuthChanged(authenticated: boolean, userId?: string | null): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!authenticated) {
      const prevCloudUserId = this.activeCloudUserId;
      const hadCloudUser = prevCloudUserId !== null;
      const prevKeepLocalAudio = this.store.getPreferences().saveLocalAudioBackup;
      this.cloudSyncActive = false;
      this.activeCloudUserId = null;
      this.aiChatEngine.abortAll();
      if (hadCloudUser) {
        this.player.reset();
      }
      const purgePromise = hadCloudUser
        ? this.sessionController
            .handleUserScopeChange({
              nextUserId: null,
              isSignOut: true,
              prevSaveLocalAudioBackup: prevKeepLocalAudio,
            })
            .then(() => {
              if (!this.disposed && this.activeCloudUserId === null) {
                return this.sessionController.hydrateAudioRecovery({ pruneOrphans: false });
              }
              return undefined;
            })
            .catch(() => undefined)
        : Promise.resolve();
      const done = this.syncCoordinator?.onAuthChanged(false) ?? Promise.resolve();
      if (hadCloudUser) {
        const signedOutUserId = prevCloudUserId;
        setStarredLecturesUserScope(null);
        setPrivateNotesUserScope(null);
        this.store.clearDocumentDataInMemory();
        this.qaUndoSnapshots.clear();
        this.courseQaTurns.clear();
        this.aiChatEngine.setUserScope(null);
        this.studioStore.setUserScope(null);
        this.historyStore.setUserScope(null);
        void this.historyStore
          .purgeScope(signedOutUserId)
          .then(() => {
            if (!this.disposed && this.activeCloudUserId === null) {
              return this.historyStore.hydrateAllForCurrentScope();
            }
            return undefined;
          })
          .catch(() => undefined);
        this.emitNotebookReset();
        this.emitPlaybackReset();
      }
      this.emitVaultReset();
      this.notifySyncStatusListeners();
      return Promise.all([done, purgePromise]).then(() => undefined);
    }

    const prevCloudUserId = this.activeCloudUserId;
    const nextUserId = userId?.trim() || 'default';
    const userChanged = prevCloudUserId !== nextUserId;
    const prevKeepLocalAudio = this.store.getPreferences().saveLocalAudioBackup;
    this.cloudSyncActive = true;
    this.activeCloudUserId = nextUserId;

    if (userChanged) {
      this.player.reset();
      setStarredLecturesUserScope(nextUserId);
      setPrivateNotesUserScope(nextUserId);
      this.store.setPersistenceUserScope(nextUserId);
      this.qaUndoSnapshots.clear();
      this.courseQaTurns.clear();
      this.aiChatEngine.setUserScope(nextUserId);
      this.studioStore.setUserScope(nextUserId);
      this.historyStore.setUserScope(nextUserId);
      void (prevCloudUserId !== null
        ? this.historyStore.purgeScope(prevCloudUserId)
        : Promise.resolve()
      )
        .then(() => {
          if (!this.disposed && this.activeCloudUserId === nextUserId) {
            return this.historyStore.hydrateAllForCurrentScope();
          }
          return undefined;
        })
        .catch(() => undefined);
      void this.sessionController
        .handleUserScopeChange({
          nextUserId,
          isSignOut: prevCloudUserId !== null,
          prevSaveLocalAudioBackup: prevKeepLocalAudio,
        })
        .then(() => {
          if (!this.disposed && this.activeCloudUserId === nextUserId) {
            return this.sessionController.hydrateAudioRecovery({ pruneOrphans: false });
          }
          return undefined;
        })
        .catch(() => undefined);
      this.sessionController.reconcileStaleRecordingLectures(null, {
        emitListDelta: false,
        syncImmediate: false,
      });
      this.emitNotebookReset();
      this.emitPlaybackReset();
    } else {
      this.sessionController.resetPipelineRecoveryState(true);
      if (this.sessionController.getCaptureState() === 'IDLE') {
        this.sessionController.reconcileStaleRecordingLectures(null, {
          emitListDelta: true,
          syncImmediate: false,
        });
      }
    }

    this.emitVaultReset();
    const syncPromise = this.syncCoordinator?.onAuthChanged(true) ?? Promise.resolve();
    this.notifySyncStatusListeners();
    return syncPromise;
  }

  async triggerCloudSync(): Promise<void> {
    if (this.disposed || !this.syncCoordinator || !this.hasCloudAuth()) return;
    this.cloudSyncActive = true;
    await this.syncCoordinator.syncNow();
  }

  getCloudSyncStatus(): CloudSyncStatusSnapshot {
    if (!this.syncCoordinator) {
      return {
        status: 'local',
        pendingCount: 0,
        lastSyncedAt: null,
        lastError: null,
      };
    }
    return this.syncCoordinator.getStatusSnapshot();
  }

  observeCloudSyncStatus(listener: () => void): () => void {
    this.syncStatusListeners.add(listener);
    return () => {
      this.syncStatusListeners.delete(listener);
    };
  }

  observeCloudAuthUnauthorized(listener: () => void): () => void {
    this.authUnauthorizedListeners.add(listener);
    return () => {
      this.authUnauthorizedListeners.delete(listener);
    };
  }

  async probePersonalModels(
    overrides: { config?: EndpointConfigPatch; writeOnlySecrets?: WriteOnlySecrets },
    signal?: AbortSignal,
  ): Promise<ProbePersonalModelsResult> {
    await this.ensureSecretsHydrated();
    const resolved = this.store.resolveSettingsForTest(overrides);
    return probePersonalServerModels(resolved, { signal });
  }

  async testEndpointForMode(
    overrides: { config?: EndpointConfigPatch; writeOnlySecrets?: WriteOnlySecrets },
    serviceMode?: AiServiceMode,
  ): Promise<EndpointHealthResult> {
    await this.ensureSecretsHydrated();
    const candidate = this.store.resolveSettingsForTest(overrides);
    const useHosted =
      serviceMode !== undefined
        ? serviceMode === 'hosted' && Boolean(this.hostedBridge)
        : this.isHostedModeActive() && Boolean(this.hostedBridge);
    try {
      if (useHosted && this.hostedBridge) {
        return await this.hostedBridge.testConnection(candidate);
      }
      const payload = await this.aiClient.testConnection(candidate);
      return {
        ok: payload.ok,
        latencyMs: payload.latencyMs,
        model: payload.model,
        error: payload.error,
      };
    } catch {
      return {
        ok: false,
        latencyMs: 0,
        model: candidate.liveModel,
        error: 'Could not reach server. Check the address or Wi-Fi.',
      };
    }
  }

  async importLectureFile(
    lectureId: string,
    file: File,
    signal: AbortSignal,
    onProgress?: (progress: FileSummaryProgress) => void,
  ): Promise<void> {
    const ensureCanSummarize = () => {
      signal.throwIfAborted();
      const lecture = this.store.getLectures().find((item) => item.id === lectureId);
      if (this.disposed || !lecture) throw new Error('This session is no longer available.');
      if (this.sessionController.getCaptureState() !== 'IDLE' || lecture.status !== 'COMPLETED') {
        throw new Error('Finish recording before summarizing files.');
      }
      if (this.sessionController.isConsolidatingOrDraining()) {
        throw new Error('Wait until note review finishes before summarizing files.');
      }
    };
    ensureCanSummarize();
    const notes = await summarizeFileAsNotes(file, signal, onProgress);
    ensureCanSummarize();
    onProgress?.({ stage: 'saving' });
    this.sessionController.commitSanitizedOps(lectureId, notes, { renameSession: false });
  }

  async importCourseFile(
    courseId: string,
    file: File,
    signal: AbortSignal,
    onProgress?: (progress: FileSummaryProgress) => void,
  ): Promise<void> {
    const ensureCourseAvailable = () => {
      signal.throwIfAborted();
      if (this.disposed || !this.store.getCourses().some((course) => course.id === courseId)) {
        throw new Error('That course could not be found.');
      }
      if (this.sessionController.getCaptureState() !== 'IDLE') {
        throw new Error('Finish recording before importing files.');
      }
    };
    ensureCourseAvailable();
    const validation = validateSummaryFile(file);
    if (validation) throw new Error(validation);
    const format = summaryFileFormat(summaryFileExtension(file.name), file.type.startsWith('audio/'));
    if (format?.type !== 'document') {
      const lectureId = await this.importAudioFile(courseId, file, signal);
      signal.throwIfAborted();
      if (!lectureId) throw new Error('Check that the file can be played and try again.');
      return;
    }
    const notes = await summarizeFileAsNotes(file, signal, onProgress);
    ensureCourseAvailable();
    onProgress?.({ stage: 'saving' });
    const lectureId = this.createBlankLecture(courseId, sanitizeImportedAudioTitle(file.name));
    if (!lectureId) throw new Error('That course could not be found.');
    this.sessionController.commitSanitizedOps(lectureId, notes, { renameSession: false });
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;
    switch (frame.domain) {
      case 'notebook':
        this.handleNotebookIntent(frame);
        return;
      case 'capture':
        this.handleCaptureIntent(frame);
        return;
      case 'playback':
        this.handlePlaybackIntent(frame);
        return;
      case 'vault':
        this.handleVaultIntent(frame);
        return;
    }
  }

  // ─── Domain Intent Dispatchers ────────────────────────────────────────────

  private handleNotebookIntent(frame: NotebookIntentRequest): void {
    switch (frame.op) {
      case 'notebook.ready':
        void this.ensureSecretsHydrated();
        this.emitAllResets();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.selectCourse':
        if (!this.store.selectCourse(frame.payload.courseId)) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Course could not be found.');
          return;
        }
        this.emitNotebookReset();
        this.emitPlaybackReset();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.saveCourse': {
        const title = frame.payload.title.trim();
        if (!title) {
          this.replyError(frame.intentId, 'VALIDATION_ERROR', 'Enter a course name.');
          return;
        }
        const saved = this.store.saveCourse({
          id: frame.payload.id ?? null,
          title,
          colorHex: frame.payload.colorHex,
          glossaryHint: frame.payload.glossaryHint,
        });
        this.enqueueCourseUpsert(saved);
        this.emitNotebookReset();
        this.replyOk(frame.intentId, { courseId: saved.id });
        return;
      }

      case 'notebook.deleteCourse': {
        const courseId = frame.payload.courseId;
        this.courseQaTurns.delete(courseId);
        // Guardrail S3: clear library-wide Q&A history when a course is deleted
        this.courseQaTurns.delete(LIBRARY_QA_SCOPE_ID);
        const deletedLectureIds = this.store.deleteCourse(courseId);
        void this.aiChatEngine.handleCourseDeleted(courseId, deletedLectureIds);
        void this.studioStore.deleteScopes([
          { scopeKind: 'course', scopeId: courseId },
          ...deletedLectureIds.map((id) => ({ scopeKind: 'lecture' as const, scopeId: id })),
        ]);
        this.removeLectureAttachments(['next:' + courseId, ...deletedLectureIds]);
        this.sessionController.cleanupDeletedLectures(deletedLectureIds);
        for (const deletedId of deletedLectureIds) {
          void this.historyStore.deleteLecture(deletedId).catch(() => undefined);
        }
        this.enqueueCourseDelete(courseId, deletedLectureIds);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.selectLecture':
        if (!this.store.selectLecture(frame.payload.lectureId)) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
          return;
        }
        this.sessionController.hydrateLectureStyleState(frame.payload.lectureId);
        this.emitNotebookReset();
        this.emitPlaybackReset();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.deleteLecture':
        this.store.deleteLecture(frame.payload.lectureId);
        void this.aiChatEngine.handleLectureDeleted(frame.payload.lectureId);
        void this.studioStore.deleteScope('lecture', frame.payload.lectureId);
        this.removeLectureAttachments([frame.payload.lectureId]);
        this.sessionController.cleanupDeletedLecture(frame.payload.lectureId);
        void this.historyStore.deleteLecture(frame.payload.lectureId).catch(() => undefined);
        this.enqueueLectureDelete(frame.payload.lectureId);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.renameLecture': {
        const title = frame.payload.title.replace(/\s+/g, ' ').trim().slice(0, 120).trimEnd();
        if (title.length === 0) {
          this.replyError(frame.intentId, 'VALIDATION_ERROR', 'Enter a session name.');
          return;
        }
        const updatedLecture = this.store.updateLecture(frame.payload.lectureId, { title });
        if (!updatedLecture) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
          return;
        }
        this.sessionController.markLectureUserRenamed(frame.payload.lectureId);
        this.enqueueLectureUpsert(updatedLecture);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.editBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
        const existing = beforeBlocks.find((b) => b.id === frame.payload.blockId);
        const mutations = this.store.applyUserEditBlock(frame.payload);
        if (mutations.length > 0) {
          this.historyStore.recordMutation({
            lectureId: frame.payload.lectureId,
            source: 'manual_edit',
            label: 'Edited section',
            beforeBlocks,
            afterBlocks: this.store.getBlocks(frame.payload.lectureId),
            coalesceBlockId: frame.payload.blockId,
          });
          this.sessionController.recordUserBlockEdit(
            frame.payload.lectureId,
            frame.payload.blockId,
            'edited_from_ai',
          );
          this.maybeNotifyScreenCaptureRedacted(
            frame.payload.lectureId,
            frame.payload.blockId,
            existing,
            frame.payload.contentMd,
          );
        }
        this.enqueueUserBlockEdit(frame.payload.lectureId, mutations);
        this.finishUserBlockMutation(frame.intentId, frame.payload.lectureId, mutations);
        return;
      }

      case 'notebook.createBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
        // A block typed while the lecture is recording or paused still belongs to
        // the moment in the audio, so keep stamping until capture actually ends.
        const captureState = this.sessionController.getCaptureState();
        const isRecordingLecture =
          this.sessionController.getRecordingLectureId() === frame.payload.lectureId &&
          (captureState === 'RECORDING' || captureState === 'PAUSED');
        const elapsedMs = this.sessionController.getCaptureSnapshot().elapsedMs;
        const mutations = this.store.applyUserCreateBlock({
          ...frame.payload,
          ...(isRecordingLecture ? { audioStartMs: elapsedMs, audioEndMs: elapsedMs } : {}),
        });
        if (mutations.length > 0) {
          this.historyStore.recordMutation({
            lectureId: frame.payload.lectureId,
            source: 'manual_create',
            label: 'Added section',
            beforeBlocks,
            afterBlocks: this.store.getBlocks(frame.payload.lectureId),
          });
        }
        for (const mutation of mutations) {
          if (mutation.type === 'insert') {
            this.sessionController.recordUserBlockEdit(
              frame.payload.lectureId,
              mutation.block.id,
              'created_by_user',
            );
          }
        }
        this.enqueueBlockDeltasForSync(frame.payload.lectureId, mutations, 'user');
        this.finishUserBlockMutation(frame.intentId, frame.payload.lectureId, mutations);
        return;
      }

      case 'notebook.deleteBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
        const deletedBlock = beforeBlocks.find((b) => b.id === frame.payload.blockId) ?? null;
        const wasUserLocked = deletedBlock?.status === 'user_locked';
        const cleanup = this.extractScreenCaptureCleanup(deletedBlock ?? undefined);
        if (cleanup) {
          this.sessionController.dismissScreenCapture(
            frame.payload.blockId,
            cleanup.dHash,
            cleanup.entityId,
          );
        }
        this.sessionController.cleanupDeletedBookmark(
          frame.payload.lectureId,
          frame.payload.blockId,
        );
        const mutations = this.store.applyUserDeleteBlock(
          frame.payload.lectureId,
          frame.payload.blockId,
        );
        if (mutations.length > 0) {
          this.historyStore.recordMutation({
            lectureId: frame.payload.lectureId,
            source: 'manual_delete',
            label: 'Deleted section',
            beforeBlocks,
            afterBlocks: this.store.getBlocks(frame.payload.lectureId),
          });
          this.sessionController.recordUserBlockDelete(
            frame.payload.lectureId,
            frame.payload.blockId,
            deletedBlock,
          );
          this.enqueueUserBlockDelete(frame.payload.lectureId, frame.payload.blockId);
        }
        if (wasUserLocked && mutations.length > 0) {
          this.emitNotebookReset();
          this.replyOk(frame.intentId, { revision: this.store.getRevision() });
        } else {
          this.emitBlockMutationResult(frame.intentId, frame.payload.lectureId, mutations);
        }
        if (cleanup && cleanup.assetIds.length > 0) {
          void this.removeScreenCaptureAssets(cleanup.assetIds);
        }
        return;
      }

      case 'notebook.search': {
        const hits = this.store.search(frame.payload.query);
        this.emitNotebookDelta({ searchQuery: frame.payload.query, searchHits: hits });
        this.replyOk(frame.intentId, { query: frame.payload.query, hits });
        return;
      }

      case 'notebook.searchTasks': {
        this.replyOk(frame.intentId, { hits: this.store.searchTasks() });
        return;
      }

      case 'notebook.exportMarkdown':
        this.handleExportMarkdown(frame);
        return;

      case 'notebook.saveAnchor':
        this.replyOk(frame.intentId);
        return;

      case 'notebook.runAssistant':
        void this.handleRunAssistant(frame);
        return;
    }
  }

  private handleCaptureIntent(frame: CaptureIntentRequest): void {
    switch (frame.op) {
      case 'capture.start':
        void this.handleStartCapture(frame);
        return;

      case 'capture.pause': {
        this.sessionController.pauseCapture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;
      }

      case 'capture.resume':
        void this.handleResumeCapture(frame);
        return;

      case 'capture.stop': {
        let replied = false;
        const replyOnce = (summary?: { noSpeechDetected?: boolean }) => {
          if (replied) return;
          replied = true;
          this.replyOk(frame.intentId, summary);
        };
        void this.sessionController
          .stopRecordingSession(frame.payload.lectureId, true, false, replyOnce)
          .finally(() => {
            this.sessionSummaryStyleOverride = null;
            replyOnce();
            const stopped = this.store
              .getLectures()
              .find((l) => l.id === frame.payload.lectureId);
            if (stopped) {
              this.enqueueLectureUpsert(stopped);
              if (this.cloudSyncActive && this.syncCoordinator) {
                void this.syncCoordinator.syncNow();
              }
            }
          });
        return;
      }

      case 'capture.selectSource':
        this.handleSelectSource(frame);
        return;

      case 'capture.requestPermissions':
        this.sessionController.grantAllPermissions();
        this.emitCaptureReset();
        this.replyOk(frame.intentId);
        return;
    }
  }

  private handlePlaybackIntent(frame: PlaybackIntentRequest): void {
    switch (frame.op) {
      case 'playback.seek': {
        const lec = this.store.getLectures().find((l) => l.id === frame.payload.lectureId);
        void this.player
          .seek(frame.payload.lectureId, frame.payload.positionMs, lec?.durationMs ?? 60_000)
          .then(
            (ok) => {
              if (ok) {
                this.replyOk(frame.intentId);
              } else {
                this.replyError(
                  frame.intentId,
                  'NOT_FOUND',
                  'No recorded audio is saved for this session on this device.',
                );
              }
            },
            () => {
              this.replyError(
                frame.intentId,
                'INTERNAL_ERROR',
                'Could not play audio for this session right now.',
              );
            },
          );
        return;
      }

      case 'playback.togglePlayPause': {
        const activeId = this.store.getActiveLectureId();
        const targetId =
          frame.payload.lectureId === undefined ? activeId : frame.payload.lectureId;
        const lec = this.store.getLectures().find((l) => l.id === (targetId || activeId));
        void this.player
          .togglePlayPause(targetId ?? null, activeId, lec?.durationMs ?? 60_000)
          .then(
            (ok) => {
              if (ok) {
                this.replyOk(frame.intentId);
              } else {
                this.replyError(
                  frame.intentId,
                  'NOT_FOUND',
                  'No recorded audio is saved for this session on this device.',
                );
              }
            },
            () => {
              this.replyError(
                frame.intentId,
                'INTERNAL_ERROR',
                'Could not play audio for this session right now.',
              );
            },
          );
        return;
      }

      case 'playback.setSpeed':
        this.player.setSpeed(frame.payload.speed);
        this.replyOk(frame.intentId);
        return;
    }
  }

  private handleVaultIntent(frame: VaultIntentRequest): void {
    switch (frame.op) {
      case 'vault.setTheme':
        this.store.setTheme(frame.payload.theme);
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.vault,
          domain: 'vault',
          patch: { theme: frame.payload.theme },
        });
        this.replyOk(frame.intentId);
        return;

      case 'vault.updatePreferences': {
        const prevKeepLocalAudio = this.store.getPreferences().saveLocalAudioBackup;
        const nextPrefs = this.store.updatePreferences(frame.payload);
        if (prevKeepLocalAudio && !nextPrefs.saveLocalAudioBackup) {
          void this.sessionController.purgeExpiredAudioRecovery();
        }
        this.enqueuePreferencesUpdate(nextPrefs);
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.vault,
          domain: 'vault',
          patch: { preferences: nextPrefs },
        });
        this.replyOk(frame.intentId);
        return;
      }

      case 'vault.updateEndpoint':
        void this.handleUpdateEndpoint(frame);
        return;

      case 'vault.testEndpoint':
        this.handleTestEndpoint(frame);
        return;

      case 'vault.reset':
        void this.handleResetVault(frame);
        return;
    }
  }

  // ─── Intent Sub-Handlers ──────────────────────────────────────────────────

  triggerManualScreenCapture(lectureId?: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.sessionController.triggerManualScreenCapture(lectureId);
  }

  setSmartCapturePaused(paused: boolean): void {
    if (this.disposed) return;
    this.sessionController.setSmartCapturePaused(paused);
  }

  getSmartCaptureStatus(): SmartCaptureStatusSnapshot {
    return this.sessionController.getSmartCaptureStatus();
  }

  subscribeSmartCaptureStatus(
    listener: (status: SmartCaptureStatusSnapshot) => void,
  ): () => void {
    return this.sessionController.subscribeSmartCaptureStatus(listener);
  }

  async dismissScreenCapture(
    lectureId: string,
    blockId: string,
    dHash: string,
    entityId?: string,
  ): Promise<void> {
    if (this.disposed) return;
    const existing = this.store.getBlocks(lectureId).find((b) => b.id === blockId);
    const wasUserLocked = existing?.status === 'user_locked';
    const cleanup = this.extractScreenCaptureCleanup(existing);
    const resolvedHash = dHash.trim() || cleanup?.dHash || '';
    const resolvedEntityId = entityId?.trim() || cleanup?.entityId || undefined;

    this.sessionController.dismissScreenCapture(blockId, resolvedHash, resolvedEntityId);

    const mutations = this.store.applyUserDeleteBlock(lectureId, blockId);
    if (mutations.length > 0) {
      this.sessionController.recordUserBlockDelete(lectureId, blockId, existing ?? null);
      this.enqueueUserBlockDelete(lectureId, blockId);
      if (wasUserLocked) {
        this.emitNotebookReset();
      } else {
        this.emitNotebookDelta({
          lectureId,
          revision: this.store.getRevision(),
          mutations,
        });
      }
    }

    if (cleanup && cleanup.assetIds.length > 0) {
      await this.removeScreenCaptureAssets(cleanup.assetIds);
    }
  }

  private async removeScreenCaptureAssets(assetIds: readonly string[]): Promise<void> {
    if (assetIds.length === 0 || typeof indexedDB === 'undefined') return;
    const fn = (
      lectureVisualStorage as {
        deleteScreenCaptureAssets?: (ids: readonly string[]) => Promise<void>;
      }
    ).deleteScreenCaptureAssets;
    if (typeof fn !== 'function') return;
    await fn(assetIds).catch(() => undefined);
  }

  private maybeNotifyScreenCaptureRedacted(
    lectureId: string,
    blockId: string,
    existing: NoteBlock | undefined,
    nextContentMd: string,
  ): void {
    if (!existing || !isScreenCaptureBlock(existing)) return;
    const existingPayload = parseScreenCapturePayload(existing.contentMd);
    const nextPayload = parseScreenCapturePayload(nextContentMd);
    const updatedBlock = this.store.getBlocks(lectureId).find((b) => b.id === blockId);
    if (nextPayload?.redacted !== true && updatedBlock?.status !== 'user_locked') {
      return;
    }
    const dHashes = new Set<string>();
    for (const rev of existingPayload?.revisions ?? []) {
      if (rev.dHash) dHashes.add(rev.dHash);
    }
    for (const rev of nextPayload?.revisions ?? []) {
      if (rev.dHash) dHashes.add(rev.dHash);
    }
    this.sessionController.notifyScreenCaptureRedacted(
      blockId,
      nextPayload?.entityId ?? existingPayload?.entityId,
      [...dHashes],
    );
  }

  private extractScreenCaptureCleanup(
    block: NoteBlock | undefined,
  ): { entityId: string; dHash: string; assetIds: string[] } | null {
    if (!block || !isScreenCaptureBlock(block)) return null;
    const payload = parseScreenCapturePayload(block.contentMd);
    if (!payload) return null;
    const assetIds: string[] = [];
    let latestHash = '';
    for (const rev of payload.revisions) {
      assetIds.push(rev.cropAssetRef);
      if (rev.fullStageAssetRef) assetIds.push(rev.fullStageAssetRef);
      latestHash = rev.dHash;
    }
    return {
      entityId: payload.entityId,
      dHash: latestHash,
      assetIds,
    };
  }

  addLectureVisualNote: VisualNoteWriter = (lectureId, type, source, atMs, language) => {
    if (this.disposed || !this.store.getLectures().some((lecture) => lecture.id === lectureId)) {
      throw new Error('This session is no longer available.');
    }
    const rawLanguage = language?.trim() ?? '';
    const languageIsText =
      /^[a-z0-9#+.-]{1,24}$/i.test(rawLanguage) &&
      !getVisualBlockKind({ type: 'code', codeLang: rawLanguage });
    const codeLang = type === 'code' ? (languageIsText ? rawLanguage : 'text') : null;
    const contentMd =
      type === 'math'
        ? source.trim().replace(/^\$\$|\$\$$/g, '').trim()
        : source.replace(/^\s*```[^\n]*\n|\n```\s*$/g, '').trimEnd();
    if (!contentMd.trim()) throw new Error('No readable formula or code was found.');
    const time = Number.isFinite(atMs) ? Math.max(0, Math.floor(atMs)) : 0;
    const anchor = this.store
      .getActiveBlocks(lectureId)
      .findLast((block) => block.audioStartMs <= time);
    const mutations = this.store.applyUserCreateBlock(
      {
        lectureId,
        afterBlockId: anchor?.id,
        type,
        contentMd,
        codeLang,
        audioStartMs: time,
        audioEndMs: time,
      },
      { prepend: !anchor },
    );
    this.enqueueBlockDeltasForSync(lectureId, mutations, 'user');
    this.emitNotebookDelta({ lectureId, revision: this.store.getRevision(), mutations });
  };

  private removeLectureAttachments(collections: string[]): void {
    if (typeof indexedDB === 'undefined') return;
    void lectureVisualStorage.deleteLectureVisuals(collections).catch((error: unknown) => {
      console.warn('Could not remove local attachments.', error);
    });
  }

  private finishUserBlockMutation(
    intentId: string,
    lectureId: string,
    mutations: ReturnType<NotebookStore['applyUserEditBlock']>,
  ): void {
    if (hasH1BlockDelta(mutations)) {
      this.sessionController.maybeAutoTitleLecture(lectureId, {
        allowBodyFallback: false,
        onlyFromH1: true,
      });
    }
    this.emitBlockMutationResult(intentId, lectureId, mutations);
  }

  private emitBlockMutationResult(
    intentId: string,
    lectureId: string,
    mutations: ReturnType<NotebookStore['applyUserEditBlock']>,
  ): void {
    if (mutations.length > 0) {
      this.emitNotebookDelta({
        lectureId,
        revision: this.store.getRevision(),
        mutations,
      });
    }
    this.replyOk(intentId, { revision: this.store.getRevision() });
  }

  private handleExportMarkdown(
    frame: Extract<IntentRequest, { op: 'notebook.exportMarkdown' }>,
  ): void {
    const lecture = this.store.getLectures().find((l) => l.id === frame.payload.lectureId);
    void exportPcLectureMarkdown(
      lecture,
      this.store.getBlocks(frame.payload.lectureId),
      frame.payload.mode,
    ).then((res) => {
      if (res.ok) {
        this.replyOk(frame.intentId, res);
      } else {
        this.replyError(frame.intentId, 'INTERNAL_ERROR', res.message);
      }
    });
  }

  private handleSelectSource(
    frame: Extract<IntentRequest, { op: 'capture.selectSource' }>,
  ): void {
    if (this.sessionController.isCaptureTransitionInFlight()) {
      this.replyError(
        frame.intentId,
        'CONFLICT',
        'Finish selecting your audio source before switching sources.',
      );
      return;
    }
    if (!this.captureSources.some((s) => s.id === frame.payload.sourceId)) {
      this.replyError(
        frame.intentId,
        'VALIDATION_ERROR',
        'Selected audio source is not available.',
      );
      return;
    }
    this.activeSourceId = frame.payload.sourceId;
    this.emit({
      frame: 'state_patch',
      kind: 'delta',
      generation: this.generations.capture,
      domain: 'capture',
      patch: { activeSourceId: this.activeSourceId },
    });
    this.replyOk(frame.intentId);
  }

  private ensureSecretsHydrated(): Promise<void> {
    if (this.secretsHydrated) return Promise.resolve();
    if (!this.secretVault || !this.secretVault.isSupported()) {
      this.secretsHydrated = true;
      return Promise.resolve();
    }
    if (this.secretsHydrationPromise) return this.secretsHydrationPromise;

    const run = async (): Promise<void> => {
      const epoch = this.store.getSecretWriteEpoch();
      if (!this.rememberKeys) {
        await this.secretVault!.clear().catch(() => undefined);
        this.secretsHydrated = true;
        return;
      }

      const loaded = await this.secretVault!.load();
      if (loaded.status === 'ok') {
        if (this.store.hydratePersistedSecrets(loaded.secrets, epoch)) {
          scrubSessionSecrets(this.secretSessionStorage);
          if (!this.disposed) {
            this.emitVaultReset();
          }
        }
      } else if (loaded.status === 'empty') {
        const current = this.store.getInternalSettings();
        const hasRealSecret =
          !this.store.areSecretsFromFallbackDefault() &&
          (current.apiKey.trim().length > 0 || current.cfAccessClientSecret.trim().length > 0);
        if (hasRealSecret && this.store.getSecretWriteEpoch() === epoch) {
          try {
            await this.secretVault!.save({
              apiKey: current.apiKey,
              cfAccessClientSecret: current.cfAccessClientSecret,
            });
            scrubSessionSecrets(this.secretSessionStorage);
          } catch {
            // Keep sessionStorage fallback intact if IndexedDB write fails
          }
        }
      } else if (loaded.status === 'corrupted') {
        if (!this.store.hasApiKey() && !this.store.hasCfAccess()) {
          if (this.store.markVaultCorruptedIfUnchanged(epoch) && !this.disposed) {
            this.emitVaultReset();
          }
        }
      }
      this.secretsHydrated = true;
    };

    this.secretsHydrationPromise = run().finally(() => {
      this.secretsHydrationPromise = null;
    });
    return this.secretsHydrationPromise;
  }

  private async handleUpdateEndpoint(
    frame: Extract<IntentRequest, { op: 'vault.updateEndpoint' }>,
  ): Promise<void> {
    const prevEpoch = this.store.getSecretWriteEpoch();
    this.store.updateEndpoint(frame.payload.config, frame.payload.writeOnlySecrets);
    const secretsChanged = this.store.getSecretWriteEpoch() !== prevEpoch;

    if (secretsChanged && this.rememberKeys && this.secretVault?.isSupported()) {
      const internal = this.store.getInternalSettings();
      scrubSessionSecrets(this.secretSessionStorage);
      try {
        await this.secretVault.save({
          apiKey: internal.apiKey,
          cfAccessClientSecret: internal.cfAccessClientSecret,
        });
        scrubSessionSecrets(this.secretSessionStorage);
      } catch {
        // Restore sessionStorage fallback when encrypted IndexedDB write fails (Guardrail S6)
        persistSessionSecretsFallback(
          {
            apiKey: internal.apiKey,
            cfAccessClientSecret: internal.cfAccessClientSecret,
          },
          this.secretSessionStorage,
        );
      }
    }

    this.sessionController.resetPipelineRecoveryState(true);
    if (!this.disposed) {
      this.emitVaultReset();
      this.replyOk(frame.intentId);
    }
  }

  private async handleResetVault(
    frame: Extract<IntentRequest, { op: 'vault.reset' }>,
  ): Promise<void> {
    this.store.resetVault();
    if (this.secretVault?.isSupported()) {
      await this.secretVault.clear().catch(() => undefined);
    }
    scrubSessionSecrets(this.secretSessionStorage);
    this.sessionController.resetPipelineRecoveryState(false);
    if (!this.disposed) {
      this.emitVaultReset();
      this.replyOk(frame.intentId);
    }
  }

  private async handleSetRememberKeys(remember: boolean): Promise<boolean> {
    this.rememberKeys = remember;
    writeRememberKeysPreference(remember, this.rememberKeysStorage);
    await this.ensureSecretsHydrated();
    if (!this.secretVault?.isSupported()) {
      return false;
    }

    const internal = this.store.getInternalSettings();
    const hasRealSecret =
      !this.store.areSecretsFromFallbackDefault() &&
      (internal.apiKey.trim().length > 0 || internal.cfAccessClientSecret.trim().length > 0);
    const secrets = {
      apiKey: internal.apiKey,
      cfAccessClientSecret: internal.cfAccessClientSecret,
    };

    if (remember) {
      if (hasRealSecret) {
        try {
          await this.secretVault.save(secrets);
          scrubSessionSecrets(this.secretSessionStorage);
        } catch {
          return false;
        }
      }
      return true;
    }

    await this.secretVault.clear().catch(() => undefined);
    if (hasRealSecret) {
      persistSessionSecretsFallback(secrets, this.secretSessionStorage);
    }
    return true;
  }

  private handleTestEndpoint(
    frame: Extract<IntentRequest, { op: 'vault.testEndpoint' }>,
  ): void {
    void this.testEndpointForMode(frame.payload).then((health) => {
      this.replyOk(frame.intentId, health);
    });
  }

  private replyCaptureAction(intentId: string, result: CaptureActionResult): void {
    if (result.ok) {
      this.replyOk(intentId, { lectureId: result.lectureId });
      return;
    }
    this.replyError(intentId, result.code, result.userMessage);
  }

  private async handleStartCapture(
    frame: Extract<IntentRequest, { op: 'capture.start' }>,
  ): Promise<void> {
    let replied = false;
    try {
      await this.ensureSecretsHydrated();
      if (frame.payload.sourceId) {
        if (this.sessionController.isCaptureTransitionInFlight()) {
          replied = true;
          this.replyError(
            frame.intentId,
            'CONFLICT',
            'Finish selecting your audio source before starting another recording.',
          );
          return;
        }
        if (!this.captureSources.some((s) => s.id === frame.payload.sourceId)) {
          replied = true;
          this.replyError(
            frame.intentId,
            'VALIDATION_ERROR',
            'Selected audio source is not available.',
          );
          return;
        }
        if (this.activeSourceId !== frame.payload.sourceId) {
          this.activeSourceId = frame.payload.sourceId;
          this.emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: this.generations.capture,
            domain: 'capture',
            patch: { activeSourceId: this.activeSourceId },
          });
        }
      }
      const res = await this.sessionController.startCapture(
        frame.payload.courseId,
        frame.payload.title ?? null,
      );
      if (res.ok) {
        if (this.sessionSummaryStyleOverride) {
          this.sessionController.bindInitialSessionStyle(
            res.lectureId,
            this.sessionSummaryStyleOverride,
          );
        }
      } else {
        this.sessionSummaryStyleOverride = null;
      }
      replied = true;
      this.replyCaptureAction(frame.intentId, res);
    } catch {
      this.sessionSummaryStyleOverride = null;
      if (!replied) {
        this.replyError(frame.intentId, 'INTERNAL_ERROR', 'Could not start recording right now.');
      }
    }
  }

  private async handleResumeCapture(
    frame: Extract<IntentRequest, { op: 'capture.resume' }>,
  ): Promise<void> {
    let replied = false;
    try {
      await this.ensureSecretsHydrated();
      const res = await this.sessionController.resumeCapture(frame.payload.lectureId);
      replied = true;
      this.replyCaptureAction(frame.intentId, res);
    } catch {
      if (!replied) {
        this.replyError(frame.intentId, 'INTERNAL_ERROR', 'Could not start recording right now.');
      }
    }
  }

  // ─── Exact-Origin Google Meet Caption Relay (ADR-002) ──────────────────────

  private readonly handleWindowPageHide = (): void => {
    this.sessionController.handlePageHide();
    if (!this.disposed && this.cloudSyncActive && this.syncCoordinator) {
      this.syncCoordinator.flushKeepalive();
    }
  };

  private readonly handleWindowOnline = (): void => {
    if (this.disposed) return;
    this.sessionController.handleNetworkOnline();
    if (this.cloudSyncActive && this.syncCoordinator) {
      void this.syncCoordinator.syncNow();
    }
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed) return;
    const state = this.win?.document?.visibilityState;
    if (state === 'visible') {
      void this.sessionController.purgeExpiredAudioRecovery();
    }
    if (!this.cloudSyncActive || !this.syncCoordinator) return;
    if (state === 'visible') {
      void this.syncCoordinator.syncNow();
    } else if (state === 'hidden') {
      this.syncCoordinator.flushKeepalive();
    }
  };

  private readonly handleStarredLecturesChanged = (event: Event): void => {
    if (this.disposed || !this.cloudSyncActive) return;
    const detail = (event as CustomEvent<StarredLecturesChangeDetail>).detail;
    if (!detail || detail.source !== 'local' || !detail.lectureId) return;
    const lecture = this.store.getLectures().find((l) => l.id === detail.lectureId);
    if (lecture) {
      this.enqueueLectureUpsert(lecture);
    }
  };

  private readonly handlePrivateNotesChanged = (event: Event): void => {
    if (this.disposed || !this.cloudSyncActive) return;
    const detail = (event as CustomEvent<PrivateNotesChangeDetail>).detail;
    if (!detail || detail.source !== 'local' || !detail.lectureId) return;
    const lecture = this.store.getLectures().find((l) => l.id === detail.lectureId);
    if (lecture) {
      this.enqueueLectureUpsert(lecture);
    }
  };

  private readonly handleWindowMessage = (event: MeetingWorkspaceMessage): void => {
    if (this.disposed) return;

    const callStatus = parseMeetCallStatusMessage(event, this.allowedMeetOrigins);
    if (callStatus) {
      this.sessionController.handleExternalStageStatus(callStatus);
      return;
    }

    const stageFrame = parseMeetStageFrameMessage(event, this.allowedMeetOrigins, this.clock);
    if (stageFrame) {
      this.sessionController.handleExternalStageFrame(stageFrame);
      return;
    }

    const stageHeartbeat = parseMeetStageHeartbeatMessage(event, this.allowedMeetOrigins, this.clock);
    if (stageHeartbeat) {
      this.sessionController.handleExternalStageHeartbeat(stageHeartbeat);
      return;
    }

    const stagePurge = parseMeetStagePurgeMessage(event, this.allowedMeetOrigins, this.clock);
    if (stagePurge) {
      this.sessionController.handleExternalStagePurge(stagePurge);
      return;
    }

    const parsed = parseMeetCaptionMessage(event, this.allowedMeetOrigins, this.clock);
    if (!parsed) return;

    const recordingId = this.sessionController.getRecordingLectureId();
    const targetLectureId = recordingId ?? this.store.getActiveLectureId();
    this.emit({
      frame: 'telemetry',
      kind: 'caption',
      payload: {
        lectureId: targetLectureId,
        lineId: parsed.lineId,
        speaker: parsed.speaker,
        text: parsed.text,
        timestampMs: parsed.timestampMs,
        source: 'meet_caption',
      },
    });

    // Attach speaker-attributed context hint ONLY during active RECORDING;
    // NEVER trigger standalone caption-only synthesis when IDLE or PAUSED.
    if (this.sessionController.getCaptureState() === 'RECORDING' && recordingId) {
      this.sessionController.addMeetingCaptionHint(recordingId, {
        speaker: parsed.speaker,
        text: parsed.text,
        lineId: parsed.lineId,
        timestampMs: parsed.timestampMs,
      });
    }
  };

  private async askCourseQuestion(courseId: string, question: string): Promise<CourseQaResult> {
    await this.ensureSecretsHydrated();
    const trimmed = question.trim();
    const priorTurns = this.courseQaTurns.get(courseId) ?? [];
    if (!trimmed) {
      return { turns: priorTurns };
    }

    if (this.isHostedModeActive() && this.hostedBridge) {
      const context = buildCoursePromptContext({
        store: this.store,
        courseId,
        question: trimmed,
      });
      if (!context || context.lectures.length === 0) {
        const emptyResult = buildEmptyCourseQaResult({
          courseId,
          priorTurns,
          question: trimmed,
          nowMs: this.clock(),
        });
        this.courseQaTurns.set(courseId, [...emptyResult.turns]);
        return emptyResult;
      }

      const hostedPayload = buildHostedCourseRequestPayload(context, trimmed);
      const askRes = await this.hostedBridge.askQuestion({
        lectureId: hostedPayload.anchorLectureId,
        question: hostedPayload.scopedQuestion,
        settings: this.store.getInternalSettings(),
        preferences: this.getEffectiveCapturePreferences(),
        courseGlossary: context.course.glossaryHint ?? '',
        recentTranscripts: [],
        existingBlocks: hostedPayload.syntheticBlocks,
        nextRevision: this.store.getRevision() + 1,
      });
      this.syncHostedFallbackModel('deep', askRes.fallbackModelUsed);

      const cleaned = cleanTutorAnswer(askRes.answerMd);
      const { displayAnswerMd, citations } = extractCourseAnswerCitations(
        cleaned,
        context.refToLecture,
        { includeCourseTitle: context.isLibraryScope === true },
      );
      const now = this.clock();
      const userTurn: CourseQaTurn = {
        id: `cqa_u_${now}_${Math.random().toString(36).slice(2, 6)}`,
        courseId,
        role: 'user',
        contentMd: trimmed,
        createdAt: now,
      };
      const assistantTurn: CourseQaTurn = {
        id: `cqa_a_${now + 1}_${Math.random().toString(36).slice(2, 6)}`,
        courseId,
        role: 'assistant',
        contentMd: displayAnswerMd || 'No answer returned.',
        createdAt: now + 1,
        citations,
        lecturesUsed: context.lectures.length,
      };
      const nextTurns = [...priorTurns, userTurn, assistantTurn];
      this.courseQaTurns.set(courseId, nextTurns);
      return { turns: nextTurns };
    }

    const result = await runLiveCourseQaTurn({
      store: this.store,
      aiClient: this.aiClient,
      courseId,
      question: trimmed,
      priorTurns,
      clock: this.clock,
    });
    this.courseQaTurns.set(courseId, [...result.turns]);
    return result;
  }

  private readProtectedPrivateBlockIds(
    lectureId: string,
    blocks: readonly NoteBlock[],
  ): ReadonlySet<string> {
    try {
      const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
      return privateBlockIds(blocks, marked, publicIds);
    } catch {
      // Fail closed: if privacy store is unreadable, protect every block from AI access.
      return new Set(blocks.map((b) => b.id));
    }
  }

  private async undoDocumentStep(lectureId: string): Promise<{
    ok: boolean;
    label?: string;
    source?: import('./documentHistoryTypes').DocumentHistorySource;
    restoredBlockCount?: number;
  }> {
    if (this.disposed || !lectureId) return { ok: false };
    if (this.sessionController.isConsolidatingOrDraining()) return { ok: false };
    const beforeUndoBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
    const entry = await this.historyStore.popUndo(lectureId, beforeUndoBlocks);
    if (!entry) return { ok: false };

    const nextRev = this.store.getRevision() + 1;
    const restored = entry.beforeBlocks.map((b) => ({ ...b, revision: nextRev }));
    this.store.setBlocks(lectureId, restored);
    if (entry.qaActionId) {
      this.qaUndoSnapshots.delete(`${lectureId}:${entry.qaActionId}`);
      this.qaUndoSnapshots.delete(entry.qaActionId);
      const updatedTurns = this.store.getQaTurns(lectureId).map((t) =>
        t.appliedEdit && t.appliedEdit.actionId === entry.qaActionId
          ? { ...t, appliedEdit: { ...t.appliedEdit, undone: true } }
          : t,
      );
      this.store.setQaTurns(lectureId, updatedTurns);
    }
    this.syncBlockSnapshotDiff(lectureId, beforeUndoBlocks, this.store.getBlocks(lectureId), 'user');
    this.emitNotebookReset();
    return {
      ok: true,
      label: entry.label,
      source: entry.source,
      restoredBlockCount: restored.length,
    };
  }

  private async redoDocumentStep(lectureId: string): Promise<{
    ok: boolean;
    label?: string;
    source?: import('./documentHistoryTypes').DocumentHistorySource;
    restoredBlockCount?: number;
  }> {
    if (this.disposed || !lectureId) return { ok: false };
    if (this.sessionController.isConsolidatingOrDraining()) return { ok: false };
    const beforeRedoBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
    const entry = await this.historyStore.popRedo(lectureId, beforeRedoBlocks);
    if (!entry) return { ok: false };

    const nextRev = this.store.getRevision() + 1;
    const restored = entry.afterBlocks.map((b) => ({ ...b, revision: nextRev }));
    this.store.setBlocks(lectureId, restored);
    if (entry.qaActionId) {
      this.qaUndoSnapshots.set(
        `${lectureId}:${entry.qaActionId}`,
        entry.beforeBlocks.map((b) => ({ ...b })),
      );
      const updatedTurns = this.store.getQaTurns(lectureId).map((t) =>
        t.appliedEdit && t.appliedEdit.actionId === entry.qaActionId
          ? { ...t, appliedEdit: { ...t.appliedEdit, undone: false } }
          : t,
      );
      this.store.setQaTurns(lectureId, updatedTurns);
    }
    this.syncBlockSnapshotDiff(lectureId, beforeRedoBlocks, this.store.getBlocks(lectureId), 'user');
    this.emitNotebookReset();
    return {
      ok: true,
      label: entry.label,
      source: entry.source,
      restoredBlockCount: restored.length,
    };
  }

  // ─── Assistant Workflows (notebook.runAssistant) ───────────────────────────

  private async handleRunAssistant(
    frame: Extract<IntentRequest, { op: 'notebook.runAssistant' }>,
  ): Promise<void> {
    await this.ensureSecretsHydrated();
    const p = frame.payload;
    try {
      switch (p.action) {
        case 'ask': {
          if (this.isHostedModeActive() && this.hostedBridge) {
            const lecture = this.store.getLectures().find((l) => l.id === p.lectureId);
            if (!lecture) {
              this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
              return;
            }
            const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
            const existingBlocks = this.store.getBlocks(p.lectureId);
            const protectedBlockIds = this.readProtectedPrivateBlockIds(p.lectureId, existingBlocks);
            const recentTranscripts = this.sessionController.getRecentTranscripts(p.lectureId);
            const prevTurns = this.store.getQaTurns(p.lectureId);
            const priorTurns = prevTurns.slice(-6).map((t) => ({
              role: t.role,
              contentMd: t.contentMd,
              ...(t.appliedEdit ? { editSummary: t.appliedEdit.summary } : {}),
            }));
            const allowUserLockedForAsk = isExplicitEditOrDeleteNoteRequest(p.question);
            const askRes = await this.hostedBridge.askQuestion({
              lectureId: p.lectureId,
              question: p.question,
              priorTurns,
              allowUserLocked: allowUserLockedForAsk,
              settings: this.store.getInternalSettings(),
              preferences: this.getEffectiveCapturePreferences(),
              courseGlossary: course?.glossaryHint ?? '',
              recentTranscripts,
              existingBlocks,
              protectedBlockIds,
              nextRevision: this.store.getRevision() + 1,
            });
            this.syncHostedFallbackModel('deep', askRes.fallbackModelUsed);

            const now = this.clock();
            const isPureDelete = isPureDeleteNoteRequest(p.question);
            let effectiveDeltas: BlockDelta[] = askRes.deltas;
            let resolvedAnswerMd = askRes.answerMd;

            // Guard against rogue insert-only hallucinations when user explicitly asked to delete.
            if (
              isPureDelete &&
              effectiveDeltas.length > 0 &&
              effectiveDeltas.every((d) => d.type === 'insert')
            ) {
              effectiveDeltas = [];
            }

            // Deterministic fallback when user issued an explicit delete command and the server
            // returned 0 mutations (e.g. model hallucinated "Đã xóa" without emitting retracts,
            // or an older Worker omitted retract support for locked blocks).
            if (isPureDelete && effectiveDeltas.length === 0) {
              const fallbackIds = resolveDeterministicDeleteTargets(
                p.question,
                existingBlocks,
                protectedBlockIds,
              );
              if (fallbackIds.length > 0) {
                effectiveDeltas = fallbackIds.map((blockId) => ({
                  type: 'retract' as const,
                  blockId,
                }));
                resolvedAnswerMd = `Đã xóa ${fallbackIds.length} mục ghi chú theo yêu cầu.`;
              } else {
                resolvedAnswerMd =
                  'Không tìm thấy đoạn ghi chú khớp để xóa. Hãy nêu rõ tiêu đề mục cần xóa hoặc chỉnh trực tiếp trên ghi chú.';
              }
            }

            let appliedCount = 0;
            let actionId: string | null = null;
            let editSummary: string | null = null;
            if (effectiveDeltas.length > 0) {
              const snapshot = existingBlocks.map((b) => ({ ...b }));
              const appliedDeltas = this.store.applyBlockDeltas(p.lectureId, effectiveDeltas, {
                allowUserLocked: allowUserLockedForAsk,
              });
              appliedCount = appliedDeltas.length;
              if (appliedCount > 0) {
                const isDeleteOnly = appliedDeltas.every((d) => d.type === 'retract');
                actionId = `qa_edit_${now}_${Math.random().toString(36).slice(2, 6)}`;
                editSummary = isDeleteOnly
                  ? `Deleted ${appliedCount} note ${appliedCount === 1 ? 'section' : 'sections'}`
                  : `Updated ${appliedCount} note ${appliedCount === 1 ? 'section' : 'sections'}`;
                this.qaUndoSnapshots.set(`${p.lectureId}:${actionId}`, snapshot);
                this.historyStore.recordMutation({
                  lectureId: p.lectureId,
                  source: isDeleteOnly ? 'ai_delete' : 'ai_edit',
                  label: editSummary,
                  beforeBlocks: snapshot,
                  afterBlocks: this.store.getBlocks(p.lectureId),
                  qaActionId: actionId,
                });
                this.syncBlockSnapshotDiff(
                  p.lectureId,
                  snapshot,
                  this.store.getBlocks(p.lectureId),
                  'user',
                );
                if (hasH1BlockDelta(appliedDeltas)) {
                  this.sessionController.maybeAutoTitleLecture(p.lectureId, {
                    allowBodyFallback: false,
                    onlyFromH1: true,
                    emitListDelta: false,
                  });
                }
              }
            }

            const userTurn: QaTurn = {
              id: `qa_u_${now}_${Math.random().toString(36).slice(2, 6)}`,
              lectureId: p.lectureId,
              role: 'user',
              contentMd: p.question.trim(),
              createdAt: now,
            };
            const assistantTurn: QaTurn = {
              id: `qa_a_${now + 1}_${Math.random().toString(36).slice(2, 6)}`,
              lectureId: p.lectureId,
              role: 'assistant',
              contentMd:
                resolvedAnswerMd ||
                (appliedCount > 0 ? 'Updated your lecture notes.' : 'No additional answer returned.'),
              createdAt: now + 1,
              citations: askRes.citations,
              ...(actionId && editSummary
                ? {
                    appliedEdit: {
                      actionId,
                      summary: editSummary,
                      changedCount: appliedCount,
                    },
                  }
                : {}),
            };
            const nextTurns = [...prevTurns, userTurn, assistantTurn];
            this.store.setQaTurns(p.lectureId, nextTurns);
            if (appliedCount > 0) {
              this.emitNotebookReset();
            } else {
              this.emitNotebookDelta({ qaTurns: nextTurns });
            }
            this.replyOk(frame.intentId, { qaTurns: nextTurns });
            return;
          }

          const beforeAskBlocks = this.store.getBlocks(p.lectureId).map((b) => ({ ...b }));
          let mutated = false;
          const turns = await runLiveLectureQaTurn({
            store: this.store as unknown as PcNotebookStore,
            aiClient: this.aiClient,
            lectureId: p.lectureId,
            question: p.question,
            recentTranscripts: this.sessionController.getRecentTranscripts(p.lectureId),
            undoSnapshots: this.qaUndoSnapshots,
            onBlocksMutated: () => {
              mutated = true;
            },
          });
          if (mutated) {
            const afterAskBlocks = this.store.getBlocks(p.lectureId);
            const lastAppliedEdit = turns.at(-1)?.appliedEdit;
            this.historyStore.recordMutation({
              lectureId: p.lectureId,
              source:
                lastAppliedEdit?.summary.startsWith('Deleted') ||
                afterAskBlocks.length < beforeAskBlocks.length
                  ? 'ai_delete'
                  : 'ai_edit',
              label: lastAppliedEdit?.summary ?? 'AI edit',
              beforeBlocks: beforeAskBlocks,
              afterBlocks: afterAskBlocks,
              qaActionId: lastAppliedEdit?.actionId ?? null,
            });
            this.syncBlockSnapshotDiff(p.lectureId, beforeAskBlocks, afterAskBlocks, 'user');
            if (hasNewOrChangedH1Block(beforeAskBlocks, afterAskBlocks)) {
              this.sessionController.maybeAutoTitleLecture(p.lectureId, {
                allowBodyFallback: false,
                onlyFromH1: true,
                emitListDelta: false,
              });
            }
            this.emitNotebookReset();
          } else {
            this.emitNotebookDelta({ qaTurns: turns });
          }
          this.replyOk(frame.intentId, { qaTurns: turns });
          return;
        }
        case 'undoQa': {
          const beforeUndoBlocks = this.store.getBlocks(p.lectureId).map((b) => ({ ...b }));
          let undone = undoLiveLectureQaEdit({
            store: this.store as unknown as PcNotebookStore,
            undoSnapshots: this.qaUndoSnapshots,
            lectureId: p.lectureId,
            actionId: p.actionId,
            onBlocksMutated: () => this.emitNotebookReset(),
          });
          if (undone) {
            void this.historyStore
              .undoByQaActionId(p.lectureId, p.actionId, beforeUndoBlocks)
              .catch(() => undefined);
            this.syncBlockSnapshotDiff(
              p.lectureId,
              beforeUndoBlocks,
              this.store.getBlocks(p.lectureId),
              'user',
            );
          } else {
            // Fallback to reload-persistent IndexedDB history so Undo inside Ask AI works
            // even after a full browser page reload.
            const persistedEntry = await this.historyStore.undoByQaActionId(
              p.lectureId,
              p.actionId,
              beforeUndoBlocks,
            );
            if (persistedEntry) {
              const nextRev = this.store.getRevision() + 1;
              this.store.setBlocks(
                p.lectureId,
                persistedEntry.beforeBlocks.map((b) => ({ ...b, revision: nextRev })),
              );
              const updatedTurns = this.store.getQaTurns(p.lectureId).map((t) =>
                t.appliedEdit && t.appliedEdit.actionId === p.actionId
                  ? { ...t, appliedEdit: { ...t.appliedEdit, undone: true } }
                  : t,
              );
              this.store.setQaTurns(p.lectureId, updatedTurns);
              this.syncBlockSnapshotDiff(
                p.lectureId,
                beforeUndoBlocks,
                this.store.getBlocks(p.lectureId),
                'user',
              );
              this.emitNotebookReset();
              undone = true;
            }
          }
          this.replyOk(frame.intentId, {
            undone,
            qaTurns: this.store.getQaTurns(p.lectureId),
          });
          return;
        }
        case 'clearQa':
          this.store.clearQaTurns(p.lectureId);
          this.emitNotebookDelta({ qaTurns: [] });
          this.replyOk(frame.intentId);
          return;
        case 'polish': {
          const beforePolishBlocks = this.store.getBlocks(p.lectureId).map((b) => ({ ...b }));
          const result = await this.sessionController.polishLecture(p.lectureId, {
            emitToastResult: false,
          });
          if (result.status === 'busy') {
            this.replyError(frame.intentId, 'CONFLICT', 'Could not polish notes right now.');
            return;
          }
          if (result.status === 'not_found') {
            this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
            return;
          }
          if (result.status === 'error') {
            this.replyError(frame.intentId, result.errorCode, result.message);
            return;
          }
          if (result.updated) {
            this.historyStore.recordMutation({
              lectureId: p.lectureId,
              source: 'polish',
              label: 'Polished notes',
              beforeBlocks: beforePolishBlocks,
              afterBlocks: this.store.getBlocks(p.lectureId),
            });
          }
          this.replyOk(frame.intentId, {
            ok: true,
            updated: result.updated,
            message: result.updated ? 'Notes polished.' : 'Notes are already clean.',
          });
          return;
        }
        case 'rebuild': {
          const rebuilt = await this.sessionController.rebuildLectureFromAudio(p.lectureId);
          if (rebuilt.ok) {
            this.replyOk(frame.intentId, { ok: true, message: rebuilt.message });
          } else {
            this.replyError(frame.intentId, rebuilt.errorCode ?? 'INTERNAL_ERROR', rebuilt.message);
          }
          return;
        }
      }
    } catch (err) {
      if (err instanceof CloudSyncError) {
        this.replyError(frame.intentId, err.hostErrorCode, err.userMessage);
        return;
      }
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not complete assistant request.';
      this.replyError(frame.intentId, 'NETWORK_ERROR', msg);
    }
  }

  // ─── Hosted Mode & Cloud Sync Helpers ──────────────────────────────────────

  private configureCloudClient(
    nextBaseUrl: string | null,
    injectedClient: CloudSyncClient | null,
  ): void {
    this.syncStatusUnsub?.();
    this.syncStatusUnsub = null;
    this.syncCoordinator?.dispose();
    this.syncCoordinator = null;

    this.cloudBaseUrl = injectedClient ? injectedClient.baseUrl : nextBaseUrl;
    this.cloudClient =
      injectedClient ??
      (this.cloudBaseUrl
        ? new CloudSyncClient({
            baseUrl: this.cloudBaseUrl,
            getAuthToken: () => {
              const provider =
                this.explicitCloudAuthTokenProvider ?? getCloudAuthTokenProvider();
              return provider ? provider() : null;
            },
            useCookieAuth: this.useCloudCookieAuth,
          })
        : null);

    this.hostedBridge = this.cloudClient
      ? new HostedSynthesisBridge({ client: this.cloudClient, clock: this.clock })
      : null;

    if (this.cloudClient) {
      this.syncCoordinator = new CloudSyncCoordinator({
        client: this.cloudClient,
        clock: this.clock,
        getUserScopeKey: () => this.activeCloudUserId ?? 'default',
        onAuthUnauthorized: () => {
          for (const listener of this.authUnauthorizedListeners) {
            listener();
          }
        },
        storeBridge: {
          applyRemoteSyncOps: (ops) =>
            this.store.applyRemoteSyncOps(ops, {
              activeRecordingLectureId:
                this.sessionController.getCaptureState() === 'RECORDING'
                  ? this.sessionController.getRecordingLectureId()
                  : null,
            }),
          applyRebalanceKeyMap: (lectureId, keyMap) =>
            this.store.applyRebalanceKeyMap(lectureId, keyMap),
          exportBootstrapSyncOps: () => this.store.exportBootstrapSyncOps(),
          onRemoteStateApplied: ({ changed, preferencesChanged }) => {
            if (this.disposed) return;
            if (changed) {
              this.emitNotebookReset();
              this.emitPlaybackReset();
            }
            if (preferencesChanged) {
              this.emitVaultReset();
            }
          },
        },
      });
      this.syncStatusUnsub = this.syncCoordinator.subscribe(() => {
        this.notifySyncStatusListeners();
      });
    }

    this.capabilities = {
      ...BROWSER_LIVE_CAPABILITIES,
      cloudSync: Boolean(this.hostedBridge),
    };
  }

  private notifySyncStatusListeners(): void {
    for (const listener of this.syncStatusListeners) {
      listener();
    }
  }

  private nextClientOpId(prefix: string): string {
    this.syncOpSeq += 1;
    return `${prefix}:${this.clock()}:${this.syncOpSeq}`.slice(0, 128);
  }

  private canEnqueueCloudSync(): boolean {
    return !this.disposed && this.cloudSyncActive && Boolean(this.syncCoordinator);
  }

  private enqueueCourseUpsert(course: Course): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    this.syncCoordinator.enqueueOp(
      {
        clientOpId: this.nextClientOpId('course_upsert'),
        entityId: course.id,
        opKind: 'upsert_course',
        actor: 'user',
        payload: {
          title: course.title,
          colorHex: course.colorHex,
          glossaryHint: course.glossaryHint,
        },
      },
      true,
    );
  }

  private enqueueCourseDelete(courseId: string, deletedLectureIds: readonly string[]): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    this.syncCoordinator.enqueueOp(
      {
        clientOpId: this.nextClientOpId('course_delete'),
        entityId: courseId,
        opKind: 'delete_course',
        actor: 'user',
        payload: {},
      },
      true,
    );
    for (const lecId of deletedLectureIds) {
      void this.syncCoordinator.tryDeleteLectureAudio(lecId);
    }
  }

  private enqueueNewLectureForSync(lectureId: string): void {
    const lecture = this.store.getLectures().find(({ id }) => id === lectureId);
    if (!lecture) return;
    const blocks = this.store.getBlocks(lectureId);
    this.enqueueLectureUpsert(lecture, blocks.length === 0);
    if (blocks.length > 0) {
      this.enqueueBlockDeltasForSync(
        lectureId,
        blocks.map((block) => ({ type: 'insert' as const, block, afterBlockId: null })),
        'user',
        true,
      );
    }
  }

  private enqueueLectureUpsert(lecture: Lecture, immediate = true): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    const starred = readStarredLectureIds().includes(lecture.id);
    const privacy = readPrivateNoteArrays(lecture.id);
    this.syncCoordinator.enqueueOp(
      {
        clientOpId: this.nextClientOpId('lecture_upsert'),
        lectureId: lecture.id,
        entityId: lecture.id,
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: {
          courseId: lecture.courseId,
          title: lecture.title,
          startedAt: lecture.startedAt,
          endedAt: lecture.endedAt,
          durationMs: lecture.durationMs,
          audioPath: lecture.audioPath,
          status: lecture.status,
          starred,
          privateNoteBlockIds: privacy.marked,
          publicNoteBlockIds: privacy.publicIds,
        },
      },
      immediate,
    );
  }

  private enqueueLectureDelete(lectureId: string): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    this.syncCoordinator.enqueueOp(
      {
        clientOpId: this.nextClientOpId('lecture_delete'),
        lectureId,
        entityId: lectureId,
        opKind: 'delete_lecture',
        actor: 'user',
        payload: {},
      },
      true,
    );
    void this.syncCoordinator.tryDeleteLectureAudio(lectureId);
  }

  private enqueuePreferencesUpdate(prefs: ReturnType<NotebookStore['getPreferences']>): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    this.syncCoordinator.enqueueOp(
      {
        clientOpId: this.nextClientOpId('prefs_update'),
        entityId: 'studio_preferences',
        opKind: 'update_preferences',
        actor: 'user',
        payload: { ...prefs },
      },
      true,
    );
  }

  private syncBlockSnapshotDiff(
    lectureId: string,
    before: readonly NoteBlock[],
    after: readonly NoteBlock[],
    actor: 'user' | 'ai_synthesis',
  ): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    const beforeMap = new Map(before.map((b) => [b.id, b]));
    const afterMap = new Map(after.map((b) => [b.id, b]));
    const deltas: BlockDelta[] = [];
    for (const prev of before) {
      if (!afterMap.has(prev.id)) {
        deltas.push({ type: 'retract', blockId: prev.id });
      }
    }
    for (const next of after) {
      const prev = beforeMap.get(next.id);
      if (!prev) {
        deltas.push({ type: 'insert', block: next, afterBlockId: null });
      } else if (
        prev.contentMd !== next.contentMd ||
        prev.type !== next.type ||
        prev.sortKey !== next.sortKey ||
        prev.status !== next.status
      ) {
        deltas.push({ type: 'update', block: next });
      }
    }
    this.enqueueBlockDeltasForSync(lectureId, deltas, actor);
  }

  private enqueueUserBlockEdit(lectureId: string, mutations: readonly BlockDelta[]): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    const ops: CloudSyncOpInput[] = [];
    for (const delta of mutations) {
      if (delta.type !== 'update') continue;
      const b = delta.block;
      ops.push({
        clientOpId: this.nextClientOpId('block_edit'),
        lectureId,
        entityId: b.id,
        opKind: 'user_edit_block',
        actor: 'user',
        baseRevision: this.syncCoordinator.getKnownBlockRevision(b.id),
        payload: {
          sortKey: b.sortKey,
          type: b.type,
          contentMd: b.contentMd,
          codeLang: b.codeLang,
          calloutKind: b.calloutKind,
          audioStartMs: b.audioStartMs,
          audioEndMs: b.audioEndMs,
          status: 'user_locked',
          updatedAt: b.updatedAt,
        },
      });
    }
    this.syncCoordinator.enqueueOps(ops);
  }

  private enqueueUserBlockDelete(lectureId: string, blockId: string): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator) return;
    this.syncCoordinator.enqueueOp({
      clientOpId: this.nextClientOpId('block_delete'),
      lectureId,
      entityId: blockId,
      opKind: 'delete_block',
      actor: 'user',
      baseRevision: this.syncCoordinator.getKnownBlockRevision(blockId),
      payload: {},
    });
  }

  private enqueueBlockDeltasForSync(
    lectureId: string,
    mutations: readonly BlockDelta[],
    actor: 'user' | 'ai_synthesis',
    immediate = false,
  ): void {
    if (!this.canEnqueueCloudSync() || !this.syncCoordinator || mutations.length === 0) return;
    const ops: CloudSyncOpInput[] = [];
    for (const delta of mutations) {
      switch (delta.type) {
        case 'insert': {
          const b = delta.block;
          ops.push({
            clientOpId: this.nextClientOpId('block_ins'),
            lectureId,
            entityId: b.id,
            opKind: 'insert_block',
            actor,
            baseRevision: 0,
            payload: {
              sortKey: b.sortKey,
              type: b.type,
              contentMd: b.contentMd,
              codeLang: b.codeLang,
              calloutKind: b.calloutKind,
              audioStartMs: b.audioStartMs,
              audioEndMs: b.audioEndMs,
              status: b.status,
              updatedAt: b.updatedAt,
            },
          });
          break;
        }
        case 'update': {
          const b = delta.block;
          ops.push({
            clientOpId: this.nextClientOpId('block_upd'),
            lectureId,
            entityId: b.id,
            opKind: actor === 'user' ? 'user_edit_block' : 'update_block',
            actor,
            baseRevision: this.syncCoordinator.getKnownBlockRevision(b.id),
            payload: {
              sortKey: b.sortKey,
              type: b.type,
              contentMd: b.contentMd,
              codeLang: b.codeLang,
              calloutKind: b.calloutKind,
              audioStartMs: b.audioStartMs,
              audioEndMs: b.audioEndMs,
              status: b.status,
              updatedAt: b.updatedAt,
            },
          });
          break;
        }
        case 'retract': {
          ops.push({
            clientOpId: this.nextClientOpId('block_ret'),
            lectureId,
            entityId: delta.blockId,
            opKind: actor === 'user' ? 'delete_block' : 'retract_block',
            actor,
            baseRevision: this.syncCoordinator.getKnownBlockRevision(delta.blockId),
            payload: {},
          });
          break;
        }
        case 'replace': {
          const r = delta.replacement;
          ops.push({
            clientOpId: this.nextClientOpId('block_rep'),
            lectureId,
            entityId: delta.retractedBlockId,
            opKind: 'replace_block',
            actor,
            baseRevision: this.syncCoordinator.getKnownBlockRevision(delta.retractedBlockId),
            payload: {
              replacement: {
                id: r.id,
                sortKey: r.sortKey,
                type: r.type,
                contentMd: r.contentMd,
                codeLang: r.codeLang,
                calloutKind: r.calloutKind,
                audioStartMs: r.audioStartMs,
                audioEndMs: r.audioEndMs,
                status: r.status,
              },
            },
          });
          break;
        }
      }
    }
    this.syncCoordinator.enqueueOps(ops, immediate);
  }

  private studioAiRunBase(scopeKind: StudioScopeKind, scopeId: string) {
    return {
      store: this.store,
      scopeKind,
      scopeId,
      aiClient: this.aiClient,
      hostedBridge: this.hostedBridge,
      isHostedActive: this.isHostedModeActive(),
      ensureSecretsHydrated: () => this.ensureSecretsHydrated(),
      onFallbackModel: (slot: 'fast' | 'deep', model: string | null) =>
        this.syncHostedFallbackModel(slot, model),
      clock: this.clock,
    };
  }

  private isHostedModeActive(): boolean {
    if (!this.hostedBridge) return false;
    const settings = this.store.getInternalSettings();
    const hasPersonalCredentials =
      settings.baseUrl.trim().length > 0 &&
      (settings.hasApiKey === true || settings.apiKey.trim().length > 0);
    return (
      resolveEffectiveServiceMode({
        cloudSyncAvailable: this.capabilities.cloudSync,
        hasPersonalCredentials,
        hasCloudAuth: this.hasCloudAuth(),
        storage: this.serviceModeStorage,
      }) === 'hosted'
    );
  }

  private syncHostedFallbackModel(slot: 'fast' | 'deep', model: string | null): void {
    if (!model || this.disposed) return;
    this.store.updateEndpoint(
      slot === 'fast' ? { liveModel: model } : { consolidatorModel: model },
    );
    this.emitVaultReset();
  }

  private classifyHostedOrPipelineError(err: unknown): ClassifiedPipelineError {
    if (err instanceof CloudSyncError) {
      switch (err.reason) {
        case 'AUTH_REQUIRED':
        case 'FORBIDDEN':
        case 'USER_SUSPENDED':
          return {
            kind: 'auth',
            retryable: false,
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: true,
            hostErrorCode: err.hostErrorCode,
          };
        case 'MODEL_NOT_ALLOWED':
        case 'NOT_FOUND':
          return {
            kind: 'not_found',
            retryable: false,
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: true,
            hostErrorCode: err.hostErrorCode,
          };
        case 'QUOTA_EXCEEDED':
          return {
            kind: 'quota_exhausted',
            retryable: false,
            retryAfterMs: err.retryAfterMs,
            userMessage: err.userMessage,
            openSettingsSuggested: true,
            hostErrorCode: err.hostErrorCode,
          };
        case 'RATE_LIMITED':
          return {
            kind: 'rate_limited',
            retryable: true,
            retryAfterMs: err.retryAfterMs,
            userMessage: err.userMessage,
            openSettingsSuggested: false,
            hostErrorCode: err.hostErrorCode,
          };
        case 'SERVICE_UNAVAILABLE':
          return {
            kind: 'server_overloaded',
            retryable: true,
            retryAfterMs: err.retryAfterMs,
            userMessage: err.userMessage,
            openSettingsSuggested: false,
            hostErrorCode: err.hostErrorCode,
          };
        case 'INVALID_AUDIO':
        case 'AUDIO_TOO_LARGE':
        case 'INVALID_INPUT':
        case 'INVALID_SERVER_ADDRESS':
          return {
            kind: 'bad_request',
            retryable: false,
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: false,
            hostErrorCode: err.hostErrorCode,
          };
        default:
          return {
            kind: 'network',
            retryable: true,
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: false,
            hostErrorCode: err.hostErrorCode,
          };
      }
    }
    return classifyPipelineError(err);
  }

  // ─── Playback & Frame Emitters ────────────────────────────────────────────

  private handlePlayerProgress(progress: ReturnType<PcAudioPlayerController['getState']>): void {
    const nextCold: PlaybackProjection = {
      lectureId: progress.lectureId,
      durationMs: progress.durationMs,
      isPlaying: progress.isPlaying,
      speed: progress.speed,
      available: Boolean(progress.lectureId || this.hasActiveLectureAudio()),
    };
    const coldChanged =
      nextCold.lectureId !== this.lastPlaybackCold.lectureId ||
      nextCold.durationMs !== this.lastPlaybackCold.durationMs ||
      nextCold.isPlaying !== this.lastPlaybackCold.isPlaying ||
      nextCold.speed !== this.lastPlaybackCold.speed ||
      nextCold.available !== this.lastPlaybackCold.available;
    this.lastPlaybackCold = nextCold;
    if (coldChanged) {
      this.emitPlaybackReset();
    }
    const tel: PlaybackTelemetryPayload = {
      lectureId: progress.lectureId,
      positionMs: progress.positionMs,
      durationMs: progress.durationMs,
      isPlaying: progress.isPlaying,
      speed: progress.speed,
    };
    this.emit({ frame: 'telemetry', kind: 'playback', payload: tel });
  }

  private resolveCaptureMode(): AudioCaptureMode {
    const active = this.captureSources.find((s) => s.id === this.activeSourceId);
    return active?.kind === 'meeting' ? 'meeting' : 'mic';
  }

  private hasActiveLectureAudio(): boolean {
    const activeId = this.store.getActiveLectureId();
    if (!activeId) return false;
    return Boolean(this.store.getLectures().find((l) => l.id === activeId)?.audioPath);
  }

  private buildCaptureProjection(pendingOverride?: number): CaptureProjection {
    const snap = this.sessionController.getCaptureSnapshot(pendingOverride);
    return {
      lectureId: snap.lectureId,
      captureState: snap.captureState,
      activeSourceId: this.activeSourceId,
      captureSources: this.captureSources.map((s) => ({ ...s })),
      pendingChunks: snap.pendingChunks,
      isSilenced: this.isSilenced,
      permissions: snap.permissions,
      lastAbnormalTermination: null,
    };
  }

  private emitAllResets(): void {
    this.emitVaultReset();
    this.emitCaptureReset();
    this.emitPlaybackReset();
    this.emitNotebookReset();
    this.emitCaptureTelemetry();
  }

  private emitNotebookReset(): void {
    this.generations.notebook += 1;
    this.emit({
      frame: 'state_patch',
      kind: 'reset',
      generation: this.generations.notebook,
      domain: 'notebook',
      revision: this.store.getRevision(),
      patch: this.store.getDocumentProjection(),
    });
  }

  private emitNotebookDelta(
    patch: Extract<StatePatch, { domain: 'notebook'; kind: 'delta' }>['patch'],
  ): void {
    this.emit({
      frame: 'state_patch',
      kind: 'delta',
      generation: this.generations.notebook,
      domain: 'notebook',
      ...(patch.revision !== undefined ? { revision: patch.revision } : {}),
      patch,
    });
  }

  private emitCaptureReset(): void {
    this.generations.capture += 1;
    this.emit({
      frame: 'state_patch',
      kind: 'reset',
      generation: this.generations.capture,
      domain: 'capture',
      patch: this.buildCaptureProjection(),
    });
  }

  private emitCapturePendingDelta(pendingOverride?: number): void {
    this.emit({
      frame: 'state_patch',
      kind: 'delta',
      generation: this.generations.capture,
      domain: 'capture',
      patch: { pendingChunks: pendingOverride ?? this.sessionController.getPendingChunks() },
    });
  }

  private emitPlaybackReset(): void {
    this.generations.playback += 1;
    const p = this.player.getState();
    const projection: PlaybackProjection = {
      lectureId: p.lectureId,
      durationMs: p.durationMs,
      isPlaying: p.isPlaying,
      speed: p.speed,
      available: Boolean(p.lectureId || this.hasActiveLectureAudio()),
    };
    this.lastPlaybackCold = projection;
    this.emit({
      frame: 'state_patch',
      kind: 'reset',
      generation: this.generations.playback,
      domain: 'playback',
      patch: projection,
    });
  }

  private emitVaultReset(): void {
    this.generations.vault += 1;
    this.emit({
      frame: 'state_patch',
      kind: 'reset',
      generation: this.generations.vault,
      domain: 'vault',
      patch: this.store.getVaultProjection(this.capabilities),
    });
  }

  private emitCaptureTelemetry(): void {
    const snap = this.sessionController.getCaptureSnapshot();
    const payload: CaptureTelemetryPayload = {
      lectureId: snap.lectureId,
      captureState: snap.captureState,
      elapsedMs: snap.elapsedMs,
      rmsDb: snap.rmsDb,
      pendingChunks: snap.pendingChunks,
      isSilenced: snap.isSilenced,
    };
    this.emit({ frame: 'telemetry', kind: 'capture', payload });
  }

  private replyOk(intentId: string, data?: unknown): void {
    const frame: IntentReply =
      data !== undefined
        ? { frame: 'intent_res', intentId, ok: true, data }
        : { frame: 'intent_res', intentId, ok: true };
    this.emit(frame);
  }

  private replyError(intentId: string, code: HostErrorCode, userMessage: string): void {
    this.emit({
      frame: 'intent_res',
      intentId,
      ok: false,
      error: { code, userMessage },
    });
  }

  private emit(frame: HostToWebFrame): void {
    if (this.disposed) return;
    for (const listener of this.listeners) {
      listener(frame);
    }
  }
}
