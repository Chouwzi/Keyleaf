import { stitchOverlappingTranscript } from './pcAiPipeline';

export const SESSION_TRANSCRIPTS_DB_NAME = 'keyleaf_session_transcripts_v1';
const SESSION_TRANSCRIPTS_DB_VERSION = 1;
const TRANSCRIPTS_STORE_NAME = 'transcripts';
const MAX_SEGMENTS_PER_LECTURE = 800;
const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;

export interface PersistedTranscriptSegment {
  startMs: number;
  endMs: number;
  verbatimHeard: string;
  speaker?: string | null;
}

export interface StoredLectureTranscript {
  lectureId: string;
  segments: PersistedTranscriptSegment[];
  updatedAt: number;
}

export interface SessionTranscriptStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
  clock?: () => number;
}

export function buildScopedTranscriptDbName(
  userId: string | null | undefined,
  baseName: string = SESSION_TRANSCRIPTS_DB_NAME,
): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return baseName;
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `${baseName}__u_${safe}` : baseName;
}

function openTranscriptDatabase(dbName: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, SESSION_TRANSCRIPTS_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TRANSCRIPTS_STORE_NAME)) {
          db.createObjectStore(TRANSCRIPTS_STORE_NAME, { keyPath: 'lectureId' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TRANSCRIPTS_STORE_NAME)) {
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

function readTranscriptFromDb(
  db: IDBDatabase,
  lectureId: string,
  onClosed?: (closed: IDBDatabase) => void,
): Promise<StoredLectureTranscript | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: StoredLectureTranscript | null) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      onClosed?.(db);
      resolve(val);
    };
    try {
      const tx = db.transaction(TRANSCRIPTS_STORE_NAME, 'readonly');
      const req = tx.objectStore(TRANSCRIPTS_STORE_NAME).get(lectureId);
      req.onsuccess = () => {
        const raw = req.result as StoredLectureTranscript | undefined;
        finish(raw && Array.isArray(raw.segments) ? raw : null);
      };
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function runTranscriptMutation(
  db: IDBDatabase,
  mutate: (store: IDBObjectStore) => void,
  onClosed?: (closed: IDBDatabase) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      onClosed?.(db);
      resolve(ok);
    };
    try {
      const tx = db.transaction(TRANSCRIPTS_STORE_NAME, 'readwrite');
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      mutate(tx.objectStore(TRANSCRIPTS_STORE_NAME));
    } catch {
      finish(false);
    }
  });
}

function cloneSegments(segments: readonly PersistedTranscriptSegment[]): PersistedTranscriptSegment[] {
  return segments.map((s) => ({
    startMs: s.startMs,
    endMs: s.endMs,
    verbatimHeard: s.verbatimHeard,
    ...(s.speaker !== undefined ? { speaker: s.speaker } : {}),
  }));
}

/**
 * Account-scoped IndexedDB persistence for timestamped `verbatimHeard` transcript segments.
 * Mirrors `StudioArtifactsStore` isolation (`scopeEpoch`, detached op chains, `close()`,
 * and seamless private-browsing memory fallback).
 */
export class SessionTranscriptStore {
  private readonly baseDbName: string;
  private activeDbName: string;
  private activeUserScope: string | null = null;
  private scopeEpoch = 0;
  private readonly useMemoryOnly: boolean;
  private readonly openDatabaseImpl: (dbName: string) => Promise<IDBDatabase | null>;
  private readonly clock: () => number;
  private readonly openDbs = new Set<IDBDatabase>();
  private readonly memoryByLecture = new Map<string, StoredLectureTranscript>();
  private readonly fallbackLectures = new Set<string>();
  private opChains = new Map<string, Promise<unknown>>();
  private readonly lectureGenerations = new Map<string, number>();

  constructor(options: SessionTranscriptStoreOptions = {}) {
    this.baseDbName = options.dbName ?? SESSION_TRANSCRIPTS_DB_NAME;
    this.activeDbName = this.baseDbName;
    this.useMemoryOnly = options.useMemoryOnly === true;
    this.openDatabaseImpl = options.openDatabase ?? openTranscriptDatabase;
    this.clock = options.clock ?? (() => Date.now());
  }

  getScopeEpoch(): number {
    return this.scopeEpoch;
  }

  getUserScope(): string | null {
    return this.activeUserScope;
  }

  getActiveDbName(): string {
    return this.activeDbName;
  }

  close(): void {
    for (const db of this.openDbs) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
    this.openDbs.clear();
  }

  setUserScope(userId: string | null | undefined): void {
    const normalized = typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : null;
    this.scopeEpoch += 1;
    this.activeUserScope = normalized;
    this.activeDbName = buildScopedTranscriptDbName(normalized, this.baseDbName);
    this.opChains = new Map();
    this.close();
    this.memoryByLecture.clear();
    this.fallbackLectures.clear();
    this.lectureGenerations.clear();
  }

  getSegmentsSync(lectureId: string): PersistedTranscriptSegment[] {
    const cached = this.memoryByLecture.get(lectureId);
    return cached ? cloneSegments(cached.segments) : [];
  }

  private getGeneration(lectureId: string): number {
    return this.lectureGenerations.get(lectureId) ?? 0;
  }

  private enqueueOp<T>(lectureId: string, op: () => Promise<T>): Promise<T> {
    const chainMap = this.opChains;
    const prev = chainMap.get(lectureId) ?? Promise.resolve();
    const run = prev.then(op);
    const settled = run
      .catch(() => undefined)
      .finally(() => {
        if (chainMap.get(lectureId) === settled) {
          chainMap.delete(lectureId);
        }
      });
    chainMap.set(lectureId, settled);
    return run;
  }

  private async openScopedDatabase(
    targetDbName: string,
    expectedEpoch: number,
  ): Promise<IDBDatabase | null> {
    if (this.useMemoryOnly || this.scopeEpoch !== expectedEpoch) return null;
    const db = await this.openDatabaseImpl(targetDbName);
    if (!db) return null;
    if (this.scopeEpoch !== expectedEpoch) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      return null;
    }
    this.openDbs.add(db);
    return db;
  }

  private async loadUnlocked(
    lectureId: string,
    expectedEpoch: number,
  ): Promise<StoredLectureTranscript | null> {
    if (this.scopeEpoch !== expectedEpoch) return null;
    const cached = this.memoryByLecture.get(lectureId);
    if (cached && (this.useMemoryOnly || this.fallbackLectures.has(lectureId))) {
      return { ...cached, segments: cloneSegments(cached.segments) };
    }
    if (cached) {
      return { ...cached, segments: cloneSegments(cached.segments) };
    }
    const db = await this.openScopedDatabase(this.activeDbName, expectedEpoch);
    if (!db) return null;
    const record = await readTranscriptFromDb(db, lectureId, (closed) => this.openDbs.delete(closed));
    if (this.scopeEpoch !== expectedEpoch) return null;
    if (record) {
      const copy: StoredLectureTranscript = {
        lectureId,
        segments: cloneSegments(record.segments),
        updatedAt: record.updatedAt,
      };
      this.memoryByLecture.set(lectureId, copy);
      return { ...copy, segments: cloneSegments(copy.segments) };
    }
    return null;
  }

  private async persistUnlocked(
    record: StoredLectureTranscript,
    expectedEpoch: number,
    expectedGen: number,
  ): Promise<boolean> {
    if (this.scopeEpoch !== expectedEpoch || this.getGeneration(record.lectureId) !== expectedGen) {
      return false;
    }
    const snapshot: StoredLectureTranscript = {
      lectureId: record.lectureId,
      segments: cloneSegments(record.segments),
      updatedAt: record.updatedAt,
    };
    this.memoryByLecture.set(record.lectureId, snapshot);

    if (this.useMemoryOnly) return true;

    const db = await this.openScopedDatabase(this.activeDbName, expectedEpoch);
    if (!db) {
      if (this.scopeEpoch === expectedEpoch && this.getGeneration(record.lectureId) === expectedGen) {
        this.fallbackLectures.add(record.lectureId);
      }
      return false;
    }
    if (this.scopeEpoch !== expectedEpoch || this.getGeneration(record.lectureId) !== expectedGen) {
      try {
        db.close();
      } catch {
        // Ignore
      }
      this.openDbs.delete(db);
      return false;
    }

    const ok = await runTranscriptMutation(
      db,
      (store) => {
        store.put(snapshot);
      },
      (closed) => this.openDbs.delete(closed),
    );
    if (this.scopeEpoch !== expectedEpoch || this.getGeneration(record.lectureId) !== expectedGen) {
      return false;
    }
    if (ok) {
      this.fallbackLectures.delete(record.lectureId);
      return true;
    }
    this.fallbackLectures.add(record.lectureId);
    return false;
  }

  async getSegments(lectureId: string): Promise<PersistedTranscriptSegment[]> {
    const epoch = this.scopeEpoch;
    return this.enqueueOp(lectureId, async () => {
      const loaded = await this.loadUnlocked(lectureId, epoch);
      return loaded ? loaded.segments : [];
    });
  }

  async appendSegment(
    lectureId: string,
    segment: PersistedTranscriptSegment,
  ): Promise<PersistedTranscriptSegment[]> {
    const cleaned = segment.verbatimHeard.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2) {
      return this.getSegmentsSync(lectureId);
    }
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    return this.enqueueOp(lectureId, async () => {
      if (this.scopeEpoch !== epoch || this.getGeneration(lectureId) !== gen) return [];
      const existing = (await this.loadUnlocked(lectureId, epoch))?.segments ?? [];
      if (this.scopeEpoch !== epoch || this.getGeneration(lectureId) !== gen) return [];

      let textToStore = cleaned;
      if (existing.length > 0) {
        const prev = existing[existing.length - 1]!;
        if (segment.startMs <= prev.endMs + 1200 && segment.startMs >= prev.startMs) {
          const deduped = stitchOverlappingTranscript(prev.verbatimHeard, cleaned);
          if (!deduped) return existing;
          textToStore = deduped;
        }
      }
      const safeStart = Math.max(0, Math.round(segment.startMs));
      const safeEnd = Math.max(safeStart, Math.round(segment.endMs));
      const next = [
        ...existing,
        {
          startMs: safeStart,
          endMs: safeEnd,
          verbatimHeard: textToStore,
          ...(segment.speaker ? { speaker: segment.speaker } : {}),
        },
      ];
      if (next.length > MAX_SEGMENTS_PER_LECTURE) {
        next.splice(0, next.length - MAX_SEGMENTS_PER_LECTURE);
      }
      await this.persistUnlocked(
        { lectureId, segments: next, updatedAt: this.clock() },
        epoch,
        gen,
      );
      return next;
    });
  }

  async insertSegmentsSorted(
    lectureId: string,
    incoming: readonly PersistedTranscriptSegment[],
  ): Promise<PersistedTranscriptSegment[]> {
    const valid = incoming
      .map((s) => ({
        startMs: Math.max(0, Math.round(s.startMs)),
        endMs: Math.max(Math.max(0, Math.round(s.startMs)), Math.round(s.endMs)),
        verbatimHeard: s.verbatimHeard.replace(/\s+/g, ' ').trim(),
        ...(s.speaker ? { speaker: s.speaker } : {}),
      }))
      .filter((s) => s.verbatimHeard.length >= 2);
    if (valid.length === 0) return this.getSegments(lectureId);

    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    return this.enqueueOp(lectureId, async () => {
      if (this.scopeEpoch !== epoch || this.getGeneration(lectureId) !== gen) return [];
      const existing = (await this.loadUnlocked(lectureId, epoch))?.segments ?? [];
      if (this.scopeEpoch !== epoch || this.getGeneration(lectureId) !== gen) return [];

      const merged = [...existing, ...valid].sort(
        (a, b) => a.startMs - b.startMs || a.endMs - b.endMs,
      );
      const deduped: PersistedTranscriptSegment[] = [];
      for (const seg of merged) {
        const prev = deduped[deduped.length - 1];
        if (
          prev &&
          prev.startMs === seg.startMs &&
          prev.endMs === seg.endMs &&
          prev.verbatimHeard.toLowerCase() === seg.verbatimHeard.toLowerCase()
        ) {
          continue;
        }
        deduped.push(seg);
      }
      if (deduped.length > MAX_SEGMENTS_PER_LECTURE) {
        deduped.splice(0, deduped.length - MAX_SEGMENTS_PER_LECTURE);
      }
      await this.persistUnlocked(
        { lectureId, segments: deduped, updatedAt: this.clock() },
        epoch,
        gen,
      );
      return deduped;
    });
  }

  async deleteLecture(lectureId: string): Promise<void> {
    const epoch = this.scopeEpoch;
    this.lectureGenerations.set(lectureId, this.getGeneration(lectureId) + 1);
    this.memoryByLecture.delete(lectureId);
    this.fallbackLectures.delete(lectureId);
    await this.enqueueOp(lectureId, async () => {
      if (this.scopeEpoch !== epoch || this.useMemoryOnly) return;
      const db = await this.openScopedDatabase(this.activeDbName, epoch);
      if (!db) return;
      await runTranscriptMutation(
        db,
        (store) => {
          store.delete(lectureId);
        },
        (closed) => this.openDbs.delete(closed),
      );
    });
  }
}
