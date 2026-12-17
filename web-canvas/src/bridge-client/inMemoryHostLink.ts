import { hasAndroidHostLink } from './androidHostLink';
import { validateImportedAudioFile } from './audioImportValidation';
import {
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteSnapshot,
} from '../shared/notePrivacy';
import {
  type AbnormalTerminationInfo,
  type CaptureProjection,
  type CaptureSourceOption,
  type CaptureTelemetryPayload,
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
  type TelemetryFrame,
} from './hostLink';
import type { AiChatBridge } from './aiChatTypes';
import { LIBRARY_QA_SCOPE_ID, type CourseQaBridge, type CourseQaTurn } from './courseQaTypes';
import type { DocumentHistoryBridge, HistoryStepResult } from './documentHistoryTypes';
import { DocumentHistoryStore } from './live-browser/documentHistoryStore';
import {
  applyLectureAutoTitleUpdate,
  hasH1BlockDelta,
  hasNewOrChangedH1Block,
  type AutoTitleRecord,
} from './live-browser/lectureAutoTitle';
import { PcAiChatEngine } from './live-browser/pcAiChatEngine';
import type {
  StudioActionExtractOptions,
  StudioActionExtractResult,
  StudioArtifactsBridge,
  StudioFlashcardGenerateOptions,
  StudioFlashcardGenerateResult,
  StudioQuizGenerateOptions,
  StudioQuizGenerateResult,
  StudioReportGenerateOptions,
  StudioReportGenerateResult,
  StudioReportSectionRegenOptions,
  StudioReportSectionRegenResult,
} from './studioArtifactBridge';
import type { StudioReportDocument, StudioScopeRef } from '../shared/studioArtifactTypes';
import { runMockCourseQaTurn } from './live-browser/pcCourseQa';
import { runMockStudioActionExtraction } from './live-browser/pcStudioArtifacts';
import {
  runMockStudioMindmapGeneration,
  runOfflineMindmapBranchAction,
} from './live-browser/pcStudioMindmap';
import {
  runMockStudioFlashcardGeneration,
  runMockStudioQuizGeneration,
} from './live-browser/pcStudioPractice';
import {
  runMockStudioReportGeneration,
  runMockStudioReportSectionRegen,
} from './live-browser/pcStudioReport';
import { StudioArtifactsStore } from './live-browser/studioArtifactsStore';
import {
  readStudioScopeNoteBlocks,
  readStudioScopePrivacyInfo,
  readStudioScopeSummary,
} from './live-browser/studioSourceContext';
import { appendMockLectureQaTurn } from './live-browser/pcTutorChat';
import {
  InMemoryNotebookPersistence,
  NotebookStore,
  nextFractionalSortKey,
} from './notebookStore';
import {
  DEFAULT_CONSOLIDATOR_MODEL,
  DEFAULT_LIVE_MODEL,
  parseKotlinMessage,
  type AppTheme,
  type KotlinToWebMessage,
  type NoteBlock,
  type PermissionStatus,
} from './types';

export interface InMemoryHostMockHook {
  pushFrame: (frame: HostToWebFrame) => void;
  pushKotlinMessage: (message: unknown) => boolean;
  resetEmptyState: () => void;
  seedDemoWorkspace: () => void;
  setOfflineQueue: (pendingChunks: number, online?: boolean) => void;
  setMicSilenced: (silenced: boolean) => void;
  setPermissions: (partial: Partial<PermissionStatus>) => void;
  setAbnormalTermination: (info: AbnormalTerminationInfo | null) => void;
}

export interface InMemoryHostLinkOptions {
  store?: NotebookStore;
  targetWindow?: Window;
  autoInstallHook?: boolean;
  seedDemo?: boolean;
  capabilities?: Partial<HostCapabilities>;
  captureSources?: CaptureSourceOption[];
  initialSourceId?: string;
  studioArtifactsStore?: StudioArtifactsStore;
  clock?: () => number;
  aiChat?: AiChatBridge;
  aiChatStreamDelayMs?: number;
}

const DEFAULT_MOCK_CAPTURE_SOURCES: CaptureSourceOption[] = [
  { id: 'mic_default', label: 'Microphone', kind: 'mic' },
  { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' },
];

const DEFAULT_MOCK_CAPABILITIES: HostCapabilities = {
  cloudSync: false,
  byokMode: true,
  assistantAvailable: true,
};

function makeLiveBlock(
  id: string,
  lectureId: string,
  sortKey: string,
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs: number,
  audioEndMs: number,
  now: number,
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: now,
  };
}

export class InMemoryHostLink implements HostLink {
  readonly store: NotebookStore;
  private readonly win: Window | undefined;
  private readonly autoInstallHook: boolean;
  private readonly clock: () => number;
  private readonly capabilities: HostCapabilities;
  private readonly captureSources: CaptureSourceOption[];
  private readonly listeners = new Set<(frame: HostToWebFrame) => void>();
  private readonly qaUndoSnapshots = new Map<string, NoteBlock[]>();
  private readonly importedAudioBlobs = new Map<string, Blob>();
  private readonly courseQaTurns = new Map<string, CourseQaTurn[]>();
  private readonly userRenamedLectureIds = new Set<string>();
  private readonly autoAppliedTitleByLecture = new Map<string, AutoTitleRecord>();
  readonly courseQa: CourseQaBridge;
  private readonly aiChatEngine: PcAiChatEngine;
  readonly aiChat: AiChatBridge;
  readonly studioArtifacts: StudioArtifactsBridge;
  readonly documentHistory: DocumentHistoryBridge;
  private readonly studioStore: StudioArtifactsStore;
  private readonly historyStore: DocumentHistoryStore;
  private readonly generations: Record<HostDomain, number> = {
    notebook: 0,
    capture: 0,
    playback: 0,
    vault: 0,
  };

  private captureLectureId: string | null = null;
  private captureState: HostCaptureState = 'IDLE';
  private activeSourceId: string;
  private pendingChunks = 0;
  private isSilenced = false;
  private elapsedMs = 0;
  private rmsDb = -54;
  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };
  private lastAbnormalTermination: AbnormalTerminationInfo | null = null;

  private playbackLectureId: string | null = null;
  private playbackPositionMs = 0;
  private playbackDurationMs = 0;
  private playbackIsPlaying = false;
  private playbackSpeed = 1.0;

  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private liveStep = 0;
  private liveSessionSeq = 0;
  private lastTestEndpointIntentId: string | null = null;
  private lastExportIntentId: string | null = null;
  private disposed = false;

  constructor(options: InMemoryHostLinkOptions = {}) {
    this.win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
    this.autoInstallHook = options.autoInstallHook !== false;
    this.clock = options.clock ?? (() => Date.now());
    this.capabilities = {
      ...DEFAULT_MOCK_CAPABILITIES,
      ...options.capabilities,
    };
    this.captureSources =
      options.captureSources && options.captureSources.length > 0
        ? options.captureSources.map((s) => ({ ...s }))
        : DEFAULT_MOCK_CAPTURE_SOURCES.map((s) => ({ ...s }));
    const preferMeet = Boolean(this.win?.location?.search?.includes('meet=1'));
    this.activeSourceId =
      options.initialSourceId ??
      (preferMeet && this.captureSources.some((s) => s.id === 'meeting_tab')
        ? 'meeting_tab'
        : this.captureSources[0]!.id);

    const shouldSeed =
      options.seedDemo ?? Boolean(this.win?.location?.search?.includes('demo=1'));
    this.store =
      options.store ??
      new NotebookStore({
        persistence: new InMemoryNotebookPersistence(),
        defaultEndpoint: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          liveModel: DEFAULT_LIVE_MODEL,
          consolidatorModel: DEFAULT_CONSOLIDATOR_MODEL,
          cfAccessClientId: '',
        },
        defaultSecrets: {
          apiKey: 'sk-test',
          cfAccessClientSecret: '',
        },
        defaultTheme: 'light',
        seedDemo: shouldSeed,
        clock: this.clock,
      });

    if (this.autoInstallHook && this.win && !hasAndroidHostLink(this.win)) {
      this.installWindowHook(this.win);
    }

    this.courseQa = {
      getCourseQaTurns: (courseId: string) => [...(this.courseQaTurns.get(courseId) ?? [])],
      clearCourseQa: (courseId: string) => {
        this.courseQaTurns.delete(courseId);
      },
      askCourseQuestion: async (courseId: string, question: string) => {
        const priorTurns = this.courseQaTurns.get(courseId) ?? [];
        const result = runMockCourseQaTurn({
          store: this.store,
          courseId,
          question,
          priorTurns,
          clock: this.clock,
        });
        this.courseQaTurns.set(courseId, [...result.turns]);
        return result;
      },
    };

    this.aiChatEngine = new PcAiChatEngine({
      store: this.store,
      clock: this.clock,
      mockMode: true,
      mockStreamDelayMs: options.aiChatStreamDelayMs,
    });
    this.aiChat = options.aiChat ?? this.aiChatEngine;

    this.studioStore =
      options.studioArtifactsStore ?? new StudioArtifactsStore({ useMemoryOnly: true });
    this.historyStore = new DocumentHistoryStore({ useMemoryOnly: true, clock: this.clock });
    this.documentHistory = this.createDocumentHistoryBridge();
    this.studioArtifacts = this.createStudioArtifactsBridge();
  }

  private createDocumentHistoryBridge(): DocumentHistoryBridge {
    return {
      getState: (lectureId) => this.historyStore.getStateSync(lectureId),
      subscribe: (listener) => this.historyStore.subscribe(listener),
      undo: (lectureId) => this.applyDocumentHistoryStep(lectureId, 'undo'),
      redo: (lectureId) => this.applyDocumentHistoryStep(lectureId, 'redo'),
    };
  }

  private async applyDocumentHistoryStep(
    lectureId: string,
    direction: 'undo' | 'redo',
  ): Promise<HistoryStepResult> {
    const current = this.store.getBlocks(lectureId);
    const entry =
      direction === 'undo'
        ? await this.historyStore.popUndo(lectureId, current)
        : await this.historyStore.popRedo(lectureId, current);
    if (!entry) return { ok: false };
    const nextRev = this.store.getRevision() + 1;
    const restoredBlocks = direction === 'undo' ? entry.beforeBlocks : entry.afterBlocks;
    this.store.setBlocks(
      lectureId,
      restoredBlocks.map((b) => ({ ...b, revision: nextRev })),
    );
    if (entry.qaActionId) {
      this.syncQaHistorySnapshot(lectureId, entry.qaActionId, entry.beforeBlocks, direction === 'undo');
    }
    this.emitNotebookReset();
    return {
      ok: true,
      label: entry.label,
      source: entry.source,
      restoredBlockCount: restoredBlocks.length,
    };
  }

  private syncQaHistorySnapshot(
    lectureId: string,
    qaActionId: string,
    beforeBlocks: readonly NoteBlock[],
    undone: boolean,
  ): void {
    const snapKey = `${lectureId}:${qaActionId}`;
    if (undone) {
      this.qaUndoSnapshots.delete(snapKey);
    } else {
      this.qaUndoSnapshots.set(
        snapKey,
        beforeBlocks.map((b) => ({ ...b })),
      );
    }
    const updatedTurns = this.store.getQaTurns(lectureId).map((t) =>
      t.appliedEdit && t.appliedEdit.actionId === qaActionId
        ? { ...t, appliedEdit: { ...t.appliedEdit, undone } }
        : t,
    );
    this.store.setQaTurns(lectureId, updatedTurns);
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
        this.extractMockStudioActionItems(scope, extractOptions),
      deleteScopeArtifacts: (scopeKind, scopeId) =>
        this.studioStore.deleteScope(scopeKind, scopeId),
      listMindmaps: (scope) => this.studioStore.listMindmaps(scope),
      saveMindmap: (doc) => this.studioStore.saveMindmap(doc),
      deleteMindmap: (id, scope) => this.studioStore.deleteMindmap(id, scope),
      generateMindmap: async (scope, genOptions) =>
        runMockStudioMindmapGeneration({
          store: this.store,
          scopeKind: scope.scopeKind,
          scopeId: scope.scopeId,
          layout: genOptions?.layout,
          stylePreset: genOptions?.stylePreset,
          clock: this.clock,
        }),
      transformMindmapBranch: async (_scope, doc, nodeId, action) =>
        runOfflineMindmapBranchAction(doc, nodeId, action, this.clock()),
      listQuizzes: (scope) => this.studioStore.listQuizzes(scope),
      saveQuiz: (quiz) => this.studioStore.saveQuiz(quiz),
      deleteQuiz: (id, scope) => this.studioStore.deleteQuiz(id, scope),
      generateQuiz: (scope, genOptions) => this.generateMockStudioQuiz(scope, genOptions),
      listFlashcardDecks: (scope) => this.studioStore.listFlashcardDecks(scope),
      saveFlashcardDeck: (deck) => this.studioStore.saveFlashcardDeck(deck),
      deleteFlashcardDeck: (id, scope) => this.studioStore.deleteFlashcardDeck(id, scope),
      generateFlashcards: (scope, genOptions) =>
        this.generateMockStudioFlashcards(scope, genOptions),
      listReports: (scope) => this.studioStore.listReports(scope),
      saveReport: (doc) => this.studioStore.saveReport(doc),
      deleteReport: (id, scope) => this.studioStore.deleteReport(id, scope),
      generateReport: (scope, genOptions) => this.generateMockStudioReport(scope, genOptions),
      regenerateReportSection: (scope, doc, sectionId, regenOptions) =>
        this.regenerateMockStudioReportSection(scope, doc, sectionId, regenOptions),
    };
  }

  private async extractMockStudioActionItems(
    scope: StudioScopeRef,
    extractOptions?: StudioActionExtractOptions,
  ): Promise<StudioActionExtractResult> {
    const stored =
      extractOptions?.existingItems ?? (await this.studioStore.listActionItems(scope));
    const res = runMockStudioActionExtraction({
      store: this.store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      existingItems: stored,
      userName: extractOptions?.userName ?? null,
      clock: this.clock,
    });
    await this.studioStore.saveActionItems(scope, res.items);
    return res;
  }

  private async generateMockStudioQuiz(
    scope: StudioScopeRef,
    genOptions?: StudioQuizGenerateOptions,
  ): Promise<StudioQuizGenerateResult> {
    const res = runMockStudioQuizGeneration({
      store: this.store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      difficulty: genOptions?.difficulty,
      questionCount: genOptions?.questionCount,
      language: genOptions?.language,
      maskSensitive: genOptions?.maskSensitive ?? false,
      clock: this.clock,
    });
    if (res.quiz) {
      await this.studioStore.replaceScopeQuizzes(scope, [res.quiz]);
    }
    return res;
  }

  private async generateMockStudioFlashcards(
    scope: StudioScopeRef,
    genOptions?: StudioFlashcardGenerateOptions,
  ): Promise<StudioFlashcardGenerateResult> {
    const existingDeck =
      genOptions?.existingDeck ??
      (await this.studioStore.listFlashcardDecks(scope))[0] ??
      null;
    const res = runMockStudioFlashcardGeneration({
      store: this.store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      cardCount: genOptions?.cardCount,
      language: genOptions?.language,
      maskSensitive: genOptions?.maskSensitive ?? false,
      existingDeck,
      clock: this.clock,
    });
    if (res.deck) {
      await this.studioStore.saveFlashcardDeck(res.deck);
    }
    return res;
  }

  private async generateMockStudioReport(
    scope: StudioScopeRef,
    genOptions: StudioReportGenerateOptions,
  ): Promise<StudioReportGenerateResult> {
    const actionItems = await this.studioStore.listActionItems(scope);
    const res = runMockStudioReportGeneration({
      store: this.store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      templateId: genOptions.templateId,
      customization: genOptions.customization,
      existingDoc: genOptions.existingDoc ?? null,
      actionItems,
      maskSensitive: genOptions.maskSensitive ?? false,
      clock: this.clock,
    });
    if (res.report) {
      await this.studioStore.saveReport(res.report);
    }
    return res;
  }

  private async regenerateMockStudioReportSection(
    scope: StudioScopeRef,
    doc: StudioReportDocument,
    sectionId: string,
    regenOptions?: StudioReportSectionRegenOptions,
  ): Promise<StudioReportSectionRegenResult> {
    const actionItems = await this.studioStore.listActionItems(scope);
    const res = runMockStudioReportSectionRegen({
      store: this.store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
      doc,
      sectionId,
      instruction: regenOptions?.instruction,
      maskSensitive: regenOptions?.maskSensitive ?? false,
      actionItems,
      clock: this.clock,
    });
    if (res.changed) {
      await this.studioStore.saveReport(res.report);
    }
    return res;
  }

  start(): void {
    this.disposed = false;
    if (this.autoInstallHook && this.win && !hasAndroidHostLink(this.win)) {
      this.installWindowHook(this.win);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopLiveSimulation();
    this.stopPlaybackTimer();
    this.importedAudioBlobs.clear();
    this.courseQaTurns.clear();
    this.userRenamedLectureIds.clear();
    this.autoAppliedTitleByLecture.clear();
    this.aiChatEngine.abortAll();
    this.listeners.clear();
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

    const lecture = this.store.createLecture(courseId, validated.title);
    this.store.updateLecture(lecture.id, {
      status: 'COMPLETED',
      endedAt: lecture.startedAt,
      durationMs: 60_000,
      audioPath: validated.filename,
    });
    this.store.applyUserCreateBlock({
      lectureId: lecture.id,
      type: 'audio_bookmark',
      contentMd: 'Audio saved - tap to listen',
    });
    this.importedAudioBlobs.set(lecture.id, file);
    this.emitNotebookReset();
    return lecture.id;
  }

  async getAudioBlob(lectureId: string): Promise<Blob | null> {
    return this.importedAudioBlobs.get(lectureId) ?? null;
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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
        this.courseQaTurns.delete(frame.payload.courseId);
        // Guardrail S3: clear cross-course library history when a course is deleted
        this.courseQaTurns.delete(LIBRARY_QA_SCOPE_ID);
        const removed = this.store.deleteCourse(frame.payload.courseId);
        void this.aiChatEngine.handleCourseDeleted(frame.payload.courseId, removed);
        void this.studioStore.deleteScopes([
          { scopeKind: 'course', scopeId: frame.payload.courseId },
          ...removed.map((id) => ({ scopeKind: 'lecture' as const, scopeId: id })),
        ]);
        for (const id of removed) {
          this.importedAudioBlobs.delete(id);
          this.userRenamedLectureIds.delete(id);
          this.autoAppliedTitleByLecture.delete(id);
        }
        if (this.captureLectureId && removed.includes(this.captureLectureId)) {
          this.stopLiveSimulation();
          this.captureLectureId = null;
          this.captureState = 'IDLE';
          this.elapsedMs = 0;
          this.rmsDb = -60;
          this.emitCaptureReset();
        }
        if (this.playbackLectureId && removed.includes(this.playbackLectureId)) {
          this.stopPlaybackTimer();
          this.playbackLectureId = null;
          this.playbackPositionMs = 0;
          this.playbackDurationMs = 0;
          this.playbackIsPlaying = false;
          this.emitPlaybackReset();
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
        if (this.captureLectureId === lecId) {
          this.stopLiveSimulation();
          this.captureLectureId = null;
          this.captureState = 'IDLE';
          this.elapsedMs = 0;
          this.rmsDb = -60;
          this.emitCaptureReset();
        }
        if (this.playbackLectureId === lecId) {
          this.stopPlaybackTimer();
          this.playbackLectureId = null;
          this.playbackPositionMs = 0;
          this.playbackDurationMs = 0;
          this.playbackIsPlaying = false;
          this.emitPlaybackReset();
        }
        this.importedAudioBlobs.delete(lecId);
        this.userRenamedLectureIds.delete(lecId);
        this.autoAppliedTitleByLecture.delete(lecId);
        this.store.deleteLecture(lecId);
        void this.aiChatEngine.handleLectureDeleted(lecId);
        void this.studioStore.deleteScope('lecture', lecId);
        void this.historyStore.deleteLecture(lecId);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.renameLecture': {
        const title = frame.payload.title.replace(/\s+/g, ' ').trim().slice(0, 120).trimEnd();
        if (title.length === 0) {
          this.replyError(frame.intentId, 'VALIDATION_ERROR', 'Enter a session name.');
          return;
        }
        if (!this.store.updateLecture(frame.payload.lectureId, { title })) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
          return;
        }
        this.userRenamedLectureIds.add(frame.payload.lectureId);
        this.autoAppliedTitleByLecture.delete(frame.payload.lectureId);
        this.emitNotebookReset();
        this.replyOk(frame.intentId);
        return;
      }

      case 'notebook.editBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
        const mutations = this.store.applyUserEditBlock(frame.payload);
        this.commitUserBlockMutation(frame.intentId, frame.payload.lectureId, beforeBlocks, mutations, {
          source: 'manual_edit',
          label: 'Edited section',
          coalesceBlockId: frame.payload.blockId,
        });
        return;
      }

      case 'notebook.createBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
        const mutations = this.store.applyUserCreateBlock({
          ...frame.payload,
          audioStartMs: this.elapsedMs,
          audioEndMs: this.elapsedMs + 2000,
        });
        this.commitUserBlockMutation(frame.intentId, frame.payload.lectureId, beforeBlocks, mutations, {
          source: 'manual_create',
          label: 'Added section',
        });
        return;
      }

      case 'notebook.deleteBlock': {
        const beforeBlocks = this.store.getBlocks(frame.payload.lectureId).map((b) => ({ ...b }));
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

      case 'notebook.searchTasks': {
        this.replyOk(frame.intentId, { hits: this.store.searchTasks() });
        return;
      }

      case 'notebook.exportMarkdown': {
        this.lastExportIntentId = frame.intentId;
        const markdown = this.store.exportMarkdown(frame.payload.lectureId);
        if (markdown === null) {
          this.replyError(frame.intentId, 'NOT_FOUND', 'Could not export notes.');
          return;
        }
        if (frame.payload.mode === 'clipboard' && this.win?.navigator?.clipboard?.writeText) {
          void this.win.navigator.clipboard.writeText(markdown).catch(() => undefined);
        }
        this.replyOk(frame.intentId, {
          ok: true,
          mode: frame.payload.mode,
          message: frame.payload.mode === 'clipboard' ? 'Copied' : 'Saved',
        });
        return;
      }

      case 'notebook.saveAnchor':
        this.replyOk(frame.intentId);
        return;

      case 'notebook.runAssistant':
        this.handleRunAssistant(frame);
        return;

      // ─── Capture Domain ─────────────────────────────────────────────────
      case 'capture.start': {
        if (
          frame.payload.sourceId &&
          this.captureSources.some((s) => s.id === frame.payload.sourceId)
        ) {
          this.activeSourceId = frame.payload.sourceId;
        }
        this.stopLiveSimulation();
        if (this.captureLectureId) {
          const prevLec = this.store.getLectures().find((l) => l.id === this.captureLectureId);
          if (prevLec && prevLec.status !== 'COMPLETED') {
            this.store.updateLecture(prevLec.id, {
              status: 'COMPLETED',
              endedAt: this.clock(),
              durationMs: Math.max(prevLec.durationMs, this.elapsedMs),
            });
          }
        }
        this.stopPlaybackTimer();
        this.playbackLectureId = null;
        this.playbackPositionMs = 0;
        this.playbackDurationMs = 0;
        this.playbackIsPlaying = false;

        const lecture = this.store.createLecture(frame.payload.courseId, frame.payload.title, {
          defaultTitlePrefix: 'Lecture',
          audioPathPrefix: 'lecture_',
        });
        this.reconcileStaleRecordingLectures(lecture.id);
        this.captureLectureId = lecture.id;
        this.captureState = 'RECORDING';
        this.elapsedMs = 0;
        this.rmsDb = -22;
        this.isSilenced = false;
        this.liveStep = 0;
        this.liveSessionSeq = 1;

        this.emitNotebookReset();
        this.emitPlaybackReset();
        this.emitCaptureReset();
        this.emitCaptureTelemetry();
        this.startLiveSimulation(lecture.id);
        this.replyOk(frame.intentId, { lectureId: lecture.id });
        return;
      }

      case 'capture.pause':
        this.handlePauseCapture(frame);
        return;

      case 'capture.resume':
        this.handleResumeCapture(frame);
        return;

      case 'capture.stop':
        this.handleStopCapture(frame);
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

      case 'capture.requestPermissions': {
        const k = frame.payload.kind;
        if (k === 'microphone' || k === 'all') this.permissions.microphoneGranted = true;
        if (k === 'notifications' || k === 'all') this.permissions.notificationsGranted = true;
        if (k === 'battery' || k === 'all') {
          this.permissions.batteryUnrestricted = true;
          this.lastAbnormalTermination = null;
        }
        this.permissions = { ...this.permissions };
        this.emitCaptureReset();
        this.replyOk(frame.intentId);
        return;
      }

      // ─── Playback Domain ────────────────────────────────────────────────
      case 'playback.seek': {
        const lec = this.store.getLectures().find((l) => l.id === frame.payload.lectureId);
        const duration = Math.max(lec?.durationMs ?? 300_000, frame.payload.positionMs + 10_000);
        this.playbackLectureId = frame.payload.lectureId;
        this.playbackDurationMs = duration;
        this.playbackPositionMs = Math.max(0, Math.min(frame.payload.positionMs, duration));
        this.playbackIsPlaying = true;
        this.emitPlaybackReset();
        this.emitPlaybackTelemetry();
        this.startPlaybackTimer();
        this.replyOk(frame.intentId);
        return;
      }

      case 'playback.togglePlayPause': {
        if (frame.payload.lectureId === null) {
          this.stopPlaybackTimer();
          this.playbackLectureId = null;
          this.playbackIsPlaying = false;
          this.emitPlaybackReset();
          this.emitPlaybackTelemetry();
          this.replyOk(frame.intentId);
          return;
        }
        const targetId =
          frame.payload.lectureId ?? this.playbackLectureId ?? this.store.getActiveLectureId();
        if (!targetId) {
          this.replyOk(frame.intentId);
          return;
        }
        const lec = this.store.getLectures().find((l) => l.id === targetId);
        const duration = Math.max(lec?.durationMs ?? 300_000, this.playbackDurationMs || 300_000);
        this.playbackLectureId = targetId;
        this.playbackDurationMs = duration;
        this.playbackIsPlaying = !this.playbackIsPlaying;
        if (this.playbackIsPlaying) this.startPlaybackTimer();
        else this.stopPlaybackTimer();
        this.emitPlaybackReset();
        this.emitPlaybackTelemetry();
        this.replyOk(frame.intentId);
        return;
      }

      case 'playback.setSpeed':
        this.playbackSpeed = frame.payload.speed;
        this.emitPlaybackReset();
        this.emitPlaybackTelemetry();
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
        this.lastTestEndpointIntentId = frame.intentId;
        const target = this.store.resolveSettingsForTest(frame.payload);
        const url = target.baseUrl.trim();
        const looksValid =
          url.startsWith('http://127.0.0.1') ||
          url.startsWith('http://localhost') ||
          url.startsWith('https://');
        const health =
          !looksValid || url.includes('invalid')
            ? {
                ok: false,
                latencyMs: 0,
                model: target.liveModel,
                error: 'Could not reach server. Check the address or Wi-Fi.',
              }
            : !target.apiKey.trim()
              ? {
                  ok: false,
                  latencyMs: 0,
                  model: target.liveModel,
                  error: 'Invalid access key.',
                }
              : {
                  ok: true,
                  latencyMs: 2100,
                  model: target.liveModel,
                  error: null,
                };
        this.replyOk(frame.intentId, health);
        return;
      }

      case 'vault.reset':
        this.store.resetVault();
        this.emitVaultReset();
        this.replyOk(frame.intentId);
        return;
    }
  }

  private handlePauseCapture(
    frame: Extract<IntentRequest, { op: 'capture.pause' }>,
  ): void {
    if (this.captureState !== 'RECORDING' || this.captureLectureId !== frame.payload.lectureId) {
      this.replyOk(frame.intentId);
      return;
    }
    this.stopLiveSimulation();
    const existingLec = this.store.getLectures().find((l) => l.id === frame.payload.lectureId);
    this.store.updateLecture(frame.payload.lectureId, {
      status: 'PAUSED',
      ...(existingLec ? { durationMs: Math.max(existingLec.durationMs, this.elapsedMs) } : {}),
    });
    this.captureLectureId = frame.payload.lectureId;
    this.captureState = 'PAUSED';
    this.rmsDb = -60;
    this.emitCaptureReset();
    this.emitCaptureTelemetry();
    this.emitNotebookReset();
    this.replyOk(frame.intentId);
  }

  private handleResumeCapture(
    frame: Extract<IntentRequest, { op: 'capture.resume' }>,
  ): void {
    const { lectureId } = frame.payload;
    if (this.captureState === 'PAUSED' && this.captureLectureId === lectureId) {
      this.store.updateLecture(lectureId, { status: 'RECORDING', endedAt: null });
      this.reconcileStaleRecordingLectures(lectureId);
      this.captureState = 'RECORDING';
      this.rmsDb = -20;
      this.isSilenced = false;
      this.emitCaptureReset();
      this.emitCaptureTelemetry();
      this.emitNotebookReset();
      this.startLiveSimulation(lectureId);
      this.replyOk(frame.intentId, { lectureId });
      return;
    }
    if (this.captureState === 'RECORDING' && this.captureLectureId === lectureId) {
      this.isSilenced = false;
      this.emitCaptureReset();
      this.emitCaptureTelemetry();
      this.replyOk(frame.intentId, { lectureId });
      return;
    }
    if (this.captureState !== 'IDLE') {
      this.replyError(frame.intentId, 'CONFLICT', 'Recording is already in progress.');
      return;
    }

    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) {
      this.replyError(frame.intentId, 'NOT_FOUND', 'Session could not be found.');
      return;
    }

    this.stopPlaybackTimer();
    this.playbackLectureId = null;
    this.playbackPositionMs = 0;
    this.playbackDurationMs = 0;
    this.playbackIsPlaying = false;

    this.store.selectLecture(lecture.id);
    this.store.updateLecture(lecture.id, {
      status: 'RECORDING',
      endedAt: null,
      audioPath: lecture.audioPath || `lecture_${lecture.id}.ogg`,
    });
    this.reconcileStaleRecordingLectures(lecture.id);
    this.captureLectureId = lecture.id;
    this.captureState = 'RECORDING';
    this.elapsedMs = lecture.durationMs;
    this.rmsDb = -22;
    this.isSilenced = false;
    this.liveStep = 0;
    this.liveSessionSeq += 1;

    this.emitPlaybackReset();
    this.emitCaptureReset();
    this.emitNotebookReset();
    this.emitCaptureTelemetry();
    this.startLiveSimulation(lecture.id);
    this.replyOk(frame.intentId, { lectureId: lecture.id });
  }

  private handleStopCapture(
    frame: Extract<IntentRequest, { op: 'capture.stop' }>,
  ): void {
    const { lectureId } = frame.payload;
    if (this.captureState === 'IDLE') {
      const lec = this.store.getLectures().find((l) => l.id === lectureId);
      if (lec && lec.status !== 'COMPLETED') {
        this.store.updateLecture(lec.id, {
          status: 'COMPLETED',
          endedAt: this.clock(),
        });
        this.emitNotebookReset();
        this.emitPlaybackReset();
      }
      this.replyOk(frame.intentId);
      return;
    }
    if (this.captureLectureId !== lectureId) {
      this.replyError(frame.intentId, 'CONFLICT', 'Recording is already in progress.');
      return;
    }

    this.stopLiveSimulation();
    const now = this.clock();
    const lec = this.store.getLectures().find((l) => l.id === lectureId);
    if (lec) {
      const durationMs = Math.max(
        lec.durationMs,
        this.elapsedMs,
        lec.durationMs > 0 || this.elapsedMs > 0 ? 1000 : 0,
      );
      this.store.updateLecture(lec.id, {
        status: 'COMPLETED',
        endedAt: now,
        durationMs,
      });
      this.maybeAutoTitleLecture(lec.id, { allowBodyFallback: true, emitDelta: false });
    }
    this.captureLectureId = null;
    this.captureState = 'IDLE';
    this.elapsedMs = 0;
    this.rmsDb = -60;
    this.isSilenced = false;
    this.emitCaptureReset();
    this.emitCaptureTelemetry();
    this.emitNotebookReset();
    this.emitPlaybackReset();
    this.replyOk(frame.intentId);
  }

  private handleRunAssistant(
    frame: Extract<IntentRequest, { op: 'notebook.runAssistant' }>,
  ): void {
    if (!this.capabilities.assistantAvailable) {
      this.replyError(
        frame.intentId,
        'UNSUPPORTED_CAPABILITY',
        'Assistant tools are not available on this device yet.',
      );
      return;
    }
    const p = frame.payload;
    switch (p.action) {
      case 'ask': {
        const existing = this.store.getQaTurns(p.lectureId);
        const lecture = this.store.getLectures().find((l) => l.id === p.lectureId);
        const beforeBlocks = this.store.getBlocks(p.lectureId).map((b) => ({ ...b }));
        let blocksMutated = false;
        const nextTurns = appendMockLectureQaTurn(
          existing,
          p.lectureId,
          lecture?.title ?? 'Current Session',
          beforeBlocks,
          p.question,
          {
            undoSnapshots: this.qaUndoSnapshots,
            onApplyBlocks: (nextBlocks) => {
              this.store.setBlocks(p.lectureId, nextBlocks);
              blocksMutated = true;
            },
          },
        );
        this.store.setQaTurns(p.lectureId, nextTurns);
        if (blocksMutated) {
          const afterBlocks = this.store.getBlocks(p.lectureId);
          const appliedEdit = nextTurns.at(-1)?.appliedEdit;
          this.historyStore.recordMutation({
            lectureId: p.lectureId,
            source: appliedEdit?.summary.startsWith('Deleted') ? 'ai_delete' : 'ai_edit',
            label: appliedEdit?.summary ?? 'AI edit',
            beforeBlocks,
            afterBlocks,
            qaActionId: appliedEdit?.actionId ?? null,
          });
          if (hasNewOrChangedH1Block(beforeBlocks, afterBlocks)) {
            this.maybeAutoTitleLecture(p.lectureId, {
              allowBodyFallback: false,
              onlyFromH1: true,
              emitDelta: false,
            });
          }
          this.emitNotebookReset();
        } else {
          this.emitNotebookDelta({ qaTurns: nextTurns });
        }
        this.replyOk(frame.intentId, { qaTurns: nextTurns });
        return;
      }
      case 'undoQa': {
        const key = `${p.lectureId}:${p.actionId}`;
        const snapshot = this.qaUndoSnapshots.get(key);
        if (!snapshot) {
          this.replyOk(frame.intentId, { undone: false, qaTurns: this.store.getQaTurns(p.lectureId) });
          return;
        }
        const beforeUndoBlocks = this.store.getBlocks(p.lectureId).map((b) => ({ ...b }));
        this.qaUndoSnapshots.delete(key);
        void this.historyStore.undoByQaActionId(p.lectureId, p.actionId, beforeUndoBlocks);
        const nextRev = this.store.getRevision() + 1;
        this.store.setBlocks(
          p.lectureId,
          snapshot.map((b) => ({ ...b, revision: nextRev })),
        );
        const updatedTurns = this.store.getQaTurns(p.lectureId).map((t) =>
          t.appliedEdit?.actionId === p.actionId
            ? { ...t, appliedEdit: { ...t.appliedEdit, undone: true } }
            : t,
        );
        this.store.setQaTurns(p.lectureId, updatedTurns);
        this.emitNotebookReset();
        this.replyOk(frame.intentId, { undone: true, qaTurns: updatedTurns });
        return;
      }
      case 'clearQa':
        this.store.clearQaTurns(p.lectureId);
        this.emitNotebookDelta({ qaTurns: [] });
        this.replyOk(frame.intentId);
        return;
      case 'polish':
      case 'rebuild': {
        const ref = this.store.setRefinement({
          lectureId: p.lectureId,
          phase: 'completed',
          label: 'Full session reviewed',
          progress: 1,
        });
        this.emitNotebookDelta({ refinement: ref });
        this.replyOk(frame.intentId, { ok: true, message: 'Notes are already clean.' });
        return;
      }
    }
  }

  private buildCaptureProjection(): CaptureProjection {
    return {
      lectureId: this.captureLectureId,
      captureState: this.captureState,
      activeSourceId: this.activeSourceId,
      captureSources: this.captureSources.map((s) => ({ ...s })),
      pendingChunks: this.pendingChunks,
      isSilenced: this.isSilenced,
      permissions: { ...this.permissions },
      lastAbnormalTermination: this.lastAbnormalTermination
        ? { ...this.lastAbnormalTermination }
        : null,
    };
  }

  private buildPlaybackProjection(): PlaybackProjection {
    const activeLec = this.store
      .getLectures()
      .find((l) => l.id === (this.playbackLectureId ?? this.store.getActiveLectureId()));
    return {
      lectureId: this.playbackLectureId,
      durationMs: this.playbackDurationMs,
      isPlaying: this.playbackIsPlaying,
      speed: this.playbackSpeed,
      available: Boolean(this.playbackLectureId || activeLec?.audioPath),
    };
  }

  private emitAllResets(): void {
    this.emitVaultReset();
    this.emitCaptureReset();
    this.emitPlaybackReset();
    this.emitNotebookReset();
    this.emitCaptureTelemetry();
    if (this.playbackLectureId) {
      this.emitPlaybackTelemetry();
    }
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

  private emitNotebookDelta(patch: Extract<StatePatch, { domain: 'notebook'; kind: 'delta' }>['patch']): void {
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

  private emitPlaybackReset(): void {
    this.generations.playback += 1;
    this.emit({
      frame: 'state_patch',
      kind: 'reset',
      generation: this.generations.playback,
      domain: 'playback',
      patch: this.buildPlaybackProjection(),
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
      lectureId: this.captureLectureId,
      captureState: this.captureState,
      elapsedMs: this.elapsedMs,
      rmsDb: this.rmsDb,
      pendingChunks: this.pendingChunks,
      isSilenced: this.isSilenced,
    };
    this.emit({ frame: 'telemetry', kind: 'capture', payload });
  }

  private emitPlaybackTelemetry(): void {
    const payload: PlaybackTelemetryPayload = {
      lectureId: this.playbackLectureId,
      positionMs: this.playbackPositionMs,
      durationMs: this.playbackDurationMs,
      isPlaying: this.playbackIsPlaying,
      speed: this.playbackSpeed,
    };
    this.emit({ frame: 'telemetry', kind: 'playback', payload });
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

  private nextUniqueLiveBlockId(baseId: string, existing: readonly NoteBlock[]): string {
    if (!existing.some((b) => b.id === baseId)) return baseId;
    let suffix = Math.max(2, this.liveSessionSeq);
    while (existing.some((b) => b.id === `${baseId}_s${suffix}`)) {
      suffix += 1;
    }
    return `${baseId}_s${suffix}`;
  }

  private startLiveSimulation(lectureId: string): void {
    this.stopLiveSimulation();
    this.liveTimer = setInterval(() => {
      if (this.disposed || this.captureState !== 'RECORDING') return;
      this.liveStep += 1;
      this.elapsedMs += 1000;
      this.rmsDb = -19 + ((this.liveStep % 4) - 2) * 3;
      this.emitCaptureTelemetry();

      const blockEndMs = this.elapsedMs;
      const blockStartMs = Math.max(0, blockEndMs - 1000);

      if (this.liveStep === 1) {
        this.emit({
          frame: 'telemetry',
          kind: 'caption',
          payload: {
            lectureId,
            text: 'Hôm nay chúng ta học về thuật toán tìm kiếm nhị phân và độ phức tạp...',
            timestampMs: this.elapsedMs,
            source: 'live_audio',
          },
        });
        const existing = this.store.getBlocks(lectureId);
        const prevBlock = existing[existing.length - 1];
        const sortKey = nextFractionalSortKey(prevBlock?.sortKey ?? null);
        const heading = makeLiveBlock(
          this.nextUniqueLiveBlockId(`live_b1_${lectureId}`, existing),
          lectureId,
          sortKey,
          'h1',
          'Binary Search & Complexity',
          blockStartMs,
          blockEndMs,
          this.clock(),
        );
        const applied = this.store.applyBlockDeltas(lectureId, [
          { type: 'insert', block: heading, afterBlockId: prevBlock?.id ?? null },
        ]);
        if (applied.length > 0) {
          this.emitNotebookDelta({
            lectureId,
            revision: this.store.getRevision(),
            mutations: applied,
          });
          this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: false });
        }
      } else if (this.liveStep === 2) {
        this.emit({
          frame: 'telemetry',
          kind: 'caption',
          payload: {
            lectureId,
            text: '...so the time complexity stays O(log n) on sorted arrays...',
            timestampMs: this.elapsedMs,
            source: 'live_audio',
          },
        });
        const existing = this.store.getBlocks(lectureId);
        const prevBlock = existing[existing.length - 1];
        const sortKey = nextFractionalSortKey(prevBlock?.sortKey ?? null);
        const para = makeLiveBlock(
          this.nextUniqueLiveBlockId(`live_b2_${lectureId}`, existing),
          lectureId,
          sortKey,
          'paragraph',
          'Binary search halves the search space on every comparison: $T(n) = O(\\log n)$.',
          blockStartMs,
          blockEndMs,
          this.clock(),
        );
        const applied = this.store.applyBlockDeltas(lectureId, [
          { type: 'insert', block: para, afterBlockId: prevBlock?.id ?? null },
        ]);
        if (applied.length > 0) {
          this.emitNotebookDelta({
            lectureId,
            revision: this.store.getRevision(),
            mutations: applied,
          });
          this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: false });
        }
      }
    }, 1000);
  }

  private stopLiveSimulation(): void {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
  }

  private getProtectedBlockIds(
    lectureId: string,
    blocks: readonly NoteBlock[],
  ): ReadonlySet<string> {
    if (typeof window === 'undefined') return new Set();
    const host = window as Window & { __KEYLEAF_NOTE_PRIVACY__?: unknown };
    if (!host.__KEYLEAF_NOTE_PRIVACY__ && !window.localStorage) {
      return new Set();
    }
    try {
      const snapshot = readPrivateNoteSnapshot(lectureId);
      const { marked, publicIds } = parsePrivateNoteSettings(snapshot);
      return privateBlockIds(blocks, marked, publicIds);
    } catch {
      return new Set(blocks.map((b) => b.id));
    }
  }

  private commitUserBlockMutation(
    intentId: string,
    lectureId: string,
    beforeBlocks: NoteBlock[],
    mutations: ReturnType<NotebookStore['applyUserEditBlock']>,
    meta: { source: 'manual_edit' | 'manual_create'; label: string; coalesceBlockId?: string },
  ): void {
    if (mutations.length > 0) {
      this.historyStore.recordMutation({
        lectureId,
        source: meta.source,
        label: meta.label,
        beforeBlocks,
        afterBlocks: this.store.getBlocks(lectureId),
        ...(meta.coalesceBlockId ? { coalesceBlockId: meta.coalesceBlockId } : {}),
      });
      this.emitNotebookDelta({
        lectureId,
        revision: this.store.getRevision(),
        mutations,
      });
      if (hasH1BlockDelta(mutations)) {
        this.maybeAutoTitleLecture(lectureId, {
          allowBodyFallback: false,
          onlyFromH1: true,
        });
      }
    }
    this.replyOk(intentId, { revision: this.store.getRevision() });
  }

  private maybeAutoTitleLecture(
    lectureId: string,
    options: { allowBodyFallback?: boolean; onlyFromH1?: boolean; emitDelta?: boolean } = {},
  ): boolean {
    if (this.disposed || !lectureId) return false;
    const blocks = this.store.getBlocks(lectureId);
    const changed = applyLectureAutoTitleUpdate({
      store: this.store,
      lectureId,
      privateBlockIds: this.getProtectedBlockIds(lectureId, blocks),
      userRenamedLectureIds: this.userRenamedLectureIds,
      autoAppliedTitleByLecture: this.autoAppliedTitleByLecture,
      allowBodyFallback: options.allowBodyFallback,
      onlyFromH1: options.onlyFromH1,
    });
    if (!changed) return false;
    if (options.emitDelta !== false) {
      this.emitNotebookDelta({ lectures: [...this.store.getLectures()] });
    }
    return true;
  }

  private reconcileStaleRecordingLectures(activeLectureId: string): void {
    const now = this.clock();
    for (const lec of this.store.getLectures()) {
      if (lec.id !== activeLectureId && lec.status === 'RECORDING') {
        this.store.updateLecture(lec.id, {
          status: 'COMPLETED',
          endedAt: lec.endedAt ?? now,
        });
      }
    }
  }

  private startPlaybackTimer(): void {
    this.stopPlaybackTimer();
    this.playbackTimer = setInterval(() => {
      if (this.disposed || !this.playbackIsPlaying) return;
      const nextPos = this.playbackPositionMs + Math.round(250 * this.playbackSpeed);
      if (nextPos >= this.playbackDurationMs) {
        this.playbackPositionMs = this.playbackDurationMs;
        this.playbackIsPlaying = false;
        this.stopPlaybackTimer();
        this.emitPlaybackReset();
      } else {
        this.playbackPositionMs = nextPos;
      }
      this.emitPlaybackTelemetry();
    }, 250);
  }

  private stopPlaybackTimer(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = null;
  }

  /**
   * Temporary backwards-compatible mock hook translator for existing browser E2E specs
   * (`flows-a-to-f.spec.ts`, `ux-audit.spec.ts`, `webkit-guardrails.spec.ts`, `App.dom.test.tsx`).
   * Strictly skipped whenever Android production WebView (`window.__voiceNoteHostLink`) is present.
   */
  private pushLegacyKotlinMessage(raw: unknown): boolean {
    const parsed = parseKotlinMessage(raw);
    if (!parsed) return false;
    this.translateAndEmitLegacy(parsed);
    return true;
  }

  private translateAndEmitLegacy(msg: KotlinToWebMessage): void {
    switch (msg.type) {
      case 'HydrateState': {
        const p = msg.payload;
        this.store.saveSettings({
          ...p.settings,
          theme: p.theme,
          ...(p.settings.hasApiKey === false && p.settings.apiKey.trim().length === 0
            ? { clearApiKey: true }
            : {}),
          ...(p.settings.hasCfAccess === false &&
          p.settings.cfAccessClientSecret.trim().length === 0
            ? { clearCfAccessSecret: true }
            : {}),
        });
        if (p.settings.vaultStatus === 'corrupted') {
          this.store.setVaultStatus('corrupted');
        } else if (p.settings.vaultStatus === 'ok') {
          this.store.setVaultStatus('ok');
        }
        this.store.replaceDocumentState({
          courses: p.courses,
          activeCourseId: p.activeCourseId,
          lectures: p.lectures,
          activeLectureId: p.activeLectureId,
          blocks: p.blocks,
          revision: p.revision,
        });
        this.captureLectureId = p.audioStatus.lectureId;
        this.captureState = p.audioStatus.captureState;
        this.elapsedMs = p.audioStatus.elapsedMs;
        this.rmsDb = p.audioStatus.rmsDb;
        this.pendingChunks = p.audioStatus.pendingChunks;
        this.isSilenced = p.audioStatus.isSilenced;
        this.permissions = { ...p.permissions };
        this.emitAllResets();
        return;
      }
      case 'ApplyPatchOps': {
        const p = msg.payload;
        this.store.applyBlockDeltas(p.lectureId, p.mutations);
        this.emitNotebookDelta({
          lectureId: p.lectureId,
          revision: p.revision,
          mutations: p.mutations,
        });
        return;
      }
      case 'LiveTranscript': {
        const tel: TelemetryFrame = {
          frame: 'telemetry',
          kind: 'caption',
          payload: {
            lectureId: msg.payload.lectureId,
            text: msg.payload.text,
            timestampMs: msg.payload.timestampMs,
            source: 'live_audio',
          },
        };
        this.emit(tel);
        return;
      }
      case 'AudioStatus': {
        const p = msg.payload;
        const coldChanged =
          p.lectureId !== this.captureLectureId ||
          p.captureState !== this.captureState ||
          p.pendingChunks !== this.pendingChunks ||
          p.isSilenced !== this.isSilenced;
        this.captureLectureId = p.lectureId;
        this.captureState = p.captureState;
        this.elapsedMs = p.elapsedMs;
        this.rmsDb = p.rmsDb;
        this.pendingChunks = p.pendingChunks;
        this.isSilenced = p.isSilenced;
        if (coldChanged) {
          this.emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: this.generations.capture,
            domain: 'capture',
            patch: {
              lectureId: this.captureLectureId,
              captureState: this.captureState,
              pendingChunks: this.pendingChunks,
              isSilenced: this.isSilenced,
            },
          });
        }
        this.emitCaptureTelemetry();
        return;
      }
      case 'PlaybackProgress': {
        const p = msg.payload;
        const coldChanged =
          p.lectureId !== this.playbackLectureId ||
          p.durationMs !== this.playbackDurationMs ||
          p.isPlaying !== this.playbackIsPlaying ||
          p.speed !== this.playbackSpeed;
        this.playbackLectureId = p.lectureId;
        this.playbackPositionMs = p.positionMs;
        this.playbackDurationMs = p.durationMs;
        this.playbackIsPlaying = p.isPlaying;
        this.playbackSpeed = p.speed;
        if (coldChanged) {
          this.emitPlaybackReset();
        }
        this.emitPlaybackTelemetry();
        return;
      }
      case 'SearchResults':
        this.emitNotebookDelta({
          searchQuery: msg.payload.query,
          searchHits: msg.payload.hits,
        });
        return;
      case 'TestConnectionResult':
        this.replyOk(msg.requestId ?? this.lastTestEndpointIntentId ?? 'mock_test_endpoint', msg.payload);
        return;
      case 'ExportResult':
        this.replyOk(msg.requestId ?? this.lastExportIntentId ?? 'mock_export_markdown', msg.payload);
        return;
    }
  }

  pushFrame(frame: HostToWebFrame): void {
    this.emit(frame);
  }

  setAbnormalTermination(info: AbnormalTerminationInfo | null): void {
    this.lastAbnormalTermination = info;
    this.emitCaptureReset();
  }

  private installWindowHook(win: Window): void {
    const hook: InMemoryHostMockHook = {
      pushFrame: (frame: HostToWebFrame) => {
        this.pushFrame(frame);
      },
      pushKotlinMessage: (raw: unknown) => this.pushLegacyKotlinMessage(raw),
      resetEmptyState: () => {
        this.stopLiveSimulation();
        this.stopPlaybackTimer();
        this.userRenamedLectureIds.clear();
        this.autoAppliedTitleByLecture.clear();
        this.store.resetEmptyState();
        this.captureLectureId = null;
        this.captureState = 'IDLE';
        this.elapsedMs = 0;
        this.rmsDb = -60;
        this.pendingChunks = 0;
        this.isSilenced = false;
        this.playbackLectureId = null;
        this.playbackPositionMs = 0;
        this.playbackDurationMs = 0;
        this.playbackIsPlaying = false;
        this.emitAllResets();
      },
      seedDemoWorkspace: () => {
        this.stopLiveSimulation();
        this.stopPlaybackTimer();
        this.userRenamedLectureIds.clear();
        this.autoAppliedTitleByLecture.clear();
        this.store.seedDemoWorkspace();
        this.captureLectureId = null;
        this.captureState = 'IDLE';
        this.elapsedMs = 0;
        this.rmsDb = -60;
        this.emitAllResets();
      },
      setOfflineQueue: (pendingChunks: number, online = pendingChunks === 0) => {
        this.pendingChunks = pendingChunks;
        if (this.win) this.win.dispatchEvent(new Event(online ? 'online' : 'offline'));
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.capture,
          domain: 'capture',
          patch: { pendingChunks: this.pendingChunks },
        });
        this.emitCaptureTelemetry();
      },
      setMicSilenced: (silenced: boolean) => {
        this.isSilenced = silenced;
        if (silenced) this.captureState = 'PAUSED';
        this.emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: this.generations.capture,
          domain: 'capture',
          patch: { isSilenced: this.isSilenced, captureState: this.captureState },
        });
        this.emitCaptureTelemetry();
      },
      setPermissions: (partial: Partial<PermissionStatus>) => {
        this.permissions = { ...this.permissions, ...partial };
        this.emitCaptureReset();
      },
      setAbnormalTermination: (info: AbnormalTerminationInfo | null) => {
        this.lastAbnormalTermination = info;
        this.emitCaptureReset();
      },
    };
    (win as unknown as { __keyleafMock: InMemoryHostMockHook }).__keyleafMock = hook;
  }
}

export function isDarkTheme(theme: AppTheme): boolean {
  return theme === 'dark';
}
