import { afterEach, describe, expect, it, vi } from 'vitest';
import { getQaStreamState, subscribeQaStream, type QaStreamState } from '../index';
import type { RefinementStatus } from '../transport';
import type { AppSettings, KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  PcAiClient,
  type AskStreamEvent,
  type ConsolidateStreamEvent,
} from './pcAiClient';
import { type BrowserAudioSessionCallbacks, encodePcm16Wav } from './pcAudioEngine';
import { PcNotebookStore } from './pcStorage';
import {
  buildTutorRequest,
  isJsonNoteEditStreamPrefix,
  mapAskStreamEventToQaState,
  resetQaStreamState,
  runLiveLectureQaTurn,
  type TutorChatMessage,
} from './pcTutorChat';

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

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

function makeBlock(
  overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'type' | 'contentMd'>,
): NoteBlock {
  return {
    lectureId: 'lec_1',
    sortKey: 'a0001',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 10_000,
    audioEndMs: 20_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 100,
    ...overrides,
  };
}

afterEach(() => {
  resetQaStreamState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('1. Empty/Corrupt WAV Defensive Guard (P2-App-6)', () => {
  it('rejects <= 44-byte, header-only, and zero-data WAV buffers before calling fetch', async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const client = new PcAiClient({ fetchImpl: fetchMock });

    const headerOnlyWav = encodePcm16Wav(new Float32Array(0), 16_000);
    expect(headerOnlyWav.byteLength).toBe(44);

    // RIFF/WAVE buffer > 44B whose data chunk header explicitly declares 0 bytes of PCM
    const zeroDataPaddedWav = new Uint8Array(64);
    zeroDataPaddedWav.set(headerOnlyWav, 0);

    for (const badWav of [
      new Uint8Array(0),
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array(44),
      headerOnlyWav,
      zeroDataPaddedWav,
    ]) {
      await expect(
        client.completeAudioChunk(TEST_SETTINGS, 'sys', 'ctx', badWav),
      ).rejects.toThrow('Recorded audio clip was empty.');
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops empty <= 44-byte WAV chunks in BrowserLiveAdapter without retries or fake audio bookmarks', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    const fetchMock = vi.fn() as unknown as typeof fetch;
    let emitChunk: ((wav: Uint8Array, s: number, e: number) => void) | null = null;

    const adapter = new BrowserLiveAdapter({
      store,
      aiClient: new PcAiClient({ fetchImpl: fetchMock }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });

    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Signals', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Empty Guard' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    const lecId = store.getActiveLectureId()!;
    emitChunk!(encodePcm16Wav(new Float32Array(0), 16_000), 0, 500);

    await vi.waitFor(() => {
      const lastStatus = events
        .filter((e): e is Extract<KotlinToWebMessage, { type: 'AudioStatus' }> => e.type === 'AudioStatus')
        .at(-1);
      expect(lastStatus?.payload.pendingChunks).toBe(0);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.getBlocks(lecId)).toHaveLength(0);
    adapter.dispose();
  });
});

describe('2. PcAiClient SSE Streaming for Ask AI (P1-App-4) & Pass 2/3 Refiner (P2-App-5)', () => {
  it('streams Ask AI SSE incrementally, emits thinking on reasoning_content without leaking it into answerMd, and decodes split UTF-8', async () => {
    const sseText = [
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '', reasoning_content: 'Hidden chain of thought step 1' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Định lý hội tụ tuyệt đối ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'tại [01:08] có độ phức tạp $O(\\log n)$.' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    const fullBytes = new TextEncoder().encode(sseText);
    // Split inside 3-byte UTF-8 sequence for 'ệ' (0xE1 0xBB 0x87) in "tuyệt"
    let utf8Split = -1;
    for (let i = 0; i < fullBytes.length - 2; i += 1) {
      if (fullBytes[i] === 0xe1 && fullBytes[i + 1] === 0xbb && fullBytes[i + 2] === 0x87) {
        utf8Split = i + 1;
        break;
      }
    }
    expect(utf8Split).toBeGreaterThan(0);

    const secondEventIdx = new TextEncoder().encode(
      sseText.slice(0, sseText.indexOf('tại [01:08]')),
    ).length;

    let releaseTail!: () => void;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(fullBytes.subarray(0, utf8Split));
        controller.enqueue(fullBytes.subarray(utf8Split, secondEventIdx));
        await tailGate;
        controller.enqueue(fullBytes.subarray(secondEventIdx));
        controller.close();
      },
    });

    let sentStreamFlag = false;
    const fakeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean; body?: string };
      const inner = body.body ? (JSON.parse(body.body) as { stream?: boolean }) : body;
      sentStreamFlag = inner.stream === true;
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    const events: AskStreamEvent[] = [];
    let settled = false;

    const pending = client
      .askLectureQuestion(
        TEST_SETTINGS,
        [
          { role: 'system', content: 'Static notes context' },
          { role: 'user', content: 'Giải thích định lý?' },
        ],
        (ev) => events.push(ev),
      )
      .then((res) => {
        settled = true;
        return res;
      });

    await vi.waitFor(() => {
      expect(events.some((e) => e.phase === 'thinking')).toBe(true);
      expect(events.some((e) => e.phase === 'content' && e.text.includes('tuyệt đối'))).toBe(true);
    });
    expect(settled).toBe(false);
    expect(sentStreamFlag).toBe(true);

    releaseTail();
    const res = await pending;
    expect(res.answerMd).toBe('Định lý hội tụ tuyệt đối tại [01:08] có độ phức tạp $O(\\log n)$.');
    expect(res.answerMd).not.toContain('Hidden chain of thought');
    expect(res.answerMd).not.toContain('\uFFFD');
  });

  it('handles inline <think> tags and falls back transparently on JSON or HTTP 400 rejecting stream in Ask AI', async () => {
    // 1. Inline <think> inside content stays in thinking phase until </think> closes
    const inlineSse = [
      'data: {"choices":[{"delta":{"content":"<think>analyzing..."}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"done</think>Short answer."}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const inlineClient = new PcAiClient({
      fetchImpl: vi.fn(
        async () =>
          new Response(inlineSse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      ) as unknown as typeof fetch,
    });
    const inlineEvents: AskStreamEvent[] = [];
    const inlineRes = await inlineClient.askLectureQuestion(
      TEST_SETTINGS,
      [{ role: 'user', content: 'Hi' }],
      (ev) => inlineEvents.push(ev),
    );
    expect(inlineEvents[0]).toEqual({ phase: 'thinking', text: '' });
    expect(inlineEvents.at(-1)).toEqual({ phase: 'content', text: 'Short answer.' });
    expect(inlineRes.answerMd).toBe('Short answer.');

    // 2. HTTP 400 rejecting stream retries without stream and parses JSON cleanly
    let calls = 0;
    const seenStreamFlags: Array<boolean | undefined> = [];
    const fallbackClient = new PcAiClient({
      fetchImpl: vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean; body?: string };
        const inner = body.body ? (JSON.parse(body.body) as { stream?: boolean }) : body;
        seenStreamFlags.push(inner.stream);
        if (calls === 1) {
          return new Response('{"error":"stream parameter is not supported"}', {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Fallback JSON answer.' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    const fallbackEvents: AskStreamEvent[] = [];
    const fallbackRes = await fallbackClient.askLectureQuestion(
      TEST_SETTINGS,
      [{ role: 'user', content: 'Explain?' }],
      (ev) => fallbackEvents.push(ev),
    );
    expect(calls).toBe(2);
    expect(seenStreamFlags).toEqual([true, undefined]);
    expect(fallbackRes.answerMd).toBe('Fallback JSON answer.');
    expect(fallbackEvents.at(-1)).toEqual({ phase: 'content', text: 'Fallback JSON answer.' });
  });

  it('streams consolidateDrafts SSE with thinking/content progress while excluding reasoning_content from rawContent and falling back cleanly on JSON/400', async () => {
    const sseBody = [
      'data: {"choices":[{"delta":{"reasoning_content":"Reviewing blocks and verifying formulas..."}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":" Checking entity names."}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"{\\"ops\\":[{\\"op\\":\\"update_block\\","}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\"target_id\\":\\"b1\\",\\"content_md\\":\\"Polished\\",\\"target_status\\":\\"stable\\"}]}"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const streamClient = new PcAiClient({
      fetchImpl: vi.fn(
        async () =>
          new Response(sseBody, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      ) as unknown as typeof fetch,
    });

    const progressEvents: ConsolidateStreamEvent[] = [];
    const res = await streamClient.consolidateDrafts(
      TEST_SETTINGS,
      'sys',
      '{"draft_blocks":[]}',
      undefined,
      (ev) => progressEvents.push(ev),
    );

    expect(progressEvents.filter((e) => e.phase === 'thinking').length).toBe(2);
    expect(progressEvents.filter((e) => e.phase === 'content').length).toBe(2);
    expect(progressEvents[1]!.chars).toBeGreaterThan(progressEvents[0]!.chars);
    expect(res.rawContent).not.toContain('Reviewing blocks');
    expect(JSON.parse(res.rawContent)).toEqual({
      ops: [{ op: 'update_block', target_id: 'b1', content_md: 'Polished', target_status: 'stable' }],
    });

    // Non-streaming JSON fallback also works transparently
    const jsonClient = new PcAiClient({
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: '{"ops":[]}' } }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ) as unknown as typeof fetch,
    });
    const jsonEvents: ConsolidateStreamEvent[] = [];
    const jsonRes = await jsonClient.consolidateDrafts(
      TEST_SETTINGS,
      'sys',
      '{"draft_blocks":[]}',
      undefined,
      (ev) => jsonEvents.push(ev),
    );
    expect(jsonRes.rawContent).toBe('{"ops":[]}');
    expect(jsonEvents).toEqual([{ phase: 'content', chars: 10 }]);
  });
});

describe('3. Ask AI Prefix-Cache Hygiene & Live Streaming Buffering (pcTutorChat)', () => {
  it('moves volatile Recent spoken lines into messages[last] so messages[0] stays byte-identical as live speech changes', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'b1', type: 'h2', contentMd: 'Shortest Paths' }),
      makeBlock({ id: 'b2', type: 'bullet', contentMd: 'Dijkstra requires $w \\ge 0$.' }),
    ];

    const baseCtx = {
      courseTitle: 'Algorithms',
      glossaryHint: 'Dijkstra, Bellman-Ford',
      lectureTitle: 'Graph Search',
      lectureStatus: 'RECORDING' as const,
      blocks,
      priorTurns: [],
      question: 'Why does Dijkstra fail on negative edges?',
    };

    const reqA = buildTutorRequest({
      ...baseCtx,
      recentTranscripts: ['First spoken sentence about priority queues.'],
    });
    const reqB = buildTutorRequest({
      ...baseCtx,
      recentTranscripts: [
        'First spoken sentence about priority queues.',
        '...',
        '…',
        '   ',
        'Second spoken sentence about greedy relaxation.',
      ],
    });
    const reqEmpty = buildTutorRequest({
      ...baseCtx,
      recentTranscripts: [],
    });

    // messages[0] MUST remain 100% byte-identical across all three calls (preserves >2,048-token prefix cache!)
    expect(reqB.messages[0]).toEqual(reqA.messages[0]);
    expect(reqEmpty.messages[0]).toEqual(reqA.messages[0]);
    expect(reqA.messages[0]!.content).not.toContain('Recent spoken lines');
    expect(reqA.messages[0]!.content).not.toContain('First spoken sentence');

    // Volatile spoken lines live in the latest user message, with ellipsis/blank entries stripped
    expect(reqB.messages.at(-1)!.role).toBe('user');
    expect(reqB.messages.at(-1)!.content).toContain('Recent spoken lines:');
    expect(reqB.messages.at(-1)!.content).toContain('Second spoken sentence about greedy relaxation.');
    expect(reqB.messages.at(-1)!.content).toContain('Why does Dijkstra fail on negative edges?');
    expect(reqB.messages.at(-1)!.content).not.toContain('- ...');
    expect(reqB.messages.at(-1)!.content).not.toContain('- …');

    // When recentTranscripts is empty, the user turn stays just the question
    expect(reqEmpty.messages.at(-1)).toEqual({
      role: 'user',
      content: 'Why does Dijkstra fail on negative edges?',
    });
  });

  it('streams prose live via subscribeQaStream and buffers raw JSON / fenced ```json note edits behind updating_notes', async () => {
    expect(isJsonNoteEditStreamPrefix('{"reply_md":"ok","ops":[]}')).toBe(true);
    expect(isJsonNoteEditStreamPrefix('```json\n{"ops":[]}')).toBe(true);
    expect(isJsonNoteEditStreamPrefix('Here is an explanation.')).toBe(false);
    expect(
      mapAskStreamEventToQaState('lec_1', { phase: 'content', text: '```' }).phase,
    ).toBe('thinking');
    expect(
      mapAskStreamEventToQaState('lec_1', { phase: 'content', text: '```python\nprint(1)' }),
    ).toEqual({ lectureId: 'lec_1', phase: 'content', text: '```python\nprint(1)' });

    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Streaming QA');
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'blk_1', lectureId: lecture.id, type: 'paragraph', contentMd: 'Original English note.' }),
    ]);

    const observed: Array<QaStreamState | null> = [];
    const unsub = subscribeQaStream((s) => observed.push(s));

    // 1. Prose Q&A streams live: thinking -> content -> null
    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Explain the note.',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async (_s, _m, onStreamEvent) => {
          onStreamEvent?.({ phase: 'thinking', text: '' });
          onStreamEvent?.({ phase: 'content', text: 'First part' });
          onStreamEvent?.({ phase: 'content', text: 'First part and second part.' });
          return { answerMd: 'First part and second part.', latencyMs: 25 };
        }),
      },
    });

    expect(observed.some((s) => s?.phase === 'thinking')).toBe(true);
    expect(observed).toContainEqual({
      lectureId: lecture.id,
      phase: 'content',
      text: 'First part',
    });
    expect(observed).toContainEqual({
      lectureId: lecture.id,
      phase: 'content',
      text: 'First part and second part.',
    });
    expect(observed.at(-1)).toBeNull();
    expect(getQaStreamState()).toBeNull();

    // 2. JSON note-edit response is buffered as updating_notes — raw JSON NEVER reaches subscribers!
    observed.length = 0;
    const jsonPayload = JSON.stringify({
      reply_md: 'Updated the note cleanly.',
      edit_summary: 'Updated note',
      ops: [
        {
          op: 'update_block',
          target_id: 'blk_1',
          type: 'paragraph',
          content_md: 'Revised note content.',
        },
      ],
    });
    await runLiveLectureQaTurn({
      store,
      lectureId: lecture.id,
      question: 'Rewrite block 1 cleanly.',
      recentTranscripts: [],
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async (_s, _m, onStreamEvent) => {
          onStreamEvent?.({ phase: 'thinking', text: '' });
          onStreamEvent?.({ phase: 'content', text: '```' });
          onStreamEvent?.({ phase: 'content', text: '```json\n{"reply_md":"Updated' });
          onStreamEvent?.({ phase: 'content', text: `\`\`\`json\n${jsonPayload}\n\`\`\`` });
          return { answerMd: `\`\`\`json\n${jsonPayload}\n\`\`\``, latencyMs: 30 };
        }),
      },
    });

    expect(observed.some((s) => s?.phase === 'updating_notes')).toBe(true);
    for (const s of observed) {
      if (s) {
        expect(s.text).not.toContain('{');
        expect(s.text).not.toContain('```json');
      }
    }
    expect(store.getBlocks(lecture.id)[0]!.contentMd).toBe('Revised note content.');
    expect(getQaStreamState()).toBeNull();

    // 3. Error clears streaming state cleanly
    await expect(
      runLiveLectureQaTurn({
        store,
        lectureId: lecture.id,
        question: 'Trigger failure',
        recentTranscripts: [],
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn(),
          consolidateDrafts: vi.fn(),
          askLectureQuestion: vi.fn().mockRejectedValue(new Error('Server busy')),
        },
      }),
    ).rejects.toThrow('Server busy');
    expect(getQaStreamState()).toBeNull();

    unsub();
  });
});

describe('4. BrowserLiveAdapter — Live Refiner SSE Progress, Ellipsis Hygiene & Calmer Pass 2', () => {
  it('advances RefinementStatus.progress smoothly during Pass 3 SSE streaming and filters ellipsis transcripts', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    let capturedAudioCb: BrowserAudioSessionCallbacks | null = null;
    let releaseRefinerEnd!: () => void;
    const refinerGate = new Promise<void>((resolve) => {
      releaseRefinerEnd = resolve;
    });

    const sseRefinerStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(
            `data: {"choices":[{"delta":{"reasoning_content":"${'Analyzing session structure. '.repeat(35)}"}}]}\n\n`,
          ),
        );
        controller.enqueue(
          enc.encode(
            'data: {"choices":[{"delta":{"content":"{\\"ops\\":[{\\"op\\":\\"update_block\\",\\"target_id\\":\\"blk_seed\\",\\"type\\":\\"paragraph\\",\\"content_md\\":\\"Refined note.\\",\\"target_status\\":\\"stable\\"}]}"}}]}\n\n',
          ),
        );
        await refinerGate;
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    const realClient = new PcAiClient({
      fetchImpl: vi.fn(async () => {
        return new Response(sseRefinerStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch,
    });

    let askCapturedMessages: readonly TutorChatMessage[] = [];
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        capturedAudioCb = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi
          .fn()
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard: '...',
              no_lecture_content: true,
              ops: [],
            }),
            latencyMs: 10,
          })
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard: 'Real lecture fact about binary trees.',
              no_lecture_content: false,
              ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Binary tree basics.' }],
            }),
            latencyMs: 10,
          }),
        consolidateDrafts: (s, sys, payload, override, onStream) =>
          realClient.consolidateDrafts(s, sys, payload, override, onStream),
        askLectureQuestion: vi.fn(async (_s, msgs) => {
          askCapturedMessages = msgs;
          return { answerMd: 'Explained.', latencyMs: 10 };
        }),
      },
    });

    const events: KotlinToWebMessage[] = [];
    const refinementSnapshots: RefinementStatus[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.subscribeRefinementStatus((s) => refinementSnapshots.push({ ...s }));

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Trees', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Session 1' } });
    await vi.waitFor(() => expect(capturedAudioCb).not.toBeNull());
    const lecId = store.getActiveLectureId()!;

    // Chunk 1: ellipsis-only "..." MUST NOT emit junk LiveTranscript
    capturedAudioCb!.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(160), 16_000),
      startMs: 0,
      endMs: 2000,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(events.filter((e) => e.type === 'LiveTranscript')).toHaveLength(0);

    // Chunk 2: real lecture line emits LiveTranscript and reaches Ask AI without "..."
    capturedAudioCb!.onSpeechChunk({
      wavBytes: encodePcm16Wav(new Float32Array(160), 16_000),
      startMs: 2000,
      endMs: 5000,
    });
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(1));

    await adapter.askLectureQuestion(lecId, 'Summarize');
    expect(askCapturedMessages.at(-1)!.content).toContain('Real lecture fact about binary trees.');
    expect(askCapturedMessages.at(-1)!.content).not.toContain('- ...');

    // StopLecture runs Pass 3 with real PcAiClient SSE -> progress ticks > 15 BEFORE stream closes!
    store.setBlocks(lecId, [
      makeBlock({
        id: 'blk_seed',
        lectureId: lecId,
        type: 'paragraph',
        contentMd: 'Binary tree basics.',
        status: 'draft',
      }),
    ]);
    adapter.send({ type: 'StopLecture', payload: { lectureId: lecId } });

    await vi.waitFor(() => {
      expect(
        refinementSnapshots.some((s) => s.phase === 'deep_review' && s.progress > 20 && s.progress < 100),
      ).toBe(true);
    });

    releaseRefinerEnd();
    await vi.waitFor(() => {
      expect(refinementSnapshots.some((s) => s.phase === 'completed' && s.progress === 100)).toBe(true);
    });

    adapter.dispose();
  });

  it('calms live Pass 2 frequency: requires draftCount-1 >= 8 mid-drain and honors 25s cooldown on repeated idle silence', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    let emitChunk: ((wav: Uint8Array, s: number, e: number) => void) | null = null;
    let emitIdle: ((ms: number) => void) | null = null;
    let chunkNo = 0;

    const completeAudioChunk = vi.fn(async () => {
      chunkNo += 1;
      if (chunkNo === 1) {
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Three initial draft points.',
            no_lecture_content: false,
            ops: [
              { op: 'append_block', type: 'bullet', content_md: 'Draft 1' },
              { op: 'append_block', type: 'bullet', content_md: 'Draft 2' },
              { op: 'append_block', type: 'bullet', content_md: 'Draft 3' },
            ],
          }),
          latencyMs: 10,
        };
      }
      if (chunkNo === 2) {
        // Brings total to 7 drafts (draftCount - 1 = 6 < 8) -> must NOT fire mid-drain Pass 2!
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Four more draft points.',
            no_lecture_content: false,
            ops: [
              { op: 'append_block', type: 'bullet', content_md: 'Draft 4' },
              { op: 'append_block', type: 'bullet', content_md: 'Draft 5' },
              { op: 'append_block', type: 'bullet', content_md: 'Draft 6' },
              { op: 'append_block', type: 'bullet', content_md: 'Draft 7' },
            ],
          }),
          latencyMs: 10,
        };
      }
      // Brings total to 11 drafts (draftCount - 1 = 10 >= burst bypass) -> triggers Pass 2
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Four final draft points.',
          no_lecture_content: false,
          ops: [
            { op: 'append_block', type: 'bullet', content_md: 'Draft 8' },
            { op: 'append_block', type: 'bullet', content_md: 'Draft 9' },
            { op: 'append_block', type: 'bullet', content_md: 'Draft 10' },
            { op: 'append_block', type: 'bullet', content_md: 'Draft 11' },
          ],
        }),
        latencyMs: 10,
      };
    });

    const consolidateDrafts = vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 });
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        emitIdle = (ms) => cb.onIdleSilence(ms);
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: { testConnection: vi.fn(), completeAudioChunk, consolidateDrafts },
    });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Pacing', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Calm Pass 2' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lecId = store.getActiveLectureId()!;

    // 3 drafts + first idle silence -> triggers Pass 2 once (records cooldown timestamp)
    emitChunk!(new Uint8Array([1, 2]), 0, 3000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(3));
    emitIdle!(5200);
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));

    // Repeated idle silence within 25s cooldown MUST NOT spam Pass 2 again
    emitIdle!(6000);
    await new Promise((r) => setTimeout(r, 40));
    expect(consolidateDrafts).toHaveBeenCalledTimes(1);

    // Reaching 7 drafts (< 8 mid-drain threshold & < 10 burst bypass) within cooldown MUST NOT trigger Pass 2
    emitChunk!(new Uint8Array([3, 4]), 3000, 6000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(7));
    await new Promise((r) => setTimeout(r, 40));
    expect(consolidateDrafts).toHaveBeenCalledTimes(1);

    // Reaching 11 drafts (draftCount - 1 = 10 >= burst bypass) DOES trigger Pass 2
    emitChunk!(new Uint8Array([5, 6]), 6000, 9000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(11));
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(2));

    adapter.dispose();
  });
});
