import { describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import type { NoteBlock } from '../hostLink';
import {
  PC_SECRETS_SESSION_KEY,
  PcStorageNotebookPersistence,
} from '../live-browser/pcStorage';
import { NotebookStore } from '../notebookStore';
import { makeMemoryStorage } from '../testCatalogFixtures';
import {
  CloudSyncClient,
  type CloudSyncOpInput,
  type CloudSyncOpRecord,
  type CloudSyncOpResult,
} from './cloudSyncClient';
import { CloudSyncCoordinator } from './cloudSyncCoordinator';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seedLectureBlock(
  store: NotebookStore,
  lectureId: string,
  id: string,
  contentMd: string,
  extra: Partial<NoteBlock> = {},
): void {
  store.applyBlockDeltas(lectureId, [
    {
      type: 'insert',
      block: {
        id,
        lectureId,
        sortKey: 'V',
        type: 'paragraph',
        contentMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 1000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
        ...extra,
      },
    },
  ]);
}

function makeRemoteRecord(
  serverSeq: number,
  entityId: string,
  opKind: CloudSyncOpRecord['opKind'],
  payload: CloudSyncOpRecord['payload'],
  extra: Partial<CloudSyncOpRecord> = {},
): CloudSyncOpRecord {
  return {
    serverSeq,
    userId: 'u_test',
    clientOpId: `remote_${serverSeq}`,
    lectureId: '',
    entityType: 'note_block',
    entityId,
    opKind,
    actor: 'ai_synthesis',
    baseRevision: 1,
    resultingRevision: 2,
    rebalanceEpoch: null,
    payload,
    createdAt: 1000 + serverSeq * 100,
    ...extra,
  };
}

function makeLocalInput(
  clientOpId: string,
  entityId: string,
  opKind: CloudSyncOpInput['opKind'],
  payload: CloudSyncOpInput['payload'],
  extra: Partial<CloudSyncOpInput> = {},
): CloudSyncOpInput {
  return {
    clientOpId,
    lectureId: '',
    entityId,
    opKind,
    actor: 'ai_synthesis',
    baseRevision: 1,
    payload,
    ...extra,
  };
}

function makeAckResult(
  clientOpId: string,
  outcome: CloudSyncOpResult['outcome'] = 'APPLIED',
  extra: Partial<CloudSyncOpResult> = {},
): CloudSyncOpResult {
  return {
    clientOpId,
    outcome,
    serverSeq: null,
    revision: null,
    conflictReason: null,
    needsRebalance: false,
    ...extra,
  };
}

interface SyncTestHarnessOptions {
  userId?: string;
  baseUrl?: string;
  storage?: Storage;
  initialServerLog?: CloudSyncOpRecord[];
  onPush?: (
    ops: CloudSyncOpInput[],
    ctx: { serverLog: CloudSyncOpRecord[]; keepalive: boolean; nextSeq: () => number },
  ) => Promise<CloudSyncOpResult[]> | CloudSyncOpResult[];
  onPull?: (afterSeq: number, serverLog: CloudSyncOpRecord[]) => Promise<Response> | Response;
}

function createSyncHarness(opts: SyncTestHarnessOptions = {}) {
  const store = new NotebookStore({ seedDemo: false });
  const course = store.saveCourse({ title: 'Course', colorHex: '#2563EB' });
  const lecture = store.createLecture(course.id, 'Lecture');
  const storage = opts.storage ?? makeMemoryStorage();
  const serverLog: CloudSyncOpRecord[] = [...(opts.initialServerLog ?? [])];
  let seqCursor = 1;
  const pullAfterSeqs: number[] = [];
  const nextSeq = () => {
    const maxExisting = serverLog.reduce((max, op) => Math.max(max, op.serverSeq), 0);
    if (seqCursor <= maxExisting) {
      seqCursor = maxExisting + 1;
    }
    return seqCursor++;
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/v1/sync/ops') && method === 'GET') {
      const afterSeq = Number(new URL(url).searchParams.get('afterSeq') ?? '0');
      pullAfterSeqs.push(afterSeq);
      if (opts.onPull) {
        return opts.onPull(afterSeq, serverLog);
      }
      const ops = serverLog.filter((op) => op.serverSeq > afterSeq);
      const latestSeq = ops[ops.length - 1]?.serverSeq ?? afterSeq;
      return jsonResponse({ ops, latestSeq, hasMore: false });
    }
    if (url.endsWith('/v1/sync/ops') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { ops: CloudSyncOpInput[] };
      const results = opts.onPush
        ? await opts.onPush(body.ops, { serverLog, keepalive: Boolean(init?.keepalive), nextSeq })
        : body.ops.map((op) => {
            const seq = nextSeq();
            serverLog.push(
              makeRemoteRecord(seq, op.entityId, op.opKind, op.payload, {
                userId: opts.userId ?? 'u_test',
                clientOpId: op.clientOpId,
                lectureId: op.lectureId ?? '',
                actor: op.actor,
                baseRevision: op.baseRevision ?? null,
                resultingRevision: 1,
              }),
            );
            return makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: seq, revision: 1 });
          });
      return jsonResponse({ results, shouldRebalanceLectureIds: [] });
    }
    return jsonResponse({}, 404);
  });

  const applyRemoteSpy = vi.fn((ops: readonly CloudSyncOpRecord[]) => store.applyRemoteSyncOps(ops));
  const onRemoteApplied = vi.fn();
  let activeUser: string | null = opts.userId ?? 'u_test';
  const makeCoordinator = (overrideOpts?: {
    baseUrl?: string;
    getUserScopeKey?: () => string | null;
    onAuthUnauthorized?: () => void;
  }) =>
    new CloudSyncCoordinator({
      client: new CloudSyncClient({
        baseUrl: overrideOpts?.baseUrl ?? opts.baseUrl ?? 'https://api.keyleaf.dev',
        getAuthToken: () => (activeUser ? `tok_${activeUser}` : null),
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
      storage,
      debounceMs: 5000,
      getUserScopeKey: overrideOpts?.getUserScopeKey ?? (() => activeUser),
      onAuthUnauthorized: overrideOpts?.onAuthUnauthorized,
      storeBridge: {
        applyRemoteSyncOps: applyRemoteSpy,
        applyRebalanceKeyMap: (lecId, keyMap) => store.applyRebalanceKeyMap(lecId, keyMap),
        exportBootstrapSyncOps: () => [],
        onRemoteStateApplied: onRemoteApplied,
      },
    });

  return {
    store,
    course,
    lecture,
    storage,
    serverLog,
    pullAfterSeqs,
    fetchMock,
    applyRemoteSpy,
    onRemoteApplied,
    setUser: (u: string | null) => {
      activeUser = u;
    },
    makeCoordinator,
    coordinator: makeCoordinator(),
  };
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
    const h = createSyncHarness({
      userId: 'u_echo',
      initialServerLog: [
        makeRemoteRecord(
          1,
          'course_remote_b',
          'upsert_course',
          { title: 'Remote Course B', colorHex: '#2563EB', glossaryHint: '' },
          {
            userId: 'u_echo',
            clientOpId: 'remote_dev_b_course',
            entityType: 'course',
            actor: 'user',
            baseRevision: null,
            resultingRevision: null,
          },
        ),
      ],
    });

    h.coordinator.enqueueOp(
      makeLocalInput(
        'local_ins_1',
        'blk_local_1',
        'insert_block',
        { sortKey: 'V', type: 'paragraph', contentMd: 'Live chunk 1', status: 'draft' },
        { lectureId: h.lecture.id, baseRevision: 0 },
      ),
    );

    await h.coordinator.syncNow();
    expect(h.pullAfterSeqs).toEqual([0, 1]);
    expect(h.applyRemoteSpy).toHaveBeenCalledTimes(1);
    expect(h.applyRemoteSpy.mock.calls[0]![0].map((o) => o.clientOpId)).toEqual(['remote_dev_b_course']);
    expect(h.onRemoteApplied).toHaveBeenCalledTimes(1);

    await h.coordinator.syncNow();
    expect(h.pullAfterSeqs).toEqual([0, 1, 2]);
    expect(h.applyRemoteSpy).toHaveBeenCalledTimes(1);
    expect(h.onRemoteApplied).toHaveBeenCalledTimes(1);
    h.coordinator.dispose();
  });

  it('persists acknowledgedClientOpIds and blockRevisions from flushKeepalive so stale self-echoes never overwrite newer unpushed local ops across reload', async () => {
    const revByEntity = new Map<string, number>();
    const h = createSyncHarness({
      userId: 'u_ka',
      onPush: (ops, { serverLog, nextSeq }) =>
        ops.map((op) => {
          const seq = nextSeq();
          const rev = (revByEntity.get(op.entityId) ?? 0) + 1;
          revByEntity.set(op.entityId, rev);
          serverLog.push(
            makeRemoteRecord(seq, op.entityId, op.opKind, op.payload, {
              userId: 'u_ka',
              clientOpId: op.clientOpId,
              lectureId: op.lectureId ?? '',
              actor: op.actor,
              baseRevision: rev - 1,
              resultingRevision: rev,
            }),
          );
          return makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: seq, revision: rev });
        }),
    });
    seedLectureBlock(h.store, h.lecture.id, 'blk_ka', 'Draft v1', { status: 'draft' });

    h.coordinator.enqueueOp(
      makeLocalInput(
        'ka_ins_v1',
        'blk_ka',
        'insert_block',
        { sortKey: 'V', type: 'paragraph', contentMd: 'Draft v1', status: 'draft' },
        { lectureId: h.lecture.id, baseRevision: 0 },
      ),
    );
    h.coordinator.flushKeepalive();
    await vi.waitFor(() => {
      expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(0);
    });
    expect(h.coordinator.getKnownBlockRevision('blk_ka')).toBe(1);
    h.coordinator.dispose();

    h.store.applyBlockDeltas(h.lecture.id, [
      {
        type: 'update',
        block: { ...h.store.getBlocks(h.lecture.id)[0]!, contentMd: 'Polished v2', status: 'stable', revision: 2 },
      },
    ]);
    const coord2 = h.makeCoordinator();
    coord2.enqueueOp(
      makeLocalInput(
        'local_upd_v2',
        'blk_ka',
        'update_block',
        { sortKey: 'V', type: 'paragraph', contentMd: 'Polished v2', status: 'stable' },
        { lectureId: h.lecture.id, baseRevision: 1 },
      ),
    );
    await coord2.syncNow();

    expect(h.applyRemoteSpy).not.toHaveBeenCalled();
    expect(h.onRemoteApplied).not.toHaveBeenCalled();
    expect(h.store.getBlocks(h.lecture.id)[0]?.contentMd).toBe('Polished v2');
    expect(coord2.getKnownBlockRevision('blk_ka')).toBe(2);
    coord2.dispose();
  });

  it('never wipes a local block when retract_block(X) is APPLIED and insert_block(X) hits CONFLICT: BLOCK_ALREADY_EXISTS in the same batch', async () => {
    let seq = 5;
    const h = createSyncHarness({
      userId: 'u_wipe',
      onPush: (ops, { serverLog }) =>
        ops.map((op) => {
          if (op.opKind === 'retract_block') {
            const s = seq++;
            serverLog.push(
              makeRemoteRecord(s, op.entityId, 'retract_block', {}, {
                userId: 'u_wipe',
                clientOpId: op.clientOpId,
                lectureId: op.lectureId ?? '',
                resultingRevision: 2,
              }),
            );
            return makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: s, revision: 2 });
          }
          return makeAckResult(op.clientOpId, 'CONFLICT', {
            revision: 2,
            conflictReason: 'BLOCK_ALREADY_EXISTS',
          });
        }),
    });
    seedLectureBlock(h.store, h.lecture.id, 'blk_x', 'Polished block X', { revision: 2 });

    h.coordinator.enqueueOps([
      makeLocalInput('op_ret_x', 'blk_x', 'retract_block', {}, { lectureId: h.lecture.id, baseRevision: 1 }),
      makeLocalInput(
        'op_ins_x',
        'blk_x',
        'insert_block',
        { sortKey: 'V', type: 'paragraph', contentMd: 'Polished block X', status: 'stable' },
        { lectureId: h.lecture.id, baseRevision: 0 },
      ),
    ]);

    await h.coordinator.syncNow();
    expect(h.applyRemoteSpy).not.toHaveBeenCalled();
    expect(h.onRemoteApplied).not.toHaveBeenCalled();
    expect(h.store.getActiveBlocks(h.lecture.id).map((b) => b.id)).toEqual(['blk_x']);
    expect(h.store.getActiveBlocks(h.lecture.id)[0]?.contentMd).toBe('Polished block X');
    expect(h.coordinator.getKnownBlockRevision('blk_x')).toBe(2);
    h.coordinator.dispose();
  });

  it('protects pending local entities from stale overwrites while still converging on REVISION_MISMATCH, USER_LOCKED, and remote ops on other entities', async () => {
    const h = createSyncHarness({
      userId: 'u_conv',
      onPush: (ops, { serverLog, nextSeq }) =>
        ops.map((op) => {
          if (op.entityId === 'blk_local_wins') {
            const seq = nextSeq();
            serverLog.push(
              makeRemoteRecord(seq, op.entityId, op.opKind, op.payload, {
                clientOpId: op.clientOpId,
                lectureId: op.lectureId ?? '',
                resultingRevision: 3,
              }),
            );
            return makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: seq, revision: 3 });
          }
          if (op.entityId === 'blk_conflict') {
            serverLog.push(
              makeRemoteRecord(nextSeq(), 'blk_conflict', 'update_block', {
                contentMd: 'Authoritative Device B rev 3',
              }, {
                clientOpId: 'dev_b_rev3_conflict',
                lectureId: op.lectureId ?? '',
                baseRevision: 2,
                resultingRevision: 3,
              }),
            );
            return makeAckResult(op.clientOpId, 'CONFLICT', {
              revision: 2,
              conflictReason: 'REVISION_MISMATCH',
            });
          }
          return makeAckResult(op.clientOpId, 'CONFLICT', {
            revision: 2,
            conflictReason: 'USER_LOCKED',
          });
        }),
    });
    const lecId = h.lecture.id;
    seedLectureBlock(h.store, lecId, 'blk_local_wins', 'Local newer edit', { sortKey: 'V', revision: 2 });
    seedLectureBlock(h.store, lecId, 'blk_conflict', 'Stale local edit', { sortKey: 'W', revision: 1 });
    seedLectureBlock(h.store, lecId, 'blk_locked', 'Local AI rewrite attempt', {
      sortKey: 'X',
      status: 'draft',
    });
    h.serverLog.push(
      makeRemoteRecord(10, 'blk_local_wins', 'update_block', { contentMd: 'Stale server text' }, { lectureId: lecId }),
      makeRemoteRecord(11, 'blk_conflict', 'update_block', { contentMd: 'Authoritative Device B rev 2' }, { lectureId: lecId }),
      makeRemoteRecord(
        12,
        'blk_locked',
        'user_edit_block',
        { contentMd: 'Locked on phone', status: 'user_locked' },
        { lectureId: lecId, actor: 'user' },
      ),
      makeRemoteRecord(
        13,
        'blk_other_remote',
        'insert_block',
        { sortKey: 'Y', type: 'paragraph', contentMd: 'Remote sibling block', status: 'user_locked' },
        { lectureId: lecId, actor: 'user', baseRevision: 0, resultingRevision: 1 },
      ),
    );

    h.coordinator.enqueueOps([
      makeLocalInput('local_win_op', 'blk_local_wins', 'update_block', { contentMd: 'Local newer edit' }, { lectureId: lecId, baseRevision: null }),
      makeLocalInput('local_stale_conflict_op', 'blk_conflict', 'update_block', { contentMd: 'Stale local edit' }, { lectureId: lecId }),
      makeLocalInput('local_ai_locked_op', 'blk_locked', 'update_block', { contentMd: 'Local AI rewrite attempt' }, { lectureId: lecId }),
    ]);

    await h.coordinator.syncNow();
    const byId = new Map(h.store.getBlocks(lecId).map((b) => [b.id, b]));
    expect(byId.get('blk_local_wins')?.contentMd).toBe('Local newer edit');
    expect(h.coordinator.getKnownBlockRevision('blk_local_wins')).toBe(3);
    expect(byId.get('blk_conflict')?.contentMd).toBe('Authoritative Device B rev 3');
    expect(h.coordinator.getKnownBlockRevision('blk_conflict')).toBe(3);
    expect(byId.get('blk_locked')?.contentMd).toBe('Locked on phone');
    expect(byId.get('blk_locked')?.status).toBe('user_locked');
    expect(byId.get('blk_other_remote')?.contentMd).toBe('Remote sibling block');
    expect(h.onRemoteApplied).toHaveBeenCalled();
    h.coordinator.dispose();
  });

  it('replays newer remote ops after DUPLICATE ack across reload and in-session flushKeepalive', async () => {
    for (const mode of ['reload', 'same_session_keepalive'] as const) {
      let failFirstPush = true;
      const h = createSyncHarness({
        userId: `u_dup_${mode}`,
        onPush: () => {
          if (failFirstPush) {
            failFirstPush = false;
            throw new TypeError('offline between pull and push');
          }
          return [makeAckResult('ka_unacked_v2', 'DUPLICATE', { serverSeq: 5, revision: 2 })];
        },
      });
      const lecId = h.lecture.id;
      seedLectureBlock(h.store, lecId, 'blk_dup', 'Local keepalive edit v2', { revision: 2 });
      h.serverLog.push(
        makeRemoteRecord(5, 'blk_dup', 'update_block', { contentMd: 'Local keepalive edit v2' }, {
          clientOpId: 'ka_unacked_v2',
          lectureId: lecId,
        }),
        makeRemoteRecord(6, 'blk_dup', 'update_block', { contentMd: `Device B newer v3 (${mode})` }, {
          clientOpId: 'dev_b_newer_v3',
          lectureId: lecId,
          baseRevision: 2,
          resultingRevision: 3,
        }),
      );

      h.coordinator.enqueueOp(
        makeLocalInput('ka_unacked_v2', 'blk_dup', 'update_block', { contentMd: 'Local keepalive edit v2' }, { lectureId: lecId }),
      );
      await h.coordinator.syncNow();
      expect(h.coordinator.getStatusSnapshot().status).toBe('offline');
      expect(h.store.getBlocks(lecId)[0]?.contentMd).toBe('Local keepalive edit v2');

      if (mode === 'reload') {
        h.coordinator.dispose();
        const reloaded = h.makeCoordinator();
        await reloaded.syncNow();
        expect(reloaded.getStatusSnapshot().status).toBe('synced');
        expect(h.store.getBlocks(lecId)[0]?.contentMd).toBe('Device B newer v3 (reload)');
        expect(reloaded.getKnownBlockRevision('blk_dup')).toBe(3);
        expect(h.onRemoteApplied).toHaveBeenCalledTimes(1);
        reloaded.dispose();
      } else {
        h.coordinator.flushKeepalive();
        await vi.waitFor(() => {
          expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(0);
        });
        expect(h.store.getBlocks(lecId)[0]?.contentMd).toBe('Device B newer v3 (same_session_keepalive)');
        expect(h.coordinator.getKnownBlockRevision('blk_dup')).toBe(3);
        expect(h.onRemoteApplied).toHaveBeenCalledTimes(1);
        await h.coordinator.syncNow();
        expect(h.store.getBlocks(lecId)[0]?.contentMd).toBe('Device B newer v3 (same_session_keepalive)');
        h.coordinator.dispose();
      }
    }
  });

  it('converges deferred Device B ops when local ops hit terminal CONFLICT: BLOCK_ALREADY_EXISTS or NOT_FOUND', async () => {
    const h = createSyncHarness({
      userId: 'u_term',
      onPush: (ops) =>
        ops.map((op) =>
          op.entityId === 'blk_collide'
            ? makeAckResult(op.clientOpId, 'CONFLICT', { revision: 1, conflictReason: 'BLOCK_ALREADY_EXISTS' })
            : makeAckResult(op.clientOpId, 'NOT_FOUND', { conflictReason: 'BLOCK_NOT_FOUND' }),
        ),
    });
    const lecId = h.lecture.id;
    seedLectureBlock(h.store, lecId, 'blk_collide', 'Local colliding insert', { sortKey: 'V', status: 'draft' });
    seedLectureBlock(h.store, lecId, 'blk_deleted', 'Local update on deleted block', { sortKey: 'W', status: 'draft', revision: 2 });
    h.serverLog.push(
      makeRemoteRecord(
        20,
        'blk_collide',
        'insert_block',
        { sortKey: 'V', type: 'paragraph', contentMd: 'Authoritative Device B block', status: 'user_locked' },
        { lectureId: lecId, actor: 'user', baseRevision: 0, resultingRevision: 1 },
      ),
      makeRemoteRecord(21, 'blk_deleted', 'retract_block', {}, { lectureId: lecId, actor: 'user' }),
    );

    h.coordinator.enqueueOps([
      makeLocalInput('local_ins_collide', 'blk_collide', 'insert_block', { sortKey: 'V', type: 'paragraph', contentMd: 'Local colliding insert' }, { lectureId: lecId, baseRevision: 0 }),
      makeLocalInput('local_upd_deleted', 'blk_deleted', 'update_block', { contentMd: 'Local update on deleted block' }, { lectureId: lecId }),
    ]);

    await h.coordinator.syncNow();
    const active = h.store.getActiveBlocks(lecId);
    expect(active.map((b) => b.id)).toEqual(['blk_collide']);
    expect(active[0]?.contentMd).toBe('Authoritative Device B block');
    expect(active[0]?.status).toBe('user_locked');
    expect(h.onRemoteApplied).toHaveBeenCalledTimes(1);
    h.coordinator.dispose();
  });

  // ─── SEC-01, DIFF HIGH-1, DIFF MEDIUM-3, SEC-04, SEC-05 Regression Tests ───

  it('isolates in-flight syncNow across sign-out and account switch and purges signed-out sync state from localStorage', async () => {
    let releaseAlicePull!: () => void;
    let alicePullStarted!: () => void;
    const alicePullReady = new Promise<void>((resolve) => {
      alicePullStarted = resolve;
    });
    let pullCall = 0;

    const h = createSyncHarness({
      userId: 'user_alice',
      onPull: async () => {
        pullCall += 1;
        if (pullCall === 1) {
          alicePullStarted();
          await new Promise<void>((resolve) => {
            releaseAlicePull = resolve;
          });
          return jsonResponse({
            ops: [
              makeRemoteRecord(99, 'blk_alice_leak', 'insert_block', {
                sortKey: 'V',
                type: 'paragraph',
                contentMd: 'Alice secret note',
              }, { userId: 'user_alice', lectureId: h.lecture.id, resultingRevision: 9 }),
            ],
            latestSeq: 99,
            hasMore: false,
          });
        }
        return jsonResponse({
          ops: [
            makeRemoteRecord(1, 'blk_bob_ok', 'insert_block', {
              sortKey: 'V',
              type: 'paragraph',
              contentMd: 'Bob note',
            }, { userId: 'user_bob', lectureId: h.lecture.id, resultingRevision: 1 }),
          ],
          latestSeq: 1,
          hasMore: false,
        });
      },
    });

    h.coordinator.enqueueOp(
      makeLocalInput('alice_pending', 'blk_a', 'update_block', { contentMd: 'Alice unsynced' }, { lectureId: h.lecture.id }),
    );
    expect(h.storage.length).toBe(1);
    const aliceSyncPromise = h.coordinator.syncNow();
    await alicePullReady;

    // Alice signs out while her pullOps is still in flight -> her persisted sync state MUST be purged
    await h.coordinator.onAuthChanged(false);
    expect(h.storage.length).toBe(0);
    expect(h.coordinator.getStatusSnapshot().status).toBe('local');

    // Bob signs in immediately -> MUST NOT await Alice's stale in-flight promise
    h.setUser('user_bob');
    await h.coordinator.onAuthChanged(true);
    expect(h.store.getActiveBlocks(h.lecture.id).map((b) => b.id)).toEqual(['blk_bob_ok']);

    // Now Alice's stale pullOps finally resolves -> MUST NOT mutate Bob's store, revisions, or storage!
    releaseAlicePull();
    await aliceSyncPromise;

    expect(h.store.getActiveBlocks(h.lecture.id).map((b) => b.id)).toEqual(['blk_bob_ok']);
    expect(h.coordinator.getKnownBlockRevision('blk_alice_leak')).toBeNull();
    expect(h.coordinator.getKnownBlockRevision('blk_bob_ok')).toBe(1);
    expect(h.storage.length).toBe(1);
    const bobSaved = JSON.parse(h.storage.getItem(h.storage.key(0)!)!) as { lastServerSeq: number };
    expect(bobSaved.lastServerSeq).toBe(1);
    h.coordinator.dispose();
  });

  it('hashes baseUrl and long/special user IDs in sanitizeScopeKey so distinct users never collide in localStorage', () => {
    const longBaseUrl = `https://sync.keyleaf.dev/${'segment/'.repeat(28)}api`;
    expect(longBaseUrl.length).toBeGreaterThan(200);
    const storage = makeMemoryStorage();
    const h = createSyncHarness({ storage, baseUrl: longBaseUrl });

    const distinctUsers = [
      'user_alpha',
      'user_beta',
      `${'x'.repeat(70)}_one`,
      `${'x'.repeat(70)}_two`,
      'user+plus',
      'user/slash',
    ];
    for (const uid of distinctUsers) {
      h.setUser(uid);
      const coord = h.makeCoordinator({ baseUrl: longBaseUrl, getUserScopeKey: () => uid });
      coord.enqueueOp(
        makeLocalInput(`op_${uid}`, 'blk_1', 'update_block', { contentMd: uid }, { lectureId: h.lecture.id }),
      );
      coord.dispose();
    }

    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)!);
    expect(keys).toHaveLength(distinctUsers.length);
    expect(new Set(keys).size).toBe(distinctUsers.length);
    for (const key of keys) {
      expect(key.startsWith('keyleaf:cloud_sync_state:v1:')).toBe(true);
    }
  });

  it('preserves content-bearing deferred remote ops when a field-partial local unlock_block is APPLIED at a higher serverSeq', async () => {
    const h = createSyncHarness({
      userId: 'u_unlock',
      onPush: (ops, { nextSeq }) =>
        ops.map((op) => makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: nextSeq(), revision: 3 })),
    });
    const lecId = h.lecture.id;
    // Local user already unlocked b1 (status='stable') locally while Device B's edit sits at seq 10
    seedLectureBlock(h.store, lecId, 'b1', 'Old local text', { status: 'stable', revision: 1 });
    h.serverLog.push(
      makeRemoteRecord(
        10,
        'b1',
        'user_edit_block',
        { contentMd: 'Device B updated prose', status: 'user_locked' },
        { lectureId: lecId, actor: 'user', resultingRevision: 2 },
      ),
    );

    h.coordinator.enqueueOp(
      makeLocalInput('local_unlock_b1', 'b1', 'unlock_block', {}, { lectureId: lecId, actor: 'user' }),
    );
    await h.coordinator.syncNow();

    const block = h.store.getActiveBlocks(lecId).find((b) => b.id === 'b1');
    expect(block?.contentMd).toBe('Device B updated prose');
    expect(block?.status).toBe('stable');
    h.coordinator.dispose();
  });

  it('retains replacement block creation when a local APPLIED op supersedes the retracted target of a deferred multi-entity replace_block', async () => {
    let nextPushSeq = 15;
    const h = createSyncHarness({
      userId: 'u_rep_multi',
      onPush: (ops) =>
        ops.map((op) => makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: nextPushSeq++, revision: 3 })),
    });
    const lecId = h.lecture.id;
    seedLectureBlock(h.store, lecId, 'b1', 'Winning local edit on b1', { sortKey: 'V', revision: 3 });
    h.serverLog.push(
      makeRemoteRecord(
        10,
        'b1',
        'replace_block',
        {
          replacement: {
            id: 'b2',
            sortKey: 'W',
            type: 'paragraph',
            contentMd: 'Sibling replacement b2 from Device B',
            status: 'stable',
          },
        },
        { lectureId: lecId, actor: 'ai_synthesis', resultingRevision: 2 },
      ),
    );

    h.coordinator.enqueueOp(
      makeLocalInput(
        'local_win_b1',
        'b1',
        'user_edit_block',
        { contentMd: 'Winning local edit on b1', status: 'user_locked' },
        { lectureId: lecId, actor: 'user', baseRevision: null },
      ),
    );
    await h.coordinator.syncNow();

    const byId = new Map(h.store.getActiveBlocks(lecId).map((b) => [b.id, b]));
    expect(byId.get('b1')?.contentMd).toBe('Winning local edit on b1');
    expect(byId.get('b2')?.contentMd).toBe('Sibling replacement b2 from Device B');
    h.coordinator.dispose();
  });

  it('scopes Step 5 convergence override strictly to convergenceEntityKeys so concurrent local edits on unrelated blocks stay protected', async () => {
    let pushCount = 0;
    const h = createSyncHarness({
      userId: 'u_scoped_override',
      onPush: (ops, { serverLog, nextSeq }) => {
        pushCount += 1;
        if (pushCount === 1) {
          // Concurrent edit on unrelated block arrives while first push is in flight
          h.coordinator.enqueueOp(
            makeLocalInput(
              'local_unrelated_edit',
              'blk_unrelated',
              'user_edit_block',
              { contentMd: 'Unrelated local typing', status: 'user_locked' },
              { lectureId: h.lecture.id, actor: 'user', baseRevision: null },
            ),
          );
          // Server has newer ops for BOTH blk_conflict AND blk_unrelated before Step 5 pull
          serverLog.push(
            makeRemoteRecord(nextSeq(), 'blk_conflict', 'update_block', { contentMd: 'Server authoritative rev 3' }, {
              lectureId: h.lecture.id,
              resultingRevision: 3,
            }),
            makeRemoteRecord(nextSeq(), 'blk_unrelated', 'update_block', { contentMd: 'Stale remote overwrite' }, {
              lectureId: h.lecture.id,
              resultingRevision: 2,
            }),
          );
          return [makeAckResult(ops[0]!.clientOpId, 'CONFLICT', { revision: 2, conflictReason: 'REVISION_MISMATCH' })];
        }
        // Fail second batch push (for blk_unrelated) so blk_unrelated stays pending into Step 5?
        // Actually Step 3 loops while pendingOps.length > 0; keep blk_unrelated unacked in Step 3 by returning empty results.
        return [];
      },
    });
    const lecId = h.lecture.id;
    seedLectureBlock(h.store, lecId, 'blk_conflict', 'Stale conflict text', { sortKey: 'V' });
    seedLectureBlock(h.store, lecId, 'blk_unrelated', 'Unrelated local typing', { sortKey: 'W' });

    h.coordinator.enqueueOp(
      makeLocalInput('local_conflict_op', 'blk_conflict', 'update_block', { contentMd: 'Stale conflict text' }, { lectureId: lecId }),
    );
    await h.coordinator.syncNow();

    const byId = new Map(h.store.getActiveBlocks(lecId).map((b) => [b.id, b]));
    expect(byId.get('blk_conflict')?.contentMd).toBe('Server authoritative rev 3');
    expect(byId.get('blk_unrelated')?.contentMd).toBe('Unrelated local typing');
    h.coordinator.dispose();
  });

  it('drops malformed pendingOps from storage and isolates prototype-property block IDs in blockRevisions', async () => {
    const storage = makeMemoryStorage();
    const pushedIds: string[] = [];
    const h = createSyncHarness({
      userId: 'u_proto',
      storage,
      onPush: (ops, { nextSeq }) => {
        pushedIds.push(...ops.map((o) => o.clientOpId));
        return ops.map((op) => makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: nextSeq(), revision: 4 }));
      },
    });

    // Discover the scope key cleanly via one valid enqueue, then inject malformed pendingOps & proto revisions
    h.coordinator.enqueueOp(
      makeLocalInput('seed_op', 'constructor', 'update_block', { contentMd: 'init' }, { lectureId: h.lecture.id }),
    );
    const scopeStorageKey = storage.key(0)!;
    h.coordinator.dispose();

    storage.setItem(
      scopeStorageKey,
      JSON.stringify({
        lastServerSeq: 0,
        bootstrapped: true,
        blockRevisions: { constructor: 2, toString: 3, valueOf: 4, hasOwnProperty: 5, badRev: -1 },
        pendingOps: [
          null,
          'not-an-object',
          { clientOpId: '', entityId: 'b1', opKind: 'update_block', payload: {} },
          { clientOpId: 'missing_payload', entityId: 'b1', opKind: 'update_block', payload: null },
          { clientOpId: 'bad_kind', entityId: 'b1', opKind: 'unknown_op', payload: {} },
          makeLocalInput('valid_proto_op', 'toString', 'update_block', { contentMd: 'ok' }, { lectureId: h.lecture.id }),
        ],
      }),
    );

    const coord = h.makeCoordinator();
    // Before load triggers, verify prototype properties never bleed through
    expect(coord.getKnownBlockRevision('constructor')).toBeNull();
    await coord.syncNow();

    expect(pushedIds).toEqual(['valid_proto_op']);
    expect(coord.getKnownBlockRevision('constructor')).toBe(2);
    expect(coord.getKnownBlockRevision('toString')).toBe(4);
    expect(coord.getKnownBlockRevision('valueOf')).toBe(4);
    expect(coord.getKnownBlockRevision('hasOwnProperty')).toBe(5);
    expect(coord.getKnownBlockRevision('badRev')).toBeNull();
    coord.dispose();
  });

  it('caps deferred remote ops per entity at 64, clamps persisted checkpoint below evictedDeferredMinSeq - 1, and catches up on convergence', async () => {
    let failFirstPush = true;
    const h = createSyncHarness({
      userId: 'u_evict',
      onPush: (ops) => {
        if (failFirstPush) {
          failFirstPush = false;
          throw new TypeError('offline');
        }
        return ops.map((op) =>
          makeAckResult(op.clientOpId, 'CONFLICT', { revision: 70, conflictReason: 'REVISION_MISMATCH' }),
        );
      },
    });
    const lecId = h.lecture.id;
    h.serverLog.push(
      makeRemoteRecord(
        1,
        'blk_flood',
        'insert_block',
        { sortKey: 'M0', type: 'paragraph', contentMd: 'Remote v1', status: 'stable' },
        { lectureId: lecId, baseRevision: 0, resultingRevision: 1 },
      ),
    );
    for (let s = 2; s <= 70; s += 1) {
      h.serverLog.push(
        makeRemoteRecord(
          s,
          'blk_flood',
          'update_block',
          { contentMd: `Remote v${s}` },
          { lectureId: lecId, baseRevision: s - 1, resultingRevision: s },
        ),
      );
    }

    h.coordinator.enqueueOp(
      makeLocalInput('local_flood_conflict', 'blk_flood', 'update_block', { contentMd: 'Local stale' }, { lectureId: lecId }),
    );
    await h.coordinator.syncNow();
    expect(h.coordinator.getStatusSnapshot().status).toBe('offline');

    // Seq 1..6 were evicted by the 64-per-entity cap -> persisted checkpoint MUST clamp to 0 (1 - 1)
    const savedAfterEvict = JSON.parse(h.storage.getItem(h.storage.key(0)!)!) as { lastServerSeq: number };
    expect(savedAfterEvict.lastServerSeq).toBe(0);

    // Same-session convergence rewinds and re-pulls from 0 so seq 1's sortKey ('M0') and seq 70's text are both applied
    await h.coordinator.syncNow();
    expect(h.coordinator.getStatusSnapshot().status).toBe('synced');
    const block = h.store.getActiveBlocks(lecId).find((b) => b.id === 'blk_flood');
    expect(block?.sortKey).toBe('M0');
    expect(block?.contentMd).toBe('Remote v70');
    const savedAfterConverge = JSON.parse(h.storage.getItem(h.storage.key(0)!)!) as { lastServerSeq: number };
    expect(savedAfterConverge.lastServerSeq).toBe(70);
    h.coordinator.dispose();
  });

  it('enforces keepalive UTF-8 body budget (<= 48 KiB multi-op batch, skipping > 60 KiB single op cleanly)', async () => {
    const keepaliveBatches: CloudSyncOpInput[][] = [];
    const h = createSyncHarness({
      userId: 'u_keepalive_budget',
      onPush: (ops, { keepalive, nextSeq }) => {
        if (keepalive) {
          keepaliveBatches.push(ops);
        }
        return ops.map((op) => makeAckResult(op.clientOpId, 'APPLIED', { serverSeq: nextSeq(), revision: 1 }));
      },
    });
    const lecId = h.lecture.id;

    // Three ~20 KiB ops -> first two fit under 48 KiB budget, third remains queued
    const chunk20k = 'a'.repeat(20 * 1024);
    h.coordinator.enqueueOps([
      makeLocalInput('ka_1', 'b_1', 'update_block', { contentMd: chunk20k }, { lectureId: lecId }),
      makeLocalInput('ka_2', 'b_2', 'update_block', { contentMd: chunk20k }, { lectureId: lecId }),
      makeLocalInput('ka_3', 'b_3', 'update_block', { contentMd: chunk20k }, { lectureId: lecId }),
    ]);
    h.coordinator.flushKeepalive();
    await vi.waitFor(() => {
      expect(keepaliveBatches).toHaveLength(1);
      expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(1);
    });
    expect(keepaliveBatches[0]!.map((op) => op.clientOpId)).toEqual(['ka_1', 'ka_2']);

    // Flush remaining op via normal syncNow, then test single > 60 KiB op
    await h.coordinator.syncNow();
    expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(0);

    const chunk62k = 'é'.repeat(32 * 1024); // 64 KiB in UTF-8 (2 bytes per char)
    h.coordinator.enqueueOp(
      makeLocalInput('ka_oversize', 'b_huge', 'update_block', { contentMd: chunk62k }, { lectureId: lecId }),
    );
    h.coordinator.flushKeepalive();
    await Promise.resolve();
    // Keepalive skipped cleanly (no second keepalive batch sent), op stays safely queued for syncNow
    expect(keepaliveBatches).toHaveLength(1);
    expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(1);

    await h.coordinator.syncNow();
    expect(h.coordinator.getStatusSnapshot().pendingCount).toBe(0);
    h.coordinator.dispose();
  });
});
