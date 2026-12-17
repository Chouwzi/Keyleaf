import { describe, expect, test } from 'bun:test';
import { createCloudBackboneWorker } from '../src/index';
import type { PullOpsResult, RebalanceResult, SyncOpInput, SyncOpRecord, SyncOpResult } from '../src/opLogSync';
import type { StudioPreferences, WorkerEnv } from '../src/types';
import { generateTestEs256PrivateJwkJson, SqliteD1TestDatabase } from './d1Harness';

const API_ORIGIN = 'https://api.keyleaf.dev';
const BASE_NOW = 1_796_200_000_000;

interface AuthSessionPayload {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType: 'Bearer';
  user: {
    id: string;
    email: string;
    displayName: string;
    role: string;
    status: string;
    accessMode: string;
  };
}

interface ReplayedCourse {
  id: string;
  title: string;
  colorHex: string;
  glossaryHint: string;
}

interface ReplayedLecture {
  id: string;
  courseId: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  audioPath: string;
  status: string;
  starred?: boolean;
  privateNoteBlockIds?: string[];
  publicNoteBlockIds?: string[];
}

interface ReplayedBlock {
  id: string;
  lectureId: string;
  sortKey: string;
  type: string;
  contentMd: string;
  codeLang: string | null;
  calloutKind: string | null;
  audioStartMs: number;
  audioEndMs: number;
  status: string;
  revision: number;
}

interface ReplayedWorkspace {
  courses: Map<string, ReplayedCourse>;
  lectures: Map<string, ReplayedLecture>;
  blocksByLecture: Map<string, Map<string, ReplayedBlock>>;
  preferences: Partial<StudioPreferences>;
}

/**
 * Minimal client-side workspace reducer mirroring `web-canvas/src/bridge-client/notebookStore.ts#applyRemoteSyncOps`
 * to prove lossless Device A -> Server D1 -> Device B reconstruction.
 */
function replayOpsIntoFreshWorkspace(ops: readonly SyncOpRecord[]): ReplayedWorkspace {
  const state: ReplayedWorkspace = {
    courses: new Map(),
    lectures: new Map(),
    blocksByLecture: new Map(),
    preferences: {},
  };

  const getLectureBlocks = (lectureId: string): Map<string, ReplayedBlock> => {
    let map = state.blocksByLecture.get(lectureId);
    if (!map) {
      map = new Map();
      state.blocksByLecture.set(lectureId, map);
    }
    return map;
  };

  for (const op of ops) {
    const p = op.payload ?? {};
    switch (op.opKind) {
      case 'upsert_course': {
        const prev = state.courses.get(op.entityId);
        state.courses.set(op.entityId, {
          id: op.entityId,
          title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : (prev?.title ?? 'Untitled Course'),
          colorHex: typeof p.colorHex === 'string' && p.colorHex.trim() ? p.colorHex.trim() : (prev?.colorHex ?? '#2563EB'),
          glossaryHint: typeof p.glossaryHint === 'string' ? p.glossaryHint : (prev?.glossaryHint ?? ''),
        });
        break;
      }
      case 'delete_course': {
        state.courses.delete(op.entityId);
        for (const [lecId, lec] of [...state.lectures.entries()]) {
          if (lec.courseId === op.entityId) {
            state.lectures.delete(lecId);
            state.blocksByLecture.delete(lecId);
          }
        }
        break;
      }
      case 'upsert_lecture': {
        const lecId = op.entityId || op.lectureId;
        const prev = state.lectures.get(lecId);
        state.lectures.set(lecId, {
          id: lecId,
          courseId: typeof p.courseId === 'string' && p.courseId.trim() ? p.courseId.trim() : (prev?.courseId ?? 'course-default'),
          title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : (prev?.title ?? 'Untitled Session'),
          startedAt: typeof p.startedAt === 'number' ? p.startedAt : (prev?.startedAt ?? op.createdAt),
          endedAt: p.endedAt === null ? null : typeof p.endedAt === 'number' ? p.endedAt : (prev?.endedAt ?? null),
          durationMs: typeof p.durationMs === 'number' ? p.durationMs : (prev?.durationMs ?? 0),
          audioPath: typeof p.audioPath === 'string' && p.audioPath ? p.audioPath : (prev?.audioPath ?? ''),
          status: typeof p.status === 'string' ? p.status : (prev?.status ?? 'COMPLETED'),
          starred: typeof p.starred === 'boolean' ? p.starred : prev?.starred,
          privateNoteBlockIds: Array.isArray(p.privateNoteBlockIds) ? p.privateNoteBlockIds : prev?.privateNoteBlockIds,
          publicNoteBlockIds: Array.isArray(p.publicNoteBlockIds) ? p.publicNoteBlockIds : prev?.publicNoteBlockIds,
        });
        break;
      }
      case 'delete_lecture': {
        const lecId = op.entityId || op.lectureId;
        state.lectures.delete(lecId);
        state.blocksByLecture.delete(lecId);
        break;
      }
      case 'update_preferences': {
        state.preferences = { ...state.preferences, ...p };
        break;
      }
      case 'insert_block': {
        const blocks = getLectureBlocks(op.lectureId);
        blocks.set(op.entityId, {
          id: op.entityId,
          lectureId: op.lectureId,
          sortKey: p.sortKey ?? 'V',
          type: p.type ?? 'paragraph',
          contentMd: p.contentMd ?? '',
          codeLang: p.codeLang ?? null,
          calloutKind: p.calloutKind ?? null,
          audioStartMs: p.audioStartMs ?? 0,
          audioEndMs: p.audioEndMs ?? (p.audioStartMs ?? 0),
          status: typeof p.status === 'string' ? p.status : op.actor === 'user' ? 'user_locked' : 'draft',
          revision: op.resultingRevision ?? 1,
        });
        break;
      }
      case 'user_edit_block':
      case 'update_block': {
        const blocks = getLectureBlocks(op.lectureId);
        const prev = blocks.get(op.entityId);
        if (!prev) break;
        blocks.set(op.entityId, {
          ...prev,
          sortKey: p.sortKey ?? prev.sortKey,
          type: p.type ?? prev.type,
          contentMd: p.contentMd ?? prev.contentMd,
          codeLang: p.codeLang !== undefined ? p.codeLang : prev.codeLang,
          calloutKind: p.calloutKind !== undefined ? p.calloutKind : prev.calloutKind,
          audioStartMs: p.audioStartMs ?? prev.audioStartMs,
          audioEndMs: p.audioEndMs ?? prev.audioEndMs,
          status: op.opKind === 'user_edit_block' ? 'user_locked' : (typeof p.status === 'string' ? p.status : prev.status),
          revision: op.resultingRevision ?? prev.revision + 1,
        });
        break;
      }
      case 'unlock_block': {
        const prev = getLectureBlocks(op.lectureId).get(op.entityId);
        if (prev) {
          prev.status = 'stable';
          prev.revision = op.resultingRevision ?? prev.revision + 1;
        }
        break;
      }
      case 'retract_block':
      case 'delete_block': {
        getLectureBlocks(op.lectureId).delete(op.entityId);
        break;
      }
      case 'replace_block': {
        if (!p.replacement) break;
        const blocks = getLectureBlocks(op.lectureId);
        const prev = blocks.get(op.entityId);
        blocks.delete(op.entityId);
        const rep = p.replacement;
        blocks.set(rep.id, {
          id: rep.id,
          lectureId: op.lectureId,
          sortKey: rep.sortKey ?? prev?.sortKey ?? 'V',
          type: rep.type ?? prev?.type ?? 'paragraph',
          contentMd: rep.contentMd ?? '',
          codeLang: rep.codeLang ?? null,
          calloutKind: rep.calloutKind ?? null,
          audioStartMs: rep.audioStartMs ?? prev?.audioStartMs ?? 0,
          audioEndMs: rep.audioEndMs ?? prev?.audioEndMs ?? 0,
          status: rep.status ?? 'stable',
          revision: 1,
        });
        break;
      }
      case 'rebalance_lecture_keys': {
        const blocks = state.blocksByLecture.get(op.lectureId);
        if (!blocks || !p.keyMap) break;
        for (const [blockId, nextKey] of Object.entries(p.keyMap)) {
          const block = blocks.get(blockId);
          if (block) block.sortKey = nextKey;
        }
        break;
      }
    }
  }

  return state;
}

async function createTestHarness() {
  let now = BASE_NOW;
  const db = await SqliteD1TestDatabase.createMigrated();
  const privateJwkJson = await generateTestEs256PrivateJwkJson('cross-device-kid');
  const env: WorkerEnv = {
    DB: db,
    ENVIRONMENT: 'test',
    AUTH_JWT_PRIVATE_JWK: privateJwkJson,
    ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
  };
  const worker = createCloudBackboneWorker({
    clock: () => {
      now += 100;
      return now;
    },
    logSink: () => undefined,
  });

  const apiJson = async <T>(
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {},
  ): Promise<{ status: number; data: T }> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (init.token) headers['Authorization'] = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await worker.fetch(
      new Request(`${API_ORIGIN}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      }),
      env,
    );
    const data = (await res.json()) as T;
    return { status: res.status, data };
  };

  return { db, env, worker, apiJson };
}

describe('Cross-device mandatory auth & full D1 workspace persistence round-trip', () => {
  test('mandatory auth lifecycle: register -> me -> refresh rotation -> logout -> login', async () => {
    const { db, apiJson } = await createTestHarness();
    try {
      // Public auth providers advertise open registration by default
      const providersRes = await apiJson<{ emailPassword: boolean; registrationEnabled: boolean }>(
        '/v1/auth/providers',
      );
      expect(providersRes.status).toBe(200);
      expect(providersRes.data.emailPassword).toBe(true);
      expect(providersRes.data.registrationEnabled).toBe(true);

      // Sync endpoints require authentication (fail closed with 401)
      expect((await apiJson('/v1/sync/ops?afterSeq=0&limit=50')).status).toBe(401);
      expect(
        (await apiJson('/v1/sync/ops', { method: 'POST', body: { ops: [] } })).status,
      ).toBe(401);
      expect(
        (await apiJson('/v1/sync/rebalance', { method: 'POST', body: { lectureId: 'lec_1' } })).status,
      ).toBe(401);

      // Device A registers a brand-new account
      const reg = await apiJson<AuthSessionPayload>('/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'alice@example.edu',
          password: 'CorrectHorseBattery99!',
          displayName: 'Alice Nguyen',
        },
      });
      expect(reg.status).toBe(201);
      expect(reg.data.tokenType).toBe('Bearer');
      expect(reg.data.user.email).toBe('alice@example.edu');
      expect(reg.data.user.displayName).toBe('Alice Nguyen');
      expect(reg.data.user.role).toBe('user');
      expect(reg.data.user.accessMode).toBe('hosted');

      // GET /v1/auth/me validates session & returns account profile + quotas
      const me = await apiJson<{ userId: string; email: string; accessMode: string }>(
        '/v1/auth/me',
        { token: reg.data.accessToken },
      );
      expect(me.status).toBe(200);
      expect(me.data.userId).toBe(reg.data.user.id);
      expect(me.data.email).toBe('alice@example.edu');
      expect(me.data.accessMode).toBe('hosted');

      // Refresh rotates refresh token; replaying old refresh token fails closed
      const refreshed = await apiJson<AuthSessionPayload>('/v1/auth/refresh', {
        method: 'POST',
        body: { refreshToken: reg.data.refreshToken },
      });
      expect(refreshed.status).toBe(200);
      expect(refreshed.data.refreshToken).not.toBe(reg.data.refreshToken);
      expect(
        (
          await apiJson('/v1/auth/refresh', {
            method: 'POST',
            body: { refreshToken: reg.data.refreshToken },
          })
        ).status,
      ).toBe(401);

      // Logout revokes active refresh session
      const loggedOut = await apiJson<{ loggedOut: boolean }>('/v1/auth/logout', {
        method: 'POST',
        body: { refreshToken: refreshed.data.refreshToken },
      });
      expect(loggedOut.status).toBe(200);
      expect(loggedOut.data.loggedOut).toBe(true);

      // Device B signs in with the same credentials
      const login = await apiJson<AuthSessionPayload>('/v1/auth/login', {
        method: 'POST',
        body: { email: 'alice@example.edu', password: 'CorrectHorseBattery99!' },
      });
      expect(login.status).toBe(200);
      expect(login.data.user.id).toBe(reg.data.user.id);
    } finally {
      db.close();
    }
  });

  test('Device A pushes all 13 SyncOpKinds -> Device B paginates & reconstructs 100% workspace -> User B sees 0 ops', async () => {
    const { db, apiJson } = await createTestHarness();
    try {
      const regA = await apiJson<AuthSessionPayload>('/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'device-a@example.edu',
          password: 'DeviceAPassword99!',
          displayName: 'Learner A',
        },
      });
      expect(regA.status).toBe(201);
      const tokenA = regA.data.accessToken;
      const userIdA = regA.data.user.id;

      const courseKeepId = 'course_1796200001000_412';
      const courseDelId = 'course_1796200002000_789';
      const lecKeepId = 'lec_1796200001000_123';
      const lecDelDirectId = 'lec_1796200001000_999';
      const lecInDelCourseId = 'lec_1796200002000_555';
      const blkHeadingId = 'blk_1796200003000_h1';
      const blkUserId = 'user_1796200003000_a1b2';
      const blkLockTestId = 'blk_1796200003000_lock';
      const blkRetractId = 'blk_1796200003000_ret';
      const blkReplaceOldId = 'blk_1796200003000_old';
      const blkReplaceNewId = 'blk_1796200003000_new';
      const blkDeleteId = 'blk_1796200003000_del';
      const blkDeepId = 'bm_1796200003000_deep';

      // Batch 1: Courses, Lectures (including partial updates, resume endedAt: null, extra web-canvas metadata),
      // Blocks (h1, user_locked, code, math, callout, audio_bookmark with deep key), and Preferences.
      const batch1: SyncOpInput[] = [
        {
          clientOpId: 'course_upsert:1:1',
          lectureId: '',
          entityId: courseKeepId,
          opKind: 'upsert_course',
          actor: 'user',
          payload: {
            title: 'Data Structures',
            colorHex: '#0F766E',
            glossaryHint: 'AVL tree, Red-Black tree, Big-O',
          },
        },
        {
          // Partial course update: only title changes; colorHex & glossaryHint MUST be preserved in D1
          clientOpId: 'course_upsert:1:2',
          lectureId: '',
          entityId: courseKeepId,
          opKind: 'upsert_course',
          actor: 'user',
          payload: { title: 'Data Structures & Algorithms' },
        },
        {
          clientOpId: 'course_upsert:1:3',
          lectureId: '',
          entityId: courseDelId,
          opKind: 'upsert_course',
          actor: 'user',
          payload: { title: 'Temporary Course', colorHex: '#B45309', glossaryHint: 'temp' },
        },
        {
          clientOpId: 'lecture_upsert:1:4',
          lectureId: lecKeepId,
          entityId: lecKeepId,
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: {
            courseId: courseKeepId,
            title: 'Balanced Search Trees',
            startedAt: BASE_NOW - 120_000,
            endedAt: BASE_NOW - 60_000,
            durationMs: 60_000,
            audioPath: 'pc_audio_1796200001000',
            status: 'COMPLETED',
          },
        },
        {
          // Resume recording -> clears endedAt back to null while preserving durationMs
          clientOpId: 'lecture_upsert:1:5',
          lectureId: lecKeepId,
          entityId: lecKeepId,
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: {
            courseId: courseKeepId,
            title: 'Balanced Search Trees',
            endedAt: null,
            status: 'RECORDING',
          },
        },
        {
          // Final stop + extra web-canvas metadata (starred, privateNoteBlockIds, publicNoteBlockIds)
          // omitting courseId to prove server preserves existing courseId rather than resetting to course-default
          clientOpId: 'lecture_upsert:1:6',
          lectureId: lecKeepId,
          entityId: lecKeepId,
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: {
            title: 'Balanced Search Trees (Final)',
            endedAt: BASE_NOW,
            durationMs: 120_000,
            status: 'COMPLETED',
            starred: true,
            privateNoteBlockIds: [blkUserId],
            publicNoteBlockIds: [blkHeadingId, blkReplaceNewId],
          },
        },
        {
          clientOpId: 'lecture_upsert:1:7',
          lectureId: lecDelDirectId,
          entityId: lecDelDirectId,
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: { courseId: courseKeepId, title: 'Lecture To Delete', status: 'COMPLETED' },
        },
        {
          clientOpId: 'lecture_upsert:1:8',
          lectureId: lecInDelCourseId,
          entityId: lecInDelCourseId,
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: { courseId: courseDelId, title: 'Child Of Deleted Course', status: 'COMPLETED' },
        },
        {
          clientOpId: 'block_ins:1:9',
          lectureId: lecKeepId,
          entityId: blkHeadingId,
          opKind: 'insert_block',
          actor: 'ai_synthesis',
          baseRevision: 0,
          payload: {
            sortKey: '0001V',
            type: 'h1',
            contentMd: 'AVL Trees & Rotations',
            audioStartMs: 0,
            audioEndMs: 12_000,
            status: 'stable',
          },
        },
        {
          clientOpId: 'block_ins:1:10',
          lectureId: lecKeepId,
          entityId: blkUserId,
          opKind: 'insert_block',
          actor: 'user',
          baseRevision: 0,
          payload: {
            sortKey: '0002V',
            type: 'code',
            contentMd: 'int height(Node* n) { return n ? n->h : 0; }',
            codeLang: 'cpp',
            audioStartMs: 12_000,
            audioEndMs: 25_000,
            status: 'user_locked',
          },
        },
        {
          clientOpId: 'block_ins:1:11',
          lectureId: lecKeepId,
          entityId: blkLockTestId,
          opKind: 'insert_block',
          actor: 'ai_synthesis',
          baseRevision: 0,
          payload: {
            sortKey: '0003V',
            type: 'callout',
            calloutKind: 'definition',
            contentMd: 'Initial AI balance definition',
            audioStartMs: 25_000,
            audioEndMs: 40_000,
            status: 'draft',
          },
        },
        {
          clientOpId: 'block_ins:1:12',
          lectureId: lecKeepId,
          entityId: blkRetractId,
          opKind: 'insert_block',
          actor: 'ai_synthesis',
          baseRevision: 0,
          payload: { sortKey: '0004V', type: 'paragraph', contentMd: 'Obsolete draft', status: 'draft' },
        },
        {
          clientOpId: 'block_ins:1:13',
          lectureId: lecKeepId,
          entityId: blkReplaceOldId,
          opKind: 'insert_block',
          actor: 'ai_synthesis',
          baseRevision: 0,
          payload: { sortKey: '0005V', type: 'math', contentMd: 'O(n)', audioStartMs: 40_000, audioEndMs: 50_000, status: 'draft' },
        },
        {
          clientOpId: 'block_ins:1:14',
          lectureId: lecKeepId,
          entityId: blkDeleteId,
          opKind: 'insert_block',
          actor: 'user',
          baseRevision: 0,
          payload: { sortKey: '0006V', type: 'paragraph', contentMd: 'Scratch note to delete', status: 'user_locked' },
        },
        {
          // Deep sortKey (> 48 chars) to trigger server-only rebalance
          clientOpId: 'block_ins:1:15',
          lectureId: lecKeepId,
          entityId: blkDeepId,
          opKind: 'insert_block',
          actor: 'user',
          baseRevision: 0,
          payload: {
            sortKey: `${'0'.repeat(50)}V`,
            type: 'audio_bookmark',
            contentMd: 'Important board sketch',
            audioStartMs: 50_000,
            audioEndMs: 65_000,
            status: 'user_locked',
          },
        },
        {
          clientOpId: 'prefs_update:1:16',
          lectureId: '',
          entityId: 'studio_preferences',
          opKind: 'update_preferences',
          actor: 'user',
          payload: {
            summaryStyle: 'study',
            customSummaryPrompt: 'Emphasize theorems and Big-O bounds',
            finalReviewDepth: 'thorough',
            capturePace: 'fast',
            micSensitivity: 72,
            noiseSuppression: false,
            autoRecordMeetings: true,
            saveLocalAudioBackup: false,
          },
        },
      ];

      const push1 = await apiJson<{ results: SyncOpResult[]; shouldRebalanceLectureIds: string[] }>(
        '/v1/sync/ops',
        { method: 'POST', token: tokenA, body: { ops: batch1 } },
      );
      expect(push1.status).toBe(200);
      expect(push1.data.results.every((r) => r.outcome === 'APPLIED')).toBe(true);
      expect(push1.data.shouldRebalanceLectureIds).toEqual([lecKeepId]);

      // Batch 2: user_edit_block -> AI conflict -> unlock_block -> AI update_block ->
      // retract_block -> replace_block -> delete_block -> delete_lecture -> delete_course
      const batch2: SyncOpInput[] = [
        {
          clientOpId: 'block_edit:2:1',
          lectureId: lecKeepId,
          entityId: blkLockTestId,
          opKind: 'user_edit_block',
          actor: 'user',
          baseRevision: 1,
          payload: { contentMd: 'Balance factor is in {-1, 0, 1}.' },
        },
        {
          // AI attempt against user_locked block MUST fail with CONFLICT (USER_LOCKED)
          clientOpId: 'block_upd_blocked:2:2',
          lectureId: lecKeepId,
          entityId: blkLockTestId,
          opKind: 'update_block',
          actor: 'ai_synthesis',
          baseRevision: 2,
          payload: { contentMd: 'Clobbered by AI' },
        },
        {
          clientOpId: 'block_unlock:2:3',
          lectureId: lecKeepId,
          entityId: blkLockTestId,
          opKind: 'unlock_block',
          actor: 'user',
          baseRevision: 2,
          payload: {},
        },
        {
          clientOpId: 'block_upd_ok:2:4',
          lectureId: lecKeepId,
          entityId: blkLockTestId,
          opKind: 'update_block',
          actor: 'ai_synthesis',
          baseRevision: 3,
          payload: { contentMd: 'Balance factor stays in {-1, 0, 1} after every rotation.', status: 'stable' },
        },
        {
          clientOpId: 'block_ret:2:5',
          lectureId: lecKeepId,
          entityId: blkRetractId,
          opKind: 'retract_block',
          actor: 'ai_synthesis',
          baseRevision: 1,
          payload: { supersededBy: blkHeadingId },
        },
        {
          clientOpId: 'block_rep:2:6',
          lectureId: lecKeepId,
          entityId: blkReplaceOldId,
          opKind: 'replace_block',
          actor: 'ai_synthesis',
          baseRevision: 1,
          payload: {
            replacement: {
              id: blkReplaceNewId,
              sortKey: '0005V',
              type: 'math',
              contentMd: 'T(n) = O(\\log n)',
              audioStartMs: 40_000,
              audioEndMs: 55_000,
              status: 'stable',
            },
          },
        },
        {
          clientOpId: 'block_del:2:7',
          lectureId: lecKeepId,
          entityId: blkDeleteId,
          opKind: 'delete_block',
          actor: 'user',
          baseRevision: 1,
          payload: {},
        },
        {
          clientOpId: 'lecture_del:2:8',
          lectureId: lecDelDirectId,
          entityId: lecDelDirectId,
          opKind: 'delete_lecture',
          actor: 'user',
          payload: {},
        },
        {
          clientOpId: 'course_del:2:9',
          lectureId: '',
          entityId: courseDelId,
          opKind: 'delete_course',
          actor: 'user',
          payload: {},
        },
      ];

      const push2 = await apiJson<{ results: SyncOpResult[] }>('/v1/sync/ops', {
        method: 'POST',
        token: tokenA,
        body: { ops: batch2 },
      });
      expect(push2.status).toBe(200);
      expect(push2.data.results.map((r) => [r.clientOpId, r.outcome, r.conflictReason])).toEqual([
        ['block_edit:2:1', 'APPLIED', null],
        ['block_upd_blocked:2:2', 'CONFLICT', 'USER_LOCKED'],
        ['block_unlock:2:3', 'APPLIED', null],
        ['block_upd_ok:2:4', 'APPLIED', null],
        ['block_ret:2:5', 'APPLIED', null],
        ['block_rep:2:6', 'APPLIED', null],
        ['block_del:2:7', 'APPLIED', null],
        ['lecture_del:2:8', 'APPLIED', null],
        ['course_del:2:9', 'APPLIED', null],
      ]);

      // Verify delete_course cascaded soft-delete to child lecture in D1 (rejects stray block writes)
      const strayWrite = await apiJson<{ results: SyncOpResult[] }>('/v1/sync/ops', {
        method: 'POST',
        token: tokenA,
        body: {
          ops: [
            {
              clientOpId: 'stray_after_course_del:1',
              lectureId: lecInDelCourseId,
              entityId: 'blk_stray',
              opKind: 'insert_block',
              actor: 'ai_synthesis',
              payload: { sortKey: 'V', contentMd: 'Should fail' },
            },
          ],
        },
      });
      expect(strayWrite.status).toBe(200);
      expect(strayWrite.data.results[0]?.outcome).toBe('NOT_FOUND');
      expect(strayWrite.data.results[0]?.conflictReason).toBe('LECTURE_NOT_FOUND');

      // Rebalance lecKeepId (13th SyncOpKind: rebalance_lecture_keys)
      const rebalanced = await apiJson<RebalanceResult>('/v1/sync/rebalance', {
        method: 'POST',
        token: tokenA,
        body: { lectureId: lecKeepId },
      });
      expect(rebalanced.status).toBe(200);
      expect(rebalanced.data.rebalanceEpoch).toBe(1);
      expect(rebalanced.data.keyMap[blkDeepId]).toBe('0001V');

      // Replay idempotency: resending already-applied ops returns DUPLICATE with original serverSeq
      const dupPush = await apiJson<{ results: SyncOpResult[] }>('/v1/sync/ops', {
        method: 'POST',
        token: tokenA,
        body: { ops: [batch1[0]!, batch1[8]!] },
      });
      expect(dupPush.status).toBe(200);
      expect(dupPush.data.results[0]?.outcome).toBe('DUPLICATE');
      expect(dupPush.data.results[0]?.serverSeq).toBe(push1.data.results[0]?.serverSeq);
      expect(dupPush.data.results[1]?.outcome).toBe('DUPLICATE');
      expect(dupPush.data.results[1]?.serverSeq).toBe(push1.data.results[8]?.serverSeq);

      // Device B logs in as User A with ZERO local state and paginates GET /v1/sync/ops
      const loginB = await apiJson<AuthSessionPayload>('/v1/auth/login', {
        method: 'POST',
        body: { email: 'device-a@example.edu', password: 'DeviceAPassword99!' },
      });
      expect(loginB.status).toBe(200);
      const tokenDeviceB = loginB.data.accessToken;

      const pulledOps: SyncOpRecord[] = [];
      let cursor = 0;
      let pages = 0;
      let hasMore = true;
      while (hasMore) {
        pages += 1;
        const page = await apiJson<PullOpsResult>(
          `/v1/sync/ops?afterSeq=${cursor}&limit=4`,
          { token: tokenDeviceB },
        );
        expect(page.status).toBe(200);
        expect(page.data.nextAfterSeq).toBe(page.data.latestSeq);
        expect(page.data.ops.length).toBeLessThanOrEqual(4);
        for (const op of page.data.ops) {
          expect(op.serverSeq).toBeGreaterThan(cursor);
          cursor = op.serverSeq;
          pulledOps.push(op);
        }
        expect(page.data.latestSeq).toBe(cursor);
        hasMore = page.data.hasMore;
      }

      // 16 applied in batch1 + 8 applied in batch2 + 1 server rebalance = 25 ops across 7 pages (limit=4)
      expect(pages).toBe(7);
      expect(pulledOps).toHaveLength(25);
      expect(pulledOps.some((op) => op.clientOpId === 'block_upd_blocked:2:2')).toBe(false);

      // Reconstruct fresh Device B workspace strictly from pulled Op-Log
      const reconstructed = replayOpsIntoFreshWorkspace(pulledOps);

      // Courses: only courseKeepId survives, with preserved colorHex & glossaryHint after partial rename
      expect([...reconstructed.courses.keys()]).toEqual([courseKeepId]);
      expect(reconstructed.courses.get(courseKeepId)).toEqual({
        id: courseKeepId,
        title: 'Data Structures & Algorithms',
        colorHex: '#0F766E',
        glossaryHint: 'AVL tree, Red-Black tree, Big-O',
      });

      // Lectures: only lecKeepId survives, preserving courseId + extra web-canvas fields (starred, private/public IDs)
      expect([...reconstructed.lectures.keys()]).toEqual([lecKeepId]);
      const replayedLec = reconstructed.lectures.get(lecKeepId)!;
      expect(replayedLec.courseId).toBe(courseKeepId);
      expect(replayedLec.title).toBe('Balanced Search Trees (Final)');
      expect(replayedLec.durationMs).toBe(120_000);
      expect(replayedLec.status).toBe('COMPLETED');
      expect(replayedLec.starred).toBe(true);
      expect(replayedLec.privateNoteBlockIds).toEqual([blkUserId]);
      expect(replayedLec.publicNoteBlockIds).toEqual([blkHeadingId, blkReplaceNewId]);

      // Blocks: exact active set sorted by rebalanced base-62 sortKey
      const activeBlocks = [...(reconstructed.blocksByLecture.get(lecKeepId)?.values() ?? [])].sort(
        (a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0),
      );
      expect(activeBlocks.map((b) => [b.id, b.type, b.status])).toEqual([
        [blkDeepId, 'audio_bookmark', 'user_locked'],
        [blkHeadingId, 'h1', 'stable'],
        [blkUserId, 'code', 'user_locked'],
        [blkLockTestId, 'callout', 'stable'],
        [blkReplaceNewId, 'math', 'stable'],
      ]);
      expect(activeBlocks.find((b) => b.id === blkUserId)?.codeLang).toBe('cpp');
      expect(activeBlocks.find((b) => b.id === blkLockTestId)?.contentMd).toBe(
        'Balance factor stays in {-1, 0, 1} after every rotation.',
      );
      expect(activeBlocks.find((b) => b.id === blkReplaceNewId)?.contentMd).toBe('T(n) = O(\\log n)');

      // Preferences: all 8 fields reconstructed identically
      expect(reconstructed.preferences).toEqual({
        summaryStyle: 'study',
        customSummaryPrompt: 'Emphasize theorems and Big-O bounds',
        finalReviewDepth: 'thorough',
        capturePace: 'fast',
        micSensitivity: 72,
        noiseSuppression: false,
        autoRecordMeetings: true,
        saveLocalAudioBackup: false,
      });

      // Verify authoritative D1 relational rows match reconstructed workspace 1:1
      const activeCoursesDb = await db
        .prepare(`SELECT id, title, color_hex, glossary_hint FROM courses WHERE user_id = ? AND deleted_at IS NULL`)
        .bind(userIdA)
        .all<Record<string, unknown>>();
      expect(activeCoursesDb.results).toEqual([
        {
          id: courseKeepId,
          title: 'Data Structures & Algorithms',
          color_hex: '#0F766E',
          glossary_hint: 'AVL tree, Red-Black tree, Big-O',
        },
      ]);

      const activeLecturesDb = await db
        .prepare(`SELECT id, course_id, title, duration_ms, status, ended_at FROM lectures WHERE user_id = ? AND deleted_at IS NULL`)
        .bind(userIdA)
        .all<Record<string, unknown>>();
      expect(activeLecturesDb.results).toHaveLength(1);
      expect(activeLecturesDb.results[0]?.['id']).toBe(lecKeepId);
      expect(activeLecturesDb.results[0]?.['course_id']).toBe(courseKeepId);
      expect(activeLecturesDb.results[0]?.['duration_ms']).toBe(120_000);

      const prefsDb = await db
        .prepare(`SELECT summary_style, final_review_depth, capture_pace, mic_sensitivity, noise_suppression, auto_record_meetings, save_local_audio_backup FROM studio_preferences WHERE user_id = ?`)
        .bind(userIdA)
        .first<Record<string, unknown>>();
      expect(prefsDb).toEqual({
        summary_style: 'study',
        final_review_depth: 'thorough',
        capture_pace: 'fast',
        mic_sensitivity: 72,
        noise_suppression: 0,
        auto_record_meetings: 1,
        save_local_audio_backup: 0,
      });

      // Strict multi-tenant isolation: User B registers and sees ZERO ops from User A
      const regB = await apiJson<AuthSessionPayload>('/v1/auth/register', {
        method: 'POST',
        body: { email: 'user-b@example.edu', password: 'UserBPassword99!', displayName: 'Learner B' },
      });
      expect(regB.status).toBe(201);
      const tokenB = regB.data.accessToken;

      const pullB = await apiJson<PullOpsResult>('/v1/sync/ops?afterSeq=0&limit=500', {
        token: tokenB,
      });
      expect(pullB.status).toBe(200);
      expect(pullB.data).toEqual({ ops: [], latestSeq: 0, nextAfterSeq: 0, hasMore: false });

      const crossPush = await apiJson<{ results: SyncOpResult[] }>('/v1/sync/ops', {
        method: 'POST',
        token: tokenB,
        body: {
          ops: [
            {
              clientOpId: 'cross_tenant_attack:1',
              lectureId: lecKeepId,
              entityId: blkHeadingId,
              opKind: 'delete_block',
              actor: 'user',
              payload: {},
            },
          ],
        },
      });
      expect(crossPush.status).toBe(200);
      expect(crossPush.data.results[0]?.outcome).toBe('NOT_FOUND');
      expect(crossPush.data.results[0]?.conflictReason).toBe('LECTURE_NOT_FOUND');

      const crossRebalance = await apiJson('/v1/sync/rebalance', {
        method: 'POST',
        token: tokenB,
        body: { lectureId: lecKeepId },
      });
      expect(crossRebalance.status).toBe(404);
    } finally {
      db.close();
    }
  });

  test('hardening edge cases: re-upserting soft-deleted lecture with skewed endedAt, pull limit clamping, and lectureId/entityId mismatch rejection', async () => {
    const { db, apiJson } = await createTestHarness();
    try {
      const reg = await apiJson<AuthSessionPayload>('/v1/auth/register', {
        method: 'POST',
        body: { email: 'edge@example.edu', password: 'EdgeCasePassword99!' },
      });
      const token = reg.data.accessToken;

      // Create lecture with startedAt = 2000, soft-delete it, then re-upsert with older endedAt = 1500 (clock skew)
      const ops: SyncOpInput[] = [
        {
          clientOpId: 'edge_lec_create',
          lectureId: 'lec_edge_1',
          entityId: 'lec_edge_1',
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: { courseId: 'course_edge', title: 'Initial', startedAt: 2000, status: 'RECORDING' },
        },
        {
          clientOpId: 'edge_lec_del',
          lectureId: 'lec_edge_1',
          entityId: 'lec_edge_1',
          opKind: 'delete_lecture',
          actor: 'user',
          payload: {},
        },
        {
          clientOpId: 'edge_lec_revive_skew',
          lectureId: 'lec_edge_1',
          entityId: 'lec_edge_1',
          opKind: 'upsert_lecture',
          actor: 'user',
          payload: {
            courseId: 'course_edge',
            title: 'Revived',
            startedAt: 1000,
            endedAt: 1500,
            status: 'COMPLETED',
          },
        },
      ];
      const pushRes = await apiJson<{ results: SyncOpResult[] }>('/v1/sync/ops', {
        method: 'POST',
        token,
        body: { ops },
      });
      expect(pushRes.status).toBe(200);
      expect(pushRes.data.results.every((r) => r.outcome === 'APPLIED')).toBe(true);

      // Pull limit > 500 clamps cleanly; invalid query params fail closed with 400
      const clampedPull = await apiJson<PullOpsResult>('/v1/sync/ops?afterSeq=0&limit=9999', { token });
      expect(clampedPull.status).toBe(200);
      expect(clampedPull.data.ops).toHaveLength(3);
      expect((await apiJson('/v1/sync/ops?afterSeq=-1&limit=10', { token })).status).toBe(400);
      expect((await apiJson('/v1/sync/ops?afterSeq=0&limit=0', { token })).status).toBe(400);

      // Mismatched lectureId vs entityId on upsert_lecture fails closed with 400
      const mismatchRes = await apiJson('/v1/sync/ops', {
        method: 'POST',
        token,
        body: {
          ops: [
            {
              clientOpId: 'edge_mismatch',
              lectureId: 'lec_other',
              entityId: 'lec_edge_1',
              opKind: 'upsert_lecture',
              actor: 'user',
              payload: { title: 'Spoofed' },
            },
          ],
        },
      });
      expect(mismatchRes.status).toBe(400);
    } finally {
      db.close();
    }
  });
});
