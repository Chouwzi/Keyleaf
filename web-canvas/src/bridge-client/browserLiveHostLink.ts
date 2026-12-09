import { subscribeToMeetingWorkspace, type MeetingWorkspaceMessage } from './meetWorkspace';
import type { FileSummaryProgress } from '../shared/fileSummary';
import {
  exportPcLectureMarkdown,
  type NoteCapturePreferences,
} from '../shared/noteFormatting';
import { validateImportedAudioFile } from './audioImportValidation';
import {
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
import type { ConsolidateStreamEvent } from './live-browser/pcAiClient';
import { readStoredTranscriptLanguage } from '../shared/transcriptLanguage';
import {
  createTranscriptFeed,
  enqueueTranscriptChunk,
  pickTranscriptSource,
  type TranscriptFeed,
} from './live-browser/pcTranscriptMode';
import {
  applySanitizedOpsToBlocks,
  inferHeadingTitleCandidate,
  LiveNoteSynthesisEngine,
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
import { NotebookStore } from './notebookStore';
import type { RefinementStatus } from './transport';
import {
  isPlainObject,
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
const PASS2_COOLDOWN_MS = 25_000;
const PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS = 6;
const PASS2_STEADY_MID_DRAIN_MIN_DRAFTS = 8;
const PASS2_BURST_BYPASS_DRAFTS = 10;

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
  /** Set for transcript mode: the speech text already turned into notes. */
  text?: string;
}

export interface BrowserLiveHostLinkOptions {
  store?: NotebookStore;
  audioSessionFactory?: BrowserAudioSessionFactory;
  aiClient?: PcAiClientLike;
  targetWindow?: Window;
  enableWebSpeechPreview?: boolean;
  supportsMeetingAudio?: boolean;
  meetExtensionOriginOverride?: string | null;
  clock?: () => number;
}

export class BrowserLiveHostLink implements HostLink {
  readonly store: NotebookStore;
  private readonly win: Window | undefined;
  private readonly clock: () => number;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly synthesis: LiveNoteSynthesisEngine;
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
  private transcriptFeed: TranscriptFeed | null = null;
  private drainingQueue = false;
  private activeDrain: Promise<void> | null = null;
  private consolidating = false;
  private activeConsolidation: Promise<void> | null = null;
  private lastConsolidationAtMs = 0;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;
  private refinementResetTimer: ReturnType<typeof setTimeout> | null = null;
  private attachedMessageWindow: Window | null = null;
  private unsubscribeMeetingWorkspace?: () => void;
  private disposed = false;

  constructor(options: BrowserLiveHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.clock = options.clock ?? (() => Date.now());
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
      ...(this.aiClient.completeTextChunk
        ? {
            completeTextChunk: (settings, systemPrompt, userContext, transcript, onPartialVerbatim) =>
              this.aiClient.completeTextChunk!(
                settings,
                systemPrompt,
                userContext,
                transcript,
                onPartialVerbatim,
              ),
          }
        : {}),
      ...(this.aiClient.askLectureQuestion
        ? {
            askLectureQuestion: (settings, messages, onStreamEvent) =>
              this.aiClient.askLectureQuestion!(settings, messages, onStreamEvent),
          }
        : {}),
    };
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: synthesisAiClient });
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
    this.transcriptFeed?.dispose();
    this.transcriptFeed = null;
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

      case 'capture.stop':
        void this.stopRecordingSession(frame.payload.lectureId, true).finally(() => {
          this.replyOk(frame.intentId);
        });
        return;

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
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;

      case 'vault.testEndpoint': {
        const candidate = this.store.resolveSettingsForTest(frame.payload);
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
          const updated = await this.polishLecture(p.lectureId);
          this.replyOk(frame.intentId, {
            ok: true,
            updated,
            message: updated ? 'Notes polished.' : 'Notes are already clean.',
          });
          return;
        }
        case 'rebuild': {
          const rebuilt = await this.rebuildLectureFromAudio(p.lectureId);
          if (rebuilt.ok) {
            this.replyOk(frame.intentId, { ok: true, message: rebuilt.message });
          } else {
            this.replyError(frame.intentId, 'INTERNAL_ERROR', rebuilt.message);
          }
          return;
        }
      }
    } catch (err) {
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

    if (this.recordingLectureId) {
      await this.stopRecordingSession(this.recordingLectureId, false);
    }
    this.player.reset();
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;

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
    // Speech can fail long after capture started. The start intent is already
    // answered by then, so a second reply would be dropped; surface the failure
    // as an error tied to that intent instead, which the shell shows as a notice.
    const surfaceCaptureError = (message: string, code: HostErrorCode = 'NETWORK_ERROR') => {
      if (!replied) {
        replyStartError(code, message);
        return;
      }
      this.emit({
        frame: 'intent_res',
        intentId: frame.intentId,
        ok: false,
        error: { code, userMessage: message },
      });
    };

    let rolledBack = false;
    let sessionRef: BrowserAudioSession | null = null;
    const rollbackFailedStart = (markPermissionDenied: boolean) => {
      if (rolledBack) return;
      rolledBack = true;
      this.transcriptFeed?.dispose();
      this.transcriptFeed = null;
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
    const settings = this.store.getInternalSettings();
    // A client that cannot structure text keeps the plain audio path, so the
    // lecture still gets notes from a model that hears speech itself.
    const transcriptSource = this.aiClient.completeTextChunk
      ? pickTranscriptSource(settings, this.resolveCaptureMode())
      : null;
    const transcriptFeed = transcriptSource
      ? createTranscriptFeed(transcriptSource, settings, {
          language: readStoredTranscriptLanguage(),
          isActive: () =>
            this.recordingLectureId === lecture.id && this.captureState === 'RECORDING',
          getElapsedMs: () => this.elapsedMs,
          onText: ({ text, startMs, endMs }) => {
            if (this.disposed) return;
            if (!this.store.getLectures().some((l) => l.id === lecture.id)) return;
            const inFlight = this.drainingQueue ? 1 : 0;
            enqueueTranscriptChunk(this.chunkQueue, lecture.id, { text, startMs, endMs }, inFlight);
            this.emitCapturePendingDelta();
            this.emitCaptureTelemetry();
            void this.drainChunkQueue();
          },
          onError: (message) => surfaceCaptureError(message),
        })
      : null;
    this.transcriptFeed = transcriptFeed;

    const session = this.audioSessionFactory({
      captureMode: this.resolveCaptureMode(),
      capturePace: initialPrefs.capturePace,
      micSensitivity: initialPrefs.micSensitivity,
      enableDenoise: initialPrefs.noiseSuppression,
      getMicSensitivity: () => this.store.getPreferences().micSensitivity,
      isDenoiseEnabled: () => this.store.getPreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview || Boolean(transcriptFeed?.onSpeechText),
      onSpeechResult: transcriptFeed?.onSpeechText
        ? (text, isFinal) => transcriptFeed.onSpeechText?.(text, isFinal)
        : undefined,
      speechLanguage: readStoredTranscriptLanguage(),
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
        // When the server transcribes the audio, the clip becomes text before
        // it reaches the note model; otherwise the clip itself is the request.
        if (transcriptFeed) {
          transcriptFeed.onChunk({ wavBytes, startMs, endMs });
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
          silenceMs < 5000 ||
          !this.store.getLectures().some((l) => l.id === lecture.id)
        ) {
          return;
        }
        if (
          this.lastConsolidationAtMs > 0 &&
          this.clock() - this.lastConsolidationAtMs < PASS2_COOLDOWN_MS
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
        // Capture is torn down either way; the shell must hear about it whether
        // the start intent is still waiting or was answered long ago.
        surfaceCaptureError(msg, 'PERMISSION_DENIED');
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
        if (this.transcriptFeed === transcriptFeed) {
          this.transcriptFeed?.dispose();
          this.transcriptFeed = null;
        }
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
    this.transcriptFeed?.flush(this.elapsedMs);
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
  ): Promise<void> {
    const elapsed = this.elapsedMs;
    const session = this.activeSession;
    const wasOwningLecture = this.recordingLectureId === lectureId;
    if (!wasOwningLecture && !discardAudio) return;
    const keepLocalAudio = this.store.getPreferences().saveLocalAudioBackup;
    const feed = wasOwningLecture ? this.transcriptFeed : null;
    // Leave capture at once, so the shell sees the lecture stop without waiting
    // for the recorder to close. The feed is drained below, after the recorder
    // and every clip it produced are in.
    if (wasOwningLecture) {
      this.transcriptFeed = null;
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

    if (feed) {
      // Every clip is recorded by now. Let the ones still being read finish and
      // hand their text to the queue, so the last words still become notes.
      try {
        await feed.drain(Math.max(elapsed, this.elapsedMs));
      } finally {
        feed.dispose();
      }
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
      if (this.activeConsolidation) await this.activeConsolidation;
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

  private async polishLecture(lectureId: string): Promise<boolean> {
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId ||
      (this.consolidating && !this.activeConsolidation)
    ) {
      return false;
    }
    if (this.activeConsolidation) await this.activeConsolidation;
    return this.runMasterReviewPass(lectureId, this.store.getPreferences());
  }

  private async runMasterReviewPass(
    lectureId: string,
    prefs: NoteCapturePreferences,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const hasMutable = this.store
      .getBlocks(lectureId)
      .some((b) => b.status !== 'retracted' && b.status !== 'user_locked');
    if (!hasMutable) {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      return false;
    }

    this.consolidating = true;
    this.emitCapturePendingDelta(Math.max(1, this.chunkQueue.length));
    this.setRefinementStatus({
      lectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 0.15,
    });

    let updated = 0;
    const task = (async () => {
      updated = await this.synthesis.runMasterReview({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        preferences: prefs,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        isCancelled: () => this.disposed,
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
    })();
    this.activeConsolidation = task.catch(() => {});

    try {
      await task;
      this.setRefinementStatus({
        lectureId,
        phase: 'completed',
        label: 'Full session reviewed',
        progress: 1,
      });
      return updated > 0;
    } catch {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      return false;
    } finally {
      this.consolidating = false;
      this.activeConsolidation = null;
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
    if (settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0) {
      void this.rebuildLectureFromAudio(lecture.id);
    }
    return lecture.id;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return loadPcAudioBlob(lectureId);
  }

  private async rebuildLectureFromAudio(
    lectureId: string,
  ): Promise<{ ok: boolean; message: string }> {
    if (this.consolidating || this.drainingQueue || this.recordingLectureId || this.disposed) {
      return { ok: false, message: 'Cannot rebuild while capture or review is running.' };
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return { ok: false, message: 'Session could not be found.' };

    this.consolidating = true;
    try {
      const blob = await loadPcAudioBlob(lectureId);
      if (!blob || blob.size === 0) {
        return { ok: false, message: 'No saved audio found for this lecture.' };
      }

      const decoded = await decodeSavedAudioToSpeechChunks(blob);
      if (!decoded.ok) {
        return {
          ok: false,
          message:
            decoded.reason === 'too_short'
              ? 'Recorded audio is too short to rebuild notes.'
              : 'No clear speech detected in the saved recording.',
        };
      }

      const lockedBlocks = this.store
        .getBlocks(lectureId)
        .filter((b) => b.status === 'user_locked');
      this.store.setBlocks(lectureId, lockedBlocks);
      this.emitNotebookReset();

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      await this.synthesis.rebuildFromSpeechChunks({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        preferences: this.store.getPreferences(),
        speechChunks: decoded.chunks,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        onPendingChunksChange: (pendingChunks) => {
          this.emitCapturePendingDelta(pendingChunks);
        },
        isCancelled: () => this.disposed,
      });

      return { ok: true, message: 'Notes rebuilt from audio.' };
    } finally {
      this.consolidating = false;
      this.emitCapturePendingDelta();
    }
  }

  private async drainChunkQueue(): Promise<void> {
    if (this.activeDrain) return this.activeDrain;
    this.drainingQueue = true;
    const run = this.runDrainLoop();
    this.activeDrain = run;
    try {
      await run;
    } finally {
      this.activeDrain = null;
      this.drainingQueue = false;
    }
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
        continue;
      }

      const settings = this.store.getInternalSettings();
      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

      try {
        const result =
          chunk.text !== undefined
            ? await this.synthesis.processTranscriptChunk({
                lectureId: chunk.lectureId,
                glossaryHint: course?.glossaryHint ?? '',
                settings,
                preferences: this.store.getPreferences(),
                getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
                transcript: chunk.text,
                startMs: chunk.startMs,
                endMs: chunk.endMs,
                shouldCommit: () => !this.disposed && this.chunkQueue[0] === headRef,
              })
            : await this.synthesis.processAudioChunk({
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

        const draftCount = this.store
          .getBlocks(chunk.lectureId)
          .filter((b) => b.status === 'draft').length;
        const isFirstConsolidation = this.lastConsolidationAtMs === 0;
        const cooledDown =
          isFirstConsolidation || this.clock() - this.lastConsolidationAtMs >= PASS2_COOLDOWN_MS;
        const midDrainMinDrafts = isFirstConsolidation
          ? PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS
          : PASS2_STEADY_MID_DRAIN_MIN_DRAFTS;
        if (
          this.recordingLectureId === chunk.lectureId &&
          draftCount - 1 >= midDrainMinDrafts &&
          !this.consolidating &&
          (cooledDown || draftCount - 1 >= PASS2_BURST_BYPASS_DRAFTS)
        ) {
          void this.tryIdleConsolidation(chunk.lectureId, midDrainMinDrafts, 1);
        }
      } catch (err) {
        const head = this.chunkQueue[0];
        if (!head || head !== headRef) {
          this.emitCapturePendingDelta();
          continue;
        }
        if (err instanceof Error && err.message === 'Recorded audio clip was empty.') {
          this.chunkQueue.splice(0, consumedCount);
          this.emitCapturePendingDelta();
          continue;
        }
        head.retries += 1;
        if (head.retries >= 3) {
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
        } else {
          if (consumedCount > 1) {
            this.chunkQueue.splice(0, consumedCount, { ...chunk, retries: head.retries });
          }
          await new Promise((r) => setTimeout(r, 1200));
        }
      }
    }

    if (this.disposed) return;
    const deferredId = this.pendingIdleConsolidationLectureId;
    if (deferredId && this.recordingLectureId === deferredId) {
      this.pendingIdleConsolidationLectureId = null;
      await this.tryIdleConsolidation(deferredId, 3, 0);
    } else if (lastProcessedLectureId && this.recordingLectureId === lastProcessedLectureId) {
      const drafts = this.store
        .getBlocks(lastProcessedLectureId)
        .filter((b) => b.status === 'draft').length;
      if (
        this.clock() - this.lastConsolidationAtMs >= PASS2_COOLDOWN_MS ||
        drafts >= PASS2_BURST_BYPASS_DRAFTS
      ) {
        await this.tryIdleConsolidation(lastProcessedLectureId, 4, 2);
      }
    }
  }

  private async tryIdleConsolidation(
    lectureId: string,
    minDrafts = 3,
    excludeTrailingCount = 0,
  ): Promise<void> {
    if (this.consolidating || this.disposed) {
      this.pendingIdleConsolidationLectureId = lectureId;
      return;
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

    this.consolidating = true;
    const eligible =
      this.store.getBlocks(lectureId).filter((b) => b.status === 'draft').length -
        excludeTrailingCount >=
      minDrafts;
    if (eligible) {
      this.lastConsolidationAtMs = this.clock();
      if (this.store.getRefinement().phase === 'idle') {
        this.setRefinementStatus({
          lectureId,
          phase: 'refining_window',
          label: 'Organizing recent notes...',
          progress: 0.45,
        });
      }
    }
    const task = (async () => {
      await this.synthesis.consolidateWindow({
        lectureId,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        preferences: this.store.getPreferences(),
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        onlyDrafts: true,
        minCandidates: minDrafts,
        excludeTrailingCount,
        isCancelled: () => this.disposed,
      });
    })();
    this.activeConsolidation = task.catch(() => {});
    try {
      await task;
    } catch {
      /* Opportunistic background pass */
    } finally {
      this.consolidating = false;
      this.activeConsolidation = null;
      if (this.store.getRefinement().phase === 'refining_window') {
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }
    }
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
  ): void {
    if (ops.length === 0) return;
    const existing = this.store.getBlocks(lectureId);
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (renameSession && lecture && /^Session \d+$/i.test(lecture.title.trim())) {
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
    if (mutations.length === 0) return;
    this.store.setBlocks(lectureId, blocks);
    this.emitNotebookDelta({
      lectureId,
      revision: this.store.getRevision(),
      mutations,
    });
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
      patch: this.store.getVaultProjection(BROWSER_LIVE_CAPABILITIES),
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
