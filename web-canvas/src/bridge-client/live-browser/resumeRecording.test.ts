import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import type { HostToWebFrame, IntentReply, TelemetryFrame } from '../hostLink';
import { createHostRuntime } from '../hostRuntime';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import type { AppSettings, KotlinToWebMessage } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import type { PcAiClientLike } from './pcAiPipeline';
import { encodePcm16Wav, extractPcm16Mono16kWavData } from './pcAudioDsp';
import type {
  BrowserAudioSession,
  BrowserAudioSessionCallbacks,
  BrowserAudioSessionFactory,
} from './pcAudioEngine';
import {
  PcNotebookStore,
  readStoredStudioCapturePreferences,
  STUDIO_PREFS_STORAGE_KEY,
} from './pcStorage';
import {
  deleteLectureAudio,
  loadLectureAudioSegments,
  saveLectureAudioSegment,
} from './sessionAudioStore';

function makeMemoryStorage(): Storage {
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

function createMockEventWindow() {
  const listenersByType = new Map<string, Set<EventListener>>();
  return {
    location: { search: '' },
    navigator: { webdriver: false },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== 'function') return;
      let set = listenersByType.get(type);
      if (!set) {
        set = new Set();
        listenersByType.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (typeof listener !== 'function') return;
      listenersByType.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Event = { type } as Event) {
      for (const listener of [...(listenersByType.get(type) ?? [])]) {
        listener(event);
      }
    },
    listenerCount(type: string) {
      return listenersByType.get(type)?.size ?? 0;
    },
  };
}

function makeSpeechWavBlob(durationSec: number, freqHz = 280): Blob {
  const sr = 16_000;
  const count = Math.round(durationSec * sr);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * freqHz * i) / sr) * 0.25;
  }
  const wavBytes = encodePcm16Wav(samples, sr);
  return new Blob([wavBytes.slice().buffer], { type: 'audio/wav' });
}

interface ControlledSession {
  callbacks: BrowserAudioSessionCallbacks;
  start: ReturnType<typeof vi.fn<() => Promise<void>>>;
  pause: ReturnType<typeof vi.fn<() => void>>;
  resume: ReturnType<typeof vi.fn<() => Promise<void>>>;
  stop: ReturnType<typeof vi.fn<() => Promise<Blob | null>>>;
}

function createControlledSessionFactory(
  behaviors: Array<{
    stopBlob?: Blob | null;
    failStartWith?: 'micError' | 'throw';
    startPromise?: () => Promise<void>;
    stopPromise?: () => Promise<void>;
    resumePromise?: () => Promise<void>;
  }> = [],
) {
  const sessions: ControlledSession[] = [];
  let index = 0;

  const factory: BrowserAudioSessionFactory = (callbacks) => {
    const behavior = behaviors[index] ?? {};
    index += 1;

    const start = vi.fn<() => Promise<void>>(async () => {
      if (behavior.startPromise) {
        await behavior.startPromise();
      }
      if (behavior.failStartWith === 'micError') {
        callbacks.onMicError('Allow microphone access in your browser to start recording.');
        throw new Error('Microphone permission denied');
      }
      if (behavior.failStartWith === 'throw') {
        throw new Error('AudioContext failed');
      }
    });
    const pause = vi.fn<() => void>();
    const resume = vi.fn<() => Promise<void>>(async () => {
      if (behavior.resumePromise) {
        await behavior.resumePromise();
      }
    });
    const stop = vi.fn<() => Promise<Blob | null>>(async () => {
      if (behavior.stopPromise) {
        await behavior.stopPromise();
      }
      return behavior.stopBlob ?? null;
    });

    const entry: ControlledSession = { callbacks, start, pause, resume, stop };
    sessions.push(entry);

    const session: BrowserAudioSession = { start, pause, resume, stop };
    return session;
  };

  return { factory, sessions };
}

const createdLectureIds: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of createdLectureIds.splice(0)) {
    await deleteLectureAudio(id);
  }
});

describe('1. BrowserLiveHostLink — End -> Continue -> multi-segment audio, boundary reset & rebuild', () => {
  it('continues a COMPLETED lecture with offset timestamps, preserves blocks, stitches WAV, and rebuilds both segments continuously', async () => {
    const win = createMockEventWindow();
    const seg0Blob = makeSpeechWavBlob(2, 260);
    const seg1Blob = makeSpeechWavBlob(2, 340);
    const audio = createControlledSessionFactory([
      { stopBlob: seg0Blob },
      { stopBlob: seg1Blob },
    ]);

    const seenContexts: string[] = [];
    const seenRebuildWindows: Array<{ startMs: number; endMs: number }> = [];
    let chunkCall = 0;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async (_s: AppSettings, _sys: string, ctx: string) => {
        chunkCall += 1;
        seenContexts.push(ctx);
        const match = /CLIP_WINDOW_MS:\s*(\d+)\.\.(\d+)/.exec(ctx);
        if (match) {
          seenRebuildWindows.push({
            startMs: Number(match[1]),
            endMs: Number(match[2]),
          });
        }
        if (chunkCall === 1) {
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Alpha beta gamma delta epsilon',
              no_lecture_content: false,
              ops: [
                {
                  op: 'append_block',
                  type: 'paragraph',
                  content_md: 'Segment zero note on binary search.',
                },
              ],
            }),
            latencyMs: 25,
          };
        }
        if (chunkCall === 2) {
          return {
            rawContent: JSON.stringify({
              // Starts with words matching end of chunk 1; must NOT be stripped across segment boundary!
              verbatim_heard: 'delta epsilon continuation topic mergesort',
              no_lecture_content: false,
              ops: [
                {
                  op: 'append_block',
                  type: 'paragraph',
                  content_md: 'Segment one note on merge sort.',
                },
              ],
            }),
            latencyMs: 25,
          };
        }
        return {
          rawContent: JSON.stringify({
            verbatim_heard: `Rebuilt segment chunk ${chunkCall}`,
            no_lecture_content: false,
            ops: [
              {
                op: 'append_block',
                type: 'paragraph',
                content_md: `Rebuilt content ${chunkCall}`,
              },
            ],
          }),
          latencyMs: 20,
        };
      }),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 20,
      })),
    };

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Start Segment 0
    const startReply = await runtime.submit<'capture.start', { lectureId: string }>('capture.start', {
      courseId: course.id,
      title: 'Sorting & Searching',
    });
    expect(startReply.ok).toBe(true);
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    const sess0 = audio.sessions[0]!;
    expect(sess0.callbacks.initialElapsedMs).toBe(0);
    sess0.callbacks.onLevel(-20, 8_000);
    sess0.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 1_000,
      endMs: 6_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(1));

    // 2. End Segment 0 -> COMPLETED, durationMs = 8_000, Segment 0 saved
    const stop0 = await runtime.submit('capture.stop', { lectureId });
    expect(stop0.ok).toBe(true);
    const lecAfterStop0 = store.getLectures().find((l) => l.id === lectureId)!;
    expect(lecAfterStop0.status).toBe('COMPLETED');
    expect(lecAfterStop0.durationMs).toBe(8_000);
    expect(lecAfterStop0.endedAt).not.toBeNull();
    expect(await loadLectureAudioSegments(lectureId)).toHaveLength(1);

    // 3. Continue same lecture via capture.resume
    const resumeReply = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId,
    });
    expect(resumeReply.ok).toBe(true);
    if (resumeReply.ok) {
      expect(resumeReply.data).toEqual({ lectureId });
    }
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(runtime.read().capture.lectureId).toBe(lectureId);
    expect(store.getLectures().find((l) => l.id === lectureId)?.status).toBe('RECORDING');
    expect(store.getLectures().find((l) => l.id === lectureId)?.endedAt).toBeNull();

    const sess1 = audio.sessions[1]!;
    expect(sess1.callbacks.initialElapsedMs).toBe(8_000);

    // Emit chunk in Segment 1 with offset timestamps
    sess1.callbacks.onLevel(-18, 15_000);
    sess1.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 9_000,
      endMs: 14_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(2));

    // Verify resetStreamingBoundary: caption must NOT have stripped "delta epsilon" across session break!
    const captionFrames = frames.filter(
      (f): f is Extract<TelemetryFrame, { kind: 'caption' }> =>
        f.frame === 'telemetry' && f.kind === 'caption',
    );
    expect(captionFrames.at(-1)?.payload.text).toBe('delta epsilon continuation topic mergesort');
    // And recentBlocks context from Segment 0 was preserved
    expect(seenContexts[1]).toContain('Segment zero note on binary search.');

    const blocks = store.getBlocks(lectureId);
    expect(blocks[0]!.contentMd).toContain('Segment zero');
    expect(blocks[0]!.audioStartMs).toBe(1_000);
    expect(blocks[1]!.contentMd).toContain('Segment one');
    expect(blocks[1]!.audioStartMs).toBe(9_000);
    expect(blocks[1]!.audioEndMs).toBe(14_000);

    // 4. End Segment 1 -> saves Segment 1 alongside Segment 0
    const stop1 = await runtime.submit('capture.stop', { lectureId });
    expect(stop1.ok).toBe(true);
    const lecAfterStop1 = store.getLectures().find((l) => l.id === lectureId)!;
    expect(lecAfterStop1.status).toBe('COMPLETED');
    expect(lecAfterStop1.durationMs).toBe(15_000);

    const savedSegments = await loadLectureAudioSegments(lectureId);
    expect(savedSegments).toHaveLength(2);
    expect(savedSegments[0]!.durationMs).toBe(8_000);
    expect(savedSegments[1]!.durationMs).toBe(7_000);

    // 5. getAudioBlob returns stitched playable WAV containing both 2s segments (= 4s PCM16 16kHz = 128000 bytes)
    const combinedBlob = await link.getAudioBlob(lectureId);
    expect(combinedBlob).not.toBeNull();
    expect(combinedBlob!.type).toBe('audio/wav');
    const combinedBytes = new Uint8Array(await combinedBlob!.arrayBuffer());
    const pcmData = extractPcm16Mono16kWavData(combinedBytes);
    expect(pcmData).not.toBeNull();
    expect(pcmData!.byteLength).toBe(4 * 16_000 * 2);

    // 6. rebuildLectureFromAudio decodes BOTH segments with continuous timestamps (0..2000 & 2000..4000)
    seenRebuildWindows.length = 0;
    const rebuildReply = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId,
    });
    expect(rebuildReply.ok).toBe(true);
    expect(seenRebuildWindows.length).toBeGreaterThanOrEqual(2);
    expect(seenRebuildWindows[0]!.startMs).toBe(0);
    expect(seenRebuildWindows.at(-1)!.endMs).toBeGreaterThanOrEqual(3_500);

    runtime.dispose();
    expect(win.listenerCount('message')).toBe(0);
    expect(win.listenerCount('pagehide')).toBe(0);
  });
});

describe('2. BrowserLiveHostLink — Crash / pagehide reload recovery & accidental-End Master Review cancellation', () => {
  it('persists elapsed duration on pagehide and resumes a reloaded PAUSED lecture with checkpointed Segment 0', async () => {
    const storage = makeMemoryStorage();
    const win1 = createMockEventWindow();
    const ckpt0Blob = makeSpeechWavBlob(1.5, 250);
    const seg1Blob = makeSpeechWavBlob(1.5, 320);

    const store1 = new PcNotebookStore({ storage });
    store1.updatePreferences({ saveLocalAudioBackup: true });
    const course = store1.saveCourse({ title: 'Systems', colorHex: '#0F766E', glossaryHint: '' });
    const audio1 = createControlledSessionFactory([{}]);
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };

    const link1 = new BrowserLiveHostLink({
      store: store1,
      audioSessionFactory: audio1.factory,
      aiClient,
      targetWindow: win1 as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime1 = createHostRuntime(link1);
    runtime1.start();

    await runtime1.submit('capture.start', { courseId: course.id, title: 'Crash Session' });
    const lectureId = runtime1.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    const sess0 = audio1.sessions[0]!;
    sess0.callbacks.onLevel(-24, 11_000);
    sess0.callbacks.onAudioCheckpoint?.(ckpt0Blob, 11_000, 11_000);
    sess0.callbacks.onLevel(-22, 14_500);

    // Sudden tab close / machine shutdown fires pagehide (no capture.stop!)
    win1.dispatch('pagehide');
    // Wait for checkpoint IndexedDB/memory write to settle
    await vi.waitFor(async () => {
      expect(await loadLectureAudioSegments(lectureId)).toHaveLength(1);
    });
    runtime1.dispose();

    // Simulate reload: fresh PcNotebookStore converts RECORDING -> PAUSED with persisted durationMs = 14_500
    const store2 = new PcNotebookStore({ storage });
    const reloadedLecture = store2.getLectures().find((l) => l.id === lectureId)!;
    expect(reloadedLecture.status).toBe('PAUSED');
    expect(reloadedLecture.durationMs).toBe(14_500);

    const win2 = createMockEventWindow();
    const audio2 = createControlledSessionFactory([{ stopBlob: seg1Blob }]);
    const link2 = new BrowserLiveHostLink({
      store: store2,
      audioSessionFactory: audio2.factory,
      aiClient,
      targetWindow: win2 as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime2 = createHostRuntime(link2);
    runtime2.start();

    expect(runtime2.read().capture.captureState).toBe('IDLE');
    const resumeReply = await runtime2.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId,
    });
    expect(resumeReply.ok).toBe(true);
    expect(audio2.sessions[0]!.callbacks.initialElapsedMs).toBe(14_500);

    audio2.sessions[0]!.callbacks.onLevel(-20, 20_000);
    await runtime2.submit('capture.stop', { lectureId });

    const segments = await loadLectureAudioSegments(lectureId);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.durationMs).toBe(11_000);
    expect(segments[1]!.durationMs).toBe(5_500);
    expect(store2.getLectures().find((l) => l.id === lectureId)?.durationMs).toBe(20_000);

    // Also verify baseOffsetMs uses Math.max(lecture.durationMs, existingSegmentsDurationMs)
    const staleLec = store2.createLecture(course.id, 'Stale Metadata Crash');
    createdLectureIds.push(staleLec.id);
    store2.updateLecture(staleLec.id, { status: 'PAUSED', durationMs: 3_000 });
    await saveLectureAudioSegment(staleLec.id, 0, ckpt0Blob, 9_500);

    const audio3 = createControlledSessionFactory([{ stopBlob: seg1Blob }]);
    const link3 = new BrowserLiveHostLink({
      store: store2,
      audioSessionFactory: audio3.factory,
      aiClient,
      targetWindow: win2 as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime3 = createHostRuntime(link3);
    runtime3.start();
    const staleResume = await runtime3.submit('capture.resume', { lectureId: staleLec.id });
    expect(staleResume.ok).toBe(true);
    expect(audio3.sessions[0]!.callbacks.initialElapsedMs).toBe(9_500);
    await runtime3.submit('capture.stop', { lectureId: staleLec.id });
    runtime3.dispose();

    runtime2.dispose();
  });

  it('cancels an in-flight Master Review cleanly when user immediately clicks Continue after accidental End', async () => {
    const win = createMockEventWindow();
    const audio = createControlledSessionFactory([
      { stopBlob: makeSpeechWavBlob(1) },
      { stopBlob: makeSpeechWavBlob(1) },
    ]);

    let resolveMasterReview!: (val: { rawContent: string; latencyMs: number }) => void;
    const consolidateDrafts = vi
      .fn<PcAiClientLike['consolidateDrafts']>(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 15,
      }))
      .mockImplementationOnce(
        () =>
          new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
            resolveMasterReview = resolve;
          }),
      );

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({
          verbatim_heard: 'Initial draft speech content for review',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Draft line before accidental stop.' }],
        }),
        latencyMs: 15,
      })),
      consolidateDrafts,
    };

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'standard' },
    });
    const course = store.saveCourse({ title: 'Calculus', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id, title: 'Integrals' });
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    audio.sessions[0]!.callbacks.onLevel(-20, 5_000);
    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 0,
      endMs: 4_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(1));
    const originalBlockId = store.getBlocks(lectureId)[0]!.id;

    // Trigger accidental End (do NOT await because stop awaits master review completion)
    const stopPromise = runtime.submit('capture.stop', { lectureId });
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));
    expect(runtime.read().document.refinement.phase).toBe('deep_review');
    expect(runtime.read().capture.captureState).toBe('IDLE');

    // Immediately click Continue while Master Review is still running!
    const resumeReply = await runtime.submit('capture.resume', { lectureId });
    expect(resumeReply.ok).toBe(true);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(runtime.read().document.refinement.phase).toBe('idle');

    // Now the stale Master Review response arrives trying to rewrite the block
    resolveMasterReview({
      rawContent: JSON.stringify({
        ops: [
          {
            op: 'update_block',
            target_id: originalBlockId,
            type: 'paragraph',
            content_md: 'STALE MASTER REVIEW OVERWRITE',
            target_status: 'stable',
          },
        ],
      }),
      latencyMs: 50,
    });
    await stopPromise;

    // Stale Master Review MUST NOT overwrite block or flip refinement to completed!
    expect(store.getBlocks(lectureId)[0]!.contentMd).toBe('Draft line before accidental stop.');
    expect(runtime.read().document.refinement.phase).toBe('idle');
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    await runtime.submit('capture.stop', { lectureId });
    runtime.dispose();
  });
});

describe('3. BrowserLiveHostLink — Rollback preservation, Blank Note continue & conflict/silenced guards', () => {
  it('rolls back lecture status, endedAt, durationMs, and audio segments untouched when mic permission fails on Continue', async () => {
    let now = 1_700_000_000_000;
    const win = createMockEventWindow();
    const seg0Blob = makeSpeechWavBlob(1.2, 260);
    const audio = createControlledSessionFactory([
      { stopBlob: seg0Blob },
      { failStartWith: 'micError' },
      { failStartWith: 'throw' },
    ]);
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
      clock: () => now,
    });
    const course = store.saveCourse({ title: 'Physics', colorHex: '#15803D' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
      clock: () => now,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id, title: 'Optics' });
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    audio.sessions[0]!.callbacks.onLevel(-20, 12_000);
    now += 12_000;
    const endedTimestamp = now;
    await runtime.submit('capture.stop', { lectureId });

    const beforeFail = { ...store.getLectures().find((l) => l.id === lectureId)! };
    expect(beforeFail.status).toBe('COMPLETED');
    expect(beforeFail.endedAt).toBe(endedTimestamp);
    expect(beforeFail.durationMs).toBe(12_000);

    // Attempt 1: mic permission denied via onMicError
    now += 60_000;
    const fail1 = await runtime.submit('capture.resume', { lectureId });
    expect(fail1.ok).toBe(false);
    if (!fail1.ok) {
      expect(fail1.error.code).toBe('PERMISSION_DENIED');
    }
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().capture.lectureId).toBeNull();
    expect(store.getLectures().find((l) => l.id === lectureId)).toEqual(beforeFail);
    expect(await loadLectureAudioSegments(lectureId)).toHaveLength(1);

    // Attempt 2: session.start() throws without calling onMicError
    now += 60_000;
    const fail2 = await runtime.submit('capture.resume', { lectureId });
    expect(fail2.ok).toBe(false);
    if (!fail2.ok) {
      expect(fail2.error.code).toBe('PERMISSION_DENIED');
    }
    expect(store.getLectures().find((l) => l.id === lectureId)).toEqual(beforeFail);
    expect(await loadLectureAudioSegments(lectureId)).toHaveLength(1);

    runtime.dispose();
  });

  it('continues a Blank Note (durationMs === 0) while preserving user-typed blocks', async () => {
    const win = createMockEventWindow();
    const audio = createControlledSessionFactory([{ stopBlob: makeSpeechWavBlob(1, 300) }]);
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({
          verbatim_heard: 'Voice note added to blank page',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'bullet', content_md: 'Spoken insight added later.' }],
        }),
        latencyMs: 15,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 15,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'History', colorHex: '#B45309' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const blankId = link.createBlankLecture(course.id, 'Reading Notes')!;
    createdLectureIds.push(blankId);
    const initialBlock = store.getBlocks(blankId)[0]!;
    await runtime.submit('notebook.editBlock', {
      lectureId: blankId,
      blockId: initialBlock.id,
      contentMd: 'My hand-typed pre-class notes.',
    });

    const resumeReply = await runtime.submit('capture.resume', { lectureId: blankId });
    expect(resumeReply.ok).toBe(true);
    expect(audio.sessions[0]!.callbacks.initialElapsedMs).toBe(0);
    expect(store.getLectures().find((l) => l.id === blankId)?.audioPath).toBe(`${blankId}.webm`);

    audio.sessions[0]!.callbacks.onLevel(-20, 4_000);
    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 0,
      endMs: 3_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(blankId)).toHaveLength(2));

    const blocks = store.getBlocks(blankId);
    expect(blocks[0]!.contentMd).toBe('My hand-typed pre-class notes.');
    expect(blocks[0]!.status).toBe('user_locked');
    expect(blocks[1]!.contentMd).toBe('Spoken insight added later.');

    await runtime.submit('capture.stop', { lectureId: blankId });
    expect(await loadLectureAudioSegments(blankId)).toHaveLength(1);
    runtime.dispose();
  });

  it('enforces CONFLICT (active session / rebuild / concurrent launch), NOT_FOUND, in-memory unpause, and silenced-mic recovery', async () => {
    const win = createMockEventWindow();
    let releaseSecondStart!: () => void;
    const audio = createControlledSessionFactory([
      { stopBlob: makeSpeechWavBlob(1) },
      {
        startPromise: () =>
          new Promise<void>((resolve) => {
            releaseSecondStart = resolve;
          }),
        stopBlob: makeSpeechWavBlob(1),
      },
    ]);

    let releaseRebuild!: (val: { rawContent: string; latencyMs: number }) => void;
    let blockRebuild = false;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => {
        if (blockRebuild) {
          return new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
            releaseRebuild = resolve;
          });
        }
        return {
          rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
          latencyMs: 10,
        };
      }),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'Biology', colorHex: '#0F766E' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // Unknown ID -> NOT_FOUND
    const missingReply = await runtime.submit('capture.resume', { lectureId: 'lec_does_not_exist' });
    expect(missingReply.ok).toBe(false);
    if (!missingReply.ok) {
      expect(missingReply.error.code).toBe('NOT_FOUND');
    }

    // Create lecture A (recording) and lecture B (blank completed)
    const lecB = link.createBlankLecture(course.id, 'Lecture B')!;
    createdLectureIds.push(lecB);
    await runtime.submit('capture.start', { courseId: course.id, title: 'Lecture A' });
    const lecA = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecA);

    // Resuming B while A is recording -> CONFLICT
    const conflictReply = await runtime.submit('capture.resume', { lectureId: lecB });
    expect(conflictReply.ok).toBe(false);
    if (!conflictReply.ok) {
      expect(conflictReply.error.code).toBe('CONFLICT');
    }

    // Silenced-mic recovery while RECORDING -> clears isSilenced, replies OK without creating new session
    (link as unknown as { isSilenced: boolean }).isSilenced = true;
    const silencedReply = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId: lecA,
    });
    expect(silencedReply.ok).toBe(true);
    if (silencedReply.ok) {
      expect(silencedReply.data).toEqual({ lectureId: lecA });
    }
    expect(runtime.read().capture.isSilenced).toBe(false);
    expect(audio.sessions).toHaveLength(1);

    // In-memory pause & unpause -> calls session.resume(), no new session
    await runtime.submit('capture.pause', { lectureId: lecA });
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    const unpauseReply = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId: lecA,
    });
    expect(unpauseReply.ok).toBe(true);
    expect(audio.sessions[0]!.resume).toHaveBeenCalledTimes(1);
    expect(audio.sessions).toHaveLength(1);

    // Stop A (saves segment 0)
    await runtime.submit('capture.stop', { lectureId: lecA });

    // Start rebuild on A and block inside completeAudioChunk -> resume during rebuild must return CONFLICT
    blockRebuild = true;
    const rebuildPromise = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lecA,
    });
    await vi.waitFor(() => expect(releaseRebuild).toBeDefined());
    const duringRebuildReply = await runtime.submit('capture.resume', { lectureId: lecA });
    expect(duringRebuildReply.ok).toBe(false);
    if (!duringRebuildReply.ok) {
      expect(duringRebuildReply.error.code).toBe('CONFLICT');
      expect(duringRebuildReply.error.userMessage).toBe(
        'Cannot continue recording while rebuilding notes.',
      );
    }
    blockRebuild = false;
    releaseRebuild({
      rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
      latencyMs: 10,
    });
    await rebuildPromise;

    // Concurrent capture.resume race guard (captureTransitionInFlight)
    const firstResume = runtime.submit('capture.resume', { lectureId: lecA });
    const concurrentResume = await runtime.submit('capture.resume', { lectureId: lecA });
    expect(concurrentResume.ok).toBe(false);
    if (!concurrentResume.ok) {
      expect(concurrentResume.error.code).toBe('CONFLICT');
    }
    await vi.waitFor(() => expect(releaseSecondStart).toBeDefined());
    releaseSecondStart();
    const firstResult = await firstResume;
    expect(firstResult.ok).toBe(true);
    expect(audio.sessions).toHaveLength(2);

    await runtime.submit('capture.stop', { lectureId: lecA });
    runtime.dispose();
  });
});

describe('4. BrowserLiveAdapter — Parity for End -> Continue -> multi-segment save, rebuild & rollback', () => {
  it('supports End -> ResumeLecture -> multi-segment WAV stitching, continuous rebuild, and mic-denied rollback', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    const course = store.saveCourse({ title: 'Chemistry', colorHex: '#0F766E', glossaryHint: '' });
    const seg0Blob = makeSpeechWavBlob(1.5, 250);
    const seg1Blob = makeSpeechWavBlob(1.5, 330);

    const audio = createControlledSessionFactory([
      { stopBlob: seg0Blob },
      { failStartWith: 'micError' },
      { stopBlob: seg1Blob },
    ]);

    const seenWindows: Array<{ startMs: number; endMs: number }> = [];
    let callIdx = 0;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async (_s: AppSettings, _sys: string, ctx: string) => {
        callIdx += 1;
        const m = /CLIP_WINDOW_MS:\s*(\d+)\.\.(\d+)/.exec(ctx);
        if (m) seenWindows.push({ startMs: Number(m[1]), endMs: Number(m[2]) });
        if (callIdx === 1) {
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Enthalpy change delta H equals heat transfer',
              no_lecture_content: false,
              ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Segment 0 thermodynamics.' }],
            }),
            latencyMs: 20,
          };
        }
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'heat transfer entropy second law',
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'paragraph', content_md: `Chunk ${callIdx} entropy.` }],
          }),
          latencyMs: 20,
        };
      }),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 20,
      })),
    };

    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      getStudioPreferences: () => ({
        summaryStyle: 'auto',
        customSummaryPrompt: '',
        finalReviewDepth: 'off',
        capturePace: 'balanced',
        micSensitivity: 75,
        noiseSuppression: true,
        saveLocalAudioBackup: true,
      }),
    });

    const messages: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => messages.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Thermodynamics' } });
    await vi.waitFor(() => expect(audio.sessions).toHaveLength(1));

    const lectureId = store.getActiveLectureId()!;
    createdLectureIds.push(lectureId);

    audio.sessions[0]!.callbacks.onLevel(-20, 6_000);
    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 0,
      endMs: 5_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(1));

    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lectureId)?.status).toBe('COMPLETED');
    });
    const endedSnapshot = { ...store.getLectures().find((l) => l.id === lectureId)! };
    expect(endedSnapshot.durationMs).toBe(6_000);

    // Rollback preservation when mic denied on ResumeLecture
    adapter.send({ type: 'ResumeLecture', payload: { lectureId } });
    await vi.waitFor(() => expect(audio.sessions).toHaveLength(2));
    await vi.waitFor(() => {
      expect(store.getLectures().find((l) => l.id === lectureId)?.status).toBe('COMPLETED');
    });
    expect(store.getLectures().find((l) => l.id === lectureId)).toEqual(endedSnapshot);
    expect(await loadLectureAudioSegments(lectureId)).toHaveLength(1);

    // Succeeding ResumeLecture -> appends Segment 1
    adapter.send({ type: 'ResumeLecture', payload: { lectureId } });
    await vi.waitFor(() => expect(audio.sessions).toHaveLength(3));
    expect(audio.sessions[2]!.callbacks.initialElapsedMs).toBe(6_000);

    audio.sessions[2]!.callbacks.onLevel(-18, 11_000);
    audio.sessions[2]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 7_000,
      endMs: 10_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(2));

    // Boundary reset preserves full second transcript without stripping "heat transfer"
    const transcripts = messages.filter(
      (m): m is Extract<KotlinToWebMessage, { type: 'LiveTranscript' }> => m.type === 'LiveTranscript',
    );
    expect(transcripts.at(-1)?.payload.text).toBe('heat transfer entropy second law');

    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    await vi.waitFor(async () => {
      expect(await loadLectureAudioSegments(lectureId)).toHaveLength(2);
    });
    expect(store.getLectures().find((l) => l.id === lectureId)?.durationMs).toBe(11_000);

    const stitched = await adapter.getAudioBlob(lectureId);
    expect(stitched).not.toBeNull();
    const stitchedPcm = extractPcm16Mono16kWavData(new Uint8Array(await stitched!.arrayBuffer()));
    expect(stitchedPcm?.byteLength).toBe(3 * 16_000 * 2);

    seenWindows.length = 0;
    const rebuilt = await adapter.rebuildLectureFromAudio(lectureId);
    expect(rebuilt).toBe(true);
    expect(seenWindows.length).toBeGreaterThanOrEqual(2);
    expect(seenWindows[0]!.startMs).toBe(0);
    expect(seenWindows.at(-1)!.endMs).toBeGreaterThanOrEqual(2_500);

    adapter.dispose();
  });
});

describe('5. InMemoryHostLink — End -> Continue monotonic timeline, guards & silenced-mic recovery', () => {
  it('reopens ended lecture with monotonic elapsedMs & block timestamps, enforces NOT_FOUND/CONFLICT, and recovers silenced mic', async () => {
    vi.useFakeTimers();

    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: false });
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    const runtime = createHostRuntime(link);
    runtime.start();

    const courseReply = await runtime.submit<'notebook.saveCourse', { courseId: string }>(
      'notebook.saveCourse',
      { title: 'CS101', colorHex: '#2563EB' },
    );
    expect(courseReply.ok).toBe(true);
    const courseId = runtime.read().document.courses[0]!.id;

    // NOT_FOUND for unknown lectureId
    const missing = await runtime.submit('capture.resume', { lectureId: 'lec_missing' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('NOT_FOUND');
    }

    // Start Lecture 1 -> tick 2s (generates 2 blocks at 0..1000 & 1000..2000) -> Stop
    await runtime.submit('capture.start', { courseId, title: 'Session 1' });
    const lec1 = runtime.read().capture.lectureId!;
    vi.advanceTimersByTime(2_000);
    expect(runtime.read().document.blocks).toHaveLength(2);
    expect(runtime.read().document.blocks[1]!.audioEndMs).toBe(2_000);

    // Silenced-mic recovery while RECORDING -> clears isSilenced and returns OK
    (link as unknown as { isSilenced: boolean }).isSilenced = true;
    const recoverSilenced = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId: lec1,
    });
    expect(recoverSilenced.ok).toBe(true);
    if (recoverSilenced.ok) {
      expect(recoverSilenced.data).toEqual({ lectureId: lec1 });
    }
    expect(runtime.read().capture.isSilenced).toBe(false);

    // Conflict when trying to resume another lecture while lec1 is recording
    const lec2 = link.createBlankLecture(courseId, 'Session 2')!;
    const conflict = await runtime.submit('capture.resume', { lectureId: lec2 });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('CONFLICT');
    }

    // Pause -> Unpause in-memory returns { lectureId }
    await runtime.submit('capture.pause', { lectureId: lec1 });
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    const unpause = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId: lec1,
    });
    expect(unpause.ok).toBe(true);
    if (unpause.ok) {
      expect(unpause.data).toEqual({ lectureId: lec1 });
    }

    // Stop lec1 -> status COMPLETED, durationMs = 2_000
    await runtime.submit('capture.stop', { lectureId: lec1 });
    const stoppedLec = runtime.read().document.lectures.find((l) => l.id === lec1)!;
    expect(stoppedLec.status).toBe('COMPLETED');
    expect(stoppedLec.durationMs).toBe(2_000);

    // Select lec2 then resume lec1 -> should re-select lec1, clear endedAt, and continue elapsedMs from 2_000!
    await runtime.submit('notebook.selectLecture', { lectureId: lec2 });
    const reopen = await runtime.submit<'capture.resume', { lectureId: string }>('capture.resume', {
      lectureId: lec1,
    });
    expect(reopen.ok).toBe(true);
    if (reopen.ok) {
      expect(reopen.data).toEqual({ lectureId: lec1 });
    }
    expect(runtime.read().document.activeLectureId).toBe(lec1);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(runtime.read().document.lectures.find((l) => l.id === lec1)?.endedAt).toBeNull();

    const captureTelemetryAfterReopen = frames
      .filter(
        (f): f is Extract<TelemetryFrame, { kind: 'capture' }> =>
          f.frame === 'telemetry' && f.kind === 'capture',
      )
      .at(-1);
    expect(captureTelemetryAfterReopen?.payload.elapsedMs).toBe(2_000);

    // Advance 2s -> elapsedMs reaches 4_000 and 2 new blocks append with timestamps >= 2_000!
    vi.advanceTimersByTime(2_000);
    const blocksAfterContinue = runtime.read().document.blocks;
    expect(blocksAfterContinue).toHaveLength(4);
    expect(blocksAfterContinue[2]!.audioStartMs).toBe(2_000);
    expect(blocksAfterContinue[2]!.audioEndMs).toBe(3_000);
    expect(blocksAfterContinue[3]!.audioStartMs).toBe(3_000);
    expect(blocksAfterContinue[3]!.audioEndMs).toBe(4_000);

    // Stop -> final durationMs is 4_000
    await runtime.submit('capture.stop', { lectureId: lec1 });
    expect(runtime.read().document.lectures.find((l) => l.id === lec1)?.durationMs).toBe(4_000);

    // Ensure every intent_res reply emitted is well-formed
    const replies = frames.filter((f): f is IntentReply => f.frame === 'intent_res');
    expect(replies.length).toBeGreaterThan(0);

    runtime.dispose();
  });

  it('maintains InMemoryHostLink parity for blank audioPath backfill, idle PAUSED stop, non-owner CONFLICT, <1s duration, and pause guards', async () => {
    vi.useFakeTimers();
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('notebook.saveCourse', { title: 'OS', colorHex: '#0F766E' });
    const courseId = runtime.read().document.courses[0]!.id;

    // 1. Resuming a blank note backfills audioPath
    const blankId = link.createBlankLecture(courseId, 'Blank Note')!;
    expect(runtime.read().document.lectures.find((l) => l.id === blankId)?.audioPath).toBe('');
    const blankResume = await runtime.submit('capture.resume', { lectureId: blankId });
    expect(blankResume.ok).toBe(true);
    expect(runtime.read().document.lectures.find((l) => l.id === blankId)?.audioPath).toBe(
      `lecture_${blankId}.ogg`,
    );

    // 2. Stopping a <1s recording must NOT inflate durationMs to 60_000
    await runtime.submit('capture.stop', { lectureId: blankId });
    expect(runtime.read().document.lectures.find((l) => l.id === blankId)?.durationMs).toBe(0);

    // 3. Idle capture.stop finalizes an interrupted PAUSED lecture preserving its durationMs
    const pausedLec = link.store.createLecture(courseId, 'Interrupted Session');
    link.store.updateLecture(pausedLec.id, { status: 'PAUSED', durationMs: 18_500, endedAt: null });
    const idleStop = await runtime.submit('capture.stop', { lectureId: pausedLec.id });
    expect(idleStop.ok).toBe(true);
    const finalizedPaused = link.store.getLectures().find((l) => l.id === pausedLec.id)!;
    expect(finalizedPaused.status).toBe('COMPLETED');
    expect(finalizedPaused.durationMs).toBe(18_500);
    expect(finalizedPaused.endedAt).not.toBeNull();

    // 4. capture.pause ignored when IDLE or targeting non-owner; non-owner capture.stop replies CONFLICT
    await runtime.submit('capture.pause', { lectureId: blankId });
    expect(runtime.read().capture.captureState).toBe('IDLE');

    await runtime.submit('capture.start', { courseId, title: 'Active Session' });
    const activeId = runtime.read().capture.lectureId!;
    vi.advanceTimersByTime(3_000);
    await runtime.submit('capture.pause', { lectureId: blankId });
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    const nonOwnerStop = await runtime.submit('capture.stop', { lectureId: blankId });
    expect(nonOwnerStop.ok).toBe(false);
    if (!nonOwnerStop.ok) {
      expect(nonOwnerStop.error.code).toBe('CONFLICT');
    }
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    await runtime.submit('capture.stop', { lectureId: activeId });
    runtime.dispose();
  });
});

describe('6. Regression Suite — Differential Review Races, 3-Segment Continuity, Cross-Course & Guards', () => {
  it('serializes fast End -> Continue while session.stop() is pending so Segment 0 is NEVER overwritten', async () => {
    const win = createMockEventWindow();
    const seg0Blob = makeSpeechWavBlob(1.5, 250);
    const seg1Blob = makeSpeechWavBlob(1.5, 350);
    let releaseStop0!: () => void;

    const audio = createControlledSessionFactory([
      {
        stopPromise: () =>
          new Promise<void>((resolve) => {
            releaseStop0 = resolve;
          }),
        stopBlob: seg0Blob,
      },
      { stopBlob: seg1Blob },
    ]);

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'Distributed Systems', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id, title: 'Raft' });
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    audio.sessions[0]!.callbacks.onLevel(-20, 7_000);

    // Fire End (blocks inside session0.stop()) and immediately fire Continue!
    const stop0Promise = runtime.submit('capture.stop', { lectureId });
    await vi.waitFor(() => expect(releaseStop0).toBeDefined());
    const fastContinuePromise = runtime.submit<'capture.resume', { lectureId: string }>(
      'capture.resume',
      { lectureId },
    );

    // Session 1 MUST NOT launch before Session 0 finishes stopping and saving Segment 0!
    expect(audio.sessions).toHaveLength(1);

    releaseStop0();
    const [stop0Reply, continueReply] = await Promise.all([stop0Promise, fastContinuePromise]);
    expect(stop0Reply.ok).toBe(true);
    expect(continueReply.ok).toBe(true);
    expect(audio.sessions).toHaveLength(2);
    expect(audio.sessions[1]!.callbacks.initialElapsedMs).toBe(7_000);

    audio.sessions[1]!.callbacks.onLevel(-19, 12_500);
    await runtime.submit('capture.stop', { lectureId });

    const segments = await loadLectureAudioSegments(lectureId);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.blob).toBe(seg0Blob);
    expect(segments[0]!.durationMs).toBe(7_000);
    expect(segments[1]!.blob).toBe(seg1Blob);
    expect(segments[1]!.durationMs).toBe(5_500);

    runtime.dispose();
  });

  it('supports 3-segment continuation with monotonic timestamps, zero 1000ms drift, and full stitched WAV', async () => {
    const win = createMockEventWindow();
    const seg0Blob = makeSpeechWavBlob(1, 240);
    const seg1Blob = makeSpeechWavBlob(1, 320);
    const seg2Blob = makeSpeechWavBlob(1, 400);
    const audio = createControlledSessionFactory([
      { stopBlob: seg0Blob },
      { stopBlob: seg1Blob },
      { stopBlob: seg2Blob },
    ]);

    let call = 0;
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => {
        call += 1;
        return {
          rawContent: JSON.stringify({
            verbatim_heard: `Segment ${call} speech`,
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'paragraph', content_md: `Note ${call}` }],
          }),
          latencyMs: 10,
        };
      }),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'Linear Algebra', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // Segment 0: 4_000ms
    await runtime.submit('capture.start', { courseId: course.id, title: 'Eigenvalues' });
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);
    audio.sessions[0]!.callbacks.onLevel(-20, 4_000);
    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 500,
      endMs: 3_500,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(1));
    await runtime.submit('capture.stop', { lectureId });

    // Segment 1: short 400ms continuation (4_000 -> 4_400) — must NOT inflate segment duration to 1000ms!
    await runtime.submit('capture.resume', { lectureId });
    expect(audio.sessions[1]!.callbacks.initialElapsedMs).toBe(4_000);
    audio.sessions[1]!.callbacks.onLevel(-20, 4_400);
    audio.sessions[1]!.callbacks.onAudioCheckpoint?.(seg1Blob, 400, 4_400);
    audio.sessions[1]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 4_050,
      endMs: 4_350,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(2));
    await runtime.submit('capture.stop', { lectureId });

    // Segment 2: 4_400 -> 9_000 (4_600ms)
    await runtime.submit('capture.resume', { lectureId });
    expect(audio.sessions[2]!.callbacks.initialElapsedMs).toBe(4_400);
    audio.sessions[2]!.callbacks.onLevel(-20, 9_000);
    audio.sessions[2]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 5_000,
      endMs: 8_800,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(3));
    await runtime.submit('capture.stop', { lectureId });

    const segments = await loadLectureAudioSegments(lectureId);
    expect(segments).toHaveLength(3);
    expect(segments.map((s) => s.durationMs)).toEqual([4_000, 400, 4_600]);

    const blocks = store.getBlocks(lectureId);
    expect(blocks[0]!.audioStartMs).toBe(500);
    expect(blocks[1]!.audioStartMs).toBe(4_050);
    expect(blocks[2]!.audioStartMs).toBe(5_000);

    // Combined stitched WAV contains all 3 x 1s segments (= 3s @ 16kHz PCM16 = 96_000 bytes)
    const combined = await link.getAudioBlob(lectureId);
    expect(combined).not.toBeNull();
    const pcm = extractPcm16Mono16kWavData(new Uint8Array(await combined!.arrayBuffer()));
    expect(pcm?.byteLength).toBe(3 * 16_000 * 2);

    runtime.dispose();
  });

  it('uses the target lecture course glossaryHint on cross-course continuation and falls back to lecture.durationMs for legacy durationMs:0 blobs', async () => {
    const win = createMockEventWindow();
    const audio = createControlledSessionFactory([{ stopBlob: makeSpeechWavBlob(1, 300) }]);
    const seenSystemPrompts: string[] = [];

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async (_s: AppSettings, sys: string) => {
        seenSystemPrompts.push(sys);
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Quantum entanglement Bell inequality',
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Bell inequality note.' }],
          }),
          latencyMs: 10,
        };
      }),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const courseA = store.saveCourse({
      title: 'Quantum Mechanics',
      colorHex: '#2563EB',
      glossaryHint: 'Hamiltonian, Schrödinger, Bell inequality',
    });
    const courseB = store.saveCourse({
      title: 'Macroeconomics',
      colorHex: '#B45309',
      glossaryHint: 'GDP, Keynesian, inflation',
    });

    // Seed a legacy single-blob lecture in Course A (durationMs: 0 on stored segment, lecture.durationMs = 22_000)
    const legacyLec = store.createLecture(courseA.id, 'Legacy Quantum Lecture');
    createdLectureIds.push(legacyLec.id);
    store.updateLecture(legacyLec.id, { status: 'COMPLETED', endedAt: Date.now(), durationMs: 22_000 });
    await saveLectureAudioSegment(legacyLec.id, 0, makeSpeechWavBlob(1, 220), 0);

    // Switch active course to Course B before resuming Course A's lecture
    store.selectCourse(courseB.id);
    expect(store.getActiveCourseId()).toBe(courseB.id);

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const resumeReply = await runtime.submit('capture.resume', { lectureId: legacyLec.id });
    expect(resumeReply.ok).toBe(true);
    // Legacy single-blob (durationMs: 0) falls back to lecture.durationMs (22_000)
    expect(audio.sessions[0]!.callbacks.initialElapsedMs).toBe(22_000);

    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 22_500,
      endMs: 25_500,
    });
    await vi.waitFor(() => expect(seenSystemPrompts).toHaveLength(1));
    expect(seenSystemPrompts[0]).toContain('Hamiltonian');
    expect(seenSystemPrompts[0]).not.toContain('Keynesian');

    await runtime.submit('capture.stop', { lectureId: legacyLec.id });
    expect(await loadLectureAudioSegments(legacyLec.id)).toHaveLength(2);
    runtime.dispose();
  });

  it('finalizes an idle interrupted PAUSED lecture without mic access, blocks non-owner elapsedMs leaks, and guards pending start/resume races', async () => {
    const win = createMockEventWindow();
    let releaseStart0!: () => void;
    let releaseResume1!: () => void;
    const seg0Blob = makeSpeechWavBlob(1, 260);
    const audio = createControlledSessionFactory([
      {
        startPromise: () =>
          new Promise<void>((resolve) => {
            releaseStart0 = resolve;
          }),
        stopBlob: seg0Blob,
      },
      {
        resumePromise: () =>
          new Promise<void>((resolve) => {
            releaseResume1 = resolve;
          }),
        stopBlob: seg0Blob,
      },
    ]);
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off' },
    });
    const course = store.saveCourse({ title: 'Networks', colorHex: '#0F766E' });

    // Seed an interrupted PAUSED lecture with existing Segment 0
    const interrupted = store.createLecture(course.id, 'Interrupted Reload');
    createdLectureIds.push(interrupted.id);
    store.updateLecture(interrupted.id, { status: 'PAUSED', endedAt: null, durationMs: 16_000 });
    await saveLectureAudioSegment(interrupted.id, 0, seg0Blob, 16_000);

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Idle capture.stop finalizes interrupted PAUSED lecture preserving durationMs & audio without opening mic!
    const idleStop = await runtime.submit('capture.stop', { lectureId: interrupted.id });
    expect(idleStop.ok).toBe(true);
    expect(audio.sessions).toHaveLength(0);
    const finalized = store.getLectures().find((l) => l.id === interrupted.id)!;
    expect(finalized.status).toBe('COMPLETED');
    expect(finalized.durationMs).toBe(16_000);
    expect(finalized.endedAt).not.toBeNull();
    expect(await loadLectureAudioSegments(interrupted.id)).toHaveLength(1);

    // 2. Concurrent capture.resume while session.start() mic prompt is pending MUST return CONFLICT (never false ok: true)!
    const pendingStart = runtime.submit<'capture.start', { lectureId: string }>('capture.start', {
      courseId: course.id,
      title: 'TCP Congestion',
    });
    await vi.waitFor(() => expect(releaseStart0).toBeDefined());
    const lecActiveId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecActiveId);

    const concurrentResume = await runtime.submit('capture.resume', { lectureId: lecActiveId });
    expect(concurrentResume.ok).toBe(false);
    if (!concurrentResume.ok) {
      expect(concurrentResume.error.code).toBe('CONFLICT');
    }

    releaseStart0();
    const startedReply = await pendingStart;
    expect(startedReply.ok).toBe(true);

    // 3. Non-owner capture.stop while another lecture records MUST NOT leak active elapsedMs onto unrelated lecture!
    const unrelated = link.createBlankLecture(course.id, 'Unrelated Note')!;
    createdLectureIds.push(unrelated);
    const unrelatedBefore = { ...store.getLectures().find((l) => l.id === unrelated)! };

    audio.sessions[0]!.callbacks.onLevel(-20, 45_000);
    await runtime.submit('capture.stop', { lectureId: unrelated });
    expect(store.getLectures().find((l) => l.id === unrelated)).toEqual(unrelatedBefore);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(runtime.read().capture.lectureId).toBe(lecActiveId);

    await runtime.submit('capture.stop', { lectureId: lecActiveId });

    // 4. Pause -> pending session.resume() interrupted by capture.stop -> epoch guard MUST NOT flip captureState back to RECORDING!
    await runtime.submit('capture.start', { courseId: course.id, title: 'Epoch Race' });
    const lecEpochId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecEpochId);
    await runtime.submit('capture.pause', { lectureId: lecEpochId });
    expect(runtime.read().capture.captureState).toBe('PAUSED');

    const pendingResume = runtime.submit('capture.resume', { lectureId: lecEpochId });
    await vi.waitFor(() => expect(releaseResume1).toBeDefined());

    // Stop interrupts pending resume
    await runtime.submit('capture.stop', { lectureId: lecEpochId });
    expect(runtime.read().capture.captureState).toBe('IDLE');

    releaseResume1();
    const resumeOutcome = await pendingResume;
    expect(resumeOutcome.ok).toBe(false);
    if (!resumeOutcome.ok) {
      expect(resumeOutcome.error.code).toBe('CONFLICT');
    }
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(store.getLectures().find((l) => l.id === lecEpochId)?.status).toBe('COMPLETED');

    runtime.dispose();
  });

  it('prevents duplicate Master Reviews and stale SSE progress events across End #1 -> Continue -> End #2 and cancels on deleteLecture', async () => {
    const win = createMockEventWindow();
    const audio = createControlledSessionFactory([
      { stopBlob: makeSpeechWavBlob(1, 250) },
      { stopBlob: makeSpeechWavBlob(1, 300) },
    ]);

    const streamHooks: Array<(ev: { phase: 'thinking' | 'content'; chars: number }) => void> = [];
    const resolvers: Array<(val: { rawContent: string; latencyMs: number }) => void> = [];

    const consolidateDrafts = vi.fn<PcAiClientLike['consolidateDrafts']>(
      (_s, _sys, _drafts, _override, onStream) =>
        new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
          streamHooks.push((ev) => onStream?.(ev));
          resolvers.push(resolve);
        }),
    );

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({
          verbatim_heard: 'Topic chunk for master review cancellation',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Draft point.' }],
        }),
        latencyMs: 10,
      })),
      consolidateDrafts,
    };

    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'standard' },
    });
    const course = store.saveCourse({ title: 'Compilers', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id, title: 'Parsing' });
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    audio.sessions[0]!.callbacks.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(1600), 16_000),
      startMs: 0,
      endMs: 3_000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lectureId)).toHaveLength(1));

    // End #1 -> starts Master Review #1
    const stop1 = runtime.submit('capture.stop', { lectureId });
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));

    // Continue -> cancels Master Review #1
    const cont = await runtime.submit('capture.resume', { lectureId });
    expect(cont.ok).toBe(true);

    // End #2 -> starts Master Review #2
    const stop2 = runtime.submit('capture.stop', { lectureId });
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(2));
    const progressBeforeStale = runtime.read().document.refinement.progress;

    // Stale stream event from Master Review #1 MUST NOT advance Master Review #2 progress!
    streamHooks[0]!({ phase: 'content', chars: 50_000 });
    expect(runtime.read().document.refinement.progress).toBe(progressBeforeStale);

    // Resolving stale Master Review #1 MUST NOT clear pendingChunks or Master Review #2 state!
    resolvers[0]!({ rawContent: JSON.stringify({ ops: [] }), latencyMs: 10 });
    await stop1;
    expect(runtime.read().document.refinement.phase).toBe('deep_review');
    expect(runtime.read().capture.pendingChunks).toBeGreaterThanOrEqual(1);

    // Deleting the lecture cancels Master Review #2 cleanly
    await runtime.submit('notebook.deleteLecture', { lectureId });
    expect(runtime.read().document.refinement.phase).toBe('idle');

    resolvers[1]!({ rawContent: JSON.stringify({ ops: [] }), latencyMs: 10 });
    await stop2;
    expect(runtime.read().document.refinement.phase).toBe('idle');
    expect(consolidateDrafts).toHaveBeenCalledTimes(2);

    runtime.dispose();
  });

  it('prevents a late mic error from a cancelled start from clobbering an already-stopped lecture and replies INTERNAL_ERROR on unexpected factory throws', async () => {
    const win = createMockEventWindow();
    let releaseStart0!: () => void;
    let triggerLateMicError!: () => void;
    let factoryCall = 0;

    const factory: BrowserAudioSessionFactory = (callbacks) => {
      factoryCall += 1;
      if (factoryCall === 1) {
        triggerLateMicError = () => {
          callbacks.onMicError('Allow microphone access in your browser to start recording.');
        };
        return {
          start: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                releaseStart0 = resolve;
              }),
          ),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      }
      throw new Error('Unexpected factory crash');
    };

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off' },
    });
    const course = store.saveCourse({ title: 'Security', colorHex: '#2563EB' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // Seed completed lecture with durationMs=10_000, then reopen it (blocks in start())
    const lec = store.createLecture(course.id, 'Auth Flow');
    createdLectureIds.push(lec.id);
    store.updateLecture(lec.id, { status: 'COMPLETED', endedAt: 1000, durationMs: 10_000 });

    const reopenPromise = runtime.submit('capture.resume', { lectureId: lec.id });
    await vi.waitFor(() => expect(releaseStart0).toBeDefined());

    // Stop cancels the in-flight start and sets new endedAt > 1000
    await runtime.submit('capture.stop', { lectureId: lec.id });
    const stoppedEndedAt = store.getLectures().find((l) => l.id === lec.id)!.endedAt!;
    expect(stoppedEndedAt).toBeGreaterThan(1000);

    // Late onMicError arrives from the cancelled session -> MUST NOT clobber stoppedEndedAt back to 1000!
    triggerLateMicError();
    releaseStart0();
    await reopenPromise;
    expect(store.getLectures().find((l) => l.id === lec.id)?.endedAt).toBe(stoppedEndedAt);

    // Unexpected synchronous throw from factory -> replies INTERNAL_ERROR cleanly instead of unhandled rejection
    const crashReply = await runtime.submit('capture.start', {
      courseId: course.id,
      title: 'Crash Test',
    });
    expect(crashReply.ok).toBe(false);
    if (!crashReply.ok) {
      expect(crashReply.error.code).toBe('INTERNAL_ERROR');
      expect(crashReply.error.userMessage).toBe('Could not start recording right now.');
    }

    runtime.dispose();
  });

  it('respects saveLocalAudioBackup: false across continuations while preserving prior Part-1 backups when toggled off', async () => {
    const win = createMockEventWindow();
    const part0Blob = makeSpeechWavBlob(1, 240);
    const part1Blob = makeSpeechWavBlob(1, 300);
    const savedPart0Blob = makeSpeechWavBlob(1, 360);
    const unsavedPart1Blob = makeSpeechWavBlob(1, 420);
    const audio = createControlledSessionFactory([
      { stopBlob: part0Blob },
      { stopBlob: part1Blob },
      { stopBlob: savedPart0Blob },
      { stopBlob: unsavedPart1Blob },
    ]);
    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(async () => ({
        rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
        latencyMs: 10,
      })),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 10,
      })),
    };
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: false },
    });
    const course = store.saveCourse({ title: 'Privacy', colorHex: '#0F766E' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // Case A: saveLocalAudioBackup = false throughout Part 1 and Part 2
    await runtime.submit('capture.start', { courseId: course.id, title: 'No Backup Session' });
    const lecNoBackup = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecNoBackup);
    audio.sessions[0]!.callbacks.onLevel(-20, 6_000);
    audio.sessions[0]!.callbacks.onAudioCheckpoint?.(part0Blob, 6_000, 6_000);
    await runtime.submit('capture.stop', { lectureId: lecNoBackup });
    expect(await loadLectureAudioSegments(lecNoBackup)).toHaveLength(0);
    expect(store.getLectures().find((l) => l.id === lecNoBackup)?.durationMs).toBe(6_000);

    const contA = await runtime.submit('capture.resume', { lectureId: lecNoBackup });
    expect(contA.ok).toBe(true);
    expect(audio.sessions[1]!.callbacks.initialElapsedMs).toBe(6_000);
    audio.sessions[1]!.callbacks.onLevel(-20, 10_000);
    await runtime.submit('capture.stop', { lectureId: lecNoBackup });
    expect(await loadLectureAudioSegments(lecNoBackup)).toHaveLength(0);
    expect(store.getLectures().find((l) => l.id === lecNoBackup)?.durationMs).toBe(10_000);

    // Case B: Part 1 saved with backup ON, then backup toggled OFF before Part 2 -> Part 1 preserved!
    await runtime.submit('vault.updatePreferences', { saveLocalAudioBackup: true });
    await runtime.submit('capture.start', { courseId: course.id, title: 'Mixed Backup Session' });
    const lecMixed = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecMixed);
    audio.sessions[2]!.callbacks.onLevel(-20, 5_000);
    await runtime.submit('capture.stop', { lectureId: lecMixed });
    expect(await loadLectureAudioSegments(lecMixed)).toHaveLength(1);

    await runtime.submit('vault.updatePreferences', { saveLocalAudioBackup: false });
    const contB = await runtime.submit('capture.resume', { lectureId: lecMixed });
    expect(contB.ok).toBe(true);
    expect(audio.sessions[3]!.callbacks.initialElapsedMs).toBe(5_000);
    audio.sessions[3]!.callbacks.onLevel(-20, 9_000);
    audio.sessions[3]!.callbacks.onAudioCheckpoint?.(unsavedPart1Blob, 4_000, 9_000);
    await runtime.submit('capture.stop', { lectureId: lecMixed });

    const remainingSegments = await loadLectureAudioSegments(lecMixed);
    expect(remainingSegments).toHaveLength(1);
    expect(remainingSegments[0]!.blob).toBe(savedPart0Blob);
    expect(store.getLectures().find((l) => l.id === lecMixed)?.durationMs).toBe(9_000);

    runtime.dispose();
  });

  it('re-applies pause when capture.pause fires while session.start() is still awaiting permission', async () => {
    let releaseStart!: () => void;
    const audio = createControlledSessionFactory([
      {
        startPromise: () =>
          new Promise<void>((resolve) => {
            releaseStart = resolve;
          }),
      },
    ]);
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: false },
    });
    const course = store.saveCourse({ title: 'Physics', colorHex: '#2563EB' });
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      targetWindow: createMockEventWindow() as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const startPromise = runtime.submit('capture.start', { courseId: course.id, title: 'Pending Pause' });
    await vi.waitFor(() => expect(audio.sessions).toHaveLength(1));
    const lectureId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lectureId);

    await runtime.submit('capture.pause', { lectureId });
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    expect(audio.sessions[0]!.pause).toHaveBeenCalledTimes(1);

    releaseStart();
    const startReply = await startPromise;
    expect(startReply.ok).toBe(true);
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    expect(audio.sessions[0]!.pause).toHaveBeenCalledTimes(2);
    expect(store.getLectures().find((l) => l.id === lectureId)?.status).toBe('PAUSED');

    runtime.dispose();
  });

  it('truncates checkpointed continuation segment when saveLocalAudioBackup is toggled off mid-continuation and syncs BrowserLiveAdapter preference', async () => {
    const seg0Blob = makeSpeechWavBlob(1, 240);
    const seg1CheckpointBlob = makeSpeechWavBlob(1, 360);
    const seg1StopBlob = makeSpeechWavBlob(1, 420);
    const audio = createControlledSessionFactory([
      { stopBlob: seg0Blob },
      { stopBlob: seg1StopBlob },
    ]);
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: true },
    });
    const course = store.saveCourse({ title: 'History', colorHex: '#7C3AED' });
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      targetWindow: createMockEventWindow() as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.start', { courseId: course.id, title: 'Mid-Toggle Backup' });
    const lecId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecId);
    audio.sessions[0]!.callbacks.onLevel(-20, 4_000);
    await runtime.submit('capture.stop', { lectureId: lecId });
    expect(await loadLectureAudioSegments(lecId)).toHaveLength(1);

    // Continue with backup still ON, write checkpoint for segment 1, then turn backup OFF before End
    await runtime.submit('capture.resume', { lectureId: lecId });
    audio.sessions[1]!.callbacks.onLevel(-20, 9_000);
    audio.sessions[1]!.callbacks.onAudioCheckpoint?.(seg1CheckpointBlob, 5_000, 9_000);
    await vi.waitFor(async () => expect(await loadLectureAudioSegments(lecId)).toHaveLength(2));

    await runtime.submit('vault.updatePreferences', { saveLocalAudioBackup: false });
    await runtime.submit('capture.stop', { lectureId: lecId });

    const kept = await loadLectureAudioSegments(lecId);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.blob).toBe(seg0Blob);
    runtime.dispose();

    // readStoredStudioCapturePreferences & BrowserLiveAdapter respect saveLocalAudioBackup: false
    const memStorage = makeMemoryStorage();
    expect(readStoredStudioCapturePreferences(memStorage).saveLocalAudioBackup).toBe(false);
    memStorage.setItem(STUDIO_PREFS_STORAGE_KEY, JSON.stringify({ saveLocalAudioBackup: true }));
    expect(readStoredStudioCapturePreferences(memStorage).saveLocalAudioBackup).toBe(true);
    memStorage.setItem(STUDIO_PREFS_STORAGE_KEY, JSON.stringify({ saveLocalAudioBackup: false }));
    expect(readStoredStudioCapturePreferences(memStorage).saveLocalAudioBackup).toBe(false);

    const adapterAudio = createControlledSessionFactory([{ stopBlob: seg0Blob }]);
    const adapterStore = new PcNotebookStore({ storage: memStorage, secretStorage: makeMemoryStorage() });
    const adapterCourse = adapterStore.saveCourse({ title: 'AdapterPrivacy', colorHex: '#0F766E' });
    const adapter = new BrowserLiveAdapter({
      store: adapterStore,
      audioSessionFactory: adapterAudio.factory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      getStudioPreferences: () => readStoredStudioCapturePreferences(memStorage),
    });
    adapter.send({ type: 'StartLecture', payload: { courseId: adapterCourse.id, title: 'No Save' } });
    await vi.waitFor(() => expect(adapterAudio.sessions).toHaveLength(1));
    const adapterLecId = adapterStore.getActiveLectureId()!;
    createdLectureIds.push(adapterLecId);
    adapterAudio.sessions[0]!.callbacks.onAudioCheckpoint?.(seg0Blob, 2_000, 2_000);
    adapter.send({ type: 'StopLecture', payload: { lectureId: adapterLecId } });
    await vi.waitFor(() =>
      expect(adapterStore.getLectures().find((l) => l.id === adapterLecId)?.status).toBe('COMPLETED'),
    );
    expect(await loadLectureAudioSegments(adapterLecId)).toHaveLength(0);
    adapter.dispose();
  });

  it('defensively re-pauses active session when capture.pause races with an in-flight capture.resume and stops session on start() throw', async () => {
    let releaseResume!: () => void;
    const audio = createControlledSessionFactory([
      {
        resumePromise: () =>
          new Promise<void>((resolve) => {
            releaseResume = resolve;
          }),
      },
      { failStartWith: 'throw' },
    ]);
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: false },
    });
    const course = store.saveCourse({ title: 'Audio Races', colorHex: '#2563EB' });
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      targetWindow: createMockEventWindow() as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Live pause -> capture.resume awaits session.resume() -> capture.pause races in -> epoch mismatch defensively re-pauses
    await runtime.submit('capture.start', { courseId: course.id, title: 'Pause During Resume' });
    const lecId = runtime.read().capture.lectureId!;
    createdLectureIds.push(lecId);

    await runtime.submit('capture.pause', { lectureId: lecId });
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    expect(audio.sessions[0]!.pause).toHaveBeenCalledTimes(1);

    const resumePromise = runtime.submit('capture.resume', { lectureId: lecId });
    await vi.waitFor(() => expect(releaseResume).toBeDefined());

    await runtime.submit('capture.pause', { lectureId: lecId });
    expect(audio.sessions[0]!.pause).toHaveBeenCalledTimes(2);

    releaseResume();
    const resumeReply = await resumePromise;
    expect(resumeReply.ok).toBe(false);
    if (!resumeReply.ok) {
      expect(resumeReply.error.code).toBe('CONFLICT');
    }
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    expect(audio.sessions[0]!.pause).toHaveBeenCalledTimes(3);

    await runtime.submit('capture.stop', { lectureId: lecId });

    // 2. Unexpected throw during session.start() stops session on rollback so hardware tracks cannot leak
    const failedStart = await runtime.submit('capture.start', {
      courseId: course.id,
      title: 'Start Throw Rollback',
    });
    expect(failedStart.ok).toBe(false);
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(audio.sessions[1]!.stop).toHaveBeenCalledTimes(1);

    runtime.dispose();
  });

  it('retains rebuild lock until unwind and never wedges pendingChunksOverride at 0 when a lecture is deleted mid-rebuild', async () => {
    const segBlob = makeSpeechWavBlob(2, 280);
    const audio = createControlledSessionFactory([{}]);
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultPreferences: { finalReviewDepth: 'off', saveLocalAudioBackup: false },
    });
    const course = store.saveCourse({ title: 'Rebuild Race', colorHex: '#0F766E' });
    const lec1 = store.createLecture(course.id, 'Delete Mid Rebuild');
    const lec2 = store.createLecture(course.id, 'Concurrent Neighbor');
    createdLectureIds.push(lec1.id, lec2.id);
    store.updateLecture(lec1.id, { status: 'COMPLETED', durationMs: 2_000, audioPath: 'l1.wav' });
    store.updateLecture(lec2.id, { status: 'COMPLETED', durationMs: 2_000, audioPath: 'l2.wav' });
    await saveLectureAudioSegment(lec1.id, 0, segBlob, 2_000);
    await saveLectureAudioSegment(lec2.id, 0, segBlob, 2_000);

    let markRebuildChunkStarted!: () => void;
    const rebuildChunkStarted = new Promise<void>((resolve) => {
      markRebuildChunkStarted = resolve;
    });
    let releaseRebuildChunk!: () => void;
    const rebuildChunkGate = new Promise<void>((resolve) => {
      releaseRebuildChunk = resolve;
    });
    let releaseLiveChunk!: () => void;
    const liveChunkGate = new Promise<void>((resolve) => {
      releaseLiveChunk = resolve;
    });

    let completeCalls = 0;
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      sleep: vi.fn(async () => {}),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async () => {
          completeCalls += 1;
          if (completeCalls === 1) {
            markRebuildChunkStarted();
            await rebuildChunkGate;
            return {
              rawContent: JSON.stringify({
                verbatim_heard: 'Deleted lecture chunk',
                no_lecture_content: false,
                ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Must not commit' }],
              }),
              latencyMs: 10,
            };
          }
          await liveChunkGate;
          return {
            rawContent: JSON.stringify({ verbatim_heard: '', no_lecture_content: true, ops: [] }),
            latencyMs: 10,
          };
        }),
        consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      },
      targetWindow: createMockEventWindow() as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    // 1. Start rebuild on L1 and wait until its chunk request is in-flight
    const rebuildL1 = runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lec1.id,
    });
    await rebuildChunkStarted;

    // 2. Delete L1 while rebuild chunk request is still awaiting HTTP
    await runtime.submit('notebook.deleteLecture', { lectureId: lec1.id });
    expect(runtime.read().capture.pendingChunks).toBe(0);

    // 3. While L1's rebuild is unwinding, concurrent rebuild on L2 and capture.start MUST be blocked (lock retained)
    const overlapRebuild = await runtime.submit('notebook.runAssistant', {
      action: 'rebuild',
      lectureId: lec2.id,
    });
    expect(overlapRebuild.ok).toBe(false);
    if (!overlapRebuild.ok) {
      expect(overlapRebuild.error.code).toBe('CONFLICT');
    }

    const overlapStart = await runtime.submit('capture.start', {
      courseId: course.id,
      title: 'Blocked Until Unwind',
    });
    expect(overlapStart.ok).toBe(false);
    if (!overlapStart.ok) {
      expect(overlapStart.error.code).toBe('CONFLICT');
    }

    // 4. Release L1's in-flight chunk so rebuild unwinds cleanly without wedging pendingChunksOverride = 0
    releaseRebuildChunk();
    const l1Reply = await rebuildL1;
    expect(l1Reply.ok).toBe(false);
    expect(store.getBlocks(lec1.id)).toEqual([]);

    // 5. Start a new live recording and enqueue 3 speech chunks -> pendingChunks MUST reflect 3 (not wedged at 0)
    const liveStart = await runtime.submit('capture.start', {
      courseId: course.id,
      title: 'Post-Delete Live Capture',
    });
    expect(liveStart.ok).toBe(true);
    const liveId = runtime.read().capture.lectureId!;
    createdLectureIds.push(liveId);

    const wavBytes = encodePcm16Wav(new Float32Array(1600), 16_000);
    audio.sessions[0]!.callbacks.onSpeechChunk({ wavBytes, startMs: 0, endMs: 2_000 });
    audio.sessions[0]!.callbacks.onSpeechChunk({ wavBytes, startMs: 2_000, endMs: 4_000 });
    audio.sessions[0]!.callbacks.onSpeechChunk({ wavBytes, startMs: 4_000, endMs: 6_000 });

    expect(runtime.read().capture.pendingChunks).toBe(3);

    releaseLiveChunk();
    await vi.waitFor(() => expect(runtime.read().capture.pendingChunks).toBe(0));
    runtime.dispose();
  });
});
