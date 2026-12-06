import { describe, expect, it, vi } from 'vitest';
import {
  BrowserIndexedDbAudioChunkStore,
  buildOpusHead,
  buildOpusTags,
  createAudioChunkSink,
  encodeOggPage,
  IndexedDbAudioChunkSink,
  OGG_FLAG_BOS,
  OGG_FLAG_EOS,
  oggCrc32,
  OggOpusMuxer,
  OggOpusStreamWriter,
  OPUS_DEFAULT_FRAME_SAMPLES_48K,
  OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ,
  OPUS_DEFAULT_PRE_SKIP,
  OPUS_DEFAULT_VENDOR,
  OpfsAudioChunkSink,
  parseOggPages,
  parseOpusHead,
  parseOpusTags,
  validateAudioLectureId,
  verifyOggPageCrc,
  type IndexedDbAudioChunkStore,
  type OpfsDirectoryHandleLike,
  type OpfsSyncAccessHandleLike,
  type OpusEncoderPort,
  type StoredAudioChunkRecord,
} from './oggOpusMuxer';

/** Independent bit-by-bit RFC 3533 CRC-32 reference (poly 0x04c11db7, MSB-first, init 0, xor 0). */
function referenceBitwiseOggCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= (byte << 24) >>> 0;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x80000000) !== 0) {
        crc = (((crc << 1) ^ 0x04c11db7) >>> 0);
      } else {
        crc = (crc << 1) >>> 0;
      }
    }
  }
  return crc >>> 0;
}

function createFakeOpfsDirectory(): {
  directory: OpfsDirectoryHandleLike;
  files: Map<string, Uint8Array>;
  flushedCount: () => number;
  closedCount: () => number;
} {
  const files = new Map<string, Uint8Array>();
  let flushed = 0;
  let closed = 0;

  const directory: OpfsDirectoryHandleLike = {
    async getFileHandle(name: string) {
      if (!files.has(name)) {
        files.set(name, new Uint8Array(0));
      }
      return {
        async createSyncAccessHandle(): Promise<OpfsSyncAccessHandleLike> {
          return {
            write(buffer: ArrayBufferView, options?: { at?: number }): number {
              const src = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
              const at = options?.at ?? 0;
              const existing = files.get(name) ?? new Uint8Array(0);
              const needed = Math.max(existing.byteLength, at + src.byteLength);
              const next = new Uint8Array(needed);
              next.set(existing, 0);
              next.set(src, at);
              files.set(name, next);
              return src.byteLength;
            },
            read(buffer: ArrayBufferView, options?: { at?: number }): number {
              const dst = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
              const at = options?.at ?? 0;
              const existing = files.get(name) ?? new Uint8Array(0);
              if (at >= existing.byteLength) return 0;
              const slice = existing.subarray(at, Math.min(existing.byteLength, at + dst.byteLength));
              dst.set(slice, 0);
              return slice.byteLength;
            },
            flush() {
              flushed += 1;
            },
            close() {
              closed += 1;
            },
            getSize() {
              return (files.get(name) ?? new Uint8Array(0)).byteLength;
            },
            truncate(newSize: number) {
              const existing = files.get(name) ?? new Uint8Array(0);
              files.set(name, existing.slice(0, newSize));
            },
          };
        },
      };
    },
    async removeEntry(name: string) {
      files.delete(name);
    },
  };

  return {
    directory,
    files,
    flushedCount: () => flushed,
    closedCount: () => closed,
  };
}

function createFakeIdbChunkStore(): {
  store: IndexedDbAudioChunkStore;
  records: Map<string, StoredAudioChunkRecord>;
} {
  const records = new Map<string, StoredAudioChunkRecord>();
  const keyOf = (lectureId: string, seq: number) => `${lectureId}:${seq}`;

  const store: IndexedDbAudioChunkStore = {
    async putChunk(record) {
      records.set(keyOf(record.lectureId, record.seq), {
        ...record,
        bytes: record.bytes.slice(),
      });
    },
    async getChunk(lectureId, seq) {
      return records.get(keyOf(lectureId, seq)) ?? null;
    },
    async deleteLecture(lectureId) {
      for (const key of Array.from(records.keys())) {
        if (key.startsWith(`${lectureId}:`)) {
          records.delete(key);
        }
      }
    },
  };

  return { store, records };
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe('RFC 7845 Ogg/Opus Muxer & CRC-32', () => {
  it('computes RFC 3533 Ogg CRC-32 identically to bitwise reference and desktop-core/src/audio.rs', () => {
    const samples = [
      new Uint8Array(0),
      new TextEncoder().encode('OggS'),
      new TextEncoder().encode('123456789'),
      buildOpusHead(),
      buildOpusTags('Keyleaf', ['ENCODER=keyleaf-pwa']),
    ];

    for (const sample of samples) {
      expect(oggCrc32(sample)).toBe(referenceBitwiseOggCrc32(sample));
    }
    // RFC 3533 / MPEG-2-like direct CRC-32 (init=0, poly=0x04c11db7, xor=0) for "123456789"
    expect(oggCrc32(new TextEncoder().encode('123456789'))).toBe(0x89a1897f);
  });

  it('builds valid OpusHead (v1, 1ch, 312 pre-skip, 16 kHz) and OpusTags (Keyleaf)', () => {
    const headBytes = buildOpusHead();
    expect(headBytes.byteLength).toBe(19);
    const parsedHead = parseOpusHead(headBytes);
    expect(parsedHead).toEqual({
      version: 1,
      channels: 1,
      preSkip: OPUS_DEFAULT_PRE_SKIP,
      inputSampleRateHz: OPUS_DEFAULT_INPUT_SAMPLE_RATE_HZ,
      outputGain: 0,
      mappingFamily: 0,
    });

    const tagsBytes = buildOpusTags(OPUS_DEFAULT_VENDOR, ['TITLE=Lecture 1', 'LANG=vi']);
    const parsedTags = parseOpusTags(tagsBytes);
    expect(parsedTags).toEqual({
      vendor: 'Keyleaf',
      comments: ['TITLE=Lecture 1', 'LANG=vi'],
    });
  });

  it('frames 20 ms packets (960 granules), flushes on 1 s cadence, progresses granules, and marks EOS', () => {
    const muxer = new OggOpusMuxer({
      serialNumber: 0x4b45594c,
      vendor: 'Keyleaf',
      flushIntervalMs: 1_000,
    });

    const chunks: Uint8Array[] = [];
    const scratchPacket = new Uint8Array(55);
    scratchPacket.fill(0xfc);

    // 125 frames * 20 ms = 2,500 ms -> flushes at frame 50 (1s), frame 100 (2s), and finalize at frame 125 (2.5s)
    let flushCount = 0;
    for (let i = 0; i < 125; i += 1) {
      scratchPacket[0] = i & 0xff; // Mutate shared scratch buffer each iteration to verify defensive copy
      const flushed = muxer.pushPacket(scratchPacket, OPUS_DEFAULT_FRAME_SAMPLES_48K);
      if (flushed) {
        flushCount += 1;
        chunks.push(flushed);
      }
    }
    expect(flushCount).toBe(2);
    expect(muxer.getDurationMs()).toBe(2_500);

    const eosBytes = muxer.finalize();
    expect(eosBytes.byteLength).toBeGreaterThan(0);
    chunks.push(eosBytes);

    // Finalize is idempotent and subsequent pushPacket rejects
    expect(muxer.finalize().byteLength).toBe(0);
    expect(() => muxer.pushPacket(scratchPacket)).toThrow(/finalized/i);

    const fullStream = concatChunks(chunks);
    const pages = parseOggPages(fullStream);
    // Page 0: OpusHead (BOS), Page 1: OpusTags, Page 2: 1s audio, Page 3: 2s audio, Page 4: 2.5s audio (EOS)
    expect(pages).toHaveLength(5);

    expect(pages[0]!.isBos).toBe(true);
    expect(pages[0]!.isEos).toBe(false);
    expect(pages[0]!.pageSequenceNumber).toBe(0);
    expect(pages[0]!.granulePosition).toBe(0n);
    expect(parseOpusHead(pages[0]!.payload)).toMatchObject({
      version: 1,
      channels: 1,
      preSkip: 312,
      inputSampleRateHz: 16_000,
    });

    expect(pages[1]!.isBos).toBe(false);
    expect(pages[1]!.isEos).toBe(false);
    expect(pages[1]!.pageSequenceNumber).toBe(1);
    expect(pages[1]!.granulePosition).toBe(0n);
    expect(parseOpusTags(pages[1]!.payload).vendor).toBe('Keyleaf');

    expect(pages[2]!.pageSequenceNumber).toBe(2);
    expect(pages[2]!.granulePosition).toBe(BigInt(312 + 50 * 960));
    expect(pages[2]!.isEos).toBe(false);
    // Verify defensive copy preserved first frame's byte 0 = 0x00 (not overwritten by later iterations)
    expect(pages[2]!.payload[0]).toBe(0);
    expect(pages[2]!.payload[55]).toBe(1);

    expect(pages[3]!.pageSequenceNumber).toBe(3);
    expect(pages[3]!.granulePosition).toBe(BigInt(312 + 100 * 960));
    expect(pages[3]!.isEos).toBe(false);

    expect(pages[4]!.pageSequenceNumber).toBe(4);
    expect(pages[4]!.granulePosition).toBe(BigInt(312 + 125 * 960));
    expect(pages[4]!.isEos).toBe(true);

    for (const p of pages) {
      expect(p.serialNumber).toBe(0x4b45594c);
    }

    // Corrupting a single byte must fail CRC-32 validation
    const corrupted = fullStream.slice();
    const lastIdx = corrupted.byteLength - 1;
    corrupted[lastIdx] = (corrupted[lastIdx] ?? 0) ^ 0xff;
    expect(() => parseOggPages(corrupted)).toThrow(/CRC-32 mismatch/);
  });

  it('emits an explicit empty EOS page when finalized right after a 1 s boundary flush', () => {
    const muxer = new OggOpusMuxer({ serialNumber: 77, flushIntervalMs: 1_000 });
    const chunks: Uint8Array[] = [];
    const pkt = new Uint8Array([0xfc, 0x01, 0x02, 0x03]);
    for (let i = 0; i < 50; i += 1) {
      const out = muxer.pushPacket(pkt);
      if (out) chunks.push(out);
    }
    const eos = muxer.finalize();
    chunks.push(eos);

    const pages = parseOggPages(concatChunks(chunks));
    expect(pages).toHaveLength(4); // BOS + Tags + 1s audio + empty EOS
    expect(pages[3]!.isEos).toBe(true);
    expect(pages[3]!.payload.byteLength).toBe(0);
    expect(pages[3]!.granulePosition).toBe(BigInt(312 + 50 * 960));
  });

  it('splits pages before exceeding RFC 3533 255-segment table cap', () => {
    const muxer = new OggOpusMuxer({ serialNumber: 99, flushIntervalMs: 10_000 });
    const chunks: Uint8Array[] = [];
    // 1020-byte packet needs 5 lacing segments (255,255,255,255,0); 60 packets = 300 > 255 -> auto-splits!
    const largePacket = new Uint8Array(1020).fill(0xab);
    for (let i = 0; i < 60; i += 1) {
      const out = muxer.pushPacket(largePacket);
      if (out) chunks.push(out);
    }
    chunks.push(muxer.finalize());

    const pages = parseOggPages(concatChunks(chunks));
    expect(pages.length).toBeGreaterThanOrEqual(4);
    for (const p of pages) {
      expect(p.segmentTable.byteLength).toBeLessThanOrEqual(255);
    }
  });

  it('verifyOggPageCrc accepts valid pages and rejects modified bytes', () => {
    const page = encodeOggPage({
      serialNumber: 1234,
      pageSequenceNumber: 0,
      granulePosition: 0n,
      headerType: OGG_FLAG_BOS | OGG_FLAG_EOS,
      packets: [buildOpusHead()],
    });
    expect(verifyOggPageCrc(page)).toBe(true);
    const bad = page.slice();
    bad[10] = (bad[10] ?? 0) ^ 0x01;
    expect(verifyOggPageCrc(bad)).toBe(false);
  });
});

describe('AudioChunkSink (OPFS Primary -> IndexedDB Fallback) & OggOpusStreamWriter', () => {
  it('rejects path-traversal and malformed lectureIds fail-closed', () => {
    expect(validateAudioLectureId('lec_2026_01')).toBe('lec_2026_01');
    for (const bad of ['', '../escape', 'a/b', 'a\\b', 'lec%2e%2e', 'lec\0id', '.hidden']) {
      expect(() => validateAudioLectureId(bad)).toThrow(/Invalid lecture identifier/);
    }
  });

  it('uses OPFS primary sink when available and streams bounded chunks incrementally', async () => {
    const fakeOpfs = createFakeOpfsDirectory();
    const fallbackSpy = vi.fn();

    const sink = await createAudioChunkSink({
      lectureId: 'lec_opfs_1',
      resolveOpfsDirectory: async () => fakeOpfs.directory,
      maxChunkBytes: 512,
      onFallback: fallbackSpy,
    });
    expect(sink.backend).toBe('opfs');
    expect(sink).toBeInstanceOf(OpfsAudioChunkSink);
    expect(fallbackSpy).not.toHaveBeenCalled();

    const encoder: OpusEncoderPort = {
      preSkipSamples48k: 312,
      inputSampleRateHz: 16_000,
      channels: 1,
      encodeFrame: () => new Uint8Array(64).fill(0x5a),
      dispose: vi.fn(),
    };
    const writer = new OggOpusStreamWriter({
      encoder,
      sink,
      serialNumber: 0x11223344,
      flushIntervalMs: 1_000,
    });

    const pcm20ms = new Float32Array(320);
    for (let i = 0; i < 65; i += 1) {
      await writer.writePcmFrame(pcm20ms);
    }
    const stats = await writer.finalize();

    expect(stats.backend).toBe('opfs');
    expect(stats.finalized).toBe(true);
    expect(stats.totalBytes).toBeGreaterThan(0);
    expect(fakeOpfs.flushedCount()).toBeGreaterThanOrEqual(2);
    expect(fakeOpfs.closedCount()).toBe(1);
    expect(encoder.dispose).toHaveBeenCalledTimes(1);

    const saved = fakeOpfs.files.get('lec_opfs_1.ogg');
    expect(saved).toBeDefined();
    expect(saved!.byteLength).toBe(stats.totalBytes);

    const pages = parseOggPages(saved!);
    expect(pages[0]!.isBos).toBe(true);
    expect(pages.at(-1)!.isEos).toBe(true);
    expect(pages.at(-1)!.granulePosition).toBe(BigInt(312 + 65 * 960));

    // Verify ranged reads without buffering the whole file
    const headerSlice = await sink.readChunkRange(0, 4);
    expect(new TextDecoder().decode(headerSlice)).toBe('OggS');
  });

  it('falls back cleanly from OPFS error (Safari Private Mode SecurityError) to bounded IndexedDB chunks', async () => {
    const fakeIdb = createFakeIdbChunkStore();
    const fallbackReasons: unknown[] = [];

    const sink = await createAudioChunkSink({
      lectureId: 'lec_private_mode',
      resolveOpfsDirectory: async () => {
        const err = new Error('OPFS unavailable in Private Browsing');
        err.name = 'SecurityError';
        throw err;
      },
      idbStore: fakeIdb.store,
      maxChunkBytes: 512,
      maxTotalBytes: 32_768,
      onFallback: (reason) => fallbackReasons.push(reason),
    });

    expect(sink.backend).toBe('indexeddb');
    expect(sink).toBeInstanceOf(IndexedDbAudioChunkSink);
    expect(fallbackReasons).toHaveLength(1);

    // Append a 1,400-byte payload -> must split into 3 bounded IDB records (512 + 512 + 376)
    const muxer = new OggOpusMuxer({ serialNumber: 555, flushIntervalMs: 1_000 });
    const parts: Uint8Array[] = [];
    for (let i = 0; i < 60; i += 1) {
      const out = muxer.pushPacket(new Uint8Array(40).fill(i & 0xff));
      if (out) parts.push(out);
    }
    parts.push(muxer.finalize());
    const fullOgg = concatChunks(parts);
    expect(fullOgg.byteLength).toBeGreaterThan(1_024);

    await sink.appendChunk(fullOgg);
    const stats = await sink.finalize();
    expect(stats.backend).toBe('indexeddb');
    expect(stats.totalBytes).toBe(fullOgg.byteLength);
    expect(stats.chunkCount).toBe(Math.ceil(fullOgg.byteLength / 512));

    // Every persisted IndexedDB record strictly respects maxChunkBytes!
    expect(fakeIdb.records.size).toBe(stats.chunkCount);
    for (const rec of fakeIdb.records.values()) {
      expect(rec.bytes.byteLength).toBeLessThanOrEqual(512);
    }

    // Ranged read spanning across chunk boundaries reconstructs exact bytes
    const midRange = await sink.readChunkRange(400, 900);
    expect(midRange).toEqual(fullOgg.subarray(400, 900));

    const entireViaRange = await sink.readChunkRange(0, stats.totalBytes);
    expect(parseOggPages(entireViaRange).at(-1)?.isEos).toBe(true);
  });

  it('enforces maxTotalBytes cap on IndexedDB and OPFS sinks to prevent unbounded growth', async () => {
    const fakeIdb = createFakeIdbChunkStore();
    const sink = new IndexedDbAudioChunkSink({
      lectureId: 'lec_capped',
      store: fakeIdb.store,
      maxChunkBytes: 256,
      maxTotalBytes: 600,
    });
    await sink.appendChunk(new Uint8Array(400));
    await expect(sink.appendChunk(new Uint8Array(250))).rejects.toThrow(/maximum allowed storage size/i);
    await sink.abort();
    expect(fakeIdb.records.size).toBe(0);
  });

  it('closes OPFS syncHandle when truncate(0) throws and rejects non-finite readChunkRange bounds', async () => {
    const closeSpy = vi.fn();
    const brokenOpfsDir: OpfsDirectoryHandleLike = {
      async getFileHandle() {
        return {
          async createSyncAccessHandle(): Promise<OpfsSyncAccessHandleLike> {
            return {
              write: () => 0,
              read: () => 0,
              flush: () => undefined,
              close: closeSpy,
              getSize: () => 0,
              truncate() {
                throw new Error('OPFS truncate quota failure');
              },
            };
          },
        };
      },
    };

    await expect(
      OpfsAudioChunkSink.open({ lectureId: 'lec_trunc_fail', directory: brokenOpfsDir }),
    ).rejects.toThrow(/OPFS truncate quota failure/);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const fakeOpfs = createFakeOpfsDirectory();
    const opfsSink = await OpfsAudioChunkSink.open({
      lectureId: 'lec_nan_opfs',
      directory: fakeOpfs.directory,
    });
    await opfsSink.appendChunk(new Uint8Array([1, 2, 3, 4]));
    await expect(opfsSink.readChunkRange(Number.NaN, 4)).rejects.toThrow(RangeError);
    await expect(opfsSink.readChunkRange(0, Number.NaN)).rejects.toThrow(RangeError);
    await expect(opfsSink.readChunkRange(0, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await opfsSink.finalize();

    const fakeIdb = createFakeIdbChunkStore();
    const idbSink = new IndexedDbAudioChunkSink({
      lectureId: 'lec_nan_idb',
      store: fakeIdb.store,
    });
    await idbSink.appendChunk(new Uint8Array([1, 2, 3, 4]));
    await expect(idbSink.readChunkRange(Number.NaN, 4)).rejects.toThrow(RangeError);
    await expect(idbSink.readChunkRange(0, Number.NaN)).rejects.toThrow(RangeError);
    await expect(idbSink.readChunkRange(0, Number.NEGATIVE_INFINITY)).rejects.toThrow(RangeError);
    await idbSink.finalize();
  });

  it('rejects cleanly and closes IDBDatabase on tx.onabort and synchronous db.transaction throws in BrowserIndexedDbAudioChunkStore', async () => {
    const closeSpy = vi.fn();

    // 1. Transaction abort (e.g. Private Mode QuotaExceededError) must reject and close db once
    const abortingIndexedDb = {
      open() {
        const openReq: Record<string, unknown> = {
          result: {
            objectStoreNames: { contains: () => true },
            close: closeSpy,
            transaction() {
              const tx: Record<string, unknown> = {
                error: new Error('QuotaExceededError: Private mode abort'),
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore() {
                  return {
                    put() {
                      const req: Record<string, unknown> = { onerror: null };
                      queueMicrotask(() => (tx.onabort as (() => void) | null)?.());
                      return req;
                    },
                    get() {
                      const req: Record<string, unknown> = { onsuccess: null, onerror: null };
                      queueMicrotask(() => (tx.onabort as (() => void) | null)?.());
                      return req;
                    },
                    index() {
                      return {
                        openKeyCursor() {
                          const req: Record<string, unknown> = { onsuccess: null, onerror: null };
                          queueMicrotask(() => (tx.onabort as (() => void) | null)?.());
                          return req;
                        },
                      };
                    },
                  };
                },
              };
              return tx;
            },
          },
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => (openReq.onsuccess as (() => void) | null)?.());
        return openReq;
      },
    };

    vi.stubGlobal('indexedDB', abortingIndexedDb);
    vi.stubGlobal('IDBKeyRange', { only: (v: unknown) => v });
    try {
      const store = new BrowserIndexedDbAudioChunkStore('test_abort_db');
      await expect(
        store.putChunk({ lectureId: 'lec_1', seq: 0, startByte: 0, bytes: new Uint8Array([1]) }),
      ).rejects.toThrow(/QuotaExceededError/);
      await expect(store.getChunk('lec_1', 0)).rejects.toThrow(/QuotaExceededError/);
      await expect(store.deleteLecture('lec_1')).rejects.toThrow(/QuotaExceededError/);
      expect(closeSpy).toHaveBeenCalledTimes(3);

      // 2. Synchronous throw from db.transaction() must reject and close db once
      const throwCloseSpy = vi.fn();
      vi.stubGlobal('indexedDB', {
        open() {
          const openReq: Record<string, unknown> = {
            result: {
              objectStoreNames: { contains: () => true },
              close: throwCloseSpy,
              transaction() {
                throw new Error('InvalidStateError: database closing');
              },
            },
            onsuccess: null,
            onerror: null,
          };
          queueMicrotask(() => (openReq.onsuccess as (() => void) | null)?.());
          return openReq;
        },
      });
      await expect(
        store.putChunk({ lectureId: 'lec_1', seq: 0, startByte: 0, bytes: new Uint8Array([1]) }),
      ).rejects.toThrow(/InvalidStateError/);
      expect(throwCloseSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
