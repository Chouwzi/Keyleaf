import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAiProxyRequest } from '../../../vite.config';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { buildConsolidationSystemPrompt, buildLiveSystemPrompt } from './pcAiPipeline';
import { buildStudioVoiceGraph, normalizeSpeechSamples } from './pcAudioDsp';
import { createRealBrowserAudioSession, VadChunkSegmenter } from './pcAudioEngine';
import { PcNotebookStore } from './pcStorage';

type FakeTrack = { kind: string; readyState: string; stop: ReturnType<typeof vi.fn> };
const makeFakeTrack = (kind: 'audio' | 'video'): FakeTrack => ({
  kind,
  readyState: 'live',
  stop: vi.fn(),
});
const makeFakeStream = (audioTracks: FakeTrack[]) =>
  ({
    getAudioTracks: () => audioTracks,
    getVideoTracks: () => [],
    getTracks: () => [...audioTracks],
  }) as unknown as MediaStream;

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, v); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Bilingual Vietnamese + English Realtime STT Regression Suite', () => {
  it('does not launch monolingual vi-VN browser SpeechRecognition by default in BrowserLiveAdapter live sessions', async () => {
    const speechStartSpy = vi.fn();
    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      lang = '';
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      stop = vi.fn();
      start(...args: unknown[]) {
        speechStartSpy(args);
      }
    }

    const makeDummyNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: { value: 1 },
      frequency: { value: 0 },
      Q: { value: 1 },
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 1 },
      attack: { value: 0 },
      release: { value: 0 },
      type: 'highpass',
      fftSize: 128,
      smoothingTimeConstant: 0.74,
      onaudioprocess: null,
    });

    class FakeAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = makeDummyNode();
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => makeDummyNode());
      createBiquadFilter = vi.fn(() => makeDummyNode());
      createDynamicsCompressor = vi.fn(() => makeDummyNode());
      createGain = vi.fn(() => makeDummyNode());
      createAnalyser = vi.fn(() => makeDummyNode());
      createScriptProcessor = vi.fn(() => makeDummyNode());
      createMediaStreamDestination = vi.fn(() => ({
        ...makeDummyNode(),
        stream: makeFakeStream([makeFakeTrack('audio')]),
      }));
    }

    vi.stubGlobal('webkitSpeechRecognition', FakeSpeechRecognition);
    vi.stubGlobal('window', {
      AudioContext: FakeAudioContext,
      webkitSpeechRecognition: FakeSpeechRecognition,
      location: { search: '?live=1', protocol: 'http:' },
    });
    vi.stubGlobal('navigator', {
      webdriver: false,
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue(makeFakeStream([makeFakeTrack('audio')])),
      },
    });

    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    const course = store.saveCourse({ title: 'AI & ML', colorHex: '#2563EB', glossaryHint: '' });
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: createRealBrowserAudioSession,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
    });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Session 1' } });
    await new Promise((r) => setTimeout(r, 25));

    // Monolingual vi-VN Web Speech API must NOT auto-start during standard live sessions
    expect(speechStartSpy).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it('keeps buildStudioVoiceGraph linear without aggressive DynamicsCompressor or nasal peaking boost', () => {
    const createdBiquads: Array<{ type: string; frequency: { value: number }; gain: { value: number } }> = [];
    let compressorCreated = false;
    const makeNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: { value: 1 },
      frequency: { value: 0 },
      Q: { value: 1 },
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 1 },
      attack: { value: 0 },
      release: { value: 0 },
      type: 'highpass',
    });

    const fakeCtx = {
      createBiquadFilter: vi.fn(() => {
        const node = makeNode();
        createdBiquads.push(node);
        return node;
      }),
      createDynamicsCompressor: vi.fn(() => {
        compressorCreated = true;
        return makeNode();
      }),
      createGain: vi.fn(() => makeNode()),
      createMediaStreamDestination: vi.fn(() => ({
        ...makeNode(),
        stream: makeFakeStream([makeFakeTrack('audio')]),
      })),
    } as unknown as AudioContext;

    const src = makeNode() as unknown as AudioNode;
    const graph = buildStudioVoiceGraph(fakeCtx, src);
    expect(compressorCreated).toBe(false);
    expect(createdBiquads.some((b) => b.type === 'peaking')).toBe(false);
    expect(createdBiquads.some((b) => b.type === 'highpass' && b.frequency.value <= 95)).toBe(true);
    expect(createdBiquads.some((b) => b.type === 'lowpass' && b.frequency.value <= 7400)).toBe(true);
    graph.disconnectAll();
  });

  it('preserves post-vowel unvoiced English consonant clusters in clean close-mic speech without self-subtracting them as noise or reverb', () => {
    const sr = 16_000;
    const len = sr * 3; // 3.0s continuous speech chunk (e.g. compressed/steady speech where p20 >= 0.48*p90 and minFlat > 0.35)
    const clip = new Float32Array(len);
    let seed = 424242 >>> 0;
    const rand = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    let prevWn = 0;
    for (let i = 0; i < len; i += 1) {
      const wn = rand();
      const hfNoise = wn - prevWn; // True broadband high-frequency fricative (/f/, /s/, /ʃ/, /t/)
      prevWn = wn;
      const sylPos = i % 4800;
      let s = wn * 0.0005;
      if (sylPos < 3400) {
        s +=
          0.085 * Math.sin((2 * Math.PI * 170 * i) / sr) +
          0.050 * Math.sin((2 * Math.PI * 510 * i) / sr) +
          0.028 * Math.sin((2 * Math.PI * 1530 * i) / sr);
      } else {
        // Real broadband unvoiced fricative (~29% of frames -> p20 lands here and self-subtracts!)
        s += hfNoise * 0.014;
      }
      clip[i] = s;
    }

    const rmsSlice = (a: Float32Array, start: number, end: number) => {
      let sq = 0;
      for (let i = start; i < end; i += 1) sq += a[i]! * a[i]!;
      return Math.sqrt(sq / (end - start));
    };

    const inRatio = rmsSlice(clip, 4800 + 3550, 4800 + 4650) / rmsSlice(clip, 4800 + 300, 4800 + 3100);
    const out = normalizeSpeechSamples(clip);
    const outRatio = rmsSlice(out, 4800 + 3550, 4800 + 4650) / rmsSlice(out, 4800 + 300, 4800 + 3100);

    // Continuous speech consonant cluster must NOT be self-subtracted as noise (>75% relative ratio preserved)
    expect(outRatio).toBeGreaterThanOrEqual(inRatio * 0.75);
  });

  it('retains short code-switched English words ("stress", "code") with <220ms vowel core + sibilants and flushes on pause', () => {
    const sr = 16_000;
    const chunks: Array<{ startMs: number; endMs: number; samples: Float32Array }> = [];
    const vad = new VadChunkSegmenter({ sampleRate: sr, onChunk: (c) => chunks.push(c) });

    let seed = 98765 >>> 0;
    const rand = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    const pushFrames = (count: number, gen: (sampleIdx: number) => number, baseIdx: number) => {
      for (let f = 0; f < count; f += 1) {
        const frame = new Float32Array(512);
        for (let i = 0; i < 512; i += 1) frame[i] = gen(baseIdx + f * 512 + i);
        vad.pushFrame(frame);
      }
      return baseIdx + count * 512;
    };

    let idx = 0;
    // 1. 320ms quiet room pre-roll
    idx = pushFrames(10, () => rand() * 0.0004, idx);
    // 2. 96ms (/str/ onset, 4.2-5.6kHz sibilant)
    idx = pushFrames(
      3,
      (k) =>
        rand() * 0.0004 +
        (0.016 * Math.sin((2 * Math.PI * 4350 * k) / sr) +
          0.014 * Math.sin((2 * Math.PI * 5400 * k) / sr)) *
          (0.8 + 0.2 * rand()),
      idx,
    );
    // 3. 160ms (/ɛ/ short vowel in "stress" or /oʊ/ in fast "code" — 5 frames = 160ms < 220ms!)
    idx = pushFrames(
      5,
      (k) =>
        rand() * 0.0004 +
        0.042 * Math.sin((2 * Math.PI * 185 * k) / sr) +
        0.026 * Math.sin((2 * Math.PI * 555 * k) / sr) +
        0.015 * Math.sin((2 * Math.PI * 1665 * k) / sr),
      idx,
    );
    // 4. 96ms (/s/ coda sibilant)
    idx = pushFrames(
      3,
      (k) =>
        rand() * 0.0004 +
        (0.015 * Math.sin((2 * Math.PI * 4600 * k) / sr) +
          0.012 * Math.sin((2 * Math.PI * 5700 * k) / sr)) *
          (0.8 + 0.2 * rand()),
      idx,
    );
    // 5. 960ms natural pause — MUST flush automatically without waiting for StopLecture!
    pushFrames(30, () => rand() * 0.0004, idx);

    expect(chunks).toHaveLength(1);
  });

  it('explicitly forbids phonetic Vietnamization of English technical terms and guards 640ms mid-word overlap tails in prompts', () => {
    const livePrompt = buildLiveSystemPrompt('');
    const consolPrompt = buildConsolidationSystemPrompt('');

    expect(livePrompt).toMatch(/machine learning/i);
    expect(livePrompt).toMatch(/never.*transliterate|never.*phonetic/i);
    expect(consolPrompt).toMatch(/machine learning|english/i);
    expect(consolPrompt).toMatch(/transliterat|phonetic/i);
  });

  it('bypasses spectral subtraction cleanly when enableDenoise is false while still normalizing speech level', () => {
    const sr = 16_000;
    const clip = new Float32Array(sr);
    let seed = 777 >>> 0;
    const rand = () => { seed = (1664525 * seed + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };
    for (let i = 0; i < sr; i += 1) {
      let s = rand() * 0.014;
      if (i >= 4800 && i < 11_200) s += 0.05 * Math.sin((2 * Math.PI * 240 * i) / sr);
      clip[i] = s;
    }
    const rms = (a: Float32Array, s: number, e: number) => {
      let sq = 0;
      for (let i = s; i < e; i += 1) sq += a[i]! * a[i]!;
      return Math.sqrt(sq / (e - s));
    };
    const inSnr = rms(clip, 5600, 10_400) / rms(clip, 800, 3800);
    const bypassed = (normalizeSpeechSamples as (s: Float32Array, o?: { enableDenoise?: boolean }) => Float32Array)(
      clip,
      { enableDenoise: false },
    );
    const outSnr = rms(bypassed, 5600, 10_400) / rms(bypassed, 800, 3800);
    // Without spectral subtraction, active/pause ratio stays linear (~1.0x input SNR) instead of >2.4x gated
    expect(outSnr).toBeLessThan(inSnr * 1.15);
  });

  it('does not prematurely abort /__ai_proxy upstream SSE/JSON requests when real Node http.IncomingMessage emits post-end close', async () => {
    const fakeUpstreamFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      // Wait 40ms (long enough for Node IncomingMessage to emit its normal post-'end' 'close' event!)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 40);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });

      const sseBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"{\\"verbatim_heard\\":\\"machine learning code\\",\\"no_lecture_content\\":false,\\"ops\\":[]}"}}]}\n\ndata: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const server = http.createServer((req, res) => {
      handleAiProxyRequest(req, res, () => {
        res.statusCode = 404;
        res.end();
      }, fakeUpstreamFetch);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}/__ai_proxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetUrl: 'http://127.0.0.1:8045/v1/chat/completions',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify({ model: 'gemini-4-hydrogen-low', stream: true, messages: [] }),
        }),
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).toContain('machine learning code');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
