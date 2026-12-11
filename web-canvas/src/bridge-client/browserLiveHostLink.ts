import {
  resolveEffectiveServiceMode,
  resolveHostedCloudBaseUrl,
} from './aiServiceConfig';
import { subscribeToMeetingWorkspace, type MeetingWorkspaceMessage } from './meetWorkspace';
import type { FileSummaryProgress } from '../shared/fileSummary';
import {
  exportPcLectureMarkdown,
  type NoteCapturePreferences,
} from '../shared/noteFormatting';
import { validateImportedAudioFile } from './audioImportValidation';
import {
  type BlockDelta,
  type CaptureProjection,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type EndpointHealthResult,
  type HostCapabilities,
  type HostCaptureState,
  type HostDomain,
  type HostErrorCode,
  type HostLink,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type StatePatch,
} from './hostLink';
import { CloudSyncClient, CloudSyncError } from './pwa/cloudSyncClient';
import { HostedSynthesisBridge } from './pwa/hostedSynthesisBridge';
import type { ConsolidateStreamEvent } from './live-browser/pcAiClient';
import {
  applySanitizedOpsToBlocks,
  inferHeadingTitleCandidate,
  LiveNoteSynthesisEngine,
  mergeRebuildRollbackBlocks,
  PcAiClient,
  type PcAiClientLike,
  type SanitizedPcOp,
} from './live-browser/pcAiPipeline';
import {
  type AudioCaptureMode,
  type BrowserAudioSession,
  type BrowserAudioSessionFactory,
  coalesceQueuedWavChunks,
  createRealBrowserAudioSession,
  decodeSavedAudioToSpeechChunks,
  PcAudioPlayerController,
} from './live-browser/pcAudioEngine';
import { summarizeFileAsNotes } from './live-browser/pcFileSummary';
import {
  createDefaultPcSettings,
  deletePcAudioBlob,
  loadPcAudioBlob,
  PcStorageNotebookPersistence,
  savePcAudioBlob,
  type PcNotebookStore,
} from './live-browser/pcStorage';
import { runLiveLectureQaTurn, undoLiveLectureQaEdit } from './live-browser/pcTutorChat';
import {
  buildAiConfigFingerprint,
  classifyPipelineError,
  createCancelableSleeper,
  createSingleFlightDrain,
  handleQueuedChunkFailure,
  hasMutableLectureBlocks,
  isPass2ReadyForIdleSilence,
  PipelineRecoveryTracker,
  resolveMidDrainPass2MinDrafts,
  runIdleConsolidationTask,
  selectPostDrainPass2,
  type AiCircuitBreakerState,
  type CancelableSleeper,
  type ClassifiedPipelineError,
} from './live-browser/pipelineRetry';
import { NotebookStore } from './notebookStore';
import type { QaTurn, RefinementStatus } from './transport';
import {
  isPlainObject,
  type AppSettings,
  type NoteBlock,
  type PermissionStatus,
} from './types';

export const PINNED_MEET_EXTENSION_ID = 'cpdncineeejjkjfdemcaedklicmohkcl';
export const PINNED_MEET_EXTENSION_ORIGIN = `chrome-extension://${PINNED_MEET_EXTENSION_ID}`;

const ALLOWED_CAPTION_SOURCES: ReadonlySet<string> = new Set([
  'keyleaf-meet-extension',
  'voicenote-meet-extension',
]);

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;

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

function isMeaningfulTranscriptLine(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && !ELLIPSIS_ONLY_RE.test(trimmed);
}

const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

function isExactAllowedOverrideOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed.includes('*')) return null;
  if (trimmed.endsWith('/')) return null;
  if (trimmed.startsWith('chrome-extension://')) {
    return CHROME_EXTENSION_ORIGIN_RE.test(trimmed) ? trimmed : null;
  }
  try {
    const parsed = new URL(trimmed);
    const allowedScheme =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
    if (!allowedScheme) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (parsed.search || parsed.hash) return null;
    if (parsed.origin !== trimmed) return null;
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

interface QueuedAudioChunk {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  retries: number;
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
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class BrowserLiveHostLink implements HostLink {
  readonly store: NotebookStore;
  private readonly win: Window | undefined;
  private readonly clock: () => number;
  private readonly sleeper: CancelableSleeper;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly synthesis: LiveNoteSynthesisEngine;
  private readonly hostedBridge: HostedSynthesisBridge | null;
  private readonly capabilities: HostCapabilities;
  private readonly serviceModeStorage: Storage | null | undefined;
  private readonly hostedTranscriptsByLecture = new Map<string, string[]>();
  private readonly enableWebSpeechPreview: boolean;
  private readonly allowedMeetOrigins: ReadonlySet<string>;
  private readonly captureSources: CaptureSourceOption[];
  private readonly player: PcAudioPlayerController;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();
  private readonly generations: Record<HostDomain, number> = {
    notebook: 0,
    capture: 0,
    playback: 0,
    vault: 0,
  };

  private activeSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private captureState: HostCaptureState = 'IDLE';
  private activeSourceId: string;
  private elapsedMs = 0;
  private rmsDb = -60;
  private isSilenced = false;
  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };

  private lastPlaybackCold: PlaybackProjection = {
    lectureId: null,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
    available: false,
  };

  private chunkQueue: QueuedAudioChunk[] = [];
  private readonly drainRunner = createSingleFlightDrain();
  private consolidating = false;
  private consolidationKind: 'idle' | 'pass2' | 'master_review' | 'rebuild' = 'idle';
  private activeRebuildLectureId: string | null = null;
  private activeConsolidation: Promise<void> | null = null;
  private lastConsolidationAtMs = 0;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;
  private refinementResetTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly recovery = new PipelineRecoveryTracker(() => this.clock());

  private get drainingQueue(): boolean {
    return this.drainRunner.active;
  }
  private captureNoticeSeq = 0;
  private attachedMessageWindow: Window | null = null;
  private unsubscribeMeetingWorkspace?: () => void;
  private disposed = false;

  constructor(options: BrowserLiveHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.clock = options.clock ?? (() => Date.now());
    this.sleeper = createCancelableSleeper(options.sleep);
    this.allowedMeetOrigins = resolveAllowedMeetExtensionOrigins(
      options.meetExtensionOriginOverride,
    );

    if (options.store) {
      this.store = options.store;
    } else {
      const defaults = createDefaultPcSettings();
      this.store = new NotebookStore({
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
        clock: this.clock,
      });
    }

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

    this.audioSessionFactory = options.audioSessionFactory ?? createRealBrowserAudioSession;
    this.aiClient = options.aiClient ?? new PcAiClient();
    const synthesisAiClient: PcAiClientLike = {
      testConnection: (settings) => this.aiClient.testConnection(settings),
      completeAudioChunk: (settings, systemPrompt, userContext, wavBytes, onPartialVerbatim) =>
        this.aiClient.completeAudioChunk(
          settings,
          systemPrompt,
          userContext,
          wavBytes,
          onPartialVerbatim,
        ),
      consolidateDrafts: (settings, systemPrompt, draftsJson, modelOverride, onStreamEvent) =>
        this.aiClient.consolidateDrafts(
          settings,
          systemPrompt,
          draftsJson,
          modelOverride,
          (ev) => {
            onStreamEvent?.(ev);
            this.handleConsolidationStreamEvent(ev);
          },
        ),
      ...(this.aiClient.askLectureQuestion
        ? {
            askLectureQuestion: (settings, messages, onStreamEvent) =>
              this.aiClient.askLectureQuestion!(settings, messages, onStreamEvent),
          }
        : {}),
    };
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: synthesisAiClient });
    this.serviceModeStorage = options.serviceModeStorage;
    const resolvedCloudBaseUrl = options.cloudSyncClient
      ? options.cloudSyncClient.baseUrl
      : resolveHostedCloudBaseUrl(options.cloudBaseUrl);
    const cloudClient =
      options.cloudSyncClient ??
      (resolvedCloudBaseUrl
        ? new CloudSyncClient({
            baseUrl: resolvedCloudBaseUrl,
            getAuthToken: options.getCloudAuthToken,
            useCookieAuth: options.useCloudCookieAuth ?? false,
          })
        : null);
    this.hostedBridge = cloudClient
      ? new HostedSynthesisBridge({ client: cloudClient, clock: this.clock })
      : null;
    this.capabilities = {
      ...BROWSER_LIVE_CAPABILITIES,
      cloudSync: Boolean(this.hostedBridge),
    };
    this.enableWebSpeechPreview = Boolean(options.enableWebSpeechPreview);

    this.player = new PcAudioPlayerController((progress) => {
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
    });
  }

  start(): void {
    this.disposed = false;
    if (this.win && this.attachedMessageWindow !== this.win) {
      if (this.attachedMessageWindow) {
        this.unsubscribeMeetingWorkspace?.();
        this.attachedMessageWindow.removeEventListener('message', this.handleWindowMessage);
      }
      this.attachedMessageWindow = this.win;
      this.win.addEventListener('message', this.handleWindowMessage);
      this.unsubscribeMeetingWorkspace = subscribeToMeetingWorkspace(
        this.win, this.allowedMeetOrigins, this.handleWindowMessage, true,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sleeper.cancel();
    this.recovery.reset();
    this.unsubscribeMeetingWorkspace?.();
    this.unsubscribeMeetingWorkspace = undefined;
    if (this.attachedMessageWindow) {
      this.attachedMessageWindow.removeEventListener('message', this.handleWindowMessage);
      this.attachedMessageWindow = null;
    }
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    void this.activeSession?.stop().catch(() => {});
    this.activeSession = null;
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
    return this.synthesis.getMeetingCaptionHints(lectureId);
  }

  send(frame: IntentRequest): void {
    if (this.disposed) return;

    switch (frame.op) {
      // ─── Notebook Domain ────────────────────────────────────────────────
      case 'notebook.ready':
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
        this.emitNotebookReset();
        this.replyOk(frame.intentId, { courseId: saved.id });
        return;
      }

      case 'notebook.deleteCourse': {
        for (const lecId of this.store.deleteCourse(frame.payload.courseId)) {
          this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
          this.synthesis.clearLecture(lecId);
          this.hostedTranscriptsByLecture.delete(lecId);
          if (this.activeRebuildLectureId === lecId) {
            this.sleeper.wake();
          }
          if (this.recordingLectureId === lecId) {
            void this.stopRecordingSession(lecId, false, true);
          } else {
            void deletePcAudioBlob(lecId);
          }
        }
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.selectLecture':
        if (!this.store.selectLecture(frame.payload.lectureId)) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
          return;
        }
        this.emitNotebookReset();
        this.emitPlaybackReset();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.deleteLecture': {
        const lecId = frame.payload.lectureId;
        this.store.deleteLecture(lecId);
        this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
        this.synthesis.clearLecture(lecId);
        this.hostedTranscriptsByLecture.delete(lecId);
        if (this.activeRebuildLectureId === lecId) {
          this.sleeper.wake();
        }
        if (this.recordingLectureId === lecId) {
          void this.stopRecordingSession(lecId, false, true);
        } else {
          void deletePcAudioBlob(lecId);
        }
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.editBlock': {
        const mutations = this.store.applyUserEditBlock(frame.payload);
        if (mutations.length > 0) {
          this.emitNotebookDelta({
            lectureId: frame.payload.lectureId,
            revision: this.store.getRevision(),
            mutations,
          });
        }
        this.replyOk(frame.intentId, { revision: this.store.getRevision() });
        return;
      }

      case 'notebook.createBlock': {
        const mutations = this.store.applyUserCreateBlock(frame.payload);
        if (mutations.length > 0) {
          this.emitNotebookDelta({
            lectureId: frame.payload.lectureId,
            revision: this.store.getRevision(),
            mutations,
          });
        }
        this.replyOk(frame.intentId, { revision: this.store.getRevision() });
        return;
      }

      case 'notebook.deleteBlock': {
        const mutations = this.store.applyUserDeleteBlock(
          frame.payload.lectureId,
          frame.payload.blockId,
        );
        if (mutations.length > 0) {
          this.emitNotebookDelta({
            lectureId: frame.payload.lectureId,
            revision: this.store.getRevision(),
            mutations,
          });
        }
        this.replyOk(frame.intentId, { revision: this.store.getRevision() });
        return;
      }

      case 'notebook.search': {
        const hits = this.store.search(frame.payload.query);
        this.emitNotebookDelta({ searchQuery: frame.payload.query, searchHits: hits });
        this.replyOk(frame.intentId, { query: frame.payload.query, hits });
        return;
      }

      case 'notebook.exportMarkdown': {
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
        return;
      }

      case 'notebook.saveAnchor':
        this.replyOk(frame.intentId);
        return;

      case 'notebook.runAssistant':
        void this.handleRunAssistant(frame);
        return;

      // ─── Capture Domain ─────────────────────────────────────────────────
      case 'capture.start':
        void this.handleStartCapture(frame);
        return;

      case 'capture.pause':
        this.handlePauseCapture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;

      case 'capture.resume':
        void this.handleResumeCapture(frame.payload.lectureId).finally(() => {
          this.replyOk(frame.intentId);
        });
        return;

      case 'capture.stop': {
        let replied = false;
        const replyOnce = () => {
          if (replied) return;
          replied = true;
          this.replyOk(frame.intentId);
        };
        void this.stopRecordingSession(frame.payload.lectureId, true, false, replyOnce).finally(
          replyOnce,
        );
        return;
      }

      case 'capture.selectSource': {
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
        return;
      }

      case 'capture.requestPermissions':
        this.permissions = {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        };
        this.emitCaptureReset();
        this.replyOk(frame.intentId);
        return;

      // ─── Playback Domain ────────────────────────────────────────────────
      case 'playback.seek': {
        const lec = this.store.getLectures().find((l) => l.id === frame.payload.lectureId);
        void this.player
          .seek(frame.payload.lectureId, frame.payload.positionMs, lec?.durationMs ?? 60_000)
          .finally(() => this.replyOk(frame.intentId));
        return;
      }

      case 'playback.togglePlayPause': {
        const activeId = this.store.getActiveLectureId();
        const targetId =
          frame.payload.lectureId === undefined ? activeId : frame.payload.lectureId;
        const lec = this.store.getLectures().find((l) => l.id === (targetId || activeId));
        void this.player
          .togglePlayPause(targetId ?? null, activeId, lec?.durationMs ?? 60_000)
          .finally(() => this.replyOk(frame.intentId));
        return;
      }

      case 'playback.setSpeed':
        this.player.setSpeed(frame.payload.speed);
        this.replyOk(frame.intentId);
        return;

      // ─── Vault Domain ───────────────────────────────────────────────────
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
        const nextPrefs = this.store.updatePreferences(frame.payload);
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
        this.store.updateEndpoint(frame.payload.config, frame.payload.writeOnlySecrets);
        this.resetPipelineRecoveryState(true);
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;

      case 'vault.testEndpoint': {
        const candidate = this.store.resolveSettingsForTest(frame.payload);
        if (this.isHostedModeActive() && this.hostedBridge) {
          void this.hostedBridge
            .testConnection(candidate)
            .then((health) => {
              this.replyOk(frame.intentId, health);
            })
            .catch(() => {
              this.replyOk(frame.intentId, {
                ok: false,
                latencyMs: 0,
                model: candidate.liveModel,
                error: 'Could not reach server. Check the address or Wi-Fi.',
              } satisfies EndpointHealthResult);
            });
          return;
        }
        void this.aiClient
          .testConnection(candidate)
          .then((payload) => {
            const health: EndpointHealthResult = {
              ok: payload.ok,
              latencyMs: payload.latencyMs,
              model: payload.model,
              error: payload.error,
            };
            this.replyOk(frame.intentId, health);
          })
          .catch(() => {
            this.replyOk(frame.intentId, {
              ok: false,
              latencyMs: 0,
              model: candidate.liveModel,
              error: 'Could not reach server. Check the address or Wi-Fi.',
            } satisfies EndpointHealthResult);
          });
        return;
      }

      case 'vault.reset':
        this.store.resetVault();
        this.resetPipelineRecoveryState(false);
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;
    }
  }

  // ─── Exact-Origin Google Meet Caption Relay (ADR-002) ──────────────────────

  private readonly handleWindowMessage = (event: MeetingWorkspaceMessage): void => {
    if (this.disposed) return;
    const parsed = parseMeetCaptionMessage(event, this.allowedMeetOrigins, this.clock);
    if (!parsed) return;

    const targetLectureId = this.recordingLectureId ?? this.store.getActiveLectureId();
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
    if (this.captureState === 'RECORDING' && this.recordingLectureId) {
      this.synthesis.addMeetingCaptionHint(this.recordingLectureId, {
        speaker: parsed.speaker,
        text: parsed.text,
        lineId: parsed.lineId,
      });
    }
  };

  // ─── Assistant Workflows (notebook.runAssistant) ───────────────────────────

  private async handleRunAssistant(
    frame: Extract<IntentRequest, { op: 'notebook.runAssistant' }>,
  ): Promise<void> {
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
            const recentTranscripts = this.getRecentTranscriptsForLecture(p.lectureId);
            const askRes = await this.hostedBridge.askQuestion({
              lectureId: p.lectureId,
              question: p.question,
              settings: this.store.getInternalSettings(),
              preferences: this.store.getPreferences(),
              courseGlossary: course?.glossaryHint ?? '',
              recentTranscripts,
              existingBlocks,
              nextRevision: this.store.getRevision() + 1,
            });
            this.syncHostedFallbackModel('deep', askRes.fallbackModelUsed);

            const now = this.clock();
            let appliedCount = 0;
            let actionId: string | null = null;
            if (askRes.deltas.length > 0) {
              const snapshot = existingBlocks.map((b) => ({ ...b }));
              appliedCount = this.commitHostedBlockDeltas(p.lectureId, askRes.deltas);
              if (appliedCount > 0) {
                actionId = `qa_edit_${now}_${Math.random().toString(36).slice(2, 6)}`;
                this.qaUndoSnapshots.set(actionId, snapshot);
              }
            }

            const prevTurns = this.store.getQaTurns(p.lectureId);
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
                askRes.answerMd ||
                (appliedCount > 0 ? 'Updated your lecture notes.' : 'No additional answer returned.'),
              createdAt: now + 1,
              citations: askRes.citations,
              ...(actionId
                ? {
                    appliedEdit: {
                      actionId,
                      summary: `Updated ${appliedCount} note ${appliedCount === 1 ? 'section' : 'sections'}`,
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

          let mutated = false;
          const turns = await runLiveLectureQaTurn({
            store: this.store as unknown as PcNotebookStore,
            aiClient: this.aiClient,
            lectureId: p.lectureId,
            question: p.question,
            recentTranscripts: this.synthesis
              .getRecentTranscripts(p.lectureId)
              .filter(isMeaningfulTranscriptLine),
            undoSnapshots: this.qaUndoSnapshots,
            onBlocksMutated: () => {
              mutated = true;
            },
          });
          if (mutated) {
            this.emitNotebookReset();
          } else {
            this.emitNotebookDelta({ qaTurns: turns });
          }
          this.replyOk(frame.intentId, { qaTurns: turns });
          return;
        }
        case 'undoQa': {
          const undone = undoLiveLectureQaEdit({
            store: this.store as unknown as PcNotebookStore,
            undoSnapshots: this.qaUndoSnapshots,
            lectureId: p.lectureId,
            actionId: p.actionId,
            onBlocksMutated: () => this.emitNotebookReset(),
          });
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
          try {
            const result = await this.polishLecture(p.lectureId);
            if (result.status === 'busy') {
              this.replyError(frame.intentId, 'CONFLICT', 'Could not polish notes right now.');
              return;
            }
            if (result.status === 'not_found') {
              this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
              return;
            }
            this.replyOk(frame.intentId, {
              ok: true,
              updated: result.updated,
              message: result.updated ? 'Notes polished.' : 'Notes are already clean.',
            });
          } catch (err) {
            const classified = this.classifyHostedOrPipelineError(err);
            this.replyError(
              frame.intentId,
              classified.hostErrorCode,
              classified.userMessage || 'Could not polish notes right now.',
            );
          }
          return;
        }
        case 'rebuild': {
          const rebuilt = await this.rebuildLectureFromAudio(p.lectureId);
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

  // ─── Capture Lifecycle ─────────────────────────────────────────────────────

  private resolveCaptureMode(): AudioCaptureMode {
    const active = this.captureSources.find((s) => s.id === this.activeSourceId);
    return active?.kind === 'meeting' ? 'meeting' : 'mic';
  }

  private async handleStartCapture(
    frame: Extract<IntentRequest, { op: 'capture.start' }>,
  ): Promise<void> {
    if (frame.payload.sourceId) {
      if (!this.captureSources.some((s) => s.id === frame.payload.sourceId)) {
        this.replyError(
          frame.intentId,
          'VALIDATION_ERROR',
          'Selected audio source is not available.',
        );
        return;
      }
      this.activeSourceId = frame.payload.sourceId;
    }

    const isRebuilding = (): boolean => this.consolidationKind === 'rebuild';
    if (isRebuilding()) {
      this.replyError(
        frame.intentId,
        'CONFLICT',
        'Cannot start recording while rebuilding notes.',
      );
      return;
    }

    if (this.recordingLectureId) {
      await this.stopRecordingSession(this.recordingLectureId, false);
      if (isRebuilding()) {
        this.replyError(
          frame.intentId,
          'CONFLICT',
          'Cannot start recording while rebuilding notes.',
        );
        return;
      }
    }
    this.player.reset();
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;
    this.resetPipelineRecoveryState(true);

    const lecture = this.store.createLecture(frame.payload.courseId, frame.payload.title);
    this.recordingLectureId = lecture.id;
    this.captureState = 'RECORDING';
    this.elapsedMs = 0;
    this.rmsDb = -54;
    this.isSilenced = false;

    this.emitNotebookReset();
    this.emitCaptureReset();
    this.emitCaptureTelemetry();

    let replied = false;
    const replyStartOk = () => {
      if (replied) return;
      replied = true;
      this.replyOk(frame.intentId, { lectureId: lecture.id });
    };
    const replyStartError = (code: HostErrorCode, message: string) => {
      if (replied) return;
      replied = true;
      this.replyError(frame.intentId, code, message);
    };

    let rolledBack = false;
    let sessionRef: BrowserAudioSession | null = null;
    const rollbackFailedStart = (markPermissionDenied: boolean) => {
      if (rolledBack) return;
      rolledBack = true;
      if (markPermissionDenied) {
        this.permissions = { ...this.permissions, microphoneGranted: false };
      }
      const ownsActiveCapture =
        (sessionRef !== null && this.activeSession === sessionRef) ||
        this.recordingLectureId === lecture.id;
      if (ownsActiveCapture) {
        this.activeSession = null;
        this.recordingLectureId = null;
        this.captureState = 'IDLE';
        this.elapsedMs = 0;
        this.rmsDb = -60;
        this.isSilenced = false;
      }
      if (this.store.getLectures().some((l) => l.id === lecture.id)) {
        this.store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: this.clock() });
      }
      if (!this.disposed) {
        this.emitCaptureReset();
        this.emitCaptureTelemetry();
        this.emitNotebookReset();
      }
    };

    const initialPrefs = this.store.getPreferences();
    const session = this.audioSessionFactory({
      captureMode: this.resolveCaptureMode(),
      capturePace: initialPrefs.capturePace,
      micSensitivity: initialPrefs.micSensitivity,
      enableDenoise: initialPrefs.noiseSuppression,
      getMicSensitivity: () => this.store.getPreferences().micSensitivity,
      isDenoiseEnabled: () => this.store.getPreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview,
      onLevel: (rmsDb, elapsedMs) => {
        if (this.recordingLectureId !== lecture.id) return;
        this.rmsDb = rmsDb;
        this.elapsedMs = elapsedMs;
        this.emitCaptureTelemetry();
      },
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        if (this.disposed || !this.store.getLectures().some((l) => l.id === lecture.id)) {
          return;
        }
        this.chunkQueue.push({ lectureId: lecture.id, wavBytes, startMs, endMs, retries: 0 });
        this.emitCapturePendingDelta();
        this.emitCaptureTelemetry();
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        if (
          this.disposed ||
          this.recordingLectureId !== lecture.id ||
          !isPass2ReadyForIdleSilence(silenceMs, this.lastConsolidationAtMs, this.clock()) ||
          !this.store.getLectures().some((l) => l.id === lecture.id)
        ) {
          return;
        }
        if (this.drainingQueue || this.consolidating) {
          this.pendingIdleConsolidationLectureId = lecture.id;
        } else {
          void this.tryIdleConsolidation(lecture.id, 3);
        }
      },
      onInterimSpeech: (interimText) => {
        if (this.recordingLectureId !== lecture.id || this.captureState !== 'RECORDING') {
          return;
        }
        if (this.clock() < this.sseCaptionLockUntilMs) return;
        const cleaned = interimText.replace(/\s+/g, ' ').trim();
        if (!cleaned) return;
        this.emit({
          frame: 'telemetry',
          kind: 'caption',
          payload: {
            lectureId: lecture.id,
            text: cleaned,
            timestampMs: this.elapsedMs,
            source: 'live_audio',
          },
        });
      },
      onMicError: (msg) => {
        rollbackFailedStart(true);
        replyStartError('PERMISSION_DENIED', msg);
      },
    });
    sessionRef = session;

    this.activeSession = session;
    try {
      await session.start();
      if (
        this.disposed ||
        this.activeSession !== session ||
        this.recordingLectureId !== lecture.id
      ) {
        void session.stop().catch(() => {});
        replyStartError('CONFLICT', 'Recording session was cancelled before capture started.');
        return;
      }
      this.permissions = { ...this.permissions, microphoneGranted: true };
      replyStartOk();
    } catch {
      rollbackFailedStart(false);
      replyStartError('PERMISSION_DENIED', 'Allow microphone access to start recording.');
    }
  }

  private handlePauseCapture(lectureId: string): void {
    if (this.recordingLectureId !== lectureId) return;
    this.activeSession?.pause();
    this.store.updateLecture(lectureId, { status: 'PAUSED', durationMs: this.elapsedMs });
    this.captureState = 'PAUSED';
    this.rmsDb = -60;
    this.emitCaptureReset();
    this.emitCaptureTelemetry();
    this.emitNotebookReset();
  }

  private async handleResumeCapture(lectureId: string): Promise<void> {
    if (this.recordingLectureId !== lectureId || !this.activeSession) return;
    await this.activeSession.resume();
    this.store.updateLecture(lectureId, { status: 'RECORDING' });
    this.captureState = 'RECORDING';
    this.isSilenced = false;
    this.emitCaptureReset();
    this.emitCaptureTelemetry();
    this.emitNotebookReset();
  }

  private async stopRecordingSession(
    lectureId: string,
    consolidateAtEnd: boolean,
    discardAudio = false,
    onCaptureStopped?: () => void,
  ): Promise<void> {
    const elapsed = this.elapsedMs;
    const session = this.activeSession;
    const wasOwningLecture = this.recordingLectureId === lectureId;
    if (!wasOwningLecture && !discardAudio) {
      onCaptureStopped?.();
      return;
    }
    const keepLocalAudio = this.store.getPreferences().saveLocalAudioBackup;
    if (wasOwningLecture) {
      this.activeSession = null;
      this.recordingLectureId = null;
      this.captureState = 'IDLE';
      this.elapsedMs = 0;
      this.rmsDb = -60;
      this.isSilenced = false;
      if (!this.disposed) {
        this.emitCaptureReset();
        this.emitCaptureTelemetry();
      }
    }
    if (this.pendingIdleConsolidationLectureId === lectureId) {
      this.pendingIdleConsolidationLectureId = null;
    }

    const blob = session && wasOwningLecture ? await session.stop().catch(() => null) : null;
    const lectureStillExists = this.store.getLectures().some((l) => l.id === lectureId);
    if (discardAudio || !keepLocalAudio || this.disposed || !lectureStillExists) {
      await deletePcAudioBlob(lectureId);
    } else if (blob && blob.size > 0) {
      await savePcAudioBlob(lectureId, blob);
    }

    if (!discardAudio && lectureStillExists) {
      this.store.updateLecture(lectureId, {
        status: 'COMPLETED',
        endedAt: this.clock(),
        durationMs: Math.max(elapsed, 1000),
      });
    }
    if (!this.disposed && !discardAudio) {
      this.emitCaptureReset();
      this.emitCaptureTelemetry();
      this.emitNotebookReset();
    }
    onCaptureStopped?.();

    if (consolidateAtEnd && !discardAudio && lectureStillExists) {
      if (this.drainingQueue || this.chunkQueue.length > 0) {
        this.setRefinementStatus({
          lectureId,
          phase: 'finishing_audio',
          label: 'Finishing last audio...',
          progress: 0.2,
        });
      }
      await this.drainChunkQueue();
      while (this.activeConsolidation) {
        await this.activeConsolidation;
      }
      if (
        this.disposed ||
        this.consolidating ||
        this.drainingQueue ||
        this.recordingLectureId !== null ||
        !this.store.getLectures().some((l) => l.id === lectureId)
      ) {
        if (
          !this.disposed &&
          this.store.getRefinement().lectureId === lectureId &&
          this.store.getRefinement().phase === 'finishing_audio'
        ) {
          this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        }
        return;
      }
      if (this.getOpenCircuitBreaker(this.store.getInternalSettings())) {
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        return;
      }
      const prefs = this.store.getPreferences();
      if (prefs.finalReviewDepth !== 'off') {
        await this.runMasterReviewPass(lectureId, prefs);
      } else {
        await this.tryIdleConsolidation(lectureId, 1, 0);
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }
    }
  }

  // ─── Live Synthesis, Consolidation & Polish ────────────────────────────────

  private async polishLecture(
    lectureId: string,
  ): Promise<{ status: 'busy' } | { status: 'not_found' } | { status: 'done'; updated: boolean }> {
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId ||
      this.consolidationKind === 'rebuild' ||
      this.consolidationKind === 'master_review' ||
      (this.consolidating && !this.activeConsolidation)
    ) {
      return { status: 'busy' };
    }
    while (this.activeConsolidation && this.consolidationKind === 'pass2') {
      await this.activeConsolidation;
    }
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId ||
      this.consolidating
    ) {
      return { status: 'busy' };
    }
    if (!this.store.getLectures().some((l) => l.id === lectureId)) {
      return { status: 'not_found' };
    }
    const updated = await this.runMasterReviewPass(lectureId, this.store.getPreferences(), true);
    return { status: 'done', updated };
  }

  private async runMasterReviewPass(
    lectureId: string,
    prefs: NoteCapturePreferences,
    rethrowOnError = false,
  ): Promise<boolean> {
    if (this.disposed || this.consolidating) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    if (!hasMutableLectureBlocks(this.store.getBlocks(lectureId))) {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      return false;
    }

    this.consolidating = true;
    this.consolidationKind = 'master_review';
    let resolveConsolidation!: () => void;
    this.activeConsolidation = new Promise<void>((resolve) => {
      resolveConsolidation = resolve;
    });
    this.emitCapturePendingDelta(Math.max(1, this.chunkQueue.length));
    this.setRefinementStatus({
      lectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 0.15,
    });

    try {
      let updatedCount = 0;
      if (this.isHostedModeActive() && this.hostedBridge) {
        const recentTranscripts = this.getRecentTranscriptsForLecture(lectureId);
        const polishRes = await this.hostedBridge.polishLecture({
          lectureId,
          settings: this.store.getInternalSettings(),
          preferences: prefs,
          courseGlossary: course?.glossaryHint ?? '',
          fullTranscript: recentTranscripts.length > 0 ? recentTranscripts.join('\n') : undefined,
          existingBlocks: this.store.getBlocks(lectureId),
          nextRevision: this.store.getRevision() + 1,
        });
        this.syncHostedFallbackModel('deep', polishRes.fallbackModelUsed);
        if (!this.disposed && this.store.getLectures().some((l) => l.id === lectureId)) {
          updatedCount = this.commitHostedBlockDeltas(lectureId, polishRes.deltas);
        }
      } else {
        updatedCount = await this.synthesis.runMasterReview({
          lectureId,
          lectureTitle: lecture.title,
          glossaryHint: course?.glossaryHint ?? '',
          settings: this.store.getInternalSettings(),
          preferences: prefs,
          getCurrentBlocks: () => this.store.getBlocks(lectureId),
          commitOps: (ops) => {
            this.commitSanitizedOps(lectureId, ops);
          },
          isCancelled: () =>
            this.disposed || !this.store.getLectures().some((l) => l.id === lectureId),
          onProgress: (progressPercent) => {
            if (!this.disposed) {
              const ratio = Math.min(1, Math.max(0, progressPercent / 100));
              const nextProgress = Math.max(this.store.getRefinement().progress, ratio);
              this.setRefinementStatus({
                lectureId,
                phase: 'deep_review',
                label: 'Reviewing full session...',
                progress: nextProgress,
              });
            }
          },
        });
      }
      this.setRefinementStatus({
        lectureId,
        phase: 'completed',
        label: 'Full session reviewed',
        progress: 1,
      });
      return updatedCount > 0;
    } catch (err) {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      if (rethrowOnError) {
        throw err;
      }
      return false;
    } finally {
      this.consolidating = false;
      this.consolidationKind = 'idle';
      this.activeConsolidation = null;
      resolveConsolidation();
      this.emitCapturePendingDelta();
    }
  }

  createBlankLecture(courseId: string, title?: string): string | null {
    if (this.disposed || !courseId.trim()) return null;
    if (!this.store.getCourses().some((c) => c.id === courseId)) return null;
    const lecture = this.store.createLecture(courseId, title?.trim() || 'Untitled Note');
    this.store.updateLecture(lecture.id, {
      status: 'COMPLETED',
      endedAt: lecture.startedAt,
      durationMs: 0,
      audioPath: '',
    });
    this.store.applyUserCreateBlock({
      lectureId: lecture.id,
      type: 'paragraph',
      contentMd: '',
    });
    this.emitNotebookReset();
    return lecture.id;
  }

  async importAudioFile(courseId: string, file: File): Promise<string | null> {
    if (this.disposed || !courseId.trim()) return null;
    if (!this.store.getCourses().some((c) => c.id === courseId)) return null;

    const validated = validateImportedAudioFile(file);
    if (!validated.ok) return null;

    let durationMs = 0;

    if (typeof window !== 'undefined') {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtxCtor) {
        const ctx = new AudioCtxCtor();
        try {
          const buf = await file.arrayBuffer();
          if (this.disposed) return null;
          const decoded = await ctx.decodeAudioData(buf);
          if (this.disposed) return null;
          if (Number.isFinite(decoded.duration) && decoded.duration > 0) {
            durationMs = Math.round(decoded.duration * 1000);
          }
        } catch {
          return null;
        } finally {
          await ctx.close().catch(() => undefined);
        }
      }
    }

    if (this.disposed || !this.store.getCourses().some((c) => c.id === courseId)) {
      return null;
    }

    const lecture = this.store.createLecture(courseId, validated.title);
    try {
      await savePcAudioBlob(lecture.id, file);
      if (this.disposed) {
        this.store.deleteLecture(lecture.id);
        await deletePcAudioBlob(lecture.id).catch(() => undefined);
        return null;
      }
      this.store.updateLecture(lecture.id, {
        status: 'COMPLETED',
        endedAt: this.clock(),
        durationMs,
        audioPath: validated.filename,
      });
    } catch {
      this.store.deleteLecture(lecture.id);
      await deletePcAudioBlob(lecture.id).catch(() => undefined);
      return null;
    }

    this.emitNotebookReset();

    const settings = this.store.getInternalSettings();
    const canAutoRebuild = this.isHostedModeActive()
      ? true
      : settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0;
    if (canAutoRebuild) {
      void this.rebuildLectureFromAudio(lecture.id)
        .then((res) => {
          if (res.ok || this.disposed) return;
          if (
            res.errorCode === 'NOT_FOUND' &&
            !this.store.getLectures().some((l) => l.id === lecture.id)
          ) {
            return;
          }
          this.captureNoticeSeq += 1;
          this.replyError(
            `capture_notice_${this.captureNoticeSeq}`,
            res.errorCode ?? 'NETWORK_ERROR',
            res.message,
          );
        })
        .catch(() => {});
    }
    return lecture.id;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return loadPcAudioBlob(lectureId);
  }

  private async rebuildLectureFromAudio(
    lectureId: string,
  ): Promise<{ ok: boolean; message: string; errorCode?: HostErrorCode }> {
    if (this.consolidating || this.drainingQueue || this.recordingLectureId || this.disposed) {
      return {
        ok: false,
        message: 'Cannot rebuild while capture or review is running.',
        errorCode: 'CONFLICT',
      };
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) {
      return { ok: false, message: 'Session could not be found.', errorCode: 'NOT_FOUND' };
    }

    this.consolidating = true;
    this.consolidationKind = 'rebuild';
    this.activeRebuildLectureId = lectureId;
    let resolveConsolidation!: () => void;
    this.activeConsolidation = new Promise<void>((resolve) => {
      resolveConsolidation = resolve;
    });
    try {
      const blob = await loadPcAudioBlob(lectureId);
      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
        };
      }
      if (!this.store.getLectures().some((l) => l.id === lectureId)) {
        return { ok: false, message: 'Session could not be found.', errorCode: 'NOT_FOUND' };
      }
      if (!blob || blob.size === 0) {
        return {
          ok: false,
          message: 'No saved audio found for this lecture.',
          errorCode: 'NOT_FOUND',
        };
      }

      const decoded = await decodeSavedAudioToSpeechChunks(blob);
      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
        };
      }
      if (!this.store.getLectures().some((l) => l.id === lectureId)) {
        return { ok: false, message: 'Session could not be found.', errorCode: 'NOT_FOUND' };
      }
      if (!decoded.ok) {
        return {
          ok: false,
          message:
            decoded.reason === 'too_short'
              ? 'Recorded audio is too short to rebuild notes.'
              : 'No clear speech detected in the saved recording.',
          errorCode: 'VALIDATION_ERROR',
        };
      }

      const previousBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
      const lockedBlocks = previousBlocks.filter((b) => b.status === 'user_locked');
      this.store.setBlocks(lectureId, lockedBlocks);
      this.emitNotebookReset();

      let committedOps = 0;
      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      if (this.isHostedModeActive() && this.hostedBridge) {
        const transcripts: string[] = [];
        let fatalError: unknown = null;
        let lastError: unknown = null;
        let failedChunks = 0;
        const totalChunks = decoded.chunks.length;

        for (let i = 0; i < totalChunks; i += 1) {
          if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) {
            break;
          }
          const chunk = decoded.chunks[i]!;
          this.emitCapturePendingDelta(totalChunks - i);
          try {
            const res = await this.hostedBridge.synthesizeAudioChunk({
              lectureId,
              wavBytes: chunk.wavBytes,
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              settings: this.store.getInternalSettings(),
              preferences: this.store.getPreferences(),
              courseGlossary: course?.glossaryHint ?? '',
              transcriptHint: transcripts.slice(-3).join(' ') || undefined,
              existingBlocks: this.store.getBlocks(lectureId),
              nextRevision: this.store.getRevision() + 1,
            });
            this.syncHostedFallbackModel('fast', res.fallbackModelUsed);
            if (res.verbatimTranscript && isMeaningfulTranscriptLine(res.verbatimTranscript)) {
              transcripts.push(res.verbatimTranscript.trim());
              this.recordHostedTranscript(lectureId, res.verbatimTranscript.trim());
            }
            if (res.deltas.length > 0) {
              committedOps += this.commitHostedBlockDeltas(lectureId, res.deltas);
            }
          } catch (err) {
            lastError = err;
            failedChunks += 1;
            const classified = this.classifyHostedOrPipelineError(err);
            if (!classified.retryable) {
              fatalError = err;
              break;
            }
          }
        }
        this.emitCapturePendingDelta(0);

        if (this.disposed) {
          return {
            ok: false,
            message: 'Could not rebuild notes right now.',
            errorCode: 'INTERNAL_ERROR',
          };
        }
        if (!this.store.getLectures().some((l) => l.id === lectureId)) {
          return { ok: false, message: 'Session could not be found.', errorCode: 'NOT_FOUND' };
        }
        if (fatalError || failedChunks > 0 || (committedOps === 0 && lastError)) {
          const classified = this.classifyHostedOrPipelineError(fatalError ?? lastError);
          if (committedOps === 0) {
            const merged = mergeRebuildRollbackBlocks(
              previousBlocks,
              this.store.getBlocks(lectureId),
            );
            this.store.setBlocks(lectureId, merged);
            this.emitNotebookReset();
          }
          return {
            ok: false,
            message: classified.userMessage || 'Could not rebuild notes right now.',
            errorCode: classified.hostErrorCode,
          };
        }

        const prefs = this.store.getPreferences();
        if (prefs.finalReviewDepth !== 'off' && committedOps > 0) {
          try {
            const rebuildRes = await this.hostedBridge.rebuildLecture({
              lectureId,
              settings: this.store.getInternalSettings(),
              preferences: prefs,
              courseGlossary: course?.glossaryHint ?? '',
              fullTranscript: transcripts.join('\n') || undefined,
              existingBlocks: this.store.getBlocks(lectureId),
              nextRevision: this.store.getRevision() + 1,
            });
            this.syncHostedFallbackModel('deep', rebuildRes.fallbackModelUsed);
            if (rebuildRes.deltas.length > 0) {
              this.commitHostedBlockDeltas(lectureId, rebuildRes.deltas);
            }
          } catch {
            // Best-effort final polish after chunks already succeeded
          }
        }
        return { ok: true, message: 'Notes rebuilt from audio.' };
      }

      const summary = await this.synthesis.rebuildFromSpeechChunks({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        getSettings: () => this.store.getInternalSettings(),
        preferences: this.store.getPreferences(),
        speechChunks: decoded.chunks,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => {
          committedOps += this.commitSanitizedOps(lectureId, ops);
        },
        onPendingChunksChange: (pendingChunks) => {
          this.emitCapturePendingDelta(pendingChunks);
        },
        sleep: (ms) => this.sleeper.sleep(ms),
        isCancelled: () =>
          this.disposed || !this.store.getLectures().some((l) => l.id === lectureId),
      });

      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
        };
      }

      const lectureStillExists = this.store.getLectures().some((l) => l.id === lectureId);
      if (!lectureStillExists) {
        return { ok: false, message: 'Session could not be found.', errorCode: 'NOT_FOUND' };
      }

      if (
        summary.fatalError ||
        summary.failedChunks > 0 ||
        (committedOps === 0 && summary.lastError)
      ) {
        const classified = classifyPipelineError(summary.fatalError ?? summary.lastError);
        if (committedOps === 0) {
          const merged = mergeRebuildRollbackBlocks(
            previousBlocks,
            this.store.getBlocks(lectureId),
          );
          this.store.setBlocks(lectureId, merged);
          this.emitNotebookReset();
        }
        return {
          ok: false,
          message: classified.userMessage || 'Could not rebuild notes right now.',
          errorCode: classified.hostErrorCode,
        };
      }

      return { ok: true, message: 'Notes rebuilt from audio.' };
    } finally {
      this.consolidating = false;
      this.consolidationKind = 'idle';
      this.activeRebuildLectureId = null;
      this.activeConsolidation = null;
      resolveConsolidation();
      this.emitCapturePendingDelta();
    }
  }

  private resetPipelineRecoveryState(kickDrain: boolean): void {
    this.recovery.reset();
    this.sleeper.wake();
    if (kickDrain && !this.disposed && this.chunkQueue.length > 0) {
      void this.drainChunkQueue();
    }
  }

  private getOpenCircuitBreaker(settings: AppSettings): AiCircuitBreakerState | null {
    return this.recovery.getOpenBreaker(settings);
  }

  private emitPipelineNoticeOnce(
    classified: ClassifiedPipelineError,
    configFingerprint: string,
  ): void {
    if (this.disposed || !this.recovery.claimNotice(classified, configFingerprint)) return;
    this.captureNoticeSeq += 1;
    this.replyError(
      `capture_notice_${this.captureNoticeSeq}`,
      classified.hostErrorCode,
      classified.userMessage,
    );
  }

  private bookmarkAndDropChunk(chunk: QueuedAudioChunk, consumedCount: number): void {
    const mutations = this.store.insertAudioBookmark(
      chunk.lectureId,
      chunk.startMs,
      chunk.endMs,
    );
    this.emitNotebookDelta({
      lectureId: chunk.lectureId,
      revision: this.store.getRevision(),
      mutations,
    });
    this.chunkQueue.splice(0, consumedCount);
    this.emitCapturePendingDelta();
    this.emitCaptureTelemetry();
  }

  private drainChunkQueue(): Promise<void> {
    return this.drainRunner.run(
      () => this.chunkQueue.length > 0 && !this.disposed,
      () => this.runDrainLoop(),
    );
  }

  private async runDrainLoop(): Promise<void> {
    let lastProcessedLectureId: string | null = null;
    while (this.chunkQueue.length > 0 && !this.disposed) {
      const headRef = this.chunkQueue[0]!;
      const { merged: chunk, consumedCount } = coalesceQueuedWavChunks(this.chunkQueue);
      lastProcessedLectureId = chunk.lectureId;
      const lecture = this.store.getLectures().find((l) => l.id === chunk.lectureId);
      if (!lecture) {
        this.chunkQueue.splice(0, consumedCount);
        this.emitCapturePendingDelta();
        continue;
      }

      const settings = this.store.getInternalSettings();
      const configFingerprint = buildAiConfigFingerprint(settings);
      if (this.getOpenCircuitBreaker(settings)) {
        this.bookmarkAndDropChunk(chunk, consumedCount);
        continue;
      }

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

      try {
        if (this.isHostedModeActive() && this.hostedBridge) {
          const recentTranscripts = this.getRecentTranscriptsForLecture(chunk.lectureId);
          const hostedResult = await this.hostedBridge.synthesizeAudioChunk({
            lectureId: chunk.lectureId,
            wavBytes: chunk.wavBytes,
            startMs: chunk.startMs,
            endMs: chunk.endMs,
            settings,
            preferences: this.store.getPreferences(),
            courseGlossary: course?.glossaryHint ?? '',
            transcriptHint: recentTranscripts.slice(-3).join(' ') || undefined,
            existingBlocks: this.store.getBlocks(chunk.lectureId),
            nextRevision: this.store.getRevision() + 1,
          });
          this.syncHostedFallbackModel('fast', hostedResult.fallbackModelUsed);
          if (this.disposed || this.chunkQueue[0] !== headRef) {
            this.emitCapturePendingDelta();
            continue;
          }

          this.recovery.reset();

          if (
            hostedResult.verbatimTranscript &&
            isMeaningfulTranscriptLine(hostedResult.verbatimTranscript)
          ) {
            const cleanedTranscript = hostedResult.verbatimTranscript.trim();
            this.recordHostedTranscript(chunk.lectureId, cleanedTranscript);
            this.sseCaptionLockUntilMs = this.clock() + 3500;
            this.emit({
              frame: 'telemetry',
              kind: 'caption',
              payload: {
                lectureId: chunk.lectureId,
                text: cleanedTranscript,
                timestampMs: chunk.endMs,
                source: 'live_audio',
              },
            });
          }

          if (hostedResult.deltas.length > 0) {
            this.commitHostedBlockDeltas(chunk.lectureId, hostedResult.deltas);
          }

          if (this.chunkQueue[0] === headRef) this.chunkQueue.splice(0, consumedCount);
          this.emitCapturePendingDelta();
          this.emitCaptureTelemetry();

          const midDrainMinDrafts =
            this.recordingLectureId === chunk.lectureId && !this.consolidating
              ? resolveMidDrainPass2MinDrafts(
                  this.store.getBlocks(chunk.lectureId),
                  this.lastConsolidationAtMs,
                  this.clock(),
                )
              : null;
          if (midDrainMinDrafts !== null) {
            void this.tryIdleConsolidation(chunk.lectureId, midDrainMinDrafts, 1);
          }
          continue;
        }

        const result = await this.synthesis.processAudioChunk({
          lectureId: chunk.lectureId,
          glossaryHint: course?.glossaryHint ?? '',
          settings,
          preferences: this.store.getPreferences(),
          getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
          wavBytes: chunk.wavBytes,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          shouldCommit: () => !this.disposed && this.chunkQueue[0] === headRef,
          onPartialTranscript: (display) => {
            this.sseCaptionLockUntilMs = this.clock() + 1800;
            this.emit({
              frame: 'telemetry',
              kind: 'caption',
              payload: {
                lectureId: chunk.lectureId,
                text: display,
                timestampMs: chunk.endMs,
                source: 'live_audio',
              },
            });
          },
        });

        if (!result.committed) {
          this.emitCapturePendingDelta();
          continue;
        }

        this.recovery.reset();

        if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
          this.sseCaptionLockUntilMs = this.clock() + 3500;
          this.emit({
            frame: 'telemetry',
            kind: 'caption',
            payload: {
              lectureId: chunk.lectureId,
              text: result.displayTranscript,
              timestampMs: chunk.endMs,
              source: 'live_audio',
            },
          });
        }

        if (result.ops.length > 0) {
          this.commitSanitizedOps(chunk.lectureId, result.ops);
        }

        if (this.chunkQueue[0] === headRef) this.chunkQueue.splice(0, consumedCount);
        this.emitCapturePendingDelta();
        this.emitCaptureTelemetry();

        const midDrainMinDrafts =
          this.recordingLectureId === chunk.lectureId && !this.consolidating
            ? resolveMidDrainPass2MinDrafts(
                this.store.getBlocks(chunk.lectureId),
                this.lastConsolidationAtMs,
                this.clock(),
              )
            : null;
        if (midDrainMinDrafts !== null) {
          void this.tryIdleConsolidation(chunk.lectureId, midDrainMinDrafts, 1);
        }
      } catch (err) {
        if (err instanceof CloudSyncError) {
          const classified = this.classifyHostedOrPipelineError(err);
          if (!classified.retryable) {
            this.bookmarkAndDropChunk(chunk, consumedCount);
            if (
              err.reason === 'AUTH_REQUIRED' ||
              err.reason === 'USER_SUSPENDED' ||
              err.reason === 'MODEL_NOT_ALLOWED' ||
              err.reason === 'QUOTA_EXCEEDED'
            ) {
              this.recovery.open(classified, configFingerprint, Number.POSITIVE_INFINITY);
            }
            this.emitPipelineNoticeOnce(classified, configFingerprint);
            continue;
          }
        }
        const outcome = await handleQueuedChunkFailure({
          err,
          isDisposed: () => this.disposed,
          chunkQueue: this.chunkQueue,
          headRef,
          chunk,
          consumedCount,
          configFingerprint,
          getSettings: () => this.store.getInternalSettings(),
          recovery: this.recovery,
          clock: this.clock,
          sleeper: this.sleeper,
          onPendingChanged: () => this.emitCapturePendingDelta(),
          onEmptyDropped: () => {
            this.emitCapturePendingDelta();
            this.emitCaptureTelemetry();
          },
          onBookmarkAndDrop: (item, count) => this.bookmarkAndDropChunk(item, count),
          onEmitNotice: (classified, fp) => this.emitPipelineNoticeOnce(classified, fp),
        });
        if (outcome === 'break') break;
      }
    }

    if (this.disposed) return;
    const nextPass = selectPostDrainPass2(
      this.pendingIdleConsolidationLectureId,
      lastProcessedLectureId,
      this.recordingLectureId,
      (id) => this.store.getBlocks(id),
      this.lastConsolidationAtMs,
      this.clock(),
    );
    if (nextPass) {
      if (nextPass.clearDeferred) this.pendingIdleConsolidationLectureId = null;
      void this.tryIdleConsolidation(
        nextPass.lectureId,
        nextPass.minDrafts,
        nextPass.excludeTrailingCount,
      );
    }
  }

  private async tryIdleConsolidation(
    lectureId: string,
    minDrafts = 3,
    excludeTrailingCount = 0,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.consolidating) {
      this.pendingIdleConsolidationLectureId = lectureId;
      return;
    }
    const settings = this.store.getInternalSettings();
    const lecture = this.getOpenCircuitBreaker(settings)
      ? undefined
      : this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return;
    const glossaryHint =
      this.store.getCourses().find((c) => c.id === lecture.courseId)?.glossaryHint ?? '';

    this.consolidating = true;
    this.consolidationKind = 'pass2';
    if (this.isHostedModeActive() && this.hostedBridge) {
      const blocks = this.store.getBlocks(lectureId);
      const draftCount = blocks.filter((b) => b.status === 'draft').length;
      if (draftCount - excludeTrailingCount < minDrafts) {
        this.consolidating = false;
        this.consolidationKind = 'idle';
        return;
      }
      this.lastConsolidationAtMs = this.clock();
      if (this.store.getRefinement().phase === 'idle') {
        this.setRefinementStatus({
          lectureId,
          phase: 'refining_window',
          label: 'Organizing recent notes...',
          progress: 0.45,
        });
      }
      const hostedTask = (async () => {
        try {
          const recentTranscripts = this.getRecentTranscriptsForLecture(lectureId);
          const polishRes = await this.hostedBridge!.polishLecture({
            lectureId,
            settings,
            preferences: this.store.getPreferences(),
            courseGlossary: glossaryHint,
            fullTranscript:
              recentTranscripts.length > 0 ? recentTranscripts.join('\n') : undefined,
            existingBlocks: this.store.getBlocks(lectureId),
            nextRevision: this.store.getRevision() + 1,
          });
          this.syncHostedFallbackModel('deep', polishRes.fallbackModelUsed);
          if (!this.disposed && this.store.getLectures().some((l) => l.id === lectureId)) {
            this.commitHostedBlockDeltas(lectureId, polishRes.deltas);
          }
        } catch {
          // Best-effort idle consolidation in hosted mode
        } finally {
          this.consolidating = false;
          this.consolidationKind = 'idle';
          this.activeConsolidation = null;
          if (this.store.getRefinement().phase === 'refining_window') {
            this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
          }
        }
      })();
      this.activeConsolidation = hostedTask;
      await hostedTask;
      return;
    }

    await runIdleConsolidationTask({
      lectureId,
      minDrafts,
      excludeTrailingCount,
      settings,
      preferences: this.store.getPreferences(),
      glossaryHint,
      getBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops: SanitizedPcOp[]) => this.commitSanitizedOps(lectureId, ops),
      isCancelled: () =>
        this.disposed || !this.store.getLectures().some((l) => l.id === lectureId),
      consolidateWindow: (args) => this.synthesis.consolidateWindow(args),
      setActive: (promise) => {
        this.activeConsolidation = promise;
      },
      onMarkStarted: () => {
        this.lastConsolidationAtMs = this.clock();
        if (this.store.getRefinement().phase === 'idle') {
          this.setRefinementStatus({
            lectureId,
            phase: 'refining_window',
            label: 'Organizing recent notes...',
            progress: 0.45,
          });
        }
      },
      onCleanup: () => {
        this.consolidating = false;
        this.consolidationKind = 'idle';
        this.activeConsolidation = null;
        if (this.store.getRefinement().phase === 'refining_window') {
          this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        }
      },
    });
  }

  private handleConsolidationStreamEvent(ev: ConsolidateStreamEvent): void {
    if (this.disposed) return;
    const current = this.store.getRefinement();
    if (current.phase !== 'deep_review' && current.phase !== 'refining_window') return;

    const chars = Math.max(0, ev.chars);
    let targetPercent = Math.round(current.progress * 100);
    if (current.phase === 'deep_review') {
      targetPercent =
        ev.phase === 'thinking'
          ? Math.min(62, 18 + Math.round(44 * (1 - Math.exp(-chars / 2000))))
          : Math.min(94, 62 + Math.round(32 * (1 - Math.exp(-chars / 1000))));
    } else {
      targetPercent =
        ev.phase === 'thinking'
          ? Math.min(72, 48 + Math.round(24 * (1 - Math.exp(-chars / 1500))))
          : Math.min(94, 72 + Math.round(22 * (1 - Math.exp(-chars / 800))));
    }
    const targetProgress = Math.min(1, targetPercent / 100);
    if (targetProgress > current.progress) {
      this.setRefinementStatus({ ...current, progress: targetProgress });
    }
  }

  private setRefinementStatus(status: RefinementStatus): void {
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    const stored = this.store.setRefinement(status);
    if (stored.phase === 'completed' && !this.disposed) {
      this.refinementResetTimer = setTimeout(() => {
        this.refinementResetTimer = null;
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }, 3500);
    }
    if (!this.disposed) {
      this.emitNotebookDelta({ refinement: stored });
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
      if (this.captureState !== 'IDLE' || lecture.status !== 'COMPLETED') {
        throw new Error('Finish recording before summarizing files.');
      }
      if (this.consolidating || this.drainingQueue) {
        throw new Error('Wait until note review finishes before summarizing files.');
      }
    };
    ensureCanSummarize();
    const notes = await summarizeFileAsNotes(file, signal, onProgress);
    ensureCanSummarize();
    onProgress?.({ stage: 'saving' });
    this.commitSanitizedOps(lectureId, notes, { renameSession: false });
  }

  private commitSanitizedOps(
    lectureId: string,
    ops: SanitizedPcOp[],
    { renameSession = true } = {},
  ): number {
    if (ops.length === 0) return 0;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return 0;
    const existing = this.store.getBlocks(lectureId);
    if (renameSession && /^Session \d+$/i.test(lecture.title.trim())) {
      const headingMd = inferHeadingTitleCandidate(existing, ops);
      const cleanTitle =
        headingMd
          ?.replace(/\$\$?([^$]+)\$\$?/g, '$1')
          .replace(/[*_`~#]+/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 72) ?? '';
      if (cleanTitle.length >= 3) {
        this.store.updateLecture(lectureId, { title: cleanTitle });
        this.emitNotebookDelta({ lectures: [...this.store.getLectures()] });
      }
    }
    const { blocks, mutations } = applySanitizedOpsToBlocks(
      lectureId,
      existing,
      this.store.getRevision() + 1,
      ops,
    );
    if (mutations.length === 0) return 0;
    this.store.setBlocks(lectureId, blocks);
    this.emitNotebookDelta({
      lectureId,
      revision: this.store.getRevision(),
      mutations,
    });
    return mutations.length;
  }

  // ─── Hosted Mode Helpers ───────────────────────────────────────────────────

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
        storage: this.serviceModeStorage,
      }) === 'hosted'
    );
  }

  private recordHostedTranscript(lectureId: string, text: string): void {
    const list = this.hostedTranscriptsByLecture.get(lectureId) ?? [];
    list.push(text);
    if (list.length > 24) {
      list.splice(0, list.length - 24);
    }
    this.hostedTranscriptsByLecture.set(lectureId, list);
  }

  private getRecentTranscriptsForLecture(lectureId: string): string[] {
    const local = this.synthesis.getRecentTranscripts(lectureId).filter(isMeaningfulTranscriptLine);
    const hosted = (this.hostedTranscriptsByLecture.get(lectureId) ?? []).filter(
      isMeaningfulTranscriptLine,
    );
    return hosted.length > 0 ? hosted : local;
  }

  private syncHostedFallbackModel(slot: 'fast' | 'deep', model: string | null): void {
    if (!model || this.disposed) return;
    this.store.updateEndpoint(
      slot === 'fast' ? { liveModel: model } : { consolidatorModel: model },
    );
    this.emitVaultReset();
  }

  private commitHostedBlockDeltas(lectureId: string, deltas: readonly BlockDelta[]): number {
    if (deltas.length === 0) return 0;
    const applied = this.store.applyBlockDeltas(lectureId, deltas);
    if (applied.length === 0) return 0;
    this.emitNotebookDelta({
      lectureId,
      revision: this.store.getRevision(),
      mutations: applied,
    });
    return applied.length;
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
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: true,
            hostErrorCode: err.hostErrorCode,
          };
        case 'RATE_LIMITED':
          return {
            kind: 'rate_limited',
            retryable: true,
            retryAfterMs: null,
            userMessage: err.userMessage,
            openSettingsSuggested: false,
            hostErrorCode: err.hostErrorCode,
          };
        case 'SERVICE_UNAVAILABLE':
          return {
            kind: 'server_overloaded',
            retryable: true,
            retryAfterMs: null,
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

  // ─── Frame Emitters ────────────────────────────────────────────────────────

  private hasActiveLectureAudio(): boolean {
    const activeId = this.store.getActiveLectureId();
    if (!activeId) return false;
    return Boolean(this.store.getLectures().find((l) => l.id === activeId)?.audioPath);
  }

  private buildCaptureProjection(pendingOverride?: number): CaptureProjection {
    return {
      lectureId: this.recordingLectureId,
      captureState: this.captureState,
      activeSourceId: this.activeSourceId,
      captureSources: this.captureSources.map((s) => ({ ...s })),
      pendingChunks: pendingOverride ?? this.chunkQueue.length,
      isSilenced: this.isSilenced,
      permissions: { ...this.permissions },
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
      patch: { pendingChunks: pendingOverride ?? this.chunkQueue.length },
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
    const payload: CaptureTelemetryPayload = {
      lectureId: this.recordingLectureId,
      captureState: this.captureState,
      elapsedMs: this.elapsedMs,
      rmsDb: this.rmsDb,
      pendingChunks: this.chunkQueue.length,
      isSilenced: this.isSilenced,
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
