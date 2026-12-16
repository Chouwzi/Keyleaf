import {
  escapeCsvCell,
  extractAudioRowState,
  paginateArray,
  type ControlPlaneStore,
  type ListUsersQuery,
  type PatchSystemConfigInput,
  type PatchUserInput,
} from './adminStore';
import { hashPasswordPbkdf2 } from './auth';
import {
  GeminiKeyPool,
  parseEnvGeminiKeys,
  type AddProviderKeyInput,
} from './geminiKeyPool';
import {
  resolveDefaultModelIds,
  validateCreateModelInput,
  validatePatchModelInput,
} from './modelCatalog';
import { NoteSynthesisModule } from './noteSynthesis';
import { getAdminOAuthProvidersStatus } from './oauth';
import type { OpLogSyncEngine } from './opLogSync';
import { isValidCanonicalAudioKey, listAllR2AudioKeys } from './r2Audio';
import {
  CLOUD_BACKBONE_VERSION,
  CloudApiError,
  isPrivateOrBlockedHost,
  isValidEmail,
  isValidEntityId,
  isValidModelId,
  isValidUuid,
  jsonResponse,
  maskSecretHint,
  normalizeEmail,
  validateCorsOriginEntry,
  type AccessMode,
  type AdminModelRecord,
  type AdminOverviewRange,
  type AdminProviderKeyPoolResponse,
  type AdminQuotaStatusFilter,
  type AdminSystemConfigResponse,
  type AdminUsageUsersSort,
  type AdminUserUsageRow,
  type AuditOutcome,
  type CachePurgeScope,
  type ErrorSeverity,
  type ProviderStatusSummary,
  type R2BucketLike,
  type RuntimeCacheStatsSnapshot,
  type SystemConfigRecord,
  type UserQuotas,
  type UserRole,
  type UserStatus,
  type WorkerEnv,
} from './types';

export interface AdminActor {
  userId: string;
  email: string;
  displayName: string;
  sourceIp: string;
}

interface AdminRouteContext {
  request: Request;
  rawPath: string;
  url: URL;
  env: WorkerEnv;
  actor: AdminActor;
  store: ControlPlaneStore;
  syncEngine: OpLogSyncEngine;
  synthesisModule: NoteSynthesisModule | (() => NoteSynthesisModule);
  geminiKeyPool?: GeminiKeyPool | (() => GeminiKeyPool);
  bucket?: R2BucketLike;
  readJsonBody: () => Promise<Record<string, unknown>>;
  getRuntimeCacheStats?: () => RuntimeCacheStatsSnapshot;
  clock: () => number;
}

const STRICT_NON_NEG_INT_REGEX = /^\d+$/;
const VALID_USER_SORTS: ReadonlySet<NonNullable<ListUsersQuery['sort']>> = new Set([
  'createdAt',
  'lastActiveAt',
  'requests',
  'tokens',
  'storage',
  'email',
]);
const VALID_USAGE_USER_SORTS: ReadonlySet<AdminUsageUsersSort> = new Set([
  'totalTokens',
  'cachedTokens',
  'cacheHitRate',
  'cost',
  'requests',
  'storage',
  'quotaPct',
]);
const VALID_QUOTA_STATUS_FILTERS: ReadonlySet<AdminQuotaStatusFilter> = new Set([
  'all',
  'near_quota',
  'over_limit',
]);
const DEFAULT_RUNTIME_CACHE_STATS: RuntimeCacheStatsSnapshot = {
  systemConfigCache: { hits: 0, misses: 0, ttlSec: 10, ttlMs: 10_000 },
  jwksCache: { hits: 0, misses: 0, entries: 0, ttlSec: 300, ttlMs: 300_000 },
};

function parseRangeParam(raw: string | null, fallback: AdminOverviewRange = '30d'): AdminOverviewRange {
  const value = (raw ?? fallback).trim();
  if (value !== '24h' && value !== '7d' && value !== '30d' && value !== '90d') {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  return value;
}

function formatUsageUsersCsv(rows: readonly AdminUserUsageRow[]): string {
  const header = [
    'user_id',
    'email',
    'display_name',
    'role',
    'status',
    'access_mode',
    'period_requests',
    'input_tokens',
    'output_tokens',
    'cached_input_tokens',
    'thought_tokens',
    'total_tokens',
    'tokens_saved',
    'cache_hit_rate_pct',
    'gross_cost_usd',
    'net_cost_usd',
    'cost_saved_usd',
    'sync_ops',
    'audio_upload_bytes',
    'r2_storage_bytes',
    'error_count',
    'rate_limited_count',
    'monthly_requests_used',
    'monthly_request_limit',
    'monthly_tokens_used',
    'monthly_token_limit',
    'monthly_cached_tokens_used',
    'quota_pct',
    'cache_entries',
    'cache_bytes',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.userId,
        r.email,
        r.displayName,
        r.role,
        r.status,
        r.accessMode,
        r.period.requests,
        r.period.inputTokens,
        r.period.outputTokens,
        r.period.cachedInputTokens,
        r.period.thoughtTokens,
        r.period.totalTokens,
        r.period.tokensSaved,
        r.period.cacheHitRatePct,
        r.period.grossCostUsd,
        r.period.netCostUsd,
        r.period.costSavedUsd,
        r.period.syncOps,
        r.period.audioUploadBytes,
        r.monthlyUsage.r2StorageUsedBytes,
        r.period.errorCount,
        r.period.rateLimitedCount,
        r.monthlyUsage.monthlyRequestsUsed,
        r.quotas.monthlyRequestLimit,
        r.monthlyUsage.monthlyTokensUsed,
        r.quotas.monthlyTokenLimit,
        r.monthlyUsage.monthlyCachedTokensUsed,
        r.monthlyUsage.quotaPct,
        r.cacheFootprint.activeEntries,
        r.cacheFootprint.totalBytes,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
const ORPHAN_CLEANUP_GRACE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes grace window against in-flight uploads

function parsePaginationParams(url: URL): { page: number; pageSize: number } {
  const pageRaw = (url.searchParams.get('page') ?? '1').trim();
  const pageSizeRaw = (url.searchParams.get('pageSize') ?? '25').trim();
  if (!STRICT_NON_NEG_INT_REGEX.test(pageRaw) || !STRICT_NON_NEG_INT_REGEX.test(pageSizeRaw)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const page = Number.parseInt(pageRaw, 10);
  const pageSize = Number.parseInt(pageSizeRaw, 10);
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  return { page, pageSize };
}

function parseOptionalIntParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!STRICT_NON_NEG_INT_REGEX.test(trimmed)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  return parsed;
}

function parseOptionalBoolParam(raw: string | null): boolean | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new CloudApiError(400, 'INVALID_REQUEST');
}

function buildProviderStatusSummaries(
  env: WorkerEnv,
  models: readonly AdminModelRecord[],
  geminiPool?: AdminProviderKeyPoolResponse,
): ProviderStatusSummary[] {
  const geminiMask = maskSecretHint(env.GEMINI_API_KEY);
  const openaiMask = maskSecretHint(env.OPENAI_API_KEY);
  const geminiEnabled = models.filter((m) => m.provider === 'gemini' && m.enabled).length;
  const openaiEnabled = models.filter(
    (m) =>
      (m.provider === 'openai_transcriptions' || m.provider === 'openai_chat_input_audio') &&
      m.enabled,
  ).length;

  const fallbackEnvKeyCount = parseEnvGeminiKeys(env).length;
  const geminiKeyCount = geminiPool ? geminiPool.summary.total : fallbackEnvKeyCount;
  const geminiHealthyKeyCount = geminiPool ? geminiPool.summary.healthy : fallbackEnvKeyCount;
  const geminiConfigured = geminiKeyCount > 0;
  const geminiSecretHint = geminiMask.secretConfigured
    ? geminiMask.secretHint
    : (geminiPool?.items[0]?.maskedHint ?? null);
  const geminiStatus: ProviderStatusSummary['status'] =
    geminiKeyCount === 0
      ? 'unconfigured'
      : geminiHealthyKeyCount > 0
        ? 'healthy'
        : 'degraded';

  return [
    {
      id: 'gemini',
      displayName: 'Google Gemini',
      pinnedHost: 'generativelanguage.googleapis.com',
      secretConfigured: geminiConfigured,
      secretHint: geminiSecretHint,
      enabledModelCount: geminiEnabled,
      status: geminiStatus,
      keyCount: geminiKeyCount,
      healthyKeyCount: geminiHealthyKeyCount,
      strategy: geminiPool?.strategy ?? 'smart',
    },
    {
      id: 'openai',
      displayName: 'OpenAI',
      pinnedHost: 'api.openai.com',
      secretConfigured: openaiMask.secretConfigured,
      secretHint: openaiMask.secretHint,
      enabledModelCount: openaiEnabled,
      status: openaiMask.secretConfigured ? 'healthy' : 'unconfigured',
    },
  ];
}

function validateQuotasPatch(raw: unknown): Partial<UserQuotas> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<UserQuotas> = {};
  for (const key of ['monthlyRequestLimit', 'monthlyTokenLimit', 'r2StorageLimitBytes'] as const) {
    if (obj[key] !== undefined) {
      const v = obj[key];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      out[key] = Math.floor(v);
    }
  }
  return out;
}

function validateSystemConfigPatch(raw: Record<string, unknown>): PatchSystemConfigInput {
  const patch: PatchSystemConfigInput = {};

  if (raw['corsAllowedOrigins'] !== undefined) {
    if (!Array.isArray(raw['corsAllowedOrigins'])) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const validOrigins: string[] = [];
    for (const item of raw['corsAllowedOrigins']) {
      if (typeof item !== 'string') {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      const normalized = validateCorsOriginEntry(item);
      if (!normalized) {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      if (!validOrigins.includes(normalized)) {
        validOrigins.push(normalized);
      }
    }
    patch.corsAllowedOrigins = validOrigins;
  }

  if (raw['allowedUpstreamHosts'] !== undefined) {
    if (!Array.isArray(raw['allowedUpstreamHosts']) || raw['allowedUpstreamHosts'].length === 0) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const hosts: string[] = [];
    for (const item of raw['allowedUpstreamHosts']) {
      if (typeof item !== 'string') {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      const h = item.trim().toLowerCase();
      if (!h || isPrivateOrBlockedHost(h)) {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      if (!hosts.includes(h)) {
        hosts.push(h);
      }
    }
    patch.allowedUpstreamHosts = hosts;
  }

  if (raw['rateLimits'] !== undefined) {
    if (!raw['rateLimits'] || typeof raw['rateLimits'] !== 'object' || Array.isArray(raw['rateLimits'])) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const rl = raw['rateLimits'] as Record<string, unknown>;
    const validRl: NonNullable<PatchSystemConfigInput['rateLimits']> = {};
    for (const key of [
      'synthesisPerMin',
      'synthesisPerDay',
      'syncOpsPerMin',
      'audioUploadsPerHour',
      'authPerMin',
      'adminPerMin',
      'globalPerMin',
    ] as const) {
      if (rl[key] !== undefined) {
        const v = rl[key];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 1_000_000) {
          throw new CloudApiError(400, 'CONFIG_INVALID');
        }
        validRl[key] = Math.floor(v);
      }
    }
    patch.rateLimits = validRl;
  }

  if (raw['defaultUserQuotas'] !== undefined) {
    try {
      patch.defaultUserQuotas = validateQuotasPatch(raw['defaultUserQuotas']);
    } catch {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
  }

  if (raw['uploadCaps'] !== undefined) {
    if (!raw['uploadCaps'] || typeof raw['uploadCaps'] !== 'object' || Array.isArray(raw['uploadCaps'])) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const caps = raw['uploadCaps'] as Record<string, unknown>;
    const validCaps: NonNullable<PatchSystemConfigInput['uploadCaps']> = {};
    for (const key of ['maxAudioUploadBytes', 'maxJsonBodyBytes', 'maxSynthesisBodyBytes'] as const) {
      if (caps[key] !== undefined) {
        const v = caps[key];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 1024 || v > 268_435_456) {
          throw new CloudApiError(400, 'CONFIG_INVALID');
        }
        validCaps[key] = Math.floor(v);
      }
    }
    patch.uploadCaps = validCaps;
  }

  if (raw['features'] !== undefined) {
    if (!raw['features'] || typeof raw['features'] !== 'object' || Array.isArray(raw['features'])) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const f = raw['features'] as Record<string, unknown>;
    const validFeatures: NonNullable<PatchSystemConfigInput['features']> = {};
    for (const boolKey of [
      'hostedSynthesisEnabled',
      'byokAllowed',
      'registrationEnabled',
      'maintenanceMode',
      'responseCacheEnabled',
    ] as const) {
      if (f[boolKey] !== undefined) {
        if (typeof f[boolKey] !== 'boolean') {
          throw new CloudApiError(400, 'CONFIG_INVALID');
        }
        validFeatures[boolKey] = f[boolKey] as boolean;
      }
    }
    if (f['responseCacheTtlSec'] !== undefined) {
      const ttl = f['responseCacheTtlSec'];
      if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 60 || ttl > 86_400) {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      validFeatures.responseCacheTtlSec = Math.floor(ttl);
    }
    if (f['maintenanceNotice'] !== undefined) {
      if (typeof f['maintenanceNotice'] !== 'string' || f['maintenanceNotice'].length > 300) {
        throw new CloudApiError(400, 'CONFIG_INVALID');
      }
      validFeatures.maintenanceNotice = f['maintenanceNotice'].trim();
    }
    patch.features = validFeatures;
  }

  return patch;
}

async function audit(
  ctx: AdminRouteContext,
  entry: {
    action: string;
    targetType: string;
    targetId: string;
    outcome: AuditOutcome;
    summary: string;
    beforeState?: Record<string, unknown> | null;
    afterState?: Record<string, unknown> | null;
  },
): Promise<void> {
  await ctx.store.appendAuditLog({
    actorId: ctx.actor.userId,
    actorEmail: ctx.actor.email,
    sourceIp: ctx.actor.sourceIp,
    createdAt: ctx.clock(),
    ...entry,
  });
}

function buildAdminConfigResponse(
  cfg: SystemConfigRecord,
  env: WorkerEnv,
  models: readonly AdminModelRecord[],
  geminiPool: AdminProviderKeyPoolResponse,
): AdminSystemConfigResponse {
  return {
    ...cfg,
    providers: buildProviderStatusSummaries(env, models, geminiPool),
    oauth: getAdminOAuthProvidersStatus(env),
  };
}

/**
 * Handles all `/v1/admin/*` routes after Admin RBAC verification.
 */
export async function handleAdminRequest(ctx: AdminRouteContext): Promise<Response> {
  const { request, rawPath, url, env, actor, store, syncEngine, bucket, clock } = ctx;
  let cachedKeyPool: GeminiKeyPool | null = null;
  let cachedSynthesis: NoteSynthesisModule | null = null;
  const getKeyPool = (): GeminiKeyPool => {
    if (!cachedKeyPool) {
      cachedKeyPool =
        typeof ctx.geminiKeyPool === 'function'
          ? ctx.geminiKeyPool()
          : (ctx.geminiKeyPool ?? new GeminiKeyPool({ store, env, clock }));
    }
    return cachedKeyPool;
  };
  const getSynthesisModule = (): NoteSynthesisModule => {
    if (!cachedSynthesis) {
      cachedSynthesis =
        typeof ctx.synthesisModule === 'function' ? ctx.synthesisModule() : ctx.synthesisModule;
    }
    return cachedSynthesis;
  };
  const method = request.method;

  // -------------------------------------------------------------------------
  // 1. Admin Identity (`GET /v1/admin/me`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/me') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    return jsonResponse({
      userId: actor.userId,
      email: actor.email,
      displayName: actor.displayName,
      role: 'admin',
      serviceVersion: CLOUD_BACKBONE_VERSION,
      environment: env.ENVIRONMENT?.trim() || 'production',
      serverTime: clock(),
    });
  }

  // -------------------------------------------------------------------------
  // 2. Overview Telemetry & Charts (`GET /v1/admin/overview`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/overview') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const rangeParam = url.searchParams.get('range') ?? '30d';
    if (rangeParam !== '24h' && rangeParam !== '7d' && rangeParam !== '30d' && rangeParam !== '90d') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const [models, dbAudio, r2Keys, geminiPool] = await Promise.all([
      store.listModels(),
      store.listAudioObjects(),
      listAllR2AudioKeys(bucket),
      getKeyPool().getPoolSnapshot(),
    ]);
    const dbKeySet = new Set(dbAudio.map((a) => a.r2Key));
    let orphanCount = 0;
    for (const k of r2Keys.keys()) {
      if (!dbKeySet.has(k)) orphanCount += 1;
    }
    const providerStatus = buildProviderStatusSummaries(env, models, geminiPool);
    const overview = await store.getOverview(
      rangeParam as AdminOverviewRange,
      providerStatus,
      orphanCount,
    );
    return jsonResponse(overview);
  }

  // -------------------------------------------------------------------------
  // 2b. Token Usage, Cache Analytics & Cache Purge (`/v1/admin/usage/*`, `/v1/admin/cache/purge`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/usage/summary') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const range = parseRangeParam(url.searchParams.get('range'), '30d');
    const runtimeStats = ctx.getRuntimeCacheStats
      ? ctx.getRuntimeCacheStats()
      : DEFAULT_RUNTIME_CACHE_STATS;
    const summary = await store.getUsageSummary(range, runtimeStats);
    return jsonResponse(summary);
  }

  if (rawPath === '/v1/admin/usage/users') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const range = parseRangeParam(url.searchParams.get('range'), '30d');
    const format = (url.searchParams.get('format') ?? 'json').trim().toLowerCase();
    if (format !== 'json' && format !== 'csv') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const mode = url.searchParams.get('mode')?.trim() || undefined;
    if (mode && mode !== 'hosted' && mode !== 'byok' && mode !== 'hybrid') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const quotaStatus = (url.searchParams.get('quotaStatus')?.trim() || 'all') as AdminQuotaStatusFilter;
    if (!VALID_QUOTA_STATUS_FILTERS.has(quotaStatus)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const sort = (url.searchParams.get('sort')?.trim() || 'totalTokens') as AdminUsageUsersSort;
    if (!VALID_USAGE_USER_SORTS.has(sort)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const order = (url.searchParams.get('order')?.trim() || 'desc') as 'asc' | 'desc';
    if (order !== 'asc' && order !== 'desc') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const search = url.searchParams.get('search')?.trim() || undefined;

    if (format === 'csv') {
      const exportBatch = await store.listUsageUsers({
        range,
        search,
        mode: mode as AccessMode | undefined,
        quotaStatus,
        sort,
        order,
        page: 1,
        pageSize: 100,
      });
      // Gather remaining pages up to 1,000 rows without exceeding pageSize caps.
      const allExportRows: AdminUserUsageRow[] = [...exportBatch.items];
      const maxPages = Math.min(exportBatch.pagination.totalPages, 10);
      for (let p = 2; p <= maxPages; p += 1) {
        const nextPage = await store.listUsageUsers({
          range,
          search,
          mode: mode as AccessMode | undefined,
          quotaStatus,
          sort,
          order,
          page: p,
          pageSize: 100,
        });
        allExportRows.push(...nextPage.items);
      }
      return new Response(formatUsageUsersCsv(allExportRows), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="keyleaf-usage-users-${range}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    const { page, pageSize } = parsePaginationParams(url);
    const result = await store.listUsageUsers({
      range,
      search,
      mode: mode as AccessMode | undefined,
      quotaStatus,
      sort,
      order,
      page,
      pageSize,
    });
    return jsonResponse(result);
  }

  if (rawPath.startsWith('/v1/admin/usage/users/')) {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const rest = rawPath.slice('/v1/admin/usage/users/'.length);
    if (rest.includes('/') || !isValidUuid(rest)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const range = parseRangeParam(url.searchParams.get('range'), '30d');
    const detail = await store.getUsageUserDetail(rest.toLowerCase(), range);
    if (!detail) {
      throw new CloudApiError(404, 'USER_NOT_FOUND');
    }
    return jsonResponse(detail);
  }

  if (rawPath === '/v1/admin/cache/purge') {
    if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const body = await ctx.readJsonBody();
    const rawScope = body['scope'];
    if (rawScope !== 'expired' && rawScope !== 'all' && rawScope !== 'user') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const scope: CachePurgeScope = rawScope;
    let targetUserId: string | undefined;
    if (scope === 'user') {
      if (!isValidUuid(body['userId'])) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      targetUserId = String(body['userId']).toLowerCase();
      const targetUser = await store.getStoredUserById(targetUserId);
      if (!targetUser) {
        throw new CloudApiError(404, 'USER_NOT_FOUND');
      }
    }
    const result = await store.purgeSynthesisCache(scope, clock(), targetUserId);
    await audit(ctx, {
      action: 'cache.purge',
      targetType: 'synthesis_cache',
      targetId: targetUserId ?? scope,
      outcome: 'success',
      summary:
        scope === 'user'
          ? `Purged ${result.deletedEntries} cached synthesis entry/entries (${result.freedBytes} bytes) for user ${targetUserId}.`
          : `Purged ${result.deletedEntries} ${scope} cached synthesis entry/entries (${result.freedBytes} bytes).`,
      beforeState: { scope, userId: targetUserId ?? null },
      afterState: { deletedEntries: result.deletedEntries, freedBytes: result.freedBytes },
    });
    return jsonResponse(result);
  }

  // -------------------------------------------------------------------------
  // 3. AI Models Catalog CRUD (`/v1/admin/models*`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/models') {
    if (method === 'GET') {
      const providerFilter = url.searchParams.get('provider')?.trim() || undefined;
      const tierFilter = url.searchParams.get('tier')?.trim() || undefined;
      const enabledFilter = parseOptionalBoolParam(url.searchParams.get('enabled'));
      const search = url.searchParams.get('search')?.trim().toLowerCase() ?? '';

      const all = await store.listModels();
      const defaults = resolveDefaultModelIds(all);
      const items = all.filter((m) => {
        if (providerFilter && m.provider !== providerFilter) return false;
        if (tierFilter && m.tier !== tierFilter) return false;
        if (enabledFilter !== undefined && m.enabled !== enabledFilter) return false;
        if (search && !`${m.id} ${m.displayName} ${m.description}`.toLowerCase().includes(search)) {
          return false;
        }
        return true;
      });
      return jsonResponse({
        items,
        defaultFastModelId: defaults.defaultFastModelId,
        defaultDeepModelId: defaults.defaultDeepModelId,
        total: items.length,
      });
    }

    if (method === 'POST') {
      const body = await ctx.readJsonBody();
      const input = validateCreateModelInput(body);
      const created = await store.createModel(input);
      await audit(ctx, {
        action: 'model.create',
        targetType: 'ai_model',
        targetId: created.id,
        outcome: 'success',
        summary: `Added model ${created.id} (${created.provider}).`,
        beforeState: null,
        afterState: {
          id: created.id,
          provider: created.provider,
          enabled: created.enabled,
          isDefaultFast: created.isDefaultFast,
          isDefaultDeep: created.isDefaultDeep,
        },
      });
      return jsonResponse({ model: created }, 201);
    }

    throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
  }

  if (rawPath.startsWith('/v1/admin/models/')) {
    const rest = rawPath.slice('/v1/admin/models/'.length);
    const segments = rest.split('/');
    const modelId = segments[0] ?? '';
    if (!isValidModelId(modelId)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    if (segments.length === 2 && segments[1] === 'set-default') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const body = await ctx.readJsonBody();
      const slot = body['slot'];
      if (slot !== 'fast' && slot !== 'deep' && slot !== 'both') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const beforeDefaults = resolveDefaultModelIds(await store.listModels());
      const res = await store.setDefaultModel(modelId, slot);
      await audit(ctx, {
        action: 'model.set_default',
        targetType: 'ai_model',
        targetId: modelId,
        outcome: 'success',
        summary: `Assigned ${modelId} as default for ${slot}.`,
        beforeState: beforeDefaults,
        afterState: {
          defaultFastModelId: res.defaultFastModelId,
          defaultDeepModelId: res.defaultDeepModelId,
        },
      });
      return jsonResponse(res);
    }

    if (segments.length === 2 && segments[1] === 'test') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const model = await store.getModel(modelId);
      if (!model) {
        throw new CloudApiError(404, 'MODEL_NOT_FOUND');
      }
      let prompt: string | undefined;
      try {
        const body = await ctx.readJsonBody();
        if (typeof body['prompt'] === 'string' && body['prompt'].trim()) {
          prompt = body['prompt'].trim();
        }
      } catch (err) {
        // Allow empty POST body on /test
        if (!(err instanceof CloudApiError && err.code === 'INVALID_REQUEST')) {
          throw err;
        }
      }
      const probe = await getSynthesisModule().testModel(model.provider, model.id, prompt);
      const checkedAt = clock();
      await audit(ctx, {
        action: 'model.test',
        targetType: 'ai_model',
        targetId: model.id,
        outcome: probe.ok ? 'success' : 'error',
        summary: probe.summary,
        beforeState: null,
        afterState: { ok: probe.ok, responseMs: probe.responseMs, providerStatus: probe.providerStatus },
      });
      return jsonResponse({
        modelId: model.id,
        ok: probe.ok,
        responseMs: probe.responseMs,
        providerStatus: probe.providerStatus,
        checkedAt,
        summary: probe.summary,
        ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
        ...(probe.sampleTokens ? { sampleTokens: probe.sampleTokens } : {}),
      });
    }

    if (segments.length === 1) {
      if (method === 'PATCH') {
        const before = await store.getModel(modelId);
        if (!before) throw new CloudApiError(404, 'MODEL_NOT_FOUND');
        const body = await ctx.readJsonBody();
        const patch = validatePatchModelInput(body);
        const updated = await store.updateModel(modelId, patch);
        await audit(ctx, {
          action: 'model.update',
          targetType: 'ai_model',
          targetId: modelId,
          outcome: 'success',
          summary: `Updated model ${modelId}.`,
          beforeState: {
            displayName: before.displayName,
            enabled: before.enabled,
            priority: before.priority,
            tier: before.tier,
          },
          afterState: {
            displayName: updated.displayName,
            enabled: updated.enabled,
            priority: updated.priority,
            tier: updated.tier,
          },
        });
        return jsonResponse({ model: updated });
      }

      if (method === 'DELETE') {
        const before = await store.getModel(modelId);
        if (!before) throw new CloudApiError(404, 'MODEL_NOT_FOUND');
        await store.deleteModel(modelId);
        await audit(ctx, {
          action: 'model.delete',
          targetType: 'ai_model',
          targetId: modelId,
          outcome: 'success',
          summary: `Deleted model ${modelId}.`,
          beforeState: { id: before.id, displayName: before.displayName, provider: before.provider },
          afterState: null,
        });
        return jsonResponse({ deleted: true, id: modelId });
      }

      throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    }
  }

  // -------------------------------------------------------------------------
  // 4. Users & Quotas CRUD (`/v1/admin/users*`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/users') {
    if (method === 'GET') {
      const { page, pageSize } = parsePaginationParams(url);
      const role = url.searchParams.get('role')?.trim() || undefined;
      const status = url.searchParams.get('status')?.trim() || undefined;
      const mode = url.searchParams.get('mode')?.trim() || undefined;
      const sort = url.searchParams.get('sort')?.trim() || undefined;
      const order = url.searchParams.get('order')?.trim() || undefined;
      const search = url.searchParams.get('search')?.trim() || undefined;

      if (role && role !== 'user' && role !== 'admin') throw new CloudApiError(400, 'INVALID_REQUEST');
      if (status && status !== 'active' && status !== 'suspended') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      if (mode && mode !== 'hosted' && mode !== 'byok' && mode !== 'hybrid') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      if (order && order !== 'asc' && order !== 'desc') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      if (sort && !VALID_USER_SORTS.has(sort as NonNullable<ListUsersQuery['sort']>)) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }

      const result = await store.listUsers({
        search,
        role: role as UserRole | undefined,
        status: status as UserStatus | undefined,
        mode: mode as AccessMode | undefined,
        sort: sort as ListUsersQuery['sort'],
        order: order as 'asc' | 'desc' | undefined,
        page,
        pageSize,
      });
      return jsonResponse(result);
    }

    if (method === 'POST') {
      const body = await ctx.readJsonBody();
      if (!isValidEmail(body['email'])) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const role = body['role'] ?? 'user';
      if (role !== 'user' && role !== 'admin') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const displayName =
        typeof body['displayName'] === 'string' ? body['displayName'].trim().slice(0, 120) : undefined;
      const quotas = body['quotas'] !== undefined ? validateQuotasPatch(body['quotas']) : undefined;
      let passwordHash: string | null = null;
      if (typeof body['password'] === 'string' && body['password'].length > 0) {
        passwordHash = await hashPasswordPbkdf2(body['password']);
      }
      const created = await store.createUser({
        email: normalizeEmail(body['email']),
        displayName,
        role,
        quotas,
        passwordHash,
      });
      const adminView = await store.getAdminUserById(created.id);
      await audit(ctx, {
        action: 'user.create',
        targetType: 'user',
        targetId: created.id,
        outcome: 'success',
        summary: `Provisioned user ${created.email} (${created.role}).`,
        beforeState: null,
        afterState: { id: created.id, email: created.email, role: created.role },
      });
      return jsonResponse({ user: adminView }, 201);
    }

    throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
  }

  if (rawPath.startsWith('/v1/admin/users/')) {
    const rest = rawPath.slice('/v1/admin/users/'.length);
    const segments = rest.split('/');
    const userId = segments[0] ?? '';
    if (!isValidUuid(userId)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const targetUid = userId.toLowerCase();

    if (segments.length === 2 && segments[1] === 'reset-quota') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const body = await ctx.readJsonBody();
      const scope = body['scope'];
      if (scope !== 'requests' && scope !== 'tokens' && scope !== 'all') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const before = await store.getAdminUserById(targetUid);
      if (!before) throw new CloudApiError(404, 'USER_NOT_FOUND');
      const result = await store.resetUserQuota(targetUid, scope);
      const reason = typeof body['reason'] === 'string' ? body['reason'].trim().slice(0, 200) : '';
      await audit(ctx, {
        action: 'user.reset_quota',
        targetType: 'user',
        targetId: targetUid,
        outcome: 'success',
        summary: `Reset ${scope} usage quota for ${before.email}${reason ? ` (${reason})` : ''}.`,
        beforeState: {
          monthlyRequestsUsed: before.usage.monthlyRequestsUsed,
          monthlyTokensUsed: before.usage.monthlyTokensUsed,
        },
        afterState: {
          monthlyRequestsUsed: result.user.usage.monthlyRequestsUsed,
          monthlyTokensUsed: result.user.usage.monthlyTokensUsed,
        },
      });
      return jsonResponse(result);
    }

    if (segments.length === 2 && segments[1] === 'revoke-sessions') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const target = await store.getAdminUserById(targetUid);
      if (!target) throw new CloudApiError(404, 'USER_NOT_FOUND');
      const revokedCount = await store.revokeAllUserRefreshTokens(targetUid, clock());
      await audit(ctx, {
        action: 'user.revoke_sessions',
        targetType: 'user',
        targetId: targetUid,
        outcome: 'success',
        summary: `Revoked ${revokedCount} active refresh session(s) for ${target.email}.`,
        beforeState: null,
        afterState: { revokedCount },
      });
      return jsonResponse({ revoked: true, userId: targetUid, revokedCount });
    }

    if (segments.length === 1) {
      if (method === 'GET') {
        const detail = await store.getUserDetail(targetUid);
        if (!detail) throw new CloudApiError(404, 'USER_NOT_FOUND');
        return jsonResponse(detail);
      }

      if (method === 'PATCH') {
        const before = await store.getAdminUserById(targetUid);
        if (!before) throw new CloudApiError(404, 'USER_NOT_FOUND');
        const body = await ctx.readJsonBody();
        const patch: PatchUserInput = {};

        if (body['displayName'] !== undefined) {
          if (typeof body['displayName'] !== 'string' || body['displayName'].trim().length > 120) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          patch.displayName = body['displayName'].trim();
        }
        if (body['role'] !== undefined) {
          if (body['role'] !== 'user' && body['role'] !== 'admin') {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          patch.role = body['role'];
        }
        if (body['status'] !== undefined) {
          if (body['status'] !== 'active' && body['status'] !== 'suspended') {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          patch.status = body['status'];
        }
        if (body['suspendedReason'] !== undefined) {
          if (
            body['suspendedReason'] !== null &&
            (typeof body['suspendedReason'] !== 'string' || body['suspendedReason'].length > 400)
          ) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          patch.suspendedReason = body['suspendedReason'] as string | null;
        }
        if (body['accessMode'] !== undefined) {
          if (
            body['accessMode'] !== 'hosted' &&
            body['accessMode'] !== 'byok' &&
            body['accessMode'] !== 'hybrid'
          ) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          patch.accessMode = body['accessMode'];
        }
        if (body['quotas'] !== undefined) {
          patch.quotas = validateQuotasPatch(body['quotas']);
        }

        // Strict self-protection: admin cannot suspend or demote themselves.
        if (targetUid === actor.userId.toLowerCase()) {
          if (patch.status === 'suspended' || patch.role === 'user') {
            await audit(ctx, {
              action: 'user.update',
              targetType: 'user',
              targetId: targetUid,
              outcome: 'denied',
              summary: 'Blocked self-suspend or self-demote attempt.',
              beforeState: { role: before.role, status: before.status },
              afterState: { role: patch.role ?? before.role, status: patch.status ?? before.status },
            });
            throw new CloudApiError(400, 'SELF_ACTION_BLOCKED');
          }
        }

        // Prevent demoting or suspending the last remaining active administrator.
        if (
          before.role === 'admin' &&
          before.status === 'active' &&
          (patch.role === 'user' || patch.status === 'suspended')
        ) {
          const activeAdmins = await store.countActiveAdmins();
          if (activeAdmins <= 1) {
            await audit(ctx, {
              action: 'user.update',
              targetType: 'user',
              targetId: targetUid,
              outcome: 'denied',
              summary: 'Blocked attempt to remove or pause the last active administrator.',
              beforeState: { role: before.role, status: before.status },
              afterState: { role: patch.role ?? before.role, status: patch.status ?? before.status },
            });
            throw new CloudApiError(400, 'LAST_ADMIN_BLOCKED');
          }
        }

        const updated = await store.updateUser(targetUid, patch);
        if (patch.status === 'suspended') {
          await store.revokeAllUserRefreshTokens(targetUid, clock());
        }
        await audit(ctx, {
          action: 'user.update',
          targetType: 'user',
          targetId: targetUid,
          outcome: 'success',
          summary: `Updated account ${updated.email}.`,
          beforeState: {
            role: before.role,
            status: before.status,
            quotas: before.quotas,
          },
          afterState: {
            role: updated.role,
            status: updated.status,
            quotas: updated.quotas,
          },
        });
        return jsonResponse({ user: updated });
      }

      if (method === 'DELETE') {
        if (targetUid === actor.userId.toLowerCase()) {
          await audit(ctx, {
            action: 'user.delete',
            targetType: 'user',
            targetId: targetUid,
            outcome: 'denied',
            summary: 'Blocked self-delete attempt.',
          });
          throw new CloudApiError(400, 'SELF_ACTION_BLOCKED');
        }
        const before = await store.getAdminUserById(targetUid);
        if (!before) throw new CloudApiError(404, 'USER_NOT_FOUND');
        if (before.role === 'admin' && before.status === 'active') {
          const activeAdmins = await store.countActiveAdmins();
          if (activeAdmins <= 1) {
            await audit(ctx, {
              action: 'user.delete',
              targetType: 'user',
              targetId: targetUid,
              outcome: 'denied',
              summary: 'Blocked attempt to delete the last active administrator.',
              beforeState: { id: before.id, email: before.email, role: before.role },
            });
            throw new CloudApiError(400, 'LAST_ADMIN_BLOCKED');
          }
        }
        const purgeAudio = parseOptionalBoolParam(url.searchParams.get('purgeAudio')) ?? false;
        const { audioKeys } = await store.deleteUser(targetUid);
        let purgedAudioObjects = 0;
        let r2Error: unknown = null;
        if (purgeAudio && bucket) {
          try {
            for (const key of audioKeys) {
              await bucket.delete(key);
              purgedAudioObjects += 1;
            }
          } catch (err) {
            r2Error = err;
          }
        }
        await audit(ctx, {
          action: 'user.delete',
          targetType: 'user',
          targetId: targetUid,
          outcome: r2Error ? 'error' : 'success',
          summary: r2Error
            ? `Deleted user ${before.email} from database, but audio cleanup failed after ${purgedAudioObjects}/${audioKeys.length} object(s).`
            : `Deleted user ${before.email} (purged ${purgedAudioObjects} audio object(s)).`,
          beforeState: { id: before.id, email: before.email, role: before.role },
          afterState: r2Error ? { purgedAudioObjects, remainingAudioObjects: audioKeys.length - purgedAudioObjects } : null,
        });
        if (r2Error) {
          throw r2Error;
        }
        return jsonResponse({
          deleted: true,
          userId: targetUid,
          purgedAudioObjects,
        });
      }

      throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    }
  }

  // -------------------------------------------------------------------------
  // 5. Content & Audio Storage CRUD (`/v1/admin/content/*`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/content/courses') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const { page, pageSize } = parsePaginationParams(url);
    const userIdParam = url.searchParams.get('userId')?.trim() || undefined;
    if (userIdParam && !isValidUuid(userIdParam)) throw new CloudApiError(400, 'INVALID_REQUEST');
    const result = await store.listCourses({
      userId: userIdParam,
      search: url.searchParams.get('search')?.trim() || undefined,
      includeDeleted: parseOptionalBoolParam(url.searchParams.get('includeDeleted')) ?? false,
      page,
      pageSize,
    });
    return jsonResponse(result);
  }

  if (rawPath.startsWith('/v1/admin/content/courses/')) {
    if (method !== 'DELETE') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const parts = rawPath.slice('/v1/admin/content/courses/'.length).split('/');
    const [targetUserId, courseId] = parts;
    if (parts.length !== 2 || !isValidUuid(targetUserId) || !isValidEntityId(courseId)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const { deletedLectures, audioKeys } = await store.deleteCourse(targetUserId, courseId);
    let deletedAudioObjects = 0;
    let freedBytes = 0;
    let r2Error: unknown = null;
    if (bucket) {
      try {
        for (const r2Key of audioKeys) {
          const head = await bucket.head(r2Key);
          if (head) freedBytes += head.size;
          await bucket.delete(r2Key);
          deletedAudioObjects += 1;
        }
      } catch (err) {
        r2Error = err;
      }
    }
    await audit(ctx, {
      action: 'content.delete_course',
      targetType: 'course',
      targetId: `${targetUserId.toLowerCase()}:${courseId}`,
      outcome: r2Error ? 'error' : 'success',
      summary: r2Error
        ? `Deleted course ${courseId} (${deletedLectures} lecture(s)), but audio cleanup failed after ${deletedAudioObjects}/${audioKeys.length} file(s).`
        : `Deleted course ${courseId} (${deletedLectures} lecture(s), ${deletedAudioObjects} audio file(s)).`,
      beforeState: { userId: targetUserId.toLowerCase(), courseId },
      afterState: r2Error ? { deletedAudioObjects, freedBytes } : null,
    });
    if (r2Error) {
      throw r2Error;
    }
    return jsonResponse({
      deleted: true,
      deletedLectures,
      deletedAudioObjects,
      freedBytes,
    });
  }

  if (rawPath === '/v1/admin/content/lectures') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const { page, pageSize } = parsePaginationParams(url);
    const userIdParam = url.searchParams.get('userId')?.trim() || undefined;
    if (userIdParam && !isValidUuid(userIdParam)) throw new CloudApiError(400, 'INVALID_REQUEST');
    const statusParam = url.searchParams.get('status')?.trim() || undefined;
    if (
      statusParam &&
      statusParam !== 'RECORDING' &&
      statusParam !== 'PAUSED' &&
      statusParam !== 'COMPLETED'
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const result = await store.listLectures({
      userId: userIdParam,
      courseId: url.searchParams.get('courseId')?.trim() || undefined,
      status: statusParam as 'RECORDING' | 'PAUSED' | 'COMPLETED' | undefined,
      hasAudio: parseOptionalBoolParam(url.searchParams.get('hasAudio')),
      needsRebalance: parseOptionalBoolParam(url.searchParams.get('needsRebalance')),
      search: url.searchParams.get('search')?.trim() || undefined,
      page,
      pageSize,
    });
    return jsonResponse(result);
  }

  if (rawPath.startsWith('/v1/admin/content/lectures/')) {
    const parts = rawPath.slice('/v1/admin/content/lectures/'.length).split('/');
    const targetUserId = parts[0] ?? '';
    const lectureId = parts[1] ?? '';
    if (!isValidUuid(targetUserId) || !isValidEntityId(lectureId)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    if (parts.length === 3 && parts[2] === 'rebalance') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const rebalanced = await syncEngine.rebalanceLecture(targetUserId, lectureId);
      await audit(ctx, {
        action: 'content.rebalance_lecture',
        targetType: 'lecture',
        targetId: `${targetUserId.toLowerCase()}:${lectureId}`,
        outcome: 'success',
        summary: `Rebalanced ${rebalanced.updatedCount} note block(s) to epoch ${rebalanced.rebalanceEpoch}.`,
        beforeState: null,
        afterState: {
          rebalanceEpoch: rebalanced.rebalanceEpoch,
          updatedCount: rebalanced.updatedCount,
          serverSeq: rebalanced.serverSeq,
        },
      });
      return jsonResponse({
        lectureId: rebalanced.lectureId,
        userId: targetUserId.toLowerCase(),
        rebalanceEpoch: rebalanced.rebalanceEpoch,
        serverSeq: rebalanced.serverSeq,
        updatedCount: rebalanced.updatedCount,
      });
    }

    if (parts.length === 2 && method === 'DELETE') {
      const audioOnly = parseOptionalBoolParam(url.searchParams.get('audioOnly')) ?? false;
      const { audioKey } = await store.deleteLecture(targetUserId, lectureId, audioOnly);
      let freedBytes = 0;
      let r2Error: unknown = null;
      if (audioKey && bucket) {
        try {
          const head = await bucket.head(audioKey);
          if (head) freedBytes = head.size;
          await bucket.delete(audioKey);
        } catch (err) {
          r2Error = err;
        }
      }
      await audit(ctx, {
        action: audioOnly ? 'content.delete_lecture_audio' : 'content.delete_lecture',
        targetType: 'lecture',
        targetId: `${targetUserId.toLowerCase()}:${lectureId}`,
        outcome: r2Error ? 'error' : 'success',
        summary: r2Error
          ? `Deleted database record for lecture ${lectureId}, but R2 audio removal failed.`
          : audioOnly
            ? `Deleted audio for lecture ${lectureId} (${freedBytes} bytes freed).`
            : `Deleted lecture ${lectureId} (${freedBytes} bytes freed).`,
        beforeState: { userId: targetUserId.toLowerCase(), lectureId, audioOnly },
        afterState: r2Error ? { audioKey, freedBytes } : null,
      });
      if (r2Error) {
        throw r2Error;
      }
      return jsonResponse({ deleted: true, audioOnly, freedBytes });
    }

    throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
  }

  if (rawPath === '/v1/admin/content/audio') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const { page, pageSize } = parsePaginationParams(url);
    const orphansOnly = parseOptionalBoolParam(url.searchParams.get('orphansOnly')) ?? false;
    const userIdFilter = url.searchParams.get('userId')?.trim().toLowerCase() || undefined;
    if (userIdFilter && !isValidUuid(userIdFilter)) throw new CloudApiError(400, 'INVALID_REQUEST');
    const search = url.searchParams.get('search')?.trim().toLowerCase() ?? '';

    const [r2Keys, dbObjects, allUsers, allLectures] = await Promise.all([
      listAllR2AudioKeys(bucket),
      store.listAudioObjects(),
      store.listAllAdminUsers(),
      store.listAllAdminLectures(),
    ]);

    const usersById = new Map(allUsers.map((u) => [u.id, u.email]));
    const lecturesByTenantKey = new Map(
      allLectures.map((l) => [`${l.userId}:${l.id}`, l.title]),
    );

    const { rows, summary } = extractAudioRowState(
      r2Keys,
      dbObjects,
      usersById,
      lecturesByTenantKey,
      Boolean(bucket),
    );

    const filtered = rows.filter((row) => {
      if (orphansOnly && row.state !== 'orphan_r2') return false;
      if (userIdFilter && row.userId !== userIdFilter) return false;
      if (
        search &&
        !`${row.r2Key} ${row.ownerEmail ?? ''} ${row.lectureTitle ?? ''} ${row.lectureId ?? ''}`
          .toLowerCase()
          .includes(search)
      ) {
        return false;
      }
      return true;
    });

    const paged = paginateArray(filtered, page, pageSize);
    return jsonResponse({
      items: paged.items,
      summary,
      pagination: paged.pagination,
    });
  }

  if (rawPath === '/v1/admin/content/audio/cleanup-orphans') {
    if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    if (!bucket) throw new CloudApiError(503, 'STORAGE_UNAVAILABLE');
    const body = await ctx.readJsonBody();
    const dryRun = body['dryRun'] !== false;
    const requestedKeys = Array.isArray(body['r2Keys'])
      ? body['r2Keys'].filter((k): k is string => typeof k === 'string')
      : null;

    const [r2Keys, dbObjects] = await Promise.all([
      listAllR2AudioKeys(bucket),
      store.listAudioObjects(),
    ]);
    const dbKeySet = new Set(dbObjects.map((o) => o.r2Key));

    const nowMs = clock();
    const orphanEntries: Array<{ key: string; size: number }> = [];
    let skippedRecentCount = 0;
    for (const [r2Key, meta] of r2Keys.entries()) {
      if (dbKeySet.has(r2Key)) continue;
      if (requestedKeys && !requestedKeys.includes(r2Key)) continue;
      // Enforce a 10-minute grace window so in-flight uploads between R2.put and D1 metadata write are never deleted.
      if (nowMs - meta.uploadedAt < ORPHAN_CLEANUP_GRACE_WINDOW_MS) {
        skippedRecentCount += 1;
        continue;
      }
      orphanEntries.push({ key: r2Key, size: meta.size });
    }

    let deletedCount = 0;
    let freedBytes = 0;
    for (const entry of orphanEntries) {
      freedBytes += entry.size;
      if (!dryRun) {
        await bucket.delete(entry.key);
        deletedCount += 1;
      }
    }

    await audit(ctx, {
      action: dryRun ? 'content.audio_orphan_scan' : 'content.audio_orphan_cleanup',
      targetType: 'audio_storage',
      targetId: 'r2',
      outcome: 'success',
      summary: dryRun
        ? `Dry-run orphan scan found ${orphanEntries.length} unlinked object(s) (${freedBytes} bytes).`
        : `Removed ${deletedCount} orphan audio object(s), reclaiming ${freedBytes} bytes.`,
      beforeState: { scannedCount: r2Keys.size, matchedCount: orphanEntries.length, skippedRecentCount },
      afterState: { dryRun, deletedCount, freedBytes },
    });

    return jsonResponse({
      dryRun,
      scannedCount: r2Keys.size,
      matchedKeys: orphanEntries.map((e) => e.key),
      skippedRecentCount,
      deletedCount,
      freedBytes,
    });
  }

  if (rawPath === '/v1/admin/content/audio/delete') {
    if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const body = await ctx.readJsonBody();
    const r2Key = typeof body['r2Key'] === 'string' ? body['r2Key'].trim() : '';
    if (!isValidCanonicalAudioKey(r2Key)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    let freedBytes = 0;
    let found = false;
    if (bucket) {
      const head = await bucket.head(r2Key);
      if (head) {
        freedBytes = head.size;
        found = true;
        await bucket.delete(r2Key);
      }
    }
    const deletedDbRow = await store.deleteAudioObjectByKey(r2Key);
    if (deletedDbRow) {
      found = true;
      if (freedBytes === 0) freedBytes = deletedDbRow.sizeBytes;
    }
    if (!found) {
      throw new CloudApiError(404, 'AUDIO_NOT_FOUND');
    }

    await audit(ctx, {
      action: 'content.audio_delete',
      targetType: 'audio_object',
      targetId: r2Key,
      outcome: 'success',
      summary: `Deleted audio object ${r2Key} (${freedBytes} bytes).`,
      beforeState: { r2Key, sizeBytes: freedBytes },
      afterState: null,
    });

    return jsonResponse({ deleted: true, r2Key, freedBytes });
  }

  // -------------------------------------------------------------------------
  // 5b. Providers Overview & Multi-Gemini Key Pool CRUD (`/v1/admin/providers*`)
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/providers') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const [models, geminiPool] = await Promise.all([
      store.listModels({ includeUsageStats: false }),
      getKeyPool().getPoolSnapshot(),
    ]);
    return jsonResponse({
      providers: buildProviderStatusSummaries(env, models, geminiPool),
      oauth: getAdminOAuthProvidersStatus(env),
    });
  }

  if (rawPath === '/v1/admin/providers/gemini/keys') {
    if (method === 'GET') {
      const snapshot = await getKeyPool().getPoolSnapshot();
      return jsonResponse(snapshot);
    }

    if (method === 'POST') {
      const body = await ctx.readJsonBody();
      let inputs: AddProviderKeyInput[];
      if (body['keys'] !== undefined) {
        if (!Array.isArray(body['keys'])) {
          throw new CloudApiError(400, 'INVALID_REQUEST');
        }
        inputs = body['keys'] as AddProviderKeyInput[];
      } else {
        inputs = [
          {
            apiKey: body['apiKey'],
            label: body['label'],
            weight: body['weight'],
            enabled: body['enabled'],
          },
        ];
      }

      const result = await getKeyPool().addKeys(inputs);
      await audit(ctx, {
        action: 'provider_key.create',
        targetType: 'provider_key',
        targetId: result.created.length === 1 ? result.created[0]!.id : 'gemini',
        outcome: 'success',
        summary: `Added ${result.created.length} Gemini access key(s) (${result.skippedDuplicates} duplicate(s) skipped).`,
        beforeState: null,
        afterState: {
          createdCount: result.created.length,
          skippedDuplicates: result.skippedDuplicates,
          ids: result.created.map((k) => k.id),
          maskedHints: result.created.map((k) => k.maskedHint),
        },
      });
      return jsonResponse(result, 201);
    }

    throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
  }

  if (rawPath === '/v1/admin/providers/gemini/strategy') {
    if (method !== 'PATCH') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const body = await ctx.readJsonBody();
    const { before, after } = await getKeyPool().setStrategy(body['strategy']);
    await audit(ctx, {
      action: 'provider_key.update_strategy',
      targetType: 'provider_key_pool',
      targetId: 'gemini',
      outcome: 'success',
      summary: `Updated Gemini key rotation mode from ${before} to ${after}.`,
      beforeState: { strategy: before },
      afterState: { strategy: after },
    });
    return jsonResponse({ strategy: after });
  }

  if (rawPath.startsWith('/v1/admin/providers/gemini/keys/')) {
    const rest = rawPath.slice('/v1/admin/providers/gemini/keys/'.length);
    const segments = rest.split('/');
    const keyId = segments[0] ?? '';
    if (!isValidEntityId(keyId)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    if (segments.length === 2 && segments[1] === 'test') {
      if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
      const probe = await getKeyPool().probeKeyById(keyId);
      await audit(ctx, {
        action: 'provider_key.test',
        targetType: 'provider_key',
        targetId: keyId,
        outcome: probe.ok ? 'success' : 'error',
        summary: probe.summary,
        beforeState: null,
        afterState: {
          ok: probe.ok,
          status: probe.status,
          latencyMs: probe.latencyMs,
          maskedHint: probe.maskedHint,
        },
      });
      return jsonResponse({
        keyId: probe.keyId,
        ok: probe.ok,
        status: probe.status,
        latencyMs: probe.latencyMs,
        checkedAt: probe.checkedAt,
        summary: probe.summary,
        ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
      });
    }

    if (segments.length === 1) {
      if (method === 'PATCH') {
        const body = await ctx.readJsonBody();
        const { before, after } = await getKeyPool().updateKey(keyId, {
          label: body['label'],
          weight: body['weight'],
          enabled: body['enabled'],
          resetHealth: body['resetHealth'],
        });
        await audit(ctx, {
          action: 'provider_key.update',
          targetType: 'provider_key',
          targetId: keyId,
          outcome: 'success',
          summary: `Updated Gemini access key ${after.maskedHint}.`,
          beforeState: {
            label: before.label,
            weight: before.weight,
            enabled: before.enabled,
            status: before.status,
            maskedHint: before.maskedHint,
          },
          afterState: {
            label: after.label,
            weight: after.weight,
            enabled: after.enabled,
            status: after.status,
            maskedHint: after.maskedHint,
          },
        });
        return jsonResponse({ key: after });
      }

      if (method === 'DELETE') {
        const { before } = await getKeyPool().deleteKey(keyId);
        await audit(ctx, {
          action: 'provider_key.delete',
          targetType: 'provider_key',
          targetId: keyId,
          outcome: 'success',
          summary: `Deleted Gemini access key ${before.maskedHint}.`,
          beforeState: {
            id: before.id,
            label: before.label,
            maskedHint: before.maskedHint,
            weight: before.weight,
            enabled: before.enabled,
          },
          afterState: null,
        });
        return jsonResponse({ deleted: true, id: keyId });
      }

      throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    }

    throw new CloudApiError(404, 'NOT_FOUND');
  }

  // -------------------------------------------------------------------------
  // 6. System Config, Provider Health, Audit Logs & Error Feed
  // -------------------------------------------------------------------------
  if (rawPath === '/v1/admin/system/config') {
    if (method === 'GET') {
      const [cfg, models, geminiPool] = await Promise.all([
        store.getSystemConfig(),
        store.listModels(),
        getKeyPool().getPoolSnapshot(),
      ]);
      return jsonResponse(buildAdminConfigResponse(cfg, env, models, geminiPool));
    }

    if (method === 'PATCH') {
      const before = await store.getSystemConfig();
      const body = await ctx.readJsonBody();
      const patch = validateSystemConfigPatch(body);
      const updated = await store.updateSystemConfig(patch, actor.userId);
      const [models, geminiPool] = await Promise.all([
        store.listModels(),
        getKeyPool().getPoolSnapshot(),
      ]);
      await audit(ctx, {
        action: 'system.update_config',
        targetType: 'system_config',
        targetId: 'singleton',
        outcome: 'success',
        summary: 'Updated system configuration settings.',
        beforeState: {
          corsAllowedOrigins: before.corsAllowedOrigins,
          allowedUpstreamHosts: before.allowedUpstreamHosts,
          rateLimits: before.rateLimits,
          defaultUserQuotas: before.defaultUserQuotas,
          uploadCaps: before.uploadCaps,
          features: before.features,
        },
        afterState: {
          corsAllowedOrigins: updated.corsAllowedOrigins,
          allowedUpstreamHosts: updated.allowedUpstreamHosts,
          rateLimits: updated.rateLimits,
          defaultUserQuotas: updated.defaultUserQuotas,
          uploadCaps: updated.uploadCaps,
          features: updated.features,
        },
      });
      return jsonResponse({ config: buildAdminConfigResponse(updated, env, models, geminiPool) });
    }

    throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
  }

  if (rawPath.startsWith('/v1/admin/system/providers/') && rawPath.endsWith('/health-check')) {
    if (method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const providerId = rawPath.slice(
      '/v1/admin/system/providers/'.length,
      rawPath.length - '/health-check'.length,
    );
    if (providerId !== 'gemini' && providerId !== 'openai') {
      throw new CloudApiError(404, 'NOT_FOUND');
    }
    const probe = await getSynthesisModule().checkProviderHealth(providerId);
    const checkedAt = clock();
    await audit(ctx, {
      action: 'system.provider_health_check',
      targetType: 'provider',
      targetId: providerId,
      outcome: probe.ok ? 'success' : 'error',
      summary: probe.summary,
      beforeState: null,
      afterState: { ok: probe.ok, providerStatus: probe.providerStatus, responseMs: probe.responseMs },
    });
    return jsonResponse({
      provider: providerId,
      ok: probe.ok,
      status: probe.ok ? 'healthy' : probe.providerStatus === 0 ? 'unconfigured' : 'degraded',
      responseMs: probe.responseMs,
      checkedAt,
      summary: probe.summary,
      ...(probe.diagnostic ? { diagnostic: probe.diagnostic } : {}),
    });
  }

  if (rawPath === '/v1/admin/audit-logs') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const { page, pageSize } = parsePaginationParams(url);
    const outcome = url.searchParams.get('outcome')?.trim() || undefined;
    if (outcome && outcome !== 'success' && outcome !== 'denied' && outcome !== 'error') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const result = await store.listAuditLogs({
      action: url.searchParams.get('action')?.trim() || undefined,
      actorId: url.searchParams.get('actorId')?.trim() || undefined,
      targetType: url.searchParams.get('targetType')?.trim() || undefined,
      outcome: outcome as AuditOutcome | undefined,
      from: parseOptionalIntParam(url.searchParams.get('from')),
      to: parseOptionalIntParam(url.searchParams.get('to')),
      search: url.searchParams.get('search')?.trim() || undefined,
      page,
      pageSize,
    });
    return jsonResponse(result);
  }

  if (rawPath === '/v1/admin/errors') {
    if (method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
    const { page, pageSize } = parsePaginationParams(url);
    const severity = url.searchParams.get('severity')?.trim() || undefined;
    if (severity && severity !== 'info' && severity !== 'warn' && severity !== 'error') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const result = await store.listErrorLogs({
      code: url.searchParams.get('code')?.trim() || undefined,
      route: url.searchParams.get('route')?.trim() || undefined,
      severity: severity as ErrorSeverity | undefined,
      from: parseOptionalIntParam(url.searchParams.get('from')),
      to: parseOptionalIntParam(url.searchParams.get('to')),
      search: url.searchParams.get('search')?.trim() || undefined,
      page,
      pageSize,
    });
    return jsonResponse(result);
  }

  throw new CloudApiError(404, 'NOT_FOUND');
}
