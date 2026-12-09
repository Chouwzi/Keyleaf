import type { NoteCapturePreferences } from '../../shared/noteFormatting';
import { validateImportedAudioFile } from '../audioImportValidation';
import type { HostErrorCode } from '../hostLink';
import type { NotebookStore } from '../notebookStore';
import type { RefinementStatus } from '../transport';
import type {
  BlockDelta,
  CaptureState,
  Lecture,
  LectureStatus,
  NoteBlock,
  PermissionStatus,
} from '../types';
import type { ConsolidateStreamEvent } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  inferHeadingTitleCandidate,
  LiveNoteSynthesisEngine,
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
} from './pcAudioEngine';
import { savePcAudioBlob, type StudioCapturePreferences } from './pcStorage';
import {
  deleteLectureAudio,
  loadCombinedLectureAudioBlob,
  loadLectureAudioSegments,
  saveLectureAudioSegment,
} from './sessionAudioStore';

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;
const PASS2_COOLDOWN_MS = 25_000;
const PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS = 6;
const PASS2_STEADY_MID_DRAIN_MIN_DRAFTS = 8;
const PASS2_BURST_BYPASS_DRAFTS = 10;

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
  emitToast: boolean;
}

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
  onToast?(ok: boolean, message: string): void;
}

export interface LiveSessionControllerOptions {
  store: NotebookStore;
  audioSessionFactory: BrowserAudioSessionFactory;
  aiClient: PcAiClientLike;
  enableWebSpeechPreview: boolean;
  clock: () => number;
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
  private readonly synthesis: LiveNoteSynthesisEngine;
  private readonly enableWebSpeechPreview: boolean;
  private readonly clock: () => number;
  private readonly delegate: LiveSessionHostDelegate;

  private activeSession: BrowserAudioSession | null = null;
  private recordingLectureId: string | null = null;
  private captureState: CaptureState = 'IDLE';
  private elapsedMs = 0;
  private activeSegmentIndex = 0;
  private activeSegmentBaseOffsetMs = 0;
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
  private drainingQueue = false;
  private activeDrain: Promise<void> | null = null;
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

  constructor(options: LiveSessionControllerOptions) {
    this.store = options.store;
    this.audioSessionFactory = options.audioSessionFactory;
    this.aiClient = options.aiClient;
    this.enableWebSpeechPreview = options.enableWebSpeechPreview;
    this.clock = options.clock;
    this.delegate = options.delegate;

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
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: synthesisAiClient });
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
    return this.synthesis.getRecentTranscripts(lectureId).filter(isMeaningfulTranscriptLine);
  }

  getMeetingCaptionHints(lectureId: string): readonly string[] {
    return this.synthesis.getMeetingCaptionHints(lectureId);
  }

  addMeetingCaptionHint(
    lectureId: string,
    hint: { speaker: string | null; text: string; lineId: string | null },
  ): void {
    this.synthesis.addMeetingCaptionHint(lectureId, hint);
  }

  markStarted(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.captureStateEpoch += 1;
    this.consolidationCancelToken += 1;
    if (this.refinementResetTimer) {
      clearTimeout(this.refinementResetTimer);
      this.refinementResetTimer = null;
    }
    void this.activeSession?.stop().catch(() => undefined);
    this.activeSession = null;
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
    this.chunkQueue = this.chunkQueue.filter((c) => c.lectureId !== lectureId);
    this.synthesis.clearLecture(lectureId);
    if (this.recordingLectureId === lectureId) {
      void this.stopRecordingSession(lectureId, false, true);
      return;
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
    if (settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0) {
      void this.rebuildLectureFromAudio(lecture.id);
    }
    return lecture.id;
  }

  getAudioBlob(lectureId: string): Promise<Blob | null> {
    return loadCombinedLectureAudioBlob(lectureId);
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
      this.delegate.resetPlayer();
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
  ): Promise<void> {
    if (this.activeStopFinalize && this.activeStopLectureId === lectureId) {
      await this.activeStopFinalize;
      if (discardAudio) {
        await deleteLectureAudio(lectureId).catch(() => undefined);
      }
      return;
    }

    const wasOwningLecture = this.recordingLectureId === lectureId;
    if (!wasOwningLecture) {
      await this.handleNonOwnerStop(lectureId, discardAudio);
      return;
    }

    const elapsed = this.elapsedMs;
    const segIndex = this.activeSegmentIndex;
    const baseOffset = this.activeSegmentBaseOffsetMs;
    const session = this.activeSession;
    const stopToken = this.getLectureConsolidationToken(lectureId);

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

    if (
      consolidateAtEnd &&
      !discardAudio &&
      !this.disposed &&
      this.recordingLectureId !== lectureId &&
      this.getLectureConsolidationToken(lectureId) === stopToken &&
      this.store.getLectures().some((l) => l.id === lectureId)
    ) {
      await this.runPostStopConsolidation(lectureId, stopToken);
    }
  }

  // ─── Consolidation, Polish & Rebuild ───────────────────────────────────────

  async polishLecture(lectureId: string, emitToastResult = false): Promise<boolean> {
    if (this.isBusyForPolish(true)) {
      return false;
    }
    if (this.activeStopFinalize) {
      await this.activeStopFinalize;
    }
    if (this.activeConsolidation) {
      await this.activeConsolidation;
    }
    if (this.isBusyForPolish(false)) {
      return false;
    }
    return this.runMasterReviewPass(
      lectureId,
      this.delegate.getCapturePreferences(),
      emitToastResult,
    );
  }

  async rebuildLectureFromAudio(lectureId: string): Promise<RebuildLectureResult> {
    if (this.isBusyForRebuild()) {
      return {
        ok: false,
        message: 'Cannot rebuild while capture or review is running.',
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
        emitToast: false,
      };
    }
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) {
      return { ok: false, message: 'Session could not be found.', emitToast: false };
    }

    return this.executeRebuildFromAudio(lecture);
  }

  commitSanitizedOps(
    lectureId: string,
    ops: SanitizedPcOp[],
    { renameSession = true } = {},
  ): void {
    if (ops.length === 0) return;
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
    if (mutations.length === 0) return;
    this.store.setBlocks(lectureId, blocks);
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), mutations);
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
    const isCancelableKind =
      this.consolidationKind === 'master_review' ||
      this.consolidationKind === 'pass2' ||
      (includeRebuild && this.consolidationKind === 'rebuild');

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
    this.captureTransitionInFlight = true;
    try {
      await session.resume();
    } catch {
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
    this.cancelConsolidationIfTargeting(currentLecture.id);
    this.delegate.resetPlayer();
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
      void saveLectureAudioSegment(lectureId, segmentIndex, blob, safeSegMs).catch(() => undefined);
    }
    const nextDurationMs = Math.max(currentLec.durationMs, totalElapsedMs);
    if (nextDurationMs > currentLec.durationMs) {
      this.store.updateLecture(lectureId, { durationMs: nextDurationMs });
    }
  }

  private restoreOrCompleteLecture(lectureId: string, rollback: CaptureRollbackTarget): void {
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
    this.rmsDb = -60;
    this.silenced = false;
  }

  private applyFailedCaptureRollback(
    lectureId: string,
    sessionRef: BrowserAudioSession | null,
    rollback: CaptureRollbackTarget,
    markPermissionDenied: boolean,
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
    this.restoreOrCompleteLecture(lectureId, rollback);

    if (!this.disposed) {
      this.delegate.onCaptureStateChanged();
      this.delegate.onNotebookReset(null);
    }
  }

  private buildAudioSessionCallbacks(params: {
    lectureId: string;
    segmentIndex: number;
    baseOffsetMs: number;
    onMicError: (msg: string) => void;
  }): BrowserAudioSessionCallbacks {
    const { lectureId, segmentIndex, baseOffsetMs, onMicError } = params;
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
        if (this.recordingLectureId !== lectureId) return;
        this.rmsDb = rmsDb;
        this.elapsedMs = elapsedMs;
        this.delegate.onCaptureTelemetry();
      },
      onAudioCheckpoint: (blob, segElapsedMs, totalElapsedMs) => {
        this.handleAudioCheckpoint(lectureId, segmentIndex, blob, segElapsedMs, totalElapsedMs);
      },
      onSpeechChunk: ({ wavBytes, startMs, endMs }) => {
        if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) return;
        this.chunkQueue.push({ lectureId, wavBytes, startMs, endMs, retries: 0 });
        this.delegate.onCapturePendingChange(this.getPendingChunks());
        this.delegate.onCaptureTelemetry();
        void this.drainChunkQueue();
      },
      onIdleSilence: (silenceMs) => {
        this.handleIdleSilenceSignal(lectureId, silenceMs);
      },
      onInterimSpeech: (interimText) => {
        this.handleInterimSpeechText(lectureId, interimText);
      },
      onMicError,
    };
  }

  private async launchCaptureSession(params: {
    lectureId: string;
    segmentIndex: number;
    baseOffsetMs: number;
    requestId: string | null;
    rollback: CaptureRollbackTarget;
  }): Promise<CaptureActionResult> {
    const { lectureId, segmentIndex, baseOffsetMs, requestId, rollback } = params;
    this.sseCaptionLockUntilMs = 0;
    this.lastConsolidationAtMs = 0;
    this.recordingLectureId = lectureId;
    this.captureState = 'RECORDING';
    this.elapsedMs = baseOffsetMs;
    this.activeSegmentIndex = segmentIndex;
    this.activeSegmentBaseOffsetMs = baseOffsetMs;
    this.rmsDb = -54;
    this.silenced = false;

    this.delegate.onNotebookReset(requestId);
    this.delegate.onCaptureStateChanged();

    let rolledBack = false;
    let startSettled = false;
    let micErrorMessage: string | null = null;
    let sessionRef: BrowserAudioSession | null = null;

    const rollbackFailedStart = (markPermissionDenied: boolean) => {
      if (rolledBack) return;
      rolledBack = true;
      this.applyFailedCaptureRollback(lectureId, sessionRef, rollback, markPermissionDenied);
    };

    let session: BrowserAudioSession;
    try {
      session = this.audioSessionFactory(
        this.buildAudioSessionCallbacks({
          lectureId,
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
        return { ok: false, code: 'PERMISSION_DENIED', userMessage: micErrorMessage };
      }
      if (
        this.disposed ||
        this.activeSession !== session ||
        this.recordingLectureId !== lectureId
      ) {
        void session.stop().catch(() => undefined);
        return {
          ok: false,
          code: 'CONFLICT',
          userMessage: 'Recording session was cancelled before capture started.',
        };
      }
      this.permissions = { ...this.permissions, microphoneGranted: true };
      return { ok: true, lectureId };
    } catch {
      startSettled = true;
      const msg = micErrorMessage ?? 'Allow microphone access to start recording.';
      rollbackFailedStart(false);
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
      }
    } else if (!this.disposed && blob && blob.size > 0) {
      const segDurationMs = Math.max(0, Math.round(elapsed - baseOffset));
      await saveLectureAudioSegment(lectureId, segIndex, blob, segDurationMs);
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
      silenceMs < 5000 ||
      !this.store.getLectures().some((l) => l.id === lectureId)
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

    if (this.activeConsolidation) {
      await this.activeConsolidation;
      if (this.isPostStopCancelled(lectureId, expectedToken)) return;
    }

    const prefs = this.delegate.getCapturePreferences();
    if (prefs.finalReviewDepth !== 'off') {
      await this.runMasterReviewPass(lectureId, prefs, false);
      return;
    }

    await this.tryIdleConsolidation(lectureId, 1, 0);
    if (!this.isPostStopCancelled(lectureId, expectedToken)) {
      this.setRefinementStatus(null, 'idle', '', 0);
    }
  }

  private isBusyForPolish(allowActiveConsolidation: boolean): boolean {
    if (
      this.disposed ||
      this.drainingQueue ||
      this.recordingLectureId !== null ||
      this.captureTransitionInFlight
    ) {
      return true;
    }
    if (allowActiveConsolidation) {
      return this.consolidating && !this.activeConsolidation;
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
  ): Promise<boolean> {
    if (this.disposed || this.recordingLectureId === lectureId) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;

    const hasMutable = this.store
      .getBlocks(lectureId)
      .some((b) => b.status !== 'retracted' && b.status !== 'user_locked');
    if (!hasMutable) {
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
      this.getLectureConsolidationToken(lectureId) !== lecToken;

    this.consolidating = true;
    this.consolidationKind = 'master_review';
    this.consolidationLectureId = lectureId;
    this.pendingChunksOverride = Math.max(1, this.chunkQueue.length);
    this.delegate.onCapturePendingChange(this.getPendingChunks());
    this.setRefinementStatus(lectureId, 'deep_review', 'Reviewing full session...', 15);

    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const task = this.synthesis.runMasterReview({
      lectureId,
      lectureTitle: lecture.title,
      glossaryHint: course?.glossaryHint ?? '',
      settings: this.store.getInternalSettings(),
      preferences: prefs,
      getCurrentBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops) => {
        if (!isCancelled()) this.commitSanitizedOps(lectureId, ops);
      },
      isCancelled,
      onProgress: (progressPercent) => {
        this.reportMasterReviewProgress(lectureId, progressPercent, isCancelled);
      },
    });
    const settledTask = task.then(
      () => undefined,
      () => undefined,
    );
    this.activeConsolidation = settledTask;

    try {
      const updated = await task;
      return this.finalizeMasterReviewSuccess(lectureId, updated, emitToastResult, isCancelled);
    } catch {
      return this.handleMasterReviewError(emitToastResult, isCancelled);
    } finally {
      this.releaseMasterReviewSlot(settledTask);
    }
  }

  private handleMasterReviewError(emitToastResult: boolean, isCancelled: () => boolean): boolean {
    if (!isCancelled()) {
      this.setRefinementStatus(null, 'idle', '', 0);
      if (emitToastResult) this.delegate.onToast?.(false, 'Could not polish notes right now.');
    }
    return false;
  }

  private releaseMasterReviewSlot(settledTask: Promise<void>): void {
    if (this.activeConsolidation !== settledTask) return;
    this.consolidating = false;
    this.consolidationKind = 'none';
    this.consolidationLectureId = null;
    this.activeConsolidation = null;
    this.pendingChunksOverride = null;
    this.delegate.onCapturePendingChange(this.getPendingChunks());
  }

  private reportMasterReviewProgress(
    lectureId: string,
    progressPercent: number,
    isCancelled: () => boolean,
  ): void {
    if (isCancelled()) return;
    const nextPercent = Math.max(this.refinementProgressPercent, Math.min(100, Math.max(0, progressPercent)));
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
    this.consolidating = true;
    this.consolidationKind = 'rebuild';
    this.consolidationLectureId = lectureId;

    try {
      const segments = await loadLectureAudioSegments(lectureId);
      if (segments.length === 0) {
        return {
          ok: false,
          message: 'No saved audio found for this lecture.',
          emitToast: true,
        };
      }

      const decoded = await decodeSavedAudioSegmentsToSpeechChunks(segments);
      if (!decoded.ok) {
        return {
          ok: false,
          message:
            decoded.reason === 'too_short'
              ? 'Recorded audio is too short to rebuild notes.'
              : 'No clear speech detected in the saved recording.',
          emitToast: true,
        };
      }

      const lockedBlocks = this.store
        .getBlocks(lectureId)
        .filter((b) => b.status === 'user_locked');
      this.store.setBlocks(lectureId, lockedBlocks);
      this.delegate.onNotebookReset(null);

      const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
      await this.synthesis.rebuildFromSpeechChunks({
        lectureId,
        lectureTitle: lecture.title,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        preferences: this.delegate.getCapturePreferences(),
        speechChunks: decoded.chunks,
        getCurrentBlocks: () => this.store.getBlocks(lectureId),
        commitOps: (ops) => this.commitSanitizedOps(lectureId, ops),
        onPendingChunksChange: (pendingChunks) => {
          this.pendingChunksOverride = pendingChunks;
          this.delegate.onCapturePendingChange(pendingChunks);
        },
        isCancelled: () =>
          this.disposed || this.getLectureConsolidationToken(lectureId) !== lecToken,
      });

      return { ok: true, message: 'Notes rebuilt from audio.', emitToast: true };
    } finally {
      if (this.consolidationKind === 'rebuild' && this.consolidationLectureId === lectureId) {
        this.consolidating = false;
        this.consolidationKind = 'none';
        this.consolidationLectureId = null;
        this.pendingChunksOverride = null;
        this.delegate.onCapturePendingChange(this.getPendingChunks());
      }
    }
  }

  // ─── Private Helpers: Chunk Queue Draining & Pass 2 Consolidation ─────────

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
      const processedId = await this.processNextQueuedChunk();
      if (processedId) {
        lastProcessedLectureId = processedId;
      }
    }
    if (!this.disposed) {
      await this.maybeTriggerPostDrainConsolidation(lastProcessedLectureId);
    }
  }

  private async processNextQueuedChunk(): Promise<string | null> {
    const headRef = this.chunkQueue[0]!;
    const { merged: chunk, consumedCount } = coalesceQueuedWavChunks(this.chunkQueue);
    const lecture = this.store.getLectures().find((l) => l.id === chunk.lectureId);
    if (!lecture) {
      this.chunkQueue.splice(0, consumedCount);
      return chunk.lectureId;
    }

    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    try {
      const result = await this.synthesis.processAudioChunk({
        lectureId: chunk.lectureId,
        glossaryHint: course?.glossaryHint ?? '',
        settings: this.store.getInternalSettings(),
        preferences: this.delegate.getCapturePreferences(),
        getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
        wavBytes: chunk.wavBytes,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        shouldCommit: () => !this.disposed && this.chunkQueue[0] === headRef,
        onPartialTranscript: (display) => {
          this.sseCaptionLockUntilMs = this.clock() + 1800;
          this.delegate.onLiveCaption(chunk.lectureId, display, chunk.endMs);
        },
      });

      if (!result.committed) {
        this.delegate.onCapturePendingChange(this.getPendingChunks());
        return chunk.lectureId;
      }

      if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
        this.sseCaptionLockUntilMs = this.clock() + 3500;
        this.delegate.onLiveCaption(chunk.lectureId, result.displayTranscript, chunk.endMs);
      }

      if (result.ops.length > 0) {
        this.commitSanitizedOps(chunk.lectureId, result.ops);
      }

      if (this.chunkQueue[0] === headRef) {
        this.chunkQueue.splice(0, consumedCount);
      }
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      this.delegate.onCaptureTelemetry();
      this.maybeTriggerMidDrainConsolidation(chunk.lectureId);
    } catch (err) {
      await this.handleChunkDrainError(headRef, chunk, consumedCount, err);
    }
    return chunk.lectureId;
  }

  private maybeTriggerMidDrainConsolidation(lectureId: string): void {
    if (this.recordingLectureId !== lectureId || this.consolidating) return;
    const draftCount = this.store.getBlocks(lectureId).filter((b) => b.status === 'draft').length;
    const isFirst = this.lastConsolidationAtMs === 0;
    const cooledDown = isFirst || this.clock() - this.lastConsolidationAtMs >= PASS2_COOLDOWN_MS;
    const minDrafts = isFirst
      ? PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS
      : PASS2_STEADY_MID_DRAIN_MIN_DRAFTS;
    if (draftCount - 1 >= minDrafts && (cooledDown || draftCount - 1 >= PASS2_BURST_BYPASS_DRAFTS)) {
      void this.tryIdleConsolidation(lectureId, minDrafts, 1);
    }
  }

  private async maybeTriggerPostDrainConsolidation(
    lastProcessedLectureId: string | null,
  ): Promise<void> {
    const deferredId = this.pendingIdleConsolidationLectureId;
    if (deferredId && this.recordingLectureId === deferredId) {
      this.pendingIdleConsolidationLectureId = null;
      await this.tryIdleConsolidation(deferredId, 3, 0);
      return;
    }
    if (!lastProcessedLectureId || this.recordingLectureId !== lastProcessedLectureId) return;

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

  private async handleChunkDrainError(
    headRef: QueuedAudioChunk,
    chunk: QueuedAudioChunk,
    consumedCount: number,
    err: unknown,
  ): Promise<void> {
    const head = this.chunkQueue[0];
    if (!head || head !== headRef) {
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      return;
    }
    if (err instanceof Error && err.message === 'Recorded audio clip was empty.') {
      this.chunkQueue.splice(0, consumedCount);
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      return;
    }
    head.retries += 1;
    if (head.retries >= 3) {
      const mutations = this.store.insertAudioBookmark(chunk.lectureId, chunk.startMs, chunk.endMs);
      this.delegate.onBlockDeltas(chunk.lectureId, this.store.getRevision(), mutations);
      this.chunkQueue.splice(0, consumedCount);
      this.delegate.onCapturePendingChange(this.getPendingChunks());
      return;
    }
    if (consumedCount > 1) {
      this.chunkQueue.splice(0, consumedCount, { ...chunk, retries: head.retries });
    }
    await new Promise((r) => setTimeout(r, 1200));
  }

  private markPass2RefiningIfEligible(
    lectureId: string,
    minDrafts: number,
    excludeTrailingCount: number,
  ): void {
    const eligible =
      this.store.getBlocks(lectureId).filter((b) => b.status === 'draft').length -
        excludeTrailingCount >=
      minDrafts;
    if (!eligible) return;
    this.lastConsolidationAtMs = this.clock();
    if (this.refinementPhase === 'idle') {
      this.setRefinementStatus(lectureId, 'refining_window', 'Organizing recent notes...', 45);
    }
  }

  private releasePass2Slot(settledTask: Promise<void>): void {
    if (this.activeConsolidation !== settledTask) return;
    this.consolidating = false;
    this.consolidationKind = 'none';
    this.consolidationLectureId = null;
    this.activeConsolidation = null;
    if (this.refinementPhase === 'refining_window') {
      this.setRefinementStatus(null, 'idle', '', 0);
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

    const cancelToken = this.consolidationCancelToken;
    const lecToken = this.getLectureConsolidationToken(lectureId);
    const startedWhileRecording = this.recordingLectureId === lectureId;
    const isCancelled = () =>
      this.disposed ||
      this.consolidationCancelToken !== cancelToken ||
      this.getLectureConsolidationToken(lectureId) !== lecToken ||
      (!startedWhileRecording && this.recordingLectureId === lectureId);

    this.consolidating = true;
    this.consolidationKind = 'pass2';
    this.consolidationLectureId = lectureId;
    this.markPass2RefiningIfEligible(lectureId, minDrafts, excludeTrailingCount);

    const course = this.store.getCourses().find((c) => c.id === lecture.courseId);
    const task = this.synthesis.consolidateWindow({
      lectureId,
      glossaryHint: course?.glossaryHint ?? '',
      settings: this.store.getInternalSettings(),
      preferences: this.delegate.getCapturePreferences(),
      getCurrentBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops) => {
        if (!isCancelled()) this.commitSanitizedOps(lectureId, ops);
      },
      onlyDrafts: true,
      minCandidates: minDrafts,
      excludeTrailingCount,
      isCancelled,
    });
    const settledTask = task.then(
      () => undefined,
      () => undefined,
    );
    this.activeConsolidation = settledTask;

    try {
      await task;
    } catch {
      // Opportunistic background pass
    } finally {
      this.releasePass2Slot(settledTask);
    }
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
    const cleanTitle =
      headingMd
        ?.replace(/\$\$?([^$]+)\$\$?/g, '$1')
        .replace(/[*_`~#]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 72) ?? '';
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
      return true;
    } catch {
      this.store.deleteLecture(lectureId);
      await deleteLectureAudio(lectureId).catch(() => undefined);
      return false;
    }
  }
}
