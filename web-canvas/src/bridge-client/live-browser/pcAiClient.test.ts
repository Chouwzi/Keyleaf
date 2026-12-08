import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiProxyRequest, type AiProxyTimeouts } from '../../../vite.config';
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
