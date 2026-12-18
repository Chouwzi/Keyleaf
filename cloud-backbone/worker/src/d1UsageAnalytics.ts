import {
  computeCacheHitRatePct,
  computeDeltaPct,
  computeUserQuotaPct,
  createEmptyActionBreakdownMap,
  paginateArray,
  resolveUsageRangeWindow,
  roundUsd,
  type ListUsageUsersQuery,
} from './adminStore';
import {
  type AdminLectureRow,
  type AdminModelRecord,
  type AdminOverviewRange,
  type AdminUsageActionBreakdown,
  type AdminUsageActionKey,
  type AdminUsageModelBreakdown,
  type AdminUsageSummaryResponse,
  type AdminUsageTimelinePoint,
  type AdminUsageUserCacheFootprint,
  type AdminUsageUserDetailResponse,
  type AdminUsageUsersResponse,
  type AdminUserRecord,
  type AdminUserUsageRow,
  type AccessMode,
  type D1DatabaseLike,
  type RuntimeCacheStatsSnapshot,
  type SystemConfigRecord,
  type UserRole,
  type UserStatus,
} from './types';

const AI_ACTIONS_SQL = `('chunk_synthesis', 'ask', 'polish', 'rebuild', 'visual_grounding')`;
const AI_USAGE_METRICS_SQL = `
  COUNT(*) AS reqs,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(thought_tokens), 0) AS thought_tokens,
  COALESCE(SUM(tokens_saved), 0) AS tokens_saved,
  COALESCE(SUM(CASE WHEN cache_status = 'prompt_hit' THEN 1 ELSE 0 END), 0) AS prompt_hits,
  COALESCE(SUM(CASE WHEN cache_status = 'server_hit' THEN 1 ELSE 0 END), 0) AS server_hits,
  COALESCE(SUM(CASE WHEN cache_status = 'miss' THEN 1 ELSE 0 END), 0) AS misses,
  COALESCE(SUM(CASE WHEN gross_cost_usd > 0 THEN gross_cost_usd ELSE estimated_cost_usd END), 0) AS gross_cost_usd,
  COALESCE(SUM(estimated_cost_usd), 0) AS net_cost_usd,
  COALESCE(SUM(cost_saved_usd), 0) AS cost_saved_usd`;

function mapUsageMetricsRow(r?: Record<string, unknown>) {
  const inputTokens = asInt(r?.['input_tokens']);
  const outputTokens = asInt(r?.['output_tokens']);
  const cachedInputTokens = asInt(r?.['cached_input_tokens']);
  const thoughtTokens = asInt(r?.['thought_tokens']);
  const promptHits = asInt(r?.['prompt_hits']);
  const serverHits = asInt(r?.['server_hits']);
  const misses = asInt(r?.['misses']);
  return {
    requests: asInt(r?.['reqs']),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thoughtTokens,
    totalTokens: inputTokens + outputTokens + thoughtTokens,
    tokensSaved: asInt(r?.['tokens_saved']),
    promptHits,
    serverHits,
    misses,
    cacheHitRatePct: computeCacheHitRatePct(promptHits, serverHits, misses),
    grossCostUsd: roundUsd(asFloat(r?.['gross_cost_usd'])),
    netCostUsd: roundUsd(asFloat(r?.['net_cost_usd'])),
    costSavedUsd: roundUsd(asFloat(r?.['cost_saved_usd'])),
  };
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

function escapeSqlLike(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

function buildTimeline(
  buckets: readonly string[],
  rows: readonly Record<string, unknown>[],
): AdminUsageTimelinePoint[] {
  const map = new Map(rows.map((r) => [String(r['bucket']), r]));
  return buckets.map((bucket) => ({
    bucket,
    ...mapUsageMetricsRow(map.get(bucket)),
  }));
}

function buildModelBreakdown(
  rows: readonly Record<string, unknown>[],
  models: readonly AdminModelRecord[],
  includeZeroEnabledModels: boolean,
): AdminUsageModelBreakdown[] {
  const metaMap = new Map(models.map((m) => [m.id, m]));
  const map = new Map<string, AdminUsageModelBreakdown>();

  if (includeZeroEnabledModels) {
    for (const m of models) {
      if (!m.enabled) continue;
      map.set(m.id, {
        modelId: m.id,
        displayName: m.displayName,
        provider: m.provider,
        ...mapUsageMetricsRow(),
      });
    }
  }

  for (const r of rows) {
    const modelId = String(r['model_id']);
    map.set(modelId, {
      modelId,
      displayName: metaMap.get(modelId)?.displayName ?? modelId,
      provider: String(r['provider']),
      ...mapUsageMetricsRow(r),
    });
  }

  return [...map.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || b.netCostUsd - a.netCostUsd,
  );
}

function buildActionBreakdown(
  rows: readonly Record<string, unknown>[],
): AdminUsageActionBreakdown[] {
  const map = createEmptyActionBreakdownMap();
  for (const r of rows) {
    const action = String(r['action']) as AdminUsageActionKey;
    if (!map.has(action)) continue;
    map.set(action, {
      action,
      ...mapUsageMetricsRow(r),
    });
  }
  return [...map.values()];
}

export async function queryD1UsageSummary(params: {
  db: D1DatabaseLike;
  models: readonly AdminModelRecord[];
  sysConfig: SystemConfigRecord;
  range: AdminOverviewRange;
  runtimeCacheStats: RuntimeCacheStatsSnapshot;
  nowMs: number;
}): Promise<AdminUsageSummaryResponse> {
  const { db, models, sysConfig, range, runtimeCacheStats, nowMs } = params;
  const win = resolveUsageRangeWindow(range, nowMs);

  const [
    currAiRow,
    prevAiRow,
    timelineRes,
    byModelRes,
    byActionRes,
    nonAiRow,
    syncOpsRow,
    r2TotalRow,
    errRow,
    allEventsCountRow,
    cacheRow,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}`,
      )
      .bind(win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COUNT(*) AS ai_requests,
                COALESCE(SUM(input_tokens + output_tokens + thought_tokens), 0) AS total_tokens
         FROM usage_events
         WHERE created_at >= ? AND created_at < ? AND action IN ${AI_ACTIONS_SQL}`,
      )
      .bind(win.prevWindowStart, win.windowStart)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT strftime('${win.sqlBucketFmt}', created_at / 1000, 'unixepoch') AS bucket, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY bucket`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT model_id, MIN(provider) AS provider, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY model_id`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT action, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY action`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN action = 'sync' THEN 1 ELSE 0 END), 0) AS sync_events,
                COALESCE(SUM(CASE WHEN action = 'audio_upload' THEN audio_bytes ELSE 0 END), 0) AS audio_upload_bytes
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ?`,
      )
      .bind(win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM sync_ops WHERE created_at >= ? AND created_at <= ?`)
      .bind(win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM audio_objects`)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COUNT(*) AS error_count,
                COALESCE(SUM(CASE WHEN status_code = 429 OR error_code IN ('RATE_LIMITED', 'QUOTA_EXCEEDED') THEN 1 ELSE 0 END), 0) AS rate_limited
         FROM server_error_logs
         WHERE created_at >= ? AND created_at <= ?`,
      )
      .bind(win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_events WHERE created_at >= ? AND created_at <= ?`)
      .bind(win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END), 0) AS active_entries,
                COALESCE(SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired_entries,
                COALESCE(SUM(size_bytes), 0) AS total_bytes,
                COALESCE(SUM(hit_count), 0) AS total_hits,
                COALESCE(SUM(hit_count * estimated_cost_usd), 0) AS total_cost_saved_usd,
                COALESCE(SUM(hit_count * (input_tokens + output_tokens + thought_tokens)), 0) AS total_tokens_saved
         FROM synthesis_cache`,
      )
      .bind(nowMs, nowMs)
      .first<Record<string, unknown>>(),
  ]);

  const totalEvents = asInt(allEventsCountRow?.['cnt']);
  let p95ResponseMs = 0;
  if (totalEvents > 0) {
    const p95Offset = Math.min(totalEvents - 1, Math.max(0, Math.ceil(totalEvents * 0.95) - 1));
    const p95Row = await db
      .prepare(
        `SELECT latency_ms FROM usage_events
         WHERE created_at >= ? AND created_at <= ?
         ORDER BY latency_ms ASC LIMIT 1 OFFSET ?`,
      )
      .bind(win.windowStart, nowMs, p95Offset)
      .first<Record<string, unknown>>();
    p95ResponseMs = Math.round(asFloat(p95Row?.['latency_ms']));
  }

  const m = mapUsageMetricsRow(currAiRow ?? undefined);
  const savingsPct =
    m.grossCostUsd > 0 ? Math.round((m.costSavedUsd / m.grossCostUsd) * 1000) / 10 : 0;

  return {
    range,
    generatedAt: nowMs,
    totals: {
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cachedInputTokens: m.cachedInputTokens,
      thoughtTokens: m.thoughtTokens,
      totalTokens: m.totalTokens,
      tokensSaved: m.tokensSaved,
      totalTokensDeltaPct: computeDeltaPct(m.totalTokens, asInt(prevAiRow?.['total_tokens'])),
      aiRequests: m.requests,
      aiRequestsDeltaPct: computeDeltaPct(m.requests, asInt(prevAiRow?.['ai_requests'])),
      cacheHits: {
        promptHits: m.promptHits,
        serverHits: m.serverHits,
        misses: m.misses,
        hitRatePct: m.cacheHitRatePct,
      },
      grossCostUsd: m.grossCostUsd,
      netCostUsd: m.netCostUsd,
      costSavedUsd: m.costSavedUsd,
      savingsPct,
      syncOps: Math.max(asInt(syncOpsRow?.['cnt']), asInt(nonAiRow?.['sync_events'])),
      audioUploadBytes: asInt(nonAiRow?.['audio_upload_bytes']),
      r2StorageBytes: asInt(r2TotalRow?.['total_bytes']),
      errorCount: asInt(errRow?.['error_count']),
      rateLimitedCount: asInt(errRow?.['rate_limited']),
      p95ResponseMs,
    },
    series: {
      timeline: buildTimeline(win.buckets, timelineRes.results),
      byModel: buildModelBreakdown(byModelRes.results, models, true),
      byAction: buildActionBreakdown(byActionRes.results),
    },
    cache: {
      enabled: sysConfig.features.responseCacheEnabled,
      ttlSec: sysConfig.features.responseCacheTtlSec,
      activeEntries: asInt(cacheRow?.['active_entries']),
      expiredEntries: asInt(cacheRow?.['expired_entries']),
      totalBytes: asInt(cacheRow?.['total_bytes']),
      totalHits: asInt(cacheRow?.['total_hits']),
      totalCostSavedUsd: roundUsd(asFloat(cacheRow?.['total_cost_saved_usd'])),
      totalTokensSaved: asInt(cacheRow?.['total_tokens_saved']),
      runtime: runtimeCacheStats,
    },
  };
}

function mapCacheFootprint(cache?: Record<string, unknown>): AdminUsageUserCacheFootprint {
  return {
    activeEntries: asInt(cache?.['entries']),
    totalBytes: asInt(cache?.['bytes']),
    totalHits: asInt(cache?.['hits']),
    tokensSaved: asInt(cache?.['tokens_saved']),
    costSavedUsd: roundUsd(asFloat(cache?.['cost_saved_usd'])),
  };
}

function hydrateUserUsageRow(params: {
  u: Record<string, unknown>;
  ai?: Record<string, unknown>;
  nonAi?: Record<string, unknown>;
  syncOpsCount: number;
  r2StorageBytes: number;
  err?: Record<string, unknown>;
  cache?: Record<string, unknown>;
}): AdminUserUsageRow {
  const { u, ai, nonAi, syncOpsCount, r2StorageBytes, err, cache } = params;
  const monthlyRequestLimit = asInt(u['monthly_request_limit'], 2000);
  const monthlyTokenLimit = asInt(u['monthly_token_limit'], 5_000_000);
  const r2StorageLimitBytes = asInt(u['r2_storage_limit_bytes'], 1_073_741_824);
  const monthlyRequestsUsed = asInt(u['monthly_requests_used']);
  const monthlyTokensUsed = asInt(u['monthly_tokens_used']);
  const monthlyCachedTokensUsed = asInt(u['monthly_cached_tokens_used']);

  const aiMetrics = mapUsageMetricsRow(ai);

  return {
    userId: String(u['id']),
    email: String(u['email']).toLowerCase(),
    displayName: String(u['display_name'] ?? ''),
    role: String(u['role']) as UserRole,
    status: String(u['status']) as UserStatus,
    accessMode: String(u['access_mode'] ?? 'hosted') as AccessMode,
    quotas: {
      monthlyRequestLimit,
      monthlyTokenLimit,
      r2StorageLimitBytes,
    },
    monthlyUsage: {
      monthlyRequestsUsed,
      monthlyTokensUsed,
      monthlyCachedTokensUsed,
      r2StorageUsedBytes: r2StorageBytes,
      quotaPct: computeUserQuotaPct({
        monthlyRequestLimit,
        monthlyRequestsUsed,
        monthlyTokenLimit,
        monthlyTokensUsed,
        r2StorageLimitBytes,
        r2StorageUsedBytes: r2StorageBytes,
      }),
      quotaResetAt: asInt(u['quota_reset_at']),
    },
    period: {
      aiRequests: aiMetrics.requests,
      ...aiMetrics,
      syncOps: Math.max(syncOpsCount, asInt(nonAi?.['sync_events'])),
      audioUploadBytes: asInt(nonAi?.['audio_upload_bytes']),
      errorCount: asInt(err?.['error_count']),
      rateLimitedCount: asInt(err?.['rate_limited']),
    },
    cacheFootprint: mapCacheFootprint(cache),
    lastActiveAt: asNullableInt(u['last_active_at']),
  };
}

export function sortAndFilterUsageUserRows(
  rows: readonly AdminUserUsageRow[],
  query: ListUsageUsersQuery,
): {
  filtered: AdminUserUsageRow[];
  totals: AdminUsageUsersResponse['totals'];
} {
  const filtered = rows.filter((row) => {
    if (query.quotaStatus === 'near_quota' && row.monthlyUsage.quotaPct < 80) return false;
    if (query.quotaStatus === 'over_limit' && row.monthlyUsage.quotaPct < 100) return false;
    return true;
  });

  const dir = query.order === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    let cmp = 0;
    switch (query.sort) {
      case 'cachedTokens':
        cmp = a.period.tokensSaved - b.period.tokensSaved;
        break;
      case 'cacheHitRate':
        cmp = a.period.cacheHitRatePct - b.period.cacheHitRatePct;
        break;
      case 'cost':
        cmp = a.period.netCostUsd - b.period.netCostUsd;
        break;
      case 'requests':
        cmp = a.period.requests - b.period.requests;
        break;
      case 'storage':
        cmp = a.monthlyUsage.r2StorageUsedBytes - b.monthlyUsage.r2StorageUsedBytes;
        break;
      case 'quotaPct':
        cmp = a.monthlyUsage.quotaPct - b.monthlyUsage.quotaPct;
        break;
      default:
        cmp = a.period.totalTokens - b.period.totalTokens;
        break;
    }
    if (cmp !== 0) return dir * cmp;
    return a.email.localeCompare(b.email);
  });

  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let thoughtTokens = 0;
  let totalTokens = 0;
  let tokensSaved = 0;
  let promptHits = 0;
  let serverHits = 0;
  let misses = 0;
  let grossCostUsd = 0;
  let netCostUsd = 0;
  let costSavedUsd = 0;
  let r2StorageBytes = 0;
  let cacheEntries = 0;
  let cacheBytes = 0;

  for (const row of filtered) {
    requests += row.period.requests;
    inputTokens += row.period.inputTokens;
    outputTokens += row.period.outputTokens;
    cachedInputTokens += row.period.cachedInputTokens;
    thoughtTokens += row.period.thoughtTokens;
    totalTokens += row.period.totalTokens;
    tokensSaved += row.period.tokensSaved;
    promptHits += row.period.promptHits;
    serverHits += row.period.serverHits;
    misses += row.period.misses;
    grossCostUsd += row.period.grossCostUsd;
    netCostUsd += row.period.netCostUsd;
    costSavedUsd += row.period.costSavedUsd;
    r2StorageBytes += row.monthlyUsage.r2StorageUsedBytes;
    cacheEntries += row.cacheFootprint.activeEntries;
    cacheBytes += row.cacheFootprint.totalBytes;
  }

  return {
    filtered,
    totals: {
      usersCount: filtered.length,
      requests,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      thoughtTokens,
      totalTokens,
      tokensSaved,
      cacheHitRatePct: computeCacheHitRatePct(promptHits, serverHits, misses),
      grossCostUsd: roundUsd(grossCostUsd),
      netCostUsd: roundUsd(netCostUsd),
      costSavedUsd: roundUsd(costSavedUsd),
      r2StorageBytes,
      cacheEntries,
      cacheBytes,
    },
  };
}

export async function queryD1UsageUsers(params: {
  db: D1DatabaseLike;
  query: ListUsageUsersQuery;
  nowMs: number;
}): Promise<AdminUsageUsersResponse> {
  const { db, query, nowMs } = params;
  const win = resolveUsageRangeWindow(query.range, nowMs);

  const whereParts: string[] = [];
  const sqlParams: unknown[] = [];
  if (query.mode) {
    whereParts.push(`access_mode = ?`);
    sqlParams.push(query.mode);
  }
  const search = query.search?.trim().toLowerCase() ?? '';
  if (search) {
    const pattern = escapeSqlLike(search);
    whereParts.push(
      `(lower(email) LIKE ? ESCAPE '\\' OR lower(display_name) LIKE ? ESCAPE '\\' OR lower(id) LIKE ? ESCAPE '\\')`,
    );
    sqlParams.push(pattern, pattern, pattern);
  }
  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

  const [usersRes, aiRes, nonAiRes, syncOpsRes, audioRes, errRes, cacheRes] = await Promise.all([
    db.prepare(`SELECT * FROM users ${whereSql}`).bind(...sqlParams).all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT user_id, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY user_id`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT user_id,
                COALESCE(SUM(CASE WHEN action = 'sync' THEN 1 ELSE 0 END), 0) AS sync_events,
                COALESCE(SUM(CASE WHEN action = 'audio_upload' THEN audio_bytes ELSE 0 END), 0) AS audio_upload_bytes
         FROM usage_events
         WHERE created_at >= ? AND created_at <= ?
         GROUP BY user_id`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT user_id, COUNT(*) AS cnt
         FROM sync_ops
         WHERE created_at >= ? AND created_at <= ?
         GROUP BY user_id`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT user_id, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM audio_objects GROUP BY user_id`)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS error_count,
                COALESCE(SUM(CASE WHEN status_code = 429 OR error_code IN ('RATE_LIMITED', 'QUOTA_EXCEEDED') THEN 1 ELSE 0 END), 0) AS rate_limited
         FROM server_error_logs
         WHERE user_id IS NOT NULL AND created_at >= ? AND created_at <= ?
         GROUP BY user_id`,
      )
      .bind(win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS entries,
                COALESCE(SUM(size_bytes), 0) AS bytes,
                COALESCE(SUM(hit_count), 0) AS hits,
                COALESCE(SUM(hit_count * (input_tokens + output_tokens + thought_tokens)), 0) AS tokens_saved,
                COALESCE(SUM(hit_count * estimated_cost_usd), 0) AS cost_saved_usd
         FROM synthesis_cache
         WHERE expires_at > ?
         GROUP BY user_id`,
      )
      .bind(nowMs)
      .all<Record<string, unknown>>(),
  ]);

  const aiMap = new Map(aiRes.results.map((r) => [String(r['user_id']), r]));
  const nonAiMap = new Map(nonAiRes.results.map((r) => [String(r['user_id']), r]));
  const syncMap = new Map(syncOpsRes.results.map((r) => [String(r['user_id']), asInt(r['cnt'])]));
  const audioMap = new Map(audioRes.results.map((r) => [String(r['user_id']), asInt(r['total_bytes'])]));
  const errMap = new Map(errRes.results.map((r) => [String(r['user_id']), r]));
  const cacheMap = new Map(cacheRes.results.map((r) => [String(r['user_id']), r]));

  const hydrated = usersRes.results.map((u) => {
    const uid = String(u['id']);
    return hydrateUserUsageRow({
      u,
      ai: aiMap.get(uid),
      nonAi: nonAiMap.get(uid),
      syncOpsCount: syncMap.get(uid) ?? 0,
      r2StorageBytes: audioMap.get(uid) ?? 0,
      err: errMap.get(uid),
      cache: cacheMap.get(uid),
    });
  });

  const { filtered, totals } = sortAndFilterUsageUserRows(hydrated, query);
  const paged = paginateArray(filtered, query.page, query.pageSize);
  return {
    range: query.range,
    generatedAt: nowMs,
    items: paged.items,
    pagination: paged.pagination,
    totals,
  };
}

export async function queryD1UsageUserDetail(params: {
  db: D1DatabaseLike;
  models: readonly AdminModelRecord[];
  adminUser: AdminUserRecord;
  range: AdminOverviewRange;
  listRecentLectures: (uid: string) => Promise<AdminLectureRow[]>;
  nowMs: number;
}): Promise<AdminUsageUserDetailResponse> {
  const { db, models, adminUser, range, listRecentLectures, nowMs } = params;
  const uid = adminUser.id.toLowerCase();
  const win = resolveUsageRangeWindow(range, nowMs);

  const [
    aiRow,
    nonAiRow,
    syncOpsRow,
    errRow,
    cacheRow,
    timelineRes,
    byModelRes,
    byActionRes,
    recentLectures,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}`,
      )
      .bind(uid, win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN action = 'sync' THEN 1 ELSE 0 END), 0) AS sync_events,
                COALESCE(SUM(CASE WHEN action = 'audio_upload' THEN audio_bytes ELSE 0 END), 0) AS audio_upload_bytes
         FROM usage_events
         WHERE user_id = ? AND created_at >= ? AND created_at <= ?`,
      )
      .bind(uid, win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM sync_ops WHERE user_id = ? AND created_at >= ? AND created_at <= ?`)
      .bind(uid, win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COUNT(*) AS error_count,
                COALESCE(SUM(CASE WHEN status_code = 429 OR error_code IN ('RATE_LIMITED', 'QUOTA_EXCEEDED') THEN 1 ELSE 0 END), 0) AS rate_limited
         FROM server_error_logs
         WHERE user_id = ? AND created_at >= ? AND created_at <= ?`,
      )
      .bind(uid, win.windowStart, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT COUNT(*) AS entries,
                COALESCE(SUM(size_bytes), 0) AS bytes,
                COALESCE(SUM(hit_count), 0) AS hits,
                COALESCE(SUM(hit_count * (input_tokens + output_tokens + thought_tokens)), 0) AS tokens_saved,
                COALESCE(SUM(hit_count * estimated_cost_usd), 0) AS cost_saved_usd
         FROM synthesis_cache
         WHERE user_id = ? AND expires_at > ?`,
      )
      .bind(uid, nowMs)
      .first<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT strftime('${win.sqlBucketFmt}', created_at / 1000, 'unixepoch') AS bucket, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY bucket`,
      )
      .bind(uid, win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT model_id, MIN(provider) AS provider, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY model_id`,
      )
      .bind(uid, win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT action, ${AI_USAGE_METRICS_SQL}
         FROM usage_events
         WHERE user_id = ? AND created_at >= ? AND created_at <= ? AND action IN ${AI_ACTIONS_SQL}
         GROUP BY action`,
      )
      .bind(uid, win.windowStart, nowMs)
      .all<Record<string, unknown>>(),
    listRecentLectures(uid),
  ]);

  const aiMetrics = mapUsageMetricsRow(aiRow ?? undefined);
  const cacheFootprint = mapCacheFootprint(cacheRow ?? undefined);

  return {
    range,
    generatedAt: nowMs,
    user: adminUser,
    period: {
      aiRequests: aiMetrics.requests,
      ...aiMetrics,
      syncOps: Math.max(asInt(syncOpsRow?.['cnt']), asInt(nonAiRow?.['sync_events'])),
      audioUploadBytes: asInt(nonAiRow?.['audio_upload_bytes']),
      errorCount: asInt(errRow?.['error_count']),
      rateLimitedCount: asInt(errRow?.['rate_limited']),
    },
    timeline: buildTimeline(win.buckets, timelineRes.results),
    byModel: buildModelBreakdown(byModelRes.results, models, false),
    byAction: buildActionBreakdown(byActionRes.results),
    cacheFootprint,
    recentLectures,
  };
}
