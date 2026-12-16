import { describe, expect, it, vi } from 'vitest';
import { NotebookStore } from '../notebookStore';
import { makeMemoryStorage } from '../testCatalogFixtures';
import { CloudSyncClient, type CloudSyncOpRecord } from './cloudSyncClient';
import { CloudSyncCoordinator } from './cloudSyncCoordinator';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('CloudSyncCoordinator', () => {
  it('bootstraps local workspace on fresh account, pulls remote ops while preserving user_locked blocks, and handles rebalance + 503 audio gracefully', async () => {
    let now = 1_700_000_000_000;
    const store = new NotebookStore({ seedDemo: false, clock: () => now });
    const course = store.saveCourse({ title: 'Physics 101', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'Kinematics');
    const created = store.applyUserCreateBlock({
      lectureId: lecture.id,
      type: 'paragraph',
      contentMd: 'User locked note',
    });
    const lockedBlockId = created[0]!.type === 'insert' ? created[0]!.block.id : '';

    const pushedOps: Array<{ opKind: string; entityId: string; clientOpId: string }> = [];
    let pullCount = 0;

    const remoteOpsOnSecondPull: CloudSyncOpRecord[] = [
      {
        serverSeq: 10,
        userId: 'u_1',
        clientOpId: 'remote_course_1',
        lectureId: '',
        entityType: 'course',
        entityId: 'course_remote',
        opKind: 'upsert_course',
        actor: 'user',
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: { title: 'Synced From Phone', colorHex: '#0F766E', glossaryHint: 'cell' },
        createdAt: now + 500,
      },
      {
        serverSeq: 11,
        userId: 'u_1',
        clientOpId: 'remote_ai_try_overwrite_locked',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: lockedBlockId,
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'AI tried to overwrite user edit' },
        createdAt: now + 600,
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.includes('/v1/sync/ops') && method === 'GET') {
        pullCount += 1;
        if (pullCount === 1) {
          return jsonResponse({ ops: [], latestSeq: 0, hasMore: false });
        }
        return jsonResponse({ ops: remoteOpsOnSecondPull, latestSeq: 11, hasMore: false });
      }

      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ opKind: string; entityId: string; clientOpId: string; lectureId?: string }>;
        };
        for (const op of body.ops) {
          pushedOps.push({
            opKind: op.opKind,
            entityId: op.entityId,
            clientOpId: op.clientOpId,
          });
        }
        return jsonResponse({
          results: body.ops.map((op, i) => ({
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: i + 1,
            revision: op.opKind === 'insert_block' ? 1 : null,
            conflictReason: null,
            needsRebalance: op.opKind === 'insert_block',
          })),
          shouldRebalanceLectureIds: body.ops.some((op) => op.opKind === 'insert_block')
            ? [lecture.id]
            : [],
        });
      }

      if (url.endsWith('/v1/sync/rebalance') && method === 'POST') {
        return jsonResponse({
          lectureId: lecture.id,
          rebalanceEpoch: 1,
          serverSeq: 9,
          updatedCount: 1,
          keyMap: { [lockedBlockId]: 'V0' },
        });
      }

      if (url.includes('/v1/audio/')) {
        return jsonResponse({ error: 'STORAGE_UNAVAILABLE' }, 503);
      }

      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    });

    const client = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'valid_access_token',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const storage = makeMemoryStorage();
    const onRemoteApplied = vi.fn();
    const coordinator = new CloudSyncCoordinator({
      client,
      storage,
      debounceMs: 10,
      getUserScopeKey: () => 'u_1',
      clock: () => now,
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => store.exportBootstrapSyncOps(),
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    // First sync bootstraps local courses, lectures, blocks, and preferences in order
    await coordinator.syncNow();
    expect(pushedOps.map((o) => o.opKind)).toEqual([
      'upsert_course',
      'upsert_lecture',
      'insert_block',
      'update_preferences',
    ]);
    // Rebalance keyMap was applied to NotebookStore
    expect(store.getBlocks(lecture.id)[0]?.sortKey).toBe('V0');
    expect(coordinator.getStatusSnapshot().status).toBe('synced');

    // Second sync pulls remote course & verifies user_locked block resists AI overwrite
    now += 2_000;
    await coordinator.syncNow();
    expect(store.getCourses().some((c) => c.id === 'course_remote')).toBe(true);
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('User locked note');
    expect(onRemoteApplied).toHaveBeenCalled();

    // Free-tier 503 STORAGE_UNAVAILABLE on audio routes degrades gracefully without throwing
    const oggHeader = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]);
    const uploaded = await coordinator.tryUploadLectureAudio(lecture.id, oggHeader);
    expect(uploaded).toBe(false);
    await expect(coordinator.tryDeleteLectureAudio(lecture.id)).resolves.toBeUndefined();
    expect(coordinator.getStatusSnapshot().status).toBe('synced');

    coordinator.dispose();
  });

  it('queues ops offline and flushes cleanly once network recovers', async () => {
    const store = new NotebookStore({ seedDemo: false });
    let networkOnline = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!networkOnline) {
        throw new TypeError('Failed to fetch');
      }
      const url = String(input);
      if (url.includes('/v1/sync/ops') && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ ops: [], latestSeq: 0, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { ops: Array<{ clientOpId: string }> };
        return jsonResponse({
          results: body.ops.map((op, i) => ({
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: i + 1,
            revision: null,
            conflictReason: null,
            needsRebalance: false,
          })),
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const client = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const storage = makeMemoryStorage();
    const coordinator = new CloudSyncCoordinator({
      client,
      storage,
      debounceMs: 5000,
      getUserScopeKey: () => 'u_offline',
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: () => undefined,
      },
    });

    coordinator.enqueueOp({
      clientOpId: 'offline_op_1',
      entityId: 'course_off',
      opKind: 'upsert_course',
      actor: 'user',
      payload: { title: 'Offline Course', colorHex: '#2563EB', glossaryHint: '' },
    });

    await coordinator.syncNow();
    expect(coordinator.getStatusSnapshot().status).toBe('offline');
    expect(coordinator.getStatusSnapshot().pendingCount).toBe(1);

    networkOnline = true;
    await coordinator.syncNow();
    expect(coordinator.getStatusSnapshot().status).toBe('synced');
    expect(coordinator.getStatusSnapshot().pendingCount).toBe(0);

    coordinator.dispose();
  });
});
