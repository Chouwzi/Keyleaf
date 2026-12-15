import type { ControlPlaneStore } from './adminStore';
import {
  CloudApiError,
  type RateLimitLike,
  type RateLimitsConfig,
  type StoredUserRecord,
} from './types';

export type RateLimitGroup = 'synthesis' | 'sync' | 'audio' | 'auth' | 'admin' | 'public';

export const MONTHLY_QUOTA_PERIOD_MS = 30 * 86_400_000; // 30-day rolling monthly allowance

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

  if (params.cfRateLimiter) {
    const outcome = await params.cfRateLimiter.limit({
      key: `${params.group}:${subjectKey}`,
    });
    if (!outcome.success) {
      throw new CloudApiError(429, 'RATE_LIMITED', undefined, 60);
    }
  }

  const specs = buildLimitSpecs(params.group, subjectKey, params.rateLimits);
  for (const spec of specs) {
    if (spec.limit <= 0) {
      continue;
    }
    const bucket = await params.store.incrementRateLimitBucket(spec.key, spec.windowMs, nowMs);
    if (bucket.count > spec.limit) {
      const elapsedMs = Math.max(0, nowMs - bucket.windowStartMs);
      const retryAfterSeconds = Math.max(1, Math.ceil((spec.windowMs - elapsedMs) / 1000));
      throw new CloudApiError(429, 'RATE_LIMITED', undefined, retryAfterSeconds);
    }
  }
}

/**
 * Enforces monthly AI request and token quotas before invoking upstream synthesis providers.
 * Non-negative limits (including 0) are strictly enforced; only negative limits indicate unlimited.
 */
export function enforceMonthlySynthesisQuota(user: StoredUserRecord): void {
  if (user.status === 'suspended') {
    throw new CloudApiError(403, 'USER_SUSPENDED');
  }
  if (
    user.monthlyRequestLimit >= 0 &&
    user.monthlyRequestsUsed >= user.monthlyRequestLimit
  ) {
    throw new CloudApiError(429, 'QUOTA_EXCEEDED');
  }
  if (user.monthlyTokenLimit >= 0 && user.monthlyTokensUsed >= user.monthlyTokenLimit) {
    throw new CloudApiError(429, 'QUOTA_EXCEEDED');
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
