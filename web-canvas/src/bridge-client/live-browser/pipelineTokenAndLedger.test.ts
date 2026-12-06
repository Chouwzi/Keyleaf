import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NOTE_PREFERENCES,
  type FinalReviewDepth,
  normalizeNoteCapturePreferences,
} from '../../shared/noteFormatting';
import type { AppSettings, NoteBlock } from '../types';
import {
  applySanitizedOpsToBlocks,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  buildMasterReviewSystemPrompt,
  extractSalientFacts,
  LiveNoteSynthesisEngine,
  resolveMasterReviewModel,
} from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioEngine';
import { readStoredNotePreferences } from './pcStorage';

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
          voicenote_studio_preferences_v1: JSON.stringify({ summaryStyle: 'study' }),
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
