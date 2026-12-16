import {
  filterPublicTranscriptSegments,
  stitchOverlappingTranscript,
} from './pcAiPipeline';
import {
  buildScopedLectureDbName,
  ScopedLectureIdbStore,
} from './scopedLectureIdb';

export { filterPublicTranscriptSegments };

export const SESSION_TRANSCRIPTS_DB_NAME = 'keyleaf_session_transcripts_v1';
const SESSION_TRANSCRIPTS_DB_VERSION = 1;
const TRANSCRIPTS_STORE_NAME = 'transcripts';
const MAX_SEGMENTS_PER_LECTURE = 800;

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
  return buildScopedLectureDbName(userId, baseName);
}

function cloneSegments(segments: readonly PersistedTranscriptSegment[]): PersistedTranscriptSegment[] {
  return segments.map((s) => ({
    startMs: s.startMs,
    endMs: s.endMs,
    verbatimHeard: s.verbatimHeard,
    ...(s.speaker !== undefined ? { speaker: s.speaker } : {}),
  }));
}

function cloneTranscriptRecord(rec: StoredLectureTranscript): StoredLectureTranscript {
  return {
    lectureId: rec.lectureId,
    segments: cloneSegments(rec.segments),
    updatedAt: rec.updatedAt,
  };
}

function validateTranscriptRecord(raw: unknown): StoredLectureTranscript | null {
  const rec = raw as StoredLectureTranscript | undefined;
  return rec && typeof rec.lectureId === 'string' && Array.isArray(rec.segments) ? rec : null;
}

/**
 * Account-scoped IndexedDB persistence for timestamped `verbatimHeard` transcript segments.
 * Delegates scoped DB lifecycle (`scopeEpoch`, detached op chains, `close()`, Sign-Out purge,
 * and private-browsing memory fallback) to `ScopedLectureIdbStore`.
 */
export class SessionTranscriptStore {
  private readonly idb: ScopedLectureIdbStore<StoredLectureTranscript>;
  private readonly clock: () => number;

  constructor(options: SessionTranscriptStoreOptions = {}) {
    this.idb = new ScopedLectureIdbStore<StoredLectureTranscript>({
      baseDbName: options.dbName ?? SESSION_TRANSCRIPTS_DB_NAME,
      dbVersion: SESSION_TRANSCRIPTS_DB_VERSION,
      storeName: TRANSCRIPTS_STORE_NAME,
      useMemoryOnly: options.useMemoryOnly,
      openDatabase: options.openDatabase,
      validate: validateTranscriptRecord,
      clone: cloneTranscriptRecord,
    });
    this.clock = options.clock ?? (() => Date.now());
  }

  getScopeEpoch(): number {
    return this.idb.getScopeEpoch();
  }

  getUserScope(): string | null {
    return this.idb.getUserScope();
  }

  getActiveDbName(): string {
    return this.idb.getActiveDbName();
  }

  close(): void {
    this.idb.close();
  }

  setUserScope(userId: string | null | undefined): void {
    this.idb.setUserScope(userId);
  }

  purgeScope(userId: string | null | undefined): Promise<void> {
    return this.idb.purgeScope(userId);
  }

  hydrateAllForCurrentScope(): Promise<StoredLectureTranscript[]> {
    return this.idb.hydrateAllForCurrentScope();
  }

  getSegmentsSync(lectureId: string): PersistedTranscriptSegment[] {
    const cached = this.idb.getSync(lectureId);
    return cached ? cached.segments : [];
  }

  async getSegments(lectureId: string): Promise<PersistedTranscriptSegment[]> {
    const epoch = this.idb.getScopeEpoch();
    return this.idb.enqueueOp(lectureId, async () => {
      const loaded = await this.idb.loadUnlocked(lectureId, epoch);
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
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
        return [];
      }
      const existing = (await this.idb.loadUnlocked(lectureId, epoch))?.segments ?? [];
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
        return [];
      }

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
      await this.idb.persistUnlocked(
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

    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
        return [];
      }
      const existing = (await this.idb.loadUnlocked(lectureId, epoch))?.segments ?? [];
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
        return [];
      }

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
      await this.idb.persistUnlocked(
        { lectureId, segments: deduped, updatedAt: this.clock() },
        epoch,
        gen,
      );
      return deduped;
    });
  }

  async removeOverlappingSegments(
    lectureId: string,
    startMs: number,
    endMs: number,
  ): Promise<void> {
    const lo = Math.max(0, Math.min(startMs, endMs));
    const hi = Math.max(startMs, endMs);
    if (lo <= 0 && hi <= 0) return;
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) return;
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      if (!existing || existing.segments.length === 0) return;
      if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) return;
      const kept = existing.segments.filter((seg) => seg.endMs < lo || seg.startMs > hi);
      if (kept.length === existing.segments.length) return;
      await this.idb.persistUnlocked(
        { lectureId, segments: kept, updatedAt: this.clock() },
        epoch,
        gen,
      );
    });
  }

  deleteLecture(lectureId: string): Promise<void> {
    return this.idb.deleteRecord(lectureId);
  }
}
