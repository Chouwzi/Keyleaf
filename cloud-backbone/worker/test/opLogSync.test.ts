import { beforeEach, describe, expect, test } from 'bun:test';
import {
  compareKeysAscii,
  isValidKey,
  keyBetween,
  MID_CHAR,
  needsRebalance,
  rebalanceKeys,
  SERVER_REBALANCE_THRESHOLD,
} from '../src/fractionalIndex';
import {
  OpLogSyncEngine,
  type SyncOpInput,
} from '../src/opLogSync';
import { CloudApiError } from '../src/types';
import { InMemorySyncStorageBackend } from './inMemoryStores';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const LECTURE_1 = 'lec-algorithms-01';

describe('Server-authoritative FractionalIndex (base-62 0-9A-Za-z, MID_CHAR = V)', () => {
  test('validates base-62 keys and generates strictly monotonic keys between bounds', () => {
    expect(MID_CHAR).toBe('V');
    expect(isValidKey('V')).toBe(true);
    expect(isValidKey('0001V')).toBe(true);
    expect(isValidKey('')).toBe(false);
    expect(isValidKey('V0')).toBe(false);
    expect(isValidKey('a-b')).toBe(false);
    expect(isValidKey('V'.repeat(129))).toBe(false);

    const k1 = keyBetween(null, null);
    const k2 = keyBetween(k1, null);
    const kMid = keyBetween(k1, k2);
    const kBefore = keyBetween(null, k1);

    expect(k1).toBe('V');
    expect(k2).toBe('W');
    expect(kMid).not.toBeNull();
    expect(kBefore).not.toBeNull();
    expect(compareKeysAscii(kBefore!, k1!)).toBe(-1);
    expect(compareKeysAscii(k1!, kMid!)).toBe(-1);
    expect(compareKeysAscii(kMid!, k2!)).toBe(-1);
  });

  test('server-only rebalanceKeys produces deterministic evenly spaced ASCII-ordered keys', () => {
    const keys = rebalanceKeys(100);
    expect(keys).toHaveLength(100);
    expect(keys[0]).toBe('0001V');
    expect(keys[60]).toBe('000zV');
    expect(keys[61]).toBe('0010V');

    for (let i = 0; i < keys.length; i += 1) {
      expect(isValidKey(keys[i]!)).toBe(true);
      if (i > 0) {
        expect(compareKeysAscii(keys[i - 1]!, keys[i]!)).toBe(-1);
      }
    }

    expect(needsRebalance(['V', '0001V'])).toBe(false);
    expect(needsRebalance(['V'.repeat(SERVER_REBALANCE_THRESHOLD + 1)])).toBe(true);
  });
});

describe('OpLogSyncEngine — Idempotency, user_locked CAS, Cross-Tenant Isolation & Server Rebalance', () => {
  let backend: InMemorySyncStorageBackend;
  let engine: OpLogSyncEngine;
  let now = 1_796_000_000_000;

  beforeEach(() => {
    now = 1_796_000_000_000;
    backend = new InMemorySyncStorageBackend(() => {
      now += 100;
      return now;
    });
    backend.seedLecture({ userId: USER_A, id: LECTURE_1, title: 'Dynamic Programming' });
    engine = new OpLogSyncEngine(backend);
  });

  test('enforces client_op_id (HostLink intentId) idempotency without duplicating ops or advancing revision', async () => {
    const insertOp: SyncOpInput = {
      clientOpId: 'intent-insert-001',
      lectureId: LECTURE_1,
      entityId: 'blk-1',
      opKind: 'insert_block',
      actor: 'ai_synthesis',
      payload: {
        sortKey: 'V',
        type: 'paragraph',
        contentMd: 'Optimal substructure holds for shortest paths.',
        status: 'draft',
      },
    };

    const first = await engine.pushOps(USER_A, [insertOp]);
    expect(first.results[0]?.outcome).toBe('APPLIED');
    expect(first.results[0]?.serverSeq).toBe(1);
    expect(first.results[0]?.revision).toBe(1);

    // Exact replay of the same clientOpId returns DUPLICATE with original serverSeq
    const replay = await engine.pushOps(USER_A, [insertOp]);
    expect(replay.results[0]?.outcome).toBe('DUPLICATE');
    expect(replay.results[0]?.serverSeq).toBe(1);
    expect(replay.results[0]?.revision).toBe(1);

    const pulled = await engine.pullOps(USER_A, 0, 50);
    expect(pulled.ops).toHaveLength(1);
  });

  test('enforces single-source user_locked CAS: AI ops return CONFLICT, user edit & unlock succeed cleanly', async () => {
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-1',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V', type: 'paragraph', contentMd: 'Initial AI note', status: 'draft' },
      },
      {
        clientOpId: 'op-2',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'user_edit_block',
        actor: 'user',
        baseRevision: 1,
        payload: { contentMd: 'User verified definition: O(V + E).' },
      },
    ]);

    // AI attempts update, retract, replace, and delete against user_locked block -> ALL MUST CONFLICT!
    const aiConflictAttempt = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-ai-update',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 2,
        payload: { contentMd: 'Overwritten by AI' },
      },
      {
        clientOpId: 'op-ai-retract',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'retract_block',
        actor: 'ai_synthesis',
        payload: { supersededBy: 'blk-new' },
      },
      {
        clientOpId: 'op-ai-replace',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'replace_block',
        actor: 'ai_synthesis',
        payload: {
          replacement: { id: 'blk-replacement', sortKey: 'V', contentMd: 'AI replacement' },
        },
      },
      {
        clientOpId: 'op-ai-delete',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'delete_block',
        actor: 'ai_synthesis',
        payload: {},
      },
    ]);

    for (const res of aiConflictAttempt.results) {
      expect(res.outcome).toBe('CONFLICT');
      expect(res.conflictReason).toBe('USER_LOCKED');
      expect(res.serverSeq).toBeNull();
      expect(res.revision).toBe(2);
    }

    const blocksAfterConflict = await backend.listBlocks(USER_A, LECTURE_1);
    expect(blocksAfterConflict[0]?.contentMd).toBe('User verified definition: O(V + E).');
    expect(blocksAfterConflict[0]?.status).toBe('user_locked');
    expect(blocksAfterConflict[0]?.revision).toBe(2);

    // User unlocks the block -> transitions to stable -> AI can refine afterward
    const unlockAndUpdate = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-user-unlock',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'unlock_block',
        actor: 'user',
        baseRevision: 2,
        payload: {},
      },
      {
        clientOpId: 'op-ai-after-unlock',
        lectureId: LECTURE_1,
        entityId: 'blk-locked',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        baseRevision: 3,
        payload: { contentMd: 'Refined after unlock: O(V + E).' },
      },
    ]);

    expect(unlockAndUpdate.results[0]?.outcome).toBe('APPLIED');
    expect(unlockAndUpdate.results[0]?.revision).toBe(3);
    expect(unlockAndUpdate.results[1]?.outcome).toBe('APPLIED');
    expect(unlockAndUpdate.results[1]?.revision).toBe(4);
  });

  test('rejects stale baseRevision and invalid base-62 sort keys', async () => {
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-base-1',
        lectureId: LECTURE_1,
        entityId: 'blk-rev',
        opKind: 'insert_block',
        actor: 'user',
        payload: { sortKey: 'V', contentMd: 'v1' },
      },
    ]);

    const res = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-stale-rev',
        lectureId: LECTURE_1,
        entityId: 'blk-rev',
        opKind: 'user_edit_block',
        actor: 'user',
        baseRevision: 99,
        payload: { contentMd: 'stale' },
      },
      {
        clientOpId: 'op-bad-key-zero',
        lectureId: LECTURE_1,
        entityId: 'blk-bad-1',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V0', contentMd: 'trailing zero forbidden' },
      },
      {
        clientOpId: 'op-bad-key-chars',
        lectureId: LECTURE_1,
        entityId: 'blk-bad-2',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'm_0001!', contentMd: 'non-base62' },
      },
    ]);

    expect(res.results[0]?.outcome).toBe('CONFLICT');
    expect(res.results[0]?.conflictReason).toBe('REVISION_MISMATCH');
    expect(res.results[1]?.outcome).toBe('INVALID');
    expect(res.results[1]?.conflictReason).toBe('INVALID_SORT_KEY');
    expect(res.results[2]?.outcome).toBe('INVALID');
    expect(res.results[2]?.conflictReason).toBe('INVALID_SORT_KEY');
  });

  test('isolates tenants across pushOps, pullOps, and rebalanceLecture', async () => {
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-a-1',
        lectureId: LECTURE_1,
        entityId: 'blk-secret',
        opKind: 'insert_block',
        actor: 'user',
        payload: { sortKey: 'V', contentMd: 'Tenant A confidential notes' },
      },
    ]);

    // Tenant B attempts to mutate Tenant A's lecture
    const crossWrite = await engine.pushOps(USER_B, [
      {
        clientOpId: 'op-b-1',
        lectureId: LECTURE_1,
        entityId: 'blk-secret',
        opKind: 'delete_block',
        actor: 'user',
        payload: {},
      },
    ]);
    expect(crossWrite.results[0]?.outcome).toBe('NOT_FOUND');
    expect(crossWrite.results[0]?.conflictReason).toBe('LECTURE_NOT_FOUND');

    // Tenant B pulls ops -> sees zero ops from Tenant A
    const crossPull = await engine.pullOps(USER_B, 0, 100);
    expect(crossPull.ops).toHaveLength(0);

    // Tenant B attempts to rebalance Tenant A's lecture -> rejected with 404
    await expect(engine.rebalanceLecture(USER_B, LECTURE_1)).rejects.toThrow(CloudApiError);
  });

  test('server-only rebalanceLecture reassigns compact base-62 keys, bumps rebalanceEpoch, preserves user_locked, and writes Op-Log', async () => {
    // Build a deep >48-character sortKey chain simulating repeated inserts at one edge
    const deepKey1 = `${'0'.repeat(50)}V`;
    const deepKey2 = `${'0'.repeat(49)}1V`;
    const deepKey3 = 'V';

    const pushed = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-d1',
        lectureId: LECTURE_1,
        entityId: 'blk-first',
        opKind: 'insert_block',
        actor: 'user',
        payload: { sortKey: deepKey1, contentMd: 'First (locked)' },
      },
      {
        clientOpId: 'op-d2',
        lectureId: LECTURE_1,
        entityId: 'blk-second',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: deepKey2, contentMd: 'Second (draft)' },
      },
      {
        clientOpId: 'op-d3',
        lectureId: LECTURE_1,
        entityId: 'blk-third',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: deepKey3, contentMd: 'Third (draft)' },
      },
    ]);

    expect(pushed.shouldRebalanceLectureIds).toEqual([LECTURE_1]);
    expect(await engine.inspectLectureNeedsRebalance(USER_A, LECTURE_1)).toBe(true);

    const rebalanced = await engine.rebalanceLecture(USER_A, LECTURE_1);
    expect(rebalanced.rebalanceEpoch).toBe(1);
    expect(rebalanced.updatedCount).toBe(3);
    expect(rebalanced.keyMap).toEqual({
      'blk-first': '0001V',
      'blk-second': '0002V',
      'blk-third': '0003V',
    });

    expect(await engine.inspectLectureNeedsRebalance(USER_A, LECTURE_1)).toBe(false);

    // Order, content, and user_locked status remain strictly intact
    const blocks = await backend.listBlocks(USER_A, LECTURE_1);
    expect(blocks.map((b) => [b.id, b.sortKey, b.status])).toEqual([
      ['blk-first', '0001V', 'user_locked'],
      ['blk-second', '0002V', 'draft'],
      ['blk-third', '0003V', 'draft'],
    ]);

    // Authoritative Op-Log entry recorded with actor = system_rebalance
    const pulled = await engine.pullOps(USER_A, 0, 50);
    const rebalanceOp = pulled.ops.at(-1);
    expect(rebalanceOp?.opKind).toBe('rebalance_lecture_keys');
    expect(rebalanceOp?.actor).toBe('system_rebalance');
    expect(rebalanceOp?.rebalanceEpoch).toBe(1);
    expect(rebalanceOp?.serverSeq).toBe(rebalanced.serverSeq);
  });

  test('F1 & F2 regressions: rejects reserved rebalance: clientOpId prefix and invalid replacement/string/audio fields', async () => {
    // F1: Client cannot spoof reserved rebalance:<lecture>:<epoch> clientOpId to DoS server rebalance
    await expect(
      engine.pushOps(USER_A, [
        {
          clientOpId: `rebalance:${LECTURE_1}:1`,
          lectureId: LECTURE_1,
          entityId: 'blk-spoof',
          opKind: 'insert_block',
          actor: 'user',
          payload: { sortKey: 'V', contentMd: 'spoofed rebalance id' },
        },
      ]),
    ).rejects.toThrow(CloudApiError);

    // Direct backend invocation also fails closed on reserved prefix
    const directRes = await backend.applyOp(USER_A, {
      clientOpId: `rebalance:${LECTURE_1}:1`,
      lectureId: LECTURE_1,
      entityId: 'blk-spoof',
      opKind: 'insert_block',
      actor: 'user',
      payload: { sortKey: 'V', contentMd: 'direct spoof' },
    });
    expect(directRes.outcome).toBe('INVALID');

    // Server rebalance still succeeds cleanly for epoch 1
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-seed-f2',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V', contentMd: 'Valid seed', audioStartMs: 1000, audioEndMs: 2000 },
      },
    ]);

    // F2: Invalid replacement fields (bad status, bad calloutKind, inverted audio bounds) & empty supersededBy rejected
    const badOps = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-f2-bad-rep-status',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'replace_block',
        actor: 'ai_synthesis',
        payload: {
          replacement: {
            id: 'blk-f2-r1',
            sortKey: 'V',
            status: 'bogus' as 'draft',
            contentMd: 'bad status',
          },
        },
      },
      {
        clientOpId: 'op-f2-bad-rep-audio',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'replace_block',
        actor: 'ai_synthesis',
        payload: {
          replacement: {
            id: 'blk-f2-r2',
            sortKey: 'V',
            audioStartMs: 5000,
            audioEndMs: 1000,
            contentMd: 'inverted audio',
          },
        },
      },
      {
        clientOpId: 'op-f2-bad-rep-callout',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'replace_block',
        actor: 'ai_synthesis',
        payload: {
          replacement: {
            id: 'blk-f2-r3',
            sortKey: 'V',
            calloutKind: 'evil' as 'note',
            contentMd: 'bad callout',
          },
        },
      },
      {
        clientOpId: 'op-f2-empty-superseded',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'retract_block',
        actor: 'ai_synthesis',
        payload: { supersededBy: '' },
      },
      {
        clientOpId: 'op-f2-nonstring-content',
        lectureId: LECTURE_1,
        entityId: 'blk-f2',
        opKind: 'update_block',
        actor: 'ai_synthesis',
        payload: { contentMd: 123 as unknown as string },
      },
    ]);

    for (const r of badOps.results) {
      expect(r.outcome).toBe('INVALID');
      expect(r.conflictReason).toBe('INVALID_PAYLOAD');
    }

    const rebalanced = await engine.rebalanceLecture(USER_A, LECTURE_1);
    expect(rebalanced.rebalanceEpoch).toBe(1);

    // Security-critic F2 regression: max-length 128-char lectureId rebalance fits within 160-char sync_ops.client_op_id cap
    const maxLenLectureId = `lec_${'a'.repeat(124)}`;
    expect(maxLenLectureId).toHaveLength(128);
    backend.seedLecture({ userId: USER_A, id: maxLenLectureId, title: 'Max Length Lecture' });
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-maxlen-1',
        lectureId: maxLenLectureId,
        entityId: 'blk-maxlen-1',
        opKind: 'insert_block',
        actor: 'user',
        payload: { sortKey: 'V', contentMd: 'Block under 128-char lecture ID' },
      },
    ]);
    const maxRebalanced = await engine.rebalanceLecture(USER_A, maxLenLectureId);
    expect(maxRebalanced.rebalanceEpoch).toBe(1);
    const pulled = await engine.pullOps(USER_A, 0, 50);
    const maxRebalanceOp = pulled.ops.find(
      (op) => op.opKind === 'rebalance_lecture_keys' && op.lectureId === maxLenLectureId,
    );
    expect(maxRebalanceOp).toBeDefined();
    expect(maxRebalanceOp!.clientOpId).toBe(`rebalance:${maxLenLectureId}:1`);
    expect(maxRebalanceOp!.clientOpId.length).toBeLessThanOrEqual(160);
  });

  test('user insert_block cleanly revives a previously retracted block on Undo while AI insert_block still conflicts', async () => {
    await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-revive-seed',
        lectureId: LECTURE_1,
        entityId: 'blk-revive-1',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V', contentMd: 'Original note block' },
      },
      {
        clientOpId: 'op-revive-retract',
        lectureId: LECTURE_1,
        entityId: 'blk-revive-1',
        opKind: 'retract_block',
        actor: 'ai_synthesis',
        baseRevision: 1,
        payload: {},
      },
    ]);

    // AI cannot re-insert an already-retracted block id
    const aiConflict = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-revive-ai-conflict',
        lectureId: LECTURE_1,
        entityId: 'blk-revive-1',
        opKind: 'insert_block',
        actor: 'ai_synthesis',
        payload: { sortKey: 'V', contentMd: 'AI revive should fail' },
      },
    ]);
    expect(aiConflict.results[0]?.outcome).toBe('CONFLICT');

    // User Undo revives the retracted block cleanly with bumped revision
    const userRevive = await engine.pushOps(USER_A, [
      {
        clientOpId: 'op-revive-user-undo',
        lectureId: LECTURE_1,
        entityId: 'blk-revive-1',
        opKind: 'insert_block',
        actor: 'user',
        payload: { sortKey: 'V', contentMd: 'Original note block', status: 'stable' },
      },
    ]);
    expect(userRevive.results[0]?.outcome).toBe('APPLIED');
    expect(userRevive.results[0]?.revision).toBe(3);
  });
});
