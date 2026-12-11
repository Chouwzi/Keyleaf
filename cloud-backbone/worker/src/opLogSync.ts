import {
  compareKeysAscii,
  isValidKey,
  needsRebalance,
  rebalanceKeys,
  SERVER_REBALANCE_THRESHOLD,
} from './fractionalIndex';
import {
  CloudApiError,
  isValidEntityId,
  normalizeUuid,
  VALID_BLOCK_STATUSES,
  VALID_BLOCK_TYPES,
  VALID_CALLOUT_KINDS,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type CourseRecord,
  type NoteBlockRecord,
  type StudioPreferences,
} from './types';

export type SyncActor = 'user' | 'ai_synthesis' | 'system_rebalance';
export type ClientSyncActor = 'user' | 'ai_synthesis';

export type SyncOpKind =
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

export interface ReplacementBlockPayload {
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

/**
 * In-memory StorageBackend mirroring SQL migrations 0001 + 0002 + 0003 semantics exactly:
 *   - Strict tenant scoping on every lookup and mutation
 *   - Idempotent (userId, clientOpId) deduplication
 *   - Single-source user_locked CAS rejecting AI mutations without modifying rows
 *   - Base-62 FractionalIndex sort_key validation
 *   - Server-only rebalanceLecture bumping rebalanceEpoch and logging RebalanceLectureKeys
 */
export class InMemorySyncStorageBackend implements SyncStorageBackend {
  private readonly courses = new Map<string, CourseRecord>();
  private readonly lectures = new Map<string, LectureRecord>();
  private readonly blocks = new Map<string, NoteBlockRecord>();
  private readonly preferences = new Map<string, StudioPreferences>();
  private readonly ops: SyncOpRecord[] = [];
  private readonly opByUserAndClientId = new Map<string, SyncOpRecord>();
  private nextSeq = 1;
  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  private tenantKey(userId: string, id: string): string {
    return `${userId}:${id}`;
  }

  seedCourse(record: {
    userId: string;
    id: string;
    title?: string;
    colorHex?: string;
    glossaryHint?: string;
  }): CourseRecord {
    const uid = normalizeUuid(record.userId);
    if (!isValidEntityId(record.id)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const now = this.clock();
    const course: CourseRecord = {
      id: record.id,
      userId: uid,
      title: record.title ?? 'General Course',
      colorHex: record.colorHex ?? '#2563EB',
      glossaryHint: record.glossaryHint ?? '',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.courses.set(this.tenantKey(uid, course.id), course);
    return { ...course };
  }

  seedLecture(record: {
    userId: string;
    id: string;
    courseId?: string;
    title?: string;
    status?: 'RECORDING' | 'PAUSED' | 'COMPLETED';
    durationMs?: number;
    rebalanceEpoch?: number;
  }): LectureRecord {
    const uid = normalizeUuid(record.userId);
    if (!isValidEntityId(record.id)) {
      throw new CloudApiError(400, 'INVALID_LECTURE_ID');
    }
    const courseId = record.courseId ?? 'course-default';
    const courseKey = this.tenantKey(uid, courseId);
    const now = this.clock();
    if (!this.courses.has(courseKey)) {
      this.courses.set(courseKey, {
        id: courseId,
        userId: uid,
        title: courseId === 'course-default' ? 'General Course' : courseId,
        colorHex: '#2563EB',
        glossaryHint: '',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    }
    const lecture: LectureRecord = {
      id: record.id,
      userId: uid,
      courseId,
      title: record.title ?? 'Untitled Lecture',
      status: record.status ?? 'RECORDING',
      startedAt: now,
      endedAt: record.status === 'COMPLETED' ? now : null,
      durationMs: record.durationMs ?? 0,
      audioPath: '',
      updatedAt: now,
      rebalanceEpoch: record.rebalanceEpoch ?? 0,
      deletedAt: null,
    };
    this.lectures.set(this.tenantKey(uid, lecture.id), lecture);
    return { ...lecture };
  }

  // Admin / inspection helpers (used by InMemoryAdminStore)
  listAllCourses(includeDeleted: boolean = false): CourseRecord[] {
    const out: CourseRecord[] = [];
    for (const c of this.courses.values()) {
      if (!includeDeleted && c.deletedAt !== null) continue;
      out.push({ ...c });
    }
    return out;
  }

  listAllLectures(includeDeleted: boolean = false): LectureRecord[] {
    const out: LectureRecord[] = [];
    for (const l of this.lectures.values()) {
      if (!includeDeleted && l.deletedAt !== null) continue;
      out.push({ ...l });
    }
    return out;
  }

  listAllBlocks(): NoteBlockRecord[] {
    return [...this.blocks.values()].map((b) => ({ ...b }));
  }

  listAllOps(): SyncOpRecord[] {
    return [...this.ops];
  }

  deleteCourseHard(userId: string, courseId: string): { deletedLectureIds: string[] } {
    const uid = normalizeUuid(userId);
    const key = this.tenantKey(uid, courseId);
    if (!this.courses.has(key)) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }
    this.courses.delete(key);
    const deletedLectureIds: string[] = [];
    for (const [lKey, l] of this.lectures.entries()) {
      if (l.userId === uid && l.courseId === courseId) {
        deletedLectureIds.push(l.id);
        this.lectures.delete(lKey);
      }
    }
    const deletedSet = new Set(deletedLectureIds);
    for (const [bKey, b] of this.blocks.entries()) {
      if (b.userId === uid && deletedSet.has(b.lectureId)) {
        this.blocks.delete(bKey);
      }
    }
    return { deletedLectureIds };
  }

  deleteLectureHard(userId: string, lectureId: string): boolean {
    const uid = normalizeUuid(userId);
    const key = this.tenantKey(uid, lectureId);
    if (!this.lectures.has(key)) {
      return false;
    }
    this.lectures.delete(key);
    for (const [bKey, b] of this.blocks.entries()) {
      if (b.userId === uid && b.lectureId === lectureId) {
        this.blocks.delete(bKey);
      }
    }
    return true;
  }

  deleteUserData(userId: string): { deletedLectureIds: string[] } {
    const uid = normalizeUuid(userId);
    const deletedLectureIds: string[] = [];
    for (const [k, c] of this.courses.entries()) {
      if (c.userId === uid) this.courses.delete(k);
    }
    for (const [k, l] of this.lectures.entries()) {
      if (l.userId === uid) {
        deletedLectureIds.push(l.id);
        this.lectures.delete(k);
      }
    }
    for (const [k, b] of this.blocks.entries()) {
      if (b.userId === uid) this.blocks.delete(k);
    }
    this.preferences.delete(uid);
    return { deletedLectureIds };
  }

  async getLecture(userId: string, lectureId: string): Promise<LectureRecord | null> {
    const found = this.lectures.get(this.tenantKey(userId, lectureId));
    if (!found || found.deletedAt !== null) {
      return null;
    }
    return { ...found };
  }

  async listBlocks(userId: string, lectureId: string): Promise<NoteBlockRecord[]> {
    const rows: NoteBlockRecord[] = [];
    for (const block of this.blocks.values()) {
      if (block.userId === userId && block.lectureId === lectureId) {
        rows.push({ ...block });
      }
    }
    rows.sort((a, b) => compareKeysAscii(a.sortKey, b.sortKey) || compareKeysAscii(a.id, b.id));
    return rows;
  }

  async applyOp(userId: string, op: SyncOpInput): Promise<SyncOpResult> {
    if (op.clientOpId.startsWith(RESERVED_REBALANCE_OP_PREFIX)) {
      return {
        clientOpId: op.clientOpId,
        outcome: 'INVALID',
        serverSeq: null,
        revision: null,
        conflictReason: 'INVALID_PAYLOAD',
        needsRebalance: false,
      };
    }

    const opDedupKey = this.tenantKey(userId, op.clientOpId);
    const duplicate = this.opByUserAndClientId.get(opDedupKey);
    if (duplicate) {
      return {
        clientOpId: op.clientOpId,
        outcome: 'DUPLICATE',
        serverSeq: duplicate.serverSeq,
        revision: duplicate.resultingRevision,
        conflictReason: null,
        needsRebalance: false,
      };
    }

    const nowMs = this.clock();

    // Entity ops: courses, lectures, studio_preferences
    if (
      op.opKind === 'upsert_course' ||
      op.opKind === 'delete_course' ||
      op.opKind === 'upsert_lecture' ||
      op.opKind === 'delete_lecture' ||
      op.opKind === 'update_preferences'
    ) {
      if (op.actor !== 'user') {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: null,
          conflictReason: 'USER_ACTOR_REQUIRED',
          needsRebalance: false,
        };
      }
      let entityType: SyncOpRecord['entityType'] = 'course';
      let lectureId = op.lectureId;
      if (op.opKind === 'upsert_course') {
        entityType = 'course';
        const title =
          typeof op.payload.title === 'string' && op.payload.title.trim().length > 0
            ? op.payload.title.trim().slice(0, 200)
            : 'Untitled Course';
        const colorHex =
          typeof op.payload.colorHex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(op.payload.colorHex)
            ? op.payload.colorHex
            : '#2563EB';
        const glossaryHint =
          typeof op.payload.glossaryHint === 'string' ? op.payload.glossaryHint.slice(0, 4000) : '';
        const existing = this.courses.get(this.tenantKey(userId, op.entityId));
        this.courses.set(this.tenantKey(userId, op.entityId), {
          id: op.entityId,
          userId,
          title,
          colorHex,
          glossaryHint,
          createdAt: existing?.createdAt ?? nowMs,
          updatedAt: nowMs,
          deletedAt: null,
        });
      } else if (op.opKind === 'delete_course') {
        entityType = 'course';
        const existing = this.courses.get(this.tenantKey(userId, op.entityId));
        if (existing) {
          existing.deletedAt = nowMs;
          existing.updatedAt = nowMs;
        }
      } else if (op.opKind === 'upsert_lecture') {
        entityType = 'lecture';
        lectureId = op.entityId;
        const courseId =
          typeof op.payload.courseId === 'string' && isValidEntityId(op.payload.courseId)
            ? op.payload.courseId
            : 'course-default';
        if (!this.courses.has(this.tenantKey(userId, courseId))) {
          this.seedCourse({ userId, id: courseId });
        }
        const existing = this.lectures.get(this.tenantKey(userId, op.entityId));
        const status =
          typeof op.payload.status === 'string' && VALID_LECTURE_STATUSES.has(op.payload.status)
            ? (op.payload.status as 'RECORDING' | 'PAUSED' | 'COMPLETED')
            : (existing?.status ?? 'RECORDING');
        this.lectures.set(this.tenantKey(userId, op.entityId), {
          id: op.entityId,
          userId,
          courseId,
          title:
            typeof op.payload.title === 'string' && op.payload.title.trim().length > 0
              ? op.payload.title.trim().slice(0, 300)
              : (existing?.title ?? 'Untitled Lecture'),
          status,
          startedAt: existing?.startedAt ?? op.payload.startedAt ?? nowMs,
          endedAt: op.payload.endedAt !== undefined ? op.payload.endedAt : (existing?.endedAt ?? null),
          durationMs:
            typeof op.payload.durationMs === 'number' && op.payload.durationMs >= 0
              ? Math.floor(op.payload.durationMs)
              : (existing?.durationMs ?? 0),
          audioPath:
            typeof op.payload.audioPath === 'string'
              ? op.payload.audioPath.slice(0, 512)
              : (existing?.audioPath ?? ''),
          rebalanceEpoch: existing?.rebalanceEpoch ?? 0,
          updatedAt: nowMs,
          deletedAt: null,
        });
      } else if (op.opKind === 'delete_lecture') {
        entityType = 'lecture';
        lectureId = op.entityId;
        const existing = this.lectures.get(this.tenantKey(userId, op.entityId));
        if (existing) {
          existing.deletedAt = nowMs;
          existing.updatedAt = nowMs;
        }
      } else {
        entityType = 'studio_preferences';
        const prev = this.preferences.get(userId) ?? {
          summaryStyle: 'auto',
          customSummaryPrompt: '',
          finalReviewDepth: 'standard',
          capturePace: 'balanced',
          micSensitivity: 50,
          noiseSuppression: true,
          autoRecordMeetings: false,
          saveLocalAudioBackup: true,
        };
        this.preferences.set(userId, {
          summaryStyle: op.payload.summaryStyle ?? prev.summaryStyle,
          customSummaryPrompt:
            typeof op.payload.customSummaryPrompt === 'string'
              ? op.payload.customSummaryPrompt.slice(0, 600)
              : prev.customSummaryPrompt,
          finalReviewDepth: op.payload.finalReviewDepth ?? prev.finalReviewDepth,
          capturePace: op.payload.capturePace ?? prev.capturePace,
          micSensitivity:
            typeof op.payload.micSensitivity === 'number'
              ? Math.max(0, Math.min(100, Math.floor(op.payload.micSensitivity)))
              : prev.micSensitivity,
          noiseSuppression:
            typeof op.payload.noiseSuppression === 'boolean'
              ? op.payload.noiseSuppression
              : prev.noiseSuppression,
          autoRecordMeetings:
            typeof op.payload.autoRecordMeetings === 'boolean'
              ? op.payload.autoRecordMeetings
              : prev.autoRecordMeetings,
          saveLocalAudioBackup:
            typeof op.payload.saveLocalAudioBackup === 'boolean'
              ? op.payload.saveLocalAudioBackup
              : prev.saveLocalAudioBackup,
        });
      }

      const seq = this.nextSeq;
      this.nextSeq += 1;
      const opRecord: SyncOpRecord = {
        serverSeq: seq,
        userId,
        clientOpId: op.clientOpId,
        lectureId,
        entityType,
        entityId: op.entityId,
        opKind: op.opKind,
        actor: op.actor,
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: op.payload,
        createdAt: nowMs,
      };
      this.ops.push(opRecord);
      this.opByUserAndClientId.set(opDedupKey, opRecord);
      return {
        clientOpId: op.clientOpId,
        outcome: 'APPLIED',
        serverSeq: seq,
        revision: null,
        conflictReason: null,
        needsRebalance: false,
      };
    }

    const lecture = this.lectures.get(this.tenantKey(userId, op.lectureId));
    if (!lecture || lecture.deletedAt !== null) {
      return {
        clientOpId: op.clientOpId,
        outcome: 'NOT_FOUND',
        serverSeq: null,
        revision: null,
        conflictReason: 'LECTURE_NOT_FOUND',
        needsRebalance: false,
      };
    }

    const fieldError = validateOptionalBlockFields(op.payload);
    if (fieldError) {
      return {
        clientOpId: op.clientOpId,
        outcome: 'INVALID',
        serverSeq: null,
        revision: null,
        conflictReason: fieldError,
        needsRebalance: false,
      };
    }

    const updatedAt =
      typeof op.payload.updatedAt === 'number' &&
      Number.isFinite(op.payload.updatedAt) &&
      op.payload.updatedAt >= 0
        ? Math.floor(op.payload.updatedAt)
        : nowMs;

    const blockKey = this.tenantKey(userId, op.entityId);
    let nextRevision = 1;
    let triggerRebalance = false;

    if (op.opKind === 'insert_block') {
      const sortKey = op.payload.sortKey;
      if (typeof sortKey !== 'string' || !isValidKey(sortKey)) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: null,
          conflictReason: 'INVALID_SORT_KEY',
          needsRebalance: false,
        };
      }

      const existing = this.blocks.get(blockKey);
      if (existing) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'BLOCK_ALREADY_EXISTS',
          needsRebalance: false,
        };
      }

      let status: BlockStatus =
        (op.payload.status as BlockStatus | undefined) ??
        (op.actor === 'user' ? 'user_locked' : 'draft');
      if (op.actor === 'ai_synthesis' && status === 'user_locked') {
        status = 'draft';
      }

      const audioStartMs = op.payload.audioStartMs ?? 0;
      const audioEndMs = op.payload.audioEndMs ?? audioStartMs;

      const created: NoteBlockRecord = {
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
        revision: 1,
        updatedAt,
      };
      this.blocks.set(blockKey, created);
      nextRevision = 1;
      triggerRebalance = sortKey.length > SERVER_REBALANCE_THRESHOLD;
    } else if (
      op.opKind === 'update_block' ||
      op.opKind === 'user_edit_block' ||
      op.opKind === 'unlock_block' ||
      op.opKind === 'retract_block' ||
      op.opKind === 'delete_block'
    ) {
      const existing = this.blocks.get(blockKey);
      if (!existing || existing.lectureId !== op.lectureId) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'NOT_FOUND',
          serverSeq: null,
          revision: null,
          conflictReason: 'BLOCK_NOT_FOUND',
          needsRebalance: false,
        };
      }

      // Single-source user_locked CAS: AI/synthesis ops NEVER overwrite user_locked blocks.
      if (op.actor === 'ai_synthesis' && existing.status === 'user_locked') {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'USER_LOCKED',
          needsRebalance: false,
        };
      }

      if (op.actor !== 'user' && (op.opKind === 'user_edit_block' || op.opKind === 'unlock_block')) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'USER_ACTOR_REQUIRED',
          needsRebalance: false,
        };
      }

      if (op.baseRevision !== undefined && op.baseRevision !== null && existing.revision !== op.baseRevision) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'REVISION_MISMATCH',
          needsRebalance: false,
        };
      }

      const nextSortKey = op.payload.sortKey ?? existing.sortKey;
      if (!isValidKey(nextSortKey)) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'INVALID_SORT_KEY',
          needsRebalance: false,
        };
      }

      nextRevision = existing.revision + 1;

      if (op.opKind === 'delete_block') {
        this.blocks.delete(blockKey);
      } else if (op.opKind === 'retract_block') {
        this.blocks.set(blockKey, {
          ...existing,
          status: 'retracted',
          supersededBy: op.payload.supersededBy ?? null,
          revision: nextRevision,
          updatedAt,
        });
      } else if (op.opKind === 'unlock_block') {
        this.blocks.set(blockKey, {
          ...existing,
          status: 'stable',
          revision: nextRevision,
          updatedAt,
        });
      } else if (op.opKind === 'user_edit_block') {
        this.blocks.set(blockKey, {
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
        });
        triggerRebalance = nextSortKey.length > SERVER_REBALANCE_THRESHOLD;
      } else {
        let nextStatus = (op.payload.status as BlockStatus | undefined) ?? existing.status;
        if (op.actor === 'ai_synthesis' && nextStatus === 'user_locked') {
          nextStatus = existing.status;
        }
        const nextAudioStart = op.payload.audioStartMs ?? existing.audioStartMs;
        if (op.payload.audioEndMs !== undefined && op.payload.audioEndMs < nextAudioStart) {
          return {
            clientOpId: op.clientOpId,
            outcome: 'INVALID',
            serverSeq: null,
            revision: existing.revision,
            conflictReason: 'INVALID_PAYLOAD',
            needsRebalance: false,
          };
        }
        const nextAudioEnd = Math.max(nextAudioStart, op.payload.audioEndMs ?? existing.audioEndMs);
        this.blocks.set(blockKey, {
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
        });
        triggerRebalance = nextSortKey.length > SERVER_REBALANCE_THRESHOLD;
      }
    } else if (op.opKind === 'replace_block') {
      const existing = this.blocks.get(blockKey);
      if (!existing || existing.lectureId !== op.lectureId) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'NOT_FOUND',
          serverSeq: null,
          revision: null,
          conflictReason: 'BLOCK_NOT_FOUND',
          needsRebalance: false,
        };
      }

      if (op.actor === 'ai_synthesis' && existing.status === 'user_locked') {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'USER_LOCKED',
          needsRebalance: false,
        };
      }

      if (op.baseRevision !== undefined && op.baseRevision !== null && existing.revision !== op.baseRevision) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'REVISION_MISMATCH',
          needsRebalance: false,
        };
      }

      const replacement = op.payload.replacement;
      if (
        !replacement ||
        typeof replacement !== 'object' ||
        Array.isArray(replacement) ||
        !isValidEntityId(replacement.id)
      ) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'INVALID_REPLACEMENT_ID',
          needsRebalance: false,
        };
      }

      const replacementKey = this.tenantKey(userId, replacement.id);
      if (this.blocks.has(replacementKey)) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'CONFLICT',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'BLOCK_ALREADY_EXISTS',
          needsRebalance: false,
        };
      }

      const replacementSortKey = replacement.sortKey ?? existing.sortKey;
      if (typeof replacementSortKey !== 'string' || !isValidKey(replacementSortKey)) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'INVALID_SORT_KEY',
          needsRebalance: false,
        };
      }

      const replacementFieldErr = validateOptionalBlockFields(replacement);
      if (replacementFieldErr) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: replacementFieldErr,
          needsRebalance: false,
        };
      }

      const nextAudioStart = replacement.audioStartMs ?? existing.audioStartMs;
      if (replacement.audioEndMs !== undefined && replacement.audioEndMs < nextAudioStart) {
        return {
          clientOpId: op.clientOpId,
          outcome: 'INVALID',
          serverSeq: null,
          revision: existing.revision,
          conflictReason: 'INVALID_PAYLOAD',
          needsRebalance: false,
        };
      }
      const nextAudioEnd =
        replacement.audioEndMs !== undefined
          ? replacement.audioEndMs
          : Math.max(nextAudioStart, existing.audioEndMs);

      nextRevision = existing.revision + 1;
      this.blocks.set(blockKey, {
        ...existing,
        status: 'retracted',
        supersededBy: replacement.id,
        revision: nextRevision,
        updatedAt,
      });

      const replacementStatus: BlockStatus =
        op.actor === 'ai_synthesis'
          ? replacement.status && replacement.status !== 'user_locked'
            ? replacement.status
            : 'stable'
          : (replacement.status ?? 'user_locked');

      this.blocks.set(replacementKey, {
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
      });
      triggerRebalance = replacementSortKey.length > SERVER_REBALANCE_THRESHOLD;
    }

    const seq = this.nextSeq;
    this.nextSeq += 1;

    const opRecord: SyncOpRecord = {
      serverSeq: seq,
      userId,
      clientOpId: op.clientOpId,
      lectureId: op.lectureId,
      entityType: 'note_block',
      entityId: op.entityId,
      opKind: op.opKind,
      actor: op.actor,
      baseRevision: op.baseRevision ?? null,
      resultingRevision: nextRevision,
      rebalanceEpoch: null,
      payload: op.payload,
      createdAt: nowMs,
    };

    this.ops.push(opRecord);
    this.opByUserAndClientId.set(opDedupKey, opRecord);

    return {
      clientOpId: op.clientOpId,
      outcome: 'APPLIED',
      serverSeq: seq,
      revision: nextRevision,
      conflictReason: null,
      needsRebalance: triggerRebalance,
    };
  }

  async pullOps(userId: string, afterSeq: number, limit: number): Promise<PullOpsResult> {
    const matching = this.ops.filter((op) => op.userId === userId && op.serverSeq > afterSeq);
    const hasMore = matching.length > limit;
    const page = matching.slice(0, limit);
    const latestSeq = page.length > 0 ? page[page.length - 1]!.serverSeq : afterSeq;
    return {
      ops: page,
      latestSeq,
      hasMore,
    };
  }

  async rebalanceLecture(userId: string, lectureId: string): Promise<RebalanceResult> {
    const lectureKey = this.tenantKey(userId, lectureId);
    const lecture = this.lectures.get(lectureKey);
    if (!lecture || lecture.deletedAt !== null) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }

    const ordered = await this.listBlocks(userId, lectureId);
    const freshKeys = rebalanceKeys(ordered.length);
    const keyMap: Record<string, string> = {};
    const nowMs = this.clock();

    for (let i = 0; i < ordered.length; i += 1) {
      const block = ordered[i]!;
      const nextKey = freshKeys[i]!;
      keyMap[block.id] = nextKey;
      const existing = this.blocks.get(this.tenantKey(userId, block.id));
      if (existing) {
        this.blocks.set(this.tenantKey(userId, block.id), {
          ...existing,
          sortKey: nextKey,
          updatedAt: nowMs,
        });
      }
    }

    const nextEpoch = lecture.rebalanceEpoch + 1;
    lecture.rebalanceEpoch = nextEpoch;
    lecture.updatedAt = nowMs;

    const seq = this.nextSeq;
    this.nextSeq += 1;

    const clientOpId = `rebalance:${lectureId}:${nextEpoch}`;
    const opRecord: SyncOpRecord = {
      serverSeq: seq,
      userId,
      clientOpId,
      lectureId,
      entityType: 'rebalance',
      entityId: lectureId,
      opKind: 'rebalance_lecture_keys',
      actor: 'system_rebalance',
      baseRevision: null,
      resultingRevision: null,
      rebalanceEpoch: nextEpoch,
      payload: {
        rebalanceEpoch: nextEpoch,
        keyMap,
      },
      createdAt: nowMs,
    };
    this.ops.push(opRecord);
    this.opByUserAndClientId.set(this.tenantKey(userId, clientOpId), opRecord);

    return {
      lectureId,
      rebalanceEpoch: nextEpoch,
      serverSeq: seq,
      updatedCount: ordered.length,
      keyMap,
    };
  }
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

      if (
        !op ||
        typeof op !== 'object' ||
        typeof op.clientOpId !== 'string' ||
        op.clientOpId.length < 1 ||
        op.clientOpId.length > 128 ||
        op.clientOpId.startsWith(RESERVED_REBALANCE_OP_PREFIX) ||
        !lectureValid ||
        !isValidEntityId(op.entityId) ||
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
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (!Number.isInteger(limit) || limit < 1) {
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
