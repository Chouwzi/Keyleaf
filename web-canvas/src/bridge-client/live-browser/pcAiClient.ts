import type { AppSettings, TestConnectionResultPayload } from '../types';
import {
  decodeBase64ToBytes,
  hasValidCaptureImageMagic,
  normalizeBox2d,
  sanitizeCaptureInlineText,
  SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS,
  SCREEN_CAPTURE_MAX_TITLE_CHARS,
  VALID_SCREEN_CAPTURE_ARTIFACT_TYPES,
  VALID_SCREEN_CAPTURE_REVISION_STATES,
  VALID_VISUAL_GROUNDING_ENTITY_ACTIONS,
  type ScreenCaptureArtifactType,
  type ScreenCaptureBox2d,
  type ScreenCaptureRevisionState,
  type ScreenCaptureVlmArtifactType,
  type VisualGroundingActiveEntityInput,
  type VisualGroundingCueInput,
  type VisualGroundingEntityAction,
  type VisualGroundingFrameInput,
  type VisualGroundingMode,
  type VisualGroundingRequestBase,
  type VisualGroundingResultBase,
} from '../../shared/screenCapturePayload';
import { isBlockedMetadataHost, isLoopbackHost } from '../pwa/cloudSyncClient';
import { extractStreamingVerbatimHeard } from './pcAiPipeline';
import { hasAudibleSpeechInWav } from './pcAudioDsp';
import { cleanTutorAnswer, type TutorChatMessage } from './pcTutorChat';
import { resolveThinkingEffort, withThinkingEffort } from './pcThinkingOptions';

export type PcAiErrorKind =
  | 'config'
  | 'auth'
  | 'not_found'
  | 'bad_request'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'server_overloaded'
  | 'timeout'
  | 'empty_response'
  | 'network';

export interface PcAiErrorOptions {
  status?: number | null;
  retryable?: boolean;
  retryAfterMs?: number | null;
  cause?: unknown;
}

export class PcAiError extends Error {
  readonly kind: PcAiErrorKind;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(kind: PcAiErrorKind, message: string, options: PcAiErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PcAiError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.retryable =
      options.retryable ??
      (kind === 'rate_limited' ||
        kind === 'server_overloaded' ||
        kind === 'timeout' ||
        kind === 'empty_response' ||
        kind === 'network');
    this.retryAfterMs =
      typeof options.retryAfterMs === 'number' &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs > 0
        ? Math.ceil(options.retryAfterMs)
        : null;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isPcAiError(err: unknown): err is PcAiError {
  return err instanceof PcAiError;
}

export interface PcAiTimeouts {
  health: { headerMs: number; totalMs: number };
  live: { headerMs: number; idleMs: number; totalMs: number };
  consolidate: { headerMs: number; idleMs: number; totalMs: number };
  ask: { headerMs: number; idleMs: number; totalMs: number };
}

export interface PcAiVisionTimeouts {
  triageMs: number;
  groundMs: number;
  zoomMs: number;
}

export type PcAiTimeoutsOverrides = {
  health?: Partial<PcAiTimeouts['health']>;
  live?: Partial<PcAiTimeouts['live']>;
  consolidate?: Partial<PcAiTimeouts['consolidate']>;
  ask?: Partial<PcAiTimeouts['ask']>;
};

export const DEFAULT_PC_AI_TIMEOUTS: PcAiTimeouts = {
  health: { headerMs: 15_000, totalMs: 20_000 },
  live: { headerMs: 25_000, idleMs: 20_000, totalMs: 45_000 },
  consolidate: { headerMs: 45_000, idleMs: 30_000, totalMs: 120_000 },
  ask: { headerMs: 30_000, idleMs: 25_000, totalMs: 90_000 },
};

export const DEFAULT_PC_VISION_TIMEOUTS: PcAiVisionTimeouts = {
  triageMs: 10_000,
  groundMs: 18_000,
  zoomMs: 15_000,
};

export type {
  VisualGroundingActiveEntityInput,
  VisualGroundingCueInput,
  VisualGroundingEntityAction,
  VisualGroundingFrameInput,
  VisualGroundingMode,
};

export interface VisualGroundingRequestInput extends VisualGroundingRequestBase {
  isZoomRefine?: boolean;
  modelOverride?: string;
}

export interface VisualGroundingResponse extends VisualGroundingResultBase {
  model: string;
  latencyMs: number;
}

const REASONING_REJECT_RE =
  /reasoning_effort|thinking_(?:level|budget|config)|thinking(?:Level|Budget|Config)|\bbudget\s+0\b|extra_body|(?:does not support|not supported|not enabled|unsupported|invalid)[^.\n]{0,40}\b(?:reasoning|thinking)\b|\b(?:reasoning|thinking)\b[^.\n]{0,40}(?:not supported|not enabled|unsupported|disabled|invalid)/i;

const INVALID_API_KEY_400_RE =
  /\bapi[\s_-]?key\b[^.\n]{0,40}\b(?:not valid|invalid|expired|missing|required)\b|\b(?:pass|provide|enter|invalid|missing)[^.\n]{0,25}\b(?:valid\s+)?api[\s_-]?key\b|\bapi_key_invalid\b/i;

// Model names routinely contain dots (`gemini-2.5-flash`, `gpt-4.1`, `llama3.2:latest`), so the
// gap between `model(s)` and the failure phrase must allow `.` and only stop at a real sentence
// boundary (dot followed by whitespace or end of string). `models/<id>` prefixes are matched too.
const MODEL_NOT_FOUND_400_RE =
  /\bmodels?\b(?:[^\n.]|\.(?!\s|$)){0,60}\b(?:not found|does not exist|doesn't exist|unknown|no longer available)\b|\b(?:unknown|invalid|nonexistent)\s+models?(?:\s+id)?\b|\bis not a valid models?(?:\s+id)?\b/i;

const EXPLICIT_EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh)$/i;
const STREAM_REJECT_RE = /\b(?:stream(?:ing)?|sse)\b/i;
const SSE_FALLBACK_SNIFF_RE = /^[ \t]*\uFEFF?data:[ \t]*(\{|\[|\[DONE\])/m;
const MAX_AI_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_AI_RESPONSE_CHARS = 4 * 1024 * 1024;
const MAX_UNSUPPORTED_REASONING_MODELS = 64;
const VALID_CREDENTIAL_HEADER_VALUE_RE = /^[!-~]+$/;
const CANONICAL_NETWORK_ERROR = 'Could not reach server. Check the server address or Wi-Fi.';

const GRPC_STATUS_TO_HTTP: Record<string, number> = {
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  INVALID_ARGUMENT: 400,
  RESOURCE_EXHAUSTED: 429,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
  INTERNAL: 500,
};

const STRING_ERROR_CODE_TO_HTTP: Record<string, number> = {
  invalid_api_key: 401,
  authentication_error: 401,
  unauthenticated: 401,
  unauthorized: 401,
  permission_denied: 403,
  forbidden: 403,
  access_denied: 403,
  model_not_found: 404,
  not_found: 404,
  invalid_request_error: 400,
  invalid_argument: 400,
  bad_request: 400,
  insufficient_quota: 429,
  rate_limit_exceeded: 429,
  rate_limit_error: 429,
  resource_exhausted: 429,
  timeout: 504,
  request_timeout: 504,
  deadline_exceeded: 504,
};

// Google `google.rpc.ErrorInfo.reason` values that mean "key is valid but not permitted to call".
// The Gemini OpenAI-compatible endpoint reports all of these as HTTP 400, not 403.
const API_KEY_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'API_KEY_HTTP_REFERRER_BLOCKED',
  'API_KEY_IP_ADDRESS_BLOCKED',
  'API_KEY_SERVICE_BLOCKED',
  'API_KEY_ANDROID_APP_BLOCKED',
  'API_KEY_IOS_APP_BLOCKED',
]);

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function stripTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function normalizeCompletionsUrl(rawBaseUrl: string): string | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const lowerHost = parsed.hostname.toLowerCase();
  const normalizedHost = stripTrailingChar(lowerHost, 0x2e);
  if (!normalizedHost) return null;
  if (isBlockedMetadataHost(normalizedHost)) return null;
  if (normalizedHost !== lowerHost) {
    parsed.hostname = normalizedHost;
  }
  if (normalizedHost === 'generativelanguage.googleapis.com' && parsed.protocol !== 'https:') {
    return null;
  }

  const cleanPath = stripTrailingChar(parsed.pathname, 0x2f);
  if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = cleanPath;
  } else if (
    normalizedHost === 'generativelanguage.googleapis.com' &&
    (cleanPath === '' || /^\/v\d+(?:beta\d*|alpha\d*)?$/i.test(cleanPath))
  ) {
    parsed.pathname = '/v1beta/openai/chat/completions';
  } else if (/\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/chat/completions`;
  } else {
    parsed.pathname = `${cleanPath}/v1/chat/completions`;
  }
  return parsed.toString();
}

function canTransmitCredentialsToUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === 'https:' || isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isGoogleOpenAiUrl(targetUrl: string): boolean {
  try {
    const host = stripTrailingChar(new URL(targetUrl).hostname.toLowerCase(), 0x2e);
    return host === 'generativelanguage.googleapis.com' || host === 'aiplatform.googleapis.com';
  } catch {
    return false;
  }
}

export function isGemini3FlashLiteModel(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^models\//, '');
  return /^gemini-3(?:\.\d+)?-flash-lite\b/.test(normalized);
}

function defaultAutoReasoningPayload(model: string, withReasoning: boolean): Record<string, unknown> {
  if (!withReasoning) return {};
  if (isGemini3FlashLiteModel(model)) {
    return {
      extra_body: {
        google: {
          thinking_config: {
            thinking_level: 'minimal',
          },
        },
      },
    };
  }
  return { reasoning_effort: 'low' };
}

function reasoningCacheKey(targetUrl: string, model: string, effort = 'auto-low'): string {
  try {
    return `${new URL(targetUrl).origin}::${model.trim()}::${effort}`;
  } catch {
    return `${targetUrl}::${model.trim()}::${effort}`;
  }
}

function parseDurationStringMs(raw: string): number | null {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)$/i);
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2]!.toLowerCase();
  const ms = unit === 'ms' ? value : value * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.ceil(ms);
}

function unwrapErrorPayload(payload: unknown): {
  root: Record<string, unknown> | null;
  errObj: Record<string, unknown> | null;
  rawText: string;
} {
  let parsed: unknown = payload;
  let rawText = '';
  if (typeof payload === 'string') {
    rawText = payload;
    const trimmed = payload.replace(/^\uFEFF/, '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    } else {
      parsed = null;
    }
  }
  const unwrapped = Array.isArray(parsed) ? parsed[0] : parsed;
  const root =
    unwrapped && typeof unwrapped === 'object' ? (unwrapped as Record<string, unknown>) : null;
  const errObj =
    root && root.error && typeof root.error === 'object'
      ? (root.error as Record<string, unknown>)
      : root;
  return { root, errObj, rawText };
}

export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  errorPayload?: unknown,
  nowMs: number = Date.now(),
): number | null {
  const effectiveNowMs = typeof errorPayload === 'number' ? errorPayload : nowMs;
  const effectivePayload = typeof errorPayload === 'number' ? undefined : errorPayload;

  if (typeof retryAfterHeader === 'string' && retryAfterHeader.trim().length > 0) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const secs = Number.parseFloat(trimmed);
      const ms = secs * 1000;
      if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
    } else {
      const durMs = parseDurationStringMs(trimmed);
      if (durMs !== null) return durMs;
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        const diff = dateMs - effectiveNowMs;
        if (Number.isFinite(diff) && diff > 0) return Math.ceil(diff);
      }
    }
  }

  if (effectivePayload !== undefined && effectivePayload !== null) {
    const { root, errObj, rawText } = unwrapErrorPayload(effectivePayload);
    const details = Array.isArray(errObj?.details)
      ? errObj.details
      : Array.isArray(root?.details)
        ? root.details
        : [];
    for (const entry of details) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const typeStr = typeof rec['@type'] === 'string' ? rec['@type'] : '';
      if (
        (typeStr.includes('RetryInfo') || typeof rec.retryDelay === 'string') &&
        typeof rec.retryDelay === 'string'
      ) {
        const ms = parseDurationStringMs(rec.retryDelay);
        if (ms !== null) return ms;
      }
    }

    const message =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof root?.error === 'string'
          ? root.error
          : rawText;
    if (message) {
      const msgMatch = message.match(
        /retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)/i,
      );
      if (msgMatch) {
        const val = Number.parseFloat(msgMatch[1]!);
        if (Number.isFinite(val) && val > 0) {
          const unit = msgMatch[2]!.toLowerCase();
          const ms = unit === 'ms' ? val : val * 1000;
          if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
        }
      }
    }
  }

  return null;
}

function isQuotaExhaustedError(
  errObj: Record<string, unknown> | null,
  root: Record<string, unknown> | null,
  errMessage: string,
): boolean {
  const details = Array.isArray(errObj?.details)
    ? errObj.details
    : Array.isArray(root?.details)
      ? root.details
      : [];

  for (const entry of details) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const typeStr = typeof rec['@type'] === 'string' ? rec['@type'] : '';
    const violations = Array.isArray(rec.violations) ? rec.violations : [];
    if (typeStr.includes('QuotaFailure') || violations.length > 0) {
      for (const violation of violations) {
        if (!violation || typeof violation !== 'object') continue;
        const v = violation as Record<string, unknown>;
        if (typeof v.quotaId === 'string' && /PerDay|Daily/i.test(v.quotaId)) return true;
        if (v.quotaValue === '0' || v.quotaValue === 0) return true;
        if (v.limit === '0' || v.limit === 0) return true;
        if (
          typeof v.description === 'string' &&
          /\blimit:\s*0\b|\bper\s*day\b|daily\s+(?:limit|quota)/i.test(v.description)
        ) {
          return true;
        }
      }
    }
  }

  const errCode = typeof errObj?.code === 'string' ? errObj.code.toLowerCase() : '';
  const errType = typeof errObj?.type === 'string' ? errObj.type.toLowerCase() : '';
  if (errCode === 'insufficient_quota' || errType === 'insufficient_quota') return true;
  if (/\blimit:\s*0\b|\bper\s*day\b|daily\s+(?:limit|quota)|insufficient_quota/i.test(errMessage)) {
    return true;
  }
  return false;
}

function inferSpecificStatusFrom400(
  errObj: Record<string, unknown> | null,
  root: Record<string, unknown> | null,
  errMessage: string,
): 401 | 403 | 404 | null {
  for (const field of [errObj?.code, errObj?.type]) {
    if (typeof field !== 'string') continue;
    const key = field.trim().toLowerCase();
    if (!Object.hasOwn(STRING_ERROR_CODE_TO_HTTP, key)) continue;
    const mapped = STRING_ERROR_CODE_TO_HTTP[key];
    if (mapped === 401 || mapped === 403 || mapped === 404) {
      return mapped;
    }
  }

  let details: unknown[] = [];
  if (Array.isArray(errObj?.details)) {
    details = errObj.details;
  } else if (Array.isArray(root?.details)) {
    details = root.details;
  }
  for (const entry of details) {
    if (!entry || typeof entry !== 'object') continue;
    const reason = (entry as Record<string, unknown>).reason;
    if (typeof reason !== 'string') continue;
    const upper = reason.trim().toUpperCase();
    if (upper === 'API_KEY_INVALID' || upper === 'API_KEY_EXPIRED') return 401;
    // Google returns every one of these as HTTP 400 INVALID_ARGUMENT; they all mean the key is
    // authentic but not allowed to make this call, so map them together to a permission error.
    if (API_KEY_BLOCKED_REASONS.has(upper)) return 403;
  }

  if (INVALID_API_KEY_400_RE.test(errMessage)) return 401;
  if (MODEL_NOT_FOUND_400_RE.test(errMessage)) return 404;
  return null;
}

export function classifyHttpErrorPayload(
  status: number,
  bodyTextOrJson?: string | unknown,
  retryAfterHeader?: string | null,
): PcAiError {
  const { root, errObj, rawText } = unwrapErrorPayload(bodyTextOrJson);

  let effectiveStatus = status;
  const shouldInferEmbeddedStatus =
    !Number.isFinite(effectiveStatus) ||
    effectiveStatus === 0 ||
    (effectiveStatus >= 200 && effectiveStatus < 300);
  if (shouldInferEmbeddedStatus) {
    if (
      typeof errObj?.code === 'number' &&
      Number.isInteger(errObj.code) &&
      errObj.code >= 400 &&
      errObj.code < 600
    ) {
      effectiveStatus = errObj.code;
    } else if (typeof errObj?.status === 'string') {
      const grpcKey = errObj.status.toUpperCase();
      if (Object.hasOwn(GRPC_STATUS_TO_HTTP, grpcKey)) {
        effectiveStatus = GRPC_STATUS_TO_HTTP[grpcKey]!;
      }
    }
    if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
      if (typeof errObj?.code === 'string') {
        const codeKey = errObj.code.trim().toLowerCase();
        if (Object.hasOwn(STRING_ERROR_CODE_TO_HTTP, codeKey)) {
          effectiveStatus = STRING_ERROR_CODE_TO_HTTP[codeKey]!;
        }
      }
    }
    if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
      if (typeof errObj?.type === 'string') {
        const typeKey = errObj.type.trim().toLowerCase();
        if (Object.hasOwn(STRING_ERROR_CODE_TO_HTTP, typeKey)) {
          effectiveStatus = STRING_ERROR_CODE_TO_HTTP[typeKey]!;
        }
      }
    }
    if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
      effectiveStatus = 500;
    }
  }

  const errMessage =
    typeof errObj?.message === 'string'
      ? errObj.message
      : typeof root?.error === 'string'
        ? root.error
        : rawText;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, bodyTextOrJson);

  if (effectiveStatus === 401) {
    return new PcAiError('auth', 'Invalid access key.', {
      status: 401,
      retryable: false,
    });
  }
  if (effectiveStatus === 403) {
    return new PcAiError('auth', 'Access denied. Check your access key.', {
      status: 403,
      retryable: false,
    });
  }
  if (effectiveStatus === 404) {
    return new PcAiError('not_found', 'Selected note mode was not found on the server.', {
      status: 404,
      retryable: false,
    });
  }
  if (effectiveStatus === 400) {
    const specificStatus = inferSpecificStatusFrom400(errObj, root, errMessage);
    if (specificStatus === 401) {
      return new PcAiError('auth', 'Invalid access key.', {
        status: 400,
        retryable: false,
      });
    }
    if (specificStatus === 403) {
      return new PcAiError('auth', 'Access denied. Check your access key.', {
        status: 400,
        retryable: false,
      });
    }
    if (specificStatus === 404) {
      return new PcAiError('not_found', 'Selected note mode was not found on the server.', {
        status: 400,
        retryable: false,
      });
    }
    return new PcAiError('bad_request', 'Server returned an unexpected response.', {
      status: 400,
      retryable: false,
    });
  }
  if (effectiveStatus === 429) {
    if (isQuotaExhaustedError(errObj, root, errMessage)) {
      return new PcAiError(
        'quota_exhausted',
        'Usage limit reached for this note mode. Switch modes or try again later.',
        {
          status: 429,
          retryable: false,
          retryAfterMs,
        },
      );
    }
    return new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
      status: 429,
      retryable: true,
      retryAfterMs,
    });
  }
  if (effectiveStatus === 504) {
    return new PcAiError('timeout', 'Server took too long to respond.', {
      status: 504,
      retryable: true,
      retryAfterMs,
    });
  }
  if (effectiveStatus >= 500) {
    return new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
      status: effectiveStatus,
      retryable: true,
      retryAfterMs,
    });
  }
  return new PcAiError('bad_request', 'Server returned an unexpected response.', {
    status: effectiveStatus,
    retryable: false,
    retryAfterMs,
  });
}

function isThoughtContentPart(part: Record<string, unknown>): boolean {
  if (part.thought === true) return true;
  if (typeof part.type === 'string') {
    const partType = part.type.toLowerCase();
    if (partType === 'thinking' || partType === 'reasoning' || partType === 'thought') {
      return true;
    }
  }
  return false;
}

function extractMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (!p || typeof p !== 'object') return '';
        const part = p as Record<string, unknown>;
        if (isThoughtContentPart(part)) return '';
        return typeof part.text === 'string' ? part.text : '';
      })
      .join('');
  }
  return '';
}

function extractThoughtContentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (!p || typeof p !== 'object') return '';
      const part = p as Record<string, unknown>;
      if (!isThoughtContentPart(part)) return '';
      return typeof part.text === 'string' ? part.text : '';
    })
    .join('');
}

function extractRawText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((p) =>
        p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
          ? (p as { text: string }).text
          : '',
      )
      .join('');
  }
  return '';
}

export interface AskStreamEvent {
  phase: 'thinking' | 'content';
  text: string;
}

export interface ConsolidateStreamEvent {
  phase: 'thinking' | 'content';
  chars: number;
}

function isEmptyOrHeaderOnlyWav(wavBytes: Uint8Array | null | undefined): boolean {
  if (!wavBytes || wavBytes.byteLength <= 44) return true;
  if (
    wavBytes[0] === 0x52 && // R
    wavBytes[1] === 0x49 && // I
    wavBytes[2] === 0x46 && // F
    wavBytes[3] === 0x46 && // F
    wavBytes[8] === 0x57 && // W
    wavBytes[9] === 0x41 && // A
    wavBytes[10] === 0x56 && // V
    wavBytes[11] === 0x45 && // E
    wavBytes[36] === 0x64 && // d
    wavBytes[37] === 0x61 && // a
    wavBytes[38] === 0x74 && // t
    wavBytes[39] === 0x61 // a
  ) {
    const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
    if (view.getUint32(40, true) === 0) return true;
  }
  return false;
}

function withoutThinkingOptions(payload: Record<string, unknown>): Record<string, unknown> {
  const { reasoning_effort: _reasoningEffort, ...rest } = payload;
  if (!isRecord(rest.extra_body)) return rest;
  const { extra_body: extraBody, ...remaining } = rest;
  const google = isRecord(extraBody.google) ? extraBody.google : null;
  if (!google || !isRecord(google.thinking_config)) return rest;
  const { google: _google, ...extraBodyRest } = extraBody;
  const { thinking_config: _thinkingConfig, ...googleRest } = google;
  const nextGoogle = Object.keys(googleRest).length ? { google: googleRest } : {};
  const nextExtraBody = { ...extraBodyRest, ...nextGoogle };
  return Object.keys(nextExtraBody).length
    ? { ...remaining, extra_body: nextExtraBody }
    : remaining;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortLikeError(err: unknown): boolean {
  if (isPcAiError(err)) return err.kind === 'timeout';
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return true;
  }
  return false;
}

function createTimeoutError(cause?: unknown): PcAiError {
  return new PcAiError('timeout', 'Server took too long to respond.', {
    retryable: true,
    cause,
  });
}

function createResponseTooLargeError(): PcAiError {
  return new PcAiError('bad_request', 'Server returned an unexpected response.', {
    retryable: false,
  });
}

function cancelResponseBody(response: Response | null | undefined): void {
  const body = response?.body;
  if (!body || body.locked || typeof body.cancel !== 'function') return;
  const invoke = body.cancel as (this: ReadableStream<Uint8Array>) => unknown;
  let pending: unknown;
  try {
    pending = invoke.call(body);
  } catch {
    return;
  }
  if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(pending).catch(() => {});
  }
}

function createRequestBudget(totalMs: number): {
  t0: number;
  deadlineAt: number;
  controller: AbortController;
  clear: () => void;
} {
  const t0 = performance.now();
  const deadlineAt = Date.now() + totalMs;
  const controller = new AbortController();
  const totalTimer =
    Number.isFinite(totalMs) && totalMs > 0
      ? setTimeout(() => {
          controller.abort(createTimeoutError());
        }, totalMs)
      : null;
  if (totalTimer === null) {
    controller.abort(createTimeoutError());
  }
  return {
    t0,
    deadlineAt,
    controller,
    clear: () => {
      if (totalTimer !== null) clearTimeout(totalTimer);
    },
  };
}

function raceWithTimer<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    onTimeout();
    void promise.then(
      (val) => {
        onLateResolve?.(val);
      },
      () => {},
    );
    return Promise.reject(createTimeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(createTimeoutError());
    }, timeoutMs);
    promise.then(
      (val) => {
        if (settled) {
          onLateResolve?.(val);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function matchesAsciiTagAt(text: string, pos: number, lowerTag: string): boolean {
  if (pos + lowerTag.length > text.length) return false;
  for (let i = 0; i < lowerTag.length; i += 1) {
    const code = text.charCodeAt(pos + i);
    const lowered = code >= 65 && code <= 90 ? code + 32 : code;
    if (lowered !== lowerTag.charCodeAt(i)) return false;
  }
  return true;
}

function findAsciiTag(text: string, lowerTag: string, fromIndex: number): number {
  let idx = text.indexOf('<', fromIndex);
  while (idx !== -1) {
    if (matchesAsciiTagAt(text, idx, lowerTag)) return idx;
    idx = text.indexOf('<', idx + 1);
  }
  return -1;
}

function trailingAsciiTagPrefixLen(text: string, lowerTag: string): number {
  const maxCheck = Math.min(text.length, lowerTag.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    const start = text.length - len;
    let matched = true;
    for (let i = 0; i < len; i += 1) {
      const code = text.charCodeAt(start + i);
      const lowered = code >= 65 && code <= 90 ? code + 32 : code;
      if (lowered !== lowerTag.charCodeAt(i)) {
        matched = false;
        break;
      }
    }
    if (matched) return len;
  }
  return 0;
}

function createIncrementalThinkFilter(): {
  push: (piece: string) => { visible: string; inThink: boolean };
} {
  let inThink = false;
  let pending = '';
  let visible = '';

  return {
    push(piece: string): { visible: string; inThink: boolean } {
      pending += piece;
      while (pending.length > 0) {
        if (!inThink) {
          const openIdx = findAsciiTag(pending, '<think>', 0);
          if (openIdx !== -1) {
            visible += pending.slice(0, openIdx);
            pending = pending.slice(openIdx + 7);
            inThink = true;
            continue;
          }
          const keep = trailingAsciiTagPrefixLen(pending, '<think>');
          if (keep < pending.length) {
            visible += pending.slice(0, pending.length - keep);
            pending = keep > 0 ? pending.slice(pending.length - keep) : '';
          }
          break;
        }
        const closeIdx = findAsciiTag(pending, '</think>', 0);
        if (closeIdx !== -1) {
          pending = pending.slice(closeIdx + 8);
          inThink = false;
          continue;
        }
        if (pending.length > 7) {
          pending = pending.slice(pending.length - 7);
        }
        break;
      }
      return { visible, inThink };
    },
  };
}

function stripCompletedThinkBlocks(input: string): {
  stripped: string;
  hasUnclosedThink: boolean;
} {
  let cursor = 0;
  let out = '';
  while (cursor < input.length) {
    const openIdx = findAsciiTag(input, '<think>', cursor);
    if (openIdx === -1) {
      return {
        stripped: cursor === 0 ? input : out + input.slice(cursor),
        hasUnclosedThink: false,
      };
    }
    out += input.slice(cursor, openIdx);
    const closeIdx = findAsciiTag(input, '</think>', openIdx + 7);
    if (closeIdx === -1) {
      return { stripped: out + input.slice(openIdx), hasUnclosedThink: true };
    }
    cursor = closeIdx + 8;
  }
  return { stripped: out, hasUnclosedThink: false };
}

function hasBalancedJsonStructure(raw: string): boolean {
  const withoutBom = raw.replace(/^\uFEFF/, '');
  const { stripped, hasUnclosedThink } = stripCompletedThinkBlocks(withoutBom);
  if (hasUnclosedThink) return false;

  let text = stripped.trim();
  if (text.startsWith('```')) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline === -1) return false;
    text = text.slice(firstNewline + 1).trim();
    let end = text.length;
    let ticks = 0;
    while (end > 0 && ticks < 3 && text.charCodeAt(end - 1) === 0x60) {
      end -= 1;
      ticks += 1;
    }
    if (ticks > 0) {
      text = text.slice(0, end).trimEnd();
    }
  }

  if (text.length === 0) return false;
  const firstChar = text.charCodeAt(0);
  if (firstChar !== 0x7b && firstChar !== 0x5b) return false; // '{' or '['

  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  let rootClosed = false;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (escaped) {
        // Consumes any single escaped char, including unescaped LaTeX like \theta or \frac
        escaped = false;
      } else if (code === 0x5c) {
        // '\'
        escaped = true;
      } else if (code === 0x22) {
        // '"'
        inString = false;
      }
      continue;
    }

    if (rootClosed) {
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
      return false;
    }

    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b) {
      stack.push(0x7d); // expect '}'
    } else if (code === 0x5b) {
      stack.push(0x5d); // expect ']'
    } else if (code === 0x7d || code === 0x5d) {
      if (stack.length === 0 || stack.pop() !== code) return false;
      if (stack.length === 0) rootClosed = true;
    }
  }

  return rootClosed && !inString && !escaped && stack.length === 0;
}

function rangeHasNonWhitespace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const c = text.charCodeAt(i);
    if (c <= 0x20) continue;
    if (c < 0x7f) return true;
    if (/\S/.test(text[i]!)) return true;
  }
  return false;
}

function skipHorizontalWsAndBom(line: string): number {
  let i = 0;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0xfeff) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

function hasDataPrefix(line: string): boolean {
  return line.startsWith('data:', skipHorizontalWsAndBom(line));
}

function isTrailingDoneLine(line: string): boolean {
  let i = skipHorizontalWsAndBom(line);
  if (!line.startsWith('data:', i)) return false;
  i += 5;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c === 0x20 || c === 0x09) {
      i += 1;
      continue;
    }
    break;
  }
  if (!line.startsWith('[DONE]', i)) return false;
  i += 6;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0d) {
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

function isEmptyOrTrivialResponse(rawContent: string, useResponseFormat: boolean): boolean {
  const trimmed = rawContent.trim();
  if (!trimmed) return true;
  if (useResponseFormat && /^\{\s*\}$/.test(trimmed)) return true;
  return false;
}

function assertCompleteSseContent(state: SseStreamState, useResponseFormat: boolean): void {
  if (isEmptyOrTrivialResponse(state.accumulated, useResponseFormat)) {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  if (
    useResponseFormat &&
    !state.sawDone &&
    !state.finishReason &&
    !hasBalancedJsonStructure(state.accumulated)
  ) {
    throw new PcAiError('network', CANONICAL_NETWORK_ERROR, {
      retryable: true,
    });
  }
}

interface SseStreamState {
  accumulated: string;
  lastVerbatim: string;
  verbatimClosed: boolean;
  thinkingChars: number;
  sawDone: boolean;
  finishReason: string | null;
  onPartialVerbatim?: (text: string) => void;
  onReasoningChunk?: (text: string, totalThinkingChars: number) => void;
  onContentChunk?: (piece: string, accumulated: string) => void;
}

interface StreamingRequestOptions {
  model: string;
  useResponseFormat?: boolean;
  timeouts: { headerMs: number; idleMs: number; totalMs: number };
  externalSignal?: AbortSignal;
  onPartialVerbatim?: (text: string) => void;
  onReasoningChunk?: (text: string, totalThinkingChars: number) => void;
  onContentChunk?: (piece: string, accumulated: string) => void;
}

function processSseDataLine(rawLine: string, state: SseStreamState): boolean {
  const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
  if (!trimmed || !trimmed.startsWith('data:')) return false;
  const payloadStr = trimmed.slice(5).trim();
  if (!payloadStr) return false;
  if (payloadStr === '[DONE]') {
    state.sawDone = true;
    return true;
  }

  let parsedChunk: unknown;
  try {
    parsedChunk = JSON.parse(payloadStr);
  } catch {
    return false;
  }

  const chunkJson = (Array.isArray(parsedChunk) ? parsedChunk[0] : parsedChunk) as Record<
    string,
    unknown
  > | null;
  if (!chunkJson || typeof chunkJson !== 'object') return false;

  if (chunkJson.error) {
    throw classifyHttpErrorPayload(0, parsedChunk, null);
  }

  const choices = Array.isArray(chunkJson.choices) ? chunkJson.choices : [];
  const first = (choices[0] ?? null) as Record<string, unknown> | null;
  if (typeof first?.finish_reason === 'string' && first.finish_reason) {
    state.finishReason = first.finish_reason;
  }
  const delta = (first?.delta ?? first?.message ?? null) as Record<string, unknown> | null;

  let sawActivity = false;

  // Track reasoning tokens strictly for streaming progress without ever appending them to rawContent
  const reasoningPiece =
    extractRawText(delta?.reasoning_content) ||
    extractRawText(delta?.thinking) ||
    extractRawText(delta?.reasoning) ||
    extractThoughtContentText(delta?.content);
  if (reasoningPiece) {
    sawActivity = true;
    if (state.thinkingChars + reasoningPiece.length > MAX_AI_RESPONSE_CHARS) {
      throw createResponseTooLargeError();
    }
    state.thinkingChars += reasoningPiece.length;
    state.onReasoningChunk?.(reasoningPiece, state.thinkingChars);
  }

  const piece = extractMessageContentText(delta?.content);
  if (!piece) return sawActivity;

  sawActivity = true;
  if (state.accumulated.length + piece.length > MAX_AI_RESPONSE_CHARS) {
    throw createResponseTooLargeError();
  }
  state.accumulated += piece;
  state.onContentChunk?.(piece, state.accumulated);
  if (state.onPartialVerbatim && !state.verbatimClosed) {
    const v = extractStreamingVerbatimHeard(state.accumulated);
    if (v.text.trim().length > 0 && v.text !== state.lastVerbatim) {
      state.lastVerbatim = v.text;
      state.onPartialVerbatim(v.text);
    }
    if (v.complete) state.verbatimClosed = true;
  }
  return sawActivity;
}

function parseJsonCompletionBody(rawText: string, useResponseFormat = false): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  const root = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | null;
  if (!root || typeof root !== 'object') {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  if (root.error) {
    throw classifyHttpErrorPayload(0, parsed, null);
  }
  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = (choices[0] ?? null) as Record<string, unknown> | null;
  const msg = (first?.message ?? null) as Record<string, unknown> | null;
  const rawContent = extractMessageContentText(msg?.content);
  if (isEmptyOrTrivialResponse(rawContent, useResponseFormat)) {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  return rawContent;
}

export interface PcAiClientLike {
  testConnection(settings: AppSettings): Promise<TestConnectionResultPayload>;
  completeAudioChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    wavBytes: Uint8Array,
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }>;
  consolidateDrafts(
    settings: AppSettings,
    systemPrompt: string,
    draftsJson: string,
    modelOverride?: { primary: string; fallback: string },
    onStreamEvent?: (ev: ConsolidateStreamEvent) => void,
  ): Promise<{ rawContent: string; latencyMs: number }>;
  askLectureQuestion?(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
    onStreamEvent?: (ev: AskStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ answerMd: string; latencyMs: number; aborted?: boolean }>;
  completeVisualGrounding?(
    settings: AppSettings,
    request: VisualGroundingRequestInput,
    signal?: AbortSignal,
  ): Promise<VisualGroundingResponse>;
  completeStructuredJson?(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
    options?: Readonly<{ temperature?: number }>,
  ): Promise<{ rawContent: string; latencyMs: number }>;
}

export class PcAiClient implements PcAiClientLike {
  private readonly fetchImpl: typeof fetch;
  private readonly timeouts: PcAiTimeouts;
  private readonly visionTimeouts: PcAiVisionTimeouts;
  private readonly unsupportedReasoningModels = new Set<string>();
  private visionProxyUnavailable = false;

  constructor(
    options: {
      fetchImpl?: typeof fetch;
      timeouts?: PcAiTimeoutsOverrides;
      visionTimeouts?: Partial<PcAiVisionTimeouts>;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.timeouts = {
      health: { ...DEFAULT_PC_AI_TIMEOUTS.health, ...options.timeouts?.health },
      live: { ...DEFAULT_PC_AI_TIMEOUTS.live, ...options.timeouts?.live },
      consolidate: { ...DEFAULT_PC_AI_TIMEOUTS.consolidate, ...options.timeouts?.consolidate },
      ask: { ...DEFAULT_PC_AI_TIMEOUTS.ask, ...options.timeouts?.ask },
    };
    this.visionTimeouts = {
      triageMs: options.visionTimeouts?.triageMs ?? DEFAULT_PC_VISION_TIMEOUTS.triageMs,
      groundMs: options.visionTimeouts?.groundMs ?? DEFAULT_PC_VISION_TIMEOUTS.groundMs,
      zoomMs: options.visionTimeouts?.zoomMs ?? DEFAULT_PC_VISION_TIMEOUTS.zoomMs,
    };
  }

  private shouldAttachLowReasoningEffort(targetUrl: string, model: string): boolean {
    if (!isGoogleOpenAiUrl(targetUrl)) return false;
    const trimmedModel = model.trim();
    if (!trimmedModel || EXPLICIT_EFFORT_SUFFIX_RE.test(trimmedModel)) return false;
    return !this.unsupportedReasoningModels.has(reasoningCacheKey(targetUrl, trimmedModel));
  }

  private rememberUnsupportedReasoningModel(targetUrl: string, model: string, settings?: AppSettings): void {
    const key = reasoningCacheKey(targetUrl, model, settings ? resolveThinkingEffort(settings) ?? 'auto-low' : 'auto-low');
    if (this.unsupportedReasoningModels.has(key)) return;
    if (this.unsupportedReasoningModels.size >= MAX_UNSUPPORTED_REASONING_MODELS) {
      const oldest = this.unsupportedReasoningModels.values().next().value;
      if (oldest !== undefined) {
        this.unsupportedReasoningModels.delete(oldest);
      }
    }
    this.unsupportedReasoningModels.add(key);
  }

  private buildRequestHeaders(
    targetUrl: string,
    settings: AppSettings,
    options: {
      accept: string;
      authScheme: 'bearer' | 'x-goog-api-key';
      includeCfAccess: boolean;
    },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: options.accept,
    };
    if (!canTransmitCredentialsToUrl(targetUrl)) {
      return headers;
    }
    const apiKey = settings.apiKey.trim();
    if (apiKey && VALID_CREDENTIAL_HEADER_VALUE_RE.test(apiKey)) {
      if (options.authScheme === 'x-goog-api-key') {
        headers['x-goog-api-key'] = apiKey;
      } else {
        headers.Authorization = `Bearer ${apiKey}`;
      }
    }
    if (options.includeCfAccess) {
      const cfClientId = settings.cfAccessClientId.trim();
      if (cfClientId && VALID_CREDENTIAL_HEADER_VALUE_RE.test(cfClientId)) {
        headers['CF-Access-Client-Id'] = cfClientId;
      }
      const cfClientSecret = settings.cfAccessClientSecret.trim();
      if (cfClientSecret && VALID_CREDENTIAL_HEADER_VALUE_RE.test(cfClientSecret)) {
        headers['CF-Access-Client-Secret'] = cfClientSecret;
      }
    }
    return headers;
  }

  private async postJsonViaProxyOrDirect(
    targetUrl: string,
    headers: Record<string, string>,
    bodyStr: string,
    signal: AbortSignal,
    options: { allowProxy: boolean; onProxy404?: () => void },
  ): Promise<Response> {
    if (
      options.allowProxy &&
      typeof window !== 'undefined' &&
      window.location?.protocol?.startsWith('http')
    ) {
      let proxyRes: Response | null = null;
      try {
        proxyRes = await this.fetchImpl('/__ai_proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl, headers, body: bodyStr }),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        proxyRes = null;
      }
      if (signal.aborted) {
        cancelResponseBody(proxyRes);
        throw createTimeoutError();
      }
      if (
        proxyRes &&
        (proxyRes.status !== 404 || proxyRes.headers?.get?.('x-keyleaf-proxy') === '1')
      ) {
        return proxyRes;
      }
      if (proxyRes && proxyRes.status === 404) {
        options.onProxy404?.();
      }
      cancelResponseBody(proxyRes);
    }

    if (signal.aborted) {
      throw createTimeoutError();
    }

    return this.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  }

  private async sendViaProxyOrDirect(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
    acceptStream: boolean,
    signal: AbortSignal,
    suppressThinking = false,
  ): Promise<Response> {
    const headers = this.buildRequestHeaders(targetUrl, settings, {
      accept: acceptStream ? 'text/event-stream, application/json' : 'application/json',
      authScheme: 'bearer',
      includeCfAccess: true,
    });

    const model = String(payload.model ?? '');
    const effort = resolveThinkingEffort(settings) ?? 'auto-low';
    const requestPayload = (suppressThinking || this.unsupportedReasoningModels.has(reasoningCacheKey(targetUrl, model, effort)))
      ? withoutThinkingOptions(payload)
      : withThinkingEffort(settings, payload);
    const fetchRequest = (bodyPayload: Record<string, unknown>): Promise<Response> =>
      this.postJsonViaProxyOrDirect(targetUrl, headers, JSON.stringify(bodyPayload), signal, {
        allowProxy: true,
      });

    const response = await fetchRequest(requestPayload);
    const extraBody = isRecord(requestPayload.extra_body) ? requestPayload.extra_body : null;
    const google = extraBody && isRecord(extraBody.google) ? extraBody.google : null;
    const hasThinkingOptions =
      Object.prototype.hasOwnProperty.call(requestPayload, 'reasoning_effort') ||
      Boolean(google && isRecord(google.thinking_config));
    // The outer 400 capability loops keep retry state; handle 422 here because
    // it is not part of those loops.
    if (response.status === 422 && hasThinkingOptions) {
      cancelResponseBody(response);
      this.rememberUnsupportedReasoningModel(targetUrl, model, settings);
      return fetchRequest(withoutThinkingOptions(requestPayload));
    }
    return response;
  }

  private async sendWithHeaderTimeout(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
    acceptStream: boolean,
    controller: AbortController,
    headerMs: number,
    deadlineAt: number,
    suppressThinking = false,
  ): Promise<Response> {
    const remaining = deadlineAt - Date.now();
    const waitMs = Math.min(headerMs, remaining);
    try {
      return await raceWithTimer(
        this.sendViaProxyOrDirect(targetUrl, settings, payload, acceptStream, controller.signal, suppressThinking),
        waitMs,
        () => controller.abort(createTimeoutError()),
        (lateRes) => cancelResponseBody(lateRes),
      );
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError('network', CANONICAL_NETWORK_ERROR, { retryable: true, cause: err });
    }
  }

  private async readBodyTextWithTimeout(
    res: Response,
    controller: AbortController,
    deadlineAt: number,
  ): Promise<string> {
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let totalBytes = 0;
        let text = '';
        let doneReading = false;
        try {
          while (true) {
            const { value, done } = await raceWithTimer(
              reader.read(),
              deadlineAt - Date.now(),
              () => controller.abort(createTimeoutError()),
            );
            if (done) {
              doneReading = true;
              text += decoder.decode();
              if (text.length > MAX_AI_RESPONSE_CHARS) {
                throw createResponseTooLargeError();
              }
              break;
            }
            if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_AI_RESPONSE_BYTES) {
                throw createResponseTooLargeError();
              }
              text += decoder.decode(value, { stream: true });
              if (text.length > MAX_AI_RESPONSE_CHARS) {
                throw createResponseTooLargeError();
              }
            }
          }
          return text;
        } finally {
          if (!doneReading) {
            void reader.cancel().catch(() => {});
          }
        }
      }

      const text = await raceWithTimer(res.text(), deadlineAt - Date.now(), () =>
        controller.abort(createTimeoutError()),
      );
      if (text.length > MAX_AI_RESPONSE_CHARS) {
        throw createResponseTooLargeError();
      }
      return text;
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError('network', CANONICAL_NETWORK_ERROR, { retryable: true, cause: err });
    }
  }

  private async executeWithFormatFallback(
    targetUrl: string,
    settings: AppSettings,
    model: string,
    buildPayload: (withJsonFormat: boolean, withReasoning: boolean) => Record<string, unknown>,
    options: { useResponseFormat?: boolean; timeouts: { headerMs: number; totalMs: number } },
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const budget = createRequestBudget(options.timeouts.totalMs);
    const { t0, deadlineAt, controller } = budget;

    try {
      let withFormat = options.useResponseFormat ?? false;
      let withReasoning = this.shouldAttachLowReasoningEffort(targetUrl, model);
      let suppressThinking = false;
      let res = await this.sendWithHeaderTimeout(
        targetUrl,
        settings,
        buildPayload(withFormat, withReasoning),
        false,
        controller,
        options.timeouts.headerMs,
        deadlineAt,
        suppressThinking,
      );
      let bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);

      for (let attempt = 0; attempt < 2 && res.status === 400; attempt += 1) {
        const rejectFormat = withFormat && /response_format/i.test(bodyText);
        const rejectThinking = !suppressThinking &&
          (withReasoning || settings.thinkingEffortMode !== 'model-default') &&
          REASONING_REJECT_RE.test(bodyText);
        if (!rejectFormat && !rejectThinking) break;
        if (rejectFormat) withFormat = false;
        if (rejectThinking) {
          this.rememberUnsupportedReasoningModel(targetUrl, model, settings);
          withReasoning = false;
          suppressThinking = true;
        }
        res = await this.sendWithHeaderTimeout(
          targetUrl,
          settings,
          buildPayload(withFormat, withReasoning),
          false,
          controller,
          options.timeouts.headerMs,
          deadlineAt,
          suppressThinking,
        );
        bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
      }

      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      if (res.status < 200 || res.status >= 300) {
        throw classifyHttpErrorPayload(res.status, bodyText, res.headers?.get?.('retry-after'));
      }
      return {
        rawContent: parseJsonCompletionBody(bodyText, options.useResponseFormat ?? false),
        latencyMs,
      };
    } finally {
      budget.clear();
    }
  }

  private async executeStreamingWithFallback(
    targetUrl: string,
    settings: AppSettings,
    buildPayload: (
      withJsonFormat: boolean,
      withStream: boolean,
      withReasoning: boolean,
    ) => Record<string, unknown>,
    options: StreamingRequestOptions,
  ): Promise<{ rawContent: string; latencyMs: number; aborted?: boolean }> {
    const externalSignal = options.externalSignal;
    if (externalSignal?.aborted) {
      return { rawContent: '', latencyMs: 1, aborted: true };
    }

    const budget = createRequestBudget(options.timeouts.totalMs);
    const { t0, deadlineAt, controller } = budget;

    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const useResponseFormat = options.useResponseFormat ?? true;
    const state: SseStreamState = {
      accumulated: '',
      lastVerbatim: '',
      verbatimClosed: false,
      thinkingChars: 0,
      sawDone: false,
      finishReason: null,
      onPartialVerbatim: options.onPartialVerbatim,
      onReasoningChunk: options.onReasoningChunk,
      onContentChunk: options.onContentChunk,
    };

    try {
      let withFormat = useResponseFormat;
      let withStream = true;
      let withReasoning = this.shouldAttachLowReasoningEffort(targetUrl, options.model);
      let suppressThinking = false;

      let res = await this.sendWithHeaderTimeout(
        targetUrl,
        settings,
        buildPayload(withFormat, withStream, withReasoning),
        withStream,
        controller,
        options.timeouts.headerMs,
        deadlineAt,
        suppressThinking,
      );

      if (externalSignal?.aborted) {
        cancelResponseBody(res);
        return {
          rawContent: state.accumulated,
          latencyMs: Math.max(1, Math.round(performance.now() - t0)),
          aborted: true,
        };
      }

      let lastErrText: string | null = null;
      let strippedAnyCapability = false;

      for (let attempt = 0; attempt < 3 && res.status === 400; attempt += 1) {
        if (externalSignal?.aborted) {
          cancelResponseBody(res);
          return {
            rawContent: state.accumulated,
            latencyMs: Math.max(1, Math.round(performance.now() - t0)),
            aborted: true,
          };
        }
        lastErrText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
        if (externalSignal?.aborted) {
          return {
            rawContent: state.accumulated,
            latencyMs: Math.max(1, Math.round(performance.now() - t0)),
            aborted: true,
          };
        }
        const rejectFormat = withFormat && /response_format/i.test(lastErrText);
        const rejectStream = withStream && STREAM_REJECT_RE.test(lastErrText);
        const rejectReasoning = !suppressThinking &&
          (withReasoning || settings.thinkingEffortMode !== 'model-default') &&
          REASONING_REJECT_RE.test(lastErrText);

        if (rejectFormat || rejectStream || rejectReasoning) {
          strippedAnyCapability = true;
          if (rejectFormat) withFormat = false;
          if (rejectStream) withStream = false;
          if (rejectReasoning) {
            this.rememberUnsupportedReasoningModel(targetUrl, options.model, settings);
            withReasoning = false;
            suppressThinking = true;
          }
        } else if (strippedAnyCapability && (withFormat || withStream || withReasoning)) {
          withFormat = false;
          withStream = false;
          withReasoning = false;
          suppressThinking = true;
        } else {
          break;
        }

        res = await this.sendWithHeaderTimeout(
          targetUrl,
          settings,
          buildPayload(withFormat, withStream, withReasoning),
          withStream,
          controller,
          options.timeouts.headerMs,
          deadlineAt,
          suppressThinking,
        );
        lastErrText = null;
      }

      if (externalSignal?.aborted) {
        cancelResponseBody(res);
        return {
          rawContent: state.accumulated,
          latencyMs: Math.max(1, Math.round(performance.now() - t0)),
          aborted: true,
        };
      }

      if (res.status < 200 || res.status >= 300) {
        const errText =
          lastErrText ?? (await this.readBodyTextWithTimeout(res, controller, deadlineAt));
        throw classifyHttpErrorPayload(res.status, errText, res.headers?.get?.('retry-after'));
      }

      const contentType = res.headers?.get?.('content-type') ?? '';

      if (
        /text\/event-stream/i.test(contentType) &&
        res.body &&
        typeof res.body.getReader === 'function'
      ) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let lineBuf = '';
        let scanFrom = 0;
        let totalBytes = 0;
        let streamDone = false;
        let callerAborted = false;
        let lastActivityAt = Date.now();
        try {
          while (true) {
            if (externalSignal?.aborted) {
              callerAborted = true;
              break;
            }
            const now = Date.now();
            const waitMs = Math.min(lastActivityAt + options.timeouts.idleMs - now, deadlineAt - now);
            let readResult: ReadableStreamReadResult<Uint8Array> | null = null;
            let onStreamAbort: (() => void) | null = null;
            try {
              const readRace = raceWithTimer(reader.read(), waitMs, () => {
                controller.abort(createTimeoutError());
              });
              if (externalSignal) {
                readResult = await new Promise<ReadableStreamReadResult<Uint8Array> | null>(
                  (resolve, reject) => {
                    let settled = false;
                    onStreamAbort = () => {
                      if (settled) return;
                      settled = true;
                      void reader.cancel().catch(() => {});
                      resolve(null);
                    };
                    if (externalSignal.aborted) {
                      onStreamAbort();
                      return;
                    }
                    externalSignal.addEventListener('abort', onStreamAbort, { once: true });
                    readRace.then(
                      (val) => {
                        if (settled) return;
                        settled = true;
                        if (onStreamAbort) externalSignal.removeEventListener('abort', onStreamAbort);
                        resolve(val);
                      },
                      (err) => {
                        if (settled) return;
                        settled = true;
                        if (onStreamAbort) externalSignal.removeEventListener('abort', onStreamAbort);
                        reject(err);
                      },
                    );
                  },
                );
              } else {
                readResult = await readRace;
              }
            } catch (err) {
              if (externalSignal?.aborted) {
                callerAborted = true;
                break;
              }
              if (isPcAiError(err)) throw err;
              if (controller.signal.aborted || isAbortLikeError(err)) {
                throw createTimeoutError(err);
              }
              throw new PcAiError('network', CANONICAL_NETWORK_ERROR, {
                retryable: true,
                cause: err,
              });
            } finally {
              if (externalSignal && onStreamAbort) {
                externalSignal.removeEventListener('abort', onStreamAbort);
              }
            }
            if (readResult === null || externalSignal?.aborted) {
              callerAborted = true;
              break;
            }
            const { value, done } = readResult;
            if (done) {
              streamDone = true;
            } else if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_AI_RESPONSE_BYTES) {
                throw createResponseTooLargeError();
              }
            }
            const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
            const prevLineBufLen = lineBuf.length;
            if (decoded.length > 0) {
              if (lineBuf.length + decoded.length > MAX_AI_RESPONSE_CHARS) {
                throw createResponseTooLargeError();
              }
              lineBuf += decoded;
            }

            let lineStart = 0;
            let searchStart = scanFrom;
            let chunkHadActivity = false;
            while (true) {
              const nlIdx = lineBuf.indexOf('\n', searchStart);
              if (nlIdx === -1) break;
              const lineEnd =
                nlIdx > lineStart && lineBuf.charCodeAt(nlIdx - 1) === 0x0d ? nlIdx - 1 : nlIdx;
              if (processSseDataLine(lineBuf.slice(lineStart, lineEnd), state)) {
                chunkHadActivity = true;
              }
              lineStart = nlIdx + 1;
              searchStart = lineStart;
              if (state.sawDone) break;
            }

            let tailGainedNonWs = false;
            if (!state.sawDone) {
              if (done) {
                if (lineStart < lineBuf.length) {
                  const lastEnd =
                    lineBuf.charCodeAt(lineBuf.length - 1) === 0x0d
                      ? lineBuf.length - 1
                      : lineBuf.length;
                  if (processSseDataLine(lineBuf.slice(lineStart, lastEnd), state)) {
                    chunkHadActivity = true;
                  }
                }
                lineBuf = '';
                scanFrom = 0;
              } else {
                const newPartStart = Math.max(lineStart, prevLineBufLen);
                tailGainedNonWs = rangeHasNonWhitespace(lineBuf, newPartStart, lineBuf.length);
                if (lineStart > 0) {
                  lineBuf = lineBuf.slice(lineStart);
                }
                scanFrom = lineBuf.length;
                if (tailGainedNonWs && isTrailingDoneLine(lineBuf)) {
                  state.sawDone = true;
                  chunkHadActivity = true;
                  lineBuf = '';
                  scanFrom = 0;
                }
              }
            }

            if (chunkHadActivity || (!done && tailGainedNonWs && hasDataPrefix(lineBuf))) {
              lastActivityAt = Date.now();
            }
            if (done || state.sawDone) break;
          }
        } finally {
          if (!streamDone) {
            void reader.cancel().catch(() => {});
          }
        }
        const latencyMs = Math.max(1, Math.round(performance.now() - t0));
        if (callerAborted || externalSignal?.aborted) {
          return { rawContent: state.accumulated, latencyMs, aborted: true };
        }
        assertCompleteSseContent(state, useResponseFormat);
        return { rawContent: state.accumulated, latencyMs };
      }

      const rawText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      if (externalSignal?.aborted) {
        return { rawContent: state.accumulated, latencyMs, aborted: true };
      }
      if (/text\/event-stream/i.test(contentType) || SSE_FALLBACK_SNIFF_RE.test(rawText)) {
        let lineStart = 0;
        while (lineStart <= rawText.length) {
          const nlIdx = rawText.indexOf('\n', lineStart);
          const rawEnd = nlIdx === -1 ? rawText.length : nlIdx;
          const lineEnd =
            rawEnd > lineStart && rawText.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd;
          processSseDataLine(rawText.slice(lineStart, lineEnd), state);
          if (state.sawDone || nlIdx === -1) break;
          lineStart = nlIdx + 1;
        }
        assertCompleteSseContent(state, useResponseFormat);
        return { rawContent: state.accumulated, latencyMs };
      }

      const rawContent = parseJsonCompletionBody(rawText, useResponseFormat);
      options.onContentChunk?.(rawContent, rawContent);
      if (options.onPartialVerbatim) {
        const v = extractStreamingVerbatimHeard(rawContent);
        if (v.text.trim().length > 0) options.onPartialVerbatim(v.text);
      }
      return { rawContent, latencyMs };
    } catch (err) {
      if (externalSignal?.aborted) {
        return {
          rawContent: state.accumulated,
          latencyMs: Math.max(1, Math.round(performance.now() - t0)),
          aborted: true,
        };
      }
      throw err;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      budget.clear();
    }
  }

  async testConnection(settings: AppSettings): Promise<TestConnectionResultPayload> {
    const t0 = performance.now();
    const url = normalizeCompletionsUrl(settings.baseUrl);
    const model = settings.liveModel.trim();
    if (!url) {
      return { ok: false, latencyMs: 0, model, error: 'Enter a valid server address.' };
    }
    if (!model) {
      return { ok: false, latencyMs: 0, model: '', error: 'Enter a fast note mode name.' };
    }

    try {
      // A health probe must not be reshaped by the user's thinking preference.
      const healthSettings = { ...settings, thinkingEffortMode: 'model-default' as const };
      const result = await this.executeWithFormatFallback(
        url,
        healthSettings,
        model,
        (_withFormat, withReasoning) => ({
          model,
          ...defaultAutoReasoningPayload(model, withReasoning),
          messages: [{ role: 'user', content: 'Reply with only the word OK' }],
        }),
        { useResponseFormat: false, timeouts: this.timeouts.health },
      );
      return { ok: true, latencyMs: result.latencyMs, model, error: null };
    } catch (err) {
      const msg = isPcAiError(err)
        ? err.message
        : isAbortLikeError(err)
          ? 'Server took too long to respond.'
          : CANONICAL_NETWORK_ERROR;
      return {
        ok: false,
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
        model,
        error: msg,
      };
    }
  }

  async completeAudioChunk(
    settings: AppSettings,
    systemPrompt: string,
    userContext: string,
    wavBytes: Uint8Array,
    onPartialVerbatim?: (text: string) => void,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }
    const model = settings.liveModel.trim();
    if (!model) {
      throw new PcAiError('config', 'Enter a fast note mode name.', { retryable: false });
    }
    if (isEmptyOrHeaderOnlyWav(wavBytes)) {
      throw new Error('Recorded audio clip was empty.');
    }
    if (!hasAudibleSpeechInWav(wavBytes)) {
      return {
        rawContent: '{"verbatim_heard":"","no_lecture_content":true,"ops":[]}',
        latencyMs: 0,
      };
    }
    const b64 = uint8ToBase64(wavBytes);

    return this.executeStreamingWithFallback(
      url,
      settings,
      (withFormat, withStream, withReasoning) => ({
        model,
        temperature: 0.1,
        ...(withStream ? { stream: true } : {}),
        ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
        ...defaultAutoReasoningPayload(model, withReasoning),
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userContext },
              {
                type: 'input_audio',
                input_audio: {
                  data: b64,
                  format: 'wav',
                },
              },
            ],
          },
        ],
      }),
      {
        model,
        useResponseFormat: true,
        timeouts: this.timeouts.live,
        onPartialVerbatim,
      },
    );
  }

  async consolidateDrafts(
    settings: AppSettings,
    systemPrompt: string,
    draftsJson: string,
    modelOverride?: { primary: string; fallback: string },
    onStreamEvent?: (ev: ConsolidateStreamEvent) => void,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }
    const baseModel = settings.consolidatorModel.trim() || settings.liveModel.trim();
    const primary = modelOverride?.primary?.trim() || baseModel;
    const fallback = modelOverride?.fallback?.trim() || baseModel;
    if (!primary) {
      throw new PcAiError('config', 'Enter a deep summary mode name.', { retryable: false });
    }

    const runWithModel = (chosenModel: string) =>
      this.executeStreamingWithFallback(
        url,
        settings,
        (withFormat, withStream, withReasoning) => ({
          model: chosenModel,
          temperature: 0.1,
          ...(withStream ? { stream: true } : {}),
          ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
          ...defaultAutoReasoningPayload(chosenModel, withReasoning),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: draftsJson },
          ],
        }),
        {
          model: chosenModel,
          useResponseFormat: true,
          timeouts: this.timeouts.consolidate,
          onReasoningChunk: onStreamEvent
            ? (_piece, totalThinkingChars) => {
                onStreamEvent({ phase: 'thinking', chars: totalThinkingChars });
              }
            : undefined,
          onContentChunk: onStreamEvent
            ? (_piece, accumulated) => {
                onStreamEvent({ phase: 'content', chars: accumulated.length });
              }
            : undefined,
        },
      );

    try {
      return await runWithModel(primary);
    } catch (err) {
      if (primary !== fallback) {
        if (isPcAiError(err)) {
          if (
            err.kind === 'not_found' ||
            err.kind === 'bad_request' ||
            err.kind === 'empty_response' ||
            err.kind === 'quota_exhausted'
          ) {
            return runWithModel(fallback);
          }
        } else {
          const msg = err instanceof Error ? err.message : '';
          if (/not found|unexpected response/i.test(msg)) {
            return runWithModel(fallback);
          }
        }
      }
      throw err;
    }
  }

  async askLectureQuestion(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
    onStreamEvent?: (ev: AskStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ answerMd: string; latencyMs: number; aborted?: boolean }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }
    const model = settings.consolidatorModel.trim() || settings.liveModel.trim();
    if (!model) {
      throw new PcAiError('config', 'Enter a fast note mode name.', { retryable: false });
    }
    if (signal?.aborted) {
      return { answerMd: '', latencyMs: 1, aborted: true };
    }

    let emittedContent = false;
    const thinkFilter = onStreamEvent ? createIncrementalThinkFilter() : null;
    try {
      const result = await this.executeStreamingWithFallback(
        url,
        settings,
        (_withFormat, withStream, withReasoning) => ({
          model,
          temperature: 0.25,
          ...(withStream ? { stream: true } : {}),
          ...defaultAutoReasoningPayload(model, withReasoning),
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
        {
          model,
          useResponseFormat: false,
          timeouts: this.timeouts.ask,
          externalSignal: signal,
          onReasoningChunk: onStreamEvent
            ? () => {
                if (!emittedContent) {
                  onStreamEvent({ phase: 'thinking', text: '' });
                }
              }
            : undefined,
          onContentChunk:
            onStreamEvent && thinkFilter
              ? (piece) => {
                  const { visible, inThink } = thinkFilter.push(piece);
                  if (inThink) {
                    if (!emittedContent) {
                      onStreamEvent({ phase: 'thinking', text: '' });
                    }
                    return;
                  }
                  const trimmed = visible.trimStart();
                  if (trimmed.length > 0) {
                    emittedContent = true;
                    onStreamEvent({ phase: 'content', text: trimmed });
                  }
                }
              : undefined,
        },
      );
      const answerMd = cleanTutorAnswer(result.rawContent);
      if (result.aborted || signal?.aborted) {
        return { answerMd, latencyMs: result.latencyMs, aborted: true };
      }
      if (!answerMd) {
        throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
          retryable: true,
        });
      }
      return { answerMd, latencyMs: result.latencyMs };
    } catch (err) {
      if (signal?.aborted) {
        return { answerMd: '', latencyMs: 1, aborted: true };
      }
      if (isPcAiError(err)) throw err;
      if (isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError('network', CANONICAL_NETWORK_ERROR, { retryable: true, cause: err });
    }
  }

  private resolveVisionTimeoutMs(request: VisualGroundingRequestInput): number {
    if (request.isZoomRefine === true) {
      return this.visionTimeouts.zoomMs;
    }
    return request.mode === 'triage'
      ? this.visionTimeouts.triageMs
      : this.visionTimeouts.groundMs;
  }

  private async executeNativeGeminiVision(params: {
    nativeGeminiUrl: string;
    settings: AppSettings;
    model: string;
    mode: VisualGroundingMode;
    systemText: string;
    contextJson: string;
    validatedFrames: readonly PreparedVisionFrame[];
    controller: AbortController;
    deadlineAt: number;
  }): Promise<string> {
    const {
      nativeGeminiUrl,
      settings,
      model,
      mode,
      systemText,
      contextJson,
      validatedFrames,
      controller,
      deadlineAt,
    } = params;
    // Never attach Cloudflare Access service tokens to Google's public Gemini endpoint.
    const headers = this.buildRequestHeaders(nativeGeminiUrl, settings, {
      accept: 'application/json',
      authScheme: 'x-goog-api-key',
      includeCfAccess: false,
    });

    const parts: Array<Record<string, unknown>> = [{ text: contextJson }];
    for (const frame of validatedFrames) {
      parts.push({
        inline_data: {
          mime_type: frame.mimeType,
          data: frame.base64,
        },
      });
    }

    const responseSchema =
      mode === 'triage' ? BYOK_VISION_TRIAGE_SCHEMA : BYOK_VISION_GROUNDING_SCHEMA;
    const thinkingConfig = resolveNativeGeminiVisionThinkingConfig(model);
    const buildGeminiPayload = (
      includeThinkingConfig: boolean,
      includeSchema: boolean,
    ): Record<string, unknown> => ({
      system_instruction: { parts: [{ text: systemText }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        ...(includeSchema ? { responseSchema } : {}),
        ...(includeThinkingConfig && thinkingConfig ? { thinkingConfig } : {}),
      },
    });

    let includeThinkingConfig = thinkingConfig !== null;
    let includeSchema = true;
    let res = await this.sendRawVisionWithTimeout(
      nativeGeminiUrl,
      headers,
      buildGeminiPayload(includeThinkingConfig, includeSchema),
      controller,
      deadlineAt,
    );
    let bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);

    for (let attempt = 0; attempt < 2 && (res.status === 400 || res.status === 422); attempt += 1) {
      const rejectThinking = includeThinkingConfig && REASONING_REJECT_RE.test(bodyText);
      const rejectSchema = includeSchema && /responseSchema|response_schema/i.test(bodyText);
      if (!rejectThinking && !rejectSchema) break;
      if (rejectThinking) includeThinkingConfig = false;
      if (rejectSchema) includeSchema = false;
      res = await this.sendRawVisionWithTimeout(
        nativeGeminiUrl,
        headers,
        buildGeminiPayload(includeThinkingConfig, includeSchema),
        controller,
        deadlineAt,
      );
      bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
    }

    if (res.status < 200 || res.status >= 300) {
      throw classifyHttpErrorPayload(res.status, bodyText, res.headers?.get?.('retry-after'));
    }
    return extractNativeGeminiText(bodyText);
  }

  private async executeOpenAiVision(params: {
    targetUrl: string;
    settings: AppSettings;
    model: string;
    systemText: string;
    contextJson: string;
    validatedFrames: readonly PreparedVisionFrame[];
    controller: AbortController;
    deadlineAt: number;
  }): Promise<string> {
    const {
      targetUrl,
      settings,
      model,
      systemText,
      contextJson,
      validatedFrames,
      controller,
      deadlineAt,
    } = params;
    const headers = this.buildRequestHeaders(targetUrl, settings, {
      accept: 'application/json',
      authScheme: 'bearer',
      includeCfAccess: !isGoogleOpenAiUrl(targetUrl),
    });

    const userContent: Array<Record<string, unknown>> = [{ type: 'text', text: contextJson }];
    for (const frame of validatedFrames) {
      userContent.push({
        type: 'image_url',
        image_url: {
          url: `data:${frame.mimeType};base64,${frame.base64}`,
        },
      });
    }

    const googleThinkingExtra =
      isGoogleOpenAiUrl(targetUrl) || /^gemini-/i.test(model)
        ? resolveOpenAiGeminiVisionThinkingExtra(model)
        : null;

    const buildOpenAiPayload = (
      includeFormat: boolean,
      includeGoogleThinking: boolean,
    ): Record<string, unknown> => ({
      model,
      temperature: 0.1,
      ...(includeFormat ? { response_format: { type: 'json_object' } } : {}),
      ...(includeGoogleThinking && googleThinkingExtra
        ? { extra_body: { google: { thinking_config: googleThinkingExtra } } }
        : {}),
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: userContent },
      ],
    });

    let includeFormat = true;
    let includeGoogleThinking = googleThinkingExtra !== null;
    let res = await this.sendRawVisionWithTimeout(
      targetUrl,
      headers,
      buildOpenAiPayload(includeFormat, includeGoogleThinking),
      controller,
      deadlineAt,
    );
    let bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);

    for (let attempt = 0; attempt < 2 && (res.status === 400 || res.status === 422); attempt += 1) {
      const rejectFormat = includeFormat && /response_format/i.test(bodyText);
      const rejectThinking =
        includeGoogleThinking &&
        (res.status === 422 || REASONING_REJECT_RE.test(bodyText));
      if (!rejectFormat && !rejectThinking) break;
      if (rejectFormat) includeFormat = false;
      if (rejectThinking) includeGoogleThinking = false;
      res = await this.sendRawVisionWithTimeout(
        targetUrl,
        headers,
        buildOpenAiPayload(includeFormat, includeGoogleThinking),
        controller,
        deadlineAt,
      );
      bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
    }

    if (res.status < 200 || res.status >= 300) {
      throw classifyHttpErrorPayload(res.status, bodyText, res.headers?.get?.('retry-after'));
    }
    return parseJsonCompletionBody(bodyText, true);
  }

  /**
   * Executes BYOK vision triage or grounding (`'triage' | 'ground'`).
   * Strictly bypasses `withThinkingEffort(settings, payload)` and explicitly enforces
   * `thinkingBudget: 0` (native Gemini REST `thinkingConfig` + `responseSchema`, OR
   * OpenAI-compat `data:image/...;base64,...` with `extra_body.google.thinking_config`
   * and 400/422 fallback for non-thinking models).
   */
  async completeVisualGrounding(
    settings: AppSettings,
    request: VisualGroundingRequestInput,
    signal?: AbortSignal,
  ): Promise<VisualGroundingResponse> {
    if (signal?.aborted) {
      throw createTimeoutError(signal.reason);
    }
    const model =
      request.modelOverride?.trim() ||
      settings.liveModel.trim() ||
      settings.consolidatorModel.trim();
    if (!model) {
      throw new PcAiError('config', 'Enter a fast note mode name.', { retryable: false });
    }
    if (!Array.isArray(request.frames) || request.frames.length < 1 || request.frames.length > 3) {
      throw new PcAiError('bad_request', 'Invalid visual capture frames.', { retryable: false });
    }

    const validatedFrames = prepareVisionFrames(request.frames);
    const activeEntities = (request.activeEntities ?? []).slice(0, 8);
    const validEntityIds = new Set(activeEntities.map((entity) => entity.entityId));
    const pointerHintBox2d = request.pointerHintBox2d
      ? normalizeBox2d(request.pointerHintBox2d)
      : null;

    const nativeGeminiUrl = resolveNativeGeminiVisionUrl(settings.baseUrl, model);
    const openAiUrl = nativeGeminiUrl ? null : normalizeCompletionsUrl(settings.baseUrl);
    if (!nativeGeminiUrl && !openAiUrl) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }

    const systemText = buildVisionSystemPrompt(request.mode);
    const contextJson = JSON.stringify({
      mode: request.mode,
      lectureId: request.lectureId,
      frameCount: validatedFrames.length,
      framesMeta: validatedFrames.map((f, index) => ({
        index,
        capturedAtMs: f.capturedAtMs,
      })),
      cue: request.cue ?? null,
      activeEntities,
      pointerHintBox2d,
    });

    const budget = createRequestBudget(this.resolveVisionTimeoutMs(request));
    const { t0, deadlineAt, controller } = budget;
    const onExternalAbort = () => {
      controller.abort(signal?.reason ?? createTimeoutError());
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const rawText = nativeGeminiUrl
        ? await this.executeNativeGeminiVision({
            nativeGeminiUrl,
            settings,
            model,
            mode: request.mode,
            systemText,
            contextJson,
            validatedFrames,
            controller,
            deadlineAt,
          })
        : await this.executeOpenAiVision({
            targetUrl: openAiUrl!,
            settings,
            model,
            systemText,
            contextJson,
            validatedFrames,
            controller,
            deadlineAt,
          });

      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      return parseAndSanitizeVisionResponse({
        rawText,
        frameCount: validatedFrames.length,
        validEntityIds,
        model,
        latencyMs,
      });
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError('network', CANONICAL_NETWORK_ERROR, { retryable: true, cause: err });
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      budget.clear();
    }
  }

  private async sendRawVisionWithTimeout(
    targetUrl: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    controller: AbortController,
    deadlineAt: number,
  ): Promise<Response> {
    const remaining = deadlineAt - Date.now();
    const isDevProxyEligible = Boolean(
      (import.meta as { env?: { DEV?: boolean } }).env?.DEV,
    );
    const doFetch = (): Promise<Response> =>
      this.postJsonViaProxyOrDirect(targetUrl, headers, JSON.stringify(payload), controller.signal, {
        allowProxy: isDevProxyEligible && !this.visionProxyUnavailable,
        onProxy404: () => {
          this.visionProxyUnavailable = true;
        },
      });

    try {
      return await raceWithTimer(
        doFetch(),
        remaining,
        () => controller.abort(createTimeoutError()),
        (lateRes) => cancelResponseBody(lateRes),
      );
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError('network', CANONICAL_NETWORK_ERROR, { retryable: true, cause: err });
    }
  }

  async completeStructuredJson(
    settings: AppSettings,
    messages: readonly TutorChatMessage[],
    options?: Readonly<{ temperature?: number }>,
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }
    const model = settings.consolidatorModel.trim() || settings.liveModel.trim();
    if (!model) {
      throw new PcAiError('config', 'Enter a deep summary mode name.', { retryable: false });
    }
    const temperature =
      typeof options?.temperature === 'number' && Number.isFinite(options.temperature)
        ? Math.max(0, Math.min(1, options.temperature))
        : 0.2;

    return this.executeStreamingWithFallback(
      url,
      settings,
      (withFormat, withStream, withReasoning) => ({
        model,
        temperature,
        ...(withStream ? { stream: true } : {}),
        ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
        ...defaultAutoReasoningPayload(model, withReasoning),
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }),
      {
        model,
        useResponseFormat: true,
        timeouts: this.timeouts.consolidate,
      },
    );
  }
}

interface PreparedVisionFrame {
  mimeType: 'image/webp' | 'image/jpeg';
  base64: string;
  capturedAtMs: number;
}

const MAX_BYOK_VISION_FRAME_BYTES = 600 * 1024;
const NATIVE_GEMINI_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const FULL_VISION_STAGE_BOX: ScreenCaptureBox2d = [0, 0, 1000, 1000];

const BYOK_VISION_TRIAGE_SCHEMA: Record<string, unknown> = {
  type: 'OBJECT',
  properties: {
    selected_frame_index: { type: 'INTEGER' },
    is_capturable_artifact: { type: 'BOOLEAN' },
    visual_adds_value: { type: 'BOOLEAN' },
    artifact_type: {
      type: 'STRING',
      enum: [
        'question_exercise',
        'quiz_poll',
        'diagram_chart',
        'code_block',
        'math_derivation',
        'table_data',
        'slide_summary',
        'none_noise',
      ],
    },
    canonical_label: { type: 'STRING' },
    confidence: { type: 'NUMBER' },
  },
  required: [
    'selected_frame_index',
    'is_capturable_artifact',
    'visual_adds_value',
    'artifact_type',
    'canonical_label',
    'confidence',
  ],
};

const BYOK_VISION_GROUNDING_SCHEMA: Record<string, unknown> = {
  type: 'OBJECT',
  properties: {
    selected_frame_index: { type: 'INTEGER' },
    is_capturable_artifact: { type: 'BOOLEAN' },
    visual_adds_value: { type: 'BOOLEAN' },
    artifact_type: {
      type: 'STRING',
      enum: [
        'question_exercise',
        'quiz_poll',
        'diagram_chart',
        'code_block',
        'math_derivation',
        'table_data',
        'slide_summary',
        'none_noise',
      ],
    },
    entity_action: {
      type: 'STRING',
      enum: ['create_new', 'noop_duplicate', 'upgrade_inplace', 'append_revision'],
    },
    matched_entity_id: { type: 'STRING', nullable: true },
    canonical_label: { type: 'STRING' },
    content_state: {
      type: 'STRING',
      enum: ['prompt', 'partial', 'solved_annotated', 'corrected', 'reference'],
    },
    stage_box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
    target_box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
    visible_items_count: { type: 'INTEGER' },
    multi_item_disambiguation: { type: 'STRING', nullable: true },
    ocr_summary: { type: 'STRING' },
    needs_zoom_refine: { type: 'BOOLEAN' },
    confidence: { type: 'NUMBER' },
  },
  required: [
    'selected_frame_index',
    'is_capturable_artifact',
    'visual_adds_value',
    'artifact_type',
    'entity_action',
    'canonical_label',
    'content_state',
    'stage_box_2d',
    'target_box_2d',
    'visible_items_count',
    'ocr_summary',
    'needs_zoom_refine',
    'confidence',
  ],
};

function resolveNativeGeminiVisionThinkingConfig(
  model: string,
): Record<string, unknown> | null {
  const normalized = model.trim().toLowerCase().replace(/^models\//, '');
  if (/^gemini-3(?:[.-]|$)/.test(normalized)) {
    return { thinkingLevel: 'minimal' };
  }
  if (/^gemini-2\.5(?:[.-]|$)/.test(normalized)) {
    return { thinkingBudget: 0 };
  }
  return null;
}

function resolveOpenAiGeminiVisionThinkingExtra(
  model: string,
): Record<string, unknown> | null {
  const normalized = model.trim().toLowerCase().replace(/^models\//, '');
  if (/^gemini-3(?:[.-]|$)/.test(normalized)) {
    return { thinking_level: 'minimal' };
  }
  if (/^gemini-2\.5(?:[.-]|$)/.test(normalized)) {
    return { thinking_budget: 0 };
  }
  return null;
}

function resolveNativeGeminiVisionUrl(rawBaseUrl: string, model: string): string | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const host = stripTrailingChar(parsed.hostname.toLowerCase(), 0x2e);
  const cleanPath = stripTrailingChar(parsed.pathname, 0x2f);
  if (cleanPath.includes('/openai')) return null;

  const normalizedModel = model.trim().replace(/^models\//i, '');
  if (host === 'generativelanguage.googleapis.com') {
    if (cleanPath !== '' && !/^\/v\d+(?:beta\d*|alpha\d*)?$/i.test(cleanPath)) return null;
    if (!NATIVE_GEMINI_MODEL_ID_RE.test(normalizedModel)) {
      throw new PcAiError('bad_request', 'Enter a valid note mode name.', { retryable: false });
    }
    const versionPrefix = cleanPath || '/v1beta';
    return `https://generativelanguage.googleapis.com${versionPrefix}/models/${encodeURIComponent(normalizedModel)}:generateContent`;
  }

  if (host === 'aiplatform.googleapis.com') {
    if (
      cleanPath !== '' &&
      !/^\/v\d+(?:beta\d*)?(?:\/publishers\/google)?$/i.test(cleanPath)
    ) {
      return null;
    }
    if (!NATIVE_GEMINI_MODEL_ID_RE.test(normalizedModel)) {
      throw new PcAiError('bad_request', 'Enter a valid note mode name.', { retryable: false });
    }
    const basePath = cleanPath.toLowerCase().endsWith('/publishers/google')
      ? cleanPath
      : `${cleanPath || '/v1'}/publishers/google`;
    return `https://aiplatform.googleapis.com${basePath}/models/${encodeURIComponent(normalizedModel)}:generateContent`;
  }

  return null;
}

function prepareVisionFrames(
  frames: readonly VisualGroundingFrameInput[],
): PreparedVisionFrame[] {
  const out: PreparedVisionFrame[] = [];
  for (const frame of frames) {
    if (frame.mimeType !== 'image/webp' && frame.mimeType !== 'image/jpeg') {
      throw new PcAiError('bad_request', 'Unsupported image format for screen capture.', {
        retryable: false,
      });
    }
    let bytes = frame.bytes;
    let base64 = frame.base64 ? frame.base64.replace(/\s+/g, '') : '';
    if (bytes) {
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYOK_VISION_FRAME_BYTES) {
        throw new PcAiError('bad_request', 'Screen image exceeds maximum allowed size.', {
          retryable: false,
        });
      }
      base64 = uint8ToBase64(bytes);
    } else if (base64) {
      const maxEncodedChars = Math.ceil((MAX_BYOK_VISION_FRAME_BYTES * 4) / 3) + 16;
      if (base64.length > maxEncodedChars) {
        throw new PcAiError('bad_request', 'Screen image exceeds maximum allowed size.', {
          retryable: false,
        });
      }
      const decoded = decodeBase64ToBytes(base64, MAX_BYOK_VISION_FRAME_BYTES);
      if (!decoded || decoded.byteLength === 0 || decoded.byteLength > MAX_BYOK_VISION_FRAME_BYTES) {
        throw new PcAiError('bad_request', 'Screen image could not be read.', { retryable: false });
      }
      bytes = decoded;
    } else {
      throw new PcAiError('bad_request', 'Screen image data is missing.', { retryable: false });
    }

    if (!hasValidCaptureImageMagic(bytes, frame.mimeType)) {
      throw new PcAiError('bad_request', 'Screen image format is invalid.', { retryable: false });
    }
    out.push({
      mimeType: frame.mimeType,
      base64,
      capturedAtMs: Math.max(0, Math.floor(frame.capturedAtMs)),
    });
  }
  return out;
}

function buildVisionSystemPrompt(mode: VisualGroundingMode): string {
  if (mode === 'triage') {
    return [
      'Keyleaf visual triage for live meeting and video screen capture.',
      'Determine whether the screen contains a meaningful study/reference artifact (question, exercise, quiz, diagram, code, math derivation, data table, or key slide).',
      'Set visual_adds_value=false, is_capturable_artifact=false, and artifact_type="none_noise" for webcam grids, empty desktops, notification toasts, Meet/Zoom/Teams chrome, YouTube video ads, overlay ad banners, sponsor overlays, end-screen cards, homepage/feed/search/recommended video thumbnails, and comment sections.',
      'Return strict JSON only.',
    ].join('\n');
  }
  return [
    'Keyleaf visual grounding for live meeting and video screen capture.',
    'Select the clearest frame index (0-based) matching the speech cue if provided.',
    'Set visual_adds_value=false and artifact_type="none_noise" when the screen adds no study value beyond speech (webcam-only, Meet/Zoom/Teams chrome, YouTube video ads, sponsor overlays, end-screen cards, homepage/feed/search/recommendation thumbnails, or comments).',
    'Return normalized [ymin, xmin, ymax, xmax] integer coordinates on a 0..1000 scale: stage_box_2d encloses ONLY the shared presentation or video content stage, strictly excluding Meet/Zoom/Teams toolbars and participant tiles as well as YouTube UI chrome (ads/banners, top search header, recommended video sidebar, comment section, player controls/scrubber, and overlay captions); target_box_2d tightly encloses the referenced question, diagram, code, math, or table inside stage_box_2d.',
    'Only set matched_entity_id to an exact entityId present in activeEntities; otherwise null.',
    'Keep ocr_summary concise (<= 320 chars). Return strict JSON only.',
  ].join('\n');
}

function extractNativeGeminiText(rawBody: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.replace(/^\uFEFF/, ''));
  } catch {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  const root = isRecord(parsed) ? parsed : null;
  if (!root) {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  if (root.error) {
    throw classifyHttpErrorPayload(0, parsed, null);
  }
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const first = isRecord(candidates[0]) ? candidates[0] : null;
  const content = first && isRecord(first.content) ? first.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  const textParts: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && part.thought !== true && typeof part.text === 'string') {
      textParts.push(part.text);
    }
  }
  const joined = textParts.join('').trim();
  if (!joined) {
    throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
      retryable: true,
    });
  }
  return joined;
}

function stripThinkBlocksLinear(input: string): string {
  const lower = input.toLowerCase();
  if (!lower.includes('<think>')) return input;
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const openIdx = lower.indexOf('<think>', cursor);
    if (openIdx < 0) {
      parts.push(input.slice(cursor));
      break;
    }
    const closeIdx = lower.indexOf('</think>', openIdx + 7);
    if (closeIdx < 0) {
      parts.push(input.slice(cursor));
      break;
    }
    if (openIdx > cursor) {
      parts.push(input.slice(cursor, openIdx));
    }
    cursor = closeIdx + 8;
  }
  return parts.join('');
}

function stripMarkdownFenceLinear(input: string): string {
  let cleaned = input.trim();
  if (!cleaned.startsWith('```')) return cleaned;
  const firstNl = cleaned.indexOf('\n');
  cleaned = firstNl >= 0 ? cleaned.slice(firstNl + 1) : cleaned.slice(3);
  cleaned = cleaned.trimEnd();
  if (cleaned.endsWith('```')) {
    cleaned = cleaned.slice(0, -3);
  }
  return cleaned.trim();
}

function extractVisionJsonObject(rawText: string): Record<string, unknown> {
  const withoutBom = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const cleaned = stripMarkdownFenceLinear(stripThinkBlocksLinear(withoutBom));
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return {};
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function clampVisionTargetToStage(
  rawTarget: unknown,
  stageBox: ScreenCaptureBox2d,
  visibleItemsCount: number,
): { targetBox2d: ScreenCaptureBox2d; fellBackGiant: boolean } {
  const normalized = normalizeBox2d(rawTarget);
  if (!normalized) {
    return { targetBox2d: [...stageBox], fellBackGiant: false };
  }
  const rawArea = Math.max(1, (normalized[2] - normalized[0]) * (normalized[3] - normalized[1]));
  const y0 = Math.max(normalized[0], stageBox[0]);
  const x0 = Math.max(normalized[1], stageBox[1]);
  const y1 = Math.min(normalized[2], stageBox[2]);
  const x1 = Math.min(normalized[3], stageBox[3]);
  if (y0 >= y1 || x0 >= x1) {
    return { targetBox2d: [...stageBox], fellBackGiant: false };
  }
  const interArea = (y1 - y0) * (x1 - x0);
  if (interArea / rawArea < 0.5) {
    return { targetBox2d: [...stageBox], fellBackGiant: false };
  }
  const w = x1 - x0;
  const h = y1 - y0;
  const aspect = h > 0 ? w / h : 0;
  if (w < 60 || h < 35 || aspect < 0.12 || aspect > 9.0) {
    return { targetBox2d: [...stageBox], fellBackGiant: false };
  }
  const stageArea = Math.max(1, (stageBox[2] - stageBox[0]) * (stageBox[3] - stageBox[1]));
  if (visibleItemsCount >= 2 && interArea / stageArea > 0.92) {
    return { targetBox2d: [...stageBox], fellBackGiant: true };
  }
  return { targetBox2d: [y0, x0, y1, x1], fellBackGiant: false };
}

function resolveVisionArtifactDecision(parsed: Record<string, unknown>): {
  visualAddsValue: boolean;
  artifactType: ScreenCaptureVlmArtifactType;
} {
  const rawVisualAddsValue = parsed.visual_adds_value ?? parsed.visualAddsValue;
  const rawIsCapturable = parsed.is_capturable_artifact ?? parsed.isCapturableArtifact;
  const rawArtifact = parsed.artifact_type ?? parsed.artifactType;

  let visualAddsValue = false;
  if (rawVisualAddsValue === false || rawIsCapturable === false || rawArtifact === 'none_noise') {
    return { visualAddsValue: false, artifactType: 'none_noise' };
  }
  if (typeof rawVisualAddsValue === 'boolean') {
    visualAddsValue = rawVisualAddsValue;
  } else if (typeof rawIsCapturable === 'boolean') {
    visualAddsValue = rawIsCapturable;
  }

  if (
    visualAddsValue &&
    typeof rawArtifact === 'string' &&
    VALID_SCREEN_CAPTURE_ARTIFACT_TYPES.has(rawArtifact as ScreenCaptureArtifactType)
  ) {
    return { visualAddsValue: true, artifactType: rawArtifact as ScreenCaptureArtifactType };
  }
  return { visualAddsValue: false, artifactType: 'none_noise' };
}

function resolveVisionEntityAction(
  visualAddsValue: boolean,
  rawAction: unknown,
  matchedEntityId: string | null,
): VisualGroundingEntityAction {
  if (!visualAddsValue) return 'noop_duplicate';
  let entityAction: VisualGroundingEntityAction = 'create_new';
  if (
    typeof rawAction === 'string' &&
    VALID_VISUAL_GROUNDING_ENTITY_ACTIONS.has(rawAction as VisualGroundingEntityAction)
  ) {
    entityAction = rawAction as VisualGroundingEntityAction;
  }
  if (
    (entityAction === 'upgrade_inplace' || entityAction === 'append_revision') &&
    matchedEntityId === null
  ) {
    return 'create_new';
  }
  return entityAction;
}

function resolveVisionVisibleItemsCount(rawCount: unknown, visualAddsValue: boolean): number {
  if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0) {
    return Math.min(50, Math.floor(rawCount));
  }
  return visualAddsValue ? 1 : 0;
}

function parseAndSanitizeVisionResponse(params: {
  rawText: string;
  frameCount: number;
  validEntityIds: ReadonlySet<string>;
  model: string;
  latencyMs: number;
}): VisualGroundingResponse {
  const parsed = extractVisionJsonObject(params.rawText);

  const rawIdx = parsed.selected_frame_index ?? parsed.selectedFrameIndex;
  const selectedFrameIndex =
    typeof rawIdx === 'number' && Number.isFinite(rawIdx)
      ? Math.max(0, Math.min(params.frameCount - 1, Math.floor(rawIdx)))
      : 0;

  const { visualAddsValue, artifactType } = resolveVisionArtifactDecision(parsed);

  const rawMatched = parsed.matched_entity_id ?? parsed.matchedEntityId;
  const matchedEntityId =
    visualAddsValue && typeof rawMatched === 'string' && params.validEntityIds.has(rawMatched)
      ? rawMatched
      : null;

  const entityAction = resolveVisionEntityAction(
    visualAddsValue,
    parsed.entity_action ?? parsed.entityAction,
    matchedEntityId,
  );

  const rawState = parsed.content_state ?? parsed.contentState;
  const contentState: ScreenCaptureRevisionState =
    typeof rawState === 'string' &&
    VALID_SCREEN_CAPTURE_REVISION_STATES.has(rawState as ScreenCaptureRevisionState)
      ? (rawState as ScreenCaptureRevisionState)
      : 'reference';

  const visibleItemsCount = resolveVisionVisibleItemsCount(
    parsed.visible_items_count ?? parsed.visibleItemsCount,
    visualAddsValue,
  );

  const parsedStage = normalizeBox2d(parsed.stage_box_2d ?? parsed.stageBox2d);
  const stageBox2d: ScreenCaptureBox2d =
    parsedStage && parsedStage[2] - parsedStage[0] >= 60 && parsedStage[3] - parsedStage[1] >= 60
      ? parsedStage
      : [...FULL_VISION_STAGE_BOX];

  const { targetBox2d, fellBackGiant } = clampVisionTargetToStage(
    parsed.target_box_2d ?? parsed.targetBox2d,
    stageBox2d,
    visibleItemsCount,
  );

  const rawLabel = parsed.canonical_label ?? parsed.canonicalLabel;
  const canonicalLabel =
    typeof rawLabel === 'string'
      ? sanitizeCaptureInlineText(rawLabel, SCREEN_CAPTURE_MAX_TITLE_CHARS)
      : '';

  const rawOcr = parsed.ocr_summary ?? parsed.ocrSummary;
  const ocrSummary =
    typeof rawOcr === 'string'
      ? sanitizeCaptureInlineText(rawOcr, SCREEN_CAPTURE_MAX_OCR_SUMMARY_CHARS)
      : '';

  const rawDisambig = parsed.multi_item_disambiguation ?? parsed.multiItemDisambiguation;
  const cleanDisambig =
    typeof rawDisambig === 'string' ? sanitizeCaptureInlineText(rawDisambig, 160) : '';
  const multiItemDisambiguation = cleanDisambig.length > 0 ? cleanDisambig : null;

  const rawZoom = parsed.needs_zoom_refine ?? parsed.needsZoomRefine;
  const needsZoomRefine = rawZoom === true || fellBackGiant;

  const rawConf = parsed.confidence;
  const confidence =
    typeof rawConf === 'number' && Number.isFinite(rawConf)
      ? Math.max(0, Math.min(1, rawConf))
      : 0;

  return {
    selectedFrameIndex,
    isCapturableArtifact: visualAddsValue,
    visualAddsValue,
    artifactType,
    entityAction,
    matchedEntityId,
    canonicalLabel: canonicalLabel || 'Captured screen',
    contentState,
    stageBox2d: visualAddsValue ? stageBox2d : null,
    targetBox2d: visualAddsValue ? targetBox2d : null,
    visibleItemsCount,
    multiItemDisambiguation,
    ocrSummary,
    needsZoomRefine,
    confidence,
    model: params.model,
    latencyMs: params.latencyMs,
  };
}
