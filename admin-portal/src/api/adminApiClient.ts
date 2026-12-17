import { normalizeRoute } from '../router';
import { normalizeHexColor, validateAdminApiBase } from '../utils/url';
import type {
  AddGeminiKeyEntry,
  AddGeminiKeysResponse,
  AdminAudioRow,
  AdminAuditLogRow,
  AdminCourseRow,
  AdminErrorLogRow,
  AdminLectureRow,
  AdminMeResponse,
  AdminModelRecord,
  AdminProviderKeyRecord,
  AdminProvidersResponse,
  AdminRange,
  AdminSystemConfig,
  AdminUserRecord,
  AudioListResponse,
  AudioObjectState,
  CachePurgeResponse,
  CachePurgeScope,
  CreateModelInput,
  CreateUserInput,
  ErrorSeverity,
  GeminiKeyPoolResponse,
  GeminiKeyTestResult,
  KeyPoolStrategy,
  LectureStatus,
  LoginResponse,
  ModelProvider,
  ModelsListResponse,
  ModelTestResult,
  OAuthProviderKey,
  OAuthProvidersMap,
  OrphanCleanupResponse,
  OverviewResponse,
  PaginationMeta,
  ProviderHealthCheckResult,
  ProviderKeySource,
  ProviderKeyStatus,
  ProviderStatusSummary,
  RevokeUserSessionsResponse,
  SystemConfigPatch,
  UpdateGeminiKeyPatch,
  UpdateModelInput,
  UpdateUserInput,
  UsageActionBreakdownRow,
  UsageActionKind,
  UsageCacheRuntimeCounter,
  UsageModelBreakdownRow,
  UsageQuotaStatusFilter,
  UsageRange,
  UsageSummaryResponse,
  UsageTimelinePoint,
  UsageUserCacheFootprint,
  UsageUserDetailResponse,
  UsageUserLeaderboardRow,
  UsageUserPeriodStats,
  UsageUsersListResponse,
  UsageUsersSort,
  UserDetailResponse,
  UsersListResponse,
} from './types';

export class AdminApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
  }
}

export interface AdminApiClientOptions {
  baseUrl?: string;
  getAuthCredential: () => string | null;
  fetchImpl?: typeof fetch;
  onRefreshSession?: () => Promise<string | null>;
  onUnauthorized?: () => void;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err instanceof Error && err.name === 'AbortError');
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      qs.set(key, String(value));
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

function normalizeBaseUrl(raw?: string): string {
  if (!raw) return '';
  return validateAdminApiBase(raw);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null && 'value' in value) {
    const nested = (value as { value?: unknown }).value;
    if (typeof nested === 'number' && Number.isFinite(nested)) return nested;
  }
  return fallback;
}

function toDelta(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && value !== null && 'deltaPct' in value) {
    const nested = (value as { deltaPct?: unknown }).deltaPct;
    if (typeof nested === 'number' && Number.isFinite(nested)) return nested;
  }
  return fallback;
}

function toTimestamp(value: unknown, fallback: number | string = Date.now()): number | string {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) return value;
  return fallback;
}

function normalizeProvider(raw: unknown): ModelProvider {
  if (
    raw === 'gemini' ||
    raw === 'openai_transcriptions' ||
    raw === 'openai_chat_input_audio'
  ) {
    return raw;
  }
  if (raw === 'openai_audio_chat') return 'openai_chat_input_audio';
  return 'gemini';
}

function normalizeLectureStatus(raw: unknown): LectureStatus {
  const upper = String(raw ?? 'COMPLETED').toUpperCase();
  if (upper === 'RECORDING') return 'RECORDING';
  if (upper === 'PAUSED') return 'PAUSED';
  return 'COMPLETED';
}

function normalizeKeyPoolStrategy(raw: unknown): KeyPoolStrategy {
  if (raw === 'round_robin' || raw === 'least_loaded') return raw;
  return 'smart';
}

function normalizeProviderSummary(raw: Record<string, unknown>): ProviderStatusSummary {
  const id = raw.id === 'openai' || raw.provider === 'openai' ? 'openai' : 'gemini';
  const configured = Boolean(raw.secretConfigured ?? raw.configured);
  const status =
    raw.status === 'healthy' || raw.status === 'degraded' || raw.status === 'unconfigured'
      ? raw.status
      : configured
        ? 'healthy'
        : 'unconfigured';
  return {
    id,
    displayName: String(raw.displayName ?? raw.name ?? (id === 'gemini' ? 'Google Gemini' : 'OpenAI')),
    pinnedHost: String(
      raw.pinnedHost ??
        raw.upstreamHost ??
        (id === 'gemini' ? 'generativelanguage.googleapis.com' : 'api.openai.com'),
    ),
    secretConfigured: configured,
    secretHint: typeof raw.secretHint === 'string' ? raw.secretHint : null,
    enabledModelCount: toNumber(raw.enabledModelCount),
    status,
    keyCount: typeof raw.keyCount === 'number' ? raw.keyCount : undefined,
    healthyKeyCount: typeof raw.healthyKeyCount === 'number' ? raw.healthyKeyCount : undefined,
    strategy: typeof raw.strategy === 'string' ? normalizeKeyPoolStrategy(raw.strategy) : undefined,
  };
}

const DEFAULT_OAUTH_ENV_KEYS: Record<OAuthProviderKey, string[]> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
};

export function normalizeOAuthProviders(raw: unknown): OAuthProvidersMap | null {
  if (!raw || typeof raw !== 'object') return null;
  const map = raw as Record<string, unknown>;
  const hasAny = 'google' in map || 'facebook' in map || 'github' in map;
  if (!hasAny) return null;

  const parseEntry = (key: OAuthProviderKey) => {
    const entry = map[key];
    if (!entry || typeof entry !== 'object') {
      return { configured: false, envKeys: [...DEFAULT_OAUTH_ENV_KEYS[key]] };
    }
    const obj = entry as Record<string, unknown>;
    const envKeys = Array.isArray(obj.envKeys)
      ? obj.envKeys.map((item) => String(item).trim()).filter(Boolean)
      : [...DEFAULT_OAUTH_ENV_KEYS[key]];
    return {
      configured: Boolean(obj.configured),
      envKeys: envKeys.length > 0 ? envKeys : [...DEFAULT_OAUTH_ENV_KEYS[key]],
    };
  };

  return {
    google: parseEntry('google'),
    facebook: parseEntry('facebook'),
    github: parseEntry('github'),
  };
}

export function normalizeAdminProvidersResponse(raw: Record<string, unknown>): AdminProvidersResponse {
  const rawProviders = Array.isArray(raw.providers)
    ? (raw.providers as Record<string, unknown>[])
    : [];
  return {
    providers: rawProviders.map(normalizeProviderSummary),
    oauth: normalizeOAuthProviders(raw.oauth),
  };
}

export function normalizeProviderKeyRecord(raw: Record<string, unknown>): AdminProviderKeyRecord {
  const source: ProviderKeySource = raw.source === 'env' ? 'env' : 'db';
  const rawStatus = raw.status;
  const status: ProviderKeyStatus =
    rawStatus === 'cooldown' || rawStatus === 'invalid' || rawStatus === 'disabled'
      ? rawStatus
      : 'healthy';
  const toNullableNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const toNullableTimestamp = (value: unknown): number | string | null =>
    value === null || value === undefined || value === '' ? null : toTimestamp(value);

  return {
    id: String(raw.id ?? ''),
    provider: 'gemini',
    label: String(raw.label ?? raw.maskedHint ?? 'Gemini Key'),
    maskedHint: String(raw.maskedHint ?? '****'),
    source,
    enabled: raw.enabled === undefined ? status !== 'disabled' : Boolean(raw.enabled),
    weight: Math.max(1, Math.min(10, Math.round(toNumber(raw.weight, 1)))),
    status,
    cooldownUntil: toNullableTimestamp(raw.cooldownUntil),
    consecutiveErrors: toNumber(raw.consecutiveErrors),
    lastErrorCode: typeof raw.lastErrorCode === 'string' && raw.lastErrorCode ? raw.lastErrorCode : null,
    lastUsedAt: toNullableTimestamp(raw.lastUsedAt),
    lastLatencyMs: toNullableNumber(raw.lastLatencyMs),
    ewmaLatencyMs: toNullableNumber(raw.ewmaLatencyMs),
    totalRequests: toNumber(raw.totalRequests),
    totalErrors: toNumber(raw.totalErrors),
    rpmWindowCount: toNumber(raw.rpmWindowCount),
    createdAt: toTimestamp(raw.createdAt),
    updatedAt: toTimestamp(raw.updatedAt),
  };
}

export function normalizeGeminiKeyPoolResponse(raw: Record<string, unknown>): GeminiKeyPoolResponse {
  const items = Array.isArray(raw.items)
    ? raw.items.map((item) => normalizeProviderKeyRecord(item as Record<string, unknown>))
    : [];
  const rawSummary = (raw.summary ?? {}) as Record<string, unknown>;
  return {
    strategy: normalizeKeyPoolStrategy(raw.strategy),
    summary: {
      total: toNumber(rawSummary.total, items.length),
      active: toNumber(
        rawSummary.active,
        items.filter((k) => k.status === 'healthy' || k.status === 'cooldown').length,
      ),
      healthy: toNumber(rawSummary.healthy, items.filter((k) => k.status === 'healthy').length),
      cooldown: toNumber(rawSummary.cooldown, items.filter((k) => k.status === 'cooldown').length),
      invalid: toNumber(rawSummary.invalid, items.filter((k) => k.status === 'invalid').length),
      disabled: toNumber(rawSummary.disabled, items.filter((k) => k.status === 'disabled').length),
      totalRequests: toNumber(
        rawSummary.totalRequests,
        items.reduce((acc, k) => acc + k.totalRequests, 0),
      ),
      totalErrors: toNumber(
        rawSummary.totalErrors,
        items.reduce((acc, k) => acc + k.totalErrors, 0),
      ),
      avgLatencyMs:
        typeof rawSummary.avgLatencyMs === 'number' && Number.isFinite(rawSummary.avgLatencyMs)
          ? rawSummary.avgLatencyMs
          : null,
    },
    items,
  };
}

export function normalizeGeminiKeyTestResult(raw: Record<string, unknown>): GeminiKeyTestResult {
  return {
    keyId: String(raw.keyId ?? ''),
    ok: Boolean(raw.ok),
    status: String(raw.status ?? (raw.ok ? 'healthy' : 'error')),
    latencyMs: toNumber(raw.latencyMs ?? raw.responseMs),
    checkedAt: toTimestamp(raw.checkedAt),
    summary: String(raw.summary ?? ''),
  };
}

export function normalizeOverviewResponse(
  raw: Record<string, unknown>,
  range: AdminRange,
): OverviewResponse {
  const rawKpis = (raw.kpis ?? {}) as Record<string, unknown>;
  const rawSeries = (raw.series ?? {}) as Record<string, unknown>;
  const rawDefaults = (raw.activeDefaults ?? {}) as Record<string, unknown>;
  const rawErrors = (rawSeries.errorBreakdown ?? {}) as Record<string, unknown>;
  const rawModeShare = (rawSeries.modeShare ?? {}) as Record<string, unknown>;

  const dailyUsage = Array.isArray(rawSeries.dailyUsage)
    ? rawSeries.dailyUsage.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          bucket: String(row.bucket ?? row.date ?? ''),
          activeUsers: toNumber(row.activeUsers),
          lecturesRecorded: toNumber(row.lecturesRecorded),
          aiRequests: toNumber(row.aiRequests),
          audioMinutes: toNumber(row.audioMinutes),
          syncOps: toNumber(row.syncOps),
        };
      })
    : [];

  const usageByModel = Array.isArray(rawSeries.usageByModel)
    ? rawSeries.usageByModel.map((item) => {
        const row = item as Record<string, unknown>;
        const modelId = String(row.modelId ?? row.id ?? 'unknown');
        return {
          modelId,
          displayName: String(row.displayName ?? modelId),
          provider: normalizeProvider(row.provider),
          requests: toNumber(row.requests),
          totalTokens: toNumber(row.totalTokens ?? row.tokens),
          estimatedCostUsd: toNumber(row.estimatedCostUsd),
        };
      })
    : [];

  const storageGrowth = Array.isArray(rawSeries.storageGrowth)
    ? rawSeries.storageGrowth.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          bucket: String(row.bucket ?? row.date ?? ''),
          cumulativeBytes: toNumber(row.cumulativeBytes ?? row.totalBytes),
          addedBytes: toNumber(row.addedBytes),
          objectCount: toNumber(row.objectCount),
        };
      })
    : [];

  const errorTimeline = Array.isArray(rawErrors.timeline)
    ? rawErrors.timeline.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          bucket: String(row.bucket ?? row.date ?? ''),
          rateLimited429: toNumber(row.rateLimited429 ?? row.rateLimited),
          auth401: toNumber(row.auth401 ?? row.authErrors),
          server5xx: toNumber(row.server5xx ?? row.serverErrors),
          client4xx: toNumber(row.client4xx ?? row.clientErrors),
        };
      })
    : [];

  const errorByCode = Array.isArray(rawErrors.byCode)
    ? rawErrors.byCode.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          code: String(row.code ?? 'UNKNOWN'),
          count: toNumber(row.count),
        };
      })
    : [];

  const modeTrend = Array.isArray(rawModeShare.trend)
    ? rawModeShare.trend.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          bucket: String(row.bucket ?? row.date ?? ''),
          hostedRequests: toNumber(row.hostedRequests ?? row.hosted),
          byokSessions: toNumber(row.byokSessions ?? row.byok),
        };
      })
    : [];

  const alerts = Array.isArray(raw.recentAlerts)
    ? raw.recentAlerts.map((item, idx) => {
        const row = item as Record<string, unknown>;
        const rawSev = row.severity;
        const severity: 'info' | 'warning' | 'danger' =
          rawSev === 'danger' || rawSev === 'critical'
            ? 'danger'
            : rawSev === 'warning'
              ? 'warning'
              : 'info';
        return {
          id: String(row.id ?? `alert_${idx}`),
          severity,
          title: String(row.title ?? ''),
          detail: String(row.detail ?? ''),
          route: normalizeRoute(String(row.route ?? '/')),
          metricLabel: typeof row.metricLabel === 'string' ? row.metricLabel : undefined,
        };
      })
    : [];

  return {
    range: (raw.range as AdminRange) ?? range,
    generatedAt: toTimestamp(raw.generatedAt),
    kpis: {
      activeUsers: toNumber(rawKpis.activeUsers),
      totalUsers: toNumber(rawKpis.totalUsers, toNumber(rawKpis.activeUsers)),
      activeUsersDeltaPct: toDelta(rawKpis.activeUsersDeltaPct ?? rawKpis.activeUsers),
      lecturesRecorded: toNumber(rawKpis.lecturesRecorded),
      lecturesDeltaPct: toDelta(rawKpis.lecturesDeltaPct ?? rawKpis.lecturesRecorded),
      aiRequests: toNumber(rawKpis.aiRequests),
      aiRequestsDeltaPct: toDelta(rawKpis.aiRequestsDeltaPct ?? rawKpis.aiRequests),
      estimatedAiCostUsd: toNumber(rawKpis.estimatedAiCostUsd),
      estimatedCostDeltaPct: toDelta(rawKpis.estimatedCostDeltaPct ?? rawKpis.estimatedAiCostUsd),
      totalTokens: toNumber(rawKpis.totalTokens),
      r2StorageBytes: toNumber(rawKpis.r2StorageBytes),
      audioObjectCount: toNumber(rawKpis.audioObjectCount ?? rawKpis.r2ObjectCount),
      orphanAudioCount: toNumber(rawKpis.orphanAudioCount),
      storageDeltaPct: toDelta(rawKpis.storageDeltaPct ?? rawKpis.r2StorageBytes),
      errorRatePct: toNumber(rawKpis.errorRatePct),
      errorRateDeltaPct: toDelta(rawKpis.errorRateDeltaPct ?? rawKpis.errorRatePct),
      p95ResponseMs: toNumber(rawKpis.p95ResponseMs),
      rateLimitedCount: toNumber(rawKpis.rateLimitedCount),
    },
    activeDefaults: {
      fastModelId: String(rawDefaults.fastModelId ?? 'gemini-3.1-flash-lite'),
      deepModelId: String(rawDefaults.deepModelId ?? 'gemini-3.1-flash-lite'),
      enabledModelCount: toNumber(rawDefaults.enabledModelCount, usageByModel.length),
      providerStatus: Array.isArray(rawDefaults.providerStatus)
        ? rawDefaults.providerStatus.map((p) =>
            normalizeProviderSummary(p as Record<string, unknown>),
          )
        : [],
    },
    series: {
      dailyUsage,
      usageByModel,
      storageGrowth,
      errorBreakdown: {
        timeline: errorTimeline,
        byCode: errorByCode,
      },
      modeShare: {
        hostedUsers: toNumber(rawModeShare.hostedUsers),
        byokUsers: toNumber(rawModeShare.byokUsers),
        hybridUsers: toNumber(rawModeShare.hybridUsers),
        hostedRequests: toNumber(rawModeShare.hostedRequests),
        byokReportedSessions: toNumber(rawModeShare.byokReportedSessions),
        trend: modeTrend,
      },
    },
    recentAlerts: alerts,
  };
}

export function normalizeModelTestResult(raw: Record<string, unknown>): ModelTestResult {
  const rawStatus = raw.providerStatus;
  const providerStatus =
    typeof rawStatus === 'number'
      ? rawStatus === 200
        ? '200 OK'
        : `Status ${rawStatus}`
      : String(rawStatus ?? (raw.ok ? '200 OK' : 'Unavailable'));

  const rawSample = raw.sampleTokens;
  let sampleTotalUnits = 0;
  let sampleInputUnits: number | undefined;
  let sampleOutputUnits: number | undefined;
  if (typeof rawSample === 'number' && Number.isFinite(rawSample)) {
    sampleTotalUnits = rawSample;
  } else if (rawSample && typeof rawSample === 'object') {
    const obj = rawSample as Record<string, unknown>;
    sampleInputUnits = toNumber(obj.inputTokens);
    sampleOutputUnits = toNumber(obj.outputTokens);
    sampleTotalUnits = toNumber(obj.totalTokens, sampleInputUnits + sampleOutputUnits);
  }

  return {
    modelId: String(raw.modelId ?? ''),
    ok: Boolean(raw.ok),
    responseMs: toNumber(raw.responseMs),
    providerStatus,
    checkedAt: toTimestamp(raw.checkedAt),
    summary: String(raw.summary ?? ''),
    sampleTotalUnits,
    sampleInputUnits,
    sampleOutputUnits,
  };
}

export function normalizeAdminUser(raw: Record<string, unknown>): AdminUserRecord {
  const rawQuotas = (raw.quotas ?? {}) as Record<string, unknown>;
  const rawUsage = (raw.usage ?? {}) as Record<string, unknown>;
  const id = String(raw.id ?? raw.userId ?? '');
  return {
    id,
    email: String(raw.email ?? ''),
    displayName: String(raw.displayName ?? raw.email ?? ''),
    role: raw.role === 'admin' ? 'admin' : 'user',
    status: raw.status === 'suspended' ? 'suspended' : 'active',
    suspendedReason: typeof raw.suspendedReason === 'string' ? raw.suspendedReason : null,
    accessMode:
      raw.accessMode === 'byok' || raw.accessMode === 'hybrid' ? raw.accessMode : 'hosted',
    quotas: {
      monthlyRequestLimit: toNumber(rawQuotas.monthlyRequestLimit, 2000),
      monthlyTokenLimit: toNumber(rawQuotas.monthlyTokenLimit, 5_000_000),
      r2StorageLimitBytes: toNumber(rawQuotas.r2StorageLimitBytes, 1_073_741_824),
    },
    usage: {
      monthlyRequestsUsed: toNumber(rawUsage.monthlyRequestsUsed),
      monthlyTokensUsed: toNumber(rawUsage.monthlyTokensUsed),
      monthlyCachedTokensUsed: toNumber(
        rawUsage.monthlyCachedTokensUsed ?? rawUsage.monthly_cached_tokens_used,
      ),
      r2StorageUsedBytes: toNumber(rawUsage.r2StorageUsedBytes ?? rawUsage.r2StorageBytesUsed),
      courseCount: toNumber(rawUsage.courseCount ?? rawUsage.coursesCount),
      lectureCount: toNumber(rawUsage.lectureCount ?? rawUsage.lecturesCount),
      estimatedCost30dUsd:
        typeof rawUsage.estimatedCost30dUsd === 'number' ? rawUsage.estimatedCost30dUsd : undefined,
    },
    lastActiveAt:
      raw.lastActiveAt === null || raw.lastActiveAt === undefined
        ? null
        : toTimestamp(raw.lastActiveAt),
    createdAt: toTimestamp(raw.createdAt),
  };
}

export function normalizeAdminCourse(raw: Record<string, unknown>): AdminCourseRow {
  const deletedAt =
    typeof raw.deletedAt === 'number'
      ? raw.deletedAt
      : raw.deleted === true
        ? Date.now()
        : null;
  return {
    id: String(raw.id ?? raw.courseId ?? ''),
    userId: String(raw.userId ?? ''),
    ownerEmail: String(raw.ownerEmail ?? ''),
    title: String(raw.title ?? ''),
    colorHex: normalizeHexColor(raw.colorHex),
    lectureCount: toNumber(raw.lectureCount),
    blockCount: toNumber(raw.blockCount),
    audioBytes: toNumber(raw.audioBytes),
    deletedAt,
    updatedAt: toTimestamp(raw.updatedAt),
  };
}

export function normalizeAdminLecture(raw: Record<string, unknown>): AdminLectureRow {
  const durationMs =
    typeof raw.durationMs === 'number'
      ? raw.durationMs
      : toNumber(raw.durationSec) * 1000;
  const audioRaw = raw.audioObject as Record<string, unknown> | null | undefined;
  return {
    id: String(raw.id ?? raw.lectureId ?? ''),
    courseId: String(raw.courseId ?? ''),
    courseTitle: String(raw.courseTitle ?? ''),
    userId: String(raw.userId ?? ''),
    ownerEmail: String(raw.ownerEmail ?? ''),
    title: String(raw.title ?? ''),
    status: normalizeLectureStatus(raw.status),
    durationMs,
    blockCount: toNumber(raw.blockCount),
    lockedBlockCount: toNumber(raw.lockedBlockCount),
    rebalanceEpoch: toNumber(raw.rebalanceEpoch),
    maxSortKeyLength: toNumber(raw.maxSortKeyLength),
    needsRebalance: Boolean(raw.needsRebalance),
    audioObject:
      audioRaw && typeof audioRaw === 'object'
        ? {
            r2Key: String(audioRaw.r2Key ?? ''),
            sizeBytes: toNumber(audioRaw.sizeBytes),
          }
        : null,
    updatedAt: toTimestamp(raw.updatedAt),
  };
}

export function normalizeAdminAudio(raw: Record<string, unknown>): AdminAudioRow {
  let state: AudioObjectState = 'linked';
  if (raw.state === 'orphan_r2' || raw.state === 'missing_blob' || raw.state === 'linked') {
    state = raw.state;
  } else if (raw.isOrphan === true) {
    state = 'orphan_r2';
  } else if (raw.missingBlob === true) {
    state = 'missing_blob';
  }
  return {
    r2Key: String(raw.r2Key ?? ''),
    userId: typeof raw.userId === 'string' ? raw.userId : null,
    ownerEmail: typeof raw.ownerEmail === 'string' ? raw.ownerEmail : null,
    lectureId: typeof raw.lectureId === 'string' ? raw.lectureId : null,
    lectureTitle: typeof raw.lectureTitle === 'string' ? raw.lectureTitle : null,
    sizeBytes: toNumber(raw.sizeBytes),
    state,
    updatedAt: toTimestamp(raw.updatedAt ?? raw.uploadedAt),
  };
}

export function normalizeSystemConfig(raw: Record<string, unknown>): AdminSystemConfig {
  const rl = (raw.rateLimits ?? {}) as Record<string, unknown>;
  const dq = (raw.defaultUserQuotas ?? {}) as Record<string, unknown>;
  const caps = (raw.uploadCaps ?? {}) as Record<string, unknown>;
  const feat = (raw.features ?? {}) as Record<string, unknown>;

  const mbToBytes = (mb: unknown, fallbackBytes: number) =>
    typeof mb === 'number' && Number.isFinite(mb) ? Math.round(mb * 1024 * 1024) : fallbackBytes;

  return {
    corsAllowedOrigins: Array.isArray(raw.corsAllowedOrigins)
      ? raw.corsAllowedOrigins.map((x) => String(x))
      : [],
    allowedUpstreamHosts: Array.isArray(raw.allowedUpstreamHosts)
      ? raw.allowedUpstreamHosts.map((x) => String(x))
      : [],
    rateLimits: {
      synthesisPerMin: toNumber(rl.synthesisPerMin ?? rl.synthesisPerMinute, 30),
      synthesisPerDay: toNumber(rl.synthesisPerDay, 1000),
      syncOpsPerMin: toNumber(rl.syncOpsPerMin ?? rl.syncOpsPerMinute, 120),
      audioUploadsPerHour: toNumber(rl.audioUploadsPerHour, 60),
      authPerMin: toNumber(rl.authPerMin, 20),
      adminPerMin: toNumber(rl.adminPerMin, 120),
      globalPerMin: toNumber(rl.globalPerMin ?? rl.globalRequestsPerMinute, 600),
    },
    defaultUserQuotas: {
      monthlyRequestLimit: toNumber(dq.monthlyRequestLimit, 2000),
      monthlyTokenLimit: toNumber(dq.monthlyTokenLimit, 5_000_000),
      r2StorageLimitBytes: toNumber(dq.r2StorageLimitBytes, 1_073_741_824),
    },
    uploadCaps: {
      maxAudioUploadBytes:
        typeof caps.maxAudioUploadBytes === 'number'
          ? caps.maxAudioUploadBytes
          : mbToBytes(caps.maxAudioUploadMb, 52_428_800),
      maxSynthesisBodyBytes:
        typeof caps.maxSynthesisBodyBytes === 'number'
          ? caps.maxSynthesisBodyBytes
          : mbToBytes(caps.maxSynthesisAudioMb, 8_388_608),
      maxJsonBodyBytes:
        typeof caps.maxJsonBodyBytes === 'number' ? caps.maxJsonBodyBytes : 1_048_576,
    },
    features: {
      hostedSynthesisEnabled: Boolean(
        feat.hostedSynthesisEnabled ?? feat.hostedModeEnabled ?? true,
      ),
      byokAllowed: Boolean(feat.byokAllowed ?? feat.freePersonalModeEnabled ?? true),
      registrationEnabled: Boolean(feat.registrationEnabled ?? true),
      maintenanceMode: Boolean(feat.maintenanceMode ?? false),
      maintenanceNotice: String(feat.maintenanceNotice ?? ''),
      responseCacheEnabled:
        feat.responseCacheEnabled === undefined ? true : Boolean(feat.responseCacheEnabled),
      responseCacheTtlSec: toNumber(feat.responseCacheTtlSec, 3600),
    },
    providers: Array.isArray(raw.providers)
      ? raw.providers.map((p) => normalizeProviderSummary(p as Record<string, unknown>))
      : [],
    updatedAt: toTimestamp(raw.updatedAt),
  };
}

export function normalizeAuditLogRow(raw: Record<string, unknown>): AdminAuditLogRow {
  const outcome =
    raw.outcome === 'denied' || raw.outcome === 'error' ? raw.outcome : 'success';
  return {
    id: typeof raw.id === 'number' || typeof raw.id === 'string' ? raw.id : String(raw.id ?? ''),
    createdAt: toTimestamp(raw.createdAt ?? raw.timestamp),
    actorId: typeof raw.actorId === 'string' ? raw.actorId : null,
    actorEmail: String(raw.actorEmail ?? ''),
    action: String(raw.action ?? ''),
    targetType: String(raw.targetType ?? ''),
    targetId: String(raw.targetId ?? ''),
    outcome,
    summary: String(raw.summary ?? ''),
    sourceIp: String(raw.sourceIp ?? ''),
    beforeState:
      raw.beforeState && typeof raw.beforeState === 'object'
        ? (raw.beforeState as Record<string, unknown>)
        : null,
    afterState:
      raw.afterState && typeof raw.afterState === 'object'
        ? (raw.afterState as Record<string, unknown>)
        : null,
  };
}

export function normalizeErrorLogRow(raw: Record<string, unknown>): AdminErrorLogRow {
  const rawSev = raw.severity;
  const severity: ErrorSeverity =
    rawSev === 'error'
      ? 'error'
      : rawSev === 'warn' || rawSev === 'warning'
        ? 'warn'
        : 'info';
  return {
    id: typeof raw.id === 'number' || typeof raw.id === 'string' ? raw.id : String(raw.id ?? ''),
    requestId: String(raw.requestId ?? ''),
    createdAt: toTimestamp(raw.createdAt ?? raw.timestamp),
    route: String(raw.route ?? ''),
    statusCode: toNumber(raw.statusCode),
    errorCode: String(raw.errorCode ?? raw.code ?? ''),
    severity,
    modelId: typeof raw.modelId === 'string' ? raw.modelId : null,
    userId: typeof raw.userId === 'string' ? raw.userId : null,
    latencyMs: toNumber(raw.latencyMs ?? raw.responseMs),
    summary: String(raw.summary ?? ''),
  };
}

function normalizeUsageAction(raw: unknown): UsageActionKind {
  if (
    raw === 'ask' ||
    raw === 'polish' ||
    raw === 'rebuild' ||
    raw === 'chunk_synthesis' ||
    raw === 'visual_grounding'
  ) {
    return raw;
  }
  return 'chunk_synthesis';
}

function normalizeUsageRuntimeCounter(raw: unknown): UsageCacheRuntimeCounter {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    hits: toNumber(obj.hits),
    misses: toNumber(obj.misses),
    entries: typeof obj.entries === 'number' ? obj.entries : undefined,
    ttlSec: typeof obj.ttlSec === 'number' ? obj.ttlSec : undefined,
  };
}

function normalizeUsageTimelinePoint(raw: Record<string, unknown>): UsageTimelinePoint {
  const inputTokens = toNumber(raw.inputTokens);
  const outputTokens = toNumber(raw.outputTokens);
  const cachedInputTokens = toNumber(raw.cachedInputTokens ?? raw.cachedTokens);
  const thoughtTokens = toNumber(raw.thoughtTokens);
  const totalTokens = toNumber(raw.totalTokens, inputTokens + outputTokens + thoughtTokens);
  const promptHits = toNumber(raw.promptHits);
  const serverHits = toNumber(raw.serverHits);
  const misses = toNumber(raw.misses);
  const aiRequests = toNumber(raw.aiRequests ?? raw.requests, promptHits + serverHits + misses);
  const hitRatePct = toNumber(
    raw.hitRatePct ?? raw.cacheHitRatePct,
    aiRequests > 0 ? Number((((promptHits + serverHits) / aiRequests) * 100).toFixed(1)) : 0,
  );
  const grossCostUsd = toNumber(raw.grossCostUsd);
  const netCostUsd = toNumber(raw.netCostUsd ?? raw.costUsd ?? raw.estimatedCostUsd);
  const costSavedUsd = toNumber(raw.costSavedUsd, Math.max(0, grossCostUsd - netCostUsd));
  return {
    bucket: String(raw.bucket ?? raw.date ?? ''),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thoughtTokens,
    totalTokens,
    tokensSaved: toNumber(raw.tokensSaved, cachedInputTokens),
    aiRequests,
    promptHits,
    serverHits,
    misses,
    hitRatePct,
    grossCostUsd,
    netCostUsd,
    costSavedUsd,
    syncOps: toNumber(raw.syncOps),
    audioUploadBytes: toNumber(raw.audioUploadBytes),
  };
}

function normalizeUsageModelRow(raw: Record<string, unknown>): UsageModelBreakdownRow {
  const inputTokens = toNumber(raw.inputTokens);
  const outputTokens = toNumber(raw.outputTokens);
  const cachedInputTokens = toNumber(raw.cachedInputTokens ?? raw.cachedTokens);
  const thoughtTokens = toNumber(raw.thoughtTokens);
  const totalTokens = toNumber(raw.totalTokens, inputTokens + outputTokens + thoughtTokens);
  const grossCostUsd = toNumber(raw.grossCostUsd);
  const netCostUsd = toNumber(raw.netCostUsd ?? raw.estimatedCostUsd);
  return {
    modelId: String(raw.modelId ?? raw.id ?? ''),
    displayName: String(raw.displayName ?? raw.modelId ?? ''),
    provider: normalizeProvider(raw.provider),
    requests: toNumber(raw.requests),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thoughtTokens,
    totalTokens,
    tokensSaved: toNumber(raw.tokensSaved, cachedInputTokens),
    hitRatePct: toNumber(raw.hitRatePct ?? raw.cacheHitRatePct),
    grossCostUsd,
    netCostUsd,
    costSavedUsd: toNumber(raw.costSavedUsd, Math.max(0, grossCostUsd - netCostUsd)),
  };
}

function normalizeUsageActionRow(raw: Record<string, unknown>): UsageActionBreakdownRow {
  const inputTokens = toNumber(raw.inputTokens);
  const outputTokens = toNumber(raw.outputTokens);
  const cachedInputTokens = toNumber(raw.cachedInputTokens ?? raw.cachedTokens);
  const thoughtTokens = toNumber(raw.thoughtTokens);
  const totalTokens = toNumber(raw.totalTokens, inputTokens + outputTokens + thoughtTokens);
  const promptHits = toNumber(raw.promptHits);
  const serverHits = toNumber(raw.serverHits);
  const requests = toNumber(raw.requests);
  const grossCostUsd = toNumber(raw.grossCostUsd);
  const netCostUsd = toNumber(raw.netCostUsd ?? raw.estimatedCostUsd);
  return {
    action: normalizeUsageAction(raw.action),
    requests,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thoughtTokens,
    totalTokens,
    tokensSaved: toNumber(raw.tokensSaved, cachedInputTokens),
    promptHits,
    serverHits,
    hitRatePct: toNumber(
      raw.hitRatePct ?? raw.cacheHitRatePct,
      requests > 0 ? Number((((promptHits + serverHits) / requests) * 100).toFixed(1)) : 0,
    ),
    grossCostUsd,
    netCostUsd,
    costSavedUsd: toNumber(raw.costSavedUsd, Math.max(0, grossCostUsd - netCostUsd)),
  };
}

function normalizeUsageCacheFootprint(raw: unknown): UsageUserCacheFootprint {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    activeEntries: toNumber(obj.activeEntries ?? obj.entries),
    totalBytes: toNumber(obj.totalBytes ?? obj.sizeBytes),
    totalHits: toNumber(obj.totalHits ?? obj.hits),
    tokensSaved: toNumber(obj.tokensSaved),
    costSavedUsd: toNumber(obj.costSavedUsd),
  };
}

function normalizeUsagePeriodStats(raw: unknown): UsageUserPeriodStats {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const inputTokens = toNumber(obj.inputTokens);
  const outputTokens = toNumber(obj.outputTokens);
  const cachedInputTokens = toNumber(obj.cachedInputTokens ?? obj.cachedTokens);
  const thoughtTokens = toNumber(obj.thoughtTokens);
  const totalTokens = toNumber(obj.totalTokens, inputTokens + outputTokens + thoughtTokens);
  const promptHits = toNumber(obj.promptHits);
  const serverHits = toNumber(obj.serverHits);
  const misses = toNumber(obj.misses);
  const aiRequests = toNumber(obj.aiRequests ?? obj.requests, promptHits + serverHits + misses);
  const grossCostUsd = toNumber(obj.grossCostUsd);
  const netCostUsd = toNumber(obj.netCostUsd ?? obj.estimatedCostUsd ?? obj.costUsd);
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thoughtTokens,
    totalTokens,
    tokensSaved: toNumber(obj.tokensSaved, cachedInputTokens),
    aiRequests,
    promptHits,
    serverHits,
    misses,
    cacheHitRatePct: toNumber(
      obj.cacheHitRatePct ?? obj.hitRatePct,
      aiRequests > 0 ? Number((((promptHits + serverHits) / aiRequests) * 100).toFixed(1)) : 0,
    ),
    grossCostUsd,
    netCostUsd,
    costSavedUsd: toNumber(obj.costSavedUsd, Math.max(0, grossCostUsd - netCostUsd)),
    syncOps: toNumber(obj.syncOps),
    audioUploadBytes: toNumber(obj.audioUploadBytes),
    errorCount: toNumber(obj.errorCount),
    rateLimitedCount: toNumber(obj.rateLimitedCount),
  };
}

export function normalizeUsageSummaryResponse(
  raw: Record<string, unknown>,
  range: UsageRange,
): UsageSummaryResponse {
  const rawTotals = (raw.totals ?? raw.kpis ?? {}) as Record<string, unknown>;
  const rawCacheHits = (rawTotals.cacheHits ?? {}) as Record<string, unknown>;
  const rawSeries = (raw.series ?? {}) as Record<string, unknown>;
  const rawCache = (raw.cache ?? {}) as Record<string, unknown>;
  const rawRuntime = (rawCache.runtime ?? {}) as Record<string, unknown>;

  const inputTokens = toNumber(rawTotals.inputTokens);
  const outputTokens = toNumber(rawTotals.outputTokens);
  const cachedInputTokens = toNumber(rawTotals.cachedInputTokens ?? rawTotals.cachedTokens);
  const thoughtTokens = toNumber(rawTotals.thoughtTokens);
  const totalTokens = toNumber(rawTotals.totalTokens, inputTokens + outputTokens + thoughtTokens);
  const promptHits = toNumber(rawCacheHits.promptHits ?? rawTotals.promptHits);
  const serverHits = toNumber(rawCacheHits.serverHits ?? rawTotals.serverHits);
  const misses = toNumber(rawCacheHits.misses ?? rawTotals.misses);
  const aiRequests = toNumber(rawTotals.aiRequests ?? rawTotals.requests, promptHits + serverHits + misses);
  const hitRatePct = toNumber(
    rawCacheHits.hitRatePct ?? rawTotals.cacheHitRatePct,
    aiRequests > 0 ? Number((((promptHits + serverHits) / aiRequests) * 100).toFixed(1)) : 0,
  );
  const grossCostUsd = toNumber(rawTotals.grossCostUsd);
  const netCostUsd = toNumber(rawTotals.netCostUsd ?? rawTotals.estimatedAiCostUsd);
  const costSavedUsd = toNumber(rawTotals.costSavedUsd, Math.max(0, grossCostUsd - netCostUsd));
  const savingsPct = toNumber(
    rawTotals.savingsPct,
    grossCostUsd > 0 ? Number(((costSavedUsd / grossCostUsd) * 100).toFixed(1)) : 0,
  );

  return {
    range: (raw.range as UsageRange) ?? range,
    generatedAt: toTimestamp(raw.generatedAt),
    totals: {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      thoughtTokens,
      totalTokens,
      tokensSaved: toNumber(rawTotals.tokensSaved, cachedInputTokens),
      aiRequests,
      cacheHits: {
        promptHits,
        serverHits,
        misses,
        hitRatePct,
      },
      grossCostUsd,
      netCostUsd,
      costSavedUsd,
      savingsPct,
      syncOps: toNumber(rawTotals.syncOps),
      audioUploadBytes: toNumber(rawTotals.audioUploadBytes),
      r2StorageBytes: toNumber(rawTotals.r2StorageBytes),
      errorCount: toNumber(rawTotals.errorCount),
      rateLimitedCount: toNumber(rawTotals.rateLimitedCount),
      p95ResponseMs: toNumber(rawTotals.p95ResponseMs),
    },
    series: {
      timeline: Array.isArray(rawSeries.timeline)
        ? (rawSeries.timeline as Record<string, unknown>[]).map(normalizeUsageTimelinePoint)
        : [],
      byModel: Array.isArray(rawSeries.byModel)
        ? (rawSeries.byModel as Record<string, unknown>[]).map(normalizeUsageModelRow)
        : [],
      byAction: Array.isArray(rawSeries.byAction)
        ? (rawSeries.byAction as Record<string, unknown>[]).map(normalizeUsageActionRow)
        : [],
    },
    cache: {
      enabled: rawCache.enabled === undefined ? true : Boolean(rawCache.enabled),
      ttlSec: toNumber(rawCache.ttlSec, 3600),
      activeEntries: toNumber(rawCache.activeEntries),
      expiredEntries: toNumber(rawCache.expiredEntries),
      totalBytes: toNumber(rawCache.totalBytes),
      totalHits: toNumber(rawCache.totalHits),
      totalCostSavedUsd: toNumber(rawCache.totalCostSavedUsd),
      totalTokensSaved: toNumber(rawCache.totalTokensSaved),
      runtime: {
        systemConfigCache: normalizeUsageRuntimeCounter(rawRuntime.systemConfigCache),
        jwksCache: normalizeUsageRuntimeCounter(rawRuntime.jwksCache),
      },
    },
  };
}

export function normalizeUsageUserRow(raw: Record<string, unknown>): UsageUserLeaderboardRow {
  const rawQuotas = (raw.quotas ?? {}) as Record<string, unknown>;
  const rawMonthly = (raw.monthlyUsage ?? raw.usage ?? {}) as Record<string, unknown>;
  const rawPeriod = (raw.period ?? raw) as Record<string, unknown>;
  const monthlyRequestLimit = toNumber(rawQuotas.monthlyRequestLimit, 2000);
  const monthlyTokenLimit = toNumber(rawQuotas.monthlyTokenLimit, 5_000_000);
  const r2StorageLimitBytes = toNumber(rawQuotas.r2StorageLimitBytes, 1_073_741_824);
  const requestsUsed = toNumber(rawMonthly.requestsUsed ?? rawMonthly.monthlyRequestsUsed);
  const tokensUsed = toNumber(rawMonthly.tokensUsed ?? rawMonthly.monthlyTokensUsed);
  const cachedTokensUsed = toNumber(rawMonthly.cachedTokensUsed ?? rawMonthly.monthlyCachedTokensUsed);
  const r2StorageUsedBytes = toNumber(rawMonthly.r2StorageUsedBytes);
  const computedQuotaPct = Math.round(
    Math.max(
      requestsUsed / Math.max(1, monthlyRequestLimit),
      tokensUsed / Math.max(1, monthlyTokenLimit),
      r2StorageUsedBytes / Math.max(1, r2StorageLimitBytes),
    ) * 100,
  );
  return {
    userId: String(raw.userId ?? raw.id ?? ''),
    email: String(raw.email ?? ''),
    displayName: String(raw.displayName ?? raw.email ?? ''),
    role: raw.role === 'admin' ? 'admin' : 'user',
    status: raw.status === 'suspended' ? 'suspended' : 'active',
    accessMode:
      raw.accessMode === 'byok' || raw.accessMode === 'hybrid' ? raw.accessMode : 'hosted',
    quotas: {
      monthlyRequestLimit,
      monthlyTokenLimit,
      r2StorageLimitBytes,
    },
    monthlyUsage: {
      requestsUsed,
      tokensUsed,
      cachedTokensUsed,
      r2StorageUsedBytes,
      quotaPct: toNumber(rawMonthly.quotaPct ?? raw.quotaPct, computedQuotaPct),
    },
    period: normalizeUsagePeriodStats(rawPeriod),
    cacheFootprint: normalizeUsageCacheFootprint(raw.cacheFootprint),
    lastActiveAt:
      raw.lastActiveAt === null || raw.lastActiveAt === undefined
        ? null
        : toTimestamp(raw.lastActiveAt),
  };
}

export function normalizeUsageUserDetailResponse(
  raw: Record<string, unknown>,
  range: UsageRange,
): UsageUserDetailResponse {
  const rawLectures = Array.isArray(raw.recentLectures)
    ? (raw.recentLectures as Record<string, unknown>[])
    : [];
  return {
    range: (raw.range as UsageRange) ?? range,
    user: normalizeAdminUser((raw.user ?? {}) as Record<string, unknown>),
    period: normalizeUsagePeriodStats(raw.period ?? raw.totals),
    timeline: Array.isArray(raw.timeline)
      ? (raw.timeline as Record<string, unknown>[]).map(normalizeUsageTimelinePoint)
      : [],
    byModel: Array.isArray(raw.byModel)
      ? (raw.byModel as Record<string, unknown>[]).map(normalizeUsageModelRow)
      : [],
    byAction: Array.isArray(raw.byAction)
      ? (raw.byAction as Record<string, unknown>[]).map(normalizeUsageActionRow)
      : [],
    cacheFootprint: normalizeUsageCacheFootprint(raw.cacheFootprint),
    recentLectures: rawLectures.map((row) => {
      const normalized = normalizeAdminLecture(row);
      return {
        id: normalized.id,
        courseTitle: normalized.courseTitle,
        title: normalized.title,
        status: normalized.status,
        durationMs: normalized.durationMs,
        updatedAt: normalized.updatedAt,
      };
    }),
  };
}

export function normalizeCachePurgeResponse(
  raw: Record<string, unknown>,
  fallbackScope: CachePurgeScope,
): CachePurgeResponse {
  const scope: CachePurgeScope =
    raw.scope === 'all' || raw.scope === 'user' || raw.scope === 'expired'
      ? raw.scope
      : fallbackScope;
  return {
    purged: true,
    scope,
    userId: typeof raw.userId === 'string' ? raw.userId : null,
    deletedEntries: toNumber(raw.deletedEntries),
    freedBytes: toNumber(raw.freedBytes),
  };
}

export interface AdminDataSource {
  login(email: string, password: string): Promise<LoginResponse>;
  getMe(): Promise<AdminMeResponse>;
  getOverview(range: AdminRange): Promise<OverviewResponse>;

  listModels(
    filters?: {
      provider?: string;
      enabled?: string;
      tier?: string;
      search?: string;
    },
    signal?: AbortSignal,
  ): Promise<ModelsListResponse>;
  createModel(input: CreateModelInput): Promise<{ model: AdminModelRecord }>;
  updateModel(modelId: string, patch: UpdateModelInput): Promise<{ model: AdminModelRecord }>;
  setDefaultModel(
    modelId: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }>;
  testModel(modelId: string, prompt?: string): Promise<ModelTestResult>;
  deleteModel(modelId: string): Promise<{ deleted: true; id: string }>;

  listUsers(
    filters?: {
      search?: string;
      role?: string;
      status?: string;
      mode?: string;
      sort?: 'createdAt' | 'lastActiveAt' | 'requests' | 'tokens' | 'storage' | 'email';
      order?: 'asc' | 'desc';
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<UsersListResponse>;
  getUserDetail(userId: string): Promise<UserDetailResponse>;
  createUser(input: CreateUserInput): Promise<{ user: AdminUserRecord }>;
  updateUser(userId: string, patch: UpdateUserInput): Promise<{ user: AdminUserRecord }>;
  resetUserQuota(
    userId: string,
    scope: 'requests' | 'tokens' | 'all',
    reason?: string,
  ): Promise<{ user: AdminUserRecord; resetAt: number | string }>;
  revokeUserSessions(userId: string): Promise<RevokeUserSessionsResponse>;
  deleteUser(
    userId: string,
    purgeAudio: boolean,
  ): Promise<{ deleted: true; userId: string; purgedAudioObjects: number }>;

  listCourses(
    filters?: {
      userId?: string;
      search?: string;
      includeDeleted?: boolean;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }>;
  deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{
    deleted: true;
    deletedLectures: number;
    deletedAudioObjects: number;
    freedBytes: number;
  }>;

  listLectures(
    filters?: {
      userId?: string;
      courseId?: string;
      status?: LectureStatus;
      hasAudio?: boolean;
      needsRebalance?: boolean;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }>;
  rebalanceLecture(
    userId: string,
    lectureId: string,
  ): Promise<{
    lectureId: string;
    userId: string;
    rebalanceEpoch: number;
    serverSeq: number;
    updatedCount: number;
  }>;
  deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ deleted: true; audioOnly: boolean; freedBytes: number }>;

  listAudio(
    filters?: {
      orphansOnly?: boolean;
      userId?: string;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<AudioListResponse>;
  cleanupOrphanAudio(dryRun: boolean, r2Keys?: string[]): Promise<OrphanCleanupResponse>;
  deleteAudioObject(r2Key: string): Promise<{ deleted: true; r2Key: string; freedBytes: number }>;

  getSystemConfig(): Promise<AdminSystemConfig>;
  updateSystemConfig(patch: SystemConfigPatch): Promise<{ config: AdminSystemConfig }>;
  getProviders(signal?: AbortSignal): Promise<AdminProvidersResponse>;
  runProviderHealthCheck(providerId: 'gemini' | 'openai'): Promise<ProviderHealthCheckResult>;

  listGeminiKeys(signal?: AbortSignal): Promise<GeminiKeyPoolResponse>;
  addGeminiKeys(keys: AddGeminiKeyEntry[]): Promise<AddGeminiKeysResponse>;
  updateGeminiKey(keyId: string, patch: UpdateGeminiKeyPatch): Promise<{ key: AdminProviderKeyRecord }>;
  testGeminiKey(keyId: string): Promise<GeminiKeyTestResult>;
  deleteGeminiKey(keyId: string): Promise<{ deleted: true; id: string }>;
  updateGeminiKeyStrategy(strategy: KeyPoolStrategy): Promise<{ strategy: KeyPoolStrategy }>;

  listAuditLogs(
    filters?: {
      action?: string;
      actorId?: string;
      targetType?: string;
      outcome?: string;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }>;
  listErrorLogs(
    filters?: {
      search?: string;
      code?: string;
      route?: string;
      severity?: ErrorSeverity;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminErrorLogRow[]; pagination: PaginationMeta }>;

  getUsageSummary(range: UsageRange, signal?: AbortSignal): Promise<UsageSummaryResponse>;
  listUsageUsers(
    filters?: {
      range?: UsageRange;
      search?: string;
      mode?: string;
      quotaStatus?: UsageQuotaStatusFilter;
      sort?: UsageUsersSort;
      order?: 'asc' | 'desc';
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<UsageUsersListResponse>;
  exportUsageUsersCsv(filters?: {
    range?: UsageRange;
    search?: string;
    mode?: string;
    quotaStatus?: UsageQuotaStatusFilter;
    sort?: UsageUsersSort;
    order?: 'asc' | 'desc';
  }): Promise<string>;
  getUsageUserDetail(
    userId: string,
    range: UsageRange,
    signal?: AbortSignal,
  ): Promise<UsageUserDetailResponse>;
  purgeCache(scope: CachePurgeScope, userId?: string): Promise<CachePurgeResponse>;
}

export class AdminApiClient implements AdminDataSource {
  private readonly baseUrl: string;
  private readonly getAuthCredential: () => string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly onRefreshSession?: () => Promise<string | null>;
  private readonly onUnauthorized?: () => void;
  private pendingRefresh: Promise<string | null> | null = null;

  constructor(options: AdminApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.getAuthCredential = options.getAuthCredential;
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.onRefreshSession = options.onRefreshSession;
    this.onUnauthorized = options.onUnauthorized;
  }

  private async tryRefreshOnce(): Promise<string | null> {
    if (!this.onRefreshSession) return null;
    if (!this.pendingRefresh) {
      this.pendingRefresh = this.onRefreshSession().finally(() => {
        this.pendingRefresh = null;
      });
    }
    return this.pendingRefresh;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    requireAuth = true,
    signal?: AbortSignal,
    allowRefreshRetry = true,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (requireAuth) {
      const credential = this.getAuthCredential();
      if (credential) {
        headers.Authorization = `Bearer ${credential}`;
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw err;
      }
      throw new AdminApiError(
        0,
        'NETWORK_UNREACHABLE',
        'Could not reach the Keyleaf server. Check the server address or try Preview Mode.',
      );
    }

    if (response.status === 401 && requireAuth && allowRefreshRetry && !path.startsWith('/v1/auth/')) {
      const refreshed = await this.tryRefreshOnce();
      if (refreshed) {
        return this.request<T>(method, path, body, requireAuth, signal, false);
      }
    }

    let parsed: unknown = null;
    const text = await response.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      if (response.status === 401 && requireAuth && !path.startsWith('/v1/auth/')) {
        this.onUnauthorized?.();
      }
      const errEnvelope = (
        parsed as { error?: { code?: string; userMessage?: string; message?: string } } | null
      )?.error;
      const code = errEnvelope?.code ?? `HTTP_${response.status}`;
      const message =
        errEnvelope?.userMessage ??
        errEnvelope?.message ??
        (response.status === 401
          ? 'Sign-in session expired or not recognized.'
          : response.status === 403
            ? 'Administrator access is required for this area.'
            : 'The server could not complete this request.');
      throw new AdminApiError(response.status, code, message);
    }

    return parsed as T;
  }

  async login(email: string, password: string): Promise<LoginResponse> {
    const res = await this.request<Record<string, unknown>>(
      'POST',
      '/v1/auth/login',
      { email, password },
      false,
    );
    const accessToken = String(res.accessToken ?? res.token ?? '');
    if (!accessToken) {
      throw new AdminApiError(
        500,
        'INVALID_AUTH_RESPONSE',
        'Server sign-in response was incomplete.',
      );
    }
    return {
      accessToken,
      refreshToken: typeof res.refreshToken === 'string' ? res.refreshToken : undefined,
      user: res.user as LoginResponse['user'],
    };
  }

  async refreshSession(refreshToken: string): Promise<LoginResponse> {
    const res = await this.request<Record<string, unknown>>(
      'POST',
      '/v1/auth/refresh',
      { refreshToken },
      false,
      undefined,
      false,
    );
    const accessToken = String(res.accessToken ?? res.token ?? '');
    if (!accessToken) {
      throw new AdminApiError(
        401,
        'AUTH_REQUIRED',
        'Sign-in session expired or not recognized.',
      );
    }
    return {
      accessToken,
      refreshToken: typeof res.refreshToken === 'string' ? res.refreshToken : undefined,
      user: res.user as LoginResponse['user'],
    };
  }

  async logout(refreshToken?: string): Promise<void> {
    await this.request<unknown>(
      'POST',
      '/v1/auth/logout',
      refreshToken ? { refreshToken } : {},
      true,
      undefined,
      false,
    );
  }

  getMe(): Promise<AdminMeResponse> {
    return this.request<AdminMeResponse>('GET', '/v1/admin/me');
  }

  async getOverview(range: AdminRange): Promise<OverviewResponse> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/admin/overview${buildQuery({ range })}`,
    );
    return normalizeOverviewResponse(raw, range);
  }

  listModels(
    filters?: {
      provider?: string;
      enabled?: string;
      tier?: string;
      search?: string;
    },
    signal?: AbortSignal,
  ): Promise<ModelsListResponse> {
    return this.request<ModelsListResponse>(
      'GET',
      `/v1/admin/models${buildQuery({
        provider: filters?.provider,
        enabled: filters?.enabled,
        tier: filters?.tier,
        search: filters?.search,
      })}`,
      undefined,
      true,
      signal,
    );
  }

  createModel(input: CreateModelInput): Promise<{ model: AdminModelRecord }> {
    return this.request<{ model: AdminModelRecord }>('POST', '/v1/admin/models', input);
  }

  updateModel(modelId: string, patch: UpdateModelInput): Promise<{ model: AdminModelRecord }> {
    return this.request<{ model: AdminModelRecord }>(
      'PATCH',
      `/v1/admin/models/${encodeURIComponent(modelId)}`,
      patch,
    );
  }

  setDefaultModel(
    modelId: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }> {
    return this.request('POST', `/v1/admin/models/${encodeURIComponent(modelId)}/set-default`, {
      slot,
    });
  }

  async testModel(modelId: string, prompt?: string): Promise<ModelTestResult> {
    const raw = await this.request<Record<string, unknown>>(
      'POST',
      `/v1/admin/models/${encodeURIComponent(modelId)}/test`,
      prompt ? { prompt } : {},
    );
    return normalizeModelTestResult(raw);
  }

  deleteModel(modelId: string): Promise<{ deleted: true; id: string }> {
    return this.request('DELETE', `/v1/admin/models/${encodeURIComponent(modelId)}`);
  }

  async listUsers(
    filters?: {
      search?: string;
      role?: string;
      status?: string;
      mode?: string;
      sort?: 'createdAt' | 'lastActiveAt' | 'requests' | 'tokens' | 'storage' | 'email';
      order?: 'asc' | 'desc';
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<UsersListResponse> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      pagination: PaginationMeta;
      summary: UsersListResponse['summary'];
    }>('GET', `/v1/admin/users${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeAdminUser),
      pagination: raw.pagination,
      summary: raw.summary,
    };
  }

  async getUserDetail(userId: string): Promise<UserDetailResponse> {
    const raw = await this.request<{
      user: Record<string, unknown>;
      dailyUsage30d?: Array<Record<string, unknown>>;
      recentLectures?: Array<Record<string, unknown>>;
    }>('GET', `/v1/admin/users/${encodeURIComponent(userId)}`);
    return {
      user: normalizeAdminUser(raw.user ?? {}),
      dailyUsage30d: (raw.dailyUsage30d ?? []).map((row) => ({
        bucket: String(row.bucket ?? row.date ?? ''),
        requests: toNumber(row.requests),
        tokens: toNumber(row.tokens),
        costUsd: typeof row.costUsd === 'number' ? row.costUsd : undefined,
      })),
      recentLectures: (raw.recentLectures ?? []).map((row) => {
        const normalized = normalizeAdminLecture(row);
        return {
          id: normalized.id,
          courseTitle: normalized.courseTitle,
          title: normalized.title,
          status: normalized.status,
          durationMs: normalized.durationMs,
          updatedAt: normalized.updatedAt,
        };
      }),
    };
  }

  async createUser(input: CreateUserInput): Promise<{ user: AdminUserRecord }> {
    const raw = await this.request<{ user: Record<string, unknown> }>(
      'POST',
      '/v1/admin/users',
      input,
    );
    return { user: normalizeAdminUser(raw.user ?? {}) };
  }

  async updateUser(userId: string, patch: UpdateUserInput): Promise<{ user: AdminUserRecord }> {
    const raw = await this.request<{ user: Record<string, unknown> }>(
      'PATCH',
      `/v1/admin/users/${encodeURIComponent(userId)}`,
      patch,
    );
    return { user: normalizeAdminUser(raw.user ?? {}) };
  }

  async resetUserQuota(
    userId: string,
    scope: 'requests' | 'tokens' | 'all',
    reason?: string,
  ): Promise<{ user: AdminUserRecord; resetAt: number | string }> {
    const raw = await this.request<{ user: Record<string, unknown>; resetAt: number | string }>(
      'POST',
      `/v1/admin/users/${encodeURIComponent(userId)}/reset-quota`,
      { scope, reason },
    );
    return {
      user: normalizeAdminUser(raw.user ?? {}),
      resetAt: raw.resetAt,
    };
  }

  async revokeUserSessions(userId: string): Promise<RevokeUserSessionsResponse> {
    const raw = await this.request<{ revoked?: boolean; userId?: string; revokedCount?: number }>(
      'POST',
      `/v1/admin/users/${encodeURIComponent(userId)}/revoke-sessions`,
      {},
    );
    return {
      revoked: true,
      userId: String(raw.userId ?? userId),
      revokedCount: toNumber(raw.revokedCount),
    };
  }

  deleteUser(
    userId: string,
    purgeAudio: boolean,
  ): Promise<{ deleted: true; userId: string; purgedAudioObjects: number }> {
    return this.request(
      'DELETE',
      `/v1/admin/users/${encodeURIComponent(userId)}${buildQuery({ purgeAudio })}`,
    );
  }

  async listCourses(
    filters?: {
      userId?: string;
      search?: string;
      includeDeleted?: boolean;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      pagination: PaginationMeta;
    }>('GET', `/v1/admin/content/courses${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeAdminCourse),
      pagination: raw.pagination,
    };
  }

  deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{
    deleted: true;
    deletedLectures: number;
    deletedAudioObjects: number;
    freedBytes: number;
  }> {
    return this.request(
      'DELETE',
      `/v1/admin/content/courses/${encodeURIComponent(userId)}/${encodeURIComponent(courseId)}`,
    );
  }

  async listLectures(
    filters?: {
      userId?: string;
      courseId?: string;
      status?: LectureStatus;
      hasAudio?: boolean;
      needsRebalance?: boolean;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      pagination: PaginationMeta;
    }>('GET', `/v1/admin/content/lectures${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeAdminLecture),
      pagination: raw.pagination,
    };
  }

  rebalanceLecture(
    userId: string,
    lectureId: string,
  ): Promise<{
    lectureId: string;
    userId: string;
    rebalanceEpoch: number;
    serverSeq: number;
    updatedCount: number;
  }> {
    return this.request(
      'POST',
      `/v1/admin/content/lectures/${encodeURIComponent(userId)}/${encodeURIComponent(lectureId)}/rebalance`,
      {},
    );
  }

  deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ deleted: true; audioOnly: boolean; freedBytes: number }> {
    return this.request(
      'DELETE',
      `/v1/admin/content/lectures/${encodeURIComponent(userId)}/${encodeURIComponent(lectureId)}${buildQuery({ audioOnly })}`,
    );
  }

  async listAudio(
    filters?: {
      orphansOnly?: boolean;
      userId?: string;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<AudioListResponse> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      summary: AudioListResponse['summary'];
      pagination: PaginationMeta;
    }>('GET', `/v1/admin/content/audio${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeAdminAudio),
      summary: raw.summary,
      pagination: raw.pagination,
    };
  }

  cleanupOrphanAudio(dryRun: boolean, r2Keys?: string[]): Promise<OrphanCleanupResponse> {
    return this.request<OrphanCleanupResponse>('POST', '/v1/admin/content/audio/cleanup-orphans', {
      dryRun,
      r2Keys,
    });
  }

  deleteAudioObject(r2Key: string): Promise<{ deleted: true; r2Key: string; freedBytes: number }> {
    return this.request('POST', '/v1/admin/content/audio/delete', { r2Key });
  }

  async getSystemConfig(): Promise<AdminSystemConfig> {
    const raw = await this.request<Record<string, unknown>>('GET', '/v1/admin/system/config');
    return normalizeSystemConfig(raw);
  }

  async updateSystemConfig(patch: SystemConfigPatch): Promise<{ config: AdminSystemConfig }> {
    const raw = await this.request<{ config?: Record<string, unknown> } & Record<string, unknown>>(
      'PATCH',
      '/v1/admin/system/config',
      patch,
    );
    const payload = (raw.config ?? raw) as Record<string, unknown>;
    return { config: normalizeSystemConfig(payload) };
  }

  async getProviders(signal?: AbortSignal): Promise<AdminProvidersResponse> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      '/v1/admin/providers',
      undefined,
      true,
      signal,
    );
    return normalizeAdminProvidersResponse(raw);
  }

  runProviderHealthCheck(providerId: 'gemini' | 'openai'): Promise<ProviderHealthCheckResult> {
    return this.request<ProviderHealthCheckResult>(
      'POST',
      `/v1/admin/system/providers/${encodeURIComponent(providerId)}/health-check`,
      {},
    );
  }

  async listGeminiKeys(signal?: AbortSignal): Promise<GeminiKeyPoolResponse> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      '/v1/admin/providers/gemini/keys',
      undefined,
      true,
      signal,
    );
    return normalizeGeminiKeyPoolResponse(raw);
  }

  async addGeminiKeys(keys: AddGeminiKeyEntry[]): Promise<AddGeminiKeysResponse> {
    const payload = keys.length === 1 ? keys[0] : { keys };
    const raw = await this.request<{
      created?: Record<string, unknown>[];
      skippedDuplicates?: number;
    }>('POST', '/v1/admin/providers/gemini/keys', payload);
    return {
      created: Array.isArray(raw.created) ? raw.created.map(normalizeProviderKeyRecord) : [],
      skippedDuplicates: toNumber(raw.skippedDuplicates),
    };
  }

  async updateGeminiKey(
    keyId: string,
    patch: UpdateGeminiKeyPatch,
  ): Promise<{ key: AdminProviderKeyRecord }> {
    const raw = await this.request<{ key?: Record<string, unknown> } & Record<string, unknown>>(
      'PATCH',
      `/v1/admin/providers/gemini/keys/${encodeURIComponent(keyId)}`,
      patch,
    );
    return { key: normalizeProviderKeyRecord((raw.key ?? raw) as Record<string, unknown>) };
  }

  async testGeminiKey(keyId: string): Promise<GeminiKeyTestResult> {
    const raw = await this.request<Record<string, unknown>>(
      'POST',
      `/v1/admin/providers/gemini/keys/${encodeURIComponent(keyId)}/test`,
      {},
    );
    return normalizeGeminiKeyTestResult(raw);
  }

  deleteGeminiKey(keyId: string): Promise<{ deleted: true; id: string }> {
    return this.request('DELETE', `/v1/admin/providers/gemini/keys/${encodeURIComponent(keyId)}`);
  }

  async updateGeminiKeyStrategy(strategy: KeyPoolStrategy): Promise<{ strategy: KeyPoolStrategy }> {
    const raw = await this.request<{ strategy?: string }>(
      'PATCH',
      '/v1/admin/providers/gemini/strategy',
      { strategy },
    );
    return { strategy: normalizeKeyPoolStrategy(raw.strategy ?? strategy) };
  }

  async listAuditLogs(
    filters?: {
      action?: string;
      actorId?: string;
      targetType?: string;
      outcome?: string;
      search?: string;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      pagination: PaginationMeta;
    }>('GET', `/v1/admin/audit-logs${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeAuditLogRow),
      pagination: raw.pagination,
    };
  }

  async listErrorLogs(
    filters?: {
      search?: string;
      code?: string;
      route?: string;
      severity?: ErrorSeverity;
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ items: AdminErrorLogRow[]; pagination: PaginationMeta }> {
    const raw = await this.request<{
      items: Record<string, unknown>[];
      pagination: PaginationMeta;
    }>('GET', `/v1/admin/errors${buildQuery(filters ?? {})}`, undefined, true, signal);
    return {
      items: (raw.items ?? []).map(normalizeErrorLogRow),
      pagination: raw.pagination,
    };
  }

  async getUsageSummary(range: UsageRange, signal?: AbortSignal): Promise<UsageSummaryResponse> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/admin/usage/summary${buildQuery({ range })}`,
      undefined,
      true,
      signal,
    );
    return normalizeUsageSummaryResponse(raw, range);
  }

  async listUsageUsers(
    filters?: {
      range?: UsageRange;
      search?: string;
      mode?: string;
      quotaStatus?: UsageQuotaStatusFilter;
      sort?: UsageUsersSort;
      order?: 'asc' | 'desc';
      page?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ): Promise<UsageUsersListResponse> {
    const range = filters?.range ?? '30d';
    const raw = await this.request<{
      range?: UsageRange;
      items?: Record<string, unknown>[];
      pagination?: PaginationMeta;
    }>(
      'GET',
      `/v1/admin/usage/users${buildQuery({
        range,
        search: filters?.search,
        mode: filters?.mode,
        quotaStatus: filters?.quotaStatus === 'all' ? undefined : filters?.quotaStatus,
        sort: filters?.sort,
        order: filters?.order,
        page: filters?.page,
        pageSize: filters?.pageSize,
      })}`,
      undefined,
      true,
      signal,
    );
    const items = Array.isArray(raw.items) ? raw.items.map(normalizeUsageUserRow) : [];
    return {
      range: raw.range ?? range,
      items,
      pagination: raw.pagination ?? { page: 1, pageSize: 25, total: items.length, totalPages: 1 },
    };
  }

  async exportUsageUsersCsv(
    filters?: {
      range?: UsageRange;
      search?: string;
      mode?: string;
      quotaStatus?: UsageQuotaStatusFilter;
      sort?: UsageUsersSort;
      order?: 'asc' | 'desc';
    },
    allowRefreshRetry = true,
  ): Promise<string> {
    const path = `/v1/admin/usage/users${buildQuery({
      range: filters?.range ?? '30d',
      search: filters?.search,
      mode: filters?.mode,
      quotaStatus: filters?.quotaStatus === 'all' ? undefined : filters?.quotaStatus,
      sort: filters?.sort,
      order: filters?.order,
      format: 'csv',
    })}`;
    const headers: Record<string, string> = { Accept: 'text/csv' };
    const credential = this.getAuthCredential();
    if (credential) headers.Authorization = `Bearer ${credential}`;
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { method: 'GET', headers });
    if (response.status === 401 && allowRefreshRetry) {
      const refreshed = await this.tryRefreshOnce();
      if (refreshed) return this.exportUsageUsersCsv(filters, false);
    }
    if (!response.ok) {
      throw new AdminApiError(
        response.status,
        `HTTP_${response.status}`,
        'Could not export usage CSV from the server.',
      );
    }
    return response.text();
  }

  async getUsageUserDetail(
    userId: string,
    range: UsageRange,
    signal?: AbortSignal,
  ): Promise<UsageUserDetailResponse> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/admin/usage/users/${encodeURIComponent(userId)}${buildQuery({ range })}`,
      undefined,
      true,
      signal,
    );
    return normalizeUsageUserDetailResponse(raw, range);
  }

  async purgeCache(scope: CachePurgeScope, userId?: string): Promise<CachePurgeResponse> {
    const raw = await this.request<Record<string, unknown>>('POST', '/v1/admin/cache/purge', {
      scope,
      ...(userId ? { userId } : {}),
    });
    return normalizeCachePurgeResponse(raw, scope);
  }
}
