import type { TransportPort } from '../transport';
import type {
  AudioStatusPayload,
  KotlinToWebMessage,
  NoteBlock,
  PermissionStatus,
  WebToKotlinMessage,
} from '../types';
import {
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  parseAiPatchJson,
  PcAiClient,
  type PcAiClientLike,
  sanitizeAiOps,
  type SanitizedPcOp,
} from './pcAiPipeline';
import {
  type BrowserAudioSession,
  type BrowserAudioSessionFactory,
  createRealBrowserAudioSession,
} from './pcAudioEngine';
import {
  applySanitizedOpsToBlocks,
  exportPcLectureMarkdown,
  PcAudioPlayerController,
} from './pcMediaAndExport';
import {
  betweenSortKey,
  deletePcAudioBlob,
  nextFractionalSortKey,
  PcNotebookStore,
  savePcAudioBlob,
} from './pcStorage';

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
}

export class BrowserLiveAdapter implements TransportPort {
  private readonly store: PcNotebookStore;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly player: PcAudioPlayerController;
  private readonly listeners = new Set<(message: KotlinToWebMessage) => void>();

  private activeSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private chunkQueue: QueuedAudioChunk[] = [];
  private drainingQueue = false;
  private consolidating = false;
  private disposed = false;

  private readonly recentTranscripts = new Map<string, string[]>();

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
    this.store = options.store ?? new PcNotebookStore();
    this.audioSessionFactory = options.audioSessionFactory ?? createRealBrowserAudioSession;
    this.aiClient = options.aiClient ?? new PcAiClient();
    this.player = new PcAudioPlayerController((progress) => {
      this.emit({ type: 'PlaybackProgress', requestId: null, payload: progress });
    });
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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

    switch (message.type) {
      case 'Ready': {
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SelectCourse': {
        this.store.selectCourse(message.payload.courseId);
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SaveCourse': {
        this.store.saveCourse(message.payload);
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'DeleteCourse': {
        const removedLectureIds = this.store.deleteCourse(message.payload.courseId);
        for (const lecId of removedLectureIds) {
          if (this.recordingLectureId === lecId) {
            void this.stopRecordingSession(lecId, false);
          }
          void deletePcAudioBlob(lecId);
        }
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'SelectLecture': {
        if (this.store.selectLecture(message.payload.lectureId)) {
          this.emitHydrate(message.requestId ?? null);
        }
        break;
      }
      case 'DeleteLecture': {
        const lecId = message.payload.lectureId;
        if (this.recordingLectureId === lecId) {
          void this.stopRecordingSession(lecId, false);
        }
        this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lecId);
        this.store.deleteLecture(lecId);
        void deletePcAudioBlob(lecId);
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'StartLecture': {
        void this.handleStartLecture(
          message.payload.courseId,
          message.payload.title ?? null,
          message.requestId ?? null,
        );
        break;
      }
      case 'PauseLecture': {
        this.handlePauseLecture(message.payload.lectureId);
        break;
      }
      case 'ResumeLecture': {
        void this.handleResumeLecture(message.payload.lectureId);
        break;
      }
      case 'StopLecture': {
        void this.stopRecordingSession(message.payload.lectureId, true);
        break;
      }
      case 'UserEditBlock': {
        this.handleUserEditBlock(message.payload);
        break;
      }
      case 'UserCreateBlock': {
        this.handleUserCreateBlock(message.payload);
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
        const targetId = message.payload.lectureId === undefined ? activeId : message.payload.lectureId;
        const lec = this.store.getLectures().find((l) => l.id === (targetId || activeId));
        void this.player.togglePlayPause(targetId ?? null, activeId, lec?.durationMs ?? 60_000);
        break;
      }
      case 'SetPlaybackSpeed': {
        this.player.setSpeed(message.payload.speed);
        break;
      }
      case 'SearchQuery': {
        const hits = this.store.search(message.payload.query);
        this.emit({
          type: 'SearchResults',
          requestId: message.requestId ?? null,
          payload: { query: message.payload.query, hits },
        });
        break;
      }
      case 'SaveSettings': {
        this.store.saveSettings(message.payload.settings);
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'TestConnection': {
        const targetSettings = message.payload.settings ?? this.store.getSettings();
        void this.aiClient.testConnection(targetSettings).then((result) => {
          this.emit({
            type: 'TestConnectionResult',
            requestId: message.requestId ?? null,
            payload: result,
          });
        });
        break;
      }
      case 'SetTheme': {
        const current = this.store.getSettings();
        this.store.saveSettings({ ...current, theme: message.payload.theme });
        this.emitHydrate(message.requestId ?? null);
        break;
      }
      case 'ExportMarkdown': {
        const lecture = this.store.getLectures().find((l) => l.id === message.payload.lectureId);
        const blocks = this.store.getBlocks(message.payload.lectureId);
        void exportPcLectureMarkdown(lecture, blocks, message.payload.mode).then((payload) => {
          this.emit({ type: 'ExportResult', requestId: null, payload });
        });
        break;
      }
      case 'SaveAnchor': {
        break;
      }
      case 'RequestPermissions': {
        this.permissions = {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        };
        this.emitHydrate(message.requestId ?? null);
        break;
      }
    }
  }

  private async handleStartLecture(
    courseId: string,
    title: string | null,
    requestId: string | null,
  ): Promise<void> {
    if (this.recordingLectureId) {
      await this.stopRecordingSession(this.recordingLectureId, false);
    }
    this.player.reset();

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
    this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });

    const session = this.audioSessionFactory({
      onLevel: (rmsDb, elapsedMs) => {
        if (this.recordingLectureId !== lecture.id) return;
        this.audioStatus = {
          ...this.audioStatus,
          elapsedMs,
          rmsDb,
          pendingChunks: this.chunkQueue.length,
        };
        this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
      },
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        this.chunkQueue.push({
          lectureId: lecture.id,
          wavBytes,
          startMs,
          endMs,
          retries: 0,
        });
        this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
        this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        if (silenceMs >= 5000) {
          void this.tryIdleConsolidation(lecture.id);
        }
      },
      onMicError: (msg) => {
        this.permissions = { ...this.permissions, microphoneGranted: false };
        this.audioStatus = {
          ...this.audioStatus,
          captureState: 'IDLE',
          lectureId: null,
        };
        this.store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: Date.now() });
        this.recordingLectureId = null;
        this.emitHydrate(null);
        this.emit({
          type: 'ExportResult',
          requestId: null,
          payload: { ok: false, mode: 'clipboard', message: msg },
        });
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
    this.store.updateLecture(lectureId, {
      status: 'PAUSED',
      durationMs: this.audioStatus.elapsedMs,
    });
    this.audioStatus = {
      ...this.audioStatus,
      captureState: 'PAUSED',
      rmsDb: -60,
    };
    this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
    this.emitHydrate(null);
  }

  private async handleResumeLecture(lectureId: string): Promise<void> {
    if (this.recordingLectureId !== lectureId || !this.activeSession) return;
    await this.activeSession.resume();
    this.store.updateLecture(lectureId, { status: 'RECORDING' });
    this.audioStatus = {
      ...this.audioStatus,
      captureState: 'RECORDING',
      isSilenced: false,
    };
    this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
    this.emitHydrate(null);
  }

  private async stopRecordingSession(lectureId: string, consolidateAtEnd: boolean): Promise<void> {
    const elapsed = this.audioStatus.elapsedMs;
    const session = this.activeSession;
    this.activeSession = null;
    if (this.recordingLectureId === lectureId) {
      this.recordingLectureId = null;
    }

    const blob = session ? await session.stop() : null;
    if (blob && blob.size > 0) {
      await savePcAudioBlob(lectureId, blob);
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
    this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
    this.emitHydrate(null);

    if (consolidateAtEnd) {
      await this.drainChunkQueue();
      await this.tryIdleConsolidation(lectureId, 1);
    }
  }

  private async drainChunkQueue(): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;

    try {
      while (this.chunkQueue.length > 0 && !this.disposed) {
        const chunk = this.chunkQueue[0]!;
        const lecture = this.store.getLectures().find((l) => l.id === chunk.lectureId);
        if (!lecture) {
          this.chunkQueue.shift();
          continue;
        }

        const settings = this.store.getSettings();
        const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
        const blocks = this.store.getBlocks(chunk.lectureId);
        const transcripts = this.recentTranscripts.get(chunk.lectureId) ?? [];

        const systemPrompt = buildLiveSystemPrompt(course?.glossaryHint ?? '');
        const ctx = buildLiveUserContext(blocks, transcripts, chunk.startMs, chunk.endMs);

        try {
          const raw = await this.aiClient.completeAudioChunk(
            settings,
            systemPrompt,
            ctx.userContext,
            chunk.wavBytes,
          );
          const parsed = parseAiPatchJson(raw.rawContent);

          if (parsed.verbatimHeard.trim()) {
            const updated = [...transcripts, parsed.verbatimHeard.trim()].slice(-6);
            this.recentTranscripts.set(chunk.lectureId, updated);
            this.emit({
              type: 'LiveTranscript',
              requestId: null,
              payload: {
                lectureId: chunk.lectureId,
                text: parsed.verbatimHeard.trim(),
                timestampMs: chunk.endMs,
              },
            });
          }

          if (!parsed.noLectureContent && parsed.ops.length > 0) {
            const currentBlocks = this.store.getBlocks(chunk.lectureId);
            const sanitized = sanitizeAiOps(
              parsed.ops,
              currentBlocks,
              ctx.openConstructTargetId,
              chunk.startMs,
              chunk.endMs,
            );
            this.commitSanitizedOps(chunk.lectureId, sanitized);
          } else {
            const cleanedSpeech = parsed.verbatimHeard
              .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
              .trim();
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
          this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
        } catch {
          chunk.retries += 1;
          if (chunk.retries >= 3) {
            this.insertAudioBookmarkBlock(chunk.lectureId, chunk.startMs, chunk.endMs);
            this.chunkQueue.shift();
            this.audioStatus = { ...this.audioStatus, pendingChunks: this.chunkQueue.length };
            this.emit({ type: 'AudioStatus', requestId: null, payload: this.audioStatus });
          } else {
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  private async tryIdleConsolidation(lectureId: string, minDrafts = 3): Promise<void> {
    if (this.consolidating || this.drainingQueue) return;
    const blocksBefore = this.store.getBlocks(lectureId);
    const drafts = blocksBefore.filter((b) => b.status === 'draft');
    if (drafts.length < minDrafts) return;

    const expectedRevisions = new Map<string, number>(drafts.map((d) => [d.id, d.revision]));
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return;
    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const settings = this.store.getSettings();

    this.consolidating = true;
    try {
      const draftsJson = JSON.stringify({
        draft_blocks: drafts.map((b) => ({
          id: b.id,
          type: b.type,
          content_md: b.contentMd,
          code_lang: b.codeLang,
          callout_kind: b.calloutKind,
          audio_start_ms: b.audioStartMs,
          audio_end_ms: b.audioEndMs,
        })),
      });
      const raw = await this.aiClient.consolidateDrafts(
        settings,
        buildConsolidationSystemPrompt(course?.glossaryHint ?? ''),
        draftsJson,
      );
      const parsed = parseAiPatchJson(raw.rawContent);
      if (parsed.ops.length === 0) return;

      const currentBlocks = this.store.getBlocks(lectureId);
      for (const [id, expectedRev] of expectedRevisions) {
        const live = currentBlocks.find((b) => b.id === id);
        if (!live || live.revision !== expectedRev || live.status !== 'draft') {
          return;
        }
      }

      const sanitized = sanitizeAiOps(parsed.ops, currentBlocks, null, 0, 0);
      this.commitSanitizedOps(lectureId, sanitized);
    } catch {
      // Consolidation is opportunistic; keep draft notes intact on error
    } finally {
      this.consolidating = false;
    }
  }

  private commitSanitizedOps(lectureId: string, ops: SanitizedPcOp[]): void {
    if (ops.length === 0) return;
    const existing = this.store.getBlocks(lectureId);
    const preview = applySanitizedOpsToBlocks(lectureId, existing, this.store.getRevision() + 1, ops);
    if (preview.mutations.length === 0) return;

    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (lecture && /^Session \d+$/i.test(lecture.title.trim())) {
      const firstHeading = preview.blocks.find(
        (b) => b.status !== 'retracted' && (b.type === 'h1' || b.type === 'h2'),
      );
      if (firstHeading) {
        const cleanTitle = firstHeading.contentMd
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

    const nextRev = this.store.getRevision() + 1;
    const { blocks, mutations } = applySanitizedOpsToBlocks(lectureId, existing, nextRev, ops);
    this.store.setBlocks(lectureId, blocks);
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: {
        lectureId,
        revision: this.store.getRevision(),
        mutations,
      },
    });
  }

  private insertAudioBookmarkBlock(lectureId: string, startMs: number, endMs: number): void {
    const blocks = [...this.store.getBlocks(lectureId)];
    const now = Date.now();
    const bookmark: NoteBlock = {
      id: `bm_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId,
      sortKey: nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null),
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip (tap timestamp to listen)',
      codeLang: null,
      calloutKind: null,
      audioStartMs: startMs,
      audioEndMs: endMs,
      status: 'stable',
      supersededBy: null,
      revision: this.store.getRevision() + 1,
      updatedAt: now,
    };
    const prevActive = [...blocks].reverse().find((b) => b.status !== 'retracted');
    blocks.push(bookmark);
    this.store.setBlocks(lectureId, blocks);
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: {
        lectureId,
        revision: this.store.getRevision(),
        mutations: [{ type: 'insert', block: bookmark, afterBlockId: prevActive?.id ?? null }],
      },
    });
  }

  private handleUserEditBlock(
    payload: WebToKotlinMessage & { type: 'UserEditBlock' } extends { payload: infer P } ? P : never,
  ): void {
    const blocks = [...this.store.getBlocks(payload.lectureId)];
    const idx = blocks.findIndex((b) => b.id === payload.blockId);
    if (idx < 0) return;
    const prev = blocks[idx]!;
    const updated: NoteBlock = {
      ...prev,
      type: payload.type ?? prev.type,
      contentMd: payload.contentMd,
      codeLang: payload.codeLang !== undefined ? payload.codeLang : prev.codeLang,
      status: 'user_locked',
      revision: this.store.getRevision() + 1,
      updatedAt: Date.now(),
    };
    blocks[idx] = updated;
    this.store.setBlocks(payload.lectureId, blocks);
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: {
        lectureId: payload.lectureId,
        revision: this.store.getRevision(),
        mutations: [{ type: 'update', block: updated }],
      },
    });
  }

  private handleUserCreateBlock(
    payload: WebToKotlinMessage & { type: 'UserCreateBlock' } extends { payload: infer P } ? P : never,
  ): void {
    const blocks = [...this.store.getBlocks(payload.lectureId)];
    const now = Date.now();
    const afterIdx = payload.afterBlockId
      ? blocks.findIndex((b) => b.id === payload.afterBlockId)
      : -1;
    const sortKey =
      afterIdx >= 0
        ? betweenSortKey(blocks[afterIdx]!.sortKey, blocks[afterIdx + 1]?.sortKey ?? null)
        : nextFractionalSortKey(blocks[blocks.length - 1]?.sortKey ?? null);
    const created: NoteBlock = {
      id: `user_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId: payload.lectureId,
      sortKey,
      type: payload.type,
      contentMd: payload.contentMd,
      codeLang: payload.codeLang ?? null,
      calloutKind: payload.calloutKind ?? null,
      audioStartMs: 0,
      audioEndMs: 0,
      status: 'user_locked',
      supersededBy: null,
      revision: this.store.getRevision() + 1,
      updatedAt: now,
    };
    if (afterIdx >= 0) {
      blocks.splice(afterIdx + 1, 0, created);
    } else {
      blocks.push(created);
    }
    this.store.setBlocks(payload.lectureId, blocks);
    this.emit({
      type: 'ApplyPatchOps',
      requestId: null,
      payload: {
        lectureId: payload.lectureId,
        revision: this.store.getRevision(),
        mutations: [
          {
            type: 'insert',
            block: created,
            afterBlockId: afterIdx >= 0 ? blocks[afterIdx]!.id : null,
          },
        ],
      },
    });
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
    for (const listener of this.listeners) {
      listener(message);
    }
  }
}
