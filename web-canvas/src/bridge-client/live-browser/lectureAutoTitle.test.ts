import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyRemotePrivateNoteSettings } from '../../shared/notePrivacy';
import { SERVICE_MODE_STORAGE_KEY } from '../aiServiceConfig';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import type { HostToWebFrame } from '../hostLink';
import { createHostRuntime } from '../hostRuntime';
import { InMemoryHostLink } from '../inMemoryHostLink';
import {
  InMemoryNotebookPersistence,
  NOTEBOOK_SCHEMA_VERSION,
  NotebookStore,
  type NotebookPersistedSnapshot,
  type NotebookPersistenceAdapter,
  type NotebookPersistenceDefaults,
  type NotebookPersistenceLoadResult,
  type NotebookStoredSecrets,
} from '../notebookStore';
import { CloudSyncClient, type CloudSyncOpRecord } from '../pwa/cloudSyncClient';
import type { NoteBlock } from '../types';
import {
  deriveAutoLectureTitleFromBlocks,
  isAutoTitlePlaceholder,
  resolveAutoTitleUpdate,
  sanitizeAutoLectureTitle,
} from './lectureAutoTitle';
import type { PcAiClientLike } from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioDsp';
import type { BrowserAudioSessionCallbacks, BrowserAudioSessionFactory } from './pcAudioEngine';

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'type' | 'contentMd'>): NoteBlock {
  return {
    id: overrides.id,
    lectureId: overrides.lectureId ?? 'lec_1',
    sortKey: overrides.sortKey ?? 'V',
    type: overrides.type,
    contentMd: overrides.contentMd,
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

function makeSpeechWav(durationSec = 1.0, freqHz = 280): Uint8Array {
  const sr = 16_000;
  const count = Math.round(durationSec * sr);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * freqHz * i) / sr) * 0.25;
  }
  return encodePcm16Wav(samples, sr);
}

function makeStorageMock(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSyncOp(
  overrides: Partial<CloudSyncOpRecord> & Pick<CloudSyncOpRecord, 'serverSeq' | 'entityId' | 'opKind' | 'payload'>,
): CloudSyncOpRecord {
  return {
    serverSeq: overrides.serverSeq,
    userId: overrides.userId ?? 'u_test',
    clientOpId: overrides.clientOpId ?? `op_${overrides.serverSeq}`,
    lectureId: overrides.lectureId ?? overrides.entityId,
    entityType: overrides.entityType ?? 'lecture',
    entityId: overrides.entityId,
    opKind: overrides.opKind,
    actor: overrides.actor ?? 'user',
    baseRevision: overrides.baseRevision ?? null,
    resultingRevision: overrides.resultingRevision ?? null,
    rebalanceEpoch: overrides.rebalanceEpoch ?? null,
    payload: overrides.payload,
    createdAt: overrides.createdAt ?? 10_000 + overrides.serverSeq * 100,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('1. lectureAutoTitle pure helpers', () => {
  it('recognizes English & Vietnamese placeholder titles and rejects custom titles', () => {
    const placeholders = [
      'Session 1',
      'Session 42',
      'Lecture 3',
      'lecture   9',
      'Buổi học 1',
      'BUỔI HỌC 12',
      'Untitled',
      'Untitled Note',
      'Untitled Session',
      'Untitled Lecture',
      'New Session',
      'New Note',
      'New Lecture',
      'Ghi chú mới',
      'Phiên mới',
      '   ',
    ];
    for (const title of placeholders) {
      expect(isAutoTitlePlaceholder(title), `Expected placeholder: ${title}`).toBe(true);
    }

    const customTitles = [
      'Session 1: Shortest Paths',
      'Lecture 1 Raft',
      'Sorting & Searching',
      'Lecture A',
      'Blank Note',
      'Reading Notes',
      'Binary Search & Complexity',
      'Buổi học 1 - Giải tích',
    ];
    for (const title of customTitles) {
      expect(isAutoTitlePlaceholder(title), `Expected non-placeholder: ${title}`).toBe(false);
    }
  });

  it('sanitizes markdown/timestamps, rejects generic headings, and truncates cleanly at word boundary', () => {
    expect(sanitizeAutoLectureTitle('## **[01:23] Cây Đỏ Đen (Red-Black Tree)**')).toBe(
      'Cây Đỏ Đen (Red-Black Tree)',
    );
    expect(
      sanitizeAutoLectureTitle('## ==[blue]Quicksort== **$O(n^2)$** [CLRS](https://example.edu)'),
    ).toBe('Quicksort O(n^2) CLRS');
    expect(
      sanitizeAutoLectureTitle('### ==Vector== \\(\\vec{x}\\) [Notes](https://example.edu/lin)'),
    ).toBe('Vector x Notes');
    expect(sanitizeAutoLectureTitle('`BinarySearch` — __Core Invariants__:')).toBe(
      'BinarySearch — Core Invariants',
    );
    expect(sanitizeAutoLectureTitle('~~Old~~ ==Dynamic Programming== [1:02:15]')).toBe(
      'Old Dynamic Programming',
    );

    const genericHeadings = [
      'Ôn tập nhanh',
      'Quick Review',
      'Summary',
      'Tóm tắt',
      'Notes',
      'Ghi chú',
      'Audio clip',
      'Key Takeaways',
      'Action Items',
      'Introduction',
      'Mở đầu',
      'Đã chốt',
      'Việc cần làm',
      'Cần làm rõ thêm',
      '1. Introduction',
      'Session 2',
      'ab',
      '---',
    ];
    for (const heading of genericHeadings) {
      expect(sanitizeAutoLectureTitle(heading), `Expected rejected: ${heading}`).toBeNull();
    }

    const veryLong =
      'Comprehensive Architecture Walkthrough of Distributed Consensus Algorithms and Fault Tolerance in Modern Databases';
    const truncated = sanitizeAutoLectureTitle(veryLong)!;
    expect(truncated.length).toBeLessThanOrEqual(72);
    expect(truncated.length).toBeGreaterThanOrEqual(36);
    expect(veryLong.startsWith(truncated)).toBe(true);
    // Cut at a clean word boundary (next char in original is space)
    expect(veryLong[truncated.length]).toBe(' ');
  });

  it('derives titles with h1 > h2 > lead priority while strictly excluding private and non-prose blocks', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_priv', type: 'h1', contentMd: 'Secret Private Diary Title' }),
      makeBlock({ id: 'b_ret', type: 'h1', contentMd: 'Retracted Heading', status: 'retracted' }),
      makeBlock({ id: 'b_gen', type: 'h2', contentMd: 'Ôn tập nhanh' }),
      makeBlock({ id: 'b_h2', type: 'h2', contentMd: 'Cơ chế cân bằng cây AVL' }),
      makeBlock({ id: 'b_h1', type: 'h1', contentMd: 'Cây Tìm Kiếm Nhị Phân Tự Cân Bằng' }),
    ];

    // Prefers public h1 over earlier h2 and excludes private/retracted h1
    expect(
      deriveAutoLectureTitleFromBlocks(blocks, {
        privateBlockIds: new Set(['b_priv']),
      }),
    ).toEqual({
      title: 'Cây Tìm Kiếm Nhị Phân Tự Cân Bằng',
      source: 'h1',
    });

    // Without h1, skips generic h2 and picks first valid h2
    expect(
      deriveAutoLectureTitleFromBlocks(blocks.slice(0, 4), {
        privateBlockIds: new Set(['b_priv']),
      }),
    ).toEqual({
      title: 'Cơ chế cân bằng cây AVL',
      source: 'h2',
    });

    // Excludes screen_capture, code, math, divider, audio_bookmark even with allowBodyFallback
    const nonProseBlocks: NoteBlock[] = [
      makeBlock({ id: 'b_code', type: 'code', codeLang: 'ts', contentMd: 'const x = 42;' }),
      makeBlock({
        id: 'b_cap',
        type: 'code',
        codeLang: 'screen_capture',
        contentMd: '{"title":"Captured Slide"}',
      }),
      makeBlock({ id: 'b_math', type: 'math', contentMd: 'E = mc^2' }),
      makeBlock({ id: 'b_div', type: 'divider', contentMd: '---' }),
      makeBlock({ id: 'b_bm', type: 'audio_bookmark', contentMd: 'Audio clip 01:00' }),
    ];
    expect(
      deriveAutoLectureTitleFromBlocks(nonProseBlocks, { allowBodyFallback: true }),
    ).toBeNull();

    // Lead sentence fallback only runs when allowBodyFallback === true
    const bodyOnlyBlocks: NoteBlock[] = [
      makeBlock({
        id: 'b_callout',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Lưu ý: Thuật toán Dijkstra yêu cầu cạnh không âm. Không dùng khi có chu trình âm.',
      }),
    ];
    expect(
      deriveAutoLectureTitleFromBlocks(bodyOnlyBlocks, { allowBodyFallback: false }),
    ).toBeNull();
    expect(
      deriveAutoLectureTitleFromBlocks(bodyOnlyBlocks, { allowBodyFallback: true }),
    ).toEqual({
      title: 'Thuật toán Dijkstra yêu cầu cạnh không âm',
      source: 'lead',
    });
  });

  it('respects userRenamed, upgrades h2->h1 and refines h1->h1, and never downgrades h1 to h2/lead', () => {
    // Manual rename blocks all future updates even on placeholder-looking titles
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Session 1',
        candidate: { title: 'Binary Search', source: 'h1' },
        userRenamed: true,
        lastAutoTitle: null,
      }),
    ).toBeNull();

    // Custom non-placeholder title without lastAutoTitle is never overwritten
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'My Exam Prep',
        candidate: { title: 'Binary Search', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: null,
      }),
    ).toBeNull();

    // Upgrade early live h2 to Master Review h1
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Early Subtopic',
        candidate: { title: 'Complete Architecture Overview', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: { title: 'Early Subtopic', source: 'h2' },
      }),
    ).toEqual({
      title: 'Complete Architecture Overview',
      source: 'h1',
    });

    // Refine early live h1 with Master Review h1
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Draft Heading',
        candidate: { title: 'Polished Master Heading', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: { title: 'Draft Heading', source: 'h1' },
      }),
    ).toEqual({
      title: 'Polished Master Heading',
      source: 'h1',
    });

    // Never downgrade existing h1 auto-title to h2 or lead
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Polished Master Heading',
        candidate: { title: 'Minor Subheading', source: 'h2' },
        userRenamed: false,
        lastAutoTitle: { title: 'Polished Master Heading', source: 'h1' },
      }),
    ).toBeNull();
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Polished Master Heading',
        candidate: { title: 'Some lead sentence', source: 'lead' },
        userRenamed: false,
        lastAutoTitle: { title: 'Polished Master Heading', source: 'h1' },
      }),
    ).toBeNull();
  });
});

describe('2. Task A — Prevent Stale Duplicate Recording Sessions', () => {
  it('applyRemoteSyncOps never stores RECORDING for non-active lectures and never resurrects completed sessions', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'CS101', colorHex: '#2563EB' });
    const lec2 = store.createLecture(course.id, 'Session 2');
    store.updateLecture(lec2.id, { status: 'COMPLETED', startedAt: 2_000, endedAt: 2_500 });
    const lec3 = store.createLecture(course.id, 'Session 3');
    store.updateLecture(lec3.id, { status: 'COMPLETED', startedAt: 3_000, endedAt: 3_500 });
    const lec4 = store.createLecture(course.id, 'Session 4');
    store.updateLecture(lec4.id, { status: 'RECORDING', startedAt: 4_000, endedAt: null });

    // Stale remote sync arrives claiming Session 2 and an unseen Session 1b are RECORDING while Session 4 is active
    store.applyRemoteSyncOps(
      [
        makeSyncOp({
          serverSeq: 1,
          entityId: lec2.id,
          opKind: 'upsert_lecture',
          createdAt: 2_600,
          payload: {
            courseId: course.id,
            title: 'Session 2',
            startedAt: 2_000,
            endedAt: null,
            status: 'RECORDING',
          },
        }),
        makeSyncOp({
          serverSeq: 2,
          entityId: 'lec_orphan_remote',
          opKind: 'upsert_lecture',
          createdAt: 2_800,
          payload: {
            courseId: course.id,
            title: 'Orphan Remote Session',
            startedAt: 2_700,
            endedAt: null,
            status: 'RECORDING',
          },
        }),
        makeSyncOp({
          serverSeq: 3,
          entityId: lec4.id,
          opKind: 'upsert_lecture',
          createdAt: 4_100,
          payload: {
            courseId: course.id,
            title: 'Session 4',
            startedAt: 4_000,
            endedAt: null,
            status: 'RECORDING',
          },
        }),
      ],
      { activeRecordingLectureId: lec4.id },
    );

    const byId = new Map(store.getLectures().map((l) => [l.id, l]));
    expect(byId.get(lec2.id)?.status).toBe('COMPLETED');
    expect(byId.get(lec2.id)?.endedAt).toBe(2_500);
    expect(byId.get('lec_orphan_remote')?.status).toBe('COMPLETED');
    expect(byId.get('lec_orphan_remote')?.endedAt).not.toBeNull();
    expect(byId.get(lec4.id)?.status).toBe('RECORDING');

    // Idle startup pull: older orphaned RECORDING -> COMPLETED, latest sole interrupted RECORDING -> PAUSED
    const idleStore = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    idleStore.applyRemoteSyncOps(
      [
        makeSyncOp({
          serverSeq: 1,
          entityId: 'lec_old_orphan',
          opKind: 'upsert_lecture',
          createdAt: 1_000,
          payload: { courseId: 'c1', title: 'Session 2', startedAt: 1_000, endedAt: null, status: 'RECORDING' },
        }),
        makeSyncOp({
          serverSeq: 2,
          entityId: 'lec_mid_done',
          opKind: 'upsert_lecture',
          createdAt: 2_000,
          payload: { courseId: 'c1', title: 'Session 3', startedAt: 2_000, endedAt: 2_500, status: 'COMPLETED' },
        }),
        makeSyncOp({
          serverSeq: 3,
          entityId: 'lec_latest_interrupted',
          opKind: 'upsert_lecture',
          createdAt: 3_000,
          payload: { courseId: 'c1', title: 'Session 4', startedAt: 3_000, endedAt: null, status: 'RECORDING' },
        }),
      ],
      { activeRecordingLectureId: null },
    );
    const idleById = new Map(idleStore.getLectures().map((l) => [l.id, l]));
    expect(idleById.get('lec_old_orphan')?.status).toBe('COMPLETED');
    expect(idleById.get('lec_mid_done')?.status).toBe('COMPLETED');
    expect(idleById.get('lec_latest_interrupted')?.status).toBe('PAUSED');
    expect(idleStore.getLectures().filter((l) => l.status === 'RECORDING')).toHaveLength(0);
  });

  it('immediately syncs COMPLETED on stop before slow post-stop review, heals stale RECORDING on start & capture switch, and avoids RECORDING rollback', async () => {
    let now = 10_000;
    const pushedOps: Array<{ opKind: string; entityId: string; payload: Record<string, unknown> }> = [];
    let nextSeq = 1;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; opKind: string; entityId: string; payload: Record<string, unknown> }>;
        };
        const results = body.ops.map((op) => {
          pushedOps.push({ opKind: op.opKind, entityId: op.entityId, payload: op.payload });
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const serviceModeStorage = makeStorageMock();
    serviceModeStorage.setItem(SERVICE_MODE_STORAGE_KEY, 'personal');

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: {
        baseUrl: 'http://127.0.0.1:8045/v1',
        liveModel: 'gemini-flash-lite-latest',
        consolidatorModel: 'gemini-flash-lite-latest',
        cfAccessClientId: '',
      },
      defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
      defaultPreferences: { finalReviewDepth: 'standard', saveLocalAudioBackup: false },
      seedDemo: false,
      clock: () => (now += 100),
    });

    let releaseConsolidation!: () => void;
    const consolidationStarted = new Promise<void>((resolve) => {
      releaseConsolidation = resolve;
    });
    let resolvePolishResponse!: (val: { rawContent: string; latencyMs: number }) => void;

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({
          verbatim_heard: 'Virtual memory uses page tables.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'h2', content_md: 'Virtual Memory Paging' }],
        }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(() => {
        releaseConsolidation();
        return new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
          resolvePolishResponse = resolve;
        });
      }),
    };

    const sessions: Array<{ callbacks: BrowserAudioSessionCallbacks; failStart?: boolean }> = [];
    let nextShouldFailStart = false;
    const audioSessionFactory: BrowserAudioSessionFactory = (callbacks) => {
      const failStart = nextShouldFailStart;
      nextShouldFailStart = false;
      sessions.push({ callbacks, failStart });
      return {
        start: vi.fn(async () => {
          if (failStart) throw new Error('Mic denied');
        }),
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      };
    };

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_sync',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory,
      aiClient,
      cloudSyncClient: cloudClient,
      serviceModeStorage,
      enableWebSpeechPreview: false,
      clock: () => (now += 100),
    });

    // Sign in first so the user scope is active, then seed an older ghost RECORDING + newer COMPLETED session
    await link.notifyCloudAuthChanged(true, 'u_lifecycle');
    const course = store.saveCourse({ title: 'Systems', colorHex: '#2563EB' });
    const ghostLec = store.createLecture(course.id, 'Session 2');
    store.updateLecture(ghostLec.id, { status: 'RECORDING', startedAt: 2_000, endedAt: null });
    const doneLec = store.createLecture(course.id, 'Session 3');
    store.updateLecture(doneLec.id, { status: 'COMPLETED', startedAt: 3_000, endedAt: 3_500 });
    link.start();

    // Startup reconciliation healed older ghost RECORDING -> COMPLETED and pushed to Cloud Sync
    expect(store.getLectures().find((l) => l.id === ghostLec.id)?.status).toBe('COMPLETED');
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) =>
            o.opKind === 'upsert_lecture' &&
            o.entityId === ghostLec.id &&
            o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });

    const runtime = createHostRuntime(link);
    runtime.start();
    // 1. Start Session 4 while injecting another ghost RECORDING in store
    const ghost2 = store.createLecture(course.id, 'Ghost Mid');
    store.updateLecture(ghost2.id, { status: 'RECORDING', startedAt: 4_000, endedAt: null });

    const start4 = await runtime.submit<'capture.start', { lectureId: string }>('capture.start', {
      courseId: course.id,
      title: 'Session 4',
    });
    expect(start4.ok).toBe(true);
    const lec4Id = runtime.read().capture.lectureId!;
    // Single Active Recording Invariant: ONLY lec4Id is RECORDING
    expect(store.getLectures().filter((l) => l.status === 'RECORDING').map((l) => l.id)).toEqual([
      lec4Id,
    ]);
    expect(store.getLectures().find((l) => l.id === ghost2.id)?.status).toBe('COMPLETED');

    // Emit speech chunk so post-stop consolidation will run and block
    sessions.at(-1)!.callbacks.onLevel(-20, 4_000);
    sessions.at(-1)!.callbacks.onSpeechChunk({
      wavBytes: makeSpeechWav(1.0),
      startMs: 0,
      endMs: 4_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lec4Id)).toHaveLength(1));

    // 2. Stop Session 4 -> COMPLETED must be enqueued & synced IMMEDIATELY BEFORE consolidation finishes!
    pushedOps.length = 0;
    const stopPromise = runtime.submit('capture.stop', { lectureId: lec4Id });
    await consolidationStarted;
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) =>
            o.opKind === 'upsert_lecture' &&
            o.entityId === lec4Id &&
            o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });

    resolvePolishResponse({ rawContent: JSON.stringify({ ops: [] }), latencyMs: 10 });
    await stopPromise;

    // 3. Starting Session 5 directly while Session 4b is actively recording auto-stops 4b AND pushes COMPLETED for 4b!
    await runtime.submit('capture.start', { courseId: course.id, title: 'Session 4b' });
    const lec4bId = runtime.read().capture.lectureId!;
    pushedOps.length = 0;
    await runtime.submit('capture.start', { courseId: course.id, title: 'Session 5' });
    const lec5Id = runtime.read().capture.lectureId!;
    expect(store.getLectures().filter((l) => l.status === 'RECORDING').map((l) => l.id)).toEqual([
      lec5Id,
    ]);
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) =>
            o.opKind === 'upsert_lecture' &&
            o.entityId === lec4bId &&
            o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });
    await runtime.submit('capture.stop', { lectureId: lec5Id });

    // 4. Failed resume rollback on a lecture stuck as RECORDING normalizes back to PAUSED, never ghost RECORDING
    store.updateLecture(lec5Id, { status: 'RECORDING', endedAt: null });
    nextShouldFailStart = true;
    const failedResume = await runtime.submit('capture.resume', { lectureId: lec5Id });
    expect(failedResume.ok).toBe(false);
    expect(store.getLectures().find((l) => l.id === lec5Id)?.status).toBe('PAUSED');

    runtime.dispose();
  });

  it('reconciles persisted stale RECORDING lectures in production boot order (start() on guest, then notifyCloudAuthChanged with 0 remote ops)', async () => {
    const snapshotsByScope = new Map<string, NotebookPersistedSnapshot>();
    const persistedCourse = {
      id: 'c_prod_1',
      title: 'Distributed Systems',
      colorHex: '#2563EB',
      glossaryHint: '',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const buildUserSnapshot = (
      lectures: NotebookPersistedSnapshot['lectures'],
      defaults: NotebookPersistenceDefaults,
    ): NotebookPersistedSnapshot => ({
      schemaVersion: NOTEBOOK_SCHEMA_VERSION,
      courses: [persistedCourse],
      lectures,
      blocksByLecture: Object.fromEntries(lectures.map((l) => [l.id, []])),
      qaByLecture: {},
      activeCourseId: persistedCourse.id,
      activeLectureId: lectures[0]?.id ?? null,
      theme: defaults.theme,
      endpoint: { ...defaults.endpoint },
      preferences: { ...defaults.preferences },
      vaultStatus: 'ok',
      revision: 3,
    });

    class ScopedStalePersistence implements NotebookPersistenceAdapter {
      private scope: string | null = null;
      constructor(private readonly seedForUser: Record<string, NotebookPersistedSnapshot['lectures']>) {}
      setUserScope(userId: string | null): void {
        this.scope = userId;
      }
      getUserScope(): string | null {
        return this.scope;
      }
      load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
        const key = this.scope ?? '__guest__';
        const existing = snapshotsByScope.get(key);
        if (existing) {
          return {
            snapshot: existing,
            secrets: { ...defaults.secrets },
            secretsFromFallbackDefault: false,
            needsSaveSnapshot: false,
            needsSaveSecrets: false,
          };
        }
        const seeded = this.scope ? this.seedForUser[this.scope] : undefined;
        const snapshot = seeded
          ? buildUserSnapshot(seeded, defaults)
          : {
              schemaVersion: NOTEBOOK_SCHEMA_VERSION,
              courses: [],
              lectures: [],
              blocksByLecture: {},
              qaByLecture: {},
              activeCourseId: null,
              activeLectureId: null,
              theme: defaults.theme,
              endpoint: { ...defaults.endpoint },
              preferences: { ...defaults.preferences },
              vaultStatus: 'ok' as const,
              revision: 1,
            };
        return {
          snapshot,
          secrets: { ...defaults.secrets },
          secretsFromFallbackDefault: false,
          needsSaveSnapshot: false,
          needsSaveSecrets: false,
        };
      }
      saveSnapshot(snapshot: NotebookPersistedSnapshot): void {
        snapshotsByScope.set(this.scope ?? '__guest__', snapshot);
      }
      saveSecrets(_secrets: NotebookStoredSecrets): void {}
    }

    const pushBatches: Array<Array<{ opKind: string; entityId: string; payload: Record<string, unknown> }>> = [];
    let nextSeq = 1;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        // Server has 0 new ops (already caught up or no remote updates)
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; opKind: string; entityId: string; payload: Record<string, unknown> }>;
        };
        pushBatches.push(
          body.ops.map((op) => ({
            opKind: op.opKind,
            entityId: op.entityId,
            payload: op.payload,
          })),
        );
        return jsonResponse({
          results: body.ops.map((op) => ({
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          })),
          shouldRebalanceLectureIds: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const persistence = new ScopedStalePersistence({
      u_prod_boot: [
        {
          id: 'lec_latest_crash',
          courseId: persistedCourse.id,
          title: 'Session 4',
          startedAt: 4_000,
          endedAt: null,
          durationMs: 9_000,
          audioPath: 'pc_audio_4',
          status: 'RECORDING',
        },
        {
          id: 'lec_older_ghost',
          courseId: persistedCourse.id,
          title: 'Session 2',
          startedAt: 2_000,
          endedAt: null,
          durationMs: 5_000,
          audioPath: 'pc_audio_2',
          status: 'RECORDING',
        },
      ],
    });
    const store = new NotebookStore({ persistence, seedDemo: false, clock: () => 20_000 });
    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_prod_boot',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    const link = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
      enableWebSpeechPreview: false,
      clock: () => 20_000,
    });
    const runtime = createHostRuntime(link);

    // Production boot order: start() FIRST on empty guest scope, THEN restore signed-in user!
    runtime.start();
    expect(runtime.read().document.lectures).toHaveLength(0);

    await link.notifyCloudAuthChanged(true, 'u_prod_boot');

    // Both runtime projection and store have ZERO phantom RECORDING lectures
    const byId = new Map(runtime.read().document.lectures.map((l) => [l.id, l]));
    expect(byId.get('lec_older_ghost')?.status).toBe('COMPLETED');
    expect(byId.get('lec_older_ghost')?.endedAt).not.toBeNull();
    expect(byId.get('lec_latest_crash')?.status).toBe('PAUSED');
    expect(store.getLectures().filter((l) => l.status === 'RECORDING')).toHaveLength(0);

    // Healed upserts pushed cleanly in a single sync pass (no redundant double syncNow)
    expect(pushBatches).toHaveLength(1);
    const lectureUpserts = pushBatches[0]!.filter((o) => o.opKind === 'upsert_lecture');
    expect(lectureUpserts.find((o) => o.entityId === 'lec_older_ghost')?.payload['status']).toBe(
      'COMPLETED',
    );
    expect(lectureUpserts.find((o) => o.entityId === 'lec_latest_crash')?.payload['status']).toBe(
      'PAUSED',
    );

    runtime.dispose();
  });
});

describe('3. Task B — Automatic AI Session Titling (Hosted, BYOK, Privacy, Manual Rename, InMemory)', () => {
  it('auto-titles in Hosted Mode during live synthesis, upgrades on Master Review h1, syncs to Cloud, and respects manual renames & privacy', async () => {
    const ls = makeStorageMock();
    vi.stubGlobal('localStorage', ls);
    vi.stubGlobal('window', {
      localStorage: ls,
      location: { search: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      document: { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' },
    });

    const pushedLectureUpserts: Array<{ entityId: string; title: unknown; status: unknown }> = [];
    let nextSeq = 1;
    let synthCall = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; opKind: string; entityId: string; payload: Record<string, unknown> }>;
        };
        const results = body.ops.map((op) => {
          if (op.opKind === 'upsert_lecture') {
            pushedLectureUpserts.push({
              entityId: op.entityId,
              title: op.payload['title'],
              status: op.payload['status'],
            });
          }
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      if (url.endsWith('/v1/synthesis/chunk_synthesis') && method === 'POST') {
        synthCall += 1;
        return jsonResponse({
          model: 'gemini-flash-lite-latest',
          verbatimTranscript: 'Hôm nay ta học về thuật toán tìm kiếm nhị phân.',
          mutations: [
            {
              type: 'insert',
              afterBlockId: null,
              block: {
                id: `hosted_blk_${synthCall}`,
                type: 'h2',
                contentMd: 'Cơ chế chia đôi mảng',
                audioStartMs: 0,
                audioEndMs: 4_000,
                status: 'draft',
              },
            },
          ],
          visualCues: [],
        });
      }
      if (url.endsWith('/v1/synthesis/polish') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { existingBlocks: Array<{ id: string }> };
        const firstId = body.existingBlocks[0]?.id ?? 'hosted_blk_1';
        return jsonResponse({
          model: 'gemini-flash-lite-latest',
          mutations: [
            {
              type: 'insert',
              afterBlockId: null,
              block: {
                id: 'hosted_h1_master',
                type: 'h1',
                contentMd: 'Thuật Toán Tìm Kiếm Nhị Phân',
                audioStartMs: 0,
                audioEndMs: 4_000,
                status: 'stable',
              },
            },
            {
              type: 'update',
              block: {
                id: firstId,
                type: 'h2',
                contentMd: 'Cơ chế chia đôi mảng',
                audioStartMs: 0,
                audioEndMs: 4_000,
                status: 'stable',
              },
            },
          ],
          suggestedQuestions: [],
        });
      }
      if (url.endsWith('/v1/synthesis/ask') && method === 'POST') {
        return jsonResponse({
          model: 'gemini-flash-lite-latest',
          answerMd: 'Added an outline heading to your notes.',
          citations: [],
          mutations: [
            {
              type: 'insert',
              afterBlockId: null,
              block: {
                id: 'ask_h1_block',
                type: 'h1',
                contentMd: 'Ask AI Generated Session Title',
                audioStartMs: 0,
                audioEndMs: 0,
                status: 'stable',
              },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: { baseUrl: '', liveModel: 'gemini-flash-lite-latest', consolidatorModel: 'gemini-flash-lite-latest', cfAccessClientId: '' },
      defaultSecrets: { apiKey: '', cfAccessClientSecret: '' },
      defaultPreferences: { finalReviewDepth: 'standard', saveLocalAudioBackup: false },
      seedDemo: false,
    });

    const serviceModeStorage = makeStorageMock();
    serviceModeStorage.setItem(SERVICE_MODE_STORAGE_KEY, 'hosted');

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_hosted',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    let capturedCallbacks: BrowserAudioSessionCallbacks | null = null;
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: (cb) => {
        capturedCallbacks = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      cloudSyncClient: cloudClient,
      serviceModeStorage,
      enableWebSpeechPreview: false,
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    await link.notifyCloudAuthChanged(true, 'u_hosted');
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB' });
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Start default placeholder session ("Session 1")
    await runtime.submit('capture.start', { courseId: course.id });
    const lecId = runtime.read().capture.lectureId!;
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    // 2. Hosted live chunk inserts h2 -> auto-titles from h2 and emits lecture list delta + queues sync
    capturedCallbacks!.onLevel(-20, 4_000);
    capturedCallbacks!.onSpeechChunk({
      wavBytes: makeSpeechWav(1.0),
      startMs: 0,
      endMs: 4_000,
    });
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Cơ chế chia đôi mảng');
    });
    expect(runtime.read().document.lectures.find((l) => l.id === lecId)?.title).toBe(
      'Cơ chế chia đôi mảng',
    );

    // 3. Stop triggers Hosted Master Review -> inserts crisp h1 -> upgrades title to h1 and syncs to Cloud!
    await runtime.submit('capture.stop', { lectureId: lecId });
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe(
        'Thuật Toán Tìm Kiếm Nhị Phân',
      );
    });
    await link.triggerCloudSync();
    expect(
      pushedLectureUpserts.some(
        (u) => u.entityId === lecId && u.title === 'Thuật Toán Tìm Kiếm Nhị Phân',
      ),
    ).toBe(true);

    // 4. Manual rename locks title against subsequent polish
    await runtime.submit('notebook.renameLecture', {
      lectureId: lecId,
      title: 'Session 1',
    });
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');
    await runtime.submit('notebook.runAssistant', { action: 'polish', lectureId: lecId });
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    // 5. Blank Note user h1 edit auto-titles placeholder "Untitled Note" while ignoring private h1
    const blankId = link.createBlankLecture(course.id)!;
    expect(store.getLectures().find((l) => l.id === blankId)?.title).toBe('Untitled Note');
    await runtime.submit('notebook.createBlock', {
      lectureId: blankId,
      type: 'h1',
      contentMd: 'Top Secret Private Heading',
    });
    const privH1 = store.getBlocks(blankId).find((b) => b.type === 'h1')!;
    // Reset title to Untitled Note, mark that h1 private, then edit it -> private h1 MUST NOT become title
    store.updateLecture(blankId, { title: 'Untitled Note' });
    applyRemotePrivateNoteSettings(blankId, [privH1.id], []);
    await runtime.submit('notebook.editBlock', {
      lectureId: blankId,
      blockId: privH1.id,
      type: 'h1',
      contentMd: 'Updated Top Secret Private Heading',
    });
    expect(store.getLectures().find((l) => l.id === blankId)?.title).toBe('Untitled Note');

    // Creating a public h1 on Untitled Note updates title immediately
    await runtime.submit('notebook.createBlock', {
      lectureId: blankId,
      type: 'h1',
      contentMd: 'Public Architecture Roadmap',
    });
    expect(store.getLectures().find((l) => l.id === blankId)?.title).toBe(
      'Public Architecture Roadmap',
    );

    // 6. Ask AI inserting an h1 on a placeholder session auto-titles it and syncs to Cloud!
    const askBlankId = link.createBlankLecture(course.id, 'Session 9')!;
    await runtime.submit('notebook.runAssistant', {
      action: 'ask',
      lectureId: askBlankId,
      question: 'Add a top title heading to this note',
    });
    expect(store.getLectures().find((l) => l.id === askBlankId)?.title).toBe(
      'Ask AI Generated Session Title',
    );
    await link.triggerCloudSync();
    await vi.waitFor(() => {
      expect(
        pushedLectureUpserts.some(
          (u) => u.entityId === askBlankId && u.title === 'Ask AI Generated Session Title',
        ),
      ).toBe(true);
    });

    runtime.dispose();
  });

  it('auto-titles on completion via lead-sentence fallback when notes have no headings, and persists BYOK auto-title to Cloud Sync', async () => {
    const pushedUpserts: Array<{ entityId: string; title: unknown }> = [];
    let nextSeq = 1;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/v1/sync/ops') && method === 'GET') {
        return jsonResponse({ ops: [], latestSeq: nextSeq - 1, hasMore: false });
      }
      if (url.endsWith('/v1/sync/ops') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ops: Array<{ clientOpId: string; opKind: string; entityId: string; payload: Record<string, unknown> }>;
        };
        const results = body.ops.map((op) => {
          if (op.opKind === 'upsert_lecture') {
            pushedUpserts.push({ entityId: op.entityId, title: op.payload['title'] });
          }
          return {
            clientOpId: op.clientOpId,
            outcome: 'APPLIED',
            serverSeq: nextSeq++,
            revision: 1,
            conflictReason: null,
            needsRebalance: false,
          };
        });
        return jsonResponse({ results, shouldRebalanceLectureIds: [] });
      }
      return jsonResponse({}, 404);
    });

    const serviceModeStorage = makeStorageMock();
    serviceModeStorage.setItem(SERVICE_MODE_STORAGE_KEY, 'personal');

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: {
        baseUrl: 'http://127.0.0.1:8045/v1',
        liveModel: 'gemini-flash-lite-latest',
        consolidatorModel: 'gemini-flash-lite-latest',
        cfAccessClientId: '',
      },
      defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: false },
      seedDemo: false,
    });

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({
          verbatim_heard: 'Định luật bảo toàn năng lượng khẳng định năng lượng không tự sinh ra.',
          no_lecture_content: false,
          ops: [
            {
              op: 'append_block',
              type: 'paragraph',
              content_md: 'Định luật bảo toàn năng lượng trong hệ cô lập. Tổng cơ năng luôn không đổi.',
            },
          ],
        }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
    };

    let callbacks: BrowserAudioSessionCallbacks | null = null;
    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'tok_byok',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: (cb) => {
        callbacks = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient,
      cloudSyncClient: cloudClient,
      serviceModeStorage,
      enableWebSpeechPreview: false,
    });
    await link.notifyCloudAuthChanged(true, 'u_byok');
    const course = store.saveCourse({ title: 'Physics', colorHex: '#0F766E' });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id });
    const lecId = runtime.read().capture.lectureId!;
    callbacks!.onLevel(-20, 4_000);
    callbacks!.onSpeechChunk({
      wavBytes: makeSpeechWav(1.0),
      startMs: 0,
      endMs: 4_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(1));
    // During live capture, body-only notes do not prematurely auto-title
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    // On Stop completion, lead sentence fallback titles the session and pushes to Cloud Sync!
    await runtime.submit('capture.stop', { lectureId: lecId });
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe(
      'Định luật bảo toàn năng lượng trong hệ cô lập',
    );
    await link.triggerCloudSync();
    expect(
      pushedUpserts.some(
        (u) =>
          u.entityId === lecId && u.title === 'Định luật bảo toàn năng lượng trong hệ cô lập',
      ),
    ).toBe(true);

    runtime.dispose();
  });

  it('auto-titles InMemoryHostLink simulated sessions while respecting manual renames', async () => {
    vi.useFakeTimers();
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'Algorithms', colorHex: '#2563EB' });
    const courseId = runtime.read().document.courses[0]!.id;

    // 1. Default Lecture 1 auto-titles to Binary Search & Complexity on live tick 1
    await runtime.submit('capture.start', { courseId });
    const lec1Id = runtime.read().capture.lectureId!;
    expect(runtime.read().document.lectures.find((l) => l.id === lec1Id)?.title).toBe('Lecture 1');

    vi.advanceTimersByTime(1_000);
    expect(runtime.read().document.lectures.find((l) => l.id === lec1Id)?.title).toBe(
      'Binary Search & Complexity',
    );
    await runtime.submit('capture.stop', { lectureId: lec1Id });

    // 2. Manually renaming a session prevents auto-titling on subsequent ticks
    await runtime.submit('capture.start', { courseId });
    const lec2Id = runtime.read().capture.lectureId!;
    await runtime.submit('notebook.renameLecture', { lectureId: lec2Id, title: 'Lecture 2' });
    vi.advanceTimersByTime(1_000);
    expect(runtime.read().document.lectures.find((l) => l.id === lec2Id)?.title).toBe('Lecture 2');
    await runtime.submit('capture.stop', { lectureId: lec2Id });

    runtime.dispose();
  });
});
