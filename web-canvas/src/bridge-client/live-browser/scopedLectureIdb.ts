const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;

export function buildScopedLectureDbName(
  userId: string | null | undefined,
  baseName: string,
): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return baseName;
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `${baseName}__u_${safe}` : baseName;
}

export function openScopedLectureDatabase(
  dbName: string,
  version: number,
  storeName: string,
): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'lectureId' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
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

function readSingleRecord<T>(
  db: IDBDatabase,
  storeName: string,
  lectureId: string,
  validate: (raw: unknown) => T | null,
  onClosed?: (closed: IDBDatabase) => void,
): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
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
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(lectureId);
      req.onsuccess = () => finish(validate(req.result));
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function readAllRecords<T>(
  db: IDBDatabase,
  storeName: string,
  validate: (raw: unknown) => T | null,
  onClosed?: (closed: IDBDatabase) => void,
): Promise<T[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: T[] | null) => {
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
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        const valid: T[] = [];
        for (const row of rows) {
          const parsed = validate(row);
          if (parsed) valid.push(parsed);
        }
        finish(valid);
      };
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function runRecordMutation(
  db: IDBDatabase,
  storeName: string,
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
      const tx = db.transaction(storeName, 'readwrite');
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      mutate(tx.objectStore(storeName));
    } catch {
      finish(false);
    }
  });
}

function deleteDatabaseBestEffort(dbName: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = () => finish(true);
      req.onerror = () => finish(false);
      req.onblocked = () => finish(false);
    } catch {
      finish(false);
    }
  });
}

export interface ScopedLectureIdbOptions<T extends { lectureId: string }> {
  baseDbName: string;
  dbVersion: number;
  storeName: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
  validate: (raw: unknown) => T | null;
  clone: (record: T) => T;
}

/**
 * Shared account-scoped IndexedDB persistence engine for per-lecture stores
 * (`SessionTranscriptStore`, `CanonicalSnapshotStore`). Enforces strict `scopeEpoch`
 * isolation, detached per-lecture `opChains`, private-browsing memory fallback,
 * full-scope reload hydration, and Sign-Out disk purging.
 */
export class ScopedLectureIdbStore<T extends { lectureId: string }> {
  private readonly baseDbName: string;
  private readonly storeName: string;
  private activeDbName: string;
  private activeUserScope: string | null = null;
  private scopeEpoch = 0;
  private readonly useMemoryOnly: boolean;
  private readonly openDatabaseImpl: (dbName: string) => Promise<IDBDatabase | null>;
  private readonly validateRecord: (raw: unknown) => T | null;
  private readonly cloneRecord: (record: T) => T;
  private readonly openDbs = new Set<IDBDatabase>();
  private readonly memoryByLecture = new Map<string, T>();
  private readonly fallbackLectures = new Set<string>();
  private opChains = new Map<string, Promise<unknown>>();
  private readonly lectureGenerations = new Map<string, number>();

  constructor(options: ScopedLectureIdbOptions<T>) {
    this.baseDbName = options.baseDbName;
    this.storeName = options.storeName;
    this.activeDbName = this.baseDbName;
    this.useMemoryOnly = options.useMemoryOnly === true;
    this.openDatabaseImpl =
      options.openDatabase ??
      ((dbName) => openScopedLectureDatabase(dbName, options.dbVersion, options.storeName));
    this.validateRecord = options.validate;
    this.cloneRecord = options.clone;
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
    this.activeDbName = buildScopedLectureDbName(normalized, this.baseDbName);
    this.opChains = new Map();
    this.close();
    this.memoryByLecture.clear();
    this.fallbackLectures.clear();
    this.lectureGenerations.clear();
  }

  /**
   * Purges all persisted IndexedDB records for a signed-out user scope.
   * Never touches another active scope's in-memory cache; falls back to clearing the
   * object store if `indexedDB.deleteDatabase` is unavailable or blocked.
   */
  async purgeScope(userId: string | null | undefined): Promise<void> {
    const normalized = typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : null;
    const targetDbName = buildScopedLectureDbName(normalized, this.baseDbName);
    if (targetDbName === this.activeDbName) {
      this.scopeEpoch += 1;
      this.opChains = new Map();
      this.close();
      this.memoryByLecture.clear();
      this.fallbackLectures.clear();
      this.lectureGenerations.clear();
    }
    if (this.useMemoryOnly) return;

    // Clear the store directly first when a custom openDatabase hook is used (or deleteDatabase fails)
    const db = await this.openDatabaseImpl(targetDbName);
    if (db) {
      await runRecordMutation(db, this.storeName, (store) => {
        store.clear();
      });
    }
    await deleteDatabaseBestEffort(targetDbName);
  }

  /**
   * Preloads all records in the active user scope's IndexedDB into `memoryByLecture`
   * (guarded by `scopeEpoch` and per-lecture deletion generations) so synchronous
   * startup checks (orphan pruning, late-recovery interception) see compressed lectures
   * immediately after a page reload.
   */
  async hydrateAllForCurrentScope(): Promise<T[]> {
    const expectedEpoch = this.scopeEpoch;
    if (this.useMemoryOnly) {
      return [...this.memoryByLecture.values()].map((r) => this.cloneRecord(r));
    }
    const db = await this.openScopedDatabase(this.activeDbName, expectedEpoch);
    if (!db) {
      return [...this.memoryByLecture.values()].map((r) => this.cloneRecord(r));
    }
    const records = await readAllRecords(
      db,
      this.storeName,
      this.validateRecord,
      (closed) => this.openDbs.delete(closed),
    );
    if (this.scopeEpoch !== expectedEpoch) return [];
    if (records) {
      for (const rec of records) {
        if (this.lectureGenerations.has(rec.lectureId)) continue;
        if (!this.memoryByLecture.has(rec.lectureId)) {
          this.memoryByLecture.set(rec.lectureId, this.cloneRecord(rec));
        }
      }
    }
    return [...this.memoryByLecture.values()].map((r) => this.cloneRecord(r));
  }

  getSync(lectureId: string): T | null {
    const cached = this.memoryByLecture.get(lectureId);
    return cached ? this.cloneRecord(cached) : null;
  }

  getGeneration(lectureId: string): number {
    return this.lectureGenerations.get(lectureId) ?? 0;
  }

  enqueueOp<R>(lectureId: string, op: () => Promise<R>): Promise<R> {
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

  async loadUnlocked(lectureId: string, expectedEpoch: number): Promise<T | null> {
    if (this.scopeEpoch !== expectedEpoch) return null;
    const cached = this.memoryByLecture.get(lectureId);
    if (cached) return this.cloneRecord(cached);
    const db = await this.openScopedDatabase(this.activeDbName, expectedEpoch);
    if (!db) return null;
    const record = await readSingleRecord(
      db,
      this.storeName,
      lectureId,
      this.validateRecord,
      (closed) => this.openDbs.delete(closed),
    );
    if (this.scopeEpoch !== expectedEpoch) return null;
    if (record) {
      const cloned = this.cloneRecord(record);
      this.memoryByLecture.set(lectureId, cloned);
      return this.cloneRecord(cloned);
    }
    return null;
  }

  async persistUnlocked(
    record: T,
    expectedEpoch: number,
    expectedGen: number,
  ): Promise<boolean> {
    if (this.scopeEpoch !== expectedEpoch || this.getGeneration(record.lectureId) !== expectedGen) {
      return false;
    }
    const copy = this.cloneRecord(record);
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
        // Ignore close errors
      }
      this.openDbs.delete(db);
      return false;
    }

    const ok = await runRecordMutation(
      db,
      this.storeName,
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

  async deleteRecord(lectureId: string): Promise<void> {
    const epoch = this.scopeEpoch;
    this.lectureGenerations.set(lectureId, this.getGeneration(lectureId) + 1);
    this.memoryByLecture.delete(lectureId);
    this.fallbackLectures.delete(lectureId);
    await this.enqueueOp(lectureId, async () => {
      if (this.scopeEpoch !== epoch || this.useMemoryOnly) return;
      const db = await this.openScopedDatabase(this.activeDbName, epoch);
      if (!db) return;
      await runRecordMutation(
        db,
        this.storeName,
        (store) => {
          store.delete(lectureId);
        },
        (closed) => this.openDbs.delete(closed),
      );
    });
  }
}
