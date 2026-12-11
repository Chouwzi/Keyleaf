import {
  createJwksFetcher,
  extractBearerToken,
  JwtAuthError,
  verifySupabaseJwt,
  type JwksDocument,
  type JwtVerificationConfig,
} from './auth';
import {
  DEFAULT_GEMINI_MODEL,
  formatSynthesisSse,
  NoteSynthesisModule,
  type SynthesisAction,
  type SynthesisRequestInput,
} from './noteSynthesis';
import {
  InMemorySyncStorageBackend,
  OpLogSyncEngine,
  type SyncOpInput,
} from './opLogSync';
import {
  DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
  handleR2AudioDownload,
  handleR2AudioUpload,
} from './r2Audio';
import {
  CLOUD_BACKBONE_VERSION,
  CloudApiError,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  isValidModelId,
  parseCsvAllowlist,
  readLimitedBytes,
  USER_ERROR_MESSAGES,
  type WorkerEnv,
} from './types';

const DEFAULT_MAX_JSON_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_SYNTHESIS_BODY_BYTES = 8_388_608; // 8 MiB

const SYNTHESIS_ACTIONS: ReadonlySet<string> = new Set<SynthesisAction>([
  'chunk_synthesis',
  'ask',
  'polish',
  'rebuild',
]);

export interface CloudBackboneDependencies {
  syncEngine?: OpLogSyncEngine;
  synthesisModule?: NoteSynthesisModule;
  jwksResolver?: () => Promise<JwksDocument>;
  clock?: () => number;
  fetchFn?: typeof fetch;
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

function parseAllowedOrigins(env: WorkerEnv): ReadonlySet<string> {
  const entries = parseCsvAllowlist(env.ALLOWED_ORIGINS, []);
  const normalized = new Set<string>();
  for (const entry of entries) {
    if (entry === '*') {
      // Never allow wildcard CORS on authenticated APIs.
      continue;
    }
    try {
      const url = new URL(entry);
      const isHttps = url.protocol === 'https:';
      const isLoopbackHttp =
        url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
      if ((isHttps || isLoopbackHttp) && url.origin !== 'null') {
        normalized.add(url.origin);
      }
    } catch {
      // Ignore malformed origin config entries fail-closed.
    }
  }
  return normalized;
}

function applySecurityAndCorsHeaders(
  response: Response,
  allowedOrigin: string | null,
): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  if (!headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, Accept');
    headers.set(
      'Access-Control-Expose-Headers',
      'Content-Range, Accept-Ranges, Content-Length, ETag',
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(body: unknown, status: number = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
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

function resolveJwtConfig(
  env: WorkerEnv,
  deps: CloudBackboneDependencies,
  jwksFetcherCache: Map<string, () => Promise<JwksDocument>>,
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
      fetchFn: deps.fetchFn,
      clock: deps.clock,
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
 * Creates a Cloudflare Worker fetch handler wiring zero-trust JWT auth,
 * strict CORS allowlist, streaming body caps, Op-Log Sync, R2 Audio, and NoteSynthesisModule.
 */
export function createCloudBackboneWorker(deps: CloudBackboneDependencies = {}) {
  const defaultSyncEngine =
    deps.syncEngine ?? new OpLogSyncEngine(new InMemorySyncStorageBackend(deps.clock));
  const jwksFetcherCache = new Map<string, () => Promise<JwksDocument>>();

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const allowedOrigins = parseAllowedOrigins(env);
      const requestOrigin = request.headers.get('origin');
      const matchedOrigin =
        requestOrigin !== null && allowedOrigins.has(requestOrigin) ? requestOrigin : null;

      if (request.method === 'OPTIONS') {
        if (requestOrigin !== null && !matchedOrigin) {
          return applySecurityAndCorsHeaders(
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
          );
        }
        return applySecurityAndCorsHeaders(new Response(null, { status: 204 }), matchedOrigin);
      }

      if (requestOrigin !== null && !matchedOrigin) {
        return applySecurityAndCorsHeaders(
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
        );
      }

      try {
        const rawPath = getRawPathname(request.url);
        const url = new URL(request.url);

        if (rawPath === '/v1/health') {
          if (request.method !== 'GET') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          return applySecurityAndCorsHeaders(
            jsonResponse({
              ok: true,
              service: 'keyleaf-cloud-backbone',
              version: CLOUD_BACKBONE_VERSION,
            }),
            matchedOrigin,
          );
        }

        // All non-health /v1/* routes require a cryptographically verified Supabase JWT.
        const jwtConfig = resolveJwtConfig(env, deps, jwksFetcherCache);
        const bearer = extractBearerToken(request.headers.get('authorization'));
        const claims = await verifySupabaseJwt(bearer, jwtConfig, deps.clock);
        const userId = claims.sub;

        const maxJsonBytes = parsePositiveInt(
          env.MAX_JSON_BODY_BYTES,
          DEFAULT_MAX_JSON_BODY_BYTES,
        );
        const maxSynthesisBytes = parsePositiveInt(
          env.MAX_SYNTHESIS_BODY_BYTES,
          DEFAULT_MAX_SYNTHESIS_BODY_BYTES,
        );
        const maxAudioBytes = parsePositiveInt(
          env.MAX_AUDIO_UPLOAD_BYTES,
          DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
        );

        // Route 1: /v1/sync/ops
        if (rawPath === '/v1/sync/ops') {
          if (request.method === 'POST') {
            const body = await readJsonBody(request, maxJsonBytes);
            const ops = body['ops'];
            if (!Array.isArray(ops)) {
              throw new CloudApiError(400, 'INVALID_REQUEST');
            }
            const pushResult = await defaultSyncEngine.pushOps(userId, ops as SyncOpInput[]);
            return applySecurityAndCorsHeaders(jsonResponse(pushResult, 200), matchedOrigin);
          }

          if (request.method === 'GET') {
            const afterSeqRaw = url.searchParams.get('afterSeq') ?? '0';
            const limitRaw = url.searchParams.get('limit') ?? '100';
            if (!/^\d+$/.test(afterSeqRaw) || !/^\d+$/.test(limitRaw)) {
              throw new CloudApiError(400, 'INVALID_REQUEST');
            }
            const pullResult = await defaultSyncEngine.pullOps(
              userId,
              Number.parseInt(afterSeqRaw, 10),
              Number.parseInt(limitRaw, 10),
            );
            return applySecurityAndCorsHeaders(jsonResponse(pullResult, 200), matchedOrigin);
          }

          throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
        }

        // Route 2: /v1/sync/rebalance
        if (rawPath === '/v1/sync/rebalance') {
          if (request.method !== 'POST') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          const body = await readJsonBody(request, maxJsonBytes);
          if (typeof body['lectureId'] !== 'string') {
            throw new CloudApiError(400, 'INVALID_LECTURE_ID');
          }
          const rebalanced = await defaultSyncEngine.rebalanceLecture(userId, body['lectureId']);
          return applySecurityAndCorsHeaders(jsonResponse(rebalanced, 200), matchedOrigin);
        }

        // Route 3: /v1/audio/:lectureId (raw path checked so %2f / .. cannot sneak past routing)
        if (rawPath.startsWith('/v1/audio/')) {
          const rawLectureSegment = rawPath.slice('/v1/audio/'.length);
          if (request.method === 'PUT') {
            const uploadRes = await handleR2AudioUpload(
              request,
              env.R2_AUDIO,
              userId,
              rawLectureSegment,
              { maxBytes: maxAudioBytes },
            );
            return applySecurityAndCorsHeaders(uploadRes, matchedOrigin);
          }
          if (request.method === 'GET') {
            const downloadRes = await handleR2AudioDownload(
              request,
              env.R2_AUDIO,
              userId,
              rawLectureSegment,
            );
            return applySecurityAndCorsHeaders(downloadRes, matchedOrigin);
          }
          throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
        }

        // Route 4: /v1/synthesis/:action
        if (rawPath.startsWith('/v1/synthesis/')) {
          if (request.method !== 'POST') {
            throw new CloudApiError(405, 'METHOD_NOT_ALLOWED');
          }
          const action = rawPath.slice('/v1/synthesis/'.length);
          if (!SYNTHESIS_ACTIONS.has(action)) {
            throw new CloudApiError(404, 'NOT_FOUND');
          }
          const body = await readJsonBody(request, maxSynthesisBytes);

          // Never accept arbitrary client-controlled upstream URLs on the public HTTP route.
          if (body['upstreamUrl'] !== undefined) {
            throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
          }

          const allowedUpstreamHosts = parseCsvAllowlist(
            env.ALLOWED_UPSTREAM_HOSTS,
            DEFAULT_ALLOWED_UPSTREAM_HOSTS,
          );
          const synthesisModule =
            deps.synthesisModule ??
            new NoteSynthesisModule({
              allowedUpstreamHosts,
              geminiApiKey: env.GEMINI_API_KEY,
              openaiApiKey: env.OPENAI_API_KEY,
              defaultGeminiModel: resolveDefaultGeminiModel(env.DEFAULT_GEMINI_MODEL),
              fetchFn: deps.fetchFn,
            });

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

          const synthesisInput: SynthesisRequestInput = {
            action: action as SynthesisAction,
            lectureId: typeof body['lectureId'] === 'string' ? body['lectureId'] : '',
            provider: body['provider'] as SynthesisRequestInput['provider'],
            model: body['model'] as string | undefined,
            audioOggBase64: body['audioOggBase64'] as string | undefined,
            transcriptHint: body['transcriptHint'] as string | undefined,
            fullTranscript: body['fullTranscript'] as string | undefined,
            question: body['question'] as string | undefined,
            courseGlossary: body['courseGlossary'] as string | undefined,
            preferences: body['preferences'] as SynthesisRequestInput['preferences'],
            existingBlocks:
              body['existingBlocks'] === undefined
                ? []
                : (body['existingBlocks'] as SynthesisRequestInput['existingBlocks']),
          };

          const result = await synthesisModule.synthesize(synthesisInput);

          const accept = request.headers.get('accept') ?? '';
          if (accept.includes('text/event-stream')) {
            return applySecurityAndCorsHeaders(
              new Response(formatSynthesisSse(result), {
                status: 200,
                headers: {
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-store',
                },
              }),
              matchedOrigin,
            );
          }

          return applySecurityAndCorsHeaders(jsonResponse(result, 200), matchedOrigin);
        }

        throw new CloudApiError(404, 'NOT_FOUND');
      } catch (err) {
        if (err instanceof JwtAuthError) {
          return applySecurityAndCorsHeaders(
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
            matchedOrigin,
          );
        }
        if (err instanceof CloudApiError) {
          return applySecurityAndCorsHeaders(
            jsonResponse(
              {
                error: {
                  code: err.code,
                  userMessage: err.userMessage,
                },
              },
              err.status,
            ),
            matchedOrigin,
          );
        }
        return applySecurityAndCorsHeaders(
          jsonResponse(
            {
              error: {
                code: 'INTERNAL_ERROR',
                userMessage: USER_ERROR_MESSAGES.INTERNAL_ERROR,
              },
            },
            500,
          ),
          matchedOrigin,
        );
      }
    },
  };
}

export default createCloudBackboneWorker();
