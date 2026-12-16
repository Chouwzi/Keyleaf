// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPrivateNotes,
  filterPrivateNotesForExport,
  setPrivateNote,
  setPrivateNotesBatch,
} from '../../shared/notePrivacy';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { LIBRARY_QA_SCOPE_ID } from '../courseQaTypes';
import { createHostRuntime } from '../hostRuntime';
import { InMemoryHostLink } from '../inMemoryHostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import type { BlockType, NoteBlock } from '../types';
import {
  buildCoursePromptContext,
  buildHostedCourseRequestPayload,
  COURSE_QA_CHAR_BUDGET,
  COURSE_QA_EMPTY_NOTES_REPLY,
  extractCourseAnswerCitations,
  runLiveCourseQaTurn,
  runMockCourseQaTurn,
} from './pcCourseQa';

function createCourseStoreWithTwoLectures() {
  let tick = 1_700_000_000_000;
  const store = new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    defaultEndpoint: {
      baseUrl: 'http://127.0.0.1:8045/v1',
      liveModel: 'live-model',
      consolidatorModel: 'deep-model',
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

  const courseA = store.saveCourse({
    id: 'crs_ai',
    title: 'Artificial Intelligence',
    colorHex: '#2563EB',
    glossaryHint: 'Heuristic, A* Search',
  });
  const courseB = store.saveCourse({
    id: 'crs_db',
    title: 'Database Systems',
    colorHex: '#10B981',
    glossaryHint: 'B-Tree',
  });

  const lec1 = store.createLecture(courseA.id, 'Session 1');
  store.updateLecture(lec1.id, { status: 'COMPLETED', durationMs: 300_000 });
  const lec2 = store.createLecture(courseA.id, 'Session 2');
  store.updateLecture(lec2.id, { status: 'COMPLETED', durationMs: 600_000 });
  const lecB = store.createLecture(courseB.id, 'Indexes');
  store.updateLecture(lecB.id, { status: 'COMPLETED', durationMs: 0 });

  const makeBlock = (
    lectureId: string,
    id: string,
    sortKey: string,
    type: BlockType,
    contentMd: string,
    audioStartMs: number,
  ): NoteBlock => ({
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang: null,
    calloutKind: type === 'callout' ? 'definition' : null,
    status: 'stable',
    audioStartMs,
    audioEndMs: audioStartMs + 5_000,
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
  });

  store.setBlocks(lec1.id, [
    makeBlock(lec1.id, 'blk_1_h', 'a0', 'h2', 'Search Foundations', 10_000),
    makeBlock(lec1.id, 'blk_1_pub', 'a1', 'paragraph', 'A* search uses f(n) = g(n) + h(n).', 75_000),
    makeBlock(lec1.id, 'blk_1_priv', 'a2', 'paragraph', 'SECRET_BUDGET_TOKEN_L1', 90_000),
  ]);
  store.setBlocks(lec2.id, [
    makeBlock(lec2.id, 'blk_2_h', 'a0', 'h2', 'Rational Agents', 15_000),
    makeBlock(lec2.id, 'blk_2_pub', 'a1', 'callout', 'Rational agents maximize expected utility.', 254_000),
    makeBlock(lec2.id, 'blk_2_priv', 'a2', 'paragraph', 'SECRET_SALARY_TOKEN_L2', 300_000),
  ]);
  store.setBlocks(lecB.id, [
    makeBlock(lecB.id, 'blk_b_pub', 'a0', 'paragraph', 'B-Trees keep sorted keys balanced.', 0),
  ]);

  return { store, courseA, courseB, lec1, lec2, lecB };
}

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('pcCourseQa — multi-lecture context budgeting, fail-closed privacy, and citations', () => {
  it('assembles all lectures chronologically, enforces 48k char budget with full outline guarantee on large courses', () => {
    const { store, courseA, lec1, lec2 } = createCourseStoreWithTwoLectures();
    const lec3 = store.createLecture(courseA.id, 'Session 3 Deep Dive');
    store.updateLecture(lec3.id, { status: 'COMPLETED', durationMs: 900_000 });

    const bigBlocks: NoteBlock[] = [
      {
        id: 'blk_3_h',
        lectureId: lec3.id,
        sortKey: 'a0',
        type: 'h2',
        contentMd: 'Reinforcement Learning Rewards',
        codeLang: null,
        calloutKind: null,
        status: 'stable',
        audioStartMs: 5_000,
        audioEndMs: 10_000,
        supersededBy: null,
        revision: 1,
        updatedAt: 1_700_000_000_000,
      },
      ...Array.from({ length: 80 }, (_, idx) => ({
        id: `blk_3_${idx}`,
        lectureId: lec3.id,
        sortKey: `b${String(idx).padStart(3, '0')}`,
        type: 'paragraph' as const,
        contentMd:
          idx === 42
            ? 'Q-learning updates action values with Bellman equation.'
            : `Long lecture detail block ${idx}: ${'x'.repeat(700)}`,
        codeLang: null,
        calloutKind: null,
        status: 'stable' as const,
        audioStartMs: (idx + 1) * 10_000,
        audioEndMs: (idx + 2) * 10_000,
        supersededBy: null,
        revision: 1,
        updatedAt: 1_700_000_000_000,
      })),
    ];
    store.setBlocks(lec3.id, bigBlocks);

    const ctx = buildCoursePromptContext({
      store,
      courseId: courseA.id,
      question: 'How does Q-learning work?',
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.lectures.map((entry) => entry.lecture.id)).toEqual([lec1.id, lec2.id, lec3.id]);
    expect(ctx!.promptText.length).toBeLessThanOrEqual(COURSE_QA_CHAR_BUDGET);
    // Phase 1 full-syllabus guarantee preserves headings from ALL 3 lectures
    expect(ctx!.promptText).toContain('Search Foundations');
    expect(ctx!.promptText).toContain('Rational Agents');
    expect(ctx!.promptText).toContain('Reinforcement Learning Rewards');
    // Phase 2 prioritizes keyword-matching block
    expect(ctx!.promptText).toContain('Bellman equation');
  });

  it('strictly excludes private notes across every lecture and fails closed when privacy storage throws', async () => {
    const { store, courseA, lec1, lec2 } = createCourseStoreWithTwoLectures();
    await setPrivateNote(lec1.id, 'blk_1_priv', true);
    await setPrivateNote(lec2.id, 'blk_2_priv', true);

    const ctx = buildCoursePromptContext({
      store,
      courseId: courseA.id,
      question: 'Tell me about SECRET_BUDGET_TOKEN_L1 and Rational agents',
    });
    expect(ctx!.promptText).not.toContain('SECRET_BUDGET_TOKEN_L1');
    expect(ctx!.promptText).not.toContain('SECRET_SALARY_TOKEN_L2');
    expect(ctx!.promptText).toContain('Rational agents');

    // Mock runner also never leaks private text
    const mockResult = runMockCourseQaTurn({
      store,
      courseId: courseA.id,
      question: 'SECRET_BUDGET_TOKEN_L1 SECRET_SALARY_TOKEN_L2',
      priorTurns: [],
    });
    const lastTurn = mockResult.turns[mockResult.turns.length - 1]!;
    expect(lastTurn.contentMd).not.toContain('SECRET_BUDGET_TOKEN_L1');
    expect(lastTurn.contentMd).not.toContain('SECRET_SALARY_TOKEN_L2');

    // Fail-closed: if privacy filter throws, 0 AI calls are made and neutral empty guidance is returned
    const askSpy = vi.fn();
    const failedClosed = await runLiveCourseQaTurn({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: askSpy,
      },
      courseId: courseA.id,
      question: 'Summarize the course',
      priorTurns: [],
      filterPublicBlocks: () => {
        throw new Error('privacy store corrupted');
      },
    });
    expect(askSpy).not.toHaveBeenCalled();
    expect(failedClosed.emptyNotes).toBe(true);
    expect(failedClosed.turns[failedClosed.turns.length - 1]!.contentMd).toBe(
      COURSE_QA_EMPTY_NOTES_REPLY,
    );

    // Zero existence oracle: locking ALL blocks returns the exact same neutral message and 0 AI calls
    await setPrivateNotesBatch(
      lec1.id,
      ['blk_1_h', 'blk_1_pub', 'blk_1_priv'],
      true,
    );
    await setPrivateNotesBatch(
      lec2.id,
      ['blk_2_h', 'blk_2_pub', 'blk_2_priv'],
      true,
    );
    const allPrivateRes = await runLiveCourseQaTurn({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: askSpy,
      },
      courseId: courseA.id,
      question: 'Summarize the course',
      priorTurns: [],
    });
    expect(askSpy).not.toHaveBeenCalled();
    expect(allPrivateRes.emptyNotes).toBe(true);
    expect(allPrivateRes.turns[allPrivateRes.turns.length - 1]!.contentMd).toBe(
      COURSE_QA_EMPTY_NOTES_REPLY,
    );

    clearPrivateNotes(lec1.id);
    clearPrivateNotes(lec2.id);
  });

  it('extracts cross-lecture citations, normalizes inline markers, ignores hallucinated refs, and keeps Hosted payload C2-safe', async () => {
    const { store, courseA, lec1, lec2 } = createCourseStoreWithTwoLectures();
    await setPrivateNote(lec1.id, 'blk_1_priv', true);

    const ctx = buildCoursePromptContext({
      store,
      courseId: courseA.id,
      question: 'Compare A* and rational agents',
    })!;

    // Verify Hosted payload (Guardrail C2: valid entity IDs, zero private blocks)
    const hosted = buildHostedCourseRequestPayload(ctx, 'Compare A* and rational agents');
    expect(hosted.anchorLectureId).toBe(lec2.id);
    expect(hosted.syntheticBlocks.length).toBeGreaterThan(0);
    for (const blk of hosted.syntheticBlocks) {
      expect(blk.id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(blk.contentMd).not.toContain('SECRET_BUDGET_TOKEN_L1');
    }

    // Citation extraction & display normalization
    const { displayAnswerMd, citations } = extractCourseAnswerCitations(
      'A* combines path cost and heuristic [L1 01:15]. Rational agents optimize utility [L2 04:14] and [L2]. Ignore [L99 00:10].',
      ctx.refToLecture,
    );
    expect(displayAnswerMd).toContain('[Session 1 · 01:15]');
    expect(displayAnswerMd).toContain('[Session 2 · 04:14]');
    expect(displayAnswerMd).toContain('[Session 2]');
    expect(displayAnswerMd).not.toContain('[L1');
    expect(displayAnswerMd).not.toContain('[L2');

    expect(citations).toHaveLength(3);
    expect(citations[0]).toMatchObject({
      lectureId: lec1.id,
      label: 'Session 1 · 01:15',
      blockId: 'blk_1_pub',
      audioStartMs: 75_000,
    });
    expect(citations[1]).toMatchObject({
      lectureId: lec2.id,
      label: 'Session 2 · 04:14',
      blockId: 'blk_2_pub',
      audioStartMs: 254_000,
    });
    // Never resolves to private block
    expect(citations.every((c) => c.blockId !== 'blk_1_priv')).toBe(true);
  });

  it('isolates per-course Q&A history and clears cleanly on clearCourseQa or deleteCourse', async () => {
    const { store, courseA, courseB } = createCourseStoreWithTwoLectures();
    const link = new InMemoryHostLink({ store, autoInstallHook: false });
    const resA = await link.courseQa.askCourseQuestion(courseA.id, 'What is A* search?');
    const resB = await link.courseQa.askCourseQuestion(courseB.id, 'What is a B-Tree?');

    expect(resA.turns).toHaveLength(2);
    expect(resB.turns).toHaveLength(2);
    expect(link.courseQa.getCourseQaTurns(courseA.id)).toHaveLength(2);
    expect(link.courseQa.getCourseQaTurns(courseB.id)).toHaveLength(2);

    link.courseQa.clearCourseQa(courseA.id);
    expect(link.courseQa.getCourseQaTurns(courseA.id)).toHaveLength(0);
    expect(link.courseQa.getCourseQaTurns(courseB.id)).toHaveLength(2);

    // BrowserLiveHostLink also exposes courseQa and clears on deleteCourse
    const liveLink = new BrowserLiveHostLink({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async () => ({
          answerMd: 'Answer referencing [L1 01:15].',
          latencyMs: 12,
        })),
      },
    });
    const liveRes = await liveLink.courseQa.askCourseQuestion(courseA.id, 'Explain A*');
    expect(liveRes.turns).toHaveLength(2);
    expect(liveRes.turns[1]!.citations?.[0]?.label).toBe('Session 1 · 01:15');
    liveLink.dispose();
    link.dispose();
  });

  it('masks all batch-locked blocks during async native privacy save (Guardrail C1)', async () => {
    let resolveSave!: (ok: boolean) => void;
    const snapshots = new Map<string, string>();
    (window as unknown as Record<string, unknown>).__KEYLEAF_NOTE_PRIVACY__ = {
      snapshots,
      save: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          }),
      ),
    };

    try {
      const blocks: NoteBlock[] = [
        {
          id: 'b1',
          lectureId: 'lec_nat',
          sortKey: 'a0',
          type: 'paragraph',
          contentMd: 'First secret',
          codeLang: null,
          calloutKind: null,
          status: 'stable',
          audioStartMs: 0,
          audioEndMs: 0,
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
        {
          id: 'b2',
          lectureId: 'lec_nat',
          sortKey: 'a1',
          type: 'paragraph',
          contentMd: 'Second secret',
          codeLang: null,
          calloutKind: null,
          status: 'stable',
          audioStartMs: 0,
          audioEndMs: 0,
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        },
      ];

      const savePromise = setPrivateNotesBatch('lec_nat', ['b1', 'b2'], true);
      await Promise.resolve();

      // While native save is still in-flight, BOTH blocks must already be masked
      expect(filterPrivateNotesForExport('lec_nat', blocks)).toEqual([]);

      resolveSave(true);
      await savePromise;
      expect(filterPrivateNotesForExport('lec_nat', blocks)).toEqual([]);
    } finally {
      delete (window as unknown as Record<string, unknown>).__KEYLEAF_NOTE_PRIVACY__;
    }
  });

  it('supports LIBRARY_QA_SCOPE_ID across courses with strict S3 glossary privacy, <Course> · <Session> citations, and deleteCourse cleanup', async () => {
    const { store, courseB, lec1, lecB } = createCourseStoreWithTwoLectures();
    const privateOnlyCourse = store.saveCourse({
      id: 'crs_priv',
      title: 'Private Lab',
      colorHex: '#EF4444',
      glossaryHint: 'TOP_SECRET_GLOSSARY_TERM',
    });
    const privLec = store.createLecture(privateOnlyCourse.id, 'Confidential Session');
    store.updateLecture(privLec.id, { status: 'COMPLETED', durationMs: 60_000 });
    store.setBlocks(privLec.id, [
      {
        id: 'blk_priv_only',
        lectureId: privLec.id,
        sortKey: 'a0',
        type: 'paragraph',
        contentMd: 'CONFIDENTIAL_LAB_DATA',
        codeLang: null,
        calloutKind: null,
        status: 'stable',
        audioStartMs: 10_000,
        audioEndMs: 15_000,
        supersededBy: null,
        revision: 1,
        updatedAt: 1_700_000_000_000,
      },
    ]);

    // Lock the entire private-only course + individual private notes in courseA
    await setPrivateNote(privLec.id, 'blk_priv_only', true);
    await setPrivateNote(lec1.id, 'blk_1_priv', true);

    const ctx = buildCoursePromptContext({
      store,
      courseId: LIBRARY_QA_SCOPE_ID,
      question: 'Compare A* search and B-Trees',
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.isLibraryScope).toBe(true);
    // Contains public content from BOTH Artificial Intelligence and Database Systems
    expect(ctx!.promptText).toContain('A* search uses f(n)');
    expect(ctx!.promptText).toContain('B-Trees keep sorted keys balanced');
    // Guardrail S3: excludes private blocks AND glossary hints of private-only courses!
    expect(ctx!.promptText).not.toContain('SECRET_BUDGET_TOKEN_L1');
    expect(ctx!.promptText).not.toContain('CONFIDENTIAL_LAB_DATA');
    expect(ctx!.course.glossaryHint).not.toContain('TOP_SECRET_GLOSSARY_TERM');
    expect(ctx!.course.glossaryHint).toContain('Heuristic, A* Search');
    expect(ctx!.course.glossaryHint).toContain('B-Tree');

    // Cross-course citations include courseTitle (<Course> · <Session> · mm:ss)
    const { displayAnswerMd, citations } = extractCourseAnswerCitations(
      'See A* [L1 01:15] and B-Trees [L3].',
      ctx!.refToLecture,
      { includeCourseTitle: true },
    );
    expect(displayAnswerMd).toContain('[Artificial Intelligence · Session 1 · 01:15]');
    expect(displayAnswerMd).toContain('[Database Systems · Indexes]');
    expect(citations[0]).toMatchObject({
      lectureId: lec1.id,
      courseTitle: 'Artificial Intelligence',
      label: 'Artificial Intelligence · Session 1 · 01:15',
    });
    expect(citations[1]).toMatchObject({
      lectureId: lecB.id,
      courseTitle: 'Database Systems',
      label: 'Database Systems · Indexes',
    });

    // Guardrail S3: deleting a course clears LIBRARY_QA_SCOPE_ID history too
    const link = new InMemoryHostLink({ store, autoInstallHook: false });
    const runtime = createHostRuntime(link);
    runtime.start();
    await link.courseQa.askCourseQuestion(LIBRARY_QA_SCOPE_ID, 'Compare A* and B-Trees');
    expect(link.courseQa.getCourseQaTurns(LIBRARY_QA_SCOPE_ID).length).toBeGreaterThan(0);
    await runtime.submit('notebook.deleteCourse', { courseId: courseB.id });
    expect(link.courseQa.getCourseQaTurns(LIBRARY_QA_SCOPE_ID)).toHaveLength(0);
    runtime.dispose();
    link.dispose();

    clearPrivateNotes(privLec.id);
    clearPrivateNotes(lec1.id);
  });
});
