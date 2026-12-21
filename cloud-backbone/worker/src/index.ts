import { handleAdminRequest, type AdminActor } from './adminRoutes';
import type { ControlPlaneStore } from './adminStore';
import {
  constantTimeEqual,
  createJwksFetcher,
  extractBearerToken,
  generateEs256KeyPair,
  hashPasswordPbkdf2,
  importEs256SigningKey,
  JwtAuthError,
  peekUnverifiedJwtIssuer,
  runDummyPasswordWork,
  sha256HexString,
  signEs256Jwt,
  verifyPasswordPbkdf2,
  verifySupabaseJwt,
  type Es256SigningKeyBundle,
  type JwksDocument,
  type JwksResolverFn,
  type JwtVerificationConfig,
  type VerifiedSupabaseClaims,
} from './auth';
import {
  D1AdminStore,
  D1SyncStorageBackend,
  getSystemConfigCacheStats,
} from './d1Storage';
import { GeminiKeyPool, GeminiKeyPoolRuntime, parseEnvGeminiKeys } from './geminiKeyPool';
import {
  buildPublicModelCatalogResponse,
  estimateDetailedUsageCostUsd,
  resolveSynthesisModelFromCatalog,
  resolveVisionModelFromCatalog,
} from './modelCatalog';
import {
  DEFAULT_GEMINI_MODEL,
  formatSynthesisSse,
  NoteSynthesisModule,
  type SynthesisAction,
  type SynthesisRequestInput,
  type SynthesisResult,
  type UpstreamTimeoutOptions,
} from './noteSynthesis';
import {
  getOAuthProvidersPublicStatus,
  handleOAuthCallback,
  handleOAuthStart,
  isOAuthProviderId,
} from './oauth';
import {
  createRequestId,
  logStructuredRequest,
  recordSanitizedError,
} from './observability';
import { OpLogSyncEngine, type SyncOpInput } from './opLogSync';
import {
  DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
  handleR2AudioDelete,
  handleR2AudioDownload,
  handleR2AudioUpload,
} from './r2Audio';
import {
  enforceAudioStorageQuota,
  enforceEdgeRateLimit,
  enforceRateLimit,
  extractClientIp,
  type RateLimitGroup,
} from './rateLimit';
import { SupabasePostgrestStorageBackend } from './supabaseStorage';
import {
  bindDefaultFetch,
  CLOUD_BACKBONE_VERSION,
  CloudApiError,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  isValidEmail,
  isValidModelId,
  jsonResponse,
  maskSecretHint,
  normalizeEmail,
  parseCsvAllowlist,
  readLimitedBytes,
  stripTrailingSlashes,
  USER_ERROR_MESSAGES,
  VALID_SYNTHESIS_ACTIONS,
  validateCorsOriginEntry,
  type CacheableSynthesisAction,
  type ExecutionContextLike,
  type RuntimeCacheStatsSnapshot,
  type StoredUserRecord,
  type SystemConfigRecord,
  type VisualGroundingRequestInput,
  type VisualGroundingResult,
  type WorkerEnv,
} from './types';

const DEFAULT_MAX_JSON_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_SYNTHESIS_BODY_BYTES = 8_388_608; // 8 MiB
const MAX_SYNTHESIS_CACHE_ENTRY_BYTES = 131_072; // 128 KiB
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const CACHEABLE_SYNTHESIS_ACTIONS: ReadonlySet<string> = new Set<CacheableSynthesisAction>([
  'ask',
  'polish',
  'rebuild',
]);
const MAX_VISUAL_GROUNDING_BODY_BYTES = 3 * 1024 * 1024; // 3 MiB cap for up to 3x600 KiB vision frames + metadata
const MAX_VISION_IN_FLIGHT_PER_USER = 2;
const ESTIMATED_VISION_TOKENS_PER_CALL = 1000;
const DEFAULT_LOCAL_AUTH_ISSUER = 'https://auth.keyleaf.local/v1/auth';
const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const BOOTSTRAP_ADMIN_UUID = '00000000-0000-4000-8000-000000000001';
const BOOTSTRAP_SYSTEM_EMAIL = 'bootstrap-system@keyleaf.local';
const STATIC_ASSET_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";
const APP_ASSET_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";
const STATIC_FILE_EXTENSION_RE = /\.[a-z0-9]{1,12}$/i;
const APP_PWA_MEDIA_PATH_RE = /^\/app\/(?:icons|screenshots)\/[a-z0-9][a-z0-9._-]*$/i;

interface CloudBackboneDependencies {
  syncEngine?: OpLogSyncEngine;
  adminStore?: ControlPlaneStore;
  synthesisModule?: NoteSynthesisModule;
  upstreamTimeouts?: UpstreamTimeoutOptions;
  jwksResolver?: () => Promise<JwksDocument>;
  googleJwksResolver?: JwksResolverFn;
  clock?: () => number;
  fetchFn?: typeof fetch;
  logSink?: (line: string) => void;
}

interface AuthSessionUserPayload {
  id: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  accessMode: StoredUserRecord['accessMode'];
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveDefaultGeminiModel(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && isValidModelId(trimmed) ? trimmed : DEFAULT_GEMINI_MODEL;
}

function parseAllowedOrigins(
  env: WorkerEnv,
  adminOverrideOrigins?: readonly string[],
): ReadonlySet<string> {
  // When an administrator explicitly saves CORS origins in system_config, treat that list as authoritative.
  const entries =
    adminOverrideOrigins !== undefined
      ? [...adminOverrideOrigins]
      : parseCsvAllowlist(env.ALLOWED_ORIGINS, []);
  const normalized = new Set<string>();
  for (const entry of entries) {
    const valid = validateCorsOriginEntry(entry);
    if (valid) {
      normalized.add(valid);
    }
  }
  return normalized;
}

function applyStaticAssetSecurityHeaders(response: Response, pathname: string = '/'): Response {
  const isAppPath = pathname === '/app' || pathname.startsWith('/app/');
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', isAppPath ? APP_ASSET_CSP : STATIC_ASSET_CSP);
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set(
    'Permissions-Policy',
    isAppPath
      ? 'camera=(), microphone=(self), display-capture=(self), geolocation=(), payment=()'
      : 'camera=(), microphone=(), geolocation=(), payment=()',
  );
  if (pathname === '/app/sw.js') {
    headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    if (response.status === 200) {
      headers.set('Content-Type', 'application/javascript; charset=utf-8');
    }
  } else if (pathname === '/app/manifest.webmanifest' && response.status === 200) {
    headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
    headers.set('Cache-Control', 'public, max-age=3600');
  } else if (
    response.status === 200 &&
    !pathname.includes('..') &&
    APP_PWA_MEDIA_PATH_RE.test(pathname)
  ) {
    headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function applySecurityAndCorsHeaders(
  response: Response,
  allowedOrigin: string | null,
  requestId: string,
): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('X-Request-Id', requestId);
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    headers.set(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Range, Accept, X-Keyleaf-Duration-Ms',
    );
    headers.set(
      'Access-Control-Expose-Headers',
      'Content-Range, Accept-Ranges, Content-Length, ETag, Retry-After, X-Request-Id, X-Keyleaf-Cache',
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const bytes = await readLimitedBytes(request, maxBytes, 'BODY_TOO_LARGE');
  if (bytes.byteLength === 0) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  return parsed as Record<string, unknown>;
}

function getLocalAuthIssuer(env: WorkerEnv): string {
  const configured = env.AUTH_JWT_ISSUER?.trim();
  if (configured) {
    return stripTrailingSlashes(configured);
  }
  return DEFAULT_LOCAL_AUTH_ISSUER;
}

function isLocalAuthEnabled(env: WorkerEnv, deps: CloudBackboneDependencies): boolean {
  if (env.AUTH_JWT_PRIVATE_JWK?.trim()) {
    return true;
  }
  // Ephemeral ES256 keys are permitted ONLY in explicit test environments when Supabase Auth is not configured.
  const envName = env.ENVIRONMENT?.trim().toLowerCase() ?? 'production';
  return envName === 'test' && !hasSupabaseJwtConfigured(env, deps);
}

function hasSupabaseJwtConfigured(
  env: WorkerEnv,
  deps: CloudBackboneDependencies,
): boolean {
  if (deps.jwksResolver) return true;
  if (env.SUPABASE_JWKS_JSON && env.SUPABASE_JWKS_JSON.trim().length > 0) return true;
  const issuer = env.SUPABASE_ISSUER?.trim() ?? '';
  const jwksUrl = env.SUPABASE_JWKS_URL?.trim() ?? '';
  if (!issuer || !jwksUrl) return false;
  // Ignore unconfigured placeholder URLs in wrangler.jsonc unless fetchFn is explicitly mocked in tests.
  if (issuer.includes('project-ref.supabase.co') && !deps.fetchFn) return false;
  return true;
}

function hasSynthesisCacheBypassHeader(request: Request): boolean {
  const cc = (request.headers.get('cache-control') ?? '').toLowerCase();
  return cc.includes('no-cache') || cc.includes('no-store');
}

function hasCacheableSynthesisContent(input: SynthesisRequestInput): boolean {
  return (
    input.existingBlocks.length > 0 ||
    (typeof input.question === 'string' && input.question.trim().length > 0) ||
    (typeof input.transcriptHint === 'string' && input.transcriptHint.trim().length > 0) ||
    (typeof input.fullTranscript === 'string' && input.fullTranscript.trim().length > 0)
  );
}

async function computeSynthesisCacheKey(
  userId: string,
  input: SynthesisRequestInput,
): Promise<string> {
  if (
    (input.courseGlossary !== undefined && typeof input.courseGlossary !== 'string') ||
    (input.transcriptHint !== undefined && typeof input.transcriptHint !== 'string') ||
    (input.fullTranscript !== undefined && typeof input.fullTranscript !== 'string') ||
    (input.question !== undefined && typeof input.question !== 'string')
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const normalizedBlocks: unknown[] = [];
  for (const b of input.existingBlocks) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    normalizedBlocks.push([
      b.id,
      b.sortKey,
      b.type,
      b.status,
      b.contentMd,
      b.codeLang ?? null,
      b.calloutKind ?? null,
      b.revision ?? null,
      typeof b.audioStartMs === 'number' && Number.isFinite(b.audioStartMs) ? b.audioStartMs : 0,
      typeof b.audioEndMs === 'number' && Number.isFinite(b.audioEndMs) ? b.audioEndMs : 0,
    ]);
  }
  const prefs = input.preferences
    ? {
        summaryStyle: input.preferences.summaryStyle ?? null,
        customSummaryPrompt: input.preferences.customSummaryPrompt ?? null,
        finalReviewDepth: input.preferences.finalReviewDepth ?? null,
        capturePace: input.preferences.capturePace ?? null,
      }
    : null;
  const canonical = JSON.stringify({
    v: 2,
    userId: userId.toLowerCase(),
    action: input.action,
    provider: input.provider ?? 'gemini',
    model: input.model ?? '',
    lectureId: input.lectureId,
    question: input.question ?? null,
    transcriptHint: input.transcriptHint ?? null,
    fullTranscript: input.fullTranscript ?? null,
    courseGlossary: input.courseGlossary ?? null,
    preferences: prefs,
    existingBlocks: normalizedBlocks,
  });
  return sha256HexString(canonical);
}

function resolveSupabaseJwtConfig(
  env: WorkerEnv,
  deps: CloudBackboneDependencies,
  jwksFetcherCache: Map<string, JwksResolverFn>,
  onJwksCacheLookup?: (hit: boolean) => void,
): JwtVerificationConfig {
  const issuer = env.SUPABASE_ISSUER?.trim();
  if (!issuer) {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  const audience = env.SUPABASE_AUDIENCE?.trim() || 'authenticated';

  if (deps.jwksResolver) {
    return { issuer, audience, jwks: deps.jwksResolver };
  }

  if (env.SUPABASE_JWKS_JSON && env.SUPABASE_JWKS_JSON.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.SUPABASE_JWKS_JSON);
    } catch {
      throw new CloudApiError(500, 'INTERNAL_ERROR');
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as JwksDocument).keys)) {
      throw new CloudApiError(500, 'INTERNAL_ERROR');
    }
    return { issuer, audience, jwks: parsed as JwksDocument };
  }

  const jwksUrl = env.SUPABASE_JWKS_URL?.trim();
  if (!jwksUrl) {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }

  let issuerHost: string;
  try {
    issuerHost = new URL(issuer).hostname.toLowerCase();
  } catch {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }

  const cacheKey = `${issuerHost}|${jwksUrl}`;
  let jwks = jwksFetcherCache.get(cacheKey);
  if (!jwks) {
    // Pin JWKS host strictly to the configured Supabase issuer host to prevent JWKS SSRF/redirection.
    jwks = createJwksFetcher({
      jwksUrl,
      allowedHosts: [issuerHost],
      cacheTtlMs: JWKS_CACHE_TTL_MS,
      fetchFn: deps.fetchFn,
      clock: deps.clock,
      onCacheLookup: onJwksCacheLookup,
    });
    jwksFetcherCache.set(cacheKey, jwks);
  }

  return { issuer, audience, jwks };
}

function getRawPathname(requestUrl: string): string {
  // Preserve percent-encoding in the raw path segment so traversal encodings (%2e%2e, %2f) are caught.
  const schemeIdx = requestUrl.indexOf('://');
  if (schemeIdx < 0) return '/';
  const pathStart = requestUrl.indexOf('/', schemeIdx + 3);
  if (pathStart < 0) return '/';
  const queryIdx = requestUrl.indexOf('?', pathStart);
  const hashIdx = requestUrl.indexOf('#', pathStart);
  let end = requestUrl.length;
  if (queryIdx >= 0 && queryIdx < end) end = queryIdx;
  if (hashIdx >= 0 && hashIdx < end) end = hashIdx;
  return requestUrl.slice(pathStart, end);
}

/**
 * Checks whether an external JWT carries a server-verified email claim.
 *
 * Security boundary: NEVER trust `user_metadata.email_verified` — in Supabase Auth (GoTrue),
 * `user_metadata` is client-writable via `supabase.auth.updateUser({ data })`.
 *
 * Note on Supabase Auth compatibility: Standard Supabase JWTs omit top-level and
 * `app_metadata.email_verified`. External Supabase admins must therefore be authorized via
 * `ADMIN_USER_IDS`, `app_metadata.role === 'admin'`, Worker-native
 * `ADMIN_BOOTSTRAP_EMAIL`/`ADMIN_BOOTSTRAP_PASSWORD`, or a Supabase Custom Access Token Hook
 * emitting top-level `email_verified: true` or `app_metadata.email_verified: true`.
 */
function hasVerifiedEmailClaim(claims: VerifiedSupabaseClaims): boolean {
  if (claims.raw['email_verified'] === true) {
    return true;
  }
  const appMeta = claims.raw['app_metadata'];
  if (appMeta && typeof appMeta === 'object' && !Array.isArray(appMeta)) {
    return (appMeta as Record<string, unknown>)['email_verified'] === true;
  }
  return false;
}

function isConfiguredAdminIdentity(
  env: WorkerEnv,
  userId: string,
  email?: string,
  emailVerified: boolean = true,
): boolean {
  const adminIds = new Set(
    parseCsvAllowlist(env.ADMIN_USER_IDS, []).map((id) => id.toLowerCase()),
  );
  if (userId && adminIds.has(userId.toLowerCase())) return true;

  if (!emailVerified || !email) return false;

  const adminEmails = new Set(
    parseCsvAllowlist(env.ADMIN_EMAILS, []).map((e) => normalizeEmail(e)),
  );
  const bootstrapEmail = env.ADMIN_BOOTSTRAP_EMAIL?.trim();
  if (bootstrapEmail) {
    adminEmails.add(normalizeEmail(bootstrapEmail));
  }
  return adminEmails.has(normalizeEmail(email));
}

function isAdminFromVerifiedClaims(claims: VerifiedSupabaseClaims): boolean {
  const appMeta = claims.raw['app_metadata'];
  if (appMeta && typeof appMeta === 'object' && !Array.isArray(appMeta)) {
    return (appMeta as Record<string, unknown>)['role'] === 'admin';
  }
  return false;
}

interface VisionInFlightState {
  inFlight: number;
  reservedTokens: number;
}

function acquireVisionInFlightSlot(
  tracker: Map<string, VisionInFlightState>,
  user: StoredUserRecord,
): void {
  const state = tracker.get(user.id) ?? { inFlight: 0, reservedTokens: 0 };
  if (state.inFlight >= MAX_VISION_IN_FLIGHT_PER_USER) {
    throw new CloudApiError(429, 'RATE_LIMITED', undefined, 5);
  }
  if (
    user.monthlyTokenLimit >= 0 &&
    user.monthlyTokensUsed + state.reservedTokens >= user.monthlyTokenLimit
  ) {
    throw new CloudApiError(429, 'QUOTA_EXCEEDED');
  }
  tracker.set(user.id, {
    inFlight: state.inFlight + 1,
    reservedTokens: state.reservedTokens + ESTIMATED_VISION_TOKENS_PER_CALL,
  });
}

function releaseVisionInFlightSlot(
  tracker: Map<string, VisionInFlightState>,
  userId: string,
): void {
  const state = tracker.get(userId);
  if (!state) return;
  const nextInFlight = state.inFlight - 1;
  if (nextInFlight <= 0) {
    tracker.delete(userId);
    return;
  }
  tracker.set(userId, {
    inFlight: nextInFlight,
    reservedTokens: Math.max(0, state.reservedTokens - ESTIMATED_VISION_TOKENS_PER_CALL),
  });
}

async function recordVisualGroundingAccounting(params: {
  adminStore: ControlPlaneStore;
  userId: string;
  requestId: string;
  method: string;
  route: string;
  startedAt: number;
  doneMs: number;
  resolvedModel: ReturnType<typeof resolveVisionModelFromCatalog>;
  visualResult: VisualGroundingResult;
  logSink?: (line: string) => void;
}): Promise<void> {
  const { adminStore, userId, visualResult, resolvedModel, doneMs } = params;
  const inputTokens = visualResult.usage?.inputTokens ?? 0;
  const outputTokens = visualResult.usage?.outputTokens ?? 0;
  const totalTokens = visualResult.usage?.totalTokens ?? inputTokens + outputTokens;
  const detailedCost = estimateDetailedUsageCostUsd(resolvedModel, {
    inputTokens,
    outputTokens,
    provider: visualResult.provider,
  });

  const settled = await Promise.allSettled([
    adminStore.recordUsageEvent({
      userId,
      lectureId: visualResult.lectureId,
      action: 'visual_grounding',
      provider: visualResult.provider,
      modelId: visualResult.model,
      clientMode: 'hosted',
      statusCode: 200,
      latencyMs: visualResult.usage?.latencyMs ?? Math.max(0, doneMs - params.startedAt),
      inputTokens,
      outputTokens,
      estimatedCostUsd: detailedCost.netCostUsd,
      grossCostUsd: detailedCost.grossCostUsd,
      costSavedUsd: detailedCost.costSavedUsd,
      audioBytes: 0,
      createdAt: doneMs,
    }),
    // Vision calls never increment monthlyRequestsUsed (dedicated rl:vis:* buckets + token metering only).
    adminStore.recordUserUsage(userId, {
      requests: 0,
      tokens: totalTokens,
      nowMs: doneMs,
    }),
  ]);

  const failureCodes = ['USAGE_EVENT_WRITE_FAILED', 'USER_USAGE_WRITE_FAILED'] as const;
  for (let i = 0; i < settled.length; i += 1) {
    if (settled[i]?.status === 'rejected') {
      logStructuredRequest(
        {
          requestId: params.requestId,
          method: params.method,
          route: params.route,
          status: 200,
          durationMs: Math.max(0, doneMs - params.startedAt),
          userId,
          action: 'visual_grounding',
          model: resolvedModel.id,
          errorCode: failureCodes[i]!,
          timestampMs: doneMs,
        },
        params.logSink,
      );
    }
  }
}

async function handleVisualGroundingRequest(params: {
  request: Request;
  env: WorkerEnv;
  adminStore: ControlPlaneStore;
  sysConfig: SystemConfigRecord;
  userId: string;
  clientIp: string;
  requestId: string;
  rawPath: string;
  startedAt: number;
  maxSynthesisBytes: number;
  clock: () => number;
  logSink?: (line: string) => void;
  visionInFlightByUser: Map<string, VisionInFlightState>;
  buildSynthesisModule: (store: ControlPlaneStore) => NoteSynthesisModule;
  onResolvedModel: (modelId: string) => void;
}): Promise<Response> {
  const { request, env, adminStore, sysConfig, userId, clientIp, clock } = params;

  // Enforce Cloudflare native edge limiter (user + IP keys) BEFORE any D1 reads/writes.
  await enforceEdgeRateLimit({
    group: 'vision',
    userId,
    clientIp,
    cfRateLimiter: env.RATE_LIMITER,
  });

  const nowMs = clock();
  const visionUser = await adminStore.rolloverUserQuotaIfDue(userId, nowMs);
  if (!visionUser) {
    throw new CloudApiError(401, 'AUTH_REQUIRED');
  }
  if (visionUser.status === 'suspended') {
    throw new CloudApiError(403, 'USER_SUSPENDED');
  }
  if (
    visionUser.monthlyTokenLimit >= 0 &&
    visionUser.monthlyTokensUsed >= visionUser.monthlyTokenLimit
  ) {
    throw new CloudApiError(429, 'QUOTA_EXCEEDED');
  }

  // Acquire per-user concurrency + estimated token reservation slot before D1 bucket writes / Gemini.
  acquireVisionInFlightSlot(params.visionInFlightByUser, visionUser);
  try {
    // Dedicated vision rate-limit buckets (`rl:vis:1m|1h|30d`) routed through shared rateLimit.ts.
    await enforceRateLimit({
      group: 'vision',
      userId,
      clientIp,
      store: adminStore,
      rateLimits: sysConfig.rateLimits,
      nowMs,
    });

    const maxVisionBodyBytes = Math.min(params.maxSynthesisBytes, MAX_VISUAL_GROUNDING_BODY_BYTES);
    const body = await readJsonBody(request, maxVisionBodyBytes);

    // Never accept arbitrary client-controlled upstream URLs on the public HTTP route.
    if (body['upstreamUrl'] !== undefined) {
      throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
    }

    const rawMode = body['mode'];
    if (rawMode !== 'triage' && rawMode !== 'ground') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    const catalogModels = await adminStore.listModels({ includeUsageStats: false });
    const dbGeminiKeys = await adminStore.listProviderKeys('gemini');
    const hasDbGeminiKey = dbGeminiKeys.some((k) => k.enabled && k.status !== 'invalid');
    const resolvedVisionModel = resolveVisionModelFromCatalog(catalogModels, rawMode, env, {
      geminiConfigured: hasDbGeminiKey,
    });
    params.onResolvedModel(resolvedVisionModel.id);

    const synthesisModule = params.buildSynthesisModule(adminStore);
    const visualInput: VisualGroundingRequestInput = {
      lectureId: typeof body['lectureId'] === 'string' ? body['lectureId'] : '',
      mode: rawMode,
      model: resolvedVisionModel.id,
      frames: body['frames'] as VisualGroundingRequestInput['frames'],
      cue: body['cue'] as VisualGroundingRequestInput['cue'],
      activeEntities: body['activeEntities'] as VisualGroundingRequestInput['activeEntities'],
      pointerHintBox2d: body['pointerHintBox2d'] as VisualGroundingRequestInput['pointerHintBox2d'],
    };

    const visualResult = await synthesisModule.groundVisual(visualInput);
    await recordVisualGroundingAccounting({
      adminStore,
      userId,
      requestId: params.requestId,
      method: request.method,
      route: params.rawPath,
      startedAt: params.startedAt,
      doneMs: clock(),
      resolvedModel: resolvedVisionModel,
      visualResult,
      logSink: params.logSink,
    });

    return jsonResponse(visualResult, 200);
  } finally {
    releaseVisionInFlightSlot(params.visionInFlightByUser, userId);
  }
}

function scheduleBackground(ctx: ExecutionContextLike | undefined, work: Promise<unknown>): void {
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work.catch(() => undefined));
  } else {
    void work.catch(() => undefined);
  }
}

/**
 * Creates a Cloudflare Worker fetch handler wiring:
 * - Zero-trust asymmetric JWT auth (Supabase JWKS ES256/RS256 + Worker-native ES256 P-256)
 * - Strict CORS allowlist (`GET, POST, PUT, PATCH, DELETE, OPTIONS`, never `*`)
 * - Real persistence (D1, Supabase PostgREST, or InMemory fallback)
 * - Issue #78 Model Catalog (`GET /v1/models` + allowlist enforcement in `/v1/synthesis/:action`)
 * - Full Admin Control-Plane REST API (`/v1/admin/*`) with strict RBAC & 5W audit logs
 * - Sliding-window rate limiting, monthly/storage quotas, WAV+OGG streaming synthesis, R2 CRUD, and structured observability
 */
export function createCloudBackboneWorker(deps: CloudBackboneDependencies = {}) {
  const clock = deps.clock ?? (() => Date.now());
  const jwksFetcherCache = new Map<string, JwksResolverFn>();
  const jwksCacheMetrics = { hits: 0, misses: 0 };
  const recordJwksCacheLookup = (hit: boolean) => {
    if (hit) jwksCacheMetrics.hits += 1;
    else jwksCacheMetrics.misses += 1;
  };
  const keyPoolRuntime = new GeminiKeyPoolRuntime();
  // Lazy initialization avoids calling crypto.randomUUID() in Cloudflare Workers global scope.
  let ephemeralOAuthCookieSeed: string | null = null;
  const getEphemeralOAuthCookieSeed = (): string =>
    (ephemeralOAuthCookieSeed ??= crypto.randomUUID());
  const visionInFlightByUser = new Map<string, VisionInFlightState>();
  let cachedLocalSigningKey: Promise<Es256SigningKeyBundle> | null = null;
  let cachedPrivateJwkSource: string | undefined;

  async function getLocalEs256Key(env: WorkerEnv): Promise<Es256SigningKeyBundle> {
    if (!isLocalAuthEnabled(env, deps)) {
      throw new CloudApiError(403, 'FORBIDDEN');
    }
    const rawPrivate = env.AUTH_JWT_PRIVATE_JWK?.trim();
    if (cachedLocalSigningKey && cachedPrivateJwkSource === rawPrivate) {
      return cachedLocalSigningKey;
    }
    cachedPrivateJwkSource = rawPrivate;
    const pending = rawPrivate ? importEs256SigningKey(rawPrivate) : generateEs256KeyPair();
    cachedLocalSigningKey = pending.catch((err) => {
      if (cachedLocalSigningKey === pending) {
        cachedLocalSigningKey = null;
        cachedPrivateJwkSource = undefined;
      }
      throw err;
    });
    return cachedLocalSigningKey;
  }

  function resolveStores(
    env: WorkerEnv,
    userBearerToken?: string,
    reuseAdminStore?: ControlPlaneStore,
  ): { syncEngine: OpLogSyncEngine; adminStore: ControlPlaneStore } {
    const adminStore: ControlPlaneStore =
      reuseAdminStore ??
      deps.adminStore ??
      (env.DB
        ? new D1AdminStore(env.DB, { env, clock })
        : (() => {
            throw new CloudApiError(503, 'SERVICE_UNAVAILABLE');
          })());

    if (deps.syncEngine) {
      return { syncEngine: deps.syncEngine, adminStore };
    }

    const supaUrl = env.SUPABASE_URL?.trim();
    const supaAnon = env.SUPABASE_ANON_KEY?.trim();
    if (supaUrl && supaAnon && !supaUrl.includes('project-ref.supabase.co')) {
      const supaBackend = new SupabasePostgrestStorageBackend({
        supabaseUrl: supaUrl,
        anonKey: supaAnon,
        serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
        userBearerToken,
        fetchFn: deps.fetchFn,
      });
      return { syncEngine: new OpLogSyncEngine(supaBackend), adminStore };
    }

    if (env.DB) {
      return { syncEngine: new OpLogSyncEngine(new D1SyncStorageBackend(env.DB, clock)), adminStore };
    }

    throw new CloudApiError(503, 'SERVICE_UNAVAILABLE');
  }

  async function buildSignedSessionTokens(
    user: StoredUserRecord,
    env: WorkerEnv,
    familyId: string,
    refreshJti: string,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    refreshTokenHash: string;
    expiresAt: number;
    refreshExpiresAt: number;
    tokenType: 'Bearer';
    user: AuthSessionUserPayload;
  }> {
    const keyBundle = await getLocalEs256Key(env);
    const nowSec = Math.floor(clock() / 1000);
    const issuer = getLocalAuthIssuer(env);
    const audience = env.SUPABASE_AUDIENCE?.trim() || 'authenticated';
    const accessExp = nowSec + ACCESS_TOKEN_TTL_SECONDS;
    const refreshExp = nowSec + REFRESH_TOKEN_TTL_SECONDS;

    const accessToken = await signEs256Jwt(
      {
        iss: issuer,
        aud: audience,
        sub: user.id,
        email: user.email,
        role: 'authenticated',
        app_metadata: { role: user.role },
        token_use: 'access',
        iat: nowSec,
        exp: accessExp,
      },
      keyBundle,
    );

    const refreshToken = await signEs256Jwt(
      {
        iss: issuer,
        aud: audience,
        sub: user.id,
        email: user.email,
        role: 'authenticated',
        token_use: 'refresh',
        jti: refreshJti,
        fam: familyId,
        iat: nowSec,
        exp: refreshExp,
      },
      keyBundle,
    );

    const refreshTokenHash = await sha256HexString(refreshToken);

    return {
      accessToken,
      refreshToken,
      refreshTokenHash,
      expiresAt: accessExp * 1000,
      refreshExpiresAt: refreshExp * 1000,
      tokenType: 'Bearer',
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        status: user.status,
        accessMode: user.accessMode,
      },
    };
  }

  async function issueAuthSession(
    user: StoredUserRecord,
    env: WorkerEnv,
    adminStore: ControlPlaneStore,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    tokenType: 'Bearer';
    user: AuthSessionUserPayload;
  }> {
    const familyId = crypto.randomUUID();
    const jti = crypto.randomUUID();
    const tokens = await buildSignedSessionTokens(user, env, familyId, jti);
    await adminStore.storeRefreshToken({
      jti,
      userId: user.id,
      familyId,
      tokenHash: tokens.refreshTokenHash,
      expiresAt: tokens.refreshExpiresAt,
      createdAt: clock(),
    });
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenType: tokens.tokenType,
      user: tokens.user,
    };
  }

  async function verifyBearerClaims(
    bearerToken: string,
    env: WorkerEnv,
    expectedTokenUse: 'access' | 'refresh' = 'access',
  ): Promise<VerifiedSupabaseClaims> {
    const localIssuer = getLocalAuthIssuer(env);
    const localEnabled = isLocalAuthEnabled(env, deps);
    const unverifiedIss = peekUnverifiedJwtIssuer(bearerToken);
    const audience = env.SUPABASE_AUDIENCE?.trim() || 'authenticated';

    const verifyLocal = async (): Promise<VerifiedSupabaseClaims> => {
      if (!localEnabled) {
        throw new JwtAuthError('INVALID_ISSUER');
      }
      const keyBundle = await getLocalEs256Key(env);
      const claims = await verifySupabaseJwt(
        bearerToken,
        {
          issuer: localIssuer,
          audience,
          jwks: { keys: [keyBundle.publicJwk] },
          allowedAlgorithms: ['ES256'],
        },
        clock,
      );
      const tokenUse = claims.raw['token_use'];
      if (expectedTokenUse === 'refresh' && tokenUse !== 'refresh') {
        throw new JwtAuthError('INVALID_CLAIMS');
      }
      if (expectedTokenUse === 'access' && tokenUse === 'refresh') {
        throw new JwtAuthError('INVALID_CLAIMS');
      }
      return claims;
    };

    if (expectedTokenUse === 'refresh') {
      return verifyLocal();
    }

    const supaConfigured = hasSupabaseJwtConfigured(env, deps);

    // Only route local-issuer tokens to verifyLocal when Worker-native ES256 auth is explicitly enabled.
    if (localEnabled && unverifiedIss === localIssuer) {
      return verifyLocal();
    }

    if (supaConfigured) {
      const supaConfig = resolveSupabaseJwtConfig(
        env,
        deps,
        jwksFetcherCache,
        recordJwksCacheLookup,
      );
      return verifySupabaseJwt(bearerToken, supaConfig, clock);
    }

    if (localEnabled) {
      return verifyLocal();
    }

    throw new JwtAuthError('INVALID_ISSUER');
  }

  async function resolveAuthenticatedUser(
    claims: VerifiedSupabaseClaims,
    env: WorkerEnv,
    adminStore: ControlPlaneStore,
  ): Promise<StoredUserRecord> {
    const nowMs = clock();
    const existing = await adminStore.rolloverUserQuotaIfDue(claims.sub, nowMs);
    const isLocalToken = stripTrailingSlashes(claims.iss.trim()) === getLocalAuthIssuer(env);
    if (existing) {
      if (existing.status === 'suspended') {
        throw new CloudApiError(403, 'USER_SUSPENDED');
      }
      return existing;
    }
    if (isLocalToken) {
      // Fail closed if a Worker-issued local token references a deleted account.
      throw new CloudApiError(401, 'AUTH_REQUIRED');
    }
    const roleFromIdentity =
      isAdminFromVerifiedClaims(claims) ||
      isConfiguredAdminIdentity(env, claims.sub, claims.email, hasVerifiedEmailClaim(claims))
        ? 'admin'
        : 'user';
    const hydrated = await adminStore.ensureExternalUser({
      id: claims.sub,
      email: claims.email,
      role: roleFromIdentity,
    });
    if (hydrated.status === 'suspended') {
      throw new CloudApiError(403, 'USER_SUSPENDED');
    }
    return hydrated;
  }

  async function resolveAdminActor(
    request: Request,
    env: WorkerEnv,
    adminStore: ControlPlaneStore,
    clientIp: string,
  ): Promise<AdminActor> {
    // Optional explicit bootstrap secret ONLY for non-browser CLI/automation against `/v1/admin/*`.
    const bootstrapSecret = env.ADMIN_BOOTSTRAP_SECRET?.trim() ?? '';
    const suppliedBootstrap = request.headers.get('x-admin-bootstrap-secret')?.trim() ?? '';
    if (bootstrapSecret.length >= 16 && suppliedBootstrap.length > 0) {
      if (!constantTimeEqual(suppliedBootstrap, bootstrapSecret)) {
        throw new JwtAuthError('INVALID_SIGNATURE');
      }
      // Use a dedicated system principal email so it never collides with ADMIN_BOOTSTRAP_EMAIL login.
      const user = await adminStore.ensureExternalUser({
        id: BOOTSTRAP_ADMIN_UUID,
        email: BOOTSTRAP_SYSTEM_EMAIL,
        role: 'admin',
      });
      if (user.status === 'suspended') {
        throw new CloudApiError(403, 'USER_SUSPENDED');
      }
      if (user.role !== 'admin') {
        throw new CloudApiError(403, 'ADMIN_FORBIDDEN');
      }
      return {
        userId: user.id,
        email: user.email,
        displayName: user.displayName || 'Bootstrap Admin',
        sourceIp: clientIp,
      };
    }

    const bearer = extractBearerToken(request.headers.get('authorization'));
    const claims = await verifyBearerClaims(bearer, env, 'access');
    const existing = await adminStore.getStoredUserById(claims.sub);

    if (existing?.status === 'suspended') {
      throw new CloudApiError(403, 'USER_SUSPENDED');
    }

    const isLocalToken = stripTrailingSlashes(claims.iss.trim()) === getLocalAuthIssuer(env);
    // Once a user exists in DB, their DB role is strictly authoritative (respects explicit admin demotions).
    // For initial hydration of an external token, require verified email before matching ADMIN_EMAILS.
    const isAdmin = existing
      ? existing.role === 'admin'
      : !isLocalToken &&
        (isAdminFromVerifiedClaims(claims) ||
          isConfiguredAdminIdentity(env, claims.sub, claims.email, hasVerifiedEmailClaim(claims)));

    if (!isAdmin) {
      throw new CloudApiError(403, 'ADMIN_FORBIDDEN');
    }

    const hydrated =
      existing ??
      (await adminStore.ensureExternalUser({
        id: claims.sub,
        email: claims.email,
        role: 'admin',
      }));

    if (hydrated.status === 'suspended') {
      throw new CloudApiError(403, 'USER_SUSPENDED');
    }

    return {
      userId: hydrated.id,
      email: hydrated.email,
      displayName: hydrated.displayName || hydrated.email.split('@')[0] || 'Admin',
      sourceIp: clientIp,
    };
  }

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx?: ExecutionContextLike,
    ): Promise<Response> {
      const startedAt = clock();
      const requestId = createRequestId();
      const rawPath = getRawPathname(request.url);
      const clientIp = extractClientIp(request, {
        trustXForwardedFor: env.TRUST_X_FORWARDED_FOR === 'true',
      });

      // Delegate non-API static asset requests to Cloudflare Workers Static Assets with path-scoped security headers.
      if (!rawPath.startsWith('/v1/') && rawPath !== '/v1' && env.ASSETS) {
        const reqUrl = new URL(request.url);
        if (rawPath === '/app' || rawPath === '/admin') {
          const target = `${reqUrl.origin}${rawPath}/${reqUrl.search}`;
          return applyStaticAssetSecurityHeaders(
            new Response(null, { status: 308, headers: { Location: target } }),
            `${rawPath}/`,
          );
        }
        let assetRes = await env.ASSETS.fetch(request);
        if (
          assetRes.status === 404 &&
          (request.method === 'GET' || request.method === 'HEAD') &&
          !STATIC_FILE_EXTENSION_RE.test(rawPath)
        ) {
          if (rawPath.startsWith('/app/')) {
            assetRes = await env.ASSETS.fetch(
              new Request(`${reqUrl.origin}/app/index.html`, { method: request.method }),
            );
          } else if (rawPath.startsWith('/admin/')) {
            assetRes = await env.ASSETS.fetch(
              new Request(`${reqUrl.origin}/admin/index.html`, { method: request.method }),
            );
          }
        }
        return applyStaticAssetSecurityHeaders(assetRes, rawPath);
      }

      const requestOrigin = request.headers.get('origin');
      let requestSelfOrigin: string | null = null;
      try {
        requestSelfOrigin = validateCorsOriginEntry(new URL(request.url).origin);
      } catch {
        requestSelfOrigin = null;
      }
      const isSameOriginRequest =
        requestOrigin !== null && requestSelfOrigin !== null && requestOrigin === requestSelfOrigin;

      // Fast edge health check without hitting remote D1 system_config when no cross-origin CORS header is present.
      if (rawPath === '/v1/health' && requestOrigin === null) {
        const healthRes =
          request.method === 'GET'
            ? jsonResponse({
                ok: true,
                service: 'keyleaf-cloud-backbone',
                version: CLOUD_BACKBONE_VERSION,
                environment: env.ENVIRONMENT?.trim() || 'production',
              })
            : jsonResponse(
                {
                  error: {
                    code: 'METHOD_NOT_ALLOWED',
                    userMessage: USER_ERROR_MESSAGES.METHOD_NOT_ALLOWED,
                  },
                },
                405,
              );
        const secured = applySecurityAndCorsHeaders(healthRes, null, requestId);
        logStructuredRequest(
          {
            requestId,
            method: request.method,
            route: rawPath,
            status: secured.status,
            durationMs: Math.max(0, clock() - startedAt),
            userId: null,
            action: null,
            model: null,
            errorCode: secured.status === 405 ? 'METHOD_NOT_ALLOWED' : null,
            timestampMs: clock(),
          },
          deps.logSink,
        );
        return secured;
      }
      let initialStores: { syncEngine: OpLogSyncEngine; adminStore: ControlPlaneStore } | null = null;
      let sysConfig: Awaited<ReturnType<ControlPlaneStore['getSystemConfig']>>;
      try {
        initialStores = resolveStores(env);
        sysConfig = await initialStores.adminStore.getSystemConfig();
      } catch (err) {
        const fallbackAllowedOrigins = parseAllowedOrigins(env);
        const fallbackMatchedOrigin =
          requestOrigin !== null && (isSameOriginRequest || fallbackAllowedOrigins.has(requestOrigin))
            ? requestOrigin
            : null;
        const apiErr =
          err instanceof CloudApiError
            ? err
            : new CloudApiError(503, 'SERVICE_UNAVAILABLE');
        return applySecurityAndCorsHeaders(
          jsonResponse(
            { error: { code: apiErr.code, userMessage: apiErr.userMessage } },
            apiErr.status,
          ),
          fallbackMatchedOrigin,
          requestId,
        );
      }

      const adminCorsOverride =
        sysConfig.updatedBy !== null ? sysConfig.corsAllowedOrigins : undefined;
      const allowedOrigins = parseAllowedOrigins(env, adminCorsOverride);
      // Same-origin requests from unified /app/ or /admin/ assets must never be rejected by CORS self-lockout.
      const matchedOrigin =
        requestOrigin !== null && (isSameOriginRequest || allowedOrigins.has(requestOrigin))
          ? requestOrigin
          : null;

      let logUserId: string | null = null;
      let logAction: string | null = null;
      let logModel: string | null = null;

      const finalize = (
        response: Response,
        errorCode: string | null = null,
        errorSummary?: string,
      ): Response => {
        const durationMs = Math.max(0, clock() - startedAt);
        const secured = applySecurityAndCorsHeaders(response, matchedOrigin, requestId);
        logStructuredRequest(
          {
            requestId,
            method: request.method,
            route: rawPath,
            status: secured.status,
            durationMs,
            userId: logUserId,
            action: logAction,
            model: logModel,
            errorCode,
            timestampMs: clock(),
          },
          deps.logSink,
        );
        // Prevent unauthenticated 404 or missing-Authorization 401 floods from bloating D1 server_error_logs.
        const isUnauth404Noise = secured.status === 404 && !logUserId;
        const isUnauthMissingAuthNoise =
          secured.status === 401 &&
          !logUserId &&
          !request.headers.get('authorization') &&
          !request.headers.get('x-admin-bootstrap-secret');
        if (secured.status >= 400 && errorCode && initialStores && !isUnauth404Noise && !isUnauthMissingAuthNoise) {
          scheduleBackground(
            ctx,
            recordSanitizedError(initialStores.adminStore, {
              requestId,
              route: rawPath,
              method: request.method,
              statusCode: secured.status,
              errorCode,
              userId: logUserId,
              modelId: logModel,
              latencyMs: durationMs,
              summary: errorSummary ?? USER_ERROR_MESSAGES[errorCode as keyof typeof USER_ERROR_MESSAGES] ?? errorCode,
              createdAt: clock(),
            }),
          );
        }
        return secured;
      };

      const originNotAllowedResponse = () =>
        applySecurityAndCorsHeaders(
          jsonResponse(
            {
              error: {
                code: 'ORIGIN_NOT_ALLOWED',
                userMessage: USER_ERROR_MESSAGES.ORIGIN_NOT_ALLOWED,
              },
            },
            403,
          ),
          null,
          requestId,
        );

      if (request.method === 'OPTIONS') {
        if (requestOrigin !== null && !matchedOrigin) {
          return originNotAllowedResponse();
        }
        return applySecurityAndCorsHeaders(new Response(null, { status: 204 }), matchedOrigin, requestId);
      }

      if (requestOrigin !== null && !matchedOrigin) {
        return originNotAllowedResponse();
      }

      const applyLimit = (
        group: RateLimitGroup,
        userId?: string | null,
        storeOverride: ControlPlaneStore = initialStores!.adminStore,
      ) =>
        enforceRateLimit({
          group,
          userId,
          clientIp,
          store: storeOverride,
          rateLimits: sysConfig.rateLimits,
          cfRateLimiter: env.RATE_LIMITER,
          nowMs: clock(),
        });

      const resolveAllowedUpstreamHosts = () =>
        sysConfig.updatedBy !== null
          ? sysConfig.allowedUpstreamHosts
          : parseCsvAllowlist(env.ALLOWED_UPSTREAM_HOSTS, DEFAULT_ALLOWED_UPSTREAM_HOSTS);

      const buildGeminiKeyPool = (storeForPool: ControlPlaneStore) =>
        new GeminiKeyPool({
          store: storeForPool,
          env,
          runtime: keyPoolRuntime,
          strategyOverride: sysConfig.keyPoolStrategy,
          clock,
          fetchFn: deps.fetchFn,
          allowedUpstreamHosts: resolveAllowedUpstreamHosts(),
          scheduleBackground: (work) => scheduleBackground(ctx, work),
        });

      const buildSynthesisModule = (storeForSynth: ControlPlaneStore = initialStores!.adminStore) => {
        if (deps.synthesisModule) return deps.synthesisModule;
        const allowedUpstreamHosts = resolveAllowedUpstreamHosts();
        const geminiKeyPool = buildGeminiKeyPool(storeForSynth);
        return new NoteSynthesisModule({
          allowedUpstreamHosts,
          geminiApiKey: env.GEMINI_API_KEY,
          geminiKeyPool,
          openaiApiKey: env.OPENAI_API_KEY,
          defaultGeminiModel: resolveDefaultGeminiModel(
            env.DEFAULT_GEMINI_MODEL ?? env.DEFAULT_FAST_MODEL,
          ),
          fetchFn: deps.fetchFn,
          clock,
          upstreamTimeouts: deps.upstreamTimeouts,
        });
      };

      const guardLocalAuthPost = async () => {
        if (request.method !== 'POST') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
        await applyLimit('auth');
        if (!isLocalAuthEnabled(env, deps)) {
          throw new CloudApiError(403, 'FORBIDDEN');
        }
      };

      try {
        const url = new URL(request.url);
        const adminConfigured = sysConfig.updatedBy !== null;
        const maxJsonBytes = adminConfigured
          ? sysConfig.uploadCaps.maxJsonBodyBytes || DEFAULT_MAX_JSON_BODY_BYTES
          : parsePositiveInt(
              env.MAX_JSON_BODY_BYTES,
              sysConfig.uploadCaps.maxJsonBodyBytes || DEFAULT_MAX_JSON_BODY_BYTES,
            );
        const maxSynthesisBytes = adminConfigured
          ? sysConfig.uploadCaps.maxSynthesisBodyBytes || DEFAULT_MAX_SYNTHESIS_BODY_BYTES
          : parsePositiveInt(
              env.MAX_SYNTHESIS_BODY_BYTES,
              sysConfig.uploadCaps.maxSynthesisBodyBytes || DEFAULT_MAX_SYNTHESIS_BODY_BYTES,
            );
        const maxAudioBytes = adminConfigured
          ? sysConfig.uploadCaps.maxAudioUploadBytes || DEFAULT_MAX_AUDIO_UPLOAD_BYTES
          : parsePositiveInt(
              env.MAX_AUDIO_UPLOAD_BYTES,
              sysConfig.uploadCaps.maxAudioUploadBytes || DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
            );

        // -------------------------------------------------------------------
        // Public Route 1: GET /v1/health
        // -------------------------------------------------------------------
        if (rawPath === '/v1/health') {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          return finalize(
            jsonResponse({
              ok: true,
              service: 'keyleaf-cloud-backbone',
              version: CLOUD_BACKBONE_VERSION,
              environment: env.ENVIRONMENT?.trim() || 'production',
            }),
          );
        }

        // -------------------------------------------------------------------
        // Public Route 2: GET /v1/auth/.well-known/jwks.json
        // -------------------------------------------------------------------
        if (rawPath === '/v1/auth/.well-known/jwks.json') {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          await applyLimit('public');
          if (!isLocalAuthEnabled(env, deps)) {
            throw new CloudApiError(403, 'FORBIDDEN');
          }
          const keyBundle = await getLocalEs256Key(env);
          return finalize(
            jsonResponse(
              { keys: [keyBundle.publicJwk] },
              200,
              { 'Cache-Control': 'public, max-age=300' },
            ),
          );
        }

        // -------------------------------------------------------------------
        // Public Route 3: GET /v1/models (Auth-Aware Model Catalog — Issue #78)
        // -------------------------------------------------------------------
        if (rawPath === '/v1/models') {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          await applyLimit('public');

          let authenticated = false;
          let userQuota:
            | {
                monthlyRequestLimit: number;
                monthlyRequestsUsed: number;
                monthlyTokenLimit: number;
                monthlyTokensUsed: number;
                r2StorageLimitBytes: number;
                r2StorageUsedBytes: number;
              }
            | undefined;

          const authHeader = request.headers.get('authorization');
          if (authHeader !== null && authHeader.trim().length > 0) {
            // Present Authorization header MUST validate cleanly (fail closed on expired/invalid tokens).
            const bearer = extractBearerToken(authHeader);
            const claims = await verifyBearerClaims(bearer, env, 'access');
            authenticated = true;
            logUserId = claims.sub;
            const user = await resolveAuthenticatedUser(claims, env, initialStores.adminStore);
            const storageUsed = await initialStores.adminStore.getUserAudioStorageBytes(user.id);
            userQuota = {
              monthlyRequestLimit: user.monthlyRequestLimit,
              monthlyRequestsUsed: user.monthlyRequestsUsed,
              monthlyTokenLimit: user.monthlyTokenLimit,
              monthlyTokensUsed: user.monthlyTokensUsed,
              r2StorageLimitBytes: user.r2StorageLimitBytes,
              r2StorageUsedBytes: storageUsed,
            };
          }

          const models = await initialStores.adminStore.listModels({ includeUsageStats: false });
          const enabledModels = models.filter((m) => m.enabled);
          const hasGeminiEnvKey = parseEnvGeminiKeys(env).length > 0;
          const needsGeminiKeyCheck =
            !deps.synthesisModule &&
            !hasGeminiEnvKey &&
            enabledModels.some((m) => m.provider === 'gemini');
          const hasGeminiKey =
            Boolean(deps.synthesisModule) ||
            hasGeminiEnvKey ||
            (needsGeminiKeyCheck
              ? await initialStores.adminStore.hasEnabledUsableProviderKey('gemini')
              : false);
          const rawOpenAiKey = env.OPENAI_API_KEY?.trim() ?? '';
          const hasOpenAiKey =
            Boolean(deps.synthesisModule) ||
            (maskSecretHint(rawOpenAiKey).secretConfigured && !rawOpenAiKey.startsWith('REPLACE_WITH_'));
          const hasConfiguredAiKey = enabledModels.some((m) =>
            m.provider === 'gemini' ? hasGeminiKey : hasOpenAiKey,
          );
          const serverFeatureActive =
            sysConfig.features.hostedSynthesisEnabled &&
            !sysConfig.features.maintenanceMode &&
            enabledModels.length > 0;
          const serverModeAvailable = serverFeatureActive && hasConfiguredAiKey;
          const serverModeReason: 'disabled' | 'no_provider_keys' | undefined = !serverFeatureActive
            ? 'disabled'
            : !hasConfiguredAiKey
              ? 'no_provider_keys'
              : undefined;
          const catalog = buildPublicModelCatalogResponse(models, {
            authenticated,
            serverModeAvailable,
            serverModeReason,
            byokAllowed: sysConfig.features.byokAllowed,
            userQuota,
          });
          return finalize(jsonResponse(catalog, 200));
        }

        // -------------------------------------------------------------------
        // Public Route 4: GET /v1/auth/providers & Plug-and-Play Social OAuth
        // -------------------------------------------------------------------
        if (rawPath === '/v1/auth/providers') {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          await applyLimit('public');
          return finalize(
            jsonResponse(
              getOAuthProvidersPublicStatus(env, sysConfig.features.registrationEnabled),
              200,
            ),
          );
        }

        if (rawPath === '/v1/auth/oauth/exchange') {
          await guardLocalAuthPost();
          const body = await readJsonBody(request, maxJsonBytes);
          const rawCode = typeof body['code'] === 'string' ? body['code'].trim() : '';
          if (!rawCode || rawCode.length > 256) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          const codeHash = await sha256HexString(rawCode);
          const consumedUserId = await initialStores.adminStore.consumeOAuthExchangeCode(
            codeHash,
            clock(),
          );
          if (!consumedUserId) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          const user = await initialStores.adminStore.getStoredUserById(consumedUserId);
          if (!user) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          if (user.status === 'suspended') {
            throw new CloudApiError(403, 'USER_SUSPENDED');
          }
          if (
            user.role === 'admin' ||
            isConfiguredAdminIdentity(env, user.id, user.email, true) ||
            user.email === BOOTSTRAP_SYSTEM_EMAIL
          ) {
            throw new CloudApiError(403, 'FORBIDDEN');
          }
          logUserId = user.id;
          const session = await issueAuthSession(user, env, initialStores.adminStore);
          return finalize(jsonResponse(session, 200));
        }

        if (rawPath.startsWith('/v1/auth/oauth/')) {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          const rest = rawPath.slice('/v1/auth/oauth/'.length);
          const segments = rest.split('/');
          const provider = segments[0] ?? '';
          const action = segments[1] ?? '';
          if (segments.length !== 2 || !isOAuthProviderId(provider) || (action !== 'start' && action !== 'callback')) {
            throw new CloudApiError(404, 'NOT_FOUND');
          }
          await applyLimit('auth');
          if (!isLocalAuthEnabled(env, deps)) {
            throw new CloudApiError(403, 'FORBIDDEN');
          }
          if (action === 'start') {
            const startRes = await handleOAuthStart({
              provider,
              requestUrl: url,
              env,
              allowedOrigins,
              cookieFallbackSeed: getEphemeralOAuthCookieSeed(),
              clock,
            });
            return finalize(startRes);
          }
          const googleJwksKey = 'google:oidc:jwks';
          let googleJwks = deps.googleJwksResolver ?? jwksFetcherCache.get(googleJwksKey);
          if (!googleJwks) {
            googleJwks = createJwksFetcher({
              jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
              allowedHosts: ['www.googleapis.com'],
              cacheTtlMs: JWKS_CACHE_TTL_MS,
              fetchFn: deps.fetchFn,
              clock,
              onCacheLookup: recordJwksCacheLookup,
            });
            jwksFetcherCache.set(googleJwksKey, googleJwks);
          }
          const cbResult = await handleOAuthCallback({
            provider,
            request,
            requestUrl: url,
            env,
            adminStore: initialStores.adminStore,
            registrationEnabled: sysConfig.features.registrationEnabled,
            isReservedAdminEmail: (email) =>
              isConfiguredAdminIdentity(env, '', email, true) || email === BOOTSTRAP_SYSTEM_EMAIL,
            cookieFallbackSeed: getEphemeralOAuthCookieSeed(),
            fetchFn: bindDefaultFetch(deps.fetchFn),
            clock,
            googleJwksResolver: googleJwks,
          });
          if (cbResult.userId) {
            logUserId = cbResult.userId;
          }
          return finalize(cbResult.response);
        }

        // -------------------------------------------------------------------
        // Worker-Native Auth Routes (`/v1/auth/register|login|refresh|logout|me`)
        // -------------------------------------------------------------------
        if (rawPath === '/v1/auth/register') {
          await guardLocalAuthPost();
          if (!sysConfig.features.registrationEnabled) {
            throw new CloudApiError(403, 'FORBIDDEN');
          }
          const body = await readJsonBody(request, maxJsonBytes);
          if (!isValidEmail(body['email']) || typeof body['password'] !== 'string') {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          const email = normalizeEmail(body['email']);
          // Prevent self-registration squatting on reserved admin bootstrap/allowlist emails.
          if (isConfiguredAdminIdentity(env, '', email, true) || email === BOOTSTRAP_SYSTEM_EMAIL) {
            throw new CloudApiError(403, 'FORBIDDEN');
          }
          const displayName =
            typeof body['displayName'] === 'string'
              ? body['displayName'].trim().slice(0, 120)
              : undefined;
          const passwordHash = await hashPasswordPbkdf2(body['password']);
          const user = await initialStores.adminStore.createUser({
            email,
            displayName,
            passwordHash,
            role: 'user',
          });
          logUserId = user.id;
          const session = await issueAuthSession(user, env, initialStores.adminStore);
          return finalize(jsonResponse(session, 201));
        }

        if (rawPath === '/v1/auth/login') {
          await guardLocalAuthPost();
          const body = await readJsonBody(request, maxJsonBytes);
          if (!isValidEmail(body['email']) || typeof body['password'] !== 'string') {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          const email = normalizeEmail(body['email']);
          const password = body['password'];
          let user = await initialStores.adminStore.getStoredUserByEmail(email);

          // Bootstrap initial admin seamlessly when ADMIN_BOOTSTRAP_EMAIL + ADMIN_BOOTSTRAP_PASSWORD match.
          const bootEmail = env.ADMIN_BOOTSTRAP_EMAIL?.trim()
            ? normalizeEmail(env.ADMIN_BOOTSTRAP_EMAIL)
            : '';
          const bootPassword = env.ADMIN_BOOTSTRAP_PASSWORD ?? '';
          if (!user && bootEmail && bootPassword.length >= 8 && email === bootEmail) {
            if (!constantTimeEqual(password, bootPassword)) {
              await runDummyPasswordWork(password);
              throw new CloudApiError(401, 'INVALID_CREDENTIALS');
            }
            const passwordHash = await hashPasswordPbkdf2(password);
            user = await initialStores.adminStore.createUser({
              email,
              displayName: 'Administrator',
              passwordHash,
              role: 'admin',
            });
          } else {
            if (!user || !user.passwordHash) {
              // Run full PBKDF2 derivation work to prevent email-enumeration timing side channels.
              await runDummyPasswordWork(password);
              throw new CloudApiError(401, 'INVALID_CREDENTIALS');
            }
            const passwordOk = await verifyPasswordPbkdf2(password, user.passwordHash);
            if (!passwordOk) {
              throw new CloudApiError(401, 'INVALID_CREDENTIALS');
            }
          }

          if (user.status === 'suspended') {
            throw new CloudApiError(403, 'USER_SUSPENDED');
          }
          logUserId = user.id;
          const session = await issueAuthSession(user, env, initialStores.adminStore);
          return finalize(jsonResponse(session, 200));
        }

        if (rawPath === '/v1/auth/refresh') {
          await guardLocalAuthPost();
          const body = await readJsonBody(request, maxJsonBytes);
          if (typeof body['refreshToken'] !== 'string' || !body['refreshToken'].trim()) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          const rawRefresh = body['refreshToken'].trim();
          const claims = await verifyBearerClaims(rawRefresh, env, 'refresh');
          const jti = typeof claims.raw['jti'] === 'string' ? claims.raw['jti'].trim() : '';
          const familyId =
            typeof claims.raw['fam'] === 'string' && claims.raw['fam'].trim()
              ? claims.raw['fam'].trim()
              : crypto.randomUUID();
          if (!jti) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          const user = await initialStores.adminStore.getStoredUserById(claims.sub);
          if (!user) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }
          if (user.status === 'suspended') {
            throw new CloudApiError(403, 'USER_SUSPENDED');
          }

          const tokenHash = await sha256HexString(rawRefresh);
          const nextJti = crypto.randomUUID();
          const nextTokens = await buildSignedSessionTokens(user, env, familyId, nextJti);
          const rotation = await initialStores.adminStore.consumeAndRotateRefreshToken({
            jti,
            userId: user.id,
            tokenHash,
            nextJti,
            nextTokenHash: nextTokens.refreshTokenHash,
            nextExpiresAt: nextTokens.refreshExpiresAt,
            nowMs: clock(),
          });
          if (!rotation.ok) {
            throw new CloudApiError(401, 'AUTH_REQUIRED');
          }

          logUserId = user.id;
          return finalize(
            jsonResponse(
              {
                accessToken: nextTokens.accessToken,
                refreshToken: nextTokens.refreshToken,
                expiresAt: nextTokens.expiresAt,
                tokenType: nextTokens.tokenType,
                user: nextTokens.user,
              },
              200,
            ),
          );
        }

        if (rawPath === '/v1/auth/logout') {
          await guardLocalAuthPost();
          let body: Record<string, unknown> = {};
          try {
            body = await readJsonBody(request, maxJsonBytes);
          } catch (err) {
            if (!(err instanceof CloudApiError && err.code === 'INVALID_REQUEST')) {
              throw err;
            }
          }
          const allSessions = body['allSessions'] === true;
          const rawRefresh =
            typeof body['refreshToken'] === 'string' ? body['refreshToken'].trim() : '';
          let revokedCount = 0;

          if (rawRefresh) {
            const refreshClaims = await verifyBearerClaims(rawRefresh, env, 'refresh');
            logUserId = refreshClaims.sub;
            const jti =
              typeof refreshClaims.raw['jti'] === 'string' ? refreshClaims.raw['jti'].trim() : '';
            if (!jti) {
              throw new CloudApiError(401, 'AUTH_REQUIRED');
            }
            const nowMs = clock();
            const tokenHash = await sha256HexString(rawRefresh);
            const tokenState = await initialStores.adminStore.inspectRefreshTokenForLogout({
              jti,
              userId: refreshClaims.sub,
              tokenHash,
              nowMs,
            });
            if (tokenState.status === 'NOT_FOUND') {
              throw new CloudApiError(401, 'AUTH_REQUIRED');
            }
            if (allSessions) {
              if (tokenState.status !== 'ACTIVE') {
                throw new CloudApiError(401, 'AUTH_REQUIRED');
              }
              revokedCount = await initialStores.adminStore.revokeAllUserRefreshTokens(
                refreshClaims.sub,
                nowMs,
              );
            } else {
              revokedCount = await initialStores.adminStore.revokeRefreshToken({
                jti,
                familyId: tokenState.familyId,
                userId: refreshClaims.sub,
                nowMs,
              });
            }
          } else {
            const bearer = extractBearerToken(request.headers.get('authorization'));
            const accessClaims = await verifyBearerClaims(bearer, env, 'access');
            logUserId = accessClaims.sub;
            revokedCount = await initialStores.adminStore.revokeAllUserRefreshTokens(
              accessClaims.sub,
              clock(),
            );
          }

          return finalize(jsonResponse({ loggedOut: true, revokedCount }, 200));
        }

        if (rawPath === '/v1/auth/me') {
          if (request.method !== 'GET') throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          await applyLimit('public');
          let claims: VerifiedSupabaseClaims;
          try {
            const bearer = extractBearerToken(request.headers.get('authorization'));
            claims = await verifyBearerClaims(bearer, env, 'access');
          } catch (err) {
            await applyLimit('auth');
            throw err;
          }
          logUserId = claims.sub;
          const user = await resolveAuthenticatedUser(claims, env, initialStores.adminStore);
          const adminView = await initialStores.adminStore.getAdminUserById(user.id);
          return finalize(
            jsonResponse({
              userId: user.id,
              email: user.email,
              displayName: user.displayName,
              role: user.role,
              status: user.status,
              accessMode: user.accessMode,
              quotas: adminView?.quotas,
              usage: adminView?.usage,
            }),
          );
        }

        // -------------------------------------------------------------------
        // Admin Control-Plane Routes (`/v1/admin/*` — Strict Admin RBAC)
        // -------------------------------------------------------------------
        if (rawPath === '/v1/admin' || rawPath.startsWith('/v1/admin/')) {
          // Enforce IP-scoped rate limit BEFORE credential verification to prevent admin brute-force.
          await applyLimit('admin');
          if (request.headers.get('x-admin-bootstrap-secret')) {
            await applyLimit('auth');
          }
          let actor: AdminActor;
          try {
            actor = await resolveAdminActor(request, env, initialStores.adminStore, clientIp);
          } catch (err) {
            // Apply tighter per-IP auth throttling on failed admin authentication attempts.
            await applyLimit('auth');
            throw err;
          }
          logUserId = actor.userId;
          await applyLimit('admin', actor.userId);

          const getRuntimeCacheStats = (): RuntimeCacheStatsSnapshot => ({
            systemConfigCache: getSystemConfigCacheStats(env.DB),
            jwksCache: {
              hits: jwksCacheMetrics.hits,
              misses: jwksCacheMetrics.misses,
              entries: jwksFetcherCache.size,
              ttlSec: Math.floor(JWKS_CACHE_TTL_MS / 1000),
              ttlMs: JWKS_CACHE_TTL_MS,
            },
          });

          const res = await handleAdminRequest({
            request,
            rawPath,
            url,
            env,
            actor,
            store: initialStores.adminStore,
            syncEngine: initialStores.syncEngine,
            synthesisModule: () => buildSynthesisModule(initialStores!.adminStore),
            geminiKeyPool: () => buildGeminiKeyPool(initialStores!.adminStore),
            bucket: env.R2_AUDIO,
            readJsonBody: () => readJsonBody(request, maxJsonBytes),
            getRuntimeCacheStats,
            clock,
          });
          return finalize(res);
        }

        // -------------------------------------------------------------------
        // Authenticated Tenant Routes (`/v1/sync/*`, `/v1/audio/*`, `/v1/synthesis/*`)
        // -------------------------------------------------------------------
        const isKnownTenantRoute =
          rawPath === '/v1/sync/ops' ||
          rawPath === '/v1/sync/rebalance' ||
          rawPath.startsWith('/v1/audio/') ||
          rawPath.startsWith('/v1/synthesis/');
        if (!isKnownTenantRoute) {
          throw new CloudApiError(404, 'NOT_FOUND');
        }

        let bearer: string;
        let claims: VerifiedSupabaseClaims;
        try {
          bearer = extractBearerToken(request.headers.get('authorization'));
          claims = await verifyBearerClaims(bearer, env, 'access');
        } catch (err) {
          await applyLimit('auth');
          throw err;
        }
        const userId = claims.sub;
        logUserId = userId;

        const { syncEngine, adminStore } = resolveStores(env, bearer, initialStores.adminStore);

        const activeUser = await resolveAuthenticatedUser(claims, env, adminStore);
        if (sysConfig.features.maintenanceMode && activeUser.role !== 'admin') {
          throw new CloudApiError(503, 'SERVICE_MAINTENANCE');
        }

        // Route 1: /v1/sync/ops
        if (rawPath === '/v1/sync/ops') {
          await applyLimit('sync', userId, adminStore);

          if (request.method === 'POST') {
            const body = await readJsonBody(request, maxJsonBytes);
            const ops = body['ops'];
            if (!Array.isArray(ops)) {
              throw new CloudApiError(400, 'INVALID_REQUEST');
            }
            const pushResult = await syncEngine.pushOps(userId, ops as SyncOpInput[]);
            scheduleBackground(
              ctx,
              adminStore.recordUsageEvent({
                userId,
                action: 'sync',
                provider: 'internal',
                modelId: 'sync',
                clientMode: 'hosted',
                statusCode: 200,
                latencyMs: clock() - startedAt,
                inputTokens: 0,
                outputTokens: 0,
                estimatedCostUsd: 0,
                createdAt: clock(),
              }),
            );
            return finalize(jsonResponse(pushResult, 200));
          }

          if (request.method === 'GET') {
            const afterSeqRaw = url.searchParams.get('afterSeq') ?? '0';
            const limitRaw = url.searchParams.get('limit') ?? '100';
            if (!/^\d+$/.test(afterSeqRaw) || !/^\d+$/.test(limitRaw)) {
              throw new CloudApiError(400, 'INVALID_REQUEST');
            }
            const pullResult = await syncEngine.pullOps(
              userId,
              Number.parseInt(afterSeqRaw, 10),
              Number.parseInt(limitRaw, 10),
            );
            return finalize(jsonResponse(pullResult, 200));
          }

          throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
        }

        // Route 2: /v1/sync/rebalance
        if (rawPath === '/v1/sync/rebalance') {
          if (request.method !== 'POST') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          await applyLimit('sync', userId, adminStore);
          const body = await readJsonBody(request, maxJsonBytes);
          if (typeof body['lectureId'] !== 'string') {
            throw new CloudApiError(400, 'INVALID_LECTURE_ID');
          }
          const rebalanced = await syncEngine.rebalanceLecture(userId, body['lectureId']);
          return finalize(jsonResponse(rebalanced, 200));
        }

        // Route 3: /v1/audio/:lectureId (raw path checked so %2f / .. cannot sneak past routing)
        if (rawPath.startsWith('/v1/audio/')) {
          const rawLectureSegment = rawPath.slice('/v1/audio/'.length);
          if (request.method === 'PUT') {
            await applyLimit('audio', userId, adminStore);
            const durationMsHeader = request.headers.get('x-keyleaf-duration-ms');
            const durationMs =
              durationMsHeader && /^\d+$/.test(durationMsHeader.trim())
                ? Number.parseInt(durationMsHeader.trim(), 10)
                : 0;
            const uploadRes = await handleR2AudioUpload(
              request,
              env.R2_AUDIO,
              userId,
              rawLectureSegment,
              {
                maxBytes: maxAudioBytes,
                durationMs,
                nowMs: clock(),
                checkStorageQuota: async (incomingBytes, existingR2Bytes) => {
                  const [used, existingDbObj] = await Promise.all([
                    adminStore.getUserAudioStorageBytes(userId),
                    adminStore.getAudioObject(userId, rawLectureSegment),
                  ]);
                  const replacedBytes = existingDbObj?.sizeBytes ?? existingR2Bytes;
                  enforceAudioStorageQuota(activeUser, used, incomingBytes, replacedBytes);
                },
                onUploaded: async (record) => {
                  await adminStore.upsertAudioObject(record);
                  scheduleBackground(
                    ctx,
                    adminStore.recordUsageEvent({
                      userId,
                      lectureId: record.lectureId,
                      action: 'audio_upload',
                      provider: 'r2',
                      modelId: 'audio',
                      clientMode: 'hosted',
                      statusCode: 201,
                      latencyMs: clock() - startedAt,
                      inputTokens: 0,
                      outputTokens: 0,
                      estimatedCostUsd: 0,
                      audioBytes: record.sizeBytes,
                      createdAt: clock(),
                    }),
                  );
                },
              },
            );
            return finalize(uploadRes);
          }
          if (request.method === 'GET') {
            await applyLimit('audio', userId, adminStore);
            const downloadRes = await handleR2AudioDownload(
              request,
              env.R2_AUDIO,
              userId,
              rawLectureSegment,
            );
            return finalize(downloadRes);
          }
          if (request.method === 'DELETE') {
            await applyLimit('audio', userId, adminStore);
            const deleteRes = await handleR2AudioDelete(
              env.R2_AUDIO,
              userId,
              rawLectureSegment,
              {
                onDeleted: async (uid, lectureId) => {
                  await adminStore.deleteAudioObject(uid, lectureId);
                },
              },
            );
            return finalize(deleteRes);
          }
          throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
        }

        // Route 4: /v1/synthesis/:action
        if (rawPath.startsWith('/v1/synthesis/')) {
          if (request.method !== 'POST') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          const action = rawPath.slice('/v1/synthesis/'.length);
          if (!VALID_SYNTHESIS_ACTIONS.has(action)) {
            throw new CloudApiError(404, 'NOT_FOUND');
          }
          logAction = action;

          if (!sysConfig.features.hostedSynthesisEnabled) {
            throw new CloudApiError(400, 'MODEL_NOT_AVAILABLE');
          }
          if (activeUser.accessMode === 'byok') {
            throw new CloudApiError(
              403,
              'FORBIDDEN',
              'Hosted note processing is disabled for your account.',
            );
          }

          if (action === 'visual_grounding') {
            const visionRes = await handleVisualGroundingRequest({
              request,
              env,
              adminStore,
              sysConfig,
              userId,
              clientIp,
              requestId,
              rawPath,
              startedAt,
              maxSynthesisBytes,
              clock,
              logSink: deps.logSink,
              visionInFlightByUser,
              buildSynthesisModule,
              onResolvedModel: (modelId) => {
                logModel = modelId;
              },
            });
            return finalize(visionRes);
          }

          await applyLimit('synthesis', userId, adminStore);

          const body = await readJsonBody(request, maxSynthesisBytes);

          // Never accept arbitrary client-controlled upstream URLs on the public HTTP route.
          if (body['upstreamUrl'] !== undefined) {
            throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
          }

          if (body['existingBlocks'] !== undefined && !Array.isArray(body['existingBlocks'])) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          if (
            body['preferences'] !== undefined &&
            (!body['preferences'] ||
              typeof body['preferences'] !== 'object' ||
              Array.isArray(body['preferences']))
          ) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }
          if (
            body['enableVisualCues'] !== undefined &&
            typeof body['enableVisualCues'] !== 'boolean'
          ) {
            throw new CloudApiError(400, 'INVALID_REQUEST');
          }

          const hasAudio =
            (typeof body['audioOggBase64'] === 'string' && body['audioOggBase64'].length > 0) ||
            (typeof body['audioWavBase64'] === 'string' && body['audioWavBase64'].length > 0);

          // Issue #78: Enforce server model catalog allowlist and derive authoritative provider.
          const catalogModels = await adminStore.listModels({ includeUsageStats: false });
          const requestedModel = typeof body['model'] === 'string' ? body['model'] : undefined;
          const envDefaultGemini = env.DEFAULT_GEMINI_MODEL?.trim();
          let resolvedModel = resolveSynthesisModelFromCatalog(
            catalogModels,
            action as SynthesisAction,
            requestedModel,
            body['provider'] as SynthesisRequestInput['provider'],
            hasAudio,
          );
          // Preserve operator env.DEFAULT_GEMINI_MODEL override when client omits model and no admin config override exists.
          if (
            !requestedModel &&
            !body['provider'] &&
            sysConfig.updatedBy === null &&
            envDefaultGemini &&
            isValidModelId(envDefaultGemini)
          ) {
            const matchedCatalog = catalogModels.find(
              (m) => m.id === envDefaultGemini && m.provider === 'gemini',
            );
            resolvedModel = matchedCatalog ?? {
              ...resolvedModel,
              id: envDefaultGemini,
              provider: 'gemini',
            };
          }
          logModel = resolvedModel.id;

          const synthesisModule = buildSynthesisModule(adminStore);

          const rawPriorTurns = action === 'ask' && Array.isArray(body['priorTurns'])
            ? (body['priorTurns'] as SynthesisRequestInput['priorTurns'])
            : undefined;

          const synthesisInput: SynthesisRequestInput = {
            action: action as SynthesisAction,
            lectureId: typeof body['lectureId'] === 'string' ? body['lectureId'] : '',
            provider: resolvedModel.provider,
            model: resolvedModel.id,
            audioOggBase64: body['audioOggBase64'] as string | undefined,
            audioWavBase64: body['audioWavBase64'] as string | undefined,
            transcriptHint: body['transcriptHint'] as string | undefined,
            fullTranscript: body['fullTranscript'] as string | undefined,
            question: body['question'] as string | undefined,
            ...(rawPriorTurns && rawPriorTurns.length > 0 ? { priorTurns: rawPriorTurns } : {}),
            courseGlossary: body['courseGlossary'] as string | undefined,
            preferences: body['preferences'] as SynthesisRequestInput['preferences'],
            enableVisualCues: body['enableVisualCues'] as boolean | undefined,
            existingBlocks:
              body['existingBlocks'] === undefined
                ? []
                : (body['existingBlocks'] as SynthesisRequestInput['existingBlocks']),
          };

          // Atomically reserve 1 monthly synthesis request BEFORE calling upstream AI (or serving cache)
          // to prevent parallel TOCTOU & SSE abort bypasses while enforcing request quotas consistently.
          const reservationNowMs = clock();
          await adminStore.reserveSynthesisRequest(userId, reservationNowMs, { skipRollover: true });

          const accept = request.headers.get('accept') ?? '';
          const wantsSse = accept.includes('text/event-stream');
          const responseCacheTtlSec = Math.max(
            60,
            Math.min(86_400, Math.floor(sysConfig.features.responseCacheTtlSec || 3600)),
          );
          const cacheEligible =
            sysConfig.features.responseCacheEnabled &&
            !hasAudio &&
            CACHEABLE_SYNTHESIS_ACTIONS.has(action) &&
            !hasSynthesisCacheBypassHeader(request) &&
            hasCacheableSynthesisContent(synthesisInput);

          let synthesisCacheKey: string | null = null;
          if (cacheEligible) {
            try {
              synthesisCacheKey = await computeSynthesisCacheKey(userId, synthesisInput);
            } catch (err) {
              await adminStore.refundSynthesisRequest(userId, clock()).catch(() => undefined);
              throw err;
            }
            const cachedEntry = await adminStore.getSynthesisCacheEntry(
              userId,
              synthesisCacheKey,
              reservationNowMs,
            );
            if (cachedEntry) {
              let parsedCached: SynthesisResult | null = null;
              try {
                const candidate = JSON.parse(cachedEntry.responseJson) as SynthesisResult;
                if (candidate && typeof candidate === 'object' && candidate.lectureId === synthesisInput.lectureId) {
                  parsedCached = candidate;
                }
              } catch {
                parsedCached = null;
              }
              if (parsedCached) {
                const hitNowMs = clock();
                const hitLatencyMs = Math.max(0, hitNowMs - startedAt);
                const savedTokens =
                  cachedEntry.inputTokens + cachedEntry.outputTokens + cachedEntry.thoughtTokens;
                const savedCostUsd = cachedEntry.estimatedCostUsd;
                const hitResult: SynthesisResult = {
                  ...parsedCached,
                  usage: {
                    inputTokens: 0,
                    outputTokens: 0,
                    cachedInputTokens: 0,
                    thoughtTokens: 0,
                    totalTokens: 0,
                    tokensSaved: savedTokens,
                    cacheStatus: 'server_hit',
                    latencyMs: hitLatencyMs,
                    audioBytes: 0,
                  },
                };
                scheduleBackground(
                  ctx,
                  Promise.all([
                    adminStore.recordSynthesisCacheHit(userId, synthesisCacheKey, hitNowMs),
                    adminStore.recordUsageEvent({
                      userId,
                      lectureId: hitResult.lectureId,
                      action: hitResult.action,
                      provider: hitResult.provider,
                      modelId: hitResult.model,
                      clientMode: 'hosted',
                      statusCode: 200,
                      latencyMs: hitLatencyMs,
                      inputTokens: 0,
                      outputTokens: 0,
                      cachedInputTokens: 0,
                      thoughtTokens: 0,
                      tokensSaved: savedTokens,
                      estimatedCostUsd: 0,
                      grossCostUsd: savedCostUsd,
                      costSavedUsd: savedCostUsd,
                      cacheStatus: 'server_hit',
                      cacheKey: synthesisCacheKey,
                      audioBytes: 0,
                      createdAt: hitNowMs,
                    }),
                    adminStore.recordUserUsage(userId, {
                      requests: 0,
                      tokens: 0,
                      cachedTokens: savedTokens,
                      nowMs: hitNowMs,
                    }),
                  ]),
                );
                if (wantsSse) {
                  const statusFrame = `event: status\ndata: ${JSON.stringify({ stage: 'completed', model: hitResult.model, provider: hitResult.provider, cached: true })}\n\n`;
                  return finalize(
                    new Response(statusFrame + formatSynthesisSse(hitResult), {
                      status: 200,
                      headers: {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'X-Keyleaf-Cache': 'HIT',
                      },
                    }),
                  );
                }
                return finalize(jsonResponse(hitResult, 200, { 'X-Keyleaf-Cache': 'HIT' }));
              }
            }
          }

          const recordSynthesisAccounting = async (
            result: SynthesisResult,
            meta?: { cancelled?: boolean },
          ) => {
            const inputTokens = result.usage?.inputTokens ?? 0;
            const outputTokens = result.usage?.outputTokens ?? 0;
            const cachedInputTokens = Math.min(inputTokens, result.usage?.cachedInputTokens ?? 0);
            const thoughtTokens = result.usage?.thoughtTokens ?? 0;
            const totalTokens = Math.max(
              result.usage?.totalTokens ?? 0,
              inputTokens + outputTokens + thoughtTokens,
            );
            const cost = estimateDetailedUsageCostUsd(resolvedModel, {
              inputTokens,
              outputTokens,
              cachedInputTokens,
              thoughtTokens,
              provider: result.provider,
            });
            const cacheStatus = cachedInputTokens > 0 ? 'prompt_hit' : 'miss';
            const nowMs = clock();

            const tasks: Array<Promise<unknown>> = [
              adminStore.recordUsageEvent({
                userId,
                lectureId: result.lectureId,
                action: result.action,
                provider: result.provider,
                modelId: result.model,
                clientMode: 'hosted',
                statusCode: 200,
                latencyMs: result.usage?.latencyMs ?? Math.max(0, nowMs - startedAt),
                inputTokens,
                outputTokens,
                cachedInputTokens,
                thoughtTokens,
                tokensSaved: cachedInputTokens,
                estimatedCostUsd: cost.netCostUsd,
                grossCostUsd: cost.grossCostUsd,
                costSavedUsd: cost.costSavedUsd,
                cacheStatus,
                cacheKey: synthesisCacheKey,
                audioBytes: result.usage?.audioBytes ?? 0,
                createdAt: nowMs,
              }),
              // Request count was already atomically incremented by reserveSynthesisRequest; record token & cache consumption.
              adminStore.recordUserUsage(userId, {
                requests: 0,
                tokens: totalTokens,
                cachedTokens: cachedInputTokens,
                nowMs,
              }),
            ];

            if (
              synthesisCacheKey &&
              !meta?.cancelled &&
              (totalTokens > 0 || result.answerMd !== null || result.mutations.length > 0)
            ) {
              const cacheablePayload: SynthesisResult = {
                ...result,
                usage: undefined,
              };
              const serialized = JSON.stringify(cacheablePayload);
              const sizeBytes = new TextEncoder().encode(serialized).byteLength;
              if (sizeBytes <= MAX_SYNTHESIS_CACHE_ENTRY_BYTES) {
                tasks.push(
                  adminStore.upsertSynthesisCacheEntry({
                    userId,
                    cacheKey: synthesisCacheKey,
                    lectureId: result.lectureId,
                    action: result.action as CacheableSynthesisAction,
                    provider: result.provider,
                    modelId: result.model,
                    responseJson: serialized,
                    sizeBytes,
                    inputTokens,
                    outputTokens,
                    thoughtTokens,
                    estimatedCostUsd: cost.grossCostUsd,
                    expiresAt: nowMs + responseCacheTtlSec * 1000,
                    createdAt: nowMs,
                  }),
                );
              }
            }

            await Promise.all(tasks);
          };

          if (wantsSse) {
            try {
              const streamRes = await synthesisModule.synthesizeStream(
                synthesisInput,
                (res, meta) => {
                  scheduleBackground(ctx, recordSynthesisAccounting(res, meta));
                },
              );
              return finalize(streamRes);
            } catch (err) {
              await adminStore.refundSynthesisRequest(userId, clock()).catch(() => undefined);
              throw err;
            }
          }

          try {
            const result = await synthesisModule.synthesize(synthesisInput);
            scheduleBackground(ctx, recordSynthesisAccounting(result, { cancelled: false }));
            return finalize(
              jsonResponse(
                result,
                200,
                synthesisCacheKey ? { 'X-Keyleaf-Cache': 'MISS' } : undefined,
              ),
            );
          } catch (err) {
            await adminStore.refundSynthesisRequest(userId, clock()).catch(() => undefined);
            throw err;
          }
        }

        throw new CloudApiError(404, 'NOT_FOUND');
      } catch (err) {
        if (err instanceof JwtAuthError) {
          return finalize(
            jsonResponse(
              {
                error: {
                  code: err.code,
                  userMessage: err.userMessage,
                },
              },
              401,
              { 'WWW-Authenticate': 'Bearer' },
            ),
            err.code,
            err.reason,
          );
        }
        if (err instanceof CloudApiError) {
          const extraHeaders: Record<string, string> = {};
          if (err.retryAfterSeconds !== undefined) {
            extraHeaders['Retry-After'] = String(err.retryAfterSeconds);
          }
          return finalize(
            jsonResponse(
              {
                error: {
                  code: err.code,
                  userMessage: err.userMessage,
                },
              },
              err.status,
              extraHeaders,
            ),
            err.code,
            err.userMessage,
          );
        }
        return finalize(
          jsonResponse(
            {
              error: {
                code: 'INTERNAL_ERROR',
                userMessage: USER_ERROR_MESSAGES.INTERNAL_ERROR,
              },
            },
            500,
          ),
          'INTERNAL_ERROR',
          'Unhandled server error',
        );
      }
    },
  };
}

export default createCloudBackboneWorker();
