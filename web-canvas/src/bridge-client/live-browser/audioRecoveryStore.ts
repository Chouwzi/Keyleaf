import {
  isActionableRecoveryState,
  type AudioRecoveryFailureCategory,
  type AudioRecoveryState,
  type AudioRecoveryView,
} from '../../shared/audioRecoveryTypes';

export const AUDIO_RECOVERY_DB_NAME = 'keyleaf_audio_recovery_v1';
const AUDIO_RECOVERY_DB_VERSION = 1;
const META_STORE_NAME = 'clip_meta';
const AUDIO_STORE_NAME = 'clip_audio';
const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;

export const AUDIO_RECOVERY_MAX_DISK_BYTES = 100 * 1024 * 1024;
export const AUDIO_RECOVERY_MAX_CLIPS_PER_SCOPE = 120;
export const AUDIO_RECOVERY_MAX_MEMORY_BYTES = 15 * 1024 * 1024;
export const AUDIO_RECOVERY_EPHEMERAL_TTL_MS = 24 * 60 * 60 * 1000;
export const AUDIO_RECOVERY_BACKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AudioRecoveryRecord {
  readonly bookmarkBlockId: string;
  readonly lectureId: string;
  readonly userScope: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly state: AudioRecoveryState;
  readonly failureCategory: AudioRecoveryFailureCategory;
  readonly lastErrorMessage: string;
  readonly openSettingsSuggested: boolean;
  readonly hasDirectWav: boolean;
  readonly wavByteLength: number;
  readonly autoAttemptCount: number;
  readonly totalAttemptCount: number;
  readonly nextAutoRetryAtMs: number | null;
  readonly configFingerprintAtFailure: string;
  readonly originServiceMode: 'hosted' | 'personal';
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

interface StoredMetaRow extends AudioRecoveryRecord {
  readonly recordKey: string;
}

interface StoredAudioRow {
  readonly recordKey: string;
  readonly userScope: string;
  readonly lectureId: string;
  readonly bookmarkBlockId: string;
  readonly wavBytes: Uint8Array;
  readonly byteLength: number;
  readonly updatedAtMs: number;
}

export interface AudioRecoveryStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  clock?: () => number;
  maxDiskBytes?: number;
  maxClipsPerScope?: number;
  maxMemoryBytes?: number;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
}

export function normalizeAudioRecoveryUserScope(userId: string | null | undefined): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return '__local__';
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `user:${safe}` : '__local__';
}

export function buildRecoveryRecordKey(userScope: string, bookmarkBlockId: string): string {
  return `${userScope}::${bookmarkBlockId}`;
}

export function toAudioRecoveryView(
  record: AudioRecoveryRecord,
  fallbackHasAudio = false,
): AudioRecoveryView {
  return {
    bookmarkBlockId: record.bookmarkBlockId,
    lectureId: record.lectureId,
    startMs: record.startMs,
    endMs: record.endMs,
    state: record.state,
    failureCategory: record.failureCategory,
    lastErrorMessage: record.lastErrorMessage,
    openSettingsSuggested: record.openSettingsSuggested,
    hasAudio: record.hasDirectWav || fallbackHasAudio,
    autoAttemptCount: record.autoAttemptCount,
    totalAttemptCount: record.totalAttemptCount,
    nextAutoRetryAtMs: record.nextAutoRetryAtMs,
    updatedAtMs: record.updatedAtMs,
  };
}

function stripRecordKey(row: StoredMetaRow): AudioRecoveryRecord {
  const { recordKey: _ignored, ...rest } = row;
  return rest;
}

function toStoredMetaRow(record: AudioRecoveryRecord): StoredMetaRow {
  return {
    ...record,
    recordKey: buildRecoveryRecordKey(record.userScope, record.bookmarkBlockId),
  };
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function openAudioRecoveryDatabase(dbName: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, AUDIO_RECOVERY_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META_STORE_NAME)) {
          const metaStore = db.createObjectStore(META_STORE_NAME, { keyPath: 'recordKey' });
          metaStore.createIndex('by_user_scope', 'userScope', { unique: false });
          metaStore.createIndex('by_user_lecture', ['userScope', 'lectureId'], { unique: false });
          metaStore.createIndex('by_user_state', ['userScope', 'state'], { unique: false });
        }
        if (!db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          const audioStore = db.createObjectStore(AUDIO_STORE_NAME, { keyPath: 'recordKey' });
          audioStore.createIndex('by_user_scope', 'userScope', { unique: false });
          audioStore.createIndex('by_user_lecture', ['userScope', 'lectureId'], { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (
          !db.objectStoreNames.contains(META_STORE_NAME) ||
          !db.objectStoreNames.contains(AUDIO_STORE_NAME)
        ) {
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

function readAllMetaByScope(
  db: IDBDatabase,
  userScope: string,
  onClosed?: (db: IDBDatabase) => void,
): Promise<StoredMetaRow[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: StoredMetaRow[] | null) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      onClosed?.(db);
      resolve(value);
    };
    try {
      const tx = db.transaction(META_STORE_NAME, 'readonly');
      const idx = tx.objectStore(META_STORE_NAME).index('by_user_scope');
      const req = idx.getAll(userScope);
      req.onsuccess = () => finish(Array.isArray(req.result) ? (req.result as StoredMetaRow[]) : []);
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function readAudioRowByKey(
  db: IDBDatabase,
  recordKey: string,
  onClosed?: (db: IDBDatabase) => void,
): Promise<StoredAudioRow | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: StoredAudioRow | null) => {
      if (settled) return;
      settled = true;
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
      onClosed?.(db);
      resolve(value);
    };
    try {
      const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
      const req = tx.objectStore(AUDIO_STORE_NAME).get(recordKey);
      req.onsuccess = () => {
        const res = req.result as StoredAudioRow | undefined;
        finish(res && res.wavBytes ? res : null);
      };
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function runRecoveryDbMutation(
  db: IDBDatabase,
  storeNames: readonly string[],
  mutate: (tx: IDBTransaction) => void,
  onClosed?: (db: IDBDatabase) => void,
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
      const tx = db.transaction([...storeNames], 'readwrite');
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      mutate(tx);
    } catch {
      finish(false);
    }
  });
}

/**
 * Durable account-scoped IndexedDB sidecar store (`keyleaf_audio_recovery_v1`)
 * separating fast `clip_meta` hydration from lazy `clip_audio` 16kHz PCM16 WAV loads.
 * Falls back cleanly to bounded in-memory storage when IndexedDB is unavailable or full
 * (e.g. Firefox Private Browsing) and enforces strict cross-account `scopeEpoch` isolation,
 * 24h ephemeral TTL when local backup is off (7d when enabled), and immediate Sign-Out purge.
 */
export class AudioRecoveryStore {
  private readonly dbName: string;
  private readonly useMemoryOnly: boolean;
  private readonly clock: () => number;
  private readonly maxDiskBytes: number;
  private readonly maxClipsPerScope: number;
  private readonly maxMemoryBytes: number;
  private readonly openDatabaseImpl: (dbName: string) => Promise<IDBDatabase | null>;

  private activeUserScope = normalizeAudioRecoveryUserScope(null);
  private scopeEpoch = 0;
  private readonly openDbs = new Set<IDBDatabase>();
  private opChain: Promise<unknown> = Promise.resolve();
  private readonly detachedOpChainsByScope = new Map<string, Promise<unknown>>();

  // Active-scope fast metadata cache (hydrated from clip_meta)
  private readonly metaCache = new Map<string, AudioRecoveryRecord>();
  // Scoped memory-only / fallback WAV store (bounded to maxMemoryBytes per scope)
  private readonly memoryAudioByScope = new Map<string, Map<string, Uint8Array>>();
  // Full memory-only meta store when useMemoryOnly or IDB unavailable
  private readonly memoryMetaByScope = new Map<string, Map<string, AudioRecoveryRecord>>();
  private idbFallbackActive = false;

  constructor(options: AudioRecoveryStoreOptions = {}) {
    this.dbName = options.dbName ?? AUDIO_RECOVERY_DB_NAME;
    this.useMemoryOnly = options.useMemoryOnly === true;
    this.clock = options.clock ?? (() => Date.now());
    this.maxDiskBytes = options.maxDiskBytes ?? AUDIO_RECOVERY_MAX_DISK_BYTES;
    this.maxClipsPerScope = options.maxClipsPerScope ?? AUDIO_RECOVERY_MAX_CLIPS_PER_SCOPE;
    this.maxMemoryBytes = options.maxMemoryBytes ?? AUDIO_RECOVERY_MAX_MEMORY_BYTES;
    this.openDatabaseImpl = options.openDatabase ?? openAudioRecoveryDatabase;
  }

  getUserScope(): string {
    return this.activeUserScope;
  }

  getScopeEpoch(): number {
    return this.scopeEpoch;
  }

  isMemoryFallbackActive(): boolean {
    return this.useMemoryOnly || this.idbFallbackActive;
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

  /**
   * Switches active account scope with strict zombie-write protection:
   * bumps `scopeEpoch`, detaches pending async write chain, closes open IDB handles,
   * and clears the active-scope metadata cache so User A never leaks into User B.
   */
  setUserScope(userId: string | null | undefined): void {
    const prevScope = this.activeUserScope;
    const prevChain = this.opChain;
    const nextScope = normalizeAudioRecoveryUserScope(userId);
    if (prevScope !== nextScope) {
      const prior = this.detachedOpChainsByScope.get(prevScope);
      this.detachedOpChainsByScope.set(
        prevScope,
        prior ? Promise.all([prior, prevChain]).then(() => undefined) : prevChain,
      );
    }
    this.scopeEpoch += 1;
    this.activeUserScope = nextScope;
    this.opChain = Promise.resolve();
    this.close();
    this.metaCache.clear();
    const memMeta = this.memoryMetaByScope.get(nextScope);
    if (memMeta) {
      for (const [id, rec] of memMeta.entries()) {
        this.metaCache.set(id, rec);
      }
    }
  }

  listCachedMeta(lectureId?: string): AudioRecoveryRecord[] {
    const out: AudioRecoveryRecord[] = [];
    for (const record of this.metaCache.values()) {
      if (record.userScope !== this.activeUserScope) continue;
      if (lectureId && record.lectureId !== lectureId) continue;
      out.push(record);
    }
    return out.sort(
      (a, b) => a.startMs - b.startMs || a.createdAtMs - b.createdAtMs || a.bookmarkBlockId.localeCompare(b.bookmarkBlockId),
    );
  }

  getCachedMeta(bookmarkBlockId: string): AudioRecoveryRecord | null {
    const record = this.metaCache.get(bookmarkBlockId);
    if (!record || record.userScope !== this.activeUserScope) return null;
    return record;
  }

  getPendingRecoveryCount(lectureId?: string | null): number {
    let count = 0;
    for (const record of this.metaCache.values()) {
      if (record.userScope !== this.activeUserScope) continue;
      if (lectureId && record.lectureId !== lectureId) continue;
      if (isActionableRecoveryState(record.state)) {
        count += 1;
      }
    }
    return count;
  }

  findClipMetaAtPosition(lectureId: string, positionMs: number): AudioRecoveryRecord | null {
    const toleranceMs = 2_000;
    let best: AudioRecoveryRecord | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const record of this.metaCache.values()) {
      if (record.userScope !== this.activeUserScope) continue;
      if (record.lectureId !== lectureId || !record.hasDirectWav) continue;
      const effectiveEnd = Math.max(record.startMs, record.endMs);
      if (positionMs < record.startMs - toleranceMs || positionMs > effectiveEnd + toleranceMs) {
        continue;
      }
      const dist = Math.abs(positionMs - record.startMs);
      if (dist < bestDistance) {
        bestDistance = dist;
        best = record;
      }
    }
    return best;
  }

  hydrateScope(options?: {
    saveLocalAudioBackup?: boolean;
    validBookmarkIds?: ReadonlySet<string>;
  }): Promise<AudioRecoveryRecord[]> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    const saveLocalAudioBackup = options?.saveLocalAudioBackup ?? false;
    const validBookmarkIds = options?.validBookmarkIds;

    return this.enqueueScopedOp(expectedEpoch, [], async () => {
      let loaded: AudioRecoveryRecord[];
      if (this.useMemoryOnly) {
        loaded = [...(this.memoryMetaByScope.get(scope)?.values() ?? [])];
      } else {
        const db = await this.openScopedDatabase(expectedEpoch);
        if (this.scopeEpoch !== expectedEpoch) return [];
        if (db) {
          const rows = await readAllMetaByScope(db, scope, this.handleDbClosed);
          if (this.scopeEpoch !== expectedEpoch) return [];
          if (rows !== null) {
            this.idbFallbackActive = false;
            loaded = rows.map(stripRecordKey);
            // Merge any memory-fallback records created while IDB was unavailable
            const memMeta = this.memoryMetaByScope.get(scope);
            if (memMeta) {
              const seen = new Set(loaded.map((r) => r.bookmarkBlockId));
              for (const rec of memMeta.values()) {
                if (!seen.has(rec.bookmarkBlockId)) loaded.push(rec);
              }
            }
          } else {
            this.idbFallbackActive = true;
            loaded = [...(this.memoryMetaByScope.get(scope)?.values() ?? [])];
          }
        } else {
          this.idbFallbackActive = true;
          loaded = [...(this.memoryMetaByScope.get(scope)?.values() ?? [])];
        }
      }

      if (this.scopeEpoch !== expectedEpoch) return [];

      const now = this.clock();
      const ttlMs = saveLocalAudioBackup
        ? AUDIO_RECOVERY_BACKUP_TTL_MS
        : AUDIO_RECOVERY_EPHEMERAL_TTL_MS;
      const toDeleteKeys: string[] = [];
      const toDeleteAudioKeys: string[] = [];
      const toUpdateRows: StoredMetaRow[] = [];
      const surviving: AudioRecoveryRecord[] = [];

      for (const rec of loaded) {
        if (validBookmarkIds && !validBookmarkIds.has(rec.bookmarkBlockId)) {
          toDeleteKeys.push(buildRecoveryRecordKey(scope, rec.bookmarkBlockId));
          this.deleteFromMemoryScope(scope, rec.bookmarkBlockId);
          continue;
        }

        let current = rec;
        let changed = false;

        if (current.state === 'retrying') {
          current = { ...current, state: 'queued', updatedAtMs: now };
          changed = true;
        }

        const ageMs = now - current.createdAtMs;
        if (current.hasDirectWav && ageMs > ttlMs) {
          toDeleteAudioKeys.push(buildRecoveryRecordKey(scope, current.bookmarkBlockId));
          this.getOrCreateMemoryAudioMap(scope).delete(current.bookmarkBlockId);
          current = {
            ...current,
            state: 'audio_unavailable',
            hasDirectWav: false,
            wavByteLength: 0,
            nextAutoRetryAtMs: null,
            updatedAtMs: now,
          };
          changed = true;
        }

        if (changed) {
          toUpdateRows.push(toStoredMetaRow(current));
          this.getOrCreateMemoryMetaMap(scope).set(current.bookmarkBlockId, current);
        }
        surviving.push(current);
      }

      this.metaCache.clear();
      for (const rec of surviving) {
        this.metaCache.set(rec.bookmarkBlockId, rec);
      }

      if (
        !this.useMemoryOnly &&
        (toDeleteKeys.length > 0 || toDeleteAudioKeys.length > 0 || toUpdateRows.length > 0)
      ) {
        const mutDb = await this.openScopedDatabase(expectedEpoch);
        if (mutDb && this.scopeEpoch === expectedEpoch) {
          await runRecoveryDbMutation(
            mutDb,
            [META_STORE_NAME, AUDIO_STORE_NAME],
            (tx) => {
              const metaStore = tx.objectStore(META_STORE_NAME);
              const audioStore = tx.objectStore(AUDIO_STORE_NAME);
              for (const key of toDeleteKeys) {
                metaStore.delete(key);
                audioStore.delete(key);
              }
              for (const key of toDeleteAudioKeys) {
                audioStore.delete(key);
              }
              for (const row of toUpdateRows) {
                metaStore.put(row);
              }
            },
            this.handleDbClosed,
          );
        }
      }

      return this.listCachedMeta();
    });
  }

  saveFailedClip(
    input: Omit<AudioRecoveryRecord, 'userScope' | 'hasDirectWav' | 'wavByteLength'>,
    wavBytes: Uint8Array | null,
  ): Promise<AudioRecoveryRecord> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    const safeWav = wavBytes && wavBytes.byteLength > 0 ? cloneBytes(wavBytes) : null;
    const record: AudioRecoveryRecord = {
      ...input,
      userScope: scope,
      hasDirectWav: safeWav !== null,
      wavByteLength: safeWav?.byteLength ?? 0,
    };

    // Update active-scope cache synchronously so callers & UI counts stay immediately consistent
    this.metaCache.set(record.bookmarkBlockId, record);
    this.getOrCreateMemoryMetaMap(scope).set(record.bookmarkBlockId, record);

    return this.enqueueScopedOp(expectedEpoch, record, async () => {
      if (this.scopeEpoch !== expectedEpoch) return record;
      const evictedIds = this.enforceDiskBudgetInCache(scope, record.bookmarkBlockId);

      if (this.useMemoryOnly) {
        if (safeWav) {
          this.saveMemoryAudioBounded(scope, record.bookmarkBlockId, safeWav);
        }
        return this.metaCache.get(record.bookmarkBlockId) ?? record;
      }

      const db = await this.openScopedDatabase(expectedEpoch);
      if (this.scopeEpoch !== expectedEpoch) return record;
      if (!db) {
        this.idbFallbackActive = true;
        if (safeWav) {
          this.saveMemoryAudioBounded(scope, record.bookmarkBlockId, safeWav);
        }
        return this.metaCache.get(record.bookmarkBlockId) ?? record;
      }

      const recordKey = buildRecoveryRecordKey(scope, record.bookmarkBlockId);
      const ok = await runRecoveryDbMutation(
        db,
        [META_STORE_NAME, AUDIO_STORE_NAME],
        (tx) => {
          const metaStore = tx.objectStore(META_STORE_NAME);
          const audioStore = tx.objectStore(AUDIO_STORE_NAME);
          metaStore.put(toStoredMetaRow(record));
          if (safeWav) {
            const audioRow: StoredAudioRow = {
              recordKey,
              userScope: scope,
              lectureId: record.lectureId,
              bookmarkBlockId: record.bookmarkBlockId,
              wavBytes: safeWav,
              byteLength: safeWav.byteLength,
              updatedAtMs: record.updatedAtMs,
            };
            audioStore.put(audioRow);
          }
          for (const evictedId of evictedIds) {
            const evictedKey = buildRecoveryRecordKey(scope, evictedId);
            audioStore.delete(evictedKey);
            const updatedEvicted = this.metaCache.get(evictedId);
            if (updatedEvicted) {
              metaStore.put(toStoredMetaRow(updatedEvicted));
            }
          }
        },
        this.handleDbClosed,
      );

      if (this.scopeEpoch !== expectedEpoch) return record;
      if (!ok) {
        this.idbFallbackActive = true;
        if (safeWav) {
          this.saveMemoryAudioBounded(scope, record.bookmarkBlockId, safeWav);
        }
      } else {
        this.idbFallbackActive = false;
        // Free RAM copy once safely durably committed to IndexedDB
        this.getOrCreateMemoryAudioMap(scope).delete(record.bookmarkBlockId);
      }

      return this.metaCache.get(record.bookmarkBlockId) ?? record;
    });
  }

  updateMeta(
    bookmarkBlockId: string,
    patch: Partial<
      Pick<
        AudioRecoveryRecord,
        | 'state'
        | 'failureCategory'
        | 'lastErrorMessage'
        | 'openSettingsSuggested'
        | 'hasDirectWav'
        | 'wavByteLength'
        | 'autoAttemptCount'
        | 'totalAttemptCount'
        | 'nextAutoRetryAtMs'
        | 'configFingerprintAtFailure'
        | 'originServiceMode'
        | 'updatedAtMs'
      >
    >,
  ): Promise<AudioRecoveryRecord | null> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    const existing = this.metaCache.get(bookmarkBlockId);
    if (!existing || existing.userScope !== scope) {
      return Promise.resolve(null);
    }

    const updated: AudioRecoveryRecord = {
      ...existing,
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? this.clock(),
    };
    this.metaCache.set(bookmarkBlockId, updated);
    this.getOrCreateMemoryMetaMap(scope).set(bookmarkBlockId, updated);

    return this.enqueueScopedOp(expectedEpoch, null, async () => {
      if (this.scopeEpoch !== expectedEpoch) return null;
      const latest = this.metaCache.get(bookmarkBlockId);
      if (!latest || latest.userScope !== scope) return null;

      if (!this.useMemoryOnly) {
        const db = await this.openScopedDatabase(expectedEpoch);
        if (db && this.scopeEpoch === expectedEpoch) {
          await runRecoveryDbMutation(
            db,
            [META_STORE_NAME],
            (tx) => {
              tx.objectStore(META_STORE_NAME).put(toStoredMetaRow(latest));
            },
            this.handleDbClosed,
          );
        }
      }
      return latest;
    });
  }

  loadClipWav(bookmarkBlockId: string): Promise<Uint8Array | null> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;

    return this.enqueueScopedOp(expectedEpoch, null, async () => {
      if (this.scopeEpoch !== expectedEpoch) return null;
      const memBytes = this.memoryAudioByScope.get(scope)?.get(bookmarkBlockId);
      if (memBytes && memBytes.byteLength > 0) {
        return cloneBytes(memBytes);
      }
      if (this.useMemoryOnly) return null;

      const db = await this.openScopedDatabase(expectedEpoch);
      if (!db || this.scopeEpoch !== expectedEpoch) return null;
      const recordKey = buildRecoveryRecordKey(scope, bookmarkBlockId);
      const row = await readAudioRowByKey(db, recordKey, this.handleDbClosed);
      if (this.scopeEpoch !== expectedEpoch || !row) return null;
      if (row.userScope !== scope) return null;
      return row.wavBytes instanceof Uint8Array
        ? cloneBytes(row.wavBytes)
        : new Uint8Array(row.wavBytes as ArrayBuffer);
    });
  }

  deleteClip(bookmarkBlockId: string): Promise<void> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    this.metaCache.delete(bookmarkBlockId);
    this.deleteFromMemoryScope(scope, bookmarkBlockId);

    return this.enqueueScopedOp(expectedEpoch, undefined, async () => {
      if (this.scopeEpoch !== expectedEpoch || this.useMemoryOnly) return;
      const db = await this.openScopedDatabase(expectedEpoch);
      if (!db || this.scopeEpoch !== expectedEpoch) return;
      const recordKey = buildRecoveryRecordKey(scope, bookmarkBlockId);
      await runRecoveryDbMutation(
        db,
        [META_STORE_NAME, AUDIO_STORE_NAME],
        (tx) => {
          tx.objectStore(META_STORE_NAME).delete(recordKey);
          tx.objectStore(AUDIO_STORE_NAME).delete(recordKey);
        },
        this.handleDbClosed,
      );
    });
  }

  deleteLectureClips(lectureId: string): Promise<string[]> {
    return this.deleteLecturesClips([lectureId]);
  }

  deleteLecturesClips(lectureIds: readonly string[]): Promise<string[]> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    const targetLectures = new Set(lectureIds);
    const removedIds: string[] = [];

    for (const [blockId, rec] of [...this.metaCache.entries()]) {
      if (rec.userScope === scope && targetLectures.has(rec.lectureId)) {
        this.metaCache.delete(blockId);
        this.deleteFromMemoryScope(scope, blockId);
        removedIds.push(blockId);
      }
    }

    const memMeta = this.memoryMetaByScope.get(scope);
    if (memMeta) {
      for (const [blockId, rec] of [...memMeta.entries()]) {
        if (targetLectures.has(rec.lectureId)) {
          this.deleteFromMemoryScope(scope, blockId);
          if (!removedIds.includes(blockId)) removedIds.push(blockId);
        }
      }
    }

    return this.enqueueScopedOp(expectedEpoch, removedIds, async () => {
      if (this.scopeEpoch !== expectedEpoch || this.useMemoryOnly || targetLectures.size === 0) {
        return removedIds;
      }
      const db = await this.openScopedDatabase(expectedEpoch);
      if (!db || this.scopeEpoch !== expectedEpoch) return removedIds;
      const rows = await readAllMetaByScope(db, scope, this.handleDbClosed);
      if (!rows || this.scopeEpoch !== expectedEpoch) return removedIds;

      const keysToDelete = rows
        .filter((row) => targetLectures.has(row.lectureId))
        .map((row) => row.recordKey);
      for (const row of rows) {
        if (targetLectures.has(row.lectureId) && !removedIds.includes(row.bookmarkBlockId)) {
          removedIds.push(row.bookmarkBlockId);
        }
      }

      if (keysToDelete.length === 0) return removedIds;
      const delDb = await this.openScopedDatabase(expectedEpoch);
      if (!delDb || this.scopeEpoch !== expectedEpoch) return removedIds;
      await runRecoveryDbMutation(
        delDb,
        [META_STORE_NAME, AUDIO_STORE_NAME],
        (tx) => {
          const metaStore = tx.objectStore(META_STORE_NAME);
          const audioStore = tx.objectStore(AUDIO_STORE_NAME);
          for (const key of keysToDelete) {
            metaStore.delete(key);
            audioStore.delete(key);
          }
        },
        this.handleDbClosed,
      );
      return removedIds;
    });
  }

  /**
   * Enforces ephemeral WAV TTL (24h when `saveLocalAudioBackup === false`, 7d when `true`).
   * Deletes expired binary payloads and transitions surviving records to `audio_unavailable`.
   */
  purgeExpired(saveLocalAudioBackup: boolean): Promise<AudioRecoveryRecord[]> {
    const expectedEpoch = this.scopeEpoch;
    const scope = this.activeUserScope;
    const ttlMs = saveLocalAudioBackup
      ? AUDIO_RECOVERY_BACKUP_TTL_MS
      : AUDIO_RECOVERY_EPHEMERAL_TTL_MS;

    return this.enqueueScopedOp(expectedEpoch, [], async () => {
      if (this.scopeEpoch !== expectedEpoch) return [];
      const now = this.clock();
      const expiredKeys: string[] = [];
      const updatedRows: StoredMetaRow[] = [];
      const expiredRecords: AudioRecoveryRecord[] = [];

      for (const [blockId, rec] of [...this.metaCache.entries()]) {
        if (rec.userScope !== scope) continue;
        if (!rec.hasDirectWav) continue;
        if (now - rec.createdAtMs <= ttlMs) continue;

        const nextRec: AudioRecoveryRecord = {
          ...rec,
          state: 'audio_unavailable',
          hasDirectWav: false,
          wavByteLength: 0,
          nextAutoRetryAtMs: null,
          updatedAtMs: now,
        };
        this.metaCache.set(blockId, nextRec);
        this.getOrCreateMemoryMetaMap(scope).set(blockId, nextRec);
        this.getOrCreateMemoryAudioMap(scope).delete(blockId);
        expiredKeys.push(buildRecoveryRecordKey(scope, blockId));
        updatedRows.push(toStoredMetaRow(nextRec));
        expiredRecords.push(nextRec);
      }

      if (!this.useMemoryOnly && expiredKeys.length > 0) {
        const db = await this.openScopedDatabase(expectedEpoch);
        if (db && this.scopeEpoch === expectedEpoch) {
          await runRecoveryDbMutation(
            db,
            [META_STORE_NAME, AUDIO_STORE_NAME],
            (tx) => {
              const metaStore = tx.objectStore(META_STORE_NAME);
              const audioStore = tx.objectStore(AUDIO_STORE_NAME);
              for (const key of expiredKeys) {
                audioStore.delete(key);
              }
              for (const row of updatedRows) {
                metaStore.put(row);
              }
            },
            this.handleDbClosed,
          );
        }
      }

      return expiredRecords;
    });
  }

  /**
   * Immediately purges all ephemeral `clip_audio` WAV payloads for the active account
   * on explicit Sign-Out when `saveLocalAudioBackup === false`, ensuring zero raw audio
   * remains on a shared device after sign-out.
   */
  async purgeEphemeralAudioOnSignOut(
    saveLocalAudioBackup: boolean,
    targetScope?: string | null,
  ): Promise<number> {
    if (saveLocalAudioBackup) return 0;

    let scope = this.activeUserScope;
    if (targetScope !== undefined) {
      if (targetScope === '__local__' || targetScope?.startsWith('user:')) {
        scope = targetScope;
      } else {
        scope = normalizeAudioRecoveryUserScope(targetScope);
      }
    }

    const executePurge = async (): Promise<number> => {
      const now = this.clock();
      const audioKeysToDelete = new Set<string>();
      const updatedRows: StoredMetaRow[] = [];
      const seenKeys = new Set<string>();

      const markUnavailable = (rec: AudioRecoveryRecord): void => {
        const key = buildRecoveryRecordKey(scope, rec.bookmarkBlockId);
        audioKeysToDelete.add(key);
        const nextRec: AudioRecoveryRecord = {
          ...rec,
          state: 'audio_unavailable',
          hasDirectWav: false,
          wavByteLength: 0,
          nextAutoRetryAtMs: null,
          updatedAtMs: now,
        };
        if (this.activeUserScope === scope) {
          this.metaCache.set(rec.bookmarkBlockId, nextRec);
        }
        this.getOrCreateMemoryMetaMap(scope).set(rec.bookmarkBlockId, nextRec);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          updatedRows.push(toStoredMetaRow(nextRec));
        }
      };

      if (this.activeUserScope === scope) {
        for (const rec of [...this.metaCache.values()]) {
          if (rec.userScope !== scope) continue;
          if (rec.hasDirectWav || isActionableRecoveryState(rec.state)) {
            markUnavailable(rec);
          }
        }
      }

      const memMeta = this.memoryMetaByScope.get(scope);
      if (memMeta) {
        for (const rec of [...memMeta.values()]) {
          if (rec.hasDirectWav || isActionableRecoveryState(rec.state)) {
            markUnavailable(rec);
          }
        }
      }

      const memAudio = this.memoryAudioByScope.get(scope);
      if (memAudio) {
        for (const blockId of memAudio.keys()) {
          audioKeysToDelete.add(buildRecoveryRecordKey(scope, blockId));
        }
        memAudio.clear();
      }

      if (!this.useMemoryOnly) {
        const db = await this.openDatabaseImpl(this.dbName);
        if (db) {
          const rows = await readAllMetaByScope(db, scope);
          if (rows) {
            for (const row of rows) {
              if (row.hasDirectWav || isActionableRecoveryState(row.state)) {
                audioKeysToDelete.add(row.recordKey);
                if (!seenKeys.has(row.recordKey)) {
                  seenKeys.add(row.recordKey);
                  updatedRows.push({
                    ...row,
                    state: 'audio_unavailable',
                    hasDirectWav: false,
                    wavByteLength: 0,
                    nextAutoRetryAtMs: null,
                    updatedAtMs: now,
                  });
                }
              }
            }
          }
          if (audioKeysToDelete.size > 0 || updatedRows.length > 0) {
            const mutDb = await this.openDatabaseImpl(this.dbName);
            if (mutDb) {
              await runRecoveryDbMutation(mutDb, [META_STORE_NAME, AUDIO_STORE_NAME], (tx) => {
                const metaStore = tx.objectStore(META_STORE_NAME);
                const audioStore = tx.objectStore(AUDIO_STORE_NAME);
                for (const key of audioKeysToDelete) {
                  audioStore.delete(key);
                }
                for (const row of updatedRows) {
                  metaStore.put(row);
                }
              });
            }
          }
        }
      }

      return audioKeysToDelete.size;
    };

    if (scope === this.activeUserScope) {
      const run = this.opChain.catch(() => undefined).then(() => executePurge());
      this.opChain = run.catch(() => undefined);
      return run;
    }

    const detached = this.detachedOpChainsByScope.get(scope);
    if (detached) {
      this.detachedOpChainsByScope.delete(scope);
      await detached.catch(() => undefined);
    }
    return executePurge();
  }

  private enforceDiskBudgetInCache(scope: string, protectedBlockId: string): string[] {
    const scopeRecords = [...this.metaCache.values()]
      .filter((r) => r.userScope === scope && r.hasDirectWav)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.bookmarkBlockId.localeCompare(b.bookmarkBlockId));

    let totalBytes = scopeRecords.reduce((sum, rec) => sum + rec.wavByteLength, 0);
    let totalClips = scopeRecords.length;
    const evictedIds: string[] = [];

    for (const rec of scopeRecords) {
      if (totalBytes <= this.maxDiskBytes && totalClips <= this.maxClipsPerScope) break;
      if (rec.bookmarkBlockId === protectedBlockId) continue;

      totalBytes -= rec.wavByteLength;
      totalClips -= 1;
      const downgraded: AudioRecoveryRecord = {
        ...rec,
        hasDirectWav: false,
        wavByteLength: 0,
        state: rec.state === 'queued' || rec.state === 'retrying' ? 'audio_unavailable' : rec.state,
        updatedAtMs: this.clock(),
      };
      this.metaCache.set(rec.bookmarkBlockId, downgraded);
      this.getOrCreateMemoryMetaMap(scope).set(rec.bookmarkBlockId, downgraded);
      this.getOrCreateMemoryAudioMap(scope).delete(rec.bookmarkBlockId);
      evictedIds.push(rec.bookmarkBlockId);
    }

    return evictedIds;
  }

  private saveMemoryAudioBounded(scope: string, bookmarkBlockId: string, wavBytes: Uint8Array): void {
    const map = this.getOrCreateMemoryAudioMap(scope);
    map.delete(bookmarkBlockId);
    map.set(bookmarkBlockId, wavBytes);

    let totalBytes = 0;
    for (const entry of map.values()) {
      totalBytes += entry.byteLength;
    }

    if (totalBytes <= this.maxMemoryBytes) return;

    for (const [candidateId, candidateBytes] of [...map.entries()]) {
      if (totalBytes <= this.maxMemoryBytes) break;
      if (candidateId === bookmarkBlockId) continue;
      map.delete(candidateId);
      totalBytes -= candidateBytes.byteLength;
      const rec = this.metaCache.get(candidateId);
      if (rec && rec.userScope === scope) {
        const downgraded: AudioRecoveryRecord = {
          ...rec,
          hasDirectWav: false,
          wavByteLength: 0,
          state: 'audio_unavailable',
          updatedAtMs: this.clock(),
        };
        this.metaCache.set(candidateId, downgraded);
        this.getOrCreateMemoryMetaMap(scope).set(candidateId, downgraded);
      }
    }
  }

  private getOrCreateMemoryMetaMap(scope: string): Map<string, AudioRecoveryRecord> {
    let map = this.memoryMetaByScope.get(scope);
    if (!map) {
      map = new Map();
      this.memoryMetaByScope.set(scope, map);
    }
    return map;
  }

  private getOrCreateMemoryAudioMap(scope: string): Map<string, Uint8Array> {
    let map = this.memoryAudioByScope.get(scope);
    if (!map) {
      map = new Map();
      this.memoryAudioByScope.set(scope, map);
    }
    return map;
  }

  private deleteFromMemoryScope(scope: string, bookmarkBlockId: string): void {
    this.memoryMetaByScope.get(scope)?.delete(bookmarkBlockId);
    this.memoryAudioByScope.get(scope)?.delete(bookmarkBlockId);
  }

  private readonly handleDbClosed = (closedDb: IDBDatabase): void => {
    this.openDbs.delete(closedDb);
  };

  private async openScopedDatabase(expectedEpoch: number): Promise<IDBDatabase | null> {
    if (this.scopeEpoch !== expectedEpoch) return null;
    const db = await this.openDatabaseImpl(this.dbName);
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

  private enqueueScopedOp<T>(
    expectedEpoch: number,
    staleFallback: T,
    op: () => Promise<T>,
  ): Promise<T> {
    const prev = this.opChain;
    const run = prev.then(() => {
      if (this.scopeEpoch !== expectedEpoch) return staleFallback;
      return op();
    });
    this.opChain = run.catch(() => undefined);
    return run;
  }
}
