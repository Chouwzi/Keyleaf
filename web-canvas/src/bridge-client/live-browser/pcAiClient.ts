import type { AppSettings, TestConnectionResultPayload } from '../types';
import { extractStreamingVerbatimHeard } from './pcAiPipeline';
import { cleanTutorAnswer, type TutorChatMessage } from './pcTutorChat';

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

const REASONING_REJECT_RE =
  /reasoning_effort|thinking_(?:level|budget|config)|(?:does not support|not supported|unsupported|invalid)[^.\n]{0,40}\b(?:reasoning|thinking)\b|\b(?:reasoning|thinking)\b[^.\n]{0,40}(?:not supported|unsupported|disabled|invalid)/i;

const EXPLICIT_EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh)$/i;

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

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = cleanPath;
  } else if (
    parsed.hostname.toLowerCase() === 'generativelanguage.googleapis.com' &&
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

function isGoogleOpenAiUrl(targetUrl: string): boolean {
  try {
    return new URL(targetUrl).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function reasoningCacheKey(targetUrl: string, model: string): string {
  try {
    return `${new URL(targetUrl).origin}::${model.trim()}`;
  } catch {
    return `${targetUrl}::${model.trim()}`;
  }
}

function parseDurationStringMs(raw: string): number | null {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)$/i);
  if (!match) return null;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2]!.toLowerCase();
  return Math.ceil(unit === 'ms' ? value : value * 1000);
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
      if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs * 1000);
    } else {
      const durMs = parseDurationStringMs(trimmed);
      if (durMs !== null) return durMs;
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        const diff = dateMs - effectiveNowMs;
        if (diff > 0) return Math.ceil(diff);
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
          return Math.ceil(unit === 'ms' ? val : val * 1000);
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
          /\blimit:\s*0\b|per\s*day|daily\s+(?:limit|quota)/i.test(v.description)
        ) {
          return true;
        }
      }
    }
  }

  const errCode = typeof errObj?.code === 'string' ? errObj.code.toLowerCase() : '';
  const errType = typeof errObj?.type === 'string' ? errObj.type.toLowerCase() : '';
  if (errCode === 'insufficient_quota' || errType === 'insufficient_quota') return true;
  if (/\blimit:\s*0\b|per\s*day|daily\s+(?:limit|quota)|insufficient_quota/i.test(errMessage)) {
    return true;
  }
  return false;
}

export function classifyHttpErrorPayload(
  status: number,
  bodyTextOrJson?: string | unknown,
  retryAfterHeader?: string | null,
): PcAiError {
  const { root, errObj, rawText } = unwrapErrorPayload(bodyTextOrJson);

  let effectiveStatus = status;
  if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
    if (
      typeof errObj?.code === 'number' &&
      errObj.code >= 400 &&
      errObj.code < 600
    ) {
      effectiveStatus = errObj.code;
    } else if (typeof errObj?.status === 'string') {
      const mapped = GRPC_STATUS_TO_HTTP[errObj.status.toUpperCase()];
      if (mapped !== undefined) effectiveStatus = mapped;
    }
    if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
      if (typeof errObj?.code === 'string') {
        const mapped = STRING_ERROR_CODE_TO_HTTP[errObj.code.trim().toLowerCase()];
        if (mapped !== undefined) effectiveStatus = mapped;
      }
    }
    if (!Number.isFinite(effectiveStatus) || effectiveStatus < 400) {
      if (typeof errObj?.type === 'string') {
        const mapped = STRING_ERROR_CODE_TO_HTTP[errObj.type.trim().toLowerCase()];
        if (mapped !== undefined) effectiveStatus = mapped;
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

function raceWithTimer<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  if (timeoutMs <= 0) {
    onTimeout();
    void promise.catch(() => {});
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
        if (settled) return;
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

function isEmptyOrTrivialResponse(rawContent: string, useResponseFormat: boolean): boolean {
  const trimmed = rawContent.trim();
  if (!trimmed) return true;
  if (useResponseFormat && /^\{\s*\}$/.test(trimmed)) return true;
  return false;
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
    state.thinkingChars += reasoningPiece.length;
    state.onReasoningChunk?.(reasoningPiece, state.thinkingChars);
  }

  const piece = extractMessageContentText(delta?.content);
  if (!piece) return sawActivity;

  sawActivity = true;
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
  ): Promise<{ answerMd: string; latencyMs: number }>;
}

export class PcAiClient implements PcAiClientLike {
  private readonly fetchImpl: typeof fetch;
  private readonly timeouts: PcAiTimeouts;
  private readonly unsupportedReasoningModels = new Set<string>();

  constructor(options: { fetchImpl?: typeof fetch; timeouts?: PcAiTimeoutsOverrides } = {}) {
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.timeouts = {
      health: { ...DEFAULT_PC_AI_TIMEOUTS.health, ...options.timeouts?.health },
      live: { ...DEFAULT_PC_AI_TIMEOUTS.live, ...options.timeouts?.live },
      consolidate: { ...DEFAULT_PC_AI_TIMEOUTS.consolidate, ...options.timeouts?.consolidate },
      ask: { ...DEFAULT_PC_AI_TIMEOUTS.ask, ...options.timeouts?.ask },
    };
  }

  private shouldAttachLowReasoningEffort(targetUrl: string, model: string): boolean {
    if (!isGoogleOpenAiUrl(targetUrl)) return false;
    const trimmedModel = model.trim();
    if (!trimmedModel || EXPLICIT_EFFORT_SUFFIX_RE.test(trimmedModel)) return false;
    return !this.unsupportedReasoningModels.has(reasoningCacheKey(targetUrl, trimmedModel));
  }

  private async sendViaProxyOrDirect(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
    acceptStream: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: acceptStream ? 'text/event-stream, application/json' : 'application/json',
    };
    if (settings.apiKey.trim()) {
      headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
    }
    if (settings.cfAccessClientId.trim()) {
      headers['CF-Access-Client-Id'] = settings.cfAccessClientId.trim();
    }
    if (settings.cfAccessClientSecret.trim()) {
      headers['CF-Access-Client-Secret'] = settings.cfAccessClientSecret.trim();
    }

    const bodyStr = JSON.stringify(payload);

    if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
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
        throw createTimeoutError();
      }
      if (
        proxyRes &&
        (proxyRes.status !== 404 || proxyRes.headers?.get?.('x-keyleaf-proxy') === '1')
      ) {
        return proxyRes;
      }
    }

    if (signal.aborted) {
      throw createTimeoutError();
    }

    return this.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal,
    });
  }

  private async sendWithHeaderTimeout(
    targetUrl: string,
    settings: AppSettings,
    payload: Record<string, unknown>,
    acceptStream: boolean,
    controller: AbortController,
    headerMs: number,
    deadlineAt: number,
  ): Promise<Response> {
    const remaining = deadlineAt - Date.now();
    const waitMs = Math.min(headerMs, remaining);
    try {
      return await raceWithTimer(
        this.sendViaProxyOrDirect(targetUrl, settings, payload, acceptStream, controller.signal),
        waitMs,
        () => controller.abort(createTimeoutError()),
      );
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError(
        'network',
        'Could not reach server. Check the server address or Wi-Fi.',
        { retryable: true, cause: err },
      );
    }
  }

  private async readBodyTextWithTimeout(
    res: Response,
    controller: AbortController,
    deadlineAt: number,
  ): Promise<string> {
    const remaining = deadlineAt - Date.now();
    try {
      return await raceWithTimer(res.text(), remaining, () =>
        controller.abort(createTimeoutError()),
      );
    } catch (err) {
      if (isPcAiError(err)) throw err;
      if (controller.signal.aborted || isAbortLikeError(err)) {
        throw createTimeoutError(err);
      }
      throw new PcAiError(
        'network',
        'Could not reach server. Check the server address or Wi-Fi.',
        { retryable: true, cause: err },
      );
    }
  }

  private async executeWithFormatFallback(
    targetUrl: string,
    settings: AppSettings,
    model: string,
    buildPayload: (withJsonFormat: boolean, withReasoning: boolean) => Record<string, unknown>,
    options: { useResponseFormat?: boolean; timeouts: { headerMs: number; totalMs: number } },
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const t0 = performance.now();
    const deadlineAt = Date.now() + options.timeouts.totalMs;
    const controller = new AbortController();
    const totalTimer = setTimeout(() => {
      controller.abort(createTimeoutError());
    }, options.timeouts.totalMs);

    try {
      let withFormat = options.useResponseFormat ?? false;
      let withReasoning = this.shouldAttachLowReasoningEffort(targetUrl, model);
      let res = await this.sendWithHeaderTimeout(
        targetUrl,
        settings,
        buildPayload(withFormat, withReasoning),
        false,
        controller,
        options.timeouts.headerMs,
        deadlineAt,
      );
      let bodyText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);

      for (let attempt = 0; attempt < 2 && res.status === 400; attempt += 1) {
        const rejectFormat = withFormat && /response_format/i.test(bodyText);
        const rejectReasoning = withReasoning && REASONING_REJECT_RE.test(bodyText);
        if (!rejectFormat && !rejectReasoning) break;
        if (rejectFormat) withFormat = false;
        if (rejectReasoning) {
          this.unsupportedReasoningModels.add(reasoningCacheKey(targetUrl, model));
          withReasoning = false;
        }
        res = await this.sendWithHeaderTimeout(
          targetUrl,
          settings,
          buildPayload(withFormat, withReasoning),
          false,
          controller,
          options.timeouts.headerMs,
          deadlineAt,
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
      clearTimeout(totalTimer);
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
  ): Promise<{ rawContent: string; latencyMs: number }> {
    const t0 = performance.now();
    const deadlineAt = Date.now() + options.timeouts.totalMs;
    const controller = new AbortController();
    const totalTimer = setTimeout(() => {
      controller.abort(createTimeoutError());
    }, options.timeouts.totalMs);

    const useResponseFormat = options.useResponseFormat ?? true;

    try {
      let withFormat = useResponseFormat;
      let withStream = true;
      let withReasoning = this.shouldAttachLowReasoningEffort(targetUrl, options.model);

      let res = await this.sendWithHeaderTimeout(
        targetUrl,
        settings,
        buildPayload(withFormat, withStream, withReasoning),
        withStream,
        controller,
        options.timeouts.headerMs,
        deadlineAt,
      );

      let lastErrText: string | null = null;
      let strippedAnyCapability = false;

      for (let attempt = 0; attempt < 3 && res.status === 400; attempt += 1) {
        lastErrText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
        const rejectFormat = withFormat && /response_format/i.test(lastErrText);
        const rejectStream = withStream && /stream|sse/i.test(lastErrText);
        const rejectReasoning = withReasoning && REASONING_REJECT_RE.test(lastErrText);

        if (rejectFormat || rejectStream || rejectReasoning) {
          strippedAnyCapability = true;
          if (rejectFormat) withFormat = false;
          if (rejectStream) withStream = false;
          if (rejectReasoning) {
            this.unsupportedReasoningModels.add(reasoningCacheKey(targetUrl, options.model));
            withReasoning = false;
          }
        } else if (strippedAnyCapability && (withFormat || withStream || withReasoning)) {
          withFormat = false;
          withStream = false;
          withReasoning = false;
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
        );
        lastErrText = null;
      }

      if (res.status < 200 || res.status >= 300) {
        const errText =
          lastErrText ?? (await this.readBodyTextWithTimeout(res, controller, deadlineAt));
        throw classifyHttpErrorPayload(res.status, errText, res.headers?.get?.('retry-after'));
      }

      const contentType = res.headers?.get?.('content-type') ?? '';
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

      if (
        /text\/event-stream/i.test(contentType) &&
        res.body &&
        typeof res.body.getReader === 'function'
      ) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let lineBuf = '';
        let streamDone = false;
        let lastActivityAt = Date.now();
        try {
          while (true) {
            const now = Date.now();
            const waitMs = Math.min(lastActivityAt + options.timeouts.idleMs - now, deadlineAt - now);
            let readResult: ReadableStreamReadResult<Uint8Array>;
            try {
              readResult = await raceWithTimer(reader.read(), waitMs, () => {
                controller.abort(createTimeoutError());
              });
            } catch (err) {
              if (isPcAiError(err)) throw err;
              if (controller.signal.aborted || isAbortLikeError(err)) {
                throw createTimeoutError(err);
              }
              throw new PcAiError(
                'network',
                'Could not reach server. Check the server address or Wi-Fi.',
                { retryable: true, cause: err },
              );
            }
            const { value, done } = readResult;
            if (done) {
              streamDone = true;
            }
            lineBuf += done ? decoder.decode() : decoder.decode(value, { stream: true });
            const lines = lineBuf.split(/\r?\n/);
            lineBuf = done ? '' : (lines.pop() ?? '');
            let chunkHadActivity = false;
            for (const line of lines) {
              if (processSseDataLine(line, state)) {
                chunkHadActivity = true;
              }
              if (state.sawDone) break;
            }
            if (chunkHadActivity || (!done && lineBuf.trim().length > 0)) {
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
        if (isEmptyOrTrivialResponse(state.accumulated, useResponseFormat)) {
          throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
            retryable: true,
          });
        }
        return { rawContent: state.accumulated, latencyMs };
      }

      const rawText = await this.readBodyTextWithTimeout(res, controller, deadlineAt);
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      if (
        /text\/event-stream/i.test(contentType) ||
        /^\s*\uFEFF?data:\s*(\{|\[|\[DONE\])/m.test(rawText)
      ) {
        for (const line of rawText.split(/\r?\n/)) {
          processSseDataLine(line, state);
          if (state.sawDone) break;
        }
        if (isEmptyOrTrivialResponse(state.accumulated, useResponseFormat)) {
          throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
            retryable: true,
          });
        }
        return { rawContent: state.accumulated, latencyMs };
      }

      const rawContent = parseJsonCompletionBody(rawText, useResponseFormat);
      options.onContentChunk?.(rawContent, rawContent);
      if (options.onPartialVerbatim) {
        const v = extractStreamingVerbatimHeard(rawContent);
        if (v.text.trim().length > 0) options.onPartialVerbatim(v.text);
      }
      return { rawContent, latencyMs };
    } finally {
      clearTimeout(totalTimer);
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
      const result = await this.executeWithFormatFallback(
        url,
        settings,
        model,
        (_withFormat, withReasoning) => ({
          model,
          ...(withReasoning ? { reasoning_effort: 'low' } : {}),
          messages: [{ role: 'user', content: 'Reply with only the word OK' }],
        }),
        { useResponseFormat: false, timeouts: this.timeouts.health },
      );
      return { ok: true, latencyMs: result.latencyMs, model, error: null };
    } catch (err) {
      const msg = isPcAiError(err)
        ? err.message
        : err instanceof Error &&
            !err.message.includes('Failed to fetch') &&
            !err.message.includes('Load failed')
          ? err.message
          : 'Could not reach server. Check the server address or Wi-Fi.';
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
    const b64 = uint8ToBase64(wavBytes);

    return this.executeStreamingWithFallback(
      url,
      settings,
      (withFormat, withStream, withReasoning) => ({
        model,
        temperature: 0.2,
        ...(withStream ? { stream: true } : {}),
        ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
        ...(withReasoning ? { reasoning_effort: 'low' } : {}),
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
          temperature: 0.2,
          ...(withStream ? { stream: true } : {}),
          ...(withFormat ? { response_format: { type: 'json_object' } } : {}),
          ...(withReasoning ? { reasoning_effort: 'low' } : {}),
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
  ): Promise<{ answerMd: string; latencyMs: number }> {
    const url = normalizeCompletionsUrl(settings.baseUrl);
    if (!url) {
      throw new PcAiError('config', 'Enter a valid server address.', { retryable: false });
    }
    const model = settings.consolidatorModel.trim() || settings.liveModel.trim();
    if (!model) {
      throw new PcAiError('config', 'Enter a fast note mode name.', { retryable: false });
    }

    let emittedContent = false;
    try {
      const result = await this.executeStreamingWithFallback(
        url,
        settings,
        (_withFormat, withStream, withReasoning) => ({
          model,
          temperature: 0.25,
          ...(withStream ? { stream: true } : {}),
          ...(withReasoning ? { reasoning_effort: 'low' } : {}),
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
        }),
        {
          model,
          useResponseFormat: false,
          timeouts: this.timeouts.ask,
          onReasoningChunk: onStreamEvent
            ? () => {
                if (!emittedContent) {
                  onStreamEvent({ phase: 'thinking', text: '' });
                }
              }
            : undefined,
          onContentChunk: onStreamEvent
            ? (_piece, accumulated) => {
                const stripped = accumulated.replace(/<think>[\s\S]*?<\/think>/gi, '');
                if (/<think>/i.test(stripped)) {
                  if (!emittedContent) {
                    onStreamEvent({ phase: 'thinking', text: '' });
                  }
                  return;
                }
                const visible = stripped.trimStart();
                if (visible.length > 0) {
                  emittedContent = true;
                  onStreamEvent({ phase: 'content', text: visible });
                }
              }
            : undefined,
        },
      );
      const answerMd = cleanTutorAnswer(result.rawContent);
      if (!answerMd) {
        throw new PcAiError('empty_response', 'Server returned an unexpected response.', {
          retryable: true,
        });
      }
      return { answerMd, latencyMs: result.latencyMs };
    } catch (err) {
      if (isPcAiError(err)) throw err;
      const plain =
        err instanceof Error &&
        !err.message.includes('Failed to fetch') &&
        !err.message.includes('Load failed')
          ? err.message
          : 'Could not reach server. Check the server address or Wi-Fi.';
      throw new PcAiError('network', plain, { retryable: true, cause: err });
    }
  }
}
