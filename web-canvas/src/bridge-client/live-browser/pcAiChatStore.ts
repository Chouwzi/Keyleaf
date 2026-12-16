import type {
  AiChatCreateThreadInput,
  AiChatGroundedSource,
  AiChatScope,
  AiChatThinkingPreset,
  AiChatThread,
  AiChatTurn,
  AiChatUpdateThreadPatch,
} from '../aiChatTypes';
import type { CourseQaCitation, CourseQaTurn } from '../courseQaTypes';
import { foldVietnameseText } from '../notebookStore';

export const PC_AI_CHAT_DB_NAME = 'keyleaf_pc_ai_chats_v1';
export const PC_AI_CHAT_DB_VERSION = 1;
export const PC_AI_CHAT_THREAD_STORE = 'threads';
export const MAX_AI_CHAT_THREADS = 200;

const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const SCOPE_KEY_UNSAFE_RE = /[^a-zA-Z0-9_-]/g;
const MAX_TITLE_LENGTH = 120;

export function buildScopedAiChatDbName(userId: string | null | undefined): string {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return PC_AI_CHAT_DB_NAME;
  const safe = trimmed.replace(SCOPE_KEY_UNSAFE_RE, '_').slice(0, 48);
  return safe ? `${PC_AI_CHAT_DB_NAME}__u_${safe}` : PC_AI_CHAT_DB_NAME;
}

export interface AiChatPersistenceAdapter {
  getAll(): Promise<AiChatThread[]>;
  get(id: string): Promise<AiChatThread | undefined>;
  put(thread: AiChatThread): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
  close?(): void;
}

export interface PcAiChatStoreOptions {
  adapter?: AiChatPersistenceAdapter | null;
  forceMemory?: boolean;
  clock?: () => number;
  maxThreads?: number;
}

export function sanitizeAiChatTitle(raw: string | undefined, fallback = 'New chat'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, MAX_TITLE_LENGTH).trimEnd() || fallback;
}

export function deriveThreadTitleFromPrompt(prompt: string): string {
  const cleaned = sanitizeAiChatTitle(prompt, '');
  if (!cleaned) return 'New chat';
  if (cleaned.length <= 64) return cleaned;
  const cut = cleaned.slice(0, 64);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= 24 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

function normalizeScope(raw: unknown): AiChatScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'general' };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.kind === 'library') return { kind: 'library' };
  if (rec.kind === 'course' && typeof rec.courseId === 'string' && rec.courseId.trim().length > 0) {
    return { kind: 'course', courseId: rec.courseId.trim() };
  }
  if (
    rec.kind === 'lecture' &&
    typeof rec.courseId === 'string' &&
    rec.courseId.trim().length > 0 &&
    typeof rec.lectureId === 'string' &&
    rec.lectureId.trim().length > 0
  ) {
    return { kind: 'lecture', courseId: rec.courseId.trim(), lectureId: rec.lectureId.trim() };
  }
  return { kind: 'general' };
}

function normalizeThinkingPreset(raw: unknown): AiChatThinkingPreset {
  if (raw === 'fast' || raw === 'deep' || raw === 'auto') return raw;
  return 'auto';
}

function cloneCitation(c: CourseQaCitation): CourseQaCitation {
  return {
    key: c.key,
    lectureId: c.lectureId,
    lectureTitle: c.lectureTitle,
    ...(c.courseTitle ? { courseTitle: c.courseTitle } : {}),
    label: c.label,
    blockId: c.blockId ?? null,
    audioStartMs: c.audioStartMs ?? null,
  };
}

function cloneGroundedSource(s: AiChatGroundedSource): AiChatGroundedSource {
  return {
    courseId: s.courseId,
    courseTitle: s.courseTitle,
    lectureId: s.lectureId,
    lectureTitle: s.lectureTitle,
    matchedPassages: s.matchedPassages,
  };
}

function cloneTurn(turn: AiChatTurn): AiChatTurn {
  return {
    id: turn.id,
    role: turn.role,
    contentMd: turn.contentMd,
    createdAt: turn.createdAt,
    ...(turn.citations ? { citations: turn.citations.map(cloneCitation) } : {}),
    ...(turn.groundedSources
      ? { groundedSources: turn.groundedSources.map(cloneGroundedSource) }
      : {}),
    ...(typeof turn.lecturesUsed === 'number' ? { lecturesUsed: turn.lecturesUsed } : {}),
    ...(turn.scopeSnapshot ? { scopeSnapshot: normalizeScope(turn.scopeSnapshot) } : {}),
    ...(turn.thinkingUsed ? { thinkingUsed: normalizeThinkingPreset(turn.thinkingUsed) } : {}),
    ...(turn.aborted ? { aborted: true } : {}),
  };
}

function cloneThread(thread: AiChatThread): AiChatThread {
  return {
    id: thread.id,
    title: sanitizeAiChatTitle(thread.title),
    pinned: Boolean(thread.pinned),
    scope: normalizeScope(thread.scope),
    thinkingPreset: normalizeThinkingPreset(thread.thinkingPreset),
    turns: Array.isArray(thread.turns) ? thread.turns.map(cloneTurn) : [],
    createdAt: Number.isFinite(thread.createdAt) ? thread.createdAt : 0,
    updatedAt: Number.isFinite(thread.updatedAt) ? thread.updatedAt : 0,
  };
}

function sortThreads(threads: readonly AiChatThread[]): AiChatThread[] {
  return [...threads].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
}

function convertCourseQaTurnsToAiChatTurns(
  turns: readonly CourseQaTurn[],
  scope: AiChatScope,
): AiChatTurn[] {
  return turns.map((turn) => ({
    id: turn.id,
    role: turn.role,
    contentMd: turn.contentMd,
    createdAt: turn.createdAt,
    ...(turn.citations ? { citations: turn.citations.map(cloneCitation) } : {}),
    ...(typeof turn.lecturesUsed === 'number' ? { lecturesUsed: turn.lecturesUsed } : {}),
    scopeSnapshot: normalizeScope(scope),
  }));
}

function createMemoryAdapter(): AiChatPersistenceAdapter {
  const backing = new Map<string, AiChatThread>();
  return {
    async getAll(): Promise<AiChatThread[]> {
      return [...backing.values()].map(cloneThread);
    },
    async get(id: string): Promise<AiChatThread | undefined> {
      const found = backing.get(id);
      return found ? cloneThread(found) : undefined;
    },
    async put(thread: AiChatThread): Promise<void> {
      backing.set(thread.id, cloneThread(thread));
    },
    async delete(id: string): Promise<void> {
      backing.delete(id);
    },
    async clear(): Promise<void> {
      backing.clear();
    },
  };
}

function openAiChatDb(idb: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(dbName, PC_AI_CHAT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PC_AI_CHAT_THREAD_STORE)) {
        const store = db.createObjectStore(PC_AI_CHAT_THREAD_STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open local chat history.'));
  });
}

function createIndexedDbAdapter(idb: IDBFactory, dbName: string): AiChatPersistenceAdapter {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const getDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = openAiChatDb(idb, dbName).catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async getAll(): Promise<AiChatThread[]> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PC_AI_CHAT_THREAD_STORE, 'readonly');
        const req = tx.objectStore(PC_AI_CHAT_THREAD_STORE).getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? (req.result as AiChatThread[]) : [];
          resolve(rows.map(cloneThread));
        };
        req.onerror = () => reject(req.error ?? new Error('Could not read chat history.'));
      });
    },
    async get(id: string): Promise<AiChatThread | undefined> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PC_AI_CHAT_THREAD_STORE, 'readonly');
        const req = tx.objectStore(PC_AI_CHAT_THREAD_STORE).get(id);
        req.onsuccess = () => {
          const found = req.result as AiChatThread | undefined;
          resolve(found ? cloneThread(found) : undefined);
        };
        req.onerror = () => reject(req.error ?? new Error('Could not read chat thread.'));
      });
    },
    async put(thread: AiChatThread): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PC_AI_CHAT_THREAD_STORE, 'readwrite');
        tx.objectStore(PC_AI_CHAT_THREAD_STORE).put(cloneThread(thread));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not save chat thread.'));
        tx.onabort = () => reject(tx.error ?? new Error('Chat thread save aborted.'));
      });
    },
    async delete(id: string): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PC_AI_CHAT_THREAD_STORE, 'readwrite');
        tx.objectStore(PC_AI_CHAT_THREAD_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not delete chat thread.'));
        tx.onabort = () => reject(tx.error ?? new Error('Chat thread delete aborted.'));
      });
    },
    async clear(): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(PC_AI_CHAT_THREAD_STORE, 'readwrite');
        tx.objectStore(PC_AI_CHAT_THREAD_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not clear chat history.'));
        tx.onabort = () => reject(tx.error ?? new Error('Chat history clear aborted.'));
      });
    },
    close(): void {
      const pending = dbPromise;
      dbPromise = null;
      if (pending) {
        void pending.then((db) => db.close()).catch(() => undefined);
      }
    },
  };
}

function resolveDefaultIdb(): IDBFactory | null {
  try {
    if (typeof indexedDB !== 'undefined' && indexedDB !== null) {
      return indexedDB;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Web-local persistent multi-thread AI chat store (`keyleaf_pc_ai_chats_v1`).
 *
 * Guarantees:
 * - Graceful automatic fallback to an in-memory map when IndexedDB is unavailable or blocked
 *   (e.g. Firefox Private Browsing or restricted iframes).
 * - Non-poisonable serialized write queue (Guardrail S5 pattern).
 * - Hard 200-thread cap evicting oldest unpinned threads first.
 * - Diacritic-insensitive search across thread titles AND message content.
 * - Automatic scope healing & stale citation stripping when courses or lectures are deleted.
 */
export class PcAiChatStore {
  private primaryAdapter: AiChatPersistenceAdapter | null;
  private memoryFallback: AiChatPersistenceAdapter = createMemoryAdapter();
  private readonly customAdapterProvided: boolean;
  private readonly forceMemory: boolean;
  private readonly clock: () => number;
  private readonly maxThreads: number;
  private useMemoryOnly: boolean;
  private userScopeKey: string | null = null;
  private scopeEpoch = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private cachedThreads: Map<string, AiChatThread> | null = null;
  private readonly seedKeyToThreadId = new Map<string, string>();
  private readonly threadListeners = new Set<(threads: readonly AiChatThread[]) => void>();
  private seq = 0;

  constructor(options: PcAiChatStoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.maxThreads = Math.max(1, options.maxThreads ?? MAX_AI_CHAT_THREADS);
    this.forceMemory = Boolean(options.forceMemory);
    this.customAdapterProvided = options.adapter !== undefined;
    if (this.forceMemory) {
      this.primaryAdapter = null;
      this.useMemoryOnly = true;
    } else if (options.adapter !== undefined) {
      this.primaryAdapter = options.adapter;
      this.useMemoryOnly = options.adapter === null;
    } else {
      const idb = resolveDefaultIdb();
      this.primaryAdapter = idb ? createIndexedDbAdapter(idb, PC_AI_CHAT_DB_NAME) : null;
      this.useMemoryOnly = this.primaryAdapter === null;
    }
  }

  /**
   * Cross-account isolation (#221 parity): switches the IndexedDB database name and clears
   * in-memory thread caches when signing out or changing cloud accounts so User A's chats
   * never bleed into User B's session.
   */
  setUserScope(userId: string | null): void {
    const nextScope = typeof userId === 'string' && userId.trim().length > 0 ? userId.trim() : null;
    this.scopeEpoch += 1;
    this.userScopeKey = nextScope;
    this.writeChain = Promise.resolve();
    this.cachedThreads = null;
    this.seedKeyToThreadId.clear();
    this.memoryFallback = createMemoryAdapter();
    if (!this.customAdapterProvided) {
      this.primaryAdapter?.close?.();
      if (this.forceMemory) {
        this.primaryAdapter = null;
        this.useMemoryOnly = true;
      } else {
        const idb = resolveDefaultIdb();
        this.primaryAdapter = idb
          ? createIndexedDbAdapter(idb, buildScopedAiChatDbName(nextScope))
          : null;
        this.useMemoryOnly = this.primaryAdapter === null;
      }
    }
    for (const listener of this.threadListeners) {
      listener([]);
    }
  }

  getUserScope(): string | null {
    return this.userScopeKey;
  }

  isUsingMemoryFallback(): boolean {
    return this.useMemoryOnly;
  }

  subscribeThreads(listener: (threads: readonly AiChatThread[]) => void): () => void {
    this.threadListeners.add(listener);
    return () => {
      this.threadListeners.delete(listener);
    };
  }

  private emitThreads(epoch: number): void {
    if (this.scopeEpoch !== epoch || !this.cachedThreads || this.threadListeners.size === 0) return;
    const sorted = sortThreads([...this.cachedThreads.values()]).map(cloneThread);
    for (const listener of this.threadListeners) {
      listener(sorted);
    }
  }

  private enqueue<T>(task: (epoch: number) => Promise<T>): Promise<T> {
    const epoch = this.scopeEpoch;
    const run = this.writeChain.then(() => task(epoch));
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureCacheLoadedUnsafe(epoch: number): Promise<Map<string, AiChatThread> | null> {
    if (this.scopeEpoch !== epoch) return null;
    if (this.cachedThreads) return this.cachedThreads;
    const adapter = this.primaryAdapter;
    const memory = this.memoryFallback;
    const memoryOnly = this.useMemoryOnly;
    let rows: AiChatThread[];
    if (!memoryOnly && adapter) {
      try {
        rows = await adapter.getAll();
      } catch {
        if (this.scopeEpoch !== epoch) return null;
        this.useMemoryOnly = true;
        rows = await memory.getAll();
      }
    } else {
      rows = await memory.getAll();
    }
    if (this.scopeEpoch !== epoch) return null;
    const map = new Map<string, AiChatThread>();
    for (const row of rows) {
      const normalized = cloneThread(row);
      map.set(normalized.id, normalized);
    }
    this.cachedThreads = map;
    return map;
  }

  private async persistPutUnsafe(thread: AiChatThread, epoch: number): Promise<void> {
    if (this.scopeEpoch !== epoch) return;
    const adapter = this.primaryAdapter;
    const memory = this.memoryFallback;
    if (!this.useMemoryOnly && adapter) {
      try {
        await adapter.put(thread);
        return;
      } catch {
        if (this.scopeEpoch !== epoch) return;
        this.useMemoryOnly = true;
        await this.mirrorCacheToMemoryUnsafe(epoch);
      }
    }
    if (this.scopeEpoch !== epoch) return;
    await memory.put(thread);
  }

  private async persistDeleteUnsafe(id: string, epoch: number): Promise<void> {
    if (this.scopeEpoch !== epoch) return;
    const adapter = this.primaryAdapter;
    const memory = this.memoryFallback;
    if (!this.useMemoryOnly && adapter) {
      try {
        await adapter.delete(id);
        return;
      } catch {
        if (this.scopeEpoch !== epoch) return;
        this.useMemoryOnly = true;
        await this.mirrorCacheToMemoryUnsafe(epoch);
      }
    }
    if (this.scopeEpoch !== epoch) return;
    await memory.delete(id);
  }

  private async mirrorCacheToMemoryUnsafe(epoch: number): Promise<void> {
    if (this.scopeEpoch !== epoch) return;
    const memory = this.memoryFallback;
    await memory.clear();
    if (this.scopeEpoch !== epoch || !this.cachedThreads) return;
    for (const thread of this.cachedThreads.values()) {
      if (this.scopeEpoch !== epoch) return;
      await memory.put(thread);
    }
  }

  private async enforceCapUnsafe(cache: Map<string, AiChatThread>, epoch: number): Promise<void> {
    if (this.scopeEpoch !== epoch || cache.size <= this.maxThreads) return;
    const candidates = [...cache.values()].sort((a, b) => {
      // Evict unpinned oldest first; only evict pinned if every thread is pinned
      if (a.pinned !== b.pinned) return a.pinned ? 1 : -1;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return a.id.localeCompare(b.id);
    });
    const toRemove = cache.size - this.maxThreads;
    for (let i = 0; i < toRemove && i < candidates.length; i += 1) {
      if (this.scopeEpoch !== epoch) return;
      const victim = candidates[i]!;
      cache.delete(victim.id);
      await this.persistDeleteUnsafe(victim.id, epoch);
    }
  }

  private nextThreadId(): string {
    this.seq += 1;
    return `chat_${this.clock().toString(36)}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`;
  }

  async listThreads(): Promise<readonly AiChatThread[]> {
    return this.enqueue(async (epoch) => {
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) return [];
      return sortThreads([...cache.values()]).map(cloneThread);
    });
  }

  async getThread(threadId: string): Promise<AiChatThread | null> {
    return this.enqueue(async (epoch) => {
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) return null;
      const found = cache.get(threadId);
      return found ? cloneThread(found) : null;
    });
  }

  createThread(input: AiChatCreateThreadInput): Promise<AiChatThread> {
    return this.enqueue(async (epoch) => {
      const scope = normalizeScope(input.scope);
      const thinkingPreset = normalizeThinkingPreset(input.thinkingPreset);
      const seededTurns = input.seedTurns
        ? convertCourseQaTurnsToAiChatTurns(input.seedTurns, scope)
        : [];
      const firstUserPrompt = seededTurns.find((turn) => turn.role === 'user')?.contentMd ?? '';
      const resolvedTitle = input.title
        ? sanitizeAiChatTitle(input.title)
        : firstUserPrompt
          ? deriveThreadTitleFromPrompt(firstUserPrompt)
          : 'New chat';

      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) {
        const now = this.clock();
        return {
          id: this.nextThreadId(),
          title: resolvedTitle,
          pinned: false,
          scope,
          thinkingPreset,
          turns: seededTurns,
          createdAt: now,
          updatedAt: now,
        };
      }

      if (input.seedFromKey) {
        const existingId = this.seedKeyToThreadId.get(input.seedFromKey);
        const existing = existingId ? cache.get(existingId) : undefined;
        if (existing) {
          const now = this.clock();
          const updated: AiChatThread = {
            ...existing,
            scope,
            ...(input.thinkingPreset ? { thinkingPreset } : {}),
            ...(seededTurns.length >= existing.turns.length ? { turns: seededTurns } : {}),
            title:
              existing.title === 'New chat' && resolvedTitle !== 'New chat'
                ? resolvedTitle
                : existing.title,
            updatedAt: now,
          };
          cache.set(updated.id, updated);
          await this.persistPutUnsafe(updated, epoch);
          this.emitThreads(epoch);
          return cloneThread(updated);
        }
      }

      const now = this.clock();
      const thread: AiChatThread = {
        id: this.nextThreadId(),
        title: resolvedTitle,
        pinned: false,
        scope,
        thinkingPreset,
        turns: seededTurns,
        createdAt: now,
        updatedAt: now,
      };
      cache.set(thread.id, thread);
      if (input.seedFromKey) {
        this.seedKeyToThreadId.set(input.seedFromKey, thread.id);
      }
      await this.persistPutUnsafe(thread, epoch);
      await this.enforceCapUnsafe(cache, epoch);
      this.emitThreads(epoch);
      return cloneThread(thread);
    });
  }

  saveThread(thread: AiChatThread): Promise<AiChatThread> {
    return this.enqueue(async (epoch) => {
      const normalized = cloneThread(thread);
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) return normalized;
      cache.set(normalized.id, normalized);
      await this.persistPutUnsafe(normalized, epoch);
      await this.enforceCapUnsafe(cache, epoch);
      this.emitThreads(epoch);
      return cloneThread(normalized);
    });
  }

  updateThreadMeta(
    threadId: string,
    patch: AiChatUpdateThreadPatch,
  ): Promise<AiChatThread | null> {
    return this.enqueue(async (epoch) => {
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) return null;
      const existing = cache.get(threadId);
      if (!existing) return null;
      const updated: AiChatThread = {
        ...existing,
        ...(patch.title !== undefined ? { title: sanitizeAiChatTitle(patch.title, existing.title) } : {}),
        ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
        ...(patch.scope !== undefined ? { scope: normalizeScope(patch.scope) } : {}),
        ...(patch.thinkingPreset !== undefined
          ? { thinkingPreset: normalizeThinkingPreset(patch.thinkingPreset) }
          : {}),
        updatedAt: this.clock(),
      };
      cache.set(updated.id, updated);
      await this.persistPutUnsafe(updated, epoch);
      this.emitThreads(epoch);
      return cloneThread(updated);
    });
  }

  deleteThread(threadId: string): Promise<boolean> {
    return this.enqueue(async (epoch) => {
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) return false;
      if (!cache.has(threadId)) return false;
      cache.delete(threadId);
      for (const [seedKey, mappedId] of this.seedKeyToThreadId.entries()) {
        if (mappedId === threadId) {
          this.seedKeyToThreadId.delete(seedKey);
        }
      }
      await this.persistDeleteUnsafe(threadId, epoch);
      this.emitThreads(epoch);
      return true;
    });
  }

  async searchThreads(query: string): Promise<readonly AiChatThread[]> {
    const all = await this.listThreads();
    const foldedQuery = foldVietnameseText(query).replace(/\s+/g, ' ').trim();
    if (!foldedQuery) return all;

    return all.filter((thread) => {
      if (foldVietnameseText(thread.title).includes(foldedQuery)) {
        return true;
      }
      for (const turn of thread.turns) {
        if (foldVietnameseText(turn.contentMd).includes(foldedQuery)) {
          return true;
        }
      }
      return false;
    });
  }

  /**
   * Transitions any thread scoped to a deleted course or lecture back to `{ kind: 'general' }`
   * and strips stale citations/groundedSources referencing deleted lectures or courses.
   */
  healDeletedEntities(
    deletedCourseIds: ReadonlySet<string>,
    deletedLectureIds: ReadonlySet<string>,
  ): Promise<{ affectedThreadIds: string[] }> {
    return this.enqueue(async (epoch) => {
      if (deletedCourseIds.size === 0 && deletedLectureIds.size === 0) {
        return { affectedThreadIds: [] };
      }
      const cache = await this.ensureCacheLoadedUnsafe(epoch);
      if (!cache || this.scopeEpoch !== epoch) {
        return { affectedThreadIds: [] };
      }
      const affectedThreadIds: string[] = [];
      let anyChanged = false;

      for (const thread of cache.values()) {
        if (this.scopeEpoch !== epoch) {
          return { affectedThreadIds: [] };
        }
        let scopeHealed = false;
        let nextScope = thread.scope;
        if (thread.scope.kind === 'course' && deletedCourseIds.has(thread.scope.courseId)) {
          nextScope = { kind: 'general' };
          scopeHealed = true;
        } else if (
          thread.scope.kind === 'lecture' &&
          (deletedCourseIds.has(thread.scope.courseId) ||
            deletedLectureIds.has(thread.scope.lectureId))
        ) {
          nextScope = { kind: 'general' };
          scopeHealed = true;
        }

        let turnsChanged = false;
        const nextTurns = thread.turns.map((turn) => {
          let nextCitations = turn.citations;
          if (turn.citations && turn.citations.length > 0) {
            const filtered = turn.citations.filter((c) => !deletedLectureIds.has(c.lectureId));
            if (filtered.length !== turn.citations.length) {
              nextCitations = filtered;
              turnsChanged = true;
            }
          }

          let nextGrounded = turn.groundedSources;
          if (turn.groundedSources && turn.groundedSources.length > 0) {
            const filtered = turn.groundedSources.filter(
              (s) => !deletedLectureIds.has(s.lectureId) && !deletedCourseIds.has(s.courseId),
            );
            if (filtered.length !== turn.groundedSources.length) {
              nextGrounded = filtered;
              turnsChanged = true;
            }
          }

          let nextSnapshot = turn.scopeSnapshot;
          if (
            turn.scopeSnapshot &&
            ((turn.scopeSnapshot.kind === 'course' &&
              deletedCourseIds.has(turn.scopeSnapshot.courseId)) ||
              (turn.scopeSnapshot.kind === 'lecture' &&
                (deletedCourseIds.has(turn.scopeSnapshot.courseId) ||
                  deletedLectureIds.has(turn.scopeSnapshot.lectureId))))
          ) {
            nextSnapshot = { kind: 'general' };
            turnsChanged = true;
          }

          if (
            nextCitations === turn.citations &&
            nextGrounded === turn.groundedSources &&
            nextSnapshot === turn.scopeSnapshot
          ) {
            return turn;
          }

          return {
            ...turn,
            ...(nextCitations !== undefined ? { citations: nextCitations } : {}),
            ...(nextGrounded !== undefined ? { groundedSources: nextGrounded } : {}),
            ...(nextSnapshot !== undefined ? { scopeSnapshot: nextSnapshot } : {}),
          };
        });

        if (scopeHealed || turnsChanged) {
          anyChanged = true;
          if (scopeHealed) {
            affectedThreadIds.push(thread.id);
          }
          const updated: AiChatThread = {
            ...thread,
            scope: nextScope,
            turns: nextTurns,
          };
          cache.set(updated.id, updated);
          await this.persistPutUnsafe(updated, epoch);
        }
      }

      if (anyChanged) {
        this.emitThreads(epoch);
      }
      return { affectedThreadIds };
    });
  }
}
