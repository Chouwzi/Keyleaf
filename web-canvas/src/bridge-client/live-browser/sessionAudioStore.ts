import {
  downsampleTo16kHz,
  encodePcm16BytesAsWav,
  encodePcm16Wav,
  extractPcm16Mono16kWavData,
  pcm16BytesToFloat32,
} from './pcAudioDsp';

const AUDIO_DB_NAME = 'keyleaf_pc_audio';
const LEGACY_AUDIO_DB_NAME = 'voicenote_pc_audio';
const AUDIO_STORE_NAME = 'lecture_audio';
const SEGMENTS_RECORD_KIND = 'keyleaf_audio_segments_v1';

export interface LectureAudioSegment {
  blob: Blob;
  durationMs: number;
}

interface StoredLectureAudioSegmentsV1 {
  kind: typeof SEGMENTS_RECORD_KIND;
  segments: LectureAudioSegment[];
}

export async function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Response(blob).arrayBuffer();
}

export function mixAudioBufferToMono(audioBuf: AudioBuffer): Float32Array {
  const ch0 = audioBuf.getChannelData(0);
  const mono = new Float32Array(ch0.length);
  if (audioBuf.numberOfChannels > 1) {
    const ch1 = audioBuf.getChannelData(1);
    for (let i = 0; i < mono.length; i += 1) {
      mono[i] = (ch0[i]! + ch1[i]!) * 0.5;
    }
  } else {
    mono.set(ch0);
  }
  return mono;
}

export async function decodeAudioBlobToMono16k(blob: Blob): Promise<Float32Array | null> {
  const Ctor =
    (typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined) ??
    (typeof AudioContext !== 'undefined' ? AudioContext : undefined);

  if (Ctor) {
    const ctx = new Ctor();
    try {
      const arrayBuf = await readBlobArrayBuffer(blob);
      const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
      const mono = mixAudioBufferToMono(audioBuf);
      return downsampleTo16kHz(mono, audioBuf.sampleRate);
    } catch {
      // Fall through to pure-TS PCM16 WAV fallback below
    } finally {
      try {
        await ctx.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  try {
    const raw = new Uint8Array(await readBlobArrayBuffer(blob));
    const pcmBytes = extractPcm16Mono16kWavData(raw);
    if (pcmBytes) {
      return pcm16BytesToFloat32(pcmBytes);
    }
  } catch {
    // Ignore unreadable blob
  }
  return null;
}

function isBlobLike(value: unknown): value is Blob {
  if (value instanceof Blob) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { size?: unknown; arrayBuffer?: unknown };
  return (
    typeof candidate.size === 'number' &&
    Number.isFinite(candidate.size) &&
    candidate.size >= 0 &&
    typeof candidate.arrayBuffer === 'function'
  );
}

function normalizeDurationMs(durationMs: unknown): number {
  return typeof durationMs === 'number' && Number.isFinite(durationMs)
    ? Math.max(0, Math.round(durationMs))
    : 0;
}

function normalizeStoredAudioRecord(raw: unknown): LectureAudioSegment[] {
  if (isBlobLike(raw)) {
    return raw.size > 0 ? [{ blob: raw, durationMs: 0 }] : [];
  }
  if (
    raw &&
    typeof raw === 'object' &&
    (raw as { kind?: unknown }).kind === SEGMENTS_RECORD_KIND &&
    Array.isArray((raw as { segments?: unknown }).segments)
  ) {
    const valid: LectureAudioSegment[] = [];
    for (const entry of (raw as { segments: unknown[] }).segments) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as { blob?: unknown; durationMs?: unknown };
      if (!isBlobLike(candidate.blob) || candidate.blob.size === 0) continue;
      valid.push({
        blob: candidate.blob,
        durationMs: normalizeDurationMs(candidate.durationMs),
      });
    }
    return valid;
  }
  return [];
}

function openAudioDatabase(
  dbName: string = AUDIO_DB_NAME,
  createStore = true,
): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = createStore ? indexedDB.open(dbName, 1) : indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (createStore && !db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          db.createObjectStore(AUDIO_STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!createStore && !db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          db.close();
          resolve(null);
          return;
        }
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function openLegacyAudioDatabaseIfPresent(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      if (!dbs.some((entry) => entry.name === LEGACY_AUDIO_DB_NAME)) {
        return null;
      }
    } catch {
      // Fall through to open check when databases() is unavailable/restricted
    }
  }
  return openAudioDatabase(LEGACY_AUDIO_DB_NAME, false);
}

function readRecordFromDb(db: IDBDatabase, lectureId: string): Promise<unknown> {
  return new Promise<unknown>((resolve) => {
    try {
      const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
      const req = tx.objectStore(AUDIO_STORE_NAME).get(lectureId);
      req.onsuccess = () => {
        db.close();
        resolve(req.result);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

function runAudioStoreMutation(
  db: IDBDatabase,
  mutate: (store: IDBObjectStore) => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      resolve(ok);
    };
    try {
      const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      mutate(tx.objectStore(AUDIO_STORE_NAME));
    } catch {
      finish(false);
    }
  });
}

const memoryAudioSegments = new Map<string, LectureAudioSegment[]>();
const idbFallbackLectures = new Set<string>();
const lectureOpChains = new Map<string, Promise<unknown>>();
const lectureGenerations = new Map<string, number>();

function getLectureGeneration(lectureId: string): number {
  return lectureGenerations.get(lectureId) ?? 0;
}

function enqueueLectureOp<T>(lectureId: string, op: () => Promise<T>): Promise<T> {
  const prev = lectureOpChains.get(lectureId) ?? Promise.resolve();
  const run = prev.then(op);
  const settled = run
    .catch(() => undefined)
    .finally(() => {
      if (lectureOpChains.get(lectureId) === settled) {
        lectureOpChains.delete(lectureId);
      }
    });
  lectureOpChains.set(lectureId, settled);
  return run;
}

function readMemorySegments(lectureId: string): LectureAudioSegment[] {
  const inMemory = memoryAudioSegments.get(lectureId);
  if (!inMemory || inMemory.length === 0) return [];
  const valid = inMemory.filter((seg) => isBlobLike(seg.blob) && seg.blob.size > 0);
  return valid.map((seg) => ({ blob: seg.blob, durationMs: seg.durationMs }));
}

function clearMemoryFallback(lectureId: string): void {
  memoryAudioSegments.delete(lectureId);
  idbFallbackLectures.delete(lectureId);
}

function retainMemoryFallback(lectureId: string, snapshot: LectureAudioSegment[]): void {
  memoryAudioSegments.set(lectureId, snapshot);
  idbFallbackLectures.add(lectureId);
}

async function cleanupDeletedRecordInPrimaryDb(lectureId: string): Promise<void> {
  const cleanupDb = await openAudioDatabase();
  if (!cleanupDb) return;
  await runAudioStoreMutation(cleanupDb, (store) => {
    store.delete(lectureId);
  });
}

async function persistSegmentsIfCurrent(
  lectureId: string,
  segments: LectureAudioSegment[],
  expectedGen: number,
): Promise<boolean> {
  if (getLectureGeneration(lectureId) !== expectedGen) return false;
  const snapshot = segments.slice();
  memoryAudioSegments.set(lectureId, snapshot);

  const db = await openAudioDatabase();
  if (!db) {
    if (getLectureGeneration(lectureId) === expectedGen) {
      retainMemoryFallback(lectureId, snapshot);
    } else {
      clearMemoryFallback(lectureId);
    }
    return false;
  }
  if (getLectureGeneration(lectureId) !== expectedGen) {
    db.close();
    clearMemoryFallback(lectureId);
    return false;
  }

  const ok = await runAudioStoreMutation(db, (store) => {
    store.put({ kind: SEGMENTS_RECORD_KIND, segments: snapshot } satisfies StoredLectureAudioSegmentsV1, lectureId);
  });

  if (getLectureGeneration(lectureId) !== expectedGen) {
    clearMemoryFallback(lectureId);
    await cleanupDeletedRecordInPrimaryDb(lectureId);
    return false;
  }

  if (ok) {
    clearMemoryFallback(lectureId);
    return true;
  }

  retainMemoryFallback(lectureId, snapshot);
  return false;
}

async function readAndMigrateLegacySegments(
  lectureId: string,
  expectedGen: number,
): Promise<LectureAudioSegment[]> {
  const legacyDb = await openLegacyAudioDatabaseIfPresent();
  if (!legacyDb) return [];
  const legacyRaw = await readRecordFromDb(legacyDb, lectureId);
  if (getLectureGeneration(lectureId) !== expectedGen) return [];

  const legacySegments = normalizeStoredAudioRecord(legacyRaw);
  if (legacySegments.length === 0) return [];

  const migrated = await persistSegmentsIfCurrent(lectureId, legacySegments, expectedGen);
  if (migrated && getLectureGeneration(lectureId) === expectedGen) {
    const cleanupLegacyDb = await openLegacyAudioDatabaseIfPresent();
    if (cleanupLegacyDb) {
      await runAudioStoreMutation(cleanupLegacyDb, (store) => {
        store.delete(lectureId);
      });
    }
  }
  return getLectureGeneration(lectureId) === expectedGen ? legacySegments : [];
}

async function readLectureAudioSegmentsUnlocked(lectureId: string): Promise<LectureAudioSegment[]> {
  const expectedGen = getLectureGeneration(lectureId);

  if (idbFallbackLectures.has(lectureId) && memoryAudioSegments.has(lectureId)) {
    const fallback = readMemorySegments(lectureId);
    if (fallback.length > 0) return fallback;
  }

  const db = await openAudioDatabase();
  if (db) {
    const primaryRaw = await readRecordFromDb(db, lectureId);
    if (getLectureGeneration(lectureId) !== expectedGen) return [];
    const primarySegments = normalizeStoredAudioRecord(primaryRaw);
    if (primarySegments.length > 0) {
      return primarySegments;
    }
  }

  const inMemory = readMemorySegments(lectureId);
  if (inMemory.length > 0) return inMemory;

  return readAndMigrateLegacySegments(lectureId, expectedGen);
}

export async function saveLectureAudioSegment(
  lectureId: string,
  segmentIndex: number,
  blob: Blob,
  durationMs: number,
): Promise<void> {
  if (!Number.isInteger(segmentIndex) || segmentIndex < 0) {
    throw new RangeError(`Invalid audio segment index: ${segmentIndex}`);
  }
  if (!isBlobLike(blob) || blob.size === 0) {
    return;
  }

  const expectedGen = getLectureGeneration(lectureId);
  const safeDurationMs = normalizeDurationMs(durationMs);

  await enqueueLectureOp(lectureId, async () => {
    if (getLectureGeneration(lectureId) !== expectedGen) return;
    const existing = await readLectureAudioSegmentsUnlocked(lectureId);
    if (getLectureGeneration(lectureId) !== expectedGen) return;

    const next = existing.slice();
    const targetIndex = Math.min(segmentIndex, next.length);
    next[targetIndex] = { blob, durationMs: safeDurationMs };
    await persistSegmentsIfCurrent(lectureId, next, expectedGen);
  });
}

export async function replaceLectureAudioBlob(lectureId: string, blob: Blob): Promise<void> {
  if (!isBlobLike(blob) || blob.size === 0) {
    await deleteLectureAudio(lectureId);
    return;
  }

  const expectedGen = getLectureGeneration(lectureId);
  await enqueueLectureOp(lectureId, async () => {
    await persistSegmentsIfCurrent(lectureId, [{ blob, durationMs: 0 }], expectedGen);
  });
}

export async function loadLectureAudioSegments(lectureId: string): Promise<LectureAudioSegment[]> {
  return enqueueLectureOp(lectureId, () => readLectureAudioSegmentsUnlocked(lectureId));
}

async function tryConcatPcm16Mono16kWavBlobs(
  segments: readonly LectureAudioSegment[],
): Promise<Blob | null> {
  const pcmPayloads: Uint8Array[] = [];
  for (const seg of segments) {
    try {
      const raw = new Uint8Array(await readBlobArrayBuffer(seg.blob));
      const pcm = extractPcm16Mono16kWavData(raw);
      if (!pcm) return null;
      pcmPayloads.push(pcm);
    } catch {
      return null;
    }
  }
  const stitchedBytes = encodePcm16BytesAsWav(pcmPayloads, 16_000);
  return new Blob([stitchedBytes], { type: 'audio/wav' });
}

export async function stitchAudioSegmentsToWav(
  segments: readonly LectureAudioSegment[],
  decodeToMono16k: (blob: Blob) => Promise<Float32Array | null> = decodeAudioBlobToMono16k,
): Promise<Blob | null> {
  const valid = segments.filter((seg) => isBlobLike(seg.blob) && seg.blob.size > 0);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0]!.blob;

  const directWav = await tryConcatPcm16Mono16kWavBlobs(valid);
  if (directWav) return directWav;

  const decodedChunks: Float32Array[] = [];
  let totalSamples = 0;
  for (const seg of valid) {
    try {
      const samples = await decodeToMono16k(seg.blob);
      if (samples && samples.length > 0) {
        decodedChunks.push(samples);
        totalSamples += samples.length;
      }
    } catch {
      // Continue decoding remaining segments
    }
  }

  if (totalSamples > 0) {
    const combined = new Float32Array(totalSamples);
    let offset = 0;
    for (const chunk of decodedChunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    const wavBytes = encodePcm16Wav(combined, 16_000);
    return new Blob([wavBytes], { type: 'audio/wav' });
  }

  return valid[valid.length - 1]!.blob;
}

export async function loadCombinedLectureAudioBlob(
  lectureId: string,
  decodeToMono16k?: (blob: Blob) => Promise<Float32Array | null>,
): Promise<Blob | null> {
  const segments = await loadLectureAudioSegments(lectureId);
  return stitchAudioSegmentsToWav(segments, decodeToMono16k);
}

export async function truncateLectureAudioSegments(
  lectureId: string,
  keepCount: number,
): Promise<void> {
  const safeKeep = Number.isInteger(keepCount) ? Math.max(0, keepCount) : 0;
  if (safeKeep === 0) {
    await deleteLectureAudio(lectureId);
    return;
  }

  const expectedGen = getLectureGeneration(lectureId);
  await enqueueLectureOp(lectureId, async () => {
    if (getLectureGeneration(lectureId) !== expectedGen) return;
    const existing = await readLectureAudioSegmentsUnlocked(lectureId);
    if (getLectureGeneration(lectureId) !== expectedGen) return;
    if (existing.length <= safeKeep) return;
    await persistSegmentsIfCurrent(lectureId, existing.slice(0, safeKeep), expectedGen);
  });
}

export async function deleteLectureAudio(lectureId: string): Promise<void> {
  lectureGenerations.set(lectureId, getLectureGeneration(lectureId) + 1);
  clearMemoryFallback(lectureId);

  await enqueueLectureOp(lectureId, async () => {
    clearMemoryFallback(lectureId);
    await cleanupDeletedRecordInPrimaryDb(lectureId);
    const legacyDb = await openLegacyAudioDatabaseIfPresent();
    if (legacyDb) {
      await runAudioStoreMutation(legacyDb, (store) => {
        store.delete(lectureId);
      });
    }
  });
}
