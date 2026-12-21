import { clearAskSuggestions, setAskSuggestions } from '../../shared/askSuggestionsStore';
import type { AudioRecoveryBridge } from '../../shared/audioRecoveryTypes';
import type { NoteCapturePreferences } from '../../shared/noteFormatting';
import {
  getScreenCaptureSearchText,
  isScreenCaptureBlock,
  type SmartCaptureDiagnosticEvent,
  type SmartCaptureDisplaySurface,
  type SmartCaptureStatusSnapshot,
} from '../../shared/screenCapturePayload';
import {
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteSnapshot,
} from '../../shared/notePrivacy';
import { validateImportedAudioFile } from '../audioImportValidation';
import type {
  HostErrorCode,
  LectureStyleState,
  SwitchLectureStyleResult,
} from '../hostLink';
import type {
  ParsedMeetCallStatus,
  ParsedMeetStageFrame,
  ParsedMeetStageHeartbeat,
  ParsedMeetStagePurge,
} from '../meetStageRelay';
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
  NoteSummaryStyle,
  PermissionStatus,
} from '../types';
import {
  AudioRecoveryScheduler,
  RECOVERY_STOP_DRAIN_CAP_MS,
} from './audioRecoveryScheduler';
import { AudioRecoveryStore } from './audioRecoveryStore';
import {
  CanonicalSnapshotStore,
  canSwitchStyleWithoutSnapshot,
  computeCanonicalSourceSignature,
  isCompressedSummaryStyle,
  reconcileUserEditsAcrossStyleSwitch,
  type UserEditOrigin,
} from './canonicalSnapshotStore';
import {
  applyLectureAutoTitleUpdate,
  type AutoTitleRecord,
} from './lectureAutoTitle';
import {
  auditDocumentRedundancy,
  buildRecoveryCleanupScope,
  passesStrictRecoveryMonotonicGate,
} from './liveDedupEngine';
import type { ConsolidateStreamEvent } from './pcAiClient';
import { importVideoAudio } from './importVideoAudio';
import {
  applySanitizedOpsToBlocks,
  filterPublicTranscriptSegments,
  isMutableConsolidationCandidate,
  LiveNoteSynthesisEngine,
  mergeRebuildRollbackBlocks,
  passesMonotonicGate,
  runDeterministicCleanupOps,
  selectConsolidationWindows,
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
import {
  SmartCaptureOrchestrator,
  type SmartCaptureGroundingRequest,
  type SmartCaptureGroundingResult,
} from './smartCaptureOrchestrator';
import {
  SessionTranscriptStore,
  type PersistedTranscriptSegment,
} from './sessionTranscriptStore';

const ELLIPSIS_ONLY_RE = /^(?:\.{2,}|…+)$/;
const MAX_COMMITTED_CHUNK_WINDOWS_PER_LECTURE = 64;

const HOSTED_IDLE_CONSOLIDATION_WINDOW_SIZE = 12;
const HOSTED_IDLE_LOOKBACK_CONTEXT_COUNT = 6;
const HOSTED_IDLE_TRAILING_CONTEXT_COUNT = 4;
const HOSTED_IDLE_OUTLINE_HEADING_LIMIT = 8;

function isHeadingBlockTypeLocal(type: NoteBlock['type']): boolean {
  return type === 'h1' || type === 'h2' || type === 'h3';
}

function buildHostedSourceCorpus(
  transcriptLines: readonly string[],
  blocks: readonly NoteBlock[],
  protectedBlockIds: ReadonlySet<string>,
): string {
  return [
    ...transcriptLines,
    ...blocks
      .filter((b) => b.status !== 'retracted' && !protectedBlockIds.has(b.id))
      .map((b) => (isScreenCaptureBlock(b) ? getScreenCaptureSearchText(b) : b.contentMd)),
  ].join('\n');
}

export interface HostedIdleWindowSnapshot {
  scopedExistingBlocks: NoteBlock[];
  mutableRevisions: Map<string, number>;
  anchorRevisions: Map<string, number>;
  allowTailNullAnchor: boolean;
  snapshotActiveIds: Set<string>;
}

export function selectHostedIdleConsolidationWindows(
  blocks: readonly NoteBlock[],
  options: {
    onlyDrafts: boolean;
    minCandidates: number;
    excludeTrailingCount: number;
    protectedBlockIds?: ReadonlySet<string>;
  },
): NoteBlock[][] {
  return selectConsolidationWindows(blocks, {
    ...options,
    windowSize: HOSTED_IDLE_CONSOLIDATION_WINDOW_SIZE,
  });
}

export function buildHostedIdleWindowSnapshot(
  allBlocks: readonly NoteBlock[],
  draftSlice: readonly NoteBlock[],
  options: {
    onlyDrafts: boolean;
    excludeTrailingCount: number;
    protectedBlockIds?: ReadonlySet<string>;
  },
): HostedIdleWindowSnapshot | null {
  if (draftSlice.length === 0) return null;
  const latestActive = allBlocks.filter(
    (b) => b.status !== 'retracted' && !options.protectedBlockIds?.has(b.id),
  );
  const activeById = new Map<string, NoteBlock>(latestActive.map((b) => [b.id, b]));

  const liveDraftSlice: NoteBlock[] = [];
  for (const item of draftSlice) {
    const live = activeById.get(item.id);
    if (!live || !isMutableConsolidationCandidate(live, options.protectedBlockIds)) continue;
    if (options.onlyDrafts && live.status !== 'draft') continue;
    liveDraftSlice.push(live);
  }
  if (liveDraftSlice.length === 0) return null;

  const firstIdx = latestActive.findIndex((b) => b.id === liveDraftSlice[0]!.id);
  const lastIdx = latestActive.findIndex(
    (b) => b.id === liveDraftSlice[liveDraftSlice.length - 1]!.id,
  );
  if (firstIdx < 0 || lastIdx < firstIdx) return null;

  const mutableRevisions = new Map<string, number>();
  const anchorRevisions = new Map<string, number>();
  for (const b of liveDraftSlice) {
    mutableRevisions.set(b.id, b.revision);
    anchorRevisions.set(b.id, b.revision);
  }
  if (firstIdx > 0) {
    const prevActive = latestActive[firstIdx - 1]!;
    anchorRevisions.set(prevActive.id, prevActive.revision);
  }
  for (let i = firstIdx; i <= lastIdx; i += 1) {
    const candidate = latestActive[i]!;
    if (!anchorRevisions.has(candidate.id)) {
      anchorRevisions.set(candidate.id, candidate.revision);
    }
  }

  const lookbackCount = options.onlyDrafts ? HOSTED_IDLE_LOOKBACK_CONTEXT_COUNT : 0;
  const lookbackStart = Math.max(0, firstIdx - lookbackCount);
  const trailingEnd = Math.min(
    latestActive.length - 1,
    lastIdx + HOSTED_IDLE_TRAILING_CONTEXT_COUNT,
  );

  const includedIndices = new Set<number>();
  const earlierSubHeadings: number[] = [];
  for (let i = 0; i < lookbackStart; i += 1) {
    const b = latestActive[i]!;
    if (b.type === 'h1') {
      includedIndices.add(i);
    } else if (b.type === 'h2' || b.type === 'h3') {
      earlierSubHeadings.push(i);
    }
  }
  for (const idx of earlierSubHeadings.slice(-HOSTED_IDLE_OUTLINE_HEADING_LIMIT)) {
    includedIndices.add(idx);
  }
  for (let i = lookbackStart; i <= trailingEnd; i += 1) {
    includedIndices.add(i);
  }

  const scopedExistingBlocks: NoteBlock[] = [];
  for (let i = 0; i < latestActive.length; i += 1) {
    if (!includedIndices.has(i)) continue;
    const b = latestActive[i]!;
    scopedExistingBlocks.push(mutableRevisions.has(b.id) ? b : { ...b, status: 'user_locked' });
  }

  return {
    scopedExistingBlocks,
    mutableRevisions,
    anchorRevisions,
    allowTailNullAnchor:
      options.excludeTrailingCount === 0 && lastIdx === latestActive.length - 1,
    snapshotActiveIds: new Set(latestActive.map((b) => b.id)),
  };
}

function isHostedCasMutableTargetValid(
  targetId: string,
  retractedIds: ReadonlySet<string>,
  mutableRevisions: ReadonlyMap<string, number>,
  liveById: ReadonlyMap<string, NoteBlock>,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  if (retractedIds.has(targetId) || protectedBlockIds?.has(targetId)) return false;
  const expRev = mutableRevisions.get(targetId);
  const live = expRev === undefined ? undefined : liveById.get(targetId);
  return Boolean(
    live &&
      isMutableConsolidationCandidate(live, protectedBlockIds) &&
      live.revision === expRev,
  );
}

function isHostedCasAnchorValid(
  anchorId: string,
  createdIds: ReadonlySet<string>,
  retractedIds: ReadonlySet<string>,
  anchorRevisions: ReadonlyMap<string, number>,
  liveById: ReadonlyMap<string, NoteBlock>,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  if (protectedBlockIds?.has(anchorId)) return false;
  if (createdIds.has(anchorId)) return true;
  if (retractedIds.has(anchorId)) return false;
  const expRev = anchorRevisions.get(anchorId);
  const live = expRev === undefined ? undefined : liveById.get(anchorId);
  return Boolean(live && live.status !== 'retracted' && live.revision === expRev);
}

function pruneUnsafePairedHostedDeltas(
  safe: readonly BlockDelta[],
  options: {
    failedRetractCount: number;
    failedMutationCount: number;
    insertedHeadingIds: ReadonlySet<string>;
    headingsWithDroppedChildren: Set<string>;
  },
): BlockDelta[] {
  const { failedRetractCount, insertedHeadingIds, headingsWithDroppedChildren } = options;
  let failedMutationCount = options.failedMutationCount;
  const hasSafeRetract = safe.some((delta) => delta.type === 'retract');
  const shouldDropRewriteInserts =
    failedRetractCount > 0 || (failedMutationCount > 0 && hasSafeRetract);
  const droppedInsertIds = new Set<string>();

  let filtered: BlockDelta[] = [...safe];
  if (shouldDropRewriteInserts) {
    filtered = filtered.filter((delta) => {
      if (delta.type !== 'insert') return true;
      const anchor = delta.afterBlockId;
      if (anchor && droppedInsertIds.has(anchor)) {
        droppedInsertIds.add(delta.block.id);
        return false;
      }
      if (isHeadingBlockTypeLocal(delta.block.type)) return true;
      droppedInsertIds.add(delta.block.id);
      if (anchor && insertedHeadingIds.has(anchor)) {
        headingsWithDroppedChildren.add(anchor);
      }
      return false;
    });
    if (droppedInsertIds.size > 0) {
      failedMutationCount += 1;
    }
  }

  if (headingsWithDroppedChildren.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      const survivingAnchors = new Set<string>();
      for (const delta of filtered) {
        if (delta.type === 'insert' && delta.afterBlockId) {
          survivingAnchors.add(delta.afterBlockId);
        }
      }
      const next: BlockDelta[] = [];
      for (const delta of filtered) {
        if (delta.type !== 'insert') {
          next.push(delta);
          continue;
        }
        const anchor = delta.afterBlockId;
        const chainedFromDropped = Boolean(anchor && droppedInsertIds.has(anchor));
        const isOrphanHeading =
          headingsWithDroppedChildren.has(delta.block.id) &&
          !survivingAnchors.has(delta.block.id);
        if (chainedFromDropped || isOrphanHeading) {
          droppedInsertIds.add(delta.block.id);
          if (anchor && insertedHeadingIds.has(anchor)) {
            headingsWithDroppedChildren.add(anchor);
          }
          changed = true;
          continue;
        }
        next.push(delta);
      }
      filtered = next;
    }
    if (droppedInsertIds.size > 0) {
      failedMutationCount += 1;
    }
  }

  if (failedMutationCount > 0) {
    filtered = filtered.filter((delta) => delta.type !== 'retract');
  }
  return filtered;
}

export function filterHostedCasSafeDeltas(
  deltas: readonly BlockDelta[],
  snapshot: HostedIdleWindowSnapshot,
  currentBlocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): BlockDelta[] {
  if (deltas.length === 0) return [];
  const liveById = new Map<string, NoteBlock>(currentBlocks.map((b) => [b.id, b]));
  const liveActive = currentBlocks.filter(
    (b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id),
  );
  const hasConcurrentTailAppend =
    liveActive.length > 0 && !snapshot.snapshotActiveIds.has(liveActive[liveActive.length - 1]!.id);
  const canAcceptNullAnchor = snapshot.allowTailNullAnchor && !hasConcurrentTailAppend;

  const createdIds = new Set<string>();
  const retractedIds = new Set<string>();
  const insertedHeadingIds = new Set<string>();
  const headingsWithDroppedChildren = new Set<string>();
  const safe: BlockDelta[] = [];
  let failedRetractCount = 0;
  let failedMutationCount = 0;

  for (const delta of deltas) {
    switch (delta.type) {
      case 'update': {
        if (
          !isHostedCasMutableTargetValid(
            delta.block.id,
            retractedIds,
            snapshot.mutableRevisions,
            liveById,
            protectedBlockIds,
          ) ||
          isScreenCaptureBlock(delta.block)
        ) {
          failedMutationCount += 1;
          break;
        }
        safe.push(delta);
        break;
      }
      case 'retract': {
        if (
          !isHostedCasMutableTargetValid(
            delta.blockId,
            retractedIds,
            snapshot.mutableRevisions,
            liveById,
            protectedBlockIds,
          )
        ) {
          failedRetractCount += 1;
          break;
        }
        retractedIds.add(delta.blockId);
        safe.push(delta);
        break;
      }
      case 'replace': {
        const repId = delta.replacement.id;
        const collidesLive =
          repId !== delta.retractedBlockId &&
          (liveById.has(repId) || createdIds.has(repId) || retractedIds.has(repId));
        if (
          !isHostedCasMutableTargetValid(
            delta.retractedBlockId,
            retractedIds,
            snapshot.mutableRevisions,
            liveById,
            protectedBlockIds,
          ) ||
          protectedBlockIds?.has(repId) ||
          isScreenCaptureBlock(delta.replacement) ||
          collidesLive
        ) {
          failedRetractCount += 1;
          failedMutationCount += 1;
          break;
        }
        retractedIds.add(delta.retractedBlockId);
        createdIds.add(repId);
        safe.push(delta);
        break;
      }
      case 'insert': {
        const newId = delta.block.id;
        const idValid =
          Boolean(newId) &&
          !protectedBlockIds?.has(newId) &&
          !isScreenCaptureBlock(delta.block) &&
          !liveById.has(newId) &&
          !createdIds.has(newId) &&
          !retractedIds.has(newId);
        const anchorValid =
          !delta.afterBlockId
            ? canAcceptNullAnchor
            : isHostedCasAnchorValid(
                delta.afterBlockId,
                createdIds,
                retractedIds,
                snapshot.anchorRevisions,
                liveById,
                protectedBlockIds,
              );
        if (!idValid || !anchorValid) {
          failedMutationCount += 1;
          if (delta.afterBlockId && insertedHeadingIds.has(delta.afterBlockId)) {
            headingsWithDroppedChildren.add(delta.afterBlockId);
          }
          break;
        }
        createdIds.add(newId);
        if (isHeadingBlockTypeLocal(delta.block.type)) {
          insertedHeadingIds.add(newId);
        }
        safe.push(delta);
        break;
      }
    }
  }

  return pruneUnsafePairedHostedDeltas(safe, {
    failedRetractCount,
    failedMutationCount,
    insertedHeadingIds,
    headingsWithDroppedChildren,
  });
}

export function filterProtectedHostedDeltas(
  deltas: readonly BlockDelta[],
  currentBlocks: readonly NoteBlock[],
  protectedBlockIds: ReadonlySet<string>,
): BlockDelta[] {
  if (deltas.length === 0) return [];
  const blocked = new Set<string>(protectedBlockIds);
  for (const b of currentBlocks) {
    if (b.status === 'user_locked' || isScreenCaptureBlock(b)) {
      blocked.add(b.id);
    }
  }

  const insertedHeadingIds = new Set<string>();
  const headingsWithDroppedChildren = new Set<string>();
  const droppedInsertIds = new Set<string>();
  const safe: BlockDelta[] = [];
  let failedRetractCount = 0;
  let failedMutationCount = 0;

  for (const delta of deltas) {
    switch (delta.type) {
      case 'update': {
        if (blocked.has(delta.block.id) || isScreenCaptureBlock(delta.block)) {
          failedMutationCount += 1;
          break;
        }
        safe.push(delta);
        break;
      }
      case 'retract': {
        if (blocked.has(delta.blockId)) {
          failedRetractCount += 1;
          break;
        }
        safe.push(delta);
        break;
      }
      case 'replace': {
        if (
          blocked.has(delta.retractedBlockId) ||
          blocked.has(delta.replacement.id) ||
          isScreenCaptureBlock(delta.replacement)
        ) {
          failedRetractCount += 1;
          failedMutationCount += 1;
          break;
        }
        safe.push(delta);
        break;
      }
      case 'insert': {
        const chainedFromDropped = Boolean(
          delta.afterBlockId && droppedInsertIds.has(delta.afterBlockId),
        );
        if (
          blocked.has(delta.block.id) ||
          isScreenCaptureBlock(delta.block) ||
          chainedFromDropped
        ) {
          failedMutationCount += 1;
          droppedInsertIds.add(delta.block.id);
          if (delta.afterBlockId && insertedHeadingIds.has(delta.afterBlockId)) {
            headingsWithDroppedChildren.add(delta.afterBlockId);
          }
          break;
        }
        if (isHeadingBlockTypeLocal(delta.block.type)) {
          insertedHeadingIds.add(delta.block.id);
        }
        safe.push(delta);
        break;
      }
    }
  }

  if (failedRetractCount === 0 && failedMutationCount === 0) {
    return safe;
  }
  return pruneUnsafePairedHostedDeltas(safe, {
    failedRetractCount,
    failedMutationCount,
    insertedHeadingIds,
    headingsWithDroppedChildren,
  });
}

function applySimulatedInsertDelta(
  current: NoteBlock[],
  delta: Extract<BlockDelta, { type: 'insert' }>,
  blocked: Set<string>,
): void {
  if (blocked.has(delta.block.id) || current.some((b) => b.id === delta.block.id)) return;
  const idx = delta.afterBlockId ? current.findIndex((b) => b.id === delta.afterBlockId) : -1;
  if (idx >= 0) {
    current.splice(idx + 1, 0, delta.block);
  } else if (current.length > 0 && delta.block.sortKey.length > 0) {
    const sortPos = current.findIndex(
      (b) => b.sortKey.length > 0 && delta.block.sortKey < b.sortKey,
    );
    if (sortPos >= 0) current.splice(sortPos, 0, delta.block);
    else current.push(delta.block);
  } else {
    current.push(delta.block);
  }
  if (delta.block.status === 'user_locked') blocked.add(delta.block.id);
}

function applySingleSimulatedDelta(
  current: NoteBlock[],
  delta: BlockDelta,
  blocked: Set<string>,
): void {
  switch (delta.type) {
    case 'insert':
      applySimulatedInsertDelta(current, delta, blocked);
      return;
    case 'update': {
      if (blocked.has(delta.block.id) && delta.block.status !== 'user_locked') return;
      const idx = current.findIndex((b) => b.id === delta.block.id);
      if (idx >= 0) current[idx] = delta.block;
      else current.push(delta.block);
      if (delta.block.status === 'user_locked') blocked.add(delta.block.id);
      return;
    }
    case 'retract': {
      if (blocked.has(delta.blockId)) return;
      const idx = current.findIndex((b) => b.id === delta.blockId);
      if (idx >= 0) current.splice(idx, 1);
      return;
    }
    case 'replace': {
      if (
        blocked.has(delta.retractedBlockId) ||
        blocked.has(delta.replacement.id) ||
        (delta.replacement.id !== delta.retractedBlockId &&
          current.some((b) => b.id === delta.replacement.id))
      ) {
        return;
      }
      const idx = current.findIndex((b) => b.id === delta.retractedBlockId);
      if (idx < 0) return;
      current.splice(idx, 1, delta.replacement);
      if (delta.replacement.status === 'user_locked') blocked.add(delta.replacement.id);
      return;
    }
    default:
      return;
  }
}

export function simulateHostedBlockDeltas(
  existingBlocks: readonly NoteBlock[],
  deltas: readonly BlockDelta[],
  protectedBlockIds: ReadonlySet<string>,
): NoteBlock[] {
  const current = [...existingBlocks];
  const blocked = new Set<string>(protectedBlockIds);
  for (const b of current) {
    if (b.status === 'user_locked' || isScreenCaptureBlock(b)) blocked.add(b.id);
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
  onNewLectureSaved?(lectureId: string): void;
  onPlaybackReset(): void;
  onBlockDeltas(lectureId: string, revision: number, mutations: BlockDelta[]): void;
  onLectureListChanged(changedLectureId?: string): void;
  onLectureLifecycleChanged?(lectureId: string, immediate?: boolean): void;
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
  transcriptStore?: SessionTranscriptStore;
  snapshotStore?: CanonicalSnapshotStore;
  enableWebSpeechPreview: boolean;
  clock: () => number;
  sleep?: (ms: number) => Promise<void>;
  delegate: LiveSessionHostDelegate;
  smartCaptureOrchestrator?: SmartCaptureOrchestrator;
  onSmartCaptureDiagnostic?: (event: SmartCaptureDiagnosticEvent) => void;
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

const MAX_DIRECT_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_AUDIO_DECODE_BYTES = 50 * 1024 * 1024;
const LARGE_AUDIO_REBUILD_MESSAGE = 'Split audio into files of 50 MB or less to rebuild notes.';

function probeLargeAudioMetadata(file: File, signal: AbortSignal): Promise<number | null> {
  if (signal.aborted) return Promise.resolve(null);
  const audio = document.createElement('audio');
  const url = URL.createObjectURL(file);
  return new Promise((resolve) => {
    const finish = (duration: number | null) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      resolve(duration);
    };
    const cancel = () => finish(null);
    const timeout = setTimeout(cancel, 30_000);
    signal.addEventListener('abort', cancel, { once: true });
    audio.onloadedmetadata = () => {
      const duration = Math.round(audio.duration * 1000);
      finish(Number.isSafeInteger(duration) && duration > 0 ? duration : 0);
    };
    audio.onerror = cancel;
    audio.preload = 'metadata';
    audio.src = url;
  });
}

export class LiveSessionController {
  private readonly store: NotebookStore;
  private readonly audioSessionFactory: BrowserAudioSessionFactory;
  private readonly aiClient: PcAiClientLike;
  private readonly hosted?: HostedSessionAdapter;
  private readonly synthesisAiClient: PcAiClientLike;
  private synthesis: LiveNoteSynthesisEngine;
  private readonly transcriptStore: SessionTranscriptStore;
  private readonly snapshotStore: CanonicalSnapshotStore;
  private readonly hostedTranscriptsByLecture = new Map<string, PersistedTranscriptSegment[]>();
  private readonly committedChunkWindows = new Map<string, Set<string>>();
  private readonly sessionStyleByLecture = new Map<string, NoteSummaryStyle>();
  private readonly sessionCustomPromptByLecture = new Map<string, string>();
  private readonly liveSwitchPendingByLecture = new Map<string, boolean>();
  private readonly canonicalDirtyLectures = new Set<string>();
  private readonly userRenamedLectureIds = new Set<string>();
  private readonly autoAppliedTitleByLecture = new Map<string, AutoTitleRecord>();
  private readonly styleStateListeners = new Set<() => void>();
  private userScopeEpoch = 0;
  private readonly enableWebSpeechPreview: boolean;
  private readonly clock: () => number;
  private readonly sleeper: CancelableSleeper;
  private readonly delegate: LiveSessionHostDelegate;
  private readonly recovery: PipelineRecoveryTracker;
  private readonly smartCapture: SmartCaptureOrchestrator;
  private readonly audioRecoveryStore: AudioRecoveryStore;
  private readonly audioRecoveryScheduler: AudioRecoveryScheduler;
  private readonly pendingRecoveryCleanupIdsByLecture = new Map<string, Set<string>>();
  private readonly pendingRecoveryRecordCountByLecture = new Map<string, number>();
  private readonly recoveryPostOpChainByLecture = new Map<string, Promise<void>>();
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
  private readonly activePostStopWork = new Set<Promise<void>>();
  private activeStopLectureId: string | null = null;

  private chunkQueue: QueuedAudioChunk[] = [];
  private readonly drainRunner = createSingleFlightDrain();
  private consolidating = false;
  private importedAudioRebuilds: Promise<void> = Promise.resolve();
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
  private lastExtensionStatus: ParsedMeetCallStatus | null = null;
  private disposed = false;
  private fileImports = new AbortController();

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
    this.transcriptStore = options.transcriptStore ?? new SessionTranscriptStore({ clock: this.clock });
    this.snapshotStore = options.snapshotStore ?? new CanonicalSnapshotStore({ clock: this.clock });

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
      ...(this.aiClient.completeVisualGrounding
        ? {
            completeVisualGrounding: (settings, request, signal) =>
              this.aiClient.completeVisualGrounding!(settings, request, signal),
          }
        : {}),
    };
    this.synthesisAiClient = synthesisAiClient;
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: synthesisAiClient });
    this.smartCapture =
      options.smartCaptureOrchestrator ??
      new SmartCaptureOrchestrator({
        store: this.store,
        onBlockDeltas: (lectureId, revision, mutations) => {
          if (!this.disposed) {
            this.delegate.onBlockDeltas(lectureId, revision, mutations);
          }
        },
        groundVisual: (request, signal) => this.executeVisualGrounding(request, signal),
        enableExternalClockTimer: true,
        clock: this.clock,
        getAudioElapsedMs: () => this.elapsedMs,
        sleep: options.sleep ? (ms) => options.sleep!(ms) : undefined,
        onDiagnosticEvent: options.onSmartCaptureDiagnostic,
      });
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
        getCanonicalBlocks: (lectureId) => {
          if (this.recordingLectureId === lectureId) return null;
          const snap = this.snapshotStore.getRecordSync(lectureId);
          if (!snap || snap.canonicalBlocks.length === 0) return null;
          const activeStyle = this.getEffectiveStyleForLecture(
            lectureId,
            snap.activeStyle ?? this.delegate.getCapturePreferences().summaryStyle,
          );
          return isCompressedSummaryStyle(activeStyle) ? snap.canonicalBlocks : null;
        },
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

    // Wire PR 1 late audio-recovery resolution into PR 2 Canonical Snapshot + Session Transcripts:
    // - Chronological views (auto/study) splice in-place AND update canonical snapshot + transcripts.
    // - Compressed views (concise/meeting) intercept raw splice so Brief stays clean, splice silently
    //   into canonical snapshot + transcripts, retract the bookmark, and surface the calm refresh chip.
    this.audioRecoveryScheduler.setResolvedInterceptor((event) => {
      if (event.outcome !== 'spliced') return undefined;
      if (this.recordingLectureId === event.lectureId) return undefined;
      const snap = this.snapshotStore.getRecordSync(event.lectureId);
      if (!snap || snap.canonicalBlocks.length === 0) return undefined;
      const activeStyle = this.getEffectiveStyleForLecture(
        event.lectureId,
        snap.activeStyle ?? this.delegate.getCapturePreferences().summaryStyle,
      );
      if (!isCompressedSummaryStyle(activeStyle)) return undefined;
      return { handledByConsumer: true };
    });

    this.audioRecoveryScheduler.observeResolved((event) => {
      if (this.disposed) return;
      if (event.outcome !== 'spliced' && event.outcome !== 'retracted_silence') return;
      const expectedScopeEpoch = this.userScopeEpoch;
      const formatMmSs = (ms: number): string => {
        const totalSec = Math.max(0, Math.floor(ms / 1000));
        const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
        const ss = String(totalSec % 60).padStart(2, '0');
        return `${mm}:${ss}`;
      };
      const rangeLabel = `${formatMmSs(event.startMs)}–${formatMmSs(event.endMs)}`;
      const isSpliced = event.outcome === 'spliced';
      const recoveredTranscripts =
        isSpliced && event.verbatimTranscript && isMeaningfulTranscriptLine(event.verbatimTranscript)
          ? [
              {
                startMs: event.startMs,
                endMs: event.endMs,
                verbatimHeard: event.verbatimTranscript.trim(),
              },
            ]
          : undefined;
      const touchedBlocks = isSpliced
        ? [...(event.updatedBlocks ?? []), ...event.insertedBlocks]
        : [];
      if (isSpliced && touchedBlocks.length > 0) {
        let pendingIds = this.pendingRecoveryCleanupIdsByLecture.get(event.lectureId);
        if (!pendingIds) {
          pendingIds = new Set<string>();
          this.pendingRecoveryCleanupIdsByLecture.set(event.lectureId, pendingIds);
        }
        for (const blk of touchedBlocks) {
          pendingIds.add(blk.id);
        }
      }
      if (this.userScopeEpoch !== expectedScopeEpoch) return;
      const retractedBookmarkIds =
        event.bookmarkRetracted !== false ? [event.bookmarkBlockId] : [];
      this.pendingRecoveryRecordCountByLecture.set(
        event.lectureId,
        (this.pendingRecoveryRecordCountByLecture.get(event.lectureId) ?? 0) + 1,
      );
      void this.enqueueLectureRecoveryPostOp(event.lectureId, expectedScopeEpoch, async () => {
        try {
          await this.recordLateAudioRecovery(event.lectureId, touchedBlocks, {
            retractedBookmarkIds,
            rangeLabel: isSpliced ? rangeLabel : null,
            clipCount: isSpliced ? 1 : 0,
            recoveredTranscripts,
          });
        } finally {
          if (this.userScopeEpoch === expectedScopeEpoch) {
            const remaining =
              (this.pendingRecoveryRecordCountByLecture.get(event.lectureId) ?? 0) - 1;
            if (remaining <= 0) {
              this.pendingRecoveryRecordCountByLecture.delete(event.lectureId);
            } else {
              this.pendingRecoveryRecordCountByLecture.set(event.lectureId, remaining);
            }
          }
        }
        if (this.isRecoveryCleanupQuiescentForLecture(event.lectureId)) {
          await this.runPostRecoveryDeterministicCleanup(event.lectureId, expectedScopeEpoch);
        }
      });
    });

    // Trigger deferred post-recovery cleanup when batches settle, pause, hit 429 cooldown, dismiss, or expire.
    this.audioRecoveryScheduler.observe(() => {
      if (this.disposed) return;
      this.maybeSchedulePendingRecoveryCleanups();
    });
  }

  private async executeVisualGrounding(
    request: SmartCaptureGroundingRequest,
    signal: AbortSignal,
  ): Promise<SmartCaptureGroundingResult> {
    if (this.isHostedModeActive() && this.hosted) {
      return this.hosted.bridge.visualGrounding(
        {
          lectureId: request.lectureId,
          mode: request.mode,
          frames: request.frames,
          cue: request.cue,
          activeEntities: request.activeEntities,
          pointerHintBox2d: request.pointerHintBox2d,
        },
        signal,
      );
    }
    if (!this.aiClient.completeVisualGrounding) {
      throw new Error('Visual grounding is not supported by the active AI client.');
    }
    return this.aiClient.completeVisualGrounding(
      this.store.getInternalSettings(),
      request,
      signal,
    );
  }

  private isVisualCuesEnabledForLecture(lectureId: string): boolean {
    return (
      this.recordingLectureId === lectureId &&
      this.smartCapture.getStatus().available &&
      this.smartCapture.isAutomaticCaptureAllowed()
    );
  }

  getSmartCaptureOrchestrator(): SmartCaptureOrchestrator {
    return this.smartCapture;
  }

  getSmartCaptureStatus(): SmartCaptureStatusSnapshot {
    return this.smartCapture.getStatus();
  }

  subscribeSmartCaptureStatus(
    listener: (status: SmartCaptureStatusSnapshot) => void,
  ): () => void {
    return this.smartCapture.subscribeStatus(listener);
  }

  triggerManualScreenCapture(lectureId?: string): Promise<boolean> {
    return this.smartCapture.triggerManualCapture(lectureId);
  }

  setSmartCapturePaused(paused: boolean): void {
    this.smartCapture.setPaused(paused);
  }

  dismissScreenCapture(blockId: string, dHash: string, entityId?: string): void {
    this.smartCapture.dismissCapture(blockId, dHash, entityId);
  }

  notifyScreenCaptureRedacted(
    blockId: string,
    entityId?: string,
    dHashes?: readonly string[],
  ): void {
    this.smartCapture.notifyCaptureRedacted(blockId, entityId, dHashes);
  }

  handleExternalStageStatus(status: ParsedMeetCallStatus): void {
    if (this.disposed) return;
    this.lastExtensionStatus = status;
    if (status.inCall && status.stageSource !== 'none') {
      this.ensureExtensionSmartCaptureSession();
    }
    this.smartCapture.handleExtensionCallStatus(status);
  }

  handleExternalStageFrame(frame: ParsedMeetStageFrame): void {
    if (this.disposed) return;
    this.ensureExtensionSmartCaptureSession();
    this.smartCapture.ingestExternalEncodedStageFrame(frame);
  }

  handleExternalStageHeartbeat(heartbeat: ParsedMeetStageHeartbeat): void {
    if (this.disposed) return;
    if (heartbeat.presenting && !heartbeat.adPlaying && heartbeat.stageSource !== 'none') {
      this.ensureExtensionSmartCaptureSession();
    }
    this.smartCapture.handleExtensionStageHeartbeat(heartbeat);
  }

  handleExternalStagePurge(purge: ParsedMeetStagePurge): string[] {
    if (this.disposed) return [];
    return this.smartCapture.handleExtensionStagePurge(purge);
  }

  private ensureExtensionSmartCaptureSession(): void {
    if (
      this.disposed ||
      this.captureState !== 'RECORDING' ||
      !this.recordingLectureId ||
      this.smartCapture.getStatus().available
    ) {
      return;
    }
    this.smartCapture.startSession({
      lectureId: this.recordingLectureId,
      track: null,
      displaySurface: 'browser',
      isMeetingTabTrack: true,
      baseAudioOffsetMs: this.elapsedMs,
    });
    if (this.lastExtensionStatus) {
      this.smartCapture.handleExtensionCallStatus(this.lastExtensionStatus);
    }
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

  async hydrateAudioRecovery(options?: { pruneOrphans?: boolean }): Promise<void> {
    const expectedScopeEpoch = this.userScopeEpoch;
    await this.snapshotStore.hydrateAllForCurrentScope().catch(() => []);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    if (options?.pruneOrphans === false) {
      await this.audioRecoveryScheduler.hydrateForCurrentScope(undefined);
      return;
    }
    const validBookmarkIds = new Set<string>();
    for (const lecture of this.store.getLectures()) {
      for (const block of this.store.getBlocks(lecture.id)) {
        if (block.status !== 'retracted' && block.type === 'audio_bookmark') {
          validBookmarkIds.add(block.id);
        }
      }
      const snap = this.snapshotStore.getRecordSync(lecture.id);
      if (snap) {
        for (const block of snap.canonicalBlocks) {
          if (block.status !== 'retracted' && block.type === 'audio_bookmark') {
            validBookmarkIds.add(block.id);
          }
        }
      }
    }
    await this.audioRecoveryScheduler.hydrateForCurrentScope(validBookmarkIds);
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
    const prevTranscriptScope = this.transcriptStore.getUserScope();
    const prevSnapshotScope = this.snapshotStore.getUserScope();
    this.sessionStyleByLecture.clear();
    this.sessionCustomPromptByLecture.clear();
    this.liveSwitchPendingByLecture.clear();
    this.canonicalDirtyLectures.clear();
    this.pendingRecoveryCleanupIdsByLecture.clear();
    this.pendingRecoveryRecordCountByLecture.clear();
    this.recoveryPostOpChainByLecture.clear();
    this.userRenamedLectureIds.clear();
    this.autoAppliedTitleByLecture.clear();
    this.transcriptStore.setUserScope(options.nextUserId);
    this.snapshotStore.setUserScope(options.nextUserId);
    this.synthesis = new LiveNoteSynthesisEngine({ aiClient: this.synthesisAiClient });
    this.notifyStyleStateListeners();

    if (!this.disposed) {
      this.delegate.onCapturePendingChange(0);
      this.delegate.onCaptureTelemetry();
    }
    const audioPurge = this.audioRecoveryScheduler.handleUserScopeChange(options);
    if (options.isSignOut) {
      const sidecarPurges: Promise<void>[] = [];
      if (prevTranscriptScope !== null) {
        sidecarPurges.push(this.transcriptStore.purgeScope(prevTranscriptScope).catch(() => undefined));
      }
      if (prevSnapshotScope !== null) {
        sidecarPurges.push(this.snapshotStore.purgeScope(prevSnapshotScope).catch(() => undefined));
      }
      if (sidecarPurges.length > 0) {
        return Promise.all([audioPurge, ...sidecarPurges]).then(([count]) => count);
      }
    }
    return audioPurge;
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

  private collectPrivacyBlocks(
    lectureId: string,
    extraBlocks?: readonly NoteBlock[],
  ): NoteBlock[] {
    const combined: NoteBlock[] = [...this.store.getBlocks(lectureId)];
    const seen = new Set(combined.map((b) => b.id));
    const snap = this.snapshotStore.getRecordSync(lectureId);
    if (snap) {
      for (const b of snap.canonicalBlocks) {
        if (!seen.has(b.id)) {
          seen.add(b.id);
          combined.push(b);
        }
      }
    }
    if (extraBlocks) {
      for (const b of extraBlocks) {
        if (!seen.has(b.id)) {
          seen.add(b.id);
          combined.push(b);
        }
      }
    }
    return combined;
  }

  getRecentTranscripts(lectureId: string): string[] {
    const privacyBlocks = this.collectPrivacyBlocks(lectureId);
    const protectedBlockIds = this.getProtectedBlockIds(lectureId, privacyBlocks);
    const hostedSegs = this.hostedTranscriptsByLecture.get(lectureId) ?? [];
    const localSegs = this.synthesis.getRecentTranscriptSegments(lectureId);
    const ledgerSegs = this.synthesis.getTranscriptSegments(lectureId);
    const sourceSegs =
      hostedSegs.length > 0
        ? hostedSegs
        : localSegs.length > 0
          ? localSegs
          : ledgerSegs.length > 0
            ? ledgerSegs
            : this.transcriptStore.getSegmentsSync(lectureId);
    const visible = filterPublicTranscriptSegments(
      sourceSegs,
      privacyBlocks,
      protectedBlockIds,
    );
    return visible
      .map((seg) => seg.verbatimHeard.trim())
      .filter(isMeaningfulTranscriptLine);
  }

  private recordHostedTranscript(
    lectureId: string,
    text: string,
    startMs = 0,
    endMs = startMs,
  ): void {
    const list = this.hostedTranscriptsByLecture.get(lectureId) ?? [];
    const safeStart = Math.max(0, Math.round(startMs));
    const safeEnd = Math.max(safeStart, Math.round(endMs));
    list.push({ startMs: safeStart, endMs: safeEnd, verbatimHeard: text });
    if (list.length > 60) {
      list.splice(0, list.length - 60);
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
    let currentBlocks = blocks ?? this.store.getBlocks(lectureId);
    if (!blocks) {
      const snap = this.snapshotStore.getRecordSync(lectureId);
      if (snap && snap.canonicalBlocks.length > 0) {
        const seen = new Set(currentBlocks.map((b) => b.id));
        const extras = snap.canonicalBlocks.filter((b) => !seen.has(b.id));
        if (extras.length > 0) {
          currentBlocks = [...currentBlocks, ...extras];
        }
      }
    }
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

  private filterPublicBlocks(
    lectureId: string,
    blocks: readonly NoteBlock[],
    protectedIds?: ReadonlySet<string>,
  ): NoteBlock[] {
    const protectedSet = protectedIds ?? this.getProtectedBlockIds(lectureId, blocks);
    return blocks.filter((b) => b.status !== 'retracted' && !protectedSet.has(b.id));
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
    this.canonicalDirtyLectures.add(lectureId);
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
    style: NoteSummaryStyle = 'auto',
    sourceCorpus?: string,
    cleanupScopeBlockIds?: ReadonlySet<string>,
  ): number {
    let appliedCount = 0;
    const preIds = cleanupScopeBlockIds
      ? new Set(this.store.getBlocks(lectureId).map((b) => b.id))
      : null;
    if (deltas.length > 0) {
      const currentBlocks = this.store.getBlocks(lectureId);
      const effectiveDeltas = filterProtectedHostedDeltas(
        deltas,
        currentBlocks,
        protectedBlockIds,
      );
      if (effectiveDeltas.length > 0) {
        const beforeAudit = auditDocumentRedundancy(currentBlocks, protectedBlockIds, { style });
        const simBlocks = simulateHostedBlockDeltas(
          currentBlocks,
          effectiveDeltas,
          protectedBlockIds,
        );
        const afterAudit = auditDocumentRedundancy(simBlocks, protectedBlockIds, { style });
        if (
          passesMonotonicGate(beforeAudit, afterAudit, {
            style,
            sourceCorpus,
            beforeBlocks: currentBlocks,
            candidateBlocks: simBlocks,
            scopeBlockIds: cleanupScopeBlockIds,
          })
        ) {
          appliedCount += this.commitHostedBlockDeltas(lectureId, effectiveDeltas);
        }
      }
    }

    const latestBlocks = this.store.getBlocks(lectureId);
    let effectiveCleanupScope = cleanupScopeBlockIds;
    if (cleanupScopeBlockIds && preIds) {
      const mergedScope = new Set<string>(cleanupScopeBlockIds);
      for (const b of latestBlocks) {
        if (!preIds.has(b.id)) mergedScope.add(b.id);
      }
      effectiveCleanupScope = mergedScope;
    }
    const cleanupOps = runDeterministicCleanupOps(
      latestBlocks,
      protectedBlockIds,
      effectiveCleanupScope,
      {
        style,
        enforceAntiSlop: true,
      },
    );
    if (cleanupOps.length > 0) {
      const beforeCleanup = auditDocumentRedundancy(latestBlocks, protectedBlockIds, { style });
      const simClean = applySanitizedOpsToBlocks(lectureId, latestBlocks, 1, cleanupOps);
      const afterCleanup = auditDocumentRedundancy(simClean.blocks, protectedBlockIds, { style });
      if (
        passesMonotonicGate(beforeCleanup, afterCleanup, {
          style,
          sourceCorpus,
          beforeBlocks: latestBlocks,
          candidateBlocks: simClean.blocks,
          scopeBlockIds: effectiveCleanupScope,
        })
      ) {
        appliedCount += this.commitSanitizedOps(lectureId, cleanupOps, { renameSession: false });
      }
    }
    return appliedCount;
  }

  commitHostedBlockDeltas(
    lectureId: string,
    deltas: readonly BlockDelta[],
    options: { renameSession?: boolean } = {},
  ): number {
    if (deltas.length === 0) return 0;
    const applied = this.store.applyBlockDeltas(lectureId, deltas);
    if (applied.length === 0) return 0;
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), applied);
    if (options.renameSession !== false) {
      this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: false });
    }
    return applied.length;
  }

  markLectureUserRenamed(lectureId: string): void {
    if (!lectureId) return;
    this.userRenamedLectureIds.add(lectureId);
    this.autoAppliedTitleByLecture.delete(lectureId);
  }

  maybeAutoTitleLecture(
    lectureId: string,
    options: {
      allowBodyFallback?: boolean;
      onlyFromH1?: boolean;
      emitListDelta?: boolean;
      syncLifecycle?: boolean;
      syncImmediate?: boolean;
    } = {},
  ): boolean {
    if (this.disposed || !lectureId) return false;
    const changed = applyLectureAutoTitleUpdate({
      store: this.store,
      lectureId,
      // Omit blocks override so getProtectedBlockIds merges snapshotStore.canonicalBlocks lineage.
      privateBlockIds: this.getProtectedBlockIds(lectureId),
      userRenamedLectureIds: this.userRenamedLectureIds,
      autoAppliedTitleByLecture: this.autoAppliedTitleByLecture,
      allowBodyFallback: options.allowBodyFallback,
      onlyFromH1: options.onlyFromH1,
    });
    if (!changed) return false;
    if (!this.disposed) {
      if (options.emitListDelta !== false) {
        this.delegate.onLectureListChanged(lectureId);
      }
      if (options.syncLifecycle !== false) {
        this.delegate.onLectureLifecycleChanged?.(lectureId, options.syncImmediate ?? false);
      }
    }
    return true;
  }

  reconcileStaleRecordingLectures(
    activeLectureId: string | null,
    options: { emitListDelta?: boolean; syncImmediate?: boolean } = {},
  ): string[] {
    const lectures = this.store.getLectures();
    const staleIndices: number[] = [];
    for (let i = 0; i < lectures.length; i += 1) {
      const lec = lectures[i]!;
      if (lec.status === 'RECORDING' && lec.id !== activeLectureId) {
        staleIndices.push(i);
      }
    }
    if (staleIndices.length === 0) return [];

    const now = this.clock();
    const changedIds: string[] = [];
    for (const lecIdx of staleIndices) {
      const lec = lectures[lecIdx]!;
      if (activeLectureId !== null) {
        this.store.updateLecture(lec.id, {
          status: 'COMPLETED',
          endedAt: lec.endedAt ?? now,
        });
      } else {
        const hasNewerLecture = lectures.some(
          (other, otherIdx) =>
            other.id !== lec.id &&
            (other.startedAt > lec.startedAt ||
              (other.startedAt === lec.startedAt && otherIdx < lecIdx)),
        );
        if (hasNewerLecture) {
          const computedEnd = lec.startedAt + lec.durationMs;
          const safeComputedEnd = Number.isFinite(computedEnd) ? computedEnd : now;
          this.store.updateLecture(lec.id, {
            status: 'COMPLETED',
            endedAt: lec.endedAt ?? Math.max(now, safeComputedEnd),
          });
        } else {
          this.store.updateLecture(lec.id, { status: 'PAUSED' });
        }
      }
      changedIds.push(lec.id);
    }

    if (changedIds.length > 0 && !this.disposed) {
      if (options.emitListDelta !== false) {
        this.delegate.onLectureListChanged();
      }
      const syncImmediate = options.syncImmediate ?? true;
      for (const id of changedIds) {
        this.delegate.onLectureLifecycleChanged?.(id, syncImmediate);
      }
    }
    return changedIds;
  }

  getMeetingCaptionHints(lectureId: string): readonly string[] {
    return this.synthesis.getMeetingCaptionHints(lectureId);
  }

  addMeetingCaptionHint(
    lectureId: string,
    hint: { speaker: string | null; text: string; lineId: string | null; timestampMs?: number },
  ): void {
    if (this.recordingLectureId === lectureId && hint.text.trim().length > 0) {
      this.activeSegmentHadCaptionHint = true;
    }
    this.synthesis.addMeetingCaptionHint(lectureId, hint);
    if (this.recordingLectureId === lectureId && this.smartCapture.getStatus().available) {
      this.smartCapture.recordMeetCaption({
        speaker: hint.speaker,
        text: hint.text,
        lineId: hint.lineId,
        timestampMs: hint.timestampMs ?? this.elapsedMs,
      });
    }
  }

  markStarted(): void {
    if (this.fileImports.signal.aborted) {
      this.fileImports = new AbortController();
      this.importedAudioRebuilds = Promise.resolve();
    }
    this.disposed = false;
  }

  dispose(): void {
    this.disposed = true;
    this.fileImports.abort();
    this.activePostStopWork.clear();
    this.smartCapture.dispose();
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
    this.pendingRecoveryCleanupIdsByLecture.clear();
    this.pendingRecoveryRecordCountByLecture.clear();
    this.recoveryPostOpChainByLecture.clear();
    this.transcriptStore.close();
    this.snapshotStore.close();
    this.styleStateListeners.clear();
  }

  bindInitialSessionStyle(lectureId: string, style: NoteSummaryStyle): void {
    this.sessionStyleByLecture.set(lectureId, style);
    void this.snapshotStore.setActiveStyle(lectureId, style).catch(() => undefined);
    this.notifyStyleStateListeners();
  }

  recordUserBlockEdit(lectureId: string, blockId: string, origin: UserEditOrigin): void {
    if (this.disposed || !lectureId || !blockId) return;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return;
    void this.snapshotStore.recordUserEditOrigin(lectureId, blockId, origin).catch(() => undefined);
  }

  recordUserBlockDelete(
    lectureId: string,
    blockId: string,
    deletedBlock?: NoteBlock | null,
  ): void {
    if (this.disposed || !lectureId || !blockId) return;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return;
    const prefs = this.resolvePreferencesForLecture(lectureId);
    const remainingSegs = this.transcriptStore.getSegmentsSync(lectureId);
    void this.snapshotStore
      .removeBlock(lectureId, blockId, {
        transcriptSegmentCount: remainingSegs.length,
        noteLanguage: prefs.noteLanguage,
      })
      .catch(() => undefined);

    // If the deleted block carried valid audio timestamps and no surviving active block covers
    // that audio window, scrub overlapping transcript segments so AI never re-synthesizes deleted content.
    if (deletedBlock && (deletedBlock.audioStartMs > 0 || deletedBlock.audioEndMs > 0)) {
      const delLo = Math.max(0, Math.min(deletedBlock.audioStartMs, deletedBlock.audioEndMs));
      const delHi = Math.max(deletedBlock.audioStartMs, deletedBlock.audioEndMs);
      const stillCovered = this.store.getBlocks(lectureId).some((b) => {
        if (b.id === blockId || b.status === 'retracted') return false;
        if (b.audioStartMs <= 0 && b.audioEndMs <= 0) return false;
        const bLo = Math.min(b.audioStartMs, b.audioEndMs);
        const bHi = Math.max(b.audioStartMs, b.audioEndMs);
        return bLo <= delHi && bHi >= delLo;
      });
      if (!stillCovered) {
        this.synthesis.removeTranscriptRange(lectureId, delLo, delHi);
        const hosted = this.hostedTranscriptsByLecture.get(lectureId);
        if (hosted && hosted.length > 0) {
          this.hostedTranscriptsByLecture.set(
            lectureId,
            hosted.filter((seg) => seg.endMs < delLo || seg.startMs > delHi),
          );
        }
        void this.transcriptStore
          .removeOverlappingSegments(lectureId, delLo, delHi)
          .catch(() => undefined);
      }
    }
  }

  subscribeLectureStyleState(listener: () => void): () => void {
    this.styleStateListeners.add(listener);
    return () => {
      this.styleStateListeners.delete(listener);
    };
  }

  private notifyStyleStateListeners(): void {
    for (const listener of this.styleStateListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  getEffectiveStyleForLecture(
    lectureId: string,
    fallbackStyle: NoteSummaryStyle,
  ): NoteSummaryStyle {
    return (
      this.sessionStyleByLecture.get(lectureId) ??
      this.snapshotStore.getRecordSync(lectureId)?.activeStyle ??
      fallbackStyle
    );
  }

  getEffectiveCustomPromptForLecture(lectureId: string, fallbackPrompt: string): string {
    return this.sessionCustomPromptByLecture.get(lectureId) ?? fallbackPrompt;
  }

  private resolvePreferencesForLecture(lectureId: string): StudioCapturePreferences {
    const base = this.delegate.getCapturePreferences();
    return {
      ...base,
      summaryStyle: this.getEffectiveStyleForLecture(lectureId, base.summaryStyle),
      customSummaryPrompt: this.getEffectiveCustomPromptForLecture(
        lectureId,
        base.customSummaryPrompt,
      ),
    };
  }

  getLectureStyleState(lectureId: string): LectureStyleState {
    const base = this.delegate.getCapturePreferences();
    const snap = this.snapshotStore.getRecordSync(lectureId);
    return {
      lectureId,
      activeStyle: this.getEffectiveStyleForLecture(lectureId, base.summaryStyle),
      customPrompt: this.getEffectiveCustomPromptForLecture(lectureId, base.customSummaryPrompt),
      liveSwitchPending: this.liveSwitchPendingByLecture.get(lectureId) === true,
      hasCanonicalSnapshot: Boolean(snap && snap.canonicalBlocks.length > 0),
      lateRecoveryRefresh: snap?.lateRecoveryRefresh
        ? {
            count: snap.lateRecoveryRefresh.count,
            rangeLabel: snap.lateRecoveryRefresh.rangeLabel,
          }
        : null,
    };
  }

  hydrateLectureStyleState(lectureId: string): void {
    if (!lectureId || this.disposed) return;
    if (this.snapshotStore.getRecordSync(lectureId)) return;
    const expectedScopeEpoch = this.userScopeEpoch;
    void this.snapshotStore
      .getRecord(lectureId)
      .then((rec) => {
        if (rec && !this.disposed && this.userScopeEpoch === expectedScopeEpoch) {
          this.notifyStyleStateListeners();
        }
      })
      .catch(() => undefined);
  }

  private enqueueLectureRecoveryPostOp(
    lectureId: string,
    expectedScopeEpoch: number,
    task: () => Promise<void>,
  ): Promise<void> {
    const prev = this.recoveryPostOpChainByLecture.get(lectureId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
        await task();
      })
      .catch(() => undefined);
    this.recoveryPostOpChainByLecture.set(lectureId, next);
    void next.finally(() => {
      if (this.recoveryPostOpChainByLecture.get(lectureId) === next) {
        this.recoveryPostOpChainByLecture.delete(lectureId);
      }
    });
    return next;
  }

  private readProtectedBlockIdsFailClosed(
    lectureId: string,
    blocks?: readonly NoteBlock[],
  ): ReadonlySet<string> | null {
    try {
      return this.getProtectedBlockIds(lectureId, blocks);
    } catch {
      return null;
    }
  }

  private isRecoveryCleanupQuiescentForLecture(lectureId: string): boolean {
    if (this.disposed || this.consolidating || this.drainingQueue) return false;
    if ((this.pendingRecoveryRecordCountByLecture.get(lectureId) ?? 0) > 0) return false;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return false;

    const snap = this.audioRecoveryScheduler.getSnapshot();
    const views = Object.values(snap.byBlockId);

    // RECORDING quiescence: defer ONLY while live pipeline is busy or a clip is actively retrying
    // (never block indefinitely on nextAutoRetryAtMs while liveRecoveryTokens === 0).
    if (this.captureState === 'RECORDING') {
      if (this.chunkQueue.length > 0) return false;
      return !views.some((v) => v.lectureId === lectureId && v.state === 'retrying');
    }

    // IDLE / PAUSED quiescence: defer while an unpaused batch targets lectureId or a clip
    // is actively retrying / queued within the next 5s.
    if (snap.batch && snap.batch.active && !snap.batch.paused && snap.batch.lectureId === lectureId) {
      return false;
    }
    const now = this.clock();
    for (const view of views) {
      if (view.lectureId !== lectureId) continue;
      if (view.state === 'retrying') return false;
      if (
        view.state === 'queued' &&
        view.nextAutoRetryAtMs !== null &&
        view.nextAutoRetryAtMs <= now + 5_000
      ) {
        return false;
      }
    }
    return true;
  }

  private maybeSchedulePendingRecoveryCleanups(lectureIdFilter?: string): void {
    if (this.disposed) return;
    const expectedScopeEpoch = this.userScopeEpoch;
    for (const lectureId of Array.from(this.pendingRecoveryCleanupIdsByLecture.keys())) {
      if (lectureIdFilter && lectureId !== lectureIdFilter) continue;
      const pending = this.pendingRecoveryCleanupIdsByLecture.get(lectureId);
      if (!pending || pending.size === 0) continue;
      if (!this.isRecoveryCleanupQuiescentForLecture(lectureId)) continue;
      void this.enqueueLectureRecoveryPostOp(lectureId, expectedScopeEpoch, () =>
        this.runPostRecoveryDeterministicCleanup(lectureId, expectedScopeEpoch),
      );
    }
  }

  private partitionAppliedCleanupDeltas(applied: readonly BlockDelta[]): {
    updatedBlocks: NoteBlock[];
    insertedBlocks: NoteBlock[];
    retractedBlockIds: string[];
  } {
    const updatedBlocks: NoteBlock[] = [];
    const insertedBlocks: NoteBlock[] = [];
    const retractedBlockIds: string[] = [];
    for (const d of applied) {
      if (d.type === 'update') updatedBlocks.push(d.block);
      else if (d.type === 'insert') insertedBlocks.push(d.block);
      else if (d.type === 'retract') retractedBlockIds.push(d.blockId);
      else if (d.type === 'replace') {
        retractedBlockIds.push(d.retractedBlockId);
        insertedBlocks.push(d.replacement);
      }
    }
    return { updatedBlocks, insertedBlocks, retractedBlockIds };
  }

  private async runCompressedCanonicalRecoveryCleanup(
    lectureId: string,
    touchedIds: ReadonlySet<string>,
    prefs: NoteCapturePreferences,
    expectedScopeEpoch: number,
  ): Promise<void> {
    const segs = await this.transcriptStore.getSegments(lectureId).catch(() => []);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    const cleaned = await this.snapshotStore
      .applyCanonicalCleanup(lectureId, {
        touchedBlockIds: touchedIds,
        readProtectedBlockIds: (blocks) => this.readProtectedBlockIdsFailClosed(lectureId, blocks),
        transcriptSegmentCount: segs.length,
        noteLanguage: prefs.noteLanguage,
        customPrompt: prefs.customSummaryPrompt,
      })
      .catch(() => null);
    if (cleaned && !this.disposed && this.userScopeEpoch === expectedScopeEpoch) {
      this.notifyStyleStateListeners();
    }
  }

  private async runPostRecoveryDeterministicCleanup(
    lectureId: string,
    expectedScopeEpoch: number,
  ): Promise<void> {
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) {
      this.pendingRecoveryCleanupIdsByLecture.delete(lectureId);
      this.pendingRecoveryRecordCountByLecture.delete(lectureId);
      return;
    }
    if (!this.isRecoveryCleanupQuiescentForLecture(lectureId)) return;

    const pending = this.pendingRecoveryCleanupIdsByLecture.get(lectureId);
    if (!pending || pending.size === 0) return;
    const touchedIds = new Set(pending);
    this.pendingRecoveryCleanupIdsByLecture.delete(lectureId);

    const snap = this.snapshotStore.getRecordSync(lectureId);
    const prefs = this.resolvePreferencesForLecture(lectureId);
    const activeStyle = this.getEffectiveStyleForLecture(
      lectureId,
      snap?.activeStyle ?? prefs.summaryStyle,
    );
    const isCompressedView =
      this.recordingLectureId !== lectureId &&
      Boolean(snap && snap.canonicalBlocks.length > 0) &&
      isCompressedSummaryStyle(activeStyle);

    if (isCompressedView) {
      await this.runCompressedCanonicalRecoveryCleanup(lectureId, touchedIds, prefs, expectedScopeEpoch);
      return;
    }

    const latestBlocks = this.store.getBlocks(lectureId);
    const protectedBlockIds = this.readProtectedBlockIdsFailClosed(lectureId, latestBlocks);
    if (protectedBlockIds === null) return;

    const scopeBlockIds = buildRecoveryCleanupScope(latestBlocks, touchedIds, protectedBlockIds);
    if (scopeBlockIds.size === 0) return;

    const cleanupOps = runDeterministicCleanupOps(latestBlocks, protectedBlockIds, scopeBlockIds, {
      style: 'auto',
      enforceAntiSlop: false,
    });
    if (cleanupOps.length === 0) return;

    const beforeAudit = auditDocumentRedundancy(latestBlocks, protectedBlockIds, { style: 'auto' });
    const sim = applySanitizedOpsToBlocks(
      lectureId,
      latestBlocks,
      this.store.getRevision() + 1,
      cleanupOps,
    );
    if (sim.mutations.length === 0) return;

    const afterAudit = auditDocumentRedundancy(sim.blocks, protectedBlockIds, { style: 'auto' });
    if (!passesStrictRecoveryMonotonicGate(beforeAudit, afterAudit)) return;

    const applied = this.store.applyBlockDeltas(lectureId, sim.mutations);
    if (applied.length === 0) return;
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), applied);

    const segs = await this.transcriptStore.getSegments(lectureId).catch(() => []);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    await this.snapshotStore
      .applyCanonicalCleanup(lectureId, {
        appliedDeltas: this.partitionAppliedCleanupDeltas(applied),
        readProtectedBlockIds: (blocks) => this.readProtectedBlockIdsFailClosed(lectureId, blocks),
        transcriptSegmentCount: segs.length,
        noteLanguage: prefs.noteLanguage,
        customPrompt: prefs.customSummaryPrompt,
      })
      .catch(() => undefined);
    if (!this.disposed && this.userScopeEpoch === expectedScopeEpoch) {
      this.notifyStyleStateListeners();
    }
  }

  async recordLateAudioRecovery(
    lectureId: string,
    recoveredBlocks: readonly NoteBlock[],
    options: {
      retractedBookmarkIds?: readonly string[];
      rangeLabel?: string | null;
      clipCount?: number;
      recoveredTranscripts?: ReadonlyArray<{
        startMs: number;
        endMs: number;
        verbatimHeard: string;
      }>;
    } = {},
  ): Promise<void> {
    const expectedScopeEpoch = this.userScopeEpoch;
    if (this.disposed || !this.store.getLectures().some((l) => l.id === lectureId)) return;
    if (options.recoveredTranscripts && options.recoveredTranscripts.length > 0) {
      await this.transcriptStore
        .insertSegmentsSorted(lectureId, options.recoveredTranscripts)
        .catch(() => undefined);
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    }
    const segs = await this.transcriptStore.getSegments(lectureId).catch(() => []);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    const prefs = this.resolvePreferencesForLecture(lectureId);
    const protectedForBackfill = this.getProtectedBlockIds(lectureId);
    const publicRecoveredBlocks = recoveredBlocks.filter((b) => !protectedForBackfill.has(b.id));
    await this.snapshotStore
      .recordLateBackfillIntoSnapshot(lectureId, publicRecoveredBlocks, {
        retractedBookmarkIds: options.retractedBookmarkIds,
        rangeLabel: options.rangeLabel,
        clipCount: options.clipCount,
        transcriptSegmentCount: segs.length,
        noteLanguage: prefs.noteLanguage,
      })
      .catch(() => undefined);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) return;
    this.notifyStyleStateListeners();
  }

  async switchLectureStyle(
    lectureId: string,
    nextStyle: NoteSummaryStyle,
    options: { customPrompt?: string; forceResynthesize?: boolean } = {},
  ): Promise<SwitchLectureStyleResult> {
    const expectedScopeEpoch = this.userScopeEpoch;
    if (this.disposed) return { ok: false, reason: 'error' };
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return { ok: false, reason: 'not_found' };

    const basePrefs = this.delegate.getCapturePreferences();
    const nextCustomPrompt =
      options.customPrompt !== undefined
        ? options.customPrompt
        : this.getEffectiveCustomPromptForLecture(lectureId, basePrefs.customSummaryPrompt);
    if (options.customPrompt !== undefined) {
      this.sessionCustomPromptByLecture.set(lectureId, options.customPrompt);
    }

    const isLiveThisLecture =
      this.recordingLectureId === lectureId &&
      (this.captureState === 'RECORDING' || this.captureState === 'PAUSED');
    if (isLiveThisLecture) {
      this.sessionStyleByLecture.set(lectureId, nextStyle);
      this.liveSwitchPendingByLecture.set(lectureId, true);
      void this.snapshotStore.setActiveStyle(lectureId, nextStyle).catch(() => undefined);
      this.notifyStyleStateListeners();
      return { ok: true, appliedLiveBiasOnly: true };
    }

    if (this.isBusyForPolish(true)) {
      return { ok: false, reason: 'busy' };
    }
    if (this.activeStopFinalize) {
      await this.activeStopFinalize;
    }
    while (this.activeConsolidation && this.consolidationKind === 'pass2') {
      await this.activeConsolidation;
    }
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }
    if (this.isBusyForPolish(false)) {
      return { ok: false, reason: 'busy' };
    }

    const pendingPostOp = this.recoveryPostOpChainByLecture.get(lectureId);
    if (pendingPostOp) {
      await pendingPostOp;
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
    }

    const existingSnap = await this.snapshotStore.getRecord(lectureId);
    const persistedSegs = await this.transcriptStore.getSegments(lectureId).catch(() => []);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }
    const currentStyle =
      this.sessionStyleByLecture.get(lectureId) ??
      existingSnap?.activeStyle ??
      basePrefs.summaryStyle;
    const currentBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
    const privacyBlocksForSwitch = this.collectPrivacyBlocks(
      lectureId,
      existingSnap?.canonicalBlocks,
    );
    const protectedIdsForSwitch = this.getProtectedBlockIds(lectureId, privacyBlocksForSwitch);
    const publicCurrentBlocks = this.filterPublicBlocks(
      lectureId,
      currentBlocks,
      protectedIdsForSwitch,
    );
    const publicPersistedSegs = filterPublicTranscriptSegments(
      persistedSegs,
      privacyBlocksForSwitch,
      protectedIdsForSwitch,
    );

    if (!existingSnap || existingSnap.canonicalBlocks.length === 0) {
      const guard = canSwitchStyleWithoutSnapshot(currentStyle, nextStyle);
      if (!guard.allowed) {
        return { ok: false, reason: guard.reason };
      }
    }

    const snap =
      existingSnap && existingSnap.canonicalBlocks.length > 0
        ? existingSnap
        : await this.snapshotStore.ensureCanonicalSnapshot(lectureId, publicCurrentBlocks, {
            activeStyle: currentStyle,
            transcriptSegmentCount: publicPersistedSegs.length,
            noteLanguage: basePrefs.noteLanguage,
          });
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }

    // Re-filter canonical blocks against live protectedBlockIds so marking a block Private
    // AFTER a cached view was created automatically invalidates the stale pre-privacy cache!
    const effectiveCanonicalBlocks = snap.canonicalBlocks.filter(
      (b) => b.status !== 'retracted' && !protectedIdsForSwitch.has(b.id),
    );
    const effectiveBaseSig = computeCanonicalSourceSignature(effectiveCanonicalBlocks, {
      transcriptSegmentCount: publicPersistedSegs.length,
      noteLanguage: basePrefs.noteLanguage,
    });

    const currentViewSig =
      currentStyle === 'custom'
        ? computeCanonicalSourceSignature(effectiveCanonicalBlocks, {
            transcriptSegmentCount: publicPersistedSegs.length,
            noteLanguage: basePrefs.noteLanguage,
            customPrompt: this.getEffectiveCustomPromptForLecture(
              lectureId,
              basePrefs.customSummaryPrompt,
            ),
          })
        : effectiveBaseSig;

    const currentCanvasIsStale =
      options.forceResynthesize === true ||
      currentStyle === nextStyle ||
      (snap.lateRecoveryRefresh !== null && isCompressedSummaryStyle(currentStyle));
    if (!currentCanvasIsStale && !snap.styleViews[currentStyle]) {
      await this.snapshotStore.saveStyleView(lectureId, {
        style: currentStyle,
        sourceSignature: currentViewSig,
        blocks: publicCurrentBlocks,
        userLockedPreservedCount: 0,
      });
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
    }

    const targetViewSig =
      nextStyle === 'custom'
        ? computeCanonicalSourceSignature(effectiveCanonicalBlocks, {
            transcriptSegmentCount: publicPersistedSegs.length,
            noteLanguage: basePrefs.noteLanguage,
            customPrompt: nextCustomPrompt,
          })
        : effectiveBaseSig;

    const cachedView = options.forceResynthesize
      ? null
      : await this.snapshotStore.getCachedStyleView(
          lectureId,
          nextStyle,
          targetViewSig,
        );
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }
    if (cachedView) {
      const reconciled = reconcileUserEditsAcrossStyleSwitch(
        cachedView.blocks,
        currentBlocks,
        snap.userEditOriginMap,
        protectedIdsForSwitch,
      );
      this.store.setBlocks(lectureId, reconciled.blocks);
      this.sessionStyleByLecture.set(lectureId, nextStyle);
      this.liveSwitchPendingByLecture.delete(lectureId);
      await this.snapshotStore.setActiveStyle(lectureId, nextStyle);
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
      this.delegate.onNotebookReset(null);
      this.notifyStyleStateListeners();
      return {
        ok: true,
        fromCache: true,
        preservedUserEditCount: reconciled.preservedUserEditCount,
      };
    }

    if (!hasMutableLectureBlocks(effectiveCanonicalBlocks, protectedIdsForSwitch)) {
      this.sessionStyleByLecture.set(lectureId, nextStyle);
      this.liveSwitchPendingByLecture.delete(lectureId);
      await this.snapshotStore.setActiveStyle(lectureId, nextStyle);
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
      this.notifyStyleStateListeners();
      return { ok: true, fromCache: true, preservedUserEditCount: 0 };
    }

    const rollbackBlocks = currentBlocks.map((b) => ({ ...b }));
    const prevStyle = currentStyle;
    const restored = reconcileUserEditsAcrossStyleSwitch(
      effectiveCanonicalBlocks,
      currentBlocks,
      snap.userEditOriginMap,
      protectedIdsForSwitch,
    );
    this.store.setBlocks(lectureId, restored.blocks);
    this.sessionStyleByLecture.set(lectureId, nextStyle);
    this.liveSwitchPendingByLecture.delete(lectureId);

    const nextPrefs: StudioCapturePreferences = {
      ...basePrefs,
      summaryStyle: nextStyle,
      customSummaryPrompt: nextCustomPrompt,
    };

    try {
      await this.runMasterReviewPass(lectureId, nextPrefs, false, true, {
        canonicalSourceBlocks: effectiveCanonicalBlocks,
        targetViewSignature: targetViewSig,
      });
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
      const finalBlocks = this.store.getBlocks(lectureId);
      const latestProtectedIds = this.getProtectedBlockIds(lectureId, finalBlocks);
      const allProtectedIds = new Set([...protectedIdsForSwitch, ...latestProtectedIds]);
      const reconciledAfter = reconcileUserEditsAcrossStyleSwitch(
        finalBlocks,
        currentBlocks,
        snap.userEditOriginMap,
        allProtectedIds,
      );
      if (reconciledAfter.preservedUserEditCount > 0 || latestProtectedIds.size > 0) {
        this.store.setBlocks(lectureId, reconciledAfter.blocks);
      }
      await this.snapshotStore.saveStyleView(lectureId, {
        style: nextStyle,
        sourceSignature: targetViewSig,
        blocks: this.filterPublicBlocks(lectureId, this.store.getBlocks(lectureId), allProtectedIds),
        userLockedPreservedCount: reconciledAfter.preservedUserEditCount,
      });
      if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
        return { ok: false, reason: 'error' };
      }
      this.delegate.onNotebookReset(null);
      this.notifyStyleStateListeners();
      return {
        ok: true,
        fromCache: false,
        preservedUserEditCount: reconciledAfter.preservedUserEditCount,
      };
    } catch (err) {
      if (!this.disposed && this.userScopeEpoch === expectedScopeEpoch) {
        this.store.setBlocks(lectureId, rollbackBlocks);
        this.sessionStyleByLecture.set(lectureId, prevStyle);
        this.delegate.onNotebookReset(null);
        this.notifyStyleStateListeners();
      }
      const classified = this.classifyError(err);
      return {
        ok: false,
        reason: 'error',
        message: classified.userMessage || 'Could not update note style right now.',
      };
    }
  }

  async applyLiveStyleNow(lectureId: string): Promise<SwitchLectureStyleResult> {
    const expectedScopeEpoch = this.userScopeEpoch;
    if (this.disposed) return { ok: false, reason: 'error' };
    if (this.recordingLectureId !== lectureId) {
      const style = this.getEffectiveStyleForLecture(
        lectureId,
        this.delegate.getCapturePreferences().summaryStyle,
      );
      return this.switchLectureStyle(lectureId, style);
    }
    if (this.consolidating) {
      return { ok: false, reason: 'busy' };
    }
    const prefs = this.resolvePreferencesForLecture(lectureId);
    // Do NOT freeze CanonicalSnapshotStore mid-recording — keep canonical capture fresh until Stop
    await this.snapshotStore.setActiveStyle(lectureId, prefs.summaryStyle).catch(() => undefined);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }
    this.canonicalDirtyLectures.add(lectureId);
    this.liveSwitchPendingByLecture.delete(lectureId);
    this.notifyStyleStateListeners();
    await this.tryIdleConsolidation(lectureId, 1, 1);
    return { ok: true, fromCache: false };
  }

  async refreshCompressedStyleFromSnapshot(lectureId: string): Promise<SwitchLectureStyleResult> {
    const expectedScopeEpoch = this.userScopeEpoch;
    if (this.disposed) return { ok: false, reason: 'error' };
    const snap = await this.snapshotStore.getRecord(lectureId);
    if (this.disposed || this.userScopeEpoch !== expectedScopeEpoch) {
      return { ok: false, reason: 'error' };
    }
    if (!snap || snap.canonicalBlocks.length === 0) {
      return { ok: false, reason: 'not_found' };
    }
    const activeStyle = this.getEffectiveStyleForLecture(
      lectureId,
      snap.activeStyle ?? this.delegate.getCapturePreferences().summaryStyle,
    );
    const result = await this.switchLectureStyle(lectureId, activeStyle, {
      forceResynthesize: true,
    });
    if (result.ok && !this.disposed && this.userScopeEpoch === expectedScopeEpoch) {
      await this.snapshotStore.clearLateRecoveryRefresh(lectureId);
      this.notifyStyleStateListeners();
    }
    return result;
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
    this.smartCapture.handleLectureDeleted(lectureId);
    this.sessionStyleByLecture.delete(lectureId);
    this.sessionCustomPromptByLecture.delete(lectureId);
    this.liveSwitchPendingByLecture.delete(lectureId);
    this.canonicalDirtyLectures.delete(lectureId);
    this.pendingRecoveryCleanupIdsByLecture.delete(lectureId);
    this.pendingRecoveryRecordCountByLecture.delete(lectureId);
    this.userRenamedLectureIds.delete(lectureId);
    this.autoAppliedTitleByLecture.delete(lectureId);
    this.clearCommittedChunkWindows(lectureId);
    clearAskSuggestions(lectureId);
    void this.audioRecoveryScheduler.cancelAndPurgeLectures([lectureId]);
    void this.transcriptStore.deleteLecture(lectureId).catch(() => undefined);
    void this.snapshotStore.deleteLecture(lectureId).catch(() => undefined);
    this.notifyStyleStateListeners();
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
    this.delegate.onNewLectureSaved?.(lecture.id);
    this.delegate.onNotebookReset(null);
    return lecture.id;
  }

  async importAudioFile(courseId: string, file: File, importSignal?: AbortSignal): Promise<string | null> {
    if (this.disposed || !courseId.trim()) return null;
    if (!this.store.getCourses().some((c) => c.id === courseId)) return null;

    const validated = validateImportedAudioFile(file);
    if (!validated.ok) return null;

    let audio: Blob = file;
    let filename = validated.filename;
    let durationMs: number;
    const lifetime = this.fileImports.signal;
    const signal = importSignal ? AbortSignal.any([importSignal, lifetime]) : lifetime;
    const video = validated.videoExtension;
    if (signal.aborted) return null;
    if (video) {
      const probed = file.size <= MAX_DIRECT_VIDEO_BYTES && (video === 'mp4' || video === 'webm')
        ? await probeImportedAudioDurationMs(file, () => signal.aborted)
        : null;
      if (probed?.ok) {
        durationMs = probed.durationMs;
      } else {
        if (signal.aborted) return null;
        try {
          ({ audio, durationMs } = await importVideoAudio(file, video, signal));
        } catch (error) {
          if (signal.aborted) return null;
          throw error;
        }
        if (signal.aborted || !audio.size) return null;
        filename = filename.replace(/\.[^/.]+$/, '') + '.mp3';
      }
    } else if (file.size > MAX_AUDIO_DECODE_BYTES) {
      if (typeof document === 'undefined') return null;
      const duration = await probeLargeAudioMetadata(file, signal);
      if (duration === null) return null;
      durationMs = duration;
    } else {
      const probed = await probeImportedAudioDurationMs(file, () => signal.aborted);
      if (!probed.ok) return null;
      durationMs = probed.durationMs;
    }
    if (signal.aborted || this.disposed || !this.store.getCourses().some((c) => c.id === courseId)) {
      return null;
    }

    const lecture = this.store.createLecture(courseId, validated.title);
    const saved = await this.saveImportedAudioForLecture(
      lecture.id,
      audio,
      durationMs,
      filename,
      signal,
    );
    if (!saved) return null;

    this.delegate.onNewLectureSaved?.(lecture.id);
    this.delegate.onNotebookReset(null);
    const settings = this.store.getInternalSettings();
    const canAutoRebuild = this.isHostedModeActive()
      ? true
      : settings.baseUrl.trim().length > 0 && settings.apiKey.trim().length > 0;
    if (canAutoRebuild && audio.size > MAX_AUDIO_DECODE_BYTES) {
      this.delegate.onPipelineNotice?.('VALIDATION_ERROR', 'Audio saved. ' + LARGE_AUDIO_REBUILD_MESSAGE);
    } else if (canAutoRebuild) {
      this.importedAudioRebuilds = this.importedAudioRebuilds
        .then(async () => {
          while (!lifetime.aborted) {
            const activeWork = this.activeStopFinalize ?? this.activePostStopWork.values().next().value
              ?? this.activeConsolidation;
            if (!activeWork) break;
            await activeWork.catch(() => undefined);
          }
          if (lifetime.aborted || !this.store.getLectures().some((saved) => saved.id === lecture.id)) return null;
          return this.rebuildLectureFromAudio(lecture.id);
        })
        .then((res) => {
          if (lifetime.aborted || !res) return;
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
    this.delegate.onLectureLifecycleChanged?.(lectureId, true);
    this.delegate.onCaptureStateChanged();
    this.delegate.onNotebookReset(null);
    this.maybeSchedulePendingRecoveryCleanups(lectureId);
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
    const stopLifetime = this.fileImports.signal;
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
      !stopLifetime.aborted &&
      this.recordingLectureId !== lectureId &&
      this.getLectureConsolidationToken(lectureId) === stopToken &&
      this.store.getLectures().some((l) => l.id === lectureId)
    ) {
      const work = Promise.resolve().then(() => this.runPostStopConsolidation(lectureId, stopToken, stopLifetime));
      this.activePostStopWork.add(work);
      try {
        await work;
      } finally {
        this.activePostStopWork.delete(work);
      }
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
        this.resolvePreferencesForLecture(lectureId),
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
    { renameSession = true, tempIdMap }: { renameSession?: boolean; tempIdMap?: Map<string, string> } = {},
  ): number {
    if (ops.length === 0) return 0;
    if (!this.store.getLectures().some((l) => l.id === lectureId)) return 0;
    const existing = this.store.getBlocks(lectureId);
    const { blocks, mutations } = applySanitizedOpsToBlocks(
      lectureId,
      existing,
      this.store.getRevision() + 1,
      ops,
      tempIdMap ? { tempIdMap } : undefined,
    );
    if (mutations.length === 0) return 0;
    this.store.setBlocks(lectureId, blocks);
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), mutations);
    if (renameSession) {
      this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: false });
    }
    return mutations.length;
  }

  private commitSanitizedOpsWithCreatedIds(
    lectureId: string,
    ops: SanitizedPcOp[],
    tempIdMap?: Map<string, string>,
  ): { count: number; createdBlockIds: string[] } {
    if (ops.length === 0) return { count: 0, createdBlockIds: [] };
    if (!this.store.getLectures().some((l) => l.id === lectureId)) {
      return { count: 0, createdBlockIds: [] };
    }
    const existing = this.store.getBlocks(lectureId);
    const { blocks, mutations } = applySanitizedOpsToBlocks(
      lectureId,
      existing,
      this.store.getRevision() + 1,
      ops,
      tempIdMap ? { tempIdMap } : undefined,
    );
    if (mutations.length === 0) return { count: 0, createdBlockIds: [] };
    this.store.setBlocks(lectureId, blocks);
    this.delegate.onBlockDeltas(lectureId, this.store.getRevision(), mutations);
    this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: false });
    const createdBlockIds: string[] = [];
    for (const m of mutations) {
      if (m.type === 'insert') createdBlockIds.push(m.block.id);
      else if (m.type === 'replace') createdBlockIds.push(m.replacement.id);
    }
    return { count: mutations.length, createdBlockIds };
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
    this.reconcileStaleRecordingLectures(lectureId);
    this.captureState = 'RECORDING';
    this.silenced = false;
    this.delegate.onLectureLifecycleChanged?.(lectureId, true);
    this.delegate.onCaptureStateChanged();
    this.delegate.onNotebookReset(null);
    return { ok: true, lectureId };
  }

  private prepareLectureForResumedCapture(lectureId: string): void {
    const existingSnap = this.snapshotStore.getRecordSync(lectureId);
    if (existingSnap && existingSnap.canonicalBlocks.length > 0) {
      const activeStyle = this.getEffectiveStyleForLecture(
        lectureId,
        existingSnap.activeStyle ?? this.delegate.getCapturePreferences().summaryStyle,
      );
      if (isCompressedSummaryStyle(activeStyle)) {
        const liveBlocks = this.store.getBlocks(lectureId);
        const protectedIds = this.getProtectedBlockIds(lectureId, liveBlocks);
        const restored = reconcileUserEditsAcrossStyleSwitch(
          existingSnap.canonicalBlocks,
          liveBlocks,
          existingSnap.userEditOriginMap,
          protectedIds,
        );
        this.store.setBlocks(lectureId, restored.blocks);
      }
    }
    this.canonicalDirtyLectures.add(lectureId);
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
      prevStatus: currentLecture.status === 'RECORDING' ? 'PAUSED' : currentLecture.status,
      prevEndedAt: currentLecture.endedAt,
      prevDurationMs: currentLecture.durationMs,
      prevAudioPath: currentLecture.audioPath,
    };

    this.captureStateEpoch += 1;
    // Warm snapshot cache before capture starts without mutating canvas if tab-audio picker is cancelled.
    await this.snapshotStore.getRecord(currentLecture.id).catch(() => null);
    if (this.disposed) {
      return {
        ok: false,
        code: 'CONFLICT',
        userMessage: 'Recording session was cancelled before capture started.',
      };
    }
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
    this.prepareLectureForResumedCapture(currentLecture.id);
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
        status: rollback.prevStatus === 'RECORDING' ? 'PAUSED' : rollback.prevStatus,
        endedAt: rollback.prevEndedAt,
        durationMs: rollback.prevDurationMs,
        audioPath: rollback.prevAudioPath,
      });
      if (!this.disposed) {
        this.delegate.onLectureLifecycleChanged?.(lectureId, true);
      }
      return;
    }
    if (deleteIfNeverStarted) {
      this.store.deleteLecture(lectureId);
      return;
    }
    this.store.updateLecture(lectureId, { status: 'COMPLETED', endedAt: this.clock() });
    if (!this.disposed) {
      this.delegate.onLectureLifecycleChanged?.(lectureId, true);
    }
  }

  private clearLiveCaptureFields(): void {
    this.captureStateEpoch += 1;
    const prevLectureId = this.recordingLectureId;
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
    if (prevLectureId) {
      this.smartCapture.stopSession(prevLectureId);
    } else {
      this.smartCapture.stopSession();
    }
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
    onDisplayVideoTrack?: (
      track: MediaStreamTrack | null,
      info: { displaySurface: SmartCaptureDisplaySurface; trackLabel: string },
    ) => void;
  }): BrowserAudioSessionCallbacks {
    const { getLectureId, segmentIndex, baseOffsetMs, onMicError, onDisplayVideoTrack } = params;
    const initialPrefs = this.delegate.getCapturePreferences();
    const captureMode = this.delegate.getCaptureMode();
    return {
      captureMode,
      // Strictly preserve the user's chosen capturePace (never override to 'fast').
      capturePace: initialPrefs.capturePace,
      micSensitivity: initialPrefs.micSensitivity,
      enableDenoise: initialPrefs.noiseSuppression,
      getMicSensitivity: () => this.delegate.getCapturePreferences().micSensitivity,
      isDenoiseEnabled: () => this.delegate.getCapturePreferences().noiseSuppression,
      useBrowserSpeechPreview: this.enableWebSpeechPreview,
      initialElapsedMs: baseOffsetMs,
      ...(captureMode === 'meeting' ? { enableDisplayVideoTap: true } : {}),
      ...(onDisplayVideoTrack ? { onDisplayVideoTrack } : {}),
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
    let tappedVideoTrack: MediaStreamTrack | null = null;
    let tappedDisplaySurface: SmartCaptureDisplaySurface = 'unknown';
    let tappedTrackLabel = '';
    const segmentIndex = target.kind === 'reopen' ? target.segmentIndex : 0;
    const baseOffsetMs = target.kind === 'reopen' ? target.baseOffsetMs : 0;
    const rollback: CaptureRollbackTarget =
      target.kind === 'reopen' ? target.rollback : { mode: 'complete_new' };

    const session = this.audioSessionFactory(
      this.buildAudioSessionCallbacks({
        getLectureId: () => sessionLectureId,
        segmentIndex,
        baseOffsetMs,
        onDisplayVideoTrack: (track, info) => {
          tappedVideoTrack = track;
          tappedDisplaySurface = info.displaySurface;
          tappedTrackLabel = info.trackLabel;
          if (
            startSettled &&
            sessionLectureId &&
            this.recordingLectureId === sessionLectureId &&
            this.activeSession === sessionRef
          ) {
            if (track) {
              this.smartCapture.startSession({
                lectureId: sessionLectureId,
                track,
                displaySurface: info.displaySurface,
                trackLabel: info.trackLabel,
                baseAudioOffsetMs: baseOffsetMs,
              });
              if (this.lastExtensionStatus) {
                this.smartCapture.handleExtensionCallStatus(this.lastExtensionStatus);
              }
            } else if (
              !this.lastExtensionStatus?.inCall ||
              this.lastExtensionStatus.stageSource === 'none'
            ) {
              this.smartCapture.stopSession(sessionLectureId);
            }
          }
        },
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
        this.prepareLectureForResumedCapture(currentLecture.id);
        this.store.selectLecture(currentLecture.id);
        this.store.updateLecture(currentLecture.id, {
          status: 'RECORDING',
          endedAt: null,
          audioPath: currentLecture.audioPath || `${currentLecture.id}.webm`,
        });
      }

      const activeLectureId = sessionLectureId!;
      this.reconcileStaleRecordingLectures(activeLectureId);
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

      const resolvedTrack =
        tappedVideoTrack ?? session.getDisplayVideoTrack?.() ?? session.displayVideoTrack ?? null;
      const resolvedSurface =
        tappedDisplaySurface !== 'unknown'
          ? tappedDisplaySurface
          : (session.getDisplaySurface?.() ?? session.displaySurface ?? 'unknown');
      if (resolvedTrack) {
        this.smartCapture.startSession({
          lectureId: activeLectureId,
          track: resolvedTrack,
          displaySurface: resolvedSurface,
          trackLabel: tappedTrackLabel || resolvedTrack.label || '',
          baseAudioOffsetMs: baseOffsetMs,
        });
        if (this.lastExtensionStatus) {
          this.smartCapture.handleExtensionCallStatus(this.lastExtensionStatus);
        }
      } else if (
        this.lastExtensionStatus?.inCall &&
        this.lastExtensionStatus.stageSource !== 'none'
      ) {
        this.ensureExtensionSmartCaptureSession();
      }

      this.delegate.onLectureLifecycleChanged?.(activeLectureId, true);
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

    this.reconcileStaleRecordingLectures(lectureId);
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
      } else {
        if (
          this.lastExtensionStatus?.inCall &&
          this.lastExtensionStatus.stageSource !== 'none'
        ) {
          this.ensureExtensionSmartCaptureSession();
        }
        this.delegate.onLectureLifecycleChanged?.(lectureId, true);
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
      this.delegate.onLectureLifecycleChanged?.(lectureId, true);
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
    this.maybeAutoTitleLecture(lectureId, {
      allowBodyFallback: true,
      emitListDelta: false,
      syncLifecycle: false,
    });
    if (!this.disposed) {
      this.delegate.onLectureLifecycleChanged?.(lectureId, true);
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
    lifetime: AbortSignal,
  ): Promise<void> {
    const isCancelled = () => lifetime.aborted || this.isPostStopCancelled(lectureId, expectedToken);
    if (isCancelled()) return;

    if (this.drainingQueue || this.chunkQueue.length > 0) {
      this.setRefinementStatus(lectureId, 'finishing_audio', 'Finishing last audio...', 20);
      await this.drainChunkQueue();
      if (isCancelled()) return;
    }

    while (this.activeConsolidation) {
      await this.activeConsolidation;
      if (isCancelled()) return;
    }

    if (
      isCancelled() ||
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
    if (isCancelled()) {
      if (
        !this.disposed &&
        this.refinementLectureId === lectureId &&
        this.refinementPhase === 'finishing_audio'
      ) {
        this.setRefinementStatus(null, 'idle', '', 0);
      }
      return;
    }

    const prefs = this.resolvePreferencesForLecture(lectureId);
    if (prefs.finalReviewDepth !== 'off') {
      await this.runMasterReviewPass(lectureId, prefs, false, false);
      return;
    }

    this.maybeSchedulePendingRecoveryCleanups(lectureId);
    const pendingPostOp = this.recoveryPostOpChainByLecture.get(lectureId);
    if (pendingPostOp) {
      await pendingPostOp;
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
    snapshotContext?: {
      canonicalSourceBlocks?: readonly NoteBlock[];
      targetViewSignature?: string;
    },
  ): Promise<boolean> {
    if (this.disposed || this.consolidating || this.recordingLectureId === lectureId) return false;
    const lecture = this.store.getLectures().find((l) => l.id === lectureId);
    if (!lecture) return false;

    const initialProtectedIds = this.getProtectedBlockIds(lectureId);
    if (!hasMutableLectureBlocks(this.store.getBlocks(lectureId), initialProtectedIds)) {
      this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: true });
      if (emitToastResult) this.delegate.onToast?.(true, 'Notes are already clean.');
      this.setRefinementStatus(null, 'idle', '', 0);
      return false;
    }

    const cancelToken = this.consolidationCancelToken;
    const expectedScopeEpoch = this.userScopeEpoch;
    const lecToken = this.getLectureConsolidationToken(lectureId);
    const isCancelled = () =>
      this.disposed ||
      this.userScopeEpoch !== expectedScopeEpoch ||
      this.recordingLectureId === lectureId ||
      this.consolidationCancelToken !== cancelToken ||
      this.getLectureConsolidationToken(lectureId) !== lecToken ||
      !this.store.getLectures().some((l) => l.id === lectureId);

    const { promise: activePromise, resolve: resolveConsolidation } = createDeferredVoid();
    // Acquire the single-flight consolidation lock synchronously BEFORE any async IDB awaits
    // so concurrent polishLecture / switchLectureStyle calls observe busy immediately.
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
      const persistedSegments =
        typeof indexedDB === 'undefined'
          ? this.transcriptStore.getSegmentsSync(lectureId)
          : await this.transcriptStore.getSegments(lectureId).catch(() => []);
      if (isCancelled()) return false;
      const privacyBlocksForReview = this.collectPrivacyBlocks(
        lectureId,
        snapshotContext?.canonicalSourceBlocks,
      );
      const publicPersistedSegments = filterPublicTranscriptSegments(
        persistedSegments,
        privacyBlocksForReview,
        protectedBlockIds,
      );
      if (persistedSegments.length > 0 || protectedBlockIds.size > 0) {
        this.synthesis.hydrateTranscriptSegments(lectureId, publicPersistedSegments, {
          replace: protectedBlockIds.size > 0,
        });
        const meaningfulPublicSegs = publicPersistedSegments
          .map((seg) => ({
            startMs: seg.startMs,
            endMs: seg.endMs,
            verbatimHeard: seg.verbatimHeard.trim(),
          }))
          .filter((seg) => isMeaningfulTranscriptLine(seg.verbatimHeard));
        if (protectedBlockIds.size > 0) {
          this.hostedTranscriptsByLecture.set(lectureId, meaningfulPublicSegs.slice(-60));
        } else if (
          meaningfulPublicSegs.length > 0 &&
          (this.hostedTranscriptsByLecture.get(lectureId)?.length ?? 0) === 0
        ) {
          this.hostedTranscriptsByLecture.set(lectureId, meaningfulPublicSegs.slice(-60));
        }
      }

      const preReviewBlocks = this.store.getBlocks(lectureId).map((b) => ({ ...b }));
      const shouldForceCanonicalReplace =
        !snapshotContext?.canonicalSourceBlocks && this.canonicalDirtyLectures.has(lectureId);
      const canonicalInputBlocks = snapshotContext?.canonicalSourceBlocks
        ? snapshotContext.canonicalSourceBlocks.filter((b) => !protectedBlockIds.has(b.id))
        : this.filterPublicBlocks(lectureId, preReviewBlocks, protectedBlockIds);
      const snapPromise = this.snapshotStore
        .ensureCanonicalSnapshot(lectureId, canonicalInputBlocks, {
          activeStyle: prefs.summaryStyle,
          transcriptSegmentCount: publicPersistedSegments.length,
          noteLanguage: prefs.noteLanguage,
          forceReplace: shouldForceCanonicalReplace,
        })
        .then((rec) => {
          if (shouldForceCanonicalReplace && this.userScopeEpoch === expectedScopeEpoch) {
            this.canonicalDirtyLectures.delete(lectureId);
          }
          return rec;
        })
        .catch(() => null);

      const sourceCorpusBlocks =
        snapshotContext?.canonicalSourceBlocks ??
        this.snapshotStore.getRecordSync(lectureId)?.canonicalBlocks ??
        preReviewBlocks;
      const transcriptLines = this.getRecentTranscripts(lectureId);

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
          const latestProtected = this.getProtectedBlockIds(lectureId);
          const sourceCorpus = buildHostedSourceCorpus(
            transcriptLines,
            sourceCorpusBlocks,
            latestProtected,
          );
          updated = this.commitHostedPolishDeltasWithGate(
            lectureId,
            polishRes.deltas,
            latestProtected,
            prefs.summaryStyle,
            sourceCorpus,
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
      const snapRecord = await snapPromise;
      if (!isCancelled() && snapRecord) {
        const effectiveViewSig =
          snapshotContext?.targetViewSignature ??
          (prefs.summaryStyle === 'custom'
            ? computeCanonicalSourceSignature(snapRecord.canonicalBlocks, {
                transcriptSegmentCount: persistedSegments.length,
                noteLanguage: prefs.noteLanguage,
                customPrompt: prefs.customSummaryPrompt,
              })
            : snapRecord.sourceSignature);
        const postReviewBlocks = this.store.getBlocks(lectureId);
        const postReviewProtected = this.getProtectedBlockIds(lectureId, postReviewBlocks);
        await this.snapshotStore
          .saveStyleView(lectureId, {
            style: prefs.summaryStyle,
            sourceSignature: effectiveViewSig,
            blocks: this.filterPublicBlocks(lectureId, postReviewBlocks, postReviewProtected),
            userLockedPreservedCount: 0,
          })
          .catch(() => undefined);
        this.liveSwitchPendingByLecture.delete(lectureId);
        this.notifyStyleStateListeners();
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
    this.maybeSchedulePendingRecoveryCleanups();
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
    this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: true });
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
      if (segments.some(({ blob }) => blob.size > MAX_AUDIO_DECODE_BYTES)) {
        return {
          ok: false,
          message: LARGE_AUDIO_REBUILD_MESSAGE,
          errorCode: 'VALIDATION_ERROR',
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
        const messages = {
          unreadable: 'Could not read the saved audio. Try another copy or format.',
          too_short: 'Recorded audio is too short to rebuild notes.',
          no_speech: 'No clear speech detected in the saved recording.',
        };
        return {
          ok: false,
          message: messages[decoded.reason],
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
          preferences: this.resolvePreferencesForLecture(lectureId),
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
        const rebuiltSegments = this.synthesis.getTranscriptSegments(lectureId);
        if (rebuiltSegments.length > 0) {
          await this.transcriptStore
            .insertSegmentsSorted(lectureId, rebuiltSegments)
            .catch(() => undefined);
        }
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

      this.maybeAutoTitleLecture(lectureId, { allowBodyFallback: true });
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
          const enableVisualCues = this.isVisualCuesEnabledForLecture(chunk.lectureId);
          const hostedResult = await this.hosted.bridge.synthesizeAudioChunk({
            lectureId: chunk.lectureId,
            wavBytes: chunk.wavBytes,
            startMs: chunk.startMs,
            endMs: chunk.endMs,
            settings,
            preferences: this.resolvePreferencesForLecture(chunk.lectureId),
            courseGlossary: course?.glossaryHint ?? '',
            transcriptHint: this.buildHostedTranscriptHint(chunk.lectureId),
            existingBlocks: this.store.getBlocks(chunk.lectureId),
            protectedBlockIds,
            nextRevision: this.store.getRevision() + 1,
            ...(enableVisualCues ? { enableVisualCues: true } : {}),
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
            this.recordHostedTranscript(chunk.lectureId, cleanedTranscript, chunk.startMs, chunk.endMs);
            void this.transcriptStore
              .appendSegment(chunk.lectureId, {
                startMs: chunk.startMs,
                endMs: chunk.endMs,
                verbatimHeard: cleanedTranscript,
              })
              .catch(() => undefined);
            this.sseCaptionLockUntilMs = this.clock() + 3500;
            this.delegate.onLiveCaption(chunk.lectureId, cleanedTranscript, chunk.endMs);
          }

          const createdBlockIds: string[] = [];
          if (hostedResult.deltas.length > 0) {
            const applied = this.store.applyBlockDeltas(chunk.lectureId, hostedResult.deltas);
            if (applied.length > 0) {
              this.delegate.onBlockDeltas(chunk.lectureId, this.store.getRevision(), applied);
              this.maybeAutoTitleLecture(chunk.lectureId, { allowBodyFallback: false });
              for (const m of applied) {
                if (m.type === 'insert') createdBlockIds.push(m.block.id);
                else if (m.type === 'replace') createdBlockIds.push(m.replacement.id);
              }
            }
          }

          if (hostedResult.visualCues.length > 0) {
            this.smartCapture.onSpeechChunkCommitted({
              lectureId: chunk.lectureId,
              chunkStartMs: chunk.startMs,
              chunkEndMs: chunk.endMs,
              transcript: hostedResult.verbatimTranscript,
              visualCues: hostedResult.visualCues,
              createdBlockIds,
            });
          }

          this.recordCommittedChunkWindow(chunk.lectureId, chunk.startMs, chunk.endMs);
          this.finishProcessedChunk(chunk.lectureId, headRef, consumedCount);
          this.audioRecoveryScheduler.onLiveServiceHealthy(chunk.lectureId, configFingerprint);
          continue;
        }

        const enableVisualCues = this.isVisualCuesEnabledForLecture(chunk.lectureId);
        const result = await this.synthesis.processAudioChunk({
          lectureId: chunk.lectureId,
          glossaryHint: course?.glossaryHint ?? '',
          settings,
          preferences: this.resolvePreferencesForLecture(chunk.lectureId),
          getCurrentBlocks: () => this.store.getBlocks(chunk.lectureId),
          protectedBlockIds,
          wavBytes: chunk.wavBytes,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          ...(enableVisualCues ? { enableVisualCues: true } : {}),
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

        const persistText = result.rawVerbatim ?? result.displayTranscript;
        if (persistText && isMeaningfulTranscriptLine(persistText)) {
          void this.transcriptStore
            .appendSegment(chunk.lectureId, {
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              verbatimHeard: persistText.trim(),
            })
            .catch(() => undefined);
        }

        if (result.displayTranscript && isMeaningfulTranscriptLine(result.displayTranscript)) {
          this.sseCaptionLockUntilMs = this.clock() + 3500;
          this.delegate.onLiveCaption(chunk.lectureId, result.displayTranscript, chunk.endMs);
        }

        const tempIdToRealId = new Map<string, string>();
        let createdBlockIds: string[] = [];
        if (result.ops.length > 0) {
          const committed = this.commitSanitizedOpsWithCreatedIds(
            chunk.lectureId,
            result.ops,
            tempIdToRealId,
          );
          createdBlockIds = committed.createdBlockIds;
        }

        if (result.visualCues && result.visualCues.length > 0) {
          this.smartCapture.onSpeechChunkCommitted({
            lectureId: chunk.lectureId,
            chunkStartMs: chunk.startMs,
            chunkEndMs: chunk.endMs,
            transcript: result.displayTranscript ?? '',
            visualCues: result.visualCues,
            aliasToBlockId: result.aliasToBlockId,
            tempIdToRealId,
            createdBlockIds,
          });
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
        this.maybeSchedulePendingRecoveryCleanups();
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
    const transcriptSegments: PersistedTranscriptSegment[] = [];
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
        const currentChunkBlocks = this.store.getBlocks(lectureId);
        const chunkProtectedIds = this.getProtectedBlockIds(lectureId, currentChunkBlocks);
        const safeHintLines = filterPublicTranscriptSegments(
          transcriptSegments,
          currentChunkBlocks,
          chunkProtectedIds,
        )
          .slice(-3)
          .map((s) => s.verbatimHeard);
        const res = await hosted.bridge.synthesizeAudioChunk({
          lectureId,
          wavBytes: chunk.wavBytes,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          settings: this.store.getInternalSettings(),
          preferences: this.resolvePreferencesForLecture(lectureId),
          courseGlossary: glossaryHint,
          transcriptHint: safeHintLines.join(' ') || undefined,
          existingBlocks: currentChunkBlocks,
          protectedBlockIds: chunkProtectedIds,
          nextRevision: this.store.getRevision() + 1,
        });
        hosted.onFallbackModel('fast', res.fallbackModelUsed);
        if (res.verbatimTranscript && isMeaningfulTranscriptLine(res.verbatimTranscript)) {
          const cleaned = res.verbatimTranscript.trim();
          transcriptSegments.push({
            startMs: chunk.startMs,
            endMs: chunk.endMs,
            verbatimHeard: cleaned,
          });
          this.recordHostedTranscript(lectureId, cleaned, chunk.startMs, chunk.endMs);
          void this.transcriptStore
            .appendSegment(lectureId, {
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              verbatimHeard: cleaned,
            })
            .catch(() => undefined);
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
      const prefs = this.resolvePreferencesForLecture(lectureId);
      const rebuiltBlocks = this.store.getBlocks(lectureId);
      const rebuildProtectedIds = this.getProtectedBlockIds(lectureId, rebuiltBlocks);
      const publicTranscriptLines = filterPublicTranscriptSegments(
        transcriptSegments,
        rebuiltBlocks,
        rebuildProtectedIds,
      ).map((s) => s.verbatimHeard);
      await this.snapshotStore
        .ensureCanonicalSnapshot(
          lectureId,
          this.filterPublicBlocks(lectureId, rebuiltBlocks, rebuildProtectedIds),
          {
            activeStyle: prefs.summaryStyle,
            transcriptSegmentCount: publicTranscriptLines.length,
            noteLanguage: prefs.noteLanguage,
            forceReplace: true,
          },
        )
        .catch(() => undefined);
      this.canonicalDirtyLectures.delete(lectureId);
      if (prefs.finalReviewDepth !== 'off' && hasMutableLectureBlocks(rebuiltBlocks, rebuildProtectedIds)) {
        try {
          const rebuildRes = await hosted.bridge.rebuildLecture({
            lectureId,
            settings: this.store.getInternalSettings(),
            preferences: prefs,
            courseGlossary: glossaryHint,
            fullTranscript: publicTranscriptLines.join('\n') || undefined,
            existingBlocks: rebuiltBlocks,
            protectedBlockIds: rebuildProtectedIds,
            nextRevision: this.store.getRevision() + 1,
          });
          hosted.onFallbackModel('deep', rebuildRes.fallbackModelUsed);
          if (!isCancelled()) {
            const latestProtected = this.getProtectedBlockIds(lectureId);
            const latestSafeTranscripts = filterPublicTranscriptSegments(
              transcriptSegments,
              rebuiltBlocks,
              latestProtected,
            ).map((s) => s.verbatimHeard);
            const sourceCorpus = buildHostedSourceCorpus(
              latestSafeTranscripts,
              rebuiltBlocks,
              latestProtected,
            );
            this.commitHostedPolishDeltasWithGate(
              lectureId,
              rebuildRes.deltas,
              latestProtected,
              prefs.summaryStyle,
              sourceCorpus,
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
    const lecturePrefs = this.resolvePreferencesForLecture(lectureId);
    const hosted = this.isHostedModeActive() ? this.hosted : undefined;
    let ownedPromise: Promise<void> | null = null;
    await runIdleConsolidationTask({
      lectureId,
      minDrafts,
      excludeTrailingCount,
      settings,
      preferences: lecturePrefs,
      glossaryHint,
      getBlocks: () => this.store.getBlocks(lectureId),
      commitOps: (ops: SanitizedPcOp[]) => {
        if (!isCancelled()) {
          this.commitSanitizedOps(lectureId, ops);
        }
      },
      isCancelled,
      consolidateWindow: hosted
        ? async ({
            onlyDrafts,
            minCandidates,
            excludeTrailingCount: windowExcludeTrailingCount,
            getCurrentBlocks,
            isCancelled: cancelled,
          }) => {
            const initialBlocks = getCurrentBlocks();
            const initialProtected = this.getProtectedBlockIds(lectureId, initialBlocks);
            if (!hasMutableLectureBlocks(initialBlocks, initialProtected)) return;

            const windows = selectHostedIdleConsolidationWindows(initialBlocks, {
              onlyDrafts,
              minCandidates,
              excludeTrailingCount: windowExcludeTrailingCount,
              protectedBlockIds: initialProtected,
            });
            if (windows.length === 0) return;

            for (const draftSlice of windows) {
              if (cancelled()) break;
              const preFlightBlocks = getCurrentBlocks();
              const preFlightProtected = this.getProtectedBlockIds(lectureId, preFlightBlocks);
              const snapshot = buildHostedIdleWindowSnapshot(preFlightBlocks, draftSlice, {
                onlyDrafts,
                excludeTrailingCount: windowExcludeTrailingCount,
                protectedBlockIds: preFlightProtected,
              });
              if (!snapshot) continue;

              const recentTranscripts = this.getRecentTranscripts(lectureId);
              const polishRes = await hosted.bridge.polishLecture({
                lectureId,
                settings,
                preferences: lecturePrefs,
                courseGlossary: glossaryHint,
                fullTranscript:
                  recentTranscripts.length > 0 ? recentTranscripts.join('\n') : undefined,
                existingBlocks: snapshot.scopedExistingBlocks,
                protectedBlockIds: preFlightProtected,
                nextRevision: this.store.getRevision() + 1,
              });
              hosted.onFallbackModel('deep', polishRes.fallbackModelUsed);
              if (cancelled()) break;

              const postFlightBlocks = getCurrentBlocks();
              const postFlightProtected = this.getProtectedBlockIds(lectureId, postFlightBlocks);
              const safeDeltas = filterHostedCasSafeDeltas(
                polishRes.deltas,
                snapshot,
                postFlightBlocks,
                postFlightProtected,
              );
              if (safeDeltas.length > 0) {
                const sourceCorpus = buildHostedSourceCorpus(
                  recentTranscripts,
                  postFlightBlocks,
                  postFlightProtected,
                );
                this.commitHostedPolishDeltasWithGate(
                  lectureId,
                  safeDeltas,
                  postFlightProtected,
                  lecturePrefs.summaryStyle,
                  sourceCorpus,
                  new Set(snapshot.mutableRevisions.keys()),
                );
              }
              if (
                !cancelled() &&
                polishRes.suggestedQuestions &&
                polishRes.suggestedQuestions.length > 0
              ) {
                setAskSuggestions(lectureId, polishRes.suggestedQuestions);
              }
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

  private async saveImportedAudioForLecture(
    lectureId: string,
    audio: Blob,
    durationMs: number,
    filename: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      await savePcAudioBlob(lectureId, audio);
      if (signal.aborted || this.disposed) {
        this.store.deleteLecture(lectureId);
        await deleteLectureAudio(lectureId).catch(() => undefined);
        return false;
      }
      const savedLecture = this.store.updateLecture(lectureId, {
        status: 'COMPLETED',
        endedAt: this.clock(),
        durationMs,
        audioPath: filename,
      });
      if (!savedLecture) {
        await deleteLectureAudio(lectureId).catch(() => undefined);
        return false;
      }
      this.delegate.onAudioUpdated?.(lectureId);
      return true;
    } catch {
      this.store.deleteLecture(lectureId);
      await deleteLectureAudio(lectureId).catch(() => undefined);
      return false;
    }
  }
}
