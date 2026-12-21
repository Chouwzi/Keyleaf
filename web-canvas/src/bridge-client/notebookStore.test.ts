import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FractionalIndex } from '../shared/fractionalIndex';
import {
  DEFAULT_STUDIO_PREFERENCES,
  isVaultProjection,
  type BlockDelta,
  type HostCapabilities,
  type HostToWebFrame,
  type NoteBlock,
  type TelemetryFrame,
} from './hostLink';
import { createDefaultHostLink, createHostRuntime } from './hostRuntime';
import { InMemoryHostLink } from './inMemoryHostLink';
import {
  PC_NOTEBOOK_STORAGE_KEY,
  PC_SECRETS_SESSION_KEY,
  PcStorageNotebookPersistence,
} from './live-browser/pcStorage';
import {
  foldVietnameseText,
  InMemoryNotebookPersistence,
  NotebookStore,
  normalizeStudioPreferences,
  NOTEBOOK_SCHEMA_VERSION,
} from './notebookStore';

const DEFAULT_CAPABILITIES: HostCapabilities = {
  cloudSync: false,
  byokMode: true,
  assistantAvailable: true,
};

function makeStorageMock(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'lectureId'>): NoteBlock {
  return {
    id: overrides.id,
    lectureId: overrides.lectureId,
    sortKey: overrides.sortKey ?? FractionalIndex.initialKey(),
    type: overrides.type ?? 'paragraph',
    contentMd: overrides.contentMd ?? 'Default paragraph',
    codeLang: overrides.codeLang ?? null,
    calloutKind: overrides.calloutKind ?? null,
    audioStartMs: overrides.audioStartMs ?? 0,
    audioEndMs: overrides.audioEndMs ?? 1000,
    status: overrides.status ?? 'stable',
    supersededBy: overrides.supersededBy ?? null,
    revision: overrides.revision ?? 1,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

describe('NotebookStore', () => {
  beforeEach(() => {
    const ls = makeStorageMock();
    const ss = makeStorageMock();
    vi.stubGlobal('localStorage', ls);
    vi.stubGlobal('sessionStorage', ss);
    vi.stubGlobal('window', { localStorage: ls, sessionStorage: ss });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { firstKey: 'V', expectedPosition: 0 },
    { firstKey: '', expectedPosition: 1 },
    { firstKey: '0'.repeat(127) + '1', expectedPosition: 1 },
  ])('keeps local and projected insertion compatible for head key $firstKey', ({ firstKey, expectedPosition }) => {
    const store = new NotebookStore();
    const course = store.saveCourse({ title: 'Course', colorHex: '#2563eb' });
    const lectureId = store.createLecture(course.id).id;
    store.applyBlockDeltas(lectureId, [
      { type: 'insert', block: makeBlock({ id: 'first', lectureId, sortKey: 'V' }) },
      { type: 'insert', afterBlockId: 'first', block: makeBlock({ id: 'last', lectureId, sortKey: 'W' }) },
    ]);
    const beforeInsert = store.getBlocks(lectureId);
    // Model a legacy key as it is read from persisted notes.
    beforeInsert[0]!.sortKey = firstKey;
    const [delta] = store.applyUserCreateBlock({ lectureId, type: 'math', contentMd: 'x^2' }, { prepend: true });
    expect(delta).toMatchObject({ type: 'insert', afterBlockId: null });
    if (delta?.type !== 'insert') throw new Error('Expected an inserted note');
    expect(FractionalIndex.isValidKey(delta.block.sortKey)).toBe(true);
    expect(delta.block.sortKey.length).toBeLessThanOrEqual(FractionalIndex.SOFT_MAX_KEY_LENGTH);
    expect(store.getBlocks(lectureId)[expectedPosition]?.id).toBe(delta.block.id);
    const sortedPosition = beforeInsert.findIndex(({ sortKey }) => sortKey.length > 0 && delta.block.sortKey < sortKey);
    expect(expectedPosition).toBe(sortedPosition);
  });

  it('manages courses, lectures, and base-62 FractionalIndex block ordering', () => {
    let now = 1_700_000_000_000;
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      clock: () => (now += 100),
    });

    const course = store.saveCourse({
      title: 'Giải tích 1',
      colorHex: '#2563EB',
      glossaryHint: 'đạo hàm, tích phân',
    });
    expect(store.getActiveCourseId()).toBe(course.id);

    const lecture = store.createLecture(course.id, 'Tuần 1: Giới hạn');
    expect(store.getActiveLectureId()).toBe(lecture.id);

    const created1 = store.applyUserCreateBlock({
      lectureId: lecture.id,
      type: 'h1',
      contentMd: 'Giới hạn hàm số',
    });
    const firstId = created1[0]?.type === 'insert' ? created1[0].block.id : '';
    const created2 = store.applyUserCreateBlock({
      lectureId: lecture.id,
      afterBlockId: firstId,
      type: 'paragraph',
      contentMd: 'Định nghĩa epsilon-delta',
    });
    const secondId = created2[0]?.type === 'insert' ? created2[0].block.id : '';
    // Insert between first and second
    const between = store.applyUserCreateBlock({
      lectureId: lecture.id,
      afterBlockId: firstId,
      type: 'bullet',
      contentMd: 'Ví dụ mở đầu',
    });
    const betweenId = between[0]?.type === 'insert' ? between[0].block.id : '';

    const blocks = store.getActiveBlocks(lecture.id);
    expect(blocks.map((b) => b.id)).toEqual([firstId, betweenId, secondId]);
    for (const block of blocks) {
      expect(FractionalIndex.isValidKey(block.sortKey)).toBe(true);
    }
    expect(blocks[0]!.sortKey < blocks[1]!.sortKey).toBe(true);
    expect(blocks[1]!.sortKey < blocks[2]!.sortKey).toBe(true);

    const removed = store.deleteCourse(course.id);
    expect(removed).toEqual([lecture.id]);
    expect(store.getCourses()).toHaveLength(0);
    expect(store.getActiveCourseId()).toBeNull();
    expect(store.getActiveLectureId()).toBeNull();
  });

  it('preserves user_locked blocks against AI update, retract, and replace deltas', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'OS', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'Paging');

    const [k1, k2] = FractionalIndex.generateEvenKeys(2);
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: makeBlock({ id: 'b1', lectureId: lecture.id, sortKey: k1, contentMd: 'Original' }),
      },
      {
        type: 'insert',
        afterBlockId: 'b1',
        block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'Second' }),
      },
    ]);

    // User edits b1 -> locks it
    store.applyUserEditBlock({
      lectureId: lecture.id,
      blockId: 'b1',
      contentMd: 'User locked content',
    });
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b1')?.status).toBe('user_locked');

    // AI attempts to update, retract, and replace b1 — all must be rejected
    const aiDeltas: BlockDelta[] = [
      {
        type: 'update',
        block: makeBlock({ id: 'b1', lectureId: lecture.id, sortKey: k1, contentMd: 'AI overwrite' }),
      },
      { type: 'retract', blockId: 'b1' },
      {
        type: 'replace',
        retractedBlockId: 'b1',
        replacement: makeBlock({
          id: 'b1_rep',
          lectureId: lecture.id,
          sortKey: k1,
          contentMd: 'AI replacement',
        }),
      },
      {
        type: 'update',
        block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'AI updated b2' }),
      },
    ];
    const applied = store.applyBlockDeltas(lecture.id, aiDeltas);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.type).toBe('update');

    const blocks = store.getActiveBlocks(lecture.id);
    expect(blocks.find((b) => b.id === 'b1')?.contentMd).toBe('User locked content');
    expect(blocks.find((b) => b.id === 'b1')?.status).toBe('user_locked');
    expect(blocks.find((b) => b.id === 'b2')?.contentMd).toBe('AI updated b2');
  });

  it('performs Vietnamese đ/Đ -> d/D diacritic-folded search and Markdown export', () => {
    expect(foldVietnameseText('Đạo hàm và Điện từ trường')).toBe('dao ham va dien tu truong');

    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Vật lý đại cương', colorHex: '#4338CA' });
    const lecture = store.createLecture(course.id, 'Định luật Faraday');
    const [k1, k2, k3, k4] = FractionalIndex.generateEvenKeys(4);
    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: makeBlock({
          id: 'v1',
          lectureId: lecture.id,
          sortKey: k1,
          type: 'h2',
          contentMd: 'Định luật cảm ứng điện từ',
          audioStartMs: 12_000,
        }),
      },
      {
        type: 'insert',
        afterBlockId: 'v1',
        block: makeBlock({
          id: 'v2',
          lectureId: lecture.id,
          sortKey: k2,
          type: 'paragraph',
          contentMd: 'Suất điện động tỷ lệ với tốc độ biến thiên từ thông.',
          audioStartMs: 24_000,
        }),
      },
      {
        type: 'insert',
        afterBlockId: 'v2',
        block: makeBlock({
          id: 'v3',
          lectureId: lecture.id,
          sortKey: k3,
          type: 'paragraph',
          contentMd: 'Review: $x+y$\n- [ ] Finish practice problems',
        }),
      },
      {
        type: 'insert',
        afterBlockId: 'v3',
        block: makeBlock({
          id: 'v4',
          lectureId: lecture.id,
          sortKey: k4,
          type: 'paragraph',
          contentMd: 'The expression arr[x] reads an array element.',
        }),
      },
    ]);

    const hits = store.search('dien tu');
    expect(hits.length).toBe(1);
    expect(hits[0]?.blockId).toBe('v1');
    expect(hits[0]?.lectureId).toBe(lecture.id);

    const hits2 = store.search('ĐỊNH LUẬT');
    expect(hits2.length).toBe(1);
    expect(hits2[0]?.blockId).toBe('v1');

    const queryBeforeTaskSearch = store.getDocumentProjection();
    const taskHits = store.searchTasks();
    const queryAfterTaskSearch = store.getDocumentProjection();
    expect(taskHits.map((hit) => hit.blockId)).toEqual(['v3']);
    expect(taskHits[0]?.snippet).toBe('Review: $x+y$\n- [ ] Finish practice problems');
    expect(queryAfterTaskSearch.searchQuery).toBe(queryBeforeTaskSearch.searchQuery);
    expect(queryAfterTaskSearch.searchHits).toEqual(queryBeforeTaskSearch.searchHits);

    const markdown = store.exportMarkdown(lecture.id);
    expect(markdown).toContain('## Định luật cảm ứng điện từ');
    expect(markdown).toContain('Suất điện động tỷ lệ với tốc độ biến thiên từ thông.');
  });

  it('enforces redacted VaultProjection, partial-secret merge, corrupted recovery, and 8 StudioPreferences across persistence adapters', () => {
    // 1. InMemory persistence
    const memStore = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultSecrets: { apiKey: 'sk-super-secret-1', cfAccessClientSecret: 'cf-secret-1' },
    });

    const vaultProj = memStore.getVaultProjection(DEFAULT_CAPABILITIES);
    expect(isVaultProjection(vaultProj)).toBe(true);
    expect(vaultProj.hasApiKey).toBe(true);
    expect(vaultProj.hasCfAccess).toBe(true);
    expect(JSON.stringify(vaultProj)).not.toContain('sk-super-secret-1');
    expect(JSON.stringify(vaultProj)).not.toContain('cf-secret-1');

    // Partial update: undefined preserves secrets, null clears apiKey only
    memStore.updateEndpoint({ liveModel: 'gemini-3-flash' }, { apiKey: null });
    expect(memStore.getInternalSettings().apiKey).toBe('');
    expect(memStore.getInternalSettings().cfAccessClientSecret).toBe('cf-secret-1');
    expect(memStore.getVaultProjection(DEFAULT_CAPABILITIES).hasApiKey).toBe(false);
    expect(memStore.getVaultProjection(DEFAULT_CAPABILITIES).hasCfAccess).toBe(true);

    // Corrupted vault recovery via resetVault
    memStore.setVaultStatus('corrupted');
    expect(memStore.getVaultProjection(DEFAULT_CAPABILITIES).vaultStatus).toBe('corrupted');
    expect(memStore.getVaultProjection(DEFAULT_CAPABILITIES).hasCfAccess).toBe(false);
    memStore.resetVault();
    expect(memStore.getVaultProjection(DEFAULT_CAPABILITIES).vaultStatus).toBe('ok');
    expect(memStore.getInternalSettings().cfAccessClientSecret).toBe('');

    // Refinement progress clamping to [0, 1] (including legacy 0..100 normalization)
    memStore.setRefinement({ phase: 'deep_review', lectureId: 'l1', label: 'Polishing', progress: 75 });
    expect(memStore.getRefinement().progress).toBe(0.75);
    memStore.setRefinement({ phase: 'deep_review', lectureId: 'l1', label: 'Polishing', progress: 150 });
    expect(memStore.getRefinement().progress).toBe(1);
    memStore.setRefinement({ phase: 'deep_review', lectureId: 'l1', label: 'Polishing', progress: -0.4 });
    expect(memStore.getRefinement().progress).toBe(0);

    // 2. PcStorage persistence: zero raw secrets in localStorage, secrets in sessionStorage, all 8 prefs persisted
    const pcStore1 = new NotebookStore({
      persistence: new PcStorageNotebookPersistence(),
    });
    pcStore1.updateEndpoint(
      { baseUrl: 'https://ai.example.com/v1', liveModel: 'flash-v2', cfAccessClientId: 'id-1' },
      { apiKey: 'sk-byok-session-only', cfAccessClientSecret: 'cf-byok-session-only' },
    );
    pcStore1.updatePreferences({
      summaryStyle: 'custom',
      customSummaryPrompt: 'Write concise proofs with formulas.',
      finalReviewDepth: 'standard',
      capturePace: 'fast',
      micSensitivity: 82,
      noiseSuppression: false,
      autoRecordMeetings: false,
      saveLocalAudioBackup: false,
    });

    const rawLocal = localStorage.getItem(PC_NOTEBOOK_STORAGE_KEY) ?? '';
    expect(rawLocal).not.toContain('sk-byok-session-only');
    expect(rawLocal).not.toContain('cf-byok-session-only');
    const parsedLocal = JSON.parse(rawLocal) as { schemaVersion?: number };
    expect(parsedLocal.schemaVersion).toBe(NOTEBOOK_SCHEMA_VERSION);

    const rawSession = sessionStorage.getItem(PC_SECRETS_SESSION_KEY) ?? '';
    expect(rawSession).toContain('sk-byok-session-only');

    // Reload from PcStorageNotebookPersistence
    const pcStore2 = new NotebookStore({
      persistence: new PcStorageNotebookPersistence(),
    });
    expect(pcStore2.getPreferences()).toEqual({
      summaryStyle: 'custom',
      customSummaryPrompt: 'Write concise proofs with formulas.',
      finalReviewDepth: 'standard',
      capturePace: 'fast',
      micSensitivity: 82,
      noiseSuppression: false,
      autoRecordMeetings: false,
      saveLocalAudioBackup: false,
    });
    expect(pcStore2.getInternalSettings().apiKey).toBe('sk-byok-session-only');
    expect(pcStore2.getInternalSettings().cfAccessClientSecret).toBe('cf-byok-session-only');
    expect(normalizeStudioPreferences({ micSensitivity: 999 }, DEFAULT_STUDIO_PREFERENCES).micSensitivity).toBe(100);
  });

  it('normalizes same-ID retract+insert, insert-before-retract, and same-ID replace into safe updates without wiping blocks or violating user_locked', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Distributed Systems', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'Consensus');
    const [k1, k2, k3] = FractionalIndex.generateEvenKeys(3);

    store.applyBlockDeltas(lecture.id, [
      { type: 'insert', block: makeBlock({ id: 'b1', lectureId: lecture.id, sortKey: k1, contentMd: 'Block 1' }) },
      { type: 'insert', afterBlockId: 'b1', block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'Block 2' }) },
      { type: 'insert', afterBlockId: 'b2', block: makeBlock({ id: 'b3', lectureId: lecture.id, sortKey: k3, contentMd: 'Block 3', status: 'user_locked' }) },
    ]);

    // 1. Same-batch retract(b2) + insert(b2) collapses to update(b2)
    const appliedRetractInsert = store.applyBlockDeltas(lecture.id, [
      { type: 'retract', blockId: 'b2', reason: 'polish' },
      {
        type: 'insert',
        afterBlockId: 'b1',
        block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'Block 2 polished', revision: 2 }),
      },
    ]);
    expect(appliedRetractInsert).toHaveLength(1);
    expect(appliedRetractInsert[0]?.type).toBe('update');
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2')?.contentMd).toBe('Block 2 polished');

    // 2. Same-batch insert(b2) BEFORE retract(b2) preserves the new b2 as an update instead of wiping it
    const appliedInsertBeforeRetract = store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        afterBlockId: 'b1',
        block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: '', contentMd: 'Block 2 insert-first', revision: 3 }),
      },
      { type: 'retract', blockId: 'b2', reason: 'polish' },
    ]);
    expect(appliedInsertBeforeRetract).toHaveLength(1);
    expect(appliedInsertBeforeRetract[0]?.type).toBe('update');
    const updatedB2 = store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2');
    expect(updatedB2?.contentMd).toBe('Block 2 insert-first');
    expect(updatedB2?.sortKey).toBeTruthy();

    // 3. Same-ID replace(b2 -> b2) converts cleanly to update(b2) and preserves sortKey when omitted
    const appliedSameIdReplace = store.applyBlockDeltas(lecture.id, [
      {
        type: 'replace',
        retractedBlockId: 'b2',
        replacement: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: '', contentMd: 'Block 2 self-replaced', revision: 4 }),
      },
    ]);
    expect(appliedSameIdReplace).toHaveLength(1);
    expect(appliedSameIdReplace[0]?.type).toBe('update');
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2')?.contentMd).toBe('Block 2 self-replaced');
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2')?.sortKey).toBe(updatedB2?.sortKey);

    // 4. Standalone duplicate insert without retract stays ignored, and user_locked resists insert+retract
    const dupOnly = store.applyBlockDeltas(lecture.id, [
      { type: 'insert', block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'Dup ignored' }) },
      { type: 'insert', block: makeBlock({ id: 'b3', lectureId: lecture.id, sortKey: k3, contentMd: 'AI overwrite locked' }) },
      { type: 'retract', blockId: 'b3' },
    ]);
    expect(dupOnly).toHaveLength(0);
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2')?.contentMd).toBe('Block 2 self-replaced');
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b3')?.contentMd).toBe('Block 3');

    // 5. Brand-new block inserted then retracted in the same batch still ends up retracted
    store.applyBlockDeltas(lecture.id, [
      { type: 'insert', block: makeBlock({ id: 'b_ephemeral', lectureId: lecture.id, sortKey: '', contentMd: 'Temp' }) },
      { type: 'retract', blockId: 'b_ephemeral' },
    ]);
    expect(store.getActiveBlocks(lecture.id).some((b) => b.id === 'b_ephemeral')).toBe(false);

    // 6. Replace whose replacement.id already exists at another slot never duplicates IDs
    const dupReplace = store.applyBlockDeltas(lecture.id, [
      {
        type: 'replace',
        retractedBlockId: 'b2',
        replacement: makeBlock({ id: 'b1', lectureId: lecture.id, sortKey: k2, contentMd: 'Collision' }),
      },
    ]);
    expect(dupReplace).toHaveLength(0);
    expect(store.getActiveBlocks(lecture.id).filter((b) => b.id === 'b1')).toHaveLength(1);

    // 7. Idempotent replay of remote replace_block never duplicates the replacement block ID
    const remoteReplaceOp = {
      serverSeq: 42,
      userId: 'u_test',
      clientOpId: 'op_rep_b2_b4',
      lectureId: lecture.id,
      entityType: 'note_block' as const,
      entityId: 'b2',
      opKind: 'replace_block' as const,
      actor: 'ai_synthesis' as const,
      baseRevision: 4,
      resultingRevision: 5,
      rebalanceEpoch: null,
      payload: {
        replacement: {
          id: 'b4_replaced',
          sortKey: k2,
          type: 'paragraph' as const,
          contentMd: 'Replaced remotely',
          status: 'stable' as const,
        },
      },
      createdAt: 5000,
    };
    store.applyRemoteSyncOps([remoteReplaceOp]);
    store.applyRemoteSyncOps([remoteReplaceOp]);
    expect(store.getActiveBlocks(lecture.id).filter((b) => b.id === 'b4_replaced')).toHaveLength(1);
  });

  it('handles replace+retract+insert in-place, ephemeral duplicate inserts, and duplicate retracts cleanly', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Compilers', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'IR');
    const [k1, k2] = FractionalIndex.generateEvenKeys(2);
    store.applyBlockDeltas(lecture.id, [
      { type: 'insert', block: makeBlock({ id: 'b1', lectureId: lecture.id, sortKey: k1, contentMd: 'B1' }) },
      { type: 'insert', afterBlockId: 'b1', block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'B2' }) },
    ]);

    // 1. replace(b1 -> b_rep v1) + retract(b_rep) + insert(b_rep v2) updates replace in-place without duplicate insert
    const appliedReplaceChain = store.applyBlockDeltas(lecture.id, [
      {
        type: 'replace',
        retractedBlockId: 'b1',
        replacement: makeBlock({ id: 'b_rep', lectureId: lecture.id, sortKey: k1, contentMd: 'Rep v1' }),
      },
      { type: 'retract', blockId: 'b_rep' },
      {
        type: 'insert',
        block: makeBlock({ id: 'b_rep', lectureId: lecture.id, sortKey: k1, contentMd: 'Rep v2', revision: 2 }),
      },
    ]);
    expect(appliedReplaceChain).toHaveLength(1);
    expect(appliedReplaceChain[0]?.type).toBe('replace');
    if (appliedReplaceChain[0]?.type === 'replace') {
      expect(appliedReplaceChain[0].replacement.contentMd).toBe('Rep v2');
    }
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b_rep')?.contentMd).toBe('Rep v2');

    // 2. Ephemeral [insert(b_new v1), insert(b_new v2), retract(b_new)] retracts cleanly without resurrecting
    store.applyBlockDeltas(lecture.id, [
      { type: 'insert', block: makeBlock({ id: 'b_new', lectureId: lecture.id, sortKey: '', contentMd: 'v1' }) },
      { type: 'insert', block: makeBlock({ id: 'b_new', lectureId: lecture.id, sortKey: '', contentMd: 'v2' }) },
      { type: 'retract', blockId: 'b_new' },
    ]);
    expect(store.getActiveBlocks(lecture.id).some((b) => b.id === 'b_new')).toBe(false);

    // 3. Duplicate retracts after same-ID insert [insert(b2 v2), retract(b2), retract(b2)] preserve b2 v2
    const appliedDupRetract = store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: makeBlock({ id: 'b2', lectureId: lecture.id, sortKey: k2, contentMd: 'B2 updated', revision: 2 }),
      },
      { type: 'retract', blockId: 'b2' },
      { type: 'retract', blockId: 'b2' },
    ]);
    expect(appliedDupRetract).toHaveLength(1);
    expect(appliedDupRetract[0]?.type).toBe('update');
    expect(store.getActiveBlocks(lecture.id).find((b) => b.id === 'b2')?.contentMd).toBe('B2 updated');
  });

  it('protects screen_capture blocks from remote ai_synthesis ops and prevents ai_synthesis from stamping user_locked', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Physics', colorHex: '#0F766E' });
    const lecture = store.createLecture(course.id, 'Slides');
    const [k1, k2] = FractionalIndex.generateEvenKeys(2);
    type RemoteOp = Parameters<NotebookStore['applyRemoteSyncOps']>[0][number];
    const mkOp = (
      serverSeq: number,
      entityId: string,
      opKind: RemoteOp['opKind'],
      actor: RemoteOp['actor'],
      payload: RemoteOp['payload'],
    ): RemoteOp => ({
      serverSeq,
      userId: 'u_sec',
      clientOpId: `op_${serverSeq}`,
      lectureId: lecture.id,
      entityType: 'note_block',
      entityId,
      opKind,
      actor,
      baseRevision: 1,
      resultingRevision: serverSeq,
      rebalanceEpoch: null,
      payload,
      createdAt: 1000 + serverSeq,
    });

    store.applyBlockDeltas(lecture.id, [
      {
        type: 'insert',
        block: makeBlock({
          id: 'cap_1',
          lectureId: lecture.id,
          sortKey: k1,
          type: 'code',
          codeLang: 'screen_capture',
          contentMd: '{"entityId":"cap_1"}',
          status: 'stable',
        }),
      },
      {
        type: 'insert',
        afterBlockId: 'cap_1',
        block: makeBlock({ id: 'p_1', lectureId: lecture.id, sortKey: k2, contentMd: 'Draft', status: 'draft' }),
      },
    ]);

    // AI remote ops must NOT overwrite, retract, delete, or replace screen_capture blocks
    store.applyRemoteSyncOps([
      mkOp(1, 'cap_1', 'insert_block', 'ai_synthesis', { type: 'paragraph', contentMd: 'Wiped by insert' }),
      mkOp(2, 'cap_1', 'update_block', 'ai_synthesis', { contentMd: 'Wiped by update' }),
      mkOp(3, 'cap_1', 'retract_block', 'ai_synthesis', {}),
      mkOp(4, 'cap_1', 'delete_block', 'ai_synthesis', {}),
      mkOp(5, 'cap_1', 'replace_block', 'ai_synthesis', {
        replacement: { id: 'cap_rep', sortKey: k1, contentMd: 'Replaced capture' },
      }),
      mkOp(6, 'p_1', 'replace_block', 'ai_synthesis', {
        replacement: { id: 'cap_1', sortKey: k1, contentMd: 'Overwrite capture via replacement' },
      }),
    ]);
    const capAfterAi = store.getActiveBlocks(lecture.id).find((b) => b.id === 'cap_1');
    expect(capAfterAi?.codeLang).toBe('screen_capture');
    expect(capAfterAi?.contentMd).toBe('{"entityId":"cap_1"}');

    // AI remote ops MUST NOT stamp status='user_locked' (coerced to 'stable'), and ai_synthesis user_edit_block is ignored
    store.applyRemoteSyncOps([
      mkOp(7, 'ai_ins', 'insert_block', 'ai_synthesis', {
        sortKey: 'X',
        contentMd: 'AI insert trying lock',
        status: 'user_locked',
      }),
      mkOp(8, 'p_1', 'update_block', 'ai_synthesis', {
        contentMd: 'AI update trying lock',
        status: 'user_locked',
      }),
      mkOp(9, 'p_1', 'user_edit_block', 'ai_synthesis', {
        contentMd: 'Spoofed user_edit_block',
        status: 'user_locked',
      }),
      mkOp(10, 'ai_ins', 'replace_block', 'ai_synthesis', {
        replacement: { id: 'ai_rep', sortKey: 'X', contentMd: 'AI replace trying lock', status: 'user_locked' },
      }),
    ]);
    const byId = new Map(store.getActiveBlocks(lecture.id).map((b) => [b.id, b]));
    expect(byId.get('p_1')?.contentMd).toBe('AI update trying lock');
    expect(byId.get('p_1')?.status).toBe('stable');
    expect(byId.get('ai_rep')?.status).toBe('stable');

    // User actor can still legitimately delete a screen_capture block
    store.applyRemoteSyncOps([mkOp(11, 'cap_1', 'delete_block', 'user', {})]);
    expect(store.getActiveBlocks(lecture.id).some((b) => b.id === 'cap_1')).toBe(false);
  });
});

describe('InMemoryHostLink + DefaultHostRuntime', () => {
  it('enforces fail-closed hook guard when Android host link is present', () => {
    const fakeWin = {
      __keyleafHostLink: {
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      location: { search: '?demo=1' },
      navigator: { webdriver: true },
    } as unknown as Window & { __keyleafMock?: unknown };

    const defaultLink = createDefaultHostLink(fakeWin);
    expect(defaultLink).not.toBeInstanceOf(InMemoryHostLink);
    expect(fakeWin.__keyleafMock).toBeUndefined();

    // Even direct construction with autoInstallHook: true refuses to install when __keyleafHostLink exists
    const direct = new InMemoryHostLink({ targetWindow: fakeWin, autoInstallHook: true });
    direct.start();
    expect(fakeWin.__keyleafMock).toBeUndefined();
    direct.dispose();
  });

  it('routes 60Hz hot telemetry strictly off the cold projection path (zero cold domain notifications)', async () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const runtime = createHostRuntime(link);
    runtime.start();

    let coldNotebookCalls = 0;
    let coldCaptureCalls = 0;
    let coldPlaybackCalls = 0;
    let coldVaultCalls = 0;
    let hotCount = 0;

    runtime.observeDomain('notebook', () => {
      coldNotebookCalls += 1;
    });
    runtime.observeDomain('capture', () => {
      coldCaptureCalls += 1;
    });
    runtime.observeDomain('playback', () => {
      coldPlaybackCalls += 1;
    });
    runtime.observeDomain('vault', () => {
      coldVaultCalls += 1;
    });
    runtime.observeTelemetry((_frame: TelemetryFrame) => {
      hotCount += 1;
    });

    // Push 60 hot telemetry frames (capture RMS, playback progress, caption) via link.pushFrame
    for (let i = 0; i < 20; i += 1) {
      link.pushFrame({
        frame: 'telemetry',
        kind: 'capture',
        payload: {
          lectureId: 'lec_1',
          captureState: 'RECORDING',
          elapsedMs: i * 16,
          rmsDb: -30 + (i % 10),
          pendingChunks: 0,
          isSilenced: false,
        },
      });
      link.pushFrame({
        frame: 'telemetry',
        kind: 'playback',
        payload: {
          lectureId: 'lec_1',
          positionMs: i * 100,
          durationMs: 60_000,
          isPlaying: true,
          speed: 1.0,
        },
      });
      link.pushFrame({
        frame: 'telemetry',
        kind: 'caption',
        payload: {
          lectureId: 'lec_1',
          text: `Live chunk ${i}`,
          timestampMs: i * 100,
          source: 'live_audio',
        },
      });
    }

    expect(hotCount).toBe(60);
    expect(coldNotebookCalls).toBe(0);
    expect(coldCaptureCalls).toBe(0);
    expect(coldPlaybackCalls).toBe(0);
    expect(coldVaultCalls).toBe(0);
    expect(runtime.getLatestTelemetry('playback')?.positionMs).toBe(1900);

    // Verify redacted VaultProjection across StatePatch frames
    const capturedFrames: HostToWebFrame[] = [];
    const unsub = link.subscribe((f) => capturedFrames.push(f));
    await runtime.submit('vault.updateEndpoint', {
      config: { baseUrl: 'https://api.example.com/v1' },
      writeOnlySecrets: { apiKey: 'sk-never-echo-me' },
    });
    unsub();
    expect(JSON.stringify(capturedFrames)).not.toContain('sk-never-echo-me');
    expect(runtime.read().vault.hasApiKey).toBe(true);

    // Verify abnormal termination state propagation for battery banner gating
    expect(runtime.read().capture.lastAbnormalTermination).toBeNull();
    link.setAbnormalTermination({
      occurredAtMs: Date.now(),
      lectureId: 'lec_1',
      reason: 'oem_process_kill',
      oemGuidanceAvailable: true,
    });
    expect(runtime.read().capture.lastAbnormalTermination?.oemGuidanceAvailable).toBe(true);

    runtime.dispose();
  });
});
