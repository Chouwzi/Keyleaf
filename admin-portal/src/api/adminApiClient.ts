import type {
  AdminAudioRow,
  AdminAuditLogRow,
  AdminCourseRow,
  AdminErrorLogRow,
  AdminLectureRow,
  AdminMeResponse,
  AdminModelRecord,
  AdminRange,
  AdminSystemConfig,
  AdminUserRecord,
  AudioListResponse,
  CreateModelInput,
  CreateUserInput,
  LoginResponse,
  ModelsListResponse,
  ModelTestResult,
  OrphanCleanupResponse,
  OverviewResponse,
  PaginationMeta,
  ProviderHealthCheckResult,
  SystemConfigPatch,
  UpdateModelInput,
  UpdateUserInput,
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
  return raw.trim().replace(/\/+$/, '');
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

export function normalizeOverviewResponse(raw: Record<string, unknown>, range: AdminRange): OverviewResponse {
  const rawKpis = (raw.kpis ?? {}) as Record<string, unknown>;
  const rawSeries = (raw.series ?? {}) as Record<string, unknown>;
  const rawDefaults = (raw.activeDefaults ?? {}) as Record<string, unknown>;
  const rawErrors = (rawSeries.errorBreakdown ?? {}) as Record<string, unknown>;
  const rawModeShare = (rawSeries.modeShare ?? {}) as Record<string, unknown>;

  const dailyUsage = Array.isArray(rawSeries.dailyUsage)
    ? rawSeries.dailyUsage.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          date: String(row.date ?? ''),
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
          provider: (row.provider as 'gemini' | 'openai_transcriptions' | 'openai_audio_chat') ?? 'gemini',
          requests: toNumber(row.requests),
          tokens: toNumber(row.tokens),
          estimatedCostUsd: toNumber(row.estimatedCostUsd),
        };
      })
    : [];

  const storageGrowth = Array.isArray(rawSeries.storageGrowth)
    ? rawSeries.storageGrowth.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          date: String(row.date ?? ''),
          totalBytes: toNumber(row.totalBytes),
          addedBytes: toNumber(row.addedBytes),
          objectCount: toNumber(row.objectCount),
        };
      })
    : [];

  const errorTimeline = Array.isArray(rawErrors.timeline)
    ? rawErrors.timeline.map((item) => {
        const row = item as Record<string, unknown>;
        return {
          date: String(row.date ?? ''),
          rateLimited: toNumber(row.rateLimited),
          authErrors: toNumber(row.authErrors),
          serverErrors: toNumber(row.serverErrors),
          clientErrors: toNumber(row.clientErrors),
        };
      })
    : [];

  const errorByCode = Array.isArray(rawErrors.byCode)
    ? rawErrors.byCode.map((item) => {
        const row = item as Record<string, unknown>;
        const code = String(row.code ?? 'UNKNOWN');
        return {
          code,
          label: String(row.label ?? code),
          count: toNumber(row.count),
        };
      })
    : [];

  return {
    range: (raw.range as AdminRange) ?? range,
    generatedAt: String(raw.generatedAt ?? new Date().toISOString()),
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
      r2ObjectCount: toNumber(rawKpis.r2ObjectCount),
      orphanAudioCount: toNumber(rawKpis.orphanAudioCount),
      storageDeltaPct: toDelta(rawKpis.storageDeltaPct ?? rawKpis.r2StorageBytes),
      errorRatePct: toNumber(rawKpis.errorRatePct),
      errorRateDeltaPct: toDelta(rawKpis.errorRateDeltaPct ?? rawKpis.errorRatePct),
      p95ResponseMs: toNumber(rawKpis.p95ResponseMs),
      rateLimitedCount: toNumber(rawKpis.rateLimitedCount),
    },
    activeDefaults: {
      fastModelId: String(rawDefaults.fastModelId ?? 'gemini-flash-lite-latest'),
      deepModelId: String(rawDefaults.deepModelId ?? 'gemini-flash-lite-latest'),
      enabledModelCount: toNumber(rawDefaults.enabledModelCount, usageByModel.length),
      providerStatus: Array.isArray(rawDefaults.providerStatus)
        ? (rawDefaults.providerStatus as OverviewResponse['activeDefaults']['providerStatus'])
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
        trend: Array.isArray(rawModeShare.trend)
          ? (rawModeShare.trend as ModeShareDataTrend)
          : [],
      },
    },
    recentAlerts: Array.isArray(raw.recentAlerts)
      ? (raw.recentAlerts as OverviewResponse['recentAlerts'])
      : [],
  };
}

type ModeShareDataTrend = Array<{ date: string; hosted: number; byok: number }>;

export interface AdminDataSource {
  login(email: string, password: string): Promise<LoginResponse>;
  getMe(): Promise<AdminMeResponse>;
  getOverview(range: AdminRange): Promise<OverviewResponse>;

  listModels(filters?: {
    provider?: string;
    enabled?: string;
    tier?: string;
    search?: string;
  }): Promise<ModelsListResponse>;
  createModel(input: CreateModelInput): Promise<{ model: AdminModelRecord }>;
  updateModel(modelId: string, patch: UpdateModelInput): Promise<{ model: AdminModelRecord }>;
  setDefaultModel(
    modelId: string,
    slot: 'fast' | 'deep' | 'both',
  ): Promise<{ defaultFastModelId: string; defaultDeepModelId: string; model: AdminModelRecord }>;
  testModel(modelId: string, prompt?: string): Promise<ModelTestResult>;
  deleteModel(modelId: string): Promise<{ deleted: true; id: string }>;

  listUsers(filters?: {
    search?: string;
    role?: string;
    status?: string;
    mode?: string;
    sort?: string;
    order?: string;
    page?: number;
    pageSize?: number;
  }): Promise<UsersListResponse>;
  getUserDetail(userId: string): Promise<UserDetailResponse>;
  createUser(input: CreateUserInput): Promise<{ user: AdminUserRecord }>;
  updateUser(userId: string, patch: UpdateUserInput): Promise<{ user: AdminUserRecord }>;
  resetUserQuota(
    userId: string,
    scope: 'requests' | 'tokens' | 'all',
    reason?: string,
  ): Promise<{ user: AdminUserRecord; resetAt: string }>;
  deleteUser(
    userId: string,
    purgeAudio: boolean,
  ): Promise<{ deleted: true; userId: string; purgedAudioObjects: number }>;

  listCourses(filters?: {
    userId?: string;
    search?: string;
    includeDeleted?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }>;
  deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{ deleted: true; deletedLectures: number; deletedAudioObjects: number; freedBytes: number }>;

  listLectures(filters?: {
    userId?: string;
    courseId?: string;
    status?: string;
    hasAudio?: boolean;
    needsRebalance?: boolean;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }>;
  rebalanceLecture(
    userId: string,
    lectureId: string,
  ): Promise<{ lectureId: string; userId: string; rebalanceEpoch: number; serverSeq: number; updatedCount: number }>;
  deleteLecture(
    userId: string,
    lectureId: string,
    audioOnly: boolean,
  ): Promise<{ deleted: true; audioOnly: boolean; freedBytes: number }>;

  listAudio(filters?: {
    orphansOnly?: boolean;
    userId?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<AudioListResponse>;
  cleanupOrphanAudio(dryRun: boolean, r2Keys?: string[]): Promise<OrphanCleanupResponse>;
  deleteAudioObject(r2Key: string): Promise<{ deleted: true; r2Key: string; freedBytes: number }>;

  getSystemConfig(): Promise<AdminSystemConfig>;
  updateSystemConfig(patch: SystemConfigPatch): Promise<{ config: AdminSystemConfig }>;
  runProviderHealthCheck(providerId: 'gemini' | 'openai'): Promise<ProviderHealthCheckResult>;

  listAuditLogs(filters?: {
    action?: string;
    actorId?: string;
    targetType?: string;
    outcome?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }>;
  listErrorLogs(filters?: {
    code?: string;
    route?: string;
    severity?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminErrorLogRow[]; pagination: PaginationMeta }>;
}

export class AdminApiClient implements AdminDataSource {
  private readonly baseUrl: string;
  private readonly getAuthCredential: () => string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AdminApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.getAuthCredential = options.getAuthCredential;
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    requireAuth = true,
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
      });
    } catch {
      throw new AdminApiError(
        0,
        'NETWORK_UNREACHABLE',
        'Could not reach the Keyleaf server. Check the server address or try Preview Mode.',
      );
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
      const errEnvelope = (parsed as { error?: { code?: string; userMessage?: string; message?: string } } | null)
        ?.error;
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
      throw new AdminApiError(500, 'INVALID_AUTH_RESPONSE', 'Server sign-in response was incomplete.');
    }
    return {
      accessToken,
      refreshToken: typeof res.refreshToken === 'string' ? res.refreshToken : undefined,
      user: res.user as LoginResponse['user'],
    };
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

  listModels(filters?: {
    provider?: string;
    enabled?: string;
    tier?: string;
    search?: string;
  }): Promise<ModelsListResponse> {
    return this.request<ModelsListResponse>(
      'GET',
      `/v1/admin/models${buildQuery({
        provider: filters?.provider,
        enabled: filters?.enabled,
        tier: filters?.tier,
        search: filters?.search,
      })}`,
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

  testModel(modelId: string, prompt?: string): Promise<ModelTestResult> {
    return this.request<ModelTestResult>(
      'POST',
      `/v1/admin/models/${encodeURIComponent(modelId)}/test`,
      prompt ? { prompt } : {},
    );
  }

  deleteModel(modelId: string): Promise<{ deleted: true; id: string }> {
    return this.request('DELETE', `/v1/admin/models/${encodeURIComponent(modelId)}`);
  }

  listUsers(filters?: {
    search?: string;
    role?: string;
    status?: string;
    mode?: string;
    sort?: string;
    order?: string;
    page?: number;
    pageSize?: number;
  }): Promise<UsersListResponse> {
    return this.request<UsersListResponse>('GET', `/v1/admin/users${buildQuery(filters ?? {})}`);
  }

  getUserDetail(userId: string): Promise<UserDetailResponse> {
    return this.request<UserDetailResponse>(
      'GET',
      `/v1/admin/users/${encodeURIComponent(userId)}`,
    );
  }

  createUser(input: CreateUserInput): Promise<{ user: AdminUserRecord }> {
    return this.request<{ user: AdminUserRecord }>('POST', '/v1/admin/users', input);
  }

  updateUser(userId: string, patch: UpdateUserInput): Promise<{ user: AdminUserRecord }> {
    return this.request<{ user: AdminUserRecord }>(
      'PATCH',
      `/v1/admin/users/${encodeURIComponent(userId)}`,
      patch,
    );
  }

  resetUserQuota(
    userId: string,
    scope: 'requests' | 'tokens' | 'all',
    reason?: string,
  ): Promise<{ user: AdminUserRecord; resetAt: string }> {
    return this.request('POST', `/v1/admin/users/${encodeURIComponent(userId)}/reset-quota`, {
      scope,
      reason,
    });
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

  listCourses(filters?: {
    userId?: string;
    search?: string;
    includeDeleted?: boolean;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminCourseRow[]; pagination: PaginationMeta }> {
    return this.request('GET', `/v1/admin/content/courses${buildQuery(filters ?? {})}`);
  }

  deleteCourse(
    userId: string,
    courseId: string,
  ): Promise<{ deleted: true; deletedLectures: number; deletedAudioObjects: number; freedBytes: number }> {
    return this.request(
      'DELETE',
      `/v1/admin/content/courses/${encodeURIComponent(userId)}/${encodeURIComponent(courseId)}`,
    );
  }

  listLectures(filters?: {
    userId?: string;
    courseId?: string;
    status?: string;
    hasAudio?: boolean;
    needsRebalance?: boolean;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminLectureRow[]; pagination: PaginationMeta }> {
    return this.request('GET', `/v1/admin/content/lectures${buildQuery(filters ?? {})}`);
  }

  rebalanceLecture(
    userId: string,
    lectureId: string,
  ): Promise<{ lectureId: string; userId: string; rebalanceEpoch: number; serverSeq: number; updatedCount: number }> {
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

  listAudio(filters?: {
    orphansOnly?: boolean;
    userId?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<AudioListResponse> {
    return this.request('GET', `/v1/admin/content/audio${buildQuery(filters ?? {})}`);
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

  getSystemConfig(): Promise<AdminSystemConfig> {
    return this.request<AdminSystemConfig>('GET', '/v1/admin/system/config');
  }

  async updateSystemConfig(patch: SystemConfigPatch): Promise<{ config: AdminSystemConfig }> {
    return this.request<{ config: AdminSystemConfig }>('PATCH', '/v1/admin/system/config', patch);
  }

  runProviderHealthCheck(providerId: 'gemini' | 'openai'): Promise<ProviderHealthCheckResult> {
    return this.request<ProviderHealthCheckResult>(
      'POST',
      `/v1/admin/system/providers/${encodeURIComponent(providerId)}/health-check`,
      {},
    );
  }

  listAuditLogs(filters?: {
    action?: string;
    actorId?: string;
    targetType?: string;
    outcome?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminAuditLogRow[]; pagination: PaginationMeta }> {
    return this.request('GET', `/v1/admin/audit-logs${buildQuery(filters ?? {})}`);
  }

  listErrorLogs(filters?: {
    code?: string;
    route?: string;
    severity?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminErrorLogRow[]; pagination: PaginationMeta }> {
    return this.request('GET', `/v1/admin/errors${buildQuery(filters ?? {})}`);
  }
}

export type AdminAudioObjectRow = AdminAudioRow;
