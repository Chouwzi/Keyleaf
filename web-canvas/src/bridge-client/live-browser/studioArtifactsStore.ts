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

export class StudioArtifactsStore {
  private readonly dbName: string;
  private readonly useMemoryOnly: boolean;
  private readonly memoryStores: { [K in StudioStoreName]: Map<string, StudioStoreRecordMap[K]> } = {
    mindmaps: new Map(),
    action_items: new Map(),
    quizzes: new Map(),
    flashcard_decks: new Map(),
    reports: new Map(),
  };
  private readonly fallbackScopes = new Set<string>();
  private readonly opChains = new Map<string, Promise<unknown>>();
  private readonly scopeGenerations = new Map<string, number>();

  constructor(options: StudioArtifactsStoreOptions = {}) {
    this.dbName = options.dbName ?? STUDIO_ARTIFACTS_DB_NAME;
    this.useMemoryOnly = options.useMemoryOnly === true;
  }

  private getGeneration(key: string): number {
    return this.scopeGenerations.get(key) ?? 0;
  }

  private enqueueOp<T>(key: string, op: () => Promise<T>): Promise<T> {
    const prev = this.opChains.get(key) ?? Promise.resolve();
    const run = prev.then(op);
    const settled = run
      .catch(() => undefined)
      .finally(() => {
        if (this.opChains.get(key) === settled) {
          this.opChains.delete(key);
        }
      });
    this.opChains.set(key, settled);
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
    return this.enqueueOp(key, async () => {
      if (this.useMemoryOnly || this.fallbackScopes.has(key)) {
        return this.listMemoryByScope(storeName, scopeKind, scopeId);
      }
      const db = await openStudioDatabase(this.dbName);
      if (!db) {
        this.fallbackScopes.add(key);
        return this.listMemoryByScope(storeName, scopeKind, scopeId);
      }
      const records = await readScopeFromDb<StudioStoreRecordMap[K]>(
        db,
        storeName,
        scopeKind,
        scopeId,
      );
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
  ): Promise<StudioStoreRecordMap[K]> {
    const key = scopeKey(record.scopeKind, record.scopeId);
    const expectedGen = this.getGeneration(key);
    return this.enqueueOp(key, async () => {
      if (this.getGeneration(key) !== expectedGen) return record;
      this.memoryStores[storeName].set(record.id, record);
      if (this.useMemoryOnly) return record;

      const db = await openStudioDatabase(this.dbName);
      if (!db) {
        this.fallbackScopes.add(key);
        return record;
      }
      const ok = await runDbMutation(db, [storeName], (tx) => {
        tx.objectStore(storeName).put(record);
      });
      if (!ok) {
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
  ): Promise<StudioStoreRecordMap[K][]> {
    const key = scopeKey(scopeKind, scopeId);
    const expectedGen = this.getGeneration(key);
    const normalized = records.map((rec) => ({ ...rec, scopeKind, scopeId }));
    return this.enqueueOp(key, async () => {
      if (this.getGeneration(key) !== expectedGen) return [];
      this.replaceMemoryScope(storeName, scopeKind, scopeId, normalized);
      if (this.useMemoryOnly) return [...normalized];

      const db = await openStudioDatabase(this.dbName);
      if (!db) {
        this.fallbackScopes.add(key);
        return [...normalized];
      }
      const ok = await runDbMutation(db, [storeName], (tx) => {
        const store = tx.objectStore(storeName);
        const idx = store.index('by_scope');
        const keysReq = idx.getAllKeys([scopeKind, scopeId]);
        keysReq.onsuccess = () => {
          const existingKeys = Array.isArray(keysReq.result) ? keysReq.result : [];
          for (const existingKey of existingKeys) {
            store.delete(existingKey);
          }
          for (const rec of normalized) {
            store.put(rec);
          }
        };
      });
      if (!ok) {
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
    const existing = this.memoryStores[storeName].get(id);
    const resolvedKey = scope
      ? scopeKey(scope.scopeKind, scope.scopeId)
      : existing
        ? scopeKey(existing.scopeKind, existing.scopeId)
        : `__global__::${storeName}`;

    await this.enqueueOp(resolvedKey, async () => {
      this.memoryStores[storeName].delete(id);
      if (this.useMemoryOnly) return;

      const db = await openStudioDatabase(this.dbName);
      if (!db) {
        if (scope || existing) this.fallbackScopes.add(resolvedKey);
        return;
      }
      const ok = await runDbMutation(db, [storeName], (tx) => {
        tx.objectStore(storeName).delete(id);
      });
      if (!ok && (scope || existing)) {
        this.fallbackScopes.add(resolvedKey);
      }
    });
  }

  async deleteScope(scopeKind: StudioScopeKind, scopeId: string): Promise<void> {
    const key = scopeKey(scopeKind, scopeId);
    this.scopeGenerations.set(key, this.getGeneration(key) + 1);
    this.clearMemoryScope(scopeKind, scopeId);

    await this.enqueueOp(key, async () => {
      this.clearMemoryScope(scopeKind, scopeId);
      if (this.useMemoryOnly) return;

      const db = await openStudioDatabase(this.dbName);
      if (!db) return;
      await runDbMutation(db, STUDIO_STORE_NAMES, (tx) => {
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
      });
    });
  }

  async deleteScopes(scopes: readonly StudioScopeRef[]): Promise<void> {
    await Promise.all(scopes.map((s) => this.deleteScope(s.scopeKind, s.scopeId)));
  }

  // Convenience typed Action Hub helpers
  listActionItems(scope: StudioScopeRef): Promise<StudioActionItem[]> {
    return this.listByScope('action_items', scope.scopeKind, scope.scopeId);
  }

  saveActionItem(item: StudioActionItem): Promise<StudioActionItem> {
    return this.putRecord('action_items', item);
  }

  saveActionItems(
    scope: StudioScopeRef,
    items: readonly StudioActionItem[],
  ): Promise<StudioActionItem[]> {
    return this.replaceScopeRecords('action_items', scope.scopeKind, scope.scopeId, items);
  }

  deleteActionItem(id: string, scope?: StudioScopeRef): Promise<void> {
    return this.deleteRecord('action_items', id, scope);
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
