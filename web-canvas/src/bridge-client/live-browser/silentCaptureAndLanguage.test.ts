import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime, type HostRuntime } from '../hostRuntime';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { convertCloudMutationsToBlockDeltas } from '../pwa/hostedSynthesisBridge';
import type { AppSettings, NoteBlock } from '../types';
import { PcAiClient } from './pcAiClient';
import {
  buildLiveSystemPrompt,
  buildMasterReviewSystemPrompt,
} from './pcAiPipeline';
import {
  encodePcm16Wav,
  hasAudibleSpeechInWav,
  VadChunkSegmenter,
} from './pcAudioDsp';
import type { BrowserAudioSessionCallbacks } from './pcAudioEngine';

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  apiKey: 'test-key-not-real',
  liveModel: 'gemini-2.5-flash',
  consolidatorModel: 'gemini-2.5-pro',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeSilentWav(durationSec: number): Uint8Array {
  return encodePcm16Wav(new Float32Array(Math.round(durationSec * 16_000)), 16_000);
}

function makeLowHissWav(durationSec: number, amplitude = 0.0015): Uint8Array {
  const count = Math.round(durationSec * 16_000);
  const samples = new Float32Array(count);
  let seed = 1337;
  for (let i = 0; i < count; i += 1) {
    seed = (seed * 16807) % 2147483647;
    samples[i] = ((seed / 2147483647) * 2 - 1) * amplitude;
  }
  return encodePcm16Wav(samples, 16_000);
}

function makeVoicedSpeechWav(durationSec: number): Uint8Array {
  const sr = 16_000;
  const count = Math.round(durationSec * sr);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const t = i / sr;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.5 * t);
    samples[i] =
      env *
      (0.18 * Math.sin(2 * Math.PI * 190 * t) +
        0.11 * Math.sin(2 * Math.PI * 380 * t) +
        0.06 * Math.sin(2 * Math.PI * 570 * t));
  }
  return encodePcm16Wav(samples, sr);
}

let activeRuntime: HostRuntime | null = null;

afterEach(() => {
  activeRuntime?.dispose();
  activeRuntime = null;
  vi.restoreAllMocks();
});

describe('#147 Part A — P0 Silent Capture & Continue-Recording Anti-Hallucination Guard', () => {
  it('hasAudibleSpeechInWav rejects digital silence, low ambient hiss, and single clicks while allowing voiced speech', () => {
    expect(hasAudibleSpeechInWav(makeSilentWav(1.5))).toBe(false);
    expect(hasAudibleSpeechInWav(makeLowHissWav(2.0, 0.0015))).toBe(false);

    // Single brief stop-click transient in 1.5s of silence
    const clickSamples = new Float32Array(24_000);
    for (let i = 0; i < 64; i += 1) {
      clickSamples[1000 + i] = 0.3 * Math.sin((Math.PI * i) / 64);
    }
    expect(hasAudibleSpeechInWav(encodePcm16Wav(clickSamples, 16_000))).toBe(false);

    // Genuine harmonic human-band speech passes
    expect(hasAudibleSpeechInWav(makeVoicedSpeechWav(1.5))).toBe(true);
  });

  it('VadChunkSegmenter rejects 1.5s silent/ambient continue-recording flushRemaining with 0 chunks', () => {
    const emitted: number[] = [];
    const vad = new VadChunkSegmenter({
      sampleRate: 16_000,
      cadence: 'responsive',
      initialElapsedMs: 120_000,
      onChunk: (chunk) => emitted.push(chunk.samples.length),
    });

    let seed = 42;
    for (let f = 0; f < 48; f += 1) {
      const frame = new Float32Array(512);
      for (let i = 0; i < frame.length; i += 1) {
        seed = (seed * 16807) % 2147483647;
        frame[i] = ((seed / 2147483647) * 2 - 1) * 0.0012;
      }
      vad.pushFrame(frame);
    }
    vad.flushRemaining();
    expect(emitted).toHaveLength(0);
  });

  it('PcAiClient.completeAudioChunk short-circuits silent PCM16 WAV with 0 fetch calls', async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const client = new PcAiClient({ fetchImpl: fetchMock });

    const res = await client.completeAudioChunk(
      TEST_SETTINGS,
      'sys',
      'ctx',
      makeSilentWav(2.0),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(res.rawContent)).toEqual({
      verbatim_heard: '',
      no_lecture_content: true,
      ops: [],
    });
  });

  it('BrowserLiveHostLink blocks silent Continue Recording with 0 LLM calls, 0 hallucinated blocks, and returns noSpeechDetected', async () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Operating Systems', colorHex: '#2563EB', glossaryHint: '' });
    const existingLecture = store.createLecture(course.id, 'Lecture 1');
    store.applyUserCreateBlock({
      lectureId: existingLecture.id,
      type: 'h2',
      contentMd: 'Process Scheduling',
      audioStartMs: 0,
      audioEndMs: 10_000,
    });
    store.updateLecture(existingLecture.id, {
      status: 'COMPLETED',
      endedAt: Date.now(),
      durationMs: 60_000,
    });

    const completeAudioChunkSpy = vi.fn();
    const consolidateDraftsSpy = vi.fn();
    let activeCallbacks: BrowserAudioSessionCallbacks | null = null;

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: (cb) => {
        activeCallbacks = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: completeAudioChunkSpy,
        consolidateDrafts: consolidateDraftsSpy,
      },
      enableWebSpeechPreview: false,
    });

    const runtime = createHostRuntime(link);
    activeRuntime = runtime;
    runtime.start();

    const resumeReply = await runtime.submit('capture.resume', { lectureId: existingLecture.id });
    expect(resumeReply.ok).toBe(true);
    expect(activeCallbacks).not.toBeNull();

    activeCallbacks!.onLevel(-58, 62_500);
    activeCallbacks!.onSpeechChunk({
      wavBytes: makeSilentWav(2.0),
      startMs: 60_000,
      endMs: 62_000,
    });

    const stopReply = await runtime.submit('capture.stop', { lectureId: existingLecture.id });
    expect(stopReply.ok).toBe(true);
    expect((stopReply.ok ? stopReply.data : null) as { noSpeechDetected?: boolean }).toEqual({
      noSpeechDetected: true,
    });
    expect(completeAudioChunkSpy).not.toHaveBeenCalled();
    expect(consolidateDraftsSpy).not.toHaveBeenCalled();
    expect(store.getActiveBlocks(existingLecture.id)).toHaveLength(1);
    expect(store.getActiveBlocks(existingLecture.id)[0]?.contentMd).toBe('Process Scheduling');
  });

  it('hostedSynthesisBridge anchors newly inserted Continue-Recording blocks with (0,0) timestamps to defaultAudioStartMs instead of 00:00', () => {
    const existingBlock: NoteBlock = {
      id: 'blk_existing_0',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'h2',
      contentMd: 'Original Intro',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 5_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 100,
    };

    const deltas = convertCloudMutationsToBlockDeltas(
      'lec_1',
      [
        {
          type: 'insert',
          afterBlockId: 'blk_existing_0',
          block: {
            id: 'blk_new_continued',
            type: 'bullet',
            contentMd: 'Continued topic point',
            codeLang: null,
            calloutKind: null,
            audioStartMs: 0,
            audioEndMs: 0,
            status: 'draft',
          },
        },
        {
          type: 'update',
          block: {
            id: 'blk_existing_0',
            type: 'h2',
            contentMd: 'Original Intro Refined',
            codeLang: null,
            calloutKind: null,
            audioStartMs: 0,
            audioEndMs: 5_000,
            status: 'stable',
          },
        },
      ],
      {
        existingBlocks: [existingBlock],
        nextRevision: 2,
        nowMs: 200,
        defaultAudioStartMs: 240_000,
        defaultAudioEndMs: 252_000,
      },
    );

    expect(deltas).toHaveLength(2);
    const inserted = deltas[0];
    expect(inserted?.type).toBe('insert');
    if (inserted?.type === 'insert') {
      expect(inserted.block.audioStartMs).toBe(240_000);
      expect(inserted.block.audioEndMs).toBe(252_000);
    }
    const updated = deltas[1];
    expect(updated?.type).toBe('update');
    if (updated?.type === 'update') {
      expect(updated.block.audioStartMs).toBe(0);
    }
  });
});

describe('#147 Part B — Smart Note Language Prompts (Guardrail S11)', () => {
  it('builds smart technical-term language directives without OOP examples', () => {
    const autoPrompt = buildLiveSystemPrompt('', {
      summaryStyle: 'auto',
      noteLanguage: 'auto',
      customSummaryPrompt: '',
      finalReviewDepth: 'standard',
      capturePace: 'balanced',
    });
    expect(autoPrompt).toMatch(/machine learning/i);
    expect(autoPrompt).toMatch(/never.*transliterate/i);
    expect(autoPrompt).not.toMatch(/Object-Oriented Programming/i);

    const jaPrompt = buildLiveSystemPrompt('', {
      summaryStyle: 'study',
      noteLanguage: 'ja',
      customSummaryPrompt: '',
      finalReviewDepth: 'standard',
      capturePace: 'balanced',
    });
    expect(jaPrompt).toContain('Japanese');
    expect(jaPrompt).not.toMatch(/Object-Oriented Programming/i);

    const masterViPrompt = buildMasterReviewSystemPrompt('Raft', {
      summaryStyle: 'study',
      noteLanguage: 'vi',
      customSummaryPrompt: '',
      finalReviewDepth: 'thorough',
      capturePace: 'balanced',
    });
    expect(masterViPrompt).toContain('Vietnamese');
    expect(masterViPrompt).not.toMatch(/Object-Oriented Programming/i);
  });
});
