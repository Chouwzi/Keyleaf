import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StudioActionItem } from '../../shared/studioArtifactTypes';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { createIntentRequest } from '../hostLink';
import { StudioArtifactsStore } from './studioArtifactsStore';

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
});
