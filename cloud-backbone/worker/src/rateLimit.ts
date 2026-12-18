import type { ControlPlaneStore } from './adminStore';
import {
  CloudApiError,
  type RateLimitLike,
  type RateLimitsConfig,
  type StoredUserRecord,
} from './types';

export type RateLimitGroup =
  | 'synthesis'
  | 'vision'
  | 'sync'
  | 'audio'
  | 'auth'
  | 'admin'
  | 'public';

export const MONTHLY_QUOTA_PERIOD_MS = 30 * 86_400_000; // 30-day rolling monthly allowance
export const VISION_RATE_LIMITS = {
  perMin: 15,
  perHour: 90,
  per30Days: 1200,
} as const;

export function extractClientIp(
  request: Request,
  options?: { trustXForwardedFor?: boolean },
): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp && cfIp.length <= 64) {
    return cfIp;
  }
  if (options?.trustXForwardedFor === true) {
    const rawXff = request.headers.get('x-forwarded-for');
    if (rawXff) {
      // Take the rightmost proxy-appended hop rather than the client-spoofable leftmost entry.
      const parts = rawXff
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part.length <= 64);
      const rightmost = parts[parts.length - 1];
      if (rightmost) {
        return rightmost;
      }
    }
  }
  return 'unknown';
}

export function needsMonthlyQuotaRollover(user: StoredUserRecord, nowMs: number): boolean {
  const anchor = user.quotaResetAt > 0 ? user.quotaResetAt : user.createdAt;
  return anchor > 0 && nowMs >= anchor + MONTHLY_QUOTA_PERIOD_MS;
}

interface LimitSpec {
  key: string;
  limit: number;
  windowMs: number;
}

function buildLimitSpecs(
  group: RateLimitGroup,
  subjectKey: string,
  limits: RateLimitsConfig,
): LimitSpec[] {
  switch (group) {
    case 'synthesis':
      return [
        { key: `rl:syn:1m:${subjectKey}`, limit: limits.synthesisPerMin, windowMs: 60_000 },
        { key: `rl:syn:1d:${subjectKey}`, limit: limits.synthesisPerDay, windowMs: 86_400_000 },
      ];
    case 'vision':
      return [
        { key: `rl:vis:1m:${subjectKey}`, limit: VISION_RATE_LIMITS.perMin, windowMs: 60_000 },
        { key: `rl:vis:1h:${subjectKey}`, limit: VISION_RATE_LIMITS.perHour, windowMs: 3_600_000 },
        {
          key: `rl:vis:30d:${subjectKey}`,
          limit: VISION_RATE_LIMITS.per30Days,
          windowMs: MONTHLY_QUOTA_PERIOD_MS,
        },
      ];
    case 'sync':
      return [{ key: `rl:sync:1m:${subjectKey}`, limit: limits.syncOpsPerMin, windowMs: 60_000 }];
    case 'audio':
      return [
        { key: `rl:audio:1h:${subjectKey}`, limit: limits.audioUploadsPerHour, windowMs: 3_600_000 },
      ];
    case 'auth':
      return [{ key: `rl:auth:1m:${subjectKey}`, limit: limits.authPerMin, windowMs: 60_000 }];
    case 'admin':
      return [{ key: `rl:admin:1m:${subjectKey}`, limit: limits.adminPerMin, windowMs: 60_000 }];
    case 'public':
      return [{ key: `rl:pub:1m:${subjectKey}`, limit: limits.globalPerMin, windowMs: 60_000 }];
  }
}

/**
 * Enforces Cloudflare native edge `RateLimitLike` checks BEFORE any D1 reads or writes.
 * For `'vision'`, checks both per-user and per-IP keys so multi-account bursts from a single IP
 * are throttled at the edge before touching D1.
 */
export async function enforceEdgeRateLimit(params: {
  group: RateLimitGroup;
  userId?: string | null;
  clientIp: string;
  cfRateLimiter?: RateLimitLike;
}): Promise<void> {
  if (!params.cfRateLimiter) {
    return;
  }
  const subjectKey = params.userId ? `u:${params.userId}` : `ip:${params.clientIp}`;
  const outcome = await params.cfRateLimiter.limit({
    key: `${params.group}:${subjectKey}`,
  });
  if (!outcome.success) {
    throw new CloudApiError(429, 'RATE_LIMITED', undefined, 60);
  }
  if (params.group === 'vision' && params.userId) {
    const ipOutcome = await params.cfRateLimiter.limit({
      key: `${params.group}:ip:${params.clientIp}`,
    });
    if (!ipOutcome.success) {
      throw new CloudApiError(429, 'RATE_LIMITED', undefined, 60);
    }
  }
}

/**
 * Enforces sliding-window per-user & per-IP rate limits.
 * Uses Cloudflare native `RateLimitLike` binding when attached, plus persistent
 * store-backed window counters (`rate_limit_buckets` in D1 or in-memory Map).
 */
export async function enforceRateLimit(params: {
  group: RateLimitGroup;
  userId?: string | null;
  clientIp: string;
  store: ControlPlaneStore;
  rateLimits: RateLimitsConfig;
  cfRateLimiter?: RateLimitLike;
  nowMs?: number;
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const subjectKey = params.userId ? `u:${params.userId}` : `ip:${params.clientIp}`;

  await enforceEdgeRateLimit({
    group: params.group,
    userId: params.userId,
    clientIp: params.clientIp,
    cfRateLimiter: params.cfRateLimiter,
  });

  const activeSpecs = buildLimitSpecs(params.group, subjectKey, params.rateLimits).filter(
    (spec) => spec.limit > 0,
  );
  if (activeSpecs.length === 0) {
    return;
  }

  const buckets =
    activeSpecs.length === 1
      ? [
          await params.store.incrementRateLimitBucket(
            activeSpecs[0]!.key,
            activeSpecs[0]!.windowMs,
            nowMs,
          ),
        ]
      : await params.store.incrementRateLimitBucketsBatch(
          activeSpecs.map((spec) => ({
            bucketKey: spec.key,
            windowMs: spec.windowMs,
            limit: spec.limit,
          })),
          nowMs,
        );

  for (let i = 0; i < activeSpecs.length; i += 1) {
    const spec = activeSpecs[i]!;
    const bucket = buckets[i]!;
    if (bucket.count > spec.limit) {
      const elapsedMs = Math.max(0, nowMs - bucket.windowStartMs);
      const retryAfterSeconds = Math.max(1, Math.ceil((spec.windowMs - elapsedMs) / 1000));
      throw new CloudApiError(429, 'RATE_LIMITED', undefined, retryAfterSeconds);
    }
  }
}

/**
 * Enforces per-user R2 audio storage quota before uploading an audio object.
 * Subtracts `existingObjectBytes` when overwriting an existing lecture recording.
 */
export function enforceAudioStorageQuota(
  user: StoredUserRecord,
  currentBytes: number,
  incomingBytes: number,
  existingObjectBytes: number = 0,
): void {
  if (user.status === 'suspended') {
    throw new CloudApiError(403, 'USER_SUSPENDED');
  }
  const effectiveCurrent = Math.max(0, currentBytes - Math.max(0, existingObjectBytes));
  if (
    user.r2StorageLimitBytes >= 0 &&
    effectiveCurrent + incomingBytes > user.r2StorageLimitBytes
  ) {
    throw new CloudApiError(413, 'STORAGE_QUOTA_EXCEEDED');
  }
}
