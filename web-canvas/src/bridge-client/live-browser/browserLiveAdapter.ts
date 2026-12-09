import {
  exportPcLectureMarkdown,
  type NoteCapturePreferences,
} from '../../shared/noteFormatting';
import { validateImportedAudioFile } from '../audioImportValidation';
import type { AudioCaptureMode, QaTurn, RefinementStatus, TransportPort } from '../transport';
import type {
  AudioStatusPayload,
  BlockDelta,
  KotlinToWebMessage,
  NoteBlock,
  PermissionStatus,
  WebToKotlinMessage,
} from '../types';
import type { ConsolidateStreamEvent } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  inferHeadingTitleCandidate,
  LiveNoteSynthesisEngine,
  PcAiClient,
  type PcAiClientLike,
  type SanitizedPcOp,
} from './pcAiPipeline';
import {
  type BrowserAudioSession,
  type BrowserAudioSessionFactory,
  coalesceQueuedWavChunks,
  createRealBrowserAudioSession,
  decodeSavedAudioToSpeechChunks,
  PcAudioPlayerController,
} from './pcAudioEngine';
import {
  deletePcAudioBlob,
  loadPcAudioBlob,
  PcNotebookStore,
  readStoredStudioCapturePreferences,
  savePcAudioBlob,
  type StudioCapturePreferences,
} from './pcStorage';
import { readStoredTranscriptLanguage } from '../../shared/transcriptLanguage';
import {
  createTranscriptFeed,
  enqueueTranscriptChunk,
  pickTranscriptSource,
  type TranscriptFeed,
} from './pcTranscriptMode';
import { runLiveLectureQaTurn, undoLiveLectureQaEdit } from './pcTutorChat';

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;
const PASS2_COOLDOWN_MS = 25_000;
const PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS = 6;
const PASS2_STEADY_MID_DRAIN_MIN_DRAFTS = 8;
const PASS2_BURST_BYPASS_DRAFTS = 10;

function isMeaningfulTranscriptLine(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && !ELLIPSIS_ONLY_RE.test(trimmed);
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

export interface BrowserLiveAdapterOptions {
  store?: PcNotebookStore;
  audioSessionFactory?: BrowserAudioSessionFactory;
  aiClient?: PcAiClientLike;
  targetWindow?: Window;
  enableWebSpeechPreview?: boolean;
  getStudioPreferences?: () => StudioCapturePreferences;
}

export class BrowserLiveAdapter implements TransportPort {
  private readonly store: PcNotebookStore;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly synthesis: LiveNoteSynthesisEngine;
  private readonly enableWebSpeechPreview: boolean;
  private readonly readStudioPreferences: () => StudioCapturePreferences;
  private readonly player: PcAudioPlayerController;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private readonly refinementListeners = new Set<(status: RefinementStatus) => void>();

  private activeSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private captureMode: AudioCaptureMode;
  private chunkQueue: QueuedAudioChunk[] = [];
  private transcriptFeed: TranscriptFeed | null = null;
  /** While a stopped lecture is still flushing, its late text still belongs to it. */
  private drainingTranscriptLectureId: string | null = null;
  private drainingQueue = false;
  private activeDrain: Promise<void> | null = null;
  private consolidating = false;
  private activeConsolidation: Promise<void> | null = null;
  private lastConsolidationAtMs = 0;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;
  private disposed = false;
  private refinementResetTimer: ReturnType<typeof setTimeout> | null = null;
  private refinementStatus: RefinementStatus = {
    lectureId: null,
    phase: 'idle',
    label: '',
    progress: 0,
  };
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();

  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };

  private audioStatus: AudioStatusPayload = {
    lectureId: null,
    captureState: 'IDLE',
    elapsedMs: 0,
    rmsDb: -60,
    pendingChunks: 0,
    isSilenced: false,
  };

  constructor(options: BrowserLiveAdapterOptions = {}) {
    const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.store = options.store ?? new PcNotebookStore();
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
    this.readStudioPreferences =
      options.getStudioPreferences ?? (() => readStoredStudioCapturePreferences());
    this.captureMode = win?.location?.search?.includes('meet=1') ? 'meeting' : 'mic';
    this.player = new PcAudioPlayerController((progress) => {
      this.emit({ type: 'PlaybackProgress', requestId: null, payload: progress });
    });
  }

  supportsMeetingAudio(): boolean {
    return true;
  }
  getCaptureMode(): AudioCaptureMode {
    return this.captureMode;
  }
  setCaptureMode(mode: AudioCaptureMode): void {
    this.captureMode = mode;
  }
  supportsLectureQa(): boolean {
    return true;
  }
  getLectureQaTurns(lectureId: string): QaTurn[] {
    return this.store.getQaTurns(lectureId);
  }
  clearLectureQa(lectureId: string): void {
    this.store.clearQaTurns(lectureId);
  }
  getRefinementStatus(): RefinementStatus {
    return this.refinementStatus;
  }
  subscribeRefinementStatus(listener: (status: RefinementStatus) => void): () => void {
    this.refinementListeners.add(listener);
    return () => this.refinementListeners.delete(listener);
  }

  createBlankLecture(courseId: string, title?: string): string | null {
    if (this.disposed || !courseId.trim()) return null;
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
    this.emitHydrate(null);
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
        endedAt: Date.now(),
        durationMs,
        audioPath: validated.filename,
      });
    } catch {
      this.store.deleteLecture(lecture.id);
      await deletePcAudioBlob(lecture.id).catch(() => undefined);
      return null;
    }

    this.emitHydrate(null);

    const settings = this.store.getSettings();
    if (settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0) {
      void this.rebuildLectureFromAudio(lecture.id);
    }
    return lecture.id;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return loadPcAudioBlob(lectureId);
  }

  askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]> {
    return runLiveLectureQaTurn({
      store: this.store,
      aiClient: this.aiClient,
      lectureId,
      question,
      recentTranscripts: this.synthesis
        .getRecentTranscripts(lectureId)
        .filter(isMeaningfulTranscriptLine),
      undoSnapshots: this.qaUndoSnapshots,
      onBlocksMutated: () => this.emitHydrate(null),
    });
  }

  undoLectureQaEdit(lectureId: string, actionId: string): boolean {
    return undoLiveLectureQaEdit({
      store: this.store,
      undoSnapshots: this.qaUndoSnapshots,
      lectureId,
      actionId,
      onBlocksMutated: () => this.emitHydrate(null),
    });
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    if (this.refinementResetTimer) clearTimeout(this.refinementResetTimer);
    this.refinementResetTimer = null;
    this.transcriptFeed?.dispose();
    this.transcriptFeed = null;
    void this.activeSession?.stop();
    this.activeSession = null;
    this.player.cleanup();
    this.listeners.clear();
    this.refinementListeners.clear();
  }

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;
    const reqId = message.requestId ?? null;

    switch (message.type) {
      case 'Ready':
        this.emitHydrate(reqId);
        break;
      case 'SelectCourse':
        this.store.selectCourse(message.payload.courseId);
        this.emitHydrate(reqId);
        break;
      case 'SaveCourse':
        this.store.saveCourse(message.payload);
        this.emitHydrate(reqId);
        break;
      case 'DeleteCourse':
        for (const lecId of this.store.deleteCourse(message.payload.courseId)) {
          if (this.recordingLectureId === lecId) void this.stopRecordingSession(lecId, false);
          if (this.refinementStatus.lectureId === lecId) {
            this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
          }
          this.synthesis.clearLecture(lecId);
          void deletePcAudioBlob(lecId);
        }
        this.emitHydrate(reqId);
        break;
      case 'SelectLecture':
        if (this.store.selectLecture(message.payload.lectureId)) this.emitHydrate(reqId);
        break;
      case 'DeleteLecture': {
        const lecId = message.payload.lectureId;
        if (this.recordingLectureId === lecId) void this.stopRecordingSession(lecId, false);
        if (this.refinementStatus.lectureId === lecId) {
          this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        }
        this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
        this.synthesis.clearLecture(lecId);
        this.store.deleteLecture(lecId);
        void deletePcAudioBlob(lecId);
        this.emitHydrate(reqId);
        break;
      }
      case 'StartLecture':
        void this.handleStartLecture(message.payload.courseId, message.payload.title ?? null, reqId);
        break;
      case 'PauseLecture':
        this.handlePauseLecture(message.payload.lectureId);
        break;
      case 'ResumeLecture':
        void this.handleResumeLecture(message.payload.lectureId);
        break;
      case 'StopLecture':
        void this.stopRecordingSession(message.payload.lectureId, true);
        break;
      case 'UserEditBlock': {
        const mutations = this.store.applyUserEditBlock(message.payload);
        if (mutations.length > 0) this.emitPatch(message.payload.lectureId, mutations);
        break;
      }
      case 'UserCreateBlock': {
        const mutations = this.store.applyUserCreateBlock(message.payload);
        if (mutations.length > 0) this.emitPatch(message.payload.lectureId, mutations);
        break;
      }
      case 'UserDeleteBlock': {
        const blocks = this.store
          .getBlocks(message.payload.lectureId)
          .filter((b) => b.id !== message.payload.blockId);
        this.store.setBlocks(message.payload.lectureId, blocks);
        this.emitHydrate(null);
        break;
      }
      case 'SeekAudio': {
        const lec = this.store.getLectures().find((l) => l.id === message.payload.lectureId);
        void this.player.seek(
          message.payload.lectureId,
          message.payload.positionMs,
          lec?.durationMs ?? 60_000,
        );
        break;
      }
      case 'TogglePlayPause': {
        const activeId = this.store.getActiveLectureId();
        const targetId =
          message.payload.lectureId === undefined ? activeId : message.payload.lectureId;
        const lec = this.store.getLectures().find((l) => l.id === (targetId || activeId));
        void this.player.togglePlayPause(targetId ?? null, activeId, lec?.durationMs ?? 60_000);
        break;
      }
      case 'SetPlaybackSpeed':
        this.player.setSpeed(message.payload.speed);
        break;
      case 'SearchQuery':
        this.emit({
          type: 'SearchResults',
          requestId: reqId,
          payload: { query: message.payload.query, hits: this.store.search(message.payload.query) },
        });
        break;
      case 'SaveSettings':
        this.store.saveSettings(message.payload.settings);
        this.emitHydrate(reqId);
        break;
      case 'TestConnection': {
        void this.aiClient
          .testConnection(message.payload.settings ?? this.store.getSettings())
          .then((payload) => {
            this.emit({ type: 'TestConnectionResult', requestId: reqId, payload });
          });
        break;
      }
      case 'SetTheme':
        this.store.saveSettings({ ...this.store.getSettings(), theme: message.payload.theme });
        this.emitHydrate(reqId);
        break;
      case 'ExportMarkdown': {
        const lecture = this.store.getLectures().find((l) => l.id === message.payload.lectureId);
        void exportPcLectureMarkdown(
          lecture,
          this.store.getBlocks(message.payload.lectureId),
          message.payload.mode,
        ).then((payload) => {
          this.emit({ type: 'ExportResult', requestId: null, payload });
        });
        break;
      }
      case 'SaveAnchor':
        break;
      case 'RequestPermissions':
        this.permissions = {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        };
        this.emitHydrate(reqId);
        break;
    }
  }

  private async handleStartLecture(
    courseId: string,
    title: string | null,
    requestId: string | null,
  ): Promise<void> {
    if (this.recordingLectureId) await this.stopRecordingSession(this.recordingLectureId, false);
    this.player.reset();
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;

    const lecture = this.store.createLecture(courseId, title);
    this.recordingLectureId = lecture.id;
    this.audioStatus = {
      lectureId: lecture.id,
      captureState: 'RECORDING',
      elapsedMs: 0,
      rmsDb: -54,
      pendingChunks: this.chunkQueue.length,
      isSilenced: false,
    };

    this.emitHydrate(requestId);
    this.emitAudioStatus();

    const settings = this.store.getSettings();
    // A client that cannot structure text keeps the plain audio path, so the
    // lecture still gets notes from a model that hears speech itself.
    const transcriptSource = this.aiClient.completeTextChunk
      ? pickTranscriptSource(settings, this.captureMode)
      : null;
    const transcriptFeed = transcriptSource
      ? createTranscriptFeed(transcriptSource, settings, {
          language: readStoredTranscriptLanguage(),
          isActive: () =>
            this.recordingLectureId === lecture.id &&
            this.audioStatus.captureState === 'RECORDING',
          getElapsedMs: () => this.audioStatus.elapsedMs,
          onText: ({ text, startMs, endMs }) => {
            // Accept live speech, and also the last words of a lecture that has
            // just stopped and is still flushing its clips.
            const owned =
              this.recordingLectureId === lecture.id ||
              this.drainingTranscriptLectureId === lecture.id;
            if (!owned) return;
            const inFlight = this.drainingQueue ? 1 : 0;
            enqueueTranscriptChunk(this.chunkQueue, lecture.id, { text, startMs, endMs }, inFlight);
            this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
            this.emitAudioStatus();
            void this.drainChunkQueue();
          },
          onError: (message) => this.emitToast(false, message),
        })
      : null;
    this.transcriptFeed = transcriptFeed;

    const initialPrefs = this.readStudioPreferences();
    const session = this.audioSessionFactory({
      captureMode: this.captureMode,
      capturePace: initialPrefs.capturePace,
      getMicSensitivity: () => this.readStudioPreferences().micSensitivity,
      isDenoiseEnabled: () => this.readStudioPreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview || Boolean(transcriptFeed?.onSpeechText),
      onSpeechResult: transcriptFeed?.onSpeechText
        ? (text, isFinal) => transcriptFeed.onSpeechText?.(text, isFinal)
        : undefined,
      speechLanguage: readStoredTranscriptLanguage(),
      onLevel: (rmsDb, elapsedMs) => {
        if (this.recordingLectureId !== lecture.id) return;
        this.audioStatus = {
          ...this.audioStatus,
          elapsedMs,
          rmsDb,
          pendingChunks: this.chunkQueue.length,
        };
        this.emitAudioStatus();
      },
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        // When the server transcribes the audio, the clip becomes text before
        // it reaches the note model; otherwise the clip itself is the request.
        if (transcriptFeed) {
          transcriptFeed.onChunk({ wavBytes, startMs, endMs });
          return;
        }
        this.chunkQueue.push({ lectureId: lecture.id, wavBytes, startMs, endMs, retries: 0 });
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        if (silenceMs < 5000) return;
        if (this.lastConsolidationAtMs > 0 && Date.now() - this.lastConsolidationAtMs < PASS2_COOLDOWN_MS) {
          return;
        }
        if (this.drainingQueue || this.consolidating) {
          this.pendingIdleConsolidationLectureId = lecture.id;
        } else {
          void this.tryIdleConsolidation(lecture.id, 3);
        }
      },
      onInterimSpeech: (interimText) => {
        if (this.recordingLectureId !== lecture.id || this.audioStatus.captureState !== 'RECORDING') {
          return;
        }
        if (Date.now() < this.sseCaptionLockUntilMs) return;
        const cleaned = interimText.replace(/\s+/g, ' ').trim();
        if (!cleaned) return;
        this.emit({
          type: 'LiveTranscript',
          requestId: null,
          payload: { lectureId: lecture.id, text: cleaned, timestampMs: this.audioStatus.elapsedMs },
        });
      },
      onMicError: (msg) => {
        this.permissions = { ...this.permissions, microphoneGranted: false };
        this.transcriptFeed?.dispose();
        this.transcriptFeed = null;
        this.audioStatus = { ...this.audioStatus, captureState: 'IDLE', lectureId: null };
        this.store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: Date.now() });
        this.recordingLectureId = null;
        this.emitHydrate(null);
        this.emitToast(false, msg);
      },
    });

    this.activeSession = session;
    try {
      await session.start();
      this.permissions = { ...this.permissions, microphoneGranted: true };
    } catch {
      this.activeSession = null;
      this.transcriptFeed?.dispose();
      this.transcriptFeed = null;
    }
  }

  private handlePauseLecture(lectureId: string): void {
    if (this.recordingLectureId !== lectureId) return;
    this.transcriptFeed?.flush(this.audioStatus.elapsedMs);
    this.activeSession?.pause();
    this.store.updateLecture(lectureId, { status: 'PAUSED', durationMs: this.audioStatus.elapsedMs });
    this.audioStatus = { ...this.audioStatus, captureState: 'PAUSED', rmsDb: -60 };
    this.emitAudioStatus();
    this.emitHydrate(null);
  }

  private async handleResumeLecture(lectureId: string): Promise<void> {
    if (this.recordingLectureId !== lectureId || !this.activeSession) return;
    await this.activeSession.resume();
    this.store.updateLecture(lectureId, { status: 'RECORDING' });
    this.audioStatus = { ...this.audioStatus, captureState: 'RECORDING', isSilenced: false };
    this.emitAudioStatus();
    this.emitHydrate(null);
  }

  private async stopRecordingSession(lectureId: string, consolidateAtEnd: boolean): Promise<void> {
    const elapsed = this.audioStatus.elapsedMs;
    const session = this.activeSession;
    const ownsLecture = this.recordingLectureId === lectureId;
    const feed = ownsLecture ? this.transcriptFeed : null;
    // Leave capture at once so the shell and any follow-up action see the
    // lecture stopped without waiting for the recorder to close. The feed is
    // drained below and its late text is still accepted for this lecture.
    this.activeSession = null;
    if (ownsLecture) {
      this.transcriptFeed = null;
      this.drainingTranscriptLectureId = lectureId;
    }
    if (this.recordingLectureId === lectureId) this.recordingLectureId = null;
    if (this.pendingIdleConsolidationLectureId === lectureId) {
      this.pendingIdleConsolidationLectureId = null;
    }

    const blob = session ? await session.stop() : null;
    if (blob && blob.size > 0) await savePcAudioBlob(lectureId, blob);

    if (ownsLecture && feed) {
      // The recorded clips are all in by now. Let the ones still being read
      // finish and hand their text to the queue, so the last words become notes.
      try {
        await feed.drain(Math.max(elapsed, this.audioStatus.elapsedMs));
      } finally {
        feed.dispose();
        this.drainingTranscriptLectureId = null;
      }
    }

    this.store.updateLecture(lectureId, {
      status: 'COMPLETED',
      endedAt: Date.now(),
      durationMs: Math.max(elapsed, 1000),
    });
    this.audioStatus = {
      lectureId: null,
      captureState: 'IDLE',
      elapsedMs: 0,
      rmsDb: -60,
      pendingChunks: this.chunkQueue.length,
      isSilenced: false,
    };
    this.emitAudioStatus();
    this.emitHydrate(null);

    if (consolidateAtEnd) {
      if (this.drainingQueue || this.chunkQueue.length > 0) {
        this.setRefinementStatus({
          lectureId,
          phase: 'finishing_audio',
          label: 'Finishing last audio...',
          progress: 20,
        });
      }
      await this.drainChunkQueue();
      if (this.activeConsolidation) await this.activeConsolidation;
      const prefs = this.readStudioPreferences();
      if (prefs.finalReviewDepth !== 'off') {
        await this.runMasterReviewPass(lectureId, prefs, false);
      } else {
        await this.tryIdleConsolidation(lectureId, 1, 0);
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }
    }
  }

  async polishLecture(lectureId: string): Promise<boolean> {
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId ||
      (this.consolidating && !this.activeConsolidation)
    ) {
      return false;
    }
    if (this.activeConsolidation) await this.activeConsolidation;
    return this.runMasterReviewPass(lectureId, this.readStudioPreferences(), true);
  }

  private async runMasterReviewPass(
    lectureId: string,
    prefs: NoteCapturePreferences,
    emitToastResult: boolean,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const hasMutable = this.store
      .getBlocks(lectureId)
      .some((b) => b.status !== 'retracted' && b.status !== 'user_locked');
    if (!hasMutable) {
      if (emitToastResult) this.emitToast(true, 'Notes are already clean.');
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      return false;
    }

    this.consolidating = true;
    this.audioStatus = { ...this.audioStatus, pendingChunks: Math.max(1, this.chunkQueue.length) };
    this.emitAudioStatus();
    this.setRefinementStatus({
      lectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 15,
    });

    let updated = 0;
    const task = (async () => {
      updated = await this.synthesis.runMasterReview({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getSettings(),
        preferences: prefs,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        isCancelled: () => this.disposed,
        onProgress: (progress) => {
          if (!this.disposed) {
            const nextProgress = Math.max(this.refinementStatus.progress, progress);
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
        progress: 100,
      });
      if (emitToastResult) {
        this.emitToast(true, updated > 0 ? 'Notes polished.' : 'Notes are already clean.');
      }
      return updated > 0;
    } catch {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      if (emitToastResult) this.emitToast(false, 'Could not polish notes right now.');
      return false;
    } finally {
      this.consolidating = false;
      this.activeConsolidation = null;
      this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
      this.emitAudioStatus();
    }
  }

  async rebuildLectureFromAudio(lectureId: string): Promise<boolean> {
    if (this.consolidating || this.drainingQueue || this.recordingLectureId || this.disposed) {
      return false;
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;

    this.consolidating = true;
    try {
      const blob = await loadPcAudioBlob(lectureId);
      if (!blob || blob.size === 0) {
        this.emitToast(false, 'No saved audio found for this lecture.');
        return false;
      }

      const decoded = await decodeSavedAudioToSpeechChunks(blob);
      if (!decoded.ok) {
        this.emitToast(
          false,
          decoded.reason === 'too_short'
            ? 'Recorded audio is too short to rebuild notes.'
            : 'No clear speech detected in the saved recording.',
        );
        return false;
      }

      const lockedBlocks = this.store
        .getBlocks(lectureId)
        .filter((b) => b.status === 'user_locked');
      this.store.setBlocks(lectureId, lockedBlocks);
      this.emitHydrate(null);

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      await this.synthesis.rebuildFromSpeechChunks({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getSettings(),
        preferences: this.readStudioPreferences(),
        speechChunks: decoded.chunks,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        onPendingChunksChange: (pendingChunks) => {
          this.audioStatus = { ...this.audioStatus, pendingChunks };
          this.emitAudioStatus();
        },
        isCancelled: () => this.disposed,
      });

      this.emitToast(true, 'Notes rebuilt from audio.');
      return true;
    } finally {
      this.consolidating = false;
      this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
      this.emitAudioStatus();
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

      const settings = this.store.getSettings();
      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

      try {
        const result =
          chunk.text !== undefined
            ? await this.synthesis.processTranscriptChunk({
                lectureId: chunk.lectureId,
                glossaryHint: course?.glossaryHint ?? '',
                settings,
                preferences: this.readStudioPreferences(),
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
                preferences: this.readStudioPreferences(),
                getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
                wavBytes: chunk.wavBytes,
                startMs: chunk.startMs,
                endMs: chunk.endMs,
                shouldCommit: () => !this.disposed && this.chunkQueue[0] === headRef,
                onPartialTranscript: (display) => {
                  this.sseCaptionLockUntilMs = Date.now() + 1800;
                  this.emit({
                    type: 'LiveTranscript',
                    requestId: null,
                    payload: { lectureId: chunk.lectureId, text: display, timestampMs: chunk.endMs },
                  });
                },
              });

        if (!result.committed) {
          this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
          this.emitAudioStatus();
          continue;
        }

        if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
          this.sseCaptionLockUntilMs = Date.now() + 3500;
          this.emit({
            type: 'LiveTranscript',
            requestId: null,
            payload: {
              lectureId: chunk.lectureId,
              text: result.displayTranscript,
              timestampMs: chunk.endMs,
            },
          });
        }

        if (result.ops.length > 0) {
          this.commitSanitizedOps(chunk.lectureId, result.ops);
        }

        if (this.chunkQueue[0] === headRef) this.chunkQueue.splice(0, consumedCount);
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();

        const draftCount = this.store
          .getBlocks(chunk.lectureId)
          .filter((b) => b.status === 'draft').length;
        const isFirstConsolidation = this.lastConsolidationAtMs === 0;
        const cooledDown =
          isFirstConsolidation || Date.now() - this.lastConsolidationAtMs >= PASS2_COOLDOWN_MS;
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
          this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
          this.emitAudioStatus();
          continue;
        }
        if (err instanceof Error && err.message === 'Recorded audio clip was empty.') {
          this.chunkQueue.splice(0, consumedCount);
          this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
          this.emitAudioStatus();
          continue;
        }
        head.retries += 1;
        if (head.retries >= 3) {
          this.emitPatch(
            chunk.lectureId,
            this.store.insertAudioBookmark(chunk.lectureId, chunk.startMs, chunk.endMs),
          );
          this.chunkQueue.splice(0, consumedCount);
          this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
          this.emitAudioStatus();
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
        Date.now() - this.lastConsolidationAtMs >= PASS2_COOLDOWN_MS ||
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
      this.lastConsolidationAtMs = Date.now();
      if (this.refinementStatus.phase === 'idle') {
        this.setRefinementStatus({
          lectureId,
          phase: 'refining_window',
          label: 'Organizing recent notes...',
          progress: 45,
        });
      }
    }
    const task = (async () => {
      await this.synthesis.consolidateWindow({
        lectureId,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getSettings(),
        preferences: this.readStudioPreferences(),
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
      if (this.refinementStatus.phase === 'refining_window') {
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }
    }
  }

  private handleConsolidationStreamEvent(ev: ConsolidateStreamEvent): void {
    if (this.disposed) return;
    const current = this.refinementStatus;
    if (current.phase !== 'deep_review' && current.phase !== 'refining_window') return;

    const chars = Math.max(0, ev.chars);
    let targetProgress = current.progress;
    if (current.phase === 'deep_review') {
      targetProgress =
        ev.phase === 'thinking'
          ? Math.min(62, 18 + Math.round(44 * (1 - Math.exp(-chars / 2000))))
          : Math.min(94, 62 + Math.round(32 * (1 - Math.exp(-chars / 1000))));
    } else {
      targetProgress =
        ev.phase === 'thinking'
          ? Math.min(72, 48 + Math.round(24 * (1 - Math.exp(-chars / 1500))))
          : Math.min(94, 72 + Math.round(22 * (1 - Math.exp(-chars / 800))));
    }

    if (targetProgress > current.progress) {
      this.setRefinementStatus({
        ...current,
        progress: targetProgress,
      });
    }
  }

  private setRefinementStatus(status: RefinementStatus): void {
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    this.refinementStatus = status;
    if (status.phase === 'completed' && !this.disposed) {
      this.refinementResetTimer = setTimeout(() => {
        this.refinementResetTimer = null;
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }, 3500);
    }
    if (!this.disposed) {
      for (const listener of this.refinementListeners) listener(status);
    }
  }

  private commitSanitizedOps(lectureId: string, ops: SanitizedPcOp[]): void {
    if (ops.length === 0) return;
    const existing = this.store.getBlocks(lectureId);
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (lecture && /^Session \d+$/i.test(lecture.title.trim())) {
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
        this.emitHydrate(null);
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
    this.emitPatch(lectureId, mutations);
  }

  private emitPatch(lectureId: string, mutations: BlockDelta[]): void {
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: { lectureId, revision: this.store.getRevision(), mutations },
    });
  }

  private emitToast(ok: boolean, message: string): void {
    this.emit({
      type: 'ExportResult',
      requestId: null,
      payload: { ok, mode: 'clipboard', message },
    });
  }

  private emitAudioStatus(): void {
    this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
  }

  private emitHydrate(requestId: string | null): void {
    const activeLectureId = this.store.getActiveLectureId();
    const settings = this.store.getSettings();
    this.emit({
      type: 'HydrateState',
      requestId,
      payload: {
        courses: this.store.getCourses(),
        activeCourseId: this.store.getActiveCourseId(),
        lectures: this.store.getLectures(),
        activeLectureId,
        blocks: this.store.getBlocks(activeLectureId).filter((b) => b.status !== 'retracted'),
        revision: this.store.getRevision(),
        theme: settings.theme,
        settings,
        audioStatus: this.audioStatus,
        permissions: this.permissions,
      },
    });
  }

  private emit(message: KotlinToWebMessage): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener(message);
  }
}
