import { subscribeToMeetingWorkspace, type MeetingWorkspaceMessage } from './meetWorkspace';
import type { FileSummaryProgress } from '../shared/fileSummary';
import { exportPcLectureMarkdown, getVisualBlockKind } from '../shared/noteFormatting';
import type { VisualNoteWriter } from '../shared/lectureVisuals';
import { deleteLectureVisuals } from '../shared/lectureVisualStorage';
import {
  type CaptureIntentRequest,
  type CaptureProjection,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
  type EndpointHealthResult,
  type HostCapabilities,
  type HostDomain,
  type HostErrorCode,
  type HostLink,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
  type NotebookIntentRequest,
  type PlaybackIntentRequest,
  type PlaybackProjection,
  type PlaybackTelemetryPayload,
  type StatePatch,
  type VaultIntentRequest,
} from './hostLink';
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
  type PcNotebookStore,
} from './live-browser/pcStorage';
import { runLiveLectureQaTurn, undoLiveLectureQaEdit } from './live-browser/pcTutorChat';
import { NotebookStore } from './notebookStore';
import { isPlainObject, type NoteBlock } from './types';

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
  private readonly allowedMeetOrigins: ReadonlySet<string>;
  private readonly captureSources: CaptureSourceOption[];
  private readonly player: PcAudioPlayerController;
  private readonly sessionController: LiveSessionController;
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();
  private readonly generations: Record<HostDomain, number> = {
    notebook: 0,
    capture: 0,
    playback: 0,
    vault: 0,
  };

  private activeSourceId: string;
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

    this.aiClient = options.aiClient ?? new PcAiClient();

    this.player = new PcAudioPlayerController((progress) => {
      this.handlePlayerProgress(progress);
    });

    this.sessionController = new LiveSessionController({
      store: this.store,
      audioSessionFactory: options.audioSessionFactory ?? createRealBrowserAudioSession,
      aiClient: this.aiClient,
      enableWebSpeechPreview: Boolean(options.enableWebSpeechPreview),
      clock: this.clock,
      sleep: options.sleep,
      delegate: {
        getCaptureMode: () => this.resolveCaptureMode(),
        getCapturePreferences: () => this.store.getPreferences(),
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
        onPlaybackReset: () => this.emitPlaybackReset(),
        onBlockDeltas: (lectureId, revision, mutations) => {
          this.emitNotebookDelta({ lectureId, revision, mutations });
        },
        onLectureListChanged: () => {
          this.emitNotebookDelta({ lectures: [...this.store.getLectures()] });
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
        onPipelineNotice: (code, userMessage) => {
          this.captureNoticeSeq += 1;
          this.replyError(`capture_notice_${this.captureNoticeSeq}`, code, userMessage);
        },
      },
    });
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
    if (this.win && this.attachedMessageWindow !== this.win) {
      if (this.attachedMessageWindow) {
        this.unsubscribeMeetingWorkspace?.();
        this.attachedMessageWindow.removeEventListener('message', this.handleWindowMessage);
        this.attachedMessageWindow.removeEventListener('pagehide', this.handleWindowPageHide);
      }
      this.attachedMessageWindow = this.win;
      this.win.addEventListener('message', this.handleWindowMessage);
      this.win.addEventListener('pagehide', this.handleWindowPageHide);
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
      this.attachedMessageWindow = null;
    }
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

  createBlankLecture(courseId: string, title?: string): string | null {
    return this.sessionController.createBlankLecture(courseId, title);
  }

  importAudioFile(courseId: string, file: File): Promise<string | null> {
    return this.sessionController.importAudioFile(courseId, file);
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.sessionController.getAudioBlob(lectureId);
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
        const courseId = frame.payload.courseId;
        const deletedLectureIds = this.store.deleteCourse(courseId);
        this.removeLectureAttachments(['next:' + courseId, ...deletedLectureIds]);
        this.sessionController.cleanupDeletedLectures(deletedLectureIds);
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

      case 'notebook.deleteLecture':
        this.store.deleteLecture(frame.payload.lectureId);
        this.removeLectureAttachments([frame.payload.lectureId]);
        this.sessionController.cleanupDeletedLecture(frame.payload.lectureId);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;

      case 'notebook.editBlock':
        this.emitBlockMutationResult(
          frame.intentId,
          frame.payload.lectureId,
          this.store.applyUserEditBlock(frame.payload),
        );
        return;

      case 'notebook.createBlock':
        this.emitBlockMutationResult(
          frame.intentId,
          frame.payload.lectureId,
          this.store.applyUserCreateBlock(frame.payload),
        );
        return;

      case 'notebook.deleteBlock':
        this.emitBlockMutationResult(
          frame.intentId,
          frame.payload.lectureId,
          this.store.applyUserDeleteBlock(frame.payload.lectureId, frame.payload.blockId),
        );
        return;

      case 'notebook.search': {
        const hits = this.store.search(frame.payload.query);
        this.emitNotebookDelta({ searchQuery: frame.payload.query, searchHits: hits });
        this.replyOk(frame.intentId, { query: frame.payload.query, hits });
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

      case 'capture.pause':
        this.sessionController.pauseCapture(frame.payload.lectureId);
        this.replyOk(frame.intentId);
        return;

      case 'capture.resume':
        void this.handleResumeCapture(frame);
        return;

      case 'capture.stop': {
        let replied = false;
        const replyOnce = () => {
          if (replied) return;
          replied = true;
          this.replyOk(frame.intentId);
        };
        void this.sessionController
          .stopRecordingSession(frame.payload.lectureId, true, false, replyOnce)
          .finally(replyOnce);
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
        this.sessionController.resetPipelineRecoveryState(true);
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;

      case 'vault.testEndpoint':
        this.handleTestEndpoint(frame);
        return;

      case 'vault.reset':
        this.store.resetVault();
        this.sessionController.resetPipelineRecoveryState(false);
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;
    }
  }

  // ─── Intent Sub-Handlers ──────────────────────────────────────────────────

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
    this.emitNotebookDelta({ lectureId, revision: this.store.getRevision(), mutations });
  };

  private removeLectureAttachments(collections: string[]): void {
    if (typeof indexedDB === 'undefined') return;
    void deleteLectureVisuals(collections).catch((error: unknown) => {
      console.warn('Could not remove local attachments.', error);
    });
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

  private handleTestEndpoint(
    frame: Extract<IntentRequest, { op: 'vault.testEndpoint' }>,
  ): void {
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
      if (frame.payload.sourceId) {
        if (!this.captureSources.some((s) => s.id === frame.payload.sourceId)) {
          replied = true;
          this.replyError(
            frame.intentId,
            'VALIDATION_ERROR',
            'Selected audio source is not available.',
          );
          return;
        }
        this.activeSourceId = frame.payload.sourceId;
      }
      const res = await this.sessionController.startCapture(
        frame.payload.courseId,
        frame.payload.title ?? null,
      );
      replied = true;
      this.replyCaptureAction(frame.intentId, res);
    } catch {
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
  };

  private readonly handleWindowMessage = (event: MeetingWorkspaceMessage): void => {
    if (this.disposed) return;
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
            recentTranscripts: this.sessionController.getRecentTranscripts(p.lectureId),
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
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Could not complete assistant request.';
      this.replyError(frame.intentId, 'NETWORK_ERROR', msg);
    }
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
      patch: this.store.getVaultProjection(BROWSER_LIVE_CAPABILITIES),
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
