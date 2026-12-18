// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_SUMMARY_VIDEO_BYTES, VIDEO_AUDIO_DURATION_HEADER, VIDEO_AUDIO_IMPORT_PATH } from '../../shared/fileSummary';
import {
  MAX_IMPORT_AUDIO_BYTES,
  MAX_IMPORT_TITLE_LENGTH,
  validateImportedAudioFile,
} from '../audioImportValidation';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { importVideoAudio } from './importVideoAudio';
import { deletePcAudioBlob, PcNotebookStore } from './pcStorage';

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

function makeFakeOversizedAudioFile(name: string, type: string, size: number): File {
  const f = new File([new Uint8Array([1, 2, 3, 4])], name, { type });
  Object.defineProperty(f, 'size', { value: size, configurable: true });
  return f;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MED-01: Audio import validation and adapter lifecycle safety', () => {
  it.each([['recording.ogg', 'video/ogg'], ['recording.m4a', 'video/mp4']])(
    'accepts %s with its container MIME as audio', (name, type) => {
      expect(validateImportedAudioFile(new File(['audio'], name, { type })))
        .toMatchObject({ ok: true, videoExtension: null });
    },
  );

  it('never sends video bytes to a hosted app for local extraction', async () => {
    const send = vi.fn();
    vi.stubGlobal('window', { location: new URL('https://app.keyleaf.example') });
    vi.stubGlobal('fetch', send);
    await expect(importVideoAudio(new File(['video'], 'class.mp4'), 'mp4', new AbortController().signal))
      .rejects.toThrow('Open the local Keyleaf web app to import this video.');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['loadedmetadata', 'unknownDuration', 'error', 'abort'] as const)(
    'reads large audio through media metadata and cleans up after %s',
    async (event) => {
      const audio = document.createElement('audio');
      const createElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag, options) =>
        tag === 'audio' ? audio : createElement(tag, options),
      );
      const load = vi.spyOn(audio, 'load').mockImplementation(() => {});
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:keyleaf-test');
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      Object.defineProperty(audio, 'duration', { value: event === 'unknownDuration' ? Infinity : 242.3 });
      const decode = vi.fn();
      vi.stubGlobal('AudioContext', class { decodeAudioData = decode; });

      const store = new NotebookStore({
        seedDemo: false,
        defaultEndpoint: { baseUrl: 'https://example.test/v1' },
        defaultSecrets: { apiKey: 'test-key' },
      });
      const course = store.saveCourse({ title: 'Audio imports', colorHex: '#2563eb' });
      const link = new BrowserLiveHostLink({ store });
      const notices = vi.fn();
      link.subscribe(notices);
      const controller = new AbortController();
      const file = event === 'unknownDuration'
        ? makeFakeOversizedAudioFile('recording.webm', 'audio/webm', MAX_IMPORT_AUDIO_BYTES)
        : makeFakeOversizedAudioFile('recording.m4a', 'audio/mp4', MAX_IMPORT_AUDIO_BYTES);
      try {
        const pending = link.importAudioFile(course.id, file, controller.signal);
        expect(audio.preload).toBe('metadata');
        if (event === 'abort') controller.abort();
        else audio.dispatchEvent(new Event(event === 'unknownDuration' ? 'loadedmetadata' : event));
        const id = await pending;
        expect(decode).not.toHaveBeenCalled();
        expect(load).toHaveBeenCalledOnce();
        expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:keyleaf-test');
        expect(audio.hasAttribute('src')).toBe(false);
        if (event === 'loadedmetadata' || event === 'unknownDuration') {
          expect(id).toBeTruthy();
          expect(store.getLectures()).toEqual([expect.objectContaining({
            id, durationMs: event === 'unknownDuration' ? 0 : 242_300, audioPath: file.name, status: 'COMPLETED',
          })]);
          expect(await link.getAudioBlob(id!)).toBeTruthy();
          expect(notices).toHaveBeenCalledWith(expect.objectContaining({
            error: expect.objectContaining({
              userMessage: 'Audio saved. Split audio into files of 50 MB or less to rebuild notes.',
            }),
          }));
        } else {
          expect(id).toBeNull();
          expect(store.getLectures()).toEqual([]);
        }
      } finally {
        link.dispose();
        for (const lecture of store.getLectures()) await deletePcAudioBlob(lecture.id);
      }
    },
  );

  it.each([
    ['video.mkv', 'video/x-matroska', 1_000],
    ['video.mp4', 'video/mp4', 51 * 1024 * 1024],
    ['video.mp4', 'video/mp4', 1_000],
  ])('uses local extraction for %s with %s and %i bytes when needed', async (name, type, size) => {
    const decode = vi.fn().mockRejectedValue(new Error('Browser cannot decode the video'));
    vi.stubGlobal('window', {
      location: new URL('http://127.0.0.1:5173'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      AudioContext: class { decodeAudioData = decode; close = vi.fn().mockResolvedValue(undefined); },
    });
    const send = vi.fn().mockResolvedValue(new Response('extracted audio', {
      headers: { 'Content-Type': 'audio/mpeg', [VIDEO_AUDIO_DURATION_HEADER]: '242300' },
    }));
    vi.stubGlobal('fetch', send);
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Video imports', colorHex: '#2563eb' });
    const link = new BrowserLiveHostLink({ store });
    const file = makeFakeOversizedAudioFile(name, type, size);
    try {
      await link.importCourseFile(course.id, file, new AbortController().signal);
      expect(send).toHaveBeenCalledExactlyOnceWith(VIDEO_AUDIO_IMPORT_PATH, expect.objectContaining({ body: file }));
      expect(decode).toHaveBeenCalledTimes(name === 'video.mp4' && size === 1_000 ? 1 : 0);
      expect(store.getLectures()).toEqual([expect.objectContaining({ audioPath: 'video.mp3', durationMs: 242_300 })]);
      const audio = await link.getAudioBlob(store.getLectures()[0]!.id);
      expect(audio?.size).toBe('extracted audio'.length);
    } finally {
      link.dispose();
      for (const lecture of store.getLectures()) await deletePcAudioBlob(lecture.id);
    }
  });

  it.each([['lecture.mp4', 'video/mp4'], ['lecture.webm', 'video/webm'], ['lecture.MP4', ''], ['lecture.mkv', 'video/x-matroska']])(
    'validates %s against the 2 GB video boundary', (name, type) => {
      expect(validateImportedAudioFile(makeFakeOversizedAudioFile(name, type, MAX_SUMMARY_VIDEO_BYTES)).ok).toBe(true);
      expect(validateImportedAudioFile(makeFakeOversizedAudioFile(name, type, MAX_SUMMARY_VIDEO_BYTES + 1)))
        .toEqual({ ok: false, reason: 'Choose a video that is 2 GB or smaller.' });
    },
  );

  it('rejects 0-byte, >200MB, and non-audio files, while sanitizing titles and allowing valid audio MIME/ext', () => {
    const empty = new File([], 'empty.wav', { type: 'audio/wav' });
    expect(validateImportedAudioFile(empty).ok).toBe(false);

    const huge = makeFakeOversizedAudioFile('huge.mp3', 'audio/mpeg', MAX_IMPORT_AUDIO_BYTES + 1);
    expect(validateImportedAudioFile(huge).ok).toBe(false);
    const atLimit = makeFakeOversizedAudioFile('long.mp3', 'audio/mpeg', MAX_IMPORT_AUDIO_BYTES);
    expect(validateImportedAudioFile(atLimit).ok).toBe(true);

    const html = new File(['<script>alert(1)</script>'], 'evil.html', { type: 'text/html' });
    expect(validateImportedAudioFile(html).ok).toBe(false);

    const svg = new File(['<svg onload=alert(1)/>'], 'icon.svg', { type: 'image/svg+xml' });
    expect(validateImportedAudioFile(svg).ok).toBe(false);

    const exeNoMime = new File([new Uint8Array([0x4d, 0x5a])], 'payload.exe', { type: '' });
    expect(validateImportedAudioFile(exeNoMime).ok).toBe(false);

    // Empty MIME with allowlisted audio extension is permitted
    const emptyMimeM4a = new File([new Uint8Array([1, 2, 3])], 'week_02_seminar.m4a', { type: '' });
    const m4aResult = validateImportedAudioFile(emptyMimeM4a);
    expect(m4aResult.ok).toBe(true);
    if (m4aResult.ok) {
      expect(m4aResult.title).toBe('week 02 seminar');
    }

    // Control/Bidi chars stripped and title capped to 120 chars
    const longName = `../../\u202e\x00${'a'.repeat(180)}_lecture.mp3`;
    const noisyFile = new File([new Uint8Array([1, 2, 3])], longName, {
      type: 'audio/mpeg; codecs=mp3',
    });
    const noisyResult = validateImportedAudioFile(noisyFile);
    expect(noisyResult.ok).toBe(true);
    if (noisyResult.ok) {
      expect(noisyResult.title.length).toBeLessThanOrEqual(MAX_IMPORT_TITLE_LENGTH);
      expect(noisyResult.title).not.toMatch(/[\u0000-\u001f\u202e]/);
      expect(noisyResult.filename).not.toContain('/');
      expect(noisyResult.filename).not.toContain('..');
    }
  });

  it('rejects 0-byte, >200MB, text/html, and unknown courseId on InMemoryHostLink without mutating state', async () => {
    const mock = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    let lastLectureCount = 0;
    mock.subscribe((frame) => {
      if (frame.frame === 'state_patch' && frame.domain === 'notebook' && frame.kind === 'reset') {
        lastLectureCount = frame.patch.lectures.length;
      }
    });
    mock.start();
    const initialCount = lastLectureCount;

    const emptyFile = new File([], 'zero.mp3', { type: 'audio/mpeg' });
    const hugeFile = makeFakeOversizedAudioFile('huge.wav', 'audio/wav', MAX_IMPORT_AUDIO_BYTES + 1);
    const htmlFile = new File(['<html>nope</html>'], 'note.html', { type: 'text/html' });
    const validFile = new File([new Uint8Array([1, 2, 3, 4])], 'lecture.mp3', {
      type: 'audio/mpeg',
    });

    expect(await mock.importAudioFile('course_algo', emptyFile)).toBeNull();
    expect(await mock.importAudioFile('course_algo', hugeFile)).toBeNull();
    expect(await mock.importAudioFile('course_algo', htmlFile)).toBeNull();
    expect(await mock.importAudioFile('nonexistent_course', validFile)).toBeNull();
    expect(lastLectureCount).toBe(initialCount);

    mock.dispose();
  });

  it('rejects invalid files, unknown courseId, decode failure, and mid-import disposal on BrowserLiveHostLink with zero dangling lectures', async () => {
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
    });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    const live = new BrowserLiveHostLink({ store, audioSessionFactory: vi.fn() });

    const emptyFile = new File([], 'zero.webm', { type: 'audio/webm' });
    const hugeFile = makeFakeOversizedAudioFile('huge.webm', 'audio/webm', MAX_IMPORT_AUDIO_BYTES + 10);
    const htmlFile = new File(['<h1>x</h1>'], 'spoof.html', { type: 'text/html' });
    const validFile = new File([new Uint8Array([1, 2, 3, 4])], 'lecture.webm', {
      type: 'audio/webm',
    });

    expect(await live.importAudioFile(course.id, emptyFile)).toBeNull();
    expect(await live.importAudioFile(course.id, hugeFile)).toBeNull();
    expect(await live.importAudioFile(course.id, htmlFile)).toBeNull();
    expect(await live.importAudioFile('unknown_course_id', validFile)).toBeNull();
    expect(store.getLectures()).toHaveLength(0);

    const closeSpy = vi.fn().mockResolvedValue(undefined);
    class FailingAudioContext {
      decodeAudioData() {
        return Promise.reject(new Error('EncodingError'));
      }
      close = closeSpy;
    }
    vi.stubGlobal('AudioContext', FailingAudioContext);
    expect(await live.importAudioFile(course.id, validFile)).toBeNull();
    expect(store.getLectures()).toHaveLength(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    let resolveDecode!: (buf: { duration: number }) => void;
    class DeferredAudioContext {
      decodeAudioData() {
        return new Promise<{ duration: number }>((resolve) => {
          resolveDecode = resolve;
        });
      }
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('AudioContext', DeferredAudioContext);
    const pendingImport = live.importAudioFile(course.id, validFile);
    await Promise.resolve();
    await Promise.resolve();
    live.dispose();
    resolveDecode({ duration: 42 });
    expect(await pendingImport).toBeNull();
    expect(store.getLectures()).toHaveLength(0);
  });

  it('rejects invalid files, unknown courseId, decode failure, and mid-import disposal on BrowserLiveAdapter with zero dangling lectures', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage(), isDevOrTest: false });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    const live = new BrowserLiveAdapter({ store, audioSessionFactory: vi.fn() });

    const emptyFile = new File([], 'zero.webm', { type: 'audio/webm' });
    const hugeFile = makeFakeOversizedAudioFile('huge.webm', 'audio/webm', MAX_IMPORT_AUDIO_BYTES + 10);
    const htmlFile = new File(['<h1>x</h1>'], 'spoof.html', { type: 'text/html' });
    const validFile = new File([new Uint8Array([1, 2, 3, 4])], 'lecture.webm', {
      type: 'audio/webm',
    });

    expect(await live.importAudioFile(course.id, emptyFile)).toBeNull();
    expect(await live.importAudioFile(course.id, hugeFile)).toBeNull();
    expect(await live.importAudioFile(course.id, htmlFile)).toBeNull();
    expect(await live.importAudioFile('unknown_course_id', validFile)).toBeNull();
    expect(store.getLectures()).toHaveLength(0);

    // Failed decodeAudioData rejects disguised non-audio without creating a lecture or persisting blob
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    class FailingAudioContext {
      decodeAudioData() {
        return Promise.reject(new Error('EncodingError'));
      }
      close = closeSpy;
    }
    vi.stubGlobal('AudioContext', FailingAudioContext);
    expect(await live.importAudioFile(course.id, validFile)).toBeNull();
    expect(store.getLectures()).toHaveLength(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Disposing mid-decode aborts cleanly with zero dangling RECORDING lectures
    let resolveDecode!: (buf: { duration: number }) => void;
    class DeferredAudioContext {
      decodeAudioData() {
        return new Promise<{ duration: number }>((resolve) => {
          resolveDecode = resolve;
        });
      }
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('AudioContext', DeferredAudioContext);
    const pendingImport = live.importAudioFile(course.id, validFile);
    await Promise.resolve();
    await Promise.resolve();
    live.dispose();
    resolveDecode({ duration: 42 });
    expect(await pendingImport).toBeNull();
    expect(store.getLectures()).toHaveLength(0);
  });
});
