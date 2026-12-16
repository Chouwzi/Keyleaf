import type { NoteBlock, NoteSummaryStyle } from '../types';

export const CANONICAL_SNAPSHOTS_DB_NAME = 'keyleaf_canonical_snapshots_v1';
const CANONICAL_SNAPSHOTS_DB_VERSION = 1;
const SNAPSHOTS_STORE_NAME = 'snapshots';
const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;

export type UserEditOrigin = 'created_by_user' | 'edited_from_ai';

export interface CachedStyleView {
  style: NoteSummaryStyle;
  sourceSignature: string;
  blocks: NoteBlock[];
  updatedAt: number;
  userLockedPreservedCount: number;
}

export interface LateRecoveryRefreshState {
  count: number;
  rangeLabel: string | null;
  updatedAt: number;
}

export interface LectureCanonicalSnapshotRecord {
  lectureId: string;
  activeStyle: NoteSummaryStyle | null;
  canonicalBlocks: NoteBlock[];
  sourceSignature: string;
  userEditOriginMap: Record<string, UserEditOrigin>;
  styleViews: Partial<Record<NoteSummaryStyle, CachedStyleView>>;
  lateRecoveryRefresh: LateRecoveryRefreshState | null;
  updatedAt: number;
}

export interface CanonicalSnapshotStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
  clock?: () => number;
}

export function isCompressedSummaryStyle(style: NoteSummaryStyle): boolean {
  return style === 'concise' || style === 'meeting';
}

export function buildScopedSnapshotDbName(
  userId: string | null | undefined,
  baseName: string = CANONICAL_SNAPSHOTS_DB_NAME,
): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return baseName;
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `${baseName}__u_${safe}` : baseName;
}

/**
 * Deterministic FNV-1a 64-bit hex fingerprint over canonical blocks + transcript count + language
 * + custom instruction so per-style IDB view cache hits are 0ms and auto-invalidate on edits/backfill.
 */
export function computeCanonicalSourceSignature(
  blocks: readonly NoteBlock[],
  options: {
    transcriptSegmentCount?: number;
    noteLanguage?: string;
    customPrompt?: string;
  } = {},
): string {
  const active = blocks
    .filter((b) => b.status !== 'retracted')
    .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const mix = (str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code + ((i + 1) & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };

  mix(`n=${active.length}|t=${options.transcriptSegmentCount ?? 0}|l=${options.noteLanguage ?? 'auto'}|c=${options.customPrompt ?? ''}`);
  for (const b of active) {
    mix(`\u001f${b.id}|${b.type}|${b.sortKey}|${b.audioStartMs}|${b.status}|${b.contentMd}`);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

/**
 * Secondary-device honesty rule (zero contracts/ breakage):
 * When a synced secondary device has no local Canonical Capture Snapshot,
 * forward compression (`Auto/Study -> Brief/Meeting`) is allowed (caching pre-compression
 * blocks locally), whereas hallucinated expansion (`Brief -> Study/Auto` or `Meeting -> Study`)
 * is honestly refused so Keyleaf never invents missing details.
 */
export function canSwitchStyleWithoutSnapshot(
  fromStyle: NoteSummaryStyle,
  toStyle: NoteSummaryStyle,
): { allowed: true } | { allowed: false; reason: 'cannot_expand_compressed_without_snapshot' } {
  if (fromStyle === toStyle) return { allowed: true };
  if (fromStyle === 'concise' && (toStyle === 'study' || toStyle === 'auto' || toStyle === 'meeting')) {
    return { allowed: false, reason: 'cannot_expand_compressed_without_snapshot' };
  }
  if (fromStyle === 'meeting' && (toStyle === 'study' || toStyle === 'auto')) {
    return { allowed: false, reason: 'cannot_expand_compressed_without_snapshot' };
  }
  return { allowed: true };
}

/**
 * Preserves user-created notes (`created_by_user`) and user-locked edits across style switches
 * without losing brand-new manual additions or overwriting user-locked blocks.
 */
export function reconcileUserEditsAcrossStyleSwitch(
  targetBlocks: readonly NoteBlock[],
  currentBlocks: readonly NoteBlock[],
  userEditOriginMap: Readonly<Record<string, UserEditOrigin>>,
  protectedBlockIds?: ReadonlySet<string>,
): { blocks: NoteBlock[]; preservedUserEditCount: number } {
  const result = targetBlocks.map((b) => ({ ...b }));
  const targetById = new Map<string, number>();
  result.forEach((b, idx) => targetById.set(b.id, idx));

  let preservedUserEditCount = 0;

  for (const cur of currentBlocks) {
    if (cur.status === 'retracted') continue;
    const origin = userEditOriginMap[cur.id];
    const isCreatedByUser = origin === 'created_by_user';
    const isLocked = cur.status === 'user_locked';
    const isProtected = protectedBlockIds?.has(cur.id) === true;
    if (!isCreatedByUser && !isLocked && !isProtected) continue;

    const existingIdx = targetById.get(cur.id);
    if (existingIdx !== undefined) {
      const target = result[existingIdx]!;
      if ((isLocked || isProtected) && target.contentMd !== cur.contentMd) {
        result[existingIdx] = { ...cur };
        if (isLocked || isCreatedByUser) preservedUserEditCount += 1;
      } else if (isLocked) {
        preservedUserEditCount += 1;
      }
      continue;
    }

    // Carry brand-new user notes, private protected blocks, and standalone user_locked blocks
    // across style switches so manual/private notes are never silently dropped.
    if (isProtected || isCreatedByUser || (isLocked && origin !== 'edited_from_ai')) {
      result.push({ ...cur });
      targetById.set(cur.id, result.length - 1);
      if (isCreatedByUser || isLocked) preservedUserEditCount += 1;
    }
  }

  result.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  return { blocks: result, preservedUserEditCount };
}

function cloneBlocks(blocks: readonly NoteBlock[]): NoteBlock[] {
  return blocks.map((b) => ({ ...b }));
}

function cloneRecord(rec: LectureCanonicalSnapshotRecord): LectureCanonicalSnapshotRecord {
  const styleViews: Partial<Record<NoteSummaryStyle, CachedStyleView>> = {};
  for (const key of Object.keys(rec.styleViews) as NoteSummaryStyle[]) {
    const view = rec.styleViews[key];
    if (view) {
      styleViews[key] = {
        ...view,
        blocks: cloneBlocks(view.blocks),
      };
    }
  }
  return {
    lectureId: rec.lectureId,
    activeStyle: rec.activeStyle,
    canonicalBlocks: cloneBlocks(rec.canonicalBlocks),
    sourceSignature: rec.sourceSignature,
    userEditOriginMap: { ...rec.userEditOriginMap },
    styleViews,
    lateRecoveryRefresh: rec.lateRecoveryRefresh ? { ...rec.lateRecoveryRefresh } : null,
    updatedAt: rec.updatedAt,
  };
}

function openSnapshotDatabase(dbName: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, CANONICAL_SNAPSHOTS_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SNAPSHOTS_STORE_NAME)) {
          db.createObjectStore(SNAPSHOTS_STORE_NAME, { keyPath: 'lectureId' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SNAPSHOTS_STORE_NAME)) {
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

function readSnapshotFromDb(
  db: IDBDatabase,
  lectureId: string,
  onClosed?: (closed: IDBDatabase) => void,
): Promise<LectureCanonicalSnapshotRecord | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: LectureCanonicalSnapshotRecord | null) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore
      }
      onClosed?.(db);
      resolve(val);
    };
    try {
      const tx = db.transaction(SNAPSHOTS_STORE_NAME, 'readonly');
      const req = tx.objectStore(SNAPSHOTS_STORE_NAME).get(lectureId);
      req.onsuccess = () => {
        const raw = req.result as LectureCanonicalSnapshotRecord | undefined;
        finish(raw && Array.isArray(raw.canonicalBlocks) ? raw : null);
      };
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function runSnapshotMutation(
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
        // Ignore
      }
      onClosed?.(db);
      resolve(ok);
    };
    try {
      const tx = db.transaction(SNAPSHOTS_STORE_NAME, 'readwrite');
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      mutate(tx.objectStore(SNAPSHOTS_STORE_NAME));
    } catch {
      finish(false);
    }
  });
}

/**
 * Account-scoped IndexedDB store holding each lecture's lossless Canonical Capture Snapshot,
 * per-style cached `NoteBlock[]` views (0ms lossless `Study <-> Key Brief` toggling),
 * `userEditOriginMap`, and late-recovery compressed-view refresh state.
 */
export class CanonicalSnapshotStore {
  private readonly baseDbName: string;
  private activeDbName: string;
  private activeUserScope: string | null = null;
  private scopeEpoch = 0;
  private readonly useMemoryOnly: boolean;
  private readonly openDatabaseImpl: (dbName: string) => Promise<IDBDatabase | null>;
  private readonly clock: () => number;
  private readonly openDbs = new Set<IDBDatabase>();
  private readonly memoryByLecture = new Map<string, LectureCanonicalSnapshotRecord>();
  private readonly fallbackLectures = new Set<string>();
  private opChains = new Map<string, Promise<unknown>>();
  private readonly lectureGenerations = new Map<string, number>();

  constructor(options: CanonicalSnapshotStoreOptions = {}) {
    this.baseDbName = options.dbName ?? CANONICAL_SNAPSHOTS_DB_NAME;
    this.activeDbName = this.baseDbName;
    this.useMemoryOnly = options.useMemoryOnly === true;
    this.openDatabaseImpl = options.openDatabase ?? openSnapshotDatabase;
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
        // Ignore
      }
    }
    this.openDbs.clear();
  }

  setUserScope(userId: string | null | undefined): void {
    const normalized = typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : null;
    this.scopeEpoch += 1;
    this.activeUserScope = normalized;
    this.activeDbName = buildScopedSnapshotDbName(normalized, this.baseDbName);
    this.opChains = new Map();
    this.close();
    this.memoryByLecture.clear();
    this.fallbackLectures.clear();
    this.lectureGenerations.clear();
  }

  getRecordSync(lectureId: string): LectureCanonicalSnapshotRecord | null {
    const cached = this.memoryByLecture.get(lectureId);
    return cached ? cloneRecord(cached) : null;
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
        // Ignore
      }
      return null;
    }
    this.openDbs.add(db);
    return db;
  }

  private async loadUnlocked(
    lectureId: string,
    expectedEpoch: number,
  ): Promise<LectureCanonicalSnapshotRecord | null> {
    if (this.scopeEpoch !== expectedEpoch) return null;
    const cached = this.memoryByLecture.get(lectureId);
    if (cached) return cloneRecord(cached);
    const db = await this.openScopedDatabase(this.activeDbName, expectedEpoch);
    if (!db) return null;
    const record = await readSnapshotFromDb(db, lectureId, (closed) => this.openDbs.delete(closed));
    if (this.scopeEpoch !== expectedEpoch) return null;
    if (record) {
      const cloned = cloneRecord(record);
      this.memoryByLecture.set(lectureId, cloned);
      return cloneRecord(cloned);
    }
    return null;
  }

  private async persistUnlocked(
    record: LectureCanonicalSnapshotRecord,
    expectedEpoch: number,
    expectedGen: number,
  ): Promise<boolean> {
    if (this.scopeEpoch !== expectedEpoch || this.getGeneration(record.lectureId) !== expectedGen) {
      return false;
    }
    const copy = cloneRecord(record);
    this.memoryByLecture.set(record.lectureId, copy);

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

    const ok = await runSnapshotMutation(
      db,
      (store) => {
        store.put(copy);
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

  async getRecord(lectureId: string): Promise<LectureCanonicalSnapshotRecord | null> {
    const epoch = this.scopeEpoch;
    return this.enqueueOp(lectureId, () => this.loadUnlocked(lectureId, epoch));
  }

  /**
   * Captures the lossless chronological snapshot before first compression/style-switch.
   * Never overwrites an existing canonical snapshot unless `forceReplace` is true
   * (e.g., resuming live recording or rebuilding from audio).
   */
  async ensureCanonicalSnapshot(
    lectureId: string,
    blocks: readonly NoteBlock[],
    options: {
      activeStyle?: NoteSummaryStyle;
      transcriptSegmentCount?: number;
      noteLanguage?: string;
      customPrompt?: string;
      forceReplace?: boolean;
    } = {},
  ): Promise<LectureCanonicalSnapshotRecord> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    return this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      const activeBlocks = blocks.filter((b) => b.status !== 'retracted');
      const nextSig = computeCanonicalSourceSignature(activeBlocks, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });

      if (existing && existing.canonicalBlocks.length > 0 && !options.forceReplace) {
        if (options.activeStyle && existing.activeStyle !== options.activeStyle) {
          existing.activeStyle = options.activeStyle;
          existing.updatedAt = this.clock();
          await this.persistUnlocked(existing, epoch, gen);
        }
        return existing;
      }

      const record: LectureCanonicalSnapshotRecord = {
        lectureId,
        activeStyle: options.activeStyle ?? existing?.activeStyle ?? 'auto',
        canonicalBlocks: cloneBlocks(activeBlocks),
        sourceSignature: nextSig,
        userEditOriginMap: { ...(existing?.userEditOriginMap ?? {}) },
        styleViews: options.forceReplace ? {} : { ...(existing?.styleViews ?? {}) },
        lateRecoveryRefresh: options.forceReplace ? null : (existing?.lateRecoveryRefresh ?? null),
        updatedAt: this.clock(),
      };
      await this.persistUnlocked(record, epoch, gen);
      return cloneRecord(record);
    });
  }

  async setActiveStyle(lectureId: string, style: NoteSummaryStyle): Promise<void> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    await this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      const next: LectureCanonicalSnapshotRecord = existing
        ? { ...existing, activeStyle: style, updatedAt: this.clock() }
        : {
            lectureId,
            activeStyle: style,
            canonicalBlocks: [],
            sourceSignature: '',
            userEditOriginMap: {},
            styleViews: {},
            lateRecoveryRefresh: null,
            updatedAt: this.clock(),
          };
      await this.persistUnlocked(next, epoch, gen);
    });
  }

  async recordUserEditOrigin(
    lectureId: string,
    blockId: string,
    origin: UserEditOrigin,
  ): Promise<void> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    await this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      const next: LectureCanonicalSnapshotRecord = existing
        ? {
            ...existing,
            userEditOriginMap: {
              ...existing.userEditOriginMap,
              [blockId]: existing.userEditOriginMap[blockId] ?? origin,
            },
            updatedAt: this.clock(),
          }
        : {
            lectureId,
            activeStyle: null,
            canonicalBlocks: [],
            sourceSignature: '',
            userEditOriginMap: { [blockId]: origin },
            styleViews: {},
            lateRecoveryRefresh: null,
            updatedAt: this.clock(),
          };
      await this.persistUnlocked(next, epoch, gen);
    });
  }

  async getCachedStyleView(
    lectureId: string,
    style: NoteSummaryStyle,
    expectedSourceSignature?: string,
  ): Promise<CachedStyleView | null> {
    const rec = await this.getRecord(lectureId);
    if (!rec) return null;
    const view = rec.styleViews[style];
    if (!view) return null;
    const targetSig = expectedSourceSignature ?? rec.sourceSignature;
    if (targetSig && view.sourceSignature !== targetSig) return null;
    return { ...view, blocks: cloneBlocks(view.blocks) };
  }

  async saveStyleView(
    lectureId: string,
    view: Omit<CachedStyleView, 'updatedAt'> & { updatedAt?: number },
  ): Promise<void> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    await this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      const now = view.updatedAt ?? this.clock();
      const nextView: CachedStyleView = {
        style: view.style,
        sourceSignature: view.sourceSignature,
        blocks: cloneBlocks(view.blocks),
        updatedAt: now,
        userLockedPreservedCount: view.userLockedPreservedCount,
      };
      const next: LectureCanonicalSnapshotRecord = existing
        ? {
            ...existing,
            activeStyle: view.style,
            styleViews: {
              ...existing.styleViews,
              [view.style]: nextView,
            },
            lateRecoveryRefresh:
              isCompressedSummaryStyle(view.style) &&
              existing.sourceSignature === view.sourceSignature
                ? null
                : existing.lateRecoveryRefresh,
            updatedAt: now,
          }
        : {
            lectureId,
            activeStyle: view.style,
            canonicalBlocks: [],
            sourceSignature: view.sourceSignature,
            userEditOriginMap: {},
            styleViews: { [view.style]: nextView },
            lateRecoveryRefresh: null,
            updatedAt: now,
          };
      await this.persistUnlocked(next, epoch, gen);
    });
  }

  /**
   * Late audio-recovery integration hook (ready for PR 1 `onRecoveryResolved`):
   * Splices recovered chronological blocks into the Canonical Capture Snapshot,
   * invalidates stale cached style views, and records the calm refresh-chip badge
   * whenever the user is currently viewing a compressed/reordered style (`concise` / `meeting`).
   */
  async recordLateBackfillIntoSnapshot(
    lectureId: string,
    recoveredBlocks: readonly NoteBlock[],
    options: {
      retractedBookmarkIds?: readonly string[];
      rangeLabel?: string | null;
      clipCount?: number;
      transcriptSegmentCount?: number;
      noteLanguage?: string;
      customPrompt?: string;
    } = {},
  ): Promise<LectureCanonicalSnapshotRecord | null> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    return this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      if (!existing) return null;

      const retractedSet = new Set(options.retractedBookmarkIds ?? []);
      const byId = new Map<string, NoteBlock>();
      for (const b of existing.canonicalBlocks) {
        if (!retractedSet.has(b.id) && b.status !== 'retracted') {
          byId.set(b.id, { ...b });
        }
      }
      for (const rec of recoveredBlocks) {
        if (rec.status !== 'retracted') {
          byId.set(rec.id, { ...rec });
        }
      }
      const merged = [...byId.values()].sort((a, b) =>
        a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0,
      );
      const nextSig = computeCanonicalSourceSignature(merged, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });

      const addCount = Math.max(0, options.clipCount ?? (recoveredBlocks.length > 0 ? 1 : 0));
      const prevCount = existing.lateRecoveryRefresh?.count ?? 0;
      const isCompressed =
        existing.activeStyle !== null && isCompressedSummaryStyle(existing.activeStyle);
      const nextRefresh: LateRecoveryRefreshState | null = !isCompressed
        ? null
        : recoveredBlocks.length > 0 && addCount > 0
          ? {
              count: prevCount + addCount,
              rangeLabel: options.rangeLabel ?? existing.lateRecoveryRefresh?.rangeLabel ?? null,
              updatedAt: this.clock(),
            }
          : existing.lateRecoveryRefresh;

      const updated: LectureCanonicalSnapshotRecord = {
        ...existing,
        canonicalBlocks: merged,
        sourceSignature: nextSig,
        // Invalidate cached views because canonical source changed
        styleViews: {},
        lateRecoveryRefresh: nextRefresh,
        updatedAt: this.clock(),
      };
      await this.persistUnlocked(updated, epoch, gen);
      return cloneRecord(updated);
    });
  }

  async clearLateRecoveryRefresh(lectureId: string): Promise<void> {
    const epoch = this.scopeEpoch;
    const gen = this.getGeneration(lectureId);
    await this.enqueueOp(lectureId, async () => {
      const existing = await this.loadUnlocked(lectureId, epoch);
      if (!existing || !existing.lateRecoveryRefresh) return;
      await this.persistUnlocked(
        { ...existing, lateRecoveryRefresh: null, updatedAt: this.clock() },
        epoch,
        gen,
      );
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
      await runSnapshotMutation(
        db,
        (store) => {
          store.delete(lectureId);
        },
        (closed) => this.openDbs.delete(closed),
      );
    });
  }
}
