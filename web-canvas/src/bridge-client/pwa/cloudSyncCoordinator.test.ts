import { describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import {
  PC_SECRETS_SESSION_KEY,
  PcStorageNotebookPersistence,
} from '../live-browser/pcStorage';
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

  it('hydrates a fresh browser across paginated GET /v1/sync/ops without pushing empty defaults, coalesces rapid edits, and triggers onAuthUnauthorized on 401', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const pushedBatches: Array<Array<{ opKind: string; entityId: string; payload: Record<string, unknown> }>> = [];
    let force401 = false;

    const page1Ops: CloudSyncOpRecord[] = [
      {
        serverSeq: 1,
        userId: 'u_fresh',
        clientOpId: 'devA_c1',
        lectureId: '',
        entityType: 'course',
        entityId: 'course_calc',
        opKind: 'upsert_course',
        actor: 'user',
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: { title: 'Calculus II', colorHex: '#0F766E', glossaryHint: 'integral' },
        createdAt: 1000,
      },
      {
        serverSeq: 2,
        userId: 'u_fresh',
        clientOpId: 'devA_l1',
        lectureId: 'lec_calc_1',
        entityType: 'lecture',
        entityId: 'lec_calc_1',
        opKind: 'upsert_lecture',
        actor: 'user',
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: {
          courseId: 'course_calc',
          title: 'Integration by Parts',
          status: 'COMPLETED',
          durationMs: 180_000,
          starred: true,
        },
        createdAt: 1100,
      },
    ];
    const page2Ops: CloudSyncOpRecord[] = [
      {
        serverSeq: 3,
        userId: 'u_fresh',
        clientOpId: 'devA_b1',
        lectureId: 'lec_calc_1',
        entityType: 'note_block',
        entityId: 'blk_calc_1',
        opKind: 'insert_block',
        actor: 'user',
        baseRevision: 0,
        resultingRevision: 1,
        rebalanceEpoch: null,
        payload: {
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Integral of u dv equals uv minus integral of v du',
          status: 'user_locked',
          updatedAt: 1200,
        },
        createdAt: 1200,
      },
      {
        serverSeq: 4,
        userId: 'u_fresh',
        clientOpId: 'devA_pref1',
        lectureId: '',
        entityType: 'studio_preferences',
        entityId: 'studio_preferences',
        opKind: 'update_preferences',
        actor: 'user',
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: { summaryStyle: 'concise', micSensitivity: 82 },
        createdAt: 1300,
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (force401) {
        return jsonResponse({ error: { code: 'AUTH_REQUIRED' } }, 401);
      }
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        if (afterSeq === 0) {
          return jsonResponse({ ops: page1Ops, latestSeq: 2, hasMore: true });
        }
        if (afterSeq === 2) {
          return jsonResponse({ ops: page2Ops, latestSeq: 4, hasMore: false });
        }
        return jsonResponse({ ops: [], latestSeq: 4, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; opKind: string; entityId: string; payload: Record<string, unknown> }>;
        };
        pushedBatches.push(body.ops);
        return jsonResponse({
          results: body.ops.map((op, i) => ({
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: 10 + i,
            revision: 2,
            conflictReason: null,
            needsRebalance: false,
          })),
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const onAuthUnauthorized = vi.fn();
    const client = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_fresh',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const coordinator = new CloudSyncCoordinator({
      client,
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_fresh',
      onAuthUnauthorized,
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => store.exportBootstrapSyncOps(),
        onRemoteStateApplied: () => undefined,
      },
    });

    // Fresh-browser login pulls both pages & reconstructs full state with ZERO bootstrap pushes
    await coordinator.onAuthChanged(true);
    expect(pushedBatches).toHaveLength(0);
    expect(store.getCourses().map((c) => c.title)).toEqual(['Calculus II']);
    expect(store.getLectures().map((l) => l.title)).toEqual(['Integration by Parts']);
    expect(store.getBlocks('lec_calc_1')[0]?.contentMd).toContain('Integral of u dv');
    expect(store.getPreferences().summaryStyle).toBe('concise');
    expect(store.getPreferences().micSensitivity).toBe(82);

    // Three rapid edits on the same block coalesce into ONE queued op with latest content
    coordinator.enqueueOp({
      clientOpId: 'edit_1',
      lectureId: 'lec_calc_1',
      entityId: 'blk_calc_1',
      opKind: 'user_edit_block',
      actor: 'user',
      baseRevision: 1,
      payload: { contentMd: 'Step 1' },
    });
    coordinator.enqueueOp({
      clientOpId: 'edit_2',
      lectureId: 'lec_calc_1',
      entityId: 'blk_calc_1',
      opKind: 'user_edit_block',
      actor: 'user',
      baseRevision: 1,
      payload: { contentMd: 'Step 2' },
    });
    coordinator.enqueueOp({
      clientOpId: 'edit_3',
      lectureId: 'lec_calc_1',
      entityId: 'blk_calc_1',
      opKind: 'user_edit_block',
      actor: 'user',
      baseRevision: 1,
      payload: { contentMd: 'Step 3 final' },
    });
    expect(coordinator.getStatusSnapshot().pendingCount).toBe(1);
    await coordinator.syncNow();
    expect(pushedBatches).toHaveLength(1);
    expect(pushedBatches[0]).toHaveLength(1);
    expect(pushedBatches[0]![0]!.payload['contentMd']).toBe('Step 3 final');

    // Session revocation (401) triggers onAuthUnauthorized immediately
    force401 = true;
    await coordinator.syncNow();
    expect(onAuthUnauthorized).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });

  it('isolates per-user local storage and BYOK secrets across sign-out and account switch so User B never sees or inherits User A data or credentials', async () => {
    const sharedLocalStorage = makeMemoryStorage();
    const sharedSessionStorage = makeMemoryStorage();
    const persistence = new PcStorageNotebookPersistence({
      storage: sharedLocalStorage,
      secretStorage: sharedSessionStorage,
    });
    const store = new NotebookStore({ persistence, seedDemo: false });

    const opsByUser = new Map<string, CloudSyncOpRecord[]>();
    let activeTokenUser = 'user_alice';
    let nextSeq = 1;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const userId = activeTokenUser;

      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const list = (opsByUser.get(userId) ?? []).filter((o) => o.serverSeq > afterSeq);
        const latestSeq = list[list.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops: list, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            lectureId: string;
            entityId: string;
            opKind: CloudSyncOpRecord['opKind'];
            actor: CloudSyncOpRecord['actor'];
            payload: CloudSyncOpRecord['payload'];
          }>;
        };
        const userLog = opsByUser.get(userId) ?? [];
        const results = body.ops.map((op) => {
          const seq = nextSeq++;
          userLog.push({
            serverSeq: seq,
            userId,
            clientOpId: op.clientOpId,
            lectureId: op.lectureId,
            entityType: op.opKind.includes('course')
              ? 'course'
              : op.opKind.includes('lecture')
                ? 'lecture'
                : 'note_block',
            entityId: op.entityId,
            opKind: op.opKind,
            actor: op.actor,
            baseRevision: null,
            resultingRevision: 1,
            rebalanceEpoch: null,
            payload: op.payload,
            createdAt: Date.now(),
          });
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: seq,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        opsByUser.set(userId, userLog);
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => `tok_${activeTokenUser}`,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const hostLink = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
    });

    // 1. Alice logs in, creates a course, and saves personal BYOK secrets in sessionStorage
    activeTokenUser = 'user_alice';
    await hostLink.notifyCloudAuthChanged(true, 'user_alice');
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_alice_c1',
      domain: 'notebook',
      op: 'notebook.saveCourse',
      payload: { title: 'Alice Biology 101', colorHex: '#2563EB', glossaryHint: '' },
    });
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_alice_ep',
      domain: 'vault',
      op: 'vault.updateEndpoint',
      payload: {
        config: { baseUrl: 'https://alice-ai.example.com/v1', cfAccessClientId: 'alice-cf-id' },
        writeOnlySecrets: { apiKey: 'sk-alice-secret-key', cfAccessClientSecret: 'cf-alice-secret' },
      },
    });
    await hostLink.triggerCloudSync();
    expect(store.getCourses().map((c) => c.title)).toEqual(['Alice Biology 101']);
    expect(store.getInternalSettings().apiKey).toBe('sk-alice-secret-key');
    expect(store.getInternalSettings().cfAccessClientSecret).toBe('cf-alice-secret');
    expect(sharedSessionStorage.getItem(`${PC_SECRETS_SESSION_KEY}:user:user_alice`)).toContain(
      'sk-alice-secret-key',
    );
    expect(sharedSessionStorage.getItem(PC_SECRETS_SESSION_KEY)).toBeNull();
    expect(opsByUser.get('user_alice')?.some((o) => o.opKind === 'upsert_course')).toBe(true);

    // 2. Alice signs out -> RAM store & Alice's sessionStorage BYOK secrets are wiped cleanly
    await hostLink.notifyCloudAuthChanged(false, null);
    expect(store.getCourses()).toEqual([]);
    expect(store.getLectures()).toEqual([]);
    expect(store.getInternalSettings().apiKey).toBe('');
    expect(store.getInternalSettings().cfAccessClientSecret).toBe('');
    expect(sharedSessionStorage.getItem(`${PC_SECRETS_SESSION_KEY}:user:user_alice`)).toBeNull();

    // 3. Bob logs in on the SAME browser tab -> sees ZERO Alice courses, ZERO Alice secrets, & uploads ZERO Alice data
    activeTokenUser = 'user_bob';
    await hostLink.notifyCloudAuthChanged(true, 'user_bob');
    expect(store.getCourses()).toEqual([]);
    expect(store.getInternalSettings().apiKey).toBe('');
    expect(store.getInternalSettings().cfAccessClientSecret).toBe('');
    expect(opsByUser.get('user_bob') ?? []).toHaveLength(0);

    // 4. Alice signs back in -> Alice's isolated notebook cache + server state returns cleanly (without resurrected session secrets)
    activeTokenUser = 'user_alice';
    await hostLink.notifyCloudAuthChanged(true, 'user_alice');
    expect(store.getCourses().map((c) => c.title)).toEqual(['Alice Biology 101']);
    expect(store.getInternalSettings().apiKey).toBe('');
    expect(store.getInternalSettings().cfAccessClientSecret).toBe('');

    hostLink.dispose();
  });

  it('syncs Blank Note initial paragraph + immediate user edit without BLOCK_NOT_FOUND loss, and promotes stray BLOCK_NOT_FOUND edits once to insert_block', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const serverBlocks = new Map<string, { contentMd: string; revision: number }>();
    const appliedOps: Array<{ opKind: string; entityId: string; contentMd?: string }> = [];
    let nextSeq = 1;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.includes('/v1/sync/ops') && method === 'GET') {
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            opKind: string;
            entityId: string;
            payload: Record<string, unknown>;
          }>;
        };
        const results = body.ops.map((op) => {
          if (op.opKind === 'insert_block') {
            serverBlocks.set(op.entityId, {
              contentMd: String(op.payload['contentMd'] ?? ''),
              revision: 1,
            });
            appliedOps.push({
              opKind: op.opKind,
              entityId: op.entityId,
              contentMd: String(op.payload['contentMd'] ?? ''),
            });
            return {
              clientOpId: op.clientOpId,
              outcome: 'APPLIED',
              serverSeq: nextSeq++,
              revision: 1,
              conflictReason: null,
              needsRebalance: false,
            };
          }
          if (op.opKind === 'user_edit_block') {
            const existing = serverBlocks.get(op.entityId);
            if (!existing) {
              return {
                clientOpId: op.clientOpId,
                outcome: 'NOT_FOUND',
                serverSeq: null,
                revision: null,
                conflictReason: 'BLOCK_NOT_FOUND',
                needsRebalance: false,
              };
            }
            const nextRev = existing.revision + 1;
            serverBlocks.set(op.entityId, {
              contentMd: String(op.payload['contentMd'] ?? ''),
              revision: nextRev,
            });
            appliedOps.push({
              opKind: op.opKind,
              entityId: op.entityId,
              contentMd: String(op.payload['contentMd'] ?? ''),
            });
            return {
              clientOpId: op.clientOpId,
              outcome: 'APPLIED',
              serverSeq: nextSeq++,
              revision: nextRev,
              conflictReason: null,
              needsRebalance: false,
            };
          }
          if (op.opKind === 'delete_block') {
            serverBlocks.delete(op.entityId);
          }
          appliedOps.push({ opKind: op.opKind, entityId: op.entityId });
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: null,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_blank',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const hostLink = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
    });

    await hostLink.notifyCloudAuthChanged(true, 'user_blank');
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_c1',
      domain: 'notebook',
      op: 'notebook.saveCourse',
      payload: { title: 'CS301 Distributed Systems', colorHex: '#2563EB', glossaryHint: '' },
    });
    const courseId = store.getCourses()[0]!.id;

    // 1. Blank Note creates lecture + initial paragraph -> both push to server cleanly
    const lectureId = hostLink.createBlankLecture(courseId, 'Lecture 1 Raft');
    expect(lectureId).toBeTruthy();
    const initialBlock = store.getBlocks(lectureId!)[0]!;
    expect(initialBlock).toBeDefined();
    await hostLink.triggerCloudSync();
    expect(serverBlocks.has(initialBlock.id)).toBe(true);

    // 2. Typing into that initial block syncs cleanly via user_edit_block
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_edit_1',
      domain: 'notebook',
      op: 'notebook.editBlock',
      payload: {
        lectureId: lectureId!,
        blockId: initialBlock.id,
        contentMd: 'Raft consensus separates leader election from log replication.',
      },
    });
    await hostLink.triggerCloudSync();
    expect(serverBlocks.get(initialBlock.id)?.contentMd).toBe(
      'Raft consensus separates leader election from log replication.',
    );

    // 3. Defense-in-depth: if a block row is missing on the server, user_edit_block promotes once to insert_block
    serverBlocks.delete(initialBlock.id);
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_edit_2',
      domain: 'notebook',
      op: 'notebook.editBlock',
      payload: {
        lectureId: lectureId!,
        blockId: initialBlock.id,
        contentMd: 'Promoted after BLOCK_NOT_FOUND.',
      },
    });
    await hostLink.triggerCloudSync();
    expect(serverBlocks.get(initialBlock.id)?.contentMd).toBe('Promoted after BLOCK_NOT_FOUND.');
    expect(
      appliedOps.some(
        (op) => op.opKind === 'insert_block' && op.contentMd === 'Promoted after BLOCK_NOT_FOUND.',
      ),
    ).toBe(true);

    // 4. dismissScreenCapture enqueues a Cloud Sync delete_block op so Undo never resurrects across devices
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_create_cap',
      domain: 'notebook',
      op: 'notebook.createBlock',
      payload: {
        lectureId: lectureId!,
        afterBlockId: initialBlock.id,
        type: 'code',
        codeLang: 'screen_capture',
        contentMd: JSON.stringify({
          schemaVersion: 1,
          entityId: 'ent_sync_undo',
          artifactType: 'question_exercise',
          title: 'Undo Sync Capture',
          ocrSummary: 'Verify delete_block sync',
          anchorBlockId: initialBlock.id,
          utteranceTimestampMs: 5_000,
          revisions: [
            {
              revId: 'rev_1',
              state: 'prompt',
              capturedAtMs: 5_000,
              cropAssetRef: 'cap_sync_1',
              stageBox2d: [0, 0, 1000, 1000],
              targetBox2d: [100, 100, 600, 800],
              dHash: '0123456789abcdef',
              clarityScore: 0.9,
              confidence: 0.9,
            },
          ],
        }),
      },
    });
    const capBlock = store
      .getBlocks(lectureId!)
      .find((b) => b.type === 'code' && b.codeLang === 'screen_capture')!;
    expect(capBlock).toBeDefined();
    await hostLink.triggerCloudSync();
    expect(serverBlocks.has(capBlock.id)).toBe(true);

    await hostLink.dismissScreenCapture(
      lectureId!,
      capBlock.id,
      '0123456789abcdef',
      'ent_sync_undo',
    );
    await hostLink.triggerCloudSync();
    expect(
      appliedOps.some((op) => op.opKind === 'delete_block' && op.entityId === capBlock.id),
    ).toBe(true);
    expect(serverBlocks.has(capBlock.id)).toBe(false);
    expect(store.getActiveBlocks(lectureId!).some((b) => b.id === capBlock.id)).toBe(false);

    hostLink.dispose();
  });

  it('never coalesces or drops a COMPLETED/title upsert enqueued while an earlier RECORDING pushOps batch is in flight (even after a failed keepalive)', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const pushedBatches: Array<Array<{ clientOpId: string; status: unknown; title: unknown }>> = [];
    let releaseFirstPush!: () => void;
    let firstPushStarted!: () => void;
    const firstPushReady = new Promise<void>((resolve) => {
      firstPushStarted = resolve;
    });
    let nextSeq = 1;
    let pushCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        if (init?.keepalive) {
          throw new TypeError('Keepalive body exceeded 64KB cap');
        }
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; payload: Record<string, unknown> }>;
        };
        pushCalls += 1;
        if (pushCalls === 1) {
          firstPushStarted();
          await new Promise<void>((resolve) => {
            releaseFirstPush = resolve;
          });
        }
        pushedBatches.push(
          body.ops.map((op) => ({
            clientOpId: op.clientOpId,
            status: op.payload['status'],
            title: op.payload['title'],
          })),
        );
        return jsonResponse({
          results: body.ops.map((op) => ({
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: null,
            conflictReason: null,
            needsRebalance: false,
          })),
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_inflight',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_inflight',
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: () => undefined,
      },
    });

    coordinator.enqueueOp(
      {
        clientOpId: 'lec_start_op',
        lectureId: 'lec_race',
        entityId: 'lec_race',
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: { courseId: 'c_1', title: 'Session 4', status: 'RECORDING', endedAt: null },
      },
      false,
    );

    const syncPromise = coordinator.syncNow();
    await firstPushReady;

    // While RECORDING pushOps is in flight, enqueue COMPLETED + auto-title and fail keepalive flush
    coordinator.enqueueOp(
      {
        clientOpId: 'lec_stop_op',
        lectureId: 'lec_race',
        entityId: 'lec_race',
        opKind: 'upsert_lecture',
        actor: 'user',
        payload: {
          courseId: 'c_1',
          title: 'Distributed Consensus',
          status: 'COMPLETED',
          endedAt: 5_000,
        },
      },
      false,
    );
    coordinator.flushKeepalive();

    releaseFirstPush();
    await syncPromise;

    expect(pushedBatches).toHaveLength(2);
    expect(pushedBatches[0]).toEqual([
      { clientOpId: 'lec_start_op', status: 'RECORDING', title: 'Session 4' },
    ]);
    expect(pushedBatches[1]).toEqual([
      { clientOpId: 'lec_stop_op', status: 'COMPLETED', title: 'Distributed Consensus' },
    ]);
    expect(coordinator.getStatusSnapshot().pendingCount).toBe(0);

    coordinator.dispose();
  });

  it('filters self-echoed ops in Step 5 without triggering applyRemoteSyncOps or onRemoteStateApplied even when Step 1 pulled remote ops', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Biology', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'Cells');

    const serverLog: CloudSyncOpRecord[] = [
      {
        serverSeq: 1,
        userId: 'u_echo',
        clientOpId: 'remote_dev_b_course',
        lectureId: '',
        entityType: 'course',
        entityId: 'course_remote_b',
        opKind: 'upsert_course',
        actor: 'user',
        baseRevision: null,
        resultingRevision: null,
        rebalanceEpoch: null,
        payload: { title: 'Remote Course B', colorHex: '#2563EB', glossaryHint: '' },
        createdAt: 1000,
      },
    ];
    let nextSeq = 2;
    const pullAfterSeqs: number[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        pullAfterSeqs.push(afterSeq);
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            lectureId: string;
            entityId: string;
            opKind: CloudSyncOpRecord['opKind'];
            actor: CloudSyncOpRecord['actor'];
            payload: CloudSyncOpRecord['payload'];
          }>;
        };
        const results = body.ops.map((op) => {
          const seq = nextSeq++;
          serverLog.push({
            serverSeq: seq,
            userId: 'u_echo',
            clientOpId: op.clientOpId,
            lectureId: op.lectureId,
            entityType: 'note_block',
            entityId: op.entityId,
            opKind: op.opKind,
            actor: op.actor,
            baseRevision: 0,
            resultingRevision: 1,
            rebalanceEpoch: null,
            payload: op.payload,
            createdAt: 2000,
          });
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: seq,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const applyRemoteSpy = vi.fn((ops: readonly CloudSyncOpRecord[]) => store.applyRemoteSyncOps(ops));
    const onRemoteApplied = vi.fn();
    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_echo',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_echo',
      storeBridge: {
        applyRemoteSyncOps: applyRemoteSpy,
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    coordinator.enqueueOp({
      clientOpId: 'local_ins_1',
      lectureId: lecture.id,
      entityId: 'blk_local_1',
      opKind: 'insert_block',
      actor: 'ai_synthesis',
      baseRevision: 0,
      payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Live chunk 1', status: 'draft' },
    });

    await coordinator.syncNow();

    // Step 1 pulled remote op (seq 1), Step 3 pushed local_ins_1 (seq 2), Step 5 pulled seq 2 to advance cursor
    expect(pullAfterSeqs).toEqual([0, 1]);
    // Only the genuine remote op (seq 1) should have been passed to applyRemoteSyncOps — NOT local_ins_1!
    expect(applyRemoteSpy).toHaveBeenCalledTimes(1);
    expect(applyRemoteSpy.mock.calls[0]![0].map((o) => o.clientOpId)).toEqual(['remote_dev_b_course']);
    expect(onRemoteApplied).toHaveBeenCalledTimes(1);

    // Next sync starts from afterSeq=2 (proving lastServerSeq advanced cleanly!)
    await coordinator.syncNow();
    expect(pullAfterSeqs).toEqual([0, 1, 2]);
    expect(applyRemoteSpy).toHaveBeenCalledTimes(1);
    expect(onRemoteApplied).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });

  it('persists acknowledgedClientOpIds and blockRevisions from flushKeepalive so stale self-echoes never overwrite newer unpushed local ops across reload', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Chem', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'Thermodynamics');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_ka',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Draft v1',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: 1000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [];
    let nextSeq = 1;
    const revByEntity = new Map<string, number>();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            lectureId: string;
            entityId: string;
            opKind: CloudSyncOpRecord['opKind'];
            actor: CloudSyncOpRecord['actor'];
            payload: CloudSyncOpRecord['payload'];
          }>;
        };
        const results = body.ops.map((op) => {
          const seq = nextSeq++;
          const rev = (revByEntity.get(op.entityId) ?? 0) + 1;
          revByEntity.set(op.entityId, rev);
          serverLog.push({
            serverSeq: seq,
            userId: 'u_ka',
            clientOpId: op.clientOpId,
            lectureId: op.lectureId,
            entityType: 'note_block',
            entityId: op.entityId,
            opKind: op.opKind,
            actor: op.actor,
            baseRevision: rev - 1,
            resultingRevision: rev,
            rebalanceEpoch: null,
            payload: op.payload,
            createdAt: 1000 + seq * 100,
          });
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: seq,
            revision: rev,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const storage = makeMemoryStorage();
    const applyRemoteSpy = vi.fn((ops: readonly CloudSyncOpRecord[]) => store.applyRemoteSyncOps(ops));
    const onRemoteApplied = vi.fn();

    const makeCoordinator = () =>
      new CloudSyncCoordinator({
        client: new CloudSyncClient({
          baseUrl: 'https://api.keyleaf.dev',
          getAuthToken: () => 'tok_ka',
          fetchFn: fetchMock as unknown as typeof fetch,
        }),
        storage,
        debounceMs: 5000,
        getUserScopeKey: () => 'u_ka',
        storeBridge: {
          applyRemoteSyncOps: applyRemoteSpy,
          applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
          exportBootstrapSyncOps: () => [],
          onRemoteStateApplied: onRemoteApplied,
        },
      });

    const coord1 = makeCoordinator();
    coord1.enqueueOp({
      clientOpId: 'ka_ins_v1',
      lectureId: lecture.id,
      entityId: 'blk_ka',
      opKind: 'insert_block',
      actor: 'ai_synthesis',
      baseRevision: 0,
      payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Draft v1', status: 'draft' },
    });

    coord1.flushKeepalive();
    await vi.waitFor(() => {
      expect(coord1.getStatusSnapshot().pendingCount).toBe(0);
    });
    expect(coord1.getKnownBlockRevision('blk_ka')).toBe(1);
    coord1.dispose();

    // Simulate reload + newer local polish update sitting in pendingOps before next sync
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'update',
        block: {
          ...store.getBlocks(lecture.id)[0]!,
          contentMd: 'Polished v2',
          status: 'stable',
          revision: 2,
        },
      },
    ]);

    const coord2 = makeCoordinator();
    coord2.enqueueOp({
      clientOpId: 'local_upd_v2',
      lectureId: lecture.id,
      entityId: 'blk_ka',
      opKind: 'update_block',
      actor: 'ai_synthesis',
      baseRevision: 1,
      payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Polished v2', status: 'stable' },
    });

    await coord2.syncNow();

    // Neither ka_ins_v1 nor local_upd_v2 should be echoed into storeBridge, and local 'Polished v2' stays untouched!
    expect(applyRemoteSpy).not.toHaveBeenCalled();
    expect(onRemoteApplied).not.toHaveBeenCalled();
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Polished v2');
    expect(coord2.getKnownBlockRevision('blk_ka')).toBe(2);

    coord2.dispose();
  });

  it('never wipes a local block when retract_block(X) is APPLIED and insert_block(X) hits CONFLICT: BLOCK_ALREADY_EXISTS in the same batch', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Physics', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'Optics');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_x',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Polished block X',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 2,
          updatedAt: 2000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [];
    let nextSeq = 5;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            lectureId: string;
            entityId: string;
            opKind: CloudSyncOpRecord['opKind'];
            actor: CloudSyncOpRecord['actor'];
            payload: CloudSyncOpRecord['payload'];
          }>;
        };
        const results = body.ops.map((op) => {
          if (op.opKind === 'retract_block') {
            const seq = nextSeq++;
            serverLog.push({
              serverSeq: seq,
              userId: 'u_wipe',
              clientOpId: op.clientOpId,
              lectureId: op.lectureId,
              entityType: 'note_block',
              entityId: op.entityId,
              opKind: 'retract_block',
              actor: op.actor,
              baseRevision: 1,
              resultingRevision: 2,
              rebalanceEpoch: null,
              payload: {},
              createdAt: 2000,
            });
            return {
              clientOpId: op.clientOpId,
              outcome: 'APPLIED',
              serverSeq: seq,
              revision: 2,
              conflictReason: null,
              needsRebalance: false,
            };
          }
          return {
            clientOpId: op.clientOpId,
            outcome: 'CONFLICT',
            serverSeq: null,
            revision: 2,
            conflictReason: 'BLOCK_ALREADY_EXISTS',
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const applyRemoteSpy = vi.fn((ops: readonly CloudSyncOpRecord[]) => store.applyRemoteSyncOps(ops));
    const onRemoteApplied = vi.fn();

    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_wipe',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_wipe',
      storeBridge: {
        applyRemoteSyncOps: applyRemoteSpy,
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    coordinator.enqueueOps([
      {
        clientOpId: 'op_ret_x',
        lectureId: lecture.id,
        entityId: 'blk_x',
        opKind: 'retract_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: {},
      },
      {
        clientOpId: 'op_ins_x',
        lectureId: lecture.id,
        entityId: 'blk_x',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        baseRevision: 0,
        payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Polished block X', status: 'stable' },
      },
    ]);

    await coordinator.syncNow();

    expect(applyRemoteSpy).not.toHaveBeenCalled();
    expect(onRemoteApplied).not.toHaveBeenCalled();
    expect(store.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['blk_x']);
    expect(store.getActiveBlocks(lecture.id)[0]?.contentMd).toBe('Polished block X');
    expect(coordinator.getKnownBlockRevision('blk_x')).toBe(2);

    coordinator.dispose();
  });

  it('protects pending local entities from stale overwrites while still converging on REVISION_MISMATCH, USER_LOCKED, and remote ops on other entities', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Math', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'Linear Algebra');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_local_wins',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Local newer edit',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 2,
          updatedAt: 2000,
        },
      },
      {
        type: 'insert',
        afterBlockId: 'blk_local_wins',
        block: {
          id: 'blk_conflict',
          lectureId: lecture.id,
          sortKey: 'W',
          type: 'paragraph',
          contentMd: 'Stale local edit',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 1000,
        },
      },
      {
        type: 'insert',
        afterBlockId: 'blk_conflict',
        block: {
          id: 'blk_locked',
          lectureId: lecture.id,
          sortKey: 'X',
          type: 'paragraph',
          contentMd: 'Local AI rewrite attempt',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 2000,
          audioEndMs: 3000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: 1000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [
      {
        serverSeq: 10,
        userId: 'u_conv',
        clientOpId: 'other_stale_on_local_wins',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_local_wins',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'Stale server text' },
        createdAt: 1500,
      },
      {
        serverSeq: 11,
        userId: 'u_conv',
        clientOpId: 'dev_b_rev2_conflict',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_conflict',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'Authoritative Device B rev 2' },
        createdAt: 1600,
      },
      {
        serverSeq: 12,
        userId: 'u_conv',
        clientOpId: 'dev_b_lock',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_locked',
        opKind: 'user_edit_block',
        actor: 'user',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'Locked on phone', status: 'user_locked' },
        createdAt: 1700,
      },
      {
        serverSeq: 13,
        userId: 'u_conv',
        clientOpId: 'dev_b_other_block',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_other_remote',
        opKind: 'insert_block',
        actor: 'user',
        baseRevision: 0,
        resultingRevision: 1,
        rebalanceEpoch: null,
        payload: { sortKey: 'Y', type: 'paragraph', contentMd: 'Remote sibling block', status: 'user_locked' },
        createdAt: 1800,
      },
    ];
    let nextSeq = 14;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{
            clientOpId: string;
            lectureId: string;
            entityId: string;
            opKind: CloudSyncOpRecord['opKind'];
            actor: CloudSyncOpRecord['actor'];
            payload: CloudSyncOpRecord['payload'];
          }>;
        };
        const results = body.ops.map((op) => {
          if (op.entityId === 'blk_local_wins') {
            const seq = nextSeq++;
            serverLog.push({
              serverSeq: seq,
              userId: 'u_conv',
              clientOpId: op.clientOpId,
              lectureId: op.lectureId,
              entityType: 'note_block',
              entityId: op.entityId,
              opKind: op.opKind,
              actor: op.actor,
              baseRevision: null,
              resultingRevision: 3,
              rebalanceEpoch: null,
              payload: op.payload,
              createdAt: 2100,
            });
            return {
              clientOpId: op.clientOpId,
              outcome: 'APPLIED',
              serverSeq: seq,
              revision: 3,
              conflictReason: null,
              needsRebalance: false,
            };
          }
          if (op.entityId === 'blk_conflict') {
            // Also simulate a newer remote op arriving between Step 1 and Step 5
            serverLog.push({
              serverSeq: nextSeq++,
              userId: 'u_conv',
              clientOpId: 'dev_b_rev3_conflict',
              lectureId: op.lectureId,
              entityType: 'note_block',
              entityId: 'blk_conflict',
              opKind: 'update_block',
              actor: 'ai_synthesis',
              baseRevision: 2,
              resultingRevision: 3,
              rebalanceEpoch: null,
              payload: { contentMd: 'Authoritative Device B rev 3' },
              createdAt: 2200,
            });
            return {
              clientOpId: op.clientOpId,
              outcome: 'CONFLICT',
              serverSeq: null,
              revision: 2,
              conflictReason: 'REVISION_MISMATCH',
              needsRebalance: false,
            };
          }
          return {
            clientOpId: op.clientOpId,
            outcome: 'CONFLICT',
            serverSeq: null,
            revision: 2,
            conflictReason: 'USER_LOCKED',
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const onRemoteApplied = vi.fn();
    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_conv',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_conv',
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    coordinator.enqueueOps([
      {
        clientOpId: 'local_win_op',
        lectureId: lecture.id,
        entityId: 'blk_local_wins',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: null,
        payload: { contentMd: 'Local newer edit' },
      },
      {
        clientOpId: 'local_stale_conflict_op',
        lectureId: lecture.id,
        entityId: 'blk_conflict',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: { contentMd: 'Stale local edit' },
      },
      {
        clientOpId: 'local_ai_locked_op',
        lectureId: lecture.id,
        entityId: 'blk_locked',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: { contentMd: 'Local AI rewrite attempt' },
      },
    ]);

    await coordinator.syncNow();

    const byId = new Map(store.getBlocks(lecture.id).map((b) => [b.id, b]));
    // 1. Local winning op was NEVER overwritten by stale seq 10
    expect(byId.get('blk_local_wins')?.contentMd).toBe('Local newer edit');
    expect(coordinator.getKnownBlockRevision('blk_local_wins')).toBe(3);
    // 2. REVISION_MISMATCH converged to latest authoritative server state (rev 3)
    expect(byId.get('blk_conflict')?.contentMd).toBe('Authoritative Device B rev 3');
    expect(coordinator.getKnownBlockRevision('blk_conflict')).toBe(3);
    // 3. USER_LOCKED converged to phone's locked edit
    expect(byId.get('blk_locked')?.contentMd).toBe('Locked on phone');
    expect(byId.get('blk_locked')?.status).toBe('user_locked');
    // 4. Unrelated remote block applied cleanly
    expect(byId.get('blk_other_remote')?.contentMd).toBe('Remote sibling block');
    expect(onRemoteApplied).toHaveBeenCalled();

    coordinator.dispose();
  });

  it('replays newer remote ops after DUPLICATE ack and preserves deferred checkpoint if Step 3 fails before reload', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'OS', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'Scheduling');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_dup',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Local keepalive edit v2',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 2,
          updatedAt: 2000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [
      {
        serverSeq: 5,
        userId: 'u_dup',
        clientOpId: 'ka_unacked_v2',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_dup',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'Local keepalive edit v2' },
        createdAt: 2000,
      },
      {
        serverSeq: 6,
        userId: 'u_dup',
        clientOpId: 'dev_b_newer_v3',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_dup',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 2,
        resultingRevision: 3,
        rebalanceEpoch: null,
        payload: { contentMd: 'Device B newer edit v3' },
        createdAt: 2500,
      },
    ];

    let failPushOnce = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        if (failPushOnce) {
          failPushOnce = false;
          throw new TypeError('offline between pull and push');
        }
        return jsonResponse({
          results: [
            {
              clientOpId: 'ka_unacked_v2',
              outcome: 'DUPLICATE',
              serverSeq: 5,
              revision: 2,
              conflictReason: null,
              needsRebalance: false,
            },
          ],
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const storage = makeMemoryStorage();
    const onRemoteApplied = vi.fn();
    const makeCoord = () =>
      new CloudSyncCoordinator({
        client: new CloudSyncClient({
          baseUrl: 'https://api.keyleaf.dev',
          getAuthToken: () => 'tok_dup',
          fetchFn: fetchMock as unknown as typeof fetch,
        }),
        storage,
        debounceMs: 5000,
        getUserScopeKey: () => 'u_dup',
        storeBridge: {
          applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
          applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
          exportBootstrapSyncOps: () => [],
          onRemoteStateApplied: onRemoteApplied,
        },
      });

    // First sync pulls seq 5 & 6 (deferred because ka_unacked_v2 is still pending), then push fails offline
    const coord1 = makeCoord();
    coord1.enqueueOp({
      clientOpId: 'ka_unacked_v2',
      lectureId: lecture.id,
      entityId: 'blk_dup',
      opKind: 'update_block',
      actor: 'ai_synthesis',
      baseRevision: 1,
      payload: { contentMd: 'Local keepalive edit v2' },
    });
    await coord1.syncNow();
    expect(coord1.getStatusSnapshot().status).toBe('offline');
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Local keepalive edit v2');
    coord1.dispose();

    // Simulate reload: persisted checkpoint MUST NOT have skipped seq 5/6, so coord2 re-pulls & converges on DUPLICATE
    const coord2 = makeCoord();
    await coord2.syncNow();
    expect(coord2.getStatusSnapshot().status).toBe('synced');
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Device B newer edit v3');
    expect(coord2.getKnownBlockRevision('blk_dup')).toBe(3);
    expect(onRemoteApplied).toHaveBeenCalledTimes(1);

    coord2.dispose();
  });

  it('converges deferred Device B ops when local ops hit terminal CONFLICT: BLOCK_ALREADY_EXISTS or NOT_FOUND', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Networks', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'TCP');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_collide',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Local colliding insert',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: 1000,
        },
      },
      {
        type: 'insert',
        afterBlockId: 'blk_collide',
        block: {
          id: 'blk_deleted',
          lectureId: lecture.id,
          sortKey: 'W',
          type: 'paragraph',
          contentMd: 'Local update on deleted block',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'draft',
          supersededBy: null,
          revision: 2,
          updatedAt: 2000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [
      {
        serverSeq: 20,
        userId: 'u_term',
        clientOpId: 'dev_b_insert_collide',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_collide',
        opKind: 'insert_block',
        actor: 'user',
        baseRevision: 0,
        resultingRevision: 1,
        rebalanceEpoch: null,
        payload: {
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Authoritative Device B block',
          status: 'user_locked',
        },
        createdAt: 1500,
      },
      {
        serverSeq: 21,
        userId: 'u_term',
        clientOpId: 'dev_b_retract_deleted',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_deleted',
        opKind: 'retract_block',
        actor: 'user',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: {},
        createdAt: 1600,
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; entityId: string }>;
        };
        const results = body.ops.map((op) => {
          if (op.entityId === 'blk_collide') {
            return {
              clientOpId: op.clientOpId,
              outcome: 'CONFLICT',
              serverSeq: null,
              revision: 1,
              conflictReason: 'BLOCK_ALREADY_EXISTS',
              needsRebalance: false,
            };
          }
          return {
            clientOpId: op.clientOpId,
            outcome: 'NOT_FOUND',
            serverSeq: null,
            revision: null,
            conflictReason: 'BLOCK_NOT_FOUND',
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const onRemoteApplied = vi.fn();
    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_term',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_term',
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    coordinator.enqueueOps([
      {
        clientOpId: 'local_ins_collide',
        lectureId: lecture.id,
        entityId: 'blk_collide',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        baseRevision: 0,
        payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Local colliding insert' },
      },
      {
        clientOpId: 'local_upd_deleted',
        lectureId: lecture.id,
        entityId: 'blk_deleted',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: { contentMd: 'Local update on deleted block' },
      },
    ]);

    await coordinator.syncNow();

    const active = store.getActiveBlocks(lecture.id);
    expect(active.map((b) => b.id)).toEqual(['blk_collide']);
    expect(active[0]?.contentMd).toBe('Authoritative Device B block');
    expect(active[0]?.status).toBe('user_locked');
    expect(onRemoteApplied).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });

  it('replays newly unblocked deferred remote ops in the same session when flushKeepalive drains pendingOps with DUPLICATE', async () => {
    const store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Compilers', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'SSA');
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: {
          id: 'blk_ka_same_sess',
          lectureId: lecture.id,
          sortKey: 'V',
          type: 'paragraph',
          contentMd: 'Local keepalive v2',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'stable',
          supersededBy: null,
          revision: 2,
          updatedAt: 2000,
        },
      },
    ]);

    const serverLog: CloudSyncOpRecord[] = [
      {
        serverSeq: 5,
        userId: 'u_ka_same',
        clientOpId: 'ka_same_sess_v2',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_ka_same_sess',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        resultingRevision: 2,
        rebalanceEpoch: null,
        payload: { contentMd: 'Local keepalive v2' },
        createdAt: 2000,
      },
      {
        serverSeq: 6,
        userId: 'u_ka_same',
        clientOpId: 'dev_b_same_sess_v3',
        lectureId: lecture.id,
        entityType: 'note_block',
        entityId: 'blk_ka_same_sess',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 2,
        resultingRevision: 3,
        rebalanceEpoch: null,
        payload: { contentMd: 'Device B newer v3 (same session)' },
        createdAt: 2600,
      },
    ];

    let failFirstPush = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
        const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
        const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
        return jsonResponse({ ops, latestSeq, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        if (failFirstPush) {
          failFirstPush = false;
          throw new TypeError('transient offline during syncNow push');
        }
        return jsonResponse({
          results: [
            {
              clientOpId: 'ka_same_sess_v2',
              outcome: 'DUPLICATE',
              serverSeq: 5,
              revision: 2,
              conflictReason: null,
              needsRebalance: false,
            },
          ],
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const onRemoteApplied = vi.fn();
    const coordinator = new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'tok_ka_same',
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage: makeMemoryStorage(),
      debounceMs: 5000,
      getUserScopeKey: () => 'u_ka_same',
      storeBridge: {
        applyRemoteSyncOps: (ops) => store.applyRemoteSyncOps(ops),
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

    coordinator.enqueueOp({
      clientOpId: 'ka_same_sess_v2',
      lectureId: lecture.id,
      entityId: 'blk_ka_same_sess',
      opKind: 'update_block',
      actor: 'ai_synthesis',
      baseRevision: 1,
      payload: { contentMd: 'Local keepalive v2' },
    });

    // Step 1 pulls & defers seq 5 & 6 (lastServerSeq=6 in memory); Step 3 fails offline
    await coordinator.syncNow();
    expect(coordinator.getStatusSnapshot().status).toBe('offline');
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Local keepalive v2');

    // Same session: flushKeepalive succeeds with DUPLICATE (seq 5), draining pendingOps to []
    coordinator.flushKeepalive();
    await vi.waitFor(() => {
      expect(coordinator.getStatusSnapshot().pendingCount).toBe(0);
    });

    // Deferred seq 6 MUST be replayed immediately (not orphaned!) and remain converged after next syncNow
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Device B newer v3 (same session)');
    expect(coordinator.getKnownBlockRevision('blk_ka_same_sess')).toBe(3);
    expect(onRemoteApplied).toHaveBeenCalledTimes(1);

    await coordinator.syncNow();
    expect(store.getBlocks(lecture.id)[0]?.contentMd).toBe('Device B newer v3 (same session)');

    coordinator.dispose();
  });
});
