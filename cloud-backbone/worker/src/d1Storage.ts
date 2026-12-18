import {
  buildOverviewAlerts,
  buildPagination,
  computeDeltaPct,
  createDefaultSystemConfig,
  initEnabledModelUsageMap,
  sortUsageByModel,
  type AppendAuditLogInput,
  type AppendErrorLogInput,
  type ControlPlaneStore,
  type CreateOAuthExchangeCodeInput,
  type CreateStoredProviderKeyInput,
  type CreateUserInput,
  type LinkOAuthIdentityInput,
  type ListAuditLogsQuery,
  type ListCoursesQuery,
  type ListErrorLogsQuery,
  type ListLecturesQuery,
  type ListUsageUsersQuery,
  type ListUsersQuery,
  type ListUsersResult,
  type PatchSystemConfigInput,
  type PatchUserInput,
  type RateLimitBucketIncrementSpec,
  type RateLimitBucketState,
  type RefreshTokenLogoutLookup,
  type RefreshTokenRecord,
  type RotateRefreshTokenParams,
  type RotateRefreshTokenResult,
  type UpdateProviderKeyStatsInput,
  type UpdateStoredProviderKeyInput,
  type UpsertSynthesisCacheInput,
} from './adminStore';
import {
  queryD1UsageSummary,
  queryD1UsageUserDetail,
  queryD1UsageUsers,
} from './d1UsageAnalytics';
import { constantTimeEqual } from './auth';
import { rebalanceKeys, SERVER_REBALANCE_THRESHOLD } from './fractionalIndex';
import {
  resolveDefaultModelIds,
  resolveSeedModelsFromEnv,
  sortModelsByPriority,
  type CreateModelInput,
  type PatchModelInput,
} from './modelCatalog';
import {
  computeUpdatedBlockState,
  DEFAULT_STUDIO_PREFERENCES,
  isEntitySyncOpKind,
  makeSyncResult,
  normalizeCourseUpsertPayload,
  normalizeLectureUpsertPayload,
  normalizePreferencesPayload,
  prepareInsertBlock,
  prepareReplaceBlock,
  RESERVED_REBALANCE_OP_PREFIX,
  resolveOpUpdatedAt,
  validateExistingBlockMutation,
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
import { needsMonthlyQuotaRollover } from './rateLimit';
import {
  AI_USAGE_ACTIONS,
  CloudApiError,
  isPrivateOrBlockedHost,
  isUniqueConstraintError,
  isValidKeyPoolStrategy,
  normalizeEmail,
  normalizeUuid,
  parseCsvAllowlist,
  validateCorsOriginEntry,
  type AccessMode,
  type AdminAuditLogRow,
  type AdminCachePurgeResult,
  type AdminCourseRow,
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewRange,
  type AdminOverviewResponse,
  type AdminUsageSummaryResponse,
  type AdminUsageUserDetailResponse,
  type AdminUsageUsersResponse,
  type AdminUserRecord,
  type AudioObjectRecord,
  type AuditOutcome,
  type BlockStatus,
  type BlockType,
  type CachePurgeScope,
  type CacheableSynthesisAction,
  type CalloutKind,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type ErrorSeverity,
  type KeyPoolStrategy,
  type ModelProvider,
  type ModelRole,
  type ModelTier,
  type NoteBlockRecord,
  type OAuthIdentityRecord,
  type OAuthProviderId,
  type PaginationMeta,
  type ProviderKeyStatus,
  type ProviderStatusSummary,
  type RateLimitsConfig,
  type RuntimeCacheStatsSnapshot,
  type ServerErrorLogRow,
  type StoredProviderKeyRecord,
  type StoredUserRecord,
  type SynthesisCacheEntry,
  type SystemConfigRecord,
  type SystemFeaturesConfig,
  type UploadCapsConfig,
  type UsageEventInput,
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

function asNullableFloat(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function escapeSqlLike(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

function mapNoteBlockRow(r: Record<string, unknown>): NoteBlockRecord {
  return {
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
  };
}

function mapAudioObjectRow(r: Record<string, unknown>): AudioObjectRecord {
  return {
    userId: String(r['user_id']),
    lectureId: String(r['lecture_id']),
    r2Key: String(r['r2_key']),
    sizeBytes: asInt(r['size_bytes']),
    sha256Hex: String(r['sha256_hex']),
    durationMs: asInt(r['duration_ms']),
    createdAt: asInt(r['created_at']),
    updatedAt: asInt(r['updated_at']),
  };
}

function mapAuditLogRow(r: Record<string, unknown>): AdminAuditLogRow {
  return {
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
}

function mapErrorLogRow(r: Record<string, unknown>): ServerErrorLogRow {
  return {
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
}

function mapProviderKeyRow(r: Record<string, unknown>): StoredProviderKeyRecord {
  return {
    id: String(r['id']),
    provider: 'gemini',
    label: String(r['label'] ?? ''),
    maskedHint: String(r['masked_hint'] ?? ''),
    keyFingerprint: String(r['key_fingerprint'] ?? ''),
    encryptedSecret: String(r['encrypted_secret'] ?? ''),
    enabled: asBool(r['enabled']),
    weight: Math.max(1, Math.min(10, asInt(r['weight'], 1))),
    status: String(r['status'] ?? 'healthy') as ProviderKeyStatus,
    cooldownUntil: asNullableInt(r['cooldown_until']),
    consecutiveErrors: asInt(r['consecutive_errors']),
    lastErrorCode: r['last_error_code'] === null || r['last_error_code'] === undefined ? null : String(r['last_error_code']),
    lastUsedAt: asNullableInt(r['last_used_at']),
    lastLatencyMs: asNullableInt(r['last_latency_ms']),
    ewmaLatencyMs: asNullableFloat(r['ewma_latency_ms']),
    totalRequests: asInt(r['total_requests']),
    totalErrors: asInt(r['total_errors']),
    createdAt: asInt(r['created_at']),
    updatedAt: asInt(r['updated_at']),
  };
}

const RATE_LIMIT_UPSERT_CONFLICT_SQL = `ON CONFLICT (bucket_key) DO UPDATE SET
  request_count = CASE
    WHEN rate_limit_buckets.window_start_ms = excluded.window_start_ms
    THEN rate_limit_buckets.request_count + 1
    ELSE 1
  END,
  window_start_ms = excluded.window_start_ms,
  updated_at = excluded.updated_at
RETURNING request_count, window_start_ms`;

const RATE_LIMIT_SINGLE_UPSERT_SQL = `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, request_count, updated_at)
VALUES (?, ?, 1, ?)
${RATE_LIMIT_UPSERT_CONFLICT_SQL}`;

const RATE_BUCKET_RETENTION_MS = 48 * 3_600_000; // 48 hours for short-window buckets
const VISION_30D_BUCKET_RETENTION_MS = 31 * 86_400_000; // 31 days for 30-day vision cap buckets
const VISION_30D_BUCKET_EXTRA_RETENTION_MS =
  VISION_30D_BUCKET_RETENTION_MS - RATE_BUCKET_RETENTION_MS;
const VISION_30D_BUCKET_LIKE = 'rl:vis:30d:%';
const RATE_BUCKET_PRUNE_INTERVAL_OPS = 250;
const SYNTHESIS_CACHE_PRUNE_INTERVAL_OPS = 100;
const SYSTEM_CONFIG_CACHE_TTL_MS = 10_000; // 10 seconds isolate-local TTL, invalidated on writes
const MODELS_CATALOG_CACHE_TTL_MS = 10_000; // 10 seconds isolate-local TTL, aligned with system_config
const PROVIDER_KEYS_CACHE_TTL_MS = 10_000; // 10 seconds isolate-local TTL, aligned with system_config

// Isolate-scoped WeakSet/WeakMap state keyed by D1 binding so per-request D1AdminStore instances
// do not re-run seed checks on every call or lose their rate-limit pruning counter.
const seededDbs = new WeakSet<D1DatabaseLike>();
const pruneCounters = new WeakMap<D1DatabaseLike, number>();
const cachePruneCounters = new WeakMap<D1DatabaseLike, number>();
const systemConfigCache = new WeakMap<
  D1DatabaseLike,
  { value: SystemConfigRecord; expiresAt: number }
>();
const systemConfigCacheMetrics = new WeakMap<D1DatabaseLike, { hits: number; misses: number }>();
const modelsCatalogCache = new WeakMap<
  D1DatabaseLike,
  { value: AdminModelRecord[]; expiresAt: number }
>();
const modelsCatalogGeneration = new WeakMap<D1DatabaseLike, number>();
const providerKeysCache = new WeakMap<
  D1DatabaseLike,
  Map<'gemini', { value: StoredProviderKeyRecord[]; expiresAt: number }>
>();
const providerKeysGeneration = new WeakMap<D1DatabaseLike, number>();

function cloneModelRecord(model: AdminModelRecord): AdminModelRecord {
  return {
    ...model,
    roles: [...model.roles],
  };
}

function cloneProviderKeyRecord(record: StoredProviderKeyRecord): StoredProviderKeyRecord {
  return { ...record };
}

function invalidateModelsCatalogCache(db: D1DatabaseLike): void {
  modelsCatalogCache.delete(db);
  modelsCatalogGeneration.set(db, (modelsCatalogGeneration.get(db) ?? 0) + 1);
}

function invalidateProviderKeysCache(db: D1DatabaseLike): void {
  providerKeysCache.delete(db);
  providerKeysGeneration.set(db, (providerKeysGeneration.get(db) ?? 0) + 1);
}

function getOrInitSystemConfigMetrics(db: D1DatabaseLike): { hits: number; misses: number } {
  let stats = systemConfigCacheMetrics.get(db);
  if (!stats) {
    stats = { hits: 0, misses: 0 };
    systemConfigCacheMetrics.set(db, stats);
  }
  return stats;
}

export function getSystemConfigCacheStats(db?: D1DatabaseLike): {
  hits: number;
  misses: number;
  ttlSec: number;
  ttlMs: number;
} {
  const stats = db ? systemConfigCacheMetrics.get(db) : undefined;
  return {
    hits: stats?.hits ?? 0,
    misses: stats?.misses ?? 0,
    ttlSec: Math.floor(SYSTEM_CONFIG_CACHE_TTL_MS / 1000),
    ttlMs: SYSTEM_CONFIG_CACHE_TTL_MS,
  };
}

export function clearSystemConfigCache(db?: D1DatabaseLike): void {
  if (db) {
    systemConfigCache.delete(db);
  }
}

function cloneSystemConfig(cfg: SystemConfigRecord): SystemConfigRecord {
  return {
    corsAllowedOrigins: [...cfg.corsAllowedOrigins],
    allowedUpstreamHosts: [...cfg.allowedUpstreamHosts],
    rateLimits: { ...cfg.rateLimits },
    defaultUserQuotas: { ...cfg.defaultUserQuotas },
    uploadCaps: { ...cfg.uploadCaps },
    features: { ...cfg.features },
    keyPoolStrategy: cfg.keyPoolStrategy,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}
const NEAR_QUOTA_SQL_CASE = `CASE WHEN
  (u.monthly_request_limit > 0 AND u.monthly_requests_used * 10 >= u.monthly_request_limit * 8)
  OR (u.monthly_token_limit > 0 AND u.monthly_tokens_used * 10 >= u.monthly_token_limit * 8)
  OR (u.r2_storage_limit_bytes > 0 AND COALESCE(a.storage_bytes, 0) * 10 >= u.r2_storage_limit_bytes * 8)
THEN 1 ELSE 0 END`;

/**
 * Production Cloudflare D1 (SQLite) implementation of SyncStorageBackend.
 * Enforces tenant-scoped queries, idempotent (user_id, client_op_id), atomic SQL CAS
 * (`AND revision = ?` + `AND status <> 'user_locked'` for AI ops), and epoch-guarded server rebalance.
 */
export class D1SyncStorageBackend implements SyncStorageBackend {
  private readonly db: D1DatabaseLike;
  private readonly clock: () => number;

  constructor(db: D1DatabaseLike, clock: () => number = () => Date.now()) {
    this.db = db;
    this.clock = clock;
  }

  private mapLectureRow(row: Record<string, unknown>): LectureRecord {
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

  private async getCourseRow(
    uid: string,
    courseId: string,
  ): Promise<{ title: string; colorHex: string; glossaryHint: string } | null> {
    const row = await this.db
      .prepare(`SELECT title, color_hex, glossary_hint FROM courses WHERE user_id = ? AND id = ?`)
      .bind(uid, courseId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      title: String(row['title']),
      colorHex: String(row['color_hex'] ?? '#2563EB'),
      glossaryHint: String(row['glossary_hint'] ?? ''),
    };
  }

  private async getLectureRow(uid: string, lectureId: string): Promise<LectureRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, course_id, title, status, started_at, ended_at, duration_ms,
                audio_path, rebalance_epoch, updated_at, deleted_at
         FROM lectures
         WHERE user_id = ? AND id = ?`,
      )
      .bind(uid, lectureId)
      .first<Record<string, unknown>>();
    return row ? this.mapLectureRow(row) : null;
  }

  async getLecture(userId: string, lectureId: string): Promise<LectureRecord | null> {
    const uid = normalizeUuid(userId);
    const row = await this.getLectureRow(uid, lectureId);
    if (!row || row.deletedAt !== null) return null;
    return row;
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
    return res.results.map(mapNoteBlockRow);
  }

  private async getBlockById(uid: string, blockId: string): Promise<NoteBlockRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind,
                audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
         FROM note_blocks
         WHERE user_id = ? AND id = ?`,
      )
      .bind(uid, blockId)
      .first<Record<string, unknown>>();
    return row ? mapNoteBlockRow(row) : null;
  }

  private async findDuplicateSyncOp(
    uid: string,
    clientOpId: string,
  ): Promise<{ serverSeq: number; resultingRevision: number | null } | null> {
    const dup = await this.db
      .prepare(`SELECT server_seq, resulting_revision FROM sync_ops WHERE user_id = ? AND client_op_id = ?`)
      .bind(uid, clientOpId)
      .first<Record<string, unknown>>();
    if (!dup) return null;
    return {
      serverSeq: asInt(dup['server_seq']),
      resultingRevision: asNullableInt(dup['resulting_revision']),
    };
  }

  private prepareInsertSyncOpStmt(params: {
    uid: string;
    clientOpId: string;
    lectureId: string | null;
    entityType: SyncOpRecord['entityType'];
    entityId: string;
    opKind: SyncOpRecord['opKind'];
    actor: SyncOpRecord['actor'];
    baseRevision: number | null;
    resultingRevision: number | null;
    rebalanceEpoch: number | null;
    payload: unknown;
    createdAt: number;
  }): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO sync_ops (
          user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind, actor,
          base_revision, resulting_revision, rebalance_epoch, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        params.uid,
        params.clientOpId,
        params.lectureId,
        params.entityType,
        params.entityId,
        params.opKind,
        params.actor,
        params.baseRevision,
        params.resultingRevision,
        params.rebalanceEpoch,
        JSON.stringify(params.payload),
        params.createdAt,
      );
  }

  private async insertSyncOpLog(params: {
    uid: string;
    clientOpId: string;
    lectureId: string | null;
    entityType: SyncOpRecord['entityType'];
    entityId: string;
    opKind: SyncOpRecord['opKind'];
    actor: SyncOpRecord['actor'];
    baseRevision: number | null;
    resultingRevision: number | null;
    rebalanceEpoch: number | null;
    payload: unknown;
    createdAt: number;
  }): Promise<number> {
    const res = await this.prepareInsertSyncOpStmt(params).run();
    const seq = asInt(res.meta?.last_row_id, 0);
    if (seq > 0) return seq;
    const fetched = await this.findDuplicateSyncOp(params.uid, params.clientOpId);
    return fetched?.serverSeq ?? 1;
  }

  private async insertNoteBlockIfAbsent(block: NoteBlockRecord): Promise<boolean> {
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO note_blocks (
           id, user_id, lecture_id, sort_key, type, content_md, code_lang, callout_kind,
           audio_start_ms, audio_end_ms, status, superseded_by, revision, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
      )
      .bind(
        block.id,
        block.userId,
        block.lectureId,
        block.sortKey,
        block.type,
        block.contentMd,
        block.codeLang,
        block.calloutKind,
        block.audioStartMs,
        block.audioEndMs,
        block.status,
        block.updatedAt,
      )
      .run();
    return asInt(res.meta?.changes, 0) === 1;
  }

  private async resolveAtomicCasConflict(uid: string, op: SyncOpInput): Promise<SyncOpResult> {
    const latest = await this.getBlockById(uid, op.entityId);
    if (!latest || latest.lectureId !== op.lectureId) {
      return makeSyncResult(op.clientOpId, 'NOT_FOUND', 'BLOCK_NOT_FOUND');
    }
    if (op.actor === 'ai_synthesis' && latest.status === 'user_locked') {
      return makeSyncResult(op.clientOpId, 'CONFLICT', 'USER_LOCKED', latest.revision);
    }
    return makeSyncResult(op.clientOpId, 'CONFLICT', 'REVISION_MISMATCH', latest.revision);
  }

  private async applyEntityOp(uid: string, op: SyncOpInput, nowMs: number): Promise<SyncOpResult> {
    if (op.actor !== 'user') {
      return makeSyncResult(op.clientOpId, 'CONFLICT', 'USER_ACTOR_REQUIRED');
    }

    const stmts: D1PreparedStatementLike[] = [];
    let entityType: SyncOpRecord['entityType'] = 'course';
    let lectureIdForLog: string | null = null;

    if (op.opKind === 'upsert_course') {
      entityType = 'course';
      const existingCourse = await this.getCourseRow(uid, op.entityId);
      const normalized = normalizeCourseUpsertPayload(op.payload, existingCourse ?? undefined);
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
          .bind(op.entityId, uid, normalized.title, normalized.colorHex, normalized.glossaryHint, nowMs, nowMs),
      );
    } else if (op.opKind === 'delete_course') {
      entityType = 'course';
      stmts.push(
        this.db
          .prepare(`UPDATE courses SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
          .bind(nowMs, nowMs, uid, op.entityId),
        this.db
          .prepare(
            `UPDATE lectures SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND course_id = ? AND deleted_at IS NULL`,
          )
          .bind(nowMs, nowMs, uid, op.entityId),
      );
    } else if (op.opKind === 'upsert_lecture') {
      entityType = 'lecture';
      lectureIdForLog = op.entityId;
      const existingLec = await this.getLectureRow(uid, op.entityId);
      const normalized = normalizeLectureUpsertPayload(op.payload, nowMs, existingLec ?? undefined);
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, '#2563EB', '', ?, ?, NULL)
             ON CONFLICT (user_id, id) DO UPDATE SET
               deleted_at = NULL,
               updated_at = excluded.updated_at
             WHERE courses.deleted_at IS NOT NULL`,
          )
          .bind(
            normalized.courseId,
            uid,
            normalized.courseId === 'course-default' ? 'General Course' : normalized.courseId,
            nowMs,
            nowMs,
          ),
        this.db
          .prepare(
            `INSERT INTO lectures (id, user_id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, rebalance_epoch, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)
             ON CONFLICT (user_id, id) DO UPDATE SET
               course_id = excluded.course_id,
               title = excluded.title,
               ended_at = CASE
                 WHEN excluded.ended_at IS NULL THEN NULL
                 ELSE MAX(excluded.ended_at, lectures.started_at)
               END,
               duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE lectures.duration_ms END,
               audio_path = CASE WHEN excluded.audio_path <> '' THEN excluded.audio_path ELSE lectures.audio_path END,
               status = excluded.status,
               updated_at = excluded.updated_at,
               deleted_at = NULL`,
          )
          .bind(
            op.entityId,
            uid,
            normalized.courseId,
            normalized.title,
            normalized.startedAt,
            normalized.endedAt,
            normalized.durationMs,
            normalized.audioPath,
            normalized.status,
            nowMs,
          ),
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
      const existingPrefRow = await this.db
        .prepare(`SELECT * FROM studio_preferences WHERE user_id = ?`)
        .bind(uid)
        .first<Record<string, unknown>>();
      const prevPref = existingPrefRow
        ? {
            summaryStyle: String(existingPrefRow['summary_style']) as typeof DEFAULT_STUDIO_PREFERENCES.summaryStyle,
            customSummaryPrompt: String(existingPrefRow['custom_summary_prompt'] ?? ''),
            finalReviewDepth: String(existingPrefRow['final_review_depth']) as typeof DEFAULT_STUDIO_PREFERENCES.finalReviewDepth,
            capturePace: String(existingPrefRow['capture_pace']) as typeof DEFAULT_STUDIO_PREFERENCES.capturePace,
            micSensitivity: asInt(existingPrefRow['mic_sensitivity'], 50),
            noiseSuppression: asBool(existingPrefRow['noise_suppression']),
            autoRecordMeetings: asBool(existingPrefRow['auto_record_meetings']),
            saveLocalAudioBackup: asBool(existingPrefRow['save_local_audio_backup']),
          }
        : DEFAULT_STUDIO_PREFERENCES;
      const pref = normalizePreferencesPayload(op.payload, prevPref);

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
          .bind(
            uid,
            pref.summaryStyle,
            pref.customSummaryPrompt,
            pref.finalReviewDepth,
            pref.capturePace,
            pref.micSensitivity,
            pref.noiseSuppression ? 1 : 0,
            pref.autoRecordMeetings ? 1 : 0,
            pref.saveLocalAudioBackup ? 1 : 0,
            nowMs,
          ),
      );
    }

    stmts.push(
      this.prepareInsertSyncOpStmt({
        uid,
        clientOpId: op.clientOpId,
        lectureId: lectureIdForLog,
        entityType,
        entityId: op.entityId,
        opKind: op.opKind,
        actor: op.actor,
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: op.payload,
        createdAt: nowMs,
      }),
    );

    let batchResults: D1ResultLike<Record<string, unknown>>[];
    try {
      batchResults = await this.db.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const dup = await this.findDuplicateSyncOp(uid, op.clientOpId);
        if (dup) {
          return makeSyncResult(op.clientOpId, 'DUPLICATE', null, dup.resultingRevision, dup.serverSeq);
        }
      }
      throw err;
    }
    const lastMeta = batchResults[batchResults.length - 1]?.meta;
    let serverSeq = asInt(lastMeta?.last_row_id, 0);
    if (serverSeq <= 0) {
      const fetched = await this.findDuplicateSyncOp(uid, op.clientOpId);
      serverSeq = fetched?.serverSeq ?? 1;
    }
    return makeSyncResult(op.clientOpId, 'APPLIED', null, null, serverSeq);
  }

  async applyOp(userId: string, op: SyncOpInput): Promise<SyncOpResult> {
    const uid = normalizeUuid(userId);
    if (op.clientOpId.startsWith(RESERVED_REBALANCE_OP_PREFIX)) {
      return makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_PAYLOAD');
    }

    const dup = await this.findDuplicateSyncOp(uid, op.clientOpId);
    if (dup) {
      return makeSyncResult(
        op.clientOpId,
        'DUPLICATE',
        null,
        dup.resultingRevision,
        dup.serverSeq,
      );
    }

    const nowMs = this.clock();
    if (isEntitySyncOpKind(op.opKind)) {
      return this.applyEntityOp(uid, op, nowMs);
    }

    const lecture = await this.getLecture(uid, op.lectureId);
    if (!lecture) {
      return makeSyncResult(op.clientOpId, 'NOT_FOUND', 'LECTURE_NOT_FOUND');
    }

    const fieldError = validateOptionalBlockFields(op.payload);
    if (fieldError) {
      return makeSyncResult(op.clientOpId, 'INVALID', fieldError);
    }

    const updatedAt = resolveOpUpdatedAt(op.payload, nowMs);
    const existing = await this.getBlockById(uid, op.entityId);
    const aiLockGuard = op.actor === 'ai_synthesis' ? ` AND status <> 'user_locked'` : '';
    let nextRevision = 1;
    let triggerRebalance = false;

    if (op.opKind === 'insert_block') {
      const prepared = prepareInsertBlock(uid, op, existing, updatedAt);
      if ('error' in prepared) return prepared.error;
      if (prepared.reviveRetracted && existing) {
        const b = prepared.block;
        const reviveRes = await this.db
          .prepare(
            `UPDATE note_blocks
             SET type = ?, content_md = ?, code_lang = ?, callout_kind = ?, audio_start_ms = ?,
                 audio_end_ms = ?, sort_key = ?, status = ?, superseded_by = NULL, revision = ?, updated_at = ?
             WHERE user_id = ? AND lecture_id = ? AND id = ? AND status = 'retracted' AND revision = ?`,
          )
          .bind(
            b.type,
            b.contentMd,
            b.codeLang,
            b.calloutKind,
            b.audioStartMs,
            b.audioEndMs,
            b.sortKey,
            b.status,
            b.revision,
            b.updatedAt,
            uid,
            op.lectureId,
            op.entityId,
            existing.revision,
          )
          .run();
        if (asInt(reviveRes.meta?.changes, 0) !== 1) {
          const latest = await this.getBlockById(uid, op.entityId);
          return makeSyncResult(op.clientOpId, 'CONFLICT', 'BLOCK_ALREADY_EXISTS', latest?.revision ?? 1);
        }
        nextRevision = b.revision;
      } else {
        const inserted = await this.insertNoteBlockIfAbsent(prepared.block);
        if (!inserted) {
          const latest = await this.getBlockById(uid, op.entityId);
          return makeSyncResult(op.clientOpId, 'CONFLICT', 'BLOCK_ALREADY_EXISTS', latest?.revision ?? 1);
        }
        nextRevision = prepared.block.revision;
      }
      triggerRebalance = prepared.triggerRebalance;
    } else if (op.opKind === 'replace_block') {
      const repId =
        op.payload.replacement && typeof op.payload.replacement.id === 'string'
          ? op.payload.replacement.id
          : '';
      const existingRep = repId ? await this.getBlockById(uid, repId) : null;
      const prepared = prepareReplaceBlock(uid, op, existing, existingRep !== null, updatedAt);
      if ('error' in prepared) return prepared.error;
      const target = existing!;
      const rep = prepared.replacement;
      nextRevision = prepared.nextRevision;

      const retractRes = await this.db
        .prepare(
          `UPDATE note_blocks
           SET status = 'retracted', superseded_by = ?, revision = ?, updated_at = ?
           WHERE user_id = ? AND lecture_id = ? AND id = ? AND revision = ?${aiLockGuard}`,
        )
        .bind(rep.id, nextRevision, updatedAt, uid, op.lectureId, op.entityId, target.revision)
        .run();
      if (asInt(retractRes.meta?.changes, 0) !== 1) {
        return this.resolveAtomicCasConflict(uid, op);
      }

      const repInserted = await this.insertNoteBlockIfAbsent(rep);
      if (!repInserted) {
        // Compensate retraction if concurrent replacement ID raced into note_blocks.
        await this.db
          .prepare(
            `UPDATE note_blocks
             SET status = ?, superseded_by = ?, revision = ?, updated_at = ?
             WHERE user_id = ? AND lecture_id = ? AND id = ? AND revision = ?`,
          )
          .bind(
            target.status,
            target.supersededBy,
            target.revision,
            target.updatedAt,
            uid,
            op.lectureId,
            op.entityId,
            nextRevision,
          )
          .run();
        return makeSyncResult(op.clientOpId, 'CONFLICT', 'BLOCK_ALREADY_EXISTS', target.revision);
      }
      triggerRebalance = prepared.triggerRebalance;
    } else {
      const casErr = validateExistingBlockMutation(op, existing);
      if (casErr || !existing) return casErr ?? makeSyncResult(op.clientOpId, 'NOT_FOUND', 'BLOCK_NOT_FOUND');

      if (op.opKind === 'delete_block') {
        nextRevision = existing.revision + 1;
        const delRes = await this.db
          .prepare(
            `DELETE FROM note_blocks
             WHERE user_id = ? AND lecture_id = ? AND id = ? AND revision = ?${aiLockGuard}`,
          )
          .bind(uid, op.lectureId, op.entityId, existing.revision)
          .run();
        if (asInt(delRes.meta?.changes, 0) !== 1) {
          return this.resolveAtomicCasConflict(uid, op);
        }
      } else {
        const computed = computeUpdatedBlockState(op, existing, updatedAt);
        if ('error' in computed) return computed.error;
        const u = computed.updated;
        nextRevision = computed.nextRevision;
        triggerRebalance = computed.triggerRebalance;

        const updRes = await this.db
          .prepare(
            `UPDATE note_blocks
             SET type = ?, content_md = ?, code_lang = ?, callout_kind = ?, audio_start_ms = ?,
                 audio_end_ms = ?, sort_key = ?, status = ?, superseded_by = ?, revision = ?, updated_at = ?
             WHERE user_id = ? AND lecture_id = ? AND id = ? AND revision = ?${aiLockGuard}`,
          )
          .bind(
            u.type,
            u.contentMd,
            u.codeLang,
            u.calloutKind,
            u.audioStartMs,
            u.audioEndMs,
            u.sortKey,
            u.status,
            u.supersededBy,
            u.revision,
            u.updatedAt,
            uid,
            op.lectureId,
            op.entityId,
            existing.revision,
          )
          .run();
        if (asInt(updRes.meta?.changes, 0) !== 1) {
          return this.resolveAtomicCasConflict(uid, op);
        }
      }
    }

    const serverSeq = await this.insertSyncOpLog({
      uid,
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
    });
    return makeSyncResult(op.clientOpId, 'APPLIED', null, nextRevision, serverSeq, triggerRebalance);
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
    return { ops, latestSeq, nextAfterSeq: latestSeq, hasMore };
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
    const nextEpoch = lecture.rebalanceEpoch + 1;
    const clientOpId = `rebalance:${lectureId}:${nextEpoch}`;

    // Claim the rebalance epoch atomically before mutating sort keys to prevent concurrent rebalance clobbering.
    const epochClaim = await this.db
      .prepare(
        `UPDATE lectures
         SET rebalance_epoch = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND rebalance_epoch = ?`,
      )
      .bind(nextEpoch, nowMs, uid, lectureId, lecture.rebalanceEpoch)
      .run();
    if (asInt(epochClaim.meta?.changes, 0) !== 1) {
      throw new CloudApiError(409, 'SYNC_STALE_CHANGE');
    }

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
    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }

    const serverSeq = await this.insertSyncOpLog({
      uid,
      clientOpId,
      lectureId,
      entityType: 'rebalance',
      entityId: lectureId,
      opKind: 'rebalance_lecture_keys',
      actor: 'system_rebalance',
      baseRevision: null,
      resultingRevision: null,
      rebalanceEpoch: nextEpoch,
      payload: { lectureId, rebalanceEpoch: nextEpoch, keyMap },
      createdAt: nowMs,
    });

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
 * Pushes filtering, sorting, aggregation, and pagination into SQLite to stay well within Workers CPU/RAM bounds.
 */
export class D1AdminStore implements ControlPlaneStore {
  private readonly db: D1DatabaseLike;
  private readonly env?: Partial<WorkerEnv>;
  private readonly clock: () => number;

  constructor(
    db: D1DatabaseLike,
    options: { env?: Partial<WorkerEnv>; clock?: () => number } = {},
  ) {
    this.db = db;
    this.env = options.env;
    this.clock = options.clock ?? (() => Date.now());
  }

  private async ensureSeeded(): Promise<void> {
    if (seededDbs.has(this.db)) return;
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
    seededDbs.add(this.db);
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
                COALESCE(SUM(input_tokens + output_tokens + thought_tokens), 0) AS toks,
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

  async listModels(options?: { includeUsageStats?: boolean }): Promise<AdminModelRecord[]> {
    const includeStats = options?.includeUsageStats !== false;
    if (!includeStats) {
      const nowMs = this.clock();
      const cached = modelsCatalogCache.get(this.db);
      if (cached && nowMs < cached.expiresAt) {
        return cached.value.map(cloneModelRecord);
      }
      const genBefore = modelsCatalogGeneration.get(this.db) ?? 0;
      await this.ensureSeeded();
      const rowsRes = await this.db
        .prepare(`SELECT * FROM ai_models ORDER BY priority ASC, id ASC`)
        .all<Record<string, unknown>>();
      const emptyStats = new Map<string, { requests: number; tokens: number; cost: number }>();
      const resolved = sortModelsByPriority(
        rowsRes.results.map((r) => this.mapModelRow(r, emptyStats)),
      );
      if ((modelsCatalogGeneration.get(this.db) ?? 0) === genBefore) {
        modelsCatalogCache.set(this.db, {
          value: resolved.map(cloneModelRecord),
          expiresAt: nowMs + MODELS_CATALOG_CACHE_TTL_MS,
        });
      }
      return resolved;
    }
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
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_fast = 0 WHERE is_default_fast = 1`));
    }
    if (input.setAsDefaultDeep) {
      stmts.push(this.db.prepare(`UPDATE ai_models SET is_default_deep = 0 WHERE is_default_deep = 1`));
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
    try {
      await this.db.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new CloudApiError(409, 'MODEL_DUPLICATE');
      }
      throw err;
    }
    invalidateModelsCatalogCache(this.db);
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
    invalidateModelsCatalogCache(this.db);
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
    // Clear previous defaults BEFORE assigning the new default to satisfy partial unique indexes atomically.
    if (slot === 'fast' || slot === 'both') {
      stmts.push(
        this.db.prepare(`UPDATE ai_models SET is_default_fast = 0 WHERE is_default_fast = 1 AND id <> ?`).bind(id),
        this.db.prepare(`UPDATE ai_models SET is_default_fast = 1 WHERE id = ?`).bind(id),
      );
    }
    if (slot === 'deep' || slot === 'both') {
      stmts.push(
        this.db.prepare(`UPDATE ai_models SET is_default_deep = 0 WHERE is_default_deep = 1 AND id <> ?`).bind(id),
        this.db.prepare(`UPDATE ai_models SET is_default_deep = 1 WHERE id = ?`).bind(id),
      );
    }
    stmts.push(
      this.db.prepare(`UPDATE ai_models SET enabled = 1, updated_at = ? WHERE id = ?`).bind(now, id),
    );
    await this.db.batch(stmts);
    invalidateModelsCatalogCache(this.db);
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
    invalidateModelsCatalogCache(this.db);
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
      monthlyCachedTokensUsed: asInt(r['monthly_cached_tokens_used']),
      quotaResetAt: asInt(r['quota_reset_at']),
      lastActiveAt: asNullableInt(r['last_active_at']),
      createdAt: asInt(r['created_at']),
      updatedAt: asInt(r['updated_at']),
    };
  }

  private async hydrateAdminUsers(storedList: StoredUserRecord[]): Promise<AdminUserRecord[]> {
    if (storedList.length === 0) return [];
    const cutoff = this.clock() - 30 * 86_400_000;
    const useScopedIn = storedList.length <= 100;
    const ids = storedList.map((u) => u.id);
    const placeholders = ids.map(() => '?').join(', ');
    const userFilterClause = useScopedIn ? ` AND user_id IN (${placeholders})` : '';
    const userOnlyWhere = useScopedIn ? ` WHERE user_id IN (${placeholders})` : '';

    const [courseCounts, lectureCounts, storageSums, costSums] = await Promise.all([
      this.db
        .prepare(`SELECT user_id, COUNT(*) AS cnt FROM courses WHERE deleted_at IS NULL${userFilterClause} GROUP BY user_id`)
        .bind(...(useScopedIn ? ids : []))
        .all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT user_id, COUNT(*) AS cnt FROM lectures WHERE deleted_at IS NULL${userFilterClause} GROUP BY user_id`)
        .bind(...(useScopedIn ? ids : []))
        .all<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT user_id, COALESCE(SUM(size_bytes), 0) AS total FROM audio_objects${userOnlyWhere} GROUP BY user_id`)
        .bind(...(useScopedIn ? ids : []))
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT user_id, COALESCE(SUM(estimated_cost_usd), 0) AS total
           FROM usage_events WHERE created_at >= ?${userFilterClause} GROUP BY user_id`,
        )
        .bind(cutoff, ...(useScopedIn ? ids : []))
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
        monthlyCachedTokensUsed: u.monthlyCachedTokensUsed,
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
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (query.role) {
      whereParts.push(`u.role = ?`);
      params.push(query.role);
    }
    if (query.status) {
      whereParts.push(`u.status = ?`);
      params.push(query.status);
    }
    if (query.mode) {
      whereParts.push(`u.access_mode = ?`);
      params.push(query.mode);
    }
    const search = query.search?.trim().toLowerCase() ?? '';
    if (search) {
      const pattern = escapeSqlLike(search);
      whereParts.push(`(lower(u.email) LIKE ? ESCAPE '\\' OR lower(u.display_name) LIKE ? ESCAPE '\\' OR lower(u.id) LIKE ? ESCAPE '\\')`);
      params.push(pattern, pattern, pattern);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const orderDir = query.order === 'asc' ? 'ASC' : 'DESC';
    const orderExpr = (() => {
      switch (query.sort) {
        case 'email':
          return `lower(u.email) ${orderDir}`;
        case 'lastActiveAt':
          return `COALESCE(u.last_active_at, 0) ${orderDir}`;
        case 'requests':
          return `u.monthly_requests_used ${orderDir}`;
        case 'tokens':
          return `u.monthly_tokens_used ${orderDir}`;
        case 'storage':
          return `COALESCE(a.storage_bytes, 0) ${orderDir}`;
        default:
          return `u.created_at ${orderDir}`;
      }
    })();

    const safePageSize = Math.max(1, Math.min(100, query.pageSize));
    const safePage = Math.max(1, query.page);
    const offset = (safePage - 1) * safePageSize;

    const [summaryRow, countRow, pageRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT COUNT(*) AS total_users,
                  COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0) AS active_users,
                  COALESCE(SUM(CASE WHEN u.status = 'suspended' THEN 1 ELSE 0 END), 0) AS suspended_users,
                  COALESCE(SUM(CASE WHEN u.role = 'admin' THEN 1 ELSE 0 END), 0) AS admin_users,
                  COALESCE(SUM(${NEAR_QUOTA_SQL_CASE}), 0) AS near_quota_count
           FROM users u
           LEFT JOIN (
             SELECT user_id, COALESCE(SUM(size_bytes), 0) AS storage_bytes
             FROM audio_objects GROUP BY user_id
           ) a ON a.user_id = u.id`,
        )
        .first<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM users u ${whereSql}`)
        .bind(...params)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT u.*
           FROM users u
           LEFT JOIN (
             SELECT user_id, COALESCE(SUM(size_bytes), 0) AS storage_bytes
             FROM audio_objects GROUP BY user_id
           ) a ON a.user_id = u.id
           ${whereSql}
           ORDER BY ${orderExpr}, u.id ASC
           LIMIT ? OFFSET ?`,
        )
        .bind(...params, safePageSize, offset)
        .all<Record<string, unknown>>(),
    ]);

    const items = await this.hydrateAdminUsers(pageRows.results.map((r) => this.mapStoredUser(r)));
    const total = asInt(countRow?.['cnt'], 0);
    return {
      items,
      pagination: buildPagination(total, safePage, safePageSize),
      summary: {
        totalUsers: asInt(summaryRow?.['total_users']),
        activeUsers: asInt(summaryRow?.['active_users']),
        suspendedUsers: asInt(summaryRow?.['suspended_users']),
        adminUsers: asInt(summaryRow?.['admin_users']),
        nearQuotaCount: asInt(summaryRow?.['near_quota_count']),
      },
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
    // Uses the UNIQUE COLLATE NOCASE index on users(email) directly without lower() scan bypass.
    const row = await this.db
      .prepare(`SELECT * FROM users WHERE email = ?`)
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
        `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS bucket,
                COUNT(*) AS reqs,
                COALESCE(SUM(input_tokens + output_tokens + thought_tokens), 0) AS toks,
                COALESCE(SUM(estimated_cost_usd), 0) AS cost
         FROM usage_events
         WHERE user_id = ? AND created_at >= ?
         GROUP BY bucket`,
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
      const entry = dailyMap.get(String(r['bucket']));
      if (!entry) continue;
      entry.requests = asInt(r['reqs']);
      entry.tokens = asInt(r['toks']);
      entry.costUsd = Math.round(asFloat(r['cost']) * 10000) / 10000;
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

    try {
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
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new CloudApiError(409, 'USER_DUPLICATE');
      }
      throw err;
    }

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
      // Existing DB role is authoritative once hydrated; never override explicit admin demotions.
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
    const nextCached = scope === 'tokens' || scope === 'all' ? 0 : existing.monthlyCachedTokensUsed;
    await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = ?, monthly_tokens_used = ?, monthly_cached_tokens_used = ?, quota_reset_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextReq, nextTok, nextCached, now, now, existing.id)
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
      this.db.prepare(`DELETE FROM refresh_tokens WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM audio_objects WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM note_blocks WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM sync_ops WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM lectures WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM courses WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM studio_preferences WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM synthesis_cache WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM usage_events WHERE user_id = ?`).bind(uid),
      this.db.prepare(`DELETE FROM users WHERE id = ?`).bind(uid),
    ]);

    return { deletedLectureIds, audioKeys };
  }

  async countActiveAdmins(): Promise<number> {
    const row = await this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active'`)
      .first<Record<string, unknown>>();
    return asInt(row?.['cnt'], 0);
  }

  async rolloverUserQuotaIfDue(userId: string, nowMs: number): Promise<StoredUserRecord | null> {
    const uid = userId.toLowerCase();
    const existing = await this.getStoredUserById(uid);
    if (!existing) return null;
    if (needsMonthlyQuotaRollover(existing, nowMs)) {
      await this.db
        .prepare(
          `UPDATE users
           SET monthly_requests_used = 0, monthly_tokens_used = 0, monthly_cached_tokens_used = 0, quota_reset_at = ?, updated_at = ?
           WHERE id = ? AND quota_reset_at = ?`,
        )
        .bind(nowMs, nowMs, uid, existing.quotaResetAt)
        .run();
      return this.getStoredUserById(uid);
    }
    return existing;
  }

  async reserveSynthesisRequest(
    userId: string,
    nowMs: number,
    options?: { skipRollover?: boolean },
  ): Promise<void> {
    const uid = userId.toLowerCase();
    if (!options?.skipRollover) {
      await this.rolloverUserQuotaIfDue(uid, nowMs);
    }
    const res = await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = monthly_requests_used + 1,
             last_active_at = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'active'
           AND access_mode <> 'byok'
           AND (monthly_request_limit < 0 OR monthly_requests_used < monthly_request_limit)
           AND (monthly_token_limit < 0 OR monthly_tokens_used < monthly_token_limit)`,
      )
      .bind(nowMs, nowMs, uid)
      .run();

    if (asInt(res.meta?.changes, 0) === 1) {
      return;
    }

    const user = await this.getStoredUserById(uid);
    if (!user) throw new CloudApiError(401, 'AUTH_REQUIRED');
    if (user.status === 'suspended') throw new CloudApiError(403, 'USER_SUSPENDED');
    if (user.accessMode === 'byok') {
      throw new CloudApiError(
        403,
        'FORBIDDEN',
        'Hosted note processing is disabled for your account.',
      );
    }
    throw new CloudApiError(429, 'QUOTA_EXCEEDED');
  }

  async refundSynthesisRequest(userId: string, nowMs: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = MAX(0, monthly_requests_used - 1),
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(nowMs, userId.toLowerCase())
      .run();
  }

  async recordUserUsage(
    userId: string,
    delta: { requests: number; tokens: number; cachedTokens?: number; nowMs: number },
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE users
         SET monthly_requests_used = monthly_requests_used + ?,
             monthly_tokens_used = monthly_tokens_used + ?,
             monthly_cached_tokens_used = monthly_cached_tokens_used + ?,
             last_active_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        Math.max(0, Math.floor(delta.requests)),
        Math.max(0, Math.floor(delta.tokens)),
        Math.max(0, Math.floor(delta.cachedTokens ?? 0)),
        delta.nowMs,
        delta.nowMs,
        userId.toLowerCase(),
      )
      .run();
  }

  async storeRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO refresh_tokens (jti, user_id, family_id, token_hash, expires_at, revoked_at, replaced_by_jti, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .bind(
        record.jti,
        record.userId.toLowerCase(),
        record.familyId,
        record.tokenHash,
        record.expiresAt,
        record.createdAt,
      )
      .run();
  }

  async consumeAndRotateRefreshToken(
    params: RotateRefreshTokenParams,
  ): Promise<RotateRefreshTokenResult> {
    const uid = params.userId.toLowerCase();
    const row = await this.db
      .prepare(
        `SELECT jti, user_id, family_id, token_hash, expires_at, revoked_at, replaced_by_jti
         FROM refresh_tokens
         WHERE jti = ? AND user_id = ?`,
      )
      .bind(params.jti, uid)
      .first<Record<string, unknown>>();

    if (!row || !constantTimeEqual(String(row['token_hash']), params.tokenHash)) {
      return { ok: false, reason: 'NOT_FOUND' };
    }

    const familyId = String(row['family_id']);
    const revokedAt = asNullableInt(row['revoked_at']);
    const replacedBy = row['replaced_by_jti'] === null ? null : String(row['replaced_by_jti']);

    if (revokedAt !== null) {
      if (replacedBy) {
        await this.db
          .prepare(`UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?`)
          .bind(params.nowMs, familyId)
          .run();
        return { ok: false, reason: 'REUSED' };
      }
      return { ok: false, reason: 'REVOKED' };
    }

    if (asInt(row['expires_at']) <= params.nowMs) {
      await this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL`)
        .bind(params.nowMs, params.jti)
        .run();
      return { ok: false, reason: 'EXPIRED' };
    }

    // Atomic single-use CAS: only one concurrent caller can rotate this refresh token.
    const markRes = await this.db
      .prepare(
        `UPDATE refresh_tokens
         SET revoked_at = ?, replaced_by_jti = ?
         WHERE jti = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .bind(params.nowMs, params.nextJti, params.jti, uid)
      .run();

    if (asInt(markRes.meta?.changes, 0) !== 1) {
      await this.db
        .prepare(`UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?`)
        .bind(params.nowMs, familyId)
        .run();
      return { ok: false, reason: 'REUSED' };
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO refresh_tokens (jti, user_id, family_id, token_hash, expires_at, revoked_at, replaced_by_jti, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .bind(
          params.nextJti,
          uid,
          familyId,
          params.nextTokenHash,
          params.nextExpiresAt,
          params.nowMs,
        ),
      this.db.prepare(`DELETE FROM refresh_tokens WHERE expires_at < ?`).bind(params.nowMs - 86_400_000),
    ]);

    return { ok: true, familyId };
  }

  async inspectRefreshTokenForLogout(params: {
    jti: string;
    userId: string;
    tokenHash: string;
    nowMs: number;
  }): Promise<RefreshTokenLogoutLookup> {
    const uid = params.userId.toLowerCase();
    const row = await this.db
      .prepare(
        `SELECT family_id, token_hash, expires_at, revoked_at
         FROM refresh_tokens
         WHERE jti = ? AND user_id = ?`,
      )
      .bind(params.jti, uid)
      .first<Record<string, unknown>>();
    if (!row || !constantTimeEqual(String(row['token_hash']), params.tokenHash)) {
      return { status: 'NOT_FOUND' };
    }
    const familyId = String(row['family_id']);
    if (asNullableInt(row['revoked_at']) !== null) {
      return { status: 'REVOKED', familyId };
    }
    if (asInt(row['expires_at']) <= params.nowMs) {
      return { status: 'EXPIRED', familyId };
    }
    return { status: 'ACTIVE', familyId };
  }

  async revokeRefreshToken(params: {
    jti?: string;
    userId: string;
    familyId?: string;
    nowMs: number;
  }): Promise<number> {
    const uid = params.userId.toLowerCase();
    let targetFamily = params.familyId;
    if (!targetFamily && params.jti) {
      const row = await this.db
        .prepare(`SELECT family_id FROM refresh_tokens WHERE jti = ? AND user_id = ?`)
        .bind(params.jti, uid)
        .first<Record<string, unknown>>();
      if (row) {
        targetFamily = String(row['family_id']);
      }
    }
    if (targetFamily) {
      const res = await this.db
        .prepare(
          `UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND family_id = ? AND revoked_at IS NULL`,
        )
        .bind(params.nowMs, uid, targetFamily)
        .run();
      return asInt(res.meta?.changes, 0);
    }
    if (params.jti) {
      const res = await this.db
        .prepare(
          `UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND jti = ? AND revoked_at IS NULL`,
        )
        .bind(params.nowMs, uid, params.jti)
        .run();
      return asInt(res.meta?.changes, 0);
    }
    return 0;
  }

  async revokeAllUserRefreshTokens(userId: string, nowMs: number): Promise<number> {
    const res = await this.db
      .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
      .bind(nowMs, userId.toLowerCase())
      .run();
    return asInt(res.meta?.changes, 0);
  }

  async getOAuthIdentity(
    provider: OAuthProviderId,
    providerUserId: string,
  ): Promise<OAuthIdentityRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT provider, provider_user_id, user_id, provider_email, email_verified, created_at, updated_at
         FROM oauth_identities
         WHERE provider = ? AND provider_user_id = ?`,
      )
      .bind(provider, providerUserId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      provider: String(row['provider']) as OAuthProviderId,
      providerUserId: String(row['provider_user_id']),
      userId: String(row['user_id']),
      providerEmail: row['provider_email'] === null ? null : String(row['provider_email']),
      emailVerified: asBool(row['email_verified']),
      createdAt: asInt(row['created_at']),
      updatedAt: asInt(row['updated_at']),
    };
  }

  async listOAuthIdentitiesByUser(userId: string): Promise<OAuthIdentityRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT provider, provider_user_id, user_id, provider_email, email_verified, created_at, updated_at
         FROM oauth_identities
         WHERE user_id = ?`,
      )
      .bind(userId.toLowerCase())
      .all<Record<string, unknown>>();
    return res.results.map((row) => ({
      provider: String(row['provider']) as OAuthProviderId,
      providerUserId: String(row['provider_user_id']),
      userId: String(row['user_id']),
      providerEmail: row['provider_email'] === null ? null : String(row['provider_email']),
      emailVerified: asBool(row['email_verified']),
      createdAt: asInt(row['created_at']),
      updatedAt: asInt(row['updated_at']),
    }));
  }

  async linkOAuthIdentity(input: LinkOAuthIdentityInput): Promise<OAuthIdentityRecord> {
    const now = input.nowMs ?? this.clock();
    const uid = input.userId.toLowerCase();
    const email = input.providerEmail ?? null;
    const verified = input.emailVerified ? 1 : 0;
    await this.db
      .prepare(
        `INSERT INTO oauth_identities (
           provider, provider_user_id, user_id, provider_email, email_verified, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider, provider_user_id) DO UPDATE SET
           provider_email = excluded.provider_email,
           email_verified = excluded.email_verified,
           updated_at = excluded.updated_at`,
      )
      .bind(input.provider, input.providerUserId, uid, email, verified, now, now)
      .run();
    return (await this.getOAuthIdentity(input.provider, input.providerUserId))!;
  }

  async createOAuthExchangeCode(input: CreateOAuthExchangeCodeInput): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_exchange_codes (code_hash, user_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
      )
      .bind(input.codeHash, input.userId.toLowerCase(), input.expiresAt, input.createdAt)
      .run();
  }

  async consumeOAuthExchangeCode(codeHash: string, nowMs: number): Promise<string | null> {
    const row = await this.db
      .prepare(
        `UPDATE oauth_exchange_codes
         SET used_at = ?
         WHERE code_hash = ?
           AND used_at IS NULL
           AND expires_at > ?
         RETURNING user_id`,
      )
      .bind(nowMs, codeHash, nowMs)
      .first<Record<string, unknown>>();
    await this.db
      .prepare(`DELETE FROM oauth_exchange_codes WHERE expires_at <= ?`)
      .bind(nowMs - 300_000)
      .run()
      .catch(() => undefined);
    if (!row || typeof row['user_id'] !== 'string') {
      return null;
    }
    return row['user_id'];
  }

  async listCourses(
    query: ListCoursesQuery,
  ): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (!query.includeDeleted) {
      whereParts.push(`c.deleted_at IS NULL`);
    }
    if (query.userId) {
      whereParts.push(`c.user_id = ?`);
      params.push(query.userId.toLowerCase());
    }
    const search = query.search?.trim().toLowerCase() ?? '';
    if (search) {
      const pattern = escapeSqlLike(search);
      whereParts.push(
        `(lower(c.title) LIKE ? ESCAPE '\\' OR lower(c.id) LIKE ? ESCAPE '\\' OR lower(COALESCE(u.email, c.user_id || '@keyleaf.local')) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const safePageSize = Math.max(1, Math.min(100, query.pageSize));
    const safePage = Math.max(1, query.page);
    const offset = (safePage - 1) * safePageSize;

    const [countRow, pageRes] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM courses c LEFT JOIN users u ON u.id = c.user_id ${whereSql}`)
        .bind(...params)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT c.id, c.user_id, c.title, c.color_hex, c.created_at, c.updated_at, c.deleted_at,
                  COALESCE(u.email, c.user_id || '@keyleaf.local') AS owner_email,
                  COALESCE(ls.lecture_count, 0) AS lecture_count,
                  COALESCE(bs.block_count, 0) AS block_count,
                  COALESCE(aus.audio_bytes, 0) AS audio_bytes
           FROM courses c
           LEFT JOIN users u ON u.id = c.user_id
           LEFT JOIN (
             SELECT user_id, course_id, COUNT(*) AS lecture_count
             FROM lectures WHERE deleted_at IS NULL GROUP BY user_id, course_id
           ) ls ON ls.user_id = c.user_id AND ls.course_id = c.id
           LEFT JOIN (
             SELECT l.user_id, l.course_id, COUNT(*) AS block_count
             FROM note_blocks nb
             INNER JOIN lectures l ON l.user_id = nb.user_id AND l.id = nb.lecture_id
             WHERE l.deleted_at IS NULL
             GROUP BY l.user_id, l.course_id
           ) bs ON bs.user_id = c.user_id AND bs.course_id = c.id
           LEFT JOIN (
             SELECT l.user_id, l.course_id, COALESCE(SUM(a.size_bytes), 0) AS audio_bytes
             FROM audio_objects a
             INNER JOIN lectures l ON l.user_id = a.user_id AND l.id = a.lecture_id
             WHERE l.deleted_at IS NULL
             GROUP BY l.user_id, l.course_id
           ) aus ON aus.user_id = c.user_id AND aus.course_id = c.id
           ${whereSql}
           ORDER BY c.updated_at DESC, c.id ASC
           LIMIT ? OFFSET ?`,
        )
        .bind(...params, safePageSize, offset)
        .all<Record<string, unknown>>(),
    ]);

    const items: AdminCourseRow[] = pageRes.results.map((c) => ({
      id: String(c['id']),
      userId: String(c['user_id']),
      ownerEmail: String(c['owner_email']),
      title: String(c['title']),
      colorHex: String(c['color_hex'] ?? '#2563EB'),
      lectureCount: asInt(c['lecture_count']),
      blockCount: asInt(c['block_count']),
      audioBytes: asInt(c['audio_bytes']),
      createdAt: asInt(c['created_at']),
      updatedAt: asInt(c['updated_at']),
      deletedAt: asNullableInt(c['deleted_at']),
    }));

    return {
      items,
      pagination: buildPagination(asInt(countRow?.['cnt'], 0), safePage, safePageSize),
    };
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

    // Single joined query + set-based deletes (zero N+1 loops).
    const [lecCountRow, audioRows] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM lectures WHERE user_id = ? AND course_id = ?`)
        .bind(uid, courseId)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT a.r2_key
           FROM audio_objects a
           INNER JOIN lectures l ON l.user_id = a.user_id AND l.id = a.lecture_id
           WHERE l.user_id = ? AND l.course_id = ?`,
        )
        .bind(uid, courseId)
        .all<Record<string, unknown>>(),
    ]);

    const deletedLectures = asInt(lecCountRow?.['cnt'], 0);
    const audioKeys = audioRows.results.map((r) => String(r['r2_key']));

    await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM audio_objects
           WHERE user_id = ? AND lecture_id IN (SELECT id FROM lectures WHERE user_id = ? AND course_id = ?)`,
        )
        .bind(uid, uid, courseId),
      this.db
        .prepare(
          `DELETE FROM note_blocks
           WHERE user_id = ? AND lecture_id IN (SELECT id FROM lectures WHERE user_id = ? AND course_id = ?)`,
        )
        .bind(uid, uid, courseId),
      this.db.prepare(`DELETE FROM lectures WHERE user_id = ? AND course_id = ?`).bind(uid, courseId),
      this.db.prepare(`DELETE FROM courses WHERE user_id = ? AND id = ?`).bind(uid, courseId),
    ]);
    return { deletedLectures, audioKeys };
  }

  private buildLectureWhere(query: Partial<ListLecturesQuery>): { whereSql: string; params: unknown[] } {
    const whereParts: string[] = [`l.deleted_at IS NULL`];
    const params: unknown[] = [];
    if (query.userId) {
      whereParts.push(`l.user_id = ?`);
      params.push(query.userId.toLowerCase());
    }
    if (query.courseId) {
      whereParts.push(`l.course_id = ?`);
      params.push(query.courseId);
    }
    if (query.status) {
      whereParts.push(`l.status = ?`);
      params.push(query.status);
    }
    if (query.hasAudio === true) {
      whereParts.push(`a.r2_key IS NOT NULL`);
    } else if (query.hasAudio === false) {
      whereParts.push(`a.r2_key IS NULL`);
    }
    if (query.needsRebalance === true) {
      whereParts.push(`COALESCE(bs.max_sort_key_len, 0) > ?`);
      params.push(SERVER_REBALANCE_THRESHOLD);
    } else if (query.needsRebalance === false) {
      whereParts.push(`COALESCE(bs.max_sort_key_len, 0) <= ?`);
      params.push(SERVER_REBALANCE_THRESHOLD);
    }
    const search = query.search?.trim().toLowerCase() ?? '';
    if (search) {
      const pattern = escapeSqlLike(search);
      whereParts.push(
        `(lower(l.title) LIKE ? ESCAPE '\\' OR lower(l.id) LIKE ? ESCAPE '\\' OR lower(COALESCE(c.title, l.course_id)) LIKE ? ESCAPE '\\' OR lower(COALESCE(u.email, l.user_id || '@keyleaf.local')) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern);
    }
    return { whereSql: `WHERE ${whereParts.join(' AND ')}`, params };
  }

  private mapAdminLectureRow(l: Record<string, unknown>): AdminLectureRow {
    const maxSortKeyLength = asInt(l['max_sort_key_len']);
    const audioObj: AudioObjectRecord | null =
      l['audio_r2_key'] !== null && l['audio_r2_key'] !== undefined
        ? {
            userId: String(l['user_id']),
            lectureId: String(l['id']),
            r2Key: String(l['audio_r2_key']),
            sizeBytes: asInt(l['audio_size_bytes']),
            sha256Hex: String(l['audio_sha256_hex'] ?? ''),
            durationMs: asInt(l['audio_duration_ms']),
            createdAt: asInt(l['audio_created_at']),
            updatedAt: asInt(l['audio_updated_at']),
          }
        : null;
    return {
      id: String(l['id']),
      userId: String(l['user_id']),
      ownerEmail: String(l['owner_email']),
      courseId: String(l['course_id']),
      courseTitle: String(l['course_title']),
      title: String(l['title']),
      status: String(l['status']) as 'RECORDING' | 'PAUSED' | 'COMPLETED',
      durationMs: asInt(l['duration_ms']),
      blockCount: asInt(l['block_count']),
      lockedBlockCount: asInt(l['locked_block_count']),
      rebalanceEpoch: asInt(l['rebalance_epoch']),
      maxSortKeyLength,
      needsRebalance: maxSortKeyLength > SERVER_REBALANCE_THRESHOLD,
      audioObject: audioObj,
      startedAt: asInt(l['started_at']),
      endedAt: asNullableInt(l['ended_at']),
      updatedAt: asInt(l['updated_at']),
      deletedAt: asNullableInt(l['deleted_at']),
    };
  }

  private static readonly LECTURE_SELECT_SQL = `
    SELECT l.id, l.user_id, l.course_id, l.title, l.status, l.duration_ms, l.rebalance_epoch,
           l.started_at, l.ended_at, l.updated_at, l.deleted_at,
           COALESCE(u.email, l.user_id || '@keyleaf.local') AS owner_email,
           COALESCE(c.title, l.course_id) AS course_title,
           COALESCE(bs.block_count, 0) AS block_count,
           COALESCE(bs.locked_block_count, 0) AS locked_block_count,
           COALESCE(bs.max_sort_key_len, 0) AS max_sort_key_len,
           a.r2_key AS audio_r2_key,
           a.size_bytes AS audio_size_bytes,
           a.sha256_hex AS audio_sha256_hex,
           a.duration_ms AS audio_duration_ms,
           a.created_at AS audio_created_at,
           a.updated_at AS audio_updated_at
  `;

  private static readonly LECTURE_JOIN_SQL = `
    FROM lectures l
    LEFT JOIN courses c ON c.user_id = l.user_id AND c.id = l.course_id
    LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN audio_objects a ON a.user_id = l.user_id AND a.lecture_id = l.id
    LEFT JOIN (
      SELECT user_id, lecture_id,
             COUNT(*) AS block_count,
             COALESCE(SUM(CASE WHEN status = 'user_locked' THEN 1 ELSE 0 END), 0) AS locked_block_count,
             COALESCE(MAX(length(sort_key)), 0) AS max_sort_key_len
      FROM note_blocks
      GROUP BY user_id, lecture_id
    ) bs ON bs.user_id = l.user_id AND bs.lecture_id = l.id
  `;

  async listAllAdminLectures(): Promise<AdminLectureRow[]> {
    const res = await this.db
      .prepare(
        `${D1AdminStore.LECTURE_SELECT_SQL}
         ${D1AdminStore.LECTURE_JOIN_SQL}
         WHERE l.deleted_at IS NULL
         ORDER BY l.updated_at DESC, l.id ASC`,
      )
      .all<Record<string, unknown>>();
    return res.results.map((r) => this.mapAdminLectureRow(r));
  }

  async listLectures(
    query: ListLecturesQuery,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    const { whereSql, params } = this.buildLectureWhere(query);
    const safePageSize = Math.max(1, Math.min(100, query.pageSize));
    const safePage = Math.max(1, query.page);
    const offset = (safePage - 1) * safePageSize;

    const [countRow, pageRes] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS cnt ${D1AdminStore.LECTURE_JOIN_SQL} ${whereSql}`)
        .bind(...params)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `${D1AdminStore.LECTURE_SELECT_SQL}
           ${D1AdminStore.LECTURE_JOIN_SQL}
           ${whereSql}
           ORDER BY l.updated_at DESC, l.id ASC
           LIMIT ? OFFSET ?`,
        )
        .bind(...params, safePageSize, offset)
        .all<Record<string, unknown>>(),
    ]);

    return {
      items: pageRes.results.map((r) => this.mapAdminLectureRow(r)),
      pagination: buildPagination(asInt(countRow?.['cnt'], 0), safePage, safePageSize),
    };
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

  async getAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM audio_objects WHERE user_id = ? AND lecture_id = ?`)
      .bind(userId.toLowerCase(), lectureId)
      .first<Record<string, unknown>>();
    return row ? mapAudioObjectRow(row) : null;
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
    return mapAudioObjectRow(row);
  }

  async deleteAudioObjectByKey(r2Key: string): Promise<AudioObjectRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM audio_objects WHERE r2_key = ?`)
      .bind(r2Key)
      .first<Record<string, unknown>>();
    if (!row) return null;
    await this.db.prepare(`DELETE FROM audio_objects WHERE r2_key = ?`).bind(r2Key).run();
    return mapAudioObjectRow(row);
  }

  async listAudioObjects(): Promise<AudioObjectRecord[]> {
    const res = await this.db
      .prepare(`SELECT * FROM audio_objects ORDER BY updated_at DESC`)
      .all<Record<string, unknown>>();
    return res.results.map(mapAudioObjectRow);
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
    const inputTokens = Math.max(0, Math.floor(event.inputTokens));
    const outputTokens = Math.max(0, Math.floor(event.outputTokens));
    const cachedInputTokens = Math.min(inputTokens, Math.max(0, Math.floor(event.cachedInputTokens ?? 0)));
    const thoughtTokens = Math.max(0, Math.floor(event.thoughtTokens ?? 0));
    const tokensSaved = Math.max(0, Math.floor(event.tokensSaved ?? cachedInputTokens));
    const netCost = Math.max(0, event.estimatedCostUsd);
    const grossCost = Math.max(netCost, event.grossCostUsd ?? netCost);
    const costSaved = Math.max(0, event.costSavedUsd ?? Math.max(0, grossCost - netCost));
    const cacheStatus = event.cacheStatus ?? (cachedInputTokens > 0 ? 'prompt_hit' : 'miss');
    await this.db
      .prepare(
        `INSERT INTO usage_events (
          user_id, lecture_id, action, provider, model_id, client_mode, status_code,
          latency_ms, input_tokens, output_tokens, cached_input_tokens, thought_tokens,
          tokens_saved, estimated_cost_usd, gross_cost_usd, cost_saved_usd,
          cache_status, cache_key, audio_bytes, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        inputTokens,
        outputTokens,
        cachedInputTokens,
        thoughtTokens,
        tokensSaved,
        netCost,
        grossCost,
        costSaved,
        cacheStatus,
        event.cacheKey ?? null,
        Math.max(0, Math.floor(event.audioBytes ?? 0)),
        event.errorCode ?? null,
        now,
      )
      .run();
  }

  async getUsageSummary(
    range: AdminOverviewRange,
    runtimeCacheStats: RuntimeCacheStatsSnapshot,
  ): Promise<AdminUsageSummaryResponse> {
    await this.ensureSeeded();
    const [models, sysConfig] = await Promise.all([
      this.listModels({ includeUsageStats: false }),
      this.getSystemConfig(),
    ]);
    return queryD1UsageSummary({
      db: this.db,
      models,
      sysConfig,
      range,
      runtimeCacheStats,
      nowMs: this.clock(),
    });
  }

  async listUsageUsers(query: ListUsageUsersQuery): Promise<AdminUsageUsersResponse> {
    await this.ensureSeeded();
    return queryD1UsageUsers({
      db: this.db,
      query,
      nowMs: this.clock(),
    });
  }

  async getUsageUserDetail(
    userId: string,
    range: AdminOverviewRange,
  ): Promise<AdminUsageUserDetailResponse | null> {
    await this.ensureSeeded();
    const adminUser = await this.getAdminUserById(userId);
    if (!adminUser) return null;
    const models = await this.listModels({ includeUsageStats: false });
    return queryD1UsageUserDetail({
      db: this.db,
      models,
      adminUser,
      range,
      listRecentLectures: async (uid) =>
        (await this.listLectures({ userId: uid, page: 1, pageSize: 10 })).items,
      nowMs: this.clock(),
    });
  }

  async getSynthesisCacheEntry(
    userId: string,
    cacheKey: string,
    nowMs: number,
  ): Promise<SynthesisCacheEntry | null> {
    const row = await this.db
      .prepare(
        `SELECT user_id, cache_key, lecture_id, action, provider, model_id, response_json,
                size_bytes, input_tokens, output_tokens, thought_tokens, estimated_cost_usd,
                hit_count, last_hit_at, expires_at, created_at
         FROM synthesis_cache
         WHERE user_id = ? AND cache_key = ? AND expires_at > ?`,
      )
      .bind(userId.toLowerCase(), cacheKey, nowMs)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      userId: String(row['user_id']),
      cacheKey: String(row['cache_key']),
      lectureId: String(row['lecture_id']),
      action: String(row['action']) as CacheableSynthesisAction,
      provider: String(row['provider']),
      modelId: String(row['model_id']),
      responseJson: String(row['response_json']),
      sizeBytes: asInt(row['size_bytes']),
      inputTokens: asInt(row['input_tokens']),
      outputTokens: asInt(row['output_tokens']),
      thoughtTokens: asInt(row['thought_tokens']),
      estimatedCostUsd: asFloat(row['estimated_cost_usd']),
      hitCount: asInt(row['hit_count']),
      lastHitAt: asNullableInt(row['last_hit_at']),
      expiresAt: asInt(row['expires_at']),
      createdAt: asInt(row['created_at']),
    };
  }

  async recordSynthesisCacheHit(userId: string, cacheKey: string, nowMs: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE synthesis_cache
         SET hit_count = hit_count + 1, last_hit_at = ?
         WHERE user_id = ? AND cache_key = ?`,
      )
      .bind(nowMs, userId.toLowerCase(), cacheKey)
      .run();
  }

  async upsertSynthesisCacheEntry(input: UpsertSynthesisCacheInput): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO synthesis_cache (
          user_id, cache_key, lecture_id, action, provider, model_id, response_json,
          size_bytes, input_tokens, output_tokens, thought_tokens, estimated_cost_usd,
          hit_count, last_hit_at, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
        ON CONFLICT (user_id, cache_key) DO UPDATE SET
          response_json = excluded.response_json,
          size_bytes = excluded.size_bytes,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          thought_tokens = excluded.thought_tokens,
          estimated_cost_usd = excluded.estimated_cost_usd,
          expires_at = excluded.expires_at,
          created_at = excluded.created_at`,
      )
      .bind(
        input.userId.toLowerCase(),
        input.cacheKey,
        input.lectureId,
        input.action,
        input.provider,
        input.modelId,
        input.responseJson,
        Math.max(0, Math.floor(input.sizeBytes)),
        Math.max(0, Math.floor(input.inputTokens)),
        Math.max(0, Math.floor(input.outputTokens)),
        Math.max(0, Math.floor(input.thoughtTokens)),
        Math.max(0, input.estimatedCostUsd),
        input.expiresAt,
        input.createdAt,
      )
      .run();

    const nextPrune = (cachePruneCounters.get(this.db) ?? 0) + 1;
    if (nextPrune >= SYNTHESIS_CACHE_PRUNE_INTERVAL_OPS) {
      cachePruneCounters.set(this.db, 0);
      await this.db
        .prepare(`DELETE FROM synthesis_cache WHERE expires_at <= ?`)
        .bind(input.createdAt)
        .run()
        .catch(() => undefined);
    } else {
      cachePruneCounters.set(this.db, nextPrune);
    }
  }

  async purgeSynthesisCache(
    scope: CachePurgeScope,
    nowMs: number,
    userId?: string,
  ): Promise<AdminCachePurgeResult> {
    const targetUid = scope === 'user' && userId ? userId.toLowerCase() : null;
    if (scope === 'expired') {
      const stats = await this.db
        .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM synthesis_cache WHERE expires_at <= ?`)
        .bind(nowMs)
        .first<Record<string, unknown>>();
      const res = await this.db
        .prepare(`DELETE FROM synthesis_cache WHERE expires_at <= ?`)
        .bind(nowMs)
        .run();
      return {
        purged: true,
        scope,
        userId: null,
        deletedEntries: asInt(res.meta?.changes, asInt(stats?.['cnt'])),
        freedBytes: asInt(stats?.['bytes']),
      };
    }
    if (scope === 'user' && targetUid) {
      const stats = await this.db
        .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM synthesis_cache WHERE user_id = ?`)
        .bind(targetUid)
        .first<Record<string, unknown>>();
      const res = await this.db
        .prepare(`DELETE FROM synthesis_cache WHERE user_id = ?`)
        .bind(targetUid)
        .run();
      return {
        purged: true,
        scope,
        userId: targetUid,
        deletedEntries: asInt(res.meta?.changes, asInt(stats?.['cnt'])),
        freedBytes: asInt(stats?.['bytes']),
      };
    }
    const stats = await this.db
      .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM synthesis_cache`)
      .first<Record<string, unknown>>();
    const res = await this.db.prepare(`DELETE FROM synthesis_cache`).run();
    systemConfigCache.delete(this.db);
    invalidateModelsCatalogCache(this.db);
    invalidateProviderKeysCache(this.db);
    return {
      purged: true,
      scope: 'all',
      userId: null,
      deletedEntries: asInt(res.meta?.changes, asInt(stats?.['cnt'])),
      freedBytes: asInt(stats?.['bytes']),
    };
  }

  async getOverview(
    range: AdminOverviewRange,
    providerStatus: ProviderStatusSummary[],
    orphanR2Count: number = 0,
  ): Promise<AdminOverviewResponse> {
    await this.ensureSeeded();
    const nowMs = this.clock();
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;
    const windowMs =
      range === '24h' ? 24 * hourMs : range === '7d' ? 7 * dayMs : range === '90d' ? 90 * dayMs : 30 * dayMs;
    const bucketStepMs = range === '24h' ? hourMs : dayMs;
    const bucketCount = range === '24h' ? 24 : range === '7d' ? 7 : range === '90d' ? 90 : 30;
    const sqlBucketFmt = range === '24h' ? '%Y-%m-%dT%H:00Z' : '%Y-%m-%d';
    const formatBucket = (ms: number) =>
      range === '24h' ? `${new Date(ms).toISOString().slice(0, 13)}:00Z` : new Date(ms).toISOString().slice(0, 10);

    const windowStart = nowMs - windowMs;
    const prevWindowStart = windowStart - windowMs;
    const aiActionList = `(${AI_USAGE_ACTIONS.map((action) => `'${action}'`).join(', ')})`;

    const [
      models,
      userSummaryRow,
      activeUsersCurrRow,
      activeUsersPrevRow,
      lecSummaryRow,
      rebalanceCountRow,
      audioTotalRow,
      audioBaselineRow,
      audioBucketsRes,
      usageCurrRow,
      usagePrevRow,
      usageBucketsRes,
      lecBucketsRes,
      usageByModelRes,
      errSummaryRow,
      errBucketsRes,
      errByCodeRes,
    ] = await Promise.all([
      this.listModels(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total_users,
                  COALESCE(SUM(CASE WHEN access_mode = 'hosted' THEN 1 ELSE 0 END), 0) AS hosted_users,
                  COALESCE(SUM(CASE WHEN access_mode = 'byok' THEN 1 ELSE 0 END), 0) AS byok_users,
                  COALESCE(SUM(CASE WHEN access_mode = 'hybrid' THEN 1 ELSE 0 END), 0) AS hybrid_users,
                  COALESCE(SUM(${NEAR_QUOTA_SQL_CASE}), 0) AS near_quota_count
           FROM users u
           LEFT JOIN (
             SELECT user_id, COALESCE(SUM(size_bytes), 0) AS storage_bytes
             FROM audio_objects GROUP BY user_id
           ) a ON a.user_id = u.id`,
        )
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM (
             SELECT user_id FROM usage_events WHERE created_at >= ? AND created_at <= ?
             UNION
             SELECT id AS user_id FROM users WHERE last_active_at IS NOT NULL AND last_active_at >= ?
           )`,
        )
        .bind(windowStart, nowMs, windowStart)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(DISTINCT user_id) AS cnt
           FROM usage_events WHERE created_at >= ? AND created_at < ?`,
        )
        .bind(prevWindowStart, windowStart)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN started_at >= ? AND started_at <= ? THEN 1 ELSE 0 END), 0) AS curr_lecs,
                  COALESCE(SUM(CASE WHEN started_at >= ? AND started_at < ? THEN 1 ELSE 0 END), 0) AS prev_lecs
           FROM lectures WHERE deleted_at IS NULL`,
        )
        .bind(windowStart, nowMs, prevWindowStart, windowStart)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM (
             SELECT nb.user_id, nb.lecture_id
             FROM note_blocks nb
             INNER JOIN lectures l ON l.user_id = nb.user_id AND l.id = nb.lecture_id
             WHERE l.deleted_at IS NULL
             GROUP BY nb.user_id, nb.lecture_id
             HAVING MAX(length(nb.sort_key)) > ?
           )`,
        )
        .bind(SERVER_REBALANCE_THRESHOLD)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM audio_objects`)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes
           FROM audio_objects WHERE created_at < ?`,
        )
        .bind(windowStart)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT strftime('${sqlBucketFmt}', created_at / 1000, 'unixepoch') AS bucket,
                  COUNT(*) AS added_objects,
                  COALESCE(SUM(size_bytes), 0) AS added_bytes
           FROM audio_objects
           WHERE created_at >= ? AND created_at <= ?
           GROUP BY bucket`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total_events,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN 1 ELSE 0 END), 0) AS ai_requests,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN input_tokens ELSE 0 END), 0) AS input_tokens,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN output_tokens ELSE 0 END), 0) AS output_tokens,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN thought_tokens ELSE 0 END), 0) AS thought_tokens,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN estimated_cost_usd ELSE 0 END), 0) AS ai_cost,
                  COALESCE(SUM(CASE WHEN client_mode = 'hosted' AND action IN ${aiActionList} THEN 1 ELSE 0 END), 0) AS hosted_requests,
                  COALESCE(SUM(CASE WHEN client_mode = 'byok' OR action = 'byok_session' THEN 1 ELSE 0 END), 0) AS byok_sessions
           FROM usage_events
           WHERE created_at >= ? AND created_at <= ?`,
        )
        .bind(windowStart, nowMs)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN 1 ELSE 0 END), 0) AS ai_requests,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN estimated_cost_usd ELSE 0 END), 0) AS ai_cost
           FROM usage_events
           WHERE created_at >= ? AND created_at < ?`,
        )
        .bind(prevWindowStart, windowStart)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT strftime('${sqlBucketFmt}', created_at / 1000, 'unixepoch') AS bucket,
                  COUNT(DISTINCT user_id) AS active_users,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} THEN 1 ELSE 0 END), 0) AS ai_requests,
                  COALESCE(SUM(CASE WHEN action = 'sync' THEN 1 ELSE 0 END), 0) AS sync_ops,
                  COALESCE(SUM(CASE WHEN action IN ${aiActionList} AND client_mode <> 'byok' THEN 1 ELSE 0 END), 0) AS hosted_requests,
                  COALESCE(SUM(CASE WHEN (action IN ${aiActionList} AND client_mode = 'byok') OR action = 'byok_session' THEN 1 ELSE 0 END), 0) AS byok_sessions
           FROM usage_events
           WHERE created_at >= ? AND created_at <= ?
           GROUP BY bucket`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT strftime('${sqlBucketFmt}', started_at / 1000, 'unixepoch') AS bucket,
                  COUNT(*) AS lectures_recorded,
                  COALESCE(SUM(duration_ms), 0) AS duration_ms,
                  COUNT(DISTINCT user_id) AS lec_users
           FROM lectures
           WHERE deleted_at IS NULL AND started_at >= ? AND started_at <= ?
           GROUP BY bucket`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT model_id,
                  MIN(provider) AS provider,
                  COUNT(*) AS reqs,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(thought_tokens), 0) AS thought_tokens,
                  COALESCE(SUM(estimated_cost_usd), 0) AS cost
           FROM usage_events
           WHERE created_at >= ? AND created_at <= ? AND action IN ${aiActionList}
           GROUP BY model_id`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total_errors,
                  COALESCE(SUM(CASE WHEN status_code = 429 OR error_code IN ('RATE_LIMITED', 'QUOTA_EXCEEDED') THEN 1 ELSE 0 END), 0) AS rate_limited
           FROM server_error_logs
           WHERE created_at >= ? AND created_at <= ?`,
        )
        .bind(windowStart, nowMs)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT strftime('${sqlBucketFmt}', created_at / 1000, 'unixepoch') AS bucket,
                  COALESCE(SUM(CASE WHEN status_code = 429 THEN 1 ELSE 0 END), 0) AS rl429,
                  COALESCE(SUM(CASE WHEN status_code = 401 THEN 1 ELSE 0 END), 0) AS auth401,
                  COALESCE(SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END), 0) AS s5xx,
                  COALESCE(SUM(CASE WHEN status_code < 500 AND status_code <> 429 AND status_code <> 401 THEN 1 ELSE 0 END), 0) AS c4xx
           FROM server_error_logs
           WHERE created_at >= ? AND created_at <= ?
           GROUP BY bucket`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT error_code AS code, COUNT(*) AS cnt
           FROM server_error_logs
           WHERE created_at >= ? AND created_at <= ?
           GROUP BY error_code
           ORDER BY cnt DESC
           LIMIT 50`,
        )
        .bind(windowStart, nowMs)
        .all<Record<string, unknown>>(),
    ]);

    const totalCurrentEvents = asInt(usageCurrRow?.['total_events']);
    let p95ResponseMs = 0;
    if (totalCurrentEvents > 0) {
      const p95Offset = Math.min(totalCurrentEvents - 1, Math.max(0, Math.ceil(totalCurrentEvents * 0.95) - 1));
      const p95Row = await this.db
        .prepare(
          `SELECT latency_ms FROM usage_events
           WHERE created_at >= ? AND created_at <= ?
           ORDER BY latency_ms ASC LIMIT 1 OFFSET ?`,
        )
        .bind(windowStart, nowMs, p95Offset)
        .first<Record<string, unknown>>();
      p95ResponseMs = Math.round(asFloat(p95Row?.['latency_ms']));
    }

    const buckets: string[] = [];
    const alignedEnd = Math.floor(nowMs / bucketStepMs) * bucketStepMs;
    for (let i = bucketCount - 1; i >= 0; i -= 1) {
      buckets.push(formatBucket(alignedEnd - i * bucketStepMs));
    }

    const usageBucketMap = new Map(usageBucketsRes.results.map((r) => [String(r['bucket']), r]));
    const lecBucketMap = new Map(lecBucketsRes.results.map((r) => [String(r['bucket']), r]));
    const audioBucketMap = new Map(audioBucketsRes.results.map((r) => [String(r['bucket']), r]));
    const errBucketMap = new Map(errBucketsRes.results.map((r) => [String(r['bucket']), r]));

    const dailyUsage: AdminOverviewResponse['series']['dailyUsage'] = [];
    const storageGrowth: AdminOverviewResponse['series']['storageGrowth'] = [];
    const errorTimeline: AdminOverviewResponse['series']['errorBreakdown']['timeline'] = [];
    const modeTrend: AdminOverviewResponse['series']['modeShare']['trend'] = [];

    let runningBytes = asInt(audioBaselineRow?.['total_bytes']);
    let runningObjects = asInt(audioBaselineRow?.['cnt']);

    for (const bucket of buckets) {
      const u = usageBucketMap.get(bucket);
      const l = lecBucketMap.get(bucket);
      const a = audioBucketMap.get(bucket);
      const e = errBucketMap.get(bucket);
      const addedBytes = asInt(a?.['added_bytes']);
      const addedObjects = asInt(a?.['added_objects']);
      runningBytes += addedBytes;
      runningObjects += addedObjects;

      dailyUsage.push({
        bucket,
        activeUsers: Math.max(asInt(u?.['active_users']), asInt(l?.['lec_users'])),
        lecturesRecorded: asInt(l?.['lectures_recorded']),
        aiRequests: asInt(u?.['ai_requests']),
        syncOps: asInt(u?.['sync_ops']),
        audioMinutes: Math.round((asInt(l?.['duration_ms']) / 60_000) * 10) / 10,
      });
      storageGrowth.push({
        bucket,
        addedBytes,
        cumulativeBytes: runningBytes,
        objectCount: runningObjects,
      });
      errorTimeline.push({
        bucket,
        rateLimited429: asInt(e?.['rl429']),
        auth401: asInt(e?.['auth401']),
        server5xx: asInt(e?.['s5xx']),
        client4xx: asInt(e?.['c4xx']),
      });
      modeTrend.push({
        bucket,
        hostedRequests: asInt(u?.['hosted_requests']),
        byokSessions: asInt(u?.['byok_sessions']),
      });
    }

    const modelMeta = new Map(models.map((m) => [m.id, m]));
    const byModelMap = initEnabledModelUsageMap(models);
    for (const r of usageByModelRes.results) {
      const modelId = String(r['model_id']);
      const inTok = asInt(r['input_tokens']);
      const outTok = asInt(r['output_tokens']);
      const thoughtTok = asInt(r['thought_tokens']);
      byModelMap.set(modelId, {
        modelId,
        displayName: modelMeta.get(modelId)?.displayName ?? modelId,
        provider: String(r['provider']),
        requests: asInt(r['reqs']),
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: inTok + outTok + thoughtTok,
        estimatedCostUsd: Math.round(asFloat(r['cost']) * 10000) / 10000,
      });
    }
    const usageByModel = sortUsageByModel(byModelMap);

    const activeUsers = asInt(activeUsersCurrRow?.['cnt']);
    const prevActiveUsers = asInt(activeUsersPrevRow?.['cnt']);
    const currLectures = asInt(lecSummaryRow?.['curr_lecs']);
    const prevLectures = asInt(lecSummaryRow?.['prev_lecs']);
    const aiRequests = asInt(usageCurrRow?.['ai_requests']);
    const prevAiRequests = asInt(usagePrevRow?.['ai_requests']);
    const inputTokens = asInt(usageCurrRow?.['input_tokens']);
    const outputTokens = asInt(usageCurrRow?.['output_tokens']);
    const thoughtTokens = asInt(usageCurrRow?.['thought_tokens']);
    const estimatedAiCostUsd = Math.round(asFloat(usageCurrRow?.['ai_cost']) * 10000) / 10000;
    const prevCostUsd = asFloat(usagePrevRow?.['ai_cost']);
    const totalErrors = asInt(errSummaryRow?.['total_errors']);
    const rateLimitedCount = asInt(errSummaryRow?.['rate_limited']);
    const errorRatePct = Math.round((totalErrors / Math.max(1, totalCurrentEvents + totalErrors)) * 1000) / 10;

    const { defaultFastModelId, defaultDeepModelId } = resolveDefaultModelIds(models);
    const enabledModelCount = models.filter((m) => m.enabled).length;
    const recentAlerts = buildOverviewAlerts({
      orphanR2Count,
      nearQuotaCount: asInt(userSummaryRow?.['near_quota_count']),
      needsRebalanceCount: asInt(rebalanceCountRow?.['cnt']),
      providerStatus,
    });

    return {
      range,
      generatedAt: nowMs,
      kpis: {
        activeUsers,
        totalUsers: asInt(userSummaryRow?.['total_users']),
        activeUsersDeltaPct: computeDeltaPct(activeUsers, prevActiveUsers),
        lecturesRecorded: currLectures,
        lecturesDeltaPct: computeDeltaPct(currLectures, prevLectures),
        aiRequests,
        aiRequestsDeltaPct: computeDeltaPct(aiRequests, prevAiRequests),
        estimatedAiCostUsd,
        estimatedCostDeltaPct: computeDeltaPct(estimatedAiCostUsd, prevCostUsd),
        totalTokens: inputTokens + outputTokens + thoughtTokens,
        inputTokens,
        outputTokens,
        r2StorageBytes: asInt(audioTotalRow?.['total_bytes']),
        audioObjectCount: asInt(audioTotalRow?.['cnt']),
        orphanAudioCount: orphanR2Count,
        errorRatePct,
        rateLimitedCount,
        p95ResponseMs,
      },
      activeDefaults: {
        fastModelId: defaultFastModelId,
        deepModelId: defaultDeepModelId,
        enabledModelCount,
        providerStatus,
      },
      series: {
        dailyUsage,
        usageByModel,
        storageGrowth,
        errorBreakdown: {
          timeline: errorTimeline,
          byCode: errByCodeRes.results.map((r) => ({
            code: String(r['code']),
            count: asInt(r['cnt']),
          })),
        },
        modeShare: {
          hostedUsers: asInt(userSummaryRow?.['hosted_users']),
          byokUsers: asInt(userSummaryRow?.['byok_users']),
          hybridUsers: asInt(userSummaryRow?.['hybrid_users']),
          hostedRequests: asInt(usageCurrRow?.['hosted_requests']),
          byokReportedSessions: asInt(usageCurrRow?.['byok_sessions']),
          trend: modeTrend,
        },
      },
      recentAlerts,
    };
  }

  private applyEnvDefaultsIfUnconfigured(cfg: SystemConfigRecord): SystemConfigRecord {
    if (cfg.updatedBy !== null) return cfg;
    const envOrigins = [
      ...new Set(
        parseCsvAllowlist(this.env?.ALLOWED_ORIGINS, [])
          .map((o) => validateCorsOriginEntry(o))
          .filter((o): o is string => Boolean(o)),
      ),
    ];
    const envHosts = [
      ...new Set(
        parseCsvAllowlist(this.env?.ALLOWED_UPSTREAM_HOSTS, [])
          .map((h) => h.trim().toLowerCase())
          .filter((h) => h.length > 0 && !isPrivateOrBlockedHost(h)),
      ),
    ];
    return {
      ...cfg,
      corsAllowedOrigins: envOrigins.length > 0 ? envOrigins : cfg.corsAllowedOrigins,
      allowedUpstreamHosts: envHosts.length > 0 ? envHosts : cfg.allowedUpstreamHosts,
    };
  }

  async getSystemConfig(): Promise<SystemConfigRecord> {
    const nowMs = this.clock();
    const metrics = getOrInitSystemConfigMetrics(this.db);
    const cached = systemConfigCache.get(this.db);
    if (cached && nowMs < cached.expiresAt) {
      metrics.hits += 1;
      return this.applyEnvDefaultsIfUnconfigured(cloneSystemConfig(cached.value));
    }
    metrics.misses += 1;
    await this.ensureSeeded();
    const row = await this.db
      .prepare(`SELECT * FROM system_config WHERE id = 1`)
      .first<Record<string, unknown>>();
    const def = createDefaultSystemConfig(nowMs);
    if (!row) return this.applyEnvDefaultsIfUnconfigured(def);
    const rawFeatures = safeJsonParse<
      Partial<SystemFeaturesConfig> & { keyPoolStrategy?: unknown }
    >(row['features_json'], {});
    const { keyPoolStrategy: rawStrategy, ...featureFields } = rawFeatures;
    const keyPoolStrategy: KeyPoolStrategy = isValidKeyPoolStrategy(rawStrategy)
      ? rawStrategy
      : def.keyPoolStrategy;
    const rawTtl = featureFields.responseCacheTtlSec;
    const responseCacheTtlSec =
      typeof rawTtl === 'number' && Number.isFinite(rawTtl)
        ? Math.max(60, Math.min(86_400, Math.floor(rawTtl)))
        : def.features.responseCacheTtlSec;
    const resolved: SystemConfigRecord = {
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
        ...featureFields,
        responseCacheEnabled:
          typeof featureFields.responseCacheEnabled === 'boolean'
            ? featureFields.responseCacheEnabled
            : def.features.responseCacheEnabled,
        responseCacheTtlSec,
      },
      keyPoolStrategy,
      updatedAt: asInt(row['updated_at']),
      updatedBy: row['updated_by'] === null ? null : String(row['updated_by']),
    };
    systemConfigCache.set(this.db, {
      value: cloneSystemConfig(resolved),
      expiresAt: nowMs + SYSTEM_CONFIG_CACHE_TTL_MS,
    });
    return this.applyEnvDefaultsIfUnconfigured(resolved);
  }

  async updateSystemConfig(
    patch: PatchSystemConfigInput,
    updatedBy: string | null,
  ): Promise<SystemConfigRecord> {
    systemConfigCache.delete(this.db);
    const current = await this.getSystemConfig();
    const next: SystemConfigRecord = {
      corsAllowedOrigins: patch.corsAllowedOrigins ?? current.corsAllowedOrigins,
      allowedUpstreamHosts: patch.allowedUpstreamHosts ?? current.allowedUpstreamHosts,
      rateLimits: { ...current.rateLimits, ...(patch.rateLimits ?? {}) },
      defaultUserQuotas: { ...current.defaultUserQuotas, ...(patch.defaultUserQuotas ?? {}) },
      uploadCaps: { ...current.uploadCaps, ...(patch.uploadCaps ?? {}) },
      features: { ...current.features, ...(patch.features ?? {}) },
      keyPoolStrategy: patch.keyPoolStrategy ?? current.keyPoolStrategy,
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
        JSON.stringify({ ...next.features, keyPoolStrategy: next.keyPoolStrategy }),
        next.updatedAt,
        next.updatedBy,
      )
      .run();
    systemConfigCache.set(this.db, {
      value: cloneSystemConfig(next),
      expiresAt: this.clock() + SYSTEM_CONFIG_CACHE_TTL_MS,
    });
    return next;
  }

  async setKeyPoolStrategy(strategy: KeyPoolStrategy): Promise<KeyPoolStrategy> {
    await this.ensureSeeded();
    // Update only $.keyPoolStrategy inside features_json without touching updated_by or CORS overrides.
    await this.db
      .prepare(
        `UPDATE system_config
         SET features_json = json_set(features_json, '$.keyPoolStrategy', ?),
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(strategy, this.clock())
      .run();
    systemConfigCache.delete(this.db);
    return strategy;
  }

  async listProviderKeys(provider: 'gemini'): Promise<StoredProviderKeyRecord[]> {
    const nowMs = this.clock();
    const byProvider = providerKeysCache.get(this.db);
    const cached = byProvider?.get(provider);
    if (cached && nowMs < cached.expiresAt) {
      return cached.value.map(cloneProviderKeyRecord);
    }
    const genBefore = providerKeysGeneration.get(this.db) ?? 0;
    const res = await this.db
      .prepare(
        `SELECT * FROM provider_api_keys
         WHERE provider = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .bind(provider)
      .all<Record<string, unknown>>();
    const rows = res.results.map(mapProviderKeyRow);
    if ((providerKeysGeneration.get(this.db) ?? 0) === genBefore) {
      const currentMap =
        providerKeysCache.get(this.db) ??
        new Map<'gemini', { value: StoredProviderKeyRecord[]; expiresAt: number }>();
      currentMap.set(provider, {
        value: rows.map(cloneProviderKeyRecord),
        expiresAt: nowMs + PROVIDER_KEYS_CACHE_TTL_MS,
      });
      providerKeysCache.set(this.db, currentMap);
    }
    return rows;
  }

  async hasEnabledUsableProviderKey(provider: 'gemini'): Promise<boolean> {
    const nowMs = this.clock();
    const cached = providerKeysCache.get(this.db)?.get(provider);
    if (cached && nowMs < cached.expiresAt) {
      return cached.value.some((k) => k.enabled && k.status !== 'invalid');
    }
    const row = await this.db
      .prepare(
        `SELECT 1 AS ok FROM provider_api_keys
         WHERE provider = ? AND enabled = 1 AND status <> 'invalid'
         LIMIT 1`,
      )
      .bind(provider)
      .first<Record<string, unknown>>();
    return Boolean(row);
  }

  async getProviderKey(id: string): Promise<StoredProviderKeyRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM provider_api_keys WHERE id = ?`)
      .bind(id)
      .first<Record<string, unknown>>();
    return row ? mapProviderKeyRow(row) : null;
  }

  async createProviderKey(input: CreateStoredProviderKeyInput): Promise<StoredProviderKeyRecord> {
    await this.db
      .prepare(
        `INSERT INTO provider_api_keys (
           id, provider, label, masked_hint, key_fingerprint, encrypted_secret,
           enabled, weight, status, cooldown_until, consecutive_errors, last_error_code,
           last_used_at, last_latency_ms, ewma_latency_ms, total_requests, total_errors,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL, NULL, 0, 0, ?, ?)`,
      )
      .bind(
        input.id,
        input.provider,
        input.label,
        input.maskedHint,
        input.keyFingerprint,
        input.encryptedSecret,
        input.enabled ? 1 : 0,
        input.weight,
        input.status,
        input.createdAt,
        input.updatedAt,
      )
      .run();
    invalidateProviderKeysCache(this.db);
    return (await this.getProviderKey(input.id))!;
  }

  async updateProviderKey(
    id: string,
    patch: UpdateStoredProviderKeyInput,
  ): Promise<StoredProviderKeyRecord> {
    const existing = await this.getProviderKey(id);
    if (!existing) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }
    const nextLabel = patch.label !== undefined ? patch.label : existing.label;
    const nextWeight = patch.weight !== undefined ? patch.weight : existing.weight;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextStatus = patch.status !== undefined ? patch.status : existing.status;
    const nextCooldown =
      patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil;
    const nextConsecutiveErrors =
      patch.consecutiveErrors !== undefined ? patch.consecutiveErrors : existing.consecutiveErrors;
    const nextLastError =
      patch.lastErrorCode !== undefined ? patch.lastErrorCode : existing.lastErrorCode;

    await this.db
      .prepare(
        `UPDATE provider_api_keys
         SET label = ?,
             weight = ?,
             enabled = ?,
             status = ?,
             cooldown_until = ?,
             consecutive_errors = ?,
             last_error_code = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextLabel,
        nextWeight,
        nextEnabled ? 1 : 0,
        nextStatus,
        nextCooldown,
        nextConsecutiveErrors,
        nextLastError,
        patch.updatedAt,
        id,
      )
      .run();
    invalidateProviderKeysCache(this.db);
    return (await this.getProviderKey(id))!;
  }

  async updateProviderKeyStats(id: string, stats: UpdateProviderKeyStatsInput): Promise<void> {
    const consecutiveErrors = Math.max(0, Math.floor(stats.consecutiveErrors));
    const requestsDelta = Math.max(0, Math.floor(stats.requestsDelta));
    const errorsDelta = Math.max(0, Math.floor(stats.errorsDelta));
    await this.db
      .prepare(
        `UPDATE provider_api_keys
         SET status = CASE
               WHEN updated_at <= ? THEN (CASE WHEN enabled = 0 AND ? != 'invalid' THEN 'disabled' ELSE ? END)
               ELSE status
             END,
             cooldown_until = CASE
               WHEN updated_at <= ? THEN (CASE WHEN enabled = 0 OR ? != 'cooldown' THEN NULL ELSE ? END)
               ELSE cooldown_until
             END,
             consecutive_errors = CASE WHEN updated_at <= ? THEN ? ELSE consecutive_errors END,
             last_error_code = CASE WHEN updated_at <= ? THEN ? ELSE last_error_code END,
             last_used_at = CASE WHEN updated_at <= ? THEN COALESCE(?, last_used_at) ELSE last_used_at END,
             last_latency_ms = CASE WHEN updated_at <= ? THEN COALESCE(?, last_latency_ms) ELSE last_latency_ms END,
             ewma_latency_ms = CASE WHEN updated_at <= ? THEN COALESCE(?, ewma_latency_ms) ELSE ewma_latency_ms END,
             total_requests = total_requests + ?,
             total_errors = total_errors + ?,
             updated_at = CASE WHEN updated_at <= ? THEN ? ELSE updated_at END
         WHERE id = ?`,
      )
      .bind(
        stats.updatedAt,
        stats.status,
        stats.status,
        stats.updatedAt,
        stats.status,
        stats.cooldownUntil,
        stats.updatedAt,
        consecutiveErrors,
        stats.updatedAt,
        stats.lastErrorCode,
        stats.updatedAt,
        stats.lastUsedAt ?? null,
        stats.updatedAt,
        stats.lastLatencyMs ?? null,
        stats.updatedAt,
        stats.ewmaLatencyMs ?? null,
        requestsDelta,
        errorsDelta,
        stats.updatedAt,
        stats.updatedAt,
        id,
      )
      .run();
    // Always invalidate cache immediately on any error or non-healthy status transition (cooldown/invalid/disabled).
    // For routine healthy success updates, keep the isolate cache warm by synchronizing counters in-place.
    if (errorsDelta > 0 || stats.status !== 'healthy') {
      invalidateProviderKeysCache(this.db);
    } else {
      const byProvider = providerKeysCache.get(this.db);
      if (!byProvider) {
        invalidateProviderKeysCache(this.db);
      } else {
        let updatedInPlace = false;
        for (const cached of byProvider.values()) {
          const entry = cached.value.find((k) => k.id === id);
          if (!entry) continue;
          if (!entry.enabled || entry.status !== 'healthy' || entry.consecutiveErrors > 0) {
            invalidateProviderKeysCache(this.db);
            updatedInPlace = true;
            break;
          }
          if (entry.updatedAt <= stats.updatedAt) {
            entry.lastErrorCode = stats.lastErrorCode;
            if (stats.lastUsedAt !== undefined && stats.lastUsedAt !== null) {
              entry.lastUsedAt = stats.lastUsedAt;
            }
            if (stats.lastLatencyMs !== undefined && stats.lastLatencyMs !== null) {
              entry.lastLatencyMs = stats.lastLatencyMs;
            }
            if (stats.ewmaLatencyMs !== undefined && stats.ewmaLatencyMs !== null) {
              entry.ewmaLatencyMs = stats.ewmaLatencyMs;
            }
            entry.updatedAt = stats.updatedAt;
          }
          entry.totalRequests += requestsDelta;
          updatedInPlace = true;
        }
        if (!updatedInPlace) {
          invalidateProviderKeysCache(this.db);
        }
      }
    }
  }

  async deleteProviderKey(id: string): Promise<boolean> {
    const res = await this.db
      .prepare(`DELETE FROM provider_api_keys WHERE id = ?`)
      .bind(id)
      .run();
    invalidateProviderKeysCache(this.db);
    return asInt(res.meta?.changes, 0) > 0;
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
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (query.action) {
      whereParts.push(`action = ?`);
      params.push(query.action);
    }
    if (query.actorId) {
      whereParts.push(`actor_id = ?`);
      params.push(query.actorId.toLowerCase());
    }
    if (query.targetType) {
      whereParts.push(`target_type = ?`);
      params.push(query.targetType);
    }
    if (query.outcome) {
      whereParts.push(`outcome = ?`);
      params.push(query.outcome);
    }
    if (query.from !== undefined) {
      whereParts.push(`created_at >= ?`);
      params.push(query.from);
    }
    if (query.to !== undefined) {
      whereParts.push(`created_at <= ?`);
      params.push(query.to);
    }
    const search = query.search?.trim().toLowerCase() ?? '';
    if (search) {
      const pattern = escapeSqlLike(search);
      whereParts.push(
        `(lower(action) LIKE ? ESCAPE '\\' OR lower(actor_email) LIKE ? ESCAPE '\\' OR lower(target_type) LIKE ? ESCAPE '\\' OR lower(target_id) LIKE ? ESCAPE '\\' OR lower(summary) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const safePageSize = Math.max(1, Math.min(100, query.pageSize));
    const safePage = Math.max(1, query.page);
    const offset = (safePage - 1) * safePageSize;

    const [countRow, pageRes] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM admin_audit_logs ${whereSql}`)
        .bind(...params)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT * FROM admin_audit_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...params, safePageSize, offset)
        .all<Record<string, unknown>>(),
    ]);

    return {
      items: pageRes.results.map(mapAuditLogRow),
      pagination: buildPagination(asInt(countRow?.['cnt'], 0), safePage, safePageSize),
    };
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
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (query.code) {
      whereParts.push(`error_code = ?`);
      params.push(query.code);
    }
    if (query.route) {
      whereParts.push(`route LIKE ? ESCAPE '\\'`);
      params.push(escapeSqlLike(query.route));
    }
    if (query.severity) {
      whereParts.push(`severity = ?`);
      params.push(query.severity);
    }
    if (query.from !== undefined) {
      whereParts.push(`created_at >= ?`);
      params.push(query.from);
    }
    if (query.to !== undefined) {
      whereParts.push(`created_at <= ?`);
      params.push(query.to);
    }
    const search = query.search?.trim().toLowerCase() ?? '';
    if (search) {
      const pattern = escapeSqlLike(search);
      whereParts.push(
        `(lower(request_id) LIKE ? ESCAPE '\\' OR lower(route) LIKE ? ESCAPE '\\' OR lower(error_code) LIKE ? ESCAPE '\\' OR lower(summary) LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern);
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const safePageSize = Math.max(1, Math.min(100, query.pageSize));
    const safePage = Math.max(1, query.page);
    const offset = (safePage - 1) * safePageSize;

    const [countRow, pageRes] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM server_error_logs ${whereSql}`)
        .bind(...params)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT * FROM server_error_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...params, safePageSize, offset)
        .all<Record<string, unknown>>(),
    ]);

    return {
      items: pageRes.results.map(mapErrorLogRow),
      pagination: buildPagination(asInt(countRow?.['cnt'], 0), safePage, safePageSize),
    };
  }

  private async maybePruneRateLimitBuckets(opsDelta: number, nowMs: number): Promise<void> {
    const nextCount = (pruneCounters.get(this.db) ?? 0) + opsDelta;
    if (nextCount >= RATE_BUCKET_PRUNE_INTERVAL_OPS) {
      pruneCounters.set(this.db, 0);
      await this.pruneExpiredRateLimitBuckets(nowMs - RATE_BUCKET_RETENTION_MS).catch(() => 0);
    } else {
      pruneCounters.set(this.db, nextCount);
    }
  }

  async incrementRateLimitBucket(
    bucketKey: string,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitBucketState> {
    const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
    const row = await this.db
      .prepare(RATE_LIMIT_SINGLE_UPSERT_SQL)
      .bind(bucketKey, windowStartMs, nowMs)
      .first<Record<string, unknown>>();

    await this.maybePruneRateLimitBuckets(1, nowMs);

    return {
      count: asInt(row?.['request_count'], 1),
      windowStartMs: asInt(row?.['window_start_ms'], windowStartMs),
    };
  }

  async incrementRateLimitBucketsBatch(
    specs: readonly RateLimitBucketIncrementSpec[],
    nowMs: number,
  ): Promise<RateLimitBucketState[]> {
    if (specs.length === 0) {
      return [];
    }

    const preparedWindows = specs.map((spec) => ({
      ...spec,
      windowStartMs: Math.floor(nowMs / spec.windowMs) * spec.windowMs,
    }));

    const stmts: D1PreparedStatementLike[] = preparedWindows.map((spec, idx) => {
      const priorLimited = preparedWindows
        .slice(0, idx)
        .filter((prev) => prev.limit !== undefined && prev.limit > 0);

      if (priorLimited.length === 0) {
        return this.db
          .prepare(RATE_LIMIT_SINGLE_UPSERT_SQL)
          .bind(spec.bucketKey, spec.windowStartMs, nowMs);
      }

      // Atomic conditional upsert: skip incrementing longer-window buckets when a shorter-window
      // bucket in the same transaction has already exceeded its cap.
      const guardPredicates = priorLimited
        .map(() => `(bucket_key = ? AND window_start_ms = ? AND request_count > ?)`)
        .join(' OR ');
      const guardBindings: unknown[] = [];
      for (const prev of priorLimited) {
        guardBindings.push(prev.bucketKey, prev.windowStartMs, prev.limit);
      }

      return this.db
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, request_count, updated_at)
           SELECT ?, ?, 1, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM rate_limit_buckets
             WHERE ${guardPredicates}
           )
           ${RATE_LIMIT_UPSERT_CONFLICT_SQL}`,
        )
        .bind(spec.bucketKey, spec.windowStartMs, nowMs, ...guardBindings);
    });

    const batchResults = await this.db.batch<Record<string, unknown>>(stmts);
    await this.maybePruneRateLimitBuckets(specs.length, nowMs);

    return preparedWindows.map((spec, idx) => {
      const row = batchResults[idx]?.results?.[0];
      if (!row) {
        return { count: 0, windowStartMs: spec.windowStartMs };
      }
      return {
        count: asInt(row['request_count'], 1),
        windowStartMs: asInt(row['window_start_ms'], spec.windowStartMs),
      };
    });
  }

  async pruneExpiredRateLimitBuckets(cutoffMs: number): Promise<number> {
    const longBucketCutoffMs = cutoffMs - VISION_30D_BUCKET_EXTRA_RETENTION_MS;
    const res = await this.db
      .prepare(
        `DELETE FROM rate_limit_buckets
         WHERE (bucket_key NOT LIKE ? AND updated_at < ?)
            OR (bucket_key LIKE ? AND updated_at < ?)`,
      )
      .bind(VISION_30D_BUCKET_LIKE, cutoffMs, VISION_30D_BUCKET_LIKE, longBucketCutoffMs)
      .run();
    return asInt(res.meta?.changes, 0);
  }
}
