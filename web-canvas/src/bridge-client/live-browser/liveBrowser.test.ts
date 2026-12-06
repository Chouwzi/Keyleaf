import { describe, expect, it, vi } from 'vitest';
import { createDefaultTransport } from '../nativeBridge';
import type { KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  buildLiveSystemPrompt,
  buildLiveUserContext,
  parseAiPatchJson,
  PcAiClient,
  sanitizeAiOps,
} from './pcAiPipeline';
import {
  downsampleTo16kHz,
  encodePcm16Wav,
  VadChunkSegmenter,
} from './pcAudioEngine';
import { PcNotebookStore } from './pcStorage';

describe('pcAudioEngine — 16kHz WAV encoding & adaptive VAD segmentation', () => {
  it('downsamples 48kHz PCM to 16kHz mono 16-bit RIFF WAV with valid header', () => {
    const samples48k = new Float32Array(4800); // 100ms at 48kHz
    for (let i = 0; i < samples48k.length; i += 1) {
      samples48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
    }

    const downsampled = downsampleTo16kHz(samples48k, 48_000);
    expect(downsampled.length).toBe(1600);

    const wavBytes = encodePcm16Wav(downsampled, 16_000);
    expect(wavBytes.byteLength).toBe(44 + 1600 * 2);

    const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
    const riff = String.fromCharCode(
      wavBytes[0]!,
      wavBytes[1]!,
      wavBytes[2]!,
      wavBytes[3]!,
    );
    const wave = String.fromCharCode(
      wavBytes[8]!,
      wavBytes[9]!,
      wavBytes[10]!,
      wavBytes[11]!,
    );
    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000); // 16 kHz
    expect(view.getUint16(34, true)).toBe(16); // 16-bit
  });

  it('segments speech on natural pauses after minimum speech floor and emits idle silence signal', () => {
    const chunks: Array<{ startMs: number; endMs: number; samples: Float32Array }> = [];
    const idleSilences: number[] = [];
    const vad = new VadChunkSegmenter({
      sampleRate: 16_000,
      onChunk: (c) => chunks.push(c),
      onIdleSilence: (ms) => idleSilences.push(ms),
    });

    const speechFrame = new Float32Array(512).fill(0.08); // 32ms active speech
    const silentFrame = new Float32Array(512).fill(0.0002); // 32ms silence

    // 250ms silence pre-roll
    for (let i = 0; i < 8; i += 1) vad.pushFrame(silentFrame);
    // ~5.12s continuous speech (160 * 32ms)
    for (let i = 0; i < 160; i += 1) vad.pushFrame(speechFrame);
    expect(chunks).toHaveLength(0);

    // 480ms natural pause (15 * 32ms) -> flushes chunk cleanly
    for (let i = 0; i < 15; i += 1) vad.pushFrame(silentFrame);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.endMs - chunks[0]!.startMs).toBeGreaterThanOrEqual(5000);

    // Continue silence past 5.2s total -> triggers idle consolidation callback once
    for (let i = 0; i < 160; i += 1) vad.pushFrame(silentFrame);
    expect(idleSilences.length).toBeGreaterThanOrEqual(1);
    expect(idleSilences[0]!).toBeGreaterThanOrEqual(5000);
  });
});

describe('pcAiPipeline — JSON repair, open-construct coalescing & Jaccard anti-flicker', () => {
  it('repairs <think>, markdown fences, and unescaped LaTeX backslashes in AI JSON output', () => {
    const raw = `<think>Analyzing audio...</think>
\`\`\`json
{
  "verbatim_heard": "Độ phức tạp của binary search là O log n",
  "no_lecture_content": false,
  "ops": [
    {
      "op": "append_block",
      "temp_id": "t1",
      "type": "math",
      "content_md": "$$T(n) = T(\\frac{n}{2}) + \\theta(1) = O(\\log n)$$",
    }
  ]
}
\`\`\``;

    const parsed = parseAiPatchJson(raw);
    expect(parsed.verbatimHeard).toContain('binary search');
    expect(parsed.noLectureContent).toBe(false);
    expect(parsed.ops).toHaveLength(1);
    expect(parsed.ops[0]!.type).toBe('math');
    expect(parsed.ops[0]!.contentMd).toContain('\\frac{n}{2}');
    expect(parsed.ops[0]!.contentMd).toContain('\\theta(1)');
  });

  it('downgrades minor wording retract_block to smooth update while preserving genuine formula corrections', () => {
    const existing: NoteBlock = {
      id: 'b_1',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: 'Độ phức tạp trung bình của tìm kiếm cây cân bằng là $O(\\log n)$ trong thực tế.',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 5000,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1000,
    };

    const minorPolish = sanitizeAiOps(
      [
        {
          op: 'retract_block',
          targetId: 'b_1',
          replacement: {
            type: 'paragraph',
            contentMd: 'Độ phức tạp trung bình khi tìm kiếm cây cân bằng là $O(\\log n)$ trong thực tế.',
          },
        },
      ],
      [existing],
      null,
      5000,
      10_000,
    );
    expect(minorPolish).toHaveLength(1);
    expect(minorPolish[0]!.kind).toBe('update');

    const realCorrection = sanitizeAiOps(
      [
        {
          op: 'retract_block',
          targetId: 'b_1',
          reason: 'lecturer_correction',
          replacement: {
            type: 'paragraph',
            contentMd: 'Trong trường hợp suy biến xấu nhất, độ phức tạp tăng lên $O(n)$.',
          },
        },
      ],
      [existing],
      null,
      10_000,
      15_000,
    );
    expect(realCorrection).toHaveLength(1);
    expect(realCorrection[0]!.kind).toBe('replace');
  });

  it('detects unclosed C++ code braces as open_construct and coalesces follow-up code into append_lines', () => {
    const openCode: NoteBlock = {
      id: 'b_code',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'code',
      contentMd: 'Node* search(Node* root, int key) {\n  if (!root) {',
      codeLang: 'cpp',
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 6000,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1000,
    };

    const ctx = buildLiveUserContext([openCode], [], 6000, 12_000);
    expect(ctx.openConstruct).toBe(true);
    expect(ctx.openConstructTargetId).toBe('b_code');

    const sanitized = sanitizeAiOps(
      [
        {
          op: 'append_block',
          type: 'code',
          codeLang: 'C++',
          contentMd: '    return nullptr;\n  }\n}',
        },
      ],
      [openCode],
      ctx.openConstructTargetId,
      6000,
      12_000,
    );
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]!.kind).toBe('append_lines');
    if (sanitized[0]!.kind === 'append_lines') {
      expect(sanitized[0]!.targetBlockId).toBe('b_code');
    }
  });

  it('routes TestConnection through proxy/fetch and reports honest error when endpoint is offline', async () => {
    const failingFetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const client = new PcAiClient({ fetchImpl: failingFetch as unknown as typeof fetch });
    const health = await client.testConnection({
      baseUrl: 'http://127.0.0.1:8045/v1',
      apiKey: 'sk-test',
      liveModel: 'gemini-4-hydrogen-low',
      consolidatorModel: 'gemini-4-hydrogen-medium',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    });
    expect(health.ok).toBe(false);
    expect(health.error).toBeTruthy();
  });
});

describe('BrowserLiveAdapter & createDefaultTransport — end-to-end live PC flow', () => {
  it('persists courses/lectures/blocks, folds Vietnamese search, and streams live AI patches from mic chunks', async () => {
    const memoryMap = new Map<string, string>();
    const storageLike: Storage = {
      get length() {
        return memoryMap.size;
      },
      clear: () => memoryMap.clear(),
      getItem: (k) => memoryMap.get(k) ?? null,
      key: (i) => Array.from(memoryMap.keys())[i] ?? null,
      removeItem: (k) => {
        memoryMap.delete(k);
      },
      setItem: (k, v) => {
        memoryMap.set(k, v);
      },
    };

    const store = new PcNotebookStore({ storage: storageLike });
    let emitSimChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;

    const fakeAudioFactory = vi.fn().mockImplementation((callbacks) => {
      emitSimChunk = (wav, startMs, endMs) => callbacks.onSpeechChunk({ wavBytes: wav, startMs, endMs });
      return {
        start: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      };
    });

    const fakeAi = {
      testConnection: vi.fn().mockResolvedValue({
        ok: true,
        latencyMs: 42,
        model: 'gemini-4-hydrogen-low',
        error: null,
      }),
      completeAudioChunk: vi.fn().mockResolvedValue({
        rawContent: JSON.stringify({
          verbatim_heard: 'Cây đỏ đen đảm bảo đường đi dài nhất không quá hai lần đường đi ngắn nhất.',
          no_lecture_content: false,
          ops: [
            {
              op: 'append_block',
              type: 'h1',
              content_md: 'Cây Đỏ Đen (Red-Black Tree)',
            },
            {
              op: 'append_block',
              type: 'paragraph',
              content_md: 'Chiều cao tối đa giới hạn bởi $2 \\log_2(n + 1)$ cho mọi đường đi.',
            },
          ],
        }),
        latencyMs: 310,
      }),
      consolidateDrafts: vi.fn().mockResolvedValue({
        rawContent: JSON.stringify({ ops: [] }),
        latencyMs: 400,
      }),
    };

    const messages: KotlinToWebMessage[] = [];
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: fakeAudioFactory,
      aiClient: fakeAi,
    });
    adapter.subscribe((m) => messages.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });

    adapter.send({
      type: 'SaveCourse',
      payload: { title: 'Cấu trúc dữ liệu', colorHex: '#2563EB', glossaryHint: 'Red-Black Tree' },
    });
    const hydratedCourse = messages
      .filter((m) => m.type === 'HydrateState')
      .pop()!.payload.courses[0]!;
    expect(hydratedCourse.title).toBe('Cấu trúc dữ liệu');

    adapter.send({
      type: 'StartLecture',
      payload: { courseId: hydratedCourse.id, title: 'Buổi 1' },
    });
    await vi.waitFor(() => expect(fakeAudioFactory).toHaveBeenCalledTimes(1));

    emitSimChunk!(new Uint8Array([1, 2, 3, 4]), 0, 6200);
    await vi.waitFor(() => {
      const patches = messages.filter((m) => m.type === 'ApplyPatchOps');
      expect(patches.length).toBeGreaterThanOrEqual(1);
    });

    const transcriptMsg = messages.find((m) => m.type === 'LiveTranscript');
    expect(transcriptMsg?.payload.text).toContain('Cây đỏ đen');

    // Search without Vietnamese diacritics ("cay do den" / "duong di")
    adapter.send({ type: 'SearchQuery', payload: { query: 'duong di' } });
    const searchMsg = messages.filter((m) => m.type === 'SearchResults').pop()!;
    expect(searchMsg.payload.hits.length).toBeGreaterThanOrEqual(1);

    // Reloading a second store from the same localStorage preserves the lecture & blocks!
    const reloadedStore = new PcNotebookStore({ storage: storageLike });
    expect(reloadedStore.getCourses()).toHaveLength(1);
    const savedLec = reloadedStore.getLectures()[0]!;
    expect(reloadedStore.getBlocks(savedLec.id)).toHaveLength(2);
  });

  it('selects BrowserLiveAdapter for normal PC browser and BrowserMockAdapter for ?demo=1 or webdriver', () => {
    const realPcWin = {
      location: { search: '' },
      navigator: { webdriver: false },
    } as unknown as Window;
    const demoWin = {
      location: { search: '?demo=1' },
      navigator: { webdriver: false },
    } as unknown as Window;
    const playwrightWin = {
      location: { search: '' },
      navigator: { webdriver: true },
    } as unknown as Window;

    expect(createDefaultTransport(realPcWin).constructor.name).toBe('BrowserLiveAdapter');
    expect(createDefaultTransport(demoWin).constructor.name).toBe('BrowserMockAdapter');
    expect(createDefaultTransport(playwrightWin).constructor.name).toBe('BrowserMockAdapter');
  });

  it('prompts AI to capture conversational speech, suppresses no_lecture_content:true filler, and rescues no_lecture_content:false empty ops', async () => {
    const prompt = buildLiveSystemPrompt('');
    expect(prompt).not.toContain('non-lecture chatter');
    expect(prompt).toContain('conversational');

    const backing = new Map<string, string>();
    const storageLike = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    } as unknown as Storage;

    let emitSimChunk:
      | ((wavBytes: Uint8Array, startMs: number, endMs: number) => void)
      | null = null;

    const adapter = new BrowserLiveAdapter({
      store: new PcNotebookStore({ storage: storageLike }),
      audioSessionFactory: (cb) => {
        emitSimChunk = (wavBytes, startMs, endMs) =>
          cb.onSpeechChunk({ wavBytes, startMs, endMs });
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
              verbatim_heard: 'Ừm...',
              no_lecture_content: true,
              ops: [],
            }),
            latencyMs: 120,
          })
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard: 'Thì đấy là cái phần nói chuyện ngoài lề một chút thôi nhé.',
              no_lecture_content: true,
              ops: [],
            }),
            latencyMs: 140,
          })
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard:
                'Tiếng Anh giỏi ghê. Dạy nói chuyện hơi bị cuốn. Mà có điều là cô thích dạy mấy chương hồi...',
              no_lecture_content: false,
              ops: [],
            }),
            latencyMs: 180,
          }),
        consolidateDrafts: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({ ops: [] }),
          latencyMs: 200,
        }),
      },
    });

    const messages: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => messages.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    adapter.send({
      type: 'SaveCourse',
      payload: { title: 'Học liệu', colorHex: '#2563EB', glossaryHint: '' },
    });
    const courseId = messages
      .filter((m) => m.type === 'HydrateState')
      .pop()!.payload.courses[0]!.id;
    adapter.send({ type: 'StartLecture', payload: { courseId, title: 'Session 1' } });
    await vi.waitFor(() => expect(emitSimChunk).not.toBeNull());

    // 1-word filler "Ừm..." -> must NOT create a junk block
    emitSimChunk!(new Uint8Array([1, 2]), 0, 1500);
    await vi.waitFor(() =>
      expect(messages.some((m) => m.type === 'LiveTranscript')).toBe(true),
    );
    expect(messages.filter((m) => m.type === 'ApplyPatchOps')).toHaveLength(0);

    // >= 5-word filler with explicit no_lecture_content: true -> must STILL emit 0 blocks!
    emitSimChunk!(new Uint8Array([1, 2, 3]), 1500, 4500);
    await vi.waitFor(() =>
      expect(messages.filter((m) => m.type === 'LiveTranscript').length).toBeGreaterThanOrEqual(2),
    );
    expect(messages.filter((m) => m.type === 'ApplyPatchOps')).toHaveLength(0);

    // Substantive spoken sentence with no_lecture_content: false and empty ops -> rescues into a draft paragraph!
    emitSimChunk!(new Uint8Array([1, 2, 3, 4]), 4500, 9500);
    await vi.waitFor(() => {
      const patches = messages.filter((m) => m.type === 'ApplyPatchOps');
      expect(patches.length).toBe(1);
    });
  });

  it('adapts VAD noise floor so PC background fan hum does not block pause detection for 18s', () => {
    const chunks: Array<{ startMs: number; endMs: number }> = [];
    const vad = new VadChunkSegmenter({
      sampleRate: 16_000,
      onChunk: (c) => chunks.push({ startMs: c.startMs, endMs: c.endMs }),
    });

    const fanHumFrame = new Float32Array(512).fill(0.008); // steady laptop fan hum (> old 0.007 sustain!)
    const speechFrame = new Float32Array(512).fill(0.045); // clear speech above fan hum

    // 640ms of steady fan hum so adaptive noise floor calibrates
    for (let i = 0; i < 20; i += 1) vad.pushFrame(fanHumFrame);
    // 3.52s of speech (110 * 32ms)
    for (let i = 0; i < 110; i += 1) vad.pushFrame(speechFrame);
    expect(chunks).toHaveLength(0);

    // 480ms pause returning to fan hum (15 * 32ms) -> flushes immediately at ~4s!
    for (let i = 0; i < 15; i += 1) vad.pushFrame(fanHumFrame);
    expect(chunks).toHaveLength(1);
  });
});
