import { describe, expect, it, vi } from 'vitest';
import type { Course, Lecture, NoteBlock } from '../types';
import type { CourseQaStoreReader } from './pcCourseQa';
import { runLiveStudioActionExtraction, runMockStudioActionExtraction } from './pcStudioArtifacts';
import {
  buildHostedStudioLectureId,
  buildHostedStudioRequestPayload,
  buildPrefixedStudioLectureId,
  buildStudioSourceContext,
  detectStudioSessionMode,
  requestStudioStructuredJson,
} from './studioSourceContext';
import { downloadBlobFile } from '../../shared/noteFormatting';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';

function makeCourse(overrides: Partial<Course> = {}): Course {
  return {
    id: 'crs_algo',
    title: 'Algorithms',
    colorHex: '#2563eb',
    glossaryHint: 'Dijkstra, Bellman-Ford, SecretTerm',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeLecture(overrides: Partial<Lecture> = {}): Lecture {
  return {
    id: 'lec_1',
    courseId: 'crs_algo',
    title: 'Shortest Paths',
    startedAt: 2000,
    endedAt: 5000,
    durationMs: 120_000,
    status: 'COMPLETED',
    audioPath: 'lec_1.webm',
    ...overrides,
  };
}

function makeBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'blk_1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'bullet',
    contentMd: '- [ ] Implement Dijkstra priority queue @Minh',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 12_000,
    audioEndMs: 15_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 3000,
    ...overrides,
  };
}

function makeStore(
  courses: Course[],
  lectures: Lecture[],
  blocksByLecture: Record<string, NoteBlock[]>,
): CourseQaStoreReader {
  return {
    getCourses: () => courses,
    getLectures: () => lectures,
    getBlocks: (lectureId: string) => blocksByLecture[lectureId] ?? [],
    getInternalSettings: () => ({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-secret',
      liveModel: 'gemini-3-flash-lite',
      consolidatorModel: 'gemini-3-flash',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    }),
  };
}

describe('studioSourceContext — fail-closed privacy & hosted cloud safety (M5)', () => {
  it('excludes private blocks and reports exact excludedPrivateCount in Lecture scope', () => {
    const store = makeStore(
      [makeCourse()],
      [makeLecture()],
      {
        lec_1: [
          makeBlock({ id: 'blk_pub', contentMd: 'Public theorem note' }),
          makeBlock({ id: 'blk_priv_1', contentMd: 'Private salary discussion' }),
          makeBlock({ id: 'blk_priv_2', contentMd: 'Private personal memo' }),
          makeBlock({ id: 'blk_ret', status: 'retracted', contentMd: 'Old retracted line' }),
        ],
      },
    );

    const ctx = buildStudioSourceContext({
      store,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: (_lecId, blocks) =>
        blocks.filter((b) => !b.id.startsWith('blk_priv_')),
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.excludedPrivateCount).toBe(2);
    expect(ctx!.publicBlockCount).toBe(1);
    expect(ctx!.privacyUnavailable).toBe(false);
    expect(ctx!.canonicalContextPrefix).toContain('Public theorem note');
    expect(ctx!.canonicalContextPrefix).not.toContain('Private salary discussion');
    expect(ctx!.canonicalContextPrefix).not.toContain('Old retracted line');
    expect(ctx!.glossaryHint).toContain('Dijkstra');
  });

  it('enforces fail-closed zero-leak and Guardrail S3 glossary isolation on private-only courses', () => {
    const store = makeStore(
      [makeCourse({ id: 'crs_secret', title: 'Private Seminar', glossaryHint: 'TopSecretProject, InternalCode' })],
      [
        makeLecture({ id: 'lec_s1', courseId: 'crs_secret', title: 'Session 1' }),
        makeLecture({ id: 'lec_s2', courseId: 'crs_secret', title: 'Session 2' }),
      ],
      {
        lec_s1: [makeBlock({ id: 'b1', lectureId: 'lec_s1', contentMd: 'Secret 1' })],
        lec_s2: [makeBlock({ id: 'b2', lectureId: 'lec_s2', contentMd: 'Secret 2' })],
      },
    );

    // Case 1: All blocks marked private
    const allPrivateCtx = buildStudioSourceContext({
      store,
      scopeKind: 'course',
      scopeId: 'crs_secret',
      filterPublicBlocks: () => [],
    });

    expect(allPrivateCtx).not.toBeNull();
    expect(allPrivateCtx!.lectures).toHaveLength(0);
    expect(allPrivateCtx!.publicBlockCount).toBe(0);
    expect(allPrivateCtx!.excludedPrivateCount).toBe(2);
    expect(allPrivateCtx!.glossaryHint).toBe('');
    expect(allPrivateCtx!.canonicalContextPrefix).toBe('');

    // Case 2: Privacy storage throws (corrupted settings -> fail closed)
    const failClosedCtx = buildStudioSourceContext({
      store,
      scopeKind: 'course',
      scopeId: 'crs_secret',
      filterPublicBlocks: () => {
        throw new Error('Corrupted private note settings');
      },
    });

    expect(failClosedCtx).not.toBeNull();
    expect(failClosedCtx!.privacyUnavailable).toBe(true);
    expect(failClosedCtx!.publicBlockCount).toBe(0);
    expect(failClosedCtx!.excludedPrivateCount).toBe(2);
    expect(failClosedCtx!.glossaryHint).toBe('');
    expect(failClosedCtx!.canonicalContextPrefix).toBe('');
  });

  it('produces ENTITY_ID_REGEX-valid synthetic lectureId for Course-Wide hosted routing (M5)', () => {
    const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

    const courseHostedId = buildHostedStudioLectureId('course', 'crs_algo');
    expect(courseHostedId).toBe('studio_course_crs_algo');
    expect(ENTITY_ID_REGEX.test(courseHostedId)).toBe(true);

    const weirdCourseId = buildHostedStudioLectureId('course', '  ___course/with spaces!@# ');
    expect(weirdCourseId.startsWith('studio_course_')).toBe(true);
    expect(ENTITY_ID_REGEX.test(weirdCourseId)).toBe(true);

    const validLectureId = buildHostedStudioLectureId('lecture', 'lec_42');
    expect(validLectureId).toBe('lec_42');
    expect(ENTITY_ID_REGEX.test(validLectureId)).toBe(true);
  });

  it('calls ensureSecretsHydrated first, omits max_tokens in BYOK, and routes Hosted Course scope cleanly', async () => {
    const store = makeStore(
      [makeCourse()],
      [
        makeLecture({ id: 'lec_1', title: 'Lecture 1' }),
        makeLecture({ id: 'lec_2', title: 'Lecture 2', startedAt: 6000 }),
      ],
      {
        lec_1: [makeBlock({ id: 'b1', lectureId: 'lec_1', contentMd: 'Public: Finish Lab 1 by Friday' })],
        lec_2: [
          makeBlock({ id: 'b2', lectureId: 'lec_2', contentMd: 'Public: Read chapter 4' }),
          makeBlock({ id: 'b_priv', lectureId: 'lec_2', contentMd: 'Private note must not leak' }),
        ],
      },
    );

    const callOrder: string[] = [];
    const ensureSecretsHydrated = vi.fn(async () => {
      callOrder.push('hydrate');
    });
    const completeStructuredJson = vi.fn(async (_settings, messages) => {
      callOrder.push('ai');
      expect(messages[0]!.content).toContain('Finish Lab 1');
      expect(messages[0]!.content).not.toContain('Private note must not leak');
      return {
        rawContent: JSON.stringify({
          participants: ['Minh'],
          items: [
            {
              title: 'Submit Lab 1 implementation',
              status: 'open',
              assignee: 'Minh',
              dueDate: 'Friday',
              dueIsoDate: null,
              priority: 'high',
              category: 'homework',
              lectureRef: 'L1',
              timestamp: '00:12',
              sourceQuote: 'Finish Lab 1 by Friday',
            },
          ],
        }),
        latencyMs: 120,
      };
    });

    const byokResult = await runLiveStudioActionExtraction({
      store,
      scopeKind: 'course',
      scopeId: 'crs_algo',
      ensureSecretsHydrated,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        completeStructuredJson,
      },
      filterPublicBlocks: (_id, blocks) => blocks.filter((b) => b.id !== 'b_priv'),
    });

    expect(callOrder).toEqual(['hydrate', 'ai']);
    expect(byokResult.usedAi).toBe(true);
    expect(byokResult.privacy.excludedPrivateCount).toBe(1);
    expect(byokResult.items.some((i) => i.title.includes('Submit Lab 1'))).toBe(true);

    // Hosted Cloud mode check
    const hostedAsk = vi.fn(async (input) => {
      expect(input.lectureId).toBe('studio_course_crs_algo');
      expect(input.recentTranscripts).toEqual([]);
      expect(input.existingBlocks.some((b: NoteBlock) => b.contentMd.includes('Private note'))).toBe(
        false,
      );
      return {
        answerMd: JSON.stringify({
          participants: [],
          items: [
            {
              title: 'Read chapter 4 before seminar',
              status: 'open',
              assignee: null,
              dueDate: null,
              dueIsoDate: null,
              priority: 'low',
              category: 'reading',
              lectureRef: 'L2',
              timestamp: '00:12',
            },
          ],
        }),
        citations: [],
        deltas: [],
        model: 'gemini-3-flash',
        skippedLockedBlockIds: [],
        fallbackModelUsed: null,
      };
    });

    const hostedResult = await runLiveStudioActionExtraction({
      store,
      scopeKind: 'course',
      scopeId: 'crs_algo',
      isHostedActive: true,
      hostedBridge: { askQuestion: hostedAsk } as unknown as HostedSynthesisBridge,
      ensureSecretsHydrated,
      filterPublicBlocks: (_id, blocks) => blocks.filter((b) => b.id !== 'b_priv'),
    });

    expect(hostedAsk).toHaveBeenCalledTimes(1);
    expect(hostedResult.usedAi).toBe(true);
    expect(hostedResult.items.some((i) => i.title.includes('Read chapter 4'))).toBe(true);

    // Verify helper payload & mode detection
    const ctx = buildStudioSourceContext({
      store,
      scopeKind: 'course',
      scopeId: 'crs_algo',
      filterPublicBlocks: (_id, blocks) => blocks.filter((b) => b.id !== 'b_priv'),
    })!;
    expect(detectStudioSessionMode(ctx)).toBe('study');
    const payload = buildHostedStudioRequestPayload(ctx, 'Extract tasks');
    expect(payload.lectureId).toBe('studio_course_crs_algo');
    expect(payload.syntheticBlocks.every((b) => b.id.startsWith('st_'))).toBe(true);
  });

  it('enforces the same fail-closed privacy gate in runMockStudioActionExtraction', () => {
    const store = makeStore(
      [makeCourse()],
      [makeLecture()],
      {
        lec_1: [
          makeBlock({ id: 'b_pub', contentMd: '- [ ] Public task' }),
          makeBlock({ id: 'b_priv', contentMd: '- [ ] Secret private task' }),
        ],
      },
    );

    const mockRes = runMockStudioActionExtraction({
      store,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: (_id, blocks) => blocks.filter((b) => b.id !== 'b_priv'),
    });

    expect(mockRes.privacy.excludedPrivateCount).toBe(1);
    expect(mockRes.items.map((i) => i.title)).toEqual(['Public task']);
  });

  it('HIGH-4: preserves grounding rules and JSON schema in Hosted requestStudioStructuredJson when user input or titles contain "PUBLIC NOTES:" and rejects <2 messages', async () => {
    const store = makeStore(
      [makeCourse({ title: 'Course with PUBLIC NOTES: in title' })],
      [makeLecture({ id: 'lec_1', title: 'Session PUBLIC NOTES: Intro' })],
      {
        lec_1: [makeBlock({ id: 'blk_1', contentMd: 'Dijkstra uses a min-heap for O((V+E) log V).' })],
      },
    );

    const ctx = buildStudioSourceContext({
      store,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: (_id, blocks) => blocks,
    })!;

    const hostedAsk = vi.fn(async () => ({
      answerMd: '{"ok":true}',
      citations: [],
      deltas: [],
      model: 'gemini-3-flash',
      skippedLockedBlockIds: [],
      fallbackModelUsed: null,
    }));
    const byokComplete = vi.fn();

    // <2 messages must fail closed without touching Hosted or BYOK
    const emptyRes = await requestStudioStructuredJson({
      store,
      context: ctx,
      hostedLectureId: 'studio_rep_lec_1',
      messages: [],
      isHostedActive: true,
      hostedBridge: { askQuestion: hostedAsk } as unknown as HostedSynthesisBridge,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        completeStructuredJson: byokComplete,
      },
    });
    expect(emptyRes).toEqual({ raw: null, fallbackReason: 'invalid_messages' });

    const singleRes = await requestStudioStructuredJson({
      store,
      context: ctx,
      hostedLectureId: 'studio_rep_lec_1',
      messages: [{ role: 'system', content: 'Only system prompt' }],
      isHostedActive: true,
      hostedBridge: { askQuestion: hostedAsk } as unknown as HostedSynthesisBridge,
    });
    expect(singleRes).toEqual({ raw: null, fallbackReason: 'invalid_messages' });
    expect(hostedAsk).not.toHaveBeenCalled();
    expect(byokComplete).not.toHaveBeenCalled();

    // "PUBLIC NOTES:" inside user focus instruction & title must NOT strip grounding rules or schema
    const systemPromptWithPrefix = [
      'USER FOCUS INSTRUCTION: Focus on PUBLIC NOTES: section 2',
      'GROUNDING & FORMAT RULES:',
      '1. Never invent facts.',
      'Output ONLY valid JSON: {"title":"string","sections":[]}',
      '',
      ctx.canonicalContextPrefix,
    ].join('\n');

    const okRes = await requestStudioStructuredJson({
      store,
      context: ctx,
      hostedLectureId: 'studio_rep_lec_1',
      messages: [
        { role: 'system', content: systemPromptWithPrefix },
        { role: 'user', content: 'Generate report. Return strict JSON only.' },
      ],
      isHostedActive: true,
      hostedBridge: { askQuestion: hostedAsk } as unknown as HostedSynthesisBridge,
    });

    expect(okRes.raw).toBe('{"ok":true}');
    expect(hostedAsk).toHaveBeenCalledTimes(1);
    const sentQuestion = (hostedAsk.mock.calls[0] as unknown as [{ question: string }])[0].question;
    expect(sentQuestion).toContain('GROUNDING & FORMAT RULES:');
    expect(sentQuestion).toContain('Output ONLY valid JSON: {"title":"string","sections":[]}');
    expect(sentQuestion).toContain('Generate report. Return strict JSON only.');
    // Trailing canonicalContextPrefix should be stripped (sent via existingBlocks instead)
    expect(sentQuestion).not.toContain('Dijkstra uses a min-heap for O((V+E) log V).');

    // Fallback stripping when canonicalContextPrefix is absent but trailing \nPUBLIC NOTES:\n is present
    hostedAsk.mockClear();
    const customSystem = [
      'Focus on PUBLIC NOTES: summary',
      'KEEP_THIS_SCHEMA_MARKER',
      '',
      'PUBLIC NOTES:',
      'Synthetic trailing note body',
    ].join('\n');
    await requestStudioStructuredJson({
      store,
      context: ctx,
      hostedLectureId: 'studio_rep_lec_1',
      messages: [
        { role: 'system', content: customSystem },
        { role: 'user', content: 'Return JSON.' },
      ],
      isHostedActive: true,
      hostedBridge: { askQuestion: hostedAsk } as unknown as HostedSynthesisBridge,
    });
    const fallbackSent = (hostedAsk.mock.calls[0] as unknown as [{ question: string }])[0].question;
    expect(fallbackSent).toContain('KEEP_THIS_SCHEMA_MARKER');
    expect(fallbackSent).not.toContain('Synthetic trailing note body');
  });

  it('LOW-4: sanitizes untrusted prefixes in buildPrefixedStudioLectureId and handles missing DOM in downloadBlobFile', () => {
    const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

    expect(buildPrefixedStudioLectureId('studio_quiz_', 'lec_1')).toBe('studio_quiz_lec_1');
    for (const prefix of ['_bad_', '-dash-', '   ', '///!@#', 'a'.repeat(140)]) {
      const id = buildPrefixedStudioLectureId(prefix, 'lec / 123 !');
      expect(ENTITY_ID_REGEX.test(id), `Expected ENTITY_ID_REGEX match for prefix="${prefix}" -> "${id}"`).toBe(
        true,
      );
    }

    // In Node environment (no document), downloadBlobFile fails gracefully with sanitized basename
    const res = downloadBlobFile('hello', 'text/plain', '../dir\\file.md');
    expect(res).toEqual({ ok: false, filename: '.._dir_file.md' });
    expect(downloadBlobFile('hello', 'text/plain', '   ')).toEqual({
      ok: false,
      filename: 'export.txt',
    });
  });
});
