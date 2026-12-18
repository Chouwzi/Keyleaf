import {
  isActionableRecoveryState,
  type AudioRecoveryBatchProgress,
  type AudioRecoveryFailureCategory,
  type AudioRecoveryResolvedEvent,
  type AudioRecoveryResolvedInterceptor,
  type AudioRecoverySnapshot,
  type AudioRecoveryView,
} from '../../shared/audioRecoveryTypes';
import {
  FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
  FractionalIndex,
} from '../../shared/fractionalIndex';
import { normalizeOpContentToAtomicBlocks } from '../../shared/markdownBlockNormalizer';
import type { NoteCapturePreferences } from '../../shared/noteFormatting';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type {
  AppSettings,
  BlockDelta,
  BlockType,
  CalloutKind,
  CaptureState,
  NoteBlock,
} from '../types';
import {
  AUDIO_RECOVERY_BACKUP_TTL_MS,
  AUDIO_RECOVERY_EPHEMERAL_TTL_MS,
  buildRecoveryRecordKey,
  toAudioRecoveryView,
  type AudioRecoveryRecord,
  type AudioRecoveryStore,
} from './audioRecoveryStore';
import { sliceLectureAudioWindowToWav } from './audioSegmentSlicer';
import {
  formatScreenCaptureStub,
  isScreenCaptureBlock,
} from '../../shared/screenCapturePayload';
import {
  extractBlockSignature,
  isDuplicateHeadingTitle,
  isMutableUnprotectedBlock,
  leadTermsConflict,
  resolveLiveCandidateDedup,
  resolveSingletonH1Action,
  setContainment,
  type LiveCandidateBlock,
} from './liveDedupEngine';
import { PcAiError, type PcAiClientLike } from './pcAiClient';
import {
  buildLiveSystemPrompt,
  hasExpectedAiPatchKeys,
  parseAiPatchJson,
} from './pcAiPipeline';
import { hasAudibleSpeechInWav } from './pcAudioDsp';
import {
  buildAiConfigFingerprint,
  classifyPipelineError,
  type AiServiceFingerprintContext,
  type ClassifiedPipelineError,
} from './pipelineRetry';
import type { LectureAudioSegment } from './sessionAudioStore';

export const RECOVERY_MAX_AUTO_ATTEMPTS = 5;
export const RECOVERY_BACKOFF_CEILINGS_MS: readonly number[] = [
  8_000,
  20_000,
  45_000,
  90_000,
  180_000,
];
export const RECOVERY_LIVE_POST_429_FLOOR_MS = 12_000;
export const RECOVERY_LIVE_HEALTHY_SETTLE_MS = 1_500;
export const RECOVERY_CONFIG_SETTLE_MS = 400;
export const RECOVERY_IDLE_NORMAL_PACING_MS = 1_500;
export const RECOVERY_IDLE_POST_429_PACING_MS = 3_500;
export const RECOVERY_STOP_DRAIN_CAP_MS = 12_000;
export const RECOVERY_ONLINE_JITTER_MIN_MS = 750;
export const RECOVERY_ONLINE_JITTER_SPAN_MS = 750;
export const RECOVERY_SORT_KEY_TARGET_MAX_LENGTH = 48;

const MAX_OUTLINE_HEADINGS = 16;
const PRECEDING_WINDOW_SIZE = 4;
const FOLLOWING_WINDOW_SIZE = 3;
const VALID_BACKFILL_BLOCK_TYPES: ReadonlySet<BlockType> = new Set([
  'h1',
  'h2',
  'h3',
  'paragraph',
  'bullet',
  'numbered',
  'callout',
  'code',
  'math',
  'divider',
]);

export interface BackfillCandidateBlock {
  readonly type: BlockType;
  readonly contentMd: string;
  readonly codeLang: string | null;
  readonly calloutKind: CalloutKind | null;
  readonly audioStartMs: number;
  readonly audioEndMs: number;
  readonly status: 'draft' | 'stable';
}

export interface BackfillNeighborUpdate {
  readonly targetBlockId: string;
  readonly type: BlockType;
  readonly contentMd: string;
  readonly codeLang: string | null;
  readonly calloutKind: CalloutKind | null;
  readonly audioStartMs: number;
  readonly audioEndMs: number;
}

export interface NormalizedBackfillResult {
  readonly candidates: BackfillCandidateBlock[];
  readonly neighborUpdates: BackfillNeighborUpdate[];
  readonly droppedDuplicateCount: number;
}

interface RawBackfillCandidateInput {
  readonly type: BlockType;
  readonly contentMd: string;
  readonly codeLang: string | null;
  readonly calloutKind: CalloutKind | null;
  readonly audioStartMs?: number;
  readonly audioEndMs?: number;
  readonly status?: 'draft' | 'stable';
}

interface RawBackfillAiUpdate {
  readonly targetBlockId: string;
  readonly type: BlockType;
  readonly contentMd: string;
  readonly codeLang: string | null;
  readonly calloutKind: CalloutKind | null;
  readonly audioEndMs?: number;
  readonly overflowBlocks: RawBackfillCandidateInput[];
}

export interface BackfillNeighbors {
  readonly bookmark: NoteBlock | null;
  readonly bookmarkIndex: number;
  readonly outlineHeadings: readonly NoteBlock[];
  readonly precedingOutlineHeadings: readonly NoteBlock[];
  readonly followingOutlineHeadings: readonly NoteBlock[];
  readonly precedingBlocks: readonly NoteBlock[];
  readonly followingBlocks: readonly NoteBlock[];
  readonly mutablePrecedingIds: ReadonlySet<string>;
}

export interface BackfillDedupContext {
  readonly sameSectionPreceding: readonly NoteBlock[];
  readonly sameSectionFollowing: readonly NoteBlock[];
  readonly mutablePrecedingIds: ReadonlySet<string>;
  readonly adjacentFollowingHeading: NoteBlock | null;
}

export interface PositionalSpliceResult {
  readonly aborted: boolean;
  readonly deltas: BlockDelta[];
  readonly insertedBlocks: NoteBlock[];
  readonly rebalanced: boolean;
}

export interface AudioRecoverySchedulerHost {
  getActiveLectureId(): string | null;
  getCaptureState(): CaptureState;
  isLivePipelineBusy(): boolean;
  hasLecture(lectureId: string): boolean;
  getLectureGlossary(lectureId: string): string;
  getBlocks(lectureId: string): readonly NoteBlock[];
  /** Optional chronological canonical blocks for compressed-style views where raw bookmarks live off-canvas. */
  getCanonicalBlocks?(lectureId: string): readonly NoteBlock[] | null;
  getProtectedBlockIds(lectureId: string): ReadonlySet<string>;
  getInternalSettings(): AppSettings;
  getCapturePreferences(): NoteCapturePreferences & { noiseSuppression?: boolean };
  getNextRevision(): number;
  isHostedModeActive(): boolean;
  getServiceFingerprintContext(): AiServiceFingerprintContext | undefined;
  getHostedBridge(): HostedSynthesisBridge | null;
  onHostedFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  classifyError(err: unknown): ClassifiedPipelineError;
  getLiveAudioSegments?(
    lectureId: string,
  ): Promise<LectureAudioSegment[] | null> | LectureAudioSegment[] | null;
  shouldKeepLocalAudio(): boolean;
  hasFallbackMasterAudio?(lectureId: string): boolean;
  commitBlockDeltas(lectureId: string, deltas: readonly BlockDelta[]): BlockDelta[];
  deleteBookmarkBlock(lectureId: string, blockId: string): boolean;
  onManualSilenceNotice?(lectureId: string, startMs: number): void;
  onRefinementPhase?(
    lectureId: string | null,
    phase: 'idle' | 'finishing_audio',
    label: string,
    progress: number,
  ): void;
}

export type CrossTabLockAcquirer = <T>(
  lockName: string,
  task: () => Promise<T>,
) => Promise<{ acquired: true; value: T } | { acquired: false }>;

export interface AudioRecoverySchedulerOptions {
  store: AudioRecoveryStore;
  aiClient: PcAiClientLike;
  host: AudioRecoverySchedulerHost;
  clock?: () => number;
  rng?: () => number;
  isOnline?: () => boolean;
  acquireLock?: CrossTabLockAcquirer;
  sliceFallbackAudio?: typeof sliceLectureAudioWindowToWav;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  sleep?: (ms: number) => Promise<void>;
}

function formatMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Linear-time O(n) stripper for closed `[...]` and `(...)` stage/sound annotations
 * (avoids super-linear regex backtracking on malformed brackets).
 */
function stripBracketedAnnotations(input: string): string {
  let out = '';
  let i = 0;
  let noCloseSquare = false;
  let noCloseParen = false;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '[' && !noCloseSquare) {
      const end = input.indexOf(']', i + 1);
      if (end !== -1) {
        out += ' ';
        i = end + 1;
        continue;
      }
      noCloseSquare = true;
    } else if (ch === '(' && !noCloseParen) {
      const end = input.indexOf(')', i + 1);
      if (end !== -1) {
        out += ' ';
        i = end + 1;
        continue;
      }
      noCloseParen = true;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => {
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? null : value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve(null);
        } else {
          reject(err);
        }
      },
    );
  });
}

export function classifyRecoveryFailureCategory(
  classified: ClassifiedPipelineError,
): AudioRecoveryFailureCategory {
  switch (classified.kind) {
    case 'rate_limited':
      return 'rate_limited';
    case 'server_overloaded':
    case 'empty_response':
      return 'service_overloaded';
    case 'auth':
    case 'not_found':
    case 'config':
      return 'auth_config';
    case 'quota_exhausted':
      return 'quota_exhausted';
    case 'bad_request':
    case 'empty_clip':
      return 'bad_request';
    case 'timeout':
    case 'network':
      return 'network';
  }
}

export function isConfigFailureCategory(category: AudioRecoveryFailureCategory): boolean {
  return category === 'auth_config' || category === 'quota_exhausted';
}

export function isTransientFailureCategory(category: AudioRecoveryFailureCategory): boolean {
  return (
    category === 'network' ||
    category === 'rate_limited' ||
    category === 'service_overloaded'
  );
}

function secureUnitRandom(): number {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0]! / 0x1_0000_0000;
  }
  return 0.5;
}

/**
 * Full-jitter exponential backoff (Rounds 1..5 -> 8s, 20s, 45s, 90s, 180s),
 * honoring explicit HTTP `Retry-After` headers up to 180s.
 */
export function computeRecoveryBackoffMs(
  autoAttempt: number,
  retryAfterMs: number | null,
  rng: () => number = secureUnitRandom,
): number {
  const idx = Math.max(0, Math.min(RECOVERY_BACKOFF_CEILINGS_MS.length - 1, autoAttempt - 1));
  const ceilingMs = RECOVERY_BACKOFF_CEILINGS_MS[idx]!;
  const safeRng = Math.min(1, Math.max(0, rng()));
  const jitteredMs = Math.max(1_000, Math.round(ceilingMs * (0.5 + 0.5 * safeRng)));
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(jitteredMs, Math.min(Math.ceil(retryAfterMs), 180_000));
  }
  return jitteredMs;
}

/**
 * Allocates `count` strictly ascending Base-62 fractional keys strictly inside the open
 * interval `(leftKey, rightKey)` using recursive midpoint bisection so key lengths grow
 * by O(log2 count) instead of O(count). Returns `null` if any bisection exceeds
 * `maxKeyLength` or fails strict monotonicity — NEVER silently reuses `leftKey`!
 */
export function allocateBisectedSortKeys(
  leftKey: string | null,
  rightKey: string | null,
  count: number,
  maxKeyLength: number = RECOVERY_SORT_KEY_TARGET_MAX_LENGTH,
): string[] | null {
  if (count <= 0) return [];
  if (leftKey !== null && rightKey !== null && leftKey >= rightKey) {
    return null;
  }

  const out = new Array<string>(count);

  const fill = (
    lo: string | null,
    hi: string | null,
    startIdx: number,
    endIdx: number,
  ): boolean => {
    if (startIdx >= endIdx) return true;
    const midIdx = Math.floor((startIdx + endIdx) / 2);
    const midKey = FractionalIndex.between(lo, hi, maxKeyLength);
    if (!midKey || !FractionalIndex.isValidKey(midKey) || midKey.length > maxKeyLength) {
      return false;
    }
    if (lo !== null && midKey <= lo) return false;
    if (hi !== null && midKey >= hi) return false;
    out[midIdx] = midKey;
    return (
      fill(lo, midKey, startIdx, midIdx) &&
      fill(midKey, hi, midIdx + 1, endIdx)
    );
  };

  if (!fill(leftKey, rightKey, 0, count)) {
    return null;
  }

  // Final defensive strict-order verification
  for (let i = 0; i < count; i += 1) {
    const key = out[i];
    if (!key || !FractionalIndex.isValidKey(key) || key.length > maxKeyLength) {
      return null;
    }
    if (leftKey !== null && key <= leftKey) return null;
    if (rightKey !== null && key >= rightKey) return null;
    if (i > 0 && out[i - 1]! >= key) return null;
  }
  return out;
}

function makeBlockId(nowMs: number, index: number): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `blk_${nowMs}_r${index}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
  }
  const suffix = Math.floor(secureUnitRandom() * 0x1_0000_0000)
    .toString(36)
    .padStart(5, '0')
    .slice(0, 5);
  return `blk_${nowMs}_r${index}_${suffix}`;
}

/**
 * Builds an atomic positional splice (`replace` + chained `insert`s, or `insert`-only
 * after a `user_locked` bookmark) with collision-free recursive bisection `sortKey`s
 * targeting <= 48 chars, falling back to a bounded local key rebalance when an interval
 * is exhausted (never silently reusing `afterKey`).
 */
function isRebalanceFencedBlock(
  block: NoteBlock,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  return block.status === 'user_locked' || protectedBlockIds?.has(block.id) === true;
}

export function buildPositionalSpliceDeltas(params: {
  allBlocks: readonly NoteBlock[];
  bookmarkBlockId: string;
  candidates: readonly BackfillCandidateBlock[];
  lectureId: string;
  nextRevision: number;
  nowMs: number;
  maxKeyLength?: number;
  protectedBlockIds?: ReadonlySet<string>;
}): PositionalSpliceResult {
  const {
    allBlocks,
    bookmarkBlockId,
    candidates,
    lectureId,
    nextRevision,
    nowMs,
    maxKeyLength = RECOVERY_SORT_KEY_TARGET_MAX_LENGTH,
    protectedBlockIds,
  } = params;

  const bmIdx = allBlocks.findIndex((b) => b.id === bookmarkBlockId);
  if (bmIdx < 0 || protectedBlockIds?.has(bookmarkBlockId)) {
    return { aborted: true, deltas: [], insertedBlocks: [], rebalanced: false };
  }

  const bookmark = allBlocks[bmIdx]!;
  if (candidates.length === 0) {
    return { aborted: false, deltas: [], insertedBlocks: [], rebalanced: false };
  }

  const preserveLockedBookmark = bookmark.status === 'user_locked';
  const rightNeighbor = allBlocks[bmIdx + 1] ?? null;
  const rightKey = rightNeighbor?.sortKey ?? null;
  const extraCount = preserveLockedBookmark ? candidates.length : candidates.length - 1;

  // Attempt 1: recursive midpoint bisection inside (bookmark.sortKey, rightKey) <= 48 chars
  const bookmarkKeyValid =
    FractionalIndex.isValidKey(bookmark.sortKey) &&
    bookmark.sortKey.length <= maxKeyLength &&
    (rightKey === null || bookmark.sortKey < rightKey);

  let allocatedKeys: string[] | null = null;
  if (bookmarkKeyValid) {
    if (preserveLockedBookmark) {
      allocatedKeys = allocateBisectedSortKeys(bookmark.sortKey, rightKey, extraCount, maxKeyLength);
    } else if (extraCount === 0) {
      allocatedKeys = [bookmark.sortKey];
    } else {
      const tail = allocateBisectedSortKeys(bookmark.sortKey, rightKey, extraCount, maxKeyLength);
      if (tail) {
        allocatedKeys = [bookmark.sortKey, ...tail];
      }
    }
  }

  if (allocatedKeys && allocatedKeys.length === candidates.length) {
    return materializeSpliceResult({
      bookmark,
      preserveLockedBookmark,
      candidates,
      allocatedKeys,
      rebalanceUpdates: [],
      lectureId,
      nextRevision,
      nowMs,
      rebalanced: false,
    });
  }

  // Attempt 2: bounded local key rebalance across mutable unprotected neighbors around bmIdx
  const rebalancePlan = computeBoundedLocalRebalance({
    allBlocks,
    bmIdx,
    preserveLockedBookmark,
    candidateCount: candidates.length,
    maxKeyLength,
    nextRevision,
    nowMs,
    protectedBlockIds,
  });

  if (rebalancePlan) {
    return materializeSpliceResult({
      bookmark,
      preserveLockedBookmark,
      candidates,
      allocatedKeys: rebalancePlan.candidateKeys,
      rebalanceUpdates: rebalancePlan.rebalanceUpdates,
      lectureId,
      nextRevision,
      nowMs,
      rebalanced: true,
    });
  }

  // Attempt 3: relax key ceiling to FRACTIONAL_INDEX_SOFT_MAX_LENGTH (128) if locked/private neighbors box us in
  let wideKeys: string[] | null = null;
  if (preserveLockedBookmark) {
    wideKeys = allocateBisectedSortKeys(bookmark.sortKey, rightKey, extraCount, FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
  } else if (extraCount === 0) {
    wideKeys = [bookmark.sortKey];
  } else {
    const tail = allocateBisectedSortKeys(
      bookmark.sortKey,
      rightKey,
      extraCount,
      FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
    );
    wideKeys = tail ? [bookmark.sortKey, ...tail] : null;
  }

  if (wideKeys && wideKeys.length === candidates.length) {
    return materializeSpliceResult({
      bookmark,
      preserveLockedBookmark,
      candidates,
      allocatedKeys: wideKeys,
      rebalanceUpdates: [],
      lectureId,
      nextRevision,
      nowMs,
      rebalanced: false,
    });
  }

  // Last-resort fence-bounded rebalance strictly inside the mutable unprotected span around bmIdx
  // (never mutates user_locked or Private blocks and never assigns keys across fences).
  let segStart = preserveLockedBookmark ? bmIdx + 1 : bmIdx;
  while (
    !preserveLockedBookmark &&
    segStart > 0 &&
    !isRebalanceFencedBlock(allBlocks[segStart - 1]!, protectedBlockIds)
  ) {
    segStart -= 1;
  }
  let segEnd = bmIdx + 1;
  while (
    segEnd < allBlocks.length &&
    !isRebalanceFencedBlock(allBlocks[segEnd]!, protectedBlockIds)
  ) {
    segEnd += 1;
  }
  const leftFence = segStart > 0 ? allBlocks[segStart - 1]!.sortKey : null;
  const rightFence = segEnd < allBlocks.length ? allBlocks[segEnd]!.sortKey : null;
  const beforeCount = preserveLockedBookmark ? 0 : bmIdx - segStart;
  const afterCount = segEnd - (bmIdx + 1);
  const totalNeeded = beforeCount + candidates.length + afterCount;
  const spanKeys =
    leftFence === null && rightFence === null
      ? FractionalIndex.generateEvenKeys(totalNeeded)
      : allocateBisectedSortKeys(leftFence, rightFence, totalNeeded, FRACTIONAL_INDEX_SOFT_MAX_LENGTH) ??
        FractionalIndex.generateEvenKeys(totalNeeded);
  const candidateKeys = spanKeys.slice(beforeCount, beforeCount + candidates.length);
  const rebalanceUpdates: BlockDelta[] = [];
  for (let i = 0; i < beforeCount; i += 1) {
    const targetBlock = allBlocks[segStart + i]!;
    const nextKey = spanKeys[i]!;
    if (nextKey !== targetBlock.sortKey) {
      rebalanceUpdates.push({
        type: 'update',
        block: {
          ...targetBlock,
          sortKey: nextKey,
          revision: nextRevision,
          updatedAt: nowMs,
        },
      });
    }
  }
  for (let i = 0; i < afterCount; i += 1) {
    const targetBlock = allBlocks[bmIdx + 1 + i]!;
    const nextKey = spanKeys[beforeCount + candidates.length + i]!;
    if (nextKey !== targetBlock.sortKey) {
      rebalanceUpdates.push({
        type: 'update',
        block: {
          ...targetBlock,
          sortKey: nextKey,
          revision: nextRevision,
          updatedAt: nowMs,
        },
      });
    }
  }

  return materializeSpliceResult({
    bookmark,
    preserveLockedBookmark,
    candidates,
    allocatedKeys: candidateKeys,
    rebalanceUpdates,
    lectureId,
    nextRevision,
    nowMs,
    rebalanced: true,
  });
}

function computeBoundedLocalRebalance(params: {
  allBlocks: readonly NoteBlock[];
  bmIdx: number;
  preserveLockedBookmark: boolean;
  candidateCount: number;
  maxKeyLength: number;
  nextRevision: number;
  nowMs: number;
  protectedBlockIds?: ReadonlySet<string>;
}): { candidateKeys: string[]; rebalanceUpdates: BlockDelta[] } | null {
  const {
    allBlocks,
    bmIdx,
    preserveLockedBookmark,
    candidateCount,
    maxKeyLength,
    nextRevision,
    nowMs,
    protectedBlockIds,
  } = params;

  // Expand a small mutable window around bmIdx (never mutating user_locked or Private blocks)
  let winStart = preserveLockedBookmark ? bmIdx + 1 : bmIdx;
  let winEnd = Math.min(allBlocks.length, bmIdx + 2);

  for (let expand = 0; expand < 12; expand += 1) {
    // Never include a user_locked or Private neighbor inside the rebalanced mutable span
    let hasFencedInWindow = false;
    for (let i = winStart; i < winEnd; i += 1) {
      if (i !== bmIdx && isRebalanceFencedBlock(allBlocks[i]!, protectedBlockIds)) {
        hasFencedInWindow = true;
        break;
      }
    }
    if (!hasFencedInWindow) {
      const leftOuter = winStart > 0 ? allBlocks[winStart - 1]!.sortKey : null;
      const rightOuter = winEnd < allBlocks.length ? allBlocks[winEnd]!.sortKey : null;
      const beforeCount = preserveLockedBookmark ? 0 : bmIdx - winStart;
      const afterCount = winEnd - (bmIdx + 1);
      const totalNeeded = beforeCount + candidateCount + afterCount;

      const freshKeys =
        leftOuter === null && rightOuter === null
          ? FractionalIndex.generateEvenKeys(totalNeeded)
          : allocateBisectedSortKeys(leftOuter, rightOuter, totalNeeded, maxKeyLength);

      if (freshKeys && freshKeys.length === totalNeeded) {
        const rebalanceUpdates: BlockDelta[] = [];
        for (let i = 0; i < beforeCount; i += 1) {
          const blk = allBlocks[winStart + i]!;
          const nextKey = freshKeys[i]!;
          if (blk.sortKey !== nextKey) {
            rebalanceUpdates.push({
              type: 'update',
              block: { ...blk, sortKey: nextKey, revision: nextRevision, updatedAt: nowMs },
            });
          }
        }
        const candidateKeys = freshKeys.slice(beforeCount, beforeCount + candidateCount);
        for (let i = 0; i < afterCount; i += 1) {
          const blk = allBlocks[bmIdx + 1 + i]!;
          const nextKey = freshKeys[beforeCount + candidateCount + i]!;
          if (blk.sortKey !== nextKey) {
            rebalanceUpdates.push({
              type: 'update',
              block: { ...blk, sortKey: nextKey, revision: nextRevision, updatedAt: nowMs },
            });
          }
        }
        return { candidateKeys, rebalanceUpdates };
      }
    }

    const canExpandLeft =
      !preserveLockedBookmark &&
      winStart > 0 &&
      !isRebalanceFencedBlock(allBlocks[winStart - 1]!, protectedBlockIds);
    const canExpandRight =
      winEnd < allBlocks.length &&
      !isRebalanceFencedBlock(allBlocks[winEnd]!, protectedBlockIds);
    if (!canExpandLeft && !canExpandRight) break;
    if (canExpandLeft) winStart -= 1;
    if (canExpandRight) winEnd += 1;
  }
  return null;
}

function materializeSpliceResult(params: {
  bookmark: NoteBlock;
  preserveLockedBookmark: boolean;
  candidates: readonly BackfillCandidateBlock[];
  allocatedKeys: readonly string[];
  rebalanceUpdates: readonly BlockDelta[];
  lectureId: string;
  nextRevision: number;
  nowMs: number;
  rebalanced: boolean;
}): PositionalSpliceResult {
  const {
    bookmark,
    preserveLockedBookmark,
    candidates,
    allocatedKeys,
    rebalanceUpdates,
    lectureId,
    nextRevision,
    nowMs,
    rebalanced,
  } = params;

  const insertedBlocks: NoteBlock[] = candidates.map((cand, i) => ({
    id: makeBlockId(nowMs, i),
    lectureId,
    sortKey: allocatedKeys[i]!,
    type: cand.type,
    contentMd: cand.contentMd,
    codeLang: cand.codeLang,
    calloutKind: cand.calloutKind,
    audioStartMs: cand.audioStartMs,
    audioEndMs: cand.audioEndMs,
    status: cand.status,
    supersededBy: null,
    revision: nextRevision,
    updatedAt: nowMs,
  }));

  const deltas: BlockDelta[] = [...rebalanceUpdates];
  if (preserveLockedBookmark) {
    let afterId = bookmark.id;
    for (const block of insertedBlocks) {
      deltas.push({ type: 'insert', afterBlockId: afterId, block });
      afterId = block.id;
    }
  } else {
    const first = insertedBlocks[0]!;
    deltas.push({
      type: 'replace',
      retractedBlockId: bookmark.id,
      reason: 'audio_recovery',
      replacement: first,
    });
    let afterId = first.id;
    for (let i = 1; i < insertedBlocks.length; i += 1) {
      const next = insertedBlocks[i]!;
      deltas.push({ type: 'insert', afterBlockId: afterId, block: next });
      afterId = next.id;
    }
  }

  return { aborted: false, deltas, insertedBlocks, rebalanced };
}

const MAX_SAME_SECTION_PRECEDING = 10;
const MAX_SAME_SECTION_FOLLOWING = 4;
const MAX_MUTABLE_PRECEDING_TARGETS = 4;

function isBackfillMutableTargetType(type: BlockType): boolean {
  return type === 'paragraph' || type === 'bullet' || type === 'numbered' || type === 'callout';
}

function isStringSubset(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  for (const item of sub) {
    if (!sup.has(item)) return false;
  }
  return true;
}

function areStringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && isStringSubset(a, b);
}

/**
 * Collects strictly same-section neighbors around `bookmarkIndex` (stopping at `h1`/`h2`
 * BEFORE filtering `protectedBlockIds` so Private headings still act as section boundaries),
 * keeping mutable status ONLY on the nearest `<= 4` unprotected body/callout blocks before the gap.
 */
export function collectBackfillDedupContext(
  allLectureBlocks: readonly NoteBlock[],
  bookmarkIndex: number,
  protectedBlockIds?: ReadonlySet<string>,
): BackfillDedupContext {
  if (bookmarkIndex < 0 || bookmarkIndex >= allLectureBlocks.length) {
    return {
      sameSectionPreceding: [],
      sameSectionFollowing: [],
      mutablePrecedingIds: new Set<string>(),
      adjacentFollowingHeading: null,
    };
  }

  const sameSectionPreceding: NoteBlock[] = [];
  for (
    let i = bookmarkIndex - 1;
    i >= 0 && sameSectionPreceding.length < MAX_SAME_SECTION_PRECEDING;
    i -= 1
  ) {
    const b = allLectureBlocks[i]!;
    if (b.status === 'retracted' || b.type === 'audio_bookmark') continue;
    // P4: check h1/h2 section fence BEFORE protectedBlockIds skip
    if (b.type === 'h1' || b.type === 'h2') break;
    if (protectedBlockIds?.has(b.id)) continue;
    sameSectionPreceding.unshift(b);
  }

  const sameSectionFollowing: NoteBlock[] = [];
  let adjacentFollowingHeading: NoteBlock | null = null;
  let seenFirstVisibleAfter = false;
  for (
    let i = bookmarkIndex + 1;
    i < allLectureBlocks.length && sameSectionFollowing.length < MAX_SAME_SECTION_FOLLOWING;
    i += 1
  ) {
    const b = allLectureBlocks[i]!;
    if (b.status === 'retracted' || b.type === 'audio_bookmark') continue;
    if (!seenFirstVisibleAfter && !protectedBlockIds?.has(b.id)) {
      seenFirstVisibleAfter = true;
      if (b.type === 'h2' || b.type === 'h3') {
        adjacentFollowingHeading = b;
      }
    }
    // P4: check h1/h2 section fence BEFORE protectedBlockIds skip
    if (b.type === 'h1' || b.type === 'h2') break;
    if (protectedBlockIds?.has(b.id)) continue;
    sameSectionFollowing.push(b);
  }

  const mutablePrecedingIds = new Set<string>();
  for (
    let i = sameSectionPreceding.length - 1;
    i >= 0 && mutablePrecedingIds.size < MAX_MUTABLE_PRECEDING_TARGETS;
    i -= 1
  ) {
    const b = sameSectionPreceding[i]!;
    if (
      isMutableUnprotectedBlock(b, protectedBlockIds) &&
      isBackfillMutableTargetType(b.type) &&
      !isScreenCaptureBlock(b)
    ) {
      mutablePrecedingIds.add(b.id);
    }
  }

  return {
    sameSectionPreceding,
    sameSectionFollowing,
    mutablePrecedingIds,
    adjacentFollowingHeading,
  };
}

export function selectBackfillNeighbors(
  allBlocks: readonly NoteBlock[],
  bookmarkBlockId: string,
  protectedBlockIds?: ReadonlySet<string>,
): BackfillNeighbors {
  const bookmarkIndex = allBlocks.findIndex((b) => b.id === bookmarkBlockId);
  if (bookmarkIndex < 0) {
    return {
      bookmark: null,
      bookmarkIndex: -1,
      outlineHeadings: [],
      precedingOutlineHeadings: [],
      followingOutlineHeadings: [],
      precedingBlocks: [],
      followingBlocks: [],
      mutablePrecedingIds: new Set<string>(),
    };
  }

  const bookmark = allBlocks[bookmarkIndex]!;
  const isVisibleContext = (b: NoteBlock): boolean =>
    b.status !== 'retracted' && !protectedBlockIds?.has(b.id);

  // Split outline headings strictly by array index (never sortKey string comparison)
  const indexedHeadings: Array<{ block: NoteBlock; idx: number }> = [];
  for (let i = 0; i < allBlocks.length; i += 1) {
    const b = allBlocks[i]!;
    if (isVisibleContext(b) && (b.type === 'h1' || b.type === 'h2' || b.type === 'h3')) {
      indexedHeadings.push({ block: b, idx: i });
    }
  }
  const boundedHeadings = indexedHeadings.slice(-MAX_OUTLINE_HEADINGS);
  const precedingOutlineHeadings: NoteBlock[] = [];
  const followingOutlineHeadings: NoteBlock[] = [];
  for (const entry of boundedHeadings) {
    if (entry.idx < bookmarkIndex) {
      precedingOutlineHeadings.push(entry.block);
    } else if (entry.idx > bookmarkIndex) {
      followingOutlineHeadings.push(entry.block);
    }
  }
  const outlineHeadings = [...precedingOutlineHeadings, ...followingOutlineHeadings];

  const precedingBlocks: NoteBlock[] = [];
  for (let i = bookmarkIndex - 1; i >= 0 && precedingBlocks.length < PRECEDING_WINDOW_SIZE; i -= 1) {
    const block = allBlocks[i]!;
    if (!isVisibleContext(block) || block.type === 'audio_bookmark') continue;
    precedingBlocks.unshift(block);
  }

  const followingBlocks: NoteBlock[] = [];
  for (
    let i = bookmarkIndex + 1;
    i < allBlocks.length && followingBlocks.length < FOLLOWING_WINDOW_SIZE;
    i += 1
  ) {
    const block = allBlocks[i]!;
    if (!isVisibleContext(block) || block.type === 'audio_bookmark') continue;
    followingBlocks.push(block);
  }

  const dedupCtx = collectBackfillDedupContext(allBlocks, bookmarkIndex, protectedBlockIds);

  return {
    bookmark,
    bookmarkIndex,
    outlineHeadings,
    precedingOutlineHeadings,
    followingOutlineHeadings,
    precedingBlocks,
    followingBlocks,
    mutablePrecedingIds: dedupCtx.mutablePrecedingIds,
  };
}

function compactContextSnippet(block: NoteBlock): string {
  const source = isScreenCaptureBlock(block) ? formatScreenCaptureStub(block) : block.contentMd;
  const cleaned = source.replace(/\s+/g, ' ').trim();
  return cleaned.length > 260 ? `${cleaned.slice(0, 257)}...` : cleaned;
}

function buildBackfillByokAliases(neighbors: BackfillNeighbors): {
  aliasByBlockId: Map<string, string>;
  blockIdByAlias: Map<string, string>;
} {
  const aliasByBlockId = new Map<string, string>();
  const blockIdByAlias = new Map<string, string>();
  let mutableCounter = 0;
  for (const b of neighbors.precedingBlocks) {
    if (neighbors.mutablePrecedingIds.has(b.id) && mutableCounter < MAX_MUTABLE_PRECEDING_TARGETS) {
      mutableCounter += 1;
      const alias = `b${mutableCounter}`;
      aliasByBlockId.set(b.id, alias);
      blockIdByAlias.set(alias, b.id);
    }
  }
  return { aliasByBlockId, blockIdByAlias };
}

/**
 * Builds a bidirectional BYOK backfill context showing OUTLINE, PRECEDING_BLOCKS (4)
 * (labeling mutable same-section targets as `[b1..b4 <type>]` and others as `[roN <type> locked]`),
 * and FOLLOWING_BLOCKS (3) strictly as read-only context around `[startMs..endMs]`.
 */
export function buildBackfillUserContext(params: {
  neighbors: BackfillNeighbors;
  startMs: number;
  endMs: number;
}): string {
  const { neighbors, startMs, endMs } = params;
  const lines: string[] = [];
  const { aliasByBlockId } = buildBackfillByokAliases(neighbors);
  let roCounter = 0;

  if (neighbors.outlineHeadings.length > 0) {
    lines.push('OUTLINE:');
    for (const h of neighbors.outlineHeadings) {
      lines.push(`${h.type}: ${h.contentMd.replace(/\s+/g, ' ').trim().slice(0, 80)}`);
    }
  } else {
    lines.push('OUTLINE: (none)');
  }

  if (neighbors.precedingBlocks.length > 0) {
    lines.push('PRECEDING_BLOCKS (b1..b4 mutable in-section; roN locked READ-ONLY):');
    for (const b of neighbors.precedingBlocks) {
      const mutableAlias = aliasByBlockId.get(b.id);
      if (mutableAlias) {
        lines.push(`[${mutableAlias} ${b.type}] ${compactContextSnippet(b)}`);
      } else {
        roCounter += 1;
        lines.push(`[ro${roCounter} ${b.type} locked] ${compactContextSnippet(b)}`);
      }
    }
  }

  if (neighbors.followingBlocks.length > 0) {
    lines.push('FOLLOWING_BLOCKS (READ-ONLY — DO NOT MODIFY OR RESTATE):');
    for (const b of neighbors.followingBlocks) {
      roCounter += 1;
      lines.push(`[ro${roCounter} ${b.type} locked] ${compactContextSnippet(b)}`);
    }
  }

  lines.push(
    `BACKFILL_GAP_WINDOW: ${formatMmSs(startMs)}..${formatMmSs(endMs)}`,
    `CLIP_WINDOW_MS: ${Math.max(0, startMs)}..${Math.max(startMs, endMs)}`,
    'BACKFILL_RULE: This audio clip fills the chronological gap BETWEEN PRECEDING_BLOCKS and FOLLOWING_BLOCKS. If the clip elaborates the same concept as a mutable [b1..b4] block, prefer ONE monotonic update_block or append_lines preserving all existing facts verbatim instead of inserting a duplicate block. Never modify, retract, or restate [roN ... locked] blocks. Emit append_block only for genuinely new concepts, or ops:[] if already covered. Never emit a second h1 if an h1 already exists in OUTLINE.',
  );

  return lines.join('\n');
}

/**
 * Projects local neighbors into Hosted `existingBlocks` in strict chronological order:
 * `[precedingOutline, precedingBlocks, followingBlocks, followingOutline]`.
 * Preserves mutable `status` ONLY on `neighbors.mutablePrecedingIds`; all other neighbors
 * receive wire-only `status: 'user_locked'`, and `protectedBlockIds` are strictly excluded.
 */
export function buildHostedBackfillExistingBlocks(
  neighbors: BackfillNeighbors,
  protectedBlockIds?: ReadonlySet<string>,
): NoteBlock[] {
  const seen = new Set<string>();
  const wireBlocks: NoteBlock[] = [];
  const sources = [
    ...neighbors.precedingOutlineHeadings,
    ...neighbors.precedingBlocks,
    ...neighbors.followingBlocks,
    ...neighbors.followingOutlineHeadings,
  ];
  for (const block of sources) {
    if (block.status === 'retracted' || protectedBlockIds?.has(block.id)) continue;
    if (seen.has(block.id)) continue;
    seen.add(block.id);
    const keepMutable =
      neighbors.mutablePrecedingIds.has(block.id) &&
      block.status !== 'user_locked' &&
      !isScreenCaptureBlock(block);
    wireBlocks.push({
      ...block,
      status: keepMutable ? block.status : 'user_locked',
    });
  }
  return wireBlocks;
}

export function buildHostedBackfillTranscriptHint(
  neighbors: BackfillNeighbors,
  startMs: number,
  endMs: number,
  protectedBlockIds?: ReadonlySet<string>,
): string {
  const visiblePreceding = neighbors.precedingBlocks.filter(
    (b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id),
  );
  const visibleFollowing = neighbors.followingBlocks.filter(
    (b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id),
  );
  const mutableIds = visiblePreceding
    .map((b) => b.id)
    .filter((id) => neighbors.mutablePrecedingIds.has(id));

  const parts: string[] = [
    `BACKFILL_GAP_MODE (${formatMmSs(startMs)}..${formatMmSs(endMs)}): fill only the missing gap between BEFORE_GAP and AFTER_GAP without repeating surrounding blocks.`,
    `MUTABLE_PRECEDING_BLOCK_IDS: ${mutableIds.length > 0 ? mutableIds.join(', ') : '(none)'} — if this clip elaborates one of these blocks, prefer ONE monotonic update preserving all existing facts instead of inserting a duplicate block.`,
  ];

  const recentBefore = visiblePreceding.slice(-2);
  if (recentBefore.length > 0) {
    parts.push(
      `BEFORE_GAP (${recentBefore.map((b) => b.id).join(', ')}): ${recentBefore
        .map((b) => `[${b.id}] ${compactContextSnippet(b).slice(0, 140)}`)
        .join(' | ')}`,
    );
  }
  const nearAfter = visibleFollowing.slice(0, 2);
  if (nearAfter.length > 0) {
    parts.push(
      `AFTER_GAP (${nearAfter.map((b) => b.id).join(', ')}): ${nearAfter
        .map((b) => `[${b.id}] ${compactContextSnippet(b).slice(0, 140)}`)
        .join(' | ')}`,
    );
  }
  return parts.join('\n');
}

function clampTimestamp(value: number | undefined, minMs: number, maxMs: number, fallback: number): number {
  const safeMin = Math.max(0, Math.floor(minMs));
  const safeMax = Math.max(safeMin, Math.ceil(maxMs));
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.min(safeMax, Math.max(safeMin, fallback));
  }
  return Math.min(safeMax, Math.max(safeMin, Math.round(value)));
}

function splitNonEmptyTrimmedLines(md: string): string[] {
  return md
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function maxSymmetricLineContainment(
  lineTok: ReadonlySet<string>,
  refLineSigs: ReadonlyArray<ReturnType<typeof extractBlockSignature>>,
  lineExact: string,
): number {
  let maxOverlap = 0;
  for (const refSig of refLineSigs) {
    if (lineExact === refSig.normalizedExact) return 1;
    const forward = setContainment(lineTok, refSig.coreTokensNoGloss);
    const backward = setContainment(refSig.coreTokensNoGloss, lineTok);
    const pairMax = Math.max(forward, backward);
    if (pairMax > maxOverlap) maxOverlap = pairMax;
  }
  return maxOverlap;
}

function hasAllOldLinesPreserved(
  oldLineSigs: ReadonlyArray<ReturnType<typeof extractBlockSignature>>,
  newLineSigs: ReadonlyArray<ReturnType<typeof extractBlockSignature>>,
): boolean {
  for (const oldLine of oldLineSigs) {
    const hasFacts =
      oldLine.criticalFacts.numbers.size > 0 ||
      oldLine.criticalFacts.math.size > 0 ||
      oldLine.criticalFacts.code.size > 0 ||
      oldLine.criticalFacts.negations.size > 0;
    if (oldLine.coreTokensNoGloss.size === 0 && !hasFacts) continue;

    const matched = newLineSigs.some((newLine) => {
      if (!areStringSetsEqual(oldLine.criticalFacts.negations, newLine.criticalFacts.negations)) {
        return false;
      }
      if (
        !isStringSubset(oldLine.criticalFacts.numbers, newLine.criticalFacts.numbers) ||
        !isStringSubset(oldLine.criticalFacts.math, newLine.criticalFacts.math) ||
        !isStringSubset(oldLine.criticalFacts.code, newLine.criticalFacts.code)
      ) {
        return false;
      }
      if (oldLine.normalizedExact === newLine.normalizedExact) return true;
      return (
        oldLine.coreTokensNoGloss.size > 0 &&
        setContainment(oldLine.coreTokensNoGloss, newLine.coreTokensNoGloss) >= 0.78
      );
    });
    if (!matched) return false;
  }
  return true;
}

function hasUnsafeNewLineNegation(
  oldLineSigs: ReadonlyArray<ReturnType<typeof extractBlockSignature>>,
  newLineSigs: ReadonlyArray<ReturnType<typeof extractBlockSignature>>,
): boolean {
  for (const newLine of newLineSigs) {
    if (newLine.criticalFacts.negations.size === 0) continue;
    const matchesExistingSamePolarity = oldLineSigs.some(
      (oldLine) =>
        areStringSetsEqual(oldLine.criticalFacts.negations, newLine.criticalFacts.negations) &&
        (oldLine.normalizedExact === newLine.normalizedExact ||
          (oldLine.coreTokensNoGloss.size > 0 &&
            setContainment(oldLine.coreTokensNoGloss, newLine.coreTokensNoGloss) >= 0.78)),
    );
    if (matchesExistingSamePolarity) continue;
    if (maxSymmetricLineContainment(newLine.coreTokensNoGloss, oldLineSigs, newLine.normalizedExact) >= 0.6) {
      return true;
    }
  }
  return false;
}

type AiUpdateValidationOutcome = 'valid' | 'rewrite' | 'rogue';

function validateBackfillAiUpdate(
  target: Pick<NoteBlock, 'type' | 'contentMd' | 'calloutKind'>,
  updateType: BlockType,
  updatedMd: string,
  updateCalloutKind: CalloutKind | null,
): AiUpdateValidationOutcome {
  const trimmedNew = updatedMd.trim();
  if (!trimmedNew) return 'rogue';

  const oldSig = extractBlockSignature(target.type, target.contentMd, target.calloutKind);
  const newSig = extractBlockSignature(updateType, trimmedNew, updateCalloutKind);
  const oldInNew =
    oldSig.coreTokensNoGloss.size > 0
      ? setContainment(oldSig.coreTokensNoGloss, newSig.coreTokensNoGloss)
      : 1;
  if (oldInNew < 0.35) return 'rogue';
  if (leadTermsConflict(target.contentMd, trimmedNew)) return 'rewrite';

  const factsPreserved =
    isStringSubset(oldSig.criticalFacts.numbers, newSig.criticalFacts.numbers) &&
    isStringSubset(oldSig.criticalFacts.math, newSig.criticalFacts.math) &&
    isStringSubset(oldSig.criticalFacts.code, newSig.criticalFacts.code) &&
    isStringSubset(oldSig.criticalFacts.negations, newSig.criticalFacts.negations);
  if (!factsPreserved) return 'rewrite';

  const oldLineSigs = splitNonEmptyTrimmedLines(target.contentMd).map((l) =>
    extractBlockSignature('bullet', l),
  );
  const newLineSigs = splitNonEmptyTrimmedLines(trimmedNew).map((l) =>
    extractBlockSignature('bullet', l),
  );
  if (!hasAllOldLinesPreserved(oldLineSigs, newLineSigs)) return 'rewrite';
  if (hasUnsafeNewLineNegation(oldLineSigs, newLineSigs)) return 'rewrite';
  if (oldInNew < 0.78 || newSig.richnessScore < oldSig.richnessScore) return 'rewrite';

  return 'valid';
}

function rescueNewLinesFromStaleUpdate(
  updatedMd: string,
  referenceOldMd: string,
  fallbackType: BlockType,
  audioStartMs: number,
  audioEndMs: number,
  defaultStatus: 'draft' | 'stable',
): RawBackfillCandidateInput[] {
  const refLineSigs = splitNonEmptyTrimmedLines(referenceOldMd).map((l) =>
    extractBlockSignature('bullet', l),
  );
  const rawLines = updatedMd
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  const rescuedLines: string[] = [];

  for (const line of rawLines) {
    const lineSig = extractBlockSignature('bullet', line.trim());
    if (refLineSigs.length === 0) {
      rescuedLines.push(line);
      continue;
    }
    const maxOverlap = maxSymmetricLineContainment(
      lineSig.coreTokensNoGloss,
      refLineSigs,
      lineSig.normalizedExact,
    );
    if (maxOverlap < 0.6) {
      rescuedLines.push(line);
    }
  }

  if (rescuedLines.length === 0) return [];
  return [
    {
      type: fallbackType,
      contentMd: rescuedLines.join('\n'),
      codeLang: null,
      calloutKind: null,
      audioStartMs,
      audioEndMs,
      status: defaultStatus,
    },
  ];
}

function toLiveCandidateSnapshot(
  b: NoteBlock,
  status: NoteBlock['status'],
  override?: BackfillNeighborUpdate,
): LiveCandidateBlock {
  return {
    id: b.id,
    type: override?.type ?? b.type,
    contentMd: override?.contentMd ?? b.contentMd,
    codeLang: override?.codeLang ?? b.codeLang,
    calloutKind: override?.calloutKind ?? b.calloutKind,
    audioStartMs: override?.audioStartMs ?? b.audioStartMs,
    audioEndMs: override?.audioEndMs ?? b.audioEndMs,
    status,
  };
}

function checkBackfillHeadingDedup(params: {
  partType: 'h2' | 'h3';
  partMd: string;
  startMs: number;
  headingDedupPool: readonly LiveCandidateBlock[];
  adjacentFollowingHeading: NoteBlock | null;
  protectedBlockIds?: ReadonlySet<string>;
}): boolean {
  const headingRes = resolveLiveCandidateDedup(
    {
      type: params.partType,
      contentMd: params.partMd,
      codeLang: null,
      calloutKind: null,
      audioStartMs: params.startMs,
    },
    params.headingDedupPool,
    params.protectedBlockIds,
  );
  if (headingRes.action === 'drop') return true;
  if (
    params.adjacentFollowingHeading &&
    params.adjacentFollowingHeading.type === params.partType &&
    isDuplicateHeadingTitle(params.adjacentFollowingHeading.contentMd, params.partMd)
  ) {
    return true;
  }
  return false;
}

function applyDedupUpdateToPools(params: {
  dedup: Extract<ReturnType<typeof resolveLiveCandidateDedup>, { action: 'update' }>;
  endMs: number;
  dedupCtx: BackfillDedupContext;
  freshBlockById: ReadonlyMap<string, NoteBlock>;
  neighborUpdatesById: Map<string, BackfillNeighborUpdate>;
  accepted: BackfillCandidateBlock[];
  bodyDedupPool: LiveCandidateBlock[];
}): boolean {
  const {
    dedup,
    endMs,
    dedupCtx,
    freshBlockById,
    neighborUpdatesById,
    accepted,
    bodyDedupPool,
  } = params;

  if (dedupCtx.mutablePrecedingIds.has(dedup.targetBlockId)) {
    const baseBlock = freshBlockById.get(dedup.targetBlockId);
    if (!baseBlock) return false;
    const prevUpdate = neighborUpdatesById.get(dedup.targetBlockId);
    const nextAudioEnd = Math.max(
      baseBlock.audioStartMs,
      prevUpdate?.audioEndMs ?? baseBlock.audioEndMs,
      endMs,
    );
    const nextUpdate: BackfillNeighborUpdate = {
      targetBlockId: dedup.targetBlockId,
      type: dedup.type,
      contentMd: dedup.contentMd,
      codeLang: prevUpdate?.codeLang ?? baseBlock.codeLang,
      calloutKind: dedup.calloutKind ?? prevUpdate?.calloutKind ?? baseBlock.calloutKind,
      audioStartMs: baseBlock.audioStartMs,
      audioEndMs: nextAudioEnd,
    };
    neighborUpdatesById.set(dedup.targetBlockId, nextUpdate);
    const poolIdx = bodyDedupPool.findIndex((b) => b.id === dedup.targetBlockId);
    if (poolIdx >= 0) {
      bodyDedupPool[poolIdx] = {
        ...bodyDedupPool[poolIdx]!,
        type: nextUpdate.type,
        contentMd: nextUpdate.contentMd,
        calloutKind: nextUpdate.calloutKind,
        audioEndMs: nextUpdate.audioEndMs,
      };
    }
    return true;
  }

  const localIdx = accepted.findIndex((_, idx) => `__bf_${idx}` === dedup.targetBlockId);
  if (localIdx < 0) return false;
  accepted[localIdx] = {
    ...accepted[localIdx]!,
    type: dedup.type,
    contentMd: dedup.contentMd,
    calloutKind: dedup.calloutKind ?? accepted[localIdx]!.calloutKind,
  };
  const poolIdx = bodyDedupPool.findIndex((b) => b.id === dedup.targetBlockId);
  if (poolIdx >= 0) {
    bodyDedupPool[poolIdx] = {
      ...bodyDedupPool[poolIdx]!,
      type: dedup.type,
      contentMd: dedup.contentMd,
      calloutKind: dedup.calloutKind ?? bodyDedupPool[poolIdx]!.calloutKind,
    };
  }
  return true;
}

interface BackfillResolutionState {
  readonly dedupCtx: BackfillDedupContext;
  readonly freshBlockById: ReadonlyMap<string, NoteBlock>;
  readonly fullActiveForH1: LiveCandidateBlock[];
  readonly headingDedupPool: LiveCandidateBlock[];
  readonly bodyDedupPool: LiveCandidateBlock[];
  readonly neighborUpdatesById: Map<string, BackfillNeighborUpdate>;
  readonly accepted: BackfillCandidateBlock[];
  readonly protectedBlockIds?: ReadonlySet<string>;
  readonly safeStart: number;
  readonly safeEnd: number;
  readonly defaultStatus: 'draft' | 'stable';
  droppedDuplicateCount: number;
}

function resolveBackfillSinglePart(
  part: ReturnType<typeof normalizeOpContentToAtomicBlocks>[number],
  raw: RawBackfillCandidateInput,
  state: BackfillResolutionState,
): void {
  if (!VALID_BACKFILL_BLOCK_TYPES.has(part.type)) return;
  if (part.type !== 'divider' && part.contentMd.trim().length === 0) return;

  let partType = part.type;
  const partMd = part.contentMd;

  if (partType === 'h1') {
    const h1Decision = resolveSingletonH1Action(
      partMd,
      state.fullActiveForH1,
      state.protectedBlockIds,
    );
    if (h1Decision.action === 'drop') {
      state.droppedDuplicateCount += 1;
      return;
    }
    if (h1Decision.action === 'demote_h2') {
      partType = 'h2';
    }
  }

  const startMs = clampTimestamp(raw.audioStartMs, state.safeStart, state.safeEnd, state.safeStart);
  const endMs = Math.max(
    startMs,
    clampTimestamp(raw.audioEndMs, state.safeStart, state.safeEnd, state.safeEnd),
  );

  if (partType === 'h2' || partType === 'h3') {
    if (
      checkBackfillHeadingDedup({
        partType,
        partMd,
        startMs,
        headingDedupPool: state.headingDedupPool,
        adjacentFollowingHeading: state.dedupCtx.adjacentFollowingHeading,
        protectedBlockIds: state.protectedBlockIds,
      })
    ) {
      state.droppedDuplicateCount += 1;
      return;
    }
  } else {
    const dedup = resolveLiveCandidateDedup(
      {
        type: partType,
        contentMd: partMd,
        codeLang: part.codeLang,
        calloutKind: part.calloutKind,
        audioStartMs: startMs,
      },
      state.bodyDedupPool,
      state.protectedBlockIds,
    );
    if (dedup.action === 'drop') {
      state.droppedDuplicateCount += 1;
      return;
    }
    if (
      dedup.action === 'update' &&
      applyDedupUpdateToPools({
        dedup,
        endMs,
        dedupCtx: state.dedupCtx,
        freshBlockById: state.freshBlockById,
        neighborUpdatesById: state.neighborUpdatesById,
        accepted: state.accepted,
        bodyDedupPool: state.bodyDedupPool,
      })
    ) {
      return;
    }
  }

  const cand: BackfillCandidateBlock = {
    type: partType,
    contentMd: partMd,
    codeLang: part.codeLang,
    calloutKind: part.calloutKind,
    audioStartMs: startMs,
    audioEndMs: endMs,
    status: raw.status ?? state.defaultStatus,
  };
  const simId = `__bf_${state.accepted.length}`;
  state.accepted.push(cand);

  const simBlock: LiveCandidateBlock = {
    id: simId,
    type: cand.type,
    contentMd: cand.contentMd,
    codeLang: cand.codeLang,
    calloutKind: cand.calloutKind,
    audioStartMs: cand.audioStartMs,
    audioEndMs: cand.audioEndMs,
    status: cand.status,
  };
  state.bodyDedupPool.push(simBlock);
  state.headingDedupPool.push(simBlock);
  state.fullActiveForH1.push(simBlock);
}

/**
 * Resolves backfill candidates against same-section neighbors (immune to following `h2` blinders)
 * with pre-seeded validated AI neighbor updates and coalesced Layer 3 mutable neighbor merges.
 */
export function normalizeBackfillResolution(params: {
  rawCandidates: ReadonlyArray<RawBackfillCandidateInput>;
  allLectureBlocks: readonly NoteBlock[];
  bookmarkIndex: number;
  bookmarkStartMs: number;
  bookmarkEndMs: number;
  protectedBlockIds?: ReadonlySet<string>;
  defaultStatus?: 'draft' | 'stable';
  preSeededNeighborUpdates?: ReadonlyMap<string, BackfillNeighborUpdate>;
}): NormalizedBackfillResult {
  const {
    rawCandidates,
    allLectureBlocks,
    bookmarkIndex,
    bookmarkStartMs,
    bookmarkEndMs,
    protectedBlockIds,
    defaultStatus = 'stable',
    preSeededNeighborUpdates,
  } = params;

  const safeStart = Math.max(0, Math.floor(bookmarkStartMs));
  const safeEnd = Math.max(safeStart, Math.ceil(bookmarkEndMs));
  const dedupCtx = collectBackfillDedupContext(allLectureBlocks, bookmarkIndex, protectedBlockIds);
  const freshBlockById = new Map<string, NoteBlock>();
  for (const b of allLectureBlocks) {
    freshBlockById.set(b.id, b);
  }

  const neighborUpdatesById = new Map<string, BackfillNeighborUpdate>(
    preSeededNeighborUpdates ?? [],
  );

  // RC1: Put sameSectionFollowing FIRST (wire-locked), then sameSectionPreceding (with true mutable
  // status on mutablePrecedingIds + pre-seeded AI updates), then acceptedSoFar.
  // collectSameSectionBlocks scans backward from end -> visits accepted -> preceding -> following
  // with ZERO following-h2 blinding!
  const state: BackfillResolutionState = {
    dedupCtx,
    freshBlockById,
    fullActiveForH1: allLectureBlocks
      .filter((b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id))
      .map((b) => toLiveCandidateSnapshot(b, b.status)),
    headingDedupPool: allLectureBlocks
      .slice(0, Math.max(0, bookmarkIndex))
      .filter((b) => b.status !== 'retracted' && !protectedBlockIds?.has(b.id))
      .map((b) => toLiveCandidateSnapshot(b, b.status)),
    bodyDedupPool: [
      ...dedupCtx.sameSectionFollowing.map((b) => toLiveCandidateSnapshot(b, 'user_locked')),
      ...dedupCtx.sameSectionPreceding.map((b) => {
        const isMutable = dedupCtx.mutablePrecedingIds.has(b.id);
        const override = isMutable ? neighborUpdatesById.get(b.id) : undefined;
        return toLiveCandidateSnapshot(b, isMutable ? b.status : 'user_locked', override);
      }),
    ],
    neighborUpdatesById,
    accepted: [],
    protectedBlockIds,
    safeStart,
    safeEnd,
    defaultStatus,
    droppedDuplicateCount: 0,
  };

  for (const raw of rawCandidates) {
    if (!VALID_BACKFILL_BLOCK_TYPES.has(raw.type)) continue;
    const expanded = normalizeOpContentToAtomicBlocks({
      type: raw.type,
      contentMd: raw.contentMd,
      codeLang: raw.codeLang,
      calloutKind: raw.calloutKind,
    });
    for (const part of expanded) {
      resolveBackfillSinglePart(part, raw, state);
    }
  }

  return {
    candidates: state.accepted,
    neighborUpdates: Array.from(state.neighborUpdatesById.values()),
    droppedDuplicateCount: state.droppedDuplicateCount,
  };
}

/**
 * Backward-compatible wrapper returning normalized backfill candidates only.
 */
export function normalizeBackfillCandidates(params: {
  rawCandidates: ReadonlyArray<RawBackfillCandidateInput>;
  allLectureBlocks: readonly NoteBlock[];
  neighbors: BackfillNeighbors;
  bookmarkStartMs: number;
  bookmarkEndMs: number;
  protectedBlockIds?: ReadonlySet<string>;
  defaultStatus?: 'draft' | 'stable';
}): BackfillCandidateBlock[] {
  return normalizeBackfillResolution({
    rawCandidates: params.rawCandidates,
    allLectureBlocks: params.allLectureBlocks,
    bookmarkIndex: params.neighbors.bookmarkIndex,
    bookmarkStartMs: params.bookmarkStartMs,
    bookmarkEndMs: params.bookmarkEndMs,
    protectedBlockIds: params.protectedBlockIds,
    defaultStatus: params.defaultStatus,
  }).candidates;
}

function hasSubstantiveRecoveredTranscript(verbatimTranscript: string): boolean {
  const cleaned = stripBracketedAnnotations(verbatimTranscript).trim();
  const words = cleaned.split(/[\s.,;:!?"'…—–-]+/).filter((w) => w.length > 0);
  return words.length >= 3;
}

function extractOverflowBaseId(blockId: string): string | null {
  const suffixIdx = blockId.lastIndexOf('_p');
  if (suffixIdx > 0 && /^\d+$/.test(blockId.slice(suffixIdx + 2))) {
    return blockId.slice(0, suffixIdx);
  }
  return null;
}

function isIgnoredOverflowInsert(
  delta: Extract<BlockDelta, { type: 'insert' }>,
  ignoredOverflowIds: ReadonlySet<string>,
): boolean {
  if (typeof delta.afterBlockId === 'string' && ignoredOverflowIds.has(delta.afterBlockId)) {
    return true;
  }
  const baseId = extractOverflowBaseId(delta.block.id);
  return baseId !== null && ignoredOverflowIds.has(baseId);
}

function resolveOverflowParentTargetId(
  delta: Extract<BlockDelta, { type: 'insert' }>,
  overflowChainParentByBlockId: ReadonlyMap<string, string>,
  latestUpdateByTargetId: ReadonlyMap<string, RawBackfillAiUpdate>,
): string | null {
  if (typeof delta.afterBlockId === 'string') {
    const chainParent = overflowChainParentByBlockId.get(delta.afterBlockId);
    if (chainParent) return chainParent;
  }
  const baseId = extractOverflowBaseId(delta.block.id);
  if (baseId !== null) {
    const parent = overflowChainParentByBlockId.get(baseId);
    if (parent) return parent;
    if (latestUpdateByTargetId.has(baseId)) return baseId;
  }
  return null;
}

interface HostedBackfillPartitionState {
  rawCandidates: RawBackfillCandidateInput[];
  rawAiUpdates: RawBackfillAiUpdate[];
  latestUpdateByTargetId: Map<string, RawBackfillAiUpdate>;
  overflowChainParentByBlockId: Map<string, string>;
  ignoredOverflowIds: Set<string>;
}

function createHostedUpdateEntry(
  targetBlockId: string,
  source: Pick<NoteBlock, 'type' | 'contentMd' | 'codeLang' | 'calloutKind' | 'audioEndMs'>,
): RawBackfillAiUpdate {
  return {
    targetBlockId,
    type: source.type,
    contentMd: source.contentMd,
    codeLang: source.codeLang,
    calloutKind: source.calloutKind,
    audioEndMs: source.audioEndMs,
    overflowBlocks: [],
  };
}

function handleHostedMutationDelta(
  d: Extract<BlockDelta, { type: 'update' | 'replace' }>,
  mutablePrecedingIds: ReadonlySet<string>,
  state: HostedBackfillPartitionState,
): void {
  const targetId = d.type === 'update' ? d.block.id : d.retractedBlockId;
  const sourceBlock = d.type === 'update' ? d.block : d.replacement;
  if (!mutablePrecedingIds.has(targetId)) {
    state.ignoredOverflowIds.add(targetId);
    if (d.type === 'replace') {
      state.ignoredOverflowIds.add(d.replacement.id);
    }
    return;
  }
  const entry = createHostedUpdateEntry(targetId, sourceBlock);
  state.rawAiUpdates.push(entry);
  state.latestUpdateByTargetId.set(targetId, entry);
  state.overflowChainParentByBlockId.set(targetId, targetId);
  if (d.type === 'replace') {
    state.overflowChainParentByBlockId.set(d.replacement.id, targetId);
  }
}

function handleHostedInsertDelta(
  d: Extract<BlockDelta, { type: 'insert' }>,
  defaultStatus: 'draft' | 'stable',
  state: HostedBackfillPartitionState,
): void {
  if (isIgnoredOverflowInsert(d, state.ignoredOverflowIds)) {
    state.ignoredOverflowIds.add(d.block.id);
    return;
  }
  const candidateInput: RawBackfillCandidateInput = {
    type: d.block.type,
    contentMd: d.block.contentMd,
    codeLang: d.block.codeLang,
    calloutKind: d.block.calloutKind,
    audioStartMs: d.block.audioStartMs,
    audioEndMs: d.block.audioEndMs,
    status: defaultStatus,
  };
  const parentTargetId = resolveOverflowParentTargetId(
    d,
    state.overflowChainParentByBlockId,
    state.latestUpdateByTargetId,
  );
  const parentUpdate = parentTargetId ? state.latestUpdateByTargetId.get(parentTargetId) : undefined;
  if (parentTargetId && parentUpdate) {
    parentUpdate.overflowBlocks.push(candidateInput);
    state.overflowChainParentByBlockId.set(d.block.id, parentTargetId);
    return;
  }
  state.rawCandidates.push(candidateInput);
}

function partitionHostedBackfillDeltas(
  deltas: readonly BlockDelta[],
  mutablePrecedingIds: ReadonlySet<string>,
  defaultStatus: 'draft' | 'stable',
): { rawCandidates: RawBackfillCandidateInput[]; rawAiUpdates: RawBackfillAiUpdate[] } {
  const state: HostedBackfillPartitionState = {
    rawCandidates: [],
    rawAiUpdates: [],
    latestUpdateByTargetId: new Map(),
    overflowChainParentByBlockId: new Map(),
    ignoredOverflowIds: new Set(),
  };

  for (const d of deltas) {
    if (d.type === 'update' || d.type === 'replace') {
      handleHostedMutationDelta(d, mutablePrecedingIds, state);
    } else if (d.type === 'insert') {
      handleHostedInsertDelta(d, defaultStatus, state);
    }
  }

  return { rawCandidates: state.rawCandidates, rawAiUpdates: state.rawAiUpdates };
}

function partitionByokBackfillOps(params: {
  ops: ReturnType<typeof parseAiPatchJson>['ops'];
  blockIdByAlias: ReadonlyMap<string, string>;
  mutablePrecedingIds: ReadonlySet<string>;
  snapshotTargetById: ReadonlyMap<string, NoteBlock>;
  startMs: number;
  endMs: number;
  defaultStatus: 'draft' | 'stable';
}): { rawCandidates: RawBackfillCandidateInput[]; rawAiUpdates: RawBackfillAiUpdate[] } {
  const {
    ops,
    blockIdByAlias,
    mutablePrecedingIds,
    snapshotTargetById,
    startMs,
    endMs,
    defaultStatus,
  } = params;
  const rawCandidates: RawBackfillCandidateInput[] = [];
  const rawAiUpdates: RawBackfillAiUpdate[] = [];

  const resolveMutableId = (rawId: string | undefined): string | null => {
    if (!rawId) return null;
    const mapped = blockIdByAlias.get(rawId) ?? rawId;
    return mutablePrecedingIds.has(mapped) ? mapped : null;
  };

  for (const op of ops) {
    if (op.op === 'append_block' || op.op === 'insert_after' || op.op === 'insert_before') {
      rawCandidates.push({
        type: (op.type ?? 'paragraph') as BlockType,
        contentMd: op.contentMd ?? '',
        codeLang: op.codeLang ?? null,
        calloutKind: (op.calloutKind ?? null) as CalloutKind | null,
        audioStartMs: startMs,
        audioEndMs: endMs,
        status: defaultStatus,
      });
      continue;
    }

    if (op.op === 'update_block') {
      const targetId = resolveMutableId(op.targetId);
      const snap = targetId ? snapshotTargetById.get(targetId) : undefined;
      if (!targetId || !snap) continue;
      rawAiUpdates.push({
        targetBlockId: targetId,
        type: (op.type ?? snap.type) as BlockType,
        contentMd: op.contentMd ?? '',
        codeLang: op.codeLang ?? snap.codeLang,
        calloutKind: (op.calloutKind ?? snap.calloutKind) as CalloutKind | null,
        audioEndMs: endMs,
        overflowBlocks: [],
      });
      continue;
    }

    if (op.op === 'append_lines') {
      const targetId = resolveMutableId(op.targetId);
      const snap = targetId ? snapshotTargetById.get(targetId) : undefined;
      const appended = (op.appendedMd ?? '').trim();
      if (!targetId || !snap || !appended) continue;
      rawAiUpdates.push({
        targetBlockId: targetId,
        type: snap.type,
        contentMd: `${snap.contentMd.trimEnd()}\n${appended}`,
        codeLang: snap.codeLang,
        calloutKind: snap.calloutKind,
        audioEndMs: endMs,
        overflowBlocks: [],
      });
      continue;
    }

    if (op.op === 'replace_blocks' && op.targetIds?.length === 1 && op.replacements && op.replacements.length > 0) {
      const targetId = resolveMutableId(op.targetIds[0]);
      const snap = targetId ? snapshotTargetById.get(targetId) : undefined;
      if (!targetId || !snap) continue;
      const primary = op.replacements[0]!;
      rawAiUpdates.push({
        targetBlockId: targetId,
        type: (primary.type ?? snap.type) as BlockType,
        contentMd: primary.contentMd ?? '',
        codeLang: primary.codeLang ?? snap.codeLang,
        calloutKind: (primary.calloutKind ?? snap.calloutKind) as CalloutKind | null,
        audioEndMs: endMs,
        overflowBlocks: op.replacements.slice(1).map((r) => ({
          type: (r.type ?? 'paragraph') as BlockType,
          contentMd: r.contentMd ?? '',
          codeLang: r.codeLang ?? null,
          calloutKind: (r.calloutKind ?? null) as CalloutKind | null,
          audioStartMs: startMs,
          audioEndMs: endMs,
          status: defaultStatus,
        })),
      });
    }
  }

  return { rawCandidates, rawAiUpdates };
}

function hasTargetChangedMidFlight(
  freshTarget: NoteBlock | undefined,
  snapshotTarget: NoteBlock | undefined,
  mutablePrecedingIds: ReadonlySet<string>,
): boolean {
  if (!freshTarget || freshTarget.status === 'retracted') return true;
  if (!mutablePrecedingIds.has(freshTarget.id)) return true;
  if (!snapshotTarget) return false;
  return (
    freshTarget.revision !== snapshotTarget.revision ||
    freshTarget.contentMd !== snapshotTarget.contentMd
  );
}

function rescueRewriteLinesWithOverflows(
  rawUpdate: RawBackfillAiUpdate,
  referenceMd: string,
  startMs: number,
  endMs: number,
  defaultStatus: 'draft' | 'stable',
): RawBackfillCandidateInput[] {
  const rescued = rescueNewLinesFromStaleUpdate(
    rawUpdate.contentMd,
    referenceMd,
    rawUpdate.type,
    startMs,
    endMs,
    defaultStatus,
  );
  for (const overflow of rawUpdate.overflowBlocks) {
    rescued.push(
      ...rescueNewLinesFromStaleUpdate(
        overflow.contentMd,
        referenceMd,
        overflow.type,
        overflow.audioStartMs ?? startMs,
        overflow.audioEndMs ?? endMs,
        overflow.status ?? defaultStatus,
      ),
    );
  }
  return rescued;
}

interface RawAiUpdateCommitState {
  validatedAiUpdates: Map<string, BackfillNeighborUpdate>;
  workingRawCandidates: RawBackfillCandidateInput[];
  quarantinedPrivateUpdateCount: number;
  rejectedUnsafeUpdateCount: number;
}

function processSingleRawAiUpdate(
  rawUpdate: RawBackfillAiUpdate,
  params: {
    freshBlockById: ReadonlyMap<string, NoteBlock>;
    snapshotTargetById: ReadonlyMap<string, NoteBlock>;
    dedupCtx: BackfillDedupContext;
    freshProtectedIds: ReadonlySet<string>;
    startMs: number;
    endMs: number;
    defaultStatus: 'draft' | 'stable';
  },
  state: RawAiUpdateCommitState,
): void {
  const {
    freshBlockById,
    snapshotTargetById,
    dedupCtx,
    freshProtectedIds,
    startMs,
    endMs,
    defaultStatus,
  } = params;

  // P1: Mid-flight Private quarantine (discard primary AND all overflowBlocks with zero spillover)
  if (freshProtectedIds.has(rawUpdate.targetBlockId)) {
    state.quarantinedPrivateUpdateCount += 1;
    return;
  }

  const freshTarget = freshBlockById.get(rawUpdate.targetBlockId);
  const snapshotTarget = snapshotTargetById.get(rawUpdate.targetBlockId);

  // D5: Non-Private mid-flight lock/edit/delete -> never mutate target; rescue genuinely new lines
  // EVEN when workingRawCandidates is non-empty!
  if (hasTargetChangedMidFlight(freshTarget, snapshotTarget, dedupCtx.mutablePrecedingIds)) {
    const refMd = snapshotTarget?.contentMd ?? freshTarget?.contentMd ?? '';
    state.workingRawCandidates.push(
      ...rescueNewLinesFromStaleUpdate(
        rawUpdate.contentMd,
        refMd,
        rawUpdate.type,
        startMs,
        endMs,
        defaultStatus,
      ),
      ...rawUpdate.overflowBlocks,
    );
    return;
  }

  const target = freshTarget!;
  const existingAccumulated = state.validatedAiUpdates.get(target.id);
  const comparisonTarget = existingAccumulated
    ? {
        type: existingAccumulated.type,
        contentMd: existingAccumulated.contentMd,
        calloutKind: existingAccumulated.calloutKind,
      }
    : target;

  const outcome = validateBackfillAiUpdate(
    comparisonTarget,
    rawUpdate.type,
    rawUpdate.contentMd,
    rawUpdate.calloutKind,
  );

  if (outcome === 'valid') {
    const clampedEnd = clampTimestamp(rawUpdate.audioEndMs, startMs, endMs, endMs);
    state.validatedAiUpdates.set(target.id, {
      targetBlockId: target.id,
      type: rawUpdate.type,
      contentMd: rawUpdate.contentMd.trim(),
      codeLang: rawUpdate.codeLang ?? target.codeLang,
      calloutKind: rawUpdate.calloutKind ?? target.calloutKind,
      audioStartMs: target.audioStartMs,
      audioEndMs: Math.max(
        target.audioStartMs,
        existingAccumulated?.audioEndMs ?? target.audioEndMs,
        clampedEnd,
      ),
    });
    state.workingRawCandidates.push(...rawUpdate.overflowBlocks);
    return;
  }

  if (outcome === 'rogue') {
    // Hard-reject primary + overflowBlocks with zero spillover
    state.rejectedUnsafeUpdateCount += 1;
    return;
  }

  // Rewrite/polarity/fact-mismatch (0.35 <= oldInNew < 0.78 or line flip):
  // never mutate target; rescue ONLY genuinely new lines (< 0.60 overlap).
  // Safety Edge #2: if 0 new lines were rescued (e.g. pure polarity flip), record as rejected
  // unsafe update so we never silently retract the bookmark as empty/silence!
  const rescued = rescueRewriteLinesWithOverflows(
    rawUpdate,
    comparisonTarget.contentMd,
    startMs,
    endMs,
    defaultStatus,
  );
  if (rescued.length === 0) {
    state.rejectedUnsafeUpdateCount += 1;
    return;
  }
  state.workingRawCandidates.push(...rescued);
}

function processRawAiUpdatesForCommit(params: {
  rawAiUpdates: readonly RawBackfillAiUpdate[];
  rawCandidates: readonly RawBackfillCandidateInput[];
  freshBlockById: ReadonlyMap<string, NoteBlock>;
  snapshotTargetById: ReadonlyMap<string, NoteBlock>;
  dedupCtx: BackfillDedupContext;
  freshProtectedIds: ReadonlySet<string>;
  startMs: number;
  endMs: number;
  defaultStatus: 'draft' | 'stable';
}): RawAiUpdateCommitState {
  const state: RawAiUpdateCommitState = {
    validatedAiUpdates: new Map(),
    workingRawCandidates: [...params.rawCandidates],
    quarantinedPrivateUpdateCount: 0,
    rejectedUnsafeUpdateCount: 0,
  };

  for (const rawUpdate of params.rawAiUpdates) {
    processSingleRawAiUpdate(rawUpdate, params, state);
  }

  return state;
}

function materializeNeighborUpdateBlocks(
  neighborUpdates: readonly BackfillNeighborUpdate[],
  freshBlockById: ReadonlyMap<string, NoteBlock>,
  freshProtectedIds: ReadonlySet<string>,
  nextRevision: number,
  nowMs: number,
): NoteBlock[] {
  const out: NoteBlock[] = [];
  for (const upd of neighborUpdates) {
    const freshTarget = freshBlockById.get(upd.targetBlockId);
    if (
      !freshTarget ||
      freshTarget.status === 'retracted' ||
      freshTarget.status === 'user_locked' ||
      freshProtectedIds.has(freshTarget.id) ||
      isScreenCaptureBlock(freshTarget)
    ) {
      continue;
    }
    out.push({
      ...freshTarget,
      type: upd.type,
      contentMd: upd.contentMd,
      codeLang: upd.codeLang,
      calloutKind: upd.calloutKind,
      audioStartMs: freshTarget.audioStartMs,
      audioEndMs: Math.max(freshTarget.audioStartMs, freshTarget.audioEndMs, upd.audioEndMs),
      revision: nextRevision,
      updatedAt: nowMs,
    });
  }
  return out;
}

function isVerbatimTranscriptCoveredByNeighbors(params: {
  verbatimTranscript: string;
  targetBlocks: readonly NoteBlock[];
  bmIdx: number;
  startMs: number;
  endMs: number;
  freshProtectedIds: ReadonlySet<string>;
  defaultStatus: 'draft' | 'stable';
}): boolean {
  if (!hasSubstantiveRecoveredTranscript(params.verbatimTranscript)) return false;
  const coveredCheck = normalizeBackfillResolution({
    rawCandidates: [
      {
        type: 'paragraph',
        contentMd: stripBracketedAnnotations(params.verbatimTranscript).trim(),
        codeLang: null,
        calloutKind: null,
        audioStartMs: params.startMs,
        audioEndMs: params.endMs,
        status: params.defaultStatus,
      },
    ],
    allLectureBlocks: params.targetBlocks,
    bookmarkIndex: params.bmIdx,
    bookmarkStartMs: params.startMs,
    bookmarkEndMs: params.endMs,
    protectedBlockIds: params.freshProtectedIds,
    defaultStatus: params.defaultStatus,
  });
  return coveredCheck.droppedDuplicateCount > 0 || coveredCheck.neighborUpdates.length > 0;
}

function mergeRebalanceAndNeighborDeltas(
  neighborUpdateBlocks: readonly NoteBlock[],
  spliceDeltas: readonly BlockDelta[],
): { deltas: BlockDelta[]; allUpdatedBlocks: NoteBlock[] } {
  const neighborById = new Map<string, NoteBlock>();
  for (const blk of neighborUpdateBlocks) {
    neighborById.set(blk.id, blk);
  }

  const allUpdatedById = new Map<string, NoteBlock>(neighborById);
  const mergedSpliceDeltas: BlockDelta[] = [];

  for (const delta of spliceDeltas) {
    if (delta.type === 'update') {
      const matchingNeighbor = neighborById.get(delta.block.id);
      if (matchingNeighbor) {
        const combined: NoteBlock = { ...matchingNeighbor, sortKey: delta.block.sortKey };
        allUpdatedById.set(combined.id, combined);
        neighborById.delete(combined.id);
        mergedSpliceDeltas.push({ type: 'update', block: combined });
        continue;
      }
      allUpdatedById.set(delta.block.id, delta.block);
    }
    mergedSpliceDeltas.push(delta);
  }

  const remainingNeighborDeltas: BlockDelta[] = Array.from(neighborById.values()).map((block) => ({
    type: 'update' as const,
    block,
  }));

  return {
    deltas: [...remainingNeighborDeltas, ...mergedSpliceDeltas],
    allUpdatedBlocks: Array.from(allUpdatedById.values()),
  };
}

const defaultAcquireLock: CrossTabLockAcquirer = async <T>(
  lockName: string,
  task: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> => {
  const locksApi =
    typeof navigator !== 'undefined' &&
    navigator &&
    typeof (navigator as Navigator & { locks?: { request?: unknown } }).locks?.request === 'function'
      ? (navigator as Navigator & {
          locks: {
            request: <R>(
              name: string,
              options: { ifAvailable?: boolean },
              callback: (lock: unknown) => Promise<R> | R,
            ) => Promise<R>;
          };
        }).locks
      : null;

  if (!locksApi) {
    const value = await task();
    return { acquired: true, value };
  }

  try {
    return await locksApi.request(lockName, { ifAvailable: true }, async (lock) => {
      if (!lock) return { acquired: false as const };
      const value = await task();
      return { acquired: true as const, value };
    });
  } catch {
    const value = await task();
    return { acquired: true, value };
  }
};

export class AudioRecoveryScheduler {
  private readonly store: AudioRecoveryStore;
  private readonly aiClient: PcAiClientLike;
  private readonly host: AudioRecoverySchedulerHost;
  private readonly clock: () => number;
  private readonly rng: () => number;
  private readonly isOnlineFn: () => boolean;
  private readonly acquireLock: CrossTabLockAcquirer;
  private readonly sliceFallbackAudio: typeof sliceLectureAudioWindowToWav;
  private readonly setTimerFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private readonly snapshotListeners = new Set<() => void>();
  private readonly resolvedListeners = new Set<(event: AudioRecoveryResolvedEvent) => void>();
  private resolvedInterceptor: AudioRecoveryResolvedInterceptor | null = null;

  private cachedSnapshot: AudioRecoverySnapshot | null = null;
  private runEpoch = 0;
  private disposed = false;

  // Two-tier pacing & half-open canary state
  private running = false;
  private activePumpPromise: Promise<void> | null = null;
  private yieldPumpToDrain = false;
  private pumpSleepAbort: AbortController | null = null;
  private activeBlockId: string | null = null;
  private activeAbort: AbortController | null = null;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private liveRecoveryTokens = 0;
  private lastLiveHealthyAtMs = 0;
  private lastRateLimitOrOverloadAtMs = 0;
  private recoveryCooldownUntilMs = 0;
  private recentRateLimited = false;
  private manualPriorityIds = new Set<string>();
  private readonly lockDeferredUntilByBlockId = new Map<string, number>();
  private activeBatch: {
    lectureId: string;
    totalCount: number;
    completedCount: number;
    targetIds: Set<string>;
    paused: boolean;
  } | null = null;

  constructor(options: AudioRecoverySchedulerOptions) {
    this.store = options.store;
    this.aiClient = options.aiClient;
    this.host = options.host;
    this.clock = options.clock ?? (() => Date.now());
    this.rng = options.rng ?? secureUnitRandom;
    this.isOnlineFn =
      options.isOnline ??
      (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
    this.acquireLock = options.acquireLock ?? defaultAcquireLock;
    this.sliceFallbackAudio = options.sliceFallbackAudio ?? sliceLectureAudioWindowToWav;
    this.setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = options.clearTimer ?? ((id) => clearTimeout(id));
    this.sleepFn =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          this.setTimerFn(resolve, Math.max(0, ms));
        }));
  }

  getSnapshot(): AudioRecoverySnapshot {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = this.buildSnapshot();
    }
    return this.cachedSnapshot;
  }

  observe(listener: () => void): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  observeResolved(listener: (event: AudioRecoveryResolvedEvent) => void): () => void {
    this.resolvedListeners.add(listener);
    return () => {
      this.resolvedListeners.delete(listener);
    };
  }

  setResolvedInterceptor(interceptor: AudioRecoveryResolvedInterceptor | null): void {
    this.resolvedInterceptor = interceptor;
  }

  getPendingRecoveryCount(lectureId?: string | null): number {
    return this.store.getPendingRecoveryCount(lectureId);
  }

  /**
   * Called from `bookmarkAndDropChunk()` whenever a live chunk fails and falls back
   * to an `audio_bookmark` block. Persists WAV + classified failure metadata durably.
   */
  async recordDroppedChunk(params: {
    bookmarkBlockId: string;
    lectureId: string;
    startMs: number;
    endMs: number;
    wavBytes: Uint8Array;
    classified: ClassifiedPipelineError;
    configFingerprint: string;
    originServiceMode: 'hosted' | 'personal';
  }): Promise<AudioRecoveryRecord> {
    const expectedEpoch = this.runEpoch;
    const now = this.clock();
    const category = classifyRecoveryFailureCategory(params.classified);
    const isPermanent = !params.classified.retryable || isConfigFailureCategory(category);
    const state = isPermanent ? 'needs_attention' : 'queued';

    let nextAutoRetryAtMs: number | null = null;
    if (state === 'queued') {
      const backoffMs = computeRecoveryBackoffMs(1, params.classified.retryAfterMs, this.rng);
      nextAutoRetryAtMs = now + backoffMs;
      if (category === 'rate_limited' || category === 'service_overloaded') {
        this.lastRateLimitOrOverloadAtMs = now;
        this.recentRateLimited = true;
        this.recoveryCooldownUntilMs = Math.max(this.recoveryCooldownUntilMs, nextAutoRetryAtMs);
      }
    }

    const saved = await this.store.saveFailedClip(
      {
        bookmarkBlockId: params.bookmarkBlockId,
        lectureId: params.lectureId,
        startMs: params.startMs,
        endMs: params.endMs,
        state,
        failureCategory: category,
        lastErrorMessage: params.classified.userMessage || 'Could not create notes for this clip.',
        openSettingsSuggested: params.classified.openSettingsSuggested || isConfigFailureCategory(category),
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs,
        configFingerprintAtFailure: params.configFingerprint,
        originServiceMode: params.originServiceMode,
        createdAtMs: now,
        updatedAtMs: now,
      },
      params.wavBytes,
    );

    if (this.disposed || this.runEpoch !== expectedEpoch) {
      return saved;
    }
    this.notifySnapshotChanged();
    if (state === 'queued') {
      this.scheduleNextTick();
    }
    return saved;
  }

  /**
   * Trigger T1: A subsequent live chunk (`14:34`) succeeded!
   * Grants at most 1 live-paced recovery token (strict 1:1 token bucket while RECORDING),
   * clears transient cooldowns, and kicks the canary probe once the live queue drains.
   */
  onLiveServiceHealthy(lectureId: string, configFingerprint: string): void {
    if (this.disposed) return;
    this.recoveryCooldownUntilMs = 0;
    this.liveRecoveryTokens = Math.min(1, this.liveRecoveryTokens + 1);
    const now = this.clock();
    this.lastLiveHealthyAtMs = now;
    const post429FloorAt =
      this.lastRateLimitOrOverloadAtMs > 0
        ? this.lastRateLimitOrOverloadAtMs + RECOVERY_LIVE_POST_429_FLOOR_MS
        : 0;
    const dueAt = Math.max(now + RECOVERY_LIVE_HEALTHY_SETTLE_MS, post429FloorAt);

    let updatedAny = false;
    for (const rec of this.store.listCachedMeta()) {
      if (rec.state === 'queued' && (rec.nextAutoRetryAtMs === null || rec.nextAutoRetryAtMs > dueAt)) {
        void this.store.updateMeta(rec.bookmarkBlockId, { nextAutoRetryAtMs: dueAt });
        updatedAny = true;
      } else if (
        rec.state === 'needs_attention' &&
        rec.lectureId === lectureId &&
        rec.failureCategory !== 'bad_request' &&
        rec.configFingerprintAtFailure !== configFingerprint
      ) {
        void this.store.updateMeta(rec.bookmarkBlockId, {
          state: 'queued',
          autoAttemptCount: 0,
          nextAutoRetryAtMs: dueAt,
        });
        updatedAny = true;
      }
    }
    if (updatedAny) {
      this.notifySnapshotChanged();
    }
    this.scheduleNextTick();
  }

  /**
   * Trigger T2: Browser `window.online` fired.
   * Clears transient network cooldown and schedules a canary probe after 750–1500ms jitter.
   */
  onNetworkOnline(): void {
    if (this.disposed || !this.isOnlineFn()) return;
    this.recoveryCooldownUntilMs = 0;
    const settleDelayMs =
      RECOVERY_ONLINE_JITTER_MIN_MS +
      Math.round(RECOVERY_ONLINE_JITTER_SPAN_MS * Math.min(1, Math.max(0, this.rng())));
    const dueAt = this.clock() + settleDelayMs;

    let changed = false;
    for (const rec of this.store.listCachedMeta()) {
      if (
        rec.state === 'queued' &&
        (rec.failureCategory === 'network' || rec.failureCategory === 'service_overloaded')
      ) {
        void this.store.updateMeta(rec.bookmarkBlockId, { nextAutoRetryAtMs: dueAt });
        changed = true;
      }
    }
    if (changed) {
      this.notifySnapshotChanged();
    }
    this.scheduleTimerAt(dueAt);
  }

  /**
   * Trigger T3: Settings / Access Key / Model / Mode / Cloud Auth changed.
   * Promotes `needs_attention` clips with a stale `configFingerprintAtFailure` back to `queued`.
   */
  onConfigChanged(newFingerprint?: string): void {
    if (this.disposed) return;
    const fp = newFingerprint ?? this.computeCurrentConfigFingerprint();
    this.recoveryCooldownUntilMs = 0;
    this.recentRateLimited = false;
    const dueAt = this.clock() + RECOVERY_CONFIG_SETTLE_MS;

    let promoted = false;
    for (const rec of this.store.listCachedMeta()) {
      if (rec.failureCategory === 'bad_request') continue;
      if (
        rec.state === 'needs_attention' &&
        rec.configFingerprintAtFailure !== fp
      ) {
        void this.store.updateMeta(rec.bookmarkBlockId, {
          state: 'queued',
          autoAttemptCount: 0,
          nextAutoRetryAtMs: dueAt,
          openSettingsSuggested: false,
        });
        promoted = true;
      } else if (rec.state === 'queued' && rec.configFingerprintAtFailure !== fp) {
        void this.store.updateMeta(rec.bookmarkBlockId, {
          autoAttemptCount: 0,
          nextAutoRetryAtMs: dueAt,
        });
        promoted = true;
      }
    }

    if (promoted) {
      this.notifySnapshotChanged();
    }
    this.scheduleNextTick();
  }

  /**
   * Trigger T4: Bounded pre-Master-Review drain on Stop Recording (`<= 12s` cap).
   * Skips immediately when offline or under an open cooldown/permanent failure so pressing
   * End never freezes; any remaining clips continue finishing asynchronously afterward.
   */
  async drainBeforeFinalReview(
    lectureId: string,
    budgetMs: number = RECOVERY_STOP_DRAIN_CAP_MS,
  ): Promise<{ processed: number; remaining: number }> {
    if (this.disposed || !this.isOnlineFn()) {
      return { processed: 0, remaining: this.getPendingRecoveryCount(lectureId) };
    }
    const now = this.clock();
    if (this.recoveryCooldownUntilMs > now) {
      return { processed: 0, remaining: this.getPendingRecoveryCount(lectureId) };
    }

    const capMs = Math.min(Math.max(1_000, budgetMs), 15_000);
    const deadlineMs = now + capMs;
    const expectedEpoch = this.runEpoch;
    this.clearScheduledTimer();

    // Enforce strict concurrency = 1: wait boundedly for any active kickPump() to yield
    // before entering Stop drain so two clips can never execute simultaneously.
    if (this.running) {
      this.yieldPumpToDrain = true;
      this.pumpSleepAbort?.abort();
      const pendingPump = this.activePumpPromise;
      if (pendingPump) {
        const remainingWaitMs = Math.max(0, deadlineMs - this.clock());
        if (remainingWaitMs > 0) {
          const waitAbort = new AbortController();
          const waitTimer = this.setTimerFn(() => {
            waitAbort.abort();
            this.activeAbort?.abort();
          }, remainingWaitMs);
          try {
            await raceWithAbort(pendingPump, waitAbort.signal);
          } finally {
            this.clearTimerFn(waitTimer);
          }
        } else {
          this.activeAbort?.abort();
        }
      }
      this.yieldPumpToDrain = false;
      if (this.disposed || this.runEpoch !== expectedEpoch || this.running) {
        return { processed: 0, remaining: this.getPendingRecoveryCount(lectureId) };
      }
    }

    const eligible = this.store
      .listCachedMeta(lectureId)
      .filter((r) => r.state === 'queued' && !this.isBookmarkProtected(lectureId, r.bookmarkBlockId));
    if (eligible.length === 0) {
      return { processed: 0, remaining: this.getPendingRecoveryCount(lectureId) };
    }

    this.clearScheduledTimer();
    this.running = true;
    let processed = 0;

    try {
      this.host.onRefinementPhase?.(lectureId, 'finishing_audio', 'Finishing saved audio clips...', 25);

      for (const rec of eligible) {
        if (this.disposed || this.runEpoch !== expectedEpoch) break;
        if (this.clock() >= deadlineMs) break;
        if (!this.isOnlineFn() || this.recoveryCooldownUntilMs > this.clock()) break;
        if (this.host.getCaptureState() === 'RECORDING') break;

        const fresh = this.store.getCachedMeta(rec.bookmarkBlockId);
        if (!fresh || fresh.state !== 'queued') continue;
        if (this.isBookmarkProtected(lectureId, fresh.bookmarkBlockId)) continue;

        const outcome = await this.executeSingleClipWithBudget(fresh, false, deadlineMs);
        if (outcome === 'resolved') {
          processed += 1;
          const remainingMs = deadlineMs - this.clock();
          const pacingMs = this.recentRateLimited
            ? RECOVERY_IDLE_POST_429_PACING_MS
            : RECOVERY_IDLE_NORMAL_PACING_MS;
          if (remainingMs > pacingMs + 500 && processed < eligible.length) {
            await this.sleepFn(pacingMs);
          }
        } else {
          // Canary failed or timed out — stop synchronous pre-review drain immediately
          break;
        }
      }
    } finally {
      this.running = false;
      this.clearScheduledTimer();
      const remainingAfter = this.getPendingRecoveryCount(lectureId);
      if (remainingAfter > 0 && !this.disposed && this.runEpoch === expectedEpoch) {
        this.scheduleNextTick();
      }
    }

    return { processed, remaining: this.getPendingRecoveryCount(lectureId) };
  }

  /**
   * Trigger T5: App startup / account switch / lecture hydration.
   * Reconciles crashed `retrying` -> `queued`, runs TTL sweep, prunes orphaned bookmarks.
   */
  async hydrateForCurrentScope(validBookmarkIds?: ReadonlySet<string>): Promise<void> {
    if (this.disposed) return;
    const expectedEpoch = this.runEpoch;
    await this.store.hydrateScope({
      saveLocalAudioBackup: this.host.shouldKeepLocalAudio(),
      validBookmarkIds,
    });
    if (this.disposed || this.runEpoch !== expectedEpoch) return;
    this.notifySnapshotChanged();
    if (this.isOnlineFn()) {
      this.scheduleNextTick();
    }
  }

  notifyLivePipelineIdle(): void {
    if (this.disposed) return;
    this.scheduleNextTick();
  }

  /**
   * User clicked inline `Retry` / `Retry now` on a single clip.
   */
  async retryClip(lectureId: string, blockId: string): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isBookmarkProtected(lectureId, blockId)) return false;
    const expectedEpoch = this.runEpoch;
    const rec = this.store.getCachedMeta(blockId);
    if (!rec || rec.lectureId !== lectureId) return false;
    if (rec.state === 'audio_unavailable' && !this.host.hasFallbackMasterAudio?.(lectureId)) {
      return false;
    }

    this.recoveryCooldownUntilMs = 0;
    this.lockDeferredUntilByBlockId.delete(blockId);
    this.manualPriorityIds.add(blockId);
    await this.store.updateMeta(blockId, {
      state: 'queued',
      nextAutoRetryAtMs: this.clock(),
    });
    if (this.disposed || this.runEpoch !== expectedEpoch) return false;
    this.notifySnapshotChanged();
    void this.kickPump();
    return true;
  }

  /**
   * User clicked `Retry all` on the Rail, Canvas pill, or folded Outage Group card.
   */
  async retryLectureClips(lectureId: string): Promise<void> {
    if (this.disposed) return;
    const expectedEpoch = this.runEpoch;
    const targets = this.store
      .listCachedMeta(lectureId)
      .filter(
        (r) =>
          isActionableRecoveryState(r.state) &&
          !this.isBookmarkProtected(lectureId, r.bookmarkBlockId),
      );
    if (targets.length === 0) return;

    this.recoveryCooldownUntilMs = 0;
    const now = this.clock();
    const targetIds = new Set<string>();
    for (const rec of targets) {
      if (this.disposed || this.runEpoch !== expectedEpoch) return;
      if (this.isBookmarkProtected(lectureId, rec.bookmarkBlockId)) continue;
      this.lockDeferredUntilByBlockId.delete(rec.bookmarkBlockId);
      if (rec.state !== 'retrying') {
        await this.store.updateMeta(rec.bookmarkBlockId, {
          state: 'queued',
          nextAutoRetryAtMs: now,
        });
        if (this.disposed || this.runEpoch !== expectedEpoch) return;
      }
      targetIds.add(rec.bookmarkBlockId);
      this.manualPriorityIds.add(rec.bookmarkBlockId);
    }

    if (this.disposed || this.runEpoch !== expectedEpoch || targetIds.size === 0) return;

    this.activeBatch = {
      lectureId,
      totalCount: targetIds.size,
      completedCount: 0,
      targetIds,
      paused: false,
    };
    this.notifySnapshotChanged();
    void this.kickPump();
  }

  pauseBatch(): void {
    if (!this.activeBatch) return;
    this.activeBatch.paused = true;
    for (const id of this.activeBatch.targetIds) {
      this.manualPriorityIds.delete(id);
    }
    this.activeBatch = null;
    this.notifySnapshotChanged();
  }

  /**
   * Quiet user Dismiss (`×` / `Bỏ qua`) without requiring Edit mode:
   * aborts any in-flight request for this clip, purges IDB WAV + metadata, and removes the placeholder block.
   */
  async dismissClip(lectureId: string, blockId: string): Promise<boolean> {
    if (this.disposed) return false;
    const expectedEpoch = this.runEpoch;
    await this.cancelAndPurgeBookmark(lectureId, blockId);
    if (this.disposed || this.runEpoch !== expectedEpoch) return false;
    return this.host.deleteBookmarkBlock(lectureId, blockId);
  }

  async cancelAndPurgeBookmark(lectureId: string, blockId: string): Promise<void> {
    this.manualPriorityIds.delete(blockId);
    this.lockDeferredUntilByBlockId.delete(blockId);
    if (this.activeBlockId === blockId) {
      this.activeAbort?.abort();
    }
    if (this.activeBatch?.lectureId === lectureId && this.activeBatch.targetIds.delete(blockId)) {
      this.activeBatch.totalCount = Math.max(0, this.activeBatch.totalCount - 1);
      if (this.activeBatch.targetIds.size === 0) {
        this.activeBatch = null;
      }
    }
    await this.store.deleteClip(blockId);
    this.notifySnapshotChanged();
  }

  async cancelAndPurgeLectures(lectureIds: readonly string[]): Promise<void> {
    const set = new Set(lectureIds);
    if (this.activeBlockId) {
      const activeMeta = this.store.getCachedMeta(this.activeBlockId);
      if (activeMeta && set.has(activeMeta.lectureId)) {
        this.activeAbort?.abort();
      }
    }
    if (this.activeBatch && set.has(this.activeBatch.lectureId)) {
      this.activeBatch = null;
    }
    const removed = await this.store.deleteLecturesClips(lectureIds);
    for (const id of removed) {
      this.manualPriorityIds.delete(id);
    }
    this.notifySnapshotChanged();
  }

  /**
   * Enforces ephemeral 24h TTL (or 7d when backup enabled) on active-scope clips in long-lived
   * tabs (called on visibilitychange, preference flip to backup=false, and before WAV access).
   */
  async enforceTtlSweep(): Promise<number> {
    if (this.disposed) return 0;
    const expectedEpoch = this.runEpoch;
    const expired = await this.store.purgeExpired(this.host.shouldKeepLocalAudio());
    if (this.disposed || this.runEpoch !== expectedEpoch) return 0;
    if (expired.length > 0) {
      for (const rec of expired) {
        this.manualPriorityIds.delete(rec.bookmarkBlockId);
        this.lockDeferredUntilByBlockId.delete(rec.bookmarkBlockId);
        this.advanceBatchCompletion(rec.lectureId, rec.bookmarkBlockId);
      }
      this.notifySnapshotChanged();
    }
    return expired.length;
  }

  /**
   * Playback helper: allows clicking Play on a failed clip (`13:08`) to play directly
   * from buffered IDB `clip_audio` even when `saveLocalAudioBackup === false`.
   * Enforces active TTL so expired ephemeral WAVs are purged and never played in open tabs.
   */
  async loadClipAudioForPlayback(
    lectureId: string,
    positionMs: number,
  ): Promise<{ blob: Blob; startMs: number; durationMs: number } | null> {
    if (this.disposed) return null;
    const expectedEpoch = this.runEpoch;
    const meta = this.store.findClipMetaAtPosition(lectureId, positionMs);
    if (!meta) return null;
    if (this.isRecordExpired(meta)) {
      await this.enforceTtlSweep();
      return null;
    }
    const wavBytes = await this.store.loadClipWav(meta.bookmarkBlockId);
    if (this.disposed || this.runEpoch !== expectedEpoch) return null;
    if (!wavBytes || wavBytes.byteLength === 0) return null;
    const copy = new Uint8Array(wavBytes.byteLength);
    copy.set(wavBytes);
    return {
      blob: new Blob([copy.buffer], { type: 'audio/wav' }),
      startMs: meta.startMs,
      durationMs: Math.max(1_000, meta.endMs - meta.startMs),
    };
  }

  /**
   * Aborts all in-flight recovery calls, resets timers/tokens, optionally purges ephemeral
   * WAV audio on explicit Sign-Out / account swap, and switches the store to `nextUserId`.
   */
  async handleUserScopeChange(options: {
    nextUserId: string | null;
    isSignOut: boolean;
    prevSaveLocalAudioBackup?: boolean;
  }): Promise<number> {
    const prevScope = this.store.getUserScope();
    const shouldKeepLocalAudio =
      options.prevSaveLocalAudioBackup ?? this.host.shouldKeepLocalAudio();

    this.runEpoch += 1;
    this.clearScheduledTimer();
    this.yieldPumpToDrain = false;
    this.pumpSleepAbort?.abort();
    this.pumpSleepAbort = null;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeBlockId = null;
    this.running = false;
    this.liveRecoveryTokens = 0;
    this.recoveryCooldownUntilMs = 0;
    this.recentRateLimited = false;
    this.manualPriorityIds.clear();
    this.lockDeferredUntilByBlockId.clear();
    this.activeBatch = null;

    // Synchronously bump scopeEpoch, detach opChain, and switch to nextUserId FIRST
    // so queued zombie writes abort immediately and fast Sign-Out -> Sign-In cannot clobber scope.
    this.store.setUserScope(options.nextUserId);
    this.notifySnapshotChanged();

    if (options.isSignOut) {
      return this.store.purgeEphemeralAudioOnSignOut(shouldKeepLocalAudio, prevScope);
    }
    return 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runEpoch += 1;
    this.clearScheduledTimer();
    this.yieldPumpToDrain = false;
    this.pumpSleepAbort?.abort();
    this.pumpSleepAbort = null;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.activeBlockId = null;
    this.running = false;
    this.manualPriorityIds.clear();
    this.lockDeferredUntilByBlockId.clear();
    this.activeBatch = null;
    this.snapshotListeners.clear();
    this.resolvedListeners.clear();
    this.resolvedInterceptor = null;
    this.store.close();
  }

  private readProtectedBlockIdsFailClosed(lectureId: string): ReadonlySet<string> | null {
    try {
      return this.host.getProtectedBlockIds(lectureId);
    } catch {
      return null;
    }
  }

  private isBookmarkProtected(lectureId: string, blockId: string): boolean {
    const protectedIds = this.readProtectedBlockIdsFailClosed(lectureId);
    return protectedIds === null || protectedIds.has(blockId);
  }

  private isRecordExpired(record: AudioRecoveryRecord): boolean {
    const ttlMs = this.host.shouldKeepLocalAudio()
      ? AUDIO_RECOVERY_BACKUP_TTL_MS
      : AUDIO_RECOVERY_EPHEMERAL_TTL_MS;
    return this.clock() - record.createdAtMs > ttlMs;
  }

  private computeCurrentConfigFingerprint(): string {
    return buildAiConfigFingerprint(
      this.host.getInternalSettings(),
      this.host.getServiceFingerprintContext(),
    );
  }

  private buildSnapshot(): AudioRecoverySnapshot {
    const byBlockId: Record<string, AudioRecoveryView> = {};
    const pendingCountByLecture: Record<string, number> = {};
    let totalPendingCount = 0;

    for (const rec of this.store.listCachedMeta()) {
      const fallbackHasAudio =
        !rec.hasDirectWav && Boolean(this.host.hasFallbackMasterAudio?.(rec.lectureId));
      const view = toAudioRecoveryView(rec, fallbackHasAudio);
      byBlockId[rec.bookmarkBlockId] = view;
      if (isActionableRecoveryState(rec.state)) {
        totalPendingCount += 1;
        pendingCountByLecture[rec.lectureId] = (pendingCountByLecture[rec.lectureId] ?? 0) + 1;
      }
    }

    const batch: AudioRecoveryBatchProgress | null = this.activeBatch
      ? {
          active: true,
          lectureId: this.activeBatch.lectureId,
          completedCount: this.activeBatch.completedCount,
          totalCount: this.activeBatch.totalCount,
          currentBlockId: this.activeBlockId,
          paused: this.activeBatch.paused,
        }
      : null;

    return {
      byBlockId,
      pendingCountByLecture,
      totalPendingCount,
      batch,
    };
  }

  private notifySnapshotChanged(): void {
    this.cachedSnapshot = null;
    for (const listener of [...this.snapshotListeners]) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private emitResolved(event: AudioRecoveryResolvedEvent): void {
    for (const listener of [...this.resolvedListeners]) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private clearScheduledTimer(): void {
    if (this.scheduleTimer !== null) {
      this.clearTimerFn(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  private scheduleTimerAt(targetMs: number): void {
    if (this.disposed) return;
    this.clearScheduledTimer();
    const delayMs = Math.max(0, targetMs - this.clock());
    this.scheduleTimer = this.setTimerFn(() => {
      this.scheduleTimer = null;
      void this.kickPump();
    }, delayMs);
  }

  private scheduleNextTick(): void {
    if (this.disposed || this.running) return;
    const candidate = this.selectNextEligibleClip();
    if (!candidate) return;

    const now = this.clock();
    const waitUntil = this.computeNextRunAtMs(candidate.record, candidate.manual);
    if (waitUntil === null) return;
    if (waitUntil <= now) {
      void this.kickPump();
    } else {
      this.scheduleTimerAt(waitUntil);
    }
  }

  private selectNextEligibleClip(): { record: AudioRecoveryRecord; manual: boolean } | null {
    const activeLectureId = this.host.getActiveLectureId();
    const protectedCache = new Map<string, ReadonlySet<string>>();
    const isProtected = (lectureId: string, blockId: string): boolean => {
      let set = protectedCache.get(lectureId);
      if (!set) {
        try {
          set = this.host.getProtectedBlockIds(lectureId);
        } catch {
          return true;
        }
        protectedCache.set(lectureId, set);
      }
      return set.has(blockId);
    };
    const queued = this.store
      .listCachedMeta()
      .filter(
        (rec) =>
          rec.state === 'queued' &&
          this.host.hasLecture(rec.lectureId) &&
          !isProtected(rec.lectureId, rec.bookmarkBlockId),
      );

    if (queued.length === 0) return null;

    queued.sort((a, b) => {
      const aManual = this.manualPriorityIds.has(a.bookmarkBlockId) ? 0 : 1;
      const bManual = this.manualPriorityIds.has(b.bookmarkBlockId) ? 0 : 1;
      if (aManual !== bManual) return aManual - bManual;

      const aActive = a.lectureId === activeLectureId ? 0 : 1;
      const bActive = b.lectureId === activeLectureId ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;

      return (
        a.startMs - b.startMs ||
        a.createdAtMs - b.createdAtMs ||
        a.bookmarkBlockId.localeCompare(b.bookmarkBlockId)
      );
    });

    const chosen = queued[0]!;
    return { record: chosen, manual: this.manualPriorityIds.has(chosen.bookmarkBlockId) };
  }

  /**
   * Two-tier pacing decision:
   * - While `RECORDING` (non-manual): requires 1 live recovery token AND respects >= 12s post-429 floor.
   * - While `PAUSED`/`IDLE`/manual: respects cooldown and `nextAutoRetryAtMs`.
   */
  private computeNextRunAtMs(record: AudioRecoveryRecord, manual: boolean): number | null {
    const now = this.clock();
    if (this.host.isLivePipelineBusy()) {
      return now + 600;
    }

    const lockDeferredUntil = this.lockDeferredUntilByBlockId.get(record.bookmarkBlockId) ?? 0;
    if (!manual) {
      if (!this.isOnlineFn()) return null;
      const captureState = this.host.getCaptureState();
      if (captureState === 'RECORDING') {
        if (this.liveRecoveryTokens <= 0) {
          return null;
        }
        const settleAt =
          this.lastLiveHealthyAtMs > 0
            ? this.lastLiveHealthyAtMs + RECOVERY_LIVE_HEALTHY_SETTLE_MS
            : 0;
        const post429At =
          this.lastRateLimitOrOverloadAtMs > 0
            ? this.lastRateLimitOrOverloadAtMs + RECOVERY_LIVE_POST_429_FLOOR_MS
            : 0;
        const liveFloorAt = Math.max(settleAt, post429At);
        if (liveFloorAt > now) {
          return Math.max(
            liveFloorAt,
            record.nextAutoRetryAtMs ?? 0,
            this.recoveryCooldownUntilMs,
            lockDeferredUntil,
          );
        }
      }
      const nextDue = Math.max(
        record.nextAutoRetryAtMs ?? 0,
        this.recoveryCooldownUntilMs,
        lockDeferredUntil,
      );
      return nextDue;
    }

    return Math.max(now, lockDeferredUntil);
  }

  private kickPump(): Promise<void> {
    if (this.disposed || this.running) return this.activePumpPromise ?? Promise.resolve();
    this.running = true;
    const expectedEpoch = this.runEpoch;

    let pumpRun!: Promise<void>;
    pumpRun = (async () => {
      try {
        while (!this.disposed && !this.yieldPumpToDrain && this.runEpoch === expectedEpoch) {
          const next = this.selectNextEligibleClip();
          if (!next) {
            if (this.activeBatch) {
              this.activeBatch = null;
              this.notifySnapshotChanged();
            }
            break;
          }

          const waitUntil = this.computeNextRunAtMs(next.record, next.manual);
          if (waitUntil === null) {
            break;
          }
          const now = this.clock();
          if (waitUntil > now) {
            this.scheduleTimerAt(waitUntil);
            break;
          }

          const isRecordingAuto = !next.manual && this.host.getCaptureState() === 'RECORDING';
          if (isRecordingAuto) {
            this.liveRecoveryTokens = Math.max(0, this.liveRecoveryTokens - 1);
          }

          const outcome = await this.executeSingleClipWithBudget(next.record, next.manual, null);
          if (this.disposed || this.yieldPumpToDrain || this.runEpoch !== expectedEpoch) break;

          if (outcome === 'failed_pause') {
            // Half-open canary failed: pause remaining clips immediately
            this.scheduleNextTick();
            break;
          }

          // Serial pacing gap before next clip when idle / manual batch
          const hasMore = this.selectNextEligibleClip() !== null;
          if (hasMore && (next.manual || this.host.getCaptureState() !== 'RECORDING')) {
            const pacingMs = this.recentRateLimited
              ? RECOVERY_IDLE_POST_429_PACING_MS
              : RECOVERY_IDLE_NORMAL_PACING_MS;
            const sleepAbort = new AbortController();
            this.pumpSleepAbort = sleepAbort;
            try {
              await raceWithAbort(this.sleepFn(pacingMs), sleepAbort.signal);
            } finally {
              if (this.pumpSleepAbort === sleepAbort) {
                this.pumpSleepAbort = null;
              }
            }
          }
        }
      } finally {
        this.running = false;
        if (this.activePumpPromise === pumpRun) {
          this.activePumpPromise = null;
        }
        if (
          !this.disposed &&
          !this.yieldPumpToDrain &&
          this.runEpoch === expectedEpoch &&
          this.scheduleTimer === null
        ) {
          const remaining = this.selectNextEligibleClip();
          if (remaining) {
            const waitUntil = this.computeNextRunAtMs(remaining.record, remaining.manual);
            if (waitUntil !== null && waitUntil > this.clock()) {
              this.scheduleTimerAt(waitUntil);
            }
          }
        }
      }
    })();

    this.activePumpPromise = pumpRun;
    return pumpRun;
  }

  private async executeSingleClipWithBudget(
    record: AudioRecoveryRecord,
    manual: boolean,
    deadlineMs: number | null,
  ): Promise<'resolved' | 'skipped' | 'failed_pause'> {
    const expectedEpoch = this.runEpoch;
    const blockId = record.bookmarkBlockId;
    const lectureId = record.lectureId;
    const lockName = `keyleaf:recovery:${buildRecoveryRecordKey(record.userScope, blockId)}`;

    const locked = await this.acquireLock(lockName, async () => {
      if (this.disposed || this.runEpoch !== expectedEpoch) return 'skipped' as const;
      this.lockDeferredUntilByBlockId.delete(blockId);

      // Verify bookmark still exists (on active canvas or compressed-view canonical snapshot)
      // and is NOT Private (fail-closed) before reading WAV / calling AI
      const currentBlocks = this.host.getBlocks(lectureId);
      const canonicalBlocks = this.host.getCanonicalBlocks?.(lectureId) ?? null;
      const bookmark =
        currentBlocks.find((b) => b.id === blockId) ??
        canonicalBlocks?.find((b) => b.id === blockId);
      if (!bookmark || bookmark.status === 'retracted') {
        await this.store.deleteClip(blockId);
        if (this.disposed || this.runEpoch !== expectedEpoch) return 'skipped' as const;
        this.manualPriorityIds.delete(blockId);
        this.advanceBatchCompletion(lectureId, blockId);
        this.notifySnapshotChanged();
        return 'skipped' as const;
      }
      if (this.isBookmarkProtected(lectureId, blockId)) {
        this.manualPriorityIds.delete(blockId);
        this.advanceBatchCompletion(lectureId, blockId);
        this.notifySnapshotChanged();
        return 'skipped' as const;
      }

      const abortController = new AbortController();
      this.activeBlockId = blockId;
      this.activeAbort = abortController;

      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      if (deadlineMs !== null) {
        const remainingMs = Math.max(1, deadlineMs - this.clock());
        deadlineTimer = this.setTimerFn(() => {
          abortController.abort();
        }, remainingMs);
      }

      await this.store.updateMeta(blockId, {
        state: 'retrying',
        updatedAtMs: this.clock(),
      });
      if (this.disposed || this.runEpoch !== expectedEpoch) return 'skipped' as const;
      this.notifySnapshotChanged();

      try {
        const wavBytes = await this.resolveAudioWav(record);
        if (this.disposed || this.runEpoch !== expectedEpoch || abortController.signal.aborted) {
          await this.revertAbortedRetrying(blockId, expectedEpoch);
          return 'skipped' as const;
        }

        if (!wavBytes || wavBytes.byteLength === 0) {
          await this.store.updateMeta(blockId, {
            state: 'audio_unavailable',
            hasDirectWav: false,
            wavByteLength: 0,
            nextAutoRetryAtMs: null,
          });
          if (this.disposed || this.runEpoch !== expectedEpoch) return 'skipped' as const;
          this.manualPriorityIds.delete(blockId);
          this.advanceBatchCompletion(lectureId, blockId);
          this.notifySnapshotChanged();
          return 'skipped' as const;
        }

        if (!hasAudibleSpeechInWav(wavBytes)) {
          await this.handleSilenceResult(
            lectureId,
            blockId,
            record.startMs,
            record.endMs,
            manual,
            expectedEpoch,
          );
          return 'resolved' as const;
        }

        const synthResult = await raceWithAbort(
          this.synthesizeBackfillClip(record, wavBytes, abortController.signal),
          abortController.signal,
        );
        if (
          !synthResult ||
          synthResult.aborted ||
          this.disposed ||
          this.runEpoch !== expectedEpoch ||
          abortController.signal.aborted
        ) {
          await this.revertAbortedRetrying(blockId, expectedEpoch);
          return 'skipped' as const;
        }

        if (
          synthResult.noLectureContent &&
          synthResult.rawCandidates.length === 0 &&
          synthResult.rawAiUpdates.length === 0
        ) {
          await this.handleSilenceResult(
            lectureId,
            blockId,
            record.startMs,
            record.endMs,
            manual,
            expectedEpoch,
          );
          return 'resolved' as const;
        }

        const committed = await this.commitRecoveredCandidates({
          lectureId,
          bookmarkBlockId: blockId,
          startMs: record.startMs,
          endMs: record.endMs,
          rawCandidates: synthResult.rawCandidates,
          rawAiUpdates: synthResult.rawAiUpdates,
          snapshotTargetById: synthResult.snapshotTargetById,
          defaultStatus: synthResult.defaultStatus,
          verbatimTranscript: synthResult.verbatimTranscript,
          manual,
          expectedEpoch,
        });

        if (this.disposed || this.runEpoch !== expectedEpoch || !committed) {
          return 'skipped' as const;
        }
        this.recoveryCooldownUntilMs = 0;
        this.recentRateLimited = false;
        return 'resolved' as const;
      } catch (err) {
        if (this.disposed || this.runEpoch !== expectedEpoch || abortController.signal.aborted) {
          await this.revertAbortedRetrying(blockId, expectedEpoch);
          return 'skipped' as const;
        }
        await this.handleClipAttemptFailure(record, err, manual, expectedEpoch);
        return 'failed_pause' as const;
      } finally {
        if (deadlineTimer !== null) {
          this.clearTimerFn(deadlineTimer);
        }
        if (this.activeAbort === abortController) {
          this.activeAbort = null;
        }
        if (this.activeBlockId === blockId) {
          this.activeBlockId = null;
        }
      }
    });

    if (!locked.acquired) {
      if (this.disposed || this.runEpoch !== expectedEpoch) {
        return 'skipped';
      }
      // Another tab holds the Web Lock for this clip: defer strictly via local tab timer
      // (NEVER overwrite shared IndexedDB clip_meta from a non-lock-holding tab).
      this.manualPriorityIds.delete(blockId);
      this.lockDeferredUntilByBlockId.set(blockId, this.clock() + 5_000);
      return 'failed_pause';
    }
    return locked.value;
  }

  private async revertAbortedRetrying(blockId: string, expectedEpoch: number): Promise<void> {
    if (this.disposed || this.runEpoch !== expectedEpoch) return;
    const latest = this.store.getCachedMeta(blockId);
    if (latest && latest.state === 'retrying') {
      await this.store.updateMeta(blockId, { state: 'queued', updatedAtMs: this.clock() });
      if (this.disposed || this.runEpoch !== expectedEpoch) return;
      this.notifySnapshotChanged();
    }
  }

  private async resolveAudioWav(record: AudioRecoveryRecord): Promise<Uint8Array | null> {
    if (record.hasDirectWav) {
      if (this.isRecordExpired(record)) {
        await this.enforceTtlSweep();
        return null;
      }
      const direct = await this.store.loadClipWav(record.bookmarkBlockId);
      if (direct && direct.byteLength > 0) {
        return direct;
      }
    }

    return this.sliceFallbackAudio({
      lectureId: record.lectureId,
      startMs: record.startMs,
      endMs: record.endMs,
      isLectureOwnedByActiveUser: (id) => this.host.hasLecture(id),
      getLiveAudioSegments: this.host.getLiveAudioSegments
        ? (id) => this.host.getLiveAudioSegments!(id)
        : undefined,
      enableDenoise: this.host.getCapturePreferences().noiseSuppression !== false,
    });
  }

  private async synthesizeBackfillClip(
    record: AudioRecoveryRecord,
    wavBytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<{
    aborted: boolean;
    noLectureContent: boolean;
    verbatimTranscript: string;
    rawCandidates: RawBackfillCandidateInput[];
    rawAiUpdates: RawBackfillAiUpdate[];
    snapshotTargetById: ReadonlyMap<string, NoteBlock>;
    defaultStatus: 'draft' | 'stable';
  }> {
    const lectureId = record.lectureId;
    const defaultStatus: 'draft' | 'stable' =
      this.host.getCaptureState() === 'RECORDING' ? 'draft' : 'stable';
    const protectedBlockIds = this.readProtectedBlockIdsFailClosed(lectureId);
    if (protectedBlockIds === null || protectedBlockIds.has(record.bookmarkBlockId)) {
      return {
        aborted: true,
        noLectureContent: false,
        verbatimTranscript: '',
        rawCandidates: [],
        rawAiUpdates: [],
        snapshotTargetById: new Map(),
        defaultStatus,
      };
    }

    const canonicalBlocks = this.host.getCanonicalBlocks?.(lectureId) ?? null;
    const allBlocks =
      canonicalBlocks && canonicalBlocks.some((b) => b.id === record.bookmarkBlockId)
        ? canonicalBlocks
        : this.host.getBlocks(lectureId);
    const neighbors = selectBackfillNeighbors(allBlocks, record.bookmarkBlockId, protectedBlockIds);
    const snapshotTargetById = new Map<string, NoteBlock>();
    for (const block of neighbors.precedingBlocks) {
      if (neighbors.mutablePrecedingIds.has(block.id)) {
        snapshotTargetById.set(block.id, block);
      }
    }

    const settings = this.host.getInternalSettings();
    const prefs = this.host.getCapturePreferences();
    const glossary = this.host.getLectureGlossary(lectureId);

    if (this.host.isHostedModeActive()) {
      const bridge = this.host.getHostedBridge();
      if (!bridge) {
        throw new Error('Could not reach server. Check the server address or Wi-Fi.');
      }

      const wireExistingBlocks = buildHostedBackfillExistingBlocks(neighbors, protectedBlockIds);
      const transcriptHint = buildHostedBackfillTranscriptHint(
        neighbors,
        record.startMs,
        record.endMs,
        protectedBlockIds,
      );

      const hostedRes = await bridge.synthesizeAudioChunk({
        lectureId,
        wavBytes,
        startMs: record.startMs,
        endMs: record.endMs,
        settings,
        preferences: prefs,
        courseGlossary: glossary,
        transcriptHint,
        existingBlocks: wireExistingBlocks,
        protectedBlockIds,
        nextRevision: this.host.getNextRevision(),
        signal,
      });
      this.host.onHostedFallbackModel?.('fast', hostedRes.fallbackModelUsed);

      const { rawCandidates, rawAiUpdates } = partitionHostedBackfillDeltas(
        hostedRes.deltas,
        neighbors.mutablePrecedingIds,
        defaultStatus,
      );

      return {
        aborted: false,
        noLectureContent: false,
        verbatimTranscript: hostedRes.verbatimTranscript,
        rawCandidates,
        rawAiUpdates,
        snapshotTargetById,
        defaultStatus,
      };
    }

    // BYOK path
    const systemPrompt = buildLiveSystemPrompt(glossary, prefs);
    const { blockIdByAlias } = buildBackfillByokAliases(neighbors);
    const userContext = buildBackfillUserContext({
      neighbors,
      startMs: record.startMs,
      endMs: record.endMs,
    });

    const raw = await this.aiClient.completeAudioChunk(
      settings,
      systemPrompt,
      userContext,
      wavBytes,
    );

    if (!hasExpectedAiPatchKeys(raw.rawContent)) {
      throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
        retryable: true,
      });
    }

    const parsed = parseAiPatchJson(raw.rawContent);
    if (parsed.noLectureContent) {
      return {
        aborted: false,
        noLectureContent: true,
        verbatimTranscript: parsed.verbatimHeard.trim(),
        rawCandidates: [],
        rawAiUpdates: [],
        snapshotTargetById,
        defaultStatus,
      };
    }

    const { rawCandidates, rawAiUpdates } = partitionByokBackfillOps({
      ops: parsed.ops,
      blockIdByAlias,
      mutablePrecedingIds: neighbors.mutablePrecedingIds,
      snapshotTargetById,
      startMs: record.startMs,
      endMs: record.endMs,
      defaultStatus,
    });

    if (rawCandidates.length === 0 && rawAiUpdates.length === 0) {
      const cleanedSpeech = stripBracketedAnnotations(parsed.verbatimHeard).trim();
      const words = cleanedSpeech.split(/[\s.,;:!?"'…—–-]+/).filter((w) => w.length > 0);
      if (words.length >= 5) {
        rawCandidates.push({
          type: 'paragraph',
          contentMd: cleanedSpeech,
          codeLang: null,
          calloutKind: null,
          audioStartMs: record.startMs,
          audioEndMs: record.endMs,
          status: defaultStatus,
        });
      }
    }

    return {
      aborted: false,
      noLectureContent: false,
      verbatimTranscript: parsed.verbatimHeard.trim(),
      rawCandidates,
      rawAiUpdates,
      snapshotTargetById,
      defaultStatus,
    };
  }

  private async handleSilenceResult(
    lectureId: string,
    bookmarkBlockId: string,
    startMs: number,
    endMs: number,
    manual: boolean,
    expectedEpoch: number,
  ): Promise<void> {
    if (this.disposed || this.runEpoch !== expectedEpoch) return;
    if (this.isBookmarkProtected(lectureId, bookmarkBlockId)) {
      await this.revertAbortedRetrying(bookmarkBlockId, expectedEpoch);
      return;
    }

    const freshBlocks = this.host.getBlocks(lectureId);
    const canonicalBlocks = this.host.getCanonicalBlocks?.(lectureId) ?? null;
    const freshBookmark = freshBlocks.find((b) => b.id === bookmarkBlockId);
    const targetBookmark =
      canonicalBlocks?.find((b) => b.id === bookmarkBlockId) ?? freshBookmark;
    const bookmarkRetracted = targetBookmark?.status !== 'user_locked';
    if (freshBookmark && freshBookmark.status !== 'user_locked') {
      this.host.commitBlockDeltas(lectureId, [
        { type: 'retract', blockId: bookmarkBlockId, reason: 'audio_recovery_silence' },
      ]);
    }

    await this.store.deleteClip(bookmarkBlockId);
    if (this.disposed || this.runEpoch !== expectedEpoch) return;
    this.manualPriorityIds.delete(bookmarkBlockId);
    this.advanceBatchCompletion(lectureId, bookmarkBlockId);
    this.cachedSnapshot = null;

    if (manual) {
      this.host.onManualSilenceNotice?.(lectureId, startMs);
    }

    this.emitResolved({
      lectureId,
      bookmarkBlockId,
      startMs,
      endMs,
      insertedBlockIds: [],
      insertedBlocks: [],
      bookmarkRetracted,
      outcome: 'retracted_silence',
      manual,
    });
    this.notifySnapshotChanged();
  }

  private async commitRecoveredCandidates(params: {
    lectureId: string;
    bookmarkBlockId: string;
    startMs: number;
    endMs: number;
    rawCandidates: readonly RawBackfillCandidateInput[];
    rawAiUpdates: readonly RawBackfillAiUpdate[];
    snapshotTargetById: ReadonlyMap<string, NoteBlock>;
    defaultStatus: 'draft' | 'stable';
    verbatimTranscript: string;
    manual: boolean;
    expectedEpoch: number;
  }): Promise<boolean> {
    const {
      lectureId,
      bookmarkBlockId,
      startMs,
      endMs,
      rawCandidates,
      rawAiUpdates,
      snapshotTargetById,
      defaultStatus,
      verbatimTranscript,
      manual,
      expectedEpoch,
    } = params;

    if (this.disposed || this.runEpoch !== expectedEpoch) return false;
    const freshProtectedIds = this.readProtectedBlockIdsFailClosed(lectureId);
    if (freshProtectedIds === null || freshProtectedIds.has(bookmarkBlockId)) {
      await this.revertAbortedRetrying(bookmarkBlockId, expectedEpoch);
      return false;
    }

    const freshBlocks = this.host.getBlocks(lectureId);
    const canonicalBlocks = this.host.getCanonicalBlocks?.(lectureId) ?? null;
    const targetBlocks = this.resolveTargetBlocksForCommit(
      freshBlocks,
      canonicalBlocks,
      bookmarkBlockId,
    );

    // Check bmIdx < 0 FIRST (even when candidates are empty) so mid-flight bookmark deletion aborts ALL updates
    const bmIdx = targetBlocks.findIndex((b) => b.id === bookmarkBlockId);
    const bookmark = bmIdx >= 0 ? targetBlocks[bmIdx]! : null;
    if (!bookmark || bookmark.status === 'retracted') {
      await this.cleanupAbortedClip(lectureId, bookmarkBlockId, expectedEpoch);
      return false;
    }

    const dedupCtx = collectBackfillDedupContext(targetBlocks, bmIdx, freshProtectedIds);
    const freshBlockById = new Map<string, NoteBlock>();
    for (const blk of targetBlocks) {
      freshBlockById.set(blk.id, blk);
    }

    const {
      validatedAiUpdates,
      workingRawCandidates,
      quarantinedPrivateUpdateCount,
      rejectedUnsafeUpdateCount,
    } = processRawAiUpdatesForCommit({
      rawAiUpdates,
      rawCandidates,
      freshBlockById,
      snapshotTargetById,
      dedupCtx,
      freshProtectedIds,
      startMs,
      endMs,
      defaultStatus,
    });

    const normalized = normalizeBackfillResolution({
      rawCandidates: workingRawCandidates,
      allLectureBlocks: targetBlocks,
      bookmarkIndex: bmIdx,
      bookmarkStartMs: startMs,
      bookmarkEndMs: endMs,
      protectedBlockIds: freshProtectedIds,
      defaultStatus,
      preSeededNeighborUpdates: validatedAiUpdates,
    });

    let droppedDuplicateCount = normalized.droppedDuplicateCount;
    if (
      normalized.candidates.length === 0 &&
      normalized.neighborUpdates.length === 0 &&
      droppedDuplicateCount === 0 &&
      quarantinedPrivateUpdateCount === 0 &&
      isVerbatimTranscriptCoveredByNeighbors({
        verbatimTranscript,
        targetBlocks,
        bmIdx,
        startMs,
        endMs,
        freshProtectedIds,
        defaultStatus,
      })
    ) {
      droppedDuplicateCount += 1;
    }

    // Step 5 (#418 2.3 + #421 #2 + #422 #1): never retract bookmark as silence on quarantined Private or rejected rogue updates
    if (
      normalized.candidates.length === 0 &&
      normalized.neighborUpdates.length === 0 &&
      droppedDuplicateCount === 0
    ) {
      if (
        quarantinedPrivateUpdateCount > 0 ||
        (rejectedUnsafeUpdateCount > 0 && hasSubstantiveRecoveredTranscript(verbatimTranscript))
      ) {
        throw new PcAiError('empty_response', 'Recovered note update could not be applied safely.', {
          retryable: true,
        });
      }
      await this.handleSilenceResult(
        lectureId,
        bookmarkBlockId,
        startMs,
        endMs,
        manual,
        expectedEpoch,
      );
      return true;
    }

    const nextRevision = this.host.getNextRevision();
    const nowMs = this.clock();
    const neighborUpdateBlocks = materializeNeighborUpdateBlocks(
      normalized.neighborUpdates,
      freshBlockById,
      freshProtectedIds,
      nextRevision,
      nowMs,
    );

    const bookmarkRetracted = bookmark.status !== 'user_locked';
    let finalDeltas: BlockDelta[];
    let insertedBlocks: NoteBlock[];
    let updatedBlocks: NoteBlock[];

    if (normalized.candidates.length === 0) {
      finalDeltas = neighborUpdateBlocks.map((block) => ({ type: 'update' as const, block }));
      if (bookmarkRetracted) {
        finalDeltas.push({
          type: 'retract',
          blockId: bookmarkBlockId,
          reason: neighborUpdateBlocks.length > 0 ? 'audio_recovery_merged' : 'audio_recovery_deduped',
        });
      }
      insertedBlocks = [];
      updatedBlocks = neighborUpdateBlocks;
    } else {
      const splice = buildPositionalSpliceDeltas({
        allBlocks: targetBlocks,
        bookmarkBlockId,
        candidates: normalized.candidates,
        lectureId,
        nextRevision,
        nowMs,
        protectedBlockIds: freshProtectedIds,
      });
      if (splice.aborted) {
        await this.cleanupAbortedClip(lectureId, bookmarkBlockId, expectedEpoch);
        return false;
      }
      const merged = mergeRebalanceAndNeighborDeltas(neighborUpdateBlocks, splice.deltas);
      finalDeltas = merged.deltas;
      insertedBlocks = splice.insertedBlocks;
      updatedBlocks = merged.allUpdatedBlocks;
    }

    const event: AudioRecoveryResolvedEvent = {
      lectureId,
      bookmarkBlockId,
      startMs,
      endMs,
      insertedBlockIds: insertedBlocks.map((b) => b.id),
      insertedBlocks,
      ...(updatedBlocks.length > 0 ? { updatedBlocks } : {}),
      bookmarkRetracted,
      outcome: 'spliced',
      manual,
      ...(verbatimTranscript ? { verbatimTranscript } : {}),
    };

    // Compressed/non-chronological views intercept late backfill and never mutate compressed canvas
    const intercepted = this.resolvedInterceptor?.(event);
    if (intercepted && intercepted.handledByConsumer) {
      const bm = freshBlocks.find((b) => b.id === bookmarkBlockId);
      if (bm && bm.status !== 'user_locked') {
        this.host.commitBlockDeltas(lectureId, [
          { type: 'retract', blockId: bookmarkBlockId, reason: 'audio_recovery_deferred' },
        ]);
      }
    } else if (targetBlocks === freshBlocks && finalDeltas.length > 0) {
      this.host.commitBlockDeltas(lectureId, finalDeltas);
    }

    await this.store.deleteClip(bookmarkBlockId);
    if (this.disposed || this.runEpoch !== expectedEpoch) return false;
    this.manualPriorityIds.delete(bookmarkBlockId);
    this.advanceBatchCompletion(lectureId, bookmarkBlockId);
    // Invalidate snapshot cache and emitResolved BEFORE notifySnapshotChanged so serialized
    // post-recovery chains (recordLateAudioRecovery -> cleanup) always enqueue in exact order!
    this.cachedSnapshot = null;
    this.emitResolved(event);
    this.notifySnapshotChanged();
    return true;
  }

  private resolveTargetBlocksForCommit(
    freshBlocks: readonly NoteBlock[],
    canonicalBlocks: readonly NoteBlock[] | null,
    bookmarkBlockId: string,
  ): readonly NoteBlock[] {
    if (canonicalBlocks && canonicalBlocks.some((b) => b.id === bookmarkBlockId)) {
      return canonicalBlocks;
    }
    return freshBlocks;
  }

  private async cleanupAbortedClip(
    lectureId: string,
    bookmarkBlockId: string,
    expectedEpoch: number,
  ): Promise<void> {
    await this.store.deleteClip(bookmarkBlockId);
    if (this.disposed || this.runEpoch !== expectedEpoch) return;
    this.manualPriorityIds.delete(bookmarkBlockId);
    this.advanceBatchCompletion(lectureId, bookmarkBlockId);
    this.notifySnapshotChanged();
  }

  private async handleClipAttemptFailure(
    record: AudioRecoveryRecord,
    err: unknown,
    manual: boolean,
    expectedEpoch: number,
  ): Promise<void> {
    if (
      this.disposed ||
      this.runEpoch !== expectedEpoch ||
      record.userScope !== this.store.getUserScope()
    ) {
      return;
    }
    const classified = this.host.classifyError(err) ?? classifyPipelineError(err);
    const category = classifyRecoveryFailureCategory(classified);
    const now = this.clock();
    const fp = this.computeCurrentConfigFingerprint();
    const nextTotal = record.totalAttemptCount + 1;
    const nextAuto = manual ? record.autoAttemptCount : record.autoAttemptCount + 1;

    this.manualPriorityIds.delete(record.bookmarkBlockId);

    if (!classified.retryable || isConfigFailureCategory(category)) {
      const openSettings = classified.openSettingsSuggested || isConfigFailureCategory(category);
      await this.store.updateMeta(record.bookmarkBlockId, {
        state: 'needs_attention',
        failureCategory: category,
        lastErrorMessage: classified.userMessage || record.lastErrorMessage,
        openSettingsSuggested: openSettings,
        autoAttemptCount: nextAuto,
        totalAttemptCount: nextTotal,
        nextAutoRetryAtMs: null,
        configFingerprintAtFailure: fp,
        updatedAtMs: now,
      });
      if (
        this.disposed ||
        this.runEpoch !== expectedEpoch ||
        record.userScope !== this.store.getUserScope()
      ) {
        return;
      }

      // Trip permanent config breaker: pause all matching-scope queued clips together
      if (isConfigFailureCategory(category)) {
        for (const sibling of this.store.listCachedMeta()) {
          if (
            this.disposed ||
            this.runEpoch !== expectedEpoch ||
            record.userScope !== this.store.getUserScope()
          ) {
            return;
          }
          if (sibling.userScope !== record.userScope) continue;
          if (sibling.bookmarkBlockId === record.bookmarkBlockId) continue;
          if (sibling.state !== 'queued') continue;
          await this.store.updateMeta(sibling.bookmarkBlockId, {
            state: 'needs_attention',
            failureCategory: category,
            lastErrorMessage: classified.userMessage || sibling.lastErrorMessage,
            openSettingsSuggested: true,
            nextAutoRetryAtMs: null,
            configFingerprintAtFailure: fp,
            updatedAtMs: now,
          });
          if (this.disposed || this.runEpoch !== expectedEpoch) return;
          this.manualPriorityIds.delete(sibling.bookmarkBlockId);
        }
        this.activeBatch = null;
      }

      this.notifySnapshotChanged();
      return;
    }

    // Transient failure (429 / 503 / network / timeout)
    const backoffMs = computeRecoveryBackoffMs(Math.max(1, nextAuto), classified.retryAfterMs, this.rng);
    const nextRetryAtMs = now + backoffMs;
    this.recoveryCooldownUntilMs = Math.max(this.recoveryCooldownUntilMs, nextRetryAtMs);

    if (category === 'rate_limited' || category === 'service_overloaded') {
      this.lastRateLimitOrOverloadAtMs = now;
      this.recentRateLimited = true;
    }

    const exhaustedAutoBudget = !manual && nextAuto >= RECOVERY_MAX_AUTO_ATTEMPTS;
    await this.store.updateMeta(record.bookmarkBlockId, {
      state: exhaustedAutoBudget ? 'needs_attention' : 'queued',
      failureCategory: category,
      lastErrorMessage: classified.userMessage || record.lastErrorMessage,
      openSettingsSuggested: false,
      autoAttemptCount: nextAuto,
      totalAttemptCount: nextTotal,
      nextAutoRetryAtMs: exhaustedAutoBudget ? null : nextRetryAtMs,
      configFingerprintAtFailure: fp,
      updatedAtMs: now,
    });
    if (
      this.disposed ||
      this.runEpoch !== expectedEpoch ||
      record.userScope !== this.store.getUserScope()
    ) {
      return;
    }

    // Half-open canary failed: push remaining queued siblings past cooldown so we never hammer 429/503
    for (const sibling of this.store.listCachedMeta()) {
      if (
        this.disposed ||
        this.runEpoch !== expectedEpoch ||
        record.userScope !== this.store.getUserScope()
      ) {
        return;
      }
      if (sibling.userScope !== record.userScope) continue;
      if (sibling.bookmarkBlockId === record.bookmarkBlockId || sibling.state !== 'queued') {
        continue;
      }
      if (sibling.nextAutoRetryAtMs === null || sibling.nextAutoRetryAtMs < nextRetryAtMs) {
        await this.store.updateMeta(sibling.bookmarkBlockId, {
          nextAutoRetryAtMs: nextRetryAtMs,
          updatedAtMs: now,
        });
        if (this.disposed || this.runEpoch !== expectedEpoch) return;
      }
      this.manualPriorityIds.delete(sibling.bookmarkBlockId);
    }

    if (this.activeBatch) {
      this.activeBatch = null;
    }
    this.notifySnapshotChanged();
  }

  private advanceBatchCompletion(lectureId: string, blockId: string): void {
    if (!this.activeBatch || this.activeBatch.lectureId !== lectureId) return;
    if (this.activeBatch.targetIds.delete(blockId)) {
      this.activeBatch.completedCount += 1;
    }
    if (this.activeBatch.targetIds.size === 0) {
      this.activeBatch = null;
    }
  }
}
