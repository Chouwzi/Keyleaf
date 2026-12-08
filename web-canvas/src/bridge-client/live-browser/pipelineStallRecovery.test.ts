import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import type { HostToWebFrame } from '../hostLink';
import { createHostRuntime } from '../hostRuntime';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import type { AppSettings, KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { PcAiError, type PcAiClientLike } from './pcAiClient';
import { LiveNoteSynthesisEngine } from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioEngine';
import { deletePcAudioBlob, PcNotebookStore, savePcAudioBlob } from './pcStorage';
import {
  buildAiConfigFingerprint,
  classifyPipelineError,
  computeRetryBackoffMs,
  createCancelableSleeper,
} from './pipelineRetry';

const BASE_SETTINGS: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  apiKey: 'AIza-test-key',
  liveModel: 'gemini-2.5-flash',
  consolidatorModel: 'gemini-2.5-pro',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

function makeValidWav(durationMs = 1000, amplitude = 0.08): Uint8Array {
  const sampleCount = Math.max(160, Math.round((durationMs / 1000) * 16_000));
  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = Math.sin((2 * Math.PI * 240 * i) / 16_000) * amplitude;
  }
  return encodePcm16Wav(pcm, 16_000);
}

function makeMultiChunkSpeechPcm(): Float32Array {
  // 2 distinct speech bursts (~6s speech + 1s silence + 6s speech + 1s silence) at 16kHz -> >=2 speech chunks
  const sampleRate = 16_000;
  const totalSamples = sampleRate * 14;
  const pcm = new Float32Array(totalSamples);
  const fillTone = (startSec: number, endSec: number) => {
    const from = Math.floor(startSec * sampleRate);
    const to = Math.floor(endSec * sampleRate);
    for (let i = from; i < to; i += 1) {
      pcm[i] = Math.sin((2 * Math.PI * 260 * i) / sampleRate) * 0.09;
    }
  };
  fillTone(0.3, 6.2);
  fillTone(7.2, 13.0);
  return pcm;
}

function makeThreeChunkSpeechPcm(): Float32Array {
  // 3 distinct speech bursts (~6s each separated by 1s silence) at 16kHz -> >=3 speech chunks
  const sampleRate = 16_000;
  const totalSamples = sampleRate * 21;
  const pcm = new Float32Array(totalSamples);
  const fillTone = (startSec: number, endSec: number) => {
    const from = Math.floor(startSec * sampleRate);
    const to = Math.floor(endSec * sampleRate);
    for (let i = from; i < to; i += 1) {
      pcm[i] = Math.sin((2 * Math.PI * 260 * i) / sampleRate) * 0.09;
    }
  };
  fillTone(0.3, 6.2);
  fillTone(7.2, 13.0);
  fillTone(14.0, 19.8);
  return pcm;
}

function stubAudioContextForDecode(pcm: Float32Array, sampleRate = 16_000): void {
  class FakeDecodeAudioContext {
    decodeAudioData = vi.fn().mockResolvedValue({
      sampleRate,
      numberOfChannels: 1,
      duration: pcm.length / sampleRate,
      getChannelData: () => pcm,
    });
    close = vi.fn().mockResolvedValue(undefined);
  }
  vi.stubGlobal('window', {
    AudioContext: FakeDecodeAudioContext,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    location: { search: '' },
  });
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHostStore(clock: () => number = () => 1_700_000_000_000): NotebookStore {
  return new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    seedDemo: false,
    defaultEndpoint: {
      baseUrl: BASE_SETTINGS.baseUrl,
      liveModel: BASE_SETTINGS.liveModel,
      consolidatorModel: BASE_SETTINGS.consolidatorModel,
      cfAccessClientId: BASE_SETTINGS.cfAccessClientId,
    },
    defaultSecrets: {
      apiKey: BASE_SETTINGS.apiKey,
      cfAccessClientSecret: BASE_SETTINGS.cfAccessClientSecret,
    },
    defaultTheme: BASE_SETTINGS.theme,
    clock,
  });
}

function makeAdapterStore(): PcNotebookStore {
  const store = new PcNotebookStore({ storage: makeMemoryStorage() });
  store.saveSettings({ ...BASE_SETTINGS });
  return store;
}

function makeDraftResponse(verbatim: string, bullets: string[]): { rawContent: string; latencyMs: number } {
  return {
    rawContent: JSON.stringify({
      verbatim_heard: verbatim,
      no_lecture_content: false,
      ops: bullets.map((text) => ({
        op: 'append_block',
        type: 'bullet',
        content_md: text,
      })),
    }),
    latencyMs: 25,
  };
}

const audioBlobIdsToClean: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (audioBlobIdsToClean.length > 0) {
    const id = audioBlobIdsToClean.pop()!;
    await deletePcAudioBlob(id);
  }
});

describe('1. pipelineRetry pure helpers — classification, backoff, fingerprinting, cancelable sleeper', () => {
  it('classifies PcAiError instances with exact kind, retryability, settings hint, and hostErrorCode', () => {
    const authErr = classifyPipelineError(
      new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false }),
    );
    expect(authErr).toEqual({
      kind: 'auth',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Invalid access key.',
      openSettingsSuggested: true,
      hostErrorCode: 'PERMISSION_DENIED',
    });

    const notFoundErr = classifyPipelineError(
      new PcAiError('not_found', 'Selected note mode was not found on the server.', {
        status: 404,
        retryable: false,
      }),
    );
    expect(notFoundErr).toEqual({
      kind: 'not_found',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Selected note mode was not found on the server.',
      openSettingsSuggested: true,
      hostErrorCode: 'NOT_FOUND',
    });

    const quotaErr = classifyPipelineError(
      new PcAiError(
        'quota_exhausted',
        'Usage limit reached for this note mode. Switch modes or try again later.',
        { status: 429, retryable: false, retryAfterMs: 60_000 },
      ),
    );
    expect(quotaErr).toEqual({
      kind: 'quota_exhausted',
      retryable: false,
      retryAfterMs: 60_000,
      userMessage: 'Usage limit reached for this note mode. Switch modes or try again later.',
      openSettingsSuggested: true,
      hostErrorCode: 'NETWORK_ERROR',
    });

    const rateErr = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryable: true,
        retryAfterMs: 4_000,
      }),
    );
    expect(rateErr).toEqual({
      kind: 'rate_limited',
      retryable: true,
      retryAfterMs: 4_000,
      userMessage: 'Server is busy right now. Please try again shortly.',
      openSettingsSuggested: false,
      hostErrorCode: 'NETWORK_ERROR',
    });

    const badReqErr = classifyPipelineError(
      new PcAiError('bad_request', 'Server returned an unexpected response.', {
        status: 400,
        retryable: false,
      }),
    );
    expect(badReqErr).toEqual({
      kind: 'bad_request',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Server returned an unexpected response.',
      openSettingsSuggested: false,
      hostErrorCode: 'VALIDATION_ERROR',
    });

    const configErr = classifyPipelineError(
      new PcAiError('config', 'Enter a valid server address.', { retryable: false }),
    );
    expect(configErr).toEqual({
      kind: 'config',
      retryable: false,
      retryAfterMs: null,
      userMessage: 'Enter a valid server address.',
      openSettingsSuggested: true,
      hostErrorCode: 'VALIDATION_ERROR',
    });
  });

  it('classifies plain Error fallbacks including empty clip, fatal auth/404/quota/config, and transient errors', () => {
    expect(classifyPipelineError(new Error('Recorded audio clip was empty.'))).toEqual({
      kind: 'empty_clip',
      retryable: false,
      retryAfterMs: null,
      userMessage: '',
      openSettingsSuggested: false,
      hostErrorCode: 'VALIDATION_ERROR',
    });

    expect(classifyPipelineError(new Error('HTTP 401 Unauthorized')).kind).toBe('auth');
    expect(classifyPipelineError(new Error('HTTP 401 Unauthorized')).retryable).toBe(false);
    expect(classifyPipelineError(new Error('HTTP 401 Unauthorized')).userMessage).toBe(
      'Invalid access key.',
    );

    expect(classifyPipelineError(new Error('HTTP 403 Forbidden')).userMessage).toBe(
      'Access denied. Check your access key.',
    );

    expect(classifyPipelineError(new Error('404 model not found')).kind).toBe('not_found');
    expect(classifyPipelineError(new Error('404 model not found')).retryable).toBe(false);

    expect(classifyPipelineError(new Error('Daily quota exceeded limit: 0')).kind).toBe(
      'quota_exhausted',
    );
    expect(classifyPipelineError(new Error('Daily quota exceeded limit: 0')).retryable).toBe(false);

    expect(classifyPipelineError(new Error('Enter a fast note mode name.')).kind).toBe('config');
    expect(classifyPipelineError(new Error('Enter a fast note mode name.')).retryable).toBe(false);

    expect(classifyPipelineError(new Error('Request timed out after 25s'))).toMatchObject({
      kind: 'timeout',
      retryable: true,
      userMessage: 'Server took too long to respond.',
    });

    expect(classifyPipelineError(new Error('503 Service Unavailable'))).toMatchObject({
      kind: 'server_overloaded',
      retryable: true,
      userMessage: 'Server had a temporary problem. Please try again.',
    });

    expect(classifyPipelineError(new TypeError('Failed to fetch'))).toMatchObject({
      kind: 'network',
      retryable: true,
      userMessage: 'Could not reach server. Check the server address or Wi-Fi.',
    });
  });

  it('computes smart retry backoff delays and defers long Retry-After (>30s) to capped cooldown', () => {
    const overloaded = classifyPipelineError(
      new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
      }),
    );
    expect(computeRetryBackoffMs(overloaded, 1)).toEqual({ delayMs: 2_500 });
    expect(computeRetryBackoffMs(overloaded, 2)).toEqual({ delayMs: 6_000 });

    const timeout = classifyPipelineError(
      new PcAiError('timeout', 'Server took too long to respond.'),
    );
    expect(computeRetryBackoffMs(timeout, 1)).toEqual({ delayMs: 1_500 });
    expect(computeRetryBackoffMs(timeout, 2)).toEqual({ delayMs: 4_000 });

    const shortRateLimit = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryAfterMs: 4_000,
      }),
    );
    expect(computeRetryBackoffMs(shortRateLimit, 1)).toEqual({ delayMs: 4_000 });
    expect(computeRetryBackoffMs(shortRateLimit, 2)).toEqual({ delayMs: 6_000 });

    const mediumRateLimit = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryAfterMs: 28_000,
      }),
    );
    expect(computeRetryBackoffMs(mediumRateLimit, 1)).toEqual({ delayMs: 20_000 });

    const longRateLimit = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryAfterMs: 55_000,
      }),
    );
    expect(computeRetryBackoffMs(longRateLimit, 1)).toEqual({ deferToCooldownMs: 55_000 });

    const veryLongRateLimit = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryAfterMs: 120_000,
      }),
    );
    expect(computeRetryBackoffMs(veryLongRateLimit, 1)).toEqual({ deferToCooldownMs: 60_000 });
  });

  it('builds deterministic non-reversible config fingerprints without plaintext secrets or delimiter collisions', () => {
    const withSecret: AppSettings = {
      ...BASE_SETTINGS,
      cfAccessClientId: 'cf-client-id',
      cfAccessClientSecret: 'cf-super-secret',
    };
    const base = buildAiConfigFingerprint(BASE_SETTINGS);
    expect(buildAiConfigFingerprint(BASE_SETTINGS)).toBe(base);
    expect(base.length).toBeGreaterThanOrEqual(32);
    expect(base).not.toContain('AIza-test-key');
    expect(base).not.toContain(BASE_SETTINGS.baseUrl);
    expect(buildAiConfigFingerprint(withSecret)).not.toContain('cf-super-secret');
    expect(buildAiConfigFingerprint(withSecret)).not.toContain('AIza-test-key');

    expect(buildAiConfigFingerprint({ ...BASE_SETTINGS, apiKey: 'AIza-new-key' })).not.toBe(base);
    expect(buildAiConfigFingerprint({ ...BASE_SETTINGS, liveModel: 'gemini-2.5-pro' })).not.toBe(
      base,
    );
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, consolidatorModel: 'gemini-2.5-flash-lite' }),
    ).not.toBe(base);
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, baseUrl: 'http://127.0.0.1:8045/v1' }),
    ).not.toBe(base);
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, cfAccessClientId: 'cf-id' }),
    ).not.toBe(base);
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, cfAccessClientSecret: 'cf-secret' }),
    ).not.toBe(base);

    // Zero '|' delimiter ambiguity
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, baseUrl: 'a|b', liveModel: 'c' }),
    ).not.toBe(buildAiConfigFingerprint({ ...BASE_SETTINGS, baseUrl: 'a', liveModel: 'b|c' }));
    expect(
      buildAiConfigFingerprint({ ...BASE_SETTINGS, baseUrl: 'a|b', apiKey: 'c' }),
    ).not.toBe(buildAiConfigFingerprint({ ...BASE_SETTINGS, baseUrl: 'a', apiKey: 'b|c' }));
  });

  it('cancels and wakes pending timers cleanly with zero leaked timers or rejections', async () => {
    vi.useFakeTimers();
    const sleeper = createCancelableSleeper();

    let resolved = false;
    const pending = sleeper.sleep(10_000).then(() => {
      resolved = true;
    });
    expect(vi.getTimerCount()).toBe(1);

    sleeper.cancel();
    await pending;
    expect(resolved).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    let woken = false;
    const pending2 = sleeper.sleep(5_000).then(() => {
      woken = true;
    });
    expect(vi.getTimerCount()).toBe(1);
    sleeper.wake();
    await pending2;
    expect(woken).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('2. Pass-2 non-blocking drain, zero stranded chunks & prompt capture.stop reply', () => {
  it('BrowserLiveHostLink: drains segment 3 immediately while end-of-drain Pass-2 is in flight, awaits Pass-2 before Master Review, and replies capture.stop promptly', async () => {
    const pass2Started = makeDeferred<void>();
    const releasePass2 = makeDeferred<void>();
    const masterStarted = makeDeferred<void>();
    const releaseMaster = makeDeferred<void>();
    const consolidatePrompts: string[] = [];

    let chunkCalls = 0;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => {
        chunkCalls += 1;
        if (chunkCalls === 1) {
          return makeDraftResponse('Segment one concepts', ['Point 1A', 'Point 1B', 'Point 1C']);
        }
        if (chunkCalls === 2) {
          return makeDraftResponse('Segment two concepts', ['Point 2A', 'Point 2B', 'Point 2C']);
        }
        return makeDraftResponse('Segment three live arrival', ['Point 3A during Pass 2']);
      }),
      consolidateDrafts: vi.fn(async (_s, sysPrompt: string) => {
        consolidatePrompts.push(sysPrompt);
        if (sysPrompt.includes('FULL-SESSION MASTER REVIEW DIRECTIVE')) {
          masterStarted.resolve();
          await releaseMaster.promise;
          return { rawContent: '{"ops":[]}', latencyMs: 20 };
        }
        pass2Started.resolve();
        await releasePass2.promise;
        return { rawContent: '{"ops":[]}', latencyMs: 20 };
      }),
    };

    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      aiClient,
      sleep: vi.fn(async () => {}),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'Distributed Systems', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = runtime.read().document.courses[0]!.id;
    await runtime.submit('capture.start', { courseId, title: 'Consensus' });
    const lectureId = runtime.read().document.activeLectureId!;

    // Emit 2 segments producing 6 drafts -> triggers end-of-drain Pass-2 (4 >= minDrafts with excludeTrailingCount=2)
    emitChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() => expect(chunkCalls).toBe(1));
    emitChunk(makeValidWav(500), 5_000, 10_000);
    await pass2Started.promise;
    expect(consolidatePrompts).toHaveLength(1);

    // Emit segment 3 WHILE Pass-2 is still blocked -> MUST drain immediately without waiting for Pass-2!
    emitChunk(makeValidWav(500), 10_000, 15_000);
    await vi.waitFor(() => {
      expect(chunkCalls).toBe(3);
      expect(runtime.read().capture.pendingChunks).toBe(0);
    });
    expect(
      runtime.read().document.blocks.some((b) => b.contentMd.includes('Point 3A during Pass 2')),
    ).toBe(true);

    // Now stop recording WHILE Pass-2 is still in flight:
    // 1. capture.stop MUST reply promptly before Pass-2 or Master Review finish!
    const stopReply = await runtime.submit('capture.stop', { lectureId });
    expect(stopReply.ok).toBe(true);
    expect(runtime.read().capture.captureState).toBe('IDLE');

    // 2. Pass-3 Master Review MUST NOT start until in-flight Pass-2 completes!
    await Promise.resolve();
    await Promise.resolve();
    expect(consolidatePrompts).toHaveLength(1);

    // 3. Releasing Pass-2 allows Master Review to run and complete
    releasePass2.resolve();
    await masterStarted.promise;
    expect(consolidatePrompts).toHaveLength(2);
    expect(consolidatePrompts[1]).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');

    releaseMaster.resolve();
    await vi.waitFor(() => expect(runtime.read().document.refinement.phase).toBe('completed'));
    runtime.dispose();
  });

  it('BrowserLiveAdapter: drains segment 3 immediately while end-of-drain Pass-2 is in flight and awaits Pass-2 on StopLecture before Master Review', async () => {
    const pass2Started = makeDeferred<void>();
    const releasePass2 = makeDeferred<void>();
    const masterStarted = makeDeferred<void>();
    const releaseMaster = makeDeferred<void>();
    const consolidatePrompts: string[] = [];

    let chunkCalls = 0;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => {
        chunkCalls += 1;
        if (chunkCalls === 1) {
          return makeDraftResponse('Segment one concepts', ['Point 1A', 'Point 1B', 'Point 1C']);
        }
        if (chunkCalls === 2) {
          return makeDraftResponse('Segment two concepts', ['Point 2A', 'Point 2B', 'Point 2C']);
        }
        return makeDraftResponse('Segment three live arrival', ['Point 3A during Pass 2']);
      }),
      consolidateDrafts: vi.fn(async (_s, sysPrompt: string) => {
        consolidatePrompts.push(sysPrompt);
        if (sysPrompt.includes('FULL-SESSION MASTER REVIEW DIRECTIVE')) {
          masterStarted.resolve();
          await releaseMaster.promise;
          return { rawContent: '{"ops":[]}', latencyMs: 20 };
        }
        pass2Started.resolve();
        await releasePass2.promise;
        return { rawContent: '{"ops":[]}', latencyMs: 20 };
      }),
    };

    const store = makeAdapterStore();
    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapter = new BrowserLiveAdapter({
      store,
      aiClient,
      sleep: vi.fn(async () => {}),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Networks', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'TCP' } });
    await vi.waitFor(() => expect(emitChunk).toBeDefined());
    const lectureId = store.getActiveLectureId()!;

    emitChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() => expect(chunkCalls).toBe(1));
    emitChunk(makeValidWav(500), 5_000, 10_000);
    await pass2Started.promise;

    // Emit segment 3 WHILE Pass-2 is in flight -> drains immediately and pendingChunks returns to 0
    emitChunk(makeValidWav(500), 10_000, 15_000);
    await vi.waitFor(() => {
      expect(chunkCalls).toBe(3);
      const lastAudioStatus = events
        .filter((e): e is Extract<KotlinToWebMessage, { type: 'AudioStatus' }> => e.type === 'AudioStatus')
        .at(-1);
      expect(lastAudioStatus?.payload.pendingChunks).toBe(0);
    });
    expect(
      store.getBlocks(lectureId).some((b) => b.contentMd.includes('Point 3A during Pass 2')),
    ).toBe(true);

    // StopLecture awaits Pass-2 before launching Master Review
    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    await vi.waitFor(() => {
      const lastStatus = events
        .filter((e): e is Extract<KotlinToWebMessage, { type: 'AudioStatus' }> => e.type === 'AudioStatus')
        .at(-1);
      expect(lastStatus?.payload.captureState).toBe('IDLE');
    });
    expect(consolidatePrompts).toHaveLength(1);

    releasePass2.resolve();
    await masterStarted.promise;
    expect(consolidatePrompts).toHaveLength(2);
    expect(consolidatePrompts[1]).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');

    releaseMaster.resolve();
    await vi.waitFor(() => expect(adapter.getRefinementStatus().phase).toBe('completed'));
    adapter.dispose();
  });
});

describe('3. Smart retry, backoff, circuit breaker, Settings recovery & cancellation', () => {
  it.each([
    {
      label: 'auth (401)',
      error: () => new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false }),
      expectedMessage: 'Invalid access key.',
    },
    {
      label: 'not_found (404)',
      error: () =>
        new PcAiError('not_found', 'Selected note mode was not found on the server.', {
          status: 404,
          retryable: false,
        }),
      expectedMessage: 'Selected note mode was not found on the server.',
    },
    {
      label: 'quota_exhausted (daily 429)',
      error: () =>
        new PcAiError(
          'quota_exhausted',
          'Usage limit reached for this note mode. Switch modes or try again later.',
          { status: 429, retryable: false },
        ),
      expectedMessage: 'Usage limit reached for this note mode. Switch modes or try again later.',
    },
  ])(
    'BrowserLiveHostLink: fatal $label does 0 retries, bookmarks, emits 1 notice, trips circuit breaker, and resumes after vault.updateEndpoint',
    async ({ error, expectedMessage }) => {
      let nowMs = 1_700_000_000_000;
      const sleepSpy = vi.fn(async () => {});
      let failActive = true;
      const completeAudioChunk = vi.fn(async () => {
        if (failActive) throw error();
        return makeDraftResponse('Recovered after settings fix', ['Recovered note bullet']);
      });
      const consolidateDrafts = vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 }));

      let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
      let emitIdle!: (ms: number) => void;
      const link = new BrowserLiveHostLink({
        store: makeHostStore(() => nowMs),
        clock: () => nowMs,
        sleep: sleepSpy,
        aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts },
        audioSessionFactory: (cb) => {
          emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
          emitIdle = (ms) => cb.onIdleSilence(ms);
          return {
            start: vi.fn().mockResolvedValue(undefined),
            pause: vi.fn(),
            resume: vi.fn().mockResolvedValue(undefined),
            stop: vi.fn().mockResolvedValue(null),
          };
        },
      });
      const frames: HostToWebFrame[] = [];
      link.subscribe((f) => frames.push(f));
      const runtime = createHostRuntime(link);
      runtime.start();

      await runtime.submit('notebook.saveCourse', { title: 'OS', colorHex: '#2563EB', glossaryHint: '' });
      const courseId = runtime.read().document.courses[0]!.id;
      await runtime.submit('capture.start', { courseId, title: 'Memory' });

      // Chunk 1 hits fatal error -> called ONCE (0 retries), bookmarked, 1 capture_notice_* emitted
      emitChunk(makeValidWav(500), 0, 5_000);
      await vi.waitFor(() => {
        expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(1);
        expect(runtime.read().capture.pendingChunks).toBe(0);
      });
      expect(completeAudioChunk).toHaveBeenCalledTimes(1);
      expect(sleepSpy).not.toHaveBeenCalled();

      const captureNotices = () =>
        frames.filter(
          (f): f is Extract<HostToWebFrame, { frame: 'intent_res'; ok: false }> =>
            f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_'),
        );
      expect(captureNotices()).toHaveLength(1);
      expect(captureNotices()[0]!.error.userMessage).toBe(expectedMessage);

      // Chunk 2 arrives while circuit breaker is open -> ZERO extra HTTP calls, ZERO duplicate notices, bookmarked
      emitChunk(makeValidWav(500), 5_000, 10_000);
      await vi.waitFor(() => {
        expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(2);
        expect(runtime.read().capture.pendingChunks).toBe(0);
      });
      expect(completeAudioChunk).toHaveBeenCalledTimes(1);
      expect(captureNotices()).toHaveLength(1);

      // Idle consolidation is also skipped while circuit breaker is open
      emitIdle(6_000);
      await Promise.resolve();
      expect(consolidateDrafts).not.toHaveBeenCalled();

      // Updating endpoint clears circuit breaker and resumes summarizing immediately
      failActive = false;
      await runtime.submit('vault.updateEndpoint', {
        config: {
          baseUrl: BASE_SETTINGS.baseUrl,
          liveModel: 'gemini-2.5-pro',
          consolidatorModel: BASE_SETTINGS.consolidatorModel,
          cfAccessClientId: '',
        },
        writeOnlySecrets: { apiKey: 'AIza-fixed-key' },
      });

      emitChunk(makeValidWav(500), 10_000, 15_000);
      await vi.waitFor(() => {
        expect(
          runtime.read().document.blocks.some((b) => b.contentMd.includes('Recovered note bullet')),
        ).toBe(true);
      });
      expect(completeAudioChunk).toHaveBeenCalledTimes(2);
      runtime.dispose();
    },
  );

  it('BrowserLiveAdapter: fatal quota_exhausted opens circuit breaker with 0 retries, deduplicates toast, and SaveSettings clears breaker', async () => {
    let nowMs = 1_700_000_000_000;
    const sleepSpy = vi.fn(async () => {});
    let failActive = true;
    const completeAudioChunk = vi.fn(async () => {
      if (failActive) {
        throw new PcAiError(
          'quota_exhausted',
          'Usage limit reached for this note mode. Switch modes or try again later.',
          { status: 429, retryable: false },
        );
      }
      return makeDraftResponse('Recovered adapter notes', ['Adapter recovered bullet']);
    });

    const store = makeAdapterStore();
    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapter = new BrowserLiveAdapter({
      store,
      clock: () => nowMs,
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'DB', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'B-Trees' } });
    await vi.waitFor(() => expect(emitChunk).toBeDefined());
    const lectureId = store.getActiveLectureId()!;

    emitChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(store.getBlocks(lectureId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(sleepSpy).not.toHaveBeenCalled();

    const errorToasts = () =>
      events.filter(
        (e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> =>
          e.type === 'ExportResult' && !e.payload.ok,
      );
    expect(errorToasts()).toHaveLength(1);
    expect(errorToasts()[0]!.payload.message).toBe(
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );

    // Chunk 2 skipped by circuit breaker without calling AI or duplicating toast
    emitChunk(makeValidWav(500), 5_000, 10_000);
    await vi.waitFor(() =>
      expect(store.getBlocks(lectureId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(2),
    );
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(errorToasts()).toHaveLength(1);

    // SaveSettings resets circuit breaker
    failActive = false;
    adapter.send({
      type: 'SaveSettings',
      payload: { settings: { ...BASE_SETTINGS, liveModel: 'gemini-2.5-pro' } },
    });

    emitChunk(makeValidWav(500), 10_000, 15_000);
    await vi.waitFor(() =>
      expect(
        store.getBlocks(lectureId).some((b) => b.contentMd.includes('Adapter recovered bullet')),
      ).toBe(true),
    );
    expect(completeAudioChunk).toHaveBeenCalledTimes(2);
    adapter.dispose();
  });

  it('BrowserLiveHostLink: retries transient rate_limited(retryAfterMs: 4000), server_overloaded(503), and timeout with smart backoff, recovers on attempt 2, and bookmarks + notifies after 3 failures', async () => {
    const sleepCalls: number[] = [];
    const sleepSpy = vi.fn(async (ms: number) => {
      sleepCalls.push(ms);
    });

    let callIdx = 0;
    const completeAudioChunk = vi.fn(async () => {
      callIdx += 1;
      // Chunk 1: rate_limited(4000) -> succeeds on attempt 2
      if (callIdx === 1) {
        throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
          status: 429,
          retryable: true,
          retryAfterMs: 4_000,
        });
      }
      if (callIdx === 2) {
        return makeDraftResponse('Chunk 1 succeeded on retry', ['Chunk 1 recovered']);
      }
      // Chunk 2: fails 3x with 503 -> bookmarks + emits 1 notice
      throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
        retryable: true,
      });
    });

    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'Compilers', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Parsing',
    });

    // Chunk 1 recovers on attempt 2 with 4000ms retryAfterMs -> zero bookmarks, zero notices
    emitChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(
        runtime.read().document.blocks.some((b) => b.contentMd.includes('Chunk 1 recovered')),
      ).toBe(true),
    );
    expect(sleepCalls).toEqual([4_000]);
    expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(0);
    expect(
      frames.filter((f) => f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_')),
    ).toHaveLength(0);

    // Chunk 2 fails all 3 attempts with 503 -> sleeps 2500ms & 6000ms, then bookmarks + emits 1 notice
    emitChunk(makeValidWav(500), 5_000, 10_000);
    await vi.waitFor(() => {
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(1);
      expect(runtime.read().capture.pendingChunks).toBe(0);
    });
    expect(completeAudioChunk).toHaveBeenCalledTimes(5);
    expect(sleepCalls).toEqual([4_000, 2_500, 6_000]);

    const notices = frames.filter(
      (f): f is Extract<HostToWebFrame, { frame: 'intent_res'; ok: false }> =>
        f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_'),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.error.userMessage).toBe('Server had a temporary problem. Please try again.');
    runtime.dispose();
  });

  it('BrowserLiveHostLink & BrowserLiveAdapter: long retryAfterMs (55_000 > 30s) avoids stalling, bookmarks, notifies once, and respects cooldown', async () => {
    // Test HostLink
    let nowMs = 1_700_000_000_000;
    const sleepSpy = vi.fn(async () => {});
    let calls = 0;
    const completeAudioChunk = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
          status: 429,
          retryable: true,
          retryAfterMs: 55_000,
        });
      }
      return makeDraftResponse('After cooldown', ['Cooldown lifted note']);
    });

    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(() => nowMs),
      clock: () => nowMs,
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'AI', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Search',
    });

    emitChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(calls).toBe(1);

    // 10s later (inside 55s cooldown) -> skips HTTP call, bookmarks, no 2nd notice
    nowMs += 10_000;
    emitChunk(makeValidWav(500), 5_000, 10_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(2),
    );
    expect(calls).toBe(1);
    expect(
      frames.filter((f) => f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_')),
    ).toHaveLength(1);

    // 50s later (total 60s > 55s cooldown) -> cooldown expired, resumes normally!
    nowMs += 50_000;
    emitChunk(makeValidWav(500), 10_000, 15_000);
    await vi.waitFor(() =>
      expect(
        runtime.read().document.blocks.some((b) => b.contentMd.includes('Cooldown lifted note')),
      ).toBe(true),
    );
    expect(calls).toBe(2);
    runtime.dispose();

    // Test Adapter parity for long retryAfterMs
    let adapterNow = 1_700_000_000_000;
    const adapterSleep = vi.fn(async () => {});
    let adapterCalls = 0;
    const adapterAi = vi.fn(async () => {
      adapterCalls += 1;
      if (adapterCalls === 1) {
        throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
          status: 429,
          retryable: true,
          retryAfterMs: 55_000,
        });
      }
      return makeDraftResponse('Adapter after cooldown', ['Adapter cooldown lifted']);
    });
    const adapterStore = makeAdapterStore();
    let emitAdapterChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      clock: () => adapterNow,
      sleep: adapterSleep,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: adapterAi,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapterChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const c = adapterStore.saveCourse({ title: 'ML', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: c.id, title: 'SGD' } });
    await vi.waitFor(() => expect(emitAdapterChunk).toBeDefined());
    const lecId = adapterStore.getActiveLectureId()!;

    emitAdapterChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(adapterStore.getBlocks(lecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(adapterSleep).not.toHaveBeenCalled();

    adapterNow += 10_000;
    emitAdapterChunk(makeValidWav(500), 5_000, 10_000);
    await vi.waitFor(() =>
      expect(adapterStore.getBlocks(lecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(2),
    );
    expect(adapterCalls).toBe(1);

    adapterNow += 50_000;
    emitAdapterChunk(makeValidWav(500), 10_000, 15_000);
    await vi.waitFor(() =>
      expect(
        adapterStore.getBlocks(lecId).some((b) => b.contentMd.includes('Adapter cooldown lifted')),
      ).toBe(true),
    );
    expect(adapterCalls).toBe(2);
    adapter.dispose();
  });

  it('BrowserLiveHostLink: preserves merged audio range when a coalesced (consumedCount > 1) chunk fails attempt 1 and recovers on retry 2 without queue corruption', async () => {
    const releaseFirst = makeDeferred<void>();
    const sleepSpy = vi.fn(async () => {});
    const seenContexts: string[] = [];
    let callNum = 0;

    const completeAudioChunk = vi.fn(async (_s, _sys, userContext: string) => {
      callNum += 1;
      seenContexts.push(userContext);
      if (callNum === 1) {
        await releaseFirst.promise;
        return makeDraftResponse('First chunk', ['Chunk A']);
      }
      if (callNum === 2) {
        // Coalesced B+C attempt 1 fails with 503
        throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
          status: 503,
          retryable: true,
        });
      }
      if (callNum === 3) {
        // Coalesced B+C attempt 2 succeeds
        return makeDraftResponse('Coalesced B and C', ['Merged BC recovered']);
      }
      return makeDraftResponse('Chunk D', ['Chunk D clean']);
    });

    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'Physics', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Optics',
    });

    emitChunk(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() => expect(callNum).toBe(1));

    // Queue B [4000, 8000] and C [8000, 12000] while A is in flight so they coalesce into [4000, 12000]
    emitChunk(makeValidWav(500), 4_000, 8_000);
    emitChunk(makeValidWav(500), 8_000, 12_000);
    releaseFirst.resolve();

    await vi.waitFor(() => {
      expect(callNum).toBe(3);
      expect(runtime.read().capture.pendingChunks).toBe(0);
    });

    // Both attempt 1 (call 2) and retry attempt 2 (call 3) saw the full coalesced 4000..12000 window!
    expect(seenContexts[1]).toContain('CLIP_WINDOW_MS: 4000..12000');
    expect(seenContexts[2]).toContain('CLIP_WINDOW_MS: 4000..12000');

    const blocks = runtime.read().document.blocks;
    const mergedBlock = blocks.find((b) => b.contentMd.includes('Merged BC recovered'));
    expect(mergedBlock).toBeDefined();
    expect(mergedBlock?.audioStartMs).toBe(4_000);
    expect(mergedBlock?.audioEndMs).toBe(12_000);
    expect(blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(0);

    // Subsequent chunk D still drains cleanly
    emitChunk(makeValidWav(500), 12_000, 16_000);
    await vi.waitFor(() => {
      expect(callNum).toBe(4);
      expect(runtime.read().capture.pendingChunks).toBe(0);
    });
    expect(runtime.read().document.blocks.some((b) => b.contentMd.includes('Chunk D clean'))).toBe(true);
    runtime.dispose();
  });

  it('BrowserLiveHostLink: vault.updateEndpoint wakes an active backoff sleep immediately to retry with updated Settings', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const seenApiKeys: string[] = [];
    const completeAudioChunk = vi.fn(async (settings: AppSettings) => {
      callCount += 1;
      seenApiKeys.push(settings.apiKey);
      if (callCount === 1) {
        throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
          status: 503,
          retryable: true,
        });
      }
      return makeDraftResponse('Woken by settings', ['Woken retry succeeded']);
    });

    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Wake', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Wake Test',
    });

    emitChunk(makeValidWav(500), 0, 4_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    // Updating endpoint wakes the 2500ms timer immediately without advancing fake timers!
    await runtime.submit('vault.updateEndpoint', {
      config: {
        baseUrl: BASE_SETTINGS.baseUrl,
        liveModel: BASE_SETTINGS.liveModel,
        consolidatorModel: BASE_SETTINGS.consolidatorModel,
        cfAccessClientId: '',
      },
      writeOnlySecrets: { apiKey: 'AIza-woken-key' },
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(vi.getTimerCount()).toBe(0);
    expect(callCount).toBe(2);
    expect(seenApiKeys).toEqual(['AIza-test-key', 'AIza-woken-key']);
    expect(
      runtime.read().document.blocks.some((b) => b.contentMd.includes('Woken retry succeeded')),
    ).toBe(true);
    runtime.dispose();
  });

  it('BrowserLiveAdapter: retries transient rate_limited(4000) and 503 with smart backoff and preserves coalesced range on retry', async () => {
    const sleepCalls: number[] = [];
    const releaseFirst = makeDeferred<void>();
    const seenContexts: string[] = [];
    let callNum = 0;

    const completeAudioChunk = vi.fn(async (_s, _sys, userContext: string) => {
      callNum += 1;
      seenContexts.push(userContext);
      if (callNum === 1) {
        await releaseFirst.promise;
        return makeDraftResponse('Adapter first chunk', ['Adapter A']);
      }
      if (callNum === 2) {
        throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
          status: 429,
          retryable: true,
          retryAfterMs: 4_000,
        });
      }
      if (callNum === 3) {
        return makeDraftResponse('Adapter coalesced BC', ['Adapter merged BC recovered']);
      }
      throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
        retryable: true,
      });
    });

    const store = makeAdapterStore();
    let emitChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapter = new BrowserLiveAdapter({
      store,
      sleep: vi.fn(async (ms: number) => {
        sleepCalls.push(ms);
      }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const c = store.saveCourse({ title: 'AdapterRetry', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: c.id, title: 'Retry' } });
    await vi.waitFor(() => expect(emitChunk).toBeDefined());
    const lecId = store.getActiveLectureId()!;

    emitChunk(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() => expect(callNum).toBe(1));
    emitChunk(makeValidWav(500), 4_000, 8_000);
    emitChunk(makeValidWav(500), 8_000, 12_000);
    releaseFirst.resolve();

    await vi.waitFor(() =>
      expect(
        store.getBlocks(lecId).some((b) => b.contentMd.includes('Adapter merged BC recovered')),
      ).toBe(true),
    );
    expect(seenContexts[1]).toContain('CLIP_WINDOW_MS: 4000..12000');
    expect(seenContexts[2]).toContain('CLIP_WINDOW_MS: 4000..12000');
    expect(sleepCalls).toEqual([4_000]);

    // Next chunk fails 3x with 503 -> sleeps [2500, 6000], bookmarks, emits 1 toast
    emitChunk(makeValidWav(500), 12_000, 16_000);
    await vi.waitFor(() =>
      expect(store.getBlocks(lecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(sleepCalls).toEqual([4_000, 2_500, 6_000]);
    const errorToasts = events.filter(
      (e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> =>
        e.type === 'ExportResult' && !e.payload.ok,
    );
    expect(errorToasts).toHaveLength(1);
    expect(errorToasts[0]!.payload.message).toBe('Server had a temporary problem. Please try again.');
    adapter.dispose();
  });

  it('BrowserLiveHostLink & BrowserLiveAdapter: dispose() during backoff sleep cancels timer cleanly with zero leaked timers or unhandled rejections', async () => {
    vi.useFakeTimers();

    // HostLink
    const hostAi = vi.fn().mockRejectedValue(
      new PcAiError('timeout', 'Server took too long to respond.', { retryable: true }),
    );
    let emitHostChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: hostAi,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitHostChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Cancel', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Sleep',
    });

    emitHostChunk(makeValidWav(500), 0, 4_000);
    // Flush microtasks so attempt 1 fails and enters default 1500ms backoff timer
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hostAi).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    runtime.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hostAi).toHaveBeenCalledTimes(1);

    // Adapter
    const adapterAi = vi.fn().mockRejectedValue(
      new PcAiError('timeout', 'Server took too long to respond.', { retryable: true }),
    );
    let emitAdapterChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapterStore = makeAdapterStore();
    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: adapterAi,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapterChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const c = adapterStore.saveCourse({ title: 'Cancel2', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: c.id, title: 'Sleep2' } });
    await Promise.resolve();
    await Promise.resolve();

    emitAdapterChunk(makeValidWav(500), 0, 4_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(adapterAi).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    adapter.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(adapterAi).toHaveBeenCalledTimes(1);
  });
});

describe('4. Empty {} SSE defense-in-depth recovery', () => {
  it('BrowserLiveHostLink & BrowserLiveAdapter: retries empty {} response and commits notes on recovery instead of silently dropping audio', async () => {
    // HostLink
    const hostSleeps: number[] = [];
    let hostCalls = 0;
    let emitHostChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: vi.fn(async (ms: number) => {
        hostSleeps.push(ms);
      }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          hostCalls += 1;
          if (hostCalls === 1) return { rawContent: '{}', latencyMs: 12 };
          return makeDraftResponse('Recovered from empty braces', ['Recovered empty response note']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitHostChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'SSE', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Empty Braces',
    });

    emitHostChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(
        runtime.read().document.blocks.some((b) =>
          b.contentMd.includes('Recovered empty response note'),
        ),
      ).toBe(true),
    );
    expect(hostCalls).toBe(2);
    expect(hostSleeps).toEqual([1_500]);
    runtime.dispose();

    // Adapter
    const adapterSleeps: number[] = [];
    let adapterCalls = 0;
    let emitAdapterChunk!: (wav: Uint8Array, startMs: number, endMs: number) => void;
    const adapterStore = makeAdapterStore();
    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      sleep: vi.fn(async (ms: number) => {
        adapterSleeps.push(ms);
      }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          adapterCalls += 1;
          if (adapterCalls === 1) return { rawContent: '{}', latencyMs: 12 };
          return makeDraftResponse('Adapter recovered from empty braces', ['Adapter recovered empty']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapterChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const c = adapterStore.saveCourse({ title: 'SSE2', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: c.id, title: 'Empty2' } });
    await vi.waitFor(() => expect(emitAdapterChunk).toBeDefined());
    const lecId = adapterStore.getActiveLectureId()!;

    emitAdapterChunk(makeValidWav(500), 0, 5_000);
    await vi.waitFor(() =>
      expect(
        adapterStore.getBlocks(lecId).some((b) => b.contentMd.includes('Adapter recovered empty')),
      ).toBe(true),
    );
    expect(adapterCalls).toBe(2);
    expect(adapterSleeps).toEqual([1_500]);
    adapter.dispose();
  });
});

describe('5. rebuildLectureFromAudio snapshot safety, error propagation & importAudioFile notices', () => {
  const seedLectureWithBlocksAndAudio = async (
    store: NotebookStore | PcNotebookStore,
    lectureId: string,
  ): Promise<NoteBlock[]> => {
    const initialBlocks: NoteBlock[] = [
      {
        id: 'b_draft_1',
        lectureId,
        sortKey: 'a0',
        type: 'bullet',
        contentMd: 'Original AI note that must NOT be lost on failed rebuild',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 5_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1_000,
      },
      {
        id: 'b_locked_1',
        lectureId,
        sortKey: 'a1',
        type: 'paragraph',
        contentMd: 'User locked note',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 5_000,
        audioEndMs: 8_000,
        status: 'user_locked',
        supersededBy: null,
        revision: 2,
        updatedAt: 1_000,
      },
    ];
    store.setBlocks(lectureId, initialBlocks);
    const fakeBlob = {
      size: 4096,
      arrayBuffer: async () => new ArrayBuffer(16),
    } as unknown as Blob;
    audioBlobIdsToClean.push(lectureId);
    await savePcAudioBlob(lectureId, fakeBlob);
    return initialBlocks;
  };

  it('BrowserLiveHostLink: fatal rebuild error aborts on chunk 1, restores previousBlocks, resets pendingChunks to 0, and returns ok=false; transient 503 retries and succeeds', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());

    const store = makeHostStore();
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Greedy');
    store.updateLecture(lecture.id, { status: 'COMPLETED', audioPath: 'greedy.wav' });
    await seedLectureWithBlocksAndAudio(store, lecture.id);

    const sleepSpy = vi.fn(async () => {});
    let mode: 'fatal' | 'transient' = 'fatal';
    let transientAttempt = 0;
    const completeAudioChunk = vi.fn(async () => {
      if (mode === 'fatal') {
        throw new PcAiError(
          'quota_exhausted',
          'Usage limit reached for this note mode. Switch modes or try again later.',
          { status: 429, retryable: false },
        );
      }
      transientAttempt += 1;
      if (transientAttempt === 1) {
        throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
          status: 503,
          retryable: true,
        });
      }
      return makeDraftResponse('Rebuilt speech chunk', [`Rebuilt point ${transientAttempt}`]);
    });

    const link = new BrowserLiveHostLink({
      store,
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Fatal error on chunk 1 of >=2 -> aborts after 1 AI call, restores ALL previousBlocks!
    const failReply = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lecture.id,
    });
    expect(failReply.ok).toBe(false);
    if (!failReply.ok) {
      expect(failReply.error.userMessage).toBe(
        'Usage limit reached for this note mode. Switch modes or try again later.',
      );
    }
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(runtime.read().capture.pendingChunks).toBe(0);
    expect(store.getBlocks(lecture.id).map((b) => b.id)).toEqual(['b_draft_1', 'b_locked_1']);
    expect(store.getBlocks(lecture.id)[0]!.contentMd).toContain('must NOT be lost');

    // 2. Transient 503 on chunk 1 retries via injected sleep and completes rebuild cleanly
    mode = 'transient';
    completeAudioChunk.mockClear();
    const okReply = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lecture.id,
    });
    expect(okReply.ok).toBe(true);
    expect(sleepSpy).toHaveBeenCalled();
    expect(runtime.read().capture.pendingChunks).toBe(0);
    expect(store.getBlocks(lecture.id).some((b) => b.contentMd.includes('Rebuilt point'))).toBe(true);
    expect(store.getBlocks(lecture.id).some((b) => b.id === 'b_locked_1')).toBe(true);
    runtime.dispose();
  });

  it('BrowserLiveAdapter: fatal rebuild error aborts on chunk 1, restores previousBlocks, emits error toast, and returns false; transient 503 retries and succeeds', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());

    const store = makeAdapterStore();
    const course = store.saveCourse({ title: 'Graphs', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Flows');
    store.updateLecture(lecture.id, { status: 'COMPLETED', audioPath: 'flows.wav' });
    await seedLectureWithBlocksAndAudio(store, lecture.id);

    const sleepSpy = vi.fn(async () => {});
    let mode: 'fatal' | 'transient' = 'fatal';
    let transientAttempt = 0;
    const completeAudioChunk = vi.fn(async () => {
      if (mode === 'fatal') {
        throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
      }
      transientAttempt += 1;
      if (transientAttempt === 1) {
        throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
          status: 503,
          retryable: true,
        });
      }
      return makeDraftResponse('Adapter rebuilt chunk', [`Adapter rebuilt ${transientAttempt}`]);
    });

    const adapter = new BrowserLiveAdapter({
      store,
      sleep: sleepSpy,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));

    const okFatal = await adapter.rebuildLectureFromAudio(lecture.id);
    expect(okFatal).toBe(false);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(store.getBlocks(lecture.id).map((b) => b.id)).toEqual(['b_draft_1', 'b_locked_1']);
    const failToast = events
      .filter((e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> => e.type === 'ExportResult')
      .at(-1);
    expect(failToast?.payload.ok).toBe(false);
    expect(failToast?.payload.message).toBe('Invalid access key.');

    mode = 'transient';
    completeAudioChunk.mockClear();
    const okTransient = await adapter.rebuildLectureFromAudio(lecture.id);
    expect(okTransient).toBe(true);
    expect(sleepSpy).toHaveBeenCalled();
    expect(store.getBlocks(lecture.id).some((b) => b.contentMd.includes('Adapter rebuilt'))).toBe(true);
    adapter.dispose();
  });

  it('BrowserLiveHostLink.importAudioFile emits capture_notice_* when background rebuild fails', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());

    const store = makeHostStore();
    const course = store.saveCourse({ title: 'Imported', colorHex: '#2563EB', glossaryHint: '' });
    const link = new BrowserLiveHostLink({
      store,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockRejectedValue(
          new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false }),
        ),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    link.start();

    const fakeFile = new File([new Uint8Array([1, 2, 3, 4, 5, 6])], 'seminar.wav', {
      type: 'audio/wav',
    });
    const importedId = await link.importAudioFile(course.id, fakeFile);
    expect(importedId).toBeTruthy();
    audioBlobIdsToClean.push(importedId!);

    await vi.waitFor(() => {
      const notices = frames.filter(
        (f): f is Extract<HostToWebFrame, { frame: 'intent_res'; ok: false }> =>
          f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_'),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]!.error.userMessage).toBe('Invalid access key.');
    });
    link.dispose();
  });

  it('BrowserLiveHostLink & BrowserLiveAdapter: mid-rebuild fatal abort after chunk 1 succeeds surfaces error without wiping chunk 1 rebuilt notes', async () => {
    stubAudioContextForDecode(makeThreeChunkSpeechPcm());

    // 1. BrowserLiveHostLink: chunk 1 succeeds, chunk 2 hits fatal quota_exhausted -> stops (2 calls, not 3), keeps chunk 1 note, returns ok=false
    const hostStore = makeHostStore();
    const hostCourse = hostStore.saveCourse({ title: 'MidAbort', colorHex: '#2563EB', glossaryHint: '' });
    const hostLecture = hostStore.createLecture(hostCourse.id, 'Partial Quota');
    hostStore.updateLecture(hostLecture.id, { status: 'COMPLETED', audioPath: 'partial.wav' });
    await seedLectureWithBlocksAndAudio(hostStore, hostLecture.id);

    let hostChunkCalls = 0;
    const hostComplete = vi.fn(async () => {
      hostChunkCalls += 1;
      if (hostChunkCalls === 1) {
        return makeDraftResponse('First rebuilt chunk', ['Chunk 1 rebuilt cleanly']);
      }
      throw new PcAiError(
        'quota_exhausted',
        'Usage limit reached for this note mode. Switch modes or try again later.',
        { status: 429, retryable: false },
      );
    });
    const hostConsolidate = vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 }));

    const link = new BrowserLiveHostLink({
      store: hostStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: hostComplete,
        consolidateDrafts: hostConsolidate,
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const hostReply = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: hostLecture.id,
    });
    expect(hostReply.ok).toBe(false);
    if (!hostReply.ok) {
      expect(hostReply.error.userMessage).toBe(
        'Usage limit reached for this note mode. Switch modes or try again later.',
      );
    }
    expect(hostComplete).toHaveBeenCalledTimes(2);
    expect(hostConsolidate).not.toHaveBeenCalled();
    expect(runtime.read().capture.pendingChunks).toBe(0);
    // Chunk 1 rebuilt note + user_locked note are kept (NOT rolled back to old non-locked blocks)
    expect(
      hostStore.getBlocks(hostLecture.id).some((b) => b.contentMd.includes('Chunk 1 rebuilt cleanly')),
    ).toBe(true);
    expect(hostStore.getBlocks(hostLecture.id).some((b) => b.id === 'b_locked_1')).toBe(true);
    expect(hostStore.getBlocks(hostLecture.id).some((b) => b.id === 'b_draft_1')).toBe(false);
    runtime.dispose();

    // 2. BrowserLiveAdapter: chunk 1 succeeds, chunk 2 hits fatal auth -> stops (2 calls), keeps chunk 1 note, emits error toast and returns false
    const adapterStore = makeAdapterStore();
    const adapterCourse = adapterStore.saveCourse({ title: 'MidAbort2', colorHex: '#2563EB', glossaryHint: '' });
    const adapterLecture = adapterStore.createLecture(adapterCourse.id, 'Partial Auth');
    adapterStore.updateLecture(adapterLecture.id, { status: 'COMPLETED', audioPath: 'partial2.wav' });
    await seedLectureWithBlocksAndAudio(adapterStore, adapterLecture.id);

    let adapterChunkCalls = 0;
    const adapterComplete = vi.fn(async () => {
      adapterChunkCalls += 1;
      if (adapterChunkCalls === 1) {
        return makeDraftResponse('Adapter first rebuilt chunk', ['Adapter chunk 1 rebuilt cleanly']);
      }
      throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
    });
    const adapterConsolidate = vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 }));

    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: adapterComplete,
        consolidateDrafts: adapterConsolidate,
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));

    const adapterOk = await adapter.rebuildLectureFromAudio(adapterLecture.id);
    expect(adapterOk).toBe(false);
    expect(adapterComplete).toHaveBeenCalledTimes(2);
    expect(adapterConsolidate).not.toHaveBeenCalled();
    expect(
      adapterStore
        .getBlocks(adapterLecture.id)
        .some((b) => b.contentMd.includes('Adapter chunk 1 rebuilt cleanly')),
    ).toBe(true);
    expect(adapterStore.getBlocks(adapterLecture.id).some((b) => b.id === 'b_locked_1')).toBe(true);
    expect(adapterStore.getBlocks(adapterLecture.id).some((b) => b.id === 'b_draft_1')).toBe(false);
    const toast = events
      .filter((e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> => e.type === 'ExportResult')
      .at(-1);
    expect(toast?.payload.ok).toBe(false);
    expect(toast?.payload.message).toBe('Invalid access key.');
    adapter.dispose();
  });
});

describe('6. polishLecture honest error reply', () => {
  it('BrowserLiveHostLink & BrowserLiveAdapter: failed consolidateDrafts surfaces honest error instead of claiming notes are already clean', async () => {
    // HostLink
    const hostStore = makeHostStore();
    const course = hostStore.saveCourse({ title: 'Ethics', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = hostStore.createLecture(course.id, 'Lecture 1');
    hostStore.updateLecture(lecture.id, { status: 'COMPLETED' });
    hostStore.setBlocks(lecture.id, [
      {
        id: 'b_1',
        lectureId: lecture.id,
        sortKey: 'a0',
        type: 'bullet',
        contentMd: 'Raw draft point awaiting polish',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 3_000,
        status: 'draft',
        supersededBy: null,
        revision: 1,
        updatedAt: 1_000,
      },
    ]);

    const link = new BrowserLiveHostLink({
      store: hostStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn().mockRejectedValue(
          new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false }),
        ),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const polishReply = await runtime.submit('notebook.runAssistant', {
      action: 'polish',
      lectureId: lecture.id,
    });
    expect(polishReply.ok).toBe(false);
    if (!polishReply.ok) {
      expect(polishReply.error.code).toBe('PERMISSION_DENIED');
      expect(polishReply.error.userMessage).toBe('Invalid access key.');
    }
    expect(runtime.read().document.refinement.phase).toBe('idle');
    runtime.dispose();

    // Adapter
    const adapterStore = makeAdapterStore();
    const c2 = adapterStore.saveCourse({ title: 'Ethics 2', colorHex: '#2563EB', glossaryHint: '' });
    const l2 = adapterStore.createLecture(c2.id, 'Lecture 2');
    adapterStore.updateLecture(l2.id, { status: 'COMPLETED' });
    adapterStore.setBlocks(l2.id, [
      {
        id: 'b_2',
        lectureId: l2.id,
        sortKey: 'a0',
        type: 'bullet',
        contentMd: 'Raw adapter draft awaiting polish',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 3_000,
        status: 'draft',
        supersededBy: null,
        revision: 1,
        updatedAt: 1_000,
      },
    ]);

    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn().mockRejectedValue(
          new PcAiError(
            'quota_exhausted',
            'Usage limit reached for this note mode. Switch modes or try again later.',
            { status: 429, retryable: false },
          ),
        ),
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));

    const updated = await adapter.polishLecture(l2.id);
    expect(updated).toBe(false);
    const toast = events
      .filter((e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> => e.type === 'ExportResult')
      .at(-1);
    expect(toast?.payload.ok).toBe(false);
    expect(toast?.payload.message).toBe(
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );
    expect(adapter.getRefinementStatus().phase).toBe('idle');
    adapter.dispose();
  });
});

describe('7. Differential review hardening — rollback merge, concurrency locks, breaker rules & error hygiene', () => {
  const makeFiveChunkSpeechPcm = (): Float32Array => {
    const sampleRate = 16_000;
    const totalSamples = sampleRate * 50;
    const pcm = new Float32Array(totalSamples);
    const fillTone = (startSec: number, endSec: number) => {
      const from = Math.floor(startSec * sampleRate);
      const to = Math.floor(endSec * sampleRate);
      for (let i = from; i < to; i += 1) {
        pcm[i] = Math.sin((2 * Math.PI * 260 * i) / sampleRate) * 0.09;
      }
    };
    for (let k = 0; k < 5; k += 1) {
      fillTone(k * 10 + 0.2, k * 10 + 8.5);
    }
    return pcm;
  };

  const seedAudioForLecture = async (lectureId: string): Promise<void> => {
    const fakeBlob = {
      size: 4096,
      arrayBuffer: async () => new ArrayBuffer(16),
    } as unknown as Blob;
    audioBlobIdsToClean.push(lectureId);
    await savePcAudioBlob(lectureId, fakeBlob);
  };

  const makeBlock = (
    lectureId: string,
    id: string,
    sortKey: string,
    status: NoteBlock['status'],
    contentMd: string,
    revision = 1,
  ): NoteBlock => ({
    id,
    lectureId,
    sortKey,
    type: 'bullet',
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 4_000,
    status,
    supersededBy: null,
    revision,
    updatedAt: 1_000,
  });

  it('DA-1/RT-4: importLectureFile rejects while rebuild (consolidating) or queue drain is active', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());
    const store = makeHostStore();
    const course = store.saveCourse({ title: 'Guard', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Completed');
    store.updateLecture(lecture.id, { status: 'COMPLETED', audioPath: 'c.wav' });
    await seedAudioForLecture(lecture.id);

    const chunkStarted = makeDeferred<void>();
    const releaseChunk = makeDeferred<void>();
    let emitChunk!: (wav: Uint8Array, s: number, e: number) => void;
    const link = new BrowserLiveHostLink({
      store,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          chunkStarted.resolve();
          await releaseChunk.promise;
          return makeDraftResponse('Rebuilt text', ['Rebuilt bullet']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const rebuildPending = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lecture.id,
    });
    await chunkStarted.promise;

    await expect(
      link.importLectureFile(
        lecture.id,
        new File(['pdf'], 'notes.pdf', { type: 'application/pdf' }),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Wait until note review finishes before summarizing files.');

    releaseChunk.resolve();
    await rebuildPending;

    // Also reject during trailing drainingQueue after capture.stop
    const drainStarted = makeDeferred<void>();
    const releaseDrain = makeDeferred<void>();
    const link2 = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          drainStarted.resolve();
          await releaseDrain.promise;
          return makeDraftResponse('Tail chunk', ['Tail note']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime2 = createHostRuntime(link2);
    runtime2.start();
    await runtime2.submit('notebook.saveCourse', { title: 'C', colorHex: '#2563EB', glossaryHint: '' });
    await runtime2.submit('capture.start', {
      courseId: runtime2.read().document.courses[0]!.id,
      title: 'Live',
    });
    const liveLecId = runtime2.read().document.activeLectureId!;
    emitChunk(makeValidWav(500), 0, 4_000);
    await drainStarted.promise;
    await runtime2.submit('capture.stop', { lectureId: liveLecId });
    expect(runtime2.read().capture.captureState).toBe('IDLE');

    await expect(
      link2.importLectureFile(
        liveLecId,
        new File(['pdf'], 'tail.pdf', { type: 'application/pdf' }),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Wait until note review finishes before summarizing files.');

    releaseDrain.resolve();
    runtime.dispose();
    runtime2.dispose();
  });

  it('DA-1/RT-4: zero-ops chunk 0 (no_lecture_content) + chunk 1 fatal error still triggers merge-rollback preserving concurrent edits, additions, and locked deletions (HostLink & Adapter)', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());

    // HostLink
    const hostStore = makeHostStore();
    const hc = hostStore.saveCourse({ title: 'Rollback', colorHex: '#2563EB', glossaryHint: '' });
    const hl = hostStore.createLecture(hc.id, 'ZeroOps');
    hostStore.updateLecture(hl.id, { status: 'COMPLETED', audioPath: 'z.wav' });
    hostStore.setBlocks(hl.id, [
      makeBlock(hl.id, 'b_unlocked', 'a0', 'stable', 'Pre-rebuild unlocked note', 1),
      makeBlock(hl.id, 'b_locked_edit', 'a1', 'user_locked', 'Old locked text', 2),
      makeBlock(hl.id, 'b_locked_del', 'a2', 'user_locked', 'User will delete me', 3),
    ]);
    await seedAudioForLecture(hl.id);

    const chunk1Started = makeDeferred<void>();
    const releaseChunk1 = makeDeferred<void>();
    let hCalls = 0;
    const link = new BrowserLiveHostLink({
      store: hostStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          hCalls += 1;
          if (hCalls === 1) {
            return {
              rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
              latencyMs: 10,
            };
          }
          chunk1Started.resolve();
          await releaseChunk1.promise;
          throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const rebuildPromise = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: hl.id,
    });
    await chunk1Started.promise;

    // Concurrent user mutations during rebuild
    await runtime.submit('notebook.editBlock', {
      lectureId: hl.id,
      blockId: 'b_locked_edit',
      contentMd: 'Updated locked text mid-rebuild',
    });
    await runtime.submit('notebook.deleteBlock', {
      lectureId: hl.id,
      blockId: 'b_locked_del',
    });
    await runtime.submit('notebook.createBlock', {
      lectureId: hl.id,
      afterBlockId: 'b_locked_edit',
      type: 'paragraph',
      contentMd: 'Brand new user block mid-rebuild',
    });

    releaseChunk1.resolve();
    const res = await rebuildPromise;
    expect(res.ok).toBe(false);

    const finalHostBlocks = hostStore.getBlocks(hl.id);
    expect(finalHostBlocks.some((b) => b.id === 'b_unlocked')).toBe(true);
    expect(finalHostBlocks.find((b) => b.id === 'b_locked_edit')?.contentMd).toBe(
      'Updated locked text mid-rebuild',
    );
    expect(finalHostBlocks.some((b) => b.id === 'b_locked_del')).toBe(false);
    expect(
      finalHostBlocks.some((b) => b.contentMd === 'Brand new user block mid-rebuild'),
    ).toBe(true);
    runtime.dispose();

    // Adapter parity
    const adapterStore = makeAdapterStore();
    const ac = adapterStore.saveCourse({ title: 'RollbackA', colorHex: '#2563EB', glossaryHint: '' });
    const al = adapterStore.createLecture(ac.id, 'ZeroOpsA');
    adapterStore.updateLecture(al.id, { status: 'COMPLETED', audioPath: 'za.wav' });
    adapterStore.setBlocks(al.id, [
      makeBlock(al.id, 'a_unlocked', 'a0', 'stable', 'Adapter pre-rebuild note', 1),
      makeBlock(al.id, 'a_locked_edit', 'a1', 'user_locked', 'Old adapter locked', 2),
      makeBlock(al.id, 'a_locked_del', 'a2', 'user_locked', 'Delete adapter locked', 3),
    ]);
    await seedAudioForLecture(al.id);

    const aChunk1Started = makeDeferred<void>();
    const aReleaseChunk1 = makeDeferred<void>();
    let aCalls = 0;
    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          aCalls += 1;
          if (aCalls === 1) {
            return {
              rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
              latencyMs: 10,
            };
          }
          aChunk1Started.resolve();
          await aReleaseChunk1.promise;
          throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const aRebuild = adapter.rebuildLectureFromAudio(al.id);
    await aChunk1Started.promise;

    adapter.send({
      type: 'UserEditBlock',
      payload: { lectureId: al.id, blockId: 'a_locked_edit', contentMd: 'Updated adapter locked' },
    });
    adapter.send({
      type: 'UserDeleteBlock',
      payload: { lectureId: al.id, blockId: 'a_locked_del' },
    });
    adapter.send({
      type: 'UserCreateBlock',
      payload: {
        lectureId: al.id,
        afterBlockId: 'a_locked_edit',
        type: 'paragraph',
        contentMd: 'New adapter block mid-rebuild',
      },
    });

    aReleaseChunk1.resolve();
    expect(await aRebuild).toBe(false);
    const finalAdapterBlocks = adapterStore.getBlocks(al.id);
    expect(finalAdapterBlocks.some((b) => b.id === 'a_unlocked')).toBe(true);
    expect(finalAdapterBlocks.find((b) => b.id === 'a_locked_edit')?.contentMd).toBe(
      'Updated adapter locked',
    );
    expect(finalAdapterBlocks.some((b) => b.id === 'a_locked_del')).toBe(false);
    expect(
      finalAdapterBlocks.some((b) => b.contentMd === 'New adapter block mid-rebuild'),
    ).toBe(true);
    adapter.dispose();
  });

  it('DA-5: deleting a lecture mid-rebuild cancels remaining chunks and leaves zero orphaned blocks (HostLink & Adapter)', async () => {
    stubAudioContextForDecode(makeThreeChunkSpeechPcm());

    // HostLink
    const hostStore = makeHostStore();
    const hc = hostStore.saveCourse({ title: 'Del', colorHex: '#2563EB', glossaryHint: '' });
    const hl = hostStore.createLecture(hc.id, 'DoDelete');
    hostStore.updateLecture(hl.id, { status: 'COMPLETED', audioPath: 'd.wav' });
    await seedAudioForLecture(hl.id);

    const hStarted = makeDeferred<void>();
    const hRelease = makeDeferred<void>();
    const hComplete = vi.fn(async () => {
      hStarted.resolve();
      await hRelease.promise;
      return makeDraftResponse('Should not resurrect', ['Orphan bullet']);
    });
    const link = new BrowserLiveHostLink({
      store: hostStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: hComplete,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const pending = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: hl.id,
    });
    await hStarted.promise;
    await runtime.submit('notebook.deleteLecture', { lectureId: hl.id });
    hRelease.resolve();
    const reply = await pending;
    expect(reply.ok).toBe(false);
    expect(hComplete).toHaveBeenCalledTimes(1);
    expect(hostStore.getBlocks(hl.id)).toEqual([]);
    runtime.dispose();

    // Adapter parity
    const aStore = makeAdapterStore();
    const ac = aStore.saveCourse({ title: 'DelA', colorHex: '#2563EB', glossaryHint: '' });
    const al = aStore.createLecture(ac.id, 'DoDeleteA');
    aStore.updateLecture(al.id, { status: 'COMPLETED', audioPath: 'da.wav' });
    await seedAudioForLecture(al.id);

    const aStarted = makeDeferred<void>();
    const aRelease = makeDeferred<void>();
    const aComplete = vi.fn(async () => {
      aStarted.resolve();
      await aRelease.promise;
      return makeDraftResponse('Should not resurrect adapter', ['Adapter orphan']);
    });
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: aComplete,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const aPending = adapter.rebuildLectureFromAudio(al.id);
    await aStarted.promise;
    adapter.send({ type: 'DeleteLecture', payload: { lectureId: al.id } });
    aRelease.resolve();
    expect(await aPending).toBe(false);
    expect(aComplete).toHaveBeenCalledTimes(1);
    expect(aStore.getBlocks(al.id)).toEqual([]);
    adapter.dispose();
  });

  it('DA-4: single HTTP 400 (bad_request) bookmarks/drops only that chunk without opening circuit breaker (HostLink & Adapter)', async () => {
    // HostLink
    let hCalls = 0;
    let emitHost!: (wav: Uint8Array, s: number, e: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          hCalls += 1;
          if (hCalls === 1) {
            throw new PcAiError('bad_request', 'Server returned an unexpected response.', {
              status: 400,
              retryable: false,
            });
          }
          return makeDraftResponse('Healthy chunk 2', ['Chunk 2 survived 400']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitHost = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: '400', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'BadReq',
    });

    emitHost(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(hCalls).toBe(1);
    expect(
      frames.filter((f) => f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_')),
    ).toHaveLength(1);

    // Chunk 2 MUST NOT be blocked by circuit breaker!
    emitHost(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(
        runtime.read().document.blocks.some((b) => b.contentMd.includes('Chunk 2 survived 400')),
      ).toBe(true),
    );
    expect(hCalls).toBe(2);
    runtime.dispose();

    // Adapter parity
    let aCalls = 0;
    let emitAdapter!: (wav: Uint8Array, s: number, e: number) => void;
    const aStore = makeAdapterStore();
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          aCalls += 1;
          if (aCalls === 1) {
            throw new PcAiError('bad_request', 'Server returned an unexpected response.', {
              status: 400,
              retryable: false,
            });
          }
          return makeDraftResponse('Adapter healthy chunk 2', ['Adapter chunk 2 survived 400']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapter = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    const ac = aStore.saveCourse({ title: '400A', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: ac.id, title: 'BadReqA' } });
    await vi.waitFor(() => expect(emitAdapter).toBeDefined());
    const aLecId = aStore.getActiveLectureId()!;

    emitAdapter(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() =>
      expect(aStore.getBlocks(aLecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    expect(
      events.filter((e) => e.type === 'ExportResult' && !e.payload.ok),
    ).toHaveLength(1);

    emitAdapter(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(
        aStore.getBlocks(aLecId).some((b) => b.contentMd.includes('Adapter chunk 2 survived 400')),
      ).toBe(true),
    );
    expect(aCalls).toBe(2);
    adapter.dispose();
  });

  it('RT-12: quota_exhausted opens permanent (Infinity) circuit breaker past 60s until settings change (HostLink & Adapter)', async () => {
    // HostLink
    let hNow = 1_700_000_000_000;
    let hFail = true;
    const hComplete = vi.fn(async () => {
      if (hFail) {
        throw new PcAiError(
          'quota_exhausted',
          'Usage limit reached for this note mode. Switch modes or try again later.',
          { status: 429, retryable: false },
        );
      }
      return makeDraftResponse('Resumed after settings', ['Quota resumed']);
    });
    let emitHost!: (wav: Uint8Array, s: number, e: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(() => hNow),
      clock: () => hNow,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: hComplete,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitHost = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Q', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'QuotaInf',
    });

    emitHost(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );

    // Advance 10 minutes (> old 60s expiry) -> STILL open!
    hNow += 600_000;
    emitHost(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(2),
    );
    expect(hComplete).toHaveBeenCalledTimes(1);

    hFail = false;
    await runtime.submit('vault.updateEndpoint', {
      config: {
        baseUrl: BASE_SETTINGS.baseUrl,
        liveModel: 'gemini-2.5-pro',
        consolidatorModel: BASE_SETTINGS.consolidatorModel,
        cfAccessClientId: '',
      },
      writeOnlySecrets: { apiKey: BASE_SETTINGS.apiKey },
    });
    emitHost(makeValidWav(500), 8_000, 12_000);
    await vi.waitFor(() =>
      expect(runtime.read().document.blocks.some((b) => b.contentMd.includes('Quota resumed'))).toBe(
        true,
      ),
    );
    expect(hComplete).toHaveBeenCalledTimes(2);
    runtime.dispose();

    // Adapter parity
    let aNow = 1_700_000_000_000;
    const aComplete = vi.fn().mockRejectedValue(
      new PcAiError(
        'quota_exhausted',
        'Usage limit reached for this note mode. Switch modes or try again later.',
        { status: 429, retryable: false },
      ),
    );
    const aStore = makeAdapterStore();
    let emitAdapter!: (wav: Uint8Array, s: number, e: number) => void;
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      clock: () => aNow,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: aComplete,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapter = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const ac = aStore.saveCourse({ title: 'QA', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: ac.id, title: 'QuotaInfA' } });
    await vi.waitFor(() => expect(emitAdapter).toBeDefined());
    const aLecId = aStore.getActiveLectureId()!;

    emitAdapter(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() =>
      expect(aStore.getBlocks(aLecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    aNow += 600_000;
    emitAdapter(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(aStore.getBlocks(aLecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(2),
    );
    expect(aComplete).toHaveBeenCalledTimes(1);
    adapter.dispose();
  });

  it('DA-8/RT-7a: double polishLecture during in-flight Pass-2 runs Master Review once and reports blocked call as CONFLICT (never falsely clean)', async () => {
    const pass2Started = makeDeferred<void>();
    const releasePass2 = makeDeferred<void>();
    const masterStarted = makeDeferred<void>();
    const releaseMaster = makeDeferred<void>();
    let masterCalls = 0;
    let activeMaster = 0;
    let maxConcurrentMaster = 0;

    let emitChunk!: (wav: Uint8Array, s: number, e: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () =>
          makeDraftResponse('Draft batch', ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']),
        ),
        consolidateDrafts: vi.fn(async (_s, sysPrompt: string) => {
          if (sysPrompt.includes('FULL-SESSION MASTER REVIEW DIRECTIVE')) {
            masterCalls += 1;
            activeMaster += 1;
            maxConcurrentMaster = Math.max(maxConcurrentMaster, activeMaster);
            masterStarted.resolve();
            await releaseMaster.promise;
            activeMaster -= 1;
            return { rawContent: '{"ops":[]}', latencyMs: 10 };
          }
          pass2Started.resolve();
          await releasePass2.promise;
          return { rawContent: '{"ops":[]}', latencyMs: 10 };
        }),
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Race', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('vault.updatePreferences', { finalReviewDepth: 'off' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'DoublePolish',
    });
    const lecId = runtime.read().document.activeLectureId!;

    emitChunk(makeValidWav(500), 0, 5_000);
    await pass2Started.promise;

    // Stop capture without kicking Master Review (finalReviewDepth stays 'off') while Pass-2 is still running
    await runtime.submit('capture.stop', { lectureId: lecId });

    // Launch TWO concurrent polish calls while Pass-2 is active
    const p1 = runtime.submit('notebook.runAssistant', { action: 'polish', lectureId: lecId });
    const p2 = runtime.submit('notebook.runAssistant', { action: 'polish', lectureId: lecId });

    releasePass2.resolve();
    await masterStarted.promise;
    const secondRes = await p2;
    expect(secondRes.ok).toBe(false);
    if (!secondRes.ok) {
      expect(secondRes.error.code).toBe('CONFLICT');
      expect(secondRes.error.userMessage).not.toBe('Notes are already clean.');
    }

    releaseMaster.resolve();
    const firstRes = await p1;
    expect(firstRes.ok).toBe(true);
    expect(masterCalls).toBe(1);
    expect(maxConcurrentMaster).toBe(1);
    runtime.dispose();
  });

  it('DA-8/RT-7b: active rebuild assigns activeConsolidation, blocks polish with CONFLICT, and blocks capture.start without waking rebuild retry sleeper', async () => {
    stubAudioContextForDecode(makeMultiChunkSpeechPcm());
    const store = makeHostStore();
    const c = store.saveCourse({ title: 'Lock', colorHex: '#2563EB', glossaryHint: '' });
    const l = store.createLecture(c.id, 'Rebuilding');
    store.updateLecture(l.id, { status: 'COMPLETED', audioPath: 'r.wav' });
    await seedAudioForLecture(l.id);

    const sleepStarted = makeDeferred<void>();
    const releaseSleep = makeDeferred<void>();
    let calls = 0;
    const link = new BrowserLiveHostLink({
      store,
      sleep: async () => {
        sleepStarted.resolve();
        await releaseSleep.promise;
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
              status: 503,
              retryable: true,
            });
          }
          return makeDraftResponse('Rebuilt after sleep', ['Clean rebuilt']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const rebuildPromise = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: l.id,
    });
    await sleepStarted.promise;

    // capture.start must reject cleanly with CONFLICT and MUST NOT wake rebuild's sleep!
    const startRes = await runtime.submit('capture.start', { courseId: c.id, title: 'Blocked' });
    expect(startRes.ok).toBe(false);
    if (!startRes.ok) {
      expect(startRes.error.code).toBe('CONFLICT');
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    // polish during active rebuild must reject with CONFLICT (NOT ok:true 'Notes are already clean.')
    const polishRes = await runtime.submit('notebook.runAssistant', {
      action: 'polish',
      lectureId: l.id,
    });
    expect(polishRes.ok).toBe(false);
    if (!polishRes.ok) {
      expect(polishRes.error.code).toBe('CONFLICT');
    }

    releaseSleep.resolve();
    const rebuildRes = await rebuildPromise;
    expect(rebuildRes.ok).toBe(true);
    runtime.dispose();

    // Adapter parity: active rebuild blocks StartLecture without waking retry sleep and blocks polishLecture without false clean toast
    const aStore = makeAdapterStore();
    const ac = aStore.saveCourse({ title: 'LockA', colorHex: '#2563EB', glossaryHint: '' });
    const al = aStore.createLecture(ac.id, 'RebuildingA');
    aStore.updateLecture(al.id, { status: 'COMPLETED', audioPath: 'ra.wav' });
    await seedAudioForLecture(al.id);
    const aSleepStarted = makeDeferred<void>();
    const aReleaseSleep = makeDeferred<void>();
    let aCalls = 0;
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: async () => {
        aSleepStarted.resolve();
        await aReleaseSleep.promise;
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          aCalls += 1;
          if (aCalls === 1) {
            throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
              status: 503,
              retryable: true,
            });
          }
          return makeDraftResponse('Adapter rebuilt', ['Adapter clean rebuilt']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const aEvents: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => aEvents.push(m));
    const aRebuild = adapter.rebuildLectureFromAudio(al.id);
    await aSleepStarted.promise;
    adapter.send({ type: 'StartLecture', payload: { courseId: ac.id, title: 'BlockedA' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(aCalls).toBe(1);
    expect(await adapter.polishLecture(al.id)).toBe(false);
    expect(
      aEvents.some(
        (e) => e.type === 'ExportResult' && e.payload.message === 'Notes are already clean.',
      ),
    ).toBe(false);
    aReleaseSleep.resolve();
    expect(await aRebuild).toBe(true);
    adapter.dispose();
  });

  it('DA-8/RT-7c & RT-7d: synchronous re-entrant settings update during bookmarkAndDropChunk does not spawn duplicate drain loop, and stale onIdleSilence is ignored', async () => {
    let activeCalls = 0;
    let maxActiveCalls = 0;
    let callIdx = 0;
    const secondStarted = makeDeferred<void>();
    const releaseSecond = makeDeferred<void>();
    const consolidateDrafts = vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 }));
    let emitChunk!: (wav: Uint8Array, s: number, e: number) => void;
    let emitIdle!: (ms: number) => void;

    const store = makeHostStore();
    const link = new BrowserLiveHostLink({
      store,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          callIdx += 1;
          activeCalls += 1;
          maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
          try {
            if (callIdx === 1) {
              throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
            }
            if (callIdx === 2) {
              secondStarted.resolve();
              await releaseSecond.promise;
            }
            return makeDraftResponse('Recovered bullet', [`Bullet ${callIdx}`]);
          } finally {
            activeCalls -= 1;
          }
        }),
        consolidateDrafts,
      },
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        emitIdle = (ms) => cb.onIdleSilence(ms);
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });

    let triggeredReentrantUpdate = false;
    link.subscribe((frame) => {
      if (
        !triggeredReentrantUpdate &&
        frame.frame === 'state_patch' &&
        frame.kind === 'delta' &&
        frame.domain === 'notebook' &&
        Array.isArray(frame.patch.mutations) &&
        frame.patch.mutations.length === 1 &&
        callIdx === 1 &&
        store.getBlocks(store.getActiveLectureId()!).filter((b) => b.type === 'audio_bookmark')
          .length === 2
      ) {
        triggeredReentrantUpdate = true;
        // Synchronous re-entrant vault.updateEndpoint during bookmarkAndDropChunk before activeDrain would be assigned
        link.send({
          frame: 'intent_req',
          intentId: 'reentrant_update',
          domain: 'vault',
          op: 'vault.updateEndpoint',
          payload: {
            config: {
              baseUrl: BASE_SETTINGS.baseUrl,
              liveModel: 'gemini-2.5-pro',
              consolidatorModel: BASE_SETTINGS.consolidatorModel,
              cfAccessClientId: '',
            },
            writeOnlySecrets: { apiKey: 'AIza-new-reentrant' },
          },
        });
      }
    });

    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Reent', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'DrainLock',
    });
    const lecId = runtime.read().document.activeLectureId!;

    // Trip auth breaker with chunk 1
    emitChunk(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() =>
      expect(store.getBlocks(lecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );

    // Queue chunk 2 (hits open breaker -> bookmark #2 -> triggers synchronous vault.updateEndpoint) + chunk 3
    emitChunk(makeValidWav(500), 4_000, 8_000);
    emitChunk(makeValidWav(500), 8_000, 12_000);
    await secondStarted.promise;
    releaseSecond.resolve();
    await vi.waitFor(() => expect(runtime.read().capture.pendingChunks).toBe(0));
    expect(triggeredReentrantUpdate).toBe(true);
    expect(maxActiveCalls).toBe(1);

    // RT-7d: stop capture, seed 4 drafts, and fire stale onIdleSilence from old session -> MUST be ignored!
    await runtime.submit('vault.updatePreferences', { finalReviewDepth: 'off' });
    await runtime.submit('capture.stop', { lectureId: lecId });
    await Promise.resolve();
    consolidateDrafts.mockClear();
    store.setBlocks(lecId, [
      makeBlock(lecId, 's1', 'a0', 'draft', 'Draft 1'),
      makeBlock(lecId, 's2', 'a1', 'draft', 'Draft 2'),
      makeBlock(lecId, 's3', 'a2', 'draft', 'Draft 3'),
      makeBlock(lecId, 's4', 'a3', 'draft', 'Draft 4'),
    ]);
    emitIdle(6_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(consolidateDrafts).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('RT-8: stale in-flight 401 after vault.updateEndpoint/SaveSettings resets retries and retries under new key with zero bookmarks or bogus toasts (HostLink & Adapter)', async () => {
    // HostLink
    const firstStarted = makeDeferred<void>();
    const releaseFirst = makeDeferred<void>();
    const seenKeys: string[] = [];
    let emitHost!: (wav: Uint8Array, s: number, e: number) => void;
    const link = new BrowserLiveHostLink({
      store: makeHostStore(),
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async (settings: AppSettings) => {
          seenKeys.push(settings.apiKey);
          if (settings.apiKey === 'AIza-test-key') {
            firstStarted.resolve();
            await releaseFirst.promise;
            throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
          }
          return makeDraftResponse('New key succeeded', ['Saved with new key']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitHost = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'RT8', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'Stale401',
    });

    emitHost(makeValidWav(500), 0, 4_000);
    await firstStarted.promise;

    await runtime.submit('vault.updateEndpoint', {
      config: {
        baseUrl: BASE_SETTINGS.baseUrl,
        liveModel: BASE_SETTINGS.liveModel,
        consolidatorModel: BASE_SETTINGS.consolidatorModel,
        cfAccessClientId: '',
      },
      writeOnlySecrets: { apiKey: 'AIza-fresh-key' },
    });

    releaseFirst.resolve();
    await vi.waitFor(() =>
      expect(
        runtime.read().document.blocks.some((b) => b.contentMd.includes('Saved with new key')),
      ).toBe(true),
    );
    expect(seenKeys).toEqual(['AIza-test-key', 'AIza-fresh-key']);
    expect(runtime.read().document.blocks.filter((b) => b.type === 'audio_bookmark')).toHaveLength(0);
    expect(
      frames.filter((f) => f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_')),
    ).toHaveLength(0);
    runtime.dispose();

    // Adapter parity
    const aFirstStarted = makeDeferred<void>();
    const aReleaseFirst = makeDeferred<void>();
    const aSeenKeys: string[] = [];
    const aStore = makeAdapterStore();
    let emitAdapter!: (wav: Uint8Array, s: number, e: number) => void;
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async (settings: AppSettings) => {
          aSeenKeys.push(settings.apiKey);
          if (settings.apiKey === 'AIza-test-key') {
            aFirstStarted.resolve();
            await aReleaseFirst.promise;
            throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
          }
          return makeDraftResponse('Adapter new key', ['Adapter saved with new key']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      audioSessionFactory: (cb) => {
        emitAdapter = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    const ac = aStore.saveCourse({ title: 'RT8A', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: ac.id, title: 'Stale401A' } });
    await vi.waitFor(() => expect(emitAdapter).toBeDefined());
    const aLecId = aStore.getActiveLectureId()!;

    emitAdapter(makeValidWav(500), 0, 4_000);
    await aFirstStarted.promise;
    adapter.send({
      type: 'SaveSettings',
      payload: { settings: { ...BASE_SETTINGS, apiKey: 'AIza-adapter-fresh' } },
    });
    aReleaseFirst.resolve();
    await vi.waitFor(() =>
      expect(
        aStore.getBlocks(aLecId).some((b) => b.contentMd.includes('Adapter saved with new key')),
      ).toBe(true),
    );
    expect(aSeenKeys).toEqual(['AIza-test-key', 'AIza-adapter-fresh']);
    expect(aStore.getBlocks(aLecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'ExportResult' && !e.payload.ok)).toHaveLength(0);
    adapter.dispose();
  });

  it('RT-8: rebuildFromSpeechChunks reads updated settings across retry sleep via optional getSettings', async () => {
    let activeSettings: AppSettings = { ...BASE_SETTINGS, apiKey: 'AIza-old' };
    const seenKeys: string[] = [];
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async (settings: AppSettings) => {
          seenKeys.push(settings.apiKey);
          if (settings.apiKey === 'AIza-old') {
            throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
              status: 503,
              retryable: true,
            });
          }
          return makeDraftResponse('Updated settings rebuild', ['Rebuilt with new key']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const summary = await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_gs',
      lectureTitle: 'Settings',
      glossaryHint: '',
      settings: activeSettings,
      getSettings: () => activeSettings,
      speechChunks: [{ wavBytes: makeValidWav(500), startMs: 0, endMs: 5_000 }],
      getCurrentBlocks: () => [],
      commitOps: vi.fn(),
      sleep: async () => {
        activeSettings = { ...BASE_SETTINGS, apiKey: 'AIza-updated' };
      },
    });
    expect(seenKeys).toEqual(['AIza-old', 'AIza-updated']);
    expect(summary.processedChunks).toBe(1);
    expect(summary.failedChunks).toBe(0);
  });

  it('DA-6/RT-16: rebuildFromSpeechChunks skips empty_clip with 0 retries, classifies plain 400/limit:0 via classifyPipelineError, and never leaks raw unknown err.message', async () => {
    // 1. empty_clip skipped without retrying or sleeping
    const sleepCalls: number[] = [];
    const onError = vi.fn();
    let idx = 0;
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          idx += 1;
          if (idx === 1) throw new Error('Recorded audio clip was empty.');
          return makeDraftResponse('Second chunk', ['Non-empty bullet']);
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const res = await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_empty',
      lectureTitle: 'Empty',
      glossaryHint: '',
      settings: BASE_SETTINGS,
      speechChunks: [
        { wavBytes: makeValidWav(200), startMs: 0, endMs: 1_000 },
        { wavBytes: makeValidWav(500), startMs: 1_000, endMs: 5_000 },
      ],
      getCurrentBlocks: () => [],
      commitOps: vi.fn(),
      onError,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });
    expect(sleepCalls).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(res).toEqual({
      processedChunks: 1,
      failedChunks: 0,
      abortedEarly: false,
      fatalError: null,
      lastError: null,
    });

    // 2. Raw unknown Error message and rogue config message are NEVER embedded into PcAiError.message
    for (const rawErr of [
      new Error('ECONNRESET internal-proxy.corp?api_key=AIza-SECRET-LEAK'),
      new Error('Enter a valid server address: secret=AIza-SECRET-LEAK'),
      new PcAiError('network', 'Raw stacktrace with AIza-SECRET-LEAK', { retryable: false }),
    ]) {
      const leakOnError = vi.fn();
      const leakEngine = new LiveNoteSynthesisEngine({
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn().mockRejectedValue(rawErr),
          consolidateDrafts: vi.fn(),
        },
      });
      const leakSummary = await leakEngine.rebuildFromSpeechChunks({
        lectureId: 'lec_leak',
        lectureTitle: 'Leak',
        glossaryHint: '',
        settings: BASE_SETTINGS,
        speechChunks: [{ wavBytes: makeValidWav(500), startMs: 0, endMs: 5_000 }],
        getCurrentBlocks: () => [],
        commitOps: vi.fn(),
        onError: leakOnError,
        sleep: async () => {},
      });
      expect(leakSummary.lastError?.message).not.toContain('AIza-SECRET-LEAK');
      expect(leakSummary.lastError?.message).not.toContain('internal-proxy.corp');
      expect(leakOnError).toHaveBeenCalledTimes(1);
    }

    // 3. Plain 400 / limit: 0 classified as non-retryable fatal (0 retries, 0 sleep)
    for (const [msg, expectedKind] of [
      ['HTTP 400 Bad Request: bad wav', 'bad_request'],
      ['Resource exhausted: limit: 0', 'quota_exhausted'],
    ] as const) {
      const complete = vi.fn().mockRejectedValue(new Error(msg));
      const sleepSpy = vi.fn(async () => {});
      const eng = new LiveNoteSynthesisEngine({
        aiClient: { testConnection: vi.fn(), completeAudioChunk: complete, consolidateDrafts: vi.fn() },
      });
      const out = await eng.rebuildFromSpeechChunks({
        lectureId: 'lec_plain_fatal',
        lectureTitle: 'Plain',
        glossaryHint: '',
        settings: BASE_SETTINGS,
        speechChunks: [
          { wavBytes: makeValidWav(500), startMs: 0, endMs: 5_000 },
          { wavBytes: makeValidWav(500), startMs: 5_000, endMs: 10_000 },
        ],
        getCurrentBlocks: () => [],
        commitOps: vi.fn(),
        sleep: sleepSpy,
      });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(sleepSpy).not.toHaveBeenCalled();
      expect(out.abortedEarly).toBe(true);
      expect(out.fatalError?.kind).toBe(expectedKind);
    }
  });

  it('RT-5: rebuildFromSpeechChunks aborts early after 3 consecutive transient failures and rebuildLectureFromAudio returns ok=false on partial failure while preserving rebuilt blocks', async () => {
    // 1. Engine aborts after 3 consecutive transient failures out of 5 chunks
    const complete = vi.fn().mockRejectedValue(
      new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
        retryable: true,
      }),
    );
    const consolidate = vi.fn();
    const engine = new LiveNoteSynthesisEngine({
      aiClient: { testConnection: vi.fn(), completeAudioChunk: complete, consolidateDrafts: consolidate },
    });
    const summary = await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_3fail',
      lectureTitle: 'ThreeFail',
      glossaryHint: '',
      settings: BASE_SETTINGS,
      speechChunks: Array.from({ length: 5 }, (_, i) => ({
        wavBytes: makeValidWav(500),
        startMs: i * 5_000,
        endMs: (i + 1) * 5_000,
      })),
      getCurrentBlocks: () => [],
      commitOps: vi.fn(),
      sleep: async () => {},
    });
    expect(complete).toHaveBeenCalledTimes(9); // 3 chunks x 3 attempts (chunks 4 & 5 skipped!)
    expect(consolidate).not.toHaveBeenCalled();
    expect(summary.processedChunks).toBe(0);
    expect(summary.failedChunks).toBe(3);
    expect(summary.abortedEarly).toBe(true);
    expect(summary.fatalError).toBeNull();
    expect(Object.keys(summary).sort()).toEqual([
      'abortedEarly',
      'failedChunks',
      'fatalError',
      'lastError',
      'processedChunks',
    ]);

    // 2. HostLink & Adapter return ok=false when chunk 0 succeeds and remaining chunks fail transiently, keeping chunk 0 notes
    stubAudioContextForDecode(makeFiveChunkSpeechPcm());
    const hStore = makeHostStore();
    const hc = hStore.saveCourse({ title: 'Partial', colorHex: '#2563EB', glossaryHint: '' });
    const hl = hStore.createLecture(hc.id, 'PartialRebuild');
    hStore.updateLecture(hl.id, { status: 'COMPLETED', audioPath: 'p.wav' });
    hStore.setBlocks(hl.id, [
      makeBlock(hl.id, 'old_draft', 'a0', 'stable', 'Old note'),
      makeBlock(hl.id, 'locked_keep', 'a1', 'user_locked', 'Locked note'),
    ]);
    await seedAudioForLecture(hl.id);

    let hCall = 0;
    const hAi = vi.fn(async () => {
      hCall += 1;
      if (hCall === 1) return makeDraftResponse('First chunk ok', ['Kept chunk 1 note']);
      throw new PcAiError('server_overloaded', 'Server had a temporary problem. Please try again.', {
        status: 503,
        retryable: true,
      });
    });
    const link = new BrowserLiveHostLink({
      store: hStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: hAi,
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const reply = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: hl.id,
    });
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error.userMessage).toBe('Server had a temporary problem. Please try again.');
    }
    expect(hStore.getBlocks(hl.id).some((b) => b.contentMd.includes('Kept chunk 1 note'))).toBe(true);
    expect(hStore.getBlocks(hl.id).some((b) => b.id === 'locked_keep')).toBe(true);
    expect(hStore.getBlocks(hl.id).some((b) => b.id === 'old_draft')).toBe(false);
    // 1 success + 3 consecutive failing chunks * 3 attempts = 10 calls (aborted before 5th chunk)
    expect(hAi).toHaveBeenCalledTimes(10);
    runtime.dispose();

    // Adapter parity
    const aStore = makeAdapterStore();
    const ac = aStore.saveCourse({ title: 'PartialA', colorHex: '#2563EB', glossaryHint: '' });
    const al = aStore.createLecture(ac.id, 'PartialRebuildA');
    aStore.updateLecture(al.id, { status: 'COMPLETED', audioPath: 'pa.wav' });
    aStore.setBlocks(al.id, [
      makeBlock(al.id, 'a_old', 'a0', 'stable', 'Old adapter note'),
      makeBlock(al.id, 'a_lock', 'a1', 'user_locked', 'Locked adapter note'),
    ]);
    await seedAudioForLecture(al.id);
    let aCall = 0;
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          aCall += 1;
          if (aCall === 1) return makeDraftResponse('Adapter first ok', ['Adapter kept chunk 1']);
          throw new PcAiError('timeout', 'Server took too long to respond.', { retryable: true });
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    expect(await adapter.rebuildLectureFromAudio(al.id)).toBe(false);
    expect(aStore.getBlocks(al.id).some((b) => b.contentMd.includes('Adapter kept chunk 1'))).toBe(
      true,
    );
    expect(
      events
        .filter((e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> => e.type === 'ExportResult')
        .at(-1)?.payload.ok,
    ).toBe(false);
    adapter.dispose();
  });

  it('DA-10 & DA-12a: stopRecordingSession skips auto Master Review when circuit breaker is open or only audio_bookmarks exist, while manual polish stays allowed with classified.hostErrorCode', async () => {
    const consolidateHost = vi.fn().mockRejectedValue(
      new PcAiError('not_found', 'Selected note mode was not found on the server.', {
        status: 404,
        retryable: false,
      }),
    );
    let hCalls = 0;
    let emitHost!: (wav: Uint8Array, s: number, e: number) => void;
    const hStore = makeHostStore();
    const link = new BrowserLiveHostLink({
      store: hStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          hCalls += 1;
          if (hCalls === 1) return makeDraftResponse('Valid first chunk', ['Valid draft note']);
          throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
        }),
        consolidateDrafts: consolidateHost,
      },
      audioSessionFactory: (cb) => {
        emitHost = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'DA10', colorHex: '#2563EB', glossaryHint: '' });
    await runtime.submit('capture.start', {
      courseId: runtime.read().document.courses[0]!.id,
      title: 'BreakerStop',
    });
    const lecId = runtime.read().document.activeLectureId!;

    emitHost(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() => expect(hStore.getBlocks(lecId)).toHaveLength(1));
    // Chunk 2 trips auth circuit breaker
    emitHost(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(hStore.getBlocks(lecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );

    // Stopping recording with open breaker MUST NOT fire auto runMasterReviewPass!
    await runtime.submit('capture.stop', { lectureId: lecId });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(consolidateHost).not.toHaveBeenCalled();
    expect(runtime.read().document.refinement.phase).toBe('idle');

    // Manual polishLecture IS still allowed and maps 404 -> NOT_FOUND (DA-12a)
    const manualPolish = await runtime.submit('notebook.runAssistant', {
      action: 'polish',
      lectureId: lecId,
    });
    expect(consolidateHost).toHaveBeenCalledTimes(1);
    expect(manualPolish.ok).toBe(false);
    if (!manualPolish.ok) {
      expect(manualPolish.error.code).toBe('NOT_FOUND');
    }

    // Bookmark-only lecture with closed breaker ALSO skips Master Review
    consolidateHost.mockClear();
    const bmLec = hStore.createLecture(runtime.read().document.courses[0]!.id, 'BookmarksOnly');
    hStore.updateLecture(bmLec.id, { status: 'COMPLETED' });
    hStore.insertAudioBookmark(bmLec.id, 0, 5_000);
    const bmPolish = await runtime.submit('notebook.runAssistant', {
      action: 'polish',
      lectureId: bmLec.id,
    });
    expect(bmPolish.ok).toBe(true);
    expect(consolidateHost).not.toHaveBeenCalled();
    runtime.dispose();

    // Adapter parity: stopRecordingSession skips Master Review when breaker is open
    const consolidateAdapter = vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 }));
    let aCalls = 0;
    let emitAdapter!: (wav: Uint8Array, s: number, e: number) => void;
    const aStore = makeAdapterStore();
    const adapter = new BrowserLiveAdapter({
      store: aStore,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          aCalls += 1;
          if (aCalls === 1) return makeDraftResponse('Adapter valid', ['Adapter draft']);
          throw new PcAiError('auth', 'Invalid access key.', { status: 401, retryable: false });
        }),
        consolidateDrafts: consolidateAdapter,
      },
      audioSessionFactory: (cb) => {
        emitAdapter = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });
    const ac = aStore.saveCourse({ title: 'DA10A', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: ac.id, title: 'BreakerStopA' } });
    await vi.waitFor(() => expect(emitAdapter).toBeDefined());
    const aLecId = aStore.getActiveLectureId()!;
    emitAdapter(makeValidWav(500), 0, 4_000);
    await vi.waitFor(() => expect(aStore.getBlocks(aLecId)).toHaveLength(1));
    emitAdapter(makeValidWav(500), 4_000, 8_000);
    await vi.waitFor(() =>
      expect(aStore.getBlocks(aLecId).filter((b) => b.type === 'audio_bookmark')).toHaveLength(1),
    );
    adapter.send({ type: 'StopLecture', payload: { lectureId: aLecId } });
    await vi.waitFor(() => expect(aStore.getLectures().find((l) => l.id === aLecId)?.status).toBe('COMPLETED'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(consolidateAdapter).not.toHaveBeenCalled();
    adapter.dispose();
  });
});
