import type { HostErrorCode } from '../hostLink';
import type { AppSettings } from '../types';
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
    const trimmed = err.message.trim();
    return {
      kind: err.kind,
      retryable: err.retryable,
      retryAfterMs: err.retryAfterMs,
      userMessage: trimmed.length > 0 ? trimmed : DEFAULT_USER_MESSAGE_BY_KIND[err.kind],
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

  if (
    /^Enter a (?:valid server address|fast note mode name|deep summary mode name)\.$/i.test(rawMsg)
  ) {
    return {
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: rawMsg,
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

export function buildAiConfigFingerprint(
  settings: Pick<
    AppSettings,
    'baseUrl' | 'liveModel' | 'apiKey' | 'cfAccessClientId' | 'cfAccessClientSecret'
  >,
): string {
  return [
    (settings.baseUrl ?? '').trim(),
    (settings.liveModel ?? '').trim(),
    (settings.apiKey ?? '').trim(),
    (settings.cfAccessClientId ?? '').trim(),
    (settings.cfAccessClientSecret ?? '').trim(),
  ].join('|');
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
