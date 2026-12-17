import {
  isValidKey,
  needsRebalance,
  SERVER_REBALANCE_THRESHOLD,
} from './fractionalIndex';
import {
  CloudApiError,
  isValidEntityId,
  normalizeUuid,
  VALID_BLOCK_STATUSES,
  VALID_BLOCK_TYPES,
  VALID_CALLOUT_KINDS,
  VALID_CAPTURE_PACES,
  VALID_FINAL_REVIEW_DEPTHS,
  VALID_SUMMARY_STYLES,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type CapturePace,
  type FinalReviewDepth,
  type NoteBlockRecord,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './types';

type SyncActor = 'user' | 'ai_synthesis' | 'system_rebalance';
type ClientSyncActor = 'user' | 'ai_synthesis';

type SyncOpKind =
  | 'upsert_course'
  | 'delete_course'
  | 'upsert_lecture'
  | 'delete_lecture'
  | 'insert_block'
  | 'update_block'
  | 'retract_block'
  | 'replace_block'
  | 'delete_block'
  | 'user_edit_block'
  | 'unlock_block'
  | 'update_preferences'
  | 'rebalance_lecture_keys';

export type SyncOutcome = 'APPLIED' | 'DUPLICATE' | 'CONFLICT' | 'NOT_FOUND' | 'INVALID';

export type SyncConflictReason =
  | 'USER_LOCKED'
  | 'REVISION_MISMATCH'
  | 'BLOCK_ALREADY_EXISTS'
  | 'USER_ACTOR_REQUIRED'
  | 'LECTURE_NOT_FOUND'
  | 'BLOCK_NOT_FOUND'
  | 'INVALID_SORT_KEY'
  | 'INVALID_REPLACEMENT_ID'
  | 'INVALID_PAYLOAD';

interface ReplacementBlockPayload {
  id: string;
  sortKey?: string;
  type?: BlockType;
  contentMd?: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  status?: BlockStatus;
}

export interface SyncOpPayload {
  sortKey?: string;
  type?: BlockType;
  contentMd?: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  status?: BlockStatus | 'RECORDING' | 'PAUSED' | 'COMPLETED';
  supersededBy?: string | null;
  updatedAt?: number;
  replacement?: ReplacementBlockPayload;
  keyMap?: Record<string, string>;
  rebalanceEpoch?: number;
  title?: string;
  colorHex?: string;
  glossaryHint?: string;
  courseId?: string;
  startedAt?: number;
  endedAt?: number | null;
  durationMs?: number;
  audioPath?: string;
  starred?: boolean;
  privateNoteBlockIds?: string[];
  publicNoteBlockIds?: string[];
  summaryStyle?: StudioPreferences['summaryStyle'];
  customSummaryPrompt?: string;
  finalReviewDepth?: StudioPreferences['finalReviewDepth'];
  capturePace?: StudioPreferences['capturePace'];
  micSensitivity?: number;
  noiseSuppression?: boolean;
  autoRecordMeetings?: boolean;
  saveLocalAudioBackup?: boolean;
}

export interface SyncOpInput {
  clientOpId: string;
  lectureId: string;
  entityId: string;
  opKind: Exclude<SyncOpKind, 'rebalance_lecture_keys'>;
  actor: ClientSyncActor;
  baseRevision?: number | null;
  payload: SyncOpPayload;
}

export interface SyncOpRecord {
  serverSeq: number;
  userId: string;
  clientOpId: string;
  lectureId: string;
  entityType: 'course' | 'lecture' | 'note_block' | 'studio_preferences' | 'rebalance';
  entityId: string;
  opKind: SyncOpKind;
  actor: SyncActor;
  baseRevision: number | null;
  resultingRevision: number | null;
  rebalanceEpoch: number | null;
  payload: SyncOpPayload;
  createdAt: number;
}

export interface SyncOpResult {
  clientOpId: string;
  outcome: SyncOutcome;
  serverSeq: number | null;
  revision: number | null;
  conflictReason: SyncConflictReason | null;
  needsRebalance: boolean;
}

export interface PullOpsResult {
  ops: SyncOpRecord[];
  latestSeq: number;
  nextAfterSeq: number;
  hasMore: boolean;
}

export interface RebalanceResult {
  lectureId: string;
  rebalanceEpoch: number;
  serverSeq: number;
  updatedCount: number;
  keyMap: Record<string, string>;
}

export interface LectureRecord {
  id: string;
  userId: string;
  courseId: string;
  title: string;
  status?: 'RECORDING' | 'PAUSED' | 'COMPLETED';
  startedAt?: number;
  endedAt?: number | null;
  durationMs?: number;
  audioPath?: string;
  updatedAt?: number;
  rebalanceEpoch: number;
  deletedAt: number | null;
}

export interface SyncStorageBackend {
  getLecture(userId: string, lectureId: string): Promise<LectureRecord | null>;
  listBlocks(userId: string, lectureId: string): Promise<NoteBlockRecord[]>;
  applyOp(userId: string, op: SyncOpInput): Promise<SyncOpResult>;
  pullOps(userId: string, afterSeq: number, limit: number): Promise<PullOpsResult>;
  rebalanceLecture(userId: string, lectureId: string): Promise<RebalanceResult>;
}

const MAX_PUSH_BATCH_SIZE = 100;
const MAX_PULL_LIMIT = 500;
export const RESERVED_REBALANCE_OP_PREFIX = 'rebalance:';

interface BlockFieldBag {
  type?: unknown;
  status?: unknown;
  calloutKind?: unknown;
  contentMd?: unknown;
  codeLang?: unknown;
  supersededBy?: unknown;
  audioStartMs?: unknown;
  audioEndMs?: unknown;
  updatedAt?: unknown;
}

export function validateOptionalBlockFields(payload: BlockFieldBag): SyncConflictReason | null {
  if (
    payload.type !== undefined &&
    (typeof payload.type !== 'string' || !VALID_BLOCK_TYPES.has(payload.type as BlockType))
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.status !== undefined &&
    (typeof payload.status !== 'string' || !VALID_BLOCK_STATUSES.has(payload.status as BlockStatus))
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.calloutKind !== undefined &&
    payload.calloutKind !== null &&
    (typeof payload.calloutKind !== 'string' ||
      !VALID_CALLOUT_KINDS.has(payload.calloutKind as CalloutKind))
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (payload.contentMd !== undefined && typeof payload.contentMd !== 'string') {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.codeLang !== undefined &&
    payload.codeLang !== null &&
    (typeof payload.codeLang !== 'string' || payload.codeLang.length > 40)
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.supersededBy !== undefined &&
    payload.supersededBy !== null &&
    !isValidEntityId(payload.supersededBy)
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.audioStartMs !== undefined &&
    (typeof payload.audioStartMs !== 'number' ||
      !Number.isSafeInteger(payload.audioStartMs) ||
      payload.audioStartMs < 0)
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.audioEndMs !== undefined &&
    (typeof payload.audioEndMs !== 'number' ||
      !Number.isSafeInteger(payload.audioEndMs) ||
      payload.audioEndMs < 0)
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    typeof payload.audioStartMs === 'number' &&
    typeof payload.audioEndMs === 'number' &&
    payload.audioEndMs < payload.audioStartMs
  ) {
    return 'INVALID_PAYLOAD';
  }
  if (
    payload.updatedAt !== undefined &&
    (typeof payload.updatedAt !== 'number' ||
      !Number.isSafeInteger(payload.updatedAt) ||
      payload.updatedAt < 0)
  ) {
    return 'INVALID_PAYLOAD';
  }
  return null;
}

const VALID_LECTURE_STATUSES: ReadonlySet<string> = new Set(['RECORDING', 'PAUSED', 'COMPLETED']);

export const DEFAULT_STUDIO_PREFERENCES: StudioPreferences = {
  summaryStyle: 'auto',
  customSummaryPrompt: '',
  finalReviewDepth: 'standard',
  capturePace: 'balanced',
  micSensitivity: 50,
  noiseSuppression: true,
  autoRecordMeetings: false,
  saveLocalAudioBackup: true,
};

export function isEntitySyncOpKind(opKind: SyncOpInput['opKind']): boolean {
  return (
    opKind === 'upsert_course' ||
    opKind === 'delete_course' ||
    opKind === 'upsert_lecture' ||
    opKind === 'delete_lecture' ||
    opKind === 'update_preferences'
  );
}

export function makeSyncResult(
  clientOpId: string,
  outcome: SyncOutcome,
  conflictReason: SyncConflictReason | null = null,
  revision: number | null = null,
  serverSeq: number | null = null,
  needsRebalance: boolean = false,
): SyncOpResult {
  return {
    clientOpId,
    outcome,
    serverSeq,
    revision,
    conflictReason,
    needsRebalance,
  };
}

export function resolveOpUpdatedAt(payload: SyncOpPayload, nowMs: number): number {
  return typeof payload.updatedAt === 'number' &&
    Number.isFinite(payload.updatedAt) &&
    payload.updatedAt >= 0
    ? Math.floor(payload.updatedAt)
    : nowMs;
}

export function normalizeCourseUpsertPayload(
  payload: SyncOpPayload,
  existing?: { title: string; colorHex: string; glossaryHint: string },
): {
  title: string;
  colorHex: string;
  glossaryHint: string;
} {
  const title =
    typeof payload.title === 'string' && payload.title.trim().length > 0
      ? payload.title.trim().slice(0, 200)
      : (existing?.title ?? 'Untitled Course');
  const colorHex =
    typeof payload.colorHex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(payload.colorHex)
      ? payload.colorHex
      : (existing?.colorHex ?? '#2563EB');
  const glossaryHint =
    typeof payload.glossaryHint === 'string'
      ? payload.glossaryHint.slice(0, 4000)
      : (existing?.glossaryHint ?? '');
  return { title, colorHex, glossaryHint };
}

export function normalizeLectureUpsertPayload(
  payload: SyncOpPayload,
  nowMs: number,
  existing?: LectureRecord,
): {
  courseId: string;
  title: string;
  status: 'RECORDING' | 'PAUSED' | 'COMPLETED';
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  audioPath: string;
} {
  const courseId =
    typeof payload.courseId === 'string' && isValidEntityId(payload.courseId)
      ? payload.courseId
      : (existing?.courseId ?? 'course-default');
  const title =
    typeof payload.title === 'string' && payload.title.trim().length > 0
      ? payload.title.trim().slice(0, 300)
      : (existing?.title ?? 'Untitled Lecture');
  const status =
    typeof payload.status === 'string' && VALID_LECTURE_STATUSES.has(payload.status)
      ? (payload.status as 'RECORDING' | 'PAUSED' | 'COMPLETED')
      : (existing?.status ?? 'RECORDING');
  const startedAt =
    existing?.startedAt ??
    (typeof payload.startedAt === 'number' && Number.isFinite(payload.startedAt) && payload.startedAt >= 0
      ? Math.floor(payload.startedAt)
      : nowMs);
  const endedAt =
    payload.endedAt === null
      ? null
      : typeof payload.endedAt === 'number' && Number.isFinite(payload.endedAt) && payload.endedAt >= 0
        ? Math.max(startedAt, Math.floor(payload.endedAt))
        : existing?.endedAt !== undefined && existing.endedAt !== null
          ? Math.max(startedAt, existing.endedAt)
          : null;
  const durationMs =
    typeof payload.durationMs === 'number' &&
    Number.isFinite(payload.durationMs) &&
    payload.durationMs >= 0
      ? Math.floor(payload.durationMs)
      : (existing?.durationMs ?? 0);
  const audioPath =
    typeof payload.audioPath === 'string'
      ? payload.audioPath.slice(0, 512)
      : (existing?.audioPath ?? '');
  return { courseId, title, status, startedAt, endedAt, durationMs, audioPath };
}

export function normalizePreferencesPayload(
  payload: SyncOpPayload,
  prev: StudioPreferences = DEFAULT_STUDIO_PREFERENCES,
): StudioPreferences {
  const summaryStyle: NoteSummaryStyle =
    typeof payload.summaryStyle === 'string' &&
    VALID_SUMMARY_STYLES.has(payload.summaryStyle as NoteSummaryStyle)
      ? (payload.summaryStyle as NoteSummaryStyle)
      : prev.summaryStyle;
  const finalReviewDepth: FinalReviewDepth =
    typeof payload.finalReviewDepth === 'string' &&
    VALID_FINAL_REVIEW_DEPTHS.has(payload.finalReviewDepth as FinalReviewDepth)
      ? (payload.finalReviewDepth as FinalReviewDepth)
      : prev.finalReviewDepth;
  const capturePace: CapturePace =
    typeof payload.capturePace === 'string' &&
    VALID_CAPTURE_PACES.has(payload.capturePace as CapturePace)
      ? (payload.capturePace as CapturePace)
      : prev.capturePace;
  const micSensitivity =
    typeof payload.micSensitivity === 'number' && Number.isFinite(payload.micSensitivity)
      ? Math.max(0, Math.min(100, Math.floor(payload.micSensitivity)))
      : prev.micSensitivity;
  return {
    summaryStyle,
    customSummaryPrompt:
      typeof payload.customSummaryPrompt === 'string'
        ? payload.customSummaryPrompt.slice(0, 600)
        : prev.customSummaryPrompt,
    finalReviewDepth,
    capturePace,
    micSensitivity,
    noiseSuppression:
      typeof payload.noiseSuppression === 'boolean'
        ? payload.noiseSuppression
        : prev.noiseSuppression,
    autoRecordMeetings:
      typeof payload.autoRecordMeetings === 'boolean'
        ? payload.autoRecordMeetings
        : prev.autoRecordMeetings,
    saveLocalAudioBackup:
      typeof payload.saveLocalAudioBackup === 'boolean'
        ? payload.saveLocalAudioBackup
        : prev.saveLocalAudioBackup,
  };
}

export function validateExistingBlockMutation(
  op: SyncOpInput,
  existing: NoteBlockRecord | null,
): SyncOpResult | null {
  if (!existing || existing.lectureId !== op.lectureId) {
    return makeSyncResult(op.clientOpId, 'NOT_FOUND', 'BLOCK_NOT_FOUND');
  }
  // Single-source user_locked CAS: AI/synthesis ops NEVER overwrite user_locked blocks.
  if (op.actor === 'ai_synthesis' && existing.status === 'user_locked') {
    return makeSyncResult(op.clientOpId, 'CONFLICT', 'USER_LOCKED', existing.revision);
  }
  if (op.actor !== 'user' && (op.opKind === 'user_edit_block' || op.opKind === 'unlock_block')) {
    return makeSyncResult(op.clientOpId, 'CONFLICT', 'USER_ACTOR_REQUIRED', existing.revision);
  }
  if (
    op.baseRevision !== undefined &&
    op.baseRevision !== null &&
    existing.revision !== op.baseRevision
  ) {
    return makeSyncResult(op.clientOpId, 'CONFLICT', 'REVISION_MISMATCH', existing.revision);
  }
  return null;
}

export function prepareInsertBlock(
  userId: string,
  op: SyncOpInput,
  existing: NoteBlockRecord | null,
  updatedAt: number,
):
  | { error: SyncOpResult }
  | { block: NoteBlockRecord; triggerRebalance: boolean; reviveRetracted: boolean } {
  const sortKey = op.payload.sortKey;
  if (typeof sortKey !== 'string' || !isValidKey(sortKey)) {
    return { error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_SORT_KEY') };
  }
  const canReviveRetracted =
    existing !== null &&
    existing.status === 'retracted' &&
    existing.lectureId === op.lectureId &&
    op.actor === 'user';
  if (existing && !canReviveRetracted) {
    return {
      error: makeSyncResult(op.clientOpId, 'CONFLICT', 'BLOCK_ALREADY_EXISTS', existing.revision),
    };
  }
  let status: BlockStatus =
    (op.payload.status as BlockStatus | undefined) ??
    (op.actor === 'user' ? 'user_locked' : 'draft');
  if (op.actor === 'ai_synthesis' && status === 'user_locked') {
    status = 'draft';
  }
  if (canReviveRetracted && status === 'retracted') {
    status = 'user_locked';
  }
  const audioStartMs = op.payload.audioStartMs ?? 0;
  const audioEndMs = op.payload.audioEndMs ?? audioStartMs;
  const nextRevision = canReviveRetracted && existing ? existing.revision + 1 : 1;
  return {
    block: {
      id: op.entityId,
      userId,
      lectureId: op.lectureId,
      sortKey,
      type: op.payload.type ?? 'paragraph',
      contentMd: op.payload.contentMd ?? '',
      codeLang: op.payload.codeLang ?? null,
      calloutKind: op.payload.calloutKind ?? null,
      audioStartMs,
      audioEndMs,
      status,
      supersededBy: null,
      revision: nextRevision,
      updatedAt,
    },
    triggerRebalance: sortKey.length > SERVER_REBALANCE_THRESHOLD,
    reviveRetracted: canReviveRetracted,
  };
}

export function computeUpdatedBlockState(
  op: SyncOpInput,
  existing: NoteBlockRecord,
  updatedAt: number,
): { error: SyncOpResult } | { nextRevision: number; updated: NoteBlockRecord; triggerRebalance: boolean } {
  const nextSortKey = op.payload.sortKey ?? existing.sortKey;
  if (!isValidKey(nextSortKey)) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_SORT_KEY', existing.revision),
    };
  }
  const nextRevision = existing.revision + 1;
  if (op.opKind === 'retract_block') {
    return {
      nextRevision,
      updated: {
        ...existing,
        status: 'retracted',
        supersededBy: op.payload.supersededBy ?? null,
        revision: nextRevision,
        updatedAt,
      },
      triggerRebalance: false,
    };
  }
  if (op.opKind === 'unlock_block') {
    return {
      nextRevision,
      updated: {
        ...existing,
        status: 'stable',
        revision: nextRevision,
        updatedAt,
      },
      triggerRebalance: false,
    };
  }
  if (op.opKind === 'user_edit_block') {
    return {
      nextRevision,
      updated: {
        ...existing,
        type: op.payload.type ?? existing.type,
        contentMd: op.payload.contentMd ?? existing.contentMd,
        codeLang: op.payload.codeLang !== undefined ? op.payload.codeLang : existing.codeLang,
        calloutKind:
          op.payload.calloutKind !== undefined ? op.payload.calloutKind : existing.calloutKind,
        sortKey: nextSortKey,
        status: 'user_locked',
        revision: nextRevision,
        updatedAt,
      },
      triggerRebalance: nextSortKey.length > SERVER_REBALANCE_THRESHOLD,
    };
  }
  let nextStatus = (op.payload.status as BlockStatus | undefined) ?? existing.status;
  if (op.actor === 'ai_synthesis' && nextStatus === 'user_locked') {
    nextStatus = existing.status;
  }
  const nextAudioStart = op.payload.audioStartMs ?? existing.audioStartMs;
  if (op.payload.audioEndMs !== undefined && op.payload.audioEndMs < nextAudioStart) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_PAYLOAD', existing.revision),
    };
  }
  const nextAudioEnd = Math.max(nextAudioStart, op.payload.audioEndMs ?? existing.audioEndMs);
  return {
    nextRevision,
    updated: {
      ...existing,
      type: op.payload.type ?? existing.type,
      contentMd: op.payload.contentMd ?? existing.contentMd,
      codeLang: op.payload.codeLang !== undefined ? op.payload.codeLang : existing.codeLang,
      calloutKind:
        op.payload.calloutKind !== undefined ? op.payload.calloutKind : existing.calloutKind,
      audioStartMs: nextAudioStart,
      audioEndMs: nextAudioEnd,
      sortKey: nextSortKey,
      status: nextStatus,
      revision: nextRevision,
      updatedAt,
    },
    triggerRebalance: nextSortKey.length > SERVER_REBALANCE_THRESHOLD,
  };
}

export function prepareReplaceBlock(
  userId: string,
  op: SyncOpInput,
  existing: NoteBlockRecord | null,
  replacementExists: boolean,
  updatedAt: number,
):
  | { error: SyncOpResult }
  | { nextRevision: number; replacement: NoteBlockRecord; triggerRebalance: boolean } {
  const casErr = validateExistingBlockMutation(op, existing);
  if (casErr || !existing) {
    return { error: casErr ?? makeSyncResult(op.clientOpId, 'NOT_FOUND', 'BLOCK_NOT_FOUND') };
  }
  const replacement = op.payload.replacement;
  if (
    !replacement ||
    typeof replacement !== 'object' ||
    Array.isArray(replacement) ||
    !isValidEntityId(replacement.id)
  ) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_REPLACEMENT_ID', existing.revision),
    };
  }
  if (replacementExists) {
    return {
      error: makeSyncResult(op.clientOpId, 'CONFLICT', 'BLOCK_ALREADY_EXISTS', existing.revision),
    };
  }
  const replacementSortKey = replacement.sortKey ?? existing.sortKey;
  if (typeof replacementSortKey !== 'string' || !isValidKey(replacementSortKey)) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_SORT_KEY', existing.revision),
    };
  }
  const replacementFieldErr = validateOptionalBlockFields(replacement);
  if (replacementFieldErr) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', replacementFieldErr, existing.revision),
    };
  }
  const nextAudioStart = replacement.audioStartMs ?? existing.audioStartMs;
  if (replacement.audioEndMs !== undefined && replacement.audioEndMs < nextAudioStart) {
    return {
      error: makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_PAYLOAD', existing.revision),
    };
  }
  const nextAudioEnd =
    replacement.audioEndMs !== undefined
      ? replacement.audioEndMs
      : Math.max(nextAudioStart, existing.audioEndMs);
  const replacementStatus: BlockStatus =
    op.actor === 'ai_synthesis'
      ? replacement.status && replacement.status !== 'user_locked'
        ? replacement.status
        : 'stable'
      : (replacement.status ?? 'user_locked');

  return {
    nextRevision: existing.revision + 1,
    replacement: {
      id: replacement.id,
      userId,
      lectureId: op.lectureId,
      sortKey: replacementSortKey,
      type: replacement.type ?? existing.type,
      contentMd: replacement.contentMd ?? '',
      codeLang: replacement.codeLang ?? null,
      calloutKind: replacement.calloutKind ?? null,
      audioStartMs: nextAudioStart,
      audioEndMs: nextAudioEnd,
      status: replacementStatus,
      supersededBy: null,
      revision: 1,
      updatedAt,
    },
    triggerRebalance: replacementSortKey.length > SERVER_REBALANCE_THRESHOLD,
  };
}

const VALID_CLIENT_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'upsert_lecture',
  'delete_lecture',
  'insert_block',
  'update_block',
  'retract_block',
  'replace_block',
  'delete_block',
  'user_edit_block',
  'unlock_block',
  'update_preferences',
]);

const ENTITY_ONLY_OP_KINDS: ReadonlySet<string> = new Set([
  'upsert_course',
  'delete_course',
  'update_preferences',
]);

export class OpLogSyncEngine {
  private readonly backend: SyncStorageBackend;

  constructor(backend: SyncStorageBackend) {
    this.backend = backend;
  }

  getBackend(): SyncStorageBackend {
    return this.backend;
  }

  async pushOps(
    userId: string,
    ops: readonly SyncOpInput[],
  ): Promise<{ results: SyncOpResult[]; shouldRebalanceLectureIds: string[] }> {
    const uid = normalizeUuid(userId);
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_PUSH_BATCH_SIZE) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    const results: SyncOpResult[] = [];
    const rebalanceSet = new Set<string>();

    for (const op of ops) {
      const lectureOptional = op && typeof op === 'object' && ENTITY_ONLY_OP_KINDS.has(op.opKind);
      const lectureValid = lectureOptional
        ? op.lectureId === '' || op.lectureId === undefined || isValidEntityId(op.lectureId)
        : isValidEntityId(op?.lectureId);

      const lectureMatchesEntity =
        (op?.opKind !== 'upsert_lecture' && op?.opKind !== 'delete_lecture') ||
        op.lectureId === op.entityId;

      if (
        !op ||
        typeof op !== 'object' ||
        typeof op.clientOpId !== 'string' ||
        op.clientOpId.length < 1 ||
        op.clientOpId.length > 128 ||
        op.clientOpId.startsWith(RESERVED_REBALANCE_OP_PREFIX) ||
        !lectureValid ||
        !isValidEntityId(op.entityId) ||
        !lectureMatchesEntity ||
        !VALID_CLIENT_OP_KINDS.has(op.opKind) ||
        (op.actor !== 'user' && op.actor !== 'ai_synthesis') ||
        !op.payload ||
        typeof op.payload !== 'object' ||
        Array.isArray(op.payload)
      ) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }

      if (
        op.baseRevision !== undefined &&
        op.baseRevision !== null &&
        (!Number.isInteger(op.baseRevision) || op.baseRevision < 0)
      ) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }

      const normalizedOp: SyncOpInput = {
        ...op,
        lectureId: op.lectureId ?? '',
      };

      const result = await this.backend.applyOp(uid, normalizedOp);
      results.push(result);
      if (result.needsRebalance && normalizedOp.lectureId) {
        rebalanceSet.add(normalizedOp.lectureId);
      }
    }

    return {
      results,
      shouldRebalanceLectureIds: [...rebalanceSet],
    };
  }

  async pullOps(userId: string, afterSeq: number = 0, limit: number = 100): Promise<PullOpsResult> {
    const uid = normalizeUuid(userId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const clampedLimit = Math.min(limit, MAX_PULL_LIMIT);
    return this.backend.pullOps(uid, afterSeq, clampedLimit);
  }

  async rebalanceLecture(userId: string, lectureId: string): Promise<RebalanceResult> {
    const uid = normalizeUuid(userId);
    if (!isValidEntityId(lectureId)) {
      throw new CloudApiError(400, 'INVALID_LECTURE_ID');
    }
    return this.backend.rebalanceLecture(uid, lectureId);
  }

  async inspectLectureNeedsRebalance(userId: string, lectureId: string): Promise<boolean> {
    const uid = normalizeUuid(userId);
    if (!isValidEntityId(lectureId)) {
      throw new CloudApiError(400, 'INVALID_LECTURE_ID');
    }
    const blocks = await this.backend.listBlocks(uid, lectureId);
    return needsRebalance(blocks.map((block) => block.sortKey));
  }
}
