import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, PlaybackProgress } from '../types';
import { FactCoverageLedger, LiveNoteSynthesisEngine } from './pcAiPipeline';
import {
  encodePcm16Wav,
  VadChunkSegmenter,
} from './pcAudioDsp';
import {
  createRealBrowserAudioSession,
  decodeSavedAudioSegmentsToSpeechChunks,
  PcAudioPlayerController,
} from './pcAudioEngine';
import {
  deletePcAudioBlob,
  loadPcAudioBlob,
  savePcAudioBlob,
} from './pcStorage';
import {
  deleteLectureAudio,
  type LectureAudioSegment,
  loadCombinedLectureAudioBlob,
  loadLectureAudioSegments,
  saveLectureAudioSegment,
  stitchAudioSegmentsToWav,
  truncateLectureAudioSegments,
} from './sessionAudioStore';

interface FakeIdbOptions {
  putDelayMs?: number;
  getDelayMs?: number;
  failPut?: () => boolean;
  blockOpen?: () => boolean;
}

function createFakeIndexedDb(options: FakeIdbOptions = {}) {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const makeRequest = <T>(exec: () => T, delayMs = 0, onSettled?: (ok: boolean) => void) => {
    const req: {
      result: T | undefined;
      error: unknown;
      onsuccess: ((ev: Event) => void) | null;
      onerror: ((ev: Event) => void) | null;
    } = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    const run = () => {
      try {
        req.result = exec();
        req.onsuccess?.({} as Event);
        onSettled?.(true);
      } catch (err) {
        req.error = err;
        req.onerror?.({} as Event);
        onSettled?.(false);
      }
    };
    if (delayMs > 0) {
      setTimeout(run, delayMs);
    } else {
      queueMicrotask(run);
    }
    return req;
  };

  const makeDbHandle = (dbName: string, stores: Map<string, Map<string, unknown>>) => {
    return {
      name: dbName,
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) {
          stores.set(name, new Map());
        }
        return {};
      },
      close: () => undefined,
      transaction: (storeName: string, _mode: IDBTransactionMode) => {
        const store = stores.get(storeName);
        if (!store) {
          throw new Error(`Missing object store: ${storeName}`);
        }
        const tx: {
          oncomplete: ((ev: Event) => void) | null;
          onerror: ((ev: Event) => void) | null;
          onabort: ((ev: Event) => void) | null;
          objectStore: () => {
            get: (key: string) => unknown;
            put: (value: unknown, key: string) => unknown;
            delete: (key: string) => unknown;
          };
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            get: (key: string) => makeRequest(() => store.get(key), options.getDelayMs ?? 0),
            put: (value: unknown, key: string) =>
              makeRequest(
                () => {
                  if (options.failPut?.()) {
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                  }
                  store.set(key, value);
                  return key;
                },
                options.putDelayMs ?? 0,
                (ok) => {
                  if (ok) {
                    tx.oncomplete?.({} as Event);
                  } else {
                    tx.onerror?.({} as Event);
                  }
                },
              ),
            delete: (key: string) =>
              makeRequest(
                () => {
                  store.delete(key);
                  return undefined;
                },
                0,
                (ok) => {
                  if (ok) {
                    tx.oncomplete?.({} as Event);
                  } else {
                    tx.onerror?.({} as Event);
                  }
                },
              ),
          }),
        };
        return tx;
      },
    };
  };

  const fakeIdb = {
    open: (dbName: string, version?: number) => {
      const req: {
        result: unknown;
        error: unknown;
        onupgradeneeded: ((ev: Event) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
        onblocked: ((ev: Event) => void) | null;
      } = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (options.blockOpen?.()) {
          req.onblocked?.({} as Event);
          return;
        }
        const existed = databases.has(dbName);
        let stores = databases.get(dbName);
        if (!stores) {
          stores = new Map();
          databases.set(dbName, stores);
        }
        const db = makeDbHandle(dbName, stores);
        req.result = db;
        if (!existed && version !== undefined) {
          req.onupgradeneeded?.({} as Event);
        }
        req.onsuccess?.({} as Event);
      });
      return req;
    },
    databases: async () => Array.from(databases.keys()).map((name) => ({ name, version: 1 })),
  };

  return {
    fakeIdb,
    seedRecord(dbName: string, storeName: string, key: string, value: unknown) {
      let stores = databases.get(dbName);
      if (!stores) {
        stores = new Map();
        databases.set(dbName, stores);
      }
      let store = stores.get(storeName);
      if (!store) {
        store = new Map();
        stores.set(storeName, store);
      }
      store.set(key, value);
    },
    readRawRecord(dbName: string, storeName: string, key: string): unknown {
      return databases.get(dbName)?.get(storeName)?.get(key);
    },
  };
}

function makeToneSamples(durationSec: number, freqHz: number, sampleRate = 16_000, amp = 0.25): Float32Array {
  const len = Math.round(durationSec * sampleRate);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function makeWavBlob(samples: Float32Array, sampleRate = 16_000): Blob {
  const wavBytes = encodePcm16Wav(samples, sampleRate);
  return new Blob([wavBytes.slice().buffer], { type: 'audio/wav' });
}

const trackedLectureIds = new Set<string>();
const trackedPlayers = new Set<PcAudioPlayerController>();

function trackLectureId(id: string): string {
  trackedLectureIds.add(id);
  return id;
}

function createTrackedPlayer(onProgress: (progress: PlaybackProgress) => void): PcAudioPlayerController {
  const player = new PcAudioPlayerController(onProgress);
  trackedPlayers.add(player);
  return player;
}

afterEach(async () => {
  for (const player of trackedPlayers) {
    player.cleanup();
  }
  trackedPlayers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of [...trackedLectureIds]) {
    await deleteLectureAudio(id);
  }
  trackedLectureIds.clear();
});

describe('1. sessionAudioStore — multi-segment storage, legacy migration, concurrency & delete guard', () => {
  it('saves, updates, and preserves earlier segments without sparse holes, and validates indices', async () => {
    const lecId = 'lec_seg_basic';
    await deleteLectureAudio(lecId);

    const b0 = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
    const b1 = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'audio/webm' });
    const b1Updated = new Blob([new Uint8Array([5, 6, 7, 8, 9, 10])], { type: 'audio/webm' });
    const bGap = new Blob([new Uint8Array([11, 12])], { type: 'audio/webm' });

    await saveLectureAudioSegment(lecId, 0, b0, 5200.4);
    await saveLectureAudioSegment(lecId, 1, b1, 3100.7);
    await saveLectureAudioSegment(lecId, 1, b1Updated, 4800.2);

    const loaded = await loadLectureAudioSegments(lecId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]!.blob).toBe(b0);
    expect(loaded[0]!.durationMs).toBe(5200);
    expect(loaded[1]!.blob).toBe(b1Updated);
    expect(loaded[1]!.durationMs).toBe(4800);

    // Avoids sparse holes when segmentIndex > existing.length
    await saveLectureAudioSegment(lecId, 7, bGap, 900);
    const afterGap = await loadLectureAudioSegments(lecId);
    expect(afterGap).toHaveLength(3);
    expect(afterGap[2]!.blob).toBe(bGap);

    // Rejects negative and non-integer indices cleanly without corrupting segment 0
    await expect(saveLectureAudioSegment(lecId, -1, bGap, 500)).rejects.toThrow(RangeError);
    await expect(saveLectureAudioSegment(lecId, 1.5, bGap, 500)).rejects.toThrow(RangeError);
    expect((await loadLectureAudioSegments(lecId))[0]!.blob).toBe(b0);

    // Empty blob is ignored without corrupting existing segments
    await saveLectureAudioSegment(lecId, 0, new Blob([]), 100);
    expect((await loadLectureAudioSegments(lecId))[0]!.blob).toBe(b0);

    // savePcAudioBlob replaces all segments with single segment
    const singleReplacement = new Blob([new Uint8Array([99, 98, 97])], { type: 'audio/webm' });
    await savePcAudioBlob(lecId, singleReplacement);
    const replaced = await loadLectureAudioSegments(lecId);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.blob).toBe(singleReplacement);
    expect(replaced[0]!.durationMs).toBe(0);
    expect(await loadPcAudioBlob(lecId)).toBe(singleReplacement);

    await deletePcAudioBlob(lecId);
    expect(await loadLectureAudioSegments(lecId)).toEqual([]);
    expect(await loadPcAudioBlob(lecId)).toBeNull();
  });

  it('normalizes legacy plain Blob records and migrates voicenote_pc_audio to keyleaf_pc_audio', async () => {
    const { fakeIdb, seedRecord, readRawRecord } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb);

    const legacyPrimaryBlob = new Blob([new Uint8Array([10, 20, 30])], { type: 'audio/webm' });
    seedRecord('keyleaf_pc_audio', 'lecture_audio', 'lec_legacy_primary', legacyPrimaryBlob);

    const normalizedPrimary = await loadLectureAudioSegments('lec_legacy_primary');
    expect(normalizedPrimary).toHaveLength(1);
    expect(normalizedPrimary[0]!.blob).toBe(legacyPrimaryBlob);
    expect(normalizedPrimary[0]!.durationMs).toBe(0);

    const legacyDbBlob = new Blob([new Uint8Array([40, 50, 60])], { type: 'audio/webm' });
    seedRecord('voicenote_pc_audio', 'lecture_audio', 'lec_legacy_db', legacyDbBlob);

    const migrated = await loadLectureAudioSegments('lec_legacy_db');
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.blob).toBe(legacyDbBlob);
    expect(readRawRecord('keyleaf_pc_audio', 'lecture_audio', 'lec_legacy_db')).toMatchObject({
      kind: 'keyleaf_audio_segments_v1',
    });
    expect(readRawRecord('voicenote_pc_audio', 'lecture_audio', 'lec_legacy_db')).toBeUndefined();

    // Filters corrupted/empty entries from stored segment arrays
    seedRecord('keyleaf_pc_audio', 'lecture_audio', 'lec_corrupt', {
      kind: 'keyleaf_audio_segments_v1',
      segments: [
        { blob: new Blob([]), durationMs: 1000 },
        { blob: 'not-a-blob', durationMs: 2000 },
        { blob: legacyPrimaryBlob, durationMs: 3500 },
      ],
    });
    const cleaned = await loadLectureAudioSegments('lec_corrupt');
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]!.blob).toBe(legacyPrimaryBlob);
    expect(cleaned[0]!.durationMs).toBe(3500);

    await deleteLectureAudio('lec_legacy_primary');
    await deleteLectureAudio('lec_legacy_db');
    await deleteLectureAudio('lec_corrupt');
  });

  it('serializes concurrent checkpoints per lectureId and prevents delete-vs-in-flight-write resurrection', async () => {
    const { fakeIdb, readRawRecord } = createFakeIndexedDb({ putDelayMs: 25, getDelayMs: 10 });
    vi.stubGlobal('indexedDB', fakeIdb);

    const lecRace = 'lec_concurrent_race';
    const seg0Ckpt1 = new Blob([new Uint8Array([1, 1])], { type: 'audio/webm' });
    const seg0Ckpt2 = new Blob([new Uint8Array([1, 1, 2, 2])], { type: 'audio/webm' });
    const seg1Final = new Blob([new Uint8Array([3, 3, 3])], { type: 'audio/webm' });

    // Fire rapid unawaited writes that overlap in IndexedDB
    const p1 = saveLectureAudioSegment(lecRace, 0, seg0Ckpt1, 2000);
    const p2 = saveLectureAudioSegment(lecRace, 0, seg0Ckpt2, 5000);
    const p3 = saveLectureAudioSegment(lecRace, 1, seg1Final, 4000);
    await Promise.all([p1, p2, p3]);

    const afterWrites = await loadLectureAudioSegments(lecRace);
    expect(afterWrites).toHaveLength(2);
    expect(afterWrites[0]!.blob).toBe(seg0Ckpt2);
    expect(afterWrites[1]!.blob).toBe(seg1Final);

    // Start a slow write, then immediately delete while write is in flight
    const lecDel = 'lec_delete_guard';
    const slowWrite = saveLectureAudioSegment(lecDel, 0, seg0Ckpt1, 3000);
    const queuedWrite = saveLectureAudioSegment(lecDel, 1, seg1Final, 2000);
    const delPromise = deleteLectureAudio(lecDel);
    await Promise.all([slowWrite, queuedWrite, delPromise]);

    expect(await loadLectureAudioSegments(lecDel)).toEqual([]);
    expect(readRawRecord('keyleaf_pc_audio', 'lecture_audio', lecDel)).toBeUndefined();

    // A brand-new write AFTER delete must still succeed
    await saveLectureAudioSegment(lecDel, 0, seg0Ckpt2, 1500);
    const fresh = await loadLectureAudioSegments(lecDel);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.blob).toBe(seg0Ckpt2);

    await deleteLectureAudio(lecRace);
    await deleteLectureAudio(lecDel);
  });

  it('evicts RAM cache after IndexedDB write succeeds, falls back to memory on quota failure, and resolves onblocked', async () => {
    let shouldFailPut = false;
    let shouldBlockOpen = false;
    const { fakeIdb, readRawRecord } = createFakeIndexedDb({
      failPut: () => shouldFailPut,
      blockOpen: () => shouldBlockOpen,
    });
    vi.stubGlobal('indexedDB', fakeIdb);

    const lecEvict = trackLectureId('lec_ram_evict');
    const b0 = new Blob([new Uint8Array([10, 11, 12])], { type: 'audio/webm' });
    const b1 = new Blob([new Uint8Array([20, 21, 22])], { type: 'audio/webm' });
    const b2 = new Blob([new Uint8Array([30, 31, 32])], { type: 'audio/webm' });

    // 1. Successful IDB write persists to IDB AND evicts in-memory RAM cache
    await saveLectureAudioSegment(lecEvict, 0, b0, 2000);
    expect(readRawRecord('keyleaf_pc_audio', 'lecture_audio', lecEvict)).toBeDefined();

    vi.stubGlobal('indexedDB', undefined);
    expect(await loadLectureAudioSegments(lecEvict)).toEqual([]);

    // 2. Restore IDB and simulate QuotaExceededError on segment 1 -> must read fresher memory fallback [b0, b1] instead of stale IDB [b0]
    vi.stubGlobal('indexedDB', fakeIdb);
    shouldFailPut = true;
    await saveLectureAudioSegment(lecEvict, 1, b1, 3000);

    const afterQuotaFail = await loadLectureAudioSegments(lecEvict);
    expect(afterQuotaFail).toHaveLength(2);
    expect(afterQuotaFail[0]!.blob).toBe(b0);
    expect(afterQuotaFail[1]!.blob).toBe(b1);

    // 3. Subsequent successful write persists all 3 segments to IDB and clears RAM fallback
    shouldFailPut = false;
    await saveLectureAudioSegment(lecEvict, 2, b2, 1500);
    const persistedAll = await loadLectureAudioSegments(lecEvict);
    expect(persistedAll).toHaveLength(3);
    vi.stubGlobal('indexedDB', undefined);
    expect(await loadLectureAudioSegments(lecEvict)).toEqual([]);

    // 4. req.onblocked resolves null cleanly (never hangs) and falls back to memory
    vi.stubGlobal('indexedDB', fakeIdb);
    shouldBlockOpen = true;
    const lecBlocked = trackLectureId('lec_idb_blocked');
    await saveLectureAudioSegment(lecBlocked, 0, b0, 1200);
    const loadedBlocked = await loadLectureAudioSegments(lecBlocked);
    expect(loadedBlocked).toHaveLength(1);
    expect(loadedBlocked[0]!.blob).toBe(b0);
  });

  it('truncates trailing segments via truncateLectureAudioSegments while keeping prior segments intact', async () => {
    const lecId = trackLectureId('lec_truncate_segments');
    await deleteLectureAudio(lecId);

    const b0 = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' });
    const b1 = new Blob([new Uint8Array([4, 5, 6])], { type: 'audio/webm' });
    const b2 = new Blob([new Uint8Array([7, 8, 9])], { type: 'audio/webm' });
    await saveLectureAudioSegment(lecId, 0, b0, 2_000);
    await saveLectureAudioSegment(lecId, 1, b1, 3_000);
    await saveLectureAudioSegment(lecId, 2, b2, 4_000);

    await truncateLectureAudioSegments(lecId, 5);
    expect(await loadLectureAudioSegments(lecId)).toHaveLength(3);

    await truncateLectureAudioSegments(lecId, 1);
    const kept = await loadLectureAudioSegments(lecId);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.blob).toBe(b0);
    expect(kept[0]!.durationMs).toBe(2_000);

    await truncateLectureAudioSegments(lecId, 0);
    expect(await loadLectureAudioSegments(lecId)).toEqual([]);
  });
});

describe('2. stitchAudioSegmentsToWav & loadCombinedLectureAudioBlob', () => {
  it('returns null for empty segments and returns single segment blob untouched', async () => {
    expect(await stitchAudioSegmentsToWav([])).toBeNull();
    expect(await stitchAudioSegmentsToWav([{ blob: new Blob([]), durationMs: 0 }])).toBeNull();

    const solo = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
    const result = await stitchAudioSegmentsToWav([{ blob: solo, durationMs: 4000 }]);
    expect(result).toBe(solo);
  });

  it('stitches 2+ PCM16 16kHz mono WAV segments via pure-TS fast path without AudioContext', async () => {
    const s1 = makeToneSamples(0.25, 300, 16_000, 0.3); // 4000 samples -> 8000 PCM bytes
    const s2 = makeToneSamples(0.5, 500, 16_000, 0.4); // 8000 samples -> 16000 PCM bytes
    const wav1 = encodePcm16Wav(s1, 16_000);
    const wav2 = encodePcm16Wav(s2, 16_000);

    const lecId = 'lec_wav_stitch';
    await saveLectureAudioSegment(lecId, 0, new Blob([wav1.slice().buffer], { type: 'audio/wav' }), 250);
    await saveLectureAudioSegment(lecId, 1, new Blob([wav2.slice().buffer], { type: 'audio/wav' }), 500);

    const combined = await loadCombinedLectureAudioBlob(lecId);
    expect(combined).not.toBeNull();
    expect(combined!.type).toBe('audio/wav');

    const bytes = new Uint8Array(await combined!.arrayBuffer());
    expect(bytes.byteLength).toBe(44 + 8000 + 16_000);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 24_000);
    expect(String.fromCharCode(...bytes.subarray(8, 12))).toBe('WAVE');
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(24_000);

    // Byte-for-byte identical PCM payload concatenation
    expect(Array.from(bytes.subarray(44, 44 + 8000))).toEqual(Array.from(wav1.subarray(44)));
    expect(Array.from(bytes.subarray(44 + 8000))).toEqual(Array.from(wav2.subarray(44)));

    await deleteLectureAudio(lecId);
  });

  it('decodes non-WAV segments via custom decoder into one WAV and falls back gracefully on decode failure', async () => {
    const webm1 = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1])], { type: 'audio/webm' });
    const webm2 = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 2])], { type: 'audio/webm' });
    const segments: LectureAudioSegment[] = [
      { blob: webm1, durationMs: 2000 },
      { blob: webm2, durationMs: 3000 },
    ];

    const decoder = vi.fn(async (b: Blob) => {
      return b === webm1 ? new Float32Array(1600).fill(0.2) : new Float32Array(3200).fill(-0.2);
    });
    const stitched = await stitchAudioSegmentsToWav(segments, decoder);
    expect(decoder).toHaveBeenCalledTimes(2);
    expect(stitched).not.toBeNull();
    expect(stitched!.type).toBe('audio/wav');
    expect((await stitched!.arrayBuffer()).byteLength).toBe(44 + (1600 + 3200) * 2);

    // Graceful fallback when decoding fails for all segments
    const fallback = await stitchAudioSegmentsToWav(segments, async () => null);
    expect(fallback).toBe(webm2);
  });
});

describe('3. pcAudioDsp — VadChunkSegmenter initialElapsedMs timeline offset', () => {
  it('offsets getElapsedMs and emitted chunk startMs/endMs by initialElapsedMs', () => {
    const chunks: Array<{ startMs: number; endMs: number }> = [];
    const vad = new VadChunkSegmenter({
      sampleRate: 16_000,
      initialElapsedMs: 42_000,
      onChunk: (c) => chunks.push({ startMs: c.startMs, endMs: c.endMs }),
    });

    expect(vad.getElapsedMs()).toBe(42_000);

    const speechFrame = new Float32Array(512).fill(0.08);
    const silentFrame = new Float32Array(512).fill(0.0002);

    for (let i = 0; i < 8; i += 1) vad.pushFrame(silentFrame);
    for (let i = 0; i < 120; i += 1) vad.pushFrame(speechFrame);
    for (let i = 0; i < 15; i += 1) vad.pushFrame(silentFrame);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.startMs).toBeGreaterThanOrEqual(42_000);
    expect(chunks[0]!.endMs).toBeGreaterThan(chunks[0]!.startMs + 3500);
    expect(vad.getElapsedMs()).toBeGreaterThanOrEqual(chunks[0]!.endMs);

    // Negative initialElapsedMs clamps to 0
    const negVad = new VadChunkSegmenter({
      sampleRate: 16_000,
      initialElapsedMs: -500,
      onChunk: vi.fn(),
    });
    expect(negVad.getElapsedMs()).toBe(0);
  });
});

describe('4. pcAudioEngine — checkpoints, multi-segment rebuild, and multi-segment playback', () => {
  function installFakeBrowserCaptureGlobals(options: {
    getUserMedia?: ReturnType<typeof vi.fn>;
    getDisplayMedia?: ReturnType<typeof vi.fn>;
    withSpeechRecognition?: boolean;
    audioCtxState?: AudioContextState;
    audioCtxResume?: ReturnType<typeof vi.fn>;
    createMediaStreamSource?: ReturnType<typeof vi.fn>;
  } = {}) {
    let recorderInstance: {
      state: string;
      mimeType: string;
      ondataavailable: ((ev: { data: Blob }) => void) | null;
      onstop: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      resume: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    } | null = null;
    let speechInstance: {
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    } | null = null;
    let audioCtxInstance: {
      state: AudioContextState;
      resume: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    } | null = null;
    let processFrameCb: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null = null;

    class FakeMediaRecorder {
      static isTypeSupported = vi.fn(() => true);
      state = 'inactive';
      mimeType = 'audio/webm;codecs=opus';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start = vi.fn(() => {
        this.state = 'recording';
      });
      pause = vi.fn(() => {
        this.state = 'paused';
      });
      resume = vi.fn(() => {
        this.state = 'recording';
      });
      stop = vi.fn(() => {
        this.state = 'inactive';
        this.onstop?.();
      });
      constructor() {
        recorderInstance = this;
      }
    }

    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      lang = '';
      onresult = null;
      onerror = null;
      onend = null;
      start = vi.fn();
      stop = vi.fn();
      constructor() {
        speechInstance = this;
      }
    }

    class FakeCaptureAudioContext {
      state: AudioContextState = options.audioCtxState ?? 'running';
      sampleRate = 16_000;
      destination = {};
      resume = options.audioCtxResume ?? vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource =
        options.createMediaStreamSource ?? vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createBiquadFilter = vi.fn(() => ({
        type: 'highpass',
        frequency: { value: 0 },
        Q: { value: 0 },
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createMediaStreamDestination = vi.fn(() => ({
        stream: { getTracks: () => [], getAudioTracks: () => [] },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createAnalyser = vi.fn(() => ({
        fftSize: 128,
        smoothingTimeConstant: 0.74,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null) {
            processFrameCb = fn;
          },
          get onaudioprocess() {
            return processFrameCb;
          },
        };
        return node;
      });
      constructor() {
        audioCtxInstance = this;
      }
    }

    const defaultTrackStop = vi.fn();
    const getUserMedia =
      options.getUserMedia ??
      vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: defaultTrackStop, readyState: 'live' }],
        getAudioTracks: () => [{ stop: defaultTrackStop, readyState: 'live' }],
      });

    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('navigator', {
      webdriver: false,
      mediaDevices: {
        getUserMedia,
        ...(options.getDisplayMedia ? { getDisplayMedia: options.getDisplayMedia } : {}),
      },
    });
    vi.stubGlobal('window', {
      AudioContext: FakeCaptureAudioContext,
      ...(options.withSpeechRecognition ? { SpeechRecognition: FakeSpeechRecognition } : {}),
    });
    if (options.withSpeechRecognition) {
      vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    }

    return {
      getRecorder: () => recorderInstance,
      getSpeech: () => speechInstance,
      getAudioCtx: () => audioCtxInstance,
      getProcessFrame: () => processFrameCb,
      defaultTrackStop,
    };
  }

  it('emits periodic onAudioCheckpoint every 5 recorder chunks and on pause with offset elapsedMs', async () => {
    const env = installFakeBrowserCaptureGlobals();
    const checkpoints: Array<{ size: number; segmentElapsedMs: number; totalElapsedMs: number }> = [];
    const levels: Array<{ rmsDb: number; elapsedMs: number }> = [];

    const session = createRealBrowserAudioSession({
      initialElapsedMs: 15_000,
      useBrowserSpeechPreview: false,
      onLevel: (rmsDb, elapsedMs) => levels.push({ rmsDb, elapsedMs }),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
      onAudioCheckpoint: (blob, segmentElapsedMs, totalElapsedMs) => {
        checkpoints.push({ size: blob.size, segmentElapsedMs, totalElapsedMs });
        if (checkpoints.length === 1) {
          throw new Error('Transient checkpoint listener failure');
        }
      },
    });

    await session.start();
    const recorderInstance = env.getRecorder();
    const processFrameCb = env.getProcessFrame();
    expect(recorderInstance).not.toBeNull();
    expect(processFrameCb).not.toBeNull();

    // Feed 32 frames of 512 samples (16_384 samples = 1024ms) -> totalElapsedMs = 16_024, segmentElapsedMs = 1024
    processFrameCb!({ inputBuffer: { getChannelData: () => new Float32Array(16_384).fill(0.001) } });
    expect(levels.at(-1)?.elapsedMs).toBe(15_032);

    // Push 4 recorder chunks -> no periodic checkpoint yet
    for (let i = 0; i < 4; i += 1) {
      recorderInstance!.ondataavailable?.({ data: new Blob([new Uint8Array([i + 1, i + 2])]) });
    }
    expect(checkpoints).toHaveLength(0);

    // 5th chunk triggers periodic checkpoint (and throwing inside listener must not break session)
    recorderInstance!.ondataavailable?.({ data: new Blob([new Uint8Array([9, 10])]) });
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toEqual({ size: 10, segmentElapsedMs: 1024, totalElapsedMs: 16_024 });

    // Push 1 more chunk and call pause() -> emits checkpoint immediately
    recorderInstance!.ondataavailable?.({ data: new Blob([new Uint8Array([11, 12])]) });
    session.pause();
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[1]).toEqual({ size: 12, segmentElapsedMs: 1024, totalElapsedMs: 16_024 });

    const finalBlob = await session.stop();
    expect(finalBlob).not.toBeNull();
    expect(finalBlob!.size).toBe(12);
  });

  it('honors pause() and stop() invoked while start() is still awaiting media permission', async () => {
    let resolveMic!: (stream: unknown) => void;
    const trackStopA = vi.fn();
    const envPause = installFakeBrowserCaptureGlobals({
      withSpeechRecognition: true,
      getUserMedia: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveMic = resolve;
          }),
      ),
    });

    const sessionA = createRealBrowserAudioSession({
      useBrowserSpeechPreview: true,
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onInterimSpeech: vi.fn(),
      onMicError: vi.fn(),
    });

    const startPromiseA = sessionA.start();
    sessionA.pause();
    resolveMic({
      getTracks: () => [{ stop: trackStopA, readyState: 'live' }],
      getAudioTracks: () => [{ stop: trackStopA, readyState: 'live' }],
    });
    await startPromiseA;

    expect(envPause.getRecorder()?.state).toBe('paused');
    expect(envPause.getRecorder()?.pause).toHaveBeenCalledTimes(1);
    expect(envPause.getSpeech()?.start).not.toHaveBeenCalled();

    await sessionA.resume();
    expect(envPause.getRecorder()?.state).toBe('recording');
    expect(envPause.getSpeech()?.start).toHaveBeenCalledTimes(1);
    await sessionA.stop();
    expect(trackStopA).toHaveBeenCalled();

    let resolveMicB!: (stream: unknown) => void;
    const trackStopB = vi.fn();
    const envStop = installFakeBrowserCaptureGlobals({
      withSpeechRecognition: true,
      getUserMedia: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveMicB = resolve;
          }),
      ),
    });

    const sessionB = createRealBrowserAudioSession({
      useBrowserSpeechPreview: true,
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onInterimSpeech: vi.fn(),
      onMicError: vi.fn(),
    });
    const startPromiseB = sessionB.start();
    await sessionB.stop();
    resolveMicB({
      getTracks: () => [{ stop: trackStopB, readyState: 'live' }],
      getAudioTracks: () => [{ stop: trackStopB, readyState: 'live' }],
    });
    await startPromiseB;

    expect(trackStopB).toHaveBeenCalled();
    expect(envStop.getRecorder()).toBeNull();
    expect(envStop.getSpeech()).toBeNull();
  });

  it('keeps MediaRecorder and speech preview paused when pause() or stop() races with resume() awaiting AudioContext.resume()', async () => {
    let resolveAudioResume!: () => void;
    const audioCtxResume = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAudioResume = resolve;
        }),
    );
    const env = installFakeBrowserCaptureGlobals({
      withSpeechRecognition: true,
      audioCtxResume,
    });

    const session = createRealBrowserAudioSession({
      useBrowserSpeechPreview: true,
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onInterimSpeech: vi.fn(),
      onMicError: vi.fn(),
    });

    await session.start();
    const recorder = env.getRecorder()!;
    const speech = env.getSpeech()!;
    const audioCtx = env.getAudioCtx()!;
    expect(recorder.state).toBe('recording');
    expect(speech.start).toHaveBeenCalledTimes(1);

    session.pause();
    expect(recorder.state).toBe('paused');
    audioCtx.state = 'suspended';

    // Begin resume(), which suspends on audioCtx.resume()
    const resumePromise = session.resume();
    expect(audioCtxResume).toHaveBeenCalledTimes(1);
    expect(recorder.resume).not.toHaveBeenCalled();
    expect(speech.start).toHaveBeenCalledTimes(1);

    // Pause arrives while audioCtx.resume() is still pending
    session.pause();
    resolveAudioResume();
    await resumePromise;

    // MediaRecorder and speech preview MUST remain paused (never silently recording)
    expect(recorder.state).toBe('paused');
    expect(recorder.resume).not.toHaveBeenCalled();
    expect(speech.start).toHaveBeenCalledTimes(1);

    // Idempotent pause() still forces an active MediaRecorder back to paused even if already paused
    recorder.state = 'recording';
    session.pause();
    expect(recorder.state).toBe('paused');

    // Calling resume() after stop() is a strict no-op
    await session.stop();
    await session.resume();
    expect(recorder.resume).not.toHaveBeenCalled();
    expect(audioCtxResume).toHaveBeenCalledTimes(1);
  });

  it('stops acquired mic and display media tracks and closes AudioContext when start() throws during graph setup', async () => {
    const micTrackStop = vi.fn();
    const envMic = installFakeBrowserCaptureGlobals({
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: micTrackStop, readyState: 'live' }],
        getAudioTracks: () => [{ stop: micTrackStop, readyState: 'live' }],
      }),
      createMediaStreamSource: vi.fn(() => {
        throw new Error('Audio graph init failed');
      }),
    });

    const micSession = createRealBrowserAudioSession({
      captureMode: 'mic',
      useBrowserSpeechPreview: false,
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
    });

    await expect(micSession.start()).rejects.toThrow('Audio graph init failed');
    expect(micTrackStop).toHaveBeenCalledTimes(1);
    expect(envMic.getAudioCtx()?.close).toHaveBeenCalledTimes(1);

    const tabTrackStop = vi.fn();
    const meetingMicTrackStop = vi.fn();
    const envMeeting = installFakeBrowserCaptureGlobals({
      audioCtxState: 'suspended',
      audioCtxResume: vi.fn().mockRejectedValue(new Error('AudioContext resume blocked')),
      getDisplayMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: tabTrackStop, readyState: 'live' }],
        getAudioTracks: () => [{ stop: tabTrackStop, readyState: 'live' }],
      }),
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: meetingMicTrackStop, readyState: 'live' }],
        getAudioTracks: () => [{ stop: meetingMicTrackStop, readyState: 'live' }],
      }),
    });

    const meetingSession = createRealBrowserAudioSession({
      captureMode: 'meeting',
      useBrowserSpeechPreview: false,
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError: vi.fn(),
    });

    await expect(meetingSession.start()).rejects.toThrow('AudioContext resume blocked');
    expect(tabTrackStop).toHaveBeenCalledTimes(1);
    expect(meetingMicTrackStop).toHaveBeenCalledTimes(1);
    expect(envMeeting.getAudioCtx()?.close).toHaveBeenCalledTimes(1);
  });

  it('decodes multi-segment audio into offset speech chunks and preserves drift-free timing across failed segments', async () => {
    const seg0Samples = makeToneSamples(3.0, 260, 16_000, 0.2);
    const seg2Samples = makeToneSamples(3.0, 320, 16_000, 0.2);

    const seg0Blob = makeWavBlob(seg0Samples, 16_000);
    const brokenSeg1Blob = new Blob([new Uint8Array([0xff, 0xfe, 0xfd])], { type: 'audio/webm' });
    const seg2Blob = makeWavBlob(seg2Samples, 16_000);

    const decoded = await decodeSavedAudioSegmentsToSpeechChunks([
      { blob: seg0Blob, durationMs: 3000 },
      { blob: brokenSeg1Blob, durationMs: 5000 },
      { blob: seg2Blob, durationMs: 3000 },
    ]);

    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.chunks.length).toBeGreaterThanOrEqual(2);
      const firstChunk = decoded.chunks[0]!;
      const lastChunk = decoded.chunks[decoded.chunks.length - 1]!;
      expect(firstChunk.startMs).toBeGreaterThanOrEqual(0);
      expect(firstChunk.endMs).toBeLessThanOrEqual(3050);
      // Segment 2 must start at >= 3000 + 5000 = 8000ms (accounting for failed segment 1's 5000ms duration!)
      expect(lastChunk.startMs).toBeGreaterThanOrEqual(8000);
      expect(lastChunk.endMs).toBeGreaterThan(lastChunk.startMs);
    }

    // Too short (< 8000 samples)
    const shortRes = await decodeSavedAudioSegmentsToSpeechChunks([
      { blob: makeWavBlob(makeToneSamples(0.2, 260, 16_000, 0.2), 16_000), durationMs: 200 },
    ]);
    expect(shortRes).toEqual({ ok: false, reason: 'too_short' });

    // >= 8000 samples of silence -> no_speech
    const silentRes = await decodeSavedAudioSegmentsToSpeechChunks([
      { blob: makeWavBlob(new Float32Array(16_000 * 2), 16_000), durationMs: 2000 },
    ]);
    expect(silentRes).toEqual({ ok: false, reason: 'no_speech' });
  });

  it('stitches multi-segment recordings with mixed sample rates in PcAudioPlayerController and falls back to HTMLAudioElement when AudioContext is absent', async () => {
    const lecMulti = 'lec_multi_play';
    const b0 = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
    const b1 = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'audio/webm' });
    await saveLectureAudioSegment(lecMulti, 0, b0, 2000);
    await saveLectureAudioSegment(lecMulti, 1, b1, 3000);

    let decodeCall = 0;
    const startedOffsets: number[] = [];
    let createdBufferMeta: { channels: number; length: number; sampleRate: number } | null = null;

    class FakeMixedRateAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createAnalyser = vi.fn(() => ({
        fftSize: 128,
        smoothingTimeConstant: 0.74,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      decodeAudioData = vi.fn(async () => {
        decodeCall += 1;
        if (decodeCall === 1) {
          // 2.0s @ 44.1 kHz
          const data = new Float32Array(88_200).fill(0.15);
          return {
            sampleRate: 44_100,
            length: data.length,
            duration: 2.0,
            numberOfChannels: 1,
            getChannelData: () => data,
          };
        }
        // 3.0s @ 48 kHz stereo
        const data = new Float32Array(144_000).fill(-0.15);
        return {
          sampleRate: 48_000,
          length: data.length,
          duration: 3.0,
          numberOfChannels: 2,
          getChannelData: () => data,
        };
      });
      createBuffer = vi.fn((channels: number, length: number, sampleRate: number) => {
        createdBufferMeta = { channels, length, sampleRate };
        const channelData = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => channelData,
        };
      });
      createBufferSource = vi.fn(() => ({
        buffer: null as unknown,
        playbackRate: { value: 1 },
        onended: null as (() => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn((_when = 0, offset = 0) => {
          startedOffsets.push(offset);
        }),
        stop: vi.fn(),
      }));
    }

    vi.stubGlobal('AudioContext', FakeMixedRateAudioContext);
    vi.stubGlobal('window', { AudioContext: FakeMixedRateAudioContext });

    const progressEvents: PlaybackProgress[] = [];
    const player = new PcAudioPlayerController((p) => progressEvents.push({ ...p }));

    // Seek into segment 2 (at 3.5s inside combined 5.0s buffer)
    await player.seek(lecMulti, 3500, 5000);
    expect(createdBufferMeta).toEqual({
      channels: 1,
      length: 80_000, // (2s + 3s) * 16_000 Hz
      sampleRate: 16_000,
    });
    expect(startedOffsets).toContain(3.5);
    expect(progressEvents.at(-1)?.durationMs).toBe(5000);
    expect(progressEvents.at(-1)?.positionMs).toBe(3500);
    player.cleanup();
    await deleteLectureAudio(lecMulti);

    // Fallback to HTMLAudioElement when AudioContext is unavailable
    vi.unstubAllGlobals();
    const lecFallback = 'lec_multi_fallback';
    await saveLectureAudioSegment(
      lecFallback,
      0,
      makeWavBlob(makeToneSamples(0.25, 300, 16_000, 0.2), 16_000),
      250,
    );
    await saveLectureAudioSegment(
      lecFallback,
      1,
      makeWavBlob(makeToneSamples(0.25, 440, 16_000, 0.2), 16_000),
      250,
    );

    const createdUrls: Blob[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn((b: Blob) => {
        createdUrls.push(b);
        return 'blob:stitched-test';
      }),
      revokeObjectURL: vi.fn(),
    });
    class FakeAudioEl {
      src: string;
      playbackRate = 1;
      paused = true;
      currentTime = 0;
      duration = 0.5;
      onended: (() => void) | null = null;
      play = vi.fn(async () => {
        this.paused = false;
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
      constructor(src: string) {
        this.src = src;
      }
    }
    vi.stubGlobal('Audio', FakeAudioEl);

    const fallbackEvents: PlaybackProgress[] = [];
    const fallbackPlayer = new PcAudioPlayerController((p) => fallbackEvents.push({ ...p }));
    await fallbackPlayer.togglePlayPause(lecFallback, lecFallback, 500);
    expect(createdUrls).toHaveLength(1);
    expect(createdUrls[0]!.type).toBe('audio/wav');
    expect(fallbackEvents.at(-1)?.isPlaying).toBe(true);
    fallbackPlayer.cleanup();
    await deleteLectureAudio(lecFallback);
  });

  it('closes AudioContext cleanly and avoids ObjectURL/state leaks when PcAudioPlayerController opSeq is superseded mid-decode or mid-resume', async () => {
    const lecA = trackLectureId('lec_player_cancel_a');
    const lecB = trackLectureId('lec_player_cancel_b');
    const b0 = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' });
    const b1 = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'audio/webm' });
    await saveLectureAudioSegment(lecA, 0, b0, 2000);
    await saveLectureAudioSegment(lecA, 1, b1, 2000);
    await saveLectureAudioSegment(lecB, 0, b0, 1500);

    const createdContexts: Array<{
      id: number;
      close: ReturnType<typeof vi.fn>;
      resume: ReturnType<typeof vi.fn>;
      startCalls: number;
    }> = [];
    let releaseFirstDecode!: () => void;
    let releaseSecondResume!: () => void;
    let decodeCallCount = 0;

    class FakeCancelableAudioContext {
      id: number;
      state = 'suspended';
      currentTime = 0;
      destination = {};
      startCalls = 0;
      close = vi.fn().mockResolvedValue(undefined);
      resume = vi.fn(async () => {
        if (this.id === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondResume = resolve;
          });
        }
        this.state = 'running';
      });
      createAnalyser = vi.fn(() => ({
        fftSize: 128,
        smoothingTimeConstant: 0.74,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createBuffer = vi.fn((channels: number, length: number, sampleRate: number) => ({
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: () => new Float32Array(length),
      }));
      decodeAudioData = vi.fn(async () => {
        decodeCallCount += 1;
        if (decodeCallCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDecode = resolve;
          });
        }
        const data = new Float32Array(16_000).fill(0.1);
        return {
          sampleRate: 16_000,
          length: data.length,
          duration: 1.0,
          numberOfChannels: 1,
          getChannelData: () => data,
        };
      });
      createBufferSource = vi.fn(() => ({
        buffer: null as unknown,
        playbackRate: { value: 1 },
        onended: null as (() => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(() => {
          this.startCalls += 1;
        }),
        stop: vi.fn(),
      }));
      constructor() {
        this.id = createdContexts.length + 1;
        createdContexts.push(this);
      }
    }

    const createObjectUrlSpy = vi.fn(() => 'blob:should-not-leak');
    vi.stubGlobal('AudioContext', FakeCancelableAudioContext);
    vi.stubGlobal('window', { AudioContext: FakeCancelableAudioContext });
    vi.stubGlobal('URL', {
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: vi.fn(),
    });

    const events: PlaybackProgress[] = [];
    const player = createTrackedPlayer((p) => events.push({ ...p }));

    // Start seeking lecA (blocks inside first segment decodeAudioData)
    const staleSeek = player.seek(lecA, 500, 4000);
    await vi.waitFor(() => expect(releaseFirstDecode).toBeDefined());

    // Immediately supersede with lecB before lecA finishes decoding
    const freshSeek = player.seek(lecB, 250, 1500);
    await vi.waitFor(() => expect(releaseSecondResume).toBeDefined());

    // Now resolve lecA's stale decode: its AudioContext MUST be closed, never started, and never trigger fallback ObjectURL!
    releaseFirstDecode();
    await staleSeek;
    expect(createdContexts[0]!.close).toHaveBeenCalledTimes(1);
    expect(createdContexts[0]!.startCalls).toBe(0);
    expect(createObjectUrlSpy).not.toHaveBeenCalled();

    // Now cancel via cleanup() while lecB is awaiting playbackCtx.resume() -> must NOT start buffer playback after resume resolves!
    player.cleanup();
    releaseSecondResume();
    await freshSeek;
    expect(createdContexts[1]!.close).toHaveBeenCalledTimes(1);
    expect(createdContexts[1]!.startCalls).toBe(0);
    expect(events.filter((e) => e.isPlaying)).toHaveLength(0);
  });
});

describe('5. pcAiPipeline — LiveNoteSynthesisEngine.resetStreamingBoundary', () => {
  it('clears acoustic overlap stitching cursor while keeping recentTranscripts and coverageLedger intact', async () => {
    const ledger = new FactCoverageLedger();
    const settings: AppSettings = {
      baseUrl: 'http://127.0.0.1:8045/v1',
      apiKey: 'sk-test',
      liveModel: 'gemini-4-hydrogen-low',
      consolidatorModel: 'gemini-4-hydrogen-medium',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    };

    const completeAudioChunk = vi
      .fn()
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'Kết thúc phần một với từ khóa đặc biệt thuật toán Dijkstra.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Phần một về Dijkstra.' }],
        }),
        latencyMs: 50,
      })
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'thuật toán Dijkstra được tiếp tục trong phần hai với heap nhị phân.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Phần hai về heap nhị phân.' }],
        }),
        latencyMs: 50,
      });

    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn(),
      },
      coverageLedger: ledger,
    });

    const wav = encodePcm16Wav(new Float32Array(1600), 16_000);
    const first = await engine.processAudioChunk({
      lectureId: 'lec_resume_synth',
      glossaryHint: 'Dijkstra',
      settings,
      getCurrentBlocks: () => [],
      wavBytes: wav,
      startMs: 0,
      endMs: 5000,
    });
    expect(first.displayTranscript).toContain('thuật toán Dijkstra');
    expect(engine.getRecentTranscripts('lec_resume_synth')).toHaveLength(1);
    expect(ledger.getSegments('lec_resume_synth')).toHaveLength(1);

    // Reset streaming boundary on resume (new recording session starts at 5000ms)
    engine.resetStreamingBoundary('lec_resume_synth');

    // Recent transcripts and coverage ledger MUST remain intact!
    expect(engine.getRecentTranscripts('lec_resume_synth')).toHaveLength(1);
    expect(ledger.getSegments('lec_resume_synth')).toHaveLength(1);

    // Second chunk starts with the same phrase "thuật toán Dijkstra" after resume:
    // MUST NOT be stripped because lastChunkFinalTranscript was cleared!
    const second = await engine.processAudioChunk({
      lectureId: 'lec_resume_synth',
      glossaryHint: 'Dijkstra',
      settings,
      getCurrentBlocks: () => [],
      wavBytes: wav,
      startMs: 8000,
      endMs: 14_000,
    });
    expect(second.displayTranscript).toBe(
      'thuật toán Dijkstra được tiếp tục trong phần hai với heap nhị phân.',
    );
    expect(engine.getRecentTranscripts('lec_resume_synth')).toHaveLength(2);
    expect(ledger.getSegments('lec_resume_synth')).toHaveLength(2);
  });
});
