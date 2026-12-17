import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { validateHeaderValue, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiProxyRequest, type AiProxyTimeouts } from '../../../vite.config';
import { isBlockedMetadataHost } from '../pwa/cloudSyncClient';
import type { AppSettings, NoteBlock } from '../types';
import {
  classifyHttpErrorPayload,
  DEFAULT_PC_AI_TIMEOUTS,
  isPcAiError,
  normalizeCompletionsUrl,
  parseRetryAfterMs,
  PcAiClient,
  PcAiError,
  type PcAiErrorKind,
} from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  isPcAiError as isPcAiErrorFromPipeline,
  LiveNoteSynthesisEngine,
  PcAiError as PcAiErrorFromPipeline,
  type RebuildFromChunksResult,
} from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioEngine';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UX_RULES_PATH = path.resolve(HERE, '../../../../contracts/lexicon/ux-rules.json');

const LOCAL_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

const GOOGLE_SETTINGS: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  apiKey: 'test-key-not-real',
  liveModel: 'gemini-2.5-flash',
  consolidatorModel: 'gemini-2.5-pro',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

const SAMPLE_WAV = encodePcm16Wav(new Float32Array(160), 16_000);

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('1. normalizeCompletionsUrl — Google OpenAI-compat, versioned bases, Groq, and query strings', () => {
  it.each([
    [
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ],
    [
      'https://generativelanguage.googleapis.com/v1beta/openai/',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ],
    [
      'https://generativelanguage.googleapis.com/v1/openai',
      'https://generativelanguage.googleapis.com/v1/openai/chat/completions',
    ],
    [
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ],
    [
      'https://generativelanguage.googleapis.com',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ],
    [
      'https://generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    ],
    ['http://127.0.0.1:8045/v1', 'http://127.0.0.1:8045/v1/chat/completions'],
    ['http://127.0.0.1:8045', 'http://127.0.0.1:8045/v1/chat/completions'],
    ['https://gateway.example.com/proxy/v1', 'https://gateway.example.com/proxy/v1/chat/completions'],
    ['https://api.groq.com/openai', 'https://api.groq.com/openai/v1/chat/completions'],
    [
      'https://generativelanguage.googleapis.com/v1beta/openai?api-version=2025',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions?api-version=2025',
    ],
    [
      'https://gateway.example.com/v1/?tenant=cs101',
      'https://gateway.example.com/v1/chat/completions?tenant=cs101',
    ],
  ])('normalizes %s -> %s', (input, expected) => {
    expect(normalizeCompletionsUrl(input)).toBe(expected);
  });

  it('rejects empty, malformed, and non-http(s) URLs', () => {
    expect(normalizeCompletionsUrl('')).toBeNull();
    expect(normalizeCompletionsUrl('   ')).toBeNull();
    expect(normalizeCompletionsUrl('not-a-url')).toBeNull();
    expect(normalizeCompletionsUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeCompletionsUrl('ftp://example.com/v1')).toBeNull();
  });
});

describe('2. Google & OpenAI error payload parsing, Retry-After/RetryInfo, and UX compliance', () => {
  it('parses Retry-After seconds, HTTP-date, Google RetryInfo.retryDelay, and message fallbacks', () => {
    const fixedNow = Date.UTC(2026, 9, 21, 7, 27, 30); // 2026-10-21T07:27:30Z
    expect(parseRetryAfterMs('12')).toBe(12_000);
    expect(parseRetryAfterMs('29s')).toBe(29_000);
    expect(parseRetryAfterMs('500ms')).toBe(500);
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT', undefined, fixedNow)).toBe(30_000);
    expect(parseRetryAfterMs('0')).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();

    const googleRetryInfoArray = [
      {
        error: {
          code: 429,
          message: 'Resource has been exhausted.',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: '29s',
            },
          ],
        },
      },
    ];
    expect(parseRetryAfterMs(null, googleRetryInfoArray)).toBe(29_000);

    const googleMsRetryInfo = {
      error: {
        code: 429,
        message: 'Slow down',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '500ms' }],
      },
    };
    expect(parseRetryAfterMs(null, googleMsRetryInfo)).toBe(500);

    // Header takes priority over RetryInfo body
    expect(parseRetryAfterMs('7', googleRetryInfoArray)).toBe(7_000);

    // Message fallback when neither header nor RetryInfo is present
    expect(parseRetryAfterMs(null, { error: { message: 'Please retry in 14.5 seconds.' } })).toBe(
      14_500,
    );

    // Retry-After: 0 or past HTTP-date falls through to RetryInfo.retryDelay in error payload
    expect(parseRetryAfterMs('0', googleRetryInfoArray)).toBe(29_000);
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:00 GMT', googleRetryInfoArray, fixedNow)).toBe(
      29_000,
    );
  });

  it('classifies OpenAI-style string error codes on mid-stream SSE / HTTP 200 JSON errors without numeric status', () => {
    const quota = classifyHttpErrorPayload(0, {
      error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'Billing limit hit' },
    });
    expect(quota.kind).toBe('quota_exhausted');
    expect(quota.status).toBe(429);
    expect(quota.retryable).toBe(false);

    const rateLimit = classifyHttpErrorPayload(0, {
      error: { code: 'rate_limit_exceeded', type: 'requests', message: 'Slow down' },
    });
    expect(rateLimit.kind).toBe('rate_limited');
    expect(rateLimit.status).toBe(429);
    expect(rateLimit.retryable).toBe(true);

    const badKey = classifyHttpErrorPayload(0, {
      error: { code: 'invalid_api_key', type: 'invalid_request_error', message: 'Incorrect key' },
    });
    expect(badKey.kind).toBe('auth');
    expect(badKey.status).toBe(401);
    expect(badKey.retryable).toBe(false);

    const missingModel = classifyHttpErrorPayload(0, {
      error: { code: 'model_not_found', type: 'invalid_request_error', message: 'Unknown model' },
    });
    expect(missingModel.kind).toBe('not_found');
    expect(missingModel.status).toBe(404);
    expect(missingModel.retryable).toBe(false);
  });

  it('classifies array-wrapped and object Google QuotaFailure PerDay and limit: 0 as non-retryable quota_exhausted', () => {
    const perDayArrayPayload = JSON.stringify([
      {
        error: {
          code: 429,
          message: 'Quota exceeded for metric.',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [
                {
                  quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                  quotaValue: '20',
                },
              ],
            },
          ],
        },
      },
    ]);

    const perDayErr = classifyHttpErrorPayload(429, perDayArrayPayload);
    expect(isPcAiError(perDayErr)).toBe(true);
    expect(perDayErr).toBeInstanceOf(Error);
    expect(perDayErr.kind).toBe('quota_exhausted');
    expect(perDayErr.status).toBe(429);
    expect(perDayErr.retryable).toBe(false);
    expect(perDayErr.message).toBe(
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );

    const limitZeroPayload = JSON.stringify({
      error: {
        code: 429,
        message: 'You exceeded your current quota, limit: 0 for model gemini-2.5-pro.',
        status: 'RESOURCE_EXHAUSTED',
      },
    });
    const limitZeroErr = classifyHttpErrorPayload(429, limitZeroPayload);
    expect(limitZeroErr.kind).toBe('quota_exhausted');
    expect(limitZeroErr.retryable).toBe(false);

    const quotaValueZeroPayload = JSON.stringify({
      error: {
        code: 429,
        message: 'Quota exceeded',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'GenerateRequestsPerMinute', quotaValue: '0' }],
          },
        ],
      },
    });
    const qvZeroErr = classifyHttpErrorPayload(429, quotaValueZeroPayload);
    expect(qvZeroErr.kind).toBe('quota_exhausted');
    expect(qvZeroErr.retryable).toBe(false);
  });

  it('classifies RPM 429, 503 UNAVAILABLE, 401/403, 404, 400, and 504 with exact retryability and retryAfterMs', () => {
    const rpmBody = JSON.stringify([
      {
        error: {
          code: 429,
          message: 'Too many requests per minute.',
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '29s' }],
        },
      },
    ]);
    const rpmErr = classifyHttpErrorPayload(429, rpmBody);
    expect(rpmErr.kind).toBe('rate_limited');
    expect(rpmErr.retryable).toBe(true);
    expect(rpmErr.retryAfterMs).toBe(29_000);
    expect(rpmErr.message).toBe('Server is busy right now. Please try again shortly.');

    const rpmHeaderErr = classifyHttpErrorPayload(429, '{"error":{"message":"rate limit"}}', '8');
    expect(rpmHeaderErr.kind).toBe('rate_limited');
    expect(rpmHeaderErr.retryAfterMs).toBe(8_000);

    const overloadErr = classifyHttpErrorPayload(
      503,
      JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'High demand' } }),
      '4',
    );
    expect(overloadErr.kind).toBe('server_overloaded');
    expect(overloadErr.status).toBe(503);
    expect(overloadErr.retryable).toBe(true);
    expect(overloadErr.retryAfterMs).toBe(4_000);
    expect(overloadErr.message).toBe('Server had a temporary problem. Please try again.');

    const auth401 = classifyHttpErrorPayload(401, '{"error":"invalid_api_key"}');
    expect(auth401.kind).toBe('auth');
    expect(auth401.retryable).toBe(false);
    expect(auth401.message).toBe('Invalid access key.');

    const auth403 = classifyHttpErrorPayload(403, '{"error":"forbidden"}');
    expect(auth403.kind).toBe('auth');
    expect(auth403.retryable).toBe(false);
    expect(auth403.message).toBe('Access denied. Check your access key.');

    const notFound = classifyHttpErrorPayload(404, '{"error":"model not found"}');
    expect(notFound.kind).toBe('not_found');
    expect(notFound.retryable).toBe(false);
    expect(notFound.message).toBe('Selected note mode was not found on the server.');

    const badReq = classifyHttpErrorPayload(400, '{"error":"invalid argument"}');
    expect(badReq.kind).toBe('bad_request');
    expect(badReq.retryable).toBe(false);
    expect(badReq.message).toBe('Server returned an unexpected response.');

    const timeout504 = classifyHttpErrorPayload(504, '{"error":"gateway timeout"}');
    expect(timeout504.kind).toBe('timeout');
    expect(timeout504.retryable).toBe(true);
    expect(timeout504.message).toBe('Server took too long to respond.');
  });

  it('produces only UX-rules-compliant plain messages across every PcAiError kind', () => {
    const uxRules = JSON.parse(fs.readFileSync(UX_RULES_PATH, 'utf8')) as {
      bannedJargon: Array<{ term: string; source: string; flags: string }>;
      bannedEmoji: { source: string; flags: string };
    };
    const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
    const bannedRes = uxRules.bannedJargon.map((entry) => ({
      term: entry.term,
      re: new RegExp(entry.source, entry.flags),
    }));

    const sampleErrors: PcAiError[] = [
      new PcAiError('config', 'Enter a valid server address.'),
      classifyHttpErrorPayload(401, '{}'),
      classifyHttpErrorPayload(403, '{}'),
      classifyHttpErrorPayload(404, '{}'),
      classifyHttpErrorPayload(400, '{}'),
      classifyHttpErrorPayload(429, '{"error":{"message":"limit: 0"}}'),
      classifyHttpErrorPayload(429, '{"error":{"message":"slow down"}}'),
      classifyHttpErrorPayload(503, '{"error":{"status":"UNAVAILABLE"}}'),
      classifyHttpErrorPayload(504, '{}'),
      new PcAiError('empty_response', 'Server returned an unexpected response.'),
      new PcAiError('network', 'Could not reach server. Check the server address or Wi-Fi.'),
    ];

    const kinds = new Set<PcAiErrorKind>(sampleErrors.map((e) => e.kind));
    expect(kinds.size).toBe(10);

    for (const err of sampleErrors) {
      expect(emojiRe.test(err.message), `Emoji found in: ${err.message}`).toBe(false);
      emojiRe.lastIndex = 0;
      for (const { term, re } of bannedRes) {
        expect(re.test(err.message), `Banned jargon "${term}" in: ${err.message}`).toBe(false);
      }
    }
  });
});

describe('3. reasoning_effort scoping, 400 fallback, and in-memory unsupported model cache', () => {
  it('sends reasoning_effort: "low" on generativelanguage.googleapis.com for unsuffixed models and omits it on local proxies or suffixed models', async () => {
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verbatim_heard: 'Gradient descent minimizes loss.',
                  no_lecture_content: false,
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });

    // 1. Google unsuffixed model -> includes reasoning_effort: 'low'
    await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(sentBodies[0]!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(sentBodies[0]!.body.reasoning_effort).toBe('low');

    // 2. Google testConnection -> includes reasoning_effort: 'low'
    const health = await client.testConnection(GOOGLE_SETTINGS);
    expect(health.ok).toBe(true);
    expect(sentBodies[1]!.body.reasoning_effort).toBe('low');

    // 3. Google already-suffixed model -> omits reasoning_effort
    await client.completeAudioChunk(
      { ...GOOGLE_SETTINGS, liveModel: 'gemini-2.5-flash-high' },
      'sys',
      'ctx',
      SAMPLE_WAV,
    );
    expect(sentBodies[2]!.body).not.toHaveProperty('reasoning_effort');

    // 4. Local proxy 127.0.0.1:8045 -> omits reasoning_effort even for unsuffixed model
    await client.completeAudioChunk(
      { ...LOCAL_SETTINGS, liveModel: 'gemini-2.5-flash' },
      'sys',
      'ctx',
      SAMPLE_WAV,
    );
    expect(sentBodies[3]!.body).not.toHaveProperty('reasoning_effort');
  });

  it('strips reasoning_effort on HTTP 400 rejection, retries, and remembers (origin, model) in memory on subsequent calls', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fakeFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(parsed);
      if (parsed.reasoning_effort !== undefined) {
        return new Response(
          JSON.stringify([
            {
              error: {
                code: 400,
                message: 'Invalid argument: reasoning_effort is not supported for this model.',
                status: 'INVALID_ARGUMENT',
              },
            },
          ]),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verbatim_heard: 'Fallback succeeded.',
                  no_lecture_content: false,
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });

    // Call 1: sends reasoning_effort -> 400 -> retries without reasoning_effort -> succeeds
    const res1 = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(res1.rawContent).toContain('Fallback succeeded.');
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]!.reasoning_effort).toBe('low');
    expect(sentBodies[1]!).not.toHaveProperty('reasoning_effort');

    // Call 2: remembers (origin, model) in memory -> does NOT repeat 400
    const res2 = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(res2.rawContent).toContain('Fallback succeeded.');
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2]!).not.toHaveProperty('reasoning_effort');
  });

  it('strips reasoning_effort, response_format, and stream sequentially across 3 consecutive HTTP 400 rejections', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const sequentialRejectFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(parsed);
      if (parsed.reasoning_effort !== undefined) {
        return new Response('{"error":{"message":"reasoning_effort is unsupported"}}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (parsed.response_format !== undefined) {
        return new Response('{"error":{"message":"response_format json_object not supported"}}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (parsed.stream !== undefined) {
        return new Response('{"error":{"message":"stream mode is not supported"}}', {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verbatim_heard: 'All three flags stripped cleanly.',
                  no_lecture_content: false,
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: sequentialRejectFetch });
    const res = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(res.rawContent).toContain('All three flags stripped cleanly.');
    expect(sentBodies).toHaveLength(4);
    expect(sentBodies[0]!.reasoning_effort).toBe('low');
    expect(sentBodies[1]!).not.toHaveProperty('reasoning_effort');
    expect(sentBodies[1]!.response_format).toBeDefined();
    expect(sentBodies[2]!).not.toHaveProperty('response_format');
    expect(sentBodies[2]!.stream).toBe(true);
    expect(sentBodies[3]!).not.toHaveProperty('stream');
  });
});

describe('4. Timeouts (header, SSE chunk idle with reasoning reset, total) and proxy timeout isolation', () => {
  it('exposes documented DEFAULT_PC_AI_TIMEOUTS budgets', () => {
    expect(DEFAULT_PC_AI_TIMEOUTS).toEqual({
      health: { headerMs: 15_000, totalMs: 20_000 },
      live: { headerMs: 25_000, idleMs: 20_000, totalMs: 45_000 },
      consolidate: { headerMs: 45_000, idleMs: 30_000, totalMs: 120_000 },
      ask: { headerMs: 30_000, idleMs: 25_000, totalMs: 90_000 },
    });
  });

  it('aborts on header timeout without falling through /__ai_proxy to direct fetch', async () => {
    vi.stubGlobal('window', { location: { protocol: 'http:' } });

    const seenUrls: string[] = [];
    const seenSignals: AbortSignal[] = [];
    const stalledProxyFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(input));
      if (init?.signal) seenSignals.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({
      fetchImpl: stalledProxyFetch,
      timeouts: {
        live: { headerMs: 40, idleMs: 100, totalMs: 200 },
      },
    });

    let caught: unknown = null;
    try {
      await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    } catch (err) {
      caught = err;
    }

    expect(isPcAiError(caught)).toBe(true);
    if (isPcAiError(caught)) {
      expect(caught.kind).toBe('timeout');
      expect(caught.retryable).toBe(true);
      expect(caught.message).toBe('Server took too long to respond.');
    }
    expect(seenUrls).toEqual(['/__ai_proxy']);
    expect(seenSignals[0]?.aborted).toBe(true);
  });

  it('never falls through to direct fetch when a slow proxy ignores AbortSignal and resolves 404 late', async () => {
    vi.stubGlobal('window', { location: { protocol: 'http:' } });

    const seenUrls: string[] = [];
    const ignoringSignalProxyFetch = vi.fn((input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Promise<Response>((resolve) => {
        setTimeout(() => resolve(new Response('not found', { status: 404 })), 50);
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({
      fetchImpl: ignoringSignalProxyFetch,
      timeouts: {
        live: { headerMs: 20, idleMs: 100, totalMs: 200 },
      },
    });

    await expect(
      client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
    ).rejects.toMatchObject({ kind: 'timeout', retryable: true });

    await new Promise((r) => setTimeout(r, 70));
    expect(seenUrls).toEqual(['/__ai_proxy']);
  });

  it('resets SSE idle timeout on reasoning_content chunks and aborts when stream stalls past idleMs', async () => {
    const encoder = new TextEncoder();

    // Case A: reasoning_content arrives every 35ms (total ~110ms > idleMs 75ms) -> MUST succeed
    const activeReasoningFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n'),
          );
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"step 2"}}]}\n\n'),
          );
          await new Promise((r) => setTimeout(r, 35));
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"Done\\",\\"no_lecture_content\\":false,\\"ops\\":[]}"}}]}\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const activeClient = new PcAiClient({
      fetchImpl: activeReasoningFetch,
      timeouts: {
        live: { headerMs: 200, idleMs: 75, totalMs: 500 },
      },
    });
    const okRes = await activeClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(okRes.rawContent).toContain('"verbatim_heard":"Done"');

    // Case B: emits one chunk then stalls indefinitely -> rejects with timeout PcAiError and aborts signal
    let capturedSignal: AbortSignal | undefined;
    const stalledStreamFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n'),
          );
          // Never sends next chunk or closes
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const stalledClient = new PcAiClient({
      fetchImpl: stalledStreamFetch,
      timeouts: {
        live: { headerMs: 200, idleMs: 45, totalMs: 500 },
      },
    });

    let caughtIdle: unknown = null;
    try {
      await stalledClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    } catch (err) {
      caughtIdle = err;
    }
    expect(isPcAiError(caughtIdle)).toBe(true);
    if (isPcAiError(caughtIdle)) {
      expect(caughtIdle.kind).toBe('timeout');
      expect(caughtIdle.retryable).toBe(true);
    }
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('aborts when continuous trickle exceeds totalMs even if each chunk beats idleMs', async () => {
    const encoder = new TextEncoder();
    let capturedSignal: AbortSignal | undefined;
    let trickleTimer: ReturnType<typeof setInterval> | null = null;

    const trickleFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          trickleTimer = setInterval(() => {
            try {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"."}}]}\n\n'),
              );
            } catch {
              if (trickleTimer) clearInterval(trickleTimer);
            }
          }, 20);
        },
        cancel() {
          if (trickleTimer) clearInterval(trickleTimer);
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({
      fetchImpl: trickleFetch,
      timeouts: {
        live: { headerMs: 200, idleMs: 120, totalMs: 85 },
      },
    });

    let caughtTotal: unknown = null;
    try {
      await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    } catch (err) {
      caughtTotal = err;
    } finally {
      if (trickleTimer) clearInterval(trickleTimer);
    }

    expect(isPcAiError(caughtTotal)).toBe(true);
    if (isPcAiError(caughtTotal)) {
      expect(caughtTotal.kind).toBe('timeout');
      expect(caughtTotal.retryable).toBe(true);
    }
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('5. SSE and JSON edge cases ({}, mid-stream error, thought parts, missing [DONE])', () => {
  it('treats 200 text/event-stream emitting only {} under useResponseFormat as retryable empty_response', async () => {
    const fakeFetch = vi.fn(async () =>
      makeSseResponse(['data: {"choices":[{"delta":{"content":"{}"}}]}\n\n', 'data: [DONE]\n\n']),
    ) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    let caught: unknown = null;
    try {
      await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    } catch (err) {
      caught = err;
    }

    expect(isPcAiError(caught)).toBe(true);
    if (isPcAiError(caught)) {
      expect(caught.kind).toBe('empty_response');
      expect(caught.retryable).toBe(true);
      expect(caught.message).toBe('Server returned an unexpected response.');
    }
  });

  it('throws structured PcAiError on mid-stream chunkJson.error even after partial content was emitted', async () => {
    const fakeFetch = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"Partial"}}]}\n\n',
        'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Rate limit hit","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"12s"}]}}\n\n',
      ]),
    ) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    let caught: unknown = null;
    try {
      await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    } catch (err) {
      caught = err;
    }

    expect(isPcAiError(caught)).toBe(true);
    if (isPcAiError(caught)) {
      expect(caught.kind).toBe('rate_limited');
      expect(caught.status).toBe(429);
      expect(caught.retryable).toBe(true);
      expect(caught.retryAfterMs).toBe(12_000);
    }
  });

  it('skips thought/thinking content array parts, ignores extra_content.google.thought_signature, and succeeds without [DONE]', async () => {
    const sseWithBomAndThoughtParts = [
      '\uFEFFdata: {"choices":[{"delta":{"extra_content":{"google":{"thought_signature":"sig_abc"}},"content":[{"thought":true,"text":"secret reasoning"},{"type":"thinking","text":"more reasoning"},{"type":"text","text":"{\\"verbatim_heard\\":\\"Bayes theorem\\","}]}}]}\n\n',
      'data: {"choices":[{"delta":{"content":[{"type":"reasoning","text":"skip me"},{"type":"text","text":"\\"no_lecture_content\\":false,\\"ops\\":[]}"}]}}]}\n\n',
    ];
    const fakeFetch = vi.fn(async () =>
      makeSseResponse(sseWithBomAndThoughtParts),
    ) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    const res = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(res.rawContent).toBe('{"verbatim_heard":"Bayes theorem","no_lecture_content":false,"ops":[]}');
    expect(res.rawContent).not.toContain('secret reasoning');
    expect(res.rawContent).not.toContain('more reasoning');
    expect(res.rawContent).not.toContain('skip me');
  });

  it('exits SSE read loop immediately on data: [DONE] without timing out when keep-alive stream stays open', async () => {
    const encoder = new TextEncoder();
    let streamCancelled = false;
    const keepAliveFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"Keep-alive done\\",\\"no_lecture_content\\":false,\\"ops\\":[]}"}}]}\n\ndata: [DONE]\n\n',
            ),
          );
          // Intentionally leave stream open past idleMs/totalMs to simulate HTTP keep-alive proxy
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({
      fetchImpl: keepAliveFetch,
      timeouts: {
        live: { headerMs: 200, idleMs: 50, totalMs: 120 },
      },
    });
    const res = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
    expect(res.rawContent).toBe(
      '{"verbatim_heard":"Keep-alive done","no_lecture_content":false,"ops":[]}',
    );
    await vi.waitFor(() => expect(streamCancelled).toBe(true));
  });

  it('classifies HTTP 200 JSON containing array-wrapped Google error and end-to-end HTTP 429 Retry-After responses', async () => {
    const http200ErrFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            { error: { code: 503, status: 'UNAVAILABLE', message: 'Backend overloaded' } },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    const client200 = new PcAiClient({ fetchImpl: http200ErrFetch });
    await expect(
      client200.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
    ).rejects.toMatchObject({ kind: 'server_overloaded', status: 503, retryable: true });

    const http429Fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            {
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Too many requests',
              },
            },
          ]),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '15' },
          },
        ),
    ) as unknown as typeof fetch;

    const client429 = new PcAiClient({ fetchImpl: http429Fetch });
    await expect(
      client429.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
    ).rejects.toMatchObject({
      kind: 'rate_limited',
      status: 429,
      retryable: true,
      retryAfterMs: 15_000,
    });
  });
});

describe('6. consolidateDrafts primary -> fallback policy', () => {
  it('falls back from primary to fallback on quota_exhausted and not_found, but NOT on auth', async () => {
    const quotaModels: string[] = [];
    const quotaFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      quotaModels.push(body.model);
      if (body.model === 'gemini-2.5-pro') {
        return new Response(
          JSON.stringify([
            {
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded, limit: 0 for gemini-2.5-pro',
              },
            },
          ]),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"ops":[]}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const quotaClient = new PcAiClient({ fetchImpl: quotaFetch });
    const res = await quotaClient.consolidateDrafts(GOOGLE_SETTINGS, 'sys', '{"draft_blocks":[]}', {
      primary: 'gemini-2.5-pro',
      fallback: 'gemini-2.5-flash',
    });
    expect(res.rawContent).toBe('{"ops":[]}');
    expect(quotaModels).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);

    const authModels: string[] = [];
    const authFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      authModels.push(body.model);
      return new Response('{"error":{"code":401,"message":"invalid key"}}', {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const authClient = new PcAiClient({ fetchImpl: authFetch });
    let authErr: unknown = null;
    try {
      await authClient.consolidateDrafts(GOOGLE_SETTINGS, 'sys', '{"draft_blocks":[]}', {
        primary: 'gemini-2.5-pro',
        fallback: 'gemini-2.5-flash',
      });
    } catch (err) {
      authErr = err;
    }
    expect(isPcAiError(authErr)).toBe(true);
    if (isPcAiError(authErr)) expect(authErr.kind).toBe('auth');
    expect(authModels).toEqual(['gemini-2.5-pro']);

    // Also verifies fallback on empty_response ({} SSE) and bad_request (400)
    const emptyModels: string[] = [];
    const emptyFallbackFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      emptyModels.push(body.model);
      if (body.model === 'gemini-2.5-pro') {
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"{}"}}]}\n\n']);
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"ops":[]}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const emptyClient = new PcAiClient({ fetchImpl: emptyFallbackFetch });
    const emptyRes = await emptyClient.consolidateDrafts(
      GOOGLE_SETTINGS,
      'sys',
      '{"draft_blocks":[]}',
      { primary: 'gemini-2.5-pro', fallback: 'gemini-2.5-flash' },
    );
    expect(emptyRes.rawContent).toBe('{"ops":[]}');
    expect(emptyModels).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
  });
});

function makeMockProxyPair() {
  const reqEmitter = new EventEmitter();
  const socket = { remoteAddress: '127.0.0.1', destroyed: false };
  const req = Object.assign(reqEmitter, {
    url: '/__ai_proxy',
    method: 'POST',
    headers: { host: '127.0.0.1:5173' },
    socket,
  }) as unknown as IncomingMessage;
  const headers = new Map<string, string>();
  const writtenChunks: string[] = [];
  const state = { headersFlushed: false, resEnded: false };
  const resEmitter = new EventEmitter();
  const res = Object.assign(resEmitter, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader: (k: string, v: string) => {
      headers.set(k.toLowerCase(), v);
    },
    flushHeaders: () => {
      state.headersFlushed = true;
      (res as { headersSent: boolean }).headersSent = true;
    },
    write: (chunk: Uint8Array | string) => {
      (res as { headersSent: boolean }).headersSent = true;
      writtenChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
    end: (body?: string) => {
      (res as { headersSent: boolean }).headersSent = true;
      if (body) writtenChunks.push(body);
      state.resEnded = true;
      (res as { writableEnded: boolean }).writableEnded = true;
    },
  }) as unknown as ServerResponse;
  return { reqEmitter, req, res, headers, writtenChunks, state };
}

describe('7. Vite /__ai_proxy — Retry-After forwarding, non-2xx SSE handling, 504 header timeout & SSE idle abort', () => {
  it('forwards Retry-After on 429 and 503 responses and reads non-2xx text/event-stream as full body instead of streaming', async () => {
    const fetch429 = vi.fn(
      async () =>
        new Response('[{"error":{"code":429,"message":"Too many requests"}}]', {
          status: 429,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Retry-After': '29',
          },
        }),
    ) as unknown as typeof fetch;

    const pair429 = makeMockProxyPair();
    handleAiProxyRequest(pair429.req, pair429.res, vi.fn(), fetch429);
    pair429.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          body: '{"stream":true}',
        }),
      ),
    );
    pair429.reqEmitter.emit('end');

    await vi.waitFor(() => expect(pair429.state.resEnded).toBe(true));
    expect(pair429.res.statusCode).toBe(429);
    expect(pair429.headers.get('retry-after')).toBe('29');
    expect(pair429.headers.get('x-keyleaf-proxy')).toBe('1');
    expect(pair429.state.headersFlushed).toBe(false);
    expect(pair429.writtenChunks.join('')).toContain('Too many requests');

    const fetch503 = vi.fn(
      async () =>
        new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '6',
          },
        }),
    ) as unknown as typeof fetch;

    const pair503 = makeMockProxyPair();
    handleAiProxyRequest(pair503.req, pair503.res, vi.fn(), fetch503);
    pair503.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          body: '{}',
        }),
      ),
    );
    pair503.reqEmitter.emit('end');

    await vi.waitFor(() => expect(pair503.state.resEnded).toBe(true));
    expect(pair503.res.statusCode).toBe(503);
    expect(pair503.headers.get('retry-after')).toBe('6');
    expect(pair503.headers.get('x-keyleaf-proxy')).toBe('1');
  });

  it('returns 504 with x-keyleaf-proxy header and aborts upstream signal on header timeout', async () => {
    let capturedSignal: AbortSignal | undefined;
    const stalledFetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {
        // Intentionally never resolves
      });
    }) as unknown as typeof fetch;

    const timeouts: AiProxyTimeouts = {
      headersTimeoutMs: 40,
      streamIdleTimeoutMs: 100,
      totalTimeoutMs: 250,
    };
    const pair = makeMockProxyPair();
    handleAiProxyRequest(pair.req, pair.res, vi.fn(), stalledFetch, timeouts);
    pair.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          body: '{}',
        }),
      ),
    );
    pair.reqEmitter.emit('end');

    await vi.waitFor(() => expect(pair.state.resEnded).toBe(true), { timeout: 1000 });
    expect(pair.res.statusCode).toBe(504);
    expect(pair.headers.get('x-keyleaf-proxy')).toBe('1');
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('aborts upstream and ends response when SSE stream stalls past streamIdleTimeoutMs', async () => {
    let capturedSignal: AbortSignal | undefined;
    const encoder = new TextEncoder();
    const stalledSseFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'),
          );
          // Stall indefinitely after first chunk
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const timeouts: AiProxyTimeouts = {
      headersTimeoutMs: 200,
      streamIdleTimeoutMs: 45,
      totalTimeoutMs: 500,
    };
    const pair = makeMockProxyPair();
    handleAiProxyRequest(pair.req, pair.res, vi.fn(), stalledSseFetch, timeouts);
    pair.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
          body: '{"stream":true}',
        }),
      ),
    );
    pair.reqEmitter.emit('end');

    await vi.waitFor(() => expect(pair.state.resEnded).toBe(true), { timeout: 1000 });
    expect(pair.state.headersFlushed).toBe(true);
    expect(pair.writtenChunks.join('')).toContain('"hello"');
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('8. pcAiPipeline — re-exports, processAudioChunk {} defense-in-depth, and rebuildFromSpeechChunks error handling', () => {
  it('re-exports PcAiError and isPcAiError from pcAiPipeline', () => {
    expect(PcAiErrorFromPipeline).toBe(PcAiError);
    expect(isPcAiErrorFromPipeline).toBe(isPcAiError);
  });

  it('throws retryable empty_response in processAudioChunk when rawContent lacks expected patch keys ({} or refusal prose)', async () => {
    for (const badContent of ['{}', '  { }  ', 'I cannot process this audio clip.']) {
      const engine = new LiveNoteSynthesisEngine({
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn().mockResolvedValue({ rawContent: badContent, latencyMs: 12 }),
          consolidateDrafts: vi.fn(),
        },
      });

      let caught: unknown = null;
      try {
        await engine.processAudioChunk({
          lectureId: 'lec_empty',
          glossaryHint: '',
          settings: GOOGLE_SETTINGS,
          getCurrentBlocks: () => [],
          wavBytes: SAMPLE_WAV,
          startMs: 0,
          endMs: 5000,
        });
      } catch (err) {
        caught = err;
      }

      expect(isPcAiError(caught), `Expected PcAiError for rawContent=${badContent}`).toBe(true);
      if (isPcAiError(caught)) {
        expect(caught.kind).toBe('empty_response');
        expect(caught.retryable).toBe(true);
        expect(caught.message).toBe('Server returned an unexpected response.');
      }
    }

    // Valid quiet chunk with explicit no_lecture_content: true MUST still succeed
    const quietEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({ no_lecture_content: true }),
          latencyMs: 10,
        }),
        consolidateDrafts: vi.fn(),
      },
    });
    const quietRes = await quietEngine.processAudioChunk({
      lectureId: 'lec_quiet',
      glossaryHint: '',
      settings: GOOGLE_SETTINGS,
      getCurrentBlocks: () => [],
      wavBytes: SAMPLE_WAV,
      startMs: 0,
      endMs: 5000,
    });
    expect(quietRes.committed).toBe(true);
    expect(quietRes.ops).toEqual([]);
  });

  it('aborts rebuildFromSpeechChunks immediately on fatal quota_exhausted/auth without hammering remaining chunks or running consolidation', async () => {
    for (const fatalErr of [
      new PcAiError(
        'quota_exhausted',
        'Usage limit reached for this note mode. Switch modes or try again later.',
        { status: 429, retryable: false },
      ),
      new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false }),
    ]) {
      const completeAudioChunk = vi.fn().mockRejectedValue(fatalErr);
      const consolidateDrafts = vi.fn();
      const onError = vi.fn();
      const pendingUpdates: number[] = [];
      const sleepCalls: number[] = [];

      const engine = new LiveNoteSynthesisEngine({
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk,
          consolidateDrafts,
        },
      });

      const summary: RebuildFromChunksResult = await engine.rebuildFromSpeechChunks({
        lectureId: 'lec_fatal',
        lectureTitle: 'Linear Algebra',
        glossaryHint: '',
        settings: GOOGLE_SETTINGS,
        speechChunks: [
          { wavBytes: SAMPLE_WAV, startMs: 0, endMs: 5000 },
          { wavBytes: SAMPLE_WAV, startMs: 5000, endMs: 10_000 },
          { wavBytes: SAMPLE_WAV, startMs: 10_000, endMs: 15_000 },
        ],
        getCurrentBlocks: () => [],
        commitOps: vi.fn(),
        onPendingChunksChange: (n) => pendingUpdates.push(n),
        onError,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      });

      expect(completeAudioChunk).toHaveBeenCalledTimes(1);
      expect(consolidateDrafts).not.toHaveBeenCalled();
      expect(sleepCalls).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(fatalErr);
      expect(pendingUpdates.at(-1)).toBe(0);
      expect(summary).toEqual({
        processedChunks: 0,
        failedChunks: 1,
        abortedEarly: true,
        fatalError: fatalErr,
        lastError: fatalErr,
      });
    }
  });

  it('retries transient 429/503 up to 2x honoring capped retryAfterMs and succeeds cleanly, preserving pendingChunks [1, 1, 0]', async () => {
    let attempts = 0;
    const sleepCalls: number[] = [];
    const pendingUpdates: number[] = [];
    let blocks: NoteBlock[] = [];
    let rev = 1;

    const completeAudioChunk = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
          status: 429,
          retryable: true,
          retryAfterMs: 4_000,
        });
      }
      if (attempts === 2) {
        throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
          status: 503,
          retryable: true,
          retryAfterMs: 60_000, // Should be capped!
        });
      }
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Eigenvalues satisfy det(A - lambda I) = 0.',
          no_lecture_content: false,
          ops: [
            {
              op: 'append_block',
              type: 'bullet',
              content_md: 'Eigenvalues satisfy $\\det(A - \\lambda I) = 0$.',
            },
          ],
        }),
        latencyMs: 20,
      };
    });

    const consolidateDrafts = vi.fn(async () => ({
      rawContent: JSON.stringify({ ops: [] }),
      latencyMs: 15,
    }));

    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts,
      },
    });

    const summary = await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_retry',
      lectureTitle: 'Linear Algebra',
      glossaryHint: '',
      settings: GOOGLE_SETTINGS,
      speechChunks: [{ wavBytes: SAMPLE_WAV, startMs: 0, endMs: 5000 }],
      getCurrentBlocks: () => blocks,
      commitOps: (ops) => {
        blocks = applySanitizedOpsToBlocks('lec_retry', blocks, ++rev, ops).blocks;
      },
      onPendingChunksChange: (n) => pendingUpdates.push(n),
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(attempts).toBe(3);
    expect(sleepCalls).toHaveLength(2);
    expect(sleepCalls[0]).toBe(4_000);
    expect(sleepCalls[1]).toBeLessThanOrEqual(20_000);
    expect(sleepCalls[1]).toBeGreaterThan(0);
    expect(pendingUpdates).toEqual([1, 1, 0]);
    expect(blocks).toHaveLength(1);
    expect(consolidateDrafts).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({
      processedChunks: 1,
      failedChunks: 0,
      abortedEarly: false,
      fatalError: null,
      lastError: null,
    });
  });

  it('respects isCancelled() during retry backoff and always resets pendingChunks to 0', async () => {
    let cancelled = false;
    const pendingUpdates: number[] = [];
    const completeAudioChunk = vi.fn().mockRejectedValue(
      new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
        retryable: true,
        retryAfterMs: 2_000,
      }),
    );
    const consolidateDrafts = vi.fn();

    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts,
      },
    });

    const summary = await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_cancel',
      lectureTitle: 'Calculus',
      glossaryHint: '',
      settings: GOOGLE_SETTINGS,
      speechChunks: [
        { wavBytes: SAMPLE_WAV, startMs: 0, endMs: 5000 },
        { wavBytes: SAMPLE_WAV, startMs: 5000, endMs: 10_000 },
      ],
      getCurrentBlocks: () => [],
      commitOps: vi.fn(),
      onPendingChunksChange: (n) => pendingUpdates.push(n),
      isCancelled: () => cancelled,
      sleep: async () => {
        cancelled = true;
      },
    });

    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(consolidateDrafts).not.toHaveBeenCalled();
    expect(pendingUpdates.at(-1)).toBe(0);
    expect(summary.processedChunks).toBe(0);
    expect(summary.abortedEarly).toBe(true);
  });
});

describe('9. Differential-review proxy & PcAiClient hardening', () => {
  const TARGET_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

  function emitProxyPayload(
    pair: ReturnType<typeof makeMockProxyPair>,
    payload: unknown,
  ): void {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    pair.reqEmitter.emit('data', Buffer.from(raw, 'utf8'));
    pair.reqEmitter.emit('end');
  }

  describe('DA-3 / RT-1 + RT-11b — mid-stream SSE error frames, AsyncIterable timeout, and truncated JSON check', () => {
    it('writes a newline-prefixed 504 SSE error frame on mid-stream proxy timeout (even mid-line) and preserves resEnded', async () => {
      const encoder = new TextEncoder();
      const midLineStallFetch = vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            // Partial line with NO trailing newline
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial'));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }) as unknown as typeof fetch;

      const pair = makeMockProxyPair();
      handleAiProxyRequest(pair.req, pair.res, vi.fn(), midLineStallFetch, {
        headersTimeoutMs: 200,
        streamIdleTimeoutMs: 35,
        totalTimeoutMs: 500,
      });
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{"stream":true}' });

      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true), { timeout: 1000 });
      const combined = pair.writtenChunks.join('');
      expect(combined).toContain(
        '\n\ndata: {"error":{"code":504,"message":"Upstream stream timed out"}}\n\n',
      );

      // End-to-end: PcAiClient parses that mid-line-separated SSE error frame as retryable 504 timeout
      const client = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse([combined])) as unknown as typeof fetch,
      });
      await expect(
        client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'timeout', status: 504, retryable: true });
    });

    it('writes a newline-prefixed 502 SSE error frame on mid-stream upstream read error when client is open, and omits it after client close', async () => {
      const encoder = new TextEncoder();
      let errorStream!: (err: unknown) => void;
      const errFetch = vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n'));
            errorStream = (e) => controller.error(e);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const openPair = makeMockProxyPair();
      handleAiProxyRequest(openPair.req, openPair.res, vi.fn(), errFetch);
      emitProxyPayload(openPair, { targetUrl: TARGET_URL, body: '{"stream":true}' });
      await vi.waitFor(() => expect(openPair.writtenChunks.length).toBeGreaterThan(0));
      errorStream(new Error('ECONNRESET'));

      await vi.waitFor(() => expect(openPair.state.resEnded).toBe(true), { timeout: 1000 });
      expect(openPair.writtenChunks.join('')).toContain(
        '\n\ndata: {"error":{"code":502,"message":"Upstream stream failed"}}\n\n',
      );

      // When client closed first, proxy MUST NOT emit an SSE error frame
      let errorClosedStream!: (err: unknown) => void;
      const closedFetch = vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n'));
            errorClosedStream = (e) => controller.error(e);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const closedPair = makeMockProxyPair();
      handleAiProxyRequest(closedPair.req, closedPair.res, vi.fn(), closedFetch);
      emitProxyPayload(closedPair, { targetUrl: TARGET_URL, body: '{"stream":true}' });
      await vi.waitFor(() => expect(closedPair.writtenChunks.length).toBeGreaterThan(0));
      (closedPair.req.socket as { destroyed: boolean }).destroyed = true;
      closedPair.reqEmitter.emit('close');
      errorClosedStream(new Error('aborted'));

      await vi.waitFor(() => expect(closedPair.state.resEnded).toBe(true), { timeout: 1000 });
      expect(closedPair.writtenChunks.join('')).not.toContain('"error"');
    });

    it('races AsyncIterable fallback iterator.next() with timeout when iterator ignores AbortSignal', async () => {
      const encoder = new TextEncoder();
      let returned = false;
      let calls = 0;
      const stalledAsyncBody = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              calls += 1;
              if (calls === 1) {
                return Promise.resolve({
                  done: false as const,
                  value: encoder.encode('data: {"choices":[{"delta":{"content":"chunk1"}}]}\n\n'),
                });
              }
              return new Promise<IteratorResult<Uint8Array>>(() => {
                // Intentionally ignores AbortSignal
              });
            },
            return() {
              returned = true;
              return Promise.resolve({ done: true as const, value: undefined });
            },
          };
        },
      };

      const asyncIterFetch = vi.fn(async () => ({
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
        body: stalledAsyncBody,
      })) as unknown as typeof fetch;

      const pair = makeMockProxyPair();
      handleAiProxyRequest(pair.req, pair.res, vi.fn(), asyncIterFetch, {
        headersTimeoutMs: 200,
        streamIdleTimeoutMs: 35,
        totalTimeoutMs: 500,
      });
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{"stream":true}' });

      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true), { timeout: 1000 });
      expect(returned).toBe(true);
      expect(pair.writtenChunks.join('')).toContain(
        '\n\ndata: {"error":{"code":504,"message":"Upstream stream timed out"}}\n\n',
      );
    });

    it('rejects truncated JSON on SSE EOF without [DONE] or finish_reason, while accepting balanced LaTeX and fenced JSON', async () => {
      for (const truncated of [
        '{"verbatim_heard":"partial","ops":[',
        '{"verbatim_heard":"unclosed string',
        '```json\n{"verbatim_heard":"cut off","ops":[{',
        '<think>still thinking without close',
        '{"a":1}]',
      ]) {
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: truncated } }] })}\n\n`;
        const client = new PcAiClient({
          fetchImpl: vi.fn(async () => makeSseResponse([sse])) as unknown as typeof fetch,
        });
        await expect(
          client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
          `Expected truncated JSON rejected: ${truncated}`,
        ).rejects.toMatchObject({ kind: 'network', retryable: true });
      }

      // Buffered SSE fallback (no getReader) also rejects truncated JSON without [DONE]/finish_reason
      const bufferedTruncatedSse = `data: ${JSON.stringify({
        choices: [{ delta: { content: '{"verbatim_heard":"cut","ops":[' } }],
      })}\n\n`;
      const bufferedClient = new PcAiClient({
        fetchImpl: vi.fn(async () => ({
          status: 200,
          headers: new Headers({ 'Content-Type': 'text/event-stream' }),
          body: null,
          text: async () => bufferedTruncatedSse,
        })) as unknown as typeof fetch,
      });
      await expect(
        bufferedClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'network', retryable: true });

      // Valid unescaped LaTeX (\theta, \frac), escaped quotes, and ```json fences MUST pass without [DONE]
      const validRawLatex =
        '{"verbatim_heard":"Độ phức tạp \\theta(n) và \\frac{n}{2} \\"ok\\"","no_lecture_content":false,"ops":[]}';
      const validFenced =
        '```json\n{"verbatim_heard":"Định lý \\alpha + \\beta","no_lecture_content":false,"ops":[]}\n```';
      const validWithThink =
        '<think>notes</think>```json\n{"verbatim_heard":"\\frac{1}{n}","no_lecture_content":false,"ops":[]}\n```';
      for (const valid of [validRawLatex, validFenced, validWithThink]) {
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: valid } }] })}\n\n`;
        const client = new PcAiClient({
          fetchImpl: vi.fn(async () => makeSseResponse([sse])) as unknown as typeof fetch,
        });
        const res = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
        expect(res.rawContent).toBe(valid);
      }

      // Explicit finish_reason or [DONE] allows downstream repair instead of throwing truncation network error
      const withFinishReason = `data: ${JSON.stringify({
        choices: [{ delta: { content: '{"verbatim_heard":"cut' }, finish_reason: 'stop' }],
      })}\n\n`;
      const finishClient = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse([withFinishReason])) as unknown as typeof fetch,
      });
      const finishRes = await finishClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
      expect(finishRes.rawContent).toBe('{"verbatim_heard":"cut');
    });

    it('evaluates unclosed fenced SSE JSON with 50k internal spaces in linear time and strips valid closing fences', async () => {
      const padding = ' '.repeat(50_000);
      const balancedUnclosed = `\`\`\`json\n{"ops":[{"md":"${padding}"}]}`;
      const balancedSse = `data: ${JSON.stringify({
        choices: [{ delta: { content: balancedUnclosed } }],
      })}\n\n`;
      const balancedClient = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse([balancedSse])) as unknown as typeof fetch,
      });
      const t0 = performance.now();
      const balancedRes = await balancedClient.completeAudioChunk(
        GOOGLE_SETTINGS,
        'sys',
        'ctx',
        SAMPLE_WAV,
      );
      expect(performance.now() - t0).toBeLessThan(150);
      expect(balancedRes.rawContent).toBe(balancedUnclosed);

      const truncatedUnclosed = `\`\`\`json\n{"ops":[{"md":"${padding}"`;
      const truncatedSse = `data: ${JSON.stringify({
        choices: [{ delta: { content: truncatedUnclosed } }],
      })}\n\n`;
      const truncatedClient = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse([truncatedSse])) as unknown as typeof fetch,
      });
      const t1 = performance.now();
      await expect(
        truncatedClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'network', retryable: true });
      expect(performance.now() - t1).toBeLessThan(150);

      for (const validFenced of [
        '```json\n{"verbatim_heard":"ok","ops":[]}\n```   \n',
        '```json\r\n{"verbatim_heard":"ok","ops":[]}\r\n\t``` \t\r\n',
        '```json\n{"verbatim_heard":"ok","ops":[]}  `  ',
      ]) {
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: validFenced } }] })}\n\n`;
        const client = new PcAiClient({
          fetchImpl: vi.fn(async () => makeSseResponse([sse])) as unknown as typeof fetch,
        });
        const res = await client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
        expect(res.rawContent).toBe(validFenced);
      }

      // Four trailing backticks leaves one stray tick after stripping at most 3 -> rejected
      const fourTickSse = `data: ${JSON.stringify({
        choices: [{ delta: { content: '```json\n{"ops":[]}\n````' } }],
      })}\n\n`;
      const fourTickClient = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse([fourTickSse])) as unknown as typeof fetch,
      });
      await expect(
        fourTickClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'network', retryable: true });
    });
  });

  describe('RT-2 — linear SSE sniffer and inline <think> scanner (no polynomial ReDoS)', () => {
    it('evaluates 20k-newline non-SSE buffered fallback in linear time and still sniffs horizontal-indented SSE', async () => {
      const payload = `${'\n'.repeat(20_000)}not-sse`;
      const client = new PcAiClient({
        fetchImpl: vi.fn(async () => ({
          status: 200,
          headers: new Headers({ 'Content-Type': 'text/plain' }),
          body: null,
          text: async () => payload,
        })) as unknown as typeof fetch,
      });

      const t0 = performance.now();
      await expect(
        client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'empty_response' });
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(80);

      const indentedSse =
        '  \t\uFEFFdata: \t{"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"ok\\",\\"ops\\":[]}"}}]}\n\ndata: [DONE]\n';
      const sseClient = new PcAiClient({
        fetchImpl: vi.fn(async () => ({
          status: 200,
          headers: new Headers({ 'Content-Type': 'text/plain' }),
          body: null,
          text: async () => indentedSse,
        })) as unknown as typeof fetch,
      });
      const res = await sseClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
      expect(res.rawContent).toBe('{"verbatim_heard":"ok","ops":[]}');
    });

    it('strips <think> blocks in askLectureQuestion in linear time and handles uppercase tags and Unicode İ safely', async () => {
      const manyUnclosed = '<think>'.repeat(12_000);
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: manyUnclosed } }] })}\n\n`,
        'data: {"choices":[{"delta":{"content":"</think>Final answer."}}]}\n\n',
        'data: [DONE]\n\n',
      ];
      const events: Array<{ phase: string; text: string }> = [];
      const client = new PcAiClient({
        fetchImpl: vi.fn(async () => makeSseResponse(sse)) as unknown as typeof fetch,
      });
      const t0 = performance.now();
      const res = await client.askLectureQuestion(
        GOOGLE_SETTINGS,
        [{ role: 'user', content: 'Hi' }],
        (ev) => events.push(ev),
      );
      expect(performance.now() - t0).toBeLessThan(100);
      expect(events[0]).toEqual({ phase: 'thinking', text: '' });
      expect(events.at(-1)).toEqual({ phase: 'content', text: 'Final answer.' });
      expect(res.answerMd).toBe('Final answer.');

      // Dotted capital İ (\u0130) expands length under .toLowerCase() in JS; ASCII scan preserves indices
      const unicodeEvents: Array<{ phase: string; text: string }> = [];
      const unicodeClient = new PcAiClient({
        fetchImpl: vi.fn(async () =>
          makeSseResponse([
            'data: {"choices":[{"delta":{"content":"İstanbul <THINK>hidden</THINK> rocks"}}]}\n\n',
            'data: [DONE]\n\n',
          ]),
        ) as unknown as typeof fetch,
      });
      await unicodeClient.askLectureQuestion(
        GOOGLE_SETTINGS,
        [{ role: 'user', content: 'Hi' }],
        (ev) => unicodeEvents.push(ev),
      );
      expect(unicodeEvents.at(-1)).toEqual({ phase: 'content', text: 'İstanbul  rocks' });
    });
  });

  describe('RT-9 — Retry-After validation, non-2xx scoping, and unconsumed upstream body cancel', () => {
    it('does not forward Retry-After on 2xx responses and drops CTL/oversized Retry-After on 429/503 without throwing', async () => {
      // 2xx SSE should NOT forward Retry-After
      const pair2xxSse = makeMockProxyPair();
      handleAiProxyRequest(
        pair2xxSse.req,
        pair2xxSse.res,
        vi.fn(),
        vi.fn(async () => makeSseResponse(['data: [DONE]\n\n'], { 'Retry-After': '10' })) as unknown as typeof fetch,
      );
      emitProxyPayload(pair2xxSse, { targetUrl: TARGET_URL, body: '{}' });
      await vi.waitFor(() => expect(pair2xxSse.state.resEnded).toBe(true));
      expect(pair2xxSse.res.statusCode).toBe(200);
      expect(pair2xxSse.headers.has('retry-after')).toBe(false);

      // 2xx JSON should NOT forward Retry-After
      const pair2xxJson = makeMockProxyPair();
      handleAiProxyRequest(
        pair2xxJson.req,
        pair2xxJson.res,
        vi.fn(),
        vi.fn(
          async () =>
            new Response('{"ok":true}', {
              status: 200,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '10' },
            }),
        ) as unknown as typeof fetch,
      );
      emitProxyPayload(pair2xxJson, { targetUrl: TARGET_URL, body: '{}' });
      await vi.waitFor(() => expect(pair2xxJson.state.resEnded).toBe(true));
      expect(pair2xxJson.headers.has('retry-after')).toBe(false);

      // 429 with CTL byte (\x01) or >64 chars must NOT throw ERR_INVALID_CHAR and must preserve 429
      for (const badRetryAfter of ['5\x01', '5\x7f', '1'.repeat(65)]) {
        const pair429 = makeMockProxyPair();
        const origSetHeader = pair429.res.setHeader.bind(pair429.res);
        pair429.res.setHeader = ((name: string, value: string) => {
          validateHeaderValue(name, value);
          return origSetHeader(name, value);
        }) as ServerResponse['setHeader'];

        handleAiProxyRequest(
          pair429.req,
          pair429.res,
          vi.fn(),
          vi.fn(
            async () =>
              new Response('{"error":{"code":429,"message":"slow"}}', {
                status: 429,
                headers: { 'Content-Type': 'application/json', 'Retry-After': badRetryAfter },
              }),
          ) as unknown as typeof fetch,
        );
        emitProxyPayload(pair429, { targetUrl: TARGET_URL, body: '{}' });
        await vi.waitFor(() => expect(pair429.state.resEnded).toBe(true));
        expect(pair429.res.statusCode).toBe(429);
        expect(pair429.headers.has('retry-after')).toBe(false);
      }
    });

    it('cancels unconsumed upstream.body in outer catch when header handling throws before streaming', async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      const pair = makeMockProxyPair();
      const origSetHeader = pair.res.setHeader.bind(pair.res);
      let threwOnce = false;
      pair.res.setHeader = ((name: string, value: string) => {
        if (!threwOnce && name.toLowerCase() === 'cache-control') {
          threwOnce = true;
          throw new Error('forced setHeader failure');
        }
        return origSetHeader(name, value);
      }) as ServerResponse['setHeader'];

      handleAiProxyRequest(
        pair.req,
        pair.res,
        vi.fn(),
        vi.fn(
          async () =>
            new Response(body, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        ) as unknown as typeof fetch,
      );
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{}' });
      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
      expect(pair.res.statusCode).toBe(502);
      await vi.waitFor(() => expect(cancelled).toBe(true));
    });
  });

  describe('RT-11a/c/d — outbound header allowlist, 400 body validation, and late fetch body cancel', () => {
    it('forwards only allowlisted outbound headers, defaults content-type, and forces PROXY_HOP_HEADER=1', async () => {
      const fakeFetch = vi.fn(
        async () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ) as unknown as typeof fetch;

      const pair = makeMockProxyPair();
      handleAiProxyRequest(pair.req, pair.res, vi.fn(), fakeFetch);
      emitProxyPayload(pair, {
        targetUrl: TARGET_URL,
        headers: {
          Accept: 'text/event-stream',
          Authorization: 'Bearer tok',
          'CF-Access-Client-Id': 'cid',
          'CF-Access-Client-Secret': 'csec',
          Cookie: 'session=secret',
          'X-Forwarded-For': '127.0.0.1',
          'Metadata-Flavor': 'Google',
          'Proxy-Authorization': 'Basic abc',
          Origin: 'https://evil.example',
          Referer: 'https://evil.example/',
          'X-Keyleaf-Proxy-Hop': '0',
        },
        body: '{}',
      });

      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
      const [, init] = vi.mocked(fakeFetch).mock.calls[0]!;
      const sent = new Headers(init?.headers);
      expect(sent.get('content-type')).toBe('application/json');
      expect(sent.get('accept')).toBe('text/event-stream');
      expect(sent.get('authorization')).toBe('Bearer tok');
      expect(sent.get('cf-access-client-id')).toBe('cid');
      expect(sent.get('cf-access-client-secret')).toBe('csec');
      expect(sent.get('x-keyleaf-proxy-hop')).toBe('1');
      expect(sent.has('cookie')).toBe(false);
      expect(sent.has('x-forwarded-for')).toBe(false);
      expect(sent.has('metadata-flavor')).toBe(false);
      expect(sent.has('proxy-authorization')).toBe(false);
      expect(sent.has('origin')).toBe(false);
      expect(sent.has('referer')).toBe(false);
    });

    it('returns HTTP 400 (not 502) on malformed JSON or invalid body/headers shape', async () => {
      const badPayloads: Array<string | unknown> = [
        '{not-json',
        'null',
        '[]',
        '"string"',
        { targetUrl: 123 },
        { targetUrl: TARGET_URL, headers: 'bad' },
        { targetUrl: TARGET_URL, headers: [] },
        { targetUrl: TARGET_URL, headers: null },
        { targetUrl: TARGET_URL, headers: { Authorization: 123 } },
        { targetUrl: TARGET_URL, headers: { Authorization: 'bad\r\nheader' } },
        { targetUrl: TARGET_URL, body: { nested: true } },
      ];

      for (const bad of badPayloads) {
        const fakeFetch = vi.fn() as unknown as typeof fetch;
        const pair = makeMockProxyPair();
        handleAiProxyRequest(pair.req, pair.res, vi.fn(), fakeFetch);
        emitProxyPayload(pair, bad);
        await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
        expect(pair.res.statusCode, `Expected 400 for ${JSON.stringify(bad)}`).toBe(400);
        expect(pair.headers.get('x-keyleaf-proxy')).toBe('1');
        expect(fakeFetch).not.toHaveBeenCalled();
      }
    });

    it('cancels late-resolved fetch Response.body after timeout in both proxy and PcAiClient', async () => {
      let proxyLateCancelled = false;
      const proxyLateFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              const body = new ReadableStream<Uint8Array>({
                cancel() {
                  proxyLateCancelled = true;
                },
              });
              resolve(new Response(body, { status: 200 }));
            }, 40);
          }),
      ) as unknown as typeof fetch;

      const pair = makeMockProxyPair();
      handleAiProxyRequest(pair.req, pair.res, vi.fn(), proxyLateFetch, {
        headersTimeoutMs: 15,
        streamIdleTimeoutMs: 100,
        totalTimeoutMs: 200,
      });
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{}' });
      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
      expect(pair.res.statusCode).toBe(504);
      await vi.waitFor(() => expect(proxyLateCancelled).toBe(true), { timeout: 500 });

      let clientLateCancelled = false;
      const clientLateFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              const body = new ReadableStream<Uint8Array>({
                cancel() {
                  clientLateCancelled = true;
                },
              });
              resolve(new Response(body, { status: 200 }));
            }, 40);
          }),
      ) as unknown as typeof fetch;

      const client = new PcAiClient({
        fetchImpl: clientLateFetch,
        timeouts: { live: { headerMs: 15, idleMs: 100, totalMs: 200 } },
      });
      await expect(
        client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'timeout' });
      await vi.waitFor(() => expect(clientLateCancelled).toBe(true), { timeout: 500 });
    });
  });

  describe('RT-3 / DA-11 + RT-6 — body/stream byte caps, body-read timeout, req error, backpressure, idle reset, and no-newline [DONE]', () => {
    it('returns 413 when proxy inbound request exceeds 25 MiB (header or streamed chunks)', async () => {
      const fakeFetch = vi.fn() as unknown as typeof fetch;

      // Via Content-Length header
      const headerPair = makeMockProxyPair();
      headerPair.req.headers['content-length'] = String(25 * 1024 * 1024 + 1);
      handleAiProxyRequest(headerPair.req, headerPair.res, vi.fn(), fakeFetch);
      await vi.waitFor(() => expect(headerPair.state.resEnded).toBe(true));
      expect(headerPair.res.statusCode).toBe(413);

      // Via streamed chunks without Content-Length
      const streamPair = makeMockProxyPair();
      handleAiProxyRequest(streamPair.req, streamPair.res, vi.fn(), fakeFetch);
      const bigChunk = Buffer.alloc(9 * 1024 * 1024, 0x61);
      streamPair.reqEmitter.emit('data', bigChunk);
      streamPair.reqEmitter.emit('data', bigChunk);
      streamPair.reqEmitter.emit('data', bigChunk); // 27 MiB > 25 MiB
      streamPair.reqEmitter.emit('end');
      await vi.waitFor(() => expect(streamPair.state.resEnded).toBe(true));
      expect(streamPair.res.statusCode).toBe(413);
      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('times out stalled inbound request body before end (408) and handles req error events cleanly', async () => {
      const slowPair = makeMockProxyPair();
      handleAiProxyRequest(slowPair.req, slowPair.res, vi.fn(), vi.fn() as unknown as typeof fetch, {
        bodyReadTimeoutMs: 30,
      });
      slowPair.reqEmitter.emit('data', Buffer.from('{"targetUrl":'));
      await vi.waitFor(() => expect(slowPair.state.resEnded).toBe(true), { timeout: 500 });
      expect(slowPair.res.statusCode).toBe(408);

      const errPair = makeMockProxyPair();
      handleAiProxyRequest(errPair.req, errPair.res, vi.fn(), vi.fn() as unknown as typeof fetch);
      expect(() => errPair.reqEmitter.emit('error', new Error('socket reset'))).not.toThrow();
      expect(errPair.state.resEnded).toBe(true);
    });

    it('caps proxy non-SSE upstream response at 4 MiB via streaming read, cancelling upstream.body and returning 502', async () => {
      let cancelled = false;
      let pulls = 0;
      const hugeBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 8) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024)); // 1 MiB per pull
        },
        cancel() {
          cancelled = true;
        },
      });
      const pair = makeMockProxyPair();
      handleAiProxyRequest(
        pair.req,
        pair.res,
        vi.fn(),
        vi.fn(
          async () =>
            new Response(hugeBody, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        ) as unknown as typeof fetch,
      );
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{}' });

      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true), { timeout: 1000 });
      expect(pair.res.statusCode).toBe(502);
      await vi.waitFor(() => expect(cancelled).toBe(true));
      expect(pulls).toBeLessThanOrEqual(6);
    });

    it('waits for drain on SSE backpressure when res.once exists and skips cleanly when absent', async () => {
      const encoder = new TextEncoder();
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
          } else if (reads === 2) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'));
          } else {
            controller.close();
          }
        },
      });

      const pair = makeMockProxyPair();
      let writeCount = 0;
      pair.res.write = ((chunk: Uint8Array | string) => {
        writeCount += 1;
        pair.writtenChunks.push(
          typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
        );
        return writeCount !== 1; // Apply backpressure on first chunk
      }) as ServerResponse['write'];

      handleAiProxyRequest(
        pair.req,
        pair.res,
        vi.fn(),
        vi.fn(
          async () =>
            new Response(body, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        ) as unknown as typeof fetch,
      );
      emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{}' });

      await vi.waitFor(() => expect(writeCount).toBe(1));
      await new Promise((r) => setTimeout(r, 25));
      expect(writeCount).toBe(1); // Still paused awaiting drain
      (pair.res as unknown as EventEmitter).emit('drain');
      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
      expect(writeCount).toBe(2);

      // Mock res without .once() must still complete when write() returns false
      const noOnceHeaders = new Map<string, string>();
      const noOnceState = { ended: false };
      const reqEmitter = new EventEmitter();
      const noOnceReq = Object.assign(reqEmitter, {
        url: '/__ai_proxy',
        method: 'POST',
        headers: { host: '127.0.0.1:5173' },
        socket: { remoteAddress: '127.0.0.1', destroyed: false },
      }) as unknown as IncomingMessage;
      const noOnceRes = {
        statusCode: 200,
        writableEnded: false,
        setHeader: (k: string, v: string) => noOnceHeaders.set(k.toLowerCase(), v),
        flushHeaders: () => {},
        write: () => false,
        end: () => {
          noOnceState.ended = true;
          (noOnceRes as { writableEnded: boolean }).writableEnded = true;
        },
      } as unknown as ServerResponse;

      handleAiProxyRequest(
        noOnceReq,
        noOnceRes,
        vi.fn(),
        vi.fn(async () => makeSseResponse(['data: [DONE]\n\n'])) as unknown as typeof fetch,
      );
      reqEmitter.emit('data', Buffer.from(JSON.stringify({ targetUrl: TARGET_URL, body: '{}' })));
      reqEmitter.emit('end');
      await vi.waitFor(() => expect(noOnceState.ended).toBe(true));

      // Mock res with .once() whose write() returns undefined (void) must NOT block awaiting drain
      const voidPair = makeMockProxyPair();
      voidPair.res.write = (() => undefined) as unknown as ServerResponse['write'];
      handleAiProxyRequest(
        voidPair.req,
        voidPair.res,
        vi.fn(),
        vi.fn(async () => makeSseResponse(['data: [DONE]\n\n'])) as unknown as typeof fetch,
      );
      emitProxyPayload(voidPair, { targetUrl: TARGET_URL, body: '{}' });
      await vi.waitFor(() => expect(voidPair.state.resEnded).toBe(true), { timeout: 250 });
    });

    it('caps PcAiClient lineBuf, accumulated SSE content, and non-SSE response text at 4 MiB', async () => {
      // 1. lineBuf without newline > 4 MiB
      let lineBufCancelled = false;
      let linePulls = 0;
      const longLineStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          linePulls += 1;
          if (linePulls > 6) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
        },
        cancel() {
          lineBufCancelled = true;
        },
      });
      const lineBufClient = new PcAiClient({
        fetchImpl: vi.fn(
          async () =>
            new Response(longLineStream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        ) as unknown as typeof fetch,
      });
      await expect(
        lineBufClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'bad_request', retryable: false });
      await vi.waitFor(() => expect(lineBufCancelled).toBe(true));

      // 2. accumulated content > 4 MiB across many valid SSE lines
      let accCancelled = false;
      const halfMbLine = new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(512 * 1024) } }] })}\n\n`,
      );
      let accPulls = 0;
      const accStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          accPulls += 1;
          if (accPulls > 10) {
            controller.close();
            return;
          }
          controller.enqueue(halfMbLine);
        },
        cancel() {
          accCancelled = true;
        },
      });
      const accClient = new PcAiClient({
        fetchImpl: vi.fn(
          async () =>
            new Response(accStream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        ) as unknown as typeof fetch,
      });
      await expect(
        accClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'bad_request', retryable: false });
      await vi.waitFor(() => expect(accCancelled).toBe(true));

      // 3. non-SSE response text > 4 MiB
      let jsonCancelled = false;
      let jsonPulls = 0;
      const hugeJsonStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          jsonPulls += 1;
          if (jsonPulls > 6) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
        },
        cancel() {
          jsonCancelled = true;
        },
      });
      const jsonClient = new PcAiClient({
        fetchImpl: vi.fn(
          async () =>
            new Response(hugeJsonStream, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        ) as unknown as typeof fetch,
      });
      await expect(
        jsonClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'bad_request', retryable: false });
      await vi.waitFor(() => expect(jsonCancelled).toBe(true));
    });

    it('does not refresh SSE idle timer on comment/whitespace-only trickles, and exits immediately on no-newline data: [DONE]', async () => {
      const encoder = new TextEncoder();

      // Case A: SSE comment ':' then spaces every 20ms must still time out at idleMs (60ms), well before totalMs (400ms)
      let timerA: ReturnType<typeof setInterval> | null = null;
      const commentClient = new PcAiClient({
        fetchImpl: vi.fn(async () => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(':'));
              timerA = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(' '));
                } catch {
                  if (timerA) clearInterval(timerA);
                }
              }, 20);
            },
            cancel() {
              if (timerA) clearInterval(timerA);
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }) as unknown as typeof fetch,
        timeouts: { live: { headerMs: 200, idleMs: 60, totalMs: 400 } },
      });
      const t0 = performance.now();
      await expect(
        commentClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'timeout' });
      expect(performance.now() - t0).toBeLessThan(250);
      if (timerA) clearInterval(timerA);

      // Case B: Incomplete `data:` line receiving ONLY spaces must also time out at idleMs (60ms)
      let timerB: ReturnType<typeof setInterval> | null = null;
      const wsDataClient = new PcAiClient({
        fetchImpl: vi.fn(async () => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":'));
              timerB = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode('   '));
                } catch {
                  if (timerB) clearInterval(timerB);
                }
              }, 20);
            },
            cancel() {
              if (timerB) clearInterval(timerB);
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }) as unknown as typeof fetch,
        timeouts: { live: { headerMs: 200, idleMs: 60, totalMs: 400 } },
      });
      const t1 = performance.now();
      await expect(
        wsDataClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
      ).rejects.toMatchObject({ kind: 'timeout' });
      expect(performance.now() - t1).toBeLessThan(250);
      if (timerB) clearInterval(timerB);

      // Case C: Trailing `data: [DONE]` without '\n' on an open keep-alive stream finishes immediately
      let doneCancelled = false;
      const doneNoNewlineClient = new PcAiClient({
        fetchImpl: vi.fn(async () => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"no-nl\\",\\"ops\\":[]}"}}]}\n\ndata: [DONE]',
                ),
              );
            },
            cancel() {
              doneCancelled = true;
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }) as unknown as typeof fetch,
        timeouts: { live: { headerMs: 200, idleMs: 50, totalMs: 150 } },
      });
      const res = await doneNoNewlineClient.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
      expect(res.rawContent).toBe('{"verbatim_heard":"no-nl","ops":[]}');
      await vi.waitFor(() => expect(doneCancelled).toBe(true));

      // Case D: Incomplete `data:` line receiving new non-whitespace bytes DOES refresh idleMs
      const partialDataClient = new PcAiClient({
        fetchImpl: vi.fn(async () => {
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              const parts = [
                'data: {"choices":[{"delta":{"content":',
                '"{\\"verbatim_heard\\":\\"split',
                '-line\\",\\"ops\\":[]}"}}]}\n\n',
                'data: [DONE]\n\n',
              ];
              for (const part of parts) {
                await new Promise((r) => setTimeout(r, 35));
                controller.enqueue(encoder.encode(part));
              }
              controller.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }) as unknown as typeof fetch,
        timeouts: { live: { headerMs: 200, idleMs: 75, totalMs: 500 } },
      });
      const partialRes = await partialDataClient.completeAudioChunk(
        GOOGLE_SETTINGS,
        'sys',
        'ctx',
        SAMPLE_WAV,
      );
      expect(partialRes.rawContent).toBe('{"verbatim_heard":"split-line","ops":[]}');
    });
  });

  describe('DA-6 — no raw unknown err.message leaks from testConnection or askLectureQuestion', () => {
    it('returns canonical allowlisted message when unexpected non-PcAiError throws', async () => {
      const throwingResFetch = vi.fn(async () => ({
        status: 200,
        headers: {
          get() {
            throw new Error('SECRET_INTERNAL_STACK 10.0.0.42 key=xyz');
          },
        },
        body: null,
        text: async () => '{"choices":[{"message":{"content":"OK"}}]}',
      })) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: throwingResFetch });

      // testConnection receives throwing headers only on non-2xx; trigger via status 500
      const testConnClient = new PcAiClient({
        fetchImpl: vi.fn(async () => ({
          status: 500,
          headers: {
            get() {
              throw new Error('SECRET_INTERNAL_STACK 10.0.0.42 key=xyz');
            },
          },
          body: null,
          text: async () => '{}',
        })) as unknown as typeof fetch,
      });
      const health = await testConnClient.testConnection(GOOGLE_SETTINGS);
      expect(health.ok).toBe(false);
      expect(health.error).toBe('Could not reach server. Check the server address or Wi-Fi.');
      expect(health.error).not.toContain('SECRET_INTERNAL_STACK');

      await expect(
        client.askLectureQuestion(GOOGLE_SETTINGS, [{ role: 'user', content: 'Hi' }]),
      ).rejects.toMatchObject({
        kind: 'network',
        message: 'Could not reach server. Check the server address or Wi-Fi.',
      });
    });
  });

  describe('DA-9 / RT-13 — word-boundary stream/per-day regexes and non-retryable 3xx classification', () => {
    it('does not trigger stream fallback on English words containing stream/sse substrings', async () => {
      for (const word of ['upstream', 'asset', 'passed', 'assess', 'essential', 'processed']) {
        const fakeFetch = vi.fn(
          async () =>
            new Response(JSON.stringify({ error: { message: `Invalid ${word} parameter` } }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }),
        ) as unknown as typeof fetch;
        const client = new PcAiClient({ fetchImpl: fakeFetch });
        await expect(
          client.completeAudioChunk(LOCAL_SETTINGS, 'sys', 'ctx', SAMPLE_WAV),
        ).rejects.toMatchObject({ kind: 'bad_request', status: 400 });
        expect(fakeFetch, `Should not retry 400 for "${word}"`).toHaveBeenCalledTimes(1);
      }

      // True word-boundary "streaming" and "SSE" still strip stream and succeed
      for (const msg of ['streaming is not supported', 'SSE disabled for this endpoint']) {
        let calls = 0;
        const fakeFetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
          calls += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
          if (body.stream) {
            return new Response(JSON.stringify({ error: { message: msg } }), { status: 400 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"verbatim_heard":"ok","ops":[]}' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }) as unknown as typeof fetch;
        const client = new PcAiClient({ fetchImpl: fakeFetch });
        const res = await client.completeAudioChunk(LOCAL_SETTINGS, 'sys', 'ctx', SAMPLE_WAV);
        expect(res.rawContent).toContain('"ok"');
        expect(calls).toBe(2);
      }
    });

    it('requires word boundary on per day in 429 quota detection and classifies 3xx redirects as non-retryable bad_request', () => {
      const notDaily = classifyHttpErrorPayload(429, { error: { message: 'superday burst throttle' } });
      expect(notDaily.kind).toBe('rate_limited');
      expect(notDaily.retryable).toBe(true);

      const daily = classifyHttpErrorPayload(429, { error: { message: 'Exceeded 100 requests per day' } });
      expect(daily.kind).toBe('quota_exhausted');
      expect(daily.retryable).toBe(false);

      for (const status of [301, 302, 307, 308]) {
        const redirectErr = classifyHttpErrorPayload(status, '');
        expect(redirectErr.kind).toBe('bad_request');
        expect(redirectErr.status).toBe(status);
        expect(redirectErr.retryable).toBe(false);
      }
    });
  });

  describe('DA-12e — non-finite timeoutMs rejected immediately', () => {
    it('immediately rejects NaN/Infinity timeouts without scheduling timers in proxy and PcAiClient', async () => {
      vi.useFakeTimers();
      try {
        const neverFetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;

        const pair = makeMockProxyPair();
        handleAiProxyRequest(pair.req, pair.res, vi.fn(), neverFetch, {
          headersTimeoutMs: Number.NaN,
          streamIdleTimeoutMs: 100,
          totalTimeoutMs: 500,
        });
        emitProxyPayload(pair, { targetUrl: TARGET_URL, body: '{}' });
        await Promise.resolve();
        await Promise.resolve();
        expect(pair.state.resEnded).toBe(true);
        expect(pair.res.statusCode).toBe(504);

        for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY]) {
          const client = new PcAiClient({
            fetchImpl: neverFetch,
            timeouts: {
              live: {
                headerMs: badTimeout,
                idleMs: 100,
                totalMs: Number.isNaN(badTimeout) ? 500 : badTimeout,
              },
            },
          });
          let caught: unknown = null;
          void client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV).catch((e) => {
            caught = e;
          });
          for (let i = 0; i < 8; i += 1) {
            await Promise.resolve();
          }
          expect(caught).toMatchObject({ kind: 'timeout', retryable: true });
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('RT-15 — normalizeCompletionsUrl credentials, trailing dot, and Google HTTPS enforcement', () => {
    it('rejects embedded credentials and plaintext http for generativelanguage.googleapis.com, and strips trailing dots', () => {
      expect(normalizeCompletionsUrl('https://user:pass@api.example.com/v1')).toBeNull();
      expect(normalizeCompletionsUrl('https://user@api.example.com/v1')).toBeNull();
      expect(normalizeCompletionsUrl('http://generativelanguage.googleapis.com/v1beta')).toBeNull();
      expect(normalizeCompletionsUrl('http://generativelanguage.googleapis.com./v1beta/openai')).toBeNull();
      expect(normalizeCompletionsUrl('https://generativelanguage.googleapis.com./v1beta')).toBe(
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      );
      expect(normalizeCompletionsUrl('https://api.example.com./v1')).toBe(
        'https://api.example.com/v1/chat/completions',
      );
      expect(normalizeCompletionsUrl('https://api.example.com.../v1')).toBe(
        'https://api.example.com/v1/chat/completions',
      );
      expect(normalizeCompletionsUrl('https://generativelanguage.googleapis.com.../v1beta')).toBe(
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      );

      const dottedHost = `a${'.'.repeat(50_000)}b`;
      const t0 = performance.now();
      expect(normalizeCompletionsUrl(`https://${dottedHost}/v1`)).toBe(
        `https://${dottedHost}/v1/chat/completions`,
      );
      expect(normalizeCompletionsUrl(`https://${dottedHost}.../v1`)).toBe(
        `https://${dottedHost}/v1/chat/completions`,
      );
      expect(performance.now() - t0).toBeLessThan(150);
    });
  });

  describe('RT-18 — parseRetryAfterMs overflow, Object.hasOwn + isInteger error codes, and FIFO reasoning cache cap', () => {
    it('returns null instead of Infinity for oversized numeric Retry-After values', () => {
      const huge = '9'.repeat(306);
      expect(parseRetryAfterMs(huge)).toBeNull();
      expect(parseRetryAfterMs(`${huge}s`)).toBeNull();
      expect(parseRetryAfterMs(null, { error: { message: `Please retry in ${huge} seconds.` } })).toBeNull();
    });

    it('guards error-code map lookups with Object.hasOwn and requires integer HTTP status codes', () => {
      const protoErr = classifyHttpErrorPayload(0, {
        error: { code: 'constructor', status: 'toString', type: 'valueOf' },
      });
      expect(protoErr.kind).toBe('server_overloaded');
      expect(protoErr.status).toBe(500);

      const floatErr = classifyHttpErrorPayload(0, { error: { code: 404.5 } });
      expect(floatErr.kind).toBe('server_overloaded');
      expect(floatErr.status).toBe(500);
    });

    it('evicts oldest entry from unsupportedReasoningModels once size exceeds 64 (FIFO)', async () => {
      const sentReasoning: Array<{ model: string; hasReasoning: boolean }> = [];
      const fakeFetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          model: string;
          reasoning_effort?: string;
        };
        const hasReasoning = body.reasoning_effort !== undefined;
        sentReasoning.push({ model: body.model, hasReasoning });
        if (hasReasoning) {
          return new Response('{"error":{"message":"reasoning_effort is unsupported"}}', {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: fakeFetch });
      for (let i = 0; i < 65; i += 1) {
        await client.testConnection({ ...GOOGLE_SETTINGS, liveModel: `gemini-model-${i}` });
      }

      sentReasoning.length = 0;
      // Model 1 is still in the 64-entry cache -> skips reasoning_effort
      await client.testConnection({ ...GOOGLE_SETTINGS, liveModel: 'gemini-model-1' });
      expect(sentReasoning).toEqual([{ model: 'gemini-model-1', hasReasoning: false }]);

      sentReasoning.length = 0;
      // Model 0 was evicted (FIFO) -> sends reasoning_effort again on first attempt
      await client.testConnection({ ...GOOGLE_SETTINGS, liveModel: 'gemini-model-0' });
      expect(sentReasoning[0]).toEqual({ model: 'gemini-model-0', hasReasoning: true });
    });

    it('strips trailing path slashes in linear time without regex backtracking (S8786)', () => {
      expect(normalizeCompletionsUrl('https://example.com/v1///')).toBe(
        'https://example.com/v1/chat/completions',
      );
      expect(
        normalizeCompletionsUrl('https://generativelanguage.googleapis.com/v1beta///'),
      ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
      const adversarial = `https://example.com/${'/'.repeat(50_000)}chat`;
      const start = performance.now();
      const normalized = normalizeCompletionsUrl(adversarial);
      const elapsedMs = performance.now() - start;
      expect(normalized).toBe(`${adversarial}/v1/chat/completions`);
      expect(elapsedMs).toBeLessThan(150);
    });

    it('enforces cumulative 4 MiB SSE stream byte caps in both proxy and PcAiClient and rejects oversized reasoning floods', async () => {
      // 1. Proxy 2xx SSE cumulative byte cap (> 4 MiB across small chunks -> 413 SSE error frame + abort)
      const chunkBytes = new Uint8Array(512 * 1024).fill(0x20); // 512 KiB spaces
      let abortedUpstream = false;
      const proxyFetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => {
          abortedUpstream = true;
        });
        let emitted = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emitted >= 10) {
              controller.close();
              return;
            }
            emitted += 1;
            controller.enqueue(chunkBytes);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const pair = makeMockProxyPair();
      handleAiProxyRequest(pair.req, pair.res, vi.fn(), proxyFetch, {
        streamIdleTimeoutMs: 5_000,
        totalTimeoutMs: 10_000,
      });
      pair.reqEmitter.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            targetUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
        ),
      );
      pair.reqEmitter.emit('end');
      await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
      expect(abortedUpstream).toBe(true);
      expect(pair.writtenChunks.join('')).toContain('"code":413');

      // 2. PcAiClient SSE cumulative byte cap across small `: keepalive` chunks -> non-retryable bad_request
      const keepaliveChunk = new TextEncoder().encode(`: ${'k'.repeat(512 * 1024)}\n`);
      const clientFetch = vi.fn(async () => {
        let count = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (count >= 10) {
              controller.close();
              return;
            }
            count += 1;
            controller.enqueue(keepaliveChunk);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: clientFetch });
      await expect(
        client.consolidateDrafts(GOOGLE_SETTINGS, 'sys', 'drafts'),
      ).rejects.toMatchObject({ kind: 'bad_request', retryable: false });
    });

    it('filters split <think> tags incrementally in askLectureQuestion without flashing partial tag prefixes', async () => {
      const encoder = new TextEncoder();
      const chunks = [
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>internal "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"thought</thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>Visible "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"<TH"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"INK>hidden</THINK>answer"}}]}\n\n',
        'data: [DONE]\n\n',
      ];
      const fakeFetch = vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: fakeFetch });
      const seenEvents: Array<{ phase: string; text: string }> = [];
      const res = await client.askLectureQuestion(
        GOOGLE_SETTINGS,
        [{ role: 'user', content: 'Explain?' }],
        (ev) => seenEvents.push(ev),
      );
      expect(res.answerMd).toBe('Visible answer');
      expect(seenEvents.some((e) => e.phase === 'thinking')).toBe(true);
      const contentTexts = seenEvents.filter((e) => e.phase === 'content').map((e) => e.text);
      expect(contentTexts.every((t) => !t.includes('<thi') && !t.includes('<TH'))).toBe(true);
      expect(contentTexts.at(-1)).toBe('Visible answer');
    });

    it('classifies HTTP 400 Google invalid API key and invalid model payloads instead of generic unexpected response', () => {
      const googleInvalidKey = classifyHttpErrorPayload(
        400,
        JSON.stringify([
          {
            error: {
              code: 400,
              message: 'Please pass a valid API key',
              status: 'INVALID_ARGUMENT',
            },
          },
        ]),
      );
      expect(googleInvalidKey.kind).toBe('auth');
      expect(googleInvalidKey.retryable).toBe(false);
      expect(googleInvalidKey.message).toBe('Invalid access key.');

      const googleErrorInfoKey = classifyHttpErrorPayload(
        400,
        JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'API_KEY_INVALID',
              },
            ],
          },
        }),
      );
      expect(googleErrorInfoKey.kind).toBe('auth');
      expect(googleErrorInfoKey.message).toBe('Invalid access key.');

      const openAiCodeAuth = classifyHttpErrorPayload(
        400,
        JSON.stringify({ error: { code: 'invalid_api_key', message: 'Bad key' } }),
      );
      expect(openAiCodeAuth.kind).toBe('auth');
      expect(openAiCodeAuth.message).toBe('Invalid access key.');

      const openRouterInvalidModel = classifyHttpErrorPayload(
        400,
        JSON.stringify({
          error: { message: 'gemini-flash-lite-lastest is not a valid model ID' },
        }),
      );
      expect(openRouterInvalidModel.kind).toBe('not_found');
      expect(openRouterInvalidModel.retryable).toBe(false);
      expect(openRouterInvalidModel.message).toBe('Selected note mode was not found on the server.');

      const openAiCodeModelMissing = classifyHttpErrorPayload(
        400,
        JSON.stringify({
          error: { code: 'model_not_found', message: 'The requested model does not exist' },
        }),
      );
      expect(openAiCodeModelMissing.kind).toBe('not_found');
      expect(openAiCodeModelMissing.message).toBe('Selected note mode was not found on the server.');

      // Generic 400 without auth/model-not-found signals stays bad_request
      const missingModelParam = classifyHttpErrorPayload(
        400,
        JSON.stringify([{ error: { code: 400, message: 'model is not specified', status: 'INVALID_ARGUMENT' } }]),
      );
      expect(missingModelParam.kind).toBe('bad_request');
      expect(missingModelParam.message).toBe('Server returned an unexpected response.');
    });

    it('classifies HTTP 400 model-not-found payloads whose model name carries dots or a models/ prefix', () => {
      const cases: Array<[string, string]> = [
        ['model gemini-2.5-flash does not exist', 'The model gemini-2.5-flash does not exist'],
        ['model_versioned', 'model gpt-4.1 was not found'],
        ['model_ollama_tag', 'model llama3.2:latest not found'],
        ['models_prefix', 'models/gemini-2.5-flash is not found'],
        ['model_rpc_not_found', 'The model `gemini-3-pro` does not exist or you do not have access to it.'],
      ];
      for (const [label, message] of cases) {
        const err = classifyHttpErrorPayload(400, JSON.stringify({ error: { message } }));
        expect(err.kind, label).toBe('not_found');
        expect(err.retryable, label).toBe(false);
        expect(err.message, label).toBe('Selected note mode was not found on the server.');
      }

      // A bare `model_not_found` code with no prose is still resolved through the code table.
      const codeOnly = classifyHttpErrorPayload(
        400,
        JSON.stringify({
          error: { code: 'model_not_found', message: 'Bad Request', status: 'INVALID_ARGUMENT' },
        }),
      );
      expect(codeOnly.kind).toBe('not_found');

      // Sentence boundary is respected: the failure phrase must describe the model, not a later clause.
      const unrelated = classifyHttpErrorPayload(
        400,
        JSON.stringify({ error: { message: 'The model is fine. Not found elsewhere.' } }),
      );
      expect(unrelated.kind).toBe('bad_request');
    });

    it('maps every Google API_KEY_*_BLOCKED reason on HTTP 400 to a permission error, not a generic 400', () => {
      for (const reason of [
        'API_KEY_HTTP_REFERRER_BLOCKED',
        'API_KEY_IP_ADDRESS_BLOCKED',
        'API_KEY_SERVICE_BLOCKED',
        'API_KEY_ANDROID_APP_BLOCKED',
        'API_KEY_IOS_APP_BLOCKED',
      ]) {
        const err = classifyHttpErrorPayload(
          400,
          JSON.stringify({
            error: {
              code: 400,
              message: 'Requests from this API key are blocked.',
              status: 'PERMISSION_DENIED',
              details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }],
            },
          }),
        );
        expect(err.kind, reason).toBe('auth');
        expect(err.status, reason).toBe(400);
        expect(err.retryable, reason).toBe(false);
        expect(err.message, reason).toBe('Access denied. Check your access key.');
      }
    });

    it('strips reasoning_effort and retries when Google returns "Thinking is not enabled for this model"', async () => {
      const sentBodies: Array<Record<string, unknown>> = [];
      const fakeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sentBodies.push(parsed);
        if (parsed.reasoning_effort !== undefined) {
          return new Response(
            JSON.stringify([
              {
                error: {
                  code: 400,
                  message: 'Thinking is not enabled for this model',
                  status: 'INVALID_ARGUMENT',
                },
              },
            ]),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: fakeFetch });
      const health = await client.testConnection({
        ...GOOGLE_SETTINGS,
        liveModel: 'gemini-3.5-transcribe',
      });
      expect(health.ok).toBe(true);
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0]?.reasoning_effort).toBe('low');
      expect(sentBodies[1]?.reasoning_effort).toBeUndefined();
    });

    it('classifies auth and model-not-found 400s on the streaming note path too', async () => {
      const streamingCases: Array<[string, Record<string, unknown>, string, string]> = [
        [
          'blocked key -> permission error',
          {
            error: {
              code: 400,
              message: 'Requests from this API key are blocked.',
              status: 'PERMISSION_DENIED',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'API_KEY_SERVICE_BLOCKED',
                },
              ],
            },
          },
          'auth',
          'Access denied. Check your access key.',
        ],
        [
          'invalid key -> auth error',
          { error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } },
          'auth',
          'Invalid access key.',
        ],
        [
          'dotted model name -> not found',
          { error: { message: 'The model gemini-2.5-flash does not exist' } },
          'not_found',
          'Selected note mode was not found on the server.',
        ],
      ];

      for (const [label, payload, kind, message] of streamingCases) {
        const fakeFetch = vi.fn(
          async () =>
            new Response(JSON.stringify(payload), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }),
        ) as unknown as typeof fetch;
        const client = new PcAiClient({ fetchImpl: fakeFetch });
        await expect(client.completeAudioChunk(GOOGLE_SETTINGS, 'sys', 'ctx', SAMPLE_WAV), label).rejects.toMatchObject({
          kind,
          message,
        });
        // These payloads carry no capability-rejection words, so no fallback round trip is needed.
        expect(fakeFetch, label).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('Bucket C / MISSED-1 — SSRF metadata host blocking and plaintext credential guard', () => {
    it('blocks full 0.0.0.0/8, embedded IPv6 metadata/0.0.0.0/8, and .ec2.internal / .metadata.internal hosts while preserving query strings', () => {
      for (const blockedUrl of [
        'http://0.0.0.0/v1',
        'http://0.0.0.1/v1',
        'http://0.1.2.3:8045/v1',
        'http://[::ffff:0.0.0.1]/v1',
        'http://169.254.169.254/latest/meta-data',
        'https://169.254.169.254/v1',
        'http://[fd00:ec2::254]/v1',
        'http://metadata.google.internal/v1',
        'http://foo.instance-data.ec2.internal/v1',
        'https://node.metadata.internal/v1',
      ]) {
        expect(normalizeCompletionsUrl(blockedUrl), blockedUrl).toBeNull();
      }

      expect(isBlockedMetadataHost('0.0.0.1')).toBe(true);
      expect(isBlockedMetadataHost('0.255.255.255')).toBe(true);
      expect(isBlockedMetadataHost('::ffff:0.0.0.1')).toBe(true);
      expect(isBlockedMetadataHost('foo.ec2.internal')).toBe(true);
      expect(isBlockedMetadataHost('foo.metadata.internal')).toBe(true);
      expect(isBlockedMetadataHost('127.0.0.1')).toBe(false);
      expect(isBlockedMetadataHost('[::1]')).toBe(false);

      // Legitimate loopback + HTTPS with query params still normalize cleanly.
      expect(normalizeCompletionsUrl('http://127.0.0.1:8045/v1')).toBe(
        'http://127.0.0.1:8045/v1/chat/completions',
      );
      expect(normalizeCompletionsUrl('http://[::1]:8045/v1')).toBe(
        'http://[::1]:8045/v1/chat/completions',
      );
      expect(normalizeCompletionsUrl('https://gateway.example.com/v1?api-version=2025')).toBe(
        'https://gateway.example.com/v1/chat/completions?api-version=2025',
      );
    });

    it('strips credentials on plaintext non-loopback HTTP in PcAiClient and enforces hardened direct fetch options', async () => {
      const captured: Array<{ url: string; init?: RequestInit }> = [];
      const fakeFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        captured.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = new PcAiClient({ fetchImpl: fakeFetch });
      const baseCreds: AppSettings = {
        ...LOCAL_SETTINGS,
        apiKey: 'sk-secret-token',
        cfAccessClientId: 'cf-client-id.access',
        cfAccessClientSecret: 'cf-client-secret-value',
      };

      // Plaintext non-loopback HTTP -> strip all sensitive headers, keep safe direct fetch options.
      await client.testConnection({ ...baseCreds, baseUrl: 'http://api.example.com/v1' });
      const httpCall = captured.at(-1)!;
      const httpHeaders = (httpCall.init?.headers ?? {}) as Record<string, string>;
      expect(httpHeaders.Authorization).toBeUndefined();
      expect(httpHeaders['CF-Access-Client-Id']).toBeUndefined();
      expect(httpHeaders['CF-Access-Client-Secret']).toBeUndefined();
      expect(httpHeaders['Content-Type']).toBe('application/json');
      expect(httpCall.init?.redirect).toBe('error');
      expect(httpCall.init?.credentials).toBe('omit');
      expect(httpCall.init?.cache).toBe('no-store');

      // HTTPS and loopback HTTP (127.0.0.1, localhost, [::1]) -> preserve credentials.
      for (const safeBaseUrl of [
        'https://api.example.com/v1',
        'http://127.0.0.1:8045/v1',
        'http://localhost:8045/v1',
        'http://[::1]:8045/v1',
      ]) {
        await client.testConnection({ ...baseCreds, baseUrl: safeBaseUrl });
        const headers = (captured.at(-1)!.init?.headers ?? {}) as Record<string, string>;
        expect(headers.Authorization, safeBaseUrl).toBe('Bearer sk-secret-token');
        expect(headers['CF-Access-Client-Id'], safeBaseUrl).toBe('cf-client-id.access');
        expect(headers['CF-Access-Client-Secret'], safeBaseUrl).toBe('cf-client-secret-value');
      }

      // Non-visible-ASCII / whitespace credential values are never attached even on HTTPS.
      await client.testConnection({
        ...baseCreds,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-bad\r\nX-Injected: 1',
        cfAccessClientId: 'bad id with spaces',
        cfAccessClientSecret: 'bad\x00secret',
      });
      const badCredHeaders = (captured.at(-1)!.init?.headers ?? {}) as Record<string, string>;
      expect(badCredHeaders.Authorization).toBeUndefined();
      expect(badCredHeaders['CF-Access-Client-Id']).toBeUndefined();
      expect(badCredHeaders['CF-Access-Client-Secret']).toBeUndefined();
    });

    it('strips credential headers in Vite handleAiProxyRequest for plaintext non-loopback HTTP while preserving HTTPS and loopback', async () => {
      const runProxy = async (targetUrl: string) => {
        let seenHeaders: Headers | null = null;
        const fakeFetch = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
          seenHeaders = new Headers(init?.headers);
          return new Response('{"ok":true}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as unknown as typeof fetch;

        const pair = makeMockProxyPair();
        handleAiProxyRequest(pair.req, pair.res, vi.fn(), fakeFetch);
        emitProxyPayload(pair, {
          targetUrl,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: 'Bearer sk-proxy-secret',
            'CF-Access-Client-Id': 'proxy-cf-id',
            'CF-Access-Client-Secret': 'proxy-cf-secret',
          },
          body: '{}',
        });
        await vi.waitFor(() => expect(pair.state.resEnded).toBe(true));
        expect(pair.res.statusCode).toBe(200);
        return seenHeaders!;
      };

      const insecureHttpHeaders = await runProxy('http://api.example.com/v1/chat/completions');
      expect(insecureHttpHeaders.get('authorization')).toBeNull();
      expect(insecureHttpHeaders.get('cf-access-client-id')).toBeNull();
      expect(insecureHttpHeaders.get('cf-access-client-secret')).toBeNull();
      expect(insecureHttpHeaders.get('content-type')).toBe('application/json');
      expect(insecureHttpHeaders.get('accept')).toBe('application/json');

      for (const allowedTarget of [
        'https://api.example.com/v1/chat/completions',
        'http://127.0.0.1:8045/v1/chat/completions',
        'http://localhost:8045/v1/chat/completions',
        'http://[::1]:8045/v1/chat/completions',
      ]) {
        const safeHeaders = await runProxy(allowedTarget);
        expect(safeHeaders.get('authorization'), allowedTarget).toBe('Bearer sk-proxy-secret');
        expect(safeHeaders.get('cf-access-client-id'), allowedTarget).toBe('proxy-cf-id');
        expect(safeHeaders.get('cf-access-client-secret'), allowedTarget).toBe('proxy-cf-secret');
      }
    });
  });
});

describe('PcAiClient thinking options sent from the settings draft', () => {
  const thinkingSettings: AppSettings = {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'test-key',
    liveModel: 'models/gemini-2.5-flash',
    consolidatorModel: 'models/gemini-2.5-flash',
    cfAccessClientId: '',
    cfAccessClientSecret: '',
    theme: 'light',
    thinkingEffortMode: 'custom',
    customThinkingEffort: '-1',
  };

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('retries once without thinking after a 422 and routes the Gemini OpenAI endpoint correctly', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'Unsupported thinking option' }, 422))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });

    await expect(client.consolidateDrafts(thinkingSettings, 'summarize', '[]')).resolves.toMatchObject(
      {
        rawContent: '{"ok":true}',
      },
    );

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [first, second] = fetchImpl.mock.calls;
    expect(first?.[0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(
      JSON.parse(String(first?.[1]?.body)).extra_body.google.thinking_config.thinking_budget,
    ).toBe(-1);
    expect(JSON.parse(String(first?.[1]?.body))).not.toHaveProperty('reasoning_effort');
    expect(JSON.parse(String(second?.[1]?.body))).not.toHaveProperty('extra_body');
    expect(JSON.parse(String(second?.[1]?.body))).not.toHaveProperty('reasoning_effort');
  });

  it('removes Gemini thinking on HTTP 400 without reintroducing it on retry', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'extra_body is unsupported' } }, 400))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });
    await expect(client.consolidateDrafts(thinkingSettings, 'summarize', '[]')).resolves.toMatchObject({ rawContent: '{"ok":true}' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toHaveProperty('extra_body');
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).not.toHaveProperty('extra_body');
  });

  it('keeps thinking disabled after a 422 retry followed by a format rejection', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'thinking_config unsupported' }, 422))
      .mockResolvedValueOnce(jsonResponse({ error: 'response_format unsupported' }, 400))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });
    await expect(client.consolidateDrafts(thinkingSettings, 'summarize', '[]')).resolves.toMatchObject({ rawContent: '{"ok":true}' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const call of fetchImpl.mock.calls.slice(1)) {
      expect(JSON.parse(String(call[1]?.body))).not.toHaveProperty('extra_body');
    }
  });

  it('removes non-Google reasoning on HTTP 400', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'reasoning_effort unsupported' } }, 400))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });
    await expect(client.consolidateDrafts({ ...thinkingSettings, baseUrl: 'https://example.com/v1' }, 'summarize', '[]'))
      .resolves.toMatchObject({ rawContent: '{"ok":true}' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).not.toHaveProperty('reasoning_effort');
  });

  it('tries a changed custom effort after an earlier level was rejected', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'thinking_config unsupported' }, 422))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = new PcAiClient({ fetchImpl });
    await client.consolidateDrafts(thinkingSettings, 'summarize', '[]');
    await client.consolidateDrafts({ ...thinkingSettings, customThinkingEffort: '1024' }, 'summarize', '[]');
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body)).extra_body.google.thinking_config.thinking_budget).toBe(1024);
  });

  it('keeps the draft thinking level off quick connection checks', async () => {
    // A health probe still asks for a cheap 'low' effort through the shared
    // transport, but it must not inherit the draft's custom budget.
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'OK' } }] }));
    const client = new PcAiClient({ fetchImpl });
    await expect(client.testConnection(thinkingSettings)).resolves.toMatchObject({ ok: true });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(body).not.toHaveProperty('extra_body');
  });

  it('explicitly excludes YouTube UI chrome and ads alongside Meet/Zoom/Teams chrome in Stage 3 vision triage and grounding prompts', async () => {
    const observedSystemPrompts: string[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        system_instruction?: { parts?: Array<{ text?: string }> };
      };
      observedSystemPrompts.push(parsed.system_instruction?.parts?.[0]?.text ?? '');
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    selected_frame_index: 0,
                    is_capturable_artifact: true,
                    visual_adds_value: true,
                    artifact_type: 'question_exercise',
                    entity_action: 'create_new',
                    matched_entity_id: null,
                    canonical_label: 'Question 1',
                    content_state: 'prompt',
                    stage_box_2d: [50, 50, 900, 900],
                    target_box_2d: [100, 100, 600, 800],
                    visible_items_count: 1,
                    ocr_summary: 'Solve x + 2 = 5.',
                    needs_zoom_refine: false,
                    confidence: 0.92,
                  }),
                },
              ],
            },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const nativeSettings: AppSettings = {
      ...thinkingSettings,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      liveModel: 'gemini-2.5-flash',
    };
    const client = new PcAiClient({ fetchImpl });

    await client.completeVisualGrounding(nativeSettings, {
      lectureId: 'lec_yt_prompt',
      mode: 'triage',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
    });
    await client.completeVisualGrounding(nativeSettings, {
      lectureId: 'lec_yt_prompt',
      mode: 'ground',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 2_000, bytes: webp }],
    });

    expect(observedSystemPrompts).toHaveLength(2);
    const [triagePrompt, groundPrompt] = observedSystemPrompts as [string, string];
    expect(triagePrompt).toContain('YouTube');
    expect(triagePrompt.toLowerCase()).toContain('ad');
    expect(triagePrompt.toLowerCase()).toContain('comment');
    expect(groundPrompt).toContain('YouTube');
    expect(groundPrompt.toLowerCase()).toContain('sidebar');
    expect(groundPrompt.toLowerCase()).toContain('comment');
    expect(groundPrompt.toLowerCase()).toContain('scrubber');
    expect(groundPrompt.toLowerCase()).toContain('caption');
    expect(groundPrompt).toContain('Meet/Zoom/Teams');
  });

  it('hardens completeVisualGrounding against ReDoS (H3), CF Access leakage & proxy x-goog-api-key (H4), oversized base64 (M4), model injection (L1), and SSRF/HTTP credentials', async () => {
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);

    // 1. H4 + L1: Native Gemini strips optional `models/` prefix, sends x-goog-api-key, and NEVER leaks CF-Access headers to Google
    const seenGeminiCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const geminiFetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seenGeminiCalls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    selected_frame_index: 0,
                    is_capturable_artifact: true,
                    visual_adds_value: true,
                    artifact_type: 'question_exercise',
                    entity_action: 'create_new',
                    canonical_label: 'Question 1',
                    content_state: 'prompt',
                    stage_box_2d: [0, 0, 1000, 1000],
                    target_box_2d: [100, 100, 600, 800],
                    visible_items_count: 1,
                    ocr_summary: 'OK',
                    needs_zoom_refine: false,
                    confidence: 0.9,
                  }),
                },
              ],
            },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: geminiFetch });
    const nativeWithCf: AppSettings = {
      ...thinkingSettings,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-secret-test-key',
      cfAccessClientId: 'cf-id-secret.access',
      cfAccessClientSecret: 'cf-secret-token',
      liveModel: 'models/gemini-2.5-flash',
    };
    await client.completeVisualGrounding(nativeWithCf, {
      lectureId: 'lec_sec',
      mode: 'ground',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
    });
    expect(seenGeminiCalls).toHaveLength(1);
    expect(seenGeminiCalls[0]!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(seenGeminiCalls[0]!.headers['x-goog-api-key']).toBe('AIza-secret-test-key');
    expect(seenGeminiCalls[0]!.headers['CF-Access-Client-Id']).toBeUndefined();
    expect(seenGeminiCalls[0]!.headers['CF-Access-Client-Secret']).toBeUndefined();

    // L1: Invalid model IDs with path traversal / query injection are rejected before fetch
    await expect(
      client.completeVisualGrounding(
        { ...nativeWithCf, liveModel: '../v1/evil?key=x' },
        {
          lectureId: 'lec_sec',
          mode: 'triage',
          frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
        },
      ),
    ).rejects.toMatchObject({ kind: 'bad_request' });
    expect(seenGeminiCalls).toHaveLength(1);

    // 2. H4: Vite /__ai_proxy forwards x-goog-api-key over HTTPS and strips it over plaintext non-loopback HTTP
    const seenProxyHeaders: Array<Headers> = [];
    const proxyUpstream = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenProxyHeaders.push(new Headers(init?.headers));
      return new Response('{"candidates":[]}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const httpsPair = makeMockProxyPair();
    handleAiProxyRequest(httpsPair.req, httpsPair.res, vi.fn(), proxyUpstream);
    httpsPair.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
          headers: { 'x-goog-api-key': 'AIza-https-key', 'Content-Type': 'application/json' },
          body: '{}',
        }),
      ),
    );
    httpsPair.reqEmitter.emit('end');
    await vi.waitFor(() => expect(httpsPair.state.resEnded).toBe(true));
    expect(seenProxyHeaders[0]!.get('x-goog-api-key')).toBe('AIza-https-key');

    const httpPair = makeMockProxyPair();
    handleAiProxyRequest(httpPair.req, httpPair.res, vi.fn(), proxyUpstream);
    httpPair.reqEmitter.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          targetUrl: 'http://api.example.com/v1/chat/completions',
          headers: { 'x-goog-api-key': 'AIza-must-strip', Authorization: 'Bearer strip-me' },
          body: '{}',
        }),
      ),
    );
    httpPair.reqEmitter.emit('end');
    await vi.waitFor(() => expect(httpPair.state.resEnded).toBe(true));
    expect(seenProxyHeaders[1]!.get('x-goog-api-key')).toBeNull();
    expect(seenProxyHeaders[1]!.get('authorization')).toBeNull();

    // 3. H3: Adversarial 100k-char ReDoS payloads complete in linear time (< 50ms)
    const adversarialWhitespace = `\`\`\`json\n${' '.repeat(100_000)}`;
    const adversarialThink = `${'<think>'.repeat(20_000)}{"visual_adds_value":false}`;
    let redosIdx = 0;
    const redosFetch = vi.fn(async () => {
      const payload = redosIdx++ === 0 ? adversarialWhitespace : adversarialThink;
      return jsonResponse({ choices: [{ message: { content: payload } }] });
    }) as unknown as typeof fetch;
    const redosClient = new PcAiClient({ fetchImpl: redosFetch });
    const openAiSettings: AppSettings = {
      ...thinkingSettings,
      baseUrl: 'https://api.openai.com/v1',
      liveModel: 'gpt-4.1-mini',
    };
    const t0 = performance.now();
    await redosClient.completeVisualGrounding(openAiSettings, {
      lectureId: 'lec_redos',
      mode: 'triage',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
    });
    await redosClient.completeVisualGrounding(openAiSettings, {
      lectureId: 'lec_redos',
      mode: 'triage',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 2_000, bytes: webp }],
    });
    expect(performance.now() - t0).toBeLessThan(50);

    // 4. M4: Oversized base64 string rejected BEFORE decoding or fetch
    const neverFetch = vi.fn() as unknown as typeof fetch;
    const capClient = new PcAiClient({ fetchImpl: neverFetch });
    await expect(
      capClient.completeVisualGrounding(openAiSettings, {
        lectureId: 'lec_b64',
        mode: 'triage',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, base64: 'A'.repeat(900_000) }],
      }),
    ).rejects.toMatchObject({ kind: 'bad_request' });
    expect(neverFetch).not.toHaveBeenCalled();

    // 5. SSRF metadata hosts blocked and plaintext non-loopback HTTP credentials stripped
    for (const blockedUrl of ['http://169.254.169.254/v1', 'http://0.0.0.1/v1']) {
      await expect(
        capClient.completeVisualGrounding(
          { ...openAiSettings, baseUrl: blockedUrl },
          {
            lectureId: 'lec_ssrf',
            mode: 'triage',
            frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
          },
        ),
      ).rejects.toMatchObject({ kind: 'config' });
    }
    expect(neverFetch).not.toHaveBeenCalled();

    const seenHttpHeaders: Array<Record<string, string>> = [];
    const plainHttpFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenHttpHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return jsonResponse({ choices: [{ message: { content: '{"visual_adds_value":false}' } }] });
    }) as unknown as typeof fetch;
    const httpClient = new PcAiClient({ fetchImpl: plainHttpFetch });
    await httpClient.completeVisualGrounding(
      {
        ...openAiSettings,
        baseUrl: 'http://api.example.com/v1',
        apiKey: 'sk-do-not-leak-over-http',
        cfAccessClientId: 'cf-id',
        cfAccessClientSecret: 'cf-sec',
      },
      {
        lectureId: 'lec_http',
        mode: 'triage',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
      },
    );
    expect(seenHttpHeaders[0]!.Authorization).toBeUndefined();
    expect(seenHttpHeaders[0]!['CF-Access-Client-Id']).toBeUndefined();
    expect(seenHttpHeaders[0]!['CF-Access-Client-Secret']).toBeUndefined();
  });

  it('strips CF-Access headers in executeOpenAiVision for Google OpenAI-compat URLs while preserving them for custom CF-Access gateways', async () => {
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return jsonResponse({
        choices: [{ message: { content: '{"visual_adds_value":false}' } }],
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl });

    // 1. Google public OpenAI-compat endpoint MUST NOT receive CF-Access service token headers
    await client.completeVisualGrounding(
      {
        ...thinkingSettings,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIza-google-openai-key',
        cfAccessClientId: 'cf-client-id.access',
        cfAccessClientSecret: 'cf-client-secret',
        liveModel: 'gemini-2.5-flash',
      },
      {
        lectureId: 'lec_cf_google',
        mode: 'ground',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
      },
    );

    // 2. Google Vertex Express OpenAI-compat endpoint MUST NOT receive CF-Access headers either
    await client.completeVisualGrounding(
      {
        ...thinkingSettings,
        baseUrl: 'https://aiplatform.googleapis.com/v1beta1/openai',
        apiKey: 'AQ.vertex-express-key',
        cfAccessClientId: 'cf-client-id.access',
        cfAccessClientSecret: 'cf-client-secret',
        liveModel: 'gemini-3.1-flash-lite',
      },
      {
        lectureId: 'lec_cf_vertex',
        mode: 'triage',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 1_500, bytes: webp }],
      },
    );

    // 3. Custom CF-Access-protected gateway MUST keep CF-Access headers
    await client.completeVisualGrounding(
      {
        ...thinkingSettings,
        baseUrl: 'https://gateway.example.com/v1',
        apiKey: 'sk-gateway-key',
        cfAccessClientId: 'cf-client-id.access',
        cfAccessClientSecret: 'cf-client-secret',
        liveModel: 'gpt-4.1-mini',
      },
      {
        lectureId: 'lec_cf_gateway',
        mode: 'ground',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 2_000, bytes: webp }],
      },
    );

    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(calls[0]!.headers.Authorization).toBe('Bearer AIza-google-openai-key');
    expect(calls[0]!.headers['CF-Access-Client-Id']).toBeUndefined();
    expect(calls[0]!.headers['CF-Access-Client-Secret']).toBeUndefined();

    expect(calls[1]!.url).toBe('https://aiplatform.googleapis.com/v1beta1/openai/chat/completions');
    expect(calls[1]!.headers.Authorization).toBe('Bearer AQ.vertex-express-key');
    expect(calls[1]!.headers['CF-Access-Client-Id']).toBeUndefined();
    expect(calls[1]!.headers['CF-Access-Client-Secret']).toBeUndefined();

    expect(calls[2]!.url).toBe('https://gateway.example.com/v1/chat/completions');
    expect(calls[2]!.headers.Authorization).toBe('Bearer sk-gateway-key');
    expect(calls[2]!.headers['CF-Access-Client-Id']).toBe('cf-client-id.access');
    expect(calls[2]!.headers['CF-Access-Client-Secret']).toBe('cf-client-secret');
  });
});
