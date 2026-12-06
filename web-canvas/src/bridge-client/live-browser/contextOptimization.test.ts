import { describe, expect, it, vi } from 'vitest';
import type { KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  isOpenConstructBlock,
  parseAiPatchJson,
  stitchOverlappingTranscript,
} from './pcAiPipeline';
import { encodePcm16Wav, VadChunkSegmenter } from './pcAudioEngine';
import {
  buildCompactLiveUserContext,
  buildCompactRefinerPayload,
  coalesceQueuedWavChunks,
  resolveAliasedOps,
} from './pcContextOptimizer';
import { runWindowedConsolidation } from './pcLectureRefiner';
import { applySanitizedOpsToBlocks } from './pcMediaAndExport';
import {
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildMasterReviewSystemPrompt,
  DEFAULT_NOTE_PREFERENCES,
  readStoredNotePreferences,
} from './pcPromptRecipes';
import { PcNotebookStore } from './pcStorage';

function makeBlock(overrides: Partial<NoteBlock> & { id: string; contentMd: string }): NoteBlock {
  return {
    lectureId: 'lec_astar',
    sortKey: 'a0001',
    type: 'bullet',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 5000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSineWav(durationMs: number, freqHz = 260): Uint8Array {
  const sr = 16_000;
  const count = Math.round((durationMs / 1000) * sr);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * freqHz * i) / sr) * 0.25;
  }
  return encodePcm16Wav(samples, sr);
}

const LARGE_SVG = `<svg viewBox='0 0 640 340' xmlns='http://www.w3.org/2000/svg'><title>A* Search Graph</title><defs><marker id='arrow' viewBox='0 0 10 10' refX='8' refY='5' markerWidth='6' markerHeight='6' orient='auto'><path d='M 0 0 L 10 5 L 0 10 z' fill='#2563eb'/></marker></defs><circle cx='80' cy='170' r='26' fill='#eff6ff' stroke='#2563eb'/><text x='80' y='175' text-anchor='middle'>S (h=7)</text><circle cx='260' cy='90' r='26' fill='#eff6ff' stroke='#2563eb'/><text x='260' y='95' text-anchor='middle'>A (h=6)</text><circle cx='260' cy='250' r='26' fill='#eff6ff' stroke='#2563eb'/><text x='260' y='255' text-anchor='middle'>B (h=2)</text><circle cx='520' cy='170' r='26' fill='#ecfdf5' stroke='#059669'/><text x='520' y='175' text-anchor='middle'>G (h=0)</text><line x1='106' y1='155' x2='234' y2='102' stroke='#2563eb' marker-end='url(#arrow)'/><line x1='106' y1='185' x2='234' y2='238' stroke='#2563eb' marker-end='url(#arrow)'/></svg>`;

const LARGE_CHART = JSON.stringify({
  chartType: 'bar',
  title: 'Nodes Expanded by Search Strategy',
  xLabel: 'Algorithm',
  yLabel: 'Expanded Nodes',
  labels: ['BFS', 'Uniform Cost', 'Greedy Best-First', 'A* (Euclidean)', 'A* (Manhattan)'],
  series: [
    { name: 'Grid 20x20', values: [380, 310, 95, 62, 48] },
    { name: 'Grid 50x50', values: [2140, 1790, 410, 265, 190] },
    { name: 'Grid 100x100', values: [8420, 6910, 1320, 790, 540] },
  ],
});

describe('Task 4: Prefix-Cache Context Compaction, Aliasing, WAV Coalescing & Balanced Capture Pace', () => {
  it('cuts combined Pass 1 prompt + 20-block A* lecture context by >=55% (<=3400 chars) in prefix-cache order with b1..b8 aliases and visual stubbing', () => {
    const twentyBlocks: NoteBlock[] = [
      makeBlock({ id: 'blk_1796000100001_aa01', sortKey: 'a0001', type: 'h1', contentMd: 'Thuật toán tìm kiếm A* (A-Star Search)', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100002_aa02', sortKey: 'a0002', type: 'callout', calloutKind: 'definition', contentMd: 'Hàm đánh giá $f(n) = g(n) + h(n)$ với $g(n)$ là chi phí thực từ đỉnh bắt đầu đến $n$ và $h(n)$ là heuristic ước lượng đến đích.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100003_aa03', sortKey: 'a0003', type: 'bullet', contentMd: 'Điều kiện khả chấp (admissible): $0 \\le h(n) \\le h^*(n)$ đảm bảo tìm đường đi ngắn nhất trên tree search.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100004_aa04', sortKey: 'a0004', type: 'bullet', contentMd: 'Điều kiện nhất quán (consistent / monotonic): $h(n) \\le c(n, a, n\') + h(n\')$ đảm bảo tối ưu trên graph search.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100005_aa05', sortKey: 'a0005', type: 'h2', contentMd: 'Ví dụ minh họa đồ thị có trọng số', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100006_aa06', sortKey: 'a0006', type: 'bullet', contentMd: 'Đỉnh khởi đầu $S$ có $h(S) = 7$, nối tới $A$ (chi phí 1), $B$ (chi phí 4).', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100007_aa07', sortKey: 'a0007', type: 'bullet', contentMd: 'Bước 1: Đưa $S$ vào hàng đợi ưu tiên Open Set với $f(S) = 0 + 7 = 7$.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100008_aa08', sortKey: 'a0008', type: 'bullet', contentMd: 'Bước 2: Mở rộng $S$, sinh ra $A$ với $f(A) = 1 + 6 = 7$ và $B$ với $f(B) = 4 + 2 = 6$.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100009_aa09', sortKey: 'a0009', type: 'bullet', contentMd: 'Bước 3: Chọn $B$ vì $f(B) = 6$ nhỏ nhất trong Open Set, đánh dấu $B$ vào Closed Set.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100010_aa10', sortKey: 'a0010', type: 'bullet', contentMd: 'Từ $B$ đi tới $C$ chi phí 2 ($g = 6, h = 1, f = 7$) và tới $G$ chi phí 5 ($g = 9, h = 0, f = 9$).', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100011_aa11', sortKey: 'a0011', type: 'h2', contentMd: 'Phân tích độ phức tạp & So sánh', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100012_aa12', sortKey: 'a0012', type: 'bullet', contentMd: 'Trong trường hợp xấu nhất khi heuristic yếu, số đỉnh mở rộng tăng theo hàm mũ $O(b^d)$.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100013_aa13', sortKey: 'a0013', type: 'bullet', contentMd: 'Khi $h(n) = 0$, thuật toán A* suy biến thành Dijkstra (Uniform Cost Search).', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100014_aa14', sortKey: 'a0014', type: 'bullet', contentMd: 'Khi bỏ qua $g(n)$ chỉ dùng $h(n)$, ta thu được Greedy Best-First Search không đảm bảo tối ưu.', status: 'stable' }),
      makeBlock({ id: 'blk_1796000100015_aa15', sortKey: 'a0015', type: 'code', codeLang: 'svg', contentMd: LARGE_SVG, status: 'stable' }),
      makeBlock({ id: 'blk_1796000100016_aa16', sortKey: 'a0016', type: 'code', codeLang: 'chart', contentMd: LARGE_CHART, status: 'stable' }),
      makeBlock({ id: 'blk_1796000100017_aa17', sortKey: 'a0017', type: 'h3', contentMd: 'Cài đặt hàng đợi ưu tiên (Priority Queue)', status: 'draft' }),
      makeBlock({ id: 'blk_1796000100018_aa18', sortKey: 'a0018', type: 'bullet', contentMd: 'Dùng Binary Heap để lấy đỉnh có $f(n)$ nhỏ nhất trong $O(\\log V)$ và cập nhật chi phí tốt hơn.', status: 'draft' }),
      makeBlock({ id: 'blk_1796000100019_aa19', sortKey: 'a0019', type: 'bullet', contentMd: 'Lưu bảng băm `came_from` để truy vết đường đi tối ưu từ đích $G$ ngược về đỉnh nguồn $S$.', status: 'draft' }),
      makeBlock({ id: 'blk_1796000100020_aa20', sortKey: 'a0020', type: 'bullet', contentMd: 'Lưu `g_score` để bỏ qua các bản sao cũ trong min-heap nếu đã tìm được đường đi ngắn hơn tới đỉnh đó.', status: 'draft' }),
    ];

    const fiveTranscripts = [
      'Trong trường hợp xấu nhất khi heuristic yếu số đỉnh mở rộng tăng theo hàm mũ b mũ d.',
      'Khi h bằng không thuật toán A sao suy biến thành Dijkstra.',
      'Ta dùng Binary Heap để lấy đỉnh có f nhỏ nhất trong O log V.',
      'Lưu bảng băm came_from để truy vết đường đi tối ưu từ đích G ngược về nguồn S.',
      'Lưu g_score để bỏ qua các bản sao cũ trong min-heap nếu đã tìm được đường đi ngắn hơn tới đỉnh đó.',
    ];

    const livePrompt = buildLiveSystemPrompt('');
    const ctx = buildCompactLiveUserContext(
      twentyBlocks,
      fiveTranscripts,
      366_656,
      369_664,
      isOpenConstructBlock,
      stitchOverlappingTranscript,
    );

    const combinedLen = livePrompt.length + ctx.userContext.length;
    expect(combinedLen).toBeLessThanOrEqual(3400);
    // >= 55% reduction vs ~7,900-char legacy baseline
    expect(1 - combinedLen / 7900).toBeGreaterThanOrEqual(0.55);

    // Prefix-cache ordering: OUTLINE before CLIP_WINDOW_MS
    const outlineIdx = ctx.userContext.indexOf('OUTLINE:');
    const clipIdx = ctx.userContext.indexOf('CLIP_WINDOW_MS:');
    expect(outlineIdx).toBeGreaterThanOrEqual(0);
    expect(clipIdx).toBeGreaterThan(outlineIdx);

    // Bounded active window: <= 8 blocks with b1..b8 aliases, zero raw blk_1796 IDs
    expect(ctx.aliasToBlockId.size).toBeLessThanOrEqual(8);
    expect(ctx.aliasToBlockId.size).toBeGreaterThanOrEqual(4);
    expect(ctx.userContext).not.toContain('blk_1796');
    expect(ctx.userContext).toContain('[b1 ');
    expect(ctx.aliasToBlockId.get('b1')).toBe('blk_1796000100015_aa15');

    // Large SVG and chart blocks (>280 chars) are stubbed cleanly
    expect(ctx.userContext).toContain('A* Search Graph');
    expect(ctx.userContext).toContain('Nodes Expanded by Search Strategy');
    expect(ctx.userContext).not.toContain('<marker');
    expect(ctx.userContext).not.toContain('"Grid 100x100"');

    // Duplicate RECENT_TRANSCRIPTS omitted when covered, LAST_BOUNDARY_TAIL preserved
    expect(ctx.userContext).toContain('LAST_BOUNDARY_TAIL:');
    expect(ctx.userContext).not.toContain('RECENT_TRANSCRIPTS:');

    // Uncovered trailing transcript IS included (max 1 item, <= 220 chars)
    const uncoveredCtx = buildCompactLiveUserContext(
      twentyBlocks,
      [
        ...fiveTranscripts,
        `Bây giờ chuyển sang Bellman-Ford cho đồ thị trọng số âm và phát hiện chu trình âm ${'rất quan trọng '.repeat(25)}`,
      ],
      370_000,
      375_000,
      isOpenConstructBlock,
      stitchOverlappingTranscript,
    );
    expect(uncoveredCtx.userContext).toContain('RECENT_TRANSCRIPTS:');
    const transcriptLines = uncoveredCtx.userContext
      .split('RECENT_TRANSCRIPTS:\n')[1]!
      .split('\nACOUSTIC_OVERLAP_MS:')[0]!
      .split('\n');
    expect(transcriptLines).toHaveLength(1);
    expect(transcriptLines[0]!.length).toBeLessThanOrEqual(225);

    // Open construct returns real block ID in result but emits short alias in userContext
    const openBlock = makeBlock({
      id: 'blk_1796000100021_open',
      type: 'code',
      codeLang: 'python',
      contentMd: 'def a_star(start, goal):\n  if not start: {\n',
      status: 'draft',
    });
    const openCtx = buildCompactLiveUserContext(
      [...twentyBlocks, openBlock],
      [],
      375_000,
      380_000,
      isOpenConstructBlock,
      stitchOverlappingTranscript,
    );
    expect(openCtx.openConstruct).toBe(true);
    expect(openCtx.openConstructTargetId).toBe('blk_1796000100021_open');
    expect(openCtx.userContext).not.toContain('blk_1796000100021_open');
    expect(openCtx.userContext).toMatch(/open_construct_target_id: b[1-8]\b/);
  });

  it('resolves short aliases in targetId and afterId while keeping raw blk_ IDs and safely leaving unknown aliases unresolved', () => {
    const aliasMap = new Map<string, string>([
      ['b1', 'blk_real_001'],
      ['b2', 'blk_real_002'],
    ]);

    const resolved = resolveAliasedOps(
      [
        { op: 'update_block', targetId: 'b2', contentMd: 'Updated text' },
        { op: 'insert_after', afterId: 'b1', type: 'bullet', contentMd: 'Inserted text' },
        { op: 'update_block', targetId: 'blk_direct_999', contentMd: 'Direct raw ID' },
        { op: 'retract_block', targetId: 'b99', reason: 'Unknown alias' },
      ],
      aliasMap,
    );

    expect(resolved[0]!.targetId).toBe('blk_real_002');
    expect(resolved[1]!.afterId).toBe('blk_real_001');
    expect(resolved[2]!.targetId).toBe('blk_direct_999');
    expect(resolved[3]!.targetId).toBe('b99');
  });

  it('coalesces adjacent 16kHz PCM16 WAV chunks stripping 640ms overlap, respects 20s/lectureId/retries caps, and skips synthetic test byte arrays', () => {
    const c1 = { lectureId: 'lec_1', wavBytes: makeSineWav(5000, 220), startMs: 0, endMs: 5000, retries: 0 };
    const c2 = { lectureId: 'lec_1', wavBytes: makeSineWav(5140, 330), startMs: 4360, endMs: 9500, retries: 0 };
    const c3 = { lectureId: 'lec_1', wavBytes: makeSineWav(5140, 440), startMs: 8860, endMs: 14_000, retries: 0 };
    const c4OverCap = { lectureId: 'lec_1', wavBytes: makeSineWav(7640, 550), startMs: 13_360, endMs: 21_000, retries: 0 };

    const { merged, consumedCount } = coalesceQueuedWavChunks([c1, c2, c3, c4OverCap], 20_000);
    expect(consumedCount).toBe(3);
    expect(merged.startMs).toBe(0);
    expect(merged.endMs).toBe(14_000);

    // Valid RIFF/WAVE header & exact non-duplicated PCM sample count: 14.0s * 16000 = 224000
    const riff = String.fromCharCode(...merged.wavBytes.subarray(0, 4));
    const wave = String.fromCharCode(...merged.wavBytes.subarray(8, 12));
    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');
    const pcmSampleCount = (merged.wavBytes.byteLength - 44) / 2;
    expect(pcmSampleCount).toBe(14 * 16_000);

    // Stops at different lectureId
    const diffLec = { ...c2, lectureId: 'lec_2' };
    expect(coalesceQueuedWavChunks([c1, diffLec]).consumedCount).toBe(1);

    // Stops at retries > 0
    expect(coalesceQueuedWavChunks([{ ...c1, retries: 1 }, c2]).consumedCount).toBe(1);
    expect(coalesceQueuedWavChunks([c1, { ...c2, retries: 1 }]).consumedCount).toBe(1);

    // Leaves synthetic test chunks (<= 44 bytes) unmerged
    const synth1 = { lectureId: 'lec_1', wavBytes: new Uint8Array([1, 2, 3]), startMs: 0, endMs: 5000, retries: 0 };
    const synth2 = { lectureId: 'lec_1', wavBytes: new Uint8Array([4, 5, 6]), startMs: 4360, endMs: 9500, retries: 0 };
    const synthRes = coalesceQueuedWavChunks([synth1, synth2]);
    expect(synthRes.consumedCount).toBe(1);
    expect(synthRes.merged).toBe(synth1);
  });

  it('compacts Pass 2/3 refiner payloads by stripping nulls/timestamps and stubbing large stable visuals while preserving draft visuals and real IDs', () => {
    const stableSvg = makeBlock({ id: 'blk_svg_stable', type: 'code', codeLang: 'svg', contentMd: LARGE_SVG, status: 'stable' });
    const draftChart = makeBlock({ id: 'blk_chart_draft', type: 'code', codeLang: 'chart', contentMd: LARGE_CHART + ' '.repeat(120), status: 'draft' });
    const plainDraft = makeBlock({ id: 'blk_plain_1', type: 'bullet', contentMd: 'Định lý cơ bản', status: 'draft', audioStartMs: 1000, audioEndMs: 5000 });

    const { payloadJson, stubbedIds } = buildCompactRefinerPayload({
      slice: [stableSvg, draftChart, plainDraft],
      sectionContext: [{ id: 'blk_h1', type: 'h1', status: 'stable', content_md: 'A* Search' }],
      stubStableVisuals: true,
    });

    const parsed = JSON.parse(payloadJson) as {
      draft_blocks: Array<Record<string, unknown>>;
    };
    expect(stubbedIds.has('blk_svg_stable')).toBe(true);
    expect(stubbedIds.has('blk_chart_draft')).toBe(false);
    expect(stubbedIds.has('blk_plain_1')).toBe(false);

    const plainEntry = parsed.draft_blocks.find((b) => b.id === 'blk_plain_1')!;
    expect(plainEntry).toBeDefined();
    expect('code_lang' in plainEntry).toBe(false);
    expect('callout_kind' in plainEntry).toBe(false);
    expect('audio_start_ms' in plainEntry).toBe(false);
    expect('audio_end_ms' in plainEntry).toBe(false);

    const svgEntry = parsed.draft_blocks.find((b) => b.id === 'blk_svg_stable')!;
    expect(String(svgEntry.content_md)).not.toContain('<marker');
    expect(String(svgEntry.content_md)).toContain('A* Search Graph');

    const chartEntry = parsed.draft_blocks.find((b) => b.id === 'blk_chart_draft')!;
    expect(String(chartEntry.content_md)).toContain('"chartType":"bar"');

    // Pass 3 (stubStableVisuals: false) keeps full stable visual bodies
    const pass3 = buildCompactRefinerPayload({
      slice: [stableSvg],
      sectionContext: [],
      extraPayload: { global_session_overview: { lecture_title: 'A*' } },
      stubStableVisuals: false,
    });
    expect(pass3.stubbedIds.size).toBe(0);
    expect(pass3.payloadJson).toContain('<marker');
  });

  it('uses balanced VAD cadence thresholds (no 3.6s cut, cuts at >=7.5s+560ms, 1.4s short-utterance pause, 15s hard cut with 600..640ms overlap)', () => {
    const speech = new Float32Array(512).fill(0.05); // 32ms
    const silence = new Float32Array(512).fill(0.0004); // 32ms

    // 1. Steady 3.6s + 420ms pause must NOT cut in balanced mode; cuts at >=7.5s + 560ms pause
    const chunks1: Array<{ startMs: number; endMs: number }> = [];
    const vad1 = new VadChunkSegmenter({ sampleRate: 16_000, cadence: 'balanced', onChunk: (c) => chunks1.push(c) });
    // Trigger initial fast-first chunk (>=3.2s + 450ms pause) to enter steady mode
    for (let i = 0; i < 6; i += 1) vad1.pushFrame(silence);
    for (let i = 0; i < 105; i += 1) vad1.pushFrame(speech); // 3.36s
    for (let i = 0; i < 15; i += 1) vad1.pushFrame(silence); // 480ms >= 450ms
    expect(chunks1).toHaveLength(1);

    // Next utterance: 3.6s speech + 420ms pause -> must NOT cut in balanced mode!
    for (let i = 0; i < 113; i += 1) vad1.pushFrame(speech); // 3.616s
    for (let i = 0; i < 13; i += 1) vad1.pushFrame(silence); // 416ms
    expect(chunks1).toHaveLength(1);

    // Continue speech past 7.5s total and pause 576ms (18 frames >= 560ms) -> cuts cleanly!
    for (let i = 0; i < 130; i += 1) vad1.pushFrame(speech);
    for (let i = 0; i < 18; i += 1) vad1.pushFrame(silence);
    expect(chunks1).toHaveLength(2);

    // 2. Short utterance (1.2s with >=450ms voiced) waits for 1.4s silence (not 780ms)
    const chunks2: Array<{ startMs: number; endMs: number }> = [];
    const vad2 = new VadChunkSegmenter({ sampleRate: 16_000, cadence: 'balanced', onChunk: (c) => chunks2.push(c) });
    for (let i = 0; i < 6; i += 1) vad2.pushFrame(silence);
    for (let i = 0; i < 16; i += 1) vad2.pushFrame(speech); // 512ms voiced
    for (let i = 0; i < 25; i += 1) vad2.pushFrame(silence); // 800ms pause (> 780ms, < 1400ms) -> must NOT cut!
    expect(chunks2).toHaveLength(0);
    for (let i = 0; i < 20; i += 1) vad2.pushFrame(silence); // +640ms = 1440ms >= 1400ms -> cuts!
    expect(chunks2).toHaveLength(1);

    // 3. Hard-cut at 15_000ms with 600..640ms overlap
    const chunks3: Array<{ startMs: number; endMs: number }> = [];
    const vad3 = new VadChunkSegmenter({ sampleRate: 16_000, cadence: 'balanced', onChunk: (c) => chunks3.push(c) });
    for (let i = 0; i < 460; i += 1) vad3.pushFrame(speech); // 14.72s < 15s
    expect(chunks3).toHaveLength(0);
    for (let i = 0; i < 20; i += 1) vad3.pushFrame(speech); // crosses 15s
    expect(chunks3).toHaveLength(1);
    expect(chunks3[0]!.endMs - chunks3[0]!.startMs).toBeGreaterThanOrEqual(15_000);
    for (let i = 0; i < 460; i += 1) vad3.pushFrame(speech); // triggers 2nd chunk
    vad3.flushRemaining();
    expect(chunks3.length).toBeGreaterThanOrEqual(2);
    const overlapMs = chunks3[0]!.endMs - chunks3[1]!.startMs;
    expect(overlapMs).toBeGreaterThanOrEqual(600);
    expect(overlapMs).toBeLessThanOrEqual(640);
  });

  it('enforces lean Pass 1 prompt contract, rich visual Pass 2/3 prompts, and capturePace preference storage', () => {
    const livePrompt = buildLiveSystemPrompt('');
    expect(livePrompt.length).toBeLessThanOrEqual(2300);
    expect(livePrompt).toContain('conversational');
    expect(livePrompt).not.toContain('non-lecture chatter');
    expect(livePrompt.toLowerCase()).toContain('action item');
    expect(livePrompt.toLowerCase()).toContain('decision');
    expect(livePrompt).toContain('640');
    expect(livePrompt).toMatch(/machine learning/i);
    expect(livePrompt).toMatch(/update_block.*RECENT_BLOCKS|RECENT_BLOCKS.*update_block/s);
    expect(livePrompt).toMatch(/never.*transliterate|never.*phonetic/i);
    expect(livePrompt).toContain('==highlight==');
    expect(livePrompt).not.toMatch(/\bsvg\b|\bchart\b/i);

    const consolPrompt = buildConsolidationSystemPrompt('');
    expect(consolPrompt).toContain('transcript_window');
    expect(consolPrompt.toLowerCase()).toContain('action item');
    expect(consolPrompt).toMatch(/GFM|Markdown table|pipe table/i);
    expect(consolPrompt).toContain('svg');
    expect(consolPrompt).toContain('viewBox');
    expect(consolPrompt).toContain('chart');
    expect(consolPrompt).toContain('==highlight==');

    const masterPrompt = buildMasterReviewSystemPrompt('');
    expect(masterPrompt).toContain('FULL-SESSION MASTER REVIEW DIRECTIVE');
    expect(masterPrompt).toContain('global_session_overview');
    expect(masterPrompt).toContain('svg');
    expect(masterPrompt).toContain('chart');

    expect(DEFAULT_NOTE_PREFERENCES.capturePace).toBe('balanced');
    expect(readStoredNotePreferences(null).capturePace).toBe('balanced');
    const fastStorage = {
      getItem: () => JSON.stringify({ summaryStyle: 'auto', capturePace: 'fast' }),
    } as unknown as Storage;
    expect(readStoredNotePreferences(fastStorage).capturePace).toBe('fast');
    const badStorage = {
      getItem: () => JSON.stringify({ summaryStyle: 'auto', capturePace: 'invalid_pace' }),
    } as unknown as Storage;
    expect(readStoredNotePreferences(badStorage).capturePace).toBe('balanced');
  });
});

function makeMemStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

describe('Task 5: Pipeline Integration — Visual Aliases, WAV Coalescing, Alias Round-Trip, Filler Suppression & Visual Stub CAS', () => {
  it('normalizes table/svg/diagram/chart AI type aliases in parseAiPatchJson and guards isOpenConstructBlock for complete SVG & Chart JSON', () => {
    const parsed = parseAiPatchJson(
      JSON.stringify({
        verbatim_heard: 'Bảng so sánh và biểu đồ.',
        no_lecture_content: false,
        ops: [
          {
            op: 'append_block',
            type: 'table',
            content_md: '| Thuật toán | Tối ưu |\n| --- | --- |\n| A* | Có |',
          },
          {
            op: 'append_block',
            type: 'markdown_table',
            content_md: '| A | B |\n| --- | --- |\n| 1 | 2 |',
          },
          {
            op: 'append_block',
            type: 'diagram',
            content_md: "<svg viewBox='0 0 200 100'><rect x='10' y='10' width='80' height='40'/></svg>",
          },
          {
            op: 'append_block',
            type: 'svg',
            content_md: '{"chartType":"bar","labels":["A"],"series":[{"name":"S","values":[1]}]}',
          },
          {
            op: 'append_block',
            type: 'chart',
            content_md: '{"chartType":"line","labels":["T1","T2"],"series":[{"name":"Loss","values":[0.8,0.3]}]}',
          },
          {
            op: 'append_block',
            type: 'chart',
            content_md: "<svg viewBox='0 0 100 100'><circle cx='50' cy='50' r='20'/></svg>",
          },
        ],
      }),
    );

    expect(parsed.ops).toHaveLength(6);
    expect(parsed.ops[0]!.type).toBe('paragraph');
    expect(parsed.ops[0]!.codeLang).toBeNull();
    expect(parsed.ops[1]!.type).toBe('paragraph');
    expect(parsed.ops[2]!.type).toBe('code');
    expect(parsed.ops[2]!.codeLang).toBe('svg');
    expect(parsed.ops[3]!.type).toBe('code');
    expect(parsed.ops[3]!.codeLang).toBe('chart');
    expect(parsed.ops[4]!.type).toBe('code');
    expect(parsed.ops[4]!.codeLang).toBe('chart');
    expect(parsed.ops[5]!.type).toBe('code');
    expect(parsed.ops[5]!.codeLang).toBe('svg');

    // Complete SVG and valid chart JSON must NOT be treated as open constructs
    expect(
      isOpenConstructBlock(
        makeBlock({
          id: 'b_svg_done',
          type: 'code',
          codeLang: 'svg',
          contentMd: "<svg viewBox='0 0 200 100'><text x='10' y='20'>f(n) = {g(n)</text></svg>",
          status: 'draft',
        }),
      ),
    ).toBe(false);
    expect(
      isOpenConstructBlock(
        makeBlock({
          id: 'b_svg_open',
          type: 'code',
          codeLang: 'svg',
          contentMd: "<svg viewBox='0 0 200 100'><circle cx='20'",
          status: 'draft',
        }),
      ),
    ).toBe(true);
    expect(
      isOpenConstructBlock(
        makeBlock({
          id: 'b_chart_done',
          type: 'code',
          codeLang: 'chart',
          contentMd: LARGE_CHART,
          status: 'draft',
        }),
      ),
    ).toBe(false);
    expect(
      isOpenConstructBlock(
        makeBlock({
          id: 'b_chart_open',
          type: 'code',
          codeLang: 'chart',
          contentMd: '{"chartType":"bar","labels":["A"',
          status: 'draft',
        }),
      ),
    ).toBe(true);
  });

  it('coalesces backlogged 16kHz WAV chunks in BrowserLiveAdapter so 3 queued chunks trigger only 2 completeAudioChunk calls', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const receivedCalls: Array<{ ctx: string; wavBytes: Uint8Array }> = [];
    const completeAudioChunk = vi.fn(async (_s, _sys, ctx: string, wavBytes: Uint8Array) => {
      receivedCalls.push({ ctx, wavBytes });
      if (receivedCalls.length === 1) {
        await firstGate;
      }
      return {
        rawContent: JSON.stringify({
          verbatim_heard: `Đoạn ${receivedCalls.length}`,
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'bullet', content_md: `Ý số ${receivedCalls.length}` }],
        }),
        latencyMs: 25,
      };
    });

    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const adapter = new BrowserLiveAdapter({
      store,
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
        completeAudioChunk,
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 }),
      },
    });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'AI', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Session 1' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    // Enqueue 3 real 16kHz WAV chunks back-to-back while chunk 1 awaits firstGate
    emitChunk!(makeSineWav(5000, 220), 0, 5000);
    await vi.waitFor(() => expect(receivedCalls).toHaveLength(1));
    emitChunk!(makeSineWav(5140, 330), 4360, 9500);
    emitChunk!(makeSineWav(5140, 440), 8860, 14_000);

    releaseFirst();
    await vi.waitFor(() => expect(store.getBlocks(store.getActiveLectureId())).toHaveLength(2));

    // Chunks 2 & 3 merged into ONE call -> 2 total API calls instead of 3!
    expect(completeAudioChunk).toHaveBeenCalledTimes(2);
    expect(receivedCalls[1]!.ctx).toContain('CLIP_WINDOW_MS: 4360..14000');
    // Merged duration 9640ms = 154,240 PCM samples (stripped 640ms overlap!)
    expect((receivedCalls[1]!.wavBytes.byteLength - 44) / 2).toBe(Math.round(9.64 * 16_000));
    adapter.dispose();
  });

  it('round-trips short block aliases (b1 -> blk_...) across live chunks in BrowserLiveAdapter', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    const seenContexts: string[] = [];
    let call = 0;

    const completeAudioChunk = vi.fn(async (_s, _sys, ctx: string) => {
      seenContexts.push(ctx);
      call += 1;
      if (call === 1) {
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Trung Đức trả lời mê-ca-nô.',
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'bullet', content_md: 'Đáp án nghe tạm: mê-ca-nô' }],
          }),
          latencyMs: 15,
        };
      }
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Đáp án chính xác là Methadone.',
          no_lecture_content: false,
          ops: [
            { op: 'update_block', target_id: 'b1', type: 'bullet', content_md: 'Đáp án chính xác: **Methadone**.' },
            { op: 'retract_block', target_id: 'b99', reason: 'Nonexistent alias drops cleanly' },
          ],
        }),
        latencyMs: 15,
      };
    });

    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const adapter = new BrowserLiveAdapter({
      store,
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
        completeAudioChunk,
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 }),
      },
    });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Olympia', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Session 1' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lecId = store.getActiveLectureId()!;

    emitChunk!(new Uint8Array([1, 2]), 0, 4000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(1));
    const realId = store.getBlocks(lecId)[0]!.id;

    emitChunk!(new Uint8Array([3, 4]), 3400, 8000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)[0]!.contentMd).toContain('Methadone'));

    expect(seenContexts[1]).toContain('[b1 bullet]');
    expect(seenContexts[1]).not.toContain(realId);
    expect(store.getBlocks(lecId)).toHaveLength(1);
    expect(store.getBlocks(lecId)[0]!.id).toBe(realId);
    adapter.dispose();
  });

  it('strictly honors no_lecture_content:true (0 blocks, 0 FactCoverageLedger entries) while rescuing no_lecture_content:false with empty ops', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let capturedConsolidatePayload = '';

    const completeAudioChunk = vi
      .fn()
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'Thì đấy là cái giải về thuật toán A*.',
          no_lecture_content: true,
          ops: [],
        }),
        latencyMs: 15,
      })
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'Thuật toán A* mở rộng đỉnh có tổng chi phí nhỏ nhất.',
          no_lecture_content: false,
          ops: [],
        }),
        latencyMs: 15,
      });

    const consolidateDrafts = vi.fn(async (_s, _sys, payloadJson: string) => {
      capturedConsolidatePayload = payloadJson;
      return { rawContent: '{"ops":[]}', latencyMs: 10 };
    });

    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const adapter = new BrowserLiveAdapter({
      store,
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
        completeAudioChunk,
        consolidateDrafts,
      },
    });

    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => events.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'AI', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'A*' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lecId = store.getActiveLectureId()!;

    // 1. 9-word filler with no_lecture_content: true -> 0 ApplyPatchOps, 0 blocks, 0 ledger pollution
    emitChunk!(new Uint8Array([1, 2]), 0, 3000);
    await vi.waitFor(() => expect(events.some((e) => e.type === 'LiveTranscript')).toBe(true));
    expect(events.filter((e) => e.type === 'ApplyPatchOps')).toHaveLength(0);
    expect(store.getBlocks(lecId)).toHaveLength(0);

    // 2. Substantive sentence with no_lecture_content: false & ops: [] -> rescued as draft paragraph + ledger recorded
    emitChunk!(new Uint8Array([3, 4]), 3000, 8000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(1));
    expect(store.getBlocks(lecId)[0]!.contentMd).toContain('tổng chi phí nhỏ nhất');

    // StopLecture -> Pass 3 payload transcript_window must NOT contain the filtered no_lecture_content filler!
    adapter.send({ type: 'StopLecture', payload: { lectureId: lecId } });
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));
    expect(capturedConsolidatePayload).toContain('tổng chi phí nhỏ nhất');
    expect(capturedConsolidatePayload).not.toContain('Thì đấy là cái giải');
    adapter.dispose();
  });

  it('enforces minDrafts=3 on idle silence and 25s cooldown on end-of-drain opportunistic Pass 2', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let emitIdle: ((ms: number) => void) | null = null;
    let callIdx = 0;

    const completeAudioChunk = vi.fn(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Hai ý nháp ban đầu.',
            no_lecture_content: false,
            ops: [
              { op: 'append_block', type: 'bullet', content_md: 'Nháp 1' },
              { op: 'append_block', type: 'bullet', content_md: 'Nháp 2' },
            ],
          }),
          latencyMs: 10,
        };
      }
      if (callIdx === 2) {
        return {
          rawContent: JSON.stringify({
            verbatim_heard: 'Thêm ý nháp thứ ba.',
            no_lecture_content: false,
            ops: [{ op: 'append_block', type: 'bullet', content_md: 'Nháp 3' }],
          }),
          latencyMs: 10,
        };
      }
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Thêm ba ý nháp nữa.',
          no_lecture_content: false,
          ops: [
            { op: 'append_block', type: 'bullet', content_md: 'Nháp 4' },
            { op: 'append_block', type: 'bullet', content_md: 'Nháp 5' },
            { op: 'append_block', type: 'bullet', content_md: 'Nháp 6' },
          ],
        }),
        latencyMs: 10,
      };
    });

    const consolidateDrafts = vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 });
    const store = new PcNotebookStore({ storage: makeMemStorage() });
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
    const course = store.saveCourse({ title: 'AI', colorHex: '#2563EB', glossaryHint: '' });
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Cooldown' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());
    const lecId = store.getActiveLectureId()!;

    // 2 drafts (< 3) -> idle silence must NOT trigger Pass 2
    emitChunk!(new Uint8Array([1, 2]), 0, 4000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(2));
    emitIdle!(5200);
    await new Promise((r) => setTimeout(r, 40));
    expect(consolidateDrafts).toHaveBeenCalledTimes(0);

    // 3rd draft arrives -> idle silence DOES trigger Pass 2 (and records lastConsolidationAtMs)
    emitChunk!(new Uint8Array([3, 4]), 4000, 8000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(3));
    emitIdle!(5200);
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(1));

    // Immediately (< 25s later), 3 more drafts arrive (total 6 drafts < 8) -> end-of-drain Pass 2 skipped by 25s cooldown!
    emitChunk!(new Uint8Array([5, 6]), 8000, 12_000);
    await vi.waitFor(() => expect(store.getBlocks(lecId)).toHaveLength(6));
    await new Promise((r) => setTimeout(r, 40));
    expect(consolidateDrafts).toHaveBeenCalledTimes(1);

    // After 25s elapse, another chunk ending drain with 6..7 drafts DOES trigger end-of-drain Pass 2!
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 26_000);
    completeAudioChunk.mockResolvedValueOnce({
      rawContent: JSON.stringify({
        verbatim_heard: 'Cập nhật nhẹ.',
        no_lecture_content: false,
        ops: [{ op: 'update_block', target_id: 'b1', type: 'bullet', content_md: 'Nháp 1 (đã sửa)' }],
      }),
      latencyMs: 10,
    });
    emitChunk!(new Uint8Array([7, 8]), 12_000, 16_000);
    await vi.waitFor(() => expect(consolidateDrafts).toHaveBeenCalledTimes(2));
    nowSpy.mockRestore();
    adapter.dispose();
  });

  it('stubs large stable SVG lookback blocks in runWindowedConsolidation and rejects AI attempts to overwrite stubbed visual IDs via CAS exclusion', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const course = store.saveCourse({ title: 'AI', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'A* Visual CAS');

    store.setBlocks(lecture.id, [
      makeBlock({
        id: 'blk_stable_svg',
        lectureId: lecture.id,
        sortKey: 'a0001',
        type: 'code',
        codeLang: 'svg',
        contentMd: LARGE_SVG,
        status: 'stable',
        revision: 3,
      }),
      makeBlock({
        id: 'blk_d1',
        lectureId: lecture.id,
        sortKey: 'a0002',
        type: 'bullet',
        contentMd: 'Ý nháp 1 về heuristic.',
        status: 'draft',
        revision: 4,
      }),
      makeBlock({
        id: 'blk_d2',
        lectureId: lecture.id,
        sortKey: 'a0003',
        type: 'bullet',
        contentMd: 'Ý nháp 2 về tính tối ưu.',
        status: 'draft',
        revision: 5,
      }),
    ]);

    let sentPayload = '';
    const consolidateDrafts = vi.fn(async (_s, _sys, payloadJson: string) => {
      sentPayload = payloadJson;
      return {
        rawContent: JSON.stringify({
          ops: [
            // Mischievous AI tries to overwrite the stubbed SVG block with stub text!
            {
              op: 'update_block',
              target_id: 'blk_stable_svg',
              type: 'code',
              code_lang: 'svg',
              content_md: '<visual preserved (svg): A* Search Graph>',
              target_status: 'stable',
            },
            {
              op: 'update_block',
              target_id: 'blk_d1',
              type: 'bullet',
              content_md: 'Heuristic $h(n)$ khả chấp đảm bảo tối ưu.',
              target_status: 'stable',
            },
          ],
        }),
        latencyMs: 25,
      };
    });

    const applied = await runWindowedConsolidation(
      lecture.id,
      {
        store,
        aiClient: { testConnection: vi.fn(), completeAudioChunk: vi.fn(), consolidateDrafts },
        commitSanitizedOps: (lecId, ops) => {
          const { blocks } = applySanitizedOpsToBlocks(lecId, store.getBlocks(lecId), store.getRevision() + 1, ops);
          store.setBlocks(lecId, blocks);
        },
        onStatusUpdate: vi.fn(),
        onHydrate: vi.fn(),
        onToast: vi.fn(),
        isDisposed: () => false,
      },
      { onlyDrafts: true, minCandidates: 2 },
    );

    expect(applied).toBe(1);
    expect(sentPayload).not.toContain('<marker');
    expect(sentPayload).toContain('A* Search Graph');

    const finalBlocks = store.getBlocks(lecture.id);
    // Full original SVG preserved untouched!
    expect(finalBlocks.find((b) => b.id === 'blk_stable_svg')?.contentMd).toBe(LARGE_SVG);
    // Valid draft update succeeded!
    expect(finalBlocks.find((b) => b.id === 'blk_d1')?.contentMd).toContain('Heuristic $h(n)$');
  });

  it('safely handles DeleteLecture while an in-flight chunk fails (or succeeds) without TypeError or corrupting another lecture queued chunk', async () => {
    const emitters: Array<(wav: Uint8Array, startMs: number, endMs: number) => void> = [];
    let rejectFirst!: (err: Error) => void;
    let callNum = 0;

    const completeAudioChunk = vi.fn(() => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise<{ rawContent: string; latencyMs: number }>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve({
        rawContent: JSON.stringify({
          verbatim_heard: 'Nội dung buổi hai nguyên vẹn.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'bullet', content_md: 'Ý nguyên vẹn của buổi hai' }],
        }),
        latencyMs: 15,
      });
    });

    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        emitters.push((wav, s, e) => cb.onSpeechChunk({ wavBytes: wav, startMs: s, endMs: e }));
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 }),
      },
    });

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Race', colorHex: '#2563EB', glossaryHint: '' });

    // Case 1: DeleteLecture empties queue while chunk 1 is in flight and then fails -> no uncaught TypeError
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Lecture 1' } });
    await vi.waitFor(() => expect(emitters).toHaveLength(1));
    const lec1Id = store.getActiveLectureId()!;

    emitters[0]!(makeSineWav(4000, 220), 0, 4000);
    await vi.waitFor(() => expect(completeAudioChunk).toHaveBeenCalledTimes(1));

    // Delete Lecture 1 while its chunk is still in flight, then reject the in-flight request
    adapter.send({ type: 'DeleteLecture', payload: { lectureId: lec1Id } });
    rejectFirst(new Error('network abort'));
    await new Promise((r) => setTimeout(r, 30));

    // Case 2: Start Lecture 2 while Lecture 1 is in flight + deleted -> Lecture 2's queued chunk MUST NOT be spliced/overwritten!
    let rejectLec2A!: (err: Error) => void;
    completeAudioChunk.mockImplementationOnce(
      () => new Promise<{ rawContent: string; latencyMs: number }>((_resolve, reject) => {
        rejectLec2A = reject;
      }),
    );

    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Lecture 2A' } });
    await vi.waitFor(() => expect(emitters).toHaveLength(2));
    const lec2AId = store.getActiveLectureId()!;
    emitters[1]!(makeSineWav(4000, 220), 0, 4000);
    await vi.waitFor(() => expect(completeAudioChunk).toHaveBeenCalledTimes(2));

    // Start Lecture 2B (stops 2A, keeps 2A chunk in flight), enqueue chunk for 2B, then delete 2A so 2B sits at index 0!
    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Lecture 2B' } });
    await vi.waitFor(() => expect(emitters).toHaveLength(3));
    const lec2BId = store.getActiveLectureId()!;
    emitters[2]!(makeSineWav(4000, 330), 0, 4000);

    adapter.send({ type: 'DeleteLecture', payload: { lectureId: lec2AId } });
    rejectLec2A(new Error('deleted lecture failed'));

    await vi.waitFor(() => expect(store.getBlocks(lec2BId)).toHaveLength(1));
    expect(store.getBlocks(lec2BId)[0]!.contentMd).toBe('Ý nguyên vẹn của buổi hai');

    // Case 3: DeleteLecture while in-flight chunk SUCCEEDS with another lecture queued -> preserves Lecture 3B chunk
    let resolveLec3A!: (val: { rawContent: string; latencyMs: number }) => void;
    completeAudioChunk.mockImplementationOnce(
      () => new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
        resolveLec3A = resolve;
      }),
    );

    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Lecture 3A' } });
    await vi.waitFor(() => expect(emitters).toHaveLength(4));
    const lec3AId = store.getActiveLectureId()!;
    emitters[3]!(makeSineWav(4000, 220), 0, 4000);
    await vi.waitFor(() => expect(completeAudioChunk).toHaveBeenCalledTimes(4));

    adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Lecture 3B' } });
    await vi.waitFor(() => expect(emitters).toHaveLength(5));
    const lec3BId = store.getActiveLectureId()!;
    emitters[4]!(makeSineWav(4000, 330), 0, 4000);

    adapter.send({ type: 'DeleteLecture', payload: { lectureId: lec3AId } });
    resolveLec3A({
      rawContent: JSON.stringify({
        verbatim_heard: 'Đoạn cũ đã xóa.',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'bullet', content_md: 'Không được chèn vào buổi đã xóa' }],
      }),
      latencyMs: 10,
    });

    await vi.waitFor(() => expect(store.getBlocks(lec3BId)).toHaveLength(1));
    expect(store.getBlocks(lec3BId)[0]!.contentMd).toBe('Ý nguyên vẹn của buổi hai');
    adapter.dispose();
  });
});
