import {
  computeOverviewAnalytics,
  createDefaultSystemConfig,
  isNearQuota,
  paginateArray,
  type AppendAuditLogInput,
  type AppendErrorLogInput,
  type ControlPlaneStore,
  type CreateUserInput,
  type ListAuditLogsQuery,
  type ListCoursesQuery,
  type ListErrorLogsQuery,
  type ListLecturesQuery,
  type ListUsersQuery,
  type ListUsersResult,
  type PatchSystemConfigInput,
  type PatchUserInput,
} from './adminStore';
import {
  isValidKey,
  rebalanceKeys,
  SERVER_REBALANCE_THRESHOLD,
} from './fractionalIndex';
import {
  resolveDefaultModelIds,
  resolveSeedModelsFromEnv,
  sortModelsByPriority,
  type CreateModelInput,
  type PatchModelInput,
} from './modelCatalog';
import {
  RESERVED_REBALANCE_OP_PREFIX,
  validateOptionalBlockFields,
  type LectureRecord,
  type PullOpsResult,
  type RebalanceResult,
  type SyncOpInput,
  type SyncOpPayload,
  type SyncOpRecord,
  type SyncOpResult,
  type SyncStorageBackend,
} from './opLogSync';
import {
  CloudApiError,
  isValidEntityId,
  normalizeEmail,
  normalizeUuid,
  type AccessMode,
  type AdminAuditLogRow,
  type AdminCourseRow,
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewRange,
  type AdminOverviewResponse,
  type AdminUserRecord,
  type AudioObjectRecord,
  type AuditOutcome,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type ErrorSeverity,
  type ModelProvider,
  type ModelRole,
  type ModelTier,
  type NoteBlockRecord,
  type PaginationMeta,
  type ProviderStatusSummary,
  type RateLimitsConfig,
  type ServerErrorLogRow,
  type StoredUserRecord,
  type SystemConfigRecord,
  type SystemFeaturesConfig,
  type UploadCapsConfig,
  type UsageEventInput,
  type UsageEventRecord,
  type UserQuotas,
  type UserRole,
  type UserStatus,
  type WorkerEnv,
} from './types';

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asInt(value: unknown, fallback: number = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

function asFloat(value: unknown, fallback: number = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asNullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

const VALID_LECTURE_STATUSES: ReadonlySet<string> = new Set(['RECORDING', 'PAUSED', 'COMPLETED']);

/**
 * Production Cloudflare D1 (SQLite) implementation of SyncStorageBackend.
 * Mirrors SQL migrations 0001 + 0002 semantics: tenant-scoped queries, idempotent
 * (user_id, client_op_id), user_locked CAS, base-62 sort_key checks, and atomic server rebalance.
 */
export class D1SyncStorageBackend implements SyncStorageBackend {
  private readonly db: D1DatabaseLike;
  private readonly clock: () => number;

  constructor(db: D1DatabaseLike, clock: () => number = () => Date.now()) {
    this.db = db;
    this.clock = clock;
  }

  async getLecture(userId: string, lectureId: string): Promise<LectureRecord | null> {
    const uid = normalizeUuid(userId);
    const row = await this.db
      .prepare(
        `SELECT id, user_id, course_id, title, status, started_at, ended_at, duration_ms,
                audio_path, rebalance_epoch, updated_at, deleted_at
         FROM lectures
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      )
      .bind(uid, lectureId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row['id']),
      userId: String(row['user_id']),
      courseId: String(row['course_id']),
      title: String(row['title']),
      status: String(row['status']) as 'RECORDING' | 'PAUSED' | 'COMPLETED',
      startedAt: asInt(row['started_at']),
      endedAt: asNullableInt(row['ended_at']),
      durationMs: asInt(row['duration_ms']),
      audioPath: String(row['audio_path'] ?? ''),
      rebalanceEpoch: asInt(row['rebalance_epoch']),
      updatedAt: asInt(row['updated_at']),
      deletedAt: asNullableInt(row['deleted_at']),
    };
  }

  async listBlocks(userId: string, lectureId: string): Promise<NoteBlockRecord[]> {
    const uid = normalizeUuid(userId);
    const res = await this.db
      .prepare(
        `SELECT id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind,
                audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
         FROM note_blocks
         WHERE user_id = ? AND lecture_id = ?
         ORDER BY sort_key COLLATE BINARY ASC, id COLLATE BINARY ASC`,
      )
      .bind(uid, lectureId)
      .all<Record<string, unknown>>();

    return res.results.map((r) => ({
      id: String(r['id']),
      userId: String(r['user_id']),
      lectureId: String(r['lecture_id']),
      sortKey: String(r['sort_key']),
      type: String(r['type']) as BlockType,
      contentMd: String(r['content_md'] ?? ''),
      codeLang: r['code_lang'] === null ? null : String(r['code_lang']),
      calloutKind: r['callout_kind'] === null ? null : (String(r['callout_kind']) as CalloutKind),
      audioStartMs: asInt(r['audio_start_ms']),
      audioEndMs: asInt(r['audio_end_ms']),
      status: String(r['status']) as BlockStatus,
      supersededBy: r['superseded_by'] === null ? null : String(r['superseded_by']),
      revision: asInt(r['revision'], 1),
      updatedAt: asInt(r['updated_at']),
    }));
  }

  async applyOp(userId: string, op: SyncOpInput): Promise<SyncOpResult> {
    const uid = normalizeUuid(userId);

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

    // 1. Idempotency lookup
    const dup = await this.db
      .prepare(
        `SELECT server_seq, resulting_revision
         FROM sync_ops
         WHERE user_id = ? AND client_op_id = ?`,
      )
      .bind(uid, op.clientOpId)
      .first<Record<string, unknown>>();

    if (dup) {
      return {
        clientOpId: op.clientOpId,
        outcome: 'DUPLICATE',
        serverSeq: asInt(dup['server_seq']),
        revision: asNullableInt(dup['resulting_revision']),
        conflictReason: null,
        needsRebalance: false,
      };
    }

    const nowMs = this.clock();

    // 2. Entity ops (courses, lectures, studio_preferences)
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

      const stmts: D1PreparedStatementLike[] = [];
      let entityType: SyncOpRecord['entityType'] = 'course';
      let lectureIdForLog: string | null = null;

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
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at, deleted_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
               ON CONFLICT (user_id, id) DO UPDATE SET
                 title = excluded.title,
                 color_hex = excluded.color_hex,
                 glossary_hint = excluded.glossary_hint,
                 updated_at = excluded.updated_at,
                 deleted_at = NULL`,
            )
            .bind(op.entityId, uid, title, colorHex, glossaryHint, nowMs, nowMs),
        );
      } else if (op.opKind === 'delete_course') {
        entityType = 'course';
        stmts.push(
          this.db
            .prepare(`UPDATE courses SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
            .bind(nowMs, nowMs, uid, op.entityId),
        );
      } else if (op.opKind === 'upsert_lecture') {
        entityType = 'lecture';
        lectureIdForLog = op.entityId;
        const courseId =
          typeof op.payload.courseId === 'string' && isValidEntityId(op.payload.courseId)
            ? op.payload.courseId
            : 'course-default';
        const title =
          typeof op.payload.title === 'string' && op.payload.title.trim().length > 0
            ? op.payload.title.trim().slice(0, 300)
            : 'Untitled Lecture';
        const status =
          typeof op.payload.status === 'string' && VALID_LECTURE_STATUSES.has(op.payload.status)
            ? op.payload.status
            : 'RECORDING';
        const startedAt =
          typeof op.payload.startedAt === 'number' && op.payload.startedAt >= 0
            ? Math.floor(op.payload.startedAt)
            : nowMs;
        const endedAt =
          typeof op.payload.endedAt === 'number' && op.payload.endedAt >= startedAt
            ? Math.floor(op.payload.endedAt)
            : null;
        const durationMs =
          typeof op.payload.durationMs === 'number' && op.payload.durationMs >= 0
            ? Math.floor(op.payload.durationMs)
            : 0;
        const audioPath =
          typeof op.payload.audioPath === 'string' ? op.payload.audioPath.slice(0, 512) : '';

        // Ensure parent course exists for tenant FK integrity.
        stmts.push(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at, deleted_at)
               VALUES (?, ?, ?, '#2563EB', '', ?, ?, NULL)`,
            )
            .bind(courseId, uid, courseId === 'course-default' ? 'General Course' : courseId, nowMs, nowMs),
        );
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO lectures (id, user_id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, rebalance_epoch, updated_at, deleted_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)
               ON CONFLICT (user_id, id) DO UPDATE SET
                 title = excluded.title,
                 ended_at = COALESCE(excluded.ended_at, lectures.ended_at),
                 duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE lectures.duration_ms END,
                 audio_path = CASE WHEN excluded.audio_path <> '' THEN excluded.audio_path ELSE lectures.audio_path END,
                 status = excluded.status,
                 updated_at = excluded.updated_at,
                 deleted_at = NULL`,
            )
            .bind(op.entityId, uid, courseId, title, startedAt, endedAt, durationMs, audioPath, status, nowMs),
        );
      } else if (op.opKind === 'delete_lecture') {
        entityType = 'lecture';
        lectureIdForLog = op.entityId;
        stmts.push(
          this.db
            .prepare(`UPDATE lectures SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
            .bind(nowMs, nowMs, uid, op.entityId),
        );
      } else {
        entityType = 'studio_preferences';
        const style = op.payload.summaryStyle ?? 'auto';
        const customPrompt =
          typeof op.payload.customSummaryPrompt === 'string'
            ? op.payload.customSummaryPrompt.slice(0, 600)
            : '';
        const reviewDepth = op.payload.finalReviewDepth ?? 'standard';
        const pace = op.payload.capturePace ?? 'balanced';
        const mic =
          typeof op.payload.micSensitivity === 'number'
            ? Math.max(0, Math.min(100, Math.floor(op.payload.micSensitivity)))
            : 50;
        const noise = op.payload.noiseSuppression === false ? 0 : 1;
        const autoRec = op.payload.autoRecordMeetings === true ? 1 : 0;
        const saveBackup = op.payload.saveLocalAudioBackup === false ? 0 : 1;

        stmts.push(
          this.db
            .prepare(
              `INSERT INTO studio_preferences (user_id, summary_style, custom_summary_prompt, final_review_depth, capture_pace, mic_sensitivity, noise_suppression, auto_record_meetings, save_local_audio_backup, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (user_id) DO UPDATE SET
                 summary_style = excluded.summary_style,
                 custom_summary_prompt = excluded.custom_summary_prompt,
                 final_review_depth = excluded.final_review_depth,
                 capture_pace = excluded.capture_pace,
                 mic_sensitivity = excluded.mic_sensitivity,
                 noise_suppression = excluded.noise_suppression,
                 auto_record_meetings = excluded.auto_record_meetings,
                 save_local_audio_backup = excluded.save_local_audio_backup,
                 updated_at = excluded.updated_at`,
            )
            .bind(uid, style, customPrompt, reviewDepth, pace, mic, noise, autoRec, saveBackup, nowMs),
        );
      }

      stmts.push(
        this.db
          .prepare(
            `INSERT INTO sync_ops (user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind, actor, base_revision, resulting_revision, rebalance_epoch, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
          )
          .bind(
            uid,
            op.clientOpId,
            lectureIdForLog,
            entityType,
            op.entityId,
            op.opKind,
            op.actor,
            JSON.stringify(op.payload),
            nowMs,
          ),
      );

      const batchResults = await this.db.batch(stmts);
      const insertMeta = batchResults[batchResults.length - 1]?.meta;
      let serverSeq = asInt(insertMeta?.last_row_id, 0);
      if (serverSeq <= 0) {
        const fetched = await this.db
          .prepare(`SELECT server_seq FROM sync_ops WHERE user_id = ? AND client_op_id = ?`)
          .bind(uid, op.clientOpId)
          .first<Record<string, unknown>>();
        serverSeq = asInt(fetched?.['server_seq'], 1);
      }

      return {
        clientOpId: op.clientOpId,
        outcome: 'APPLIED',
        serverSeq,
        revision: null,
        conflictReason: null,
        needsRebalance: false,
      };
    }

    // 3. Block ops — verify lecture ownership
    const lecture = await this.getLecture(uid, op.lectureId);
    if (!lecture) {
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

    const existingRow = await this.db
      .prepare(
        `SELECT id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind,
                audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
         FROM note_blocks
         WHERE user_id = ? AND id = ?`,
      )
      .bind(uid, op.entityId)
      .first<Record<string, unknown>>();

    const existing: NoteBlockRecord | null = existingRow
      ? {
          id: String(existingRow['id']),
          userId: String(existingRow['user_id']),
          lectureId: String(existingRow['lecture_id']),
          sortKey: String(existingRow['sort_key']),
          type: String(existingRow['type']) as BlockType,
          contentMd: String(existingRow['content_md'] ?? ''),
          codeLang: existingRow['code_lang'] === null ? null : String(existingRow['code_lang']),
          calloutKind:
            existingRow['callout_kind'] === null
              ? null
              : (String(existingRow['callout_kind']) as CalloutKind),
          audioStartMs: asInt(existingRow['audio_start_ms']),
          audioEndMs: asInt(existingRow['audio_end_ms']),
          status: String(existingRow['status']) as BlockStatus,
          supersededBy:
            existingRow['superseded_by'] === null ? null : String(existingRow['superseded_by']),
          revision: asInt(existingRow['revision'], 1),
          updatedAt: asInt(existingRow['updated_at']),
        }
      : null;

    const stmts: D1PreparedStatementLike[] = [];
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
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO note_blocks (id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind, audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
          )
          .bind(
            op.entityId,
            uid,
            op.lectureId,
            sortKey,
            op.payload.type ?? 'paragraph',
            op.payload.contentMd ?? '',
            op.payload.codeLang ?? null,
            op.payload.calloutKind ?? null,
            audioStartMs,
            audioEndMs,
            status,
            updatedAt,
          ),
      );
      nextRevision = 1;
      triggerRebalance = sortKey.length > SERVER_REBALANCE_THRESHOLD;
    } else if (
      op.opKind === 'update_block' ||
      op.opKind === 'user_edit_block' ||
      op.opKind === 'unlock_block' ||
      op.opKind === 'retract_block' ||
      op.opKind === 'delete_block'
    ) {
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
        stmts.push(
          this.db
            .prepare(`DELETE FROM note_blocks WHERE user_id = ? AND lecture_id = ? AND id = ?`)
            .bind(uid, op.lectureId, op.entityId),
        );
      } else if (op.opKind === 'retract_block') {
        stmts.push(
          this.db
            .prepare(
              `UPDATE note_blocks
               SET status = 'retracted', superseded_by = ?, revision = ?, updated_at = ?
               WHERE user_id = ? AND lecture_id = ? AND id = ?`,
            )
            .bind(op.payload.supersededBy ?? null, nextRevision, updatedAt, uid, op.lectureId, op.entityId),
        );
      } else if (op.opKind === 'unlock_block') {
        stmts.push(
          this.db
            .prepare(
              `UPDATE note_blocks
               SET status = 'stable', revision = ?, updated_at = ?
               WHERE user_id = ? AND lecture_id = ? AND id = ?`,
            )
            .bind(nextRevision, updatedAt, uid, op.lectureId, op.entityId),
        );
      } else if (op.opKind === 'user_edit_block') {
        stmts.push(
          this.db
            .prepare(
              `UPDATE note_blocks
               SET type = ?, content_md = ?, code_lang = ?, callout_kind = ?, sort_key = ?,
                   status = 'user_locked', revision = ?, updated_at = ?
               WHERE user_id = ? AND lecture_id = ? AND id = ?`,
            )
            .bind(
              op.payload.type ?? existing.type,
              op.payload.contentMd ?? existing.contentMd,
              op.payload.codeLang !== undefined ? op.payload.codeLang : existing.codeLang,
              op.payload.calloutKind !== undefined ? op.payload.calloutKind : existing.calloutKind,
              nextSortKey,
              nextRevision,
              updatedAt,
              uid,
              op.lectureId,
              op.entityId,
            ),
        );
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
        stmts.push(
          this.db
            .prepare(
              `UPDATE note_blocks
               SET type = ?, content_md = ?, code_lang = ?, callout_kind = ?, audio_start_ms = ?,
                   audio_end_ms = ?, sort_key = ?, status = ?, revision = ?, updated_at = ?
               WHERE user_id = ? AND lecture_id = ? AND id = ?`,
            )
            .bind(
              op.payload.type ?? existing.type,
              op.payload.contentMd ?? existing.contentMd,
              op.payload.codeLang !== undefined ? op.payload.codeLang : existing.codeLang,
              op.payload.calloutKind !== undefined ? op.payload.calloutKind : existing.calloutKind,
              nextAudioStart,
              nextAudioEnd,
              nextSortKey,
              nextStatus,
              nextRevision,
              updatedAt,
              uid,
              op.lectureId,
              op.entityId,
            ),
        );
        triggerRebalance = nextSortKey.length > SERVER_REBALANCE_THRESHOLD;
      }
    } else if (op.opKind === 'replace_block') {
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
      const existingRep = await this.db
        .prepare(`SELECT id FROM note_blocks WHERE user_id = ? AND id = ?`)
        .bind(uid, replacement.id)
        .first<Record<string, unknown>>();
      if (existingRep) {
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

      const replacementStatus: BlockStatus =
        op.actor === 'ai_synthesis'
          ? replacement.status && replacement.status !== 'user_locked'
            ? replacement.status
            : 'stable'
          : (replacement.status ?? 'user_locked');

      stmts.push(
        this.db
          .prepare(
            `UPDATE note_blocks
             SET status = 'retracted', superseded_by = ?, revision = ?, updated_at = ?
             WHERE user_id = ? AND lecture_id = ? AND id = ?`,
          )
          .bind(replacement.id, nextRevision, updatedAt, uid, op.lectureId, op.entityId),
        this.db
          .prepare(
            `INSERT INTO note_blocks (id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind, audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
          )
          .bind(
            replacement.id,
            uid,
            op.lectureId,
            replacementSortKey,
            replacement.type ?? existing.type,
            replacement.contentMd ?? '',
            replacement.codeLang ?? null,
            replacement.calloutKind ?? null,
            nextAudioStart,
            nextAudioEnd,
            replacementStatus,
            updatedAt,
          ),
      );
      triggerRebalance = replacementSortKey.length > SERVER_REBALANCE_THRESHOLD;
    }

    stmts.push(
      this.db
        .prepare(
          `INSERT INTO sync_ops (user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind, actor, base_revision, resulting_revision, rebalance_epoch, payload_json, created_at)
           VALUES (?, ?, ?, 'note_block', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(
          uid,
          op.clientOpId,
          op.lectureId,
          op.entityId,
          op.opKind,
          op.actor,
          op.baseRevision ?? null,
          nextRevision,
          JSON.stringify(op.payload),
          nowMs,
        ),
    );

    const results = await this.db.batch(stmts);
    const meta = results[results.length - 1]?.meta;
    let serverSeq = asInt(meta?.last_row_id, 0);
    if (serverSeq <= 0) {
      const inserted = await this.db
        .prepare(`SELECT server_seq FROM sync_ops WHERE user_id = ? AND client_op_id = ?`)
        .bind(uid, op.clientOpId)
        .first<Record<string, unknown>>();
      serverSeq = asInt(inserted?.['server_seq'], 1);
    }

    return {
      clientOpId: op.clientOpId,
      outcome: 'APPLIED',
      serverSeq,
      revision: nextRevision,
      conflictReason: null,
      needsRebalance: triggerRebalance,
    };
  }

  async pullOps(userId: string, afterSeq: number, limit: number): Promise<PullOpsResult> {
    const uid = normalizeUuid(userId);
    const res = await this.db
      .prepare(
        `SELECT server_seq, user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind,
                actor, base_revision, resulting_revision, rebalance_epoch, payload_json, created_at
         FROM sync_ops
         WHERE user_id = ? AND server_seq > ?
         ORDER BY server_seq ASC
         LIMIT ?`,
      )
      .bind(uid, afterSeq, limit + 1)
      .all<Record<string, unknown>>();

    const hasMore = res.results.length > limit;
    const rows = hasMore ? res.results.slice(0, limit) : res.results;
    const ops: SyncOpRecord[] = rows.map((r) => ({
      serverSeq: asInt(r['server_seq']),
      userId: String(r['user_id']),
      clientOpId: String(r['client_op_id']),
      lectureId: r['lecture_id'] === null ? '' : String(r['lecture_id']),
      entityType: String(r['entity_type']) as SyncOpRecord['entityType'],
      entityId: String(r['entity_id']),
      opKind: String(r['op_kind']) as SyncOpRecord['opKind'],
      actor: String(r['actor']) as SyncOpRecord['actor'],
      baseRevision: asNullableInt(r['base_revision']),
      resultingRevision: asNullableInt(r['resulting_revision']),
      rebalanceEpoch: asNullableInt(r['rebalance_epoch']),
      payload: safeJsonParse<SyncOpPayload>(r['payload_json'], {}),
      createdAt: asInt(r['created_at']),
    }));
    const latestSeq = ops.length > 0 ? ops[ops.length - 1]!.serverSeq : afterSeq;
    return { ops, latestSeq, hasMore };
  }

  async rebalanceLecture(userId: string, lectureId: string): Promise<RebalanceResult> {
    const uid = normalizeUuid(userId);
    const lecture = await this.getLecture(uid, lectureId);
    if (!lecture) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }

    const ordered = await this.listBlocks(uid, lectureId);
    const freshKeys = rebalanceKeys(ordered.length);
    const keyMap: Record<string, string> = {};
    const nowMs = this.clock();
    const stmts: D1PreparedStatementLike[] = [];

    for (let i = 0; i < ordered.length; i += 1) {
      const block = ordered[i]!;
      const nextKey = freshKeys[i]!;
      keyMap[block.id] = nextKey;
      stmts.push(
        this.db
          .prepare(
            `UPDATE note_blocks SET sort_key = ?, updated_at = ?
             WHERE user_id = ? AND lecture_id = ? AND id = ?`,
          )
          .bind(nextKey, nowMs, uid, lectureId, block.id),
      );
    }

    const nextEpoch = lecture.rebalanceEpoch + 1;
    const clientOpId = `rebalance:${lectureId}:${nextEpoch}`;

    stmts.push(
      this.db
        .prepare(
          `UPDATE lectures SET rebalance_epoch = ?, updated_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(nextEpoch, nowMs, uid, lectureId),
      this.db
        .prepare(
          `INSERT INTO sync_ops (user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind, actor, base_revision, resulting_revision, rebalance_epoch, payload_json, created_at)
           VALUES (?, ?, ?, 'rebalance', ?, 'rebalance_lecture_keys', 'system_rebalance', NULL, NULL, ?, ?, ?)`,
        )
        .bind(
          uid,
          clientOpId,
          lectureId,
          lectureId,
          nextEpoch,
          JSON.stringify({ lectureId, rebalanceEpoch: nextEpoch, keyMap }),
          nowMs,
        ),
    );

    const results = await this.db.batch(stmts);
    const lastMeta = results[results.length - 1]?.meta;
    let serverSeq = asInt(lastMeta?.last_row_id, 0);
    if (serverSeq <= 0) {
      const inserted = await this.db
        .prepare(`SELECT server_seq FROM sync_ops WHERE user_id = ? AND client_op_id = ?`)
        .bind(uid, clientOpId)
        .first<Record<string, unknown>>();
      serverSeq = asInt(inserted?.['server_seq'], 1);
    }

    return {
      lectureId,
      rebalanceEpoch: nextEpoch,
      serverSeq,
      updatedCount: ordered.length,
      keyMap,
    };
  }
}

/**
 * Production Cloudflare D1 (SQLite) implementation of ControlPlaneStore.
 */
export class D1AdminStore implements ControlPlaneStore {
  private readonly db: D1DatabaseLike;
  private readonly env?: Partial<WorkerEnv>;
  private readonly clock: () => number;
  private seeded = false;

  constructor(
    db: D1DatabaseLike,
    options: { env?: Partial<WorkerEnv>; clock?: () => number } = {},
  ) {
    this.db = db;
    this.env = options.env;
    this.clock = options.clock ?? (() => Date.now());
  }

  private async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM ai_models`)
      .first<Record<string, unknown>>();
    if (asInt(countRow?.['cnt'], 0) === 0) {
      const seeds = resolveSeedModelsFromEnv(this.env, this.clock());
      const stmts = seeds.map((m) =>
        this.db
          .prepare(
            `INSERT OR IGNORE INTO ai_models (
              id, display_name, provider, tier, roles_json, enabled, supports_audio, supports_native_ogg,
              supports_streaming, priority, max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
              description, is_default_fast, is_default_deep, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            m.id,
            m.displayName,
            m.provider,
            m.tier,
            JSON.stringify(m.roles),
            m.enabled ? 1 : 0,
            m.supportsAudio ? 1 : 0,
            m.supportsNativeOgg ? 1 : 0,
            m.supportsStreaming ? 1 : 0,
            m.priority,
            m.maxContextTokens,
            m.inputCostPer1mUsd,
            m.outputCostPer1mUsd,
            m.description,
            m.isDefaultFast ? 1 : 0,
            m.isDefaultDeep ? 1 : 0,
            m.createdAt,
            m.updatedAt,
          ),
      );
      if (stmts.length > 0) {
        await this.db.batch(stmts);
      }
    }
    const cfgRow = await this.db
      .prepare(`SELECT id FROM system_config WHERE id = 1`)
      .first<Record<string, unknown>>();
    if (!cfgRow) {
      const def = createDefaultSystemConfig(this.clock());
      await this.db
        .prepare(
          `INSERT OR IGNORE INTO system_config (
            id, cors_allowed_origins_json, allowed_upstream_hosts_json, rate_limits_json,
            default_user_quotas_json, upload_caps_json, features_json, updated_at, updated_by
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .bind(
          JSON.stringify(def.corsAllowedOrigins),
          JSON.stringify(def.allowedUpstreamHosts),
          JSON.stringify(def.rateLimits),
          JSON.stringify(def.defaultUserQuotas),
          JSON.stringify(def.uploadCaps),
          JSON.stringify(def.features),
          def.updatedAt,
        )
        .run();
    }
    this.seeded = true;
  }

  private mapModelRow(
    r: Record<string, unknown>,
    statsMap: ReadonlyMap<string, { requests: number; tokens: number; cost: number }>,
  ): AdminModelRecord {
    const id = String(r['id']);
    const stats = statsMap.get(id);
    return {
      id,
      displayName: String(r['display_name']),
      provider: String(r['provider']) as ModelProvider,
      tier: String(r['tier']) as ModelTier,
      roles: safeJsonParse<ModelRole[]>(r['roles_json'], ['fast', 'deep']),
      enabled: asBool(r['enabled']),
      supportsAudio: asBool(r['supports_audio']),
      supportsNativeOgg: asBool(r['supports_native_ogg']),
      supportsStreaming: asBool(r['supports_streaming']),
      priority: asInt(r['priority'], 100),
      maxContextTokens: asInt(r['max_context_tokens'], 1_048_576),
      inputCostPer1mUsd: asFloat(r['input_cost_per_1m_usd']),
      outputCostPer1mUsd: asFloat(r['output_cost_per_1m_usd']),
      description: String(r['description'] ?? ''),
      isDefaultFast: asBool(r['is_default_fast']),
      isDefaultDeep: asBool(r['is_default_deep']),
      requests30d: stats?.requests ?? 0,
      tokens30d: stats?.tokens ?? 0,
      estimatedCost30dUsd: Math.round((stats?.cost ?? 0) * 10000) / 10000,
      createdAt: asInt(r['created_at']),
      updatedAt: asInt(r['updated_at']),
    };
  }

  private async loadModel30dStats(): Promise<
    Map<string, { requests: number; tokens: number; cost: number }>
  > {
    const cutoff = this.clock() - 30 * 86_400_000;
    const res = await this.db
      .prepare(
        `SELECT model_id,
                COUNT(*) AS reqs,
                COALESCE(SUM(input_tokens + output_tokens), 0) AS toks,
                COALESCE(SUM(estimated_cost_usd), 0) AS cost
         FROM usage_events
         WHERE created_at >= ?
         GROUP BY model_id`,
      )
      .bind(cutoff)
      .all<Record<string, unknown>>();
    const map = new Map<string, { requests: number; tokens: number; cost: number }>();
    for (const r of res.results) {
      map.set(String(r['model_id']), {
        requests: asInt(r['reqs']),
        tokens: asInt(r['toks']),
        cost: asFloat(r['cost']),
      });
    }
    return map;
  }

  async listModels(): Promise<AdminModelRecord[]> {
    await this.ensureSeeded();
    const [rowsRes, statsMap] = await Promise.all([
      this.db
        .prepare(`SELECT * FROM ai_models ORDER BY priority ASC, id ASC`)
        .all<Record<string, unknown>>(),
      this.loadModel30dStats(),
    ]);
    return sortModelsByPriority(rowsRes.results.map((r) => this.mapModelRow(r, statsMap)));
  }

  async getModel(id: string): Promise<AdminModelRecord | null> {
    await this.ensureSeeded();
    const row = await this.db
      .prepare(`SELECT * FROM ai_models WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    if (!row) return null;
    const statsMap = await this.loadModel30dStats();
    return this.mapModelRow(row, statsMap);
  }

  async createModel(input: CreateModelInput): Promise<AdminModelRecord> {
    await this.ensureSeeded();
    const dup = await this.db
      .prepare(`SELECT id FROM ai_models WHERE id = ?`)
      .bind(input.id)
      .first<Record<string, unknown>>();
    if (dup) {
      throw new CloudApiError(409, 'MODEL_DUPLICATE');
    }
    const now = this.clock();
    const stmts: D1PreparedStatementLike[] = [];
    if (input.setAsDefaultFast) {
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_fast = 0`));
    }
    if (input.setAsDefaultDeep) {
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_deep = 0`));
    }
    stmts.push(
      this.db
        .prepare(
          `INSERT INTO ai_models (
            id, display_name, provider, tier, roles_json, enabled, supports_audio, supports_native_ogg,
            supports_streaming, priority, max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
            description, is_default_fast, is_default_deep, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.id,
          input.displayName,
          input.provider,
          input.tier,
          JSON.stringify(input.roles),
          input.enabled ? 1 : 0,
          input.supportsAudio ? 1 : 0,
          input.supportsNativeOgg ? 1 : 0,
          input.supportsStreaming ? 1 : 0,
          input.priority,
          input.maxContextTokens,
          input.inputCostPer1mUsd,
          input.outputCostPer1mUsd,
          input.description,
          input.setAsDefaultFast ? 1 : 0,
          input.setAsDefaultDeep ? 1 : 0,
          now,
          now,
        ),
    );
    await this.db.batch(stmts);
    const created = await this.getModel(input.id);
    if (!created) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return created;
  }

  async updateModel(id: string, patch: PatchModelInput): Promise<AdminModelRecord> {
    await this.ensureSeeded();
    const existing = await this.getModel(id);
    if (!existing) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    if (patch.enabled === false) {
      if (existing.isDefaultFast || existing.isDefaultDeep) {
        throw new CloudApiError(409, 'MODEL_IN_USE');
      }
      const otherEnabled = await this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ai_models WHERE enabled = 1 AND id <> ?`)
        .bind(id)
        .first<Record<string, unknown>>();
      if (asInt(otherEnabled?.['cnt'], 0) === 0) {
        throw new CloudApiError(409, 'MODEL_IN_USE');
      }
    }
    const now = this.clock();
    await this.db
      .prepare(
        `UPDATE ai_models
         SET display_name = ?, provider = ?, tier = ?, roles_json = ?, enabled = ?,
             supports_audio = ?, supports_native_ogg = ?, supports_streaming = ?,
             priority = ?, max_context_tokens = ?, input_cost_per_1m_usd = ?,
             output_cost_per_1m_usd = ?, description = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        patch.displayName ?? existing.displayName,
        patch.provider ?? existing.provider,
        patch.tier ?? existing.tier,
        JSON.stringify(patch.roles ?? existing.roles),
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        (patch.supportsAudio ?? existing.supportsAudio) ? 1 : 0,
        (patch.supportsNativeOgg ?? existing.supportsNativeOgg) ? 1 : 0,
        (patch.supportsStreaming ?? existing.supportsStreaming) ? 1 : 0,
        patch.priority ?? existing.priority,
        patch.maxContextTokens ?? existing.maxContextTokens,
        patch.inputCostPer1mUsd ?? existing.inputCostPer1mUsd,
        patch.outputCostPer1mUsd ?? existing.outputCostPer1mUsd,
        patch.description ?? existing.description,
        now,
        id,
      )
      .run();
    const updated = await this.getModel(id);
    if (!updated) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return updated;
  }

  async setDefaultModel(
    id: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }> {
    await this.ensureSeeded();
    const existing = await this.getModel(id);
    if (!existing) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    const now = this.clock();
    const stmts: D1PreparedStatementLike[] = [];
    if (slot === 'fast' || slot === 'both') {
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_fast = CASE WHEN id = ? THEN 1 ELSE 0 END`).bind(id));
    }
    if (slot === 'deep' || slot === 'both') {
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_deep = CASE WHEN id = ? THEN 1 ELSE 0 END`).bind(id));
    }
    stmts.push(
      this.db
        .prepare(`UPDATE ai_models SET enabled = 1, updated_at = ? WHERE id = ?`)
        .bind(now, id),
    );
    await this.db.batch(stmts);
    const models = await this.listModels();
    const defaults = resolveDefaultModelIds(models);
    const updated = models.find((m) => m.id === id);
    if (!updated) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return { ...defaults, model: updated };
  }

  async deleteModel(id: string): Promise<void> {
    await this.ensureSeeded();
    const existing = await this.getModel(id);
    if (!existing) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    if (existing.isDefaultFast || existing.isDefaultDeep) {
      throw new CloudApiError(409, 'MODEL_IN_USE');
    }
    if (existing.enabled) {
      const otherEnabled = await this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ai_models WHERE enabled = 1 AND id <> ?`)
        .bind(id)
        .first<Record<string, unknown>>();
      if (asInt(otherEnabled?.['cnt'], 0) === 0) {
        throw new CloudApiError(409, 'MODEL_IN_USE');
      }
    }
    await this.db.prepare(`DELETE FROM ai_models WHERE id = ?`).bind(id).run();
  }

  private mapStoredUser(r: Record<string, unknown>): StoredUserRecord {
    return {
      id: String(r['id']),
      email: String(r['email']).toLowerCase(),
      displayName: String(r['display_name'] ?? ''),
      passwordHash: r['password_hash'] === null ? null : String(r['password_hash']),
      role: String(r['role']) as UserRole,
      status: String(r['status']) as UserStatus,
      suspendedReason: r['suspended_reason'] === null ? null : String(r['suspended_reason']),
      accessMode: String(r['access_mode'] ?? 'hosted') as AccessMode,
      monthlyRequestLimit: asInt(r['monthly_request_limit'], 2000),
      monthlyTokenLimit: asInt(r['monthly_token_limit'], 5_000_000),
      r2StorageLimitBytes: asInt(r['r2_storage_limit_bytes'], 1_073_741_824),
      monthlyRequestsUsed: asInt(r['monthly_requests_used']),
      monthlyTokensUsed: asInt(r['monthly_tokens_used']),
      quotaResetAt: asInt(r['quota_reset_at']),
      lastActiveAt: asNullableInt(r['last_active_at']),
      createdAt: asInt(r['created_at']),
      updatedAt: asInt(r['updated_at']),
    };
  }

  private async hydrateAdminUsers(storedList: StoredUserRecord[]): Promise<AdminUserRecord[]> {
    if (storedList.length === 0) return [];
    const cutoff = this.clock() - 30 * 86_400_000;
    const [courseCounts, lectureCounts, storageSums, costSums] = await Promise.all([
      this.db
        .prepare(`SELECT user_id, COUNT(*) AS cnt FROM courses WHERE deleted_at IS NULL GROUP BY user_id`)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT user_id, COUNT(*) AS cnt FROM lectures WHERE deleted_at IS NULL GROUP BY user_id`)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT user_id, COALESCE(SUM(size_bytes), 0) AS total FROM audio_objects GROUP BY user_id`)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT user_id, COALESCE(SUM(estimated_cost_usd), 0) AS total
           FROM usage_events WHERE created_at >= ? GROUP BY user_id`,
        )
        .bind(cutoff)
        .all<Record<string, unknown>>(),
    ]);

    const cMap = new Map(courseCounts.results.map((r) => [String(r['user_id']), asInt(r['cnt'])]));
    const lMap = new Map(lectureCounts.results.map((r) => [String(r['user_id']), asInt(r['cnt'])]));
    const sMap = new Map(storageSums.results.map((r) => [String(r['user_id']), asInt(r['total'])]));
    const costMap = new Map(costSums.results.map((r) => [String(r['user_id']), asFloat(r['total'])]));

    return storedList.map((u) => ({
      id: u.id,
      email: u.email,
      displayName: u.displayName,
      role: u.role,
      status: u.status,
      suspendedReason: u.suspendedReason,
      accessMode: u.accessMode,
      quotas: {
        monthlyRequestLimit: u.monthlyRequestLimit,
        monthlyTokenLimit: u.monthlyTokenLimit,
        r2StorageLimitBytes: u.r2StorageLimitBytes,
      },
      usage: {
        monthlyRequestsUsed: u.monthlyRequestsUsed,
        monthlyTokensUsed: u.monthlyTokensUsed,
        r2StorageUsedBytes: sMap.get(u.id) ?? 0,
        courseCount: cMap.get(u.id) ?? 0,
        lectureCount: lMap.get(u.id) ?? 0,
        estimatedCost30dUsd: Math.round((costMap.get(u.id) ?? 0) * 10000) / 10000,
      },
      quotaResetAt: u.quotaResetAt,
      lastActiveAt: u.lastActiveAt,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    }));
  }

  async listAllAdminUsers(): Promise<AdminUserRecord[]> {
    const res = await this.db
      .prepare(`SELECT * FROM users ORDER BY created_at DESC`)
      .all<Record<string, unknown>>();
    return this.hydrateAdminUsers(res.results.map((r) => this.mapStoredUser(r)));
  }

  async listUsers(query: ListUsersQuery): Promise<ListUsersResult> {
    const all = await this.listAllAdminUsers();

    const summary = {
      totalUsers: all.length,
      activeUsers: all.filter((u) => u.status === 'active').length,
      suspendedUsers: all.filter((u) => u.status === 'suspended').length,
      adminUsers: all.filter((u) => u.role === 'admin').length,
      nearQuotaCount: all.filter((u) => isNearQuota(u)).length,
    };

    const search = query.search?.trim().toLowerCase() ?? '';
    const filtered = all.filter((u) => {
      if (query.role && u.role !== query.role) return false;
      if (query.status && u.status !== query.status) return false;
      if (query.mode && u.accessMode !== query.mode) return false;
      if (search && !`${u.email} ${u.displayName} ${u.id}`.toLowerCase().includes(search)) {
        return false;
      }
      return true;
    });

    const dir = query.order === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      switch (query.sort) {
        case 'email':
          return dir * a.email.localeCompare(b.email);
        case 'lastActiveAt':
          return dir * ((a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0));
        case 'requests':
          return dir * (a.usage.monthlyRequestsUsed - b.usage.monthlyRequestsUsed);
        case 'tokens':
          return dir * (a.usage.monthlyTokensUsed - b.usage.monthlyTokensUsed);
        case 'storage':
          return dir * (a.usage.r2StorageUsedBytes - b.usage.r2StorageUsedBytes);
        default:
          return dir * (a.createdAt - b.createdAt);
      }
    });

    const paged = paginateArray(filtered, query.page, query.pageSize);
    return {
      items: paged.items,
      pagination: paged.pagination,
      summary,
    };
  }

  async getStoredUserById(id: string): Promise<StoredUserRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .bind(id.toLowerCase())
      .first<Record<string, unknown>>();
    return row ? this.mapStoredUser(row) : null;
  }

  async getStoredUserByEmail(email: string): Promise<StoredUserRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM users WHERE lower(email) = lower(?)`)
      .bind(normalizeEmail(email))
      .first<Record<string, unknown>>();
    return row ? this.mapStoredUser(row) : null;
  }

  async getAdminUserById(id: string): Promise<AdminUserRecord | null> {
    const stored = await this.getStoredUserById(id);
    if (!stored) return null;
    const hydrated = await this.hydrateAdminUsers([stored]);
    return hydrated[0] ?? null;
  }

  async getUserDetail(id: string): Promise<{
    user: AdminUserRecord;
    dailyUsage30d: Array<{ bucket: string; requests: number; tokens: number; costUsd: number }>;
    recentLectures: AdminLectureRow[];
  } | null> {
    const user = await this.getAdminUserById(id);
    if (!user) return null;

    const now = this.clock();
    const dayMs = 86_400_000;
    const cutoff = now - 30 * dayMs;
    const eventsRes = await this.db
      .prepare(
        `SELECT input_tokens, output_tokens, estimated_cost_usd, created_at
         FROM usage_events
         WHERE user_id = ? AND created_at >= ?`,
      )
      .bind(user.id, cutoff)
      .all<Record<string, unknown>>();

    const alignedEnd = Math.floor(now / dayMs) * dayMs;
    const dailyMap = new Map<string, { bucket: string; requests: number; tokens: number; costUsd: number }>();
    for (let i = 29; i >= 0; i -= 1) {
      const bucket = new Date(alignedEnd - i * dayMs).toISOString().slice(0, 10);
      dailyMap.set(bucket, { bucket, requests: 0, tokens: 0, costUsd: 0 });
    }
    for (const r of eventsRes.results) {
      const bucket = new Date(asInt(r['created_at'])).toISOString().slice(0, 10);
      const entry = dailyMap.get(bucket);
      if (!entry) continue;
      entry.requests += 1;
      entry.tokens += asInt(r['input_tokens']) + asInt(r['output_tokens']);
      entry.costUsd = Math.round((entry.costUsd + asFloat(r['estimated_cost_usd'])) * 10000) / 10000;
    }

    const recentLectures = (await this.listLectures({ userId: user.id, page: 1, pageSize: 10 })).items;
    return {
      user,
      dailyUsage30d: [...dailyMap.values()],
      recentLectures,
    };
  }

  async createUser(input: CreateUserInput): Promise<StoredUserRecord> {
    const email = normalizeEmail(input.email);
    const dup = await this.getStoredUserByEmail(email);
    if (dup) {
      throw new CloudApiError(409, 'USER_DUPLICATE');
    }
    const cfg = await this.getSystemConfig();
    const now = this.clock();
    const id = (input.id ?? crypto.randomUUID()).toLowerCase();
    const displayName = input.displayName?.trim() || email.split('@')[0] || 'User';
    const role = input.role ?? 'user';
    const status = input.status ?? 'active';
    const accessMode = input.accessMode ?? 'hosted';
    const reqLimit = input.quotas?.monthlyRequestLimit ?? cfg.defaultUserQuotas.monthlyRequestLimit;
    const tokLimit = input.quotas?.monthlyTokenLimit ?? cfg.defaultUserQuotas.monthlyTokenLimit;
    const storLimit = input.quotas?.r2StorageLimitBytes ?? cfg.defaultUserQuotas.r2StorageLimitBytes;

    await this.db
      .prepare(
        `INSERT INTO users (
          id, email, display_name, password_hash, role, status, suspended_reason, access_mode,
          monthly_request_limit, monthly_token_limit, r2_storage_limit_bytes,
          monthly_requests_used, monthly_tokens_used, quota_reset_at, last_active_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, ?, NULL, ?, ?)`,
      )
      .bind(
        id,
        email,
        displayName,
        input.passwordHash ?? null,
        role,
        status,
        accessMode,
        reqLimit,
        tokLimit,
        storLimit,
        now,
        now,
        now,
      )
      .run();

    const created = await this.getStoredUserById(id);
    if (!created) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return created;
  }

  async ensureExternalUser(input: {
    id: string;
    email?: string;
    role?: UserRole;
  }): Promise<StoredUserRecord> {
    const uid = input.id.toLowerCase();
    const existing = await this.getStoredUserById(uid);
    if (existing) {
      if (input.role === 'admin' && existing.role !== 'admin') {
        await this.db
          .prepare(`UPDATE users SET role = 'admin', updated_at = ? WHERE id = ?`)
          .bind(this.clock(), uid)
          .run();
        return { ...existing, role: 'admin' };
      }
      return existing;
    }
    const email = input.email ? normalizeEmail(input.email) : `${uid}@keyleaf.local`;
    return this.createUser({
      id: uid,
      email,
      displayName: email.split('@')[0] || 'User',
      role: input.role ?? 'user',
    });
  }

  async updateUser(id: string, patch: PatchUserInput): Promise<AdminUserRecord> {
    const existing = await this.getStoredUserById(id);
    if (!existing) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    const nextStatus = patch.status ?? existing.status;
    const nextReason =
      nextStatus === 'active'
        ? null
        : patch.suspendedReason !== undefined
          ? patch.suspendedReason
          : existing.suspendedReason;
    await this.db
      .prepare(
        `UPDATE users
         SET display_name = ?, role = ?, status = ?, suspended_reason = ?, access_mode = ?,
             monthly_request_limit = ?, monthly_token_limit = ?, r2_storage_limit_bytes = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        patch.displayName !== undefined ? patch.displayName.trim() : existing.displayName,
        patch.role ?? existing.role,
        nextStatus,
        nextReason,
        patch.accessMode ?? existing.accessMode,
        patch.quotas?.monthlyRequestLimit ?? existing.monthlyRequestLimit,
        patch.quotas?.monthlyTokenLimit ?? existing.monthlyTokenLimit,
        patch.quotas?.r2StorageLimitBytes ?? existing.r2StorageLimitBytes,
        this.clock(),
        existing.id,
      )
      .run();
    const updated = await this.getAdminUserById(existing.id);
    if (!updated) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return updated;
  }

  async resetUserQuota(
    id: string,
    scope: 'requests' | 'tokens' | 'all',
  ): Promise<{ user: AdminUserRecord; resetAt: number }> {
    const existing = await this.getStoredUserById(id);
    if (!existing) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    const now = this.clock();
    const nextReq = scope === 'requests' || scope === 'all' ? 0 : existing.monthlyRequestsUsed;
    const nextTok = scope === 'tokens' || scope === 'all' ? 0 : existing.monthlyTokensUsed;
    await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = ?, monthly_tokens_used = ?, quota_reset_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextReq, nextTok, now, now, existing.id)
      .run();
    const user = await this.getAdminUserById(existing.id);
    if (!user) throw new CloudApiError(500, 'INTERNAL_ERROR');
    return { user, resetAt: now };
  }

  async deleteUser(id: string): Promise<{ deletedLectureIds: string[]; audioKeys: string[] }> {
    const uid = id.toLowerCase();
    const existing = await this.getStoredUserById(uid);
    if (!existing) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    const [lecturesRes, audioRes] = await Promise.all([
      this.db.prepare(`SELECT id FROM lectures WHERE user_id = ?`).bind(uid).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT r2_key FROM audio_objects WHERE user_id = ?`).bind(uid).all<Record<string, unknown>>(),
    ]);
    const deletedLectureIds = lecturesRes.results.map((r) => String(r['id']));
    const audioKeys = audioRes.results.map((r) => String(r['r2_key']));

    await this.db.batch([
      this.db.prepare(`DELETE FROM audio_objects WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM note_blocks WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM sync_ops WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM lectures WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM courses WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM studio_preferences WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM usage_events WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM users WHERE id = ?`).bind(uid),
    ]);

    return { deletedLectureIds, audioKeys };
  }

  async recordUserUsage(
    userId: string,
    delta: { requests: number; tokens: number; nowMs: number },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = monthly_requests_used + ?,
             monthly_tokens_used = monthly_tokens_used + ?,
             last_active_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        Math.max(0, Math.floor(delta.requests)),
        Math.max(0, Math.floor(delta.tokens)),
        delta.nowMs,
        delta.nowMs,
        userId.toLowerCase(),
      )
      .run();
  }

  async listCourses(
    query: ListCoursesQuery,
  ): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    const [coursesRes, lecturesRes, blocksRes, audioRes, usersRes] = await Promise.all([
      this.db.prepare(`SELECT * FROM courses ORDER BY updated_at DESC`).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT id, user_id, course_id, deleted_at FROM lectures`).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT user_id, lecture_id FROM note_blocks`).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT user_id, lecture_id, size_bytes FROM audio_objects`).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT id, email FROM users`).all<Record<string, unknown>>(),
    ]);

    const emailMap = new Map(usersRes.results.map((r) => [String(r['id']), String(r['email'])]));
    const search = query.search?.trim().toLowerCase() ?? '';
    const rows: AdminCourseRow[] = [];

    for (const c of coursesRes.results) {
      const deletedAt = asNullableInt(c['deleted_at']);
      if (!query.includeDeleted && deletedAt !== null) continue;
      const userId = String(c['user_id']);
      if (query.userId && userId !== query.userId.toLowerCase()) continue;
      const courseId = String(c['id']);
      const title = String(c['title']);
      const ownerEmail = emailMap.get(userId) ?? `${userId}@keyleaf.local`;
      if (search && !`${title} ${courseId} ${ownerEmail}`.toLowerCase().includes(search)) continue;

      const lecIds = new Set(
        lecturesRes.results
          .filter(
            (l) =>
              String(l['user_id']) === userId &&
              String(l['course_id']) === courseId &&
              asNullableInt(l['deleted_at']) === null,
          )
          .map((l) => String(l['id'])),
      );
      const blockCount = blocksRes.results.filter(
        (b) => String(b['user_id']) === userId && lecIds.has(String(b['lecture_id'])),
      ).length;
      const audioBytes = audioRes.results
        .filter((a) => String(a['user_id']) === userId && lecIds.has(String(a['lecture_id'])))
        .reduce((sum, a) => sum + asInt(a['size_bytes']), 0);

      rows.push({
        id: courseId,
        userId,
        ownerEmail,
        title,
        colorHex: String(c['color_hex'] ?? '#2563EB'),
        lectureCount: lecIds.size,
        blockCount,
        audioBytes,
        createdAt: asInt(c['created_at']),
        updatedAt: asInt(c['updated_at']),
        deletedAt,
      });
    }

    return paginateArray(rows, query.page, query.pageSize);
  }

  async deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{ deletedLectures: number; audioKeys: string[] }> {
    const uid = normalizeUuid(userId);
    const existing = await this.db
      .prepare(`SELECT id FROM courses WHERE user_id = ? AND id = ?`)
      .bind(uid, courseId)
      .first<Record<string, unknown>>();
    if (!existing) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }
    const lecs = await this.db
      .prepare(`SELECT id FROM lectures WHERE user_id = ? AND course_id = ?`)
      .bind(uid, courseId)
      .all<Record<string, unknown>>();
    const lecIds = lecs.results.map((r) => String(r['id']));
    const audioKeys: string[] = [];
    const stmts: D1PreparedStatementLike[] = [];

    for (const lecId of lecIds) {
      const audioRow = await this.db
        .prepare(`SELECT r2_key FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
        .bind(uid, lecId)
        .first<Record<string, unknown>>();
      if (audioRow) {
        audioKeys.push(String(audioRow['r2_key']));
        stmts.push(
          this.db
            .prepare(`DELETE FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
            .bind(uid, lecId),
        );
      }
      stmts.push(
        this.db.prepare(`DELETE FROM note_blocks WHERE user_id = ? AND lecture_id = ?`).bind(uid, lecId),
      );
    }
    stmts.push(
      this.db.prepare(`DELETE FROM lectures WHERE user_id = ? AND course_id = ?`).bind(uid, courseId),
      this.db.prepare(`DELETE FROM courses WHERE user_id = ? AND id = ?`).bind(uid, courseId),
    );
    await this.db.batch(stmts);
    return { deletedLectures: lecIds.length, audioKeys };
  }

  private async loadLectureRows(query: Partial<ListLecturesQuery> = {}): Promise<AdminLectureRow[]> {
    const [lecturesRes, coursesRes, blocksRes, audioRes, usersRes] = await Promise.all([
      this.db
        .prepare(`SELECT * FROM lectures WHERE deleted_at IS NULL ORDER BY updated_at DESC`)
        .all<Record<string, unknown>>(),
      this.db.prepare(`SELECT id, user_id, title FROM courses`).all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT user_id, lecture_id, status, sort_key FROM note_blocks`)
        .all<Record<string, unknown>>(),
      this.db.prepare(`SELECT * FROM audio_objects`).all<Record<string, unknown>>(),
      this.db.prepare(`SELECT id, email FROM users`).all<Record<string, unknown>>(),
    ]);

    const emailMap = new Map(usersRes.results.map((r) => [String(r['id']), String(r['email'])]));
    const courseMap = new Map(
      coursesRes.results.map((r) => [`${String(r['user_id'])}:${String(r['id'])}`, String(r['title'])]),
    );
    const audioMap = new Map<string, AudioObjectRecord>(
      audioRes.results.map((r) => [
        `${String(r['user_id'])}:${String(r['lecture_id'])}`,
        {
          userId: String(r['user_id']),
          lectureId: String(r['lecture_id']),
          r2Key: String(r['r2_key']),
          sizeBytes: asInt(r['size_bytes']),
          sha256Hex: String(r['sha256_hex']),
          durationMs: asInt(r['duration_ms']),
          createdAt: asInt(r['created_at']),
          updatedAt: asInt(r['updated_at']),
        },
      ]),
    );

    const search = query.search?.trim().toLowerCase() ?? '';
    const rows: AdminLectureRow[] = [];

    for (const l of lecturesRes.results) {
      const userId = String(l['user_id']);
      const lectureId = String(l['id']);
      const courseId = String(l['course_id']);
      const status = String(l['status']) as 'RECORDING' | 'PAUSED' | 'COMPLETED';
      if (query.userId && userId !== query.userId.toLowerCase()) continue;
      if (query.courseId && courseId !== query.courseId) continue;
      if (query.status && status !== query.status) continue;

      const audioObj = audioMap.get(`${userId}:${lectureId}`) ?? null;
      if (query.hasAudio === true && !audioObj) continue;
      if (query.hasAudio === false && audioObj) continue;

      const lecBlocks = blocksRes.results.filter(
        (b) => String(b['user_id']) === userId && String(b['lecture_id']) === lectureId,
      );
      const lockedBlockCount = lecBlocks.filter((b) => String(b['status']) === 'user_locked').length;
      const maxSortKeyLength = lecBlocks.reduce(
        (m, b) => Math.max(m, String(b['sort_key'] ?? '').length),
        0,
      );
      const needsRebalance = maxSortKeyLength > SERVER_REBALANCE_THRESHOLD;
      if (query.needsRebalance === true && !needsRebalance) continue;
      if (query.needsRebalance === false && needsRebalance) continue;

      const ownerEmail = emailMap.get(userId) ?? `${userId}@keyleaf.local`;
      const courseTitle = courseMap.get(`${userId}:${courseId}`) ?? courseId;
      const title = String(l['title']);
      if (search && !`${title} ${lectureId} ${courseTitle} ${ownerEmail}`.toLowerCase().includes(search)) {
        continue;
      }

      rows.push({
        id: lectureId,
        userId,
        ownerEmail,
        courseId,
        courseTitle,
        title,
        status,
        durationMs: asInt(l['duration_ms']),
        blockCount: lecBlocks.length,
        lockedBlockCount,
        rebalanceEpoch: asInt(l['rebalance_epoch']),
        maxSortKeyLength,
        needsRebalance,
        audioObject: audioObj,
        startedAt: asInt(l['started_at']),
        endedAt: asNullableInt(l['ended_at']),
        updatedAt: asInt(l['updated_at']),
        deletedAt: asNullableInt(l['deleted_at']),
      });
    }

    return rows;
  }

  async listAllAdminLectures(): Promise<AdminLectureRow[]> {
    return this.loadLectureRows();
  }

  async listLectures(
    query: ListLecturesQuery,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    const rows = await this.loadLectureRows(query);
    return paginateArray(rows, query.page, query.pageSize);
  }

  async deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ audioKey: string | null }> {
    const uid = normalizeUuid(userId);
    const audioRow = await this.db
      .prepare(`SELECT r2_key FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
      .bind(uid, lectureId)
      .first<Record<string, unknown>>();
    const audioKey = audioRow ? String(audioRow['r2_key']) : null;

    if (audioOnly) {
      if (!audioKey) throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
      await this.db
        .prepare(`DELETE FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
        .bind(uid, lectureId)
        .run();
      return { audioKey };
    }

    const lecRow = await this.db
      .prepare(`SELECT id FROM lectures WHERE user_id = ? AND id = ?`)
      .bind(uid, lectureId)
      .first<Record<string, unknown>>();
    if (!lecRow && !audioKey) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }

    await this.db.batch([
      this.db.prepare(`DELETE FROM audio_objects WHERE user_id = ? AND lecture_id = ?`).bind(uid, lectureId),
      this.db.prepare(`DELETE FROM note_blocks WHERE user_id = ? AND lecture_id = ?`).bind(uid, lectureId),
      this.db.prepare(`DELETE FROM lectures WHERE user_id = ? AND id = ?`).bind(uid, lectureId),
    ]);
    return { audioKey };
  }

  async upsertAudioObject(record: AudioObjectRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audio_objects (user_id, lecture_id, r2_key, size_bytes, sha256_hex, duration_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, lecture_id) DO UPDATE SET
           r2_key = excluded.r2_key,
           size_bytes = excluded.size_bytes,
           sha256_hex = excluded.sha256_hex,
           duration_ms = excluded.duration_ms,
           updated_at = excluded.updated_at`,
      )
      .bind(
        record.userId.toLowerCase(),
        record.lectureId,
        record.r2Key,
        record.sizeBytes,
        record.sha256Hex,
        record.durationMs,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async deleteAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null> {
    const uid = userId.toLowerCase();
    const row = await this.db
      .prepare(`SELECT * FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
      .bind(uid, lectureId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    await this.db
      .prepare(`DELETE FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
      .bind(uid, lectureId)
      .run();
    return {
      userId: String(row['user_id']),
      lectureId: String(row['lecture_id']),
      r2Key: String(row['r2_key']),
      sizeBytes: asInt(row['size_bytes']),
      sha256Hex: String(row['sha256_hex']),
      durationMs: asInt(row['duration_ms']),
      createdAt: asInt(row['created_at']),
      updatedAt: asInt(row['updated_at']),
    };
  }

  async deleteAudioObjectByKey(r2Key: string): Promise<AudioObjectRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM audio_objects WHERE r2_key = ?`)
      .bind(r2Key)
      .first<Record<string, unknown>>();
    if (!row) return null;
    await this.db.prepare(`DELETE FROM audio_objects WHERE r2_key = ?`).bind(r2Key).run();
    return {
      userId: String(row['user_id']),
      lectureId: String(row['lecture_id']),
      r2Key: String(row['r2_key']),
      sizeBytes: asInt(row['size_bytes']),
      sha256Hex: String(row['sha256_hex']),
      durationMs: asInt(row['duration_ms']),
      createdAt: asInt(row['created_at']),
      updatedAt: asInt(row['updated_at']),
    };
  }

  async listAudioObjects(): Promise<AudioObjectRecord[]> {
    const res = await this.db
      .prepare(`SELECT * FROM audio_objects ORDER BY updated_at DESC`)
      .all<Record<string, unknown>>();
    return res.results.map((r) => ({
      userId: String(r['user_id']),
      lectureId: String(r['lecture_id']),
      r2Key: String(r['r2_key']),
      sizeBytes: asInt(r['size_bytes']),
      sha256Hex: String(r['sha256_hex']),
      durationMs: asInt(r['duration_ms']),
      createdAt: asInt(r['created_at']),
      updatedAt: asInt(r['updated_at']),
    }));
  }

  async getUserAudioStorageBytes(userId: string): Promise<number> {
    const row = await this.db
      .prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total FROM audio_objects WHERE user_id = ?`)
      .bind(userId.toLowerCase())
      .first<Record<string, unknown>>();
    return asInt(row?.['total']);
  }

  async recordUsageEvent(event: UsageEventInput): Promise<void> {
    const now = event.createdAt ?? this.clock();
    await this.db
      .prepare(
        `INSERT INTO usage_events (
          user_id, lecture_id, action, provider, model_id, client_mode, status_code,
          latency_ms, input_tokens, output_tokens, estimated_cost_usd, audio_bytes, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        event.userId.toLowerCase(),
        event.lectureId ?? null,
        event.action,
        event.provider,
        event.modelId,
        event.clientMode ?? 'hosted',
        event.statusCode,
        Math.max(0, Math.floor(event.latencyMs)),
        Math.max(0, Math.floor(event.inputTokens)),
        Math.max(0, Math.floor(event.outputTokens)),
        Math.max(0, event.estimatedCostUsd),
        Math.max(0, Math.floor(event.audioBytes ?? 0)),
        event.errorCode ?? null,
        now,
      )
      .run();
  }

  async getOverview(
    range: AdminOverviewRange,
    providerStatus: ProviderStatusSummary[],
    orphanR2Count: number = 0,
  ): Promise<AdminOverviewResponse> {
    await this.ensureSeeded();
    const nowMs = this.clock();
    const maxWindowMs = (range === '90d' ? 180 : range === '30d' ? 60 : range === '7d' ? 14 : 2) * 86_400_000;
    const cutoff = nowMs - maxWindowMs;

    const [models, users, lectures, audioObjects, usageRes, errorsRes] = await Promise.all([
      this.listModels(),
      this.listAllAdminUsers(),
      this.listAllAdminLectures(),
      this.listAudioObjects(),
      this.db
        .prepare(`SELECT * FROM usage_events WHERE created_at >= ? ORDER BY created_at ASC`)
        .bind(cutoff)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT * FROM server_error_logs WHERE created_at >= ? ORDER BY created_at ASC`)
        .bind(cutoff)
        .all<Record<string, unknown>>(),
    ]);

    const usageEvents: UsageEventRecord[] = usageRes.results.map((r) => ({
      id: asInt(r['id']),
      userId: String(r['user_id']),
      lectureId: r['lecture_id'] === null ? null : String(r['lecture_id']),
      action: String(r['action']) as UsageEventRecord['action'],
      provider: String(r['provider']),
      modelId: String(r['model_id']),
      clientMode: String(r['client_mode']) as 'hosted' | 'byok',
      statusCode: asInt(r['status_code'], 200),
      latencyMs: asInt(r['latency_ms']),
      inputTokens: asInt(r['input_tokens']),
      outputTokens: asInt(r['output_tokens']),
      estimatedCostUsd: asFloat(r['estimated_cost_usd']),
      audioBytes: asInt(r['audio_bytes']),
      errorCode: r['error_code'] === null ? null : String(r['error_code']),
      createdAt: asInt(r['created_at']),
    }));

    const errorLogs: ServerErrorLogRow[] = errorsRes.results.map((r) => ({
      id: asInt(r['id']),
      requestId: String(r['request_id']),
      route: String(r['route']),
      method: String(r['method']),
      statusCode: asInt(r['status_code']),
      errorCode: String(r['error_code']),
      severity: String(r['severity']) as ErrorSeverity,
      userId: r['user_id'] === null ? null : String(r['user_id']),
      modelId: r['model_id'] === null ? null : String(r['model_id']),
      latencyMs: asInt(r['latency_ms']),
      summary: String(r['summary'] ?? ''),
      createdAt: asInt(r['created_at']),
    }));

    return computeOverviewAnalytics({
      range,
      nowMs,
      models,
      users,
      lectures,
      audioObjects,
      usageEvents,
      errorLogs,
      providerStatus,
      orphanR2Count,
    });
  }

  async getSystemConfig(): Promise<SystemConfigRecord> {
    await this.ensureSeeded();
    const row = await this.db
      .prepare(`SELECT * FROM system_config WHERE id = 1`)
      .first<Record<string, unknown>>();
    const def = createDefaultSystemConfig(this.clock());
    if (!row) return def;
    return {
      corsAllowedOrigins: safeJsonParse<string[]>(row['cors_allowed_origins_json'], def.corsAllowedOrigins),
      allowedUpstreamHosts: safeJsonParse<string[]>(row['allowed_upstream_hosts_json'], def.allowedUpstreamHosts),
      rateLimits: {
        ...def.rateLimits,
        ...safeJsonParse<Partial<RateLimitsConfig>>(row['rate_limits_json'], {}),
      },
      defaultUserQuotas: {
        ...def.defaultUserQuotas,
        ...safeJsonParse<Partial<UserQuotas>>(row['default_user_quotas_json'], {}),
      },
      uploadCaps: {
        ...def.uploadCaps,
        ...safeJsonParse<Partial<UploadCapsConfig>>(row['upload_caps_json'], {}),
      },
      features: {
        ...def.features,
        ...safeJsonParse<Partial<SystemFeaturesConfig>>(row['features_json'], {}),
      },
      updatedAt: asInt(row['updated_at']),
      updatedBy: row['updated_by'] === null ? null : String(row['updated_by']),
    };
  }

  async updateSystemConfig(
    patch: PatchSystemConfigInput,
    updatedBy: string | null,
  ): Promise<SystemConfigRecord> {
    const current = await this.getSystemConfig();
    const next: SystemConfigRecord = {
      corsAllowedOrigins: patch.corsAllowedOrigins ?? current.corsAllowedOrigins,
      allowedUpstreamHosts: patch.allowedUpstreamHosts ?? current.allowedUpstreamHosts,
      rateLimits: { ...current.rateLimits, ...(patch.rateLimits ?? {}) },
      defaultUserQuotas: { ...current.defaultUserQuotas, ...(patch.defaultUserQuotas ?? {}) },
      uploadCaps: { ...current.uploadCaps, ...(patch.uploadCaps ?? {}) },
      features: { ...current.features, ...(patch.features ?? {}) },
      updatedAt: this.clock(),
      updatedBy,
    };
    await this.db
      .prepare(
        `UPDATE system_config
         SET cors_allowed_origins_json = ?,
             allowed_upstream_hosts_json = ?,
             rate_limits_json = ?,
             default_user_quotas_json = ?,
             upload_caps_json = ?,
             features_json = ?,
             updated_at = ?,
             updated_by = ?
         WHERE id = 1`,
      )
      .bind(
        JSON.stringify(next.corsAllowedOrigins),
        JSON.stringify(next.allowedUpstreamHosts),
        JSON.stringify(next.rateLimits),
        JSON.stringify(next.defaultUserQuotas),
        JSON.stringify(next.uploadCaps),
        JSON.stringify(next.features),
        next.updatedAt,
        next.updatedBy,
      )
      .run();
    return next;
  }

  async appendAuditLog(entry: AppendAuditLogInput): Promise<AdminAuditLogRow> {
    const createdAt = entry.createdAt ?? this.clock();
    const summary = entry.summary.slice(0, 500);
    const res = await this.db
      .prepare(
        `INSERT INTO admin_audit_logs (
          actor_id, actor_email, action, target_type, target_id, outcome, summary,
          before_state_json, after_state_json, source_ip, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.actorId,
        entry.actorEmail,
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.outcome,
        summary,
        entry.beforeState ? JSON.stringify(entry.beforeState) : null,
        entry.afterState ? JSON.stringify(entry.afterState) : null,
        entry.sourceIp ?? '',
        createdAt,
      )
      .run();
    return {
      id: asInt(res.meta?.last_row_id, 1),
      actorId: entry.actorId,
      actorEmail: entry.actorEmail,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      outcome: entry.outcome,
      summary,
      beforeState: entry.beforeState ?? null,
      afterState: entry.afterState ?? null,
      sourceIp: entry.sourceIp ?? '',
      createdAt,
    };
  }

  async listAuditLogs(
    query: ListAuditLogsQuery,
  ): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }> {
    const res = await this.db
      .prepare(`SELECT * FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT 2000`)
      .all<Record<string, unknown>>();
    const search = query.search?.trim().toLowerCase() ?? '';
    const rows: AdminAuditLogRow[] = [];
    for (const r of res.results) {
      const row: AdminAuditLogRow = {
        id: asInt(r['id']),
        actorId: r['actor_id'] === null ? null : String(r['actor_id']),
        actorEmail: String(r['actor_email'] ?? ''),
        action: String(r['action']),
        targetType: String(r['target_type']),
        targetId: String(r['target_id'] ?? ''),
        outcome: String(r['outcome']) as AuditOutcome,
        summary: String(r['summary'] ?? ''),
        beforeState: safeJsonParse<Record<string, unknown> | null>(r['before_state_json'], null),
        afterState: safeJsonParse<Record<string, unknown> | null>(r['after_state_json'], null),
        sourceIp: String(r['source_ip'] ?? ''),
        createdAt: asInt(r['created_at']),
      };
      if (query.action && row.action !== query.action) continue;
      if (query.actorId && row.actorId !== query.actorId.toLowerCase()) continue;
      if (query.targetType && row.targetType !== query.targetType) continue;
      if (query.outcome && row.outcome !== query.outcome) continue;
      if (query.from !== undefined && row.createdAt < query.from) continue;
      if (query.to !== undefined && row.createdAt > query.to) continue;
      if (
        search &&
        !`${row.action} ${row.actorEmail} ${row.targetType} ${row.targetId} ${row.summary}`
          .toLowerCase()
          .includes(search)
      ) {
        continue;
      }
      rows.push(row);
    }
    return paginateArray(rows, query.page, query.pageSize);
  }

  async appendErrorLog(entry: AppendErrorLogInput): Promise<ServerErrorLogRow> {
    const createdAt = entry.createdAt ?? this.clock();
    const summary = entry.summary.slice(0, 300);
    const res = await this.db
      .prepare(
        `INSERT INTO server_error_logs (
          request_id, route, method, status_code, error_code, severity, user_id, model_id, latency_ms, summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.requestId,
        entry.route,
        entry.method,
        entry.statusCode,
        entry.errorCode,
        entry.severity,
        entry.userId ?? null,
        entry.modelId ?? null,
        Math.max(0, Math.floor(entry.latencyMs)),
        summary,
        createdAt,
      )
      .run();
    return {
      id: asInt(res.meta?.last_row_id, 1),
      requestId: entry.requestId,
      route: entry.route,
      method: entry.method,
      statusCode: entry.statusCode,
      errorCode: entry.errorCode,
      severity: entry.severity,
      userId: entry.userId ?? null,
      modelId: entry.modelId ?? null,
      latencyMs: Math.max(0, Math.floor(entry.latencyMs)),
      summary,
      createdAt,
    };
  }

  async listErrorLogs(
    query: ListErrorLogsQuery,
  ): Promise<{ items: ServerErrorLogRow[]; pagination: PaginationMeta }> {
    const res = await this.db
      .prepare(`SELECT * FROM server_error_logs ORDER BY created_at DESC, id DESC LIMIT 2000`)
      .all<Record<string, unknown>>();
    const rows: ServerErrorLogRow[] = [];
    for (const r of res.results) {
      const row: ServerErrorLogRow = {
        id: asInt(r['id']),
        requestId: String(r['request_id']),
        route: String(r['route']),
        method: String(r['method']),
        statusCode: asInt(r['status_code']),
        errorCode: String(r['error_code']),
        severity: String(r['severity']) as ErrorSeverity,
        userId: r['user_id'] === null ? null : String(r['user_id']),
        modelId: r['model_id'] === null ? null : String(r['model_id']),
        latencyMs: asInt(r['latency_ms']),
        summary: String(r['summary'] ?? ''),
        createdAt: asInt(r['created_at']),
      };
      if (query.code && row.errorCode !== query.code) continue;
      if (query.route && !row.route.includes(query.route)) continue;
      if (query.severity && row.severity !== query.severity) continue;
      if (query.from !== undefined && row.createdAt < query.from) continue;
      if (query.to !== undefined && row.createdAt > query.to) continue;
      rows.push(row);
    }
    return paginateArray(rows, query.page, query.pageSize);
  }

  async incrementRateLimitBucket(
    bucketKey: string,
    windowMs: number,
    nowMs: number,
  ): Promise<{ count: number; windowStartMs: number }> {
    const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
    await this.db
      .prepare(
        `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, request_count, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT (bucket_key) DO UPDATE SET
           request_count = CASE
             WHEN rate_limit_buckets.window_start_ms = excluded.window_start_ms
             THEN rate_limit_buckets.request_count + 1
             ELSE 1
           END,
           window_start_ms = excluded.window_start_ms,
           updated_at = excluded.updated_at`,
      )
      .bind(bucketKey, windowStartMs, nowMs)
      .run();

    const row = await this.db
      .prepare(`SELECT request_count, window_start_ms FROM rate_limit_buckets WHERE bucket_key = ?`)
      .bind(bucketKey)
      .first<Record<string, unknown>>();
    return {
      count: asInt(row?.['request_count'], 1),
      windowStartMs: asInt(row?.['window_start_ms'], windowStartMs),
    };
  }
}
