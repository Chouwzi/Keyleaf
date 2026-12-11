import { exportPcLectureMarkdown } from '../../shared/noteFormatting';
import type { AudioCaptureMode, QaTurn, RefinementStatus, TransportPort } from '../transport';
import type {
  AudioStatusPayload,
  BlockDelta,
  KotlinToWebMessage,
  NoteBlock,
  WebToKotlinMessage,
} from '../types';
import { LiveSessionController } from './liveSessionController';
import { PcAiClient, type PcAiClientLike } from './pcAiPipeline';
import {
  type BrowserAudioSessionFactory,
  createRealBrowserAudioSession,
  PcAudioPlayerController,
} from './pcAudioEngine';
import {
  PcNotebookStore,
  readStoredStudioCapturePreferences,
  type StudioCapturePreferences,
} from './pcStorage';
import { runLiveLectureQaTurn, undoLiveLectureQaEdit } from './pcTutorChat';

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
  private readonly win: Window | undefined;
  private readonly clock: () => number;
  private readonly aiClient: PcAiClientLike;
  private readonly readStudioPreferences: () => StudioCapturePreferences;
  private readonly player: PcAudioPlayerController;
  private readonly sessionController: LiveSessionController;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();
  private readonly refinementListeners = new Set<(status: RefinementStatus) => void>();
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();

  private captureMode: AudioCaptureMode;
  private attachedPageHideWindow: Window | null = null;
  private disposed = false;
  private refinementStatus: RefinementStatus = {
    lectureId: null,
    phase: 'idle',
    label: '',
    progress: 0,
  };

  constructor(options: BrowserLiveAdapterOptions = {}) {
    const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.win = win;
    this.clock = options.clock ?? (() => Date.now());
    this.store = options.store ?? new PcNotebookStore();
    this.aiClient = options.aiClient ?? new PcAiClient();
    this.readStudioPreferences =
      options.getStudioPreferences ?? (() => readStoredStudioCapturePreferences());
    this.captureMode = win?.location?.search?.includes('meet=1') ? 'meeting' : 'mic';
    this.player = new PcAudioPlayerController((progress) => {
      this.emit({ type: 'PlaybackProgress', requestId: null, payload: progress });
    });

    this.sessionController = new LiveSessionController({
      store: this.store,
      audioSessionFactory: options.audioSessionFactory ?? createRealBrowserAudioSession,
      aiClient: this.aiClient,
      enableWebSpeechPreview: Boolean(options.enableWebSpeechPreview),
      clock: this.clock,
      sleep: options.sleep,
      delegate: {
        getCaptureMode: () => this.captureMode,
        getCapturePreferences: () => this.readStudioPreferences(),
        shouldKeepLocalAudio: () =>
          this.readStudioPreferences().saveLocalAudioBackup ??
          this.store.getPreferences().saveLocalAudioBackup,
        getRefinementProgressScale: () => 100,
        resetPlayer: () => this.player.reset(),
        onCaptureStateChanged: () => this.emitAudioStatus(),
        onCaptureTelemetry: () => this.emitAudioStatus(),
        onCapturePendingChange: (pendingChunks) => this.emitAudioStatus(pendingChunks),
        onNotebookReset: (requestId) => this.emitHydrate(requestId ?? null),
        onPlaybackReset: () => undefined,
        onBlockDeltas: (lectureId, _revision, mutations) => this.emitPatch(lectureId, mutations),
        onLectureListChanged: () => this.emitHydrate(null),
        onLiveCaption: (lectureId, text, timestampMs) => {
          this.emit({
            type: 'LiveTranscript',
            requestId: null,
            payload: { lectureId, text, timestampMs },
          });
        },
        onRefinementStatus: (status) => {
          this.refinementStatus = status;
          for (const listener of this.refinementListeners) {
            listener(status);
          }
        },
        onToast: (ok, message) => this.emitToast(ok, message),
        onCaptureError: (message) => this.emitToast(false, message),
        onPipelineNotice: (_code, userMessage) => this.emitToast(false, userMessage),
      },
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
    return this.sessionController.createBlankLecture(courseId, title);
  }

  importAudioFile(courseId: string, file: File): Promise<string | null> {
    return this.sessionController.importAudioFile(courseId, file);
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.sessionController.getAudioBlob(lectureId);
  }

  async polishLecture(lectureId: string): Promise<boolean> {
    const result = await this.sessionController.polishLecture(lectureId, {
      emitToastResult: true,
    });
    return result.status === 'done' ? result.updated : false;
  }

  async rebuildLectureFromAudio(lectureId: string): Promise<boolean> {
    const result = await this.sessionController.rebuildLectureFromAudio(lectureId);
    if (result.emitToast && !this.disposed) {
      this.emitToast(result.ok, result.message);
    }
    return result.ok;
  }

  askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]> {
    return runLiveLectureQaTurn({
      store: this.store,
      aiClient: this.aiClient,
      lectureId,
      question,
      recentTranscripts: this.sessionController.getRecentTranscripts(lectureId),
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
    this.sessionController.markStarted();
    if (
      this.win &&
      typeof this.win.addEventListener === 'function' &&
      this.attachedPageHideWindow !== this.win
    ) {
      if (this.attachedPageHideWindow) {
        this.attachedPageHideWindow.removeEventListener('pagehide', this.handleWindowPageHide);
      }
      this.attachedPageHideWindow = this.win;
      this.win.addEventListener('pagehide', this.handleWindowPageHide);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.attachedPageHideWindow) {
      this.attachedPageHideWindow.removeEventListener('pagehide', this.handleWindowPageHide);
      this.attachedPageHideWindow = null;
    }
    this.sessionController.dispose();
    this.player.cleanup();
    this.listeners.clear();
    this.refinementListeners.clear();
  }

  private readonly handleWindowPageHide = (): void => {
    this.sessionController.handlePageHide();
  };

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;
    const reqId = message.requestId ?? null;
    if (this.handleNotebookMessage(message, reqId)) return;
    if (this.handleCaptureOrPlaybackMessage(message, reqId)) return;
    this.handleSettingsOrUtilityMessage(message, reqId);
  }

  private handleNotebookMessage(message: WebToKotlinMessage, reqId: string | null): boolean {
    switch (message.type) {
      case 'Ready':
        this.emitHydrate(reqId);
        return true;
      case 'SelectCourse':
        this.store.selectCourse(message.payload.courseId);
        this.emitHydrate(reqId);
        return true;
      case 'SaveCourse':
        this.store.saveCourse(message.payload);
        this.emitHydrate(reqId);
        return true;
      case 'DeleteCourse':
        this.sessionController.cleanupDeletedLectures(
          this.store.deleteCourse(message.payload.courseId),
        );
        this.emitHydrate(reqId);
        return true;
      case 'SelectLecture':
        if (this.store.selectLecture(message.payload.lectureId)) this.emitHydrate(reqId);
        return true;
      case 'DeleteLecture':
        this.store.deleteLecture(message.payload.lectureId);
        this.sessionController.cleanupDeletedLecture(message.payload.lectureId);
        this.emitHydrate(reqId);
        return true;
      case 'UserEditBlock': {
        const mutations = this.store.applyUserEditBlock(message.payload);
        if (mutations.length > 0) this.emitPatch(message.payload.lectureId, mutations);
        return true;
      }
      case 'UserCreateBlock': {
        const mutations = this.store.applyUserCreateBlock(message.payload);
        if (mutations.length > 0) this.emitPatch(message.payload.lectureId, mutations);
        return true;
      }
      case 'UserDeleteBlock': {
        const blocks = this.store
          .getBlocks(message.payload.lectureId)
          .filter((b) => b.id !== message.payload.blockId);
        this.store.setBlocks(message.payload.lectureId, blocks);
        this.emitHydrate(null);
        return true;
      }
      default:
        return false;
    }
  }

  private handleCaptureOrPlaybackMessage(
    message: WebToKotlinMessage,
    reqId: string | null,
  ): boolean {
    switch (message.type) {
      case 'StartLecture':
        void this.handleStartLecture(message.payload.courseId, message.payload.title ?? null, reqId);
        return true;
      case 'PauseLecture':
        this.sessionController.pauseCapture(message.payload.lectureId);
        return true;
      case 'ResumeLecture':
        void this.handleResumeLecture(message.payload.lectureId);
        return true;
      case 'StopLecture':
        void this.sessionController.stopRecordingSession(message.payload.lectureId, true);
        return true;
      case 'SeekAudio': {
        const lec = this.store.getLectures().find((l) => l.id === message.payload.lectureId);
        void this.player.seek(
          message.payload.lectureId,
          message.payload.positionMs,
          lec?.durationMs ?? 60_000,
        );
        return true;
      }
      case 'TogglePlayPause': {
        const activeId = this.store.getActiveLectureId();
        const targetId =
          message.payload.lectureId === undefined ? activeId : message.payload.lectureId;
        const lec = this.store.getLectures().find((l) => l.id === (targetId || activeId));
        void this.player.togglePlayPause(targetId ?? null, activeId, lec?.durationMs ?? 60_000);
        return true;
      }
      case 'SetPlaybackSpeed':
        this.player.setSpeed(message.payload.speed);
        return true;
      default:
        return false;
    }
  }

  private handleSettingsOrUtilityMessage(
    message: WebToKotlinMessage,
    reqId: string | null,
  ): void {
    switch (message.type) {
      case 'SearchQuery':
        this.emit({
          type: 'SearchResults',
          requestId: reqId,
          payload: { query: message.payload.query, hits: this.store.search(message.payload.query) },
        });
        return;
      case 'SaveSettings':
        this.store.saveSettings(message.payload.settings);
        this.sessionController.resetPipelineRecoveryState(true);
        this.emitHydrate(reqId);
        return;
      case 'TestConnection':
        void this.aiClient
          .testConnection(message.payload.settings ?? this.store.getSettings())
          .then((payload) => {
            this.emit({ type: 'TestConnectionResult', requestId: reqId, payload });
          });
        return;
      case 'SetTheme':
        this.store.saveSettings({ ...this.store.getSettings(), theme: message.payload.theme });
        this.emitHydrate(reqId);
        return;
      case 'ExportMarkdown': {
        const lecture = this.store.getLectures().find((l) => l.id === message.payload.lectureId);
        void exportPcLectureMarkdown(
          lecture,
          this.store.getBlocks(message.payload.lectureId),
          message.payload.mode,
        ).then((payload) => {
          this.emit({ type: 'ExportResult', requestId: null, payload });
        });
        return;
      }
      case 'SaveAnchor':
        return;
      case 'RequestPermissions':
        this.sessionController.grantAllPermissions();
        this.emitHydrate(reqId);
        return;
    }
  }

  private async handleStartLecture(
    courseId: string,
    title: string | null,
    requestId: string | null,
  ): Promise<void> {
    try {
      const res = await this.sessionController.startCapture(courseId, title, requestId);
      if (!res.ok && !this.disposed) {
        this.emitToast(false, res.userMessage);
      }
    } catch {
      if (!this.disposed) {
        this.emitToast(false, 'Could not start recording right now.');
      }
    }
  }

  private async handleResumeLecture(lectureId: string): Promise<void> {
    try {
      const res = await this.sessionController.resumeCapture(lectureId);
      if (!res.ok && !this.disposed) {
        this.emitToast(false, res.userMessage);
      }
    } catch {
      if (!this.disposed) {
        this.emitToast(false, 'Could not start recording right now.');
      }
    }
  }

  private buildAudioStatus(pendingOverride?: number): AudioStatusPayload {
    const snap = this.sessionController.getCaptureSnapshot(pendingOverride);
    return {
      lectureId: snap.lectureId,
      captureState: snap.captureState,
      elapsedMs: snap.elapsedMs,
      rmsDb: snap.rmsDb,
      pendingChunks: snap.pendingChunks,
      isSilenced: snap.isSilenced,
    };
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

  private emitAudioStatus(pendingOverride?: number): void {
    this.emit({
      type: 'AudioStatus',
      requestId: null,
      payload: this.buildAudioStatus(pendingOverride),
    });
  }

  private emitHydrate(requestId: string | null): void {
    const activeLectureId = this.store.getActiveLectureId();
    const settings = this.store.getSettings();
    const snap = this.sessionController.getCaptureSnapshot();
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
        audioStatus: this.buildAudioStatus(),
        permissions: snap.permissions,
      },
    });
  }

  private emit(message: KotlinToWebMessage): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener(message);
  }
}
