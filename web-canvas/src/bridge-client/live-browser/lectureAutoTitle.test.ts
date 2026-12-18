import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyRemotePrivateNoteSettings } from '../../shared/notePrivacy';
import { SERVICE_MODE_STORAGE_KEY } from '../aiServiceConfig';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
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
import { makeMemoryStorage } from '../testCatalogFixtures';
import type { NoteBlock } from '../types';
import { CanonicalSnapshotStore } from './canonicalSnapshotStore';
import {
  deriveAutoLectureTitleFromBlocks,
  isAutoTitlePlaceholder,
  resolveAutoTitleUpdate,
  sanitizeAutoLectureTitle,
} from './lectureAutoTitle';
import { LiveSessionController } from './liveSessionController';
import type { PcAiClientLike } from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioDsp';
import type { BrowserAudioSessionCallbacks, BrowserAudioSessionFactory } from './pcAudioEngine';

const PERSONAL_ENDPOINT = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  liveModel: 'gemini-flash-lite-latest',
  consolidatorModel: 'gemini-flash-lite-latest',
  cfAccessClientId: '',
};

const PERSONAL_SECRETS = { apiKey: 'sk-test', cfAccessClientSecret: '' };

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

interface RecordedSyncOp {
  opKind: string;
  entityId: string;
  payload: Record<string, unknown>;
}

function createCloudSyncHarness(
  token: string,
  extraHandler?: (url: string, method: string, init?: RequestInit) => Response | null,
) {
  const pushedOps: RecordedSyncOp[] = [];
  const pushBatches: RecordedSyncOp[][] = [];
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
      const batch: RecordedSyncOp[] = [];
      const results = body.ops.map((op) => {
        const rec = { opKind: op.opKind, entityId: op.entityId, payload: op.payload };
        pushedOps.push(rec);
        batch.push(rec);
        return {
          clientOpId: op.clientOpId,
          outcome: 'APPLIED',
          serverSeq: nextSeq++,
          revision: 1,
          conflictReason: null,
          needsRebalance: false,
        };
      });
      pushBatches.push(batch);
      return jsonResponse({ results, shouldRebalanceLectureIds: [] });
    }
    const handled = extraHandler?.(url, method, init);
    return handled ?? jsonResponse({}, 404);
  });

  const cloudClient = new CloudSyncClient({
    baseUrl: 'https://api.keyleaf.dev',
    getAuthToken: () => token,
    fetchFn: fetchMock as unknown as typeof fetch,
  });

  return { cloudClient, pushedOps, pushBatches, fetchMock };
}

function createAudioFactoryHarness() {
  const callbacksList: BrowserAudioSessionCallbacks[] = [];
  let nextShouldFailStart = false;
  const factory: BrowserAudioSessionFactory = (callbacks) => {
    const failStart = nextShouldFailStart;
    nextShouldFailStart = false;
    callbacksList.push(callbacks);
    return {
      start: vi.fn(async () => {
        if (failStart) throw new Error('Mic denied');
      }),
      pause: vi.fn(),
      resume: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(null),
    };
  };
  return {
    factory,
    latestCallbacks: () => callbacksList.at(-1)!,
    failNextStart: () => {
      nextShouldFailStart = true;
    },
  };
}

function createModeStorage(mode: 'hosted' | 'personal'): Storage {
  const storage = makeMemoryStorage();
  storage.setItem(SERVICE_MODE_STORAGE_KEY, mode);
  return storage;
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

  it('sanitizes markdown/timestamps, rejects generic headings & off-the-record/PII cues, and truncates cleanly', () => {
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
    expect(sanitizeAutoLectureTitle('Sprint Planning 2026-04-17')).toBe(
      'Sprint Planning 2026-04-17',
    );
    // Academic year ranges, DD-MM-YYYY / MM-DD-YYYY dates, and space-separated data numbers must NOT false-positive as phone PII
    const allowedNumericTitles = [
      'CS101 Syllabus 2025-2026',
      'Lịch sử Việt Nam 1945-1975',
      'Roadmap 2020-2025',
      'Buổi ôn tập 17-04-2026',
      'Review 04-17-2026',
      'Matrix 10000 20000',
    ];
    for (const title of allowedNumericTitles) {
      expect(sanitizeAutoLectureTitle(title), `Expected allowed: ${title}`).toBe(title);
    }

    const rejected = [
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
      'Off the record salary review',
      'Nói riêng về kế hoạch nghỉ việc',
      'Đừng ghi phần trao đổi này',
      'Bí mật nội bộ dự án X',
      'Private discussion with HR',
      'Contact alice.nguyen@company.vn for access',
      'Call Minh at +84 912 345 678 tonight',
      'Support desk (415) 555-0199',
      'Hotline 0912-345-678',
      'Phone 0912 345 678',
      'Call 0901234567',
      'Local 555-0199',
    ];
    for (const heading of rejected) {
      expect(sanitizeAutoLectureTitle(heading), `Expected rejected: ${heading}`).toBeNull();
    }

    const veryLong =
      'Comprehensive Architecture Walkthrough of Distributed Consensus Algorithms and Fault Tolerance in Modern Databases';
    const truncated = sanitizeAutoLectureTitle(veryLong)!;
    expect(truncated.length).toBeLessThanOrEqual(72);
    expect(truncated.length).toBeGreaterThanOrEqual(36);
    expect(veryLong.startsWith(truncated)).toBe(true);
    expect(veryLong[truncated.length]).toBe(' ');
  });

  it('derives titles with h1 > h2 > lead priority while strictly excluding private, sensitive, and non-prose blocks', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b_priv', type: 'h1', contentMd: 'Secret Diary Title' }),
      makeBlock({ id: 'b_ret', type: 'h1', contentMd: 'Retracted Heading', status: 'retracted' }),
      makeBlock({ id: 'b_gen', type: 'h2', contentMd: 'Ôn tập nhanh' }),
      makeBlock({ id: 'b_h2', type: 'h2', contentMd: 'Cơ chế cân bằng cây AVL' }),
      makeBlock({ id: 'b_h1', type: 'h1', contentMd: 'Cây Tìm Kiếm Nhị Phân Tự Cân Bằng' }),
    ];

    expect(
      deriveAutoLectureTitleFromBlocks(blocks, { privateBlockIds: new Set(['b_priv']) }),
    ).toEqual({ title: 'Cây Tìm Kiếm Nhị Phân Tự Cân Bằng', source: 'h1' });

    expect(
      deriveAutoLectureTitleFromBlocks(blocks.slice(0, 4), { privateBlockIds: new Set(['b_priv']) }),
    ).toEqual({ title: 'Cơ chế cân bằng cây AVL', source: 'h2' });

    const nonProseBlocks: NoteBlock[] = [
      makeBlock({ id: 'b_code', type: 'code', codeLang: 'ts', contentMd: 'const x = 42;' }),
      makeBlock({ id: 'b_cap', type: 'code', codeLang: 'screen_capture', contentMd: '{"title":"Slide"}' }),
      makeBlock({ id: 'b_math', type: 'math', contentMd: 'E = mc^2' }),
      makeBlock({ id: 'b_div', type: 'divider', contentMd: '---' }),
      makeBlock({ id: 'b_bm', type: 'audio_bookmark', contentMd: 'Audio clip 01:00' }),
    ];
    expect(deriveAutoLectureTitleFromBlocks(nonProseBlocks, { allowBodyFallback: true })).toBeNull();

    // Sensitive off-the-record / PII lead blocks are skipped in favor of next clean lead block
    const bodyBlocks: NoteBlock[] = [
      makeBlock({
        id: 'b_otr',
        type: 'paragraph',
        contentMd: 'Off the record: email bob@corp.com at 0912-345-678 about layoffs.',
      }),
      makeBlock({
        id: 'b_callout',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Lưu ý: Thuật toán Dijkstra yêu cầu cạnh không âm. Không dùng khi có chu trình âm.',
      }),
    ];
    expect(deriveAutoLectureTitleFromBlocks(bodyBlocks, { allowBodyFallback: false })).toBeNull();
    expect(deriveAutoLectureTitleFromBlocks(bodyBlocks, { allowBodyFallback: true })).toEqual({
      title: 'Thuật toán Dijkstra yêu cầu cạnh không âm',
      source: 'lead',
    });
  });

  it('respects userRenamed, upgrades h2->h1 and refines h1->h1, and never downgrades h1 to h2/lead', () => {
    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Session 1',
        candidate: { title: 'Binary Search', source: 'h1' },
        userRenamed: true,
        lastAutoTitle: null,
      }),
    ).toBeNull();

    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'My Exam Prep',
        candidate: { title: 'Binary Search', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: null,
      }),
    ).toBeNull();

    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Early Subtopic',
        candidate: { title: 'Complete Architecture Overview', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: { title: 'Early Subtopic', source: 'h2' },
      }),
    ).toEqual({ title: 'Complete Architecture Overview', source: 'h1' });

    expect(
      resolveAutoTitleUpdate({
        currentTitle: 'Draft Heading',
        candidate: { title: 'Polished Master Heading', source: 'h1' },
        userRenamed: false,
        lastAutoTitle: { title: 'Draft Heading', source: 'h1' },
      }),
    ).toEqual({ title: 'Polished Master Heading', source: 'h1' });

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
  it('applyRemoteSyncOps never stores RECORDING for non-active lectures, handles malformed numeric endedAt, and guards overflow', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'CS101', colorHex: '#2563EB' });
    const lec2 = store.createLecture(course.id, 'Session 2');
    store.updateLecture(lec2.id, { status: 'COMPLETED', startedAt: 2_000, endedAt: 2_500 });
    const lec3 = store.createLecture(course.id, 'Session 3');
    store.updateLecture(lec3.id, { status: 'COMPLETED', startedAt: 3_000, endedAt: 3_500 });
    const lec4 = store.createLecture(course.id, 'Session 4');
    store.updateLecture(lec4.id, { status: 'RECORDING', startedAt: 4_000, endedAt: null });

    store.applyRemoteSyncOps(
      [
        makeSyncOp({
          serverSeq: 1,
          entityId: lec2.id,
          opKind: 'upsert_lecture',
          createdAt: 2_600,
          payload: { courseId: course.id, title: 'Session 2', startedAt: 2_000, endedAt: null, status: 'RECORDING' },
        }),
        makeSyncOp({
          serverSeq: 2,
          entityId: 'lec_orphan_remote',
          opKind: 'upsert_lecture',
          createdAt: 2_800,
          payload: { courseId: course.id, title: 'Orphan Remote', startedAt: 2_700, endedAt: null, status: 'RECORDING' },
        }),
        makeSyncOp({
          serverSeq: 3,
          entityId: lec4.id,
          opKind: 'upsert_lecture',
          createdAt: 4_100,
          payload: { courseId: course.id, title: 'Session 4', startedAt: 4_000, endedAt: null, status: 'RECORDING' },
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

    // Idle pull: malformed RECORDING + finite numeric endedAt -> COMPLETED; overflow startedAt+durationMs stays finite
    const idleStore = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    idleStore.applyRemoteSyncOps(
      [
        makeSyncOp({
          serverSeq: 1,
          entityId: 'lec_malformed_ended',
          opKind: 'upsert_lecture',
          createdAt: 5_000,
          payload: { courseId: 'c1', title: 'Malformed', startedAt: 4_000, endedAt: 4_900, status: 'RECORDING' },
        }),
        makeSyncOp({
          serverSeq: 2,
          entityId: 'lec_old_overflow',
          opKind: 'upsert_lecture',
          createdAt: 1_500,
          payload: {
            courseId: 'c1',
            title: 'Overflow',
            startedAt: 1_000,
            endedAt: null,
            durationMs: Number.MAX_VALUE,
            status: 'RECORDING',
          },
        }),
        makeSyncOp({
          serverSeq: 3,
          entityId: 'lec_latest_interrupted',
          opKind: 'upsert_lecture',
          createdAt: 6_000,
          payload: { courseId: 'c1', title: 'Session 5', startedAt: 6_000, endedAt: null, status: 'RECORDING' },
        }),
      ],
      { activeRecordingLectureId: null },
    );
    const idleById = new Map(idleStore.getLectures().map((l) => [l.id, l]));
    expect(idleById.get('lec_malformed_ended')?.status).toBe('COMPLETED');
    expect(idleById.get('lec_malformed_ended')?.endedAt).toBe(4_900);
    expect(idleById.get('lec_old_overflow')?.status).toBe('COMPLETED');
    expect(Number.isFinite(idleById.get('lec_old_overflow')?.endedAt ?? Number.NaN)).toBe(true);
    expect(idleById.get('lec_latest_interrupted')?.status).toBe('PAUSED');
    expect(idleStore.getLectures().filter((l) => l.status === 'RECORDING')).toHaveLength(0);
  });

  it('immediately syncs COMPLETED on stop before slow review, heals stale RECORDING on start & switch, and avoids RECORDING rollback', async () => {
    let now = 10_000;
    const { cloudClient, pushedOps } = createCloudSyncHarness('tok_sync');
    const audio = createAudioFactoryHarness();
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: PERSONAL_ENDPOINT,
      defaultSecrets: PERSONAL_SECRETS,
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

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      cloudSyncClient: cloudClient,
      serviceModeStorage: createModeStorage('personal'),
      enableWebSpeechPreview: false,
      clock: () => (now += 100),
    });

    await link.notifyCloudAuthChanged(true, 'u_lifecycle');
    const course = store.saveCourse({ title: 'Systems', colorHex: '#2563EB' });
    const ghostLec = store.createLecture(course.id, 'Session 2');
    store.updateLecture(ghostLec.id, { status: 'RECORDING', startedAt: 2_000, endedAt: null });
    const doneLec = store.createLecture(course.id, 'Session 3');
    store.updateLecture(doneLec.id, { status: 'COMPLETED', startedAt: 3_000, endedAt: 3_500 });
    link.start();

    expect(store.getLectures().find((l) => l.id === ghostLec.id)?.status).toBe('COMPLETED');
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) => o.opKind === 'upsert_lecture' && o.entityId === ghostLec.id && o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });

    const runtime = createHostRuntime(link);
    runtime.start();

    const ghost2 = store.createLecture(course.id, 'Ghost Mid');
    store.updateLecture(ghost2.id, { status: 'RECORDING', startedAt: 4_000, endedAt: null });
    const start4 = await runtime.submit<'capture.start', { lectureId: string }>('capture.start', {
      courseId: course.id,
      title: 'Session 4',
    });
    expect(start4.ok).toBe(true);
    const lec4Id = runtime.read().capture.lectureId!;
    expect(store.getLectures().filter((l) => l.status === 'RECORDING').map((l) => l.id)).toEqual([lec4Id]);
    expect(store.getLectures().find((l) => l.id === ghost2.id)?.status).toBe('COMPLETED');

    audio.latestCallbacks().onLevel(-20, 4_000);
    audio.latestCallbacks().onSpeechChunk({ wavBytes: makeSpeechWav(1.0), startMs: 0, endMs: 4_000 });
    await vi.waitFor(() => expect(store.getBlocks(lec4Id)).toHaveLength(1));

    pushedOps.length = 0;
    const stopPromise = runtime.submit('capture.stop', { lectureId: lec4Id });
    await consolidationStarted;
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) => o.opKind === 'upsert_lecture' && o.entityId === lec4Id && o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });
    resolvePolishResponse({ rawContent: JSON.stringify({ ops: [] }), latencyMs: 10 });
    await stopPromise;

    await runtime.submit('capture.start', { courseId: course.id, title: 'Session 4b' });
    const lec4bId = runtime.read().capture.lectureId!;
    pushedOps.length = 0;
    await runtime.submit('capture.start', { courseId: course.id, title: 'Session 5' });
    const lec5Id = runtime.read().capture.lectureId!;
    expect(store.getLectures().filter((l) => l.status === 'RECORDING').map((l) => l.id)).toEqual([lec5Id]);
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (o) => o.opKind === 'upsert_lecture' && o.entityId === lec4bId && o.payload['status'] === 'COMPLETED',
        ),
      ).toBe(true);
    });
    await runtime.submit('capture.stop', { lectureId: lec5Id });

    store.updateLecture(lec5Id, { status: 'RECORDING', endedAt: null });
    audio.failNextStart();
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

    const seededLectures: NotebookPersistedSnapshot['lectures'] = [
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
    ];

    let scope: string | null = null;
    const persistence: NotebookPersistenceAdapter = {
      setUserScope: (userId) => {
        scope = userId;
      },
      load: (defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult => {
        const key = scope ?? '__guest__';
        const existing = snapshotsByScope.get(key);
        const lectures = scope === 'u_prod_boot' ? seededLectures : [];
        const snapshot: NotebookPersistedSnapshot = existing ?? {
          schemaVersion: NOTEBOOK_SCHEMA_VERSION,
          courses: lectures.length > 0 ? [persistedCourse] : [],
          lectures,
          blocksByLecture: Object.fromEntries(lectures.map((l) => [l.id, []])),
          qaByLecture: {},
          activeCourseId: lectures.length > 0 ? persistedCourse.id : null,
          activeLectureId: lectures[0]?.id ?? null,
          theme: defaults.theme,
          endpoint: { ...defaults.endpoint },
          preferences: { ...defaults.preferences },
          vaultStatus: 'ok',
          revision: 1,
        };
        return {
          snapshot,
          secrets: { ...defaults.secrets },
          secretsFromFallbackDefault: false,
          needsSaveSnapshot: false,
          needsSaveSecrets: false,
        };
      },
      saveSnapshot: (snapshot) => {
        snapshotsByScope.set(scope ?? '__guest__', snapshot);
      },
      saveSecrets: (_secrets: NotebookStoredSecrets) => undefined,
    };

    const { cloudClient, pushBatches } = createCloudSyncHarness('tok_prod_boot');
    const store = new NotebookStore({ persistence, seedDemo: false, clock: () => 20_000 });
    const link = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
      enableWebSpeechPreview: false,
      clock: () => 20_000,
    });
    const runtime = createHostRuntime(link);

    runtime.start();
    expect(runtime.read().document.lectures).toHaveLength(0);

    await link.notifyCloudAuthChanged(true, 'u_prod_boot');

    const byId = new Map(runtime.read().document.lectures.map((l) => [l.id, l]));
    expect(byId.get('lec_older_ghost')?.status).toBe('COMPLETED');
    expect(byId.get('lec_older_ghost')?.endedAt).not.toBeNull();
    expect(byId.get('lec_latest_crash')?.status).toBe('PAUSED');
    expect(store.getLectures().filter((l) => l.status === 'RECORDING')).toHaveLength(0);

    expect(pushBatches).toHaveLength(1);
    const lectureUpserts = pushBatches[0]!.filter((o) => o.opKind === 'upsert_lecture');
    expect(lectureUpserts.find((o) => o.entityId === 'lec_older_ghost')?.payload['status']).toBe('COMPLETED');
    expect(lectureUpserts.find((o) => o.entityId === 'lec_latest_crash')?.payload['status']).toBe('PAUSED');

    runtime.dispose();
  });
});

describe('3. Task B — Automatic AI Session Titling (Hosted, BYOK, Privacy Lineage, Manual Rename, InMemory)', () => {
  it('auto-titles in Hosted Mode during live synthesis, upgrades on Master Review h1, supports Ask AI h1, and respects manual renames & privacy', async () => {
    const ls = makeMemoryStorage();
    vi.stubGlobal('localStorage', ls);
    vi.stubGlobal('window', {
      localStorage: ls,
      location: { search: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      document: { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' },
    });

    let synthCall = 0;
    const { cloudClient, pushedOps } = createCloudSyncHarness('tok_hosted', (url, method, init) => {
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
      return null;
    });

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: { ...PERSONAL_ENDPOINT, baseUrl: '' },
      defaultSecrets: { apiKey: '', cfAccessClientSecret: '' },
      defaultPreferences: { finalReviewDepth: 'standard', saveLocalAudioBackup: false },
      seedDemo: false,
    });
    const audio = createAudioFactoryHarness();
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      cloudSyncClient: cloudClient,
      serviceModeStorage: createModeStorage('hosted'),
      enableWebSpeechPreview: false,
    });

    await link.notifyCloudAuthChanged(true, 'u_hosted');
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB' });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id });
    const lecId = runtime.read().capture.lectureId!;
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    audio.latestCallbacks().onLevel(-20, 4_000);
    audio.latestCallbacks().onSpeechChunk({ wavBytes: makeSpeechWav(1.0), startMs: 0, endMs: 4_000 });
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Cơ chế chia đôi mảng');
    });
    expect(runtime.read().document.lectures.find((l) => l.id === lecId)?.title).toBe('Cơ chế chia đôi mảng');

    await runtime.submit('capture.stop', { lectureId: lecId });
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Thuật Toán Tìm Kiếm Nhị Phân');
    });
    await link.triggerCloudSync();
    expect(
      pushedOps.some(
        (u) => u.opKind === 'upsert_lecture' && u.entityId === lecId && u.payload['title'] === 'Thuật Toán Tìm Kiếm Nhị Phân',
      ),
    ).toBe(true);

    // Manual rename locks title against subsequent polish
    await runtime.submit('notebook.renameLecture', { lectureId: lecId, title: 'Session 1' });
    await runtime.submit('notebook.runAssistant', { action: 'polish', lectureId: lecId });
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    // Blank Note user h1 edit auto-titles placeholder "Untitled Note" while ignoring private h1
    const blankId = link.createBlankLecture(course.id)!;
    await runtime.submit('notebook.createBlock', {
      lectureId: blankId,
      type: 'h1',
      contentMd: 'Confidential Diary Heading',
    });
    const privH1 = store.getBlocks(blankId).find((b) => b.type === 'h1')!;
    store.updateLecture(blankId, { title: 'Untitled Note' });
    applyRemotePrivateNoteSettings(blankId, [privH1.id], []);
    await runtime.submit('notebook.editBlock', {
      lectureId: blankId,
      blockId: privH1.id,
      type: 'h1',
      contentMd: 'Updated Confidential Diary Heading',
    });
    expect(store.getLectures().find((l) => l.id === blankId)?.title).toBe('Untitled Note');

    await runtime.submit('notebook.createBlock', {
      lectureId: blankId,
      type: 'h1',
      contentMd: 'Public Architecture Roadmap',
    });
    expect(store.getLectures().find((l) => l.id === blankId)?.title).toBe('Public Architecture Roadmap');

    // Ask AI inserting an h1 on a placeholder session auto-titles it and syncs to Cloud
    const askBlankId = link.createBlankLecture(course.id, 'Session 9')!;
    await runtime.submit('notebook.runAssistant', {
      action: 'ask',
      lectureId: askBlankId,
      question: 'Add a top title heading to this note',
    });
    expect(store.getLectures().find((l) => l.id === askBlankId)?.title).toBe('Ask AI Generated Session Title');
    await link.triggerCloudSync();
    await vi.waitFor(() => {
      expect(
        pushedOps.some(
          (u) =>
            u.opKind === 'upsert_lecture' &&
            u.entityId === askBlankId &&
            u.payload['title'] === 'Ask AI Generated Session Title',
        ),
      ).toBe(true);
    });

    runtime.dispose();
  });

  it('preserves canonicalSnapshot privacy lineage when auto-titling in LiveSessionController', async () => {
    const ls = makeMemoryStorage();
    vi.stubGlobal('localStorage', ls);
    vi.stubGlobal('window', { localStorage: ls, dispatchEvent: vi.fn() });

    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'Security', colorHex: '#2563EB' });
    const lec = store.createLecture(course.id, 'Session 1');

    // Ancestor block b_root in canonical snapshot is marked private and superseded by b_child in current store
    const snapshotStore = new CanonicalSnapshotStore();
    await snapshotStore.ensureCanonicalSnapshot(
      lec.id,
      [
        makeBlock({
          id: 'b_root',
          lectureId: lec.id,
          type: 'h1',
          contentMd: 'Original Secret',
          supersededBy: 'b_child',
        }),
      ],
      { activeStyle: 'auto', transcriptSegmentCount: 1, noteLanguage: 'en', forceReplace: true },
    );
    applyRemotePrivateNoteSettings(lec.id, ['b_root'], []);
    store.setBlocks(lec.id, [
      makeBlock({ id: 'b_child', lectureId: lec.id, type: 'h1', contentMd: 'Derived Secret Heading' }),
    ]);

    const controller = new LiveSessionController({
      store,
      audioSessionFactory: createAudioFactoryHarness().factory,
      aiClient: { testConnection: vi.fn(), completeAudioChunk: vi.fn(), consolidateDrafts: vi.fn() },
      snapshotStore,
      enableWebSpeechPreview: false,
      clock: () => 1000,
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => ({ ...store.getPreferences(), noteLanguage: 'auto' }),
        getRefinementProgressScale: () => 1,
        resetPlayer: vi.fn(),
        onCaptureStateChanged: vi.fn(),
        onCaptureTelemetry: vi.fn(),
        onCapturePendingChange: vi.fn(),
        onNotebookReset: vi.fn(),
        onPlaybackReset: vi.fn(),
        onBlockDeltas: vi.fn(),
        onLectureListChanged: vi.fn(),
        onLiveCaption: vi.fn(),
        onRefinementStatus: vi.fn(),
      },
    });

    expect(controller.maybeAutoTitleLecture(lec.id, { allowBodyFallback: true })).toBe(false);
    expect(store.getLectures().find((l) => l.id === lec.id)?.title).toBe('Session 1');
    controller.dispose();
  });

  it('auto-titles on completion via lead-sentence fallback when notes have no headings, and persists BYOK auto-title to Cloud Sync', async () => {
    const { cloudClient, pushedOps } = createCloudSyncHarness('tok_byok');
    const audio = createAudioFactoryHarness();
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: PERSONAL_ENDPOINT,
      defaultSecrets: PERSONAL_SECRETS,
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

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      cloudSyncClient: cloudClient,
      serviceModeStorage: createModeStorage('personal'),
      enableWebSpeechPreview: false,
    });
    await link.notifyCloudAuthChanged(true, 'u_byok');
    const course = store.saveCourse({ title: 'Physics', colorHex: '#0F766E' });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id });
    const lecId = runtime.read().capture.lectureId!;
    audio.latestCallbacks().onLevel(-20, 4_000);
    audio.latestCallbacks().onSpeechChunk({ wavBytes: makeSpeechWav(1.0), startMs: 0, endMs: 4_000 });
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(1));
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe('Session 1');

    await runtime.submit('capture.stop', { lectureId: lecId });
    expect(store.getLectures().find((l) => l.id === lecId)?.title).toBe(
      'Định luật bảo toàn năng lượng trong hệ cô lập',
    );
    await link.triggerCloudSync();
    expect(
      pushedOps.some(
        (u) =>
          u.opKind === 'upsert_lecture' &&
          u.entityId === lecId &&
          u.payload['title'] === 'Định luật bảo toàn năng lượng trong hệ cô lập',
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

    await runtime.submit('capture.start', { courseId });
    const lec1Id = runtime.read().capture.lectureId!;
    expect(runtime.read().document.lectures.find((l) => l.id === lec1Id)?.title).toBe('Lecture 1');

    vi.advanceTimersByTime(1_000);
    expect(runtime.read().document.lectures.find((l) => l.id === lec1Id)?.title).toBe(
      'Binary Search & Complexity',
    );
    await runtime.submit('capture.stop', { lectureId: lec1Id });

    await runtime.submit('capture.start', { courseId });
    const lec2Id = runtime.read().capture.lectureId!;
    await runtime.submit('notebook.renameLecture', { lectureId: lec2Id, title: 'Lecture 2' });
    vi.advanceTimersByTime(1_000);
    expect(runtime.read().document.lectures.find((l) => l.id === lec2Id)?.title).toBe('Lecture 2');
    await runtime.submit('capture.stop', { lectureId: lec2Id });

    runtime.dispose();
  });
});
