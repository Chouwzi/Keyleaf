// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../types';
import {
  buildTranscriptSystemPrompt,
  buildTranscriptUserContext,
  coalesceTextChunk,
  createTranscriptFeed,
  hasSpeechRecognition,
  noteParsed,
  pickTranscriptSource,
  speechSupportsTrack,
  STT_MODEL,
  TRANSCRIPT_STRIDE_CHARS,
  TRANSCRIPT_WINDOW_CHARS,
  TranscriptBatcher,
  transcribeWav,
} from './pcTranscriptMode';

const SETTINGS: AppSettings = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test-key',
  liveModel: 'deepseek-chat',
  consolidatorModel: 'deepseek-chat',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

type SpeechGlobal = {
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
  __enableSpeechPreviewInWebdriver?: boolean;
};

const g = globalThis as unknown as SpeechGlobal;

function installSpeechRecognition(ctor: unknown): void {
  g.SpeechRecognition = ctor;
  g.webkitSpeechRecognition = ctor;
}

function removeSpeechRecognition(): void {
  delete g.SpeechRecognition;
  delete g.webkitSpeechRecognition;
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, 'webdriver', { value, configurable: true });
}

afterEach(() => {
  removeSpeechRecognition();
  delete g.__enableSpeechPreviewInWebdriver;
  setWebdriver(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pcTranscriptMode — source selection', () => {
  it('detects Web Speech support and refuses it under WebDriver unless explicitly enabled', () => {
    removeSpeechRecognition();
    setWebdriver(false);
    expect(hasSpeechRecognition()).toBe(false);

    installSpeechRecognition(function FakeRecognition() {});
    expect(hasSpeechRecognition()).toBe(true);

    setWebdriver(true);
    expect(hasSpeechRecognition()).toBe(false);

    g.__enableSpeechPreviewInWebdriver = true;
    expect(hasSpeechRecognition()).toBe(true);
  });

  it('reports track support only for Chrome builds exposing processLocally', () => {
    removeSpeechRecognition();
    expect(speechSupportsTrack()).toBe(false);

    installSpeechRecognition(function LegacyRecognition() {});
    expect(speechSupportsTrack()).toBe(false);

    class TrackRecognition {}
    Object.defineProperty(TrackRecognition.prototype, 'processLocally', { value: () => true });
    installSpeechRecognition(TrackRecognition);
    expect(speechSupportsTrack()).toBe(true);
  });

  it('keeps audio upload for audio-capable models and picks a transcript source otherwise', () => {
    installSpeechRecognition(function FakeRecognition() {});

    expect(pickTranscriptSource({ ...SETTINGS, liveModel: 'gemini-4-hydrogen-low' }, 'mic')).toBeNull();
    expect(pickTranscriptSource({ ...SETTINGS, liveModel: 'voxtral-mini' }, 'meeting')).toBeNull();
    expect(pickTranscriptSource(SETTINGS, 'mic')).toBe('webspeech');
    // Meeting mode on a browser that cannot feed a tab track falls back to the STT endpoint.
    expect(pickTranscriptSource(SETTINGS, 'meeting')).toBe('api');
  });

  it('falls back to the STT endpoint when the browser has no speech recognition', () => {
    removeSpeechRecognition();
    expect(pickTranscriptSource(SETTINGS, 'mic')).toBe('api');
  });
});

describe('pcTranscriptMode — prompts and sliding window', () => {
  it('builds a summarization prompt with the strict JSON contract and course vocabulary', () => {
    const prompt = buildTranscriptSystemPrompt('  Cấu trúc dữ liệu, Big-O  ');
    expect(prompt).toContain('COURSE VOCABULARY');
    expect(prompt).toContain('Cấu trúc dữ liệu, Big-O');
    expect(prompt).toContain('"verbatim_heard"');
    expect(prompt).toContain('no_lecture_content');
    expect(prompt).toContain('UNNOTED_CHARS_ESTIMATE');
    expect(buildTranscriptSystemPrompt('')).not.toContain('COURSE VOCABULARY');
  });

  it('sends the session history, the overlap window and the new transcript separately', () => {
    const first = buildTranscriptUserContext('CTX', 'xin chào lớp', 'lec-window');
    expect(first).toContain('UNNOTED_CHARS_ESTIMATE: 12');
    expect(first).toContain('NEW_TRANSCRIPT (write notes ONLY for this part):\nxin chào lớp');
    expect(first).not.toContain('OVERLAP_ALREADY_HEARD');

    const second = buildTranscriptUserContext('CTX', 'hôm nay học sắp xếp', 'lec-window');
    expect(second).toContain('OVERLAP_ALREADY_HEARD');
    expect(second).toContain('xin chào lớp');
    expect(second).toContain('UNNOTED_CHARS_ESTIMATE: 31');

    // Re-sending the same transcript must not inflate the unnoted counter or duplicate history.
    const third = buildTranscriptUserContext('CTX', 'hôm nay học sắp xếp', 'lec-window');
    expect(third).toContain('UNNOTED_CHARS_ESTIMATE: 31');
  });

  it('caps the overlap at window minus stride and resets the counter once notes were written', () => {
    const lectureId = 'lec-overlap';
    const long = 'a'.repeat(TRANSCRIPT_WINDOW_CHARS + 40);
    buildTranscriptUserContext('CTX', long, lectureId);
    const next = buildTranscriptUserContext('CTX', 'b'.repeat(10), lectureId);
    const overlap = next.split('OVERLAP_ALREADY_HEARD')[1]!.split('\n')[1]!;
    expect(overlap.length).toBe(TRANSCRIPT_WINDOW_CHARS - TRANSCRIPT_STRIDE_CHARS);

    noteParsed(lectureId, { ops: [{ kind: 'append' }], noLectureContent: false, verbatimHeard: 'x' }, 12);
    const afterNotes = buildTranscriptUserContext('CTX', 'c'.repeat(5), lectureId);
    expect(afterNotes).toContain('UNNOTED_CHARS_ESTIMATE: 5');
  });
});

describe('pcTranscriptMode — batching and queue coalescing', () => {
  it('flushes immediately when the character budget is reached', () => {
    const onFlush = vi.fn();
    const batcher = new TranscriptBatcher(onFlush, 10, 6000);
    batcher.push('một hai', 1000);
    expect(onFlush).not.toHaveBeenCalled();
    batcher.push('ba bốn', 1200);
    expect(onFlush).toHaveBeenCalledTimes(1);
    const [text, startMs, endMs] = onFlush.mock.calls[0]!;
    expect(text).toBe('một hai ba bốn');
    expect(startMs).toBe(0);
    expect(endMs).toBe(1200);
  });

  it('flushes on the max-wait timer and drops pending text on dispose', () => {
    vi.useFakeTimers();
    const onFlush = vi.fn();
    const batcher = new TranscriptBatcher(onFlush, 500, 6000);
    batcher.push('chờ một chút', 2000);
    vi.advanceTimersByTime(6000);
    expect(onFlush).toHaveBeenCalledWith('chờ một chút', 500, 8000);

    batcher.push('bỏ đi', 9000);
    batcher.dispose();
    vi.advanceTimersByTime(10_000);
    expect(onFlush).toHaveBeenCalledTimes(1);
  });

  it('merges new text into the waiting tail chunk instead of queueing another request', () => {
    const queue = [{ lectureId: 'L1', text: 'đoạn đầu', endMs: 100 }];
    expect(coalesceTextChunk(queue, 'L1', 'đoạn sau', 200, 0)).toBe(true);
    expect(queue[0]!.text).toBe('đoạn đầu đoạn sau');
    expect(queue[0]!.endMs).toBe(200);

    // The only chunk is already in flight: a new chunk must be queued instead.
    expect(coalesceTextChunk(queue, 'L1', 'nữa', 300, 1)).toBe(false);
    // Audio chunks (no text) and other lectures are never coalesced.
    expect(coalesceTextChunk([{ lectureId: 'L1', endMs: 1 }], 'L1', 'x', 2, 0)).toBe(false);
    expect(coalesceTextChunk(queue, 'L2', 'x', 2, 0)).toBe(false);
  });
});

describe('pcTranscriptMode — speech-to-text endpoint', () => {
  it('posts the WAV through the dev proxy and returns the trimmed transcript', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ text: '  nội dung bài giảng  ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const text = await transcribeWav(SETTINGS, new Uint8Array([1, 2, 3, 4]));
    expect(text).toBe('nội dung bài giảng');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/__ai_proxy');
    const body = JSON.parse(String(init.body)) as { targetUrl: string; headers: Record<string, string> };
    expect(body.targetUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(body.headers.Authorization).toBe('Bearer sk-test-key');
    expect(STT_MODEL).toBe('whisper-1');
  });

  it('normalizes the base URL and omits the auth header when no key is configured', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ text: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await transcribeWav(
      { ...SETTINGS, baseUrl: 'https://api.example.com/v1/chat/completions/', apiKey: '   ' },
      new Uint8Array([0]),
    );
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      targetUrl: string;
      headers: Record<string, string>;
    };
    expect(body.targetUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(body.headers.Authorization).toBeUndefined();
  });

  it('throws on a failed transcription and falls back to a direct call when the proxy is absent', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/__ai_proxy') return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ text: 'trực tiếp' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(transcribeWav(SETTINGS, new Uint8Array([1]))).resolves.toBe('trực tiếp');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    await expect(transcribeWav(SETTINGS, new Uint8Array([1]))).rejects.toThrow('stt 500');
  });
});

describe('pcTranscriptMode — transcript feed', () => {
  it('slices growing Web Speech text every stride and flushes the remainder', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      isActive: () => true,
      getElapsedMs: () => 5000,
      onText,
      onError: vi.fn(),
    });

    const growing = `${'từ '.repeat(TRANSCRIPT_STRIDE_CHARS)}cuối`;
    feed.onSpeechText!(growing, 0, false);
    expect(onText).toHaveBeenCalled();
    const firstSlice = onText.mock.calls[0]![0] as string;
    expect(firstSlice.length).toBeGreaterThanOrEqual(TRANSCRIPT_STRIDE_CHARS);

    feed.flush(6000);
    const flushed = onText.mock.calls.map((c) => c[0] as string).join(' ');
    expect(flushed).toContain('cuối');
  });

  it('ignores speech while inactive and reports STT failures only once', async () => {
    const onText = vi.fn();
    const onError = vi.fn();
    const inactive = createTranscriptFeed('webspeech', SETTINGS, {
      isActive: () => false,
      getElapsedMs: () => 0,
      onText,
      onError,
    });
    inactive.onSpeechText!('bỏ qua', 0, true);
    inactive.flush(10);
    expect(onText).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const apiFeed = createTranscriptFeed('api', SETTINGS, {
      isActive: () => true,
      getElapsedMs: () => 0,
      onText,
      onError,
    });
    apiFeed.onChunk({ wavBytes: new Uint8Array([1]), startMs: 0, endMs: 100 });
    apiFeed.onChunk({ wavBytes: new Uint8Array([2]), startMs: 100, endMs: 200 });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]![0]).toContain('speech-to-text');
  });
});

describe('pcTranscriptMode — parsed reply bookkeeping', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the unnoted counter when a reply carried no notes and the backlog is small', () => {
    const lectureId = 'lec-bookkeeping';
    buildTranscriptUserContext('CTX', 'a'.repeat(40), lectureId);
    noteParsed(lectureId, { ops: [], noLectureContent: true, verbatimHeard: 'a' }, 5);
    const next = buildTranscriptUserContext('CTX', 'b'.repeat(10), lectureId);
    expect(next).toContain('UNNOTED_CHARS_ESTIMATE: 50');
  });
});
