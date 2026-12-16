import type { ControlPlaneStore, UpdateProviderKeyStatsInput } from './adminStore';
import { sha256HexString } from './auth';
import {
  base64ToBytes,
  bindDefaultFetch,
  buildGeminiGenerateContentUrl,
  bytesToBase64,
  CloudApiError,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  GEMINI_AI_STUDIO_HOST,
  getGeminiSurfaceHost,
  isUniqueConstraintError,
  isValidKeyPoolStrategy,
  isValidModelId,
  readStreamBytesLimited,
  resolveGeminiCandidateSurfaces,
  validateUpstreamUrl,
  type AdminProviderKeyPoolResponse,
  type AdminProviderKeyPoolSummary,
  type AdminProviderKeyRecord,
  type GeminiApiSurface,
  type KeyPoolStrategy,
  type ProviderKeyStatus,
  type StoredProviderKeyRecord,
  type WorkerEnv,
} from './types';

const MAX_BULK_IMPORT_KEYS = 50;
export const MAX_TOTAL_POOL_KEYS = 200;
const MIN_KEY_ENCRYPTION_SECRET_LENGTH = 16;
const HALF_OPEN_PROBE_MIN_INTERVAL_MS = 5_000;
const KEY_PROBE_TIMEOUT_MS = 10_000;
const RPM_WINDOW_MS = 60_000;
const EWMA_ALPHA = 0.3;
const MIN_RETRY_AFTER_SECONDS = 15;
const MAX_RETRY_AFTER_SECONDS = 3600;
const MAX_ROTATION_ATTEMPTS = 3;

const AES_GCM_VERSION = 'v1';
const AES_GCM_IV_BYTES = 12;
const MAX_GEMINI_ERROR_BODY_BYTES = 8_192;
const HKDF_SALT = new TextEncoder().encode('keyleaf:provider-key-vault:salt:v1');
const HKDF_INFO = new TextEncoder().encode('keyleaf:provider-key-vault:aes-256-gcm:v1');
const AES_GCM_AAD = new TextEncoder().encode('provider:gemini:v1');
const GEMINI_PROBE_URL = `https://${GEMINI_AI_STUDIO_HOST}/v1beta/models?pageSize=1`;
const DEFAULT_VERTEX_PROBE_MODEL = 'gemini-3.1-flash-lite';

const BACKOFF_429_SECONDS = [60, 120, 300] as const;

const SECRET_LABEL_PATTERNS: readonly RegExp[] = [
  /AIza[0-9A-Za-z\-_]{10,}/,
  /AQ\.[0-9A-Za-z\-_.]{16,}/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/i,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
];

const GEMINI_API_KEY_INVALID_REASONS: ReadonlySet<string> = new Set([
  'API_KEY_INVALID',
  'API_KEY_EXPIRED',
  'ACCESS_TOKEN_TYPE_UNSUPPORTED',
]);

const GEMINI_API_KEY_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'API_KEY_HTTP_REFERRER_BLOCKED',
  'API_KEY_IP_ADDRESS_BLOCKED',
  'API_KEY_SERVICE_BLOCKED',
  'API_KEY_ANDROID_APP_BLOCKED',
  'API_KEY_IOS_APP_BLOCKED',
]);

const GEMINI_KEY_BLOCKED_400_RE =
  /\bapi[\s_-]?key\b[^.\n]{0,40}\b(?:blocked|restricted|denied)\b|\bapi_key_[a-z0-9_]*blocked\b/i;

const GEMINI_KEY_INVALID_400_RE =
  /\bapi[\s_-]?key\b[^.\n]{0,40}\b(?:not valid|invalid|expired|missing|required)\b|\b(?:pass|provide|enter|invalid|missing)[^.\n]{0,25}\b(?:valid\s+)?api[\s_-]?key\b|\bapi_key_(?:invalid|expired)\b/i;

function decodeCiphertextSegment(b64: string): Uint8Array {
  const bytes = base64ToBytes(b64);
  if (!bytes) {
    throw new Error('Invalid base64 ciphertext segment');
  }
  return bytes;
}

function isPlaceholderSecret(raw: string): boolean {
  return raw.startsWith('REPLACE_WITH_');
}

/**
 * Resolves the encryption master secret used for HKDF-SHA256 key derivation.
 * Priority: dedicated `env.KEY_ENCRYPTION_SECRET`, falling back to `env.AUTH_JWT_PRIVATE_JWK`.
 */
export function resolveKeyEncryptionSecret(env?: Partial<WorkerEnv>): string | null {
  const dedicated = env?.KEY_ENCRYPTION_SECRET?.trim() ?? '';
  if (dedicated && !isPlaceholderSecret(dedicated)) {
    return dedicated.length >= MIN_KEY_ENCRYPTION_SECRET_LENGTH ? dedicated : null;
  }
  const fallback = env?.AUTH_JWT_PRIVATE_JWK?.trim() ?? '';
  if (fallback && !isPlaceholderSecret(fallback)) {
    return fallback.length >= MIN_KEY_ENCRYPTION_SECRET_LENGTH ? fallback : null;
  }
  return null;
}

async function deriveVaultAesKey(masterSecret: string): Promise<CryptoKey> {
  const secretBytes = new TextEncoder().encode(masterSecret);
  const baseKey = await crypto.subtle.importKey('raw', secretBytes, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: HKDF_INFO,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts a raw provider key using HKDF-SHA256 -> AES-256-GCM with a fresh 96-bit random IV.
 * Output format: `v1:<iv_b64>:<ct_b64>`.
 */
export async function encryptProviderKeySecret(
  plaintext: string,
  masterSecret: string,
  cachedKey?: CryptoKey,
): Promise<string> {
  const aesKey = cachedKey ?? (await deriveVaultAesKey(masterSecret));
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AES_GCM_AAD },
    aesKey,
    encoded,
  );
  return `${AES_GCM_VERSION}:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuffer))}`;
}

/**
 * Decrypts a `v1:<iv_b64>:<ct_b64>` AES-256-GCM ciphertext back to plaintext.
 */
export async function decryptProviderKeySecret(
  ciphertext: string,
  masterSecret: string,
  cachedKey?: CryptoKey,
): Promise<string> {
  const parts = ciphertext.split(':');
  if (parts.length !== 3 || parts[0] !== AES_GCM_VERSION) {
    throw new Error('Unsupported ciphertext format');
  }
  const iv = decodeCiphertextSegment(parts[1]!);
  const ct = decodeCiphertextSegment(parts[2]!);
  if (iv.byteLength !== AES_GCM_IV_BYTES || ct.byteLength < 16) {
    throw new Error('Malformed ciphertext envelope');
  }
  const aesKey = cachedKey ?? (await deriveVaultAesKey(masterSecret));
  const ivBuffer = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
  const ctBuffer = ct.buffer.slice(ct.byteOffset, ct.byteOffset + ct.byteLength) as ArrayBuffer;
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(ivBuffer), additionalData: AES_GCM_AAD },
    aesKey,
    new Uint8Array(ctBuffer),
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(plainBuffer);
}

/**
 * Computes a deterministic SHA-256 hex fingerprint for deduplication without storing plaintext.
 */
export async function fingerprintProviderKey(rawKey: string): Promise<string> {
  return sha256HexString(rawKey.trim());
}

/**
 * Masks a raw key into a safe, non-sensitive display hint (e.g. `AIza...7kQ2`).
 */
export function maskProviderKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 5) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  return '****';
}

function validateGeminiApiKeyInput(rawKey: unknown): string {
  if (typeof rawKey !== 'string') {
    throw new CloudApiError(400, 'KEY_INVALID');
  }
  const trimmed = rawKey.trim();
  if (
    trimmed.length < 8 ||
    trimmed.length > 256 ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed) ||
    isPlaceholderSecret(trimmed)
  ) {
    throw new CloudApiError(400, 'KEY_INVALID');
  }
  return trimmed;
}

function validateKeyWeight(weight: unknown, fallback: number = 1): number {
  if (weight === undefined) {
    return fallback;
  }
  if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 1 || weight > 10) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  return weight;
}

export function containsSecretKeyPattern(value: string): boolean {
  for (const pattern of SECRET_LABEL_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return false;
}

export function validateKeyLabel(label: unknown, fallback: string = ''): string {
  if (label === undefined) {
    return fallback;
  }
  if (typeof label !== 'string') {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const cleaned = label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (cleaned.length > 120) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (cleaned.length > 0 && containsSecretKeyPattern(cleaned)) {
    throw new CloudApiError(
      400,
      'INVALID_REQUEST',
      'Key labels cannot contain access keys or secret values.',
    );
  }
  return cleaned;
}

async function readBoundedErrorSnippet(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    try {
      return (await res.text()).slice(0, maxBytes);
    } catch {
      return '';
    }
  }
  const combined = await readStreamBytesLimited(res.body, maxBytes, { truncate: true });
  if (combined.byteLength === 0) return '';
  return new TextDecoder('utf-8', { fatal: false }).decode(combined);
}

interface ParsedGeminiRpcError {
  grpcStatus?: string;
  reasons: string[];
  message?: string;
}

const SAFE_RPC_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function parseGeminiRpcError(snippet: string): ParsedGeminiRpcError {
  const out: ParsedGeminiRpcError = { reasons: [] };
  if (!snippet.trim()) {
    return out;
  }
  try {
    const parsed = JSON.parse(snippet) as {
      error?: {
        status?: unknown;
        message?: unknown;
        details?: Array<{ reason?: unknown }>;
      };
    };
    const err = parsed?.error;
    if (err && typeof err === 'object') {
      if (typeof err.status === 'string') {
        const st = err.status.trim().toUpperCase();
        if (st) out.grpcStatus = st;
      }
      if (Array.isArray(err.details)) {
        for (const detail of err.details) {
          if (typeof detail?.reason === 'string') {
            const reason = detail.reason.trim().toUpperCase();
            if (reason) out.reasons.push(reason);
          }
        }
      }
      if (typeof err.message === 'string') {
        out.message = err.message;
      }
    }
  } catch {
    // Non-JSON or truncated error body; callers fall through to bounded pattern checks.
  }
  return out;
}

function classifyGemini400Text(snippet: string, parsed: ParsedGeminiRpcError): number {
  if (!snippet.trim()) {
    return 400;
  }

  for (const reason of parsed.reasons) {
    if (GEMINI_API_KEY_INVALID_REASONS.has(reason)) {
      return 401;
    }
    if (
      GEMINI_API_KEY_BLOCKED_REASONS.has(reason) ||
      /^API_KEY_[A-Z0-9_]*BLOCKED$/.test(reason)
    ) {
      return 403;
    }
  }
  if (parsed.grpcStatus === 'UNAUTHENTICATED') return 401;
  if (parsed.grpcStatus === 'PERMISSION_DENIED') return 403;
  if (parsed.message) {
    if (GEMINI_KEY_BLOCKED_400_RE.test(parsed.message)) return 403;
    if (GEMINI_KEY_INVALID_400_RE.test(parsed.message)) return 401;
  }

  if (GEMINI_KEY_BLOCKED_400_RE.test(snippet)) {
    return 403;
  }
  if (GEMINI_KEY_INVALID_400_RE.test(snippet)) {
    return 401;
  }
  return 400;
}

export interface GeminiErrorDiagnostic {
  surface?: GeminiApiSurface;
  httpStatus?: number;
  grpcStatus?: string;
  errorReason?: string;
  hint?: string;
}

function extractSafeGeminiDiagnostic(
  httpStatus: number,
  snippet: string,
  parsed: ParsedGeminiRpcError,
  surface?: GeminiApiSurface,
): GeminiErrorDiagnostic {
  const diag: GeminiErrorDiagnostic = { httpStatus };
  if (surface) {
    diag.surface = surface;
  }
  if (parsed.grpcStatus && SAFE_RPC_CODE_RE.test(parsed.grpcStatus)) {
    diag.grpcStatus = parsed.grpcStatus;
  }
  for (const reason of parsed.reasons) {
    if (SAFE_RPC_CODE_RE.test(reason)) {
      diag.errorReason = reason;
      break;
    }
  }
  const messageText = parsed.message ?? snippet;

  if (/user location is not supported/i.test(messageText)) {
    diag.hint = 'location_unsupported';
  } else if (
    diag.errorReason === 'SERVICE_DISABLED' ||
    /has not been used in project|is disabled|service_disabled|enable it by visiting/i.test(messageText)
  ) {
    diag.hint = 'service_disabled';
  } else if (/billing|prepay|free tier is not available|quota_limit/i.test(messageText)) {
    diag.hint = 'billing_or_quota_precondition';
  } else if (
    (diag.errorReason && (GEMINI_API_KEY_BLOCKED_REASONS.has(diag.errorReason) || /^API_KEY_[A-Z0-9_]*BLOCKED$/.test(diag.errorReason))) ||
    GEMINI_KEY_BLOCKED_400_RE.test(messageText)
  ) {
    diag.hint = 'key_blocked';
  } else if (
    diag.errorReason === 'ACCESS_TOKEN_TYPE_UNSUPPORTED' ||
    /api keys are not supported|access_token_type_unsupported|oauth|authentication credential/i.test(messageText)
  ) {
    diag.hint = 'auth_type_unsupported';
  } else if (
    (diag.errorReason && GEMINI_API_KEY_INVALID_REASONS.has(diag.errorReason)) ||
    GEMINI_KEY_INVALID_400_RE.test(messageText)
  ) {
    diag.hint = 'key_invalid';
  } else if (/vertex|express mode/i.test(messageText)) {
    diag.hint = 'surface_mismatch';
  } else if (
    httpStatus === 404 ||
    /is not found|not supported for generatecontent/i.test(messageText)
  ) {
    diag.hint = 'model_not_found';
  } else if (/unknown name|cannot find field|invalid value at|invalid json/i.test(messageText)) {
    diag.hint = 'invalid_request_field';
  }

  return diag;
}

/**
 * Shared predicate deciding whether a rejected `AQ.` key request should be retried once on
 * the alternate Google API surface (Google AI Studio <-> Vertex AI Express Mode).
 */
export function shouldRetryGeminiAlternateSurface(
  status: number,
  diagnostic?: GeminiErrorDiagnostic,
): boolean {
  return (
    status === 401 ||
    status === 403 ||
    (status === 400 &&
      (diagnostic?.hint === 'auth_type_unsupported' ||
        diagnostic?.hint === 'surface_mismatch' ||
        diagnostic?.errorReason === 'ACCESS_TOKEN_TYPE_UNSUPPORTED'))
  );
}

/**
 * Classifies an unsuccessful Google Gemini HTTP response using a bounded 8 KiB body read on
 * HTTP 400/401/403/404 so Google's `API_KEY_INVALID` / `API_KEY_EXPIRED` / `API_KEY_*_BLOCKED`
 * responses map cleanly to `401` / `403` for quarantine and key-pool failover, while extracting
 * only strictly whitelisted non-secret RPC status/reason enums for Admin diagnostics.
 */
export async function classifyGeminiHttpError(
  res: Response,
  surface?: GeminiApiSurface,
): Promise<{
  status: number;
  retryAfterHeader: string | null;
  diagnostic?: GeminiErrorDiagnostic;
}> {
  const retryAfterHeader = res.headers.get('retry-after');
  if (res.status !== 400 && res.status !== 401 && res.status !== 403 && res.status !== 404) {
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, retryAfterHeader };
  }
  const snippet = await readBoundedErrorSnippet(res, MAX_GEMINI_ERROR_BODY_BYTES);
  const parsed = parseGeminiRpcError(snippet);
  const diagnostic = extractSafeGeminiDiagnostic(res.status, snippet, parsed, surface);
  return {
    status: res.status === 400 ? classifyGemini400Text(snippet, parsed) : res.status,
    retryAfterHeader,
    diagnostic,
  };
}

/**
 * Parses env-provisioned Gemini keys from BOTH `env.GEMINI_API_KEYS` (JSON string array OR
 * comma/newline-separated list) and legacy `env.GEMINI_API_KEY`, deduplicating in order.
 */
export function parseEnvGeminiKeys(env?: Partial<WorkerEnv>): string[] {
  const candidates: string[] = [];

  const multiRaw = env?.GEMINI_API_KEYS?.trim() ?? '';
  if (multiRaw.length > 0) {
    if (multiRaw.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(multiRaw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string') {
              candidates.push(item.trim());
            }
          }
        }
      } catch {
        // Fall through to delimiter split if malformed JSON bracket string.
        for (const piece of multiRaw.split(/[\r\n,]+/)) {
          candidates.push(piece.trim());
        }
      }
    } else {
      for (const piece of multiRaw.split(/[\r\n,]+/)) {
        candidates.push(piece.trim());
      }
    }
  }

  const singleRaw = env?.GEMINI_API_KEY?.trim() ?? '';
  if (singleRaw.length > 0) {
    candidates.push(singleRaw);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of candidates) {
    if (!key || isPlaceholderSecret(key) || /[\s\u0000-\u001f\u007f]/.test(key)) {
      continue;
    }
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/**
 * Parses an HTTP `Retry-After` header (integer seconds or HTTP-date) clamped to `15s..3600s`.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null | undefined,
  nowMs: number,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(secs)) return null;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, secs));
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaSec = Math.ceil((parsedDateMs - nowMs) / 1000);
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, deltaSec));
  }

  return null;
}

function computeRateLimitCooldownMs(
  consecutiveErrors: number,
  retryAfterHeader: string | null | undefined,
  nowMs: number,
): number {
  const retryAfterSec = parseRetryAfterSeconds(retryAfterHeader, nowMs);
  if (retryAfterSec !== null) {
    return retryAfterSec * 1000;
  }
  const idx = Math.min(Math.max(0, consecutiveErrors - 1), BACKOFF_429_SECONDS.length - 1);
  return BACKOFF_429_SECONDS[idx]! * 1000;
}

function computeTransientCooldownMs(consecutiveErrors: number): number {
  const exp = Math.min(Math.max(0, consecutiveErrors - 1), 3);
  return 15_000 * 2 ** exp;
}

function computeNextEwma(prev: number | null, latencyMs: number): number {
  const clamped = Math.max(0, latencyMs);
  if (prev === null || !Number.isFinite(prev)) {
    return Math.round(clamped * 10) / 10;
  }
  return Math.round((EWMA_ALPHA * clamped + (1 - EWMA_ALPHA) * prev) * 10) / 10;
}

function resolveEffectiveStatus(
  enabled: boolean,
  status: ProviderKeyStatus,
  cooldownUntil: number | null,
  nowMs: number,
): { status: ProviderKeyStatus; cooldownUntil: number | null } {
  if (status === 'invalid') {
    return { status: 'invalid', cooldownUntil: null };
  }
  if (!enabled) {
    return { status: 'disabled', cooldownUntil: null };
  }
  if (status === 'cooldown' && cooldownUntil !== null && cooldownUntil > nowMs) {
    return { status: 'cooldown', cooldownUntil };
  }
  return { status: 'healthy', cooldownUntil: null };
}

interface RuntimeKeyMetrics {
  inFlight: number;
  lastHalfOpenProbeAt: number;
  requestTimestampsMs: number[];
  // Live overlay for env keys (authoritative) and recent in-isolate transitions for DB keys.
  hasHealthOverlay: boolean;
  status: ProviderKeyStatus;
  cooldownUntil: number | null;
  consecutiveErrors: number;
  lastErrorCode: string | null;
  lastUsedAt: number | null;
  lastLatencyMs: number | null;
  ewmaLatencyMs: number | null;
  totalRequests: number;
  totalErrors: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Isolate-scoped runtime state shared across requests on a Worker instance.
 * Tracks sliding 60s RPM windows, in-flight concurrency, smooth weighted round-robin cursors,
 * env-key runtime metrics, and derived AES-256-GCM key cache.
 */
export class GeminiKeyPoolRuntime {
  readonly states = new Map<string, RuntimeKeyMetrics>();
  readonly swrrWeights = new Map<string, number>();
  readonly preferredSurfaces = new Map<string, GeminiApiSurface>();
  rrCursor = 0;
  private cachedAesSecret: string | null = null;
  private cachedAesKeyPromise: Promise<CryptoKey> | null = null;
  fallbackStrategy: KeyPoolStrategy = 'smart';

  getOrCreateState(keyId: string, nowMs: number): RuntimeKeyMetrics {
    let state = this.states.get(keyId);
    if (!state) {
      state = {
        inFlight: 0,
        lastHalfOpenProbeAt: 0,
        requestTimestampsMs: [],
        hasHealthOverlay: false,
        status: 'healthy',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: null,
        lastLatencyMs: null,
        ewmaLatencyMs: null,
        totalRequests: 0,
        totalErrors: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.states.set(keyId, state);
    }
    return state;
  }

  getRecentRpm(keyId: string, nowMs: number): number {
    const state = this.states.get(keyId);
    if (!state || state.requestTimestampsMs.length === 0) {
      return 0;
    }
    const cutoff = nowMs - RPM_WINDOW_MS;
    let firstValid = 0;
    while (
      firstValid < state.requestTimestampsMs.length &&
      state.requestTimestampsMs[firstValid]! <= cutoff
    ) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      state.requestTimestampsMs.splice(0, firstValid);
    }
    return state.requestTimestampsMs.length;
  }

  recordDispatch(keyId: string, nowMs: number): void {
    const state = this.getOrCreateState(keyId, nowMs);
    this.getRecentRpm(keyId, nowMs);
    state.inFlight += 1;
    state.requestTimestampsMs.push(nowMs);
  }

  releaseDispatch(keyId: string): void {
    const state = this.states.get(keyId);
    if (state && state.inFlight > 0) {
      state.inFlight -= 1;
    }
  }

  clearKey(keyId: string): void {
    this.states.delete(keyId);
    this.swrrWeights.delete(keyId);
    this.preferredSurfaces.delete(keyId);
  }

  async getVaultKey(masterSecret: string): Promise<CryptoKey> {
    if (this.cachedAesKeyPromise && this.cachedAesSecret === masterSecret) {
      return this.cachedAesKeyPromise;
    }
    this.cachedAesSecret = masterSecret;
    const pending = deriveVaultAesKey(masterSecret).catch((err) => {
      if (this.cachedAesKeyPromise === pending) {
        this.cachedAesKeyPromise = null;
        this.cachedAesSecret = null;
      }
      throw err;
    });
    this.cachedAesKeyPromise = pending;
    return pending;
  }
}

export interface AddProviderKeyInput {
  apiKey: unknown;
  label?: unknown;
  weight?: unknown;
  enabled?: unknown;
}

interface PatchProviderKeyRequest {
  label?: unknown;
  weight?: unknown;
  enabled?: unknown;
  resetHealth?: unknown;
}

interface RotationAttemptOutcome<T> {
  ok: boolean;
  /** Upstream HTTP status code, or null on network/transport error. */
  status: number | null;
  retryAfterHeader?: string | null;
  diagnostic?: GeminiErrorDiagnostic;
  value?: T;
}

type ExecuteWithRotationOutcome<T> =
  | {
      ok: true;
      value: T;
      keyId: string;
      maskedHint: string;
      attempts: number;
      latencyMs: number;
    }
  | {
      ok: false;
      unconfigured: boolean;
      exhausted: boolean;
      lastStatus: number | null;
      lastDiagnostic?: GeminiErrorDiagnostic;
      retryAfterSeconds?: number;
      attempts: number;
      latencyMs: number;
    };

interface KeyProbeResult {
  keyId: string;
  maskedHint: string;
  ok: boolean;
  status: ProviderKeyStatus;
  latencyMs: number;
  checkedAt: number;
  summary: string;
  diagnostic?: GeminiErrorDiagnostic;
}

interface InternalPoolEntry {
  record: AdminProviderKeyRecord;
  keyFingerprint: string;
  encryptedSecret: string | null;
  envRawKey: string | null;
}

interface GeminiKeyPoolConfig {
  store?: ControlPlaneStore;
  env?: Partial<WorkerEnv>;
  runtime?: GeminiKeyPoolRuntime;
  strategyOverride?: KeyPoolStrategy;
  clock?: () => number;
  fetchFn?: typeof fetch;
  allowedUpstreamHosts?: readonly string[];
  scheduleBackground?: (work: Promise<unknown>) => void;
}

function isRetriableServerStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Multi-Gemini Key Pool, AES-256-GCM Vault, Automatic Failover & Smart Load Balancing Engine.
 * Supports both D1/DB-managed encrypted keys (`source: 'db'`) and read-only env keys (`source: 'env'`),
 * with `smart`, `round_robin` (weighted SWRR), and `least_loaded` strategies.
 */
export class GeminiKeyPool {
  private readonly store?: ControlPlaneStore;
  private readonly env?: Partial<WorkerEnv>;
  private readonly runtime: GeminiKeyPoolRuntime;
  private readonly strategyOverride?: KeyPoolStrategy;
  private readonly clock: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly allowedHosts: readonly string[];
  private readonly scheduleBackground: (work: Promise<unknown>) => void;

  constructor(config: GeminiKeyPoolConfig = {}) {
    this.store = config.store;
    this.env = config.env;
    this.runtime = config.runtime ?? new GeminiKeyPoolRuntime();
    this.strategyOverride = config.strategyOverride;
    this.clock = config.clock ?? (() => Date.now());
    this.fetchFn = bindDefaultFetch(config.fetchFn);
    this.allowedHosts = config.allowedUpstreamHosts ?? DEFAULT_ALLOWED_UPSTREAM_HOSTS;
    this.scheduleBackground =
      config.scheduleBackground ??
      ((work) => {
        void work.catch(() => undefined);
      });
  }

  private async resolveStrategy(): Promise<KeyPoolStrategy> {
    if (this.strategyOverride && isValidKeyPoolStrategy(this.strategyOverride)) {
      return this.strategyOverride;
    }
    if (this.store) {
      const cfg = await this.store.getSystemConfig();
      if (isValidKeyPoolStrategy(cfg.keyPoolStrategy)) {
        return cfg.keyPoolStrategy;
      }
    }
    return this.runtime.fallbackStrategy;
  }

  private buildDbEntry(stored: StoredProviderKeyRecord, nowMs: number): InternalPoolEntry {
    const rt = this.runtime.states.get(stored.id);
    const useOverlay = Boolean(rt && rt.hasHealthOverlay && rt.updatedAt >= stored.updatedAt);
    const rawStatus = useOverlay ? rt!.status : stored.status;
    const rawCooldown = useOverlay ? rt!.cooldownUntil : stored.cooldownUntil;
    const effective = resolveEffectiveStatus(stored.enabled, rawStatus, rawCooldown, nowMs);
    const rpmWindowCount = this.runtime.getRecentRpm(stored.id, nowMs);

    const record: AdminProviderKeyRecord = {
      id: stored.id,
      provider: 'gemini',
      label: stored.label,
      maskedHint: stored.maskedHint,
      source: 'db',
      enabled: stored.enabled,
      weight: stored.weight,
      status: effective.status,
      cooldownUntil: effective.cooldownUntil,
      consecutiveErrors: useOverlay ? rt!.consecutiveErrors : stored.consecutiveErrors,
      lastErrorCode: useOverlay ? rt!.lastErrorCode : stored.lastErrorCode,
      lastUsedAt: useOverlay ? (rt!.lastUsedAt ?? stored.lastUsedAt) : stored.lastUsedAt,
      lastLatencyMs: useOverlay
        ? (rt!.lastLatencyMs ?? stored.lastLatencyMs)
        : stored.lastLatencyMs,
      ewmaLatencyMs: useOverlay
        ? (rt!.ewmaLatencyMs ?? stored.ewmaLatencyMs)
        : stored.ewmaLatencyMs,
      totalRequests: useOverlay
        ? Math.max(stored.totalRequests, rt!.totalRequests)
        : stored.totalRequests,
      totalErrors: useOverlay
        ? Math.max(stored.totalErrors, rt!.totalErrors)
        : stored.totalErrors,
      rpmWindowCount,
      createdAt: stored.createdAt,
      updatedAt: useOverlay ? Math.max(stored.updatedAt, rt!.updatedAt) : stored.updatedAt,
    };

    return {
      record,
      keyFingerprint: stored.keyFingerprint,
      encryptedSecret: stored.encryptedSecret,
      envRawKey: null,
    };
  }

  private async loadAllEntries(nowMs: number): Promise<InternalPoolEntry[]> {
    const dbRows = this.store ? await this.store.listProviderKeys('gemini') : [];
    const entries: InternalPoolEntry[] = [];
    const seenFingerprints = new Set<string>();

    for (const row of dbRows) {
      seenFingerprints.add(row.keyFingerprint);
      entries.push(this.buildDbEntry(row, nowMs));
    }

    const envKeys = parseEnvGeminiKeys(this.env);
    for (let i = 0; i < envKeys.length; i += 1) {
      const rawKey = envKeys[i]!;
      const fingerprint = await fingerprintProviderKey(rawKey);
      if (seenFingerprints.has(fingerprint)) {
        continue;
      }
      seenFingerprints.add(fingerprint);
      const id = `env-${fingerprint.slice(0, 8)}`;
      const rt = this.runtime.getOrCreateState(id, nowMs);
      const effective = resolveEffectiveStatus(true, rt.status, rt.cooldownUntil, nowMs);
      const rpmWindowCount = this.runtime.getRecentRpm(id, nowMs);

      entries.push({
        record: {
          id,
          provider: 'gemini',
          label: `Environment Key ${i + 1}`,
          maskedHint: maskProviderKey(rawKey),
          source: 'env',
          enabled: true,
          weight: 1,
          status: effective.status,
          cooldownUntil: effective.cooldownUntil,
          consecutiveErrors: rt.consecutiveErrors,
          lastErrorCode: rt.lastErrorCode,
          lastUsedAt: rt.lastUsedAt,
          lastLatencyMs: rt.lastLatencyMs,
          ewmaLatencyMs: rt.ewmaLatencyMs,
          totalRequests: rt.totalRequests,
          totalErrors: rt.totalErrors,
          rpmWindowCount,
          createdAt: rt.createdAt,
          updatedAt: rt.updatedAt,
        },
        keyFingerprint: fingerprint,
        encryptedSecret: null,
        envRawKey: rawKey,
      });
    }

    return entries;
  }

  private summarize(items: readonly AdminProviderKeyRecord[]): AdminProviderKeyPoolSummary {
    let healthy = 0;
    let cooldown = 0;
    let invalid = 0;
    let disabled = 0;
    let totalRequests = 0;
    let totalErrors = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const item of items) {
      if (item.status === 'healthy') healthy += 1;
      else if (item.status === 'cooldown') cooldown += 1;
      else if (item.status === 'invalid') invalid += 1;
      else disabled += 1;

      totalRequests += item.totalRequests;
      totalErrors += item.totalErrors;
      if (item.ewmaLatencyMs !== null && Number.isFinite(item.ewmaLatencyMs)) {
        latencySum += item.ewmaLatencyMs;
        latencyCount += 1;
      }
    }

    return {
      total: items.length,
      active: healthy + cooldown,
      healthy,
      cooldown,
      invalid,
      disabled,
      totalRequests,
      totalErrors,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
    };
  }

  async getPoolSnapshot(): Promise<AdminProviderKeyPoolResponse> {
    const nowMs = this.clock();
    const [strategy, entries] = await Promise.all([
      this.resolveStrategy(),
      this.loadAllEntries(nowMs),
    ]);
    const items = entries.map((e) => e.record);
    return {
      strategy,
      summary: this.summarize(items),
      items,
    };
  }

  async setStrategy(strategy: unknown): Promise<{ before: KeyPoolStrategy; after: KeyPoolStrategy }> {
    if (!isValidKeyPoolStrategy(strategy)) {
      throw new CloudApiError(400, 'CONFIG_INVALID');
    }
    const before = await this.resolveStrategy();
    if (this.store) {
      await this.store.setKeyPoolStrategy(strategy);
    }
    this.runtime.fallbackStrategy = strategy;
    return { before, after: strategy };
  }

  async addKeys(
    inputs: readonly AddProviderKeyInput[],
  ): Promise<{ created: AdminProviderKeyRecord[]; skippedDuplicates: number }> {
    if (!this.store) {
      throw new CloudApiError(503, 'SERVICE_UNAVAILABLE');
    }
    if (inputs.length === 0) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (inputs.length > MAX_BULK_IMPORT_KEYS) {
      throw new CloudApiError(400, 'KEY_POOL_LIMIT_EXCEEDED');
    }

    const masterSecret = resolveKeyEncryptionSecret(this.env);
    if (!masterSecret) {
      throw new CloudApiError(503, 'KEY_VAULT_UNAVAILABLE');
    }

    const normalized: Array<{
      rawKey: string;
      label: string;
      weight: number;
      enabled: boolean;
    }> = [];
    for (const item of inputs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const rawKey = validateGeminiApiKeyInput(item.apiKey);
      const label = validateKeyLabel(item.label, '');
      const lowerLabel = label.toLowerCase();
      const lowerRawKey = rawKey.toLowerCase();
      if (
        label.length > 0 &&
        (lowerLabel.includes(lowerRawKey) ||
          (label.length >= 16 && lowerRawKey.includes(lowerLabel)))
      ) {
        throw new CloudApiError(
          400,
          'INVALID_REQUEST',
          'Key labels cannot contain access keys or secret values.',
        );
      }
      const weight = validateKeyWeight(item.weight, 1);
      if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
        throw new CloudApiError(400, 'INVALID_REQUEST');
      }
      const enabled = item.enabled ?? true;
      normalized.push({ rawKey, label, weight, enabled });
    }

    const nowMs = this.clock();
    const existingEntries = await this.loadAllEntries(nowMs);
    const existingDbCount = existingEntries.filter((e) => e.record.source === 'db').length;
    const knownFingerprints = new Set<string>(existingEntries.map((e) => e.keyFingerprint));

    const prepared: Array<{
      item: (typeof normalized)[number];
      fingerprint: string;
    }> = [];
    let skippedDuplicates = 0;

    for (const item of normalized) {
      const fingerprint = await fingerprintProviderKey(item.rawKey);
      if (knownFingerprints.has(fingerprint)) {
        skippedDuplicates += 1;
        continue;
      }
      knownFingerprints.add(fingerprint);
      prepared.push({ item, fingerprint });
    }

    if (existingDbCount + prepared.length > MAX_TOTAL_POOL_KEYS) {
      throw new CloudApiError(
        400,
        'KEY_POOL_LIMIT_EXCEEDED',
        `Access key pool cannot exceed ${MAX_TOTAL_POOL_KEYS} stored keys.`,
      );
    }

    const aesKey = await this.runtime.getVaultKey(masterSecret);
    const created: AdminProviderKeyRecord[] = [];

    for (let idx = 0; idx < prepared.length; idx += 1) {
      const { item, fingerprint } = prepared[idx]!;

      const maskedHint = maskProviderKey(item.rawKey);
      const encryptedSecret = await encryptProviderKeySecret(item.rawKey, masterSecret, aesKey);
      const id = `gkey_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const label = item.label || `Key ${maskedHint}`;
      const itemCreatedAt = nowMs + idx;

      try {
        const stored = await this.store.createProviderKey({
          id,
          provider: 'gemini',
          label,
          maskedHint,
          keyFingerprint: fingerprint,
          encryptedSecret,
          enabled: item.enabled,
          weight: item.weight,
          status: item.enabled ? 'healthy' : 'disabled',
          createdAt: itemCreatedAt,
          updatedAt: nowMs,
        });
        created.push(this.buildDbEntry(stored, nowMs).record);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          skippedDuplicates += 1;
          continue;
        }
        throw err;
      }
    }

    return { created, skippedDuplicates };
  }

  async updateKey(
    keyId: string,
    patch: PatchProviderKeyRequest,
  ): Promise<{ before: AdminProviderKeyRecord; after: AdminProviderKeyRecord }> {
    const hasLabel = patch.label !== undefined;
    const hasWeight = patch.weight !== undefined;
    const hasEnabled = patch.enabled !== undefined;
    const hasReset = patch.resetHealth !== undefined;

    if (!hasLabel && !hasWeight && !hasEnabled && !hasReset) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (hasEnabled && typeof patch.enabled !== 'boolean') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (hasReset && typeof patch.resetHealth !== 'boolean') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const validatedLabel = hasLabel ? validateKeyLabel(patch.label) : undefined;
    const validatedWeight = hasWeight ? validateKeyWeight(patch.weight) : undefined;
    const resetHealth = patch.resetHealth === true;

    const nowMs = this.clock();
    const entries = await this.loadAllEntries(nowMs);
    const target = entries.find((e) => e.record.id === keyId);
    if (!target) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }

    const before = { ...target.record };

    if (
      validatedLabel !== undefined &&
      validatedLabel.length >= 8 &&
      (await fingerprintProviderKey(validatedLabel)) === target.keyFingerprint
    ) {
      throw new CloudApiError(
        400,
        'INVALID_REQUEST',
        'Key labels cannot contain access keys or secret values.',
      );
    }

    if (target.record.source === 'env') {
      if (hasLabel || hasWeight || hasEnabled) {
        throw new CloudApiError(400, 'KEY_READ_ONLY');
      }
      if (resetHealth) {
        const rt = this.runtime.getOrCreateState(keyId, nowMs);
        rt.hasHealthOverlay = true;
        rt.status = 'healthy';
        rt.cooldownUntil = null;
        rt.consecutiveErrors = 0;
        rt.lastErrorCode = null;
        rt.updatedAt = nowMs;
      }
      const refreshed = (await this.loadAllEntries(nowMs)).find((e) => e.record.id === keyId)!;
      return { before, after: refreshed.record };
    }

    if (!this.store) {
      throw new CloudApiError(503, 'SERVICE_UNAVAILABLE');
    }

    const nextEnabled = hasEnabled ? (patch.enabled as boolean) : before.enabled;
    let nextStatus: ProviderKeyStatus = before.status;
    let nextCooldown: number | null = before.cooldownUntil;
    let nextConsecutiveErrors = before.consecutiveErrors;
    let nextLastError = before.lastErrorCode;

    if (resetHealth) {
      nextConsecutiveErrors = 0;
      nextCooldown = null;
      nextLastError = null;
      nextStatus = nextEnabled ? 'healthy' : 'disabled';
    } else if (hasEnabled) {
      if (!nextEnabled) {
        nextStatus = 'disabled';
        nextCooldown = null;
      } else if (!before.enabled) {
        nextStatus = 'healthy';
        nextCooldown = null;
        nextConsecutiveErrors = 0;
        nextLastError = null;
      }
    }

    const updated = await this.store.updateProviderKey(keyId, {
      ...(validatedLabel !== undefined ? { label: validatedLabel } : {}),
      ...(validatedWeight !== undefined ? { weight: validatedWeight } : {}),
      ...(hasEnabled ? { enabled: nextEnabled } : {}),
      status: nextStatus,
      cooldownUntil: nextCooldown,
      consecutiveErrors: nextConsecutiveErrors,
      lastErrorCode: nextLastError,
      updatedAt: nowMs,
    });

    // Synchronize runtime overlay immediately so concurrent requests respect the admin update.
    const rt = this.runtime.getOrCreateState(keyId, nowMs);
    rt.hasHealthOverlay = true;
    rt.status = updated.status;
    rt.cooldownUntil = updated.cooldownUntil;
    rt.consecutiveErrors = updated.consecutiveErrors;
    rt.lastErrorCode = updated.lastErrorCode;
    rt.totalRequests = Math.max(rt.totalRequests, updated.totalRequests);
    rt.totalErrors = Math.max(rt.totalErrors, updated.totalErrors);
    rt.updatedAt = updated.updatedAt;

    return {
      before,
      after: this.buildDbEntry(updated, nowMs).record,
    };
  }

  async deleteKey(keyId: string): Promise<{ before: AdminProviderKeyRecord }> {
    const nowMs = this.clock();
    const entries = await this.loadAllEntries(nowMs);
    const target = entries.find((e) => e.record.id === keyId);
    if (!target) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }
    if (target.record.source === 'env') {
      throw new CloudApiError(400, 'KEY_READ_ONLY');
    }
    if (!this.store) {
      throw new CloudApiError(503, 'SERVICE_UNAVAILABLE');
    }
    const deleted = await this.store.deleteProviderKey(keyId);
    if (!deleted) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }
    this.runtime.clearKey(keyId);
    return { before: target.record };
  }

  private async resolveRawKeyForEntry(entry: InternalPoolEntry): Promise<string | null> {
    if (entry.record.source === 'env') {
      return entry.envRawKey;
    }
    if (!entry.encryptedSecret) {
      return null;
    }
    const masterSecret = resolveKeyEncryptionSecret(this.env);
    if (!masterSecret) {
      return null;
    }
    try {
      const aesKey = await this.runtime.getVaultKey(masterSecret);
      return await decryptProviderKeySecret(entry.encryptedSecret, masterSecret, aesKey);
    } catch {
      return null;
    }
  }

  private selectBestCandidate(
    entries: readonly InternalPoolEntry[],
    strategy: KeyPoolStrategy,
    excludedIds: ReadonlySet<string>,
    nowMs: number,
  ): InternalPoolEntry | null {
    const eligible = entries.filter((e) => {
      if (excludedIds.has(e.record.id)) return false;
      if (!e.record.enabled) return false;
      if (e.record.status === 'invalid') return false;
      if (e.record.cooldownUntil !== null && e.record.cooldownUntil > nowMs) return false;
      return true;
    });

    if (eligible.length === 0) {
      return null;
    }
    if (eligible.length === 1) {
      this.runtime.rrCursor = (this.runtime.rrCursor + 1) >>> 0;
      return eligible[0]!;
    }

    if (strategy === 'round_robin') {
      // Smooth Weighted Round-Robin (SWRR) across eligible keys.
      let totalWeight = 0;
      let best: InternalPoolEntry | null = null;
      let bestWeight = Number.NEGATIVE_INFINITY;

      for (const entry of eligible) {
        const w = Math.max(1, entry.record.weight);
        totalWeight += w;
        const nextCw = (this.runtime.swrrWeights.get(entry.record.id) ?? 0) + w;
        this.runtime.swrrWeights.set(entry.record.id, nextCw);
        if (nextCw > bestWeight) {
          bestWeight = nextCw;
          best = entry;
        }
      }

      if (best) {
        this.runtime.swrrWeights.set(
          best.record.id,
          (this.runtime.swrrWeights.get(best.record.id) ?? 0) - totalWeight,
        );
      }
      this.runtime.rrCursor = (this.runtime.rrCursor + 1) >>> 0;
      return best;
    }

    const startOffset = this.runtime.rrCursor % eligible.length;

    if (strategy === 'least_loaded') {
      let best: InternalPoolEntry = eligible[startOffset]!;
      let bestLoad = Number.POSITIVE_INFINITY;

      for (let i = 0; i < eligible.length; i += 1) {
        const candidate = eligible[(startOffset + i) % eligible.length]!;
        const rt = this.runtime.states.get(candidate.record.id);
        const inFlight = rt?.inFlight ?? 0;
        const recentRpm = this.runtime.getRecentRpm(candidate.record.id, nowMs);
        const weight = Math.max(1, candidate.record.weight);
        const load = (inFlight + recentRpm) / weight;
        if (load < bestLoad - 1e-9) {
          bestLoad = load;
          best = candidate;
        }
      }

      this.runtime.rrCursor = (this.runtime.rrCursor + 1) >>> 0;
      return best;
    }

    // Strategy: 'smart' — health penalty + weighted load (inFlight + recentRpm)/weight + normalized EWMA latency + RR tie-break.
    let measuredSum = 0;
    let measuredCount = 0;
    for (const candidate of eligible) {
      if (candidate.record.ewmaLatencyMs !== null) {
        measuredSum += candidate.record.ewmaLatencyMs;
        measuredCount += 1;
      }
    }
    const baselineLatencyMs = measuredCount > 0 ? measuredSum / measuredCount : 500;

    let best: InternalPoolEntry = eligible[startOffset]!;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 0; i < eligible.length; i += 1) {
      const candidate = eligible[(startOffset + i) % eligible.length]!;
      const rt = this.runtime.states.get(candidate.record.id);
      const inFlight = rt?.inFlight ?? 0;
      const recentRpm = this.runtime.getRecentRpm(candidate.record.id, nowMs);
      const weight = Math.max(1, candidate.record.weight);

      const healthPenalty =
        candidate.record.consecutiveErrors > 0
          ? Math.min(candidate.record.consecutiveErrors, 5) * 10
          : candidate.record.totalRequests > 0
            ? Math.min(5, (candidate.record.totalErrors / candidate.record.totalRequests) * 5)
            : 0;

      const weightedLoad = (inFlight + recentRpm) / weight;
      const effectiveLatencyMs = candidate.record.ewmaLatencyMs ?? baselineLatencyMs;
      const normalizedLatency = Math.min(10, Math.max(0, effectiveLatencyMs) / 1000);

      const score = healthPenalty + weightedLoad + normalizedLatency;
      if (score < bestScore - 1e-9) {
        bestScore = score;
        best = candidate;
      }
    }

    this.runtime.rrCursor = (this.runtime.rrCursor + 1) >>> 0;
    return best;
  }

  private applySuccessStats(
    entry: InternalPoolEntry,
    latencyMs: number,
    nowMs: number,
    awaitPersist: boolean,
  ): Promise<void> | void {
    const rt = this.runtime.getOrCreateState(entry.record.id, nowMs);
    const prevEwma = entry.record.ewmaLatencyMs;
    const nextEwma = computeNextEwma(prevEwma, latencyMs);
    const nextTotalRequests = Math.max(entry.record.totalRequests, rt.totalRequests) + 1;
    const nextStatus: ProviderKeyStatus = entry.record.enabled ? 'healthy' : 'disabled';

    rt.hasHealthOverlay = true;
    rt.lastHalfOpenProbeAt = 0;
    rt.status = nextStatus;
    rt.cooldownUntil = null;
    rt.consecutiveErrors = 0;
    rt.lastErrorCode = null;
    rt.lastUsedAt = nowMs;
    rt.lastLatencyMs = Math.max(0, Math.round(latencyMs));
    rt.ewmaLatencyMs = nextEwma;
    rt.totalRequests = nextTotalRequests;
    rt.totalErrors = Math.max(entry.record.totalErrors, rt.totalErrors);
    rt.updatedAt = Math.max(nowMs, entry.record.updatedAt);

    if (entry.record.source === 'db' && this.store) {
      const payload: UpdateProviderKeyStatsInput = {
        status: nextStatus,
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: nowMs,
        lastLatencyMs: Math.max(0, Math.round(latencyMs)),
        ewmaLatencyMs: nextEwma,
        requestsDelta: 1,
        errorsDelta: 0,
        updatedAt: nowMs,
      };
      const promise = this.store.updateProviderKeyStats(entry.record.id, payload);
      if (awaitPersist) {
        return promise;
      }
      this.scheduleBackground(promise);
    }
  }

  private applyFailureStats(
    entry: InternalPoolEntry,
    params: {
      status: number | null;
      retryAfterHeader?: string | null;
      nowMs: number;
      awaitPersist: boolean;
    },
  ): { nextStatus: ProviderKeyStatus; cooldownUntil: number | null; retriable: boolean; persist?: Promise<void> } {
    const { status, retryAfterHeader, nowMs, awaitPersist } = params;
    const rt = this.runtime.getOrCreateState(entry.record.id, nowMs);
    const prevErrors = entry.record.consecutiveErrors;
    const prevTotalErrors = Math.max(entry.record.totalErrors, rt.totalErrors);
    const prevTotalRequests = Math.max(entry.record.totalRequests, rt.totalRequests);

    // Deterministic non-auth client/model errors (e.g. bad prompt 400, 404) do not penalize key health,
    // do not trigger rotation, and NEVER overwrite an already-invalid or cooling-down key back to healthy.
    if (status !== null && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429) {
      const keptStatus: ProviderKeyStatus = entry.record.status;
      const keptCooldown = entry.record.cooldownUntil;
      rt.lastUsedAt = nowMs;
      rt.totalRequests = prevTotalRequests;
      rt.totalErrors = prevTotalErrors;
      if (rt.hasHealthOverlay) {
        rt.status = keptStatus;
        rt.cooldownUntil = keptCooldown;
        rt.consecutiveErrors = entry.record.consecutiveErrors;
        rt.lastErrorCode = entry.record.lastErrorCode;
        rt.updatedAt = Math.max(rt.updatedAt, entry.record.updatedAt);
      }
      return { nextStatus: keptStatus, cooldownUntil: keptCooldown, retriable: false };
    }

    const nextConsecutiveErrors = prevErrors + 1;
    const errorCode = status === null ? 'NETWORK_ERROR' : `HTTP_${status}`;
    let nextStatus: ProviderKeyStatus;
    let cooldownUntil: number | null = null;

    if (status === 401 || status === 403) {
      nextStatus = 'invalid';
      cooldownUntil = null;
    } else if (status === 429) {
      nextStatus = 'cooldown';
      cooldownUntil = nowMs + computeRateLimitCooldownMs(nextConsecutiveErrors, retryAfterHeader, nowMs);
    } else {
      // 500/502/503/504 or network failure
      nextStatus = 'cooldown';
      cooldownUntil = nowMs + computeTransientCooldownMs(nextConsecutiveErrors);
    }

    const effectiveStatus: ProviderKeyStatus =
      !entry.record.enabled && nextStatus !== 'invalid' ? 'disabled' : nextStatus;
    const effectiveCooldown = effectiveStatus === 'cooldown' ? cooldownUntil : null;

    rt.hasHealthOverlay = true;
    rt.status = effectiveStatus;
    rt.cooldownUntil = effectiveCooldown;
    rt.consecutiveErrors = nextConsecutiveErrors;
    rt.lastErrorCode = errorCode;
    rt.lastUsedAt = nowMs;
    rt.totalRequests = prevTotalRequests;
    rt.totalErrors = prevTotalErrors + 1;
    rt.updatedAt = Math.max(nowMs, entry.record.updatedAt);

    let persist: Promise<void> | undefined;
    if (entry.record.source === 'db' && this.store) {
      const payload: UpdateProviderKeyStatsInput = {
        status: effectiveStatus,
        cooldownUntil: effectiveCooldown,
        consecutiveErrors: nextConsecutiveErrors,
        lastErrorCode: errorCode,
        lastUsedAt: nowMs,
        requestsDelta: 0,
        errorsDelta: 1,
        updatedAt: nowMs,
      };
      const promise = this.store.updateProviderKeyStats(entry.record.id, payload);
      if (awaitPersist) {
        persist = promise;
      } else {
        this.scheduleBackground(promise);
      }
    }

    const retriable =
      status === null ||
      status === 429 ||
      status === 401 ||
      status === 403 ||
      isRetriableServerStatus(status);

    return {
      nextStatus: effectiveStatus,
      cooldownUntil: effectiveCooldown,
      retriable,
      persist,
    };
  }

  /**
   * Executes a Gemini upstream call with automatic key selection, health tracking,
   * exponential cooldown, quarantine on 401/403, and failover up to `min(3, eligibleCount)` attempts.
   */
  async executeWithRotation<T>(
    executor: (
      apiKey: string,
      meta: {
        keyId: string;
        maskedHint: string;
        preferredSurface?: GeminiApiSurface;
        setPreferredSurface: (surface: GeminiApiSurface) => void;
      },
    ) => Promise<RotationAttemptOutcome<T>>,
    options: { throwOnFailure?: boolean } = {},
  ): Promise<ExecuteWithRotationOutcome<T>> {
    const throwOnFailure = options.throwOnFailure ?? true;
    const startedAt = this.clock();
    const [strategy, entries] = await Promise.all([
      this.resolveStrategy(),
      this.loadAllEntries(startedAt),
    ]);

    if (entries.length === 0) {
      if (throwOnFailure) {
        throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
      }
      return {
        ok: false,
        unconfigured: true,
        exhausted: false,
        lastStatus: 0,
        attempts: 0,
        latencyMs: 0,
      };
    }

    const eligibleCount = entries.filter(
      (e) =>
        e.record.enabled &&
        e.record.status !== 'invalid' &&
        (e.record.cooldownUntil === null || e.record.cooldownUntil <= startedAt),
    ).length;

    let halfOpenTransientFallback: InternalPoolEntry | null = null;

    if (eligibleCount === 0) {
      let soonestCooldown: number | null = null;
      let soonestTransientEntry: InternalPoolEntry | null = null;
      let hasRateLimitCooldown = false;

      for (const e of entries) {
        if (e.record.enabled && e.record.status === 'cooldown' && e.record.cooldownUntil !== null && e.record.cooldownUntil > startedAt) {
          if (soonestCooldown === null || e.record.cooldownUntil < soonestCooldown) {
            soonestCooldown = e.record.cooldownUntil;
          }
          if (e.record.lastErrorCode === 'HTTP_429') {
            hasRateLimitCooldown = true;
          } else if (
            soonestTransientEntry === null ||
            e.record.cooldownUntil < (soonestTransientEntry.record.cooldownUntil ?? Number.POSITIVE_INFINITY)
          ) {
            soonestTransientEntry = e;
          }
        }
      }

      // If zero healthy keys exist and cooldown was only due to transient 5xx/network errors (never 429 or 401/403),
      // allow at most 1 single-flight half-open recovery probe on the soonest-expiring key (rate-limited by
      // HALF_OPEN_PROBE_MIN_INTERVAL_MS) so concurrent requests cannot stampede an unhealthy upstream.
      if (!hasRateLimitCooldown && soonestTransientEntry !== null) {
        const probeRt = this.runtime.states.get(soonestTransientEntry.record.id);
        const probeInFlight = probeRt?.inFlight ?? 0;
        const probeRecentlyAttempted =
          probeRt !== undefined &&
          probeRt.lastHalfOpenProbeAt > 0 &&
          startedAt - probeRt.lastHalfOpenProbeAt < HALF_OPEN_PROBE_MIN_INTERVAL_MS;
        if (probeInFlight === 0 && !probeRecentlyAttempted) {
          const claimedRt = this.runtime.getOrCreateState(soonestTransientEntry.record.id, startedAt);
          claimedRt.lastHalfOpenProbeAt = startedAt;
          halfOpenTransientFallback = soonestTransientEntry;
        }
      }

      if (!halfOpenTransientFallback) {
        const retryAfterSeconds =
          soonestCooldown !== null ? Math.max(1, Math.ceil((soonestCooldown - startedAt) / 1000)) : undefined;
        if (throwOnFailure) {
          if (retryAfterSeconds !== undefined) {
            throw new CloudApiError(503, 'KEY_POOL_EXHAUSTED', undefined, retryAfterSeconds);
          }
          throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
        }
        return {
          ok: false,
          unconfigured: false,
          exhausted: true,
          lastStatus: retryAfterSeconds !== undefined && hasRateLimitCooldown ? 429 : 503,
          retryAfterSeconds,
          attempts: 0,
          latencyMs: Math.max(0, this.clock() - startedAt),
        };
      }
    }

    const maxAttempts = halfOpenTransientFallback
      ? 1
      : Math.min(MAX_ROTATION_ATTEMPTS, eligibleCount);
    const attemptedIds = new Set<string>();
    let attempts = 0;
    let lastStatus: number | null = null;
    let lastDiagnostic: GeminiErrorDiagnostic | undefined;
    let allRateLimited = true;
    let minCooldownUntil: number | null = null;

    while (attempts < maxAttempts) {
      const attemptNow = this.clock();
      const candidate =
        halfOpenTransientFallback ??
        this.selectBestCandidate(entries, strategy, attemptedIds, attemptNow);
      if (!candidate || attemptedIds.has(candidate.record.id)) {
        break;
      }
      attemptedIds.add(candidate.record.id);

      const rawKey = await this.resolveRawKeyForEntry(candidate);
      if (!rawKey) {
        // Cannot decrypt DB key (e.g. rotated vault secret); skip safely to next candidate.
        allRateLimited = false;
        continue;
      }

      attempts += 1;
      const attemptStarted = this.clock();
      this.runtime.recordDispatch(candidate.record.id, attemptStarted);

      let outcome: RotationAttemptOutcome<T>;
      try {
        outcome = await executor(rawKey, {
          keyId: candidate.record.id,
          maskedHint: candidate.record.maskedHint,
          preferredSurface: this.runtime.preferredSurfaces.get(candidate.record.id),
          setPreferredSurface: (surface) => {
            this.runtime.preferredSurfaces.set(candidate.record.id, surface);
          },
        });
      } catch (err) {
        if (err instanceof CloudApiError) {
          throw err;
        }
        outcome = { ok: false, status: null };
      } finally {
        this.runtime.releaseDispatch(candidate.record.id);
      }

      const completedAt = this.clock();
      const attemptLatencyMs = Math.max(0, completedAt - attemptStarted);

      if (outcome.ok) {
        await this.applySuccessStats(candidate, attemptLatencyMs, completedAt, false);
        return {
          ok: true,
          value: outcome.value as T,
          keyId: candidate.record.id,
          maskedHint: candidate.record.maskedHint,
          attempts,
          latencyMs: Math.max(0, completedAt - startedAt),
        };
      }

      lastStatus = outcome.status;
      if (outcome.diagnostic) {
        lastDiagnostic = outcome.diagnostic;
      }
      if (outcome.status !== 429) {
        allRateLimited = false;
      }

      const failure = this.applyFailureStats(candidate, {
        status: outcome.status,
        retryAfterHeader: outcome.retryAfterHeader,
        nowMs: completedAt,
        awaitPersist: false,
      });

      if (failure.cooldownUntil !== null) {
        if (minCooldownUntil === null || failure.cooldownUntil < minCooldownUntil) {
          minCooldownUntil = failure.cooldownUntil;
        }
      }

      if (!failure.retriable) {
        break;
      }
    }

    const finishedAt = this.clock();
    const retryAfterSeconds =
      minCooldownUntil !== null && minCooldownUntil > finishedAt
        ? Math.max(1, Math.ceil((minCooldownUntil - finishedAt) / 1000))
        : undefined;

    if (throwOnFailure) {
      if (attempts > 0 && allRateLimited && retryAfterSeconds !== undefined) {
        throw new CloudApiError(503, 'KEY_POOL_EXHAUSTED', undefined, retryAfterSeconds);
      }
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    }

    return {
      ok: false,
      unconfigured: false,
      exhausted: attempts > 0 && allRateLimited,
      lastStatus,
      ...(lastDiagnostic ? { lastDiagnostic } : {}),
      retryAfterSeconds,
      attempts,
      latencyMs: Math.max(0, finishedAt - startedAt),
    };
  }

  async resolveVertexProbeModel(): Promise<string> {
    if (this.store) {
      try {
        const models = await this.store.listModels({ includeUsageStats: false });
        const geminiModels = models.filter((m) => m.provider === 'gemini' && m.enabled);
        const preferred =
          geminiModels.find((m) => m.isDefaultFast) ??
          geminiModels.find((m) => m.isDefaultDeep) ??
          geminiModels[0];
        if (preferred && isValidModelId(preferred.id)) {
          return preferred.id;
        }
      } catch {
        // Fall through to env/default probe model if catalog lookup fails.
      }
    }
    const envModel = this.env?.DEFAULT_FAST_MODEL?.trim() || this.env?.DEFAULT_GEMINI_MODEL?.trim() || '';
    if (envModel && isValidModelId(envModel)) {
      return envModel;
    }
    return DEFAULT_VERTEX_PROBE_MODEL;
  }

  /**
   * Executes a live SSRF-hardened health probe for one specific key (`source: 'db' | 'env'`),
   * persists updated health & latency stats, and never leaks the raw key.
   */
  async probeKeyById(keyId: string): Promise<KeyProbeResult> {
    const startedAt = this.clock();
    const entries = await this.loadAllEntries(startedAt);
    const target = entries.find((e) => e.record.id === keyId);
    if (!target) {
      throw new CloudApiError(404, 'KEY_NOT_FOUND');
    }

    const rawKey = await this.resolveRawKeyForEntry(target);
    if (!rawKey) {
      throw new CloudApiError(503, 'KEY_VAULT_UNAVAILABLE');
    }

    const configuredSet = new Set(this.allowedHosts.map((h) => h.trim().toLowerCase()));
    const candidateSurfaces = resolveGeminiCandidateSurfaces(
      rawKey,
      this.allowedHosts,
      this.runtime.preferredSurfaces.get(target.record.id),
    );
    if (candidateSurfaces.length === 0) {
      throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
    }

    let probeModel: string | null = null;
    if (candidateSurfaces.includes('vertex_express')) {
      probeModel = await this.resolveVertexProbeModel();
    }

    let statusCode: number | null = null;
    let retryAfterHeader: string | null = null;
    let lastDiagnostic: GeminiErrorDiagnostic | undefined;
    let ok = false;

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => {
      controller.abort();
    }, KEY_PROBE_TIMEOUT_MS);

    try {
      for (let i = 0; i < candidateSurfaces.length; i += 1) {
        const surface = candidateSurfaces[i]!;
        const surfaceHost = getGeminiSurfaceHost(surface);
        const validatedUrl = validateUpstreamUrl(
          surface === 'vertex_express'
            ? buildGeminiGenerateContentUrl(probeModel!, 'vertex_express', false)
            : GEMINI_PROBE_URL,
          [surfaceHost].filter((h) => configuredSet.has(h)),
        );

        const requestInit: RequestInit =
          surface === 'vertex_express'
            ? {
                method: 'POST',
                redirect: 'error',
                signal: controller.signal,
                headers: {
                  'Content-Type': 'application/json',
                  'x-goog-api-key': rawKey,
                },
                body: JSON.stringify({
                  contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
                  generationConfig: { maxOutputTokens: 16 },
                }),
              }
            : {
                method: 'GET',
                redirect: 'error',
                signal: controller.signal,
                headers: {
                  'x-goog-api-key': rawKey,
                },
              };

        const res = await this.fetchFn(validatedUrl.toString(), requestInit);
        if (res.ok) {
          ok = true;
          statusCode = res.status;
          retryAfterHeader = res.headers.get('retry-after');
          this.runtime.preferredSurfaces.set(target.record.id, surface);
          await res.body?.cancel().catch(() => undefined);
          break;
        }
        const classified = await classifyGeminiHttpError(res, surface);
        statusCode = classified.status;
        retryAfterHeader = classified.retryAfterHeader;
        lastDiagnostic = classified.diagnostic;
        ok = false;

        if (
          shouldRetryGeminiAlternateSurface(statusCode, lastDiagnostic) &&
          i + 1 < candidateSurfaces.length
        ) {
          continue;
        }
        break;
      }
    } catch (err) {
      if (err instanceof CloudApiError) {
        throw err;
      }
      statusCode = null;
      ok = false;
    } finally {
      clearTimeout(timeoutHandle);
    }

    const checkedAt = this.clock();
    const latencyMs = Math.max(0, checkedAt - startedAt);

    if (ok) {
      await this.applySuccessStats(target, latencyMs, checkedAt, true);
      const updatedStatus: ProviderKeyStatus = target.record.enabled ? 'healthy' : 'disabled';
      return {
        keyId: target.record.id,
        maskedHint: target.record.maskedHint,
        ok: true,
        status: updatedStatus,
        latencyMs,
        checkedAt,
        summary: 'Access key is active and responded normally.',
      };
    }

    const failure = this.applyFailureStats(target, {
      status: statusCode,
      retryAfterHeader,
      nowMs: checkedAt,
      awaitPersist: true,
    });
    if (failure.persist) {
      await failure.persist;
    }

    let summary: string;
    if (statusCode === 401 || statusCode === 403) {
      summary = 'Access key was rejected by Google Gemini and marked invalid.';
    } else if (statusCode === 429) {
      summary = 'Access key hit a rate limit and entered cooldown.';
    } else if (statusCode === null || isRetriableServerStatus(statusCode)) {
      summary = 'Google Gemini is temporarily unreachable for this access key.';
    } else {
      summary = 'Google Gemini returned an unexpected error for this access key.';
    }

    return {
      keyId: target.record.id,
      maskedHint: target.record.maskedHint,
      ok: false,
      status: failure.nextStatus,
      latencyMs,
      checkedAt,
      summary,
      ...(lastDiagnostic ? { diagnostic: lastDiagnostic } : {}),
    };
  }
}
