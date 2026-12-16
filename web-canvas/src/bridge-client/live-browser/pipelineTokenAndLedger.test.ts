import { describe, expect, it, vi } from 'vitest';
import { FractionalIndex } from '../../shared/fractionalIndex';
import {
  DEFAULT_NOTE_PREFERENCES,
  type FinalReviewDepth,
  normalizeNoteCapturePreferences,
} from '../../shared/noteFormatting';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime } from '../hostRuntime';
import {
  betweenSortKey,
  InMemoryNotebookPersistence,
  NotebookStore,
} from '../notebookStore';
import { INITIAL_DOCUMENT_PROJECTION, ProjectionCore } from '../projectionCore';
import type { AppSettings, KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  applySanitizedOpsToBlocks,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  buildMasterReviewSystemPrompt,
  extractSalientFacts,
  filterCasSafeOps,
  LiveNoteSynthesisEngine,
  parseAiPatchJson,
  resolveAliasedOps,
  resolveMasterReviewModel,
  sanitizeAiOps,
} from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioEngine';
import {
  deletePcAudioBlob,
  PcNotebookStore,
  readStoredNotePreferences,
  savePcAudioBlob,
} from './pcStorage';
import { buildTutorRequest, runLiveLectureQaTurn } from './pcTutorChat';

const SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeMemStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function makeBlock(overrides: Partial<NoteBlock> & { id: string; contentMd: string }): NoteBlock {
  return {
    lectureId: 'lec_track_b',
    sortKey: 'a0001',
    type: 'bullet',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 5000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('Track B: Default Standard Final Review Depth & Honest Thorough Escalation', () => {
  it('defaults finalReviewDepth to standard across schema, normalizer, storage, and resolveMasterReviewModel', () => {
    expect(DEFAULT_NOTE_PREFERENCES.finalReviewDepth).toBe('standard');
    expect(normalizeNoteCapturePreferences(undefined).finalReviewDepth).toBe('standard');
    expect(normalizeNoteCapturePreferences({}).finalReviewDepth).toBe('standard');
    expect(
      normalizeNoteCapturePreferences({
        finalReviewDepth: 'bogus_depth' as unknown as FinalReviewDepth,
      }).finalReviewDepth,
    ).toBe('standard');
    expect(readStoredNotePreferences(null).finalReviewDepth).toBe('standard');
    expect(
      readStoredNotePreferences(
        makeMemStorage({
          keyleaf_studio_preferences_v1: JSON.stringify({ summaryStyle: 'study' }),
        }),
      ).finalReviewDepth,
    ).toBe('standard');

    // Default & explicit 'standard' keep -medium (zero silent -high burn)
    expect(resolveMasterReviewModel(SETTINGS)).toEqual({
      primary: 'gemini-4-hydrogen-medium',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(resolveMasterReviewModel(SETTINGS, 'standard')).toEqual({
      primary: 'gemini-4-hydrogen-medium',
      fallback: 'gemini-4-hydrogen-medium',
    });
    expect(resolveMasterReviewModel(SETTINGS, 'off')).toEqual({
      primary: 'gemini-4-hydrogen-medium',
      fallback: 'gemini-4-hydrogen-medium',
    });

    // Explicit 'thorough' stays 100% honest on -high
    expect(normalizeNoteCapturePreferences({ finalReviewDepth: 'thorough' }).finalReviewDepth).toBe(
      'thorough',
    );
    expect(resolveMasterReviewModel(SETTINGS, 'thorough')).toEqual({
      primary: 'gemini-4-hydrogen-high',
      fallback: 'gemini-4-hydrogen-medium',
    });
  });

  it('runs runMasterReview on -medium by default and honors explicit thorough on -high even for small sessions', async () => {
    const seenOverrides: Array<{ primary: string; fallback: string } | undefined> = [];
    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async (_s, _sys, _json, override) => {
          seenOverrides.push(override);
          return { rawContent: '{"ops":[]}', latencyMs: 15 };
        }),
      },
    });

    const smallBlocks = [
      makeBlock({ id: 'b1', contentMd: 'Thuật toán Dijkstra yêu cầu trọng số không âm.' }),
      makeBlock({ id: 'b2', sortKey: 'a0002', contentMd: 'Độ phức tạp $O((V+E)\\log V)$.' }),
    ];

    await synthesis.runMasterReview({
      lectureId: 'lec_track_b',
      lectureTitle: 'Graphs',
      glossaryHint: 'Dijkstra',
      settings: SETTINGS,
      getCurrentBlocks: () => smallBlocks,
      commitOps: vi.fn(),
    });

    await synthesis.runMasterReview({
      lectureId: 'lec_track_b',
      lectureTitle: 'Graphs',
      glossaryHint: 'Dijkstra',
      settings: SETTINGS,
      preferences: { finalReviewDepth: 'thorough' },
      getCurrentBlocks: () => smallBlocks,
      commitOps: vi.fn(),
    });

    expect(seenOverrides).toEqual([
      { primary: 'gemini-4-hydrogen-medium', fallback: 'gemini-4-hydrogen-medium' },
      { primary: 'gemini-4-hydrogen-high', fallback: 'gemini-4-hydrogen-medium' },
    ]);
  });
});

describe('Track B: Pass 1 & Pass 2/3 Prompt Token Ceilings & Visual Security Contracts', () => {
  it('enforces Pass 1 <= 2,229 chars and Pass 2/3 <= 3,950 chars while preserving all accuracy, bilingual, and SVG/chart security rules', () => {
    const livePrompt = buildLiveSystemPrompt('');
    const consolPrompt = buildConsolidationSystemPrompt('');
    const masterPrompt = buildMasterReviewSystemPrompt('');

    // Token ceiling guarantees (baseline: Live 2,229ch, Consol 4,406ch, Master 5,079ch)
    expect(livePrompt.length).toBeLessThanOrEqual(2229);
    expect(consolPrompt.length).toBeLessThanOrEqual(3500);
    expect(masterPrompt.length).toBeLessThanOrEqual(3950);

    // Pass 1 mandatory contract terms
    expect(livePrompt).toContain('conversational');
    expect(livePrompt).not.toContain('non-lecture chatter');
    expect(livePrompt.toLowerCase()).toContain('action item');
    expect(livePrompt.toLowerCase()).toContain('decision');
    expect(livePrompt).toContain('640');
    expect(livePrompt).toMatch(/machine learning/i);
    expect(livePrompt).toMatch(/never.*transliterate|never.*phonetic/i);
    expect(livePrompt).toMatch(/update_block.*RECENT_BLOCKS|RECENT_BLOCKS.*update_block/s);
    expect(livePrompt).toContain('==highlight==');
    expect(livePrompt).not.toMatch(/\bsvg\b|\bchart\b/i);

    // Pass 2/3 mandatory contract + SVG/chart sanitization guardrails
    expect(consolPrompt).toContain('transcript_window');
    expect(consolPrompt).toContain('potentially_missed_facts');
    expect(consolPrompt.toLowerCase()).toContain('action item');
    expect(consolPrompt).toMatch(/GFM|pipe table/i);
    expect(consolPrompt).toContain('==highlight==');
    expect(consolPrompt).toContain('<visual preserved ...>');
    expect(consolPrompt).toContain('viewBox');
    expect(consolPrompt).toContain("('...')");
    expect(consolPrompt).toContain('<script>');
    expect(consolPrompt).toContain('<style>');
    expect(consolPrompt).toContain('<foreignObject>');
    expect(consolPrompt).toContain('<image>');
    expect(consolPrompt).toContain('chartType');
    expect(consolPrompt).toMatch(/never fabricate data|grounded only/i);
    expect(consolPrompt).toMatch(/machine learning/i);
    expect(consolPrompt).toMatch(/never.*transliterate|never.*phonetic/i);

    expect(masterPrompt).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');
    expect(masterPrompt).toContain('global_session_overview');
    expect(masterPrompt).toContain('svg');
    expect(masterPrompt).toContain('chart');
  });

  it('drops pure ellipsis and whitespace entries in buildLiveUserContext without emitting empty LAST_BOUNDARY_TAIL', () => {
    const ctx = buildLiveUserContext([], ['...', '  …  ', '   '], 0, 5000);
    expect(ctx.userContext).not.toContain('LAST_BOUNDARY_TAIL');
    expect(ctx.userContext).not.toContain('RECENT_TRANSCRIPTS');
  });
});

describe('Track B: Unicode Vietnamese & Markdown-Boundary Entity Extraction', () => {
  it('eliminates ASCII-truncated fragments and spoken/Markdown stop words while preserving real proper nouns Minh and Dijkstra', () => {
    const corpus =
      'Thì đấy... Tui nghĩ Cái Lỗi Gọi Hàm Khác\n**Nguyên nhân:** Minh phụ trách Dijkstra';
    const facts = extractSalientFacts(corpus);

    for (const junk of ['Th', 'Thì', 'Tui', 'Cái', 'Lỗi', 'Gọi', 'Nguyên', 'Hàm', 'Khác']) {
      expect(facts).not.toContain(junk);
    }
    expect(facts).toContain('Minh');
    expect(facts).toContain('Dijkstra');

    // NFD decomposed Vietnamese must never truncate "Thì" -> "Th" either
    const nfdFacts = extractSalientFacts(corpus.normalize('NFD'));
    expect(nfdFacts).not.toContain('Th');
    expect(nfdFacts).not.toContain('Thì');
    expect(nfdFacts).toContain('Minh');
    expect(nfdFacts).toContain('Dijkstra');
  });

  it('treats Markdown headings, bullets, bold labels, colons, and em-dashes as clause boundaries without dropping valid proper nouns', () => {
    const markdownNotes = [
      '## Phân tích độ phức tạp',
      '- **Chi tiết:** Không dùng đệ quy vì dễ tràn bộ nhớ.',
      '- **Lưu ý:** Chú ý điều kiện biên left <= right và O(n log n).',
      '— Kết luận: Tóm tắt thuật toán Bellman-Ford do Minh trình bày.',
      '– Ví dụ: Dijkstra áp dụng khi w >= 0.',
    ].join('\n');

    const facts = extractSalientFacts(markdownNotes);
    for (const junk of ['Phân', 'Chi', 'Không', 'Lưu', 'Chú', 'Kết', 'Tóm', 'Ví']) {
      expect(facts).not.toContain(junk);
    }
    expect(facts).toContain('O(n log n)');
    expect(facts).toContain('left <= right');
    expect(facts).toContain('w >= 0');
    expect(facts).toContain('Bellman');
    expect(facts).toContain('Ford');
    expect(facts).toContain('Minh');
    expect(facts).toContain('Dijkstra');

    // Mid-sentence proper surname "Lưu Quang Vũ" and sentence-initial "Minh" are preserved
    expect(extractSalientFacts('Tác giả Lưu Quang Vũ viết kịch bản.')).toEqual(
      expect.arrayContaining(['Lưu', 'Quang', 'Vũ']),
    );
    expect(extractSalientFacts('Minh phụ trách chuẩn bị bộ dữ liệu kiểm thử.')).toContain('Minh');

    // ALL-CAPS Vietnamese words do not get chopped by ASCII word boundaries into bogus acronyms
    const capsFacts = extractSalientFacts('THÌ ĐÂY LÀ HÀM API VÀ BFS');
    expect(capsFacts).not.toContain('TH');
    expect(capsFacts).not.toContain('H');
    expect(capsFacts).toContain('API');
    expect(capsFacts).toContain('BFS');
  });
});

describe('Track B: Zero nlc=true / Empty / Ellipsis Transcript Leaks in Rebuild & Live Synthesis', () => {
  it('never leaks no_lecture_content:true or ellipsis transcripts into recentTranscripts during rebuildFromSpeechChunks', async () => {
    const seenUserContexts: string[] = [];
    const responses = [
      { verbatim_heard: 'Alo 1 2 3 test mic thôi nhé', no_lecture_content: true, ops: [] },
      { verbatim_heard: '...', no_lecture_content: false, ops: [] },
      { verbatim_heard: '  …  ', no_lecture_content: true, ops: [] },
      {
        verbatim_heard: 'Thuật toán Dijkstra yêu cầu trọng số không âm w >= 0.',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'bullet', content_md: 'Dijkstra yêu cầu $w \\ge 0$.' }],
      },
      {
        verbatim_heard: 'trọng số không âm w >= 0 nên mỗi đỉnh chỉ lấy ra khỏi heap một lần.',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'bullet', content_md: 'Mỗi đỉnh lấy ra khỏi heap đúng 1 lần.' }],
      },
    ];
    let idx = 0;

    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(async (_s, _sys, userCtx) => {
          seenUserContexts.push(userCtx);
          const payload = responses[idx++] ?? { verbatim_heard: '', no_lecture_content: true, ops: [] };
          return { rawContent: JSON.stringify(payload), latencyMs: 12 };
        }),
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 15 }),
      },
    });

    let blocks: NoteBlock[] = [];
    let rev = 1;
    const dummyWav = encodePcm16Wav(new Float32Array(1600), 16_000);

    await synthesis.rebuildFromSpeechChunks({
      lectureId: 'lec_rebuild_clean',
      lectureTitle: 'Dijkstra',
      glossaryHint: 'Dijkstra',
      settings: SETTINGS,
      preferences: { finalReviewDepth: 'standard' },
      speechChunks: responses.map((_, i) => ({
        wavBytes: dummyWav,
        startMs: i * 5000,
        endMs: (i + 1) * 5000,
      })),
      getCurrentBlocks: () => blocks,
      commitOps: (ops) => {
        blocks = applySanitizedOpsToBlocks('lec_rebuild_clean', blocks, ++rev, ops).blocks;
      },
    });

    // Chunks 2..4 must NEVER receive filtered nlc=true banter or "..." in userContext
    expect(seenUserContexts[1]).not.toContain('Alo 1 2 3');
    expect(seenUserContexts[2]).not.toContain('...');
    expect(seenUserContexts[3]).not.toContain('Alo 1 2 3');
    expect(seenUserContexts[3]).not.toContain('LAST_BOUNDARY_TAIL');

    // Chunk 5 receives substantive Chunk 4 boundary tail
    expect(seenUserContexts[4]).toContain('LAST_BOUNDARY_TAIL:');
    expect(seenUserContexts[4]).toContain('Dijkstra');

    // Stored recentTranscripts contain ONLY the two substantive chunks (with overlap stitched)
    const recent = synthesis.getRecentTranscripts('lec_rebuild_clean');
    expect(recent).toHaveLength(2);
    expect(recent.join(' ')).not.toContain('Alo 1 2 3');
    expect(recent).not.toContain('...');
    expect(recent[0]).toContain('Dijkstra');
    expect(recent[1]).toBe('nên mỗi đỉnh chỉ lấy ra khỏi heap một lần.');
  });

  it('keeps live UI displayTranscript for spoken nlc=true banter while suppressing pure ellipsis and keeping recentTranscripts clean', async () => {
    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi
          .fn()
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard: 'Alo mọi người nghe rõ không ạ',
              no_lecture_content: true,
              ops: [],
            }),
            latencyMs: 10,
          })
          .mockResolvedValueOnce({
            rawContent: JSON.stringify({
              verbatim_heard: '...',
              no_lecture_content: true,
              ops: [],
            }),
            latencyMs: 10,
          }),
        consolidateDrafts: vi.fn(),
      },
    });

    const dummyWav = encodePcm16Wav(new Float32Array(1600), 16_000);
    const banterRes = await synthesis.processAudioChunk({
      lectureId: 'lec_live_clean',
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => [],
      wavBytes: dummyWav,
      startMs: 0,
      endMs: 3000,
    });
    expect(banterRes.displayTranscript).toBe('Alo mọi người nghe rõ không ạ');
    expect(synthesis.getRecentTranscripts('lec_live_clean')).toHaveLength(0);

    const ellipsisRes = await synthesis.processAudioChunk({
      lectureId: 'lec_live_clean',
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => [],
      wavBytes: dummyWav,
      startMs: 3000,
      endMs: 6000,
    });
    expect(ellipsisRes.displayTranscript).toBeNull();
    expect(synthesis.getRecentTranscripts('lec_live_clean')).toHaveLength(0);
  });
});

function makeSpeechWavBlob(durationSec = 2.5): Blob {
  const sr = 16_000;
  const total = Math.round(sr * durationSec);
  const samples = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    // 0.3s silence + 1.9s harmonic speech + 0.3s silence
    if (i >= sr * 0.3 && i < sr * 2.2) {
      samples[i] =
        0.18 * Math.sin((2 * Math.PI * 220 * i) / sr) +
        0.1 * Math.sin((2 * Math.PI * 660 * i) / sr);
    }
  }
  const wavBytes = encodePcm16Wav(samples, sr);
  const copy = new Uint8Array(wavBytes.byteLength);
  copy.set(wavBytes);
  return new Blob([copy.buffer], { type: 'audio/wav' });
}

describe('Summary Quality §3: Prompt Budgets, Context Cues, Two-Map CAS, insert_before, Numbered Coalescing & Prepend', () => {
  it('enforces strict prompt targets (Live<=2180, Consol<=3420, Master<=3900) and heading/list/insert_before contracts across Pass 1, 2, 3, and TutorChat', async () => {
    const livePrompt = buildLiveSystemPrompt('');
    const consolPrompt = buildConsolidationSystemPrompt('');
    const masterPrompt = buildMasterReviewSystemPrompt('');

    expect(livePrompt.length).toBeLessThanOrEqual(2180);
    expect(consolPrompt.length).toBeLessThanOrEqual(3420);
    expect(masterPrompt.length).toBeLessThanOrEqual(3900);

    // Pass 1 heading, nested sub-bullet, and grouped numbered instructions (zero meta-placeholder leakage!)
    expect(livePrompt).toContain('OUTLINE');
    expect(livePrompt).toContain('BLOCKS_SINCE_HEADING');
    expect(livePrompt).toContain('2-space');
    expect(livePrompt).not.toContain('**Key Concept**');
    expect(livePrompt).not.toContain('  - detail');
    expect(livePrompt).toContain('numbered');
    expect(livePrompt).toContain('append_lines');
    expect(livePrompt).not.toMatch(/\bsvg\b|\bchart\b/i);

    // Pass 2 & Pass 3 insert_before + read-only section_context anchors + anti-slop discipline
    expect(consolPrompt).toContain('insert_before');
    expect(consolPrompt).toContain('before_id');
    expect(consolPrompt).toContain('section_context');
    expect(consolPrompt).toContain('2-space');
    expect(consolPrompt).not.toContain('**Key Concept**');
    expect(consolPrompt).not.toContain('  - detail');
    expect(consolPrompt).toContain('numbered');
    expect(masterPrompt).toContain('insert_before');
    expect(masterPrompt).toContain('before_id');
    expect(masterPrompt).not.toContain('**Key Concept**');
    expect(masterPrompt).not.toContain('  - detail');

    // TutorChat prompt & applyExplicitAskOps support insert_before (anchor timestamps + visual validation)
    const existingBlocks: NoteBlock[] = [
      makeBlock({
        id: 'b_first',
        sortKey: '0001V',
        type: 'bullet',
        contentMd: 'First bullet',
        audioStartMs: 12_000,
        audioEndMs: 18_000,
        status: 'stable',
      }),
    ];
    const req = buildTutorRequest({
      courseTitle: 'Algorithms',
      glossaryHint: 'Dijkstra',
      lectureTitle: 'Graphs',
      lectureStatus: 'COMPLETED',
      blocks: existingBlocks,
      recentTranscripts: [],
      priorTurns: [],
      question: 'Add a section heading before the first bullet',
    });
    expect(req.messages[0]!.content).toContain('insert_before');
    expect(req.messages[0]!.content).toContain('before_id');
    expect(req.messages[0]!.content).toContain('2-space');
    expect(req.messages[0]!.content).not.toContain('  - detail');

    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Graphs');
    store.setBlocks(lecture.id, existingBlocks);

    await runLiveLectureQaTurn({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn().mockResolvedValue({
          answerMd: JSON.stringify({
            reply_md: 'Added heading before the first bullet.',
            edit_summary: 'Added section heading',
            ops: [
              {
                op: 'insert_before',
                before_id: '[b_first]',
                type: 'h2',
                content_md: '## Shortest Path Overview',
              },
              // Invalid SVG inserted via insert_before MUST be rejected by visual validation
              {
                op: 'insert_before',
                before_id: 'b_first',
                type: 'code',
                code_lang: 'svg',
                content_md: '<svg><script>alert(1)</script></svg>',
              },
            ],
          }),
          latencyMs: 15,
        }),
      },
      lectureId: lecture.id,
      question: 'Add a heading before b_first',
      recentTranscripts: [],
    });

    const updatedBlocks = store.getBlocks(lecture.id);
    expect(updatedBlocks).toHaveLength(2);
    expect(updatedBlocks[0]!.type).toBe('h2');
    expect(updatedBlocks[0]!.contentMd).toBe('Shortest Path Overview');
    expect(updatedBlocks[0]!.audioStartMs).toBe(12_000);
    expect(updatedBlocks[0]!.audioEndMs).toBe(18_000);
    expect(updatedBlocks[0]!.sortKey < updatedBlocks[1]!.sortKey).toBe(true);
    expect(updatedBlocks[1]!.id).toBe('b_first');
  });

  it('emits empty OUTLINE hint and BLOCKS_SINCE_HEADING only when >= 5 at the end of volatileLines', () => {
    const emptyCtx = buildLiveUserContext([], [], 0, 5000);
    expect(emptyCtx.userContext).toContain('OUTLINE: (none — start with h1/h2)');
    expect(emptyCtx.userContext).not.toContain('BLOCKS_SINCE_HEADING:');

    const fourNoHeading = Array.from({ length: 4 }, (_, i) =>
      makeBlock({ id: `b_${i}`, sortKey: `a000${i + 1}`, type: 'bullet', contentMd: `Point ${i}` }),
    );
    const retractedExtra = makeBlock({
      id: 'b_retracted',
      sortKey: 'a0009',
      type: 'bullet',
      contentMd: 'Retracted point',
      status: 'retracted',
    });
    const ctx4 = buildLiveUserContext([...fourNoHeading, retractedExtra], [], 5000, 10_000);
    expect(ctx4.userContext).toContain('OUTLINE: (none — start with h1/h2)');
    expect(ctx4.userContext).not.toContain('BLOCKS_SINCE_HEADING:');

    const fiveAfterHeading: NoteBlock[] = [
      makeBlock({ id: 'h1', sortKey: 'a0001', type: 'h2', contentMd: 'Greedy Algorithms' }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeBlock({
          id: `b_${i + 1}`,
          sortKey: `a000${i + 2}`,
          type: 'bullet',
          contentMd: `Detail ${i + 1}`,
        }),
      ),
    ];
    const ctx5 = buildLiveUserContext(
      fiveAfterHeading,
      ['Uncovered transcript mentioning Kruskal MST'],
      10_000,
      15_000,
    );
    expect(ctx5.userContext).not.toContain('OUTLINE: (none — start with h1/h2)');
    expect(ctx5.userContext).toContain('BLOCKS_SINCE_HEADING: 5');

    // Must appear AFTER open_construct: and preserve RECENT_TRANSCRIPTS -> ACOUSTIC_OVERLAP_MS split
    const openIdx = ctx5.userContext.indexOf('open_construct:');
    const cadenceIdx = ctx5.userContext.indexOf('BLOCKS_SINCE_HEADING: 5');
    expect(openIdx).toBeGreaterThan(0);
    expect(cadenceIdx).toBeGreaterThan(openIdx);
    const transcriptSplit = ctx5.userContext
      .split('RECENT_TRANSCRIPTS:\n')[1]!
      .split('\nACOUSTIC_OVERLAP_MS:')[0]!
      .split('\n');
    expect(transcriptSplit).toHaveLength(1);
  });

  it('enforces two-map CAS in filterCasSafeOps and consolidateSlice (allows slice/prev/stubbed/locked anchors for insert, blocks mutations & distant headings & append_block)', async () => {
    const distantHeading = makeBlock({
      id: 'h_distant',
      sortKey: '0001V',
      type: 'h1',
      contentMd: 'Distant Intro',
      status: 'stable',
      revision: 1,
    });
    const prevActive = makeBlock({
      id: 'b_prev',
      sortKey: '0002V',
      type: 'h2',
      contentMd: 'Previous Section',
      status: 'stable',
      revision: 2,
    });
    const slice0 = makeBlock({
      id: 'b_s0',
      sortKey: '0003V',
      type: 'bullet',
      contentMd: 'Draft item 0',
      status: 'draft',
      revision: 3,
    });
    const lockedMid = makeBlock({
      id: 'b_locked',
      sortKey: '0004V',
      type: 'paragraph',
      contentMd: 'User locked note',
      status: 'user_locked',
      revision: 4,
    });
    const stubbedSvg = makeBlock({
      id: 'b_svg',
      sortKey: '0005V',
      type: 'code',
      codeLang: 'svg',
      contentMd: `<svg viewBox='0 0 640 340'><title>Big Diagram</title>${'<rect x="1" y="1" width="10" height="10"/>'.repeat(16)}</svg>`,
      status: 'stable',
      revision: 5,
    });
    const slice1 = makeBlock({
      id: 'b_s1',
      sortKey: '0006V',
      type: 'bullet',
      contentMd: 'Draft item 1',
      status: 'draft',
      revision: 6,
    });
    const liveBlocks = [distantHeading, prevActive, slice0, lockedMid, stubbedSvg, slice1];

    const mutableRevisions = new Map<string, number>([
      ['b_s0', 3],
      ['b_s1', 6],
    ]);
    const anchorRevisions = new Map<string, number>([
      ['b_prev', 2],
      ['b_s0', 3],
      ['b_locked', 4],
      ['b_svg', 5],
      ['b_s1', 6],
    ]);

    const parsed = parseAiPatchJson(
      JSON.stringify({
        ops: [
          // Allowed: insert_before slice[0] with temp_id + chained insert_after(temp_id)
          { op: 'insert_before', before_id: 'b_s0', temp_id: 't_head', type: 'h2', content_md: 'New Topic' },
          { op: 'insert_after', after_id: 't_head', type: 'paragraph', content_md: 'Lead summary' },
          // Allowed: insert_after immediate prev active, stubbed visual, and interleaved user_locked
          { op: 'insert_after', after_id: 'b_prev', type: 'paragraph', content_md: 'After prev' },
          { op: 'insert_after', after_id: 'b_svg', type: 'paragraph', content_md: 'Caption after SVG' },
          { op: 'insert_after', after_id: 'b_locked', type: 'bullet', content_md: 'After locked' },
          // Rejected: update/retract/append_lines on non-mutable anchors (prevActive, stubbedSvg, user_locked)
          { op: 'update_block', target_id: 'b_prev', content_md: 'Mutate prev' },
          { op: 'retract_block', target_id: 'b_svg', reason: 'Try retract stub' },
          { op: 'append_lines', target_id: 'b_locked', appended_md: 'Mutate locked' },
          // Rejected: insert_before/insert_after on distant historical heading not in anchorRevisions + chained op on rejected temp_id
          { op: 'insert_after', after_id: 'h_distant', temp_id: 't_bad', type: 'h3', content_md: 'Bad distant insert' },
          { op: 'insert_after', after_id: 't_bad', type: 'bullet', content_md: 'Chained off rejected' },
          { op: 'insert_before', before_id: 'h_distant', type: 'h2', content_md: 'Bad prepend distant' },
          // Rejected: append_block in Pass 2/3
          { op: 'append_block', type: 'bullet', content_md: 'Raw append rejected' },
        ],
      }),
    );

    const safe = filterCasSafeOps(parsed.ops, mutableRevisions, anchorRevisions, liveBlocks);
    expect(safe.map((o) => o.contentMd)).toEqual([
      'New Topic',
      'Lead summary',
      'After prev',
      'Caption after SVG',
      'After locked',
    ]);

    // Mutated revision on anchor or mutable block rejects those ops
    const mutatedLive = liveBlocks.map((b) =>
      b.id === 'b_s0' || b.id === 'b_prev' ? { ...b, revision: b.revision + 1 } : b,
    );
    const safeAfterRace = filterCasSafeOps(parsed.ops, mutableRevisions, anchorRevisions, mutatedLive);
    expect(safeAfterRace.map((o) => o.contentMd)).toEqual(['Caption after SVG', 'After locked']);

    // End-to-end consolidateWindow verifies consolidateSlice builds mutableRevisions & anchorRevisions accurately
    // Order: [h_distant, b_prev, b_svg (stable -> included via lookbackStableCount: 1 & stubbed), b_s0 (draft), b_locked (interleaved user_locked), b_s1 (draft)]
    let currentBlocks: NoteBlock[] = [
      distantHeading,
      prevActive,
      { ...stubbedSvg, sortKey: '0003V' },
      { ...slice0, sortKey: '0004V' },
      { ...lockedMid, sortKey: '0005V' },
      slice1,
    ];
    let rev = 10;
    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({
            ops: [
              { op: 'insert_before', before_id: 'b_svg', type: 'h3', content_md: 'Core Steps', target_status: 'stable' },
              { op: 'insert_after', after_id: 'b_prev', type: 'paragraph', content_md: 'Bridge after prev', target_status: 'stable' },
              { op: 'insert_after', after_id: 'b_locked', type: 'bullet', content_md: 'Follow-up after locked', target_status: 'stable' },
              { op: 'insert_after', after_id: 'b_svg', type: 'paragraph', content_md: 'Figure explanation', target_status: 'stable' },
              { op: 'insert_after', after_id: 'h_distant', type: 'h2', content_md: 'Must be rejected', target_status: 'stable' },
              { op: 'update_block', target_id: 'b_svg', content_md: 'Overwrite stub', target_status: 'stable' },
              { op: 'update_block', target_id: 'b_prev', content_md: 'Overwrite prev', target_status: 'stable' },
              { op: 'update_block', target_id: 'b_s1', content_md: 'Clean item 1', target_status: 'stable' },
            ],
          }),
          latencyMs: 20,
        }),
      },
    });

    await synthesis.consolidateWindow({
      lectureId: 'lec_track_b',
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => currentBlocks,
      commitOps: (ops) => {
        currentBlocks = applySanitizedOpsToBlocks('lec_track_b', currentBlocks, ++rev, ops).blocks;
      },
      onlyDrafts: true,
      minCandidates: 2,
      lookbackStableCount: 1,
    });

    expect(currentBlocks.some((b) => b.contentMd === 'Core Steps')).toBe(true);
    expect(currentBlocks.some((b) => b.contentMd === 'Bridge after prev')).toBe(true);
    expect(currentBlocks.some((b) => b.contentMd === 'Follow-up after locked')).toBe(true);
    expect(currentBlocks.some((b) => b.contentMd === 'Figure explanation')).toBe(true);
    expect(currentBlocks.some((b) => b.contentMd === 'Must be rejected')).toBe(false);
    expect(currentBlocks.find((b) => b.id === 'b_svg')?.contentMd).toContain('<title>Big Diagram</title>');
    expect(currentBlocks.find((b) => b.id === 'b_prev')?.contentMd).toBe('Previous Section');
    expect(currentBlocks.find((b) => b.id === 'b_s1')?.contentMd).toBe('Clean item 1');
  });

  it('sanitizes strictAnchors, heading prefixes/promotions/dedup, alias resolution for beforeId, and same-batch + cross-chunk numbered coalescing', () => {
    // 1. resolveAliasedOps resolves beforeId cleanly
    const aliased = resolveAliasedOps(
      [{ op: 'insert_before', beforeId: 'b1', type: 'h2', contentMd: 'Intro' }],
      new Map([['b1', 'blk_real_1']]),
    );
    expect(aliased[0]!.beforeId).toBe('blk_real_1');

    // 2. strictAnchors drops unresolved insert_before/insert_after; useAnchorTimestamps propagates through tempId chains
    const base = [
      makeBlock({
        id: 'b1',
        sortKey: '0001V',
        type: 'h2',
        contentMd: 'AVL Tree',
        audioStartMs: 2000,
        audioEndMs: 6000,
      }),
      makeBlock({
        id: 'b2',
        sortKey: '0002V',
        type: 'paragraph',
        contentMd: 'Height is balanced.',
        audioStartMs: 6000,
        audioEndMs: 10_000,
      }),
    ];
    const strictOps = sanitizeAiOps(
      [
        { op: 'insert_before', beforeId: 'missing_id', type: 'h2', contentMd: 'Dropped' },
        { op: 'insert_after', afterId: 'missing_id', type: 'bullet', contentMd: 'Also dropped' },
        // Duplicate neighbor heading right before b2 (prev is h2 "AVL Tree") -> deduplicated!
        { op: 'insert_before', beforeId: 'b2', type: 'h2', contentMd: '## **AVL Tree**' },
        // Valid chained insert_before + insert_after with anchor timestamps
        { op: 'insert_before', beforeId: 'b2', tempId: 't1', type: 'h3', contentMd: '### Balance Factor' },
        { op: 'insert_after', afterId: 't1', type: 'paragraph', contentMd: '## Promoted Subheading' },
        // Multi-line paragraph starting with # must NOT be promoted
        { op: 'insert_after', afterId: 'b2', type: 'paragraph', contentMd: '## Line 1\nLine 2' },
      ],
      base,
      null,
      90_000,
      95_000,
      { strictAnchors: true, useAnchorTimestamps: true, coalesceNumbered: false },
    );

    expect(strictOps).toHaveLength(3);
    expect(strictOps[0]).toMatchObject({
      kind: 'insert_before',
      beforeBlockId: 'b2',
      tempId: 't1',
      type: 'h3',
      contentMd: 'Balance Factor',
      audioStartMs: 6000,
      audioEndMs: 10_000,
    });
    expect(strictOps[1]).toMatchObject({
      kind: 'insert_after',
      afterBlockId: 't1',
      type: 'h2',
      contentMd: 'Promoted Subheading',
      audioStartMs: 6000,
      audioEndMs: 10_000,
    });
    expect(strictOps[2]).toMatchObject({
      kind: 'insert_after',
      afterBlockId: 'b2',
      type: 'paragraph',
      contentMd: '## Line 1\nLine 2',
    });

    // 3. Same-batch numbered coalescing (merges matching draft ops without tempId, keeps tempId/status changes separate)
    const sameBatch = sanitizeAiOps(
      [
        { op: 'append_block', type: 'numbered', contentMd: '1. Step A', targetStatus: 'draft' },
        { op: 'append_block', type: 'numbered', contentMd: '2. Step B', targetStatus: 'draft' },
        { op: 'append_block', type: 'numbered', contentMd: '3. Step C', tempId: 't_keep', targetStatus: 'draft' },
      ],
      [],
      null,
      0,
      5000,
      { coalesceNumbered: true },
    );
    expect(sameBatch).toHaveLength(2);
    expect(sameBatch[0]).toMatchObject({
      kind: 'append',
      type: 'numbered',
      contentMd: '1. Step A\n2. Step B',
    });
    expect(sameBatch[1]).toMatchObject({
      kind: 'append',
      type: 'numbered',
      tempId: 't_keep',
      contentMd: '3. Step C',
    });

    // 4. Cross-chunk numbered coalescing respects draft status, < 20_000ms gap, ellipsis priority, and 1. restart after >=2 items
    const draftOneItem = makeBlock({
      id: 'n_1',
      type: 'numbered',
      contentMd: '1. Initialize distance array',
      audioStartMs: 0,
      audioEndMs: 5000,
      status: 'draft',
    });
    const coalescedCont = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: '2. Push source into min-heap' }],
      [draftOneItem],
      null,
      10_000,
      15_000,
      { coalesceNumbered: true },
    );
    expect(coalescedCont).toEqual([
      {
        kind: 'append_lines',
        targetBlockId: 'n_1',
        appendedMd: '2. Push source into min-heap',
        audioEndMs: 15_000,
      },
    ]);

    // Gap >= 20_000ms does NOT coalesce
    const overGap = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: '2. Later step' }],
      [draftOneItem],
      null,
      25_000,
      30_000,
      { coalesceNumbered: true },
    );
    expect(overGap[0]!.kind).toBe('append');

    // Stable tail does NOT coalesce
    const stableTail = { ...draftOneItem, status: 'stable' as const };
    const stableNoMerge = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: '2. Next step' }],
      [stableTail],
      null,
      10_000,
      15_000,
      { coalesceNumbered: true },
    );
    expect(stableNoMerge[0]!.kind).toBe('append');

    // Explicit "1." restart after >=2-item tail starts a new block, while "3." continues via append_lines
    const draftTwoItems = makeBlock({
      id: 'n_2',
      type: 'numbered',
      contentMd: '1. Step one\n2. Step two',
      audioStartMs: 0,
      audioEndMs: 5000,
      status: 'draft',
    });
    const restartOp = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: '1. New algorithm phase' }],
      [draftTwoItems],
      null,
      10_000,
      15_000,
      { coalesceNumbered: true },
    );
    expect(restartOp[0]!.kind).toBe('append');

    const continueThreeOp = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: '3. Step three' }],
      [draftTwoItems],
      null,
      10_000,
      15_000,
      { coalesceNumbered: true },
    );
    expect(continueThreeOp[0]!.kind).toBe('append_lines');

    // Dangling ellipsis continuation runs BEFORE cross-chunk numbered append_lines
    const ellipsisNumbered = makeBlock({
      id: 'n_ell',
      type: 'numbered',
      contentMd: '1. Kiểm tra điều kiện dừng của thuật toán tìm đường đi ngắn...',
      audioStartMs: 0,
      audioEndMs: 5000,
      status: 'draft',
    });
    const ellipsisRes = sanitizeAiOps(
      [
        {
          op: 'append_block',
          type: 'numbered',
          contentMd: '1. Kiểm tra điều kiện dừng của thuật toán tìm đường đi ngắn nhất.',
        },
      ],
      [ellipsisNumbered],
      null,
      4400,
      9000,
      { coalesceNumbered: true },
    );
    expect(ellipsisRes).toHaveLength(1);
    expect(ellipsisRes[0]!.kind).toBe('update');
  });

  it('prepends cleanly via applySanitizedOpsToBlocks, betweenSortKey(null, k), NotebookStore, and ProjectionCore (with and without leading retracted tombstones)', () => {
    const [k1, k2] = FractionalIndex.generateEvenKeys(2);
    const beforeK1 = betweenSortKey(null, k1!);
    expect(beforeK1 < k1!).toBe(true);
    expect(FractionalIndex.isValidKey(beforeK1)).toBe(true);
    const beforeAgain = betweenSortKey(null, beforeK1);
    expect(beforeAgain < beforeK1).toBe(true);

    // Case 1: insert_before(b0) without tombstones + chained insert_after(tempId)
    const b0 = makeBlock({ id: 'b0', sortKey: k1!, type: 'paragraph', contentMd: 'First body' });
    const b1 = makeBlock({ id: 'b1', sortKey: k2!, type: 'paragraph', contentMd: 'Second body' });
    const res1 = applySanitizedOpsToBlocks('lec_track_b', [b0, b1], 2, [
      {
        kind: 'insert_before',
        beforeBlockId: 'b0',
        tempId: 't_h1',
        type: 'h1',
        contentMd: 'Document Title',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 5000,
        status: 'stable',
      },
      {
        kind: 'insert_after',
        afterBlockId: 't_h1',
        type: 'h2',
        contentMd: 'Section 1',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 5000,
        status: 'stable',
      },
    ]);
    expect(res1.blocks.map((b) => b.contentMd)).toEqual([
      'Document Title',
      'Section 1',
      'First body',
      'Second body',
    ]);
    expect(res1.blocks[0]!.sortKey < res1.blocks[1]!.sortKey).toBe(true);
    expect(res1.blocks[1]!.sortKey < res1.blocks[2]!.sortKey).toBe(true);
    expect(res1.mutations[0]).toMatchObject({ type: 'insert', afterBlockId: null });

    // Apply those exact deltas to NotebookStore AND ProjectionCore -> both prepend at index 0
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB' });
    const lec = store.createLecture(course.id, 'Prepend Test');
    store.setBlocks(lec.id, [
      { ...b0, lectureId: lec.id },
      { ...b1, lectureId: lec.id },
    ]);
    store.applyBlockDeltas(lec.id, res1.mutations);
    expect(store.getActiveBlocks(lec.id).map((b) => b.contentMd)).toEqual([
      'Document Title',
      'Section 1',
      'First body',
      'Second body',
    ]);

    // Normal afterBlockId: null append with larger sortKey still appends to tail!
    const tailBlock = makeBlock({
      id: 'b_tail',
      lectureId: lec.id,
      sortKey: 'z9999',
      contentMd: 'Tail append',
    });
    store.applyBlockDeltas(lec.id, [{ type: 'insert', block: tailBlock, afterBlockId: null }]);
    expect(store.getActiveBlocks(lec.id).at(-1)?.id).toBe('b_tail');

    const proj = new ProjectionCore();
    proj.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'notebook',
      revision: 1,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: lec.id,
        blocks: [
          { ...b0, lectureId: lec.id },
          { ...b1, lectureId: lec.id },
        ],
        revision: 1,
      },
    });
    proj.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 2,
      patch: { lectureId: lec.id, revision: 2, mutations: res1.mutations },
    });
    proj.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 3,
      patch: {
        lectureId: lec.id,
        revision: 3,
        mutations: [{ type: 'insert', block: tailBlock, afterBlockId: null }],
      },
    });
    expect(proj.read().document.blocks.map((b) => b.contentMd)).toEqual([
      'Document Title',
      'Section 1',
      'First body',
      'Second body',
      'Tail append',
    ]);
    proj.dispose();

    // Case 2: insert_before(b0) WITH leading retracted tombstone still produces sortKey < tombstone.sortKey and prepends at index 0
    const tombstone = makeBlock({
      id: 'b_tomb',
      sortKey: '0000V',
      type: 'paragraph',
      contentMd: 'Old retracted',
      status: 'retracted',
    });
    const resTomb = applySanitizedOpsToBlocks('lec_track_b', [tombstone, b0], 3, [
      {
        kind: 'insert_before',
        beforeBlockId: 'b0',
        type: 'h1',
        contentMd: 'Prepended Heading',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 5000,
        status: 'stable',
      },
    ]);
    expect(resTomb.blocks[0]!.contentMd).toBe('Prepended Heading');
    expect(resTomb.blocks[0]!.sortKey < tombstone.sortKey).toBe(true);
    expect(resTomb.blocks[0]!.sortKey < b0.sortKey).toBe(true);
    expect(resTomb.mutations[0]).toMatchObject({ type: 'insert', afterBlockId: null });
  });

  it('refreshes globalOverview.headings across runMasterReview windows, fires onReviewError on rebuild failure, and strips heading markdown in auto-titles', async () => {
    // 1. runMasterReview refreshes globalOverview.headings across multi-window chapter passes (40 blocks -> 2 windows)
    const keys = FractionalIndex.generateEvenKeys(40);
    let blocks: NoteBlock[] = keys.map((sortKey, idx) =>
      makeBlock({
        id: `m_${idx}`,
        sortKey,
        type: 'bullet',
        contentMd: `Topic point ${idx}`,
        audioStartMs: idx * 2000,
        audioEndMs: (idx + 1) * 2000,
        status: 'draft',
      }),
    );
    let rev = 1;
    const seenOverviews: Array<{ headings: string[] }> = [];
    const synthesis = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async (_s, _sys, payloadJson: string) => {
          const payload = JSON.parse(payloadJson) as {
            global_session_overview: { headings: string[] };
          };
          seenOverviews.push(payload.global_session_overview);
          if (seenOverviews.length === 1) {
            return {
              rawContent: JSON.stringify({
                ops: [
                  {
                    op: 'insert_before',
                    before_id: 'm_0',
                    type: 'h2',
                    content_md: 'Window 0 Inserted Heading',
                    target_status: 'stable',
                  },
                ],
              }),
              latencyMs: 15,
            };
          }
          return { rawContent: '{"ops":[]}', latencyMs: 15 };
        }),
      },
    });

    await synthesis.runMasterReview({
      lectureId: 'lec_master_win',
      lectureTitle: 'Master Windows',
      glossaryHint: '',
      settings: SETTINGS,
      getCurrentBlocks: () => blocks,
      commitOps: (ops) => {
        blocks = applySanitizedOpsToBlocks('lec_master_win', blocks, ++rev, ops).blocks;
      },
    });

    expect(seenOverviews).toHaveLength(2);
    expect(seenOverviews[0]!.headings).toEqual([]);
    expect(seenOverviews[1]!.headings).toEqual(['Window 0 Inserted Heading']);

    // 2. rebuildFromSpeechChunks invokes onReviewError when Pass 3 throws without losing Pass 1 blocks
    const reviewErr = new Error('Pass 3 timeout');
    const onReviewError = vi.fn();
    let rebuiltBlocks: NoteBlock[] = [];
    let rebuiltRev = 1;
    const dummyWav = encodePcm16Wav(new Float32Array(1600), 16_000);
    const rebuildEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({
            verbatim_heard: 'Thuật toán Dijkstra yêu cầu trọng số không âm.',
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'bullet', content_md: 'Dijkstra requires w >= 0.' }],
          }),
          latencyMs: 10,
        }),
        consolidateDrafts: vi.fn().mockRejectedValue(reviewErr),
      },
    });

    await rebuildEngine.rebuildFromSpeechChunks({
      lectureId: 'lec_rebuild_warn',
      lectureTitle: 'Rebuild Warn',
      glossaryHint: '',
      settings: SETTINGS,
      speechChunks: [{ wavBytes: dummyWav, startMs: 0, endMs: 4000 }],
      getCurrentBlocks: () => rebuiltBlocks,
      commitOps: (ops) => {
        rebuiltBlocks = applySanitizedOpsToBlocks('lec_rebuild_warn', rebuiltBlocks, ++rebuiltRev, ops).blocks;
      },
      onReviewError,
    });
    expect(onReviewError).toHaveBeenCalledWith(reviewErr);
    expect(rebuiltBlocks).toHaveLength(1);

    // 3. BrowserLiveHostLink & BrowserLiveAdapter: clean stripHeadingMarkdown auto-title + rebuild review warning message
    const speechPcm = new Float32Array(16_000 * 4);
    for (let i = 0; i < speechPcm.length; i += 1) {
      speechPcm[i] = Math.sin((2 * Math.PI * 240 * i) / 16_000) * 0.08;
    }
    class FakeDecodeAudioContext {
      decodeAudioData = vi.fn().mockResolvedValue({
        sampleRate: 16_000,
        numberOfChannels: 1,
        getChannelData: () => speechPcm,
      });
      close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('window', {
      AudioContext: FakeDecodeAudioContext,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const speechBlob = makeSpeechWavBlob();
    const expectedWarnMsg = 'Notes rebuilt from audio, but final organization could not finish.';

    try {
      const hostStore = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
      const hostCourse = hostStore.saveCourse({ title: 'CS', colorHex: '#2563EB' });
      const hostLec = hostStore.createLecture(hostCourse.id, 'Session 1');
      hostStore.updateLecture(hostLec.id, { status: 'COMPLETED', endedAt: Date.now() });
      await savePcAudioBlob(hostLec.id, speechBlob);

      let shouldFailReview = true;
      const hostLink = new BrowserLiveHostLink({
        store: hostStore,
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn().mockResolvedValue({
            rawContent: JSON.stringify({
              verbatim_heard: 'Thuật toán sắp xếp nhanh có độ phức tạp O(n log n).',
              no_lecture_content: false,
              ops: [
                {
                  op: 'append_block',
                  type: 'h1',
                  content_md: '## ==[blue]Quicksort== **$O(n^2)$** [CLRS](https://example.edu)',
                },
              ],
            }),
            latencyMs: 10,
          }),
          consolidateDrafts: vi.fn(async () => {
            if (shouldFailReview) throw new Error('503 upstream');
            return { rawContent: '{"ops":[]}', latencyMs: 10 };
          }),
        },
      });
      const runtime = createHostRuntime(hostLink);
      runtime.start();
      const hostReply = await runtime.submit('notebook.runAssistant', {
        action: 'rebuild',
        lectureId: hostLec.id,
      });
      expect(hostReply).toMatchObject({ ok: true, data: { ok: true, message: expectedWarnMsg } });
      expect(hostStore.getLectures().find((l) => l.id === hostLec.id)?.title).toBe(
        'Quicksort O(n^2) CLRS',
      );

      // When review succeeds, message stays standard success copy
      shouldFailReview = false;
      const okReply = await runtime.submit('notebook.runAssistant', {
        action: 'rebuild',
        lectureId: hostLec.id,
      });
      expect(okReply).toMatchObject({
        ok: true,
        data: { ok: true, message: 'Notes rebuilt from audio.' },
      });
      await deletePcAudioBlob(hostLec.id);
      runtime.dispose();

      const adapterStore = new PcNotebookStore({ storage: makeMemStorage() });
      const adapterCourse = adapterStore.saveCourse({ title: 'CS', colorHex: '#2563EB' });
      const adapterLec = adapterStore.createLecture(adapterCourse.id, 'Session 2');
      adapterStore.updateLecture(adapterLec.id, { status: 'COMPLETED', endedAt: Date.now() });
      await savePcAudioBlob(adapterLec.id, speechBlob);

      const events: KotlinToWebMessage[] = [];
      const adapter = new BrowserLiveAdapter({
        store: adapterStore,
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn().mockResolvedValue({
            rawContent: JSON.stringify({
              verbatim_heard: 'Định lý cơ bản của đại số tuyến tính.',
              no_lecture_content: false,
              ops: [
                {
                  op: 'append_block',
                  type: 'h2',
                  content_md: '### ==Vector== \\(\\vec{x}\\) [Notes](https://example.edu/lin)',
                },
              ],
            }),
            latencyMs: 10,
          }),
          consolidateDrafts: vi.fn().mockRejectedValue(new Error('503 upstream')),
        },
      });
      adapter.subscribe((msg) => events.push(msg));
      const adapterOk = await adapter.rebuildLectureFromAudio(adapterLec.id);
      expect(adapterOk).toBe(true);
      const toast = events.find(
        (e): e is Extract<KotlinToWebMessage, { type: 'ExportResult' }> => e.type === 'ExportResult',
      );
      expect(toast?.payload.message).toBe(expectedWarnMsg);
      expect(adapterStore.getLectures().find((l) => l.id === adapterLec.id)?.title).toBe(
        'Vector x Notes',
      );
      await deletePcAudioBlob(adapterLec.id);
      adapter.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('DR-01: insert_before after same-sortKey replace tombstone stays strictly sorted and betweenSortKey respects 128-char Cloud limit', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'a', sortKey: 'V', type: 'paragraph', contentMd: 'Section A', status: 'stable', audioStartMs: 0, audioEndMs: 1000 }),
      makeBlock({ id: 'b_old', sortKey: 'W', type: 'paragraph', contentMd: 'Old B', status: 'retracted', audioStartMs: 1000, audioEndMs: 2000 }),
      makeBlock({ id: 'b_new', sortKey: 'W', type: 'paragraph', contentMd: 'New B', status: 'stable', audioStartMs: 1000, audioEndMs: 2000 }),
      makeBlock({ id: 'c', sortKey: 'X', type: 'paragraph', contentMd: 'Section C', status: 'stable', audioStartMs: 2000, audioEndMs: 3000 }),
    ];

    const res = applySanitizedOpsToBlocks('lec_1', blocks, 2, [
      {
        kind: 'insert_before',
        beforeBlockId: 'b_new',
        type: 'h2',
        contentMd: 'Section B',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 1000,
        audioEndMs: 2000,
        status: 'stable',
      },
    ]);

    const inserted = res.mutations[0]?.type === 'insert' ? res.mutations[0].block : null;
    expect(inserted).not.toBeNull();
    expect(inserted!.sortKey > 'V').toBe(true);
    expect(inserted!.sortKey < 'W').toBe(true);
    const activeOrder = res.blocks
      .filter((b) => b.status !== 'retracted')
      .sort((x, y) => (x.sortKey < y.sortKey ? -1 : x.sortKey > y.sortKey ? 1 : 0))
      .map((b) => b.contentMd);
    expect(activeOrder).toEqual(['Section A', 'Section B', 'New B', 'Section C']);

    // betweenSortKey(null, 128-char key) must stay <= 128 chars and never invert
    const key128Two = `${'0'.repeat(127)}2`;
    const beforeTwo = betweenSortKey(null, key128Two);
    expect(beforeTwo.length).toBeLessThanOrEqual(128);
    expect(beforeTwo < key128Two).toBe(true);

    const key128Min = `${'0'.repeat(127)}1`;
    const beforeMin = betweenSortKey(null, key128Min);
    expect(beforeMin.length).toBeLessThanOrEqual(128);
    expect(beforeMin <= key128Min).toBe(true);

    // NotebookStore & ProjectionCore sort-insert when afterBlockId is missing/null for mid-document sortKey
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'Algo', colorHex: '#2563EB' });
    const lec = store.createLecture(course.id, 'Sort Test');
    const blkA = makeBlock({ id: 'a', lectureId: lec.id, sortKey: 'V', contentMd: 'A', status: 'stable' });
    const blkC = makeBlock({ id: 'c', lectureId: lec.id, sortKey: 'X', contentMd: 'C', status: 'stable' });
    const midBlock = makeBlock({ id: 'mid', lectureId: lec.id, sortKey: 'W', type: 'h2', contentMd: 'Mid', status: 'stable' });
    store.setBlocks(lec.id, [blkA, blkC]);
    store.applyBlockDeltas(lec.id, [{ type: 'insert', afterBlockId: 'deleted_anchor', block: midBlock }]);
    expect(store.getBlocks(lec.id).map((b) => b.id)).toEqual(['a', 'mid', 'c']);

    const proj = new ProjectionCore();
    proj.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'notebook',
      revision: 1,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: lec.id,
        blocks: [blkA, blkC],
        revision: 1,
      },
    });
    proj.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 2,
      patch: {
        lectureId: lec.id,
        revision: 2,
        mutations: [{ type: 'insert', afterBlockId: 'deleted_anchor', block: midBlock }],
      },
    });
    expect(proj.read().document.blocks.map((b) => b.id)).toEqual(['a', 'mid', 'c']);
    proj.dispose();
  });

  it('DR-02: AI temp_id colliding with existing or stale user_locked block ID cannot bypass CAS or hijack batch targets', () => {
    const bDraft = makeBlock({ id: 'b_draft', sortKey: 'V', contentMd: 'Draft 1', status: 'draft', audioStartMs: 0, audioEndMs: 1000, revision: 1 });
    const bLockedStale = makeBlock({ id: 'b_locked', sortKey: 'W', contentMd: 'User locked edited', status: 'user_locked', audioStartMs: 1000, audioEndMs: 2000, revision: 99 });
    const bDraft2 = makeBlock({ id: 'b_draft2', sortKey: 'X', contentMd: 'Draft 2', status: 'draft', audioStartMs: 2000, audioEndMs: 3000, revision: 1 });

    const mutableRevs = new Map<string, number>([
      ['b_draft', 1],
      ['b_draft2', 1],
    ]);
    const anchorRevs = new Map<string, number>([
      ['b_draft', 1],
      ['b_locked', 1], // stale snapshot rev 1 vs live rev 99
      ['b_draft2', 1],
    ]);

    const maliciousOps = [
      { op: 'insert_after' as const, afterId: 'b_draft', tempId: 'b_locked', type: 'paragraph' as const, contentMd: 'Decoy' },
      { op: 'insert_before' as const, beforeId: 'b_locked', type: 'h2' as const, contentMd: 'CAS bypassed heading' },
      { op: 'insert_after' as const, afterId: 'b_draft', tempId: 'b_draft2', type: 'paragraph' as const, contentMd: 'Inserted decoy' },
      { op: 'update_block' as const, targetId: 'b_draft2', type: 'paragraph' as const, contentMd: 'Updated real draft 2' },
    ];

    const casSafe = filterCasSafeOps(maliciousOps, mutableRevs, anchorRevs, [bDraft, bLockedStale, bDraft2]);
    // Op 2 targeting stale b_locked MUST be rejected even though Op 1 tried temp_id: "b_locked"
    expect(casSafe.some((op) => op.contentMd === 'CAS bypassed heading')).toBe(false);

    const sanitized = sanitizeAiOps(casSafe, [bDraft, bLockedStale, bDraft2], null, 0, 3000, {
      strictAnchors: true,
      useAnchorTimestamps: true,
      coalesceNumbered: false,
    });
    const applied = applySanitizedOpsToBlocks('lec_1', [bDraft, bLockedStale, bDraft2], 100, sanitized);

    // Real b_draft2 MUST receive the update (not hijacked onto Op 3's inserted block!)
    const updatedReal = applied.blocks.find((b) => b.id === 'b_draft2');
    expect(updatedReal?.contentMd).toBe('Updated real draft 2');
    const insertedDecoy = applied.blocks.find((b) => b.contentMd === 'Inserted decoy');
    expect(insertedDecoy).toBeDefined();
  });

  it('DR-09: rebuildFromSpeechChunks reports per-chunk failures and skips final review when all chunks fail', async () => {
    const consolidateDrafts = vi.fn();
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockRejectedValue(new Error('network down')),
        consolidateDrafts,
      },
    });
    const chunkErrors: Array<{ failed: number; total: number }> = [];
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    await engine.rebuildFromSpeechChunks({
      lectureId: 'lec_fail',
      lectureTitle: 'Lecture',
      glossaryHint: '',
      settings: store.getInternalSettings(),
      speechChunks: [
        { wavBytes: new Uint8Array([1, 2]), startMs: 0, endMs: 5000 },
        { wavBytes: new Uint8Array([3, 4]), startMs: 5000, endMs: 10000 },
      ],
      getCurrentBlocks: () => [],
      commitOps: vi.fn(),
      sleep: async () => {},
      onChunkError: (_err, failed, total) => {
        chunkErrors.push({ failed, total });
      },
    });
    expect(chunkErrors).toEqual([
      { failed: 1, total: 2 },
      { failed: 2, total: 2 },
    ]);
    expect(consolidateDrafts).not.toHaveBeenCalled();
  });

  it('DR2-03/04/05 & SQ-01: betweenSortKey never exceeds beforeKey at 128-char limit, same-batch retract invalidates anchor/update, collided insert_before keeps delta aligned, and PC heading regex is O(n) & strips degenerate hashes', () => {
    // 1. DR2-03: adjacent 128-char keys & equal keys must never invert > beforeKey or exceed 128 chars
    const keyA = `${'0'.repeat(127)}1`;
    const keyB = `${'0'.repeat(127)}2`;
    const mid = betweenSortKey(keyA, keyB);
    expect(mid.length).toBeLessThanOrEqual(128);
    expect(mid < keyB).toBe(true);
    expect(mid >= keyA).toBe(true);

    const equalFallback = betweenSortKey('V', 'V');
    expect(equalFallback <= 'V').toBe(true);

    // 2. DR2-04a: same-batch retract_block marks target retracted in byId so later strict insert_before & update_block are dropped
    const existing = [
      makeBlock({ id: 'b1', sortKey: 'V', type: 'paragraph', contentMd: 'Draft 1', status: 'draft' }),
      makeBlock({ id: 'b2', sortKey: 'W', type: 'paragraph', contentMd: 'Draft 2', status: 'draft' }),
    ];
    const retractedThenUsed = sanitizeAiOps(
      [
        { op: 'retract_block', targetId: 'b1', reason: 'removed' },
        { op: 'insert_before', beforeId: 'b1', type: 'h2', contentMd: 'Orphan heading' },
        { op: 'update_block', targetId: 'b1', type: 'paragraph', contentMd: 'Zombie update' },
      ],
      existing,
      null,
      0,
      2000,
      { strictAnchors: true, useAnchorTimestamps: true, coalesceNumbered: false },
    );
    expect(retractedThenUsed).toHaveLength(1);
    expect(retractedThenUsed[0]?.kind).toBe('retract');

    // 3. DR2-04b: insert_before when two active blocks share a collided sortKey keeps BlockDelta.afterBlockId aligned with blocks[]
    const collidedActive = [
      makeBlock({ id: 'a1', sortKey: 'V', type: 'paragraph', contentMd: 'First', status: 'stable' }),
      makeBlock({ id: 'b_dup1', sortKey: 'W', type: 'paragraph', contentMd: 'Dup 1', status: 'stable' }),
      makeBlock({ id: 'b_dup2', sortKey: 'W', type: 'paragraph', contentMd: 'Dup 2', status: 'stable' }),
    ];
    const appliedCollided = applySanitizedOpsToBlocks('lec_col', collidedActive, 2, [
      {
        kind: 'insert_before',
        beforeBlockId: 'b_dup2',
        type: 'h2',
        contentMd: 'Inserted Heading',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 1000,
        status: 'stable',
      },
    ]);
    const insertedIdx = appliedCollided.blocks.findIndex((b) => b.contentMd === 'Inserted Heading');
    expect(insertedIdx).toBe(1);
    const delta = appliedCollided.mutations[0];
    expect(delta?.type === 'insert' && delta.afterBlockId).toBe('a1');

    // 4. DR2-05 & SQ-01: degenerate "##   " heading dropped, multiline heading flattened, and 25k-space non-heading runs in < 30ms
    const degenerateAndMl = sanitizeAiOps(
      [
        { op: 'append_block', type: 'h2', contentMd: '##   ' },
        { op: 'append_block', type: 'h2', contentMd: '## Line One\nLine Two' },
      ],
      [],
      null,
      0,
      2000,
    );
    expect(degenerateAndMl).toHaveLength(1);
    expect(degenerateAndMl[0]?.kind === 'append' && degenerateAndMl[0].contentMd).toBe(
      'Line One Line Two',
    );

    const t0 = performance.now();
    const res = sanitizeAiOps(
      [{ op: 'append_block', type: 'paragraph', contentMd: `# ${' '.repeat(25000)}x` }],
      [],
      null,
      0,
      1000,
    );
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(30);
    expect(res[0]?.kind === 'append' && res[0].type).toBe('h1');
  });

  it('DR4-M2 & DR4-L3: insert_after preserves monotonic sortKey under collided keys and filterCasSafeOps tracks same-batch retractions & empty tempIds', () => {
    // 1. MEDIUM-2: insert_after on collided active sortKeys splices after the equal-sortKey tie group so live UI matches Cloud ORDER BY sort_key ASC
    const collidedMid = [
      makeBlock({ id: 'a1', sortKey: 'V', type: 'paragraph', contentMd: 'First', status: 'stable' }),
      makeBlock({ id: 'b_dup1', sortKey: 'W', type: 'paragraph', contentMd: 'Dup 1', status: 'stable' }),
      makeBlock({ id: 'b_dup2', sortKey: 'W', type: 'paragraph', contentMd: 'Dup 2', status: 'stable' }),
      makeBlock({ id: 'c1', sortKey: 'X', type: 'paragraph', contentMd: 'Last', status: 'stable' }),
    ];
    const appliedMid = applySanitizedOpsToBlocks('lec_m2', collidedMid, 2, [
      {
        kind: 'insert_after',
        afterBlockId: 'b_dup1',
        type: 'paragraph',
        contentMd: 'Inserted After Collided',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 1000,
        status: 'stable',
      },
    ]);
    for (let i = 1; i < appliedMid.blocks.length; i += 1) {
      expect(appliedMid.blocks[i - 1]!.sortKey <= appliedMid.blocks[i]!.sortKey).toBe(true);
    }
    expect(appliedMid.blocks.map((b) => b.contentMd)).toEqual([
      'First',
      'Dup 1',
      'Dup 2',
      'Inserted After Collided',
      'Last',
    ]);
    const midDelta = appliedMid.mutations[0];
    expect(midDelta?.type === 'insert' && midDelta.afterBlockId).toBe('b_dup2');

    // Tail collided group (no strictly greater neighbor) appends at end after b_dup2
    const appliedTail = applySanitizedOpsToBlocks('lec_m2_tail', collidedMid.slice(0, 3), 2, [
      {
        kind: 'insert_after',
        afterBlockId: 'b_dup1',
        type: 'paragraph',
        contentMd: 'Inserted At Tail',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 1000,
        status: 'stable',
      },
    ]);
    expect(appliedTail.blocks.map((b) => b.contentMd)).toEqual([
      'First',
      'Dup 1',
      'Dup 2',
      'Inserted At Tail',
    ]);
    const tailDelta = appliedTail.mutations[0];
    expect(tailDelta?.type === 'insert' && tailDelta.afterBlockId).toBe('b_dup2');
    expect(appliedTail.blocks[3]!.sortKey > 'W').toBe(true);

    // 2. LOW-3: standalone filterCasSafeOps rejects same-batch post-retract anchors/targets and empty non-divider tempIds, while allowing divider tempIds
    const b1 = makeBlock({ id: 'b1', sortKey: 'V', type: 'paragraph', contentMd: 'Draft 1', status: 'draft', revision: 1 });
    const b2 = makeBlock({ id: 'b2', sortKey: 'W', type: 'paragraph', contentMd: 'Draft 2', status: 'draft', revision: 1 });
    const mutable = new Map<string, number>([
      ['b1', 1],
      ['b2', 1],
    ]);
    const anchors = new Map<string, number>([
      ['b1', 1],
      ['b2', 1],
    ]);
    const safeOps = filterCasSafeOps(
      [
        { op: 'retract_block', targetId: 'b1', reason: 'stale' },
        { op: 'insert_before', beforeId: 'b1', tempId: 't_post_retract', type: 'h2', contentMd: 'Zombie heading' },
        { op: 'insert_after', afterId: 't_post_retract', type: 'paragraph', contentMd: 'Chained off zombie' },
        { op: 'update_block', targetId: 'b1', type: 'paragraph', contentMd: 'Zombie update' },
        { op: 'insert_after', afterId: 'b2', tempId: 't_empty', type: 'paragraph', contentMd: '   ' },
        { op: 'insert_after', afterId: 't_empty', type: 'paragraph', contentMd: 'Chained off empty' },
        { op: 'insert_after', afterId: 'b2', tempId: 't_div', type: 'divider', contentMd: '' },
        { op: 'insert_after', afterId: 't_div', type: 'paragraph', contentMd: 'After divider' },
      ],
      mutable,
      anchors,
      [b1, b2],
    );
    expect(safeOps.map((o) => `${o.op}:${o.type ?? o.targetId}:${o.contentMd ?? ''}`)).toEqual([
      'retract_block:b1:',
      'insert_after:divider:',
      'insert_after:paragraph:After divider',
    ]);
  });
});
