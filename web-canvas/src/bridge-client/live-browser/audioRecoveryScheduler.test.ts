import { describe, expect, it, vi } from 'vitest';
import { FractionalIndex } from '../../shared/fractionalIndex';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime } from '../hostRuntime';
import { NotebookStore, InMemoryNotebookPersistence } from '../notebookStore';
import {
  CloudSyncClient,
  CloudSyncError,
  parseCloudRetryAfterMs,
} from '../pwa/cloudSyncClient';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { AppSettings, BlockDelta, CaptureState, NoteBlock } from '../types';
import {
  AudioRecoveryScheduler,
  RECOVERY_LIVE_POST_429_FLOOR_MS,
  allocateBisectedSortKeys,
  buildBackfillUserContext,
  buildHostedBackfillExistingBlocks,
  buildHostedBackfillTranscriptHint,
  buildPositionalSpliceDeltas,
  selectBackfillNeighbors,
} from './audioRecoveryScheduler';
import {
  AUDIO_RECOVERY_EPHEMERAL_TTL_MS,
  AudioRecoveryStore,
} from './audioRecoveryStore';
import { PcAiError, type PcAiClientLike } from './pcAiClient';
import { encodePcm16Wav } from './pcAudioDsp';
import { PcAudioPlayerController } from './pcAudioEngine';
import { buildAiConfigFingerprint, classifyPipelineError } from './pipelineRetry';

const BASE_SETTINGS: AppSettings = Object.freeze({
  theme: 'light',
  apiKey: 'AIza-recovery-test',
  liveModel: 'gemini-3.1-flash-lite',
  consolidatorModel: 'gemini-3.1-flash-lite',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
});

function makeValidWav(durationMs = 1000): Uint8Array {
  const count = Math.max(160, Math.round((durationMs / 1000) * 16_000));
  const pcm = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    pcm[i] = Math.sin((2 * Math.PI * 240 * i) / 16_000) * 0.09;
  }
  return encodePcm16Wav(pcm, 16_000);
}

function makeBlock(
  id: string,
  sortKey: string,
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs: number,
  audioEndMs = audioStartMs + 10_000,
  status: NoteBlock['status'] = 'stable',
): NoteBlock {
  return {
    id,
    lectureId: 'lec_1',
    sortKey,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs,
    status,
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
  };
}

function createFakeTimerHarness(initialNow = 1_700_000_000_000) {
  let nowMs = initialNow;
  let nextId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();

  const setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    timers.set(id, { fireAt: nowMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>): void => {
    timers.delete(id as unknown as number);
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimer(resolve, ms);
    });

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
  };

  const advance = async (deltaMs: number): Promise<void> => {
    const target = nowMs + deltaMs;
    await flushMicrotasks();
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = target + 1;
      for (const [id, entry] of timers.entries()) {
        if (entry.fireAt <= target && entry.fireAt < earliestAt) {
          earliestAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      nowMs = Math.max(nowMs, entry.fireAt);
      entry.fn();
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  };

  return {
    clock: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setTimer,
    clearTimer,
    sleep,
    advance,
  };
}

describe('CloudSyncClient Retry-After parsing', () => {
  it('parses numeric seconds and HTTP-date Retry-After headers into CloudSyncError.retryAfterMs', async () => {
    expect(parseCloudRetryAfterMs('45', 1_000_000)).toBe(45_000);
    expect(parseCloudRetryAfterMs('2.5', 1_000_000)).toBe(2_500);
    const futureDate = new Date(1_000_000 + 18_000).toUTCString();
    expect(parseCloudRetryAfterMs(futureDate, 1_000_000)).toBeGreaterThanOrEqual(17_000);
    expect(parseCloudRetryAfterMs('invalid-header', 1_000_000)).toBeNull();

    const fetch429 = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '37' },
      }),
    );
    const client = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.example',
      getAuthToken: () => 'tok_test',
      fetchFn: fetch429 as unknown as typeof fetch,
    });

    let caught: unknown;
    try {
      await client.runSynthesis('chunk_synthesis', {
        lectureId: 'lec_1',
        audioWavBytes: makeValidWav(500),
        existingBlocks: [],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CloudSyncError);
    expect((caught as CloudSyncError).reason).toBe('RATE_LIMITED');
    expect((caught as CloudSyncError).retryAfterMs).toBe(37_000);
  });
});

describe('Collision-free recursive midpoint bisection sortKey & positional splice', () => {
  it('allocates <= 48 char strictly monotonic Base-62 keys with zero collisions even for 16 blocks', () => {
    const keys = allocateBisectedSortKeys('V', 'W', 16, 48);
    expect(keys).not.toBeNull();
    expect(keys!).toHaveLength(16);
    for (let i = 0; i < keys!.length; i += 1) {
      const k = keys![i]!;
      expect(FractionalIndex.isValidKey(k)).toBe(true);
      expect(k.length).toBeLessThanOrEqual(48);
      expect(k > 'V').toBe(true);
      expect(k < 'W').toBe(true);
      if (i > 0) {
        expect(keys![i - 1]! < k).toBe(true);
      }
    }
  });

  it('never silently reuses afterKey when interval is exhausted or corrupted, running bounded local rebalance instead', () => {
    // Corrupted equal sortKeys between bm and right neighbor forces bounded local rebalance
    const allBlocks = [
      makeBlock('b_prev', 'B', 'paragraph', 'Before', 0, 5_000),
      makeBlock('bm_1', 'C', 'audio_bookmark', 'Audio clip', 10_000, 20_000),
      makeBlock('b_next', 'C', 'paragraph', 'After (corrupted equal key)', 30_000, 40_000),
      makeBlock('b_tail', 'Z', 'paragraph', 'Tail', 50_000, 60_000),
    ];

    const splice = buildPositionalSpliceDeltas({
      allBlocks,
      bookmarkBlockId: 'bm_1',
      candidates: [
        { type: 'bullet', contentMd: 'Recovered 1', codeLang: null, calloutKind: null, audioStartMs: 10_000, audioEndMs: 15_000, status: 'stable' },
        { type: 'bullet', contentMd: 'Recovered 2', codeLang: null, calloutKind: null, audioStartMs: 15_000, audioEndMs: 20_000, status: 'stable' },
        { type: 'bullet', contentMd: 'Recovered 3', codeLang: null, calloutKind: null, audioStartMs: 18_000, audioEndMs: 20_000, status: 'stable' },
      ],
      lectureId: 'lec_1',
      nextRevision: 5,
      nowMs: 1_700_000_001_000,
    });

    expect(splice.aborted).toBe(false);
    expect(splice.rebalanced).toBe(true);
    expect(splice.insertedBlocks).toHaveLength(3);

    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const c = store.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const l = store.createLecture(c.id, 'Lecture');
    store.setBlocks(l.id, allBlocks.map((b) => ({ ...b, lectureId: l.id })));
    store.applyBlockDeltas(l.id, splice.deltas);

    const finalBlocks = store.getBlocks(l.id);
    expect(finalBlocks.map((b) => b.contentMd)).toEqual([
      'Before',
      'Recovered 1',
      'Recovered 2',
      'Recovered 3',
      'After (corrupted equal key)',
      'Tail',
    ]);
    for (let i = 1; i < finalBlocks.length; i += 1) {
      expect(finalBlocks[i - 1]!.sortKey < finalBlocks[i]!.sortKey).toBe(true);
      expect(FractionalIndex.isValidKey(finalBlocks[i]!.sortKey)).toBe(true);
      expect(finalBlocks[i]!.sortKey.length).toBeLessThanOrEqual(48);
    }
  });

  it('preserves user_locked bookmark untouched and inserts recovered blocks immediately after it', () => {
    const allBlocks = [
      makeBlock('b_prev', 'B', 'paragraph', 'Before', 0, 5_000),
      makeBlock('bm_locked', 'D', 'audio_bookmark', 'My manual note on clip', 10_000, 20_000, 'user_locked'),
      makeBlock('b_next', 'H', 'paragraph', 'After', 30_000, 40_000),
    ];

    const splice = buildPositionalSpliceDeltas({
      allBlocks,
      bookmarkBlockId: 'bm_locked',
      candidates: [
        { type: 'paragraph', contentMd: 'Backfilled insight', codeLang: null, calloutKind: null, audioStartMs: 11_000, audioEndMs: 19_000, status: 'stable' },
      ],
      lectureId: 'lec_1',
      nextRevision: 4,
      nowMs: 1_700_000_002_000,
    });

    expect(splice.deltas.some((d) => d.type === 'replace' || d.type === 'retract')).toBe(false);
    expect(splice.deltas).toHaveLength(1);
    expect(splice.deltas[0]!.type).toBe('insert');
    if (splice.deltas[0]!.type === 'insert') {
      expect(splice.deltas[0]!.afterBlockId).toBe('bm_locked');
      expect(splice.deltas[0]!.block.sortKey > 'D').toBe(true);
      expect(splice.deltas[0]!.block.sortKey < 'H').toBe(true);
    }
  });
});

describe('AudioRecoveryScheduler two-tier pacing, Hosted context, Stop cap & silence handling', () => {
  it('enforces strict 1:1 live token-bucket pacing and >= 12s post-429 floor while RECORDING (zero 429 ping-pong)', async () => {
    const timers = createFakeTimerHarness();
    const notebook = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      clock: timers.clock,
    });
    const course = notebook.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const lecture = notebook.createLecture(course.id, 'LeetCode 1000');

    const bm1 = notebook.insertAudioBookmark(lecture.id, 788_000, 809_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bm2 = notebook.insertAudioBookmark(lecture.id, 809_000, 831_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bm3 = notebook.insertAudioBookmark(lecture.id, 831_000, 853_000)[0] as Extract<BlockDelta, { type: 'insert' }>;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const calledClips: string[] = [];
    const completeAudioChunk = vi.fn(async (_s, _sys, userContext: string) => {
      const m = userContext.match(/BACKFILL_GAP_WINDOW:\s*(\d{2}:\d{2})/);
      calledClips.push(m?.[1] ?? 'unknown');
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Union-Find with path compression achieves inverse Ackermann complexity.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'bullet', content_md: `Recovered note for ${m?.[1]}` }],
        }),
        latencyMs: 50,
      };
    });

    let captureState: CaptureState = 'RECORDING';
    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      rng: () => 0.5,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => captureState,
        isLivePipelineBusy: () => false,
        hasLecture: (id) => notebook.getLectures().some((l) => l.id === id),
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, noiseSuppression: true, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    const err429 = classifyPipelineError(
      new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryable: true,
        retryAfterMs: 10_000,
      }),
    );

    for (const bm of [bm1, bm2, bm3]) {
      await scheduler.recordDroppedChunk({
        bookmarkBlockId: bm.block.id,
        lectureId: lecture.id,
        startMs: bm.block.audioStartMs,
        endMs: bm.block.audioEndMs,
        wavBytes: makeValidWav(1000),
        classified: err429,
        configFingerprint: 'fp_1',
        originServiceMode: 'personal',
      });
    }

    // Live chunk 14:34 succeeds! Grants 1 token, enforces >= 12s post-429 floor!
    scheduler.onLiveServiceHealthy(lecture.id, 'fp_1');

    // At +5s (< 12s post-429 floor): MUST NOT fire yet!
    await timers.advance(5_000);
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);

    // At +12.5s (>= 12s post-429 floor): fires ONLY 1 clip (13:08), NEVER bursting 13:29 or 13:51!
    await timers.advance(RECOVERY_LIVE_POST_429_FLOOR_MS - 4_500);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(calledClips).toEqual(['13:08']);

    // Even after 30s more while RECORDING with no new live chunk, token bucket = 0 -> stays at 1!
    await timers.advance(30_000);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);

    // Next live chunk 14:56 succeeds -> heals ONLY 13:29!
    scheduler.onLiveServiceHealthy(lecture.id, 'fp_1');
    await timers.advance(2_000);
    expect(completeAudioChunk).toHaveBeenCalledTimes(2);
    expect(calledClips).toEqual(['13:08', '13:29']);

    // Next live chunk 15:18 succeeds -> heals 13:51!
    scheduler.onLiveServiceHealthy(lecture.id, 'fp_1');
    await timers.advance(2_000);
    expect(completeAudioChunk).toHaveBeenCalledTimes(3);
    expect(calledClips).toEqual(['13:08', '13:29', '13:51']);
    expect(scheduler.getPendingRecoveryCount(lecture.id)).toBe(0);

    captureState = 'IDLE';
    scheduler.dispose();
  });

  it('pauses remaining queued clips immediately when half-open canary hits 429', async () => {
    const timers = createFakeTimerHarness();
    const notebook = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      clock: timers.clock,
    });
    const course = notebook.saveCourse({ title: 'OS', colorHex: '#2563eb' });
    const lecture = notebook.createLecture(course.id, 'Paging');

    const bm1 = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bm2 = notebook.insertAudioBookmark(lecture.id, 30_000, 50_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bm3 = notebook.insertAudioBookmark(lecture.id, 50_000, 70_000)[0] as Extract<BlockDelta, { type: 'insert' }>;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const completeAudioChunk = vi.fn(async () => {
      throw new PcAiError('rate_limited', 'Server is busy right now. Please try again shortly.', {
        status: 429,
        retryable: true,
        retryAfterMs: 30_000,
      });
    });

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      rng: () => 0.5,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, noiseSuppression: true, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    const netErr = classifyPipelineError(new PcAiError('network', 'Could not reach server.', { retryable: true }));
    for (const bm of [bm1, bm2, bm3]) {
      await scheduler.recordDroppedChunk({
        bookmarkBlockId: bm.block.id,
        lectureId: lecture.id,
        startMs: bm.block.audioStartMs,
        endMs: bm.block.audioEndMs,
        wavBytes: makeValidWav(800),
        classified: netErr,
        configFingerprint: 'fp_1',
        originServiceMode: 'personal',
      });
    }

    // Trigger manual Retry all -> canary sends ONLY bm1, hits 429 with 30s Retry-After -> pauses bm2 & bm3!
    await scheduler.retryLectureClips(lecture.id);
    await timers.advance(50);

    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    const snap = scheduler.getSnapshot();
    expect(snap.byBlockId[bm1.block.id]?.state).toBe('queued');
    expect(snap.byBlockId[bm2.block.id]?.state).toBe('queued');
    expect(snap.byBlockId[bm3.block.id]?.state).toBe('queued');
    // Sibling retry timestamps pushed at least 30s out
    expect((snap.byBlockId[bm2.block.id]?.nextAutoRetryAtMs ?? 0) - timers.clock()).toBeGreaterThanOrEqual(29_000);
    scheduler.dispose();
  });

  it('sends Hosted backfill neighbors in chronological order, unlocks only mutable same-section preceding blocks, keeps Private/user_locked/outside read-only, and rejects rogue mutations', async () => {
    const timers = createFakeTimerHarness();
    const notebook = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      clock: timers.clock,
    });
    const course = notebook.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const lecture = notebook.createLecture(course.id, 'Union-Find');

    const blocks = [
      makeBlock('h1_top', 'B', 'h1', 'DSA Roadmap', 0, 5_000),
      makeBlock('p_locked', 'C', 'paragraph', 'User manually locked note.', 650_000, 690_000, 'user_locked'),
      makeBlock('p_prev', 'D', 'paragraph', 'Union-Find uses path compression.', 700_000, 750_000),
      makeBlock('p_private', 'E', 'paragraph', 'SECRET PRIVATE NOTE DO NOT SEND', 760_000, 770_000),
      makeBlock('bm_1308', 'F', 'audio_bookmark', 'Audio clip', 788_000, 809_000),
      makeBlock('h2_next', 'H', 'h2', 'Interview Strategy', 874_000, 890_000),
    ].map((b) => ({ ...b, lectureId: lecture.id }));
    notebook.setBlocks(lecture.id, blocks);

    const privateSet = new Set(['p_private']);
    const neighbors = selectBackfillNeighbors(blocks, 'bm_1308', privateSet);
    const wireBlocks = buildHostedBackfillExistingBlocks(neighbors, privateSet);
    const hint = buildHostedBackfillTranscriptHint(neighbors, 788_000, 809_000, privateSet);

    // Private note is NEVER included in wireBlocks or transcriptHint; chronological order preserved!
    expect(wireBlocks.some((b) => b.id === 'p_private')).toBe(false);
    expect(hint).not.toContain('SECRET PRIVATE NOTE');
    expect(hint.startsWith('BACKFILL_GAP_MODE')).toBe(true);
    expect(wireBlocks.map((b) => b.id)).toEqual(['h1_top', 'p_locked', 'p_prev', 'h2_next']);
    // Only mutable same-section preceding body block (p_prev) is mutable on wire; headings, real user_locked, and following stay wire user_locked!
    expect(wireBlocks.find((b) => b.id === 'h1_top')?.status).toBe('user_locked');
    expect(wireBlocks.find((b) => b.id === 'p_locked')?.status).toBe('user_locked');
    expect(wireBlocks.find((b) => b.id === 'h2_next')?.status).toBe('user_locked');
    expect(wireBlocks.find((b) => b.id === 'p_prev')?.status).toBe('stable');
    // Local NotebookStore blocks remain untouched!
    expect(notebook.getBlocks(lecture.id).find((b) => b.id === 'p_prev')?.status).toBe('stable');

    let capturedHostedInput: Parameters<HostedSynthesisBridge['synthesizeAudioChunk']>[0] | null = null;
    const hostedBridge = {
      synthesizeAudioChunk: vi.fn(async (input) => {
        capturedHostedInput = input;
        return {
          verbatimTranscript: 'Tree recursion needs solid base cases.',
          deltas: [
            // Attempted rogue update on mutable neighbor MUST still be hard-rejected by validateBackfillAiUpdate!
            {
              type: 'update' as const,
              block: { ...blocks[2]!, contentMd: 'ROGUE MUTATION' },
            },
            // Attempted update on real user_locked neighbor MUST be ignored!
            {
              type: 'update' as const,
              block: { ...blocks[1]!, contentMd: 'User manually locked note. Plus extra.' },
            },
            // Legitimate new insert block (plus an h1 that must be demoted to h2 by singleton H1!)
            {
              type: 'insert' as const,
              afterBlockId: null,
              block: makeBlock('srv_1', '', 'h1', 'Tree Recursion Base Cases', 999_999, 999_999),
            },
          ],
          model: 'gemini-3.1-flash-lite',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
        };
      }),
    } as unknown as HostedSynthesisBridge;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk: vi.fn(), consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => privateSet,
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, noiseSuppression: true, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => true,
        getServiceFingerprintContext: () => ({ serviceMode: 'hosted', cloudBaseUrl: 'https://api.example' }),
        getHostedBridge: () => hostedBridge,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    await scheduler.recordDroppedChunk({
      bookmarkBlockId: 'bm_1308',
      lectureId: lecture.id,
      startMs: 788_000,
      endMs: 809_000,
      wavBytes: makeValidWav(1000),
      classified: classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true })),
      configFingerprint: 'fp_hosted',
      originServiceMode: 'hosted',
    });

    await scheduler.retryClip(lecture.id, 'bm_1308');
    await timers.advance(50);

    expect(capturedHostedInput).not.toBeNull();
    expect(capturedHostedInput!.protectedBlockIds).toEqual(privateSet);
    expect(capturedHostedInput!.existingBlocks.map((b) => b.id)).toEqual([
      'h1_top',
      'p_locked',
      'p_prev',
      'h2_next',
    ]);
    expect(capturedHostedInput!.existingBlocks.find((b) => b.id === 'p_locked')?.status).toBe('user_locked');
    expect(capturedHostedInput!.existingBlocks.find((b) => b.id === 'h2_next')?.status).toBe('user_locked');
    expect(capturedHostedInput!.existingBlocks.find((b) => b.id === 'p_prev')?.status).toBe('stable');

    const updatedBlocks = notebook.getBlocks(lecture.id);
    // Neighbor p_prev was NOT mutated by rogue server update, and p_locked stayed user_locked untouched
    expect(updatedBlocks.find((b) => b.id === 'p_prev')?.contentMd).toBe('Union-Find uses path compression.');
    expect(updatedBlocks.find((b) => b.id === 'p_locked')?.contentMd).toBe('User manually locked note.');
    expect(updatedBlocks.find((b) => b.id === 'p_locked')?.status).toBe('user_locked');
    // Bookmark was replaced IN PLACE between p_private and h2_next, h1 demoted to h2, timestamp clamped inside [788_000, 809_000]!
    const recoveredIdx = updatedBlocks.findIndex((b) => b.contentMd === 'Tree Recursion Base Cases');
    expect(recoveredIdx).toBe(4);
    expect(updatedBlocks[recoveredIdx]!.type).toBe('h2');
    expect(updatedBlocks[recoveredIdx]!.audioStartMs).toBeGreaterThanOrEqual(788_000);
    expect(updatedBlocks[recoveredIdx]!.audioEndMs).toBeLessThanOrEqual(809_000);
    expect(updatedBlocks.some((b) => b.id === 'bm_1308')).toBe(false);
    scheduler.dispose();
  });

  it('caps pre-Master-Review Stop drain at <= 12s and differentiates auto vs manual silence retraction', async () => {
    const timers = createFakeTimerHarness();
    const notebook = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      clock: timers.clock,
    });
    const course = notebook.saveCourse({ title: 'Math', colorHex: '#2563eb' });
    const lecture = notebook.createLecture(course.id, 'Linear Algebra');
    const bmSlow = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bmSilenceAuto = notebook.insertAudioBookmark(lecture.id, 40_000, 60_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bmSilenceManual = notebook.insertAudioBookmark(lecture.id, 70_000, 90_000)[0] as Extract<BlockDelta, { type: 'insert' }>;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const manualNotices: Array<{ lectureId: string; startMs: number }> = [];
    let mode: 'hang' | 'silence' = 'hang';

    const completeAudioChunk = vi.fn(async () => {
      if (mode === 'hang') {
        return new Promise<{ rawContent: string; latencyMs: number }>(() => {
          // Never resolves -> tests strict <= 12s Stop cap!
        });
      }
      return {
        rawContent: JSON.stringify({ verbatim_heard: 'Please like and subscribe.', no_lecture_content: true, ops: [] }),
        latencyMs: 20,
      };
    });

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, noiseSuppression: true, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
        onManualSilenceNotice: (lectureId, startMs) => manualNotices.push({ lectureId, startMs }),
      },
    });

    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmSlow.block.id,
      lectureId: lecture.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(1000),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });

    const startClock = timers.clock();
    const drainPromise = scheduler.drainBeforeFinalReview(lecture.id, 12_000);
    await timers.advance(12_000);
    const drainRes = await drainPromise;
    expect(timers.clock() - startClock).toBeLessThanOrEqual(12_000);
    expect(drainRes.processed).toBe(0);
    expect(drainRes.remaining).toBe(1);

    // Clean up slow clip and test silence auto vs manual
    await scheduler.dismissClip(lecture.id, bmSlow.block.id);
    mode = 'silence';

    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmSilenceAuto.block.id,
      lectureId: lecture.id,
      startMs: 40_000,
      endMs: 60_000,
      wavBytes: makeValidWav(1000),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });
    // Auto trigger via online settle
    scheduler.onNetworkOnline();
    await timers.advance(2_000);
    expect(notebook.getBlocks(lecture.id).some((b) => b.id === bmSilenceAuto.block.id)).toBe(false);
    expect(manualNotices).toHaveLength(0);

    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmSilenceManual.block.id,
      lectureId: lecture.id,
      startMs: 70_000,
      endMs: 90_000,
      wavBytes: makeValidWav(1000),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });
    // Manual click -> retracts AND emits manual silence notice!
    await scheduler.retryClip(lecture.id, bmSilenceManual.block.id);
    await timers.advance(100);
    expect(notebook.getBlocks(lecture.id).some((b) => b.id === bmSilenceManual.block.id)).toBe(false);
    expect(manualNotices).toEqual([{ lectureId: lecture.id, startMs: 70_000 }]);
    scheduler.dispose();
  });

  it('skips cross-tab duplicate execution when Web Lock is held elsewhere and invokes PR 2 setResolvedInterceptor / observeResolved', async () => {
    const timers = createFakeTimerHarness(500_000);
    const notebook = new NotebookStore();
    const lecture = notebook.createLecture('PR 2 & Cross-Tab Lock Test');
    const bm = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<BlockDelta, { type: 'insert' }>;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    let lockAvailable = false;
    const observedEvents: Array<{ bookmarkBlockId: string; insertedBlockIds: string[] }> = [];
    const interceptedEvents: string[] = [];

    const completeAudioChunk = vi.fn(async () => ({
      rawContent: JSON.stringify({
        verbatim_heard: 'Backfill insight for compressed notes.',
        ops: [{ op: 'insert', after_block_id: null, type: 'paragraph', content_md: 'Recovered paragraph', start_ms: 12_000, end_ms: 20_000 }],
      }),
      latencyMs: 10,
    }));

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      acquireLock: async (_name, fn) => {
        if (!lockAvailable) return { acquired: false };
        return { acquired: true, value: await fn() };
      },
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    const unobserve = scheduler.observeResolved((ev) => {
      observedEvents.push({ bookmarkBlockId: ev.bookmarkBlockId, insertedBlockIds: [...ev.insertedBlockIds] });
    });
    scheduler.setResolvedInterceptor((ev) => {
      interceptedEvents.push(ev.bookmarkBlockId);
      // Let default splice proceed as well by returning handledByConsumer: false
      return { handledByConsumer: false };
    });

    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bm.block.id,
      lectureId: lecture.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(1000),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });

    // Lock held by another tab -> zero AI calls
    await scheduler.retryClip(lecture.id, bm.block.id);
    await timers.advance(100);
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);

    // Lock released -> executes once, calls interceptor + observer, splices block
    lockAvailable = true;
    await scheduler.retryClip(lecture.id, bm.block.id);
    await timers.advance(100);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(interceptedEvents).toEqual([bm.block.id]);
    expect(observedEvents).toHaveLength(1);
    expect(observedEvents[0]!.bookmarkBlockId).toBe(bm.block.id);
    expect(observedEvents[0]!.insertedBlockIds).toHaveLength(1);

    scheduler.setResolvedInterceptor(null);
    unobserve();
    scheduler.dispose();
  });

  it('enforces strict concurrency = 1 when drainBeforeFinalReview() is invoked while kickPump() is active', async () => {
    const timers = createFakeTimerHarness(600_000);
    const notebook = new NotebookStore();
    const lecture = notebook.createLecture('Concurrency = 1 Stop Drain Test');
    const bm1 = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<BlockDelta, { type: 'insert' }>;
    const bm2 = notebook.insertAudioBookmark(lecture.id, 30_000, 50_000)[0] as Extract<BlockDelta, { type: 'insert' }>;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];

    const completeAudioChunk = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight -= 1;
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Recovered segment content for concurrency test.',
          ops: [{ op: 'insert', after_block_id: null, type: 'paragraph', content_md: 'Recovered note', start_ms: 10_000, end_ms: 20_000 }],
        }),
        latencyMs: 25,
      };
    });

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bm1.block.id,
      lectureId: lecture.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bm2.block.id,
      lectureId: lecture.id,
      startMs: 30_000,
      endMs: 50_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });

    // Kick off clip 1 via retryClip so kickPump() is actively running
    await scheduler.retryClip(lecture.id, bm1.block.id);
    await timers.advance(10);
    expect(inFlight).toBe(1);

    // Invoke Stop drain WHILE kickPump() is mid-flight -> MUST wait for clip 1, never overlap!
    const drainPromise = scheduler.drainBeforeFinalReview(lecture.id, 12_000);
    await timers.advance(10);
    expect(maxInFlight).toBe(1);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);

    // Finish clip 1 -> drain takes over cleanly for clip 2
    resolvers.shift()?.();
    await timers.advance(50);
    expect(maxInFlight).toBe(1);
    expect(completeAudioChunk).toHaveBeenCalledTimes(2);

    // Finish clip 2 -> drain resolves cleanly with 0 remaining
    resolvers.shift()?.();
    await timers.advance(50);
    const res = await drainPromise;
    expect(maxInFlight).toBe(1);
    expect(res.remaining).toBe(0);
    scheduler.dispose();
  });

  it('preserves Guest recovery WAVs across unauthenticated bootstrap and Sign-Out/Sign-In transitions while purging signed-out cloud account WAVs', async () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const guestLecture = store.createLecture('Guest Lecture');
    const guestBm = store.insertAudioBookmark(guestLecture.id, 10_000, 30_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;
    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true });
    const guestWav = makeValidWav(600);
    await recoveryStore.saveFailedClip(
      {
        bookmarkBlockId: guestBm.block.id,
        lectureId: guestLecture.id,
        startMs: 10_000,
        endMs: 30_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: Date.now() + 60_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'personal',
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      guestWav,
    );

    const link = new BrowserLiveHostLink({
      store,
      audioRecoveryStore: recoveryStore,
    });
    link.start();
    await Promise.resolve();

    // 1. Unauthenticated bootstrap (`hadCloudUser === false`): MUST NOT purge __local__ Guest WAV!
    await link.notifyCloudAuthChanged(false, null);
    expect((await recoveryStore.loadClipWav(guestBm.block.id))?.byteLength).toBe(guestWav.byteLength);
    expect(link.audioRecovery?.getPendingRecoveryCount()).toBe(1);

    // 2. Sign-In to cloud user: pre-sync hydration MUST NOT orphan-wipe cloud user's persisted clips
    recoveryStore.setUserScope('user_cloud_1');
    const cloudWav = makeValidWav(600);
    await recoveryStore.saveFailedClip(
      {
        bookmarkBlockId: 'bm_cloud_persisted',
        lectureId: 'lec_cloud_not_synced_yet',
        startMs: 20_000,
        endMs: 40_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: Date.now() + 60_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      cloudWav,
    );
    recoveryStore.setUserScope(null);

    await link.notifyCloudAuthChanged(true, 'user_cloud_1');
    await Promise.resolve();
    await Promise.resolve();
    expect((await recoveryStore.loadClipWav('bm_cloud_persisted'))?.byteLength).toBe(
      cloudWav.byteLength,
    );

    // 3. Explicit Sign-Out (`hadCloudUser === true`): purges user_cloud_1 WAV, preserves __local__ Guest clips even after clearDocumentDataInMemory()!
    await link.notifyCloudAuthChanged(false, null);
    await Promise.resolve();
    expect((await recoveryStore.loadClipWav(guestBm.block.id))?.byteLength).toBe(guestWav.byteLength);

    recoveryStore.setUserScope('user_cloud_1');
    expect(await recoveryStore.loadClipWav('bm_cloud_persisted')).toBeNull();
    link.dispose();
  });

  it('preserves clipOffsetMs on buffered recovery clip pause/resume and switches cleanly between clips', async () => {
    let fakeCtxTimeSec = 10;
    const createdSources: Array<{ startedAt: number; offsetSec: number; stopped: boolean }> = [];

    class FakeAudioContext {
      state: AudioContextState = 'running';
      get currentTime() {
        return fakeCtxTimeSec;
      }
      destination = {};
      async resume() {
        this.state = 'running';
      }
      async close() {
        this.state = 'closed';
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.72,
          connect: vi.fn(),
        };
      }
      createBufferSource() {
        const rec = { startedAt: 0, offsetSec: 0, stopped: false };
        createdSources.push(rec);
        return {
          buffer: null as unknown,
          playbackRate: { value: 1 },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: (_when: number, offsetSec: number) => {
            rec.startedAt = fakeCtxTimeSec;
            rec.offsetSec = offsetSec;
          },
          stop: () => {
            rec.stopped = true;
          },
        };
      }
      async decodeAudioData() {
        return {
          duration: 21,
          sampleRate: 16_000,
          numberOfChannels: 1,
          length: 21 * 16_000,
          getChannelData: () => new Float32Array(21 * 16_000),
        };
      }
    }

    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      const states: Array<{ positionMs: number; durationMs: number; isPlaying: boolean }> = [];
      const wavBlob = new Blob([new Uint8Array(makeValidWav(400)).buffer], { type: 'audio/wav' });
      const resolveClipAudio = vi.fn(async (_lectureId: string, posMs: number) => {
        if (posMs >= 805_000) {
          return { blob: wavBlob, startMs: 809_000, durationMs: 22_000 };
        }
        return { blob: wavBlob, startMs: 788_000, durationMs: 21_000 };
      });

      const player = new PcAudioPlayerController(
        (s) => states.push({ positionMs: s.positionMs, durationMs: s.durationMs, isPlaying: s.isPlaying }),
        { resolveClipAudio },
      );

      // Play Clip A at 13:08 (788_000ms)
      expect(await player.seek('lec_clip', 788_000, 900_000)).toBe(true);
      expect(resolveClipAudio).toHaveBeenCalledTimes(1);
      expect(player.getState().isPlaying).toBe(true);
      expect(player.getState().positionMs).toBe(788_000);

      // Advance 4s -> Pause at 13:12 (792_000ms) -> MUST NOT jump back to 00:04 (4_000ms)!
      fakeCtxTimeSec += 4;
      expect(await player.togglePlayPause('lec_clip', 'lec_clip', 900_000)).toBe(true);
      expect(player.getState().isPlaying).toBe(false);
      expect(player.getState().positionMs).toBe(792_000);

      // Resume -> MUST reuse loaded Clip A buffer (no NOT_FOUND, no extra resolveClipAudio) and resume from 13:12!
      expect(await player.togglePlayPause('lec_clip', 'lec_clip', 900_000)).toBe(true);
      expect(player.getState().isPlaying).toBe(true);
      expect(player.getState().positionMs).toBe(792_000);
      expect(resolveClipAudio).toHaveBeenCalledTimes(1);

      // Switch directly to Clip B at 13:29 (809_000ms) -> resolves Clip B cleanly
      expect(await player.seek('lec_clip', 809_000, 900_000)).toBe(true);
      expect(resolveClipAudio).toHaveBeenCalledTimes(2);
      expect(player.getState().positionMs).toBe(809_000);
      expect(player.getState().isPlaying).toBe(true);

      // Security #2 regression: reset() on Sign-Out drops decoded clip from RAM and zeroes clipOffsetMs
      player.reset();
      expect(player.getState().lectureId).toBeNull();
      expect(player.getState().positionMs).toBe(0);
      expect(player.getState().isPlaying).toBe(false);
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('Security #1: blocks Private audio_bookmark clips from AI transmission (fail-closed) and aborts commit if marked Private mid-flight', async () => {
    const timers = createFakeTimerHarness(700_000);
    const notebook = new NotebookStore();
    const lecture = notebook.createLecture('Private Bookmark Isolation');
    const bmPrivate = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;
    const bmToctou = notebook.insertAudioBookmark(lecture.id, 40_000, 60_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;

    const protectedIds = new Set<string>([bmPrivate.block.id]);
    let throwOnPrivacyRead = false;
    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const resolvedEvents: string[] = [];
    const midFlightGate: { resolve?: () => void } = {};

    const completeAudioChunk = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        midFlightGate.resolve = resolve;
      });
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Sensitive private dictation that must never leak to public blocks.',
          ops: [
            { op: 'insert', after_block_id: null, type: 'paragraph', content_md: 'Private part 1', start_ms: 40_000, end_ms: 50_000 },
            { op: 'insert', after_block_id: null, type: 'paragraph', content_md: 'Private part 2', start_ms: 50_000, end_ms: 60_000 },
          ],
        }),
        latencyMs: 15,
      };
    });

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => {
          if (throwOnPrivacyRead) throw new Error('corrupt privacy storage');
          return protectedIds;
        },
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });
    scheduler.observeResolved((ev) => resolvedEvents.push(ev.bookmarkBlockId));

    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmPrivate.block.id,
      lectureId: lecture.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });

    // 1. Private bookmark MUST be skipped by manual retryClip, retryLectureClips, auto online trigger, and Stop drain
    expect(await scheduler.retryClip(lecture.id, bmPrivate.block.id)).toBe(false);
    await scheduler.retryLectureClips(lecture.id);
    scheduler.onNetworkOnline();
    await timers.advance(20_000);
    const drainRes = await scheduler.drainBeforeFinalReview(lecture.id, 12_000);
    expect(drainRes.processed).toBe(0);
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);

    // 2. Fail-closed when privacy reader throws
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmToctou.block.id,
      lectureId: lecture.id,
      startMs: 40_000,
      endMs: 60_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });
    throwOnPrivacyRead = true;
    expect(await scheduler.retryClip(lecture.id, bmToctou.block.id)).toBe(false);
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);
    throwOnPrivacyRead = false;

    // 3. TOCTOU: mark bookmark Private WHILE synthesis is in flight -> MUST NOT commit any public blocks!
    expect(await scheduler.retryClip(lecture.id, bmToctou.block.id)).toBe(true);
    await timers.advance(10);
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);

    protectedIds.add(bmToctou.block.id);
    midFlightGate.resolve?.();
    await timers.advance(100);

    const blocksAfter = notebook.getBlocks(lecture.id);
    expect(blocksAfter.some((b) => b.id === bmToctou.block.id)).toBe(true);
    expect(blocksAfter.some((b) => b.contentMd.includes('Private part'))).toBe(false);
    expect(resolvedEvents).toHaveLength(0);
    scheduler.dispose();
  });

  it('Security #2 + Low: separates Hosted configFingerprint per userScope and purges User A ephemeral WAVs on direct userA -> userB account swap', async () => {
    const fpA = buildAiConfigFingerprint(BASE_SETTINGS, {
      serviceMode: 'hosted',
      cloudBaseUrl: 'https://api.keyleaf.example',
      userScope: 'user_A',
    });
    const fpB = buildAiConfigFingerprint(BASE_SETTINGS, {
      serviceMode: 'hosted',
      cloudBaseUrl: 'https://api.keyleaf.example',
      userScope: 'user_B',
    });
    expect(fpA).not.toBe(fpB);

    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true });
    const link = new BrowserLiveHostLink({
      store,
      audioRecoveryStore: recoveryStore,
    });
    link.start();

    await link.notifyCloudAuthChanged(true, 'user_A');
    const wavA = makeValidWav(600);
    await recoveryStore.saveFailedClip(
      {
        bookmarkBlockId: 'bm_swap_a',
        lectureId: 'lec_a',
        startMs: 5_000,
        endMs: 15_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: Date.now() + 60_000,
        configFingerprintAtFailure: fpA,
        originServiceMode: 'hosted',
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      wavA,
    );
    expect((await recoveryStore.loadClipWav('bm_swap_a'))?.byteLength).toBe(wavA.byteLength);

    // Direct user_A -> user_B account swap purges user_A ephemeral WAV immediately
    await link.notifyCloudAuthChanged(true, 'user_B');
    await Promise.resolve();
    await Promise.resolve();

    recoveryStore.setUserScope('user_A');
    expect(await recoveryStore.loadClipWav('bm_swap_a')).toBeNull();
    link.dispose();
  });

  it('Security #2b: drops in-flight live chunk errors across Sign-Out without writing User A WAV or bookmark into User B / Guest scope', async () => {
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      defaultEndpoint: {
        baseUrl: BASE_SETTINGS.baseUrl,
        liveModel: BASE_SETTINGS.liveModel,
        consolidatorModel: BASE_SETTINGS.consolidatorModel,
        cfAccessClientId: BASE_SETTINGS.cfAccessClientId,
      },
      defaultSecrets: {
        apiKey: BASE_SETTINGS.apiKey,
        cfAccessClientSecret: BASE_SETTINGS.cfAccessClientSecret,
      },
    });
    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true });
    const chunkEmitter: { emit?: (wav: Uint8Array, startMs: number, endMs: number) => void } = {};
    const stopSpy = vi.fn().mockResolvedValue(null);
    const inFlightGate: { reject?: (err: Error) => void } = {};

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(async () => ({
        ok: true,
        latencyMs: 5,
        model: BASE_SETTINGS.liveModel,
      })),
      completeAudioChunk: vi.fn(
        () =>
          new Promise<{ rawContent: string; latencyMs: number }>((_, reject) => {
            inFlightGate.reject = reject;
          }),
      ),
      consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 5 })),
    };

    const link = new BrowserLiveHostLink({
      store,
      aiClient,
      audioRecoveryStore: recoveryStore,
      audioSessionFactory: (callbacks) => {
        chunkEmitter.emit = (wavBytes, startMs, endMs) =>
          callbacks.onSpeechChunk({ wavBytes, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: stopSpy,
        };
      },
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await link.notifyCloudAuthChanged(true, 'user_A');
    await runtime.submit('notebook.saveCourse', {
      title: 'User A Course',
      colorHex: '#2563EB',
      glossaryHint: '',
    });
    const courseId = runtime.read().document.courses[0]!.id;
    await runtime.submit('capture.start', { courseId, title: 'User A Live Lecture' });

    // Emit a live speech chunk for User A that stays in-flight on completeAudioChunk
    chunkEmitter.emit?.(makeValidWav(1000), 0, 10_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(aiClient.completeAudioChunk).toHaveBeenCalledTimes(1);

    // User A signs out while live chunk is still in-flight!
    await link.notifyCloudAuthChanged(false, null);
    expect(stopSpy).toHaveBeenCalled();

    // Now the in-flight chunk rejects with 401 -> MUST NOT write User A WAV or bookmark into Guest scope!
    inFlightGate.reject?.(new PcAiError('auth', 'Session revoked', { status: 401, retryable: false }));
    await new Promise((r) => setTimeout(r, 30));

    expect(recoveryStore.listCachedMeta()).toHaveLength(0);
    expect(link.audioRecovery?.getPendingRecoveryCount()).toBe(0);
    expect(store.getLectures()).toHaveLength(0);
    runtime.dispose();
  });

  it('Security #3: aborts cross-account failure writes across await boundaries and avoids IDB clobber on Web Lock contention', async () => {
    const timers = createFakeTimerHarness(800_000);
    const notebook = new NotebookStore();
    const lectureA = notebook.createLecture('User A Lecture');
    const bmA = notebook.insertAudioBookmark(lectureA.id, 10_000, 30_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const origUpdateMeta = recoveryStore.updateMeta.bind(recoveryStore);
    const updateMetaSpy = vi.spyOn(recoveryStore, 'updateMeta');
    let holdUpdateForBlock: string | null = null;
    const releaseHold: { fn?: () => void } = {};
    updateMetaSpy.mockImplementation(async (blockId, patch) => {
      if (holdUpdateForBlock === blockId && patch.state === 'needs_attention') {
        holdUpdateForBlock = null;
        await new Promise<void>((resolve) => {
          releaseHold.fn = resolve;
        });
      }
      return origUpdateMeta(blockId, patch);
    });

    let lockAvailable = false;
    const completeAudioChunk = vi.fn(async () => {
      throw new PcAiError('auth', 'Invalid API key', { status: 401, retryable: false });
    });

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      acquireLock: async (_name, fn) => {
        if (!lockAvailable) return { acquired: false };
        return { acquired: true, value: await fn() };
      },
      host: {
        getActiveLectureId: () => lectureA.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, autoRecordMeetings: false, saveLocalAudioBackup: false }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    recoveryStore.setUserScope('user_alpha');
    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmA.block.id,
      lectureId: lectureA.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp_a',
      originServiceMode: 'personal',
    });

    // 1. Web Lock contention: Tab 2 MUST NOT write updateMeta to IDB when !locked.acquired!
    updateMetaSpy.mockClear();
    await timers.advance(10_000);
    expect(updateMetaSpy).not.toHaveBeenCalled();
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);

    // 2. Mid-await scope switch inside handleClipAttemptFailure MUST NOT contaminate User B's clips!
    lockAvailable = true;
    holdUpdateForBlock = bmA.block.id;
    await scheduler.retryClip(lectureA.id, bmA.block.id);
    await timers.advance(50);

    // Switch to User B while User A's auth_config failure updateMeta is paused mid-await
    await scheduler.handleUserScopeChange({ nextUserId: 'user_beta', isSignOut: false });
    const lectureB = notebook.createLecture('User B Lecture');
    const bmB = notebook.insertAudioBookmark(lectureB.id, 10_000, 30_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bmB.block.id,
      lectureId: lectureB.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp_b',
      originServiceMode: 'personal',
    });

    // Release User A's paused updateMeta -> User B's clip MUST stay 'queued', never mutated by User A's 401!
    releaseHold.fn?.();
    await timers.advance(50);
    expect(recoveryStore.getCachedMeta(bmB.block.id)?.state).toBe('queued');
    expect(recoveryStore.getCachedMeta(bmB.block.id)?.failureCategory).toBe('network');
    scheduler.dispose();
  });

  it('Security #4: enforces 24h ephemeral WAV TTL in open tabs on playback, recovery, and when saveLocalAudioBackup flips false', async () => {
    const timers = createFakeTimerHarness(900_000);
    const notebook = new NotebookStore();
    const lecture = notebook.createLecture('Open-Tab TTL Enforcement');
    const bm = notebook.insertAudioBookmark(lecture.id, 10_000, 30_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;

    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    let keepLocalAudio = true;
    let online = false;
    const completeAudioChunk = vi.fn();

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts: vi.fn() } as unknown as PcAiClientLike,
      clock: timers.clock,
      isOnline: () => online,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        getProtectedBlockIds: () => new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => ({ summaryStyle: 'auto', customSummaryPrompt: '', finalReviewDepth: 'standard', capturePace: 'balanced', micSensitivity: 75, autoRecordMeetings: false, saveLocalAudioBackup: keepLocalAudio }),
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => false,
        getServiceFingerprintContext: () => ({ serviceMode: 'personal', cloudBaseUrl: '' }),
        getHostedBridge: () => null,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => keepLocalAudio,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
      },
    });

    const netErr = classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true }));
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bm.block.id,
      lectureId: lecture.id,
      startMs: 10_000,
      endMs: 30_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });

    // Advance open tab clock by 25h (still within 7d backup TTL while keepLocalAudio=true)
    await timers.advance(AUDIO_RECOVERY_EPHEMERAL_TTL_MS + 60_000);
    expect(await scheduler.loadClipAudioForPlayback(lecture.id, 15_000)).not.toBeNull();

    // Flip saveLocalAudioBackup -> false: open-tab playback & sweep immediately purge >24h ephemeral WAV!
    keepLocalAudio = false;
    expect(await scheduler.loadClipAudioForPlayback(lecture.id, 15_000)).toBeNull();
    expect(await recoveryStore.loadClipWav(bm.block.id)).toBeNull();
    expect(recoveryStore.getCachedMeta(bm.block.id)?.state).toBe('audio_unavailable');
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);

    // Also verify retryClip() / resolveAudioWav() on an open-tab >24h expired clip purges WAV with 0 AI calls!
    const bm2 = notebook.insertAudioBookmark(lecture.id, 40_000, 60_000)[0] as Extract<
      BlockDelta,
      { type: 'insert' }
    >;
    await scheduler.recordDroppedChunk({
      bookmarkBlockId: bm2.block.id,
      lectureId: lecture.id,
      startMs: 40_000,
      endMs: 60_000,
      wavBytes: makeValidWav(800),
      classified: netErr,
      configFingerprint: 'fp',
      originServiceMode: 'personal',
    });
    await timers.advance(AUDIO_RECOVERY_EPHEMERAL_TTL_MS + 60_000);
    online = true;
    await scheduler.retryClip(lecture.id, bm2.block.id);
    await timers.advance(50);
    expect(completeAudioChunk).toHaveBeenCalledTimes(0);
    expect(await recoveryStore.loadClipWav(bm2.block.id)).toBeNull();
    expect(recoveryStore.getCachedMeta(bm2.block.id)?.state).toBe('audio_unavailable');
    scheduler.dispose();
  });
});

describe('Audio-Recovery Semantic Dedup & Safety Hardening (Tier 2)', () => {
  const DEFAULT_PREFS = {
    summaryStyle: 'auto' as const,
    customSummaryPrompt: '',
    finalReviewDepth: 'standard' as const,
    capturePace: 'balanced' as const,
    micSensitivity: 75,
    noiseSuppression: true,
    autoRecordMeetings: false,
    saveLocalAudioBackup: false,
  };

  type HostedSynthOutput = Omit<
    Awaited<ReturnType<HostedSynthesisBridge['synthesizeAudioChunk']>>,
    'visualCues'
  > & {
    visualCues?: Awaited<ReturnType<HostedSynthesisBridge['synthesizeAudioChunk']>>['visualCues'];
  };

  function hostedResp(verbatimTranscript: string, deltas: BlockDelta[]): HostedSynthOutput {
    return {
      verbatimTranscript,
      deltas,
      model: 'gemini-3.1-flash-lite',
      skippedLockedBlockIds: [],
      fallbackModelUsed: null,
    };
  }

  function createRecoveryHarness(params: {
    blocks: NoteBlock[];
    canonicalBlocks?: NoteBlock[];
    protectedIds?: () => ReadonlySet<string>;
    synthesizeImpl?: (
      input: Parameters<HostedSynthesisBridge['synthesizeAudioChunk']>[0],
    ) => Promise<HostedSynthOutput>;
    completeAudioChunk?: PcAiClientLike['completeAudioChunk'];
    onManualSilenceNotice?: (lectureId: string, startMs: number) => void;
    hosted?: boolean;
  }) {
    const isHosted = params.hosted ?? true;
    const timers = createFakeTimerHarness();
    const notebook = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      seedDemo: false,
      clock: timers.clock,
    });
    const course = notebook.saveCourse({ title: 'Networking', colorHex: '#2563eb' });
    const lecture = notebook.createLecture(course.id, 'Routing Protocols');
    notebook.setBlocks(
      lecture.id,
      params.blocks.map((b) => ({ ...b, lectureId: lecture.id })),
    );
    const canonicalForLecture = params.canonicalBlocks?.map((b) => ({ ...b, lectureId: lecture.id }));
    const recoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: timers.clock });
    const hostedBridge = isHosted
      ? ({
          synthesizeAudioChunk: vi.fn(async (input) => ({
            visualCues: [],
            ...(await params.synthesizeImpl!(input)),
          })),
        } as unknown as HostedSynthesisBridge)
      : null;

    const scheduler = new AudioRecoveryScheduler({
      store: recoveryStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: params.completeAudioChunk ?? vi.fn(),
        consolidateDrafts: vi.fn(),
      } as unknown as PcAiClientLike,
      clock: timers.clock,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      sleep: timers.sleep,
      host: {
        getActiveLectureId: () => lecture.id,
        getCaptureState: () => 'IDLE',
        isLivePipelineBusy: () => false,
        hasLecture: () => true,
        getLectureGlossary: () => '',
        getBlocks: (id) => notebook.getBlocks(id),
        ...(canonicalForLecture ? { getCanonicalBlocks: () => canonicalForLecture } : {}),
        getProtectedBlockIds: () => params.protectedIds?.() ?? new Set(),
        getInternalSettings: () => BASE_SETTINGS,
        getCapturePreferences: () => DEFAULT_PREFS,
        getNextRevision: () => notebook.getRevision() + 1,
        isHostedModeActive: () => isHosted,
        getServiceFingerprintContext: () => ({
          serviceMode: isHosted ? 'hosted' : 'personal',
          cloudBaseUrl: isHosted ? 'https://api.example' : '',
        }),
        getHostedBridge: () => hostedBridge,
        classifyError: classifyPipelineError,
        shouldKeepLocalAudio: () => false,
        commitBlockDeltas: (id, deltas) => notebook.applyBlockDeltas(id, deltas),
        deleteBookmarkBlock: (id, blockId) => notebook.applyUserDeleteBlock(id, blockId).length > 0,
        onManualSilenceNotice: params.onManualSilenceNotice,
      },
    });
    return { timers, notebook, lecture, recoveryStore, hostedBridge: hostedBridge!, scheduler };
  }

  async function enqueueClip(
    harness: ReturnType<typeof createRecoveryHarness>,
    bookmarkBlockId: string,
    startMs: number,
    endMs: number,
    originServiceMode: 'hosted' | 'personal' = 'hosted',
  ): Promise<void> {
    await harness.scheduler.recordDroppedChunk({
      bookmarkBlockId,
      lectureId: harness.lecture.id,
      startMs,
      endMs,
      wavBytes: makeValidWav(800),
      classified: classifyPipelineError(new PcAiError('network', 'Offline', { retryable: true })),
      configFingerprint: 'fp',
      originServiceMode,
    });
  }

  async function enqueueAndRetryClip(
    harness: ReturnType<typeof createRecoveryHarness>,
    bookmarkBlockId: string,
    startMs: number,
    endMs: number,
    originServiceMode: 'hosted' | 'personal' = 'hosted',
  ): Promise<void> {
    await enqueueClip(harness, bookmarkBlockId, startMs, endMs, originServiceMode);
    await harness.scheduler.retryClip(harness.lecture.id, bookmarkBlockId);
    await harness.timers.advance(50);
  }

  it('[RC1] prevents following h2 from blinding body dedup to preceding blocks while preserving cross-chapter isolation', async () => {
    const manualNotices: number[] = [];
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_curr', 'A', 'h2', 'Cấu hình tuyến tĩnh', 0, 10_000),
        makeBlock(
          'blk_c',
          'B',
          'bullet',
          '- Khi cấu hình định tuyến tĩnh cần chỉ rõ Subnet Mask, Next-hop IP và Exit Interface trên router.',
          60_000,
          90_000,
        ),
        makeBlock('bm_m', 'C', 'audio_bookmark', 'Audio clip m', 100_000, 120_000),
        makeBlock('h2_next', 'D', 'h2', 'Quy trình quản trị định tuyến tĩnh', 130_000, 140_000),
        makeBlock(
          'blk_next_ch',
          'E',
          'bullet',
          '- Định kỳ kiểm tra nhật ký kiểm toán định tuyến hàng quý tại trung tâm vận hành mạng.',
          145_000,
          170_000,
        ),
      ],
      onManualSilenceNotice: (_lecId, startMs) => manualNotices.push(startMs),
      synthesizeImpl: async () =>
        hostedResp(
          'Nhắc lại Subnet Mask, Next-hop IP, Exit Interface và nhật ký kiểm toán định tuyến.',
          [
            {
              type: 'insert',
              afterBlockId: null,
              block: makeBlock(
                'dup_of_c',
                '',
                'bullet',
                '- Khi cấu hình định tuyến tĩnh cần chỉ rõ Subnet Mask, Next-hop IP và Exit Interface trên router.',
                102_000,
                110_000,
              ),
            },
            {
              type: 'insert',
              afterBlockId: null,
              block: makeBlock(
                'cross_ch',
                '',
                'bullet',
                '- Định kỳ kiểm tra nhật ký kiểm toán định tuyến hàng quý tại trung tâm vận hành mạng.',
                110_000,
                118_000,
              ),
            },
            {
              type: 'insert',
              afterBlockId: null,
              block: makeBlock('dup_h2_next', '', 'h2', 'Quy trình quản trị định tuyến tĩnh', 118_000, 120_000),
            },
          ],
        ),
    });

    await enqueueAndRetryClip(harness, 'bm_m', 100_000, 120_000);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    expect(active.filter((b) => b.contentMd.includes('Exit Interface'))).toHaveLength(1);
    expect(active.filter((b) => b.contentMd.includes('nhật ký kiểm toán định tuyến'))).toHaveLength(2);
    expect(active.filter((b) => b.type === 'h2' && b.contentMd.includes('Quy trình quản trị'))).toHaveLength(1);
    expect(manualNotices).toHaveLength(0);
    harness.scheduler.dispose();
  });

  it('[RC2] sequentially recovers D1 iV->j->k->l in Hosted mode into 2 lossless blocks via neighbor merge without silence notices', async () => {
    const d1Texts: Record<string, { md: string; transcript: string }> = {
      bm_iV: {
        md: 'Khi gửi gói tin, hệ thống thực hiện so khớp địa chỉ đích với lớp mạng cục bộ:\n  - Nếu cùng **Subnet**, gói tin được chuyển tiếp trực tiếp (layer 2).\n  - Nếu khác **Subnet**, gói tin bắt buộc phải đi qua **Default Gateway** (router) để định tuyến sang phân đoạn mạng khác.',
        transcript: 'Khi gửi gói tin so khớp lớp mạng cục bộ cùng subnet layer 2 khác subnet qua default gateway.',
      },
      bm_j: {
        md: 'Cơ chế xử lý khi khác **Subnet**:\n  - Nếu đích đến nằm ngoài phân đoạn mạng, hệ thống gửi toàn bộ gói tin tới **Default Gateway**.\n  - Địa chỉ này chính là IP trên cổng kết nối trực tiếp của **Router** với mạng nội bộ.',
        transcript: 'Khác subnet gửi tới default gateway là IP trên cổng router nối mạng nội bộ.',
      },
      bm_k: {
        md: 'Yêu cầu cấu hình **Default Gateway**:\n  - Phải có địa chỉ IP nằm trong dải mạng cục bộ (cùng subnet).\n  - Là đích đến trung gian để thiết bị thực hiện forward gói tin ra ngoài mạng nội bộ.',
        transcript: 'Default gateway phải có IP nằm trong dải mạng cục bộ để forward gói tin.',
      },
      bm_l: {
        md: 'Điều kiện cần để định tuyến qua **Default Gateway**:\n  - Địa chỉ IP cấu hình cho **Default Gateway** phải nằm trong cùng dải mạng với thiết bị.\n  - Nếu IP của **Gateway** sai hoặc khác **Subnet**, thiết bị không thể xác định được đường đi để forward gói tin ra ngoài.',
        transcript: 'Nếu IP gateway sai hoặc khác subnet thì không thể forward gói tin ra ngoài.',
      },
    };
    const callOrder = ['bm_iV', 'bm_j', 'bm_k', 'bm_l'];
    let callIdx = 0;
    const manualNotices: number[] = [];
    const resolvedEvents: Array<{
      bookmarkBlockId: string;
      insertedCount: number;
      updatedCount: number;
      verbatimTranscript?: string;
      outcome: string;
    }> = [];

    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_gw', 'A', 'h2', 'Default Gateway', 1_700_000, 1_710_000),
        makeBlock('bm_iV', 'B', 'audio_bookmark', 'clip iV', 1_736_000, 1_756_000),
        makeBlock('bm_j', 'C', 'audio_bookmark', 'clip j', 1_756_000, 1_776_000),
        makeBlock('bm_k', 'D', 'audio_bookmark', 'clip k', 1_776_000, 1_798_000),
        makeBlock('bm_l', 'E', 'audio_bookmark', 'clip l', 1_798_000, 1_822_000),
      ],
      onManualSilenceNotice: (_lecId, startMs) => manualNotices.push(startMs),
      synthesizeImpl: async (input) => {
        const key = callOrder[callIdx++]!;
        const entry = d1Texts[key]!;
        return hostedResp(entry.transcript, [
          {
            type: 'insert',
            afterBlockId: null,
            block: makeBlock(`srv_${key}`, '', 'bullet', entry.md, input.startMs, input.endMs),
          },
        ]);
      },
    });

    harness.scheduler.observeResolved((ev) => {
      resolvedEvents.push({
        bookmarkBlockId: ev.bookmarkBlockId,
        insertedCount: ev.insertedBlocks.length,
        updatedCount: ev.updatedBlocks?.length ?? 0,
        verbatimTranscript: ev.verbatimTranscript,
        outcome: ev.outcome,
      });
    });

    for (const [id, s, e] of [
      ['bm_iV', 1_736_000, 1_756_000],
      ['bm_j', 1_756_000, 1_776_000],
      ['bm_k', 1_776_000, 1_798_000],
      ['bm_l', 1_798_000, 1_822_000],
    ] as const) {
      await enqueueAndRetryClip(harness, id, s, e);
    }

    const activeBullets = harness.notebook
      .getBlocks(harness.lecture.id)
      .filter((b) => b.status !== 'retracted' && b.type === 'bullet');
    expect(activeBullets).toHaveLength(2);
    const fullText = activeBullets.map((b) => b.contentMd).join('\n');
    expect(fullText).toContain('layer 2');
    expect(fullText).toContain('**Router**');
    expect(fullText).toContain('không thể');
    expect(activeBullets[0]!.audioEndMs).toBeGreaterThanOrEqual(activeBullets[0]!.audioStartMs);
    expect(activeBullets[1]!.audioEndMs).toBeGreaterThanOrEqual(activeBullets[1]!.audioStartMs);
    expect(manualNotices).toHaveLength(0);
    expect(resolvedEvents.map((e) => e.outcome)).toEqual(['spliced', 'spliced', 'spliced', 'spliced']);
    expect(resolvedEvents[1]!.insertedCount).toBe(0);
    expect(resolvedEvents[1]!.updatedCount).toBe(1);
    expect(resolvedEvents[1]!.verbatimTranscript).toContain('router');
    harness.scheduler.dispose();
  });

  it('[RC2 BYOK] labels mutable preceding blocks as b1..b4, read-only as roN locked, and resolves update_block and append_lines', async () => {
    const initBlocks = [
      makeBlock('h1_a', 'A', 'h1', 'Mạng máy tính', 0, 5_000),
      makeBlock('p_locked', 'B', 'bullet', '- Ghi chú khóa sẵn của người dùng.', 10_000, 20_000, 'user_locked'),
      makeBlock(
        'p_mut',
        'C',
        'bullet',
        'Yêu cầu **Default Gateway**:\n  - Phải có địa chỉ IP nằm cùng subnet nội bộ.',
        30_000,
        50_000,
      ),
      makeBlock('bm_1', 'D', 'audio_bookmark', 'clip 1', 55_000, 75_000),
      makeBlock('bm_2', 'E', 'audio_bookmark', 'clip 2', 75_000, 95_000),
      makeBlock('p_after', 'F', 'paragraph', 'Đoạn tiếp theo sau gap.', 100_000, 120_000),
    ];

    const byokCtx = buildBackfillUserContext({
      neighbors: selectBackfillNeighbors(initBlocks, 'bm_1'),
      startMs: 55_000,
      endMs: 75_000,
    });
    expect(byokCtx).toContain('[b1 bullet]');
    expect(byokCtx).toContain('[ro1 h1 locked]');
    expect(byokCtx).toContain('[ro2 bullet locked]');
    expect(byokCtx).not.toContain('[p1 ');

    const manualNotices: number[] = [];
    let callCount = 0;
    const harness = createRecoveryHarness({
      hosted: false,
      blocks: initBlocks,
      onManualSilenceNotice: (_l, s) => manualNotices.push(s),
      completeAudioChunk: vi.fn(async () => {
        callCount += 1;
        const payload =
          callCount === 1
            ? {
                verbatim_heard: 'Gateway chuyển tiếp gói tin ra ngoài mạng nội bộ.',
                no_lecture_content: false,
                ops: [
                  {
                    op: 'update_block',
                    target_id: 'b1',
                    type: 'bullet',
                    content_md:
                      'Yêu cầu **Default Gateway**:\n  - Phải có địa chỉ IP nằm cùng subnet nội bộ.\n  - Dùng để forward gói tin ra ngoài mạng nội bộ.',
                  },
                ],
              }
            : {
                verbatim_heard: 'Nếu IP sai thì không thể đi ra ngoài.',
                no_lecture_content: false,
                ops: [
                  {
                    op: 'append_lines',
                    target_id: 'b1',
                    appended_md: '  - Nếu IP sai, thiết bị không thể forward gói tin ra ngoài.',
                  },
                ],
              };
        return { rawContent: JSON.stringify(payload), latencyMs: 10 };
      }),
    });

    await enqueueAndRetryClip(harness, 'bm_1', 55_000, 75_000, 'personal');
    await enqueueAndRetryClip(harness, 'bm_2', 75_000, 95_000, 'personal');

    const updatedMut = harness.notebook.getBlocks(harness.lecture.id).find((b) => b.id === 'p_mut')!;
    expect(updatedMut.contentMd).toContain('cùng subnet nội bộ');
    expect(updatedMut.contentMd).toContain('forward gói tin ra ngoài mạng nội bộ');
    expect(updatedMut.contentMd).toContain('không thể forward gói tin ra ngoài');
    expect(updatedMut.audioStartMs).toBe(30_000);
    expect(updatedMut.audioEndMs).toBe(95_000);
    expect(manualNotices).toHaveLength(0);
    harness.scheduler.dispose();
  });

  it('[Blocker 3.2 & 3.3] coalesces rawAiUpdate + rawCandidate on the same target without clobber and pairs Hosted update overflow _p1 / replace', async () => {
    const pPrev = makeBlock(
      'p_prev',
      'B',
      'bullet',
      '- Thiết lập định tuyến tĩnh gồm địa chỉ mạng đích.\n- Sử dụng Subnet Mask chuẩn.',
      20_000,
      40_000,
    );
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Định tuyến', 0, 10_000),
        pPrev,
        makeBlock('bm_1', 'C', 'audio_bookmark', 'clip 1', 45_000, 65_000),
      ],
      synthesizeImpl: async () =>
        hostedResp('Thêm Next-hop IP và Exit Interface, kèm ghi chú lệnh ip route.', [
          {
            type: 'replace',
            retractedBlockId: 'p_prev',
            reason: 'merge',
            replacement: makeBlock(
              'srv_rep',
              'B',
              'bullet',
              '- Thiết lập định tuyến tĩnh gồm địa chỉ mạng đích.\n- Sử dụng Subnet Mask chuẩn.\n- Chỉ định Next-hop IP cho router kế tiếp.',
              999_000,
              60_000,
            ),
          },
          {
            type: 'insert',
            afterBlockId: 'srv_rep',
            block: makeBlock('srv_rep_p1', '', 'paragraph', 'Cú pháp thực hành dùng lệnh `ip route`.', 50_000, 62_000),
          },
          {
            type: 'insert',
            afterBlockId: null,
            block: makeBlock(
              'cand_overlap',
              '',
              'bullet',
              '- Thiết lập định tuyến tĩnh gồm địa chỉ mạng đích.\n- Sử dụng Subnet Mask chuẩn.\n- Hoặc chỉ định Exit Interface trực tiếp.',
              55_000,
              64_000,
            ),
          },
        ]),
    });

    await enqueueAndRetryClip(harness, 'bm_1', 45_000, 65_000);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    const updatedPrev = active.find((b) => b.id === 'p_prev');
    expect(updatedPrev).toBeDefined();
    expect(updatedPrev!.audioStartMs).toBe(20_000);
    expect(updatedPrev!.contentMd).toContain('Next-hop IP');
    expect(updatedPrev!.contentMd).toContain('Exit Interface');
    expect(active.some((b) => b.contentMd.includes('`ip route`'))).toBe(true);
    expect(active.some((b) => b.id === 'bm_1')).toBe(false);
    harness.scheduler.dispose();
  });

  it('[D4] rejects in-place polarity flip on target while rescuing genuinely new lines and pinning audioStartMs', async () => {
    const dijkstraText = '- Thuật toán Dijkstra áp dụng cho đồ thị có trọng số cạnh dương.';
    const flippedDijkstraText = '- Thuật toán Dijkstra không áp dụng cho đồ thị có trọng số cạnh dương.';
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Đường đi ngắn nhất', 0, 10_000),
        makeBlock('p_dijk', 'B', 'bullet', dijkstraText, 30_000, 45_000),
        makeBlock('bm_dijk', 'C', 'audio_bookmark', 'clip', 50_000, 70_000),
      ],
      synthesizeImpl: async () =>
        hostedResp('Bellman-Ford hỗ trợ trọng số âm.', [
          {
            type: 'update',
            block: makeBlock(
              'p_dijk',
              'B',
              'bullet',
              `${flippedDijkstraText}\n- Bellman-Ford xử lý được trọng số âm nhờ lặp giãn cạnh $V - 1$ lần.`,
              999_000,
              68_000,
            ),
          },
        ]),
    });

    await enqueueAndRetryClip(harness, 'bm_dijk', 50_000, 70_000);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    const keptTarget = active.find((b) => b.id === 'p_dijk')!;
    expect(keptTarget.contentMd).toBe(dijkstraText);
    expect(keptTarget.audioStartMs).toBe(30_000);
    const allText = active.map((b) => b.contentMd).join('\n');
    expect(allText).not.toContain('Dijkstra không áp dụng');
    expect(allText).toContain('Bellman-Ford xử lý được trọng số âm');
    harness.scheduler.dispose();

    // Pure polarity-flip update with ZERO new lines and uncovered substantive transcript MUST NOT retract bookmark as silence!
    const pureFlipNotices: number[] = [];
    const pureFlipHarness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Đường đi ngắn nhất', 0, 10_000),
        makeBlock('p_dijk2', 'B', 'bullet', dijkstraText, 30_000, 45_000),
        makeBlock('bm_flip_only', 'C', 'audio_bookmark', 'clip', 50_000, 70_000),
      ],
      onManualSilenceNotice: (_l, s) => pureFlipNotices.push(s),
      synthesizeImpl: async () =>
        hostedResp('Nhắc kỹ điều kiện giới hạn Bellman-Ford xử lý trọng số âm trên đồ thị có hướng.', [
          {
            type: 'update',
            block: makeBlock('p_dijk2', 'B', 'bullet', flippedDijkstraText, 30_000, 68_000),
          },
        ]),
    });
    await enqueueAndRetryClip(pureFlipHarness, 'bm_flip_only', 50_000, 70_000);
    const flipActive = pureFlipHarness.notebook.getBlocks(pureFlipHarness.lecture.id);
    expect(flipActive.find((b) => b.id === 'p_dijk2')?.contentMd).toBe(dijkstraText);
    expect(flipActive.some((b) => b.id === 'bm_flip_only')).toBe(true);
    expect(pureFlipNotices).toHaveLength(0);
    expect(pureFlipHarness.recoveryStore.getCachedMeta('bm_flip_only')?.state).toBe('queued');
    expect(pureFlipHarness.recoveryStore.getCachedMeta('bm_flip_only')?.totalAttemptCount).toBe(1);
    pureFlipHarness.scheduler.dispose();
  });

  it('[D5] rescues newly added lines from stale update even when rawCandidates is non-empty if target becomes user_locked mid-flight', async () => {
    let releaseSynth!: () => void;
    const synthGate = new Promise<void>((resolve) => {
      releaseSynth = resolve;
    });
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'OSPF', 0, 10_000),
        makeBlock('p_target', 'B', 'bullet', '- Giao thức OSPF chạy thuật toán Dijkstra tìm đường ngắn nhất.', 20_000, 40_000),
        makeBlock('bm_d5', 'C', 'audio_bookmark', 'clip', 45_000, 65_000),
      ],
      synthesizeImpl: async () => {
        await synthGate;
        return hostedResp('OSPF phân vùng Area 0 và dùng gói Hello.', [
          {
            type: 'update',
            block: makeBlock(
              'p_target',
              'B',
              'bullet',
              '- Giao thức OSPF chạy thuật toán Dijkstra tìm đường ngắn nhất.\n- Mọi vùng OSPF phải kết nối trực tiếp về xương sống Area 0.',
              20_000,
              60_000,
            ),
          },
          {
            type: 'insert',
            afterBlockId: null,
            block: makeBlock('ins_1', '', 'bullet', '- Router gửi bản tin Hello định kỳ mỗi 10 giây.', 60_000, 65_000),
          },
        ]);
      },
    });

    await enqueueClip(harness, 'bm_d5', 45_000, 65_000);
    const retryPromise = harness.scheduler.retryClip(harness.lecture.id, 'bm_d5');
    await harness.timers.advance(10);

    harness.notebook.applyUserEditBlock({
      lectureId: harness.lecture.id,
      blockId: 'p_target',
      contentMd: '- Giao thức OSPF chạy thuật toán Dijkstra (ghi chú riêng của tôi).',
    });
    releaseSynth();
    await retryPromise;
    await harness.timers.advance(50);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    const lockedTarget = active.find((b) => b.id === 'p_target')!;
    expect(lockedTarget.status).toBe('user_locked');
    expect(lockedTarget.contentMd).toBe('- Giao thức OSPF chạy thuật toán Dijkstra (ghi chú riêng của tôi).');
    const allText = active.map((b) => b.contentMd).join('\n');
    expect(allText).toContain('Area 0');
    expect(allText).toContain('bản tin Hello định kỳ mỗi 10 giây');
    harness.scheduler.dispose();
  });

  it('[P1 + #421 + #422] quarantines mid-flight Private update + _p1 overflow with zero spillover and re-queues via retryable error even when transcript is empty', async () => {
    const privateSet = new Set<string>();
    let releaseSynth!: () => void;
    const synthGate = new Promise<void>((resolve) => {
      releaseSynth = resolve;
    });
    const manualNotices: number[] = [];
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Chương 1', 0, 10_000),
        makeBlock('p_secret_later', 'B', 'bullet', '- Ghi chú ban đầu sẽ được chuyển sang riêng tư.', 20_000, 40_000),
        makeBlock('bm_p1', 'C', 'audio_bookmark', 'clip', 45_000, 65_000),
      ],
      protectedIds: () => privateSet,
      onManualSilenceNotice: (_l, s) => manualNotices.push(s),
      synthesizeImpl: async () => {
        await synthGate;
        return hostedResp('', [
          {
            type: 'update',
            block: makeBlock('p_secret_later', 'B', 'bullet', '- Diễn đạt lại nội dung bí mật PRIVATE_EXFIL_LINE_1.', 20_000, 60_000),
          },
          {
            type: 'insert',
            afterBlockId: 'p_secret_later',
            block: makeBlock('p_secret_later_p1', '', 'paragraph', 'PRIVATE_EXFIL_OVERFLOW_P1', 50_000, 62_000),
          },
        ]);
      },
    });

    await enqueueClip(harness, 'bm_p1', 45_000, 65_000);
    const retryPromise = harness.scheduler.retryClip(harness.lecture.id, 'bm_p1');
    await harness.timers.advance(10);

    privateSet.add('p_secret_later');
    releaseSynth();
    await retryPromise;
    await harness.timers.advance(50);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    const allText = active.map((b) => b.contentMd).join('\n');
    expect(allText).not.toContain('PRIVATE_EXFIL_LINE_1');
    expect(allText).not.toContain('PRIVATE_EXFIL_OVERFLOW_P1');
    expect(active.some((b) => b.id === 'bm_p1')).toBe(true);
    expect(manualNotices).toHaveLength(0);
    const meta = harness.recoveryStore.getCachedMeta('bm_p1');
    expect(meta?.state).toBe('queued');
    expect(meta?.totalAttemptCount).toBe(1);
    expect(meta?.nextAutoRetryAtMs).not.toBeNull();
    harness.scheduler.dispose();
  });

  it('[#418 2.3 + #422] re-queues instead of retracting bookmark as silence when rogue-only update is rejected with substantive transcript', async () => {
    const manualNotices: number[] = [];
    const harness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'TCP', 0, 10_000),
        makeBlock('p_prev', 'B', 'paragraph', 'Nội dung mạng căn bản về TCP.', 20_000, 40_000),
        makeBlock('bm_rogue', 'C', 'audio_bookmark', 'clip', 45_000, 65_000),
      ],
      onManualSilenceNotice: (_l, s) => manualNotices.push(s),
      synthesizeImpl: async () =>
        hostedResp('Đây là đoạn giải thích chi tiết cơ chế kiểm soát tắc nghẽn TCP.', [
          {
            type: 'update',
            block: makeBlock('p_prev', 'B', 'paragraph', 'ROGUE MUTATION COMPLETELY UNRELATED', 20_000, 60_000),
          },
        ]),
    });

    await enqueueAndRetryClip(harness, 'bm_rogue', 45_000, 65_000);

    const active = harness.notebook.getBlocks(harness.lecture.id).filter((b) => b.status !== 'retracted');
    expect(active.find((b) => b.id === 'p_prev')?.contentMd).toBe('Nội dung mạng căn bản về TCP.');
    expect(active.some((b) => b.id === 'bm_rogue')).toBe(true);
    expect(manualNotices).toHaveLength(0);
    expect(harness.recoveryStore.getCachedMeta('bm_rogue')?.state).toBe('queued');
    harness.scheduler.dispose();
  });

  it('[P2] aborts fail-closed with 0 AI calls when getProtectedBlockIds throws in synthesizeBackfillClip and 0 commits when it throws mid-flight', async () => {
    let calls = 0;
    const preAiHarness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Bảo mật', 0, 10_000),
        makeBlock('p_prev', 'B', 'paragraph', 'Kiểm soát truy cập.', 20_000, 40_000),
        makeBlock('bm_p2_pre', 'C', 'audio_bookmark', 'clip', 45_000, 65_000),
      ],
      protectedIds: () => {
        calls += 1;
        if (calls >= 4) throw new Error('Privacy store unavailable before AI');
        return new Set();
      },
      synthesizeImpl: async () => hostedResp('SHOULD NOT BE CALLED', []),
    });
    await enqueueAndRetryClip(preAiHarness, 'bm_p2_pre', 45_000, 65_000);
    expect(preAiHarness.hostedBridge.synthesizeAudioChunk).toHaveBeenCalledTimes(0);
    expect(preAiHarness.recoveryStore.getCachedMeta('bm_p2_pre')?.totalAttemptCount).toBe(0);
    expect(preAiHarness.notebook.getBlocks(preAiHarness.lecture.id).some((b) => b.id === 'bm_p2_pre')).toBe(true);
    preAiHarness.scheduler.dispose();

    let throwPrivacy = false;
    const midHarness = createRecoveryHarness({
      blocks: [
        makeBlock('h2_1', 'A', 'h2', 'Bảo mật', 0, 10_000),
        makeBlock('p_prev', 'B', 'paragraph', 'Kiểm soát truy cập.', 20_000, 40_000),
        makeBlock('bm_p2', 'C', 'audio_bookmark', 'clip', 45_000, 65_000),
      ],
      protectedIds: () => {
        if (throwPrivacy) throw new Error('Privacy store unavailable');
        return new Set();
      },
      synthesizeImpl: async () => {
        throwPrivacy = true;
        return hostedResp('Nội dung mới không được commit khi privacy read lỗi.', [
          {
            type: 'insert',
            afterBlockId: null,
            block: makeBlock('srv_p2', '', 'paragraph', 'SHOULD NOT COMMIT', 45_000, 65_000),
          },
        ]);
      },
    });

    await enqueueAndRetryClip(midHarness, 'bm_p2', 45_000, 65_000);
    expect(midHarness.hostedBridge.synthesizeAudioChunk).toHaveBeenCalledTimes(1);
    const active = midHarness.notebook.getBlocks(midHarness.lecture.id).filter((b) => b.status !== 'retracted');
    expect(active.some((b) => b.contentMd.includes('SHOULD NOT COMMIT'))).toBe(false);
    expect(active.some((b) => b.id === 'bm_p2')).toBe(true);
    midHarness.scheduler.dispose();
  });

  it('[P3] fences draft Private blocks during buildPositionalSpliceDeltas bounded and last-resort rebalance', () => {
    const blocks: NoteBlock[] = [
      makeBlock('priv_left', 'a0000000', 'paragraph', 'Private draft left', 1_000, 2_000, 'draft'),
      makeBlock('bm_tight', 'a0000001', 'audio_bookmark', 'clip', 3_000, 4_000, 'draft'),
      makeBlock('priv_right', 'a0000002', 'paragraph', 'Private draft right', 5_000, 6_000, 'draft'),
    ];
    const splice = buildPositionalSpliceDeltas({
      allBlocks: blocks,
      bookmarkBlockId: 'bm_tight',
      candidates: [
        { type: 'paragraph', contentMd: 'Candidate 1', codeLang: null, calloutKind: null, audioStartMs: 3_000, audioEndMs: 3_500, status: 'stable' },
        { type: 'paragraph', contentMd: 'Candidate 2', codeLang: null, calloutKind: null, audioStartMs: 3_500, audioEndMs: 4_000, status: 'stable' },
      ],
      lectureId: 'lec_1',
      nextRevision: 5,
      nowMs: 100_000,
      maxKeyLength: 8,
      protectedBlockIds: new Set(['priv_left', 'priv_right']),
    });

    expect(splice.aborted).toBe(false);
    const touchedIds = splice.deltas
      .filter((d): d is Extract<BlockDelta, { type: 'update' }> => d.type === 'update')
      .map((d) => d.block.id);
    expect(touchedIds).not.toContain('priv_left');
    expect(touchedIds).not.toContain('priv_right');
  });

  it('aborts neighborUpdates when bookmark is deleted mid-flight, preserves user_locked bookmark with bookmarkRetracted=false, and stubs screen_capture snippets', async () => {
    const captureBlock: NoteBlock = {
      ...makeBlock(
        'cap_1',
        'B',
        'code',
        JSON.stringify({ assetId: 'cap1', title: 'Routing Topology', ocrSummary: 'R1 -> R2', rawData: 'SECRET_OCR_JSON' }),
        10_000,
        15_000,
      ),
      codeLang: 'screen_capture',
    };
    const capNeighbors = selectBackfillNeighbors(
      [makeBlock('h2_cap', 'A', 'h2', 'Slide', 0, 5_000), captureBlock, makeBlock('bm_cap', 'C', 'audio_bookmark', 'clip', 20_000, 30_000)],
      'bm_cap',
    );
    expect(capNeighbors.mutablePrecedingIds.has('cap_1')).toBe(false);
    const capHint = buildHostedBackfillTranscriptHint(capNeighbors, 20_000, 30_000);
    const capByok = buildBackfillUserContext({ neighbors: capNeighbors, startMs: 20_000, endMs: 30_000 });
    expect(capHint).toContain('<visual preserved (screen_capture):');
    expect(capHint).not.toContain('SECRET_OCR_JSON');
    expect(capByok).toContain('<visual preserved (screen_capture):');
    expect(capByok).not.toContain('SECRET_OCR_JSON');

    let releaseDel!: () => void;
    const delGate = new Promise<void>((resolve) => {
      releaseDel = resolve;
    });
    const staticRouteBase = '- Định tuyến tĩnh do quản trị viên nhập thủ công.';
    const staticRouteExtended = `${staticRouteBase}\n- Phù hợp mạng nhỏ ít thay đổi.`;
    const delHarness = createRecoveryHarness({
      blocks: [
        makeBlock('p_prev', 'B', 'bullet', staticRouteBase, 10_000, 20_000),
        makeBlock('bm_del', 'C', 'audio_bookmark', 'clip', 25_000, 35_000),
      ],
      synthesizeImpl: async () => {
        await delGate;
        return hostedResp('Thêm thông tin quản trị.', [
          { type: 'update', block: makeBlock('p_prev', 'B', 'bullet', staticRouteExtended, 10_000, 35_000) },
        ]);
      },
    });
    await enqueueClip(delHarness, 'bm_del', 25_000, 35_000);
    const delRetry = delHarness.scheduler.retryClip(delHarness.lecture.id, 'bm_del');
    await delHarness.timers.advance(10);
    delHarness.notebook.applyUserDeleteBlock(delHarness.lecture.id, 'bm_del');
    releaseDel();
    await delRetry;
    await delHarness.timers.advance(50);
    expect(delHarness.notebook.getBlocks(delHarness.lecture.id).find((b) => b.id === 'p_prev')?.contentMd).toBe(staticRouteBase);
    delHarness.scheduler.dispose();

    const lockedEvents: Array<{ bookmarkRetracted?: boolean; updatedCount: number }> = [];
    const lockHarness = createRecoveryHarness({
      blocks: [
        makeBlock('p_prev', 'B', 'bullet', staticRouteBase, 10_000, 20_000),
        makeBlock('bm_locked', 'C', 'audio_bookmark', 'clip', 25_000, 35_000, 'user_locked'),
      ],
      synthesizeImpl: async () =>
        hostedResp('Phù hợp mạng nhỏ ít thay đổi.', [
          { type: 'update', block: makeBlock('p_prev', 'B', 'bullet', staticRouteExtended, 10_000, 35_000) },
        ]),
    });
    lockHarness.scheduler.observeResolved((ev) => {
      lockedEvents.push({ bookmarkRetracted: ev.bookmarkRetracted, updatedCount: ev.updatedBlocks?.length ?? 0 });
    });
    await enqueueAndRetryClip(lockHarness, 'bm_locked', 25_000, 35_000);
    const afterLock = lockHarness.notebook.getBlocks(lockHarness.lecture.id);
    expect(afterLock.some((b) => b.id === 'bm_locked' && b.status === 'user_locked')).toBe(true);
    expect(afterLock.find((b) => b.id === 'p_prev')?.contentMd).toContain('Phù hợp mạng nhỏ ít thay đổi');
    expect(lockedEvents).toEqual([{ bookmarkRetracted: false, updatedCount: 1 }]);
    lockHarness.scheduler.dispose();
  });

  it('[Review #427/#428] preserves user_locked bookmark on silence, prefers canonicalBlocks in compressed commit, keeps multiple same-target updates, and drops ignored non-mutable _p1 overflow', async () => {
    const silenceEvents: Array<{ outcome: string; bookmarkRetracted?: boolean }> = [];
    const silenceHarness = createRecoveryHarness({
      blocks: [makeBlock('bm_sil_locked', 'B', 'audio_bookmark', 'clip', 10_000, 20_000, 'user_locked')],
      synthesizeImpl: async () => hostedResp('', []),
    });
    silenceHarness.scheduler.observeResolved((ev) => {
      silenceEvents.push({ outcome: ev.outcome, bookmarkRetracted: ev.bookmarkRetracted });
    });
    await enqueueAndRetryClip(silenceHarness, 'bm_sil_locked', 10_000, 20_000);
    expect(silenceHarness.notebook.getBlocks(silenceHarness.lecture.id).some((b) => b.id === 'bm_sil_locked')).toBe(true);
    expect(silenceEvents).toEqual([{ outcome: 'retracted_silence', bookmarkRetracted: false }]);
    silenceHarness.scheduler.dispose();

    const multiUpdHarness = createRecoveryHarness({
      blocks: [
        makeBlock('p_locked', 'A', 'bullet', '- Ghi chú đã khóa sẵn.', 5_000, 10_000, 'user_locked'),
        makeBlock('p_mut', 'B', 'bullet', '- Thiết lập định tuyến tĩnh trên router.', 10_000, 20_000),
        makeBlock('bm_multi', 'C', 'audio_bookmark', 'clip', 25_000, 45_000),
      ],
      synthesizeImpl: async () =>
        hostedResp('Thêm Next-hop IP và Exit Interface.', [
          { type: 'update', block: makeBlock('p_locked', 'A', 'bullet', 'ROGUE LOCKED EDIT', 5_000, 10_000) },
          { type: 'insert', afterBlockId: 'p_locked', block: makeBlock('p_locked_p1', '', 'paragraph', 'LEAKED_OVERFLOW_FROM_LOCKED', 25_000, 35_000) },
          {
            type: 'update',
            block: makeBlock('p_mut', 'B', 'bullet', '- Thiết lập định tuyến tĩnh trên router.\n- Chỉ định Next-hop IP cho chặng kế tiếp.', 10_000, 35_000),
          },
          { type: 'insert', afterBlockId: 'p_mut', block: makeBlock('p_mut_p1', '', 'paragraph', 'Ghi chú bổ sung cú pháp ip route.', 30_000, 40_000) },
          {
            type: 'update',
            block: makeBlock(
              'p_mut',
              'B',
              'bullet',
              '- Thiết lập định tuyến tĩnh trên router.\n- Chỉ định Next-hop IP cho chặng kế tiếp.\n- Hoặc chỉ định cổng ra Exit Interface.',
              10_000,
              44_000,
            ),
          },
        ]),
    });
    await enqueueAndRetryClip(multiUpdHarness, 'bm_multi', 25_000, 45_000);
    const multiActive = multiUpdHarness.notebook.getBlocks(multiUpdHarness.lecture.id);
    const multiAllText = multiActive.map((b) => b.contentMd).join('\n');
    expect(multiAllText).not.toContain('LEAKED_OVERFLOW_FROM_LOCKED');
    expect(multiActive.find((b) => b.id === 'p_mut')?.contentMd).toContain('Next-hop IP');
    expect(multiActive.find((b) => b.id === 'p_mut')?.contentMd).toContain('Exit Interface');
    expect(multiAllText).toContain('Ghi chú bổ sung cú pháp ip route');
    multiUpdHarness.scheduler.dispose();

    const resolvedBoth: Array<{ updatedIds: string[]; insertedSortKeys: string[] }> = [];
    const bothHarness = createRecoveryHarness({
      blocks: [
        makeBlock('brief_only', 'A', 'callout', 'Tóm tắt Key Brief.', 0, 10_000),
        makeBlock('bm_both', 'Z', 'audio_bookmark', 'clip', 40_000, 60_000),
      ],
      canonicalBlocks: [
        makeBlock('h2_canon', 'A', 'h2', 'Định tuyến', 0, 5_000),
        makeBlock('p_canon_prev', 'C', 'bullet', '- Định tuyến tĩnh cần cấu hình thủ công.', 10_000, 35_000),
        makeBlock('bm_both', 'D', 'audio_bookmark', 'clip', 40_000, 60_000),
        makeBlock('p_canon_next', 'H', 'paragraph', 'Đoạn sau gap.', 70_000, 90_000),
      ],
      synthesizeImpl: async () =>
        hostedResp('Phù hợp mạng nhỏ và có thể đặt tuyến mặc định.', [
          {
            type: 'update',
            block: makeBlock(
              'p_canon_prev',
              'C',
              'bullet',
              '- Định tuyến tĩnh cần cấu hình thủ công.\n- Phù hợp cho hệ thống mạng quy mô nhỏ.',
              10_000,
              55_000,
            ),
          },
          {
            type: 'insert',
            afterBlockId: null,
            block: makeBlock('ins_canon', '', 'paragraph', 'Tuyến mặc định sử dụng tiền tố 0.0.0.0/0.', 55_000, 60_000),
          },
        ]),
    });
    bothHarness.scheduler.setResolvedInterceptor(() => ({ handledByConsumer: true }));
    bothHarness.scheduler.observeResolved((ev) => {
      resolvedBoth.push({
        updatedIds: (ev.updatedBlocks ?? []).map((b) => b.id),
        insertedSortKeys: ev.insertedBlocks.map((b) => b.sortKey),
      });
    });

    await enqueueAndRetryClip(bothHarness, 'bm_both', 40_000, 60_000);
    expect(resolvedBoth).toHaveLength(1);
    expect(resolvedBoth[0]!.updatedIds).toContain('p_canon_prev');
    expect(resolvedBoth[0]!.insertedSortKeys[0]).toBe('D');
    expect(bothHarness.notebook.getBlocks(bothHarness.lecture.id).map((b) => b.id)).toEqual(['brief_only']);
    bothHarness.scheduler.dispose();
  });
});
