// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import { applySanitizedOpsToBlocks, LiveNoteSynthesisEngine } from './pcAiPipeline';
import { PcNotebookStore } from './pcStorage';
import type { BrowserAudioSessionCallbacks } from './pcAudioEngine';
import { makeMemStorage } from '../../shared/testStorage';

const SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'deepseek-chat',
  consolidatorModel: 'deepseek-chat',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function patchReply(ops: Array<Record<string, unknown>>, verbatimHeard = ''): string {
  return JSON.stringify({
    verbatim_heard: verbatimHeard,
    no_lecture_content: false,
    ops,
  });
}

class FakeSpeechRecognition {
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  lang = '';
  onresult: ((ev: unknown) => void) | null = null;
  onerror: ((ev: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('LiveNoteSynthesisEngine.processTranscriptChunk', () => {
  function makeEngine(completeTextChunk: ReturnType<typeof vi.fn>) {
    return new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        completeTextChunk: completeTextChunk as unknown as (
          settings: AppSettings,
          systemPrompt: string,
          userContext: string,
          transcript: string,
          onPartialVerbatim?: (text: string) => void,
        ) => Promise<{ rawContent: string; latencyMs: number }>,
        consolidateDrafts: vi.fn(),
      },
    });
  }

  it('structures text without asking for audio and records the spoken slice', async () => {
    const seenContexts: string[] = [];
    const seenTranscripts: string[] = [];
    const completeTextChunk = vi.fn(
      async (_s: AppSettings, _sys: string, ctx: string, transcript: string) => {
        seenContexts.push(ctx);
        seenTranscripts.push(transcript);
        return {
          rawContent: patchReply([
            { op: 'append_block', type: 'bullet', content_md: 'Sắp xếp nhanh có độ phức tạp $O(n\\log n)$.' },
          ]),
          latencyMs: 15,
        };
      },
    );

    let blocks: NoteBlock[] = [];
    let revision = 1;
    const synthesis = makeEngine(completeTextChunk);

    const first = await synthesis.processTranscriptChunk({
      lectureId: 'lec_text',
      glossaryHint: 'quick sort',
      settings: SETTINGS,
      getCurrentBlocks: () => blocks,
      transcript: 'hôm nay học sắp xếp nhanh',
      startMs: 0,
      endMs: 4000,
    });

    expect(completeTextChunk).toHaveBeenCalledTimes(1);
    expect(seenTranscripts[0]).toBe('hôm nay học sắp xếp nhanh');
    expect(first.committed).toBe(true);
    expect(first.ops).toHaveLength(1);
    expect(JSON.stringify(first.ops[0])).toContain('O(n\\\\log n)');

    blocks = applySanitizedOpsToBlocks('lec_text', blocks, ++revision, first.ops).blocks;
    expect(blocks).toHaveLength(1);

    // The speaker's own words stand in for verbatim_heard when the model
    // returns none, so the live caption and coverage still see the speech.
    expect(first.displayTranscript).toContain('sắp xếp nhanh');

    const second = await synthesis.processTranscriptChunk({
      lectureId: 'lec_text',
      glossaryHint: 'quick sort',
      settings: SETTINGS,
      getCurrentBlocks: () => blocks,
      transcript: 'độ phức tạp trung bình là n log n',
      startMs: 4000,
      endMs: 8000,
    });
    expect(second.committed).toBe(true);
    // Previous speech is carried as boundary context, not re-sent as new notes.
    expect(seenContexts[1]).toContain('LAST_BOUNDARY_TAIL');
    expect(seenContexts[1]).toContain('sắp xếp nhanh');
  });

  /**
   * An engine whose text answers are recorded, so a case can assert on the
   * context the model saw. Returns the engine plus the captured contexts.
   */
  function makeRecordingEngine() {
    const seenContexts: string[] = [];
    const completeTextChunk = vi.fn(async (_s: AppSettings, _sys: string, ctx: string) => {
      seenContexts.push(ctx);
      return { rawContent: patchReply([]), latencyMs: 5 };
    });
    const synthesis = makeEngine(completeTextChunk);
    return { synthesis, seenContexts };
  }

  /**
   * Runs one text-structuring pass for a lecture and returns the context the
   * model saw, so a case can change one field and assert on the rest.
   */
  async function runTranscriptPass(
    synthesis: LiveNoteSynthesisEngine,
    lectureId: string,
    transcript: string,
    startMs: number,
    endMs: number,
  ): Promise<{ committed: boolean; ops: unknown[]; displayTranscript: string | null }> {
    return (await synthesis.processTranscriptChunk({
      lectureId,
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => [],
      transcript,
      startMs,
      endMs,
    })) as { committed: boolean; ops: unknown[]; displayTranscript: string | null };
  }

  it('forgets the lecture transcript once the lecture is cleared', async () => {
    const { synthesis, seenContexts } = makeRecordingEngine();

    await runTranscriptPass(synthesis, 'lec_clear', 'nội dung cũ', 0, 1000);
    synthesis.clearLecture('lec_clear');
    await runTranscriptPass(synthesis, 'lec_clear', 'nội dung mới', 1000, 2000);

    expect(seenContexts[1]).not.toContain('nội dung cũ');
  });

  it('carries the meeting speaker names into the text path like the audio path', async () => {
    const { synthesis, seenContexts } = makeRecordingEngine();

    synthesis.addMeetingCaptionHint('lec_hints', {
      speaker: 'Cô Lan',
      text: 'Hôm nay chúng ta học về vectơ.',
    });
    await runTranscriptPass(synthesis, 'lec_hints', 'hôm nay học về vectơ', 0, 1000);

    expect(seenContexts[0]).toContain('MEETING_CAPTIONS:');
    expect(seenContexts[0]).toContain('Cô Lan');
  });

  it('drops the result when the queue moved on and refuses a client that cannot structure text', async () => {
    const completeTextChunk = vi.fn(async () => ({
      rawContent: patchReply([{ op: 'append_block', type: 'bullet', content_md: 'bỏ' }]),
      latencyMs: 5,
    }));
    const synthesis = makeEngine(completeTextChunk);

    const stale = await synthesis.processTranscriptChunk({
      lectureId: 'lec_stale',
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => [],
      transcript: 'đã cũ',
      startMs: 0,
      endMs: 100,
      shouldCommit: () => false,
    });
    expect(stale).toEqual({ committed: false, displayTranscript: null, ops: [] });

    const noText = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
    });
    await expect(
      noText.processTranscriptChunk({
        lectureId: 'lec_no_text',
        glossaryHint: '',
        settings: SETTINGS,
        getCurrentBlocks: () => [],
        transcript: 'xin chào',
        startMs: 0,
        endMs: 100,
      }),
    ).rejects.toThrow('This server cannot structure a text transcript.');
  });
});

describe('BrowserLiveAdapter transcript capture', () => {
  /**
   * A `BrowserLiveAdapter` wired to a fake audio session and the given model
   * behaviour. The two capture cases share every line of this scaffolding, so
   * keeping it here keeps the pair from drifting apart.
   */
  function startAdapter(aiClient: {
    completeAudioChunk: ReturnType<typeof vi.fn>;
    completeTextChunk?: ReturnType<typeof vi.fn>;
    consolidateDrafts?: ReturnType<typeof vi.fn>;
  }) {
    const callbacks: { current: BrowserAudioSessionCallbacks | null } = { current: null };
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        callbacks.current = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: aiClient.completeAudioChunk,
        completeTextChunk: aiClient.completeTextChunk,
        consolidateDrafts: aiClient.consolidateDrafts ?? vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 }),
      } as unknown as import('./pcAiPipeline').PcAiClientLike,
    });
    return { adapter, store, callbacks };
  }

  it('turns browser speech into notes through the text path and never sends the audio', async () => {
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true });

    const seenTranscripts: string[] = [];
    const completeTextChunk = vi.fn(
      async (_s: AppSettings, _sys: string, _ctx: string, transcript: string) => {
        seenTranscripts.push(transcript);
        return {
          rawContent: patchReply([{ op: 'append_block', type: 'bullet', content_md: 'Định lý được phát biểu.' }]),
          latencyMs: 12,
        };
      },
    );
    const completeAudioChunk = vi.fn();

    const { adapter, store, callbacks } = startAdapter({ completeAudioChunk, completeTextChunk });
    store.updateEndpoint({ liveModel: 'deepseek-chat' }, { apiKey: 'sk-test' });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Cấu trúc dữ liệu', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Buổi 1' } });
    await vi.waitFor(() => expect(callbacks.current).not.toBeNull());

    const speech = Array.from({ length: 40 }, (_, i) => `khái niệm ${i}`).join(' ');
    expect(speech.length).toBeGreaterThan(160);
    callbacks.current!.onSpeechResult?.(speech, true);

    await vi.waitFor(() => expect(store.getBlocks(store.getActiveLectureId()!)).toHaveLength(1));
    expect(completeTextChunk).toHaveBeenCalledTimes(1);
    expect(seenTranscripts[0]).toContain('khái niệm 0');
    // Recording still produced clips, but in transcript mode they carry no audio.
    callbacks.current!.onSpeechChunk({ wavBytes: new Uint8Array([1, 2, 3]), startMs: 0, endMs: 1000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(completeAudioChunk).not.toHaveBeenCalled();

    adapter.dispose();
  });

  it('keeps the audio path for a model that can hear speech itself', async () => {
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    Object.defineProperty(navigator, 'webdriver', { value: false, configurable: true });

    const completeAudioChunk = vi.fn(async () => ({
      rawContent: patchReply([{ op: 'append_block', type: 'bullet', content_md: 'Nghe trực tiếp.' }], 'nghe trực tiếp'),
      latencyMs: 20,
    }));
    const completeTextChunk = vi.fn();

    const { adapter, store, callbacks } = startAdapter({ completeAudioChunk, completeTextChunk });
    store.updateEndpoint({ liveModel: 'gemini-4-hydrogen-low' }, { apiKey: 'sk-test' });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Vật lý', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Buổi 1' } });
    await vi.waitFor(() => expect(callbacks.current).not.toBeNull());

    expect(callbacks.current!.onSpeechResult).toBeUndefined();
    callbacks.current!.onSpeechChunk({ wavBytes: new Uint8Array([1, 2, 3]), startMs: 0, endMs: 1000 });

    await vi.waitFor(() => expect(store.getBlocks(store.getActiveLectureId()!)).toHaveLength(1));
    expect(completeAudioChunk).toHaveBeenCalledTimes(1);
    expect(completeTextChunk).not.toHaveBeenCalled();

    adapter.dispose();
  });
});
