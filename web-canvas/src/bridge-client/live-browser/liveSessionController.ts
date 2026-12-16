import { clearAskSuggestions, setAskSuggestions } from '../../shared/askSuggestionsStore';
import type { AudioRecoveryBridge } from '../../shared/audioRecoveryTypes';
import { stripHeadingMarkdown, type NoteCapturePreferences } from '../../shared/noteFormatting';
import {
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteSnapshot,
} from '../../shared/notePrivacy';
import { validateImportedAudioFile } from '../audioImportValidation';
import type { HostErrorCode } from '../hostLink';
import type { NotebookStore } from '../notebookStore';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { RefinementStatus } from '../transport';
import type {
  AppSettings,
  BlockDelta,
  CaptureState,
  Lecture,
  LectureStatus,
  NoteBlock,
  PermissionStatus,
} from '../types';
import {
  AudioRecoveryScheduler,
  RECOVERY_STOP_DRAIN_CAP_MS,
} from './audioRecoveryScheduler';
import { AudioRecoveryStore } from './audioRecoveryStore';
import { auditDocumentRedundancy } from './liveDedupEngine';
import type { ConsolidateStreamEvent } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  inferHeadingTitleCandidate,
  LiveNoteSynthesisEngine,
  mergeRebuildRollbackBlocks,
  passesMonotonicGate,
  runDeterministicCleanupOps,
  type PcAiClientLike,
  type SanitizedPcOp,
} from './pcAiPipeline';
import {
  type AudioCaptureMode,
  type BrowserAudioSession,
  type BrowserAudioSessionCallbacks,
  type BrowserAudioSessionFactory,
  coalesceQueuedWavChunks,
  decodeSavedAudioSegmentsToSpeechChunks,
  hasAudibleSpeechInWav,
} from './pcAudioEngine';
import { savePcAudioBlob, type StudioCapturePreferences } from './pcStorage';
import {
  buildAiConfigFingerprint,
  classifyPipelineError,
  createCancelableSleeper,
  createDeferredVoid,
  createSingleFlightDrain,
  handleQueuedChunkFailure,
  hasMutableLectureBlocks,
  isPass2ReadyForIdleSilence,
  isPermanentBreakerKind,
  PipelineRecoveryTracker,
  resolveMidDrainPass2MinDrafts,
  runIdleConsolidationTask,
  selectPostDrainPass2,
  type AiCircuitBreakerState,
  type AiServiceFingerprintContext,
  type CancelableSleeper,
  type ClassifiedPipelineError,
} from './pipelineRetry';
import {
  deleteLectureAudio,
  type LectureAudioSegment,
  loadCombinedLectureAudioBlob,
  loadLectureAudioSegments,
  saveLectureAudioSegment,
  truncateLectureAudioSegments,
} from './sessionAudioStore';

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;
const MAX_COMMITTED_CHUNK_WINDOWS_PER_LECTURE = 64;

function applySimulatedInsertDelta(
  current: NoteBlock[],
  delta: Extract<BlockDelta, { type: 'insert' }>,
  blocked: ReadonlySet<string>,
): void {
  if (blocked.has(delta.block.id) || current.some((b) => b.id === delta.block.id)) return;
  const idx = delta.afterBlockId ? current.findIndex((b) => b.id === delta.afterBlockId) : -1;
  if (idx >= 0) current.splice(idx + 1, 0, delta.block);
  else current.push(delta.block);
}

function replaceSimulatedBlock(
  current: NoteBlock[],
  targetId: string,
  replacement: NoteBlock | null,
  blocked: ReadonlySet<string>,
): void {
  if (blocked.has(targetId) || (replacement && blocked.has(replacement.id))) return;
  const idx = current.findIndex((b) => b.id === targetId);
  if (idx < 0) return;
  if (replacement) current.splice(idx, 1, replacement);
  else current.splice(idx, 1);
}

function applySingleSimulatedDelta(
  current: NoteBlock[],
  delta: BlockDelta,
  blocked: ReadonlySet<string>,
): void {
  switch (delta.type) {
    case 'insert':
      applySimulatedInsertDelta(current, delta, blocked);
      return;
    case 'update':
      replaceSimulatedBlock(current, delta.block.id, delta.block, blocked);
      return;
    case 'retract':
      replaceSimulatedBlock(current, delta.blockId, null, blocked);
      return;
    case 'replace':
      replaceSimulatedBlock(current, delta.retractedBlockId, delta.replacement, blocked);
      return;
    default:
      return;
  }
}

function simulateHostedBlockDeltas(
  existingBlocks: readonly NoteBlock[],
  deltas: readonly BlockDelta[],
  protectedBlockIds: ReadonlySet<string>,
): NoteBlock[] {
  const current = [...existingBlocks];
  const blocked = new Set<string>(protectedBlockIds);
  for (const b of current) {
    if (b.status === 'user_locked') blocked.add(b.id);
  }
  for (const delta of deltas) {
    applySingleSimulatedDelta(current, delta, blocked);
  }
  return current.filter((b) => b.status !== 'retracted');
}

export function isMeaningfulTranscriptLine(raw: string): boolean {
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

type ConsolidationKind = 'none' | 'pass2' | 'master_review' | 'rebuild';

type CaptureRollbackTarget =
  | { mode: 'complete_new' }
  | {
      mode: 'restore';
      prevStatus: LectureStatus;
      prevEndedAt: number | null;
      prevDurationMs: number;
      prevAudioPath: string;
    };

export type CaptureActionResult =
  | { ok: true; lectureId: string }
  | { ok: false; code: HostErrorCode; userMessage: string };

export interface RebuildLectureResult {
  ok: boolean;
  message: string;
  errorCode?: HostErrorCode;
  emitToast: boolean;
}

export type PolishLectureResult =
  | { status: 'busy' }
  | { status: 'not_found' }
  | { status: 'done'; updated: boolean }
  | { status: 'error'; errorCode: HostErrorCode; message: string };

export interface LiveCaptureSnapshot {
  lectureId: string | null;
  captureState: CaptureState;
  elapsedMs: number;
  rmsDb: number;
  pendingChunks: number;
  isSilenced: boolean;
  permissions: PermissionStatus;
}

export interface LiveSessionHostDelegate {
  getCaptureMode(): AudioCaptureMode;
  getCapturePreferences(): StudioCapturePreferences;
  shouldKeepLocalAudio?(): boolean;
  getRefinementProgressScale(): 1 | 100;
  resetPlayer(): void;
  onCaptureStateChanged(): void;
  onCaptureTelemetry(): void;
  onCapturePendingChange(pendingChunks: number): void;
  onNotebookReset(requestId?: string | null): void;
  onPlaybackReset(): void;
  onBlockDeltas(lectureId: string, revision: number, mutations: BlockDelta[]): void;
  onLectureListChanged(): void;
  onLiveCaption(lectureId: string, text: string, timestampMs: number): void;
  onRefinementStatus(status: RefinementStatus): void;
  onAudioUpdated?(lectureId: string): void;
  onToast?(ok: boolean, message: string): void;
  onPipelineNotice?(code: HostErrorCode, userMessage: string): void;
  onDeleteBookmarkBlock?(lectureId: string, blockId: string): boolean;
  onManualSilenceNotice?(lectureId: string, startMs: number): void;
}

export interface HostedSessionAdapter {
  isActive: () => boolean;
  getServiceFingerprintContext: () => AiServiceFingerprintContext;
  bridge: HostedSynthesisBridge;
  onFallbackModel: (slot: 'fast' | 'deep', model: string | null) => void;
  classifyError: (err: unknown) => ClassifiedPipelineError;
}

export interface LiveSessionControllerOptions {
  store: NotebookStore;
  audioSessionFactory: BrowserAudioSessionFactory;
  aiClient: PcAiClientLike;
  hosted?: HostedSessionAdapter;
  audioRecoveryStore?: AudioRecoveryStore;
  enableWebSpeechPreview: boolean;
  clock: () => number;
  sleep?: (ms: number) => Promise<void>;
  delegate: LiveSessionHostDelegate;
}

function computeStreamTargetPercent(
  phase: RefinementStatus['phase'],
  evPhase: ConsolidateStreamEvent['phase'],
  chars: number,
): number {
  if (phase === 'deep_review') {
    return evPhase === 'thinking'
      ? Math.min(62, 18 + Math.round(44 * (1 - Math.exp(-chars / 2000))))
      : Math.min(94, 62 + Math.round(32 * (1 - Math.exp(-chars / 1000))));
  }
  return evPhase === 'thinking'
    ? Math.min(72, 48 + Math.round(24 * (1 - Math.exp(-chars / 1500))))
    : Math.min(94, 72 + Math.round(22 * (1 - Math.exp(-chars / 800))));
}

async function probeImportedAudioDurationMs(
  file: File,
  isDisposed: () => boolean,
): Promise<{ ok: true; durationMs: number } | { ok: false }> {
  if (typeof window === 'undefined') return { ok: true, durationMs: 0 };
  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtxCtor) return { ok: true, durationMs: 0 };

  const ctx = new AudioCtxCtor();
  try {
    const buf = await file.arrayBuffer();
    if (isDisposed()) return { ok: false };
    const decoded = await ctx.decodeAudioData(buf);
    if (isDisposed()) return { ok: false };
    const durationMs =
      Number.isFinite(decoded.duration) && decoded.duration > 0
        ? Math.round(decoded.duration * 1000)
        : 0;
    return { ok: true, durationMs };
  } catch {
    return { ok: false };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

export class LiveSessionController {
  private readonly store: NotebookStore;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly hosted?: HostedSessionAdapter;
  private readonly synthesisAiClient: PcAiClientLike;
  private synthesis: LiveNoteSynthesisEngine;
  private readonly hostedTranscriptsByLecture = new Map<string, string[]>();
  private readonly committedChunkWindows = new Map<string, Set<string>>();
  private userScopeEpoch = 0;
  private readonly enableWebSpeechPreview: boolean;
  private readonly clock: () => number;
  private readonly sleeper: CancelableSleeper;
  private readonly delegate: LiveSessionHostDelegate;
  private readonly recovery: PipelineRecoveryTracker;
  private readonly audioRecoveryStore: AudioRecoveryStore;
  private readonly audioRecoveryScheduler: AudioRecoveryScheduler;
  readonly audioRecoveryBridge: AudioRecoveryBridge;

  private activeSession: BrowserAudioSession | null = null;
  private pendingSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private captureState: CaptureState = 'IDLE';
  private elapsedMs = 0;
  private activeSegmentIndex = 0;
  private activeSegmentBaseOffsetMs = 0;
  private activeSegmentHadAudibleSpeech = false;
  private activeSegmentHadCaptionHint = false;
  private activeSegmentStartBlockCount = 0;
  private captureTransitionInFlight = false;
  private captureStateEpoch = 0;
  private rmsDb = -60;
  private silenced = false;
  private pendingChunksOverride: number | null = null;
  private permissions: PermissionStatus = {
    microphoneGranted: true,
    notificationsGranted: true,
    batteryUnrestricted: true,
  };

  private activeStopFinalize: Promise<void> | null = null;
  private activeStopLectureId: string | null = null;

  private chunkQueue: QueuedAudioChunk[] = [];
  private readonly drainRunner = createSingleFlightDrain();
  private consolidating = false;
  private consolidationKind: ConsolidationKind = 'none';
  private consolidationLectureId: string | null = null;
  private consolidationCancelToken = 0;
  private readonly lectureConsolidationTokens = new Map<string, number>();
  private activeConsolidation: Promise<void> | null = null;
  private lastConsolidationAtMs = 0;
  private pendingIdleConsolidationLectureId: string | null = null;
  private sseCaptionLockUntilMs = 0;

  private refinementResetTimer: ReturnType<typeof setTimeout> | null = null;
  private refinementLectureId: string | null = null;
  private refinementPhase: RefinementStatus['phase'] = 'idle';
  private refinementProgressPercent = 0;
  private disposed = false;

  private get drainingQueue(): boolean {
    return this.drainRunner.active;
  }

  constructor(options: LiveSessionControllerOptions) {
    this.store = options.store;
    this.audioSessionFactory = options.audioSessionFactory;
    this.aiClient = options.aiClient;
    this.hosted = options.hosted;
    this.enableWebSpeechPreview = options.enableWebSpeechPreview;
    this.clock = options.clock;
    this.sleeper = createCancelableSleeper(options.sleep);
    this.delegate = options.delegate;
    this.recovery = new PipelineRecoveryTracker(() => this.clock());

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
      consolidateDrafts: (settings, systemPrompt, draftsJson, modelOverride, onStreamEvent) => {
        const streamCancelToken = this.consolidationCancelToken;
        const streamLectureId = this.consolidationLectureId;
        return this.aiClient.consolidateDrafts(
          settings,
          systemPrompt,
          draftsJson,
          modelOverride,
          (ev) => {
            onStreamEvent?.(ev);
            this.handleConsolidationStreamEvent(ev, streamCancelToken, streamLectureId);
          },
        );
      },
      ...(this.aiClient.askLectureQuestion
        ? {
            askLectureQuestion: (settings, messages, onStreamEvent) =>
              this.aiClient.askLectureQuestion!(settings, messages, onStreamEvent),
          }
        : {}),
    };
    this.synthesisAiClient = synthesisAiClient;
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: synthesisAiClient });
    this.audioRecoveryStore =
      options.audioRecoveryStore ?? new AudioRecoveryStore({ clock: this.clock });
    this.audioRecoveryScheduler = new AudioRecoveryScheduler({
      store: this.audioRecoveryStore,
      aiClient: this.aiClient,
      clock: this.clock,
      sleep: options.sleep,
      host: {
        getActiveLectureId: () => this.store.getActiveLectureId(),
        getCaptureState: () => this.captureState,
        isLivePipelineBusy: () => this.drainingQueue || this.chunkQueue.length > 0 || this.consolidating,
        hasLecture: (lectureId) => this.store.getLectures().some((l) => l.id === lectureId),
        getLectureGlossary: (lectureId) => {
          const lec = this.store.getLectures().find((l) => l.id === lectureId);
          if (!lec) return '';
          return this.store.getCourses().find((c) => c.id === lec.courseId)?.glossaryHint ?? '';
        },
        getBlocks: (lectureId) => this.store.getBlocks(lectureId),
        getProtectedBlockIds: (lectureId) => this.getProtectedBlockIds(lectureId),
        getInternalSettings: () => this.store.getInternalSettings(),
        getCapturePreferences: () => this.delegate.getCapturePreferences(),
        getNextRevision: () => this.store.getRevision() + 1,
        isHostedModeActive: () => this.isHostedModeActive() && Boolean(this.hosted),
        getServiceFingerprintContext: () => this.getServiceFingerprintContext(),
        getHostedBridge: () => {
          if (!this.hosted || !this.hosted.isActive()) return null;
          try {
            return this.hosted.bridge;
          } catch {
            return null;
          }
        },
        onHostedFallbackModel: (slot, model) => this.hosted?.onFallbackModel(slot, model),
        classifyError: (err) => this.classifyError(err),
        getLiveAudioSegments: (lectureId) => this.getLiveAudioSegments(lectureId),
        shouldKeepLocalAudio: () => this.delegate.shouldKeepLocalAudio?.() ?? true,
        hasFallbackMasterAudio: (lectureId) =>
          Boolean(this.store.getLectures().find((l) => l.id === lectureId)?.audioPath),
        commitBlockDeltas: (lectureId, deltas) => {
          const applied = this.store.applyBlockDeltas(lectureId, deltas);
          if (applied.length > 0) {
            this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), applied);
          }
          return applied;
        },
        deleteBookmarkBlock: (lectureId, blockId) => {
          if (this.delegate.onDeleteBookmarkBlock) {
            return this.delegate.onDeleteBookmarkBlock(lectureId, blockId);
          }
          const mutations = this.store.applyUserDeleteBlock(lectureId, blockId);
          if (mutations.length > 0) {
            this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), mutations);
            return true;
          }
          return false;
        },
        onManualSilenceNotice: (lectureId, startMs) => {
          this.delegate.onManualSilenceNotice?.(lectureId, startMs);
        },
        onRefinementPhase: (lectureId, phase, label, progress) => {
          this.setRefinementStatus(lectureId, phase, label, progress);
        },
      },
    });
    this.audioRecoveryBridge = {
      getSnapshot: () => this.audioRecoveryScheduler.getSnapshot(),
      observe: (listener) => this.audioRecoveryScheduler.observe(listener),
      getPendingRecoveryCount: (lectureId) =>
        this.audioRecoveryScheduler.getPendingRecoveryCount(lectureId),
      retryClip: (lectureId, blockId) => this.audioRecoveryScheduler.retryClip(lectureId, blockId),
      retryLectureClips: (lectureId) => this.audioRecoveryScheduler.retryLectureClips(lectureId),
      pauseBatch: () => this.audioRecoveryScheduler.pauseBatch(),
      dismissClip: (lectureId, blockId) =>
        this.audioRecoveryScheduler.dismissClip(lectureId, blockId),
      observeResolved: (listener) => this.audioRecoveryScheduler.observeResolved(listener),
      setResolvedInterceptor: (interceptor) =>
        this.audioRecoveryScheduler.setResolvedInterceptor(interceptor),
    };
  }

  get isSilenced(): boolean {
    return this.silenced;
  }

  set isSilenced(value: boolean) {
    this.silenced = value;
  }

  getRecordingLectureId(): string | null {
    return this.recordingLectureId;
  }

  getCaptureState(): CaptureState {
    return this.captureState;
  }

  isCaptureTransitionInFlight(): boolean {
    return this.captureTransitionInFlight;
  }

  isConsolidatingOrDraining(): boolean {
    return this.consolidating || this.drainingQueue;
  }

  resetPipelineRecoveryState(kickDrain: boolean): void {
    this.recovery.reset();
    this.sleeper.wake();
    if (kickDrain && !this.disposed) {
      if (this.chunkQueue.length > 0) {
        void this.drainChunkQueue();
      }
      const fp = buildAiConfigFingerprint(
        this.store.getInternalSettings(),
        this.getServiceFingerprintContext(),
      );
      this.audioRecoveryScheduler.onConfigChanged(fp);
    }
  }

  handleNetworkOnline(): void {
    if (this.disposed) return;
    const breaker = this.getOpenCircuitBreaker(this.store.getInternalSettings());
    if (breaker && !isPermanentBreakerKind(breaker.kind)) {
      this.recovery.reset();
    }
    this.sleeper.wake();
    if (this.chunkQueue.length > 0) {
      void this.drainChunkQueue();
    }
    this.audioRecoveryScheduler.onNetworkOnline();
  }

  hydrateAudioRecovery(options?: { pruneOrphans?: boolean }): Promise<void> {
    if (options?.pruneOrphans === false) {
      return this.audioRecoveryScheduler.hydrateForCurrentScope(undefined);
    }
    const validBookmarkIds = new Set<string>();
    for (const lecture of this.store.getLectures()) {
      for (const block of this.store.getBlocks(lecture.id)) {
        if (block.status !== 'retracted' && block.type === 'audio_bookmark') {
          validBookmarkIds.add(block.id);
        }
      }
    }
    return this.audioRecoveryScheduler.hydrateForCurrentScope(validBookmarkIds);
  }

  cleanupDeletedBookmark(lectureId: string, blockId: string): void {
    void this.audioRecoveryScheduler.cancelAndPurgeBookmark(lectureId, blockId);
  }

  purgeExpiredAudioRecovery(): Promise<number> {
    return this.audioRecoveryScheduler.enforceTtlSweep();
  }

  handleUserScopeChange(options: {
    nextUserId: string | null;
    isSignOut: boolean;
    prevSaveLocalAudioBackup?: boolean;
  }): Promise<number> {
    this.userScopeEpoch += 1;
    this.captureStateEpoch += 1;
    this.consolidationCancelToken += 1;
    this.sleeper.cancel();
    this.recovery.reset();
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    void this.pendingSession?.stop().catch(() => undefined);
    this.pendingSession = null;
    void this.activeSession?.stop().catch(() => undefined);
    this.activeSession = null;

    this.recordingLectureId = null;
    this.captureState = 'IDLE';
    this.elapsedMs = 0;
    this.rmsDb = -60;
    this.pendingChunksOverride = null;
    this.pendingIdleConsolidationLectureId = null;
    this.chunkQueue = [];
    this.hostedTranscriptsByLecture.clear();
    this.committedChunkWindows.clear();
    this.lectureConsolidationTokens.clear();
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: this.synthesisAiClient });

    if (!this.disposed) {
      this.delegate.onCapturePendingChange(0);
      this.delegate.onCaptureTelemetry();
    }
    return this.audioRecoveryScheduler.handleUserScopeChange(options);
  }

  loadClipAudioForPlayback(
    lectureId: string,
    positionMs: number,
  ): Promise<{ blob: Blob; startMs: number; durationMs: number } | null> {
    return this.audioRecoveryScheduler.loadClipAudioForPlayback(lectureId, positionMs);
  }

  getPendingChunks(): number {
    return this.pendingChunksOverride ?? this.chunkQueue.length;
  }

  getCaptureSnapshot(pendingOverride?: number): LiveCaptureSnapshot {
    return {
      lectureId: this.recordingLectureId,
      captureState: this.captureState,
      elapsedMs: this.elapsedMs,
      rmsDb: this.rmsDb,
      pendingChunks: pendingOverride ?? this.getPendingChunks(),
      isSilenced: this.silenced,
      permissions: { ...this.permissions },
    };
  }

  getRecentTranscripts(lectureId: string): string[] {
    const local = this.synthesis.getRecentTranscripts(lectureId).filter(isMeaningfulTranscriptLine);
    const hosted = (this.hostedTranscriptsByLecture.get(lectureId) ?? []).filter(
      isMeaningfulTranscriptLine,
    );
    return hosted.length > 0 ? hosted : local;
  }

  private recordHostedTranscript(lectureId: string, text: string): void {
    const list = this.hostedTranscriptsByLecture.get(lectureId) ?? [];
    list.push(text);
    if (list.length > 24) {
      list.splice(0, list.length - 24);
    }
    this.hostedTranscriptsByLecture.set(lectureId, list);
  }

  private isHostedModeActive(): boolean {
    return Boolean(this.hosted?.isActive());
  }

  private classifyError(err: unknown): ClassifiedPipelineError {
    return this.hosted ? this.hosted.classifyError(err) : classifyPipelineError(err);
  }

  private getProtectedBlockIds(
    lectureId: string,
    blocks?: readonly NoteBlock[],
  ): ReadonlySet<string> {
    const currentBlocks = blocks ?? this.store.getBlocks(lectureId);
    if (typeof window === 'undefined') return new Set();
    const host = window as Window & { __KEYLEAF_NOTE_PRIVACY__?: unknown };
    if (!host.__KEYLEAF_NOTE_PRIVACY__ && !window.localStorage) {
      return new Set();
    }
    try {
      const snapshot = readPrivateNoteSnapshot(lectureId);
      const { marked, publicIds } = parsePrivateNoteSettings(snapshot);
      return privateBlockIds(currentBlocks, marked, publicIds);
    } catch {
      return new Set(currentBlocks.map((b) => b.id));
    }
  }

  private chunkWindowKey(startMs: number, endMs: number): string {
    const safeStart = Math.max(0, Math.round(startMs));
    const safeEnd = Math.max(safeStart, Math.round(endMs));
    return `${safeStart}..${safeEnd}`;
  }

  private hasCommittedChunkWindow(lectureId: string, startMs: number, endMs: number): boolean {
    return this.committedChunkWindows.get(lectureId)?.has(this.chunkWindowKey(startMs, endMs)) ?? false;
  }

  private recordCommittedChunkWindow(lectureId: string, startMs: number, endMs: number): void {
    const key = this.chunkWindowKey(startMs, endMs);
    let set = this.committedChunkWindows.get(lectureId);
    if (!set) {
      set = new Set<string>();
      this.committedChunkWindows.set(lectureId, set);
    }
    if (set.has(key)) return;
    if (set.size >= MAX_COMMITTED_CHUNK_WINDOWS_PER_LECTURE) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
  }

  private clearCommittedChunkWindows(lectureId: string): void {
    this.committedChunkWindows.delete(lectureId);
  }

  private commitHostedPolishDeltasWithGate(
    lectureId: string,
    deltas: readonly BlockDelta[],
    protectedBlockIds: ReadonlySet<string>,
  ): number {
    let appliedCount = 0;
    if (deltas.length > 0) {
      const currentBlocks = this.store.getBlocks(lectureId);
      const beforeAudit = auditDocumentRedundancy(currentBlocks, protectedBlockIds);
      const simBlocks = simulateHostedBlockDeltas(currentBlocks, deltas, protectedBlockIds);
      const afterAudit = auditDocumentRedundancy(simBlocks, protectedBlockIds);
      if (passesMonotonicGate(beforeAudit, afterAudit)) {
        appliedCount += this.commitHostedBlockDeltas(lectureId, deltas);
      }
    }

    const latestBlocks = this.store.getBlocks(lectureId);
    const cleanupOps = runDeterministicCleanupOps(latestBlocks, protectedBlockIds);
    if (cleanupOps.length > 0) {
      const beforeCleanup = auditDocumentRedundancy(latestBlocks, protectedBlockIds);
      const simClean = applySanitizedOpsToBlocks(lectureId, latestBlocks, 1, cleanupOps);
      const afterCleanup = auditDocumentRedundancy(simClean.blocks, protectedBlockIds);
      if (passesMonotonicGate(beforeCleanup, afterCleanup)) {
        appliedCount += this.commitSanitizedOps(lectureId, cleanupOps, { renameSession: false });
      }
    }
    return appliedCount;
  }

  commitHostedBlockDeltas(lectureId: string, deltas: readonly BlockDelta[]): number {
    if (deltas.length === 0) return 0;
    const applied = this.store.applyBlockDeltas(lectureId, deltas);
    if (applied.length === 0) return 0;
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), applied);
    return applied.length;
  }

  getMeetingCaptionHints(lectureId: string): readonly string[] {
    return this.synthesis.getMeetingCaptionHints(lectureId);
  }

  addMeetingCaptionHint(
    lectureId: string,
    hint: { speaker: string | null; text: string; lineId: string | null },
  ): void {
    if (this.recordingLectureId === lectureId && hint.text.trim().length > 0) {
      this.activeSegmentHadCaptionHint = true;
    }
    this.synthesis.addMeetingCaptionHint(lectureId, hint);
  }

  markStarted(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.sleeper.cancel();
    this.recovery.reset();
    this.captureStateEpoch += 1;
    this.consolidationCancelToken += 1;
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    void this.pendingSession?.stop().catch(() => undefined);
    this.pendingSession = null;
    void this.activeSession?.stop().catch(() => undefined);
    this.activeSession = null;
    this.audioRecoveryScheduler.dispose();
  }

  grantAllPermissions(): void {
    this.permissions = {
      microphoneGranted: true,
      notificationsGranted: true,
      batteryUnrestricted: true,
    };
  }

  handlePageHide(): void {
    if (this.disposed || !this.recordingLectureId) return;
    const existing = this.store.getLectures().find((l) => l.id === this.recordingLectureId);
    if (!existing) return;
    const nextDurationMs = Math.max(existing.durationMs, this.elapsedMs);
    if (nextDurationMs > existing.durationMs) {
      this.store.updateLecture(existing.id, { durationMs: nextDurationMs });
    }
  }

  cleanupDeletedLecture(lectureId: string): void {
    this.cancelConsolidationIfTargeting(lectureId, true);
    const prevQueueLen = this.chunkQueue.length;
    this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lectureId);
    this.synthesis.clearLecture(lectureId);
    this.hostedTranscriptsByLecture.delete(lectureId);
    this.clearCommittedChunkWindows(lectureId);
    clearAskSuggestions(lectureId);
    void this.audioRecoveryScheduler.cancelAndPurgeLectures([lectureId]);
    if (this.recordingLectureId === lectureId) {
      void this.stopRecordingSession(lectureId, false, true);
      return;
    }
    if (prevQueueLen !== this.chunkQueue.length && !this.disposed) {
      this.delegate.onCapturePendingChange(this.getPendingChunks());
    }
    void deleteLectureAudio(lectureId).catch(() => undefined);
  }

  cleanupDeletedLectures(lectureIds: readonly string[]): void {
    for (const lecId of lectureIds) {
      this.cleanupDeletedLecture(lecId);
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
    this.delegate.onNotebookReset(null);
    return lecture.id;
  }

  async importAudioFile(courseId: string, file: File): Promise<string | null> {
    if (this.disposed || !courseId.trim()) return null;
    if (!this.store.getCourses().some((c) => c.id === courseId)) return null;

    const validated = validateImportedAudioFile(file);
    if (!validated.ok) return null;

    const probed = await probeImportedAudioDurationMs(file, () => this.disposed);
    if (!probed.ok || this.disposed || !this.store.getCourses().some((c) => c.id === courseId)) {
      return null;
    }

    const lecture = this.store.createLecture(courseId, validated.title);
    const saved = await this.saveImportedAudioForLecture(
      lecture.id,
      file,
      probed.durationMs,
      validated.filename,
    );
    if (!saved) return null;

    this.delegate.onNotebookReset(null);
    const settings = this.store.getInternalSettings();
    const canAutoRebuild = this.isHostedModeActive()
      ? true
      : settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0;
    if (canAutoRebuild) {
      void this.rebuildLectureFromAudio(lecture.id)
        .then((res) => {
          if (this.disposed) return;
          if (res.ok) {
            if (res.emitToast) {
              this.delegate.onToast?.(true, res.message);
            }
            return;
          }
          if (
            res.errorCode === 'NOT_FOUND' &&
            !this.store.getLectures().some((l) => l.id === lecture.id)
          ) {
            return;
          }
          if (this.delegate.onPipelineNotice) {
            this.delegate.onPipelineNotice(res.errorCode ?? 'NETWORK_ERROR', res.message);
          } else if (res.emitToast) {
            this.delegate.onToast?.(false, res.message);
          }
        })
        .catch(() => undefined);
    }
    return lecture.id;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return loadCombinedLectureAudioBlob(lectureId);
  }

  async getLiveAudioSegments(lectureId: string): Promise<LectureAudioSegment[] | null> {
    if (this.recordingLectureId !== lectureId || !this.activeSession?.getLiveAudioSnapshot) {
      return null;
    }
    const [saved, snapshot] = await Promise.all([
      loadLectureAudioSegments(lectureId).catch(() => []),
      this.activeSession.getLiveAudioSnapshot().catch(() => null),
    ]);
    if (!snapshot || snapshot.blob.size === 0) {
      return saved.length > 0 ? saved : null;
    }
    const merged = saved.slice(0, this.activeSegmentIndex);
    merged.push({ blob: snapshot.blob, durationMs: snapshot.durationMs });
    return merged;
  }

  // ─── Capture Lifecycle ─────────────────────────────────────────────────────

  async startCapture(
    courseId: string,
    title: string | null,
    requestId: string | null = null,
  ): Promise<CaptureActionResult> {
    if (this.captureTransitionInFlight) {
      return { ok: false, code: 'CONFLICT', userMessage: 'Recording is already in progress.' };
    }
    if (this.isRebuildingNotes()) {
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Cannot start recording while rebuilding notes.',
      };
    }

    this.captureTransitionInFlight = true;
    try {
      if (this.activeStopFinalize) {
        await this.activeStopFinalize;
      }
      if (this.recordingLectureId) {
        await this.stopRecordingSession(this.recordingLectureId, false);
      }
      if (this.disposed) {
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Recording session was cancelled before capture started.',
        };
      }
      if (this.isRebuildingNotes()) {
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Cannot start recording while rebuilding notes.',
        };
      }
      this.captureStateEpoch += 1;
      if (this.delegate.getCaptureMode() === 'meeting') {
        return await this.launchDeferredMeetingCapture({
          kind: 'new',
          courseId,
          title,
          requestId,
        });
      }
      this.delegate.resetPlayer();
      this.resetPipelineRecoveryState(true);
      const lecture = this.store.createLecture(courseId, title);
      return await this.launchCaptureSession({
        lectureId: lecture.id,
        segmentIndex: 0,
        baseOffsetMs: 0,
        requestId,
        rollback: { mode: 'complete_new' },
      });
    } finally {
      this.captureTransitionInFlight = false;
    }
  }

  pauseCapture(lectureId: string): void {
    if (this.recordingLectureId !== lectureId) return;
    this.captureStateEpoch += 1;
    this.activeSession?.pause();
    const existing = this.store.getLectures().find((l) => l.id === lectureId);
    this.store.updateLecture(lectureId, {
      status: 'PAUSED',
      durationMs: Math.max(existing?.durationMs ?? 0, this.elapsedMs),
    });
    this.captureState = 'PAUSED';
    this.rmsDb = -60;
    this.delegate.onCaptureStateChanged();
    this.delegate.onNotebookReset(null);
  }

  async resumeCapture(lectureId: string): Promise<CaptureActionResult> {
    if (this.captureTransitionInFlight) {
      return { ok: false, code: 'CONFLICT', userMessage: 'Recording is already in progress.' };
    }

    if (this.recordingLectureId === lectureId && this.activeSession !== null) {
      const inMemoryResult = await this.tryResumeLiveInMemorySession(lectureId);
      if (inMemoryResult) {
        return inMemoryResult;
      }
    }

    const conflict = this.checkReopenPreconditions(lectureId);
    if (conflict) {
      return conflict;
    }

    this.captureTransitionInFlight = true;
    try {
      this.cancelConsolidationIfTargeting(lectureId);
      if (this.activeStopFinalize) {
        await this.activeStopFinalize;
      }
      if (this.disposed) {
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Recording session was cancelled before capture started.',
        };
      }
      const postWaitConflict = this.checkReopenPreconditions(lectureId);
      if (postWaitConflict) {
        return postWaitConflict;
      }
      return await this.reopenExistingLectureCapture(lectureId);
    } finally {
      this.captureTransitionInFlight = false;
    }
  }

  async stopRecordingSession(
    lectureId: string,
    consolidateAtEnd: boolean,
    discardAudio = false,
    onCaptureStopped?: (summary?: { noSpeechDetected?: boolean }) => void,
  ): Promise<void> {
    if (this.activeStopFinalize && this.activeStopLectureId === lectureId) {
      await this.activeStopFinalize;
      if (discardAudio) {
        await deleteLectureAudio(lectureId).catch(() => undefined);
      }
      onCaptureStopped?.();
      return;
    }

    const wasOwningLecture = this.recordingLectureId === lectureId;
    if (!wasOwningLecture) {
      await this.handleNonOwnerStop(lectureId, discardAudio);
      onCaptureStopped?.();
      return;
    }

    const elapsed = this.elapsedMs;
    const segIndex = this.activeSegmentIndex;
    const baseOffset = this.activeSegmentBaseOffsetMs;
    const session = this.activeSession;
    const stopToken = this.getLectureConsolidationToken(lectureId);
    const hadAudibleSpeechBeforeStop = this.activeSegmentHadAudibleSpeech;
    const hadCaptionHintBeforeStop = this.activeSegmentHadCaptionHint;
    const startBlockCount = this.activeSegmentStartBlockCount;

    this.resetOwnedLiveCaptureState(lectureId);

    const finalizePromise = this.finalizeOwnedSessionStop({
      lectureId,
      session,
      segIndex,
      elapsed,
      baseOffset,
      discardAudio,
    });
    this.activeStopFinalize = finalizePromise;
    this.activeStopLectureId = lectureId;

    try {
      await finalizePromise;
    } finally {
      if (this.activeStopFinalize === finalizePromise) {
        this.activeStopFinalize = null;
        this.activeStopLectureId = null;
      }
    }

    const segDurationMs = Math.max(0, Math.round(elapsed - baseOffset));
    const hasQueuedForLecture = this.chunkQueue.some((item) => item.lectureId === lectureId);
    const blocksAfterStop = this.store.getActiveBlocks(lectureId).length;
    const noSpeechDetected =
      !discardAudio &&
      segDurationMs >= 400 &&
      !hadAudibleSpeechBeforeStop &&
      !hadCaptionHintBeforeStop &&
      !hasQueuedForLecture &&
      blocksAfterStop <= startBlockCount;

    if (noSpeechDetected && !this.disposed) {
      this.delegate.onToast?.(true, 'No speech detected in this recording.');
    }

    onCaptureStopped?.(noSpeechDetected ? { noSpeechDetected: true } : undefined);

    if (
      consolidateAtEnd &&
      !discardAudio &&
      !noSpeechDetected &&
      !this.disposed &&
      this.recordingLectureId !== lectureId &&
      this.getLectureConsolidationToken(lectureId) === stopToken &&
      this.store.getLectures().some((l) => l.id === lectureId)
    ) {
      await this.runPostStopConsolidation(lectureId, stopToken);
    }
  }

  // ─── Consolidation, Polish & Rebuild ───────────────────────────────────────

  async polishLecture(
    lectureId: string,
    options: { emitToastResult?: boolean } = {},
  ): Promise<PolishLectureResult> {
    const emitToastResult = options.emitToastResult ?? false;
    if (this.isBusyForPolish(true)) {
      return { status: 'busy' };
    }
    if (this.activeStopFinalize) {
      await this.activeStopFinalize;
    }
    while (this.activeConsolidation && this.consolidationKind === 'pass2') {
      await this.activeConsolidation;
    }
    if (this.isBusyForPolish(false)) {
      return { status: 'busy' };
    }
    if (!this.store.getLectures().some((l) => l.id === lectureId)) {
      return { status: 'not_found' };
    }
    try {
      const updated = await this.runMasterReviewPass(
        lectureId,
        this.delegate.getCapturePreferences(),
        emitToastResult,
        !emitToastResult,
      );
      return { status: 'done', updated };
    } catch (err) {
      const classified = this.classifyError(err);
      return {
        status: 'error',
        errorCode: classified.hostErrorCode,
        message: classified.userMessage || 'Could not polish notes right now.',
      };
    }
  }

  async rebuildLectureFromAudio(lectureId: string): Promise<RebuildLectureResult> {
    if (this.isBusyForRebuild()) {
      return {
        ok: false,
        message: 'Cannot rebuild while capture or review is running.',
        errorCode: 'CONFLICT',
        emitToast: false,
      };
    }
    if (this.activeStopFinalize) {
      await this.activeStopFinalize;
    }
    if (this.isBusyForRebuild()) {
      return {
        ok: false,
        message: 'Cannot rebuild while capture or review is running.',
        errorCode: 'CONFLICT',
        emitToast: false,
      };
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) {
      return {
        ok: false,
        message: 'Session could not be found.',
        errorCode: 'NOT_FOUND',
        emitToast: false,
      };
    }

    return this.executeRebuildFromAudio(lecture);
  }

  commitSanitizedOps(
    lectureId: string,
    ops: SanitizedPcOp[],
    { renameSession = true } = {},
  ): number {
    if (ops.length === 0) return 0;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return 0;
    const existing = this.store.getBlocks(lectureId);
    if (renameSession) {
      this.maybeRenameUntitledSession(lectureId, existing, ops);
    }
    const { blocks, mutations } = applySanitizedOpsToBlocks(
      lectureId,
      existing,
      this.store.getRevision() + 1,
      ops,
    );
    if (mutations.length === 0) return 0;
    this.store.setBlocks(lectureId, blocks);
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), mutations);
    return mutations.length;
  }

  // ─── Private Helpers: Capture & Stop Finalization ──────────────────────────

  private isRebuildingNotes(): boolean {
    return this.consolidationKind === 'rebuild';
  }

  private getLectureConsolidationToken(lectureId: string): number {
    return this.lectureConsolidationTokens.get(lectureId) ?? 0;
  }

  private bumpLectureConsolidationToken(lectureId: string): void {
    this.lectureConsolidationTokens.set(lectureId, this.getLectureConsolidationToken(lectureId) + 1);
  }

  private cancelConsolidationIfTargeting(lectureId: string, includeRebuild = false): void {
    this.bumpLectureConsolidationToken(lectureId);
    if (
      includeRebuild &&
      this.consolidationKind === 'rebuild' &&
      this.consolidationLectureId === lectureId
    ) {
      // Retain rebuild lock until executeRebuildFromAudio() unwinds so no concurrent
      // rebuild/capture overlaps on the shared cancelable sleeper or synthesis pipeline.
      this.consolidationCancelToken += 1;
      this.pendingChunksOverride = null;
      if (this.refinementLectureId === lectureId && this.refinementPhase !== 'idle') {
        this.setRefinementStatus(null, 'idle', '', 0);
      }
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      this.sleeper.wake();
      return;
    }

    const isCancelableKind =
      this.consolidationKind === 'master_review' || this.consolidationKind === 'pass2';

    if (isCancelableKind && this.consolidationLectureId === lectureId) {
      this.consolidationCancelToken += 1;
      this.consolidating = false;
      this.consolidationKind = 'none';
      this.consolidationLectureId = null;
      this.activeConsolidation = null;
      this.pendingChunksOverride = null;
      this.setRefinementStatus(null, 'idle', '', 0);
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      return;
    }

    if (this.refinementLectureId === lectureId && this.refinementPhase !== 'idle') {
      this.consolidationCancelToken += 1;
      this.setRefinementStatus(null, 'idle', '', 0);
    }
  }

  private checkReopenPreconditions(lectureId: string): CaptureActionResult | null {
    const hasActiveOtherCapture =
      (this.recordingLectureId !== null && this.recordingLectureId !== lectureId) ||
      this.captureState !== 'IDLE';
    if (hasActiveOtherCapture) {
      return { ok: false, code: 'CONFLICT', userMessage: 'Recording is already in progress.' };
    }
    if (this.isRebuildingNotes()) {
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Cannot continue recording while rebuilding notes.',
      };
    }
    if (!this.store.getLectures().some((l) => l.id === lectureId)) {
      return { ok: false, code: 'NOT_FOUND', userMessage: 'Session could not be found.' };
    }
    return null;
  }

  private async tryResumeLiveInMemorySession(
    lectureId: string,
  ): Promise<CaptureActionResult | null> {
    if (this.recordingLectureId !== lectureId || this.activeSession === null) {
      return null;
    }
    if (this.captureState === 'RECORDING') {
      this.silenced = false;
      this.delegate.onCaptureStateChanged();
      return { ok: true, lectureId };
    }
    if (this.captureState !== 'PAUSED') {
      return null;
    }

    const epoch = this.captureStateEpoch;
    const session = this.activeSession;
    const repauseIfStillPaused = () => {
      if (
        !this.disposed &&
        this.activeSession === session &&
        this.recordingLectureId === lectureId &&
        this.captureState === 'PAUSED'
      ) {
        session.pause();
      }
    };
    this.captureTransitionInFlight = true;
    try {
      await session.resume();
    } catch {
      repauseIfStillPaused();
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        userMessage: 'Allow microphone access to start recording.',
      };
    } finally {
      this.captureTransitionInFlight = false;
    }

    if (
      this.disposed ||
      epoch !== this.captureStateEpoch ||
      this.recordingLectureId !== lectureId ||
      this.activeSession !== session
    ) {
      repauseIfStillPaused();
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Recording session was cancelled before capture started.',
      };
    }

    this.store.updateLecture(lectureId, { status: 'RECORDING', endedAt: null });
    this.captureState = 'RECORDING';
    this.silenced = false;
    this.delegate.onCaptureStateChanged();
    this.delegate.onNotebookReset(null);
    return { ok: true, lectureId };
  }

  private async reopenExistingLectureCapture(lectureId: string): Promise<CaptureActionResult> {
    const existingSegments = await loadLectureAudioSegments(lectureId);
    if (this.disposed) {
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Recording session was cancelled before capture started.',
      };
    }

    const currentLecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!currentLecture) {
      return { ok: false, code: 'NOT_FOUND', userMessage: 'Session could not be found.' };
    }
    if (this.isRebuildingNotes()) {
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Cannot continue recording while rebuilding notes.',
      };
    }

    const segmentIndex = existingSegments.length;
    const existingSegmentsDurationMs = existingSegments.reduce(
      (sum, seg) => sum + seg.durationMs,
      0,
    );
    const baseOffsetMs = Math.max(currentLecture.durationMs, existingSegmentsDurationMs);
    const rollback: CaptureRollbackTarget = {
      mode: 'restore',
      prevStatus: currentLecture.status,
      prevEndedAt: currentLecture.endedAt,
      prevDurationMs: currentLecture.durationMs,
      prevAudioPath: currentLecture.audioPath,
    };

    this.captureStateEpoch += 1;
    if (this.delegate.getCaptureMode() === 'meeting') {
      return await this.launchDeferredMeetingCapture({
        kind: 'reopen',
        lectureId: currentLecture.id,
        segmentIndex,
        baseOffsetMs,
        rollback,
      });
    }
    this.cancelConsolidationIfTargeting(currentLecture.id);
    this.delegate.resetPlayer();
    this.resetPipelineRecoveryState(true);
    this.synthesis.resetStreamingBoundary(currentLecture.id);
    this.store.selectLecture(currentLecture.id);
    this.store.updateLecture(currentLecture.id, {
      status: 'RECORDING',
      endedAt: null,
      audioPath: currentLecture.audioPath || `${currentLecture.id}.webm`,
    });

    return this.launchCaptureSession({
      lectureId: currentLecture.id,
      segmentIndex,
      baseOffsetMs,
      requestId: null,
      rollback,
    });
  }

  private handleAudioCheckpoint(
    lectureId: string,
    segmentIndex: number,
    blob: Blob,
    segElapsedMs: number,
    totalElapsedMs: number,
  ): void {
    if (this.disposed || this.recordingLectureId !== lectureId) return;
    const currentLec = this.store.getLectures().find((l) => l.id === lectureId);
    if (!currentLec) return;
    const safeSegMs = Math.max(0, Math.round(segElapsedMs));
    if (this.delegate.shouldKeepLocalAudio?.() ?? true) {
      void saveLectureAudioSegment(lectureId, segmentIndex, blob, safeSegMs)
        .then(() => {
          if (!this.disposed) {
            this.delegate.onAudioUpdated?.(lectureId);
          }
        })
        .catch(() => undefined);
    }
    const nextDurationMs = Math.max(currentLec.durationMs, totalElapsedMs);
    if (nextDurationMs > currentLec.durationMs) {
      this.store.updateLecture(lectureId, { durationMs: nextDurationMs });
    }
  }

  private restoreOrCompleteLecture(
    lectureId: string,
    rollback: CaptureRollbackTarget,
    deleteIfNeverStarted = false,
  ): void {
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return;
    if (rollback.mode === 'restore') {
      this.store.updateLecture(lectureId, {
        status: rollback.prevStatus,
        endedAt: rollback.prevEndedAt,
        durationMs: rollback.prevDurationMs,
        audioPath: rollback.prevAudioPath,
      });
      return;
    }
    if (deleteIfNeverStarted) {
      this.store.deleteLecture(lectureId);
      return;
    }
    this.store.updateLecture(lectureId, { status: 'COMPLETED', endedAt: this.clock() });
  }

  private clearLiveCaptureFields(): void {
    this.captureStateEpoch += 1;
    this.activeSession = null;
    this.recordingLectureId = null;
    this.captureState = 'IDLE';
    this.elapsedMs = 0;
    this.activeSegmentIndex = 0;
    this.activeSegmentBaseOffsetMs = 0;
    this.activeSegmentHadAudibleSpeech = false;
    this.activeSegmentHadCaptionHint = false;
    this.activeSegmentStartBlockCount = 0;
    this.rmsDb = -60;
    this.silenced = false;
  }

  private applyFailedCaptureRollback(
    lectureId: string,
    sessionRef: BrowserAudioSession | null,
    rollback: CaptureRollbackTarget,
    markPermissionDenied: boolean,
    deleteIfNeverStarted = false,
  ): void {
    const ownsActiveCapture =
      sessionRef !== null
        ? this.activeSession === sessionRef
        : this.recordingLectureId === lectureId;

    if (!ownsActiveCapture) return;

    if (markPermissionDenied) {
      this.permissions = { ...this.permissions, microphoneGranted: false };
    }
    this.clearLiveCaptureFields();
    this.restoreOrCompleteLecture(lectureId, rollback, deleteIfNeverStarted);

    if (!this.disposed) {
      this.delegate.onCaptureStateChanged();
      this.delegate.onNotebookReset(null);
    }
  }

  private buildAudioSessionCallbacks(params: {
    getLectureId: () => string | null;
    segmentIndex: number;
    baseOffsetMs: number;
    onMicError: (msg: string) => void;
  }): BrowserAudioSessionCallbacks {
    const { getLectureId, segmentIndex, baseOffsetMs, onMicError } = params;
    const initialPrefs = this.delegate.getCapturePreferences();
    return {
      captureMode: this.delegate.getCaptureMode(),
      capturePace: initialPrefs.capturePace,
      micSensitivity: initialPrefs.micSensitivity,
      enableDenoise: initialPrefs.noiseSuppression,
      getMicSensitivity: () => this.delegate.getCapturePreferences().micSensitivity,
      isDenoiseEnabled: () => this.delegate.getCapturePreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview,
      initialElapsedMs: baseOffsetMs,
      onLevel: (rmsDb, elapsedMs) => {
        const lectureId = getLectureId();
        if (!lectureId || this.recordingLectureId !== lectureId) return;
        this.rmsDb = rmsDb;
        this.elapsedMs = elapsedMs;
        this.delegate.onCaptureTelemetry();
      },
      onAudioCheckpoint: (blob, segElapsedMs, totalElapsedMs) => {
        const lectureId = getLectureId();
        if (!lectureId) return;
        this.handleAudioCheckpoint(lectureId, segmentIndex, blob, segElapsedMs, totalElapsedMs);
      },
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        const lectureId = getLectureId();
        if (this.disposed || !lectureId || !this.store.getLectures().some((l) => l.id === lectureId)) {
          return;
        }
        if (!hasAudibleSpeechInWav(wavBytes)) {
          return;
        }
        if (this.recordingLectureId === lectureId) {
          this.activeSegmentHadAudibleSpeech = true;
        }
        const safeStartMs = Math.max(baseOffsetMs, startMs);
        const safeEndMs = Math.max(safeStartMs, endMs);
        this.chunkQueue.push({
          lectureId,
          wavBytes,
          startMs: safeStartMs,
          endMs: safeEndMs,
          retries: 0,
        });
        this.delegate.onCapturePendingChange(this.getPendingChunks());
        this.delegate.onCaptureTelemetry();
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        const lectureId = getLectureId();
        if (!lectureId) return;
        this.handleIdleSilenceSignal(lectureId, silenceMs);
      },
      onInterimSpeech: (interimText) => {
        const lectureId = getLectureId();
        if (!lectureId) return;
        this.handleInterimSpeechText(lectureId, interimText);
      },
      onMicError,
    };
  }

  private async launchDeferredMeetingCapture(
    target:
      | { kind: 'new'; courseId: string; title: string | null; requestId: string | null }
      | {
          kind: 'reopen';
          lectureId: string;
          segmentIndex: number;
          baseOffsetMs: number;
          rollback: CaptureRollbackTarget;
        },
  ): Promise<CaptureActionResult> {
    let sessionLectureId: string | null = target.kind === 'reopen' ? target.lectureId : null;
    let startSettled = false;
    let rolledBack = false;
    let micErrorMessage: string | null = null;
    let sessionRef: BrowserAudioSession | null = null;
    const segmentIndex = target.kind === 'reopen' ? target.segmentIndex : 0;
    const baseOffsetMs = target.kind === 'reopen' ? target.baseOffsetMs : 0;
    const rollback: CaptureRollbackTarget =
      target.kind === 'reopen' ? target.rollback : { mode: 'complete_new' };

    const session = this.audioSessionFactory(
      this.buildAudioSessionCallbacks({
        getLectureId: () => sessionLectureId,
        segmentIndex,
        baseOffsetMs,
        onMicError: (msg) => {
          micErrorMessage = msg;
          if (startSettled && sessionLectureId && !rolledBack) {
            rolledBack = true;
            this.applyFailedCaptureRollback(sessionLectureId, sessionRef, rollback, false);
            if (!this.disposed) {
              this.delegate.onToast?.(false, msg);
            }
          }
        },
      }),
    );
    sessionRef = session;
    this.pendingSession = session;

    try {
      await session.start();
      startSettled = true;
      if (micErrorMessage !== null) {
        if (this.pendingSession === session) this.pendingSession = null;
        void session.stop().catch(() => undefined);
        return { ok: false, code: 'PERMISSION_DENIED', userMessage: micErrorMessage };
      }
      if (this.disposed || this.pendingSession !== session || this.isRebuildingNotes()) {
        if (this.pendingSession === session) this.pendingSession = null;
        void session.stop().catch(() => undefined);
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Recording session was cancelled before capture started.',
        };
      }
      this.pendingSession = null;

      this.delegate.resetPlayer();
      this.resetPipelineRecoveryState(true);
      this.sseCaptionLockUntilMs = 0;
      this.lastConsolidationAtMs = 0;

      if (target.kind === 'new') {
        const lecture = this.store.createLecture(target.courseId, target.title);
        sessionLectureId = lecture.id;
      } else {
        const currentLecture = this.store.getLectures().find((l) => l.id === target.lectureId);
        if (!currentLecture) {
          void session.stop().catch(() => undefined);
          return { ok: false, code: 'NOT_FOUND', userMessage: 'Session could not be found.' };
        }
        this.cancelConsolidationIfTargeting(currentLecture.id);
        this.synthesis.resetStreamingBoundary(currentLecture.id);
        this.store.selectLecture(currentLecture.id);
        this.store.updateLecture(currentLecture.id, {
          status: 'RECORDING',
          endedAt: null,
          audioPath: currentLecture.audioPath || `${currentLecture.id}.webm`,
        });
      }

      const activeLectureId = sessionLectureId!;
      if (baseOffsetMs === 0) {
        this.clearCommittedChunkWindows(activeLectureId);
      }
      this.activeSession = session;
      this.recordingLectureId = activeLectureId;
      this.captureState = 'RECORDING';
      this.elapsedMs = baseOffsetMs;
      this.activeSegmentIndex = segmentIndex;
      this.activeSegmentBaseOffsetMs = baseOffsetMs;
      this.activeSegmentHadAudibleSpeech = false;
      this.activeSegmentHadCaptionHint = false;
      this.activeSegmentStartBlockCount = this.store.getActiveBlocks(activeLectureId).length;
      this.rmsDb = -54;
      this.silenced = false;

      this.delegate.onNotebookReset(target.kind === 'new' ? target.requestId : null);
      this.delegate.onCaptureStateChanged();
      return { ok: true, lectureId: activeLectureId };
    } catch {
      startSettled = true;
      if (this.pendingSession === session) this.pendingSession = null;
      void session.stop().catch(() => undefined);
      const msg =
        micErrorMessage ??
        'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.';
      return { ok: false, code: 'PERMISSION_DENIED', userMessage: msg };
    }
  }

  private async launchCaptureSession(params: {
    lectureId: string;
    segmentIndex: number;
    baseOffsetMs: number;
    requestId: string | null;
    rollback: CaptureRollbackTarget;
  }): Promise<CaptureActionResult> {
    const { lectureId, segmentIndex, baseOffsetMs, requestId, rollback } = params;
    if (baseOffsetMs === 0) {
      this.clearCommittedChunkWindows(lectureId);
    }
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;
    this.recordingLectureId = lectureId;
    this.captureState = 'RECORDING';
    this.elapsedMs = baseOffsetMs;
    this.activeSegmentIndex = segmentIndex;
    this.activeSegmentBaseOffsetMs = baseOffsetMs;
    this.activeSegmentHadAudibleSpeech = false;
    this.activeSegmentHadCaptionHint = false;
    this.activeSegmentStartBlockCount = this.store.getActiveBlocks(lectureId).length;
    this.rmsDb = -54;
    this.silenced = false;
    const launchEpoch = this.captureStateEpoch;

    this.delegate.onNotebookReset(requestId);
    this.delegate.onCaptureStateChanged();

    let rolledBack = false;
    let startSettled = false;
    let micErrorMessage: string | null = null;
    let sessionRef: BrowserAudioSession | null = null;

    const rollbackFailedStart = (markPermissionDenied: boolean) => {
      if (rolledBack) return;
      rolledBack = true;
      this.applyFailedCaptureRollback(
        lectureId,
        sessionRef,
        rollback,
        markPermissionDenied,
        !startSettled,
      );
    };

    let session: BrowserAudioSession;
    try {
      session = this.audioSessionFactory(
        this.buildAudioSessionCallbacks({
          getLectureId: () => lectureId,
          segmentIndex,
          baseOffsetMs,
          onMicError: (msg) => {
            micErrorMessage = msg;
            rollbackFailedStart(true);
            if (startSettled && !this.disposed) {
              this.delegate.onToast?.(false, msg);
            }
          },
        }),
      );
    } catch (err) {
      rollbackFailedStart(false);
      throw err;
    }
    sessionRef = session;
    this.activeSession = session;

    try {
      await session.start();
      startSettled = true;
      if (micErrorMessage !== null) {
        void session.stop().catch(() => undefined);
        return { ok: false, code: 'PERMISSION_DENIED', userMessage: micErrorMessage };
      }
      const currentCaptureState = this.getCaptureState();
      if (
        this.disposed ||
        this.activeSession !== session ||
        this.recordingLectureId !== lectureId ||
        currentCaptureState === 'IDLE'
      ) {
        void session.stop().catch(() => undefined);
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Recording session was cancelled before capture started.',
        };
      }
      this.permissions = { ...this.permissions, microphoneGranted: true };
      if (currentCaptureState === 'PAUSED' || this.captureStateEpoch !== launchEpoch) {
        session.pause();
        this.rmsDb = -60;
        this.delegate.onCaptureStateChanged();
      }
      return { ok: true, lectureId };
    } catch {
      const msg = micErrorMessage ?? 'Allow microphone access to start recording.';
      rollbackFailedStart(false);
      startSettled = true;
      void session.stop().catch(() => undefined);
      return { ok: false, code: 'PERMISSION_DENIED', userMessage: msg };
    }
  }

  private resetOwnedLiveCaptureState(lectureId: string): void {
    this.clearLiveCaptureFields();
    if (this.pendingIdleConsolidationLectureId === lectureId) {
      this.pendingIdleConsolidationLectureId = null;
    }
    if (!this.disposed) {
      this.delegate.onCaptureStateChanged();
    }
  }

  private async handleNonOwnerStop(lectureId: string, discardAudio: boolean): Promise<void> {
    if (this.pendingIdleConsolidationLectureId === lectureId) {
      this.pendingIdleConsolidationLectureId = null;
    }
    if (this.recordingLectureId !== null) {
      // Another lecture owns the active session; never leak its elapsedMs onto lectureId.
      if (discardAudio) {
        await deleteLectureAudio(lectureId).catch(() => undefined);
      }
      return;
    }
    if (discardAudio) {
      await deleteLectureAudio(lectureId).catch(() => undefined);
      return;
    }
    const existingLecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!existingLecture || existingLecture.status === 'COMPLETED') {
      return;
    }
    this.store.updateLecture(lectureId, {
      status: 'COMPLETED',
      endedAt: this.clock(),
    });
    if (!this.disposed) {
      this.delegate.onCaptureStateChanged();
      this.delegate.onNotebookReset(null);
      this.delegate.onPlaybackReset();
    }
  }

  private async finalizeOwnedSessionStop(params: {
    lectureId: string;
    session: BrowserAudioSession | null;
    segIndex: number;
    elapsed: number;
    baseOffset: number;
    discardAudio: boolean;
  }): Promise<void> {
    const { lectureId, session, segIndex, elapsed, baseOffset, discardAudio } = params;
    const blob = session ? await session.stop().catch(() => null) : null;
    const existingLecture = this.store.getLectures().find((l) => l.id === lectureId);
    const lectureStillExists = existingLecture !== undefined;

    if (discardAudio || !lectureStillExists) {
      await deleteLectureAudio(lectureId).catch(() => undefined);
      return;
    }

    const keepLocalAudio = this.delegate.shouldKeepLocalAudio?.() ?? true;
    if (!keepLocalAudio) {
      if (segIndex === 0) {
        await deleteLectureAudio(lectureId).catch(() => undefined);
      } else {
        await truncateLectureAudioSegments(lectureId, segIndex).catch(() => undefined);
      }
    } else if (!this.disposed && blob && blob.size > 0) {
      const segDurationMs = Math.max(0, Math.round(elapsed - baseOffset));
      await saveLectureAudioSegment(lectureId, segIndex, blob, segDurationMs);
      this.delegate.onAudioUpdated?.(lectureId);
    }

    if (this.recordingLectureId === lectureId) {
      return;
    }

    const prevDur = existingLecture.durationMs ?? 0;
    const durationMs = Math.max(prevDur, elapsed, prevDur > 0 || elapsed > 0 ? 1000 : 0);
    this.store.updateLecture(lectureId, {
      status: 'COMPLETED',
      endedAt: this.clock(),
      durationMs,
    });
    if (!this.disposed) {
      this.delegate.onCaptureStateChanged();
      this.delegate.onNotebookReset(null);
      this.delegate.onPlaybackReset();
    }
  }

  // ─── Private Helpers: Idle Silence, Interim Caption & Post-Stop Review ────

  private handleIdleSilenceSignal(lectureId: string, silenceMs: number): void {
    if (
      this.disposed ||
      this.recordingLectureId !== lectureId ||
      !isPass2ReadyForIdleSilence(silenceMs, this.lastConsolidationAtMs, this.clock()) ||
      !this.store.getLectures().some((l) => l.id === lectureId)
    ) {
      return;
    }
    if (this.drainingQueue || this.consolidating) {
      this.pendingIdleConsolidationLectureId = lectureId;
    } else {
      void this.tryIdleConsolidation(lectureId, 3);
    }
  }

  private handleInterimSpeechText(lectureId: string, interimText: string): void {
    if (this.recordingLectureId !== lectureId || this.captureState !== 'RECORDING') {
      return;
    }
    if (this.clock() < this.sseCaptionLockUntilMs) return;
    const cleaned = interimText.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    this.delegate.onLiveCaption(lectureId, cleaned, this.elapsedMs);
  }

  private isPostStopCancelled(lectureId: string, expectedToken: number): boolean {
    return (
      this.disposed ||
      this.recordingLectureId === lectureId ||
      this.getLectureConsolidationToken(lectureId) !== expectedToken
    );
  }

  private async runPostStopConsolidation(
    lectureId: string,
    expectedToken: number,
  ): Promise<void> {
    if (this.isPostStopCancelled(lectureId, expectedToken)) return;

    if (this.drainingQueue || this.chunkQueue.length > 0) {
      this.setRefinementStatus(lectureId, 'finishing_audio', 'Finishing last audio...', 20);
      await this.drainChunkQueue();
      if (this.isPostStopCancelled(lectureId, expectedToken)) return;
    }

    while (this.activeConsolidation) {
      await this.activeConsolidation;
      if (this.isPostStopCancelled(lectureId, expectedToken)) return;
    }

    if (
      this.isPostStopCancelled(lectureId, expectedToken) ||
      this.consolidating ||
      this.drainingQueue ||
      this.recordingLectureId !== null ||
      !this.store.getLectures().some((l) => l.id === lectureId)
    ) {
      if (
        !this.disposed &&
        this.refinementLectureId === lectureId &&
        this.refinementPhase === 'finishing_audio'
      ) {
        this.setRefinementStatus(null, 'idle', '', 0);
      }
      return;
    }

    if (this.getOpenCircuitBreaker(this.store.getInternalSettings())) {
      this.setRefinementStatus(null, 'idle', '', 0);
      return;
    }

    // Trigger T4: bounded <= 12s pre-Master-Review drain so recovered clips enter Final Review
    await this.audioRecoveryScheduler.drainBeforeFinalReview(lectureId, RECOVERY_STOP_DRAIN_CAP_MS);
    if (this.isPostStopCancelled(lectureId, expectedToken)) {
      if (
        !this.disposed &&
        this.refinementLectureId === lectureId &&
        this.refinementPhase === 'finishing_audio'
      ) {
        this.setRefinementStatus(null, 'idle', '', 0);
      }
      return;
    }

    const prefs = this.delegate.getCapturePreferences();
    if (prefs.finalReviewDepth !== 'off') {
      await this.runMasterReviewPass(lectureId, prefs, false, false);
      return;
    }

    await this.tryIdleConsolidation(lectureId, 1, 0);
    if (!this.isPostStopCancelled(lectureId, expectedToken)) {
      this.setRefinementStatus(null, 'idle', '', 0);
    }
  }

  private isBusyForPolish(allowActivePass2: boolean): boolean {
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId !== null ||
      this.captureTransitionInFlight
    ) {
      return true;
    }
    if (allowActivePass2) {
      return (
        this.consolidationKind === 'rebuild' ||
        this.consolidationKind === 'master_review' ||
        (this.consolidating && !this.activeConsolidation)
      );
    }
    return this.consolidating;
  }

  private isBusyForRebuild(): boolean {
    return (
      this.consolidating ||
      this.drainingQueue ||
      this.recordingLectureId !== null ||
      this.captureTransitionInFlight ||
      this.disposed
    );
  }

  private async runMasterReviewPass(
    lectureId: string,
    prefs: NoteCapturePreferences,
    emitToastResult: boolean,
    rethrowOnError: boolean,
  ): Promise<boolean> {
    if (this.disposed || this.consolidating || this.recordingLectureId === lectureId) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;

    if (!hasMutableLectureBlocks(this.store.getBlocks(lectureId))) {
      if (emitToastResult) this.delegate.onToast?.(true, 'Notes are already clean.');
      this.setRefinementStatus(null, 'idle', '', 0);
      return false;
    }

    const cancelToken = this.consolidationCancelToken;
    const lecToken = this.getLectureConsolidationToken(lectureId);
    const isCancelled = () =>
      this.disposed ||
      this.recordingLectureId === lectureId ||
      this.consolidationCancelToken !== cancelToken ||
      this.getLectureConsolidationToken(lectureId) !== lecToken ||
      !this.store.getLectures().some((l) => l.id === lectureId);

    const { promise: activePromise, resolve: resolveConsolidation } = createDeferredVoid();
    this.consolidating = true;
    this.consolidationKind = 'master_review';
    this.consolidationLectureId = lectureId;
    this.activeConsolidation = activePromise;
    this.pendingChunksOverride = Math.max(1, this.chunkQueue.length);
    this.delegate.onCapturePendingChange(this.getPendingChunks());
    this.setRefinementStatus(lectureId, 'deep_review', 'Reviewing full session...', 15);

    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const protectedBlockIds = this.getProtectedBlockIds(lectureId);
    try {
      let updated = 0;
      if (this.isHostedModeActive() && this.hosted) {
        const recentTranscripts = this.getRecentTranscripts(lectureId);
        const polishRes = await this.hosted.bridge.polishLecture({
          lectureId,
          settings: this.store.getInternalSettings(),
          preferences: prefs,
          courseGlossary: course?.glossaryHint ?? '',
          fullTranscript: recentTranscripts.length > 0 ? recentTranscripts.join('\n') : undefined,
          existingBlocks: this.store.getBlocks(lectureId),
          protectedBlockIds,
          nextRevision: this.store.getRevision() + 1,
        });
        this.hosted.onFallbackModel('deep', polishRes.fallbackModelUsed);
        if (!isCancelled()) {
          updated = this.commitHostedPolishDeltasWithGate(
            lectureId,
            polishRes.deltas,
            this.getProtectedBlockIds(lectureId),
          );
          if (polishRes.suggestedQuestions && polishRes.suggestedQuestions.length > 0) {
            setAskSuggestions(lectureId, polishRes.suggestedQuestions);
          }
        }
      } else {
        updated = await this.synthesis.runMasterReview({
          lectureId,
          lectureTitle: lecture.title,
          glossaryHint: course?.glossaryHint ?? '',
          settings: this.store.getInternalSettings(),
          preferences: prefs,
          getCurrentBlocks: () => this.store.getBlocks(lectureId),
          protectedBlockIds,
          commitOps: (ops) => {
            if (!isCancelled()) {
              this.commitSanitizedOps(lectureId, ops);
            }
          },
          onSuggestedQuestions: (questions) => {
            if (!isCancelled()) {
              setAskSuggestions(lectureId, questions);
            }
          },
          isCancelled,
          onProgress: (progressPercent) => {
            this.reportMasterReviewProgress(lectureId, progressPercent, isCancelled);
          },
        });
      }
      return this.finalizeMasterReviewSuccess(lectureId, updated, emitToastResult, isCancelled);
    } catch (err) {
      return this.handleMasterReviewError(err, emitToastResult, rethrowOnError, isCancelled);
    } finally {
      this.releaseMasterReviewSlot(activePromise);
      resolveConsolidation();
    }
  }

  private handleMasterReviewError(
    err: unknown,
    emitToastResult: boolean,
    rethrowOnError: boolean,
    isCancelled: () => boolean,
  ): boolean {
    if (!isCancelled()) {
      this.setRefinementStatus(null, 'idle', '', 0);
      if (rethrowOnError) {
        throw err;
      }
      if (emitToastResult) {
        const classified = this.classifyError(err);
        this.delegate.onToast?.(
          false,
          classified.userMessage || 'Could not polish notes right now.',
        );
      }
    }
    return false;
  }

  private releaseMasterReviewSlot(activePromise: Promise<void>): void {
    if (this.activeConsolidation !== activePromise) return;
    this.consolidating = false;
    this.consolidationKind = 'none';
    this.consolidationLectureId = null;
    this.activeConsolidation = null;
    this.pendingChunksOverride = null;
    this.delegate.onCapturePendingChange(this.getPendingChunks());
    this.audioRecoveryScheduler.notifyLivePipelineIdle();
  }

  private reportMasterReviewProgress(
    lectureId: string,
    progressPercent: number,
    isCancelled: () => boolean,
  ): void {
    if (isCancelled()) return;
    const nextPercent = Math.max(
      this.refinementProgressPercent,
      Math.min(100, Math.max(0, progressPercent)),
    );
    this.setRefinementStatus(lectureId, 'deep_review', 'Reviewing full session...', nextPercent);
  }

  private finalizeMasterReviewSuccess(
    lectureId: string,
    updated: number,
    emitToastResult: boolean,
    isCancelled: () => boolean,
  ): boolean {
    if (isCancelled()) return false;
    this.setRefinementStatus(lectureId, 'completed', 'Full session reviewed', 100);
    if (emitToastResult) {
      this.delegate.onToast?.(true, updated > 0 ? 'Notes polished.' : 'Notes are already clean.');
    }
    return updated > 0;
  }

  private async executeRebuildFromAudio(lecture: Lecture): Promise<RebuildLectureResult> {
    const lectureId = lecture.id;
    const lecToken = this.getLectureConsolidationToken(lectureId);
    const { promise: activePromise, resolve: resolveConsolidation } = createDeferredVoid();
    const isCancelled = () =>
      this.disposed ||
      this.activeConsolidation !== activePromise ||
      this.getLectureConsolidationToken(lectureId) !== lecToken ||
      !this.store.getLectures().some((l) => l.id === lectureId);

    this.consolidating = true;
    this.consolidationKind = 'rebuild';
    this.consolidationLectureId = lectureId;
    this.activeConsolidation = activePromise;

    try {
      const segments = await loadLectureAudioSegments(lectureId);
      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
          emitToast: false,
        };
      }
      if (!this.store.getLectures().some((l) => l.id === lectureId)) {
        return {
          ok: false,
          message: 'Session could not be found.',
          errorCode: 'NOT_FOUND',
          emitToast: false,
        };
      }
      if (segments.length === 0) {
        return {
          ok: false,
          message: 'No saved audio found for this lecture.',
          errorCode: 'NOT_FOUND',
          emitToast: true,
        };
      }

      const decoded = await decodeSavedAudioSegmentsToSpeechChunks(segments);
      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
          emitToast: false,
        };
      }
      if (!this.store.getLectures().some((l) => l.id === lectureId)) {
        return {
          ok: false,
          message: 'Session could not be found.',
          errorCode: 'NOT_FOUND',
          emitToast: false,
        };
      }
      if (!decoded.ok) {
        return {
          ok: false,
          message:
            decoded.reason === 'too_short'
              ? 'Recorded audio is too short to rebuild notes.'
              : 'No clear speech detected in the saved recording.',
          errorCode: 'VALIDATION_ERROR',
          emitToast: true,
        };
      }

      const previousBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
      const protectedBlockIds = this.getProtectedBlockIds(lectureId, previousBlocks);
      const lockedBlocks = previousBlocks.filter(
        (b) => b.status === 'user_locked' || protectedBlockIds.has(b.id),
      );
      this.clearCommittedChunkWindows(lectureId);
      this.store.setBlocks(lectureId, lockedBlocks);
      this.delegate.onNotebookReset(null);

      const useHosted = this.isHostedModeActive() && Boolean(this.hosted);
      let committedOps = 0;
      let reviewFailed = false;
      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);

      let summary: {
        failedChunks: number;
        fatalError: unknown;
        lastError: unknown;
      };
      if (useHosted && this.hosted) {
        const hostedSummary = await this.runHostedRebuildFromChunks(
          lectureId,
          course?.glossaryHint ?? '',
          decoded.chunks,
          isCancelled,
        );
        committedOps = hostedSummary.committedOps;
        reviewFailed = hostedSummary.reviewFailed;
        summary = hostedSummary;
      } else {
        summary = await this.synthesis.rebuildFromSpeechChunks({
          lectureId,
          lectureTitle: lecture.title,
          glossaryHint: course?.glossaryHint ?? '',
          settings: this.store.getInternalSettings(),
          getSettings: () => this.store.getInternalSettings(),
          preferences: this.delegate.getCapturePreferences(),
          protectedBlockIds,
          speechChunks: decoded.chunks,
          getCurrentBlocks: () => this.store.getBlocks(lectureId),
          commitOps: (ops) => {
            if (this.activeConsolidation !== activePromise || isCancelled()) return;
            committedOps += this.commitSanitizedOps(lectureId, ops);
          },
          onSuggestedQuestions: (questions) => {
            if (this.activeConsolidation !== activePromise || isCancelled()) return;
            setAskSuggestions(lectureId, questions);
          },
          onPendingChunksChange: (pendingChunks) => {
            if (this.activeConsolidation !== activePromise || isCancelled()) return;
            this.pendingChunksOverride = pendingChunks;
            this.delegate.onCapturePendingChange(pendingChunks);
          },
          onReviewError: () => {
            reviewFailed = true;
          },
          sleep: (ms) => this.sleeper.sleep(ms),
          isCancelled,
        });
      }

      if (this.disposed) {
        return {
          ok: false,
          message: 'Could not rebuild notes right now.',
          errorCode: 'INTERNAL_ERROR',
          emitToast: false,
        };
      }

      if (!this.store.getLectures().some((l) => l.id === lectureId)) {
        return {
          ok: false,
          message: 'Session could not be found.',
          errorCode: 'NOT_FOUND',
          emitToast: false,
        };
      }

      if (
        summary.fatalError ||
        summary.failedChunks > 0 ||
        (committedOps === 0 && summary.lastError)
      ) {
        const err = summary.fatalError ?? summary.lastError;
        const classified = useHosted ? this.classifyError(err) : classifyPipelineError(err);
        if (committedOps === 0) {
          const merged = mergeRebuildRollbackBlocks(
            previousBlocks,
            this.store.getBlocks(lectureId),
          );
          this.store.setBlocks(lectureId, merged);
          this.delegate.onNotebookReset(null);
        }
        return {
          ok: false,
          message: classified.userMessage || 'Could not rebuild notes right now.',
          errorCode: classified.hostErrorCode,
          emitToast: true,
        };
      }

      return {
        ok: true,
        message: reviewFailed
          ? 'Notes rebuilt from audio, but final organization could not finish.'
          : 'Notes rebuilt from audio.',
        emitToast: true,
      };
    } finally {
      if (this.activeConsolidation === activePromise) {
        this.consolidating = false;
        this.consolidationKind = 'none';
        this.consolidationLectureId = null;
        this.activeConsolidation = null;
        this.pendingChunksOverride = null;
        this.delegate.onCapturePendingChange(this.getPendingChunks());
      }
      resolveConsolidation();
    }
  }

  // ─── Private Helpers: Chunk Queue Draining & Pass 2 Consolidation ─────────

  private getServiceFingerprintContext(): AiServiceFingerprintContext | undefined {
    return this.hosted?.getServiceFingerprintContext();
  }

  private buildHostedTranscriptHint(lectureId: string): string | undefined {
    const recent = this.getRecentTranscripts(lectureId).slice(-3);
    const meetCaptions = this.getMeetingCaptionHints(lectureId);
    const parts: string[] = [];
    if (recent.length > 0) parts.push(recent.join(' '));
    if (meetCaptions.length > 0) parts.push(meetCaptions.join('\n'));
    return parts.join('\n') || undefined;
  }

  private getOpenCircuitBreaker(settings: AppSettings): AiCircuitBreakerState | null {
    return this.recovery.getOpenBreaker(settings, this.getServiceFingerprintContext());
  }

  private emitPipelineNoticeOnce(
    classified: ClassifiedPipelineError,
    configFingerprint: string,
  ): void {
    if (this.disposed || !this.recovery.claimNotice(classified, configFingerprint)) return;
    if (this.delegate.onPipelineNotice) {
      this.delegate.onPipelineNotice(classified.hostErrorCode, classified.userMessage);
    } else {
      this.delegate.onToast?.(false, classified.userMessage);
    }
  }

  private bookmarkAndDropChunk(
    chunk: QueuedAudioChunk,
    consumedCount: number,
    classified?: ClassifiedPipelineError,
    configFingerprint?: string,
    expectedScopeEpoch?: number,
  ): void {
    if (
      this.disposed ||
      (expectedScopeEpoch !== undefined && this.userScopeEpoch !== expectedScopeEpoch) ||
      !this.store.getLectures().some((l) => l.id === chunk.lectureId)
    ) {
      if (this.chunkQueue.length > 0 && this.chunkQueue[0]?.lectureId === chunk.lectureId) {
        this.chunkQueue.splice(0, consumedCount);
      }
      if (!this.disposed) {
        this.delegate.onCapturePendingChange(this.getPendingChunks());
        this.delegate.onCaptureTelemetry();
      }
      return;
    }
    const mutations = this.store.insertAudioBookmark(
      chunk.lectureId,
      chunk.startMs,
      chunk.endMs,
    );
    const insertedBookmark = mutations.find(
      (delta): delta is Extract<BlockDelta, { type: 'insert' }> =>
        delta.type === 'insert' && delta.block.type === 'audio_bookmark',
    );
    if (insertedBookmark) {
      const effectiveClassified: ClassifiedPipelineError = classified ?? {
        kind: 'network',
        retryable: true,
        retryAfterMs: null,
        userMessage: 'Could not create notes for this clip.',
        openSettingsSuggested: false,
        hostErrorCode: 'NETWORK_ERROR',
      };
      const effectiveFp =
        configFingerprint ??
        buildAiConfigFingerprint(
          this.store.getInternalSettings(),
          this.getServiceFingerprintContext(),
        );
      void this.audioRecoveryScheduler
        .recordDroppedChunk({
          bookmarkBlockId: insertedBookmark.block.id,
          lectureId: chunk.lectureId,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          wavBytes: chunk.wavBytes,
          classified: effectiveClassified,
          configFingerprint: effectiveFp,
          originServiceMode: this.isHostedModeActive() ? 'hosted' : 'personal',
        })
        .catch(() => undefined);
    }
    this.delegate.onBlockDeltas(chunk.lectureId, this.store.getRevision(), mutations);
    this.chunkQueue.splice(0, consumedCount);
    this.delegate.onCapturePendingChange(this.getPendingChunks());
    this.delegate.onCaptureTelemetry();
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
      const drainScopeEpoch = this.userScopeEpoch;
      const headRef = this.chunkQueue[0]!;
      const { merged: chunk, consumedCount } = coalesceQueuedWavChunks(this.chunkQueue);
      lastProcessedLectureId = chunk.lectureId;
      const lecture = this.store.getLectures().find((l) => l.id === chunk.lectureId);
      if (!lecture || !hasAudibleSpeechInWav(chunk.wavBytes)) {
        this.chunkQueue.splice(0, consumedCount);
        this.delegate.onCapturePendingChange(this.getPendingChunks());
        continue;
      }

      const settings = this.store.getInternalSettings();
      const serviceContext = this.getServiceFingerprintContext();
      const configFingerprint = buildAiConfigFingerprint(settings, serviceContext);
      const openBreaker = this.getOpenCircuitBreaker(settings);
      if (openBreaker) {
        const breakerClassified: ClassifiedPipelineError = {
          kind: openBreaker.kind,
          retryable: !isPermanentBreakerKind(openBreaker.kind),
          retryAfterMs:
            openBreaker.openUntilMs !== Number.POSITIVE_INFINITY
              ? Math.max(0, openBreaker.openUntilMs - this.clock())
              : null,
          userMessage: openBreaker.userMessage,
          openSettingsSuggested: isPermanentBreakerKind(openBreaker.kind),
          hostErrorCode: openBreaker.hostErrorCode,
        };
        this.bookmarkAndDropChunk(
          chunk,
          consumedCount,
          breakerClassified,
          configFingerprint,
          drainScopeEpoch,
        );
        continue;
      }

      if (this.hasCommittedChunkWindow(chunk.lectureId, chunk.startMs, chunk.endMs)) {
        this.finishProcessedChunk(chunk.lectureId, headRef, consumedCount);
        continue;
      }

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      const protectedBlockIds = this.getProtectedBlockIds(chunk.lectureId);
      try {
        if (this.isHostedModeActive() && this.hosted) {
          const hostedResult = await this.hosted.bridge.synthesizeAudioChunk({
            lectureId: chunk.lectureId,
            wavBytes: chunk.wavBytes,
            startMs: chunk.startMs,
            endMs: chunk.endMs,
            settings,
            preferences: this.delegate.getCapturePreferences(),
            courseGlossary: course?.glossaryHint ?? '',
            transcriptHint: this.buildHostedTranscriptHint(chunk.lectureId),
            existingBlocks: this.store.getBlocks(chunk.lectureId),
            protectedBlockIds,
            nextRevision: this.store.getRevision() + 1,
          });
          if (this.disposed || this.userScopeEpoch !== drainScopeEpoch) {
            break;
          }
          this.hosted.onFallbackModel('fast', hostedResult.fallbackModelUsed);
          if (
            this.chunkQueue[0] !== headRef ||
            !this.store.getLectures().some((l) => l.id === chunk.lectureId)
          ) {
            this.delegate.onCapturePendingChange(this.getPendingChunks());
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
            this.delegate.onLiveCaption(chunk.lectureId, cleanedTranscript, chunk.endMs);
          }

          if (hostedResult.deltas.length > 0) {
            this.commitHostedBlockDeltas(chunk.lectureId, hostedResult.deltas);
          }

          this.recordCommittedChunkWindow(chunk.lectureId, chunk.startMs, chunk.endMs);
          this.finishProcessedChunk(chunk.lectureId, headRef, consumedCount);
          this.audioRecoveryScheduler.onLiveServiceHealthy(chunk.lectureId, configFingerprint);
          continue;
        }

        const result = await this.synthesis.processAudioChunk({
          lectureId: chunk.lectureId,
          glossaryHint: course?.glossaryHint ?? '',
          settings,
          preferences: this.delegate.getCapturePreferences(),
          getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
          protectedBlockIds,
          wavBytes: chunk.wavBytes,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          shouldCommit: () =>
            !this.disposed &&
            this.userScopeEpoch === drainScopeEpoch &&
            this.chunkQueue[0] === headRef &&
            this.store.getLectures().some((l) => l.id === chunk.lectureId),
          onPartialTranscript: (display) => {
            if (this.userScopeEpoch !== drainScopeEpoch) return;
            this.sseCaptionLockUntilMs = this.clock() + 1800;
            this.delegate.onLiveCaption(chunk.lectureId, display, chunk.endMs);
          },
        });

        if (this.disposed || this.userScopeEpoch !== drainScopeEpoch) {
          break;
        }
        if (!result.committed) {
          this.delegate.onCapturePendingChange(this.getPendingChunks());
          continue;
        }

        this.recovery.reset();

        if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
          this.sseCaptionLockUntilMs = this.clock() + 3500;
          this.delegate.onLiveCaption(chunk.lectureId, result.displayTranscript, chunk.endMs);
        }

        if (result.ops.length > 0) {
          this.commitSanitizedOps(chunk.lectureId, result.ops);
        }

        this.recordCommittedChunkWindow(chunk.lectureId, chunk.startMs, chunk.endMs);
        this.finishProcessedChunk(chunk.lectureId, headRef, consumedCount);
        this.audioRecoveryScheduler.onLiveServiceHealthy(chunk.lectureId, configFingerprint);
      } catch (err) {
        if (this.disposed || this.userScopeEpoch !== drainScopeEpoch) {
          break;
        }
        const outcome = await handleQueuedChunkFailure({
          err,
          isDisposed: () => this.disposed || this.userScopeEpoch !== drainScopeEpoch,
          chunkQueue: this.chunkQueue,
          headRef,
          chunk,
          consumedCount,
          configFingerprint,
          getSettings: () => this.store.getInternalSettings(),
          getServiceContext: () =>
            this.getServiceFingerprintContext() ?? { serviceMode: 'personal', cloudBaseUrl: '' },
          classifyError: (error) => this.classifyError(error),
          recovery: this.recovery,
          clock: this.clock,
          sleeper: this.sleeper,
          onPendingChanged: () => this.delegate.onCapturePendingChange(this.getPendingChunks()),
          onEmptyDropped: () => {
            this.delegate.onCapturePendingChange(this.getPendingChunks());
            this.delegate.onCaptureTelemetry();
          },
          onBookmarkAndDrop: (item, count, classified) =>
            this.bookmarkAndDropChunk(item, count, classified, configFingerprint, drainScopeEpoch),
          onEmitNotice: (classified, fp) => this.emitPipelineNoticeOnce(classified, fp),
        });
        if (outcome === 'break') break;
      }
    }
    if (!this.disposed) {
      const followUp = selectPostDrainPass2(
        this.pendingIdleConsolidationLectureId,
        lastProcessedLectureId,
        this.recordingLectureId,
        (id) => this.store.getBlocks(id),
        this.lastConsolidationAtMs,
        this.clock(),
      );
      if (followUp) {
        if (followUp.clearDeferred) this.pendingIdleConsolidationLectureId = null;
        void this.tryIdleConsolidation(
          followUp.lectureId,
          followUp.minDrafts,
          followUp.excludeTrailingCount,
        );
      } else {
        this.audioRecoveryScheduler.notifyLivePipelineIdle();
      }
    }
  }

  private finishProcessedChunk(
    lectureId: string,
    headRef: QueuedAudioChunk,
    consumedCount: number,
  ): void {
    if (this.chunkQueue[0] === headRef) {
      this.chunkQueue.splice(0, consumedCount);
    }
    this.delegate.onCapturePendingChange(this.getPendingChunks());
    this.delegate.onCaptureTelemetry();
    this.maybeTriggerMidDrainConsolidation(lectureId);
  }

  private async runHostedRebuildFromChunks(
    lectureId: string,
    glossaryHint: string,
    chunks: ReadonlyArray<{ wavBytes: Uint8Array; startMs: number; endMs: number }>,
    isCancelled: () => boolean,
  ): Promise<{
    committedOps: number;
    failedChunks: number;
    fatalError: unknown;
    lastError: unknown;
    reviewFailed: boolean;
  }> {
    const hosted = this.hosted!;
    const transcripts: string[] = [];
    let committedOps = 0;
    let failedChunks = 0;
    let fatalError: unknown = null;
    let lastError: unknown = null;
    let reviewFailed = false;
    const totalChunks = chunks.length;

    for (let i = 0; i < totalChunks; i += 1) {
      if (isCancelled()) break;
      const chunk = chunks[i]!;
      this.pendingChunksOverride = totalChunks - i;
      this.delegate.onCapturePendingChange(totalChunks - i);
      try {
        const res = await hosted.bridge.synthesizeAudioChunk({
          lectureId,
          wavBytes: chunk.wavBytes,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          settings: this.store.getInternalSettings(),
          preferences: this.delegate.getCapturePreferences(),
          courseGlossary: glossaryHint,
          transcriptHint: transcripts.slice(-3).join(' ') || undefined,
          existingBlocks: this.store.getBlocks(lectureId),
          protectedBlockIds: this.getProtectedBlockIds(lectureId),
          nextRevision: this.store.getRevision() + 1,
        });
        hosted.onFallbackModel('fast', res.fallbackModelUsed);
        if (res.verbatimTranscript && isMeaningfulTranscriptLine(res.verbatimTranscript)) {
          const cleaned = res.verbatimTranscript.trim();
          transcripts.push(cleaned);
          this.recordHostedTranscript(lectureId, cleaned);
        }
        if (!isCancelled() && res.deltas.length > 0) {
          committedOps += this.commitHostedBlockDeltas(lectureId, res.deltas);
        }
      } catch (err) {
        lastError = err;
        failedChunks += 1;
        const classified = this.classifyError(err);
        if (!classified.retryable) {
          fatalError = err;
          break;
        }
      }
    }
    if (!isCancelled()) {
      this.pendingChunksOverride = 0;
      this.delegate.onCapturePendingChange(0);
    }

    if (!isCancelled() && !fatalError && failedChunks === 0 && committedOps > 0) {
      const prefs = this.delegate.getCapturePreferences();
      if (prefs.finalReviewDepth !== 'off') {
        try {
          const rebuildRes = await hosted.bridge.rebuildLecture({
            lectureId,
            settings: this.store.getInternalSettings(),
            preferences: prefs,
            courseGlossary: glossaryHint,
            fullTranscript: transcripts.join('\n') || undefined,
            existingBlocks: this.store.getBlocks(lectureId),
            protectedBlockIds: this.getProtectedBlockIds(lectureId),
            nextRevision: this.store.getRevision() + 1,
          });
          hosted.onFallbackModel('deep', rebuildRes.fallbackModelUsed);
          if (!isCancelled()) {
            this.commitHostedPolishDeltasWithGate(
              lectureId,
              rebuildRes.deltas,
              this.getProtectedBlockIds(lectureId),
            );
          }
          if (!isCancelled() && rebuildRes.suggestedQuestions && rebuildRes.suggestedQuestions.length > 0) {
            setAskSuggestions(lectureId, rebuildRes.suggestedQuestions);
          }
        } catch {
          reviewFailed = true;
        }
      }
    }

    return { committedOps, failedChunks, fatalError, lastError, reviewFailed };
  }

  private maybeTriggerMidDrainConsolidation(lectureId: string): void {
    const midDrainMinDrafts =
      this.recordingLectureId === lectureId && !this.consolidating
        ? resolveMidDrainPass2MinDrafts(
            this.store.getBlocks(lectureId),
            this.lastConsolidationAtMs,
            this.clock(),
          )
        : null;
    if (midDrainMinDrafts !== null) {
      void this.tryIdleConsolidation(lectureId, midDrainMinDrafts, 1);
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
    if (this.getOpenCircuitBreaker(settings)) return;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return;
    const eligibleDrafts =
      this.store.getBlocks(lectureId).filter((b) => b.status === 'draft').length -
      excludeTrailingCount;
    if (eligibleDrafts < minDrafts) return;

    const cancelToken = this.consolidationCancelToken;
    const lecToken = this.getLectureConsolidationToken(lectureId);
    const startedWhileRecording = this.recordingLectureId === lectureId;
    const isCancelled = () =>
      this.disposed ||
      this.consolidationCancelToken !== cancelToken ||
      this.getLectureConsolidationToken(lectureId) !== lecToken ||
      (!startedWhileRecording && this.recordingLectureId === lectureId) ||
      !this.store.getLectures().some((l) => l.id === lectureId);

    this.consolidating = true;
    this.consolidationKind = 'pass2';
    this.consolidationLectureId = lectureId;

    const glossaryHint =
      this.store.getCourses().find((c) => c.id === lecture.courseId)?.glossaryHint ?? '';
    const hosted = this.isHostedModeActive() ? this.hosted : undefined;
    let ownedPromise: Promise<void> | null = null;
    await runIdleConsolidationTask({
      lectureId,
      minDrafts,
      excludeTrailingCount,
      settings,
      preferences: this.delegate.getCapturePreferences(),
      glossaryHint,
      getBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops: SanitizedPcOp[]) => {
        if (!isCancelled()) {
          this.commitSanitizedOps(lectureId, ops);
        }
      },
      isCancelled,
      consolidateWindow: hosted
        ? async ({ isCancelled: cancelled }) => {
            const recentTranscripts = this.getRecentTranscripts(lectureId);
            const protectedBlockIds = this.getProtectedBlockIds(lectureId);
            const polishRes = await hosted.bridge.polishLecture({
              lectureId,
              settings,
              preferences: this.delegate.getCapturePreferences(),
              courseGlossary: glossaryHint,
              fullTranscript:
                recentTranscripts.length > 0 ? recentTranscripts.join('\n') : undefined,
              existingBlocks: this.store.getBlocks(lectureId),
              protectedBlockIds,
              nextRevision: this.store.getRevision() + 1,
            });
            hosted.onFallbackModel('deep', polishRes.fallbackModelUsed);
            if (!cancelled()) {
              this.commitHostedPolishDeltasWithGate(
                lectureId,
                polishRes.deltas,
                this.getProtectedBlockIds(lectureId),
              );
            }
            if (!cancelled() && polishRes.suggestedQuestions && polishRes.suggestedQuestions.length > 0) {
              setAskSuggestions(lectureId, polishRes.suggestedQuestions);
            }
          }
        : (args) =>
            this.synthesis.consolidateWindow({
              ...args,
              protectedBlockIds: this.getProtectedBlockIds(lectureId),
              onSuggestedQuestions: (questions) => {
                if (!args.isCancelled()) {
                  setAskSuggestions(lectureId, questions);
                }
              },
            }),
      setActive: (promise) => {
        ownedPromise = promise;
        this.activeConsolidation = promise;
      },
      onMarkStarted: () => {
        this.lastConsolidationAtMs = this.clock();
        if (this.refinementPhase === 'idle') {
          this.setRefinementStatus(lectureId, 'refining_window', 'Organizing recent notes...', 45);
        }
      },
      onCleanup: () => {
        if (this.activeConsolidation !== ownedPromise) return;
        this.consolidating = false;
        this.consolidationKind = 'none';
        this.consolidationLectureId = null;
        this.activeConsolidation = null;
        if (this.refinementPhase === 'refining_window') {
          this.setRefinementStatus(null, 'idle', '', 0);
        }
      },
    });
  }

  private handleConsolidationStreamEvent(
    ev: ConsolidateStreamEvent,
    expectedCancelToken: number,
    expectedLectureId: string | null,
  ): void {
    if (this.disposed) return;
    if (expectedCancelToken !== this.consolidationCancelToken) return;
    if (expectedLectureId !== null && expectedLectureId !== this.consolidationLectureId) return;
    if (this.refinementPhase !== 'deep_review' && this.refinementPhase !== 'refining_window') {
      return;
    }

    const chars = Math.max(0, ev.chars);
    const targetPercent = computeStreamTargetPercent(this.refinementPhase, ev.phase, chars);
    if (targetPercent > this.refinementProgressPercent) {
      const label =
        this.refinementPhase === 'deep_review'
          ? 'Reviewing full session...'
          : 'Organizing recent notes...';
      this.setRefinementStatus(this.refinementLectureId, this.refinementPhase, label, targetPercent);
    }
  }

  private setRefinementStatus(
    lectureId: string | null,
    phase: RefinementStatus['phase'],
    label: string,
    progressPercent: number,
  ): void {
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    this.refinementLectureId = lectureId;
    this.refinementPhase = phase;
    this.refinementProgressPercent = progressPercent;

    const scaledProgress =
      this.delegate.getRefinementProgressScale() === 1
        ? Math.min(1, Math.max(0, progressPercent / 100))
        : Math.min(100, Math.max(0, progressPercent));
    const status: RefinementStatus = {
      lectureId,
      phase,
      label,
      progress: scaledProgress,
    };

    if (phase === 'completed' && !this.disposed) {
      this.refinementResetTimer = setTimeout(() => {
        this.refinementResetTimer = null;
        this.setRefinementStatus(null, 'idle', '', 0);
      }, 3500);
    }
    if (!this.disposed) {
      this.delegate.onRefinementStatus(status);
    }
  }

  private maybeRenameUntitledSession(
    lectureId: string,
    existing: NoteBlock[],
    ops: SanitizedPcOp[],
  ): void {
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture || !/^Session \d+$/i.test(lecture.title.trim())) return;
    const headingMd = inferHeadingTitleCandidate(existing, ops);
    const cleanTitle = headingMd ? stripHeadingMarkdown(headingMd).slice(0, 72).trim() : '';
    if (cleanTitle.length >= 3) {
      this.store.updateLecture(lectureId, { title: cleanTitle });
      this.delegate.onLectureListChanged();
    }
  }

  private async saveImportedAudioForLecture(
    lectureId: string,
    file: File,
    durationMs: number,
    filename: string,
  ): Promise<boolean> {
    try {
      await savePcAudioBlob(lectureId, file);
      if (this.disposed) {
        this.store.deleteLecture(lectureId);
        await deleteLectureAudio(lectureId).catch(() => undefined);
        return false;
      }
      this.store.updateLecture(lectureId, {
        status: 'COMPLETED',
        endedAt: this.clock(),
        durationMs,
        audioPath: filename,
      });
      this.delegate.onAudioUpdated?.(lectureId);
      return true;
    } catch {
      this.store.deleteLecture(lectureId);
      await deleteLectureAudio(lectureId).catch(() => undefined);
      return false;
    }
  }
}
