import type {
  MindmapDocument,
  StudioActionItem,
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioReportDocument,
  StudioScopeKind,
  StudioScopeRef,
} from '../../shared/studioArtifactTypes';

export const STUDIO_ARTIFACTS_DB_NAME = 'keyleaf_studio_artifacts_v1';
const STUDIO_ARTIFACTS_DB_VERSION = 1;
const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;

export function buildScopedStudioArtifactsDbName(
  userId: string | null | undefined,
  baseName: string = STUDIO_ARTIFACTS_DB_NAME,
): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return baseName;
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `${baseName}__u_${safe}` : baseName;
}

export type StudioStoreName =
  | 'mindmaps'
  | 'action_items'
  | 'quizzes'
  | 'flashcard_decks'
  | 'reports';

export const STUDIO_STORE_NAMES: readonly StudioStoreName[] = [
  'mindmaps',
  'action_items',
  'quizzes',
  'flashcard_decks',
  'reports',
];

export interface StudioStoreRecordMap {
  mindmaps: MindmapDocument;
  action_items: StudioActionItem;
  quizzes: StudioQuizSet;
  flashcard_decks: StudioFlashcardDeck;
  reports: StudioReportDocument;
}

export interface StudioArtifactsStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
}

export interface StudioStoreScopeCounts {
  mindmapCount: number;
  openActionCount: number;
  totalActionCount: number;
  clarifyActionCount: number;
  quizCount: number;
  dueFlashcardCount: number;
  reportCount: number;
}

interface ScopedRecord {
  id: string;
  scopeKind: StudioScopeKind;
  scopeId: string;
  updatedAt: number;
}

function scopeKey(scopeKind: StudioScopeKind, scopeId: string): string {
  return `${scopeKind}::${scopeId}`;
}

function openStudioDatabase(dbName: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, STUDIO_ARTIFACTS_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const storeName of STUDIO_STORE_NAMES) {
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: 'id' });
            store.createIndex('by_scope', ['scopeKind', 'scopeId'], { unique: false });
          }
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const missing = STUDIO_STORE_NAMES.some((name) => !db.objectStoreNames.contains(name));
        if (missing) {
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

function readScopeFromDb<T extends ScopedRecord>(
  db: IDBDatabase,
  storeName: StudioStoreName,
  scopeKind: StudioScopeKind,
  scopeId: string,
  onClosed?: (closedDb: IDBDatabase) => void,
): Promise<T[] | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T[] | null) => {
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
      const tx = db.transaction(storeName, 'readonly');
      const idx = tx.objectStore(storeName).index('by_scope');
      const req = idx.getAll([scopeKind, scopeId]);
      req.onsuccess = () => finish(Array.isArray(req.result) ? (req.result as T[]) : []);
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function runDbMutation(
  db: IDBDatabase,
  storeNames: readonly StudioStoreName[],
  mutate: (tx: IDBTransaction) => void,
  onClosed?: (closedDb: IDBDatabase) => void,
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

function replaceScopeInTransaction<K extends StudioStoreName>(
  tx: IDBTransaction,
  storeName: K,
  scopeKind: StudioScopeKind,
  scopeId: string,
  records: readonly StudioStoreRecordMap[K][],
): void {
  const store = tx.objectStore(storeName);
  const idx = store.index('by_scope');
  const keysReq = idx.getAllKeys([scopeKind, scopeId]);
  keysReq.onsuccess = () => {
    const existingKeys = Array.isArray(keysReq.result) ? keysReq.result : [];
    for (const existingKey of existingKeys) {
      store.delete(existingKey);
    }
    for (const rec of records) {
      store.put(rec);
    }
  };
}

export class StudioArtifactsStore {
  private readonly baseDbName: string;
  private activeDbName: string;
  private activeUserScope: string | null = null;
  private scopeEpoch = 0;
  private readonly useMemoryOnly: boolean;
  private readonly openDatabaseImpl: (dbName: string) => Promise<IDBDatabase | null>;
  private readonly openDbs = new Set<IDBDatabase>();
  private readonly memoryStores: { [K in StudioStoreName]: Map<string, StudioStoreRecordMap[K]> } = {
    mindmaps: new Map(),
    action_items: new Map(),
    quizzes: new Map(),
    flashcard_decks: new Map(),
    reports: new Map(),
  };
  private readonly fallbackScopes = new Set<string>();
  private opChains = new Map<string, Promise<unknown>>();
  private readonly scopeGenerations = new Map<string, number>();

  constructor(options: StudioArtifactsStoreOptions = {}) {
    this.baseDbName = options.dbName ?? STUDIO_ARTIFACTS_DB_NAME;
    this.activeDbName = this.baseDbName;
    this.useMemoryOnly = options.useMemoryOnly === true;
    this.openDatabaseImpl = options.openDatabase ?? openStudioDatabase;
  }

  getScopeEpoch(): number {
    return this.scopeEpoch;
  }

  getScopeGeneration(scope: StudioScopeRef): number {
    return this.getGeneration(scopeKey(scope.scopeKind, scope.scopeId));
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

  /**
   * Switches active account scope with strict cross-account zombie-write isolation:
   * increments `scopeEpoch`, detaches queued write chains, closes any open IndexedDB handles,
   * clears all in-memory caches, and swaps to the per-user IndexedDB name.
   */
  setUserScope(userId: string | null | undefined): void {
    const normalized = typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : null;
    this.scopeEpoch += 1;
    this.activeUserScope = normalized;
    this.activeDbName = buildScopedStudioArtifactsDbName(normalized, this.baseDbName);
    this.opChains = new Map();
    this.close();
    for (const storeName of STUDIO_STORE_NAMES) {
      this.memoryStores[storeName].clear();
    }
    this.fallbackScopes.clear();
    this.scopeGenerations.clear();
  }

  private getGeneration(key: string): number {
    return this.scopeGenerations.get(key) ?? 0;
  }

  private async openScopedDatabase(
    targetDbName: string,
    expectedEpoch: number,
  ): Promise<IDBDatabase | null> {
    if (this.scopeEpoch !== expectedEpoch) return null;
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

  private readonly handleDbClosed = (closedDb: IDBDatabase): void => {
    this.openDbs.delete(closedDb);
  };

  private closeDbHandle(db: IDBDatabase | null): void {
    if (!db) return;
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
    this.handleDbClosed(db);
  }

  private isScopeWriteCurrent(key: string, expectedEpoch: number, targetGen: number): boolean {
    return this.scopeEpoch === expectedEpoch && this.getGeneration(key) === targetGen;
  }

  private enqueueOp<T>(
    key: string,
    expectedEpoch: number,
    staleFallback: T,
    op: () => Promise<T>,
  ): Promise<T> {
    const chains = this.opChains;
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(() => {
      if (this.scopeEpoch !== expectedEpoch) return staleFallback;
      return op();
    });
    const settled = run
      .catch(() => undefined)
      .finally(() => {
        if (this.opChains === chains && chains.get(key) === settled) {
          chains.delete(key);
        }
      });
    chains.set(key, settled);
    return run;
  }

  private listMemoryByScope<K extends StudioStoreName>(
    storeName: K,
    scopeKind: StudioScopeKind,
    scopeId: string,
  ): StudioStoreRecordMap[K][] {
    const out: StudioStoreRecordMap[K][] = [];
    for (const record of this.memoryStores[storeName].values()) {
      if (record.scopeKind === scopeKind && record.scopeId === scopeId) {
        out.push(record);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  private replaceMemoryScope<K extends StudioStoreName>(
    storeName: K,
    scopeKind: StudioScopeKind,
    scopeId: string,
    records: readonly StudioStoreRecordMap[K][],
  ): void {
    const map = this.memoryStores[storeName];
    for (const [id, existing] of map.entries()) {
      if (existing.scopeKind === scopeKind && existing.scopeId === scopeId) {
        map.delete(id);
      }
    }
    for (const rec of records) {
      map.set(rec.id, rec);
    }
  }

  private clearMemoryScope(scopeKind: StudioScopeKind, scopeId: string): void {
    for (const storeName of STUDIO_STORE_NAMES) {
      const map = this.memoryStores[storeName];
      for (const [id, existing] of map.entries()) {
        if (existing.scopeKind === scopeKind && existing.scopeId === scopeId) {
          map.delete(id);
        }
      }
    }
    this.fallbackScopes.delete(scopeKey(scopeKind, scopeId));
  }

  async listByScope<K extends StudioStoreName>(
    storeName: K,
    scopeKind: StudioScopeKind,
    scopeId: string,
  ): Promise<StudioStoreRecordMap[K][]> {
    const key = scopeKey(scopeKind, scopeId);
    const expectedEpoch = this.scopeEpoch;
    const targetDbName = this.activeDbName;
    return this.enqueueOp(key, expectedEpoch, [] as StudioStoreRecordMap[K][], async () => {
      if (this.scopeEpoch !== expectedEpoch) return [];
      if (this.useMemoryOnly || this.fallbackScopes.has(key)) {
        return this.listMemoryByScope(storeName, scopeKind, scopeId);
      }
      const db = await this.openScopedDatabase(targetDbName, expectedEpoch);
      if (this.scopeEpoch !== expectedEpoch) return [];
      if (!db) {
        this.fallbackScopes.add(key);
        return this.listMemoryByScope(storeName, scopeKind, scopeId);
      }
      const records = await readScopeFromDb<StudioStoreRecordMap[K]>(
        db,
        storeName,
        scopeKind,
        scopeId,
        this.handleDbClosed,
      );
      if (this.scopeEpoch !== expectedEpoch) return [];
      if (records === null) {
        this.fallbackScopes.add(key);
        return this.listMemoryByScope(storeName, scopeKind, scopeId);
      }
      this.replaceMemoryScope(storeName, scopeKind, scopeId, records);
      return records.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    });
  }

  async putRecord<K extends StudioStoreName>(
    storeName: K,
    record: StudioStoreRecordMap[K],
    expectedGeneration?: number,
  ): Promise<StudioStoreRecordMap[K]> {
    const key = scopeKey(record.scopeKind, record.scopeId);
    const expectedEpoch = this.scopeEpoch;
    const targetDbName = this.activeDbName;
    const targetGen = expectedGeneration ?? this.getGeneration(key);
    if (this.getGeneration(key) !== targetGen) {
      return record;
    }
    return this.enqueueOp(key, expectedEpoch, record, async () => {
      if (!this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) {
        return record;
      }
      this.memoryStores[storeName].set(record.id, record);
      if (this.useMemoryOnly) return record;

      const db = await this.openScopedDatabase(targetDbName, expectedEpoch);
      if (!this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) {
        this.closeDbHandle(db);
        return record;
      }
      if (!db) {
        this.fallbackScopes.add(key);
        return record;
      }
      const ok = await runDbMutation(
        db,
        [storeName],
        (tx) => {
          tx.objectStore(storeName).put(record);
        },
        this.handleDbClosed,
      );
      if (!ok && this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) {
        this.fallbackScopes.add(key);
      }
      return record;
    });
  }

  async replaceScopeRecords<K extends StudioStoreName>(
    storeName: K,
    scopeKind: StudioScopeKind,
    scopeId: string,
    records: readonly StudioStoreRecordMap[K][],
    expectedGeneration?: number,
  ): Promise<StudioStoreRecordMap[K][]> {
    const key = scopeKey(scopeKind, scopeId);
    const expectedEpoch = this.scopeEpoch;
    const targetDbName = this.activeDbName;
    const targetGen = expectedGeneration ?? this.getGeneration(key);
    if (this.getGeneration(key) !== targetGen) {
      return [];
    }
    const normalized = records.map((rec) => ({ ...rec, scopeKind, scopeId }));
    return this.enqueueOp(key, expectedEpoch, [] as StudioStoreRecordMap[K][], async () => {
      if (!this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) return [];
      this.replaceMemoryScope(storeName, scopeKind, scopeId, normalized);
      if (this.useMemoryOnly) return [...normalized];

      const db = await this.openScopedDatabase(targetDbName, expectedEpoch);
      if (!this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) {
        this.closeDbHandle(db);
        return [];
      }
      if (!db) {
        this.fallbackScopes.add(key);
        return [...normalized];
      }
      const ok = await runDbMutation(
        db,
        [storeName],
        (tx) => replaceScopeInTransaction(tx, storeName, scopeKind, scopeId, normalized),
        this.handleDbClosed,
      );
      if (!ok && this.isScopeWriteCurrent(key, expectedEpoch, targetGen)) {
        this.fallbackScopes.add(key);
      }
      return [...normalized];
    });
  }

  async deleteRecord<K extends StudioStoreName>(
    storeName: K,
    id: string,
    scope?: StudioScopeRef,
  ): Promise<void> {
    const expectedEpoch = this.scopeEpoch;
    const targetDbName = this.activeDbName;
    const existing = this.memoryStores[storeName].get(id);
    const resolvedKey = scope
      ? scopeKey(scope.scopeKind, scope.scopeId)
      : existing
        ? scopeKey(existing.scopeKind, existing.scopeId)
        : `__global__::${storeName}`;

    await this.enqueueOp(resolvedKey, expectedEpoch, undefined, async () => {
      if (this.scopeEpoch !== expectedEpoch) return;
      this.memoryStores[storeName].delete(id);
      if (this.useMemoryOnly) return;

      const db = await this.openScopedDatabase(targetDbName, expectedEpoch);
      if (this.scopeEpoch !== expectedEpoch) return;
      if (!db) {
        if (scope || existing) this.fallbackScopes.add(resolvedKey);
        return;
      }
      const ok = await runDbMutation(
        db,
        [storeName],
        (tx) => {
          tx.objectStore(storeName).delete(id);
        },
        this.handleDbClosed,
      );
      if (!ok && this.scopeEpoch === expectedEpoch && (scope || existing)) {
        this.fallbackScopes.add(resolvedKey);
      }
    });
  }

  async deleteScope(scopeKind: StudioScopeKind, scopeId: string): Promise<void> {
    const key = scopeKey(scopeKind, scopeId);
    const expectedEpoch = this.scopeEpoch;
    const targetDbName = this.activeDbName;
    this.scopeGenerations.set(key, this.getGeneration(key) + 1);
    this.clearMemoryScope(scopeKind, scopeId);

    await this.enqueueOp(key, expectedEpoch, undefined, async () => {
      if (this.scopeEpoch !== expectedEpoch) return;
      this.clearMemoryScope(scopeKind, scopeId);
      if (this.useMemoryOnly) return;

      const db = await this.openScopedDatabase(targetDbName, expectedEpoch);
      if (this.scopeEpoch !== expectedEpoch || !db) return;
      await runDbMutation(
        db,
        STUDIO_STORE_NAMES,
        (tx) => {
          for (const storeName of STUDIO_STORE_NAMES) {
            const store = tx.objectStore(storeName);
            const idx = store.index('by_scope');
            const req = idx.getAllKeys([scopeKind, scopeId]);
            req.onsuccess = () => {
              const keys = Array.isArray(req.result) ? req.result : [];
              for (const recordKey of keys) {
                store.delete(recordKey);
              }
            };
          }
        },
        this.handleDbClosed,
      );
    });
  }

  async deleteScopes(scopes: readonly StudioScopeRef[]): Promise<void> {
    await Promise.all(scopes.map((s) => this.deleteScope(s.scopeKind, s.scopeId)));
  }

  // Convenience typed Action Hub helpers
  listActionItems(scope: StudioScopeRef): Promise<StudioActionItem[]> {
    return this.listByScope('action_items', scope.scopeKind, scope.scopeId);
  }

  saveActionItem(
    item: StudioActionItem,
    expectedGeneration?: number,
  ): Promise<StudioActionItem> {
    return this.putRecord('action_items', item, expectedGeneration);
  }

  saveActionItems(
    scope: StudioScopeRef,
    items: readonly StudioActionItem[],
    expectedGeneration?: number,
  ): Promise<StudioActionItem[]> {
    return this.replaceScopeRecords(
      'action_items',
      scope.scopeKind,
      scope.scopeId,
      items,
      expectedGeneration,
    );
  }

  deleteActionItem(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('action_items', id, scope);
  }

  // Convenience typed Mindmap Studio helpers
  listMindmaps(scope: StudioScopeRef): Promise<MindmapDocument[]> {
    return this.listByScope('mindmaps', scope.scopeKind, scope.scopeId);
  }

  saveMindmap(doc: MindmapDocument, expectedGeneration?: number): Promise<MindmapDocument> {
    return this.putRecord('mindmaps', doc, expectedGeneration);
  }

  deleteMindmap(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('mindmaps', id, scope);
  }

  // Convenience typed Practice & Recall helpers
  listQuizzes(scope: StudioScopeRef): Promise<StudioQuizSet[]> {
    return this.listByScope('quizzes', scope.scopeKind, scope.scopeId);
  }

  saveQuiz(quiz: StudioQuizSet, expectedGeneration?: number): Promise<StudioQuizSet> {
    return this.putRecord('quizzes', quiz, expectedGeneration);
  }

  replaceScopeQuizzes(
    scope: StudioScopeRef,
    quizzes: readonly StudioQuizSet[],
    expectedGeneration?: number,
  ): Promise<StudioQuizSet[]> {
    return this.replaceScopeRecords(
      'quizzes',
      scope.scopeKind,
      scope.scopeId,
      quizzes,
      expectedGeneration,
    );
  }

  deleteQuiz(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('quizzes', id, scope);
  }

  listFlashcardDecks(scope: StudioScopeRef): Promise<StudioFlashcardDeck[]> {
    return this.listByScope('flashcard_decks', scope.scopeKind, scope.scopeId);
  }

  saveFlashcardDeck(
    deck: StudioFlashcardDeck,
    expectedGeneration?: number,
  ): Promise<StudioFlashcardDeck> {
    return this.putRecord('flashcard_decks', deck, expectedGeneration);
  }

  deleteFlashcardDeck(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('flashcard_decks', id, scope);
  }

  // Convenience typed Report Studio helpers
  listReports(scope: StudioScopeRef): Promise<StudioReportDocument[]> {
    return this.listByScope('reports', scope.scopeKind, scope.scopeId);
  }

  saveReport(
    doc: StudioReportDocument,
    expectedGeneration?: number,
  ): Promise<StudioReportDocument> {
    return this.putRecord('reports', doc, expectedGeneration);
  }

  deleteReport(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('reports', id, scope);
  }

  async getScopeCounts(
    scope: StudioScopeRef,
    nowMs: number = Date.now(),
  ): Promise<StudioStoreScopeCounts> {
    const [mindmaps, actions, quizzes, decks, reports] = await Promise.all([
      this.listByScope('mindmaps', scope.scopeKind, scope.scopeId),
      this.listByScope('action_items', scope.scopeKind, scope.scopeId),
      this.listByScope('quizzes', scope.scopeKind, scope.scopeId),
      this.listByScope('flashcard_decks', scope.scopeKind, scope.scopeId),
      this.listByScope('reports', scope.scopeKind, scope.scopeId),
    ]);

    let openActionCount = 0;
    let clarifyActionCount = 0;
    for (const item of actions) {
      if (item.status !== 'done') openActionCount += 1;
      if (item.status === 'needs_clarification') clarifyActionCount += 1;
    }

    let dueFlashcardCount = 0;
    for (const deck of decks) {
      for (const card of deck.cards) {
        if (card.srs.dueAt <= nowMs) dueFlashcardCount += 1;
      }
    }

    return {
      mindmapCount: mindmaps.length,
      openActionCount,
      totalActionCount: actions.length,
      clarifyActionCount,
      quizCount: quizzes.length,
      dueFlashcardCount,
      reportCount: reports.length,
    };
  }

  resetMemoryOnlyForTests(): void {
    for (const storeName of STUDIO_STORE_NAMES) {
      this.memoryStores[storeName].clear();
    }
    this.fallbackScopes.clear();
    this.scopeGenerations.clear();
  }
}

let sharedStudioStore: StudioArtifactsStore | null = null;

export function getSharedStudioArtifactsStore(): StudioArtifactsStore {
  if (!sharedStudioStore) {
    sharedStudioStore = new StudioArtifactsStore();
  }
  return sharedStudioStore;
}
