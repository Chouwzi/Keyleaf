import type {
  DocumentHistorySource,
  LectureHistoryState,
} from '../documentHistoryTypes';
import type { NoteBlock } from '../types';
import {
  buildScopedLectureDbName,
  ScopedLectureIdbStore,
} from './scopedLectureIdb';

export const DOCUMENT_HISTORY_DB_NAME = 'keyleaf_document_history_v1';
const DOCUMENT_HISTORY_DB_VERSION = 1;
const HISTORY_STORE_NAME = 'history';

export const MAX_UNDO_ENTRIES_PER_LECTURE = 35;
const EDIT_COALESCE_WINDOW_MS = 2500;

export interface DocumentHistoryEntry {
  id: string;
  createdAt: number;
  source: DocumentHistorySource;
  label: string;
  beforeBlocks: NoteBlock[];
  afterBlocks: NoteBlock[];
  /** Optional single modified block id for coalescing continuous manual edits. */
  coalesceBlockId?: string | null;
  /** Optional Ask AI actionId so Ask AI's Undo button survives page reload. */
  qaActionId?: string | null;
}

export interface LectureHistoryRecord {
  lectureId: string;
  undoStack: DocumentHistoryEntry[];
  redoStack: DocumentHistoryEntry[];
  updatedAt: number;
}

export interface DocumentHistoryStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
  clock?: () => number;
}

export function buildScopedHistoryDbName(
  userId: string | null | undefined,
  baseName: string = DOCUMENT_HISTORY_DB_NAME,
): string {
  return buildScopedLectureDbName(userId, baseName);
}

function cloneBlocks(blocks: readonly NoteBlock[]): NoteBlock[] {
  return blocks.map((b) => ({ ...b }));
}

function cloneEntry(entry: DocumentHistoryEntry): DocumentHistoryEntry {
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    source: entry.source,
    label: entry.label,
    beforeBlocks: cloneBlocks(entry.beforeBlocks),
    afterBlocks: cloneBlocks(entry.afterBlocks),
    ...(entry.coalesceBlockId ? { coalesceBlockId: entry.coalesceBlockId } : {}),
    ...(entry.qaActionId ? { qaActionId: entry.qaActionId } : {}),
  };
}

function cloneRecord(rec: LectureHistoryRecord): LectureHistoryRecord {
  return {
    lectureId: rec.lectureId,
    undoStack: rec.undoStack.map(cloneEntry),
    redoStack: rec.redoStack.map(cloneEntry),
    updatedAt: rec.updatedAt,
  };
}

function isValidEntry(raw: unknown): raw is DocumentHistoryEntry {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as DocumentHistoryEntry;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    typeof e.source === 'string' &&
    typeof e.label === 'string' &&
    Array.isArray(e.beforeBlocks) &&
    Array.isArray(e.afterBlocks)
  );
}

function validateHistoryRecord(raw: unknown): LectureHistoryRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as LectureHistoryRecord;
  if (
    typeof rec.lectureId !== 'string' ||
    !Array.isArray(rec.undoStack) ||
    !Array.isArray(rec.redoStack)
  ) {
    return null;
  }
  return {
    lectureId: rec.lectureId,
    undoStack: rec.undoStack.filter(isValidEntry).slice(-MAX_UNDO_ENTRIES_PER_LECTURE),
    redoStack: rec.redoStack.filter(isValidEntry).slice(-MAX_UNDO_ENTRIES_PER_LECTURE),
    updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
  };
}

function areBlockSnapshotsEqual(a: readonly NoteBlock[], b: readonly NoteBlock[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.type !== y.type ||
      x.sortKey !== y.sortKey ||
      x.status !== y.status ||
      x.contentMd !== y.contentMd ||
      x.codeLang !== y.codeLang ||
      x.calloutKind !== y.calloutKind
    ) {
      return false;
    }
  }
  return true;
}

function appendToUndoStack(
  existingStack: readonly DocumentHistoryEntry[],
  candidate: DocumentHistoryEntry,
): DocumentHistoryEntry[] {
  const next = existingStack.map(cloneEntry);
  const top = next[next.length - 1];
  if (
    candidate.source === 'manual_edit' &&
    candidate.coalesceBlockId &&
    top &&
    top.source === 'manual_edit' &&
    top.coalesceBlockId === candidate.coalesceBlockId &&
    !top.qaActionId &&
    candidate.createdAt - top.createdAt <= EDIT_COALESCE_WINDOW_MS
  ) {
    next[next.length - 1] = {
      ...top,
      createdAt: candidate.createdAt,
      label: candidate.label,
      afterBlocks: cloneBlocks(candidate.afterBlocks),
    };
    return next;
  }
  next.push(cloneEntry(candidate));
  if (next.length > MAX_UNDO_ENTRIES_PER_LECTURE) {
    next.splice(0, next.length - MAX_UNDO_ENTRIES_PER_LECTURE);
  }
  return next;
}

/**
 * Account-scoped IndexedDB store holding each lecture's reload-persistent Undo & Redo
 * stacks (manual edits/deletes/creates, Ask AI edits/deletes, polish, style switches).
 * Enforces strict cross-account scope isolation (`scopeEpoch` + Sign-Out purge).
 */
export class DocumentHistoryStore {
  private readonly idb: ScopedLectureIdbStore<LectureHistoryRecord>;
  private readonly clock: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly shadowByLecture = new Map<string, LectureHistoryRecord>();
  private seq = 0;

  constructor(options: DocumentHistoryStoreOptions = {}) {
    this.idb = new ScopedLectureIdbStore<LectureHistoryRecord>({
      baseDbName: options.dbName ?? DOCUMENT_HISTORY_DB_NAME,
      dbVersion: DOCUMENT_HISTORY_DB_VERSION,
      storeName: HISTORY_STORE_NAME,
      useMemoryOnly: options.useMemoryOnly,
      openDatabase: options.openDatabase,
      validate: validateHistoryRecord,
      clone: cloneRecord,
    });
    this.clock = options.clock ?? (() => Date.now());
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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
    this.shadowByLecture.clear();
    this.listeners.clear();
  }

  setUserScope(userId: string | null | undefined): void {
    this.idb.setUserScope(userId);
    this.shadowByLecture.clear();
    this.notify();
  }

  async purgeScope(userId: string | null | undefined): Promise<void> {
    const targetDb = buildScopedHistoryDbName(userId);
    const wasActive = targetDb === this.idb.getActiveDbName();
    if (wasActive) {
      this.shadowByLecture.clear();
    }
    await this.idb.purgeScope(userId);
    this.notify();
  }

  async hydrateAllForCurrentScope(): Promise<LectureHistoryRecord[]> {
    const epoch = this.idb.getScopeEpoch();
    const records = await this.idb.hydrateAllForCurrentScope();
    if (this.idb.getScopeEpoch() !== epoch) return [];
    for (const rec of records) {
      if (!this.shadowByLecture.has(rec.lectureId)) {
        this.shadowByLecture.set(rec.lectureId, cloneRecord(rec));
      }
    }
    this.notify();
    return records;
  }

  getStateSync(lectureId: string): LectureHistoryState {
    const rec = lectureId
      ? (this.shadowByLecture.get(lectureId) ?? this.idb.getSync(lectureId))
      : null;
    const undoStack = rec?.undoStack ?? [];
    const redoStack = rec?.redoStack ?? [];
    return {
      lectureId,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      undoCount: undoStack.length,
      redoCount: redoStack.length,
      lastUndoLabel: undoStack.length > 0 ? undoStack[undoStack.length - 1]!.label : null,
      lastRedoLabel: redoStack.length > 0 ? redoStack[redoStack.length - 1]!.label : null,
    };
  }

  /**
   * Synchronously records a mutation into the optimistic shadow cache (so UI buttons &
   * Ctrl+Z react immediately) and serializes durable IndexedDB persistence on top of any
   * pre-existing persisted history for this lecture.
   */
  recordMutation(params: {
    lectureId: string;
    source: DocumentHistorySource;
    label: string;
    beforeBlocks: readonly NoteBlock[];
    afterBlocks: readonly NoteBlock[];
    coalesceBlockId?: string | null;
    qaActionId?: string | null;
  }): DocumentHistoryEntry | null {
    const { lectureId, source, label } = params;
    if (!lectureId) return null;
    if (areBlockSnapshotsEqual(params.beforeBlocks, params.afterBlocks)) {
      return null;
    }

    const now = this.clock();
    this.seq += 1;
    const candidate: DocumentHistoryEntry = {
      id: `hist_${now}_${this.seq}`,
      createdAt: now,
      source,
      label,
      beforeBlocks: cloneBlocks(params.beforeBlocks),
      afterBlocks: cloneBlocks(params.afterBlocks),
      ...(params.coalesceBlockId ? { coalesceBlockId: params.coalesceBlockId } : {}),
      ...(params.qaActionId ? { qaActionId: params.qaActionId } : {}),
    };

    // Optimistic synchronous cache update for zero-flicker UI
    const currentShadow = this.shadowByLecture.get(lectureId) ?? this.idb.getSync(lectureId);
    const optimisticRecord: LectureHistoryRecord = {
      lectureId,
      undoStack: appendToUndoStack(currentShadow?.undoStack ?? [], candidate),
      redoStack: [],
      updatedAt: now,
    };
    this.shadowByLecture.set(lectureId, optimisticRecord);
    this.notify();

    // Durable serialized IDB write (merges cleanly onto persisted stack if not yet hydrated)
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    void this.idb
      .enqueueOp(lectureId, async () => {
        if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
          return;
        }
        const persisted = await this.idb.loadUnlocked(lectureId, epoch);
        if (this.idb.getScopeEpoch() !== epoch || this.idb.getGeneration(lectureId) !== gen) {
          return;
        }
        const durableRecord: LectureHistoryRecord = {
          lectureId,
          undoStack: appendToUndoStack(persisted?.undoStack ?? [], candidate),
          redoStack: [],
          updatedAt: now,
        };
        await this.idb.persistUnlocked(durableRecord, epoch, gen);
        if (this.idb.getScopeEpoch() === epoch && this.idb.getGeneration(lectureId) === gen) {
          this.shadowByLecture.set(lectureId, cloneRecord(durableRecord));
          this.notify();
        }
      })
      .catch(() => undefined);

    return cloneEntry(candidate);
  }

  async popUndo(
    lectureId: string,
    currentBlocks?: readonly NoteBlock[],
  ): Promise<DocumentHistoryEntry | null> {
    if (!lectureId) return null;
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = (await this.idb.loadUnlocked(lectureId, epoch)) ?? this.shadowByLecture.get(lectureId) ?? null;
      if (!existing || existing.undoStack.length === 0) return null;
      const undoStack = existing.undoStack.map(cloneEntry);
      const redoStack = existing.redoStack.map(cloneEntry);
      const popped = undoStack.pop()!;
      const redoEntry: DocumentHistoryEntry = {
        ...popped,
        afterBlocks: currentBlocks ? cloneBlocks(currentBlocks) : cloneBlocks(popped.afterBlocks),
      };
      redoStack.push(redoEntry);
      if (redoStack.length > MAX_UNDO_ENTRIES_PER_LECTURE) {
        redoStack.splice(0, redoStack.length - MAX_UNDO_ENTRIES_PER_LECTURE);
      }
      const nextRecord: LectureHistoryRecord = {
        lectureId,
        undoStack,
        redoStack,
        updatedAt: this.clock(),
      };
      await this.idb.persistUnlocked(nextRecord, epoch, gen);
      if (this.idb.getScopeEpoch() === epoch && this.idb.getGeneration(lectureId) === gen) {
        this.shadowByLecture.set(lectureId, cloneRecord(nextRecord));
        this.notify();
      }
      return cloneEntry(popped);
    });
  }

  async popRedo(
    lectureId: string,
    currentBlocks?: readonly NoteBlock[],
  ): Promise<DocumentHistoryEntry | null> {
    if (!lectureId) return null;
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = (await this.idb.loadUnlocked(lectureId, epoch)) ?? this.shadowByLecture.get(lectureId) ?? null;
      if (!existing || existing.redoStack.length === 0) return null;
      const undoStack = existing.undoStack.map(cloneEntry);
      const redoStack = existing.redoStack.map(cloneEntry);
      const popped = redoStack.pop()!;
      const undoEntry: DocumentHistoryEntry = {
        ...popped,
        beforeBlocks: currentBlocks ? cloneBlocks(currentBlocks) : cloneBlocks(popped.beforeBlocks),
      };
      undoStack.push(undoEntry);
      if (undoStack.length > MAX_UNDO_ENTRIES_PER_LECTURE) {
        undoStack.splice(0, undoStack.length - MAX_UNDO_ENTRIES_PER_LECTURE);
      }
      const nextRecord: LectureHistoryRecord = {
        lectureId,
        undoStack,
        redoStack,
        updatedAt: this.clock(),
      };
      await this.idb.persistUnlocked(nextRecord, epoch, gen);
      if (this.idb.getScopeEpoch() === epoch && this.idb.getGeneration(lectureId) === gen) {
        this.shadowByLecture.set(lectureId, cloneRecord(nextRecord));
        this.notify();
      }
      return cloneEntry(popped);
    });
  }

  /**
   * Finds and pops a specific Ask AI edit entry by `qaActionId` (even after page reload!).
   * Moves that entry into `redoStack` so clicking Undo in Ask AI restores the pre-edit
   * snapshot cleanly and remains Redo-able.
   */
  async undoByQaActionId(
    lectureId: string,
    actionId: string,
    currentBlocks: readonly NoteBlock[],
  ): Promise<DocumentHistoryEntry | null> {
    if (!lectureId || !actionId) return null;
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = (await this.idb.loadUnlocked(lectureId, epoch)) ?? this.shadowByLecture.get(lectureId) ?? null;
      if (!existing || existing.undoStack.length === 0) return null;
      const idx = existing.undoStack.findIndex((e) => e.qaActionId === actionId);
      if (idx < 0) return null;
      const undoStack = existing.undoStack.map(cloneEntry);
      const redoStack = existing.redoStack.map(cloneEntry);
      const target = undoStack[idx]!;
      undoStack.splice(idx, 1);
      redoStack.push({
        ...target,
        afterBlocks: cloneBlocks(currentBlocks),
      });
      if (redoStack.length > MAX_UNDO_ENTRIES_PER_LECTURE) {
        redoStack.splice(0, redoStack.length - MAX_UNDO_ENTRIES_PER_LECTURE);
      }
      const nextRecord: LectureHistoryRecord = {
        lectureId,
        undoStack,
        redoStack,
        updatedAt: this.clock(),
      };
      await this.idb.persistUnlocked(nextRecord, epoch, gen);
      if (this.idb.getScopeEpoch() === epoch && this.idb.getGeneration(lectureId) === gen) {
        this.shadowByLecture.set(lectureId, cloneRecord(nextRecord));
        this.notify();
      }
      return cloneEntry(target);
    });
  }

  async deleteLecture(lectureId: string): Promise<void> {
    if (!lectureId) return;
    this.shadowByLecture.delete(lectureId);
    await this.idb.deleteRecord(lectureId);
    this.notify();
  }
}
