import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudioActionItem } from '../../shared/studioArtifactTypes';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { createIntentRequest } from '../hostLink';
import {
  STUDIO_ARTIFACTS_DB_NAME,
  StudioArtifactsStore,
  buildScopedStudioArtifactsDbName,
} from './studioArtifactsStore';

function makeAction(overrides: Partial<StudioActionItem> = {}): StudioActionItem {
  return {
    id: 'act_1',
    schemaVersion: 1,
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    title: 'Review Dijkstra negative-weight counterexample',
    status: 'open',
    assignee: 'Minh',
    isMine: false,
    dueDate: 'Friday',
    dueIsoDate: null,
    priority: 'high',
    category: 'exam_prep',
    origin: 'ai',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('StudioArtifactsStore — IndexedDB CRUD, memory fallback & cascade cleanup', () => {
  it('supports full CRUD, scope isolation, and counts in memory mode', async () => {
    const store = new StudioArtifactsStore({ useMemoryOnly: true });

    await store.saveActionItem(makeAction({ id: 'a1', scopeKind: 'lecture', scopeId: 'lec_1' }));
    await store.saveActionItem(
      makeAction({
        id: 'a2',
        scopeKind: 'lecture',
        scopeId: 'lec_1',
        status: 'needs_clarification',
        assignee: null,
      }),
    );
    await store.saveActionItem(
      makeAction({ id: 'a3', scopeKind: 'lecture', scopeId: 'lec_1', status: 'done' }),
    );
    await store.saveActionItem(makeAction({ id: 'c1', scopeKind: 'course', scopeId: 'crs_1' }));

    const lecItems = await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_1' });
    expect(lecItems.map((i) => i.id)).toEqual(['a1', 'a2', 'a3']);

    const counts = await store.getScopeCounts({ scopeKind: 'lecture', scopeId: 'lec_1' });
    expect(counts.totalActionCount).toBe(3);
    expect(counts.openActionCount).toBe(2);
    expect(counts.clarifyActionCount).toBe(1);

    await store.deleteActionItem('a1', { scopeKind: 'lecture', scopeId: 'lec_1' });
    expect((await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_1' })).map((i) => i.id)).toEqual([
      'a2',
      'a3',
    ]);

    // Course scope remains intact
    expect(await store.listActionItems({ scopeKind: 'course', scopeId: 'crs_1' })).toHaveLength(1);

    // Cascade delete purges the entire lecture scope
    await store.deleteScope('lecture', 'lec_1');
    expect(await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_1' })).toEqual([]);
    expect(await store.listActionItems({ scopeKind: 'course', scopeId: 'crs_1' })).toHaveLength(1);
  });

  it('falls back cleanly to memory when indexedDB throws (Firefox Private Browsing)', async () => {
    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        throw new DOMException('InvalidStateError: Private Browsing blocks IndexedDB');
      }),
    });

    const store = new StudioArtifactsStore({ dbName: 'test_private_browsing_db' });
    await store.saveActionItem(makeAction({ id: 'pb_1', scopeKind: 'lecture', scopeId: 'lec_pb' }));

    const loaded = await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_pb' });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe('pb_1');

    await store.replaceScopeRecords('action_items', 'lecture', 'lec_pb', [
      makeAction({ id: 'pb_2', scopeKind: 'lecture', scopeId: 'lec_pb', title: 'Updated offline' }),
    ]);
    const replaced = await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_pb' });
    expect(replaced.map((i) => i.id)).toEqual(['pb_2']);

    await store.deleteScope('lecture', 'lec_pb');
    expect(await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_pb' })).toEqual([]);
  });

  it('persists through IndexedDB transactions when available', async () => {
    const backing = new Map<string, Map<string, StudioActionItem>>();

    const makeMockDb = () => {
      const storeNames = new Set([
        'mindmaps',
        'action_items',
        'quizzes',
        'flashcard_decks',
        'reports',
      ]);
      for (const name of storeNames) {
        if (!backing.has(name)) backing.set(name, new Map());
      }
      return {
        objectStoreNames: { contains: (name: string) => storeNames.has(name) },
        close: vi.fn(),
        transaction: (names: string | string[]) => {
          const list = Array.isArray(names) ? names : [names];
          const tx: Record<string, unknown> = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (storeName: string) => {
              const map = backing.get(storeName)!;
              return {
                put: (rec: StudioActionItem) => {
                  map.set(rec.id, rec);
                },
                delete: (id: string) => {
                  map.delete(id);
                },
                index: () => ({
                  getAll: ([sk, sid]: [string, string]) => {
                    const req: Record<string, unknown> = { result: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      req.result = [...map.values()].filter(
                        (r) => r.scopeKind === sk && r.scopeId === sid,
                      );
                      (req.onsuccess as (() => void) | null)?.();
                    });
                    return req;
                  },
                  getAllKeys: ([sk, sid]: [string, string]) => {
                    const req: Record<string, unknown> = { result: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      req.result = [...map.values()]
                        .filter((r) => r.scopeKind === sk && r.scopeId === sid)
                        .map((r) => r.id);
                      (req.onsuccess as (() => void) | null)?.();
                    });
                    return req;
                  },
                }),
              };
            },
          };
          void list;
          setTimeout(() => {
            (tx.oncomplete as (() => void) | null)?.();
          }, 0);
          return tx;
        },
      };
    };

    vi.stubGlobal('indexedDB', {
      open: vi.fn(() => {
        const req: Record<string, unknown> = { result: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          req.result = makeMockDb();
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }),
    });

    const storeA = new StudioArtifactsStore({ dbName: 'test_idb_roundtrip' });
    await storeA.saveActionItem(makeAction({ id: 'idb_1', scopeKind: 'course', scopeId: 'crs_9' }));

    // Fresh store instance reads directly from mock IndexedDB
    const storeB = new StudioArtifactsStore({ dbName: 'test_idb_roundtrip' });
    const loaded = await storeB.listActionItems({ scopeKind: 'course', scopeId: 'crs_9' });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe('idb_1');

    await storeB.deleteScope('course', 'crs_9');
    expect(await storeB.listActionItems({ scopeKind: 'course', scopeId: 'crs_9' })).toEqual([]);
  });

  it('cascade-deletes Studio artifacts when deleting a lecture or course in InMemoryHostLink', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const courses = link.store.getCourses();
    const lectures = link.store.getLectures();
    const targetCourse = courses[0]!;
    const targetLecture = lectures.find((l) => l.courseId === targetCourse.id)!;

    await link.studioArtifacts.saveActionItem(
      makeAction({ id: 'lec_act', scopeKind: 'lecture', scopeId: targetLecture.id }),
    );
    await link.studioArtifacts.saveActionItem(
      makeAction({ id: 'crs_act', scopeKind: 'course', scopeId: targetCourse.id }),
    );

    expect(
      await link.studioArtifacts.listActionItems({ scopeKind: 'lecture', scopeId: targetLecture.id }),
    ).toHaveLength(1);

    // Delete lecture -> lecture artifacts purged, course artifacts remain
    link.send(createIntentRequest('notebook.deleteLecture', { lectureId: targetLecture.id }, 'op_del_lec'));
    await vi.waitFor(async () => {
      const remaining = await link.studioArtifacts.listActionItems({
        scopeKind: 'lecture',
        scopeId: targetLecture.id,
      });
      expect(remaining).toHaveLength(0);
    });
    expect(
      await link.studioArtifacts.listActionItems({ scopeKind: 'course', scopeId: targetCourse.id }),
    ).toHaveLength(1);

    // Delete course -> course artifacts purged
    link.send(createIntentRequest('notebook.deleteCourse', { courseId: targetCourse.id }, 'op_del_crs'));
    await vi.waitFor(async () => {
      const remaining = await link.studioArtifacts.listActionItems({
        scopeKind: 'course',
        scopeId: targetCourse.id,
      });
      expect(remaining).toHaveLength(0);
    });
  });

  it('isolates IndexedDB names per account and blocks cross-account zombie writes on setUserScope', async () => {
    expect(buildScopedStudioArtifactsDbName(null)).toBe(STUDIO_ARTIFACTS_DB_NAME);
    expect(buildScopedStudioArtifactsDbName('  ')).toBe(STUDIO_ARTIFACTS_DB_NAME);
    expect(buildScopedStudioArtifactsDbName('user-a@example.com')).toBe(
      `${STUDIO_ARTIFACTS_DB_NAME}__u_user-a_example_com`,
    );
    expect(buildScopedStudioArtifactsDbName('user_a')).not.toBe(
      buildScopedStudioArtifactsDbName('user_b'),
    );

    const backingByDb = new Map<string, Map<string, Map<string, StudioActionItem>>>();
    const closedLateDbs: Array<{ dbName: string; close: ReturnType<typeof vi.fn> }> = [];

    const makeMockDbForName = (dbName: string) => {
      let dbStores = backingByDb.get(dbName);
      if (!dbStores) {
        dbStores = new Map();
        for (const name of ['mindmaps', 'action_items', 'quizzes', 'flashcard_decks', 'reports']) {
          dbStores.set(name, new Map());
        }
        backingByDb.set(dbName, dbStores);
      }
      const closeSpy = vi.fn();
      const db = {
        objectStoreNames: { contains: (name: string) => dbStores!.has(name) },
        close: closeSpy,
        transaction: (names: string | string[]) => {
          void names;
          const tx: Record<string, unknown> = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (storeName: string) => {
              const map = dbStores!.get(storeName)!;
              return {
                put: (rec: StudioActionItem) => {
                  map.set(rec.id, rec);
                },
                delete: (id: string) => {
                  map.delete(id);
                },
                index: () => ({
                  getAll: ([sk, sid]: [string, string]) => {
                    const req: Record<string, unknown> = { result: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      req.result = [...map.values()].filter(
                        (r) => r.scopeKind === sk && r.scopeId === sid,
                      );
                      (req.onsuccess as (() => void) | null)?.();
                    });
                    return req;
                  },
                  getAllKeys: ([sk, sid]: [string, string]) => {
                    const req: Record<string, unknown> = { result: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      req.result = [...map.values()]
                        .filter((r) => r.scopeKind === sk && r.scopeId === sid)
                        .map((r) => r.id);
                      (req.onsuccess as (() => void) | null)?.();
                    });
                    return req;
                  },
                }),
              };
            },
          };
          setTimeout(() => {
            (tx.oncomplete as (() => void) | null)?.();
          }, 0);
          return tx;
        },
      };
      return { db: db as unknown as IDBDatabase, closeSpy };
    };

    let releaseSlowUserAOpen: (() => void) | null = null;
    const store = new StudioArtifactsStore({
      dbName: 'test_cross_account_studio',
      openDatabase: (dbName) => {
        if (dbName.endsWith('__u_user_a') && !releaseSlowUserAOpen) {
          return new Promise<IDBDatabase | null>((resolve) => {
            releaseSlowUserAOpen = () => {
              const { db, closeSpy } = makeMockDbForName(dbName);
              closedLateDbs.push({ dbName, close: closeSpy });
              resolve(db);
            };
          });
        }
        return Promise.resolve(makeMockDbForName(dbName).db);
      },
    });

    // User A starts two queued writes on lec_shared while DB open is still pending
    store.setUserScope('user_a');
    expect(store.getActiveDbName()).toBe('test_cross_account_studio__u_user_a');
    const pendingUserASave1 = store.saveActionItem(
      makeAction({ id: 'user_a_secret_1', scopeKind: 'lecture', scopeId: 'lec_shared', title: 'User A secret' }),
    );
    const pendingUserASave2 = store.saveActionItems(
      { scopeKind: 'lecture', scopeId: 'lec_shared' },
      [makeAction({ id: 'user_a_secret_2', scopeKind: 'lecture', scopeId: 'lec_shared', title: 'User A batch' })],
    );

    // Let pendingUserASave1 enter openDatabase while pendingUserASave2 stays queued behind it
    await Promise.resolve();
    await Promise.resolve();
    expect(releaseSlowUserAOpen).not.toBeNull();

    // Account switches to User B BEFORE User A's IndexedDB open resolves
    store.setUserScope('user_b');
    expect(store.getActiveDbName()).toBe('test_cross_account_studio__u_user_b');

    // Now release User A's late DB handle and await both stale writes
    releaseSlowUserAOpen!();
    await Promise.all([pendingUserASave1, pendingUserASave2]);

    // Late-opened User A DB handle MUST have been closed immediately without mutating User B
    expect(closedLateDbs).toHaveLength(1);
    expect(closedLateDbs[0]!.close).toHaveBeenCalledTimes(1);

    // User B MUST see 0 items from User A in memory AND IndexedDB
    expect(await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_shared' })).toEqual([]);
    expect(
      backingByDb.get('test_cross_account_studio__u_user_b')?.get('action_items')?.size ?? 0,
    ).toBe(0);
    expect(
      backingByDb.get('test_cross_account_studio__u_user_a')?.get('action_items')?.size ?? 0,
    ).toBe(0);

    // User B saves its own task -> signing out to guest clears memory & isolates DB cleanly
    await store.saveActionItem(
      makeAction({ id: 'user_b_only', scopeKind: 'lecture', scopeId: 'lec_shared', title: 'User B task' }),
    );
    expect((await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_shared' })).map((i) => i.id)).toEqual([
      'user_b_only',
    ]);

    store.setUserScope(null);
    expect(store.getActiveDbName()).toBe('test_cross_account_studio');
    expect(await store.listActionItems({ scopeKind: 'lecture', scopeId: 'lec_shared' })).toEqual([]);
  });

  it('persists Mindmap documents and purges them on deleteScope', async () => {
    const store = new StudioArtifactsStore({ useMemoryOnly: true });
    const scope = { scopeKind: 'lecture' as const, scopeId: 'lec_mm' };
    await store.saveMindmap({
      id: 'mm_1',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_mm',
      title: 'Graphs',
      layout: 'radial',
      stylePreset: 'color-branches',
      rootId: 'r',
      nodes: { r: { id: 'r', parentId: null, order: 0, label: 'Graphs' } },
      crossLinks: [],
      createdAt: 1,
      updatedAt: 1,
      sourceSignature: 'sig_1',
    });
    expect(await store.listMindmaps(scope)).toHaveLength(1);
    expect((await store.getScopeCounts(scope)).mindmapCount).toBe(1);
    await store.deleteScope('lecture', 'lec_mm');
    expect(await store.listMindmaps(scope)).toEqual([]);

    // Switching cloud account clears in-memory mindmaps and advances scopeEpoch
    await store.saveMindmap({
      id: 'mm_user_a',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_mm',
      title: 'User A Map',
      layout: 'radial',
      stylePreset: 'color-branches',
      rootId: 'r',
      nodes: { r: { id: 'r', parentId: null, order: 0, label: 'User A Map' } },
      crossLinks: [],
      createdAt: 2,
      updatedAt: 2,
      sourceSignature: 'sig_2',
    });
    const beforeEpoch = store.getScopeEpoch();
    store.setUserScope('user_b');
    expect(store.getScopeEpoch()).toBeGreaterThan(beforeEpoch);
    expect(await store.listMindmaps(scope)).toEqual([]);
  });
});
