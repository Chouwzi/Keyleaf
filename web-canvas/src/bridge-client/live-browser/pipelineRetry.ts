import type { HostErrorCode } from '../hostLink';
import type { AppSettings, NoteBlock } from '../types';
import { isPcAiError, type PcAiErrorKind } from './pcAiClient';

export type PipelineErrorKind = PcAiErrorKind | 'empty_clip';

export interface ClassifiedPipelineError {
  readonly kind: PipelineErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly userMessage: string;
  readonly openSettingsSuggested: boolean;
  readonly hostErrorCode: HostErrorCode;
}

export type RetryBackoffDecision =
  | { readonly delayMs: number; readonly deferToCooldownMs?: undefined }
  | { readonly deferToCooldownMs: number; readonly delayMs?: undefined };

export interface CancelableSleeper {
  sleep: (ms: number) => Promise<void>;
  cancel: () => void;
  wake: () => void;
}

const DEFAULT_USER_MESSAGE_BY_KIND: Record<PcAiErrorKind, string> = {
  config: 'Enter a valid server address.',
  auth: 'Invalid access key.',
  not_found: 'Selected note mode was not found on the server.',
  bad_request: 'Server returned an unexpected response.',
  quota_exhausted: 'Usage limit reached for this note mode. Switch modes or try again later.',
  rate_limited: 'Server is busy right now. Please try again shortly.',
  server_overloaded: 'Server had a temporary problem. Please try again.',
  timeout: 'Server took too long to respond.',
  empty_response: 'Server returned an unexpected response.',
  network: 'Could not reach server. Check the server address or Wi-Fi.',
};

const CANONICAL_PIPELINE_USER_MESSAGES: ReadonlySet<string> = new Set([
  'Enter a valid server address.',
  'Enter a fast note mode name.',
  'Enter a deep summary mode name.',
  'Invalid access key.',
  'Access denied. Check your access key.',
  'Access denied. Check your access key or private access settings.',
  'Selected note mode was not found on the server.',
  'Usage limit reached for this note mode. Switch modes or try again later.',
  'Server is busy right now. Please try again shortly.',
  'Server had a temporary problem. Please try again.',
  'Server returned an unexpected response.',
  'Secure connection failed. Check your server address.',
  'Server took too long to respond.',
  'Could not reach server. Check the server address or Wi-Fi.',
]);

export function sanitizePipelineUserMessage(kind: PcAiErrorKind, message: string): string {
  const trimmed = message.trim();
  return CANONICAL_PIPELINE_USER_MESSAGES.has(trimmed)
    ? trimmed
    : DEFAULT_USER_MESSAGE_BY_KIND[kind];
}

export function isPermanentBreakerKind(kind: PipelineErrorKind): boolean {
  return (
    kind === 'auth' ||
    kind === 'not_found' ||
    kind === 'config' ||
    kind === 'quota_exhausted'
  );
}

function hostErrorCodeForKind(kind: PipelineErrorKind): HostErrorCode {
  switch (kind) {
    case 'auth':
      return 'PERMISSION_DENIED';
    case 'not_found':
      return 'NOT_FOUND';
    case 'config':
    case 'bad_request':
    case 'empty_clip':
      return 'VALIDATION_ERROR';
    case 'quota_exhausted':
    case 'rate_limited':
    case 'server_overloaded':
    case 'timeout':
    case 'empty_response':
    case 'network':
      return 'NETWORK_ERROR';
  }
}

function shouldSuggestSettings(kind: PipelineErrorKind): boolean {
  return (
    kind === 'auth' ||
    kind === 'not_found' ||
    kind === 'quota_exhausted' ||
    kind === 'config'
  );
}

export function classifyPipelineError(err: unknown): ClassifiedPipelineError {
  if (isPcAiError(err)) {
    return {
      kind: err.kind,
      retryable: err.retryable,
      retryAfterMs: err.retryAfterMs,
      userMessage: sanitizePipelineUserMessage(err.kind, err.message),
      openSettingsSuggested: shouldSuggestSettings(err.kind),
      hostErrorCode: hostErrorCodeForKind(err.kind),
    };
  }

  const rawMsg =
    err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';

  if (rawMsg === 'Recorded audio clip was empty.') {
    return {
      kind: 'empty_clip',
      retryable: false,
      retryAfterMs: null,
      userMessage: '',
      openSettingsSuggested: false,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/\binvalid access key\b|\bunauthorized\b|\b401\b/i.test(rawMsg)) {
    return {
      kind: 'auth',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Invalid access key.',
      openSettingsSuggested: true,
      hostErrorCode: 'PERMISSION_DENIED',
    };
  }

  if (/\baccess denied\b|\bforbidden\b|\b403\b/i.test(rawMsg)) {
    return {
      kind: 'auth',
      retryable: false,
      retryAfterMs: null,
      userMessage:
        rawMsg === 'Access denied. Check your access key or private access settings.'
          ? rawMsg
          : 'Access denied. Check your access key.',
      openSettingsSuggested: true,
      hostErrorCode: 'PERMISSION_DENIED',
    };
  }

  if (/\bnot found\b|\b404\b/i.test(rawMsg)) {
    return {
      kind: 'not_found',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Selected note mode was not found on the server.',
      openSettingsSuggested: true,
      hostErrorCode: 'NOT_FOUND',
    };
  }

  if (
    /\busage limit\b|\bquota\b|\blimit:\s*0\b|\bper\s*day\b|\bdaily\s+(?:limit|quota)\b|\binsufficient_quota\b/i.test(
      rawMsg,
    )
  ) {
    return {
      kind: 'quota_exhausted',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Usage limit reached for this note mode. Switch modes or try again later.',
      openSettingsSuggested: true,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  if (/^Enter a fast note mode name\.$/i.test(rawMsg)) {
    return {
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Enter a fast note mode name.',
      openSettingsSuggested: true,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/^Enter a deep summary mode name\.$/i.test(rawMsg)) {
    return {
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Enter a deep summary mode name.',
      openSettingsSuggested: true,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/^Enter a valid server address\.$/i.test(rawMsg)) {
    return {
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Enter a valid server address.',
      openSettingsSuggested: true,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/\benter a valid server address\b|\benter a fast note mode\b|\benter a deep summary mode\b/i.test(rawMsg)) {
    return {
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Enter a valid server address.',
      openSettingsSuggested: true,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/\bbad request\b|\b400\b|\binvalid argument\b/i.test(rawMsg)) {
    return {
      kind: 'bad_request',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Server returned an unexpected response.',
      openSettingsSuggested: false,
      hostErrorCode: 'VALIDATION_ERROR',
    };
  }

  if (/\btoo long\b|\btimeout\b|\btimed out\b|\betimedout\b|\b504\b/i.test(rawMsg)) {
    return {
      kind: 'timeout',
      retryable: true,
      retryAfterMs: null,
      userMessage: 'Server took too long to respond.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  if (/\bbusy\b|\brate limit\b|\b429\b/i.test(rawMsg)) {
    return {
      kind: 'rate_limited',
      retryable: true,
      retryAfterMs: null,
      userMessage: 'Server is busy right now. Please try again shortly.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  if (/\btemporary problem\b|\boverloaded\b|\bunavailable\b|\b503\b|\b502\b|\b500\b/i.test(rawMsg)) {
    return {
      kind: 'server_overloaded',
      retryable: true,
      retryAfterMs: null,
      userMessage: 'Server had a temporary problem. Please try again.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  if (/\bunexpected response\b|\bempty response\b/i.test(rawMsg)) {
    return {
      kind: 'empty_response',
      retryable: true,
      retryAfterMs: null,
      userMessage: 'Server returned an unexpected response.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  if (/^Secure connection failed\. Check your server address\.$/i.test(rawMsg)) {
    return {
      kind: 'network',
      retryable: true,
      retryAfterMs: null,
      userMessage: 'Secure connection failed. Check your server address.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    };
  }

  return {
    kind: 'network',
    retryable: true,
    retryAfterMs: null,
    userMessage: 'Could not reach server. Check the server address or Wi-Fi.',
    openSettingsSuggested: false,
    hostErrorCode: 'NETWORK_ERROR',
  };
}

const MAX_INLINE_RETRY_AFTER_MS = 30_000;
const MAX_INLINE_SLEEP_MS = 20_000;
const MAX_COOLDOWN_MS = 60_000;

export function computeRetryBackoffMs(
  classified: ClassifiedPipelineError,
  attempt: number,
): RetryBackoffDecision {
  const isOverloadOrLimit =
    classified.kind === 'rate_limited' || classified.kind === 'server_overloaded';
  const baseMs = isOverloadOrLimit
    ? attempt <= 1
      ? 2_500
      : 6_000
    : attempt <= 1
      ? 1_500
      : 4_000;

  const retryAfter = classified.retryAfterMs;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    if (retryAfter > MAX_INLINE_RETRY_AFTER_MS) {
      return { deferToCooldownMs: Math.min(Math.ceil(retryAfter), MAX_COOLDOWN_MS) };
    }
    return { delayMs: Math.max(baseMs, Math.min(Math.ceil(retryAfter), MAX_INLINE_SLEEP_MS)) };
  }

  return { delayMs: baseMs };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function createSessionFingerprintSalt(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    let seed = (Date.now() ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < bytes.length; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      bytes[i] = (seed >>> 24) & 0xff;
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

const FINGERPRINT_SESSION_SALT = createSessionFingerprintSalt();

function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input);
  }
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function sha256HexSync(input: string): string {
  const bytes = encodeUtf8Bytes(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  let h0 = SHA256_INIT[0]!;
  let h1 = SHA256_INIT[1]!;
  let h2 = SHA256_INIT[2]!;
  let h3 = SHA256_INIT[3]!;
  let h4 = SHA256_INIT[4]!;
  let h5 = SHA256_INIT[5]!;
  let h6 = SHA256_INIT[6]!;
  let h7 = SHA256_INIT[7]!;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export interface AiServiceFingerprintContext {
  serviceMode?: 'hosted' | 'personal';
  cloudBaseUrl?: string | null;
  userScope?: string | null;
}

export function buildAiConfigFingerprint(
  settings: Pick<
    AppSettings,
    'baseUrl' | 'liveModel' | 'apiKey' | 'cfAccessClientId' | 'cfAccessClientSecret'
  > &
    Partial<Pick<AppSettings, 'consolidatorModel'>>,
  serviceContext?: AiServiceFingerprintContext,
): string {
  const canonicalPayload = JSON.stringify([
    (settings.baseUrl ?? '').trim(),
    (settings.apiKey ?? '').trim(),
    (settings.liveModel ?? '').trim(),
    (settings.consolidatorModel ?? '').trim(),
    (settings.cfAccessClientId ?? '').trim(),
    (settings.cfAccessClientSecret ?? '').trim(),
    serviceContext?.serviceMode ?? 'personal',
    (serviceContext?.cloudBaseUrl ?? '').trim(),
    (serviceContext?.userScope ?? '').trim(),
  ]);
  return sha256HexSync(`${FINGERPRINT_SESSION_SALT}:${canonicalPayload}`);
}

export function createCancelableSleeper(
  sleepImpl?: (ms: number) => Promise<void>,
): CancelableSleeper {
  const activeWaiters = new Set<() => void>();

  const releaseAll = (): void => {
    for (const release of [...activeWaiters]) {
      activeWaiters.delete(release);
      release();
    }
  };

  return {
    sleep(ms: number): Promise<void> {
      if (!Number.isFinite(ms) || ms <= 0) {
        return Promise.resolve();
      }
      if (sleepImpl) {
        return new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            activeWaiters.delete(finish);
            resolve();
          };
          activeWaiters.add(finish);
          void sleepImpl(ms).then(finish, finish);
        });
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          activeWaiters.delete(finish);
          resolve();
        };
        activeWaiters.add(finish);
        timer = setTimeout(finish, ms);
      });
    },
    cancel: releaseAll,
    wake: releaseAll,
  };
}

export const PASS2_COOLDOWN_MS = 25_000;
export const PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS = 6;
export const PASS2_STEADY_MID_DRAIN_MIN_DRAFTS = 8;
export const PASS2_BURST_BYPASS_DRAFTS = 10;

export interface AiCircuitBreakerState {
  readonly configFingerprint: string;
  readonly kind: PipelineErrorKind;
  readonly openUntilMs: number;
  readonly userMessage: string;
  readonly hostErrorCode: HostErrorCode;
}

export class PipelineRecoveryTracker {
  private breaker: AiCircuitBreakerState | null = null;
  private lastNoticeKey: string | null = null;

  constructor(private readonly clock: () => number) {}

  reset(): void {
    this.breaker = null;
    this.lastNoticeKey = null;
  }

  getOpenBreaker(
    settings: AppSettings,
    serviceContext?: AiServiceFingerprintContext,
  ): AiCircuitBreakerState | null {
    if (!this.breaker) return null;
    const fp = buildAiConfigFingerprint(settings, serviceContext);
    if (this.breaker.configFingerprint !== fp) {
      this.breaker = null;
      this.lastNoticeKey = null;
      return null;
    }
    if (
      this.breaker.openUntilMs !== Number.POSITIVE_INFINITY &&
      this.clock() >= this.breaker.openUntilMs
    ) {
      this.breaker = null;
      return null;
    }
    return this.breaker;
  }

  open(
    classified: ClassifiedPipelineError,
    configFingerprint: string,
    openUntilMs: number,
  ): void {
    this.breaker = {
      configFingerprint,
      kind: classified.kind,
      openUntilMs,
      userMessage: classified.userMessage,
      hostErrorCode: classified.hostErrorCode,
    };
  }

  claimNotice(classified: ClassifiedPipelineError, configFingerprint: string): boolean {
    if (!classified.userMessage) return false;
    const key = `${configFingerprint}|${classified.kind}|${classified.userMessage}`;
    if (this.lastNoticeKey === key) return false;
    this.lastNoticeKey = key;
    return true;
  }
}

export interface SingleFlightDrain {
  readonly active: boolean;
  run: (shouldContinue: () => boolean, step: () => Promise<void>) => Promise<void>;
}

export function createSingleFlightDrain(): SingleFlightDrain {
  let draining = false;
  let activeRun: Promise<void> | null = null;
  return {
    get active(): boolean {
      return draining;
    },
    run(shouldContinue: () => boolean, step: () => Promise<void>): Promise<void> {
      if (draining) return activeRun ?? Promise.resolve();
      if (!shouldContinue()) return Promise.resolve();
      draining = true;
      let resolveRun!: () => void;
      const run = new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
      activeRun = run;
      void (async () => {
        try {
          while (shouldContinue()) {
            await step();
          }
        } finally {
          activeRun = null;
          draining = false;
          resolveRun();
        }
      })().catch(() => {});
      return run;
    },
  };
}

export function createDeferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function hasMutableLectureBlocks(
  blocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  return blocks.some(
    (b) =>
      b.status !== 'retracted' &&
      b.status !== 'user_locked' &&
      b.type !== 'audio_bookmark' &&
      !(protectedBlockIds?.has(b.id) ?? false),
  );
}

export function isPass2ReadyForIdleSilence(
  silenceMs: number,
  lastConsolidationAtMs: number,
  nowMs: number,
): boolean {
  if (silenceMs < 5000) return false;
  return lastConsolidationAtMs === 0 || nowMs - lastConsolidationAtMs >= PASS2_COOLDOWN_MS;
}

export function resolveMidDrainPass2MinDrafts(
  blocks: readonly NoteBlock[],
  lastConsolidationAtMs: number,
  nowMs: number,
): number | null {
  const draftCount = blocks.filter((b) => b.status === 'draft').length;
  const isFirst = lastConsolidationAtMs === 0;
  const cooledDown = isFirst || nowMs - lastConsolidationAtMs >= PASS2_COOLDOWN_MS;
  const minDrafts = isFirst
    ? PASS2_INITIAL_MID_DRAIN_MIN_DRAFTS
    : PASS2_STEADY_MID_DRAIN_MIN_DRAFTS;
  if (draftCount - 1 >= minDrafts && (cooledDown || draftCount - 1 >= PASS2_BURST_BYPASS_DRAFTS)) {
    return minDrafts;
  }
  return null;
}

export function shouldTriggerPostDrainPass2(
  blocks: readonly NoteBlock[],
  lastConsolidationAtMs: number,
  nowMs: number,
): boolean {
  const drafts = blocks.filter((b) => b.status === 'draft').length;
  return (
    lastConsolidationAtMs === 0 ||
    nowMs - lastConsolidationAtMs >= PASS2_COOLDOWN_MS ||
    drafts >= PASS2_BURST_BYPASS_DRAFTS
  );
}

export interface RetryableQueuedChunk {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  retries: number;
}

export async function handleQueuedChunkFailure<TChunk extends RetryableQueuedChunk>(options: {
  err: unknown;
  isDisposed: () => boolean;
  chunkQueue: TChunk[];
  headRef: TChunk;
  chunk: TChunk;
  consumedCount: number;
  configFingerprint: string;
  getSettings: () => AppSettings;
  getServiceContext?: () => AiServiceFingerprintContext;
  classifyError?: (err: unknown) => ClassifiedPipelineError;
  recovery: PipelineRecoveryTracker;
  clock: () => number;
  sleeper: CancelableSleeper;
  onPendingChanged: () => void;
  onEmptyDropped: () => void;
  onBookmarkAndDrop: (
    chunk: TChunk,
    consumedCount: number,
    classified?: ClassifiedPipelineError,
  ) => void;
  onEmitNotice: (classified: ClassifiedPipelineError, configFingerprint: string) => void;
}): Promise<'break' | 'continue'> {
  if (options.isDisposed()) return 'break';
  const head = options.chunkQueue[0];
  if (!head || head !== options.headRef) {
    options.onPendingChanged();
    return 'continue';
  }
  if (
    buildAiConfigFingerprint(options.getSettings(), options.getServiceContext?.()) !==
    options.configFingerprint
  ) {
    head.retries = 0;
    options.onPendingChanged();
    return 'continue';
  }
  const classified = (options.classifyError ?? classifyPipelineError)(options.err);
  if (classified.kind === 'empty_clip') {
    options.chunkQueue.splice(0, options.consumedCount);
    options.onEmptyDropped();
    return 'continue';
  }
  if (!classified.retryable) {
    options.onBookmarkAndDrop(options.chunk, options.consumedCount, classified);
    if (isPermanentBreakerKind(classified.kind)) {
      options.recovery.open(classified, options.configFingerprint, Number.POSITIVE_INFINITY);
    }
    options.onEmitNotice(classified, options.configFingerprint);
    return 'continue';
  }

  const nextAttempt = head.retries + 1;
  const backoff = computeRetryBackoffMs(classified, nextAttempt);
  if (backoff.deferToCooldownMs !== undefined) {
    options.onBookmarkAndDrop(options.chunk, options.consumedCount, classified);
    options.recovery.open(
      classified,
      options.configFingerprint,
      options.clock() + backoff.deferToCooldownMs,
    );
    options.onEmitNotice(classified, options.configFingerprint);
    return 'continue';
  }

  head.retries = nextAttempt;
  if (head.retries >= 3) {
    options.onBookmarkAndDrop(options.chunk, options.consumedCount, classified);
    options.onEmitNotice(classified, options.configFingerprint);
  } else {
    if (options.consumedCount > 1) {
      options.chunkQueue.splice(0, options.consumedCount, {
        ...options.chunk,
        retries: head.retries,
      });
    }
    await options.sleeper.sleep(backoff.delayMs);
    const currentHead = options.chunkQueue[0];
    if (
      currentHead &&
      buildAiConfigFingerprint(options.getSettings(), options.getServiceContext?.()) !==
        options.configFingerprint
    ) {
      currentHead.retries = 0;
    }
  }
  return 'continue';
}

export function selectPostDrainPass2(
  deferredLectureId: string | null,
  lastProcessedLectureId: string | null,
  recordingLectureId: string | null,
  getBlocks: (lectureId: string) => readonly NoteBlock[],
  lastConsolidationAtMs: number,
  nowMs: number,
): { lectureId: string; minDrafts: number; excludeTrailingCount: number; clearDeferred: boolean } | null {
  if (deferredLectureId && recordingLectureId === deferredLectureId) {
    return { lectureId: deferredLectureId, minDrafts: 3, excludeTrailingCount: 0, clearDeferred: true };
  }
  if (
    lastProcessedLectureId &&
    recordingLectureId === lastProcessedLectureId &&
    shouldTriggerPostDrainPass2(getBlocks(lastProcessedLectureId), lastConsolidationAtMs, nowMs)
  ) {
    return {
      lectureId: lastProcessedLectureId,
      minDrafts: 4,
      excludeTrailingCount: 2,
      clearDeferred: false,
    };
  }
  return null;
}

export async function runIdleConsolidationTask<TPrefs, TOp>(options: {
  lectureId: string;
  minDrafts: number;
  excludeTrailingCount: number;
  settings: AppSettings;
  preferences: TPrefs;
  glossaryHint: string;
  getBlocks: () => NoteBlock[];
  commitOps: (ops: TOp[]) => void;
  isCancelled: () => boolean;
  consolidateWindow: (args: {
    lectureId: string;
    glossaryHint: string;
    settings: AppSettings;
    preferences: TPrefs;
    getCurrentBlocks: () => NoteBlock[];
    commitOps: (ops: TOp[]) => void;
    onlyDrafts: boolean;
    minCandidates: number;
    excludeTrailingCount: number;
    isCancelled: () => boolean;
  }) => Promise<unknown>;
  onMarkStarted: () => void;
  setActive: (promise: Promise<void>) => void;
  onCleanup: () => void;
}): Promise<void> {
  const deferred = createDeferredVoid();
  options.setActive(deferred.promise);
  const eligible =
    options.getBlocks().filter((b) => b.status === 'draft').length - options.excludeTrailingCount >=
    options.minDrafts;
  if (eligible) {
    options.onMarkStarted();
  }
  try {
    await options.consolidateWindow({
      lectureId: options.lectureId,
      glossaryHint: options.glossaryHint,
      settings: options.settings,
      preferences: options.preferences,
      getCurrentBlocks: options.getBlocks,
      commitOps: options.commitOps,
      onlyDrafts: true,
      minCandidates: options.minDrafts,
      excludeTrailingCount: options.excludeTrailingCount,
      isCancelled: options.isCancelled,
    });
  } catch {
    /* Opportunistic background pass */
  } finally {
    options.onCleanup();
    deferred.resolve();
  }
}
