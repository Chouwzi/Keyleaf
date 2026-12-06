import type { AudioCaptureMode, QaTurn, TransportPort } from '../transport';
import type {
  AudioStatusPayload, BlockDelta, KotlinToWebMessage, NoteBlock, PermissionStatus, WebToKotlinMessage,
} from '../types';
import {
  buildLiveSystemPrompt, buildLiveUserContext, parseAiPatchJson, PcAiClient, type PcAiClientLike,
  sanitizeAiOps, type SanitizedPcOp, stitchOverlappingTranscript,
} from './pcAiPipeline';
import {
  type BrowserAudioSession, type BrowserAudioSessionFactory, createRealBrowserAudioSession,
} from './pcAudioEngine';
import { FactCoverageLedger } from './pcCoverageLedger';
import { rebuildLectureFromSavedAudio, type RefinerCallbacks, runWindowedConsolidation } from './pcLectureRefiner';
import { applySanitizedOpsToBlocks, exportPcLectureMarkdown, PcAudioPlayerController } from './pcMediaAndExport';
import { deletePcAudioBlob, PcNotebookStore, savePcAudioBlob } from './pcStorage';
import { debugLog } from './pcDebugLog';
import { runLiveLectureQaTurn } from './pcTutorChat';
import {
  buildTranscriptSystemPrompt, buildTranscriptUserContext, coalesceTextChunk, noteParsed, createTranscriptFeed, pickTranscriptSource, type TranscriptFeed,
} from './pcTranscriptMode';

interface QueuedAudioChunk {
  lectureId: string; wavBytes: Uint8Array; startMs: number; endMs: number; retries: number; text?: string;
}

export interface BrowserLiveAdapterOptions {
  store?: PcNotebookStore; audioSessionFactory?: BrowserAudioSessionFactory;
  aiClient?: PcAiClientLike; targetWindow?: Window;
}

function findHeadingTitleCandidate(existing: NoteBlock[], ops: SanitizedPcOp[]): string | null {
  const existingHeading = existing.find((b) => b.status !== 'retracted' && (b.type === 'h1' || b.type === 'h2'));
  if (existingHeading) return existingHeading.contentMd;
  for (const op of ops) {
    if ((op.kind === 'append' || op.kind === 'insert_after' || op.kind === 'update') && (op.type === 'h1' || op.type === 'h2')) {
      return op.contentMd;
    }
    if (op.kind === 'replace' && (op.replacement.type === 'h1' || op.replacement.type === 'h2')) return op.replacement.contentMd;
  }
  return null;
}

export class BrowserLiveAdapter implements TransportPort {
  private readonly store: PcNotebookStore;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly player: PcAudioPlayerController;
  private readonly coverageLedger = new FactCoverageLedger();
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();

  private activeSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private captureMode: AudioCaptureMode;
  private chunkQueue: QueuedAudioChunk[] = [];
  private drainingQueue = false;
  private consolidating = false;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;
  private disposed = false;
  private transcriptFeed: TranscriptFeed | null = null;
  private readonly recentTranscripts = new Map<string, string[]>();
  private readonly lastChunkFinalTranscript = new Map<string, string>();

  private permissions: PermissionStatus = {
    microphoneGranted: true, notificationsGranted: true, batteryUnrestricted: true,
  };

  private audioStatus: AudioStatusPayload = {
    lectureId: null, captureState: 'IDLE', elapsedMs: 0, rmsDb: -60, pendingChunks: 0, isSilenced: false,
  };

  constructor(options: BrowserLiveAdapterOptions = {}) {
    const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.store = options.store ?? new PcNotebookStore();
    this.audioSessionFactory = options.audioSessionFactory ?? createRealBrowserAudioSession;
    this.aiClient = options.aiClient ?? new PcAiClient();
    this.captureMode = win?.location?.search?.includes('meet=1') ? 'meeting' : 'mic';
    this.player = new PcAudioPlayerController((progress) => {
      this.emit({ type: 'PlaybackProgress', requestId: null, payload: progress });
    });
  }

  supportsMeetingAudio(): boolean { return true; }
  getCaptureMode(): AudioCaptureMode { return this.captureMode; }
  setCaptureMode(mode: AudioCaptureMode): void { this.captureMode = mode; }
  supportsLectureQa(): boolean { return true; }
  getLectureQaTurns(lectureId: string): QaTurn[] { return this.store.getQaTurns(lectureId); }
  clearLectureQa(lectureId: string): void { this.store.clearQaTurns(lectureId); }

  askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]> {
    return runLiveLectureQaTurn({
      store: this.store,
      aiClient: this.aiClient,
      lectureId,
      question,
      recentTranscripts: this.recentTranscripts.get(lectureId) ?? [],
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
    void this.activeSession?.stop();
    this.activeSession = null;
    this.player.cleanup();
    this.listeners.clear();
  }

  send(message: WebToKotlinMessage): void {
    if (this.disposed) return;
    const reqId = message.requestId ?? null;

    switch (message.type) {
      case 'Ready': this.emitHydrate(reqId); break;
      case 'SelectCourse': this.store.selectCourse(message.payload.courseId); this.emitHydrate(reqId); break;
      case 'SaveCourse': this.store.saveCourse(message.payload); this.emitHydrate(reqId); break;
      case 'DeleteCourse':
        for (const lecId of this.store.deleteCourse(message.payload.courseId)) {
          if (this.recordingLectureId === lecId) void this.stopRecordingSession(lecId, false);
          this.recentTranscripts.delete(lecId);
          this.lastChunkFinalTranscript.delete(lecId);
          this.coverageLedger.clearLecture(lecId);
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
        this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
        this.recentTranscripts.delete(lecId);
        this.lastChunkFinalTranscript.delete(lecId);
        this.coverageLedger.clearLecture(lecId);
        this.store.deleteLecture(lecId);
        void deletePcAudioBlob(lecId);
        this.emitHydrate(reqId);
        break;
      }
      case 'StartLecture':
        void this.handleStartLecture(message.payload.courseId, message.payload.title ?? null, reqId);
        break;
      case 'PauseLecture': this.handlePauseLecture(message.payload.lectureId); break;
      case 'ResumeLecture': void this.handleResumeLecture(message.payload.lectureId); break;
      case 'StopLecture': void this.stopRecordingSession(message.payload.lectureId, true); break;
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
        void this.player.seek(message.payload.lectureId, message.payload.positionMs, lec?.durationMs ?? 60_000);
        break;
      }
      case 'TogglePlayPause': {
        const activeId = this.store.getActiveLectureId();
        const targetId = message.payload.lectureId === undefined ? activeId : message.payload.lectureId;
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
        const targetSettings = message.payload.settings ?? this.store.getSettings();
        void this.aiClient.testConnection(targetSettings).then((payload) => {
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
        const blocks = this.store.getBlocks(message.payload.lectureId);
        void exportPcLectureMarkdown(lecture, blocks, message.payload.mode).then((payload) => {
          this.emit({ type: 'ExportResult', requestId: null, payload });
        });
        break;
      }
      case 'SaveAnchor': break;
      case 'RequestPermissions':
        this.permissions = { microphoneGranted: true, notificationsGranted: true, batteryUnrestricted: true };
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

    const lecture = this.store.createLecture(courseId, title);
    this.recordingLectureId = lecture.id;
    this.transcriptFeed?.dispose();
    const source = pickTranscriptSource(this.store.getSettings(), this.captureMode);
    const feed = source
      ? createTranscriptFeed(source, this.store.getSettings(), {
          isActive: () => this.recordingLectureId === lecture.id && this.audioStatus.captureState === 'RECORDING',
          getElapsedMs: () => this.audioStatus.elapsedMs,
          onError: (msg) => this.emitToast(false, msg),
          onText: (text, startMs, endMs) => {
            if (!coalesceTextChunk(this.chunkQueue, lecture.id, text, endMs, this.drainingQueue ? 1 : 0)) {
              this.chunkQueue.push({ lectureId: lecture.id, wavBytes: new Uint8Array(0), startMs, endMs, retries: 0, text });
            }
            this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
            this.emitAudioStatus();
            void this.drainChunkQueue();
          },
        })
      : null;
    this.transcriptFeed = feed;
    debugLog('lecture.start', { captureMode: this.captureMode, source, model: this.store.getSettings().liveModel, baseUrl: this.store.getSettings().baseUrl });
    this.audioStatus = {
      lectureId: lecture.id, captureState: 'RECORDING', elapsedMs: 0, rmsDb: -54,
      pendingChunks: this.chunkQueue.length, isSilenced: false,
    };

    this.emitHydrate(requestId);
    this.emitAudioStatus();

    const session = this.audioSessionFactory({
      captureMode: this.captureMode,
      onLevel: (rmsDb, elapsedMs) => {
        if (this.recordingLectureId !== lecture.id) return;
        this.audioStatus = { ...this.audioStatus, elapsedMs, rmsDb, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();
      },
      onSpeechText: feed?.onSpeechText,
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        if (feed) { feed.onChunk({ wavBytes, startMs, endMs }); return; }
        this.chunkQueue.push({ lectureId: lecture.id, wavBytes, startMs, endMs, retries: 0 });
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emitAudioStatus();
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        if (silenceMs < 5000) return;
        if (this.drainingQueue || this.consolidating) this.pendingIdleConsolidationLectureId = lecture.id;
        else void this.tryIdleConsolidation(lecture.id, 2);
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
    this.activeSession = null;
    if (this.recordingLectureId === lectureId) this.recordingLectureId = null;

    this.transcriptFeed?.flush(elapsed);
    this.transcriptFeed = null;
    const blob = session ? await session.stop() : null;
    if (blob && blob.size > 0) await savePcAudioBlob(lectureId, blob);

    this.store.updateLecture(lectureId, {
      status: 'COMPLETED',
      endedAt: Date.now(),
      durationMs: Math.max(elapsed, 1000),
    });
    this.audioStatus = {
      lectureId: null, captureState: 'IDLE', elapsedMs: 0, rmsDb: -60,
      pendingChunks: this.chunkQueue.length, isSilenced: false,
    };
    this.emitAudioStatus();
    this.emitHydrate(null);

    if (consolidateAtEnd) {
      await this.drainChunkQueue();
      await this.tryIdleConsolidation(lectureId, 1, 0);
    }
  }

  async polishLecture(lectureId: string): Promise<boolean> {
    if (this.consolidating || this.drainingQueue || this.disposed) return false;
    this.consolidating = true;
    this.audioStatus = { ...this.audioStatus, pendingChunks: 1 };
    this.emitAudioStatus();

    try {
      const updatedWindows = await runWindowedConsolidation(lectureId, this.makeRefinerCallbacks(), {
        onlyDrafts: false,
        minCandidates: 1,
        excludeTrailingCount: 0,
      });
      this.emitToast(true, updatedWindows > 0 ? 'Notes polished.' : 'Notes are already clean.');
      return updatedWindows > 0;
    } catch {
      this.emitToast(false, 'Could not polish notes right now.');
      return false;
    } finally {
      this.consolidating = false;
      this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
      this.emitAudioStatus();
    }
  }

  async rebuildLectureFromAudio(lectureId: string): Promise<boolean> {
    if (this.consolidating || this.drainingQueue || this.recordingLectureId || this.disposed) {
      return false;
    }
    this.consolidating = true;
    try {
      return await rebuildLectureFromSavedAudio(lectureId, this.makeRefinerCallbacks());
    } finally {
      this.consolidating = false;
      this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
      this.emitAudioStatus();
    }
  }

  private makeRefinerCallbacks(): RefinerCallbacks {
    return {
      store: this.store,
      aiClient: this.aiClient,
      coverageLedger: this.coverageLedger,
      commitSanitizedOps: (lecId, ops) => this.commitSanitizedOps(lecId, ops),
      onStatusUpdate: (pendingCount) => {
        this.audioStatus = { ...this.audioStatus, pendingChunks: pendingCount };
        this.emitAudioStatus();
      },
      onHydrate: () => this.emitHydrate(null),
      onToast: (ok, message) => this.emitToast(ok, message),
      isDisposed: () => this.disposed,
    };
  }

  private async drainChunkQueue(): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;

    let lastProcessedLectureId: string | null = null;
    try {
      while (this.chunkQueue.length > 0 && !this.disposed) {
        const chunk = this.chunkQueue[0]!;
        lastProcessedLectureId = chunk.lectureId;
        const lecture = this.store.getLectures().find((l) => l.id === chunk.lectureId);
        if (!lecture) {
          this.chunkQueue.shift();
          continue;
        }

        const settings = this.store.getSettings();
        const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
        const blocks = this.store.getBlocks(chunk.lectureId);
        const transcripts = this.recentTranscripts.get(chunk.lectureId) ?? [];
        const useText = chunk.text !== undefined && !!this.aiClient.completeTranscriptChunk;
        const systemPrompt = useText
          ? buildTranscriptSystemPrompt(course?.glossaryHint ?? '')
          : buildLiveSystemPrompt(course?.glossaryHint ?? '');
        const ctx = buildLiveUserContext(blocks, transcripts, chunk.startMs, chunk.endMs);

        try {
          const onPartial = (partialVerbatim: string) => {
              if (this.disposed) return;
              this.sseCaptionLockUntilMs = Date.now() + 1800;
              const prevFinal = this.lastChunkFinalTranscript.get(chunk.lectureId) ?? '';
              const display = prevFinal
                ? stitchOverlappingTranscript(prevFinal, partialVerbatim)
                : partialVerbatim.trim();
              if (display.length > 0) {
                this.emit({
                  type: 'LiveTranscript',
                  requestId: null,
                  payload: { lectureId: chunk.lectureId, text: display, timestampMs: chunk.endMs },
                });
              }
          };
          const raw = useText
            ? await this.aiClient.completeTranscriptChunk!(settings, systemPrompt, buildTranscriptUserContext(ctx.userContext, chunk.text!, chunk.lectureId), onPartial)
            : await this.aiClient.completeAudioChunk(settings, systemPrompt, ctx.userContext, chunk.wavBytes, onPartial);
          const parsed = parseAiPatchJson(raw.rawContent);
          noteParsed(chunk.lectureId, parsed, raw.latencyMs);

          if (parsed.verbatimHeard.trim()) {
            const heard = parsed.verbatimHeard.trim();
            const prevFinal = this.lastChunkFinalTranscript.get(chunk.lectureId) ?? '';
            const stitched = prevFinal ? stitchOverlappingTranscript(prevFinal, heard) : heard;
            const displayHeard = stitched || heard;
            this.lastChunkFinalTranscript.set(chunk.lectureId, heard);
            this.sseCaptionLockUntilMs = Date.now() + 900;
            this.recentTranscripts.set(chunk.lectureId, [...transcripts, displayHeard].slice(-6));
            this.coverageLedger.recordSegment(chunk.lectureId, {
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              verbatimHeard: heard,
            });
            this.emit({
              type: 'LiveTranscript',
              requestId: null,
              payload: { lectureId: chunk.lectureId, text: displayHeard, timestampMs: chunk.endMs },
            });
          }

          if (!parsed.noLectureContent && parsed.ops.length > 0) {
            const sanitized = sanitizeAiOps(
              parsed.ops,
              this.store.getBlocks(chunk.lectureId),
              ctx.openConstructTargetId,
              chunk.startMs,
              chunk.endMs,
            );
            this.commitSanitizedOps(chunk.lectureId, sanitized);
          } else if (!useText) {
            const cleanedSpeech = parsed.verbatimHeard.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim();
            const wordCount = cleanedSpeech
              .split(/[\s.,;:!?"'…—–-]+/)
              .filter((w) => w.length > 0).length;
            if (wordCount >= 5) {
              this.commitSanitizedOps(chunk.lectureId, [
                {
                  kind: 'append',
                  type: 'paragraph',
                  contentMd: cleanedSpeech,
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: chunk.startMs,
                  audioEndMs: chunk.endMs,
                  status: 'draft',
                },
              ]);
            }
          }

          this.chunkQueue.shift();
          this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
          this.emitAudioStatus();
        } catch (err) {
          debugLog('drain.error', { retries: chunk.retries + 1, queue: this.chunkQueue.length, err: String(err) });
          chunk.retries += 1;
          if (chunk.retries >= 3) {
            this.emitPatch(
              chunk.lectureId,
              this.store.insertAudioBookmark(chunk.lectureId, chunk.startMs, chunk.endMs),
            );
            this.chunkQueue.shift();
            this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
            this.emitAudioStatus();
          } else {
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
    } finally {
      this.drainingQueue = false;
    }

    if (this.disposed) return;
    const deferredId = this.pendingIdleConsolidationLectureId;
    if (deferredId) {
      this.pendingIdleConsolidationLectureId = null;
      await this.tryIdleConsolidation(deferredId, 2, 0);
    } else if (lastProcessedLectureId) {
      await this.tryIdleConsolidation(lastProcessedLectureId, 6, 2);
    }
  }

  private async tryIdleConsolidation(
    lectureId: string,
    minDrafts = 3,
    excludeTrailingCount = 0,
  ): Promise<void> {
    if (this.consolidating || this.drainingQueue) {
      this.pendingIdleConsolidationLectureId = lectureId;
      return;
    }
    this.consolidating = true;
    try {
      await runWindowedConsolidation(lectureId, this.makeRefinerCallbacks(), {
        onlyDrafts: true,
        minCandidates: minDrafts,
        excludeTrailingCount,
      });
    } catch {
      // Opportunistic background pass
    } finally {
      this.consolidating = false;
    }
  }

  private commitSanitizedOps(lectureId: string, ops: SanitizedPcOp[]): void {
    if (ops.length === 0) return;
    const existing = this.store.getBlocks(lectureId);
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (lecture && /^Session \d+$/i.test(lecture.title.trim())) {
      const headingMd = findHeadingTitleCandidate(existing, ops);
      if (headingMd) {
        const cleanTitle = headingMd
          .replace(/\$\$?([^$]+)\$\$?/g, '$1')
          .replace(/[*_`~#]+/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 72);
        if (cleanTitle.length >= 3) {
          this.store.updateLecture(lectureId, { title: cleanTitle });
          this.emitHydrate(null);
        }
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
    this.emit({ type: 'ExportResult', requestId: null, payload: { ok, mode: 'clipboard', message } });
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
