import { describe, expect, it } from 'vitest';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import type { NoteBlock } from '../types';
import {
  AI_CHAT_CHAR_BUDGET,
  buildAiChatRetrievalContext,
  tokenizeLinearBilingual,
} from './pcAiChatRetrieval';

function createStore(): NotebookStore {
  let tick = 1_710_000_000_000;
  return new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    defaultEndpoint: {
      baseUrl: 'http://127.0.0.1:8045/v1',
      liveModel: 'live',
      consolidatorModel: 'deep',
      cfAccessClientId: '',
    },
    defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
    defaultTheme: 'light',
    seedDemo: false,
    clock: () => {
      tick += 60_000;
      return tick;
    },
  });
}

function makeBlock(
  lectureId: string,
  id: string,
  sortKey: string,
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs = 0,
  calloutKind: NoteBlock['calloutKind'] = null,
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang: type === 'code' ? 'ts' : null,
    calloutKind,
    audioStartMs,
    audioEndMs: audioStartMs + 5_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_710_000_000_000,
  };
}

describe('pcAiChatRetrieval — 3-stage multi-lecture retrieval, bilingual BM25-lite & fail-closed privacy', () => {
  it('never starves lectures 4-12 across 12 large lectures (> 48k chars) and includes all 12 in Stage 1 syllabus index', () => {
    const store = createStore();
    const courses = [
      store.saveCourse({ id: 'c1', title: 'Algorithms', colorHex: '#2563EB', glossaryHint: 'Dijkstra, Bellman-Ford' }),
      store.saveCourse({ id: 'c2', title: 'Systems', colorHex: '#059669', glossaryHint: 'Virtual Memory, TLB' }),
      store.saveCourse({ id: 'c3', title: 'Economics', colorHex: '#D97706', glossaryHint: 'GDP, CPI' }),
    ];

    const filler = 'Background discussion covering standard textbook examples and administrative notes. '.repeat(75);
    const lectureIds: string[] = [];

    for (let i = 1; i <= 12; i += 1) {
      const course = courses[(i - 1) % 3]!;
      const lec = store.createLecture(course.id, `Lecture ${i}`);
      store.updateLecture(lec.id, { status: 'COMPLETED', durationMs: 3_600_000, audioPath: `a_${i}.ogg` });
      lectureIds.push(lec.id);

      const blocks: NoteBlock[] = [
        makeBlock(lec.id, `b_${i}_h`, 'a0', 'h2', `Topic Overview ${i}`, 10_000),
        makeBlock(lec.id, `b_${i}_f1`, 'a1', 'paragraph', filler, 30_000),
        makeBlock(lec.id, `b_${i}_f2`, 'a2', 'paragraph', filler, 60_000),
      ];

      if (i === 5) {
        blocks.push(
          makeBlock(lec.id, 'b_5_target', 'a3', 'callout', 'Quantum annealing heuristic minimizes Ising energy states.', 120_000, 'definition'),
        );
      }
      if (i === 8) {
        blocks.push(
          makeBlock(lec.id, 'b_8_target', 'a3', 'callout', 'Raft consensus protocol elects a leader using randomized election timeouts.', 240_000, 'definition'),
        );
      }
      if (i === 11) {
        blocks.push(
          makeBlock(lec.id, 'b_11_target', 'a3', 'callout', 'Ricardian comparative advantage explains gains from international trade.', 360_000, 'exam_tip'),
        );
      }

      store.applyBlockDeltas(
        lec.id,
        blocks.map((block) => ({ type: 'insert' as const, afterBlockId: null, block })),
      );
    }

    const ctx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'library' },
      question: 'Compare quantum annealing, Raft consensus leader election, and Ricardian comparative advantage',
      charBudget: AI_CHAT_CHAR_BUDGET,
      filterPublicBlocks: (_id, blocks) => blocks,
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.lectures).toHaveLength(12);
    // Stage 1 compact syllabus index must be <= 20% of budget AND include ALL 12 lectures!
    expect(ctx!.globalIndexText.length).toBeLessThanOrEqual(Math.floor(AI_CHAT_CHAR_BUDGET * 0.2));
    for (let i = 1; i <= 12; i += 1) {
      expect(ctx!.globalIndexText).toContain(`[L${i}]`);
    }

    // All three deep lectures (5, 8, 11) must be retrieved into promptText and groundedSources
    expect(ctx!.promptText).toContain('Quantum annealing heuristic');
    expect(ctx!.promptText).toContain('Raft consensus protocol');
    expect(ctx!.promptText).toContain('Ricardian comparative advantage');
    const groundedIds = new Set(ctx!.groundedSources.map((s) => s.lectureId));
    expect(groundedIds.has(lectureIds[4]!)).toBe(true);
    expect(groundedIds.has(lectureIds[7]!)).toBe(true);
    expect(groundedIds.has(lectureIds[10]!)).toBe(true);
  });

  it('covers all 30 lectures inside the <= 20% Stage 1 global syllabus index without dropping lectures 4-30', () => {
    const store = createStore();
    const course = store.saveCourse({ id: 'c_big', title: 'Full Semester', colorHex: '#2563EB', glossaryHint: '' });

    for (let i = 1; i <= 30; i += 1) {
      const lec = store.createLecture(course.id, `Week ${i} Seminar`);
      store.updateLecture(lec.id, { status: 'COMPLETED', durationMs: 1_800_000 });
      store.applyBlockDeltas(lec.id, [
        { type: 'insert', afterBlockId: null, block: makeBlock(lec.id, `h_${i}`, 'a0', 'h2', `Section ${i} Key Concepts`, 0) },
        {
          type: 'insert',
          afterBlockId: null,
          block: makeBlock(lec.id, `p_${i}`, 'a1', 'paragraph', `Detailed notes for week ${i}. `.repeat(90), 5_000),
        },
      ]);
    }

    const ctx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'course', courseId: course.id },
      question: 'Summarize everything I learned across the semester',
      charBudget: AI_CHAT_CHAR_BUDGET,
      filterPublicBlocks: (_id, blocks) => blocks,
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.lectures).toHaveLength(30);
    expect(ctx!.globalIndexText.length).toBeLessThanOrEqual(Math.floor(AI_CHAT_CHAR_BUDGET * 0.2));
    for (let i = 1; i <= 30; i += 1) {
      expect(ctx!.globalIndexText).toContain(`[L${i}]`);
    }
    // Broad overview round-robin should span many distinct lectures
    expect(ctx!.groundedSources.length).toBeGreaterThanOrEqual(8);
  });

  it('matches unaccented Vietnamese queries while ranking exact NFC minimal pairs (vĩ mô vs vi mô) strictly higher', () => {
    const store = createStore();
    const course = store.saveCourse({
      id: 'c_econ',
      title: 'Kinh tế học',
      colorHex: '#059669',
      glossaryHint: 'vi mô, vĩ mô',
    });

    const lecMicro = store.createLecture(course.id, 'Buổi 1: Kinh tế vi mô');
    const lecMacro = store.createLecture(course.id, 'Buổi 2: Kinh tế vĩ mô');
    store.updateLecture(lecMicro.id, { status: 'COMPLETED' });
    store.updateLecture(lecMacro.id, { status: 'COMPLETED' });

    const pad = 'Nội dung bài tập minh họa bổ sung cho sinh viên ôn tập cuối kỳ. '.repeat(30);
    store.applyBlockDeltas(lecMicro.id, [
      { type: 'insert', afterBlockId: null, block: makeBlock(lecMicro.id, 'm1', 'a0', 'h2', 'Kinh tế vi mô') },
      { type: 'insert', afterBlockId: null, block: makeBlock(lecMicro.id, 'm2', 'a1', 'paragraph', `Kinh tế vi mô phân tích hành vi người tiêu dùng và cung cầu thị trường. ${pad}`) },
    ]);
    store.applyBlockDeltas(lecMacro.id, [
      { type: 'insert', afterBlockId: null, block: makeBlock(lecMacro.id, 'M1', 'a0', 'h2', 'Kinh tế vĩ mô') },
      { type: 'insert', afterBlockId: null, block: makeBlock(lecMacro.id, 'M2', 'a1', 'paragraph', `Kinh tế vĩ mô nghiên cứu lạm phát, thất nghiệp và tăng trưởng GDP. ${pad}`) },
    ]);

    // 1. Unaccented Vietnamese query matches accented notes via folded layer
    const unaccentedCtx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'course', courseId: course.id },
      question: 'so sanh cung cau thi truong kinh te vi mo',
      charBudget: 4_000,
      filterPublicBlocks: (_id, blocks) => blocks,
    });
    expect(unaccentedCtx).not.toBeNull();
    expect(unaccentedCtx!.groundedSources[0]?.lectureId).toBe(lecMicro.id);
    expect(unaccentedCtx!.promptText).toContain('cung cầu thị trường');

    // 2. Exact NFC minimal-pair query ("vĩ mô") ranks "Kinh tế vĩ mô" strictly above "Kinh tế vi mô"
    const macroCtx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'course', courseId: course.id },
      question: 'Giải thích kinh tế vĩ mô',
      charBudget: 4_000,
      filterPublicBlocks: (_id, blocks) => blocks,
    });
    expect(macroCtx!.groundedSources[0]?.lectureId).toBe(lecMacro.id);

    // 3. Exact NFC minimal-pair query ("vi mô") ranks "Kinh tế vi mô" strictly above "Kinh tế vĩ mô"
    const microCtx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'course', courseId: course.id },
      question: 'Giải thích kinh tế vi mô',
      charBudget: 4_000,
      filterPublicBlocks: (_id, blocks) => blocks,
    });
    expect(microCtx!.groundedSources[0]?.lectureId).toBe(lecMicro.id);
  });

  it('enforces MMR-lite breadth-first diversity across up to 12 distinct matching lectures before depth fill', () => {
    const store = createStore();
    const course = store.saveCourse({ id: 'c_div', title: 'Distributed Systems', colorHex: '#6366F1', glossaryHint: '' });

    for (let i = 1; i <= 14; i += 1) {
      const lec = store.createLecture(course.id, `Session ${i}`);
      store.updateLecture(lec.id, { status: 'COMPLETED' });
      const blocks: NoteBlock[] = [];
      for (let p = 1; p <= 4; p += 1) {
        // Lecture 1 repeats the keyword heavily to try to monopolize naive top-K retrieval
        const repeats = i === 1 ? 'consistency '.repeat(8) : 'consistency';
        blocks.push(
          makeBlock(
            lec.id,
            `b_${i}_${p}`,
            `a${p}`,
            'paragraph',
            `Session ${i} section ${p} covers ${repeats} protocols and replication trade-offs. `.repeat(8),
          ),
        );
      }
      store.applyBlockDeltas(
        lec.id,
        blocks.map((block) => ({ type: 'insert' as const, afterBlockId: null, block })),
      );
    }

    const ctx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'course', courseId: course.id },
      question: 'How does consistency work across sessions?',
      charBudget: 16_000,
      filterPublicBlocks: (_id, blocks) => blocks,
    });

    expect(ctx).not.toBeNull();
    // Breadth-first Pass A guarantees 12 distinct matching lectures are represented!
    expect(ctx!.groundedSources.length).toBeGreaterThanOrEqual(12);
  });

  it('enforces fail-closed Private Notes exclusion and zero glossary leak from private-only courses (S3)', () => {
    const store = createStore();
    const publicCourse = store.saveCourse({
      id: 'c_pub',
      title: 'Public Algorithms',
      colorHex: '#2563EB',
      glossaryHint: 'Dijkstra, Heap',
    });
    const privateCourse = store.saveCourse({
      id: 'c_priv',
      title: 'Confidential Strategy',
      colorHex: '#DC2626',
      glossaryHint: 'TOP_SECRET_GLOSSARY_TERM',
    });

    const pubLec = store.createLecture(publicCourse.id, 'Public Lec');
    const privLec = store.createLecture(privateCourse.id, 'Private Lec');
    store.applyBlockDeltas(pubLec.id, [
      { type: 'insert', afterBlockId: null, block: makeBlock(pubLec.id, 'pub_1', 'a0', 'paragraph', 'Public Dijkstra shortest path note.') },
      { type: 'insert', afterBlockId: null, block: makeBlock(pubLec.id, 'priv_in_pub', 'a1', 'paragraph', 'PRIVATE_ASIDE_SECRET_SALARY') },
    ]);
    store.applyBlockDeltas(privLec.id, [
      { type: 'insert', afterBlockId: null, block: makeBlock(privLec.id, 'priv_only', 'a0', 'paragraph', 'SECRET_MERGER_DETAILS') },
    ]);

    const privateIds = new Set(['priv_in_pub', 'priv_only']);
    const ctx = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'library' },
      question: 'Tell me about Dijkstra and salary and merger',
      filterPublicBlocks: (_lecId, blocks) => blocks.filter((b) => !privateIds.has(b.id)),
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.promptText).toContain('Dijkstra');
    expect(ctx!.promptText).not.toContain('PRIVATE_ASIDE_SECRET_SALARY');
    expect(ctx!.promptText).not.toContain('SECRET_MERGER_DETAILS');
    expect(ctx!.globalIndexText).not.toContain('Confidential Strategy');
    expect(ctx!.glossaryHint).toContain('Dijkstra');
    expect(ctx!.glossaryHint).not.toContain('TOP_SECRET_GLOSSARY_TERM');

    // Throwing privacy filter must fail closed completely
    const failedClosed = buildAiChatRetrievalContext({
      store,
      scope: { kind: 'library' },
      question: 'Dijkstra',
      filterPublicBlocks: () => {
        throw new Error('Privacy store corrupted');
      },
    });
    expect(failedClosed).not.toBeNull();
    expect(failedClosed!.lectures).toHaveLength(0);
    expect(failedClosed!.promptText).toBe('');
    expect(failedClosed!.glossaryHint).toBe('');
  });

  it('tokenizes large adversarial inputs in strict linear time (no ReDoS)', () => {
    const adversarial = `${'!@#$%^&*()_+=-[]{}|;:,./<>? '.repeat(4_000)} kinh tế vĩ mô `.repeat(2);
    const t0 = performance.now();
    const layers = tokenizeLinearBilingual(adversarial);
    const elapsedMs = performance.now() - t0;

    expect(layers.exactTokens).toContain('vĩ');
    expect(layers.foldedTokens).toContain('vi');
    expect(layers.exactBigrams).toContain('vĩ mô');
    expect(elapsedMs).toBeLessThan(250);
  });
});
