import {
  buildOverviewAlerts,
  computeCacheHitRatePct,
  computeDeltaPct,
  computeUserQuotaPct,
  createDefaultSystemConfig,
  createEmptyActionBreakdownMap,
  initEnabledModelUsageMap,
  paginateArray,
  resolveUsageRangeWindow,
  roundUsd,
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
} from '../src/adminStore';
import { sortAndFilterUsageUserRows } from '../src/d1UsageAnalytics';
import { constantTimeEqual } from '../src/auth';
import {
  compareKeysAscii,
  rebalanceKeys,
  SERVER_REBALANCE_THRESHOLD,
} from '../src/fractionalIndex';
import {
  resolveDefaultModelIds,
  resolveSeedModelsFromEnv,
  sortModelsByPriority,
  type CreateModelInput,
  type PatchModelInput,
} from '../src/modelCatalog';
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
  type SyncOpRecord,
  type SyncOpResult,
  type SyncStorageBackend,
} from '../src/opLogSync';
import { needsMonthlyQuotaRollover } from '../src/rateLimit';
import {
  CloudApiError,
  isAiUsageAction,
  isPrivateOrBlockedHost,
  isValidEntityId,
  normalizeEmail,
  normalizeUuid,
  parseCsvAllowlist,
  validateCorsOriginEntry,
  type AdminAuditLogRow,
  type AdminCachePurgeResult,
  type AdminCourseRow,
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewRange,
  type AdminOverviewResponse,
  type AdminUsageActionKey,
  type AdminUsageModelBreakdown,
  type AdminUsageSummaryResponse,
  type AdminUsageTimelinePoint,
  type AdminUsageUserDetailResponse,
  type AdminUsageUsersResponse,
  type AdminUserRecord,
  type AdminUserUsageRow,
  type AudioObjectRecord,
  type CachePurgeScope,
  type CourseRecord,
  type KeyPoolStrategy,
  type NoteBlockRecord,
  type OAuthIdentityRecord,
  type OAuthProviderId,
  type PaginationMeta,
  type ProviderKeyStatus,
  type ProviderStatusSummary,
  type RuntimeCacheStatsSnapshot,
  type ServerErrorLogRow,
  type StoredProviderKeyRecord,
  type StoredUserRecord,
  type StudioPreferences,
  type SynthesisCacheEntry,
  type SystemConfigRecord,
  type UsageEventInput,
  type UsageEventRecord,
  type UserRole,
  type WorkerEnv,
} from '../src/types';

/**
 * In-memory StorageBackend mirroring SQL migrations 0001 + 0002 + 0003 semantics for unit tests.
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
      return makeSyncResult(op.clientOpId, 'INVALID', 'INVALID_PAYLOAD');
    }

    const opDedupKey = this.tenantKey(userId, op.clientOpId);
    const duplicate = this.opByUserAndClientId.get(opDedupKey);
    if (duplicate) {
      return makeSyncResult(
        op.clientOpId,
        'DUPLICATE',
        null,
        duplicate.resultingRevision,
        duplicate.serverSeq,
      );
    }

    const nowMs = this.clock();

    if (isEntitySyncOpKind(op.opKind)) {
      if (op.actor !== 'user') {
        return makeSyncResult(op.clientOpId, 'CONFLICT', 'USER_ACTOR_REQUIRED');
      }
      let entityType: SyncOpRecord['entityType'] = 'course';
      let lectureId = op.lectureId;
      if (op.opKind === 'upsert_course') {
        entityType = 'course';
        const existing = this.courses.get(this.tenantKey(userId, op.entityId));
        const normalized = normalizeCourseUpsertPayload(op.payload, existing);
        this.courses.set(this.tenantKey(userId, op.entityId), {
          id: op.entityId,
          userId,
          ...normalized,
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
        for (const lec of this.lectures.values()) {
          if (lec.userId === userId && lec.courseId === op.entityId && lec.deletedAt === null) {
            lec.deletedAt = nowMs;
            lec.updatedAt = nowMs;
          }
        }
      } else if (op.opKind === 'upsert_lecture') {
        entityType = 'lecture';
        lectureId = op.entityId;
        const existing = this.lectures.get(this.tenantKey(userId, op.entityId));
        const normalized = normalizeLectureUpsertPayload(op.payload, nowMs, existing);
        const parentCourseKey = this.tenantKey(userId, normalized.courseId);
        const parentCourse = this.courses.get(parentCourseKey);
        if (!parentCourse) {
          this.seedCourse({ userId, id: normalized.courseId });
        } else if (parentCourse.deletedAt !== null) {
          parentCourse.deletedAt = null;
          parentCourse.updatedAt = nowMs;
        }
        this.lectures.set(this.tenantKey(userId, op.entityId), {
          id: op.entityId,
          userId,
          ...normalized,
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
        const prev = this.preferences.get(userId) ?? DEFAULT_STUDIO_PREFERENCES;
        this.preferences.set(userId, normalizePreferencesPayload(op.payload, prev));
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
      return makeSyncResult(op.clientOpId, 'APPLIED', null, null, seq);
    }

    const lecture = this.lectures.get(this.tenantKey(userId, op.lectureId));
    if (!lecture || lecture.deletedAt !== null) {
      return makeSyncResult(op.clientOpId, 'NOT_FOUND', 'LECTURE_NOT_FOUND');
    }

    const fieldError = validateOptionalBlockFields(op.payload);
    if (fieldError) {
      return makeSyncResult(op.clientOpId, 'INVALID', fieldError);
    }

    const updatedAt = resolveOpUpdatedAt(op.payload, nowMs);
    const blockKey = this.tenantKey(userId, op.entityId);
    const existing = this.blocks.get(blockKey) ?? null;
    let nextRevision = 1;
    let triggerRebalance = false;

    if (op.opKind === 'insert_block') {
      const prepared = prepareInsertBlock(userId, op, existing, updatedAt);
      if ('error' in prepared) return prepared.error;
      this.blocks.set(blockKey, prepared.block);
      nextRevision = prepared.block.revision;
      triggerRebalance = prepared.triggerRebalance;
    } else if (op.opKind === 'replace_block') {
      const repId =
        op.payload.replacement && typeof op.payload.replacement.id === 'string'
          ? op.payload.replacement.id
          : '';
      const repExists = repId ? this.blocks.has(this.tenantKey(userId, repId)) : false;
      const prepared = prepareReplaceBlock(userId, op, existing, repExists, updatedAt);
      if ('error' in prepared) return prepared.error;
      nextRevision = prepared.nextRevision;
      this.blocks.set(blockKey, {
        ...existing!,
        status: 'retracted',
        supersededBy: prepared.replacement.id,
        revision: nextRevision,
        updatedAt,
      });
      this.blocks.set(this.tenantKey(userId, prepared.replacement.id), prepared.replacement);
      triggerRebalance = prepared.triggerRebalance;
    } else {
      const casErr = validateExistingBlockMutation(op, existing);
      if (casErr || !existing) return casErr ?? makeSyncResult(op.clientOpId, 'NOT_FOUND', 'BLOCK_NOT_FOUND');
      if (op.opKind === 'delete_block') {
        nextRevision = existing.revision + 1;
        this.blocks.delete(blockKey);
      } else {
        const computed = computeUpdatedBlockState(op, existing, updatedAt);
        if ('error' in computed) return computed.error;
        nextRevision = computed.nextRevision;
        this.blocks.set(blockKey, computed.updated);
        triggerRebalance = computed.triggerRebalance;
      }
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
    return makeSyncResult(op.clientOpId, 'APPLIED', null, nextRevision, seq, triggerRebalance);
  }

  async pullOps(userId: string, afterSeq: number, limit: number): Promise<PullOpsResult> {
    const matching = this.ops.filter((op) => op.userId === userId && op.serverSeq > afterSeq);
    const hasMore = matching.length > limit;
    const page = matching.slice(0, limit);
    const latestSeq = page.length > 0 ? page[page.length - 1]!.serverSeq : afterSeq;
    return {
      ops: page,
      latestSeq,
      nextAfterSeq: latestSeq,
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

function isNearQuota(user: AdminUserRecord): boolean {
  const reqPct =
    user.quotas.monthlyRequestLimit > 0
      ? user.usage.monthlyRequestsUsed / user.quotas.monthlyRequestLimit
      : 0;
  const tokPct =
    user.quotas.monthlyTokenLimit > 0
      ? user.usage.monthlyTokensUsed / user.quotas.monthlyTokenLimit
      : 0;
  const storPct =
    user.quotas.r2StorageLimitBytes > 0
      ? user.usage.r2StorageUsedBytes / user.quotas.r2StorageLimitBytes
      : 0;
  return reqPct >= 0.8 || tokPct >= 0.8 || storPct >= 0.8;
}

function filterAndSortAdminUsers(
  all: readonly AdminUserRecord[],
  query: ListUsersQuery,
): ListUsersResult {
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
    if (search) {
      const hay = `${u.email} ${u.displayName} ${u.id}`.toLowerCase();
      if (!hay.includes(search)) return false;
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

function formatUtcDayBucket(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function formatUtcHourBucket(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 13)}:00Z`;
}

function computeP95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Math.round(sorted[idx] ?? 0);
}

function computeOverviewAnalytics(params: {
  range: AdminOverviewRange;
  nowMs: number;
  models: readonly AdminModelRecord[];
  users: readonly AdminUserRecord[];
  lectures: readonly AdminLectureRow[];
  audioObjects: readonly AudioObjectRecord[];
  usageEvents: readonly UsageEventRecord[];
  errorLogs: readonly ServerErrorLogRow[];
  providerStatus: ProviderStatusSummary[];
  orphanR2Count: number;
}): AdminOverviewResponse {
  const {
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
  } = params;

  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  const windowMs =
    range === '24h' ? 24 * hourMs : range === '7d' ? 7 * dayMs : range === '90d' ? 90 * dayMs : 30 * dayMs;
  const bucketStepMs = range === '24h' ? hourMs : dayMs;
  const bucketCount = range === '24h' ? 24 : range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const formatBucket = range === '24h' ? formatUtcHourBucket : formatUtcDayBucket;

  const windowStart = nowMs - windowMs;
  const prevWindowStart = windowStart - windowMs;

  const currentEvents = usageEvents.filter((e) => e.createdAt >= windowStart && e.createdAt <= nowMs);
  const prevEvents = usageEvents.filter((e) => e.createdAt >= prevWindowStart && e.createdAt < windowStart);

  const currentAiEvents = currentEvents.filter((e) => isAiUsageAction(e.action));
  const prevAiEvents = prevEvents.filter((e) => isAiUsageAction(e.action));

  const currentActiveUserSet = new Set<string>(currentEvents.map((e) => e.userId));
  for (const u of users) {
    if (u.lastActiveAt !== null && u.lastActiveAt >= windowStart) {
      currentActiveUserSet.add(u.id);
    }
  }
  const prevActiveUserSet = new Set<string>(prevEvents.map((e) => e.userId));

  const currentLectures = lectures.filter(
    (l) => l.deletedAt === null && l.startedAt >= windowStart && l.startedAt <= nowMs,
  );
  const prevLectures = lectures.filter(
    (l) => l.deletedAt === null && l.startedAt >= prevWindowStart && l.startedAt < windowStart,
  );

  const totalInputTokens = currentAiEvents.reduce((sum, e) => sum + e.inputTokens, 0);
  const totalOutputTokens = currentAiEvents.reduce((sum, e) => sum + e.outputTokens, 0);
  const totalThoughtTokens = currentAiEvents.reduce((sum, e) => sum + e.thoughtTokens, 0);
  const totalTokens = totalInputTokens + totalOutputTokens + totalThoughtTokens;
  const estimatedAiCostUsd =
    Math.round(currentAiEvents.reduce((sum, e) => sum + e.estimatedCostUsd, 0) * 10000) / 10000;
  const prevEstimatedCostUsd = prevAiEvents.reduce((sum, e) => sum + e.estimatedCostUsd, 0);

  const r2StorageBytes = audioObjects.reduce((sum, a) => sum + a.sizeBytes, 0);

  const currentErrors = errorLogs.filter((e) => e.createdAt >= windowStart && e.createdAt <= nowMs);
  const rateLimitedCount = currentErrors.filter(
    (e) => e.statusCode === 429 || e.errorCode === 'RATE_LIMITED' || e.errorCode === 'QUOTA_EXCEEDED',
  ).length;
  const totalRequestsDenom = Math.max(1, currentEvents.length + currentErrors.length);
  const errorRatePct = Math.round((currentErrors.length / totalRequestsDenom) * 1000) / 10;
  const p95ResponseMs = computeP95(currentEvents.map((e) => e.latencyMs));

  const buckets: string[] = [];
  const alignedEnd = Math.floor(nowMs / bucketStepMs) * bucketStepMs;
  for (let i = bucketCount - 1; i >= 0; i -= 1) {
    buckets.push(formatBucket(alignedEnd - i * bucketStepMs));
  }

  const dailyMap = new Map<
    string,
    {
      users: Set<string>;
      lecturesRecorded: number;
      aiRequests: number;
      syncOps: number;
      audioMinutes: number;
      hostedRequests: number;
      byokSessions: number;
      addedBytes: number;
      addedObjects: number;
      rateLimited429: number;
      auth401: number;
      server5xx: number;
      client4xx: number;
    }
  >();

  for (const b of buckets) {
    dailyMap.set(b, {
      users: new Set(),
      lecturesRecorded: 0,
      aiRequests: 0,
      syncOps: 0,
      audioMinutes: 0,
      hostedRequests: 0,
      byokSessions: 0,
      addedBytes: 0,
      addedObjects: 0,
      rateLimited429: 0,
      auth401: 0,
      server5xx: 0,
      client4xx: 0,
    });
  }

  for (const ev of currentEvents) {
    const entry = dailyMap.get(formatBucket(ev.createdAt));
    if (!entry) continue;
    entry.users.add(ev.userId);
    if (isAiUsageAction(ev.action)) {
      entry.aiRequests += 1;
      if (ev.clientMode === 'byok') entry.byokSessions += 1;
      else entry.hostedRequests += 1;
    } else if (ev.action === 'sync') {
      entry.syncOps += 1;
    } else if (ev.action === 'byok_session') {
      entry.byokSessions += 1;
    }
  }

  for (const lec of currentLectures) {
    const entry = dailyMap.get(formatBucket(lec.startedAt));
    if (!entry) continue;
    entry.users.add(lec.userId);
    entry.lecturesRecorded += 1;
    entry.audioMinutes += Math.round((lec.durationMs / 60_000) * 10) / 10;
  }

  let baselineBytes = 0;
  let baselineObjects = 0;
  for (const obj of audioObjects) {
    if (obj.createdAt < windowStart) {
      baselineBytes += obj.sizeBytes;
      baselineObjects += 1;
    } else {
      const entry = dailyMap.get(formatBucket(obj.createdAt));
      if (entry) {
        entry.addedBytes += obj.sizeBytes;
        entry.addedObjects += 1;
      }
    }
  }

  const errorCodeCounts = new Map<string, number>();
  for (const err of currentErrors) {
    errorCodeCounts.set(err.errorCode, (errorCodeCounts.get(err.errorCode) ?? 0) + 1);
    const entry = dailyMap.get(formatBucket(err.createdAt));
    if (!entry) continue;
    if (err.statusCode === 429) entry.rateLimited429 += 1;
    else if (err.statusCode === 401) entry.auth401 += 1;
    else if (err.statusCode >= 500) entry.server5xx += 1;
    else entry.client4xx += 1;
  }

  const dailyUsage: AdminOverviewResponse['series']['dailyUsage'] = [];
  const storageGrowth: AdminOverviewResponse['series']['storageGrowth'] = [];
  const errorTimeline: AdminOverviewResponse['series']['errorBreakdown']['timeline'] = [];
  const modeTrend: AdminOverviewResponse['series']['modeShare']['trend'] = [];

  let runningBytes = baselineBytes;
  let runningObjects = baselineObjects;

  for (const bucket of buckets) {
    const entry = dailyMap.get(bucket)!;
    dailyUsage.push({
      bucket,
      activeUsers: entry.users.size,
      lecturesRecorded: entry.lecturesRecorded,
      aiRequests: entry.aiRequests,
      syncOps: entry.syncOps,
      audioMinutes: Math.round(entry.audioMinutes * 10) / 10,
    });
    runningBytes += entry.addedBytes;
    runningObjects += entry.addedObjects;
    storageGrowth.push({
      bucket,
      addedBytes: entry.addedBytes,
      cumulativeBytes: runningBytes,
      objectCount: runningObjects,
    });
    errorTimeline.push({
      bucket,
      rateLimited429: entry.rateLimited429,
      auth401: entry.auth401,
      server5xx: entry.server5xx,
      client4xx: entry.client4xx,
    });
    modeTrend.push({
      bucket,
      hostedRequests: entry.hostedRequests,
      byokSessions: entry.byokSessions,
    });
  }

  const modelMeta = new Map(models.map((m) => [m.id, m]));
  const byModelMap = initEnabledModelUsageMap(models);

  for (const ev of currentAiEvents) {
    const existing = byModelMap.get(ev.modelId) ?? {
      modelId: ev.modelId,
      displayName: modelMeta.get(ev.modelId)?.displayName ?? ev.modelId,
      provider: ev.provider,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    existing.requests += 1;
    existing.inputTokens += ev.inputTokens;
    existing.outputTokens += ev.outputTokens;
    existing.totalTokens += ev.inputTokens + ev.outputTokens + ev.thoughtTokens;
    existing.estimatedCostUsd =
      Math.round((existing.estimatedCostUsd + ev.estimatedCostUsd) * 10000) / 10000;
    byModelMap.set(ev.modelId, existing);
  }

  const usageByModel = sortUsageByModel(byModelMap);

  let hostedUsers = 0;
  let byokUsers = 0;
  let hybridUsers = 0;
  for (const u of users) {
    if (u.accessMode === 'hosted') hostedUsers += 1;
    else if (u.accessMode === 'byok') byokUsers += 1;
    else hybridUsers += 1;
  }
  const hostedRequests = currentEvents.filter(
    (e) => e.clientMode === 'hosted' && isAiUsageAction(e.action),
  ).length;
  const byokReportedSessions = currentEvents.filter(
    (e) => e.clientMode === 'byok' || e.action === 'byok_session',
  ).length;

  const { defaultFastModelId, defaultDeepModelId } = resolveDefaultModelIds(models);
  const enabledModelCount = models.filter((m) => m.enabled).length;

  const recentAlerts = buildOverviewAlerts({
    orphanR2Count,
    nearQuotaCount: users.filter((u) => isNearQuota(u)).length,
    needsRebalanceCount: lectures.filter((l) => l.deletedAt === null && l.needsRebalance).length,
    providerStatus,
  });

  return {
    range,
    generatedAt: nowMs,
    kpis: {
      activeUsers: currentActiveUserSet.size,
      totalUsers: users.length,
      activeUsersDeltaPct: computeDeltaPct(currentActiveUserSet.size, prevActiveUserSet.size),
      lecturesRecorded: currentLectures.length,
      lecturesDeltaPct: computeDeltaPct(currentLectures.length, prevLectures.length),
      aiRequests: currentAiEvents.length,
      aiRequestsDeltaPct: computeDeltaPct(currentAiEvents.length, prevAiEvents.length),
      estimatedAiCostUsd,
      estimatedCostDeltaPct: computeDeltaPct(estimatedAiCostUsd, prevEstimatedCostUsd),
      totalTokens,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      r2StorageBytes,
      audioObjectCount: audioObjects.length,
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
        byCode: [...errorCodeCounts.entries()]
          .map(([code, count]) => ({ code, count }))
          .sort((a, b) => b.count - a.count),
      },
      modeShare: {
        hostedUsers,
        byokUsers,
        hybridUsers,
        hostedRequests,
        byokReportedSessions,
        trend: modeTrend,
      },
    },
    recentAlerts,
  };
}

interface StoredOAuthExchangeCode {
  codeHash: string;
  userId: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

/**
 * In-Memory ControlPlaneStore for unit tests (never bundled into production Worker).
 */
export class InMemoryAdminStore implements ControlPlaneStore {
  private readonly models = new Map<string, AdminModelRecord>();
  private readonly users = new Map<string, StoredUserRecord>();
  private readonly audioObjects = new Map<string, AudioObjectRecord>();
  private readonly usageEvents: UsageEventRecord[] = [];
  private readonly auditLogs: AdminAuditLogRow[] = [];
  private readonly errorLogs: ServerErrorLogRow[] = [];
  private readonly rateBuckets = new Map<
    string,
    { windowStartMs: number; count: number; updatedAt: number; expiresAt: number }
  >();
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  private readonly providerKeys = new Map<string, StoredProviderKeyRecord>();
  private readonly oauthIdentities = new Map<string, OAuthIdentityRecord>();
  private readonly oauthExchangeCodes = new Map<string, StoredOAuthExchangeCode>();
  private readonly synthesisCache = new Map<string, SynthesisCacheEntry>();
  private systemConfig: SystemConfigRecord;
  private nextUsageId = 1;
  private nextAuditId = 1;
  private nextErrorId = 1;
  private readonly syncBackend?: InMemorySyncStorageBackend;
  private readonly clock: () => number;

  constructor(options: {
    syncBackend?: InMemorySyncStorageBackend;
    env?: Partial<WorkerEnv>;
    clock?: () => number;
  } = {}) {
    this.syncBackend = options.syncBackend;
    this.clock = options.clock ?? (() => Date.now());
    const now = this.clock();
    for (const model of resolveSeedModelsFromEnv(options.env, now)) {
      this.models.set(model.id, { ...model, roles: [...model.roles] });
    }
    this.systemConfig = createDefaultSystemConfig(now);
    const envOrigins = [
      ...new Set(
        parseCsvAllowlist(options.env?.ALLOWED_ORIGINS, [])
          .map((o) => validateCorsOriginEntry(o))
          .filter((o): o is string => Boolean(o)),
      ),
    ];
    if (envOrigins.length > 0) {
      this.systemConfig.corsAllowedOrigins = envOrigins;
    }
    const envHosts = [
      ...new Set(
        parseCsvAllowlist(options.env?.ALLOWED_UPSTREAM_HOSTS, [])
          .map((h) => h.trim().toLowerCase())
          .filter((h) => h.length > 0 && !isPrivateOrBlockedHost(h)),
      ),
    ];
    if (envHosts.length > 0) {
      this.systemConfig.allowedUpstreamHosts = envHosts;
    }
  }

  private enrichModelStats(model: AdminModelRecord): AdminModelRecord {
    const cutoff = this.clock() - 30 * 86_400_000;
    let requests30d = 0;
    let tokens30d = 0;
    let estimatedCost30dUsd = 0;
    for (const ev of this.usageEvents) {
      if (ev.modelId === model.id && ev.createdAt >= cutoff) {
        requests30d += 1;
        tokens30d += ev.inputTokens + ev.outputTokens + ev.thoughtTokens;
        estimatedCost30dUsd += ev.estimatedCostUsd;
      }
    }
    return {
      ...model,
      roles: [...model.roles],
      requests30d,
      tokens30d,
      estimatedCost30dUsd: Math.round(estimatedCost30dUsd * 10000) / 10000,
    };
  }

  async listModels(options?: { includeUsageStats?: boolean }): Promise<AdminModelRecord[]> {
    const includeStats = options?.includeUsageStats !== false;
    return sortModelsByPriority(
      [...this.models.values()].map((m) =>
        includeStats
          ? this.enrichModelStats(m)
          : { ...m, roles: [...m.roles], requests30d: 0, tokens30d: 0, estimatedCost30dUsd: 0 },
      ),
    );
  }

  async getModel(id: string): Promise<AdminModelRecord | null> {
    const found = this.models.get(id);
    return found ? this.enrichModelStats(found) : null;
  }

  async createModel(input: CreateModelInput): Promise<AdminModelRecord> {
    if (this.models.has(input.id)) {
      throw new CloudApiError(409, 'MODEL_DUPLICATE');
    }
    const now = this.clock();
    if (input.setAsDefaultFast) {
      for (const m of this.models.values()) m.isDefaultFast = false;
    }
    if (input.setAsDefaultDeep) {
      for (const m of this.models.values()) m.isDefaultDeep = false;
    }
    const record: AdminModelRecord = {
      id: input.id,
      displayName: input.displayName,
      provider: input.provider,
      tier: input.tier,
      roles: [...input.roles],
      enabled: input.enabled,
      supportsAudio: input.supportsAudio,
      supportsNativeOgg: input.supportsNativeOgg,
      supportsStreaming: input.supportsStreaming,
      priority: input.priority,
      maxContextTokens: input.maxContextTokens,
      inputCostPer1mUsd: input.inputCostPer1mUsd,
      outputCostPer1mUsd: input.outputCostPer1mUsd,
      description: input.description,
      isDefaultFast: input.setAsDefaultFast,
      isDefaultDeep: input.setAsDefaultDeep,
      requests30d: 0,
      tokens30d: 0,
      estimatedCost30dUsd: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.models.set(record.id, record);
    return this.enrichModelStats(record);
  }

  async updateModel(id: string, patch: PatchModelInput): Promise<AdminModelRecord> {
    const existing = this.models.get(id);
    if (!existing) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    if (patch.enabled === false) {
      if (existing.isDefaultFast || existing.isDefaultDeep) {
        throw new CloudApiError(409, 'MODEL_IN_USE');
      }
      const otherEnabled = [...this.models.values()].filter((m) => m.id !== id && m.enabled).length;
      if (otherEnabled === 0) {
        throw new CloudApiError(409, 'MODEL_IN_USE');
      }
    }
    const updated: AdminModelRecord = {
      ...existing,
      ...patch,
      roles: patch.roles ? [...patch.roles] : [...existing.roles],
      updatedAt: this.clock(),
    };
    this.models.set(id, updated);
    return this.enrichModelStats(updated);
  }

  async setDefaultModel(
    id: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }> {
    const target = this.models.get(id);
    if (!target) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    const now = this.clock();
    target.enabled = true;
    target.updatedAt = now;
    if (slot === 'fast' || slot === 'both') {
      for (const m of this.models.values()) {
        m.isDefaultFast = m.id === id;
      }
    }
    if (slot === 'deep' || slot === 'both') {
      for (const m of this.models.values()) {
        m.isDefaultDeep = m.id === id;
      }
    }
    const defaults = resolveDefaultModelIds([...this.models.values()]);
    return {
      ...defaults,
      model: this.enrichModelStats(target),
    };
  }

  async deleteModel(id: string): Promise<void> {
    const existing = this.models.get(id);
    if (!existing) {
      throw new CloudApiError(404, 'MODEL_NOT_FOUND');
    }
    if (existing.isDefaultFast || existing.isDefaultDeep) {
      throw new CloudApiError(409, 'MODEL_IN_USE');
    }
    const otherEnabled = [...this.models.values()].filter((m) => m.id !== id && m.enabled).length;
    if (existing.enabled && otherEnabled === 0) {
      throw new CloudApiError(409, 'MODEL_IN_USE');
    }
    this.models.delete(id);
  }

  private toAdminUser(stored: StoredUserRecord): AdminUserRecord {
    const courses = this.syncBackend?.listAllCourses(false).filter((c) => c.userId === stored.id) ?? [];
    const lectures = this.syncBackend?.listAllLectures(false).filter((l) => l.userId === stored.id) ?? [];
    let storageBytes = 0;
    for (const obj of this.audioObjects.values()) {
      if (obj.userId === stored.id) storageBytes += obj.sizeBytes;
    }
    const cutoff = this.clock() - 30 * 86_400_000;
    let cost30d = 0;
    for (const ev of this.usageEvents) {
      if (ev.userId === stored.id && ev.createdAt >= cutoff) {
        cost30d += ev.estimatedCostUsd;
      }
    }
    return {
      id: stored.id,
      email: stored.email,
      displayName: stored.displayName,
      role: stored.role,
      status: stored.status,
      suspendedReason: stored.suspendedReason,
      accessMode: stored.accessMode,
      quotas: {
        monthlyRequestLimit: stored.monthlyRequestLimit,
        monthlyTokenLimit: stored.monthlyTokenLimit,
        r2StorageLimitBytes: stored.r2StorageLimitBytes,
      },
      usage: {
        monthlyRequestsUsed: stored.monthlyRequestsUsed,
        monthlyTokensUsed: stored.monthlyTokensUsed,
        monthlyCachedTokensUsed: stored.monthlyCachedTokensUsed,
        r2StorageUsedBytes: storageBytes,
        courseCount: courses.length,
        lectureCount: lectures.length,
        estimatedCost30dUsd: Math.round(cost30d * 10000) / 10000,
      },
      quotaResetAt: stored.quotaResetAt,
      lastActiveAt: stored.lastActiveAt,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  async listAllAdminUsers(): Promise<AdminUserRecord[]> {
    return [...this.users.values()].map((u) => this.toAdminUser(u));
  }

  async listUsers(query: ListUsersQuery): Promise<ListUsersResult> {
    const all = [...this.users.values()].map((u) => this.toAdminUser(u));
    return filterAndSortAdminUsers(all, query);
  }

  async getStoredUserById(id: string): Promise<StoredUserRecord | null> {
    const found = this.users.get(id.toLowerCase());
    return found ? { ...found } : null;
  }

  async getStoredUserByEmail(email: string): Promise<StoredUserRecord | null> {
    const norm = normalizeEmail(email);
    for (const u of this.users.values()) {
      if (u.email === norm) {
        return { ...u };
      }
    }
    return null;
  }

  async getAdminUserById(id: string): Promise<AdminUserRecord | null> {
    const found = this.users.get(id.toLowerCase());
    return found ? this.toAdminUser(found) : null;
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
    const buckets: string[] = [];
    const alignedEnd = Math.floor(now / dayMs) * dayMs;
    for (let i = 29; i >= 0; i -= 1) {
      buckets.push(formatUtcDayBucket(alignedEnd - i * dayMs));
    }
    const dailyMap = new Map(
      buckets.map((bucket) => [bucket, { bucket, requests: 0, tokens: 0, costUsd: 0 }]),
    );
    const cutoff = now - 30 * dayMs;
    for (const ev of this.usageEvents) {
      if (ev.userId !== user.id || ev.createdAt < cutoff) continue;
      const row = dailyMap.get(formatUtcDayBucket(ev.createdAt));
      if (!row) continue;
      row.requests += 1;
      row.tokens += ev.inputTokens + ev.outputTokens + ev.thoughtTokens;
      row.costUsd = Math.round((row.costUsd + ev.estimatedCostUsd) * 10000) / 10000;
    }

    const lecturesRes = await this.listLectures({ userId: user.id, page: 1, pageSize: 10 });
    return {
      user,
      dailyUsage30d: [...dailyMap.values()],
      recentLectures: lecturesRes.items,
    };
  }

  async createUser(input: CreateUserInput): Promise<StoredUserRecord> {
    const email = normalizeEmail(input.email);
    const dup = await this.getStoredUserByEmail(email);
    if (dup) {
      throw new CloudApiError(409, 'USER_DUPLICATE');
    }
    const now = this.clock();
    const id = (input.id ?? crypto.randomUUID()).toLowerCase();
    const quotas = this.systemConfig.defaultUserQuotas;
    const record: StoredUserRecord = {
      id,
      email,
      displayName: input.displayName?.trim() || email.split('@')[0] || 'User',
      passwordHash: input.passwordHash ?? null,
      role: input.role ?? 'user',
      status: input.status ?? 'active',
      suspendedReason: null,
      accessMode: input.accessMode ?? 'hosted',
      monthlyRequestLimit: input.quotas?.monthlyRequestLimit ?? quotas.monthlyRequestLimit,
      monthlyTokenLimit: input.quotas?.monthlyTokenLimit ?? quotas.monthlyTokenLimit,
      r2StorageLimitBytes: input.quotas?.r2StorageLimitBytes ?? quotas.r2StorageLimitBytes,
      monthlyRequestsUsed: 0,
      monthlyTokensUsed: 0,
      monthlyCachedTokensUsed: 0,
      quotaResetAt: now,
      lastActiveAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(id, record);
    return { ...record };
  }

  async ensureExternalUser(input: {
    id: string;
    email?: string;
    role?: UserRole;
  }): Promise<StoredUserRecord> {
    const uid = input.id.toLowerCase();
    const existing = this.users.get(uid);
    if (existing) {
      return { ...existing };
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
    const existing = this.users.get(id.toLowerCase());
    if (!existing) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    if (patch.displayName !== undefined) existing.displayName = patch.displayName.trim();
    if (patch.role !== undefined) existing.role = patch.role;
    if (patch.status !== undefined) {
      existing.status = patch.status;
      if (patch.status === 'active') {
        existing.suspendedReason = null;
      }
    }
    if (patch.suspendedReason !== undefined) {
      existing.suspendedReason = patch.suspendedReason;
    }
    if (patch.accessMode !== undefined) existing.accessMode = patch.accessMode;
    if (patch.quotas) {
      if (patch.quotas.monthlyRequestLimit !== undefined) {
        existing.monthlyRequestLimit = patch.quotas.monthlyRequestLimit;
      }
      if (patch.quotas.monthlyTokenLimit !== undefined) {
        existing.monthlyTokenLimit = patch.quotas.monthlyTokenLimit;
      }
      if (patch.quotas.r2StorageLimitBytes !== undefined) {
        existing.r2StorageLimitBytes = patch.quotas.r2StorageLimitBytes;
      }
    }
    existing.updatedAt = this.clock();
    return this.toAdminUser(existing);
  }

  async resetUserQuota(
    id: string,
    scope: 'requests' | 'tokens' | 'all',
  ): Promise<{ user: AdminUserRecord; resetAt: number }> {
    const existing = this.users.get(id.toLowerCase());
    if (!existing) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    const now = this.clock();
    if (scope === 'requests' || scope === 'all') {
      existing.monthlyRequestsUsed = 0;
    }
    if (scope === 'tokens' || scope === 'all') {
      existing.monthlyTokensUsed = 0;
      existing.monthlyCachedTokensUsed = 0;
    }
    existing.quotaResetAt = now;
    existing.updatedAt = now;
    return { user: this.toAdminUser(existing), resetAt: now };
  }

  async deleteUser(id: string): Promise<{ deletedLectureIds: string[]; audioKeys: string[] }> {
    const uid = id.toLowerCase();
    if (!this.users.has(uid)) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    this.users.delete(uid);
    for (const [jti, tok] of this.refreshTokens.entries()) {
      if (tok.userId === uid) this.refreshTokens.delete(jti);
    }
    for (const [k, oid] of this.oauthIdentities.entries()) {
      if (oid.userId === uid) this.oauthIdentities.delete(k);
    }
    for (const [k, code] of this.oauthExchangeCodes.entries()) {
      if (code.userId === uid) this.oauthExchangeCodes.delete(k);
    }
    for (const [k, entry] of this.synthesisCache.entries()) {
      if (entry.userId === uid) this.synthesisCache.delete(k);
    }
    const deletedLectureIds = this.syncBackend?.deleteUserData(uid).deletedLectureIds ?? [];
    const audioKeys: string[] = [];
    for (const [k, obj] of this.audioObjects.entries()) {
      if (obj.userId === uid) {
        audioKeys.push(obj.r2Key);
        this.audioObjects.delete(k);
      }
    }
    return { deletedLectureIds, audioKeys };
  }

  async countActiveAdmins(): Promise<number> {
    let count = 0;
    for (const u of this.users.values()) {
      if (u.role === 'admin' && u.status === 'active') count += 1;
    }
    return count;
  }

  async rolloverUserQuotaIfDue(userId: string, nowMs: number): Promise<StoredUserRecord | null> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) return null;
    if (needsMonthlyQuotaRollover(existing, nowMs)) {
      existing.monthlyRequestsUsed = 0;
      existing.monthlyTokensUsed = 0;
      existing.monthlyCachedTokensUsed = 0;
      existing.quotaResetAt = nowMs;
      existing.updatedAt = nowMs;
    }
    return { ...existing };
  }

  async reserveSynthesisRequest(
    userId: string,
    nowMs: number,
    options?: { skipRollover?: boolean },
  ): Promise<void> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) {
      throw new CloudApiError(401, 'AUTH_REQUIRED');
    }
    if (existing.status === 'suspended') {
      throw new CloudApiError(403, 'USER_SUSPENDED');
    }
    if (existing.accessMode === 'byok') {
      throw new CloudApiError(
        403,
        'FORBIDDEN',
        'Hosted note processing is disabled for your account.',
      );
    }
    if (!options?.skipRollover && needsMonthlyQuotaRollover(existing, nowMs)) {
      existing.monthlyRequestsUsed = 0;
      existing.monthlyTokensUsed = 0;
      existing.monthlyCachedTokensUsed = 0;
      existing.quotaResetAt = nowMs;
    }
    if (
      (existing.monthlyRequestLimit >= 0 &&
        existing.monthlyRequestsUsed >= existing.monthlyRequestLimit) ||
      (existing.monthlyTokenLimit >= 0 && existing.monthlyTokensUsed >= existing.monthlyTokenLimit)
    ) {
      throw new CloudApiError(429, 'QUOTA_EXCEEDED');
    }
    existing.monthlyRequestsUsed += 1;
    existing.lastActiveAt = nowMs;
    existing.updatedAt = nowMs;
  }

  async refundSynthesisRequest(userId: string, nowMs: number): Promise<void> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) return;
    existing.monthlyRequestsUsed = Math.max(0, existing.monthlyRequestsUsed - 1);
    existing.updatedAt = nowMs;
  }

  async recordUserUsage(
    userId: string,
    delta: { requests: number; tokens: number; cachedTokens?: number; nowMs: number },
  ): Promise<void> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) return;
    existing.monthlyRequestsUsed += Math.max(0, Math.floor(delta.requests));
    existing.monthlyTokensUsed += Math.max(0, Math.floor(delta.tokens));
    existing.monthlyCachedTokensUsed += Math.max(0, Math.floor(delta.cachedTokens ?? 0));
    existing.lastActiveAt = delta.nowMs;
    existing.updatedAt = delta.nowMs;
  }

  async storeRefreshToken(record: RefreshTokenRecord): Promise<void> {
    this.refreshTokens.set(record.jti, {
      ...record,
      userId: record.userId.toLowerCase(),
      revokedAt: record.revokedAt ?? null,
      replacedByJti: record.replacedByJti ?? null,
    });
  }

  async consumeAndRotateRefreshToken(
    params: RotateRefreshTokenParams,
  ): Promise<RotateRefreshTokenResult> {
    const uid = params.userId.toLowerCase();
    const current = this.refreshTokens.get(params.jti);
    if (!current || current.userId !== uid || !constantTimeEqual(current.tokenHash, params.tokenHash)) {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (current.revokedAt !== null && current.revokedAt !== undefined) {
      if (current.replacedByJti) {
        for (const tok of this.refreshTokens.values()) {
          if (tok.familyId === current.familyId && (tok.revokedAt === null || tok.revokedAt === undefined)) {
            tok.revokedAt = params.nowMs;
          }
        }
        return { ok: false, reason: 'REUSED' };
      }
      return { ok: false, reason: 'REVOKED' };
    }
    if (current.expiresAt <= params.nowMs) {
      current.revokedAt = params.nowMs;
      return { ok: false, reason: 'EXPIRED' };
    }
    current.revokedAt = params.nowMs;
    current.replacedByJti = params.nextJti;
    this.refreshTokens.set(params.nextJti, {
      jti: params.nextJti,
      userId: uid,
      familyId: current.familyId,
      tokenHash: params.nextTokenHash,
      expiresAt: params.nextExpiresAt,
      revokedAt: null,
      replacedByJti: null,
      createdAt: params.nowMs,
    });
    return { ok: true, familyId: current.familyId };
  }

  async inspectRefreshTokenForLogout(params: {
    jti: string;
    userId: string;
    tokenHash: string;
    nowMs: number;
  }): Promise<RefreshTokenLogoutLookup> {
    const uid = params.userId.toLowerCase();
    const found = this.refreshTokens.get(params.jti);
    if (!found || found.userId !== uid || !constantTimeEqual(found.tokenHash, params.tokenHash)) {
      return { status: 'NOT_FOUND' };
    }
    if (found.revokedAt !== null && found.revokedAt !== undefined) {
      return { status: 'REVOKED', familyId: found.familyId };
    }
    if (found.expiresAt <= params.nowMs) {
      return { status: 'EXPIRED', familyId: found.familyId };
    }
    return { status: 'ACTIVE', familyId: found.familyId };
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
      const found = this.refreshTokens.get(params.jti);
      if (found && found.userId === uid) {
        targetFamily = found.familyId;
      }
    }
    let count = 0;
    for (const tok of this.refreshTokens.values()) {
      if (tok.userId !== uid) continue;
      if (targetFamily && tok.familyId !== targetFamily) continue;
      if (!targetFamily && params.jti && tok.jti !== params.jti) continue;
      if (tok.revokedAt === null || tok.revokedAt === undefined) {
        tok.revokedAt = params.nowMs;
        count += 1;
      }
    }
    return count;
  }

  async revokeAllUserRefreshTokens(userId: string, nowMs: number): Promise<number> {
    const uid = userId.toLowerCase();
    let count = 0;
    for (const tok of this.refreshTokens.values()) {
      if (tok.userId === uid && (tok.revokedAt === null || tok.revokedAt === undefined)) {
        tok.revokedAt = nowMs;
        count += 1;
      }
    }
    return count;
  }

  async listCourses(
    query: ListCoursesQuery,
  ): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    const courses = this.syncBackend?.listAllCourses(Boolean(query.includeDeleted)) ?? [];
    const lectures = this.syncBackend?.listAllLectures(true) ?? [];
    const blocks = this.syncBackend?.listAllBlocks() ?? [];
    const search = query.search?.trim().toLowerCase() ?? '';

    const rows: AdminCourseRow[] = [];
    for (const c of courses) {
      if (query.userId && c.userId !== query.userId.toLowerCase()) continue;
      const ownerEmail = this.users.get(c.userId)?.email ?? `${c.userId}@keyleaf.local`;
      if (search && !`${c.title} ${c.id} ${ownerEmail}`.toLowerCase().includes(search)) {
        continue;
      }
      const courseLectures = lectures.filter(
        (l) => l.userId === c.userId && l.courseId === c.id && l.deletedAt === null,
      );
      const lectureIds = new Set(courseLectures.map((l) => l.id));
      const blockCount = blocks.filter(
        (b) => b.userId === c.userId && lectureIds.has(b.lectureId),
      ).length;
      let audioBytes = 0;
      for (const obj of this.audioObjects.values()) {
        if (obj.userId === c.userId && lectureIds.has(obj.lectureId)) {
          audioBytes += obj.sizeBytes;
        }
      }
      rows.push({
        id: c.id,
        userId: c.userId,
        ownerEmail,
        title: c.title,
        colorHex: c.colorHex,
        lectureCount: courseLectures.length,
        blockCount,
        audioBytes,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        deletedAt: c.deletedAt,
      });
    }

    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return paginateArray(rows, query.page, query.pageSize);
  }

  async deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{ deletedLectures: number; audioKeys: string[] }> {
    if (!this.syncBackend) {
      throw new CloudApiError(404, 'NOT_FOUND');
    }
    const { deletedLectureIds } = this.syncBackend.deleteCourseHard(userId, courseId);
    const uid = userId.toLowerCase();
    const audioKeys: string[] = [];
    for (const lecId of deletedLectureIds) {
      const key = `${uid}:${lecId}`;
      const obj = this.audioObjects.get(key);
      if (obj) {
        audioKeys.push(obj.r2Key);
        this.audioObjects.delete(key);
      }
    }
    return { deletedLectures: deletedLectureIds.length, audioKeys };
  }

  private buildLectureRows(query: Partial<ListLecturesQuery> = {}): AdminLectureRow[] {
    const lectures = this.syncBackend?.listAllLectures(false) ?? [];
    const courses = this.syncBackend?.listAllCourses(true) ?? [];
    const blocks = this.syncBackend?.listAllBlocks() ?? [];
    const courseTitleMap = new Map(courses.map((c) => [`${c.userId}:${c.id}`, c.title]));
    const search = query.search?.trim().toLowerCase() ?? '';

    const rows: AdminLectureRow[] = [];
    for (const l of lectures) {
      if (query.userId && l.userId !== query.userId.toLowerCase()) continue;
      if (query.courseId && l.courseId !== query.courseId) continue;
      const status = l.status ?? 'RECORDING';
      if (query.status && status !== query.status) continue;
      const audioObj = this.audioObjects.get(`${l.userId}:${l.id}`) ?? null;
      if (query.hasAudio === true && !audioObj) continue;
      if (query.hasAudio === false && audioObj) continue;

      const lecBlocks = blocks.filter((b) => b.userId === l.userId && b.lectureId === l.id);
      const lockedBlockCount = lecBlocks.filter((b) => b.status === 'user_locked').length;
      const maxSortKeyLength = lecBlocks.reduce((m, b) => Math.max(m, b.sortKey.length), 0);
      const needsRebalance = maxSortKeyLength > SERVER_REBALANCE_THRESHOLD;
      if (query.needsRebalance === true && !needsRebalance) continue;
      if (query.needsRebalance === false && needsRebalance) continue;

      const ownerEmail = this.users.get(l.userId)?.email ?? `${l.userId}@keyleaf.local`;
      const courseTitle = courseTitleMap.get(`${l.userId}:${l.courseId}`) ?? l.courseId;
      if (search && !`${l.title} ${l.id} ${courseTitle} ${ownerEmail}`.toLowerCase().includes(search)) {
        continue;
      }

      rows.push({
        id: l.id,
        userId: l.userId,
        ownerEmail,
        courseId: l.courseId,
        courseTitle,
        title: l.title,
        status,
        durationMs: l.durationMs ?? 0,
        blockCount: lecBlocks.length,
        lockedBlockCount,
        rebalanceEpoch: l.rebalanceEpoch,
        maxSortKeyLength,
        needsRebalance,
        audioObject: audioObj ? { ...audioObj } : null,
        startedAt: l.startedAt ?? l.updatedAt ?? 0,
        endedAt: l.endedAt ?? null,
        updatedAt: l.updatedAt ?? 0,
        deletedAt: l.deletedAt,
      });
    }

    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return rows;
  }

  async listAllAdminLectures(): Promise<AdminLectureRow[]> {
    return this.buildLectureRows();
  }

  async listLectures(
    query: ListLecturesQuery,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    const rows = this.buildLectureRows(query);
    return paginateArray(rows, query.page, query.pageSize);
  }

  async deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ audioKey: string | null }> {
    const uid = userId.toLowerCase();
    const audioKeyRec = this.audioObjects.get(`${uid}:${lectureId}`) ?? null;
    if (audioKeyRec) {
      this.audioObjects.delete(`${uid}:${lectureId}`);
    }
    if (!audioOnly) {
      const existed = this.syncBackend?.deleteLectureHard(uid, lectureId) ?? false;
      if (!existed && !audioKeyRec) {
        throw new CloudApiError(404, 'NOT_FOUND');
      }
    } else if (!audioKeyRec) {
      throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
    }
    return { audioKey: audioKeyRec?.r2Key ?? null };
  }

  async upsertAudioObject(record: AudioObjectRecord): Promise<void> {
    this.audioObjects.set(`${record.userId.toLowerCase()}:${record.lectureId}`, { ...record });
  }

  async getAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null> {
    const found = this.audioObjects.get(`${userId.toLowerCase()}:${lectureId}`);
    return found ? { ...found } : null;
  }

  async deleteAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null> {
    const key = `${userId.toLowerCase()}:${lectureId}`;
    const existing = this.audioObjects.get(key) ?? null;
    if (existing) this.audioObjects.delete(key);
    return existing;
  }

  async deleteAudioObjectByKey(r2Key: string): Promise<AudioObjectRecord | null> {
    for (const [k, obj] of this.audioObjects.entries()) {
      if (obj.r2Key === r2Key) {
        this.audioObjects.delete(k);
        return obj;
      }
    }
    return null;
  }

  async listAudioObjects(): Promise<AudioObjectRecord[]> {
    return [...this.audioObjects.values()].map((o) => ({ ...o }));
  }

  async getUserAudioStorageBytes(userId: string): Promise<number> {
    const uid = userId.toLowerCase();
    let total = 0;
    for (const obj of this.audioObjects.values()) {
      if (obj.userId === uid) total += obj.sizeBytes;
    }
    return total;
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
    const rec: UsageEventRecord = {
      id: this.nextUsageId++,
      userId: event.userId.toLowerCase(),
      lectureId: event.lectureId ?? null,
      action: event.action,
      provider: event.provider,
      modelId: event.modelId,
      clientMode: event.clientMode ?? 'hosted',
      statusCode: event.statusCode,
      latencyMs: Math.max(0, Math.floor(event.latencyMs)),
      inputTokens,
      outputTokens,
      cachedInputTokens,
      thoughtTokens,
      tokensSaved,
      estimatedCostUsd: netCost,
      grossCostUsd: grossCost,
      costSavedUsd: costSaved,
      cacheStatus,
      cacheKey: event.cacheKey ?? null,
      audioBytes: Math.max(0, Math.floor(event.audioBytes ?? 0)),
      errorCode: event.errorCode ?? null,
      createdAt: now,
    };
    this.usageEvents.push(rec);
  }

  private static isAiAction(action: UsageEventRecord['action']): action is AdminUsageActionKey {
    return isAiUsageAction(action);
  }

  private aggregateAiEvents(events: readonly UsageEventRecord[]) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let thoughtTokens = 0;
    let tokensSaved = 0;
    let promptHits = 0;
    let serverHits = 0;
    let misses = 0;
    let grossCostUsd = 0;
    let netCostUsd = 0;
    let costSavedUsd = 0;
    for (const ev of events) {
      inputTokens += ev.inputTokens;
      outputTokens += ev.outputTokens;
      cachedInputTokens += ev.cachedInputTokens;
      thoughtTokens += ev.thoughtTokens;
      tokensSaved += ev.tokensSaved;
      if (ev.cacheStatus === 'prompt_hit') promptHits += 1;
      else if (ev.cacheStatus === 'server_hit') serverHits += 1;
      else misses += 1;
      grossCostUsd += ev.grossCostUsd > 0 ? ev.grossCostUsd : ev.estimatedCostUsd;
      netCostUsd += ev.estimatedCostUsd;
      costSavedUsd += ev.costSavedUsd;
    }
    return {
      requests: events.length,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      thoughtTokens,
      totalTokens: inputTokens + outputTokens + thoughtTokens,
      tokensSaved,
      promptHits,
      serverHits,
      misses,
      cacheHitRatePct: computeCacheHitRatePct(promptHits, serverHits, misses),
      grossCostUsd: roundUsd(grossCostUsd),
      netCostUsd: roundUsd(netCostUsd),
      costSavedUsd: roundUsd(costSavedUsd),
    };
  }

  private buildInMemoryUsageSeries(
    aiEvents: readonly UsageEventRecord[],
    range: AdminOverviewRange,
    nowMs: number,
    includeZeroEnabledModels: boolean,
  ): {
    timeline: AdminUsageTimelinePoint[];
    byModel: AdminUsageModelBreakdown[];
    byAction: ReturnType<typeof createEmptyActionBreakdownMap> extends Map<unknown, infer V> ? V[] : never;
  } {
    const win = resolveUsageRangeWindow(range, nowMs);
    const byBucket = new Map<string, UsageEventRecord[]>();
    for (const b of win.buckets) byBucket.set(b, []);
    const byModelEvents = new Map<string, UsageEventRecord[]>();
    const byActionEvents = new Map<AdminUsageActionKey, UsageEventRecord[]>();
    for (const ev of aiEvents) {
      const b = win.formatBucket(ev.createdAt);
      byBucket.get(b)?.push(ev);
      const mList = byModelEvents.get(ev.modelId) ?? [];
      mList.push(ev);
      byModelEvents.set(ev.modelId, mList);
      if (InMemoryAdminStore.isAiAction(ev.action)) {
        const aList = byActionEvents.get(ev.action) ?? [];
        aList.push(ev);
        byActionEvents.set(ev.action, aList);
      }
    }

    const timeline: AdminUsageTimelinePoint[] = win.buckets.map((bucket) => ({
      bucket,
      ...this.aggregateAiEvents(byBucket.get(bucket) ?? []),
    }));

    const modelRows = new Map<string, AdminUsageModelBreakdown>();
    if (includeZeroEnabledModels) {
      for (const m of this.models.values()) {
        if (!m.enabled) continue;
        modelRows.set(m.id, {
          modelId: m.id,
          displayName: m.displayName,
          provider: m.provider,
          ...this.aggregateAiEvents([]),
        });
      }
    }
    for (const [modelId, evs] of byModelEvents.entries()) {
      modelRows.set(modelId, {
        modelId,
        displayName: this.models.get(modelId)?.displayName ?? modelId,
        provider: evs[0]?.provider ?? 'gemini',
        ...this.aggregateAiEvents(evs),
      });
    }
    const byModel = [...modelRows.values()].sort(
      (a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || b.netCostUsd - a.netCostUsd,
    );

    const actionMap = createEmptyActionBreakdownMap();
    for (const [action, evs] of byActionEvents.entries()) {
      actionMap.set(action, { action, ...this.aggregateAiEvents(evs) });
    }
    return { timeline, byModel, byAction: [...actionMap.values()] };
  }

  private getInMemoryUserCacheFootprint(uid: string, nowMs: number) {
    let activeEntries = 0;
    let totalBytes = 0;
    let totalHits = 0;
    let tokensSaved = 0;
    let costSavedUsd = 0;
    for (const entry of this.synthesisCache.values()) {
      if (entry.userId === uid && entry.expiresAt > nowMs) {
        activeEntries += 1;
        totalBytes += entry.sizeBytes;
        totalHits += entry.hitCount;
        tokensSaved += entry.hitCount * (entry.inputTokens + entry.outputTokens + entry.thoughtTokens);
        costSavedUsd += entry.hitCount * entry.estimatedCostUsd;
      }
    }
    return {
      activeEntries,
      totalBytes,
      totalHits,
      tokensSaved,
      costSavedUsd: roundUsd(costSavedUsd),
    };
  }

  async getUsageSummary(
    range: AdminOverviewRange,
    runtimeCacheStats: RuntimeCacheStatsSnapshot,
  ): Promise<AdminUsageSummaryResponse> {
    const nowMs = this.clock();
    const win = resolveUsageRangeWindow(range, nowMs);
    const currEvents = this.usageEvents.filter((e) => e.createdAt >= win.windowStart && e.createdAt <= nowMs);
    const currAi = currEvents.filter((e) => InMemoryAdminStore.isAiAction(e.action));
    const prevAi = this.usageEvents.filter(
      (e) =>
        e.createdAt >= win.prevWindowStart &&
        e.createdAt < win.windowStart &&
        InMemoryAdminStore.isAiAction(e.action),
    );
    const agg = this.aggregateAiEvents(currAi);
    const prevAgg = this.aggregateAiEvents(prevAi);
    const savingsPct =
      agg.grossCostUsd > 0 ? Math.round((agg.costSavedUsd / agg.grossCostUsd) * 1000) / 10 : 0;

    const syncEvents = currEvents.filter((e) => e.action === 'sync').length;
    const syncOpsTable =
      this.syncBackend?.listAllOps().filter((o) => o.createdAt >= win.windowStart && o.createdAt <= nowMs).length ?? 0;
    const audioUploadBytes = currEvents
      .filter((e) => e.action === 'audio_upload')
      .reduce((s, e) => s + e.audioBytes, 0);
    const r2StorageBytes = [...this.audioObjects.values()].reduce((s, o) => s + o.sizeBytes, 0);
    const currErrors = this.errorLogs.filter((e) => e.createdAt >= win.windowStart && e.createdAt <= nowMs);
    const rateLimitedCount = currErrors.filter(
      (e) => e.statusCode === 429 || e.errorCode === 'RATE_LIMITED' || e.errorCode === 'QUOTA_EXCEEDED',
    ).length;

    let activeEntries = 0;
    let expiredEntries = 0;
    let totalBytes = 0;
    let totalHits = 0;
    let totalCostSavedUsd = 0;
    let totalTokensSaved = 0;
    for (const entry of this.synthesisCache.values()) {
      if (entry.expiresAt > nowMs) activeEntries += 1;
      else expiredEntries += 1;
      totalBytes += entry.sizeBytes;
      totalHits += entry.hitCount;
      totalCostSavedUsd += entry.hitCount * entry.estimatedCostUsd;
      totalTokensSaved += entry.hitCount * (entry.inputTokens + entry.outputTokens + entry.thoughtTokens);
    }

    return {
      range,
      generatedAt: nowMs,
      totals: {
        inputTokens: agg.inputTokens,
        outputTokens: agg.outputTokens,
        cachedInputTokens: agg.cachedInputTokens,
        thoughtTokens: agg.thoughtTokens,
        totalTokens: agg.totalTokens,
        tokensSaved: agg.tokensSaved,
        totalTokensDeltaPct: computeDeltaPct(agg.totalTokens, prevAgg.totalTokens),
        aiRequests: agg.requests,
        aiRequestsDeltaPct: computeDeltaPct(agg.requests, prevAgg.requests),
        cacheHits: {
          promptHits: agg.promptHits,
          serverHits: agg.serverHits,
          misses: agg.misses,
          hitRatePct: agg.cacheHitRatePct,
        },
        grossCostUsd: agg.grossCostUsd,
        netCostUsd: agg.netCostUsd,
        costSavedUsd: agg.costSavedUsd,
        savingsPct,
        syncOps: Math.max(syncOpsTable, syncEvents),
        audioUploadBytes,
        r2StorageBytes,
        errorCount: currErrors.length,
        rateLimitedCount,
        p95ResponseMs: computeP95(currEvents.map((e) => e.latencyMs)),
      },
      series: this.buildInMemoryUsageSeries(currAi, range, nowMs, true),
      cache: {
        enabled: this.systemConfig.features.responseCacheEnabled,
        ttlSec: this.systemConfig.features.responseCacheTtlSec,
        activeEntries,
        expiredEntries,
        totalBytes,
        totalHits,
        totalCostSavedUsd: roundUsd(totalCostSavedUsd),
        totalTokensSaved,
        runtime: runtimeCacheStats,
      },
    };
  }

  async listUsageUsers(query: ListUsageUsersQuery): Promise<AdminUsageUsersResponse> {
    const nowMs = this.clock();
    const win = resolveUsageRangeWindow(query.range, nowMs);
    const search = query.search?.trim().toLowerCase() ?? '';
    const rows: AdminUserUsageRow[] = [];

    for (const u of this.users.values()) {
      if (query.mode && u.accessMode !== query.mode) continue;
      if (search && !`${u.email} ${u.displayName} ${u.id}`.toLowerCase().includes(search)) {
        continue;
      }
      const userEvents = this.usageEvents.filter(
        (e) => e.userId === u.id && e.createdAt >= win.windowStart && e.createdAt <= nowMs,
      );
      const agg = this.aggregateAiEvents(userEvents.filter((e) => InMemoryAdminStore.isAiAction(e.action)));
      const syncEvents = userEvents.filter((e) => e.action === 'sync').length;
      const syncOpsTable =
        this.syncBackend
          ?.listAllOps()
          .filter((o) => o.userId === u.id && o.createdAt >= win.windowStart && o.createdAt <= nowMs).length ?? 0;
      const audioUploadBytes = userEvents
        .filter((e) => e.action === 'audio_upload')
        .reduce((s, e) => s + e.audioBytes, 0);
      const r2StorageUsedBytes = await this.getUserAudioStorageBytes(u.id);
      const userErrors = this.errorLogs.filter(
        (e) => e.userId === u.id && e.createdAt >= win.windowStart && e.createdAt <= nowMs,
      );
      const rateLimitedCount = userErrors.filter(
        (e) => e.statusCode === 429 || e.errorCode === 'RATE_LIMITED' || e.errorCode === 'QUOTA_EXCEEDED',
      ).length;

      rows.push({
        userId: u.id,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        status: u.status,
        accessMode: u.accessMode,
        quotas: {
          monthlyRequestLimit: u.monthlyRequestLimit,
          monthlyTokenLimit: u.monthlyTokenLimit,
          r2StorageLimitBytes: u.r2StorageLimitBytes,
        },
        monthlyUsage: {
          monthlyRequestsUsed: u.monthlyRequestsUsed,
          monthlyTokensUsed: u.monthlyTokensUsed,
          monthlyCachedTokensUsed: u.monthlyCachedTokensUsed,
          r2StorageUsedBytes,
          quotaPct: computeUserQuotaPct({
            monthlyRequestLimit: u.monthlyRequestLimit,
            monthlyRequestsUsed: u.monthlyRequestsUsed,
            monthlyTokenLimit: u.monthlyTokenLimit,
            monthlyTokensUsed: u.monthlyTokensUsed,
            r2StorageLimitBytes: u.r2StorageLimitBytes,
            r2StorageUsedBytes,
          }),
          quotaResetAt: u.quotaResetAt,
        },
        period: {
          aiRequests: agg.requests,
          ...agg,
          syncOps: Math.max(syncOpsTable, syncEvents),
          audioUploadBytes,
          errorCount: userErrors.length,
          rateLimitedCount,
        },
        cacheFootprint: this.getInMemoryUserCacheFootprint(u.id, nowMs),
        lastActiveAt: u.lastActiveAt,
      });
    }

    const { filtered, totals } = sortAndFilterUsageUserRows(rows, query);
    const paged = paginateArray(filtered, query.page, query.pageSize);
    return {
      range: query.range,
      generatedAt: nowMs,
      items: paged.items,
      pagination: paged.pagination,
      totals,
    };
  }

  async getUsageUserDetail(
    userId: string,
    range: AdminOverviewRange,
  ): Promise<AdminUsageUserDetailResponse | null> {
    const uid = userId.toLowerCase();
    const adminUser = await this.getAdminUserById(uid);
    if (!adminUser) return null;
    const nowMs = this.clock();
    const win = resolveUsageRangeWindow(range, nowMs);
    const userEvents = this.usageEvents.filter(
      (e) => e.userId === uid && e.createdAt >= win.windowStart && e.createdAt <= nowMs,
    );
    const aiEvents = userEvents.filter((e) => InMemoryAdminStore.isAiAction(e.action));
    const agg = this.aggregateAiEvents(aiEvents);
    const syncEvents = userEvents.filter((e) => e.action === 'sync').length;
    const syncOpsTable =
      this.syncBackend
        ?.listAllOps()
        .filter((o) => o.userId === uid && o.createdAt >= win.windowStart && o.createdAt <= nowMs).length ?? 0;
    const audioUploadBytes = userEvents
      .filter((e) => e.action === 'audio_upload')
      .reduce((s, e) => s + e.audioBytes, 0);
    const userErrors = this.errorLogs.filter(
      (e) => e.userId === uid && e.createdAt >= win.windowStart && e.createdAt <= nowMs,
    );
    const rateLimitedCount = userErrors.filter(
      (e) => e.statusCode === 429 || e.errorCode === 'RATE_LIMITED' || e.errorCode === 'QUOTA_EXCEEDED',
    ).length;
    const series = this.buildInMemoryUsageSeries(aiEvents, range, nowMs, false);
    const recentLectures = (await this.listLectures({ userId: uid, page: 1, pageSize: 10 })).items;

    return {
      range,
      generatedAt: nowMs,
      user: adminUser,
      period: {
        aiRequests: agg.requests,
        ...agg,
        syncOps: Math.max(syncOpsTable, syncEvents),
        audioUploadBytes,
        errorCount: userErrors.length,
        rateLimitedCount,
      },
      timeline: series.timeline,
      byModel: series.byModel,
      byAction: series.byAction,
      cacheFootprint: this.getInMemoryUserCacheFootprint(uid, nowMs),
      recentLectures,
    };
  }

  async getSynthesisCacheEntry(
    userId: string,
    cacheKey: string,
    nowMs: number,
  ): Promise<SynthesisCacheEntry | null> {
    const found = this.synthesisCache.get(`${userId.toLowerCase()}:${cacheKey}`);
    if (!found || found.expiresAt <= nowMs) return null;
    return { ...found };
  }

  async recordSynthesisCacheHit(userId: string, cacheKey: string, nowMs: number): Promise<void> {
    const found = this.synthesisCache.get(`${userId.toLowerCase()}:${cacheKey}`);
    if (!found) return;
    found.hitCount += 1;
    found.lastHitAt = nowMs;
  }

  async upsertSynthesisCacheEntry(input: UpsertSynthesisCacheInput): Promise<void> {
    const uid = input.userId.toLowerCase();
    this.synthesisCache.set(`${uid}:${input.cacheKey}`, {
      userId: uid,
      cacheKey: input.cacheKey,
      lectureId: input.lectureId,
      action: input.action,
      provider: input.provider,
      modelId: input.modelId,
      responseJson: input.responseJson,
      sizeBytes: Math.max(0, Math.floor(input.sizeBytes)),
      inputTokens: Math.max(0, Math.floor(input.inputTokens)),
      outputTokens: Math.max(0, Math.floor(input.outputTokens)),
      thoughtTokens: Math.max(0, Math.floor(input.thoughtTokens)),
      estimatedCostUsd: Math.max(0, input.estimatedCostUsd),
      hitCount: 0,
      lastHitAt: null,
      expiresAt: input.expiresAt,
      createdAt: input.createdAt,
    });
  }

  async purgeSynthesisCache(
    scope: CachePurgeScope,
    nowMs: number,
    userId?: string,
  ): Promise<AdminCachePurgeResult> {
    const targetUid = scope === 'user' && userId ? userId.toLowerCase() : null;
    let deletedEntries = 0;
    let freedBytes = 0;
    for (const [k, entry] of this.synthesisCache.entries()) {
      const matches =
        scope === 'all' ||
        (scope === 'expired' && entry.expiresAt <= nowMs) ||
        (scope === 'user' && targetUid !== null && entry.userId === targetUid);
      if (matches) {
        deletedEntries += 1;
        freedBytes += entry.sizeBytes;
        this.synthesisCache.delete(k);
      }
    }
    return {
      purged: true,
      scope,
      userId: targetUid,
      deletedEntries,
      freedBytes,
    };
  }

  async getOverview(
    range: AdminOverviewRange,
    providerStatus: ProviderStatusSummary[],
    orphanR2Count: number = 0,
  ): Promise<AdminOverviewResponse> {
    const models = await this.listModels();
    const users = await this.listAllAdminUsers();
    const lectures = await this.listAllAdminLectures();
    const audioObjects = await this.listAudioObjects();
    return computeOverviewAnalytics({
      range,
      nowMs: this.clock(),
      models,
      users,
      lectures,
      audioObjects,
      usageEvents: this.usageEvents,
      errorLogs: this.errorLogs,
      providerStatus,
      orphanR2Count,
    });
  }

  async getSystemConfig(): Promise<SystemConfigRecord> {
    return {
      corsAllowedOrigins: [...this.systemConfig.corsAllowedOrigins],
      allowedUpstreamHosts: [...this.systemConfig.allowedUpstreamHosts],
      rateLimits: { ...this.systemConfig.rateLimits },
      defaultUserQuotas: { ...this.systemConfig.defaultUserQuotas },
      uploadCaps: { ...this.systemConfig.uploadCaps },
      features: { ...this.systemConfig.features },
      keyPoolStrategy: this.systemConfig.keyPoolStrategy,
      updatedAt: this.systemConfig.updatedAt,
      updatedBy: this.systemConfig.updatedBy,
    };
  }

  async updateSystemConfig(
    patch: PatchSystemConfigInput,
    updatedBy: string | null,
  ): Promise<SystemConfigRecord> {
    const next: SystemConfigRecord = {
      corsAllowedOrigins: patch.corsAllowedOrigins
        ? [...patch.corsAllowedOrigins]
        : [...this.systemConfig.corsAllowedOrigins],
      allowedUpstreamHosts: patch.allowedUpstreamHosts
        ? [...patch.allowedUpstreamHosts]
        : [...this.systemConfig.allowedUpstreamHosts],
      rateLimits: {
        ...this.systemConfig.rateLimits,
        ...(patch.rateLimits ?? {}),
      },
      defaultUserQuotas: {
        ...this.systemConfig.defaultUserQuotas,
        ...(patch.defaultUserQuotas ?? {}),
      },
      uploadCaps: {
        ...this.systemConfig.uploadCaps,
        ...(patch.uploadCaps ?? {}),
      },
      features: {
        ...this.systemConfig.features,
        ...(patch.features ?? {}),
      },
      keyPoolStrategy: patch.keyPoolStrategy ?? this.systemConfig.keyPoolStrategy,
      updatedAt: this.clock(),
      updatedBy,
    };
    this.systemConfig = next;
    return this.getSystemConfig();
  }

  async setKeyPoolStrategy(strategy: KeyPoolStrategy): Promise<KeyPoolStrategy> {
    this.systemConfig = {
      ...this.systemConfig,
      keyPoolStrategy: strategy,
      updatedAt: this.clock(),
    };
    return strategy;
  }

  async listProviderKeys(provider: 'gemini'): Promise<StoredProviderKeyRecord[]> {
    return [...this.providerKeys.values()]
      .filter((k) => k.provider === provider)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((k) => ({ ...k }));
  }

  async hasEnabledUsableProviderKey(provider: 'gemini'): Promise<boolean> {
    for (const k of this.providerKeys.values()) {
      if (k.provider === provider && k.enabled && k.status !== 'invalid') {
        return true;
      }
    }
    return false;
  }

  async getProviderKey(id: string): Promise<StoredProviderKeyRecord | null> {
    const found = this.providerKeys.get(id);
    return found ? { ...found } : null;
  }

  async createProviderKey(input: CreateStoredProviderKeyInput): Promise<StoredProviderKeyRecord> {
    for (const existing of this.providerKeys.values()) {
      if (existing.keyFingerprint === input.keyFingerprint) {
        throw new Error('UNIQUE constraint failed: provider_api_keys.key_fingerprint');
      }
    }
    const rec: StoredProviderKeyRecord = {
      id: input.id,
      provider: input.provider,
      label: input.label,
      maskedHint: input.maskedHint,
      keyFingerprint: input.keyFingerprint,
      encryptedSecret: input.encryptedSecret,
      enabled: input.enabled,
      weight: input.weight,
      status: input.status,
      cooldownUntil: null,
      consecutiveErrors: 0,
      lastErrorCode: null,
      lastUsedAt: null,
      lastLatencyMs: null,
      ewmaLatencyMs: null,
      totalRequests: 0,
      totalErrors: 0,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    };
    this.providerKeys.set(rec.id, rec);
    return { ...rec };
  }

  async updateProviderKey(
    id: string,
    patch: UpdateStoredProviderKeyInput,
  ): Promise<StoredProviderKeyRecord> {
    const existing = this.providerKeys.get(id);
    if (!existing) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }
    const updated: StoredProviderKeyRecord = {
      ...existing,
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.cooldownUntil !== undefined ? { cooldownUntil: patch.cooldownUntil } : {}),
      ...(patch.consecutiveErrors !== undefined
        ? { consecutiveErrors: patch.consecutiveErrors }
        : {}),
      ...(patch.lastErrorCode !== undefined ? { lastErrorCode: patch.lastErrorCode } : {}),
      updatedAt: patch.updatedAt,
    };
    this.providerKeys.set(id, updated);
    return { ...updated };
  }

  async updateProviderKeyStats(id: string, stats: UpdateProviderKeyStatsInput): Promise<void> {
    const existing = this.providerKeys.get(id);
    if (!existing) return;
    if (existing.updatedAt <= stats.updatedAt) {
      const nextStatus: ProviderKeyStatus =
        !existing.enabled && stats.status !== 'invalid' ? 'disabled' : stats.status;
      existing.status = nextStatus;
      existing.cooldownUntil = nextStatus === 'cooldown' ? stats.cooldownUntil : null;
      existing.consecutiveErrors = Math.max(0, Math.floor(stats.consecutiveErrors));
      existing.lastErrorCode = stats.lastErrorCode;
      if (stats.lastUsedAt !== undefined && stats.lastUsedAt !== null) {
        existing.lastUsedAt = stats.lastUsedAt;
      }
      if (stats.lastLatencyMs !== undefined && stats.lastLatencyMs !== null) {
        existing.lastLatencyMs = stats.lastLatencyMs;
      }
      if (stats.ewmaLatencyMs !== undefined && stats.ewmaLatencyMs !== null) {
        existing.ewmaLatencyMs = stats.ewmaLatencyMs;
      }
      existing.updatedAt = stats.updatedAt;
    }
    existing.totalRequests += Math.max(0, Math.floor(stats.requestsDelta));
    existing.totalErrors += Math.max(0, Math.floor(stats.errorsDelta));
  }

  async deleteProviderKey(id: string): Promise<boolean> {
    return this.providerKeys.delete(id);
  }

  async getOAuthIdentity(
    provider: OAuthProviderId,
    providerUserId: string,
  ): Promise<OAuthIdentityRecord | null> {
    const found = this.oauthIdentities.get(`${provider}:${providerUserId}`);
    return found ? { ...found } : null;
  }

  async listOAuthIdentitiesByUser(userId: string): Promise<OAuthIdentityRecord[]> {
    const uid = userId.toLowerCase();
    const out: OAuthIdentityRecord[] = [];
    for (const rec of this.oauthIdentities.values()) {
      if (rec.userId === uid) out.push({ ...rec });
    }
    return out;
  }

  async linkOAuthIdentity(input: LinkOAuthIdentityInput): Promise<OAuthIdentityRecord> {
    const key = `${input.provider}:${input.providerUserId}`;
    const existing = this.oauthIdentities.get(key);
    const now = input.nowMs ?? this.clock();
    const record: OAuthIdentityRecord = {
      provider: input.provider,
      providerUserId: input.providerUserId,
      userId: input.userId.toLowerCase(),
      providerEmail: input.providerEmail ?? null,
      emailVerified: Boolean(input.emailVerified),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.oauthIdentities.set(key, record);
    return { ...record };
  }

  async createOAuthExchangeCode(input: CreateOAuthExchangeCodeInput): Promise<void> {
    this.oauthExchangeCodes.set(input.codeHash, {
      codeHash: input.codeHash,
      userId: input.userId.toLowerCase(),
      expiresAt: input.expiresAt,
      usedAt: null,
      createdAt: input.createdAt,
    });
  }

  async consumeOAuthExchangeCode(codeHash: string, nowMs: number): Promise<string | null> {
    const found = this.oauthExchangeCodes.get(codeHash);
    if (!found || found.usedAt !== null || found.expiresAt <= nowMs) {
      return null;
    }
    found.usedAt = nowMs;
    return found.userId;
  }

  async appendAuditLog(entry: AppendAuditLogInput): Promise<AdminAuditLogRow> {
    const row: AdminAuditLogRow = {
      id: this.nextAuditId++,
      actorId: entry.actorId,
      actorEmail: entry.actorEmail,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      outcome: entry.outcome,
      summary: entry.summary.slice(0, 500),
      beforeState: entry.beforeState ?? null,
      afterState: entry.afterState ?? null,
      sourceIp: entry.sourceIp ?? '',
      createdAt: entry.createdAt ?? this.clock(),
    };
    this.auditLogs.push(row);
    return { ...row };
  }

  async listAuditLogs(
    query: ListAuditLogsQuery,
  ): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }> {
    const search = query.search?.trim().toLowerCase() ?? '';
    const filtered = this.auditLogs
      .filter((row) => {
        if (query.action && row.action !== query.action) return false;
        if (query.actorId && row.actorId !== query.actorId.toLowerCase()) return false;
        if (query.targetType && row.targetType !== query.targetType) return false;
        if (query.outcome && row.outcome !== query.outcome) return false;
        if (query.from !== undefined && row.createdAt < query.from) return false;
        if (query.to !== undefined && row.createdAt > query.to) return false;
        if (
          search &&
          !`${row.action} ${row.actorEmail} ${row.targetType} ${row.targetId} ${row.summary}`
            .toLowerCase()
            .includes(search)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);

    return paginateArray(filtered, query.page, query.pageSize);
  }

  async appendErrorLog(entry: AppendErrorLogInput): Promise<ServerErrorLogRow> {
    const row: ServerErrorLogRow = {
      id: this.nextErrorId++,
      requestId: entry.requestId,
      route: entry.route,
      method: entry.method,
      statusCode: entry.statusCode,
      errorCode: entry.errorCode,
      severity: entry.severity,
      userId: entry.userId ?? null,
      modelId: entry.modelId ?? null,
      latencyMs: Math.max(0, Math.floor(entry.latencyMs)),
      summary: entry.summary.slice(0, 300),
      createdAt: entry.createdAt ?? this.clock(),
    };
    this.errorLogs.push(row);
    if (this.errorLogs.length > 2000) {
      this.errorLogs.splice(0, this.errorLogs.length - 2000);
    }
    return { ...row };
  }

  async listErrorLogs(
    query: ListErrorLogsQuery,
  ): Promise<{ items: ServerErrorLogRow[]; pagination: PaginationMeta }> {
    const search = query.search?.trim().toLowerCase() ?? '';
    const filtered = this.errorLogs
      .filter((row) => {
        if (query.code && row.errorCode !== query.code) return false;
        if (query.route && !row.route.includes(query.route)) return false;
        if (query.severity && row.severity !== query.severity) return false;
        if (query.from !== undefined && row.createdAt < query.from) return false;
        if (query.to !== undefined && row.createdAt > query.to) return false;
        if (
          search &&
          !`${row.requestId} ${row.route} ${row.errorCode} ${row.summary}`
            .toLowerCase()
            .includes(search)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);

    return paginateArray(filtered, query.page, query.pageSize);
  }

  async incrementRateLimitBucket(
    bucketKey: string,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitBucketState> {
    if (this.rateBuckets.size > 500) {
      for (const [k, entry] of this.rateBuckets.entries()) {
        if (entry.expiresAt <= nowMs) {
          this.rateBuckets.delete(k);
        }
      }
    }
    const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
    const expiresAt = windowStartMs + windowMs;
    const existing = this.rateBuckets.get(bucketKey);
    if (!existing || existing.windowStartMs !== windowStartMs) {
      this.rateBuckets.set(bucketKey, { windowStartMs, count: 1, updatedAt: nowMs, expiresAt });
      return { count: 1, windowStartMs };
    }
    existing.count += 1;
    existing.updatedAt = nowMs;
    existing.expiresAt = expiresAt;
    return { count: existing.count, windowStartMs };
  }

  async incrementRateLimitBucketsBatch(
    specs: readonly RateLimitBucketIncrementSpec[],
    nowMs: number,
  ): Promise<RateLimitBucketState[]> {
    const out: RateLimitBucketState[] = [];
    let blocked = false;
    for (const spec of specs) {
      const windowStartMs = Math.floor(nowMs / spec.windowMs) * spec.windowMs;
      if (blocked) {
        out.push({ count: 0, windowStartMs });
        continue;
      }
      const res = await this.incrementRateLimitBucket(spec.bucketKey, spec.windowMs, nowMs);
      out.push(res);
      if (spec.limit !== undefined && spec.limit > 0 && res.count > spec.limit) {
        blocked = true;
      }
    }
    return out;
  }

  async pruneExpiredRateLimitBuckets(cutoffMs: number): Promise<number> {
    const longBucketCutoffMs = cutoffMs - (31 * 86_400_000 - 48 * 3_600_000);
    let removed = 0;
    for (const [k, entry] of this.rateBuckets.entries()) {
      const effectiveCutoff = k.startsWith('rl:vis:30d:') ? longBucketCutoffMs : cutoffMs;
      if (entry.updatedAt < effectiveCutoff) {
        this.rateBuckets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}
