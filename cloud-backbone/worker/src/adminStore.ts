import type { CreateModelInput, PatchModelInput } from './modelCatalog';
import {
  AI_USAGE_ACTIONS,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  type AccessMode,
  type AdminAuditLogRow,
  type AdminAudioRow,
  type AdminCachePurgeResult,
  type AdminCourseRow,
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewAlert,
  type AdminOverviewRange,
  type AdminOverviewResponse,
  type AdminQuotaStatusFilter,
  type AdminUsageActionBreakdown,
  type AdminUsageActionKey,
  type AdminUsageSummaryResponse,
  type AdminUsageUserDetailResponse,
  type AdminUsageUsersResponse,
  type AdminUsageUsersSort,
  type AdminUserRecord,
  type AudioObjectRecord,
  type AuditOutcome,
  type CachePurgeScope,
  type CacheableSynthesisAction,
  type ErrorSeverity,
  type KeyPoolStrategy,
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
} from './types';

const DEFAULT_RATE_LIMITS: RateLimitsConfig = {
  synthesisPerMin: 30,
  synthesisPerDay: 1000,
  syncOpsPerMin: 120,
  audioUploadsPerHour: 60,
  authPerMin: 20,
  adminPerMin: 120,
  globalPerMin: 600,
};

const DEFAULT_USER_QUOTAS: UserQuotas = {
  monthlyRequestLimit: 2000,
  monthlyTokenLimit: 5_000_000,
  r2StorageLimitBytes: 1_073_741_824, // 1 GiB
};

const DEFAULT_UPLOAD_CAPS: UploadCapsConfig = {
  maxAudioUploadBytes: 52_428_800,
  maxJsonBodyBytes: 1_048_576,
  maxSynthesisBodyBytes: 8_388_608,
};

const DEFAULT_SYSTEM_FEATURES: SystemFeaturesConfig = {
  hostedSynthesisEnabled: true,
  byokAllowed: true,
  registrationEnabled: true,
  maintenanceMode: false,
  maintenanceNotice: '',
  responseCacheEnabled: true,
  responseCacheTtlSec: 3600,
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
  search?: string;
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

export interface LinkOAuthIdentityInput {
  provider: OAuthProviderId;
  providerUserId: string;
  userId: string;
  providerEmail?: string | null;
  emailVerified?: boolean;
  nowMs?: number;
}

export interface CreateOAuthExchangeCodeInput {
  codeHash: string;
  userId: string;
  expiresAt: number;
  createdAt: number;
}

export interface ListUsageUsersQuery {
  range: AdminOverviewRange;
  search?: string;
  mode?: AccessMode;
  quotaStatus?: AdminQuotaStatusFilter;
  sort?: AdminUsageUsersSort;
  order?: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export interface UpsertSynthesisCacheInput {
  userId: string;
  cacheKey: string;
  lectureId: string;
  action: CacheableSynthesisAction;
  provider: string;
  modelId: string;
  responseJson: string;
  sizeBytes: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  estimatedCostUsd: number;
  expiresAt: number;
  createdAt: number;
}

export interface RateLimitBucketIncrementSpec {
  bucketKey: string;
  windowMs: number;
  /** Optional cap checked by subsequent specs in an atomic batch so short-window rejections never burn longer-window buckets. */
  limit?: number;
}

export interface RateLimitBucketState {
  count: number;
  windowStartMs: number;
}

export interface ControlPlaneStore {
  // Models Catalog (Issue #78)
  listModels(options?: { includeUsageStats?: boolean }): Promise<AdminModelRecord[]>;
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
  reserveSynthesisRequest(
    userId: string,
    nowMs: number,
    options?: { skipRollover?: boolean },
  ): Promise<void>;
  refundSynthesisRequest(userId: string, nowMs: number): Promise<void>;
  recordUserUsage(
    userId: string,
    delta: { requests: number; tokens: number; cachedTokens?: number; nowMs: number },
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

  // Social OAuth Identities & One-Time Exchange Codes
  getOAuthIdentity(
    provider: OAuthProviderId,
    providerUserId: string,
  ): Promise<OAuthIdentityRecord | null>;
  listOAuthIdentitiesByUser(userId: string): Promise<OAuthIdentityRecord[]>;
  linkOAuthIdentity(input: LinkOAuthIdentityInput): Promise<OAuthIdentityRecord>;
  createOAuthExchangeCode(input: CreateOAuthExchangeCodeInput): Promise<void>;
  consumeOAuthExchangeCode(codeHash: string, nowMs: number): Promise<string | null>;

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

  // Usage Events, Token/Cache Analytics & Overview
  recordUsageEvent(event: UsageEventInput): Promise<void>;
  getOverview(
    range: AdminOverviewRange,
    providerStatus: ProviderStatusSummary[],
    orphanR2Count?: number,
  ): Promise<AdminOverviewResponse>;
  getUsageSummary(
    range: AdminOverviewRange,
    runtimeCacheStats: RuntimeCacheStatsSnapshot,
  ): Promise<AdminUsageSummaryResponse>;
  listUsageUsers(query: ListUsageUsersQuery): Promise<AdminUsageUsersResponse>;
  getUsageUserDetail(
    userId: string,
    range: AdminOverviewRange,
  ): Promise<AdminUsageUserDetailResponse | null>;

  // Tenant-Isolated Server Synthesis Cache
  getSynthesisCacheEntry(
    userId: string,
    cacheKey: string,
    nowMs: number,
  ): Promise<SynthesisCacheEntry | null>;
  recordSynthesisCacheHit(userId: string, cacheKey: string, nowMs: number): Promise<void>;
  upsertSynthesisCacheEntry(input: UpsertSynthesisCacheInput): Promise<void>;
  purgeSynthesisCache(
    scope: CachePurgeScope,
    nowMs: number,
    userId?: string,
  ): Promise<AdminCachePurgeResult>;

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
  hasEnabledUsableProviderKey(provider: 'gemini'): Promise<boolean>;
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
  ): Promise<RateLimitBucketState>;
  incrementRateLimitBucketsBatch(
    specs: readonly RateLimitBucketIncrementSpec[],
    nowMs: number,
  ): Promise<RateLimitBucketState[]>;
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

export const CANONICAL_USAGE_ACTIONS: readonly AdminUsageActionKey[] = AI_USAGE_ACTIONS;

export function computeCacheHitRatePct(
  promptHits: number,
  serverHits: number,
  misses: number,
): number {
  const total = Math.max(0, promptHits) + Math.max(0, serverHits) + Math.max(0, misses);
  if (total <= 0) return 0;
  return Math.round(((Math.max(0, promptHits) + Math.max(0, serverHits)) / total) * 1000) / 10;
}

export function computeUserQuotaPct(params: {
  monthlyRequestLimit: number;
  monthlyRequestsUsed: number;
  monthlyTokenLimit: number;
  monthlyTokensUsed: number;
  r2StorageLimitBytes: number;
  r2StorageUsedBytes: number;
}): number {
  const ratio = (used: number, limit: number): number => {
    if (limit > 0) return (Math.max(0, used) / limit) * 100;
    if (limit === 0 && used > 0) return 100;
    return 0;
  };
  const maxPct = Math.max(
    ratio(params.monthlyRequestsUsed, params.monthlyRequestLimit),
    ratio(params.monthlyTokensUsed, params.monthlyTokenLimit),
    ratio(params.r2StorageUsedBytes, params.r2StorageLimitBytes),
  );
  return Math.round(maxPct * 10) / 10;
}

export function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 10_000) / 10_000;
}

export function resolveUsageRangeWindow(
  range: AdminOverviewRange,
  nowMs: number,
): {
  windowMs: number;
  windowStart: number;
  prevWindowStart: number;
  bucketStepMs: number;
  buckets: string[];
  sqlBucketFmt: string;
  formatBucket: (ms: number) => string;
} {
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  const windowMs =
    range === '24h' ? 24 * hourMs : range === '7d' ? 7 * dayMs : range === '90d' ? 90 * dayMs : 30 * dayMs;
  const bucketStepMs = range === '24h' ? hourMs : dayMs;
  const bucketCount = range === '24h' ? 24 : range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const sqlBucketFmt = range === '24h' ? '%Y-%m-%dT%H:00Z' : '%Y-%m-%d';
  const formatBucket = (ms: number) =>
    range === '24h' ? `${new Date(ms).toISOString().slice(0, 13)}:00Z` : new Date(ms).toISOString().slice(0, 10);
  const alignedEnd = Math.floor(nowMs / bucketStepMs) * bucketStepMs;
  const buckets: string[] = [];
  for (let i = bucketCount - 1; i >= 0; i -= 1) {
    buckets.push(formatBucket(alignedEnd - i * bucketStepMs));
  }
  const windowStart = nowMs - windowMs;
  return {
    windowMs,
    windowStart,
    prevWindowStart: windowStart - windowMs,
    bucketStepMs,
    buckets,
    sqlBucketFmt,
    formatBucket,
  };
}

export function createEmptyActionBreakdownMap(): Map<AdminUsageActionKey, AdminUsageActionBreakdown> {
  const map = new Map<AdminUsageActionKey, AdminUsageActionBreakdown>();
  for (const action of CANONICAL_USAGE_ACTIONS) {
    map.set(action, {
      action,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      tokensSaved: 0,
      promptHits: 0,
      serverHits: 0,
      misses: 0,
      cacheHitRatePct: 0,
      grossCostUsd: 0,
      netCostUsd: 0,
      costSavedUsd: 0,
    });
  }
  return map;
}

const CSV_FORMULA_PREFIX_RE = /^[\t\r]*[=+\-@]|^[\t\r]/;

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '0';
  }
  let text = String(value);
  // Neutralize spreadsheet formula injection (OWASP CSV Injection defense).
  if (CSV_FORMULA_PREFIX_RE.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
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

type ModelUsageRow = AdminOverviewResponse['series']['usageByModel'][number];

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
