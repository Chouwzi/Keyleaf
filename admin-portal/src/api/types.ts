export type AdminRange = '7d' | '30d' | '90d';

export type AdminRoutePath = '/' | '/models' | '/users' | '/content' | '/system';

export type ModelProvider = 'gemini' | 'openai_transcriptions' | 'openai_audio_chat';
export type ModelTier = 'fast' | 'balanced' | 'deep';
export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'suspended';
export type UserAccessMode = 'hosted' | 'byok' | 'hybrid';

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
  serverTime: string;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken?: string;
  user?: {
    userId: string;
    email: string;
    displayName?: string;
    role?: string;
  };
}

export interface DailyUsagePoint {
  date: string;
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
  tokens: number;
  estimatedCostUsd: number;
}

export interface StorageGrowthPoint {
  date: string;
  totalBytes: number;
  addedBytes: number;
  objectCount: number;
}

export interface ErrorTimelinePoint {
  date: string;
  rateLimited: number;
  authErrors: number;
  serverErrors: number;
  clientErrors: number;
}

export interface ErrorCodeCount {
  code: string;
  label: string;
  count: number;
}

export interface ModeShareData {
  hostedUsers: number;
  byokUsers: number;
  hybridUsers: number;
  hostedRequests: number;
  byokReportedSessions: number;
  trend: Array<{ date: string; hosted: number; byok: number }>;
}

export interface OperationalAlert {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  detail: string;
  route: AdminRoutePath;
  metricLabel?: string;
}

export interface OverviewResponse {
  range: AdminRange;
  generatedAt: string;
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
    r2ObjectCount: number;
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
    providerStatus: Array<{
      provider: string;
      ok: boolean;
      configured: boolean;
      status: string;
    }>;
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
  estimatedCost30dUsd?: number;
  updatedAt?: string;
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

export type UpdateModelInput = Partial<Omit<CreateModelInput, 'id' | 'setAsDefaultFast' | 'setAsDefaultDeep'>>;

export interface ModelTestResult {
  modelId: string;
  ok: boolean;
  responseMs: number;
  providerStatus: string;
  checkedAt: string;
  summary: string;
  sampleTokens?: number;
}

export interface UserQuotas {
  monthlyRequestLimit: number;
  monthlyTokenLimit: number;
  r2StorageLimitBytes: number;
}

export interface UserUsageStats {
  monthlyRequestsUsed: number;
  monthlyTokensUsed: number;
  r2StorageBytesUsed: number;
  coursesCount: number;
  lecturesCount: number;
}

export interface AdminUserRecord {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  suspendedReason?: string | null;
  accessMode: UserAccessMode;
  quotas: UserQuotas;
  usage: UserUsageStats;
  lastActiveAt: string | null;
  createdAt: string;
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
  dailyUsage30d: Array<{ date: string; requests: number; tokens: number }>;
  recentLectures: Array<{
    lectureId: string;
    courseTitle: string;
    title: string;
    status: string;
    durationSec: number;
    updatedAt: string;
  }>;
}

export interface CreateUserInput {
  email: string;
  displayName?: string;
  role?: UserRole;
  quotas?: Partial<UserQuotas>;
}

export interface UpdateUserInput {
  displayName?: string;
  role?: UserRole;
  status?: UserStatus;
  suspendedReason?: string | null;
  quotas?: Partial<UserQuotas>;
}

export interface AdminCourseRow {
  courseId: string;
  userId: string;
  ownerEmail: string;
  title: string;
  colorHex: string;
  lectureCount: number;
  blockCount: number;
  audioBytes: number;
  deleted: boolean;
  updatedAt: string;
}

export interface AdminLectureRow {
  lectureId: string;
  courseId: string;
  courseTitle: string;
  userId: string;
  ownerEmail: string;
  title: string;
  status: 'recording' | 'completed' | 'archived';
  durationSec: number;
  blockCount: number;
  lockedBlockCount: number;
  rebalanceEpoch: number;
  maxSortKeyLength: number;
  needsRebalance: boolean;
  audioObject: {
    r2Key: string;
    sizeBytes: number;
  } | null;
  updatedAt: string;
}

export interface AdminAudioRow {
  r2Key: string;
  userId: string | null;
  ownerEmail: string | null;
  lectureId: string | null;
  lectureTitle: string | null;
  sizeBytes: number;
  isOrphan: boolean;
  missingBlob: boolean;
  uploadedAt: string;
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

export interface ProviderHealthRecord {
  id: 'gemini' | 'openai';
  name: string;
  upstreamHost: string;
  secretConfigured: boolean;
  secretHint: string | null;
  status: 'healthy' | 'degraded' | 'unconfigured';
  lastResponseMs: number | null;
  lastCheckedAt: string | null;
}

export interface AdminSystemConfig {
  corsAllowedOrigins: string[];
  allowedUpstreamHosts: string[];
  rateLimits: {
    synthesisPerMinute: number;
    synthesisPerDay: number;
    syncOpsPerMinute: number;
    audioUploadsPerHour: number;
    globalRequestsPerMinute: number;
  };
  defaultUserQuotas: UserQuotas;
  uploadCaps: {
    maxAudioUploadMb: number;
    maxSynthesisAudioMb: number;
    maxSyncBatchSize: number;
  };
  features: {
    hostedModeEnabled: boolean;
    freePersonalModeEnabled: boolean;
    maintenanceMode: boolean;
    maintenanceNotice: string;
  };
  providers: ProviderHealthRecord[];
  updatedAt: string;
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
  checkedAt: string;
  summary: string;
}

export interface AdminAuditLogRow {
  id: string;
  timestamp: string;
  actorId: string;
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
  id: string;
  requestId: string;
  timestamp: string;
  route: string;
  statusCode: number;
  code: string;
  severity: 'info' | 'warning' | 'error';
  modelId: string | null;
  userId: string | null;
  responseMs: number;
  summary: string;
}
