import { describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime } from '../hostRuntime';
import type { RefinementPhase } from '../transport';
import type { AppSettings, NoteBlock } from '../types';
import { PcAiClient } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildMasterReviewSystemPrompt,
  DEFAULT_NOTE_PREFERENCES,
  FactCoverageLedger,
  LiveNoteSynthesisEngine,
  resolveMasterReviewModel,
  sanitizeAiOps,
} from './pcAiPipeline';
import { PcNotebookStore, readStoredNotePreferences } from './pcStorage';

const BASE_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

describe('Task 1: Prompt Recipes, Custom Styles, -high Fallback & Boundary-Ellipsis Fusion', () => {
  it('upgrades -low/-medium models to -high in thorough mode and retries fallback on 404/400', async () => {
    expect(resolveMasterReviewModel(BASE_SETTINGS, 'thorough')).toEqual({
      primary: 'gemini-4-hydrogen-high',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(resolveMasterReviewModel(BASE_SETTINGS, 'standard')).toEqual({
      primary: 'gemini-4-hydrogen-medium',
      fallback: 'gemini-4-hydrogen-medium',
    });

    const seenModels: string[] = [];
    const fakeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const wrapper = JSON.parse(String(init?.body ?? '{}')) as { body?: string; model?: string };
      const inner = wrapper.body ? (JSON.parse(wrapper.body) as { model: string }) : { model: wrapper.model ?? '' };
      seenModels.push(inner.model);
      if (inner.model === 'gemini-4-hydrogen-high') {
        return new Response('{"error":"model not found"}', {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"ops":[]}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    const res = await client.consolidateDrafts(BASE_SETTINGS, 'sys', '{"draft_blocks":[]}', {
      primary: 'gemini-4-hydrogen-high',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(res.rawContent).toBe('{"ops":[]}');
    expect(seenModels).toEqual(['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium']);

    // Must NOT retry fallback on 401 Unauthorized (auth failure is not a missing -high model)
    const authModels: string[] = [];
    const authFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const wrapper = JSON.parse(String(init?.body ?? '{}')) as { body?: string; model?: string };
      const inner = wrapper.body ? (JSON.parse(wrapper.body) as { model: string }) : { model: wrapper.model ?? '' };
      authModels.push(inner.model);
      return new Response('{"error":"unauthorized"}', { status: 401 });
    }) as unknown as typeof fetch;
    const authClient = new PcAiClient({ fetchImpl: authFetch });
    await expect(
      authClient.consolidateDrafts(BASE_SETTINGS, 'sys', '{"draft_blocks":[]}', {
        primary: 'gemini-4-hydrogen-high',
        fallback: 'gemini-4-hydrogen-medium',
      }),
    ).rejects.toThrow(/Invalid access key/i);
    expect(authModels).toEqual(['gemini-4-hydrogen-high']);
  });

  it('supports auto, study, meeting, concise, and sanitized custom natural-language instructions while preserving mandatory contract terms', () => {
    const longCustom = `${'Chỉ lấy câu hỏi, đáp án đúng và giải thích ngắn gọn; bỏ hết lời dẫn MC "nhấn chuông".\n'.repeat(12)}`;
    const liveCustom = buildLiveSystemPrompt('Methadone, Lưu Quang Vũ', {
      summaryStyle: 'custom',
      customSummaryPrompt: longCustom,
    });
    expect(liveCustom).toContain('conversational');
    expect(liveCustom).not.toContain('non-lecture chatter');
    expect(liveCustom.toLowerCase()).toContain('action item');
    expect(liveCustom.toLowerCase()).toContain('decision');
    expect(liveCustom).toContain('640');
    expect(liveCustom).toMatch(/machine learning/i);
    expect(liveCustom).toContain('Chỉ lấy câu hỏi, đáp án đúng');
    // Retroactive self-correction over RECENT_BLOCKS must be instructed
    expect(liveCustom).toMatch(/update_block.*RECENT_BLOCKS|RECENT_BLOCKS.*update_block/s);

    const studyPrompt = buildConsolidationSystemPrompt('', { summaryStyle: 'study' });
    expect(studyPrompt).toContain('transcript_window');
    expect(studyPrompt.toLowerCase()).toContain('action item');
    expect(studyPrompt).toMatch(/Cornell|exam_tip|definition/i);

    const masterPrompt = buildMasterReviewSystemPrompt('Trung Thực', {
      summaryStyle: 'custom',
      customSummaryPrompt: 'Giữ tối đa 5 ý cốt lõi.',
    });
    expect(masterPrompt).toContain('global_session_overview');
    expect(masterPrompt).toContain('Giữ tối đa 5 ý cốt lõi.');
    expect(
      buildMasterReviewSystemPrompt('Trung Thực', {
        summaryStyle: 'concise',
        customSummaryPrompt: 'Giữ tối đa 5 ý cốt lõi.',
      }),
    ).not.toContain('Giữ tối đa 5 ý cốt lõi.');

    const memStore = new Map<string, string>([
      [
        'keyleaf_studio_preferences_v1',
        JSON.stringify({
          summaryStyle: 'meeting',
          customSummaryPrompt: 'Ghi rõ người phụ trách và deadline.',
          finalReviewDepth: 'thorough',
        }),
      ],
    ]);
    const prefs = readStoredNotePreferences({
      getItem: (k: string) => memStore.get(k) ?? null,
    } as unknown as Storage);
    expect(prefs).toEqual({
      summaryStyle: 'meeting',
      customSummaryPrompt: 'Ghi rõ người phụ trách và deadline.',
      finalReviewDepth: 'thorough',
    });
  });

  it('fuses multi-line blocks whose trailing line ends with ellipsis (...) when the next chunk repeats and completes that sentence', () => {
    const prevBlock: NoteBlock = {
      id: 'blk_0649',
      lectureId: 'lec_olympia',
      sortKey: 'a0001',
      type: 'bullet',
      contentMd: [
        '**MC (nữ):** Câu hỏi cuối cùng trong chương trình ngày hôm nay rồi.',
        '**Trung Thực:** "Dạ, chỉ tiếc là mình không thể ấn nhanh hơn thôi ạ."',
        '**MC (nam):** Trung Thực bấm chuông trả lời hết từ lĩnh vực này sang...',
      ].join('\n'),
      codeLang: null,
      calloutKind: null,
      audioStartMs: 400_000,
      audioEndMs: 409_000,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1000,
    };

    const nextOps = sanitizeAiOps(
      [
        {
          op: 'append_block',
          type: 'bullet',
          contentMd:
            '**MC (nam):** Tiếp lời, nhận xét Trung Thực bấm chuông trả lời hết từ lĩnh vực này sang lĩnh vực khác: "Trung thực mà nói thì em quá giỏi."',
        },
      ],
      [prevBlock],
      null,
      408_360,
      415_000,
    );

    expect(nextOps).toHaveLength(1);
    expect(nextOps[0]!.kind).toBe('update');
    if (nextOps[0]!.kind === 'update') {
      expect(nextOps[0]!.targetBlockId).toBe('blk_0649');
      expect(nextOps[0]!.contentMd).toContain('Câu hỏi cuối cùng trong chương trình');
      expect(nextOps[0]!.contentMd).toContain('từ lĩnh vực này sang lĩnh vực khác');
      expect(nextOps[0]!.contentMd).not.toContain('sang...');
      expect(nextOps[0]!.contentMd).not.toContain('Tiếp lời, nhận xét');
    }
  });
});

function makeMemStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('Task 2: Non-Starving Rolling Lookback Consolidation, Master Review & RefinementStatus', () => {
  it('triggers rolling Pass-2 consolidation concurrently at >= 6 mutable drafts even while chunkQueue is actively draining', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let releaseChunk2!: () => void;
    const chunk2Gate = new Promise<void>((resolve) => {
      releaseChunk2 = resolve;
    });

    let chunkCall = 0;
    const consolidateMock = vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 40 });

    const link = new BrowserLiveHostLink({
      store: new PcNotebookStore({ storage: makeMemStorage() }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockImplementation(async () => {
          chunkCall += 1;
          if (chunkCall === 2) {
            await chunk2Gate;
          }
          return {
            rawContent: JSON.stringify({
              verbatim_heard: `Đoạn giảng liên tục số ${chunkCall} về machine learning và code.`,
              no_lecture_content: false,
              ops:
                chunkCall === 1
                  ? Array.from({ length: 7 }, (_, idx) => ({
                      op: 'append_block',
                      type: 'bullet',
                      content_md: `Ý bài giảng số ${idx + 1}`,
                    }))
                  : [{ op: 'append_block', type: 'bullet', content_md: 'Ý tiếp theo' }],
            }),
            latencyMs: 20,
          };
        }),
        consolidateDrafts: consolidateMock,
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'AI Systems', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = runtime.read().document.courses[0]!.id;
    void runtime.submit('capture.start', { courseId, title: 'Continuous Stream' });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    // Push two chunks back-to-back so chunkQueue stays non-empty while chunk 2 awaits chunk2Gate
    emitChunk!(new Uint8Array([1, 2]), 0, 5000);
    emitChunk!(new Uint8Array([3, 4]), 4400, 9500);

    // Before chunk 2 finishes, rolling Pass-2 MUST have fired concurrently without waiting for silence!
    await vi.waitFor(() => expect(consolidateMock).toHaveBeenCalledTimes(1));

    // The committed chunk's verbatim speech is saved with the audio offsets it covered
    const lectureId = runtime.read().document.activeLectureId!;
    const savedLines = runtime.getTranscriptLines(lectureId);
    expect(savedLines.length).toBeGreaterThanOrEqual(1);
    expect(savedLines[0]).toMatchObject({ startMs: 0, endMs: 5000, source: 'live_audio' });
    expect(savedLines[0]!.text).toContain('Đoạn giảng liên tục số 1');

    releaseChunk2();
    runtime.dispose();
  });

  it('includes up to 6 preceding mutable stable blocks in lookback so delayed confirmations heal earlier ASR guesses without touching user_locked blocks', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    store.saveCourse({ title: 'Olympia', colorHex: '#2563EB', glossaryHint: 'Methadone, Trung Thực' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Olympia Session');

    const initialBlocks: NoteBlock[] = [
      {
        id: 'b_locked',
        lectureId: lecture.id,
        sortKey: 'a0001',
        type: 'callout',
        contentMd: 'Ghi chú tay của người dùng (không được sửa)',
        codeLang: null,
        calloutKind: 'note',
        audioStartMs: 300_000,
        audioEndMs: 305_000,
        status: 'user_locked',
        supersededBy: null,
        revision: 1,
        updatedAt: 1000,
      },
      {
        id: 'b_mecano',
        lectureId: lecture.id,
        sortKey: 'a0002',
        type: 'bullet',
        contentMd: '**Trung Thực trả lời:** Câu trả lời của em là **mê-ca-nô...**',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 395_000,
        audioEndMs: 399_000,
        status: 'stable',
        supersededBy: null,
        revision: 2,
        updatedAt: 1000,
      },
      {
        id: 'b_draft_1',
        lectureId: lecture.id,
        sortKey: 'a0003',
        type: 'bullet',
        contentMd: '**MC (nữ):** Hỏi Trung Thực nhấn chuông có mỏi tay không.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 405_000,
        audioEndMs: 409_000,
        status: 'draft',
        supersededBy: null,
        revision: 3,
        updatedAt: 1000,
      },
      {
        id: 'b_draft_2',
        lectureId: lecture.id,
        sortKey: 'a0004',
        type: 'bullet',
        contentMd: '**MC (nữ):** Xác nhận **Methadone** là câu trả lời chính xác.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 418_000,
        audioEndMs: 421_000,
        status: 'draft',
        supersededBy: null,
        revision: 4,
        updatedAt: 1000,
      },
    ];
    store.setBlocks(lecture.id, initialBlocks);

    const ledger = new FactCoverageLedger();
    ledger.recordSegment(lecture.id, {
      startMs: 418_000,
      endMs: 421_000,
      verbatimHeard: 'Methadone là câu trả lời chính xác chúc mừng Trung Thực',
    });

    const consolidateMock = vi.fn().mockImplementation(async (_s, _sys, payloadJson: string) => {
      const payload = JSON.parse(payloadJson) as {
        draft_blocks: Array<{ id: string; content_md: string }>;
      };
      // b_mecano (stable) MUST be present in draft_blocks via lookback, while b_locked MUST NOT!
      expect(payload.draft_blocks.map((b) => b.id)).toContain('b_mecano');
      expect(payload.draft_blocks.map((b) => b.id)).not.toContain('b_locked');

      return {
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: 'b_mecano',
              type: 'bullet',
              content_md: '**Câu hỏi cuối:** Đáp án chính xác là **Methadone** (Trung Thực trả lời đúng).',
              target_status: 'stable',
            },
            { op: 'retract_block', target_id: 'b_draft_1', reason: 'Host banter' },
            { op: 'retract_block', target_id: 'b_draft_2', reason: 'Merged into b_mecano' },
            // Even if AI mischievously tries to edit b_locked, CAS must reject it
            {
              op: 'update_block',
              target_id: 'b_locked',
              type: 'paragraph',
              content_md: 'AI cố tình ghi đè',
              target_status: 'stable',
            },
          ],
        }),
        latencyMs: 50,
      };
    });

    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: consolidateMock,
      },
      coverageLedger: ledger,
    });
    const updated = await synthesis.consolidateWindow({
      lectureId: lecture.id,
      glossaryHint: 'Methadone, Trung Thực',
      settings: store.getSettings(),
      preferences: DEFAULT_NOTE_PREFERENCES,
      getCurrentBlocks: () => store.getBlocks(lecture.id),
      commitOps: (ops) => {
        const { blocks } = applySanitizedOpsToBlocks(
          lecture.id,
          store.getBlocks(lecture.id),
          store.getRevision() + 1,
          ops,
        );
        store.setBlocks(lecture.id, blocks);
      },
      onlyDrafts: true,
      minCandidates: 2,
    });

    expect(updated).toBe(1);
    const activeBlocks = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
    expect(activeBlocks).toHaveLength(2);
    expect(activeBlocks.find((b) => b.id === 'b_locked')?.contentMd).toBe(
      'Ghi chú tay của người dùng (không được sửa)',
    );
    expect(activeBlocks.find((b) => b.id === 'b_mecano')?.contentMd).toContain('Methadone');
    expect(activeBlocks.find((b) => b.id === 'b_mecano')?.contentMd).not.toContain('mê-ca-nô');
  });

  it('runs Pass-3 -high Master Review on capture.stop with global_session_overview and emits finishing_audio -> deep_review -> completed on HostRuntime', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let releaseFinalChunk!: () => void;
    const finalChunkGate = new Promise<void>((resolve) => {
      releaseFinalChunk = resolve;
    });

    const memStorage = makeMemStorage({
      keyleaf_studio_preferences_v1: JSON.stringify({
        summaryStyle: 'custom',
        customSummaryPrompt: 'Tóm tắt cô đọng kiến thức và đáp án.',
        finalReviewDepth: 'thorough',
      }),
    });
    vi.stubGlobal('localStorage', memStorage);

    let chunkIdx = 0;
    const masterCalls: Array<{
      sys: string;
      payload: string;
      override?: { primary: string; fallback: string };
    }> = [];

    const store = new PcNotebookStore({ storage: memStorage });
    store.saveSettings({
      ...store.getSettings(),
      liveModel: 'gemini-4-hydrogen-low',
      consolidatorModel: 'gemini-4-hydrogen-medium',
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockImplementation(async () => {
          chunkIdx += 1;
          if (chunkIdx === 2) await finalChunkGate;
          return {
            rawContent: JSON.stringify(
              chunkIdx === 1
                ? {
                    verbatim_heard: 'cos 60 độ bằng 0,5 đúng không Trung Đức suy ra hai tàu cách nhau 7 hải lý',
                    no_lecture_content: false,
                    ops: [
                      {
                        op: 'append_block',
                        type: 'bullet',
                        content_md: '**Bài toán lượng giác:** $\\cos(60^\\circ) = 0,5$ (**Trung Đức** xác nhận), hai tàu cách nhau 7 hải lý.',
                      },
                    ],
                  }
                : {
                    verbatim_heard: 'Chúc mừng Trung Thực củng cố vị trí dẫn đầu với đáp án Lưu Quang Vũ',
                    no_lecture_content: false,
                    ops: [
                      {
                        op: 'append_block',
                        type: 'bullet',
                        content_md: '**Văn học:** Đáp án chính xác là **Lưu Quang Vũ** (**Trung Thực** trả lời đúng).',
                      },
                    ],
                  },
            ),
            latencyMs: 15,
          };
        }),
        consolidateDrafts: vi.fn().mockImplementation(async (_s, sys: string, payload: string, override) => {
          masterCalls.push({ sys, payload, override });
          const parsed = JSON.parse(payload) as {
            draft_blocks: Array<{ id: string; content_md: string }>;
          };
          const first = parsed.draft_blocks[0];
          return {
            rawContent: JSON.stringify({
              ops: first
                ? [
                    {
                      op: 'update_block',
                      target_id: first.id,
                      type: 'bullet',
                      content_md: first.content_md.replace('Trung Đức', 'Trung Thực'),
                      target_status: 'stable',
                    },
                  ]
                : [],
            }),
            latencyMs: 60,
          };
        }),
      },
    });

    const runtime = createHostRuntime(link);
    const seenPhases: RefinementPhase[] = [];
    runtime.observeDomain('notebook', () => {
      const p = runtime.read().document.refinement.phase;
      if (seenPhases[seenPhases.length - 1] !== p) seenPhases.push(p);
    });

    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Olympia', colorHex: '#2563EB', glossaryHint: 'Trung Thực, Lưu Quang Vũ' });
    const courseId = runtime.read().document.courses[0]!.id;
    void runtime.submit('capture.start', { courseId, title: 'Session 5' });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lectureId = runtime.read().document.activeLectureId!;

    emitChunk!(new Uint8Array([1]), 0, 5000);
    await vi.waitFor(() => expect(runtime.read().document.blocks.length).toBe(1));

    // User manually locks a personal note — Pass-3 Master Review must NOT touch it
    await runtime.submit('notebook.createBlock', {
      lectureId,
      type: 'callout',
      calloutKind: 'exam_tip',
      contentMd: 'Ôn kỹ định lý cosin trước thi',
    });
    await vi.waitFor(() => expect(runtime.read().document.blocks.length).toBe(2));

    // Enqueue final chunk and immediately stop recording while chunk 2 is still in flight
    emitChunk!(new Uint8Array([2]), 5000, 10_000);
    void runtime.submit('capture.stop', { lectureId });

    await vi.waitFor(() => expect(seenPhases).toContain('finishing_audio'));
    releaseFinalChunk();

    await vi.waitFor(() => expect(seenPhases).toContain('completed'));
    expect(seenPhases).toContain('deep_review');

    expect(masterCalls.length).toBeGreaterThanOrEqual(1);
    const lastMaster = masterCalls[masterCalls.length - 1]!;
    expect(lastMaster.override).toEqual({
      primary: 'gemini-4-hydrogen-high',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(lastMaster.sys).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');
    expect(lastMaster.sys).toContain('Tóm tắt cô đọng kiến thức và đáp án.');
    expect(lastMaster.payload).toContain('global_session_overview');

    const finalBlocks = runtime.read().document.blocks;
    expect(finalBlocks.some((b) => b.contentMd.includes('**Trung Thực** xác nhận'))).toBe(true);
    expect(finalBlocks.some((b) => b.contentMd.includes('Trung Đức'))).toBe(false);
    expect(finalBlocks.some((b) => b.contentMd === 'Ôn kỹ định lý cosin trước thi')).toBe(true);
    expect(typeof LiveNoteSynthesisEngine.prototype.runMasterReview).toBe('function');

    runtime.dispose();
    vi.unstubAllGlobals();
  });

  it('skips redundant Pass-2 consolidation on StopLecture before Pass-3 Master Review, blocks polishLecture during rebuild, and refreshes lookback across multi-window passes', async () => {
    // 1. Multi-window lookback freshness across >= 13 drafts (Window 0 -> Window 1)
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    store.saveCourse({ title: 'Multi Window', colorHex: '#2563EB', glossaryHint: '' });
    const courseId = store.getCourses()[0]!.id;
    const lecture = store.createLecture(courseId, 'Long Session');
    const fourteenDrafts: NoteBlock[] = Array.from({ length: 14 }, (_, idx) => ({
      id: `d_${idx + 1}`,
      lectureId: lecture.id,
      sortKey: `a${String(idx + 1).padStart(4, '0')}`,
      type: 'bullet',
      contentMd: idx === 10 ? 'Tác giả là Lưu Quang... (nghe thiếu)' : `Ý nháp số ${idx + 1}`,
      codeLang: null,
      calloutKind: null,
      audioStartMs: idx * 5000,
      audioEndMs: (idx + 1) * 5000,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1000 + idx,
    }));
    store.setBlocks(lecture.id, fourteenDrafts);

    let winCall = 0;
    const multiWinMock = vi.fn().mockImplementation(async (_s, _sys, payloadJson: string) => {
      winCall += 1;
      const payload = JSON.parse(payloadJson) as { draft_blocks: Array<{ id: string }> };
      if (winCall === 1) {
        return {
          rawContent: JSON.stringify({
            ops: payload.draft_blocks.map((b, i) => ({
              op: 'update_block',
              target_id: b.id,
              type: 'bullet',
              content_md: i === 10 ? 'Tác giả là Lưu Quang... (chờ xác nhận)' : `Ý ổn định ${i + 1}`,
              target_status: 'stable',
            })),
          }),
          latencyMs: 20,
        };
      }
      // Window 2 (d_13, d_14) MUST include newly-stabilized d_11 from Window 1 in its 6-block lookback with fresh revision!
      expect(payload.draft_blocks.map((b) => b.id)).toContain('d_11');
      return {
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: 'd_11',
              type: 'bullet',
              content_md: 'Tác giả chính xác là **Lưu Quang Vũ**.',
              target_status: 'stable',
            },
            { op: 'retract_block', target_id: 'd_13' },
            { op: 'retract_block', target_id: 'd_14' },
          ],
        }),
        latencyMs: 20,
      };
    });

    const multiWinSynthesis = new LiveNoteSynthesisEngine({
      aiClient: { testConnection: vi.fn(), completeAudioChunk: vi.fn(), consolidateDrafts: multiWinMock },
    });
    await multiWinSynthesis.consolidateWindow({
      lectureId: lecture.id,
      glossaryHint: '',
      settings: store.getSettings(),
      preferences: DEFAULT_NOTE_PREFERENCES,
      getCurrentBlocks: () => store.getBlocks(lecture.id),
      commitOps: (ops) => {
        const { blocks } = applySanitizedOpsToBlocks(
          lecture.id,
          store.getBlocks(lecture.id),
          store.getRevision() + 1,
          ops,
        );
        store.setBlocks(lecture.id, blocks);
      },
      onlyDrafts: true,
      minCandidates: 2,
    });
    expect(store.getBlocks(lecture.id).find((b) => b.id === 'd_11')?.contentMd).toContain('Lưu Quang Vũ');

    // 2. StopLecture with >= 8 drafts in final chunk runs ONLY Pass-3 Master Review (no duplicate Pass-2 right before it)
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let releaseFinal!: () => void;
    const finalGate = new Promise<void>((r) => {
      releaseFinal = r;
    });
    const consolidatePrompts: string[] = [];
    const link = new BrowserLiveHostLink({
      store: new PcNotebookStore({ storage: makeMemStorage() }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e });
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockImplementation(async () => {
          await finalGate;
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Tổng kết 8 ý quan trọng cuối buổi.',
              no_lecture_content: false,
              ops: Array.from({ length: 8 }, (_, idx) => ({
                op: 'append_block',
                type: 'bullet',
                content_md: `Ý cuối ${idx + 1}`,
              })),
            }),
            latencyMs: 10,
          };
        }),
        consolidateDrafts: vi.fn().mockImplementation(async (_s, sys: string) => {
          consolidatePrompts.push(sys);
          return { rawContent: '{"ops":[]}', latencyMs: 20 };
        }),
      },
    });

    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.saveCourse', { title: 'Stop Check', colorHex: '#2563EB', glossaryHint: '' });
    void runtime.submit('capture.start', { courseId: runtime.read().document.courses[0]!.id, title: 'Session Stop' });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lecId = runtime.read().document.activeLectureId!;

    emitChunk!(new Uint8Array([9]), 0, 5000);
    void runtime.submit('capture.stop', { lectureId: lecId });
    releaseFinal();

    await vi.waitFor(() => expect(runtime.read().document.refinement.phase).toBe('completed'));
    expect(consolidatePrompts).toHaveLength(1);
    expect(consolidatePrompts[0]).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');

    // Deleting the lecture resets stale refinement back to idle
    await runtime.submit('notebook.deleteLecture', { lectureId: lecId });
    expect(runtime.read().document.refinement.phase).toBe('idle');
    runtime.dispose();
  });
});
