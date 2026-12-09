// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../types';
import {
  coalesceTextChunk,
  createTranscriptFeed,
  DEFAULT_TRANSCRIPT_LANGUAGE,
  hasSpeechRecognition,
  normalizeTranscriptLanguage,
  pickTranscriptSource,
  speechSupportsTrack,
  STT_MODEL,
  SILENT_CLIPS_BEFORE_FALLBACK,
  TRANSCRIPT_LANGUAGES,
  TRANSCRIPT_STRIDE_CHARS,
  TranscriptBatcher,
  transcribeWav,
} from './pcTranscriptMode';

const SETTINGS: AppSettings = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test-key',
  liveModel: 'deepseek-chat',
  consolidatorModel: 'deepseek-chat',
  cfAccessClientId: 'cf-id',
  cfAccessClientSecret: 'cf-secret',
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

function setWebdriver(value: boolean | undefined): void {
  Object.defineProperty(navigator, 'webdriver', { value, configurable: true });
}

/** Decodes the base64 multipart body the proxy envelope carries. */
async function readProxiedMultipart(envelope: string): Promise<string> {
  const parsed = JSON.parse(envelope) as { bodyBase64: string };
  const binary = atob(parsed.bodyBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

afterEach(() => {
  removeSpeechRecognition();
  delete g.__enableSpeechPreviewInWebdriver;
  setWebdriver(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pcTranscriptMode — where the transcript comes from', () => {
  it('detects browser recognition and refuses it under WebDriver unless explicitly enabled', () => {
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

  it('reports shared-tab track support only for browsers exposing processLocally', () => {
    removeSpeechRecognition();
    expect(speechSupportsTrack()).toBe(false);

    installSpeechRecognition(function LegacyRecognition() {});
    expect(speechSupportsTrack()).toBe(false);

    class TrackRecognition {}
    Object.defineProperty(TrackRecognition.prototype, 'processLocally', { value: () => true });
    installSpeechRecognition(TrackRecognition);
    expect(speechSupportsTrack()).toBe(true);
  });

  it('keeps sending audio to models that can hear, and picks a transcript source otherwise', () => {
    installSpeechRecognition(function FakeRecognition() {});

    expect(pickTranscriptSource({ ...SETTINGS, liveModel: 'gemini-4-hydrogen-low' }, 'mic')).toBeNull();
    expect(pickTranscriptSource({ ...SETTINGS, liveModel: 'voxtral-mini' }, 'meeting')).toBeNull();
    expect(pickTranscriptSource(SETTINGS, 'mic')).toBe('webspeech');
    // A shared tab on a browser that cannot feed a track goes through the server instead.
    expect(pickTranscriptSource(SETTINGS, 'meeting')).toBe('api');
  });

  it('falls back to the server speech endpoint when the browser cannot listen', () => {
    removeSpeechRecognition();
    expect(pickTranscriptSource(SETTINGS, 'mic')).toBe('api');
  });

  it('never selects a source in an automated browser, where recognition cannot run', () => {
    installSpeechRecognition(function FakeRecognition() {});
    setWebdriver(true);
    expect(pickTranscriptSource(SETTINGS, 'mic')).toBeNull();
  });
});

describe('pcTranscriptMode — spoken language', () => {
  it('offers BCP-47 tags and defaults to Vietnamese', () => {
    expect(DEFAULT_TRANSCRIPT_LANGUAGE).toBe('vi-VN');
    expect(TRANSCRIPT_LANGUAGES.map((l) => l.value)).toContain('vi-VN');
    expect(TRANSCRIPT_LANGUAGES.every((l) => /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(l.value))).toBe(true);
  });

  it('keeps a valid tag and replaces anything else with the default', () => {
    expect(normalizeTranscriptLanguage('en-US')).toBe('en-US');
    expect(normalizeTranscriptLanguage('  ja-JP  ')).toBe('ja-JP');
    expect(normalizeTranscriptLanguage('vi')).toBe('vi');
    expect(normalizeTranscriptLanguage('not a tag')).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
    expect(normalizeTranscriptLanguage('<script>')).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
    expect(normalizeTranscriptLanguage(null)).toBe(DEFAULT_TRANSCRIPT_LANGUAGE);
  });
});

describe('pcTranscriptMode — batching speech', () => {
  it('flushes as soon as the character budget is reached', () => {
    const onFlush = vi.fn();
    const batcher = new TranscriptBatcher(onFlush, { maxChars: 10, maxWaitMs: 6000 });
    batcher.push('một hai', 1000);
    expect(onFlush).not.toHaveBeenCalled();
    batcher.push('ba bốn', 1200);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]![0]).toEqual({ text: 'một hai ba bốn', startMs: 0, endMs: 1200 });
  });

  it('flushes on its own timer and drops unsent text on dispose', () => {
    vi.useFakeTimers();
    const onFlush = vi.fn();
    const batcher = new TranscriptBatcher(onFlush, { maxChars: 500, maxWaitMs: 6000 });
    batcher.push('chờ một chút', 8000);
    vi.advanceTimersByTime(6000);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]![0]).toMatchObject({ text: 'chờ một chút', endMs: 8000 });

    batcher.push('bỏ đi', 9000);
    batcher.dispose();
    vi.advanceTimersByTime(10_000);
    expect(onFlush).toHaveBeenCalledTimes(1);
  });

  it('ignores blank speech', () => {
    const onFlush = vi.fn();
    const batcher = new TranscriptBatcher(onFlush, { maxChars: 10, maxWaitMs: 10 });
    batcher.push('   ', 100);
    batcher.flush(200);
    expect(onFlush).not.toHaveBeenCalled();
    batcher.dispose();
  });

  it('merges new text into the waiting tail instead of adding another request', () => {
    const queue = [{ lectureId: 'L1', text: 'đoạn đầu', endMs: 100 }];
    expect(coalesceTextChunk(queue, 'L1', 'đoạn sau', 200, 0)).toBe(true);
    expect(queue[0]!.text).toBe('đoạn đầu đoạn sau');
    expect(queue[0]!.endMs).toBe(200);

    // The only waiting item is already being sent, so a new one must be queued.
    expect(coalesceTextChunk(queue, 'L1', 'nữa', 300, 1)).toBe(false);
    // Audio-only items and other lectures are never merged.
    expect(coalesceTextChunk([{ lectureId: 'L1', endMs: 1 }], 'L1', 'x', 2, 0)).toBe(false);
    expect(coalesceTextChunk(queue, 'L2', 'x', 2, 0)).toBe(false);
  });
});

describe('pcTranscriptMode — turning a clip into text', () => {
  it('posts the clip through the local proxy with the auth and access headers and the chosen language', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: '  nội dung bài giảng  ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const text = await transcribeWav(SETTINGS, new Uint8Array([1, 2, 3, 4]), 'en-US');

    expect(text).toBe('nội dung bài giảng');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/__ai_proxy');
    const envelope = JSON.parse(String(init.body)) as {
      targetUrl: string;
      headers: Record<string, string>;
    };
    expect(envelope.targetUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(envelope.headers.Authorization).toBe('Bearer sk-test-key');
    expect(envelope.headers['CF-Access-Client-Id']).toBe('cf-id');
    expect(envelope.headers['CF-Access-Client-Secret']).toBe('cf-secret');
    expect(STT_MODEL).toBe('whisper-1');

    const multipart = await readProxiedMultipart(String(init.body));
    expect(multipart).toContain('name="language"');
    // Speech models take ISO-639-1, not the browser's region-tagged form.
    expect(multipart).toContain('\r\n\r\nen\r\n');
    expect(multipart).not.toContain('en-US');
    expect(multipart).toContain('name="model"');
    expect(multipart).toContain(STT_MODEL);
    expect(multipart).toContain('audio/wav');
  });

  it('normalizes the address and omits auth when no key is set', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await transcribeWav(
      {
        ...SETTINGS,
        baseUrl: 'https://api.example.com/v1/chat/completions/',
        apiKey: '   ',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
      },
      new Uint8Array([0]),
    );

    const envelope = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    ) as { targetUrl: string; headers: Record<string, string> };
    expect(envelope.targetUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(envelope.headers.Authorization).toBeUndefined();
    expect(envelope.headers['CF-Access-Client-Id']).toBeUndefined();
  });

  it('accepts a plain-text answer and an empty clip without asking the server', async () => {
    const fetchMock = vi.fn(async () => new Response('  câu trả lời thô  ', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(transcribeWav(SETTINGS, new Uint8Array([9]))).resolves.toBe('câu trả lời thô');
    fetchMock.mockClear();
    await expect(transcribeWav(SETTINGS, new Uint8Array(0))).resolves.toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a broken JSON answer as text and an error status as a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"text": "mở', { status: 200 })));
    await expect(transcribeWav(SETTINGS, new Uint8Array([1]))).resolves.toBe('{"text": "mở');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    await expect(transcribeWav(SETTINGS, new Uint8Array([1]))).rejects.toThrow('stt 500');
  });

  it('falls back to a direct call when the dev proxy is not mounted', async () => {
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
  });

  it('refuses a blank or relative server address instead of posting to this page', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(transcribeWav({ ...SETTINGS, baseUrl: '   ' }, new Uint8Array([1]))).rejects.toThrow(
      'valid server address',
    );
    await expect(transcribeWav({ ...SETTINGS, baseUrl: '/v1' }, new Uint8Array([1]))).rejects.toThrow(
      'valid server address',
    );
    await expect(
      transcribeWav({ ...SETTINGS, baseUrl: 'ftp://api.example.com/v1' }, new Uint8Array([1])),
    ).rejects.toThrow('valid server address');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never uses the local proxy from a public page', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      new Response(JSON.stringify({ text: 'x' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    // A production build served from a real origin has no dev proxy; sending the
    // credentials and the clip to that origin first would leak both.
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://notes.example.com/app'),
    });
    try {
      await transcribeWav(SETTINGS, new Uint8Array([1]));
      expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
        'https://api.example.com/v1/audio/transcriptions',
      ]);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('refuses a clip larger than the upload limit before sending it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(transcribeWav(SETTINGS, new Uint8Array(12 * 1024 * 1024 + 1))).rejects.toThrow(
      'too long to transcribe in one part',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pcTranscriptMode — feeding speech forward', () => {
  it('sends growing browser text in strides, then hands over the remainder', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 5000,
      onText,
      onError: vi.fn(),
    });

    const growing = `${'từ '.repeat(TRANSCRIPT_STRIDE_CHARS)}cuối`;
    feed.onSpeechText!(growing, false);
    expect(onText).toHaveBeenCalled();
    const firstSlice = onText.mock.calls[0]![0] as { text: string };
    expect(firstSlice.text.length).toBeGreaterThanOrEqual(TRANSCRIPT_STRIDE_CHARS);

    feed.flush(6000);
    const allText = onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ');
    expect(allText).toContain('cuối');

    // Nothing left over: a second flush must not repeat the same words.
    const before = onText.mock.calls.length;
    feed.flush(7000);
    expect(onText.mock.calls.length).toBe(before);
    feed.dispose();
  });

  it('sends only the new words after a flush instead of the whole session again', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText,
      onError: vi.fn(),
    });

    feed.onSpeechText!('mở đầu bài giảng', true);
    feed.flush(1000);
    expect(onText).toHaveBeenCalledTimes(1);

    // Recognition keeps reporting the whole session; only the tail is new.
    feed.onSpeechText!('mở đầu bài giảng phần thứ hai', true);
    feed.flush(2000);
    expect(onText).toHaveBeenCalledTimes(2);
    const second = (onText.mock.calls[1]![0] as { text: string }).text;
    expect(second).toBe('phần thứ hai');
    expect(second).not.toContain('mở đầu');
    feed.dispose();
  });

  it('follows a revised interim result instead of re-sending corrected words', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText,
      onError: vi.fn(),
    });

    const long = `${'từ '.repeat(TRANSCRIPT_STRIDE_CHARS)}`;
    feed.onSpeechText!(long, false);
    const sent = (onText.mock.calls[0]![0] as { text: string }).text;
    expect(sent.length).toBeGreaterThanOrEqual(TRANSCRIPT_STRIDE_CHARS);

    // The recogniser rewrites the word it was still working on, which happens
    // to be the last one already handed over.
    feed.onSpeechText!(`${sent.slice(0, -3)} khác`, false);
    feed.flush(2000);
    const texts = onText.mock.calls.map((c) => (c[0] as { text: string }).text);
    expect(texts.join(' ')).toContain('khác');
    // Only the corrected word is said twice, not the whole run again.
    expect(texts[texts.length - 1]!.length).toBeLessThan(TRANSCRIPT_STRIDE_CHARS);
    feed.dispose();
  });

  it('detects a recognition restart and hands over the tail of the previous run', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText,
      onError: vi.fn(),
    });

    feed.onSpeechText!('định lý quy nạp', false);
    feed.flush(1000);
    const afterFirst = onText.mock.calls.length;
    expect(afterFirst).toBe(1);

    // A new session starts from scratch without sharing a single word.
    feed.onSpeechText!('bài mới', true);
    feed.flush(2000);
    expect(onText.mock.calls.length).toBeGreaterThan(afterFirst);
    const texts = onText.mock.calls.map((c) => (c[0] as { text: string }).text);
    expect(texts.join(' ')).toContain('định lý quy nạp');
    expect(texts.join(' ')).toContain('bài mới');
    feed.dispose();
  });

  it('does not repeat the session when the first words are revised before any final result', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText,
      onError: vi.fn(),
    });

    feed.onSpeechText!('định lý', false);
    // Only one word in common, and it is still being revised: the lecture must
    // not start over from the first word.
    feed.onSpeechText!('định lí quy nạp', false);
    feed.flush(1500);
    const texts = onText.mock.calls.map((c) => (c[0] as { text: string }).text);
    expect(texts.join(' ')).not.toMatch(/^định lý định lí/);
    expect(texts.join(' ')).toContain('quy nạp');
    feed.dispose();
  });

  it('drops speech when capture is no longer active', () => {
    installSpeechRecognition(function FakeRecognition() {});
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => false,
      getElapsedMs: () => 0,
      onText,
      onError: vi.fn(),
    });
    feed.onSpeechText!('bỏ qua', true);
    feed.flush(10);
    expect(onText).not.toHaveBeenCalled();
    feed.dispose();
  });

  it('reports a server speech failure once and still forwards later speech', async () => {
    const onText = vi.fn();
    const onError = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));

    const feed = createTranscriptFeed('api', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 0,
      onText,
      onError,
    });
    feed.onChunk({ wavBytes: new Uint8Array([1]), startMs: 0, endMs: 100 });
    feed.onChunk({ wavBytes: new Uint8Array([2]), startMs: 100, endMs: 200 });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]![0]).toContain('speech-to-text');
    feed.dispose();
  });

  it('hands clips to the server when recognition never produced any text', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: 'nghe bằng máy chủ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 3000,
      onText,
      onError: vi.fn(),
    });

    // The first clips are assumed to be covered by the browser recogniser.
    for (let i = 0; i < SILENT_CLIPS_BEFORE_FALLBACK - 1; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 0, endMs: 1000 });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // The next clip is read as a probe; it hears speech, so the server takes over.
    feed.onChunk({ wavBytes: new Uint8Array([9]), startMs: 0, endMs: 3000 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));

    // Later clips now go to the server as well.
    feed.onChunk({ wavBytes: new Uint8Array([10]), startMs: 3000, endMs: 6000 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    feed.flush(6200);
    expect(onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ')).toContain(
      'nghe bằng máy chủ',
    );
    feed.dispose();
  });

  it('keeps the browser recogniser when the silent clips really held no speech', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText,
      onError: vi.fn(),
    });

    for (let i = 0; i < SILENT_CLIPS_BEFORE_FALLBACK; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 0, endMs: 1000 });
    }
    // The probe was silent, so the browser is trusted again.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));

    feed.onSpeechText!('bây giờ mới nói', true);
    feed.flush(2000);
    expect(onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ')).toContain(
      'bây giờ mới nói',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    feed.dispose();
  });

  it('keeps clips in the order they were spoken even when answers arrive out of order', async () => {
    const answers = ['câu một', 'câu hai'];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchMock = vi.fn(async () => {
      const text = answers.shift() ?? '';
      if (text === 'câu một') await firstGate;
      return new Response(JSON.stringify({ text }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onText = vi.fn();
    const feed = createTranscriptFeed('api', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 2000,
      onText,
      onError: vi.fn(),
    });

    feed.onChunk({ wavBytes: new Uint8Array([1]), startMs: 0, endMs: 1000 });
    feed.onChunk({ wavBytes: new Uint8Array([2]), startMs: 1000, endMs: 2000 });
    // The second answer would be ready first if clips were read in parallel.
    await new Promise((r) => setTimeout(r, 10));
    expect(onText).not.toHaveBeenCalled();
    releaseFirst();
    await feed.drain(2000);

    const texts = onText.mock.calls.map((c) => (c[0] as { text: string }).text);
    expect(texts.join(' ')).toBe('câu một câu hai');
    feed.dispose();
  });

  it('keeps each transcribed clip at the time it was actually spoken and drains on stop', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ text: 'lời cuối' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      ),
    );
    const onText = vi.fn();
    let elapsed = 30_000;
    const feed = createTranscriptFeed('api', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => elapsed,
      onText,
      onError: vi.fn(),
    });

    feed.onChunk({ wavBytes: new Uint8Array([1]), startMs: 20_000, endMs: 26_000 });
    // Capture stops before the answer comes back.
    elapsed = 34_000;
    await feed.drain(34_000);

    expect(onText).toHaveBeenCalledTimes(1);
    const segment = onText.mock.calls[0]![0] as { text: string; startMs: number; endMs: number };
    expect(segment.text).toBe('lời cuối');
    // The words keep their real place in the lecture, not the stop time.
    expect(segment.startMs).toBe(20_000);
    expect(segment.endMs).toBe(26_000);
    feed.dispose();
  });

  it('stays with the browser when it speaks during a probe, and moves on when it does not', async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await probeGate;
      return new Response(JSON.stringify({ text: 'nghe bằng máy chủ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 9000,
      onText,
      onError: vi.fn(),
    });

    for (let i = 0; i < SILENT_CLIPS_BEFORE_FALLBACK; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 0, endMs: 1000 });
    }
    // While the probe is in flight the browser recogniser recovers.
    feed.onSpeechText!('bài giảng tiếp tục', true);
    releaseProbe();
    await feed.flush(9500);
    await new Promise((r) => setTimeout(r, 10));

    // The late probe heard words, but the browser spoke again, so it keeps the job.
    expect(onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ')).toContain(
      'bài giảng tiếp tục',
    );
    expect(onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ')).not.toContain(
      'nghe bằng máy chủ',
    );
    feed.dispose();
  });

  it('does not complain when the silent-clip probe itself fails', async () => {
    const fetchMock = vi.fn(async () => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText: vi.fn(),
      onError,
    });

    for (let i = 0; i < SILENT_CLIPS_BEFORE_FALLBACK; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 0, endMs: 1000 });
    }
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));

    // The browser recogniser is still the source, so a failed check is quiet.
    expect(onError).not.toHaveBeenCalled();
    feed.dispose();
  });

  it('keeps the browser while its text keeps arriving between clips', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 1000,
      onText: vi.fn(),
      onError: vi.fn(),
    });

    // Speech arrives often enough that no run of silent clips forms, so the
    // server is never asked to check.
    for (let i = 0; i < 9; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 0, endMs: 1000 });
      if (i % 2 === 0) feed.onSpeechText!(`câu ${i}`, false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    feed.dispose();
  });

  it('recovers through the server when recognition dies mid-lecture', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ text: 'phần sau bài giảng' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onText = vi.fn();
    const feed = createTranscriptFeed('webspeech', SETTINGS, {
      language: 'vi-VN',
      isActive: () => true,
      getElapsedMs: () => 10_000,
      onText,
      onError: vi.fn(),
    });

    // Recognition worked at first, then produced nothing while clips kept
    // arriving.
    feed.onSpeechText!('mở đầu bài giảng', true);
    feed.flush(1000);
    for (let i = 0; i < SILENT_CLIPS_BEFORE_FALLBACK; i += 1) {
      feed.onChunk({ wavBytes: new Uint8Array([i + 1]), startMs: 1000, endMs: 5000 });
    }

    // The probe heard words the browser did not, so the server takes over and
    // the rest of the lecture still becomes notes.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));
    feed.onChunk({ wavBytes: new Uint8Array([9]), startMs: 5000, endMs: 9000 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    feed.flush(10_000);
    const texts = onText.mock.calls.map((c) => (c[0] as { text: string }).text).join(' ');
    expect(texts).toContain('mở đầu bài giảng');
    expect(texts).toContain('phần sau bài giảng');
    feed.dispose();
  });
});
