import {
  exportPcLectureMarkdown,
  stripHeadingMarkdown,
  type NoteCapturePreferences,
} from '../../shared/noteFormatting';
import { validateImportedAudioFile } from '../audioImportValidation';
import type { AudioCaptureMode, QaTurn, RefinementStatus, TransportPort } from '../transport';
import type {
  AppSettings,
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
  mergeRebuildRollbackBlocks,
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
import { runLiveLectureQaTurn, undoLiveLectureQaEdit } from './pcTutorChat';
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
} from './pipelineRetry';

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;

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
}

export interface BrowserLiveAdapterOptions {
  store?: PcNotebookStore;
  audioSessionFactory?: BrowserAudioSessionFactory;
  aiClient?: PcAiClientLike;
  targetWindow?: Window;
  enableWebSpeechPreview?: boolean;
  getStudioPreferences?: () => StudioCapturePreferences;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class BrowserLiveAdapter implements TransportPort {
  private readonly store: PcNotebookStore;
  private readonly clock: () => number;
  private readonly sleeper: CancelableSleeper;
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
  private readonly drainRunner = createSingleFlightDrain();
  private consolidating = false;
  private consolidationKind: 'idle' | 'pass2' | 'master_review' | 'rebuild' = 'idle';
  private activeRebuildLectureId: string | null = null;
  private activeConsolidation: Promise<void> | null = null;
  private lastConsolidationAtMs = 0;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;
  private disposed = false;
  private refinementResetTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly recovery = new PipelineRecoveryTracker(() => this.clock());

  private get drainingQueue(): boolean {
    return this.drainRunner.active;
  }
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
    this.clock = options.clock ?? (() => Date.now());
    this.sleeper = createCancelableSleeper(options.sleep);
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
        endedAt: this.clock(),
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
      void this.rebuildLectureFromAudio(lecture.id).catch(() => {});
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
    this.sleeper.cancel();
    this.recovery.reset();
    if (this.refinementResetTimer) clearTimeout(this.refinementResetTimer);
    this.refinementResetTimer = null;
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
          if (this.activeRebuildLectureId === lecId) this.sleeper.wake();
          if (this.recordingLectureId === lecId) void this.stopRecordingSession(lecId, false);
          if (this.refinementStatus.lectureId === lecId) {
            this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
          }
          this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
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
        if (this.activeRebuildLectureId === lecId) this.sleeper.wake();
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
        this.resetPipelineRecoveryState(true);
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
    const isRebuilding = (): boolean => this.consolidationKind === 'rebuild';
    if (isRebuilding()) {
      this.emitToast(false, 'Cannot start recording while rebuilding notes.');
      return;
    }
    if (this.recordingLectureId) {
      await this.stopRecordingSession(this.recordingLectureId, false);
      if (isRebuilding()) {
        this.emitToast(false, 'Cannot start recording while rebuilding notes.');
        return;
      }
    }
    this.player.reset();
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;
    this.resetPipelineRecoveryState(true);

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

    const initialPrefs = this.readStudioPreferences();
    const session = this.audioSessionFactory({
      captureMode: this.captureMode,
      capturePace: initialPrefs.capturePace,
      getMicSensitivity: () => this.readStudioPreferences().micSensitivity,
      isDenoiseEnabled: () => this.readStudioPreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview,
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
        this.chunkQueue.push({ lectureId: lecture.id, wavBytes, startMs, endMs, retries: 0 });
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();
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
        if (this.recordingLectureId !== lecture.id || this.audioStatus.captureState !== 'RECORDING') {
          return;
        }
        if (this.clock() < this.sseCaptionLockUntilMs) return;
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
        this.audioStatus = { ...this.audioStatus, captureState: 'IDLE', lectureId: null };
        this.store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: this.clock() });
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
    }
  }

  private handlePauseLecture(lectureId: string): void {
    if (this.recordingLectureId !== lectureId) return;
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
    this.activeSession = null;
    if (this.recordingLectureId === lectureId) this.recordingLectureId = null;
    if (this.pendingIdleConsolidationLectureId === lectureId) {
      this.pendingIdleConsolidationLectureId = null;
    }

    const blob = session ? await session.stop() : null;
    if (blob && blob.size > 0) await savePcAudioBlob(lectureId, blob);

    this.store.updateLecture(lectureId, {
      status: 'COMPLETED',
      endedAt: this.clock(),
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
          this.refinementStatus.lectureId === lectureId &&
          this.refinementStatus.phase === 'finishing_audio'
        ) {
          this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        }
        return;
      }
      if (this.getOpenCircuitBreaker(this.store.getSettings())) {
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
        return;
      }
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
      this.consolidationKind === 'rebuild' ||
      this.consolidationKind === 'master_review' ||
      (this.consolidating && !this.activeConsolidation)
    ) {
      return false;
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
      return false;
    }
    return this.runMasterReviewPass(lectureId, this.readStudioPreferences(), true);
  }

  private async runMasterReviewPass(
    lectureId: string,
    prefs: NoteCapturePreferences,
    emitToastResult: boolean,
  ): Promise<boolean> {
    if (this.disposed || this.consolidating) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    if (!hasMutableLectureBlocks(this.store.getBlocks(lectureId))) {
      if (emitToastResult) this.emitToast(true, 'Notes are already clean.');
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      return false;
    }

    this.consolidating = true;
    this.consolidationKind = 'master_review';
    let resolveConsolidation!: () => void;
    this.activeConsolidation = new Promise<void>((resolve) => {
      resolveConsolidation = resolve;
    });
    this.audioStatus = { ...this.audioStatus, pendingChunks: Math.max(1, this.chunkQueue.length) };
    this.emitAudioStatus();
    this.setRefinementStatus({
      lectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 15,
    });

    try {
      const updated = await this.synthesis.runMasterReview({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getSettings(),
        preferences: prefs,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => {
          this.commitSanitizedOps(lectureId, ops);
        },
        isCancelled: () =>
          this.disposed || !this.store.getLectures().some((l) => l.id === lectureId),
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
    } catch (err) {
      this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      if (emitToastResult) {
        const classified = classifyPipelineError(err);
        this.emitToast(false, classified.userMessage || 'Could not polish notes right now.');
      }
      return false;
    } finally {
      this.consolidating = false;
      this.consolidationKind = 'idle';
      this.activeConsolidation = null;
      resolveConsolidation();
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
    this.consolidationKind = 'rebuild';
    this.activeRebuildLectureId = lectureId;
    let resolveConsolidation!: () => void;
    this.activeConsolidation = new Promise<void>((resolve) => {
      resolveConsolidation = resolve;
    });
    try {
      const blob = await loadPcAudioBlob(lectureId);
      if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) {
        return false;
      }
      if (!blob || blob.size === 0) {
        this.emitToast(false, 'No saved audio found for this lecture.');
        return false;
      }

      const decoded = await decodeSavedAudioToSpeechChunks(blob);
      if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) {
        return false;
      }
      if (!decoded.ok) {
        this.emitToast(
          false,
          decoded.reason === 'too_short'
            ? 'Recorded audio is too short to rebuild notes.'
            : 'No clear speech detected in the saved recording.',
        );
        return false;
      }

      const previousBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
      const lockedBlocks = previousBlocks.filter((b) => b.status === 'user_locked');
      this.store.setBlocks(lectureId, lockedBlocks);
      this.emitHydrate(null);

      let committedOps = 0;
      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      let reviewFailed = false;
      const summary = await this.synthesis.rebuildFromSpeechChunks({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getSettings(),
        getSettings: () => this.store.getSettings(),
        preferences: this.readStudioPreferences(),
        speechChunks: decoded.chunks,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => {
          committedOps += this.commitSanitizedOps(lectureId, ops);
        },
        onPendingChunksChange: (pendingChunks) => {
          this.audioStatus = { ...this.audioStatus, pendingChunks };
          this.emitAudioStatus();
        },
        onReviewError: () => {
          reviewFailed = true;
        },
        sleep: (ms) => this.sleeper.sleep(ms),
        isCancelled: () =>
          this.disposed || !this.store.getLectures().some((l) => l.id === lectureId),
      });

      if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) {
        return false;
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
          this.emitHydrate(null);
        }
        this.emitToast(false, classified.userMessage || 'Could not rebuild notes right now.');
        return false;
      }

      this.emitToast(
        true,
        reviewFailed
          ? 'Notes rebuilt from audio, but final organization could not finish.'
          : 'Notes rebuilt from audio.',
      );
      return true;
    } finally {
      this.consolidating = false;
      this.consolidationKind = 'idle';
      this.activeRebuildLectureId = null;
      this.activeConsolidation = null;
      resolveConsolidation();
      this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
      this.emitAudioStatus();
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
    this.emitToast(false, classified.userMessage);
  }

  private syncPendingAudioStatus(): void {
    this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
    this.emitAudioStatus();
  }

  private bookmarkAndDropChunk(chunk: QueuedAudioChunk, consumedCount: number): void {
    this.emitPatch(
      chunk.lectureId,
      this.store.insertAudioBookmark(chunk.lectureId, chunk.startMs, chunk.endMs),
    );
    this.chunkQueue.splice(0, consumedCount);
    this.syncPendingAudioStatus();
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
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();
        continue;
      }

      const settings = this.store.getSettings();
      const configFingerprint = buildAiConfigFingerprint(settings);
      if (this.getOpenCircuitBreaker(settings)) {
        this.bookmarkAndDropChunk(chunk, consumedCount);
        continue;
      }

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

      try {
        const result = await this.synthesis.processAudioChunk({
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
            this.sseCaptionLockUntilMs = this.clock() + 1800;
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

        this.recovery.reset();

        if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
          this.sseCaptionLockUntilMs = this.clock() + 3500;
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
        const outcome = await handleQueuedChunkFailure({
          err,
          isDisposed: () => this.disposed,
          chunkQueue: this.chunkQueue,
          headRef,
          chunk,
          consumedCount,
          configFingerprint,
          getSettings: () => this.store.getSettings(),
          recovery: this.recovery,
          clock: this.clock,
          sleeper: this.sleeper,
          onPendingChanged: () => this.syncPendingAudioStatus(),
          onEmptyDropped: () => this.syncPendingAudioStatus(),
          onBookmarkAndDrop: (item, count) => this.bookmarkAndDropChunk(item, count),
          onEmitNotice: (classified, fp) => this.emitPipelineNoticeOnce(classified, fp),
        });
        if (outcome === 'break') break;
      }
    }

    if (this.disposed) return;
    const followUp = selectPostDrainPass2(
      this.pendingIdleConsolidationLectureId,
      lastProcessedLectureId,
      this.recordingLectureId,
      (id) => this.store.getBlocks(id),
      this.lastConsolidationAtMs,
      this.clock(),
    );
    if (!followUp) return;
    if (followUp.clearDeferred) this.pendingIdleConsolidationLectureId = null;
    void this.tryIdleConsolidation(
      followUp.lectureId,
      followUp.minDrafts,
      followUp.excludeTrailingCount,
    );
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
    const activeSettings = this.store.getSettings();
    if (this.getOpenCircuitBreaker(activeSettings)) return;
    const targetLecture = this.store.getLectures().find((item) => item.id === lectureId);
    if (!targetLecture) return;
    const parentCourse = this.store.getCourses().find((item) => item.id === targetLecture.courseId);

    this.consolidating = true;
    this.consolidationKind = 'pass2';
    const clearRefiningIfActive = () => {
      if (this.refinementStatus.phase === 'refining_window') {
        this.setRefinementStatus({ lectureId: null, phase: 'idle', label: '', progress: 0 });
      }
    };
    await runIdleConsolidationTask({
      lectureId,
      minDrafts,
      excludeTrailingCount,
      settings: activeSettings,
      preferences: this.readStudioPreferences(),
      glossaryHint: parentCourse?.glossaryHint ?? '',
      getBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops: SanitizedPcOp[]) => this.commitSanitizedOps(lectureId, ops),
      isCancelled: () =>
        this.disposed || !this.store.getLectures().some((item) => item.id === lectureId),
      consolidateWindow: (args) => this.synthesis.consolidateWindow(args),
      setActive: (active) => {
        this.activeConsolidation = active;
      },
      onMarkStarted: () => {
        this.lastConsolidationAtMs = this.clock();
        if (this.refinementStatus.phase === 'idle') {
          this.setRefinementStatus({
            lectureId,
            phase: 'refining_window',
            label: 'Organizing recent notes...',
            progress: 45,
          });
        }
      },
      onCleanup: () => {
        this.consolidating = false;
        this.consolidationKind = 'idle';
        this.activeConsolidation = null;
        clearRefiningIfActive();
      },
    });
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

  private commitSanitizedOps(lectureId: string, ops: SanitizedPcOp[]): number {
    if (ops.length === 0) return 0;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return 0;
    const existing = this.store.getBlocks(lectureId);
    if (/^Session \d+$/i.test(lecture.title.trim())) {
      const headingMd = inferHeadingTitleCandidate(existing, ops);
      const cleanTitle = headingMd ? stripHeadingMarkdown(headingMd).slice(0, 72).trim() : '';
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
    if (mutations.length === 0) return 0;
    this.store.setBlocks(lectureId, blocks);
    this.emitPatch(lectureId, mutations);
    return mutations.length;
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
