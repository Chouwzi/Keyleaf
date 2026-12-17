export type AdminRange = '7d' | '30d' | '90d';
export type UsageRange = '24h' | '7d' | '30d' | '90d';

export type AdminRoutePath = '/' | '/usage' | '/models' | '/users' | '/content' | '/system';

export type UsageActionKind =
  | 'chunk_synthesis'
  | 'ask'
  | 'polish'
  | 'rebuild'
  | 'visual_grounding';
export type CachePurgeScope = 'expired' | 'all' | 'user';
export type UsageQuotaStatusFilter = 'all' | 'near_quota' | 'over_limit';
export type UsageUsersSort =
  | 'totalTokens'
  | 'cachedTokens'
  | 'cacheHitRate'
  | 'cost'
  | 'requests'
  | 'storage'
  | 'quotaPct';

export type ModelProvider = 'gemini' | 'openai_transcriptions' | 'openai_chat_input_audio';
export type ModelTier = 'fast' | 'balanced' | 'deep';
export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'suspended';
export type UserAccessMode = 'hosted' | 'byok' | 'hybrid';
export type LectureStatus = 'RECORDING' | 'PAUSED' | 'COMPLETED';
export type AudioObjectState = 'linked' | 'orphan_r2' | 'missing_blob';
export type ErrorSeverity = 'info' | 'warn' | 'error';
export type KeyPoolStrategy = 'smart' | 'round_robin' | 'least_loaded';
export type ProviderKeySource = 'db' | 'env';
export type ProviderKeyStatus = 'healthy' | 'cooldown' | 'invalid' | 'disabled';

export const MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function isValidModelIdentifier(value: string): boolean {
  return MODEL_ID_REGEX.test(value) && !value.includes('..');
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface AdminMeResponse {
  userId: string;
  email: string;
  displayName: string;
  role: 'admin';
  serviceVersion: string;
  environment: string;
  serverTime: number | string;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken?: string;
  user?: {
    userId?: string;
    id?: string;
    email: string;
    displayName?: string;
    role?: string;
  };
}

export interface DailyUsagePoint {
  bucket: string;
  activeUsers: number;
  lecturesRecorded: number;
  aiRequests: number;
  audioMinutes: number;
  syncOps: number;
}

export interface ModelUsageBar {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  requests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface StorageGrowthPoint {
  bucket: string;
  cumulativeBytes: number;
  addedBytes: number;
  objectCount: number;
}

export interface ErrorTimelinePoint {
  bucket: string;
  rateLimited429: number;
  auth401: number;
  server5xx: number;
  client4xx: number;
}

export interface ErrorCodeCount {
  code: string;
  count: number;
}

export interface ModeShareTrendPoint {
  bucket: string;
  hostedRequests: number;
  byokSessions: number;
}

export interface ModeShareData {
  hostedUsers: number;
  byokUsers: number;
  hybridUsers: number;
  hostedRequests: number;
  byokReportedSessions: number;
  trend: ModeShareTrendPoint[];
}

export interface OperationalAlert {
  id: string;
  severity: 'info' | 'warning' | 'danger';
  title: string;
  detail: string;
  route: AdminRoutePath;
  metricLabel?: string;
}

export interface OverviewResponse {
  range: AdminRange;
  generatedAt: number | string;
  kpis: {
    activeUsers: number;
    totalUsers: number;
    activeUsersDeltaPct: number;
    lecturesRecorded: number;
    lecturesDeltaPct: number;
    aiRequests: number;
    aiRequestsDeltaPct: number;
    estimatedAiCostUsd: number;
    estimatedCostDeltaPct: number;
    totalTokens: number;
    r2StorageBytes: number;
    audioObjectCount: number;
    orphanAudioCount: number;
    storageDeltaPct: number;
    errorRatePct: number;
    errorRateDeltaPct: number;
    p95ResponseMs: number;
    rateLimitedCount: number;
  };
  activeDefaults: {
    fastModelId: string;
    deepModelId: string;
    enabledModelCount: number;
    providerStatus: ProviderStatusSummary[];
  };
  series: {
    dailyUsage: DailyUsagePoint[];
    usageByModel: ModelUsageBar[];
    storageGrowth: StorageGrowthPoint[];
    errorBreakdown: {
      timeline: ErrorTimelinePoint[];
      byCode: ErrorCodeCount[];
    };
    modeShare: ModeShareData;
  };
  recentAlerts: OperationalAlert[];
}

export interface AdminModelRecord {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  enabled: boolean;
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  maxContextTokens: number;
  inputCostPer1mUsd: number;
  outputCostPer1mUsd: number;
  description: string;
  isDefaultFast?: boolean;
  isDefaultDeep?: boolean;
  requests30d?: number;
  tokens30d?: number;
  estimatedCost30dUsd?: number;
  updatedAt?: number | string;
}

export interface ModelsListResponse {
  items: AdminModelRecord[];
  defaultFastModelId: string;
  defaultDeepModelId: string;
  total: number;
}

export interface CreateModelInput {
  id: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  enabled: boolean;
  supportsAudio: boolean;
  supportsNativeOgg: boolean;
  supportsStreaming: boolean;
  priority: number;
  maxContextTokens?: number;
  inputCostPer1mUsd: number;
  outputCostPer1mUsd: number;
  description: string;
  setAsDefaultFast?: boolean;
  setAsDefaultDeep?: boolean;
}

export type UpdateModelInput = Partial<
  Omit<CreateModelInput, 'id' | 'setAsDefaultFast' | 'setAsDefaultDeep'>
>;

export interface ModelTestResult {
  modelId: string;
  ok: boolean;
  responseMs: number;
  providerStatus: string;
  checkedAt: number | string;
  summary: string;
  sampleTotalUnits: number;
  sampleInputUnits?: number;
  sampleOutputUnits?: number;
}

export interface UserQuotas {
  monthlyRequestLimit: number;
  monthlyTokenLimit: number;
  r2StorageLimitBytes: number;
}

export interface UserUsageStats {
  monthlyRequestsUsed: number;
  monthlyTokensUsed: number;
  monthlyCachedTokensUsed?: number;
  r2StorageUsedBytes: number;
  courseCount: number;
  lectureCount: number;
  estimatedCost30dUsd?: number;
}

export interface AdminUserRecord {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  suspendedReason?: string | null;
  accessMode: UserAccessMode;
  quotas: UserQuotas;
  usage: UserUsageStats;
  lastActiveAt: number | string | null;
  createdAt: number | string;
}

export interface UsersListResponse {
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

export interface UserDetailResponse {
  user: AdminUserRecord;
  dailyUsage30d: Array<{ bucket: string; requests: number; tokens: number; costUsd?: number }>;
  recentLectures: Array<{
    id: string;
    courseTitle: string;
    title: string;
    status: LectureStatus;
    durationMs: number;
    updatedAt: number | string;
  }>;
}

export interface CreateUserInput {
  email: string;
  displayName?: string;
  password?: string;
  role?: UserRole;
  accessMode?: UserAccessMode;
  quotas?: Partial<UserQuotas>;
}

export interface UpdateUserInput {
  displayName?: string;
  role?: UserRole;
  status?: UserStatus;
  accessMode?: UserAccessMode;
  suspendedReason?: string | null;
  quotas?: Partial<UserQuotas>;
}

export interface RevokeUserSessionsResponse {
  revoked: true;
  userId: string;
  revokedCount: number;
}

export interface AdminCourseRow {
  id: string;
  userId: string;
  ownerEmail: string;
  title: string;
  colorHex: string;
  lectureCount: number;
  blockCount: number;
  audioBytes: number;
  deletedAt: number | null;
  updatedAt: number | string;
}

export interface AdminLectureRow {
  id: string;
  courseId: string;
  courseTitle: string;
  userId: string;
  ownerEmail: string;
  title: string;
  status: LectureStatus;
  durationMs: number;
  blockCount: number;
  lockedBlockCount: number;
  rebalanceEpoch: number;
  maxSortKeyLength: number;
  needsRebalance: boolean;
  audioObject: {
    r2Key: string;
    sizeBytes: number;
  } | null;
  updatedAt: number | string;
}

export interface AdminAudioRow {
  r2Key: string;
  userId: string | null;
  ownerEmail: string | null;
  lectureId: string | null;
  lectureTitle: string | null;
  sizeBytes: number;
  state: AudioObjectState;
  updatedAt: number | string;
}

export interface AudioListResponse {
  items: AdminAudioRow[];
  summary: {
    totalObjects: number;
    totalBytes: number;
    orphanR2Count: number;
    orphanR2Bytes: number;
    missingBlobCount: number;
  };
  pagination: PaginationMeta;
}

export interface OrphanCleanupResponse {
  dryRun: boolean;
  scannedCount: number;
  matchedKeys: string[];
  deletedCount: number;
  freedBytes: number;
}

export interface ProviderStatusSummary {
  id: 'gemini' | 'openai';
  displayName: string;
  pinnedHost: string;
  secretConfigured: boolean;
  secretHint: string | null;
  enabledModelCount: number;
  status: 'healthy' | 'degraded' | 'unconfigured';
  keyCount?: number;
  healthyKeyCount?: number;
  strategy?: KeyPoolStrategy;
}

export type OAuthProviderKey = 'google' | 'facebook' | 'github';

export interface OAuthProviderStatus {
  configured: boolean;
  envKeys: string[];
}

export type OAuthProvidersMap = Record<OAuthProviderKey, OAuthProviderStatus>;

export interface AdminProvidersResponse {
  providers: ProviderStatusSummary[];
  oauth: OAuthProvidersMap | null;
}

export interface AdminProviderKeyRecord {
  id: string;
  provider: 'gemini';
  label: string;
  maskedHint: string;
  source: ProviderKeySource;
  enabled: boolean;
  weight: number;
  status: ProviderKeyStatus;
  cooldownUntil: number | string | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | string | null;
  lastLatencyMs: number | null;
  ewmaLatencyMs: number | null;
  totalRequests: number;
  totalErrors: number;
  rpmWindowCount: number;
  createdAt: number | string;
  updatedAt: number | string;
}

export interface GeminiKeyPoolSummary {
  total: number;
  active: number;
  healthy: number;
  cooldown: number;
  invalid: number;
  disabled: number;
  totalRequests: number;
  totalErrors: number;
  avgLatencyMs: number | null;
}

export interface GeminiKeyPoolResponse {
  strategy: KeyPoolStrategy;
  summary: GeminiKeyPoolSummary;
  items: AdminProviderKeyRecord[];
}

export interface AddGeminiKeyEntry {
  apiKey: string;
  label?: string;
  weight?: number;
  enabled?: boolean;
}

export interface AddGeminiKeysResponse {
  created: AdminProviderKeyRecord[];
  skippedDuplicates: number;
}

export interface UpdateGeminiKeyPatch {
  label?: string;
  weight?: number;
  enabled?: boolean;
  resetHealth?: boolean;
}

export interface GeminiKeyTestResult {
  keyId: string;
  ok: boolean;
  status: string;
  latencyMs: number;
  checkedAt: number | string;
  summary: string;
}

export interface RateLimitsConfig {
  synthesisPerMin: number;
  synthesisPerDay: number;
  syncOpsPerMin: number;
  audioUploadsPerHour: number;
  authPerMin: number;
  adminPerMin: number;
  globalPerMin: number;
}

export interface UploadCapsConfig {
  maxAudioUploadBytes: number;
  maxJsonBodyBytes: number;
  maxSynthesisBodyBytes: number;
}

export interface SystemFeaturesConfig {
  hostedSynthesisEnabled: boolean;
  byokAllowed: boolean;
  registrationEnabled: boolean;
  maintenanceMode: boolean;
  maintenanceNotice: string;
  responseCacheEnabled?: boolean;
  responseCacheTtlSec?: number;
}

export interface AdminSystemConfig {
  corsAllowedOrigins: string[];
  allowedUpstreamHosts: string[];
  rateLimits: RateLimitsConfig;
  defaultUserQuotas: UserQuotas;
  uploadCaps: UploadCapsConfig;
  features: SystemFeaturesConfig;
  providers: ProviderStatusSummary[];
  updatedAt: number | string;
}

export type SystemConfigPatch = Partial<
  Pick<
    AdminSystemConfig,
    | 'corsAllowedOrigins'
    | 'allowedUpstreamHosts'
    | 'rateLimits'
    | 'defaultUserQuotas'
    | 'uploadCaps'
    | 'features'
  >
>;

export interface ProviderHealthCheckResult {
  provider: 'gemini' | 'openai';
  ok: boolean;
  status: string;
  responseMs: number;
  checkedAt: number | string;
  summary: string;
}

export interface AdminAuditLogRow {
  id: string | number;
  createdAt: number | string;
  actorId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  outcome: 'success' | 'denied' | 'error';
  summary: string;
  sourceIp: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
}

export interface AdminErrorLogRow {
  id: string | number;
  requestId: string;
  createdAt: number | string;
  route: string;
  statusCode: number;
  errorCode: string;
  severity: ErrorSeverity;
  modelId: string | null;
  userId: string | null;
  latencyMs: number;
  summary: string;
}

export interface UsageCacheRuntimeCounter {
  hits: number;
  misses: number;
  entries?: number;
  ttlSec?: number;
}

export interface UsageTimelinePoint {
  bucket: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  aiRequests: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  hitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
  syncOps: number;
  audioUploadBytes: number;
}

export interface UsageModelBreakdownRow {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  hitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

export interface UsageActionBreakdownRow {
  action: UsageActionKind;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  promptHits: number;
  serverHits: number;
  hitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
}

export interface UsageSummaryResponse {
  range: UsageRange;
  generatedAt: number | string;
  totals: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    tokensSaved: number;
    aiRequests: number;
    cacheHits: {
      promptHits: number;
      serverHits: number;
      misses: number;
      hitRatePct: number;
    };
    grossCostUsd: number;
    netCostUsd: number;
    costSavedUsd: number;
    savingsPct: number;
    syncOps: number;
    audioUploadBytes: number;
    r2StorageBytes: number;
    errorCount: number;
    rateLimitedCount: number;
    p95ResponseMs: number;
  };
  series: {
    timeline: UsageTimelinePoint[];
    byModel: UsageModelBreakdownRow[];
    byAction: UsageActionBreakdownRow[];
  };
  cache: {
    enabled: boolean;
    ttlSec: number;
    activeEntries: number;
    expiredEntries: number;
    totalBytes: number;
    totalHits: number;
    totalCostSavedUsd: number;
    totalTokensSaved: number;
    runtime: {
      systemConfigCache: UsageCacheRuntimeCounter;
      jwksCache: UsageCacheRuntimeCounter;
    };
  };
}

export interface UsageUserCacheFootprint {
  activeEntries: number;
  totalBytes: number;
  totalHits: number;
  tokensSaved: number;
  costSavedUsd: number;
}

export interface UsageUserPeriodStats {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  tokensSaved: number;
  aiRequests: number;
  promptHits: number;
  serverHits: number;
  misses: number;
  cacheHitRatePct: number;
  grossCostUsd: number;
  netCostUsd: number;
  costSavedUsd: number;
  syncOps: number;
  audioUploadBytes: number;
  errorCount: number;
  rateLimitedCount: number;
}

export interface UsageUserLeaderboardRow {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  accessMode: UserAccessMode;
  quotas: UserQuotas;
  monthlyUsage: {
    requestsUsed: number;
    tokensUsed: number;
    cachedTokensUsed: number;
    r2StorageUsedBytes: number;
    quotaPct: number;
  };
  period: UsageUserPeriodStats;
  cacheFootprint: UsageUserCacheFootprint;
  lastActiveAt: number | string | null;
}

export interface UsageUsersListResponse {
  range: UsageRange;
  items: UsageUserLeaderboardRow[];
  pagination: PaginationMeta;
}

export interface UsageUserDetailResponse {
  range: UsageRange;
  user: AdminUserRecord;
  period: UsageUserPeriodStats;
  timeline: UsageTimelinePoint[];
  byModel: UsageModelBreakdownRow[];
  byAction: UsageActionBreakdownRow[];
  cacheFootprint: UsageUserCacheFootprint;
  recentLectures: UserDetailResponse['recentLectures'];
}

export interface CachePurgeResponse {
  purged: true;
  scope: CachePurgeScope;
  userId: string | null;
  deletedEntries: number;
  freedBytes: number;
}
