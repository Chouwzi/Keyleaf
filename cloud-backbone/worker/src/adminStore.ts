import { constantTimeEqual } from './auth';
import { SERVER_REBALANCE_THRESHOLD } from './fractionalIndex';
import {
  resolveDefaultModelIds,
  resolveSeedModelsFromEnv,
  sortModelsByPriority,
  type CreateModelInput,
  type PatchModelInput,
} from './modelCatalog';
import type { InMemorySyncStorageBackend } from './opLogSync';
import { needsMonthlyQuotaRollover } from './rateLimit';
import {
  CloudApiError,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  normalizeEmail,
  type AccessMode,
  type AdminAuditLogRow,
  type AdminAudioRow,
  type AdminCourseRow,
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewAlert,
  type AdminOverviewRange,
  type AdminOverviewResponse,
  type AdminUserRecord,
  type AudioObjectRecord,
  type AuditOutcome,
  type ErrorSeverity,
  type KeyPoolStrategy,
  type PaginationMeta,
  type ProviderKeyStatus,
  type ProviderStatusSummary,
  type RateLimitsConfig,
  type ServerErrorLogRow,
  type StoredProviderKeyRecord,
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

export const DEFAULT_RATE_LIMITS: RateLimitsConfig = {
  synthesisPerMin: 30,
  synthesisPerDay: 1000,
  syncOpsPerMin: 120,
  audioUploadsPerHour: 60,
  authPerMin: 20,
  adminPerMin: 120,
  globalPerMin: 600,
};

export const DEFAULT_USER_QUOTAS: UserQuotas = {
  monthlyRequestLimit: 2000,
  monthlyTokenLimit: 5_000_000,
  r2StorageLimitBytes: 1_073_741_824, // 1 GiB
};

export const DEFAULT_UPLOAD_CAPS: UploadCapsConfig = {
  maxAudioUploadBytes: 52_428_800,
  maxJsonBodyBytes: 1_048_576,
  maxSynthesisBodyBytes: 8_388_608,
};

export const DEFAULT_SYSTEM_FEATURES: SystemFeaturesConfig = {
  hostedSynthesisEnabled: true,
  byokAllowed: true,
  registrationEnabled: true,
  maintenanceMode: false,
  maintenanceNotice: '',
};

export function createDefaultSystemConfig(nowMs: number = 1765450000000): SystemConfigRecord {
  return {
    corsAllowedOrigins: ['https://app.keyleaf.dev'],
    allowedUpstreamHosts: [...DEFAULT_ALLOWED_UPSTREAM_HOSTS],
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    defaultUserQuotas: { ...DEFAULT_USER_QUOTAS },
    uploadCaps: { ...DEFAULT_UPLOAD_CAPS },
    features: { ...DEFAULT_SYSTEM_FEATURES },
    keyPoolStrategy: 'smart',
    updatedAt: nowMs,
    updatedBy: null,
  };
}

export interface ListUsersQuery {
  search?: string;
  role?: UserRole;
  status?: UserStatus;
  mode?: AccessMode;
  sort?: 'createdAt' | 'lastActiveAt' | 'requests' | 'tokens' | 'storage' | 'email';
  order?: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export interface ListUsersResult {
  items: AdminUserRecord[];
  pagination: PaginationMeta;
  summary: {
    totalUsers: number;
    activeUsers: number;
    suspendedUsers: number;
    adminUsers: number;
    nearQuotaCount: number;
  };
}

export interface CreateUserInput {
  id?: string;
  email: string;
  displayName?: string;
  passwordHash?: string | null;
  role?: UserRole;
  status?: UserStatus;
  accessMode?: AccessMode;
  quotas?: Partial<UserQuotas>;
}

export interface PatchUserInput {
  displayName?: string;
  role?: UserRole;
  status?: UserStatus;
  suspendedReason?: string | null;
  accessMode?: AccessMode;
  quotas?: Partial<UserQuotas>;
}

export interface ListCoursesQuery {
  userId?: string;
  search?: string;
  includeDeleted?: boolean;
  page: number;
  pageSize: number;
}

export interface ListLecturesQuery {
  userId?: string;
  courseId?: string;
  status?: 'RECORDING' | 'PAUSED' | 'COMPLETED';
  hasAudio?: boolean;
  needsRebalance?: boolean;
  search?: string;
  page: number;
  pageSize: number;
}

export interface ListAuditLogsQuery {
  action?: string;
  actorId?: string;
  targetType?: string;
  outcome?: AuditOutcome;
  from?: number;
  to?: number;
  search?: string;
  page: number;
  pageSize: number;
}

export interface ListErrorLogsQuery {
  code?: string;
  route?: string;
  severity?: ErrorSeverity;
  from?: number;
  to?: number;
  page: number;
  pageSize: number;
}

export interface AppendAuditLogInput {
  actorId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  outcome: AuditOutcome;
  summary: string;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  sourceIp?: string;
  createdAt?: number;
}

export interface AppendErrorLogInput {
  requestId: string;
  route: string;
  method: string;
  statusCode: number;
  errorCode: string;
  severity: ErrorSeverity;
  userId?: string | null;
  modelId?: string | null;
  latencyMs: number;
  summary: string;
  createdAt?: number;
}

export interface PatchSystemConfigInput {
  corsAllowedOrigins?: string[];
  allowedUpstreamHosts?: string[];
  rateLimits?: Partial<RateLimitsConfig>;
  defaultUserQuotas?: Partial<UserQuotas>;
  uploadCaps?: Partial<UploadCapsConfig>;
  features?: Partial<SystemFeaturesConfig>;
  keyPoolStrategy?: KeyPoolStrategy;
}

export interface CreateStoredProviderKeyInput {
  id: string;
  provider: 'gemini';
  label: string;
  maskedHint: string;
  keyFingerprint: string;
  encryptedSecret: string;
  enabled: boolean;
  weight: number;
  status: ProviderKeyStatus;
  createdAt: number;
  updatedAt: number;
}

export interface UpdateStoredProviderKeyInput {
  label?: string;
  weight?: number;
  enabled?: boolean;
  status?: ProviderKeyStatus;
  cooldownUntil?: number | null;
  consecutiveErrors?: number;
  lastErrorCode?: string | null;
  updatedAt: number;
}

export interface UpdateProviderKeyStatsInput {
  status: ProviderKeyStatus;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt?: number | null;
  lastLatencyMs?: number | null;
  ewmaLatencyMs?: number | null;
  requestsDelta: number;
  errorsDelta: number;
  updatedAt: number;
}

export interface RefreshTokenRecord {
  jti: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: number;
  revokedAt?: number | null;
  replacedByJti?: string | null;
  createdAt: number;
}

export interface RotateRefreshTokenParams {
  jti: string;
  userId: string;
  tokenHash: string;
  nextJti: string;
  nextTokenHash: string;
  nextExpiresAt: number;
  nowMs: number;
}

export type RotateRefreshTokenResult =
  | { ok: true; familyId: string }
  | { ok: false; reason: 'NOT_FOUND' | 'REUSED' | 'EXPIRED' | 'REVOKED' };

export type RefreshTokenLogoutLookup =
  | { status: 'NOT_FOUND' }
  | { status: 'REVOKED' | 'EXPIRED'; familyId: string }
  | { status: 'ACTIVE'; familyId: string };

export interface ControlPlaneStore {
  // Models Catalog (Issue #78)
  listModels(): Promise<AdminModelRecord[]>;
  getModel(id: string): Promise<AdminModelRecord | null>;
  createModel(input: CreateModelInput): Promise<AdminModelRecord>;
  updateModel(id: string, patch: PatchModelInput): Promise<AdminModelRecord>;
  setDefaultModel(
    id: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }>;
  deleteModel(id: string): Promise<void>;

  // Users & Quotas
  listUsers(query: ListUsersQuery): Promise<ListUsersResult>;
  listAllAdminUsers(): Promise<AdminUserRecord[]>;
  getStoredUserById(id: string): Promise<StoredUserRecord | null>;
  getStoredUserByEmail(email: string): Promise<StoredUserRecord | null>;
  getAdminUserById(id: string): Promise<AdminUserRecord | null>;
  getUserDetail(id: string): Promise<{
    user: AdminUserRecord;
    dailyUsage30d: Array<{ bucket: string; requests: number; tokens: number; costUsd: number }>;
    recentLectures: AdminLectureRow[];
  } | null>;
  createUser(input: CreateUserInput): Promise<StoredUserRecord>;
  ensureExternalUser(input: {
    id: string;
    email?: string;
    role?: UserRole;
  }): Promise<StoredUserRecord>;
  updateUser(id: string, patch: PatchUserInput): Promise<AdminUserRecord>;
  resetUserQuota(
    id: string,
    scope: 'requests' | 'tokens' | 'all',
  ): Promise<{ user: AdminUserRecord; resetAt: number }>;
  deleteUser(id: string): Promise<{ deletedLectureIds: string[]; audioKeys: string[] }>;
  countActiveAdmins(): Promise<number>;
  rolloverUserQuotaIfDue(userId: string, nowMs: number): Promise<StoredUserRecord | null>;
  reserveSynthesisRequest(userId: string, nowMs: number): Promise<void>;
  refundSynthesisRequest(userId: string, nowMs: number): Promise<void>;
  recordUserUsage(
    userId: string,
    delta: { requests: number; tokens: number; nowMs: number },
  ): Promise<void>;

  // Persistent Refresh Token Families (HIGH-05)
  storeRefreshToken(record: RefreshTokenRecord): Promise<void>;
  consumeAndRotateRefreshToken(
    params: RotateRefreshTokenParams,
  ): Promise<RotateRefreshTokenResult>;
  inspectRefreshTokenForLogout(params: {
    jti: string;
    userId: string;
    tokenHash: string;
    nowMs: number;
  }): Promise<RefreshTokenLogoutLookup>;
  revokeRefreshToken(params: {
    jti?: string;
    userId: string;
    familyId?: string;
    nowMs: number;
  }): Promise<number>;
  revokeAllUserRefreshTokens(userId: string, nowMs: number): Promise<number>;

  // Content & Audio Metadata
  listCourses(query: ListCoursesQuery): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }>;
  deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{ deletedLectures: number; audioKeys: string[] }>;
  listLectures(
    query: ListLecturesQuery,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }>;
  listAllAdminLectures(): Promise<AdminLectureRow[]>;
  deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ audioKey: string | null }>;
  upsertAudioObject(record: AudioObjectRecord): Promise<void>;
  getAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null>;
  deleteAudioObject(userId: string, lectureId: string): Promise<AudioObjectRecord | null>;
  deleteAudioObjectByKey(r2Key: string): Promise<AudioObjectRecord | null>;
  listAudioObjects(): Promise<AudioObjectRecord[]>;
  getUserAudioStorageBytes(userId: string): Promise<number>;

  // Usage Events & Overview Analytics
  recordUsageEvent(event: UsageEventInput): Promise<void>;
  getOverview(
    range: AdminOverviewRange,
    providerStatus: ProviderStatusSummary[],
    orphanR2Count?: number,
  ): Promise<AdminOverviewResponse>;

  // System Config, Audit Logs & Errors
  getSystemConfig(): Promise<SystemConfigRecord>;
  updateSystemConfig(
    patch: PatchSystemConfigInput,
    updatedBy: string | null,
  ): Promise<SystemConfigRecord>;
  setKeyPoolStrategy(strategy: KeyPoolStrategy): Promise<KeyPoolStrategy>;
  appendAuditLog(entry: AppendAuditLogInput): Promise<AdminAuditLogRow>;
  listAuditLogs(
    query: ListAuditLogsQuery,
  ): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }>;
  appendErrorLog(entry: AppendErrorLogInput): Promise<ServerErrorLogRow>;
  listErrorLogs(
    query: ListErrorLogsQuery,
  ): Promise<{ items: ServerErrorLogRow[]; pagination: PaginationMeta }>;

  // Provider Key Pool (AES-256-GCM Encrypted Secrets)
  listProviderKeys(provider: 'gemini'): Promise<StoredProviderKeyRecord[]>;
  getProviderKey(id: string): Promise<StoredProviderKeyRecord | null>;
  createProviderKey(input: CreateStoredProviderKeyInput): Promise<StoredProviderKeyRecord>;
  updateProviderKey(
    id: string,
    patch: UpdateStoredProviderKeyInput,
  ): Promise<StoredProviderKeyRecord>;
  updateProviderKeyStats(id: string, stats: UpdateProviderKeyStatsInput): Promise<void>;
  deleteProviderKey(id: string): Promise<boolean>;

  // Sliding-Window Rate Limit Counter
  incrementRateLimitBucket(
    bucketKey: string,
    windowMs: number,
    nowMs: number,
  ): Promise<{ count: number; windowStartMs: number }>;
  pruneExpiredRateLimitBuckets(cutoffMs: number): Promise<number>;
}

export function buildPagination(total: number, page: number, pageSize: number): PaginationMeta {
  const safePageSize = Math.max(1, Math.min(100, pageSize));
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const safePage = Math.max(1, page);
  return {
    page: safePage,
    pageSize: safePageSize,
    total,
    totalPages,
  };
}

export function paginateArray<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
): { items: T[]; pagination: PaginationMeta } {
  const pagination = buildPagination(items.length, page, pageSize);
  const start = (pagination.page - 1) * pagination.pageSize;
  return {
    items: items.slice(start, start + pagination.pageSize),
    pagination,
  };
}

export function isNearQuota(user: AdminUserRecord): boolean {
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

export function filterAndSortAdminUsers(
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

export function computeDeltaPct(current: number, previous: number): number {
  if (previous <= 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export function buildOverviewAlerts(params: {
  orphanR2Count: number;
  nearQuotaCount: number;
  needsRebalanceCount: number;
  providerStatus: readonly ProviderStatusSummary[];
}): AdminOverviewAlert[] {
  const recentAlerts: AdminOverviewAlert[] = [];
  if (params.orphanR2Count > 0) {
    recentAlerts.push({
      id: 'alert-orphan-audio',
      severity: 'warning',
      title: `${params.orphanR2Count} unlinked audio file(s) detected`,
      detail: 'Run an orphan storage scan and cleanup to reclaim cloud audio space.',
      route: '/content',
    });
  }
  if (params.nearQuotaCount > 0) {
    recentAlerts.push({
      id: 'alert-near-quota',
      severity: 'warning',
      title: `${params.nearQuotaCount} account(s) near monthly usage limit`,
      detail: 'Review user quotas or reset monthly allowance if needed.',
      route: '/users',
    });
  }
  if (params.needsRebalanceCount > 0) {
    recentAlerts.push({
      id: 'alert-rebalance',
      severity: 'info',
      title: `${params.needsRebalanceCount} lecture(s) ready for order rebalance`,
      detail: 'Compact deep note ordering keys from the Content view.',
      route: '/content',
    });
  }
  const unconfiguredProviders = params.providerStatus.filter(
    (p) => !p.secretConfigured && p.enabledModelCount > 0,
  );
  if (unconfiguredProviders.length > 0) {
    recentAlerts.push({
      id: 'alert-provider-keys',
      severity: 'danger',
      title: `Provider secret missing for ${unconfiguredProviders.map((p) => p.displayName).join(', ')}`,
      detail: 'Add provider access keys in System settings or configure server secrets before enabling hosted synthesis.',
      route: '/system',
    });
  }
  const degradedProviders = params.providerStatus.filter(
    (p) => p.secretConfigured && p.status === 'degraded' && p.enabledModelCount > 0,
  );
  if (degradedProviders.length > 0) {
    recentAlerts.push({
      id: 'alert-provider-keys-degraded',
      severity: 'warning',
      title: `No healthy keys available for ${degradedProviders.map((p) => p.displayName).join(', ')}`,
      detail: 'Review cooling down, disabled, or invalid keys in System settings.',
      route: '/system',
    });
  }
  return recentAlerts;
}

export type ModelUsageRow = AdminOverviewResponse['series']['usageByModel'][number];

export function initEnabledModelUsageMap(models: readonly AdminModelRecord[]): Map<string, ModelUsageRow> {
  const byModelMap = new Map<string, ModelUsageRow>();
  for (const m of models) {
    if (m.enabled) {
      byModelMap.set(m.id, {
        modelId: m.id,
        displayName: m.displayName,
        provider: m.provider,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      });
    }
  }
  return byModelMap;
}

export function sortUsageByModel(byModelMap: ReadonlyMap<string, ModelUsageRow>): ModelUsageRow[] {
  return [...byModelMap.values()].sort(
    (a, b) => b.requests - a.requests || b.estimatedCostUsd - a.estimatedCostUsd,
  );
}

function computeP95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Math.round(sorted[idx] ?? 0);
}

export function computeOverviewAnalytics(params: {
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

  const currentAiEvents = currentEvents.filter(
    (e) =>
      e.action === 'chunk_synthesis' ||
      e.action === 'ask' ||
      e.action === 'polish' ||
      e.action === 'rebuild',
  );
  const prevAiEvents = prevEvents.filter(
    (e) =>
      e.action === 'chunk_synthesis' ||
      e.action === 'ask' ||
      e.action === 'polish' ||
      e.action === 'rebuild',
  );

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
  const totalTokens = totalInputTokens + totalOutputTokens;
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

  // Build ordered time buckets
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
    if (
      ev.action === 'chunk_synthesis' ||
      ev.action === 'ask' ||
      ev.action === 'polish' ||
      ev.action === 'rebuild'
    ) {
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

  // Usage by model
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
    existing.totalTokens += ev.inputTokens + ev.outputTokens;
    existing.estimatedCostUsd =
      Math.round((existing.estimatedCostUsd + ev.estimatedCostUsd) * 10000) / 10000;
    byModelMap.set(ev.modelId, existing);
  }

  const usageByModel = sortUsageByModel(byModelMap);

  // Mode share
  let hostedUsers = 0;
  let byokUsers = 0;
  let hybridUsers = 0;
  for (const u of users) {
    if (u.accessMode === 'hosted') hostedUsers += 1;
    else if (u.accessMode === 'byok') byokUsers += 1;
    else hybridUsers += 1;
  }
  const hostedRequests = currentEvents.filter(
    (e) =>
      e.clientMode === 'hosted' &&
      (e.action === 'chunk_synthesis' || e.action === 'ask' || e.action === 'polish' || e.action === 'rebuild'),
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

/**
 * Full-featured zero-config In-Memory ControlPlaneStore for unit tests and local preview.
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
  }

  private enrichModelStats(model: AdminModelRecord): AdminModelRecord {
    const cutoff = this.clock() - 30 * 86_400_000;
    let requests30d = 0;
    let tokens30d = 0;
    let estimatedCost30dUsd = 0;
    for (const ev of this.usageEvents) {
      if (ev.modelId === model.id && ev.createdAt >= cutoff) {
        requests30d += 1;
        tokens30d += ev.inputTokens + ev.outputTokens;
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

  async listModels(): Promise<AdminModelRecord[]> {
    return sortModelsByPriority([...this.models.values()].map((m) => this.enrichModelStats(m)));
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
      row.tokens += ev.inputTokens + ev.outputTokens;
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
      // Existing DB role is authoritative once hydrated; never override explicit admin demotions.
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
      existing.quotaResetAt = nowMs;
      existing.updatedAt = nowMs;
    }
    return { ...existing };
  }

  async reserveSynthesisRequest(userId: string, nowMs: number): Promise<void> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) {
      throw new CloudApiError(401, 'AUTH_REQUIRED');
    }
    if (existing.status === 'suspended') {
      throw new CloudApiError(403, 'USER_SUSPENDED');
    }
    if (needsMonthlyQuotaRollover(existing, nowMs)) {
      existing.monthlyRequestsUsed = 0;
      existing.monthlyTokensUsed = 0;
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
    delta: { requests: number; tokens: number; nowMs: number },
  ): Promise<void> {
    const existing = this.users.get(userId.toLowerCase());
    if (!existing) return;
    existing.monthlyRequestsUsed += Math.max(0, Math.floor(delta.requests));
    existing.monthlyTokensUsed += Math.max(0, Math.floor(delta.tokens));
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
        // Reuse detected: revoke the entire token family immediately.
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
      inputTokens: Math.max(0, Math.floor(event.inputTokens)),
      outputTokens: Math.max(0, Math.floor(event.outputTokens)),
      estimatedCostUsd: Math.max(0, event.estimatedCostUsd),
      audioBytes: Math.max(0, Math.floor(event.audioBytes ?? 0)),
      errorCode: event.errorCode ?? null,
      createdAt: now,
    };
    this.usageEvents.push(rec);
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
    // Bound in-memory error buffer to 2000 latest rows.
    if (this.errorLogs.length > 2000) {
      this.errorLogs.splice(0, this.errorLogs.length - 2000);
    }
    return { ...row };
  }

  async listErrorLogs(
    query: ListErrorLogsQuery,
  ): Promise<{ items: ServerErrorLogRow[]; pagination: PaginationMeta }> {
    const filtered = this.errorLogs
      .filter((row) => {
        if (query.code && row.errorCode !== query.code) return false;
        if (query.route && !row.route.includes(query.route)) return false;
        if (query.severity && row.severity !== query.severity) return false;
        if (query.from !== undefined && row.createdAt < query.from) return false;
        if (query.to !== undefined && row.createdAt > query.to) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);

    return paginateArray(filtered, query.page, query.pageSize);
  }

  async incrementRateLimitBucket(
    bucketKey: string,
    windowMs: number,
    nowMs: number,
  ): Promise<{ count: number; windowStartMs: number }> {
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

  async pruneExpiredRateLimitBuckets(cutoffMs: number): Promise<number> {
    let removed = 0;
    for (const [k, entry] of this.rateBuckets.entries()) {
      if (entry.updatedAt < cutoffMs) {
        this.rateBuckets.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

export function extractAudioRowState(
  r2Keys: ReadonlyMap<string, { size: number; uploadedAt: number }>,
  dbAudioObjects: readonly AudioObjectRecord[],
  usersById: ReadonlyMap<string, string>,
  lecturesByTenantKey: ReadonlyMap<string, string>,
  bucketBound: boolean = true,
): {
  rows: AdminAudioRow[];
  summary: {
    totalObjects: number;
    totalBytes: number;
    orphanR2Count: number;
    orphanR2Bytes: number;
    missingBlobCount: number;
  };
} {
  const dbByKey = new Map(dbAudioObjects.map((o) => [o.r2Key, o]));
  const rows: AdminAudioRow[] = [];
  let totalBytes = 0;
  let orphanR2Count = 0;
  let orphanR2Bytes = 0;
  let missingBlobCount = 0;

  for (const obj of dbAudioObjects) {
    const inR2 = !bucketBound ? true : r2Keys.has(obj.r2Key);
    const state: AdminAudioRow['state'] = inR2 ? 'linked' : 'missing_blob';
    if (!inR2) missingBlobCount += 1;
    totalBytes += obj.sizeBytes;
    rows.push({
      r2Key: obj.r2Key,
      userId: obj.userId,
      ownerEmail: usersById.get(obj.userId) ?? null,
      lectureId: obj.lectureId,
      lectureTitle: lecturesByTenantKey.get(`${obj.userId}:${obj.lectureId}`) ?? null,
      sizeBytes: obj.sizeBytes,
      sha256Hex: obj.sha256Hex,
      durationMs: obj.durationMs,
      state,
      updatedAt: obj.updatedAt,
    });
  }

  for (const [r2Key, meta] of r2Keys.entries()) {
    if (dbByKey.has(r2Key)) continue;
    orphanR2Count += 1;
    orphanR2Bytes += meta.size;
    totalBytes += meta.size;
    // Try parsing audio/<userId>/<lectureId>.ogg
    const match = /^audio\/([0-9a-f-]{36})\/([^/]+)\.ogg$/i.exec(r2Key);
    const parsedUserId = match?.[1]?.toLowerCase() ?? null;
    const parsedLectureId = match?.[2] ?? null;
    rows.push({
      r2Key,
      userId: parsedUserId,
      ownerEmail: parsedUserId ? (usersById.get(parsedUserId) ?? null) : null,
      lectureId: parsedLectureId,
      lectureTitle:
        parsedUserId && parsedLectureId
          ? (lecturesByTenantKey.get(`${parsedUserId}:${parsedLectureId}`) ?? null)
          : null,
      sizeBytes: meta.size,
      sha256Hex: null,
      durationMs: 0,
      state: 'orphan_r2',
      updatedAt: meta.uploadedAt,
    });
  }

  rows.sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    rows,
    summary: {
      totalObjects: rows.length,
      totalBytes,
      orphanR2Count,
      orphanR2Bytes,
      missingBlobCount,
    },
  };
}
