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
});
